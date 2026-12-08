import { execFile } from 'node:child_process';

/**
 * Whether you are at this computer, judged by how long ago the keyboard or
 * mouse was last used. Phone alerts wait until you step away, so you are not
 * buzzed twice for the same thing.
 */
const SCRIPT = `Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class AbraloIdle {
  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }
  [DllImport("user32.dll")] static extern bool GetLastInputInfo(ref LASTINPUTINFO info);
  public static long Ms() { var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return (long)((uint)Environment.TickCount - i.dwTime); }
}
'@
[AbraloIdle]::Ms()`;

let cached: { at: number; ms: number | null } | undefined;

/** Milliseconds since the last keyboard or mouse input here, or null when unknown. */
export function idleMs(): Promise<number | null> {
  if (process.platform !== 'win32') return Promise.resolve(null);
  if (cached && Date.now() - cached.at < 15000) return Promise.resolve(cached.ms === null ? null : cached.ms + Date.now() - cached.at);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT],
      { windowsHide: true, timeout: 8000 },
      (error, stdout) => {
        const ms = error ? null : Number(String(stdout).trim());
        cached = { at: Date.now(), ms: ms !== null && Number.isFinite(ms) && ms >= 0 ? ms : null };
        resolve(cached.ms);
      },
    );
  });
}

/** Away means no input for two minutes. Unknown counts as away, so alerts are never lost. */
export async function awayFromComputer(thresholdMs = 120000) {
  const ms = await idleMs();
  return ms === null || ms >= thresholdMs;
}
