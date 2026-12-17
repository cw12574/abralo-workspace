import React, { useEffect, useId, useRef, useState } from 'react';
import { Check, ChevronDown, Plus, X } from 'lucide-react';
import { IdeaGlyph, ProjectGlyph, RepoGlyph } from './project-glyphs';
import type { Employee, ProviderInfo } from '../../../packages/contracts/src/index';
import { projectRole, type ProjectKind } from '../../../packages/contracts/src/project-roles';
import { api } from './api';
import { RepoPicker, prefetchRepos } from './repo-picker';
import { Avatar, Modal } from './primitives';
import './projects.css';

// Projects: a small team of agents sharing one folder and one set of notes.
// Every screen here keeps to two decisions at most: where the work is, and who works on it.

export type Project = {
  id: string;
  name: string;
  folder: string;
  repo: string;
  notes: string;
  colour: number;
  createdAt: string;
};
type Member = Employee & { projectId?: string };
export type Source = { type: 'folder'; path: string } | { type: 'repo'; name: string } | { type: 'none' };
type Suggestion = {
  name: string;
  folder?: string;
  /** The GitHub repository, read from the folder's checkout or the one chosen. */
  repo?: string;
  /** A checkout of the chosen repository already on this computer. */
  local?: string;
  /** Where a fresh copy will go when there isn't one. */
  destination?: string;
  /** Where a project started from scratch gets its folder. */
  projectsHome?: string;
  kind: ProjectKind;
  roles: { id: string; on: boolean }[];
};

const harnessNames: Record<string, string> = { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode' };

/** The provider new agents start with: the workspace default while it is signed in. */
export function startingHarness(providers: (ProviderInfo & { isDefault?: boolean })[]) {
  return (
    providers.find((p) => p.isDefault && p.authenticated)?.harness ||
    providers.find((p) => p.authenticated)?.harness ||
    providers.find((p) => p.isDefault)?.harness ||
    'codex'
  );
}

/** What the lead agent's composer holds when a project starts. Nothing is sent. */
export function starterFor(kind: ProjectKind) {
  return kind === 'idea'
    ? 'Here’s what I’d like us to make: '
    : kind === 'writing'
      ? 'Read through this project and tell me what’s here, what’s unfinished and what you’d do first.'
      : 'Have a look around this project and tell me how it’s put together, what state it’s in and what you’d do first.';
}

/** A project's mark: a drawn folder whose one pixel sits in a place of its own. */
export function ProjectMark({ project, size = 16, tile = false }: { project: Pick<Project, 'colour' | 'name'>; size?: number; tile?: boolean }) {
  const glyph = <ProjectGlyph seed={project.colour} size={size} className="project-mark" />;
  // In a header it sits on the same pale tile as an agent's portrait.
  return tile ? (
    <span className="project-tile" style={{ width: size + 12, height: size + 12 }} aria-hidden="true">
      {glyph}
    </span>
  ) : (
    glyph
  );
}

const memberActivity = (members: Member[], unread: (e: Member) => boolean) => ({
  working: members.filter((e) => e.working).length,
  unread: members.filter(unread).length,
});

/** One project in the sidebar: its name opens the project, the arrow folds the team away. */
export function ProjectGroup({
  project,
  members,
  selected,
  unread,
  onOpen,
  onAdd,
  children,
}: {
  project: Project;
  members: Member[];
  selected: boolean;
  unread: (e: Member) => boolean;
  onOpen: () => void;
  onAdd: () => void;
  children: React.ReactNode;
}) {
  const key = 'project-folded:' + project.id;
  const [folded, setFolded] = useState(() => localStorage.getItem(key) === '1');
  const listId = useId();
  const { working, unread: waiting } = memberActivity(members, unread);
  const fold = (next: boolean) => {
    setFolded(next);
    try {
      if (next) localStorage.setItem(key, '1');
      else localStorage.removeItem(key);
    } catch {}
  };
  return (
    <section
      className={`project-group${folded ? ' is-folded' : ''}`}
      aria-label={project.name}
      data-project-drop={project.id}
      data-project-name={project.name}
    >
      <div className="nav-item project-nav-item">
        <button
          className="project-fold"
          aria-label={folded ? `Show ${project.name} team` : `Hide ${project.name} team`}
          aria-expanded={!folded}
          aria-controls={listId}
          onClick={() => fold(!folded)}
        >
          <ChevronDown size={13} />
        </button>
        <button
          className={`nav-row project-row${selected ? ' selected' : ''}`}
          aria-current={selected ? 'page' : undefined}
          onClick={onOpen}
        >
          <ProjectMark project={project} />
          <span className="project-name">{project.name}</span>
          {folded && (working > 0 || waiting > 0) && (
            <span className="project-summary">
              {waiting > 0 ? <span className="unread-dot" aria-label={`${waiting} with news`} /> : `${working} working`}
            </span>
          )}
        </button>
        <button className="project-add" aria-label={`Add to ${project.name}`} title={`Add to ${project.name}`} onClick={onAdd}>
          <Plus size={14} />
        </button>
      </div>
      <div className="project-members" id={listId} hidden={folded}>
        {members.length ? children : <p className="project-empty-team">No agents yet</p>}
      </div>
    </section>
  );
}

/** Step one, in setup and in "New project": where the work is. */
export function SourcePicker({
  source,
  onSource,
  fail,
  compact = false,
  suggestion = null,
}: {
  source: Source | null;
  onSource: (source: Source) => void;
  fail: (message: string) => void;
  compact?: boolean;
  /** What Abralo worked out about the choice: its repository, or where its files will be. */
  suggestion?: Suggestion | null;
}) {
  const [picking, setPicking] = useState(false);
  const [repo, setRepo] = useState(source?.type === 'repo' ? source.name : '');
  // Your repositories load in the background, so choosing GitHub shows them at once.
  useEffect(() => void prefetchRepos(), []);
  async function pick() {
    if (picking) return;
    setPicking(true);
    try {
      const picked = await api('/folders/pick', {});
      if (!picked.cancelled && picked.path) onSource({ type: 'folder', path: picked.path });
    } catch (e: any) {
      fail(e.message);
    } finally {
      setPicking(false);
    }
  }
  const options: { type: Source['type']; icon: React.ReactNode; title: string; hint: string }[] = [
    // A folder that is a git checkout brings its GitHub repository with it, so these
    // are where the work is now, not two kinds of project.
    { type: 'folder', icon: <ProjectGlyph seed={1} size={22} />, title: 'A folder', hint: 'On this computer' },
    { type: 'repo', icon: <RepoGlyph size={22} />, title: 'From GitHub', hint: 'Not on this computer yet' },
    { type: 'none', icon: <IdeaGlyph size={22} />, title: 'Nothing yet', hint: 'Start from an idea' },
  ];
  return (
    <div className={`source-picker${compact ? ' is-compact' : ''}`}>
      <div className="source-options" role="radiogroup" aria-label="Where the work is">
        {options.map((o) => (
          <button
            key={o.type}
            type="button"
            role="radio"
            aria-checked={source?.type === o.type}
            className="source-option"
            disabled={picking}
            onClick={() => {
              if (o.type === 'folder') void pick();
              else if (o.type === 'repo') {
                onSource({ type: 'repo', name: repo });
              } else onSource({ type: 'none' });
            }}
          >
            <span className="source-icon">{o.icon}</span>
            <strong>{o.title}</strong>
            <small>{o.type === 'folder' && picking ? 'Choosing…' : o.hint}</small>
          </button>
        ))}
      </div>
      {source?.type === 'folder' && (
        <p className="source-chosen">
          <ProjectGlyph seed={1} size={14} />
          <span title={source.path}>{source.path}</span>
          <button type="button" className="quiet-button" onClick={() => void pick()} disabled={picking}>
            Change
          </button>
        </p>
      )}
      {source?.type === 'folder' && suggestion?.repo && (
        <p className="source-detail">
          <RepoGlyph size={13} />
          <span>
            Linked to <strong>{suggestion.repo}</strong> on GitHub
          </span>
        </p>
      )}
      {source?.type === 'repo' && (
        <RepoPicker
          value={repo}
          onChange={(name) => {
            setRepo(name);
            onSource({ type: 'repo', name });
          }}
        />
      )}
      {source?.type === 'repo' && source.name && suggestion?.repo && (suggestion.local || suggestion.destination) && (
        <p className="source-detail">
          <ProjectGlyph seed={1} size={13} />
          {suggestion.local ? (
            <span title={suggestion.local}>
              Already on this computer, in <strong>{suggestion.local}</strong>. The team will work there.
            </span>
          ) : (
            <span title={suggestion.destination}>
              Abralo will download it to <strong>{suggestion.destination}</strong>
            </span>
          )}
        </p>
      )}
    </div>
  );
}

/**
 * Starting from scratch still gives the team one folder, which the person can see:
 * named here, with a way to use a folder of their own instead.
 */
export function NewFolderLine({
  suggestion,
  name,
  onSource,
  fail,
}: {
  suggestion: Suggestion | null;
  name: string;
  onSource: (source: Source) => void;
  fail: (message: string) => void;
}) {
  const [picking, setPicking] = useState(false);
  if (!suggestion?.projectsHome) return null;
  const home = suggestion.projectsHome;
  const sep = home.includes('\\') ? '\\' : '/';
  const folder = home + sep + (name.trim().replace(/[<>:"/\\|?*]+/g, ' ').trim() || '…');
  return (
    <p className="source-detail">
      <ProjectGlyph seed={1} size={13} />
      <span title={folder}>
        The team will share a new folder, <strong>{folder}</strong>
      </span>
      <button
        type="button"
        className="quiet-button"
        disabled={picking}
        onClick={async () => {
          setPicking(true);
          try {
            const picked = await api('/folders/pick', {});
            if (!picked.cancelled && picked.path) onSource({ type: 'folder', path: picked.path });
          } catch (e: any) {
            fail(e.message);
          } finally {
            setPicking(false);
          }
        }}
      >
        {picking ? 'Choosing…' : 'Change'}
      </button>
    </p>
  );
}

/** Asks the service what kind of folder this is, so the right roles start ticked. */
export function useSuggestion(source: Source | null) {
  const [suggestion, setSuggestion] = useState<Suggestion | null>(null);
  const [error, setError] = useState('');
  const ready = !!source && (source.type !== 'repo' || /\S+\/\S+/.test(source.name));
  const keyOf = source ? JSON.stringify(source) : '';
  useEffect(() => {
    if (!ready) {
      setSuggestion(null);
      return;
    }
    let live = true;
    const timer = setTimeout(
      () =>
        void api('/projects/suggest', { source })
          .then((s) => {
            if (!live) return;
            setSuggestion(s);
            setError('');
          })
          .catch((e) => live && (setSuggestion(null), setError(e.message))),
      source!.type === 'repo' ? 350 : 0,
    );
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [keyOf]);
  return { suggestion, error, ready };
}

/** Step two: tick the roles to create, and optionally bring agents you already have. */
export function TeamPicker({
  name,
  roles,
  onRoles,
  movable = [],
  move = [],
  onMove,
}: {
  name: string;
  roles: { id: string; on: boolean }[];
  onRoles: (roles: { id: string; on: boolean }[]) => void;
  movable?: Member[];
  move?: string[];
  onMove?: (ids: string[]) => void;
}) {
  const label = name.trim() || 'Project';
  return (
    <div className="team-picker ui-stack">
      <fieldset className="team-roles" aria-label="New agents">
        {roles.map((r) => {
          const role = projectRole(r.id);
          if (!role) return null;
          return (
            <label key={r.id} className={`team-role${r.on ? ' is-on' : ''}`}>
              <input
                type="checkbox"
                checked={r.on}
                onChange={(e) => onRoles(roles.map((x) => (x.id === r.id ? { ...x, on: e.target.checked } : x)))}
              />
              <Avatar id={`${label} ${role.label}`} name={`${label} ${role.label}`} size={28} />
              <span>
                <strong>
                  {label} {role.label}
                </strong>
                <small>{role.summary}</small>
              </span>
              <span className="team-tick" aria-hidden="true">
                {r.on && <Check size={14} />}
              </span>
            </label>
          );
        })}
      </fieldset>
      {movable.length > 0 && onMove && (
        <details className="team-existing" open={move.length > 0 || undefined}>
          <summary>Bring agents you already have</summary>
          <fieldset aria-label="Agents you already have">
            {movable.map((e) => (
              <label key={e.id} className={`team-role is-existing${move.includes(e.id) ? ' is-on' : ''}`}>
                <input
                  type="checkbox"
                  checked={move.includes(e.id)}
                  onChange={(ev) => onMove(ev.target.checked ? [...move, e.id] : move.filter((id) => id !== e.id))}
                />
                <Avatar id={e.id} name={e.name} size={28} />
                <span>
                  <strong>{e.name}</strong>
                  <small>{e.projectId ? 'Moves from its current project' : e.role || 'Agent'}</small>
                </span>
                <span className="team-tick" aria-hidden="true">
                  {move.includes(e.id) && <Check size={14} />}
                </span>
              </label>
            ))}
          </fieldset>
        </details>
      )}
    </div>
  );
}

/** "New project": where the work is, then who works on it. */
export function NewProject({
  providers,
  employees,
  projects,
  onClose,
  onCreated,
}: {
  providers: ProviderInfo[];
  employees: Member[];
  projects: Project[];
  onClose: () => void;
  onCreated: (result: { project: Project; open: string | null }) => Promise<void>;
}) {
  const [step, setStep] = useState<1 | 2>(1);
  const [source, setSource] = useState<Source | null>(null);
  const [name, setName] = useState('');
  const [named, setNamed] = useState(false);
  const [roles, setRoles] = useState<{ id: string; on: boolean }[]>([]);
  const [move, setMove] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { suggestion, error: suggestError } = useSuggestion(source);
  useEffect(() => {
    // A repository that can't be opened leaves no name behind from the one before.
    if (!suggestion) return void (!named && setName(''));
    if (!named && suggestion.name) setName(suggestion.name);
    setRoles(suggestion.roles);
  }, [suggestion]);
  const harness = startingHarness(providers);
  const signedIn = providers.some((p) => p.harness === harness && p.authenticated);
  const picked = roles.filter((r) => r.on).length + move.length;
  const canContinue = !!source && !!suggestion && !!name.trim();
  const movable = employees.filter((e) => !e.remote);
  const duplicate = projects.some((p) => p.name.toLowerCase() === name.trim().toLowerCase());

  async function create() {
    setBusy(true);
    setError('');
    try {
      const result = await api('/projects', {
        name: name.trim(),
        source,
        roles: roles.filter((r) => r.on).map((r) => r.id),
        move,
        harness,
      });
      const lead = result.team.find((e: Member) => !move.includes(e.id)) || result.team[0];
      if (lead && !move.includes(lead.id))
        await api(`/conversations/${lead.dmId}/draft`, { text: starterFor(suggestion!.kind), attachments: [] }, 'PUT').catch(
          () => {},
        );
      await onCreated({ project: result.project, open: lead && !move.includes(lead.id) ? lead.dmId : null });
    } catch (e: any) {
      setError(e.message || 'Could not create the project. Please try again.');
      setBusy(false);
    }
  }

  return (
    <Modal title="New project" onClose={onClose} busy={busy} className="add-employee-dialog new-project-dialog">
      <div className="add-employee-body">
        {step === 1 ? (
          <div className="ui-stack">
            <p className="dialog-lede">Where’s the work? Every agent on the team will use it.</p>
            <SourcePicker source={source} onSource={setSource} fail={setError} suggestion={suggestion} />
            {source && (source.type !== 'repo' || source.name) && (
              <label className="ui-field">
                Project name
                <input
                  value={name}
                  placeholder={source.type === 'none' ? 'What are you making?' : ''}
                  maxLength={60}
                  autoFocus={source.type === 'none'}
                  onChange={(e) => {
                    setName(e.target.value);
                    setNamed(true);
                  }}
                />
                {duplicate && <span className="caption">You already have a project with this name.</span>}
              </label>
            )}
            {source?.type === 'none' && <NewFolderLine suggestion={suggestion} name={name} onSource={setSource} fail={setError} />}
          </div>
        ) : (
          <div className="ui-stack">
            <p className="dialog-lede">
              Who’s on the {name.trim()} team? Each agent starts with the folder and the project notes.
            </p>
            <TeamPicker name={name} roles={roles} onRoles={setRoles} movable={movable} move={move} onMove={setMove} />
            <p className="caption">
              {roles.some((r) => r.on)
                ? `New agents use ${harnessNames[harness]}${signedIn ? '' : ', which isn’t signed in yet'}. You can change anything later.`
                : 'You can add agents later from the project page.'}
            </p>
          </div>
        )}
        {(error || suggestError) && (
          <p role="alert" className="error">
            {error || suggestError}
          </p>
        )}
      </div>
      <footer className="add-employee-footer ui-actions">
        <span className="dialog-steps" aria-hidden="true">
          <span className={step === 1 ? 'is-current' : ''} />
          <span className={step === 2 ? 'is-current' : ''} />
        </span>
        {step === 1 ? (
          <>
            <button type="button" className="secondary" onClick={onClose}>
              Cancel
            </button>
            <button type="button" className="primary" disabled={!canContinue} onClick={() => setStep(2)}>
              Next
            </button>
          </>
        ) : (
          <>
            <button type="button" className="secondary" disabled={busy} onClick={() => setStep(1)}>
              Back
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !picked || (roles.some((r) => r.on) && !signedIn)}
              onClick={() => void create()}
            >
              {busy ? (source?.type === 'repo' && !suggestion?.local ? 'Downloading…' : 'Creating…') : 'Create project'}
            </button>
          </>
        )}
      </footer>
    </Modal>
  );
}

/** The project's own page: its notes, its team and where its files are. */
export function ProjectView({
  project,
  employees,
  providers,
  unread,
  onOpenAgent,
  onChanged,
  onRemoved,
  fail,
  startAdding = false,
  map = null,
}: {
  project: Project;
  /** The team on the organization map, shown under the team list. */
  map?: React.ReactNode;
  startAdding?: boolean;
  employees: Member[];
  providers: ProviderInfo[];
  unread: (e: Member) => boolean;
  onOpenAgent: (dmId: string) => void;
  onChanged: () => Promise<void>;
  onRemoved: () => void;
  fail: (message: string) => void;
}) {
  const team = employees.filter((e) => e.projectId === project.id);
  const others = employees.filter((e) => e.projectId !== project.id && !e.remote);
  const [notes, setNotes] = useState(project.notes);
  const [saved, setSaved] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [adding, setAdding] = useState(startAdding);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [busy, setBusy] = useState('');
  const pending = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastSent = useRef(project.notes);
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const notesHint = useId();

  // Another device changed the notes: show them unless this one is mid-edit.
  useEffect(() => {
    if (project.notes !== lastSent.current && document.activeElement !== notesRef.current) {
      setNotes(project.notes);
      lastSent.current = project.notes;
    }
  }, [project.notes]);
  useEffect(() => {
    const area = notesRef.current;
    if (!area) return;
    area.style.height = 'auto';
    area.style.height = Math.max(132, area.scrollHeight + 2) + 'px';
  }, [notes]);
  useEffect(() => () => clearTimeout(pending.current), []);

  const saveNotes = (text: string) => {
    clearTimeout(pending.current);
    setSaved('saving');
    pending.current = setTimeout(async () => {
      try {
        lastSent.current = text;
        await api(`/projects/${project.id}`, { notes: text }, 'PATCH');
        setSaved('saved');
      } catch (e: any) {
        setSaved('idle');
        fail(e.message);
      }
    }, 600);
  };

  async function run(label: string, action: () => Promise<unknown>) {
    setBusy(label);
    try {
      await action();
      await onChanged();
    } catch (e: any) {
      fail(e.message);
    } finally {
      setBusy('');
    }
  }
  const missingRoles = ['engineer', 'tester', 'designer', 'writer', 'editor', 'researcher'].filter(
    (id) => !team.some((e) => e.name === `${project.name} ${projectRole(id)!.label}`),
  );
  const harness = startingHarness(providers);
  const signedIn = providers.some((p) => p.harness === harness && p.authenticated);

  return (
    <div className="project-view">
      <div className="project-page">
        <section className="project-section" aria-labelledby={notesHint + '-h'}>
          <div className="project-section-head">
            <h2 id={notesHint + '-h'}>Notes</h2>
            <span className="caption" role="status">
              {saved === 'saving' ? 'Saving…' : saved === 'saved' ? 'Saved' : ''}
            </span>
          </div>
          <p className="caption" id={notesHint}>
            Every agent on {project.name} reads these before each task.
          </p>
          <textarea
            ref={notesRef}
            className="project-notes"
            aria-labelledby={notesHint + '-h'}
            aria-describedby={notesHint}
            value={notes}
            maxLength={20000}
            placeholder={'What this project is, what matters right now, and anything the team should always or never do.\n\nFor example: “Keep it simple. Ask before adding a dependency. Nothing ships without my yes.”'}
            onChange={(e) => {
              setNotes(e.target.value);
              saveNotes(e.target.value);
            }}
          />
        </section>

        <section className="project-section" aria-labelledby={notesHint + '-t'}>
          <div className="project-section-head">
            <h2 id={notesHint + '-t'}>Team</h2>
            <button className="quiet-button" aria-expanded={adding} onClick={() => setAdding(!adding)}>
              {adding ? <X size={14} /> : <Plus size={14} />}
              {adding ? 'Done' : 'Add'}
            </button>
          </div>
          <ul className="project-team">
            {team.map((e) => (
              <li key={e.id} className="project-member">
                <button className="project-member-open" onClick={() => onOpenAgent(e.dmId)}>
                  <span className={`agent-avatar${e.working ? ' is-working' : ''}`}>
                    <Avatar id={e.id} name={e.name} size={30} />
                  </span>
                  <span className="project-member-text">
                    <strong>{e.name}</strong>
                    <small>{e.working ? 'Working now' : e.role || harnessNames[e.harness]}</small>
                  </span>
                  {unread(e) && <span className="unread-dot" aria-label="New activity" />}
                </button>
                <button
                  className="quiet-button project-member-remove"
                  disabled={!!busy}
                  title={`Take ${e.name} off ${project.name}. The agent and its conversation are kept.`}
                  onClick={() => run('remove:' + e.id, () => api(`/employees/${e.id}/project`, { projectId: null }, 'PUT'))}
                >
                  Remove
                </button>
              </li>
            ))}
            {!team.length && <li className="project-team-empty">No agents on this project yet.</li>}
          </ul>
          {adding && (
            <div className="project-add-panel ui-stack">
              {missingRoles.length > 0 && (
                <div className="ui-stack">
                  <span className="project-add-label">New agent</span>
                  <div className="project-add-roles">
                    {missingRoles.map((id) => {
                      const role = projectRole(id)!;
                      return (
                        <button
                          key={id}
                          className="secondary"
                          disabled={!!busy || !signedIn}
                          title={role.summary}
                          onClick={() =>
                            run('role:' + id, async () => {
                              const created = await api('/employees', {
                                name: `${project.name} ${role.label}`,
                                role: role.summary,
                                instructions: role.instructions,
                                harness,
                              });
                              await api(`/employees/${created.id}/project`, { projectId: project.id }, 'PUT');
                            })
                          }
                        >
                          <Plus size={13} />
                          {busy === 'role:' + id ? 'Adding…' : role.label}
                        </button>
                      );
                    })}
                  </div>
                  {!signedIn && <p className="caption">Sign in to {harnessNames[harness]} to add new agents.</p>}
                </div>
              )}
              {others.length > 0 && (
                <div className="ui-stack">
                  <span className="project-add-label">Move an agent you already have</span>
                  <div className="project-add-existing">
                    {others.map((e) => (
                      <button
                        key={e.id}
                        className="project-add-agent"
                        disabled={!!busy}
                        onClick={() => run('move:' + e.id, () => api(`/employees/${e.id}/project`, { projectId: project.id }, 'PUT'))}
                      >
                        <Avatar id={e.id} name={e.name} size={22} />
                        <span>{e.name}</span>
                        <Plus size={13} />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </section>

        {map}

        <section className="project-section project-where">
          <div className="project-section-head">
            <h2>Files</h2>
          </div>
          {project.folder ? (
            <p className="project-folder">
              {project.repo ? <RepoGlyph size={16} /> : <ProjectGlyph seed={project.colour} size={16} />}
              <span>
                <strong>{project.repo || project.folder.split(/[\\/]/).pop()}</strong>
                <small title={project.folder}>{project.folder}</small>
              </span>
            </p>
          ) : (
            <p className="caption">
              This project has no folder. Agents work in their own space until you give one a folder from its composer.
            </p>
          )}
          <p className="caption">Agents with a folder of their own keep it. Teammates can hand work to each other.</p>
        </section>

        <footer className="project-danger">
          {confirmRemove ? (
            <div className="ui-actions">
              <span>Remove {project.name}? Its agents and their conversations are kept.</span>
              <button className="secondary" onClick={() => setConfirmRemove(false)}>
                Keep
              </button>
              <button
                className="danger-button"
                disabled={!!busy}
                onClick={() =>
                  run('delete', async () => {
                    await api(`/projects/${project.id}`, {}, 'DELETE');
                    onRemoved();
                  })
                }
              >
                Remove project
              </button>
            </div>
          ) : (
            <button className="quiet-button" onClick={() => setConfirmRemove(true)}>
              Remove project…
            </button>
          )}
        </footer>
      </div>
    </div>
  );
}

/** The project's name in its page header; click to rename. */
export function ProjectTitle({ project, team, fail, onChanged }: { project: Project; team: number; fail: (m: string) => void; onChanged: () => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(project.name);
  useEffect(() => setValue(project.name), [project.name]);
  const commit = async () => {
    setEditing(false);
    const name = value.trim();
    if (!name || name === project.name) return setValue(project.name);
    try {
      await api(`/projects/${project.id}`, { name }, 'PATCH');
      await onChanged();
    } catch (e: any) {
      setValue(project.name);
      fail(e.message);
    }
  };
  return (
    <div className="project-title">
      <ProjectMark project={project} size={22} tile />
      <div>
        {editing ? (
          <input
            className="project-title-input"
            aria-label="Project name"
            autoFocus
            value={value}
            maxLength={60}
            onChange={(e) => setValue(e.target.value)}
            onBlur={() => void commit()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') {
                setValue(project.name);
                setEditing(false);
              }
            }}
          />
        ) : (
          <h1>
            <button className="project-title-button" title="Rename project" onClick={() => setEditing(true)}>
              {project.name}
            </button>
          </h1>
        )}
        <p>
          {team === 1 ? '1 agent' : `${team} agents`}
          {project.repo ? ` · ${project.repo}` : project.folder ? ` · ${project.folder.split(/[\\/]/).pop()}` : ''}
        </p>
      </div>
    </div>
  );
}
