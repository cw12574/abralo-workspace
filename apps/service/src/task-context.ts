import { join, resolve } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { Store } from './store.js';
import { ensureDirectory, execFileAsync } from '../../../packages/host/src/index.js';
const inFlight = new Map<string, Promise<string>>();

async function gitWorktrees(root: string) {
  const { stdout } = await execFileAsync('git', ['-C', root, 'worktree', 'list', '--porcelain'], {
    windowsHide: true,
  });
  return stdout
    .split(/\r?\n\r?\n/)
    .map((entry) => ({
      path: entry.match(/^worktree (.+)$/m)?.[1],
      branch: entry.match(/^branch refs\/heads\/(.+)$/m)?.[1],
    }))
    .filter((entry) => entry.path);
}

// Creating and removing one task's folder never overlap.
const queues = new Map<string, Promise<unknown>>();
function serial<T>(store: Store, contextKey: string, work: () => Promise<T>): Promise<T> {
  const key = store.dir + '\0' + contextKey;
  const next = (queues.get(key) || Promise.resolve()).catch(() => {}).then(work);
  queues.set(key, next);
  void next.finally(() => {
    if (queues.get(key) === next) queues.delete(key);
  }).catch(() => {});
  return next;
}

/**
 * The folder a task works in. A project's agents share one working copy of its
 * repository, so what one writes the next can read; `ownCopy` keeps a task out of it.
 */
export function taskFolder(store: Store, employee: any, contextKey: string, options: { ownCopy?: boolean } = {}) {
  const team = options.ownCopy ? null : teamCopy(store, employee);
  const key = team?.key || contextKey;
  const lockKey = store.dir + '\0' + key;
  const existing = inFlight.get(lockKey);
  if (existing) return existing;
  const pending = serial(store, key, async () => {
    // A conversation that already had a copy of its own keeps it while it holds work
    // that isn't saved anywhere else; a clean one is tidied and joins the team's copy.
    if (team && store.setting('worktree.' + contextKey)) {
      const outcome = await releaseTaskFolder(store, contextKey).catch(() => 'kept' as const);
      if (outcome === 'kept') return taskFolderOnce(store, employee, contextKey);
    }
    return taskFolderOnce(store, employee, key, team?.branch);
  }).finally(() => {
    if (inFlight.get(lockKey) === pending) inFlight.delete(lockKey);
  });
  inFlight.set(lockKey, pending);
  return pending;
}

/**
 * The project's shared working copy, when this task works in its project's folder:
 * one worktree and one branch for the whole team, e.g. abralo/snake-team. It is never
 * tidied away with a task's own folder.
 */
export function teamCopy(store: Store, employee: { cwd?: string; projectId?: string }) {
  if (!employee.projectId || !employee.cwd) return null;
  let project: { id: string; name: string; folder: string } | undefined;
  try {
    const row = store.one('SELECT data FROM projects WHERE id=?', employee.projectId);
    project = row && JSON.parse(row.data);
  } catch {
    return null; // No projects yet.
  }
  if (!project?.folder || resolve(project.folder) !== resolve(employee.cwd)) return null;
  return { key: 'project-' + project.id, branch: `abralo/${slug(project.name, 'project')}-team`, project };
}

const slug = (name: string, fallback: string) =>
  String(name || fallback)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || fallback;

/** A readable branch name that says which employee and app made it. */
export function taskBranch(employee: { name?: string }, contextKey: string) {
  const slug =
    String(employee.name || 'agent')
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32) || 'agent';
  return `abralo/${slug}-${contextKey.slice(0, 8)}`;
}

const git = (root: string, ...args: string[]) =>
  execFileAsync('git', ['-C', root, ...args], { windowsHide: true, timeout: 30000 });

/**
 * Remove a task's worktree and branch once they hold nothing of value: no uncommitted
 * or untracked files, and no commit that is not already on another branch or tag.
 * Anything else is kept exactly as it is. Returns what happened.
 */
export function releaseTaskFolder(store: Store, contextKey: string) {
  return serial(store, contextKey, async (): Promise<'removed' | 'kept' | 'none'> => {
    const saved = store.setting('worktree.' + contextKey);
    if (!saved?.branch || !saved?.source) return 'none';
    if (!existsSync(saved.source)) return 'kept';
    if (existsSync(saved.path)) {
      try {
        const status = await git(saved.path, 'status', '--porcelain', '--untracked-files=all');
        if (status.stdout.trim()) return 'kept';
      } catch {
        return 'kept';
      }
    }
    let branchExists = true;
    try {
      await git(saved.source, 'show-ref', '--verify', '--quiet', `refs/heads/${saved.branch}`);
    } catch {
      branchExists = false;
    }
    if (branchExists) {
      try {
        // --exclude takes the bare branch name when it applies to --branches.
        const unique = await git(
          saved.source,
          'rev-list',
          '--count',
          `refs/heads/${saved.branch}`,
          '--not',
          `--exclude=${saved.branch}`,
          '--branches',
          '--tags',
          '--remotes',
        );
        if (!/^0\s*$/.test(unique.stdout)) return 'kept';
      } catch {
        return 'kept';
      }
    }
    try {
      // Without --force, Git itself refuses if anything changed since the check.
      if (existsSync(saved.path)) await git(saved.source, 'worktree', 'remove', saved.path);
      else await git(saved.source, 'worktree', 'prune');
    } catch {
      return 'kept';
    }
    if (branchExists)
      try {
        await git(saved.source, 'branch', '-D', saved.branch);
      } catch {}
    store.run('DELETE FROM settings WHERE key=?', 'worktree.' + contextKey);
    return 'removed';
  });
}

/** Tidy every finished task folder, for example after a restart or deleting an employee. */
export async function releaseIdleTaskFolders(store: Store, employeeId?: string) {
  const rows = store.all(
    `SELECT DISTINCT substr(s.key,10) contextKey FROM settings s
     JOIN runs r ON r.context_key=substr(s.key,10)
     WHERE s.key LIKE 'worktree.%' ${employeeId ? 'AND r.employee_id=?' : ''}
     AND NOT EXISTS (SELECT 1 FROM runs a WHERE a.context_key=substr(s.key,10)
       AND a.state IN ('accepted','dispatching','running','waiting_input','waiting_permission','cancelling','provider_limited'))`,
    ...(employeeId ? [employeeId] : []),
  );
  const result = { removed: 0, kept: 0 };
  for (const { contextKey } of rows) {
    const outcome = await releaseTaskFolder(store, contextKey).catch(() => 'kept' as const);
    if (outcome === 'removed') result.removed++;
    else if (outcome === 'kept') result.kept++;
  }
  return result;
}

async function taskFolderOnce(store: Store, employee: any, contextKey: string, teamBranch?: string) {
  if (!employee.cwd)
    return ensureDirectory(join(store.dir, 'work', employee.id, contextKey.slice(0, 16)));
  if (!existsSync(employee.cwd))
    throw new Error('The working folder is unavailable. Choose another folder in the composer.');
  let root: string;
  try {
    root = (
      await execFileAsync('git', ['-C', employee.cwd, 'rev-parse', '--show-toplevel'], {
        windowsHide: true,
      })
    ).stdout.trim();
  } catch {
    return employee.cwd;
  }
  // A newly initialized local repository has no HEAD yet. There is no
  // committed tree to create a worktree from, so work in the folder the user
  // explicitly granted instead of failing with "invalid reference: HEAD".
  try {
    await execFileAsync('git', ['-C', root, 'rev-parse', '--verify', 'HEAD'], {
      windowsHide: true,
    });
  } catch {
    return root;
  }
  const saved = store.setting('worktree.' + contextKey);
  if (saved && existsSync(saved.path)) {
    if (teamBranch) await catchUp(saved.path, root);
    return realpathSync.native(saved.path);
  }
  const path = join(ensureDirectory(join(store.dir, 'worktrees')), contextKey.slice(0, 24));
  let branch = teamBranch || taskBranch(employee, contextKey);
  // Branches made before the readable names stay in use until they are tidied.
  const legacyBranch = 'codex/workspace-' + contextKey.slice(0, 16);
  const remember = (worktreePath: string) => {
    // Git reports canonical paths, which can differ from the requested path
    // through macOS /var symlinks or Windows short profile names.
    const absolutePath = realpathSync.native(resolve(worktreePath));
    store.set('worktree.' + contextKey, { path: absolutePath, branch, source: root });
    return absolutePath;
  };
  const worktrees = await gitWorktrees(root);
  const attached =
    worktrees.find((entry) => entry.branch === branch && existsSync(entry.path!)) ||
    worktrees.find((entry) => entry.branch === legacyBranch && existsSync(entry.path!));
  // The same task may already own this branch in a folder created by an
  // earlier launch or another app data directory. Reuse it instead of making
  // a second workspace or failing with Git's branch-exists error.
  if (attached) {
    const path = realpathSync.native(resolve(attached.path!));
    store.set('worktree.' + contextKey, { path, branch: attached.branch, source: root });
    return path;
  }
  if (existsSync(path))
    throw new Error(
      `The saved agent work folder already exists but is not registered with Git: ${path}. Move it aside before retrying; no files were changed.`,
    );

  const refExists = async (name: string) => {
    try {
      await git(root, 'show-ref', '--verify', '--quiet', `refs/heads/${name}`);
      return true;
    } catch {
      return false;
    }
  };
  if (!(await refExists(branch)) && (await refExists(legacyBranch))) branch = legacyBranch;
  const branchExists = async () => {
    try {
      await execFileAsync(
        'git',
        ['-C', root, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
        { windowsHide: true },
      );
      return true;
    } catch {
      return false;
    }
  };
  const addWorktree = (reuseBranch: boolean) =>
    execFileAsync(
      'git',
      reuseBranch
        ? ['-C', root, 'worktree', 'add', path, branch]
        : ['-C', root, 'worktree', 'add', '-b', branch, path, 'HEAD'],
      { windowsHide: true, timeout: 30000 },
    );
  try {
    await addWorktree(await branchExists());
  } catch (error) {
    // Recover if another launch created the worktree during our inventory.
    const existing = (await gitWorktrees(root)).find(
      (entry) => entry.branch === branch && existsSync(entry.path!),
    );
    if (existing) return remember(existing.path!);
    if (!(await branchExists())) throw error;
    // A previous attempt may have created the branch but stopped before
    // linking its folder. Reuse that branch and preserve any work on it.
    await addWorktree(true);
  }
  return remember(path);
}
/**
 * Bring the team's copy up to the person's latest commit when nothing would be lost:
 * only a clean copy whose branch is behind, never a merge or anything forced.
 */
async function catchUp(copy: string, source: string) {
  try {
    if ((await git(copy, 'status', '--porcelain')).stdout.trim()) return;
    const head = (await git(source, 'rev-parse', 'HEAD')).stdout.trim();
    await git(copy, 'merge', '--ff-only', '--quiet', head);
  } catch {
    // Diverged, or busy: the team carries on from where it is.
  }
}

export function checkpoint(
  store: Store,
  contextKey: string,
  conversationId: string,
  threadId: string | null,
  before: number,
) {
  // A source-linked extract, not a model-generated claim about the whole history.
  const messages = store.messages(conversationId, before, threadId).slice(-16);
  const data = {
    coveredSeq: messages.at(-1)?.seq || 0,
    updatedAt: new Date().toISOString(),
    sources: messages.map((m) => ({ id: m.id, author: m.authorName, text: m.text.slice(-1500) })),
  };
  store.set('checkpoint.' + contextKey, data);
  return data.sources.map((m) => `[message ${m.id}] ${m.author}: ${m.text}`).join('\n');
}
