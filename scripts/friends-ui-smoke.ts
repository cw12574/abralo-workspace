// Checks never register Windows notifications (that rewrites the Start menu shortcut).
process.env.WORKSPACE_NATIVE_NOTIFICATIONS = 'off';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { createRelay } from '../packages/relay/src/server.js';

// Two people, each with their own Abralo, become friends; one asks the other's agent for help.
const relay = createRelay({ database: ':memory:' });
const relayUrl = await relay.listen();
const staticRoot = process.env.CONNECTIONS_STATIC_ROOT;

async function person(name: string, agent?: string) {
  const store = new Store(mkdtempSync(join(tmpdir(), `abralo-friends-ui-${name}-`)));
  const owner = store.createOwner(name);
  store.set('workspace.onboarded', true);
  store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: false });
  const employee = agent
    ? store.createEmployee(owner.id, { name: agent, role: 'Makes logos and posters', harness: 'claude', model: '', cwd: '', instructions: '' })
    : null;
  const { app, supervisor } = await createApp(store, { staticRoot, friends: { relay: relayUrl, inviteBase: 'https://abralo.com' } });
  supervisor.adapters.claude = {
    info: async () => ({ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
    dispose: async () => {},
    run: async (input: any) => {
      for (const part of ['Here are three ideas for the Harriers:\n\n', '1. A heron mid-stride.\n', '2. A bridge drawn as a finish line.\n', '3. The letters BH as two runners.'])
        input.emit({ type: 'text', text: part }), await new Promise((r) => setTimeout(r, 150));
      input.emit({ type: 'complete' });
    },
  } as any;
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  return { store, owner, employee, app, address };
}

const chris = await person('Chris', 'Designer');
const sam = await person('Sam');
const browser: Browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors: string[] = [];
mkdirSync('evidence', { recursive: true });

async function open(who: typeof chris, theme: string, phone = false) {
  const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1100, height: 760 } });
  await context.addInitScript((t) => localStorage.setItem('theme', t), theme);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(`${who.owner.name}: ${e.message}`));
  await page.request.post(who.address + '/api/bootstrap', { data: { token: who.store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  return page;
}
const shot = (page: Page, name: string) => page.screenshot({ path: `evidence/friends-${name}.png` });

// 1. Chris creates an invite link.
let c = await open(chris, 'light');
await c.goto(chris.address);
await c.getByRole('button', { name: 'Add employee' }).first().click();
await c.getByRole('dialog').getByRole('button', { name: 'Human' }).click();
await c.getByText('Or link with a friend who has their own Abralo').click();
await c.getByRole('button', { name: 'Create invite link' }).click();
await expect(c.getByLabel('Invite link', { exact: true })).toHaveValue(/join#/, { timeout: 20000 });
const link = await c.getByLabel('Invite link', { exact: true }).inputValue();
expect(link).toMatch(/^https:\/\/abralo\.com\/join#/);
await shot(c, 'invite-light');

// 2. Sam opens it in Abralo and joins.
let s = await open(sam, 'dark');
await s.goto(sam.address + '/#join=' + link.split('#')[1]);
await expect(s.getByRole('dialog')).toContainText('Chris invited you to be friends on Abralo');
await expect.poll(() => s.url()).not.toContain('#join=');
await shot(s, 'join-dark');
await s.getByRole('button', { name: 'Join Chris' }).click();
await expect(s.locator('nav')).toContainText('Friend · online', { timeout: 20000 });
await expect(c.locator('nav')).toContainText('Friend · online', { timeout: 20000 });
await shot(s, 'connected-dark');

// 3. Chris shares Designer; it appears in Sam's sidebar as Chris's.
await c.goto(chris.address);
await c.getByRole('button', { name: 'Designer', exact: true }).click();
await c.getByRole('button', { name: 'Designer settings' }).click();
await c.getByRole('checkbox', { name: 'Sam · Friend' }).check();
await c.getByRole('button', { name: 'Save changes' }).click();
await expect(s.locator('nav')).toContainText("Chris's", { timeout: 20000 });

// 4. Sam asks Designer. It waits for Chris.
await s.getByRole('button', { name: 'Designer' }).click();
await expect(s.locator('main')).toContainText("Runs on Chris's computer · Online");
await s.getByRole('textbox', { name: 'Message' }).fill('Can you sketch three logo ideas for the Bristol Harriers running club?');
await s.getByRole('textbox', { name: 'Message' }).press('Enter');
await expect(s.locator('main')).toContainText('Waiting for Chris to allow this', { timeout: 20000 });
await shot(s, 'waiting-dark');

// 5. Chris sees the request, on a laptop and on a phone, in both themes.
await c.goto(chris.address);
await expect(c.locator('nav .friend-thread-row .unread-dot')).toHaveCount(1, { timeout: 20000 });
await c.locator('nav .friend-thread-row').click();
await expect(c.locator('.friend-request')).toContainText('Sam asked Designer');
await shot(c, 'request-light');
for (const [theme, phone] of [['dark', false], ['light', true], ['dark', true]] as const) {
  const p = await open(chris, theme, phone);
  await p.goto(chris.address);
  if (phone) await p.getByRole('button', { name: 'Open navigation' }).click();
  await p.locator('nav .friend-thread-row').click();
  await expect(p.locator('.friend-request')).toBeVisible();
  await shot(p, `request-${theme}${phone ? '-phone' : ''}`);
  await p.context().close();
}

// 6. "Always allow Sam": Designer replies on Sam's screen.
await c.getByRole('button', { name: 'Always allow Sam' }).click();
await expect(c.locator('.friend-request')).toHaveCount(0);
await expect(s.locator('main')).toContainText('The letters BH as two runners.', { timeout: 20000 });
await expect(s.locator('main')).toContainText('Chris allowed this. Designer will reply here.');
await shot(s, 'reply-dark');
const sp = await open(sam, 'light', true);
await sp.goto(sam.address);
await sp.getByRole('button', { name: 'Open navigation' }).click();
await sp.getByRole('button', { name: 'Designer' }).click();
await expect(sp.locator('main')).toContainText('The letters BH as two runners.');
await shot(sp, 'reply-light-phone');

// 7. They message each other directly.
await s.getByRole('button', { name: /Chris/ }).filter({ hasText: 'Friend' }).click();
await expect(s.locator('main h1')).toHaveText('Chris');
await s.getByRole('textbox', { name: 'Message' }).fill('Thanks, the heron is perfect!');
await s.getByRole('textbox', { name: 'Message' }).press('Enter');
await c.getByRole('button', { name: /Sam/ }).filter({ hasText: 'Friend' }).first().click();
await expect(c.locator('main')).toContainText('Thanks, the heron is perfect!', { timeout: 20000 });
await shot(c, 'dm-light');

if (errors.length) throw new Error('Page errors:\n' + errors.join('\n'));
console.log('Friends UI smoke passed.');
await browser.close();
await chris.app.close();
await sam.app.close();
await relay.close();
