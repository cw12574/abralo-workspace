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

it('turns delegation off for older agents, keeps explicit choices, and never grants by name', () => {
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
  expect(s.employee(older.id)?.canDelegate).toBe(false);
  expect(s.employee(optedIn.id)?.canDelegate).toBe(true);
  s.close();
  const reopened = new Store(dir);
  expect(reopened.employee(optedIn.id)?.canDelegate).toBe(true);
  expect(
    reopened.createEmployee(owner.id, { name: 'Chief of Staff', harness: 'codex' }).canDelegate,
  ).toBe(false);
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
