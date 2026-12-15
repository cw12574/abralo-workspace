import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  openSync,
  closeSync,
  renameSync,
  statSync,
  rmSync,
  realpathSync,
} from 'node:fs';
import { resolve, dirname, join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { request as httpRequest } from 'node:http';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const data =
  process.env.WORKSPACE_DATA_DIR ||
  join(
    process.platform === 'win32'
      ? process.env.LOCALAPPDATA
      : process.platform === 'darwin'
        ? join(homedir(), 'Library', 'Application Support')
        : process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'),
    'AgentWorkspace',
  );
mkdirSync(data, { recursive: true, mode: 0o700 });
const canonicalDataDirectory = realpathSync(data);
const dataDirectoryId = createHash('sha256')
  .update(process.platform === 'win32' ? canonicalDataDirectory.toLowerCase() : canonicalDataDirectory)
  .digest('hex');
const buildId = basename(root);
const port = Number(process.env.WORKSPACE_PORT || 4317),
  url = `http://127.0.0.1:${port}`;
// A fresh connection for every request. fetch keeps connections open, and on Windows Node
// crashes when the service at the other end of a kept connection is stopped.
function call(method, path, body, timeout = 1500) {
  return new Promise((done) => {
    const req = httpRequest(
      url + path,
      {
        method,
        agent: false,
        timeout,
        headers: body
          ? { 'content-type': 'application/json', 'x-workspace-request': '1', connection: 'close' }
          : { connection: 'close' },
      },
      (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (d) => (text += d));
        res.on('end', () => done({ status: res.statusCode, text }));
        res.on('error', () => done(null));
      },
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null));
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
async function health() {
  const r = await call('GET', '/api/health');
  if (!r) return null;
  if (r.status !== 200) return { occupied: true };
  try {
    return JSON.parse(r.text);
  } catch {
    return { occupied: true };
  }
}
function matchesWorkspace(h) {
  return (
    h?.product === 'agent-workspace' &&
    h.ok === true &&
    h.buildId === buildId &&
    h.dataDirectoryId === dataDirectoryId
  );
}
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
};
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
// After installing a new version, the old one is often still running: it outlives its
// browser tab and starts at sign-in. If it is this same workspace from this installation,
// ask it to make way (or, for versions before 1.0.4, stop its recorded process), so the
// version just installed opens instead of the launcher refusing and nothing happening.
async function replaceOlder(running) {
  if (
    !process.env.WORKSPACE_INSTALL_ROOT ||
    running?.product !== 'agent-workspace' ||
    running.dataDirectoryId !== dataDirectoryId ||
    running.buildId === buildId ||
    running.maintenanceJob
  )
    return false;
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(join(data, 'runtime.json'), 'utf8'));
  } catch {}
  const key = readFileSync(join(data, 'bootstrap.key'), 'utf8').trim();
  const asked = (await call('POST', '/api/handover', { key }, 5000))?.status === 200;
  if (!asked) {
    // Only the process this workspace recorded for this port, and only while it is the
    // one answering with this workspace's identity and version.
    if (
      !Number.isInteger(recorded?.pid) ||
      recorded.pid <= 0 ||
      recorded.pid === process.pid ||
      recorded.port !== port ||
      recorded.version !== running.version
    )
      return false;
    try {
      process.kill(recorded.pid, 'SIGTERM');
    } catch (error) {
      if (error?.code !== 'ESRCH') return false;
    }
  }
  // A clean stop finishes within 15 seconds; wait a little longer for the port and process.
  for (let n = 0; n < 120; n++) {
    if (!(await health()) && !(Number.isInteger(recorded?.pid) && alive(recorded.pid))) return true;
    await delay(250);
  }
  return !(await health());
}
let current = await health();
// The installer uses --if-running after an upgrade: switch over only if Abralo was running.
const wasRunning = !!current;
if (current && !matchesWorkspace(current) && (await replaceOlder(current))) current = await health();
if (!wasRunning && process.argv.includes('--if-running')) process.exit(0);
if (current && !matchesWorkspace(current)) {
  throw new Error(
    `A different Workspace build or data directory is already using port ${port}. It was left running. Stop it before opening this workspace; no new workspace was started.`,
  );
}
// A service that is still starting (another launcher, or a sign-in shortcut) owns the
// workspace: wait for it rather than starting a second copy.
const starting = () => {
  try {
    const held = JSON.parse(readFileSync(join(data, 'service.lock'), 'utf8'));
    return Number.isInteger(held.pid) && alive(held.pid) && Date.now() - Date.parse(held.startedAt) < 5 * 60_000
      ? held.pid
      : undefined;
  } catch {
    return undefined;
  }
};
const log = join(data, 'service.log');
// Just after sign-in a computer can be busy for minutes; give up only if the service
// process has gone, or after five minutes. When waiting on another copy, that copy may
// in fact be shutting down (Abralo reopened just after it was closed): if it goes away
// without serving, return false so this launcher starts a fresh one.
async function waitForService(pid, another = false) {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    current = await health();
    if (matchesWorkspace(current)) return true;
    if (current)
      throw new Error(
        `Port ${port} answered with a different Workspace build or data directory. The launcher did not open it.`,
      );
    if (!alive(pid) && !starting()) {
      if (another) return false;
      throw new Error('Workspace stopped while starting. See ' + log);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Workspace did not start within five minutes. See ' + log);
}
const already = !current && starting();
const ready = already ? await waitForService(already, true) : !!current;
if (!ready) {
  if (existsSync(log) && statSync(log).size > 2 * 1024 * 1024) {
    rmSync(join(data, 'service.previous.log'), { force: true });
    renameSync(log, join(data, 'service.previous.log'));
  }
  const fd = openSync(log, 'a');
  const child = spawn(process.execPath, [join(root, 'dist/service/apps/service/src/main.js')], {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
    env: { ...process.env, WORKSPACE_BUILD_ID: buildId },
  });
  child.unref();
  closeSync(fd);
  await waitForService(child.pid);
}
if (!process.argv.includes('--background')) {
  const token = readFileSync(join(data, 'bootstrap.key'), 'utf8').trim();
  const target = url + '/#setup=' + encodeURIComponent(token);
  const command =
    process.platform === 'win32'
      ? 'rundll32.exe'
      : process.platform === 'darwin'
        ? 'open'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['url.dll,FileProtocolHandler', target] : [target];
  spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}
