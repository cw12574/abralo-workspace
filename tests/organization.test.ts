import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { plainLine } from '../apps/service/src/organization.js';

vi.setConfig({ testTimeout: 30000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60000).toISOString();

async function fixture() {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-org-')));
  const user = s.createOwner('Sam');
  const hire = (name: string) =>
    s.createEmployee(user.id, { name, harness: 'codex', model: '', role: name.split(' ').pop()!, cwd: '', instructions: '' });
  const { app } = await createApp(s);
  cleanups.push(() => s.close(), () => app.close());
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  const call = async (method: string, url: string, payload?: any) =>
    app.inject({ method: method as any, url: '/api' + url, headers, payload });
  /** A run from `request` in `dm`, ended `minutesAgo` or still in `state`. */
  const run = (
    e: any,
    request: { text: string; author?: string; kind?: string },
    reply: string,
    state: string,
    minutesAgo = 5,
  ) => {
    const q = s.addMessage(e.dmId, request.author || user.id, 'x', request.kind || 'human', request.text);
    const id = uid();
    const r = s.addMessage(e.dmId, e.id, e.name, 'agent', reply, null, [], id);
    s.run(
      'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id, e.dmId, null, user.id, e.id, q.id, r.id, state, at(minutesAgo + 2), at(minutesAgo), 'k',
    );
    if (['completed', 'failed'].includes(state))
      s.run('INSERT OR IGNORE INTO inbox VALUES(?,?,0,?)', user.id, r.id, now());
    return { id, request: q, reply: r };
  };
  return { s, user, hire, call, run, app };
}

it('shows each employee as working, waiting on you or idle, with what they last finished', async () => {
  const f = await fixture();
  const engineer = f.hire('Site Engineer');
  const writer = f.hire('Site Writer');
  const helper = f.hire('Helper');
  const { project } = (
    await f.call('POST', '/projects', { name: 'Site', source: { type: 'none' }, roles: [], move: [engineer.id, writer.id], harness: 'codex' })
  ).json();

  f.run(engineer, { text: 'Fix the footer' }, '## Done\n\nI fixed the **footer** links. Two were broken.', 'completed', 30);
  const working = f.run(engineer, { text: 'Build the pricing page' }, 'Starting.', 'running', 0);
  f.s.run('INSERT INTO activities VALUES(?,?,?)', uid(), working.id, JSON.stringify({ type: 'command', title: 'pnpm test', label: 'Running tests' }));
  const asking = f.run(writer, { text: 'Draft the launch post' }, '', 'waiting_permission', 0);
  f.s.run(
    'INSERT INTO decisions(id,run_id,user_id,state,data) VALUES(?,?,?,?,?)',
    uid(), asking.id, f.user.id, 'pending', JSON.stringify({ kind: 'permission', title: 'Bash', detail: { command: 'git push origin main' } }),
  );

  const org = (await f.call('GET', '/organization')).json();
  const byName = (name: string) => org.employees.find((e: any) => e.name === name);
  expect(byName('Site Engineer')).toMatchObject({
    state: 'working',
    projectId: project.id,
    now: { text: 'Build the pricing page', step: 'Running tests', kind: 'request' },
    last: { text: 'I fixed the footer links. Two were broken.', unread: true },
  });
  expect(byName('Site Writer')).toMatchObject({ state: 'waiting', projectId: project.id });
  expect(byName('Helper')).toMatchObject({ state: 'idle', projectId: null, now: null, last: null });
  expect(org.waiting).toEqual([
    expect.objectContaining({ kind: 'decision', title: 'Run git push origin main', employeeName: 'Site Writer', conversationId: writer.dmId }),
  ]);
  expect(helper.dmId).toBe(byName('Helper').dmId);
});

it('lists what finished since the last visit, including routines and watches', async () => {
  const f = await fixture();
  const ops = f.hire('Ops');
  f.run(ops, { text: 'Old work' }, 'Finished long ago.', 'completed', 600);
  await f.call('POST', '/organization/visited');
  const visit = (await f.call('GET', '/organization')).json().since;

  // After the visit: a reply, a routine run, a failed run and a quiet check.
  f.s.set('organization.visited.' + f.user.id, at(120));
  f.run(ops, { text: 'Check the invoices' }, 'All 14 invoices are paid.', 'completed', 60);
  f.run(ops, { text: 'Routine: Morning numbers\n\nPost the sign-ups.', author: 'workspace', kind: 'system' }, 'Sign-ups: 42 yesterday.', 'completed', 30);
  f.run(ops, { text: 'Deploy' }, 'Partial', 'failed', 10);
  const quiet = f.run(ops, { text: 'Quiet check: Status page', author: 'workspace', kind: 'system' }, 'nothing', 'completed', 5);
  f.s.set('watch.message.' + quiet.request.id, 'w1');

  const org = (await f.call('GET', '/organization')).json();
  expect(Date.parse(org.since)).toBeLessThan(Date.parse(visit));
  expect(org.away.map((a: any) => [a.kind, a.title, a.text])).toEqual([
    ['request', 'Deploy', 'Stopped with a problem'],
    ['routine', 'Morning numbers', 'Sign-ups: 42 yesterday.'],
    ['request', 'Check the invoices', 'All 14 invoices are paid.'],
  ]);
  // Passing the first visit's time keeps the list steady while the screen is open.
  const steady = (await f.call('GET', '/organization?since=' + encodeURIComponent(at(45)))).json();
  expect(steady.away.map((a: any) => a.title)).toEqual(['Deploy', 'Morning numbers']);
});

it('counts quiet watches that found nothing, and lists ones that did', async () => {
  const f = await fixture();
  const ops = f.hire('Ops');
  await f.call('POST', '/organization/visited');
  f.s.set('organization.visited.' + f.user.id, at(60));
  const watch = (name: string, state: any) => {
    const id = uid();
    f.s.run('INSERT INTO schedules VALUES(?,?,?,?,?,?,?,1)', id, f.user.id, ops.dmId, ops.id, 'watch', at(-60), null);
    f.s.run(
      "INSERT INTO routines VALUES(?,?,'page_watch','{}','UTC','{}',?,?)",
      id, name, JSON.stringify({ lastAt: at(5), ...state }), at(100),
    );
  };
  watch('Price', { lastResult: 'No change' });
  watch('Stock', { lastResult: 'No change' });
  watch('Tickets', { lastResult: 'Could not check: timed out' });
  const org = (await f.call('GET', '/organization')).json();
  expect(org.quietChecks).toBe(2);
  expect(org.away).toEqual([expect.objectContaining({ kind: 'watch', title: 'Tickets', failed: true })]);
});

it('shows hand-offs between employees with their state', async () => {
  const f = await fixture();
  const marketing = f.hire('Marketing');
  const engineer = f.hire('Engineer');
  const parent = f.run(marketing, { text: 'Launch the pricing page' }, 'Asking Engineer.', 'running', 0);
  const brief = f.s.addMessage(engineer.dmId, marketing.id, marketing.name, 'agent', `@${engineer.name} — Build the pricing page with three tiers`);
  // Held, so the test's supervisor does not start it before we look.
  f.s.run('INSERT INTO outbox VALUES(?,?,?,?,?,?)', uid(), brief.id, engineer.id, f.user.id, 'held', now());
  f.s.set('delegation.parent.' + brief.id, { runId: parent.id, employeeId: marketing.id });
  f.s.set('delegation.lineage.' + brief.id, [marketing.id, engineer.id]);

  let org = (await f.call('GET', '/organization')).json();
  expect(org.handoffs).toEqual([
    expect.objectContaining({
      from: { id: marketing.id, name: 'Marketing' },
      to: { id: engineer.id, name: 'Engineer' },
      chain: ['Marketing', 'Engineer'],
      task: 'Build the pricing page with three tiers',
      state: 'queued',
      conversationId: engineer.dmId,
    }),
  ]);

  // The engineer picks it up, finishes, and the result goes back.
  f.s.run("UPDATE outbox SET status='done' WHERE message_id=?", brief.id);
  const reply = f.s.addMessage(engineer.dmId, engineer.id, engineer.name, 'agent', 'Built it.');
  const runId = uid();
  f.s.run(
    'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    runId, engineer.dmId, null, f.user.id, engineer.id, brief.id, reply.id, 'running', now(), now(), 'k',
  );
  org = (await f.call('GET', '/organization')).json();
  expect(org.handoffs[0].state).toBe('working');
  expect(org.employees.find((e: any) => e.id === engineer.id).now).toMatchObject({ kind: 'handoff', text: 'Build the pricing page with three tiers' });
  f.s.transition(runId, 'completed');
  f.s.set(`delegation.returned.${brief.id}.${engineer.id}`, 'm');
  org = (await f.call('GET', '/organization')).json();
  expect(org.handoffs[0]).toMatchObject({ state: 'done', returned: true });
});

it('keeps other people’s employees out', async () => {
  const f = await fixture();
  f.hire('Mine');
  const other = f.s.createOwner('Other');
  f.s.createEmployee(other.id, { name: 'Theirs', harness: 'codex', model: '', role: '', cwd: '', instructions: '' });
  const org = (await f.call('GET', '/organization')).json();
  expect(org.employees.map((e: any) => e.name)).toEqual(['Mine']);
  expect((await f.app.inject({ url: '/api/organization' })).statusCode).toBe(401);
});

it('reduces a reply to one plain line', () => {
  expect(plainLine('# Heading\n\nbody')).toBe('body');
  expect(plainLine('**Summary**\nAll good.')).toBe('All good.');
  expect(plainLine('## Only a heading')).toBe('Only a heading');
  expect(plainLine('@Engineer — Build **it** [here](http://x)')).toBe('Build it here');
  expect(plainLine('```\ncode\n```\nAfter the code.')).toBe('After the code.');
  expect(plainLine('A'.repeat(50) + '. ' + 'b '.repeat(100))).toBe('A'.repeat(50) + '.');
  expect(plainLine('word '.repeat(60)).endsWith('…')).toBe(true);
  expect(plainLine(null)).toBe('');
});
