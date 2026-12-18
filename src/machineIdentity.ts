// Where this loop / mcp-operate bridge runs — reported to the office so the
// desktop app can tell "this office lives on THIS computer under another OS
// account" even while the office is offline (other homes are mode 750, so the
// app cannot see their folders).
//
// Privacy: never send the raw machine id or the hostname. The fingerprint is
//   sha256("autodev-machine-fp:v1:" + lowercase(trim(rawId))) → first 32 hex chars
// The SAME function lives in autodev-app (src/main/machineIdentity.ts); both
// repos pin the shared test vector in their tests — keep them identical.
//
// Raw id sources: Linux /etc/machine-id (fallback /var/lib/dbus/machine-id),
// Windows HKLM\SOFTWARE\Microsoft\Cryptography MachineGuid, macOS IOPlatformUUID.
// No id → no fingerprint (never guess from the hostname: names collide).

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { execFileSync } from 'child_process';

export const MACHINE_FP_SALT = 'autodev-machine-fp:v1:';

/** Pure: salted hash of a raw machine id. Empty/blank id → undefined. */
export function fingerprintFromRawId(rawId: string | null | undefined): string | undefined {
  const id = String(rawId ?? '').trim().toLowerCase();
  if (!id) { return undefined; }
  return crypto.createHash('sha256').update(MACHINE_FP_SALT + id).digest('hex').slice(0, 32);
}

function readRawMachineId(): string | undefined {
  try {
    if (process.platform === 'linux') {
      for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
        try { const v = fs.readFileSync(p, 'utf8').trim(); if (v) { return v; } } catch { /* next */ }
      }
      return undefined;
    }
    if (process.platform === 'win32') {
      const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'],
        { encoding: 'utf8', timeout: 3000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      return /MachineGuid\s+REG_\w+\s+(\S+)/i.exec(out)?.[1];
    }
    if (process.platform === 'darwin') {
      const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'],
        { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
      return /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1];
    }
  } catch { /* unavailable */ }
  return undefined;
}

let _cached: { machineFp?: string; osUser?: string; platform: string } | null = null;

/** { machineFp, osUser, platform } for the current process (cached). */
export function machineIdentity(): { machineFp?: string; osUser?: string; platform: string } {
  if (_cached) { return _cached; }
  let osUser: string | undefined;
  try { osUser = os.userInfo().username || undefined; } catch { /* no passwd entry */ }
  osUser = osUser || process.env.USER || process.env.USERNAME || undefined;
  _cached = { machineFp: fingerprintFromRawId(readRawMachineId()), osUser, platform: process.platform };
  return _cached;
}
