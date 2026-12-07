import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Keep the fixture away from this computer's Windows notification shortcut.
process.env.WORKSPACE_HOST = 'fixture';

// Tables in replies need clear space above and below, like any other block.
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-table-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
const agent = store.createEmployee(owner.id, { name: 'Ada', role: 'Engineering', harness: 'codex', model: '', cwd: '', instructions: '' });
store.addMessage(agent.dmId, agent.id, agent.name, 'agent',
  'Predicted race times from your recent runs:\n\n| Race | Time |\n|---|---|\n| 10K | 34:58 |\n| Half marathon | 1:16:40 |\n| Marathon | 2:40:18 |\n\nAll unit and browser checks pass. Shall I deploy it?');
const named = store.addMessage(agent.dmId, agent.id, agent.name, 'agent', [
  'Names to consider:', '',
  "| Name | Where it's from | Who uses it | Verdict |", '|---|---|---|---|',
  '| Ploc | French sound of a pebble in water | Nobody I found | Pick |',
  '| Tomte | Swedish house spirit who quietly does chores while the household sleeps | Nobody I found | Best story; "TOM-teh" needs explaining |',
  '| Otium | Latin for worthwhile leisure, the opposite of business | Two small studios and a wine importer | Strong, but harder to say aloud |',
  '', 'Text table done.'].join('\n'));
store.addMessage(agent.dmId, agent.id, agent.name, 'agent', [
  '| Month | ' + Array.from({ length: 12 }, (_, i) => 'Region ' + (i + 1)).join(' | ') + ' |',
  '|---|' + '---:|'.repeat(12),
  ...['January', 'February'].map((m) => '| ' + m + ' | ' + Array.from({ length: 12 }, (_, i) => '£' + (1234567 + i * 1111).toLocaleString('en-GB')).join(' | ') + ' |'),
  '', 'Wide table done.'].join('\n'));
store.addMessage(agent.dmId, agent.id, agent.name, 'agent', [
  '| Item | Location |', '|---|---|',
  '| Link | https://example.com/' + 'averylongsegment/'.repeat(8) + ' |',
  '| Path | C:\\Users\\someone\\AppData\\Local\\Programs\\Workspace\\versions\\update-1234 |',
  '| Code | `' + 'abcdef0123456789'.repeat(6) + '` |',
  '', 'Link table done.'].join('\n'));
store.addMessage(agent.dmId, agent.id, agent.name, 'agent', [
  '| Name | Why it might work for a small team | Verdict |', '|---|---|---|',
  '| Ploc | Short, friendly and easy to say in most languages | Pick |', '', 'Thread table done.'].join('\n'), named.id);
const { app } = await createApp(store);
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
const bootstrap = await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
if (!bootstrap.ok()) throw new Error(await bootstrap.text());
await page.goto(address);
await page.getByRole('button', { name: 'Ada', exact: false }).first().click();
const message = page.locator('.message').filter({ hasText: 'Shall I deploy it?' });
const gaps = await message.locator('.prose .table-scroll').evaluate((table) => {
  const box = table.getBoundingClientRect();
  return {
    above: box.top - table.previousElementSibling!.getBoundingClientRect().bottom,
    below: table.nextElementSibling!.getBoundingClientRect().top - box.bottom,
  };
});
if (gaps.above < 14 || gaps.below < 18) throw new Error('Table spacing too tight: ' + JSON.stringify(gaps));
mkdirSync('evidence', { recursive: true });
await page.getByRole('button', { name: 'Toggle theme' }).click();
await page.waitForTimeout(600);
await message.screenshot({ path: 'evidence/table-spacing-dark.png' });
const table = (text: string) => page.locator('.message').filter({ hasText: text }).locator('.table-scroll');
const read = (text: string) => table(text).evaluate((el) => {
  const split: string[] = [];
  // A word is split when its box spans more than one line.
  for (const cell of el.querySelectorAll('td[data-wrap="short"], td[data-wrap="words"], th')) {
    const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
    for (let node = walk.nextNode(); node; node = walk.nextNode())
      for (const match of node.textContent!.matchAll(/[A-Za-z£\d,]+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index!);
        range.setEnd(node, match.index! + match[0].length);
        if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) split.push(match[0]);
      }
  }
  return { width: el.clientWidth, overflow: el.scrollWidth - el.clientWidth, classes: el.className, split };
});
const results: any = {};
for (const [name, width, height] of [['laptop', 1280, 720], ['phone', 390, 844]] as const) {
  await page.setViewportSize({ width, height });
  for (const theme of ['dark', 'light']) {
    await page.evaluate((t) => { document.documentElement.dataset.theme = t; }, theme);
    for (const kind of ['Text', 'Wide', 'Link']) {
      const target = table(kind + ' table done.');
      await target.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      const result = await read(kind + ' table done.');
      results[name + kind] = result;
      await page.screenshot({ path: `evidence/table-${kind}-${name}-${theme}.png` });
      if (result.split.length) throw new Error(`${name} ${kind}: split words ${result.split}`);
      if ((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) > 0) throw new Error('Page overflows');
      if (kind === 'Link' && result.overflow > 0) throw new Error(`${name}: a long link stretched the table`);
      if (kind === 'Wide') {
        if (result.overflow < 50 || !result.classes.includes('more-end')) throw new Error('Wide table should scroll with a fade');
        const first = target.locator('tbody td').first();
        const left = (await first.boundingBox())!.x;
        await target.focus();
        await page.keyboard.press('ArrowRight');
        await expect.poll(() => target.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0);
        await page.waitForTimeout(400);
        await target.evaluate((el) => { el.scrollLeft = el.scrollWidth; });
        await expect(target).toHaveClass(/more-start/);
        await expect(target).not.toHaveClass(/more-end/);
        if (Math.abs((await first.boundingBox())!.x - left) > 1) throw new Error('The first column should stay in view');
        await page.screenshot({ path: `evidence/table-Wide-scrolled-${name}-${theme}.png` });
        await target.evaluate((el) => { el.scrollLeft = 0; });
      }
    }
  }
}
if (results.laptopText.overflow > 0) throw new Error('The text table should fit a laptop');
// A thread panel is as narrow as a phone.
await page.setViewportSize({ width: 1280, height: 720 });
const threaded = page.locator('.message').filter({ hasText: 'Text table done.' });
await threaded.hover();
await threaded.getByRole('button', { name: /repl|thread/i }).first().click();
await page.locator('.thread').waitFor();
const inThread = page.locator('.thread .table-scroll');
await inThread.waitFor();
await page.waitForTimeout(500);
if ((await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)) > 0) throw new Error('Thread table overflows the page');
await page.screenshot({ path: 'evidence/table-thread.png' });
console.log(JSON.stringify({ status: 'passed', gaps, results }));
await browser.close();
await app.close();
