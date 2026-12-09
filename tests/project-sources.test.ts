import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  downloadDestination,
  findLocalCopy,
  githubName,
  githubRepoOf,
  remotesOf,
  usualPlaces,
} from '../apps/service/src/project-sources.js';

// Canonical, as the service stores folders: macOS /var is /private/var, Windows temp may be a short 8.3 name.
const home = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'project-sources-')));
function checkout(folder: string, remotes: Record<string, string>) {
  mkdirSync(join(folder, '.git'), { recursive: true });
  writeFileSync(
    join(folder, '.git', 'config'),
    '[core]\n\tbare = false\n' +
      Object.entries(remotes)
        .map(([name, url]) => `[remote "${name}"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/${name}/*\n`)
        .join(''),
  );
  return folder;
}

describe('a folder knows its GitHub repository', () => {
  it('reads origin from https, ssh and user-qualified addresses', () => {
    expect(githubName('https://github.com/acme/rocket.git')).toBe('acme/rocket');
    expect(githubName('git@github.com:acme/rocket.git')).toBe('acme/rocket');
    expect(githubName('https://chris@github.com/acme/rocket')).toBe('acme/rocket');
    expect(githubName('https://gitlab.com/acme/rocket.git')).toBe('');
    expect([...remotesOf('[remote "origin"]\n  url = "git@github.com:a/b.git"\n[branch "main"]\n  remote = origin\n')]).toEqual([
      ['origin', 'git@github.com:a/b.git'],
    ]);
  });

  it('prefers origin, ignores other hosts, and works from a subfolder', () => {
    const root = home();
    const repo = checkout(join(root, 'rocket'), {
      fork: 'https://github.com/someone/rocket.git',
      origin: 'git@github.com:acme/rocket.git',
    });
    mkdirSync(join(repo, 'packages', 'web'), { recursive: true });
    expect(githubRepoOf(repo)).toBe('acme/rocket');
    expect(githubRepoOf(join(repo, 'packages', 'web'))).toBe('acme/rocket');
    const elsewhere = checkout(join(root, 'mirror'), { origin: 'https://gitlab.com/acme/mirror.git' });
    expect(githubRepoOf(elsewhere)).toBe('');
    mkdirSync(join(root, 'plain'));
    expect(githubRepoOf(join(root, 'plain'))).toBe('');
  });

  it('follows a worktree to the main checkout config', () => {
    const root = home();
    const main = checkout(join(root, 'main'), { origin: 'https://github.com/acme/rocket' });
    const worktreeGit = join(main, '.git', 'worktrees', 'feature');
    mkdirSync(worktreeGit, { recursive: true });
    writeFileSync(join(worktreeGit, 'commondir'), '../..\n');
    const tree = join(root, 'feature');
    mkdirSync(tree);
    writeFileSync(join(tree, '.git'), `gitdir: ${worktreeGit}\n`);
    expect(githubRepoOf(tree)).toBe('acme/rocket');
  });
});

describe('a repository already on this computer is used, not copied again', () => {
  it('finds the checkout in a usual place, whatever its folder is called', () => {
    const root = home();
    checkout(join(root, 'Projects', 'other'), { origin: 'https://github.com/acme/other' });
    const mine = checkout(join(root, 'code', 'my-rocket'), { origin: 'git@github.com:Acme/Rocket.git' });
    expect(findLocalCopy('acme/rocket', usualPlaces(root))).toBe(mine);
    expect(findLocalCopy('https://github.com/acme/rocket', usualPlaces(root))).toBe(mine);
    expect(findLocalCopy('acme/missing', usualPlaces(root))).toBeNull();
  });

  it('puts a fresh copy in Projects, beside anything already there', () => {
    const root = home();
    expect(downloadDestination('acme/rocket', root)).toBe(join(root, 'Projects', 'rocket'));
    mkdirSync(join(root, 'Projects', 'rocket'), { recursive: true });
    expect(downloadDestination('acme/rocket', root)).toBe(join(root, 'Projects', 'rocket 2'));
  });
});
