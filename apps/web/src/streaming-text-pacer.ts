/** About 30 display updates a second; each word's fade hides the steps between them. */
export const REVEAL_INTERVAL = 33;
/** How far the display trails the text that has arrived, at most about this long. */
export const LAG = 350;
/** Never slower than this (characters a millisecond), so the last letters never crawl. */
export const MIN_RATE = 0.08;
export const MAX_BUFFERED_CHARS = 4096;

/** Plays text as a steady flow rather than in the lumps it arrives in.
 * The display eases toward the text that has arrived, clearing what is waiting
 * over about 350 ms. A model's pauses only slow the flow; a new burst quickens it,
 * without a jump. When the reply ends the rest is finished in about 150 ms. */
export class StreamingTextPacer {
  private shown: number;
  private received: number;
  private at?: number;
  private lag = LAG;
  private minRate = MIN_RATE;
  constructor(length = 0) {
    this.shown = this.received = length;
  }
  reset(length: number) {
    this.shown = this.received = length;
    this.at = undefined;
    this.finish(false);
  }
  receive(length: number, at: number) {
    // Large snapshots/pastes should not incur several expensive Markdown passes.
    if (length - this.shown > MAX_BUFFERED_CHARS) this.reset(length);
    if (length < this.received) this.reset(length);
    if (length === this.received) return;
    // Time spent idle is not time to catch up on.
    if (this.received <= this.shown) this.at = at;
    this.received = length;
  }
  /** Once the reply is complete, finish what is left promptly rather than at reading pace. */
  finish(complete = true) {
    this.lag = complete ? 150 : LAG;
    this.minRate = complete ? 0.3 : MIN_RATE;
  }
  get done() {
    return this.shown >= this.received;
  }
  position(at: number) {
    const elapsed = Math.max(0, at - (this.at ?? at));
    this.at = at;
    const backlog = this.received - this.shown;
    if (backlog > 0) {
      // Exact easing over the elapsed time, so the frame rate never changes the pace.
      const eased = backlog * (1 - Math.exp(-elapsed / this.lag));
      this.shown = Math.min(this.received, this.shown + Math.max(eased, this.minRate * elapsed));
    }
    return Math.floor(this.shown);
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** Never split a grapheme (emoji, accents). Words may appear letter by letter:
 * each fades in from nothing, so a word assembles smoothly rather than waiting
 * whole, which would stall the flow on long words, URLs and CJK. */
export function revealEnd(text: string, start: number, position: number) {
  if (position >= text.length) return text.length;
  const end = Math.max(start, position);
  if (end === start) return start;
  let safe = start;
  for (const segment of graphemes.segment(text.slice(start, Math.min(text.length, end + 16)))) {
    const next = start + segment.index + segment.segment.length;
    if (next > end) break;
    safe = next;
  }
  return safe;
}
