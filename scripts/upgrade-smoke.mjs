// Installing a new version while the old one is still running: the new one must take over,
// keeping the workspace. Uses a disposable install root, data folder and port, and lays out
// the install the way the installers do (versions/<build>, current.txt, launcher.mjs), so it
// never touches desktop shortcuts or a real Abralo. No provider calls.
// Usage: node scripts/upgrade-smoke.mjs <old package folder> <new package folder>
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const [oldPackage, newPackage] = process.argv.slice(2).map((p) => resolve(p));
if (!oldPackage || !newPackage) throw new Error('Usage: node scripts/upgrade-smoke.mjs <old package> <new package>');
const fixture = mkdtempSync(join(dirname(newPackage), 'abralo-upgrade-'));
const installRoot = join(fixture, 'Programs', 'AgentWorkspace');
const versions = join(installRoot, 'versions');
mkdirSync(versions, { recursive: true });
const port = 43000 + Math.floor(Math.random() * 2000);
const url = `http://127.0.0.1:${port}`;
const env = { ...process.env, WORKSPACE_PORT: String(port), WORKSPACE_DATA_DIR: '', HOME: fixture };
delete env.WORKSPACE_DATA_DIR;
delete env.WORKSPACE_INSTALL_ROOT;
delete env.WORKSPACE_MAINTENANCE_JOB;
let data;
if (process.platform === 'win32') {
  env.LOCALAPPDATA = join(fixture, 'LocalAppData');
  data = join(env.LOCALAPPDATA, 'AgentWorkspace');
} else if (process.platform === 'darwin') data = join(fixture, 'Library', 'Application Support', 'AgentWorkspace');
else {
  env.XDG_DATA_HOME = join(fixture, '.local', 'share');
  data = join(env.XDG_DATA_HOME, 'AgentWorkspace');
}
if (!data.startsWith(join(fixture, ''))) throw new Error('Refusing to use a data folder outside the fixture.');

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function health() {
  try {
    const r = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1500) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}
const node = (root) => join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
// Exactly what the installers do: put the version in place, select it, refresh launcher.mjs.
function install(name) {
  copyFileSync(join(versions, name, 'scripts', 'installed-launcher.mjs'), join(installRoot, 'launcher.mjs'));
  writeFileSync(join(installRoot, 'current.txt'), join(versions, name) + '\n');
}
function launch(name, ...args) {
  return new Promise((done, fail) => {
    const child = spawn(node(join(versions, name)), [join(installRoot, 'launcher.mjs'), '--background', ...args], {
      cwd: installRoot,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (d) => (output += d));
    child.stderr.on('data', (d) => (output += d));
    child.on('error', fail);
    child.on('exit', (code) => done({ code, output }));
  });
}

const checks = [];
const moved = [];
let session = '';
try {
  // The package folders are moved in rather than copied (they are large), and moved back after.
  renameSync(oldPackage, join(versions, 'old'));
  moved.push([join(versions, 'old'), oldPackage]);
  renameSync(newPackage, join(versions, 'new'));
  moved.push([join(versions, 'new'), newPackage]);
  const oldVersion = JSON.parse(readFileSync(join(versions, 'old', 'release.json'), 'utf8')).version;

  install('old');
  const first = await launch('old');
  if (first.code !== 0) throw new Error('Old version did not start: ' + first.output);
  const before = await health();
  if (before?.buildId !== 'old' || before.version !== oldVersion) throw new Error('Old version is not the one running');
  const key = readFileSync(join(data, 'bootstrap.key'), 'utf8').trim();
  const signIn = await fetch(url + '/api/bootstrap', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-workspace-request': '1' },
    body: JSON.stringify({ token: key, name: 'Upgrader' }),
  });
  session = (signIn.headers.get('set-cookie') || '').split(';')[0];
  if (!signIn.ok || !session) throw new Error('Could not sign in to the old version');
  const oldPid = JSON.parse(readFileSync(join(data, 'runtime.json'), 'utf8')).pid;
  checks.push(`old version ${oldVersion} running with a signed-in owner`);

  install('new');
  const switched = await launch('new', '--if-running');
  if (switched.code !== 0) throw new Error('Installer switch-over failed (' + switched.code + ', now running ' + JSON.stringify(await health()) + '): ' + switched.output);
  const after = await health();
  if (after?.buildId !== 'new') throw new Error('The old version is still the one running: ' + JSON.stringify(after));
  try {
    process.kill(oldPid, 0);
    throw new Error('The old service process is still running');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
  checks.push(`installing over a running ${oldVersion} switches to the new version and stops the old process`);

  const workspace = await fetch(url + '/api/workspace', { headers: { cookie: session } });
  if (!workspace.ok || (await workspace.json()).user?.name !== 'Upgrader')
    throw new Error('Workspace or sign-in was not kept across the switch');
  checks.push('the workspace and the browser sign-in survive the switch');

  const again = await launch('new');
  if (again.code !== 0 || (await health())?.buildId !== 'new') throw new Error('Opening the same version again failed');
  checks.push('opening Abralo when the new version already runs just reuses it');

  // Stop it the way a later version will: the handover the new version now answers.
  const handover = await fetch(url + '/api/handover', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-workspace-request': '1' },
    body: JSON.stringify({ key }),
  });
  if (!handover.ok) throw new Error('Handover was refused');
  for (let n = 0; n < 80 && (await health()); n++) await delay(250);
  if (await health()) throw new Error('Handover did not stop the service');
  checks.push('the new version makes way when a later install asks with the workspace key');

  const idle = await launch('new', '--if-running');
  if (idle.code !== 0 || (await health())) throw new Error('--if-running started Abralo when nothing was running');
  checks.push('installing when Abralo is not running starts nothing');
  console.log(JSON.stringify({ status: 'passed', platform: process.platform, checks }, null, 2));
} catch (error) {
  console.log(JSON.stringify({ status: 'failed', checks, error: String(error?.stack || error) }, null, 2));
  process.exitCode = 1;
} finally {
  try {
    const runtime = JSON.parse(readFileSync(join(data, 'runtime.json'), 'utf8'));
    if ((await health()) && runtime.port === port) process.kill(runtime.pid);
  } catch {}
  await delay(1500);
  let restored = true;
  for (const [from, to] of moved.reverse()) {
    let done = false;
    for (let n = 0; n < 20 && !done; n++) {
      try {
        renameSync(from, to);
        done = true;
      } catch {
        await delay(500);
      }
    }
    restored &&= done;
  }
  // Never delete a package that could not be moved back.
  if (restored) rmSync(fixture, { recursive: true, force: true, maxRetries: 5 });
  else console.error('A package is still inside ' + fixture + '; move it back by hand.');
}
