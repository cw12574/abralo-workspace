import { chromium, expect, type Page } from '@playwright/test';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// "Jump to latest": appears only once you have read back a little way, never
// while you're at the latest (including after a touch at the bottom on a phone),
// shows a dot when something new arrives below, and returns you to the end.
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-jump-')));
const owner = store.createOwner('Tester');
store.set('workspace.onboarded', true);
const agent = store.createEmployee(owner.id, {
  name: 'Jump Check',
  harness: 'codex',
  model: '',
  role: 'Fixture',
  cwd: '',
  instructions: '',
});
for (let i = 0; i < 60; i++)
  store.addMessage(
    agent.dmId,
    i % 2 ? agent.id : owner.id,
    i % 2 ? agent.name : owner.name,
    i % 2 ? 'agent' : 'human',
    `Message ${i}. ${'Some conversation to read back through. '.repeat((i % 3) + 2)}`,
  );
const { app, supervisor } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
supervisor.dispatch = async () => {};
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const report: any = { checks: [] };
const errors: string[] = [];
mkdirSync('evidence', { recursive: true });

const fromEnd = (page: Page) =>
  page
    .locator('.chat > .message-scroll')
    .first()
    .evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
const button = (page: Page) => page.getByRole('button', { name: 'Jump to latest', exact: true });

async function arrive(page: Page, text: string) {
  const message = store.addMessage(agent.dmId, agent.id, agent.name, 'agent', text);
  await page.evaluate(
    (message) =>
      window.dispatchEvent(
        new CustomEvent('workspace-event', {
          detail: { conversationId: message.conversationId, type: 'message.created', payload: message },
        }),
      ),
    message,
  );
}

async function run(device: 'laptop' | 'phone', theme: 'light' | 'dark') {
  const phone = device === 'phone';
  const context = await browser.newContext({
    viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 720 },
    isMobile: phone,
    hasTouch: phone,
    deviceScaleFactor: 2,
  });
  const page = await context.newPage();
  await page.addInitScript('window.__name = (fn) => fn');
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/providers*', (route) => route.fulfill({ json: [] }));
  const cdp = await context.newCDPSession(page);
  // A drag: positive yDistance pulls the conversation down, towards older
  // messages. On the phone it is real touch input (headless Chrome ignores
  // synthesised touch scroll gestures); fast drags fling like a real flick.
  const drag = async (yDistance: number, fast = false) => {
    const box = (await page.locator('.chat > .message-scroll').first().boundingBox())!;
    const x = Math.round(box.x + box.width / 2);
    if (!phone) {
      await cdp.send('Input.synthesizeScrollGesture', {
        x,
        y: Math.round(box.y + box.height / 2),
        yDistance,
        gestureSourceType: 'mouse',
        speed: fast ? 4000 : 1200,
      });
    } else {
      const startY = Math.round(box.y + box.height / 2 - yDistance / 2);
      const steps = fast ? 6 : Math.max(4, Math.ceil(Math.abs(yDistance) / 20));
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: startY }] });
      for (let i = 1; i <= steps; i++) {
        await cdp.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [{ x, y: Math.round(startY + (yDistance * i) / steps) }],
        });
        await page.waitForTimeout(fast ? 8 : 16);
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    if (!fast) await page.waitForTimeout(350);
  };
  await page.goto(origin + '/#setup=' + store.bootstrapToken);
  await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
  // On a phone the only conversation opens by itself; the sidebar is off screen.
  if (!phone) await page.locator('.sidebar').getByRole('button', { name: /Jump Check/ }).first().click();
  await expect(page.getByText(/^Message 59\./)).toBeVisible();
  await expect.poll(() => fromEnd(page)).toBeLessThan(2);
  const label = `${device} ${theme}`;

  await expect(button(page), `${label}: hidden at the latest`).toBeHidden();
  // Pulling up at the very bottom, and a tap on a message, used to show it on phones.
  await drag(-240);
  await expect(button(page), `${label}: overscroll at the bottom keeps it hidden`).toBeHidden();
  if (phone) {
    await page.getByText(/^Message 58\./).tap();
    await page.waitForTimeout(300);
    await expect(button(page), `${label}: a tap keeps it hidden`).toBeHidden();
  }
  // A small nudge back isn't "away".
  await drag(60);
  await expect(button(page), `${label}: a small nudge keeps it hidden`).toBeHidden();
  await drag(-200);
  await expect.poll(() => fromEnd(page)).toBeLessThan(2);

  await drag(350);
  await drag(350);
  await expect(button(page), `${label}: shown after reading back`).toBeVisible();
  await page.waitForTimeout(300);
  const box = (await button(page).boundingBox())!;
  const composer = (await page.locator('.composer').boundingBox())!;
  const scroller = (await page.locator('.chat > .message-scroll').first().boundingBox())!;
  const size = phone ? 40 : 36;
  expect(Math.round(box.width), `${label}: circle width`).toBe(size);
  expect(Math.round(box.height), `${label}: circle height`).toBe(size);
  expect(Math.abs(box.x + box.width / 2 - (scroller.x + scroller.width / 2)), `${label}: centred`).toBeLessThan(10);
  expect(box.y + box.height, `${label}: above the message box`).toBeLessThan(composer.y);
  await expect(page.locator('.jump-to-latest-dot')).toHaveCount(0);
  await page.screenshot({
    path: `evidence/jump-to-latest-${device}-${theme}.png`,
    clip: { x: scroller.x, y: box.y - 120, width: scroller.width, height: Math.min(260, composer.y + composer.height - box.y + 140) },
  });

  await arrive(page, `New while reading back (${label}).`);
  await expect(page.locator('.jump-to-latest-dot'), `${label}: dot for something new below`).toBeVisible();
  await expect(button(page)).toHaveAttribute('title', 'New messages below');
  await page.screenshot({
    path: `evidence/jump-to-latest-${device}-${theme}-new.png`,
    clip: { x: box.x - 60, y: box.y - 30, width: box.width + 120, height: box.height + 60 },
  });

  if (phone) await button(page).tap();
  else await button(page).click();
  await expect.poll(() => fromEnd(page), `${label}: reaches the end`).toBeLessThan(2);
  await expect(button(page), `${label}: hides after jumping`).toBeHidden();
  await expect(page.getByText(`New while reading back (${label}).`)).toBeInViewport();

  // A flick that is still coasting when you tap must not leave you short of the end.
  await drag(400);
  await drag(400);
  await expect(button(page)).toBeVisible();
  await drag(300, true);
  if (phone) await button(page).tap();
  else await button(page).click();
  await page.waitForTimeout(600);
  expect(await fromEnd(page), `${label}: jump during a flick reaches the end`).toBeLessThan(2);
  await expect(button(page)).toBeHidden();
  report.checks.push(label);
  await context.close();
}

try {
  for (const device of ['laptop', 'phone'] as const)
    for (const theme of ['light', 'dark'] as const) await run(device, theme);
  expect(errors).toEqual([]);
  report.status = 'passed';
} catch (error) {
  report.status = 'failed';
  report.error = String(error);
  process.exitCode = 1;
} finally {
  writeFileSync('evidence/jump-to-latest-ui-smoke.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ status: report.status, checks: report.checks, error: report.error }, null, 2));
  await browser.close();
  await app.close();
}
