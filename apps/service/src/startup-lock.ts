import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
};

export type ServiceLock = { pid: number; startedAt: string };

/** The service that holds the lock, if it is still running. */
export function lockHolder(data: string): ServiceLock | undefined {
  try {
    const held = JSON.parse(readFileSync(join(data, 'service.lock'), 'utf8')) as ServiceLock;
    return Number.isInteger(held.pid) && held.pid !== process.pid && alive(held.pid) ? held : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One service per data folder. Two starts at once (two sign-in shortcuts, or a click
 * while one is still starting) used to race: the loser crashed on the port, but only
 * after marking the winner's running tasks as interrupted. Returns false when another
 * service already holds the folder. A lock older than a few minutes whose holder is not
 * serving is stale: Windows reuses process numbers, so a live pid alone proves nothing.
 */
export async function acquireServiceLock(data: string, serving: () => Promise<boolean>): Promise<boolean> {
  const file = join(data, 'service.lock');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
      closeSync(fd);
      process.once('exit', () => {
        try {
          if (JSON.parse(readFileSync(file, 'utf8')).pid === process.pid) unlinkSync(file);
        } catch {}
      });
      return true;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      const holder = lockHolder(data);
      if (holder && (Date.now() - Date.parse(holder.startedAt) < 5 * 60_000 || (await serving())))
        return false;
      // Left by a service that crashed or was killed.
      try {
        unlinkSync(file);
      } catch {}
    }
  }
  return false;
}
