import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
// Onboarding with an API key: fixture provider, no real key.
const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-keys-ui-')));
store.createOwner('Tester');
const { app } = await createApp(store, { staticRoot: resolve(process.env.ABRALO_TEST_WEB_ROOT || 'dist/web') });
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true, ...(process.env.CI ? {} : { channel: 'chrome' }) });
mkdirSync('evidence', { recursive: true });
try {
  for (const [label, width, scheme] of [['desktop', 1280, 'light'], ['mobile', 390, 'dark']] as const) {
    const page = await (await browser.newContext({ viewport: { width, height: 900 }, colorScheme: scheme })).newPage();
    const errors: string[] = []; page.on('pageerror', (e) => errors.push(e.message));
    let connected = false; const puts: any[] = [];
    await page.route('**/api/providers**', async (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/api-key')) {
        puts.push(route.request().postDataJSON());
        if (puts.length === 1) return route.fulfill({ status: 400, json: { error: 'Anthropic did not accept that key. Check it and try again.' } });
        connected = true; return route.fulfill({ json: { ok: true } });
      }
      return route.fulfill({ json: ['codex', 'claude', 'opencode'].map((h) => ({ harness: h, installed: true, version: 'f', models: [{ id: 'm', name: 'M' }],
        authenticated: h === 'claude' && connected, ...(h === 'claude' && connected ? { authMethod: 'api_key', detail: 'Anthropic API key · billed by use' } : { detail: 'Sign in to continue' }) })) });
    });
    await page.goto(origin + '/#setup=' + store.bootstrapToken);
    await page.getByRole('textbox', { name: 'Your name', exact: true }).fill('Morgan');
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('button', { name: /Claude.*Native account sign-in/ }).click();
    await page.getByRole('button', { name: 'Use an API key' }).click();
    const form = page.getByRole('form', { name: /^Claude.* API key$/  });
    await form.getByLabel('Anthropic API key').fill('sk-fixture-000000000000000000');
    await form.getByRole('button', { name: 'Save API key' }).click();
    expect(puts).toHaveLength(0); // consent is required
    await form.getByRole('checkbox').check();
    await page.screenshot({ path: `evidence/provider-keys-${label}.png`, fullPage: true });
    await form.getByRole('button', { name: 'Save API key' }).click();
    await expect(page.getByText('Anthropic did not accept that key.').first()).toBeVisible();
    await form.getByRole('button', { name: 'Save API key' }).click();
    await expect(page.getByText('Anthropic API key · billed by use').first()).toBeVisible();
    expect(puts[1].billingConsent).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.context().close();
  }
  console.log('passed');
} finally { await browser.close(); await app.close(); }
