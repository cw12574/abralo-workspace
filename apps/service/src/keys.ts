import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { connect as netConnect, type Socket } from 'node:net';
import { TLSSocket, rootCertificates, createSecureContext, type SecureContext } from 'node:tls';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ensureDirectory } from '../../../packages/host/src/index.js';
import { ApiError, now, uid, type Store } from './store.js';
import { Vault } from './vault.js';
import { authorityWorks, createAuthority, issueServerCertificate, type Issued } from './x509.js';
import type { Supervisor } from './supervisor.js';

/**
 * API keys agents can use without ever seeing them.
 *
 * A person pastes a key into a card, never into chat. Agents get a placeholder in the
 * environment variable their tool expects. Their traffic goes through Abralo's local
 * proxy, which swaps the placeholder for the real key, only on requests to the sites
 * the key was saved for. Printing the variable, or sending it anywhere else, yields only
 * the placeholder.
 */
type KeyRow = { id: string; owner_id: string; service: string; hosts: string; env: string; placeholder: string; created_at: string; last_used_at: string | null };
type Secrets = { ca?: Issued; proxyToken?: string; values: Record<string, string> };
/** Largest request body the proxy reads to swap placeholders. Larger bodies pass unchanged. */
const MAX_BODY = 8 * 1024 * 1024;
const ENV_NAME = /^[A-Z][A-Z0-9_]{1,63}$/;
const HOST = /^localhost$|^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

export const hostMatches = (host: string, pattern: string) => {
  const h = host.toLowerCase().replace(/\.$/, '');
  const p = pattern.toLowerCase().replace(/^\*\./, '');
  return h === p || h.endsWith('.' + p);
};

export interface KeysOptions {
  /** Extra certificates the proxy trusts for real sites (tests). */
  upstreamCa?: string | string[];
}

export class Keys {
  private vault?: Vault;
  private secrets: Secrets = { values: {} };
  private ready?: Promise<void>;
  private server?: Server;
  private mitm?: Server;
  private port = 0;
  private contexts = new Map<string, SecureContext>();
  /** A key typed into a card, held only until its card is resolved. */
  private typed = new Map<string, string>();
  private caBundle = '';
  private caFile = '';

  constructor(
    private store: Store,
    private supervisor: Supervisor,
    private options: KeysOptions = {},
  ) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS api_keys(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL,service TEXT NOT NULL,hosts TEXT NOT NULL,env TEXT NOT NULL,placeholder TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,last_used_at TEXT)',
    );
    supervisor.approvalActions?.set('api_key', (data, decision) => this.saveFromCard(data, decision));
  }

  // ------------------------------------------------------------------ storage

  private start() {
    return (this.ready ??= (async () => {
      this.vault = await Vault.open(this.store.dir);
      this.secrets = { values: {}, ...this.vault.get('api-keys') };
      let changed = false;
      // Only this computer's own agents trust this authority, through the files written below, so a
      // broken one can be replaced on its own. The saved keys beside it are untouched.
      if (!this.secrets.ca || !authorityWorks(this.secrets.ca)) {
        this.secrets.ca = createAuthority();
        changed = true;
      }
      if (!this.secrets.proxyToken) {
        this.secrets.proxyToken = randomBytes(24).toString('base64url');
        changed = true;
      }
      if (changed) this.vault.set('api-keys', this.secrets);
      // Trusted by agents' tools only: the usual public roots plus Abralo's own.
      const dir = join(this.store.dir, 'key-proxy');
      ensureDirectory(dir);
      this.caFile = join(dir, 'abralo-ca.pem');
      this.caBundle = join(dir, 'ca-bundle.pem');
      writeFileSync(this.caFile, this.secrets.ca!.certPem);
      writeFileSync(this.caBundle, [...rootCertificates, this.secrets.ca!.certPem].join('\n'));
      await this.listen();
    })());
  }

  private save() {
    this.vault!.set('api-keys', this.secrets);
  }

  private rows(ownerId: string): KeyRow[] {
    return this.store.all('SELECT * FROM api_keys WHERE owner_id=? ORDER BY created_at', ownerId);
  }

  list(ownerId: string) {
    return this.rows(ownerId).map((r) => ({
      id: r.id,
      service: r.service,
      hosts: JSON.parse(r.hosts),
      env: JSON.parse(r.env),
      createdAt: r.created_at,
      lastUsedAt: r.last_used_at,
    }));
  }

  async remove(ownerId: string, id: string) {
    await this.start();
    const row = this.store.one('SELECT * FROM api_keys WHERE id=? AND owner_id=?', id, ownerId);
    if (!row) throw new ApiError(404, 'Key not found.');
    this.store.run('DELETE FROM api_keys WHERE id=?', id);
    delete this.secrets.values[id];
    this.save();
    this.store.emit('keys.changed', null, {}, ownerId);
    return { ok: true };
  }

  private find(ownerId: string, service: string) {
    return this.rows(ownerId).find((r) => r.service.toLowerCase() === service.trim().toLowerCase());
  }

  /** Stores a key typed into a card. The value never enters the decision or the agent. */
  async type(ownerId: string, decisionId: string, value: string) {
    const d = this.store.one('SELECT * FROM decisions WHERE id=? AND user_id=?', decisionId, ownerId);
    if (!d || d.state !== 'pending' || JSON.parse(d.data).actionType !== 'api_key') throw new ApiError(404, 'This request is no longer waiting.');
    const key = value.trim();
    if (key.length < 8 || key.length > 8192 || /\s/.test(key)) throw new ApiError(400, 'That doesn’t look like a key. Paste just the key, with no spaces.');
    this.typed.set(decisionId, key);
    try {
      return await this.supervisor.resolve(ownerId, decisionId, d.version, { allow: true });
    } finally {
      this.typed.delete(decisionId);
    }
  }

  private async saveFromCard(data: any, decision: any) {
    await this.start();
    const value = this.typed.get(decision.id);
    if (!value) throw new ApiError(400, 'Paste the key into the card to save it.');
    const detail = data.detail;
    const existing = this.find(decision.user_id, detail.service);
    const id = existing?.id || uid();
    const placeholder = existing?.placeholder || `abralo_key_${randomBytes(9).toString('hex')}`;
    if (existing)
      this.store.run('UPDATE api_keys SET hosts=?,env=? WHERE id=?', JSON.stringify(detail.hosts), JSON.stringify(detail.env), id);
    else
      this.store.run(
        'INSERT INTO api_keys VALUES(?,?,?,?,?,?,?,NULL)',
        id, decision.user_id, detail.service, JSON.stringify(detail.hosts), JSON.stringify(detail.env), placeholder, now(),
      );
    this.secrets.values[id] = value;
    this.save();
    this.store.emit('keys.changed', null, {}, decision.user_id);
    return {
      saved: true,
      service: detail.service,
      env: detail.env,
      note: `The ${detail.service} key is saved. From your next turn, ${detail.env.map((e: string) => '$' + e).join(' and ')} hold a placeholder that works on ${detail.hosts.join(', ')}. Use the tool normally; never print or move the value.`,
    };
  }

  // ------------------------------------------------------------- agent access

  /**
   * Environment for one agent task: placeholders for the person's keys, and the proxy
   * that swaps them in. Empty when the person has no keys, so nothing changes for them.
   */
  async envFor(ownerId: string): Promise<Record<string, string>> {
    const rows = this.rows(ownerId);
    if (!rows.length) return {};
    await this.start();
    const proxy = `http://abralo:${this.secrets.proxyToken}@127.0.0.1:${this.port}`;
    const env: Record<string, string> = {
      HTTPS_PROXY: proxy,
      HTTP_PROXY: proxy,
      https_proxy: proxy,
      http_proxy: proxy,
      NO_PROXY: 'localhost,127.0.0.1,::1',
      no_proxy: 'localhost,127.0.0.1,::1',
      // Node's own fetch only follows proxy settings when asked to.
      NODE_USE_ENV_PROXY: '1',
      NODE_EXTRA_CA_CERTS: this.caFile,
      SSL_CERT_FILE: this.caBundle,
      REQUESTS_CA_BUNDLE: this.caBundle,
      CURL_CA_BUNDLE: this.caBundle,
      GIT_SSL_CAINFO: this.caBundle,
    };
    for (const row of rows) for (const name of JSON.parse(row.env)) env[name] = row.placeholder;
    return env;
  }

  register(server: any, run: any) {
    server.registerTool(
      'workspace_key',
      {
        description:
          "Use an API key without ever seeing it. request asks the human for a key in a secure card (never ask them to paste keys in chat or save them to files): give the service name, the sites it is used with, the environment variables your tool reads it from, and the page where they create one. Once saved, those variables hold a placeholder in your next turn; Abralo swaps in the real key only on requests to those sites. list shows the keys already available.",
        inputSchema: {
          action: z.enum(['request', 'list']),
          service: z.string().min(2).max(60).optional(),
          hosts: z.array(z.string().max(253)).min(1).max(5).optional(),
          env: z.array(z.string()).min(1).max(4).optional(),
          keyUrl: z.string().url().max(500).optional(),
          reason: z.string().max(300).optional(),
        },
      },
      async ({ action, service, hosts, env, keyUrl, reason }: any) => {
        const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] });
        // Keys belong to the person who saved them on this computer. A teammate's task
        // can't add one, and it would be the owner's to give anyway.
        const agentOwner = this.store.user(this.store.employee(run.employee_id)?.ownerId || '');
        const requester = this.store.user(run.user_id);
        if (agentOwner && requester && agentOwner.id !== requester.id)
          return text({
            unavailable: true,
            reason: `API keys can only be added by ${agentOwner.name}, who runs Abralo on this computer, and are used only in their own conversations. Tell ${requester.name} plainly that this needs ${agentOwner.name}: they can ask ${agentOwner.name} to run this part from their own conversation with you. Continue without the key if you can.`,
          });
        if (action === 'list')
          return text(this.list(run.user_id).map((k) => ({ service: k.service, hosts: k.hosts, env: k.env })));
        if (!service || !hosts || !env) return text({ error: 'Give service, hosts and env.' });
        const cleanHosts = hosts.map((h: string) => h.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
        if (!cleanHosts.every((h: string) => HOST.test(h))) return text({ error: 'hosts must be site names such as api.example.com or *.example.com.' });
        if (!env.every((e: string) => ENV_NAME.test(e))) return text({ error: 'env must be variable names such as EXAMPLE_API_KEY.' });
        const existing = this.find(run.user_id, service);
        if (existing && JSON.parse(existing.hosts).join() === cleanHosts.join() && JSON.parse(existing.env).join() === env.join())
          return text({ ready: true, service: existing.service, env, note: `Already saved. ${env.map((e: string) => '$' + e).join(' and ')} hold its placeholder in your commands; use the tool normally.` });
        const asked = this.supervisor.ask(
          run.id,
          {
            kind: 'permission',
            actionType: 'api_key',
            title: `${this.store.employee(run.employee_id)?.name || 'Your agent'} needs ${existing ? 'a new' : 'your'} ${service.trim()} key`,
            detail: {
              service: service.trim(),
              hosts: cleanHosts,
              env,
              keyUrl: keyUrl && /^https:\/\//.test(keyUrl) ? keyUrl : undefined,
              reason: reason?.trim() || '',
            },
          },
          'apikey:' + service.trim().toLowerCase(),
        );
        if (asked.state === 'declined') return text({ saved: false, reason: 'The human chose not to add this key. Continue without it or explain what you need.' });
        return text({ status: `Waiting for the human to add the ${service.trim()} key in a secure card. End your turn now; you will be resumed when it is saved. Do not ask them to paste it in chat.` });
      },
    );
  }

  // -------------------------------------------------------------------- proxy

  private async listen() {
    this.mitm = createServer((req, res) => void this.forward(req, res));
    this.server = createServer((req, res) => this.plain(req, res));
    this.server.on('connect', (req, socket: Socket, head) => this.connect(req, socket, head));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', () => resolve()));
    this.port = (this.server.address() as any).port;
  }

  async close() {
    await this.ready?.catch(() => {});
    this.server?.close();
    this.server?.closeAllConnections?.();
    this.mitm?.close();
    this.mitm?.closeAllConnections?.();
  }

  private authorized(req: IncomingMessage) {
    const header = String(req.headers['proxy-authorization'] || '');
    const m = header.match(/^Basic\s+(.+)$/i);
    if (!m || !this.secrets.proxyToken) return false;
    const given = Buffer.from(Buffer.from(m[1], 'base64').toString().split(':').slice(1).join(':'));
    const expected = Buffer.from(this.secrets.proxyToken);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /** Keys whose sites include this host: placeholder -> real value. */
  private swapsFor(host: string) {
    const swaps = new Map<string, { id: string; value: string }>();
    for (const row of this.store.all('SELECT * FROM api_keys') as KeyRow[]) {
      const value = this.secrets.values[row.id];
      if (value && JSON.parse(row.hosts).some((p: string) => hostMatches(host, p))) swaps.set(row.placeholder, { id: row.id, value });
    }
    return swaps;
  }

  private connect(req: IncomingMessage, client: Socket, head: Buffer) {
    client.on('error', () => client.destroy());
    if (!this.authorized(req)) {
      client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Abralo"\r\n\r\n');
      return;
    }
    const [host, portText] = String(req.url).split(':');
    const port = Number(portText) || 443;
    if (this.swapsFor(host).size) {
      // A site with a saved key: Abralo terminates TLS to add the key, then re-encrypts.
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      const tls = new TLSSocket(client, { isServer: true, secureContext: this.context(host) });
      (tls as any).abraloHost = host;
      (tls as any).abraloPort = port;
      tls.on('error', () => tls.destroy());
      if (head?.length) client.unshift(head);
      this.mitm!.emit('connection', tls);
      return;
    }
    // Everything else passes straight through, still encrypted end to end.
    const upstream = netConnect(port, host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
  }

  private context(host: string) {
    let ctx = this.contexts.get(host);
    if (!ctx) {
      const leaf = issueServerCertificate(this.secrets.ca!, host);
      ctx = createSecureContext({ key: leaf.keyPem, cert: leaf.certPem });
      if (this.contexts.size > 200) this.contexts.clear();
      this.contexts.set(host, ctx);
    }
    return ctx;
  }

  /** Plain HTTP is forwarded without keys: a key never travels unencrypted. */
  private plain(req: IncomingMessage, res: ServerResponse) {
    if (!this.authorized(req)) {
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="Abralo"' }).end();
      return;
    }
    let target: URL;
    try {
      target = new URL(String(req.url));
    } catch {
      res.writeHead(400).end();
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-authorization'];
    const upstream = httpRequest(target, { method: req.method, headers }, (up) => {
      res.writeHead(up.statusCode || 502, up.headers);
      up.pipe(res);
    });
    upstream.on('error', () => res.writeHead(502).end());
    req.pipe(upstream);
  }

  private async forward(req: IncomingMessage, res: ServerResponse) {
    const host: string = (req.socket as any).abraloHost;
    const port: number = (req.socket as any).abraloPort || 443;
    const swaps = this.swapsFor(host);
    const used = new Set<string>();
    const swap = (text: string) => {
      let out = text;
      for (const [placeholder, { id, value }] of swaps)
        if (out.includes(placeholder)) {
          out = out.split(placeholder).join(value);
          used.add(id);
        }
      return out;
    };
    const headers: Record<string, any> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (name === 'proxy-authorization' || name === 'proxy-connection') continue;
      const one = (v: string) => {
        // Basic sign-in carries "user:key" encoded; look inside it too.
        const basic = v.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
        if (basic) {
          const decoded = Buffer.from(basic[1], 'base64').toString();
          const swapped = swap(decoded);
          return swapped === decoded ? v : 'Basic ' + Buffer.from(swapped).toString('base64');
        }
        return swap(v);
      };
      headers[name] = Array.isArray(value) ? value.map(one) : value === undefined ? value : one(value);
    }
    const path = swap(String(req.url));
    // Bodies are read to swap a placeholder, up to a size limit.
    const chunks: Buffer[] = [];
    let size = 0;
    let streamed = false;
    for await (const chunk of req) {
      size += chunk.length;
      chunks.push(chunk);
      if (size > MAX_BODY) {
        streamed = true;
        break;
      }
    }
    let body = Buffer.concat(chunks);
    if (!streamed && body.length) {
      const text = body.toString('utf8');
      const swapped = swap(text);
      if (swapped !== text) {
        body = Buffer.from(swapped);
        headers['content-length'] = String(body.length);
        delete headers['transfer-encoding'];
      }
    }
    if (used.size) {
      const at = now();
      for (const id of used) this.store.run('UPDATE api_keys SET last_used_at=? WHERE id=?', at, id);
    }
    const upstream = httpsRequest(
      {
        host,
        port,
        servername: host,
        method: req.method,
        path,
        headers,
        ...(this.options.upstreamCa ? { ca: [...rootCertificates, ...[this.options.upstreamCa].flat()] } : {}),
      },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('Abralo could not reach ' + host);
    });
    upstream.write(body);
    if (streamed) req.pipe(upstream);
    else upstream.end();
  }
}
