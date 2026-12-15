import { dataDirectory, openBrowser } from '../../../packages/host/src/index.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireServiceLock } from './startup-lock.js';
// A timestamped start-up timeline, so a slow start shows where the time went.
const mark = (step: string) =>
  console.log(`[startup ${new Date().toISOString()} +${Math.round(process.uptime() * 1000)}ms] ${step}`);
mark('process started');
const data = dataDirectory();
mkdirSync(data, { recursive: true, mode: 0o700 });
const host = process.env.WORKSPACE_HOST || '127.0.0.1';
if (
  host !== '127.0.0.1' &&
  host !== 'localhost' &&
  !process.env.WORKSPACE_PUBLIC_URL?.startsWith('https://')
)
  throw new Error(
    'Remote binding requires an authenticated HTTPS reverse proxy and WORKSPACE_PUBLIC_URL.',
  );
const port = Number(process.env.WORKSPACE_PORT || 4317);
// Before anything touches the database: a second copy must not mark the running
// copy's tasks as interrupted on its way to failing on the port.
const serving = async () => {
  try {
    await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
};
if (!(await acquireServiceLock(data, serving))) {
  mark('another Abralo service already owns this workspace; this copy is exiting');
  process.exit(0);
}
// Unlocking the key vault starts PowerShell on Windows; do it while the code loads.
const { Vault } = await import('./vault.js');
void Vault.open(data).then(
  () => mark('key vault unlocked'),
  () => {},
);
const [{ Store }, { createApp }, { releaseIdleTaskFolders }, { prepareStartupCompaction }, { APP_VERSION }] =
  await Promise.all([
    import('./store.js'),
    import('./app.js'),
    import('./task-context.js'),
    import('./maintenance-startup.js'),
    import('./version.js'),
  ]);
mark('code loaded');
await prepareStartupCompaction(process.cwd(), data, process.env.WORKSPACE_INSTALL_ROOT, process.env.WORKSPACE_MAINTENANCE_JOB);
const store = new Store(data);
mark('database opened');
let exiting = false;
let listening = false;
const shutdown = async (): Promise<void> => {
  if (exiting) return;
  exiting = true;
  const deadline = setTimeout(() => process.exit(1), 15000);
  deadline.unref();
  app.server.closeAllConnections();
  try { await app.close(); process.exit(0); }
  catch (error) { console.error('Workspace shutdown failed:', error); process.exit(1); }
};
const { app, supervisor } = await createApp(store, {
  providerUpdates: true,
  onHandover: () => {
    mark('a newer Abralo asked this one to make way; stopping');
    void shutdown();
  },
  maintenance: process.env.WORKSPACE_INSTALL_ROOT ? {
    root: process.cwd(), installRoot: process.env.WORKSPACE_INSTALL_ROOT, shutdown, isReady: () => listening,
  } : undefined,
});
mark('services ready');
const address = await app.listen({ host, port });
supervisor.origin = `http://127.0.0.1:${(app.server.address() as any).port}`;
listening = true;
writeFileSync(
  join(store.dir, 'runtime.json'),
  JSON.stringify({ pid: process.pid, port: (app.server.address() as any).port, version: APP_VERSION }),
  { mode: 0o600 },
);
mark('listening');
console.log(`Workspace is listening at ${address}`);
void supervisor.dispatch();
// Tidy worktrees left by finished tasks; anything holding changes or commits stays.
setTimeout(() => void releaseIdleTaskFolders(store).catch(() => {}), 20000).unref();
if (process.argv.includes('--open')) openBrowser(`${address}/#setup=${store.bootstrapToken}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, () => {
    void shutdown();
  });
