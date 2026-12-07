import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const launched: { args: string[]; sent: any[]; pid: number }[] = [];
const killed: number[] = [];
const queries: any[] = [];
let authCalls = 0;
vi.mock('../packages/host/src/index.js', async (original) => ({
  ...(await original<any>()),
  executable: () => ({ command: 'fake', args: [] }),
  execFileAsync: async () => { authCalls++; return { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) }; },
  killTree: async (pid: number) => { killed.push(pid); },
  launch: (_name: string, args: string[]) => {
    const child: any = new EventEmitter();
    const entry = { args, sent: [] as any[], pid: 4000 + launched.length };
    let type = 'chatgpt';
    child.pid = entry.pid;
    child.stdout = new PassThrough();
    child.stderr = new EventEmitter();
    child.stdin = { writable: true, write: (line: string) => {
      const m = JSON.parse(line); entry.sent.push(m);
      if (m.method === 'account/login/start') type = 'apiKey';
      if (m.id) setImmediate(() => child.stdout.write(JSON.stringify({ id: m.id, result:
        m.method === 'account/read' ? { account: { type, email: 'x@example.com' } }
        : m.method === 'model/list' ? { data: [{ id: 'gpt', displayName: 'GPT' }] } : {} }) + '\n'));
    } };
    launched.push(entry);
    return child;
  },
}));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: ({ options }: any) => {
    queries.push(options);
    return {
      supportedModels: async () => [{ value: 'default', displayName: 'Sonnet' }], close() {}, interrupt: async () => {},
      usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({}),
      async *[Symbol.asyncIterator]() { yield { type: 'result', is_error: false, result: 'done', usage: {} }; },
    };
  },
}));
const { Store } = await import('../apps/service/src/store.js');
const { createApp } = await import('../apps/service/src/app.js');
const KEY = 'sk-test-' + 'A1b2'.repeat(10);
const roots: string[] = [];
const realFetch = globalThis.fetch;
let status = 200;
let requests: any[] = [];
beforeEach(() => {
  launched.length = killed.length = queries.length = 0; authCalls = 0; status = 200; requests = [];
  vi.stubGlobal('fetch', async (url: any, init: any) => {
    if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, init);
    requests.push({ url: String(url), headers: init?.headers });
    if (status === 0) throw new Error('offline');
    return new Response('{}', { status });
  });
});
afterEach(() => { vi.unstubAllGlobals(); for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }); });
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => { const p = join(dir, f); return statSync(p).isDirectory() ? files(p) : [p]; });
}
async function setup(dir = mkdtempSync(join(tmpdir(), 'abralo-keys-'))) {
  if (!roots.includes(dir)) roots.push(dir);
  const store = new Store(dir);
  const human = store.one("SELECT id FROM humans WHERE role='owner'") || store.createOwner('Owner');
  const { app, supervisor } = await createApp(store);
  const headers = { host: '127.0.0.1', cookie: 'workspace=' + store.newSession(human.id), 'x-workspace-request': '1' };
  const call = (method: any, url: string, payload?: any) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) });
  return { dir, store, app, supervisor, call };
}
const save = (s: any, h: string) => s.call('PUT', `/api/providers/${h}/api-key`, { key: KEY, billingConsent: true });
const run = (adapter: any) => adapter.run({ id: 'r', employee: { cwd: '', model: '', permissionMode: 'bypass', instructions: '' },
  prompt: 'hi', attachments: [], signal: new AbortController().signal, emit() {}, decide: async () => ({ allow: true }) });

it('keeps subscription sign-in unchanged without a key', async () => {
  const s = await setup();
  try {
    expect((await s.supervisor.adapters.claude.info()).authMethod).toBeUndefined();
    await run(s.supervisor.adapters.claude);
    expect(authCalls).toBe(2);
    expect(queries.every((q) => !q.settings)).toBe(true);
    expect((await s.supervisor.adapters.codex.info()).authenticated).toBe(true);
    expect(launched[0].args).toEqual(['app-server', '--stdio']);
  } finally { await s.app.close(); }
});

it('saves a Claude key, hands it over once and never exposes it', async () => {
  const s = await setup();
  try {
    const saved = await save(s, 'claude');
    expect(saved.statusCode).toBe(200);
    expect(requests[0]).toMatchObject({ url: 'https://api.anthropic.com/v1/models', headers: { 'x-api-key': KEY } });
    const listed = await s.call('GET', '/api/providers');
    expect(saved.body + listed.body).not.toContain(KEY);
    expect(listed.json().find((p: any) => p.harness === 'claude')).toMatchObject({ authenticated: true, authMethod: 'api_key' });
    await run(s.supervisor.adapters.claude);
    expect(authCalls).toBe(0);
    const options = queries.at(-1);
    expect(options.permissionMode).toBe('bypassPermissions');
    expect(JSON.stringify(options.env)).not.toContain(KEY);
    expect(options.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options.settings.env.ANTHROPIC_BASE_URL).toBe('https://api.anthropic.com');
    expect(JSON.stringify(options.settings)).not.toContain(KEY);
    const url = options.settings.apiKeyHelper.match(/http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{64}/)[0];
    expect(await (await realFetch(url)).text()).toBe(KEY);
    const second = await realFetch(url);
    expect([second.status, await second.text()]).toEqual([410, '']);
    for (const f of files(s.dir)) expect(readFileSync(f).includes(KEY)).toBe(false);
  } finally { await s.app.close(); }
});

it('gives Codex the key in memory only and reconnects on save and removal', async () => {
  const s = await setup();
  try {
    await s.supervisor.adapters.codex.info();
    expect((await save(s, 'codex')).statusCode).toBe(200);
    expect(killed).toEqual([4000]);
    expect(launched[1].args).toEqual(['-c', 'cli_auth_credentials_store="ephemeral"', 'app-server', '--stdio']);
    expect(launched[1].sent.find((m) => m.method === 'account/login/start').params).toEqual({ type: 'apiKey', apiKey: KEY });
    expect(await s.supervisor.adapters.codex.info()).toMatchObject({ authenticated: true, authMethod: 'api_key' });
    expect((await s.call('POST', '/api/providers/codex/login', {})).statusCode).toBe(409);
    expect((await s.call('DELETE', '/api/providers/codex/api-key')).statusCode).toBe(200);
    expect(launched.at(-1)!.args).toEqual(['app-server', '--stdio']);
    expect(files(s.dir).some((f) => f.includes('provider-key'))).toBe(false);
    expect((await s.supervisor.adapters.codex.info()).authMethod).toBeUndefined();
  } finally { await s.app.close(); }
});

it('survives a restart and refuses to bill another account when the key is unreadable', async () => {
  const first = await setup();
  await save(first, 'claude');
  await first.app.close();
  const second = await setup(first.dir);
  expect(await second.supervisor.adapters.claude.info()).toMatchObject({ authenticated: true, authMethod: 'api_key' });
  await second.app.close();
  writeFileSync(join(first.dir, 'secret-provider-key-claude'), 'damaged');
  const third = await setup(first.dir);
  try {
    expect(await third.supervisor.adapters.claude.info()).toMatchObject({ authenticated: false, authMethod: 'api_key' });
    await expect(run(third.supervisor.adapters.claude)).rejects.toThrow('could not be read');
    expect((await third.call('DELETE', '/api/providers/claude/api-key')).statusCode).toBe(200);
    expect((await third.supervisor.adapters.claude.info()).authenticated).toBe(true);
  } finally { await third.app.close(); }
});

it('saves nothing without consent, when rejected, offline, malformed, or not the owner', async () => {
  const s = await setup();
  try {
    expect((await s.call('PUT', '/api/providers/claude/api-key', { key: KEY })).statusCode).toBe(400);
    const bad = await s.call('PUT', '/api/providers/claude/api-key', { key: 'short', billingConsent: true });
    expect(bad.json().error).toBe('That does not look like an API key.');
    expect((await s.call('PUT', '/api/providers/opencode/api-key', { key: KEY, billingConsent: true })).statusCode).toBe(400);
    for (const [code, expected] of [[401, 400], [403, 400], [500, 502], [0, 502]]) {
      status = code;
      const r = await save(s, 'codex');
      expect(r.statusCode).toBe(expected);
      expect(r.body).not.toContain(KEY);
    }
    status = 200;
    expect((await s.app.inject({ method: 'PUT', url: '/api/providers/claude/api-key', headers: { host: '127.0.0.1', 'x-workspace-request': '1' }, payload: { key: KEY, billingConsent: true } })).statusCode).toBe(401);
    expect(files(s.dir).some((f) => f.includes('provider-key'))).toBe(false);
  } finally { await s.app.close(); }
});

it('does not switch Codex accounts under a running task', async () => {
  const s = await setup();
  try {
    s.supervisor.active.set('run', new AbortController());
    expect((await save(s, 'codex')).statusCode).toBe(409);
    expect(files(s.dir).some((f) => f.includes('provider-key'))).toBe(false);
    s.supervisor.active.clear();
    expect((await save(s, 'codex')).statusCode).toBe(200);
  } finally { s.supervisor.active.clear(); await s.app.close(); }
});
