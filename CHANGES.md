# What Changed

This server focuses on letting the AI do real development work — not just read code, but write it, activate it, manage transports, and clean up after itself. The changes below address what broke when we started using it that way.

## Crash elimination

Every handler in the original would blow up with `Cannot read properties of undefined` if the AI forgot a parameter. We added a centralized validation middleware in BaseHandler that reads each tool's JSON schema `required` array and rejects calls with missing fields *before* any handler logic runs. One guard for all 25 tools. 163 unit tests verify it.

## Type auto-mapping

The ADT library needs `CLAS/OC`, `PROG/P`, `DDLS/DF`, etc. AIs send `CLAS`, `PROG`, `DDLS`. The server now maps 16 short types to their full subtypes automatically in `abap_create`. No more "Unsupported object type" errors.

## Transport tools rework (2026-12-17)

Collected from every past session that used the transport tools; each point was reproduced on a live system before the fix.

- **`transport_release` never released anything.** Its confirmation form (MCP elicitation) came back "cancelled by user" in all 13 real attempts, about 4 s after the call, even right after the user said "release it". The form is gone — the client's own tool permission is the gate. Release now: releases the open tasks that hold objects, then the request; retries "ignoring locks" when SAP refuses only with TR 776 "request is not completely locked"; falls back to `TRINT_RELEASE_REQUEST` if the ADT endpoint itself fails; waits until E070 says released; returns the export rc from the cofile.
- **Transport of copies.** A ToC is released with `relwithignlock` automatically — its objects stay locked in the original request, which is what made `TR_RELEASE_REQUEST` fail with TR 776.
- **New `transport_to_qa`.** Collects requests (by number or by text in the description) with their open tasks into a ToC for the QA target (`TR_INSERT_REQUEST_WITH_TASKS` type T + `TR_COPY_COMM`), stops before creating anything if a collected object is inactive, releases it and imports it through `TMS_MGR_IMPORT_TR_REQUEST`. When the import is refused from the development system (TMS logon / authorization in QA), the ToC is left in the QA queue and the reason is returned. `dryRun` shows the plan.
- **Import from inside QA + `transport_import`.** From the development system, TMS imports into QA through its TMSSUP destination, which asks for an interactive logon — a background call gets "TMS communication error". With `"qaSystem"` on the development entry of the systems file (and `"allowImport": true` on a readOnly QA entry) the import runs inside QA over SOAP RFC (`CTS_API_IMPORT_CHANGE_REQUEST`), checked against QA's import log (TPALOG). `transport_import` imports an already released request and does not import twice. When DEV and QA have separate transport directories, the request's files are not in QA (tp 0247); the tool reads QA's TMS alert log and says so. It also reports when the request was deleted from QA's import queue (who and when): such a request never returns to the queue by itself. Only STMS "Import Request" in a QA dialog session copies the files. "Other Requests → Add" does not, contrary to what the earlier text said. When DEV and QA are in different transport groups (QA's TMSCSYS), the tools now do exactly that in a headless Web GUI session of QA. The flow selects only the given request, checks the import dialog and the "Start import" question for that request number, and follows the import in QA's TPALOG. First live run: 55 s, rc 4. Generic `gui_*` tools stay blocked on readOnly systems.
- **STMS import: Refresh before selecting.** STMS_IMPORT opens the import queue as it was last read (the date and time in the list header), so a request released after that read was reported as "not in the import queue". The Web GUI flow now presses Refresh, waits for the header to show a new read time and writes the header before and after into the trail. A popup after Refresh is cancelled, never confirmed. No RFC route replaces the Web GUI when DEV and QA are in different transport groups: the file copy into QA happens only in the STMS screen layer; `CTS_API_IMPORT_CHANGE_REQUEST`, `SCTS_API_IMPORT_TRANSP_ITEMS` and `SCTS_CLOUD_API_MEDIATED_IMPORT` do not copy the files of one request (details in CLAUDE.md).
- **`transport_assign` silently did nothing for TABL/DOMA/DTEL/VIEW/FUGR/MSAG/ENHS/…** — it called `transportReference`, which is a GET that only resolves the object URL. It now appends the object with `TR_APPEND_TO_COMM_OBJS_KEYS` (non-dialog; `TRINT_APPEND_COMM` without a lock for a ToC), for every type, without rewriting source, and verifies the entry in E071 before reporting success. SAP's refusal (e.g. "locked in request X") is returned instead of a false success.
- **`transport_create`**: SAP does not derive the package ("Specify a package") — it is read from TADIR now. Descriptions over 60 characters caused "Error during deserialization" — they are shortened.
- **Open SQL on a stateless session.** Each data-preview query generates programs in the session it runs in; on the shared stateful session the 19th query of a server's lifetime failed with HTTP 400 and every later query too (`abap_query`, `abap_table`, `transport_contents`, `transport_list`). Queries now run on a separate stateless client: 45 queries in a row, 0 errors.
- **Freestyle statements over ~255 characters** are cut by the endpoint, and a literal on the cut fails with "only one SELECT statement" / "text literal longer than 255 characters". Transport queries split IN lists so each statement stays below 250 characters; `abap_query` explains the error.
- `transport_contents` includes the objects still in unreleased tasks (before, an open request looked empty), returns one line per object and a limit; `transport_list` falls back to E070 when the ADT list fails (400 on some releases); `transport_info` accepts a transport number.
- `abap_run` deletes a leftover runner class from a failed run without asking when it is a `$TMP` class (the same elicitation problem made every later run fail).

## Screen fixes (2026-12-18)

- **`abap_gui_status_write` did not change the running screen.** `RS_CUA_INTERNAL_WRITE` stores only the source; the old generated status stayed in use, even after activating the program. The tool now calls `RS_CUA_GENERATE` after the write and reports a failed generation.
- **`abap_dynpro_create` / `abap_dynpro_update` could not set "Without Application Toolbar".** New `header.no_toolbar`. Without it a full-screen ALV has an empty strip below the title in SAP GUI for Windows; Web GUI does not show it.

## Fixes from field notes (2026-12-17)

Collected from the notes kept while using the tools on several customer and product systems. Each fix was tested live on an S/4HANA 2023 system with `$TMP` objects (23 checks).

- **`abap_edit_method` never matched a multi-line `old_string`.** ADT returns source with CRLF line ends, the model writes LF. Matching now ignores line ends; if the exact text is not found, a retry treats any run of whitespace as equal (indentation, trailing blanks). `edits[]` applies several replacements with one syntax check, for a statement that is valid only after all parts changed. A replacement containing `$&` or `$'` is no longer expanded by `String.replace`. The syntax error text was always "undefined" (wrong field name).
- **New `abap_edit_source`** does the same for any object with source — program, include (syntax-checked in its main program's context, ignoring errors that were there before), function module, function group include, interface. Before, the only options were resending a whole 1,500-line include, or `READ REPORT` / `INSERT REPORT` in `abap_run`, which bypasses the transport and mixes the active and inactive versions.
- **Writes are verified.** `abap_set_source`, `abap_edit_source` and `abap_edit_method` read the source back and return `verified`, `lines`, `hash` (empty lines are ignored: SAP adds some after a function module signature). `abap_get_source` returns `hash`; passing it as `base_hash` refuses the write when the object changed since it was read — a stale local copy once overwrote a fix made directly in SAP. `abap_get_source(save_to)` and `abap_set_source(source_file)` keep large sources out of the conversation. `abap_get_source(version)` reads the active or the inactive version explicitly.
- **Function modules.** `abap_set_source` refuses a source without parameters for a function module that has some (it would reset the interface); `allow_interface_change` overrides. `abap_activate` / `abap_activate_batch` activate a function module (and a function group include) by its own URI — activating the group URI failed without a message. `fugr` is optional now.
- **Activation reported success while the object stayed inactive.** After SAP reports success, the inactive-objects list is checked; an object still in it is reported as `activated: false`.
- **Temp classes collided.** `abap_run` and the tools built on it (dynpro, text pool, GUI status, messages, unlock, transports) used fixed class names, so parallel calls deleted each other's class or left a lock. Each call now uses `<base>_<random>`.
- **`abap_unlock` could not clear a stale lock.** It called `ENQUEUE_DELETE` and `DEQUEUE_EENREPSRC` / `DEQUEUE_EENLOGOPG`, which do not exist; the fallback hid the error. It now uses `ENQUE_DELETE` (the FM SM12 uses) and `DEQUEUE_ESRDIRE`, and reports why if the cleanup cannot run.
- **`abap_delete` left the enqueue entry of the deleted object** until the session ended, so another session could not create an object of that name. The lock is released after the delete.
- **`transport_create` "Error during deserialization"** (seen on an S/4HANA 2022 system, a re-login did not help) now falls back to `TR_INSERT_REQUEST_WITH_TASKS` with a task for the user; the target comes from the package's transport layer (`TR_GET_TRANSPORT_TARGET`).
- **`gui_transaction` waited 30 s and failed in the Fiori-themed Web GUI**, where the command field exists but is hidden. A plain transaction now starts through the URL. The first `gui_open` right after `gui_close` could fail with "browser has been closed"; it retries once with a new browser. The tool descriptions say the window is shared — no `gui_*` from parallel agents.

## Delete bypass

The `abap-adt-api` library appends `?corrNr=TRANSPORT` to DELETE requests. SAP's DDLS endpoint rejects that parameter. We bypass the library and call `h.request(objectUrl, { method: 'DELETE', qs: { lockHandle } })` directly.

## ATC workaround

On systems with `ciCheckFlavour=true` (seen on S/4HANA 2025), `createAtcRun` ignores the variant and runs CI-scoped checks. We skip `createAtcRun` entirely and fetch the existing worklist via `atcCheckVariant` → `atcWorklists` — same results as a full Eclipse ATC run.

## Interface method auto-detection

`IF_OO_ADT_CLASSRUN` uses `~run` on ≤2023 and `~main` on 2024+. The original hardcoded `run`. We read the interface source after login to detect the correct method. The `abap_run` tool now works on every release without the user knowing which one it is.

## Session management

`withSession()` wraps every ADT call. If the session expires mid-operation, it re-logs in automatically and retries. Users never see a session timeout error.

## Error intelligence

`parseAdtError` classifies every SAP error: session timeout, upgrade mode (SPAU), locked objects, not found, opaque `I::000` codes, L-prefix include rejection. `formatError` adds actionable hints — "Check SM12 for locks", "Run SPAU_ENH to clear upgrade flag", "Use FUGR/FF instead of the system-generated include name." `formatActivationMessages` adds hints for syntax errors, inactive dependents, locked objects, and pipe character escaping in string templates. The AI reads these hints and self-corrects on the next call.

## Smart redirects

If the AI passes a transport number to `transport_info` (which expects an object name), the server detects the pattern via regex and responds: "Use `transport_contents` instead." This happens for every common mistake we've seen AIs make.

## MCP elicitation

When a required parameter is missing, instead of returning an error, the server sends an `elicitation/create` request back to the client. The user sees a form: "Which package should this object be created in?" with a default of `$TMP`. They pick, the server continues. No round-trip through the AI.

Wired up on:
- `abap_create` — missing package prompt
- `abap_set_source` — missing transport prompt (catches SAP rejection, asks user, retries)
- `abap_delete` — non-$TMP confirmation with object/transport context
- `abap_activate` — inactive dependents offer to activate them
- `abap_run` — leftover class from failed run, offers to delete and retry
- `transport_assign` — confirmation before modifying transport contents
- `transport_release` — irreversible action confirmation

Falls back gracefully on clients that don't support elicitation.

## abap_run rewrite

The original called the library's `runClass()` which sent no Accept header, causing silent failures. We call the classrun endpoint directly with `Accept: text/plain`. We also handle: session state transitions (stateful for activation → stateless for classrun), HTTP 200 with error body detection, 500 with ST22 dump hint, and automatic cleanup with best-effort delete in a `finally` block.

## abap_get_function_group

New tool. Fetches `/objectstructure`, parses all `atom:link` hrefs for includes and function modules, fetches all sources in parallel. One call gives you the entire function group instead of 15 individual `abap_get_source` calls.

## abap_query and abap_table fixes

The library's `runQuery()` omits `Content-Type`, causing 400 on all systems. We set `Content-Type: text/plain` and `Accept: application/*` via direct HTTP. `abap_table` detects LIKE/BETWEEN in WHERE clauses and routes through `datapreview/freestyle` instead of `tableContents` which rejects them.

## Test suite

163 unit tests covering URL builder (every object type, namespace encoding, edge cases), error classification (every SAP error condition), and input validation (every tool with missing required params). Integration test scaffold for live SAP testing. E2E write-path test: create → write → syntax check → activate → delete. AI self-test prompt for exploratory fuzzing. All running on Jest with ts-jest, `npm test` in under 3 seconds.

## What didn't change

The `abap-adt-api` library. The MCP SDK. The basic handler architecture (BaseHandler → subclass per domain). We built on what worked and fixed what broke in real use.
