import React, { useEffect, useRef, useState } from 'react';
import { api } from './api';
import { Avatar } from './primitives';
import { HandoffGlyph, OrganisationGlyph } from './project-glyphs';
import { ProjectMark, type Project } from './projects';
import './organisation.css';

// The organisation at a glance: what needs you, what finished while you were away,
// who handed work to whom, and what every employee is doing. All of it is read from
// what already happened; nothing here is written by a model.

type Run = {
  runId: string | null;
  kind: 'routine' | 'watch' | 'handoff' | 'request';
  text: string;
  conversationId: string;
  threadId: string | null;
};
type Person = {
  id: string;
  name: string;
  role: string;
  projectId: string | null;
  dmId: string;
  remote: boolean;
  state: 'working' | 'waiting' | 'idle';
  now: (Run & { step: string | null; limited: boolean; since: string }) | null;
  last: (Run & { failed: boolean; at: string; unread: boolean }) | null;
};
type Overview = {
  since: string;
  now: string;
  waiting: {
    kind: 'decision' | 'question' | 'connection' | 'action';
    id: string;
    title: string;
    employeeId: string | null;
    employeeName: string | null;
    conversationId: string;
    at: string | null;
  }[];
  employees: Person[];
  away: (Run & { employeeId: string; employeeName: string; title: string; failed: boolean; at: string; unread: boolean })[];
  quietChecks: number;
  handoffs: {
    id: string;
    from: { id: string; name: string };
    to: { id: string; name: string };
    chain: string[];
    task: string;
    state: 'queued' | 'working' | 'waiting' | 'done' | 'failed' | 'stopped';
    returned: boolean;
    at: string;
    conversationId: string;
    messageId: string;
  }[];
};

const waitingVerb = { decision: 'Approve', question: 'Answer', connection: 'Connect', action: 'Approve' } as const;
const handoffWords = {
  queued: 'Queued',
  working: 'Working',
  waiting: 'Waiting on you',
  done: 'Done',
  failed: 'Stopped with a problem',
  stopped: 'Stopped',
} as const;
const kindWords = { routine: 'Routine', watch: 'Watch', handoff: 'Hand-off', request: '' } as const;

/** "just now", "12 min ago", "3 h ago", "yesterday 14:02", "Tue 09:10", "4 Dec". */
export function when(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return '';
  const t = Date.parse(iso);
  const minutes = Math.round((now - t) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 6 * 60) return `${Math.round(minutes / 60)} h ago`;
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const today = new Date(now);
  const yesterday = new Date(now - 86400000);
  if (d.toDateString() === today.toDateString()) return time;
  if (d.toDateString() === yesterday.toDateString()) return `yesterday ${time}`;
  if (now - t < 6 * 86400000) return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

// Opening one thing from the list and coming back keeps the rest of the list: within
// half an hour, a return counts as the same visit.
const SAME_VISIT_MS = 30 * 60000;
let lastVisit: { since: string; leftAt: number } | null = null;

export function OrganisationView({
  projects,
  order,
  onOpen,
  fail,
}: {
  projects: Project[];
  /** Employee ids in the sidebar's order, so both read the same way. */
  order: string[];
  onOpen: (conversationId: string, threadId?: string | null) => void;
  fail: (message: string) => void;
}) {
  const [data, setData] = useState<Overview | null>(null);
  const since = useRef<string | null>(
    lastVisit && Date.now() - lastVisit.leftAt < SAME_VISIT_MS ? lastVisit.since : null,
  );

  useEffect(() => {
    let alive = true;
    let visited = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      api('/organisation' + (since.current ? '?since=' + encodeURIComponent(since.current) : ''))
        .then((next: Overview) => {
          if (!alive) return;
          setData(next);
          // Keep "while you were away" steady while the screen is open; the next visit starts from now.
          if (!since.current) since.current = next.since;
          if (!visited) {
            visited = true;
            void api('/organisation/visited', {}).catch(() => {});
          }
        })
        .catch((e) => alive && fail(e.message));
    void load();
    const changed = () => {
      clearTimeout(timer);
      timer = setTimeout(load, 400);
    };
    window.addEventListener('workspace-event', changed);
    // Relative times ("4 min ago") move on even when nothing happens.
    const tick = setInterval(load, 60000);
    return () => {
      alive = false;
      if (since.current) lastVisit = { since: since.current, leftAt: Date.now() };
      clearTimeout(timer);
      clearInterval(tick);
      window.removeEventListener('workspace-event', changed);
    };
  }, []);

  if (!data) return <div className="org-page" aria-busy="true" />;
  const now = Date.parse(data.now);
  const rank = (id: string) => {
    const i = order.indexOf(id);
    return i < 0 ? order.length : i;
  };
  const people = [...data.employees].sort((a, b) => rank(a.id) - rank(b.id));
  const teams = [
    ...projects.map((p) => ({ project: p as Project | null, members: people.filter((e) => e.projectId === p.id) })),
    {
      project: null,
      members: people.filter((e) => !e.projectId || !projects.some((p) => p.id === e.projectId)),
    },
  ].filter((t) => t.members.length || t.project);
  const working = people.filter((e) => e.state === 'working').length;

  if (!people.length)
    return (
      <div className="org-page">
        <div className="org-empty">
          <OrganisationGlyph size={40} />
          <h2>No employees yet</h2>
          <p className="caption">Add an employee or start a project, and their work shows up here.</p>
        </div>
      </div>
    );

  return (
    <div className="org-page">
      <p className="org-summary" role="status">
        {people.length} {people.length === 1 ? 'employee' : 'employees'}
        {projects.length ? ` in ${projects.length} ${projects.length === 1 ? 'project' : 'projects'}` : ''}
        {' · '}
        {working ? `${working} working now` : 'nobody working right now'}
        {data.waiting.length ? ` · ${data.waiting.length} waiting on you` : ''}
      </p>

      <section className="org-section" aria-labelledby="org-waiting">
        <div className="org-section-head">
          <h2 id="org-waiting">Waiting on you</h2>
        </div>
        {data.waiting.length ? (
          <ul className="org-list">
            {data.waiting.map((w) => (
              <li key={w.kind + w.id}>
                <button className="org-row org-waiting" onClick={() => onOpen(w.conversationId)}>
                  {w.employeeId ? <Avatar id={w.employeeId} name={w.employeeName || ''} size={24} /> : <span className="org-avatar-gap" />}
                  <span className="org-row-text">
                    <strong>
                      <span className="org-kind">{waitingVerb[w.kind]}</span>
                      {w.title}
                    </strong>
                    <small>
                      {w.employeeName || 'Workspace'}
                      {w.at ? ` · ${when(w.at, now)}` : ''}
                    </small>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="org-quiet">Nothing is waiting on you.</p>
        )}
      </section>

      <section className="org-section" aria-labelledby="org-away">
        <div className="org-section-head">
          <h2 id="org-away">While you were away</h2>
          <span className="caption">since {when(data.since, now)}</span>
        </div>
        {data.away.length ? (
          <ul className="org-list">
            {data.away.slice(0, 12).map((a) => (
              <li key={(a.runId || a.title) + a.at}>
                <button className="org-row" onClick={() => onOpen(a.conversationId, a.threadId)}>
                  <Avatar id={a.employeeId} name={a.employeeName} size={24} />
                  <span className="org-row-text">
                    <strong>
                      {kindWords[a.kind] && <span className="org-kind">{kindWords[a.kind]}</span>}
                      {a.title}
                    </strong>
                    <small className={a.failed ? 'org-problem' : undefined}>
                      {a.employeeName}
                      {a.text ? ` · ${a.text}` : ''}
                    </small>
                  </span>
                  <span className="org-when">{when(a.at, now)}</span>
                  {a.unread && <span className="unread-dot" aria-label="Not read yet" />}
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="org-quiet">Nothing finished since you last looked.</p>
        )}
        {data.away.length > 12 && <p className="caption">and {data.away.length - 12} more</p>}
        {data.quietChecks > 0 && (
          <p className="caption">
            {data.quietChecks} {data.quietChecks === 1 ? 'watch' : 'watches'} checked quietly and found nothing new.
          </p>
        )}
      </section>

      {data.handoffs.length > 0 && (
        <section className="org-section" aria-labelledby="org-handoffs">
          <div className="org-section-head">
            <h2 id="org-handoffs">Hand-offs</h2>
          </div>
          <ul className="org-list">
            {data.handoffs.map((h) => (
              <li key={h.id}>
                <button className="org-row" onClick={() => onOpen(h.conversationId)}>
                  <span className="org-chain" aria-label={h.chain.join(' to ')}>
                    {h.chain.map((name, i) => (
                      <React.Fragment key={i}>
                        {i > 0 && <HandoffGlyph size={14} />}
                        <span>{name}</span>
                      </React.Fragment>
                    ))}
                  </span>
                  <span className="org-row-text org-task">
                    <span>{h.task}</span>
                  </span>
                  <span className={`org-state is-${h.state}`}>
                    {handoffWords[h.state]}
                    {h.state === 'done' && h.returned ? ' · sent back' : ''}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {teams.map(({ project, members }) => (
        <section className="org-section" key={project?.id || 'loose'} aria-label={project?.name || 'Other employees'}>
          <div className="org-section-head">
            <h2 className="org-team-name">
              {project && <ProjectMark project={project} size={13} />}
              {project ? project.name : projects.length ? 'Other employees' : 'Employees'}
            </h2>
            <span className="caption">
              {members.length} {members.length === 1 ? 'employee' : 'employees'}
            </span>
          </div>
          {members.length ? (
            <ul className="org-list">
              {members.map((e) => (
                <li key={e.id}>
                  <button
                    className="org-row org-person"
                    onClick={() =>
                      e.now ? onOpen(e.now.conversationId, e.now.threadId) : onOpen(e.dmId)
                    }
                  >
                    <span className={`agent-avatar${e.state === 'working' ? ' is-working' : ''}`}>
                      <Avatar id={e.id} name={e.name} size={30} />
                    </span>
                    <span className="org-row-text">
                      <span className="org-person-head">
                        <strong>{e.name}</strong>
                        <span className={`org-state is-${e.state}`}>
                          {e.state === 'working'
                            ? e.now?.limited
                              ? 'Paused for usage limit'
                              : 'Working'
                            : e.state === 'waiting'
                              ? 'Waiting on you'
                              : 'Idle'}
                        </span>
                      </span>
                      {e.now ? (
                        <small>
                          <span className="org-label">Now</span>
                          {kindWords[e.now.kind] && `${kindWords[e.now.kind]}: `}
                          {e.now.text}
                          {e.now.step ? <span className="org-step"> · {e.now.step}</span> : null}
                        </small>
                      ) : null}
                      {e.last ? (
                        <small className={e.last.failed ? 'org-problem' : undefined}>
                          <span className="org-label">Last</span>
                          {e.last.text}
                          <span className="org-step"> · {when(e.last.at, now)}</span>
                        </small>
                      ) : !e.now ? (
                        <small>{e.remote ? 'Works on a friend’s computer' : e.role || 'Nothing finished yet'}</small>
                      ) : null}
                    </span>
                    {e.last?.unread && <span className="unread-dot" aria-label="Not read yet" />}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="org-quiet">No employees on this project yet.</p>
          )}
        </section>
      ))}
    </div>
  );
}
