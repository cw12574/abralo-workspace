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
         -- Automatic goal sessions stay quiet; goals report completion and questions separately.
         AND NOT EXISTS (SELECT 1 FROM goal_cycles g JOIN messages request ON request.id=g.message_id
           WHERE g.message_id=r.message_id AND request.kind='system')
         AND (r.state IN ('completed','failed')
           -- A limited run becomes interrupted when it resumes or is superseded.
           OR (r.state='interrupted' AND NOT EXISTS (SELECT 1 FROM settings WHERE key='run.limit.' || r.id))
           OR (r.state='provider_limited' AND NOT EXISTS
             (SELECT 1 FROM settings WHERE key='run.autoResume.' || r.id AND value='true')))))
     GROUP BY msg.conversation_id`,
    userId,
  );
}

/** Conversations holding something only the human can resolve. Reading does not clear these.
 * A goal's question is an ordinary message instead: reading clears it and the goal asks again later. */
function waiting(
  store: Store,
  userId: string,
  isDismissed: (action: any) => boolean,
): string[] {
  const ids: string[] = store
    .all(
      `SELECT r.conversation_id id FROM decisions d JOIN runs r ON r.id=d.run_id
       WHERE d.user_id=? AND d.state='pending'
       UNION ALL
       SELECT json_extract(data,'$.conversationId') FROM connections
       WHERE owner_id=? AND state IN ('awaiting_authorization','failed')
         AND json_extract(data,'$.declined') IS NULL`,
      userId,
      userId,
    )
    .map((row) => row.id);
  for (const action of store.all(
    `SELECT * FROM connection_actions a WHERE owner_id=? AND state='awaiting_approval'
     AND NOT EXISTS (SELECT 1 FROM runs r JOIN messages m ON m.id=r.response_id WHERE r.id=a.run_id AND m.superseded=1)`,
    userId,
  ))
    if (!isDismissed(action)) ids.push(action.conversation_id);
  // A proposal has no decline button: answering it in the conversation deals with it.
  for (const p of store.setting('proposals.' + userId, []))
    if (
      p.createdAt &&
      !p.approved &&
      !p.superseded &&
      !p.declined &&
      !store.one(
        "SELECT 1 FROM messages WHERE conversation_id=? AND author_id=? AND kind='human' AND created_at>?",
        p.conversationId,
        userId,
        p.createdAt,
      )
    )
      ids.push(p.conversationId);
  return ids.filter(Boolean);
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
