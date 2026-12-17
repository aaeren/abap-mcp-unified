# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run build          # Compile TypeScript → dist/
npm test               # Unit tests only (~180 tests, no SAP needed, <3s)
npm run test:coverage  # Unit tests with coverage report
npm run test:live      # Integration tests (needs SAP env vars)
npm run test:e2e       # End-to-end write lifecycle (create → write → activate → delete)
npm run dev            # Launch MCP Inspector for interactive tool testing
```

Run a single test file:
```bash
npx jest src/__tests__/unit/urlBuilder.test.ts
npx jest src/__tests__/unit/errors.test.ts
```

After any source change: `npm run build` — the MCP server runs from `dist/`, not `src/`.

## Architecture

### Request Flow

```
index.ts (AbapAdtServer)
  → handler.validateAndHandle(toolName, args)   ← centralized required-field check
    → handler.handle(toolName, args)             ← switch to concrete method
      → this.withSession(() => adtclient.xxx())  ← auto-reconnect wrapper
```

`index.ts` registers all handlers, wires elicitation/notify/sampling callbacks, and dispatches every `tools/call` to the correct handler's `validateAndHandle`. No tool routing logic lives outside `index.ts`.

### Handler Hierarchy

All 8 handlers extend `BaseHandler` (`src/handlers/BaseHandler.ts`), which provides:
- `withSession(fn)` — wraps every ADT call; detects session expiry (401, ambiguous 400) and re-logins transparently
- `validateAndHandle(toolName, args)` — checks JSON schema `required` fields before any handler code runs
- `elicitForm / elicitChoice / confirmWithUser` — MCP elicitation forms injected from `index.ts`
- `notify(msg, level)` — progress messages visible in Claude Code's UI
- `askClaude(system, user)` — sampling to ask Claude a question without interrupting the user
- `fail(msg)` — throws McpError; never returns

### Lock → Write → Unlock Pattern

**Critical invariant**: lock, write, and unlock for any object MUST happen inside a single `withSession(async () => { ... })` block — never in separate `withSession` calls.

Reason: if a session timeout fires between calls, `withSession` re-logins and retries only the one operation it wraps. A lock handle acquired in session A is invalid in session B.

The canonical pattern (from `handleSetSource`):
```typescript
const doWrite = async (): Promise<void> => {
  const r = await this.adtclient.lock(objectUrl);
  lockHandle = r.LOCK_HANDLE;
  try {
    await this.adtclient.setObjectSource(sourceUrl, source, lockHandle!, transport);
  } catch (err) {
    try { await this.adtclient.unLock(objectUrl, lockHandle!); } catch (_) {}
    lockHandle = null;
    // If unLock also failed (dead session), sleep before rethrowing so SAP's
    // session cleanup can release the orphaned enqueue entry before withSession retries.
    if (writeWasDeadSession) await new Promise(r => setTimeout(r, 3000));
    throw err;
  }
  await this.adtclient.unLock(objectUrl, lockHandle!);
  lockHandle = null;
};
await this.withSession(doWrite);
```

`SourceHandlers.writeSource` (shared by `abap_set_source`, `abap_edit_source`, `abap_edit_method`) retries on "locked by another" errors (0 / 3 / 8 / 20 / 40 s) with `notify()` progress messages.

### Source edits and write verification

- ADT returns source with CRLF, models send LF. `src/lib/sourceEdit.ts` does every find/replace on LF text and restores SAP's line ends before the write. Exact match first, then a whitespace-tolerant retry; the match must be unique unless `replace_all`.
- `abap_edit_source`: read → edit → syntax check → `writeSource` → read back. An include is checked in the context of its first main program (`mainPrograms()`); errors that the unedited source already had do not block the write.
- Every write is read back (`verifyWritten`). The comparison ignores line ends, trailing blanks and empty lines — SAP adds empty lines after a function module signature.
- `base_hash` is `sourceHash()` of the version the caller edited; `guardWrite` refuses the write when SAP now holds something else. For FUGR/FF it also refuses a source without parameters when the function module has some (that would reset the interface).
- Never patch source with `READ REPORT` / `INSERT REPORT` in `abap_run`: they work on the active version while ADT writes the inactive one, and they create no transport entry.

### Temp classes (`executeAbap`)

Internal callers pass a base name; `executeAbap` appends a random suffix (`uniqueClassName`). Parallel calls — several tool calls at once, or several Claude windows on one SAP user — must never share a temp class: with fixed names they deleted each other's class or left a lock. Only `abap_run` with an explicit `className` uses the exact name.

### Activation

- FUGR/FF and FUGR/I are activated by their own URI (`resolveNestedUrl`). Activating the FUGR/F URI for a function module failed without a message.
- After SAP reports success, `stillInactive()` checks the inactive-objects list; an object still listed is returned as `activated: false` (SAP reported success once while a syntax error kept the report inactive).

### Unlock

`abap_unlock`: `DEQUEUE_ESEOCLASS` (CLAS/INTF), `DEQUEUE_ESRDIRE` (PROG; FUGR on `SAPL<group>`), then `ENQUEUE_READ` + `ENQUE_DELETE` for the user's own remaining entries whose GARG contains the name. `ENQUEUE_DELETE`, `DEQUEUE_EENREPSRC` and `DEQUEUE_EENLOGOPG` do not exist (checked in TFDIR, S/4HANA 2023). `abap_delete` unlocks after the DELETE — SAP otherwise keeps the deleted object's enqueue entry until the session ends.

### Error Classification Pipeline

`src/lib/errors.ts`:
- `parseAdtError(error)` — classifies SAP errors into `AdtErrorInfo` fields: `isSessionTimeout`, `isLocked`, `isNotFound`, `isUpgradeMode`, `isAmbiguous400`
- `isAmbiguous400` — HTTP 400 with no meaningful body; treated as session expiry (stale CSRF token). `withSession` detects this and re-logins automatically.
- `formatError(operation, error)` — converts classified errors into actionable human-readable messages with self-correction hints (what to call next, why it failed)

**`AdtErrorException` field layout:** The library stores the HTTP status in `.err` (not `.response.status` — `.response` is often `undefined`). `parseAdtError` reads `error?.response?.status ?? error?.err` so both shapes are covered. Do not rely on `error?.response?.status` alone.

When adding a new error condition, update `parseAdtError` first (adds detection), then `formatError` (adds the message).

### URL Construction

`src/lib/urlBuilder.ts` is the single source of truth for all ADT paths. `TYPE_PATHS` maps ABAP type strings to their ADT base paths. `buildObjectUrl(name, type)` is for lock/unlock/delete; `buildSourceUrl(name, type)` appends `/source/main` for read/write.

Namespace encoding: `/` → `%2f`, `$` → `%24`, always lowercase. Handled by `encodeAbapName()`.

Nested types (FUGR/I, FUGR/FF) require runtime URL discovery via `searchObject` — see `resolveNestedUrl` in `BaseHandler`.

### Transport Release

`TransportHandlers.releaseAndWait` → `releaseOne(number, ignoreAtc, ignoreLocks)` wraps `adtclient.transportRelease` (`newreleasejobs` / `relwithignlock` / `relObjigchkatc`). Older SAP systems (S/4HANA 2022) require an XML `<tm:root>` request body in the release POST — the library sends no body. When the "expected the element" error appears, `releaseOne` retries via `h.request` with the body.

`ADTClient.transportRelease` signature: `(transportNumber, ignoreLocks, IgnoreATC)` — `ignoreAtc` goes in the **third** slot, not second.

- No elicitation/confirmation in release tools: in practice the form always came back "cancelled". The client's tool permission is the gate.
- Transport of copies (E070-TRFUNCTION `T`) is always released ignoring locks (TR 776 otherwise). A lock-only refusal of other requests is retried once ignoring locks.
- ADT endpoint failure → `TRINT_RELEASE_REQUEST` through `executeAbap` (non-dialog).
- Success is decided by E070-TRSTATUS (`R`/`N`, or `O` = export running), never by the HTTP status alone.

### Transport Assign

`handleAssign` appends the object through ABAP (`TR_APPEND_TO_COMM_OBJS_KEYS`, `iv_dialog = ' '` — the default dialog mode dumps in classrun) into the caller's open task of the request; for a ToC `TRINT_APPEND_COMM` without a lock (the checked append refuses ToCs with TK 127). It then verifies the E071 entry. Never use `transportReference()` to assign — it is a GET that only resolves the object URL.

### transport_create

When the ADT create endpoint fails with "Error during deserialization", `createViaAbap` creates the request with `TR_INSERT_REQUEST_WITH_TASKS` (type K, a task for the user, `iv_devclass`), the target from `TR_GET_TRANSPORT_TARGET` with only `iv_development_class` — with `iv_use_default = 'X'` it returns rc 1.

### transport_to_qa

ToC = `TR_INSERT_REQUEST_WITH_TASKS` (type `T`, target = E070-TARSYSTEM of the sources) + `TR_COPY_COMM` from each request **and** each open task (objects sit in the tasks until those are released). Inactive objects (DWINACTIV) stop it before anything is created. A refused import leaves the ToC released and is reported, not thrown; `transport_import` retries it.

### Import into QA (`transport_to_qa`, `transport_import`)

`TransportHandlers.importIntoQa`:
- **Different transport groups → STMS in the Web GUI of QA** (`src/lib/stmsGui.ts`, `importViaGui`). The groups are read from QA's `TMSCSYS-NFSGRP`; the source SID is the request number prefix. The flow:
  1. Open STMS_IMPORT in a headless session named `<qa>#stms`. It reuses the running browser's visibility, so the user's GUI windows stay open.
  2. Refresh (`REFR`). STMS_IMPORT shows the queue as it was last read — the list header holds `<n> / <m>` and that date and time — so a request released later is not in the list. Wait until the header shows a new read time; a popup there is cancelled (Escape). The header before and after goes into the trail.
  3. Go to the last page (`P++`), else Find `%SC`. Click the request label, then F9 to select it.
  4. `IMPS`. Check that the dialog is SAPLTMSU 0220 and shows exactly this request and SID; set the client; press Enter.
  5. Answer the "Start import" question (SAPLSPO1 0600, level 2, default button **No**, question in an iframe) with Yes, only if it names the request. Then wait for the question to close; never answer twice.
  6. Log off (`/NEX`), then follow QA's `TPALOG` until step G (or rc ≥ 12), for at most 10 minutes.

  Any other screen → Escape and stop. Popups render in steps, so the screen is read only after two equal readings. First live run (2026-12-17): 55 s, rc 4. A later run did not find a request released 12 minutes after the queue's last read — hence step 2.
- **From inside QA** when the connected system's systems-file entry has `"qaSystem": "<entry>"` (and that entry, if `readOnly`, has `"allowImport": true`): SOAP RFC (`src/lib/soapRfc.ts`, `/sap/bc/soap/rfc`, basic auth per call) → `RFC_SYSTEM_INFO` (SID check) → `CTS_API_IMPORT_CHANGE_REQUEST` (QA imports into itself — no TMSSUP logon popup). Result/rc from QA's `TPALOG` via `RFC_READ_TABLE`; a request already imported is reported instead of imported again (`again=true` overrides). A QA client typically refuses all repository changes (T000-CCNOCLIIND), so `executeAbap` cannot run there — only remote-enabled FMs (TFDIR-FMODE `R`) can.
- **Otherwise / when SOAP is unavailable**: `TMS_MGR_IMPORT_TR_REQUEST` through `executeAbap` on the development system. Its TMSSUP destination usually asks for an interactive logon → "TMS communication error" in the background.
- A 401 from QA stops at once (each try is a failed logon in QA).
- **Different transport groups** (DEV and QA with separate transport directories), verified in a customer QA system's `TMSALOG` on 2026-12-17:
  - Reading the QA import queue (`TMS_MGR_READ_TRANSPORT_QUEUE` with `iv_read_shadow`, i.e. STMS Refresh) runs `TMS_MGR_TRANSMIT_TR_QUEUE` without FTP: new requests from DEV's buffer for QA come into the queue **without files**, and DEV's buffer entry is committed as transferred. STMS_IMPORT itself opens the queue as last read (cached); a request released after that read is missing until Refresh.
  - STMS **Import Request** copies the files of the selected requests in its screen layer (`TMS_UI_IMPORT_TR_REQUEST` → `TMS_MGR_TRANSMIT_TR_QUEUE` → `TMS_CI_GET_FILES` in QA), then calls `TMS_MGR_IMPORT_TR_REQUEST`, which copies nothing. TMSADM lacks S_CTS_ADMI in that QA; TMS retries as the calling user (`<user>@<QA SID>()`), which also worked over SOAP.
  - No remote-enabled FM copies the files (source read in SAP_BASIS 757, 2026-12-17), so with separate groups the import needs the Web GUI:
    - `CTS_API_IMPORT_CHANGE_REQUEST` runs ADDTOBUFFER from QA's own directory → 0247.
    - `SCTS_API_IMPORT_TRANSP_ITEMS` = `refresh( force )` (the same read as STMS Refresh) + `import_some` of the given requests only. Its `transmit_queue` calls `TMS_MGR_TRANSMIT_TR_QUEUE` with `iv_use_list` but no queue list, which copies nothing. On a one-group system it refreshed the queue and refused an unknown request (SCTS_DIST_CTL_TRANSP 012, rc 42).
    - `SCTS_CLOUD_API_MEDIATED_IMPORT` takes no request list: it imports the whole Cloud TMS (mediated) queue.
    - From DEV, `abap_run` reaches QA's TMS only through TMSADM (no import authorization in QA) and TMSSUP (interactive logon) → "TMS communication error". Without the Web GUI it takes a Basis change: trusted TMSSUP, import authorization for TMSADM in QA, or one transport group.
  - `CTS_API_IMPORT_CHANGE_REQUEST` and STMS **Extras → Other Requests → Add** (`TMS_MGR_FORWARD_TR_REQUEST`) only run ADDTOBUFFER → tp 0247 "addtobuffer has problems with data- and/or cofile". Add does **not** copy files.
  - A request **deleted** from the QA queue (`DELFROMBUFFER`) never comes back by itself; Add then fails with 0247. `qaTmsDiagnosis` finds both cases in QA's `TMSALOG`. Fix: a new ToC (it arrives with the next queue open), then Import Request.
  - Do not use "Find in Other Groups" / "Adjust Import Queue": they re-add every request missing from the queue, including ones others deleted on purpose. Refresh does not: it only reads what is still in DEV's buffer for QA.
  - STMS function codes (GUI status of `SAPLTMSU_IQ`): `APRQ` Add, `IMPS` Import Request (needs a selected request, otherwise "No transport request selected"), `%SC` Find, `SEBU` Find in Other Groups, `FTPQ` Adjust Import Queue, `REFR` Refresh (no popup; the header shows the new read time), `P++` last page. The Fiori-themed Web GUI hides `#ToolbarOkCode`; `okCode()` needs it visible. Popups: Import = SAPLTMSU 0220 (request `M1:46:::0:18`, system `M1:46:::1:18`, client `M1:46:::2:18`, tabs Date/Execution/Options — defaults immediate, asynchronous, no options), Start import = SAPLSPO1 0600 at level 2 (Yes `M2:46:::8:5`, close button `SAPLSPO1600_2-close`), Add = SAPLTMSU 0240 (request field `M1:46:::0:20`), confirm = SAPLSPO1 0100 (Yes `M1:46:::3:6`), TMS alert = SAPLTMSU_ALT 0100, Find = SAPLSYSF 0800 (`M1:46:::0:16`). The Web GUI ids are row:column positions, so they don't depend on the language.

### Web GUI

The Fiori-themed Web GUI keeps `#ToolbarOkCode` in the page but hidden. `startTransaction` types into it only when it is visible; otherwise it ends the session (`~OkCode=/NEX`) and starts the transaction through the `~transaction` URL parameter. There is one window per system per server process — no `gui_*` from parallel agents.

### Open SQL (freestyle) — two hard limits

- Run it through `BaseHandler.freestyle()` — a separate **stateless** client. Every data-preview query generates programs in its session; on the stateful session the 19th query broke the session (HTTP 400 for every later query).
- The endpoint cuts statements longer than ~255 characters; a literal on the cut fails ("Yalnızca bir SELECT deyimi geçerli" / "text literal longer than 255"). Keep statements single-line and < 250 characters; split IN lists (`TransportHandlers.sqlIn`). A `.` inside a literal also breaks the statement.

### `raw_http` Hard Rule

**Never use `raw_http` to POST to lock endpoints** (`?method=adtLock`). Each `raw_http` call may use a different ICM HTTP session from the ADT client. A failed lock POST leaves a stale enqueue entry with no handle on our side, blocking all subsequent writes until SM04/SM12 cleanup. The `raw_http` tool description states this explicitly.

### MCP Prompts

`index.ts` defines 4 built-in prompts callable as slash commands: `fix-atc`, `transport-review`, `class-overview`, `release-transport`. These are multi-step ABAP workflows pre-scripted as MCP prompt messages. Add new ones to the `PROMPTS` array.

## Test Structure

Unit tests (`src/__tests__/unit/`) test `urlBuilder.ts` and `errors.ts` exhaustively and `BaseHandler` validation — no mocking of `adtclient`. Integration and E2E tests require live SAP connection via environment variables (`SAP_URL`, `SAP_USER`, `SAP_PASSWORD`, `SAP_CLIENT`).

The 2 known failing unit tests are stale expectations for SRVD/SRVB URL paths — the code is correct, the test assertions need updating.
