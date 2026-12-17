import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseRepo } from './workspace-access.js';

// A developer's project is usually both a folder on their computer and a GitHub
// repository. These helpers let Abralo work that out instead of asking:
//   - a folder already knows its repository (its git remote);
//   - a repository may already be on this computer, in one of the usual places;
//   - if it isn't, it goes somewhere the person can see, not inside Abralo.
// Everything here only reads files; nothing runs git or touches the network.

const MAX_DEPTH = 8;
const MAX_ENTRIES = 400;

/** The git metadata folder for a working tree, following worktree and submodule links. */
function gitDirectory(folder: string): string | null {
  const dotGit = join(folder, '.git');
  try {
    const stat = statSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      const line = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)?.[1];
      if (!line) return null;
      return isAbsolute(line) ? line : resolve(folder, line);
    }
  } catch {}
  return null;
}

/** The shared config of a repository, which for a worktree lives in the main checkout. */
function gitConfig(gitDir: string): string {
  let common = gitDir;
  try {
    const pointer = readFileSync(join(gitDir, 'commondir'), 'utf8').trim();
    if (pointer) common = isAbsolute(pointer) ? pointer : resolve(gitDir, pointer);
  } catch {}
  try {
    return readFileSync(join(common, 'config'), 'utf8');
  } catch {
    return '';
  }
}

/** Remote name → URL, from a git config file. */
export function remotesOf(config: string) {
  const remotes = new Map<string, string>();
  let current: string | null = null;
  for (const raw of config.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const section = line.match(/^\[\s*remote\s+"([^"]+)"\s*\]$/i);
    if (section) {
      current = section[1];
      continue;
    }
    if (line.startsWith('[')) {
      current = null;
      continue;
    }
    const url = current && line.match(/^url\s*=\s*(.+)$/i)?.[1]?.trim().replace(/^"(.*)"$/, '$1');
    if (current && url && !remotes.has(current)) remotes.set(current, url);
  }
  return remotes;
}

/** owner/name for a GitHub remote URL, tolerating a user name in an https address. */
export function githubName(url: string) {
  return parseRepo(String(url).replace(/^(https?:\/\/)[^@/]+@/i, '$1'))?.name || '';
}

/**
 * The GitHub repository a folder belongs to, or ''. Looks in the folder and the
 * folders above it, so a subfolder of a checkout still counts. Prefers "origin".
 */
export function githubRepoOf(folder: string) {
  let here = resolve(folder);
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const gitDir = gitDirectory(here);
    if (gitDir) {
      const remotes = remotesOf(gitConfig(gitDir));
      for (const name of ['origin', 'upstream', ...remotes.keys()]) {
        const repo = remotes.has(name) ? githubName(remotes.get(name)!) : '';
        if (repo) return repo;
      }
      return '';
    }
    const up = dirname(here);
    if (up === here) break;
    here = up;
  }
  return '';
}

/** Where developers usually keep their checkouts, most common first. */
export function usualPlaces(home = homedir()) {
  return [
    'Projects', 'projects', 'Code', 'code', 'Developer', 'dev', 'Dev', 'src', 'repos', 'Repos', 'git', 'GitHub', 'workspace',
    join('Documents', 'GitHub'), join('Documents', 'Projects'), join('Documents', 'Code'), join('source', 'repos'),
    join('OneDrive', 'Documents', 'GitHub'), join('OneDrive', 'Documents', 'Projects'),
  ].map((p) => join(home, p));
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function childFolders(root: string) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
      .slice(0, MAX_ENTRIES)
      .map((d) => join(root, d.name));
  } catch {
    return [];
  }
}

/**
 * A copy of this repository already on this computer, in one of the usual places,
 * so Abralo uses the checkout the person works in instead of making another.
 */
export function findLocalCopy(repoName: string, places = usualPlaces()): string | null {
  const repo = parseRepo(repoName);
  if (!repo) return null;
  const short = repo.name.split('/')[1];
  const seen = new Set<string>();
  for (const listed of places) {
    if (!existsSync(listed)) continue;
    // The real name on disk, so "code" and "Code" on Windows are one place.
    let place: string;
    try {
      place = realpathSync.native(listed);
    } catch {
      continue;
    }
    const key = process.platform === 'win32' ? place.toLowerCase() : place;
    if (seen.has(key)) continue;
    seen.add(key);
    // The folder named after the repository is the likely one; look there first.
    const children = childFolders(place).sort((a, b) => Number(same(basename(b), short)) - Number(same(basename(a), short)));
    for (const folder of children) {
      if (!existsSync(join(folder, '.git'))) continue;
      const found = githubRepoOf(folder);
      if (found && same(found, repo.name)) return folder;
    }
  }
  return null;
}

/** The folder new downloads and new projects go in: one the person can see and open themselves. */
function insideTemp(path: string) {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const rel = relative(real(tmpdir()), real(path));
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel);
}
export function projectsHome(home = homedir(), workspaceDir?: string) {
  if (home !== homedir()) return join(home, 'Projects');
  if (process.env.WORKSPACE_PROJECTS_DIR) return process.env.WORKSPACE_PROJECTS_DIR;
  // A throwaway workspace (tests, previews) keeps its projects beside it, never in ~/Projects.
  if (workspaceDir && insideTemp(workspaceDir)) return join(workspaceDir, 'Projects');
  // Tests never make folders in the person's real Projects folder.
  if (process.env.VITEST) return (process.env.WORKSPACE_PROJECTS_DIR = mkdtempSync(join(tmpdir(), 'abralo-test-projects-')));
  return join(home, 'Projects');
}

/** A free folder for a project started from scratch, e.g. ~/Projects/Snake Game. Not created yet. */
export function newProjectFolder(name: string, home = homedir(), workspaceDir?: string) {
  const safe = name.replace(/[<>:"/\\|?*\x00-\x1f]+/g, ' ').replace(/[. ]+$/, '').replace(/\s+/g, ' ').trim() || 'New project';
  const base = projectsHome(home, workspaceDir);
  for (let n = 1; n < 100; n++) {
    const candidate = join(base, n === 1 ? safe : `${safe} ${n}`);
    if (!existsSync(candidate)) return candidate;
  }
  return null;
}

/** A free folder for a fresh copy of a repository: Projects/name, or name 2, name 3… */
export function downloadDestination(repoName: string, home = homedir()) {
  const repo = parseRepo(repoName);
  if (!repo) return null;
  const short = repo.name.split('/')[1];
  const base = projectsHome(home);
  for (let n = 1; n < 100; n++) {
    const candidate = join(base, n === 1 ? short : `${short} ${n}`);
    if (!existsSync(candidate)) return candidate;
  }
  return null;
}
