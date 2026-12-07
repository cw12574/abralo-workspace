import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'workspace-message-resend-'));
  const s = new Store(dir);
  const user = s.createOwner('Chris');
  const agent = s.createEmployee(user.id, {
    name: 'Engineer',
    harness: 'codex',
    model: '',
    role: '',
    cwd: '',
    instructions: '',
  });
  const { app, supervisor } = await createApp(s);
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  cleanups.push(() => s.close());
  cleanups.push(() => app.close());
  const prompts: { prompt: string; sessionId?: string }[] = [];
  let hold: ((signal: AbortSignal) => Promise<void>) | undefined;
  supervisor.adapters.codex = {
    info: async () => ({}) as any,
    dispose: async () => {},
    run: async (input: any) => {
      prompts.push({ prompt: input.prompt, sessionId: input.sessionId });
      input.emit({ type: 'session', data: { id: 'session-' + prompts.length } });
      if (hold) {
        const wait = hold;
        hold = undefined;
        input.emit({ type: 'text', text: 'Partial draft' });
        await wait(input.signal);
        input.emit({ type: 'complete', data: { cancelled: true } });
        return;
      }
      const request = input.prompt.split('Current request:\n').at(-1).split('\n')[0];
      input.emit({ type: 'text', text: 'Reply to: ' + request });
      input.emit({ type: 'complete' });
    },
  } as any;
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await supervisor.dispatch();
      await Promise.all([...supervisor.inflight]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (!s.one("SELECT 1 FROM outbox WHERE status IN ('pending','new','claimed')")) return;
    }
  };
  const send = async (text: string) => {
    const res = await app.inject({
      method: 'POST',
      url: `/api/conversations/${agent.dmId}/messages`,
      headers,
      payload: { text, key: uid(), recipients: [agent.id] },
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  };
  const shown = async () =>
    (await app.inject({ url: `/api/conversations/${agent.dmId}/messages`, headers }))
      .json()
      .messages.map((m: any) => m.text);
  return {
    s,
    user,
    agent,
    app,
    supervisor,
    headers,
    prompts,
    settle,
    send,
    shown,
    holdNextRun: (fn: (signal: AbortSignal) => Promise<void>) => (hold = fn),
  };
}

it('reruns from an edited message and keeps every version switchable', async () => {
  const f = await fixture();
  const first = await f.send('Plan a trip to Rome');
  await f.settle();
  await f.send('And book hotels');
  await f.settle();
  expect(await f.shown()).toEqual([
    'Plan a trip to Rome',
    'Reply to: Plan a trip to Rome',
    'And book hotels',
    'Reply to: And book hotels',
  ]);
  // A normal follow-up continues the agent's existing session.
  expect(f.prompts[1].sessionId).toBe('session-1');

  const preview = await f.app.inject({
    url: `/api/messages/${first.id}/resend-preview`,
    headers: f.headers,
  });
  expect(preview.json()).toMatchObject({ running: false, laterMessages: 3 });

  const resent = await f.app.inject({
    method: 'PATCH',
    url: `/api/messages/${first.id}`,
    headers: f.headers,
    payload: { text: 'Plan a trip to Paris', resend: true },
  });
  expect(resent.statusCode).toBe(200);
  expect(resent.json()).toMatchObject({ version: 2, versionCount: 2, resendable: true });
  await f.settle();
  expect(await f.shown()).toEqual(['Plan a trip to Paris', 'Reply to: Plan a trip to Paris']);
  // The rerun starts a fresh session from the conversation as it was at the edited message.
  const rerun = f.prompts[2];
  expect(rerun.sessionId).toBeUndefined();
  expect(rerun.prompt).toContain('Plan a trip to Paris');
  expect(rerun.prompt).toContain('Previous wording:\nPlan a trip to Rome');
  expect(rerun.prompt).not.toContain('And book hotels');

  const toFirst = await f.app.inject({
    method: 'PUT',
    url: `/api/messages/${first.id}/version`,
    headers: f.headers,
    payload: { version: 1 },
  });
  expect(toFirst.statusCode).toBe(200);
  expect(toFirst.json()).toMatchObject({ text: 'Plan a trip to Rome', version: 1 });
  expect(await f.shown()).toEqual([
    'Plan a trip to Rome',
    'Reply to: Plan a trip to Rome',
    'And book hotels',
    'Reply to: And book hotels',
  ]);

  // Continuing in the earlier version stays in that version and starts a fresh session.
  await f.send('Add a museum day');
  await f.settle();
  expect(f.prompts[3].sessionId).toBeUndefined();
  expect(f.prompts[3].prompt).toContain('And book hotels');
  expect(f.prompts[3].prompt).not.toContain('Paris');
  await f.app.inject({
    method: 'PUT',
    url: `/api/messages/${first.id}/version`,
    headers: f.headers,
    payload: { version: 2 },
  });
  expect(await f.shown()).toEqual(['Plan a trip to Paris', 'Reply to: Plan a trip to Paris']);
  // Hidden replies are not offered to agents reading the conversation or in search.
  const search = await f.app.inject({ url: '/api/search?q=hotels', headers: f.headers });
  expect(search.statusCode).toBe(200);
  expect(JSON.stringify(search.json())).not.toContain('Reply to: And book hotels');
  await f.app.inject({
    method: 'PUT',
    url: `/api/messages/${first.id}/version`,
    headers: f.headers,
    payload: { version: 1 },
  });
  const earlier = await f.app.inject({ url: '/api/search?q=hotels', headers: f.headers });
  expect(JSON.stringify(earlier.json())).toContain('Reply to: And book hotels');
});

it('stops a reply in progress before rerunning, and never runs the old wording twice', async () => {
  const f = await fixture();
  let aborted = false;
  f.holdNextRun(
    (signal) =>
      new Promise((resolve) =>
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        }),
      ),
  );
  const first = await f.send('Write the launch post');
  void f.supervisor.dispatch();
  for (let i = 0; i < 50 && !f.supervisor.active.size; i++)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(f.supervisor.active.size).toBe(1);
  const preview = await f.app.inject({
    url: `/api/messages/${first.id}/resend-preview`,
    headers: f.headers,
  });
  expect(preview.json().running).toBe(true);
  const res = await f.app.inject({
    method: 'PATCH',
    url: `/api/messages/${first.id}`,
    headers: f.headers,
    payload: { text: 'Write the launch email', resend: true },
  });
  expect(res.statusCode).toBe(200);
  await f.settle();
  expect(aborted).toBe(true);
  expect(f.prompts).toHaveLength(2);
  expect(f.prompts[1].prompt).toContain('Write the launch email');
  expect(await f.shown()).toEqual(['Write the launch email', 'Reply to: Write the launch email']);
  const runs = f.s.all('SELECT state FROM runs ORDER BY created_at');
  expect(runs.map((r) => r.state)).toEqual(['cancelled', 'completed']);
  expect(f.s.one('SELECT status FROM outbox WHERE message_id=?', first.id).status).toBe('done');
  // The stopped reply is hidden and does not notify anyone.
  expect(
    f.s.one('SELECT 1 FROM inbox i JOIN messages m ON m.id=i.message_id WHERE m.superseded=1'),
  ).toBeUndefined();
  expect(f.s.one("SELECT superseded FROM messages WHERE text='Partial draft'").superseded).toBe(1);
});

it('tells the author and the agent what the earlier version already did', async () => {
  const f = await fixture();
  const first = await f.send('Set up the website service');
  await f.settle();
  const run = f.s.one('SELECT * FROM runs WHERE message_id=?', first.id);
  f.s.run(
    'INSERT INTO activities VALUES(?,?,?)',
    run.id + ':final-diff',
    run.id,
    JSON.stringify({
      id: run.id + ':final-diff',
      type: 'diff',
      title: 'Code changes',
      detail: 'diff --git a/site/config.ts b/site/config.ts\n+export const ok = true;\n',
      state: 'complete',
      time: now(),
    }),
  );
  const connection = uid();
  f.s.run(
    'INSERT INTO connections VALUES(?,?,?,?,?,?)',
    connection,
    f.user.id,
    'railway',
    'Railway',
    'ready',
    JSON.stringify({ tools: [] }),
  );
  const action = (tool: string, state: string) => {
    const id = uid();
    f.s.run(
      'INSERT INTO connection_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      id,
      f.user.id,
      f.agent.id,
      f.agent.dmId,
      uid(),
      run.id,
      connection,
      uid(),
      tool,
      '{}',
      state,
      null,
      now(),
      now(),
    );
    return id;
  };
  action('create_service', 'succeeded');
  const waiting = action('create_domain', 'awaiting_approval');
  const preview = (
    await f.app.inject({ url: `/api/messages/${first.id}/resend-preview`, headers: f.headers })
  ).json();
  expect(preview.done).toEqual(['Changed 1 file (site/config.ts)', 'Railway: Create service']);
  expect(preview.pending).toEqual(['Railway: Create domain']);

  await f.app.inject({
    method: 'PATCH',
    url: `/api/messages/${first.id}`,
    headers: f.headers,
    payload: { text: 'Set up the website service on the EU region', resend: true },
  });
  await f.settle();
  // An approval left over from the old wording can no longer be approved by accident.
  expect(f.s.one('SELECT state FROM connection_actions WHERE id=?', waiting).state).toBe(
    'declined',
  );
  const prompt = f.prompts[1].prompt;
  expect(prompt).toContain('resending did not undo it');
  expect(prompt).toContain('- Changed 1 file (site/config.ts)');
  expect(prompt).toContain('- Railway: Create service');
  expect(prompt).toContain('- Railway: Create domain (declined, not run)');
  // Cards from the replaced reply no longer show in the conversation.
  const cards = (
    await f.app.inject({
      url: `/api/connection-actions?conversationId=${f.agent.dmId}`,
      headers: f.headers,
    })
  ).json();
  expect(cards).toEqual([]);
});

it('keeps plain edits for typo fixes and messages that did not go to an agent', async () => {
  const f = await fixture();
  const first = await f.send('Summarise teh notes');
  await f.settle();
  const saved = await f.app.inject({
    method: 'PATCH',
    url: `/api/messages/${first.id}`,
    headers: f.headers,
    payload: { text: 'Summarise the notes' },
  });
  expect(saved.json()).toMatchObject({ text: 'Summarise the notes', resendable: true });
  expect(saved.json().version).toBeUndefined();
  await f.settle();
  expect(f.prompts).toHaveLength(1);
  expect(await f.shown()).toEqual(['Summarise the notes', 'Reply to: Summarise teh notes']);

  // A note added without sending it to the agent can only be saved.
  const note = f.s.addMessage(f.agent.dmId, f.user.id, f.user.name, 'human', 'Just a note');
  expect(note.resendable).toBeUndefined();
  const refused = await f.app.inject({
    method: 'PATCH',
    url: `/api/messages/${note.id}`,
    headers: f.headers,
    payload: { text: 'Just a note, edited', resend: true },
  });
  expect(refused.statusCode).toBe(400);

  // Only the author can resend or switch versions.
  const other = f.s.createOwner('Ada');
  f.s.run('INSERT INTO members(conversation_id,user_id) VALUES(?,?)', f.agent.dmId, other.id);
  const otherHeaders = { cookie: 'workspace=' + f.s.newSession(other.id), 'x-workspace-request': '1' };
  const denied = await f.app.inject({
    method: 'PATCH',
    url: `/api/messages/${first.id}`,
    headers: otherHeaders,
    payload: { text: 'Something else', resend: true },
  });
  expect(denied.statusCode).toBe(403);

  // Fixing a typo in the shown version after resending keeps the saved copy in step.
  await f.app.inject({
    method: 'PATCH',
    url: `/api/messages/${first.id}`,
    headers: f.headers,
    payload: { text: 'Summarise the meeting notes', resend: true },
  });
  await f.settle();
  await f.app.inject({
    method: 'PATCH',
    url: `/api/messages/${first.id}`,
    headers: f.headers,
    payload: { text: 'Summarise the meeting notes briefly' },
  });
  await f.app.inject({
    method: 'PUT',
    url: `/api/messages/${first.id}/version`,
    headers: f.headers,
    payload: { version: 1 },
  });
  const back = await f.app.inject({
    method: 'PUT',
    url: `/api/messages/${first.id}/version`,
    headers: f.headers,
    payload: { version: 2 },
  });
  expect(back.json().text).toBe('Summarise the meeting notes briefly');
});
