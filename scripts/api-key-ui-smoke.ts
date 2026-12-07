// Checks never register Windows notifications (that rewrites the Start menu shortcut).
process.env.WORKSPACE_NATIVE_NOTIFICATIONS = 'off';
import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// An agent asks for a Kaggle key; the person pastes it into a card; the agent's next turn
// has only a placeholder; the key appears on the Connections page.
const store = new Store(mkdtempSync(join(tmpdir(), 'api-key-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
const agent = store.createEmployee(owner.id, { name: 'YouTuber', role: 'Video production', harness: 'claude', model: '', cwd: '', instructions: '' });
const { app, supervisor } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
const envs: Record<string, string>[] = [];
supervisor.adapters.claude = {
  info: async () => ({ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
  dispose: async () => {},
  run: async (input: any) => {
    envs.push(input.env || {});
    if (envs.length === 1) {
      const client = new Client({ name: 'stand-in', version: '1' });
      await client.connect(new StreamableHTTPClientTransport(new URL(input.tools.workspace.url), { requestInit: { headers: input.tools.workspace.headers } }));
      await client.callTool({
        name: 'workspace_key',
        arguments: { action: 'request', service: 'Kaggle', hosts: ['kaggle.com'], env: ['KAGGLE_API_TOKEN'], keyUrl: 'https://www.kaggle.com/settings', reason: 'To render the ocean-dive shots on a free Kaggle GPU.' },
      });
      await client.close();
      input.emit({ type: 'text', text: 'I need a Kaggle key to send renders to a free GPU.' });
    } else input.emit({ type: 'text', text: 'Thanks, sending the first render to Kaggle.' });
    input.emit({ type: 'complete' });
  },
} as any;
const address = await app.listen({ host: '127.0.0.1', port: 0 });
supervisor.origin = address;

const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors: string[] = [];
mkdirSync('evidence', { recursive: true });
async function open(theme: string, phone = false) {
  const context = await browser.newContext({ viewport: phone ? { width: 390, height: 844 } : { width: 1100, height: 760 } });
  await context.addInitScript((t) => localStorage.setItem('theme', t), theme);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.request.post(address + '/api/bootstrap', { data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' } });
  await page.goto(address);
  if (phone) await page.getByRole('button', { name: 'Open navigation' }).click();
  await page.getByRole('button', { name: 'YouTuber', exact: true }).click();
  return page;
}
const shot = (page: Page, name: string) => page.screenshot({ path: `evidence/api-key-${name}.png` });

store.accept(owner, agent.dmId, { text: 'Render the ocean dive on Kaggle.', key: uid(), attachments: [], recipients: [agent.id] });
void supervisor.dispatch();
const page = await open('light');
const card = page.locator('.decision');
await expect(card).toContainText('YouTuber needs your Kaggle key', { timeout: 20000 });
await expect(card).toContainText('used only with kaggle.com');
await expect(card.getByRole('link', { name: 'Get a Kaggle key' })).toHaveAttribute('href', 'https://www.kaggle.com/settings');
await expect(card.getByRole('button', { name: 'Save key' })).toBeDisabled();
await shot(page, 'card-light');
for (const [theme, phone] of [['dark', false], ['light', true], ['dark', true]] as const) {
  const p = await open(theme, phone);
  await expect(p.locator('.decision')).toContainText('needs your Kaggle key', { timeout: 20000 });
  await shot(p, `card-${theme}${phone ? '-phone' : ''}`);
  await p.context().close();
}
await card.getByLabel('Kaggle key').fill('KGAT_real_secret_value_123');
await expect(card.getByLabel('Kaggle key')).toHaveAttribute('type', 'password');
await card.getByRole('button', { name: 'Save key' }).click();
await expect(page.locator('.decision')).toHaveCount(0, { timeout: 20000 });
// The agent continues, holding only a placeholder.
await expect.poll(() => envs.length, { timeout: 20000 }).toBe(2);
if (!/^abralo_key_/.test(envs[1].KAGGLE_API_TOKEN || '')) throw new Error('The resumed task did not get the placeholder.');
if (JSON.stringify(envs).includes('real_secret') || JSON.stringify(store.all('SELECT * FROM messages')).includes('real_secret'))
  throw new Error('The key leaked into the agent environment or the conversation.');
await expect(page.locator('main')).toContainText('sending the first render to Kaggle', { timeout: 20000 });
await page.getByRole('button', { name: 'Connections' }).click();
await expect(page.locator('#connections-keys')).toContainText('API keys');
const keyList = page.getByRole('list', { name: 'API keys' });
await expect(keyList).toContainText('Kaggle');
await expect(keyList).toContainText('Used with kaggle.com · not used yet');
await shot(page, 'connections-light');

if (errors.length) throw new Error('Page errors:\n' + errors.join('\n'));
console.log('API key UI smoke passed.');
await browser.close();
await app.close();
