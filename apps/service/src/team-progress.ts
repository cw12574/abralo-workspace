import type { Store } from './store.js';
import type { Goals } from './goals.js';

// What a coordinator needs to manage the team without the human carrying messages:
// who is busy, what they last delivered, open work and the goals they lead. Read-only.

const live = ['accepted', 'dispatching', 'running', 'waiting_input', 'waiting_permission', 'cancelling'];
const clip = (text: string | null | undefined, n: number) => {
  const value = String(text || '').trim().replace(/\s+/g, ' ');
  return value.length > n ? value.slice(0, n - 1) + '…' : value;
};

function teammates(store: Store, ownerId: string, viewerId: string) {
  return store
    .all(
      'SELECT data FROM employees WHERE owner_id=? OR id IN (SELECT employee_id FROM employee_grants WHERE user_id=?)',
      ownerId,
      ownerId,
    )
    .map((row) => JSON.parse(row.data))
    .filter((e) => e.id !== viewerId && !e.deactivatedAt);
}

function workItems(store: Store, ownerId: string, conversationId: string, open: boolean, limit: number) {
  return store
    .all(
      `SELECT w.*,r.state run_state FROM work_items w LEFT JOIN runs r ON r.id=w.run_id
       WHERE w.owner_id=? AND w.conversation_id=? ${open ? "AND w.status<>'complete'" : ''}
       ORDER BY w.updated_at DESC LIMIT ?`,
      ownerId,
      conversationId,
      limit,
    )
    .map((w) => {
      const checks = JSON.parse(w.checks || '[]');
      return {
        title: w.title,
        status:
          w.status === 'working' && w.run_state && !live.includes(w.run_state) ? 'stalled' : w.status,
        checks: `${checks.filter((c: any) => c.result === 'passed').length}/${checks.length} passed`,
        summary: clip(w.summary, 300),
        updatedAt: w.updated_at,
      };
    });
}

export function teamProgress(
  store: Store,
  goals: Goals | undefined,
  ownerId: string,
  viewerId: string,
  employeeId?: string,
) {
  const allGoals = goals ? goals.list(ownerId) : [];
  return teammates(store, ownerId, viewerId)
    .filter((e) => !employeeId || e.id === employeeId)
    .map((e) => {
      const lastRun = store.one(
        'SELECT * FROM runs WHERE employee_id=? AND user_id=? ORDER BY created_at DESC LIMIT 1',
        e.id,
        ownerId,
      );
      const request = lastRun && store.one('SELECT text FROM messages WHERE id=?', lastRun.message_id);
      const reply = lastRun && store.one('SELECT text FROM messages WHERE id=?', lastRun.response_id);
      const waitingForHuman = !!store.one(
        "SELECT 1 FROM decisions d JOIN runs r ON r.id=d.run_id WHERE r.employee_id=? AND d.user_id=? AND d.state='pending'",
        e.id,
        ownerId,
      );
      const led = allGoals
        .filter((g) => g.leadAgentId === e.id && g.status !== 'complete')
        .map((g) => ({
          id: g.id,
          title: g.title,
          state: g.execution?.state,
          question: g.execution?.question || undefined,
          latest: clip(g.current || g.updates?.[0]?.summary, 300),
          nextStep: clip(g.nextStep, 200),
          steps: `${g.steps.filter((s: any) => s.status === 'done').length}/${g.steps.length} done`,
        }));
      return {
        id: e.id,
        name: e.name,
        role: e.role,
        status: lastRun && live.includes(lastRun.state) ? 'working' : waitingForHuman ? 'waiting for the human' : 'idle',
        lastTask: lastRun
          ? {
              state: lastRun.state,
              at: lastRun.updated_at,
              request: clip(request?.text, 240),
              result: clip(reply?.text, employeeId ? 2000 : 500),
            }
          : null,
        openWork: workItems(store, ownerId, e.dmId, !employeeId, employeeId ? 10 : 5),
        goals: led,
        ...(employeeId
          ? {
              recentMessages: store
                .messages(e.dmId)
                .slice(-10)
                .map((m) => ({ from: m.authorName, at: m.createdAt, text: clip(m.text, 1500) })),
            }
          : {}),
      };
    });
}

/** Goal news from the rest of the team since the coordinator last finished a turn. */
export function teamUpdatesSince(store: Store, ownerId: string, viewerId: string) {
  const since =
    store.one(
      "SELECT MAX(updated_at) at FROM runs WHERE employee_id=? AND user_id=? AND state IN ('completed','failed','cancelled','interrupted')",
      viewerId,
      ownerId,
    )?.at || '';
  if (!since) return '';
  const rows = store.all(
    `SELECT g.title,g.status,g.current,x.state,x.question,g.lead_agent_id FROM goals g
     LEFT JOIN goal_execution x ON x.goal_id=g.id
     WHERE g.owner_id=? AND COALESCE(g.lead_agent_id,'')<>? AND
       ((g.status='complete' AND g.updated_at>?) OR (x.state='needs_input' AND x.question<>'' AND x.updated_at>?))
     ORDER BY g.updated_at DESC LIMIT 8`,
    ownerId,
    viewerId,
    since,
    since,
  );
  if (!rows.length) return '';
  const lines = rows.map((g) => {
    const lead = store.employee(g.lead_agent_id)?.name || 'Unassigned';
    return g.status === 'complete'
      ? `- ${lead} completed "${g.title}": ${clip(g.current, 300) || 'no summary'}`
      : `- ${lead} needs an answer on "${g.title}": ${clip(g.question, 300)}`;
  });
  return `\n\nTeam updates since your last turn (use workspace_team_progress for detail):\n${lines.join('\n')}`;
}
