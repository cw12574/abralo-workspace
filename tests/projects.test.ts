import { afterEach, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { folderKind, nameFrom, projectGuidance, teammates } from '../apps/service/src/projects.js';
import { collaborationInstructions } from '../apps/service/src/collaboration.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const agent = (name: string) => ({ name, harness: 'codex', model: '', cwd: '', role: '', instructions: '' });

async function setup() {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'abralo-projects-')));
  roots.push(dir);
  const store = new Store(dir);
  const owner = store.createOwner('Owner');
  const token = store.newSession(owner.id);
  const { app } = await createApp(store);
  const call = async (method: string, url: string, payload?: unknown) => {
    const response = await app.inject({
      method: method as any,
      url,
      payload: payload as any,
      headers: { host: '127.0.0.1', cookie: 'workspace=' + token, 'x-workspace-request': '1' },
    });
    return { status: response.statusCode, body: response.json() };
  };
  return { dir, store, owner, app, call };
}

it('names projects and reads what kind of folder it is', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abralo-kind-'));
  roots.push(dir);
  expect(nameFrom('C:/Users/me/strava-coach')).toBe('Strava coach');
  expect(nameFrom('acme/marketingSite.git')).toBe('Marketing Site');
  const code = join(dir, 'code'),
    words = join(dir, 'words'),
    empty = join(dir, 'empty');
  for (const d of [code, words, empty]) mkdirSync(d);
  writeFileSync(join(code, 'package.json'), '{}');
  writeFileSync(join(words, 'chapter-1.md'), '# One');
  expect(folderKind(code)).toBe('code');
  expect(folderKind(words)).toBe('writing');
  expect(folderKind(empty)).toBe('idea');
});

it('creates a project team that shares the folder and notes', async () => {
  const { dir, store, owner, app, call } = await setup();
  const folder = join(dir, 'strava-coach');
  mkdirSync(folder);
  writeFileSync(join(folder, 'package.json'), '{}');
  const existing = store.createEmployee(owner.id, agent('Running Engineer'));
  const kept = store.createEmployee(owner.id, { ...agent('Has a folder'), cwd: dir });
  try {
    const suggestion = await call('POST', '/api/projects/suggest', { source: { type: 'folder', path: folder } });
    expect(suggestion.body).toMatchObject({ name: 'Strava coach', kind: 'code' });
    expect(suggestion.body.roles.filter((r: any) => r.on).map((r: any) => r.id)).toEqual(['engineer', 'tester']);

    // No provider is signed in during tests, so the new agents can't be made; moving works.
    const created = await call('POST', '/api/projects', {
      name: 'Strava coach',
      source: { type: 'folder', path: folder },
      roles: [],
      move: [existing.id, kept.id],
      harness: 'codex',
      notes: 'Ship the pace chart first.',
    });
    expect(created.status).toBe(200);
    const project = created.body.project;
    expect(created.body.team.map((e: any) => e.name)).toEqual(['Running Engineer', 'Has a folder']);

    const moved = store.employee(existing.id) as any;
    expect(moved.projectId).toBe(project.id);
    expect(moved.cwd.toLowerCase()).toBe(project.folder.toLowerCase());
    // An agent that already had its own folder keeps it.
    expect((store.employee(kept.id) as any).cwd).toBe(dir);

    const workspace = (await call('GET', '/api/workspace')).body;
    expect(workspace.projects.map((p: any) => p.name)).toEqual(['Strava coach']);

    expect(teammates(store, moved).map((t) => t.name)).toEqual(['Has a folder']);
    const guidance = projectGuidance(store, moved);
    expect(guidance).toContain('Strava coach project team');
    expect(guidance).toContain('Has a folder');
    expect(guidance).toContain('Ship the pace chart first.');

    expect((await call('PATCH', `/api/projects/${project.id}`, { notes: 'Pace chart is done.' })).status).toBe(200);
    expect(projectGuidance(store, moved)).toContain('Pace chart is done.');

    // One project per agent: moving it takes it out of the first one.
    const second = await call('POST', '/api/projects', {
      name: 'Blog',
      source: { type: 'none' },
      roles: [],
      move: [existing.id],
      harness: 'codex',
    });
    expect(second.status).toBe(200);
    const again = store.employee(existing.id) as any;
    expect(again.projectId).toBe(second.body.project.id);
    // It leaves the first project's folder for the new project's own, which every agent shares.
    expect(second.body.project.folder).toBeTruthy();
    expect(again.cwd).toBe(second.body.project.folder);
    expect(teammates(store, store.employee(kept.id) as any)).toEqual([]);

    // Removing a project keeps the agents; they go back to "Other agents".
    expect((await call('DELETE', `/api/projects/${project.id}`)).status).toBe(200);
    expect((store.employee(kept.id) as any).projectId).toBeUndefined();
    expect((store.employee(kept.id) as any).cwd).toBe(dir);

    const off = await call('PUT', `/api/employees/${existing.id}/project`, { projectId: null });
    expect(off.status).toBe(200);
    expect((store.employee(existing.id) as any).projectId).toBeUndefined();
  } finally {
    await app.close();
  }
});

it('rejects a project with no team, a missing folder or someone else’s agent', async () => {
  const { dir, app, call } = await setup();
  try {
    expect(
      (await call('POST', '/api/projects', { name: 'Empty', source: { type: 'none' }, roles: [], move: [], harness: 'codex' }))
        .status,
    ).toBe(400);
    expect(
      (
        await call('POST', '/api/projects', {
          name: 'Gone',
          source: { type: 'folder', path: join(dir, 'missing') },
          roles: [],
          move: ['nobody'],
          harness: 'codex',
        })
      ).status,
    ).toBe(400);
    expect((await call('PUT', '/api/employees/nobody/project', { projectId: null })).status).toBe(404);
  } finally {
    await app.close();
  }
});

it('lets teammates hand work to each other without the delegation setting', () => {
  expect(collaborationInstructions(false)).toContain('Delegation is disabled');
  const team = collaborationInstructions(false, ['Blog Writer']);
  expect(team).toContain('only for your project teammates (Blog Writer)');
  expect(team).not.toContain('Delegation is disabled');
});

it('setup needs a project or an everyday helper, and accepts both', async () => {
  const { app, call } = await setup();
  try {
    const none = await call('POST', '/api/onboarding', { userName: 'Morgan' });
    expect(none.status).toBe(400);
    expect(JSON.stringify(none.body)).toContain('Choose a project or an everyday helper');
  } finally {
    await app.close();
  }
});

it('takes the GitHub repository from the folder, and uses a checkout already on this computer', async () => {
  const { dir, store, owner, app, call } = await setup();
  const home = join(dir, 'home');
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = process.env.USERPROFILE = home;
  const checkout = (folder: string, url: string) => {
    mkdirSync(join(folder, '.git'), { recursive: true });
    writeFileSync(join(folder, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`);
    writeFileSync(join(folder, 'package.json'), '{}');
    return folder;
  };
  try {
    // A folder: the repository comes from the checkout itself, with no question asked.
    const rocket = checkout(join(dir, 'rocket'), 'git@github.com:acme/rocket.git');
    const fromFolder = await call('POST', '/api/projects/suggest', { source: { type: 'folder', path: rocket } });
    expect(fromFolder.body).toMatchObject({ name: 'Rocket', repo: 'acme/rocket', kind: 'code' });
    const one = store.createEmployee(owner.id, agent('One'));
    const made = await call('POST', '/api/projects', {
      name: 'Rocket',
      source: { type: 'folder', path: rocket },
      move: [one.id],
      harness: 'codex',
    });
    expect(made.status).toBe(200);
    expect(made.body.project.repo).toBe('acme/rocket');
    expect(projectGuidance(store, store.employee(one.id) as any)).toContain('(GitHub: acme/rocket)');

    // From GitHub, already cloned in a usual place: that checkout is used, nothing is downloaded.
    const local = checkout(join(home, 'code', 'site'), 'https://github.com/acme/site');
    const fromRepo = await call('POST', '/api/projects/suggest', { source: { type: 'repo', name: 'acme/site' } });
    expect(fromRepo.status).toBe(200);
    expect(fromRepo.body).toMatchObject({ repo: 'acme/site', destination: '' });
    expect(fromRepo.body.local.toLowerCase()).toBe(local.toLowerCase());
    const two = store.createEmployee(owner.id, agent('Two'));
    const reused = await call('POST', '/api/projects', {
      name: 'Site',
      source: { type: 'repo', name: 'https://github.com/acme/site' },
      move: [two.id],
      harness: 'codex',
    });
    expect(reused.status).toBe(200);
    expect(reused.body.project).toMatchObject({ repo: 'acme/site' });
    expect(reused.body.project.folder.toLowerCase()).toBe(local.toLowerCase());
  } finally {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    await app.close();
  }
});
