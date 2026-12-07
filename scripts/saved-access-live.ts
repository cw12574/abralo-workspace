// Real harness check: approval is held past the 60-second tool timeout.
// Usage: tsx scripts/saved-access-live.ts claude:bypass [model]. Uses the signed-in subscription.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-live-')));
const user = s.createOwner('Tester');
s.set('workspace.onboarded', true);
s.set('notifications.' + user.id, { enabled: false });
const { app, supervisor } = await createApp(s);
supervisor.origin = await app.listen({ host: '127.0.0.1', port: 0 });
const until = async (f: () => any, ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { const v = f(); if (v) return v; await new Promise((r) => setTimeout(r, 500)); } throw new Error('timed out waiting'); };
for (const [harness, permissionMode] of (process.argv[2] ? [process.argv[2].split(':')] : [['claude', 'bypass'], ['codex', 'auto']]) as any) {
  const e = s.createEmployee(user.id, { name: 'Live ' + harness, harness, model: process.argv[3] || '', role: '', cwd: '', instructions: '', permissionMode });
  s.accept(user, e.dmId, { key: uid(), recipients: [e.id], attachments: [], text: 'Request access to the GitHub repository octocat/Hello-World with workspace_request_project_access. Once you have it, create a file named abralo-check.txt containing OK in that folder and reply with exactly DONE. Do not clone it yourself or use any other tool to obtain it.' });
  const t0 = Date.now();
  void supervisor.dispatch();
  const card = await until(() => s.one("SELECT d.* FROM decisions d JOIN runs r ON r.id=d.run_id WHERE r.employee_id=? AND d.state='pending'", e.id), 180000).catch((error) => {
    console.log(JSON.stringify({ runs: s.all('SELECT state,error FROM runs'), outbox: s.all('SELECT status FROM outbox'), text: s.all('SELECT kind,text FROM messages'), act: s.all('SELECT data FROM activities').map((a) => { const d = JSON.parse(a.data); return [d.title, d.state, String(d.detail || '').slice(-400)]; }) }, null, 1));
    throw error;
  });
  await new Promise((r) => setTimeout(r, 75000));
  const runsAtApproval = s.all('SELECT state FROM runs WHERE employee_id=?', e.id).map((r) => r.state);
  await supervisor.resolve(user.id, card.id, 1, { allow: true });
  await until(() => !s.one("SELECT 1 FROM outbox WHERE status IN ('pending','new','claimed') AND employee_id=?", e.id) && !supervisor.active.size, 240000);
  const grant = supervisor.access!.list(e.id)[0];
  const { existsSync } = await import('node:fs');
  const calls = s.all("SELECT data FROM activities WHERE run_id IN (SELECT id FROM runs WHERE employee_id=?)", e.id).map((a) => JSON.parse(a.data));
  console.log(JSON.stringify({ harness, permissionMode, seconds: Math.round((Date.now() - t0) / 1000), cards: s.one('SELECT COUNT(*) n FROM decisions d JOIN runs r ON r.id=d.run_id WHERE r.employee_id=?', e.id).n, runsAtApproval,
    runs: s.all('SELECT state,error FROM runs WHERE employee_id=? ORDER BY created_at', e.id), grant: grant?.label, wrote: !!grant && existsSync(join(grant.path, 'abralo-check.txt')),
    accessCalls: calls.filter((a) => /request_project_access/.test(a.title + (a.detail || '').slice(0, 200)) && !/ToolSearch/.test(a.title)).map((a) => [a.state, (Date.parse(a.updatedAt) - Date.parse(a.time)) / 1000]),
    timedOut: calls.some((a) => /operation timed out/i.test(a.detail || '')),
    replies: s.all("SELECT text FROM messages WHERE author_id=? AND kind='agent' ORDER BY seq", e.id).map((m) => m.text.slice(-200)) }, null, 1));
}
await app.close(); process.exit(0);
