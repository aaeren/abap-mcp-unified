import type { Page } from 'playwright-core';
import type { SystemDef } from './systems.js';
import { openSession, logonIfNeeded, settle, closeSession, webGuiUrl, currentVisibility } from './webgui.js';

/**
 * STMS "Import Request" for one request, in a Web GUI dialog session of the QA system.
 *
 * Why a dialog session: with DEV and QA in different transport groups (separate transport directories)
 * the request's data file and cofile must be copied into QA's directory before the import. SAP does that
 * only in the STMS screen layer (TMS_UI_IMPORT_TR_REQUEST → TMS_MGR_TRANSMIT_TR_QUEUE for the selected
 * requests), before TMS_MGR_IMPORT_TR_REQUEST. No remote-enabled function module does it:
 * CTS_API_IMPORT_CHANGE_REQUEST adds the request from QA's own directory (tp 0247), and
 * SCTS_API_IMPORT_TRANSP_ITEMS refreshes the queue and imports, but its file sync gets no queue list
 * and copies nothing (SAP_BASIS 757, read 2026-12-17).
 *
 * Everything is checked by things that do not depend on the logon language: the transaction in the
 * OK-code field's hint, popup program + screen (close button id), field ids that are row:column
 * positions of the dynpro. The import is only started when the import popup shows exactly the
 * request and target system asked for. Nothing else in the queue is touched.
 *
 * Screens (S/4HANA, SAP_BASIS 757, 2026-12-17):
 * - STMS_IMPORT list: request = list label (.lsAbapList__item); F9 selects it; fcode IMPS = Import Request;
 *   the list header holds "<n> / <m>" and the date + time the queue was last read; REFR = Refresh
 *   (reads the queue again, no popup); FTPQ = Adjust Import Queue and SEBU = Find in Other Groups are not used
 * - SAPLTMSU 0220 Import Transport Request: request M1:46:::0:18, target system M1:46:::1:18,
 *   target client M1:46:::2:18; tabs Date/Execution/Options (defaults: immediate, asynchronous,
 *   no options); "Import Transport Request Again" = Options row 2; Enter = Continue
 * - then "Start import" = SAPLSPO1 0600 at level 2 (default button No!), question in an HTML control:
 *   "Import transport request <TR> into system <SID> client <CLI>?"; Yes = M2:46:::8:5
 * - SAPLSPO1 0100 confirmation: Yes = row 3 col 6; SAPLTMSU_ALT 0100 = TMS alert; SAPLSYSF 0800 = Find
 * - the screen is read only after two equal readings (popups render in steps)
 */

export interface StmsImportResult {
  /** The import popup was confirmed and no error popup followed. */
  started: boolean;
  problem?: string;
  /** What the flow saw and did, in order. */
  trail: string[];
}

interface Popup { level: number; program: string; text: string }

const byId = (page: Page, id: string) => page.locator(`[id="${id.replace(/"/g, '\\"')}"]`);

/**
 * The top-most open popup: its modal level (M1, M2 …), program+screen (from its close button
 * "<program><screen>_<level>-close") and visible text — fields, labels and the question of
 * POPUP_TO_CONFIRM, which SAPLSPO1 0600 shows in an HTML control (same-origin iframe).
 */
async function topPopup(page: Page): Promise<Popup | undefined> {
  return page.evaluate(() => {
    const visible = (e: Element) => (e as HTMLElement).offsetParent !== null;
    let level = 0;
    for (const e of Array.from(document.querySelectorAll('[id^="M"]'))) {
      const m = /^M(\d+):/.exec(e.id);
      if (m && Number(m[1]) > level && visible(e)) level = Number(m[1]);
    }
    if (!level) return undefined;
    const close = Array.from(document.querySelectorAll(`[id$="_${level}-close"]`)).filter(visible).pop();
    const program = close ? close.id.replace(/_\d+-close$/, '') : 'unknown';
    const parts = Array.from(document.querySelectorAll(`[id^="M${level}:46"]`))
      .filter(e => visible(e) && e.children.length === 0)
      .map(e => ((e as HTMLInputElement).value ?? '') || (e as HTMLElement).innerText || '');
    for (const f of Array.from(document.querySelectorAll('iframe'))) {
      if (!visible(f) || /blindlayer/i.test(f.id)) continue;
      try { parts.push(f.contentDocument?.body?.innerText || ''); } catch (_) { /* other origin */ }
    }
    const text = parts.map(t => t.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' ');
    return { level, program, text: text.slice(0, 600) };
  });
}

/**
 * The popup once the round trip is over: the same reading twice in a row (the Web GUI renders a
 * popup in steps — first the frame, then the fields, then the HTML question).
 */
async function stablePopup(page: Page, timeoutMs = 20000): Promise<Popup | undefined> {
  const t0 = Date.now();
  let prev = JSON.stringify(await topPopup(page));
  while (Date.now() - t0 < timeoutMs) {
    await page.waitForTimeout(800);
    const cur = await topPopup(page);
    const now = JSON.stringify(cur);
    if (now === prev && (!cur || cur.text)) return cur;
    prev = now;
  }
  return topPopup(page);
}

/** "Yes" of a confirmation popup: the leftmost button of its button row (Yes / No / Cancel). */
async function yesButton(page: Page, level: number): Promise<string | undefined> {
  return page.evaluate(lv => {
    const re = new RegExp(`^M${lv}:46:::(\\d+):(\\d+)$`);
    const buttons = Array.from(document.querySelectorAll('[role="button"]'))
      .filter(e => (e as HTMLElement).offsetParent !== null && re.test(e.id) && (e as HTMLElement).innerText.trim())
      .map(e => { const m = re.exec(e.id)!; return { id: e.id, row: Number(m[1]), col: Number(m[2]) }; });
    const rows = new Map<number, typeof buttons>();
    for (const b of buttons) rows.set(b.row, [...(rows.get(b.row) || []), b]);
    const row = [...rows.values()].sort((a, b) => b.length - a.length)[0];
    return row && row.length >= 2 ? row.sort((a, b) => a.col - b.col)[0].id : undefined;
  }, level);
}

/** Text of the status bar (bottom line of the window), if any. */
async function statusText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const limit = window.innerHeight - 70;
    return Array.from(document.querySelectorAll('span, div'))
      .filter(e => e.children.length === 0 && (e as HTMLElement).offsetParent !== null &&
        e.getBoundingClientRect().top > limit && !/^OK$/.test((e as HTMLElement).innerText.trim()))
      .map(e => (e as HTMLElement).innerText.trim()).filter(Boolean).join(' ').slice(0, 300);
  });
}

async function okCode(page: Page, code: string): Promise<void> {
  const field = page.locator('#ToolbarOkCode');
  await field.click();
  await field.fill(code);
  await field.press('Enter');
  await settle(page);
}

/**
 * Header of the import queue list, e.g. "Requests for QAS:" "3135 / 3152" "17.12.2026" "15:54:08":
 * the counts and when STMS last read the queue. Language independent: only the number patterns are used.
 */
async function queueHeader(page: Page): Promise<{ count: string; read: string }> {
  return page.evaluate(() => {
    const items = Array.from(document.querySelectorAll('.lsAbapList__item')).slice(0, 30)
      .map(e => (e as HTMLElement).innerText.trim()).filter(Boolean);
    const date = items.find(t => /^\d{1,4}[./-]\d{1,2}[./-]\d{1,4}$/.test(t)) || '';
    const time = items.find(t => /^\d{1,2}:\d{2}(:\d{2})?$/.test(t)) || '';
    return { count: items.find(t => /^\d+\s*\/\s*\d+$/.test(t)) || '', read: `${date} ${time}`.trim() };
  });
}
const headerText = (h: { count: string; read: string }) => (h.read ? `read ${h.read}, ${h.count || '? / ?'}` : 'header not readable');

/**
 * STMS_IMPORT shows the queue as it was last read (the time in the list header); opening the
 * transaction does not read it again — a request released after that time is not in the list.
 * Refresh (REFR) reads it again; with separate transport groups that read also brings in the new
 * requests of the other group. Waits until the header shows a new read time. A popup is noted and
 * cancelled (Escape), never confirmed.
 */
async function refreshQueue(page: Page, trail: string[]): Promise<void> {
  const before = await queueHeader(page);
  trail.push(`queue as opened: ${headerText(before)}`);
  await okCode(page, 'REFR');
  const t0 = Date.now();
  while (Date.now() - t0 < 120_000) {
    const p = await topPopup(page);
    if (p) {
      const q = await stablePopup(page);
      if (q) {
        trail.push(`popup after Refresh ${q.program}, cancelled: ${q.text}`);
        await page.keyboard.press('Escape');
        await settle(page);
        continue;
      }
    }
    const now = await queueHeader(page);
    if (now.read && now.read !== before.read) { trail.push(`Refresh: queue ${headerText(now)}`); return; }
    await page.waitForTimeout(1000);
    await settle(page, 5000);
  }
  trail.push(`Refresh: queue not read again within 2 minutes (${headerText(await queueHeader(page))})`);
}

async function rowVisible(page: Page, trkorr: string): Promise<boolean> {
  return page.evaluate(tr => Array.from(document.querySelectorAll('.lsAbapList__item'))
    .some(e => (e as HTMLElement).innerText.trim() === tr), trkorr);
}

/** Bring the request's line onto the screen: new requests are at the end of the queue, else Find (%SC). */
async function showRow(page: Page, trkorr: string, trail: string[]): Promise<boolean> {
  await okCode(page, 'P++');
  if (await rowVisible(page, trkorr)) return true;
  await okCode(page, 'P--');
  await okCode(page, '%SC');
  const find = await stablePopup(page);
  if (!find?.program.startsWith('SAPLSYSF')) {
    trail.push(`Find did not open (${find?.program || 'no popup'})`);
    if (find) await page.keyboard.press('Escape');
    return false;
  }
  await byId(page, 'M1:46:::0:16').fill(trkorr);
  await page.keyboard.press('Enter');
  await settle(page);
  // "Search unsuccessful" comes as an info popup on top of the Find popup.
  for (let i = 0; i < 3 && (await topPopup(page)); i++) {
    const p = await topPopup(page);
    trail.push(`Find: ${p!.text}`);
    await page.keyboard.press('Escape');
    await settle(page);
  }
  return rowVisible(page, trkorr);
}

export async function stmsImportRequest(
  sys: SystemDef, trkorr: string, sid: string, client: string, opts: { again?: boolean } = {},
): Promise<StmsImportResult> {
  const trail: string[] = [];
  const s = { ...sys, name: `${sys.name}#stms` };
  const { page } = await openSession(s, currentVisibility() ?? false);
  const fail = (problem: string): StmsImportResult => ({ started: false, problem, trail });
  try {
    await page.goto(webGuiUrl(s, 'STMS_IMPORT'), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await settle(page, 15000);
    await logonIfNeeded(page, s);
    if (await page.locator('input[name="sap-user"]').count()) {
      return fail(`Web GUI logon of ${sys.user} to ${sys.name} failed — check user/password in the systems file (not retried)`);
    }
    const hint = (await page.locator('#ToolbarOkCode').getAttribute('data-hint').catch(() => null)) || '';
    if (!hint.includes(':STMS_IMPORT')) {
      const body = (await page.evaluate(() => document.body?.innerText || '')).replace(/\s+/g, ' ').slice(0, 300);
      return fail(`STMS_IMPORT did not open in ${sys.name} (${await page.title()}): ${body}`);
    }
    trail.push(`STMS_IMPORT opened in ${sys.name} as ${sys.user}`);
    const early = await topPopup(page);
    if (early) return fail(`unexpected popup ${early.program} on the import queue: ${early.text}`);

    await refreshQueue(page, trail);
    if (!(await showRow(page, trkorr, trail))) {
      // "Adjust Import Queue" (FTPQ) and "Find in Other Groups" are not used: they put back every request
      // missing from the queue, also the ones deleted from it on purpose.
      return fail(`${trkorr} is not in the import queue of ${sid} (queue ${headerText(await queueHeader(page))}, after Refresh)`);
    }
    const row = page.locator('.lsAbapList__item', { hasText: new RegExp(`^\\s*${trkorr}\\s*$`) }).first();
    await row.click();
    await page.keyboard.press('F9');
    await settle(page);
    trail.push(`${trkorr} selected in the queue`);

    await okCode(page, 'IMPS');
    const imp = await stablePopup(page);
    if (!imp?.program.startsWith('SAPLTMSU220')) {
      if (imp) await page.keyboard.press('Escape');
      return fail(`the import dialog did not open (${imp ? `${imp.program}: ${imp.text}` : await statusText(page) || 'no popup'})`);
    }
    const shownReq = (await byId(page, 'M1:46:::0:18').inputValue()).trim();
    const shownSys = (await byId(page, 'M1:46:::1:18').inputValue()).trim();
    if (shownReq !== trkorr || shownSys !== sid) {
      await page.keyboard.press('Escape');
      return fail(`the import dialog shows ${shownReq || '(no request)'} → ${shownSys || '?'} instead of ${trkorr} → ${sid}; cancelled`);
    }
    const clientField = byId(page, 'M1:46:::2:18');
    await clientField.fill(client);
    if (opts.again) {
      await byId(page, 'M1:46:1::0:2-title').click();
      await settle(page);
      const again = page.locator('[role="checkbox"][id^="M1:46:1:"][id$="::2:1"]').first();
      if ((await again.getAttribute('aria-checked')) !== 'true') await again.click();
      await settle(page);
      if ((await again.getAttribute('aria-checked')) !== 'true') {
        await page.keyboard.press('Escape');
        return fail('could not tick "Import Transport Request Again"; cancelled');
      }
      trail.push('option: import again');
    }
    if ((await clientField.inputValue()).trim() !== client) {
      await page.keyboard.press('Escape');
      return fail(`could not set target client ${client} in the import dialog; cancelled`);
    }
    trail.push(`import dialog: ${trkorr} → ${sid} client ${client}, start immediately, asynchronous`);
    // Enter = Continue. It is answered by the "Start import" question (SAPLSPO1 0600, default button No).
    await clientField.press('Enter');
    await settle(page, 15000);

    let problem: string | undefined;
    let confirmed = false;
    for (let i = 0; i < 6; i++) {
      let p = await stablePopup(page);
      // The question of SAPLSPO1 0600 loads after its buttons; the import dialog may still be the top
      // popup for a moment after Enter. Give both a little longer before judging the screen.
      for (let k = 0; k < 12 && p && (
        (p.program.startsWith('SAPLSPO1') && !p.text.includes(trkorr)) ||
        (i === 0 && p.program.startsWith('SAPLTMSU220'))); k++) {
        await page.waitForTimeout(800);
        p = await topPopup(page);
      }
      if (!p) break;
      trail.push(`${p.program}: ${p.text}`);
      const yes = p.program.startsWith('SAPLSPO1') && p.text.includes(trkorr) ? await yesButton(page, p.level) : undefined;
      if (p.program.startsWith('SAPLTMSU_ALT')) {
        problem = `TMS alert: ${p.text}`;
        await page.keyboard.press('Enter');
      } else if (yes && confirmed) {
        // Never answer twice: the question is still shown although the answer was given.
        problem = `"${p.program}" still open after answering Yes`;
      } else if (yes) {
        await byId(page, yes).click();
        confirmed = true;
        trail.push('answered Yes');
        // The answer starts the import (files are copied first); the Web GUI keeps showing the
        // question until that round trip is over — wait for it instead of reading it again.
        const t0 = Date.now();
        while (Date.now() - t0 < 120_000) {
          await page.waitForTimeout(1000);
          const q = await topPopup(page);
          if (!q || q.level !== p.level || q.program !== p.program) break;
        }
      } else {
        // Anything else (the import dialog itself still open, an unknown question): stop, never guess.
        problem = `unexpected screen ${p.program}, cancelled: ${p.text}`;
        await page.keyboard.press('Escape');
      }
      await settle(page, 15000);
      if (problem) break;
    }
    // Leave no dialog behind (Escape cancels; nothing is confirmed by it).
    for (let i = 0; i < 3 && (await topPopup(page)); i++) { await page.keyboard.press('Escape'); await settle(page); }
    const status = await statusText(page);
    if (status) trail.push(`status bar: ${status}`);
    // Once "Start import" is answered the import runs: the caller decides by QA's import log.
    if (confirmed) return { started: true, trail: problem ? [...trail, `after the start: ${problem}`] : trail };
    return fail(problem || 'the "Start import" question did not appear — nothing was confirmed');
  } finally {
    try {
      await page.goto(`${webGuiUrl(s)}&~OkCode=/NEX`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    } catch (_) { /* closing anyway */ }
    await closeSession(s.name);
  }
}
