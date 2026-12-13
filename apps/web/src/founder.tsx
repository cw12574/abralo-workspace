import { useEffect, useState, useSyncExternalStore } from 'react';
import { X } from 'lucide-react';
import { api } from './api';
import { Modal } from './primitives';
import './founder.css';

/**
 * A letter left at the doorway: drawn in the hand of the workspace's doorway
 * mark (1.4px square-capped line, faint ground line, one solid pixel, faint
 * fill), in the color of the text around it.
 */
export function LetterAtTheDoor({ size = 48 }: { size?: number }) {
  return (
    <svg
      className="founder-drawing"
      width={size}
      height={(size * 32) / 48}
      viewBox="0 0 48 32"
      fill="none"
      strokeWidth="1.4"
      strokeLinecap="square"
      aria-hidden="true"
    >
      <path d="M5 28V4h20v24h-6" stroke="currentColor" />
      <path d="M5 28h8V12l8-4v20" stroke="currentColor" />
      <path d="M13 12l8-4v20l-8 2V12Z" fill="currentColor" opacity=".09" />
      <path d="M30 19.5h12v8.5H30Z" stroke="currentColor" />
      <path d="M30.5 20l5.5 4.2 5.5-4.2" stroke="currentColor" />
      <rect x="15.4" y="18.6" width="1.8" height="1.8" fill="currentColor" />
      <path d="M2.5 31h43" stroke="currentColor" strokeOpacity=".3" />
    </svg>
  );
}

const PITCH =
  'I’m Chris, I built Abralo. I read every note. Tell me what you’re building or what’s missing, and I’ll reply personally.';
const PRIVACY =
  'Sent to abralo.com only when you press Send: just your email and this note. Chris uses it only to reply to you. Email chris@abralo.com any time to have it deleted.';

/**
 * One state for every place the card or the Settings entry appears, so closing
 * or sending in one is seen in all of them.
 */
type Founder = { state: 'new' | 'dismissed' | 'sent'; closed: boolean; justSent: boolean };
let founder: Founder = { state: 'new', closed: false, justSent: false };
const listeners = new Set<() => void>();
const setFounder = (next: Partial<Founder>) => {
  founder = { ...founder, ...next };
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
export const useFounder = () => useSyncExternalStore(subscribe, () => founder);
const sent = () => setFounder({ state: 'sent', justSent: true });

/** The form itself; nothing is sent until Send is pressed. */
export function FounderForm({ onSent, autoFocus = false }: { onSent: () => void; autoFocus?: boolean }) {
  const [email, setEmail] = useState('');
  const [project, setProject] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <form
      className="founder-form"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          await api('/founder-contact', { email: email.trim(), project: project.trim() });
          onSent();
        } catch (err: any) {
          setError(err.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="founder-row">
        <input
          type="email"
          required
          maxLength={254}
          autoComplete="email"
          autoFocus={autoFocus}
          aria-label="Your email"
          placeholder="Your email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <button className="primary" disabled={busy || !email.trim()}>
          {busy ? 'Sending…' : 'Send to Chris'}
        </button>
      </div>
      <input
        maxLength={2000}
        aria-label="What are you building? Optional"
        placeholder="What are you building? (optional)"
        value={project}
        onChange={(e) => setProject(e.target.value)}
      />
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
      <p className="caption founder-privacy">{PRIVACY}</p>
    </form>
  );
}

function Thanks() {
  return (
    <p role="status" className="founder-thanks">
      Thank you. I’ll write back to you personally. — Chris
    </p>
  );
}

/**
 * Shown at the end of one conversation, after an agent's first reply there has
 * finished. Dismissing it hides it for good.
 */
export function FounderCard({ conversationId, settled }: { conversationId: string; settled: boolean }) {
  const [offered, setOffered] = useState(false);
  const { state, closed, justSent } = useFounder();
  useEffect(() => {
    if (!settled || offered || closed || state !== 'new') return;
    let live = true;
    void api('/founder-contact?conversation=' + encodeURIComponent(conversationId))
      .then((r) => live && r.show && setOffered(true))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [settled, conversationId]);
  if (!offered || closed || (state !== 'new' && !justSent)) return null;
  const dismiss = () => {
    if (state === 'new') {
      setFounder({ state: 'dismissed', closed: true });
      void api('/founder-contact/dismiss', {}).catch(() => {});
    } else setFounder({ closed: true });
  };
  return (
    <section className="founder-card" aria-label="A note from Abralo’s founder">
      <button type="button" className="founder-close" aria-label={justSent ? 'Close' : 'No thanks'} title={justSent ? 'Close' : 'No thanks'} onClick={dismiss}>
        <X size={15} />
      </button>
      <LetterAtTheDoor />
      <div className="founder-body">
        {justSent ? (
          <Thanks />
        ) : (
          <>
            <p className="founder-pitch">{PITCH}</p>
            <FounderForm onSent={sent} />
          </>
        )}
      </div>
    </section>
  );
}

/** The permanent way in, from Settings. Only the workspace's owner sees it. */
export function FounderSettings({ onOpen }: { onOpen: () => void }) {
  const { state } = useFounder();
  useEffect(() => {
    void api('/founder-contact')
      .then((r) => setFounder({ state: r.state }))
      .catch(() => {});
  }, []);
  return (
    <section className="settings-section settings-founder">
      <h3>Talk to the founder</h3>
      {state === 'sent' ? (
        <p className="caption">You’ve written to Chris. He’ll reply to the email you gave.</p>
      ) : (
        <p className="caption">
          Tell Chris, who built Abralo, what you’re building or what’s missing. He reads every note and
          replies personally.
        </p>
      )}
      <div>
        <button type="button" className="secondary" onClick={onOpen}>
          {state === 'sent' ? 'Write to Chris again' : 'Write to Chris'}
        </button>
      </div>
    </section>
  );
}

export function FounderDialog({ onClose }: { onClose: () => void }) {
  const [done, setDone] = useState(false);
  const { state } = useFounder();
  // Writing again after a note has gone is a deliberate second step.
  const [again, setAgain] = useState(false);
  return (
    <Modal title="Talk to the founder" onClose={onClose} className="founder-dialog">
      <div className="founder-dialog-body">
        <LetterAtTheDoor size={64} />
        {done ? (
          <>
            <Thanks />
            <div className="ui-actions">
              <button className="secondary" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : state === 'sent' && !again ? (
          <>
            <p className="founder-pitch">You’ve already written to Chris. He’ll reply to the email you gave.</p>
            <div className="ui-actions">
              <button className="secondary" onClick={onClose}>
                Close
              </button>
              <button className="primary" onClick={() => setAgain(true)}>
                Write another note
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="founder-pitch">{PITCH}</p>
            <FounderForm
              autoFocus
              onSent={() => {
                setDone(true);
                setFounder({ state: 'sent' });
              }}
            />
          </>
        )}
      </div>
    </Modal>
  );
}
