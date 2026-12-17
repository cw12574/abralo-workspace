import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// A message sent while an agent works reaches it without stopping it, and the reply
// continues below that message. An expired sign-in shows one clear card.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-mid-task-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: true });
const agent = store.createEmployee(owner.id, { name: 'Running Engineer', role: 'Engineering', harness: 'claude', model: '', cwd: '', instructions: '' });
const { app, supervisor } = await createApp(store);
let release = () => {};
supervisor.adapters.claude = {
  info: async () => ({ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '' }),
  run: async (input: any) => {
    input.emit({ type: 'text', text: 'Pulling the live data to calculate both correlations.' });
    input.emit({ type: 'activity', id: 'b1', data: { type: 'tool', title: 'Bash', state: 'complete' } });
    input.emit({ type: 'text', text: 'Railway rejected the key; checking alternatives.' });
    await new Promise<void>((r) => { release = r; input.signal.addEventListener('abort', () => r(), { once: true }); });
    if (input.signal.aborted) return input.emit({ type: 'complete', data: { cancelled: true } });
    input.emit({ type: 'activity', id: 'b2', data: { type: 'tool', title: 'Bash', state: 'complete' } });
    input.emit({ type: 'text', text: 'Reconnected. Aerobic load vs fitness r = 0.41; mechanical load vs fitness r = 0.63.' });
    input.emit({ type: 'complete', data: { cancelled: false } });
  },
  steer: async () => true,
  dispose: async () => {},
} as any;
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
mkdirSync('evidence', { recursive: true });
await page.goto(address);
await page.getByRole('button', { name: 'Running Engineer', exact: true }).click();
const box = page.getByRole('textbox', { name: 'Message', exact: true });
await box.fill('Can you measure both correlations on the live data?');
await page.getByRole('button', { name: 'Send message', exact: true }).click();
await page.getByText('checking alternatives', { exact: false }).waitFor();
await expect(page.getByText('reads new messages at the next step')).toHaveCount(0);
await box.fill('You can reconnect to Railway');
await page.getByRole('button', { name: 'Send message', exact: true }).click();
await expect.poll(() => store.one("SELECT COUNT(*) n FROM messages WHERE author_id=? AND text=''", agent.id).n).toBe(1);
release();
await page.getByText('mechanical load vs fitness', { exact: false }).waitFor();
// Order on screen: first part of the reply, the human message, then the continuation.
const texts = await page.locator('.message').allInnerTexts();
const at = (needle: string) => texts.findIndex((t) => t.includes(needle));
if (!(at('checking alternatives') < at('You can reconnect') && at('You can reconnect') < at('mechanical load'))) throw new Error('Reply is not split around the message: ' + JSON.stringify(texts));
if (await page.locator('.run-status').count()) throw new Error('A finished reply still shows a live status');
for (const theme of ['light', 'dark']) {
  await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
  await page.screenshot({ path: `evidence/mid-task-reply-${theme}.png` });
}
// An expired sign-in, as the broker records it.
const connection = uid();
store.run('INSERT INTO connections VALUES(?,?,?,?,?,?)', connection, owner.id, 'railway', 'railway', 'awaiting_authorization',
  JSON.stringify({ expired: 'sign-in', conversationId: agent.dmId, employeeId: agent.id, employeeName: agent.name, waiting: [] }));
store.emit('connection.ready', agent.dmId, { id: connection, state: 'awaiting_authorization' }, owner.id);
await page.reload();
await page.getByText('Your Railway sign-in expired. Sign in again and Running Engineer will carry on.').waitFor();
await expect(page.getByRole('button', { name: 'Sign in to Railway again' })).toBeVisible();
await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
await page.screenshot({ path: 'evidence/expired-signin-light.png' });
await page.setViewportSize({ width: 390, height: 844 });
await page.screenshot({ path: 'evidence/expired-signin-phone.png' });
// Nobody had signed in yet: the card must not claim that a sign-in expired.
store.run('UPDATE connections SET data=? WHERE id=?',
  JSON.stringify({ expired: 'first', conversationId: agent.dmId, employeeId: agent.id, employeeName: agent.name, waiting: [] }), connection);
await page.reload();
await page.getByText('Sign in to finish connecting Railway and Running Engineer will carry on.').waitFor();
await expect(page.getByRole('button', { name: 'Sign in to Railway', exact: true })).toBeVisible();
await expect(page.getByText('Sign-in expired')).toHaveCount(0);
await page.screenshot({ path: 'evidence/first-signin-phone.png' });
await page.setViewportSize({ width: 1280, height: 800 });
await page.screenshot({ path: 'evidence/first-signin-light.png' });
if (errors.length) throw new Error(errors.join('\n'));
console.log(JSON.stringify({ status: 'passed' }));
await browser.close();
await app.close();
process.exit(0);
