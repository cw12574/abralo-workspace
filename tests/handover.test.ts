import { afterEach, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// A newer Abralo, just installed, asks the running one to make way for it.
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function fixture(onHandover?: () => void) {
  const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-handover-')));
  store.createOwner('You');
  const { app } = await createApp(store, { onHandover });
  cleanups.push(() => store.close(), () => app.close());
  const ask = (key: string, headers: Record<string, string> = {}) =>
    app.inject({
      method: 'POST',
      url: '/api/handover',
      headers: { 'x-workspace-request': '1', ...headers },
      payload: { key },
    });
  return { store, ask };
}

it('makes way only when asked with this workspace key', async () => {
  let stopped = 0;
  const { store, ask } = await fixture(() => stopped++);
  expect((await ask('wrong')).statusCode).toBe(403);
  await new Promise((r) => setTimeout(r, 200));
  expect(stopped).toBe(0);
  const ok = await ask(store.bootstrapToken);
  expect(ok.statusCode).toBe(200);
  await new Promise((r) => setTimeout(r, 200));
  expect(stopped).toBe(1);
});

it('refuses when this copy cannot stop itself, and from a paired phone', async () => {
  const { store, ask } = await fixture();
  expect((await ask(store.bootstrapToken)).statusCode).toBe(403);
  let stopped = 0;
  const other = await fixture(() => stopped++);
  const phone = await other.ask(other.store.bootstrapToken, { 'x-abralo-remote': 'anything' });
  expect(phone.statusCode).toBeGreaterThanOrEqual(400);
  await new Promise((r) => setTimeout(r, 200));
  expect(stopped).toBe(0);
});
