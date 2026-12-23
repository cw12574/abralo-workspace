import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain ESM installer script without type declarations
import { pruneVersions } from '../scripts/prune-versions.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(names: string[]) {
  const root = mkdtempSync(join(tmpdir(), 'abralo-prune-'));
  dirs.push(root);
  const installRoot = join(root, 'install');
  const data = join(root, 'data');
  mkdirSync(data, { recursive: true });
  const paths = names.map((name) => {
    const path = join(installRoot, 'versions', name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'release.json'), '{}');
    return path;
  });
  return { installRoot, data, paths };
}

describe('pruneVersions', () => {
  it('keeps only the current and previous versions', () => {
    const { installRoot, data, paths } = fixture(['a', 'b', 'c', 'd']);
    const result = pruneVersions({ installRoot, current: paths[3], previous: paths[2], data });
    expect(result.removed.sort()).toEqual([paths[0], paths[1]].sort());
    expect(paths.map((p) => existsSync(p))).toEqual([false, false, true, true]);
  });

  it('keeps everything an update in progress refers to', () => {
    const { installRoot, data, paths } = fixture(['a', 'b', 'c']);
    const id = '11111111-2222-3333-4444-555555555555';
    mkdirSync(join(data, 'maintenance', id), { recursive: true });
    writeFileSync(join(data, 'maintenance', 'active.json'), JSON.stringify({ id }));
    writeFileSync(
      join(data, 'maintenance', id, 'job.json'),
      JSON.stringify({ previous: { root: paths[0] }, candidate: { root: paths[1] } }),
    );
    pruneVersions({ installRoot, current: paths[2], data });
    expect(paths.every((p) => existsSync(p))).toBe(true);
  });

  it('removes nothing when a pending update cannot be read', () => {
    const { installRoot, data, paths } = fixture(['a', 'b', 'c']);
    mkdirSync(join(data, 'maintenance'), { recursive: true });
    writeFileSync(join(data, 'maintenance', 'active.json'), 'not json');
    const result = pruneVersions({ installRoot, current: paths[2], data });
    expect(result.skipped).toMatch(/pending/);
    expect(paths.every((p) => existsSync(p))).toBe(true);
  });

  it('leaves folders that are not Abralo versions', () => {
    const { installRoot, data, paths } = fixture(['a', 'b']);
    const other = join(installRoot, 'versions', 'notes');
    mkdirSync(other);
    pruneVersions({ installRoot, current: paths[1], data });
    expect(existsSync(other)).toBe(true);
    expect(existsSync(paths[0])).toBe(false);
  });

  it('removes nothing if the current version is outside the installation', () => {
    const { installRoot, data, paths } = fixture(['a', 'b']);
    const result = pruneVersions({ installRoot, current: join(data, 'elsewhere'), data });
    expect(result.skipped).toMatch(/outside/);
    expect(paths.every((p) => existsSync(p))).toBe(true);
  });
});
