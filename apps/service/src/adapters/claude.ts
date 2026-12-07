import { createHash } from 'node:crypto';
import type { Executable } from '../../../../packages/host/src/index.js';
import { connectionTools } from '../connection-tools.js';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { readFileSync } from 'node:fs';
import { executable, execFileAsync } from '../../../../packages/host/src/index.js';
import type { Adapter, ProviderInfo, RunInput } from '../../../../packages/contracts/src/index.js';
import type { ProviderCredential } from '../provider-keys.js';
import { providerLimitFromError } from './provider-limit.js';
/** Helper results are kept for the whole session: the handover address only answers once. */
const HELPER_TTL_MS = '2000000000';
/** How long a finished reply may wait on background commands before the task is closed. */
export const BACKGROUND_GRACE_MS = Number(process.env.ABRALO_BACKGROUND_GRACE_MS) || 15 * 60_000;
const LIMITS_TTL = 60000;
type LimitWindow = { usedPercent: number; windowDurationMins: number; resetsAt: number; label: string };
export type ClaudeLimits = { rateLimitsByLimitId: Record<string, { primary?: LimitWindow; secondary?: LimitWindow }> };
type UsageWindow = { utilization: number | null; resets_at: string | null } | null | undefined;

function limitWindow(value: UsageWindow, label: string, windowDurationMins: number): LimitWindow | undefined {
  if (!value || typeof value.utilization !== 'number' || !value.resets_at) return undefined;
  const reset = Date.parse(value.resets_at);
  if (!Number.isFinite(reset)) return undefined;
  // Whole seconds keep the reset stable across readings, so usage trends line up.
  return { usedPercent: Math.min(100, Math.max(0, value.utilization)), windowDurationMins, resetsAt: Math.round(reset / 1000), label };
}

/** Map Claude Code's /usage response onto the shared provider-limit shape. */
export function claudeLimits(usage: { rate_limits_available?: boolean; rate_limits?: Record<string, any> | null }): ClaudeLimits | undefined {
  const limits = usage?.rate_limits;
  if (!usage?.rate_limits_available || !limits) return undefined;
  const buckets: ClaudeLimits['rateLimitsByLimitId'] = {};
  const plan = { primary: limitWindow(limits.five_hour, 'This session', 300), secondary: limitWindow(limits.seven_day, 'This week', 10080) };
  if (plan.primary || plan.secondary) buckets.plan = plan;
  for (const [key, name] of [['seven_day_opus', 'Opus'], ['seven_day_sonnet', 'Sonnet']] as const) {
    const primary = limitWindow(limits[key], `${name} this week`, 10080);
    if (primary) buckets[key] = { primary };
  }
  for (const scoped of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
    const name = String(scoped?.display_name || '').slice(0, 60);
    const primary = name && limitWindow(scoped, `${name} this week`, 10080);
    if (primary) buckets['model.' + name.toLowerCase().replace(/[^a-z0-9]+/g, '-')] = { primary };
  }
  return Object.keys(buckets).length ? { rateLimitsByLimitId: buckets } : undefined;
}

async function readClaudeAuthStatus(bin: Executable): Promise<any> {
  let stdout: string;
  try {
    stdout = (await execFileAsync(bin.command, [...bin.args, 'auth', 'status'], {
      windowsHide: true,
      timeout: 20000,
    })).stdout;
  } catch (error: any) {
    // `claude auth status` intentionally exits 1 when signed out, while still
    // returning the JSON state that Abralo needs to offer sign-in.
    if (typeof error?.stdout === 'string' && error.stdout.trim().startsWith('{')) {
      stdout = error.stdout;
    } else {
      throw new Error(
        'Could not read Claude Code account status: ' + (error instanceof Error ? error.message : String(error)),
      );
    }
  }

  let auth: any;
  try {
    auth = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      'Claude Code returned invalid account-status JSON: ' + (error instanceof Error ? error.message : String(error)),
    );
  }
  if (typeof auth?.loggedIn !== 'boolean') {
    throw new Error('Claude Code account status did not include a login state.');
  }
  return auth;
}

export class ClaudeAdapter implements Adapter {
  private discovery = new Set<{ controller: AbortController; stream?: ReturnType<typeof query>; release: () => void }>();
  private limits?: { at: number; value: ClaudeLimits | undefined };
  private limitsPending?: Promise<ClaudeLimits | undefined>;
  credential?: ProviderCredential;
  constructor(public binary?: Executable) {}
  /** Runs that can take a message mid-task, by run id. */
  private live = new Map<string, { push: (text: string) => boolean }>();
  /**
   * Add a message to a running task. Claude reads it after its current step. A message
   * that arrives while Claude is writing its final answer gets its own answer, and the
   * run stays open until then. Returns false once the run is finishing.
   */
  async steer(runId: string, message: string) {
    return this.live.get(runId)?.push(message) ?? false;
  }
  /**
   * With a saved API key, Claude Code fetches it once from loopback. The key stays out of the
   * environment, so agents' shells and child tools never inherit it. The official address is
   * pinned so a project's own settings cannot send the key elsewhere.
   */
  private async billing() {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.CLAUDECODE;
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    if (!this.credential?.current()) return { env, options: {} };
    for (const name of ['CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'])
      delete env[name];
    env.CLAUDE_CODE_API_KEY_HELPER_TTL_MS = HELPER_TTL_MS;
    const url = await this.credential.handover();
    const node = process.execPath.replaceAll('\\', '/');
    return {
      env,
      options: {
        settings: {
          apiKeyHelper: `"${node}" -e "fetch('${url}').then(r=>r.ok?r.text():process.exit(1)).then(t=>process.stdout.write(t))"`,
          env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' },
        },
      },
    };
  }
  async info(): Promise<ProviderInfo> {
    const bin = this.binary || executable('claude');
    if (!bin)
      return {
        harness: 'claude',
        installed: false,
        authenticated: false,
        version: '',
        detail: 'Install Claude Code, then sign in.',
      };
    const problem = this.credential?.problem();
    if (problem)
      return { harness: 'claude', installed: true, authenticated: false, authMethod: 'api_key', version: '', detail: problem };
    const apiKey = this.credential?.current();
    if (apiKey)
      return {
        harness: 'claude',
        installed: true,
        authenticated: true,
        authMethod: 'api_key',
        version: 'native Claude Code',
        detail: 'Anthropic API key · billed by use',
        accountKey: 'key-' + apiKey.id,
        ...(await this.catalogue(bin)),
      };
    try {
      const auth = await readClaudeAuthStatus(bin);
      return {
        harness: 'claude',
        installed: true,
        authenticated: auth.loggedIn && auth.authMethod === 'claude.ai',
        version: 'native Claude Code',
        detail: auth.loggedIn
          ? `${auth.authMethod} · ${auth.subscriptionType || auth.apiProvider}`
          : 'Sign in with Claude Code',
        accountKey: createHash('sha256').update(JSON.stringify([auth.email, auth.accountUuid, auth.orgUuid, auth.authMethod])).digest('hex'),
        ...(auth.loggedIn ? await this.catalogue(bin) : { models: [] }),
      };
    } catch (error) {
      return {
        harness: 'claude',
        installed: true,
        authenticated: null,
        version: '',
        detail: 'Could not check Claude Code on this host: ' + (error instanceof Error ? error.message : String(error)),
      };
    }
  }
  private async control<T>(bin: Executable, use: (stream: ReturnType<typeof query>) => Promise<T>): Promise<T> {
    // Initialize the native SDK control channel without submitting a user turn.
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    async function* emptyInput(): AsyncGenerator<any> { await gate; }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const { env, options: billing } = await this.billing();
    const discovery: { controller: AbortController; stream?: ReturnType<typeof query>; release: () => void } = { controller, release };
    this.discovery.add(discovery);
    let stream: ReturnType<typeof query> | undefined;
    try {
      stream = query({ prompt: emptyInput(), options: {
      pathToClaudeCodeExecutable: bin.args[0] || bin.command,
      abortController: controller, env, ...billing, persistSession: false,
      tools: [], mcpServers: {}, strictMcpConfig: true, settingSources: [],
      } });
      discovery.stream = stream;
      return await use(stream);
    } finally {
      clearTimeout(timer); release(); stream?.close(); this.discovery.delete(discovery);
    }
  }
  private async catalogue(bin: Executable): Promise<Pick<ProviderInfo, 'models' | 'catalogueError'>> {
    try {
      const models = await this.control(bin, stream => stream.supportedModels());
      return { models: models.map(m => ({ id: m.resolvedModel || m.value, name: m.displayName, aliases: [m.value], isDefault: m.value === 'default' })) };
    } catch {
      return { catalogueError: 'Could not refresh Claude models. Your saved choices are still available.' };
    }
  }
  /** Plan allowance from Claude Code's /usage data. Cached briefly and shared by every open Usage panel. */
  readLimits(): Promise<ClaudeLimits | undefined> {
    // API keys have no plan allowance.
    if (this.credential?.current() || this.credential?.problem()) {
      this.limits = undefined;
      return Promise.resolve(undefined);
    }
    if (this.limits && Date.now() - this.limits.at < LIMITS_TTL) return Promise.resolve(this.limits.value);
    if (this.limitsPending) return this.limitsPending;
    const bin = this.binary || executable('claude');
    if (!bin) return Promise.resolve(undefined);
    const work = this.control(bin, stream =>
      stream.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }))
      .then(usage => {
        const value = claudeLimits(usage);
        this.limits = { at: Date.now(), value };
        return value;
      })
      // Keep the last reading if a refresh fails; never block the panel on it.
      .catch(() => this.limits?.value)
      .finally(() => { this.limitsPending = undefined; });
    this.limitsPending = work;
    return work;
  }
  async run(input: RunInput) {
    if (input.signal.aborted) {
      input.emit({ type: 'complete', data: { cancelled: true } });
      return;
    }
    const bin = this.binary || executable('claude');
    if (!bin) throw new Error('Claude Code is not installed');
    const problem = this.credential?.problem();
    if (problem) throw new Error(problem);
    if (!this.credential?.current()) {
      const auth = await readClaudeAuthStatus(bin);
      if (!auth.loggedIn || auth.authMethod !== 'claude.ai')
        throw new Error('Claude Code needs sign-in. Open Connections, sign in or add an Anthropic API key, then retry this task.');
    }
    const { env, options: billing } = await this.billing();
    // API key placeholders and Abralo's key proxy for this task.
    Object.assign(env, input.env || {});
    // Claude Code then says when it is really idle, after any background work.
    env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';
    const controller = new AbortController();
    let stream: ReturnType<typeof query> | undefined;
    let stopping: Promise<Error | undefined> | undefined;
    const abort = () => {
      if (stopping) return;
      stopping = (async () => {
        let timer: NodeJS.Timeout | undefined;
        try {
          // Give this session's CLI a chance to stop its tools before closing
          // its transport. Aborting the SDK first can orphan native children.
          if (stream)
            await Promise.race([
              stream.interrupt(),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Interrupt timed out')), 15000);
              }),
            ]);
          return undefined;
        } catch (error) {
          return new Error(
            `Claude cancellation cleanup failed; tool termination is unconfirmed: ${String(error)}`,
          );
        } finally {
          if (timer) clearTimeout(timer);
          controller.abort();
        }
      })();
    };
    input.signal.addEventListener('abort', abort, { once: true });
    if (input.signal.aborted) abort();
    let received = false;
    let paragraphBreak = false;
    // A reply can end while background commands still run; Claude Code then wakes the agent
    // when they finish. The task is over only when Claude Code reports it is idle.
    const background = new Map<string, string>();
    let stateEvents = false;
    let lastResult: any;
    let finished = false;
    let graceTimer: NodeJS.Timeout | undefined;
    let graceExpired = false;
    const showBackground = () =>
      input.emit({
        type: 'activity',
        id: 'background-work',
        data: {
          type: 'tool',
          title: background.size
            ? `Working in the background: ${background.size} ${background.size === 1 ? 'command' : 'commands'} running`
            : 'Background work finished',
          detail: [...background.values()].join('\n'),
          state: background.size ? 'running' : 'complete',
        },
      });
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(graceTimer);
      close();
      const m = lastResult || {};
      if (!received && m.result) input.emit({ type: 'text', text: m.result });
      input.emit({ type: 'final', text: m.result || '' });
      input.emit({ type: 'complete', data: { cancelled: false } });
    };
    // Each thinking block is its own step so it appears where it happened.
    let thinkingCount = 0;
    const openThinking = new Map<number, string>();
    const finishThinking = (id: string) =>
      input.emit({
        type: 'activity',
        id,
        data: { id, type: 'reasoning', title: 'Thinking', state: 'complete' },
      });
    const blocks: any[] = [{ type: 'text', text: input.prompt }];
    for (const a of input.attachments) {
      if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(a.mime))
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: a.mime,
            data: readFileSync(a.path).toString('base64'),
          },
        });
      else blocks.push({ type: 'text', text: `Attachment ${a.name}: ${a.path}` });
    }
    // The input stays open while the task runs, so messages can be added mid-task.
    const queue: any[] = [];
    let wake: (() => void) | undefined;
    let open = true;
    // Messages added since Claude last started writing; each still needs an answer.
    let unanswered = 0;
    const close = () => {
      open = false;
      this.live.delete(input.id);
      wake?.();
    };
    const user = (content: any) => ({
      type: 'user' as const,
      message: { role: 'user' as const, content },
      parent_tool_use_id: null,
      session_id: input.sessionId || '',
      priority: 'next' as const,
    });
    this.live.set(input.id, {
      push: (text) => {
        if (!open || input.signal.aborted) return false;
        unanswered++;
        queue.push(user([{ type: 'text', text }]));
        wake?.();
        return true;
      },
    });
    // Stopping ends the input too, so the stream can finish.
    input.signal.addEventListener('abort', close, { once: true });
    async function* prompt() {
      yield user(blocks);
      while (open) {
        while (queue.length) yield queue.shift();
        if (!open) break;
        await new Promise<void>((resolve) => (wake = resolve));
        wake = undefined;
      }
    }
    try {
      stream = query({
        prompt: prompt(),
        options: {
          pathToClaudeCodeExecutable: bin.args[0] || bin.command,
          cwd: input.employee.cwd,
          ...(input.directories?.length ? { additionalDirectories: input.directories } : {}),
          model: input.employee.model || undefined,
          resume: input.sessionId,
          abortController: controller,
          env,
          ...billing,
          includePartialMessages: true,
          perTaskStopAffordance: false,
          permissionMode: input.readOnly
            ? 'plan'
            : input.employee.permissionMode === 'bypass'
              ? 'bypassPermissions'
              : input.employee.permissionMode === 'ask'
                ? 'default'
                : 'auto',
          allowDangerouslySkipPermissions:
            !input.readOnly && input.employee.permissionMode === 'bypass',
          settingSources: input.nativeMcp ? ['user', 'project'] : ['project'],
          systemPrompt: {
            type: 'preset',
            preset: 'claude_code',
            append: input.employee.instructions,
          },
          mcpServers: input.tools,
          strictMcpConfig: !input.nativeMcp,
          // Questions belong in the conversation, not a separate form: ask in the reply.
          disallowedTools: ['AskUserQuestion'],
          canUseTool: async (toolName, args) => {
            if (input.signal.aborted) return { behavior: 'deny', message: 'The run was cancelled' };
            if (
              input.tools?.workspace &&
              ['workspace_browser', 'workspace_desktop'].some((name) => toolName === 'mcp__workspace__' + name)
            )
              return { behavior: 'allow', updatedInput: args };
            if (
              input.tools?.workspace &&
              connectionTools.some((name) => toolName === 'mcp__workspace__' + name)
            )
              return { behavior: 'allow', updatedInput: args };
            if (
              toolName.startsWith('mcp__workspace__') &&
              (input.readOnly || input.employee.permissionMode !== 'ask')
            )
              return { behavior: 'allow', updatedInput: args };
            const result = await input.decide({
              kind: toolName === 'AskUserQuestion' ? 'question' : 'permission',
              title: toolName,
              detail: args,
              questions: (args as any).questions,
            });
            if (result.allow === false || input.signal.aborted)
              return { behavior: 'deny', message: 'Declined by the user' };
            return {
              behavior: 'allow',
              updatedInput: { ...args, ...(result.answers ? { answers: result.answers } : {}) },
            };
          },
        },
      });
      if (input.tools) await stream.setMcpServers(input.tools);
      for await (const raw of stream) {
        const m: any = raw;
        if (m.type === 'system' && m.subtype === 'init') {
          input.emit({ type: 'session', data: { id: m.session_id } });
          if (input.tools?.workspace)
            input.emit({
              type: 'activity',
              id: 'workspace-tools',
              data: {
                type: 'connection',
                title: 'Workspace tools',
                state: 'complete',
                detail: JSON.stringify(m.mcp_servers),
              },
            });
        }
        if (m.type === 'stream_event' && !m.parent_tool_use_id) {
          const ev = m.event;
          // A new model reply includes every message queued before it began.
          if (ev.type === 'message_start') unanswered = 0;
          // Text written between tool calls arrives as separate blocks. Keep them as
          // separate paragraphs instead of running sentences together.
          if (ev.type === 'content_block_start' && ev.content_block?.type === 'text' && received)
            paragraphBreak = true;
          if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta') {
            if (paragraphBreak && ev.delta.text.trim()) {
              input.emit({ type: 'text', text: '\n\n' });
              paragraphBreak = false;
            }
            received = true;
            input.emit({ type: 'text', text: ev.delta.text });
          }
          if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
            const id = `thinking-${++thinkingCount}`;
            openThinking.set(ev.index, id);
            input.emit({
              type: 'activity',
              id,
              data: { id, type: 'reasoning', title: 'Thinking', state: 'running' },
            });
          }
          if (ev.type === 'content_block_stop' && openThinking.has(ev.index)) {
            finishThinking(openThinking.get(ev.index)!);
            openThinking.delete(ev.index);
          }
        }
        if (m.type === 'assistant') {
          for (const block of m.message?.content || []) {
            if (block.type === 'tool_use')
              input.emit({
                type: 'activity',
                id: block.id,
                data: {
                  id: block.id,
                  type: 'tool',
                  title: block.name,
                  detail: JSON.stringify(block.input).slice(0, 30000),
                  state: 'running',
                },
              });
          }
        }
        if (m.type === 'user') {
          for (const b of m.message?.content || [])
            if (b.type === 'tool_result')
              // The result completes the tool's own step: keep its name and input, add the output.
              input.emit({
                type: 'activity',
                id: b.tool_use_id,
                data: {
                  id: b.tool_use_id,
                  type: 'tool',
                  append:
                    '\n\nResult:\n' +
                    (typeof b.content === 'string'
                      ? b.content.slice(0, 30000)
                      : JSON.stringify(b.content).slice(0, 30000)),
                  state: b.is_error ? 'failed' : 'complete',
                },
              });
        }
        if (m.type === 'result') {
          for (const id of openThinking.values()) finishThinking(id);
          openThinking.clear();
          input.emit({
            type: 'usage',
            data: {
              usage: m.usage,
              modelUsage: m.modelUsage,
              total_cost_usd: m.total_cost_usd,
              source: 'observed workspace turn',
            },
          });
          if (input.signal.aborted) {
            close();
            break;
          }
          // A message arrived while this answer was being written: Claude answers it next.
          if (!m.is_error && unanswered > 0 && open) continue;
          if (m.is_error) {
            close();
            const error = new Error(m.errors?.join('\n') || m.result || 'Claude turn failed');
            throw providerLimitFromError(error, 'claude') || error;
          }
          lastResult = m;
          // Background commands still running, or Claude Code will say when it is idle:
          // keep the task open, so a message from the human joins it instead of starting another.
          if (background.size || stateEvents) {
            if (background.size) showBackground();
            // A command that never ends (a dev server, say) must not hold the task open forever.
            clearTimeout(graceTimer);
            graceTimer = setTimeout(() => {
              graceExpired = true;
              stream?.close();
            }, BACKGROUND_GRACE_MS);
            continue;
          }
          finish();
          break;
        }
        if (m.type === 'system' && m.subtype === 'background_tasks_changed') {
          background.clear();
          for (const t of m.tasks || []) if (!t.ambient) background.set(t.task_id, t.description || t.task_type || 'command');
          showBackground();
        }
        if (m.type === 'system' && m.subtype === 'session_state_changed') {
          stateEvents = true;
          if (m.state === 'running') clearTimeout(graceTimer);
          // The authoritative end of the task: replies, queued messages and background work are all done.
          if (m.state === 'idle' && lastResult && !background.size && unanswered === 0) {
            finish();
            break;
          }
        }
      }
      // The stream ended while the task waited for background work (or its grace period ran out).
      if (!finished && lastResult && !input.signal.aborted) finish();
      if (input.signal.aborted) {
        const error = await stopping;
        if (error) throw error;
        input.emit({ type: 'complete', data: { cancelled: true } });
      }
    } catch (e) {
      // Closing the stream after the grace period is expected, not a failure.
      if (graceExpired && !input.signal.aborted && lastResult) {
        finish();
        return;
      }
      if (input.signal.aborted) {
        const error = await stopping;
        if (error) throw error;
        input.emit({ type: 'complete', data: { cancelled: true } });
        return;
      }
      const message = e instanceof Error ? e.message : String(e);
      if (/oauth session expired|could not be refreshed|refresh token.*expired/i.test(message))
        throw new Error('Claude sign-in expired. Sign in again with Claude Code, then retry this task.');
      if (this.credential?.current() && /invalid (x-)?api[ -]key|authentication_error|apiKeyHelper/i.test(message))
        throw new Error('Anthropic did not accept the saved API key. Replace it in Settings, then retry this task.');
      throw providerLimitFromError(e, 'claude') || e;
    } finally {
      close();
      clearTimeout(graceTimer);
      input.signal.removeEventListener('abort', close);
      input.signal.removeEventListener('abort', abort);
      stream?.close();
    }
  }
  async dispose() {
    for (const discovery of this.discovery) {
      discovery.controller.abort();
      discovery.release();
      discovery.stream?.close();
    }
  }
}
