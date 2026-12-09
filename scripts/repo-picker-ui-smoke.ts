import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Starting a project from GitHub: your repositories appear at once, typing filters them,
// Enter picks one and names the project. Pasted links work, and a bad name fails early.
// Uses this computer's real GitHub sign-in, read-only. Nothing is cloned.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-repo-picker-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: true });
store.createEmployee(owner.id, { name: 'Running Engineer', role: 'Engineering', harness: 'claude', model: '', cwd: '', instructions: '' });
const { app } = await createApp(store);
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
mkdirSync('evidence', { recursive: true });
const results: Record<string, unknown> = {};

for (const [label, viewport, theme] of [
  ['desktop-light', { width: 1280, height: 860 }, 'light'],
  ['desktop-dark', { width: 1280, height: 860 }, 'dark'],
  ['phone', { width: 390, height: 844 }, 'light'],
] as const) {
  const page = await browser.newPage({ viewport });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((t) => localStorage.setItem('theme', t), theme);
  await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  await page.goto(address);
  const dialog = page.getByRole('dialog');
  // On a phone the sidebar sits off screen; the dialog is what is being tested.
  await page.getByRole('button', { name: 'New project', exact: true }).evaluate((b: HTMLElement) => b.click());
  const started = Date.now();
  await dialog.getByRole('radio', { name: /From GitHub/ }).click();
  const options = dialog.getByRole('option');
  await options.first().waitFor();
  const shownAfterMs = Date.now() - started;
  const count = await options.count();
  // The name field waits until a repository is chosen.
  await expect(dialog.getByLabel('Project name')).toHaveCount(0);
  await expect(dialog.getByRole('combobox', { name: 'Repository' })).toBeFocused();
  await page.screenshot({ path: `evidence/repo-picker-${label}-list.png` });

  // Type part of the second repository's name; it should come first, and Enter picks it.
  const second = (await options.nth(1).locator('strong').innerText()).trim();
  const fragment = second.slice(0, Math.max(4, Math.ceil(second.length / 2)));
  await page.keyboard.type(fragment);
  await expect(options.first().locator('strong')).toContainText(fragment);
  const picked = (await options.first().locator('strong').innerText()).trim();
  if (label === 'desktop-light') await page.screenshot({ path: `evidence/repo-picker-${label}-filtered.png` });
  await page.keyboard.press('Enter');
  const nameField = dialog.getByLabel('Project name');
  await expect(nameField).not.toHaveValue('');
  await expect(dialog.getByRole('button', { name: 'Next' })).toBeEnabled();
  await page.screenshot({ path: `evidence/repo-picker-${label}-chosen.png` });
  const projectName = await nameField.inputValue();

  if (label === 'desktop-light') {
    // A public repository that isn't yours: paste the link, Enter, checked straight away.
    await dialog.getByRole('button', { name: 'Change' }).click();
    await page.keyboard.type('https://github.com/octocat/Hello-World/tree/master');
    await expect(options.first()).toContainText('Use octocat/Hello-World');
    await page.keyboard.press('Enter');
    await expect(nameField).toHaveValue('Hello World', { timeout: 30000 });
    // A name that doesn't exist fails now, not after choosing the team.
    await dialog.getByRole('button', { name: 'Change' }).click();
    await page.keyboard.type('octocat/no-such-repository-zz9');
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('alert')).toContainText('cannot open octocat/no-such-repository-zz9', { timeout: 45000 });
    await expect(dialog.getByRole('button', { name: 'Next' })).toBeDisabled();
    await page.screenshot({ path: `evidence/repo-picker-${label}-error.png` });
    // Escape clears the search first, instead of closing the dialog.
    await dialog.getByRole('button', { name: 'Change' }).click();
    await page.keyboard.type('zzz-nothing-matches');
    await expect(dialog.getByText('No repositories match')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('combobox', { name: 'Repository' })).toHaveValue('');
  }
  results[label] = { shownAfterMs, repositories: count, typed: fragment, picked, projectName, errors };
  if (errors.length) throw new Error(label + ': ' + errors.join('; '));
  await page.close();
}
await browser.close();
await app.close();
console.log(JSON.stringify({ status: 'passed', results }, null, 2));
