import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Projects and the new setup, end to end in a real browser:
// setup → "A project" → folder → team → lands in the lead agent's conversation with
// an unsent starter; the project page saves notes; "New project" makes a second team;
// an agent moves between projects from its menu. Screens in both themes, laptop and phone.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const out = process.env.PROJECTS_EVIDENCE || 'evidence/projects';
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(tmpdir(), 'abralo-projects-ui-'));
const folder = join(root, 'strava-coach');
mkdirSync(folder);
writeFileSync(join(folder, 'package.json'), '{"name":"strava-coach"}');
const providers = [
  { harness: 'codex', installed: true, authenticated: true, version: 'fixture', detail: 'Signed in with ChatGPT', isDefault: true },
  { harness: 'claude', installed: true, authenticated: false, version: 'fixture', detail: 'Not signed in' },
  { harness: 'opencode', installed: true, authenticated: null, version: 'fixture', detail: 'Choose a provider' },
];
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const checks: string[] = [];

async function shoot(page: Page, name: string, fullPage = false) {
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await page.waitForTimeout(350);
    await page.screenshot({ path: `${out}/${name}-${page.viewportSize()!.width}-${theme}.png`, fullPage });
  }
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
}

async function freshWorkspace() {
  const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-projects-ws-')));
  store.createOwner('You');
  const { app } = await createApp(store, { staticRoot: process.env.PROJECTS_STATIC_ROOT });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  return { store, app, origin };
}

async function preparePage(width: number, height: number) {
  const page = await browser.newPage({ viewport: { width, height } });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**/api/providers*', (route) => route.fulfill({ json: providers }));
  await page.route('**/api/folders/pick', (route) => route.fulfill({ json: { path: folder } }));
  return { page, errors };
}

try {
  for (const [width, height] of [
    [1280, 720],
    [390, 844],
  ]) {
    const { store, app, origin } = await freshWorkspace();
    const { page, errors } = await preparePage(width, height);
    const phone = width < 600;
    try {
      await page.goto(origin + '/#setup=' + store.bootstrapToken);
      await expect(page.getByRole('heading', { name: 'What should I call you?' })).toBeVisible();
      // Signed in already, so setup is two steps.
      await expect(page.getByText('1 / 2')).toBeVisible();
      await shoot(page, 'setup-1-name');
      await page.getByRole('textbox', { name: 'Your name', exact: true }).fill('Morgan');
      await page.getByRole('button', { name: /Continue/ }).click();
      await expect(page.getByRole('heading', { name: 'Set up your first team.' })).toBeVisible();
      await shoot(page, 'setup-2-choice', true);
      // Both are offered on one screen: no either/or question first.
      await page.getByRole('radio', { name: /A folder/ }).click();
      await expect(page.getByRole('textbox', { name: 'Project name' })).toHaveValue('Strava coach');
      await expect(page.locator('.team-role.is-on')).toHaveCount(2);
      await expect(page.getByText('Strava coach Engineer')).toBeVisible();
      await shoot(page, 'setup-3-project', true);
      await page.getByRole('button', { name: /^Inbox Helper/ }).click();
      await shoot(page, 'setup-3-both', true);
      const start = page.getByRole('button', { name: 'Start Strava coach' });
      await expect(start).toBeEnabled();
      await start.click();

      // Lands in the lead agent's conversation, starter waiting, nothing sent.
      const composer = page.getByRole('textbox', { name: 'Message', exact: true });
      await expect(composer).toHaveValue(/Have a look around this project/);
      expect(store.all('SELECT id FROM messages')).toHaveLength(0);
      const everyone = store.all('SELECT data FROM employees').map((r) => JSON.parse(r.data));
      expect(everyone.map((e) => e.name).sort()).toEqual(['Inbox Helper', 'Strava coach Engineer', 'Strava coach Tester']);
      const team = everyone.filter((e) => e.projectId);
      expect(team).toHaveLength(2);
      expect(team.every((e) => e.cwd.toLowerCase() === folder.toLowerCase())).toBe(true);
      const helper = everyone.find((e) => e.name === 'Inbox Helper');
      expect(store.one('SELECT data FROM drafts WHERE conversation_id=?', helper.dmId)?.data).toContain('summarize');
      await expect(page.locator('.project-chip')).toContainText('Strava coach');
      await shoot(page, 'app-1-lead-chat');
      checks.push(`${width}: setup is two steps when signed in; one screen gives a project team sharing the folder plus an everyday helper; starters unsent`);

      // The project page: notes save, team listed.
      await page.locator('.project-chip').click();
      await expect(page.getByRole('heading', { name: 'Notes' })).toBeVisible();
      await page.getByRole('textbox', { name: 'Notes' }).fill('Ship the pace chart first. Ask before adding a dependency.');
      await expect(page.getByRole('status').filter({ hasText: 'Saved' })).toBeVisible();
      await expect(page.locator('.project-member')).toHaveCount(2);
      await shoot(page, 'app-2-project-page', true);
      await page.getByRole('button', { name: 'Add', exact: true }).click();
      await expect(page.getByText('New agent')).toBeVisible();
      await shoot(page, 'app-3-project-add', true);
      const saved = store.all('SELECT data FROM projects').map((r) => JSON.parse(r.data));
      expect(saved[0].notes).toContain('pace chart');
      checks.push(`${width}: project page saves notes and lists the team`);

      if (!phone) {
        // A second project from "New project", at a short laptop height too.
        await page.setViewportSize({ width: 1280, height: 640 });
        await page.getByRole('button', { name: 'New project' }).click();
        await shoot(page, 'new-1-source');
        await page.getByRole('radio', { name: /Nothing yet/ }).click();
        await page.getByRole('textbox', { name: 'Project name' }).fill('Launch posts');
        await page.getByRole('button', { name: 'Next' }).click();
        await expect(page.getByRole('heading', { name: 'New project' })).toBeVisible();
        await page.getByText('Bring agents you already have').click();
        await shoot(page, 'new-2-team');
        const create = page.getByRole('button', { name: 'Create project' });
        await expect(create).toBeInViewport();
        await create.click();
        await expect(page.locator('.project-chip')).toContainText('Launch posts');
        await expect(page.locator('.project-group')).toHaveCount(2);
        await shoot(page, 'app-4-two-projects');
        // Move the tester into Launch posts from its menu.
        await page.getByRole('button', { name: 'Strava coach Tester', exact: true }).click({ button: 'right' });
        await page.getByRole('menuitem', { name: 'Move to Launch posts' }).click();
        await expect(page.locator('.project-group').nth(1).getByRole('button', { name: 'Strava coach Tester' })).toBeVisible();
        const tester = store.all('SELECT data FROM employees').map((r) => JSON.parse(r.data)).find((e) => e.name === 'Strava coach Tester');
        // The folder came from Strava coach, so it leaves with it, and the tester takes
        // the folder Launch posts' team shares.
        expect(tester.cwd).toMatch(/[\\/]Projects[\\/]Launch posts$/);
        expect(tester.folderFromProject).toBe(true);
        // A project's + adds an agent to it in one short dialog.
        await page.getByRole('button', { name: 'Add to Launch posts' }).click();
        await expect(page.getByRole('heading', { name: 'Add to Launch posts' })).toBeVisible();
        await page.getByRole('textbox', { name: 'Name', exact: true }).fill('Copywriter');
        await page.getByRole('button', { name: 'Create agent' }).click();
        await expect(page.locator('.project-group').nth(1).getByRole('button', { name: 'Copywriter' })).toBeVisible();
        // The sidebar's Employees + is always there.
        await expect(page.getByRole('button', { name: 'Add employee' })).toBeVisible();
        // Folding a project hides its team.
        await page.getByRole('button', { name: 'Hide Strava coach team' }).click();
        await expect(page.getByRole('button', { name: 'Strava coach Engineer', exact: true })).toBeHidden();
        await shoot(page, 'app-5-folded');
        checks.push('1280x640: second project started from scratch gets its own folder; project + adds an agent to it; agent moves between projects; folding works');
      }
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await app.close();
    }
  }
  console.log(JSON.stringify({ status: 'passed', checks }, null, 2));
} finally {
  await browser.close();
}
