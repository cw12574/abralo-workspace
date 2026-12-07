export type LimitWindow = 'session' | 'weekly' | 'rate' | 'usage';

export class ProviderLimitError extends Error {
  constructor(
    message: string,
    readonly provider: string,
    readonly window: LimitWindow,
    readonly retryAt: string,
    readonly explicitReset = false,
  ) {
    super(message);
    this.name = 'ProviderLimitError';
  }
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

/** Wall-clock fields for an instant in a time zone (local time when none is given). */
function zoned(ms: number, timeZone?: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
      weekday: 'short',
    })
      .formatToParts(ms)
      .map((part) => [part.type, part.value]),
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month) - 1,
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: DAYS.indexOf(String(parts.weekday).slice(0, 3).toLowerCase()),
  };
}

/** The instant a wall-clock time occurs in a time zone. */
function fromZoned(year: number, month: number, day: number, hour: number, minute: number, timeZone?: string) {
  const wall = Date.UTC(year, month, day, hour, minute);
  let guess = wall;
  for (let i = 0; i < 2; i++) {
    const z = zoned(guess, timeZone);
    guess += wall - Date.UTC(z.year, z.month, z.day, z.hour, z.minute, z.second);
  }
  return guess;
}

/**
 * Claude Code reports resets as wall-clock times, e.g. "resets 6pm (Europe/London)",
 * "resets Fri 4am (Europe/London)" or "resets Nov 28, 4am".
 */
function wallClockReset(text: string, at: number) {
  const m = text.match(
    /\bresets?\s+(?:at\s+|on\s+)?(?:(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+)?(?:(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+|UTC)\))?/i,
  );
  if (!m) return undefined;
  let timeZone: string | undefined = m[7];
  try {
    if (timeZone) new Intl.DateTimeFormat('en-US', { timeZone });
  } catch {
    timeZone = undefined;
  }
  const hour = (Number(m[4]) % 12) + (m[6].toLowerCase() === 'pm' ? 12 : 0);
  const minute = Number(m[5] || 0);
  const today = zoned(at, timeZone);
  if (m[2]) {
    const month = MONTHS.indexOf(m[2].toLowerCase());
    let value = fromZoned(today.year, month, Number(m[3]), hour, minute, timeZone);
    if (value <= at) value = fromZoned(today.year + 1, month, Number(m[3]), hour, minute, timeZone);
    return value;
  }
  let days = 0;
  if (m[1]) days = (DAYS.indexOf(m[1].toLowerCase()) - today.weekday + 7) % 7;
  let value = fromZoned(today.year, today.month, today.day + days, hour, minute, timeZone);
  if (value <= at) value = fromZoned(today.year, today.month, today.day + days + (m[1] ? 7 : 1), hour, minute, timeZone);
  return value;
}

type Window = { usedPercent?: number; resetsAt?: number; windowDurationMins?: number } | undefined;
/**
 * When the account itself reports a used-up window, its reset is the truth: the same
 * time the usage page shows. Returns the latest reset among relevant used-up windows,
 * or undefined when none is used up.
 */
export function exhaustedReset(limits: any, window: LimitWindow, at = Date.now()) {
  const buckets = limits?.rateLimitsByLimitId || (limits?.rateLimits ? { default: limits.rateLimits } : {});
  let latest: number | undefined;
  for (const bucket of Object.values(buckets) as any[])
    for (const w of [bucket?.primary, bucket?.secondary] as Window[]) {
      if (!w || typeof w.usedPercent !== 'number' || typeof w.resetsAt !== 'number') continue;
      const reset = w.resetsAt * 1000;
      if (w.usedPercent < 100 || reset <= at) continue;
      const long = (w.windowDurationMins || 0) > 24 * 60;
      if (window === 'session' && w.windowDurationMins && long) continue;
      if (window === 'weekly' && w.windowDurationMins && !long) continue;
      latest = Math.max(latest || 0, reset);
    }
  return latest;
}

function resetTime(text: string, at = Date.now()) {
  const retryAfter = text.match(/retry[-_ ]after["'\s:=]+([\d.]+)/i);
  if (retryAfter) {
    const seconds = Number(retryAfter[1]);
    if (seconds > 0 && seconds < 7 * 24 * 3600) return at + seconds * 1000;
  }
  const iso = text.match(/\b20\d{2}-\d\d-\d\d[T ]\d\d:\d\d(?::\d\d)?(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/);
  if (iso) {
    const value = Date.parse(iso[0]);
    if (Number.isFinite(value) && value > at) return value;
  }
  const duration = text.match(/\b(?:retry[- ]after|try again in|reset(?:s)? in)\s+(?:(\d+(?:\.\d+)?)\s*h(?:ours?)?\s*)?(?:(\d+(?:\.\d+)?)\s*m(?:in(?:utes?)?)?\s*)?(?:(\d+(?:\.\d+)?)\s*s(?:ec(?:onds?)?)?)?/i);
  if (duration && (duration[1] || duration[2] || duration[3])) {
    const ms = Number(duration[1] || 0) * 3600000 + Number(duration[2] || 0) * 60000 + Number(duration[3] || 0) * 1000;
    if (ms > 0) return at + ms;
  }
  const wall = wallClockReset(text, at);
  if (wall) return wall;
  const clock = text.match(/\b(?:try again|resets? at|available at)\s+(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (clock) {
    let hour = Number(clock[1]) % 12;
    if (clock[3].toLowerCase() === 'pm') hour += 12;
    const target = new Date(at);
    target.setHours(hour, Number(clock[2] || 0), 0, 0);
    if (target.getTime() <= at) target.setDate(target.getDate() + 1);
    return target.getTime();
  }
  return undefined;
}

export function providerLimitFromError(
  error: unknown,
  harness: 'codex' | 'claude' | 'opencode',
  provider?: string,
  at = Date.now(),
) {
  const value: any = error;
  const message =
    error instanceof Error
      ? error.message
      : String(value?.message || value?.error?.message || error || '');
  const metadata = value?.data || value?.error || value?.cause || {};
  let details = '';
  try {
    details = JSON.stringify(metadata);
  } catch {
    details = String(metadata);
  }
  const evidence = `${message}\n${details}\nstatus ${value?.status || value?.statusCode || value?.response?.status || ''}`;
  const resetAt = resetTime(evidence, at);
  if (/\b(?:spend|billing|payment|credit balance|monthly budget|insufficient credits)\b/i.test(evidence) && !resetAt)
    return undefined;
  if (!/\b(?:usage|session|weekly|rate|5[- ]hour|five[- ]hour|7[- ]day)\s+(?:usage\s+)?limit\b|\btoo many requests\b|\b429\b/i.test(evidence))
    return undefined;

  const window: LimitWindow = /\bweekly\b|\b7[- ]day\b/i.test(evidence)
    ? 'weekly'
    : /\b(?:session|5[- ]hour|five[- ]hour)\b/i.test(evidence)
      ? 'session'
      : /\brate limit\b|\btoo many requests\b|\b429\b/i.test(evidence)
        ? 'rate'
        : 'usage';
  const retryAt = new Date(resetAt || Date.now() + (window === 'rate' ? 60000 : 15 * 60000)).toISOString();
  const providerName = provider || ({ codex: 'Codex', claude: 'Claude Code', opencode: 'Selected provider' } as const)[harness];
  return new ProviderLimitError(message, providerName, window, retryAt, !!resetAt);
}
