import type { Page } from 'playwright-core';
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import type { SystemDef } from '../lib/systems.js';
import {
  VIEWPORT, webGuiUrl, openSession, currentSession, logonIfNeeded, settle, closeSession, transactionOf,
} from '../lib/webgui.js';
import { ADTClient } from 'abap-adt-api';

const KEY_ALIASES: Record<string, string> = {
  ENTER: 'Enter', TAB: 'Tab', ESC: 'Escape', ESCAPE: 'Escape', BACK: 'F3', EXECUTE: 'F8',
  SAVE: 'Control+S', CANCEL: 'F12', EXIT: 'Shift+F3', PAGEDOWN: 'PageDown', PAGEUP: 'PageUp',
};

const MAX_TEXT = 20000;

/**
 * Classic SAP GUI screens through the Web GUI in a real Chrome window.
 * For things ADT cannot show or do: looking at an ALV/report output, walking a transaction the
 * user wants to demonstrate, or a manual step the user guides. Every action returns a screenshot.
 */
export class GuiHandlers extends BaseHandler {
  constructor(adtclient: ADTClient, private readonly getSystem: () => SystemDef | undefined) {
    super(adtclient);
  }

  getTools(): ToolDefinition[] {
    const shot = 'Returns a screenshot of the Web GUI window afterwards.';
    return [
      {
        name: 'gui_open',
        annotations: { readOnlyHint: true, title: 'Web GUI open' },
        description:
          'Open the active SAP system in SAP Web GUI inside a Chrome window on the user\'s machine and log on ' +
          'with the configured user. Use when something must be SEEN or done in classic SAP GUI: an ALV/report ' +
          'output, a selection screen, a transaction the user wants to walk through, or a manual step. ' +
          'Reuses the window if it is already open (then optionally starts the given transaction). ' +
          'The user can watch and click in the same window; take gui_screenshot after they act. ' +
          'There is ONE window per SAP system, shared by every caller of this MCP server — never drive it from ' +
          'parallel agents (one agent typed into another one\'s editor that way). ' + shot,
        inputSchema: {
          type: 'object',
          properties: {
            transaction: { type: 'string', description: 'Optional transaction code to start, e.g. SE16N, PFCG, SM37' },
            visible: { type: 'boolean', description: 'Show the window (default true). false = headless, nothing on screen.' },
          },
        },
      },
      {
        name: 'gui_transaction',
        annotations: { title: 'Web GUI transaction' },
        description:
          'Start a transaction in the open Web GUI window via the command field (/n<tcode>). ' +
          'Pass a full command such as "/oSE38" to open a new session instead. ' + shot,
        inputSchema: {
          type: 'object',
          properties: {
            transaction: { type: 'string', description: 'Transaction code (e.g. SE16N) or full command (e.g. /nSE38, /oSM37)' },
          },
          required: ['transaction'],
        },
      },
      {
        name: 'gui_screenshot',
        annotations: { readOnlyHint: true, title: 'Web GUI screenshot' },
        description:
          'Screenshot of the current Web GUI window (what the user sees). Use after the user did something ' +
          'manually, or to look at an ALV. Coordinates in the image equal click coordinates for gui_click.',
        inputSchema: {
          type: 'object',
          properties: {
            fullPage: { type: 'boolean', description: 'Capture the whole scrollable page (default false)' },
          },
        },
      },
      {
        name: 'gui_text',
        annotations: { readOnlyHint: true, title: 'Web GUI text' },
        description:
          'Visible text of the current Web GUI screen (title, messages, field labels, ALV cell values). ' +
          'Cheaper than a screenshot for reading list/ALV contents. Truncated to 20000 characters.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'gui_click',
        annotations: { title: 'Web GUI click' },
        description:
          'Click in the Web GUI window — either on an element by its visible text/tooltip (button, tab, menu ' +
          'entry, ALV cell, F4 value) or at x/y pixel coordinates read from the last screenshot. ' + shot,
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'Visible text or tooltip of the element to click' },
            exact: { type: 'boolean', description: 'Require exact text match (default false)' },
            x: { type: 'number', description: 'X coordinate in screenshot pixels' },
            y: { type: 'number', description: 'Y coordinate in screenshot pixels' },
            double: { type: 'boolean', description: 'Double click (e.g. to open an ALV line). Default false' },
          },
        },
      },
      {
        name: 'gui_type',
        annotations: { title: 'Web GUI type' },
        description:
          'Type into a Web GUI input field. Target the field by its label text, by x/y from the screenshot, ' +
          'or omit both to type into the focused field. Existing content is replaced. ' +
          'Set enter=true to press Enter afterwards. ' + shot,
        inputSchema: {
          type: 'object',
          properties: {
            value: { type: 'string', description: 'Text to enter' },
            label: { type: 'string', description: 'Label of the input field (as shown on screen)' },
            x: { type: 'number', description: 'X coordinate of the field in screenshot pixels' },
            y: { type: 'number', description: 'Y coordinate of the field in screenshot pixels' },
            enter: { type: 'boolean', description: 'Press Enter after typing (default false)' },
          },
          required: ['value'],
        },
      },
      {
        name: 'gui_key',
        annotations: { title: 'Web GUI key' },
        description:
          'Press a key or shortcut in the Web GUI window: Enter, F8 (execute), F3 (back), F4 (value help), ' +
          'Shift+F3, Control+S, Tab, PageDown ... Aliases: ENTER, EXECUTE, BACK, SAVE, CANCEL, EXIT. ' + shot,
        inputSchema: {
          type: 'object',
          properties: {
            key: { type: 'string', description: 'Key or combination, e.g. F8, Enter, Shift+F3' },
          },
          required: ['key'],
        },
      },
      {
        name: 'gui_close',
        annotations: { readOnlyHint: true, title: 'Web GUI close' },
        description: 'Log off and close the Web GUI window of the active system.',
        inputSchema: { type: 'object', properties: {} },
      },
    ];
  }

  async handle(toolName: string, args: any): Promise<any> {
    const sys = this.getSystem();
    if (!sys) this.fail('No SAP system is connected. Call sap_connect first.');
    switch (toolName) {
      case 'gui_open': return this.handleOpen(sys!, args);
      case 'gui_transaction': return this.handleTransaction(sys!, args);
      case 'gui_screenshot': return this.screenshot(this.page(sys!), 'screenshot', !!args.fullPage);
      case 'gui_text': return this.handleText(sys!);
      case 'gui_click': return this.handleClick(sys!, args);
      case 'gui_type': return this.handleType(sys!, args);
      case 'gui_key': return this.handleKey(sys!, args);
      case 'gui_close': return this.handleClose(sys!);
      default: this.fail(`Unknown tool: ${toolName}`);
    }
  }

  private page(sys: SystemDef): Page {
    const s = currentSession(sys.name);
    if (!s) this.fail(`No Web GUI window is open for "${sys.name}". Call gui_open first.`);
    return s!.page;
  }

  private async handleOpen(sys: SystemDef, args: any) {
    const visible = args.visible !== false;
    const already = currentSession(sys.name);
    const { page } = await openSession(sys, visible);
    const tcode = args.transaction ? String(args.transaction).trim() : '';

    if (already && page === already.page && page.url().includes('/its/webgui')) {
      if (tcode) await this.startTransaction(page, tcode, sys);
      return this.screenshot(page, tcode ? `transaction ${tcode}` : 'window reused');
    }

    await page.goto(webGuiUrl(sys, tcode || undefined), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await settle(page, 15000);
    const loggedOn = await logonIfNeeded(page, sys);
    return this.screenshot(page, `opened ${sys.name}${loggedOn ? ' (logged on as ' + sys.user + ')' : ''}` +
      (tcode ? `, transaction ${tcode}` : ''));
  }

  private async startTransaction(page: Page, tcode: string, sys: SystemDef) {
    const command = tcode.startsWith('/') ? tcode : `/n${tcode}`;
    const field = page.locator('#ToolbarOkCode, input[title*="Komut" i], input[title*="command" i]').first();
    if ((await field.count()) && (await field.isVisible())) {
      await field.click();
      await field.fill(command);
      await field.press('Enter');
      await settle(page);
      return;
    }
    // The Fiori-themed Web GUI keeps the command field in the page but hidden; clicking it waited 30 s
    // and failed. Start the transaction through the URL instead, after ending the current session so no
    // ITS session is left behind (the same as gui_close + gui_open, which was the manual workaround).
    const plain = transactionOf(command);
    if (plain) {
      try {
        await page.goto(`${webGuiUrl(sys)}&~OkCode=/NEX`, { waitUntil: 'domcontentloaded', timeout: 15000 });
      } catch (_) { /* the session may already be gone */ }
      await page.goto(webGuiUrl(sys, plain), { waitUntil: 'domcontentloaded', timeout: 60000 });
      await settle(page, 15000);
      await logonIfNeeded(page, sys);
      return;
    }
    // Other commands (/o…, /i…): the keyboard shortcut for the command field.
    await page.keyboard.press('Control+/');
    await page.keyboard.type(command);
    await page.keyboard.press('Enter');
    await settle(page);
  }

  private async handleTransaction(sys: SystemDef, args: any) {
    const page = this.page(sys);
    await this.startTransaction(page, String(args.transaction).trim(), sys);
    return this.screenshot(page, `transaction ${args.transaction}`);
  }

  private async handleText(sys: SystemDef) {
    const page = this.page(sys);
    // Screen-reader-only helper texts (class lsControl--pseudoHidden etc.) would otherwise flood the output.
    let text = await page.evaluate(() => {
      const hidden = [...document.querySelectorAll<HTMLElement>(
        '[class*="pseudoHidden"], [class*="item-hidden"], [aria-hidden="true"]')];
      const saved = hidden.map(e => e.style.display);
      hidden.forEach(e => { e.style.display = 'none'; });
      try { return document.body?.innerText || ''; }
      finally { hidden.forEach((e, i) => { e.style.display = saved[i]; }); }
    });
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    const truncated = text.length > MAX_TEXT;
    return this.success({
      title: await page.title(),
      text: truncated ? text.slice(0, MAX_TEXT) : text,
      ...(truncated ? { truncated: true, totalLength: text.length } : {}),
    });
  }

  private async handleClick(sys: SystemDef, args: any) {
    const page = this.page(sys);
    const opts = { clickCount: args.double ? 2 : 1 };
    if (typeof args.x === 'number' && typeof args.y === 'number') {
      await page.mouse.click(args.x, args.y, opts);
    } else if (args.text) {
      const exact = args.exact === true;
      const candidates = [
        page.getByRole('button', { name: args.text, exact }),
        page.getByRole('tab', { name: args.text, exact }),
        page.getByRole('menuitem', { name: args.text, exact }),
        page.getByTitle(args.text, { exact }),
        page.getByText(args.text, { exact }),
      ];
      let clicked = false;
      for (const c of candidates) {
        const first = c.first();
        if ((await c.count()) && (await first.isVisible())) {
          await first.click(opts);
          clicked = true;
          break;
        }
      }
      if (!clicked) return this.screenshot(page, `NOT FOUND: no visible element with text "${args.text}" — use x/y from this screenshot`);
    } else {
      this.fail('gui_click: pass either text or x and y');
    }
    await settle(page);
    return this.screenshot(page, `clicked ${args.text ? '"' + args.text + '"' : `${args.x},${args.y}`}`);
  }

  private async handleType(sys: SystemDef, args: any) {
    const page = this.page(sys);
    const value = String(args.value);
    if (args.label) {
      // Only input-like roles: a plain getByLabel also matches the page container whose aria-label
      // contains the word (e.g. "Tablo" in "Genel tablo görüntüsü").
      let field;
      for (const exact of [true, false]) {
        for (const role of ['textbox', 'combobox', 'spinbutton'] as const) {
          const c = page.getByRole(role, { name: args.label, exact });
          if ((await c.count()) && (await c.first().isVisible())) { field = c.first(); break; }
        }
        if (field) break;
      }
      if (!field) return this.screenshot(page, `NOT FOUND: no input labelled "${args.label}" — use x/y from this screenshot`);
      await field.click();
      await field.fill(value);
    } else {
      if (typeof args.x === 'number' && typeof args.y === 'number') await page.mouse.click(args.x, args.y);
      await page.keyboard.press('Control+A');
      await page.keyboard.type(value);
    }
    if (args.enter) await page.keyboard.press('Enter');
    await settle(page);
    return this.screenshot(page, `typed into ${args.label ? '"' + args.label + '"' : 'field'}${args.enter ? ' + Enter' : ''}`);
  }

  private async handleKey(sys: SystemDef, args: any) {
    const page = this.page(sys);
    const raw = String(args.key).trim();
    const key = KEY_ALIASES[raw.toUpperCase()] || raw;
    await page.keyboard.press(key);
    await settle(page);
    return this.screenshot(page, `pressed ${key}`);
  }

  private async handleClose(sys: SystemDef) {
    const s = currentSession(sys.name);
    if (s) {
      // End the SAP session cleanly so it does not linger in SM04 until timeout.
      try {
        await s.page.goto(`${webGuiUrl(sys)}&~OkCode=/NEX`, { waitUntil: 'domcontentloaded', timeout: 15000 });
      } catch (_) { /* closing anyway */ }
    }
    const closed = await closeSession(sys.name);
    return this.success({ closed, system: sys.name });
  }

  private async screenshot(page: Page, note: string, fullPage = false) {
    const png = await page.screenshot({ type: 'png', fullPage });
    const title = await page.title().catch(() => '');
    return {
      content: [
        { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
        { type: 'text', text: `${note} | title: ${title} | viewport ${VIEWPORT.width}x${VIEWPORT.height}` },
      ],
    };
  }
}
