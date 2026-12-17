import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import { buildObjectUrl, buildSourceUrl, getSupportedTypes, NESTED_TYPES } from '../lib/urlBuilder.js';
import { formatError, parseAdtError } from '../lib/errors.js';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, isAbsolute } from 'path';
import {
  applyEdits, editsFromArgs, eolOf, firstDifference, fmHasParameters, lineCount, sourceHash, toLf, withEol,
  type EditSpec,
} from '../lib/sourceEdit.js';

const SUPPORTED = getSupportedTypes().join(', ');
const DDIC_NO_SOURCE = ['TABL', 'TABL/DT', 'TABL/DS', 'STRU'];

const EDITS_SCHEMA = {
  type: 'array',
  description:
    'Several replacements applied in order, then ONE syntax check and ONE write — use this when a change ' +
    'spans several places, or a statement is valid only after all parts changed. Each item: ' +
    '{old_string, new_string, replace_all?}. Instead of old_string/new_string.',
  items: {
    type: 'object',
    properties: {
      old_string: { type: 'string' },
      new_string: { type: 'string' },
      replace_all: { type: 'boolean' }
    },
    required: ['old_string', 'new_string']
  }
};
const MATCH_RULES =
  'Matching: line ends (CRLF from SAP, LF from you) never matter; multi-line old_string works. ' +
  'If the exact text is not found, a retry treats any run of spaces/tabs/line ends as equal (indentation, trailing blanks). ' +
  'The match must be unique unless replace_all=true.';

export class SourceHandlers extends BaseHandler {
  getTools(): ToolDefinition[] {
    return [
      {
        name: 'abap_get_source',
        annotations: { readOnlyHint: true },
        description:
          'Get the ABAP source code for any object by name and type. ' +
          'NOT for TABL or STRU — those are DDIC objects with no source; use abap_table instead. ' +
          'No URL construction needed — just provide the object name and type. ' +
          `Supported types: ${SUPPORTED}. ` +
          'For namespaced objects pass the raw name including slashes, e.g. /ABC/MY_CLASS. ' +
          'For large classes, use compact=true to get only the CLASS DEFINITION (method signatures, no bodies) — 10-30x smaller. ' +
          'Returns lines and hash; pass hash as base_hash to abap_set_source/abap_edit_source so the write is refused ' +
          'if the object changed in SAP since you read it. ' +
          'save_to=<absolute path> writes the source to a local file and returns only path, lines and hash — ' +
          'use it for large sources you will edit locally and write back with abap_set_source(source_file).',
        inputSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Object name, e.g. ZCL_MY_CLASS or /ABC/MY_CLASS'
            },
            version: {
              type: 'string',
              description: 'Which version to read: active, inactive or workingArea. Default: what the ADT editor shows — your inactive version if there is one, else the active one.'
            },
            save_to: {
              type: 'string',
              description: 'Absolute local file path. The source is written there (as SAP returns it) instead of into the result.'
            },
            type: {
              type: 'string',
              description: `Object type. FUGR/F = function group CONTAINER (no source — use abap_get_function_group to get all its source). FUGR/I = specific function group include (auto-discovers parent). FUGR/FF = specific function module source — provide fugr param if known. Other common: CLAS, PROG/I, PROG/P, DDLS/DF, ENHO/XHH. Full list: ${SUPPORTED}`
            },
            fugr: {
              type: 'string',
              description: 'Parent function group name. Required for FUGR/FF if auto-discovery fails. E.g. if FM is /ABC/010BWE_SC, fugr is /ABC/010BWE.'
            },
            compact: {
              type: 'boolean',
              description: 'If true and type=CLAS, strips all METHOD...ENDMETHOD bodies and returns only the CLASS DEFINITION block. Use this to understand a large class\'s interface without loading its full implementation.'
            }
          },
          required: ['name', 'type']
        }
      },
      {
        name: 'abap_set_source',
        annotations: { idempotentHint: true },
        description:
          'Write the WHOLE source of an object. Handles lock → write → unlock automatically. ' +
          'For a change to part of an object prefer abap_edit_source / abap_edit_method — they never resend the rest. ' +
          'For objects outside $TMP, provide a transport number. ' +
          'Reads the source back after writing and reports verified/lines/hash. ' +
          'base_hash (from abap_get_source) refuses the write if the object changed in SAP since you read it — ' +
          'use it whenever the source comes from a local file or an older read. ' +
          'For a function module (FUGR/FF) the write is refused if it would drop the parameter interface ' +
          '(send the full source including the FUNCTION ... IMPORTING/EXPORTING part). ' +
          'IMPORTANT: After writing source, call abap_activate to make it active.',
        inputSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Object name, e.g. ZCL_MY_CLASS or /ABC/MY_CLASS'
            },
            type: {
              type: 'string',
              description: `Object type. Common: CLAS, PROG/I, DDLS/DF, ENHO/XHH, FUGR/FF (function module). Full list: ${SUPPORTED}`
            },
            source: {
              type: 'string',
              description: 'Full ABAP source code to write. Give this or source_file.'
            },
            source_file: {
              type: 'string',
              description: 'Absolute local file path to read the full source from (instead of source) — keeps large sources out of the conversation.'
            },
            base_hash: {
              type: 'string',
              description: 'hash returned by abap_get_source for the version you edited. The write is refused if SAP now holds something else.'
            },
            allow_interface_change: {
              type: 'boolean',
              description: 'FUGR/FF only: allow a source that declares no parameters to replace one that does. Default false.'
            },
            transport: {
              type: 'string',
              description: 'Transport request number (e.g. D23K900123). Required for objects outside $TMP. Omit for $TMP objects.'
            },
            fugr: {
              type: 'string',
              description: 'Parent function group name. Required for FUGR/FF if auto-discovery fails. E.g. if FM is /ABC/010BWE_SC, fugr is /ABC/010BWE.'
            }
          },
          required: ['name', 'type']
        }
      },
      {
        name: 'abap_edit_method',
        annotations: { idempotentHint: true },
        description:
          'Surgically edit a single method inside an ABAP class without touching the rest of the source. ' +
          'Finds the method boundaries, does a find/replace scoped only to that method body, ' +
          'runs a syntax check on the reconstructed class, and writes it back. ' +
          'Much safer than abap_set_source for targeted fixes — no risk of clobbering other methods. ' +
          `${MATCH_RULES} ` +
          'For programs, includes, function modules or class-level parts (DEFINITION, TYPES) use abap_edit_source. ' +
          'After success, call abap_activate to activate the change.',
        inputSchema: {
          type: 'object',
          properties: {
            name:        { type: 'string',  description: 'Class name, e.g. /ABC/CL_S4CM_CMB_CONTRACT' },
            method:      { type: 'string',  description: 'Method name (case-insensitive), e.g. GET_HEADER or /ABC/IF_SOMETHING~GET_HEADER' },
            old_string:  { type: 'string',  description: 'Text to find within the method body (may span several lines)' },
            new_string:  { type: 'string',  description: 'Replacement text' },
            replace_all: { type: 'boolean', description: 'If true, replace all occurrences. Default: false (error if more than one match).' },
            edits:       EDITS_SCHEMA,
            transport:   { type: 'string',  description: 'Transport number. Required for objects outside $TMP.' }
          },
          required: ['name', 'method']
        }
      },
      {
        name: 'abap_edit_source',
        annotations: { idempotentHint: true },
        description:
          'Find/replace inside the source of any object (program, include PROG/I, function module FUGR/FF, ' +
          'function group include FUGR/I, class, interface, CDS …) without resending the rest of it. ' +
          'Reads the current source, applies the replacement(s), syntax-checks the result ' +
          '(an include in the context of its main program), and writes only if the check passes. ' +
          `${MATCH_RULES} ` +
          'Use this instead of READ REPORT / INSERT REPORT in abap_run — those bypass the transport and the inactive version. ' +
          'After success, call abap_activate.',
        inputSchema: {
          type: 'object',
          properties: {
            name:        { type: 'string',  description: 'Object name, e.g. ZRPD_MY_REPORT_F01 or Z_MY_FM' },
            type:        { type: 'string',  description: `Object type, e.g. PROG/I, PROG/P, FUGR/FF, FUGR/I, CLAS, INTF. Full list: ${SUPPORTED}` },
            fugr:        { type: 'string',  description: 'Parent function group for FUGR/FF or FUGR/I, if auto-discovery fails.' },
            old_string:  { type: 'string',  description: 'Text to find (may span several lines)' },
            new_string:  { type: 'string',  description: 'Replacement text' },
            replace_all: { type: 'boolean', description: 'Replace every occurrence. Default false (error if more than one match).' },
            edits:       EDITS_SCHEMA,
            base_hash:   { type: 'string',  description: 'Optional hash from abap_get_source; refuse if the object changed since.' },
            transport:   { type: 'string',  description: 'Transport number. Required for objects outside $TMP.' }
          },
          required: ['name', 'type']
        }
      },
      {
        name: 'abap_set_class_include',
        annotations: { idempotentHint: true },
        description:
          'Write source to a specific include of an ABAP class (implementations, definitions, macros, testclasses). ' +
          'Use this instead of raw_http lock/PUT/unlock sequences — those break because each raw_http call ' +
          'gets a fresh ICM session, making the lock handle invalid for the write. ' +
          'This tool handles lock → write → unlock atomically on one session. ' +
          'After writing, call abap_activate(name, CLAS) to activate.',
        inputSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Class name, e.g. /ABC/BP_R_MOD'
            },
            include_type: {
              type: 'string',
              description:
                'Which class include to write. Values: ' +
                '"implementations" = CCIMP (local classes, behavior handler bodies), ' +
                '"definitions" = CCDEF (local type/class definitions), ' +
                '"macros" = CCMAC, ' +
                '"testclasses" = CCAU (ABAP Unit tests).'
            },
            source: {
              type: 'string',
              description: 'Full source to write into the include'
            },
            transport: {
              type: 'string',
              description: 'Transport request number. Required for objects outside $TMP.'
            }
          },
          required: ['name', 'include_type', 'source']
        }
      },
      {
        name: 'abap_get_function_group',
        annotations: { readOnlyHint: true },
        description:
          'Get all source for a function group in one call: top include, all user includes (U01..UXX), ' +
          'and all function module sources. Returns a map of include/FM name → source. ' +
          'Use this instead of multiple abap_get_source calls when you need to understand or search a whole function group.',
        inputSchema: {
          type: 'object',
          properties: {
            name: {
              type: 'string',
              description: 'Function group name, e.g. /ABC/010BWE or ZBILLING'
            }
          },
          required: ['name']
        }
      }
    ];
  }

  async handle(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case 'abap_get_source':           return this.handleGetSource(args);
      case 'abap_set_source':           return this.handleSetSource(args);
      case 'abap_set_class_include':    return this.handleSetClassInclude(args);
      case 'abap_edit_method':          return this.handleEditMethod(args);
      case 'abap_edit_source':          return this.handleEditSource(args);
      case 'abap_get_function_group':   return this.handleGetFunctionGroup(args);
      default: throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`);
    }
  }

  private async handleGetSource(args: any): Promise<any> {
    // Tables and structures are DDIC objects — they don't have ABAP source code.
    // Redirect immediately so the agent doesn't hit SAP with a confusing error.
    const typeKey = args.type?.toUpperCase();
    if (['TABL', 'TABL/DT', 'TABL/DS', 'STRU'].includes(typeKey)) {
      this.fail(
        `abap_get_source does not work for ${args.type} objects — DDIC tables and structures ` +
        `have no ABAP source. Use abap_table(name="${args.name}") to get field definitions instead.`
      );
    }

    try {
      let sourceUrl: string;

      if (NESTED_TYPES.has(args.type?.toUpperCase())) {
        const resolved = await this.resolveNestedUrl(args.name, args.type, args.fugr);
        sourceUrl = resolved.sourceUrl;
      } else {
        sourceUrl = buildSourceUrl(args.name, args.type);
      }

      const version = args.version ? String(args.version) : undefined;
      const source = await this.withSession(() =>
        this.adtclient.getObjectSource(sourceUrl, version ? { version: version as any } : undefined)
      ) as string;
      const meta = { lines: lineCount(source), hash: sourceHash(source), ...(version ? { version } : {}) };

      if (args.save_to) {
        const file = String(args.save_to);
        if (!isAbsolute(file)) this.fail(`abap_get_source: save_to must be an absolute path, got "${file}".`);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, source, 'utf8');
        return this.success({ name: args.name, type: args.type, savedTo: file, ...meta });
      }

      // compact=true: strip METHOD...ENDMETHOD bodies, keep only CLASS DEFINITION.
      // hash/lines still describe the full source, so base_hash stays usable.
      if (args.compact && args.type?.toUpperCase() === 'CLAS') {
        const compact = stripMethodBodies(source);
        return this.success({ source: compact, name: args.name, type: args.type, compact: true, ...meta });
      }

      return this.success({ source, name: args.name, type: args.type, ...meta });
    } catch (error: any) {
      const msg = String(error?.message || error || '');
      // DDIC objects (TABL, STRU) that have never been modified only exist in active form.
      // ADT's source endpoint returns "inactive version does not exist" in that case.
      if (/inactive version/i.test(msg)) {
        const typeHint = ['TABL', 'STRU', 'TABL/DT', 'TABL/DS'].includes(args.type?.toUpperCase())
          ? ' For DDIC objects with no pending changes, use abap_table to read field metadata instead.'
          : ' The object exists but has no inactive version — it may have never been edited.';
        this.fail(formatError(`abap_get_source(${args.name})`, error) + typeHint);
      }
      this.fail(formatError(`abap_get_source(${args.name})`, error));
    }
  }

  /**
   * Surgical method edit: find/replace scoped to a single method body,
   * syntax-check the reconstructed class, then write back.
   */
  private async handleEditMethod(args: any): Promise<any> {
    const { name, method, transport } = args;
    const edits = editsFromArgs(args);
    if (!edits.length) this.fail('abap_edit_method: give old_string and new_string, or edits.');
    const sourceUrl = buildSourceUrl(name, 'CLAS');
    const objectUrl = buildObjectUrl(name, 'CLAS');

    let raw: string;
    try {
      raw = await this.withSession(() =>
        this.adtclient.getObjectSource(sourceUrl)
      ) as string;
    } catch (error: any) {
      this.fail(formatError(`abap_edit_method(${name}) get source`, error));
    }
    // SAP sends CRLF; work on LF and restore SAP's line ends before writing.
    const eol = eolOf(raw!);
    const source = toLf(raw!);

    // Find METHOD boundaries (case-insensitive)
    const methodEscaped = method.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/~/g, '[~]');
    const startRe = new RegExp(`^([ \\t]*)METHOD\\s+${methodEscaped}\\s*\\.`, 'im');
    let startMatch = startRe.exec(source!);
    if (!startMatch) {
      // Extract available method names from source
      const methodNames: string[] = [];
      const listRe = /^\s*METHOD\s+(\S+)\s*\./gim;
      let m: RegExpExecArray | null;
      while ((m = listRe.exec(source!)) !== null) {
        methodNames.push(m[1]);
      }
      const methodList = methodNames.slice(0, 30).join(', ') + (methodNames.length > 30 ? ` (+${methodNames.length - 30} more)` : '');

      // Try sampling first — ask Claude which method was meant without interrupting the user
      const sampledMethod = await this.askClaude(
        'You are helping resolve an ambiguous ABAP method name. Respond with ONLY the exact method name from the list, nothing else.',
        `The user requested METHOD "${method}" but it was not found in class ${name}.\nAvailable methods: ${methodList}\nWhich method did they most likely mean? Reply with only the method name.`,
        50
      );
      if (sampledMethod?.trim()) {
        const corrected = sampledMethod.trim().replace(/['"]/g, '');
        // Verify the sampled answer actually exists
        const verifyRe = new RegExp(`^\\s*METHOD\\s+${corrected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\.`, 'im');
        if (verifyRe.test(source!)) {
          args.method = corrected;
          return this.handleEditMethod(args);
        }
      }

      // Sampling unavailable or returned a bad answer — fall back to eliciting from the user
      const input = await this.elicitForm(
        `abap_edit_method: METHOD "${method}" not found in ${name}. ` +
        `Available methods: ${methodList}. Please provide the correct method name.`,
        { method: { type: 'string', title: 'Method name', description: 'Correct method name from the list above' } },
        ['method']
      );
      if (!input?.method) {
        this.fail(`abap_edit_method: METHOD "${method}" not found in ${name}. Available: ${methodList}`);
      }
      args.method = input!.method;
      return this.handleEditMethod(args);
    }

    const methodStart = startMatch.index;
    // Find matching ENDMETHOD. after the METHOD line
    const afterStart = source!.indexOf('\n', methodStart);
    const endRe = /^\s*ENDMETHOD\s*\./im;
    const remaining = source!.slice(afterStart);
    const endMatch = endRe.exec(remaining);
    if (!endMatch) {
      this.fail(`abap_edit_method: Could not find ENDMETHOD for ${method} in ${name}.`);
    }

    const methodEnd = afterStart + endMatch!.index + endMatch![0].length;
    const methodBody = source!.slice(methodStart, methodEnd);

    // Find/replace within the method body (LF text). Elicitation is not used here: in practice the
    // form comes back "cancelled", so a clear failure with the method text is more useful.
    const edited = applyEdits(methodBody, edits);
    if (!edited.ok) {
      const bodyLines = methodBody.split('\n');
      const preview = bodyLines.slice(0, 60).join('\n') + (bodyLines.length > 60 ? `\n... (${bodyLines.length - 60} more lines)` : '');
      this.fail(`abap_edit_method: ${editFailureText(`METHOD ${method}`, edited, edits)}\n\nMethod body (first 60 lines):\n${preview}`);
    }

    const newSource = withEol(source.slice(0, methodStart) + edited.text + source.slice(methodEnd), eol);

    // Syntax check before writing
    const syntaxResult = await this.withSession(() =>
      this.adtclient.syntaxCheck(sourceUrl, sourceUrl, newSource)
    );
    const syntaxErrors = (syntaxResult as any[]).filter((r: any) => r.severity === 'E' || r.severity === 'A');
    if (syntaxErrors.length > 0) {
      const msgs = syntaxErrors.map((e: any) => `[${e.severity}] line ${e.line}: ${e.text || e.description}`).join('\n');
      this.fail(`abap_edit_method: Syntax errors in reconstructed source — change NOT written.\n${msgs}`);
    }

    // Write back — lock → write → unlock in one withSession so session recovery
    // re-acquires the lock atomically with the new session cookie.
    await this.notify(`Writing updated METHOD ${method} to ${name}…`);
    try {
      await this.writeSource(objectUrl, sourceUrl, newSource, transport);
      const check = await this.verifyWritten(sourceUrl, newSource);
      const n = edited.replacements;
      return this.success({
        message: `METHOD ${method} updated (${n} replacement${n > 1 ? 's' : ''}). Call abap_activate(${name}, CLAS) to activate.`,
        name,
        method,
        replacements: n,
        ...(edited.tolerant ? { note: `${edited.tolerant} edit(s) matched only after ignoring whitespace differences — check the result.` } : {}),
        ...check
      });
    } catch (error: any) {
      const errMsg = (error?.message || '').toLowerCase();
      if (!transport && (errMsg.includes('transport') || errMsg.includes('correction') || errMsg.includes('request'))) {
        const input = await this.elicitForm(
          `abap_edit_method(${name}): This object requires a transport. Which transport?`,
          { transport: { type: 'string', title: 'Transport', description: 'Transport request number (e.g. D25K900161)' } },
          ['transport']
        );
        if (input?.transport) {
          args.transport = input.transport;
          return this.handleEditMethod(args);
        }
      }
      this.fail(formatError(`abap_edit_method(${name})`, error));
    }
  }

  /** objectUrl/sourceUrl for any source-based type; FUGR/FF and FUGR/I are discovered in SAP. */
  private async resolveUrls(tool: string, name: string, type: string, fugr?: string): Promise<{ objectUrl: string; sourceUrl: string }> {
    if (NESTED_TYPES.has(String(type).toUpperCase())) {
      try {
        return await this.resolveNestedUrl(name, type, fugr);
      } catch (error: any) {
        this.fail(formatError(`${tool}(${name}) resolve`, error));
      }
    }
    const objectUrl = buildObjectUrl(name, type);
    return { objectUrl, sourceUrl: `${objectUrl}/source/main` };
  }

  private async handleSetSource(args: any): Promise<any> {
    let source: string = args.source;
    if (args.source_file) {
      const file = String(args.source_file);
      if (!isAbsolute(file)) this.fail(`abap_set_source: source_file must be an absolute path, got "${file}".`);
      try {
        source = readFileSync(file, 'utf8').replace(/^﻿/, '');
      } catch (e: any) {
        this.fail(`abap_set_source: cannot read ${file} — ${e?.message || e}`);
      }
    }
    if (typeof source !== 'string' || !source.trim()) {
      this.fail('abap_set_source: give the full source in source, or an absolute file path in source_file.');
    }

    const { objectUrl, sourceUrl } = await this.resolveUrls('abap_set_source', args.name, args.type, args.fugr);
    await this.guardWrite('abap_set_source', args, sourceUrl, source);

    try {
      await this.writeSource(objectUrl, sourceUrl, source, args.transport);
      const check = await this.verifyWritten(sourceUrl, source);
      return this.success({
        message: `Source written. Call abap_activate(${args.name}, ${args.type}) to activate.`,
        name: args.name,
        type: args.type,
        ...check
      });
    } catch (error: any) {
      // If the error is about a missing transport, elicit it from the user and retry
      const errMsg = (error?.message || '').toLowerCase();
      if (!args.transport && (errMsg.includes('transport') || errMsg.includes('correction') || errMsg.includes('request'))) {
        const input = await this.elicitForm(
          `abap_set_source(${args.name}): This object requires a transport. Which transport should the change be recorded on?`,
          {
            transport: {
              type: 'string',
              title: 'Transport',
              description: 'Transport request number (e.g. D25K900161)'
            }
          },
          ['transport']
        );
        if (input?.transport) {
          args.transport = input.transport;
          return this.handleSetSource(args); // retry with the transport
        }
      }
      this.fail(formatError(`abap_set_source(${args.name})`, error));
    }
  }

  /**
   * Find/replace in the source of any object, syntax-check, write. The rest of the source is never
   * resent by the caller, so nothing outside the replaced text can be lost.
   */
  private async handleEditSource(args: any): Promise<any> {
    const name = String(args.name);
    const type = String(args.type).toUpperCase();
    if (DDIC_NO_SOURCE.includes(type)) {
      this.fail(`abap_edit_source: ${args.type} has no ABAP source — DDIC tables and structures are not edited this way.`);
    }
    const edits = editsFromArgs(args);
    if (!edits.length) this.fail('abap_edit_source: give old_string and new_string, or edits.');
    const { objectUrl, sourceUrl } = await this.resolveUrls('abap_edit_source', name, args.type, args.fugr);

    let raw: string;
    try {
      raw = await this.withSession(() => this.adtclient.getObjectSource(sourceUrl)) as string;
    } catch (error: any) {
      this.fail(formatError(`abap_edit_source(${name}) get source`, error));
    }
    const edited = applyEdits(toLf(raw!), edits);
    if (!edited.ok) {
      this.fail(
        `abap_edit_source: ${editFailureText(`${type} ${name}`, edited, edits)} ` +
        `Read the current text with abap_get_source and copy old_string from it.`
      );
    }
    const newSource = withEol(edited.text, eolOf(raw!));
    await this.guardWrite('abap_edit_source', args, sourceUrl, newSource, raw!);

    // Syntax check. An include is checked in the context of its main program; without one the check
    // would report every type of the program as unknown, so it is skipped.
    let mainProgram: string | undefined;
    let syntaxNote: string | undefined;
    if (type === 'PROG/I' || type === 'FUGR/I') {
      try {
        const mains = await this.withSession(() => this.adtclient.mainPrograms(objectUrl)) as any[];
        mainProgram = mains?.[0]?.['adtcore:uri'];
      } catch (_) { /* handled below */ }
      if (!mainProgram) syntaxNote = 'No main program found for this include — syntax check skipped; check after activation.';
    }
    if (!syntaxNote) {
      const check = async (text: string) =>
        ((await this.withSession(() => this.adtclient.syntaxCheck(sourceUrl, sourceUrl, text, mainProgram))) as any[])
          .filter((r: any) => r.severity === 'E' || r.severity === 'A');
      const after = await check(newSource);
      if (after.length) {
        // Errors that were there before the edit (e.g. in another include of the program) are not ours.
        const key = (e: any) => `${String(e.uri || '').split('#')[0]}|${e.text || e.description || ''}`;
        const known = new Set((await check(raw!)).map(key));
        const fresh = after.filter((e: any) => !known.has(key(e)));
        if (fresh.length) {
          this.fail(
            `abap_edit_source: syntax errors in the edited source — NOT written.\n` +
            fresh.map((e: any) => `[${e.severity}] line ${e.line}: ${e.text || e.description}`).join('\n')
          );
        }
        syntaxNote = `${after.length} syntax error(s) existed before this edit and are not caused by it — left as they were.`;
      }
    }

    await this.notify(`Writing ${type} ${name}…`);
    try {
      await this.writeSource(objectUrl, sourceUrl, newSource, args.transport);
    } catch (error: any) {
      this.fail(formatError(`abap_edit_source(${name})`, error));
    }
    const verified = await this.verifyWritten(sourceUrl, newSource);
    const n = edited.replacements;
    return this.success({
      message: `${type} ${name} updated (${n} replacement${n > 1 ? 's' : ''}). Call abap_activate(${name}, ${args.type}) to activate.`,
      name,
      type: args.type,
      replacements: n,
      ...(edited.tolerant ? { note: `${edited.tolerant} edit(s) matched only after ignoring whitespace differences — check the result.` } : {}),
      ...(syntaxNote ? { syntaxNote } : {}),
      ...verified
    });
  }

  /**
   * Checks that need SAP's current source before a write: base_hash (the object changed since it was
   * read — the case where a stale local copy overwrote someone's fix) and, for a function module, a
   * source that would drop the parameter interface.
   */
  private async guardWrite(tool: string, args: any, sourceUrl: string, newSource: string, current?: string): Promise<void> {
    const isFm = String(args.type).toUpperCase() === 'FUGR/FF';
    if (!args.base_hash && !isFm) return;
    if (current === undefined) {
      try {
        current = await this.withSession(() => this.adtclient.getObjectSource(sourceUrl)) as string;
      } catch (e: any) {
        if (args.base_hash) {
          this.fail(`${tool}(${args.name}): base_hash given, but the current source could not be read to compare — ${e?.message || e}`);
        }
        return; // e.g. a new object without source yet
      }
    }
    if (args.base_hash && sourceHash(current) !== String(args.base_hash).trim()) {
      this.fail(
        `${tool}(${args.name}): NOT written — the source in SAP changed since you read it ` +
        `(hash now ${sourceHash(current)}, base_hash ${args.base_hash}). ` +
        `Read it again with abap_get_source, merge your change into that text, and write again.`
      );
    }
    if (isFm && args.allow_interface_change !== true && fmHasParameters(current) && !fmHasParameters(newSource)) {
      this.fail(
        `${tool}(${args.name}): NOT written — the function module has parameters, but the new source declares none ` +
        `(no IMPORTING/EXPORTING/CHANGING/TABLES/EXCEPTIONS in its FUNCTION statement or *" interface block). ` +
        `Writing it would reset the FM interface. Send the full source as abap_get_source returns it, ` +
        `or change only the body with abap_edit_source. Pass allow_interface_change=true only if dropping all parameters is intended.`
      );
    }
  }

  /**
   * Lock → write → unlock as ONE withSession block, retried while the object is locked by another session.
   *
   * One block is critical: if a session timeout fires mid-sequence and withSession re-logins,
   * the entire block retries — so the new lock handle is acquired in the new session,
   * preventing "lock handle from dead session used in new session" rejections.
   *
   * The most common failure pattern is:
   *   lock() OK → setObjectSource() → HTTP 400 (stale CSRF / SM04 killed our session)
   *   → unLock() ALSO fails (same dead session) → lock persists on SAP's enqueue server
   *   → withSession re-logins → doWrite retries → lock() → "locked by another" (us!)
   * Fix: when unLock fails after a dead-session 400, sleep briefly before rethrowing, so SAP's session
   * cleanup releases the orphaned enqueue entry before the retry.
   */
  private async writeSource(objectUrl: string, sourceUrl: string, source: string, transport?: string): Promise<void> {
    let lockHandle: string | null = null;

    const doWrite = async (): Promise<void> => {
      const r = await this.adtclient.lock(objectUrl);
      lockHandle = r.LOCK_HANDLE;
      try {
        await this.adtclient.setObjectSource(sourceUrl, source, lockHandle!, transport);
      } catch (writeErr: any) {
        let unlockOk = false;
        try {
          await this.adtclient.unLock(objectUrl, lockHandle!);
          unlockOk = true;
        } catch (_) {}
        lockHandle = null;
        if (!unlockOk) {
          const writeInfo = parseAdtError(writeErr);
          if (writeInfo.isAmbiguous400 || writeInfo.isSessionTimeout) {
            await new Promise(r => setTimeout(r, 3000));
          }
        }
        throw writeErr;
      }
      await this.adtclient.unLock(objectUrl, lockHandle!);
      lockHandle = null;
    };

    // Orphaned locks (from a stateful ADT session that died mid-write) can take minutes for SAP's
    // session cleanup to reap. Escalating backoff up to ~90s covers that without SM04/SM12.
    // Use abap_unlock to force-release if retries all fail.
    let lastError: any;
    const delays = [0, 3000, 8000, 20000, 40000];
    for (let i = 0; i < delays.length; i++) {
      const delay = delays[i];
      if (delay > 0) {
        await this.notify(`Object locked — waiting ${delay / 1000}s before retry (attempt ${i + 1}/${delays.length})…`, 'warning');
        await new Promise(r => setTimeout(r, delay));
      }
      try {
        await this.withSession(doWrite);
        lastError = null;
        break;
      } catch (e: any) {
        lastError = e;
        // Only retry lock contention ("already locked", "locked by user", …); any other error stops.
        if (!parseAdtError(e).isLocked) break;
      }
    }
    if (lastError) {
      if (lockHandle) {
        try { await this.adtclient.unLock(objectUrl, lockHandle); } catch (_) {}
      }
      throw lastError;
    }
  }

  /** Read the source back after a write and compare it with what was sent. */
  private async verifyWritten(sourceUrl: string, written: string): Promise<Record<string, any>> {
    try {
      const stored = await this.withSession(() => this.adtclient.getObjectSource(sourceUrl)) as string;
      const diff = firstDifference(written, stored);
      const meta = { lines: lineCount(stored), hash: sourceHash(stored) };
      if (!diff) return { verified: true, ...meta };
      return {
        verified: false,
        ...meta,
        warning:
          `SAP holds different text than was sent — first difference at line ${diff.line}: ` +
          `sent "${diff.a.slice(0, 160)}", stored "${diff.b.slice(0, 160)}". Check before activating.`
      };
    } catch (e: any) {
      return { verified: false, warning: `The source could not be read back to verify the write — ${e?.message || e}` };
    }
  }

  private async handleSetClassInclude(args: any): Promise<any> {
    const { name, include_type, source, transport } = args;
    const encoded = name.replace(/\//g, '%2f').replace(/\$/g, '%24').toLowerCase();
    const objectUrl = `/sap/bc/adt/oo/classes/${encoded}`;
    const sourceUrl = `${objectUrl}/includes/${include_type}`;

    let lockHandle: string | null = null;

    const doWrite = async (): Promise<void> => {
      const r = await this.adtclient.lock(objectUrl);
      lockHandle = r.LOCK_HANDLE;
      try {
        try {
          await this.adtclient.setObjectSource(sourceUrl, source, lockHandle!, transport);
        } catch (first: any) {
          // A class has no test include until one is created explicitly; writing to it then fails
          // with "...CCAU does not have any inactive version". Create it and write again.
          if (String(include_type).toLowerCase() !== 'testclasses') throw first;
          await this.adtclient.createTestInclude(String(name).toLowerCase(), lockHandle!, transport);
          await this.adtclient.setObjectSource(sourceUrl, source, lockHandle!, transport);
        }
      } catch (err: any) {
        let unlockOk = false;
        try { await this.adtclient.unLock(objectUrl, lockHandle!); unlockOk = true; } catch (_) {}
        lockHandle = null;
        if (!unlockOk) {
          const writeInfo = parseAdtError(err);
          if (writeInfo.isAmbiguous400 || writeInfo.isSessionTimeout) {
            await new Promise(r => setTimeout(r, 3000));
          }
        }
        throw err;
      }
      await this.adtclient.unLock(objectUrl, lockHandle!);
      lockHandle = null;
    };

    try {
      let lastError: any;
      const delays = [0, 3000, 8000, 20000, 40000];
      for (let i = 0; i < delays.length; i++) {
        const delay = delays[i];
        if (delay > 0) {
          await this.notify(`Object locked — waiting ${delay / 1000}s before retry (attempt ${i + 1}/${delays.length})…`, 'warning');
          await new Promise(r => setTimeout(r, delay));
        }
        try {
          await this.withSession(doWrite);
          lastError = null;
          break;
        } catch (e: any) {
          lastError = e;
          if (!parseAdtError(e).isLocked) break;
        }
      }
      if (lastError) throw lastError;

      return this.success({
        message: `${include_type} include written for ${name}. Call abap_activate(${name}, CLAS) to activate.`,
        name,
        include_type
      });
    } catch (error: any) {
      if (lockHandle) {
        try { await this.adtclient.unLock(objectUrl, lockHandle); } catch (_) {}
      }
      const errMsg = (error?.message || '').toLowerCase();
      if (!transport && (errMsg.includes('transport') || errMsg.includes('correction') || errMsg.includes('request'))) {
        const input = await this.elicitForm(
          `abap_set_class_include(${name}): This object requires a transport. Which transport?`,
          { transport: { type: 'string', title: 'Transport', description: 'Transport request number (e.g. D23K900123)' } },
          ['transport']
        );
        if (input?.transport) {
          args.transport = input.transport;
          return this.handleSetClassInclude(args);
        }
      }
      this.fail(formatError(`abap_set_class_include(${name}/${include_type})`, error));
    }
  }

  private async handleGetFunctionGroup(args: any): Promise<any> {
    if (!args.name) {
      this.fail('abap_get_function_group requires name (function group name, e.g. /ABC/010BWE or ZBILLING).');
    }
    const fgroupName = args.name.toUpperCase();
    const fgroupEncoded = fgroupName.replace(/\//g, '%2f').toLowerCase();
    const fgroupUrl = `/sap/bc/adt/functions/groups/${fgroupEncoded}`;
    const objectStructureUrl = `${fgroupUrl}/objectstructure`;
    const sources: Record<string, string> = {};
    const errors: Record<string, string> = {};

    try {
      // Fetch the /objectstructure endpoint for this function group.
      // This returns an XML tree of abapsource:objectStructureElement children, each with
      // an atom:link href pointing to the source URL for includes (FUGR/I) and FMs (FUGR/FF).
      // The FUGR base URL only returns top-level navigation links (versions, objectstructure link, etc.)
      // and does NOT contain the include/FM hrefs — those are only in /objectstructure.
      const h = (this.adtclient as any).h;
      const response = await this.withSession(async () =>
        h.request(objectStructureUrl, { headers: { Accept: '*/*' } })
      ) as any;

      const rawXml: string = response.body || '';

      // Parse atom:link hrefs from the objectStructureElement children.
      // Includes:  href matches /includes/...
      // FMs:       href matches /fmodules/.../source/main (no fragment)
      // Skip entries with a fragment (#type=...) — those are sub-symbols within an include, not the include itself.
      const seen = new Set<string>();
      const links: Array<{ name: string; sourceUrl: string }> = [];

      // Match all href values in atom:link elements
      const hrefRegex = /href="([^"#]+\/(?:includes|fmodules)\/[^"#]+\/source\/main)"/g;
      let m: RegExpExecArray | null;
      while ((m = hrefRegex.exec(rawXml)) !== null) {
        const href = m[1];
        if (seen.has(href)) continue;
        seen.add(href);
        // Derive a readable name from the URL (last path segment before /source/main)
        const nameMatch = href.match(/\/(?:includes|fmodules)\/([^/]+)\/source\/main$/);
        const name = nameMatch
          ? decodeURIComponent(nameMatch[1]).toUpperCase()
          : href;
        // Make sure href is absolute
        const sourceUrl = href.startsWith('/') ? href : `/${href}`;
        links.push({ name, sourceUrl });
      }

      // Fetch source for each include and FM in parallel
      await Promise.all(links.map(async ({ name, sourceUrl }) => {
        try {
          const src = await this.withSession(() =>
            this.adtclient.getObjectSource(sourceUrl)
          );
          sources[name] = src as string;
        } catch (e: any) {
          errors[name] = e.message || 'Unknown error';
        }
      }));

      return this.success({
        functionGroup: fgroupName,
        includeCount: Object.keys(sources).length,
        sources,
        errors: Object.keys(errors).length > 0 ? errors : undefined
      });
    } catch (error: any) {
      this.fail(formatError(`abap_get_function_group(${args.name})`, error));
    }
  }
}

/**
 * Strip all METHOD...ENDMETHOD bodies from ABAP class source,
 * leaving only method signatures (empty stubs) and the CLASS DEFINITION block.
 * Used by abap_get_source(compact=true) to reduce large classes to their interface.
 */
function stripMethodBodies(source: string): string {
  const lines = source.split('\n');
  const result: string[] = [];
  let depth = 0; // nesting depth inside METHOD blocks

  for (const line of lines) {
    const trimmed = line.trim().toUpperCase();

    if (depth === 0) {
      // Check for METHOD start (but not ENDMETHOD, CLASS-METHODS, METHODS declarations)
      if (/^METHOD\s+\S/.test(trimmed)) {
        result.push(line); // keep the METHOD line itself
        depth = 1;
        continue;
      }
      result.push(line);
    } else {
      // Inside a method body — skip lines, track nested METHOD (rare but possible via macro expansion)
      if (/^METHOD\s+\S/.test(trimmed)) {
        depth++;
      } else if (/^ENDMETHOD\s*\./.test(trimmed)) {
        depth--;
        if (depth === 0) {
          result.push(line); // keep the ENDMETHOD line
        }
      }
      // All other lines inside the body are dropped
    }
  }

  return result.join('\n');
}

/** Message for a find/replace that could not be applied. */
function editFailureText(
  where: string,
  f: { index: number; reason: 'empty' | 'not_found' | 'ambiguous'; count: number },
  edits: EditSpec[]
): string {
  const which = edits.length > 1 ? `edit #${f.index + 1}: ` : '';
  const old = String(edits[f.index]?.old_string ?? '');
  const shown = old.length > 300 ? `${old.slice(0, 300)}…` : old;
  if (f.reason === 'empty') return `${which}old_string is empty. Nothing was written.`;
  if (f.reason === 'ambiguous') {
    return `${which}old_string occurs ${f.count} times in ${where} — make it longer (unique) or set replace_all=true. Nothing was written.`;
  }
  return `${which}old_string not found in ${where} (also not when ignoring whitespace differences). Nothing was written.\nold_string: ${shown}`;
}
