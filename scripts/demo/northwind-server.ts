import { resolve } from 'node:path';
import { Store } from '../../apps/service/src/store.js';
import { Supervisor } from '../../apps/service/src/supervisor.js';
import { createApp } from '../../apps/service/src/app.js';
import { createRelay } from '../../packages/relay/src/server.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { seedNorthwind } from './seed-northwind.js';

// Serves a freshly seeded Northwind Labs workspace for the demo recording. Agents are
// scripted stand-ins: they reply, show their steps and hand work on through the real
// workspace tools (workspace_delegate), but never call an AI provider. Approved Railway
// actions are answered here too, so nothing is ever deployed anywhere.

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startNorthwind(staticRoot: string, dir?: string) {
  const seeded = await seedNorthwind(dir);
  const store = new Store(seeded.dir);
  const E = seeded.E;
  const supervisor = new Supervisor(store);

  /** A brief to another employee, through the same workspace tool a real agent uses. */
  async function delegate(input: any, employeeId: string, task: string) {
    const client = new Client({ name: 'northwind-demo', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(input.tools.workspace.url), {
        requestInit: { headers: input.tools.workspace.headers },
      }),
    );
    const result: any = await client.callTool({ name: 'workspace_delegate', arguments: { employeeId, task } });
    await client.close();
    const text = result?.content?.[0]?.text || '';
    if (result?.isError || /"error"/.test(text)) throw new Error('workspace_delegate refused: ' + text);
  }

  /** What each agent does when asked, by the words in the request. */
  async function act(input: any) {
    const say = (text: string) => input.emit({ type: 'text', text });
    const step = async (id: string, title: string, ms: number) => {
      input.emit({ type: 'activity', id, data: { type: 'tool', title, state: 'running' } });
      await sleep(ms);
      input.emit({ type: 'activity', id, data: { type: 'tool', title, state: 'complete' } });
    };
    // Only the request itself matters, not the conversation sent along with it.
    const prompt = String(input.prompt || '').split('Current request:').pop()!;
    const name = input.employee?.name;
    if (process.env.NORTHWIND_DEBUG) console.log('[run]', name, JSON.stringify(prompt.slice(-400)));
    if (name === 'Marketing' && /contribution is ready/i.test(prompt)) {
      say('Web Engineer has finished the launch page. It matches the plan, so it’s ready for your review.');
      return;
    }
    if (name === 'Marketing' && /launch page/i.test(prompt)) {
      await step('m1', 'Reading the 2.4 launch plan', 5000);
      await delegate(input, E.eng.id, 'Build the 2.4 launch page: hero, three new features, pricing and a sign-up button. Copy is in the launch plan.');
      say('I’ve briefed Web Engineer to build the launch page from the plan. I’ll check it when it’s back.');
      return;
    }
    if (name === 'Web Engineer' && /contribution is ready/i.test(prompt)) {
      await step('e4', 'Adding the hero to the launch page', 2500);
      say('Designer’s hero is in. The launch page is ready for review.');
      return;
    }
    if (name === 'Web Engineer' && /launch page/i.test(prompt)) {
      await step('e1', 'Reading the launch plan', 2500);
      await delegate(input, E.des.id, 'Design the hero image for the 2.4 launch page, in our usual style.');
      await step('e2', 'Building the launch page', 7000);
      await step('e3', 'Checking it on phone and laptop', 3500);
      say('The launch page is built: three features, pricing and a sign-up button. Designer is finishing the hero.');
      return;
    }
    if (name === 'Designer' && /hero/i.test(prompt)) {
      await step('d1', 'Sketching three hero layouts', 4500);
      await step('d2', 'Exporting the hero image', 3000);
      say('The hero is ready: a bright 2.4 banner in our usual style, exported for phone and laptop.');
      return;
    }
    if (name === 'Release Manager' && /connected action/i.test(prompt)) {
      await step('r1', 'Checking the deploy', 1500);
      say('Deployed. The faster pricing page is live.');
      return;
    }
    if (name === 'Support') {
      say('Hi, I’m Support. I’ll answer customer questions and pass anything tricky to the right teammate.');
      return;
    }
    await step('x', 'Working', 1500);
    say('Done.');
  }

  const adapter = (harness: 'codex' | 'claude' | 'opencode') =>
    ({
      info: async () => ({
        harness,
        installed: true,
        authenticated: true,
        version: 'demo',
        detail: 'Signed in',
        models: [],
      }),
      run: async (input: any) => {
        try {
          await act(input);
        } finally {
          input.emit({ type: 'complete', data: { cancelled: false } });
        }
      },
      dispose: async () => {},
      // Sample allowance so the Usage page has something to show. OpenCode reports none.
      ...(harness === 'opencode'
        ? {}
        : {
            readLimits: async () => ({
              rateLimits: {
                primary: { usedPercent: harness === 'codex' ? 24 : 31, windowDurationMins: 300, resetsAt: Math.round(Date.now() / 1000) + 3 * 3600 },
                secondary: { usedPercent: harness === 'codex' ? 38 : 45, windowDurationMins: 10080, resetsAt: Math.round(Date.now() / 1000) + 4 * 86400 },
              },
            }),
          }),
    }) as any;
  for (const h of ['codex', 'claude', 'opencode'] as const) {
    supervisor.adapters[h] = adapter(h);
    await supervisor.catalogue.refresh(h, true);
  }

  // Teammates join through a connection server running here, never the public one. It is on
  // 127.0.0.2 so the teammate's browser is on a different origin, as in real life. An invite
  // link made here stops working when this process ends.
  const relay = createRelay({ database: ':memory:', publicDir: resolve('packages/relay/public') });
  const relayUrl = await relay.listen(0, '127.0.0.2');
  const { app, broker } = await createApp(store, {
    supervisor,
    staticRoot: resolve(staticRoot),
    phones: { relay: relayUrl },
  });
  // Railway is never called: an approved action is answered here.
  const access = broker.access.bind(broker);
  (broker as any).access = (id: string, employeeId: string, ownerId: string, name: string) => {
    try {
      return access(id, employeeId, ownerId, name);
    } catch {
      return { connection: store.one('SELECT * FROM connections WHERE id=?', id) };
    }
  };
  (broker as any).call = async () => {
    await sleep(1200);
    return { content: [{ type: 'text', text: 'Deployed northwind-website to production.' }] };
  };
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  supervisor.origin = address;
  // The one-time "Talk to the founder" card is already dismissed, as for anyone past their first day.
  const dismissed = await app.inject({
    method: 'POST',
    url: '/api/founder-contact/dismiss',
    headers: { cookie: 'workspace=' + store.newSession(seeded.owner.id), 'x-workspace-request': '1' },
  });
  if (dismissed.statusCode !== 200) throw new Error(dismissed.body);
  return {
    ...seeded,
    store,
    app,
    supervisor,
    address,
    close: async () => {
      await app.close();
      await relay.close();
    },
    cookie: () => store.newSession(seeded.owner.id),
    /** Back to "last looked yesterday evening", so each segment starts the same way. */
    resetVisit: () => store.set('organization.visited.' + seeded.owner.id, seeded.since),
  };
}
