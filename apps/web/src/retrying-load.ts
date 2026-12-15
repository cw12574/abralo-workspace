// Loads something a screen can't do without, and keeps trying when a request fails, so one
// dropped request never leaves the screen empty.

const FIRST_RETRY_MS = 500;
const LONGEST_RETRY_MS = 15000;
/** A brief drop mends itself before anyone needs to hear about it; the third failure is told. */
export const TELL_AFTER_FAILURES = 3;

/** How long to wait after the nth failure in a row, or null when trying again can't help. */
export function retryDelay(error: { status?: number }, failures: number): number | null {
  const status = error.status;
  // No status means Abralo could not be reached. A refusal (signed out, not allowed) stays one.
  if (status !== undefined && status < 500 && status !== 408 && status !== 429) return null;
  return Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LONGEST_RETRY_MS);
}

export function retryingLoad<T>(options: {
  request: () => Promise<T>;
  loaded: (value: T) => void;
  /** Told once per outage, when it is worth saying. */
  failed: (message: string) => void;
  /** Loaded again after `failed`, with the message that no longer applies. */
  recovered: (message: string) => void;
}) {
  let stopped = false;
  let latest = 0;
  let shown = 0;
  let failures = 0;
  let told: string | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;

  async function load() {
    clearTimeout(retry);
    const request = ++latest;
    let value: T;
    try {
      value = await options.request();
    } catch (error: any) {
      // A newer request already speaks for the screen.
      if (stopped || request !== latest) return;
      const delay = retryDelay(error, ++failures);
      if (told === null && (delay === null || failures >= TELL_AFTER_FAILURES)) {
        told = error.message as string;
        options.failed(told);
      }
      if (delay !== null) retry = setTimeout(load, delay);
      return;
    }
    // Answers can arrive out of order; only ever move forward. A slow one still counts, or a
    // busy workspace that keeps asking again would never show anything.
    if (stopped || request < shown) return;
    shown = request;
    clearTimeout(retry);
    failures = 0;
    if (told !== null) {
      const message = told;
      told = null;
      options.recovered(message);
    }
    options.loaded(value);
  }

  return {
    load,
    stop() {
      stopped = true;
      clearTimeout(retry);
    },
  };
}
