import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { Store, uid } from '../apps/service/src/store.js';
import { ConnectionBroker, registerConnectionRoutes } from '../apps/service/src/connections.js';

// A real local service that lets anyone connect and list tools, and refuses private tools
// until sign-in. Product Hunt works this way.
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

type Options = {
  labelled?: boolean;
  refusal?: 'http' | 'result';
  oauth?: boolean;
  /** Refuse even the first request without a sign-in or key. */
  closed?: boolean;
  apiKey?: string;
  refresh?: boolean;
};

async function standIn({ labelled = true, refusal = 'http', oauth = true, closed, apiKey, refresh }: Options = {}) {
  const tokens = new Set<string>(apiKey ? [apiKey] : []);
  const calls: { name: string; signedIn: boolean }[] = [];
  const exchanges: URLSearchParams[] = [];
  let issued = 0;
  const server = createServer(async (req, res) => {
    const origin = `http://127.0.0.1:${(server.address() as any).port}`;
    const url = new URL(req.url!, origin);
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = (value: any, status = 200, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };
    // Deliberately not the standard address: only the refusal says where it is.
    if (oauth && url.pathname === '/sign-in-details')
      return json({ resource: `${origin}/mcp`, authorization_servers: [origin], scopes_supported: ['basic'] });
    if (oauth && url.pathname === '/.well-known/oauth-authorization-server')
      return json({
        issuer: origin,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
      });
    if (oauth && url.pathname === '/register') return json({ ...JSON.parse(body), client_id: 'abralo-test' }, 201);
    if (oauth && url.pathname === '/token') {
      exchanges.push(new URLSearchParams(body));
      const token = 'token-' + ++issued;
      tokens.add(token);
      return json({ access_token: token, token_type: 'Bearer', ...(refresh ? { refresh_token: 'refresh-' + issued } : {}) });
    }
    if (url.pathname !== '/mcp' || req.method !== 'POST') return json({}, url.pathname === '/mcp' ? 405 : 404);
    const message = JSON.parse(body);
    const signedIn = tokens.has((req.headers.authorization || '').replace('Bearer ', ''));
    const challenge = `Bearer error="invalid_token", resource_metadata="${origin}/sign-in-details", scope="drafts:read drafts:write"`;
    if (closed && !signedIn)
      return json({ error: 'invalid_token' }, 401, oauth ? { 'www-authenticate': challenge } : {});
    const reply = (result: any) => json({ jsonrpc: '2.0', id: message.id, result });
    if (message.method === 'initialize')
      return reply({
        protocolVersion: message.params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'stand-in', version: '1' },
      });
    if (message.method === 'tools/list') {
      const tool = (name: string, type: string) => ({
        name,
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
        ...(labelled ? { _meta: { securitySchemes: [{ type }] } } : {}),
      });
      return reply({ tools: [tool('search', 'noauth'), tool('my_drafts', 'oauth2')] });
    }
    if (message.method !== 'tools/call') {
      res.writeHead(202);
      return res.end();
    }
    calls.push({ name: message.params.name, signedIn });
    if (message.params.name === 'my_drafts' && !signedIn) {
      if (refusal === 'http') return json({ error: 'invalid_token' }, 401, { 'www-authenticate': challenge });
      return reply({
        isError: true,
        content: [{ type: 'text', text: 'Sign in first' }],
        _meta: { 'mcp/www_authenticate': [challenge] },
      });
    }
    return reply({ content: [{ type: 'text', text: message.params.name + ' worked' }] });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  cleanup.push(
    () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as any).port}/mcp`, tokens, calls, exchanges };
}

async function fixture(options?: Options, state = 'awaiting_authorization') {
  const service = await standIn(options);
  const s = new Store(mkdtempSync(join(tmpdir(), 'connection-public-')));
  const user = s.createOwner('Owner');
  const employee = s.createEmployee(user.id, {
    name: 'Agent', harness: 'codex', model: '', cwd: '', role: '', instructions: '',
  });
  const broker = new ConnectionBroker(s, () => 'http://localhost');
  broker.discovery = { allowLocal: true };
  const id = uid();
  s.run(
    'INSERT INTO connections VALUES(?,?,?,?,?,?)',
    id, user.id, 'stand-in', 'Stand-in', state,
    JSON.stringify({
      server: { service: 'stand-in', label: 'Stand-in', url: service.url },
      tools: ['search', 'my_drafts'].map((name) => ({
        name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: true },
      })),
    }),
  );
  s.run('INSERT INTO grants VALUES(?,?,?)', id, employee.id, JSON.stringify(['read', 'write']));
  const app = Fastify();
  app.addHook('onRequest', async (req: any) => {
    req.user = user;
  });
  registerConnectionRoutes(app, broker);
  cleanup.push(async () => {
    await app.close();
    s.close();
  });
  const resume = vi.spyOn(broker, 'resumeWaitingTask').mockResolvedValue(undefined);
  const row = () => {
    const c = s.one('SELECT * FROM connections WHERE id=?', id);
    return { state: c.state, data: JSON.parse(c.data) };
  };
  const press = async () =>
    (await app.inject({ method: 'POST', url: `/api/connections/${id}/connect`, payload: {} })).json();
  /** The browser returning from the provider's page. */
  const finish = (link: string) =>
    app.inject({
      url: `/oauth/callback/${id}?code=ok&state=${new URL(link).searchParams.get('state')}`,
    });
  const run = (n: number) => ({
    employeeId: employee.id, conversationId: employee.dmId, requestMessageId: 'm' + n, runId: 'r' + n,
  });
  const call = (name: string, n = 1) => broker.call(id, employee.id, user.id, name, {}, run(n));
  return { service, broker, id, app, row, press, finish, call, resume };
}

describe('services that list tools to anyone', () => {
  it('asks for sign-in when connecting instead of claiming to be ready', async () => {
    const { service, broker, id, row, press, finish, call } = await fixture();
    // Make the non-standard address known the way the service does, by refusing once.
    const vault = await broker.storage();
    vault.set(id, {
      challenge: { resourceMetadataUrl: service.url.replace('/mcp', '/sign-in-details') },
    });
    const link = await press();
    expect(link.url).toContain('/authorize?');
    expect(row().state).toBe('awaiting_authorization');
    expect((await finish(link.url)).body).toContain('Connected');
    expect(row().state).toBe('ready');
    expect(vault.get(id).tokens.access_token).toBe('token-1');
    expect(await call('my_drafts')).toMatchObject({ content: [{ text: 'my_drafts worked' }] });
  });

  for (const refusal of ['http', 'result'] as const)
    it(`asks once when an unlabelled service refuses (${refusal}), then resumes and works`, async () => {
      const { service, broker, id, row, press, finish, call, resume } = await fixture({ labelled: false, refusal });
      expect((await press()).state).toBe('ready');
      expect(await call('search')).toMatchObject({ content: [{ text: 'search worked' }] });
      await expect(call('my_drafts', 1)).rejects.toThrow(/needs the human to sign in.*resumes automatically/);
      expect(service.calls.filter((c) => c.name === 'my_drafts')).toHaveLength(1);
      expect(row()).toMatchObject({ state: 'awaiting_authorization', data: { expired: 'first' } });
      await expect(call('my_drafts', 2)).rejects.toThrow(/Sign in card/);
      // The loop this prevents: connecting again must offer the link, not "ready".
      const link = await press();
      expect(new URL(link.url).searchParams.get('scope')).toBe('drafts:read drafts:write');
      expect(row().state).toBe('awaiting_authorization');
      resume.mockClear();
      await finish(link.url);
      expect(service.exchanges).toHaveLength(1);
      expect(row().state).toBe('ready');
      expect(row().data.expired).toBeUndefined();
      expect(resume.mock.calls.map((c) => c[1]?.runId)).toEqual(['r1', 'r2']);
      expect(resume.mock.calls[0][1]?.continuation).toMatch(/is signed in\. Continue/);
      expect(await call('my_drafts')).toMatchObject({ content: [{ text: 'my_drafts worked' }] });
      // Later the provider drops that sign-in: now it really has expired.
      service.tokens.clear();
      const firstKey = resume.mock.calls[0][2];
      await expect(call('my_drafts', 1)).rejects.toThrow(/sign-in has expired/);
      expect(row().data.expired).toBe('sign-in');
      resume.mockClear();
      await finish((await press()).url);
      expect(resume.mock.calls.map((c) => c[1]?.runId)).toEqual(['r1']);
      expect(resume.mock.calls[0][2]).not.toBe(firstKey);
      expect((await broker.storage()).get(id).tokens.access_token).toBe('token-2');
    });

  it('keeps public tools working for a connection already in use without sign-in', async () => {
    const { row, call } = await fixture({}, 'ready');
    expect(await call('search')).toMatchObject({ content: [{ text: 'search worked' }] });
    expect(row().state).toBe('ready');
  });

  it('keeps the public tools when a service offers no sign-in', async () => {
    const { press, call } = await fixture({ oauth: false });
    expect((await press()).state).toBe('ready');
    expect(await call('search')).toMatchObject({ content: [{ text: 'search worked' }] });
  });

  it('refreshes a lapsed sign-in without asking anyone', async () => {
    const { service, broker, id, row, press, finish, call } = await fixture({ labelled: false, refresh: true });
    await press();
    await expect(call('my_drafts')).rejects.toThrow(/needs the human to sign in/);
    await finish((await press()).url);
    service.tokens.clear();
    expect(await call('my_drafts')).toMatchObject({ content: [{ text: 'my_drafts worked' }] });
    expect(service.exchanges.map((e) => e.get('grant_type'))).toEqual(['authorization_code', 'refresh_token']);
    expect((await broker.storage()).get(id).tokens.access_token).toBe('token-2');
    expect(row().state).toBe('ready');
  });
});

describe('services that ask for a sign-in or key from the start', () => {
  it('opens the sign-in page, then connects', async () => {
    const { row, press, finish, call } = await fixture({ closed: true });
    const link = await press();
    expect(link.url).toContain('/authorize?');
    expect(row().state).toBe('awaiting_authorization');
    expect((await finish(link.url)).body).toContain('Connected');
    expect(row().state).toBe('ready');
    expect(await call('my_drafts')).toMatchObject({ content: [{ text: 'my_drafts worked' }] });
  });

  it('asks for a key, refuses a wrong one, and asks again when a saved key stops working', async () => {
    const { service, app, id, broker, row, press, call } = await fixture({ closed: true, oauth: false, apiKey: 'key-correct' });
    const enter = async (key: string) =>
      (await app.inject({ method: 'POST', url: `/api/connections/${id}/api-key`, payload: { key } })).json();
    expect(await press()).toMatchObject({ requiresApiKey: true });
    expect((await enter('key-mistyped')).message).toMatch(/did not accept that API key/);
    expect((await broker.storage()).get(id).apiKey).toBeUndefined();
    expect((await enter('key-correct')).state).toBe('ready');
    expect(await call('my_drafts')).toMatchObject({ content: [{ text: 'my_drafts worked' }] });
    service.tokens.clear();
    await expect(call('my_drafts')).rejects.toThrow(/rejected its saved API key/);
    expect(row()).toMatchObject({ state: 'awaiting_authorization', data: { expired: 'key' } });
  });
});

describe('the page a sign-in returns to', () => {
  it('stays readable when a finished sign-in is loaded again, and changes nothing', async () => {
    const { service, broker, id, row, press, finish } = await fixture({ closed: true });
    const { url } = await press();
    await finish(url);
    const before = JSON.stringify([row(), (await broker.storage()).get(id)]);
    const again = await finish(url);
    expect(again.statusCode).toBe(403);
    expect(again.headers['content-type']).toContain('text/html');
    expect(again.body).toContain('no longer active');
    // It stays open: the page that closes itself is only for a settled sign-in.
    expect(again.body).not.toContain('window.close');
    expect(service.exchanges).toHaveLength(1);
    expect(JSON.stringify([row(), (await broker.storage()).get(id)])).toBe(before);
  });

  it('still refuses a wrong, missing, repeated or late state', async () => {
    const { service, app, broker, id, press, finish } = await fixture({ closed: true });
    const { url } = await press();
    const state = new URL(url).searchParams.get('state');
    for (const query of ['code=ok&state=guess', 'code=ok', `code=ok&state=${state}&state=${state}`])
      expect((await app.inject({ url: `/oauth/callback/${id}?${query}` })).statusCode).toBe(403);
    const vault = await broker.storage();
    vault.set(id, { ...vault.get(id), attempt: { ...vault.get(id).attempt, expires: Date.now() - 1 } });
    expect((await finish(url)).statusCode).toBe(403);
    expect(service.exchanges).toHaveLength(0);
    expect(vault.get(id).tokens).toBeUndefined();
  });

  it('explains a sign-in that did not finish, or whose connection is gone', async () => {
    const { app, broker, id, press, finish } = await fixture({ closed: true });
    const missing = await app.inject({ url: '/oauth/callback/none?code=ok&state=x' });
    expect([missing.statusCode, missing.body]).toEqual([404, expect.stringContaining('Connection not found')]);
    const { url } = await press();
    const noCode = await app.inject({
      url: `/oauth/callback/${id}?state=${new URL(url).searchParams.get('state')}`,
    });
    expect([noCode.statusCode, noCode.body]).toEqual([400, expect.stringContaining('Sign-in not finished')]);
    const link = await press();
    vi.spyOn(broker, 'connect').mockRejectedValue(new Error('private detail'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failed = await finish(link.url);
    log.mockRestore();
    expect([failed.statusCode, failed.body]).toEqual([500, expect.stringContaining('Sign-in not finished')]);
    expect(failed.body).not.toContain('private detail');
  });
});
