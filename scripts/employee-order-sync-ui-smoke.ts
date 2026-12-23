import { chromium, devices, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// The agent order is the same on every device: an order saved only in the computer's
// browser moves into the workspace, and a reorder on one device shows on the other.
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-order-sync-')));
const owner = store.createOwner('Morgan');
store.set('workspace.onboarded', true);
const make = (name: string) =>
  store.createEmployee(owner.id, { name, role: 'Team', harness: 'codex', model: '', cwd: '', instructions: '' });
const [ada, grace, linus] = [make('Ada'), make('Grace'), make('Linus')];
const { app } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ headless: true, channel: 'chrome' });
const errors: string[] = [];
async function open(options: object, localOrder?: string[]) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  if (localOrder)
    await context.addInitScript(([key, value]) => localStorage.setItem(key, value), [`employee-order:${owner.id}`, JSON.stringify(localOrder)]);
  await page.goto(address);
  return page;
}
// Names in the order the page lists them, phone or desktop.
const names = (page: Page) =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.employee-row')]
      .map((row) => row.querySelector('strong, .employee-name')?.textContent?.trim() || row.textContent!.trim().split('\n')[0])
      .filter(Boolean),
  );
const wanted = (ids: string[]) => ids.map((id) => [ada, grace, linus].find((e) => e.id === id)!.name);

// 1. The computer has an order saved only in its browser, as today.
const computer = await open({ viewport: { width: 1280, height: 800 } }, [linus.id, ada.id, grace.id]);
await expect.poll(() => store.setting('employees.order.' + owner.id, null)).toEqual([linus.id, ada.id, grace.id]);
await expect.poll(() => names(computer).then((n) => n.slice(0, 3))).toEqual(wanted([linus.id, ada.id, grace.id]));

// 2. The phone, with nothing saved in its browser, shows the same order.
const phone = await open({ ...devices['iPhone 15'] });
await phone.locator('.employee-row').first().waitFor({ state: 'attached' });
await expect.poll(() => names(phone).then((n) => n.slice(0, 3))).toEqual(wanted([linus.id, ada.id, grace.id]));

// 3. A reorder saved from the phone appears on the computer without reloading.
await phone.evaluate(
  (ids) => fetch('/api/employee-order', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-workspace-request': '1' }, body: JSON.stringify({ ids }) }),
  [grace.id, linus.id, ada.id],
);
await expect.poll(() => names(computer).then((n) => n.slice(0, 3)), { timeout: 10000 }).toEqual(wanted([grace.id, linus.id, ada.id]));

// 4. Dragging on the computer reaches the phone.
const rows = computer.locator('.employee-row');
const first = (await rows.nth(0).boundingBox())!;
const third = (await rows.nth(2).boundingBox())!;
await computer.mouse.move(first.x + first.width / 2, first.y + first.height / 2);
await computer.mouse.down();
for (let i = 1; i <= 12; i++) await computer.mouse.move(first.x + first.width / 2, first.y + first.height / 2 + ((third.y - first.y + 8) * i) / 12);
await computer.mouse.up();
const dragged = await names(computer).then((n) => n.slice(0, 3));
await expect.poll(() => store.setting('employees.order.' + owner.id, null)?.slice(0, 3).map((id: string) => wanted([id])[0])).toEqual(dragged);
await phone.reload();
await expect.poll(() => names(phone).then((n) => n.slice(0, 3))).toEqual(dragged);

// 5. An agent added while the page is open can be dragged up, and stays where it was put
// once the workspace echoes the new order back.
const hopper = make('Hopper');
await expect.poll(() => names(computer), { timeout: 10000 }).toContain('Hopper');
const before = await names(computer);
const all = computer.locator('.employee-row');
const from = (await all.nth(before.indexOf('Hopper')).boundingBox())!;
const to = (await all.nth(1).boundingBox())!;
await computer.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
await computer.mouse.down();
for (let i = 1; i <= 12; i++)
  await computer.mouse.move(from.x + from.width / 2, from.y + from.height / 2 + ((to.y - from.y) * i) / 12);
await computer.mouse.up();
await expect.poll(() => store.setting('employees.order.' + owner.id, null)?.indexOf(hopper.id)).toBe(1);
await computer.waitForTimeout(1500);
const placed = await names(computer);
if (placed.indexOf('Hopper') !== 1) errors.push('New agent snapped back: ' + placed.join(', '));

mkdirSync('evidence', { recursive: true });
await phone.screenshot({ path: 'evidence/employee-order-phone.png' });
console.log(JSON.stringify({ status: errors.length ? 'failed' : 'passed', dragged, placed, errors }));
await browser.close();
await app.close();
process.exit(errors.length ? 1 : 0);
