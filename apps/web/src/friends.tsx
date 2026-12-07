import { useEffect, useState } from 'react';
import { Copy } from 'lucide-react';
import { api } from './api';

/** Reads a friend invite from the address, once, and clears it so a reload doesn't repeat it. */
export function takeJoinCode() {
  const match = location.hash.match(/^#join=(.+)$/);
  if (!match) return null;
  history.replaceState(null, '', location.pathname + location.search);
  return match[1];
}

/** Invite a friend, or join one with a link they sent. Shown in Add employee → Human. */
export function FriendsInvite({ onJoined }: { onJoined: () => void }) {
  const [link, setLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState('');
  const [error, setError] = useState('');
  const [paste, setPaste] = useState('');
  const [joining, setJoining] = useState(false);
  const [joined, setJoined] = useState('');
  return (
    <div className="ui-stack friends-invite">
      <p>
        Invite a friend who uses Abralo. You can message each other, and share agents that they can
        ask for help. Your agents keep running on your computer, and you approve each request.
      </p>
      {link ? (
        <div className="ui-stack">
          <label className="ui-field">
            Invite link
            <input readOnly value={link} onFocus={(e) => e.target.select()} />
          </label>
          <div className="ui-actions">
            <button
              className="primary"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(link);
                  setCopied('Copied. Send it to your friend however you like.');
                  setError('');
                } catch {
                  setError('Could not copy. Select the link and copy it manually.');
                }
              }}
            >
              <Copy size={14} />
              Copy link
            </button>
            <span role="status" className="caption">
              {copied}
            </span>
          </div>
          <p className="caption">Works once, for one person, for 7 days. Messages are end-to-end encrypted.</p>
        </div>
      ) : (
        <div className="ui-actions">
          <button
            className="primary"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError('');
              try {
                setLink((await api('/friends/invites', {})).link);
              } catch (e: any) {
                setError(e.message);
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy ? 'Creating link…' : 'Create invite link'}
          </button>
        </div>
      )}
      <form
        className="ui-stack friends-join"
        onSubmit={async (e) => {
          e.preventDefault();
          setJoining(true);
          setError('');
          try {
            const r = await api('/friends/join', { invite: paste.trim() });
            setJoined(`You and ${r.name} are now friends.`);
            setPaste('');
            onJoined();
          } catch (err: any) {
            setError(err.message);
          } finally {
            setJoining(false);
          }
        }}
      >
        <label className="ui-field">
          Got an invite link?
          <input
            value={paste}
            placeholder="Paste the link your friend sent"
            onChange={(e) => setPaste(e.target.value)}
          />
        </label>
        <div className="ui-actions">
          <button className="secondary" disabled={joining || paste.trim().length < 20}>
            {joining ? 'Joining…' : 'Join'}
          </button>
          <span role="status" className="caption">
            {joined}
          </span>
        </div>
      </form>
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
    </div>
  );
}

/** "Join Chris on Abralo?", shown when someone opens an invite link. */
export function FriendJoin({ code, onDone }: { code: string; onDone: (joined: boolean) => void }) {
  const [name, setName] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api('/friends/preview', { invite: code })
      .then((r) => (r.joined ? onDone(false) : setName(r.name)))
      .catch((e) => setError(e.message));
  }, [code]);
  if (error && name === null)
    return (
      <div className="ui-stack">
        <p role="alert" className="settings-error">
          {error}
        </p>
        <div className="ui-actions">
          <button className="secondary" onClick={() => onDone(false)}>
            Close
          </button>
        </div>
      </div>
    );
  if (name === null) return <p className="caption">Opening invite…</p>;
  return (
    <div className="ui-stack friend-join">
      <p>
        <strong>{name}</strong> invited you to be friends on Abralo. You'll be able to message each
        other, and ask the agents {name} shares with you.
      </p>
      <p className="caption">
        Their agents run on {name}'s computer. Your agents, files and accounts stay private unless
        you choose to share an agent.
      </p>
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
      <div className="ui-actions">
        <button
          className="primary"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError('');
            try {
              await api('/friends/join', { invite: code });
              onDone(true);
            } catch (e: any) {
              setError(e.message);
              setBusy(false);
            }
          }}
        >
          {busy ? 'Joining…' : `Join ${name}`}
        </button>
        <button className="quiet-button" disabled={busy} onClick={() => onDone(false)}>
          Not now
        </button>
      </div>
    </div>
  );
}

/** A friend's request to one of your agents, waiting for you. */
export function FriendRequests({ conversationId, fail }: { conversationId: string; fail: (m: string) => void }) {
  const [requests, setRequests] = useState<any[]>([]);
  const [busy, setBusy] = useState('');
  const load = () =>
    api(`/conversations/${conversationId}/friend-requests`)
      .then(setRequests)
      .catch(() => setRequests([]));
  useEffect(() => {
    void load();
    const listener = (e: Event) => {
      const event = (e as CustomEvent).detail;
      if (event?.type === 'friend.request' && event.conversationId === conversationId) void load();
    };
    window.addEventListener('workspace-event', listener);
    return () => window.removeEventListener('workspace-event', listener);
  }, [conversationId]);
  const decide = async (id: string, action: 'allow' | 'always' | 'decline') => {
    setBusy(id);
    try {
      await api(`/friend-requests/${id}`, { action });
      await load();
    } catch (e: any) {
      fail(e.message);
    } finally {
      setBusy('');
    }
  };
  return (
    <>
      {requests.map((r) => (
        <div className="proposal inline-card friend-request" key={r.id}>
          <div className="eyebrow">FRIEND REQUEST</div>
          <p>
            <strong>{r.personName}</strong> asked {r.agentName}:
          </p>
          <blockquote className="friend-request-text">{r.text}</blockquote>
          <p className="caption">
            {r.agentName} will work on your computer, in a separate folder, without your workspace,
            accounts or desktop. Anything else it needs still asks you.
          </p>
          <div className="proposal-actions">
            <button className="primary" disabled={!!busy} onClick={() => decide(r.id, 'allow')}>
              Allow
            </button>
            <button className="secondary" disabled={!!busy} onClick={() => decide(r.id, 'always')}>
              Always allow {r.personName}
            </button>
            <button type="button" className="quiet-button" disabled={!!busy} onClick={() => decide(r.id, 'decline')}>
              Not now
            </button>
          </div>
        </div>
      ))}
    </>
  );
}
