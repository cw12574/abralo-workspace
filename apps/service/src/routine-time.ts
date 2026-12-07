import { z } from 'zod';

export const routineRule = z.union([
  z.object({ everyMinutes: z.number().int().min(5).max(43200) }).strict(),
  z
    .object({
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      days: z.array(z.number().int().min(0).max(6)).min(1).max(7).describe('0 is Sunday'),
    })
    .strict(),
]);
export type RoutineRule = z.infer<typeof routineRule>;

/** The wall-clock reading in a time zone, expressed as if it were UTC. */
function wallClock(ms: number, timeZone: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
      hour: 'numeric', minute: 'numeric', second: 'numeric',
    })
      .formatToParts(ms)
      .map((part) => [part.type, Number(part.value)]),
  );
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** The next run strictly after `from`, keeping wall-clock times across clock changes. */
export function nextRun(rule: RoutineRule, timeZone: string, from = Date.now()): string {
  if ('everyMinutes' in rule) return new Date(from + rule.everyMinutes * 60000).toISOString();
  const [hour, minute] = rule.time.split(':').map(Number);
  const today = new Date(wallClock(from, timeZone));
  const offset = (ms: number) => wallClock(ms, timeZone) - Math.floor(ms / 1000) * 1000;
  for (let i = 0; i <= 8; i++) {
    const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + i));
    if (!rule.days.includes(day.getUTCDay())) continue;
    const wall = day.getTime() + (hour * 60 + minute) * 60000;
    // One of the offsets around the time normally matches. In a skipped hour neither
    // does, and the earlier offset lands just after the gap.
    const before = wall - offset(wall - 86400000);
    const after = wall - offset(wall + 86400000);
    const exact = [before, after].filter((t) => wallClock(t, timeZone) === wall);
    const at = exact.length ? Math.min(...exact) : before;
    if (at > from) return new Date(at).toISOString();
  }
  throw new Error('No next run was found.');
}

const dayNames = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
export function describeRule(rule: RoutineRule) {
  if ('everyMinutes' in rule) {
    const n = rule.everyMinutes;
    const [count, unit] =
      n % 1440 === 0 ? [n / 1440, 'day'] : n % 60 === 0 ? [n / 60, 'hour'] : [n, 'minute'];
    return count === 1 ? `Every ${unit}` : `Every ${count} ${unit}s`;
  }
  const days = [...new Set(rule.days)].sort();
  const key = days.join('');
  const when =
    days.length === 7
      ? 'Every day'
      : key === '12345'
        ? 'Weekdays'
        : key === '06'
          ? 'Weekends'
          : days.map((d) => dayNames[d]).join(', ');
  return `${when} at ${rule.time}`;
}
