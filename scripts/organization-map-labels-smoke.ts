import { chromium, expect, type Page } from '@playwright/test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// The "waiting 2 h" labels on the organization map never sit on a person, their name,
// their count or an agent's name: at 1270x760 (the Product Hunt gallery size, where they
// used to cover "Chris · you"), at common laptop and desktop sizes, and on a phone, in
// both the Everyone and Teams views. Measures what the browser actually drew.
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

const address = await app.listen({ host: '127.0.0.1', port: 0 });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const errors: string[] = [];

/** Every pair of a label and something it must not cover, that overlaps on screen. */
async function collisions(page: Page): Promise<{ found: string[]; pills: number }> {
  // Passed as text: tsx would otherwise add helpers the page does not have.
  return page.evaluate(`(() => {
    const pills = [...document.querySelectorAll('.org-map .map-pill rect')];
    const others = [...document.querySelectorAll(
      '.org-map .map-person circle, .org-map .map-person-name, .org-map .map-badge rect, ' +
      '.org-map .map-agent-name, .org-map .map-card-name, .org-map .map-card-count, .org-map .map-people-label, .org-map .map-card')];
    const hit = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    const label = (el) => ((el.closest('g') || el).textContent || el.tagName).trim().slice(0, 40);
    const found = [];
    pills.forEach((p, i) => {
      const a = p.getBoundingClientRect();
      for (const o of others) if (hit(a, o.getBoundingClientRect())) found.push('"' + label(p) + '" covers "' + label(o) + '"');
      for (const q of pills.slice(i + 1)) if (hit(a, q.getBoundingClientRect())) found.push('"' + label(p) + '" covers "' + label(q) + '"');
    });
    return { found, pills: pills.length };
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
    await page.close();
  }
  if (errors.length) throw new Error('Page errors: ' + errors.join('; '));
  console.log(JSON.stringify({ status: 'passed', evidence: out }));
} finally {
  await browser.close();
  await app.close();
}
process.exit(0);
