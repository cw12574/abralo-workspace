import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../apps/service/src/store.js';
import { createApp } from '../apps/service/src/app.js';
import { GitHubRepos, parseRepos } from '../apps/service/src/github-repos.js';
import { ago, filterRepos, repoName } from '../apps/web/src/repo-picker.js';

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const line = (n: string, t: string, p = false, d = '') => JSON.stringify({ n, p, t, d });
const listing = [
  line('chris/old-thing', '2025-01-01T00:00:00Z'),
  line('chris/strava-coach', '2026-12-08T20:00:00Z', true, 'Training load'),
  line('acme/website', '2026-12-01T00:00:00Z'),
  line('chris/strava-coach', '2026-12-08T20:00:00Z', true), // listed twice by GitHub
  line('not a repo', '2026-12-08T00:00:00Z'),
  '{broken',
].join('\n');

function fakeGh(calls: string[][], { failFirst = false } = {}) {
  return async (file: string, args: string[]) => {
    calls.push([file, ...args]);
    if (failFirst && file === 'gh') throw new Error('not found');
    if (args[1] === 'user') return 'chris\n';
    return listing;
  };
}

it('reads repositories newest first, once each, ignoring anything malformed', () => {
  const repos = parseRepos(listing);
  expect(repos.map((r) => r.name)).toEqual(['chris/strava-coach', 'acme/website', 'chris/old-thing']);
  expect(repos[0]).toMatchObject({ private: true, description: 'Training load' });
});

it('lists through the GitHub CLI, falls back to other install places, and caches', async () => {
  const calls: string[][] = [];
  const github = new GitHubRepos(fakeGh(calls, { failFirst: true }), () => ['gh', 'C:/gh.exe']);
  const first = await github.list();
  expect(first).toMatchObject({ state: 'ready', account: 'chris' });
  expect(first.state === 'ready' && first.repos).toHaveLength(3);
  // Never asks GitHub to prompt: the request is read-only and archived repositories are left out.
  expect(calls.find((c) => c.includes('--paginate'))!.join(' ')).toContain('select(.archived | not)');
  const before = calls.length;
  await github.list();
  expect(calls.length).toBe(before);
  await github.list(true);
  expect(calls.length).toBeGreaterThan(before);
  expect(calls.slice(before).every((c) => c[0] === 'C:/gh.exe')).toBe(true);
  expect(github.knows('https://github.com/Chris/Strava-Coach')).toBe(true);
  expect(github.knows('someone/else')).toBe(false);
});

it('says the list is unavailable when GitHub is not signed in here', async () => {
  const github = new GitHubRepos(async () => {
    throw new Error('not logged in');
  }, () => ['gh']);
  expect(await github.list()).toEqual({ state: 'unavailable' });
  expect(github.knows('chris/strava-coach')).toBe(false);
});

it('serves the list to the owner and skips the access check for a listed repository', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'abralo-github-'));
  roots.push(dir);
  const store = new Store(dir);
  const owner = store.createOwner('Owner');
  const token = store.newSession(owner.id);
  const { app } = await createApp(store, { github: new GitHubRepos(fakeGh([]), () => ['gh']) });
  const call = (method: string, url: string, payload?: unknown, cookie = 'workspace=' + token) =>
    app.inject({ method: method as any, url, payload: payload as any, headers: { host: '127.0.0.1', cookie, 'x-workspace-request': '1' } });
  expect((await call('GET', '/api/github/repos', undefined, '')).statusCode).toBe(401);
  const listed = await call('GET', '/api/github/repos');
  expect(listed.json()).toMatchObject({ state: 'ready', account: 'chris', repos: [{ name: 'chris/strava-coach' }, {}, {}] });
  // Known from the list: answered straight away, without reaching out to GitHub.
  const suggestion = await call('POST', '/api/projects/suggest', { source: { type: 'repo', name: 'chris/strava-coach' } });
  expect(suggestion.statusCode).toBe(200);
  expect(suggestion.json()).toMatchObject({ name: 'Strava coach', repo: 'chris/strava-coach', kind: 'code' });
  await app.close();
});

it('understands what people paste, and filters as they type', () => {
  expect(repoName('https://github.com/chris/strava-coach')).toBe('chris/strava-coach');
  expect(repoName('https://github.com/chris/strava-coach/tree/main/src')).toBe('chris/strava-coach');
  expect(repoName('git@github.com:chris/strava-coach.git')).toBe('chris/strava-coach');
  expect(repoName('chris/strava-coach')).toBe('chris/strava-coach');
  expect(repoName('strava')).toBeNull();
  const repos = parseRepos(listing);
  expect(filterRepos(repos, 'strava').map((r) => r.name)).toEqual(['chris/strava-coach']);
  expect(filterRepos(repos, 'training').map((r) => r.name)).toEqual(['chris/strava-coach']);
  expect(filterRepos(repos, 'acme web').map((r) => r.name)).toEqual(['acme/website']);
  expect(filterRepos(repos, 'https://github.com/ACME/website').map((r) => r.name)).toEqual(['acme/website']);
  expect(filterRepos(repos, '')).toHaveLength(3);
  const now = Date.parse('2026-12-09T12:00:00Z');
  expect(ago('2026-12-09T11:59:30Z', now)).toBe('just now');
  expect(ago('2026-12-09T09:00:00Z', now)).toBe('3h ago');
  expect(ago('2026-12-01T12:00:00Z', now)).toBe('8d ago');
  expect(ago('2025-01-01T00:00:00Z', now)).toBe('1y ago');
});
