import { existsSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ensureDirectory, execFileAsync } from '../../../packages/host/src/index.js';
import { ApiError, Store, hash, now, uid } from './store.js';
import { taskFolder } from './task-context.js';

// Folders and repositories the human approved for one agent. Approvals add to this
// list; they never replace the agent's working folder or restart its session.

/** Every way of naming a GitHub repository, reduced to one key. */
export function parseRepo(input: string) {
  const match = String(input || '')
    .trim()
    .match(
      /^(?:https:\/\/(?:www\.)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:|github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    );
  if (!match || /^\.+$/.test(match[2])) return null;
  const name = `${match[1]}/${match[2]}`;
  const https = `https://github.com/${name}`;
  const ssh = `git@github.com:${name}.git`;
  return {
    name,
    key: https.toLowerCase(),
    urls: /^(git@|ssh:)/i.test(input.trim()) ? [ssh, https] : [https, ssh],
  };
}

export function parseFolder(input: string) {
  let path: string;
  try {
    path = realpathSync(resolve(String(input || '').trim()));
    if (!String(input || '').trim() || !statSync(path).isDirectory()) throw new Error();
  } catch {
    throw new ApiError(400, 'That folder is not available on this computer.');
  }
  return { path, key: process.platform === 'win32' ? path.toLowerCase() : path };
}

// Git must never open a sign-in window for a background check.
const gitEnv = () => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  GIT_SSH_COMMAND: 'ssh -o BatchMode=yes -o ConnectTimeout=10',
});
const run = (args: string[], timeout: number) =>
  execFileAsync('git', args, { windowsHide: true, timeout, env: gitEnv() });

export class WorkspaceAccess {
  constructor(
    private store: Store,
    private git: (args: string[], timeout: number) => Promise<unknown> = run,
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS access_grants(
      id TEXT PRIMARY KEY,employee_id TEXT NOT NULL,owner_id TEXT NOT NULL,type TEXT NOT NULL,key TEXT NOT NULL,
      label TEXT NOT NULL,path TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(employee_id,type,key))`);
    this.adopt();
  }

  /** Folders granted before this list existed, while they are still the agent's folder. */
  private adopt() {
    const s = this.store;
    if (s.setting('access.adopted')) return;
    for (const d of s.all(
      `SELECT d.user_id,d.data,d.resolution,r.employee_id FROM decisions d JOIN runs r ON r.id=d.run_id
       WHERE d.state='resolved' AND json_extract(d.data,'$.kind')='workspace_access' AND json_extract(d.resolution,'$.allow')=1`,
    )) {
      const employee = s.employee(d.employee_id);
      const resolution = JSON.parse(d.resolution);
      if (!employee?.cwd || !existsSync(employee.cwd)) continue;
      try {
        if (resolution.repo) {
          const repo = parseRepo(resolution.repo);
          if (repo && this.cloneFolder(employee.id, repo.key) === employee.cwd)
            this.save(employee.id, d.user_id, 'github_repo', repo.key, repo.name, employee.cwd);
        } else if (resolution.path) {
          const folder = parseFolder(resolution.path);
          if (folder.path === employee.cwd)
            this.save(employee.id, d.user_id, 'directory', folder.key, folder.path, folder.path);
        }
      } catch {
        // A folder that has since gone is not carried over.
      }
    }
    s.set('access.adopted', true);
  }

  private cloneFolder(employeeId: string, key: string) {
    return join(this.store.dir, 'projects', employeeId, hash(key).slice(0, 24));
  }
  private save(employeeId: string, ownerId: string, type: string, key: string, label: string, path: string) {
    this.store.run(
      `INSERT INTO access_grants VALUES(?,?,?,?,?,?,?,?)
       ON CONFLICT(employee_id,type,key) DO UPDATE SET owner_id=excluded.owner_id,label=excluded.label,path=excluded.path`,
      uid(), employeeId, ownerId, type, key, label, path, now(),
    );
    return { type, label, path };
  }
  list(employeeId: string): { id: string; type: string; key: string; label: string; path: string; available: boolean }[] {
    return this.store
      .all('SELECT * FROM access_grants WHERE employee_id=? ORDER BY created_at', employeeId)
      .map((g) => ({ id: g.id, type: g.type, key: g.key, label: g.label, path: g.path, available: existsSync(g.path) }));
  }
  find(employeeId: string, type: string, key: string) {
    return this.list(employeeId).find((g) => g.type === type && g.key === key && g.available);
  }
  /** Returns the clone address that works, or throws a plain explanation. */
  async reach(repo: NonNullable<ReturnType<typeof parseRepo>>): Promise<string> {
    for (const url of repo.urls)
      try {
        await this.git(['ls-remote', '--quiet', '--', url, 'HEAD'], 20000);
        return url;
      } catch {}
    throw new ApiError(
      400,
      `Git on this computer cannot open ${repo.name}. Check the name, or that this computer is signed in to a GitHub account with access to it.`,
    );
  }
  async grantRepo(employeeId: string, ownerId: string, name: string) {
    const repo = parseRepo(name);
    if (!repo) throw new ApiError(400, 'Enter a repository as owner/name.');
    const directory = await this.cloneInto(repo, this.cloneFolder(employeeId, repo.key));
    return this.save(employeeId, ownerId, 'github_repo', repo.key, repo.name, directory);
  }
  /**
   * Copies a repository into a folder, once; later calls reuse the copy. A shallow
   * copy is enough for an agent's scratch folder; a project's folder is a person's
   * real checkout, so it gets the whole history (file contents still arrive on demand).
   */
  async cloneInto(repo: NonNullable<ReturnType<typeof parseRepo>>, directory: string, { full = false } = {}) {
    if (!existsSync(join(directory, '.git'))) {
      const url = await this.reach(repo);
      ensureDirectory(dirname(directory));
      const temporary = directory + '.clone-' + uid();
      try {
        // Long paths otherwise stop a Windows checkout part-way.
        await this.git(
          ['-c', 'core.longpaths=true', 'clone', '--filter=blob:none', ...(full ? [] : ['--depth', '1']), '-c', 'core.longpaths=true', '--', url, temporary],
          180000,
        );
        if (dirname(realpathSync(temporary)) !== realpathSync(dirname(directory)))
          throw new Error('Clone path escaped the project folder.');
        renameSync(temporary, directory);
      } catch (error: any) {
        rmSync(temporary, { recursive: true, force: true, maxRetries: 2 });
        const detail = String(error?.stderr || error?.message || error).trim().split(/\r?\n/).at(-1);
        throw new ApiError(502, `Could not copy ${repo.name}: ${detail?.slice(0, 240)}`);
      }
    }
    return directory;
  }
  async grantFolder(employeeId: string, ownerId: string, input: string) {
    const folder = parseFolder(input);
    // Git folders get an isolated copy, so uncommitted work in the original is safe.
    const path = await taskFolder(
      this.store,
      { id: employeeId, cwd: folder.path },
      hash('access:' + employeeId + ':' + folder.key),
    );
    return this.save(employeeId, ownerId, 'directory', folder.key, folder.path, path);
  }
  revoke(ownerId: string, employeeId: string, id: string) {
    const s = this.store;
    const grant = s.one('SELECT * FROM access_grants WHERE id=? AND employee_id=?', id, employeeId);
    if (!grant) throw new ApiError(404, 'This access was already removed.');
    s.db.transaction(() => {
      s.run('DELETE FROM access_grants WHERE id=?', id);
      const employee = s.employee(employeeId);
      if (employee?.cwd === grant.path)
        s.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify({ ...employee, cwd: '' }), employeeId);
    })();
    s.emit('workspace.changed', null, {}, ownerId);
  }
}
