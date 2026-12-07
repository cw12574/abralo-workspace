// A virtual list positions messages it hasn't drawn yet by an estimated height.
// When a drawn message turns out much taller than the guess, the list's total
// height changes and the scrollbar thumb jumps and changes size. So estimate
// from the text and the width it wraps in. Measured from the rendered app:
// a one-line message is about 83px, and each wrapped line adds 22.4px at
// roughly 6.7px per character of 14px body text.
const CHROME = 60;
const LINE = 22.4;
const CHAR = 6.7;
const PARAGRAPH_GAP = 12;
const CODE_LINE = 20;
const CODE_BLOCK = 28;
const LIST_INDENT = 28;
const STEPS_ROW = 44;
const ATTACHMENT = 56;

export function estimateMessageHeight(
  message: { text?: string; activity?: unknown[]; attachments?: unknown[] },
  textWidth: number,
): number {
  const width = Math.max(120, textWidth || 600);
  const perLine = Math.max(10, Math.floor(width / CHAR));
  let height = CHROME;
  let lines = 0;
  let code = false;
  let previousBlank = false;
  for (const raw of String(message.text || '').split('\n')) {
    const line = raw.trimEnd();
    if (/^\s*```/.test(line)) {
      code = !code;
      if (code) height += CODE_BLOCK;
      continue;
    }
    if (code) {
      height += CODE_LINE;
      continue;
    }
    if (!line.trim()) {
      if (!previousBlank && lines) height += PARAGRAPH_GAP;
      previousBlank = true;
      continue;
    }
    previousBlank = false;
    const item = /^\s*([-*+]|\d+[.)])\s+/.test(line);
    const words = line.replace(/^\s*([-*+]|\d+[.)]|#{1,6}|>)\s+/, '').replace(/[*_`]/g, '');
    const room = item ? Math.max(10, Math.floor((width - LIST_INDENT) / CHAR)) : perLine;
    lines += Math.max(1, Math.ceil(words.length / room));
    // List items and headings carry a little extra spacing.
    if (item) height += 2;
    if (/^\s*#{1,6}\s/.test(line)) height += PARAGRAPH_GAP;
  }
  height += Math.max(1, lines) * LINE;
  if (message.activity?.length) height += STEPS_ROW;
  if (message.attachments?.length) height += message.attachments.length * ATTACHMENT;
  return Math.round(height);
}
