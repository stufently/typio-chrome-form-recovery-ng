import { beforeEach, describe, expect, it, vi } from 'vitest';
import browser from 'webextension-polyfill';
import background from '../../entrypoints/background';
import { putEntry, queryByHost, resetDbForTests } from '../../lib/db';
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

describe('FORGET_VALUES', () => {
  const message = (over: object = {}): Message => ({
    type: 'FORGET_VALUES',
    host: HOST,
    fieldKey: KEY,
    values: ['4111 11'],
    ...over,
  });

  it('deletes the named values of that field only', async () => {
    const other = `o=https://${HOST}|p=/|n=other`;
    await put('4111 11');
    await put('dear support');
    await put('4111 11', { fieldKey: other });
    await start().send(message(), { url: `https://${HOST}/` });
    expect((await queryByHost(HOST)).map((e) => [e.fieldKey, e.value]).sort()).toEqual([
      [KEY, 'dear support'],
      [other, '4111 11'],
    ]);
  });

  it('deletes a value whose save has not finished yet', async () => {
    const { send } = start();
    const page = { url: `https://${HOST}/` };
    const payload = {
      host: HOST,
      origin: `https://${HOST}`,
      pathname: '/',
      fieldKey: KEY,
      value: '4111 11',
      type: 'text' as const,
    };
    await Promise.all([
      send({ type: 'SAVE_ENTRY', payload }, page),
      send({ type: 'SAVE_ENTRY', payload: { ...payload, value: 'kept' } }, page),
      send(message(), page),
    ]);
    expect(await values()).toEqual(['kept']);
  });

  it('does not let a page touch the drafts of another site', async () => {
    await put('4111 11');
    await start().send(message(), { url: 'https://evil.example/' });
    await start().send(message(), { url: `http://${HOST}/` });
    expect(await values()).toEqual(['4111 11']);
  });
});
