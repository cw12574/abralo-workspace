import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Keep the fixture away from this computer's Windows notification shortcut.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-unread-ui-')));
const owner = store.createOwner('Tester');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
const make = (name: string) =>
  store.createEmployee(owner.id, { name, role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '' });
const [builder, reviewer, asker] = ['Builder', 'Reviewer', 'Asker'].map(make);
for (const e of [builder, reviewer]) store.addMessage(e.dmId, owner.id, 'Tester', 'human', 'Hello ' + e.name);
const { app, supervisor } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
// Never start a real agent from this check.
supervisor.adapters.codex = {
  info: async () => ({}) as any,
  run: async (input: any) => input.emit({ type: 'complete', data: { cancelled: false } }),
  dispose: async () => {},
} as any;
const request = store.addMessage(asker.dmId, owner.id, 'Tester', 'human', 'Deploy');
const runId = uid();
store.run(
  'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  runId, asker.dmId, null, owner.id, asker.id, request.id, request.id, 'completed', now(), now(), 'k',
);
store.run("INSERT INTO decisions(id,run_id,user_id,state,data) VALUES(?,?,?,'pending','{}')", uid(), runId, owner.id);
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
mkdirSync('evidence', { recursive: true });
const row = (name: string) => page.locator('.employee-row').filter({ hasText: name });
const dot = (name: string, n: number) => expect(row(name).locator('.unread-dot')).toHaveCount(n);
const menu = page.locator('.employee-menu');
const item = (name: string) => menu.getByRole('menuitem', { name, exact: true });

await page.goto(address);
await row('Builder').click();
await dot('Reviewer', 0);
await row('Reviewer').click({ button: 'right' });
await expect(item('Mark as unread')).toBeFocused();
await expect(row('Builder')).toHaveAttribute('aria-current', 'page');
await page.screenshot({ path: 'evidence/mark-unread-menu-light.png' });
await item('Mark as unread').click();
await expect(menu).toHaveCount(0);
await dot('Reviewer', 1);
await expect(page).toHaveTitle(/^\(/);
await page.screenshot({ path: 'evidence/mark-unread-marked-light.png' });
await page.reload();
await dot('Reviewer', 1);
// Marked read again from the same place.
await row('Reviewer').click({ button: 'right' });
await item('Mark as read').click();
await dot('Reviewer', 0);
// The open conversation keeps its mark while it stays on screen, then clears when chosen again.
await row('Builder').click();
await row('Builder').click({ button: 'right' });
await item('Mark as unread').click();
await dot('Builder', 1);
await page.evaluate(() => window.dispatchEvent(new Event('focus')));
await page.waitForTimeout(1000);
await dot('Builder', 1);
await row('Reviewer').click();
await dot('Builder', 1);
await row('Builder').click();
await dot('Builder', 0);
// A question can only be answered, not marked read.
await dot('Asker', 1);
await row('Asker').click({ button: 'right' });
await expect(item('Waiting for your answer')).toHaveAttribute('aria-disabled', 'true');
await page.keyboard.press('Escape');
await expect(menu).toHaveCount(0);
await expect(row('Asker')).toBeFocused();
// Keyboard only.
await row('Reviewer').focus();
await page.keyboard.press('Shift+F10');
await expect(item('Mark as unread')).toBeFocused();
await page.keyboard.press('Enter');
await dot('Reviewer', 1);
await expect(row('Reviewer')).toBeFocused();
// Clicking elsewhere closes it and changes nothing.
await row('Builder').click({ button: 'right' });
await expect(menu).toBeVisible();
await page.mouse.click(800, 300);
await expect(menu).toHaveCount(0);
await dot('Builder', 0);
// Replying clears your own mark.
await row('Builder').click();
await row('Builder').click({ button: 'right' });
await item('Mark as unread').click();
await dot('Builder', 1);
await page.getByRole('textbox', { name: 'Message', exact: true }).fill('On it');
await page.getByRole('button', { name: 'Send message', exact: true }).click();
await expect.poll(() => store.one("SELECT COUNT(*) n FROM settings WHERE key LIKE 'conversation.unread.%' || ?", builder.dmId).n).toBe(0);
// Phone: a long press raises the same menu, and it stays on screen.
await page.setViewportSize({ width: 390, height: 844 });
await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
await page.getByRole('button', { name: 'Open navigation' }).click();
await row('Reviewer').dispatchEvent('contextmenu', { bubbles: true, cancelable: true, button: 0 });
await expect(item('Mark as read')).toBeVisible();
const box = (await menu.boundingBox())!;
if (box.x < 0 || box.x + box.width > 390 || box.y + box.height > 844) throw new Error('Menu leaves the screen');
await page.screenshot({ path: 'evidence/mark-unread-phone-dark.png' });
await item('Mark as read').click();
await dot('Reviewer', 0);
if (errors.length) throw new Error(errors.join('\n'));
console.log(JSON.stringify({ status: 'passed' }));
await browser.close();
await app.close();
process.exit(0);
