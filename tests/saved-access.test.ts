import { afterEach, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Store, hash, now, uid } from '../apps/service/src/store.js';
import { Supervisor } from '../apps/service/src/supervisor.js';
import { WorkspaceAccess, parseRepo } from '../apps/service/src/workspace-access.js';
import { createApp } from '../apps/service/src/app.js';

vi.setConfig({ testTimeout: 60000 });
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function fixture(permissionMode = 'bypass') {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-access-')));
  const user = s.createOwner('Chris');
  s.set('notifications.' + user.id, { enabled: false });
  const agent = s.createEmployee(user.id, { name: 'Claude', harness: 'codex', model: '', role: '', cwd: '', instructions: '', permissionMode });
  const { app, supervisor, broker } = await createApp(s);
  // Any stand-in Git: records calls and makes a repository folder on clone.
  const git: string[][] = [];
  let fail = '';
  const access = (supervisor.access = new WorkspaceAccess(s, async (args) => {
    git.push(args);
    if (fail && args.includes(fail)) throw Object.assign(new Error('x'), { stderr: 'fatal: network down' });
    if (args.includes('clone')) mkdirSync(join(args.at(-1)!, '.git'), { recursive: true });
  }));
  supervisor.approvalActions.set('workspace_access', async (data, d, r) =>
    data.detail.type === 'directory'
      ? access.grantFolder(agent.id, d.user_id, data.detail.target || r.path)
      : access.grantRepo(agent.id, d.user_id, data.detail.target || r.repo));
  supervisor.maintenance = true; // inspect the queue without starting a provider
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(async () => { await app.close(); s.close(); });
  const waitMs = { value: 40 };
  const wait = supervisor.awaitApproval.bind(supervisor);
  supervisor.awaitApproval = (id, runId) => wait(id, runId, waitMs.value);
  const start = async () => {
    const m = s.addMessage(agent.dmId, user.id, user.name, 'human', 'Work on it');
    const id = uid(), token = uid();
    const r = s.addMessage(agent.dmId, agent.id, agent.name, 'agent', '', null, [], id);
    s.run('INSERT INTO runs(id,conversation_id,thread_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id, agent.dmId, null, user.id, agent.id, m.id, r.id, 'running', now(), now(), 'k');
    s.set('run.config.' + id, { harness: 'codex', permissionMode });
    supervisor.active.set(id, new AbortController());
    supervisor.tokens.set(hash(token), id);
    const client = new Client({ name: 'test', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(origin + '/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + token } } }));
    cleanups.push(() => client.close());
    const call = async (name: string, args: any) => {
      const out: any = await client.callTool({ name, arguments: args });
      const t = out.content[0].text;
      try { return JSON.parse(t); } catch { return { error: t }; }
    };
    const end = () => { supervisor.active.delete(id); s.run("UPDATE runs SET state='completed' WHERE id=?", id); };
    return { id, call, end, repo: (suggestedRepo: string) => call('workspace_request_project_access', { type: 'github_repo', reason: 'Work', suggestedRepo }) };
  };
  const cards = () => s.all("SELECT * FROM decisions WHERE state='pending'");
  const approve = (d: any, extra = {}) => supervisor.resolve(user.id, d.id, d.version, { allow: true, ...extra });
  const queued = () => s.all("SELECT * FROM outbox WHERE status='pending'");
  return { s, user, agent, app, supervisor, broker, access, git, start, cards, approve, queued, waitMs, setFail: (v: string) => (fail = v) };
}

it('reads every form of a repository name as the same repository', () => {
  const forms = ['octo/notes-app', 'https://github.com/octo/notes-app', 'https://github.com/Octo/Notes-App.git', 'git@github.com:octo/notes-app.git', 'github.com/octo/notes-app/', 'ssh://git@github.com/octo/notes-app'];
  expect(new Set(forms.map((f) => parseRepo(f)!.key)).size).toBe(1);
  for (const bad of ['notes-app', 'https://evil.com/octo/notes-app', 'cw/..', '--upload-pack=x/y', 'octo/notes app', 'https://github.com/cw/p/tree/main', ''])
    expect(parseRepo(bad)).toBeNull();
});

it('asks once, approves late, and continues the task exactly once', async () => {
  const f = await fixture();
  const run = await f.start();
  expect((await run.repo('octo/notes-app')).status).toContain('Waiting for approval');
  expect((await run.repo('https://github.com/octo/notes-app.git')).status).toContain('Waiting');
  expect(f.cards()).toHaveLength(1);
  // A later turn joins the same card and replaces the earlier turn as the one to continue.
  run.end();
  const again = await f.start();
  await again.repo('git@github.com:octo/notes-app.git');
  expect(f.cards()).toHaveLength(1);
  again.end();
  await f.approve(f.cards()[0]);
  expect(f.queued()).toHaveLength(1);
  expect(f.access.list(f.agent.id)).toMatchObject([{ label: 'octo/notes-app', available: true }]);
  expect(f.git.filter((a) => a.includes('clone'))).toHaveLength(1);
  const followup = f.s.one('SELECT * FROM messages WHERE id=?', f.queued()[0].message_id);
  expect(followup.text).toContain('Continue the original task');
  expect(f.s.setting('message.internal.' + followup.id)).toBe(true);
  // The continued turn already has it.
  const next = await f.start();
  expect((await next.repo('octo/notes-app')).path).toBeTruthy();
  expect(f.cards()).toHaveLength(0);
});

it('hands a quick approval straight to the running task', async () => {
  const f = await fixture();
  f.waitMs.value = 15000;
  const run = await f.start();
  const asking = run.repo('octo/notes-app');
  await expect.poll(() => f.cards().length).toBe(1);
  await f.approve(f.cards()[0]);
  expect(await asking).toMatchObject({ status: expect.stringContaining('ready to use now'), label: 'octo/notes-app' });
  expect(f.queued()).toHaveLength(0);
});

it('drops the wake-up when the running task finds the approval itself', async () => {
  const f = await fixture();
  const run = await f.start();
  await run.repo('octo/notes-app');
  await f.approve(f.cards()[0]);
  expect(f.queued()).toHaveLength(1);
  expect((await run.repo('octo/notes-app')).path).toBeTruthy();
  expect(f.queued()).toHaveLength(0);
});

it('gives a sandboxed agent the folder on its automatic next turn', async () => {
  const f = await fixture('auto');
  f.waitMs.value = 15000;
  const run = await f.start();
  const asking = run.repo('octo/notes-app');
  await expect.poll(() => f.cards().length).toBe(1);
  await f.approve(f.cards()[0]);
  expect((await asking).status).toContain('next turn');
  expect(f.queued()).toHaveLength(1);
});

it('survives a restart', async () => {
  const f = await fixture();
  const run = await f.start();
  await run.repo('octo/notes-app');
  f.supervisor.active.clear();
  const restarted = new Supervisor(f.s);
  restarted.maintenance = true;
  restarted.access = f.access;
  restarted.approvalActions = f.supervisor.approvalActions;
  restarted.resumeTask = f.supervisor.resumeTask;
  await restarted.resolve(f.user.id, f.cards()[0].id, 1, { allow: true });
  expect(f.queued()).toHaveLength(1);
  expect(f.access.list(f.agent.id)).toHaveLength(1);
});

it('checks a repository before asking, and keeps a failed copy ready to try again', async () => {
  const f = await fixture();
  const run = await f.start();
  f.setFail('ls-remote');
  expect((await run.repo('cw/missing')).error).toContain('cannot open cw/missing');
  expect((await run.repo('not a repo')).error).toContain('owner/name');
  expect(f.cards()).toHaveLength(0);
  f.setFail('');
  await run.repo('octo/notes-app');
  run.end();
  f.setFail('clone');
  await expect(f.approve(f.cards()[0])).rejects.toThrow('network down');
  expect(f.s.setting('decision.failure.' + f.cards()[0].id)).toContain('network down');
  expect(f.queued()).toHaveLength(0);
  f.setFail('');
  await f.approve(f.cards()[0]);
  expect(f.queued()).toHaveLength(1);
});

it('does not re-ask after a no, and cancels when the human stops the run', async () => {
  const f = await fixture();
  const run = await f.start();
  await run.repo('octo/notes-app');
  await f.supervisor.resolve(f.user.id, f.cards()[0].id, 1, { allow: false });
  expect((await run.repo('octo/notes-app')).status).toContain('declined');
  expect(f.cards()).toHaveLength(0);
  expect(f.queued()).toHaveLength(0);
  await run.repo('cw/other');
  f.supervisor.cancel(f.user.id, run.id, 'user');
  expect(f.cards()).toHaveLength(0);
});

it('adds folders alongside each other, and removes them on request', async () => {
  const f = await fixture();
  const run = await f.start();
  const folder = mkdtempSync(join(tmpdir(), 'abralo-folder-'));
  const ask = () => run.call('workspace_request_project_access', { type: 'directory', reason: 'x', suggestedPath: folder });
  await ask();
  await f.approve(f.cards()[0], { path: tmpdir() }); // cannot be swapped for another path
  await run.repo('octo/notes-app');
  await f.approve(f.cards()[0]);
  const grants = f.access.list(f.agent.id);
  expect(grants.map((g) => g.type)).toEqual(['directory', 'github_repo']);
  expect(existsSync(grants[0].path)).toBe(true);
  expect(grants[0].path.toLowerCase()).toContain('abralo-folder-');
  expect(f.s.employee(f.agent.id)!.cwd).toBe('');
  const headers = { cookie: 'workspace=' + f.s.newSession(f.user.id), 'x-workspace-request': '1' };
  const other = { cookie: 'workspace=' + f.s.newSession(f.s.createOwner('Ada').id), 'x-workspace-request': '1' };
  const url = `/api/employees/${f.agent.id}/access/${grants[0].id}`;
  expect((await f.app.inject({ method: 'DELETE', url, headers: other })).statusCode).toBe(403);
  expect((await f.app.inject({ method: 'DELETE', url, headers })).statusCode).toBe(200);
  await ask();
  expect(f.cards()).toHaveLength(1);
  await expect(f.supervisor.resolve(f.s.createOwner('Eve').id, f.cards()[0].id, 1, { allow: true })).rejects.toThrow('another human');
});

it('submits one exact form, withdraws when the page moves on, and remembers local sites only', async () => {
  const f = await fixture();
  const posts: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (req.method === 'POST') posts.push(body);
      res.setHeader('content-type', 'text/html');
      res.end('<title>T</title><form method="post" action="/go"><input name="action" id="a"><input name="pw" type="password" id="p"><button>Save key</button></form>');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as any).port}/`;
  const run = await f.start();
  const go = (args: any) => run.call('workspace_browser', args);
  await go({ action: 'navigate', url: url + '#secret-fragment' });
  await go({ action: 'fill', selector: '#p', value: 'hunter2' });
  const click = () => go({ action: 'click', selector: 'button' });
  expect((await click()).status).toContain('Waiting');
  await click();
  expect(f.cards()).toHaveLength(1);
  expect(f.cards()[0].data).not.toContain('hunter2');
  expect(f.cards()[0].data).not.toContain('secret-fragment');
  expect(JSON.parse(f.cards()[0].data).detail).toMatchObject({ control: 'Save key', fields: ['action', 'pw'], local: true });
  // Looking is fine; changing the form withdraws the request.
  await go({ action: 'snapshot' });
  expect(f.cards()).toHaveLength(1);
  const stale = f.cards()[0];
  await go({ action: 'fill', selector: '#p', value: 'changed' });
  expect(f.cards()).toHaveLength(0);
  await expect(f.approve(stale)).rejects.toThrow();
  expect(posts).toEqual([]);
  // Approved after the turn ended: submitted once, and the next turn picks the page up.
  await click();
  run.end();
  await f.approve(f.cards()[0], { remember: true });
  await expect.poll(() => posts.length).toBe(1);
  expect(f.queued()).toHaveLength(1);
  const next = await f.start();
  expect(JSON.stringify(await next.call('workspace_browser', { action: 'snapshot' }))).toContain('/go');
  // The local site was allowed for this task.
  await next.call('workspace_browser', { action: 'click', selector: 'button' });
  await expect.poll(() => posts.length).toBe(2);
  expect(f.cards()).toHaveLength(0);
  next.end();
});

it('expires browser requests whose page died with the process', async () => {
  const f = await fixture();
  const run = await f.start();
  f.supervisor.ask(run.id, { kind: 'permission', actionType: 'browser_form', title: 'x', detail: {} }, 'browser:x');
  new Supervisor(f.s);
  expect(f.cards()).toHaveLength(0);
});

it.runIf(process.platform === 'win32')('starts desktop control on the continued turn after a late yes', async () => {
  const f = await fixture();
  const run = await f.start();
  const ask = (r: any) => r.call('workspace_desktop', { action: 'request', reason: 'x' });
  expect((await ask(run)).status).toContain('Waiting');
  await ask(run);
  expect(f.cards()).toHaveLength(1);
  run.end();
  await f.approve(f.cards()[0]);
  const next = await f.start();
  expect(await ask(next)).toMatchObject({ active: true });
  await next.call('workspace_desktop', { action: 'release' });
  expect((await ask(next)).status).toContain('Waiting');
});
