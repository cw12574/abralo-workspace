import { expect, it } from 'vitest';
import {
  StreamingTextPacer,
  REVEAL_INTERVAL,
  revealEnd,
} from '../apps/web/src/streaming-text-pacer';

/** A model writing in bursts: 40 characters at once, then nothing for 300 ms. */
function play(pacer: StreamingTextPacer, until: number, burst = 40, every = 300) {
  let received = 0;
  const frames: { at: number; shown: number; received: number }[] = [];
  for (let at = 0; at <= until; at += REVEAL_INTERVAL) {
    while (received < Math.floor(at / every + 1) * burst && Math.floor(received / burst) * every <= at) {
      received += burst;
      pacer.receive(received, Math.floor(received / burst - 1) * every);
    }
    frames.push({ at, shown: pacer.position(at), received });
  }
  return frames;
}

it('turns bursts and pauses into one steady flow that never stops mid-reply', () => {
  const frames = play(new StreamingTextPacer(), 6000).filter((f) => f.at >= 1200 && f.at <= 5700);
  const steps = frames.slice(1).map((f, i) => f.shown - frames[i].shown);
  // Never a frozen frame while the model is still writing…
  expect(Math.min(...steps)).toBeGreaterThan(0);
  // …and no frame jumps far ahead of the average: the 40-character lumps are gone.
  const mean = steps.reduce((a, b) => a + b) / steps.length;
  expect(Math.max(...steps)).toBeLessThan(mean * 2.5);
  expect(Math.max(...steps)).toBeLessThan(40 / 2);
});

it('keeps close behind the text that has arrived', () => {
  for (const frame of play(new StreamingTextPacer(), 6000)) {
    expect(frame.shown).toBeLessThanOrEqual(frame.received);
    // Once the pace is known, never more than half a second of text behind
    // (this model writes 40 characters every 300 ms).
    if (frame.at > 1000) expect(frame.received - frame.shown).toBeLessThanOrEqual((40 / 300) * 500);
  }
});

it('finishes the last words promptly when the reply completes, without a jump', () => {
  const pacer = new StreamingTextPacer();
  pacer.receive(300, 0);
  pacer.position(0);
  pacer.finish();
  let last = 0;
  for (let at = REVEAL_INTERVAL; at <= 600; at += REVEAL_INTERVAL) {
    const shown = pacer.position(at);
    expect(shown - last).toBeLessThan(80);
    last = shown;
  }
  expect(last).toBe(300);
  expect(pacer.done).toBe(true);
});

it('resets for replacements and does not replay earlier text after a long pause', () => {
  const pacer = new StreamingTextPacer(20);
  pacer.receive(100, 0);
  pacer.reset(12);
  expect(pacer.position(100)).toBe(12);
  pacer.receive(42, 10000);
  // The pause is not counted as time to catch up on.
  expect(pacer.position(10000)).toBe(12);
  expect(pacer.position(10033)).toBeGreaterThan(12);
  expect(pacer.position(10033)).toBeLessThan(42);
  expect(pacer.position(11500)).toBe(42);
});

it('reveals letter by letter without stalling long URLs or splitting graphemes', () => {
  expect(revealEnd('A calm conversation continues.', 0, 11)).toBe(11);
  const text = '静かな会話👩🏽‍💻e\u0301https://example.com/longpath';
  const boundaries = new Set([
    0,
    ...Array.from(
      new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text),
      (s) => s.index + s.segment.length,
    ),
  ]);
  let shown = 0;
  for (let position = 1; position <= text.length; position++) {
    const end = revealEnd(text, shown, position);
    expect(boundaries.has(end)).toBe(true);
    expect(end).toBeGreaterThanOrEqual(shown);
    shown = end;
  }
  expect(shown).toBe(text.length);
});

it('skips animation for very large bursts to avoid repeated expensive Markdown passes', () => {
  const pacer = new StreamingTextPacer();
  pacer.receive(100000, 0);
  expect(pacer.position(0)).toBe(100000);
  expect(pacer.position(1000)).toBe(100000);
});
