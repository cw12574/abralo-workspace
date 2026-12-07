import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, it, expect } from 'vitest';
import { Store } from '../apps/service/src/store.js';
import { taskFolder } from '../apps/service/src/task-context.js';

const roots: string[] = [];
const dataDirectories: string[] = [];
const stores: Store[] = [];
function git(root: string, ...args: string[]) {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
  return result.stdout.trim();
}
function repository() {
  const root = mkdtempSync(join(tmpdir(), 'workspace-task-repo-'));
  roots.push(root);
  expect(spawnSync('git', ['-C', root, 'init', '--quiet']).status).toBe(0);
  git(root, 'config', 'user.email', 'workspace-test@example.invalid');
  git(root, 'config', 'user.name', 'Workspace Test');
  writeFileSync(join(root, 'seed.txt'), 'fixture');
  git(root, 'add', 'seed.txt');
  git(root, 'commit', '-m', 'fixture');
  return root;
}
function store() {
  const directory = mkdtempSync(join(tmpdir(), 'workspace-task-context-'));
  dataDirectories.push(directory);
  const db = new Store(directory);
  stores.push(db);
  return db;
}
afterEach(() => {
  for (const db of stores.splice(0)) db.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const directory of dataDirectories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

it('uses the granted folder when a local git repository has no first commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'workspace-unborn-repo-'));
  roots.push(root);
  expect(spawnSync('git', ['-C', root, 'init', '--quiet']).status).toBe(0);
  const db = store();
  const folder = await taskFolder(db, { cwd: root }, 'unborn-repository-context');
  // The task folder is the canonical path (macOS /private/var, Windows long names).
  expect(folder.replace(/\\/g, '/')).toBe(realpathSync.native(root).replace(/\\/g, '/'));
  expect(db.setting('worktree.unborn-repository-context')).toBeNull();
}, 15000);

it('reuses a matching branch left behind by an interrupted worktree setup', async () => {
  const root = repository();
  const db = store();
  const context = 'orphaned-worktree-setup';
  const branch = 'codex/workspace-' + context.slice(0, 16);
  git(root, 'branch', branch, 'HEAD');

  const folder = await taskFolder(db, { cwd: root }, context);
  expect(db.setting('worktree.' + context)).toMatchObject({
    path: folder,
    branch,
    source: git(root, 'rev-parse', '--show-toplevel'),
  });
  expect(git(folder, 'branch', '--show-current')).toBe(branch);
});

it('coalesces concurrent launches for the same task folder', async () => {
  const root = repository();
  const db = store();
  const context = 'same-task-concurrent-launch';

  const folders = await Promise.all([
    taskFolder(db, { cwd: root }, context),
    taskFolder(db, { cwd: root }, context),
    taskFolder(db, { cwd: root }, context),
  ]);
  expect(new Set(folders).size).toBe(1);
  const branches = git(root, 'worktree', 'list', '--porcelain')
    .split(/\r?\n/)
    .filter((line) => line.startsWith('branch refs/heads/abralo/'));
  expect(branches).toHaveLength(1);
});

it('recovers the registered folder if setup finished before its mapping was saved', async () => {
  const root = repository();
  const db = store();
  const context = 'mapping-save-recovery';
  const first = await taskFolder(db, { cwd: root }, context);
  db.run('DELETE FROM settings WHERE key=?', 'worktree.' + context);

  const recovered = await taskFolder(db, { cwd: root }, context);
  expect(recovered).toBe(first);
  expect(db.setting('worktree.' + context).path).toBe(first);
});

it('reuses the active worktree for the same task from another data directory', async () => {
  const root = repository();
  const first = store();
  const second = store();
  const context = 'same-context-separate-installs';

  const firstFolder = await taskFolder(first, { cwd: root }, context);
  const secondFolder = await taskFolder(second, { cwd: root }, context);
  expect(secondFolder).toBe(firstFolder);
  expect(git(secondFolder, 'branch', '--show-current')).toBe('abralo/agent-' + context.slice(0, 8));
}, 20000);

it('names branches after the employee and removes a finished worktree that changed nothing', async () => {
  const root = repository();
  const db = store();
  const { releaseTaskFolder } = await import('../apps/service/src/task-context.js');
  const folder = await taskFolder(db, { cwd: root, name: 'Code Reviewer' }, 'tidy-unchanged-task');
  const saved = db.setting('worktree.tidy-unchanged-task');
  expect(saved.branch).toBe('abralo/code-reviewer-tidy-unc');
  expect(await releaseTaskFolder(db, 'tidy-unchanged-task')).toBe('removed');
  expect(git(root, 'branch', '--list', saved.branch)).toBe('');
  expect(git(root, 'worktree', 'list')).not.toContain(folder.split(/[\/]/).pop());
  expect(db.setting('worktree.tidy-unchanged-task')).toBeNull();
  // Next time the task runs it simply gets a fresh worktree.
  expect(await taskFolder(db, { cwd: root, name: 'Code Reviewer' }, 'tidy-unchanged-task')).toBeTruthy();
}, 30000);

it('never removes a worktree holding uncommitted files or unique commits', async () => {
  const root = repository();
  const db = store();
  const { releaseTaskFolder } = await import('../apps/service/src/task-context.js');
  const dirty = await taskFolder(db, { cwd: root, name: 'Ada' }, 'keep-uncommitted-work');
  writeFileSync(join(dirty, 'draft.txt'), 'unsaved');
  expect(await releaseTaskFolder(db, 'keep-uncommitted-work')).toBe('kept');
  expect(git(dirty, 'status', '--porcelain')).toContain('draft.txt');

  const committed = await taskFolder(db, { cwd: root, name: 'Ada' }, 'keep-committed-work');
  writeFileSync(join(committed, 'feature.txt'), 'done');
  git(committed, 'add', 'feature.txt');
  git(committed, 'commit', '-m', 'feature');
  expect(await releaseTaskFolder(db, 'keep-committed-work')).toBe('kept');
  const branch = db.setting('worktree.keep-committed-work').branch;
  expect(git(root, 'branch', '--list', branch)).toContain(branch);

  // Once the commit is merged elsewhere, nothing would be lost.
  git(root, 'merge', '--quiet', branch);
  expect(await releaseTaskFolder(db, 'keep-committed-work')).toBe('removed');
  expect(git(root, 'log', '--oneline')).toContain('feature');
}, 30000);

it('tidies a legacy codex/workspace branch the same way', async () => {
  const root = repository();
  const db = store();
  const { releaseTaskFolder } = await import('../apps/service/src/task-context.js');
  const context = 'legacy-branch-cleanup';
  git(root, 'branch', 'codex/workspace-' + context.slice(0, 16), 'HEAD');
  await taskFolder(db, { cwd: root }, context);
  expect(db.setting('worktree.' + context).branch).toBe('codex/workspace-' + context.slice(0, 16));
  expect(await releaseTaskFolder(db, context)).toBe('removed');
  expect(git(root, 'branch', '--list', 'codex/*')).toBe('');
}, 30000);

it('sweeps only finished task worktrees, never a running task or a granted folder', async () => {
  const root = repository();
  const db = store();
  const { releaseIdleTaskFolders } = await import('../apps/service/src/task-context.js');
  const run = (key: string, state: string) =>
    db.run(
      'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
      key + state, 'c', 'u', 'e', 'm', 'r', state, '', '', key,
    );
  await taskFolder(db, { cwd: root, name: 'Ada' }, 'finished-task-sweep');
  run('finished-task-sweep', 'completed');
  await taskFolder(db, { cwd: root, name: 'Ada' }, 'running-task-sweep');
  run('running-task-sweep', 'running');
  await taskFolder(db, { cwd: root, name: 'Ada' }, 'granted-folder-sweep');
  expect(await releaseIdleTaskFolders(db)).toEqual({ removed: 1, kept: 0 });
  expect(db.setting('worktree.finished-task-sweep')).toBeNull();
  expect(db.setting('worktree.running-task-sweep')).toBeTruthy();
  expect(db.setting('worktree.granted-folder-sweep')).toBeTruthy();
}, 30000);
