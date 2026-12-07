import { z } from 'zod';
import { join } from 'node:path';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { Store, ApiError, uid, now } from './store.js';
import type { Supervisor } from './supervisor.js';
import Database from 'better-sqlite3';
import { Routines, registerRoutineRoutes } from './routines.js';
import { startupInfo, setStartup } from './startup.js';
import { APP_VERSION } from './version.js';

export function tickSchedules(s: Store, sup: Supervisor, routines?: Routines) {
  if (sup.maintenance) return;
  if (routines) void routines.tick().catch((error) => console.error('Routine check failed:', error));
  for (const row of s.all("SELECT id FROM runs WHERE state='provider_limited' ORDER BY updated_at"))
    void sup.resumeProviderLimited(row.id);
  const plain = s.one("SELECT 1 FROM sqlite_master WHERE name='routines'")
    ? ' AND id NOT IN (SELECT schedule_id FROM routines)'
    : '';
  for (const row of s.all(
    'SELECT * FROM schedules WHERE enabled=1 AND next_at<=?' + plain,
    now(),
  )) {
    s.db.transaction(() => {
      const due = s.one(
        'SELECT * FROM schedules WHERE id=? AND enabled=1 AND next_at<=?',
        row.id,
        now(),
      );
      if (!due) return;
      const u = s.user(due.user_id);
      try {
        s.accept(u, due.conversation_id, {
          key: 'schedule.' + due.id + '.' + due.next_at,
          text: due.prompt,
          recipients: [due.employee_id],
          attachments: [],
          newTask: true,
        });
      } catch (e) {
        s.run('UPDATE schedules SET enabled=0 WHERE id=?', due.id);
        s.emit('workspace.changed', null, {}, u.id);
        s.emit(
          'schedule.failed',
          null,
          { id: due.id, error: e instanceof Error ? e.message : 'Schedule failed' },
          u.id,
        );
        return;
      }
      if (due.interval_minutes)
        s.run(
          'UPDATE schedules SET next_at=? WHERE id=?',
          new Date(Date.now() + due.interval_minutes * 60000).toISOString(),
          due.id,
        );
      else s.run('UPDATE schedules SET enabled=0 WHERE id=?', due.id);
      s.emit('workspace.changed', null, {}, u.id);
    })();
  }
  void sup.dispatch();
}
export function registerOperations(app: any, s: Store, sup: Supervisor, routines: Routines) {
  registerRoutineRoutes(app, s, routines);
  app.get('/api/startup', async (req: any) => {
    if (req.user.role !== 'owner') throw new ApiError(403, 'Owner access required');
    return startupInfo();
  });
  app.put('/api/startup', async (req: any) => {
    if (req.user.role !== 'owner') throw new ApiError(403, 'Owner access required');
    return setStartup(z.object({ enabled: z.boolean() }).parse(req.body).enabled);
  });
  app.get('/api/schedules', async (req: any) =>
    s.all(
      'SELECT * FROM schedules WHERE user_id=? AND id NOT IN (SELECT schedule_id FROM routines)',
      req.user.id,
    ),
  );
  app.post('/api/schedules', async (req: any) => {
    const b = z
      .object({
        conversationId: z.string(),
        employeeId: z.string(),
        prompt: z.string().min(1).max(20000),
        nextAt: z.iso.datetime(),
        intervalMinutes: z.number().int().min(1).nullable().default(null),
      })
      .parse(req.body);
    s.authorize(req.user.id, b.conversationId);
    if (
      !s.canUseEmployee(req.user.id, b.employeeId) ||
      s.employee(b.employeeId)?.ownerId !== req.user.id
    )
      throw new ApiError(403, 'Employee unavailable');
    const id = uid();
    s.run(
      'INSERT INTO schedules VALUES(?,?,?,?,?,?,?,1)',
      id,
      req.user.id,
      b.conversationId,
      b.employeeId,
      b.prompt,
      b.nextAt,
      b.intervalMinutes,
    );
    s.emit('workspace.changed', null, {}, req.user.id);
    return { id };
  });
  app.patch('/api/schedules/:id', async (req: any) => {
    const b = z.object({ enabled: z.boolean() }).parse(req.body);
    s.run(
      'UPDATE schedules SET enabled=? WHERE id=? AND user_id=?',
      b.enabled ? 1 : 0,
      req.params.id,
      req.user.id,
    );
    s.emit('workspace.changed', null, {}, req.user.id);
    return { ok: true };
  });
  app.delete('/api/schedules/:id', async (req: any) => {
    s.run('DELETE FROM schedules WHERE id=? AND user_id=?', req.params.id, req.user.id);
    s.emit('workspace.changed', null, {}, req.user.id);
    return { ok: true };
  });
  app.get('/api/diagnostics', async (req: any) => {
    if (req.user.role !== 'owner') throw new ApiError(403, 'Owner access required');
    return {
      version: APP_VERSION,
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      activeRuns: sup.active.size,
      serviceMemory: process.memoryUsage(),
      counts: Object.fromEntries(
        ['messages', 'runs', 'events', 'attachments'].map((t) => [
          t,
          s.one(`SELECT COUNT(*) n FROM ${t}`).n,
        ]),
      ),
    };
  });
  app.post('/api/backups', async (req: any) => {
    if (req.user.role !== 'owner') throw new ApiError(403, 'Owner access required');
    const path = join(s.dir, 'backups', new Date().toISOString().replaceAll(':', '-'));
    mkdirSync(path, { recursive: true, mode: 0o700 });
    await s.db.backup(join(path, 'workspace.db'));
    const copy = new Database(join(path, 'workspace.db'));
    copy.exec(
      "DELETE FROM sessions; DELETE FROM invites; DELETE FROM subscriptions; DELETE FROM settings WHERE key='push.keys' OR key LIKE 'presence.%';",
    );
    copy.close();
    cpSync(join(s.dir, 'artifacts'), join(path, 'artifacts'), { recursive: true });
    writeFileSync(
      join(path, 'manifest.json'),
      JSON.stringify({
        version: 1,
        createdAt: now(),
        credentialsIncluded: false,
        workingRepositoriesIncluded: false,
      }),
    );
    return {
      path,
      message:
        'Saved conversations, settings and attachments. Provider credentials and working repositories are excluded.',
    };
  });
  const timer = setInterval(() => tickSchedules(s, sup, routines), 30000);
  timer.unref();
  app.addHook('onReady', async () => tickSchedules(s, sup, routines));
  app.addHook('onClose', async () => clearInterval(timer));
}
