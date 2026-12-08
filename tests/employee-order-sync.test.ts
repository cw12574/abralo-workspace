import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

it('keeps one sidebar order per person, shared by their devices', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'abralo-order-'));
  dirs.push(dir);
  const store = new Store(dir);
  const owner = store.createOwner('Owner');
  // A second person in the same workspace keeps their own order.
  const other = store.createOwner('Other');
  store.run("UPDATE humans SET role='member' WHERE id=?", other.id);
  const { app } = await createApp(store);
  const as = (id: string) => ({ host: '127.0.0.1', cookie: 'workspace=' + store.newSession(id), 'x-workspace-request': '1' });
  const events: any[] = [];
  store.bus.on('event', (e: any) => events.push(e));
  try {
    expect((await app.inject({ method: 'GET', url: '/api/employee-order', headers: as(owner.id) })).json()).toEqual({ ids: null });
    const put = await app.inject({ method: 'PUT', url: '/api/employee-order', headers: as(owner.id), payload: { ids: ['b', 'a', 'b'] } });
    expect(put.json()).toEqual({ ids: ['b', 'a'] });
    // Another device signed in as the same person reads the same order.
    expect((await app.inject({ method: 'GET', url: '/api/employee-order', headers: as(owner.id) })).json()).toEqual({ ids: ['b', 'a'] });
    expect(events.find((e) => e.type === 'employees.order')).toMatchObject({ userId: owner.id, payload: { ids: ['b', 'a'] } });
    expect((await app.inject({ method: 'PUT', url: '/api/employee-order', headers: as(owner.id), payload: { ids: 'nope' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/api/employee-order', headers: { host: '127.0.0.1' } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/api/employee-order', headers: as(other.id) })).json()).toEqual({ ids: null });
  } finally {
    await app.close();
  }
});
