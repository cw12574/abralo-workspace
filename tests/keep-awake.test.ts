import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { KeepAwake } from '../apps/service/src/keep-awake.js';

function fakeHelper() {
  const launched: any[] = [];
  const launch = (script: string) => {
    const child: any = new EventEmitter();
    child.exitCode = null;
    child.killed = false;
    child.script = script;
    child.kill = () => {
      child.killed = true;
      child.exitCode = 1;
      child.emit('exit', 1);
      return true;
    };
    launched.push(child);
    return child;
  };
  return { launched, launch };
}

it('holds the computer awake only while agents work, with one helper at a time', () => {
  const { launched, launch } = fakeHelper();
  const awake = new KeepAwake(launch);
  awake.set(false);
  expect(launched).toHaveLength(0);
  awake.set(true);
  awake.set(true);
  expect(launched).toHaveLength(1);
  expect(awake.holding).toBe(true);
  // The standard Windows request, and the helper ends itself if Abralo goes away.
  expect(launched[0].script).toContain('SetThreadExecutionState([uint32]2147483649)');
  expect(launched[0].script).toContain(`Get-Process -Id ${process.pid}`);
  awake.set(false);
  expect(launched[0].killed).toBe(true);
  expect(awake.holding).toBe(false);
  // If the helper dies on its own, the next busy spell starts a new one.
  awake.set(true);
  launched[1].emit('exit', 0);
  launched[1].exitCode = 0;
  awake.set(true);
  expect(launched).toHaveLength(3);
  awake.release();
});
