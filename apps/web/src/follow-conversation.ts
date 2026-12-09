import { useEffect, useRef, useState, type RefObject } from 'react';

/** How far above the latest message you have to be before "Jump to latest" appears. */
export const AWAY_DISTANCE = 120;

export function useFollowConversation(
  scroll: RefObject<HTMLDivElement | null>,
  following: RefObject<boolean>,
  conversation: string,
) {
  const expected = useRef<number | null>(null);
  const resume = useRef<() => void>(() => {});
  const [atLatest, setAtLatest] = useState(following.current);
  // Far enough from the bottom to offer a way back. A few pixels short of the
  // end (a bounce, a row being measured) doesn't count.
  const [away, setAway] = useState(false);
  const measureAway = (element: HTMLElement) =>
    setAway(
      !following.current &&
        element.scrollHeight - element.scrollTop - element.clientHeight > AWAY_DISTANCE,
    );
  useEffect(() => {
    const element = scroll.current;
    if (!element) return;
    let frame = 0;
    let initial = true;
    let lastTime = 0;
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const step = (time: number) => {
      frame = 0;
      if (!following.current) return;
      const target = Math.max(0, element.scrollHeight - element.clientHeight);
      const distance = target - element.scrollTop;
      const fraction = 1 - Math.exp(-Math.min(64, time - lastTime || 16) / 55);
      lastTime = time;
      element.scrollTop =
        initial ||
        motion.matches ||
        Math.abs(distance) <= 1 ||
        Math.abs(distance) > element.clientHeight
          ? target
          : element.scrollTop + distance * fraction;
      expected.current = element.scrollTop;
      setAtLatest(true);
      setAway(false);
      initial = false;
      if (Math.abs(target - element.scrollTop) >= 1) frame = requestAnimationFrame(step);
    };
    const schedule = () => {
      if (!following.current) {
        setAtLatest(element.scrollHeight - element.scrollTop - element.clientHeight <= 2);
        measureAway(element);
      }
      if (following.current && !frame) {
        lastTime = 0;
        frame = requestAnimationFrame(step);
      }
    };
    resume.current = schedule;
    const observer = new ResizeObserver(schedule);
    observer.observe(element);
    for (const child of element.children) observer.observe(child);
    const changed = new MutationObserver((records) => {
      for (const record of records) {
        for (const child of record.removedNodes)
          if (child instanceof Element) observer.unobserve(child);
        for (const child of record.addedNodes)
          if (child instanceof Element) observer.observe(child);
      }
      schedule();
    });
    // Only direct children: text streaming is measured through the virtual list.
    changed.observe(element, { childList: true });
    const stop = () => {
      following.current = false;
      setAtLatest(false);
      measureAway(element);
      expected.current = null;
      cancelAnimationFrame(frame);
      frame = 0;
    };
    const wheel = (event: WheelEvent) => {
      if (event.deltaY < 0) stop();
    };
    const key = (event: KeyboardEvent) => {
      if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) stop();
    };
    // A touch only pauses following once the finger drags the conversation
    // back towards older messages. Any touch used to count, so resting a thumb
    // on the screen, a tap, or pulling up at the very bottom showed
    // "Jump to latest" while you were already there.
    let touchY: number | null = null;
    const touchStart = (event: TouchEvent) => {
      touchY = event.touches[0]?.clientY ?? null;
    };
    const touchMove = (event: TouchEvent) => {
      const y = event.touches[0]?.clientY;
      if (touchY === null || y === undefined) return;
      if (y - touchY > 6) {
        stop();
        touchY = null;
      }
    };
    const scrollbar = (event: PointerEvent) => {
      const bounds = element.getBoundingClientRect();
      if (
        event.target === element &&
        event.clientX >= bounds.right - Math.max(12, element.offsetWidth - element.clientWidth)
      )
        stop();
    };
    element.addEventListener('wheel', wheel, { passive: true });
    element.addEventListener('touchstart', touchStart, { passive: true });
    element.addEventListener('touchmove', touchMove, { passive: true });
    element.addEventListener('keydown', key);
    element.addEventListener('pointerdown', scrollbar);
    schedule();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      changed.disconnect();
      element.removeEventListener('wheel', wheel);
      element.removeEventListener('touchstart', touchStart);
      element.removeEventListener('touchmove', touchMove);
      element.removeEventListener('keydown', key);
      element.removeEventListener('pointerdown', scrollbar);
      expected.current = null;
    };
  }, [conversation, scroll, following]);
  const handleScroll = () => {
    const element = scroll.current!;
    if (expected.current !== null && Math.abs(element.scrollTop - expected.current) < 1) return;
    expected.current = null;
    // Layout changes and virtual-row measurements also dispatch scroll events.
    // Only an upward user gesture pauses following; reaching the bottom resumes it.
    const fromEnd = element.scrollHeight - element.scrollTop - element.clientHeight;
    if (fromEnd <= 2) following.current = true;
    // Still following but no longer at the end, with no gesture to say you
    // left: leftover momentum from a flick, or a layout change. Go back down,
    // rather than leaving you partway up with no button to return.
    else if (following.current) resume.current();
    setAtLatest(following.current);
    measureAway(element);
  };
  const jumpToLatest = () => {
    following.current = true;
    const element = scroll.current;
    if (element) {
      // On phones a flick keeps scrolling after the finger lifts, and that
      // momentum would carry on from wherever we set scrollTop, landing short
      // of the end. Pausing overflow for a frame cancels it.
      element.style.overflowY = 'hidden';
      element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
      expected.current = element.scrollTop;
      setTimeout(() => {
        element.style.overflowY = '';
      }, 60);
    }
    setAtLatest(true);
    setAway(false);
  };
  return { handleScroll, atLatest, away, jumpToLatest };
}
