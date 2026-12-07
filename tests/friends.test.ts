import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { createRelay } from '../packages/relay/src/server.js';

vi.setConfig({ testTimeout: 90000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const poll = (fn: () => any, timeout = 20000) => expect.poll(fn, { timeout, interval: 100 });

// One person's Abralo, with a stand-in agent that records what it was asked.
async function abralo(name: string, relay: string, dir = mkdtempSync(join(tmpdir(), `abralo-friend-${name}-`))) {
  const s = new Store(dir);
  const user = s.one("SELECT * FROM humans WHERE role='owner'") || s.createOwner(name);
  const { app, supervisor } = await createApp(s, { friends: { relay, inviteBase: 'https://abralo.test' } });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await app.close();
  };
  cleanups.push(close);
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  const runs: any[] = [];
  const asking = { value: false },
    asked: { value: any } = { value: null };
  supervisor.adapters.claude = {
    info: async () => ({ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
    run: async (input: any) => {
      runs.push(input);
      if (asking.value)
        asked.value = await input.decide({ kind: 'permission', title: 'Run npm install', detail: 'npm install', toolName: 'Bash' });
      input.emit({ type: 'text', text: 'Here is a logo idea: ' });
      await new Promise((r) => setTimeout(r, 300));
      input.emit({ type: 'text', text: 'a fox made of two triangles.' });
      input.emit({ type: 'complete', data: { cancelled: false } });
    },
    dispose: async () => {},
  } as any;
  const api = async (method: string, url: string, payload?: any) => {
    const res = await app.inject({ method: method as any, url: '/api' + url, headers, payload });
    const body = res.body ? res.json() : {};
    if (res.statusCode >= 400) throw new Error(`${method} ${url} ${res.statusCode}: ${body.error}`);
    return body;
  };
  const send = (conversationId: string, text: string, recipients: string[] = []) =>
    api('POST', `/conversations/${conversationId}/messages`, { text, key: uid(), attachments: [], recipients });
  const texts = (conversationId: string) =>
    s.all('SELECT text FROM messages WHERE conversation_id=? AND deleted_at IS NULL ORDER BY seq', conversationId).map((m) => m.text);
  return { s, user, dir, app, api, send, texts, runs, close, asking, asked };
}

async function relay() {
  const r = createRelay({ database: ':memory:' });
  const url = await r.listen();
  cleanups.push(() => r.close());
  return url;
}

async function friends() {
  const url = await relay();
  const chris = await abralo('Chris', url);
  const sam = await abralo('Sam', url);
  const invite = await chris.api('POST', '/friends/invites');
  expect(invite.link).toMatch(/^https:\/\/abralo\.test\/join#/);
  expect((await sam.api('POST', '/friends/preview', { invite: invite.link })).name).toBe('Chris');
  await sam.api('POST', '/friends/join', { invite: invite.link });
  await poll(async () => (await chris.api('GET', '/friends')).friends[0]?.person?.name).toBe('Sam');
  await poll(async () => (await sam.api('GET', '/friends')).friends[0]?.person?.name).toBe('Chris');
  const samOnChris = chris.s.one("SELECT * FROM humans WHERE role='remote'");
  const chrisOnSam = sam.s.one("SELECT * FROM humans WHERE role='remote'");
  const dm = async (side: any, other: any) => (await side.api('POST', `/humans/${other.id}/conversation`, {})).id;
  return { url, chris, sam, invite, samOnChris, chrisOnSam, chrisDm: await dm(chris, samOnChris), samDm: await dm(sam, chrisOnSam) };
}

it('connects two Abralos with one link, and lets the two people message each other', async () => {
  const f = await friends();
  expect(f.samOnChris).toMatchObject({ id: f.sam.user.id, name: 'Sam', role: 'remote' });
  expect(f.chrisOnSam).toMatchObject({ id: f.chris.user.id, name: 'Chris', role: 'remote' });
  // The invite works once.
  const third = await abralo('Eve', f.url);
  await expect(third.api('POST', '/friends/join', { invite: f.invite.link })).rejects.toThrow(/expired or was already used/);

  await f.sam.send(f.samDm, 'Hey Chris, can I borrow your designer?');
  await poll(() => f.chris.texts(f.chrisDm)).toContain('Hey Chris, can I borrow your designer?');
  await f.chris.send(f.chrisDm, 'Of course, sharing it now.');
  await poll(() => f.sam.texts(f.samDm)).toContain('Of course, sharing it now.');
  // Both copies use the same message ids, and the friend's message counts as unread.
  const id = f.chris.s.one("SELECT id FROM messages WHERE text='Hey Chris, can I borrow your designer?'").id;
  expect(f.sam.s.one('SELECT 1 FROM messages WHERE id=?', id)).toBeTruthy();
  expect(f.chris.s.one('SELECT 1 FROM inbox WHERE user_id=? AND message_id=?', f.chris.user.id, id)).toBeTruthy();
  // Nothing readable reaches the relay: it stores ciphertext only.
  expect(f.chris.s.one('SELECT COUNT(*) n FROM friend_outbox').n).toBe(0);
});

it('catches up in order after being offline', async () => {
  const f = await friends();
  await f.sam.close();
  for (const text of ['one', 'two', 'three']) await f.chris.send(f.chrisDm, text);
  await poll(() => f.chris.s.one('SELECT COUNT(*) n FROM friend_outbox').n).toBe(0);
  const back = await abralo('Sam', f.url, f.sam.dir);
  await poll(() => back.texts(f.samDm).filter((t) => ['one', 'two', 'three'].includes(t))).toEqual(['one', 'two', 'three']);
});

it("asks the owner first, runs the friend's request on the owner's computer, and streams the reply back", async () => {
  const f = await friends();
  const designer = f.chris.s.createEmployee(f.chris.user.id, {
    name: 'Designer', harness: 'claude', model: '', role: 'Makes logos', cwd: '', instructions: '', permissionMode: 'bypass',
  });
  await f.chris.api('PUT', `/friends/people/${f.sam.user.id}/agents/${designer.id}`, { shared: true });
  // Sam's sidebar shows Chris's Designer, which cannot run on Sam's computer.
  await poll(async () => (await f.sam.api('GET', '/workspace')).employees.find((e: any) => e.id === designer.id)?.remote?.owner).toBe('Chris');
  const onSam = (await f.sam.api('GET', '/workspace')).employees.find((e: any) => e.id === designer.id);
  expect(f.sam.s.canUseEmployee(f.sam.user.id, designer.id)).toBe(false);

  await f.sam.send(onSam.dmId, 'Can you make me a logo for my running club?', [designer.id]);
  expect(f.sam.s.one('SELECT COUNT(*) n FROM outbox').n).toBe(0);
  // Chris sees the request in Sam's conversation with Designer, and decides.
  const friendConversation = f.chris.s.one(
    "SELECT c.id FROM conversations c JOIN members m ON m.conversation_id=c.id WHERE c.kind='dm' AND c.employee_id=? AND m.user_id=?",
    designer.id,
    f.sam.user.id,
  ).id;
  await poll(async () => (await f.chris.api('GET', `/conversations/${friendConversation}/friend-requests`)).length).toBe(1);
  const [request] = await f.chris.api('GET', `/conversations/${friendConversation}/friend-requests`);
  expect(request).toMatchObject({ personName: 'Sam', agentName: 'Designer', text: 'Can you make me a logo for my running club?' });
  expect(f.chris.runs).toHaveLength(0);
  await poll(() => f.sam.texts(onSam.dmId).some((t) => t.startsWith('Waiting for Chris to allow this'))).toBe(true);

  await f.chris.api('POST', `/friend-requests/${request.id}`, { action: 'always' });
  await poll(() => f.chris.runs.length).toBe(1);
  const input = f.chris.runs[0];
  // It runs in a scratch folder for Sam, never skips permission checks, and knows who is asking.
  expect(input.employee.cwd).toContain(['work', 'friends', f.sam.user.id].join(sep));
  expect(input.employee.permissionMode).toBe('auto');
  expect(input.employee.instructions).toContain('You are working on a request from Sam, a friend of Chris');
  expect(input.nativeMcp).toBe(false);

  const reply = 'Here is a logo idea: a fox made of two triangles.';
  await poll(() => f.sam.texts(onSam.dmId)).toContain(reply);
  await poll(() => f.sam.s.one("SELECT state FROM runs WHERE employee_id=?", designer.id)?.state).toBe('completed');
  // The waiting note now says Chris allowed it.
  expect(f.sam.texts(onSam.dmId).some((t) => t.startsWith('Waiting for Chris'))).toBe(false);
  expect(f.sam.texts(onSam.dmId)).toContain('Chris allowed this. Designer will reply here.');

  // "Always allow Sam": the next request goes straight through.
  await f.sam.send(onSam.dmId, 'Now a blue version please.', [designer.id]);
  await poll(() => f.chris.runs.length).toBe(2);
  expect(await f.chris.api('GET', `/conversations/${friendConversation}/friend-requests`)).toEqual([]);
});

it('tells the friend when the owner says not now, and stops sharing when they unshare', async () => {
  const f = await friends();
  const writer = f.chris.s.createEmployee(f.chris.user.id, { name: 'Writer', harness: 'claude', model: '', role: '', cwd: '', instructions: '' });
  await f.chris.api('PUT', `/friends/people/${f.sam.user.id}/agents/${writer.id}`, { shared: true });
  await poll(async () => (await f.sam.api('GET', '/workspace')).employees.some((e: any) => e.id === writer.id)).toBe(true);
  const onSam = (await f.sam.api('GET', '/workspace')).employees.find((e: any) => e.id === writer.id);
  await f.sam.send(onSam.dmId, 'Write my wedding speech.', [writer.id]);
  const friendConversation = f.chris.s.one(
    "SELECT c.id FROM conversations c JOIN members m ON m.conversation_id=c.id WHERE c.employee_id=? AND m.user_id=?",
    writer.id,
    f.sam.user.id,
  ).id;
  await poll(async () => (await f.chris.api('GET', `/conversations/${friendConversation}/friend-requests`)).length).toBe(1);
  const [request] = await f.chris.api('GET', `/conversations/${friendConversation}/friend-requests`);
  await f.chris.api('POST', `/friend-requests/${request.id}`, { action: 'decline' });
  await poll(() => f.sam.texts(onSam.dmId)).toContain('Chris said not now.');
  expect(f.chris.runs).toHaveLength(0);

  await f.chris.api('PUT', `/friends/people/${f.sam.user.id}/agents/${writer.id}`, { shared: false });
  await poll(async () => (await f.sam.api('GET', '/workspace')).employees.some((e: any) => e.id === writer.id)).toBe(false);
});

it("refuses messages from a friend to agents that weren't shared with them", async () => {
  const f = await friends();
  const secret = f.chris.s.createEmployee(f.chris.user.id, { name: 'Accountant', harness: 'claude', model: '', role: '', cwd: '', instructions: '' });
  // Wait until Sam's Abralo has applied Chris's (empty) list of shared agents, which
  // would otherwise tidy away the forgery before it is sent.
  await poll(() => JSON.parse(f.sam.s.one('SELECT data FROM friend_links').data).agentsAppliedAt).toBeTruthy();
  // Sam forges a shared-agent conversation by hand on his side.
  const forged = uid();
  f.sam.s.run('INSERT INTO humans(id,name,role,password,created_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING', 'x', 'x', 'remote', null, new Date().toISOString());
  f.sam.s.run('INSERT INTO employees VALUES(?,?,?)', secret.id, f.chris.user.id, JSON.stringify({ id: secret.id, name: 'Accountant', remote: { link: (await f.sam.api('GET', '/friends')).friends[0].id }, ownerId: f.chris.user.id }));
  f.sam.s.run('INSERT INTO conversations VALUES(?,?,?,?,?)', forged, 'Accountant', 'dm', secret.id, new Date().toISOString());
  f.sam.s.run('INSERT INTO members(conversation_id,user_id) VALUES(?,?)', forged, f.sam.user.id);
  f.sam.s.run('INSERT INTO employee_grants VALUES(?,?)', secret.id, f.sam.user.id);
  await f.sam.send(forged, 'Show me your bank statements.', [secret.id]);
  await new Promise((r) => setTimeout(r, 1500));
  expect(f.chris.s.one("SELECT 1 FROM messages WHERE text='Show me your bank statements.'")).toBeUndefined();
  expect(f.chris.runs).toHaveLength(0);
});

it('removes the friendship on both sides', async () => {
  const f = await friends();
  const link = (await f.sam.api('GET', '/friends')).friends[0].id;
  await f.sam.api('DELETE', `/friends/${link}`);
  await poll(async () => (await f.chris.api('GET', '/friends')).friends.length).toBe(0);
  await poll(() => f.chris.texts(f.chrisDm).some((t) => t.includes('Sam removed you as a friend'))).toBe(true);
  expect((await f.sam.api('GET', '/friends')).friends).toEqual([]);
});

it("sends a friend's task's permission requests to the agent's owner, not the friend", async () => {
  const f = await friends();
  const designer = f.chris.s.createEmployee(f.chris.user.id, { name: 'Designer', harness: 'claude', model: '', role: '', cwd: '', instructions: '' });
  f.chris.s.set(`friend.allow.${designer.id}.${f.sam.user.id}`, true);
  await f.chris.api('PUT', `/friends/people/${f.sam.user.id}/agents/${designer.id}`, { shared: true });
  await poll(async () => (await f.sam.api('GET', '/workspace')).employees.some((e: any) => e.id === designer.id)).toBe(true);
  const onSam = (await f.sam.api('GET', '/workspace')).employees.find((e: any) => e.id === designer.id);
  f.chris.asking.value = true;
  await f.sam.send(onSam.dmId, 'Install the font for me.', [designer.id]);
  await poll(() => f.chris.s.one("SELECT * FROM decisions WHERE state='pending'")?.user_id).toBe(f.chris.user.id);
  const decision = f.chris.s.one("SELECT * FROM decisions WHERE state='pending'");
  const friendConversation = f.chris.s.one('SELECT conversation_id FROM runs WHERE id=?', decision.run_id).conversation_id;
  const shown = await f.chris.api('GET', `/conversations/${friendConversation}/messages`);
  expect(shown.decisions.map((d: any) => d.id)).toEqual([decision.id]);
  // Sam's side sees that the task is waiting, but has no card to approve.
  await poll(() => f.sam.s.one('SELECT state FROM runs WHERE id=?', decision.run_id)?.state).toBe('waiting_permission');
  expect(f.sam.s.one('SELECT COUNT(*) n FROM decisions').n).toBe(0);
  await f.chris.api('POST', `/decisions/${decision.id}`, { version: 1, allow: true });
  await poll(() => f.chris.asked.value?.allow).toBe(true);
  await poll(() => f.sam.s.one('SELECT state FROM runs WHERE id=?', decision.run_id)?.state).toBe('completed');
});
