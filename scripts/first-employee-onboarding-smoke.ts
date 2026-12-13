import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Setup: your name, then what you want help with first (sign-in only when nothing is connected).
// with a ready-made employee's request waiting, unsent, in the composer.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-first-employee-')));
const owner = store.createOwner('You');
const { app } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const checks: string[] = [];
mkdirSync('evidence', { recursive: true });
try {
  for (const [width, height] of [[390, 844], [1280, 720]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route('**/api/providers*', (route) =>
      route.fulfill({ json: [
        { harness: 'codex', installed: true, authenticated: true, version: 'fixture', detail: 'Signed in with ChatGPT' },
        { harness: 'claude', installed: true, authenticated: false, version: 'fixture', detail: 'Not signed in' },
        { harness: 'opencode', installed: true, authenticated: null, version: 'fixture', detail: 'Choose a provider' },
      ] }),
    );
    await page.goto(origin + '/#setup=' + store.bootstrapToken);
    await expect(page.getByRole('heading', { name: 'What should I call you?' })).toBeVisible();
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.waitForTimeout(700);
      await page.screenshot({ path: `evidence/first-employee-1-${width}-${theme}.png` });
    }
    await page.getByRole('textbox', { name: 'Your name', exact: true }).fill('Morgan');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Set up your first team.' })).toBeVisible();
    await expect(page.getByText('News Briefer')).toHaveCount(0);
    await page.getByRole('button', { name: /^Inbox Helper/ }).click();
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.waitForTimeout(700);
      await page.screenshot({ path: `evidence/first-employee-2-${width}-${theme}.png`, fullPage: true });
    }
    // Untick and tick again: helpers toggle, and Start waits for at least one.
    await page.getByRole('button', { name: /^Inbox Helper/ }).click();
    await expect(page.getByRole('button', { name: 'Start', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: /^Inbox Helper/ }).click();
    const start = page.getByRole('button', { name: 'Start with Inbox Helper', exact: true });
    await expect(start).toBeEnabled();
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.waitForTimeout(700);
      await page.screenshot({ path: `evidence/first-employee-3-${width}-${theme}.png`, fullPage: true });
    }
    if (width === 1280) {
      await start.click();
      await expect(page.getByRole('button', { name: 'Inbox Helper', exact: true })).toBeVisible();
      const composer = page.getByRole('textbox', { name: 'Message', exact: true });
      await expect(composer).toHaveValue(/summarise the emails that need me/);
      const employee = store.all('SELECT data FROM employees').map((r) => JSON.parse(r.data));
      expect(employee).toHaveLength(1);
      expect(employee[0]).toMatchObject({ name: 'Inbox Helper', role: 'Keeps on top of email', harness: 'codex' });
      expect(employee[0].canDelegate).toBeUndefined();
      expect(employee[0].instructions).toContain('Gmail');
      expect(store.all('SELECT id FROM messages')).toHaveLength(0);
      await page.screenshot({ path: `evidence/first-employee-4-${width}-light.png` });
      checks.push('laptop: name → one setup screen → ready-made helper → conversation with unsent suggested request; nothing sent');
    } else checks.push('phone: both setup steps fit and work in both themes');
    expect(errors).toEqual([]);
    await page.close();
  }
  console.log(JSON.stringify({ status: 'passed', checks }, null, 2));
} finally {
  await browser.close();
  await app.close();
}
