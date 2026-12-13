import { useState } from 'react';
import { Copy } from 'lucide-react';
import { api } from './api';
import { Avatar } from './primitives';
import './teammates.css';

export type Teammate = {
  id: string;
  name: string;
  role: string;
  joined?: boolean;
  online?: boolean;
  lastSeenAt?: string | null;
  linkExpiresAt?: string | null;
  linkUsedAt?: string | null;
  devices?: { id: string; name: string; online: boolean; lastSeenAt: string | null }[];
  conversations?: { id: string; agentId: string; agentName: string }[];
};

/** "2h ago", for when a teammate was last here. */
export function ago(iso?: string | null, now = Date.now()) {
  const at = Date.parse(iso || '');
  if (!Number.isFinite(at)) return '';
  const minutes = Math.max(0, Math.round((now - at) / 60000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return days < 30 ? `${days}d ago` : new Date(at).toLocaleDateString();
}

/** Teammates who reach this workspace from their own browser; the owner's list of them. */
export const teammatesOf = (humans: any[]): Teammate[] =>
  humans.filter((h) => h.role === 'member' && typeof h.joined === 'boolean');

export function teammateStatus(t: Teammate) {
  if (t.joined) return t.online ? 'Online' : t.lastSeenAt ? `Last seen ${ago(t.lastSeenAt)}` : 'Teammate';
  if (t.linkUsedAt) return 'Link used, not joined';
  return t.linkExpiresAt ? 'Invited' : 'Link expired';
}

/**
 * Invite a teammate: type their name, copy the link, send it. They open it in any
 * browser and are in, through the same end-to-end encrypted relay as a phone.
 */
export function TeammateInvite({
  agentCount,
  workspaceName,
  onChanged,
}: {
  agentCount: number;
  workspaceName: string;
  onChanged: () => void;
}) {
  const [name, setName] = useState('');
  const [share, setShare] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [made, setMade] = useState<{ name: string; url: string } | null>(null);
  if (made)
    return (
      <div className="ui-stack teammate-link">
        <LinkToSend name={made.name} url={made.url} />
        <div className="ui-actions">
          <button
            className="secondary"
            onClick={() => {
              setMade(null);
              setName('');
            }}
          >
            Invite someone else
          </button>
        </div>
      </div>
    );
  return (
    <form
      className="ui-stack teammate-invite"
      onSubmit={async (e) => {
        e.preventDefault();
        if (busy) return;
        setBusy(true);
        setError('');
        try {
          const r = await api('/teammates', { name: name.trim(), shareAgents: share && agentCount > 0 });
          setMade({ name: r.name, url: r.url });
          onChanged();
        } catch (err: any) {
          setError(err.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <p>
        Your teammate joins {workspaceName} from their own computer or phone, in any browser. No
        install, no account.
      </p>
      <label className="ui-field">
        Their name
        <input
          value={name}
          maxLength={80}
          required
          autoFocus
          placeholder="e.g. Sam Patel"
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {agentCount > 0 && (
        <label className="check-label teammate-share">
          <input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} />
          <span>
            Let them work with your {agentCount === 1 ? 'agent' : `${agentCount} agents`}
            <span className="caption">
              Agents run on this computer with the access they have now. You’ll see their
              conversations with your agents and approve anything that needs approval. You can
              change this per agent later.
            </span>
          </span>
        </label>
      )}
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
      <div className="ui-actions">
        <button className="primary" disabled={busy || !name.trim()}>
          {busy ? 'Making link…' : 'Get invite link'}
        </button>
      </div>
    </form>
  );
}

function LinkToSend({ name, url }: { name: string; url: string }) {
  const [copied, setCopied] = useState('');
  const first = name.split(/\s+/)[0];
  return (
    <div className="ui-stack">
      <label className="ui-field">
        Link for {first}
        <input readOnly value={url} onFocus={(e) => e.target.select()} />
      </label>
      <div className="ui-actions">
        <button
          className="primary"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(url);
              setCopied(`Copied. Send it to ${first} however you like.`);
            } catch {
              setCopied('Select the link and copy it.');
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
      <p className="caption">
        Works once, for 7 days. Everything between you is end-to-end encrypted. Abralo must be
        running on this computer for {first} to reach it.
      </p>
    </div>
  );
}

/** The owner's teammates, with a fresh link or removal for each. */
export function TeammateList({ teammates, onChanged }: { teammates: Teammate[]; onChanged: () => void }) {
  const [link, setLink] = useState<{ id: string; name: string; url: string } | null>(null);
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  if (!teammates.length) return null;
  return (
    <section className="teammate-list" aria-label="Teammates">
      <h3>Teammates</h3>
      <ul>
        {teammates.map((t) => (
          <li key={t.id}>
            <div className="teammate-row">
              <Avatar id={t.id} name={t.name} human size={24} />
              <span className="teammate-name">{t.name}</span>
              <span className="caption">
                {t.online && <span className="presence-dot online" aria-hidden="true" />}
                {teammateStatus(t)}
              </span>
              <span className="teammate-actions">
                {confirm === t.id ? (
                  <>
                    <button className="text-button" onClick={() => setConfirm('')}>
                      Keep
                    </button>
                    <button
                      className="text-button danger-text"
                      onClick={async () => {
                        try {
                          await api('/teammates/' + encodeURIComponent(t.id), {}, 'DELETE');
                          setConfirm('');
                          if (link?.id === t.id) setLink(null);
                          onChanged();
                        } catch (e: any) {
                          setError(e.message);
                        }
                      }}
                    >
                      Remove {t.name.split(/\s+/)[0]}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      className="text-button"
                      onClick={async () => {
                        try {
                          setError('');
                          setLink(await api('/teammates/' + encodeURIComponent(t.id) + '/link', {}));
                          onChanged();
                        } catch (e: any) {
                          setError(e.message);
                        }
                      }}
                    >
                      {t.joined ? 'Link for another device' : 'New link'}
                    </button>
                    <button className="text-button" aria-label={`Remove ${t.name}`} onClick={() => setConfirm(t.id)}>
                      Remove
                    </button>
                  </>
                )}
              </span>
            </div>
            {(t.devices || []).map((d) => (
              <div className="teammate-device" key={d.id}>
                <span className="caption">
                  Joined from {d.name}
                  {' · '}
                  {d.online ? 'online' : d.lastSeenAt ? `last seen ${ago(d.lastSeenAt)}` : 'not seen yet'}
                </span>
                <button
                  className="text-button"
                  aria-label={`Remove ${d.name} from ${t.name}'s devices`}
                  onClick={async () => {
                    try {
                      setError('');
                      await api(`/teammates/${encodeURIComponent(t.id)}/devices/${encodeURIComponent(d.id)}`, {}, 'DELETE');
                      onChanged();
                    } catch (e: any) {
                      setError(e.message);
                    }
                  }}
                >
                  Remove
                </button>
              </div>
            ))}
            {t.linkUsedAt && !t.joined && (
              <p className="caption teammate-confirm">
                Someone opened the link while this computer was offline, so it’s used up. Make a new
                link and send it again.
              </p>
            )}
            {confirm === t.id && (
              <p className="caption teammate-confirm">
                {t.name} will be signed out everywhere and lose access to your agents. What they
                wrote stays.
              </p>
            )}
            {link?.id === t.id && (
              <div className="teammate-new-link">
                <LinkToSend name={link.name} url={link.url} />
              </div>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p role="alert" className="settings-error">
          {error}
        </p>
      )}
    </section>
  );
}
