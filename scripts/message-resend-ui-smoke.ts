import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Editing a message sent to an agent reruns the agent from that message. The earlier
// version and its replies stay switchable, and the editor says what resending replaces.
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-message-resend-ui-')));
const owner = store.createOwner('Chris');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Studio');
const agent = store.createEmployee(owner.id, {
  name: 'Trip Planner', role: 'Planning', harness: 'codex', model: '', cwd: '', instructions: '',
});
const { app, supervisor } = await createApp(store, {
  staticRoot: process.env.CONNECTIONS_STATIC_ROOT,
});
const prompts: string[] = [];
let holdNext = false;
supervisor.adapters.codex = {
  info: async () => ({}) as any,
  dispose: async () => {},
  run: async (input: any) => {
    prompts.push(input.prompt);
    const request = input.prompt.split('Current request:\n').at(-1).split('\n')[0];
    if (holdNext) {
      holdNext = false;
      input.emit({ type: 'text', text: 'Drafting the long version' });
      await new Promise<void>((resolve) => input.signal.addEventListener('abort', () => resolve()));
      input.emit({ type: 'complete', data: { cancelled: true } });
      return;
    }
    input.emit({ type: 'text', text: 'Reply to: ' + request });
    input.emit({ type: 'complete' });
  },
} as any;
const settle = async () => {
  for (let i = 0; i < 40; i++) {
    await supervisor.dispatch();
    await Promise.all([...supervisor.inflight]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (!store.one("SELECT 1 FROM outbox WHERE status IN ('pending','new','claimed')")) return;
  }
};
const send = async (text: string) => {
  const message = store.accept(owner, agent.dmId, {
    text, key: uid(), attachments: [], recipients: [agent.id],
  });
  await settle();
  return message;
};
const first = await send('Plan three days in Rome');
// The first reply changed a file, so resending must say it will not undo that.
const firstRun = store.one('SELECT id FROM runs WHERE message_id=?', first.id);
store.run(
  'INSERT INTO activities VALUES(?,?,?)', firstRun.id + ':final-diff', firstRun.id,
  JSON.stringify({
    id: firstRun.id + ':final-diff', type: 'diff', title: 'Code changes', state: 'complete', time: now(),
    detail: 'diff --git a/trip/itinerary.md b/trip/itinerary.md\n+Day 1\n',
  }),
);
await send('Add a food tour');

const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1180, height: 820 } });
const pageErrors: string[] = [];
page.on('pageerror', (error) => pageErrors.push(error.message));
const bootstrap = await page.request.post(address + '/api/bootstrap', {
  data: { token: store.bootstrapToken }, headers: { 'x-workspace-request': '1' },
});
if (!bootstrap.ok()) throw new Error(await bootstrap.text());
mkdirSync('evidence', { recursive: true });
const shot = (name: string) => page.screenshot({ path: `evidence/message-resend-${name}.png` });
const messageWith = (p: Page, text: string) =>
  p.locator('article.message').filter({ has: p.getByText(text, { exact: true }) });
const startEdit = async (text: string) => {
  const message = messageWith(page, text);
  await message.hover();
  await message.getByRole('button', { name: 'Edit message' }).click();
  return page.getByRole('textbox', { name: 'Edit message' });
};

await page.goto(address);
await page.getByRole('button', { name: 'Trip Planner', exact: false }).first().click();
await expect(page.getByText('Reply to: Add a food tour')).toBeVisible();

// 1. Edit the first message: the editor explains what resending replaces.
let editor = await startEdit('Plan three days in Rome');
const note = page.getByRole('note');
await expect(note).toContainText('The 3 messages after this one move to the earlier version');
await expect(note).toContainText('Changed 1 file (trip/itinerary.md)');
await expect(page.getByRole('button', { name: 'Save only' })).toBeDisabled();
await editor.fill('Plan three days in Paris');
await shot('editor-light');
await page.getByRole('button', { name: 'Toggle theme' }).click();
await shot('editor-dark');
await page.getByRole('button', { name: 'Save and resend' }).click();
await expect(page.getByText('Reply to: Plan three days in Paris')).toBeVisible();
await expect(page.getByText('Reply to: Add a food tour')).toHaveCount(0);
await expect(page.getByText('Plan three days in Rome', { exact: true })).toHaveCount(0);
const versions = page.getByRole('group', { name: 'Message versions' });
await expect(versions).toContainText('2/2');
await shot('resent-dark');

// 2. Switch back to the earlier version and its replies, across a reload.
await page.getByRole('button', { name: 'Show previous version' }).click();
await expect(versions).toContainText('1/2');
await expect(page.getByText('Reply to: Add a food tour')).toBeVisible();
await expect(page.getByText('Reply to: Plan three days in Paris')).toHaveCount(0);
await page.reload();
await expect(page.getByRole('group', { name: 'Message versions' })).toContainText('1/2');
await expect(page.getByText('Reply to: Add a food tour')).toBeVisible();
await page.getByRole('button', { name: 'Show next version' }).click();
await expect(page.getByText('Reply to: Plan three days in Paris')).toBeVisible();
await expect(page.getByText('Add a food tour', { exact: true })).toHaveCount(0);

// 3. Edit while the agent is still replying: the reply stops and the agent starts again.
holdNext = true;
const held = store.accept(owner, agent.dmId, {
  text: 'Write a long packing list', key: uid(), attachments: [], recipients: [agent.id],
});
void supervisor.dispatch();
await expect(page.getByText('Drafting the long version')).toBeVisible();
editor = await startEdit('Write a long packing list');
await expect(page.getByRole('note')).toContainText('Stops the reply in progress.');
await editor.fill('Write a short packing list');
await editor.press('Control+Enter');
await settle();
await expect(page.getByText('Reply to: Write a short packing list')).toBeVisible();
await expect(page.getByText('Drafting the long version')).toHaveCount(0);
expect(store.all('SELECT state FROM runs WHERE message_id=? ORDER BY created_at', held.id)
  .map((run) => run.state)).toEqual(['cancelled', 'completed']);

// 4. Save only fixes wording without rerunning the agent.
const runsBefore = prompts.length;
editor = await startEdit('Write a short packing list');
await editor.fill('Write a short packing list for Paris');
await page.getByRole('button', { name: 'Save only' }).click();
await expect(page.getByText('Write a short packing list for Paris', { exact: true })).toBeVisible();
await settle();
expect(prompts.length).toBe(runsBefore);

// 5. Mobile, light and dark.
await page.setViewportSize({ width: 390, height: 844 });
await expect(page.getByRole('group', { name: 'Message versions' }).first()).toBeVisible();
await shot('mobile-dark');
editor = await startEdit('Plan three days in Paris');
await expect(page.getByRole('button', { name: 'Save and resend' })).toBeInViewport();
await shot('mobile-editor-dark');
await page.keyboard.press('Escape');
await page.getByRole('button', { name: 'Open navigation' }).click();
await page.getByRole('button', { name: 'Toggle theme' }).click();
await page.getByRole('button', { name: 'Trip Planner', exact: false }).first().click();
editor = await startEdit('Plan three days in Paris');
await expect(page.getByRole('button', { name: 'Save and resend' })).toBeInViewport();
await shot('mobile-editor-light');
expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

if (pageErrors.length) throw new Error(pageErrors.join('\n'));
writeFileSync('evidence/message-resend-ui.json', JSON.stringify({
  status: 'passed',
  checked: [
    'editor explains later messages and earlier file changes before resending',
    'save and resend reruns from the edited message and hides the replaced replies',
    'version switcher shows earlier version and replies, persists across reload',
    'editing mid-reply stops the old reply; only the new wording completes',
    'save only does not rerun the agent',
    'desktop and 390px mobile, light and dark',
  ],
  runs: prompts.length,
}, null, 2));
console.log(JSON.stringify({ status: 'passed' }));
await browser.close();
await app.close();
