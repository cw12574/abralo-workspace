import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// No message may ever be drawn over another: not on opening, after scrolling,
// or after the window width changes and every height is estimated again.
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-overlap-ui-')));
const owner = store.createOwner('Morgan');
store.set('workspace.onboarded', true);
const agent = store.createEmployee(owner.id, {
  name: 'Engineer', role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '',
});
const paragraph =
  'I checked the build, the tests and the packaged app. Everything passed except one browser check, which timed out while the laptop was busy. ';
for (let i = 0; i < 80; i++) {
  store.addMessage(agent.dmId, owner.id, owner.name, 'human', i % 2 ? 'How are we getting on?' : paragraph.repeat(2));
  const text =
    i % 3 === 0
      ? ['## Checks', ...Array.from({ length: 6 }, (_, n) => `- **Check ${n + 1}:** ${paragraph}`), '', '## Decisions', '1. One?', '2. Two?'].join('\n')
      : i % 3 === 1
        ? paragraph.repeat(10)
        : '| Check | Result |\n|---|---|\n' + Array.from({ length: 6 }, (_, n) => `| Item ${n} | ${paragraph} |`).join('\n');
  store.addMessage(agent.dmId, agent.id, agent.name, 'agent', text);
}
const { app } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
await page.goto(address);
await page.locator('.employee-row').filter({ hasText: 'Engineer' }).click();
const scroller = page.locator('.message-scroll');
await expect(scroller.locator('[data-message-id]').first()).toBeVisible();

// Pairs of drawn messages whose boxes overlap by more than a pixel.
const overlaps = (p: Page) =>
  p.locator('.message-scroll').evaluate((el) => {
    const boxes = [...el.querySelectorAll<HTMLElement>('[data-message-id]')]
      .map((n) => ({ id: n.dataset.index, r: n.getBoundingClientRect() }))
      .sort((a, b) => a.r.top - b.r.top);
    const found: string[] = [];
    for (let i = 1; i < boxes.length; i++)
      if (boxes[i].r.top < boxes[i - 1].r.bottom - 1)
        found.push(`${boxes[i - 1].id}/${boxes[i].id} by ${Math.round(boxes[i - 1].r.bottom - boxes[i].r.top)}px`);
    return found;
  });
const results: Record<string, string[]> = {};
const check = async (label: string) => {
  await page.waitForTimeout(400);
  results[label] = await overlaps(page);
};
await check('opened');
for (const [label, width] of [['narrower', 900], ['wider', 1500], ['phone', 390], ['back', 1280]] as const) {
  await page.setViewportSize({ width, height: 800 });
  await check(label);
  await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight / 2));
  await check(label + ' + scrolled');
}
mkdirSync('evidence', { recursive: true });
await page.screenshot({ path: 'evidence/message-overlap.png' });
const failed = Object.entries(results).filter(([, v]) => v.length);
console.log(JSON.stringify({ status: failed.length || errors.length ? 'failed' : 'passed', failed, errors }));
await browser.close();
await app.close();
process.exit(failed.length || errors.length ? 1 : 0);
