import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { CornerDownLeft, Lock, RotateCw, Search } from 'lucide-react';
import { RepoGlyph } from './project-glyphs';
import { api } from './api';

// Choosing a GitHub repository: your own repositories, most recently worked on first,
// filtered as you type. A pasted link or owner/name works too, for anything not listed.

type Repo = { name: string; private: boolean; pushedAt: string; description: string };
type RepoList = { state: 'ready'; account: string; repos: Repo[] } | { state: 'unavailable' } | { state: 'loading' };

let request: Promise<RepoList> | null = null;
/** Starts fetching before the list is shown, so it is usually ready on first sight. */
export function prefetchRepos(refresh = false) {
  if (!request || refresh)
    request = api('/github/repos' + (refresh ? '?refresh=1' : '')).catch(() => {
      request = null;
      return { state: 'unavailable' } as RepoList;
    });
  return request;
}

/** owner/name from anything a person might paste, or null. Mirrors the service's check. */
export function repoName(input: string) {
  const m = input
    .trim()
    .match(
      /^(?:https?:\/\/(?:www\.)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:|github\.com\/)?([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i,
    );
  if (!m || /^\.+$/.test(m[2])) return null;
  // A link to a page inside the repository (…/tree/main) still names the repository.
  return `${m[1]}/${m[2]}`;
}

export function ago(iso: string, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, (now - t) / 1000);
  if (s < 60) return 'just now';
  const units: [number, string][] = [
    [60, 'm'],
    [3600, 'h'],
    [86400, 'd'],
    [86400 * 30, 'mo'],
    [86400 * 365, 'y'],
  ];
  let label = '';
  for (const [size, unit] of units) if (s >= size) label = `${Math.floor(s / size)}${unit} ago`;
  return label;
}

export function filterRepos(repos: Repo[], query: string) {
  const named = repoName(query);
  if (named) {
    const exact = repos.filter((r) => r.name.toLowerCase() === named.toLowerCase());
    if (exact.length) return exact;
  }
  const words = query.toLowerCase().split(/[\s/]+/).filter(Boolean);
  if (!words.length) return repos;
  return repos.filter((r) => {
    const hay = (r.name + ' ' + r.description).toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

export function RepoPicker({ value, onChange }: { value: string; onChange: (name: string) => void }) {
  const [list, setList] = useState<RepoList>({ state: 'loading' });
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState(!!value);
  const [active, setActive] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const id = useId();

  useEffect(() => {
    let live = true;
    void prefetchRepos().then((l) => live && setList(l));
    return () => {
      live = false;
    };
  }, []);

  const repos = list.state === 'ready' ? list.repos : [];
  const shown = useMemo(() => filterRepos(repos, query), [repos, query]);
  const typed = repoName(query);
  // Something pasted or typed that isn't in the list: offer it as its own row.
  const extra = typed && !repos.some((r) => r.name.toLowerCase() === typed.toLowerCase()) ? typed : null;
  const rows: { name: string; repo?: Repo }[] = [
    ...(extra ? [{ name: extra }] : []),
    ...shown.slice(0, 100).map((r) => ({ name: r.name, repo: r })),
  ];
  useEffect(() => setActive(0), [query, list.state]);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const choose = (name: string) => {
    setChosen(true);
    setQuery('');
    onChange(name);
  };
  const change = () => {
    setChosen(false);
    onChange('');
    requestAnimationFrame(() => input.current?.focus());
  };
  const refresh = async () => {
    setRefreshing(true);
    setList(await prefetchRepos(true));
    setRefreshing(false);
  };

  if (chosen && value) {
    const repo = repos.find((r) => r.name.toLowerCase() === value.toLowerCase());
    return (
      <p className="source-chosen repo-chosen">
        <RepoGlyph size={14} />
        <span title={value}>{value}</span>
        {repo?.private && <Lock size={12} className="repo-lock" aria-label="Private" />}
        <button type="button" className="quiet-button" onClick={change}>
          Change
        </button>
      </p>
    );
  }

  const listed = list.state === 'ready';
  const open = rows.length > 0 || list.state === 'loading' || listed;
  const optionId = (i: number) => `${id}-option-${i}`;
  return (
    <div className="repo-picker">
      <div className="repo-search">
        <Search size={14} aria-hidden="true" />
        <input
          ref={input}
          autoFocus
          role="combobox"
          aria-label="Repository"
          aria-expanded={open}
          aria-controls={id + '-list'}
          aria-autocomplete="list"
          aria-activedescendant={rows[active] ? optionId(active) : undefined}
          value={query}
          placeholder={listed ? 'Search your repositories, or paste a link' : 'Paste a GitHub link, or type owner/name'}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' && rows.length) {
              e.preventDefault();
              setActive((a) => Math.min(rows.length - 1, a + 1));
            } else if (e.key === 'ArrowUp' && rows.length) {
              e.preventDefault();
              setActive((a) => Math.max(0, a - 1));
            } else if (e.key === 'Enter') {
              e.preventDefault();
              if (rows[active]) choose(rows[active].name);
            } else if (e.key === 'Escape' && query) {
              e.preventDefault();
              e.stopPropagation();
              setQuery('');
            }
          }}
        />
      </div>
      {list.state === 'loading' && !extra ? (
        <ul className="repo-list is-loading" aria-label="Loading your repositories">
          {[0, 1, 2, 3].map((i) => (
            <li key={i} className="repo-skeleton">
              <span />
              <span />
            </li>
          ))}
        </ul>
      ) : (
        open && (
          <ul ref={listRef} className="repo-list" id={id + '-list'} role="listbox" aria-label="Your repositories">
            {rows.map((row, i) => {
              const [owner, name] = row.name.split('/');
              return (
                <li
                  key={row.name + (row.repo ? '' : ':typed')}
                  id={optionId(i)}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  className={`repo-row${i === active ? ' is-active' : ''}`}
                  onMouseMove={() => i !== active && setActive(i)}
                  // Keep focus in the search box while choosing.
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(row.name)}
                >
                  <RepoGlyph size={16} />
                  <span className="repo-text">
                    <strong>
                      {name}
                      {row.repo?.private && <Lock size={11} className="repo-lock" aria-label="Private" />}
                    </strong>
                    <small>
                      {row.repo ? (
                        <>
                          {owner}
                          {row.repo.description && <> · {row.repo.description}</>}
                        </>
                      ) : (
                        `Use ${row.name}`
                      )}
                    </small>
                  </span>
                  <span className="repo-meta">
                    {row.repo && ago(row.repo.pushedAt)}
                    {i === active && (query || !row.repo) && <CornerDownLeft size={13} aria-hidden="true" />}
                  </span>
                </li>
              );
            })}
            {listed && !rows.length && (
              <li className="repo-empty" role="presentation">
                {repos.length ? <>No repositories match “{query.trim()}”.</> : 'No repositories on this GitHub account yet.'}
              </li>
            )}
          </ul>
        )
      )}
      {list.state === 'ready' && (
        <p className="repo-footer caption">
          <span>
            Signed in to GitHub as <strong>{list.account}</strong>. Missing one? Paste its link.
          </span>
          <button
            type="button"
            className="quiet-button repo-refresh"
            onClick={() => void refresh()}
            disabled={refreshing}
            aria-label="Refresh repositories"
            title="Refresh repositories"
          >
            <RotateCw size={12} className={refreshing ? 'is-spinning' : ''} />
          </button>
        </p>
      )}
    </div>
  );
}
