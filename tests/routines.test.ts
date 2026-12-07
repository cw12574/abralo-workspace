import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store, uid } from '../apps/service/src/store.js';
import { Routines } from '../apps/service/src/routines.js';
import { describeRule, nextRun } from '../apps/service/src/routine-time.js';
import { fetchPage, isPublicAddress, readPage, watchUrl } from '../apps/service/src/page-watch.js';
import { tickSchedules } from '../apps/service/src/operations.js';
import { createApp } from '../apps/service/src/app.js';

vi.setConfig({ testTimeout: 60000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const html = (body: string) => ({ body: `<head><title>9999</title></head><script>var x=1</script>${body}`, json: false });

describe('timing', () => {
  const at = (rule: any, from: string, zone = 'Europe/London') => nextRun(rule, zone, Date.parse(from));
  it('finds the next wall-clock time and keeps it across clock changes', () => {
    const weekdays = { time: '08:00', days: [1, 2, 3, 4, 5] };
    expect(at(weekdays, '2026-11-27T09:00:00Z')).toBe('2026-11-30T08:00:00.000Z');
    expect(at(weekdays, '2026-11-30T07:59:59Z')).toBe('2026-11-30T08:00:00.000Z');
    expect(at(weekdays, '2026-11-30T08:00:00Z')).toBe('2026-12-01T08:00:00.000Z');
    const daily = { time: '08:00', days: [0, 1, 2, 3, 4, 5, 6] };
    expect(at(daily, '2027-03-27T12:00:00Z')).toBe('2027-03-28T07:00:00.000Z');
    expect(at(daily, '2026-10-24T12:00:00Z')).toBe('2026-10-25T08:00:00.000Z');
    // Skipped 01:30 runs just after the gap; repeated 01:30 runs once.
    const early = { ...daily, time: '01:30' };
    expect(at(early, '2027-03-28T00:00:00Z')).toBe('2027-03-28T01:30:00.000Z');
    expect(at(early, '2026-10-25T00:00:00Z')).toBe('2026-10-25T00:30:00.000Z');
    expect(at(early, '2026-10-25T00:30:00Z')).toBe('2026-10-26T01:30:00.000Z');
    expect(at(daily, '2026-11-25T20:00:00Z', 'Asia/Tokyo')).toBe('2026-11-25T23:00:00.000Z');
    expect(at({ time: '08:00', days: [3] }, '2026-11-25T08:00:00Z')).toBe('2026-12-02T08:00:00.000Z');
  });
  it('describes timing plainly', () => {
    expect([{ everyMinutes: 120 }, { everyMinutes: 60 }, { everyMinutes: 1440 }, { everyMinutes: 90 }].map(describeRule))
      .toEqual(['Every 2 hours', 'Every hour', 'Every day', 'Every 90 minutes']);
    expect(describeRule({ time: '08:00', days: [5, 4, 3, 2, 1] })).toBe('Weekdays at 08:00');
    expect(describeRule({ time: '09:30', days: [6, 0] })).toBe('Weekends at 09:30');
  });
});

describe('page checks', () => {
  it('reads numbers, phrases and changes from visible text', () => {
    const page = html('<p>Was &pound;700</p><p>London to Tokyo <b>£1,489.50</b></p>');
    expect(readPage(page, { type: 'number', after: 'Tokyo', below: 1500 })).toMatchObject({ number: 1489.5, matched: true });
    expect(readPage(page, { type: 'number', after: 'Tokyo', below: 500 }).matched).toBe(false);
    expect(() => readPage(page, { type: 'number', after: 'Osaka', below: 5 })).toThrow('no longer on the page');
    expect(readPage(page, { type: 'contains', text: 'SOLD OUT', present: false }).matched).toBe(true);
    expect(readPage(page, { type: 'contains', text: 'var x', present: true }).matched).toBe(false);
    expect(readPage(page, { type: 'change' }).value).toBe(readPage({ ...page, body: page.body.replace('var x=1', 'var x=2') }, { type: 'change' }).value);
    const json = { body: '{"data":{"price":12.5,"list":[{"p":"3,000"}]}}', json: true };
    expect(readPage(json, { type: 'number', after: '', jsonPath: 'data.price', above: 10 })).toMatchObject({ number: 12.5, matched: true });
    expect(readPage(json, { type: 'number', after: '', jsonPath: 'data.list.0.p', above: 1 }).number).toBe(3000);
    expect(() => readPage(json, { type: 'number', after: '', jsonPath: 'data.constructor', above: 1 })).toThrow('No number');
    expect(() => readPage({ body: '', json: false }, { type: 'contains', text: 'x', present: false })).toThrow('no readable text');
  });
  it('never reaches private addresses', async () => {
    for (const a of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::', '224.0.0.1'])
      expect(isPublicAddress(a), a).toBe(false);
    for (const a of ['1.1.1.1', '93.184.216.34', '2606:4700::1111']) expect(isPublicAddress(a), a).toBe(true);
    for (const u of ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::ffff:127.0.0.1]/', 'file:///c:/x', 'https://u:p@example.com', 'nope'])
      expect(() => watchUrl(u), u).toThrow();
    await expect(fetchPage('http://localhost:4317/api/workspace')).rejects.toThrow('public web pages');
  });
});

async function fixture(page: () => any = () => html('x')) {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-routines-')));
  const user = s.createOwner('Chris');
  const agent = s.createEmployee(user.id, { name: 'Scout', harness: 'codex', model: '', role: '', cwd: '', instructions: '' });
  const sup = { dispatch: vi.fn(async () => {}) };
  const r = new Routines(s, sup, async () => page(), 'Europe/London', 0);
  cleanups.push(() => s.close());
  const save = (input: any) => r.save(user.id, agent.id, agent.dmId, { instructions: 'Tell me', rule: { everyMinutes: 60 }, ...input });
  const due = (id: string) => s.run("UPDATE schedules SET next_at='2020-01-01T00:00:00.000Z' WHERE id=?", id);
  const run = async (id: string) => {
    due(id);
    await r.tick();
    await new Promise((done) => setTimeout(done, 40));
  };
  const jobs = () => s.all("SELECT o.*,m.text,m.kind FROM outbox o JOIN messages m ON m.id=o.message_id WHERE o.status='new'");
  const finish = () => s.run("UPDATE outbox SET status='done'");
  const shown = () => s.messages(agent.dmId).map((m) => m.text);
  return { s, user, agent, r, save, run, due, jobs, finish, shown };
}

it('repeats a routine in the open, once when missed, without piling up', async () => {
  const f = await fixture();
  const routine = f.save({ name: 'Morning news', kind: 'routine', rule: { time: '08:00', days: [1, 2, 3, 4, 5] } });
  expect(routine).toMatchObject({ timing: 'Weekdays at 08:00', updated: false });
  await f.r.tick();
  expect(f.jobs()).toHaveLength(0);
  await f.run(routine.id);
  expect(f.jobs()).toMatchObject([{ kind: 'system', text: expect.stringContaining('Morning news') }]);
  await f.r.tick();
  await f.run(routine.id);
  expect(f.jobs()).toHaveLength(1);
  f.finish();
  await f.run(routine.id);
  expect(f.jobs()).toHaveLength(1);
  // The plain scheduler leaves routines alone.
  f.due(routine.id);
  tickSchedules(f.s, { dispatch: async () => {} } as any);
  expect(f.jobs()).toHaveLength(1);
});

it('pauses, resumes, updates by name, removes and keeps owners apart', async () => {
  const f = await fixture();
  const a = f.save({ name: 'Inbox', kind: 'routine' });
  expect(f.save({ name: 'inbox', kind: 'routine', rule: { everyMinutes: 120 } })).toMatchObject({ id: a.id, updated: true, timing: 'Every 2 hours' });
  f.r.setEnabled(a.id, f.user.id, false);
  await f.run(a.id);
  expect(f.jobs()).toHaveLength(0);
  expect(() => f.r.runNow(a.id, f.user.id)).toThrow('Resume');
  expect(Date.parse(f.r.setEnabled(a.id, f.user.id, true).nextAt!)).toBeGreaterThan(Date.now());
  const other = f.s.createOwner('Eve');
  expect(() => f.r.remove(a.id, other.id)).toThrow('unavailable');
  expect(() => f.r.save(other.id, f.agent.id, f.agent.dmId, { name: 'x', kind: 'routine', instructions: 'x', rule: { everyMinutes: 60 } })).toThrow();
  f.s.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify({ ...f.agent, deactivatedAt: 'now' }), f.agent.id);
  await f.run(a.id);
  expect(f.r.list(f.user.id)[0].enabled).toBe(false);
  f.r.remove(a.id, f.user.id);
  expect(f.s.all('SELECT * FROM schedules')).toHaveLength(0);
});

it('limits how often and how many', async () => {
  const f = await fixture();
  expect(() => f.save({ name: 'a', kind: 'routine', rule: { everyMinutes: 5 } })).toThrow('every 15');
  expect(() => f.save({ name: 'a', kind: 'agent_watch', rule: { everyMinutes: 30 } })).toThrow('every 60');
  expect(() => f.save({ name: 'a', kind: 'page_watch' })).toThrow('web address');
  expect(() => f.save({ name: 'a', kind: 'page_watch', url: 'http://10.0.0.1', check: { type: 'change' } })).toThrow('public');
  expect(() => f.save({ name: 'a', kind: 'page_watch', url: 'https://example.com', check: { type: 'number', after: 'x' } })).toThrow('below or above');
  for (let i = 0; i < 50; i++) f.save({ name: 'r' + i, kind: 'routine' });
  expect(() => f.save({ name: 'one more', kind: 'routine' })).toThrow('up to 50');
});

it('wakes the agent only when a price crosses the line or improves by 5%', async () => {
  let price = 700;
  const f = await fixture(() => html(`Tokyo £${price}`));
  const w = f.save({ name: 'Tokyo', kind: 'page_watch', url: 'https://example.com/f', check: { type: 'number', after: 'Tokyo', below: 500 } });
  const step = async (p: number) => {
    price = p;
    await f.run(w.id);
    const n = f.jobs().length;
    f.finish();
    return n;
  };
  expect(await step(700)).toBe(0);
  expect(await step(480)).toBe(1);
  expect(await step(475)).toBe(0);
  expect(await step(450)).toBe(1);
  expect(await step(650)).toBe(0);
  expect(await step(499)).toBe(1);
  expect(f.r.list(f.user.id)[0]).toMatchObject({ lastResult: 'Now 499', failing: false });
  // The trigger itself is hidden, read-only work; the reply is what the human sees.
  const trigger = f.s.one('SELECT message_id id FROM outbox ORDER BY rowid DESC');
  expect(f.s.setting('delegation.purpose.' + trigger.id)).toBe('research');
  expect(f.shown()).toEqual([]);
});

it('notices page changes and phrases, starting from a baseline', async () => {
  let body = 'one';
  const f = await fixture(() => html(body));
  const c = f.save({ name: 'Change', kind: 'page_watch', url: 'https://example.com', check: { type: 'change' } });
  await f.run(c.id);
  expect(f.jobs()).toHaveLength(0);
  body = 'two';
  await f.run(c.id);
  expect(f.jobs()).toHaveLength(1);
  f.finish();
  await f.run(c.id);
  expect(f.jobs()).toHaveLength(0);
});

it('reports a failing page once, backs off and recovers', async () => {
  let fail = true;
  const f = await fixture(() => {
    if (fail) throw new Error('The page answered with status 403.');
    return html('ok');
  });
  const w = f.save({ name: 'Shop', kind: 'page_watch', rule: { everyMinutes: 60 }, url: 'https://example.com', check: { type: 'change' } });
  for (let i = 0; i < 5; i++) await f.run(w.id);
  expect(f.shown()).toHaveLength(1);
  expect(f.shown()[0]).toContain('status 403');
  expect(Date.parse(f.r.list(f.user.id)[0].nextAt!) - Date.now()).toBeGreaterThan(10 * 3600000);
  fail = false;
  await f.run(w.id);
  expect(f.r.list(f.user.id)[0]).toMatchObject({ failing: false, lastResult: 'Watching for changes' });
});

it('shows what the watch itself sees when saving, and refuses pages it cannot read', async () => {
  let body = 'Blocked: are you human?';
  const f = await fixture(() => html(body));
  const save = (input: any) =>
    f.r.saveChecked(f.user.id, f.agent.id, f.agent.dmId, { instructions: 'Tell me', rule: { everyMinutes: 60 }, kind: 'page_watch', url: 'https://example.com', ...input });
  await expect(save({ name: 'Fare', check: { type: 'number', after: 'Tokyo', below: 500 } })).rejects.toThrow('not saved');
  expect(f.r.list(f.user.id)).toHaveLength(0);
  const gone: any = await save({ name: 'Gone', check: { type: 'contains', text: 'Welcome', present: false } });
  expect(gone).toMatchObject({ alreadyMet: true, pageTextSeenByWatch: 'Blocked: are you human?' });
  // Already told at setup, so it does not also alert.
  await f.run(gone.id);
  expect(f.jobs()).toHaveLength(0);
  body = 'Tokyo £700';
  expect(await save({ name: 'Fare', check: { type: 'number', after: 'Tokyo', below: 500 } })).toMatchObject({ alreadyMet: false, lastResult: 'Now 700' });
});

it('looks twice before alerting', async () => {
  const loads: string[] = [];
  const f = await fixture(() => html(loads.length > 1 ? loads.shift()! : loads[0]));
  const load = async (id: string, ...pages: string[]) => {
    loads.splice(0, loads.length, ...pages);
    await f.run(id);
    const n = f.jobs().length;
    f.finish();
    return n;
  };
  const c = f.save({ name: 'Up', kind: 'page_watch', url: 'https://example.com', check: { type: 'contains', text: 'Welcome', present: false } });
  expect(await load(c.id, 'Welcome')).toBe(0);
  expect(await load(c.id, 'glitch', 'Welcome')).toBe(0);
  expect(await load(c.id, 'down', 'down')).toBe(1);
  const p = f.save({ name: 'Changes', kind: 'page_watch', url: 'https://example.com', check: { type: 'change' } });
  expect(await load(p.id, 'a')).toBe(0);
  expect(await load(p.id, 'b', 'a')).toBe(0);
  expect(await load(p.id, 'c', 'd')).toBe(0);
  expect(f.r.list(f.user.id)[1].lastResult).toContain('every load');
  expect(await load(p.id, 'e', 'e')).toBe(1);
});

it('drops a result when the watch was changed or paused while loading', async () => {
  let release!: () => void;
  const f = await fixture();
  const slow = new Routines(f.s, { dispatch: async () => {} }, () => new Promise((r) => (release = () => r(html('Tokyo 1')))), 'Europe/London', 0);
  const w = f.save({ name: 'Tokyo', kind: 'page_watch', url: 'https://example.com', check: { type: 'number', after: 'Tokyo', below: 5 } });
  f.due(w.id);
  await slow.tick();
  f.r.setEnabled(w.id, f.user.id, false);
  release();
  await new Promise((r) => setTimeout(r, 10));
  expect(f.jobs()).toHaveLength(0);
});

it('keeps agent checks silent unless there is news, and counts a check with no report', async () => {
  const f = await fixture();
  const w = f.save({ name: 'Rivals', kind: 'agent_watch' });
  const check = async (report?: any) => {
    await f.run(w.id);
    const job = f.jobs()[0];
    const out = report && f.r.report({ message_id: job.message_id }, report);
    f.finish();
    return out;
  };
  await check({ value: 'v1', notify: false });
  expect(f.shown()).toEqual([]);
  expect(() => f.r.report({ message_id: 'nope' }, { value: 'x', notify: false })).toThrow('paused or removed');
  await check({ value: 'v2 launched', notify: true, message: 'A rival launched v2.' });
  expect(await check({ value: 'v2 launched', notify: true, message: 'A rival launched v2.' })).toMatchObject({ status: expect.stringContaining('already told') });
  expect(f.shown()).toEqual(['A rival launched v2.']);
  for (let i = 0; i < 3; i++) await check();
  await f.r.tick();
  expect(f.shown().at(-1)).toContain('three times');
});

it('lets an agent create one from chat, and keeps quiet checks read-only and invisible', async () => {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-routines-app-')));
  const user = s.createOwner('Chris');
  s.set('notifications.' + user.id, { enabled: false });
  const agent = s.createEmployee(user.id, { name: 'Scout', harness: 'codex', model: '', role: '', cwd: '', instructions: '', permissionMode: 'bypass' });
  const { app, supervisor } = await createApp(s);
  supervisor.origin = await app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(async () => {
    await app.close();
    s.close();
  });
  const seen: any[] = [];
  let script: (call: (name: string, args: any) => Promise<any>, input: any) => Promise<void>;
  supervisor.adapters.codex = {
    info: async () => ({}) as any,
    dispose: async () => {},
    run: async (input: any) => {
      seen.push(input);
      const client = new Client({ name: 't', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(input.tools.workspace.url), { requestInit: { headers: input.tools.workspace.headers } }));
      await script(async (name, args) => (await client.callTool({ name, arguments: args }) as any).content[0].text, input);
      await client.close();
      input.emit({ type: 'text', text: 'private reasoning' });
      input.emit({ type: 'complete' });
    },
  } as any;
  const settle = async () => {
    await supervisor.dispatch();
    await Promise.all([...supervisor.inflight]);
  };
  let saved: any;
  script = async (call) => {
    saved = JSON.parse(await call('workspace_routine', { action: 'save', routine: { name: 'Rivals', kind: 'agent_watch', instructions: 'Check rivals', rule: { everyMinutes: 120 } } }));
    expect(await call('workspace_routine', { action: 'remove', id: 'someone-elses' })).toContain('your own list');
  };
  s.accept(user, agent.dmId, { text: 'Check rivals every 2 hours', key: uid(), recipients: [agent.id], attachments: [] });
  await settle();
  expect(saved.timing).toBe('Every 2 hours');

  const tried: string[] = [];
  script = async (call, input) => {
    for (const [name, args] of [['workspace_post_message', { conversationId: agent.dmId, text: 'hi' }], ['workspace_routine', { action: 'list' }], ['workspace_remember', { content: 'x', sourceId: 'x' }]] as any)
      tried.push(await call(name, args).catch((e) => String(e)));
    expect(await input.decide({ kind: 'question', questions: [] })).toMatchObject({ allow: false });
    await call('workspace_watch_report', { value: 'nothing new', notify: false });
  };
  const headers = { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' };
  expect((await app.inject({ method: 'POST', url: `/api/routines/${saved.id}/run`, headers })).statusCode).toBe(200);
  await settle();
  expect(seen.at(-1).readOnly).toBe(true);
  expect(seen.at(-1).prompt).toContain('read-only check');
  expect(tried.every((t) => /only read|not found/i.test(t))).toBe(true);
  expect(s.messages(agent.dmId).filter((m) => m.kind !== 'human')).toHaveLength(1);
  const view = (await app.inject({ url: '/api/workspace', headers })).json();
  expect(view.conversations.find((c: any) => c.id === agent.dmId).unread).toBe(1);
  expect((await app.inject({ url: '/api/routines', headers })).json()[0].lastResult).toBe('nothing new');
  expect((await app.inject({ url: '/api/schedules', headers })).json()).toEqual([]);
  const other = { cookie: 'workspace=' + s.newSession(s.createOwner('Eve').id), 'x-workspace-request': '1' };
  expect((await app.inject({ method: 'DELETE', url: '/api/routines/' + saved.id, headers: other })).statusCode).toBe(404);
});
