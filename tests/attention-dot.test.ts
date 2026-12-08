import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { Supervisor } from '../apps/service/src/supervisor.js';
import { createApp } from '../apps/service/src/app.js';

vi.setConfig({ testTimeout: 30000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function fixture() {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-dot-')));
  const user = s.createOwner('Chris');
  const agent = s.createEmployee(user.id, { name: 'Engineer', harness: 'codex', model: '', role: '', cwd: '', instructions: '' });
  const { app, broker } = await createApp(s);
  cleanups.push(() => s.close(), () => app.close());
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  const dot = async () => {
    const w = (await app.inject({ url: '/api/workspace', headers })).json();
    const count = w.conversations.find((c: any) => c.id === agent.dmId).unread;
    expect(w.employees.find((e: any) => e.id === agent.id).attentionUnread).toBe(count);
    return count;
  };
  // A run whose reply already has text, as it does mid-tool-call.
  const start = (state = 'running', kind = 'human') => {
    const request = s.addMessage(agent.dmId, kind === 'human' ? user.id : agent.id, 'x', kind, 'Do it');
    const runId = uid();
    const reply = s.addMessage(agent.dmId, agent.id, agent.name, 'agent', 'Looking now.', null, [], runId);
    s.run(
      'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      runId, agent.dmId, null, user.id, agent.id, request.id, reply.id, state, now(), now(), 'k',
    );
    return { id: runId, request, reply };
  };
  const finish = (run: any, state: any, text = 'Done.') => {
    s.transition(run.id, state);
    s.emit('message.finished', agent.dmId, { id: run.reply.id, text }, user.id);
  };
  const read = async () => {
    const seq = s.one('SELECT MAX(seq) seq FROM messages').seq;
    await app.inject({ method: 'POST', url: `/api/conversations/${agent.dmId}/read`, headers, payload: { seq } });
  };
  return { s, user, agent, app, broker, headers, dot, start, finish, read };
}

it('stays off while writing, and turns on when the reply ends even if its text was read', async () => {
  const f = await fixture();
  const run = f.start();
  expect(await f.dot()).toBe(0);
  await f.read();
  f.finish(run, 'completed');
  expect(await f.dot()).toBe(1);
  // A finished reply keeps its dot while the agent starts on the next request.
  f.start();
  expect(await f.dot()).toBe(1);
  await f.read();
  expect(await f.dot()).toBe(0);
});

it('counts progress posts only once their run ends', async () => {
  const f = await fixture();
  const run = f.start();
  const post = f.s.addMessage(f.agent.dmId, f.agent.id, f.agent.name, 'agent', 'Progress');
  f.s.set('message.postedBy.' + post.id, run.id);
  expect(await f.dot()).toBe(0);
  f.finish(run, 'completed');
  expect(await f.dot()).toBe(2);
});

it('separates failures from stops and limits that resume by themselves', async () => {
  const f = await fixture();
  f.finish(f.start(), 'failed');
  expect(await f.dot()).toBe(1);
  await f.read();
  for (const end of ['cancelled', 'interrupted']) {
    const stopped = f.start();
    f.s.set('run.stopSource.' + stopped.id, 'user');
    f.s.transition(stopped.id, 'cancelling');
    f.finish(stopped, end);
  }
  expect(await f.dot()).toBe(0);
  const limited = f.start();
  f.s.set('run.limit.' + limited.id, { provider: 'x' });
  f.s.set('run.autoResume.' + limited.id, true);
  f.finish(limited, 'provider_limited');
  expect(await f.dot()).toBe(0);
  f.s.set('run.autoResume.' + limited.id, false);
  expect(await f.dot()).toBe(1);
  f.s.transition(limited.id, 'interrupted');
  expect(await f.dot()).toBe(0);
});

it('shows a run cut off by a restart', async () => {
  const f = await fixture();
  f.start();
  new Supervisor(f.s);
  expect(await f.dot()).toBe(1);
  await f.read();
  expect(await f.dot()).toBe(0);
});

it('keeps approvals and sign-ins on after reading, until dealt with', async () => {
  const f = await fixture();
  const run = f.start();
  const decision = uid();
  f.s.run("INSERT INTO decisions(id,run_id,user_id,state,data) VALUES(?,?,?,'pending',?)", decision, run.id, f.user.id, JSON.stringify({ kind: 'permission' }));
  f.s.transition(run.id, 'waiting_permission');
  await f.read();
  expect(await f.dot()).toBe(1);
  f.s.run("UPDATE decisions SET state='resolved' WHERE id=?", decision);
  f.s.transition(run.id, 'running');
  expect(await f.dot()).toBe(0);

  const connection = uid();
  f.s.run('INSERT INTO connections VALUES(?,?,?,?,?,?)', connection, f.user.id, 'railway', 'Railway', 'awaiting_authorization', JSON.stringify({ conversationId: f.agent.dmId }));
  expect(await f.dot()).toBe(1);
  f.s.run("UPDATE connections SET state='ready' WHERE id=?", connection);
  expect(await f.dot()).toBe(0);

  const action = uid();
  f.s.run('INSERT INTO connection_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', action, f.user.id, f.agent.id, f.agent.dmId, uid(), run.id, connection, uid(), 'create_service', '{}', 'awaiting_approval', null, now(), now());
  await f.read();
  expect(await f.dot()).toBe(1);
  f.broker.actions.dismiss(action, f.user.id, true);
  expect(await f.dot()).toBe(0);
  f.broker.actions.dismiss(action, f.user.id, false);
  expect(await f.dot()).toBe(1);
  f.s.run("UPDATE connection_actions SET state='declined' WHERE id=?", action);
  expect(await f.dot()).toBe(0);

});

it('ignores briefs between agents', async () => {
  const f = await fixture();
  const m = f.s.addMessage(f.agent.dmId, uid(), 'Chief', 'agent', '@Engineer — review this');
  f.s.run("INSERT INTO outbox VALUES(?,?,?,?,'done',?)", uid(), m.id, f.agent.id, f.user.id, now());
  expect(await f.dot()).toBe(0);
});

it('keeps your own unread mark until you open the conversation again or reply', async () => {
  const f = await fixture();
  const mark = async (unread: boolean, headers: any = f.headers) =>
    (await f.app.inject({ method: 'POST', url: `/api/conversations/${f.agent.dmId}/unread`, headers, payload: { unread } })).statusCode;
  const employee = async () =>
    (await f.app.inject({ url: '/api/workspace', headers: f.headers })).json().employees.find((e: any) => e.id === f.agent.id);
  expect(await mark(true)).toBe(200);
  expect(await f.dot()).toBe(1);
  expect(await employee()).toMatchObject({ markedUnread: true, attentionReadable: true });
  // Reading what is already on screen does not undo it, and it does not add to a real unread reply.
  f.finish(f.start(), 'completed');
  expect(await f.dot()).toBe(1);
  await f.read();
  expect(await f.dot()).toBe(1);
  expect(await mark(false)).toBe(200);
  expect(await f.dot()).toBe(0);
  await mark(true);
  const sent = await f.app.inject({
    method: 'POST', url: `/api/conversations/${f.agent.dmId}/messages`, headers: f.headers,
    payload: { text: 'Thanks', key: uid(), attachments: [], recipients: [] },
  });
  expect(sent.statusCode).toBe(200);
  expect(await employee()).toMatchObject({ markedUnread: false });
  // Someone outside the conversation cannot mark it.
  const other = uid();
  f.s.run('INSERT INTO humans VALUES(?,?,?,?,?)', other, 'Taylor', 'member', null, now());
  const status = await mark(true, { ...f.headers, cookie: 'workspace=' + f.s.newSession(other) });
  expect(status).toBeGreaterThanOrEqual(400);
  expect(await employee()).toMatchObject({ markedUnread: false });
});

it('says which unread items reading would clear', async () => {
  const f = await fixture();
  const run = f.start();
  f.s.run("INSERT INTO decisions(id,run_id,user_id,state,data) VALUES(?,?,?,'pending','{}')", uid(), run.id, f.user.id);
  const w = (await f.app.inject({ url: '/api/workspace', headers: f.headers })).json();
  expect(w.employees[0]).toMatchObject({ attentionUnread: 1, attentionReadable: false, markedUnread: false });
});

it('clears the dot when a connection request is declined', async () => {
  const f = await fixture();
  const run = f.start('completed');
  const request = f.broker.request({ id: run.id, user_id: f.user.id, employee_id: f.agent.id, conversation_id: f.agent.dmId, message_id: run.request.id }, 'railway', 'read');
  await f.read();
  expect(await f.dot()).toBe(1);
  const declined = await f.app.inject({ method: 'POST', url: `/api/connections/${request.requestId}/decline`, headers: f.headers, payload: { block: false } });
  expect(declined.statusCode).toBe(200);
  expect(await f.dot()).toBe(0);
});
