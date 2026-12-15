// Checks never register Windows notifications (that rewrites the Start menu shortcut).
process.env.WORKSPACE_NATIVE_NOTIFICATIONS = 'off';
import { chromium, devices, expect, type Page } from '@playwright/test';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// "Talk to the founder", as a new person meets it: nothing until their first agent
// reply finishes, then one small card; sending reaches abralo.com (a local stand-in
// here) from the service; dismissing hides it for good; Settings keeps a way in.
// Run after `vite build`: node --import tsx scripts/founder-ui-smoke.ts
const shots = process.env.FOUNDER_SHOTS || join(tmpdir(), 'abralo-founder-shots');
mkdirSync(shots, { recursive: true });

const received: { body: any; origin?: string }[] = [];
const site = createServer((req, res) => {
  let text = '';
  req.on('data', (c) => (text += c));
  req.on('end', () => {
    received.push({ body: JSON.parse(text), origin: req.headers.origin });
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  });
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', () => r()));
const siteUrl = `http://127.0.0.1:${(site.address() as any).port}/api/early-access`;

async function workspace(name: string) {
  const store = new Store(mkdtempSync(join(tmpdir(), `workspace-founder-ui-${name}-`)));
  const owner = store.createOwner('Morgan');
  store.set('workspace.onboarded', true);
  store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: false });
  const agent = store.createEmployee(owner.id, { name: 'Ada', role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '' });
  store.createEmployee(owner.id, { name: 'Rowan', role: 'Design', harness: 'codex', model: '', cwd: '', instructions: '' });
  const { app, supervisor } = await createApp(store, { staticRoot: resolve('dist/web'), founderContact: { url: siteUrl } });
  supervisor.adapters.codex = {
    info: async () => ({ harness: 'codex', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
    run: async (input: any) => {
      for (const part of ['I read the repository. ', 'The build is green, and the README covers setup well.'])
        input.emit({ type: 'text', text: part }), await new Promise((r) => setTimeout(r, 250));
      input.emit({ type: 'complete', data: { cancelled: false } });
    },
    dispose: async () => {},
  } as any;
  supervisor.catalogue.accept('codex', { harness: 'codex', installed: true, authenticated: true, version: 'x', detail: '' } as any);
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  return { store, owner, agent, app, origin };
}

const browser = await chromium.launch({ channel: process.env.CHROMIUM_PATH ? undefined : 'chrome', executablePath: process.env.CHROMIUM_PATH || undefined, headless: true });
const errors: string[] = [];
async function open(w: Awaited<ReturnType<typeof workspace>>, theme: string, phone = false) {
  const context = await browser.newContext(phone ? { ...devices['iPhone 15'] } : { viewport: { width: 1280, height: 820 } });
  await context.addInitScript((t) => localStorage.setItem('theme', t), theme);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.request.post(w.origin + '/api/bootstrap', { data: { token: w.store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  await page.goto(w.origin);
  return page;
}
const shot = async (page: Page, name: string) => {
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(shots, name + '.png') });
};
const card = (page: Page) => page.getByRole('region', { name: 'A note from Abralo’s founder' });
const ask = async (page: Page) => {
  await page.locator('textarea').first().fill('Can you look over the repository?');
  await page.getByRole('button', { name: 'Send message' }).click();
  await expect(page.getByText('the README covers setup well')).toBeVisible({ timeout: 20000 });
};

// ------------------------------------------------- 1. after the first reply, then send
const first = await workspace('send');
let page = await open(first, 'light');
await expect(page.getByText('Ask a question or give them something to work on.')).toBeVisible({ timeout: 20000 });
await expect(card(page)).toHaveCount(0);
await ask(page);
await expect(card(page)).toBeVisible({ timeout: 10000 });
await expect(card(page)).toContainText('I’m Chris, I built Abralo. I read every note.');
await expect(card(page)).toContainText('Email chris@abralo.com any time to have it deleted.');
await card(page).scrollIntoViewIfNeeded();
await shot(page, '1-card-light');
await card(page).getByLabel('Your email').fill('sam@example.com');
await card(page).getByLabel(/What are you building/).fill('Running a two-person design studio');
await shot(page, '2-card-filled-light');
expect(received).toHaveLength(0);
await card(page).getByRole('button', { name: 'Send to Chris' }).click();
await expect(card(page)).toContainText('I’ll write back to you personally');
await shot(page, '3-card-thanks-light');
expect(received).toEqual([{ body: { email: 'sam@example.com', project: 'Running a two-person design studio', source: 'app' }, origin: undefined }]);
await page.reload();
await expect(page.getByText('the README covers setup well')).toBeVisible({ timeout: 20000 });
await expect(card(page)).toHaveCount(0);
// Settings remembers it went; writing again is a deliberate second step.
await page.getByRole('button', { name: 'Workspace settings' }).click();
await expect(page.getByText('You’ve written to Chris.')).toBeVisible();
await page.getByRole('button', { name: 'Write to Chris again' }).click();
const again = page.getByRole('dialog').filter({ hasText: 'Talk to the founder' });
await expect(again).toContainText('You’ve already written to Chris.');
await expect(again.getByLabel('Your email')).toHaveCount(0);
await shot(page, '3b-settings-already-sent-light');
await again.getByRole('button', { name: 'Write another note' }).click();
await expect(again.getByLabel('Your email')).toBeVisible();
expect(received).toHaveLength(1);

// ----------------------------------------------- 2. dark, phone, and dismissed for good
const second = await workspace('dismiss');
page = await open(second, 'dark');
await ask(page);
await expect(card(page)).toBeVisible({ timeout: 10000 });
await card(page).scrollIntoViewIfNeeded();
await shot(page, '4-card-dark');
const phone = await open(second, 'light', true);
await expect(card(phone)).toBeVisible({ timeout: 20000 });
await card(phone).scrollIntoViewIfNeeded();
await shot(phone, '5-card-phone');
// It belongs to Ada's conversation only, even after Rowan replies too.
await page.getByRole('navigation').getByText('Rowan', { exact: true }).click();
await ask(page);
await page.waitForTimeout(1500);
await expect(card(page)).toHaveCount(0);
await page.getByRole('navigation').getByText('Ada', { exact: true }).click();
await expect(card(page)).toBeVisible({ timeout: 10000 });
await card(page).getByRole('button', { name: 'No thanks' }).click();
await expect(card(page)).toHaveCount(0);
await page.reload();
await expect(page.getByText('the README covers setup well')).toBeVisible({ timeout: 20000 });
await ask(page);
await page.waitForTimeout(1500);
await expect(card(page)).toHaveCount(0);
expect(received).toHaveLength(1);

// ------------------------------------------------------- 3. the permanent way in
await page.getByRole('button', { name: 'Workspace settings' }).click();
await page.getByRole('button', { name: 'Write to Chris' }).scrollIntoViewIfNeeded();
await shot(page, '6-settings-entry-dark');
await page.getByRole('button', { name: 'Write to Chris' }).click();
const dialog = page.getByRole('dialog').filter({ hasText: 'Talk to the founder' });
await expect(dialog).toBeVisible();
await shot(page, '7-dialog-dark');
await dialog.getByLabel('Your email').fill('lee@example.com');
await dialog.getByRole('button', { name: 'Send to Chris' }).click();
await expect(dialog).toContainText('I’ll write back to you personally');
await shot(page, '8-dialog-thanks-dark');
expect(received[1].body).toEqual({ email: 'lee@example.com', project: '', source: 'app' });

await browser.close();
await first.app.close();
await second.app.close();
site.close();
if (errors.length) {
  console.error(errors.join('\n'));
  process.exit(1);
}
console.log('founder UI smoke passed; screenshots in', shots);
