import { expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

// Shutting down used to wait, at random, for over a minute: a connection still
// answering a request stayed open for the 72-second keep-alive, and one opened
// without a request (an agent's tool client stopping while it connected) stayed
// open until the client went away.
it.each([
  ['before its reply starts', false],
  ['while its reply is streaming', true],
])('closes promptly when a request is in flight %s', async (_name, streaming) => {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-close-')));
  const { app } = await createApp(s);
  let started!: () => void;
  const inFlight = new Promise<void>((r) => (started = r));
  app.get('/api/test-slow', async (_req, reply) => {
    if (streaming) {
      reply.hijack();
      reply.raw.writeHead(200, { 'content-type': 'text/plain' });
      reply.raw.write('part ');
      started();
      setTimeout(() => reply.raw.end('done'), 300);
      return;
    }
    started();
    await new Promise((r) => setTimeout(r, 300));
    return { ok: true };
  });
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = { cookie: 'workspace=' + s.newSession(s.createOwner('Chris').id), 'x-workspace-request': '1' };
  // A warm keep-alive connection, like the one an agent's tool client reuses.
  await (await fetch(origin + '/api/test-slow', { headers })).text();
  const answer = fetch(origin + '/api/test-slow', { headers }).then((r) => r.text());
  await inFlight;
  await new Promise((r) => setTimeout(r, 50));
  const t = Date.now();
  await app.close();
  expect(Date.now() - t).toBeLessThan(5000);
  // The request in flight still got its whole answer.
  expect(await answer).toMatch(streaming ? 'part done' : '"ok":true');
}, 20000);

it('closes promptly when a connection was opened but no request was sent', async () => {
  const s = new Store(mkdtempSync(join(tmpdir(), 'abralo-close-')));
  const { app } = await createApp(s);
  await app.listen({ host: '127.0.0.1', port: 0 });
  const socket = connect((app.server.address() as any).port, '127.0.0.1');
  // Being cut off is expected here (macOS reports it as a reset).
  socket.on('error', () => {});
  await new Promise((r) => socket.once('connect', r));
  const ended = new Promise((r) => socket.once('close', r));
  const t = Date.now();
  await app.close();
  expect(Date.now() - t).toBeLessThan(5000);
  await ended;
}, 20000);
