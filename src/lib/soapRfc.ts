import http from 'http';
import https from 'https';
import type { SystemDef } from './systems.js';

/**
 * Minimal RFC-over-SOAP client (/sap/bc/soap/rfc).
 *
 * Used where ADT has no endpoint and a temp class cannot be created — e.g. a QA client that
 * refuses every repository change (T000-CCNOCLIIND) but still has to run an import. Only
 * remote-enabled function modules (TFDIR-FMODE = 'R') can be called this way.
 *
 * Basic authentication per call (stateless). The password goes only into the Authorization
 * header — never into a URL, log or result.
 */

export interface SoapRfcResponse {
  status: number;
  body: string;
}

export class SoapRfcError extends Error {
  constructor(message: string, readonly status?: number, readonly kind: 'logon' | 'unavailable' | 'fault' | 'network' | 'timeout' = 'network') {
    super(message);
  }
}

export function xmlEscape(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function xmlUnescape(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
}

/**
 * RFC_READ_TABLE through SOAP: rows as objects keyed by the requested field names.
 * `where` lines are ANDed by the caller (each line max 72 characters).
 */
export async function readTable(sys: SystemDef, table: string, fields: string[], where: string[], timeoutMs = 60_000): Promise<Array<Record<string, string>>> {
  const params =
    '<DATA></DATA><DELIMITER>|</DELIMITER>' +
    `<FIELDS>${fields.map(f => `<item><FIELDNAME>${xmlEscape(f)}</FIELDNAME></item>`).join('')}</FIELDS>` +
    `<OPTIONS>${where.map(w => `<item><TEXT>${xmlEscape(w)}</TEXT></item>`).join('')}</OPTIONS>` +
    `<QUERY_TABLE>${xmlEscape(table)}</QUERY_TABLE>`;
  const { body } = await callSoapRfc(sys, 'RFC_READ_TABLE', params, timeoutMs);
  return xmlItems(body, 'DATA').map(item => {
    const parts = (xmlValue(item, 'WA') ?? '').split('|');
    const row: Record<string, string> = {};
    fields.forEach((f, i) => { row[f] = (parts[i] ?? '').trim(); });
    return row;
  });
}

/** Text of the first <TAG>…</TAG> (or '' for <TAG/>); undefined when the tag is absent. */
export function xmlValue(body: string, tag: string): string | undefined {
  const m = new RegExp(`<${tag}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${tag}>)`).exec(body);
  if (!m) return undefined;
  return xmlUnescape((m[1] || '').trim());
}

/** All <item>…</item> blocks inside <TABLE>…</TABLE>. */
export function xmlItems(body: string, table: string): string[] {
  const block = new RegExp(`<${table}(?:\\s[^>]*)?>([\\s\\S]*?)</${table}>`).exec(body);
  if (!block) return [];
  return [...block[1].matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => m[1]);
}

/** Readable text of a SOAP fault (ABAP exception or RFC error), undefined when there is none. */
export function soapFault(body: string): string | undefined {
  if (!/<(?:[\w-]+:)?Fault[\s>]/.test(body)) return undefined;
  const name = xmlValue(body, 'Name');
  // <Message> is either text or a T100 key (<ID>…</ID><Number>…</Number>).
  const raw = xmlValue(body, 'Message');
  const message = raw && /<ID>/.test(raw) ? `message ${xmlValue(raw, 'ID') || ''} ${xmlValue(raw, 'Number') || ''}`.trim() : raw;
  const faultstring = xmlValue(body, 'faultstring');
  return [name, message, faultstring].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(': ') || 'SOAP fault';
}

/**
 * Call a remote-enabled function module. `paramsXml` is the inner XML of the call element,
 * e.g. `<SYSTEM>QAS</SYSTEM><REQUESTS><item><REQUEST>…</REQUEST></item></REQUESTS>`.
 * Throws SoapRfcError: kind 'logon' (401 — do not retry, it counts as a failed logon),
 * 'unavailable' (service inactive / forbidden), 'fault' (the FM raised an exception),
 * 'timeout' or 'network'.
 */
export function callSoapRfc(sys: SystemDef, fm: string, paramsXml = '', timeoutMs = 15 * 60 * 1000): Promise<SoapRfcResponse> {
  const url = new URL('/sap/bc/soap/rfc', sys.url);
  if (sys.client) url.searchParams.set('sap-client', sys.client);
  if (sys.language) url.searchParams.set('sap-language', sys.language);
  const envelope =
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/"><soap-env:Body>' +
    `<n0:${fm} xmlns:n0="urn:sap-com:document:sap:rfc:functions">${paramsXml}</n0:${fm}>` +
    '</soap-env:Body></soap-env:Envelope>';
  const mod = url.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = mod.request(url, {
      method: 'POST',
      ...(url.protocol === 'https:' ? { rejectUnauthorized: !sys.insecureTls } : {}),
      headers: {
        'Content-Type': 'text/xml; charset=utf-8',
        SOAPAction: `urn:sap-com:document:sap:rfc:functions:${fm}`,
        Authorization: 'Basic ' + Buffer.from(`${sys.user}:${sys.password}`).toString('base64'),
        'Content-Length': Buffer.byteLength(envelope),
      },
    }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const status = res.statusCode || 0;
        const body = Buffer.concat(chunks).toString('utf8');
        if (status === 401) {
          return reject(new SoapRfcError(`logon to ${sys.name} as ${sys.user} was refused (HTTP 401) — check the password in the systems file`, status, 'logon'));
        }
        if (status === 403 || status === 404 || (status === 415 && !body.includes('Envelope'))) {
          return reject(new SoapRfcError(`the SOAP RFC service /sap/bc/soap/rfc is not available on ${sys.name} (HTTP ${status}) — activate it in SICF or authorize S_ICF/S_RFC`, status, 'unavailable'));
        }
        const fault = soapFault(body);
        if (fault) return reject(new SoapRfcError(`${fm} on ${sys.name}: ${fault}`, status, 'fault'));
        if (status >= 400) {
          return reject(new SoapRfcError(`${fm} on ${sys.name} failed with HTTP ${status}: ${body.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300)}`, status, status === 504 ? 'timeout' : 'network'));
        }
        resolve({ status, body });
      });
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new SoapRfcError(`${fm} on ${sys.name}: no answer within ${Math.round(timeoutMs / 1000)} s`, undefined, 'timeout'));
    });
    req.on('error', (e: any) => reject(e instanceof SoapRfcError ? e : new SoapRfcError(`${fm} on ${sys.name}: ${e?.message || e}`, undefined, 'network')));
    req.end(envelope);
  });
}
