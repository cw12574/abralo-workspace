import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Scrolling a long conversation steadily upwards must move the scrollbar thumb
// steadily upwards. It must not jump back down, or change size, as messages that
// had only an estimated height are drawn and measured.
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-scrollbar-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
const agent = store.createEmployee(owner.id, {
  name: 'Engineer', role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '',
});
const paragraph =
  'I checked the build, the tests and the packaged app. Everything passed except one browser check, which timed out while the laptop was busy and passed when run again on its own. ';
for (let i = 0; i < 160; i++) {
  store.addMessage(agent.dmId, owner.id, owner.name, 'human', i % 3 ? 'How are we getting on?' : 'Please continue');
  const kind = i % 4;
  const text =
    kind === 0
      ? 'Done.'
      : kind === 1
        ? paragraph.repeat(3)
        : kind === 2
          ? ['**Checked:**', ...Array.from({ length: 8 }, (_, n) => `- Check ${n + 1}: ${paragraph}`)].join('\n')
          : paragraph.repeat(12);
  store.addMessage(agent.dmId, agent.id, agent.name, 'agent', text);
}
const { app } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH || undefined,
  channel: process.env.CHROMIUM_PATH ? undefined : 'chrome',
  headless: true,
  ignoreDefaultArgs: ['--hide-scrollbars'],
});
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.request.post(address + '/api/bootstrap', {
  data: { token: store.bootstrapToken },
  headers: { 'x-workspace-request': '1' },
});
await page.goto(address);
await page.locator('.employee-row').filter({ hasText: 'Engineer' }).click();
const scroller = page.locator('.message-scroll');
await expect(scroller.locator('[data-message-id]').first()).toBeVisible();
await page.waitForTimeout(800);
const box = (await scroller.boundingBox())!;
await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
const read = () =>
  scroller.evaluate((el) => ({
    top: el.scrollTop,
    height: el.scrollHeight,
    client: el.clientHeight,
  }));
const thumb = (s: { top: number; height: number; client: number }) => ({
  // Where the thumb is drawn and how big it is, as fractions of the track.
  start: s.top / s.height,
  size: s.client / s.height,
});
const first = await read();
let previous = thumb(first);
// The scrolling area keeps its height: nothing may appear beside it on scroll.
let areaChanges = 0;
let reversals = 0,
  worstReversal = 0,
  sizeChanges = 0,
  worstSizeChange = 0,
  steps = 0;
for (let i = 0; i < 400; i++) {
  await page.mouse.wheel(0, -300);
  await page.waitForTimeout(40);
  const s = await read();
  const now = thumb(s);
  steps++;
  // Moving up, the thumb's top edge must not move down.
  if (now.start > previous.start + 0.0005) {
    reversals++;
    worstReversal = Math.max(worstReversal, (now.start - previous.start) * s.client);
  }
  const change = Math.abs(now.size - previous.size) / previous.size;
  if (change > 0.02) {
    sizeChanges++;
    worstSizeChange = Math.max(worstSizeChange, change);
  }
  if (s.client !== first.client) areaChanges++;
  previous = now;
  if (s.top <= 0) break;
}
const result = {
  steps,
  reversals,
  worstReversalPx: Math.round(worstReversal),
  sizeChanges,
  worstSizeChangePct: Math.round(worstSizeChange * 100),
  areaChanges,
};
console.log(JSON.stringify(result));
mkdirSync('evidence', { recursive: true });
await expect(page.getByRole('button', { name: 'Jump to latest' })).toBeVisible();
await page.screenshot({ path: 'evidence/conversation-scrollbar-top.png' });
await page.getByRole('button', { name: 'Jump to latest' }).click();
await page.waitForTimeout(800);
const back = await read();
expect(back.client).toBe(first.client);
expect(back.height - back.top - back.client).toBeLessThanOrEqual(2);
await browser.close();
await app.close();
store.close();
if (errors.length) throw new Error(errors.join('\n'));
{
  expect(result.reversals).toBe(0);
  expect(result.sizeChanges).toBe(0);
  expect(result.areaChanges).toBe(0);
  console.log('Conversation scrollbar checks passed');
}
