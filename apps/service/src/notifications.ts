import webpush from 'web-push';
import { z } from 'zod';
import { ApiError, Store, uid } from './store.js';
import { attentionNotification } from './attention-notification.js';
import {
  nativeNotificationsAvailable,
  prepareNativeNotifications,
  sendNativeNotification,
} from './native-notifications.js';
import { awayFromComputer } from './presence.js';
/** `phone`: alert paired phones only once you step away from the computer, or always. */
const defaultPreferences = { enabled: true, sound: true, privatePreview: false, phone: 'away' as 'away' | 'always' };
const finishedStates = ['completed', 'failed', 'provider_limited'];
/**
 * `isLive` says whether a run's agent process is still going. A harness can report a
 * turn as done and then carry on (background commands, sub-tasks, a wake-up), so a
 * live run's "finished" alert waits for `run.stopped`, when the process has ended.
 */
/** The stored subscription without Abralo's own marks, as web-push expects it. */
const subscriptionOf = (row: any) => {
  const { phone: _phone, ...subscription } = JSON.parse(row.data);
  return subscription;
};
export async function registerNotifications(
  app: any,
  s: Store,
  isLive: (runId: string) => boolean = () => false,
  away: () => Promise<boolean> = () => awayFromComputer(),
) {
  if (!s.setting('inbox.backfilled')) {
    for (const row of s.all(
      "SELECT m.* FROM messages m LEFT JOIN runs r ON r.id=m.run_id WHERE m.kind<>'system' AND m.superseded=0 AND length(m.text)>0 AND (m.run_id IS NULL OR r.state='completed') ORDER BY m.seq DESC LIMIT 200",
    ))
      s.recordNotifications(s.message(row), false);
    s.set('inbox.backfilled', true);
  }
  let keys = s.setting('push.keys');
  if (!keys) {
    keys = webpush.generateVAPIDKeys();
    s.set('push.keys', keys);
  }
  webpush.setVapidDetails('mailto:workspace@localhost.invalid', keys.publicKey, keys.privateKey);
  app.get('/api/notifications', async (req: any) => ({
    publicKey: keys.publicKey,
    nativeAvailable: nativeNotificationsAvailable(s, req.user.id),
    browserSubscriptions: s.one('SELECT COUNT(*) n FROM subscriptions WHERE user_id=?', req.user.id)
      .n,
    lastDelivery: s.setting('notifications.delivery.' + req.user.id, null),
    preferences: { ...defaultPreferences, ...s.setting('notifications.' + req.user.id, defaultPreferences) },
  }));
  app.put('/api/notifications', async (req: any) => {
    const previous = { ...defaultPreferences, ...s.setting('notifications.' + req.user.id, defaultPreferences) };
    const p = z
      .object({
        enabled: z.boolean(),
        sound: z.boolean(),
        privatePreview: z.boolean(),
        phone: z.enum(['away', 'always']).default(previous.phone),
      })
      .parse(req.body);
    s.set('notifications.' + req.user.id, p);
    s.emit('notifications.preferences', null, p, req.user.id);
    return p;
  });
  app.post('/api/notifications/subscribe', async (req: any) => {
    const data = z
      .object({
        endpoint: z.url().startsWith('https://'),
        keys: z.object({ p256dh: z.string(), auth: z.string() }),
      })
      .parse(req.body);
    for (const row of s.all('SELECT * FROM subscriptions WHERE user_id=?', req.user.id))
      if (JSON.parse(row.data).endpoint === data.endpoint)
        s.run('DELETE FROM subscriptions WHERE id=?', row.id);
    // A paired phone's subscription is marked, so it is alerted as a phone and removed with it.
    const stored = req.phone ? { ...data, phone: req.phone } : data;
    s.run('INSERT INTO subscriptions VALUES(?,?,?)', uid(), req.user.id, JSON.stringify(stored));
    return { ok: true };
  });
  app.delete('/api/notifications/subscribe', async (req: any) => {
    const { endpoint } = z.object({ endpoint: z.url().startsWith('https://') }).parse(req.body);
    for (const row of s.all('SELECT * FROM subscriptions WHERE user_id=?', req.user.id))
      if (JSON.parse(row.data).endpoint === endpoint)
        s.run('DELETE FROM subscriptions WHERE id=?', row.id);
    return { ok: true };
  });
  // Desktop alerts are only for a turn that finished (completed, failed or hit a
  // provider limit) or something that needs the human's approval or input. Other
  // messages stay in the unread inbox without an alert. A reply's text only
  // enriches the alert already pending for its finished turn.
  const pending = new Map<string, { timer: NodeJS.Timeout; required: boolean }>();
  app.post('/api/notifications/ack', async (req: any) => {
    const { messageId } = z.object({ messageId: z.string() }).parse(req.body);
    if (!s.one('SELECT 1 FROM inbox WHERE user_id=? AND message_id=?', req.user.id, messageId))
      throw new ApiError(404, 'Notification not found.');
    const key = req.user.id + ':' + messageId;
    const delivery = pending.get(key);
    if (delivery && !delivery.required) {
      clearTimeout(delivery.timer);
      pending.delete(key);
    }
    return { ok: true };
  });
  // A delivery still in flight at shutdown must not touch the closed database.
  const sendBrowserPush = (event: any, prefs: any, phones = false) => {
    if (!s.db.open) return;
    let attempted = false;
    for (const row of s.all('SELECT * FROM subscriptions WHERE user_id=?', event.userId)) {
      if (!!JSON.parse(row.data).phone !== phones) continue;
      attempted = true;
      const payload = {
        id: event.payload.id,
        title: event.payload.authorName,
        body: prefs.privatePreview ? 'You have a new message.' : event.payload.text.slice(0, 200),
        conversationId: event.conversationId,
        threadId: event.payload.threadId,
        silent: !prefs.sound,
      };
      void webpush
        .sendNotification(subscriptionOf(row), JSON.stringify(payload), {
          TTL: 3600,
          topic: 'msg-' + event.payload.id.replace(/-/g, '').slice(0, 28),
        })
        .catch((e: any) => {
          if (!s.db.open) return;
          if (e.statusCode === 404 || e.statusCode === 410)
            s.run('DELETE FROM subscriptions WHERE id=?', row.id);
          s.set('notifications.delivery.' + event.userId, {
            channel: phones ? 'phone' : 'browser',
            at: Date.now(),
            error: String(e.message || e),
          });
          console.error('Browser notification failed:', e);
        });
    }
    // Phone alerts go alongside the computer's, so they don't overwrite its delivery record.
    if (phones) return;
    s.set('notifications.delivery.' + event.userId, {
      channel: attempted ? 'browser' : 'none',
      at: Date.now(),
      ...(attempted ? {} : { error: 'No browser subscription or native desktop channel.' }),
    });
  };
  app.post('/api/notifications/test', async (req: any) => {
    if (!nativeNotificationsAvailable(s, req.user.id))
      return { channel: 'browser', message: 'Use the browser notification test.' };
    await sendNativeNotification(s, {
      title: 'Abralo',
      body: 'A test notification from Abralo.',
      sound: !!s.setting('notifications.' + req.user.id, defaultPreferences).sound,
    });
    return {
      channel: 'windows',
      message: 'Sent to Windows. Check the notification center if no banner appears.',
    };
  });
  const onEvent = (source: any) => {
    let event = source;
    let required = false;
    if (
      (source.type === 'run.changed' && finishedStates.includes(source.payload.state)) ||
      source.type === 'run.stopped'
    ) {
      // While the agent's process is still running, "done" may not be the end:
      // the alert waits for run.stopped.
      if (source.type === 'run.changed' && isLive(source.payload.id)) return;
      const run = s.one('SELECT * FROM runs WHERE id=?', source.payload.id) || source.payload;
      if (!finishedStates.includes(run.state)) return;
      const employee = s.employee(run.employee_id);
      const id = run.response_id || run.id;
      // Show the reply itself when there is one, as the message alert would.
      const reply =
        run.state === 'failed'
          ? ''
          : s.setting('run.sharedText.' + run.id, '') ||
            s.one('SELECT text FROM messages WHERE id=?', id)?.text ||
            '';
      event = {
        ...source,
        conversationId: run.conversation_id,
        userId: run.user_id,
        payload: {
          id,
          authorName: employee?.name || 'Abralo',
          text:
            reply.trim() ||
            (run.state === 'completed'
              ? 'Finished a turn.'
              : run.state === 'provider_limited'
                ? 'Paused because of a provider limit.'
                : 'Turn failed.'),
          threadId: s.one('SELECT thread_id FROM messages WHERE id=?', run.message_id)?.thread_id,
        },
      };
      required = true;
    } else if (
      source.type === 'decision.created' ||
      source.type === 'connection.requested' ||
      (source.type === 'connection.action' && source.payload.state === 'awaiting_approval')
    ) {
      event = {
        ...source,
        payload: { id: source.payload.id, ...attentionNotification(s, source) },
      };
      required = true;
    } else if (source.type === 'notification.message') {
      if (!pending.get(source.userId + ':' + source.payload?.id)?.required) return;
    } else return;
    if (
      !event.userId ||
      !event.payload.id ||
      !s.one(
        'SELECT 1 FROM members WHERE conversation_id=? AND user_id=?',
        event.conversationId,
        event.userId,
      )
    )
      return;
    const prefs = s.setting('notifications.' + event.userId, defaultPreferences);
    if (!prefs.enabled) return;
    const key = event.userId + ':' + event.payload.id;
    const previous = pending.get(key);
    if (previous) {
      clearTimeout(previous.timer);
      required ||= previous.required;
    }
    const timer = setTimeout(() => {
      pending.delete(key);
      const prefs = { ...defaultPreferences, ...s.setting('notifications.' + event.userId, defaultPreferences) };
      if (!prefs.enabled) return;
      if (s.one("SELECT 1 FROM subscriptions WHERE user_id=? AND json_extract(data,'$.phone') IS NOT NULL", event.userId))
        void (prefs.phone === 'always' ? Promise.resolve(true) : away())
          .catch(() => true)
          .then((isAway) => isAway && sendBrowserPush(event, prefs, true));
      if (nativeNotificationsAvailable(s, event.userId)) {
        let failed = false;
        void sendNativeNotification(
          s,
          {
            title: event.payload.authorName,
            body: prefs.privatePreview
              ? 'You have a new message.'
              : event.payload.text.slice(0, 200),
            sound: !!prefs.sound,
          },
          () => {
            failed = true;
            sendBrowserPush(event, prefs);
          },
        )
          .then(() => {
            if (!failed && s.db.open)
              s.set('notifications.delivery.' + event.userId, {
                channel: 'windows',
                at: Date.now(),
              });
          })
          .catch((error) => {
            console.error('Windows notification failed:', error);
            sendBrowserPush(event, prefs);
          });
      } else sendBrowserPush(event, prefs);
    }, 1500);
    pending.set(key, { timer, required });
  };
  s.bus.on('event', onEvent);
  void prepareNativeNotifications(s).catch((error) =>
    console.error('Could not prepare Windows notifications:', error),
  );
  app.addHook('onClose', async () => {
    s.bus.off('event', onEvent);
    for (const delivery of pending.values()) clearTimeout(delivery.timer);
    pending.clear();
  });
}
