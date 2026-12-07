// Checks never register Windows notifications (that rewrites the Start menu shortcut).
process.env.WORKSPACE_NATIVE_NOTIFICATIONS = 'off';
import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// An agent uses its background browser through the real workspace tools, while the
// human watches it live, approves a form with its values shown, and is asked to sign in.
const site = createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  if (req.url?.startsWith('/dns'))
    return res.end(`<title>Advanced DNS</title><style>body{font:16px system-ui;margin:40px}</style><h1>abralo.com · Advanced DNS</h1><form action="/dns/save" method="post"><label>Host <input name="host" value="relay"></label> <label>Value <input name="value" value="rxcpyque.up.railway.app"></label><input type="hidden" name="csrf" value="secret-token"><button>Save record</button></form>`);
  res.end('<title>Sign in</title><h1>Sign in to Example Registrar</h1>');
});
await new Promise<void>((r) => site.listen(0, '127.0.0.1', () => r()));
const siteUrl = `http://127.0.0.1:${(site.address() as any).port}`;

const store = new Store(mkdtempSync(join(tmpdir(), 'agent-browser-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: false });
const agent = store.createEmployee(owner.id, { name: 'Running Engineer', role: 'Infrastructure', harness: 'claude', model: '', cwd: '', instructions: '' });
const { app, supervisor } = await createApp(store, { staticRoot: process.env.CONNECTIONS_STATIC_ROOT });
let script: (call: (args: any) => Promise<any>) => Promise<void> = async () => {};
supervisor.adapters.claude = {
  info: async () => ({ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
  dispose: async () => {},
  run: async (input: any) => {
    const client = new Client({ name: 'stand-in', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(input.tools.workspace.url), {
      requestInit: { headers: input.tools.workspace.headers },
    }));
    const call = (args: any) => client.callTool({ name: 'workspace_browser', arguments: args });
    input.emit({ type: 'text', text: 'Opening the DNS page in my browser.' });
    await script(call);
    await client.close();
    input.emit({ type: 'complete' });
  },
} as any;
const address = await app.listen({ host: '127.0.0.1', port: 0 });
supervisor.origin = address;
const send = (text: string) => {
  store.accept(owner, agent.dmId, { text, key: uid(), attachments: [], recipients: [agent.id] });
  void supervisor.dispatch();
};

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
  await page.getByRole('button', { name: 'Running Engineer', exact: true }).click();
  return page;
}
const shot = (page: Page, name: string) => page.screenshot({ path: `evidence/agent-browser-${name}.png` });

// 1. The agent fills a form in the background; the human sees it live and the exact values.
let release!: () => void;
script = async (call) => {
  await call({ action: 'navigate', url: siteUrl + '/dns' });
  await new Promise<void>((r) => (release = r));
  await call({ action: 'click', selector: 'button' });
};
const page = await open('light');
send('Add the relay DNS record.');
await expect(page.locator('.agent-browser img')).toBeVisible({ timeout: 20000 });
await expect(page.locator('.agent-browser')).toContainText('Browsing 127.0.0.1');
await expect.poll(async () => page.locator('.agent-browser img').evaluate((img: HTMLImageElement) => img.naturalWidth), { timeout: 10000 }).toBeGreaterThan(100);
await shot(page, 'live-light');
release();
await expect(page.locator('.decision')).toContainText('Submit a form on', { timeout: 20000 });
await expect(page.locator('.decision-values')).toContainText('rxcpyque.up.railway.app');
await expect(page.locator('.decision')).not.toContainText('secret-token');
await shot(page, 'form-values-light');
await page.getByRole('button', { name: 'Decline' }).click();
await expect(page.locator('.decision')).toHaveCount(0, { timeout: 20000 });

// 2. A site needs signing in: one card, opened by the human.
script = async (call) => {
  await call({ action: 'navigate', url: siteUrl + '/login' });
  await call({ action: 'sign_in', url: siteUrl + '/login', reason: 'Example Registrar needs you to sign in before I can add the DNS records.' });
};
send('Now sign in to the registrar.');
await expect(page.locator('.decision')).toContainText('Sign in to 127.0.0.1', { timeout: 20000 });
await expect(page.getByRole('button', { name: 'Open sign-in window' })).toBeVisible();
await expect(page.getByRole('button', { name: 'Not now' })).toBeVisible();
await shot(page, 'sign-in-light');
for (const [theme, phone] of [['dark', false], ['light', true], ['dark', true]] as const) {
  const p = await open(theme, phone);
  await expect(p.locator('.decision')).toContainText('Sign in to', { timeout: 20000 });
  await shot(p, `sign-in-${theme}${phone ? '-phone' : ''}`);
  await p.context().close();
}

if (errors.length) throw new Error('Page errors:\n' + errors.join('\n'));
console.log('Agent browser UI smoke passed.');
await browser.close();
await app.close();
site.close();
