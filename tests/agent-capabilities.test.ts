import { expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid, hash, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { migrateAgentCapabilities } from '../apps/service/src/agent-capabilities.js';

vi.mock('../apps/service/src/native-notifications.js', () => ({
  nativeNotificationsAvailable: () => false,
  prepareNativeNotifications: async () => {},
  sendNativeNotification: vi.fn(),
}));

it('saves no delegation choice for older or new agents, keeps explicit choices, and never grants by name', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abralo-capabilities-'));
  const s = new Store(dir),
    owner = s.createOwner('Owner');
  const older = s.createEmployee(owner.id, { name: 'Chief of Staff', harness: 'codex' });
  const optedIn = s.createEmployee(owner.id, {
    name: 'Coordinator',
    harness: 'codex',
    canDelegate: true,
  });
  delete older.canDelegate;
  s.run('UPDATE employees SET data=? WHERE id=?', JSON.stringify(older), older.id);
  s.set('migration.agent-capabilities', false);
  migrateAgentCapabilities(s);
  expect(s.employee(older.id)?.canDelegate).toBeUndefined();
  expect(s.employee(optedIn.id)?.canDelegate).toBe(true);
  s.close();
  const reopened = new Store(dir);
  expect(reopened.employee(optedIn.id)?.canDelegate).toBe(true);
  expect(
    reopened.createEmployee(owner.id, { name: 'Chief of Staff', harness: 'codex' }).canDelegate,
  ).toBeUndefined();
  reopened.close();
}, 30000);

it('enforces delegation opt-in at tool calls, including live revocation, and offers no team proposals', async () => {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-capabilities-api-')));
  const owner = s.createOwner('Owner');
  const agent = s.createEmployee(owner.id, { name: 'Builder', harness: 'codex' });
  const target = s.createEmployee(owner.id, { name: 'Scout', harness: 'codex' });
  const { app, supervisor } = await createApp(s);
  supervisor.dispatch = async () => {};
  const request = s.addMessage(agent.dmId, owner.id, owner.name, 'human', 'Review the product');
  const run = uid();
  s.run(
    'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
    run,
    agent.dmId,
    owner.id,
    agent.id,
    request.id,
    request.id,
    'running',
    now(),
    now(),
    uid(),
  );
  supervisor.tokens.set(hash('capability-test'), run);
  const headers = { cookie: 'workspace=' + s.newSession(owner.id), 'x-workspace-request': '1' };
  const rpc = async (method: string, params?: any) =>
    (
      await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: {
          authorization: 'Bearer capability-test',
          accept: 'application/json, text/event-stream',
        },
        payload: { jsonrpc: '2.0', id: 1, method, params },
      })
    ).json().result;
  const call = (name: string, args: any) => rpc('tools/call', { name, arguments: args });
  const patch = async (canDelegate: boolean) => {
    const result = await app.inject({
      method: 'PATCH',
      url: '/api/employees/' + agent.id,
      headers,
      payload: { canDelegate },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().canDelegate).toBe(canDelegate);
  };
  try {
    const names = (await rpc('tools/list')).tools.map((t: any) => t.name);
    expect(names).not.toContain('workspace_delegate');
    expect(
      (await call('workspace_delegate', { employeeId: target.id, task: 'Review' })).isError,
    ).toBe(true);
    const created = await app.inject({
      method: 'POST',
      url: '/api/employees',
      headers,
      payload: { name: 'Opted in', harness: 'codex', canDelegate: true },
    });
    expect(created.json().canDelegate).toBe(true);
    await patch(true);
    const enabled = (await rpc('tools/list')).tools.map((t: any) => t.name);
    expect(enabled).toContain('workspace_delegate');
    for (const removed of ['workspace_propose_team', 'workspace_team_progress', 'workspace_work_start'])
      expect(enabled).not.toContain(removed);
    const delegated = JSON.parse(
      (await call('workspace_delegate', { employeeId: target.id, task: 'Review the public copy' }))
        .content[0].text,
    );
    expect(delegated.conversationId).toBe(target.dmId);
    // The brief is recorded as a hand-off of the original request, and arrives marked as one.
    expect(s.one('SELECT root_id,from_id,to_id,task FROM handoffs WHERE id=?', delegated.messageId)).toEqual({
      root_id: request.id,
      from_id: agent.id,
      to_id: target.id,
      task: 'Review the public copy',
    });
    expect(s.message(s.one('SELECT * FROM messages WHERE id=?', delegated.messageId)).handoff).toBe(true);
    const work = await app.inject({ method: 'GET', url: '/api/organization/work?message=' + delegated.messageId, headers });
    expect(work.json()).toMatchObject({ rootId: request.id, title: 'Review the product' });
    expect(work.json().steps.map((x: any) => x.kind)).toEqual(['ask', 'handoff']);
    await patch(false);
    expect(
      (await call('workspace_delegate', { employeeId: target.id, task: 'Second review' })).isError,
    ).toBe(true);
    const proposals = await app.inject({ method: 'GET', url: '/api/proposals', headers });
    expect(proposals.statusCode).toBe(404);
  } finally {
    await app.close();
  }
}, 30000);

it('lets project employees hand work to anyone by default, and keeps a saved "off"', async () => {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-handoff-default-')));
  const owner = s.createOwner('Owner');
  const hire = (name: string, extra: any = {}) => s.createEmployee(owner.id, { name, harness: 'codex', ...extra });
  const fresh = hire('Site Engineer');
  const keptOff = hire('Site Writer', { canDelegate: false });
  const teammate = hire('Site Designer');
  const loose = hire('Marketing');
  const outside = hire('Inbox Helper');
  const { app, supervisor } = await createApp(s);
  supervisor.dispatch = async () => {};
  const headers = { cookie: 'workspace=' + s.newSession(owner.id), 'x-workspace-request': '1' };
  const made = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers,
    payload: { name: 'Site', source: { type: 'none' }, roles: [], move: [fresh.id, keptOff.id, teammate.id], harness: 'codex' },
  });
  expect(made.statusCode).toBe(200);
  /** Calls workspace_delegate as `from`, in a run of its own. */
  const delegate = async (from: any, to: any) => {
    const request = s.addMessage(from.dmId, owner.id, owner.name, 'human', 'Get this done');
    const run = uid();
    s.run(
      'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
      run, from.dmId, owner.id, from.id, request.id, request.id, 'running', now(), now(), uid(),
    );
    const token = 'handoff-' + run;
    supervisor.tokens.set(hash(token), run);
    const result = (
      await app.inject({
        method: 'POST',
        url: '/mcp',
        headers: { authorization: 'Bearer ' + token, accept: 'application/json, text/event-stream' },
        payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'workspace_delegate', arguments: { employeeId: to.id, task: 'Help with this' } } },
      })
    ).json().result;
    // Refusals come back as an error in the result, or as an unknown tool.
    if (!result || result.isError) return false;
    return !JSON.parse(result.content[0].text).error;
  };
  try {
    // No saved choice, on a project: anyone in the workspace.
    expect(s.employee(fresh.id)?.canDelegate).toBeUndefined();
    expect(await delegate(fresh, outside)).toBe(true);
    // Someone turned it off: still off for people outside the project; teammates as before.
    expect(await delegate(keptOff, outside)).toBe(false);
    expect(await delegate(keptOff, teammate)).toBe(true);
    // Not on a project and no saved choice: off, as before.
    expect(await delegate(loose, outside)).toBe(false);
    // The settings screen sees the effective value without saving one.
    const workspace = (await app.inject({ url: '/api/workspace', headers })).json();
    const shown = (e: any) => workspace.employees.find((x: any) => x.id === e.id);
    expect(shown(fresh)).toMatchObject({ delegatesToAnyone: true });
    expect(shown(fresh).canDelegate).toBeUndefined();
    expect(shown(keptOff)).toMatchObject({ delegatesToAnyone: false, canDelegate: false });
    expect(shown(loose)).toMatchObject({ delegatesToAnyone: false });
    // Saving other settings leaves the choice unsaved.
    const renamed = await app.inject({ method: 'PATCH', url: '/api/employees/' + fresh.id, headers, payload: { role: 'Builds the site' } });
    expect(renamed.json().canDelegate).toBeUndefined();
    // Turning it off is saved and wins over the default.
    await app.inject({ method: 'PATCH', url: '/api/employees/' + fresh.id, headers, payload: { canDelegate: false } });
    expect(await delegate(fresh, outside)).toBe(false);
  } finally {
    await app.close();
  }
}, 30000);
