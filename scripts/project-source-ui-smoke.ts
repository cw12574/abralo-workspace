import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Where the work is, without being asked what you already know:
//  - a folder that is a GitHub checkout shows its repository, unasked;
//  - a repository already on this computer is used where it is;
//  - one that isn't goes to a Projects folder you can see.
// Runs with a stand-in home folder. Nothing is cloned and no project is created.
const home = mkdtempSync(join(tmpdir(), 'abralo-source-home-'));
// The browser needs the real home folder; start it before Abralo's is swapped.
const browser = await chromium.launch({ channel: 'chrome', headless: true });
process.env.HOME = process.env.USERPROFILE = home;
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const { Store } = await import('../apps/service/src/store.js');
const { createApp } = await import('../apps/service/src/app.js');

const checkout = (folder: string, url: string) => {
  mkdirSync(join(folder, '.git'), { recursive: true });
  writeFileSync(join(folder, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`);
  writeFileSync(join(folder, 'package.json'), '{}');
  return folder;
};
const rocket = checkout(join(home, 'work', 'rocket'), 'git@github.com:acme/rocket.git');
const site = checkout(join(home, 'code', 'site'), 'https://github.com/acme/site');

const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-project-source-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: true });
store.createEmployee(owner.id, { name: 'Helper', role: 'Engineering', harness: 'claude', model: '', cwd: '', instructions: '' });
const { app } = await createApp(store);
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const shots = process.env.SHOTS || 'evidence';
mkdirSync(shots, { recursive: true });
const report: string[] = [];

for (const [label, viewport, theme] of [
  ['desktop-light', { width: 1280, height: 860 }, 'light'],
  ['phone-dark', { width: 390, height: 844 }, 'dark'],
] as const) {
  const page = await browser.newPage({ viewport });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript((t) => localStorage.setItem('theme', t), theme);
  // The folder dialog is the computer's own; stand in for it.
  await page.route('**/api/folders/pick', (route) => route.fulfill({ json: { path: rocket } }));
  await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  await page.goto(address);
  const dialog = page.getByRole('dialog');
  await page.getByRole('button', { name: 'New project', exact: true }).evaluate((b: HTMLElement) => b.click());

  await dialog.getByRole('radio', { name: /A folder/ }).click();
  await expect(dialog.getByText('Linked to')).toContainText('acme/rocket');
  await expect(dialog.getByLabel('Project name')).toHaveValue('Rocket');
  await page.screenshot({ path: join(shots, `project-source-${label}-folder.png`) });

  await dialog.getByRole('radio', { name: /From GitHub/ }).click();
  const box = dialog.getByRole('combobox', { name: 'Repository' });
  await box.fill('acme/site');
  await box.press('Enter');
  await expect(dialog.getByText('Already on this computer')).toContainText(site);
  await page.screenshot({ path: join(shots, `project-source-${label}-local.png`) });

  await dialog.getByRole('button', { name: 'Change' }).click();
  await box.fill('octocat/Hello-World');
  await box.press('Enter');
  await expect(dialog.getByText('Abralo will download it to')).toContainText(join(home, 'Projects', 'Hello-World'), { timeout: 30000 });
  await page.screenshot({ path: join(shots, `project-source-${label}-download.png`) });
  if (errors.length) throw new Error(errors.join('\n'));
  report.push(label);
  await page.close();
}
console.log(JSON.stringify({ ok: true, report }));
await browser.close();
await app.close();
process.exit(0);
