import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { Supervisor } from '../apps/service/src/supervisor.js';
import { createApp } from '../apps/service/src/app.js';

// Setup chose Claude Code; the app first saw it signed out. Adding an employee later
// must use Claude Code, never fall back to a signed-out Codex.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-provider-choice-')));
const owner = store.createOwner('Jay');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
store.set('providers.default', 'claude');
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: true });
const chief = store.createEmployee(owner.id, { name: 'Chief of Staff', role: 'Coordinates', harness: 'claude', model: '', cwd: '', instructions: '', canDelegate: true });
const signedIn = { claude: false };
const adapter = (harness: 'codex' | 'claude' | 'opencode') =>
  ({
    info: async () => ({ harness, installed: true, authenticated: harness === 'claude' ? signedIn.claude : false, version: 'x', detail: 'x', models: [] }),
    run: async (input: any) => input.emit({ type: 'complete', data: { cancelled: false } }),
    dispose: async () => {},
  }) as any;
const supervisor = new Supervisor(store);
for (const h of ['codex', 'claude', 'opencode'] as const) {
  supervisor.adapters[h] = adapter(h);
  await supervisor.catalogue.refresh(h, true);
}
const { app } = await createApp(store, { supervisor });
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
mkdirSync('evidence', { recursive: true });
await page.goto(address);
await page.getByRole('button', { name: 'Chief of Staff', exact: true }).waitFor();
// Signing in happens after the app has loaded its provider list.
signedIn.claude = true;
for (const h of ['codex', 'claude', 'opencode'] as const) await supervisor.catalogue.refresh(h, true);
await page.getByRole('button', { name: 'Add employee' }).click();
const select = page.getByRole('combobox', { name: /Harness|Provider/ });
await expect(select).toHaveValue('claude');
await expect
  .poll(() => select.evaluate((el: HTMLSelectElement) => [...el.options].filter((o) => o.disabled).map((o) => o.value)))
  .toEqual(['codex', 'opencode']);
await page.screenshot({ path: 'evidence/provider-choice-add-employee.png' });
await page.getByRole('textbox', { name: 'Name' }).fill('Code Reviewer');
await page.getByRole('button', { name: /^Create/ }).click();
await expect.poll(() => store.all('SELECT data FROM employees').map((r: any) => JSON.parse(r.data)).find((e: any) => e.name === 'Code Reviewer')?.harness).toBe('claude');
if (errors.length) throw new Error(errors.join('\n'));
console.log(JSON.stringify({ status: 'passed', chief: chief.harness }));
await browser.close();
await app.close();
process.exit(0);
