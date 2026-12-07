import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { ApiError, uid, type Store } from './store.js';
import { Vault } from './vault.js';

export type KeyHarness = 'claude' | 'codex';
export type ProviderKey = { id: string; key: string; savedAt: string };
export interface ProviderCredential {
  current(): ProviderKey | undefined;
  /** Saved key that could not be decrypted: never fall back to another account's billing. */
  problem(): string | undefined;
  /** A loopback address that hands the key over once, then stops working. */
  handover(): Promise<string>;
}
const names: Record<KeyHarness, string> = { claude: 'Anthropic', codex: 'OpenAI' };
const vaultId = (harness: KeyHarness) => 'provider-key-' + harness;
const HANDOVER_MS = 2 * 60 * 1000;

/** API keys the owner chose to use instead of a subscription. Encrypted at rest; never returned by the API. */
export class ProviderKeys {
  private keys = new Map<KeyHarness, ProviderKey>();
  private problems = new Map<KeyHarness, string>();
  private tokens = new Map<string, { harness: KeyHarness; expires: number }>();
  private server?: Promise<Server>;
  constructor(private store: Store) {}
  async load() {
    for (const harness of ['claude', 'codex'] as const) {
      if (!existsSync(join(this.store.dir, 'secret-' + vaultId(harness)))) continue;
      try {
        const saved = (await Vault.open(this.store.dir)).get(vaultId(harness));
        if (typeof saved.key !== 'string') throw new Error('missing');
        this.keys.set(harness, saved);
      } catch {
        this.problems.set(harness, `The saved ${names[harness]} API key could not be read. Remove it, then add it again.`);
      }
    }
  }
  credential(harness: KeyHarness): ProviderCredential {
    return {
      current: () => this.keys.get(harness),
      problem: () => this.problems.get(harness),
      handover: () => this.handover(harness),
    };
  }
  has(harness: KeyHarness) {
    return this.keys.has(harness) || this.problems.has(harness);
  }
  /** Listing models is free, so this confirms a key without spending anything. */
  async verify(harness: KeyHarness, key: string) {
    let status: number;
    try {
      const response = await fetch(
        harness === 'claude' ? 'https://api.anthropic.com/v1/models' : 'https://api.openai.com/v1/models',
        {
          headers: harness === 'claude'
            ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
            : { Authorization: `Bearer ${key}` },
          redirect: 'error',
          signal: AbortSignal.timeout(15000),
        },
      );
      status = response.status;
      void response.body?.cancel().catch(() => {});
    } catch {
      throw new ApiError(502, `Could not reach ${names[harness]} to check the key. Nothing was saved. Try again.`);
    }
    if (status === 401) throw new ApiError(400, `${names[harness]} did not accept that key. Check it and try again.`);
    if (status === 403) throw new ApiError(400, `${names[harness]} says that key cannot list models. Allow model access for the key, or create another.`);
    if (status < 200 || status > 299) throw new ApiError(502, `${names[harness]} could not check the key just now. Nothing was saved. Try again.`);
  }
  async save(harness: KeyHarness, key: string) {
    const saved = { id: uid(), key, savedAt: new Date().toISOString() };
    (await Vault.open(this.store.dir)).set(vaultId(harness), saved);
    this.problems.delete(harness);
    this.keys.set(harness, saved);
  }
  remove(harness: KeyHarness) {
    rmSync(join(this.store.dir, 'secret-' + vaultId(harness)), { force: true });
    this.keys.delete(harness);
    this.problems.delete(harness);
    for (const [token, entry] of this.tokens) if (entry.harness === harness) this.tokens.delete(token);
  }
  private async handover(harness: KeyHarness) {
    const server = await (this.server ??= this.listen());
    const token = randomBytes(32).toString('hex');
    for (const [old, entry] of this.tokens) if (entry.expires < Date.now()) this.tokens.delete(old);
    this.tokens.set(token, { harness, expires: Date.now() + HANDOVER_MS });
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}/${token}`;
  }
  private listen() {
    return new Promise<Server>((resolve, reject) => {
      const server = createServer((req, res) => {
        const token = (req.url || '').slice(1);
        const entry = this.tokens.get(token);
        this.tokens.delete(token);
        const key = entry && entry.expires >= Date.now() ? this.keys.get(entry.harness)?.key : undefined;
        res.writeHead(key ? 200 : 410, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store', Connection: 'close' });
        res.end(key || '');
      });
      server.unref();
      server.once('error', (error) => { this.server = undefined; reject(error); });
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
  }
  async close() {
    const server = await this.server?.catch(() => undefined);
    this.server = undefined;
    this.tokens.clear();
    server?.closeAllConnections();
    server?.close();
  }
}
