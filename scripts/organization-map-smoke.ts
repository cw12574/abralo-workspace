import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { recordHandoff, recordReturn } from '../apps/service/src/handoffs.js';

// The organization map with a sample company: three project teams and two loose agents,
// a day of requests, hand-offs, results and decisions, three agents at work now and one
// waiting for its owner. Checks the map explains itself in place (captions, hover text,
// waiting label, following one piece of work, Teams, catching up), on a laptop and a
// phone, light and dark, and that new work flies across the map as it happens.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const out = process.env.ORGANIZATION_EVIDENCE || 'evidence/organization-map';
mkdirSync(out, { recursive: true });

const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-map-ui-')));
const owner = store.createOwner('Sam');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Acorn Studio');
const hire = (name: string, role: string) =>
  store.createEmployee(owner.id, { name, role, harness: 'codex', model: '', cwd: '', instructions: '' });
const E = {
  eng: hire('Website Engineer', 'Builds features'),
  des: hire('Website Designer', 'Designs pages'),
  wri: hire('Website Writer', 'Docs and release notes'),
  rev: hire('Reviewer', 'Checks changes'),
  lead: hire('Support Lead', 'Answers customers'),
  res: hire('Support Researcher', 'Finds patterns in tickets'),
  bill: hire('Billing', 'Refunds and invoices'),
  mkt: hire('Marketing', 'Launches and growth'),
  soc: hire('Social', 'Posts and replies'),
  ana: hire('Analyst', 'Numbers'),
  inbox: hire('Inbox Helper', 'Sorts email'),
  cos: hire('Chief of Staff', 'Keeps track of everything'),
};
const { app } = await createApp(store, { staticRoot: process.env.ORGANIZATION_STATIC_ROOT });
const headers = { cookie: 'workspace=' + store.newSession(owner.id), 'x-workspace-request': '1' };
for (const [name, team] of [
  ['Website', [E.eng, E.des, E.wri, E.rev]],
  ['Support', [E.lead, E.res, E.bill]],
  ['Growth', [E.mkt, E.soc, E.ana]],
] as const) {
  const made = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers,
    payload: { name, source: { type: 'none' }, roles: [], move: team.map((e) => e.id), harness: 'codex' },
  });
  if (made.statusCode !== 200) throw new Error(made.body);
}

const ago = (minutes: number) => new Date(Date.now() - minutes * 60000).toISOString();
const runRow = (e: any, messageId: string, reply: string, state: string, startAgo: number, endAgo: number) => {
  const id = uid();
  const r = store.addMessage(e.dmId, e.id, e.name, 'agent', reply, null, [], id);
  store.run('UPDATE messages SET created_at=? WHERE id=?', ago(endAgo), r.id);
  store.run(
    'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id, e.dmId, null, owner.id, e.id, messageId, r.id, state, ago(startAgo), ago(endAgo), 'k',
  );
  if (state === 'completed') store.run('INSERT OR IGNORE INTO inbox VALUES(?,?,1,?)', owner.id, r.id, ago(endAgo));
  return id;
};
/** Sam asks `e`; the work ends `endAgo` minutes ago, or is still going when null. */
function ask(e: any, text: string, startAgo: number, endAgo: number | null, reply = 'Done.') {
  const q = store.addMessage(e.dmId, owner.id, 'Sam', 'human', text);
  store.run('UPDATE messages SET created_at=? WHERE id=?', ago(startAgo), q.id);
  return runRow(e, q.id, endAgo === null ? 'On it.' : reply, endAgo === null ? 'running' : 'completed', startAgo, endAgo ?? 0);
}
/** `from` briefs `to` during run `parent`; the result comes back `endAgo` minutes ago. */
function hand(from: any, parent: string, to: any, task: string, startAgo: number, endAgo: number | null, result = 'Done.') {
  const brief = store.addMessage(to.dmId, from.id, from.name, 'agent', `@${to.name} — ${task}`);
  store.run('UPDATE messages SET created_at=? WHERE id=?', ago(startAgo), brief.id);
  store.run("INSERT INTO outbox VALUES(?,?,?,?,'done',?)", uid(), brief.id, to.id, owner.id, ago(startAgo));
  recordHandoff(store, {
    id: brief.id, userId: owner.id, parentRunId: parent, fromId: from.id, toId: to.id,
    conversationId: to.dmId, task, purpose: 'execute', createdAt: ago(startAgo),
  });
  const run = runRow(to, brief.id, endAgo === null ? 'On it.' : result, endAgo === null ? 'running' : 'completed', startAgo, endAgo ?? 0);
  if (endAgo !== null) {
    const back = store.addMessage(from.dmId, to.id, to.name, 'agent', result);
    store.run('UPDATE messages SET created_at=? WHERE id=?', ago(endAgo), back.id);
    recordReturn(store, brief.id, back.id, ago(endAgo));
  }
  return run;
}
function decision(run: string, title: string, askedAgo: number, settledAgo: number | null) {
  store.run(
    'INSERT INTO decisions(id,run_id,user_id,state,data,resolution,created_at,settled_at) VALUES(?,?,?,?,?,?,?,?)',
    uid(), run, owner.id, settledAgo === null ? 'pending' : 'resolved',
    JSON.stringify({ kind: 'permission', title, detail: {} }), settledAgo === null ? null : JSON.stringify({ allow: true }),
    ago(askedAgo), settledAgo === null ? null : ago(settledAgo),
  );
  if (settledAgo === null) store.run("UPDATE runs SET state='waiting_permission',updated_at=? WHERE id=?", ago(askedAgo), run);
}

// The day so far, oldest first.
let r = ask(E.inbox, 'Sort this morning’s email', 400, 392, 'Sorted 31 emails into Receipts, Newsletters and Needs reply.');
r = ask(E.eng, 'Fix the broken footer links', 360, 318, 'Fixed the footer: three links pointed at the old docs site.');
hand(E.eng, r, E.rev, 'Check the footer fix', 330, 322, 'Looks right. All links resolve.');
r = ask(E.lead, 'Reply to the refund emails', 300, 240, 'Drafted replies to six refund emails.');
hand(E.lead, r, E.res, 'Find the five most common refund reasons this month', 296, 270, 'Charged twice, forgot to cancel, missing feature, slow support, moving to a team plan.');
hand(E.lead, r, E.bill, 'Refund the two double charges', 268, 250, 'Refunded both. Receipts sent.');
decision(r, 'Send six emails from Gmail', 246, 241);
r = ask(E.mkt, 'Plan the pricing page launch', 230, 120, 'Launch plan is ready: Tuesday 9am, three posts, one email.');
const pricing = r;
hand(E.mkt, r, E.ana, 'Pull last month’s sign-ups by source', 224, 205, 'Sign-ups: 1,204, half from search.');
hand(E.mkt, r, E.soc, 'Draft three posts for the launch', 200, 150, 'Three drafts are in the doc.');
hand(E.mkt, r, E.wri, 'Write the launch email', 190, 128, 'The email is ready.');
decision(r, 'Schedule the launch email', 125, 121);
r = ask(E.cos, 'What happened yesterday?', 180, 176, 'Nine pieces of work finished; two are waiting for you.');
r = ask(E.ana, 'Why did sign-ups dip on Friday?', 150, 96, 'A broken sign-up button on Safari, fixed Saturday.');
hand(E.ana, r, E.eng, 'Check the Safari sign-up button', 140, 104, 'It was a CSS bug, fixed in 1.0.3.');
r = ask(E.soc, 'Reply to comments on the launch thread', 90, 61, 'Replied to 14 comments.');
r = ask(E.wri, 'Write the 1.0.3 changelog', 80, 48, 'The changelog is ready, with nine entries.');
hand(E.wri, r, E.rev, 'Check the changelog for accuracy', 60, 52, 'Two entries fixed.');
// Now: three at work, one waiting for Sam.
r = ask(E.eng, 'Build the pricing page from the design', 45, null);
hand(E.eng, r, E.des, 'Design the pricing page hero, three tiers', 38, 21, 'Hero done, three tiers, usual type.');
hand(E.eng, r, E.rev, 'Review the pricing page change', 9, null);
r = ask(E.wri, 'Publish the changelog', 30, null);
decision(r, 'Push docs/changelog to GitHub', 26, null);
r = ask(E.res, 'Tag last month’s tickets by topic', 20, null);
store.set('organization.visited.' + owner.id, ago(3 * 60));

const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors: string[] = [];
async function shoot(page: Page, name: string) {
  const size = page.viewportSize()!;
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => (document.documentElement.dataset.theme = t), theme);
    await page.waitForTimeout(250);
    await page.screenshot({ path: `${out}/${name}-${size.width}-${theme}.png` });
  }
  await page.evaluate(() => (document.documentElement.dataset.theme = 'light'));
}

try {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    const phone = width < 600;
    const page = await browser.newPage({ viewport: { width, height } });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.context().addCookies([{ name: 'workspace', value: headers.cookie.slice('workspace='.length), url: address }]);
    await page.addInitScript(() => localStorage.setItem('active-view', 'chat'));
    await page.goto(address);
    if (phone) await page.getByRole('button', { name: 'Open navigation' }).click();
    await page.getByRole('button', { name: 'Organization' }).click();
    const map = page.locator('.org-map');
    await expect(map).toBeVisible();

    // Explained in place: the bar's counts, the waiting line's label, captions in words.
    await expect(page.locator('.org-map-state')).toContainText(phone ? /working · 1 waiting for a person · \d+ free/ : '3 working · 1 waiting for a person · 8 free');
    const captions = page.locator('.org-captions li');
    await expect(captions).toHaveCount(4);
    if (!phone) await expect(captions.first()).toContainText('Website Engineer handed work to Reviewer: Review the pricing page change');
    // The phone shows the folded Teams map; the laptop shows everyone and their waiting line.
    if (phone) await expect(page.locator('.map-card.is-folded')).toHaveCount(4);
    else {
      await expect(page.locator('.map-pill')).toContainText('waiting 26 min');
      await expect(page.locator('.map-agent title').filter({ hasText: 'Website Writer (Docs and release notes) is waiting for you: Push docs/changelog to GitHub' })).toHaveCount(1);
    }
    await shoot(page, 'map');

    if (!phone) {
      // Rest on an agent: only its own paths stay dark.
      await page.locator('.map-agent', { hasText: 'Marketing' }).first().hover();
      await page.waitForTimeout(250);
      await page.screenshot({ path: `${out}/map-hover-${width}-light.png` });

      // Choose an agent: the panel shows who they work with and their work today.
      await page.locator('.map-agent', { hasText: 'Marketing' }).first().click();
      await expect(page.locator('.org-detail')).toContainText('Works most with today');
      await expect(page.locator('.org-detail')).toContainText('Plan the pricing page launch');
      await shoot(page, 'map-agent');

      // Follow one piece of work: its path, numbered in order, and the steps in words.
      await page.locator('.org-detail button', { hasText: 'Plan the pricing page launch' }).click();
      await expect(page.locator('.org-detail')).toContainText('Following one piece of work');
      await expect(page.locator('.org-steps li')).toHaveCount(10);
      await expect(page.locator('.map-story')).toHaveCount(10);
      await shoot(page, 'map-follow');
      await page.getByRole('button', { name: '← Whole organization' }).click();

      // Teams: each team as one card, work between teams as one path.
      await page.getByRole('button', { name: 'Teams', exact: true }).click();
      await expect(page.locator('.map-card.is-folded')).toHaveCount(4);
      await shoot(page, 'map-teams');
      await page.locator('.map-card.is-folded').first().click();
      await expect(page.locator('.map-agent').first()).toBeVisible();

      // New work flies across the map as it happens, and is captioned.
      const live = store.one("SELECT id FROM runs WHERE employee_id=? AND state='running'", E.res.id).id;
      hand(E.res, live, E.ana, 'Count tickets by topic for the chart', 0, null);
      store.emit('run.changed', E.ana.dmId, {}, owner.id);
      await expect(page.locator('.map-token')).not.toHaveCount(0, { timeout: 5000 });
      await page.screenshot({ path: `${out}/map-live-${width}-light.png` });
      await expect(captions.first()).toContainText('Support Researcher handed work to Analyst');

      // Catch up: the work since the last visit replays, then sums itself up.
      await page.getByRole('button', { name: /Catch up since/ }).click();
      await expect(page.locator('.org-map-state')).toContainText('Replaying');
      await page.waitForTimeout(5000);
      await page.screenshot({ path: `${out}/map-catch-up-${width}-light.png` });
      await expect(page.locator('.org-replay-summary')).toContainText('pieces of work finished', { timeout: 10000 });
      await expect(page.locator('.org-replay-summary')).toContainText('1 still waits for a person.');
      await shoot(page, 'map-summary');

      // A hand-off in the panel follows its piece of work on the map; Escape steps back out.
      await page.getByRole('button', { name: 'Dismiss' }).click();
      await page.locator('section', { has: page.getByRole('heading', { name: 'Handoffs' }) }).locator('li').first().click();
      await expect(page.locator('.org-detail')).toContainText('Following one piece of work');
      await page.keyboard.press('Escape');
      await expect(page.locator('.org-detail')).toHaveCount(0);

      // The keyboard reaches everyone on the map: Enter chooses, Escape lets go.
      await page.getByRole('button', { name: /^Marketing \(Launches and growth\) is free/ }).focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('.org-detail')).toContainText('Works most with today');
      await page.keyboard.press('Escape');
      await expect(page.locator('.org-detail')).toHaveCount(0);

      // From a conversation: a hand-off message opens the map already following its work.
      await page.getByRole('button', { name: /^Website Designer \(Designs pages\) is free/ }).click();
      await page.getByRole('button', { name: 'Open conversation' }).click();
      await expect(page.locator('.conversation-header h1')).toHaveText('Website Designer');
      const onMap = page.locator('.message-on-map').first();
      await expect(onMap).toBeVisible();
      await page.screenshot({ path: `${out}/conversation-show-on-map-${width}-light.png` });
      await onMap.click();
      await expect(page.locator('.org-detail')).toContainText('Following one piece of work');
      await expect(page.locator('.org-detail-title')).toHaveText('Build the pricing page from the design');

      // Old work is followed in full: three days ago is off today's map but still has its story.
      const oldAsk = store.addMessage(E.inbox.dmId, owner.id, 'Sam', 'human', 'Archive last quarter’s receipts');
      store.run('UPDATE messages SET created_at=? WHERE id=?', ago(3 * 1440 + 30), oldAsk.id);
      const oldRun = runRow(E.inbox, oldAsk.id, 'Archived.', 'completed', 3 * 1440 + 30, 3 * 1440);
      hand(E.inbox, oldRun, E.cos, 'List the receipts over £500', 3 * 1440 + 20, 3 * 1440 + 10, 'Four receipts.');
      const res = await page.evaluate(async (id) => (await fetch('/api/organization/work?message=' + id, { headers: { 'x-workspace-request': '1' } })).json(), oldAsk.id);
      if (res.steps.length !== 4) throw new Error('Old work should have four steps, got ' + res.steps.length);

      // On a project page: the team's part of the map, and a way into the whole one.
      // Some builds open a project from its row, others from the row's menu.
      const projectRow = page.getByRole('button', { name: 'Website', exact: true }).first();
      await projectRow.click();
      const projectMap = page.locator('.project-map');
      if (!(await projectMap.isVisible().catch(() => false))) {
        await page.waitForTimeout(300);
        if (!(await projectMap.isVisible())) {
          await projectRow.click({ button: 'right' });
          await page.getByRole('menuitem', { name: 'Settings and instructions' }).click();
        }
      }
      await expect(projectMap).toContainText('Working together today');
      await expect(projectMap.locator('.map-agent')).toHaveCount(4);
      await projectMap.scrollIntoViewIfNeeded();
      await shoot(page, 'project-map');
      await projectMap.locator('.org-captions button').first().click();
      await expect(page.locator('.org-detail')).toContainText('Following one piece of work');
    } else {
      // What needs you comes first on a phone.
      const order = await page.evaluate(() => {
        const panel = document.querySelector('.org-panel')!.getBoundingClientRect().top;
        const stage = document.querySelector('.org-stage')!.getBoundingClientRect().top;
        return panel < stage;
      });
      if (!order) throw new Error('On a phone the panel should come before the map.');
      await page.evaluate(() => document.querySelector('.org-stage')!.scrollIntoView());
      await shoot(page, 'map-phone-stage');
    }
    await page.close();
  }
  if (errors.length) throw new Error('Page errors: ' + errors.join('; '));
  console.log('Organization map checks passed. Screens in ' + out);
} catch (e) {
  console.error(e);
  process.exitCode = 1;
} finally {
  await browser.close();
  process.exit(process.exitCode || 0);
}
