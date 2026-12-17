/**
 * Pure helpers for editing and comparing ABAP source text.
 *
 * ADT returns source with CRLF line ends; text written by a model has LF. Every comparison and
 * find/replace here works on LF text, and the caller restores the original line ends before writing.
 */
import { createHash } from 'crypto';

export type Eol = '\r\n' | '\n';

export function eolOf(text: string): Eol {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function toLf(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

export function withEol(lfText: string, eol: Eol): string {
  return eol === '\n' ? lfText : lfText.replace(/\n/g, eol);
}

/** Lines that carry content, with their 1-based line numbers; trailing blanks removed. */
function contentLines(text: string): Array<{ no: number; text: string }> {
  return toLf(text).split('\n')
    .map((l, i) => ({ no: i + 1, text: l.replace(/[ \t]+$/, '') }))
    .filter(l => l.text !== '');
}

/**
 * Comparable form: LF, no trailing blanks, no empty lines. Empty lines carry no meaning in ABAP, and SAP
 * adds some itself (e.g. after a function module's signature), so they must not make two sources differ.
 */
export function normalizeSource(text: string): string {
  return contentLines(text).map(l => l.text).join('\n');
}

/** Short hash of the comparable form — equal for sources that differ only in line ends or trailing blanks. */
export function sourceHash(text: string): string {
  return createHash('sha256').update(normalizeSource(text), 'utf8').digest('hex').slice(0, 16);
}

/** Number of lines, not counting trailing empty lines. */
export function lineCount(text: string): number {
  const t = toLf(text).replace(/\s+$/, '');
  return t ? t.split('\n').length : 0;
}

/**
 * First content line where two sources differ (empty lines and trailing blanks ignored); undefined when
 * equal. line is the line number in a.
 */
export function firstDifference(a: string, b: string): { line: number; a: string; b: string } | undefined {
  const la = contentLines(a);
  const lb = contentLines(b);
  const n = Math.max(la.length, lb.length);
  for (let i = 0; i < n; i++) {
    if (la[i]?.text !== lb[i]?.text) {
      const line = la[i]?.no ?? (la.length ? la[la.length - 1].no + 1 : 1);
      return { line, a: la[i]?.text ?? '<end of source>', b: lb[i]?.text ?? '<end of source>' };
    }
  }
  return undefined;
}

export interface EditSpec {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export type EditResult =
  | { ok: true; text: string; replacements: number; tolerant: boolean }
  | { ok: false; reason: 'empty' | 'not_found' | 'ambiguous'; count: number };

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Apply one find/replace to LF text. Exact match first. When that finds nothing, retry with any run of
 * whitespace (spaces, tabs, line ends) in old_string matching any run of whitespace in the text — this
 * absorbs indentation and trailing-blank differences. Either way the match must be unique unless
 * replace_all is set.
 */
export function applyEdit(lfText: string, edit: EditSpec): EditResult {
  const old = toLf(edit.old_string ?? '');
  const rep = toLf(edit.new_string ?? '');
  if (!old.trim()) return { ok: false, reason: 'empty', count: 0 };

  const exact = lfText.split(old).length - 1;
  if (exact > 1 && !edit.replace_all) return { ok: false, reason: 'ambiguous', count: exact };
  if (exact >= 1) {
    const text = edit.replace_all ? lfText.split(old).join(rep) : replaceFirst(lfText, old, rep);
    return { ok: true, text, replacements: edit.replace_all ? exact : 1, tolerant: false };
  }

  // Whitespace-tolerant retry. Leading/trailing whitespace of old_string is not part of the pattern,
  // so strip the same whitespace from the replacement to avoid doubling indentation or line ends.
  const parts = old.trim().split(/\s+/);
  const re = new RegExp(parts.map(escapeRe).join('\\s+'), 'g');
  const matches = lfText.match(re) || [];
  if (matches.length === 0) return { ok: false, reason: 'not_found', count: 0 };
  if (matches.length > 1 && !edit.replace_all) return { ok: false, reason: 'ambiguous', count: matches.length };
  const lead = old.match(/^\s*/)![0];
  const trail = old.match(/\s*$/)![0];
  let r = rep;
  if (lead && r.startsWith(lead)) r = r.slice(lead.length);
  if (trail && r.endsWith(trail)) r = r.slice(0, r.length - trail.length);
  let done = 0;
  const text = lfText.replace(re, (m) => (edit.replace_all || done++ === 0 ? r : m));
  return { ok: true, text, replacements: edit.replace_all ? matches.length : 1, tolerant: true };
}

/** Replace the first occurrence without String.replace's `$&` / `$'` pattern expansion. */
function replaceFirst(text: string, old: string, rep: string): string {
  const i = text.indexOf(old);
  return i < 0 ? text : text.slice(0, i) + rep + text.slice(i + old.length);
}

/**
 * Apply several edits in order; stops at the first one that fails.
 * Returns the edited LF text, or the index and reason of the failed edit.
 */
export function applyEdits(lfText: string, edits: EditSpec[]):
  | { ok: true; text: string; replacements: number; tolerant: number }
  | { ok: false; index: number; reason: 'empty' | 'not_found' | 'ambiguous'; count: number } {
  let text = lfText;
  let replacements = 0;
  let tolerant = 0;
  for (let i = 0; i < edits.length; i++) {
    const r = applyEdit(text, edits[i]);
    if (!r.ok) return { ok: false, index: i, reason: r.reason, count: r.count };
    text = r.text;
    replacements += r.replacements;
    if (r.tolerant) tolerant++;
  }
  return { ok: true, text, replacements, tolerant };
}

/** The edit list of a tool call: either `edits` or a single old_string/new_string pair. */
export function editsFromArgs(args: any): EditSpec[] {
  if (Array.isArray(args?.edits) && args.edits.length) return args.edits;
  if (args?.old_string !== undefined) {
    return [{ old_string: args.old_string, new_string: args.new_string ?? '', replace_all: args.replace_all === true }];
  }
  return [];
}

const PARAM_KEYWORDS = /\b(IMPORTING|EXPORTING|CHANGING|TABLES|EXCEPTIONS|RAISING)\b/i;

/**
 * True when a function module source declares parameters — in the FUNCTION statement (source-based
 * signature) or in the generated `*"` Local Interface comment block.
 */
export function fmHasParameters(source: string): boolean {
  const lf = toLf(source);
  if (/^\*"\s*(IMPORTING|EXPORTING|CHANGING|TABLES|EXCEPTIONS|RAISING)\b/im.test(lf)) return true;
  // FUNCTION statement: from the keyword to its closing period, ignoring comment lines and " comments.
  const code = lf.split('\n')
    .filter(l => !/^\s*\*/.test(l))
    .map(l => l.replace(/".*$/, ''))
    .join('\n');
  const m = /^\s*FUNCTION\s+([^\s.]+)([^.]*)\./im.exec(code);
  return !!m && PARAM_KEYWORDS.test(m[2]);
}

/** A temp class name that no parallel call uses: <base>_<6 random chars>, at most 30 characters. */
export function uniqueClassName(base: string): string {
  const suffix = Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, '0');
  return `${base.toUpperCase().slice(0, 23)}_${suffix}`;
}
