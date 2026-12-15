import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { createRelay } from '../packages/relay/src/server.js';

/*
 * Teammates, end to end: the owner makes a link, a teammate opens it in their own
 * browser (the real tunnel code from packages/relay/public/_phone/tunnel.js), and
 * works in the same workspace as a member, through the real relay.
 */
vi.setConfig({ testTimeout: 60000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function browserTunnel() {
  const source = readFileSync(join(__dirname, '../packages/relay/public/_phone/tunnel.js'), 'utf8');
  const self: any = { crypto, fetch, TextEncoder, TextDecoder, ReadableStream, Response, URL, btoa, atob, Uint8Array, DataView, JSON, Error, String, Number, Date, Math, Promise };
  runInNewContext(source, { self, ...self });
  return self.AbraloTunnel;
}

async function setup() {
  const relay = createRelay({ database: ':memory:', callTimeoutMs: 2000, publicDir: join(__dirname, '../packages/relay/public') });
  const relayUrl = await relay.listen();
  cleanups.push(() => relay.close());
  const dir = mkdtempSync(join(tmpdir(), 'abralo-teammates-'));
  const web = join(dir, 'web');
  mkdirSync(web, { recursive: true });
  writeFileSync(join(web, 'index.html'), '<!doctype html><title>Abralo</title><div id="root"></div>');
  const s = new Store(dir);
  const owner = s.createOwner('Chris');
  s.set('workspace.name', 'Northwind');
  const agent = s.createEmployee(owner.id, { name: 'Ada', role: 'Engineer', harness: 'codex' });
  s.createEmployee(owner.id, { name: 'Bea', role: 'Research', harness: 'codex', deactivatedAt: new Date().toISOString() });
  let origin = '';
  const { app, supervisor } = await createApp(s, { staticRoot: web, phones: { relay: relayUrl, origin: () => origin } });
  origin = await app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(() => app.close());
  const headers = { cookie: 'workspace=' + s.newSession(owner.id), 'x-workspace-request': '1' };
  const api = async (method: string, url: string, payload?: any) => {
    const res = await app.inject({ method: method as any, url: '/api' + url, headers, payload });
    const body = res.body ? res.json() : {};
    if (res.statusCode >= 400) throw Object.assign(new Error(`${method} ${url} ${res.statusCode}: ${body.error}`), { status: res.statusCode });
    return body;
  };
  return { s, owner, agent, app, supervisor, api, T: browserTunnel(), relayUrl, web };
}

async function join_(T: any, url: string, name = 'Windows computer') {
  const pairing = await T.join(T.decodeInvite(new URL(url).hash));
  const hello = await T.call(pairing, { method: 'GET', path: '', headers: {}, hello: { name } });
  expect(hello.status).toBe(204);
  return pairing;
}

const call = (T: any, pairing: any, method: string, path: string, body?: unknown) =>
  T.call(pairing, {
    method,
    path,
    headers: { accept: 'application/json', ...(body !== undefined ? { 'content-type': 'application/json', 'x-workspace-request': '1' } : {}) },
    ...(body !== undefined ? { body: Buffer.from(JSON.stringify(body)).toString('base64url') } : {}),
  });

it('invites a teammate with one link, and they work alongside the owner from their own browser', async () => {
  const { api, T, relayUrl, owner, agent } = await setup();
  const invite = await api('POST', '/teammates', { name: 'Sam Patel', shareAgents: true });
  expect(invite.url.startsWith(relayUrl + '/pair#')).toBe(true);
  // The link names the workspace, not the owner's computer.
  expect(T.decodeInvite(new URL(invite.url).hash).n).toBe('Northwind');
  let sam = (await api('GET', '/workspace')).humans.find((h: any) => h.id === invite.id);
  expect(sam).toMatchObject({ name: 'Sam Patel', role: 'member', joined: false });
  expect(sam.linkExpiresAt).toBeTruthy();

  const pairing = await join_(T, invite.url);
  sam = (await api('GET', '/workspace')).humans.find((h: any) => h.id === invite.id);
  expect(sam).toMatchObject({ joined: true, online: true });
  // The link works once.
  await expect(T.join(T.decodeInvite(new URL(invite.url).hash))).rejects.toThrow(/expired|used/);

  // Sam sees the workspace as a member, with the owner's active agents shared.
  const theirs = await (await call(T, pairing, 'GET', '/api/workspace')).json();
  expect(theirs.user).toMatchObject({ name: 'Sam Patel', role: 'member' });
  expect(theirs.name).toBe('Northwind');
  expect(theirs.employees.map((e: any) => e.name)).toEqual(['Ada']);
  expect(theirs.employees[0].dmId).toBeTruthy();
  expect(theirs.humans.map((h: any) => h.name).sort()).toEqual(['Chris', 'Sam Patel']);
  // Only the owner sees who has joined.
  expect(theirs.humans.every((h: any) => h.joined === undefined)).toBe(true);

  // They can message the owner directly.
  const dm = await (await call(T, pairing, 'POST', `/api/humans/${owner.id}/conversation`, {})).json();
  const sent = await call(T, pairing, 'POST', `/api/conversations/${dm.id}/messages`, { text: 'Morning! I can see Ada.', key: 'teammate-hello-1' });
  expect(sent.status).toBe(200);
  const ownerSees = await api('GET', `/conversations/${dm.id}/messages`);
  expect(JSON.stringify(ownerSees)).toContain('Morning! I can see Ada.');

  // And nothing that is the owner's alone.
  expect((await call(T, pairing, 'POST', '/api/teammates', { name: 'Eve' })).status).toBe(403);
  expect((await call(T, pairing, 'POST', '/api/employees', { name: 'X', harness: 'codex' })).status).toBe(403);
  expect((await call(T, pairing, 'GET', '/api/phones')).status).toBe(403);
  expect((await call(T, pairing, 'POST', '/api/phones', {})).status).toBe(403);
  expect((await call(T, pairing, 'POST', '/api/login', { name: 'Chris', password: 'x' })).status).toBe(403);
  expect((await call(T, pairing, 'GET', `/api/employees/${agent.id}/grants`)).status).toBe(403);
  // A teammate has no password, so nobody can sign in as them on this computer.
  expect((await api('POST', '/login', { name: 'Sam Patel', password: '' }).catch((e) => e)).status).toBe(401);
});

it('shares nothing unless asked, refuses a name already in use, and makes a fresh link', async () => {
  const { api, T } = await setup();
  const invite = await api('POST', '/teammates', { name: 'Lee' });
  await expect(api('POST', '/teammates', { name: 'lee' })).rejects.toMatchObject({ status: 409 });
  await expect(api('POST', '/teammates', { name: 'chris' })).rejects.toMatchObject({ status: 409 });
  const fresh = await api('POST', `/teammates/${invite.id}/link`);
  // The new link replaces the unused one.
  await expect(T.join(T.decodeInvite(new URL(invite.url).hash))).rejects.toThrow();
  const pairing = await join_(T, fresh.url, 'Mac');
  const theirs = await (await call(T, pairing, 'GET', '/api/workspace')).json();
  expect(theirs.user.name).toBe('Lee');
  expect(theirs.employees).toEqual([]);
});

it('removes a teammate everywhere at once', async () => {
  const { api, T, s, app } = await setup();
  const invite = await api('POST', '/teammates', { name: 'Kim', shareAgents: true });
  const pairing = await join_(T, invite.url);
  expect((await call(T, pairing, 'GET', '/api/workspace')).status).toBe(200);
  await api('DELETE', `/teammates/${invite.id}`);
  await expect(call(T, pairing, 'GET', '/api/workspace')).rejects.toMatchObject({ unpaired: true });
  const ws = await api('GET', '/workspace');
  expect(ws.humans.map((h: any) => h.name)).toEqual(['Chris']);
  expect(s.one('SELECT COUNT(*) n FROM employee_grants WHERE user_id=?', invite.id).n).toBe(0);
  // A removed teammate's old browser session is worthless too.
  const stale = await app.inject({
    method: 'GET',
    url: '/api/workspace',
    headers: { cookie: 'workspace=' + s.newSession(invite.id) },
  });
  expect(stale.statusCode).toBe(401);
  // Only teammates can be removed this way, never the owner.
  await expect(api('DELETE', `/teammates/${ws.user.id}`)).rejects.toMatchObject({ status: 404 });
});

/** A task Sam's message started, as the supervisor records it. */
function teammateRun(s: Store, userId: string, agentId: string, conversationId: string) {
  const id = uid();
  const at = new Date().toISOString();
  s.run(
    'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
    id, conversationId, userId, agentId, uid(), uid(), 'running', at, at, uid(),
  );
  return id;
}

it("asks the agent's owner, not the teammate, before it acts on the owner's computer", async () => {
  const { api, T, s, owner, agent, supervisor } = await setup();
  const invite = await api('POST', '/teammates', { name: 'Sam Patel', shareAgents: true });
  const pairing = await join_(T, invite.url);
  const theirs = await (await call(T, pairing, 'GET', '/api/workspace')).json();
  const dm = theirs.employees.find((e: any) => e.name === 'Ada').dmId;
  // The owner is in Sam's conversation with Ada, and sees it under Sam.
  const sam = (await api('GET', '/workspace')).humans.find((h: any) => h.id === invite.id);
  expect(sam.conversations).toEqual([{ id: dm, agentId: agent.id, agentName: 'Ada' }]);

  const run = teammateRun(s, invite.id, agent.id, dm);
  // A browser form, a website sign-in, an API key, a folder: all saved requests go to Chris.
  const form = supervisor.ask(run, { kind: 'permission', actionType: 'browser_form', title: 'Submit a form on example.com', detail: {} }, 'browser:1');
  const row = s.one('SELECT * FROM decisions WHERE id=?', form.id);
  expect(row.user_id).toBe(owner.id);
  expect(JSON.parse(row.data).requestedBy).toBe('Sam Patel');
  // A shell command or file edit the provider asks about, too.
  void supervisor.decision(run, { kind: 'permission', title: 'Run npm install' });
  expect(s.one("SELECT user_id FROM decisions WHERE json_extract(data,'$.title')='Run npm install'").user_id).toBe(owner.id);
  // Ada's own question is Sam's to answer.
  const asking = teammateRun(s, invite.id, agent.id, dm);
  void supervisor.decision(asking, { kind: 'question', title: 'Which branch?', questions: [{ question: 'Which branch?' }] });
  expect(s.one("SELECT user_id FROM decisions WHERE json_extract(data,'$.title')='Which branch?'").user_id).toBe(invite.id);

  // Chris sees the cards, with who asked, in Sam's conversation.
  const forChris = await api('GET', `/conversations/${dm}/messages`);
  expect(forChris.decisions.map((d: any) => [d.title, d.requestedBy])).toEqual(
    expect.arrayContaining([['Submit a form on example.com', 'Sam Patel'], ['Run npm install', 'Sam Patel']]),
  );
  // Sam sees only his question, and can't approve Chris's cards.
  const forSam = await (await call(T, pairing, 'GET', `/api/conversations/${dm}/messages`)).json();
  expect(forSam.decisions.map((d: any) => d.title)).toEqual(['Which branch?']);
  const approve = await call(T, pairing, 'POST', `/api/decisions/${form.id}`, { version: 1, allow: true });
  expect(approve.status).toBe(403);
  // The organization overview puts them under "waiting on you" for Chris, not for Sam.
  const org = await api('GET', '/organization');
  expect(org.waiting.map((w: any) => w.title)).toEqual(expect.arrayContaining(['Submit a form on example.com', 'Run npm install']));
  const samsOrg = await (await call(T, pairing, 'GET', '/api/organization')).json();
  expect(samsOrg.waiting.map((w: any) => w.title)).not.toContain('Run npm install');
});

it('lets only the agent\'s owner give it folder or repository access', async () => {
  const { s, agent, owner, supervisor, api } = await setup();
  const invite = await api('POST', '/teammates', { name: 'Sam Patel', shareAgents: true });
  const grant = supervisor.approvalActions.get('workspace_access')!;
  const data = { detail: { type: 'directory', employeeId: agent.id, target: tmpdir() } };
  await expect(grant(data, { user_id: invite.id }, { allow: true })).rejects.toMatchObject({ statusCode: 403 });
  expect(await api('GET', `/employees/${agent.id}/access`)).toEqual([]);
  void owner;
});

it('tells the owner when a link was opened while this computer was offline, and a new one works', async () => {
  const env = await setup();
  const { app, api, T, relayUrl, web } = env;
  let s = env.s;
  const invite = await api('POST', '/teammates', { name: 'Lee' });
  await app.close();
  // Lee opens the link while Abralo is off: the relay uses it up.
  const pairing = await T.join(T.decodeInvite(new URL(invite.url).hash));
  await expect(T.call(pairing, { method: 'GET', path: '', headers: {}, hello: { name: 'Mac' } })).rejects.toMatchObject({ offline: true });

  // Abralo starts again and notices.
  s = new Store(s.dir);
  let origin = '';
  const again = await createApp(s, { staticRoot: web, phones: { relay: relayUrl, origin: () => origin } });
  origin = await again.app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(() => again.app.close());
  const headers = { cookie: 'workspace=' + s.newSession(s.one("SELECT id FROM humans WHERE role='owner'").id), 'x-workspace-request': '1' };
  const lee = async () =>
    (await again.app.inject({ method: 'GET', url: '/api/workspace', headers })).json().humans.find((h: any) => h.name === 'Lee');
  await expect.poll(async () => (await lee()).linkUsedAt, { timeout: 15000 }).toBeTruthy();
  expect(await lee()).toMatchObject({ joined: false });

  // A browser that kept its half of the link still finishes joining by itself.
  const late = await T.call(pairing, { method: 'GET', path: '', headers: {}, hello: { name: 'Mac' } });
  expect(late.status).toBe(204);
  expect(await lee()).toMatchObject({ joined: true, devices: [expect.objectContaining({ name: 'Mac' })] });

  // The owner can remove that one device.
  const device = (await lee()).devices[0].id;
  const removed = await again.app.inject({ method: 'DELETE', url: `/api/teammates/${invite.id}/devices/${device}`, headers, payload: {} });
  expect(removed.statusCode).toBe(200);
  expect(await lee()).toMatchObject({ joined: false, devices: [] });
});
