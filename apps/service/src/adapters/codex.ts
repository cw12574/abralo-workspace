import { createHash } from 'node:crypto';
import type { Executable } from '../../../../packages/host/src/index.js';
import { createInterface } from 'node:readline';
import { EventEmitter } from 'node:events';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { resolve } from 'node:path';
import {
  launch,
  executable,
  execFileAsync,
  killTree,
} from '../../../../packages/host/src/index.js';
import type { Adapter, RunInput, ProviderInfo } from '../../../../packages/contracts/src/index.js';
import type { ProviderCredential } from '../provider-keys.js';
import { providerLimitFromError } from './provider-limit.js';
import type { SandboxPolicy } from '../../../../packages/contracts/generated/codex/v2/SandboxPolicy.js';
import { APP_VERSION } from '../version.js';
export class CodexAdapter implements Adapter {
  child?: ChildProcessWithoutNullStreams;
  ready?: Promise<void>;
  seq = 0;
  pending = new Map<
    number,
    { resolve: (x: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  loadedThreads = new Set<string>();
  /** The command environment each loaded thread was started with. */
  threadEnv = new Map<string, string>();
  liveRuns = new Map<string, { threadId: string; turnId?: string; pending: string[] }>();
  events = new EventEmitter();
  credential?: ProviderCredential;
  constructor(public binary?: Executable) {
    this.events.setMaxListeners(0);
  }
  async start() {
    const problem = this.credential?.problem();
    if (problem) throw new Error(problem);
    if (this.ready) return this.ready;
    this.ready = (async () => {
      const apiKey = this.credential?.current()?.key;
      // A saved key lives in this process's memory only: Codex must not write it to disk
      // or replace the ChatGPT sign-in the user's own Codex uses.
      const child = (this.child = launch(
        'codex',
        [...(apiKey ? ['-c', 'cli_auth_credentials_store="ephemeral"'] : []), 'app-server', '--stdio'],
        {},
        this.binary,
      ));
      this.child.stderr.on('data', () => {});
      createInterface({ input: this.child.stdout }).on('line', (line) => {
        let m: any;
        try {
          m = JSON.parse(line);
        } catch {
          return;
        }
        if (m.id !== undefined && !m.method) {
          const p = this.pending.get(m.id);
          if (p) {
            clearTimeout(p.timer);
            this.pending.delete(m.id);
            m.error ? p.reject(new Error(m.error.message)) : p.resolve(m.result);
          }
        } else this.events.emit('message', m);
      });
      const fail = (e: Error) => {
        // A replaced process must not tear down its successor.
        if (this.child !== child) return;
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(e);
        }
        this.pending.clear();
        this.loadedThreads.clear();
        this.events.emit('failure', e);
        this.ready = undefined;
        this.child = undefined;
      };
      this.child.on('error', fail);
      this.child.on('exit', () =>
        fail(new Error('Codex App Server stopped; the run outcome must be reconciled.')),
      );
      await this.request('initialize', {
        clientInfo: { name: 'agent_workspace', title: 'Abralo', version: APP_VERSION },
        capabilities: { experimentalApi: true },
      });
      this.notify('initialized', {});
      if (apiKey) await this.request('account/login/start', { type: 'apiKey', apiKey }, 20000);
    })();
    const ready = this.ready;
    // A failed start must not poison every later attempt.
    ready.catch(() => {
      if (this.ready !== ready) return;
      const child = this.child;
      this.ready = undefined;
      this.child = undefined;
      if (child?.pid) void killTree(child.pid);
    });
    return this.ready;
  }
  request(method: string, params: any = {}, timeoutMs = 90000): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.child?.stdin.writable) return reject(new Error('Codex is not running'));
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }
  notify(method: string, params: any) {
    this.child?.stdin.write(JSON.stringify({ method, params }) + '\n');
  }
  respond(id: any, result: any) {
    this.child?.stdin.write(JSON.stringify({ id, result }) + '\n');
  }
  private quota?: { value: any; at: number };
  private quotaPending?: Promise<any>;
  async readLimits() {
    // API keys have no plan allowance.
    if (this.credential?.current() || this.credential?.problem()) return null;
    if (this.quota && Date.now() - this.quota.at < 60000) return this.quota.value;
    if (this.quotaPending) return this.quotaPending;
    this.quotaPending = (async () => {
      await this.start();
      const value = await this.request('account/rateLimits/read', {}, 15000);
      this.quota = { value, at: Date.now() };
      return value;
    })().catch(() => this.quota?.value || null).finally(() => { this.quotaPending = undefined; });
    return this.quotaPending;
  }
  async info(): Promise<ProviderInfo> {
    const bin = this.binary || executable('codex');
    if (!bin)
      return {
        harness: 'codex',
        installed: false,
        authenticated: false,
        version: '',
        detail: 'Install Codex to connect your ChatGPT account.',
      };
    const problem = this.credential?.problem();
    if (problem)
      return { harness: 'codex', installed: true, authenticated: false, authMethod: 'api_key', version: '', detail: problem };
    try {
      await this.start();
      const apiKey = this.credential?.current();
      const [account, models, limits] = await Promise.all([
        this.request('account/read', { refreshToken: false }, 20000),
        this.models(),
        apiKey ? undefined : this.readLimits(),
      ]);
      return {
        harness: 'codex',
        installed: true,
        authenticated: account.account?.type === (apiKey ? 'apiKey' : 'chatgpt'),
        ...(apiKey ? { authMethod: 'api_key' as const } : {}),
        version: 'App Server',
        detail: apiKey
          ? 'OpenAI API key · billed by use'
          : account.account
          ? `${account.account.type} · ${account.account.planType || 'Connected'}`
          : 'Sign in with ChatGPT',
        models,
        accountKey: apiKey ? 'key-' + apiKey.id : createHash('sha256').update(JSON.stringify([account.account?.type, account.account?.id || account.account?.email])).digest('hex'),
        limits,
      };
    } catch (e) {
      return {
        harness: 'codex',
        installed: true,
        authenticated: null,
        version: '',
        detail: String(e),
      };
    }
  }
  async models(): Promise<NonNullable<ProviderInfo['models']>> {
    const all: NonNullable<ProviderInfo['models']> = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await this.request('model/list', { limit: 100, ...(cursor ? { cursor } : {}) }, 20000);
      for (const m of page.data || []) if (!m.hidden) all.push({
        id: m.model || m.id, name: m.displayName || m.model || m.id,
        isDefault: !!m.isDefault, upgrade: m.upgrade || undefined,
      });
      cursor = page.nextCursor || undefined;
      if (cursor && cursors.has(cursor)) throw new Error('Codex returned a repeated model page.');
      if (cursor) cursors.add(cursor);
      if (cursors.size > 100) throw new Error('Codex model catalogue exceeded its page limit.');
    } while (cursor);
    return [...new Map(all.map(m => [m.id, m])).values()];
  }
  async login() {
    await this.start();
    return this.request('account/login/start', { type: 'chatgptDeviceCode' });
  }
  async steer(runId: string, message: string) {
    const live = this.liveRuns.get(runId);
    if (!live) return false;
    if (!live.turnId) {
      live.pending.push(message);
      return true;
    }
    try {
      await this.request(
        'turn/steer',
        {
          threadId: live.threadId,
          expectedTurnId: live.turnId,
          input: [{ type: 'text', text: message, text_elements: [] }],
        },
        15000,
      );
      return true;
    } catch {
      return false;
    }
  }
  async run(input: RunInput) {
    if (input.signal.aborted) {
      input.emit({ type: 'complete', data: { cancelled: true } });
      return;
    }
    await this.start();
    const account = await this.request('account/read', { refreshToken: false });
    if (account.account?.type !== (this.credential?.current() ? 'apiKey' : 'chatgpt'))
      throw new Error('Sign in with ChatGPT, or add an OpenAI API key in Settings.');
    const opts: any = {
      cwd: input.employee.cwd,
      model: input.employee.model || undefined,
      approvalPolicy:
        input.employee.permissionMode === 'bypass'
          ? 'never'
          : input.employee.permissionMode === 'ask'
            ? 'untrusted'
            : 'on-request',
      sandbox: input.readOnly
        ? 'read-only'
        : input.employee.permissionMode === 'bypass'
          ? 'danger-full-access'
          : 'workspace-write',
      developerInstructions: input.employee.instructions || undefined,
      ...(input.tools?.workspace || Object.keys(input.env || {}).length
        ? {
            config: {
              // API key placeholders and Abralo's key proxy, for the commands Codex runs.
              ...(Object.keys(input.env || {}).length ? { shell_environment_policy: { set: input.env } } : {}),
              mcp_servers: input.tools?.workspace ? {
                workspace: {
                  url: input.tools.workspace.url,
                  http_headers: input.tools.workspace.headers,
                  // Workspace tools are first-party, locally authenticated, and
                  // enforce their own permission checks. Keep them callable even
                  // when the native command policy is `never` (Full access).
                  default_tools_approval_mode: 'approve',
                },
              } : {},
            },
          }
        : {}),
    };
    // Thread settings are fixed when a Codex thread is created/resumed. This
    // adapter deliberately keeps loaded threads attached to the app-server, so
    // refresh the effective permissions on every turn as well. In particular,
    // a thread used for review must not remain read-only on its next execution task.
    const sandboxPolicy: SandboxPolicy = input.readOnly
      ? { type: 'readOnly', networkAccess: false }
      : input.employee.permissionMode === 'bypass'
        ? { type: 'dangerFullAccess' }
        : {
            type: 'workspaceWrite',
            writableRoots: [input.employee.cwd || process.cwd(), ...(input.directories || [])].map((path) => resolve(path)),
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          };
    let prompt = input.prompt;
    let threadId: string;
    // A newly saved API key changes the commands' environment, which only applies when a
    // thread is resumed: reload the thread when it changes.
    const envKey = JSON.stringify(input.env || {});
    if (input.sessionId && this.threadEnv.get(input.sessionId) !== undefined && this.threadEnv.get(input.sessionId) !== envKey)
      this.loadedThreads.delete(input.sessionId);
    if (input.sessionId && this.loadedThreads.has(input.sessionId)) {
      threadId = input.sessionId;
    } else if (input.sessionId) {
      try {
        threadId = (
          await this.request('thread/resume', { ...opts, threadId: input.sessionId }, 15000)
        ).thread.id;
      } catch (error) {
        console.warn(
          `Codex session ${input.sessionId} could not be resumed; starting a fresh session: ${String(error)}`,
        );
        threadId = (await this.request('thread/start', opts)).thread.id;
        if (input.resumeContext)
          prompt =
            'Earlier conversation for continuity (the previous Codex session could not be resumed):\n' +
            input.resumeContext +
            '\n\nCurrent request:\n' +
            prompt;
      }
    } else {
      threadId = (await this.request('thread/start', opts)).thread.id;
    }
    const live: { threadId: string; turnId?: string; pending: string[] } = {
      threadId,
      pending: [],
    };
    this.liveRuns.set(input.id, live);
    const flushSteers = () => {
      if (!live.turnId || !live.pending.length) return;
      const messages = live.pending.splice(0);
      void this.request(
        'turn/steer',
        {
          threadId: live.threadId,
          expectedTurnId: live.turnId,
          input: messages.map((text) => ({ type: 'text', text, text_elements: [] })),
        },
        15000,
      ).catch(() => {
        live.pending.unshift(...messages);
      });
    };
    // Keep using the session already attached to this app-server process.
    // Resuming it again can block while trying to reopen its active writer.
    this.loadedThreads.add(threadId);
    this.threadEnv.set(threadId, envKey);
    input.emit({ type: 'session', data: { id: threadId } });
    let turnId: string | undefined;
    let settled = false;
    let abortRequested = false;
    let interruptSent = false;
    let completing = false;
    let lastTextItem: string | undefined;
    await new Promise<void>((resolve, reject) => {
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        this.liveRuns.delete(input.id);
        this.events.off('message', onMessage);
        this.events.off('failure', onFailure);
        input.signal.removeEventListener('abort', abort);
        err ? reject(err) : resolve();
      };
      const onFailure = (e: Error) => finish(providerLimitFromError(e, 'codex') || e);
      const abort = () => {
        abortRequested = true;
        if (turnId && !interruptSent && !settled && !completing) {
          interruptSent = true;
          this.request('turn/interrupt', { threadId, turnId }, 15000).catch((e) => finish(e));
        }
      };
      const onMessage = (m: any) => {
        try {
          const p = m.params || {};
          if (p.threadId !== threadId) return;
          if (m.id !== undefined) {
            void (async () => {
              try {
                if (m.method === 'item/tool/requestUserInput') {
                  // Questions belong in the conversation, not a separate form. Codex
                  // has no switch for this prompt, so tell it to ask in its reply.
                  const redirect = 'Not answered here. Ask this in your reply to the human, with any options and your recommendation, then end your turn. Their next message is the answer.';
                  this.respond(m.id, {
                    answers: Object.fromEntries(
                      (p.questions || []).map((q: any) => [q.id, { answers: [redirect] }]),
                    ),
                  });
                } else if (m.method === 'mcpServer/elicitation/request') {
                  const internalToolApproval =
                    (p.serverName === 'workspace' || input.employee.permissionMode === 'bypass') &&
                    p._meta?.codex_approval_kind === 'mcp_tool_call';
                  const result =
                    internalToolApproval &&
                    (input.readOnly || input.employee.permissionMode !== 'ask')
                      ? { allow: true, content: null }
                      : await input.decide({
                          kind: 'permission',
                          title: p.message || 'Allow this connected tool?',
                          detail: p,
                        });
                  this.respond(m.id, {
                    action: result.allow && !input.signal.aborted ? 'accept' : 'decline',
                    content: result.content || null,
                  });
                } else if (m.method === 'item/permissions/requestApproval') {
                  const result = await input.decide({
                    kind: 'permission',
                    title: p.reason || 'Additional permissions requested',
                    detail: p,
                  });
                  this.respond(m.id, {
                    permissions: result.allow && !input.signal.aborted ? p.permissions : {},
                    scope: 'turn',
                  });
                } else if (m.method?.includes('requestApproval')) {
                  const result = await input.decide({
                    kind: 'permission',
                    title: p.command || p.reason || 'Permission requested',
                    detail: p,
                    method: m.method,
                    nativeId: m.id,
                  });
                  this.respond(m.id, {
                    decision: result.allow && !input.signal.aborted ? 'accept' : 'decline',
                  });
                } else {
                  this.child?.stdin.write(
                    JSON.stringify({
                      id: m.id,
                      error: { code: -32601, message: 'Unsupported host request' },
                    }) + '\n',
                  );
                }
              } catch {
                this.respond(m.id, { decision: 'cancel' });
              }
            })();
            return;
          }
          if (m.method === 'turn/started') {
            turnId = p.turn.id;
            live.turnId = turnId;
            flushSteers();
            if (abortRequested) abort();
          }
          if (m.method === 'item/agentMessage/delta') {
            if (lastTextItem && p.itemId && lastTextItem !== p.itemId)
              input.emit({ type: 'text', text: '\n\n' });
            lastTextItem = p.itemId || lastTextItem;
            input.emit({ type: 'text', text: p.delta });
          }
          if (m.method === 'item/started' || m.method === 'item/completed') {
            const item = p.item;
            if (m.method === 'item/completed' && item?.type === 'agentMessage')
              input.emit({ type: 'final', text: item.text || '' });
            if (item?.type !== 'agentMessage' && item?.type !== 'userMessage')
              input.emit({
                type: 'activity',
                id: item.id,
                data: {
                  id: item.id,
                  type: item.type,
                  title:
                    item.type === 'reasoning' ? 'Thinking' : item.command || item.tool || item.type,
                  detail: item.type === 'reasoning' ? '' : JSON.stringify(item).slice(0, 30000),
                  state:
                    item.status === 'failed'
                      ? 'failed'
                      : m.method.endsWith('completed')
                        ? 'complete'
                        : 'running',
                },
              });
          }
          if (m.method === 'item/commandExecution/outputDelta')
            input.emit({
              type: 'activity',
              id: p.itemId,
              data: {
                id: p.itemId,
                type: 'commandExecution',
                append: p.delta,
                state: 'running',
              },
            });
          if (m.method === 'turn/diff/updated')
            input.emit({ type: 'diff', data: { diff: p.diff } });
          if (m.method === 'thread/tokenUsage/updated')
            input.emit({ type: 'usage', data: p.tokenUsage });
          if (m.method === 'error')
            input.emit({
              type: 'activity',
              data: {
                id: `error-${Date.now()}`,
                title: p.error?.message || 'Provider error',
                type: 'error',
                state: 'failed',
              },
            });
          if (m.method === 'turn/completed') {
            if (completing) return;
            completing = true;
            const t = p.turn;
            void (async () => {
              // Interrupt ends model generation, but native terminal sessions can
              // outlive the turn. Stop only this thread's terminals, and don't
              // acknowledge cancellation until the provider confirms cleanup.
              const cancelled =
                abortRequested || input.signal.aborted || t.status === 'interrupted';
              if (cancelled) {
                try {
                  await this.request('thread/backgroundTerminals/clean', { threadId }, 15000);
                } catch (error) {
                  throw new Error(
                    `Codex cancellation cleanup failed; tool termination is unconfirmed: ${String(error)}`,
                  );
                }
              }
              if (!settled) {
                if (t.status === 'failed') {
                  const error = new Error(t.error?.message || 'Codex turn failed');
                  if (this.credential?.current() && /401|incorrect api key|invalid_api_key/i.test(error.message))
                    throw new Error('OpenAI did not accept the saved API key. Replace it in Settings, then retry this task.');
                  throw providerLimitFromError(error, 'codex') || error;
                }
                input.emit({ type: 'complete', data: { cancelled } });
                finish();
              }
            })().catch(finish);
          }
        } catch (error) {
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      };
      this.events.on('message', onMessage);
      this.events.on('failure', onFailure);
      input.signal.addEventListener('abort', abort, { once: true });
      if (input.signal.aborted) {
        input.emit({ type: 'complete', data: { cancelled: true } });
        finish();
        return;
      }
      const attachments = input.attachments
        .filter((a) => a.mime.startsWith('image/'))
        .map((a) => ({ type: 'localImage', path: a.path }));
      const files = input.attachments
        .filter((a) => !a.mime.startsWith('image/'))
        .map((a) => `Attachment ${a.name}: ${a.path}`)
        .join('\n');
      this.request('turn/start', {
        threadId,
        cwd: input.employee.cwd || undefined,
        model: input.employee.model || undefined,
        approvalPolicy: opts.approvalPolicy,
        sandboxPolicy,
        clientUserMessageId: input.id,
        input: [
          { type: 'text', text: prompt + (files ? '\n' + files : ''), text_elements: [] },
          ...attachments,
        ],
      })
        .then((r) => {
          turnId = r.turn.id;
          live.turnId = turnId;
          flushSteers();
          if (input.signal.aborted) abort();
        })
        .catch(finish);
    });
  }
  /** Restart with the current credential. Only call while no Codex task is running. */
  async reconnect() {
    const child = this.child;
    this.child = undefined;
    this.ready = undefined;
    this.quota = undefined;
    this.loadedThreads.clear();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Codex is reconnecting.'));
    }
    this.pending.clear();
    if (child?.pid) await killTree(child.pid);
  }
  async dispose() {
    this.loadedThreads.clear();
    if (this.child?.pid) await killTree(this.child.pid);
  }
}
