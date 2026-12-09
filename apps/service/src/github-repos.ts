import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileAsync } from '../../../packages/host/src/index.js';
import { parseRepo } from './workspace-access.js';

// The repositories this computer's GitHub sign-in can open, so starting a project
// from GitHub is a pick from a list instead of remembering owner/name.
// It reads through the GitHub CLI's existing sign-in and never sees or stores a token.

export type GitHubRepo = { name: string; private: boolean; pushedAt: string; description: string };
export type GitHubRepoList =
  | { state: 'ready'; account: string; repos: GitHubRepo[] }
  | { state: 'unavailable' };

type Run = (file: string, args: string[]) => Promise<string>;

const CACHE_MS = 2 * 60 * 1000;

/** Where the GitHub CLI usually lives, for a service started without the user's PATH. */
function ghCandidates() {
  const list = ['gh'];
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs')])
      if (base) list.push(join(base, 'GitHub CLI', 'gh.exe'));
  } else list.push('/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh');
  return list.filter((p, i) => p === 'gh' || (existsSync(p) && list.indexOf(p) === i));
}

const defaultRun: Run = async (file, args) => {
  const { stdout } = await execFileAsync(file, args, {
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 8 * 1024 * 1024,
    // Never open a prompt or a browser from a background request.
    env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0' },
  });
  return String(stdout);
};

export class GitHubRepos {
  private cached: { at: number; value: GitHubRepoList } | null = null;
  private pending: Promise<GitHubRepoList> | null = null;
  private gh: string | null = null;
  constructor(private run: Run = defaultRun, private candidates: () => string[] = ghCandidates) {}

  /** The list, from a short cache unless asked to look again. */
  list(refresh = false): Promise<GitHubRepoList> {
    if (!refresh && this.cached && Date.now() - this.cached.at < CACHE_MS) return Promise.resolve(this.cached.value);
    if (this.pending) return this.pending;
    this.pending = this.load()
      .then((value) => {
        this.cached = { at: Date.now(), value };
        return value;
      })
      .finally(() => (this.pending = null));
    return this.pending;
  }

  /** True when the last list showed this repository, so its access is already known. */
  knows(name: string) {
    const repo = parseRepo(name);
    const value = this.cached?.value;
    return !!repo && value?.state === 'ready' && value.repos.some((r) => r.name.toLowerCase() === repo.name.toLowerCase());
  }

  private async load(): Promise<GitHubRepoList> {
    for (const gh of this.gh ? [this.gh] : this.candidates()) {
      try {
        const [login, lines] = await Promise.all([
          this.run(gh, ['api', 'user', '--jq', '.login']),
          this.run(gh, [
            'api',
            '--paginate',
            'user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member',
            '--jq',
            '.[] | select(.archived | not) | {n: .full_name, p: .private, t: .pushed_at, d: (.description // "")}',
          ]),
        ]);
        this.gh = gh;
        return { state: 'ready', account: login.trim().slice(0, 100), repos: parseRepos(lines) };
      } catch {
        // Not installed here, or not signed in: try the next place, then fall back to typing.
      }
    }
    return { state: 'unavailable' };
  }
}

export function parseRepos(lines: string) {
  const seen = new Set<string>();
  const repos: GitHubRepo[] = [];
  for (const line of lines.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line);
      const repo = parseRepo(String(raw.n || ''));
      if (!repo || seen.has(repo.key)) continue;
      seen.add(repo.key);
      repos.push({
        name: repo.name,
        private: raw.p === true,
        pushedAt: typeof raw.t === 'string' ? raw.t : '',
        description: String(raw.d || '').slice(0, 200),
      });
    } catch {}
  }
  return repos.sort((a, b) => (b.pushedAt || '').localeCompare(a.pushedAt || ''));
}
