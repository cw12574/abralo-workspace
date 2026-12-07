import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import './routines.css';

const kinds: Record<string, string> = {
  routine: 'Routine',
  page_watch: 'Page watch',
  agent_watch: 'Agent watch',
};
const when = (value: string | null) =>
  value
    ? new Date(value).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
    : '';

/** Repeating work and watches, in plain words. They are created by asking an agent in chat. */
export function RoutinesView({ workspace, onAsk }: { workspace: any; onAsk?: () => void }) {
  const [items, setItems] = useState<any[] | null>(null);
  const [later, setLater] = useState<any[]>([]);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const load = useCallback(
    () =>
      Promise.all([api('/routines'), api('/schedules')])
        .then(([routines, schedules]) => {
          setItems(routines);
          setLater(schedules);
        })
        .catch((e) => setError(e.message)),
    [],
  );
  useEffect(() => {
    void load();
    const changed = (event: Event) => {
      if (['workspace.changed', 'workspace.resync'].includes((event as CustomEvent).detail?.type)) void load();
    };
    window.addEventListener('workspace-event', changed);
    return () => window.removeEventListener('workspace-event', changed);
  }, [load]);
  const act = async (id: string, request: () => Promise<unknown>) => {
    setBusy(id);
    setError('');
    try {
      await request();
      await load();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy('');
    }
  };
  const agent = (id: string) => workspace.employees.find((e: any) => e.id === id)?.name || 'Inactive agent';
  const pending = later.filter((s) => s.enabled || s.interval_minutes);
  return (
    <div className="routines">
      <p className="quiet">
        Ask an agent in chat, for example “Every weekday at 8:00, summarise my email” or “Tell me when
        this page changes”. They run while Abralo is open on this computer and it is awake. A missed
        run happens once when you return.
      </p>
      {error && (
        <p className="settings-error" role="alert">
          {error}
        </p>
      )}
      {items && !items.length && !pending.length && (
        <div className="routine-empty">
          <p>No routines or watches yet.</p>
          {onAsk && (
            <button className="secondary" onClick={onAsk}>
              Choose a ready-made agent
            </button>
          )}
        </div>
      )}
      <ul className="routine-list">
        {items?.map((r) => (
          <li key={r.id} className={r.enabled ? '' : 'is-paused'} aria-label={r.name}>
            <div className="routine-main">
              <strong>{r.name}</strong>
              <span className="routine-kind">{kinds[r.kind]}</span>
              <p>
                {r.timing} · {agent(r.employeeId)}
                {r.enabled ? ` · Next ${when(r.nextAt)}` : ' · Paused'}
              </p>
              {r.lastResult && (
                <p className={r.failing ? 'routine-failing' : 'routine-result'}>
                  {r.lastResult} <span>{when(r.lastAt)}</span>
                </p>
              )}
              <details>
                <summary>Details</summary>
                <p>{r.instructions}</p>
                {r.url && (
                  <p>
                    <a href={r.url} target="_blank" rel="noreferrer noopener">
                      {r.url}
                    </a>
                  </p>
                )}
                <p className="caption">
                  {r.kind === 'page_watch'
                    ? 'Checked without AI. Your agent is used only when something matters.'
                    : r.kind === 'agent_watch'
                      ? 'Checks quietly and can only read. Each check uses your AI allowance.'
                      : 'Each run uses your AI allowance.'}
                </p>
              </details>
            </div>
            <div className="routine-actions">
              {r.enabled && (
                <button className="quiet-button" disabled={busy === r.id} onClick={() => void act(r.id, () => api(`/routines/${r.id}/run`, {}))}>
                  Run now
                </button>
              )}
              <button className="quiet-button" disabled={busy === r.id} onClick={() => void act(r.id, () => api('/routines/' + r.id, { enabled: !r.enabled }, 'PATCH'))}>
                {r.enabled ? 'Pause' : 'Resume'}
              </button>
              <button className="quiet-button" disabled={busy === r.id} aria-label={`Remove ${r.name}`} onClick={() => void act(r.id, () => api('/routines/' + r.id, undefined, 'DELETE'))}>
                Remove
              </button>
            </div>
          </li>
        ))}
        {pending.map((s) => (
          <li key={s.id} className={s.enabled ? '' : 'is-paused'}>
            <div className="routine-main">
              <strong className="routine-prompt">{s.prompt}</strong>
              <p>
                {s.interval_minutes ? `Every ${s.interval_minutes} minutes` : 'Once'} · {agent(s.employee_id)}
                {s.enabled ? ` · Next ${when(s.next_at)}` : ' · Paused'}
              </p>
            </div>
            <div className="routine-actions">
              <button className="quiet-button" disabled={busy === s.id} onClick={() => void act(s.id, () => api('/schedules/' + s.id, { enabled: !s.enabled }, 'PATCH'))}>
                {s.enabled ? 'Pause' : 'Resume'}
              </button>
              <button className="quiet-button" disabled={busy === s.id} aria-label={`Remove ${s.prompt.slice(0, 40)}`} onClick={() => void act(s.id, () => api('/schedules/' + s.id, undefined, 'DELETE'))}>
                Remove
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
