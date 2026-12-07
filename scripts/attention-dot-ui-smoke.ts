import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// The dot means the human needs to check back in, not that text has arrived.
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-dot-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
const make = (name: string) =>
  store.createEmployee(owner.id, { name, role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '' });
const a = make('Builder'), b = make('Reviewer');
const { app, supervisor } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
let next: (() => void) | undefined;
const gate = () => new Promise<void>((resolve) => (next = resolve));
const release = async () => { await expect.poll(() => !!next).toBe(true); const go = next!; next = undefined; go(); };
let ask = false;
supervisor.adapters.codex = {
  info: async () => ({}) as any, dispose: async () => {},
  run: async (input: any) => {
    input.emit({ type: 'text', text: 'Looking into it now.' });
    input.emit({ type: 'activity', id: 't', data: { type: 'tool', title: 'Run tests', state: 'running' } });
    await gate();
    if (ask) { ask = false; await input.decide({ kind: 'permission', title: 'Run a command', detail: 'npm test' }); await gate(); }
    input.emit({ type: 'text', text: 'All done.' });
    input.emit({ type: 'complete' });
  },
} as any;
const send = (employee: any, text: string) => {
  store.accept(owner, employee.dmId, { text, key: uid(), attachments: [], recipients: [employee.id] });
  void supervisor.dispatch();
};
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
mkdirSync('evidence', { recursive: true });
const shot = (n: string) => page.screenshot({ path: `evidence/attention-dot-${n}.png` });
const row = (name: string) => page.locator('.employee-row').filter({ hasText: name });
const dot = (name: string, n: number) => expect(row(name).locator('.unread-dot')).toHaveCount(n);
const working = (name: string) => expect(row(name).locator('.is-working')).toHaveCount(1);
await page.goto(address);
await row('Reviewer').click();

// Mid-tool-call with text already written, in a conversation that is not open.
send(a, 'Fix the build');
await working('Builder');
await expect.poll(() => store.one("SELECT COUNT(*) n FROM messages WHERE text LIKE 'Looking%'").n).toBe(1);
await page.waitForTimeout(800);
await dot('Builder', 0);
await expect(page).not.toHaveTitle(/^\(\d/);
await shot('working-light');
await release();
await dot('Builder', 1);
await expect(page).toHaveTitle(/^\(1\)/);
await shot('finished-light');
await row('Builder').click();
await dot('Builder', 0);

// A reply finishing in the open conversation is read as it lands.
send(a, 'And the tests');
await working('Builder');
await page.waitForTimeout(500);
await release();
await expect(row('Builder').locator('.is-working')).toHaveCount(0);
await page.waitForTimeout(800);
await dot('Builder', 0);
// Let the second message's read settle, then confirm nothing is left unseen.
expect(store.one('SELECT COUNT(*) n FROM inbox WHERE seen=0').n).toBe(0);

// An approval lights the dot at once, stays after opening the chat, and clears when decided.
ask = true;
send(b, 'Check the release');
await working('Reviewer');
await dot('Reviewer', 0);
await release();
await dot('Reviewer', 1);
await page.getByRole('button', { name: 'Toggle theme' }).click();
await shot('approval-dark');
await row('Reviewer').click();
await page.waitForTimeout(600);
await dot('Reviewer', 1);
const decision = store.one("SELECT * FROM decisions WHERE state='pending'");
await supervisor.resolve(owner.id, decision.id, decision.version, { allow: true });
await dot('Reviewer', 0);

// Stopping an agent yourself leaves no dot.
await row('Builder').click();
await release();
await expect(row('Reviewer').locator('.is-working')).toHaveCount(0);
await dot('Reviewer', 1);
await row('Reviewer').click();
await dot('Reviewer', 0);
await row('Builder').click();
send(b, 'Something long');
await working('Reviewer');
supervisor.cancel(owner.id, [...supervisor.active.keys()][0]);
await release();
await expect(row('Reviewer').locator('.is-working')).toHaveCount(0);
await page.waitForTimeout(800);
await dot('Reviewer', 0);

// Mobile drawer, dark then light.
send(b, 'One more');
await release();
await dot('Reviewer', 1);
await page.setViewportSize({ width: 390, height: 844 });
await page.getByRole('button', { name: 'Open navigation' }).click();
await expect(row('Reviewer').locator('.unread-dot')).toBeVisible();
await page.waitForTimeout(400);
await shot('mobile-dark');
await page.getByRole('button', { name: 'Toggle theme' }).click();
await page.waitForTimeout(600);
await shot('mobile-light');
if (errors.length) throw new Error(errors.join('\n'));
console.log(JSON.stringify({ status: 'passed' }));
await browser.close();
await app.close();
process.exit(0);
