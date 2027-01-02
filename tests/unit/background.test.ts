import { beforeEach, describe, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import background from '../../entrypoints/background';
import { importEntries, putEntry, queryByHost, resetDbForTests } from '../../lib/db';
import type { Message, MessageResponse } from '../../lib/types';

const HOST = 'example.com';
const KEY = `o=https://${HOST}|p=/|n=note`;
const DAY = 86_400_000;

type Listener = (...args: never[]) => unknown;
type Handler = (
  message: Message,
  sender: { url: string; tab?: { incognito: boolean } },
) => Promise<MessageResponse>;

/** Runs the service worker once and returns the listeners it registered. */
function start(alarm?: object) {
  const listeners: Record<string, Listener> = {};
  const capture = (name: string) => ({
    addListener: (fn: Listener) => void (listeners[name] = fn),
    removeListener: () => {},
  });
  const createAlarm = vi.fn(async () => undefined);
  Object.assign(browser.runtime, {
    onInstalled: capture('installed'),
    onStartup: capture('startup'),
    onMessage: capture('message'),
    getURL: () => 'chrome-extension://self/',
  });
  Object.assign(browser.alarms, {
    onAlarm: capture('alarm'),
    get: async () => alarm,
    create: createAlarm,
  });
  void background.main();
  return { listeners, createAlarm, send: listeners['message'] as unknown as Handler };
}

const put = (value: string, over: { host?: string; fieldKey?: string } = {}) =>
  putEntry({
    host: HOST,
    pathname: '/',
    fieldKey: KEY,
    value,
    type: 'text',
    textHash: value,
    ...over,
  });
const values = async (host = HOST) => (await queryByHost(host)).map((e) => e.value).sort();

beforeEach(async () => {
  await resetDbForTests();
  await new Promise((resolve) => {
    indexedDB.deleteDatabase('typio-ng').onsuccess = resolve;
  });
});

describe('retention', () => {
  it.each(['startup', 'alarm'])('deletes only expired drafts on %s', async (event) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(now - 31 * DAY);
    await put('expired');
    clock.mockReturnValue(now - 29 * DAY);
    await put('recent');
    clock.mockRestore();

    const { listeners } = start({ name: 'cleanup' });
    (listeners[event] as (a: object) => void)({ name: 'cleanup' });
    await vi.waitFor(async () => expect(await values()).toEqual(['recent']));
  });

  it('starts the daily timer once and does not restart a running one', async () => {
    for (const [alarm, created] of [
      [undefined, 1],
      [{ name: 'cleanup' }, 0],
    ] as const) {
      const { listeners, createAlarm } = start(alarm);
      (listeners['startup'] as () => void)();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(createAlarm).toHaveBeenCalledTimes(created);
      if (created) expect(createAlarm).toHaveBeenCalledWith('cleanup', { periodInMinutes: 1440 });
    }
  });
});

describe('card numbers from older versions', () => {
  const card = 'my card is 4111 1111 1111 1111';

  it('deletes the stored ones, and nothing else, on update only', async () => {
    await put(card);
    await put('1234567812345670');
    const installed = start().listeners['installed'] as (details: object) => void;
    installed({ reason: 'browser_update' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await values()).toHaveLength(2);
    installed({ reason: 'update' });
    await vi.waitFor(async () => expect(await values()).toEqual(['1234567812345670']));
  });

  it.each([true, false])('import counts what it will store (dry run: %s)', async (dryRun) => {
    const { send } = start();
    const closed = KEY + 'closed';
    await send({ type: 'CLOSE_FIELD', host: HOST, fieldKey: closed }, { url: `https://${HOST}/` });
    const entry = { host: HOST, pathname: '/', fieldKey: KEY, type: 'text' };
    const entries = [
      { ...entry, value: card, textHash: '1' },
      { ...entry, value: 'kept', textHash: '2' },
      { ...entry, value: 'refused', textHash: '3', fieldKey: closed },
    ];
    const reply = await send(
      { type: 'IMPORT_DATA', bundle: { schemaVersion: 1, entries }, dryRun },
      { url: 'chrome-extension://self/options.html' },
    );
    expect(reply).toMatchObject({
      data: { summary: { entries: { willInsert: 1, invalid: 2 } } },
    });
    expect(await values()).toEqual(dryRun ? [] : ['kept']);
  });
});

describe('CLOSE_FIELD', () => {
  const page = { url: `https://${HOST}/` };
  const close: Message = { type: 'CLOSE_FIELD', host: HOST, fieldKey: KEY };
  const save = (value: string): Message => ({
    type: 'SAVE_ENTRY',
    payload: {
      host: HOST,
      origin: `https://${HOST}`,
      pathname: '/',
      fieldKey: KEY,
      value,
      type: 'text',
    },
  });

  it('deletes the drafts of that field only and saves no more of them', async () => {
    const { send } = start();
    await put('4111 11');
    await put('other field', { fieldKey: `o=https://${HOST}|p=/|n=other` });
    await send(close, page);
    // Twice: the first refused save must not reopen the field.
    await send(save('4111 1111'), page);
    await send(save('4111 1111 1'), page);
    await importEntries([
      { host: HOST, pathname: '/', fieldKey: KEY, value: 'old', type: 'text', textHash: 'old' },
    ]);
    expect(await values()).toEqual(['other field']);
  });

  it('stays closed after the daily cleanup', async () => {
    const { send, listeners } = start();
    await send(close, page);
    await put('marker', { fieldKey: KEY + 'x' });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 29 * DAY);
    (listeners['alarm'] as (a: object) => void)({ name: 'cleanup' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    clock.mockRestore();
    await send(save('typed later'), page);
    expect(await values()).toEqual(['marker']);
  });

  it('a card number sent for saving is refused', async () => {
    const { send } = start();
    await send(save('my card is 4111 1111 1111 1111'), page);
    expect(await values()).toEqual([]);
  });

  it('leaves nothing behind when saves are still running', async () => {
    const { send } = start();
    await Promise.all([
      send(save('4111 11'), page),
      send(close, page),
      send(save('4111 12'), page),
    ]);
    expect(await values()).toEqual([]);
  });

  it.each([
    ['another site', { url: 'https://evil.example/' }],
    ['the same host over http', { url: `http://${HOST}/` }],
    ['a private window', { ...page, tab: { incognito: true } }],
  ])('is ignored from %s', async (_name, sender) => {
    const { send } = start();
    await put('draft');
    await send(close, sender);
    expect(await values()).toEqual(['draft']);
  });
});
