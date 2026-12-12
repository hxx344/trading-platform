// Called only by trading-platform-crowdsec.service. No arguments, network, shell or config from the trading service.
import { randomUUID } from 'node:crypto';
import { lstatSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CROWDSEC_SNAPSHOT, snapshotView, type CrowdSecFirewall, type CrowdSecSnapshot, type CrowdSecSource, type DropCounts } from './crowdsec.ts';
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

function firewall(db: DatabaseSync, id: number, name: string, registered: string, lastPull: number | null, now: number): CrowdSecFirewall {
  const start = now - 24 * HOUR;
  // CrowdSec writes created_at and received_at in the same UTC SQLite format.
  // Compare the original values (including fractional seconds) as names can be re-used.
  const created = Math.floor(Date.parse(registered.slice(0, 19).replace(' ', 'T') + 'Z') / 1000);
  if (!Number.isSafeInteger(created)) throw new Error('invalid registration');
  const hours = Array.from({ length: 24 }, empty);
  const processed = empty();
  const sources = new Map<CrowdSecSource['origin'], CrowdSecSource>();
  const reports = new Set<number>();
  const seen = new Map<string, number>();
  const gauges = new Map<string, { at: number; value: number; source: CrowdSecSource }>();
  let size = 0;

  // v1.8.3 stores RC reports, not Prometheus counters. Retries may resend a whole sample.
  // Delay filtering uses the sample clock below; received_at is only an indexed lower bound.
  const rows = db.prepare(`SELECT CASE WHEN length(payload) <= 262144 THEN payload END AS body FROM metrics
    WHERE generated_type = 'RC' AND generated_by = ? AND received_at >= ? AND received_at >= datetime(?, 'unixepoch') LIMIT 2049`);
  let count = 0;
  for (const { body } of rows.iterate(name, registered, start - HOUR)) {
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

export function collectCrowdSec(path: string, sampledAt: number): CrowdSecSnapshot {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 250 });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN');
    const now = Math.floor(sampledAt / 1000);
    const registered = db.prepare(`SELECT id, name, created_at, unixepoch(last_pull)*1000 AS lastPull FROM bouncers
      WHERE type = ? AND revoked = 0 ORDER BY lastPull DESC, id LIMIT 17`).all(FIREWALL);
    if (registered.length > 16) throw new Error('too many bouncers');
    const firewalls = registered.map(row => firewall(db, Number(row.id), String(row.name), String(row.created_at), row.lastPull as number | null, now));
    // Never read source addresses, messages, event bodies or API keys.
    const ssh = db.prepare(`SELECT count(*) AS total, max(unixepoch(created_at))*1000 AS latest FROM alerts
      WHERE simulated = 0 AND scenario GLOB 'crowdsecurity/ssh-*' AND unixepoch(created_at) > ? AND unixepoch(created_at) <= ?`).get(now - 24 * HOUR, now)!;
    return { version: 1, sampledAt, firewalls, sshAlerts: Number(ssh.total), lastAlert: ssh.latest as number | null };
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
      const body = JSON.stringify(snapshotView(data, Date.now()).snapshot);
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
