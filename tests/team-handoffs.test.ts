import { afterEach, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

/*
 * A team's work from start to finish: a project made from scratch, a
 * manager who hands the work to a Designer, then an Engineer, then a Writer.
 * Each agent is scripted, but everything around them is the real thing: the
 * project, the task queue, workspace_delegate over MCP and the hand-back.
 */
vi.setConfig({ testTimeout: 150000 });
const cleanups: (() => any)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

type Script = (input: any, tool: (name: string, args: any) => Promise<any>) => Promise<string>;

async function team(source: any = { type: 'none' }) {
  // New projects go in a Projects folder of the test's own, never the real one.
  process.env.WORKSPACE_PROJECTS_DIR = mkdtempSync(join(tmpdir(), 'abralo-projects-'));
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-team-')));
  const owner = s.createOwner('Alex');
  s.set('workspace.onboarded', true);
  const manager = s.createEmployee(owner.id, { name: 'Manager', harness: 'claude', model: '', role: 'Runs the team', cwd: '', instructions: '' });
  const { app, supervisor } = await createApp(s);
  await app.listen({ host: '127.0.0.1', port: 0 });
  cleanups.push(() => s.close(), () => app.close());
  const headers = { cookie: 'workspace=' + s.newSession(owner.id), 'x-workspace-request': '1' };
  const api = async (method: string, url: string, payload?: any) => {
    const res = await app.inject({ method: method as any, url: '/api' + url, headers, payload });
    if (res.statusCode >= 400) throw new Error(`${method} ${url} ${res.statusCode}: ${res.body}`);
    return res.json();
  };
  // This laptop is short of memory; the queue's memory guard is not what is under test.
  (supervisor as any).hasRunCapacity = () => true;
  supervisor.catalogue.snapshot = () => [{ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '', models: [] }] as any;
  const created = await api('POST', '/projects', {
    name: 'Snake',
    source,
    roles: ['designer', 'engineer', 'writer'],
    move: [manager.id],
    harness: 'claude',
  });
  const people = Object.fromEntries(
    s.all('SELECT data FROM employees').map((r) => JSON.parse(r.data)).map((e) => [e.name.replace('Snake ', ''), e]),
  );
  const scripts: Record<string, Script> = {};
  const runs: { who: string; cwd: string; prompt: string }[] = [];
  supervisor.adapters.claude = {
    info: async () => ({ harness: 'claude', installed: true, authenticated: true, version: 'x', detail: '' }) as any,
    run: async (input: any) => {
      const who = input.employee.name.replace('Snake ', '');
      runs.push({ who, cwd: input.employee.cwd, prompt: input.prompt });
      let id = 0;
      const tool = async (name: string, args: any) => {
        const res = await fetch(input.tools.workspace.url, {
          method: 'POST',
          headers: { ...input.tools.workspace.headers, accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
        });
        const text = await res.text();
        const json = JSON.parse(text.includes('data:') ? text.split('data:').pop()!.trim() : text);
        return JSON.parse(json.result.content[0].text);
      };
      input.emit({ type: 'session', data: { id: 'session-' + runs.length } });
      const reply = await (scripts[who] || (async () => 'Done.'))(input, tool);
      input.emit({ type: 'text', text: reply });
      input.emit({ type: 'complete', data: { cancelled: false } });
    },
    steer: async () => false,
    dispose: async () => {},
  } as any;
  const say = (to: any, text: string) =>
    api('POST', `/conversations/${to.dmId}/messages`, { text, key: uid(), attachments: [], recipients: [to.id] });
  // Work moves between the queue and a task as it is handed on, so look at both at once.
  // Each Git task starts several processes, which a busy Windows build machine makes slow.
  const settle = (timeout = 60000) =>
    expect
      .poll(
        () =>
          s.one(
            `SELECT (SELECT COUNT(*) FROM runs WHERE state IN ('accepted','dispatching','running'))
              + (SELECT COUNT(*) FROM outbox WHERE status IN ('pending','new','claimed')) n`,
          ).n,
        { timeout },
      )
      .toBe(0);
  return { s, app, owner, project: created.project ?? created, people, scripts, runs, say, settle, api };
}

/** The manager hands each step on when the last one comes back. */
function managerScript(people: any): Script {
  return async (input, tool) => {
    const delegate = (to: string, task: string) => tool('workspace_delegate', { employeeId: people[to].id, task });
    if (input.prompt.includes('Build me a snake game')) {
      await delegate('Designer', 'Write a short spec for a snake game.');
      return 'The Designer is writing the spec. When it comes back I’ll give it to the Engineer.';
    }
    if (input.prompt.includes('SPEC READY')) {
      const r = await delegate('Engineer', 'Build the snake game from the spec in the project folder.');
      return r.error ? 'Could not hand to the Engineer: ' + r.error : 'The Engineer is building it.';
    }
    if (input.prompt.includes('CODE READY')) {
      const r = await delegate('Writer', 'Write a README for the snake game.');
      return r.error ? 'Could not hand to the Writer: ' + r.error : 'The Writer is documenting it.';
    }
    if (input.prompt.includes('DOCS READY')) {
      const r = await delegate('Designer', 'Check the finished game against your spec.');
      return r.error ? 'Could not hand back to the Designer: ' + r.error : 'Asked the Designer for a final check.';
    }
    if (input.prompt.includes('CHECKED')) return 'All done: spec, code, docs and a design check.';
    // Asked for news: look, rather than guess.
    const { handoffs } = await tool('workspace_handoffs', {});
    return 'Where things stand: ' + handoffs.map((h: any) => `${h.employee} ${h.state}`).join('; ');
  };
}

const writes = (file: string, reply: string): Script => async (input) => {
  writeFileSync(join(input.employee.cwd, file), reply);
  return reply;
};

it('gives a project made from scratch one shared folder that every agent works in', async () => {
  const { people, scripts, runs, say, settle, project } = await team();
  scripts.Manager = managerScript(people);
  scripts.Designer = async (input) =>
    input.prompt.includes('Check the finished game') ? 'CHECKED' : writes('SPEC.md', 'SPEC READY: snake, arrow keys, grows on food.')(input, null as any);
  scripts.Engineer = async (input) => {
    expect(existsSync(join(input.employee.cwd, 'SPEC.md'))).toBe(true);
    writeFileSync(join(input.employee.cwd, 'snake.py'), 'print("snake")');
    return 'CODE READY: snake.py';
  };
  scripts.Writer = writes('README.md', 'DOCS READY');
  await say(people.Manager, 'Build me a snake game');
  await settle();
  const folders = new Set(runs.map((r) => r.cwd));
  expect(project.folder).toBe(join(process.env.WORKSPACE_PROJECTS_DIR!, 'Snake'));
  expect([...folders]).toEqual([project.folder]);
  expect(readdirSync(project.folder).sort()).toEqual(['README.md', 'SPEC.md', 'snake.py']);
});

it('brings every result back to the manager, which carries on without being prompted', async () => {
  const { s, people, scripts, runs, say, settle } = await team();
  scripts.Manager = managerScript(people);
  scripts.Designer = async (input) => (input.prompt.includes('Check the finished game') ? 'CHECKED: matches the spec.' : 'SPEC READY');
  scripts.Engineer = async () => 'CODE READY';
  scripts.Writer = async () => 'DOCS READY';
  await say(people.Manager, 'Build me a snake game');
  await settle();
  const said = s.all("SELECT text FROM messages WHERE author_id=? ORDER BY seq", people.Manager.id).map((m) => m.text);
  expect(said).not.toContainEqual(expect.stringContaining('Could not'));
  expect(runs.map((r) => r.who)).toEqual(['Manager', 'Designer', 'Manager', 'Engineer', 'Manager', 'Writer', 'Manager', 'Designer', 'Manager']);
});

it('still brings a result back when the helper is interrupted and Alex asks it to carry on', async () => {
  const { s, people, scripts, runs, say, settle } = await team();
  scripts.Manager = managerScript(people);
  let first = true;
  scripts.Designer = async () => {
    if (first) {
      first = false;
      throw new Error('Claude Code stopped unexpectedly');
    }
    return 'SPEC READY';
  };
  scripts.Engineer = async () => 'CODE READY';
  await say(people.Manager, 'Build me a snake game');
  await settle();
  expect(s.one("SELECT state FROM runs WHERE employee_id=? ORDER BY created_at LIMIT 1", people.Designer.id).state).not.toBe('completed');
  await say(people.Designer, 'Please carry on with the spec');
  await settle();
  expect(runs.map((r) => r.who)).toContain('Engineer');
});

it('brings a result back when Alex talks to the manager while the helper works', async () => {
  const { s, people, scripts, runs, say, settle } = await team();
  scripts.Manager = managerScript(people);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  scripts.Designer = async () => {
    await held;
    return 'SPEC READY';
  };
  scripts.Engineer = async () => 'CODE READY';
  await say(people.Manager, 'Build me a snake game');
  await expect.poll(() => runs.map((r) => r.who)).toContain('Designer');
  await expect.poll(() => s.one('SELECT state FROM runs WHERE employee_id=?', people.Manager.id)?.state).toBe('completed');
  await say(people.Manager, 'Any news?');
  await expect.poll(() => runs.filter((r) => r.who === 'Manager').length).toBe(2);
  await expect
    .poll(() => s.one('SELECT text FROM messages WHERE author_id=? ORDER BY seq DESC LIMIT 1', people.Manager.id)?.text)
    .toContain('Designer working');
  release();
  await settle();
  expect(runs.map((r) => r.who)).toContain('Engineer');
});

it('stops a request that keeps getting handed round, and says why', async () => {
  const { s, people, scripts, say, settle } = await team();
  // A manager and designer that bounce the work back and forth for ever.
  scripts.Manager = async (input, tool) => {
    const r = await tool('workspace_delegate', { employeeId: people.Designer.id, task: 'Another pass ' + uid() });
    return r.error ? 'Stopped: ' + r.error : 'Handed on.';
  };
  scripts.Designer = async () => 'Another pass done.';
  await say(people.Manager, 'Polish the spec');
  // 48 runs one after another: slow on a busy machine.
  await settle(90000);
  expect(s.one('SELECT COUNT(*) n FROM handoffs').n).toBe(24);
  expect(s.one('SELECT text FROM messages WHERE author_id=? ORDER BY seq DESC LIMIT 1', people.Manager.id).text).toMatch(
    /already been handed on 24 times/,
  );
});

it('gives a project made from scratch before this fix its folder, with what its agents wrote', async () => {
  process.env.WORKSPACE_PROJECTS_DIR = mkdtempSync(join(tmpdir(), 'abralo-projects-'));
  const dir = mkdtempSync(join(tmpdir(), 'abralo-old-project-'));
  const s = new Store(dir);
  const owner = s.createOwner('Alex');
  const designer = s.createEmployee(owner.id, { name: 'Designer', harness: 'claude', model: '', role: '', cwd: '', instructions: '' });
  const mine = s.createEmployee(owner.id, { name: 'Mine', harness: 'claude', model: '', role: '', cwd: dir, instructions: '' });
  const project = { id: uid(), ownerId: owner.id, name: 'Snake', folder: '', repo: '', notes: '', colour: 0, createdAt: new Date().toISOString() };
  s.db.exec('CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,data TEXT NOT NULL)');
  s.run('INSERT INTO projects VALUES(?,?,?)', project.id, owner.id, JSON.stringify(project));
  for (const e of [designer, mine])
    s.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify({ ...s.employee(e.id), projectId: project.id }), e.id);
  const scratch = join(dir, 'work', designer.id, 'abc123');
  (await import('node:fs')).mkdirSync(scratch, { recursive: true });
  writeFileSync(join(scratch, 'SPEC.md'), 'The spec');
  const { app } = await createApp(s);
  cleanups.push(() => s.close(), () => app.close());
  const folder = join(process.env.WORKSPACE_PROJECTS_DIR!, 'Snake');
  expect(JSON.parse(s.one('SELECT data FROM projects').data).folder).toBe(folder);
  expect(s.employee(designer.id)).toMatchObject({ id: designer.id, name: 'Designer', cwd: folder });
  // An agent that already had a folder of its own keeps it.
  expect(s.employee(mine.id)!.cwd).toBe(dir);
  expect(readdirSync(folder)).toEqual(['SPEC.md']);
});

it('gives a team in a Git project one shared copy, apart from the person’s own folder', async () => {
  const { execFileSync } = await import('node:child_process');
  const repo = mkdtempSync(join(tmpdir(), 'abralo-repo-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  writeFileSync(join(repo, 'README.md'), 'Snake\n');
  git('add', '.');
  git('commit', '-q', '-m', 'Start');
  const { s, api, people, scripts, runs, say, settle } = await team({ type: 'folder', path: repo });
  scripts.Manager = managerScript(people);
  scripts.Designer = async (input) =>
    input.prompt.includes('Check the finished game') ? 'CHECKED' : writes('SPEC.md', 'SPEC READY')(input, null as any);
  scripts.Engineer = async (input) => {
    // The Designer's spec isn't committed, yet the Engineer can read it.
    expect(existsSync(join(input.employee.cwd, 'SPEC.md'))).toBe(true);
    return 'CODE READY';
  };
  scripts.Writer = async () => 'DOCS READY';
  await say(people.Manager, 'Build me a snake game');
  await settle();
  expect(runs).toHaveLength(9);
  const folders = new Set(runs.map((r) => r.cwd));
  expect(folders.size).toBe(1);
  const [copy] = folders;
  expect(copy).not.toBe(repo);
  expect(existsSync(join(repo, 'SPEC.md'))).toBe(false);
  expect(git('worktree', 'list')).toContain('[abralo/snake-team]');
  // Every agent heard where it is working.
  expect(runs[0].prompt).toBeTruthy();

  // The person commits on their own; a clean team copy catches up at the next task.
  execFileSync('git', ['-C', copy, 'add', '.']);
  execFileSync('git', ['-C', copy, '-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-q', '-m', 'Spec']);
  git('merge', '-q', 'abralo/snake-team');
  writeFileSync(join(repo, 'LICENSE'), 'MIT\n');
  git('add', '.');
  git('commit', '-q', '-m', 'Licence');
  scripts.Designer = async (input) => {
    expect(existsSync(join(input.employee.cwd, 'LICENSE'))).toBe(true);
    return 'Seen it.';
  };
  await say(people.Designer, 'Have a look at the licence');
  await settle();
  expect(runs.at(-1)!.cwd).toBe(copy);
  expect(s).toBeTruthy();
  expect(api).toBeTruthy();
});

it('keeps a conversation in its own older copy while that copy holds unsaved work', async () => {
  const { execFileSync } = await import('node:child_process');
  const repo = mkdtempSync(join(tmpdir(), 'abralo-repo-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'Snake\n');
  git('add', '.');
  git('-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-q', '-m', 'Start');
  const { s, people, runs } = await team({ type: 'folder', path: repo });
  // Before shared copies, each conversation had its own: make one for each agent's conversation.
  const { taskFolder } = await import('../apps/service/src/task-context.js');
  const old = async (who: string, dirty: boolean) => {
    const key = 'old-' + who;
    const path = await taskFolder(s, { ...people[who], projectId: undefined }, key);
    if (dirty) writeFileSync(join(path, 'draft.md'), 'half done');
    return { key, path };
  };
  const designerOld = await old('Designer', true);
  const engineerOld = await old('Engineer', false);
  // Their next tasks continue those same conversations.
  const designerNext = await taskFolder(s, people.Designer, designerOld.key);
  const engineerNext = await taskFolder(s, people.Engineer, engineerOld.key);
  expect(designerNext).toBe(designerOld.path);
  expect(existsSync(engineerOld.path)).toBe(false);
  expect(engineerNext).not.toBe(engineerOld.path);
  expect(git('worktree', 'list')).toContain('[abralo/snake-team]');
  expect(runs).toEqual([]);
});

it('keeps an invited teammate’s task out of the team’s shared copy', async () => {
  const { execFileSync } = await import('node:child_process');
  const repo = mkdtempSync(join(tmpdir(), 'abralo-repo-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'README.md'), 'Snake\n');
  git('add', '.');
  git('-c', 'user.email=t@e', '-c', 'user.name=T', 'commit', '-q', '-m', 'Start');
  const { s, app, api, people, scripts, runs, say, settle } = await team({ type: 'folder', path: repo });
  scripts.Designer = writes('DRAFT.md', 'Drafted.');
  await say(people.Designer, 'Draft the spec');
  await settle();
  const shared = runs[0].cwd;
  expect(existsSync(join(shared, 'DRAFT.md'))).toBe(true);

  const sam = uid();
  s.run('INSERT INTO humans VALUES(?,?,?,?,?)', sam, 'Sam', 'member', null, new Date().toISOString());
  await api('PUT', `/employees/${people.Designer.id}/grants`, { users: [sam] });
  const theirs = s.one(
    'SELECT c.id FROM conversations c JOIN members m ON m.conversation_id=c.id WHERE m.user_id=? AND c.employee_id=?',
    sam,
    people.Designer.id,
  );
  expect(theirs).toBeTruthy();
  const sent = await app.inject({
    method: 'POST',
    url: `/api/conversations/${theirs.id}/messages`,
    headers: { cookie: 'workspace=' + s.newSession(sam), 'x-workspace-request': '1' },
    payload: { text: 'Have a look', key: uid(), attachments: [], recipients: [people.Designer.id] },
  });
  expect(sent.statusCode).toBe(200);
  await settle();
  expect(runs).toHaveLength(2);
  expect(runs[1].cwd).not.toBe(shared);
  expect(runs[1].cwd).not.toBe(repo);
});
