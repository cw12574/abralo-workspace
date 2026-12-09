import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Switching conversations shows messages at once, even when the server is slow,
// because every conversation is loaded ahead of the click.
const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-conversation-switch-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
const names = Array.from({ length: 13 }, (_, i) => `Engineer ${String.fromCharCode(65 + i)}`);
for (const name of names) {
  const e = store.createEmployee(owner.id, { name, role: 'Engineering', harness: 'claude', model: '', cwd: '', instructions: '' });
  store.addMessage(e.dmId, owner.id, owner.name, 'human', `Hello ${name}`);
  store.addMessage(e.dmId, e.id, name, 'agent', `Reply from ${name}`);
}
const bundleDir = mkdtempSync(join(tmpdir(), 'abralo-storage-check-'));
const bundle = join(bundleDir, 'check.js');
await build({
  configFile: false,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'error',
  build: { outDir: bundleDir, lib: { entry: resolve('scripts/conversation-storage-browser.ts'), formats: ['es'], fileName: () => 'check.js' } },
});
const { app, supervisor } = await createApp(store, { staticRoot: resolve(process.env.ABRALO_TEST_WEB_ROOT || 'dist/web') });
supervisor.infos = async () => [];
let delay = 0;
const fetched: string[] = [];
app.addHook('onRequest', async (req) => {
  const match = req.url.match(/\/api\/conversations\/([^/]+)\/messages/);
  if (!match || req.method !== 'GET') return;
  fetched.push(match[1]);
  if (delay) await new Promise((r) => setTimeout(r, delay));
});
let storageResult: any;
app.get('/storage-check', async (_req, reply) =>
  reply.type('text/html').send('<!doctype html><pre>Running…</pre><script type="module" src="/storage-check.js"></script>'));
app.get('/storage-check.js', async (_req, reply) => reply.type('text/javascript').send(readFileSync(bundle)));
app.post('/verification-result', async (req) => ((storageResult = req.body), { ok: true }));
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true, ...(process.env.CI ? {} : { channel: 'chrome' }) });
const page = await browser.newPage({ viewport: { width: 1200, height: 760 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push('console: ' + m.text()));
const checks: string[] = [];
try {
  const bootstrap = await page.request.post(origin + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  if (!bootstrap.ok()) throw new Error(await bootstrap.text());

  // 1. Nothing loaded yet and a slow server: an outline of messages, not a loading message.
  delay = 1500;
  await page.goto(origin);
  await expect(page.locator('.history-skeleton')).toBeVisible();
  await expect(page.getByText('Restoring your conversation…')).toHaveCount(0);
  mkdirSync('evidence', { recursive: true });
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'evidence/conversation-skeleton.png' });
  await expect(page.locator('.history-skeleton')).toHaveCount(0, { timeout: 5000 });
  checks.push('a slow first load shows an outline of messages, then the messages');

  // 2. The rest are loaded in the background, so every click is instant despite the slow server.
  await expect.poll(() => new Set(fetched).size, { timeout: 40000 }).toBe(13);
  checks.push('all 13 conversations load before being opened');
  const before = fetched.length;
  for (const name of names) {
    await page.getByRole('button', { name, exact: false }).first().click();
    await expect(page.getByText(`Reply from ${name}`)).toBeVisible({ timeout: 300 });
    await expect(page.locator('.history-skeleton')).toHaveCount(0);
  }
  checks.push('every conversation shows its messages within 300ms of a click with a 1.5s server');

  // 3. After a restart, the saved copies show at once while the server catches up.
  await page.reload();
  await page.getByRole('button', { name: names[12], exact: false }).first().click();
  await expect(page.getByText(`Reply from ${names[12]}`)).toBeVisible({ timeout: 300 });
  await page.getByRole('button', { name: names[0], exact: false }).first().click();
  await expect(page.getByText(`Reply from ${names[0]}`)).toBeVisible({ timeout: 300 });
  checks.push('after a reload, saved conversations show at once, including ones beyond the old limit of 8');
  delay = 0;

  // 4. The disk cache limits, in a real browser's IndexedDB.
  await page.goto(origin + '/storage-check');
  await expect(page.locator('pre')).toContainText(/PASS|Error|FAIL/, { timeout: 30000 }).catch(() => { throw new Error(errors.join(' / ')); });
  await expect.poll(() => storageResult, { timeout: 30000, message: errors.join(' / ') }).toBeTruthy();
  if (storageResult.error) throw new Error(storageResult.error);
  checks.push(...storageResult.passed.map((c: string) => 'storage: ' + c));
  if (errors.length) throw new Error(errors.join('\n'));
  console.log(JSON.stringify({ status: 'passed', checks, refreshesAfterWarm: fetched.length - before }, null, 2));
} finally {
  await browser.close();
  await app.close();
  rmSync(bundleDir, { recursive: true, force: true });
}
