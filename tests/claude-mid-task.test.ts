import { expect, it, vi } from 'vitest';
const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: queryMock }));
vi.mock('../packages/host/src/index.js', () => ({
  executable: () => ({ command: 'fixture-claude', args: [] }),
  execFileAsync: async () => ({ stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) }),
}));
import { ClaudeAdapter } from '../apps/service/src/adapters/claude.js';

const start = { type: 'stream_event', parent_tool_use_id: null, event: { type: 'message_start' } };
const result = (text: string) => ({ type: 'result', subtype: 'success', is_error: false, result: text, usage: {} });

function run(script: (adapter: ClaudeAdapter, inputs: any[]) => AsyncGenerator<any>) {
  const adapter = new ClaudeAdapter();
  const emit = vi.fn();
  const controller = new AbortController();
  const inputs: any[] = [];
  queryMock.mockImplementation(({ prompt }) => {
    const reader = (async () => {
      for await (const m of prompt) inputs.push(m);
    })();
    return {
      close() {},
      async setMcpServers() {},
      [Symbol.asyncIterator]: () => script(adapter, inputs),
      reader,
    };
  });
  const done = adapter.run({
    id: 'run-1', prompt: 'Work', attachments: [], signal: controller.signal, emit,
    employee: { permissionMode: 'auto', instructions: '', cwd: '' }, decide: async () => ({ allow: true }),
  } as any);
  return { adapter, emit, done, controller };
}

it('reads a message sent mid-step in the same turn and finishes once', async () => {
  const r = run(async function* (adapter, inputs) {
    yield start;
    expect(await adapter.steer('run-1', 'You can reconnect to Railway')).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(inputs.map((m) => m.priority)).toEqual(['next', 'next']);
    yield start; // the next model call includes the queued message
    yield result('Done, using Railway.');
  });
  await r.done;
  expect(r.emit.mock.calls.filter(([e]) => e.type === 'complete')).toHaveLength(1);
  expect(await r.adapter.steer('run-1', 'too late')).toBe(false);
});

it('waits for a second answer when a message arrives while the final answer is being written', async () => {
  const order: string[] = [];
  const r = run(async function* (adapter) {
    yield start;
    await adapter.steer('run-1', 'One more thing');
    yield result('First answer.');
    order.push('first result seen');
    yield start;
    yield result('Second answer.');
  });
  await r.done;
  const finals = r.emit.mock.calls.filter(([e]) => e.type === 'final').map(([e]) => e.text);
  expect(order).toEqual(['first result seen']);
  expect(finals).toEqual(['Second answer.']);
  expect(r.emit.mock.calls.filter(([e]) => e.type === 'complete')).toHaveLength(1);
});

it('never offers Claude its separate question form', async () => {
  let options: any;
  queryMock.mockImplementation((args: any) => {
    options = args.options;
    return { close() {}, async setMcpServers() {}, async *[Symbol.asyncIterator]() { yield result('ok'); } };
  });
  await new ClaudeAdapter().run({
    id: 'run-q', prompt: 'Plan', attachments: [], signal: new AbortController().signal, emit: () => {},
    employee: { permissionMode: 'auto', instructions: '', cwd: '' }, decide: async () => ({ allow: true }),
  } as any);
  expect(options.disallowedTools).toContain('AskUserQuestion');
});

const state = (s: string) => ({ type: 'system', subtype: 'session_state_changed', state: s });
const tasks = (...ids: string[]) => ({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map((id) => ({ task_id: id, task_type: 'local_bash', description: 'sleep 20' })) });

it('keeps the task open while a background command runs, and finishes once Claude Code is idle', async () => {
  // The sequence Claude Code 2.1.332 produced for a background command (checked live).
  const r = run(async function* () {
    yield state('running');
    yield start;
    yield tasks('b1');
    yield result('started');
    await new Promise((resolve) => setTimeout(resolve, 20));
    yield tasks();
    yield start;
    yield result('bg done');
    yield state('idle');
  });
  await r.done;
  const events = r.emit.mock.calls.map(([e]) => e);
  expect(events.filter((e) => e.type === 'complete')).toHaveLength(1);
  // Nothing finished at the first reply.
  expect(events.findIndex((e) => e.type === 'complete')).toBeGreaterThan(events.findIndex((e) => e.type === 'activity' && e.data.state === 'complete' && e.id === 'background-work'));
  expect(events.filter((e) => e.type === 'final').map((e) => e.text)).toEqual(['bg done']);
  const steps = events.filter((e) => e.id === 'background-work').map((e) => e.data.title);
  expect(steps).toContain('Working in the background: 1 command running');
  expect(steps.at(-1)).toBe('Background work finished');
});

it('after a restart, treats a replayed notification and the real work as one task', async () => {
  // Today's incident: the first result belongs to a notification replayed from before the limit.
  const r = run(async function* () {
    yield state('running');
    yield start;
    yield result('Noted, that background check finished.');
    yield start;
    yield result('Picked up where I left off and finished Phase 2.');
    yield state('idle');
  });
  await r.done;
  const events = r.emit.mock.calls.map(([e]) => e);
  expect(events.filter((e) => e.type === 'complete')).toHaveLength(1);
  expect(events.filter((e) => e.type === 'final').map((e) => e.text)).toEqual(['Picked up where I left off and finished Phase 2.']);
});

it('with an older Claude Code that never reports idle, waits for background work to finish', async () => {
  const r = run(async function* () {
    yield start;
    yield tasks('b1');
    yield result('started');
    yield tasks();
    yield start;
    yield result('bg done');
  });
  await r.done;
  const events = r.emit.mock.calls.map(([e]) => e);
  expect(events.filter((e) => e.type === 'complete')).toHaveLength(1);
  expect(events.filter((e) => e.type === 'final').map((e) => e.text)).toEqual(['bg done']);
});

it('asks Claude Code to report when it is idle', async () => {
  let env: any;
  queryMock.mockImplementation((args: any) => {
    env = args.options.env;
    return { close() {}, async setMcpServers() {}, [Symbol.asyncIterator]: async function* () { yield result('ok'); } };
  });
  await new ClaudeAdapter().run({
    id: 'run-env', prompt: 'Work', attachments: [], signal: new AbortController().signal, emit: () => {},
    employee: { permissionMode: 'auto', instructions: '', cwd: '' }, decide: async () => ({ allow: true }),
  } as any);
  expect(env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS).toBe('1');
});

it('closes a task whose background command never ends after the grace period', async () => {
  vi.resetModules();
  process.env.ABRALO_BACKGROUND_GRACE_MS = '50';
  const { ClaudeAdapter: Adapter } = await import('../apps/service/src/adapters/claude.js');
  let closed = false;
  queryMock.mockImplementation(() => ({
    close() { closed = true; },
    async setMcpServers() {},
    [Symbol.asyncIterator]: async function* () {
      yield state('running');
      yield start;
      yield tasks('dev-server');
      yield result('The dev server is running.');
      // A dev server never finishes: nothing more arrives until the stream is closed.
      while (!closed) await new Promise((r) => setTimeout(r, 10));
    },
  }));
  const emit = vi.fn();
  await new Adapter().run({
    id: 'run-grace', prompt: 'Start the dev server', attachments: [], signal: new AbortController().signal, emit,
    employee: { permissionMode: 'auto', instructions: '', cwd: '' }, decide: async () => ({ allow: true }),
  } as any);
  delete process.env.ABRALO_BACKGROUND_GRACE_MS;
  const events = emit.mock.calls.map(([e]) => e);
  expect(closed).toBe(true);
  expect(events.filter((e) => e.type === 'complete')).toEqual([{ type: 'complete', data: { cancelled: false } }]);
  expect(events.filter((e) => e.type === 'final').map((e) => e.text)).toEqual(['The dev server is running.']);
});
