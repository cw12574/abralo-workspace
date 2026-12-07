import { chromium, expect } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// A turn paused by a provider limit reads like the usage page's attention rows.
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-limit-wait-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
const agent = store.createEmployee(owner.id, { name: 'Running Engineer', role: 'Engineering', harness: 'claude', model: '', cwd: '', instructions: '' });
const request = store.addMessage(agent.dmId, owner.id, owner.name, 'human', 'Carry on with the import');
const runId = uid();
const response = store.addMessage(agent.dmId, agent.id, agent.name, 'agent', '', null, [], runId);
store.run(
  'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
  runId, agent.dmId, owner.id, agent.id, request.id, response.id, 'provider_limited', now(), now(), uid(),
);
const reset = new Date(Date.now() + 73 * 60_000);
reset.setSeconds(0, 0);
store.set('run.limit.' + runId, { provider: 'Claude Code', window: 'session', retryAt: reset.toISOString(), message: 'limit' });
store.set('run.autoResume.' + runId, true);
store.set('run.sharedText.' + runId, '');

const { app } = await createApp(store);
const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1000, height: 520 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
const bootstrap = await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
if (!bootstrap.ok()) throw new Error(await bootstrap.text());
await page.goto(address);
await page.getByRole('button', { name: 'Running Engineer', exact: false }).first().click();
const card = page.locator('.limit-wait');
await expect(card).toBeVisible();
const time = reset.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
await expect(card).toContainText('Paused until');
await expect(card).toContainText('Claude Code’s session limit. Continues automatically.');
await expect(card.getByRole('button', { name: 'Don’t resume' })).toBeVisible();
mkdirSync('evidence', { recursive: true });
await page.getByRole('button', { name: 'Toggle theme' }).click();
await page.waitForTimeout(600);
await card.screenshot({ path: 'evidence/limit-wait-dark.png' });
await card.getByRole('button', { name: 'Don’t resume' }).click();
await expect(card.getByRole('button', { name: 'Resume automatically' })).toBeVisible();
await expect(card).toContainText('Waiting for you to resume.');
await card.screenshot({ path: 'evidence/limit-wait-off-dark.png' });
if (errors.length) throw new Error(errors.join('\n'));
console.log(JSON.stringify({ status: 'passed', expectedTime: time, text: await card.innerText() }));
await browser.close();
await app.close();
