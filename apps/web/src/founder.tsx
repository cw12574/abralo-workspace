import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { api } from './api';
import { Modal } from './primitives';
import './founder.css';

/**
 * A letter left at the doorway: drawn in the hand of the workspace's doorway
 * mark (1.4px square-capped line, faint ground line, one solid pixel, faint
 * fill), in the colour of the text around it.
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
  'I’m Chris, I built Abralo. Want help setting up your team, or to tell me what’s missing? Leave your email and I’ll reply personally.';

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
        aria-label="What are you using Abralo for? Optional"
        placeholder="What are you using Abralo for? (optional)"
        value={project}
        onChange={(e) => setProject(e.target.value)}
      />
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
      <p className="caption founder-privacy">Only sent when you press Send: your email and what you write here.</p>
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
 * Shown once, at the end of a conversation, after an agent's first reply has
 * finished. Dismissing it hides it for good.
 */
export function FounderCard({ settled }: { settled: boolean }) {
  const [show, setShow] = useState(false);
  const [sent, setSent] = useState(false);
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    if (!settled || show || closed) return;
    let live = true;
    void api('/founder-contact')
      .then((r) => live && r.show && setShow(true))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [settled]);
  if (!show || closed) return null;
  const dismiss = () => {
    setClosed(true);
    if (!sent) void api('/founder-contact/dismiss', {}).catch(() => {});
  };
  return (
    <section className="founder-card" aria-label="A note from Abralo’s founder">
      <button type="button" className="founder-close" aria-label={sent ? 'Close' : 'No thanks'} title={sent ? 'Close' : 'No thanks'} onClick={dismiss}>
        <X size={15} />
      </button>
      <LetterAtTheDoor />
      <div className="founder-body">
        {sent ? (
          <Thanks />
        ) : (
          <>
            <p className="founder-pitch">{PITCH}</p>
            <FounderForm onSent={() => setSent(true)} />
          </>
        )}
      </div>
    </section>
  );
}

/** The permanent way in, from Settings. */
export function FounderDialog({ onClose }: { onClose: () => void }) {
  const [sent, setSent] = useState(false);
  return (
    <Modal title="Talk to the founder" onClose={onClose} className="founder-dialog">
      <div className="founder-dialog-body">
        <LetterAtTheDoor size={64} />
        {sent ? (
          <>
            <Thanks />
            <div className="ui-actions">
              <button className="secondary" onClick={onClose}>
                Close
              </button>
            </div>
          </>
        ) : (
          <>
            <p className="founder-pitch">{PITCH}</p>
            <FounderForm autoFocus onSent={() => setSent(true)} />
          </>
        )}
      </div>
    </Modal>
  );
}
