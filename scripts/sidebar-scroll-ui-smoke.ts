import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// A long employee list scrolls inside the sidebar. Its scrollbar must sit in the
// sidebar's own right margin, clear of row highlights, with no arrow buttons, and
// only show while the pointer or keyboard focus is in the list.
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-sidebar-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Workspace');
for (const name of ['Builder', 'Reviewer', 'Researcher', 'Analyst', 'Writer', 'Designer', 'Operations',
  'Support', 'Sales', 'Quality', 'Finance', 'Marketing', 'Platform'])
  store.createEmployee(owner.id, { name, role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '' });
const { app } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  channel: process.env.CHROMIUM_PATH ? undefined : 'chrome',
  headless: true,
  // Show real scrollbars; Playwright hides them by default.
  ignoreDefaultArgs: ['--hide-scrollbars'],
});
const errors: string[] = [];
mkdirSync('evidence', { recursive: true });
const candidate = process.env.SIDEBAR_CANDIDATE_CSS;

for (const scheme of ['light', 'dark'] as const) {
  for (const viewport of [{ width: 1280, height: 640 }, { width: 1280, height: 900 }]) {
    const page = await browser.newPage({ viewport, colorScheme: scheme, deviceScaleFactor: 2 });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript((theme) => localStorage.setItem('theme', theme), scheme);
    await page.request.post(address + '/api/bootstrap', {
      data: { token: store.bootstrapToken },
      headers: { 'x-workspace-request': '1' },
    });
    await page.goto(address);
    if (candidate) await page.addStyleTag({ content: readFileSync(candidate, 'utf8') });
    const nav = page.locator('.sidebar nav');
    await page.locator('.employee-row').filter({ hasText: 'Designer' }).click();
    await page.mouse.move(900, 300);
    await page.waitForTimeout(300);
    const geometry = await nav.evaluate((el: HTMLElement) => {
      const sidebar = el.closest('.sidebar')!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const row = el.querySelector('.nav-row.selected, .employee-row')!.getBoundingClientRect();
      const header = document.querySelector('.workspace-name')!.getBoundingClientRect();
      const bar = el.offsetWidth - el.clientWidth;
      return {
        scrolls: el.scrollHeight > el.clientHeight,
        bar,
        rowRightGap: Math.round(sidebar.right - row.right),
        headerRightGap: Math.round(sidebar.right - header.right),
        rowLeftGap: Math.round(row.left - sidebar.left),
        headerLeftGap: Math.round(header.left - sidebar.left),
        barToEdge: Math.round(sidebar.right - 1 - box.right),
        theme: document.documentElement.dataset.theme,
        buttons: getComputedStyle(el, '::-webkit-scrollbar-button').display,
      };
    });
    console.log(scheme, viewport.height, JSON.stringify(geometry));
    // Rows line up with the header on both sides and never run under the bar,
    // which has no arrow buttons and sits on the sidebar's edge.
    expect(geometry.rowRightGap).toBe(geometry.headerRightGap);
    expect(geometry.rowLeftGap).toBe(geometry.headerLeftGap);
    expect(geometry.buttons).toBe('none');
    expect(geometry.barToEdge).toBe(0);
    const name = `evidence/sidebar-scroll-${candidate ? 'after' : 'before'}-${scheme}-${viewport.height}`;
    const clip = await page.locator('.sidebar').boundingBox();
    await page.screenshot({ path: `${name}-idle.png`, clip: clip! });
    await nav.hover();
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${name}-hover.png`, clip: clip! });
    await page.close();
  }
}
await browser.close();
await app.close();
store.close();
if (errors.length) throw new Error(errors.join('\n'));
console.log('Sidebar scroll checks passed');
