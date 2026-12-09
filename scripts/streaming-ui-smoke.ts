import { chromium, expect } from '@playwright/test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Store, now } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';

process.env.WORKSPACE_HOST = '0.0.0.0'; // Disable native desktop registration in this fixture.
delete process.env.WORKSPACE_MAINTENANCE_JOB;
const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-reveal-')));
const owner = store.createOwner('Chris');
store.set('notifications.' + owner.id, { enabled: false, sound: false, privatePreview: true });
store.set('workspace.onboarded', true);
const agent = store.createEmployee(owner.id, {
  name: 'Engineer',
  role: 'Product engineering',
  harness: 'codex',
  model: '',
  cwd: '',
  instructions: '',
});
store.addMessage(
  agent.dmId,
  owner.id,
  'Chris',
  'human',
  'Make the conversation feel calm and beautifully readable.',
);
const reply = store.addMessage(
  agent.dmId,
  agent.id,
  agent.name,
  'agent',
  'A calmer conversation.',
  null,
  [],
  'reveal-smoke',
);
const { app } = await createApp(store, {
  staticRoot: process.env.STREAMING_STATIC_ROOT
    ? resolve(process.env.STREAMING_STATIC_ROOT)
    : undefined,
});
const origin = await app.listen({ host: '127.0.0.1', port: 0 });
store.run(
  'INSERT INTO runs(id,conversation_id,user_id,employee_id,message_id,response_id,state,created_at,updated_at,context_key) VALUES(?,?,?,?,?,?,?,?,?,?)',
  'reveal-smoke',
  agent.dmId,
  owner.id,
  agent.id,
  reply.id,
  reply.id,
  'completed',
  now(),
  now(),
  'reveal-smoke',
);
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1280, height: 640 } });
await page.emulateMedia({ reducedMotion: 'no-preference' });
const errors: string[] = [];
page.on('pageerror', (error) => errors.push(error.message));
await page.route('**/api/providers*', (route) => route.fulfill({ json: [] }));
const emit = async (type: string, payload: any) =>
  page.evaluate(
    ({ conversationId, type, payload }) => {
      window.dispatchEvent(
        new CustomEvent('workspace-event', { detail: { conversationId, type, payload } }),
      );
    },
    { conversationId: agent.dmId, type, payload },
  );
const run = (state: string) => {
  store.run('UPDATE runs SET state=? WHERE id=?', state, 'reveal-smoke');
  return emit('run.changed', { id: 'reveal-smoke', employee_id: agent.id, state });
};
const update = (text: string) => {
  store.run('UPDATE messages SET text=? WHERE id=?', text, reply.id);
  return emit('message.updated', { id: reply.id, text });
};
const prose = page.locator('.message .prose').last();
try {
  await page.goto(origin + '/#setup=' + store.bootstrapToken);
  await page.getByRole('button', { name: 'Engineer', exact: false }).first().click();
  await expect(prose).toHaveText(reply.text);
  await run('running');
  await expect(page.locator('.prose-streaming')).toHaveCount(1);
  // Observe actual rendered updates, including the transient fade wrappers.
  await page.evaluate(() => {
    (window as any).revealSamples = [];
    const observer = new MutationObserver(() => {
      const prose = document.querySelector('.prose-streaming');
      if (prose)
        (window as any).revealSamples.push({
          text: prose.textContent,
          spans: prose.querySelectorAll('.text-reveal').length,
          at: performance.now(),
        });
    });
    observer.observe(document.querySelector('.message-scroll')!, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  });
  let text = reply.text;
  for (const chunk of [
    '\n\nSmall ',
    'groups ',
    'of words ',
    'arrive ',
    'gently. ',
    '**Existing text stays still.** ',
    'Readable, ',
    'without ',
    'waiting.',
  ]) {
    text += chunk;
    await update(text);
    await page.waitForTimeout(22);
  }
  await expect(prose).toContainText('Readable, without waiting.');
  await expect(prose.locator('.text-reveal')).toHaveCount(0);
  const samples = await page.evaluate(
    () => (window as any).revealSamples as { text: string; spans: number }[],
  );
  expect(
    samples.some((sample) => sample.spans > 0),
    JSON.stringify(samples),
  ).toBe(true);
  expect(Math.max(...samples.map((sample) => sample.spans))).toBeLessThan(20);
  await expect(prose.locator('strong')).toHaveText('Existing text stays still.');

  // One provider burst is spread across multiple frames, with no long backlog.
  await page.evaluate(() => {
    (window as any).revealSamples = [];
  });
  const beforeBurst = (await prose.textContent())!.length;
  const burst =
    ' Steady words arrive in small groups so the reply feels calm and remains easy to follow while you read.';
  text += burst;
  await update(text);
  await expect(prose).toContainText('while you read.');
  await expect(prose.locator('.text-reveal')).toHaveCount(0);
  const burstSamples = await page.evaluate(
    () => (window as any).revealSamples as { text: string; spans: number; at: number }[],
  );
  const distinct = burstSamples.filter(
    (sample, index) =>
      sample.text.length > beforeBurst && (!index || sample.text !== burstSamples[index - 1].text),
  );
  expect(distinct.length).toBeGreaterThanOrEqual(2);
  expect(distinct[0].text.length - beforeBurst).toBeLessThan(burst.length);
  // A burst unrolls over well under a second: gentle, never a long backlog.
  expect(distinct.at(-1)!.at - distinct[0].at).toBeLessThan(900);
  expect(Math.max(...burstSamples.map((sample) => sample.spans))).toBeLessThan(20);

  // A model writing in bursts (a few words, then a pause) reads as one steady flow:
  // the visible text keeps growing every few frames and never lurches ahead.
  // tsx names inner functions with a helper the page doesn't have.
  await page.evaluate('window.__name = (fn) => fn');
  const rhythm = await page.evaluate(
    async ({ base, conversationId, id }) => {
      const prose = () => document.querySelector('.prose-streaming')!;
      const sample: { at: number; length: number }[] = [];
      let sampling = true;
      const frame = () => {
        sample.push({ at: performance.now(), length: prose().textContent!.length });
        if (sampling) requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      const words = 'Steady words keep arriving in small uneven groups while the model thinks between them, '.repeat(6).split(' ');
      let text = base;
      for (let i = 0; i < words.length; ) {
        const group = 3 + (i % 5);
        text += ' ' + words.slice(i, i + group).join(' ');
        i += group;
        window.dispatchEvent(new CustomEvent('workspace-event', { detail: { conversationId, type: 'message.updated', payload: { id, text } } }));
        await new Promise((r) => setTimeout(r, 180 + ((i * 37) % 240)));
      }
      const sent = performance.now();
      await new Promise((r) => setTimeout(r, 1500));
      sampling = false;
      const streaming = sample.filter((s) => s.at > sample[0].at + 600 && s.at < sent);
      let stall = 0,
        longest = 0,
        jump = 0;
      for (let i = 1; i < streaming.length; i++) {
        const grew = streaming[i].length - streaming[i - 1].length;
        jump = Math.max(jump, grew);
        stall = grew > 0 ? 0 : stall + (streaming[i].at - streaming[i - 1].at);
        longest = Math.max(longest, stall);
      }
      return { text, longestStallMs: Math.round(longest), largestStepChars: jump, frames: streaming.length };
    },
    { base: text, conversationId: agent.dmId, id: reply.id },
  );
  text = rhythm.text;
  store.run('UPDATE messages SET text=? WHERE id=?', text, reply.id);
  // The previous pacing paused for 270-320 ms here and stepped up to about 20
  // characters at a time; a pause under 200 ms only happens when the model
  // itself stops for over 0.4 seconds.
  expect(rhythm.longestStallMs, JSON.stringify(rhythm)).toBeLessThan(200);
  expect(rhythm.largestStepChars, JSON.stringify(rhythm)).toBeLessThan(12);
  await expect(prose.locator('.text-reveal')).toHaveCount(0);

  // A timer must not keep firing when there is no text/fade left to reveal.
  await page.evaluate(() => {
    (window as any).revealSamples = [];
  });
  await page.waitForTimeout(250);
  expect(await page.evaluate(() => (window as any).revealSamples.length)).toBe(0);

  // Words without spaces must not stall, including CJK and a long URL.
  text += '\n\n静かな会話https://example.com/a/very/long/path';
  await update(text);
  await expect(prose).toContainText('静かな会話https://example.com/a/very/long/path', {
    timeout: 1000,
  });
  text +=
    '\n\n- Stable **formatting**\n- A [useful link](https://example.com)\n\n```ts\nconst calm = true;\n```';
  await update(text);
  await expect(prose.locator('pre code')).toHaveText('const calm = true;\n');
  await expect(prose.locator('a').filter({ hasText: 'useful link' })).toHaveAttribute(
    'href',
    'https://example.com',
  );
  await expect(prose.locator('code .text-reveal')).toHaveCount(0);

  await page.emulateMedia({ reducedMotion: 'reduce' });
  text += '\n\nReduced motion appears immediately.';
  await update(text);
  await expect(prose).toContainText('Reduced motion appears immediately.');
  await expect(prose.locator('.text-reveal')).toHaveCount(0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Simulate a background tab; the visibility transition clears pending reveals.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  text += '\n\nBackground text stays current.';
  await update(text);
  await expect(prose).toContainText('Background text stays current.');
  await expect(prose.locator('.text-reveal')).toHaveCount(0);
  await page.evaluate(() => {
    delete (document as any).hidden;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(prose.locator('.text-reveal')).toHaveCount(0);

  // Terminal states flush pending text and remove transient elements.
  for (const state of ['completed', 'cancelled', 'failed']) {
    await run('running');
    text += ` ${state} finalword`;
    await update(text);
    await run(state);
    await expect(prose).toContainText(`${state} finalword`);
    await expect(prose.locator('.text-reveal')).toHaveCount(0);
  }
  await run('running');
  text =
    '# A quieter rhythm\n\nSmall groups of words arrive gently. **Existing text stays still.**\n\n- Crisp typography\n- Comfortable spacing\n- Room to read\n\n```ts\nconst calm = true;\n```';
  await update(text);
  await expect(prose.locator('h1')).toHaveText('A quieter rhythm');
  await expect(prose.locator('.text-reveal')).toHaveCount(0);
  mkdirSync('evidence', { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
    }, theme);
    await page.screenshot({ path: `evidence/text-reveal-${theme}.png` });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: 'evidence/text-reveal-mobile.png' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
  await page.setViewportSize({ width: 1280, height: 640 });

  // ResizeObserver follows the rendered buffer, not just incoming network events.
  text +=
    '\n\n' +
    Array.from(
      { length: 25 },
      (_, index) => `Paragraph ${index + 1}: Keep the page calm while a response grows.`,
    ).join('\n\n');
  await update(text);
  const scroll = page.locator('.message-scroll').first();
  await expect
    .poll(() => scroll.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThan(2);
  await scroll.hover();
  await page.mouse.wheel(0, -450);
  await page.waitForTimeout(250);
  const held = await scroll.evaluate((el) => el.scrollTop);
  text += '\n\nThis new paragraph must not pull you away from what you are reading.';
  await update(text);
  await page.waitForTimeout(450);
  expect(Math.abs((await scroll.evaluate((el) => el.scrollTop)) - held)).toBeLessThan(2);
  await scroll.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
  });
  await page.waitForTimeout(100);
  text += '\n\nFollowing resumes when you return to the bottom.';
  await update(text);
  await expect
    .poll(() => scroll.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
    .toBeLessThan(2);
  // Feed updates faster than the display cadence while the composer stays usable.
  await expect(prose.locator('.text-reveal')).toHaveCount(0);
  const burstSuffix = ' Fresh evidence helps us choose the next useful step.';
  await page.evaluate(
    ({ base, suffix, conversationId, id }) => {
      const w = window as any;
      w.revealSamples = [];
      w.pacingLongTasks = [];
      w.pacingObserver = new PerformanceObserver((list) => {
        w.pacingLongTasks.push(...list.getEntries().map((entry) => entry.duration));
      });
      w.pacingObserver.observe({ type: 'longtask' });
      let count = 0;
      w.pacingDone = false;
      const timer = setInterval(() => {
        count++;
        window.dispatchEvent(
          new CustomEvent('workspace-event', {
            detail: {
              conversationId,
              type: 'message.updated',
              payload: { id, text: base + suffix.repeat(count) },
            },
          }),
        );
        if (count === 40) {
          clearInterval(timer);
          w.pacingDone = true;
        }
      }, 15);
    },
    { base: text, suffix: burstSuffix, conversationId: agent.dmId, id: reply.id },
  );
  const composer = page.locator('.composer textarea');
  await composer.fill('Typing stays responsive during a reply.');
  await expect(composer).toHaveValue('Typing stays responsive during a reply.');
  await expect.poll(() => page.evaluate(() => (window as any).pacingDone)).toBe(true);
  text += burstSuffix.repeat(40);
  store.run('UPDATE messages SET text=? WHERE id=?', text, reply.id);
  await expect(prose).toContainText(burstSuffix.trim().repeat(1));
  await expect.poll(() => prose.textContent()).toContain(burstSuffix.repeat(40));
  await expect(prose.locator('.text-reveal')).toHaveCount(0);
  const pacingMetrics = await page.evaluate(() => {
    const w = window as any;
    w.pacingObserver.disconnect();
    const samples = w.revealSamples as { text: string; at: number }[];
    const shown = samples.filter((sample, index) => !index || sample.text !== samples[index - 1].text);
    return {
      incomingUpdates: 40,
      displayedUpdates: shown.length,
      // Drawn at a steady cadence, never once per network update.
      displayedPerSecond: Math.round((shown.length / Math.max(1, shown.at(-1)!.at - shown[0].at)) * 1000),
      maxLongTaskMs: Math.round(Math.max(0, ...w.pacingLongTasks)),
    };
  });
  expect(pacingMetrics.displayedPerSecond).toBeLessThanOrEqual(32);
  expect(pacingMetrics.maxLongTaskMs).toBeLessThan(250);
  await composer.fill('');
  await run('completed');
  await expect(prose.locator('.text-reveal')).toHaveCount(0);
  expect(errors).toEqual([]);
  console.log(
    JSON.stringify({
      status: 'passed',
      performance: pacingMetrics,
      rhythm: { longestStallMs: rhythm.longestStallMs, largestStepChars: rhythm.largestStepChars },
      checks: [
        'word groups and transient fades',
        'burst pacing, bounded catch-up and idle rendering',
        'background tab flush without replay',
        'Markdown and code',
        'CJK/long tokens',
        'reduced motion',
        'completion/cancellation/failure',
        'text replacement',
        'light/dark/mobile',
        'follow rendered growth; pause and resume on user scroll',
      ],
      fixture: 'isolated database and synthetic stream; no provider calls',
    }),
  );
} finally {
  await browser.close();
  await app.close();
}
