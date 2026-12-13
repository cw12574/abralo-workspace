import { z } from 'zod';
import { ApiError, type Store } from './store.js';

/**
 * "Talk to the founder": a strictly opt-in way for someone who downloaded Abralo
 * to leave their email for Chris. Nothing leaves this computer unless they press
 * Send; dismissing the card hides it for good. There is no other telemetry.
 *
 * The service sends it, not the browser, so the request carries no Origin header
 * and the web app never talks to anything but this computer.
 */
export const FOUNDER_CONTACT_URL = 'https://abralo.com/api/early-access';

type State = 'new' | 'dismissed' | 'sent';
const key = (userId: string) => 'founder.contact.' + userId;
/** The one conversation the card belongs to, so it isn't offered in every chat. */
const placeKey = (userId: string) => 'founder.contact.conversation.' + userId;

export const FounderContactInput = z.object({
  email: z.string().trim().min(3).max(254),
  project: z.string().trim().max(2000).optional().default(''),
});

export class FounderContact {
  constructor(
    private store: Store,
    private options: { url?: string; fetch?: typeof fetch } = {},
  ) {}

  private state(userId: string): State {
    return this.store.setting(key(userId), 'new') as State;
  }

  /**
   * Whether to show the card: to the workspace's owner, after an agent's first
   * reply has finished, in the first conversation where that happens and no
   * other, and never again once sent or dismissed.
   */
  status(user: { id: string; role: string }, conversationId?: string) {
    if (user.role !== 'owner') return { state: 'new' as State, show: false };
    const state = this.state(user.id);
    if (state !== 'new') return { state, show: false };
    const place = this.store.setting(placeKey(user.id), '');
    if (place) return { state, show: !!conversationId && conversationId === place };
    const replied = this.store.one(
      "SELECT conversation_id FROM runs WHERE user_id=? AND state='completed'" +
        (conversationId ? ' AND conversation_id=?' : '') +
        ' LIMIT 1',
      ...(conversationId ? [user.id, conversationId] : [user.id]),
    ) as { conversation_id: string } | undefined;
    if (!replied || !conversationId) return { state, show: false };
    this.store.set(placeKey(user.id), conversationId);
    return { state, show: true };
  }

  dismiss(userId: string) {
    if (this.state(userId) === 'new') this.store.set(key(userId), 'dismissed');
    return { state: this.state(userId) };
  }

  async send(userId: string, body: unknown) {
    const { email, project } = FounderContactInput.parse(body);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
      throw new ApiError(400, 'That email address doesn’t look right.');
    let res: Response;
    try {
      res = await (this.options.fetch || fetch)(this.options.url || process.env.WORKSPACE_FOUNDER_CONTACT_URL || FOUNDER_CONTACT_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, project, source: 'app' }),
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new ApiError(503, 'Couldn’t reach abralo.com. Check your internet connection and try again.');
    }
    if (!res.ok) throw await siteError(res);
    this.store.set(key(userId), 'sent');
    return { state: 'sent' as const };
  }
}

/**
 * What abralo.com said, in words that fit. Only a 400 about the email address
 * means the address is wrong; anything else is the site's problem, not theirs.
 */
async function siteError(res: Response) {
  const said = await res
    .clone()
    .json()
    .then((b: any) => String(b?.error || ''))
    .catch(() => res.text().catch(() => ''));
  if (res.status === 400 && /email/i.test(said)) return new ApiError(400, 'That email address doesn’t look right.');
  if (res.status === 413) return new ApiError(413, 'That note is too long to send. Please shorten it and try again.');
  if (res.status === 429) return new ApiError(429, 'Too many tries just now. Please try again in a little while.');
  return new ApiError(502, 'abralo.com couldn’t take your message just now. Please try again later, or email chris@abralo.com.');
}
