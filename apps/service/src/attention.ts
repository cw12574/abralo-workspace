import { Store, visibleMessageSql } from './store.js';

// The dot beside an agent means "you need to check back in": something is waiting for
// the human, or a reply they have not seen has ended. Text arriving mid-run is neither.

/** Finished, unseen messages by conversation. Each reply is judged by its own run. */
function unseen(store: Store, userId: string) {
  return store.all(
    `SELECT msg.conversation_id id,COUNT(*) n
     FROM inbox i JOIN messages msg ON msg.id=i.message_id
     JOIN conversations c ON c.id=msg.conversation_id AND c.kind IN ('dm','human_dm')
     JOIN members m ON m.conversation_id=c.id AND m.user_id=i.user_id
     LEFT JOIN runs r ON r.id=COALESCE(msg.run_id,
       (SELECT json_extract(value,'$') FROM settings WHERE key='message.postedBy.' || msg.id))
     WHERE i.user_id=? AND i.seen=0 AND msg.deleted_at IS NULL AND ${visibleMessageSql}
       -- A brief from one agent to another is not news for the human.
       AND (msg.kind<>'agent' OR NOT EXISTS (SELECT 1 FROM outbox o WHERE o.message_id=msg.id))
       AND (r.id IS NULL OR (
         NOT EXISTS (SELECT 1 FROM settings WHERE key='run.stopSource.' || r.id)
         AND (r.state IN ('completed','failed')
           -- A limited run becomes interrupted when it resumes or is superseded.
           OR (r.state='interrupted' AND NOT EXISTS (SELECT 1 FROM settings WHERE key='run.limit.' || r.id))
           OR (r.state='provider_limited' AND NOT EXISTS
             (SELECT 1 FROM settings WHERE key='run.autoResume.' || r.id AND value='true')))))
     GROUP BY msg.conversation_id`,
    userId,
  );
}

export type WaitingItem = {
  kind: 'decision' | 'question' | 'connection' | 'action';
  id: string;
  conversationId: string;
  /** The thread it belongs to, when the work started inside one. */
  threadId: string | null;
  employeeId: string | null;
  data: any;
  at: string | null;
};

/** Everything only the human can resolve, one row each. Reading does not clear these. */
export function waitingItems(
  store: Store,
  userId: string,
  isDismissed: (action: any) => boolean,
): WaitingItem[] {
  const items: WaitingItem[] = [];
  for (const d of store.all(
    `SELECT d.id,d.data,r.conversation_id,r.thread_id,r.employee_id,r.updated_at FROM decisions d JOIN runs r ON r.id=d.run_id
     WHERE d.user_id=? AND d.state='pending' ORDER BY d.rowid`,
    userId,
  )) {
    const data = JSON.parse(d.data || '{}');
    items.push({
      kind: data.kind === 'question' ? 'question' : 'decision',
      id: d.id,
      conversationId: d.conversation_id,
      threadId: d.thread_id || null,
      employeeId: d.employee_id,
      data,
      at: d.updated_at,
    });
  }
  for (const c of store.all(
    `SELECT c.id,c.service,c.label,c.data,conv.employee_id FROM connections c
     LEFT JOIN conversations conv ON conv.id=json_extract(c.data,'$.conversationId')
     WHERE c.owner_id=? AND c.state IN ('awaiting_authorization','failed')
       AND json_extract(c.data,'$.declined') IS NULL`,
    userId,
  )) {
    const data = JSON.parse(c.data || '{}');
    items.push({
      kind: 'connection',
      id: c.id,
      conversationId: data.conversationId,
      threadId: data.threadId || null,
      employeeId: c.employee_id || null,
      data: { ...data, service: c.service, label: c.label },
      at: data.updatedAt || data.createdAt || null,
    });
  }
  for (const action of store.all(
    `SELECT a.*,(SELECT thread_id FROM runs WHERE id=a.run_id) thread_id FROM connection_actions a WHERE owner_id=? AND state='awaiting_approval'
     AND NOT EXISTS (SELECT 1 FROM runs r JOIN messages m ON m.id=r.response_id WHERE r.id=a.run_id AND m.superseded=1)`,
    userId,
  ))
    if (!isDismissed(action))
      items.push({
        kind: 'action',
        id: action.id,
        conversationId: action.conversation_id,
        threadId: action.thread_id || null,
        employeeId: action.employee_id,
        data: action,
        at: action.updated_at,
      });
  return items.filter((item) => item.conversationId);
}

/** Conversations holding something only the human can resolve. */
function waiting(store: Store, userId: string, isDismissed: (action: any) => boolean): string[] {
  return waitingItems(store, userId, isDismissed).map((item) => item.conversationId);
}

const markKey = (userId: string, conversationId: string) =>
  `conversation.unread.${userId}.${conversationId}`;

/** The human's own reminder. It outlasts reading, until they open the conversation again or reply. */
export function markUnread(store: Store, userId: string, conversationId: string, unread: boolean) {
  if (unread) store.set(markKey(userId, conversationId), true);
  else store.run('DELETE FROM settings WHERE key=?', markKey(userId, conversationId));
}

export function isMarkedUnread(store: Store, userId: string, conversationId: string): boolean {
  return store.setting(markKey(userId, conversationId), false);
}

/** How many things need the human in each conversation, and which of those reading would clear. */
export function attention(
  store: Store,
  userId: string,
  isDismissed: (action: any) => boolean,
): { counts: Map<string, number>; readable: Set<string> } {
  const counts = new Map<string, number>();
  for (const row of unseen(store, userId)) counts.set(row.id, row.n);
  for (const { id } of store.all(
    "SELECT c.id FROM members m JOIN conversations c ON c.id=m.conversation_id WHERE m.user_id=? AND c.kind IN ('dm','human_dm')",
    userId,
  ))
    if (!counts.has(id) && isMarkedUnread(store, userId, id)) counts.set(id, 1);
  const readable = new Set(counts.keys());
  for (const id of waiting(store, userId, isDismissed)) counts.set(id, (counts.get(id) || 0) + 1);
  return { counts, readable };
}

/** A run that ended without a closing message still needs the human to look. */
export function recordEndedRun(store: Store, runId: string) {
  store.run(
    `INSERT OR IGNORE INTO inbox SELECT user_id,response_id,0,? FROM runs WHERE id=?`,
    new Date().toISOString(),
    runId,
  );
}
