import { Store, visibleMessageSql } from './store.js';
import { waitingItems, type WaitingItem } from './attention.js';

// The organization overview: who is doing what, what needs the human, what finished
// while they were away, and who handed work to whom. Everything here is read from
// state the workspace already keeps; nothing is summarized by a model.

const activeStates = ['accepted', 'dispatching', 'running', 'cancelling', 'provider_limited'];
const askingStates = ['waiting_input', 'waiting_permission'];
const DAY = 24 * 60 * 60 * 1000;
/** Most "while you were away" rows sent at once; the true total comes with them. */
const AWAY_LIMIT = 200;

/**
 * Runs that ended in a way the human should hear about: finished, failed, or cut short.
 * Same rule as the sidebar dot: a run the human stopped, or a usage-limited run that
 * resumed as another, is not news.
 */
const endedSql = `r.state IN ('completed','failed','interrupted')
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key='run.stopSource.' || r.id)
  AND (r.state<>'interrupted' OR NOT EXISTS (SELECT 1 FROM settings WHERE key='run.limit.' || r.id))
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key='watch.message.' || r.message_id)`;

export type Outcome = 'completed' | 'failed' | 'interrupted';
const outcomeText: Record<Exclude<Outcome, 'completed'>, string> = {
  failed: 'Stopped with a problem',
  interrupted: 'Stopped before finishing',
};

export type EmployeeState = 'working' | 'waiting' | 'idle';
export type HandoffState = 'queued' | 'working' | 'waiting' | 'done' | 'failed' | 'stopped';

/** One plain line from a message: no markdown, no mention prefix, first sentence or so. */
export function plainLine(text: string | null | undefined, max = 140): string {
  if (!text) return '';
  const lines = text
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^[-*_=#>|`\s]+$/.test(l));
  // A heading or a bold label ("## Done", "**Summary**") says less than the sentence after it.
  const label = (l: string) => /^#{1,6}\s/.test(l) || /^\*\*[^*]+\*\*:?$/.test(l);
  const line = lines.find((l) => !label(l)) || lines[0] || '';
  let plain = line
    .replace(/^@[^—\n]{1,80}? — /, '')
    .replace(/^#+\s*/, '')
    .replace(/^[-*>]\s+/, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length > max) {
    const cut = plain.slice(0, max);
    const sentence = cut.match(/^(.{40,}?[.!?])\s/);
    plain = sentence ? sentence[1] : cut.replace(/\s+\S*$/, '') + '…';
  }
  return plain;
}

/** What kind of work a request was: a routine, a watch, a handoff or a person asking. */
function requestKind(store: Store, request: any): 'routine' | 'watch' | 'handoff' | 'request' {
  if (request?.author_id === 'workspace') {
    if (String(request.text).startsWith('Routine:')) return 'routine';
    if (/^(Watch|Quiet check):/.test(String(request.text))) return 'watch';
  }
  if (request && store.setting('delegation.parent.' + request.id)) return 'handoff';
  return 'request';
}

/** The routine or watch name from its request text, such as "Routine: Morning check". */
function requestTitle(store: Store, request: any) {
  const kind = requestKind(store, request);
  if (kind === 'routine' || kind === 'watch')
    return plainLine(String(request.text).split('\n')[0].replace(/^(Routine|Watch|Quiet check):\s*/, ''), 80);
  return plainLine(request?.text, 100);
}

function waitingTitle(item: WaitingItem, store: Store): string {
  const d = item.data || {};
  if (item.kind === 'question')
    return plainLine(d.questions?.[0]?.question || d.questions?.[0]?.header || d.title, 120) || 'Has a question';
  if (item.kind === 'decision') {
    const detail = d.detail || {};
    const command = typeof detail.command === 'string' ? detail.command : '';
    if (d.title && !/^[A-Za-z_]+$/.test(d.title)) return plainLine(d.title, 120);
    return command ? `Run ${plainLine(command, 80)}` : `Use ${d.title || 'a tool'}`;
  }
  if (item.kind === 'connection') return d.label || d.service || 'An account';
  const connection = store.one('SELECT label FROM connections WHERE id=?', d.connection_id);
  const tool = String(d.tool || 'An action').replace(/_/g, ' ');
  return `${tool.charAt(0).toUpperCase()}${tool.slice(1)}${connection?.label ? ` on ${connection.label}` : ''}`;
}

export function handoffState(run: any, outboxStatus: string | undefined): HandoffState {
  if (run) {
    if (activeStates.includes(run.state)) return 'working';
    if (askingStates.includes(run.state)) return 'waiting';
    if (run.state === 'completed') return 'done';
    if (run.state === 'failed') return 'failed';
    return 'stopped';
  }
  // The job can end before any run exists: it failed to start, or a restart cut it off.
  if (outboxStatus === 'failed') return 'failed';
  if (outboxStatus === 'cancelled' || outboxStatus === 'interrupted') return 'stopped';
  if (outboxStatus === 'done') return 'done';
  return 'queued';
}

export function lastVisit(store: Store, userId: string): string | null {
  return store.setting('organization.visited.' + userId, null);
}

export function markVisited(store: Store, userId: string, at = new Date().toISOString()) {
  store.set('organization.visited.' + userId, at);
  return { visitedAt: at };
}

/**
 * The overview for one person. `since` is when they last looked; without it, their last
 * visit to this screen, or a day ago on their first visit.
 */
export function organization(
  store: Store,
  userId: string,
  isDismissed: (action: any) => boolean,
  since?: string | null,
) {
  const nowIso = new Date().toISOString();
  const visited = lastVisit(store, userId);
  const from = since || visited || new Date(Date.now() - DAY).toISOString();
  const memberOf = new Set<string>(
    store.all('SELECT conversation_id id FROM members WHERE user_id=?', userId).map((r) => r.id),
  );
  const people = store
    .all(
      'SELECT data FROM employees WHERE owner_id=? OR id IN (SELECT employee_id FROM employee_grants WHERE user_id=?)',
      userId,
      userId,
    )
    .map((r) => JSON.parse(r.data))
    .filter((e) => !e.deactivatedAt);
  const known = new Map(people.map((e) => [e.id, e]));
  const dms = new Map<string, string>(
    store
      .all(
        "SELECT c.employee_id,c.id FROM conversations c JOIN members m ON m.conversation_id=c.id AND m.user_id=? WHERE c.kind='dm'",
        userId,
      )
      .map((r) => [r.employee_id, r.id]),
  );

  // Waiting on you: the same things that light the sidebar's dot and do not clear by reading.
  const waiting = waitingItems(store, userId, isDismissed)
    .filter((item) => memberOf.has(item.conversationId))
    .map((item) => ({
      kind: item.kind,
      id: item.id,
      title: waitingTitle(item, store),
      employeeId: item.employeeId,
      employeeName: (item.employeeId && known.get(item.employeeId)?.name) || null,
      conversationId: item.conversationId,
      threadId: item.threadId,
      at: item.at,
    }));
  const waitingFor = new Set(waiting.map((w) => w.employeeId).filter(Boolean));

  // One query each for what everyone is doing now and the last thing each finished.
  const inProgress = [...activeStates, ...askingStates];
  const currentBy = new Map<string, any>();
  for (const r of store.all(
    `SELECT r.*,q.id q_id,q.text q_text,q.author_id q_author FROM runs r JOIN messages q ON q.id=r.message_id
     JOIN members m ON m.conversation_id=r.conversation_id AND m.user_id=?
     WHERE r.state IN (${inProgress.map(() => '?').join(',')})
       AND NOT EXISTS (SELECT 1 FROM settings WHERE key='watch.message.' || r.message_id)
     ORDER BY r.created_at DESC`,
    userId,
    ...inProgress,
  ))
    if (!currentBy.has(r.employee_id)) currentBy.set(r.employee_id, r);
  const ended = `SELECT r.id,r.state,r.employee_id,r.conversation_id,r.thread_id,r.updated_at,r.response_id,
       q.id q_id,q.text q_text,q.author_id q_author,msg.text reply,COALESCE(i.seen=0,0) unread
     FROM runs r JOIN messages q ON q.id=r.message_id JOIN messages msg ON msg.id=r.response_id
     JOIN members m ON m.conversation_id=r.conversation_id AND m.user_id=?
     LEFT JOIN inbox i ON i.user_id=m.user_id AND i.message_id=r.response_id
     WHERE ${endedSql} AND ${visibleMessageSql}`;
  const lastBy = new Map<string, any>(
    store
      .all(
        `SELECT * FROM (SELECT x.*,ROW_NUMBER() OVER (PARTITION BY x.employee_id ORDER BY x.updated_at DESC) n
         FROM (${ended}) x) WHERE n=1`,
        userId,
      )
      .map((r) => [r.employee_id, r]),
  );
  const describe = (r: any) => {
    const request = { id: r.q_id, text: r.q_text, author_id: r.q_author };
    const outcome = r.state as Outcome;
    return {
      runId: r.id,
      kind: requestKind(store, request),
      title: requestTitle(store, request),
      reply: plainLine(r.reply),
      outcome,
      failed: outcome !== 'completed',
      at: r.updated_at,
      unread: !!r.unread,
      conversationId: r.conversation_id,
      threadId: r.thread_id,
    };
  };

  const employees = people.map((e) => {
    const current = currentBy.get(e.id);
    const last = lastBy.get(e.id);
    const asking = !!current && askingStates.includes(current.state);
    const state: EmployeeState =
      waitingFor.has(e.id) || asking ? 'waiting' : current ? 'working' : 'idle';
    let doing: any = null;
    if (current) {
      const step = store.one(
        "SELECT data FROM activities WHERE run_id=? ORDER BY rowid DESC LIMIT 1",
        current.id,
      );
      const activity = step ? JSON.parse(step.data) : null;
      const request = { id: current.q_id, text: current.q_text, author_id: current.q_author };
      doing = {
        runId: current.id,
        kind: requestKind(store, request),
        text: requestTitle(store, request),
        step: activity ? plainLine(activity.label || activity.title, 80) : null,
        limited: current.state === 'provider_limited',
        since: current.created_at,
        conversationId: current.conversation_id,
        threadId: current.thread_id,
      };
    }
    let finished: any = null;
    if (last) {
      const d = describe(last);
      finished = {
        ...d,
        text: d.outcome === 'completed' ? d.reply || d.title : `${outcomeText[d.outcome]}: ${d.title}`,
      };
    }
    return {
      id: e.id,
      name: e.name,
      role: e.role || '',
      projectId: e.projectId || null,
      dmId: dms.get(e.id) || e.dmId,
      remote: !!e.remote,
      state,
      now: doing,
      last: finished,
    };
  });

  // While you were away: what ended since `from`, newest first, with the true total.
  const awayRows = store
    .all(`${ended} AND r.updated_at>? ORDER BY r.updated_at DESC`, userId, from)
    .filter((r) => known.has(r.employee_id));
  let awayTotal = awayRows.length;
  const away: any[] = awayRows.slice(0, AWAY_LIMIT).map((r) => {
    const d = describe(r);
    return {
      ...d,
      employeeId: r.employee_id,
      employeeName: known.get(r.employee_id)?.name,
      text: d.outcome === 'completed' ? d.reply : outcomeText[d.outcome],
    };
  });

  // Quiet checks only speak up when something changes; say how many ran without news.
  let quietChecks = 0;
  for (const w of store.all(
    `SELECT s.employee_id,s.conversation_id,r.name,r.kind,r.state FROM schedules s JOIN routines r ON r.schedule_id=s.id
     WHERE s.user_id=? AND r.kind IN ('page_watch','agent_watch')`,
    userId,
  )) {
    const state = JSON.parse(w.state || '{}');
    if (!state.lastAt || state.lastAt <= from || !known.has(w.employee_id)) continue;
    const problem = String(state.lastResult || '').startsWith('Could not check');
    if (!problem && !state.matched) {
      quietChecks++;
      continue;
    }
    if (state.matched && away.some((a) => a.kind === 'watch' && a.title === w.name)) continue;
    awayTotal++;
    away.push({
      runId: null,
      kind: 'watch',
      employeeId: w.employee_id,
      employeeName: known.get(w.employee_id)?.name,
      title: w.name,
      text: plainLine(state.lastResult, 120),
      outcome: problem ? 'failed' : 'completed',
      failed: problem,
      at: state.lastAt,
      unread: false,
      conversationId: w.conversation_id,
      threadId: null,
    });
  }
  away.sort((a, b) => b.at.localeCompare(a.at));

  // Handoffs: briefs one employee sent another through workspace_delegate.
  const recent = new Date(Math.min(Date.parse(from), Date.now() - 3 * DAY)).toISOString();
  const handoffs = store
    .all(
      // A range over the settings key uses its index; every brief has exactly one such key.
      `SELECT msg.id,msg.conversation_id,msg.text,msg.created_at,msg.author_id,st.value parent
       FROM settings st JOIN messages msg ON msg.id=substr(st.key,19)
       JOIN members m ON m.conversation_id=msg.conversation_id AND m.user_id=?
       WHERE st.key>='delegation.parent.' AND st.key<'delegation.parent/'
         AND msg.kind='agent' AND msg.deleted_at IS NULL AND ${visibleMessageSql}
       ORDER BY msg.seq DESC LIMIT 60`,
      userId,
    )
    .map((h) => {
      const job = store.one('SELECT employee_id,status FROM outbox WHERE message_id=? LIMIT 1', h.id);
      const toId = job?.employee_id || store.one('SELECT employee_id FROM conversations WHERE id=?', h.conversation_id)?.employee_id;
      const parent = JSON.parse(h.parent || '{}');
      const fromId = parent.employeeId || h.author_id;
      const run = store.one(
        'SELECT id,state,updated_at,response_id FROM runs WHERE message_id=? AND employee_id=? ORDER BY created_at DESC LIMIT 1',
        h.id,
        toId,
      );
      const lineage: string[] = store.setting('delegation.lineage.' + h.id, [fromId, toId]);
      const state = handoffState(run, job?.status);
      return {
        id: h.id,
        from: { id: fromId, name: known.get(fromId)?.name || 'An employee' },
        to: { id: toId, name: known.get(toId)?.name || 'An employee' },
        chain: lineage.map((id) => known.get(id)?.name || 'An employee'),
        task: plainLine(h.text, 120),
        state,
        returned: !!store.setting(`delegation.returned.${h.id}.${toId}`),
        at: run?.updated_at || h.created_at,
        conversationId: h.conversation_id,
        messageId: h.id,
      };
    })
    .filter(
      (h) =>
        known.has(h.from.id) &&
        known.has(h.to.id) &&
        (['queued', 'working', 'waiting'].includes(h.state) || h.at > recent),
    )
    .slice(0, 12);

  return {
    since: from,
    // No visit recorded yet: "away" covers the last day rather than a last look.
    firstVisit: !since && !visited,
    now: nowIso,
    waiting,
    employees,
    away,
    awayTotal,
    quietChecks,
    handoffs,
  };
}

export function registerOrganizationRoutes(
  app: any,
  store: Store,
  user: (req: any) => { id: string },
  isDismissed: (action: any) => boolean,
) {
  app.get('/api/organization', async (req: any) => {
    const since = typeof req.query?.since === 'string' && !Number.isNaN(Date.parse(req.query.since))
      ? new Date(req.query.since).toISOString()
      : null;
    return organization(store, user(req).id, isDismissed, since);
  });
  app.post('/api/organization/visited', async (req: any) => markVisited(store, user(req).id));
}
