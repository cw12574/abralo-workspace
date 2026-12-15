import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { recordHandoff, recordReturn } from '../apps/service/src/handoffs.js';

// The "waiting 2 h" labels on the organization map never sit on a person, their name,
// their count or an agent's name: at 1270x760 (the Product Hunt gallery size, where they
// used to cover "Chris · you"), at common laptop and desktop sizes, and on a phone, in
// both the Everyone and Teams views. Following one piece of work, its step numbers keep
// clear of each other too, even between neighbors in a team. Measures what the browser actually drew.
process.env.WORKSPACE_HOST = 'fixture';
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const out = process.env.ORGANIZATION_EVIDENCE || 'evidence/organization-map-labels';
mkdirSync(out, { recursive: true });

const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-map-labels-')));
const owner = store.createOwner('Sam');
store.set('workspace.onboarded', true);
store.set('workspace.name', 'Acorn Studio');
const hire = (name: string, role: string) =>
  store.createEmployee(owner.id, { name, role, harness: 'codex', model: '', cwd: '', instructions: '' });
const E = {
  eng: hire('Web Engineer', 'Builds the website'),
  des: hire('Designer', 'Pages and visuals'),
  rel: hire('Release Manager', 'Reviews and ships changes'),
  mkt: hire('Marketing', 'Launches and growth'),
  wri: hire('Writer', 'Blog posts and docs'),
  soc: hire('Social', 'Posts and replies'),
  inbox: hire('Inbox', 'Sorts email'),
  bill: hire('Billing', 'Invoices and refunds'),
  ana: hire('Analyst', 'Numbers and reports'),
};
const { app } = await createApp(store, { staticRoot: process.env.ORGANIZATION_STATIC_ROOT });
const headers = { cookie: 'workspace=' + store.newSession(owner.id), 'x-workspace-request': '1' };
for (const [name, team] of [
  ['Website', [E.eng, E.des, E.rel]],
  ['Launch', [E.mkt, E.wri, E.soc]],
  ['Operations', [E.inbox, E.bill, E.ana]],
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
/** `e` asked Sam to approve something `minutes` ago and is still waiting. */
function waiting(e: any, title: string, minutes: number) {
  const q = store.addMessage(e.dmId, owner.id, 'Sam', 'human', 'Go ahead when ready');
  store.run('UPDATE messages SET created_at=? WHERE id=?', ago(minutes + 5), q.id);
  const id = uid();
  const r = store.addMessage(e.dmId, e.id, e.name, 'agent', 'Ready when you are.', null, [], id);
  store.run(
    'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id, e.dmId, null, owner.id, e.id, q.id, r.id, 'waiting_permission', ago(minutes + 5), ago(minutes), 'k',
  );
  store.run(
    'INSERT INTO decisions(id,run_id,user_id,state,data,resolution,created_at,settled_at) VALUES(?,?,?,?,?,?,?,?)',
    uid(), id, owner.id, 'pending', JSON.stringify({ kind: 'permission', title, detail: {} }), null, ago(minutes), null,
  );
}
// Three agents in two teams on the left wait for the one person in the middle.
waiting(E.rel, 'Deploy the website', 62);
waiting(E.inbox, 'Send three replies', 130);
waiting(E.bill, 'Refund the double charge', 9);

// Finished work to follow: Marketing briefs Web Engineer, who briefs Designer, the next row
// down, and both send their results back. Steps 4 and 5 share that short line.
function run(e: any, messageId: string, reply: string, from: number, to: number) {
  const id = uid();
  const r = store.addMessage(e.dmId, e.id, e.name, 'agent', reply, null, [], id);
  store.run('UPDATE messages SET created_at=? WHERE id=?', ago(to), r.id);
  store.run(
    'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id, e.dmId, null, owner.id, e.id, messageId, r.id, 'completed', ago(from), ago(to), 'k',
  );
  return id;
}
function hand(from: any, parent: string, to: any, task: string, start: number, end: number) {
  const brief = store.addMessage(to.dmId, from.id, from.name, 'agent', `@${to.name} — ${task}`);
  store.run('UPDATE messages SET created_at=? WHERE id=?', ago(start), brief.id);
  recordHandoff(store, {
    id: brief.id, userId: owner.id, parentRunId: parent, fromId: from.id, toId: to.id,
    conversationId: to.dmId, task, purpose: 'execute', createdAt: ago(start),
  });
  const id = run(to, brief.id, 'Done.', start, end);
  const back = store.addMessage(from.dmId, to.id, to.name, 'agent', 'Done.');
  store.run('UPDATE messages SET created_at=? WHERE id=?', ago(end), back.id);
  recordReturn(store, brief.id, back.id, ago(end));
  return id;
}
const asked = store.addMessage(E.mkt.dmId, owner.id, 'Sam', 'human', 'We need a launch page');
store.run('UPDATE messages SET created_at=? WHERE id=?', ago(50), asked.id);
const launch = run(E.mkt, asked.id, 'Web Engineer is on it.', 50, 46);
const built = hand(E.mkt, launch, E.eng, 'Build the launch page', 48, 30);
hand(E.eng, built, E.des, 'Design the hero image', 44, 36);

const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors: string[] = [];
const followed: string[] = [];

/** Every pair of a label and something it must not cover, that overlaps on screen. */
async function collisions(page: Page): Promise<{ found: string[]; pills: number; steps: number }> {
  // Passed as text: tsx would otherwise add helpers the page does not have.
  return page.evaluate(`(() => {
    const pills = [...document.querySelectorAll('.org-map .map-pill rect')];
    const others = [...document.querySelectorAll(
      '.org-map .map-person circle, .org-map .map-person-name, .org-map .map-badge rect, ' +
      '.org-map .map-agent-name, .org-map .map-card-name, .org-map .map-card-count, .org-map .map-people-label, .org-map .map-card')];
    const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const label = (el) => (el.textContent || el.closest('g').textContent || el.tagName).trim().slice(0, 40);
    const found = [];
    pills.forEach((p, i) => {
      const a = p.getBoundingClientRect();
      for (const o of others) if (hit(a, o.getBoundingClientRect())) found.push('"' + label(p) + '" covers "' + label(o) + '"');
      for (const q of pills.slice(i + 1)) if (hit(a, q.getBoundingClientRect())) found.push('"' + label(p) + '" covers "' + label(q) + '"');
    });
    // Numbers are circles: measured by their centers. They may cross a card's edge, as their
    // lines do, but in the Teams view a card is all words and faces.
    const steps = [...document.querySelectorAll('.org-map .map-step circle, .org-map .map-story circle')];
    const folded = document.querySelector('.org-map .map-card.is-folded');
    const words = others.filter((o) => folded || !o.matches('.map-card'))
      .concat(pills, [...document.querySelectorAll('.org-map .map-agent svg')]);
    steps.forEach((s, i) => {
      const a = s.getBoundingClientRect();
      for (const o of words) if (hit(a, o.getBoundingClientRect())) found.push('step ' + label(s) + ' covers "' + label(o) + '"');
      steps.slice(i + 1).forEach((q) => {
        const b = q.getBoundingClientRect();
        const far = Math.hypot(a.x + a.width / 2 - b.x - b.width / 2, a.y + a.height / 2 - b.y - b.height / 2);
        if (far < (a.width + b.width) / 2) found.push('step ' + label(s) + ' covers step ' + label(q));
      });
    });
    return { found, pills: pills.length, steps: steps.length };
  })()`);
}

try {
  for (const [width, height] of [
    [1270, 760],
    [1280, 800],
    [1366, 768],
    [1440, 900],
    [1920, 1080],
    [390, 844],
  ]) {
    const phone = width < 600;
    const page = await browser.newPage({ viewport: { width, height } });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.context().addCookies([{ name: 'workspace', value: headers.cookie.slice('workspace='.length), url: address }]);
    await page.addInitScript(() => localStorage.setItem('active-view', 'organization'));
    await page.goto(address);
    await expect(page.locator('.org-map')).toBeVisible();
    for (const view of phone ? ['Teams'] : ['Everyone', 'Teams']) {
      if (!phone) await page.getByRole('button', { name: view, exact: true }).click();
      await page.waitForTimeout(400);
      const { found, pills } = await collisions(page);
      // Everyone: one label per waiting agent. Teams: Inbox and Billing share the
      // Operations card, so their line has one label ("2 waiting · 2 h").
      const expected = view === 'Everyone' ? 3 : 2;
      if (pills !== expected) throw new Error(`${width}x${height} ${view}: expected ${expected} waiting labels, saw ${pills}`);
      // Where there is room the label says what the line means; where it is crowded, just the time.
      if (view === 'Teams') await expect(page.locator('.org-map .map-pill', { hasText: /^2 waiting( · 2 h)?$/ })).toHaveCount(1);
      if (found.length) throw new Error(`${width}x${height} ${view}: ${found.join('; ')}`);
      if (width === 1270 || phone) {
        await page.locator('.org-map').scrollIntoViewIfNeeded();
        await page.screenshot({ path: `${out}/map-labels-${width}-${view.toLowerCase()}.png` });
      }
    }
    // The same for the numbers along one piece of work.
    const handoffs = page.locator('section', { has: page.getByRole('heading', { name: 'Handoffs' }) });
    for (const view of phone ? ['Teams'] : ['Everyone', 'Teams']) {
      // Choosing Teams steps back out of the work, so the view comes first.
      if (!phone) await page.getByRole('button', { name: view, exact: true }).click();
      await handoffs.locator('li', { hasText: 'Build the launch page' }).first().click();
      await expect(page.locator('.org-detail')).toContainText('Following one piece of work');
      await page.waitForTimeout(400);
      const { found, steps } = await collisions(page);
      // Folded, the two steps inside the Website team have no line to sit on.
      const expected = view === 'Everyone' ? 6 : 4;
      if (steps !== expected) throw new Error(`${width}x${height} ${view}: expected ${expected} step numbers, saw ${steps}`);
      if (found.length) followed.push(`${width}x${height} ${view}: ${found.join('; ')}`);
      await page.locator('.org-map').scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${out}/map-steps-${width}-${view.toLowerCase()}.png` });
    }
    await page.close();
  }
  if (followed.length) throw new Error('Following one piece of work:\n' + followed.join('\n'));
  if (errors.length) throw new Error('Page errors: ' + errors.join('; '));
  console.log(JSON.stringify({ status: 'passed', evidence: out }));
} finally {
  await browser.close();
  await app.close();
}
process.exit(0);
