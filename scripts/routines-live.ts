// Real harness check: an agent sets up a routine and watches from plain chat, then a quiet
// check runs. Usage: tsx scripts/routines-live.ts claude [model]. Uses the signed-in subscription.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-routines-live-')));
const user = s.createOwner('Tester');
s.set('workspace.onboarded', true);
s.set('notifications.' + user.id, { enabled: false });
const { app, supervisor } = await createApp(s);
supervisor.origin = await app.listen({ host: '127.0.0.1', port: 0 });
const e = s.createEmployee(user.id, { name: 'Live', harness: process.argv[2] || 'claude', model: process.argv[3] || '', role: '', cwd: '', instructions: '', permissionMode: 'auto' });
const idle = async () => {
  const end = Date.now() + 240000;
  do {
    await new Promise((r) => setTimeout(r, 1000));
    if (Date.now() > end) throw new Error('timed out');
  } while (supervisor.active.size || s.one("SELECT 1 FROM outbox WHERE status IN ('pending','new','claimed')"));
};
const say = async (text: string) => {
  s.accept(user, e.dmId, { key: uid(), recipients: [e.id], attachments: [], text });
  void supervisor.dispatch();
  await idle();
};
const list = async () =>
  (await app.inject({ url: '/api/routines', headers: { cookie: 'workspace=' + s.newSession(user.id), 'x-workspace-request': '1' } })).json();
await say('Set up three things without asking me questions. 1: every weekday at 8am, tell me one fun fact (call it Fun fact). 2: watch https://example.com hourly and tell me if the words "Example Domain" ever disappear (call it Example). 3: quietly check once a day with an agent watch what the heading of https://example.com is, and only tell me if it is not "Example Domain" (call it Heading).');
const made = await list();
console.log(JSON.stringify(made.map((r: any) => ({ name: r.name, kind: r.kind, timing: r.timing, check: r.check })), null, 1));
const before = s.messages(e.dmId).length;
for (const r of made.filter((x: any) => x.kind !== 'routine'))
  s.run("UPDATE schedules SET next_at='2020-01-01T00:00:00.000Z' WHERE id=?", r.id);
const { Routines } = await import('../apps/service/src/routines.js');
await new Routines(s, supervisor).tick();
await new Promise((r) => setTimeout(r, 8000));
await idle();
console.log(JSON.stringify({ results: (await list()).map((r: any) => [r.name, r.lastResult, r.failing]), quiet: s.messages(e.dmId).length === before, runs: s.all('SELECT state,error FROM runs'), replies: s.messages(e.dmId).filter((m) => m.kind === 'agent').map((m) => m.text.slice(-500)) }, null, 1));
await app.close();
process.exit(0);
