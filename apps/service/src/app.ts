import { ProviderUpdates } from './provider-updates.js';
import { Friends, type FriendsOptions } from './friends.js';
import { Phones, remoteBlocked, type PhonesOptions } from './phones.js';
import { FounderContact } from './founder-contact.js';
import { KeepAwake } from './keep-awake.js';
import { Keys, type KeysOptions } from './keys.js';
import {
  assertProviderUsable,
  defaultProvider,
  rememberFirstProvider,
  saveDefaultProvider,
  registerProviderStatus,
} from './provider-default.js';
import { RECOMMENDED_MODEL } from './model-catalogue.js';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import staticFiles from '@fastify/static';
import {
  createReadStream,
  existsSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { platform } from 'node:os';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  Store,
  ApiError,
  uid,
  now,
  hash,
  passwordHash,
  verifyPassword,
  visibleMessageSql,
} from './store.js';
import { Supervisor } from './supervisor.js';
import { MessageBranches } from './message-branches.js';
import { attention, isMarkedUnread, markUnread } from './attention.js';
import { WorkspaceAccess } from './workspace-access.js';
import { releaseIdleTaskFolders } from './task-context.js';
import { Routines } from './routines.js';
import { EmployeeInput, Harness, SendMessage } from '../../../packages/contracts/src/index.js';
import { runSummary, summaryEvent } from '../../../packages/contracts/src/activity-summary.js';
import { ensureDirectory, execFileAsync, killTree, launch } from '../../../packages/host/src/index.js';
import { ProviderKeys, type KeyHarness } from './provider-keys.js';
import { CodexAdapter } from './adapters/codex.js';
import { registerWorkspaceTools } from './workspace-tools.js';
import { registerNotifications } from './notifications.js';
import { ConnectionBroker, registerConnectionRoutes } from './connections.js';
import { registerOperations } from './operations.js';
import { quotaForecasts } from './usage.js';
import { createMaintenance, type MaintenanceConfig } from './maintenance.js';
import { registerEmployeeOrderRoutes } from './employee-order.js';
import { ProjectCreate, createProject, delegatesToAnyone, listProjects, registerProjectRoutes } from './projects.js';
import { registerOrganizationRoutes } from './organization.js';
import { ComputerUse } from './computer-use.js';
import type { GitHubRepos } from './github-repos.js';
import { APP_VERSION } from './version.js';
export async function createApp(
  store: Store,
  options: { providerUpdates?: boolean; supervisor?: Supervisor; staticRoot?: string; maintenance?: MaintenanceConfig; friends?: FriendsOptions; keys?: KeysOptions; phones?: Partial<PhonesOptions>; github?: GitHubRepos; onHandover?: () => void; founderContact?: { url?: string; fetch?: typeof fetch } } = {},
) {
  const app = Fastify({ logger: false, bodyLimit: 200000, trustProxy: false });
  const canonicalDataDirectory = realpathSync(store.dir);
  const dataDirectoryId = createHash('sha256')
    .update(platform() === 'win32' ? canonicalDataDirectory.toLowerCase() : canonicalDataDirectory)
    .digest('hex');
  const buildId = process.env.WORKSPACE_BUILD_ID || 'unmanaged';
  const supervisor = options.supervisor || new Supervisor(store);
  // Your phone: Abralo through an encrypted tunnel (phones.ts).
  const phones = new Phones(store, {
    ...options.phones,
    origin: () => options.phones?.origin?.() || supervisor.origin,
  });
  registerProviderStatus(() => supervisor.catalogue.snapshot());
  const providerKeys = new ProviderKeys(store);
  await providerKeys.load();
  supervisor.useProviderKeys?.(providerKeys);
  const maintenance = createMaintenance(store, supervisor, options.maintenance);
  supervisor.approvalActions.set('maintenance', async (data, decision) => {
    if (store.user(decision.user_id)?.role !== 'owner')
      throw new ApiError(403, 'Owner access required.');
    return maintenance.execute(data.detail.jobId);
  });
  const routines = new Routines(store, supervisor);
  const access = new WorkspaceAccess(store);
  supervisor.access = access;
  supervisor.approvalActions.set('workspace_access', async (data, decision, resolution) => {
    const { type, employeeId, target } = data.detail;
    if (!store.canUseEmployee(decision.user_id, employeeId))
      throw new ApiError(403, 'Employee access is no longer available.');
    // Grants last for everyone who uses this agent, so only its owner may give them.
    if (store.employee(employeeId)?.ownerId !== decision.user_id)
      throw new ApiError(403, "Only the agent's owner can give it access to folders and repositories.");
    const chosen = target || (type === 'directory' ? resolution.path : resolution.repo);
    const grant =
      type === 'directory'
        ? await access.grantFolder(employeeId, decision.user_id, chosen)
        : await access.grantRepo(employeeId, decision.user_id, chosen);
    store.emit('workspace.changed', null, {}, decision.user_id);
    return grant;
  });
  supervisor.resumeTask = (userId, run, key, continuation, steer) =>
    broker.resumeWaitingTask(
      { id: key, owner_id: userId },
      {
        employeeId: run.employee_id,
        conversationId: run.conversation_id,
        requestMessageId: run.message_id,
        runId: run.id,
        continuation,
      },
      key,
      steer,
    );
  const ownEmployee = (req: any) => {
    const e = store.employee(req.params.id);
    if (!e || e.ownerId !== user(req).id) throw new ApiError(403, 'Employee is unavailable.');
    return e;
  };
  app.get('/api/employees/:id/access', async (req) => access.list(ownEmployee(req).id));
  app.delete('/api/employees/:id/access/:grant', async (req) => {
    access.revoke(user(req).id, ownEmployee(req).id, (req.params as any).grant);
    return { ok: true };
  });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: 25 * 1024 * 1024, files: 1 } });
  const authAttempts = new Map<string, { count: number; until: number }>();
  // The Vite dev server's origin is trusted only when running from source, never in a build.
  const devOrigin = import.meta.url.endsWith('.ts') ? 'http://127.0.0.1:5178' : undefined;
  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req, reply) => {
    const configured = process.env.WORKSPACE_PUBLIC_URL;
    const allowed = new Set([
      '127.0.0.1',
      'localhost',
      '[::1]',
      ...(configured ? [new URL(configured).hostname] : []),
    ]);
    const hostname = new URL(`http://${req.headers.host || 'invalid'}`).hostname;
    if (!allowed.has(hostname)) throw new ApiError(403, 'Host is not configured.');
    if (supervisor.maintenanceReadonly && !['GET', 'HEAD'].includes(req.method))
      throw new ApiError(503, 'Workspace restart is being verified. Please retry shortly.');
    const origin = req.headers.origin;
    if (origin) {
      const u = new URL(origin);
      if (
        !allowed.has(u.hostname) ||
        (u.host !== req.headers.host && origin !== configured && origin !== devOrigin)
      )
        throw new ApiError(403, 'Origin is not allowed.');
    }
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      req.url.startsWith('/api/') &&
      req.headers['x-workspace-request'] !== '1'
    )
      throw new ApiError(403, 'Missing request header.');
    // A paired phone, through the tunnel: it acts as the owner who paired it, never via cookies.
    let user: any;
    if (req.headers['x-abralo-remote'] !== undefined) {
      const phone = phones.remote(req.headers);
      if (!phone) throw new ApiError(401, 'This device is no longer connected to Abralo.');
      if (remoteBlocked(req.method, req.url))
        throw new ApiError(403, 'Not available here. Use Abralo on the computer it runs on.');
      user = store.user(phone.user_id);
      (req as any).phone = phone.id;
    } else user = store.session(req.cookies.workspace || '');
    // A removed teammate keeps their name on what they wrote, and nothing else.
    if (user?.role === 'removed') user = null;
    (req as any).user = user || null;
    if (
      req.url.startsWith('/api/') &&
      ![
        '/api/health',
        '/api/handover',
        '/api/bootstrap',
        '/api/local-session',
        '/api/login',
        '/api/invite/accept',
      ].includes(req.url.split('?')[0]) &&
      !user
    )
      throw new ApiError(401, 'Open Workspace from its launcher or sign in.');
    if (
      ['/api/bootstrap', '/api/local-session', '/api/login', '/api/invite/accept'].includes(
        req.url.split('?')[0],
      )
    ) {
      const key = req.ip;
      const v = authAttempts.get(key);
      if (v && v.until > Date.now() && v.count >= 20)
        throw new ApiError(429, 'Too many attempts. Try again in a minute.');
      authAttempts.set(key, {
        count: v && v.until > Date.now() ? v.count + 1 : 1,
        until: Date.now() + 60000,
      });
    }
  });
  app.addHook('onSend', async (_req, reply) => {
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
      .header('X-Frame-Options', 'DENY');
  });
  app.setErrorHandler((error: any, _req, reply) => {
    const status = error instanceof z.ZodError ? 400 : error.statusCode || 500;
    reply.code(status).send({
      error: status === 500 ? 'The operation failed. Check workspace diagnostics.' : error.message,
    });
    if (status === 500) console.error(error.stack || error);
  });
  const user = (req: any) => req.user as { id: string; name: string; role: string };
  const owner = (req: any) => {
    if (user(req).role !== 'owner')
      throw new ApiError(403, 'Only the workspace owner can do this.');
    return user(req);
  };
  const purgeConversation = (id: string) => {
    const paths = store
      .all('SELECT path FROM attachments WHERE conversation_id=?', id)
      .map((attachment: any) => attachment.path as string);
    store.run(
      "DELETE FROM settings WHERE key IN (SELECT 'delegation.lineage.' || id FROM messages WHERE conversation_id=?) OR key IN (SELECT 'run.lineage.' || id FROM runs WHERE conversation_id=?)",
      id,
      id,
    );
    store.run(
      'DELETE FROM inbox WHERE message_id IN (SELECT id FROM messages WHERE conversation_id=?)',
      id,
    );
    store.run(
      'DELETE FROM operations WHERE message_id IN (SELECT id FROM messages WHERE conversation_id=?)',
      id,
    );
    store.run(
      'DELETE FROM outbox WHERE message_id IN (SELECT id FROM messages WHERE conversation_id=?)',
      id,
    );
    store.run(
      'DELETE FROM activities WHERE run_id IN (SELECT id FROM runs WHERE conversation_id=?)',
      id,
    );
    store.run(
      'DELETE FROM decisions WHERE run_id IN (SELECT id FROM runs WHERE conversation_id=?)',
      id,
    );
    store.run(
      'DELETE FROM native_sessions WHERE context_key IN (SELECT context_key FROM runs WHERE conversation_id=?)',
      id,
    );
    store.run('DELETE FROM runs WHERE conversation_id=?', id);
    store.run('DELETE FROM connection_actions WHERE conversation_id=?', id);
    store.run('DELETE FROM schedules WHERE conversation_id=?', id);
    store.run('DELETE FROM drafts WHERE conversation_id=?', id);
    store.run(
      "DELETE FROM memory_fts WHERE id IN (SELECT id FROM memories WHERE conversation_id=? AND scope='conversation')",
      id,
    );
    store.run("DELETE FROM memories WHERE conversation_id=? AND scope='conversation'", id);
    store.run('DELETE FROM messages WHERE conversation_id=?', id);
    store.run('DELETE FROM attachments WHERE conversation_id=?', id);
    store.run('DELETE FROM events WHERE conversation_id=?', id);
    store.run('DELETE FROM members WHERE conversation_id=?', id);

    store.run('DELETE FROM conversations WHERE id=?', id);
    return { paths };
  };
  const canonicalFolder = (path: string) => {
    try {
      // Native resolution also expands Windows short names (RUNNER~1), so one folder
      // has one stored path, matching how task worktrees resolve it.
      const canonical = realpathSync.native(path);
      if (!statSync(canonical).isDirectory()) throw new Error();
      return canonical;
    } catch {
      throw new ApiError(400, 'Choose an existing folder on this computer.');
    }
  };
  app.post('/api/folders/pick', async (req) => {
    owner(req);
    let path = '';
    try {
      if (platform() === 'win32') {
        const script = String.raw`
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;

[Flags]
public enum FolderDialogOptions : uint {
  PickFolders = 0x00000020, ForceFileSystem = 0x00000040, PathMustExist = 0x00000800
}

[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
public struct FolderFilterSpec { public string Name; public string Spec; }

[ComImport, Guid("D57C7288-D4AD-4768-BE02-9D969532D960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IFolderOpenDialog {
  [PreserveSig] int Show(IntPtr owner);
  [PreserveSig] int SetFileTypes(uint count, [MarshalAs(UnmanagedType.LPArray)] FolderFilterSpec[] types);
  [PreserveSig] int SetFileTypeIndex(uint index);
  [PreserveSig] int GetFileTypeIndex(out uint index);
  [PreserveSig] int Advise(IntPtr events, out uint cookie);
  [PreserveSig] int Unadvise(uint cookie);
  [PreserveSig] int SetOptions(FolderDialogOptions options);
  [PreserveSig] int GetOptions(out FolderDialogOptions options);
  [PreserveSig] int SetDefaultFolder(IShellFolderItem item);
  [PreserveSig] int SetFolder(IShellFolderItem item);
  [PreserveSig] int GetFolder(out IShellFolderItem item);
  [PreserveSig] int GetCurrentSelection(out IShellFolderItem item);
  [PreserveSig] int SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
  [PreserveSig] int GetFileName(out IntPtr name);
  [PreserveSig] int SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
  [PreserveSig] int SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
  [PreserveSig] int SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string text);
  [PreserveSig] int GetResult(out IShellFolderItem item);
  [PreserveSig] int AddPlace(IShellFolderItem item, uint alignment);
  [PreserveSig] int SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string extension);
  [PreserveSig] int Close(int result);
  [PreserveSig] int SetClientGuid(ref Guid guid);
  [PreserveSig] int ClearClientData();
  [PreserveSig] int SetFilter(IntPtr filter);
  [PreserveSig] int GetResults(out IntPtr results);
  [PreserveSig] int GetSelectedItems(out IntPtr items);
}

[ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IShellFolderItem {
  [PreserveSig] int BindToHandler(IntPtr bindContext, ref Guid handler, ref Guid iid, out IntPtr result);
  [PreserveSig] int GetParent(out IShellFolderItem parent);
  [PreserveSig] int GetDisplayName(uint nameType, out IntPtr name);
  [PreserveSig] int GetAttributes(uint mask, out uint attributes);
  [PreserveSig] int Compare(IShellFolderItem item, uint hint, out int order);
}

public static class NativeFolderPicker {
  private delegate bool WindowVisitor(IntPtr window, IntPtr state);
  [DllImport("user32.dll")] private static extern bool EnumWindows(WindowVisitor visitor, IntPtr state);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr window, System.Text.StringBuilder text, int maxCount);
  [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] private static extern bool SetWindowPos(IntPtr window, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr window);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("ole32.dll")] public static extern int CoInitializeEx(IntPtr reserved, uint flags);
  [DllImport("ole32.dll")] public static extern void CoUninitialize();
  private static readonly IntPtr TopMost = new IntPtr(-1);
  private static readonly IntPtr NotTopMost = new IntPtr(-2);
  private const uint PositionFlags = 0x0002 | 0x0001 | 0x0040;
  private static System.Threading.Timer monitor;
  private static void RaisePicker() {
    EnumWindows((window, state) => {
      if (!IsWindowVisible(window)) return true;
      var title = new System.Text.StringBuilder(256);
      GetWindowText(window, title, title.Capacity);
      if (title.ToString() == "Choose a working folder") {
        SetWindowPos(window, TopMost, 0, 0, 0, 0, PositionFlags);
        SetForegroundWindow(window);
        return false;
      }
      return true;
    }, IntPtr.Zero);
  }
  public static string Pick() {
    int initialized = CoInitializeEx(IntPtr.Zero, 2);
    IFolderOpenDialog dialog = null;
    IShellFolderItem item = null;
    try {
      if (initialized < 0) Marshal.ThrowExceptionForHR(initialized);
      dialog = (IFolderOpenDialog)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("DC1C5A9C-E88A-4DDE-A5A1-60F82A20AEF7")));
      FolderDialogOptions options = FolderDialogOptions.PickFolders | FolderDialogOptions.ForceFileSystem | FolderDialogOptions.PathMustExist;
      Marshal.ThrowExceptionForHR(dialog.SetOptions(options));
      Marshal.ThrowExceptionForHR(dialog.SetTitle("Choose a working folder"));
      monitor = new System.Threading.Timer(_ => RaisePicker(), null, 0, 100);
      int result = dialog.Show(GetForegroundWindow());
      monitor.Dispose();
      monitor = null;
      EnumWindows((window, state) => {
        var title = new System.Text.StringBuilder(256);
        GetWindowText(window, title, title.Capacity);
        if (title.ToString() == "Choose a working folder") SetWindowPos(window, NotTopMost, 0, 0, 0, 0, PositionFlags);
        return true;
      }, IntPtr.Zero);
      if (result == unchecked((int)0x800704C7)) return null;
      Marshal.ThrowExceptionForHR(result);
      Marshal.ThrowExceptionForHR(dialog.GetResult(out item));
      IntPtr name = IntPtr.Zero;
      Marshal.ThrowExceptionForHR(item.GetDisplayName(0x80058000, out name));
      try { return Marshal.PtrToStringUni(name); }
      finally { Marshal.FreeCoTaskMem(name); }
    } finally {
      if (monitor != null) { monitor.Dispose(); monitor = null; }
      if (item != null) Marshal.FinalReleaseComObject(item);
      if (dialog != null) Marshal.FinalReleaseComObject(dialog);
      if (initialized >= 0) CoUninitialize();
    }
  }
}
'@
Add-Type -TypeDefinition $source
$selected = [NativeFolderPicker]::Pick()
if ($selected) { [Console]::WriteLine($selected) }
`;
        const result = await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-STA', '-Command', script],
          { windowsHide: true, timeout: 300000, maxBuffer: 4096 },
        );
        path = result.stdout.trim();
      } else if (platform() === 'darwin') {
        const result = await execFileAsync(
          'osascript',
          ['-e', 'POSIX path of (choose folder with prompt "Choose a working folder")'],
          { timeout: 300000, maxBuffer: 4096 },
        );
        path = result.stdout.trim();
      } else {
        const result = await execFileAsync(
          'zenity',
          ['--file-selection', '--directory', '--title=Choose a working folder'],
          { timeout: 300000, maxBuffer: 4096 },
        );
        path = result.stdout.trim();
      }
    } catch (error: any) {
      if ((platform() !== 'win32' && error.code === 1) || error.code === 130)
        return { cancelled: true };
      const detail = String(error.stderr || error.message || '')
        .trim()
        .slice(0, 240);
      throw new ApiError(
        501,
        detail
          ? `The folder picker failed to open: ${detail}`
          : 'The folder picker is unavailable.',
      );
    }
    if (!path) return { cancelled: true };
    path = canonicalFolder(path);
    return { path, name: basename(path) || path };
  });
  app.get('/api/conversations/:id/working-folder', async (req) => {
    owner(req);
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    const path = store.setting('conversation.workingFolder.' + id);
    return { path, name: path ? basename(path) || path : null };
  });
  app.put('/api/conversations/:id/working-folder', async (req) => {
    owner(req);
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    const { path } = z.object({ path: z.string().max(2000).nullable() }).parse(req.body);
    const canonical = path ? canonicalFolder(path) : null;
    store.set('conversation.workingFolder.' + id, canonical);
    return { path: canonical, name: canonical ? basename(canonical) || canonical : null };
  });
  const setSession = (reply: any, id: string) =>
    reply.setCookie('workspace', store.newSession(id), {
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
      secure: !!process.env.WORKSPACE_PUBLIC_URL?.startsWith('https:'),
      maxAge: 30 * 86400,
    });
  app.get('/api/health', async () => ({
    ok: true,
    product: 'agent-workspace',
    version: APP_VERSION,
    buildId,
    dataDirectoryId,
    maintenanceJob: process.env.WORKSPACE_MAINTENANCE_JOB || null,
    setup: !store.one('SELECT id FROM humans LIMIT 1'),
  }));
  // A newer Abralo installed on this computer asks the running one to make way for it.
  // Only something that can read this workspace's own key file can ask.
  app.post('/api/handover', async (req) => {
    const { key } = z.object({ key: z.string().min(1).max(200) }).parse(req.body);
    if (!options.onHandover || hash(key) !== hash(store.bootstrapToken))
      throw new ApiError(403, 'Only Abralo on this computer can do that.');
    setTimeout(() => options.onHandover?.(), 100).unref();
    return { ok: true };
  });
  app.post('/api/bootstrap', async (req, reply) => {
    const { token, name } = z
      .object({ token: z.string(), name: z.string().max(80).default('You') })
      .parse(req.body);
    if (hash(token) !== hash(store.bootstrapToken))
      throw new ApiError(403, 'Use the Workspace launcher to open this device.');
    let u = store.one("SELECT id,name,role FROM humans WHERE role='owner' LIMIT 1");
    if (!u) u = store.createOwner(name);
    setSession(reply, u.id);
    return u;
  });
  app.post('/api/local-session', async (req, reply) => {
    const host = new URL(`http://${req.headers.host || 'invalid'}`).hostname;
    if (
      process.env.WORKSPACE_PUBLIC_URL ||
      !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)
    )
      throw new ApiError(403, 'Use the workspace invitation or sign in.');
    let localOwner = store.one("SELECT id,name,role FROM humans WHERE role='owner' LIMIT 1");
    if (!localOwner) localOwner = store.createOwner('You');
    setSession(reply, localOwner.id);
    return localOwner;
  });
  app.post('/api/login', async (req, reply) => {
    const body = z.object({ name: z.string(), password: z.string() }).parse(req.body);
    const u = store.one('SELECT * FROM humans WHERE lower(name)=lower(?)', body.name);
    if (!u?.password || !verifyPassword(body.password, u.password))
      throw new ApiError(401, 'Name or password did not match.');
    setSession(reply, u.id);
    return store.user(u.id);
  });
  app.post('/api/logout', async (req, reply) => {
    store.run('DELETE FROM sessions WHERE token_hash=?', hash(req.cookies.workspace || ''));
    reply.clearCookie('workspace', { path: '/' });
    return { ok: true };
  });
  app.get('/api/workspace', async (req) => {
    const u = user(req);
    const { counts: needs, readable } = attention(store, u.id, (action) =>
      broker.actions.isDismissed(action),
    );
    const conversations = store
      .all(
        "SELECT c.* FROM conversations c JOIN members m ON m.conversation_id=c.id WHERE m.user_id=? AND c.kind IN ('dm','human_dm') ORDER BY c.created_at",
        u.id,
      )
      .map((c) => ({
        id: c.id,
        name: c.name,
        kind: c.kind,
        employeeId: c.employee_id,
        createdAt: c.created_at,
        unread: needs.get(c.id) || 0,
        // The other person in a direct message between people.
        ...(c.kind === 'human_dm'
          ? { personId: store.one('SELECT user_id FROM members WHERE conversation_id=? AND user_id<>? LIMIT 1', c.id, u.id)?.user_id }
          : {}),
      }));
    const availableEmployees = store
      .all(
        'SELECT data FROM employees WHERE owner_id=? OR id IN (SELECT employee_id FROM employee_grants WHERE user_id=?)',
        u.id,
        u.id,
      )
      .map((e) => {
        const value = JSON.parse(e.data);
        value.working = !!store.one(
          "SELECT 1 FROM runs r JOIN members m ON m.conversation_id=r.conversation_id AND m.user_id=? WHERE r.employee_id=? AND r.state IN ('accepted','dispatching','running','cancelling')",
          u.id,
          value.id,
        );
        value.nextScheduledAt =
          store.one(
            'SELECT MIN(next_at) at FROM schedules WHERE employee_id=? AND user_id=? AND enabled=1',
            value.id,
            u.id,
          )?.at || null;
        const recent = store.one(
          "SELECT r.conversation_id,r.thread_id,r.state,c.name FROM runs r JOIN conversations c ON c.id=r.conversation_id JOIN members m ON m.conversation_id=c.id AND m.user_id=? WHERE r.employee_id=? AND c.kind='dm' ORDER BY r.created_at DESC LIMIT 1",
          u.id,
          value.id,
        );
        if (recent)
          value.latestWork = {
            conversationId: recent.conversation_id,
            threadId: recent.thread_id,
            state: recent.state,
            name: recent.name,
          };
        if (value.ownerId !== u.id)
          value.dmId = conversations.find((c) => c.employeeId === value.id)?.id;
        value.attentionUnread = needs.get(value.dmId) || 0;
        value.attentionReadable = readable.has(value.dmId);
        value.markedUnread = !!value.dmId && isMarkedUnread(store, u.id, value.dmId);
        // What the agent may do now, whether chosen or by default; canDelegate is only a saved choice.
        value.delegatesToAnyone = delegatesToAnyone(store, value);
        return value;
      });
    const ownedEmployees = store
      .all('SELECT data FROM employees WHERE owner_id=?', u.id)
      .map(({ data }) => JSON.parse(data));
    return {
      user: u,
      name: store.setting('workspace.name', 'Workspace'),
      onboarded: store.setting('workspace.onboarded', false),
      // Projects organise the owner's own agents; other members see agents ungrouped.
      projects: u.role === 'owner' ? listProjects(store, u.id) : [],
      employees: availableEmployees.filter((e) => !e.deactivatedAt),
      inactiveEmployees: ownedEmployees.filter((e) => !!e.deactivatedAt),
      conversations: conversations.map((conversation) => ({
        ...conversation,
        agentDeactivated: !!ownedEmployees.find(
          (employee) => employee.id === conversation.employeeId && employee.deactivatedAt,
        ),
      })),
      humans: store
        .all("SELECT id,name,role,password IS NULL AS remoteOnly FROM humans WHERE role<>'removed'")
        .map(({ remoteOnly, ...h }: any) =>
          u.role !== 'owner' || h.role !== 'member'
            ? h
            : {
                ...h,
                // Whether a teammate has joined from their own browser yet, and from what.
                ...(remoteOnly ? teammateState(h.id) : {}),
                // Their conversations with your agents, which you can open to approve.
                conversations: teammateConversations(u.id, h.id),
              },
        ),
      friends: u.role === 'owner' ? friends.list() : [],
      cursor: store.replay.head(),
      capabilities: { remoteConfigured: !!process.env.WORKSPACE_PUBLIC_URL, version: APP_VERSION },
    };
  });
  app.patch('/api/profile', async (req) => {
    const b = z
      .object({ name: z.string().trim().min(1).max(80), password: z.string().min(12).optional() })
      .parse(req.body);
    store.run(
      'UPDATE humans SET name=?,password=COALESCE(?,password) WHERE id=?',
      b.name,
      b.password ? passwordHash(b.password) : null,
      user(req).id,
    );
    return store.user(user(req).id);
  });
  app.patch('/api/workspace', async (req) => {
    owner(req);
    const b = z
      .object({
        name: z.string().max(80).optional(),
        onboarded: z.boolean().optional(),
      })
      .parse(req.body);
    for (const [k, v] of Object.entries(b)) store.set('workspace.' + k, v);
    return { ok: true };
  });
  const providerUpdates = new ProviderUpdates(supervisor);
  if (options.providerUpdates) providerUpdates.restore();
  app.get('/api/models', async req => {
    owner(req);
    return { ...supervisor.catalogue.status(user(req).id), updates: providerUpdates.status() };
  });
  app.post('/api/models/check', async req => {
    owner(req);
    for (const provider of supervisor.catalogue.snapshot()) {
      if (!provider.installed || (provider.harness === 'opencode' && provider.authenticated !== true)) continue;
      await supervisor.catalogue.refresh(provider.harness, true);
    }
    if (options.providerUpdates) void providerUpdates.retryChecks().catch(() => {});
    return { ok: true };
  });
  app.post('/api/models/dismiss', async req => {
    owner(req);
    const { ids } = z.object({ ids: z.array(z.string()).max(20) }).parse(req.body);
    supervisor.catalogue.dismiss(user(req).id, ids);
    return { ok: true };
  });
  app.put('/api/models/preferences', async req => {
    owner(req);
    const b = z.object({ notifications: z.boolean().optional(), autoUpdate: z.boolean().optional() }).parse(req.body);
    if (b.notifications !== undefined) store.set('models.notifications.' + user(req).id, b.notifications);
    if (b.autoUpdate !== undefined) store.set('models.autoUpdate', b.autoUpdate);
    store.emit('models.changed', null, {}, user(req).id);
    return { ok: true };
  });
  app.get('/api/providers', async (req) => {
    owner(req);
    const infos = await supervisor.infos((req.query as any).check);
    const preferred = defaultProvider(store, infos);
    return infos.map((p) => ({ ...p, isDefault: p.harness === preferred }));
  });
  app.put('/api/providers/default', async (req) => {
    owner(req);
    const b = z.object({ harness: Harness }).parse(req.body);
    const info = supervisor.catalogue.snapshot().find((p) => p.harness === b.harness);
    if (info?.authenticated !== true)
      throw new ApiError(409, 'Connect this provider before making it the default.');
    saveDefaultProvider(store, b.harness);
    store.emit('models.changed', null, {}, user(req).id);
    return { harness: b.harness };
  });
  const changingKeys = new Set<KeyHarness>();
  const changeKey = async (harness: KeyHarness, change: () => void | Promise<void>) => {
    const label = harness === 'claude' ? 'Claude' : 'Codex';
    if (changingKeys.has(harness)) throw new ApiError(409, `The ${label} account is already being changed.`);
    changingKeys.add(harness);
    try {
      if (supervisor.providerActivating || supervisor.maintenance)
        throw new ApiError(409, 'Abralo is updating. Try again in a moment.');
      // Running Claude tasks keep the account they started with. Codex shares one process,
      // so its account can only change while nothing is using it.
      if (harness === 'codex' && (supervisor.active.size || supervisor.inflight.size))
        throw new ApiError(409, 'Agents are working. Change the Codex account when they finish.');
      supervisor.providerActivating = true;
      try {
        await change();
        if (harness === 'codex') await (supervisor.adapters.codex as CodexAdapter).reconnect?.();
      } finally {
        supervisor.providerActivating = false;
      }
    } finally {
      changingKeys.delete(harness);
    }
    void supervisor.dispatch();
    // A check that began with the old account must not be the one shown.
    await supervisor.catalogue.pending.get(harness)?.catch(() => {});
    await supervisor.catalogue.refresh(harness, true).catch(() => {});
    return { ok: true };
  };
  app.put('/api/providers/:harness/api-key', async (req) => {
    owner(req);
    const { harness } = z.object({ harness: z.enum(['claude', 'codex']) }).parse(req.params);
    const { key } = z
      .object({
        key: z.string().trim().max(400),
        billingConsent: z.literal(true),
      })
      .parse(req.body);
    if (!/^[\x21-\x7e]{20,400}$/.test(key)) throw new ApiError(400, 'That does not look like an API key.');
    await providerKeys.verify(harness, key);
    return changeKey(harness, () => providerKeys.save(harness, key));
  });
  app.delete('/api/providers/:harness/api-key', async (req) => {
    owner(req);
    const { harness } = z.object({ harness: z.enum(['claude', 'codex']) }).parse(req.params);
    return changeKey(harness, () => providerKeys.remove(harness));
  });
  app.post('/api/providers/codex/login', async (req) => {
    owner(req);
    if (providerKeys.has('codex')) throw new ApiError(409, 'Remove the API key before signing in with ChatGPT.');
    return (supervisor.adapters.codex as CodexAdapter).login();
  });
  let claudeLogin: any = null;
  const stopClaudeLogin = () => {
    const current = claudeLogin;
    claudeLogin = null;
    if (!current) return;
    clearTimeout(current.timer);
    if (current.process.pid) void killTree(current.process.pid);
  };
  app.addHook('onClose', async () => {
    stopClaudeLogin();
    await providerKeys.close();
  });
  app.post('/api/providers/claude/login', async (req) => {
    owner(req);
    // Every click starts a clean attempt. An abandoned one must never hand back
    // a stale link or block the next sign-in.
    stopClaudeLogin();
    const process = launch('claude', ['auth', 'login', '--claudeai']);
    // The CLI opens the browser itself, on a link that returns here by itself. The
    // link it prints is only a fallback: it ends on a code to paste.
    const info: any = { opensBrowser: true, startedAt: now() };
    const attempt: any = { process, info };
    claudeLogin = attempt;
    attempt.timer = setTimeout(() => {
      if (claudeLogin === attempt) stopClaudeLogin();
    }, 5 * 60 * 1000);
    attempt.timer.unref?.();
    let output = '';
    const capture = (d: Buffer) => {
      output = (output + d.toString()).slice(-8000);
      const url = output.match(
        /https:\/\/(?:claude\.ai|claude\.com|platform\.claude\.com|console\.anthropic\.com)\/[^\s\x00-\x1f]+/,
      );
      if (url) info.authUrl = url[0];
    };
    process.stdout.on('data', capture);
    process.stderr.on('data', capture);
    const finish = (code: number | null) => {
      clearTimeout(attempt.timer);
      if (claudeLogin === attempt) claudeLogin = null;
      // Re-read the native account so every open page sees the result at once.
      if (code === 0) void supervisor.catalogue.refresh('claude', true).catch(() => {});
    };
    process.on('error', () => finish(null));
    process.on('exit', finish);
    // Give the CLI a moment to print its link, but return as soon as it does.
    for (let i = 0; i < 40 && !info.authUrl && claudeLogin === attempt; i++)
      await new Promise((r) => setTimeout(r, 100));
    return info;
  });
  app.post('/api/providers/claude/code', async (req) => {
    owner(req);
    const { code } = z
      .object({
        code: z
          .string()
          .min(1)
          .max(4000)
          .regex(/^[^\r\n]+$/),
      })
      .parse(req.body);
    if (!claudeLogin?.process?.stdin.writable) throw new ApiError(409, 'Start sign-in again.');
    claudeLogin.process.stdin.write(code + '\n');
    return { ok: true };
  });
  app.post('/api/providers/opencode/login', async (req) => {
    owner(req);
    return {
      message:
        'OpenCode is installed. Choose a provider below or sign in with its native CLI on this host.',
      providers: await (supervisor.adapters.opencode as any).api('/provider/auth'),
    };
  });
  app.post('/api/providers/opencode/authorize', async (req) => {
    owner(req);
    const b = z
      .object({
        provider: z.string().regex(/^[a-zA-Z0-9_-]+$/),
        method: z.number().int().min(0),
        inputs: z.record(z.string(), z.string()).optional(),
      })
      .parse(req.body);
    return (supervisor.adapters.opencode as any).api(
      `/provider/${b.provider}/oauth/authorize`,
      'POST',
      { method: b.method, inputs: b.inputs },
    );
  });
  app.post('/api/providers/opencode/callback', async (req) => {
    owner(req);
    const b = z
      .object({
        provider: z.string().regex(/^[a-zA-Z0-9_-]+$/),
        method: z.number().int().min(0),
        code: z.string().max(8000).optional(),
      })
      .parse(req.body);
    return (supervisor.adapters.opencode as any).api(
      `/provider/${b.provider}/oauth/callback`,
      'POST',
      { method: b.method, code: b.code },
    );
  });
  app.post('/api/providers/opencode/key', async (req) => {
    owner(req);
    const b = z
      .object({
        provider: z.string().regex(/^[a-zA-Z0-9_-]+$/),
        key: z.string().min(1).max(8000),
        billingConsent: z.literal(true),
      })
      .parse(req.body);
    await (supervisor.adapters.opencode as any).api(`/auth/${b.provider}`, 'PUT', {
      type: 'api',
      key: b.key,
    });
    return { ok: true };
  });
  app.post('/api/employees', async (req) => {
    owner(req);
    const b = EmployeeInput.parse(req.body);
    assertProviderUsable(b.harness);
    return store.createEmployee(user(req).id, b);
  });
  const protectLastAgent = (ownerId: string, removingId: string) => {
    const alternative = store
      .all('SELECT id,data FROM employees WHERE owner_id=?', ownerId)
      .some((row: any) => row.id !== removingId && !JSON.parse(row.data).deactivatedAt);
    if (!alternative)
      throw new ApiError(
        409,
        'Keep one active agent so you can continue the conversation. Add or reactivate another agent first.',
      );
  };
  app.post('/api/employees/:id/deactivate', async (req) => {
    const actor = owner(req);
    const id = (req.params as any).id;
    const employee = store.employee(id);
    if (!employee || employee.ownerId !== actor.id) throw new ApiError(404, 'Agent not found.');
    if (employee.deactivatedAt) return { ok: true };
    protectLastAgent(actor.id, id);
    for (const run of store.all(
      "SELECT id,user_id FROM runs WHERE employee_id=? AND state NOT IN ('completed','cancelled','failed','interrupted')",
      id,
    ))
      if (supervisor.active.has(run.id)) supervisor.cancel(run.user_id, run.id);
    const disabledSchedules = store
      .all('SELECT id FROM schedules WHERE employee_id=? AND enabled=1', id)
      .map((row: any) => row.id as string);
    store.db.transaction(() => {
      protectLastAgent(actor.id, id);
      store.run('UPDATE schedules SET enabled=0 WHERE employee_id=?', id);
      store.run(
        "UPDATE outbox SET status='cancelled' WHERE employee_id=? AND status IN ('pending','new')",
        id,
      );
      store.run(
        'UPDATE employees SET data=? WHERE id=?',
        JSON.stringify({
          ...employee,
          deactivatedAt: now(),
          deactivatedScheduleIds: disabledSchedules,
        }),
        id,
      );
    })();
    for (const { user_id } of store.all(
      'SELECT user_id FROM employee_grants WHERE employee_id=?',
      id,
    ))
      store.emit('workspace.changed', null, { employeeId: id }, user_id);
    store.emit('workspace.changed', null, { employeeId: id }, actor.id);
    return { ok: true };
  });
  app.post('/api/employees/:id/reactivate', async (req) => {
    const actor = owner(req);
    const id = (req.params as any).id;
    const employee = store.employee(id);
    if (!employee || employee.ownerId !== actor.id) throw new ApiError(404, 'Agent not found.');
    if (!employee.deactivatedAt) return { ok: true };
    store.db.transaction(() => {
      for (const scheduleId of employee.deactivatedScheduleIds || [])
        store.run('UPDATE schedules SET enabled=1 WHERE id=? AND employee_id=?', scheduleId, id);
      const {
        deactivatedAt: _deactivatedAt,
        deactivatedScheduleIds: _scheduleIds,
        ...activeEmployee
      } = employee;
      store.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify(activeEmployee), id);
    })();
    for (const { user_id } of store.all(
      'SELECT user_id FROM employee_grants WHERE employee_id=?',
      id,
    ))
      store.emit('workspace.changed', null, { employeeId: id }, user_id);
    store.emit('workspace.changed', null, { employeeId: id }, actor.id);
    return { ok: true };
  });
  app.delete('/api/employees/:id', async (req) => {
    const actor = owner(req);
    const id = (req.params as any).id;
    const employee = store.employee(id);
    if (!employee || employee.ownerId !== actor.id) throw new ApiError(404, 'Agent not found.');
    if (!employee.deactivatedAt) protectLastAgent(actor.id, id);
    const activeRuns = store
      .all(
        "SELECT id,user_id FROM runs WHERE employee_id=? AND state NOT IN ('completed','cancelled','failed','interrupted')",
        id,
      )
      .filter((run: any) => supervisor.active.has(run.id));
    store.db.transaction(() => {
      store.run('UPDATE schedules SET enabled=0 WHERE employee_id=?', id);
      store.run(
        "UPDATE outbox SET status='cancelled' WHERE employee_id=? AND status IN ('pending','new')",
        id,
      );
      if (!employee.deactivatedAt)
        store.run(
          'UPDATE employees SET data=? WHERE id=?',
          JSON.stringify({ ...employee, deactivatedAt: now() }),
          id,
        );
    })();
    for (const run of activeRuns) supervisor.cancel(run.user_id, run.id);
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const stillActive = store
        .all(
          "SELECT id FROM runs WHERE employee_id=? AND state NOT IN ('completed','cancelled','failed','interrupted')",
          id,
        )
        .some((run: any) => supervisor.active.has(run.id));
      if (!stillActive) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (
      store
        .all(
          "SELECT id FROM runs WHERE employee_id=? AND state NOT IN ('completed','cancelled','failed','interrupted')",
          id,
        )
        .some((run: any) => supervisor.active.has(run.id))
    )
      throw new ApiError(
        409,
        'The agent has stopped accepting work, but its current run is still stopping. Retry deletion shortly.',
      );
    // Tidy its finished worktrees first; any holding changes or commits are kept.
    await releaseIdleTaskFolders(store, id).catch(() => {});
    const viewers = new Set([
      actor.id,
      ...store
        .all('SELECT user_id FROM employee_grants WHERE employee_id=?', id)
        .map((row: any) => row.user_id),
    ]);
    const { paths } = store.db.transaction(() => {
      if (!employee.deactivatedAt) protectLastAgent(actor.id, id);
      const purged = purgeConversation(employee.dmId);
      store.run('DELETE FROM employee_grants WHERE employee_id=?', id);
      store.run('DELETE FROM grants WHERE employee_id=?', id);
      store.run('DELETE FROM schedules WHERE employee_id=?', id);
      store.run('DELETE FROM outbox WHERE employee_id=?', id);
      store.run('DELETE FROM native_sessions WHERE employee_id=?', id);
      store.run('DELETE FROM employees WHERE id=?', id);
      return purged;
    })();
    for (const path of paths)
      if (existsSync(path))
        try {
          unlinkSync(path);
        } catch {
          /* already inaccessible */
        }
    for (const viewer of viewers) store.emit('workspace.changed', null, { employeeId: id }, viewer);
    return { ok: true };
  });
  app.post('/api/onboarding', async (req) => {
    const u = owner(req);
    const body = z
      .object({
        employee: EmployeeInput.optional(),
        employees: z.array(EmployeeInput).max(8).default([]),
        project: ProjectCreate.optional(),
        userName: z.string().trim().min(1).max(80),
      })
      .parse(req.body);
    // Setup offers a project and everyday helpers together; either, or both.
    const helpers = [...(body.employee ? [body.employee] : []), ...body.employees];
    if (!body.project && !helpers.length) throw new ApiError(400, 'Choose a project or an everyday helper to start.');
    // Retries return the same result.
    const prior = store.setting('onboarding.' + u.id);
    if (prior) return prior;
    const harness = body.project?.harness ?? helpers[0].harness;
    assertProviderUsable(harness);
    let lead: any;
    if (body.project) {
      const { project, team } = await createProject(store, access, u.id, body.project, (input) =>
        store.createEmployee(u.id, input),
      );
      lead = { ...team[0], projectId: project.id };
    }
    return store.db.transaction(() => {
      const again = store.setting('onboarding.' + u.id);
      if (again) return again;
      store.run('UPDATE humans SET name=? WHERE id=?', body.userName, u.id);
      rememberFirstProvider(store, harness);
      const made = helpers.map((input) => store.createEmployee(u.id, input));
      // The answer is the agent to open first, plus the helpers so their drafts can be set.
      const result = { ...(lead ?? made[0]), helpers: made.map((e) => ({ id: e.id, name: e.name, dmId: e.dmId })) };
      store.set('workspace.onboarded', true);
      store.set('onboarding.' + u.id, result);
      return result;
    })();
  });
  app.post('/api/humans/:id/conversation', async (req) => {
    const other = store.user((req.params as any).id),
      me = user(req);
    if (!other || other.id === me.id || other.role === 'removed')
      throw new ApiError(400, 'Choose another human.');
    const prior = store.one(
      "SELECT c.id FROM conversations c JOIN members a ON a.conversation_id=c.id JOIN members b ON b.conversation_id=c.id WHERE c.kind='human_dm' AND a.user_id=? AND b.user_id=?",
      me.id,
      other.id,
    );
    if (prior) return prior;
    const id = uid();
    store.db.transaction(() => {
      store.run(
        'INSERT INTO conversations VALUES(?,?,?,?,?)',
        id,
        `${me.name}, ${other.name}`,
        'human_dm',
        null,
        now(),
      );
      for (const human of [me, other]) {
        store.run('INSERT INTO members(conversation_id,user_id) VALUES(?,?)', id, human.id);
        store.emit('workspace.changed', null, {}, human.id);
      }
    })();
    return { id };
  });
  app.get('/api/employees/:id/grants', async (req) => {
    const e = store.employee((req.params as any).id);
    if (e?.ownerId !== user(req).id) throw new ApiError(403, 'Owner access required');
    return store
      .all('SELECT user_id FROM employee_grants WHERE employee_id=?', e.id)
      .map((g) => g.user_id);
  });
  app.put('/api/employees/:id/grants', async (req) => {
    const e = store.employee((req.params as any).id);
    if (!e || e.ownerId !== user(req).id) throw new ApiError(403, 'Owner access required');
    const { users } = z.object({ users: z.array(z.string()) }).parse(req.body);
    store.db.transaction(() => {
      const previous = store
        .all('SELECT user_id FROM employee_grants WHERE employee_id=?', e.id)
        .map((g) => g.user_id);
      store.run('DELETE FROM employee_grants WHERE employee_id=?', e.id);
      for (const id of users) {
        if (!store.user(id) || store.user(id).role === 'removed') throw new ApiError(400, 'Unknown human');
        store.run('INSERT OR IGNORE INTO employee_grants VALUES(?,?)', e.id, id);
        // A teammate's conversation with your agent includes you, to approve what it does.
        if (store.user(id).role === 'member') {
          shareWithTeammate(e, id);
          continue;
        }
        if (
          !store.one(
            'SELECT c.id FROM conversations c JOIN members m ON m.conversation_id=c.id WHERE c.employee_id=? AND m.user_id=?',
            e.id,
            id,
          )
        ) {
          const dm = uid();
          store.run('INSERT INTO conversations VALUES(?,?,?,?,?)', dm, e.name, 'dm', e.id, now());
          store.run('INSERT INTO members(conversation_id,user_id) VALUES(?,?)', dm, id);
        }
      }
      for (const id of new Set([...previous, ...users, e.ownerId]))
        store.emit('workspace.changed', null, {}, id);
    })();
    for (const run of store.all('SELECT id,user_id FROM runs WHERE employee_id=?', e.id)) {
      if (!store.canUseEmployee(run.user_id, e.id) && supervisor.active.has(run.id))
        supervisor.cancel(run.user_id, run.id);
    }
    return { ok: true };
  });
  app.patch('/api/employees/:id', async (req) => {
    const id = (req.params as any).id;
    const e = store.employee(id);
    if (e?.ownerId !== user(req).id) throw new ApiError(403, 'Employee is unavailable.');
    const patch = req.body as any;
    const b = EmployeeInput.parse({ ...e, ...patch });
    if (b.harness !== e.harness) {
      // Switching provider is only safe between runs: the supervisor reads the
      // employee's harness at dispatch, and model ids do not cross providers.
      if (
        store.one(
          "SELECT 1 FROM runs WHERE employee_id=? AND state IN ('accepted','dispatching','running','waiting_input','waiting_permission','provider_limited','cancelling')",
          id,
        )
      )
        throw new ApiError(409, 'Finish or cancel the current run before changing provider.');
      const info = supervisor.catalogue.snapshot().find((p) => p.harness === b.harness);
      if (info?.authenticated !== true)
        throw new ApiError(409, 'Connect this provider before switching to it.');
      const known = !b.model || b.model === RECOMMENDED_MODEL ||
        info.models?.some((m) => m.id === b.model || m.aliases?.includes(b.model));
      if (!known || patch.model === undefined) b.model = '';
    }
    store.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify({ ...e, ...b }), id);
    store.run('UPDATE conversations SET name=? WHERE id=?', b.name, e.dmId);
    store.emit('workspace.changed', null, {}, user(req).id);
    return { ...e, ...b };
  });
  app.post('/api/invites', async (req) => {
    owner(req);
    const token = randomBytes(24).toString('base64url');
    store.run(
      'INSERT INTO invites VALUES(?,?,?,0)',
      hash(token),
      new Date(Date.now() + 86400000).toISOString(),
      user(req).id,
    );
    return { token, expiresInHours: 24 };
  });
  app.post('/api/invite/accept', async (req, reply) => {
    const b = z
      .object({ token: z.string(), name: z.string().min(1).max(80), password: z.string().min(12) })
      .parse(req.body);
    const id = uid();
    store.db.transaction(() => {
      const accepted = store.run(
        'UPDATE invites SET used=1 WHERE hash=? AND used=0 AND expires_at>?',
        hash(b.token),
        now(),
      );
      if (!accepted.changes) throw new ApiError(400, 'Invitation is expired or already used.');
      if (store.one('SELECT 1 FROM humans WHERE lower(name)=lower(?)', b.name))
        throw new ApiError(409, 'Choose a distinct display name.');
      store.run(
        'INSERT INTO humans VALUES(?,?,?,?,?)',
        id,
        b.name,
        'member',
        passwordHash(b.password),
        now(),
      );
    })();
    setSession(reply, id);
    return store.user(id);
  });
  // Teammates: people who join this workspace from their own computer's browser,
  // through the same end-to-end encrypted tunnel as a phone (phones.ts).
  const TEAMMATE_LINK_DAYS = 7;
  const teammateState = (id: string) => {
    const d = phones.devicesOf(id);
    return {
      joined: d.joined,
      online: d.online,
      lastSeenAt: d.lastSeenAt,
      linkExpiresAt: d.linkExpiresAt,
      linkUsedAt: d.linkUsedAt,
      devices: d.devices,
    };
  };
  const teammateConversations = (ownerId: string, personId: string) =>
    store
      .all(
        `SELECT c.id,c.employee_id FROM conversations c
         JOIN members a ON a.conversation_id=c.id AND a.user_id=?
         JOIN members b ON b.conversation_id=c.id AND b.user_id=?
         JOIN employees e ON e.id=c.employee_id AND e.owner_id=?
         WHERE c.kind='dm' ORDER BY c.created_at`,
        personId,
        ownerId,
        ownerId,
      )
      .map((c: any) => ({ id: c.id, agentId: c.employee_id, agentName: store.employee(c.employee_id)?.name || 'Agent' }));
  /** A teammate's conversation with one of your agents; you're in it, to approve what it does. */
  const shareWithTeammate = (agent: { id: string; name: string; ownerId: string }, personId: string) => {
    let dm = store.one(
      "SELECT c.id FROM conversations c JOIN members m ON m.conversation_id=c.id WHERE c.kind='dm' AND c.employee_id=? AND m.user_id=?",
      agent.id,
      personId,
    )?.id;
    if (!dm) {
      dm = uid();
      store.run('INSERT INTO conversations VALUES(?,?,?,?,?)', dm, agent.name, 'dm', agent.id, now());
      store.run('INSERT INTO members(conversation_id,user_id) VALUES(?,?)', dm, personId);
    }
    store.run('INSERT OR IGNORE INTO members(conversation_id,user_id) VALUES(?,?)', dm, agent.ownerId);
  };
  const teammate = (req: any) => {
    const t = store.one(
      "SELECT id,name,role FROM humans WHERE id=? AND role='member' AND password IS NULL",
      (req.params as any).id,
    );
    if (!t) throw new ApiError(404, 'Teammate not found.');
    return t;
  };
  const teammateLink = async (id: string) => {
    const link = await phones.pair(id, '', {
      minutes: TEAMMATE_LINK_DAYS * 24 * 60,
      computer: store.setting('workspace.name', 'Workspace'),
    });
    return { url: link.url, expiresAt: link.expiresAt };
  };
  app.post('/api/teammates', async (req) => {
    const me = owner(req);
    const b = z
      .object({ name: z.string().trim().min(1).max(80), shareAgents: z.boolean().default(false) })
      .parse(req.body);
    if (store.one("SELECT 1 FROM humans WHERE lower(name)=lower(?) AND role<>'removed'", b.name))
      throw new ApiError(409, 'Someone here already has that name. Add a last name or initial.');
    const id = uid();
    // No password: a teammate can only come in through their own link.
    store.run('INSERT INTO humans VALUES(?,?,?,?,?)', id, b.name, 'member', null, now());
    let link;
    try {
      link = await teammateLink(id);
    } catch (error) {
      store.run('DELETE FROM humans WHERE id=?', id);
      throw error;
    }
    if (b.shareAgents) {
      const agents = store
        .all('SELECT data FROM employees WHERE owner_id=?', me.id)
        .map(({ data }: any) => JSON.parse(data))
        .filter((e: any) => !e.deactivatedAt);
      store.db.transaction(() => {
        for (const e of agents) {
          store.run('INSERT OR IGNORE INTO employee_grants VALUES(?,?)', e.id, id);
          shareWithTeammate(e, id);
        }
      })();
    }
    for (const h of [me.id, id]) store.emit('workspace.changed', null, {}, h);
    return { id, name: b.name, ...link };
  });
  app.post('/api/teammates/:id/link', async (req) => {
    owner(req);
    const t = teammate(req);
    return { id: t.id, name: t.name, ...(await teammateLink(t.id)) };
  });
  app.delete('/api/teammates/:id/devices/:device', async (req) => {
    const me = owner(req);
    const t = teammate(req);
    await phones.revoke(t.id, (req.params as any).device);
    store.emit('workspace.changed', null, {}, me.id);
    return { ok: true };
  });
  app.delete('/api/teammates/:id', async (req) => {
    const me = owner(req);
    const t = teammate(req);
    await phones.forgetUser(t.id);
    // Their name stays on anything they wrote, but they can no longer reach the workspace.
    store.db.transaction(() => {
      store.run('DELETE FROM sessions WHERE user_id=?', t.id);
      store.run('DELETE FROM employee_grants WHERE user_id=?', t.id);
      store.run("UPDATE humans SET role='removed' WHERE id=?", t.id);
    })();
    for (const run of store.all('SELECT id FROM runs WHERE user_id=?', t.id))
      if (supervisor.active.has(run.id)) supervisor.cancel(t.id, run.id);
    store.emit('workspace.changed', null, {}, me.id);
    return { ok: true };
  });
  app.get('/api/conversations/:id/messages', async (req) => {
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    const q = req.query as any;
    const threadId = q.threadId || null;
    return {
      cursor: store.replay.head(),
      messages: store.messages(
        id,
        q.before ? Number(q.before) : undefined,
        threadId,
        q.activity === 'summary',
      ),
      runs: store
        .all(
          "SELECT * FROM runs WHERE conversation_id=? AND COALESCE(thread_id,'')=? ORDER BY created_at DESC LIMIT 100",
          id,
          threadId || '',
        )
        .map((r: any) => ({
          ...runSummary(r),
          // Someone else (the agent's owner) has to approve this before it continues.
          ...store.approverOf(r),
          limit: store.setting('run.limit.' + r.id),
          autoResume: store.setting('run.autoResume.' + r.id, false),
        })),
      decisions: store
        .all(
          "SELECT d.* FROM decisions d JOIN runs r ON r.id=d.run_id WHERE r.conversation_id=? AND d.user_id=? AND d.state='pending'",
          id,
          user(req).id,
        )
        .map((d) => ({ ...d, ...JSON.parse(d.data), failure: store.setting('decision.failure.' + d.id) })),
      attachments: store.all(
        'SELECT id,name,mime,size FROM attachments WHERE conversation_id=?',
        id,
      ),
    };
  });
  app.get('/api/messages/:id', async (req) => {
    const row = store.one('SELECT * FROM messages WHERE id=?', (req.params as any).id);
    if (!row) throw new ApiError(404, 'Message unavailable');
    store.authorize(user(req).id, row.conversation_id);
    return store.message(row, (req.query as any).activity === 'summary');
  });
  app.get('/api/messages/:id/activities/:activityId', async (req, reply) => {
    const { id, activityId } = req.params as any;
    const row = store.one('SELECT * FROM messages WHERE id=?', id);
    if (!row || row.deleted_at) throw new ApiError(404, 'Message unavailable');
    store.authorize(user(req).id, row.conversation_id);
    const run = row.run_id && store.one('SELECT employee_id FROM runs WHERE id=?', row.run_id);
    if (!run || !store.canUseEmployee(user(req).id, run.employee_id))
      throw new ApiError(403, 'Agent unavailable');
    const activity = store.one(
      'SELECT data FROM activities WHERE id=? AND run_id=?',
      activityId,
      row.run_id,
    );
    if (!activity) throw new ApiError(404, 'Activity unavailable');
    reply.header('Cache-Control', 'no-store');
    return JSON.parse(activity.data);
  });
  const branches = new MessageBranches(store, supervisor, {
    changed: (row: any) => broker.actions.changed(row),
  });
  app.patch('/api/messages/:id', async (req) => {
    const id = (req.params as any).id;
    const row = store.one('SELECT * FROM messages WHERE id=?', id);
    if (!row) throw new ApiError(404, 'Message unavailable');
    store.authorize(user(req).id, row.conversation_id);
    if (row.kind !== 'human' || row.author_id !== user(req).id)
      throw new ApiError(403, 'You can only edit your own messages.');
    if (row.deleted_at) throw new ApiError(409, 'This message has been deleted.');
    const { text, resend } = z
      .object({ text: z.string().max(100000), resend: z.boolean().optional() })
      .parse(req.body);
    // Editing a message sent to an agent can rerun the conversation from it.
    if (resend) return branches.resend(id, user(req).id, text);
    if (!text.trim() && JSON.parse(row.attachments).length === 0)
      throw new ApiError(400, 'A message cannot be empty.');
    const changed = store.run(
      'UPDATE messages SET text=?,edited_at=? WHERE id=? AND deleted_at IS NULL',
      text,
      now(),
      id,
    );
    if (!changed.changes)
      throw new ApiError(409, 'This message has changed. Reload and try again.');
    branches.saved(id);
    const message = store.message(store.one('SELECT * FROM messages WHERE id=?', id));
    store.emit('message.edited', row.conversation_id, message);
    return message;
  });
  app.get('/api/messages/:id/resend-preview', async (req) =>
    branches.preview((req.params as any).id, user(req).id),
  );
  app.put('/api/messages/:id/version', async (req) => {
    const { version } = z.object({ version: z.number().int().min(1) }).parse(req.body);
    return branches.switchVersion((req.params as any).id, user(req).id, version);
  });
  app.delete('/api/messages/:id', async (req) => {
    const id = (req.params as any).id;
    const row = store.one('SELECT * FROM messages WHERE id=?', id);
    if (!row) throw new ApiError(404, 'Message unavailable');
    store.authorize(user(req).id, row.conversation_id);
    if (row.kind !== 'human' || row.author_id !== user(req).id)
      throw new ApiError(403, 'You can only delete your own messages.');
    if (row.deleted_at) throw new ApiError(409, 'This message has already been deleted.');
    const activeRuns = store.all(
      "SELECT id,user_id FROM runs WHERE message_id=? AND state IN ('accepted','dispatching','running','waiting_input','waiting_permission','provider_limited','cancelling')",
      id,
    );
    const inboxUsers = store.all('SELECT user_id FROM inbox WHERE message_id=?', id);
    const deletedAt = now();
    store.db.transaction(() => {
      const changed = store.run(
        'UPDATE messages SET text=?,attachments=?,deleted_at=?,edited_at=NULL WHERE id=? AND deleted_at IS NULL',
        '',
        '[]',
        deletedAt,
        id,
      );
      if (!changed.changes) throw new ApiError(409, 'This message has already been deleted.');
      store.run(
        "UPDATE outbox SET status='cancelled' WHERE message_id=? AND status IN ('pending','new','claimed')",
        id,
      );
      store.run('DELETE FROM inbox WHERE message_id=?', id);
    })();
    for (const run of activeRuns)
      if (supervisor.active.has(run.id)) {
        try {
          supervisor.cancel(run.user_id, run.id);
        } catch {
          // The run may have completed between the snapshot and cancellation.
        }
      }
    const message = store.message(store.one('SELECT * FROM messages WHERE id=?', id));
    store.emit('message.deleted', row.conversation_id, message);
    for (const inboxUser of inboxUsers) store.emit('inbox.changed', null, {}, inboxUser.user_id);
    return message;
  });
  app.post('/api/conversations/:id/messages', async (req) => {
    const id = (req.params as any).id,
      b = SendMessage.parse(req.body);
    if (!b.text.trim() && !b.attachments.length)
      throw new ApiError(400, 'Write a message or attach a file.');
    const m = store.accept(user(req), id, b);
    if (isMarkedUnread(store, user(req).id, id)) {
      markUnread(store, user(req).id, id, false);
      store.emit('inbox.changed', null, {}, user(req).id);
    }
    store.run(
      'DELETE FROM drafts WHERE user_id=? AND conversation_id=? AND thread_id=?',
      user(req).id,
      id,
      b.threadId || '',
    );
    // A message to an agent that is already working here reaches it at its next step,
    // without stopping it. Where the provider cannot take it mid-task, the current turn
    // stops and the message runs next, as a correction. Dispatch is serialized per agent.
    for (const job of store.all('SELECT id,employee_id FROM outbox WHERE message_id=?', m.id)) {
      // An agent still running after its task was marked done gets this message mid-task.
      supervisor.reopenLive(job.employee_id);
      const busy = store.all(
        "SELECT id FROM runs WHERE user_id=? AND employee_id=? AND conversation_id=? AND COALESCE(thread_id,'')=? AND state IN ('running','waiting_input','waiting_permission') AND message_id<>?",
        user(req).id,
        job.employee_id,
        id,
        b.threadId || '',
        m.id,
      );
      const target = busy.find((run: any) => supervisor.active.has(run.id));
      // Claim the job first, so it can never also start a run of its own.
      if (
        target &&
        store.run("UPDATE outbox SET status='done' WHERE id=? AND status IN ('pending','new')", job.id).changes
      ) {
        if (await supervisor.deliver(target.id, m.id)) {
          store.set('outbox.deliveredRun.' + job.id, target.id);
          continue;
        }
        store.run("UPDATE outbox SET status='pending' WHERE id=? AND status='done'", job.id);
      }
      for (const run of store.all(
        "SELECT id FROM runs WHERE user_id=? AND employee_id=? AND conversation_id=? AND COALESCE(thread_id,'')=? AND state IN ('running','waiting_input','waiting_permission')",
        user(req).id,
        job.employee_id,
        id,
        b.threadId || '',
      ))
        if (
          supervisor.active.has(run.id) &&
          store.one('SELECT message_id FROM runs WHERE id=?', run.id)?.message_id !== m.id
        )
          supervisor.cancel(user(req).id, run.id, 'superseded');
    }
    queueMicrotask(() => void supervisor.dispatch());
    return m;
  });
  app.post('/api/conversations/:id/unread', async (req) => {
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    const { unread } = z.object({ unread: z.boolean() }).parse(req.body);
    markUnread(store, user(req).id, id, unread);
    store.emit('inbox.changed', null, {}, user(req).id);
    return { ok: true };
  });
  app.post('/api/conversations/:id/read', async (req) => {
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    const { seq } = z.object({ seq: z.number().int().nonnegative() }).parse(req.body);
    store.run(
      'UPDATE inbox SET seen=1 WHERE user_id=? AND message_id IN (SELECT id FROM messages WHERE conversation_id=? AND seq<=?)',
      user(req).id,
      id,
      seq,
    );
    const max = store.one(
      'SELECT COALESCE(MAX(seq),0) seq FROM messages WHERE conversation_id=?',
      id,
    ).seq;
    store.run(
      'UPDATE members SET last_read=MAX(last_read,?) WHERE user_id=? AND conversation_id=?',
      Math.min(seq, max),
      user(req).id,
      id,
    );
    // Publish after the read cursor is saved so every tab refreshes the same count.
    store.emit('inbox.changed', null, {}, user(req).id);
    return { ok: true };
  });
  app.get('/api/conversations/:id/draft', async (req) => {
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    const row = store.one(
      'SELECT data FROM drafts WHERE user_id=? AND conversation_id=? AND thread_id=?',
      user(req).id,
      id,
      (req.query as any).threadId || '',
    );
    return row ? JSON.parse(row.data) : { text: '', attachments: [] };
  });
  app.put('/api/conversations/:id/draft', async (req) => {
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    const b = z
      .object({
        text: z.string().max(100000),
        attachments: z.array(z.string()).max(30),
        threadId: z.string().default(''),
      })
      .parse(req.body);
    store.run(
      'INSERT INTO drafts VALUES(?,?,?,?) ON CONFLICT(user_id,conversation_id,thread_id) DO UPDATE SET data=excluded.data',
      user(req).id,
      id,
      b.threadId,
      JSON.stringify(b),
    );
    return { ok: true };
  });
  app.post('/api/conversations/:id/attachments', async (req) => {
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    const part = await req.file();
    if (!part) throw new ApiError(400, 'Choose a file.');
    const bytes = await part.toBuffer();
    if (part.file.truncated) throw new ApiError(413, 'Files must be smaller than 25 MB.');
    let mime = 'application/octet-stream';
    if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
      mime = 'image/png';
    else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mime = 'image/jpeg';
    else if (bytes.subarray(0, 6).toString().startsWith('GIF8')) mime = 'image/gif';
    else if (bytes.subarray(8, 12).toString() === 'WEBP') mime = 'image/webp';
    else if (bytes.subarray(0, 5).toString() === '%PDF-') mime = 'application/pdf';
    else if (/\.(txt|md|csv|json|log|ts|js|py)$/i.test(part.filename)) mime = 'text/plain';
    const attachmentId = uid(),
      path = join(store.dir, 'artifacts', attachmentId);
    writeFileSync(path, bytes, { mode: 0o600 });
    const name = part.filename.replace(/[\\/\x00-\x1f]/g, '_').slice(0, 200);
    store.run(
      'INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?)',
      attachmentId,
      user(req).id,
      id,
      name,
      mime,
      bytes.length,
      path,
      now(),
    );
    return { id: attachmentId, name, mime, size: bytes.length };
  });
  app.get('/api/attachments/:id', async (req, reply) => {
    const a = store.one('SELECT * FROM attachments WHERE id=?', (req.params as any).id);
    if (!a) throw new ApiError(404, 'File unavailable');
    store.authorize(user(req).id, a.conversation_id);
    reply.type(a.mime).header('Content-Security-Policy', "default-src 'none'; sandbox");
    if (!a.mime.startsWith('image/') || (req.query as any).download === '1')
      reply.header(
        'Content-Disposition',
        `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`,
      );
    return reply.send(createReadStream(a.path));
  });
  app.post('/api/runs/:id/cancel', async (req) => {
    const runId = (req.params as any).id;
    // A friend's agent stops on their computer.
    if (friends.isRemoteRun(runId)) {
      const run = store.one('SELECT * FROM runs WHERE id=?', runId);
      if (run.user_id !== user(req).id) throw new ApiError(403, 'This run belongs to another human.');
      friends.cancel(runId);
      return { ok: true };
    }
    supervisor.cancel(user(req).id, runId);
    return { ok: true };
  });
  app.patch('/api/runs/:id/auto-resume', async (req) => {
    const id = (req.params as any).id;
    const run = store.one('SELECT * FROM runs WHERE id=?', id);
    if (!run || run.user_id !== user(req).id) throw new ApiError(404, 'Run unavailable');
    store.authorize(user(req).id, run.conversation_id);
    if (run.state !== 'provider_limited')
      throw new ApiError(409, 'This run is no longer waiting on a provider limit.');
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    store.set('run.autoResume.' + id, enabled);
    store.emit(
      'run.changed',
      run.conversation_id,
      {
        ...run,
        limit: store.setting('run.limit.' + id),
        autoResume: enabled,
      },
      user(req).id,
    );
    return { ok: true, enabled };
  });
  app.post('/api/decisions/:id', async (req) => {
    const b = z
      .object({
        version: z.number().int(),
        allow: z.boolean().optional(),
        answers: z.record(z.string(), z.any()).optional(),
        path: z.string().max(2000).optional(),
        repo: z.string().max(500).optional(),
        remember: z.boolean().optional(),
      })
      .parse(req.body);
    await supervisor.resolve(user(req).id, (req.params as any).id, b.version, b);
    return { ok: true };
  });
  app.get('/api/usage', async (req) => ({
    runs: store
      .all(
        'SELECT r.id,r.employee_id,r.created_at,r.usage,e.data FROM runs r JOIN employees e ON e.id=r.employee_id WHERE r.user_id=? AND r.usage IS NOT NULL ORDER BY r.created_at DESC LIMIT 500',
        user(req).id,
      )
      .map((r) => ({
        id: r.id,
        employeeId: r.employee_id,
        name: JSON.parse(r.data).name,
        harness: JSON.parse(r.data).harness,
        createdAt: r.created_at,
        usage: JSON.parse(r.usage),
      })),
  }));
  app.get('/api/usage/accounts', async (req) => {
    owner(req);
    const providers = await supervisor.infos('usage');
    const quota = quotaForecasts(store, providers);
    // Work waiting on a provider limit, so the page can say who resumes when.
    const limited = store
      .all(
        "SELECT r.id,r.employee_id,json_extract(e.data,'$.name') name,json_extract(e.data,'$.harness') harness FROM runs r JOIN employees e ON e.id=r.employee_id WHERE r.user_id=? AND r.state='provider_limited' ORDER BY r.created_at DESC LIMIT 50",
        user(req).id,
      )
      .map((r) => ({
        runId: r.id,
        employeeId: r.employee_id,
        employeeName: r.name,
        harness: r.harness,
        retryAt: store.setting('run.limit.' + r.id)?.retryAt || null,
        autoResume: store.setting('run.autoResume.' + r.id, false) === true,
      }));
    return { providers, ...quota, limited, sampledAt: now() };
  });
  app.get('/api/search', async (req) => {
    const q = z
      .string()
      .max(200)
      .parse((req.query as any).q || '');
    return store
      .all(
        `SELECT msg.* FROM messages msg JOIN members m ON m.conversation_id=msg.conversation_id WHERE m.user_id=? AND ${visibleMessageSql} AND msg.conversation_id IN (SELECT id FROM conversations WHERE kind IN ('dm','human_dm')) AND msg.text LIKE ? ESCAPE '\\' ORDER BY msg.seq DESC LIMIT 50`,
        user(req).id,
        '%' + q.replace(/[\\%_]/g, '\\$&') + '%',
      )
      .map((r) => store.message(r));
  });
  app.get('/api/memories', async (req) =>
    store.all(
      "SELECT n.*,c.name source_conversation_name,src.author_name source_author,src.created_at source_created_at FROM memories n LEFT JOIN conversations c ON c.id=n.conversation_id LEFT JOIN messages src ON src.id=n.source_id WHERE n.deleted=0 AND ((n.scope='workspace' AND n.owner_id=?) OR (n.scope='conversation' AND EXISTS (SELECT 1 FROM members m WHERE m.conversation_id=n.conversation_id AND m.user_id=?))) ORDER BY n.created_at DESC LIMIT 200",
      user(req).id,
      user(req).id,
    ),
  );
  app.patch('/api/memories/:id', async (req) => {
    const b = z
      .object({ content: z.string().max(8000).optional(), deleted: z.boolean().optional() })
      .parse(req.body);
    const m = store.one('SELECT * FROM memories WHERE id=?', (req.params as any).id);
    if (!m) throw new ApiError(404, 'Memory unavailable');
    if (m.scope === 'workspace') {
      if (m.owner_id !== user(req).id) throw new ApiError(403, 'Memory unavailable');
    } else store.authorize(user(req).id, m.conversation_id);
    store.db.transaction(() => {
      store.run(
        'UPDATE memories SET content=?,deleted=?,version=version+1 WHERE id=?',
        b.content ?? m.content,
        b.deleted ? 1 : 0,
        m.id,
      );
      store.run('DELETE FROM memory_fts WHERE id=?', m.id);
      if (!b.deleted) store.run('INSERT INTO memory_fts VALUES(?,?)', m.id, b.content ?? m.content);
      // Subsequent runs must not resume a native session carrying a forgotten note.
      if (m.scope === 'workspace')
        store.run(
          'DELETE FROM native_sessions WHERE context_key IN (SELECT context_key FROM runs WHERE user_id=?)',
          user(req).id,
        );
      else
        store.run(
          'DELETE FROM native_sessions WHERE context_key IN (SELECT context_key FROM runs WHERE conversation_id=?)',
          m.conversation_id,
        );
    })();
    return { ok: true };
  });
  app.get('/api/events', async (req, reply) => {
    const u = user(req);
    let cursor = Number(req.headers['last-event-id'] || (req.query as any).after || 0);
    if (!Number.isFinite(cursor)) cursor = 0;
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    // Send the headers now: a client (or the phone tunnel) waits for them before anything else.
    reply.raw.flushHeaders();
    // Signed out, or the phone was removed: the stream ends.
    const signedIn = () =>
      (req as any).phone ? !!phones.remote(req.headers) : !!store.session(req.cookies.workspace || '');
    let closed = false;
    let heartbeat: NodeJS.Timeout;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      store.bus.off('event', send);
    };
    const end = () => {
      if (closed) return;
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
      cleanup();
    };
    const write = (e: any) => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup();
        return;
      }
      if (e.cursor <= cursor) return;
      cursor = e.cursor;
      if (reply.raw.writableLength > 1024 * 1024) {
        end();
        return;
      }
      const payload = summaryEvent(e);
      reply.raw.write(`id: ${e.cursor}\ndata: ${JSON.stringify(payload)}\n\n`);
    };
    const send = (e: any) => {
      if (closed) return;
      if (!signedIn()) {
        end();
        return;
      }
      if (store.allowedEvent(u.id, e)) write(e);
    };
    store.bus.on('event', send);
    if (store.replay.resetAfter(cursor)) {
      cursor = store.replay.head();
      reply.raw.write(`id: ${cursor}\ndata: ${JSON.stringify({
        type: 'workspace.resync', cursor, payload: { reason: 'history_expired' },
      })}\n\n`);
    }
    let page;
    do {
      page = store.eventsAfter(u.id, cursor);
      for (const e of page) {
        write(e);
        if (closed) break;
      }
    } while (!closed && page.length === 500);
    heartbeat = setInterval(() => {
      if (closed || reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup();
        return;
      }
      if (!signedIn()) end();
      else reply.raw.write(': keepalive\n\n');
    }, 25000);
    reply.raw.on('close', cleanup);
    reply.raw.on('error', cleanup);
  });
  const broker = new ConnectionBroker(
    store,
    () => process.env.WORKSPACE_PUBLIC_URL || supervisor.origin,
    supervisor,
  );
  registerConnectionRoutes(app, broker);
  app.addHook('onListen', async () => {
    supervisor.origin = `http://127.0.0.1:${(app.server.address() as any).port}`;
    void supervisor.dispatch();
  });
  let modelStartup: NodeJS.Timeout | undefined;
  let modelTimer: NodeJS.Timeout | undefined;
  if (options.providerUpdates) app.addHook('onListen', async () => {
    const check = async (startup = false) => {
      if (supervisor.closing || supervisor.maintenance) return;
      await supervisor.catalogue.refreshDue(startup);
      await providerUpdates.tick();
    };
    modelStartup = setTimeout(() => void check(true).catch(() => {}), 30000);
    modelStartup.unref();
    modelTimer = setInterval(() => void check().catch(() => {}), 15 * 60000);
    modelTimer.unref();
  });
  // Queued work and automatic resumes are picked up even when no event wakes the dispatcher.
  const dispatchTimer = setInterval(() => void supervisor.dispatch(), 5000);
  dispatchTimer.unref();
  registerEmployeeOrderRoutes(app, store);
  registerOrganizationRoutes(app, store, user, (action) => broker.actions.isDismissed(action));
  registerProjectRoutes(app, store, {
    owner,
    access,
    assertProviderUsable,
    createEmployee: (ownerId, input) => store.createEmployee(ownerId, input),
    github: options.github,
  });
  const computer = new ComputerUse(store, supervisor);
  // API keys agents use without seeing them.
  const keys = new Keys(store, supervisor, options.keys);
  supervisor.keys = keys;
  app.get('/api/keys', async (req) => keys.list(owner(req).id));
  app.delete('/api/keys/:id', async (req) => keys.remove(owner(req).id, (req.params as any).id));
  app.post('/api/keys/save', async (req) => {
    const { decisionId, value } = z.object({ decisionId: z.string().uuid(), value: z.string().min(1).max(8192) }).parse(req.body);
    await keys.type(owner(req).id, decisionId, value);
    return { saved: true };
  });
  app.get('/api/desktop-control', async (req) => {
    owner(req);
    return computer.status(user(req).id);
  });
  app.post('/api/desktop-control/revoke', async (req) => {
    owner(req);
    return computer.revoke(user(req).id);
  });
  // The agent's background browser, shown live in its conversation.
  app.get('/api/conversations/:id/browser', async (req) => {
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    return computer.pages(id, user(req).id);
  });
  app.get('/api/runs/:id/browser-frame', async (req, reply) => {
    const run = store.one('SELECT * FROM runs WHERE id=?', (req.params as any).id);
    if (!run || run.user_id !== user(req).id) throw new ApiError(404, 'Not found.');
    const frame = await computer.frame(run.id).catch(() => null);
    if (!frame) return reply.code(204).send();
    reply.header('cache-control', 'no-store').header('x-page-url', encodeURI(frame.url)).type('image/jpeg');
    return reply.send(frame.image);
  });
  await registerWorkspaceTools(app, store, supervisor, broker, maintenance, computer, routines);
  app.get('/api/maintenance', async (req) => {
    owner(req);
    return maintenance.status();
  });
  app.post('/api/maintenance/prepare', async (req) => {
    owner(req);
    const input = z.object({ candidateRoot: z.string().optional(), sourceRoot: z.string().optional(), pnpmCli: z.string().optional() }).parse(req.body);
    return maintenance.prepare(input.candidateRoot, input.sourceRoot, input.pnpmCli);
  });
  app.post('/api/maintenance/execute', async (req) => {
    owner(req);
    return maintenance.execute(z.object({ jobId: z.string().uuid() }).parse(req.body).jobId);
  });
  await registerNotifications(app, store, (runId) => !!supervisor.active?.has(runId));
  registerOperations(app, store, supervisor, routines);
  // Friends: another person's Abralo, linked through the relay.
  const friends = new Friends(store, {
    ...options.friends,
    dispatch: () => void supervisor.dispatch(),
    cancel: (userId, runId) => supervisor.cancel(userId, runId),
  });
  // Friend and phone links each unlock the key vault; let them finish after the
  // workspace is already answering. Until then their own calls say they are starting.
  void friends.start().catch((error) => console.error('Friends could not start:', error));
  void phones.start().catch((error) => console.error('Phone access could not start:', error));
  // While agents work, keep the computer awake so a phone can reach them. On by
  // default once a phone is paired; a choice in Settings → Phone overrides it.
  const keepAwake = new KeepAwake(options.phones?.keepAwakeLauncher);
  const keepAwakeEnabled = () => {
    const chosen = store.setting('power.keepAwake', null);
    return chosen === null ? !!store.one("SELECT 1 FROM phones WHERE state='paired'") : !!chosen;
  };
  const awakeTimer = setInterval(() => {
    try {
      keepAwake.set(keepAwakeEnabled() && (supervisor.active?.size ?? 0) > 0);
    } catch {
      /* Try again next time. */
    }
  }, 10000);
  awakeTimer.unref();
  // Talk to the founder: opt-in only; nothing is sent until the person presses Send.
  const founder = new FounderContact(store, options.founderContact);
  // Only the person who installed Abralo is offered it or can send it.
  app.get('/api/founder-contact', async (req) =>
    founder.status(user(req), String((req.query as any)?.conversation || '') || undefined),
  );
  app.post('/api/founder-contact/dismiss', async (req) => founder.dismiss(owner(req).id));
  app.post('/api/founder-contact', async (req) => founder.send(owner(req).id, req.body));
  app.get('/api/phones', async (req) => {
    const u = owner(req);
    return {
      phones: phones.list(u.id),
      relay: phones.relay,
      thisPhone: (req as any).phone || null,
      keepAwake: keepAwakeEnabled(),
      keepingAwake: keepAwake.holding,
    };
  });
  app.put('/api/phones/keep-awake', async (req) => {
    owner(req);
    const { enabled } = z.object({ enabled: z.boolean() }).parse(req.body);
    store.set('power.keepAwake', enabled);
    if (!enabled) keepAwake.release();
    return { keepAwake: enabled };
  });
  app.post('/api/phones', async (req) => {
    const u = owner(req);
    return phones.pair(u.id, u.name);
  });
  app.get('/api/phones/pairing/:id', async (req) => phones.pairing(owner(req).id, (req.params as any).id));
  app.patch('/api/phones/:id', async (req) => {
    const { name } = z.object({ name: z.string().min(1).max(60) }).parse(req.body);
    phones.rename(owner(req).id, (req.params as any).id, name);
    return { ok: true };
  });
  app.delete('/api/phones/:id', async (req) => {
    await phones.revoke(owner(req).id, (req.params as any).id);
    return { ok: true };
  });
  app.get('/api/friends', async (req) => {
    owner(req);
    return { friends: friends.list(), relay: friends.relay };
  });
  app.post('/api/friends/invites', async (req) => {
    owner(req);
    return friends.invite();
  });
  app.post('/api/friends/preview', async (req) => {
    owner(req);
    const { invite } = z.object({ invite: z.string().min(10).max(4000) }).parse(req.body);
    try {
      return friends.preview(invite);
    } catch (e: any) {
      throw new ApiError(400, e.message);
    }
  });
  app.post('/api/friends/join', async (req) => {
    owner(req);
    const { invite } = z.object({ invite: z.string().min(10).max(4000) }).parse(req.body);
    return friends.join(invite);
  });
  app.delete('/api/friends/:id', async (req) => {
    owner(req);
    return friends.remove((req.params as any).id);
  });
  app.put('/api/friends/people/:personId/agents/:agentId', async (req) => {
    owner(req);
    const { shared } = z.object({ shared: z.boolean() }).parse(req.body);
    const { personId, agentId } = req.params as any;
    return friends.share(personId, agentId, shared);
  });
  app.get('/api/conversations/:id/friend-requests', async (req) => {
    const id = (req.params as any).id;
    store.authorize(user(req).id, id);
    return user(req).role === 'owner' ? friends.pending(id) : [];
  });
  app.post('/api/friend-requests/:id', async (req) => {
    const { action } = z.object({ action: z.enum(['allow', 'always', 'decline']) }).parse(req.body);
    return friends.decide(owner(req).id, (req.params as any).id, action);
  });
  const staticRoot = options.staticRoot || resolve('dist/web');
  if (existsSync(staticRoot)) {
    await app.register(staticFiles, { root: staticRoot });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/') || req.url.startsWith('/mcp'))
        return reply.code(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  }
  // Closing waits for every open connection to end. Node closes the idle keep-alive
  // ones, but not two kinds: one still answering a request when closing starts (it
  // stays open for the 72-second keep-alive afterwards), and one a client opened
  // but never sent a request on, such as an agent's tool client that stopped while
  // connecting (it stays open until the client goes). Either held shutdown, at
  // random, for longer than a minute. End both: let answers finish, then close.
  let closing = false;
  const sockets = new Set<import('node:net').Socket>();
  const answering = new Set<import('node:http').ServerResponse>();
  app.server.on('connection', (socket) => {
    if (closing) return socket.destroy();
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  app.server.on('request', (_req, res) => {
    answering.add(res);
    res.once('close', () => answering.delete(res));
  });
  // Phone calls hold connections open (live updates); end them before the server waits on them.
  app.addHook('preClose', async () => {
    closing = true;
    clearInterval(awakeTimer);
    keepAwake.release();
    const busy = new Set<unknown>();
    for (const res of answering) {
      const socket = res.socket;
      if (!socket) continue;
      busy.add(socket);
      if (!res.headersSent) res.shouldKeepAlive = false;
      else res.once('finish', () => socket.end());
    }
    for (const socket of sockets) if (!busy.has(socket)) socket.destroy();
    await phones.close();
  });
  app.addHook('onClose', async () => {
    clearInterval(dispatchTimer);
    clearTimeout(modelStartup);
    clearInterval(modelTimer);
    await providerUpdates.close();
    maintenance.close();
    await computer.close();
    await keys.close();
    await friends.close();
    await phones.close();
    await supervisor.dispose();
    await broker.close();
    store.close();
  });
  return { app, supervisor, maintenance, broker, phones };
}
