// This is the whole interface between the executor and the isolated collector.
// Only validated decision targets and a bounded subset of alert metadata cross it.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isIP } from 'node:net';

export const CROWDSEC_SNAPSHOT = '/run/trading-platform-crowdsec/stats.json';
export const SOURCES = ['CAPI', 'crowdsec', 'cscli', 'lists', 'other'] as const;
type Count = number | null;
export type DropCounts = { packets: Count; bytes: Count };
export type CrowdSecSource = DropCounts & { origin: typeof SOURCES[number]; active: Count };
export type CrowdSecFirewall = {
  id: number; lastPull: Count; firstReport: Count; lastReport: Count; reports: number;
  processed: DropCounts; sources: CrowdSecSource[]; hours: DropCounts[];
};
export const ACTIVITY_LIMIT = 20;
export const SNAPSHOT_LIMIT = 65536;
export type CrowdSecRecord = {
  address: string | null; country: string | null; asn: number | null; network: string | null;
  scenario: string | null; events: Count; alertId: Count; at: number; start: Count; end: Count;
};
export type CrowdSecBan = CrowdSecRecord & { decisionId: number; origin: 'crowdsec' | 'cscli'; until: number };
export type CrowdSecAlert = CrowdSecRecord & { alertId: number; banUntil: Count };
export type CrowdSecActivity = {
  bans: CrowdSecBan[]; alerts: CrowdSecAlert[]; moreBans: boolean; moreAlerts: boolean;
};
export type CrowdSecSnapshot = {
  version: 1; sampledAt: number; firewalls: CrowdSecFirewall[];
  sshAlerts: number | null; lastAlert: Count;
  activity?: CrowdSecActivity | null;
};
export type CrowdSecView = { now: number; snapshot: CrowdSecSnapshot | null; state: 'missing' | 'error' | 'stale' | 'ok' };

function count(n: unknown): n is number { return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0; }
function optional(n: unknown): n is Count { return n === null || count(n); }
function traffic(row: DropCounts): DropCounts {
  if (!optional(row.packets) || !optional(row.bytes)) throw new Error('invalid traffic');
  return { packets: row.packets, bytes: row.bytes };
}

function target(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 49 || raw.includes('%')) return null;
  const [ip, prefix, ...rest] = raw.split('/');
  const family = isIP(ip!);
  if (!family || rest.length || (prefix !== undefined &&
      (!/^(0|[1-9]\d{0,2})$/.test(prefix) || Number(prefix) > (family === 4 ? 32 : 128)))) return null;
  return raw;
}

function timestamp(n: unknown): n is number { return count(n) && n < 253402300800000; }
function record(row: CrowdSecRecord): CrowdSecRecord {
  if (!timestamp(row.at) || !optional(row.alertId) || !optional(row.events)) throw new Error('invalid event');
  const network = typeof row.network === 'string' ? row.network.trim() : '';
  return {
    address: target(row.address), at: row.at, alertId: row.alertId, events: row.events,
    start: timestamp(row.start) ? row.start : null, end: timestamp(row.end) ? row.end : null,
    country: typeof row.country === 'string' && /^[A-Z]{2}$/.test(row.country) ? row.country : null,
    asn: count(row.asn) && row.asn > 0 && row.asn <= 4294967295 ? row.asn : null,
    network: /^[\p{L}\p{M}\p{N} .,'&()_+/-]{1,80}$/u.test(network) ? network : null,
    scenario: typeof row.scenario === 'string' && /^crowdsecurity\/[a-z0-9][a-z0-9._-]{0,63}$/i.test(row.scenario) ? row.scenario : null,
  };
}

// Old collectors omit activity. Invalid detail must neither escape to the client nor hide good totals.
function projectActivity(value: CrowdSecActivity | undefined | null, sampledAt: number): CrowdSecActivity | null | undefined {
  if (value === undefined) return undefined;
  if (!value || !Array.isArray(value.bans) || value.bans.length > ACTIVITY_LIMIT ||
      !Array.isArray(value.alerts) || value.alerts.length > ACTIVITY_LIMIT ||
      typeof value.moreBans !== 'boolean' || typeof value.moreAlerts !== 'boolean') return null;
  try {
    const bans = value.bans.map(row => {
      if (!count(row.decisionId) || (row.origin !== 'crowdsec' && row.origin !== 'cscli') ||
          !timestamp(row.until) || row.until <= sampledAt || row.at > sampledAt) throw new Error('invalid decision');
      const info = record(row);
      if (row.origin === 'cscli') {
        info.scenario = null;
        info.start = info.end = info.events = null;
      }
      return { ...info, decisionId: row.decisionId, origin: row.origin, until: row.until };
    });
    const alerts = value.alerts.map(row => {
      if (!count(row.alertId) || row.at > sampledAt || row.at <= sampledAt - 86_400_000 ||
          (row.banUntil !== null && !timestamp(row.banUntil))) throw new Error('invalid alert');
      return { ...record(row), alertId: row.alertId, banUntil: row.banUntil };
    });
    return { bans, alerts, moreBans: value.moreBans, moreAlerts: value.moreAlerts };
  } catch { return null; }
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
    snapshot: { version: 1, sampledAt: data.sampledAt, sshAlerts: data.sshAlerts, lastAlert: data.lastAlert, firewalls,
      activity: projectActivity(data.activity, data.sampledAt) } };
}

export async function readCrowdSec(): Promise<CrowdSecView> {
  try {
    const file = await open(CROWDSEC_SNAPSHOT, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.uid !== 0 || stat.nlink !== 1 || (stat.mode & 0o027) !== 0 || stat.size > SNAPSHOT_LIMIT) throw new Error('invalid file');
      const data = JSON.parse(await file.readFile('utf8'));
      if (data?.state === 'error') return { state: 'error', now: Date.now(), snapshot: null };
      return snapshotView(data, Date.now());
    } finally { await file.close(); }
  } catch (error) {
    return { state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'error', now: Date.now(), snapshot: null };
  }
}
