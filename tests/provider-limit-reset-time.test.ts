import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exhaustedReset, providerLimitFromError } from '../apps/service/src/adapters/provider-limit.js';
import { tickSchedules } from '../apps/service/src/operations.js';
import { Store, uid } from '../apps/service/src/store.js';
import { Supervisor } from '../apps/service/src/supervisor.js';

const at = Date.parse('2026-11-23T16:47:00Z'); // 16:47 in London (GMT in November)

describe("Claude Code's reset times", () => {
  it('reads "resets 6pm (Europe/London)" as 18:00 London time', () => {
    const limit = providerLimitFromError(
      new Error("You've hit your 5-hour limit · resets 6pm (Europe/London)"),
      'claude',
      undefined,
      at,
    );
    expect(limit?.window).toBe('session');
    expect(limit?.explicitReset).toBe(true);
    expect(limit?.retryAt).toBe('2026-11-23T18:00:00.000Z');
  });

  it('honours the stated time zone in summer time and weekday resets', () => {
    const summer = Date.parse('2026-07-01T12:00:00Z');
    expect(providerLimitFromError(new Error("You've hit your 5-hour limit · resets 6pm (Europe/London)"), 'claude', undefined, summer)?.retryAt)
      .toBe('2026-07-01T17:00:00.000Z');
    // Monday 23 November; the weekly reset is on Friday at 4am.
    expect(providerLimitFromError(new Error("You've hit your weekly limit · resets Fri 4am (Europe/London)"), 'claude', undefined, at)?.retryAt)
      .toBe('2026-11-27T04:00:00.000Z');
    expect(providerLimitFromError(new Error("You've hit your weekly limit · resets Nov 28, 4:30am (America/New_York)"), 'claude', undefined, at)?.retryAt)
      .toBe('2026-11-28T09:30:00.000Z');
  });

  it('takes the reset from a used-up window on the account, matching the usage page', () => {
    const limits = {
      rateLimitsByLimitId: {
        plan: {
          primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: Date.parse('2026-11-23T18:00:00Z') / 1000 },
          secondary: { usedPercent: 27, windowDurationMins: 10080, resetsAt: Date.parse('2026-11-27T04:00:00Z') / 1000 },
        },
      },
    };
    expect(exhaustedReset(limits, 'session', at)).toBe(Date.parse('2026-11-23T18:00:00Z'));
    expect(exhaustedReset(limits, 'weekly', at)).toBeUndefined();
    expect(exhaustedReset(limits, 'session', Date.parse('2026-11-23T18:00:01Z'))).toBeUndefined();
  });
});

describe('automatic resume waits for the account to reset', () => {
  it('shows the account reset time and retries only once the account has reset', async () => {
    const store = new Store(mkdtempSync(join(tmpdir(), 'workspace-limit-account-')));
    const user = store.createOwner('Owner');
    const employee = store.createEmployee(user.id, {
      name: 'Agent', harness: 'codex', model: '', role: '', instructions: '', cwd: '',
    });
    store.accept(user, employee.dmId, {
      text: 'Continue my work', key: uid(), attachments: [], recipients: [employee.id], newTask: false,
    });
    const sup = new Supervisor(store);
    const reset = Date.now() + 40 * 60_000;
    let used = 100;
    let calls = 0;
    sup.adapters.codex = {
      info: async () => ({ harness: 'codex', installed: true, authenticated: true, version: 'test', detail: '' }),
      readLimits: async () => ({ rateLimits: { primary: { usedPercent: used, windowDurationMins: 300, resetsAt: Math.round(reset / 1000) } } }),
      run: async (input: any) => {
        calls++;
        if (calls === 1) throw new Error("You've hit your 5-hour limit");
        input.emit({ type: 'text', text: 'Continued.' });
        input.emit({ type: 'complete', data: { cancelled: false } });
      },
      dispose: async () => {},
    } as any;
    const settle = async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await Promise.all([...sup.inflight]);
    };
    try {
      await sup.dispatch();
      await settle();
      const paused = store.one("SELECT * FROM runs WHERE state='provider_limited'");
      // No guessed 15-minute backoff: the card shows the account's own reset time.
      expect(store.setting('run.limit.' + paused.id).retryAt).toBe(new Date(Math.round(reset / 1000) * 1000).toISOString());

      // A stale earlier guess has passed, but the account is still used up: no wasted retry.
      store.set('run.limit.' + paused.id, { ...store.setting('run.limit.' + paused.id), retryAt: new Date(Date.now() - 1000).toISOString() });
      tickSchedules(store, sup);
      await settle();
      expect(calls).toBe(1);
      expect(store.one('SELECT state FROM runs WHERE id=?', paused.id).state).toBe('provider_limited');
      expect(Date.parse(store.setting('run.limit.' + paused.id).retryAt)).toBeGreaterThan(Date.now());

      // Once the account has reset, it resumes.
      used = 10;
      store.set('run.limit.' + paused.id, { ...store.setting('run.limit.' + paused.id), retryAt: new Date(Date.now() - 1000).toISOString() });
      tickSchedules(store, sup);
      await settle();
      expect(calls).toBe(2);
      expect(store.one("SELECT 1 FROM runs WHERE state='completed'")).toBeTruthy();
    } finally {
      await sup.dispose();
      store.close();
    }
  });
});
