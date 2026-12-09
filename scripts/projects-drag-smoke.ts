import { chromium, type Page } from 'playwright';

// Drag agents between projects in the sidebar. Usage:
// tsx scripts/projects-drag-smoke.ts <workspace sign-in link> <screenshot folder>
const [link, shots] = process.argv.slice(2);
const url = link.replace('127.0.0.1', 'localhost');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
await page.goto(url);
await page.getByRole('button', { name: 'Running Engineer', exact: false }).first().waitFor();

const row = (page: Page, name: string) => page.locator('.reorderable-employee', { hasText: name }).first();
const group = (name: string) => page.locator(`section[data-project-name="${name}"]`);

async function drag(page: Page, from: string, to: { x: number; y: number }, shot?: string) {
  const box = (await row(page, from).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  const steps = 12;
  for (let i = 1; i <= steps; i++)
    await page.mouse.move(
      box.x + box.width / 2 + ((to.x - box.x - box.width / 2) * i) / steps,
      box.y + box.height / 2 + ((to.y - box.y - box.height / 2) * i) / steps,
    );
  if (shot) await page.screenshot({ path: `${shots}/${shot}`, clip: { x: 0, y: 0, width: 320, height: 820 } });
  await page.mouse.up();
}
const centre = async (selector: ReturnType<typeof group>) => {
  const b = (await selector.locator('.project-row, .nav-title').first().boundingBox())!;
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
};
const membersOf = (name: string) => group(name).locator('.reorderable-employee').allInnerTexts();
const assert = (ok: unknown, message: string) => {
  if (!ok) throw new Error(message);
  console.log('ok -', message);
};

await page.screenshot({ path: `${shots}/drag-0-before.png`, clip: { x: 0, y: 0, width: 320, height: 820 } });

// 1. A loose agent onto a project's name.
await drag(page, 'Running Engineer', await centre(group('Notebook')), 'drag-1-holding.png');
await page.waitForTimeout(600);
assert((await membersOf('Notebook')).some((t) => t.includes('Running Engineer')), 'Running Engineer joined Notebook');
assert(!(await membersOf('Other employees')).some((t) => t.includes('Running Engineer')), 'and left Other employees');

// 2. A project agent back out, onto the Employees heading.
await drag(page, 'Notebook 2', await centre(group('Other employees')));
await page.waitForTimeout(600);
assert((await membersOf('Other employees')).some((t) => t.includes('Notebook 2')), 'Notebook 2 moved out to Other employees');

// 3. Between projects, dropping on another team's rows.
const target = (await row(page, 'Engineer').boundingBox())!;
await drag(page, 'Running Engineer', { x: target.x + target.width / 2, y: target.y + target.height / 2 });
await page.waitForTimeout(600);
assert((await membersOf('Abralo')).some((t) => t.includes('Running Engineer')), 'Running Engineer moved from Notebook to Abralo');

// 4. Reordering inside a project still reorders.
const before = await membersOf('Abralo');
const last = (await group('Abralo').locator('.reorderable-employee').last().boundingBox())!;
await drag(page, before[0].split('\n')[0], { x: last.x + last.width / 2, y: last.y + last.height - 2 });
await page.waitForTimeout(400);
const after = await membersOf('Abralo');
assert(after.length === before.length && after[after.length - 1] === before[0], 'reordering within Abralo still works');

// 5. Survives a reload: the workspace saved it.
await page.reload();
await page.getByRole('button', { name: 'Video Maker', exact: false }).first().waitFor();
assert((await membersOf('Abralo')).some((t) => t.includes('Running Engineer')), 'moves are saved after reload');
assert((await membersOf('Other employees')).some((t) => t.includes('Notebook 2')), 'Notebook 2 still outside projects after reload');
await page.screenshot({ path: `${shots}/drag-2-after.png`, clip: { x: 0, y: 0, width: 320, height: 820 } });

// 6. Escape cancels a move.
const yt = (await row(page, 'Video Maker').boundingBox())!;
const pip = await centre(group('Notebook'));
await page.mouse.move(yt.x + yt.width / 2, yt.y + yt.height / 2);
await page.mouse.down();
for (let i = 1; i <= 10; i++) await page.mouse.move(yt.x + yt.width / 2, yt.y + yt.height / 2 + ((pip.y - yt.y) * i) / 10);
await page.keyboard.press('Escape');
await page.mouse.up();
await page.waitForTimeout(400);
assert(!(await membersOf('Notebook')).some((t) => t.includes('Video Maker')), 'Escape cancels a move');
assert((await page.locator('.is-drop-target').count()) === 0, 'no drop highlight left behind');

await browser.close();
