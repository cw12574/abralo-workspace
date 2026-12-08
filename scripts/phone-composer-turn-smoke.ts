import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// The phone composer while an agent works: nothing spills past the field, with the
// box empty Stop stands alone, and typing brings Send back beside it.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-phone-composer-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: true });
const agent = store.createEmployee(owner.id, { name: 'Abralo Engineer 2', role: 'Product', harness: 'claude', permissionMode: 'bypass' });
const request = store.addMessage(agent.dmId, owner.id, 'Chris', 'human', 'Please build and install all the new changes locally');
const reply = store.addMessage(agent.dmId, agent.id, agent.name, 'agent', 'Running the full suite, then building.', null, [], 'phone-run');
const { app, supervisor } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
supervisor.dispatch = async () => {};
// Started after the service is up, so startup recovery does not treat it as cut off.
store.run(
  'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
  'phone-run', agent.dmId, owner.id, agent.id, request.id, reply.id, 'running', now(), now(), uid(),
);
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const checks: string[] = [];
mkdirSync('evidence', { recursive: true });
try {
  for (const [width, height] of [[390, 844], [360, 740], [320, 640]]) {
    const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, hasTouch: true, isMobile: true });
    await page.request.post(origin + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
    await page.goto(origin + '/?conversation=' + agent.dmId);
    const composer = page.locator('.composer');
    await expect(composer.locator('.stop')).toBeVisible();
    for (const theme of ['light', 'dark']) {
      await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
      await page.waitForTimeout(700);
      const fits = await composer.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return [...el.querySelectorAll('button')].filter((b) => b.offsetParent).every((b) => {
          const r = b.getBoundingClientRect();
          return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
        });
      });
      expect(fits, `controls fit inside the composer at ${width}px ${theme}`).toBe(true);
      await expect(composer.locator('.send')).toBeHidden();
      await page.screenshot({ path: `evidence/phone-composer-turn-${width}-${theme}.png` });
      await composer.locator('textarea').fill('Also check the phone layout');
      await expect(composer.locator('.send')).toBeVisible();
      const fitsTyping = await composer.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return [...el.querySelectorAll('button')].filter((b) => b.offsetParent).every((b) => {
          const r = b.getBoundingClientRect();
          return r.left >= box.left - 0.5 && r.right <= box.right + 0.5;
        });
      });
      expect(fitsTyping, `controls fit while typing at ${width}px ${theme}`).toBe(true);
      await page.screenshot({ path: `evidence/phone-composer-turn-typing-${width}-${theme}.png` });
      await composer.locator('textarea').fill('');
    }
    checks.push(`${width}px: Stop alone when empty, Stop and Send when typing, nothing past the edge, both themes`);
    await page.close();
  }
  console.log(JSON.stringify({ status: 'passed', checks }, null, 2));
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await browser.close();
  await Promise.race([app.close(), new Promise((r) => setTimeout(r, 5000))]);
  process.exit(process.exitCode ?? 0);
}
