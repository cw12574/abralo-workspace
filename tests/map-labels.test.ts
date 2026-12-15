import { expect, it } from 'vitest';
import { MARKER_R, personBoxes, pillSize, placeMarkers, placePills, type Box, type Pt } from '../apps/web/src/map-labels.js';

const line = (A: Pt, B: Pt) => (t: number): Pt => [A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t];
const boxOf = (at: Pt, text: string): Box => {
  const { w, h } = pillSize(text);
  return { x: at[0] - w / 2, y: at[1] - h / 2, w, h };
};
const hits = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

it('puts a label in the middle of its line when nothing is in the way', () => {
  const spots = placePills([{ key: 'a', text: 'waiting 1 h', at: line([0, 100], [400, 100]) }], [], { w: 400, h: 200 });
  expect(spots.get('a')).toEqual({ at: [200, 100], text: 'waiting 1 h' });
});

it('moves a label off a person’s name, and off other labels', () => {
  const person: Pt = [300, 150];
  const obstacles = personBoxes(person, 'Chris · you');
  // Two agents on the left, both waiting for the same person, with lines close together.
  const items = [
    { key: 'a', text: 'waiting 1 h', at: line([180, 130], person) },
    { key: 'b', text: 'waiting 10 h', at: line([180, 175], person) },
  ];
  const spots = placePills(items, obstacles, { w: 600, h: 300 }, 0.85);
  const a = boxOf(spots.get('a')!.at, spots.get('a')!.text);
  const b = boxOf(spots.get('b')!.at, spots.get('b')!.text);
  for (const o of obstacles) {
    expect(hits(a, o)).toBe(false);
    expect(hits(b, o)).toBe(false);
  }
  expect(hits(a, b)).toBe(false);
});

it('falls back to the shorter text only when the full one cannot fit', () => {
  // A 70px gap between a card and a person: "waiting 9 min" (98px) cannot fit, "9 min" can.
  const card: Box = { x: 0, y: 0, w: 200, h: 300 };
  const person: Pt = [300, 150];
  const obstacles = [card, ...personBoxes(person, 'Sam · you'), { x: 200, y: 0, w: 200, h: 120 }, { x: 200, y: 185, w: 200, h: 115 }];
  const spots = placePills(
    [{ key: 'a', text: 'waiting 9 min', short: '9 min', at: line([190, 150], person) }],
    obstacles,
    { w: 400, h: 300 },
  );
  expect(spots.get('a')!.text).toBe('9 min');
  const roomy = placePills([{ key: 'a', text: 'waiting 9 min', short: '9 min', at: line([190, 150], [600, 150]) }], [card], {
    w: 800,
    h: 300,
  });
  expect(roomy.get('a')!.text).toBe('waiting 9 min');
});

const apart = (spots: Pt[]) =>
  Math.min(...spots.flatMap((a, i) => spots.slice(i + 1).map((b) => Math.hypot(a[0] - b[0], a[1] - b[1]))));
/** The line between two agents one row apart in the same team, as the map draws it. */
const neighbors = (t: number): Pt => [100 + 3 * t * (1 - t) * 64, 100 + (3 * t * t - 2 * t * t * t) * 28];

it('keeps the numbers of a hand-off and its return between neighbors apart', () => {
  // Their usual places are 10px from each other; the circles are 18px wide.
  const spots = placeMarkers([{ line: 'a', at: neighbors }, { line: 'a', at: neighbors }], [], { w: 600, h: 300 });
  expect(apart(spots)).toBeGreaterThan(MARKER_R * 2);
});

it('finds room for many steps between the same two, off every name', () => {
  const names: Box[] = [
    { x: 0, y: 88, w: 112, h: 24 },
    { x: 0, y: 116, w: 112, h: 24 },
  ];
  const spots = placeMarkers(Array.from({ length: 6 }, () => ({ line: 'a', at: neighbors })), names, { w: 600, h: 300 });
  expect(apart(spots)).toBeGreaterThan(MARKER_R * 2);
  for (const [x, y] of spots)
    for (const n of names) expect(hits({ x: x - MARKER_R, y: y - MARKER_R, w: MARKER_R * 2, h: MARKER_R * 2 }, n)).toBe(false);
});

it('leaves a step alone on its line in the middle', () => {
  expect(placeMarkers([{ line: 'a', at: line([0, 100], [400, 100]) }], [], { w: 400, h: 200 })).toEqual([[200, 100]]);
});
