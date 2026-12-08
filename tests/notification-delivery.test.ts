import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { registerNotifications } from '../apps/service/src/notifications.js';
import { sendNativeNotification } from '../apps/service/src/native-notifications.js';

vi.mock('../apps/service/src/native-notifications.js', () => ({
  nativeNotificationsAvailable: () => true,
  prepareNativeNotifications: async () => {},
  sendNativeNotification: vi.fn(async () => {}),
}));

let s: Store;
let app: ReturnType<typeof Fastify>;
let owner: any;
let employee: any;
let conversationId: string;
const live = new Set<string>();
beforeEach(async () => {
  vi.mocked(sendNativeNotification).mockReset().mockResolvedValue();
  s = new Store(mkdtempSync(join(tmpdir(), 'abralo-alerts-')));
  owner = s.createOwner('Owner');
  employee = s.createEmployee(owner.id, {
    name: 'Agent',
    harness: 'codex',
    model: '',
    cwd: '',
    role: '',
    instructions: '',
  });
  conversationId = employee.dmId;
  app = Fastify();
  app.addHook('onRequest', async (req: FastifyRequest) => {
    (req as any).user = owner;
  });
  live.clear();
  await registerNotifications(app, s, (runId) => live.has(runId));
  await app.ready();
  // Only delivery delays are faked; Fastify's request lifecycle uses real microtasks.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(async () => {
  await app.close();
  await Promise.resolve();
  s.close();
  vi.useRealTimers();
});

function finish(state = 'completed', running = false) {
  const request = s.addMessage(conversationId, owner.id, owner.name, 'human', 'Please work');
  const runId = uid();
  const response = s.addMessage(
    conversationId,
    employee.id,
    employee.name,
    'agent',
    '',
    null,
    [],
    runId,
  );
  s.run(
    'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
    runId,
    conversationId,
    owner.id,
    employee.id,
    request.id,
    response.id,
    'running',
    now(),
    now(),
    uid(),
  );
  if (running) live.add(runId);
  if (state === 'cancelled') s.transition(runId, 'cancelling');
  s.transition(runId, state as any);
  return response;
}

it.each(['completed', 'failed', 'provider_limited'])(
  'alerts the run owner for %s, including an empty conversation reply without a mention',
  async (state) => {
    finish(state);
    await vi.advanceTimersByTimeAsync(1600);
    expect(sendNativeNotification).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendNativeNotification).mock.calls[0][1].title).toBe('Agent');
  },
);

it.each(['cancelled', 'interrupted'])('stays silent for a %s turn', async (state) => {
  const response = finish(state);
  s.recordNotifications({ ...response, text: 'Partial reply' });
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).not.toHaveBeenCalled();
});

it('waits for the agent to stop before saying it finished, but still asks for approval at once', async () => {
  // The harness reports the reply as done, but the agent carries on (background work).
  const response = finish('completed', true);
  const run = s.one('SELECT * FROM runs WHERE response_id=?', response.id);
  s.run('INSERT INTO inbox VALUES(?,?,0,?)', owner.id, response.id, now());
  s.emit('notification.message', conversationId, { id: response.id, authorName: 'Agent', text: 'First part' }, owner.id);
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).not.toHaveBeenCalled();
  // It picks up again, then needs approval: that alert must not wait.
  s.run("UPDATE runs SET state='running' WHERE id=?", run.id);
  s.emit('run.changed', conversationId, { ...run, state: 'running', reopened: true });
  s.emit('decision.created', conversationId, { id: uid(), kind: 'permission' }, owner.id);
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).toHaveBeenCalledTimes(1);
  // Done again, still live: silent.
  s.transition(run.id, 'completed');
  s.set('run.sharedText.' + run.id, 'All done: the build passed.');
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).toHaveBeenCalledTimes(1);
  // The process ends: one alert, with the reply.
  live.delete(run.id);
  s.emit('run.stopped', conversationId, { id: run.id, runId: run.id }, owner.id);
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).toHaveBeenCalledTimes(2);
  expect(vi.mocked(sendNativeNotification).mock.calls[1][1]).toMatchObject({
    title: 'Agent',
    body: 'All done: the build passed.',
  });
});

it.each(['cancelled', 'interrupted'])('stays silent when a %s run stops', async (state) => {
  const response = finish(state, true);
  const run = s.one('SELECT * FROM runs WHERE response_id=?', response.id);
  live.delete(run.id);
  s.emit('run.stopped', conversationId, { id: run.id, runId: run.id }, owner.id);
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).not.toHaveBeenCalled();
});

it('keeps other direct messages unread without a desktop alert', async () => {
  // e.g. Chief of Staff receipts, delegated tasks, goal reports and handoffs.
  const posted = s.addMessage(conversationId, employee.id, employee.name, 'agent', 'Goal progress report');
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).not.toHaveBeenCalled();
  expect(s.one('SELECT 1 FROM inbox WHERE user_id=? AND message_id=?', owner.id, posted.id)).toBeTruthy();
});

it('merges the final message with completion and ignores focused-page acknowledgments', async () => {
  const response = finish();
  s.run('INSERT INTO inbox VALUES(?,?,0,?)', owner.id, response.id, now());
  s.emit(
    'notification.message',
    conversationId,
    { id: response.id, authorName: 'Agent', text: 'Finished work' },
    owner.id,
  );
  await Promise.resolve();
  const ack = await app.inject({
    method: 'POST',
    url: '/api/notifications/ack',
    payload: { messageId: response.id },
  });
  expect(ack.statusCode).toBe(200);
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).toHaveBeenCalledTimes(1);
  expect(vi.mocked(sendNativeNotification).mock.calls[0][1].body).toBe('Finished work');
});

it.each([
  ['decision.created', { kind: 'question' }],
  ['decision.created', { kind: 'permission' }],
  ['connection.requested', {}],
  ['connection.action', { state: 'awaiting_approval' }],
])('alerts for attention event %s %j', async (type, payload) => {
  s.emit(type, employee.dmId, { id: uid(), ...payload }, owner.id);
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).toHaveBeenCalledTimes(1);
});

it('does not alert for resolved actions or deliver into another human’s private conversation', async () => {
  const other = s.createOwner('Other');
  s.emit('connection.action', conversationId, { id: uid(), state: 'succeeded' }, owner.id);
  s.emit('decision.created', employee.dmId, { id: uid(), kind: 'question' }, other.id);
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).not.toHaveBeenCalled();
});

it('honors opt-out and uses current sound and preview preferences at delivery', async () => {
  finish();
  await Promise.resolve();
  s.set('notifications.' + owner.id, { enabled: false, sound: true, privatePreview: false });
  await vi.advanceTimersByTimeAsync(1600);
  expect(sendNativeNotification).not.toHaveBeenCalled();
  s.set('notifications.' + owner.id, { enabled: true, sound: true, privatePreview: false });
  finish();
  await Promise.resolve();
  s.set('notifications.' + owner.id, { enabled: true, sound: false, privatePreview: true });
  await vi.advanceTimersByTimeAsync(1600);
  expect(vi.mocked(sendNativeNotification).mock.calls[0][1]).toEqual({
    title: 'Agent',
    body: 'You have a new message.',
    sound: false,
  });
});

it('does not overwrite a synchronous native failure with a Windows success status', async () => {
  vi.mocked(sendNativeNotification).mockImplementation(async (_s, _n, onFailure) => {
    onFailure?.(new Error('Unavailable'));
  });
  finish();
  await vi.advanceTimersByTimeAsync(1600);
  expect(s.setting('notifications.delivery.' + owner.id).channel).toBe('none');
});

async function delivered(type: string, payload: any) {
  s.emit(type, conversationId, { id: uid(), ...payload }, owner.id);
  await vi.advanceTimersByTimeAsync(1600);
  return vi.mocked(sendNativeNotification).mock.calls.at(-1)![1];
}

it.each([
  [{ kind: 'question', questions: [{ question: 'Which plan?' }, { question: 'When?' }] }, 'Asks: Which plan? (+1 more)'],
  [{ kind: 'permission', actionType: 'maintenance', title: 'Restart Abralo: 1.0 → 1.1' }, 'Restart Abralo: 1.0 → 1.1. Needs your approval.'],
  [{ kind: 'permission', title: 'Bash', detail: { command: 'deploy --token s3cret', description: 'Deploy the site' } }, 'Wants to run a command: Deploy the site. Needs your approval.'],
  [{ kind: 'permission', title: 'deploy --token s3cret', detail: { command: 'deploy --token s3cret' }, method: 'item/commandExecution/requestApproval' }, 'Wants to run a command. Needs your approval.'],
  [{ kind: 'permission', title: 'Edit', detail: { file_path: 'C:\\work\\main.ts' } }, 'Wants to change main.ts. Needs your approval.'],
  [{ kind: 'workspace_access', actionType: 'workspace_access', detail: { type: 'directory', target: 'C:\\work\\site', reason: 'Fix the header.' } }, 'Wants to use site: Fix the header. Needs your approval.'],
  [{ kind: 'desktop_control', actionType: 'desktop_control', detail: { reason: 'Check the toast.' } }, 'Wants to control your desktop: Check the toast. Needs your approval.'],
])('names the employee and describes decision %j', async (payload, body) => {
  expect(await delivered('decision.created', payload)).toMatchObject({ title: 'Agent', body });
});

it('names the requesting employee, not the conversation, for connections', async () => {
  const other = s.createEmployee(owner.id, { name: 'Website Engineer', harness: 'codex', model: '', cwd: '', role: '', instructions: '' });
  const connection = uid(), action = uid();
  s.run('INSERT INTO connections VALUES(?,?,?,?,?,?)', connection, owner.id, 'stripe', 'stripe', 'awaiting_authorization',
    JSON.stringify({ employeeId: other.id, reason: 'create the live products.' }));
  expect(await delivered('connection.requested', { id: connection })).toMatchObject({
    title: 'Website Engineer',
    body: 'Needs Stripe to create the live products. Connect it to continue.',
  });
  s.run('INSERT INTO connection_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', action, owner.id, other.id, conversationId,
    uid(), uid(), connection, 'f', 'create_product', '{"secret":"x"}', 'awaiting_approval', null, now(), now());
  expect(await delivered('connection.action', { id: action, state: 'awaiting_approval' })).toMatchObject({
    title: 'Website Engineer',
    body: 'Wants to run “Create product” in Stripe. Needs your approval.',
  });
});

it('keeps request details out of private previews', async () => {
  s.set('notifications.' + owner.id, { enabled: true, sound: true, privatePreview: true });
  expect(await delivered('decision.created', { kind: 'question', questions: [{ question: 'Secret?' }] })).toMatchObject({
    title: 'Agent', body: 'You have a new message.',
  });
});
