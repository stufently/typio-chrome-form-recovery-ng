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
    }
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
