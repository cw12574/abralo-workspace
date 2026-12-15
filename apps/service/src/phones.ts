import { randomBytes } from 'node:crypto';
import {
  b64,
  encodeInvite,
  newDevice,
  open,
  PROTOCOL_VERSION,
  sha256,
  signRequest,
  unb64,
  type DeviceKey,
  type Envelope,
} from '../../../packages/relay/src/protocol.js';
import {
  CALL_WINDOW_MS,
  MAX_CALL_BODY,
  MAX_FRAME,
  safeTunnelPath,
  sealFrame,
  TUNNEL_VERSION,
  type CallRequest,
} from '../../../packages/relay/src/tunnel.js';
import { DEFAULT_RELAY } from './friends.js';
import { ApiError, now, uid, type Store } from './store.js';
import { Vault } from './vault.js';

/**
 * Your phone: the whole of Abralo, from anywhere, with nothing to set up.
 *
 * Scanning a QR code pairs a phone with this computer through the relay. The
 * phone then sends each request as a sealed call; this side checks it came from
 * the paired phone, recently and only once, asks the local Abralo exactly as a
 * browser on this computer would, and streams the sealed answer back. Phones
 * act as the owner who paired them, and can be removed at any time.
 */
const PAIRING_MINUTES = 10;
/** Routes a phone can never reach: other ways in, and adding more phones. */
const REMOTE_BLOCKED = new Set([
  'POST /api/bootstrap',
  'POST /api/handover',
  'POST /api/local-session',
  'POST /api/login',
  'POST /api/invite/accept',
  'POST /api/phones',
]);
const FORWARD_REQUEST = ['accept', 'content-type', 'last-event-id', 'x-workspace-request', 'range', 'if-none-match'];
const FORWARD_REPLY = [
  'content-type',
  'cache-control',
  'etag',
  'last-modified',
  'content-disposition',
  'content-range',
  'accept-ranges',
  'location',
];

type PhoneRow = {
  id: string;
  user_id: string;
  relay: string;
  space: string;
  device: string | null;
  name: string;
  state: 'pairing' | 'paired';
  created_at: string;
  expires_at: string;
  paired_at: string | null;
  last_seen_at: string | null;
};

export interface PhonesOptions {
  relay?: string;
  fetch?: typeof fetch;
  /** Where this computer's Abralo answers, e.g. http://127.0.0.1:4317. */
  origin: () => string | undefined;
  /** Tests replace the helper that keeps the computer awake. */
  keepAwakeLauncher?: (script: string) => import('node:child_process').ChildProcess | undefined;
}

export const remoteBlocked = (method: string, path: string) =>
  REMOTE_BLOCKED.has(`${method.toUpperCase()} ${path.split('?')[0]}`);

export class Phones {
  /** Proves a request to the local Abralo came from this tunnel. Never leaves this process. */
  readonly remoteSecret = randomBytes(32).toString('base64url');
  readonly relay: string;
  private vault?: Vault;
  private secrets: { device?: DeviceKey; keys: Record<string, string> } = { keys: {} };
  private listeners = new Map<string, AbortController>();
  private calls = new Set<AbortController>();
  /** Call ids seen recently, so a captured call cannot be replayed inside its window. */
  private seen = new Map<string, number>();
  private online = new Set<string>();
  /** Replies in progress, by relay reply token, so a phone hanging up stops its stream. */
  private replies = new Map<string, Reply>();
  private closed = false;
  private fetcher: typeof fetch;

  constructor(
    private store: Store,
    private options: PhonesOptions,
  ) {
    this.relay = (options.relay || process.env.WORKSPACE_RELAY_URL || DEFAULT_RELAY).replace(/\/$/, '');
    this.fetcher = options.fetch || fetch;
    store.db.exec(
      `CREATE TABLE IF NOT EXISTS phones(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,relay TEXT NOT NULL,space TEXT NOT NULL UNIQUE,device TEXT,name TEXT NOT NULL,state TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,paired_at TEXT,last_seen_at TEXT)`,
    );
  }

  // ---------------------------------------------------------------- lifecycle

  /** Nothing connects, and no key is read, until a phone has been paired. */
  async start() {
    this.store.run("DELETE FROM phones WHERE state='pairing' AND expires_at<?", now());
    if (this.rows().length) await this.ready();
  }

  private readying?: Promise<void>;
  private ready() {
    return (this.readying ??= (async () => {
      this.vault = await Vault.open(this.store.dir);
      this.secrets = { keys: {}, ...this.vault.get('phones') };
      if (!this.secrets.device) {
        this.secrets.device = newDevice();
        this.vault.set('phones', this.secrets);
      }
      if (this.closed) return;
      for (const row of this.rows()) this.listen(row.space);
    })());
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await this.readying?.catch(() => {});
    for (const c of [...this.listeners.values(), ...this.calls]) c.abort();
    this.listeners.clear();
    this.calls.clear();
  }

  private get device() {
    if (!this.secrets.device) throw new ApiError(503, 'Phone access is still starting. Try again in a moment.');
    return this.secrets.device;
  }
  private rows(): PhoneRow[] {
    return this.store.all('SELECT * FROM phones ORDER BY created_at');
  }
  private row(id: string): PhoneRow | undefined {
    return this.store.one('SELECT * FROM phones WHERE id=?', id);
  }
  private changed(userId: string) {
    this.store.emit('workspace.changed', null, { phones: true }, userId);
    // A teammate joining or coming online shows in the owner's sidebar too.
    for (const { id } of this.store.all("SELECT id FROM humans WHERE role='owner' AND id<>?", userId))
      this.store.emit('workspace.changed', null, { phones: true }, id);
  }

  // ------------------------------------------------------------ public surface

  list(userId: string) {
    return this.rows()
      .filter((r) => r.user_id === userId && r.state === 'paired')
      .map((r) => ({
        id: r.id,
        name: r.name,
        pairedAt: r.paired_at,
        lastSeenAt: r.last_seen_at,
        online: this.online.has(r.space),
      }));
  }

  /** The phone a tunnelled request came from, when the request really came through this tunnel. */
  remote(headers: Record<string, unknown>) {
    if (headers['x-abralo-remote'] !== this.remoteSecret) return null;
    const row = this.row(String(headers['x-abralo-phone'] || ''));
    return row?.state === 'paired' ? row : null;
  }

  /**
   * A single-use pairing link, shown as a QR code, valid for ten minutes.
   * A teammate's link is the same, made for that teammate and valid for longer,
   * because it is sent to them rather than scanned on the spot.
   */
  async pair(userId: string, ownerName: string, options: { minutes?: number; computer?: string } = {}) {
    await this.ready();
    // One code at a time: a new code replaces any unused one.
    for (const old of this.rows().filter((r) => r.user_id === userId && r.state === 'pairing'))
      await this.forget(old);
    const space = b64(randomBytes(18));
    const token = b64(randomBytes(24));
    const key = randomBytes(32);
    await this.call('POST', '/v1/spaces', { space });
    const expiresAt = Date.now() + (options.minutes ?? PAIRING_MINUTES) * 60000;
    await this.call('POST', `/v1/spaces/${space}/invites`, { hash: sha256(token), expiresAt });
    this.secrets.keys[space] = b64(key);
    this.vault!.set('phones', this.secrets);
    const id = uid();
    this.store.run(
      'INSERT INTO phones VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      id,
      userId,
      this.relay,
      space,
      null,
      'Phone',
      'pairing',
      now(),
      new Date(expiresAt).toISOString(),
      null,
      null,
    );
    this.listen(space);
    const first = ownerName.trim().split(/\s+/)[0];
    const name = options.computer || (first && first !== 'You' ? `${first}'s computer` : 'Your computer');
    const code = encodeInvite({ v: PROTOCOL_VERSION, r: this.relay, s: space, t: token, k: b64(key), n: name });
    return { id, url: `${this.relay}/pair#${code}`, expiresAt: new Date(expiresAt).toISOString() };
  }

  /** Whether a pairing code has been used yet, so the computer can say "Connected". */
  pairing(userId: string, id: string) {
    const row = this.row(id);
    if (!row || row.user_id !== userId) return { state: 'gone' as const };
    if (row.state === 'paired') return { state: 'paired' as const, name: row.name };
    return { state: Date.parse(row.expires_at) < Date.now() ? ('expired' as const) : ('waiting' as const) };
  }

  /** A teammate's devices and unused link, for the owner's list of people. */
  devicesOf(userId: string) {
    const rows = this.rows().filter((r) => r.user_id === userId);
    const paired = rows.filter((r) => r.state === 'paired');
    const link = rows.find((r) => r.state === 'pairing' && Date.parse(r.expires_at) > Date.now());
    return {
      joined: paired.length > 0,
      online: paired.some((r) => this.online.has(r.space)),
      lastSeenAt: paired.map((r) => r.last_seen_at || '').sort().pop() || null,
      linkExpiresAt: link?.expires_at || null,
      // Someone opened the link while this computer was unreachable and never finished joining.
      linkUsedAt: (link && this.store.setting('phone.linkUsed.' + link.id)) || null,
      devices: paired.map((r) => ({
        id: r.id,
        name: r.name,
        online: this.online.has(r.space),
        lastSeenAt: r.last_seen_at,
      })),
    };
  }

  /**
   * The relay uses a link up when it is opened, before this computer has answered.
   * Opened while this computer was asleep, it can't be opened again, so note it for
   * the owner, who can make a new one. (A browser that kept its half joins by itself.)
   */
  private async checkLink(row: PhoneRow) {
    if (row.state !== 'pairing' || this.store.setting('phone.linkUsed.' + row.id)) return;
    try {
      const state = await this.call('GET', `/v1/spaces/${row.space}/online`);
      const current = this.row(row.id);
      if (state?.paired && current?.state === 'pairing') {
        this.store.set('phone.linkUsed.' + row.id, now());
        this.changed(row.user_id);
      }
    } catch {
      /* Checked again on the next reconnect. */
    }
  }

  /** Disconnects every device a person has, and any link they haven't used yet. */
  async forgetUser(userId: string) {
    for (const row of this.rows().filter((r) => r.user_id === userId)) await this.forget(row);
    this.changed(userId);
  }

  async revoke(userId: string, id: string) {
    const row = this.row(id);
    if (!row || row.user_id !== userId) throw new ApiError(404, 'Phone not found.');
    await this.forget(row);
    this.changed(userId);
  }

  rename(userId: string, id: string, name: string) {
    const row = this.row(id);
    if (!row || row.user_id !== userId) throw new ApiError(404, 'Phone not found.');
    this.store.run('UPDATE phones SET name=? WHERE id=?', name.trim().slice(0, 60) || row.name, id);
    this.changed(userId);
  }

  private async forget(row: PhoneRow) {
    this.store.run('DELETE FROM phones WHERE id=?', row.id);
    this.store.run('DELETE FROM settings WHERE key=?', 'phone.linkUsed.' + row.id);
    this.store.run("DELETE FROM subscriptions WHERE json_extract(data,'$.phone')=?", row.id);
    this.listeners.get(row.space)?.abort();
    this.listeners.delete(row.space);
    this.online.delete(row.space);
    // Leaving removes this computer from the space, so the phone learns it was disconnected.
    await this.call('DELETE', `/v1/spaces/${row.space}/members/me`).catch(() => {});
    delete this.secrets.keys[row.space];
    this.vault?.set('phones', this.secrets);
  }

  // --------------------------------------------------------------- relay calls

  private async call(method: string, path: string, body?: unknown) {
    const text = body === undefined ? '' : JSON.stringify(body);
    let res: Response;
    try {
      res = await this.fetcher(this.relay + path, {
        method,
        headers: { 'content-type': 'application/json', ...signRequest(this.device, method, path, text) },
        body: text || undefined,
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new ApiError(503, "Couldn't reach the Abralo relay. Check your internet connection and try again.");
    }
    if (!res.ok) throw new ApiError(502, `The Abralo relay refused the request (${res.status}).`);
    return res.json().catch(() => ({}));
  }

  private listen(space: string) {
    if (this.closed || this.listeners.has(space)) return;
    const controller = new AbortController();
    this.listeners.set(space, controller);
    void (async () => {
      let delay = 1000;
      while (!controller.signal.aborted && !this.closed) {
        const row = this.store.one('SELECT * FROM phones WHERE space=?', space) as PhoneRow | undefined;
        if (!row) break;
        if (row.state === 'pairing' && Date.parse(row.expires_at) < Date.now()) {
          await this.forget(row);
          break;
        }
        const path = `/v1/spaces/${space}/listen`;
        try {
          const res = await this.fetcher(row.relay + path, {
            headers: signRequest(this.device, 'GET', path),
            signal: controller.signal,
          });
          if (res.status === 403 || res.status === 404) {
            // The relay no longer knows this space; the phone has to pair again.
            await this.forget(row);
            this.changed(row.user_id);
            break;
          }
          if (!res.ok || !res.body) throw new Error('listen');
          delay = 1000;
          void this.checkLink(row);
          await this.readCalls(space, res.body, controller.signal);
        } catch {
          /* Reconnect below. */
        }
        if (controller.signal.aborted || this.closed) break;
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 30000);
      }
    })();
  }

  private async readCalls(space: string, body: ReadableStream<Uint8Array>, signal: AbortSignal) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    signal.addEventListener('abort', () => void reader.cancel().catch(() => {}), { once: true });
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        let type = 'message',
          data = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) type = line.slice(7);
          else if (line.startsWith('data: ')) data += line.slice(6);
        }
        if (type === 'gone') {
          try {
            this.replies.get(JSON.parse(data).reply)?.hangUp();
          } catch {
            /* Ignore. */
          }
          continue;
        }
        if (type !== 'call' || !data) continue;
        try {
          const call = JSON.parse(data);
          void this.answer(space, call).catch(() => {});
        } catch {
          /* Not a call. */
        }
      }
    }
  }

  // ------------------------------------------------------------------ answering

  /** Checks a call and answers it; a call that fails any check gets no answer at all. */
  async answer(space: string, call: Envelope & { reply: string }) {
    const row = this.store.one('SELECT * FROM phones WHERE space=?', space) as PhoneRow | undefined;
    const key = this.secrets.keys[space];
    if (!row || !key || typeof call?.reply !== 'string') return;
    let request: CallRequest;
    try {
      request = open<CallRequest>(space, unb64(key), call);
    } catch {
      return;
    }
    if (request?.v !== TUNNEL_VERSION || typeof request.t !== 'number') return;
    if (Math.abs(Date.now() - request.t) > CALL_WINDOW_MS) return;
    for (const [id, at] of this.seen) if (at < Date.now() - 2 * CALL_WINDOW_MS) this.seen.delete(id);
    if (this.seen.has(call.id)) return;
    this.seen.set(call.id, Date.now());

    if (row.state === 'pairing') {
      // The first phone to prove it holds the key from the QR code becomes this phone.
      if (Date.parse(row.expires_at) < Date.now() || !request.hello) return;
      const name = String(request.hello.name || 'Phone').slice(0, 60);
      const done = this.store.run(
        "UPDATE phones SET device=?,name=?,state='paired',paired_at=?,last_seen_at=? WHERE id=? AND state='pairing'",
        call.device,
        name,
        now(),
        now(),
        row.id,
      );
      if (!done.changes) return;
      row.device = call.device;
      row.state = 'paired';
      this.changed(row.user_id);
    } else if (row.device !== call.device) return;

    const seenAt = row.last_seen_at ? Date.parse(row.last_seen_at) : 0;
    if (Date.now() - seenAt > 60000) this.store.run('UPDATE phones SET last_seen_at=? WHERE id=?', now(), row.id);
    if (!this.online.has(space)) {
      this.online.add(space);
      this.changed(row.user_id);
    }

    const reply = new Reply(this.fetcher, row.relay, call.reply, unb64(key), space, call.id);
    if (request.hello && !request.path) return reply.head(204, {}).then(() => reply.end());
    const method = String(request.method || 'GET').toUpperCase();
    if (!safeTunnelPath(request.path) || !/^(GET|HEAD|POST|PUT|PATCH|DELETE)$/.test(method))
      return reply.json(400, { error: 'Bad request.' });
    if (remoteBlocked(method, request.path))
      return reply.json(403, { error: 'Not available here. Use Abralo on the computer it runs on.' });
    const origin = this.options.origin();
    if (!origin) return reply.json(503, { error: 'Abralo is starting.' });
    const body = request.body ? Buffer.from(request.body, 'base64') : undefined;
    if (body && body.length > MAX_CALL_BODY) return reply.json(413, { error: 'Too large to send from here. The limit is 5 MB.' });

    const headers: Record<string, string> = {};
    for (const name of FORWARD_REQUEST) {
      const value = request.headers?.[name];
      if (typeof value === 'string' && value.length < 2000) headers[name] = value;
    }
    headers['x-abralo-remote'] = this.remoteSecret;
    headers['x-abralo-phone'] = row.id;

    const controller = new AbortController();
    this.calls.add(controller);
    this.replies.set(call.reply, reply);
    reply.onGone = () => controller.abort();
    try {
      const res = await this.fetcher(origin + request.path, {
        method,
        headers,
        body: method === 'GET' || method === 'HEAD' ? undefined : body,
        redirect: 'manual',
        signal: controller.signal,
      });
      const out: Record<string, string> = {};
      for (const name of FORWARD_REPLY) {
        const value = res.headers.get(name);
        if (value) out[name] = value;
      }
      await reply.head(res.status, out);
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { value, done } = await reader.read();
          if (done || reply.gone) break;
          for (let i = 0; i < value.length; i += MAX_FRAME) await reply.chunk(Buffer.from(value.subarray(i, i + MAX_FRAME)));
        }
        if (reply.gone) await reader.cancel().catch(() => {});
      }
      await reply.end();
    } catch {
      if (!reply.started) await reply.json(502, { error: 'Abralo could not answer.' }).catch(() => {});
      else await reply.end().catch(() => {});
    } finally {
      this.calls.delete(controller);
      this.replies.delete(call.reply);
    }
  }
}

/**
 * Sends one sealed reply back through the relay, in order. Frames queue while a
 * send is in flight and go together in the next, so a busy stream batches itself.
 */
class Reply {
  private seq = 0;
  private part = 0;
  private queue: Buffer[] = [];
  private ending = false;
  private sending?: Promise<void>;
  started = false;
  gone = false;
  onGone?: () => void;

  constructor(
    private fetcher: typeof fetch,
    private relay: string,
    private token: string,
    private key: Buffer,
    private space: string,
    private call: string,
  ) {}

  head(status: number, headers: Record<string, string>) {
    this.started = true;
    return this.push(Buffer.from(JSON.stringify({ status, headers })), false);
  }
  chunk(data: Buffer) {
    return this.push(data, false);
  }
  async json(status: number, body: unknown) {
    await this.head(status, { 'content-type': 'application/json' });
    await this.chunk(Buffer.from(JSON.stringify(body)));
    await this.end();
  }
  async end() {
    if (this.ending) return this.sending;
    await this.push(Buffer.alloc(0), true);
  }

  private push(plain: Buffer, last: boolean) {
    if (this.gone || this.ending) return Promise.resolve();
    if (last) this.ending = true;
    this.queue.push(sealFrame(this.key, this.space, this.call, this.seq++, last, plain));
    return this.flush();
  }

  private flush(): Promise<void> {
    if (this.sending) return this.sending.then(() => (this.queue.length ? this.flush() : undefined));
    const frames = this.queue.splice(0);
    if (!frames.length) return Promise.resolve();
    const last = this.ending && !this.queue.length;
    const n = this.part++;
    this.sending = (async () => {
      try {
        const res = await this.fetcher(`${this.relay}/v1/replies/${this.token}?n=${n}${last ? '&end=1' : ''}`, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream' },
          body: Buffer.concat(frames),
          signal: AbortSignal.timeout(30000),
        });
        await res.arrayBuffer().catch(() => {});
        if (!res.ok) this.goneNow();
      } catch {
        this.goneNow();
      } finally {
        this.sending = undefined;
      }
    })();
    return this.sending.then(() => (this.queue.length && !this.gone ? this.flush() : undefined));
  }

  hangUp() {
    this.goneNow();
  }

  private goneNow() {
    if (this.gone) return;
    this.gone = true;
    this.queue = [];
    this.onGone?.();
  }
}
