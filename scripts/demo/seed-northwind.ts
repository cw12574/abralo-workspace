import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, uid } from '../../apps/service/src/store.js';
import { createApp } from '../../apps/service/src/app.js';
import { recordHandoff, recordReturn } from '../../apps/service/src/handoffs.js';
import { nextRun } from '../../apps/service/src/routine-time.js';
import { dataDirectory } from '../../packages/host/src/index.js';

// Northwind Labs: a made-up company for the product demo video and gallery. No real
// people, customers or data. Three projects, nine agents on Claude Code, Codex and
// OpenCode, two people, a night of finished work (two routines among it), hand-offs
// between teams, and two things waiting on the owner: a Railway deploy and three email replies.
//
//   npx tsx scripts/demo/seed-northwind.ts [empty-directory]
//
// Then open it with WORKSPACE_DATA_DIR=<directory>. Times are relative to when you seed,
// so seed just before recording. It refuses any directory that already has data in it,
// and never touches the default data directory.

export const OWNER = 'Chris';
export const TEAMMATE = 'Maya';
export const TEAMMATE_PASSWORD = 'northwind-demo-only';
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Refuses anything that could be a real workspace. */
export function demoDirectory(given?: string) {
  const dir = resolve(given || mkdtempSync(join(tmpdir(), 'northwind-demo-')));
  const real = (p: string) => (existsSync(p) ? realpathSync(p).toLowerCase() : resolve(p).toLowerCase());
  const protectedDirs = [dataDirectory(), join(process.env.LOCALAPPDATA || '', 'AgentWorkspaceGoalsPreview')];
  if (protectedDirs.some((p) => p && real(p) === real(dir)))
    throw new Error(`Refusing to seed ${dir}: that is a real workspace directory.`);
  if (existsSync(dir) && readdirSync(dir).length)
    throw new Error(`Refusing to seed ${dir}: it is not empty. Give a new, empty directory.`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

type Hire = { name: string; role: string; harness: 'codex' | 'claude' | 'opencode'; instructions: string };
const TEAMS: { project: string; members: Record<string, Hire> }[] = [
  {
    project: 'Website',
    members: {
      eng: { name: 'Web Engineer', role: 'Builds the website', harness: 'codex', instructions: 'Build and ship changes to the Northwind website.' },
      des: { name: 'Designer', role: 'Pages and visuals', harness: 'claude', instructions: 'Design pages and images for Northwind.' },
      rev: { name: 'Release Manager', role: 'Reviews and ships changes', harness: 'opencode', instructions: 'Review changes and deploy them once Chris approves.' },
    },
  },
  {
    project: 'Launch',
    members: {
      mkt: { name: 'Marketing', role: 'Launches and growth', harness: 'claude', instructions: 'Plan launches and brief the team.' },
      wri: { name: 'Writer', role: 'Blog posts and docs', harness: 'claude', instructions: 'Write posts, docs and release notes.' },
      soc: { name: 'Social', role: 'Posts and replies', harness: 'opencode', instructions: 'Post and reply on social channels.' },
    },
  },
  {
    project: 'Operations',
    members: {
      inbox: { name: 'Inbox', role: 'Sorts email every morning', harness: 'codex', instructions: 'Triage the shared inbox.' },
      bill: { name: 'Billing', role: 'Invoices and refunds', harness: 'codex', instructions: 'Handle invoices and refunds.' },
      ana: { name: 'Analyst', role: 'Numbers and reports', harness: 'opencode', instructions: 'Report on sign-ups and revenue.' },
    },
  },
];

export async function seedNorthwind(dirArg?: string) {
  const dir = demoDirectory(dirArg);
  process.env.WORKSPACE_HOST = 'fixture';
  delete process.env.WORKSPACE_MAINTENANCE_JOB;
  const store = new Store(dir);
  const owner = store.createOwner(OWNER);
  store.set('workspace.onboarded', true);
  store.set('workspace.name', 'Northwind Labs');
  store.set('providers.default', 'codex');
  store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: true });

  const E: Record<string, any> = {};
  for (const team of TEAMS)
    for (const [key, h] of Object.entries(team.members))
      E[key] = store.createEmployee(owner.id, { ...h, model: '', cwd: '' });

  const { app } = await createApp(store, {});
  const headers = { cookie: 'workspace=' + store.newSession(owner.id), 'x-workspace-request': '1' };
  const projects: Record<string, string> = {};
  for (const team of TEAMS) {
    const made = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers,
      payload: {
        name: team.project,
        source: { type: 'none' },
        roles: [],
        move: Object.keys(team.members).map((k) => E[k].id),
        harness: 'codex',
      },
    });
    if (made.statusCode !== 200) throw new Error(made.body);
    projects[team.project] = made.json().project.id;
  }

  // The teammate joins through a real invitation.
  const invite = await app.inject({ method: 'POST', url: '/api/invites', headers });
  const joined = await app.inject({
    method: 'POST',
    url: '/api/invite/accept',
    headers: { 'x-workspace-request': '1' },
    payload: { token: invite.json().token, name: TEAMMATE, password: TEAMMATE_PASSWORD },
  });
  if (joined.statusCode !== 200) throw new Error(joined.body);
  const teammate = joined.json();

  // Times: the owner last looked yesterday evening; the night's work ends before now.
  const now = Date.now();
  const evening = new Date(now);
  evening.setDate(evening.getDate() - 1);
  evening.setHours(18, 40, 0, 0);
  const since = evening.getTime();
  const end = now - 25 * 60000;
  /** A point in the night, 0 = just after you left, 1 = shortly before now. */
  const night = (f: number) => new Date(since + 20 * 60000 + f * (end - since - 20 * 60000)).toISOString();
  /** Today at hh:mm, if that is inside the night; otherwise the fallback point. */
  const clock = (h: number, m: number, fallback: number) => {
    const t = new Date(now);
    t.setHours(h, m, 0, 0);
    return t.getTime() > since + 20 * 60000 && t.getTime() < end ? t.toISOString() : night(fallback);
  };
  const plus = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60000).toISOString();

  const at = (id: string, iso: string) => store.run('UPDATE messages SET created_at=? WHERE id=?', iso, id);
  const usage = (n: number) => JSON.stringify({ usage: { input_tokens: n * 1000, output_tokens: n * 120 } });
  const run = (e: any, messageId: string, reply: string, state: string, start: string, stop: string, tokens: number) => {
    const id = uid();
    const r = store.addMessage(e.dmId, e.id, e.name, 'agent', reply, null, [], id);
    at(r.id, stop);
    store.run(
      'INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key,usage) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      id, e.dmId, null, owner.id, e.id, messageId, r.id, state, start, stop, 'k', usage(tokens),
    );
    if (state === 'completed') store.run('INSERT OR IGNORE INTO inbox VALUES(?,?,1,?)', owner.id, r.id, stop);
    return id;
  };
  /** Chris asks `e`; the reply lands `minutes` later. */
  const ask = (e: any, text: string, start: string, minutes: number, reply: string, tokens = 40) => {
    const q = store.addMessage(e.dmId, owner.id, OWNER, 'human', text);
    at(q.id, start);
    return run(e, q.id, reply, 'completed', start, plus(start, minutes), tokens);
  };
  /** A routine's own request, as the scheduler writes it. */
  const routineRun = (e: any, name: string, prompt: string, start: string, minutes: number, reply: string) => {
    const q = store.addMessage(e.dmId, 'workspace', 'Workspace', 'system', `Routine: ${name}\n\n${prompt}`);
    at(q.id, start);
    return run(e, q.id, reply, 'completed', start, plus(start, minutes), 60);
  };
  /** `from` briefs `to` during run `parent`; the result comes back `minutes` later. */
  const hand = (from: any, parent: string, to: any, task: string, start: string, minutes: number, result: string) => {
    const brief = store.addMessage(to.dmId, from.id, from.name, 'agent', `@${to.name} — ${task}`);
    at(brief.id, start);
    store.run("INSERT INTO outbox VALUES(?,?,?,?,'done',?)", uid(), brief.id, to.id, owner.id, start);
    recordHandoff(store, {
      id: brief.id, userId: owner.id, parentRunId: parent, fromId: from.id, toId: to.id,
      conversationId: to.dmId, task, purpose: 'execute', createdAt: start,
    });
    const stop = plus(start, minutes);
    run(to, brief.id, result, 'completed', start, stop, 30);
    const back = store.addMessage(from.dmId, to.id, to.name, 'agent', result);
    at(back.id, stop);
    recordReturn(store, brief.id, back.id, stop);
  };
  /** A saved routine, as an agent would save it with workspace_routine. */
  const routine = (e: any, name: string, prompt: string, time: string, lastAt: string, lastResult: string) => {
    const id = uid();
    const rule = { time, days: [0, 1, 2, 3, 4, 5, 6] };
    store.run('INSERT INTO schedules VALUES(?,?,?,?,?,?,?,1)', id, owner.id, e.dmId, e.id, prompt, nextRun(rule, TIME_ZONE), null);
    store.run(
      `INSERT INTO routines VALUES(?,?,?,?,?,?,?,?)`,
      id, name, 'routine', JSON.stringify(rule), TIME_ZONE, '{}', JSON.stringify({ lastAt, lastResult }), plus(new Date(since).toISOString(), -3 * 1440),
    );
  };
  // The Routines class creates its table on first use; make sure it exists for the seed.
  store.db.exec(`CREATE TABLE IF NOT EXISTS routines(
    schedule_id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,rule TEXT NOT NULL,time_zone TEXT NOT NULL,
    config TEXT NOT NULL,state TEXT NOT NULL DEFAULT '{}',created_at TEXT NOT NULL)`);

  store.db.transaction(() => {
    // Yesterday, before Chris left: a little history so the map has a day behind it.
    const y = new Date(since - 5 * 3600000).toISOString();
    ask(E.mkt, 'Plan the 2.4 launch for Thursday', y, 70, 'Plan is ready: Thursday 9am, a launch page, a blog post, three posts and one email.');

    // The night: fourteen pieces of work finish while Chris is away.
    let r = ask(E.eng, 'Make the pricing page load faster', night(0.0), 95, 'The pricing page now loads in 0.9 s, down from 2.4 s.');
    hand(E.eng, r, E.rev, 'Review the pricing page speed change', night(0.06), 22, 'Approved. No layout shifts on phone or laptop.');
    r = ask(E.wri, 'Write the 2.4 changelog', night(0.04), 60, 'The 2.4 changelog is ready, with 11 entries.');
    hand(E.wri, r, E.rev, 'Check the changelog against the merged changes', night(0.12), 18, 'Two entries fixed. The rest match.');
    ask(E.des, 'Draft three hero images for the launch', night(0.08), 80, 'Three hero options are in the Launch folder.');
    ask(E.soc, 'Reply to comments on yesterday’s post', night(0.15), 40, 'Replied to 23 comments and flagged one for you.');
    ask(E.bill, 'Chase the three overdue invoices', night(0.18), 25, 'Sent three reminders. One customer has already paid.');
    r = ask(E.mkt, 'Plan next week’s newsletter', night(0.2), 120, 'Newsletter plan is ready: three stories and one offer.');
    hand(E.mkt, r, E.ana, 'Pull the five blog posts that brought the most sign-ups', night(0.24), 30, 'Top five posts found; the pricing guide leads with 212 sign-ups.');
    hand(E.mkt, r, E.wri, 'Draft the newsletter intro', night(0.3), 35, 'The intro is drafted, 120 words.');
    routineRun(E.ana, 'Sign-ups report', 'Report yesterday’s sign-ups by source.', clock(6, 30, 0.82), 6, '312 sign-ups yesterday, up 18%. Search brought half.');
    const triageAt = clock(7, 0, 0.88);
    r = routineRun(E.inbox, 'Triage the inbox', 'Sort the shared inbox, file invoices with Billing and draft replies for Chris to approve.', triageAt, 9, 'Sorted 46 emails and drafted three replies for you to approve. Two invoices went to Billing.');
    const triage = { run: r, request: store.one('SELECT message_id FROM runs WHERE id=?', r).message_id, end: plus(triageAt, 9) };
    hand(E.inbox, r, E.bill, 'File the two new supplier invoices', plus(clock(7, 0, 0.88), 6), 7, 'Both invoices are filed and scheduled for payment.');
    // Waiting on Chris (1 of 2): the Railway deploy, asked for on the last run of the night.
    const deployAsk = night(0.93);
    const q = store.addMessage(E.rev.dmId, owner.id, OWNER, 'human', 'Ship the faster pricing page');
    at(q.id, deployAsk);
    const deployRun = run(E.rev, q.id, 'The change is reviewed and merged. Deploying the website to Railway needs your approval.', 'completed', deployAsk, plus(deployAsk, 12), 25);
    const railway = uid();
    store.run('INSERT INTO connections VALUES(?,?,?,?,?,?)', railway, owner.id, 'railway', 'Railway', 'ready', JSON.stringify({ tools: [] }));
    store.run(
      'INSERT INTO connection_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      uid(), owner.id, E.rev.id, E.rev.dmId, q.id, deployRun, railway, uid(), 'deploy_the_website',
      JSON.stringify({ project: 'northwind-website', environment: 'production' }), 'awaiting_approval', null,
      plus(deployAsk, 11), plus(deployAsk, 11),
    );
    // Waiting on Chris (2 of 2): the morning routine drafted replies; sending them needs approval.
    const gmail = uid();
    store.run('INSERT INTO connections VALUES(?,?,?,?,?,?)', gmail, owner.id, 'gmail', 'Gmail', 'ready', JSON.stringify({ tools: [] }));
    store.run(
      'INSERT INTO connection_actions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      uid(), owner.id, E.inbox.id, E.inbox.dmId, triage.request, triage.run, gmail, uid(), 'send_replies',
      JSON.stringify({ to: ['three customers'], drafts: 3 }), 'awaiting_approval', null, triage.end, triage.end,
    );

    routine(E.inbox, 'Triage the inbox', 'Sort the shared inbox, file invoices with Billing and draft replies for Chris to approve.', '07:00', plus(triageAt, 9), 'Sorted 46 emails and drafted three replies.');
    routine(E.ana, 'Sign-ups report', 'Report yesterday’s sign-ups by source.', '06:30', plus(clock(6, 30, 0.82), 6), '312 sign-ups yesterday, up 18%.');
    store.set('organization.visited.' + owner.id, new Date(since).toISOString());
    // Messages were written out of order (a reply before the hand-offs it waited on);
    // number them by time so every conversation reads in order.
    store.run('UPDATE messages SET seq=seq+1000000');
    store.run(`UPDATE messages SET seq=(SELECT n FROM (SELECT id,ROW_NUMBER() OVER (ORDER BY created_at,seq) n FROM messages) x WHERE x.id=messages.id)`);
  })();
  // Closing the app also closes the store, flushed to disk.
  await app.close();

  return { dir, owner, teammate, E, projects, since: new Date(since).toISOString() };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const seeded = await seedNorthwind(process.argv[2]);
  console.log(JSON.stringify({ dir: seeded.dir, owner: OWNER, teammate: TEAMMATE, employees: Object.keys(seeded.E).length, projects: Object.keys(seeded.projects) }));
  console.log(`Open it with: WORKSPACE_DATA_DIR="${seeded.dir}" pnpm dev   (bootstrap link printed on start)`);
  process.exit(0);
}
