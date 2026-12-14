import { ApiError, Store, visibleMessageSql } from './store.js';
import { waitingItems, type WaitingItem } from './attention.js';
import { rootOf } from './handoffs.js';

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
/** Work the person should never see as a request: hidden prompts and quiet internal runs. */
const shownRequestSql = `NOT EXISTS (SELECT 1 FROM settings WHERE key='message.internal.' || q.id AND value='true')
  AND NOT EXISTS (SELECT 1 FROM settings WHERE key='run.internal.' || r.id)`;
/** "While you were away" never reaches further back than this, however long the absence. */
const AWAY_REACH = 7 * DAY;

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
  if (request && store.one('SELECT 1 FROM handoffs WHERE id=?', request.id)) return 'handoff';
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

/**
 * The run doing a hand-off. Usually the brief started its own run; a brief can also be
 * handed to a run already under way (delivered mid-task or picked to handle now).
 */
function handoffRun(store: Store, briefId: string, toId: string) {
  const own = store.one(
    'SELECT id,state,updated_at,response_id FROM runs WHERE message_id=? AND employee_id=? ORDER BY created_at DESC LIMIT 1',
    briefId,
    toId,
  );
  if (own) return own;
  const job = store.one('SELECT id FROM outbox WHERE message_id=? AND employee_id=?', briefId, toId);
  const joined = job && (store.setting('outbox.steeredRun.' + job.id) || store.setting('outbox.deliveredRun.' + job.id));
  return joined ? store.one('SELECT id,state,updated_at,response_id FROM runs WHERE id=?', joined) : undefined;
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
  const floor = new Date(Date.now() - AWAY_REACH).toISOString();
  const wanted = since || visited || new Date(Date.now() - DAY).toISOString();
  const from = wanted < floor ? floor : wanted;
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

  // What each employee is doing now and the last thing they finished: one indexed lookup
  // each, so the cost follows the size of the team, not the size of the history.
  const inProgress = [...activeStates, ...askingStates];
  const current = store.db.prepare(
    `SELECT r.*,q.id q_id,q.text q_text,q.author_id q_author FROM runs r JOIN messages q ON q.id=r.message_id
     JOIN members m ON m.conversation_id=r.conversation_id AND m.user_id=?
     WHERE r.employee_id=? AND r.state IN (${inProgress.map(() => '?').join(',')})
       AND NOT EXISTS (SELECT 1 FROM settings WHERE key='watch.message.' || r.message_id)
       AND ${shownRequestSql}
     ORDER BY r.created_at DESC LIMIT 1`,
  );
  const ended = `SELECT r.id,r.state,r.employee_id,r.conversation_id,r.thread_id,r.updated_at,r.response_id,
       q.id q_id,q.text q_text,q.author_id q_author,msg.text reply,COALESCE(i.seen=0,0) unread
     FROM runs r JOIN messages q ON q.id=r.message_id JOIN messages msg ON msg.id=r.response_id
     JOIN members m ON m.conversation_id=r.conversation_id AND m.user_id=?
     LEFT JOIN inbox i ON i.user_id=m.user_id AND i.message_id=r.response_id
     WHERE ${endedSql} AND ${visibleMessageSql} AND ${shownRequestSql}`;
  const latest = store.db.prepare(`${ended} AND r.employee_id=? ORDER BY r.updated_at DESC LIMIT 1`);
  const currentBy = new Map<string, any>();
  const lastBy = new Map<string, any>();
  for (const e of people) {
    const now = current.get(userId, e.id, ...inProgress);
    if (now) currentBy.set(e.id, now);
    const last = latest.get(userId, e.id);
    if (last) lastBy.set(e.id, last);
  }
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
  const mine = [...known.keys()];
  const onTeam = `r.employee_id IN (${mine.map(() => '?').join(',') || "''"})`;
  const awayRows = store.all(
    `${ended} AND r.updated_at>? AND ${onTeam} ORDER BY r.updated_at DESC LIMIT ${AWAY_LIMIT}`,
    userId,
    from,
    ...mine,
  );
  let awayTotal =
    awayRows.length < AWAY_LIMIT
      ? awayRows.length
      : store.one(`SELECT COUNT(*) n FROM (${ended} AND r.updated_at>? AND ${onTeam})`, userId, from, ...mine).n;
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
      `SELECT h.* FROM handoffs h JOIN members m ON m.conversation_id=h.conversation_id AND m.user_id=?
       WHERE h.user_id=? ORDER BY h.created_at DESC LIMIT 60`,
      userId,
      userId,
    )
    .filter((h) => known.has(h.from_id) && known.has(h.to_id))
    .map((h) => {
      const run = handoffRun(store, h.id, h.to_id);
      const job = store.one('SELECT status FROM outbox WHERE message_id=? AND employee_id=?', h.id, h.to_id);
      const lineage: string[] = store.setting('delegation.lineage.' + h.id, [h.from_id, h.to_id]);
      const state = handoffState(run, job?.status);
      return {
        id: h.id,
        from: { id: h.from_id, name: known.get(h.from_id)?.name || 'An employee' },
        to: { id: h.to_id, name: known.get(h.to_id)?.name || 'An employee' },
        chain: lineage.map((id) => known.get(id)?.name || 'An employee'),
        chainIds: lineage,
        task: h.task,
        state,
        returned: !!h.returned_at,
        at: h.returned_at || run?.updated_at || h.created_at,
        rootId: h.root_id,
        conversationId: h.conversation_id,
        messageId: h.id,
      };
    })
    .filter((h) => ['queued', 'working', 'waiting'].includes(h.state) || h.at > recent)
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

/** How far back the map's trails and its catch-up replay reach. */
const MAP_REACH = DAY;
/** Most steps sent; a busy day is summarized by its latest. */
const MAP_STEPS = 800;

export type MapStep = {
  at: string;
  /** ask: a person asked an agent. handoff: an agent briefed another. return: a result came back.
   *  reply: an agent answered the person who asked. wait: an agent needs a person. decide: they answered. */
  kind: 'ask' | 'handoff' | 'return' | 'reply' | 'wait' | 'decide';
  from: string;
  to: string;
  text: string;
  rootId: string;
  failed?: boolean;
  conversationId: string;
  threadId: string | null;
};

/**
 * The organization as a map: the people in it, and every step of work that passed between
 * people and agents in the last day, each tied to the original request it serves so one
 * piece of work can be followed end to end. Only conversations the viewer belongs to count.
 */
/**
 * Which steps to read: everything in a recent stretch of time, or every step of one piece
 * of work however old. Both read the same records the same way.
 */
type StepScope = { since: string } | { rootId: string };

function collectSteps(store: Store, userId: string, agentIds: Set<string>, scope: StepScope, root: (id: string) => string) {
  const from = 'since' in scope ? scope.since : '';
  const byRoot = 'rootId' in scope;
  const steps: MapStep[] = [];

  // People asking agents, and the answers going back to them.
  for (const r of store.all(
    `SELECT r.id,r.state,r.employee_id,r.conversation_id,r.thread_id,r.created_at,r.updated_at,
       q.id q_id,q.text q_text,q.author_id q_author,msg.text reply
     FROM runs r JOIN messages q ON q.id=r.message_id
     JOIN members m ON m.conversation_id=r.conversation_id AND m.user_id=?
     LEFT JOIN messages msg ON msg.id=r.response_id
     WHERE ${byRoot ? 'r.message_id=?' : 'r.updated_at>?'} AND q.kind='human'
       AND NOT EXISTS (SELECT 1 FROM settings WHERE key='watch.message.' || r.message_id)
     ORDER BY r.updated_at DESC LIMIT ?`,
    userId,
    byRoot ? scope.rootId : from,
    MAP_STEPS,
  )) {
    if (!agentIds.has(r.employee_id)) continue;
    const base = { rootId: r.q_id, conversationId: r.conversation_id, threadId: r.thread_id };
    if (r.created_at > from)
      steps.push({ ...base, at: r.created_at, kind: 'ask', from: r.q_author, to: r.employee_id, text: plainLine(r.q_text, 100) });
    if (['completed', 'failed', 'interrupted'].includes(r.state) && !store.setting('run.stopSource.' + r.id))
      steps.push({
        ...base,
        at: r.updated_at,
        kind: 'reply',
        from: r.employee_id,
        to: r.q_author,
        text: r.state === 'completed' ? plainLine(r.reply, 100) || 'Answered' : outcomeText[r.state as 'failed'],
        failed: r.state !== 'completed',
      });
  }

  // Agents briefing agents, and their results coming back.
  for (const h of store.all(
    `SELECT * FROM handoffs WHERE user_id=? AND ${byRoot ? 'root_id=?' : '(created_at>? OR returned_at>?)'}
     ORDER BY created_at DESC LIMIT ?`,
    userId,
    ...(byRoot ? [scope.rootId] : [from, from]),
    MAP_STEPS,
  )) {
    if (!agentIds.has(h.from_id) || !agentIds.has(h.to_id)) continue;
    const base = { rootId: h.root_id, conversationId: h.conversation_id, threadId: null };
    if (h.created_at > from) steps.push({ ...base, at: h.created_at, kind: 'handoff', from: h.from_id, to: h.to_id, text: h.task });
    if (h.returned_at > from) {
      const result = store.one('SELECT text,conversation_id,thread_id FROM messages WHERE id=?', h.result_message_id);
      steps.push({
        rootId: h.root_id,
        conversationId: result?.conversation_id || h.conversation_id,
        threadId: result?.thread_id || null,
        at: h.returned_at,
        kind: 'return',
        from: h.to_id,
        to: h.from_id,
        text: plainLine(result?.text, 100) || 'Sent back',
      });
    }
  }

  // Agents asking people for a decision or an answer, and the answers.
  for (const d of store.all(
    `SELECT d.id,d.user_id,d.state,d.data,d.resolution,d.created_at,d.settled_at,
       r.employee_id,r.message_id,r.conversation_id,r.thread_id
     FROM decisions d JOIN runs r ON r.id=d.run_id
     JOIN members m ON m.conversation_id=r.conversation_id AND m.user_id=?
     WHERE d.user_id IS NOT NULL AND ${
       byRoot
         ? `r.message_id IN (SELECT ? UNION SELECT id FROM handoffs WHERE root_id=? UNION
              SELECT result_message_id FROM handoffs WHERE root_id=? AND result_message_id IS NOT NULL)`
         : '(d.created_at>? OR d.settled_at>?)'
     }
     ORDER BY d.created_at DESC LIMIT ?`,
    userId,
    ...(byRoot ? [scope.rootId, scope.rootId, scope.rootId] : [from, from]),
    MAP_STEPS,
  )) {
    if (!agentIds.has(d.employee_id)) continue;
    let data: any = {};
    let resolution: any = {};
    try {
      data = JSON.parse(d.data || '{}');
      resolution = JSON.parse(d.resolution || '{}') || {};
    } catch {}
    const title =
      data.kind === 'question'
        ? plainLine(data.questions?.[0]?.question || data.title, 100) || 'A question'
        : plainLine(data.title && !/^[A-Za-z_]+$/.test(data.title) ? data.title : '', 100) || 'Permission to go on';
    const base = { rootId: root(d.message_id), conversationId: d.conversation_id, threadId: d.thread_id };
    if (d.created_at > from)
      steps.push({ ...base, at: d.created_at, kind: 'wait', from: d.employee_id, to: d.user_id, text: title });
    if (d.settled_at > from && ['resolved', 'declined'].includes(d.state))
      steps.push({
        ...base,
        at: d.settled_at,
        kind: 'decide',
        from: d.user_id,
        to: d.employee_id,
        text: data.kind === 'question' ? 'Answered' : resolution.allow === false || d.state === 'declined' ? 'Declined' : 'Approved',
      });
  }
  for (const s of steps) if (s.kind === 'ask' || s.kind === 'reply') s.rootId = root(s.rootId);
  steps.sort((a, b) => a.at.localeCompare(b.at));
  return steps.slice(-MAP_STEPS);
}

/** Everyone the viewer works alongside: themselves, and anyone sharing a conversation. */
function peopleOf(store: Store, userId: string) {
  return store
    .all(
      `SELECT DISTINCT h.id,h.name FROM humans h WHERE h.id=? OR h.id IN (
         SELECT m2.user_id FROM members m2 WHERE m2.conversation_id IN (SELECT conversation_id FROM members WHERE user_id=?))`,
      userId,
      userId,
    )
    .map((h) => ({ id: h.id, name: h.name, you: h.id === userId }));
}

const rootCache = (store: Store) => {
  const roots = new Map<string, string>();
  return (messageId: string) => {
    if (!roots.has(messageId)) roots.set(messageId, rootOf(store, messageId));
    return roots.get(messageId)!;
  };
};

/** Agents the viewer can see: their own and those shared with them. */
function agentsOf(store: Store, userId: string) {
  return new Set<string>(
    store
      .all('SELECT id FROM employees WHERE owner_id=? OR id IN (SELECT employee_id FROM employee_grants WHERE user_id=?)', userId, userId)
      .map((r) => r.id),
  );
}

/**
 * Every step of one piece of work, however long ago it started, found from any message
 * that belongs to it. Only someone in that message's conversation may ask.
 */
export function organizationWork(store: Store, userId: string, messageId: string) {
  const message = store.one(
    'SELECT m.id FROM messages m JOIN members mb ON mb.conversation_id=m.conversation_id AND mb.user_id=? WHERE m.id=?',
    userId,
    messageId,
  );
  if (!message) return null;
  const root = rootCache(store);
  const rootId = root(message.id);
  const people = peopleOf(store, userId);
  const known = new Set([...people.map((p) => p.id), ...agentsOf(store, userId)]);
  const steps = collectSteps(store, userId, known, { rootId }, root).filter((s) => known.has(s.from) && known.has(s.to));
  const first = store.one('SELECT text FROM messages WHERE id=?', rootId);
  return { rootId, title: plainLine(first?.text, 90) || 'A piece of work', steps };
}

/**
 * The organization as a map: the people in it, and every step of work that passed between
 * people and agents in the last day, each tied to the original request it serves so one
 * piece of work can be followed end to end. Only conversations the viewer belongs to count.
 */
export function organizationMap(store: Store, userId: string, overview: ReturnType<typeof organization>) {
  const root = rootCache(store);
  const agentIds = new Set(overview.employees.map((e) => e.id));
  const since = new Date(Date.now() - MAP_REACH).toISOString();
  const kept = collectSteps(store, userId, agentIds, { since }, root);

  // Each piece of work is named by the request that started it.
  const titles: Record<string, string> = {};
  for (const id of new Set(kept.map((s) => s.rootId))) {
    const m = store.one('SELECT text,author_id FROM messages WHERE id=?', id);
    titles[id] = plainLine(m?.text, 90) || 'A piece of work';
  }

  // What each agent is on now, as the piece of work it belongs to.
  const working: Record<string, string> = {};
  for (const e of overview.employees)
    if (e.now?.runId) {
      const r = store.one('SELECT message_id FROM runs WHERE id=?', e.now.runId);
      if (r) {
        working[e.id] = root(r.message_id);
        titles[working[e.id]] ??= e.now.text;
      }
    }

  // Who an agent is waiting for right now. Approvals belong to the person who owns the run.
  const waits = overview.waiting
    .filter((w) => w.employeeId)
    .map((w) => ({ employeeId: w.employeeId!, userId, since: w.at, title: w.title }));

  const people = peopleOf(store, userId);
  const known = new Set([...people.map((p) => p.id), ...agentIds]);

  return {
    lastVisit: lastVisit(store, userId),
    people,
    steps: kept.filter((s) => known.has(s.from) && known.has(s.to)),
    titles,
    working,
    waits,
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
    const overview = organization(store, user(req).id, isDismissed, since);
    // The map rides along when asked for, so the page draws from one consistent read.
    return req.query?.map ? { ...overview, map: organizationMap(store, user(req).id, overview) } : overview;
  });
  app.get('/api/organization/work', async (req: any) => {
    const work = typeof req.query?.message === 'string' ? organizationWork(store, user(req).id, req.query.message) : null;
    if (!work) throw new ApiError(404, 'That work is not available to you.');
    return work;
  });
  app.post('/api/organization/visited', async (req: any) => markVisited(store, user(req).id));
}
