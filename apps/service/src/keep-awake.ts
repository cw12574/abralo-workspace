import { spawn, type ChildProcess } from 'node:child_process';

/**
 * Keeps the computer from going to sleep while agents are working, so a phone
 * can still reach them. The screen may still turn off. It asks Windows the
 * standard way (SetThreadExecutionState) from a small helper process, which
 * exits by itself if Abralo does; once work stops, the computer sleeps as usual.
 * Closing the lid still follows the computer's own lid setting.
 */
const SCRIPT = (parent: number) => `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class AbraloAwake { [DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags); }
'@
# ES_CONTINUOUS | ES_SYSTEM_REQUIRED
[void][AbraloAwake]::SetThreadExecutionState([uint32]2147483649)
while (Get-Process -Id ${parent} -ErrorAction SilentlyContinue) { Start-Sleep -Seconds 20 }`;

export class KeepAwake {
  private child?: ChildProcess;
  constructor(private launch: (script: string) => ChildProcess | undefined = defaultLaunch) {}

  get holding() {
    return !!this.child && this.child.exitCode === null && !this.child.killed;
  }

  /** Hold the computer awake while `busy`; let it sleep again when not. */
  set(busy: boolean) {
    if (busy && !this.holding) {
      this.child = this.launch(SCRIPT(process.pid));
      this.child?.on('exit', () => (this.child = undefined));
      this.child?.on('error', () => (this.child = undefined));
    } else if (!busy && this.child) this.release();
  }

  release() {
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null) child.kill();
  }
}

function defaultLaunch(script: string) {
  if (process.platform !== 'win32') return undefined;
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
  return child;
}
