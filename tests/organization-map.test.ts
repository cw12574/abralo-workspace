import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { migrateHandoffs, recordHandoff, recordReturn, rootOf } from '../apps/service/src/handoffs.js';

vi.setConfig({ testTimeout: 30000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60000).toISOString();

async function fixture() {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-map-')));
  const user = s.createOwner('Sam');
  const hire = (name: string, owner = user.id) =>
    s.createEmployee(owner, { name, harness: 'codex', model: '', role: name, cwd: '', instructions: '' });
  const { app } = await createApp(s);
  cleanups.push(() => s.close(), () => app.close());
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  const map = async () =>
    (await app.inject({ method: 'GET', url: '/api/organization?map=1', headers })).json().map;
  /** A run of `e` on message `q`, started and ended `minutesAgo`. */
  const run = (e: any, q: any, reply: string, state: string, minutesAgo: number, userId = user.id, startedAgo = minutesAgo + 1) => {
    const id = uid();
    const r = s.addMessage(e.dmId, e.id, e.name, 'agent', reply, null, [], id);
    s.run(
      'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id, e.dmId, null, userId, e.id, q.id, r.id, state, at(startedAgo), at(minutesAgo), 'k',
    );
    return { id, reply: r };
  };
  return { s, user, hire, map, run, app };
}

it('ties every step of one piece of work to the request that started it', async () => {
  const f = await fixture();
  const marketing = f.hire('Marketing');
  const engineer = f.hire('Engineer');

  // Sam asks Marketing; Marketing hands a brief to Engineer, who sends the result back.
  const ask = f.s.addMessage(marketing.dmId, f.user.id, 'Sam', 'human', 'Launch the pricing page');
  const parent = f.run(marketing, ask, 'The page is live.', 'completed', 1, f.user.id, 10);
  const brief = f.s.addMessage(engineer.dmId, marketing.id, 'Marketing', 'agent', '@Engineer — Build the **pricing** page');
  recordHandoff(f.s, {
    id: brief.id, userId: f.user.id, parentRunId: parent.id, fromId: marketing.id, toId: engineer.id,
    conversationId: engineer.dmId, task: brief.text, purpose: 'execute', createdAt: at(8),
  });
  const work = f.run(engineer, brief, 'Built it.', 'completed', 6);
  const result = f.s.addMessage(marketing.dmId, engineer.id, 'Engineer', 'agent', 'Built it with three tiers.');
  recordReturn(f.s, brief.id, result.id, at(5));

  // Engineer needed Sam's approval on the way, and got it.
  const decision = uid();
  f.s.run("INSERT INTO decisions(id,run_id,user_id,state,data) VALUES(?,?,?,'pending',?)", decision, work.id, f.user.id,
    JSON.stringify({ kind: 'permission', title: 'Run the deploy script' }));
  f.s.run("UPDATE decisions SET state='resolved',resolution=? WHERE id=?", JSON.stringify({ allow: true }), decision);

  // The result coming back belongs to the same piece of work, and so does a further hand-off made from it.
  expect(rootOf(f.s, result.id)).toBe(ask.id);

  const m = await f.map();
  expect(m.steps.map((s: any) => [s.kind, s.from, s.to])).toEqual([
    ['ask', f.user.id, marketing.id],
    ['handoff', marketing.id, engineer.id],
    ['return', engineer.id, marketing.id],
    ['reply', marketing.id, f.user.id],
    ['wait', engineer.id, f.user.id],
    ['decide', f.user.id, engineer.id],
  ]);
  expect(new Set(m.steps.map((s: any) => s.rootId))).toEqual(new Set([ask.id]));
  expect(m.steps.find((s: any) => s.kind === 'handoff').text).toBe('Build the pricing page');
  expect(m.steps.find((s: any) => s.kind === 'wait').text).toBe('Run the deploy script');
  expect(m.steps.find((s: any) => s.kind === 'decide').text).toBe('Approved');
  expect(m.titles[ask.id]).toBe('Launch the pricing page');
  expect(m.people).toEqual([{ id: f.user.id, name: 'Sam', you: true }]);
});

it('shows who is working on which piece of work right now', async () => {
  const f = await fixture();
  const writer = f.hire('Writer');
  const ask = f.s.addMessage(writer.dmId, f.user.id, 'Sam', 'human', 'Draft the launch post');
  f.run(writer, ask, 'Drafting…', 'running', 0);
  const m = await f.map();
  expect(m.working).toEqual({ [writer.id]: ask.id });
  expect(m.titles[ask.id]).toBe('Draft the launch post');
});

it('stamps when a decision was asked for and when it was settled', async () => {
  const f = await fixture();
  const e = f.hire('Ops');
  const ask = f.s.addMessage(e.dmId, f.user.id, 'Sam', 'human', 'Check it');
  const r = f.run(e, ask, '…', 'running', 0);
  const id = uid();
  f.s.run("INSERT INTO decisions(id,run_id,user_id,state,data) VALUES(?,?,?,'pending','{}')", id, r.id, f.user.id);
  let d = f.s.one('SELECT created_at,settled_at FROM decisions WHERE id=?', id);
  expect(Date.parse(d.created_at)).toBeGreaterThan(Date.now() - 5000);
  expect(d.settled_at).toBeNull();
  f.s.run("UPDATE decisions SET state='executing' WHERE id=?", id);
  expect(f.s.one('SELECT settled_at FROM decisions WHERE id=?', id).settled_at).toBeNull();
  f.s.run("UPDATE decisions SET state='resolved' WHERE id=?", id);
  d = f.s.one('SELECT created_at,settled_at FROM decisions WHERE id=?', id);
  expect(d.settled_at >= d.created_at).toBe(true);
});

it('never shows another person’s work, people or agents', async () => {
  const f = await fixture();
  const mine = f.hire('Mine');
  const other = f.s.createOwner('Maya');
  const theirs = f.hire('Theirs', other.id);
  const theirAsk = f.s.addMessage(theirs.dmId, other.id, 'Maya', 'human', 'Secret plan');
  const theirRun = f.run(theirs, theirAsk, 'Secret reply', 'completed', 3, other.id);
  const theirBrief = f.s.addMessage(theirs.dmId, theirs.id, 'Theirs', 'agent', '@Theirs — Secret brief');
  recordHandoff(f.s, {
    id: theirBrief.id, userId: other.id, parentRunId: theirRun.id, fromId: theirs.id, toId: theirs.id,
    conversationId: theirs.dmId, task: 'Secret brief', purpose: 'execute', createdAt: at(2),
  });
  const myAsk = f.s.addMessage(mine.dmId, f.user.id, 'Sam', 'human', 'Mine to do');
  f.run(mine, myAsk, 'Done', 'completed', 1);

  const m = await f.map();
  const text = JSON.stringify(m);
  expect(text).not.toContain('Secret');
  expect(text).not.toContain(theirs.id);
  expect(text).not.toContain(other.id);
  expect(m.steps.map((s: any) => s.kind)).toEqual(['ask', 'reply']);
});

it('leaves the map out unless asked for, and keeps old work off it', async () => {
  const f = await fixture();
  const e = f.hire('Ops');
  const old = f.s.addMessage(e.dmId, f.user.id, 'Sam', 'human', 'Last week');
  f.run(e, old, 'Done', 'completed', 3 * 24 * 60);
  const m = await f.map();
  expect(m.steps).toEqual([]);
  const plain = await f.app.inject({
    method: 'GET',
    url: '/api/organization',
    headers: { cookie: 'workspace=' + f.s.newSession(f.user.id), 'x-workspace-request': '1' },
  });
  expect(plain.json().map).toBeUndefined();
});

it('fills hand-off records in from hand-offs made before they existed', async () => {
  const f = await fixture();
  const marketing = f.hire('Marketing');
  const engineer = f.hire('Engineer');
  const ask = f.s.addMessage(marketing.dmId, f.user.id, 'Sam', 'human', 'Ship it');
  const parent = f.run(marketing, ask, '…', 'completed', 10);
  const brief = f.s.addMessage(engineer.dmId, marketing.id, 'Marketing', 'agent', '@Engineer — Write the tests');
  f.s.run("INSERT INTO outbox VALUES(?,?,?,?,'done',?)", uid(), brief.id, engineer.id, f.user.id, now());
  f.s.set('delegation.parent.' + brief.id, { runId: parent.id, employeeId: marketing.id });
  // The per-recipient copy the supervisor also writes is not a second hand-off.
  f.s.set(`delegation.parent.${brief.id}.${engineer.id}`, { runId: parent.id, employeeId: marketing.id });
  f.s.set('delegation.purpose.' + brief.id, 'review');
  const result = f.s.addMessage(marketing.dmId, engineer.id, 'Engineer', 'agent', 'Tests written.');
  f.s.set(`delegation.returned.${brief.id}.${engineer.id}`, result.id);

  f.s.run("DELETE FROM settings WHERE key='migration.handoffs'");
  migrateHandoffs(f.s);
  migrateHandoffs(f.s); // runs once
  expect(f.s.all('SELECT * FROM handoffs')).toEqual([
    expect.objectContaining({
      id: brief.id,
      user_id: f.user.id,
      root_id: ask.id,
      from_id: marketing.id,
      to_id: engineer.id,
      task: 'Write the tests',
      purpose: 'review',
      result_message_id: result.id,
    }),
  ]);
});

it('follows one piece of work however old, only for people in its conversation', async () => {
  const f = await fixture();
  const marketing = f.hire('Marketing');
  const engineer = f.hire('Engineer');
  // Three days ago: too old for the map's trails, still worth following.
  const ask = f.s.addMessage(marketing.dmId, f.user.id, 'Sam', 'human', 'Plan the launch');
  const parent = f.run(marketing, ask, 'Planned.', 'completed', 3 * 24 * 60, f.user.id, 3 * 24 * 60 + 30);
  const brief = f.s.addMessage(engineer.dmId, marketing.id, 'Marketing', 'agent', '@Engineer — Build the page');
  recordHandoff(f.s, {
    id: brief.id, userId: f.user.id, parentRunId: parent.id, fromId: marketing.id, toId: engineer.id,
    conversationId: engineer.dmId, task: brief.text, purpose: 'execute', createdAt: at(3 * 24 * 60 + 20),
  });
  const { id: work } = f.run(engineer, brief, 'Built.', 'completed', 3 * 24 * 60 + 5, f.user.id, 3 * 24 * 60 + 19);
  const result = f.s.addMessage(marketing.dmId, engineer.id, 'Engineer', 'agent', 'Built it.');
  recordReturn(f.s, brief.id, result.id, at(3 * 24 * 60 + 5));
  const decision = uid();
  f.s.run("INSERT INTO decisions(id,run_id,user_id,state,data,created_at,settled_at) VALUES(?,?,?,'resolved','{}',?,?)",
    decision, work, f.user.id, at(3 * 24 * 60 + 10), at(3 * 24 * 60 + 8));

  const headers = { cookie: 'workspace=' + f.s.newSession(f.user.id), 'x-workspace-request': '1' };
  // From the returned result, the brief or the request: the same piece of work.
  for (const id of [result.id, brief.id, ask.id]) {
    const res = await f.app.inject({ method: 'GET', url: '/api/organization/work?message=' + id, headers });
    expect(res.json().rootId).toBe(ask.id);
    expect(res.json().title).toBe('Plan the launch');
    expect(res.json().steps.map((s: any) => s.kind)).toEqual(['ask', 'handoff', 'wait', 'decide', 'return', 'reply']);
  }

  const other = f.s.createOwner('Maya');
  const theirs = f.s.createEmployee(other.id, { name: 'Theirs', harness: 'codex', model: '', role: '', cwd: '', instructions: '' });
  const secret = f.s.addMessage(theirs.dmId, other.id, 'Maya', 'human', 'Secret');
  const denied = await f.app.inject({ method: 'GET', url: '/api/organization/work?message=' + secret.id, headers });
  expect(denied.statusCode).toBe(404);
  expect(denied.body).not.toContain('Secret');
});
