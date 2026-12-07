import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// One click on Sign in opens one tab: the CLI opens Claude's, Abralo opens Codex's.
const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-sign-in-tabs-')));
store.createOwner('Tester');
const { app } = await createApp(store, {
  staticRoot: resolve(process.env.ABRALO_TEST_WEB_ROOT || 'dist/web'),
});
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true, ...(process.env.CI ? {} : { channel: 'chrome' }) });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors: string[] = [];
const popups: string[] = [];
const logins: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
// Every sign-in page is a fixture: no real provider is contacted.
await context.route(/https:\/\/(claude\.ai|example\.com)\//, (route) => route.fulfill({ body: 'fixture' }));
context.on('page', (p) => popups.push(p.url()));
await page.route('**/api/providers**', async (route) => {
  const path = new URL(route.request().url()).pathname;
  if (path.endsWith('/login')) {
    logins.push(path.split('/').at(-2)!);
    await new Promise((r) => setTimeout(r, 600));
    return route.fulfill({
      json: path.includes('/claude/')
        ? { opensBrowser: true, authUrl: 'https://claude.ai/oauth/authorize?manual=1' }
        : { userCode: 'FIXTURE', verificationUrl: 'https://example.com/device' },
    });
  }
  return route.fulfill({
    json: ['codex', 'claude', 'opencode'].map((harness) => ({
      harness, installed: true, authenticated: false, version: 'fixture', detail: 'Sign in to continue', models: [],
    })),
  });
});
try {
  await page.goto(origin + '/#setup=' + store.bootstrapToken);
  await page.getByRole('textbox', { name: 'Your name', exact: true }).fill('Morgan');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: /Claude.*Native account sign-in/ }).click();
  // Two clicks in the same frame, before React can disable the button.
  await page.getByRole('button', { name: 'Sign in', exact: true }).evaluate((b: HTMLElement) => { b.click(); b.click(); });
  await expect(page.getByRole('button', { name: 'Opening…' })).toBeDisabled();
  const fallback = page.getByRole('link', { name: 'Browser didn’t open?' });
  await expect(fallback).toBeVisible();
  await page.waitForTimeout(500);
  expect(logins).toEqual(['claude']);
  expect(popups).toEqual([]);
  await expect(page.getByRole('link', { name: /^Open Claude/ })).toHaveCount(0);
  await expect(page.getByLabel('Paste the code from the Claude page')).toHaveCount(0);
  mkdirSync('evidence', { recursive: true });
  await page.screenshot({ path: 'evidence/sign-in-tabs.png' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await fallback.click();
  await expect(page.getByLabel('Paste the code from the Claude page')).toBeVisible();
  await expect.poll(() => popups.length).toBe(1);
  await page.bringToFront();
  await page.screenshot({ path: 'evidence/sign-in-tabs-fallback.png' });

  await page.getByRole('button', { name: /Codex.*Native account sign-in/ }).click();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page.getByText('FIXTURE', { exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Codex sign-in' })).toBeVisible();
  await page.waitForTimeout(500);
  expect(popups).toHaveLength(2);
  expect(logins).toEqual(['claude', 'codex']);
  expect(errors).toEqual([]);
  console.log(JSON.stringify({ status: 'passed', logins, popups: popups.length }));
} finally {
  await browser.close();
  await app.close();
}
