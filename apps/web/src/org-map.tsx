import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Avatar } from './primitives';
import { ProjectMark, type Project } from './projects';
import { MARKER_R, personBoxes, pillSize, placeMarkers, placePills, type Box } from './map-labels';

// The organization as a map: teams of agents down each side, the people in the middle,
// and the work passing between them. Everything on it is a record of what happened:
// a request, a hand-off, a result coming back, an agent waiting for a person. It explains
// itself in place: every caption starts with the mark the map uses, and every shape says
// in words what it is when you rest on it.

export type StepKind = 'ask' | 'handoff' | 'return' | 'reply' | 'wait' | 'decide';
export type Step = {
  at: string;
  kind: StepKind;
  from: string;
  to: string;
  text: string;
  rootId: string;
  failed?: boolean;
  conversationId: string;
  threadId: string | null;
};
export type MapData = {
  lastVisit: string | null;
  people: { id: string; name: string; you: boolean }[];
  steps: Step[];
  titles: Record<string, string>;
  working: Record<string, string>;
  waits: { employeeId: string; userId: string; since: string | null; title: string }[];
};
export type MapAgent = {
  id: string;
  name: string;
  role: string;
  projectId: string | null;
  state: 'working' | 'waiting' | 'idle';
  now: { text: string; step: string | null } | null;
};
type Team = { id: string; name: string; project: Project | null; members: MapAgent[] };
type Pt = [number, number];
type Curve = { A: Pt; B: Pt; Q1: Pt; Q2: Pt };

/** A request travels as an outlined square; a result or an answer as a filled one. */
export const solid = (kind: StepKind) => kind === 'reply' || kind === 'return' || kind === 'decide';
/** Above this many agents the map starts folded into teams. */
export const FOLD_ABOVE = 40;
const ROW = 28;
/** Narrower than this, the teams stack below the people instead of sitting either side. */
const STACK_BELOW = 560;
const HEAD = 38;
const FLIGHT_MS = 1500;
const REPLAY_MS = 10000;

const minutes = (ms: number) => {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? `${m} min` : m < 24 * 60 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
};
const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

function cubic(k: Curve, f: number): Pt {
  const { A, B, Q1, Q2 } = k;
  const u = 1 - f;
  return [
    u * u * u * A[0] + 3 * u * u * f * Q1[0] + 3 * u * f * f * Q2[0] + f * f * f * B[0],
    u * u * u * A[1] + 3 * u * u * f * Q1[1] + 3 * u * f * f * Q2[1] + f * f * f * B[1],
  ];
}
const pathOf = (k: Curve) => `M${k.A[0]},${k.A[1]} C${k.Q1[0]},${k.Q1[1]} ${k.Q2[0]},${k.Q2[1]} ${k.B[0]},${k.B[1]}`;

type Side = 'left' | 'right' | 'middle' | 'below';
/**
 * Teams down two sides, balanced by size, with the people together in the middle. On a
 * narrow screen the people sit along the top and the teams, folded, stack below them.
 * Drawn at the real width, so text is always its true size.
 */
export function layout(teams: Team[], people: MapData['people'], folded: boolean, W: number, waiting = false) {
  const at: Record<string, Pt> = {};
  const side: Record<string, Side> = {};
  const cards: { team: Team; side: Side; x: number; y: number; w: number; h: number }[] = [];
  if (W < STACK_BELOW) {
    const w = (W - 36) / 2;
    const gap = Math.min(76, (W - 40) / Math.max(1, people.length));
    // Room between the people and the teams for "waiting" labels, only when there are some.
    const top = 112 + (waiting ? 30 : 0);
    people.forEach((p, i) => {
      at[p.id] = [W / 2 + (i - (people.length - 1) / 2) * gap, 52];
      side[p.id] = 'middle';
    });
    teams.forEach((t, i) => {
      const x = 12 + (i % 2) * (w + 12);
      const y = top + Math.floor(i / 2) * 90;
      cards.push({ team: t, side: 'below', x, y, w, h: 78 });
      t.members.forEach((a) => {
        at[a.id] = [x + w / 2, y];
        side[a.id] = 'below';
      });
    });
    const H = top + Math.ceil(teams.length / 2) * 90 + 8;
    return { H, at, side, cards, center: [W / 2, 52] as Pt, ring: 0, stacked: true };
  }
  // Narrow maps keep a little more room in the middle, for the people and their labels.
  const cardW = Math.max(W < 700 ? 176 : 204, Math.min(250, W * 0.27));
  const height = (t: Team) => (folded ? 78 : HEAD + Math.max(1, t.members.length) * ROW + 8);
  const sides: [Team[], Team[]] = [[], []];
  const used = [0, 0];
  for (const t of teams) {
    const s = used[0] <= used[1] ? 0 : 1;
    sides[s].push(t);
    used[s] += height(t) + 16;
  }
  const top = 16;
  const inner = Math.max(used[0], used[1], sides[1].length ? 240 : 170);
  const H = top + inner + 16;
  sides.forEach((list, s) => {
    const x = s === 0 ? 16 : W - 16 - cardW;
    let y = top + (inner - used[s] + 16) / 2;
    for (const t of list) {
      const h = height(t);
      cards.push({ team: t, side: s === 0 ? 'left' : 'right', x, y, w: cardW, h });
      t.members.forEach((a, i) => {
        side[a.id] = s === 0 ? 'left' : 'right';
        at[a.id] = folded
          ? [s === 0 ? x + cardW : x, y + h / 2]
          : [s === 0 ? x + cardW - 22 : x + 22, y + HEAD + i * ROW + ROW / 2 - 4];
      });
      y += h + 16;
    }
  });
  // One team (a project page): the people sit in the middle of the space beside it.
  const cx = sides[1].length ? W / 2 : (16 + cardW + W) / 2;
  const cy = top + inner / 2;
  const ring = people.length > 1 ? 52 + people.length * 8 : 0;
  people.forEach((p, i) => {
    const a = -Math.PI / 2 + (i / people.length) * Math.PI * 2;
    at[p.id] = [cx + Math.cos(a) * ring, cy + Math.sin(a) * ring];
    side[p.id] = 'middle';
  });
  return { H, at, side, cards, center: [cx, cy] as Pt, ring, stacked: false };
}

export function sentence(step: Step, name: (id: string) => string, stillWaiting = false) {
  const from = name(step.from);
  // "You" starts a sentence; anywhere else it is "you".
  const to = name(step.to) === 'You' ? 'you' : name(step.to);
  const text = step.text ? `: ${step.text}` : '';
  switch (step.kind) {
    case 'ask':
      return `${from} asked ${to}${text}`;
    case 'handoff':
      return `${from} handed work to ${to}${text}`;
    case 'return':
      return `${from} sent the result back to ${to}${text}`;
    case 'reply':
      return step.failed ? `${from} stopped before finishing for ${to}` : `${from} answered ${to}${text}`;
    case 'wait':
      return stillWaiting ? `${from} is waiting for ${to}${text}` : `${from} needed ${to}${text}`;
    case 'decide':
      return step.text === 'Answered'
        ? `${from} answered ${to}’s question`
        : `${from} ${step.text === 'Declined' ? 'declined' : 'approved'} ${to}’s request`;
  }
}

/** The small square the map moves, drawn inline so a caption can start with it. */
export function StepMark({ kind }: { kind: StepKind }) {
  if (kind === 'wait')
    return (
      <svg className="map-mark" width="14" height="10" viewBox="0 0 14 10" aria-hidden="true">
        <path d="M1 5h12" stroke="currentColor" strokeWidth="1.4" strokeDasharray="3 2.5" />
      </svg>
    );
  return (
    <svg className="map-mark" width="14" height="10" viewBox="0 0 14 10" aria-hidden="true">
      <rect
        x="3.5"
        y="1.5"
        width="7"
        height="7"
        rx="1"
        fill={solid(kind) ? 'currentColor' : 'var(--raised)'}
        stroke="currentColor"
        strokeWidth="1.3"
      />
    </svg>
  );
}

type Flight = { key: string; step: Step; start: number };

export function OrgMap({
  agents,
  projects,
  map,
  now,
  narrow,
  selected,
  onSelect,
  follow,
  onFollow,
  replayFrom,
  onReplayEnd,
  story: fullStory = null,
  compact = false,
}: {
  agents: MapAgent[];
  projects: Project[];
  map: MapData;
  now: number;
  narrow: boolean;
  selected: string | null;
  onSelect: (id: string | null) => void;
  follow: string | null;
  onFollow: (rootId: string | null) => void;
  /** When set, the map replays the work since this time, then calls onReplayEnd. */
  replayFrom: string | null;
  onReplayEnd: () => void;
  /** Every step of the piece of work being followed, however old; otherwise today's steps are used. */
  story?: Step[] | null;
  /** A smaller map without the zoom choice, as on a project page. */
  compact?: boolean;
}) {
  const reduce = useReducedMotion();
  const [zoomChoice, setZoom] = useState<'everyone' | 'teams' | null>(null);
  const zoom = narrow ? 'teams' : zoomChoice || (agents.length > FOLD_ABOVE ? 'teams' : 'everyone');
  const folded = zoom === 'teams';
  const [hover, setHover] = useState<string | null>(null);
  const [flights, setFlights] = useState<Flight[]>([]);
  const [replayAt, setReplayAt] = useState<number | null>(null);
  const seen = useRef<Set<string> | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [W, setW] = useState(900);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    setW(el.clientWidth || 900);
    const watch = new ResizeObserver(([e]) => setW(Math.round(e.contentRect.width) || 900));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);

  const names = useMemo(() => {
    const m = new Map<string, string>();
    agents.forEach((a) => m.set(a.id, a.name));
    map.people.forEach((p) => m.set(p.id, p.you ? 'You' : p.name));
    return m;
  }, [agents, map.people]);
  const name = (id: string) => names.get(id) || 'Someone';
  /** The same name in the middle of a sentence: "waiting for you". */
  const them = (id: string) => (name(id) === 'You' ? 'you' : name(id));

  const teams: Team[] = useMemo(() => {
    const list: Team[] = projects
      .map((p) => ({ id: p.id, name: p.name, project: p, members: agents.filter((a) => a.projectId === p.id) }))
      .filter((t) => t.members.length);
    const loose = agents.filter((a) => !a.projectId || !projects.some((p) => p.id === a.projectId));
    if (loose.length) list.push({ id: 'loose', name: list.length ? 'Other employees' : 'Employees', project: null, members: loose });
    return list;
  }, [agents, projects]);
  const waiting = map.waits.length > 0;
  const L = useMemo(() => layout(teams, map.people, folded, W, waiting), [teams, map.people, folded, W, waiting]);
  const teamOf = useMemo(() => {
    const m = new Map<string, string>();
    teams.forEach((t) => t.members.forEach((a) => m.set(a.id, t.id)));
    return m;
  }, [teams]);

  const curve = (a: string, b: string): Curve | null => {
    const A = L.at[a];
    const B = L.at[b];
    if (!A || !B || (A[0] === B[0] && A[1] === B[1])) return null;
    const out = (id: string) => (L.side[id] === 'left' ? 1 : L.side[id] === 'right' ? -1 : 0);
    if (L.stacked) {
      // Stacked: people above, teams below. Lines leave each card from its top.
      if (L.side[a] === 'below' && L.side[b] === 'below')
        return { A, B, Q1: [A[0], A[1] - 34], Q2: [B[0], B[1] - 34] };
      const dy = (B[1] - A[1]) * 0.5;
      return { A, B, Q1: [A[0], A[1] + dy], Q2: [B[0], B[1] - dy] };
    }
    if (L.side[a] !== 'middle' && L.side[a] === L.side[b]) {
      const o = out(a) * (56 + Math.abs(A[1] - B[1]) * 0.3);
      return { A, B, Q1: [A[0] + o, A[1]], Q2: [B[0] + o, B[1]] };
    }
    const span = Math.abs(B[0] - A[0]) * 0.45;
    return {
      A,
      B,
      Q1: [A[0] + (out(a) || Math.sign(B[0] - A[0])) * span, A[1]],
      Q2: [B[0] + (out(b) || Math.sign(A[0] - B[0])) * span, B[1]],
    };
  };

  // New steps fly across the map as they happen. The first load only draws trails.
  const keyOf = (s: Step) => `${s.kind}|${s.at}|${s.from}|${s.to}`;
  useEffect(() => {
    if (!seen.current) {
      seen.current = new Set(map.steps.map(keyOf));
      return;
    }
    const fresh = map.steps.filter((s) => !seen.current!.has(keyOf(s)));
    fresh.forEach((s) => seen.current!.add(keyOf(s)));
    const recent = fresh.filter((s) => Date.now() - Date.parse(s.at) < 5 * 60000);
    if (recent.length && replayAt === null && !reduce)
      setFlights((f) => [...f, ...recent.map((step, i) => ({ key: keyOf(step), step, start: performance.now() + i * 250 }))]);
  }, [map.steps]);

  // Catching up: the day's work since then, replayed in about ten seconds.
  const replaySteps = useMemo(
    () => (replayFrom ? map.steps.filter((s) => s.at > replayFrom) : []),
    [replayFrom, map.steps],
  );
  useEffect(() => {
    if (!replayFrom) return;
    // With motion reduced, catching up goes straight to its summary.
    if (reduce) {
      onReplayEnd();
      return;
    }
    const t0 = Date.parse(replayFrom);
    const span = Math.max(1, now - t0);
    const begin = performance.now();
    const launched = new Set<number>();
    let raf = 0;
    let landed: ReturnType<typeof setTimeout> | undefined;
    let shownAt = -1;
    const tick = () => {
      const f = Math.min(1, (performance.now() - begin) / REPLAY_MS);
      // The clock and the trails move in small steps; the squares move every frame on their own.
      const step = Math.floor(f * 80);
      if (step !== shownAt) {
        shownAt = step;
        const virtual = t0 + span * f;
        setReplayAt(virtual);
        const batch: Flight[] = [];
        replaySteps.forEach((s, i) => {
          if (!launched.has(i) && Date.parse(s.at) <= virtual) {
            launched.add(i);
            batch.push({ key: keyOf(s) + '|r', step: s, start: performance.now() });
          }
        });
        if (batch.length) setFlights((x) => [...x, ...batch]);
      }
      if (f < 1) raf = requestAnimationFrame(tick);
      // The summary waits for the last square to land.
      else landed = setTimeout(onReplayEnd, FLIGHT_MS);
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(landed);
      setReplayAt(null);
    };
  }, [replayFrom]);

  const upTo = replayAt !== null ? new Date(replayAt).toISOString() : null;
  const shown = upTo ? map.steps.filter((s) => s.at <= upTo) : map.steps;
  const story = follow ? (fullStory && fullStory.length ? fullStory : shown.filter((s) => s.rootId === follow)) : null;
  const inStory = story ? new Set(story.flatMap((s) => [s.from, s.to])) : null;
  const focus = hover || selected;
  const near = new Set<string>();
  if (focus)
    shown.forEach((s) => {
      if (s.from === focus || s.to === focus) near.add(s.from).add(s.to);
    });
  const dim = (id: string) => (inStory ? !inStory.has(id) : focus ? id !== focus && !near.has(id) : false);
  /** Anyone on the map can be pointed at, tabbed to and chosen, and says who they are. */
  const choosable = (id: string, label: string) => ({
    role: 'button',
    tabIndex: 0,
    'aria-label': label,
    'aria-pressed': selected === id,
    onMouseEnter: () => setHover(id),
    onMouseLeave: () => setHover(null),
    onFocus: () => setHover(id),
    onBlur: () => setHover(null),
    onClick: () => onSelect(selected === id ? null : id),
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onSelect(selected === id ? null : id);
      }
    },
  });

  // Worn paths: the more two have worked together today, the darker the line between them.
  const pairs = new Map<string, { a: string; b: string; n: number }>();
  for (const s of shown) {
    // Folded into teams, all the work between two teams wears one path.
    const a = folded ? teamOf.get(s.from) || s.from : s.from;
    const b = folded ? teamOf.get(s.to) || s.to : s.to;
    if (a === b) continue;
    const k = a < b ? `${a}|${b}` : `${b}|${a}`;
    const p = pairs.get(k) || { a: s.from, b: s.to, n: 0 };
    p.n++;
    pairs.set(k, p);
  }
  const waits = replayAt === null ? map.waits : [];
  const waitingFor = new Map(waits.map((w) => [w.employeeId, w]));
  const working = agents.filter((a) => a.state === 'working').length;
  const free = agents.filter((a) => a.state === 'idle').length;
  const insideTeam = (t: Team) =>
    shown.filter((s) => s.kind === 'handoff' && teamOf.get(s.from) === t.id && teamOf.get(s.to) === t.id).length;

  /** Each person with their name, and the small PERSON or PEOPLE caption above them. */
  const peopleBoxes: Box[] = [
    ...map.people.flatMap((p) => (L.at[p.id] ? personBoxes(L.at[p.id], p.you ? `${p.name} · you` : p.name) : [])),
    { x: L.center[0] - 32, y: (L.stacked ? 14 : L.center[1] - L.ring - 42) - 8, w: 64, h: 16 },
  ];

  // The line already joins the two; its label says what the line means and for how long.
  const waitLabels = (() => {
    // Agents folded into one team card share a line to the person: one label says how
    // many wait, and for how long the longest has.
    const shared = new Map<string, { w: (typeof waits)[number]; k: Curve; n: number; faded: boolean }>();
    for (const w of waits) {
      // Following one piece of work, only its own wait shows.
      if (follow && map.working[w.employeeId] !== follow) continue;
      const k = curve(w.employeeId, w.userId);
      if (!k) continue;
      const faded = !!focus && !inStory && w.employeeId !== focus && w.userId !== focus;
      const key = `${k.A.join()}|${k.B.join()}`;
      const line = shared.get(key);
      if (!line) shared.set(key, { w, k, n: 1, faded });
      else {
        line.n++;
        line.faded &&= faded;
        if (w.since && (!line.w.since || w.since < line.w.since)) line.w = w;
      }
    }
    const lines = [...shared.values()].map((l) => {
      const long = l.w.since ? minutes(now - Date.parse(l.w.since)) : '';
      const label = l.n > 1 ? `${l.n} waiting${long ? ' · ' + long : ''}` : `waiting${long ? ' ' + long : ''}`;
      // Crowded: a group keeps its count, one agent keeps its time; the dashed line says the rest.
      const short = l.n > 1 ? `${l.n} waiting` : long || undefined;
      return { ...l, label, short: short !== label ? short : undefined };
    });
    if (!lines.length) return [];
    const obstacles: Box[] = [
      ...peopleBoxes,
      ...L.cards.map((c) => ({ x: c.x, y: c.y, w: c.w, h: c.h })),
    ];
    const spots = placePills(
      lines.map((l) => ({ key: l.w.employeeId, text: l.label, short: l.short, at: (t: number) => cubic(l.k, t) })),
      obstacles,
      { w: W, h: L.H },
      L.stacked ? 0.35 : 0.5,
    );
    return lines.map((l) => ({ ...l, ...spots.get(l.w.employeeId)! }));
  })();

  // Following one piece of work: its steps in order, each with a place for its number.
  const storySteps = (() => {
    const steps = (story || []).flatMap((s, i) => {
      const k = curve(s.from, s.to);
      return k ? [{ s, k, n: i + 1 }] : [];
    });
    if (!steps.length) return [];
    const obstacles: Box[] = [
      ...peopleBoxes,
      ...waitLabels.map(({ text, at: [x, y] }) => {
        const { w, h } = pillSize(text);
        return { x: x - w / 2, y: y - h / 2, w, h };
      }),
      ...L.cards.flatMap((c) =>
        folded
          ? [{ x: c.x, y: c.y, w: c.w, h: c.h }]
          : [
              // The team's name and count, then each agent's face and name.
              { x: c.x, y: c.y + 8, w: c.w, h: 24 },
              ...c.team.members.map((a) => {
                const [x, y] = L.at[a.id];
                return c.side === 'left' ? { x: c.x, y: y - 12, w: x + 12 - c.x, h: 24 } : { x: x - 12, y: y - 12, w: c.x + c.w - x + 12, h: 24 };
              }),
            ],
      ),
    ];
    // Opposite ways along the same two ends are one line; folded, so are agents in one team.
    const line = (k: Curve) => [k.A.join(), k.B.join()].sort().join('|');
    const spots = placeMarkers(
      steps.map(({ k }) => ({ line: line(k), at: (t: number) => cubic(k, t) })),
      obstacles,
      { w: W, h: L.H },
    );
    return steps.map((x, i) => ({ ...x, at: spots[i] }));
  })();

  const pill = (text: string, [x, y]: Pt, solidPill = false) => {
    const w = text.length * 6.3 + 16;
    return (
      <g className={`map-pill${solidPill ? ' is-solid' : ''}`} pointerEvents="none">
        <rect x={x - w / 2} y={y - 10} width={w} height={20} rx={10} />
        <text x={x} y={y + 0.5}>
          {text}
        </text>
      </g>
    );
  };

  const aria = `${agents.length} agents in ${teams.length} ${teams.length === 1 ? 'team' : 'teams'}, ${working} at work${
    waits.length ? `, ${waits.length} waiting for a person` : ''
  }. ${shown.length} steps of work passed between people and agents in the last day.`;

  return (
    <div className={`org-map${follow ? ' is-following' : ''}`} ref={box}>
      <div className="org-map-bar">
        <span className="org-map-state">
          {replayAt !== null ? (
            <>
              <span className="org-map-replay-dot" aria-hidden="true" />
              Replaying · {clock(new Date(replayAt).toISOString())}
              <button className="quiet-button org-map-skip" onClick={onReplayEnd}>
                Skip to the summary
              </button>
            </>
          ) : (
            <>
              {working} working
              {waits.length ? ` · ${waits.length} waiting for a person` : ''}
              {` · ${free} free`}
            </>
          )}
        </span>
        {!narrow && !compact && (
          <div className="segmented org-map-zoom" role="group" aria-label="Show">
            <button
              className={zoom === 'everyone' ? 'active' : ''}
              aria-pressed={zoom === 'everyone'}
              title="Every agent, one row each"
              onClick={() => setZoom('everyone')}
            >
              Everyone
            </button>
            <button
              className={zoom === 'teams' ? 'active' : ''}
              aria-pressed={zoom === 'teams'}
              title="Each team as one card, with the work between teams"
              onClick={() => {
                setZoom('teams');
                onSelect(null);
              }}
            >
              Teams
            </button>
          </div>
        )}
      </div>
      <svg
        className="org-map-svg"
        viewBox={`0 0 ${W} ${L.H}`}
        role="group"
        aria-label={aria}
        onClick={(e) => {
          if (e.target === e.currentTarget) onSelect(null);
        }}
      >
        <g key={folded ? 'teams' : 'everyone'} className="map-layer">
        {/* The people sit together in the middle. */}
        {!L.stacked && <circle className="map-people-ring" cx={L.center[0]} cy={L.center[1]} r={L.ring + 34} />}
        <text className="map-people-label" x={L.center[0]} y={L.stacked ? 14 : L.center[1] - L.ring - 42}>
          {map.people.length === 1 ? 'PERSON' : 'PEOPLE'}
        </text>

        {L.cards.map((c) => {
          const at = c.team.members.filter((a) => a.state === 'working').length;
          const room = Math.max(6, Math.floor((c.w - (narrowCard(c.w) ? 28 : 110)) / 7.4));
          const fits = Math.max(1, Math.floor((c.w - 40) / 22));
          const faded = inStory && !c.team.members.some((a) => inStory.has(a.id));
          const inside = folded ? insideTeam(c.team) : 0;
          return (
            <g
              key={c.team.id}
              className={`map-card${faded ? ' is-dim' : ''}${folded ? ' is-folded' : ''}`}
              {...(folded && !compact
                ? {
                    role: 'button',
                    tabIndex: 0,
                    'aria-label': `${c.team.name}: ${at} of ${c.team.members.length} working. Open the team to see each agent.`,
                    onClick: () => setZoom('everyone'),
                    onKeyDown: (e: React.KeyboardEvent) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setZoom('everyone');
                      }
                    },
                  }
                : {})}
            >
              {folded && <title>{`${c.team.name}: open the team to see each agent`}</title>}
              <rect x={c.x} y={c.y} width={c.w} height={c.h} rx={10} />
              <text className="map-card-name" x={c.x + 14} y={c.y + 20}>
                {fit(c.team.name, room)}
              </text>
              {!narrowCard(c.w) && (
                <text className="map-card-count" x={c.x + c.w - 14} y={c.y + 20}>
                  {at} of {c.team.members.length} working
                </text>
              )}
              {folded && (
                <>
                  {c.team.members.slice(0, fits).map((a, i) => (
                    <g key={a.id} transform={`translate(${c.x + 14 + i * 22},${c.y + 32})`} className={`map-agent is-${a.state}`}>
                      <Avatar id={a.id} name={a.name} size={16} />
                    </g>
                  ))}
                  {c.team.members.length > fits && (
                    <text className="map-card-count is-start" x={c.x + 14 + fits * 22} y={c.y + 40}>
                      +{c.team.members.length - fits}
                    </text>
                  )}
                  <text className="map-card-count is-start" x={c.x + 14} y={c.y + 64}>
                    {narrowCard(c.w)
                      ? `${at} of ${c.team.members.length} working`
                      : inside
                        ? `${inside} hand-off${inside > 1 ? 's' : ''} inside the team today`
                        : ''}
                  </text>
                </>
              )}
            </g>
          );
        })}

        {/* Worn paths, or, when following one piece of work, just its path in order. */}
        {story
          ? storySteps.map(({ s, k, n }) => (
              <g key={'s' + n} className={`map-story${s.kind === 'wait' ? ' is-wait' : ''}`}>
                <path d={pathOf(k)} />
                <title>{sentence(s, name)}</title>
              </g>
            ))
          : [...pairs.values()].map((p) => {
              const k = curve(p.a, p.b);
              if (!k) return null;
              const lit = focus && (p.a === focus || p.b === focus);
              const opacity = focus ? (lit ? 0.6 : 0.05) : Math.min(0.4, 0.08 + p.n * 0.035);
              return (
                <path
                  key={p.a + p.b}
                  className="map-trail"
                  d={pathOf(k)}
                  style={{ opacity, strokeWidth: Math.min(3.2, 0.9 + p.n * 0.25) }}
                >
                  <title>{`${name(p.a)} and ${them(p.b)}: ${p.n} ${p.n === 1 ? 'step' : 'steps'} of work today`}</title>
                </path>
              );
            })}

        {/* Anyone waiting for a person: a dashed line to them, labeled with how long. */}
        {waits.map((w) => {
          // Following one piece of work, only its own wait shows.
          if (follow && map.working[w.employeeId] !== follow) return null;
          const k = curve(w.employeeId, w.userId);
          if (!k) return null;
          const faded = focus && !inStory && w.employeeId !== focus && w.userId !== focus;
          return (
            <g key={'w' + w.employeeId} className="map-wait" style={{ opacity: faded ? 0.15 : 1 }}>
              <path d={pathOf(k)}>
                <title>{`${name(w.employeeId)} is waiting for ${them(w.userId)}: ${w.title}`}</title>
              </path>
            </g>
          );
        })}

        {/* Everyone. */}
        {map.people.map((p) => {
          const [x, y] = L.at[p.id];
          const asking = waits.filter((w) => w.userId === p.id).length;
          return (
            <g
              key={p.id}
              className={`map-person${dim(p.id) ? ' is-dim' : ''}${selected === p.id ? ' is-selected' : ''}`}
              {...choosable(p.id, `${p.name}${p.you ? ' (you)' : ''}${asking ? ` · ${asking} waiting for ${p.you ? 'you' : 'them'}` : ''}`)}
            >
              <title>{`${p.name}${p.you ? ' (you)' : ''}${asking ? ` · ${asking} waiting for ${p.you ? 'you' : 'them'}` : ''}`}</title>
              <circle cx={x} cy={y} r={17} />
              <text className="map-person-initial" x={x} y={y + 0.5}>
                {p.name.slice(0, 1)}
              </text>
              {asking > 0 && (
                <g className="map-badge">
                  <rect x={x + 9} y={y - 21} width={16} height={16} rx={3} />
                  <text x={x + 17} y={y - 12.5}>
                    {asking}
                  </text>
                </g>
              )}
              <text className="map-person-name" x={x} y={y + 31}>
                {p.you ? `${p.name} · you` : p.name}
              </text>
            </g>
          );
        })}
        {!folded &&
          agents.map((a) => {
            const at = L.at[a.id];
            if (!at) return null;
            const [x, y] = at;
            const left = L.side[a.id] === 'left';
            const w = waitingFor.get(a.id);
            const card = L.cards.find((c) => c.team.members.includes(a))!;
            const room = Math.floor((card.w - 50) / 7);
            const doing =
              a.state === 'waiting'
                ? `waiting${w ? ` for ${them(w.userId)}: ${w.title}` : ' for a person'}`
                : a.state === 'working'
                  ? `working${a.now ? ` on ${a.now.text}` : ''}`
                  : 'free';
            return (
              <g
                key={a.id}
                className={`map-agent is-${a.state}${dim(a.id) ? ' is-dim' : ''}${selected === a.id ? ' is-selected' : ''}`}
                {...choosable(a.id, `${a.name}${a.role ? ` (${a.role})` : ''} is ${doing}`)}
              >
                <title>{`${a.name}${a.role ? ` (${a.role})` : ''} is ${doing}`}</title>
                <rect className="map-agent-hit" x={card.x + 4} y={y - ROW / 2} width={card.w - 8} height={ROW} rx={6} />
                {a.state !== 'idle' && <rect className="map-agent-ring" x={x - 12} y={y - 12} width={24} height={24} rx={6} />}
                <g transform={`translate(${x - 9},${y - 9})`}>
                  <Avatar id={a.id} name={a.name} size={18} />
                </g>
                <text className="map-agent-name" x={left ? x - 18 : x + 18} y={y + 0.5} textAnchor={left ? 'end' : 'start'}>
                  {fit(a.name, room)}
                </text>
              </g>
            );
          })}

        {/* The numbers go above every line, so no later step's line runs through one. */}
        {storySteps.map(({ s, n, at: [x, y] }) => (
          <g key={'n' + n} className="map-step">
            <circle cx={x} cy={y} r={MARKER_R} />
            <text x={x} y={y + 0.5}>
              {n}
            </text>
            <title>{sentence(s, name)}</title>
          </g>
        ))}

        {/* Waiting labels sit on top of everything, by their line but clear of anyone's name. */}
        {waitLabels.map(({ w, text, at, faded }) => (
          <g key={'p' + w.employeeId} style={{ opacity: faded ? 0.15 : 1 }}>
            {pill(text, at)}
          </g>
        ))}

        </g>
        <Flights
          flights={flights}
          curve={curve}
          follow={follow}
          name={name}
          onFollow={onFollow}
          onLanded={() =>
            setFlights((f) => {
              const t = performance.now();
              const left = f.filter((x) => t - x.start < FLIGHT_MS);
              return left.length === f.length ? f : left;
            })
          }
        />
        {!shown.length && !waits.length && !follow && (
          <text className="map-empty" x={L.center[0]} y={L.stacked ? L.H - 4 : L.center[1] + L.ring + 70}>
            {L.stacked ? 'Work between people and agents shows here.' : 'When people and agents hand work to each other, it shows here as it happens.'}
          </text>
        )}
      </svg>
    </div>
  );
}

/**
 * The squares moving between people and agents. They animate on their own, so the rest of
 * the map is drawn only when something it shows has changed.
 */
function Flights({
  flights,
  curve,
  follow,
  name,
  onFollow,
  onLanded,
}: {
  flights: Flight[];
  curve: (a: string, b: string) => Curve | null;
  follow: string | null;
  name: (id: string) => string;
  onFollow: (rootId: string) => void;
  onLanded: () => void;
}) {
  const [, frame] = useState(0);
  useEffect(() => {
    if (!flights.length) return;
    let raf = 0;
    const tick = () => {
      const t = performance.now();
      if (flights.some((f) => t - f.start < FLIGHT_MS)) {
        frame((n) => n + 1);
        raf = requestAnimationFrame(tick);
      } else onLanded();
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [flights]);
  const t = performance.now();
  return (
    <g className="map-flights">
      {flights.map((f) => {
        if (follow && f.step.rootId !== follow) return null;
        const k = curve(f.step.from, f.step.to);
        const p = (t - f.start) / FLIGHT_MS;
        if (!k || p < 0 || p > 1) return null;
        const [x, y] = cubic(k, p * p * (3 - 2 * p));
        return (
          <g
            key={f.key + f.start}
            className={`map-token${solid(f.step.kind) ? ' is-solid' : ''}`}
            onClick={() => onFollow(f.step.rootId)}
          >
            <title>{sentence(f.step, name)} · click to follow this piece of work</title>
            <rect x={x - 5} y={y - 5} width={10} height={10} rx={1.5} />
          </g>
        );
      })}
    </g>
  );
}

function useReducedMotion() {
  const query = '(prefers-reduced-motion: reduce)';
  const [reduce, setReduce] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query);
    const change = () => setReduce(m.matches);
    m.addEventListener('change', change);
    return () => m.removeEventListener('change', change);
  }, []);
  return reduce;
}

const narrowCard = (w: number) => w < 200;
const short = (n: string) => (n.length > 18 ? n.split(' ').slice(-2).join(' ') : n);
const fit = (n: string, max: number) => (n.length > max ? n.slice(0, max - 1) + '…' : n);

/** The last few things that happened, in words, each starting with the map's own mark. */
export function Captions({
  steps,
  name,
  now,
  stillWaiting,
  onFollow,
}: {
  steps: Step[];
  name: (id: string) => string;
  now: number;
  stillWaiting: (s: Step) => boolean;
  onFollow: (rootId: string) => void;
}) {
  if (!steps.length) return null;
  return (
    <ol className="org-captions" aria-label="Latest work">
      {steps.map((s, i) => (
        <li key={s.kind + s.at + s.from + s.to + i}>
          <button title="Follow this piece of work on the map" onClick={() => onFollow(s.rootId)}>
            <StepMark kind={s.kind} />
            <span className="org-caption-text">{sentence(s, name, stillWaiting(s))}</span>
            <time dateTime={s.at}>{ago(s.at, now)}</time>
          </button>
        </li>
      ))}
    </ol>
  );
}

export const ago = (iso: string, now: number) => {
  const m = Math.round((now - Date.parse(iso)) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : clock(iso);
};
