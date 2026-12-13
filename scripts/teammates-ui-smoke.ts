// Checks never register Windows notifications (that rewrites the Start menu shortcut).
process.env.WORKSPACE_NATIVE_NOTIFICATIONS = 'off';
import { chromium, devices, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { createRelay } from '../packages/relay/src/server.js';

// Teammates, as people use them: the owner invites someone from the sidebar, the
// teammate opens the link in a browser on their own computer, and they work together.
// The relay runs on 127.0.0.2 so the teammate is on a different origin, as in real life.
// Run after `vite build`: node --import tsx scripts/teammates-ui-smoke.ts
const shots = process.env.TEAMMATE_SHOTS || join(tmpdir(), 'abralo-teammate-shots');
mkdirSync(shots, { recursive: true });
const relay = createRelay({ database: ':memory:', publicDir: resolve('packages/relay/public') });
const relayUrl = await relay.listen(0, '127.0.0.2');

const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-teammates-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Northwind');
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: false });
const agent = store.createEmployee(owner.id, { name: 'Ada', role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '' });
store.createEmployee(owner.id, { name: 'Rowan', role: 'Research', harness: 'codex', model: '', cwd: '', instructions: '' });
store.addMessage(agent.dmId, owner.id, owner.name, 'human', 'Can you check the build?');
store.addMessage(agent.dmId, agent.id, agent.name, 'agent', 'The build passed, and all 502 tests are green.');
let origin = '';
const { app, supervisor } = await createApp(store, {
  staticRoot: resolve('dist/web'),
  phones: { relay: relayUrl, origin: () => origin },
});
supervisor.adapters.codex = {
  info: async () => ({ harness: 'codex', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
  run: async (input: any) => {
    await new Promise((r) => setTimeout(r, 300));
    input.emit({ type: 'text', text: 'Hi Sam, I’ll take a look now.' });
    input.emit({ type: 'complete', data: { cancelled: false } });
  },
  dispose: async () => {},
} as any;
origin = await app.listen({ host: '127.0.0.1', port: 0 });

const browser = await chromium.launch({ channel: process.env.CHROMIUM_PATH ? undefined : 'chrome', executablePath: process.env.CHROMIUM_PATH || undefined, headless: true });
const errors: string[] = [];
const watch = (page: Page, who: string) => {
  page.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errors.push(`${who} console: ${m.text()}`));
};
const shot = async (page: Page, name: string) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(shots, name + '.png') });
};

async function ownerPage(theme: string, phone = false) {
  const context = await browser.newContext(phone ? { ...devices['iPhone 15'] } : { viewport: { width: 1280, height: 820 } });
  await context.addInitScript((t) => localStorage.setItem('theme', t), theme);
  const page = await context.newPage();
  watch(page, 'owner');
  await page.request.post(origin + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  await page.goto(origin);
  return page;
}

// ---------------------------------------------------------------- owner invites
const laptop = await ownerPage('light');
await laptop.getByRole('button', { name: 'Invite a teammate' }).click();
const dialog = laptop.getByRole('dialog');
await expect(dialog.getByRole('heading', { name: 'Invite a teammate' })).toBeVisible();
await expect(dialog.getByRole('checkbox', { name: /work with your 2 agents/ })).toBeChecked();
await dialog.getByLabel('Their name').fill('Sam Patel');
await shot(laptop, '1-owner-invite-light');
await dialog.getByRole('button', { name: 'Get invite link' }).click();
const linkField = dialog.getByLabel('Link for Sam');
await expect(linkField).toHaveValue(/\/pair#/, { timeout: 20000 });
const url = await linkField.inputValue();
await expect(dialog.getByText('Invited')).toBeVisible();
await shot(laptop, '2-owner-link-light');
await dialog.getByRole('button', { name: 'Close' }).click().catch(() => laptop.keyboard.press('Escape'));
await expect(laptop.locator('nav')).toContainText('Sam Patel');
await expect(laptop.locator('nav')).toContainText('Invited');

// ------------------------------------------------- teammate, on their own computer
const teammateContext = await browser.newContext({ viewport: { width: 1280, height: 820 }, colorScheme: 'dark' });
const teammate = await teammateContext.newPage();
watch(teammate, 'teammate');
await teammate.goto(url);
await expect(teammate.getByRole('heading', { name: 'Connected' })).toBeVisible({ timeout: 20000 });
await expect(teammate.getByText('This browser can now reach Northwind.')).toBeVisible();
await shot(teammate, '3-teammate-connected-dark');
await teammate.getByRole('button', { name: 'Open Abralo' }).click();
await expect(teammate.locator('#root')).not.toBeEmpty({ timeout: 20000 });
await expect(teammate.locator('nav')).toContainText('Ada', { timeout: 20000 });
await expect(teammate.locator('nav')).toContainText('Rowan');
await expect(teammate.locator('nav')).toContainText('Chris');
// Members don't get the owner's own controls.
await expect(teammate.getByRole('button', { name: 'Invite a teammate' })).toHaveCount(0);
await expect(teammate.getByRole('button', { name: 'Your phone' })).toHaveCount(0);
await shot(teammate, '4-teammate-workspace-dark');

// The owner sees Sam arrive.
await expect(laptop.locator('nav')).toContainText('Online', { timeout: 20000 });
await shot(laptop, '5-owner-sidebar-online-light');

// Sam asks Ada something, and messages Chris.
await teammate.locator('nav').getByRole('button', { name: /^Ada/ }).first().click();
const box = teammate.locator('textarea').first();
await box.fill('Hi Ada, Sam here. Can you look at the checkout bug?');
await teammate.getByRole('button', { name: 'Send message' }).click();
await expect(teammate.getByText('Hi Sam, I’ll take a look now.')).toBeVisible({ timeout: 20000 });
await shot(teammate, '6-teammate-asks-agent-dark');
await teammate.locator('nav').getByRole('button', { name: /Chris/ }).click();
await expect(teammate.getByText('Hi Sam, I’ll take a look now.')).toHaveCount(0, { timeout: 10000 });
const chrisBox = teammate.getByRole('textbox', { name: /message/i }).first();
await chrisBox.click();
await chrisBox.pressSequentially('I’m in. Thanks for the invite!');
await teammate.getByRole('button', { name: 'Send message' }).click();
await expect(teammate.getByText('I’m in. Thanks for the invite!')).toBeVisible({ timeout: 20000 });
await laptop.locator('nav').getByRole('button', { name: /Sam Patel/ }).click();
await expect(laptop.getByText('I’m in. Thanks for the invite!')).toBeVisible({ timeout: 20000 });
await shot(laptop, '7-owner-reads-teammate-light');

// --------------------------------------------- the same, dark and on a phone-size screen
const dark = await ownerPage('dark');
await dark.getByRole('button', { name: 'Invite a teammate' }).click();
await expect(dark.getByRole('dialog').getByText('Online')).toBeVisible();
await shot(dark, '8-owner-invite-dark');
const phone = await ownerPage('light', true);
await phone.getByRole('button', { name: /navigation|menu/i }).first().click().catch(() => {});
await phone.getByRole('button', { name: 'Invite a teammate' }).click();
await phone.getByRole('dialog').getByLabel('Their name').fill('Jo');
await shot(phone, '9-owner-invite-phone');

// --------------------------------------------- Add employee → Human leads with the same
await laptop.getByRole('button', { name: 'Add employee' }).first().click();
await laptop.getByRole('dialog').getByRole('button', { name: 'Human' }).click();
await expect(laptop.getByRole('dialog').getByLabel('Their name')).toBeVisible();
await shot(laptop, '10-owner-add-human-light');
await laptop.keyboard.press('Escape');

// ---------------------------------------------------------------- removal
await dark.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
await shot(dark, '11-owner-remove-confirm-dark');
await dark.getByRole('dialog').getByRole('button', { name: 'Remove Sam' }).click();
await expect(dark.getByRole('dialog').getByText('Sam Patel')).toHaveCount(0, { timeout: 10000 });
await teammate.reload();
await expect(teammate.getByText(/disconnected from Northwind/)).toBeVisible({ timeout: 30000 });
await shot(teammate, '12-teammate-removed-dark');

await browser.close();
await app.close();
await relay.close();
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log('teammates UI smoke passed; screenshots in', shots);
