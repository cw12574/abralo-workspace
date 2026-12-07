import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

vi.setConfig({ testTimeout: 30000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// A stand-in agent that writes, works on a step, and waits until released.
async function fixture(canSteer = true) {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-mid-task-')));
  const user = s.createOwner('Chris');
  const agent = s.createEmployee(user.id, { name: 'Running Engineer', harness: 'claude', model: '', role: '', cwd: '', instructions: '' });
  const { app, supervisor } = await createApp(s);
  cleanups.push(() => s.close(), () => app.close());
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  const steered: string[] = [];
  let release: () => void = () => {};
  let live: any;
  const runs: string[] = [];
  supervisor.adapters.claude = {
    info: async () => ({ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
    run: async (input: any) => {
      live = input;
      runs.push(input.id);
      input.emit({ type: 'text', text: 'Pulling the live data.' });
      input.emit({ type: 'activity', id: 'bash-1', data: { type: 'tool', title: 'Bash', state: 'running' } });
      await new Promise<void>((resolve) => {
        release = resolve;
        input.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (input.signal.aborted) return input.emit({ type: 'complete', data: { cancelled: true } });
      input.emit({ type: 'activity', id: 'bash-2', data: { type: 'tool', title: 'Bash', state: 'complete' } });
      input.emit({ type: 'text', text: 'Reconnected and finished.' });
      input.emit({ type: 'complete', data: { cancelled: false } });
    },
    ...(canSteer ? { steer: async (_runId: string, text: string) => (steered.push(text), true) } : {}),
    dispose: async () => {},
  } as any;
  const send = async (text: string, threadId?: string) =>
    (await app.inject({
      method: 'POST', url: `/api/conversations/${agent.dmId}/messages`, headers,
      payload: { text, key: uid(), attachments: [], recipients: [agent.id], ...(threadId ? { threadId } : {}) },
    })).json();
  const running = () => expect.poll(() => s.one("SELECT state FROM runs WHERE state='running'")?.state).toBe('running');
  return { s, agent, app, headers, supervisor, steered, send, running, done: () => release(), runs, live: () => live };
}

it('gives a working agent a new message at its next step, without stopping it, and continues its reply below', async () => {
  const f = await fixture();
  await f.send('Pull the live data and measure both correlations.');
  await f.running();
  const runId = f.runs[0];
  const firstReply = f.s.one('SELECT response_id FROM runs WHERE id=?', runId).response_id;
  const nudge = await f.send('You can reconnect to Railway');
  expect(f.steered).toHaveLength(1);
  expect(f.steered[0]).toContain('You can reconnect to Railway');
  expect(f.s.one('SELECT state FROM runs WHERE id=?', runId).state).toBe('running');
  expect(f.s.one('SELECT status FROM outbox WHERE message_id=?', nudge.id).status).toBe('done');
  f.done();
  await expect.poll(() => f.s.one('SELECT state FROM runs WHERE id=?', runId).state).toBe('completed');
  // No second run: the message was handled inside the running task.
  await new Promise((r) => setTimeout(r, 300));
  expect(f.runs).toHaveLength(1);
  const replies = f.s.all("SELECT id,text,seq FROM messages WHERE run_id=? ORDER BY seq", runId);
  expect(replies.map((m: any) => m.text)).toEqual(['Pulling the live data.', 'Reconnected and finished.']);
  expect(f.s.one('SELECT response_id FROM runs WHERE id=?', runId).response_id).toBe(replies[1].id);
  expect(replies[0].id).toBe(firstReply);
  // The human message sits between the two parts of the reply.
  const human = f.s.one('SELECT seq FROM messages WHERE id=?', nudge.id).seq;
  expect(replies[0].seq < human && human < replies[1].seq).toBe(true);
  // Each part shows only its own steps.
  const shown = f.s.messages(f.agent.dmId).filter((m) => m.runId === runId);
  expect(shown[0].activity!.map((a: any) => a.id)).toEqual([`${runId}:bash-1`]);
  expect(shown[1].activity!.map((a: any) => a.id)).toEqual([`${runId}:bash-2`]);
});

it('falls back to stopping and restarting when the provider cannot take a message mid-task', async () => {
  const f = await fixture(false);
  await f.send('Pull the live data.');
  await f.running();
  const first = f.runs[0];
  await f.send('Actually, use last week only.');
  await expect.poll(() => f.s.one('SELECT state FROM runs WHERE id=?', first).state).toBe('cancelled');
  await expect.poll(() => f.runs.length).toBe(2);
});

it('queues a message for a different thread instead of mixing it into the running task', async () => {
  const f = await fixture();
  const root = await f.send('Pull the live data.');
  await f.running();
  await f.send('Separate question in a thread', root.id);
  expect(f.steered).toHaveLength(0);
  expect(f.s.one("SELECT state FROM runs WHERE id=?", f.runs[0]).state).toBe('running');
  f.done();
});
