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
   * Whether to show the card: once, to the workspace's owner, after an agent's
   * first reply has finished, and never again once sent or dismissed.
   */
  status(user: { id: string; role: string }) {
    const state = this.state(user.id);
    const replied =
      user.role === 'owner' &&
      !!this.store.one("SELECT 1 FROM runs WHERE user_id=? AND state='completed' LIMIT 1", user.id);
    return { state, show: state === 'new' && replied };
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
    if (res.status === 400) throw new ApiError(400, 'That email address doesn’t look right.');
    if (res.status === 429) throw new ApiError(429, 'Too many tries just now. Please try again in a little while.');
    if (!res.ok) throw new ApiError(502, 'abralo.com couldn’t take your message just now. Please try again later.');
    this.store.set(key(userId), 'sent');
    return { state: 'sent' as const };
  }
}
