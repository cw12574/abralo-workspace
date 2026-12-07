import { afterEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ComputerUse, isAbralo } from '../apps/service/src/computer-use.js';

const instances: ComputerUse[] = [];
afterEach(async () => { await Promise.all(instances.splice(0).map((instance) => instance.close())); });

function fixture(decide = async () => ({ allow: false }), profileRoot = mkdtempSync(join(tmpdir(), 'agent-browser-'))) {
  const active = new Map([['run-one', new AbortController()], ['run-two', new AbortController()]]);
  const events: any[] = [];
  const asked: any[] = [];
  const windows: { exe?: string; profile: string; url: string; child: any }[] = [];
  const store = {
    dir: profileRoot,
    setting: (_key: string, fallback: any) => fallback,
    user: () => ({ role: 'owner' }),
    one: (_sql: string, id: string) => ({ id, user_id: 'owner', conversation_id: 'conversation', employee_id: 'agent' }),
    employee: () => ({ name: 'Agent' }),
    emit: (...event: any[]) => events.push(event),
  };
  const approvalActions = new Map<string, any>();
  const supervisor = {
    active, approvalActions, expireApproval: () => {},
    ask: (_runId: string, data: any) => (asked.push(data), { id: 'card', state: 'pending' }),
    awaitApproval: async (_id: string, runId: string) => {
      const { allow } = await decide();
      if (!allow) return { state: 'declined' };
      return { state: 'approved', result: await approvalActions.get('desktop_control')({}, { run_id: runId }) };
    },
  };
  const computer = new ComputerUse(store as any, supervisor as any, {
    profileRoot,
    openWindow: (exe, profile, url) => {
      const child: any = new EventEmitter();
      child.kill = () => child.emit('exit', 1);
      windows.push({ exe, profile, url, child });
      return child;
    },
  });
  instances.push(computer);
  const tools = (id: string) => {
    const callbacks: Record<string, (args: any) => Promise<any>> = {};
    computer.register({ registerTool: (name: string, _definition: any, callback: any) => { callbacks[name] = callback; } }, { id, user_id: 'owner', conversation_id: 'conversation' }, { name: 'Agent' });
    return callbacks;
  };
  return { computer, tools, active, events, asked, windows, approvalActions, profileRoot };
}

async function site(html: (req: any) => string) {
  const server = createServer((req, response) => {
    if (req.url === '/login') response.setHeader('set-cookie', 'session=signed-in; Max-Age=3600; Path=/');
    response.setHeader('content-type', 'text/html');
    response.end(html(req));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as any;
  return { url: `http://127.0.0.1:${address.port}`, close: () => server.close() };
}

describe('computer use', () => {
  it('gives each task its own page in one background browser that keeps sign-ins, even after closing', async () => {
    const fixtureSite = await site((req) => `<title>Fixture</title><main><p id="who">${req.headers.cookie?.includes('session=signed-in') ? 'signed in' : 'signed out'}</p><input id="memo"><button onclick="localStorage.memo=document.querySelector('#memo').value;document.querySelector('output').textContent=localStorage.memo">Save</button><output></output><script>document.querySelector('output').textContent=localStorage.memo||'empty'</script></main>`);
    try {
      const first = fixture();
      const one = first.tools('run-one').workspace_browser;
      const two = first.tools('run-two').workspace_browser;
      await one({ action: 'navigate', url: fixtureSite.url + '/login' });
      expect(JSON.stringify(await one({ action: 'navigate', url: fixtureSite.url }))).toContain('signed in');
      // The second task shares the sign-in but has its own page.
      await two({ action: 'navigate', url: fixtureSite.url + '/other' });
      expect(JSON.stringify(await two({ action: 'snapshot' }))).toContain('signed in');
      expect(JSON.stringify(await one({ action: 'snapshot' }))).not.toContain('/other');
      expect(first.computer.pages('conversation', 'owner').map((p) => p.runId).sort()).toEqual(['run-one', 'run-two']);
      const frame = await first.computer.frame('run-one');
      expect(frame?.image.subarray(0, 2).toString('hex')).toBe('ffd8');
      const shot = await one({ action: 'screenshot' });
      expect(shot.content.some((part: any) => part.type === 'image' && part.mimeType === 'image/png')).toBe(true);
      await expect(one({ action: 'navigate', url: 'file:///C:/secret.txt' })).rejects.toThrow('http or https');
      // After Abralo closes the browser, the next task is still signed in.
      await first.computer.close();
      const later = fixture(undefined, first.profileRoot);
      expect(JSON.stringify(await later.tools('run-one').workspace_browser({ action: 'navigate', url: fixtureSite.url }))).toContain('signed in');
    } finally {
      fixtureSite.close();
    }
  }, 60000);

  it('never types passwords, and shows the values a form will send without secrets', async () => {
    const fixtureSite = await site(() => `<form action="/save" method="post"><input name="host" value="relay"><input name="value" value="rxcpyque.up.railway.app"><input type="hidden" name="csrf" value="t0ken"><input type="password" name="pw"><input name="api_key" value="sk-123"><button>Save</button></form>`);
    try {
      const f = fixture();
      const browser = f.tools('run-one').workspace_browser;
      await browser({ action: 'navigate', url: fixtureSite.url });
      expect(JSON.stringify(await browser({ action: 'fill', selector: 'input[name=pw]', value: 'hunter2' }))).toContain('Never type passwords');
      await browser({ action: 'click', selector: 'button' });
      const card = f.asked.find((a) => a.actionType === 'browser_form');
      expect(card.detail.values).toEqual([
        { name: 'host', value: 'relay' },
        { name: 'value', value: 'rxcpyque.up.railway.app' },
      ]);
      expect(JSON.stringify(card)).not.toContain('t0ken');
      expect(JSON.stringify(card)).not.toContain('sk-123');
    } finally {
      fixtureSite.close();
    }
  }, 60000);

  it('hands signing in to the human in a normal window on the same profile, and continues when it closes', async () => {
    const fixtureSite = await site(() => '<title>Sign in</title><p>Sign in</p>');
    try {
      const f = fixture();
      const browser = f.tools('run-one').workspace_browser;
      await browser({ action: 'navigate', url: fixtureSite.url });
      const waiting = JSON.parse((await browser({ action: 'sign_in', url: fixtureSite.url + '/login', reason: 'Add DNS records' })).content[0].text);
      expect(waiting.signedIn).toBe(false);
      const card = f.asked.find((a) => a.actionType === 'browser_sign_in');
      expect(card).toMatchObject({ title: `Sign in to ${new URL(fixtureSite.url).host}`, detail: { reason: 'Add DNS records' } });
      // Approving opens the window; the background browser steps aside meanwhile.
      const done = f.approvalActions.get('browser_sign_in')(card, { user_id: 'owner' });
      await expect.poll(() => f.windows.length, { timeout: 15000 }).toBe(1);
      expect(f.windows[0].url).toBe(fixtureSite.url + '/login');
      expect(f.windows[0].profile.startsWith(f.profileRoot)).toBe(true);
      await expect(browser({ action: 'snapshot' })).rejects.toThrow('signing in');
      f.windows[0].child.emit('exit', 0);
      expect(await done).toMatchObject({ signedIn: true });
      expect(JSON.stringify(await browser({ action: 'navigate', url: fixtureSite.url }))).toContain('Sign in');
    } finally {
      fixtureSite.close();
    }
  }, 60000);

  it("recognises Abralo's own window so the desktop tool never acts on it", () => {
    const store = { setting: (_k: string, fallback: any) => (_k === 'workspace.name' ? 'Studio' : fallback) };
    expect(isAbralo('Designer · Studio - Google Chrome', store)).toBe(true);
    expect(isAbralo('(3) Abralo', store)).toBe(true);
    expect(isAbralo('Namecheap - Advanced DNS - Google Chrome', store)).toBe(false);
  });

  it.runIf(process.platform === 'win32')('requires explicit consent and supports immediate revocation', async () => {
    const { computer, tools, active, events } = fixture(async () => ({ allow: true }));
    const desktop = tools('run-one').workspace_desktop;
    await expect(desktop({ action: 'screenshot' })).rejects.toThrow('Request desktop control');
    const response = await desktop({ action: 'request', reason: 'Open a desktop app' });
    expect(JSON.parse(response.content[0].text).active).toBe(true);
    // Input must name the window it is meant for, and never Abralo.
    expect(JSON.stringify(await desktop({ action: 'key', value: '{ENTER}' }))).toContain('Pass window');
    expect(JSON.stringify(await desktop({ action: 'type', value: 'x', window: 'Abralo' }))).toContain('never be controlled');
    expect(computer.status('owner').active).toBe(true);
    expect(computer.revoke('owner').active).toBe(false);
    expect(events.some((event) => event[0] === 'desktop.control' && event[2].active === false)).toBe(true);
    await expect(desktop({ action: 'screenshot' })).rejects.toThrow('Request desktop control');
    await desktop({ action: 'request' });
    active.get('run-one')!.abort();
    expect(computer.status('owner').active).toBe(false);
  });

  it.runIf(process.platform === 'win32')('keeps the desktop unavailable after a declined request', async () => {
    const { tools } = fixture();
    const desktop = tools('run-one').workspace_desktop;
    const response = await desktop({ action: 'request', reason: 'Open a desktop app' });
    expect(JSON.parse(response.content[0].text).active).toBe(false);
    await expect(desktop({ action: 'click', x: 10, y: 10, window: 'Notepad' })).rejects.toThrow('Request desktop control');
  });

  it.runIf(process.platform !== 'win32')('reports desktop control as unsupported without requesting access', async () => {
    let prompted = false;
    const { tools, computer } = fixture(async () => { prompted = true; return { allow: true }; });
    const desktop = tools('run-one').workspace_desktop;
    for (const action of ['request', 'screenshot', 'click']) {
      expect(JSON.stringify(await desktop({ action }))).toContain('requires Windows');
    }
    expect(prompted).toBe(false);
    expect(computer.status().active).toBe(false);
  });
});
