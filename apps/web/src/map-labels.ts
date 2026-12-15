// Where the "waiting 2 h" labels go on the organization map. Each label sits on its own
// dashed line, as near the middle as it can, but never on top of a person, their name,
// a team card or another label. Pure geometry, so it is tested without a browser.

export type Pt = [number, number];
export type Box = { x: number; y: number; w: number; h: number };

/** The label's size, matching `.map-pill` (11.5px text in a 20px rounded box). */
export const pillSize = (text: string) => ({ w: text.length * 6.3 + 16, h: 20 });

/**
 * The space a person takes on the map: their circle, the count badge above right, and
 * their name underneath (12.5px, centered 31px below the middle).
 */
export function personBoxes([x, y]: Pt, label: string): Box[] {
  const nameW = label.length * 7.2 + 6;
  return [
    { x: x - 18, y: y - 22, w: 44, h: 40 },
    { x: x - nameW / 2, y: y + 21, w: nameW, h: 20 },
  ];
}

const GAP = 3;
function overlap(a: Box, b: Box) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) + GAP;
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) + GAP;
  return w > 0 && h > 0 ? w * h : 0;
}

/** Points along a line to try, nearest the preferred one first. */
function tries(prefer: number) {
  const out = [prefer];
  for (let d = 0.04; d <= 0.5; d += 0.04)
    for (const t of [prefer - d, prefer + d]) if (t >= 0.1 && t <= 0.9) out.push(t);
  return out;
}

/** How far a label may sit above or below its line when the line itself has no room. */
const SHIFTS = [0, -18, 18, -30, 30, -42, 42];

/** The best spot for a label of this size by its line, and how much it would cover there. */
function bestSpot(at: (t: number) => Pt, w: number, h: number, taken: Box[], bounds: { w: number; h: number }, prefer: number) {
  let best: { p: Pt; cost: number } | null = null;
  for (const dy of SHIFTS)
    for (const t of tries(prefer)) {
      const [x, ly] = at(t);
      const y = ly + dy;
      const box = { x: x - w / 2, y: y - h / 2, w, h };
      const outside =
        Math.max(0, -box.x) + Math.max(0, box.x + w - bounds.w) + Math.max(0, -box.y) + Math.max(0, box.y + h - bounds.h);
      const cost = taken.reduce((sum, o) => sum + overlap(box, o), 0) + outside * h * 4;
      if (!best || cost < best.cost) best = { p: [x, y], cost };
      if (cost === 0) return best;
    }
  return best!;
}

/**
 * Places each label by its line (`at(t)`, t from the agent at 0 to the person at 1):
 * on the line if any point of it is clear, otherwise just above or below it. Where even
 * that is crowded, the shorter text (just the time; the dashed line says the rest) is
 * used if it fits. Returns each label's center and the text it shows. If nowhere is
 * clear, the label goes where it covers least.
 */
export function placePills(
  items: { key: string; text: string; short?: string; at: (t: number) => Pt }[],
  obstacles: Box[],
  bounds: { w: number; h: number },
  prefer = 0.5,
): Map<string, { at: Pt; text: string }> {
  const taken = [...obstacles];
  const placed = new Map<string, { at: Pt; text: string }>();
  for (const item of items) {
    let text = item.text;
    let size = pillSize(text);
    let spot = bestSpot(item.at, size.w, size.h, taken, bounds, prefer);
    if (spot.cost > 0 && item.short) {
      const small = pillSize(item.short);
      const other = bestSpot(item.at, small.w, small.h, taken, bounds, prefer);
      if (other.cost < spot.cost) [text, size, spot] = [item.short, small, other];
    }
    placed.set(item.key, { at: spot.p, text });
    taken.push({ x: spot.p[0] - size.w / 2, y: spot.p[1] - size.h / 2, w: size.w, h: size.h });
  }
  return placed;
}

/** The numbered circles along a piece of work being followed. */
export const MARKER_R = 9;
/** Where along its line a step's number would rather be, by how many came before it there. */
const SPREAD = [0.5, 0.3, 0.7, 0.2, 0.8, 0.4, 0.6];
/** How far a number may sit to the side of its line when the line itself is full. */
const ASIDE = [0, -12, 12, -20, 20, -30, 30, -42, 42];

/**
 * Places the numbers of a piece of work, each on its own line (`at`, 0 to 1), clear of each
 * other and of the names and labels in `obstacles`. Two steps between neighbors share a line
 * barely longer than two numbers, so one can only make room if the other moves too: every
 * number settles in turn, and again, until none can do better. Returns centers, in order.
 */
export function placeMarkers(
  items: { line: string; at: (t: number) => Pt }[],
  obstacles: Box[],
  bounds: { w: number; h: number },
): Pt[] {
  const onLine = new Map<string, number>();
  const size = MARKER_R * 2;
  const choices = items.map(({ line, at }) => {
    const before = onLine.get(line) || 0;
    onLine.set(line, before + 1);
    const prefer = SPREAD[before % SPREAD.length];
    const out: { p: Pt; cost: number }[] = [];
    for (let i = 2; i <= 18; i++) {
      const t = i / 20;
      const [x, y] = at(t);
      const [x0, y0] = at(t - 0.02);
      const [x1, y1] = at(t + 0.02);
      const long = Math.hypot(x1 - x0, y1 - y0) || 1;
      for (const aside of ASIDE) {
        const p: Pt = [x - ((y1 - y0) / long) * aside, y + ((x1 - x0) / long) * aside];
        const box = { x: p[0] - MARKER_R, y: p[1] - MARKER_R, w: size, h: size };
        const outside =
          Math.max(0, -box.x) + Math.max(0, box.x + size - bounds.w) + Math.max(0, -box.y) + Math.max(0, box.y + size - bounds.h);
        const covered = obstacles.reduce((sum, o) => sum + overlap(box, o), 0);
        // Being readable comes first, then being on the line, then being near its middle.
        out.push({ p, cost: covered * 10 + outside * 500 + Math.abs(aside) * 2 + Math.abs(t - prefer) * 20 });
      }
    }
    return out.sort((a, b) => a.cost - b.cost);
  });
  const chosen = choices.map((c) => c[0].p);
  for (let round = 0; round < 12; round++) {
    let moved = false;
    choices.forEach((list, i) => {
      let best = chosen[i];
      let least = Infinity;
      for (const c of list) {
        if (c.cost >= least) break;
        let cost = c.cost;
        for (let j = 0; j < chosen.length && cost < least; j++) {
          if (j === i) continue;
          const short = size + GAP - Math.hypot(c.p[0] - chosen[j][0], c.p[1] - chosen[j][1]);
          if (short > 0) cost += 200 + short * 100;
        }
        if (cost < least) [best, least] = [c.p, cost];
      }
      if (best !== chosen[i]) {
        chosen[i] = best;
        moved = true;
      }
    });
    if (!moved) break;
  }
  return chosen;
}
