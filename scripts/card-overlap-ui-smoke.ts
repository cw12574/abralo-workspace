import { chromium, devices, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Cards waiting for an answer sit after the conversation. Nothing in the conversation
// may ever be drawn over them, however long the messages, at any width or scroll.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-card-overlap-')));
const owner = store.createOwner('Morgan');
store.set('workspace.onboarded', true);
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: true });
const agent = store.createEmployee(owner.id, { name: 'Builder', role: 'Engineering', harness: 'claude', model: '', cwd: '', instructions: '' });
const { app, broker } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
(broker as any).resumeWaitingTask = async () => {};
const bullets = (n: number) =>
  Array.from({ length: n }, (_, i) => `- **Point ${i + 1}:**\n  - You tap it and sign in, and you're brought back to the same chat.\n  - Friends in a group can't see your calendar unless you allow it.`).join('\n');
let request: any;
for (let i = 0; i < 30; i++) {
  request = store.addMessage(agent.dmId, owner.id, owner.name, 'human', 'Carry on with the calendar work');
  store.addMessage(agent.dmId, agent.id, agent.name, 'agent', ['## Plan', bullets(4 + (i % 7)), '', '## Privacy', bullets(3)].join('\n'));
}
const run = { id: uid(), user_id: owner.id, employee_id: agent.id, conversation_id: agent.dmId, message_id: request.id };
const server = { slug: 'kirbah-mcp-youtube', label: 'Kirbah-mcp-youtube', url: 'https://server.smithery.ai/kirbah/mcp-youtube', publisher: 'smithery.ai', official: false } as any;
broker.request(run, 'kirbah-mcp-youtube', 'write', server, 'add events to your calendar');
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors: string[] = [];
const results: Record<string, string[]> = {};
// Anything inside the message list whose box crosses into a pinned card.
const crossings = (page: Page) =>
  page.evaluate(() => {
    const cards = [...document.querySelectorAll<HTMLElement>('.conversation-actions:not(.inline-actions)')].map((c) => c.getBoundingClientRect()).filter((r) => r.height > 0);
    const found: string[] = [];
    for (const node of document.querySelectorAll<HTMLElement>('[data-message-id] p, [data-message-id] li, [data-message-id] h2')) {
      const r = node.getBoundingClientRect();
      if (!r.height) continue;
      for (const c of cards) if (r.bottom > c.top + 1 && r.top < c.bottom - 1) found.push((node.textContent || '').slice(0, 40));
    }
    // The list's reserved space must hold every drawn message.
    const holder = document.querySelector<HTMLElement>('[data-message-id]')?.parentElement?.parentElement;
    const last = [...document.querySelectorAll<HTMLElement>('[data-message-id]')].at(-1);
    if (holder && last && last.getBoundingClientRect().bottom > holder.getBoundingClientRect().bottom + 1)
      found.push(`list overflows its space by ${Math.round(last.getBoundingClientRect().bottom - holder.getBoundingClientRect().bottom)}px`);
    return [...new Set(found)];
  });
for (const [label, options] of [
  ['laptop', { viewport: { width: 1351, height: 532 } }],
  ['phone', devices['iPhone 15']],
] as const) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  await page.goto(address);
  if (label === 'phone') await page.getByRole('button', { name: /menu|employees|open/i }).first().click().catch(() => {});
  await page.locator('.employee-row').filter({ hasText: 'Builder' }).first().click();
  await expect(page.locator('.connection-row')).toBeVisible();
  const scroller = page.locator('.message-scroll');
  for (const step of ['latest', 'up a bit', 'up more', 'middle', 'latest again']) {
    await scroller.evaluate((el, s) => {
      el.scrollTop = s.startsWith('latest') ? el.scrollHeight : s === 'middle' ? el.scrollHeight / 2 : el.scrollTop - (s === 'up a bit' ? 300 : 900);
    }, step);
    await page.waitForTimeout(500);
    const found = await crossings(page);
    if (found.length) results[`${label}: ${step}`] = found;
  }
  if (label === 'laptop') {
    for (const width of [1000, 1600, 1351]) {
      await page.setViewportSize({ width, height: 532 });
      await scroller.evaluate((el) => (el.scrollTop = el.scrollHeight));
      await page.waitForTimeout(500);
      const found = await crossings(page);
      if (found.length) results[`laptop ${width}`] = found;
    }
  }
  mkdirSync('evidence', { recursive: true });
  await page.screenshot({ path: `evidence/card-overlap-${label}.png` });
  await context.close();
}
console.log(JSON.stringify({ status: Object.keys(results).length || errors.length ? 'failed' : 'passed', results, errors }, null, 1));
await browser.close();
await app.close();
process.exit(Object.keys(results).length || errors.length ? 1 : 0);
