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

// A stand-in for any agent harness that says it has finished, then carries on.
async function fixture() {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-live-session-')));
  const user = s.createOwner('Chris');
  const agent = s.createEmployee(user.id, { name: 'Pippin', harness: 'codex', model: '', role: '', cwd: '', instructions: '' });
  const { app, supervisor } = await createApp(s);
  cleanups.push(() => s.close(), () => app.close());
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  const runs: string[] = [];
  const steered: string[] = [];
  const gates: (() => void)[] = [];
  const gate = () => new Promise<void>((resolve) => gates.push(resolve));
  const release = async () => {
    await expect.poll(() => gates.length).toBeGreaterThan(0);
    gates.shift()!();
  };
  supervisor.adapters.codex = {
    info: async () => ({ harness: 'codex', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
    run: async (input: any) => {
      runs.push(input.id);
      input.emit({ type: 'text', text: 'Picking up where I left off.' });
      input.emit({ type: 'complete', data: { cancelled: false } });
      // ...but the agent process keeps going, quietly at first.
      await gate();
      input.emit({ type: 'activity', id: 'tests', data: { type: 'tool', title: 'Run the tests', state: 'complete' } });
      input.emit({ type: 'text', text: 'All 223 tests pass.' });
      await gate();
    },
    steer: async (_runId: string, text: string) => (steered.push(text), true),
    dispose: async () => {},
  } as any;
  const send = async (text: string) =>
    (await app.inject({
      method: 'POST', url: `/api/conversations/${agent.dmId}/messages`, headers,
      payload: { text, key: uid(), attachments: [], recipients: [agent.id] },
    })).json();
  const state = (id: string) => s.one('SELECT state FROM runs WHERE id=?', id)?.state;
  return { s, agent, send, runs, steered, release, state };
}

it('sends a message to the still-running agent instead of starting a second one', async () => {
  const f = await fixture();
  await f.send('Execute the plan.');
  await expect.poll(() => f.runs.length).toBe(1);
  await expect.poll(() => f.state(f.runs[0])).toBe('completed');
  // The human thinks it stopped and says so; the agent process is still alive.
  await f.send('Please continue');
  await expect.poll(() => f.steered.length).toBe(1);
  expect(f.steered[0]).toContain('Please continue');
  expect(f.state(f.runs[0])).toBe('running');
  await f.release();
  await f.release();
  await expect.poll(() => f.state(f.runs[0])).toBe('completed');
  await new Promise((r) => setTimeout(r, 300));
  expect(f.runs).toHaveLength(1);
});

it('reopens a task whose agent keeps working after saying it was done, then closes it again', async () => {
  const f = await fixture();
  await f.send('Execute the plan.');
  await expect.poll(() => f.runs.length).toBe(1);
  await expect.poll(() => f.state(f.runs[0])).toBe('completed');
  await f.release();
  // Late work reopens the task and appears as a new reply below.
  await expect.poll(() => f.state(f.runs[0])).toBe('running');
  await expect
    .poll(() => f.s.all('SELECT text FROM messages WHERE run_id=? ORDER BY seq', f.runs[0]).map((m: any) => m.text))
    .toEqual(['Picking up where I left off.', 'All 223 tests pass.']);
  await f.release();
  await expect.poll(() => f.state(f.runs[0])).toBe('completed');
});
