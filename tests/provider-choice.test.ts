import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { Supervisor } from '../apps/service/src/supervisor.js';
import { createApp } from '../apps/service/src/app.js';
import { employeeProvider } from '../apps/service/src/provider-default.js';
import { staffGoal } from '../apps/service/src/goal-staffing.js';

const roots: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const adapter = (harness: string, authenticated: boolean) =>
  ({
    info: async () => ({ harness, installed: true, authenticated, version: 'x', detail: 'x', models: [] }),
    run: async () => {},
    dispose: async () => {},
  }) as any;

// A tester's setup: Claude Code signed in during onboarding; Codex installed but signed out.
async function claudeOnly() {
  const dir = mkdtempSync(join(tmpdir(), 'abralo-provider-choice-'));
  roots.push(dir);
  const store = new Store(dir);
  const owner = store.createOwner('Owner');
  const supervisor = new Supervisor(store);
  supervisor.adapters.codex = adapter('codex', false);
  supervisor.adapters.claude = adapter('claude', true);
  supervisor.adapters.opencode = adapter('opencode', false);
  for (const h of ['codex', 'claude', 'opencode'] as const) await supervisor.catalogue.refresh(h, true);
  const { app } = await createApp(store, { supervisor });
  closers.push(() => app.close());
  const headers = { host: '127.0.0.1', cookie: 'workspace=' + store.newSession(owner.id), 'x-workspace-request': '1' };
  const onboard = await app.inject({
    method: 'POST', url: '/api/onboarding', headers,
    payload: { userName: 'Jay', objectives: ['Ship it'], employee: { name: 'Chief of Staff', harness: 'claude', model: '' } },
  });
  expect(onboard.statusCode).toBe(200);
  const chief = store.employee(store.setting('workspace.chiefOfStaff.' + owner.id) || onboard.json().employee?.id)
    || store.all('SELECT id FROM employees').map((r: any) => store.employee(r.id)!)[0];
  return { store, owner, app, headers, chief };
}

it('preselects the provider chosen at setup when adding an employee', async () => {
  const f = await claudeOnly();
  const providers = (await f.app.inject({ url: '/api/providers', headers: f.headers })).json();
  expect(providers.find((p: any) => p.isDefault).harness).toBe('claude');
});

it('refuses to add an employee on a signed-out provider, with a clear way forward', async () => {
  const f = await claudeOnly();
  const add = (harness: string) =>
    f.app.inject({ method: 'POST', url: '/api/employees', headers: f.headers, payload: { name: 'Reviewer ' + harness, harness } });
  const refused = await add('codex');
  expect(refused.statusCode).toBe(409);
  expect(JSON.stringify(refused.json())).toMatch(/Codex isn't signed in/);
  expect((await add('claude')).statusCode).toBe(200);
});

it('gives Chief-proposed employees a signed-in provider, even if the Chief asked for another', async () => {
  const f = await claudeOnly();
  const proposal = {
    id: uid(), version: 1, purpose: 'Review', conversationId: f.chief.dmId, chiefId: f.chief.id,
    employees: [{ name: 'Code Reviewer', role: 'Review', harness: 'codex', model: 'gpt-x', instructions: '', cwd: '' }],
    approved: false, createdAt: now(),
  };
  f.store.set('proposals.' + f.owner.id, [proposal]);
  const approved = await f.app.inject({
    method: 'POST', url: `/api/proposals/${proposal.id}/approve`, headers: f.headers, payload: { version: 1 },
  });
  expect(approved.statusCode).toBe(200);
  expect(approved.json().employees[0]).toMatchObject({ name: 'Code Reviewer', harness: 'claude', model: '' });
});

it('keeps a requested provider and its model when it is signed in', async () => {
  const f = await claudeOnly();
  expect(employeeProvider(f.store, ['claude', 'codex'], 'opus')).toEqual({ harness: 'claude', model: 'opus' });
  expect(employeeProvider(f.store, ['codex', 'claude'], 'gpt-x')).toEqual({ harness: 'claude', model: '' });
  expect(employeeProvider(f.store, [undefined, 'opencode'])).toEqual({ harness: 'claude', model: '' });
});

it('staffs goal leads on a signed-in provider', async () => {
  const f = await claudeOnly();
  // Even a coordinator left on a signed-out provider does not pass that on.
  f.store.run('UPDATE employees SET data=json_set(data,\'$.harness\',\'codex\') WHERE id=?', f.chief.id);
  // The Chief already leads a goal, so a new lead has to be created.
  f.store.run(
    "INSERT INTO goals(id,owner_id,conversation_id,title,success,status,version,created_at,updated_at,lead_agent_id) VALUES(?,?,?,?,?,'active',1,?,?,?)",
    uid(), f.owner.id, f.chief.dmId, 'Existing', 'Existing', now(), now(), f.chief.id,
  );
  const lead = staffGoal(f.store, f.owner.id, 'Launch the site');
  expect(lead.id).not.toBe(f.chief.id);
  expect(lead.harness).toBe('claude');
});
