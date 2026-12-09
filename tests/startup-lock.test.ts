import { expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { acquireServiceLock } from '../apps/service/src/startup-lock.js';

const folder = () => mkdtempSync(join(tmpdir(), 'abralo-lock-'));
const notServing = async () => false;
const otherLiveProcess = () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  return child;
};

it('lets the first service take the workspace', async () => {
  const data = folder();
  expect(await acquireServiceLock(data, notServing)).toBe(true);
  expect(JSON.parse(readFileSync(join(data, 'service.lock'), 'utf8')).pid).toBe(process.pid);
});

it('turns away a second service while the first is starting', async () => {
  const data = folder();
  const other = otherLiveProcess();
  try {
    writeFileSync(join(data, 'service.lock'), JSON.stringify({ pid: other.pid, startedAt: new Date().toISOString() }));
    expect(await acquireServiceLock(data, notServing)).toBe(false);
  } finally {
    other.kill();
  }
});

it('turns away a second service while the first is serving, however long ago it started', async () => {
  const data = folder();
  const other = otherLiveProcess();
  try {
    writeFileSync(join(data, 'service.lock'), JSON.stringify({ pid: other.pid, startedAt: '2026-01-01T00:00:00Z' }));
    expect(await acquireServiceLock(data, async () => true)).toBe(false);
  } finally {
    other.kill();
  }
});

it('takes over a lock left by a service that crashed', async () => {
  const data = folder();
  writeFileSync(join(data, 'service.lock'), JSON.stringify({ pid: 999999, startedAt: new Date().toISOString() }));
  expect(await acquireServiceLock(data, notServing)).toBe(true);
});

it('takes over an old lock whose process number Windows has given to something else', async () => {
  const data = folder();
  const other = otherLiveProcess();
  try {
    writeFileSync(join(data, 'service.lock'), JSON.stringify({ pid: other.pid, startedAt: '2026-01-01T00:00:00Z' }));
    expect(await acquireServiceLock(data, notServing)).toBe(true);
    expect(existsSync(join(data, 'service.lock'))).toBe(true);
  } finally {
    other.kill();
  }
});
