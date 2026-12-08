import { chromium, devices, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
// MOBILE_SERVICE=<built service src dir> runs against an installed build instead of this source.
const serviceDir = process.env.MOBILE_SERVICE;
const { Store } = await import(serviceDir ? pathToFileURL(join(serviceDir, 'store.js')).href : '../apps/service/src/store.js');
const { createApp } = await import(serviceDir ? pathToFileURL(join(serviceDir, 'app.js')).href : '../apps/service/src/app.js');

// Photographs Abralo as a phone shows it, screen by screen, so the mobile layout
// can be judged and compared. MOBILE_SHOTS=<dir> MOBILE_DEVICE='iPhone SE' MOBILE_SCHEME=dark
const shots = process.env.MOBILE_SHOTS || join(tmpdir(), 'abralo-mobile-audit');
mkdirSync(shots, { recursive: true });
const deviceName = process.env.MOBILE_DEVICE || 'iPhone 15';
const scheme = (process.env.MOBILE_SCHEME as 'light' | 'dark') || 'light';

const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-mobile-audit-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
const make = (name: string, role: string, harness = 'codex', extra: any = {}) =>
  store.createEmployee(owner.id, { name, role, harness, model: '', cwd: '', instructions: '', ...extra });
const ada = make('Abralo Engineer 2', 'Product', 'claude', { permissionMode: 'bypass' });
make('Grace', 'Research');
make('Linus', 'Infrastructure');
make('Margaret', 'Design');
store.addMessage(ada.dmId, owner.id, owner.name, 'human', 'Can you check the build and tell me what changed since yesterday?');
store.addMessage(
  ada.dmId,
  ada.id,
  ada.name,
  'agent',
  [
    'The build passed, and all 513 tests are green. Three things changed since yesterday:',
    '',
    '1. **Phone pairing** now finishes in under a second.',
    '2. The relay sends a `gone` frame when the caller hangs up, so streams close cleanly.',
    '3. Alerts reach your phone only when you are away from the computer.',
    '',
    '| Check | Result | Time |',
    '| --- | --- | --- |',
    '| Type check | Passed | 24 s |',
    '| Tests | 513 passed, 1 skipped | 7 min |',
    '| Package | Passed | 29 s |',
    '',
    '```ts',
    "const relay = (options.relay || process.env.WORKSPACE_RELAY_URL || DEFAULT_RELAY).replace(/\\/$/, '');",
    '```',
    '',
    'Shall I prepare the update?',
  ].join('\n'),
);
store.addMessage(ada.dmId, owner.id, owner.name, 'human', 'Yes please. Then install the packages.');

let release: (v: any) => void = () => {};
const { app, supervisor } = await createApp(store, { staticRoot: resolve('dist/web') });
supervisor.adapters.claude = supervisor.adapters.codex = {
  info: async () => ({ harness: 'codex', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
  run: async (input: any) => {
    input.emit({ type: 'text', text: 'I need to install the packages first, then I will run the full suite again. ' });
    const answer = await input.decide({ kind: 'permission', title: 'Run npm install', detail: 'npm install --frozen-lockfile', toolName: 'Bash' });
    await new Promise((r) => (release = r));
    input.emit({ type: 'text', text: answer?.allow === false ? 'Understood.' : 'Installed.' });
    input.emit({ type: 'complete', data: { cancelled: false } });
  },
  dispose: async () => {},
} as any;
const origin = await app.listen({ host: '127.0.0.1', port: 0 });

const browser = await chromium.launch({
  channel: process.env.CHROMIUM_PATH ? undefined : 'chrome',
  executablePath: process.env.CHROMIUM_PATH || undefined,
  headless: true,
});
const context = await browser.newContext({ ...devices[deviceName], colorScheme: scheme });
const page = await context.newPage();
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.request.post(origin + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
if (scheme === 'dark') await page.addInitScript(() => localStorage.setItem('theme', 'dark'));
await page.goto(origin);
await page.evaluate(() => (document.documentElement.dataset.remote = 'phone'));
await page.waitForTimeout(1500);
const tag = `${deviceName.replace(/\s+/g, '')}-${scheme}`;
const shot = async (name: string, p: Page = page) => {
  await p.waitForTimeout(350);
  await p.screenshot({ path: join(shots, `${tag}-${name}.png`) });
};
const overflow = async (label: string) => {
  const wide = await page.evaluate(() => {
    const w = document.documentElement.clientWidth;
    return [...document.querySelectorAll<HTMLElement>('body *')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.right > w + 1 && getComputedStyle(el).position !== 'fixed';
      })
      .slice(0, 8)
      .map((el) => `${el.tagName.toLowerCase()}.${String(el.className).split(' ').join('.')} right=${Math.round(el.getBoundingClientRect().right)}`);
  });
  if (wide.length) console.log(`overflow @ ${label}:`, wide);
};

await shot('01-conversation');
if (process.env.MOBILE_PROBE) console.log(await page.evaluate(() => [...document.querySelectorAll('.message')].slice(-1).map((m) => [...m.querySelectorAll(':scope > *, :scope > .message-content > *')].map((c) => `${c.tagName}.${c.className} ${Math.round(c.getBoundingClientRect().top)}-${Math.round(c.getBoundingClientRect().bottom)} mt=${getComputedStyle(c).marginTop} mb=${getComputedStyle(c).marginBottom}`).join(' | '))));
await overflow('conversation');
await page.locator('textarea').first().tap();
await shot('02-composer-focus');
await page.locator('textarea').first().fill('Please install the packages');
await page.getByRole('button', { name: 'Send message' }).tap();
await page.getByRole('button', { name: 'Allow this action' }).waitFor({ timeout: 20000 }).catch(() => {});
await shot('03-approval');
await page.locator('textarea').first().fill('Also run the linter');
await shot('03b-running-typed');
if (process.env.MOBILE_PROBE) console.log(await page.evaluate(() => [...document.querySelectorAll('.composer-controls > *, .composer-tools > *, .composer-actions > *')].concat([...document.querySelectorAll('.composer-controls, .permission-trigger')]).map((e) => `${e.tagName}.${e.className} sw=${e.scrollWidth} gap=${getComputedStyle(e).columnGap} pad=${getComputedStyle(e).paddingLeft}/${getComputedStyle(e).paddingRight} w=${Math.round(e.getBoundingClientRect().width)} disp=${getComputedStyle(e).display}`).join(' | ')));
await page.locator('textarea').first().fill('');
await overflow('approval');
await page.locator('.mobile-menu').first().tap().catch(() => {});
await shot('04-sidebar');
await page.locator('.scrim').tap().catch(() => {});
for (const [name, label] of [
  ['05-goals', /Goals/],
] as const) {
  await page.locator('.mobile-menu').first().tap().catch(() => {});
  await page.waitForTimeout(300);
  const target = page.locator('.sidebar').getByRole('button', { name: label }).first();
  if (await target.count()) {
    await target.tap();
    await shot(name);
    await overflow(name);
    await page.keyboard.press('Escape');
  } else console.log('no sidebar button for', label);
}
await page.locator('.mobile-menu').first().tap().catch(() => {});
await page.waitForTimeout(300);
await page.locator('.workspace-name').first().tap().catch(() => {});
await shot('06-workspace-menu');
const settings = page.getByRole('menuitem', { name: /settings/i }).first();
if (await settings.count()) {
  await settings.tap();
  await shot('06b-settings');
  await overflow('settings');
  await page.keyboard.press('Escape');
} else {
  console.log('no settings menu item');
  await page.keyboard.press('Escape');
}
await page.locator('.mobile-menu').first().tap().catch(() => {});
await page.waitForTimeout(300);
const phoneButton = page.getByRole('button', { name: 'Your phone' });
if (await phoneButton.count()) {
  await phoneButton.tap();
  await shot('07-phone-settings');
  await page.keyboard.press('Escape');
}
release(null);
console.log(JSON.stringify({ shots, tag, errors }));
await browser.close();
const closing = app.close();
app.server.closeAllConnections();
await closing;
process.exit(0);
