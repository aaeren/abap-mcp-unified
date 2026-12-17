import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import type { InactiveObject } from 'abap-adt-api';
import { buildObjectUrl, buildPackageUrl, getSupportedTypes, NESTED_TYPES } from '../lib/urlBuilder.js';
import { formatError, parseAdtError, formatActivationMessages } from '../lib/errors.js';

const SUPPORTED = getSupportedTypes().join(', ');

export class ObjectHandlers extends BaseHandler {
  getTools(): ToolDefinition[] {
    return [
      {
        name: 'abap_create',
        description:
          'Create a new ABAP object. For temporary objects use package=$TMP — no transport needed. ' +
          'For permanent objects, provide both a named package and transport. ' +
          'After creation, write source with abap_set_source and activate with abap_activate. ' +
          'BDEF (behavior definition) is supported — activation order is DDLS → BDEF → behavior pool class.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Object name, e.g. ZCL_MY_CLASS or /ABC/MY_CLASS' },
            type: {
              type: 'string',
              description: `Object type. Common: CLAS/OC (class), PROG/P (program), PROG/I (include), FUGR/F (function group), DDLS/DF (CDS view), INTF/OI (interface), TABL/DT (table). Full list: ${SUPPORTED}`
            },
            package: { type: 'string', description: 'Package name, e.g. $TMP or /ABC/CORE. Also accepted as "devclass".' },
            devclass: { type: 'string', description: 'Alias for package.' },
            description: { type: 'string', description: 'Short description shown in ABAP Workbench' },
            transport: { type: 'string', description: 'Transport number. Required for non-$TMP packages.' }
          },
          required: ['name', 'type', 'description']
        }
      },
      {
        name: 'abap_delete',
        annotations: { destructiveHint: true },
        description:
          'Delete an ABAP object. Locks the object, deletes it, and the lock is released implicitly by the delete. ' +
          'For objects in a transport, provide the transport number.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Object name' },
            type: { type: 'string', description: `Object type. ${SUPPORTED}` },
            transport: { type: 'string', description: 'Transport number (required for non-$TMP objects)' }
          },
          required: ['name', 'type']
        }
      },
      {
        name: 'abap_activate',
        annotations: { idempotentHint: true },
        description:
          'Activate an ABAP object, making it the active version. ' +
          'Must be called after abap_set_source or abap_create. ' +
          'Returns success:true with empty messages if clean. ' +
          'Returns activated:false with error messages if activation fails — read them, fix the source, and retry. ' +
          'After SAP reports success the tool checks the inactive-objects list: an object still listed there is reported as activated:false. ' +
          'A function module (FUGR/FF) is activated by its own URI; its group is found automatically (fugr only speeds that up).',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Object name' },
            type: { type: 'string', description: `Object type. ${SUPPORTED}` },
            fugr: { type: 'string', description: 'Parent function group for FUGR/FF or FUGR/I, e.g. /ABC/010BWE. Optional — found automatically.' }
          },
          required: ['name', 'type']
        }
      },
      {
        name: 'abap_search',
        annotations: { readOnlyHint: true },
        description:
          'Search for ABAP objects by name pattern. Returns object names, types, and ADT URLs. ' +
          'IMPORTANT: Only TRAILING wildcards work. Use "/ABC/BIL*" not "/ABC/*BIL*". ' +
          'Leading wildcards (*SOMETHING) and mid-name wildcards (/ABC/*FOO*BAR*) will fail. ' +
          'If you need to find an object by partial name, put the known prefix first: /ABC/BIL*.',
        inputSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search string. Only trailing wildcards (*) work. E.g. ZCL_MY_* or /ABC/BIL*. Leading wildcards like *BILL* will fail.' },
            type: { type: 'string', description: `Filter by object type. ${SUPPORTED}. Omit to search all types.` },
            max: { type: 'number', description: 'Max results (default 50)' }
          },
          required: ['query']
        }
      },
      {
        name: 'abap_activate_batch',
        annotations: { idempotentHint: true },
        description:
          'Activate multiple ABAP objects in a single ADT request. ' +
          'More efficient than calling abap_activate repeatedly for each object. ' +
          'Returns activated:true if all objects activated cleanly, or activated:false with error messages if any failed. ' +
          'Use this after writing source for several objects at once (e.g. after a set of transport_assign calls).',
        inputSchema: {
          type: 'object',
          properties: {
            objects: {
              type: 'array',
              description: 'List of objects to activate. Each item: {"name", "type"} (e.g. /ABC/MY_CLASS, CLAS / PROG/I / FUGR/FF), optional "fugr" for FUGR/FF or FUGR/I. ' +
                'Activate a program together with its includes in one call — they are checked as one unit.'
            }
          },
          required: ['objects']
        }
      },
      {
        name: 'abap_object_info',
        annotations: { readOnlyHint: true },
        description:
          'Get metadata for an ABAP object: package, transport layer, active/inactive status, ' +
          'upgrade flag (upgradeFlag=true means object is in SPAU adjustment mode and cannot be edited via ADT), ' +
          'and structural information. Use this before attempting to edit an object you are unfamiliar with.',
        inputSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Object name' },
            type: { type: 'string', description: `Object type. ${SUPPORTED}` }
          },
          required: ['name', 'type']
        }
      }
    ];
  }

  async handle(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case 'abap_create':          return this.handleCreate(args);
      case 'abap_delete':          return this.handleDelete(args);
      case 'abap_activate':        return this.handleActivate(args);
      case 'abap_activate_batch':  return this.handleActivateBatch(args);
      case 'abap_search':          return this.handleSearch(args);
      case 'abap_object_info':     return this.handleObjectInfo(args);
      default: throw new McpError(ErrorCode.MethodNotFound, `Unknown tool: ${toolName}`);
    }
  }

  // The library's createObject expects full subtypes (CLAS/OC, PROG/P, etc.)
  // but AIs often send just the short form. Map them automatically.
  private static readonly CREATE_TYPE_MAP: Record<string, string> = {
    'STRU': 'TABL/DS',   // DDIC structure — the library only knows the TABL/DS subtype
    'CLAS': 'CLAS/OC', 'INTF': 'INTF/OI', 'PROG': 'PROG/P',
    'FUGR': 'FUGR/F', 'DDLS': 'DDLS/DF', 'DDLX': 'DDLX/EX',
    'TABL': 'TABL/DT', 'DTEL': 'DTEL/DE', 'DOMA': 'DOMA/DD',
    'DCLS': 'DCLS/DL', 'SRVD': 'SRVD/SRV', 'SRVB': 'SRVB/SVB',
    'ENHO': 'ENHO/XHH', 'DEVC': 'DEVC/K', 'MSAG': 'MSAG/N',
    'VIEW': 'VIEW/DV',
  };

  private async handleCreate(args: any): Promise<any> {
    // Accept devclass as alias for package (common SAP terminology)
    if (args.devclass && !args.package) args.package = args.devclass;
    if (!args.package) {
      // Elicit the package from the user instead of just failing
      const input = await this.elicitForm(
        `abap_create(${args.name}): Which package should this object be created in?`,
        {
          package: {
            type: 'string',
            title: 'Package',
            description: 'Package name. Use $TMP for temporary/test objects, or a real package like /ABC/CORE for permanent objects.',
            default: '$TMP'
          }
        },
        ['package']
      );
      if (input?.package) {
        args.package = input.package;
      } else {
        this.fail('abap_create: package is required (e.g. $TMP or /ABC/MYPACKAGE). Also accepted as "devclass".');
      }
    }
    // Map short types to full subtypes (CLAS → CLAS/OC, PROG → PROG/P, etc.)
    const typeKey = args.type?.toUpperCase();
    const createType = ObjectHandlers.CREATE_TYPE_MAP[typeKey] || args.type;
    const packageUrl = buildPackageUrl(args.package);

    // DEVC (package) creation requires software component and transport layer — the library's
    // createObject sends a minimal XML that SAP rejects with "incomplete data". We look up
    // those values from the parent package and POST the full XML directly.
    if (typeKey === 'DEVC') {
      try {
        const h = (this.adtclient as any).h;
        const username = ((h.username || 'UNKNOWN') as string).toUpperCase();

        // Derive software component and transport layer from parent package
        const parentEncoded = args.package.replace(/\//g, '%2f').replace(/\$/g, '%24').toLowerCase();
        let softwareComponent = '';
        let transportLayer = '';
        try {
          const parentResp = await this.withSession(() =>
            h.request(`/sap/bc/adt/packages/${parentEncoded}`, { method: 'GET', headers: { Accept: 'application/xml' } })
          );
          const parentXml: string = (parentResp as any).body || '';
          const scMatch = parentXml.match(/pak:softwareComponent[^/]*pak:name="([^"]+)"/);
          const tlMatch = parentXml.match(/pak:transportLayer[^/]*pak:name="([^"]+)"/);
          if (scMatch) softwareComponent = scMatch[1];
          if (tlMatch) transportLayer = tlMatch[1];
        } catch (_) {
          // If parent lookup fails, user must provide them — fail with a clear message
          this.fail(
            `abap_create(${args.name}): Could not read parent package ${args.package} to derive ` +
            `software component and transport layer. Check the package name is correct.`
          );
        }

        const escDesc = (args.description || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const nameUpper = args.name.toUpperCase();
        const packageUpper = args.package.toUpperCase();
        const nameEncoded = nameUpper.replace(/\//g, '%2f').replace(/\$/g, '%24').toLowerCase();
        const body =
          `<?xml version="1.0" encoding="utf-8"?>\n` +
          `<pak:package\n` +
          `  adtcore:responsible="${username}"\n` +
          `  adtcore:masterLanguage="EN"\n` +
          `  adtcore:name="${nameUpper}"\n` +
          `  adtcore:description="${escDesc}"\n` +
          `  xmlns:pak="http://www.sap.com/adt/packages"\n` +
          `  xmlns:adtcore="http://www.sap.com/adt/core">\n` +
          `  <pak:attributes pak:packageType="development"/>\n` +
          `  <pak:superPackage adtcore:name="${packageUpper}"/>\n` +
          `  <pak:applicationComponent pak:name=""/>\n` +
          `  <pak:transport>\n` +
          `    <pak:softwareComponent pak:name="${softwareComponent}"/>\n` +
          `    <pak:transportLayer pak:name="${transportLayer}"/>\n` +
          `  </pak:transport>\n` +
          `</pak:package>`;
        const qs: any = {};
        if (args.transport) qs.corrNr = args.transport;
        await this.withSession(() =>
          h.request(`/sap/bc/adt/packages/${nameEncoded}`, {
            method: 'POST', body, qs,
            headers: { 'Content-Type': 'application/vnd.sap.adt.package+xml' }
          })
        );
        return this.success({
          message: `Created package ${args.name} under ${args.package} (${softwareComponent} / ${transportLayer}).`,
          name: args.name,
          type: 'DEVC',
          package: args.package,
          softwareComponent,
          transportLayer
        });
      } catch (error: any) {
        this.fail(formatError(`abap_create(${args.name})`, error));
      }
    }

    // BDEF requires a custom Content-Type (application/vnd.sap.adt.blues.v1+xml) that the
    // library's createObject does not support. Bypass it and call the ADT endpoint directly.
    if (typeKey === 'BDEF') {
      try {
        const h = (this.adtclient as any).h;
        const username = ((h.username || 'UNKNOWN') as string).toUpperCase();
        const escDesc = (args.description || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
        const body =
          `<?xml version="1.0" encoding="UTF-8"?>\n` +
          `<blue:blueSource\n` +
          `  xmlns:blue="http://www.sap.com/wbobj/blue"\n` +
          `  xmlns:adtcore="http://www.sap.com/adt/core"\n` +
          `  adtcore:description="${escDesc}"\n` +
          `  adtcore:name="${args.name.toUpperCase()}"\n` +
          `  adtcore:responsible="${username}">\n` +
          `  <adtcore:packageRef adtcore:name="${args.package}"/>\n` +
          `</blue:blueSource>`;
        const qs: any = {};
        if (args.transport) qs.corrNr = args.transport;
        await this.withSession(() =>
          h.request('/sap/bc/adt/bo/behaviordefinitions', {
            method: 'POST',
            body,
            headers: { 'Content-Type': 'application/vnd.sap.adt.blues.v1+xml' },
            qs
          })
        );
        return this.success({
          message: `Created BDEF ${args.name}. Activation order: DDLS first → BDEF → behavior pool class. Use abap_set_source then abap_activate.`,
          name: args.name,
          type: 'BDEF',
          package: args.package
        });
      } catch (error: any) {
        this.fail(formatError(`abap_create(${args.name})`, error));
      }
    }

    try {
      await this.withSession(() =>
        this.adtclient.createObject(
          createType,
          args.name,
          args.package,
          args.description,
          packageUrl,
          undefined,
          args.transport
        )
      );
      return this.success({
        message: `Created ${args.type} ${args.name}. Now write source with abap_set_source and activate with abap_activate.`,
        name: args.name,
        type: args.type,
        package: args.package
      });
    } catch (error: any) {
      this.fail(formatError(`abap_create(${args.name})`, error));
    }
  }

  private async handleDelete(args: any): Promise<any> {
    // Elicit confirmation for non-$TMP objects (they're in a real package with a transport)
    if (args.transport) {
      const confirmed = await this.confirmWithUser(
        `Delete ${args.type} ${args.name} on transport ${args.transport}? This removes the object from the system.`,
        { object: args.name, type: args.type, transport: args.transport }
      );
      if (!confirmed) {
        this.fail(`abap_delete(${args.name}): cancelled by user.`);
      }
    }

    const objectUrl = buildObjectUrl(args.name, args.type);
    let lockHandle: string | null = null;
    try {
      const lockResult = await this.withSession(() =>
        this.adtclient.lock(objectUrl)
      );
      lockHandle = lockResult.LOCK_HANDLE;

      await this.withSession(async () => {
        // The library appends ?corrNr=TRANSPORT which some ADT endpoints (e.g. DDLS) reject.
        // The lock handle already encodes the transport — call DELETE directly without corrNr.
        const h = (this.adtclient as any).h;
        await h.request(objectUrl, { method: 'DELETE', qs: { lockHandle: lockHandle! } });
      });
      // SAP keeps the enqueue entry of a deleted object (e.g. TRDIR for a program) until our session
      // ends, so another session could not create an object of that name again. Release it.
      try { await this.adtclient.unLock(objectUrl, lockHandle!); } catch (_) { /* object is gone — best effort */ }
      lockHandle = null;

      return this.success({ message: `Deleted ${args.type} ${args.name}` });
    } catch (error: any) {
      if (lockHandle) {
        try { await this.adtclient.unLock(objectUrl, lockHandle); } catch (_) {}
      }
      this.fail(formatError(`abap_delete(${args.name})`, error));
    }
  }

  private async handleActivate(args: any): Promise<any> {
    if (!args.name || !args.type) {
      this.fail('abap_activate requires name (object name) and type (e.g. CLAS, PROG/P).');
    }
    // Function modules can't be activated individually — SAP activates the whole function group.
    // When type is FUGR/FF, activate the parent FUGR instead.
    let activateName: string;
    let objectUrl: string;

    if (NESTED_TYPES.has(String(args.type).toUpperCase())) {
      // A function module (or function group include) is activated by its own URI. Activating the
      // FUGR/F URL instead returned "success" or an empty error while the FM stayed inactive.
      try {
        objectUrl = (await this.resolveNestedUrl(args.name, args.type, args.fugr)).objectUrl;
      } catch (error: any) {
        this.fail(formatError(`abap_activate(${args.name}) resolve`, error));
      }
      activateName = args.name.toUpperCase();
    } else {
      activateName = args.name.toUpperCase();
      objectUrl = buildObjectUrl(args.name, args.type);
    }

    try {
      await this.notify(`Activating ${activateName}…`);
      const result = await this.withSession(() =>
        this.adtclient.activate(activateName, objectUrl)
      );

      if (result && !result.success) {
        const errorText = formatActivationMessages(result.messages || []);

        // If the error mentions a dump but gives no ID, try to fetch the most recent dump
        // automatically — SAP sometimes fails to write the full ST22 entry.
        let recentDump: any = undefined;
        const hasDumpHint = errorText.toLowerCase().includes('dump') || errorText.toLowerCase().includes('runtime');
        const hasEmptyDumpId = /dump id:\s*\)/i.test(errorText) || /dump id:\s*"?\s*"?\s*\)/i.test(errorText);
        if (hasDumpHint && hasEmptyDumpId) {
          try {
            const feed = await this.withSession(() => this.adtclient.dumps());
            const dumps = (feed as any)?.dumps || [];
            recentDump = dumps[0] || null;
          } catch (_) {}
        }

        return this.success({
          activated: false,
          name: args.name,
          errors: errorText,
          ...(recentDump ? {
            recentDump: {
              hint: 'Empty dump ID — fetched most recent ST22 entry automatically:',
              text: recentDump.text,
              type: recentDump.type,
              id: recentDump.id
            }
          } : {})
        });
      }

      // SAP can report success while the object stays inactive (seen with a syntax error in a report):
      // trust the inactive-objects list, not the activation response alone.
      const notActivated = await this.stillInactive([{ name: activateName, uri: objectUrl }]);
      if (notActivated.length) {
        return this.success({
          activated: false,
          name: args.name,
          errors:
            `SAP reported the activation as successful, but ${notActivated.join(', ')} is still in the inactive-objects list — ` +
            `the active version did NOT change. Run abap_syntax_check on it; a syntax or type error is the usual cause.`
        });
      }

      // Check for still-inactive dependents — offer to activate them
      const inactive = result?.inactive || [];
      const inactiveNames = inactive
        .map((i: any) => i.object?.['adtcore:name'])
        .filter(Boolean);

      if (inactiveNames.length > 0) {
        const activateMore = await this.confirmWithUser(
          `${args.name} activated successfully, but ${inactiveNames.length} dependent object(s) are still inactive: ${inactiveNames.join(', ')}. Activate them too?`,
          { dependents: inactiveNames.join(', ') }
        );
        if (activateMore) {
          const activatedDeps: string[] = [];
          const failedDeps: string[] = [];
          for (const dep of inactive) {
            const depName = dep.object?.['adtcore:name'];
            const depUrl = dep.object?.['adtcore:uri'];
            if (depName && depUrl) {
              try {
                await this.withSession(() => this.adtclient.activate(depName, depUrl));
                activatedDeps.push(depName);
              } catch (_) {
                failedDeps.push(depName);
              }
            }
          }
          return this.success({
            activated: true,
            name: args.name,
            dependentsActivated: activatedDeps,
            dependentsFailed: failedDeps.length > 0 ? failedDeps : undefined
          });
        }
      }

      return this.success({
        activated: true,
        name: args.name,
        dependentsStillInactive: inactiveNames.length > 0 ? inactiveNames : []
      });
    } catch (error: any) {
      this.fail(formatError(`abap_activate(${args.name})`, error));
    }
  }

  /**
   * Names from refs that are still in the inactive-objects list (the object itself or one of its
   * includes). Empty when the list cannot be read — the activation response is then all there is.
   */
  private async stillInactive(refs: Array<{ name: string; uri: string }>): Promise<string[]> {
    let records: any[];
    try {
      records = (await this.withSession(() => this.adtclient.inactiveObjects())) as any[];
    } catch (_) {
      return [];
    }
    const path = (u: string) => String(u || '').split(/[?#]/)[0].toLowerCase().replace(/\/source\/main$/, '');
    return refs
      .filter(ref => {
        const refPath = path(ref.uri);
        return (records || []).some((r: any) => {
          const o = r?.object;
          if (!o || o.deleted === true || String(o.deleted) === 'true') return false;
          const p = path(o['adtcore:uri']);
          if (p) return p === refPath || p.startsWith(`${refPath}/`);
          return String(o['adtcore:name'] || '').toUpperCase() === ref.name.toUpperCase();
        });
      })
      .map(ref => ref.name);
  }

  // Map short types to their ADT adtcore:type subtype for activation
  private static readonly ACTIVATE_TYPE_MAP: Record<string, string> = {
    'CLAS': 'CLAS/OC', 'INTF': 'INTF/OI', 'PROG': 'PROG/P',
    'FUGR': 'FUGR/F', 'DDLS': 'DDLS/DF', 'DDLX': 'DDLX/EX',
    'TABL': 'TABL/DT', 'DTEL': 'DTEL/DE', 'DOMA': 'DOMA/DD',
    'DCLS': 'DCLS/DL', 'SRVD': 'SRVD/SRV', 'SRVB': 'SRVB/SVB',
    'ENHO': 'ENHO/XHH', 'DEVC': 'DEVC/K', 'MSAG': 'MSAG/N',
    'VIEW': 'VIEW/DV', 'BDEF': 'BDEF',
  };

  private async handleActivateBatch(args: any): Promise<any> {
    if (!args.objects || !Array.isArray(args.objects) || args.objects.length === 0) {
      this.fail('abap_activate_batch: objects array is required and must not be empty.');
    }
    try {
      // Build activation payload. SAP's batch endpoint uses the same minimal format as single:
      // {uri, name} only — adding adtcore:type or adtcore:parentUri causes "Check of condition failed".
      const objectRefs: Array<{ uri: string; name: string }> = [];
      for (const o of args.objects) {
        if (!o?.name || !o?.type) {
          throw new Error(`Each object must have name and type. Got: ${JSON.stringify(o)}`);
        }
        const uri = NESTED_TYPES.has(String(o.type).toUpperCase())
          ? (await this.resolveNestedUrl(o.name, o.type, o.fugr)).objectUrl
          : buildObjectUrl(o.name, o.type);
        objectRefs.push({ uri, name: String(o.name).toUpperCase() });
      }

      await this.notify(`Activating ${objectRefs.length} object(s)…`);

      // Post directly — the library's array form adds adtcore:type/parentUri which SAP rejects
      const h = (this.adtclient as any).h;
      const body =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<adtcore:objectReferences xmlns:adtcore="http://www.sap.com/adt/core">` +
        objectRefs.map((r: any) => `<adtcore:objectReference adtcore:uri="${r.uri}" adtcore:name="${r.name}"/>`).join('\n') +
        `</adtcore:objectReferences>`;

      const rawResp = await this.withSession(() =>
        h.request('/sap/bc/adt/activation', {
          method: 'POST', body,
          qs: { method: 'activate', preauditRequested: true }
        })
      );

      // Parse response the same way the library does
      const { XMLParser } = await import('fast-xml-parser');
      const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true });
      const parsed = parser.parse((rawResp as any).body || '');
      const msgs: any[] = [];
      const chkl = parsed?.messages;
      if (chkl) {
        const arr = Array.isArray(chkl.msg) ? chkl.msg : (chkl.msg ? [chkl.msg] : []);
        arr.forEach((m: any) => msgs.push({ type: m['@_type'] || 'E', shortText: m?.shortText?.txt || 'Syntax error', objName: m['@_objName'] || '' }));
      }
      const hasError = msgs.some((m: any) => /[EAX]/.test(m.type));
      const inactives: any[] = [];
      const ioc = parsed?.inactiveObjects;
      if (ioc) {
        const entries = Array.isArray(ioc.entry) ? ioc.entry : (ioc.entry ? [ioc.entry] : []);
        entries.forEach((e: any) => inactives.push(e));
      }
      const result = { success: !hasError && inactives.length === 0, messages: msgs, inactive: inactives };

      if (result && !result.success) {
        const errorText = formatActivationMessages(result.messages || []);

        // Offer to retry each object individually to isolate which one(s) are failing
        const choice = await this.elicitChoice(
          `Batch activation failed for ${objectRefs.length} object(s).\n${errorText}\n\n` +
          `Retry each object individually to find which one(s) are causing the failure?`,
          'action',
          ['Retry individually', 'Abort'],
          'Retry individually'
        );

        if (choice === 'Retry individually') {
          const passed: string[] = [];
          const failed: Array<{ name: string; error: string }> = [];
          for (const obj of objectRefs) {
            try {
              const r = await this.withSession(() =>
                this.adtclient.activate(obj.name, obj.uri)
              );
              if (r && !r.success) {
                failed.push({ name: obj.name, error: formatActivationMessages(r.messages || []) });
              } else {
                passed.push(obj.name);
              }
            } catch (e: any) {
              failed.push({ name: obj.name, error: (e as any).message });
            }
          }
          return this.success({
            activated: failed.length === 0,
            mode: 'individual_retry',
            passed,
            failed
          });
        }

        this.fail(`abap_activate_batch: activation failed.\n${errorText}`);
      }

      const notActivated = await this.stillInactive(objectRefs);
      if (notActivated.length) {
        return this.success({
          activated: false,
          objects: args.objects.map((o: any) => o.name),
          errors:
            `SAP reported the activation as successful, but these are still in the inactive-objects list: ${notActivated.join(', ')} — ` +
            `their active version did NOT change. Run abap_syntax_check on them.`
        });
      }

      const inactive = result?.inactive || [];
      const inactiveNames = inactive
        .map((i: any) => i.object?.['adtcore:name'])
        .filter(Boolean);

      // Offer to activate still-inactive dependents
      if (inactiveNames.length > 0) {
        const activateDeps = await this.confirmWithUser(
          `${objectRefs.length} object(s) activated. ` +
          `${inactiveNames.length} dependent(s) are still inactive: ${inactiveNames.join(', ')}. Activate them too?`,
          { dependents: inactiveNames.join(', ') }
        );
        if (activateDeps) {
          const activatedDeps: string[] = [];
          const failedDeps: string[] = [];
          for (const dep of inactive) {
            const depName = dep.object?.['adtcore:name'];
            const depUrl = dep.object?.['adtcore:uri'];
            if (depName && depUrl) {
              try {
                await this.withSession(() => this.adtclient.activate(depName, depUrl));
                activatedDeps.push(depName);
              } catch (_) {
                failedDeps.push(depName);
              }
            }
          }
          return this.success({
            activated: true,
            objectCount: objectRefs.length,
            objects: args.objects.map((o: any) => o.name),
            dependentsActivated: activatedDeps,
            dependentsFailed: failedDeps.length > 0 ? failedDeps : undefined
          });
        }
      }

      return this.success({
        activated: true,
        objectCount: objectRefs.length,
        objects: args.objects.map((o: any) => o.name),
        dependentsStillInactive: inactiveNames.length > 0 ? inactiveNames : []
      });
    } catch (error: any) {
      this.fail(formatError('abap_activate_batch', error));
    }
  }

  /**
   * Sanitize search query for SAP ADT quick search.
   * SAP only supports trailing wildcards (e.g. /ABC/BIL*).
   * Leading wildcards (*BILL*) and multi-wildcards (/ABC/*FOO*BAR*) return 400.
   * This method rewrites bad patterns into valid ones and returns a warning.
   */
  private sanitizeSearchQuery(query: string): { query: string; warning?: string } {
    if (!query) return { query };
    const original = query;

    // Pattern: *SOMETHING or *SOMETHING* (leading wildcard, no namespace)
    // e.g. *SF1403* → SF1403*
    if (query.startsWith('*')) {
      query = query.replace(/^\*+/, '').replace(/\*+$/, '') + '*';
      return {
        query,
        warning: `Rewrote "${original}" → "${query}" (SAP ADT only supports trailing wildcards)`
      };
    }

    // Pattern: /NS/*SOMETHING* (namespace + leading wildcard in name part)
    // e.g. /ABC/*BILL* → /ABC/BILL*
    // e.g. /VNO/*FORM* → /VNO/FORM*
    const nsMatch = query.match(/^(\/[^/]+\/)\*(.+)$/);
    if (nsMatch) {
      const ns = nsMatch[1];
      const rest = nsMatch[2].replace(/\*+$/, '') + '*';
      query = ns + rest;
      return {
        query,
        warning: `Rewrote "${original}" → "${query}" (SAP ADT only supports trailing wildcards)`
      };
    }

    // Pattern: multiple wildcards in the name e.g. /ABC/FOO*BAR*
    const wildcardCount = (query.match(/\*/g) || []).length;
    if (wildcardCount > 1) {
      // Keep everything up to the first wildcard
      const firstStar = query.indexOf('*');
      query = query.substring(0, firstStar + 1);
      return {
        query,
        warning: `Rewrote "${original}" → "${query}" (SAP ADT does not support multiple wildcards)`
      };
    }

    return { query };
  }

  private async handleSearch(args: any): Promise<any> {
    const { query, warning } = this.sanitizeSearchQuery(args.query);
    try {
      const results = await this.withSession(() =>
        this.adtclient.searchObject(query, args.type, args.max || 50)
      );
      const count = Array.isArray(results) ? results.length : 0;
      const hint = count === 0 && query && !query.includes('*')
        ? ` No results — try adding a wildcard, e.g. "${query}*"`
        : undefined;
      return this.success({ results, count, ...(warning ? { warning } : {}), ...(hint ? { hint } : {}) });
    } catch (error: any) {
      this.fail(formatError(`abap_search(${query})`, error) +
        (warning ? ` (original query "${args.query}" was rewritten to "${query}")` : ''));
    }
  }

  private async handleObjectInfo(args: any): Promise<any> {
    // For FUGR/FF (function modules), objectStructure is not meaningful on the FM directly.
    // Redirect to the parent FUGR if available, otherwise explain.
    const effectiveType = args.type?.toUpperCase() === 'FUGR/FF' ? 'FUGR/F' : args.type;
    const effectiveName = args.type?.toUpperCase() === 'FUGR/FF'
      ? (args.fugr || args.name)  // use fugr param if provided, else fall through and let buildObjectUrl fail clearly
      : args.name;

    const objectUrl = buildObjectUrl(effectiveName, effectiveType);

    try {
      const structure = await this.withSession(() =>
        this.adtclient.objectStructure(objectUrl)
      );

      // Surface the upgrade flag prominently — if true, edits will fail with "adjustment mode"
      const structureStr = JSON.stringify(structure).toLowerCase();
      const upgradeFlag = (structure as any)?.upgradeFlag === true ||
        structureStr.includes('"upgradeflag":true');

      return this.success({
        name: args.name,
        type: args.type,
        structure,
        upgradeFlag,
        upgradeWarning: upgradeFlag
          ? 'WARNING: This object is in SPAU adjustment mode. All lock/edit/delete operations will fail with "Enhancement is in adjustment mode." Use SPAU_ENH in SAP GUI to clear this before editing.'
          : undefined
      });
    } catch (error: any) {
      const info = parseAdtError(error);
      // For FUGRs, objectStructure may return an unusual shape or temporarily fail during
      // activation processing. Surface what we know rather than a raw API error.
      if (args.type?.toUpperCase() === 'FUGR/F' || args.type?.toUpperCase() === 'FUGR') {
        this.fail(
          `abap_object_info(${args.name}): Could not retrieve function group structure. ` +
          `If the function group is mid-activation or has an active lock, try again after activation completes. ` +
          `Details: ${info.message}`
        );
      }
      this.fail(formatError(`abap_object_info(${args.name})`, error));
    }
  }
}
