import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { createRelay } from '../packages/relay/src/server.js';
import { b64, newDevice, seal, signRequest } from '../packages/relay/src/protocol.js';

/*
 * Phone access, end to end: the real phone code (packages/relay/public/_phone/tunnel.js,
 * run here on Node's WebCrypto), the real relay and the real Abralo, over HTTP.
 */
vi.setConfig({ testTimeout: 60000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** The phone's tunnel code, loaded as the browser would load it. */
function phoneTunnel() {
  const source = readFileSync(join(__dirname, '../packages/relay/public/_phone/tunnel.js'), 'utf8');
  const self: any = { crypto, fetch, TextEncoder, TextDecoder, ReadableStream, Response, URL, btoa, atob, Uint8Array, DataView, JSON, Error, String, Number, Date, Math, Promise };
  runInNewContext(source, { self, ...self });
  return self.AbraloTunnel;
}

async function setup(options: { callTimeoutMs?: number } = {}) {
  const relay = createRelay({ database: ':memory:', callTimeoutMs: options.callTimeoutMs ?? 2000, publicDir: join(__dirname, '../packages/relay/public') });
  const relayUrl = await relay.listen();
  cleanups.push(() => relay.close());
  const dir = mkdtempSync(join(tmpdir(), 'abralo-phone-'));
  // A built app to serve: an index page and one large, content-named file.
  const web = join(dir, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>Abralo</title><div id="root"></div>');
  const big = randomBytes(700 * 1024);
  writeFileSync(join(web, 'assets', 'app-1a2b3c.js'), big);
  const s = new Store(dir);
  const owner = s.createOwner('Chris');
  let origin = '';
  const { app, phones } = await createApp(s, { staticRoot: web, phones: { relay: relayUrl, origin: () => origin } });
  origin = await app.listen({ host: '127.0.0.1', port: 0 });
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await app.close();
    }
  };
  cleanups.push(close);
  const headers = { cookie: 'workspace=' + s.newSession(owner.id), 'x-workspace-request': '1' };
  const api = async (method: string, url: string, payload?: any) => {
    const res = await app.inject({ method: method as any, url: '/api' + url, headers, payload });
    const body = res.body ? res.json() : {};
    if (res.statusCode >= 400) throw new Error(`${method} ${url} ${res.statusCode}: ${body.error}`);
    return body;
  };
  const T = phoneTunnel();
  return { s, owner, app, phones, api, T, relayUrl, origin, big, close, relay };
}

async function paired(options: { callTimeoutMs?: number } = {}) {
  const env = await setup(options);
  const code = await env.api('POST', '/phones');
  expect(code.url.startsWith(env.relayUrl + '/pair#')).toBe(true);
  const invite = env.T.decodeInvite(new URL(code.url).hash);
  expect(invite.n).toBe("Chris's computer");
  const pairing = await env.T.join(invite);
  const hello = await env.T.call(pairing, { method: 'GET', path: '', headers: {}, hello: { name: 'iPhone' } });
  expect(hello.status).toBe(204);
  return { ...env, code, invite, pairing };
}

const call = (T: any, pairing: any, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  T.call(pairing, {
    method,
    path,
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json', 'x-workspace-request': '1' } : {}), ...headers },
    ...(body !== undefined ? { body: Buffer.from(JSON.stringify(body)).toString('base64url') } : {}),
  });

it('pairs a phone from a scanned code, then serves the whole app through the tunnel', async () => {
  const { api, T, pairing, code, big, relayUrl } = await paired();
  expect(await api('GET', `/phones/pairing/${code.id}`)).toEqual({ state: 'paired', name: 'iPhone' });
  const listed = (await api('GET', '/phones')).phones;
  expect(listed).toHaveLength(1);
  expect(listed[0]).toMatchObject({ name: 'iPhone', online: true });

  // The app's own data, as the owner.
  const workspace = await call(T, pairing, 'GET', '/api/workspace');
  expect(workspace.status).toBe(200);
  expect((await workspace.json()).user.name).toBe('Chris');
  // The page, and a built file larger than one frame, byte for byte.
  const page = await call(T, pairing, 'GET', '/');
  expect(await page.text()).toContain('<div id="root">');
  const asset = await call(T, pairing, 'GET', '/assets/app-1a2b3c.js');
  expect(Buffer.from(await asset.arrayBuffer()).equals(big)).toBe(true);
  // A change, with the app's request header, and the phone is known as the caller.
  const prefs = await call(T, pairing, 'PUT', '/api/notifications', { enabled: true, sound: false, privatePreview: false });
  expect(prefs.status).toBe(200);
  expect((await (await call(T, pairing, 'GET', '/api/phones')).json()).thisPhone).toBe(listed[0].id);
  // Without the header the app refuses, exactly as in a browser.
  const bare = await T.call(pairing, { method: 'PUT', path: '/api/notifications', headers: { 'content-type': 'application/json' }, body: Buffer.from('{}').toString('base64url') });
  expect(bare.status).toBe(403);
  // The relay serves the phone's own pages.
  expect(await (await fetch(relayUrl + '/pair')).text()).toContain('/_phone/phone.js');
  expect((await fetch(relayUrl + '/sw.js')).headers.get('content-type')).toMatch(/javascript/);
  expect((await fetch(relayUrl + '/../server.ts')).status).not.toBe(200);
});

it('streams live updates to the phone as they happen', async () => {
  const { s, owner, T, pairing } = await paired();
  const controller = new AbortController();
  const res = await T.call(pairing, { method: 'GET', path: '/api/events?after=' + s.replay.head(), headers: { accept: 'text/event-stream' } }, controller.signal);
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toMatch(/event-stream/);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  setTimeout(() => s.emit('workspace.changed', null, { marker: 'from-the-computer' }, owner.id), 300);
  let text = '';
  const deadline = Date.now() + 10000;
  while (!text.includes('from-the-computer') && Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  expect(text).toContain('from-the-computer');
  await reader.cancel();
  controller.abort();
});

it('never lets a phone reach other ways in or add more phones', async () => {
  const { T, pairing } = await paired();
  for (const path of ['/api/local-session', '/api/bootstrap', '/api/phones', '/api/login'])
    expect((await call(T, pairing, 'POST', path, {})).status).toBe(403);
  for (const path of ['//evil.example/x', 'http://evil.example/', '/api/../\\x'])
    expect((await call(T, pairing, 'GET', path)).status).toBe(400);
});

it('refuses a forged tunnel header on the computer itself', async () => {
  const { origin } = await setup();
  const res = await fetch(origin + '/api/workspace', { headers: { 'x-abralo-remote': 'guess', 'x-abralo-phone': 'x' } });
  expect(res.status).toBe(401);
});

it('ignores calls that were altered, replayed, too old, or from another device', async () => {
  const { T, pairing, relayUrl, invite } = await paired({ callTimeoutMs: 1500 });
  const path = `/v1/spaces/${pairing.space}/calls`;
  const key = Buffer.from(invite.k, 'base64url');
  // Reuse the phone's own key, from its stored secret.
  const device = { id: pairing.device, secret: pairing.secret };
  const post = (envelope: any, as = device) => {
    const text = JSON.stringify(envelope);
    return fetch(relayUrl + path, { method: 'POST', headers: { 'content-type': 'application/json', ...signRequest(as, 'POST', path, text) }, body: text });
  };
  const request = (t = Date.now()) => ({ v: 1, t, method: 'GET', path: '/api/workspace', headers: {} });

  const good = seal(pairing.space, key, device, b64(randomBytes(12)), request());
  expect((await post(good)).status).toBe(200);
  // The same call again: no answer, so the relay gives up.
  expect((await post(good)).status).toBe(504);
  // Altered ciphertext.
  const altered = seal(pairing.space, key, device, b64(randomBytes(12)), request());
  altered.ct = altered.ct.slice(0, -4) + (altered.ct.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  expect((await post(altered)).status).toBe(504);
  // Captured long ago.
  expect((await post(seal(pairing.space, key, device, b64(randomBytes(12)), request(Date.now() - 10 * 60000)))).status).toBe(504);
  // Someone who somehow had the space key, but is not the paired phone.
  const stranger = newDevice();
  const res = await post(seal(pairing.space, key, stranger, b64(randomBytes(12)), request()), stranger);
  expect([403, 504]).toContain(res.status);
});

it('disconnects a removed phone at once, and says so', async () => {
  const { api, T, pairing, s } = await paired();
  const subscription = { endpoint: 'https://push.example/abc', keys: { p256dh: 'x', auth: 'y' } };
  expect((await call(T, pairing, 'POST', '/api/notifications/subscribe', subscription)).status).toBe(200);
  expect(JSON.parse(s.one('SELECT data FROM subscriptions').data).phone).toBeTruthy();
  const [phone] = (await api('GET', '/phones')).phones;
  await api('DELETE', `/phones/${phone.id}`);
  expect((await api('GET', '/phones')).phones).toHaveLength(0);
  expect(s.one('SELECT COUNT(*) n FROM subscriptions').n).toBe(0);
  await expect(call(T, pairing, 'GET', '/api/workspace')).rejects.toMatchObject({ unpaired: true });
  expect(await T.status(pairing)).toMatchObject({ online: false, paired: false });
});

it('tells the phone when the computer is asleep, and a used or old code cannot pair again', async () => {
  const { T, pairing, invite, close } = await paired();
  await expect(T.join(invite)).rejects.toThrow(/expired|used/);
  await close();
  await new Promise((r) => setTimeout(r, 200));
  expect(await T.status(pairing)).toMatchObject({ online: false, paired: true });
  await expect(call(T, pairing, 'GET', '/api/workspace')).rejects.toMatchObject({ offline: true });
});

it('lets only one phone use a code, and a new code replaces an unused one', async () => {
  const { api, T } = await setup();
  const first = await api('POST', '/phones');
  const second = await api('POST', '/phones');
  expect((await api('GET', `/phones/pairing/${first.id}`)).state).toBe('gone');
  await expect(T.join(T.decodeInvite(new URL(first.url).hash))).rejects.toThrow();
  const pairing = await T.join(T.decodeInvite(new URL(second.url).hash));
  expect((await T.call(pairing, { method: 'GET', path: '', headers: {}, hello: { name: 'Android phone' } })).status).toBe(204);
  expect((await api('GET', `/phones/pairing/${second.id}`)).state).toBe('paired');
});
