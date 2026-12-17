import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import type { SystemDef } from './systems';

/**
 * SAP Web GUI driven through the locally installed Google Chrome (playwright-core, no bundled browser).
 *
 * One browser per server process, one context + page per SAP system. The state lives at module level
 * so it survives the handler rebuild that sap_connect performs. Contexts are not persistent: cookies
 * and the SAP session never touch the disk, and two Claude windows never fight over a profile lock.
 *
 * The browser is driven over the DevTools protocol, not the OS mouse/keyboard, so the user can keep
 * working in other windows. A minimized window may stop painting; leave it open behind other windows.
 */

interface GuiSession {
  system: string;
  context: BrowserContext;
  page: Page;
}

let browser: Browser | undefined;
let browserVisible: boolean | undefined;
const sessions = new Map<string, GuiSession>();

export const VIEWPORT = { width: 1440, height: 900 };

export function webGuiUrl(sys: SystemDef, transaction?: string): string {
  const base = sys.url.replace(/\/+$/, '');
  const qs = new URLSearchParams();
  if (sys.client) qs.set('sap-client', sys.client);
  if (sys.language) qs.set('sap-language', sys.language);
  if (transaction) qs.set('~transaction', transaction.toUpperCase());
  return `${base}/sap/bc/gui/sap/its/webgui?${qs.toString()}`;
}

async function getBrowser(visible: boolean): Promise<Browser> {
  if (browser && browser.isConnected() && browserVisible === visible) return browser;
  if (browser) await closeAll();
  browser = await chromium.launch({
    channel: 'chrome',
    headless: !visible,
    args: [`--window-size=${VIEWPORT.width + 20},${VIEWPORT.height + 140}`],
  });
  browserVisible = visible;
  browser.on('disconnected', () => {
    browser = undefined;
    sessions.clear();
  });
  return browser;
}

/**
 * Visibility of the running browser, if one runs. A caller that does not care about visibility passes
 * this to openSession, so it does not restart the browser (and close the user's open GUI windows).
 */
export function currentVisibility(): boolean | undefined {
  return browser && browser.isConnected() ? browserVisible : undefined;
}

/** Existing session for the system, if its page is still open. */
export function currentSession(system: string): GuiSession | undefined {
  const s = sessions.get(system);
  if (s && !s.page.isClosed()) return s;
  sessions.delete(system);
  return undefined;
}

export async function openSession(sys: SystemDef, visible: boolean): Promise<GuiSession> {
  const existing = currentSession(sys.name);
  if (existing && browserVisible === visible) return existing;
  try {
    return await newSession(sys, visible);
  } catch (e: any) {
    // Right after gui_close (or after the user closed the window) the browser can still report itself
    // connected while it shuts down; the first call then failed with "browser has been closed".
    if (!/closed|disconnected|crashed|Target page/i.test(String(e?.message || e))) throw e;
    await closeAll();
    return newSession(sys, visible);
  }
}

async function newSession(sys: SystemDef, visible: boolean): Promise<GuiSession> {
  const b = await getBrowser(visible);
  const context = await b.newContext({
    ignoreHTTPSErrors: sys.insecureTls === true,
    viewport: VIEWPORT,
    locale: sys.language?.toLowerCase() === 'tr' ? 'tr-TR' : 'en-US',
  });
  const page = await context.newPage();
  page.on('close', () => sessions.delete(sys.name));
  const session = { system: sys.name, context, page };
  sessions.set(sys.name, session);
  return session;
}

/**
 * The plain transaction code of an OK-code command ("/nSE38" or "SE38" → "SE38"), or undefined for
 * anything that cannot be started through the ~transaction URL parameter (/o, /i, /nex, /nend, …).
 */
export function transactionOf(command: string): string | undefined {
  const c = String(command || '').trim();
  const m = /^(?:\/n)?([A-Z0-9_][A-Z0-9_]*|\/[A-Z0-9_]+\/[A-Z0-9_]+)$/i.exec(c);
  if (!m || (c.startsWith('/') && !/^\/n/i.test(c))) return undefined;
  const code = m[1].toUpperCase();
  return code === 'EX' || code === 'END' ? undefined : code;
}

/**
 * Fill the Web GUI logon form if it is shown. Returns true when a logon was submitted.
 * The password only goes into the form field — never into a URL, log or tool result.
 */
export async function logonIfNeeded(page: Page, sys: SystemDef): Promise<boolean> {
  const user = page.locator('input[name="sap-user"]');
  if (!(await user.count())) return false;
  await user.first().fill(sys.user);
  await page.locator('input[name="sap-password"]').first().fill(sys.password);
  const client = page.locator('input[name="sap-client"]');
  if (sys.client && (await client.count()) && (await client.first().isEditable())) {
    await client.first().fill(sys.client);
  }
  await page.locator('input[name="sap-password"]').first().press('Enter');
  await settle(page, 15000);
  return true;
}

/** Wait until the Web GUI round trip is finished (it is AJAX driven, so there is no single load event). */
export async function settle(page: Page, timeout = 8000): Promise<void> {
  try { await page.waitForLoadState('domcontentloaded', { timeout }); } catch (_) { /* keep going */ }
  try { await page.waitForLoadState('networkidle', { timeout }); } catch (_) { /* long polling is fine */ }
  await page.waitForTimeout(400);
}

export async function closeSession(system: string): Promise<boolean> {
  const s = sessions.get(system);
  sessions.delete(system);
  if (!s) return false;
  try { await s.context.close(); } catch (_) { /* already gone */ }
  if (browser && sessions.size === 0) await closeAll();
  return true;
}

export async function closeAll(): Promise<void> {
  sessions.clear();
  const b = browser;
  browser = undefined;
  browserVisible = undefined;
  if (b) { try { await b.close(); } catch (_) { /* already gone */ } }
}

process.once('exit', () => { if (browser) void browser.close(); });
