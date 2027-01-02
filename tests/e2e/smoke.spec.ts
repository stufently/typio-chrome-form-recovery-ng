// End-to-end smoke test for the Chrome MV3 build.
// Runs in Playwright's bundled Chromium with the unpacked extension loaded.
//
// Prerequisites (CI workflow handles this automatically):
//   npm run build:chrome   → writes .output/chrome-mv3/
//
// Local manual run:
//   make build-chrome && npx playwright install --with-deps chromium
//   npx playwright test
//
// IMPORTANT: the fixture is served over HTTP, not file://. On file:// pages
// `location.host` is empty, the service worker rejects empty-host saves, and the
// whole autosave path silently no-ops — which would make this test green while
// the product is broken (exactly the regression that got the extension pulled
// from the Chrome Web Store). Serving over HTTP exercises the real path.

import { test, expect, chromium, type BrowserContext } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_PATH = path.resolve(__dirname, '../../.output/chrome-mv3');
const FIXTURE_HTML = fs.readFileSync(path.join(__dirname, 'fixture/index.html'), 'utf8');

const extensionBuilt = fs.existsSync(EXTENSION_PATH);

test.describe('Typio NG smoke', () => {
  test.skip(
    !extensionBuilt,
    'No Chrome build at .output/chrome-mv3/. Run `make build-chrome` first.',
  );

  let context: BrowserContext;
  let server: http.Server;
  let origin: string;
  let host: string;

  test.beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(FIXTURE_HTML);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    host = `127.0.0.1:${port}`;
    origin = `http://${host}`;

    context = await chromium.launchPersistentContext('', {
      headless: true,
      channel: 'chromium',
      args: [`--disable-extensions-except=${EXTENSION_PATH}`, `--load-extension=${EXTENSION_PATH}`],
    });
  });

  test.afterAll(async () => {
    await context.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function extensionId(): string {
    const sw = context.serviceWorkers()[0];
    if (!sw) throw new Error('extension service worker not found');
    return sw.url().split('/')[2]!;
  }

  interface StoredEntry {
    id?: number;
    fieldKey: string;
    value: string;
  }

  /** Every value stored for the test host, asked from the background directly. */
  async function storedValues(): Promise<string> {
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId()}/popup.html`);
    const values = await popup.evaluate(async (h) => {
      const r = (await chrome.runtime.sendMessage({
        type: 'QUERY_ENTRIES',
        host: h,
        limit: 100,
      })) as { data: { entries: StoredEntry[] } };
      return r.data.entries.map((e) => e.value);
    }, host);
    await popup.close();
    return values.join('\n');
  }

  // Reopen the popup (it queries entries once on connect) until the expected
  // draft surfaces, so we don't depend on content-script attach / debounce
  // timing. Returns the matching stored entry for restore assertions.
  async function expectDraftInPopup(draft: string): Promise<StoredEntry> {
    const popup = await context.newPage();
    let entry: StoredEntry | undefined;
    await expect(async () => {
      await popup.goto(
        `chrome-extension://${extensionId()}/popup.html?host=${encodeURIComponent(host)}`,
      );
      await expect(popup.locator('typio-popup li').first()).toContainText(draft, {
        timeout: 2_000,
      });
      const entries = (await popup.evaluate(async (h) => {
        const r = (await chrome.runtime.sendMessage({
          type: 'QUERY_ENTRIES',
          host: h,
          limit: 100,
        })) as { ok: boolean; data?: { entries?: StoredEntry[] } };
        return r.ok ? (r.data?.entries ?? []) : [];
      }, host)) as StoredEntry[];
      entry = entries.find((e) => e.value === draft);
      expect(entry, 'stored entry for draft').toBeTruthy();
    }).toPass({ timeout: 15_000 });
    await popup.close();
    return entry!;
  }

  test('keeps text typed right before the page goes away', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    await page.waitForTimeout(1_000);

    const draft = 'typed and reloaded at once';
    await page.fill('#message', draft);
    // No blur and no pause: the debounced save is still pending here.
    await page.reload();

    await expectDraftInPopup(draft);
    await page.close();
  });

  test('import without settings keeps the blocklist', async () => {
    const options = await context.newPage();
    await options.goto(`chrome-extension://${extensionId()}/options.html`);
    const blocklist = await options.evaluate(async () => {
      const send = (message: unknown) => chrome.runtime.sendMessage(message);
      await send({ type: 'UPDATE_SETTINGS', settings: { blocklistHostnames: ['bank.example'] } });
      const imported = (await send({
        type: 'IMPORT_DATA',
        bundle: { schemaVersion: 1, exportedAt: 1, appVersion: 'x', entries: [] },
        dryRun: false,
      })) as { data: { summary: { ok: boolean } } };
      if (!imported.data.summary.ok) throw new Error('the import was refused');
      const reply = (await send({ type: 'GET_SETTINGS' })) as {
        data: { blocklistHostnames: string[] };
      };
      return reply.data.blocklistHostnames;
    });
    expect(blocklist).toEqual(['bank.example']);
    await options.close();
  });

  test('autosaves textarea and recovers it after reload', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    // Content script attaches its listeners at document_idle — a real user types
    // after the page settles, so give the script a beat before typing.
    await page.waitForTimeout(1_000);

    const draft = 'this is a draft that survives a reload';
    await page.fill('#message', draft);
    // Blur flushes the debounce immediately (onBlur → debounce.flush).
    await page.locator('#message').blur();
    await page.waitForTimeout(300);

    await page.reload();
    await expect(page.locator('#message')).toHaveValue('');

    const entry = await expectDraftInPopup(draft);

    // Actually restore into the page. The popup's own restore button targets the
    // active tab (which, in this harness, is the popup), so we drive the same
    // RESTORE_ENTRY message the content script handles — exercising
    // restoreByFieldKey + applyValue — by broadcasting from the service worker.
    const sw = context.serviceWorkers()[0]!;
    const restored = await sw.evaluate(
      async (e: { id?: number; fieldKey: string; value: string }) => {
        const tabs = await chrome.tabs.query({});
        let ok = false;
        for (const tab of tabs) {
          if (tab.id === undefined) continue;
          try {
            const r = (await chrome.tabs.sendMessage(tab.id, {
              type: 'RESTORE_ENTRY',
              payload: { entryId: e.id, fieldKey: e.fieldKey, value: e.value },
            })) as { ok?: boolean };
            if (r?.ok) ok = true;
          } catch {
            // tab has no content script (extension pages) — ignore
          }
        }
        return ok;
      },
      entry,
    );
    expect(restored, 'a content script accepted RESTORE_ENTRY').toBe(true);
    await expect(page.locator('#message')).toHaveValue(draft);
    await page.close();
  });

  // The path is part of the field key, so a closed field stays in its own test.
  test('a field that held a card number is emptied and never saved again', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/closed-by-value`);
    await page.waitForTimeout(1_000);
    const field = page.locator('#message');

    await field.pressSequentially('4111 1112');
    await expect.poll(storedValues).toContain('4111 1112');
    // Changes the field key, as a form that recognises the card does.
    await field.evaluate((el) => el.setAttribute('placeholder', 'Visa'));
    await field.press('Backspace');
    await field.pressSequentially('1 1111 1111');
    await expect.poll(storedValues).not.toContain('4111');

    // Another new key, one the background has never been told about.
    await field.evaluate((el) => el.setAttribute('placeholder', 'Your comment'));
    for (const reload of [false, true]) {
      if (reload) {
        await page.reload();
        await page.waitForTimeout(1_000);
      }
      await field.fill('typed after the card');
      await field.blur();
      await page.waitForTimeout(500);
      expect(await storedValues()).not.toContain('typed after the card');
    }
    await page.close();
  });

  test('a card number inside other text takes its first digits along', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/card-in-text`);
    await page.waitForTimeout(1_000);
    const field = page.locator('#message');
    const other = page.locator('#name');

    // An ordinary number that passes the card checksum does not close its field.
    await other.fill('1234567812345670');
    await other.fill('order 1234567812345670');
    await field.pressSequentially('Charge my card 4111 11 1111 1111');
    await expect.poll(storedValues).toContain('Charge my card 4111 11 1111 1111');
    expect(await storedValues()).toContain('order 1234567812345670');
    // The two missing digits go into the middle.
    for (let i = 0; i < ' 1111 1111'.length; i++) await field.press('ArrowLeft');
    await field.pressSequentially('11');
    await expect.poll(storedValues).not.toContain('4111');
    await field.press('End');
    await field.pressSequentially(', thanks');
    await field.blur();
    await page.waitForTimeout(500);

    expect(await storedValues()).not.toContain('Charge my card');
    expect(await storedValues()).toContain('order 1234567812345670');
    await page.close();
  });

  test('a field the page turns into a card field loses its drafts', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/closed-by-attribute`);
    await page.waitForTimeout(1_000);
    const field = page.locator('#message');

    await field.pressSequentially('5555 55');
    await expect.poll(storedValues).toContain('5555 55');
    await field.evaluate((el) => el.setAttribute('autocomplete', 'cc-number'));
    await field.pressSequentially('5');
    await expect.poll(storedValues).not.toContain('5555');
    await page.close();
  });

  // Each on its own path: a field closed by one case would hide the next.
  for (const [name, before, text, after] of [
    ['a card field', null, '6011 00', ['autocomplete', 'cc-number']],
    ['a code field', null, 'late plain words', ['autocomplete', 'one-time-code']],
    ['a shown password', ['type', 'password'], 'hunter3 words', ['type', 'text']],
    ['a card field no more', ['autocomplete', 'cc-number'], '6011 01', ['autocomplete', 'off']],
  ] as const) {
    test(`what was typed is not saved when the page changes the field: ${name}`, async () => {
      const page = await context.newPage();
      await page.goto(`${origin}/changed/${text.replace(/\W/g, '')}`);
      await page.waitForTimeout(1_000);
      const field = page.locator('#name');
      const set = ([attr, value]: readonly [string, string]) =>
        field.evaluate((el, a) => el.setAttribute(a[0]!, a[1]!), [attr, value]);

      if (before) await set(before);
      await field.fill(text);
      await set(after);
      await page.waitForTimeout(1_200);
      expect(await storedValues()).not.toContain(text);
      await page.close();
    });
  }

  for (const [name, text, attribute] of [
    ['the number is completed', '4111 1111 1111 1111', 'off'],
    ['the page marks the field', 'x1', 'cc-number'],
  ] as const) {
    test(`drafts of an earlier visit go when ${name}`, async () => {
      const page = await context.newPage();
      await page.goto(`${origin}/earlier-visit/${attribute}`);
      await page.waitForTimeout(1_000);
      const field = page.locator('#message');

      await field.fill('earlier 4111 11');
      await expect.poll(storedValues).toContain('earlier 4111 11');
      await page.reload();
      await page.waitForTimeout(1_000);
      await field.fill(text);
      if (attribute === 'cc-number') {
        await field.evaluate((el) => el.setAttribute('autocomplete', 'cc-number'));
      }
      await expect.poll(storedValues).not.toContain('earlier 4111 11');
      await page.close();
    });
  }

  test('a longer number that starts like a card keeps the field open', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/long-number`);
    await page.waitForTimeout(1_000);
    const field = page.locator('#message');

    await field.fill('an earlier parcel');
    await field.blur();
    await expect.poll(storedValues).toContain('an earlier parcel');
    await field.fill('');
    await field.pressSequentially('60111111111111170000');
    await expect.poll(storedValues).toContain('60111111111111170000');
    expect(await storedValues()).toContain('an earlier parcel');
    await page.close();
  });

  test('deleting from a complete card number at once does not save the rest', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/card-then-backspace`);
    await page.waitForTimeout(1_000);
    const field = page.locator('#message');

    await field.fill('3782 822463 10005');
    await field.press('Backspace');
    await page.waitForTimeout(1_200);
    expect(await storedValues()).not.toContain('3782');
    await page.close();
  });

  test('a card number closes the field on its own route only', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/route-a`);
    await page.waitForTimeout(1_000);
    const field = page.locator('#message');
    const go = (path: string) => page.evaluate((p) => history.pushState(null, '', p), path);

    await field.fill('written on route a');
    await expect.poll(storedValues).toContain('written on route a');
    // Still pending when the route changes.
    await field.fill('the end of route a');
    await go('/route-b');
    await field.fill('5105 1051 0510 5100');
    await page.waitForTimeout(1_200);
    await go('/route-c');
    await field.fill('written on route c');
    await expect.poll(storedValues).toContain('written on route c');
    const text = await storedValues();
    expect(text).toContain('written on route a');
    expect(text).toContain('the end of route a');
    expect(text).not.toContain('5105');
    await page.close();
  });

  test('a card field on the next route leaves the drafts of this one', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/route-d`);
    await page.waitForTimeout(1_000);
    const field = page.locator('#message');

    await field.fill('written on route d');
    await expect.poll(storedValues).toContain('written on route d');
    await field.fill('more on route d');
    await field.evaluate((el) => {
      history.pushState(null, '', '/route-e');
      el.setAttribute('autocomplete', 'cc-number');
    });
    await page.waitForTimeout(1_200);
    expect(await storedValues()).toContain('written on route d');
    await page.close();
  });

  test('refuses to save password and credit-card fields', async () => {
    const page = await context.newPage();
    await page.goto(`${origin}/`);
    await page.waitForTimeout(1_000);

    await page.fill('#message', 'an ordinary draft');
    await page.locator('#message').blur();
    await page.fill('#password', 'hunter2-should-never-save');
    await page.fill('#card', '4111 1111 1111 1111');
    await page.locator('#card').blur();
    await page.waitForTimeout(800);

    // The popup's own text is in a shadow root and reads as empty from outside.
    const text = await storedValues();
    expect(text).toContain('an ordinary draft');
    expect(text).not.toContain('hunter2');
    expect(text).not.toContain('4111');
    await page.close();
  });
});
