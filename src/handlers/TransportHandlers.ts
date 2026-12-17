import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ADTClient } from 'abap-adt-api';
import { BaseHandler } from './BaseHandler.js';
import { RunHandlers } from './RunHandlers.js';
import type { ToolDefinition } from '../types/tools.js';
import { buildSourceUrl } from '../lib/urlBuilder.js';
import { formatError } from '../lib/errors.js';
import { loadRegistry, type SystemDef } from '../lib/systems.js';
import { callSoapRfc, readTable, SoapRfcError, xmlEscape, xmlItems, xmlValue } from '../lib/soapRfc.js';
import { stmsImportRequest } from '../lib/stmsGui.js';

/** Result of one import attempt into the QA system. */
interface ImportOutcome {
  imported: boolean;
  /** How the import ran (or was tried last). */
  via?: string;
  /** Highest tp return code of the import run, when known (0 ok, 4 warnings, 8 errors, 12+ aborted). */
  rc?: number;
  message?: string;
  problem?: string;
  alreadyImported?: boolean;
  attempts: string[];
}

/** One row of E070 (+ its E07T text). */
interface TrRow {
  trkorr: string;
  trfunction: string;
  trstatus: string;
  tarsystem: string;
  as4user: string;
  strkorr: string;
  text: string;
}

/** A request with its tasks. */
interface TrTree extends TrRow {
  tasks: TrRow[];
}

/** E070-TRSTATUS values that mean "no longer modifiable". */
const RELEASED_STATES = new Set(['R', 'N', 'O']);
const STATUS_TEXT: Record<string, string> = {
  D: 'modifiable', L: 'modifiable (protected)', O: 'release started', R: 'released', N: 'released (repair protection)'
};
const TYPE_TEXT: Record<string, string> = {
  K: 'workbench request', W: 'customizing request', T: 'transport of copies', S: 'development task',
  R: 'repair task', Q: 'customizing task', X: 'unclassified task', C: 'relocation'
};

/** E07T-AS4TEXT / E070 description is CHAR 60 — longer texts break transport creation. */
const MAX_TEXT = 60;

const TRKORR_RE = /^[A-Z0-9]{3}K\d{6}$/;

export class TransportHandlers extends BaseHandler {
  private runHandlers: RunHandlers;
  private activeSystem: () => SystemDef | undefined;

  constructor(adtclient: ADTClient, runHandlers?: RunHandlers, activeSystem?: () => SystemDef | undefined) {
    super(adtclient);
    this.runHandlers = runHandlers ?? new RunHandlers(adtclient);
    this.activeSystem = activeSystem ?? (() => undefined);
  }

  getTools(): ToolDefinition[] {
    return [
      {
        name: 'transport_create',
        description:
          'Create a new transport request (Workbench transport). ' +
          'Returns the transport request number (e.g. D23K900123). ' +
          'The package is looked up from the anchor object when omitted; descriptions longer than 60 characters are shortened. ' +
          'Note: a child task is created automatically — objects must be assigned via transport_assign. ' +
          'After creating, use transport_assign to add objects, then transport_release when ready.',
        inputSchema: {
          type: 'object',
          properties: {
            description: { type: 'string', description: 'Short description for the transport (max 60 characters, shown in STMS)' },
            package: {
              type: 'string',
              description: 'Target package, e.g. ZHR. If omitted, it is read from the anchor object (TADIR).'
            },
            objectName: {
              type: 'string',
              description: 'Name of one object to anchor the transport to (required by ADT API)'
            },
            objectType: {
              type: 'string',
              description: 'Type of the anchor object (e.g. CLAS, PROG/P, DDLS/DF)'
            }
          },
          required: ['description', 'objectName', 'objectType']
        }
      },
      {
        name: 'transport_assign',
        annotations: { idempotentHint: true },
        description:
          'Add an existing object to a transport request (like "Include objects" in SE09) without changing its source. ' +
          'The object is recorded in your open task of the request (or in the request itself) and verified in E071 afterwards. ' +
          'Works for every object type (CLAS, PROG, FUGR, TABL, DOMA, DTEL, VIEW, MSAG, DDLS, ENHO, ...).',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Object name' },
            type: { type: 'string', description: 'Object type (e.g. CLAS, TABL, DOMA, PROG/I, FUGR/FF for a function module)' },
            transport: { type: 'string', description: 'Transport request number (a task number is accepted too).' }
          },
          required: ['name', 'type', 'transport']
        }
      },
      {
        name: 'transport_release',
        annotations: { destructiveHint: true },
        description:
          'Release a transport request (or a single task). Releases the open tasks first, then the request, ' +
          'and waits until SAP reports it as released; returns the release messages and the export return code. ' +
          'Transport of copies (ToC) are released ignoring object locks automatically (the objects stay locked in the original request — normal for a ToC). ' +
          'Irreversible: call it when the user asked to release, never on your own after an activation.',
        inputSchema: {
          type: 'object',
          properties: {
            transport: { type: 'string', description: 'Transport request number (e.g. D23K900123)' },
            ignoreAtc: { type: 'boolean', description: 'Skip ATC checks on release (default false)' },
            ignoreLocks: {
              type: 'boolean',
              description: 'Release even if not all objects are locked in the request (SE09 "release anyway"). Default: true for a transport of copies, otherwise retried automatically when SAP refuses only for this reason.'
            }
          },
          required: ['transport']
        }
      },
      {
        name: 'transport_to_qa',
        annotations: { destructiveHint: true },
        description:
          'Move development work to the QA system in one step, without confirmation prompts: ' +
          'collect one or more transport requests into a new Transport of Copies (ToC) targeted at QA, release it, ' +
          'and import it into the QA client. The original requests stay open (modifiable). ' +
          'Use when the user says e.g. "QA\'ya al", "ToC al", "toc alıp release et", "QA\'da import et". ' +
          'Give the requests explicitly (requests) or let the tool find them by description (search). ' +
          'It stops before creating anything if a collected object is still inactive. ' +
          'The import runs from inside QA when the systems file names a qaSystem for this system (STMS "Import Request" in ' +
          'the Web GUI of QA when DEV and QA are in different transport groups, else SOAP RFC), else through TMS from here. ' +
          'If it cannot run, the ToC is left released in the QA import queue and the reason is returned (transport_import retries it). ' +
          'Use dryRun=true to see what would be collected.',
        inputSchema: {
          type: 'object',
          properties: {
            requests: {
              type: 'array',
              items: { type: 'string' },
              description: 'Request numbers to collect (task numbers are accepted and mapped to their request). Their open tasks are included automatically.'
            } as any,
            search: {
              type: 'string',
              description: 'Collect the open requests of the user whose description contains this text (case-insensitive), e.g. "Karaliste". Used when requests is not given.'
            },
            user: { type: 'string', description: 'Owner for search (default: the session user).' },
            target: {
              type: 'string',
              description: 'QA system ID (e.g. QAS). Default: the transport target of the collected requests.'
            },
            client: {
              type: 'string',
              description: 'QA client to import into. Default: the target client of the requests, else the current client number.'
            },
            description: {
              type: 'string',
              description: 'ToC description (max 60 characters). Default: "<first request text> - QA ToC".'
            },
            release: { type: 'boolean', description: 'Release the ToC (default true).' },
            import: { type: 'boolean', description: 'Import the ToC into QA after release (default true).' },
            allowInactive: { type: 'boolean', description: 'Continue even if collected objects have inactive versions (default false — the ToC would carry the old active version).' },
            dryRun: { type: 'boolean', description: 'Only report what would be collected; change nothing (default false).' }
          }
        }
      },
      {
        name: 'transport_import',
        annotations: { destructiveHint: true },
        description:
          'Import an already released transport request (e.g. a ToC waiting in the QA import queue) into the QA system, ' +
          'without confirmation prompts — like STMS_IMPORT → Import request. ' +
          'Runs from inside QA when the systems file names a qaSystem for the connected development system: when DEV and QA ' +
          'are in different transport groups (TMSCSYS-NFSGRP) through STMS in a headless Web GUI session of QA: Refresh first ' +
          '(STMS opens the queue as it was last read), then "Import Request" for the given request only — only that copies the files; ' +
          'nothing else in the queue is imported (Refresh may bring other new requests into the queue, as in STMS), ' +
          'otherwise over SOAP RFC CTS_API_IMPORT_CHANGE_REQUEST; without qaSystem through TMS from the connected system. ' +
          'Waits for the end of the import in QA\'s import log (up to 10 minutes) and returns its return code. ' +
          'Reads the QA import log first: a request already imported is reported, not imported again (pass again=true to re-import). ' +
          'Use when the user says e.g. "QA\'da import et", "STMS\'ten import et", or after transport_to_qa reported imported=false.',
        inputSchema: {
          type: 'object',
          properties: {
            transport: { type: 'string', description: 'Released request number, e.g. DEVK900123.' },
            target: { type: 'string', description: 'QA system ID (e.g. QAS). Default: the transport target of the request.' },
            client: { type: 'string', description: 'QA client. Default: the target client of the request, else the current client number.' },
            again: { type: 'boolean', description: 'Import again even if the QA import log shows it as imported (default false).' }
          },
          required: ['transport']
        }
      },
      {
        name: 'transport_list',
        annotations: { readOnlyHint: true },
        description: 'List open transport requests for a user. Defaults to the current session user.',
        inputSchema: {
          type: 'object',
          properties: {
            user: { type: 'string', description: 'SAP user ID. Omit to use the session user.' }
          }
        }
      },
      {
        name: 'transport_info',
        annotations: { readOnlyHint: true },
        description:
          'Get the current transport assignment for an object (name + type). ' +
          'Given a transport number instead, it returns the request contents like transport_contents.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Object name' },
            type: { type: 'string', description: 'Object type' },
            transport: { type: 'string', description: 'Alternatively: a transport number to show its contents' }
          }
        }
      },
      {
        name: 'transport_contents',
        annotations: { readOnlyHint: true },
        description:
          'List all objects on a transport request (E071), including the objects still sitting in its unreleased tasks. ' +
          'Returns the request header, its tasks and one "PGMID OBJECT NAME" line per object. ' +
          'Use this to audit what will be released or to verify an object was captured.',
        inputSchema: {
          type: 'object',
          properties: {
            transport: { type: 'string', description: 'Transport request number, e.g. D23K900123' },
            limit: { type: 'number', description: 'Maximum object lines to return (default 400).' }
          },
          required: ['transport']
        }
      }
    ];
  }

  async handle(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case 'transport_create':   return this.handleCreate(args);
      case 'transport_assign':   return this.handleAssign(args);
      case 'transport_release':  return this.handleRelease(args);
      case 'transport_to_qa':    return this.handleToQa(args);
      case 'transport_import':   return this.handleImport(args);
      case 'transport_list':     return this.handleList(args);
      case 'transport_info':     return this.handleInfo(args);
      case 'transport_contents': return this.handleContents(args);
      default: throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`);
    }
  }

  // ─── helpers ──────────────────────────────────────────────────────────────

  private sessionUser(): string {
    return String((this.adtclient as any).username || (this.adtclient as any).h?.username || '').toUpperCase();
  }

  /**
   * Open SQL through /datapreview/freestyle (same endpoint as abap_query).
   * The endpoint pastes the statement into a generated program whose lines are cut at 255
   * characters — a long single-line statement breaks inside a literal. Callers therefore build
   * statements with one clause / one literal per line.
   */
  private async sql(statement: string, rows = 1000): Promise<any[]> {
    try {
      const result = await this.freestyle(statement, rows);
      return result?.values || [];
    } catch (e: any) {
      throw new Error(`${e?.message || e} [SQL: ${statement.replace(/\s+/g, ' ').slice(0, 300)}]`);
    }
  }

  /**
   * Run "<prefix> IN ( 'v1','v2',… )<suffix>" in as many statements as needed so that each one
   * stays a single line below 250 characters. The freestyle endpoint re-cuts longer statements
   * into 255-character pieces, and a literal that falls on a cut fails with "Only one SELECT
   * statement is allowed" / "text literal longer than 255 characters" — depending on where the
   * cut lands, so long queries failed seemingly at random.
   */
  private async sqlIn(prefix: string, values: string[], suffix = '', rows = 5000): Promise<any[]> {
    const lits = [...new Set(values)].map(v => `'${v.replace(/'/g, "''")}'`);
    const out: any[] = [];
    let chunk: string[] = [];
    const stmt = (c: string[]) => `${prefix} IN (${c.join(',')})${suffix}`;
    for (const lit of lits) {
      if (chunk.length && stmt([...chunk, lit]).length > 250) {
        out.push(...await this.sql(stmt(chunk), rows));
        chunk = [];
      }
      chunk.push(lit);
    }
    if (chunk.length) out.push(...await this.sql(stmt(chunk), rows));
    return out;
  }

  private normTrkorr(v: any): string {
    const s = String(v || '').trim().toUpperCase();
    if (!TRKORR_RE.test(s)) this.fail(`"${v}" is not a transport number (expected e.g. DEVK900123).`);
    return s;
  }

  /** E07T descriptions of the given numbers (first non-empty text per number). */
  private async loadTexts(numbers: string[]): Promise<Map<string, string>> {
    const texts = new Map<string, string>();
    if (!numbers.length) return texts;
    for (const r of await this.sqlIn('SELECT trkorr, as4text FROM e07t WHERE trkorr', numbers)) {
      const nr = String(r.TRKORR || '').trim(), t = String(r.AS4TEXT || '').trim();
      if (t && !texts.get(nr)) texts.set(nr, t);
    }
    return texts;
  }

  /** Read requests (and the parents of given tasks) with all their tasks. */
  private async loadTrees(numbers: string[]): Promise<Map<string, TrTree>> {
    const cols = 'SELECT trkorr, trfunction, trstatus, tarsystem, as4user, strkorr FROM e070 WHERE';
    const toRow = (r: any): TrRow => ({
      trkorr: String(r.TRKORR || '').trim(), trfunction: String(r.TRFUNCTION || '').trim(),
      trstatus: String(r.TRSTATUS || '').trim(), tarsystem: String(r.TARSYSTEM || '').trim(),
      as4user: String(r.AS4USER || '').trim(), strkorr: String(r.STRKORR || '').trim(), text: ''
    });

    // Map tasks to their parent request first.
    const first = (await this.sqlIn(`${cols} trkorr`, numbers)).map(toRow);
    const missing = numbers.filter(n => !first.some(r => r.trkorr === n));
    if (missing.length) this.fail(`Transport request(s) not found in this system: ${missing.join(', ')}`);
    const requestNumbers = [...new Set(first.map(r => r.strkorr || r.trkorr))];

    const all = [
      ...(await this.sqlIn(`${cols} trkorr`, requestNumbers)),
      ...(await this.sqlIn(`${cols} strkorr`, requestNumbers))
    ].map(toRow);
    const byNr = new Map<string, TrRow>();
    for (const r of all) byNr.set(r.trkorr, r);
    const texts = await this.loadTexts([...byNr.keys()]);
    for (const r of byNr.values()) r.text = texts.get(r.trkorr) || '';

    const trees = new Map<string, TrTree>();
    for (const nr of requestNumbers) {
      const head = byNr.get(nr);
      if (!head) continue;
      trees.set(nr, { ...head, tasks: [...byNr.values()].filter(t => t.strkorr === nr) });
    }
    return trees;
  }

  /** Objects (E071) of the given request/task numbers. */
  private async loadObjects(numbers: string[], limit = 5000): Promise<Array<{ trkorr: string; pgmid: string; object: string; obj_name: string }>> {
    if (!numbers.length) return [];
    const rows = await this.sqlIn('SELECT trkorr, pgmid, object, obj_name FROM e071 WHERE trkorr', numbers, '', limit);
    return rows.map((r: any) => ({
      trkorr: String(r.TRKORR || '').trim(), pgmid: String(r.PGMID || '').trim(),
      object: String(r.OBJECT || '').trim(), obj_name: String(r.OBJ_NAME || '').trim()
    }));
  }

  private async status(trkorr: string): Promise<string> {
    const rows = await this.sql(`SELECT trstatus FROM e070 WHERE trkorr = '${trkorr}'`, 1);
    return String(rows[0]?.TRSTATUS || '').trim();
  }

  /** Poll E070 until the request is released (R/N) or the time is up. */
  private async waitReleased(trkorr: string, seconds = 90): Promise<string> {
    const until = Date.now() + seconds * 1000;
    let st = await this.status(trkorr);
    while (!(st === 'R' || st === 'N') && Date.now() < until) {
      await new Promise(r => setTimeout(r, 3000));
      st = await this.status(trkorr);
    }
    return st;
  }

  /** Run ABAP through the temp-class runner; returns the output lines. */
  private async abap(body: string, className: string): Promise<string[]> {
    const out = await this.runHandlers.executeAbap(body, className);
    return String(out || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  }

  private abapLiteral(s: string): string {
    return `'${String(s).replace(/[\r\n]+/g, ' ').replace(/'/g, "''")}'`;
  }

  private cut(text: string, max = MAX_TEXT): string {
    const t = String(text || '').replace(/\s+/g, ' ').trim();
    return t.length <= max ? t : t.slice(0, max).trimEnd();
  }

  /** Export / import steps from the cofile (STMS log): system, step, rc. */
  private async transportLog(trkorr: string): Promise<{ exportRc?: number; steps: Array<{ system: string; step: string; rc: number }> }> {
    try {
      const lines = await this.abap(
        `DATA ls_cofile TYPE ctslg_cofile.\n` +
        `CALL FUNCTION 'TR_READ_GLOBAL_INFO_OF_REQUEST'\n` +
        `  EXPORTING iv_trkorr = '${trkorr}'\n` +
        `  IMPORTING es_cofile = ls_cofile.\n` +
        `LOOP AT ls_cofile-systems INTO DATA(ls_sys).\n` +
        `  LOOP AT ls_sys-steps INTO DATA(ls_step).\n` +
        `    out->write( |STEP^{ ls_sys-systemid }^{ ls_step-stepid }^{ ls_step-rc }| ).\n` +
        `  ENDLOOP.\n` +
        `ENDLOOP.`,
        'ZCL_TMP_TR_LOG');
      const steps = lines.filter(l => l.startsWith('STEP^')).map(l => {
        const [, system, step, rc] = l.split('^');
        return { system, step, rc: Number(rc) };
      });
      const exp = steps.filter(s => s.step === 'E');
      return { exportRc: exp.length ? Math.max(...exp.map(s => s.rc)) : undefined, steps };
    } catch (_) {
      return { steps: [] };
    }
  }

  // ─── transport_create ─────────────────────────────────────────────────────

  private async handleCreate(args: any): Promise<any> {
    const sourceUrl = buildSourceUrl(args.objectName, args.objectType);
    const text = this.cut(args.description);
    // SAP does not derive the package by itself ("Specify a package") — read it from TADIR.
    let devclass = String(args.package || '').toUpperCase();
    if (!devclass) {
      const type = String(args.objectType).toUpperCase().split('/')[0];
      try {
        const rows = await this.sql(
          `SELECT devclass FROM tadir WHERE pgmid = 'R3TR' AND object = '${type.replace(/[^A-Z0-9_]/g, '')}' ` +
          `AND obj_name = '${String(args.objectName).toUpperCase().replace(/'/g, "''")}'`, 1);
        devclass = String(rows[0]?.DEVCLASS || '').trim();
      } catch (_) { /* leave empty — SAP reports it */ }
    }
    if (devclass === '$TMP' || devclass.startsWith('$')) {
      this.fail(`transport_create: ${args.objectName} is a local object (package ${devclass}) — local objects are not transported.`);
    }
    try {
      const result = await this.withSession(() =>
        this.adtclient.createTransport(sourceUrl, text, devclass)
      );
      const transportNumber = (result as any)?.transportNumber || result;
      return this.success({
        transport: transportNumber,
        package: devclass || undefined,
        ...(text !== String(args.description).trim() ? { description: text, note: `Description shortened to ${MAX_TEXT} characters.` } : {}),
        message: `Transport created. Use transport_assign to add objects, then transport_release when ready.`
      });
    } catch (error: any) {
      const msg = String(error?.message || error || '');
      if (/specify a package/i.test(msg)) {
        this.fail(`transport_create failed: no package found for ${args.objectName} (${args.objectType}). Pass package explicitly. Original: ${msg}`);
      }
      if (/deserialization/i.test(msg)) {
        // The ADT endpoint fails like this on some systems even with a right package and object, and a
        // re-login does not help (seen on an S/4HANA 2022 system). Create the request in ABAP instead.
        return this.createViaAbap(text, devclass, msg);
      }
      this.fail(formatError('transport_create', error));
    }
  }

  /**
   * Workbench request with a task for the current user via TR_INSERT_REQUEST_WITH_TASKS. The target system
   * comes from the package's transport layer (TR_GET_TRANSPORT_TARGET with only the package — with
   * iv_use_default = 'X' it returned rc 1). Checked in simulation mode on S/4HANA 2023.
   */
  private async createViaAbap(text: string, devclass: string, adtError: string): Promise<any> {
    const pkg = devclass.replace(/[^A-Z0-9_/]/g, '');
    const lines = await this.abap(
      `DATA ls_header TYPE trwbo_request_header.\n` +
      `DATA lv_cons TYPE tcerele-consys.\n` +
      `DATA lv_target TYPE tr_target.\n` +
      (pkg
        ? `CALL FUNCTION 'TR_GET_TRANSPORT_TARGET'\n` +
          `  EXPORTING iv_development_class = '${pkg}'\n` +
          `  IMPORTING ev_target = lv_cons\n` +
          `  EXCEPTIONS OTHERS = 1.\n` +
          `IF sy-subrc = 0.\n` +
          `  lv_target = lv_cons.\n` +
          `ENDIF.\n`
        : '') +
      `DATA(lt_users) = VALUE scts_users( ( user = sy-uname type = 'S' ) ).\n` +
      `CALL FUNCTION 'TR_INSERT_REQUEST_WITH_TASKS'\n` +
      `  EXPORTING iv_type = 'K'\n` +
      `            iv_text = ${this.abapLiteral(text)}\n` +
      `            iv_owner = sy-uname\n` +
      `            iv_target = lv_target\n` +
      (pkg ? `            iv_devclass = '${pkg}'\n` : '') +
      `            it_users = lt_users\n` +
      `  IMPORTING es_request_header = ls_header\n` +
      `  EXCEPTIONS insert_failed = 1 enqueue_failed = 2 OTHERS = 3.\n` +
      `IF sy-subrc <> 0.\n` +
      `  DATA(lv_err) = |rc { sy-subrc }|.\n` +
      `  IF sy-msgid IS NOT INITIAL.\n` +
      `    MESSAGE ID sy-msgid TYPE 'S' NUMBER sy-msgno WITH sy-msgv1 sy-msgv2 sy-msgv3 sy-msgv4 INTO lv_err.\n` +
      `  ENDIF.\n` +
      `  out->write( |ERR^{ lv_err }| ).\n` +
      `  RETURN.\n` +
      `ENDIF.\n` +
      `COMMIT WORK AND WAIT.\n` +
      `out->write( |REQ^{ ls_header-trkorr }^{ ls_header-tarsystem }| ).`,
      'ZCL_TMP_TR_CREATE');

    const err = lines.find(l => l.startsWith('ERR^'));
    if (err) {
      this.fail(`transport_create failed. ADT: ${adtError}. Fallback TR_INSERT_REQUEST_WITH_TASKS: ${err.slice(4)}`);
    }
    const [, nr, target] = (lines.find(l => l.startsWith('REQ^')) || '').split('^');
    if (!nr?.trim()) this.fail(`transport_create: no request number returned by the fallback. Output: ${lines.join(' | ')}`);
    return this.success({
      transport: nr.trim(),
      package: devclass || undefined,
      target: target?.trim() || undefined,
      via: 'TR_INSERT_REQUEST_WITH_TASKS — the ADT create endpoint failed with "Error during deserialization"',
      ...(target?.trim() ? {} : {
        warning: 'No transport target found for the package, so the request has no target system. Check it in SE09 before releasing.'
      }),
      message: `Transport created. Use transport_assign to add objects, then transport_release when ready.`
    });
  }

  // ─── transport_assign ─────────────────────────────────────────────────────

  private async handleAssign(args: any): Promise<any> {
    const name = String(args.name).trim().toUpperCase();
    const rawType = String(args.type).trim().toUpperCase();
    const trkorr = this.normTrkorr(args.transport);
    // Function modules are LIMU FUNC entries; everything else is the R3TR main object.
    const [pgmid, object] = rawType === 'FUGR/FF' ? ['LIMU', 'FUNC'] : ['R3TR', rawType.split('/')[0]];

    const before = [...(await this.loadTrees([trkorr])).values()][0];
    const head = before.trkorr === trkorr ? before : before.tasks.find(t => t.trkorr === trkorr)!;
    if (RELEASED_STATES.has(head.trstatus)) this.fail(`transport_assign: ${trkorr} is already released.`);
    // A transport of copies holds no object locks, and the checked append refuses it
    // (TK 127 "changes only possible in corrections/repairs") — add the entry without a lock.
    const isToc = before.trfunction === 'T';
    const call = isToc
      ? `CALL FUNCTION 'TRINT_APPEND_COMM'\n` +
        `  EXPORTING wi_exclusive = ' ' wi_sel_e071 = 'X' wi_sel_e071k = ' ' wi_trkorr = lv_target\n` +
        `  TABLES wt_e071 = lt_e071 wt_e071k = lt_e071k\n` +
        `  EXCEPTIONS OTHERS = 1.\n`
      : `CALL FUNCTION 'TR_APPEND_TO_COMM_OBJS_KEYS'\n` +
        `  EXPORTING wi_trkorr = lv_target iv_dialog = ' '\n` +
        `  TABLES wt_e071 = lt_e071 wt_e071k = lt_e071k\n` +
        `  EXCEPTIONS OTHERS = 1.\n`;

    const lines = await this.abap(
      `DATA lt_e071  TYPE STANDARD TABLE OF e071.\n` +
      `DATA lt_e071k TYPE STANDARD TABLE OF e071k.\n` +
      `DATA lv_target TYPE trkorr.\n` +
      `DATA lv_msg TYPE string.\n` +
      `" Record in the caller's open task of the request, else in the request/task given.\n` +
      `SELECT SINGLE trkorr FROM e070 WHERE strkorr = '${trkorr}' AND as4user = @sy-uname\n` +
      `  AND trstatus IN ('D','L') INTO @lv_target.\n` +
      `IF sy-subrc <> 0.\n` +
      `  lv_target = '${trkorr}'.\n` +
      `ENDIF.\n` +
      `APPEND VALUE #( trkorr = lv_target pgmid = '${pgmid}' object = '${object}' obj_name = ${this.abapLiteral(name)} ) TO lt_e071.\n` +
      call +
      `DATA(lv_rc) = sy-subrc.\n` +
      `IF lv_rc <> 0 AND sy-msgid IS NOT INITIAL.\n` +
      `  MESSAGE ID sy-msgid TYPE 'S' NUMBER sy-msgno WITH sy-msgv1 sy-msgv2 sy-msgv3 sy-msgv4 INTO lv_msg.\n` +
      `ENDIF.\n` +
      `COMMIT WORK AND WAIT.\n` +
      `out->write( |APPEND^{ lv_target }^{ lv_rc }^{ lv_msg }| ).`,
      'ZCL_TMP_TR_ASSIGN');
    const line = lines.find(l => l.startsWith('APPEND^')) || '';
    const [, target, rc, msg] = line.split('^');

    // Verify — the old implementation reported success without writing anything.
    const trees = await this.loadTrees([trkorr]);
    const numbers = [...trees.values()].flatMap(t => [t.trkorr, ...t.tasks.map(x => x.trkorr)]);
    const found = (await this.loadObjects(numbers)).filter(o => o.object === object && o.obj_name === name);
    if (!found.length && /TK.?127|only possible in correction|yaln.zca d.zeltmede/i.test(msg || '')) {
      this.fail(`transport_assign(${name}): SAP refused — ${msg}. The object is most likely locked in another open request ` +
        `(transport_info name=${name} type=${rawType} shows which), or ${trkorr} is not a workbench request.`);
    }
    if (!found.length) {
      this.fail(`transport_assign(${name}): the object was NOT added to ${trkorr}` +
        `${msg ? ` — SAP: ${msg}` : rc && rc !== '0' ? ` (rc=${rc})` : ''}.`);
    }
    return this.success({
      message: `${name} is on transport ${trkorr}`,
      name, type: rawType, transport: trkorr,
      recordedIn: found.map(f => f.trkorr),
      ...(rc && rc !== '0' && msg ? { sapMessage: msg } : {}),
      ...(target && target !== trkorr ? { task: target } : {})
    });
  }

  // ─── transport_release ────────────────────────────────────────────────────

  /**
   * POST one release through ADT and return its reports.
   * action: newreleasejobs (normal) / relwithignlock (ignore object locks) / relObjigchkatc (ignore ATC).
   * Older systems (S/4 2022) need a <tm:root> body — retried with one.
   */
  private async releaseOne(transportNumber: string, ignoreAtc: boolean, ignoreLocks = false): Promise<any[]> {
    try {
      // ADTClient.transportRelease(number, ignoreLocks, IgnoreATC)
      return await this.withSession(() =>
        this.adtclient.transportRelease(transportNumber, ignoreLocks, ignoreAtc)
      ) as any[];
    } catch (err: any) {
      const msg = (err?.message || '').toLowerCase();
      if (msg.includes('expected the element') || msg.includes('tm}root') || msg.includes('tm:root')) {
        const h = (this.adtclient as any).h;
        const action = ignoreAtc ? 'relObjigchkatc' : ignoreLocks ? 'relwithignlock' : 'newreleasejobs';
        await this.withSession(() =>
          h.request(`/sap/bc/adt/cts/transportrequests/${transportNumber}/${action}`, {
            method: 'POST',
            headers: { Accept: 'application/*', 'Content-Type': 'application/xml' },
            body: `<tm:root xmlns:tm="http://www.sap.com/cts/adt/tm"/>`
          })
        );
        return [];
      }
      throw err;
    }
  }

  private reportSummary(reports: any[]): { aborted: boolean; errors: string[]; warnings: string[]; statusText: string[] } {
    const errors: string[] = [], warnings: string[] = [], statusText: string[] = [];
    let aborted = false;
    for (const r of reports || []) {
      const st = String(r['chkrun:status'] || '');
      if (st && st !== 'released') aborted = true;
      if (r['chkrun:statusText']) statusText.push(String(r['chkrun:statusText']));
      for (const m of r.messages || []) {
        const t = String(m['chkrun:type'] || '').toUpperCase();
        const txt = String(m['chkrun:shortText'] || '').trim();
        if (!txt) continue;
        if (t === 'E' || t === 'A') errors.push(txt); else if (t === 'W') warnings.push(txt);
      }
    }
    return { aborted, errors, warnings, statusText };
  }

  /** SAP refused only because the objects are not (all) locked in this request — TR 776 and friends. */
  private isLockRefusal(texts: string[]): boolean {
    return texts.some(t => /not (completely |fully )?locked|nicht (vollst.ndig )?gesperrt|bloke|kilit|TR\s*776/i.test(t));
  }

  /** ABAP fallback when the ADT release endpoint itself fails (not when it returns a refusal). */
  private async releaseViaAbap(trkorr: string, ignoreLocks: boolean): Promise<{ rc: number; messages: string[] }> {
    const lines = await this.abap(
      `DATA lt_msg TYPE ctsgerrmsgs.\n` +
      `DATA ls_req TYPE trwbo_request.\n` +
      `DATA lv_txt TYPE string.\n` +
      `CALL FUNCTION 'TRINT_RELEASE_REQUEST'\n` +
      `  EXPORTING iv_trkorr = '${trkorr}' iv_dialog = ' ' iv_as_background_job = ' '\n` +
      `            iv_success_message = ' ' iv_display_export_log = ' '\n` +
      `            iv_without_locking = '${ignoreLocks ? 'X' : ' '}'\n` +
      `  IMPORTING es_request = ls_req et_messages = lt_msg\n` +
      `  EXCEPTIONS OTHERS = 1.\n` +
      `DATA(lv_rc) = sy-subrc.\n` +
      `IF lv_rc <> 0 AND sy-msgid IS NOT INITIAL.\n` +
      `  MESSAGE ID sy-msgid TYPE 'S' NUMBER sy-msgno WITH sy-msgv1 sy-msgv2 sy-msgv3 sy-msgv4 INTO lv_txt.\n` +
      `  out->write( |MSG^{ lv_txt }| ).\n` +
      `ENDIF.\n` +
      `LOOP AT lt_msg INTO DATA(ls_m) WHERE msgid IS NOT INITIAL.\n` +
      `  MESSAGE ID ls_m-msgid TYPE 'S' NUMBER ls_m-msgno WITH ls_m-msgv1 ls_m-msgv2 ls_m-msgv3 ls_m-msgv4 INTO lv_txt.\n` +
      `  out->write( |MSG^{ ls_m-msgty } { lv_txt }| ).\n` +
      `ENDLOOP.\n` +
      `COMMIT WORK AND WAIT.\n` +
      `out->write( |RC^{ lv_rc }| ).`,
      'ZCL_TMP_TR_REL');
    const rc = Number((lines.find(l => l.startsWith('RC^')) || 'RC^9').split('^')[1]);
    return { rc, messages: lines.filter(l => l.startsWith('MSG^')).map(l => l.slice(4)) };
  }

  /**
   * Release one request/task completely: ADT first, lock-refusal retry, ABAP fallback, then wait
   * for E070 to say released. Returns a summary; throws only when the request did not get released.
   */
  private async releaseAndWait(row: TrRow, opts: { ignoreAtc: boolean; ignoreLocks?: boolean }): Promise<any> {
    const nr = row.trkorr;
    const isToc = row.trfunction === 'T';
    let ignoreLocks = opts.ignoreLocks ?? isToc;
    const notes: string[] = [];
    let summary = { aborted: false, errors: [] as string[], warnings: [] as string[], statusText: [] as string[] };
    let via = 'adt';

    try {
      await this.notify(`Releasing ${nr}…`);
      summary = this.reportSummary(await this.releaseOne(nr, opts.ignoreAtc, ignoreLocks));
      if (summary.aborted && !ignoreLocks && opts.ignoreLocks !== false &&
          this.isLockRefusal([...summary.errors, ...summary.warnings, ...summary.statusText])) {
        notes.push('SAP refused because not all objects are locked in the request — released ignoring locks (SE09 "release anyway").');
        ignoreLocks = true;
        summary = this.reportSummary(await this.releaseOne(nr, opts.ignoreAtc, true));
      }
    } catch (err: any) {
      // The endpoint itself failed (HTTP / protocol) — use the CTS function module instead.
      const reason = err?.message || String(err);
      if (this.isLockRefusal([reason]) && !ignoreLocks && opts.ignoreLocks !== false) ignoreLocks = true;
      notes.push(`ADT release endpoint failed (${reason.slice(0, 200)}) — released through TRINT_RELEASE_REQUEST.`);
      via = 'abap';
      const r = await this.releaseViaAbap(nr, ignoreLocks);
      summary.errors.push(...r.messages.filter(m => /^[EA] /.test(m)).map(m => m.slice(2)));
      summary.warnings.push(...r.messages.filter(m => !/^[EA] /.test(m)));
      summary.aborted = r.rc !== 0;
    }

    const st = await this.waitReleased(nr, summary.aborted ? 5 : 90);
    const released = st === 'R' || st === 'N';
    if (!released && st !== 'O') {
      this.fail(
        `transport_release(${nr}): NOT released (status ${st} ${STATUS_TEXT[st] || ''}). ` +
        (summary.errors.length ? `SAP: ${summary.errors.join(' | ')}` : summary.statusText.join(' | ') || 'No message returned.') +
        (notes.length ? ` Notes: ${notes.join(' ')}` : '')
      );
    }
    return {
      transport: nr, trStatus: st, trStatusText: STATUS_TEXT[st] || st, via,
      ...(ignoreLocks ? { ignoredLocks: true } : {}),
      ...(summary.warnings.length ? { warnings: summary.warnings } : {}),
      ...(summary.errors.length ? { messages: summary.errors } : {}),
      ...(notes.length ? { notes } : {})
    };
  }

  private async handleRelease(args: any): Promise<any> {
    // No confirmation form here: the client's own tool permission is the gate. The elicitation
    // form used before came back "cancelled" in every client session, so no release ever ran.
    const nr = this.normTrkorr(args.transport);
    const ignoreAtc = args.ignoreAtc === true;
    try {
      const trees = await this.loadTrees([nr]);
      const tree = [...trees.values()][0];
      // A task number given directly: release only that task.
      const isTask = tree.trkorr !== nr;
      const target: TrRow = isTask ? tree.tasks.find(t => t.trkorr === nr)! : tree;
      if (RELEASED_STATES.has(target.trstatus)) {
        return this.success({ transport: nr, alreadyReleased: true, trStatus: target.trstatus, trStatusText: STATUS_TEXT[target.trstatus] });
      }

      const tasksReleased: any[] = [];
      const emptyTasks: string[] = [];
      if (!isTask) {
        const open = tree.tasks.filter(t => !RELEASED_STATES.has(t.trstatus));
        // Empty tasks are not released one by one — SAP deletes them when the request is released.
        const withObjects = new Set((await this.loadObjects(open.map(t => t.trkorr))).map(o => o.trkorr));
        for (const task of open) {
          if (!withObjects.has(task.trkorr)) { emptyTasks.push(task.trkorr); continue; }
          tasksReleased.push(await this.releaseAndWait(task, { ignoreAtc, ignoreLocks: args.ignoreLocks }));
        }
      }
      const result = await this.releaseAndWait(target, { ignoreAtc, ignoreLocks: args.ignoreLocks });
      const log = isTask ? undefined : await this.transportLog(nr);
      return this.success({
        released: true,
        type: TYPE_TEXT[target.trfunction] || target.trfunction,
        ...result,
        ...(tasksReleased.length ? { tasksReleased } : {}),
        ...(emptyTasks.length ? { emptyTasks: `${emptyTasks.join(', ')} had no objects — removed by SAP with the request release` } : {}),
        ...(log?.exportRc !== undefined ? { exportRc: log.exportRc } : {}),
        ...(log?.exportRc !== undefined && log.exportRc >= 8 ? { warning: `Export ended with rc ${log.exportRc} — check the export log in SE09/STMS.` } : {})
      });
    } catch (error: any) {
      if (error instanceof McpError) throw error;
      this.fail(formatError(`transport_release(${nr})`, error));
    }
  }

  // ─── transport_to_qa ──────────────────────────────────────────────────────

  private async handleToQa(args: any): Promise<any> {
    const steps: string[] = [];
    // 1. Which requests?
    let numbers: string[] = [];
    if (Array.isArray(args.requests) && args.requests.length) {
      numbers = [...new Set(args.requests.map((n: any) => this.normTrkorr(n)))] as string[];
    } else if (typeof args.requests === 'string' && args.requests.trim()) {
      numbers = [...new Set<string>(args.requests.split(/[\s,;]+/).filter(Boolean).map((n: string) => this.normTrkorr(n)))];
    } else if (args.search) {
      const user = String(args.user || this.sessionUser()).toUpperCase().replace(/[^A-Z0-9_]/g, '');
      const open = (await this.sql(
        `SELECT trkorr FROM e070 WHERE as4user = '${user}' AND trfunction IN ('K','W') ` +
        `AND trstatus IN ('D','L') AND strkorr = ''`, 2000)).map((r: any) => String(r.TRKORR).trim());
      const texts = await this.loadTexts(open);
      const needle = String(args.search).toLocaleLowerCase('tr');
      numbers = open.filter(nr => (texts.get(nr) || '').toLocaleLowerCase('tr').includes(needle));
      if (!numbers.length) {
        this.fail(`transport_to_qa: no open request of ${user} has "${args.search}" in its description. ` +
          `Call transport_list to see the requests, then pass them in requests.`);
      }
      steps.push(`found by search "${args.search}": ${numbers.join(', ')}`);
    } else {
      this.fail('transport_to_qa needs requests (request numbers) or search (text in the request description).');
    }

    const trees = [...(await this.loadTrees(numbers)).values()];
    const tocSources = trees.filter(t => t.trfunction === 'T');
    if (tocSources.length) {
      this.fail(`transport_to_qa: ${tocSources.map(t => t.trkorr).join(', ')} is already a transport of copies — release it with transport_release.`);
    }
    const sourceNumbers = trees.flatMap(t => [t.trkorr, ...t.tasks.map(x => x.trkorr)]);
    const objects = await this.loadObjects(sourceNumbers);
    const realObjects = objects.filter(o => o.pgmid !== 'CORR');
    if (!realObjects.length) {
      this.fail(`transport_to_qa: ${numbers.join(', ')} contain no objects — nothing to move to QA.`);
    }

    // 2. Target system and client.
    let target = String(args.target || '').trim().toUpperCase();
    let client = String(args.client || '').trim();
    if (!target) {
      const targets = [...new Set(trees.map(t => t.tarsystem).filter(Boolean))];
      if (targets.length !== 1) {
        this.fail(`transport_to_qa: cannot derive the QA system — the requests target ${targets.join(', ') || 'nothing (local requests)'}. Pass target (e.g. QAS).`);
      }
      target = targets[0];
    }
    if (target.startsWith('/')) this.fail(`transport_to_qa: the requests target the transport group ${target}. Pass target with the QA system ID.`);
    const [sid, routeClient] = target.split('.');
    if (!client && routeClient) client = routeClient;
    if (!client) {
      try {
        const rows = await this.sqlIn('SELECT tarclient FROM e070c WHERE trkorr', trees.map(t => t.trkorr), '', 50);
        client = [...new Set(rows.map((r: any) => String(r.TARCLIENT || '').trim()).filter(Boolean))][0] || '';
      } catch (_) { /* E070C not readable — fall back below */ }
    }
    if (!client) client = String((this.adtclient as any).client || (this.adtclient as any).h?.client || '').trim();

    // 3. Inactive objects would travel in their old active version — stop unless allowed.
    // The freestyle SQL endpoint treats "." (also inside quotes) as a statement end and '"' as a
    // comment — names like BSP/MIME file paths cannot go into the IN list. Inactive versions of
    // those are not tracked in DWINACTIV by file name anyway.
    const names = [...new Set(objects.filter(o => o.pgmid !== 'CORR').map(o => o.obj_name))]
      .filter(n => !/[."';:`]/.test(n));
    const inactive = [...new Set(
      (await this.sqlIn('SELECT object, obj_name, uname FROM dwinactiv WHERE obj_name', names, '', 1000))
        .map((r: any) => `${String(r.OBJECT).trim()} ${String(r.OBJ_NAME).trim()} (${String(r.UNAME).trim()})`)
    )];

    const firstText = trees[0].text || trees[0].trkorr;
    const suffix = ' - QA ToC';
    const description = this.cut(args.description || `${this.cut(firstText, MAX_TEXT - suffix.length)}${suffix}`);

    const plan = {
      sources: trees.map(t => ({
        request: t.trkorr, text: t.text, owner: t.as4user, trStatus: STATUS_TEXT[t.trstatus] || t.trstatus,
        tasks: t.tasks.map(x => `${x.trkorr} ${x.as4user} ${STATUS_TEXT[x.trstatus] || x.trstatus}`)
      })),
      objectCount: new Set(realObjects.map(o => `${o.pgmid} ${o.object} ${o.obj_name}`)).size,
      target: sid, client, description,
      ...(inactive.length ? { inactiveObjects: inactive } : {})
    };

    if (args.dryRun === true) {
      return this.success({ dryRun: true, plan, steps });
    }
    if (inactive.length && args.allowInactive !== true) {
      this.fail(
        `transport_to_qa: stopped before creating the ToC — ${inactive.length} object(s) have inactive versions, ` +
        `the ToC would carry the old active code: ${inactive.slice(0, 20).join('; ')}${inactive.length > 20 ? ' …' : ''}. ` +
        `Activate them (abap_activate) and call again, or pass allowInactive=true.`
      );
    }

    // 4. Create the ToC and copy every source request and task into it.
    const sourceList = sourceNumbers.map(n => `( \`${n}\` )`).join(' ');
    const createLines = await this.abap(
      `DATA ls_header TYPE trwbo_request_header.\n` +
      `DATA lv_src TYPE trkorr.\n` +
      `CALL FUNCTION 'TR_INSERT_REQUEST_WITH_TASKS'\n` +
      `  EXPORTING iv_type = 'T'\n` +
      `            iv_text = ${this.abapLiteral(description)}\n` +
      `            iv_owner = sy-uname\n` +
      `            iv_target = '${target}'\n` +
      `  IMPORTING es_request_header = ls_header\n` +
      `  EXCEPTIONS insert_failed = 1 enqueue_failed = 2 OTHERS = 3.\n` +
      `IF sy-subrc <> 0.\n` +
      `  DATA(lv_err) = |rc { sy-subrc }|.\n` +
      `  IF sy-msgid IS NOT INITIAL.\n` +
      `    MESSAGE ID sy-msgid TYPE 'S' NUMBER sy-msgno WITH sy-msgv1 sy-msgv2 sy-msgv3 sy-msgv4 INTO lv_err.\n` +
      `  ENDIF.\n` +
      `  out->write( |ERR^{ lv_err }| ).\n` +
      `  RETURN.\n` +
      `ENDIF.\n` +
      `COMMIT WORK AND WAIT.\n` +
      `DATA(lv_toc) = ls_header-trkorr.\n` +
      `out->write( |TOC^{ lv_toc }| ).\n` +
      `LOOP AT VALUE string_table( ${sourceList} ) INTO DATA(lv_s).\n` +
      `  lv_src = lv_s.\n` +
      `  CLEAR sy-msgid.\n` +
      `  CALL FUNCTION 'TR_COPY_COMM'\n` +
      `    EXPORTING wi_dialog = ' ' wi_trkorr_from = lv_src wi_trkorr_to = lv_toc\n` +
      `              wi_without_documentation = ' '\n` +
      `    EXCEPTIONS OTHERS = 1.\n` +
      `  DATA(lv_crc) = sy-subrc.\n` +
      `  DATA(lv_cmsg) = ||.\n` +
      `  IF lv_crc <> 0 AND sy-msgid IS NOT INITIAL.\n` +
      `    MESSAGE ID sy-msgid TYPE 'S' NUMBER sy-msgno WITH sy-msgv1 sy-msgv2 sy-msgv3 sy-msgv4 INTO lv_cmsg.\n` +
      `  ENDIF.\n` +
      `  out->write( |COPY^{ lv_src }^{ lv_crc }^{ lv_cmsg }| ).\n` +
      `ENDLOOP.\n` +
      `COMMIT WORK AND WAIT.\n` +
      `SELECT COUNT(*) FROM e071 WHERE trkorr = @lv_toc AND pgmid <> 'CORR' INTO @DATA(lv_cnt).\n` +
      `SELECT COUNT(*) FROM e071k WHERE trkorr = @lv_toc INTO @DATA(lv_cntk).\n` +
      `out->write( |COUNT^{ lv_cnt }^{ lv_cntk }| ).`,
      'ZCL_TMP_TOC_CREATE');

    const err = createLines.find(l => l.startsWith('ERR^'));
    if (err) this.fail(`transport_to_qa: SAP could not create the transport of copies to ${target}: ${err.slice(4)}`);
    const toc = (createLines.find(l => l.startsWith('TOC^')) || '').slice(4).trim();
    if (!toc) this.fail(`transport_to_qa: no ToC number returned. Output: ${createLines.join(' | ')}`);
    const copyFails = createLines.filter(l => l.startsWith('COPY^')).map(l => l.split('^')).filter(p => p[2] !== '0');
    const [, cnt, cntk] = (createLines.find(l => l.startsWith('COUNT^')) || 'COUNT^0^0').split('^');
    steps.push(`ToC ${toc} created (target ${target}), ${cnt} object entries + ${cntk} table keys copied from ${sourceNumbers.join(', ')}`);

    if (copyFails.length || Number(cnt) === 0) {
      // Never release a partial copy — remove the ToC so nothing half-done reaches QA.
      let removed = false;
      try { await this.withSession(() => this.adtclient.transportDelete(toc)); removed = true; } catch (_) {}
      this.fail(
        `transport_to_qa: copying into ToC ${toc} failed (${copyFails.map(p => `${p[1]}: ${p[3] || 'rc ' + p[2]}`).join('; ') || 'no objects copied'}). ` +
        (removed ? `The ToC was deleted again; nothing was released.` : `ToC ${toc} was left unreleased — delete it in SE09.`)
      );
    }

    const result: any = { toc, target: sid, client, description, sources: plan.sources.map(s => s.request), objectCount: Number(cnt), steps };
    if (args.release === false) {
      steps.push('not released (release=false)');
      return this.success({ ...result, released: false });
    }

    // 5. Release (ignoring locks — the objects are locked in the original requests).
    const tocRow: TrRow = { trkorr: toc, trfunction: 'T', trstatus: 'D', tarsystem: target, as4user: this.sessionUser(), strkorr: '', text: description };
    const rel = await this.releaseAndWait(tocRow, { ignoreAtc: false, ignoreLocks: true });
    result.release = rel;
    // Export runs right after the release; give it time to finish before reading its rc / importing.
    let log = await this.transportLog(toc);
    for (let i = 0; i < 6 && log.exportRc === undefined; i++) {
      await new Promise(r => setTimeout(r, 3000));
      log = await this.transportLog(toc);
    }
    result.exportRc = log.exportRc;
    steps.push(`released (status ${rel.trStatusText}), export rc ${log.exportRc ?? 'not yet logged'}`);
    if (log.exportRc !== undefined && log.exportRc >= 8) {
      this.fail(`transport_to_qa: ToC ${toc} released but the export ended with rc ${log.exportRc} — not imported. Check the export log in SE09. Steps: ${steps.join(' → ')}`);
    }
    if (args.import === false) {
      steps.push(`waiting in the ${sid} import queue (import=false)`);
      return this.success({ ...result, released: true, imported: false });
    }

    // 6. Import into QA (from inside QA when a qaSystem is configured, else through TMS from here).
    const imp = await this.importIntoQa(toc, sid, client, { fresh: true });
    result.importVia = imp.via;
    if (!imp.imported) {
      steps.push(`import not done: ${imp.problem}`);
      return this.success({
        ...result, released: true, imported: false,
        importProblem: imp.problem,
        importAttempts: imp.attempts,
        next: this.importNext(toc, sid, client)
      });
    }
    steps.push(`imported into ${sid}/${client} via ${imp.via}${imp.rc !== undefined ? `, tp rc ${imp.rc}` : ''}`);
    return this.success({
      ...result, released: true, imported: true,
      ...(imp.rc !== undefined ? { importRc: imp.rc } : {}),
      ...(imp.message ? { importMessage: imp.message } : {}),
      ...this.rcNote(imp.rc)
    });
  }

  // ─── import into QA ───────────────────────────────────────────────────────

  private rcNote(rc?: number): Record<string, string> {
    if (rc === 4) return { note: 'Import finished with warnings (rc 4) — usually harmless; see the import log in STMS.' };
    if (rc !== undefined && rc >= 8) return { warning: `Import finished with errors (rc ${rc}) — objects may be missing or not generated in QA; check the import log in STMS (QA).` };
    return {};
  }

  private importNext(toc: string, sid: string, client: string): string {
    const active = this.activeSystem();
    const setup = active && !active.qaSystem
      ? ` To let the tools import from inside QA, add "qaSystem": "<QA entry>" to "${active.name}" in the systems file and "allowImport": true to the QA entry (SOAP RFC /sap/bc/soap/rfc must be active in QA).`
      : '';
    return `${toc} is released but not imported into ${sid}. Retry with transport_import (transport ${toc}), ` +
      `or import it in ${sid}: STMS_IMPORT → Refresh → select ${toc} → Import Request, client ${client}. ` +
      `STMS opens the queue as it was last read (time in the list header); with separate transport directories (transport groups) ` +
      `Refresh brings the request in and "Import Request" copies its files before importing; "Extras → Other Requests → Add" does not copy them (tp 0247).${setup}`;
  }

  /** The QA entry of the connected system (systems file "qaSystem"), or why it cannot be used. */
  private qaEntry(): { sys?: SystemDef; why?: string } {
    const active = this.activeSystem();
    if (!active?.qaSystem) return {};
    const qa = loadRegistry().systems.get(active.qaSystem);
    if (!qa) return { why: `qaSystem "${active.qaSystem}" of ${active.name} is not defined in the systems file` };
    if (!qa.password) return { why: `qaSystem "${qa.name}" has no password in the systems file` };
    if (qa.readOnly && !qa.allowImport) {
      return { why: `qaSystem "${qa.name}" is readOnly — add "allowImport": true to it in the systems file to let the transport tools import there` };
    }
    return { sys: qa };
  }

  /**
   * The latest tp run of the request in QA (table TPALOG of QA): imported when it contains the
   * main import step I (or DDIC import H / activation A), rc = highest return code of that run.
   */
  private async qaImportLog(qa: SystemDef, trkorr: string, sid: string): Promise<{ imported: boolean; rc?: number; steps: string[]; time?: string }> {
    const rows = await readTable(qa, 'TPALOG', ['TRTIME', 'TRSTEP', 'RETCODE', 'TRCLI', 'TPSTAT_KEY'],
      [`TRKORR = '${trkorr}' AND TARSYSTEM = '${sid}'`]);
    const runs = new Map<string, typeof rows>();
    for (const r of rows) {
      if (!r.TPSTAT_KEY) continue;
      runs.set(r.TPSTAT_KEY, [...(runs.get(r.TPSTAT_KEY) || []), r]);
    }
    const importRuns = [...runs.entries()]
      .filter(([, rs]) => rs.some(r => ['I', 'H', 'A'].includes(r.TRSTEP)))
      .sort(([a], [b]) => a.localeCompare(b));
    const last = importRuns[importRuns.length - 1]?.[1];
    if (!last) return { imported: false, steps: [] };
    const rc = Math.max(...last.map(r => Number(r.RETCODE) || 0));
    const time = last.map(r => r.TRTIME).sort().pop();
    return { imported: true, rc, time, steps: last.sort((a, b) => a.TRTIME.localeCompare(b.TRTIME)).map(r => `${r.TRSTEP}:${Number(r.RETCODE) || 0}`) };
  }

  /** Import from inside QA: SOAP RFC CTS_API_IMPORT_CHANGE_REQUEST (QA imports into itself — no TMSSUP logon). */
  private async importViaQa(qa: SystemDef, trkorr: string, sid: string, client: string): Promise<ImportOutcome> {
    const via = `${qa.name} (inside ${sid}, CTS_API_IMPORT_CHANGE_REQUEST)`;
    const info = await callSoapRfc(qa, 'RFC_SYSTEM_INFO', '', 60_000);
    const qaSid = (xmlValue(info.body, 'RFCSYSID') || '').trim();
    if (qaSid !== sid) {
      return { imported: false, via, problem: `qaSystem "${qa.name}" is ${qaSid || 'an unknown system'}, not ${sid} — fix "qaSystem" in the systems file`, attempts: [] };
    }

    await this.notify(`Importing ${trkorr} into ${sid} client ${client} from inside ${sid}…`);
    let body = '';
    try {
      body = (await callSoapRfc(qa, 'CTS_API_IMPORT_CHANGE_REQUEST',
        `<CLIENT>${xmlEscape(client)}</CLIENT>` +
        `<REQUESTS><item><REQUEST>${xmlEscape(trkorr)}</REQUEST><RETCODE></RETCODE></item></REQUESTS>` +
        `<SYSTEM>${xmlEscape(sid)}</SYSTEM>`)).body;
    } catch (e: any) {
      if (!(e instanceof SoapRfcError) || e.kind !== 'timeout') throw e;
      // The import keeps running in QA after the HTTP answer timed out — follow it in the log.
      for (let i = 0; i < 20; i++) {
        await new Promise(r => setTimeout(r, 15_000));
        const log = await this.qaImportLog(qa, trkorr, sid).catch(() => undefined);
        if (log?.imported && log.steps.some(s => s.startsWith('G:'))) {
          return { imported: true, via, rc: log.rc, message: `answer timed out; import log: ${log.steps.join(' ')}`, attempts: [] };
        }
      }
      return { imported: false, via, problem: `${e.message}; the import may still be running in ${sid} — check STMS_IMPORT there or call transport_import again later`, attempts: [] };
    }

    // Top-level RETCODE/MESSAGE (the REQUESTS table carries a RETCODE per request as well).
    const top = body.replace(/<REQUESTS>[\s\S]*?<\/REQUESTS>/, '');
    const retcode = (xmlValue(top, 'RETCODE') || '').trim();
    const message = (xmlValue(top, 'MESSAGE') || '').trim();
    const item = xmlItems(body, 'REQUESTS').find(i => (xmlValue(i, 'REQUEST') || '').trim() === trkorr);
    const reqRc = item ? (xmlValue(item, 'RETCODE') || '').trim() : '';

    const log = await this.qaImportLog(qa, trkorr, sid).catch(() => undefined);
    const rc = log?.imported ? log.rc : (reqRc === '008' || retcode === '009' ? 8 : undefined);
    // 000 = imported (tp rc <= 7), 009 = tp rc 8 (imported with errors); others: not imported.
    if (retcode === '000' || retcode === '009' || reqRc === '000' || reqRc === '008' || log?.imported) {
      return { imported: true, via, rc, message: message || undefined, attempts: [] };
    }
    const why = await this.qaTmsDiagnosis(qa, trkorr);
    const meaning: Record<string, string> = {
      '001': 'system missing', '002': `${sid} is not an active system of the transport domain`, '003': 'client missing',
      '004': 'client table of the QA system not readable', '005': 'client table of the QA system not readable',
      '006': `client ${client} does not exist in ${sid}`, '007': 'no request given', '008': 'the import could not be started',
      '010': 'tp ended with rc > 8 (import aborted)', '011': `no import authorization for ${qa.user} in ${sid} (S_CTS_ADMI)`,
      '012': 'TMS reported an error', '013': 'import log not readable'
    };
    return {
      imported: false, via,
      problem: `CTS_API_IMPORT_CHANGE_REQUEST rc ${retcode || '?'}${meaning[retcode] ? ` (${meaning[retcode]})` : ''}${message ? `: ${message}` : ''}` +
        (why ? ` — ${why}` : ''),
      attempts: []
    };
  }

  /**
   * Why TMS refused, from the TMS alert log of QA (TMSALOG).
   * tp 0247 on ADDTOBUFFER = data/cofile missing in QA's transport directory: DEV and QA are in
   * different transport groups. STMS_IMPORT opens the queue as it was last read; Refresh reads it again
   * and brings new requests of the other group in without files (TMS_MGR_READ_TRANSPORT_QUEUE →
   * TMS_MGR_TRANSMIT_TR_QUEUE without FTP). STMS "Import Request" copies the files of the selected
   * request in its screen layer (TMS_UI_IMPORT_TR_REQUEST → TMS_MGR_TRANSMIT_TR_QUEUE) and imports.
   * "Other Requests → Add" and CTS_API_IMPORT_CHANGE_REQUEST only run ADDTOBUFFER → 0247.
   * A request deleted from the QA queue (DELFROMBUFFER) is not pulled in again: its entry in the
   * other group's buffer is already committed as transferred (seen in a customer landscape, 2026-12-17).
   */
  private async qaTmsDiagnosis(qa: SystemDef, trkorr: string): Promise<string> {
    try {
      const byTime = (a: Record<string, string>, b: Record<string, string>) =>
        (a.CURDATE + a.CURTIME).localeCompare(b.CURDATE + b.CURTIME);
      const parts: string[] = [];
      const deleted = (await readTable(qa, 'TMSALOG', ['CURDATE', 'CURTIME', 'CURUSER'],
        [`TEXT LIKE 'DELFROMBUFFER : ${trkorr}%'`]).catch(() => [])).sort(byTime).pop();
      if (deleted) {
        parts.push(`${trkorr} was deleted from the import queue of ${qa.name} on ${this.fmtTmsTime(deleted.CURDATE, deleted.CURTIME)} ` +
          `by ${deleted.CURUSER} (STMS → Delete Request). A deleted request does not come back into the queue by itself, ` +
          `and Add cannot copy its files. Check whether its objects already reached QA with another request; ` +
          `otherwise create a new transport of copies (transport_to_qa) and import that one.`);
      }
      const rows = await readTable(qa, 'TMSALOG', ['CURDATE', 'CURTIME', 'FUNCTION', 'ERROR', 'MSGV1', 'MSGV2'],
        [`MSGV4 = '${trkorr}' AND ERROR <> 'OK'`]);
      const last = rows.sort(byTime).pop();
      if (last?.MSGV1 === '0247') {
        parts.push(`tp ${last.MSGV1} "${last.MSGV2}": the data file / cofile of ${trkorr} is not in the transport directory of ${qa.name} — ` +
          `DEV and QA use different transport directories (transport groups). Only STMS "Import Request" in QA ` +
          `(request in the queue, dialog session) copies the files; Add and the RFC import APIs do not.`);
      } else if (last) {
        parts.push(`TMS alert ${last.FUNCTION} ${last.ERROR}${last.MSGV1 ? ` ${last.MSGV1}` : ''}${last.MSGV2 ? ` ${last.MSGV2}` : ''}`);
      }
      return parts.join(' ');
    } catch (_) {
      return '';
    }
  }

  private fmtTmsTime(date: string, time: string): string {
    return `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)} ${time.slice(0, 2)}:${time.slice(2, 4)}`;
  }

  /** Import through TMS from the connected (development) system — needs a TMS logon to QA in many landscapes. */
  private async importViaDev(trkorr: string, sid: string, client: string): Promise<ImportOutcome> {
    const via = `TMS from ${this.activeSystem()?.name || 'the connected system'} (TMS_MGR_IMPORT_TR_REQUEST)`;
    await this.notify(`Importing ${trkorr} into ${sid} client ${client} through TMS…`);
    let impLines: string[] = [];
    let impError = '';
    try {
      impLines = await this.abap(
        `DATA lv_rc  TYPE stpa-retcode.\n` +
        `DATA ls_exc TYPE stmscalert.\n` +
        `DATA lv_txt TYPE string.\n` +
        `CALL FUNCTION 'TMS_MGR_IMPORT_TR_REQUEST'\n` +
        `  EXPORTING iv_system = '${sid}'\n` +
        `            iv_request = '${trkorr}'\n` +
        `            iv_client = '${client.replace(/[^0-9]/g, '')}'\n` +
        `            iv_monitor = ' '\n` +
        `            iv_verbose = ' '\n` +
        `  IMPORTING ev_tp_ret_code = lv_rc\n` +
        `            es_exception = ls_exc\n` +
        `  EXCEPTIONS read_config_failed = 1 table_of_requests_is_empty = 2 OTHERS = 3.\n` +
        `DATA(lv_subrc) = sy-subrc.\n` +
        `IF lv_subrc <> 0 AND sy-msgid IS NOT INITIAL.\n` +
        `  MESSAGE ID sy-msgid TYPE 'S' NUMBER sy-msgno WITH sy-msgv1 sy-msgv2 sy-msgv3 sy-msgv4 INTO lv_txt.\n` +
        `ELSEIF ls_exc-msgid IS NOT INITIAL.\n` +
        `  MESSAGE ID ls_exc-msgid TYPE 'S' NUMBER ls_exc-msgno WITH ls_exc-msgv1 ls_exc-msgv2 ls_exc-msgv3 ls_exc-msgv4 INTO lv_txt.\n` +
        `ELSE.\n` +
        `  lv_txt = ls_exc-text.\n` +
        `ENDIF.\n` +
        `out->write( |IMP^{ lv_subrc }^{ lv_rc }^{ ls_exc-error }^{ lv_txt }| ).`,
        'ZCL_TMP_TOC_IMPORT');
    } catch (e: any) {
      impError = e?.message || String(e);
    }
    const imp = (impLines.find(l => l.startsWith('IMP^')) || '').split('^');
    const subrc = Number(imp[1] ?? NaN), tpRc = Number(imp[2] ?? NaN), alert = (imp[3] || '').trim(), text = (imp[4] || '').trim();
    const importOk = !impError && subrc === 0 && !alert && Number.isFinite(tpRc) && tpRc < 8;

    if (!importOk) {
      const why = impError
        ? `the import call could not run in the background (${impError.slice(0, 300)})`
        : `TMS answered ${text || alert || `rc ${imp[2]}`} (subrc ${imp[1]}, tp rc ${imp[2]})` +
          (/communication|TMSSUP|logon|anmeld/i.test(text) ? ' — the TMS destination to QA asks for an interactive logon, which a background call cannot answer' : '');
      return { imported: false, via, problem: why, attempts: [] };
    }
    return { imported: true, via, rc: tpRc, attempts: [] };
  }

  /**
   * Import a released request into QA: from inside QA when the connected system names a usable
   * qaSystem (falls back to TMS from here only when QA cannot be reached that way), else through TMS.
   * Unless `fresh`/`again`, the QA import log is read first so a retry does not import twice.
   */
  private async importIntoQa(trkorr: string, sid: string, client: string, opts: { again?: boolean; fresh?: boolean } = {}): Promise<ImportOutcome> {
    const attempts: string[] = [];
    const { sys: qa, why } = this.qaEntry();
    if (why) attempts.push(`import inside QA not possible: ${why}`);

    if (qa) {
      if (!opts.again && !opts.fresh) {
        try {
          const log = await this.qaImportLog(qa, trkorr, sid);
          if (log.imported) {
            return {
              imported: true, alreadyImported: true, via: `${qa.name} import log (TPALOG)`, rc: log.rc,
              message: `already imported into ${sid}${log.time ? ` at ${this.fmtTrTime(log.time)}` : ''} (steps ${log.steps.join(' ')}) — pass again=true to import it again`,
              attempts
            };
          }
        } catch (e: any) {
          if (e instanceof SoapRfcError && e.kind === 'logon') return { imported: false, via: qa.name, problem: e.message, attempts };
          attempts.push(`QA import log not readable: ${e?.message || e}`);
        }
      }
      // Separate transport groups: only STMS "Import Request" in a QA dialog session copies the files.
      // The RFC routes would only leave tp 0247 alerts in QA's TMS alert monitor.
      const srcSid = trkorr.slice(0, 3);
      const groups = await this.transportGroups(qa, [srcSid, sid]).catch(() => new Map<string, string>());
      const separate = !!groups.get(srcSid) && !!groups.get(sid) && groups.get(srcSid) !== groups.get(sid);
      if (separate) {
        attempts.push(`${srcSid} (${groups.get(srcSid)}) and ${sid} (${groups.get(sid)}) are in different transport groups — import through STMS in ${sid}`);
        try {
          const out = await this.importViaGui(qa, trkorr, sid, client, opts.again === true);
          return { ...out, attempts: [...attempts, ...out.attempts] };
        } catch (e: any) {
          return { imported: false, via: `${qa.name} Web GUI`, problem: `STMS in the Web GUI failed: ${e?.message || e}`, attempts };
        }
      }
      try {
        const out = await this.importViaQa(qa, trkorr, sid, client);
        if (!out.imported && /\b0247\b/.test(out.problem || '')) {
          attempts.push(`inside ${sid} via ${qa.name}: ${out.problem}`);
          const gui = await this.importViaGui(qa, trkorr, sid, client, opts.again === true);
          return { ...gui, attempts: [...attempts, ...gui.attempts] };
        }
        return { ...out, attempts: [...attempts, ...out.attempts] };
      } catch (e: any) {
        attempts.push(`inside ${sid} via ${qa.name}: ${e?.message || e}`);
        // A refused logon must not be repeated (it counts as a failed logon in QA).
        if (e instanceof SoapRfcError && e.kind === 'logon') return { imported: false, via: qa.name, problem: e.message, attempts };
        // Service unavailable / network → try the TMS route from the connected system.
      }
    }

    const dev = await this.importViaDev(trkorr, sid, client);
    return { ...dev, attempts: [...attempts, ...dev.attempts] };
  }

  /** Transport group (TMSCSYS-NFSGRP, as QA's TMS configuration knows it) of each system. */
  private async transportGroups(qa: SystemDef, sids: string[]): Promise<Map<string, string>> {
    const rows = await readTable(qa, 'TMSCSYS', ['SYSNAM', 'NFSGRP'],
      [sids.map(s => `SYSNAM = '${s.replace(/[^A-Z0-9]/gi, '')}'`).join(' OR ')]);
    return new Map(rows.map(r => [r.SYSNAM, r.NFSGRP]));
  }

  /**
   * STMS "Import Request" in a Web GUI dialog session of QA (lib/stmsGui.ts), then follow the
   * asynchronous import in QA's TPALOG until its last step (G) or an abort (rc >= 12).
   */
  private async importViaGui(qa: SystemDef, trkorr: string, sid: string, client: string, again: boolean): Promise<ImportOutcome> {
    const via = `${qa.name} Web GUI (STMS Import Request as ${qa.user})`;
    await this.notify(`Importing ${trkorr} into ${sid} client ${client} through STMS in the Web GUI of ${qa.name}…`);
    const before = await this.qaImportLog(qa, trkorr, sid).catch(() => undefined);
    const run = await stmsImportRequest(qa, trkorr, sid, client, { again });
    const trail = `STMS: ${run.trail.join(' | ')}`;
    if (!run.started) {
      const why = await this.qaTmsDiagnosis(qa, trkorr);
      return { imported: false, via, problem: `${run.problem}${why ? ` — ${why}` : ''}`, attempts: [trail] };
    }
    await this.notify(`Import of ${trkorr} started in ${sid} — following it in the import log…`);
    let last: { steps: string[] } | undefined;
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 10_000));
      const log = await this.qaImportLog(qa, trkorr, sid).catch(() => undefined);
      if (!log?.imported || (before?.imported && log.time === before.time)) continue;
      last = log;
      if (log.steps.some(s => s.startsWith('G:')) || (log.rc ?? 0) >= 12) {
        return { imported: true, via, rc: log.rc, message: `import log: ${log.steps.join(' ')}`, attempts: [trail] };
      }
    }
    return {
      imported: false, via,
      problem: `import started in ${sid} but not finished after 10 minutes${last ? ` (steps so far: ${last.steps.join(' ')})` : ''} — check STMS_IMPORT → Import Monitor in ${sid}`,
      attempts: [trail]
    };
  }

  private fmtTrTime(t: string): string {
    return /^\d{14}$/.test(t) ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)} ${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12, 14)}` : t;
  }

  // ─── transport_import ─────────────────────────────────────────────────────

  private async handleImport(args: any): Promise<any> {
    const nr = this.normTrkorr(args.transport);
    const rows = await this.sql(`SELECT trkorr, trfunction, trstatus, tarsystem, strkorr FROM e070 WHERE trkorr = '${nr}'`, 1);
    if (!rows.length) this.fail(`transport_import: ${nr} does not exist in this system — connect to the system it was released in.`);
    const row = rows[0];
    const strkorr = String(row.STRKORR || '').trim();
    if (strkorr) this.fail(`transport_import: ${nr} is a task — import its request ${strkorr}.`);
    let st = String(row.TRSTATUS || '').trim();
    if (st === 'O') st = await this.waitReleased(nr, 60);
    if (!(st === 'R' || st === 'N')) {
      this.fail(`transport_import: ${nr} is not released (status ${STATUS_TEXT[st] || st}) — release it first (transport_release), or use transport_to_qa for a ToC.`);
    }

    const target = String(args.target || row.TARSYSTEM || '').trim().toUpperCase();
    if (!target) this.fail(`transport_import: ${nr} has no transport target (local request) — pass target with the QA system ID.`);
    if (target.startsWith('/')) this.fail(`transport_import: ${nr} targets the transport group ${target} — pass target with the QA system ID.`);
    const [sid, routeClient] = target.split('.');
    let client = String(args.client || routeClient || '').trim();
    if (!client) {
      try {
        const c = await this.sql(`SELECT tarclient FROM e070c WHERE trkorr = '${nr}'`, 1);
        client = String(c[0]?.TARCLIENT || '').trim();
      } catch (_) { /* E070C not readable — fall back below */ }
    }
    if (!client) client = String((this.adtclient as any).client || (this.adtclient as any).h?.client || '').trim();

    const imp = await this.importIntoQa(nr, sid, client, { again: args.again === true });
    const base = { transport: nr, target: sid, client, via: imp.via, ...(imp.attempts.length ? { attempts: imp.attempts } : {}) };
    if (!imp.imported) {
      this.fail(`transport_import: ${nr} was not imported into ${sid}/${client} — ${imp.problem}. ` +
        (imp.attempts.length ? `Tried: ${imp.attempts.join(' | ')}. ` : '') + this.importNext(nr, sid, client));
    }
    return this.success({
      ...base, imported: true,
      ...(imp.alreadyImported ? { alreadyImported: true } : {}),
      ...(imp.rc !== undefined ? { importRc: imp.rc } : {}),
      ...(imp.message ? { message: imp.message } : {}),
      ...this.rcNote(imp.rc)
    });
  }

  // ─── read-only tools ──────────────────────────────────────────────────────

  private async handleList(args: any): Promise<any> {
    const user = String(args.user || this.sessionUser()).toUpperCase();
    const fromE070 = async (reason: string) => {
      const rows = await this.sql(
        `SELECT trkorr, trfunction, tarsystem, as4date FROM e070 WHERE as4user = '${user.replace(/[^A-Z0-9_]/g, '')}' ` +
        `AND trstatus IN ('D','L') AND strkorr = ''`, 500);
      const texts = await this.loadTexts(rows.map((r: any) => String(r.TRKORR).trim()));
      const list = rows.map((r: any) => ({
        transport: String(r.TRKORR).trim(), type: TYPE_TEXT[String(r.TRFUNCTION).trim()] || r.TRFUNCTION,
        target: String(r.TARSYSTEM || '').trim(), date: r.AS4DATE, text: texts.get(String(r.TRKORR).trim()) || ''
      }));
      return this.success({ user, source: 'E070', note: reason, count: list.length, transports: list });
    };
    try {
      const transports = await this.withSession(() => this.adtclient.userTransports(user));
      const wb = transports?.workbench ?? [];
      const cu = transports?.customizing ?? [];
      // The ADT CTS endpoint may return empty arrays even when transports exist.
      if (wb.length === 0 && cu.length === 0) return fromE070('ADT returned no transports — read from E070.');
      return this.success({ transports });
    } catch (error: any) {
      // Some releases answer 400 to the ADT transport organizer query — E070 always works.
      try {
        return await fromE070(`ADT transport list failed (${String(error?.message || error).slice(0, 120)}) — read from E070.`);
      } catch (_) {
        this.fail(formatError('transport_list', error));
      }
    }
  }

  private async handleContents(args: any): Promise<any> {
    const nr = this.normTrkorr(args.transport);
    const limit = Math.max(1, Number(args.limit) || 400);
    try {
      const trees = await this.loadTrees([nr]);
      const tree = [...trees.values()][0];
      const isTask = tree.trkorr !== nr;
      const numbers = isTask ? [nr] : [tree.trkorr, ...tree.tasks.map(t => t.trkorr)];
      const objects = await this.loadObjects(numbers);
      // One line per distinct object; the same object in request and task is listed once.
      const lines = new Map<string, Set<string>>();
      for (const o of objects) {
        const key = `${o.pgmid} ${o.object} ${o.obj_name}`;
        if (!lines.has(key)) lines.set(key, new Set());
        lines.get(key)!.add(o.trkorr);
      }
      const all = [...lines.entries()].map(([k, where]) =>
        numbers.length > 1 && !(where.size === 1 && where.has(tree.trkorr)) ? `${k}  [${[...where].join(',')}]` : k);
      return this.success({
        transport: nr,
        type: TYPE_TEXT[(isTask ? tree.tasks.find(t => t.trkorr === nr)! : tree).trfunction] || tree.trfunction,
        ...(isTask ? { request: tree.trkorr } : {}),
        text: tree.text, owner: tree.as4user, trStatus: STATUS_TEXT[tree.trstatus] || tree.trstatus, target: tree.tarsystem,
        ...(!isTask && tree.tasks.length ? { tasks: tree.tasks.map(t => `${t.trkorr} ${t.as4user} ${STATUS_TEXT[t.trstatus] || t.trstatus}`) } : {}),
        count: all.length,
        objects: all.slice(0, limit),
        ...(all.length > limit ? { truncated: `${all.length - limit} more — pass a higher limit` } : {})
      });
    } catch (error: any) {
      if (error instanceof McpError) throw error;
      this.fail(formatError(`transport_contents(${args.transport})`, error));
    }
  }

  private async handleInfo(args: any): Promise<any> {
    // A transport number instead of an object: show its contents instead of failing.
    const candidate = args.transport || (!args.type ? args.name : undefined);
    if (candidate && TRKORR_RE.test(String(candidate).trim().toUpperCase())) {
      return this.handleContents({ transport: candidate });
    }
    if (!args.name || !args.type) {
      this.fail('transport_info requires name (object name, e.g. ZCL_MY_CLASS) and type (e.g. CLAS, DDLS). ' +
        'To see objects on a transport number, pass transport or use transport_contents.');
    }
    const sourceUrl = buildSourceUrl(args.name, args.type);
    try {
      const info = await this.withSession(() =>
        this.adtclient.transportInfo(sourceUrl)
      );
      return this.success({ name: args.name, transportInfo: info });
    } catch (error: any) {
      this.fail(formatError(`transport_info(${args.name})`, error));
    }
  }
}
