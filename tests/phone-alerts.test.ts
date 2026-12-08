import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import webpush from 'web-push';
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
let away = true;
const sent: any[] = [];
beforeEach(async () => {
  vi.mocked(sendNativeNotification).mockReset().mockResolvedValue();
  sent.length = 0;
  vi.spyOn(webpush, 'sendNotification').mockImplementation(async (subscription: any, payload: any) => {
    sent.push({ subscription, payload: JSON.parse(payload) });
    return {} as any;
  });
  s = new Store(mkdtempSync(join(tmpdir(), 'abralo-phone-alerts-')));
  owner = s.createOwner('Owner');
  employee = s.createEmployee(owner.id, { name: 'Ada', harness: 'codex', model: '', cwd: '', role: '', instructions: '' });
  app = Fastify();
  app.addHook('onRequest', async (req: FastifyRequest) => {
    (req as any).user = owner;
  });
  away = true;
  await registerNotifications(app, s, () => false, async () => away);
  await app.ready();
  // A paired phone's subscription, and an ordinary browser one on the computer.
  const phone = { endpoint: 'https://push.example/phone', keys: { p256dh: 'p', auth: 'a' }, phone: 'phone-1' };
  const browser = { endpoint: 'https://push.example/desk', keys: { p256dh: 'p', auth: 'a' } };
  s.run('INSERT INTO subscriptions VALUES(?,?,?)', uid(), owner.id, JSON.stringify(phone));
  s.run('INSERT INTO subscriptions VALUES(?,?,?)', uid(), owner.id, JSON.stringify(browser));
});
afterEach(async () => {
  await app.close();
  s.close();
  vi.restoreAllMocks();
});

function finish(reply: string) {
  const request = s.addMessage(employee.dmId, owner.id, owner.name, 'human', 'Please work');
  const runId = uid();
  const response = s.addMessage(employee.dmId, employee.id, employee.name, 'agent', reply, null, [], runId);
  s.run(
    'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
    runId,
    employee.dmId,
    owner.id,
    employee.id,
    request.id,
    response.id,
    'running',
    now(),
    now(),
    uid(),
  );
  s.transition(runId, 'completed');
}

const settle = () => new Promise((r) => setTimeout(r, 1800));

it('alerts the phone as well as the computer once you have stepped away', async () => {
  finish('All done: the build passed.');
  await settle();
  expect(sendNativeNotification).toHaveBeenCalledOnce();
  expect(sent).toHaveLength(1);
  // Only the phone, and without Abralo's own mark in what goes to the push service.
  expect(sent[0].subscription).toEqual({ endpoint: 'https://push.example/phone', keys: { p256dh: 'p', auth: 'a' } });
  expect(sent[0].payload).toMatchObject({ title: 'Ada', body: 'All done: the build passed.', conversationId: employee.dmId });
});

it('does not buzz the phone while you are at the computer, unless you asked for always', async () => {
  away = false;
  finish('Finished.');
  await settle();
  expect(sendNativeNotification).toHaveBeenCalledOnce();
  expect(sent).toHaveLength(0);
  const prefs = await app.inject({ method: 'PUT', url: '/api/notifications', payload: { enabled: true, sound: true, privatePreview: false, phone: 'always' } });
  expect(prefs.json().phone).toBe('always');
  finish('Finished again.');
  await settle();
  expect(sent).toHaveLength(1);
  // Saving the older three settings keeps the phone choice.
  await app.inject({ method: 'PUT', url: '/api/notifications', payload: { enabled: true, sound: false, privatePreview: false } });
  expect((await app.inject({ method: 'GET', url: '/api/notifications' })).json().preferences.phone).toBe('always');
});

it('keeps previews private on the phone too', async () => {
  await app.inject({ method: 'PUT', url: '/api/notifications', payload: { enabled: true, sound: true, privatePreview: true } });
  finish('Secret plans.');
  await settle();
  expect(sent[0].payload.body).toBe('You have a new message.');
});
