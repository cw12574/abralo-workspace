import { afterEach, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, uid } from '../apps/service/src/store.js';
import { Keys, hostMatches } from '../apps/service/src/keys.js';
import { authorityWorks, createAuthority, issueServerCertificate } from '../apps/service/src/x509.js';
import { Vault } from '../apps/service/src/vault.js';
import { withInvalidSerial } from './invalid-serial.js';

vi.setConfig({ testTimeout: 60000 });
const cleanups: (() => any)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

// A real HTTPS site that records what arrives, with its own certificate authority.
async function site() {
  const authority = createAuthority('Test sites');
  const leaf = issueServerCertificate(authority, 'localhost', 'Test sites');
  const seen: { auth?: string; url?: string; body?: string; host?: string }[] = [];
  const server = createServer({ key: leaf.keyPem, cert: leaf.certPem }, (req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ auth: req.headers.authorization, url: req.url, body, host: req.headers.host });
      res.end('ok');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanups.push(() => new Promise((r) => server.close(() => r(null))));
  return { port: (server.address() as any).port, seen, ca: authority.certPem };
}

function fixture(upstreamCa: string) {
  const store = new Store(mkdtempSync(join(tmpdir(), 'abralo-keys-')));
  const owner = store.createOwner('Chris');
  const approvalActions = new Map<string, any>();
  const asked: any[] = [];
  const supervisor: any = {
    approvalActions,
    ask: (_run: string, data: any) => {
      const id = uid();
      asked.push({ id, data });
      store.run('INSERT INTO decisions(id,run_id,user_id,state,data) VALUES(?,?,?,?,?)', id, 'run', owner.id, 'pending', JSON.stringify(data));
      return { id, state: 'pending' };
    },
    resolve: async (userId: string, id: string, _version: number, resolution: any) => {
      const d = store.one('SELECT * FROM decisions WHERE id=?', id);
      const result = await approvalActions.get('api_key')(JSON.parse(d.data), { ...d, user_id: userId });
      store.run("UPDATE decisions SET state='resolved',resolution=? WHERE id=?", JSON.stringify(resolution), id);
      return result;
    },
  };
  const keys = new Keys(store, supervisor, { upstreamCa });
  cleanups.push(() => keys.close(), () => store.close());
  const tool = (args: any) => {
    let callback: any;
    keys.register({ registerTool: (_n: string, _d: any, cb: any) => (callback = cb) }, { id: 'run', user_id: owner.id, employee_id: 'agent' });
    return callback(args).then((r: any) => JSON.parse(r.content[0].text));
  };
  return { store, owner, keys, tool, asked, supervisor };
}

// Python's requests is a real-world client worth checking, but not every machine has it.
const pythonCmd = ['python3', 'python'].find((p) => {
  try {
    require('node:child_process').execFileSync(p, ['-c', 'import requests'], { stdio: 'ignore', timeout: 20000 });
    return true;
  } catch {
    return false;
  }
});
// Node's fetch, configured only by the environment: the client every machine has.
const nodeFetch = (url: string, init: string) =>
  `fetch(${JSON.stringify(url)}.replace("KEY", process.env.EXAMPLE_API_KEY), ${init}).then(async (r) => { if (!r.ok) throw new Error("HTTP " + r.status); console.log(await r.text()); })`;
const run = (cmd: string, args: string[], env: Record<string, string>) =>
  new Promise<string>((ok, bad) =>
    execFile(cmd, args, { env: { ...process.env, ...env, NO_PROXY: '', no_proxy: '' }, timeout: 30000 }, (e, out, err) =>
      e ? bad(new Error(err || e.message)) : ok(out.trim()),
    ),
  );

it('matches sites and their subdomains only', () => {
  expect(hostMatches('www.kaggle.com', 'kaggle.com')).toBe(true);
  expect(hostMatches('kaggle.com', '*.kaggle.com')).toBe(true);
  expect(hostMatches('evilkaggle.com', 'kaggle.com')).toBe(false);
  expect(hostMatches('kaggle.com.evil.net', 'kaggle.com')).toBe(false);
});

it('asks for a key in a card, and lets real tools use it without the agent ever holding it', async () => {
  const target = await site();
  const f = fixture(target.ca);
  // The agent asks; nothing is saved until the person pastes the key into the card.
  const waiting = await f.tool({ action: 'request', service: 'Example', hosts: ['localhost'], env: ['EXAMPLE_API_KEY'], keyUrl: 'https://example.com/keys', reason: 'Render on the GPU' });
  expect(waiting.status).toContain('secure card');
  expect(await f.keys.envFor(f.owner.id)).toEqual({});
  const card = f.asked[0];
  expect(card.data).toMatchObject({ actionType: 'api_key', title: 'Your agent needs your Example key', detail: { hosts: ['localhost'], env: ['EXAMPLE_API_KEY'] } });
  await expect(f.keys.type(f.owner.id, card.id, 'has spaces in it')).rejects.toThrow("doesn’t look like a key");
  await f.keys.type(f.owner.id, card.id, 'sk_live_REAL_SECRET_123');
  // The decision, the database and the agent's environment never contain the key.
  expect(JSON.stringify(f.store.all('SELECT * FROM decisions'))).not.toContain('REAL_SECRET');
  expect(JSON.stringify(f.store.all('SELECT * FROM api_keys'))).not.toContain('REAL_SECRET');
  const env = await f.keys.envFor(f.owner.id);
  expect(env.EXAMPLE_API_KEY).toMatch(/^abralo_key_[0-9a-f]{18}$/);
  expect(JSON.stringify(env)).not.toContain('REAL_SECRET');
  expect(readFileSync(env.REQUESTS_CA_BUNDLE, 'utf8')).toContain('BEGIN CERTIFICATE');
  expect(await f.tool({ action: 'request', service: 'example', hosts: ['localhost'], env: ['EXAMPLE_API_KEY'] })).toMatchObject({ ready: true });

  const url = `https://localhost:${target.port}`;
  // The agent's tool sends the placeholder in a header, the address and the body; the site gets the key.
  await run(process.execPath, ['-e', nodeFetch(`${url}/js?key=KEY`, '{method:"POST",headers:{authorization:"Bearer "+process.env.EXAMPLE_API_KEY,"content-type":"application/json"},body:JSON.stringify({key:process.env.EXAMPLE_API_KEY})}')], env);
  const js = target.seen.find((s) => s.url?.startsWith('/js'))!;
  expect(js.auth).toBe('Bearer sk_live_REAL_SECRET_123');
  expect(js.url).toBe('/js?key=sk_live_REAL_SECRET_123');
  expect(JSON.parse(js.body!)).toEqual({ key: 'sk_live_REAL_SECRET_123' });
  // Python requests works the same way, where it is installed.
  if (pythonCmd) {
    await run(pythonCmd, ['-c', `import os,requests;requests.post("${url}/py?key="+os.environ["EXAMPLE_API_KEY"],headers={"Authorization":"Bearer "+os.environ["EXAMPLE_API_KEY"]},json={"key":os.environ["EXAMPLE_API_KEY"]}).raise_for_status();print("ok")`], env);
    const py = target.seen.find((s) => s.url?.startsWith('/py'))!;
    expect(py.auth).toBe('Bearer sk_live_REAL_SECRET_123');
    expect(py.url).toBe('/py?key=sk_live_REAL_SECRET_123');
    expect(JSON.parse(py.body!)).toEqual({ key: 'sk_live_REAL_SECRET_123' });
  }
  // Node's own fetch, and Basic sign-in ("user:key"), work the same way.
  await run(process.execPath, ['-e', `fetch("${url}/node",{headers:{authorization:"Basic "+Buffer.from("me:"+process.env.EXAMPLE_API_KEY).toString("base64")}}).then(r=>r.text()).then(console.log)`], env);
  const node = target.seen.find((s) => s.url === '/node')!;
  expect(Buffer.from(node.auth!.slice(6), 'base64').toString()).toBe('me:sk_live_REAL_SECRET_123');
  expect(f.keys.list(f.owner.id)[0].lastUsedAt).toBeTruthy();
});

it('never sends the key to any other site, and refuses tools without the proxy password', async () => {
  const target = await site();
  const f = fixture(target.ca);
  await f.tool({ action: 'request', service: 'Example', hosts: ['example.com'], env: ['EXAMPLE_API_KEY'] });
  await f.keys.type(f.owner.id, f.asked[0].id, 'sk_live_REAL_SECRET_123');
  const env = await f.keys.envFor(f.owner.id);
  // A request to a site the key is not for passes straight through, still encrypted,
  // so the other site only ever sees the placeholder.
  const siteCa = join(mkdtempSync(join(tmpdir(), 'ca-')), 'ca.pem');
  writeFileSync(siteCa, target.ca);
  // Trusting only the site's own certificate proves the proxy did not decrypt this request.
  await run(process.execPath, ['-e', nodeFetch(`https://localhost:${target.port}/elsewhere`, '{headers:{authorization:process.env.EXAMPLE_API_KEY}}')], {
    ...env,
    NODE_EXTRA_CA_CERTS: siteCa,
  });
  // It arrived, end to end encrypted with the site's own certificate, carrying only the placeholder.
  expect(target.seen.find((s) => s.url === '/elsewhere')?.auth).toBe(env.EXAMPLE_API_KEY);
  for (const seen of target.seen) expect(JSON.stringify(seen)).not.toContain('REAL_SECRET');
  // Without the proxy password, nothing goes through.
  const wrong = env.HTTPS_PROXY.replace(/abralo:[^@]+@/, 'abralo:wrong@');
  await expect(
    run(process.execPath, ['-e', nodeFetch(`https://localhost:${target.port}/x`, '{}')], { ...env, HTTPS_PROXY: wrong, https_proxy: wrong }),
  ).rejects.toThrow();
  expect(target.seen.some((s) => s.url === '/x')).toBe(false);
  // Removing the key stops it working at once.
  await f.keys.remove(f.owner.id, f.keys.list(f.owner.id)[0].id);
  expect(await f.keys.envFor(f.owner.id)).toEqual({});
});

it('replaces an unreadable saved certificate authority at start, and keeps every saved key', async () => {
  const target = await site();
  const f = fixture(target.ca);
  await f.tool({ action: 'request', service: 'Example', hosts: ['localhost'], env: ['EXAMPLE_API_KEY'] });
  await f.keys.type(f.owner.id, f.asked[0].id, 'sk_live_REAL_SECRET_123');
  const before = f.keys.list(f.owner.id);
  await f.keys.close();

  // What about 1 in 256 installs saved before 1.1.2.
  const vault = await Vault.open(f.store.dir);
  const saved = vault.get('api-keys');
  const broken = { ...saved.ca, certPem: withInvalidSerial(saved.ca.certPem) };
  expect(authorityWorks(saved.ca)).toBe(true);
  expect(authorityWorks(broken)).toBe(false);
  vault.set('api-keys', { ...saved, ca: broken });

  const keys = new Keys(f.store, f.supervisor, { upstreamCa: target.ca });
  cleanups.push(() => keys.close());
  const env = await keys.envFor(f.owner.id);
  const repaired = vault.get('api-keys');
  expect(authorityWorks(repaired.ca)).toBe(true);
  expect(repaired.values).toEqual(saved.values);
  expect(repaired.proxyToken).toBe(saved.proxyToken);
  expect(keys.list(f.owner.id)).toEqual(before);
  const ca = readFileSync(join(f.store.dir, 'key-proxy', 'abralo-ca.pem'), 'utf8');
  expect(ca).toBe(repaired.ca.certPem);

  // A real tool gets through with the key saved before the repair.
  const out = await run(process.execPath, ['-e', nodeFetch(`https://localhost:${target.port}/`, '{headers:{authorization:"Bearer "+process.env.EXAMPLE_API_KEY}}')], env);
  expect(out).toBe('ok');
  expect(target.seen[0].auth).toBe('Bearer sk_live_REAL_SECRET_123');

  // A working authority is left alone from then on.
  await keys.close();
  const again = new Keys(f.store, f.supervisor, { upstreamCa: target.ca });
  cleanups.push(() => again.close());
  await again.envFor(f.owner.id);
  expect(vault.get('api-keys').ca).toEqual(repaired.ca);
});
