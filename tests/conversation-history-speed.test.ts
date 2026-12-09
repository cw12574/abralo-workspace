import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('reads a reply’s steps through an index and sends history without run accounting', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'abralo-history-speed-'));
  roots.push(dir);
  const store = new Store(dir);
  const owner = store.createOwner('Owner');
  const agent = store.createEmployee(owner.id, { name: 'Engineer', role: 'Engineering', harness: 'claude', model: '', cwd: '', instructions: '' });
  const request = store.addMessage(agent.dmId, owner.id, owner.name, 'human', 'Go');
  const runId = uid();
  const reply = store.addMessage(agent.dmId, agent.id, agent.name, 'agent', 'Done', null, [], runId);
  store.run(
    'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key,usage,native_session) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    runId, agent.dmId, owner.id, agent.id, request.id, reply.id, 'completed', now(), now(), uid(), '{"tokens":{"input":5}}', 'session',
  );
  store.run('INSERT INTO activities(id,run_id,data) VALUES(?,?,?)', uid(), runId, JSON.stringify({ type: 'tool', title: 'Read', detail: 'x' }));
  const plan = store.all(
    "EXPLAIN QUERY PLAN SELECT data FROM activities WHERE run_id=? AND COALESCE(json_extract(data,'$.messageId'),?)=?",
    runId, reply.id, reply.id,
  ) as any[];
  expect(plan.map((row) => row.detail).join(' ')).toContain('USING INDEX activity_run');

  const { app } = await createApp(store);
  const headers = { host: '127.0.0.1', cookie: 'workspace=' + store.newSession(owner.id), 'x-workspace-request': '1' };
  try {
    const history = (await app.inject({ method: 'GET', url: `/api/conversations/${agent.dmId}/messages?activity=summary`, headers })).json();
    expect(history.messages.find((m: any) => m.id === reply.id).activity).toEqual([
      expect.objectContaining({ title: 'Read', hasDetail: true }),
    ]);
    expect(history.runs[0]).toMatchObject({ id: runId, state: 'completed' });
    for (const field of ['usage', 'native_session', 'context_key']) expect(history.runs[0]).not.toHaveProperty(field);
  } finally {
    await app.close();
  }
});
