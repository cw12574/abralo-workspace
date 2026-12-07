import { afterEach, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createRelay } from '../packages/relay/src/server.js';
import {
  b64,
  decodeInvite,
  encodeInvite,
  newDevice,
  open,
  seal,
  sha256,
  signRequest,
  verifyRequest,
  type DeviceKey,
} from '../packages/relay/src/protocol.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function relay(options = {}) {
  const r = createRelay({ database: ':memory:', ...options });
  const url = await r.listen();
  cleanups.push(() => r.close());
  const call = async (device: DeviceKey, method: string, path: string, body?: unknown) => {
    const text = body === undefined ? '' : JSON.stringify(body);
    const res = await fetch(url + path, {
      method,
      headers: { 'content-type': 'application/json', ...signRequest(device, method, path, text) },
      body: text || undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  return { url, call, r };
}

const space = () => b64(randomBytes(16));

it('signs requests so only the stated device can make them, recently', () => {
  const d = newDevice();
  const headers = signRequest(d, 'POST', '/v1/spaces', '{"a":1}');
  expect(verifyRequest(headers, 'POST', '/v1/spaces', '{"a":1}')).toBe(d.id);
  expect(verifyRequest(headers, 'POST', '/v1/spaces', '{"a":2}')).toBeNull();
  expect(verifyRequest(headers, 'POST', '/v1/other', '{"a":1}')).toBeNull();
  expect(verifyRequest(headers, 'POST', '/v1/spaces', '{"a":1}', Date.now() + 10 * 60000)).toBeNull();
  expect(verifyRequest({ ...headers, 'abralo-device': newDevice().id }, 'POST', '/v1/spaces', '{"a":1}')).toBeNull();
});

it('encrypts events so members can read them and detect tampering or forgery', () => {
  const key = randomBytes(32),
    s = space(),
    alice = newDevice(),
    mallory = newDevice();
  const sealed = seal(s, key, alice, 'event-0001', { type: 'message', text: 'hello' });
  expect(sealed.ct).not.toContain('hello');
  expect(open(s, key, sealed)).toEqual({ type: 'message', text: 'hello' });
  // Changing the ciphertext, the claimed author or the space breaks it.
  const flipped = { ...sealed, ct: sealed.ct.slice(0, -2) + (sealed.ct.endsWith('A') ? 'BB' : 'AA') };
  expect(() => open(s, key, flipped)).toThrow();
  expect(() => open(s, key, { ...sealed, device: mallory.id })).toThrow();
  expect(() => open(space(), key, sealed)).toThrow();
  // Someone without the space key cannot write a readable event.
  expect(() => open(s, key, seal(s, randomBytes(32), mallory, 'event-0002', { x: 1 }))).toThrow();
});

it('round-trips invites from a full link and rejects broken ones', () => {
  const invite = { v: 1, r: 'https://relay.example', s: space(), t: space(), k: b64(randomBytes(32)), n: 'Chris' };
  const code = encodeInvite(invite);
  expect(decodeInvite(`https://abralo.com/join#${code}`)).toEqual(invite);
  expect(decodeInvite(`http://127.0.0.1:4317/#join=${code}`)).toEqual(invite);
  expect(() => decodeInvite(code.slice(0, 20))).toThrow(/incomplete/);
});

it('lets a member invite exactly one friend, once, and keeps outsiders out', async () => {
  const { call } = await relay();
  const chris = newDevice(),
    sam = newDevice(),
    eve = newDevice(),
    s = space(),
    token = space();
  expect((await call(chris, 'POST', '/v1/spaces', { space: s })).status).toBe(201);
  expect((await call(sam, 'POST', `/v1/spaces/${s}/events`, { id: 'event-0001', ct: 'x', sig: 'y' })).status).toBe(403);
  expect(
    (await call(chris, 'POST', `/v1/spaces/${s}/invites`, { hash: sha256(token), expiresAt: Date.now() + 60000 })).status,
  ).toBe(201);
  expect((await call(sam, 'POST', `/v1/spaces/${s}/join`, { token: 'wrong-token-value' })).status).toBe(410);
  expect((await call(sam, 'POST', `/v1/spaces/${s}/join`, { token })).status).toBe(200);
  // Single use: the same link does not let a third person in.
  expect((await call(eve, 'POST', `/v1/spaces/${s}/join`, { token })).status).toBe(410);
  expect((await call(eve, 'GET', `/v1/spaces/${s}/events?after=0`)).status).toBe(403);
});

it('numbers events in order, is safe to retry, and serves catch-up after a given number', async () => {
  const { call } = await relay();
  const chris = newDevice(),
    s = space(),
    key = randomBytes(32);
  await call(chris, 'POST', '/v1/spaces', { space: s });
  const seqs = [];
  for (let i = 1; i <= 3; i++)
    seqs.push((await call(chris, 'POST', `/v1/spaces/${s}/events`, seal(s, key, chris, `event-000${i}`, { i }))).body.seq);
  expect(seqs).toEqual([seqs[0], seqs[0] + 1, seqs[0] + 2]);
  // Retrying an event returns its original number and stores nothing new.
  const retry = await call(chris, 'POST', `/v1/spaces/${s}/events`, seal(s, key, chris, 'event-0002', { i: 2 }));
  expect(retry.body.seq).toBe(seqs[1]);
  const after = await call(chris, 'GET', `/v1/spaces/${s}/events?after=${seqs[0]}`);
  expect(after.body.events.map((e: any) => open(s, key, e).i)).toEqual([2, 3]);
});

it('streams stored events live, passes signals without storing them, and reports presence', async () => {
  const { url, call } = await relay();
  const chris = newDevice(),
    sam = newDevice(),
    s = space(),
    token = space(),
    key = randomBytes(32);
  await call(chris, 'POST', '/v1/spaces', { space: s });
  await call(chris, 'POST', `/v1/spaces/${s}/invites`, { hash: sha256(token), expiresAt: Date.now() + 60000 });
  await call(sam, 'POST', `/v1/spaces/${s}/join`, { token });
  const path = `/v1/spaces/${s}/stream?after=0`;
  const controller = new AbortController();
  const res = await fetch(url + path, { headers: signRequest(sam, 'GET', path), signal: controller.signal });
  const reader = res.body!.getReader();
  let text = '';
  const until = async (needle: string) => {
    while (!text.includes(needle)) text += new TextDecoder().decode((await reader.read()).value);
  };
  await until('event: ready');
  expect(text).toContain('event: presence');
  await call(chris, 'POST', `/v1/spaces/${s}/events`, seal(s, key, chris, 'event-0001', { hello: 'sam' }));
  await call(chris, 'POST', `/v1/spaces/${s}/signals`, seal(s, key, chris, 'signal-0001', { typing: true }));
  await until('event: signal');
  expect(text).toContain('event: event');
  controller.abort();
  // The signal was not stored.
  const stored = await call(chris, 'GET', `/v1/spaces/${s}/events?after=0`);
  expect(stored.body.events.map((e: any) => open(s, key, e))).toEqual([{ hello: 'sam' }]);
});

it('drops old events and caps each space', async () => {
  const { call, r } = await relay({ maxEventsPerSpace: 2 });
  const chris = newDevice(),
    s = space(),
    key = randomBytes(32);
  await call(chris, 'POST', '/v1/spaces', { space: s });
  for (let i = 1; i <= 4; i++) await call(chris, 'POST', `/v1/spaces/${s}/events`, seal(s, key, chris, `event-000${i}`, { i }));
  r.prune();
  const left = await call(chris, 'GET', `/v1/spaces/${s}/events?after=0`);
  expect(left.body.events.map((e: any) => open(s, key, e).i)).toEqual([3, 4]);
});

it('removes a space when its last member leaves', async () => {
  const { call } = await relay();
  const chris = newDevice(),
    s = space();
  await call(chris, 'POST', '/v1/spaces', { space: s });
  expect((await call(chris, 'DELETE', `/v1/spaces/${s}/members/me`)).status).toBe(200);
  expect((await call(chris, 'GET', `/v1/spaces/${s}/events?after=0`)).status).toBe(404);
});
