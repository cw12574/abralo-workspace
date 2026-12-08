import { chromium, devices, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { createRelay } from '../packages/relay/src/server.js';

// Phone access, as a person uses it: show a code on the computer, "scan" it on a
// phone, and use Abralo on the phone through the relay. The relay runs on
// 127.0.0.2 so the phone is on a different origin from the computer, as in real life.
const shots = process.env.PHONE_SHOTS || join(tmpdir(), 'abralo-phone-shots');
mkdirSync(shots, { recursive: true });
const relay = createRelay({ database: ':memory:', publicDir: resolve('packages/relay/public') });
const relayUrl = await relay.listen(0, '127.0.0.2');
// The phone's keys travel to the Home Screen app in a cookie; the relay must never receive it.
const leaked: string[] = [];
relay.server.prependListener('request', (req) => {
  if (String(req.headers.cookie || '').includes('abralo_pair=')) leaked.push(req.url || '');
});

const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-phone-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
const agent = store.createEmployee(owner.id, { name: 'Ada', role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '' });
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
    await new Promise((r) => setTimeout(r, 400));
    if (/install/i.test(JSON.stringify(input.prompt ?? input.text ?? input))) {
      input.emit({ type: 'text', text: 'I need to install the packages first. ' });
      const answer = await input.decide({ kind: 'permission', title: 'Run npm install', detail: 'npm install', toolName: 'Bash' });
      input.emit({ type: 'text', text: answer?.allow === false ? 'Understood, I left them alone.' : 'Installed, and the tests pass.' });
    } else input.emit({ type: 'text', text: 'On it. I can see your message from the phone.' });
    input.emit({ type: 'complete', data: { cancelled: false } });
  },
  dispose: async () => {},
} as any;
origin = await app.listen({ host: '127.0.0.1', port: 0 });

const browser = await chromium.launch({ channel: process.env.CHROMIUM_PATH ? undefined : 'chrome', executablePath: process.env.CHROMIUM_PATH || undefined, headless: true });
const errors: string[] = [];
const watch = (page: Page, who: string) => {
  page.on('pageerror', (e) => errors.push(`${who}: ${e.message}`));
  page.on('console', (m) => m.type() === 'error' && errors.push(`${who} console: ${m.text()}`));
};

// ---------------------------------------------------------------- computer
const laptop = await browser.newPage({ viewport: { width: 1280, height: 820 } });
watch(laptop, 'computer');
await laptop.request.post(origin + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
await laptop.goto(origin);
await laptop.getByRole('button', { name: 'Your phone' }).click();
await expect(laptop.getByRole('heading', { name: 'Abralo on your phone' })).toBeVisible();
await laptop.screenshot({ path: join(shots, '1-computer-phone-tab.png') });
const created = laptop.waitForResponse((r) => r.url().endsWith('/api/phones') && r.request().method() === 'POST');
await laptop.getByRole('button', { name: 'Connect your phone' }).click();
const code = await (await created).json();
await expect(laptop.getByRole('img', { name: 'Pairing code' })).toBeVisible();
await laptop.waitForTimeout(600);
await laptop.screenshot({ path: join(shots, '2-computer-code.png') });

// ------------------------------------------------------------------- phone
const phoneContext = await browser.newContext({ ...devices['iPhone 15'], colorScheme: (process.env.PHONE_SCHEME as any) || 'light' });
const phone = await phoneContext.newPage();
watch(phone, 'phone');
await phone.goto(code.url);
await expect(phone.getByRole('heading', { name: 'Connected' })).toBeVisible({ timeout: 20000 });
await phone.waitForTimeout(600);
await phone.screenshot({ path: join(shots, '3-phone-connected.png') });
// The computer notices by itself.
await expect(laptop.getByText('iPhone is connected')).toBeVisible({ timeout: 10000 });
await laptop.waitForTimeout(600);
await laptop.screenshot({ path: join(shots, '4-computer-paired.png') });

await phone.getByRole('button', { name: 'Continue in Safari' }).click();
// Abralo itself, from the computer, through the tunnel.
await expect(phone.locator('#root')).not.toBeEmpty({ timeout: 20000 });
await phone.waitForTimeout(1500);
await phone.screenshot({ path: join(shots, '5-phone-app.png') });
const opened = await phone.evaluate(() => location.href);
console.log('phone is at', opened);

// Ada's conversation opens first; send a message from the phone.
await expect(phone.getByText('all 502 tests are green')).toBeVisible({ timeout: 15000 });
await phone.screenshot({ path: join(shots, '6-phone-conversation.png') });
const box = phone.locator('textarea').first();
await box.fill('Hello from my phone');
await phone.getByRole('button', { name: 'Send message' }).click();
await expect(phone.getByText('I can see your message from the phone.')).toBeVisible({ timeout: 20000 });
await phone.screenshot({ path: join(shots, '7-phone-reply.png') });
// The computer sees the same conversation.
expect(store.all('SELECT text FROM messages WHERE conversation_id=?', agent.dmId).map((m: any) => m.text)).toContain('Hello from my phone');

// A message's actions appear when it is tapped, not all the time.
const first = phone.locator('.message').first();
await expect(first.locator('.message-actions')).toHaveCSS('opacity', '0');
await first.locator('.prose, p').first().tap();
await expect(first.locator('.message-actions')).toHaveCSS('opacity', '1');
await phone.screenshot({ path: join(shots, '7b-phone-tapped.png') });
await expect(phone.getByRole('button', { name: 'Dictate' })).toBeVisible();

// The agent needs approval: Stop is there while it works, and Allow works from the phone.
await box.fill('Please install the packages');
await phone.getByRole('button', { name: 'Send message' }).click();
await expect(phone.getByRole('button', { name: 'Allow this action' })).toBeVisible({ timeout: 20000 });
await expect(phone.locator('.composer .stop')).toBeVisible();
await phone.waitForTimeout(400);
await phone.screenshot({ path: join(shots, '9-phone-approval.png') });
await phone.getByRole('button', { name: 'Allow this action' }).click();
await expect(phone.getByText('Installed, and the tests pass.')).toBeVisible({ timeout: 20000 });
await expect(phone.locator('.composer .stop')).toHaveCount(0, { timeout: 10000 });
await phone.screenshot({ path: join(shots, '10-phone-allowed.png') });

// Dark mode, as the phone prefers it.
await phone.emulateMedia({ colorScheme: 'dark' });
await phone.waitForTimeout(500);
await phone.screenshot({ path: join(shots, '11-phone-dark.png') });
await phone.emulateMedia({ colorScheme: 'light' });

// Added to the Home Screen: a fresh app with only Safari's cookies picks up the pairing.
const homeScreen = await browser.newContext({ ...devices['iPhone 15'] });
await homeScreen.addCookies(await phoneContext.cookies());
const home = await homeScreen.newPage();
watch(home, 'home screen');
await home.goto(relayUrl + '/');
await expect(home.getByText('all 502 tests are green')).toBeVisible({ timeout: 30000 });
expect(await home.context().cookies()).not.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'abralo_pair' })]));
await home.screenshot({ path: join(shots, '12-home-screen-app.png') });
expect(leaked).toEqual([]);

// The computer goes to sleep: the phone says so, calmly, and comes back by itself.
await laptop.close();
const closing = app.close();
app.server.closeAllConnections();
await closing;
await phone.reload();
await expect(phone.getByRole('heading', { name: /asleep/ })).toBeVisible({ timeout: 20000 });
await phone.waitForTimeout(600);
await phone.screenshot({ path: join(shots, '8-phone-asleep.png') });

console.log(JSON.stringify({ ok: true, shots, errors }, null, 2));
await browser.close();
await relay.close();
process.exit(0);
