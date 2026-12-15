import { afterEach, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { FOUNDER_CONTACT_URL } from '../apps/service/src/founder-contact.js';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function setup(reply: (call: { url: string; init: RequestInit }) => Response | Promise<Response> = () => Response.json({ ok: true })) {
  const s = new Store(mkdtempSync(join(tmpdir(), 'workspace-founder-')));
  const owner = s.createOwner('Morgan');
  const agent = s.createEmployee(owner.id, { name: 'Ada', role: 'Engineer', harness: 'codex' });
  const calls: { url: string; init: RequestInit }[] = [];
  const { app } = await createApp(s, {
    founderContact: {
      fetch: (async (url: any, init: any) => {
        calls.push({ url: String(url), init });
        return reply({ url: String(url), init });
      }) as typeof fetch,
    },
  });
  cleanups.push(() => app.close());
  const as = (userId: string) => async (method: string, url: string, payload?: any) => {
    const res = await app.inject({
      method: method as any,
      url: '/api' + url,
      headers: { cookie: 'workspace=' + s.newSession(userId), 'x-workspace-request': '1' },
      payload,
    });
    return { status: res.statusCode, body: res.body ? res.json() : {} };
  };
  const finishReply = (state = 'completed') =>
    s.run(
      'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
      uid(), agent.dmId, owner.id, agent.id, uid(), uid(), state, new Date().toISOString(), new Date().toISOString(), uid(),
    );
  const card = '/founder-contact?conversation=' + agent.dmId;
  return { s, owner, agent, calls, api: as(owner.id), as, finishReply, card };
}

it('waits for the first finished agent reply before offering the card', async () => {
  const { api, finishReply, card } = await setup();
  expect((await api('GET', card)).body).toEqual({ state: 'new', show: false });
  finishReply('running');
  expect((await api('GET', card)).body.show).toBe(false);
  finishReply('completed');
  expect((await api('GET', card)).body).toEqual({ state: 'new', show: true });
});

it('sends only when asked: the email and what they wrote, from the service, with no Origin header', async () => {
  const { api, calls, finishReply, card } = await setup();
  finishReply();
  // Looking at the card and opening Settings send nothing anywhere.
  await api('GET', card);
  await api('GET', '/workspace');
  expect(calls).toHaveLength(0);

  const sent = await api('POST', '/founder-contact', { email: '  sam@example.com ', project: 'Running a small agency with agents' });
  expect(sent).toEqual({ status: 200, body: { state: 'sent' } });
  expect(calls).toHaveLength(1);
  expect(calls[0].url).toBe(FOUNDER_CONTACT_URL);
  expect(calls[0].init.method).toBe('POST');
  const headers = new Headers(calls[0].init.headers);
  expect(headers.get('content-type')).toBe('application/json');
  expect(headers.has('origin')).toBe(false);
  expect(JSON.parse(String(calls[0].init.body))).toEqual({
    email: 'sam@example.com',
    project: 'Running a small agency with agents',
    source: 'app',
  });
  // Once sent, the card never comes back.
  expect((await api('GET', card)).body).toEqual({ state: 'sent', show: false });
});

it('never shows again once dismissed, and dismissing sends nothing', async () => {
  const { api, calls, finishReply, card } = await setup();
  finishReply();
  expect((await api('POST', '/founder-contact/dismiss', {})).body).toEqual({ state: 'dismissed' });
  finishReply();
  expect((await api('GET', card)).body).toEqual({ state: 'dismissed', show: false });
  expect(calls).toHaveLength(0);
  // The permanent entry in Settings still works afterwards.
  expect((await api('POST', '/founder-contact', { email: 'sam@example.com' })).status).toBe(200);
  expect(JSON.parse(String(calls[0].init.body))).toEqual({ email: 'sam@example.com', project: '', source: 'app' });
});

it('explains a bad email, a rate limit, a site fault and no connection, and lets them try again', async () => {
  let next: () => Response = () => Response.json({ error: 'Enter a valid email address' }, { status: 400 });
  const { api, calls, finishReply, card } = await setup(() => next());
  finishReply();
  // Obviously wrong addresses never leave the computer.
  const local = await api('POST', '/founder-contact', { email: 'not-an-email' });
  expect(local.status).toBe(400);
  expect(calls).toHaveLength(0);

  const invalid = await api('POST', '/founder-contact', { email: 'sam@example.co' });
  expect(invalid.status).toBe(400);
  expect(invalid.body.error).toMatch(/doesn’t look right/);
  // A 400 that isn't about the address is the site's fault, not theirs.
  next = () => Response.json({ error: 'Invalid request body' }, { status: 400 });
  const body = await api('POST', '/founder-contact', { email: 'sam@example.com' });
  expect(body.status).toBe(502);
  expect(body.body.error).toMatch(/couldn’t take your message.*chris@abralo.com/);
  next = () => new Response('Payload too large', { status: 413 });
  expect((await api('POST', '/founder-contact', { email: 'sam@example.com' })).body.error).toMatch(/too long/);
  next = () => Response.json({ error: 'Email delivery is not configured yet' }, { status: 503 });
  expect((await api('POST', '/founder-contact', { email: 'sam@example.com' })).status).toBe(502);
  next = () => new Response('{}', { status: 429 });
  const limited = await api('POST', '/founder-contact', { email: 'sam@example.com' });
  expect(limited.status).toBe(429);
  expect(limited.body.error).toMatch(/try again/);
  next = () => {
    throw new TypeError('fetch failed');
  };
  const offline = await api('POST', '/founder-contact', { email: 'sam@example.com' });
  expect(offline.status).toBe(503);
  expect(offline.body.error).toMatch(/Couldn’t reach abralo.com/);
  expect((await api('GET', card)).body).toEqual({ state: 'new', show: true });
  next = () => Response.json({ ok: true });
  expect((await api('POST', '/founder-contact', { email: 'sam@example.com' })).status).toBe(200);
});

it('only lets the person who installed Abralo see, send or dismiss it', async () => {
  const { s, as, finishReply, owner, agent, calls, card } = await setup();
  finishReply();
  const member = uid();
  s.run('INSERT INTO humans VALUES(?,?,?,?,?)', member, 'Lee', 'member', null, new Date().toISOString());
  s.run(
    'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
    uid(), agent.dmId, member, agent.id, uid(), uid(), 'completed', new Date().toISOString(), new Date().toISOString(), uid(),
  );
  const lee = as(member);
  expect((await lee('GET', card)).body.show).toBe(false);
  expect((await lee('POST', '/founder-contact', { email: 'lee@example.com' })).status).toBe(403);
  expect((await lee('POST', '/founder-contact/dismiss', {})).status).toBe(403);
  expect(calls).toHaveLength(0);
  expect((await as(owner.id)('GET', card)).body.show).toBe(true);
  // A teammate doesn't get the Settings entry either.
  const page = await lee('GET', '/founder-contact');
  expect(page.body).toEqual({ state: 'new', show: false });
});

it('appears in one conversation only', async () => {
  const { s, api, owner, agent, finishReply, card } = await setup();
  const other = s.createEmployee(owner.id, { name: 'Rowan', role: 'Design', harness: 'codex' });
  // No conversation named: never shown (the Settings entry asks this way).
  finishReply();
  expect((await api('GET', '/founder-contact')).body.show).toBe(false);
  expect((await api('GET', card)).body.show).toBe(true);
  s.run(
    'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
    uid(), other.dmId, owner.id, other.id, uid(), uid(), 'completed', new Date().toISOString(), new Date().toISOString(), uid(),
  );
  expect((await api('GET', '/founder-contact?conversation=' + other.dmId)).body.show).toBe(false);
  expect((await api('GET', card)).body.show).toBe(true);
  expect(agent.dmId).not.toBe(other.dmId);
});
