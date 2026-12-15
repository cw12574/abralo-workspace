import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { retryDelay, retryingLoad } from '../apps/web/src/retrying-load.js';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

const unreachable = () => Object.assign(new Error('Cannot reach Abralo.'), { code: 'service_unreachable' });

/** Fails the first `failures` requests, then answers. */
function screen(failures: number, error: () => Error = unreachable) {
  let left = failures;
  const request = vi.fn(async () => {
    if (left-- > 0) throw error();
    return 'overview';
  });
  const loaded = vi.fn();
  const failed = vi.fn();
  const recovered = vi.fn();
  return { request, loaded, failed, recovered, ...retryingLoad({ request, loaded, failed, recovered }) };
}

it('fills the screen by itself, without a message, after one failed request', async () => {
  const s = screen(1);
  await s.load();
  expect(s.loaded).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(500);
  expect(s.loaded).toHaveBeenCalledWith('overview');
  expect(s.failed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60000);
  expect(s.request).toHaveBeenCalledTimes(2);
});

it('says so once when Abralo stays unreachable, keeps trying, and takes the message down', async () => {
  const s = screen(6);
  await s.load();
  await vi.advanceTimersByTimeAsync(1500);
  expect(s.failed).toHaveBeenCalledTimes(1);
  expect(s.recovered).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(60000);
  expect(s.failed).toHaveBeenCalledTimes(1);
  expect(s.recovered).toHaveBeenCalledWith('Cannot reach Abralo.');
  expect(s.loaded).toHaveBeenCalledTimes(1);
});

it('waits longer each time, up to fifteen seconds', () => {
  expect([1, 2, 3, 4, 5, 6, 20].map((n) => retryDelay({}, n))).toEqual([500, 1000, 2000, 4000, 8000, 15000, 15000]);
});

it('does not repeat a request that was refused', async () => {
  const s = screen(9, () => Object.assign(new Error('Sign in first.'), { status: 401 }));
  await s.load();
  expect(s.failed).toHaveBeenCalledWith('Sign in first.');
  await vi.advanceTimersByTimeAsync(60000);
  expect(s.request).toHaveBeenCalledTimes(1);
  expect(retryDelay({ status: 503 }, 1)).toBe(500);
});

it('shows a slow answer even when a newer request is on its way, and never goes back', async () => {
  const answers: ((value: string) => void)[] = [];
  const loaded = vi.fn();
  const s = retryingLoad({
    request: () => new Promise<string>((resolve) => answers.push(resolve)),
    loaded,
    failed: vi.fn(),
    recovered: vi.fn(),
  });
  const all = [s.load(), s.load(), s.load()];
  answers[0]('first');
  await all[0];
  answers[2]('third');
  await all[2];
  answers[1]('second');
  await all[1];
  expect(loaded.mock.calls).toEqual([['first'], ['third']]);
});

it('stops when the screen is left', async () => {
  const s = screen(9);
  await s.load();
  s.stop();
  await vi.advanceTimersByTimeAsync(60000);
  expect(s.request).toHaveBeenCalledTimes(1);
  expect(s.failed).not.toHaveBeenCalled();
});

it('lets a newer request speak for the screen when an older one fails late', async () => {
  let failOld = (_: Error) => {};
  const loaded = vi.fn();
  const failed = vi.fn();
  const request = vi
    .fn<() => Promise<string>>()
    .mockImplementationOnce(() => new Promise((_, reject) => (failOld = reject)))
    .mockResolvedValue('newer');
  const s = retryingLoad({ request, loaded, failed, recovered: vi.fn() });
  const old = s.load();
  await s.load();
  failOld(unreachable());
  await old;
  await vi.advanceTimersByTimeAsync(60000);
  expect(loaded.mock.calls).toEqual([['newer']]);
  expect(request).toHaveBeenCalledTimes(2);
});
