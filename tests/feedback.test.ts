import { it, expect } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, uid } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { Supervisor } from '../apps/service/src/supervisor.js';
import { ConnectionBroker } from '../apps/service/src/connections.js';

it('onboards the first employee the human describes, sends nothing, and gives agents the human name', async () => {
  const s = new Store(mkdtempSync(join(tmpdir(), 'workspace-onboarding-')));
  const u = s.createOwner('You');
  const { app, supervisor } = await createApp(s);
  let instructions = '';
  supervisor.adapters.codex = {
    info: async () => ({}) as any,
    dispose: async () => {},
    run: async (input) => {
      instructions = input.employee.instructions;
      input.emit({ type: 'complete' });
    },
  };
  const headers = { cookie: 'workspace=' + s.newSession(u.id), 'x-workspace-request': '1' };
  const payload = {
    userName: '  Morgan  ',
    employee: { name: 'Ada', role: 'Research', harness: 'codex' },
  };
  try {
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/onboarding',
      headers,
      payload: { ...payload, userName: '   ' },
    });
    expect(invalid.statusCode).toBe(400);
    const first = await app.inject({ method: 'POST', url: '/api/onboarding', headers, payload });
    expect(first.statusCode).toBe(200);
    const employee = first.json();
    expect(employee).toMatchObject({ name: 'Ada', role: 'Research' });
    expect(employee.canDelegate).toBeUndefined();
    expect(s.user(u.id).name).toBe('Morgan');
    // Setup starts no conversation on the human's behalf.
    expect(s.messages(employee.dmId)).toHaveLength(0);
    expect(s.all('SELECT * FROM outbox')).toHaveLength(0);
    const workspace = await app.inject({ method: 'GET', url: '/api/workspace', headers });
    expect(workspace.json().onboarded).toBe(true);
    expect(workspace.json()).not.toHaveProperty('chiefOfStaffId');
    await app.inject({ method: 'POST', url: '/api/onboarding', headers, payload });
    expect(s.all('SELECT * FROM employees')).toHaveLength(1);
    const sent = await app.inject({
      method: 'POST',
      url: '/api/conversations/' + employee.dmId + '/messages',
      headers,
      payload: { key: uid(), text: 'Hello', attachments: [], recipients: [] },
    });
    expect(sent.statusCode).toBe(200);
    await supervisor.dispatch();
    await Promise.all([...supervisor.inflight]);
    expect(instructions).toContain('@Morgan');
    expect(instructions).not.toMatch(/Chief of Staff|workspace_work_start/);
  } finally {
    await app.close();
  }
});

it('posts connection success to the conversation exactly once, without credentials', () => {
  const s = new Store(mkdtempSync(join(tmpdir(), 'workspace-connection-feedback-'))),
    u = s.createOwner('Owner');
  const e = s.createEmployee(u.id, {
    name: 'Chief',
    harness: 'codex',
    model: '',
    role: '',
    cwd: '',
    instructions: '',
  });
  const broker = new ConnectionBroker(s, () => 'http://127.0.0.1:4317');
  const c = {
    id: uid(),
    service: 'stripe',
    data: JSON.stringify({ conversationId: e.dmId, employeeId: e.id }),
  };
  broker.announceReady(c);
  broker.announceReady(c);
  expect(s.messages(e.dmId)).toHaveLength(1);
  expect(s.messages(e.dmId)[0].text).toBe('Stripe connected. Read-only access is ready for Chief.');
  s.close();
});
