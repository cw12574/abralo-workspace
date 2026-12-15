import React, { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { api } from './api';
import { retryingLoad } from './retrying-load';
import { Avatar } from './primitives';
import { HandoffGlyph, OrganizationGlyph } from './project-glyphs';
import { ProjectMark, type Project } from './projects';
import { Captions, OrgMap, StepMark, ago, sentence, type MapData, type Step } from './org-map';
import './organization.css';

// The organization at a glance: what needs you, what finished while you were away,
// who handed work to whom, and what every employee is doing. All of it is read from
// what already happened; nothing here is written by a model.

type Run = {
  runId: string | null;
  kind: 'routine' | 'watch' | 'handoff' | 'request';
  text: string;
  conversationId: string;
  threadId: string | null;
};
type Outcome = 'completed' | 'failed' | 'interrupted';
type Person = {
  id: string;
  name: string;
  role: string;
  projectId: string | null;
  dmId: string;
  remote: boolean;
  state: 'working' | 'waiting' | 'idle';
  now: (Run & { step: string | null; limited: boolean; since: string }) | null;
  last: (Run & { failed: boolean; outcome: Outcome; at: string; unread: boolean }) | null;
};
type Overview = {
  since: string;
  firstVisit: boolean;
  now: string;
  waiting: {
    kind: 'decision' | 'question' | 'connection' | 'action';
    id: string;
    title: string;
    employeeId: string | null;
    employeeName: string | null;
    conversationId: string;
    threadId: string | null;
    at: string | null;
  }[];
  employees: Person[];
  away: (Run & {
    employeeId: string;
    employeeName: string;
    title: string;
    failed: boolean;
    outcome: Outcome;
    at: string;
    unread: boolean;
  })[];
  awayTotal: number;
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
    rootId: string;
  }[];
  map?: MapData;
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
const kindWords = { routine: 'Routine', watch: 'Watch', handoff: 'Handoff', request: '' } as const;
const AWAY_SHOWN = 12;
const outcomeClass: Record<Outcome, string | undefined> = {
  completed: undefined,
  failed: 'org-problem',
  interrupted: 'org-cut-short',
};
/** Events that can change what this screen shows. Streaming text is not one of them. */
const relevant = new Set([
  'workspace.changed',
  'run.changed',
  'run.stopped',
  'message.created',
  'message.finished',
  'message.deleted',
  'activity.updated',
  'inbox.changed',
  'decision.created',
  'decision.resolved',
  'decision.updated',
  'connection.requested',
  'connection.ready',
  'connection.action',
  'connection.action.dismissed',
]);
/** At most one reload this often while agents work, and always one after the last change. */
const RELOAD_EVERY_MS = 2000;

/** "14:02", "yesterday 14:02", "Tue 09:10" or "4 Dec": a point in time, for "since". */
export function at(iso: string, now = Date.now()): string {
  const t = Date.parse(iso);
  const d = new Date(t);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === new Date(now).toDateString()) return time;
  if (d.toDateString() === new Date(now - 86400000).toDateString()) return `yesterday ${time}`;
  if (now - t < 6 * 86400000) return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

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
// half an hour, a return counts as the same visit, even across a reload.
const SAME_VISIT_MS = 30 * 60000;
type Visit = { since: string; leftAt: number };
const visitKey = (userId: string) => `organization-visit:${userId}`;
function openVisit(userId: string): Visit | null {
  try {
    const visit = JSON.parse(localStorage.getItem(visitKey(userId)) || 'null') as Visit | null;
    // Someone who keeps coming back still moves on: one visit lasts at most a few hours.
    return visit && Date.now() - visit.leftAt < SAME_VISIT_MS && Date.now() - Date.parse(visit.since) < 3 * 3600000
      ? visit
      : null;
  } catch {
    return null;
  }
}

export type MapIntent = { follow?: string; select?: string; nonce: number };

export function OrganizationView({
  userId,
  projects,
  order,
  onOpen,
  fail,
  intent = null,
}: {
  userId: string;
  projects: Project[];
  /** Employee ids in the sidebar's order, so both read the same way. */
  order: string[];
  onOpen: (conversationId: string, threadId?: string | null) => void;
  fail: Dispatch<SetStateAction<string>>;
  /** Arrive following the work a message belongs to, or with someone chosen. */
  intent?: MapIntent | null;
}) {
  const [data, setData] = useState<Overview | null>(null);
  const [showAll, setShowAll] = useState(false);
  const since = useRef<string | null>(openVisit(userId)?.since || null);
  // Whether this is the first visit is settled by the first answer, not by later reloads.
  const firstVisit = useRef<boolean | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [follow, setFollow] = useState<string | null>(null);
  const [replayFrom, setReplayFrom] = useState<string | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const followRef = useRef<string | null>(null);
  const replayRef = useRef<(() => void) | null>(null);
  // Escape steps back: out of a replay, then out of following, then out of a choice.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('dialog[open]')) return;
      if (replayRef.current) replayRef.current();
      else if (followRef.current) setFollow(null);
      else setSelected(null);
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  // The whole of the piece of work being followed, however old, read when it is chosen.
  const [work, setWork] = useState<{ rootId: string; title: string; steps: Step[] } | null>(null);
  const followWork = (messageId: string) => {
    setSelected(null);
    setFollow(messageId);
    api('/organization/work?message=' + encodeURIComponent(messageId))
      .then((w: { rootId: string; title: string; steps: Step[] }) => {
        setWork(w);
        setFollow(w.rootId);
      })
      .catch(() => {});
  };
  useEffect(() => {
    if (!follow) setWork(null);
  }, [follow]);
  useEffect(() => {
    if (intent?.follow) followWork(intent.follow);
    else if (intent?.select) {
      setFollow(null);
      setSelected(intent.select);
    }
  }, [intent?.nonce]);
  const narrow = useNarrow(760);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastLoad = 0;
    const overview = retryingLoad<Overview>({
      request: () => api('/organization?map=1' + (since.current ? '&since=' + encodeURIComponent(since.current) : '')),
      loaded: (next) => {
        if (firstVisit.current === null) firstVisit.current = next.firstVisit;
        setData({ ...next, firstVisit: firstVisit.current });
        // "While you were away" stays put while the screen is open.
        if (!since.current) since.current = next.since;
      },
      failed: fail,
      // Take down this screen's own message, never someone else's.
      recovered: (message) => fail((current) => (current === message ? '' : current)),
    });
    const load = () => {
      lastLoad = Date.now();
      return overview.load();
    };
    void load();
    // At most one reload a second while agents work, and always one after the last change.
    const changed = (event: Event) => {
      if (!relevant.has((event as CustomEvent).detail?.type)) return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, Math.max(0, lastLoad + RELOAD_EVERY_MS - Date.now()));
    };
    window.addEventListener('workspace-event', changed);
    // Relative times ("4 min ago") move on even when nothing happens.
    const tick = setInterval(load, 60000);
    // Leaving is what counts as having looked: remember where this visit started, and tell
    // the workspace, so the next visit after half an hour starts from now.
    const leave = () => {
      if (since.current)
        localStorage.setItem(visitKey(userId), JSON.stringify({ since: since.current, leftAt: Date.now() }));
      void fetch('/api/organization/visited', {
        method: 'POST',
        keepalive: true,
        headers: { 'x-workspace-request': '1', 'content-type': 'application/json' },
        body: '{}',
      }).catch(() => {});
    };
    const hidden = () => document.visibilityState === 'hidden' && leave();
    window.addEventListener('pagehide', leave);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      overview.stop();
      leave();
      clearTimeout(timer);
      clearInterval(tick);
      window.removeEventListener('workspace-event', changed);
      window.removeEventListener('pagehide', leave);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [userId]);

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
          <OrganizationGlyph size={40} />
          <h2>No employees yet</h2>
          <p className="caption">Add an employee or start a project, and their work shows up here.</p>
        </div>
      </div>
    );

  const map = data.map;
  const agentName = new Map<string, string>(people.map((e) => [e.id, e.name]));
  map?.people.forEach((p) => agentName.set(p.id, p.you ? 'You' : p.name));
  const name = (id: string) => agentName.get(id) || 'Someone';
  const waitingNow = new Set((map?.waits || []).map((w) => w.employeeId + '|' + w.userId));
  const stillWaiting = (s: Step) => s.kind === 'wait' && waitingNow.has(s.from + '|' + s.to);
  const steps = map?.steps || [];
  // Catching up starts where "While you were away" starts.
  const catchFrom = data.since;
  const sinceThen = steps.filter((s) => s.at > catchFrom);
  const startReplay = () => {
    setFollow(null);
    setSelected(null);
    setSummary(null);
    setReplayFrom(catchFrom);
  };
  const endReplay = () => {
    const done = sinceThen.filter((s) => s.kind === 'reply' && !s.failed).length;
    const handed = sinceThen.filter((s) => s.kind === 'handoff').length;
    const decided = sinceThen.filter((s) => s.kind === 'decide').length;
    const parts = [
      done && `${done} ${done === 1 ? 'piece' : 'pieces'} of work finished`,
      handed && `${handed} ${handed === 1 ? 'hand-off' : 'hand-offs'} between agents`,
      decided && `${decided} ${decided === 1 ? 'decision' : 'decisions'} made by people`,
    ].filter(Boolean) as string[];
    const list = parts.length > 1 ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1] : parts[0];
    const waiting = map?.waits.length || 0;
    setSummary(
      `${data.firstVisit ? 'In the last day' : `Since ${at(catchFrom, now)}`}: ${list || 'nothing finished yet'}.` +
        (waiting ? ` ${waiting} still ${waiting === 1 ? 'waits' : 'wait'} for a person.` : ''),
    );
    setReplayFrom(null);
  };
  followRef.current = follow;
  replayRef.current = replayFrom ? endReplay : null;

  const sections = (
    <>
      <section className="org-section" aria-labelledby="org-waiting">
        <div className="org-section-head">
          <h2 id="org-waiting">Waiting on you</h2>
        </div>
        {data.waiting.length ? (
          <ul className="org-list">
            {data.waiting.map((w) => (
              <li key={w.kind + w.id}>
                <button className="org-row org-waiting" onClick={() => onOpen(w.conversationId, w.threadId)}>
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
          <h2 id="org-away">{data.firstVisit ? 'Recent work' : 'While you were away'}</h2>
          <span className="caption">{data.firstVisit ? 'Last 24 hours' : `Since ${at(data.since, now)}`}</span>
        </div>
        {data.away.length ? (
          <ul className="org-list" id="org-away-list">
            {(showAll ? data.away : data.away.slice(0, AWAY_SHOWN)).map((a) => (
              <li key={(a.runId || a.title) + a.at}>
                <button className="org-row" onClick={() => onOpen(a.conversationId, a.threadId)}>
                  <Avatar id={a.employeeId} name={a.employeeName} size={24} />
                  <span className="org-row-text">
                    <strong>
                      {kindWords[a.kind] && <span className="org-kind">{kindWords[a.kind]}</span>}
                      {a.title}
                    </strong>
                    <small className={outcomeClass[a.outcome]}>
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
          <p className="org-quiet">
            {data.firstVisit ? 'Nothing finished in the last 24 hours.' : 'Nothing finished since you last looked.'}
          </p>
        )}
        {data.away.length > AWAY_SHOWN && (
          <button
            className="quiet-button org-more"
            aria-expanded={showAll}
            aria-controls="org-away-list"
            onClick={() => setShowAll(!showAll)}
          >
            {showAll ? 'Show fewer' : `Show all ${data.awayTotal}`}
          </button>
        )}
        {showAll && data.awayTotal > data.away.length && (
          <p className="caption">Showing the latest {data.away.length}. Older work is in each conversation.</p>
        )}
        {data.quietChecks > 0 && (
          <p className="caption">
            {data.quietChecks} {data.quietChecks === 1 ? 'watch' : 'watches'} checked quietly and found nothing new.
          </p>
        )}
      </section>

      {data.handoffs.length > 0 && (
        <section className="org-section" aria-labelledby="org-handoffs">
          <div className="org-section-head">
            <h2 id="org-handoffs">Handoffs</h2>
          </div>
          <ul className="org-list">
            {data.handoffs.map((h) => (
              <li key={h.id}>
                <button
                  className="org-row"
                  title="Follow this piece of work on the map"
                  onClick={() => followWork(h.rootId)}
                >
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
                    onClick={() => {
                      // Open where the line shown happened: the work in progress, else the last finished.
                      const where = e.now || e.last;
                      onOpen(where?.conversationId || e.dmId, where?.threadId);
                    }}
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
                        <small className={outcomeClass[e.last.outcome]}>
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
    </>
  );

  const panel = (() => {
    if (!map) return null;
    if (follow) {
      const story = work?.rootId === follow && work.steps.length ? work.steps : steps.filter((s) => s.rootId === follow);
      const involved = new Set(story.flatMap((s) => [s.from, s.to]));
      const open = Object.values(map.working).includes(follow) || story.some(stillWaiting);
      return (
        <div className="org-detail">
          <button className="quiet-button org-back" onClick={() => setFollow(null)}>
            ← Whole organization
          </button>
          <p className="org-detail-kicker">Following one piece of work</p>
          <h2 className="org-detail-title">{map.titles[follow] || (work?.rootId === follow && work.title) || 'A piece of work'}</h2>
          <p className="caption">
            {involved.size} involved
            {story.length ? ` · started ${at(story[0].at, now)}` : ''}
            {open ? ' · still going' : ' · finished'}
          </p>
          <ol className="org-steps">
            {story.map((s, i) => (
              <li key={i}>
                <button onClick={() => onOpen(s.conversationId, s.threadId)} title="Open where this happened">
                  <span className="org-step-num">{i + 1}</span>
                  <span>
                    <time dateTime={s.at}>{at(s.at, now)}</time>
                    <span className="org-step-line">
                      <StepMark kind={s.kind} /> {sentence(s, name, stillWaiting(s))}
                    </span>
                  </span>
                </button>
              </li>
            ))}
            {open && (
              <li className="is-now">
                <span className="org-step-num">{story.length + 1}</span>
                <span>
                  <time>now</time>
                  <span className="org-step-line">
                    {[...involved]
                      .filter((id) => map.working[id] === follow)
                      .map(name)
                      .join(', ') || 'Waiting for a person'}
                    {Object.values(map.working).includes(follow) ? ' working on it' : ''}
                  </span>
                </span>
              </li>
            )}
          </ol>
        </div>
      );
    }
    if (selected) {
      const agent = people.find((e) => e.id === selected);
      const person = map.people.find((p) => p.id === selected);
      const mine = steps.filter((s) => s.from === selected || s.to === selected);
      const partners = new Map<string, number>();
      mine.forEach((s) => {
        const other = s.from === selected ? s.to : s.from;
        partners.set(other, (partners.get(other) || 0) + 1);
      });
      const top = [...partners.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
      const roots = [...new Set(mine.map((s) => s.rootId))].reverse().slice(0, 6);
      const waitsOn = map.waits.filter((w) => w.userId === selected);
      return (
        <div className="org-detail">
          <button className="quiet-button org-back" onClick={() => setSelected(null)}>
            ← Whole organization
          </button>
          <div className="org-detail-who">
            {agent ? <Avatar id={agent.id} name={agent.name} size={32} /> : <span className="avatar human org-detail-human">{person?.name.slice(0, 1)}</span>}
            <div>
              <h2 className="org-detail-title">{agent?.name || person?.name}</h2>
              <p className="caption">
                {agent
                  ? `${agent.role || 'Agent'} · ${agent.state === 'working' ? 'Working' : agent.state === 'waiting' ? 'Waiting for a person' : 'Free'}`
                  : person?.you
                    ? 'You'
                    : 'Person'}
              </p>
            </div>
          </div>
          {agent?.now && (
            <button className="org-row org-detail-now" onClick={() => onOpen(agent.now!.conversationId, agent.now!.threadId)}>
              <span className="org-row-text">
                <strong>{agent.now.text}</strong>
                <small>{agent.now.step || 'In progress'} · open the conversation</small>
              </span>
            </button>
          )}
          {agent && !agent.now && (
            <button className="quiet-button org-detail-open" onClick={() => onOpen(agent.dmId)}>
              Open conversation
            </button>
          )}
          {waitsOn.length > 0 && (
            <>
              <h3 className="org-detail-head">Waiting for {person?.you ? 'you' : person?.name}</h3>
              <ul className="org-mini">
                {waitsOn.map((w) => (
                  <li key={w.employeeId}>
                    <button onClick={() => setSelected(w.employeeId)}>
                      <Avatar id={w.employeeId} name={name(w.employeeId)} size={18} />
                      <span>
                        {name(w.employeeId)}
                        <small>{w.title}</small>
                      </span>
                      {w.since && <span className="org-when">{when(w.since, now)}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
          <h3 className="org-detail-head">Works most with today</h3>
          {top.length ? (
            <ul className="org-mini">
              {top.map(([id, n]) => (
                <li key={id}>
                  <button onClick={() => setSelected(id)}>
                    {map.people.some((p) => p.id === id) ? (
                      <span className="avatar human" style={{ width: 18, height: 18, fontSize: 10 }}>
                        {map.people.find((p) => p.id === id)!.name.slice(0, 1)}
                      </span>
                    ) : (
                      <Avatar id={id} name={name(id)} size={18} />
                    )}
                    <span>{name(id)}</span>
                    <span className="org-when">
                      {n} {n === 1 ? 'step' : 'steps'}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="org-quiet">No work passed to or from {agent ? 'them' : person?.you ? 'you' : 'them'} today.</p>
          )}
          {roots.length > 0 && (
            <>
              <h3 className="org-detail-head">Today’s work · choose one to follow it</h3>
              <ul className="org-mini">
                {roots.map((r) => (
                  <li key={r}>
                    <button onClick={() => followWork(r)}>
                      <StepMark kind="ask" />
                      <span>{map.titles[r] || 'A piece of work'}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      );
    }
    return null;
  })();

  return (
    <div className={`org-page${map ? ' has-map' : ''}`}>
      <div className="org-top">
        <p className="org-summary">
        {people.length} {people.length === 1 ? 'employee' : 'employees'}
        {projects.length ? ` in ${projects.length} ${projects.length === 1 ? 'project' : 'projects'}` : ''}
        {' · '}
        {working ? `${working} working now` : 'nobody working right now'}
        {data.waiting.length ? ` · ${data.waiting.length} waiting on you` : ''}
      </p>

        {map && !narrow && sinceThen.length > 0 && !replayFrom && (
          <button className="quiet-button org-catch-up" onClick={startReplay}>
            {data.firstVisit ? 'Replay the last day' : `Catch up since ${at(catchFrom, now)}`}
          </button>
        )}
      </div>
      {summary && (
        <p className="org-replay-summary" role="status">
          {summary}
          <button className="quiet-button" onClick={() => setSummary(null)} aria-label="Dismiss">
            ×
          </button>
        </p>
      )}
      {map ? (
        <div className="org-layout">
          <div className="org-stage">
            <OrgMap
              agents={people}
              projects={projects}
              map={map}
              now={now}
              narrow={narrow}
              selected={selected}
              onSelect={(id) => {
                setFollow(null);
                setSelected(id);
              }}
              follow={follow}
              story={work?.rootId === follow ? work.steps : null}
              onFollow={(r) => (r ? followWork(r) : setFollow(null))}
              replayFrom={replayFrom}
              onReplayEnd={endReplay}
            />
            {!follow && (
              <Captions
                steps={(replayFrom ? [] : steps).slice(-4).reverse()}
                name={name}
                now={now}
                stillWaiting={stillWaiting}
                onFollow={(r) => {
                  setSelected(null);
                  followWork(r);
                }}
              />
            )}
          </div>
          <aside className="org-panel" aria-label={follow ? 'The piece of work you are following' : selected ? 'Details' : 'Overview'}>
            {panel || <div className="org-sections">{sections}</div>}
          </aside>
        </div>
      ) : (
        <div className="org-sections">{sections}</div>
      )}
    </div>
  );
}

/** Whether the screen is narrower than `px`, kept up to date as it changes. */
function useNarrow(px: number) {
  const query = `(max-width: ${px}px)`;
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const change = () => setNarrow(m.matches);
    m.addEventListener('change', change);
    return () => m.removeEventListener('change', change);
  }, [query]);
  return narrow;
}

/** Asks the app to open the organization map following some work, or with someone chosen. */
export const SHOW_ON_MAP = 'abralo-show-on-map';
export function showOnMap(detail: { follow?: string; select?: string }) {
  window.dispatchEvent(new CustomEvent(SHOW_ON_MAP, { detail }));
}

/**
 * One project's team on the map, for the project page: its agents, the people they work
 * with, and today's work between them. Choosing anything opens the organization map there.
 */
export function ProjectMap({ project }: { project: Project }) {
  const [data, setData] = useState<Overview | null>(null);
  const narrow = useNarrow(560);
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      api('/organization?map=1')
        .then((next: Overview) => alive && setData(next))
        .catch(() => {});
    void load();
    const changed = (event: Event) => {
      if (!relevant.has((event as CustomEvent).detail?.type) || timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, RELOAD_EVERY_MS);
    };
    window.addEventListener('workspace-event', changed);
    const tick = setInterval(load, 60000);
    return () => {
      alive = false;
      clearTimeout(timer);
      clearInterval(tick);
      window.removeEventListener('workspace-event', changed);
    };
  }, [project.id]);

  const team = data?.employees.filter((e) => e.projectId === project.id) || [];
  if (!data?.map || !team.length) return null;
  const ids = new Set([...team.map((e) => e.id), ...data.map.people.map((p) => p.id)]);
  const onTeam = new Set(team.map((e) => e.id));
  // The team's own work: steps with a team member at one end and someone on this map at the other.
  const steps = data.map.steps.filter(
    (s) => (onTeam.has(s.from) || onTeam.has(s.to)) && ids.has(s.from) && ids.has(s.to),
  );
  const map = { ...data.map, steps, waits: data.map.waits.filter((w) => onTeam.has(w.employeeId)) };
  const names = new Map<string, string>(team.map((e) => [e.id, e.name]));
  data.map.people.forEach((p) => names.set(p.id, p.you ? 'You' : p.name));
  const name = (id: string) => names.get(id) || 'Someone';
  const waiting = new Set(map.waits.map((w) => w.employeeId + '|' + w.userId));
  const now = Date.parse(data.now);
  return (
    <section className="project-section project-map" aria-labelledby={'project-map-' + project.id}>
      <div className="project-section-head">
        <h2 id={'project-map-' + project.id}>Working together today</h2>
        <button className="quiet-button" onClick={() => showOnMap({})}>
          Open the organization map
        </button>
      </div>
      <OrgMap
        agents={team}
        projects={[project]}
        map={map}
        now={now}
        narrow={narrow}
        compact
        selected={null}
        onSelect={(id) => id && showOnMap({ select: id })}
        follow={null}
        onFollow={(r) => r && showOnMap({ follow: r })}
        replayFrom={null}
        onReplayEnd={() => {}}
      />
      <Captions
        steps={steps.slice(-3).reverse()}
        name={name}
        now={now}
        stillWaiting={(s) => s.kind === 'wait' && waiting.has(s.from + '|' + s.to)}
        onFollow={(r) => showOnMap({ follow: r })}
      />
    </section>
  );
}
