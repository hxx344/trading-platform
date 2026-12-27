// Called only by trading-platform-crowdsec.service. No arguments, network, shell or config from the trading service.
import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ACTIVITY_LIMIT, CROWDSEC_SNAPSHOT, SNAPSHOT_LIMIT, snapshotView, type CrowdSecActivity, type CrowdSecAlert, type CrowdSecBan, type CrowdSecFirewall, type CrowdSecRecord, type CrowdSecSnapshot, type CrowdSecSource, type DropCounts } from './crowdsec.ts';
import { expectSqliteEnum, expectSqliteNumber, type SqliteRow } from '../core/sqlite-base.ts';
import { withDatabasePath } from './workbench-source.ts';

const HOUR = 3600;
const FIREWALL = 'crowdsec-firewall-bouncer';
const empty = (): DropCounts => ({ packets: null, bytes: null });
function add(current: number | null, increment: number) {
  const result = (current ?? 0) + increment;
  if (!Number.isSafeInteger(result)) throw new Error('counter overflow');
  return result;
}

type Item = { name: string; unit: string; value: number; labels: { origin?: string; ip_type?: string } };
type Sample = { meta: { utc_now_timestamp: number }; items: Item[] };

const subsecFractionSql = "(CASE WHEN instr(received_at, '.') THEN CAST('0.' || substr(received_at, instr(received_at, '.') + 1) AS REAL) ELSE 0.0 END)";

function parseSubsecFraction(timestamp: string): number {
  const match = /^[^.]*\.(\d+)/.exec(timestamp);
  if (!match) return 0;
  const frac = Number('0.' + match[1]!.slice(0, 9));
  return Number.isFinite(frac) ? frac : 0;
}

function firewall(db: DatabaseSync, id: number, name: string, registered: string, createdAt: unknown, lastPull: number | null, now: number): CrowdSecFirewall {
  const start = now - 24 * HOUR;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) throw new Error('invalid registration');
  const created = Math.floor(createdAt);
  if (!Number.isSafeInteger(created)) throw new Error('invalid registration');
  const createdSubsec = parseSubsecFraction(registered);
  const hours = Array.from({ length: 24 }, empty);
  const processed = empty();
  const sources = new Map<CrowdSecSource['origin'], CrowdSecSource>();
  const reports = new Set<number>();
  const seen = new Map<string, number>();
  const gauges = new Map<string, { at: number; value: number; source: CrowdSecSource }>();
  let size = 0;

  // v1.8.3 stores RC reports, not Prometheus counters. Retries may resend a whole sample.
  // Widen the indexed text bound for local timezone offsets, then compare exact UTC unixepoch('subsec') values.
  const minReceivedAt = Math.max(createdAt, start - HOUR);
  const rows = db.prepare(`SELECT CASE WHEN length(payload) <= 262144 THEN payload END AS body FROM metrics
    WHERE generated_type = 'RC' AND generated_by = ?
      AND received_at >= datetime(?, 'unixepoch', '-1 day')
      AND unixepoch(received_at, 'subsec') >= ?
      AND (unixepoch(received_at, 'subsec') > ? OR ${subsecFractionSql} >= ?)
    LIMIT 2049`);
  let count = 0;
  for (const { body } of rows.iterate(name, Math.floor(minReceivedAt), minReceivedAt, createdAt, createdSubsec)) {
    if (++count > 2048 || typeof body !== 'string' || (size += body.length) > 8_000_000) throw new Error('report limit');
    const payload = JSON.parse(body);
    if (payload.type !== FIREWALL || payload.metrics == null) continue; // another RC or initial heartbeat
    if (!Array.isArray(payload.metrics)) throw new Error('invalid reports');
    for (const sample of payload.metrics as Sample[]) {
      const at = sample.meta.utc_now_timestamp;
      if (!Number.isSafeInteger(at) || at > now + 5 || !Array.isArray(sample.items)) throw new Error('invalid sample');
      if (at < created || at <= start || at > now) continue;
      const hour = hours[Math.ceil((at - start) / HOUR) - 1]!;
      for (const item of sample.items) {
        const { name: metric, unit, value } = item;
        const gauge = metric === 'active_decisions' && unit === 'ip';
        if (!gauge && !((metric === 'processed' || metric === 'dropped') && (unit === 'byte' || unit === 'packet'))) continue;
        const origin = item.labels?.origin ?? '', ip = item.labels?.ip_type ?? '';
        if (typeof origin !== 'string' || origin.length > 256 || typeof ip !== 'string' || ip.length > 16 ||
            !Number.isSafeInteger(value) || value < 0 || seen.size > 100_000) throw new Error('invalid metric');
        const key = JSON.stringify([origin, ip, metric, unit]);
        const sampleKey = at + key;
        if (seen.has(sampleKey)) {
          if (seen.get(sampleKey) !== value) throw new Error('conflicting report');
          continue;
        }
        seen.set(sampleKey, value);
        reports.add(at);
        const field = unit === 'packet' ? 'packets' : 'bytes';
        if (metric === 'processed') {
          processed[field] = add(processed[field], value);
          continue;
        }
        const category = origin === 'CAPI' || origin === 'crowdsec' || origin === 'cscli' ? origin : origin.startsWith('lists:') ? 'lists' : 'other';
        const source = sources.get(category) ?? { origin: category, active: null, ...empty() };
        sources.set(category, source);
        if (gauge) {
          // Keep each list and IP family separate until the last observation is chosen.
          if ((gauges.get(key)?.at ?? 0) < at) gauges.set(key, { at, value, source });
        } else {
          source[field] = add(source[field], value);
          hour[field] = add(hour[field], value);
        }
      }
    }
  }
  for (const { source, value } of gauges.values()) source.active = add(source.active, value);
  return { id, lastPull, firstReport: reports.size ? Math.min(...reports) * 1000 : null,
    lastReport: reports.size ? Math.max(...reports) * 1000 : null, reports: reports.size,
    hours, processed, sources: [...sources.values()].sort((a, b) => (b.packets ?? -1) - (a.packets ?? -1)) };
}

// SQL fragments are fixed. No request parameters, event messages, usernames or operator comments.
const address = `CASE lower(a.source_scope)
  WHEN 'ip' THEN coalesce(nullif(a.source_value,''), a.source_ip)
  WHEN 'range' THEN coalesce(nullif(a.source_value,''), a.source_range) END`;
const enrichment = `a.events_count AS events, substr(a.source_country,1,3) AS country,
  CASE WHEN a.source_as_number NOT GLOB '*[^0-9]*' AND length(a.source_as_number) BETWEEN 1 AND 10
       THEN CAST(a.source_as_number AS INTEGER) END AS asn,
  substr(a.source_as_name,1,80) AS network, unixepoch(a.started_at)*1000 AS start, unixepoch(a.stopped_at)*1000 AS end`;
const untilMs = "CAST(round(unixepoch(d.until,'subsec')*1000) AS INTEGER)";
const decisionMs = "CAST(round(unixepoch(d.created_at,'subsec')*1000) AS INTEGER)";
const alertMs = "CAST(round(unixepoch(a.created_at,'subsec')*1000) AS INTEGER)";
const dayMs = 24 * HOUR * 1000;
// cscli writes a synthetic alert whose scenario is the operator-supplied --reason.
const engineKind = "a.kind IN ('crowdsec','waf','bot-detection')";

const BAN_ORIGINS: readonly CrowdSecBan['origin'][] = ['crowdsec', 'cscli'];
const optStr = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const optNum = (v: unknown): number | null => (typeof v === 'number' ? v : null);

function decodeRecord(row: SqliteRow): CrowdSecRecord {
  return {
    address: optStr(row.address),
    country: optStr(row.country),
    asn: optNum(row.asn),
    network: optStr(row.network),
    scenario: optStr(row.scenario),
    events: optNum(row.events),
    alertId: optNum(row.alertId),
    at: expectSqliteNumber(row, 'at'),
    start: optNum(row.start),
    end: optNum(row.end),
  };
}

function decodeBan(row: SqliteRow): CrowdSecBan {
  return {
    ...decodeRecord(row),
    decisionId: expectSqliteNumber(row, 'decisionId'),
    origin: expectSqliteEnum(row, 'origin', BAN_ORIGINS),
    until: expectSqliteNumber(row, 'until'),
  };
}

function decodeAlert(row: SqliteRow): CrowdSecAlert {
  return {
    ...decodeRecord(row),
    alertId: expectSqliteNumber(row, 'alertId'),
    banUntil: optNum(row.banUntil),
  };
}

function activity(db: DatabaseSync, sampledAt: number): CrowdSecActivity | null {
  // Decisions are an inventory as of the snapshot, independent of the 24-hour event window.
  // Do not attribute the alert's country/AS to a different target or an unrelated ban.
  try {
    // Widen the indexed text bound for time zone offsets. Use UTC milliseconds for all cutoffs.
    const bans = db.prepare(`SELECT d.id AS decisionId, d.origin, substr(d.value,1,50) AS address,
        ${decisionMs} AS at, ${untilMs} AS until,
        CASE WHEN d.origin='crowdsec' THEN substr(d.scenario,1,80) END AS scenario,
        a.id AS alertId, ${enrichment}
      FROM decisions d LEFT JOIN alerts a ON a.id=d.alert_decisions AND a.simulated=0 AND ${alertMs} <= ?
        AND lower(d.scope)=lower(a.source_scope) AND d.value=${address}
        AND ((d.origin='crowdsec' AND ${engineKind}) OR (d.origin='cscli' AND a.kind='cscli'))
      WHERE d.simulated=0 AND d.origin IN ('crowdsec','cscli') AND d.type='ban' AND lower(d.scope) IN ('ip','range')
        AND d.until >= datetime(?/1000,'unixepoch','-1 day') AND ${untilMs} > ? AND ${decisionMs} <= ?
      ORDER BY at DESC, d.id DESC LIMIT ?`).all(sampledAt, sampledAt, sampledAt, sampledAt, ACTIVITY_LIMIT + 1);
    // Limit before correlating decisions, even if SQLite selects a low-selectivity IP index.
    const alerts = db.prepare(`WITH recent AS MATERIALIZED (
        SELECT a.id, ${alertMs} AS at FROM alerts a
        WHERE a.simulated=0 AND ${engineKind} AND lower(a.source_scope) IN ('ip','range') AND a.scenario GLOB 'crowdsecurity/*'
          AND ${alertMs} > ? AND ${alertMs} <= ?
        ORDER BY at DESC, a.id DESC LIMIT ?
      )
      SELECT a.id AS alertId, substr(${address},1,50) AS address, recent.at,
        substr(a.scenario,1,80) AS scenario, ${enrichment},
        (SELECT max(${untilMs}) FROM decisions d WHERE d.alert_decisions=a.id AND d.simulated=0
          AND d.origin IN ('crowdsec','cscli') AND d.type='ban' AND lower(d.scope)=lower(a.source_scope)
          AND ${decisionMs} <= ? AND d.value=${address}) AS banUntil
      FROM recent JOIN alerts a ON a.id=recent.id ORDER BY recent.at DESC, a.id DESC`)
      .all(sampledAt - dayMs, sampledAt, ACTIVITY_LIMIT + 1, sampledAt);
    // These are still untrusted SQLite values. snapshotView projects them before leaving the collector.
    return {
      bans: bans.slice(0, ACTIVITY_LIMIT).map(decodeBan),
      moreBans: bans.length > ACTIVITY_LIMIT,
      alerts: alerts.slice(0, ACTIVITY_LIMIT).map(decodeAlert),
      moreAlerts: alerts.length > ACTIVITY_LIMIT,
    };
  } catch { return null; }
}

export function collectCrowdSec(path: string, sampledAt: number): CrowdSecSnapshot {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 250 });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN');
    const now = Math.floor(sampledAt / 1000);
    const registered = db.prepare(`SELECT id, name, created_at, unixepoch(created_at, 'subsec') AS createdAt, unixepoch(last_pull)*1000 AS lastPull FROM bouncers
      WHERE type = ? AND revoked = 0 ORDER BY lastPull DESC, id LIMIT 17`).all(FIREWALL);
    if (registered.length > 16) throw new Error('too many bouncers');
    const firewalls = registered.map(row => firewall(db, Number(row.id), String(row.name), String(row.created_at), row.createdAt, row.lastPull as number | null, now));
    // Aggregate SSH across the whole database, including alerts with no linked ban.
    const hasKind = db.prepare("SELECT 1 FROM pragma_table_info('alerts') WHERE name='kind'").get();
    const ssh = hasKind && db.prepare(`SELECT count(*) AS total, max(${alertMs}) AS latest FROM alerts a
      WHERE a.simulated = 0 AND ${engineKind} AND a.scenario GLOB 'crowdsecurity/ssh-*'
        AND ${alertMs} > ? AND ${alertMs} <= ?`).get(sampledAt - dayMs, sampledAt);
    const data = { version: 1 as const, sampledAt, firewalls, sshAlerts: ssh ? Number(ssh.total) : null,
      lastAlert: (ssh?.latest ?? null) as number | null, activity: hasKind ? activity(db, sampledAt) : null };
    const snapshot = snapshotView(data, sampledAt).snapshot!;
    if (Buffer.byteLength(JSON.stringify(snapshot)) > SNAPSHOT_LIMIT) snapshot.activity = null;
    return snapshot;
  } finally { db.close(); }
}

if (import.meta.main) {
  const source = '/var/lib/crowdsec/data/crowdsec.db';
  const tmp = CROWDSEC_SNAPSHOT + '.' + randomUUID();
  try {
    const dir = lstatSync(dirname(CROWDSEC_SNAPSHOT));
    if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o027)) throw new Error('invalid directory');
    try {
      const data = withDatabasePath('/var/lib/crowdsec', source, path => collectCrowdSec(path, Date.now()));
      const body = JSON.stringify(data);
      if (Buffer.byteLength(body) > SNAPSHOT_LIMIT) throw new Error('snapshot limit');
      writeFileSync(tmp, body, { mode: 0o640, flag: 'wx' });
      renameSync(tmp, CROWDSEC_SNAPSHOT);
    } catch (err) {
      // Mark a failed first read. Never overwrite a prior valid snapshot on failure.
      if (!lstatSync(CROWDSEC_SNAPSHOT, { throwIfNoEntry: false })) {
        writeFileSync(CROWDSEC_SNAPSHOT, '{"state":"error"}', { mode: 0o640, flag: 'wx' });
      }
      throw err;
    } finally { rmSync(tmp, { force: true }); }
  } catch {
    // SQLite diagnostics can contain paths and source data. Leave the old snapshot in place.
    process.stderr.write('CrowdSec 统计读取失败，请检查本机默认库、权限和版本。\n');
    process.exitCode = 1;
  }
}
