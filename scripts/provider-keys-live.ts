import { mkdtempSync, readFileSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../apps/service/src/store.js';
import { ProviderKeys } from '../apps/service/src/provider-keys.js';
import { ClaudeAdapter } from '../apps/service/src/adapters/claude.js';
import { CodexAdapter } from '../apps/service/src/adapters/codex.js';
// Real provider programs, fake keys: nothing can be billed. Checks sign-in isolation and errors.
const dir = mkdtempSync(join(tmpdir(), 'abralo-keys-live-'));
const store = new Store(dir);
const keys = new ProviderKeys(store);
const fake = 'sk-fake-' + '0'.repeat(40);
const nativeAuth = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'auth.json');
const digest = () => existsSync(nativeAuth) ? createHash('sha256').update(readFileSync(nativeAuth)).digest('hex') : 'none';
const before = digest();
await keys.save('claude', fake); await keys.save('codex', fake);
const result: any = {};
for (const [name, adapter] of [['claude', new ClaudeAdapter()], ['codex', new CodexAdapter()]] as const) {
  adapter.credential = keys.credential(name);
  const info = await adapter.info();
  result[name] = { authenticated: info.authenticated, authMethod: info.authMethod, models: info.models?.length, error: info.catalogueError };
  try {
    await adapter.run({ id: name, employee: { cwd: dir, model: '', permissionMode: 'bypass', instructions: '' }, prompt: 'Say hi.', attachments: [], signal: AbortSignal.timeout(60000), emit: (e: any) => { if (e.type === 'final') result[name].final = e.text; }, decide: async () => ({ allow: false }) } as any);
  } catch (e: any) { result[name].runError = String(e.message).slice(0, 300); }
  await adapter.dispose();
}
result.codexSignInUnchanged = digest() === before;
await keys.close(); store.db.close();
console.log(JSON.stringify(result, null, 1));
rmSync(dir, { recursive: true, force: true });
process.exit(0);
