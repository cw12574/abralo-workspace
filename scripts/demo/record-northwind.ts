import { chromium, expect, type Browser, type Locator, type Page } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { morningZone } from './story-clock.js';

// Raw footage and gallery images for the Product Hunt video, from a freshly seeded
// Northwind Labs workspace (see seed-northwind.ts). No voice; each storyboard beat is
// its own clip so it can be cut to the voice-over.
//
//   npx vite build --config apps/web/vite.config.ts --configLoader native
//   npx tsx scripts/demo/record-northwind.ts [output-directory] [invite]   (invite: that clip only)
//
// Clips are 1920x1080 H.264 (the phone clip is 1170x2532), captured frame by frame from
// Chrome rather than with Playwright's low-bitrate video. Headless Chrome draws no mouse
// pointer, so a plain arrow is drawn where the real mouse is. Gallery images are exactly
// 1270x760. Every screen is the real app; agents are scripted stand-ins (no AI calls) and
// the Railway and Gmail approvals are answered locally, so nothing is deployed or sent.

const zone = morningZone();
process.env.TZ = zone;
const { startNorthwind } = await import('./northwind-server.js');

const out = resolve(process.argv[2] || 'evidence/northwind-demo');
const clips = join(out, 'footage');
const gallery = join(out, 'gallery');
for (const d of [clips, gallery]) mkdirSync(d, { recursive: true });
const staticRoot = resolve('dist/web');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errors: string[] = [];
/** Requests the app could not complete, kept to explain a failed recording. */
const failedRequests: string[] = [];
/** Opening the app fresh can be slow on a busy computer; nothing is being filmed yet. */
const LOAD_MS = 20000;

/** A visible pointer (arrow on a laptop, a touch dot on a phone) that follows the real mouse. */
function pointer(touch: boolean) {
  return `(() => {
    const add = () => {
      if (document.getElementById('demo-pointer')) return;
      const el = document.createElement('div');
      el.id = 'demo-pointer';
      el.style.cssText = 'position:fixed;left:0;top:0;z-index:2147483647;pointer-events:none;transition:transform 120ms ease, opacity 200ms;opacity:0;';
      el.innerHTML = ${JSON.stringify(
        touch
          ? '<div style="width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;background:rgba(40,40,40,.28);border:2px solid rgba(255,255,255,.9);box-shadow:0 1px 4px rgba(0,0,0,.25)"></div>'
          : '<svg width="22" height="30" viewBox="0 0 22 30" style="filter:drop-shadow(0 1px 1.5px rgba(0,0,0,.35))"><path d="M1.5 1.5 L1.5 23 L7 18 L10.6 27 L14 25.6 L10.5 16.8 L18 16.8 Z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>',
      )};
      document.documentElement.appendChild(el);
      let x = 0, y = 0;
      addEventListener('mousemove', (e) => { x = e.clientX; y = e.clientY; el.style.opacity = '1'; el.style.transform = 'translate(' + x + 'px,' + y + 'px)'; }, true);
      addEventListener('mousedown', () => { el.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(.82)'; }, true);
      addEventListener('mouseup', () => { el.style.transform = 'translate(' + x + 'px,' + y + 'px)'; }, true);
      ${touch ? "addEventListener('mouseup', () => { el.style.opacity = '0'; }, true);" : ''}
    };
    if (document.readyState === 'loading') addEventListener('DOMContentLoaded', add); else add();
  })();`;
}

type Shot = { page: Page; touch: boolean; mouse: { x: number; y: number } };

async function open(browser: Browser, s: any, opts: { width: number; height: number; scale: number; touch?: boolean; view?: string; still?: boolean }) {
  s.resetVisit();
  const context = await browser.newContext({
    viewport: { width: opts.width, height: opts.height },
    deviceScaleFactor: opts.scale,
    locale: 'en-US',
    timezoneId: zone,
    colorScheme: 'light',
  });
  await context.addCookies([{ name: 'workspace', value: s.cookie(), url: s.address }]);
  if (!opts.still) await context.addInitScript(pointer(!!opts.touch));
  if (opts.view) await context.addInitScript((v) => localStorage.setItem('active-view', v), opts.view);
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('requestfailed', (r) => failedRequests.push(`${r.url().replace(s.address, '')} ${r.failure()?.errorText}`));
  page.on('response', (r) => {
    if (r.status() >= 400) failedRequests.push(`${r.url().replace(s.address, '')} ${r.status()}`);
  });
  await page.goto(s.address);
  if (opts.view === 'organization') await expect(page.locator('.org-map')).toBeVisible({ timeout: LOAD_MS });
  await sleep(1200);
  const shot: Shot = { page, touch: !!opts.touch, mouse: { x: opts.width * 0.62, y: opts.height * 0.55 } };
  if (!opts.touch && !opts.still) await page.mouse.move(shot.mouse.x, shot.mouse.y);
  return shot;
}

/** Eased pointer travel, the way a person moves a mouse. */
async function glide(shot: Shot, x: number, y: number, ms = 650) {
  const { page, mouse } = shot;
  if (shot.touch) {
    await page.mouse.move(x, y);
    shot.mouse = { x, y };
    return;
  }
  const steps = Math.max(8, Math.round(ms / 16));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
    await page.mouse.move(mouse.x + (x - mouse.x) * e, mouse.y + (y - mouse.y) * e);
    await sleep(16);
  }
  shot.mouse = { x, y };
}
async function point(shot: Shot, target: Locator, ms?: number) {
  await target.scrollIntoViewIfNeeded();
  const box = (await target.boundingBox())!;
  await glide(shot, box.x + box.width / 2, box.y + box.height / 2, ms);
}
async function click(shot: Shot, target: Locator, pause = 250, travel?: number) {
  await point(shot, target, travel);
  await sleep(pause);
  await shot.page.mouse.down();
  await sleep(90);
  await shot.page.mouse.up();
  await sleep(300);
}
async function type(shot: Shot, target: Locator, text: string) {
  await click(shot, target);
  await target.pressSequentially(text, { delay: 32 });
}

/** Records the page frame by frame until `stop` is called, then encodes an MP4. */
async function film(shot: Shot, name: string, size: { width: number; height: number }) {
  const { page } = shot;
  const dir = join(out, '.frames-' + name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const cdp = await page.context().newCDPSession(page);
  const frames: { file: string; at: number }[] = [];
  cdp.on('Page.screencastFrame', async (f: any) => {
    const file = join(dir, String(frames.length).padStart(6, '0') + '.jpg');
    writeFileSync(file, Buffer.from(f.data, 'base64'));
    frames.push({ file, at: f.metadata.timestamp });
    await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
  });
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 });
  // Nudge one paint so the first frame arrives at once.
  await page.evaluate(() => document.body.getBoundingClientRect());
  await sleep(300);
  return async () => {
    const end = Date.now() / 1000;
    await sleep(200);
    await cdp.send('Page.stopScreencast');
    await cdp.detach().catch(() => {});
    if (!frames.length) throw new Error('No frames for ' + name);
    const list = frames.map((f, i) => {
      const next = i + 1 < frames.length ? frames[i + 1].at : Math.max(end, f.at + 0.04);
      return `file '${f.file.replace(/\\/g, '/')}'\nduration ${Math.max(0.001, next - f.at).toFixed(4)}`;
    });
    list.push(`file '${frames[frames.length - 1].file.replace(/\\/g, '/')}'`);
    writeFileSync(join(dir, 'list.txt'), list.join('\n'));
    const file = join(clips, name + '.mp4');
    execFileSync('ffmpeg', [
      '-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', join(dir, 'list.txt'),
      '-vf', `fps=30,scale=${size.width}:${size.height}:flags=lanczos,format=yuv420p`,
      '-c:v', 'libx264', '-preset', 'slow', '-crf', '14', '-movflags', '+faststart', file,
    ]);
    rmSync(dir, { recursive: true, force: true });
    const seconds = frames[frames.length - 1].at - frames[0].at;
    console.log(`${name}.mp4 ${size.width}x${size.height} ~${Math.round(end - frames[0].at)}s (${frames.length} frames, ${seconds.toFixed(1)}s of change)`);
    return file;
  };
}

const LAPTOP = { width: 1440, height: 810, scale: 4 / 3 };
const HD = { width: 1920, height: 1080 };
const PHONE = { width: 390, height: 844, scale: 3, touch: true };
const PHONE_SIZE = { width: 1170, height: 2532 };
const GALLERY = { width: 1270, height: 760, scale: 1 };
/** Made up, like everyone else in Northwind Labs. */
const INVITED = 'Jordan Lee';
const browser = await chromium.launch({ channel: 'chrome', headless: true });

async function still(page: Page, name: string) {
  const file = join(gallery, name + '.png');
  await page.screenshot({ path: file });
  return file;
}

/**
 * 06 (56–66s): invite a teammate, then the teammate opens the link in their own browser.
 * Two browsers, so two recordings joined with a straight cut.
 */
async function recordInvite() {
  const t = await startNorthwind(staticRoot);
  const owner = await open(browser, t, { ...LAPTOP, view: 'organization' });
  await owner.page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: t.address });
  // Off camera: the button is below the employees, so have it in view and the pointer near it.
  const inviteButton = owner.page.getByRole('button', { name: 'Invite a teammate' });
  await inviteButton.scrollIntoViewIfNeeded();
  await glide(owner, 420, 640, 100);
  let stop = await film(owner, '06-part-1', HD);
  await click(owner, inviteButton, 100, 350);
  const dialog = owner.page.getByRole('dialog');
  await expect(dialog.getByRole('heading', { name: 'Invite a teammate' })).toBeVisible();
  await click(owner, dialog.getByLabel('Their name'), 50, 350);
  await dialog.getByLabel('Their name').pressSequentially(INVITED, { delay: 32 });
  await click(owner, dialog.getByRole('button', { name: 'Get invite link' }), 100, 400);
  const field = dialog.getByLabel('Link for ' + INVITED.split(' ')[0]);
  await expect(field).toHaveValue(/\/pair#/, { timeout: LOAD_MS });
  await click(owner, dialog.getByRole('button', { name: 'Copy link' }), 100, 250);
  await expect(dialog.getByText(/^Copied\./)).toBeVisible();
  await sleep(900);
  const first = await stop();
  const link = await owner.page.evaluate('navigator.clipboard.readText()') as string;
  if (link !== (await field.inputValue())) throw new Error('The copied link is not the one on screen');

  // The teammate's own browser: nothing shared with the owner's, only the link.
  const context = await browser.newContext({
    viewport: { width: LAPTOP.width, height: LAPTOP.height },
    deviceScaleFactor: LAPTOP.scale,
    locale: 'en-US',
    timezoneId: zone,
    colorScheme: 'light',
  });
  await context.addInitScript(pointer(false));
  const page = await context.newPage();
  page.on('pageerror', (e) => errors.push('teammate: ' + e.message));
  const teammate: Shot = { page, touch: false, mouse: { x: LAPTOP.width * 0.62, y: LAPTOP.height * 0.62 } };
  await page.goto(link);
  await expect(page.getByRole('heading', { name: 'Connected' })).toBeVisible({ timeout: LOAD_MS });
  await page.mouse.move(teammate.mouse.x, teammate.mouse.y);
  await sleep(400);
  stop = await film(teammate, '06-part-2', HD);
  await sleep(300);
  await click(teammate, page.getByRole('button', { name: 'Open Abralo' }), 100, 350);
  await expect(page.locator('nav')).toContainText('Marketing', { timeout: LOAD_MS });
  await sleep(700);
  await click(teammate, page.locator('nav').getByRole('button', { name: /^Marketing/ }).first(), 100, 450);
  await sleep(1400);
  const second = await stop();

  const joined = join(clips, '06-invite-teammate.mp4');
  const list = join(out, '.join.txt');
  writeFileSync(list, [first, second].map((f) => `file '${f.replace(/\\/g, '/')}'`).join('\n'));
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', list, '-c', 'copy', '-movflags', '+faststart', joined]);
  for (const f of [first, second, list]) rmSync(f);

  // The link was readable on screen. It works once; prove it is spent, then remove the teammate.
  const stranger = await (await browser.newContext()).newPage();
  await stranger.goto(link);
  await sleep(6000);
  if (await stranger.getByRole('heading', { name: 'Connected' }).isVisible()) throw new Error('The filmed link still works');
  console.log('The filmed link, opened again: ' + JSON.stringify((await stranger.locator('body').innerText()).slice(0, 200)));
  await stranger.context().close();
  const invited = t.store.one('SELECT id FROM humans WHERE name=?', INVITED);
  const removed = await owner.page.request.delete(t.address + '/api/teammates/' + invited.id, { headers: { 'x-workspace-request': '1' } });
  if (!removed.ok()) throw new Error('Could not remove the invited teammate: ' + (await removed.text()));
  await context.close();
  await owner.page.context().close();
  await t.close();
  // With the workspace and its connection server gone, the address answers nothing at all.
  const { hostname, port } = new URL(link);
  const answers = await new Promise<boolean>((done) => {
    const socket = connect({ host: hostname, port: Number(port), timeout: 3000 });
    const end = (open: boolean) => {
      socket.destroy();
      done(open);
    };
    socket.on('connect', () => end(true)).on('error', () => end(false)).on('timeout', () => end(false));
  });
  if (answers) throw new Error('The connection server is still running');
  console.log('The filmed link no longer works: used once, teammate removed, connection server gone');
}

try {
  if (process.argv[3] === 'invite') {
    await recordInvite();
    if (errors.length) throw new Error('Page errors: ' + errors.join('; '));
    console.log(JSON.stringify({ status: 'done', out, zone }));
    process.exit(0);
  }

  // ── The main story: one workspace, beats in order ──────────────────────────────
  const s = await startNorthwind(staticRoot);
  const E = s.E;

  // Gallery 1 and 3, before anything changes.
  {
    const g = await open(browser, s, { ...GALLERY, view: 'organization', still: true });
    await still(g.page, '1-organization');
    await g.page.getByRole('button', { name: 'Release Manager', exact: true }).first().click();
    await expect(g.page.locator('.connection-action')).toContainText('Deploy the website');
    await sleep(600);
    await still(g.page, '3-approval-card');
    await g.page.context().close();
  }

  // 01 (0–6s): the organization screen, pointer still.
  let shot = await open(browser, s, { ...LAPTOP, view: 'organization' });
  let stop = await film(shot, '01-organization', HD);
  await sleep(7000);
  await stop();

  // 02 (6–16s): "+" to hire Support on Codex, into the Operations team.
  stop = await film(shot, '02-hire-support', HD);
  await sleep(700);
  const plus = shot.page.getByRole('button', { name: 'Add to Operations' });
  await point(shot, shot.page.getByRole('button', { name: 'Operations', exact: true }).first(), 700);
  await click(shot, plus);
  const dialog = shot.page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await sleep(500);
  await type(shot, dialog.getByRole('textbox', { name: 'Name' }), 'Support');
  await type(shot, dialog.getByRole('textbox', { name: 'Role' }), 'Answers customer questions');
  const harness = dialog.getByRole('combobox', { name: /Harness|Provider/ });
  await point(shot, harness);
  await harness.selectOption('codex');
  await sleep(500);
  await click(shot, dialog.getByRole('button', { name: /^Create/ }));
  await expect(shot.page.getByRole('button', { name: 'Support', exact: true }).first()).toBeVisible();
  await sleep(1800);
  // Back to the organization: ten employees now.
  s.resetVisit();
  await click(shot, shot.page.getByRole('button', { name: 'Organization' }));
  await expect(shot.page.locator('.org-map')).toBeVisible();
  await sleep(2200);
  await stop();

  // 03 (16–30s): ask Marketing for a launch page; Marketing briefs Web Engineer, live on the map.
  stop = await film(shot, '03-handoff', HD);
  await sleep(500);
  await click(shot, shot.page.getByRole('button', { name: 'Marketing', exact: true }).first());
  const composer = shot.page.getByRole('textbox', { name: /Message/ }).first();
  await type(shot, composer, 'We need a launch page for 2.4 by Thursday.');
  await sleep(300);
  await shot.page.keyboard.press('Enter');
  await sleep(900);
  s.resetVisit();
  await click(shot, shot.page.getByRole('button', { name: 'Organization' }));
  await expect(shot.page.locator('.org-map')).toBeVisible();
  await expect(shot.page.locator('.org-captions li', { hasText: 'Marketing handed work to Web Engineer' })).toHaveCount(1, { timeout: 15000 });
  await glide(shot, shot.mouse.x + 40, shot.mouse.y + 120, 900);
  await expect(shot.page.locator('.org-captions li', { hasText: 'Web Engineer handed work to Designer' })).toHaveCount(1, { timeout: 15000 });
  await sleep(6000);
  await stop();

  // Gallery 2: the hand-off chain, once Web Engineer has sent the page back.
  for (const to of [E.eng.id, E.des.id])
    await expect
      .poll(() => s.store.one('SELECT returned_at FROM handoffs WHERE to_id=? ORDER BY created_at DESC LIMIT 1', to)?.returned_at, { timeout: 40000 })
      .toBeTruthy();
  await sleep(2500);
  {
    const g = await open(browser, s, { ...GALLERY, view: 'organization', still: true });
    await g.page
      .locator('section', { has: g.page.getByRole('heading', { name: 'Handoffs' }) })
      .locator('li', { hasText: 'Build the 2.4 launch page' })
      .first()
      .click();
    await expect(g.page.locator('.org-detail')).toContainText('Following one piece of work');
    await sleep(600);
    // Following work scrolls the map into view; show the whole screen from the top.
    await g.page.evaluate(() => document.querySelectorAll('*').forEach((el) => el.scrollTop && (el.scrollTop = 0)));
    await sleep(500);
    await still(g.page, '2-handoff-chain');
    await g.page.context().close();
  }

  // 04 (30–42s): approve "Deploy the website" from Waiting on you.
  // Off camera: step out and back, so the screen opens fresh at "since yesterday evening".
  await shot.page.getByRole('button', { name: 'Marketing', exact: true }).first().click();
  await sleep(600);
  s.resetVisit();
  await shot.page.getByRole('button', { name: 'Organization' }).click();
  await expect(shot.page.locator('.org-map')).toBeVisible();
  await sleep(1000);
  stop = await film(shot, '04-approve-deploy', HD);
  await sleep(800);
  await click(shot, shot.page.locator('.org-waiting', { hasText: 'Deploy the website' }));
  const card = shot.page.locator('.connection-action', { hasText: 'Deploy the website' });
  await expect(card).toBeVisible();
  await sleep(1200);
  await click(shot, card.getByRole('button', { name: 'Approve' }), 500);
  await expect(shot.page.locator('.connection-receipt', { hasText: 'Deploy the website' })).toContainText('Done', { timeout: 15000 });
  await expect(shot.page.getByText('Deployed. The faster pricing page is live.')).toBeVisible({ timeout: 15000 });
  await sleep(2200);
  await stop();

  // 07 (66–75s): the organization screen to close on.
  s.resetVisit();
  await click(shot, shot.page.getByRole('button', { name: 'Organization' }));
  await expect(shot.page.locator('.org-map')).toBeVisible();
  await glide(shot, LAPTOP.width * 0.6, LAPTOP.height * 0.62, 700);
  await sleep(1200);
  stop = await film(shot, '07-organization-end', HD);
  await sleep(10000);
  await stop();

  // Gallery 4: the employees and the three AI accounts they run on.
  {
    const g = await open(browser, s, { ...GALLERY, view: 'usage', still: true });
    await expect(g.page.getByText('OpenCode').first()).toBeVisible();
    await sleep(800);
    await still(g.page, '4-employees-three-vendors');
    await g.page.context().close();
  }
  await shot.page.context().close();
  await s.close();

  // ── 04b: the same approval at phone width, in a fresh copy ──────────────────────
  const p = await startNorthwind(staticRoot);
  shot = await open(browser, p, { ...PHONE, view: 'organization' });
  stop = await film(shot, '04b-approve-deploy-phone', PHONE_SIZE);
  await sleep(2500);
  await click(shot, shot.page.locator('.org-waiting', { hasText: 'Deploy the website' }));
  const phoneCard = shot.page.locator('.connection-action', { hasText: 'Deploy the website' });
  await expect(phoneCard).toBeVisible();
  await phoneCard.scrollIntoViewIfNeeded();
  await sleep(1500);
  await click(shot, phoneCard.getByRole('button', { name: 'Approve' }), 300);
  await expect(shot.page.getByText('Deployed. The faster pricing page is live.')).toBeVisible({ timeout: 15000 });
  await sleep(2500);
  await stop();
  // Gallery 5: the organization at phone width, one approval left.
  {
    const g = await open(browser, p, { ...PHONE, scale: 2, view: 'organization', still: true });
    await expect(g.page.locator('.org-waiting')).toHaveCount(1);
    await sleep(800);
    const phone = join(out, '.phone.png');
    await g.page.screenshot({ path: phone });
    await g.page.context().close();
    const frame = await browser.newPage({ viewport: { width: GALLERY.width, height: GALLERY.height }, deviceScaleFactor: 1 });
    await frame.setContent(`<body style="margin:0;height:760px;display:flex;align-items:center;justify-content:center;background:#ecebe6">
      <img src="data:image/png;base64,${(await import('node:fs')).readFileSync(phone).toString('base64')}"
        style="height:700px;border-radius:34px;border:10px solid #1d1d1f;box-shadow:0 18px 40px rgba(0,0,0,.18)"></body>`);
    await still(frame, '5-organization-phone');
    await frame.close();
    rmSync(phone);
  }
  await shot.page.context().close();
  await p.close();

  // ── 05: the routine, then the next morning ─────────────────────────────────────
  const r = await startNorthwind(staticRoot);
  shot = await open(browser, r, { ...LAPTOP, view: 'organization' });
  stop = await film(shot, '05a-routine', HD);
  await sleep(600);
  await click(shot, shot.page.getByRole('button', { name: 'Workspace settings' }));
  await click(shot, shot.page.getByRole('dialog').getByRole('button', { name: /^routines$/i }));
  const routine = shot.page.locator('.routine-list li', { hasText: 'Triage the inbox' });
  await expect(routine).toBeVisible();
  await point(shot, routine.locator('strong').first());
  await sleep(900);
  await click(shot, routine.locator('summary', { hasText: 'Details' }));
  await sleep(3500);
  await stop();
  await shot.page.keyboard.press('Escape');
  await shot.page.context().close();

  shot = await open(browser, r, { ...LAPTOP, view: 'organization' });
  stop = await film(shot, '05b-next-morning', HD);
  await sleep(1500);
  const away = shot.page.locator('section', { has: shot.page.getByRole('heading', { name: 'While you were away' }) });
  await point(shot, away.getByRole('heading'), 900);
  await sleep(900);
  await point(shot, away.locator('.org-row', { hasText: 'Triage the inbox' }).first(), 700);
  await sleep(1500);
  await click(shot, shot.page.getByRole('button', { name: /Catch up since/ }));
  await expect(shot.page.locator('.org-replay-summary')).toContainText('pieces of work finished', { timeout: 20000 });
  await sleep(3500);
  await stop();
  await shot.page.context().close();
  await r.close();

  await recordInvite();

  if (errors.length) throw new Error('Page errors: ' + errors.join('; '));
  writeFileSync(
    join(out, 'README.txt'),
    [
      'Northwind Labs demo footage (raw, no voice). Storyboard beats:',
      '01-organization        0–6s   organization screen, pointer still',
      '02-hire-support        6–16s  "+" on Operations, hire Support on Codex',
      '03-handoff             16–30s ask Marketing for a launch page; Marketing briefs Web Engineer, who briefs Designer, live on the map',
      '04-approve-deploy      30–42s approve "Deploy the website" (Railway) from Waiting on you',
      '04b-approve-deploy-phone       the same approval at phone width (separate copy of the workspace)',
      '05a-routine            42–49s the "Triage the inbox" routine (every day at 7:00)',
      '05b-next-morning       49–56s While you were away, then Catch up replays the night on the map',
      '06-invite-teammate     56–66s invite a teammate and copy the link; cut to the teammate opening it in their own browser',
      '07-organization-end    66–75s organization screen to close on',
      `Recorded in time zone ${zone} so the story reads as a morning check-in.`,
    ].join('\n'),
  );
  console.log(JSON.stringify({ status: 'done', out, zone }));
} catch (error) {
  // Keep what was on screen, so a failure that does not repeat can still be explained.
  const pages = browser.contexts().flatMap((c) => c.pages());
  for (const [i, page] of pages.entries())
    await page.screenshot({ path: join(out, `failed-${i + 1}.png`), timeout: 5000 }).catch(() => {});
  console.error(JSON.stringify({ status: 'failed', screens: pages.length, out, pageErrors: errors, failedRequests: failedRequests.slice(-20) }));
  throw error;
} finally {
  await browser.close();
}
process.exit(0);
