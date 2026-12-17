import type { Store } from './store.js';

// Hand-off records: one row per brief one employee sends another with workspace_delegate.
// They answer what loose settings could not: which original request a piece of work
// belongs to (so it can be followed), who asked whom, the one-line task, and when the
// result came back. Live state still comes from the run, so it can never drift.

const plain = (text: string, max = 120) => {
  const line = String(text || '')
    .replace(/^@[^—\n]{1,80}? — /, '')
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\n/)
    .map((l) => l.replace(/^#+\s*|^[-*>]\s+/g, '').replace(/[*_`~]+/g, '').trim())
    .find(Boolean) || '';
  return line.length > max ? line.slice(0, max).replace(/\s+\S*$/, '') + '…' : line;
};

export function migrateHandoffs(store: Store) {
  store.db.exec(`
    CREATE TABLE IF NOT EXISTS handoffs(
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      root_id TEXT NOT NULL,
      parent_run_id TEXT,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      task TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'execute',
      created_at TEXT NOT NULL,
      result_message_id TEXT,
      returned_at TEXT
    );
    CREATE INDEX IF NOT EXISTS handoff_user_time ON handoffs(user_id,created_at);
    CREATE INDEX IF NOT EXISTS handoff_root ON handoffs(root_id);
    CREATE INDEX IF NOT EXISTS handoff_result ON handoffs(result_message_id);
    CREATE INDEX IF NOT EXISTS run_updated ON runs(updated_at);
    CREATE INDEX IF NOT EXISTS run_employee_updated ON runs(employee_id,updated_at);
  `);
  // When someone was asked and when they answered. Triggers cover every path that asks
  // or settles, so nothing that writes decisions has to remember to stamp them.
  const columns = new Set(store.all('PRAGMA table_info(decisions)').map((r) => r.name));
  if (!columns.has('created_at')) store.db.exec('ALTER TABLE decisions ADD COLUMN created_at TEXT');
  if (!columns.has('settled_at')) store.db.exec('ALTER TABLE decisions ADD COLUMN settled_at TEXT');
  store.db.exec(`
    CREATE TRIGGER IF NOT EXISTS decision_asked AFTER INSERT ON decisions WHEN NEW.created_at IS NULL
    BEGIN UPDATE decisions SET created_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id; END;
    CREATE TRIGGER IF NOT EXISTS decision_settled AFTER UPDATE OF state ON decisions
      WHEN NEW.state NOT IN ('pending','executing') AND NEW.settled_at IS NULL
    BEGIN UPDATE decisions SET settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id=NEW.id; END;
    CREATE INDEX IF NOT EXISTS decision_user_time ON decisions(user_id,created_at);
  `);
  if (!store.setting('migration.handoffs')) {
    store.db.transaction(() => {
      backfillHandoffs(store);
      store.set('migration.handoffs', true);
    })();
  }
}

/** The original request a message belongs to: itself, unless it is a brief or a returned result. */
export function rootOf(store: Store, messageId: string): string {
  return (
    store.one('SELECT root_id FROM handoffs WHERE id=? OR result_message_id=? LIMIT 1', messageId, messageId)
      ?.root_id || messageId
  );
}

export function recordHandoff(
  store: Store,
  h: {
    id: string;
    userId: string;
    parentRunId: string;
    fromId: string;
    toId: string;
    conversationId: string;
    task: string;
    purpose: string;
    createdAt: string;
  },
) {
  const parent = store.one('SELECT message_id FROM runs WHERE id=?', h.parentRunId);
  const root = parent ? rootOf(store, parent.message_id) : h.id;
  store.run(
    'INSERT OR IGNORE INTO handoffs(id,user_id,root_id,parent_run_id,from_id,to_id,conversation_id,task,purpose,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    h.id,
    h.userId,
    root,
    h.parentRunId,
    h.fromId,
    h.toId,
    h.conversationId,
    plain(h.task, 200),
    h.purpose,
    h.createdAt,
  );
}

/** However work is passed round, one request can set off at most this many hand-offs. */
export const MAX_HANDOFFS_PER_REQUEST = 24;

/**
 * Where an employee's recent hand-offs stand, read from the record and the helper's own
 * tasks, so an agent can say what has really come back instead of guessing.
 */
export function handoffStatus(store: Store, fromId: string, userId: string) {
  return store
    .all(
      `SELECT h.*,e.data employee FROM handoffs h JOIN employees e ON e.id=h.to_id
       WHERE h.from_id=? AND h.user_id=? ORDER BY h.created_at DESC LIMIT 12`,
      fromId,
      userId,
    )
    .map((h) => {
      const helper = JSON.parse(h.employee).name;
      const base = { handoffId: h.id, employee: helper, task: plain(h.task, 160), sentAt: h.created_at };
      if (h.result_message_id) {
        const result = store.one('SELECT text FROM messages WHERE id=?', h.result_message_id)?.text || '';
        return { ...base, state: 'returned', returnedAt: h.returned_at, result: result.slice(0, 4000) };
      }
      const latest = store.one(
        `SELECT r.state,r.error FROM runs r JOIN messages m ON m.id=r.message_id
         WHERE r.employee_id=? AND r.conversation_id=? AND m.created_at>=? ORDER BY r.created_at DESC LIMIT 1`,
        h.to_id,
        h.conversation_id,
        h.created_at,
      );
      if (!latest) return { ...base, state: 'waiting to start' };
      if (['accepted', 'dispatching', 'running', 'waiting_input', 'waiting_permission', 'provider_limited', 'cancelling'].includes(latest.state))
        return { ...base, state: latest.state === 'provider_limited' ? 'paused at a usage limit' : 'working' };
      return {
        ...base,
        state: 'needs attention',
        detail: `${helper}'s task ended (${latest.state}${latest.error ? ': ' + plain(latest.error, 160) : ''}) without a result. Hand it on again or tell the human.`,
      };
    });
}

/** The result came back to whoever asked. */
export function recordReturn(store: Store, handoffId: string, resultMessageId: string, at: string) {
  store.run(
    'UPDATE handoffs SET result_message_id=?,returned_at=? WHERE id=? AND result_message_id IS NULL',
    resultMessageId,
    at,
    handoffId,
  );
}

/** Hand-offs made before the table existed, read back from the settings they left. */
function backfillHandoffs(store: Store) {
  const rows = store.all(
    `SELECT substr(st.key,19) id,st.value parent FROM settings st
     WHERE st.key>='delegation.parent.' AND st.key<'delegation.parent/'`,
  );
  // Oldest first, so a hand-off made inside another one finds its parent's root.
  const briefs = rows
    .filter((r) => !r.id.includes('.'))
    .map((r) => ({ ...r, message: store.one('SELECT * FROM messages WHERE id=?', r.id) }))
    .filter((r) => r.message)
    .sort((a, b) => a.message.seq - b.message.seq);
  for (const b of briefs) {
    let parent: any = {};
    try {
      parent = JSON.parse(b.parent || '{}');
    } catch {}
    const m = b.message;
    const job = store.one('SELECT employee_id,user_id FROM outbox WHERE message_id=? LIMIT 1', m.id);
    const toId = job?.employee_id || store.one('SELECT employee_id FROM conversations WHERE id=?', m.conversation_id)?.employee_id;
    const userId =
      job?.user_id ||
      (parent.runId && store.one('SELECT user_id FROM runs WHERE id=?', parent.runId)?.user_id) ||
      store.one('SELECT user_id FROM members WHERE conversation_id=? LIMIT 1', m.conversation_id)?.user_id;
    const fromId = parent.employeeId || m.author_id;
    if (!toId || !userId || !fromId) continue;
    recordHandoff(store, {
      id: m.id,
      userId,
      parentRunId: parent.runId || '',
      fromId,
      toId,
      conversationId: m.conversation_id,
      task: m.text,
      purpose: store.setting('delegation.purpose.' + m.id, 'execute'),
      createdAt: m.created_at,
    });
    const returned = store.setting(`delegation.returned.${m.id}.${toId}`);
    if (returned) {
      const result = store.one('SELECT created_at FROM messages WHERE id=?', returned);
      if (result) recordReturn(store, m.id, returned, result.created_at);
    }
  }
}

export { plain as handoffLine };
