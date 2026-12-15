import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { recordHandoff, recordReturn } from '../apps/service/src/handoffs.js';

// The organization overview with a realistic workspace: two projects and loose
// employees, three of them working (one on a handoff), one asking for approval, a
// connection to make, a routine that ran, and replies that finished while away.
// Screens on a laptop and a phone, light and dark; every kind of row opens its conversation.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const out = process.env.ORGANIZATION_EVIDENCE || 'evidence/organization';
mkdirSync(out, { recursive: true });

const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-org-ui-')));
const owner = store.createOwner('Sam');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Acorn Studio');
const hire = (name: string, role: string) =>
  store.createEmployee(owner.id, { name, role, harness: 'codex', model: '', cwd: '', instructions: '' });
const engineer = hire('Website Engineer', 'Builds features and fixes bugs');
const designer = hire('Website Designer', 'Designs pages and components');
const writer = hire('Website Writer', 'Writes docs and release notes');
const lead = hire('Support Lead', 'Answers customers');
const researcher = hire('Support Researcher', 'Finds patterns in tickets');
const marketing = hire('Marketing', 'Runs launches and growth');
const inbox = hire('Inbox Helper', 'Sorts email');

const { app, supervisor } = await createApp(store, { staticRoot: process.env.ORGANIZATION_STATIC_ROOT });
const headers = { cookie: 'workspace=' + store.newSession(owner.id), 'x-workspace-request': '1' };
for (const [name, team] of [
  ['Website', [engineer, designer, writer]],
  ['Support', [lead, researcher]],
] as const) {
  const made = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers,
    payload: { name, source: { type: 'none' }, roles: [], move: team.map((e) => e.id), harness: 'codex' },
  });
  if (made.statusCode !== 200) throw new Error(made.body);
}

// Live work: each employee's stand-in harness does one thing and then keeps working.
const forever = new Promise<void>(() => {});
supervisor.adapters.codex = {
  info: async () => ({}) as any,
  dispose: async () => {},
  run: async (input: any) => {
    const id = input.employee?.id;
    input.emit({ type: 'text', text: 'On it.' });
    if (id === engineer.id)
      input.emit({ type: 'activity', id: 'a', data: { type: 'tool', title: 'Running the test suite', state: 'running' } });
    if (id === designer.id)
      input.emit({ type: 'activity', id: 'a', data: { type: 'tool', title: 'Sketching three pricing layouts', state: 'running' } });
    if (id === writer.id)
      await input.decide({ kind: 'permission', title: 'Bash', detail: { command: 'git push origin docs/changelog' } });
    await forever;
  },
} as any;

const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
/** A finished piece of work in the past, as the workspace records it. */
function finished(e: any, request: string, reply: string, minutesAgo: number, opts: { author?: string; read?: boolean } = {}) {
  const q = store.addMessage(e.dmId, opts.author || owner.id, opts.author ? 'Workspace' : 'Sam', opts.author ? 'system' : 'human', request);
  const runId = uid();
  const r = store.addMessage(e.dmId, e.id, e.name, 'agent', reply, null, [], runId);
  store.run('UPDATE messages SET created_at=? WHERE id IN (?,?)', ago(minutesAgo + 3), q.id, r.id);
  store.run(
    'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    runId, e.dmId, null, owner.id, e.id, q.id, r.id, 'completed', ago(minutesAgo + 3), ago(minutesAgo), 'k',
  );
  store.run('INSERT OR IGNORE INTO inbox VALUES(?,?,?,?)', owner.id, r.id, opts.read ? 1 : 0, ago(minutesAgo));
  return { q, r, runId };
}
finished(inbox, 'Sort this morning’s email', 'Sorted 31 emails into Receipts, Newsletters and Needs reply.', 26 * 60, { read: true });
finished(engineer, 'Fix the broken footer links', 'Fixed the footer: three links pointed at the old docs site.', 3 * 60, { read: true });
finished(marketing, 'Routine: Morning numbers\n\nPost yesterday’s sign-ups and where they came from.', 'Sign-ups: 42 yesterday, up from 31. Most came from the Show HN post.', 70, { author: 'workspace' });
finished(writer, 'Write the changelog for 1.0.3', 'The 1.0.3 changelog is ready in docs/changelog.md, with nine entries.', 50);
finished(lead, 'Reply to the refund emails', 'Drafted replies to six refund emails. They are in Gmail drafts for you to send.', 22);

// A handoff that came back: the support lead asked the researcher.
const brief = store.addMessage(researcher.dmId, lead.id, lead.name, 'agent', `@${researcher.name} — Find the five most common refund reasons this month`);
store.run("INSERT INTO outbox VALUES(?,?,?,?,'done',?)", uid(), brief.id, researcher.id, owner.id, ago(40));
store.set('delegation.parent.' + brief.id, { runId: 'past', employeeId: lead.id });
recordHandoff(store, {
  id: brief.id, userId: owner.id, parentRunId: 'past', fromId: lead.id, toId: researcher.id,
  conversationId: researcher.dmId, task: brief.text, purpose: 'research', createdAt: ago(40),
});
store.set('delegation.lineage.' + brief.id, [lead.id, researcher.id]);
const answer = store.addMessage(researcher.dmId, researcher.id, researcher.name, 'agent', 'Top reasons: charged twice, forgot to cancel, missing feature, slow support, and moving to a team plan.', null, [], 'r-past');
store.run(
  'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
  'r-past', researcher.dmId, null, owner.id, researcher.id, brief.id, answer.id, 'completed', ago(40), ago(35), 'k',
);
store.set(`delegation.returned.${brief.id}.${researcher.id}`, 'm');
recordReturn(store, brief.id, 'm', ago(35));
store.run('INSERT OR IGNORE INTO inbox VALUES(?,?,1,?)', owner.id, answer.id, ago(35));

// A connection only the human can make.
store.run(
  "INSERT INTO connections VALUES(?,?,?,?,'awaiting_authorization',?)",
  uid(), owner.id, 'gmail', 'Gmail', JSON.stringify({ conversationId: lead.dmId, createdAt: ago(18), purpose: 'Send the drafted refund replies' }),
);
store.set('organization.visited.' + owner.id, ago(2 * 60));

// Now the live work: the engineer and writer get requests; marketing hands work to the designer.
const send = (e: any, text: string) =>
  store.accept(owner, e.dmId, { text, key: uid(), attachments: [], recipients: [e.id] });
send(engineer, 'Build the pricing page from the design in Figma');
send(writer, 'Publish the changelog');
const marketingRun = send(marketing, 'Get the pricing page ready for launch');
await supervisor.dispatch();
const handoff = store.addMessage(designer.dmId, marketing.id, marketing.name, 'agent', `@${designer.name} — Design the pricing page hero, three tiers, our usual type`);
store.run("INSERT INTO outbox VALUES(?,?,?,?,'pending',?)", uid(), handoff.id, designer.id, owner.id, now());
store.set('delegation.parent.' + handoff.id, { messageId: marketingRun.id, employeeId: marketing.id });
recordHandoff(store, {
  id: handoff.id, userId: owner.id, parentRunId: '', fromId: marketing.id, toId: designer.id,
  conversationId: designer.dmId, task: handoff.text, purpose: 'execute', createdAt: now(),
});
store.set('delegation.lineage.' + handoff.id, [marketing.id, designer.id]);
await supervisor.dispatch();
await expect.poll(() => store.one("SELECT COUNT(*) n FROM decisions WHERE state='pending'").n).toBe(1);
await expect.poll(() => store.one("SELECT COUNT(*) n FROM runs WHERE state='running'").n).toBeGreaterThanOrEqual(3);

const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors: string[] = [];

/** `tall` grows the window to the whole overview, which scrolls inside its own panel. */
async function shoot(page: Page, name: string, tall = false) {
  const size = page.viewportSize()!;
  if (tall) {
    const height = await page.evaluate(() => {
      const view = document.querySelector('.org-view')!;
      return Math.ceil(view.getBoundingClientRect().top + view.scrollHeight);
    });
    await page.setViewportSize({ width: size.width, height: Math.max(size.height, height) });
  }
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${out}/${name}-${size.width}-${theme}.png` });
  }
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
  if (tall) await page.setViewportSize(size);
}

try {
  for (const [width, height] of [
    [1280, 860],
    [390, 844],
  ]) {
    const page = await browser.newPage({ viewport: { width, height } });
    page.on('pageerror', (e) => errors.push(e.message));
    store.set('organization.visited.' + owner.id, ago(2 * 60));
    await page.context().addCookies([{ name: 'workspace', value: headers.cookie.slice('workspace='.length), url: address }]);
    await page.addInitScript(() => localStorage.setItem('active-view', 'chat'));
    await page.goto(address);
    const phone = width < 600;
    if (phone) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Organization' }).click();
    await expect(page.getByRole('heading', { name: 'Organization', level: 1 })).toBeVisible();

    // Waiting on you: the approval and the connection, nothing else.
    const waiting = page.locator('section', { has: page.getByRole('heading', { name: 'Waiting on you' }) }).locator('li');
    await expect(waiting).toHaveCount(2);
    await expect(waiting.filter({ hasText: 'git push origin docs/changelog' })).toContainText('Website Writer');
    await expect(waiting.filter({ hasText: 'Gmail' })).toContainText('Support Lead');

    // While you were away: the routine, the replies and the handoff result, newest first.
    const away = page.locator('section', { has: page.getByRole('heading', { name: 'While you were away' }) }).locator('li');
    await expect(away.first()).toContainText('Reply to the refund emails');
    await expect(away.filter({ hasText: 'Morning numbers' })).toContainText('Routine');
    await expect(away.filter({ hasText: 'Fix the broken footer' })).toHaveCount(0);

    // Handoffs: the live one and the one that came back.
    const handoffs = page.locator('section', { has: page.getByRole('heading', { name: 'Handoffs' }) }).locator('li');
    await expect(handoffs.filter({ hasText: 'Design the pricing page hero' })).toContainText('Working');
    await expect(handoffs.filter({ hasText: 'refund reasons' })).toContainText('Done · sent back');

    // Teams, in project order, each employee's state and one plain line.
    const person = (name: string) => page.locator('.org-person').filter({ hasText: name });
    await expect(person('Website Engineer')).toContainText('Working');
    await expect(person('Website Engineer')).toContainText('Running the test suite');
    await expect(person('Website Writer')).toContainText('Waiting on you');
    await expect(person('Website Designer')).toContainText('Handoff: Design the pricing page hero');
    await expect(person('Inbox Helper')).toContainText('Idle');
    await expect(person('Inbox Helper')).toContainText('Sorted 31 emails');

    await shoot(page, 'organization');

    // While an agent streams steps, the screen still updates within a couple of seconds.
    if (!phone) {
      const stream = setInterval(
        () => store.emit('activity.updated', engineer.dmId, { activity: { id: 'a', title: 'Working' } }, owner.id),
        150,
      );
      try {
        finished(researcher, 'Tag last month’s tickets', 'Tagged 212 tickets by topic.', 25);
        store.emit('run.changed', researcher.dmId, {}, owner.id);
        await expect(away.filter({ hasText: 'Tag last month’s tickets' })).toHaveCount(1, { timeout: 3000 });
      } finally {
        clearInterval(stream);
      }
    }
    await shoot(page, 'organization-full', true);

    // Every row opens its conversation.
    await waiting.filter({ hasText: 'git push' }).click();
    await expect(page.locator('.conversation-header h1')).toHaveText('Website Writer');
    if (phone) await page.getByRole('button', { name: 'Open navigation' }).click();
    if (phone) await page.waitForTimeout(300);
    if (phone) await shoot(page, 'sidebar');
    await page.getByRole('button', { name: 'Organization' }).click();
    await handoffs.filter({ hasText: 'Design the pricing page hero' }).click();
    // A hand-off follows its piece of work, step by step; each step opens where it happened.
    await expect(page.locator('.org-detail')).toContainText('Following one piece of work');
    await page.getByRole('button', { name: '← Whole organization' }).click();
    await page.locator('.org-person').filter({ hasText: 'Website Designer' }).click();
    await expect(page.locator('.conversation-header h1')).toHaveText('Website Designer');
    if (phone) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Organization' }).click();
    // Having visited, the list stays put while open and the next visit starts later.
    await expect(away.filter({ hasText: 'Morning numbers' })).toHaveCount(1);
    await person('Inbox Helper').click();
    await expect(page.locator('.conversation-header h1')).toHaveText('Inbox Helper');
    await page.close();
  }
  // A request that fails as the screen opens is tried again by itself: no blank screen, no message.
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.context().addCookies([{ name: 'workspace', value: headers.cookie.slice('workspace='.length), url: address }]);
    await page.addInitScript(() => localStorage.setItem('active-view', 'organization'));
    let drop = 1;
    await page.route('**/api/organization?*', (route) => (drop-- > 0 ? route.abort() : route.continue()));
    await page.goto(address);
    await expect(page.locator('.org-map')).toBeVisible({ timeout: 10000 });
    await expect(page.locator('.error-bar')).toHaveCount(0);

    // Out of reach for longer: it says so, then fills in and takes the message down by itself.
    drop = 4;
    await page.reload();
    await expect(page.locator('.error-bar')).toContainText('Cannot reach Abralo', { timeout: 10000 });
    await expect(page.locator('.org-map')).toBeVisible({ timeout: 15000 });
    await expect(page.locator('.error-bar')).toHaveCount(0);
    await page.close();
  }
  if (errors.length) throw new Error('Page errors: ' + errors.join('; '));
  const visited = store.setting('organization.visited.' + owner.id);
  if (Date.parse(visited) < Date.now() - 5 * 60000) throw new Error('The visit was not recorded.');
  console.log('Organization UI checks passed. Screens in ' + out);
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
  // The stand-in runs never end, so do not wait for them to close.
  process.exit(process.exitCode || 0);
}
