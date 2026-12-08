import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import Database from 'better-sqlite3';
import { MAX_EVENT_BYTES, sha256, verifyRequest } from './protocol.js';
import { MAX_CALL_BYTES } from './tunnel.js';

/**
 * The Abralo relay: an ordered, encrypted mailbox per space.
 *
 * It does four things: checks the sender is a member, numbers each event,
 * stores the ciphertext, and passes it on live. It cannot read anything.
 */
export interface RelayOptions {
  /** SQLite file, or ':memory:'. */
  database: string;
  /** Stored events older than this are removed. */
  retentionDays?: number;
  /** Stored events kept per space, newest first. */
  maxEventsPerSpace?: number;
  /** Stored and live writes allowed per device per minute. */
  writesPerMinute?: number;
  /** Phone tunnel calls allowed per device per minute. */
  callsPerMinute?: number;
  /** How long a call waits for the computer to start answering. */
  callTimeoutMs?: number;
  /** Folder with the phone web app (pairing page and service worker). Not served when unset. */
  publicDir?: string;
}

type Listener = { res: ServerResponse; device: string; at: number };
type PendingCall = {
  space: string;
  res: ServerResponse;
  timer: ReturnType<typeof setTimeout>;
  started: boolean;
  next: number;
};
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
};

type Stream = { res: ServerResponse; device: string };

const ID = /^[A-Za-z0-9_-]{16,64}$/;
const EVENT_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function createRelay(options: RelayOptions) {
  const retentionMs = (options.retentionDays ?? 30) * 86400000;
  const maxEvents = options.maxEventsPerSpace ?? 20000;
  const writesPerMinute = options.writesPerMinute ?? 600;
  const callsPerMinute = options.callsPerMinute ?? 1500;
  const callTimeoutMs = options.callTimeoutMs ?? 25000;
  const db = new Database(options.database);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS spaces(id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, last_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS members(space TEXT NOT NULL, device TEXT NOT NULL, joined_at INTEGER NOT NULL, PRIMARY KEY(space, device));
    CREATE TABLE IF NOT EXISTS invites(space TEXT PRIMARY KEY, hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, id TEXT NOT NULL, device TEXT NOT NULL, ct TEXT NOT NULL, sig TEXT NOT NULL, created_at INTEGER NOT NULL, UNIQUE(space, id));
    CREATE INDEX IF NOT EXISTS events_space ON events(space, seq);
  `);
  const streams = new Map<string, Set<Stream>>();
  const writes = new Map<string, { minute: number; count: number }>();
  const calls = new Map<string, { minute: number; count: number }>();
  /** Computers waiting for phone calls, per space. */
  const listeners = new Map<string, Set<Listener>>();
  /** Calls waiting for, or receiving, their reply; keyed by the one-time reply token. */
  const pending = new Map<string, PendingCall>();

  const isMember = (space: string, device: string) =>
    !!db.prepare('SELECT 1 FROM members WHERE space=? AND device=?').get(space, device);
  const touch = (space: string) => db.prepare('UPDATE spaces SET last_at=? WHERE id=?').run(Date.now(), space);
  const budget = (table: Map<string, { minute: number; count: number }>, limit: number) => (device: string) => {
    const minute = Math.floor(Date.now() / 60000);
    const entry = table.get(device);
    if (!entry || entry.minute !== minute) {
      if (table.size > 50000) table.clear();
      table.set(device, { minute, count: 1 });
      return true;
    }
    return ++entry.count <= limit;
  };
  const allowWrite = budget(writes, writesPerMinute);
  const allowCall = budget(calls, callsPerMinute);
  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const fail = (res: ServerResponse, status: number, error: string) => send(res, status, { error });
  const frame = (res: ServerResponse, type: string, data: unknown) => {
    // A stream can close between choosing listeners and writing to them.
    if (!res.writableEnded && !res.destroyed) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const presence = (space: string) => {
    const set = streams.get(space);
    const devices = [...new Set([...(set || [])].map((s) => s.device))];
    for (const s of set || []) frame(s.res, 'presence', { devices });
  };
  const eventRow = (row: any) => ({ seq: row.seq, id: row.id, device: row.device, ct: row.ct, sig: row.sig });
  const readBytes = (req: IncomingMessage, limit: number) =>
    new Promise<Buffer>((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > limit) {
          reject(new Error('too_large'));
          req.destroy();
        } else chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  const read = (req: IncomingMessage, limit = MAX_EVENT_BYTES * 2) => readBytes(req, limit).then(String);
  const listening = (space: string, except: string) =>
    [...(listeners.get(space) || [])].filter((l) => l.device !== except && !l.res.destroyed);
  const endCall = (token: string) => {
    const call = pending.get(token);
    if (!call) return;
    clearTimeout(call.timer);
    pending.delete(token);
    if (!call.res.writableEnded) call.res.end();
  };
  const publicDir = options.publicDir ? normalize(options.publicDir) : '';
  const serveStatic = (path: string, res: ServerResponse) => {
    if (!publicDir) return false;
    // Pages are routes of the phone app; everything else is a file.
    const name = path === '/' || path === '/pair' ? '/index.html' : path;
    const file = normalize(join(publicDir, decodeURIComponent(name)));
    if (!file.startsWith(publicDir + sep)) return false;
    let body: Buffer;
    try {
      if (!statSync(file).isFile()) return false;
      body = readFileSync(file);
    } catch {
      return false;
    }
    res.writeHead(200, {
      'content-type': TYPES[extname(file)] || 'application/octet-stream',
      // The service worker and pages must update promptly; nothing else is cached long either.
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy':
        "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
      ...(name === '/sw.js' ? { 'service-worker-allowed': '/' } : {}),
    });
    res.end(body);
    return true;
  };

  const prune = () => {
    const cutoff = Date.now() - retentionMs;
    db.prepare('DELETE FROM events WHERE created_at<?').run(cutoff);
    db.prepare(
      'DELETE FROM events WHERE seq IN (SELECT seq FROM (SELECT seq, ROW_NUMBER() OVER (PARTITION BY space ORDER BY seq DESC) n FROM events) WHERE n>?)',
    ).run(maxEvents);
    // Spaces nobody has touched in six months, and their members and invites.
    const idle = Date.now() - 180 * 86400000;
    for (const { id } of db.prepare('SELECT id FROM spaces WHERE last_at<?').all(idle) as any[]) removeSpace(id);
    db.prepare('DELETE FROM invites WHERE expires_at<? AND used=0').run(Date.now() - 86400000);
  };
  const removeSpace = (space: string) => {
    db.transaction(() => {
      for (const table of ['events', 'members', 'invites']) db.prepare(`DELETE FROM ${table} WHERE space=?`).run(space);
      db.prepare('DELETE FROM spaces WHERE id=?').run(space);
    })();
    for (const s of streams.get(space) || []) s.res.end();
    streams.delete(space);
    for (const l of listeners.get(space) || []) l.res.end();
    listeners.delete(space);
  };
  const timer = setInterval(() => {
    try {
      prune();
    } catch {
      /* Retry on the next tick. */
    }
  }, 3600000);
  timer.unref();

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://relay');
      const path = url.pathname;
      if (path === '/healthz') return send(res, 200, { ok: true });

      // A computer answering a phone's call. The one-time token, handed only to the
      // listening member, is the authority; the frames are sealed end to end.
      const reply = path.match(/^\/v1\/replies\/([A-Za-z0-9_-]{32})$/);
      if (reply && req.method === 'POST') {
        const call = pending.get(reply[1]);
        const n = Number(url.searchParams.get('n'));
        if (!call) {
          req.resume();
          return fail(res, 404, 'This call has ended.');
        }
        if (n !== call.next) {
          req.resume();
          return fail(res, 409, 'Reply parts out of order.');
        }
        call.next++;
        let bytes: Buffer;
        try {
          bytes = await readBytes(req, MAX_CALL_BYTES);
        } catch {
          endCall(reply[1]);
          return fail(res, 413, 'Too large.');
        }
        if (!call.started) {
          call.started = true;
          clearTimeout(call.timer);
          call.res.writeHead(200, {
            'content-type': 'application/octet-stream',
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
          });
        }
        if (!call.res.writableEnded && !call.res.destroyed) call.res.write(bytes);
        if (url.searchParams.get('end') === '1') endCall(reply[1]);
        if (call.res.destroyed) {
          endCall(reply[1]);
          return fail(res, 410, 'The phone went away.');
        }
        return send(res, 200, { ok: true });
      }

      if (req.method === 'GET' && !path.startsWith('/v1/') && serveStatic(path, res)) return;

      let body = '';
      try {
        body =
          req.method === 'GET' || req.method === 'DELETE'
            ? ''
            : await read(req, path.endsWith('/calls') ? MAX_CALL_BYTES : MAX_EVENT_BYTES * 2);
      } catch {
        return fail(res, 413, 'Too large.');
      }
      const device = verifyRequest(req.headers, req.method || 'GET', url.pathname + url.search, body);
      if (!device) return fail(res, 401, 'Signed request required.');
      const json = () => {
        try {
          return JSON.parse(body || '{}');
        } catch {
          return {};
        }
      };

      if (req.method === 'POST' && path === '/v1/spaces') {
        const { space } = json();
        if (!ID.test(space || '')) return fail(res, 400, 'Invalid space.');
        if (db.prepare('SELECT 1 FROM spaces WHERE id=?').get(space)) return fail(res, 409, 'Space exists.');
        if (!allowWrite(device)) return fail(res, 429, 'Slow down.');
        db.transaction(() => {
          db.prepare('INSERT INTO spaces VALUES(?,?,?)').run(space, Date.now(), Date.now());
          db.prepare('INSERT INTO members VALUES(?,?,?)').run(space, device, Date.now());
        })();
        return send(res, 201, { space });
      }

      const match = path.match(/^\/v1\/spaces\/([A-Za-z0-9_-]+)\/(invites|join|events|signals|stream|members\/me|listen|calls|online)$/);
      if (!match || !ID.test(match[1])) return fail(res, 404, 'Not found.');
      const [, space, action] = match;
      if (!db.prepare('SELECT 1 FROM spaces WHERE id=?').get(space)) return fail(res, 404, 'Space not found.');

      if (req.method === 'POST' && action === 'join') {
        const { token } = json();
        if (typeof token !== 'string') return fail(res, 400, 'Invite token required.');
        if (isMember(space, device)) return send(res, 200, { space });
        const joined = db.transaction(() => {
          const used = db
            .prepare('UPDATE invites SET used=1 WHERE space=? AND hash=? AND used=0 AND expires_at>?')
            .run(space, sha256(token), Date.now());
          if (!used.changes) return false;
          db.prepare('INSERT INTO members VALUES(?,?,?)').run(space, device, Date.now());
          return true;
        })();
        if (!joined) return fail(res, 410, 'This invite has expired or was already used.');
        touch(space);
        return send(res, 200, { space });
      }

      if (!isMember(space, device)) return fail(res, 403, 'Not a member of this space.');

      if (req.method === 'POST' && action === 'invites') {
        const { hash, expiresAt } = json();
        if (!/^[0-9a-f]{64}$/.test(hash || '') || typeof expiresAt !== 'number')
          return fail(res, 400, 'Invalid invite.');
        db.prepare(
          'INSERT INTO invites VALUES(?,?,?,0) ON CONFLICT(space) DO UPDATE SET hash=excluded.hash,expires_at=excluded.expires_at,used=0',
        ).run(space, hash, Math.min(expiresAt, Date.now() + 30 * 86400000));
        return send(res, 201, { ok: true });
      }

      if (req.method === 'POST' && action === 'events') {
        if (body.length > MAX_EVENT_BYTES) return fail(res, 413, 'Event too large.');
        const { id, ct, sig } = json();
        if (!EVENT_ID.test(id || '') || typeof ct !== 'string' || typeof sig !== 'string')
          return fail(res, 400, 'Invalid event.');
        const existing = db.prepare('SELECT seq FROM events WHERE space=? AND id=?').get(space, id) as any;
        if (existing) return send(res, 200, { seq: existing.seq });
        if (!allowWrite(device)) return fail(res, 429, 'Slow down.');
        const result = db
          .prepare('INSERT INTO events(space,id,device,ct,sig,created_at) VALUES(?,?,?,?,?,?)')
          .run(space, id, device, ct, sig, Date.now());
        touch(space);
        const event = { seq: Number(result.lastInsertRowid), id, device, ct, sig };
        for (const s of streams.get(space) || []) frame(s.res, 'event', event);
        return send(res, 201, { seq: event.seq });
      }

      if (req.method === 'POST' && action === 'signals') {
        if (body.length > MAX_EVENT_BYTES) return fail(res, 413, 'Signal too large.');
        const { id, ct, sig } = json();
        if (!EVENT_ID.test(id || '') || typeof ct !== 'string' || typeof sig !== 'string')
          return fail(res, 400, 'Invalid signal.');
        if (!allowWrite(device)) return fail(res, 429, 'Slow down.');
        for (const s of streams.get(space) || [])
          if (s.device !== device) frame(s.res, 'signal', { id, device, ct, sig });
        return send(res, 202, { ok: true });
      }

      if (req.method === 'GET' && action === 'events') {
        const after = Number(url.searchParams.get('after') || 0);
        const rows = db
          .prepare('SELECT * FROM events WHERE space=? AND seq>? ORDER BY seq LIMIT 500')
          .all(space, after);
        return send(res, 200, { events: rows.map(eventRow) });
      }

      if (req.method === 'GET' && action === 'stream') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const stream = { res, device };
        let set = streams.get(space);
        if (!set) streams.set(space, (set = new Set()));
        set.add(stream);
        // Subscribe first, then replay: a client ignores numbers it already has.
        let after = Number(url.searchParams.get('after') || 0);
        for (;;) {
          const rows = db
            .prepare('SELECT * FROM events WHERE space=? AND seq>? ORDER BY seq LIMIT 500')
            .all(space, after) as any[];
          for (const row of rows) frame(res, 'event', eventRow(row));
          if (rows.length < 500) break;
          after = rows[rows.length - 1].seq;
        }
        frame(res, 'ready', {});
        presence(space);
        const keepAlive = setInterval(() => !res.writableEnded && res.write(': keep-alive\n\n'), 25000);
        const close = () => {
          clearInterval(keepAlive);
          set!.delete(stream);
          if (!set!.size) streams.delete(space);
          presence(space);
        };
        req.on('close', close);
        return;
      }

      if (req.method === 'GET' && action === 'online')
        return send(res, 200, {
          online: listening(space, device).length > 0,
          // Alone in the space: the computer removed this phone.
          paired: !!db.prepare('SELECT 1 FROM members WHERE space=? AND device<>?').get(space, device),
        });

      if (req.method === 'GET' && action === 'listen') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
        });
        const listener = { res, device, at: Date.now() };
        let set = listeners.get(space);
        if (!set) listeners.set(space, (set = new Set()));
        set.add(listener);
        frame(res, 'ready', {});
        touch(space);
        const keepAlive = setInterval(() => !res.writableEnded && res.write(': keep-alive\n\n'), 25000);
        req.on('close', () => {
          clearInterval(keepAlive);
          set!.delete(listener);
          if (!set!.size) listeners.delete(space);
        });
        return;
      }

      if (req.method === 'POST' && action === 'calls') {
        const { id, ct, sig } = json();
        if (!EVENT_ID.test(id || '') || typeof ct !== 'string' || typeof sig !== 'string')
          return fail(res, 400, 'Invalid call.');
        if (!allowCall(device)) return fail(res, 429, 'Slow down.');
        // The newest connection wins: an older one may be a computer that has just woken.
        const target = listening(space, device).sort((a, b) => b.at - a.at)[0];
        if (!target) {
          const paired = !!db.prepare('SELECT 1 FROM members WHERE space=? AND device<>?').get(space, device);
          return send(res, 503, { error: paired ? 'offline' : 'unpaired', offline: paired, paired });
        }
        const token = randomBytes(24).toString('base64url');
        const timer = setTimeout(() => {
          const call = pending.get(token);
          if (call && !call.started) {
            pending.delete(token);
            send(res, 504, { error: 'timeout' });
          }
        }, callTimeoutMs);
        pending.set(token, { space, res, timer, started: false, next: 0 });
        res.on('close', () => {
          const call = pending.get(token);
          if (call?.res === res) {
            clearTimeout(call.timer);
            pending.delete(token);
            // The phone hung up: tell the computer, so it stops a stream nobody is reading.
            frame(target.res, 'gone', { reply: token });
          }
        });
        frame(target.res, 'call', { id, device, ct, sig, reply: token });
        return;
      }

      if (req.method === 'DELETE' && action === 'members/me') {
        db.prepare('DELETE FROM members WHERE space=? AND device=?').run(space, device);
        for (const s of streams.get(space) || []) if (s.device === device) s.res.end();
        for (const l of listeners.get(space) || []) if (l.device === device) l.res.end();
        if (!db.prepare('SELECT 1 FROM members WHERE space=?').get(space)) removeSpace(space);
        else presence(space);
        return send(res, 200, { ok: true });
      }
      return fail(res, 405, 'Method not allowed.');
    } catch {
      if (!res.headersSent) fail(res, 500, 'Relay error.');
      else res.end();
    }
  });

  return {
    server,
    prune,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise<string>((resolve) =>
        server.listen(port, host, () => {
          const address = server.address() as any;
          resolve(`http://${host}:${address.port}`);
        }),
      );
    },
    async close() {
      clearInterval(timer);
      for (const set of streams.values()) for (const s of set) s.res.end();
      streams.clear();
      for (const set of listeners.values()) for (const l of set) l.res.end();
      listeners.clear();
      for (const token of [...pending.keys()]) endCall(token);
      await new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      db.close();
    },
  };
}
