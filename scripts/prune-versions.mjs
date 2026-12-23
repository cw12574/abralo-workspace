// Removes installed versions other than the current one and the one before it.
// Usage: node prune-versions.mjs <installRoot> <currentRoot> [previousRoot]
// Never fails an install: anything that cannot be removed (in use, unexpected)
// is left in place and reported.
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const normalize = (p) => {
  const full = resolve(p);
  return process.platform === 'win32' ? full.toLowerCase() : full;
};
const real = (p) => {
  try {
    return normalize(realpathSync(p));
  } catch {
    return normalize(p);
  }
};

export function defaultDataDirectory(env = process.env) {
  if (env.WORKSPACE_DATA_DIR) return env.WORKSPACE_DATA_DIR;
  const base =
    process.platform === 'win32'
      ? env.LOCALAPPDATA
      : process.platform === 'darwin'
        ? join(homedir(), 'Library/Application Support')
        : env.XDG_DATA_HOME || join(homedir(), '.local/share');
  return join(base, 'AgentWorkspace');
}

// Versions an in-app update is still using must never be removed.
function maintenanceRoots(data) {
  const lock = join(data, 'maintenance', 'active.json');
  if (!existsSync(lock)) return { pending: false, roots: [] };
  try {
    const { id } = JSON.parse(readFileSync(lock, 'utf8'));
    if (!/^[a-f0-9-]{36}$/.test(id)) return { pending: true, roots: [] };
    const job = JSON.parse(readFileSync(join(data, 'maintenance', id, 'job.json'), 'utf8'));
    return {
      pending: true,
      roots: [job.previous?.root, job.candidate?.root].filter((r) => typeof r === 'string'),
    };
  } catch {
    return { pending: true, roots: [] };
  }
}

export function pruneVersions({ installRoot, current, previous, data = defaultDataDirectory() }) {
  const result = { removed: [], kept: [], failed: [], skipped: null };
  const versions = join(installRoot, 'versions');
  if (!existsSync(versions)) return result;
  const versionsReal = real(versions);
  const keep = new Set([current, previous].filter(Boolean).map(real));
  if (dirname(real(current)) !== versionsReal) {
    result.skipped = 'The current version is outside this installation.';
    return result;
  }
  const maintenance = maintenanceRoots(data);
  // An update in progress (or one needing recovery) may depend on any version.
  if (maintenance.pending && maintenance.roots.length === 0) {
    result.skipped = 'An update is pending, so no versions were removed.';
    return result;
  }
  for (const root of maintenance.roots) keep.add(real(root));
  for (const entry of readdirSync(versions)) {
    const path = join(versions, entry);
    let stats;
    try {
      stats = statSync(path);
    } catch {
      continue;
    }
    if (!stats.isDirectory()) continue;
    if (keep.has(real(path))) {
      result.kept.push(path);
      continue;
    }
    // Only remove folders that look like an installed Abralo version.
    if (!existsSync(join(path, 'release.json')) && !existsSync(join(path, 'package.json')))
      continue;
    try {
      rmSync(path, { recursive: true, force: true, maxRetries: 2 });
      result.removed.push(path);
    } catch (error) {
      result.failed.push({ path, error: error.message });
    }
  }
  return result;
}

if (process.argv[1] && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {
  const [installRoot, current, previous] = process.argv.slice(2);
  try {
    if (!installRoot || !current) throw new Error('Pass the install root and the current version.');
    const result = pruneVersions({ installRoot, current, previous: previous || undefined });
    if (result.skipped) console.log(`Kept older versions: ${result.skipped}`);
    if (result.removed.length)
      console.log(
        `Removed ${result.removed.length} older version${result.removed.length === 1 ? '' : 's'}.`,
      );
    for (const failure of result.failed)
      console.log(
        `Could not remove ${failure.path} (it may be in use). It will be tried again next update.`,
      );
  } catch (error) {
    console.log(`Kept older versions: ${error.message}`);
  }
}
