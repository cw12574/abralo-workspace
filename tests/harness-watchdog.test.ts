import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

vi.setConfig({ testTimeout: 30000 });
const cleanups: (() => any)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// An agent harness whose first run hangs, as a Claude Code start did after the
// computer woke: no session, no text, and nothing that ever ends it.
async function fixture(firstRun: (input: any) => Promise<void>) {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-watchdog-')));
  const user = s.createOwner('Chris');
  const agent = s.createEmployee(user.id, { name: 'Notebook 2', harness: 'claude', model: '', role: '', cwd: '', instructions: '' });
  const { app, supervisor } = await createApp(s);
  cleanups.push(() => s.close(), () => app.close());
  supervisor.harnessTimeouts = { start: 400, stop: 400 };
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  const runs: string[] = [];
  supervisor.adapters.claude = {
    info: async () => ({ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
    run: async (input: any) => {
      runs.push(input.id);
      if (runs.length === 1) return firstRun(input);
      input.emit({ type: 'session', data: { id: 'session-' + runs.length } });
      input.emit({ type: 'text', text: 'Here is the report.' });
      input.emit({ type: 'complete', data: { cancelled: false } });
    },
    steer: async () => false,
    dispose: async () => {},
  } as any;
  const send = async (text: string) =>
    (await app.inject({
      method: 'POST', url: `/api/conversations/${agent.dmId}/messages`, headers,
      payload: { text, key: uid(), attachments: [], recipients: [agent.id] },
    })).json();
  const run = (id: string) => s.one('SELECT state,error FROM runs WHERE id=?', id);
  return { s, supervisor, app, headers, send, runs, run };
}

it('frees the conversation when the agent never starts, and sends what was waiting', async () => {
  const f = await fixture(() => new Promise<void>(() => {}));
  await f.send('Routine: hourly report');
  await expect.poll(() => f.runs.length).toBe(1);
  // Chris writes while it looks like the agent is working.
  await f.send('Are you working?');
  await expect.poll(() => f.run(f.runs[0])?.state).toBe('interrupted');
  expect(f.run(f.runs[0]).error).toContain("didn't start");
  // The waiting message goes to a fresh run instead of staying stuck behind it.
  await expect.poll(() => f.runs.length).toBe(2);
  await expect.poll(() => f.run(f.runs[1])?.state).toBe('completed');
});

it('leaves a slow agent alone once it has started', async () => {
  const f = await fixture(async (input) => {
    input.emit({ type: 'session', data: { id: 'slow' } });
    await new Promise((r) => setTimeout(r, 900));
    input.emit({ type: 'text', text: 'Done, slowly.' });
    input.emit({ type: 'complete', data: { cancelled: false } });
  });
  await f.send('Take your time');
  await expect.poll(() => f.runs.length).toBe(1);
  await expect.poll(() => f.run(f.runs[0])?.state, { timeout: 5000 }).toBe('completed');
});

it('Stop always ends the task, even if the agent ignores it', async () => {
  const f = await fixture(async (input) => {
    input.emit({ type: 'session', data: { id: 'deaf' } });
    await new Promise<void>(() => {});
  });
  await f.send('Do something long');
  await expect.poll(() => f.runs.length).toBe(1);
  await expect.poll(() => f.run(f.runs[0])?.state).toBe('running');
  const stopped = await f.app.inject({ method: 'POST', url: `/api/runs/${f.runs[0]}/cancel`, headers: f.headers });
  expect(stopped.statusCode).toBeLessThan(300);
  await expect.poll(() => f.run(f.runs[0])?.state).toBe('cancelled');
});

it('releases a task the database calls running but no process is working on', async () => {
  const f = await fixture(async (input) => {
    input.emit({ type: 'session', data: { id: 'first' } });
    input.emit({ type: 'complete', data: { cancelled: false } });
  });
  await f.send('Routine: hourly report');
  await expect.poll(() => f.run(f.runs[0])?.state).toBe('completed');
  await expect.poll(() => f.supervisor.active.size).toBe(0);
  // What Notebook 2 was left with: a row stuck at running, owned by nothing.
  f.s.run("UPDATE runs SET state='running',updated_at='2026-01-01T00:00:00.000Z' WHERE id=?", f.runs[0]);
  f.supervisor.releaseOrphans();
  expect(f.run(f.runs[0])).toMatchObject({ state: 'interrupted' });
  expect(f.run(f.runs[0]).error).toContain('lost track');
  await f.send('Are you working?');
  await expect.poll(() => f.runs.length).toBe(2);
  await expect.poll(() => f.run(f.runs[1])?.state).toBe('completed');
});

it('leaves live and friend tasks alone', async () => {
  const f = await fixture(async (input) => {
    input.emit({ type: 'session', data: { id: 'live' } });
    await new Promise((r) => setTimeout(r, 1500));
    input.emit({ type: 'complete', data: { cancelled: false } });
  });
  await f.send('Long task');
  await expect.poll(() => f.run(f.runs[0])?.state).toBe('running');
  f.s.run("UPDATE runs SET updated_at='2026-01-01T00:00:00.000Z' WHERE id=?", f.runs[0]);
  f.supervisor.releaseOrphans();
  expect(f.run(f.runs[0]).state).toBe('running');
  const remote = uid();
  f.s.run(
    "INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) SELECT ?,conversation_id,NULL,user_id,employee_id,message_id,response_id,'running','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z',? FROM runs WHERE id=?",
    remote, 'remote:' + remote, f.runs[0],
  );
  f.supervisor.releaseOrphans();
  expect(f.run(remote).state).toBe('running');
});
