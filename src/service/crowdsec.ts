// This is the whole interface between the executor and the isolated collector.
// No addresses, arbitrary labels, log lines or bouncer names cross it.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

export const CROWDSEC_SNAPSHOT = '/run/trading-platform-crowdsec/stats.json';
export const SOURCES = ['CAPI', 'crowdsec', 'cscli', 'lists', 'other'] as const;
type Count = number | null;
export type DropCounts = { packets: Count; bytes: Count };
export type CrowdSecSource = DropCounts & { origin: typeof SOURCES[number]; active: Count };
export type CrowdSecFirewall = {
  id: number; lastPull: Count; firstReport: Count; lastReport: Count; reports: number;
  processed: DropCounts; sources: CrowdSecSource[]; hours: DropCounts[];
};
export type CrowdSecSnapshot = {
  version: 1; sampledAt: number; firewalls: CrowdSecFirewall[];
  sshAlerts: number | null; lastAlert: Count;
};
export type CrowdSecView = { now: number; snapshot: CrowdSecSnapshot | null; state: 'missing' | 'error' | 'stale' | 'ok' };

function count(n: unknown): n is number { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0; }
function optional(n: unknown): n is Count { return n === null || count(n); }
function traffic(row: DropCounts): DropCounts {
  if (!optional(row.packets) || !optional(row.bytes)) throw new Error('invalid traffic');
  return { packets: row.packets, bytes: row.bytes };
}

// Also protect mixed-version upgrades: never forward a snapshot verbatim.
export function snapshotView(data: CrowdSecSnapshot, now: number): CrowdSecView {
  if (data.version !== 1 || !count(data.sampledAt) || data.sampledAt > now + 5000 ||
      !optional(data.sshAlerts) || !optional(data.lastAlert) || !Array.isArray(data.firewalls) || data.firewalls.length > 16) throw new Error('invalid snapshot');
  const firewalls = data.firewalls.map(f => {
    if (!count(f.id) || !optional(f.lastPull) || !optional(f.firstReport) || !optional(f.lastReport) || !count(f.reports) ||
        !Array.isArray(f.hours) || f.hours.length !== 24 || !Array.isArray(f.sources) || f.sources.length > SOURCES.length) throw new Error('invalid firewall');
    const sources = f.sources.map(row => {
      if (!SOURCES.includes(row.origin) || !optional(row.active)) throw new Error('invalid source');
      return { origin: row.origin, active: row.active, ...traffic(row) };
    });
    return { id: f.id, lastPull: f.lastPull, firstReport: f.firstReport, lastReport: f.lastReport, reports: f.reports,
      processed: traffic(f.processed), sources, hours: f.hours.map(traffic) };
  });
  return { now, state: now - data.sampledAt > 180_000 ? 'stale' : 'ok',
    snapshot: { version: 1, sampledAt: data.sampledAt, sshAlerts: data.sshAlerts, lastAlert: data.lastAlert, firewalls } };
}

export async function readCrowdSec(): Promise<CrowdSecView> {
  try {
    const file = await open(CROWDSEC_SNAPSHOT, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o027) !== 0 || stat.size > 65536) throw new Error('invalid file');
      const data = JSON.parse(await file.readFile('utf8'));
      if (data?.state === 'error') return { state: 'error', now: Date.now(), snapshot: null };
      return snapshotView(data, Date.now());
    } finally { await file.close(); }
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error', now: Date.now(), snapshot: null };
  }
}
