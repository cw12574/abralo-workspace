import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { Supervisor } from '../apps/service/src/supervisor.js';
import { createApp } from '../apps/service/src/app.js';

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

// A common setup: Claude Code signed in during onboarding; Codex installed but signed out.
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
    payload: { userName: 'Jay', employee: { name: 'Ada', harness: 'claude', model: '' } },
  });
  expect(onboard.statusCode).toBe(200);
  return { store, owner, app, headers };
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



