import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { collectCrowdSec } from '../src/service/crowdsec-collector.ts';
import { SNAPSHOT_LIMIT, SOURCES, snapshotView } from '../src/service/crowdsec.ts';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';

const now = Date.UTC(2026, 11, 12, 11, 30), second = now / 1000;
function temporary(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'crowdsec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function database(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'crowdsec-'));
  const file = join(dir, 'crowdsec.db');
  const db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE bouncers(id INTEGER, name TEXT, type TEXT, revoked INTEGER, last_pull DATETIME, api_key TEXT, created_at DATETIME DEFAULT '2026-12-10 00:00:00+00:00');
    INSERT INTO bouncers(id,name,type,revoked,last_pull,api_key) VALUES (1,'private','crowdsec-firewall-bouncer',0,'2026-12-12 11:29:55.123+00:00','secret'),
      (2,'revoked','crowdsec-firewall-bouncer',1,NULL,''), (3,'remote','nginx',0,NULL,'');
    CREATE TABLE metrics(generated_by TEXT, generated_type TEXT, received_at DATETIME, payload TEXT);
    CREATE TABLE alerts(id INTEGER PRIMARY KEY, scenario TEXT, simulated INTEGER, created_at DATETIME, source_ip TEXT,
      source_scope TEXT DEFAULT 'Ip', source_range TEXT, source_value TEXT, source_country TEXT, source_as_name TEXT, source_as_number TEXT,
      events_count INTEGER, started_at DATETIME, stopped_at DATETIME, message TEXT, kind TEXT DEFAULT 'crowdsec');
    CREATE TABLE decisions(id INTEGER PRIMARY KEY, simulated INTEGER, origin TEXT, type TEXT, scope TEXT, value TEXT, scenario TEXT,
      created_at DATETIME, until DATETIME, alert_decisions INTEGER);
    INSERT INTO alerts(scenario,simulated,created_at,source_ip) VALUES ('crowdsecurity/ssh-bf',0,'2026-12-12 11:29:59+00:00','192.0.2.5'),
      ('crowdsecurity/ssh-bf',0,'2026-12-11 11:30:00+00:00',''), ('crowdsecurity/http-bf',0,'2026-12-12 11:25:00',''),
      ('crowdsecurity/ssh-bf',1,'2026-12-12 11:26:00','');`);
  const report = (at: number, items: unknown[], who = 'private', type = 'RC') => {
    const payload = JSON.stringify({ type: 'crowdsec-firewall-bouncer', metrics: [{ meta: { utc_now_timestamp: at, window_size_seconds: 900 }, items }] });
    db.prepare("INSERT INTO metrics VALUES (?,?,'2026-12-12 11:30:00+00:00',?)").run(who, type, payload);
  };
  return { db, report, read: (sampledAt = now) => collectCrowdSec(file, sampledAt) };
}
const item = (name: string, unit: string, value: number, origin = 'CAPI', ip_type = 'ipv4') =>
  ({ name, value, unit, labels: { origin, ip_type } });

test('拦截统计只读已提交 WAL，按上报时刻去重增量、各 IP 类型取末次封禁，区分零和未上报', t => {
  const { db, report, read } = database(t);
  const data = [item('active_decisions', 'ip', 21), item('dropped', 'packet', 32), item('dropped', 'byte', 0),
    item('dropped', 'packet', 6, 'CAPI', 'ipv6'), item('processed', 'packet', 600, ''),
    item('active_decisions', 'ip', 3, 'lists:private1'), item('active_decisions', 'ip', 4, 'lists:private2')];
  report(second, data);
  report(second, data);
  report(second - 3600, [item('active_decisions', 'ip', 40), item('active_decisions', 'ip', 10, 'CAPI', 'ipv6'),
    item('dropped', 'packet', 30), item('processed', 'packet', 400, '')]);
  report(second - 86400, data);
  report(second - 20, data, 'private', 'LP');
  report(second - 1, data, 'remote');
  db.exec('BEGIN; DELETE FROM metrics');
  const snapshot = read();
  assert.equal(snapshot.sshAlerts, 1);
  assert.equal(snapshot.lastAlert, now - 1000);
  assert.equal(snapshot.firewalls.length, 1);
  const f = snapshot.firewalls[0]!;
  assert.equal(f.lastPull, now - 5000);
  assert.equal(f.reports, 2);
  assert.equal(f.lastReport, now);
  assert.deepEqual(f.processed, { packets: 1000, bytes: null });
  assert.deepEqual(f.sources, [{ origin: 'CAPI', packets: 68, bytes: 0, active: 31 }, { origin: 'lists', packets: null, bytes: null, active: 7 }]);
  assert.deepEqual(f.hours.slice(-3), [{ packets: null, bytes: null }, { packets: 30, bytes: null }, { packets: 38, bytes: 0 }]);
  const view = snapshotView(Object.assign(snapshot, { credentials: 'secret' }), now + 180_001);
  assert.equal(view.state, 'stale');
  assert.doesNotMatch(JSON.stringify(view), /private|secret/);
  assert.throws(() => snapshotView(snapshot, now - 60_000));
});

test('封禁按采样时刻判断，按告警关联和目标匹配来源，保留未封禁及已过期的告警', t => {
  const { read, db } = database(t);
  db.exec(`UPDATE alerts SET source_as_number='64500',source_as_name='Example Network',source_country='US',
      events_count=6,started_at='2026-12-12 11:29:43',stopped_at='2026-12-12 11:29:58',message='private-user' WHERE id=1;
    UPDATE alerts SET source_ip='192.0.2.5' WHERE id=3;
    INSERT INTO decisions VALUES
      (8,0,'crowdsec','ban','Ip','192.0.2.5','crowdsecurity/ssh-bf','2026-12-12 11:29:59','2026-12-12 15:29:59',1),
      (9,0,'cscli','ban','Range','2001:db8::/64','manual-private','2026-12-09 11:30:00','2026-12-13 11:30:00',NULL),
      (10,0,'crowdsec','ban','Ip','192.0.2.5','crowdsecurity/http-bf','2026-12-12 11:29:00','2026-12-12 11:30:00',3),
      (11,1,'crowdsec','ban','Ip','192.0.2.5','simulation','2026-12-12 11:29:59','2026-12-13 11:30:00',1),
      (12,0,'CAPI','ban','Ip','192.0.2.5','community','2026-12-12 11:29:59','2026-12-13 11:30:00',1),
      (13,0,'crowdsec','captcha','Ip','192.0.2.5','captcha','2026-12-12 11:29:59','2026-12-13 11:30:00',1),
      (14,0,'crowdsec','ban','Ip','192.0.2.5','empty','2026-12-12 11:29:59',NULL,1),
      (15,0,'crowdsec','ban','Ip','192.0.2.6','crowdsecurity/ssh-bf','2026-12-12 11:28:59','2026-12-12 11:30:00.100+00:00',1);`);
  const data = read().activity!;
  assert.deepEqual(data.bans.map(b => b.decisionId), [8,15,9]);
  assert.deepEqual(data.alerts.map(a => a.alertId), [1,3]);
  assert.deepEqual(data.bans[0], { decisionId: 8, alertId: 1, address: '192.0.2.5', origin: 'crowdsec',
    country: 'US', asn: 64500, network: 'Example Network', scenario: 'crowdsecurity/ssh-bf', events: 6,
    at: now-1000, until: now+14_399_000, start: now-17_000, end: now-2000 });
  assert.equal(data.alerts[0]?.banUntil, now + 14_399_000);
  assert.equal(data.alerts[1]?.banUntil, now);
  assert.equal(data.bans[1]?.events, null);
  assert.equal(data.bans[1]?.country, null);
  assert.equal(data.bans[2]?.address, '2001:db8::/64');
  assert.doesNotMatch(JSON.stringify(data), /private|captcha|simulation|community/);
  db.exec('DELETE FROM decisions');
  assert.equal(read().activity?.alerts[0]?.banUntil, null);
});

test('跨时区的有效决策和 24 小时内的毫秒边界按同一时刻判断，排除采样后的关联', t => {
  const { read, db } = database(t);
  db.exec(`DELETE FROM alerts;
    INSERT INTO alerts(id,scenario,simulated,created_at,source_ip) VALUES
      (1,'crowdsecurity/ssh-bf',0,'2026-12-11 11:30:00.600+00:00','192.0.2.1'),
      (2,'crowdsecurity/ssh-bf',0,'2026-12-11 11:30:00.200+00:00','192.0.2.2'),
      (3,'crowdsecurity/ssh-bf',0,'2026-12-12 11:30:00.201+00:00','192.0.2.3');
    INSERT INTO decisions VALUES
      (5,0,'crowdsec','ban','Ip','192.0.2.1','crowdsecurity/ssh-bf','2026-12-12 11:30:00.199+00:00','2026-12-12 08:00:00-04:00',1),
      (6,0,'crowdsec','ban','Ip','192.0.2.1','crowdsecurity/ssh-bf','2026-12-12 11:30:00.201+00:00','2026-12-12 15:00:00+00:00',1);`);
  const snap = read(now + 200);
  assert.equal(snap.sshAlerts, 1);
  assert.equal(snap.lastAlert, now - 86_400_000 + 600);
  assert.deepEqual(snap.activity?.alerts.map(a => [a.alertId,a.banUntil]), [[1,now + 1_800_000]]);
  assert.deepEqual(snap.activity?.bans.map(b => b.decisionId), [5]);
});

test('手工备注伪装成规则名也不能进入告警、SSH 计数或事件摘要，缺 kind 时保留流量', t => {
  const { read, db, report } = database(t);
  report(second, [item('dropped', 'packet', 8)]);
  db.exec(`UPDATE alerts SET kind='cscli',events_count=1,scenario='crowdsecurity/ssh-private',started_at=created_at WHERE id=1;
    INSERT INTO decisions VALUES(1,0,'cscli','ban','Ip','192.0.2.5','crowdsecurity/ssh-private',
      '2026-12-12 11:29:59','2026-12-12 12:29:59',1);`);
  const snap = read();
  assert.equal(snap.sshAlerts, 0);
  assert.deepEqual(snap.activity!.alerts.map(a => a.alertId), [3]);
  assert.equal(snap.activity!.bans[0]?.alertId, 1);
  assert.equal(snap.activity!.bans[0]?.events, null);
  assert.equal(snap.activity!.bans[0]?.start, null);
  assert.doesNotMatch(JSON.stringify(snap), /private/);
  db.exec('ALTER TABLE alerts DROP COLUMN kind');
  const old = read();
  assert.equal(old.sshAlerts, null);
  assert.equal(old.activity, null);
  assert.equal(old.firewalls[0]!.sources[0]!.packets, 8);
});

test('明细字段白名单、版本兼容和缺表降级，明细上限不会截断快照', t => {
  const { read, db } = database(t);
  db.exec(`DELETE FROM alerts;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<21)
      INSERT INTO alerts(id,scenario,simulated,created_at,source_scope,source_value,source_country,source_as_name)
      SELECT i,'crowdsecurity/ssh-bf',0,'2026-12-12 11:29:59','Ip','2001:db8::1','CN',replace(hex(zeroblob(40)),'0','网') FROM n;
    INSERT INTO decisions SELECT id,0,'crowdsec','ban','Ip',source_value,scenario,created_at,'2026-12-12 11:31:00',id FROM alerts;`);
  const snap = read();
  assert.equal(snap.activity!.moreAlerts && snap.activity!.moreBans, true);
  assert.equal(snap.activity!.alerts.length, 20);
  assert.equal(snap.activity!.bans.length, 20);
  assert.equal(snap.activity!.alerts[0]?.alertId, 21);
  const large = Number.MAX_SAFE_INTEGER;
  const counts = { packets: large, bytes: large };
  snap.firewalls = Array.from({length: 16}, (_,i) => ({ ...snap.firewalls[0]!, id: i+1,
    hours: Array.from({length: 24}, () => counts), processed: counts,
    sources: SOURCES.map(origin => ({ origin, active: large, ...counts })) }));
  assert.ok(Buffer.byteLength(JSON.stringify(snap)) < SNAPSHOT_LIMIT);
  Object.assign(snap.activity!.alerts[0]!, {address:'2001:db8::1%private', country:'private', asn: -1,
    network:'<script>private</script>', scenario:'private', message:'private', api_key:'secret' });
  Object.assign(snap.activity!.bans[0]!, {address:'192.0.2.1/99', origin:'cscli', scenario:'crowdsecurity/private'});
  const view = snapshotView(snap, now).snapshot!;
  assert.equal(view.activity!.bans[0]!.address, null);
  assert.equal(view.activity!.alerts[0]!.network, null);
  assert.doesNotMatch(JSON.stringify(view), /private|secret/);
  snap.activity!.alerts[0]!.events = -1;
  assert.equal(snapshotView(snap, now).snapshot?.activity, null);
  delete snap.activity;
  assert.equal(snapshotView(snap, now).snapshot?.activity, undefined);
  db.exec('DROP TABLE decisions');
  const degraded = read();
  assert.equal(degraded.activity, null);
  assert.equal(degraded.sshAlerts, 21);
});

test('拦截统计优先显示最近拉取规则的防火墙，不混合多台组件的上报', t => {
  const { read, db, report } = database(t);
  db.exec("INSERT INTO bouncers(id,name,type,revoked,last_pull) VALUES (4,'newer','crowdsec-firewall-bouncer',0,'2026-12-12 11:29:59+00:00')");
  report(second, [item('dropped', 'packet', 5)]);
  report(second, [item('dropped', 'packet', 4)], 'newer');
  assert.deepEqual(read().firewalls.map(f => [f.id, f.sources[0]?.packets]), [[4, 4], [1, 5]]);
});

test('重建同名组件后不继承旧采样、注册前同秒收到的记录或其他类型的上报', t => {
  const { read, db, report } = database(t);
  db.exec("UPDATE bouncers SET id=20, created_at='2026-12-12 11:29:30.123456+00:00' WHERE id=1");
  report(second - 30, [item('dropped', 'packet', 42)]);
  db.exec("UPDATE metrics SET received_at='2026-12-12 11:29:30.123123+00:00'");
  report(second - 20, [item('dropped', 'packet', 12)]);
  db.exec("UPDATE metrics SET payload=json_set(payload,'$.type','other-component') WHERE rowid=2");
  report(second - 31, [item('dropped', 'packet', 3)]);
  assert.equal(read().firewalls[0]?.reports, 0);
  report(second, [item('dropped', 'packet', 25)]);
  assert.equal(read().firewalls[0]?.sources[0]?.packets, 25);
});

test('P2-6: 非 UTC 宿主机时区（+08:00 与 -05:00）统一按 unixepoch(subsec) 比较注册与接收时刻，不误丢注册后样本也不漏采跨午夜窗口末端', t => {
  const { read, db } = database(t);
  // now = 2026-12-12 11:30:00Z = 2026-12-12 19:30:00+08:00 = 2026-12-12 06:30:00-05:00
  // 1) +08:00 宿主机：bouncer 1 小时前注册（18:30:00.123456+08:00 = 10:30:00.123456Z），注册后 30 分钟内样本不得因误截断 +08:00 加 Z 被丢弃；同毫秒注册前微秒样本仍被排除
  // 2) -05:00 宿主机：23 小时前跨午夜样本（2026-12-11 07:30:02-05:00 = 12:30:02Z >= start-HOUR 10:30:00Z）不得因字典序小于 UTC 10:30:00 被漏采
  db.exec(`DELETE FROM bouncers; DELETE FROM metrics;
    INSERT INTO bouncers(id,name,type,revoked,last_pull,api_key,created_at) VALUES
      (10,'tz-plus8','crowdsec-firewall-bouncer',0,'2026-12-12 19:29:55+08:00','secret','2026-12-12 18:30:00.123456+08:00'),
      (11,'tz-minus5','crowdsec-firewall-bouncer',0,'2026-12-12 06:29:50-05:00','secret','2026-12-09 06:00:00-05:00');`);

  const insertMetric = (who: string, receivedAt: string, atSec: number, droppedPackets: number) => {
    const payload = JSON.stringify({
      type: 'crowdsec-firewall-bouncer',
      metrics: [{ meta: { utc_now_timestamp: atSec, window_size_seconds: 900 }, items: [item('dropped', 'packet', droppedPackets)] }],
    });
    db.prepare('INSERT INTO metrics(generated_by, generated_type, received_at, payload) VALUES (?, ?, ?, ?)')
      .run(who, 'RC', receivedAt, payload);
  };

  // +08:00：同毫秒注册前（.123123 < .123456）应排除；注册后 30 分钟（19:00:01+08:00 = 11:00:01Z）应保留
  insertMetric('tz-plus8', '2026-12-12 18:30:00.123123+08:00', second - 3600, 99);
  insertMetric('tz-plus8', '2026-12-12 19:00:01.000000+08:00', second - 1800, 37);

  // -05:00：25 小时前（2026-12-11 05:29:00-05:00 = 10:29:00Z < start-HOUR 10:30:00Z）应排除；23 小时前（07:30:02-05:00 = 12:30:02Z）应保留
  insertMetric('tz-minus5', '2026-12-11 05:29:00-05:00', second - 23 * 3600, 88);
  insertMetric('tz-minus5', '2026-12-11 07:30:02-05:00', second - 23 * 3600 + 60, 19);

  const snap = read();
  const byId = new Map(snap.firewalls.map(f => [f.id, f]));
  assert.equal(byId.get(10)?.lastPull, now - 5_000);
  assert.equal(byId.get(10)?.reports, 1);
  assert.equal(byId.get(10)?.sources[0]?.packets, 37);

  assert.equal(byId.get(11)?.lastPull, now - 10_000);
  assert.equal(byId.get(11)?.reports, 1);
  assert.equal(byId.get(11)?.sources[0]?.packets, 19);
});

test('拦截统计首报前无计数，忽略其他组件，拒绝异常或冲突上报', t => {
  const { read, db, report } = database(t);
  report(second, [item('dropped', 'packet', 10)], 'revoked');
  const empty = read().firewalls[0]!;
  assert.equal(empty.reports, 0);
  assert.equal(empty.lastReport, null);
  assert.deepEqual(empty.sources, []);
  for (const n of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    report(second, [item('dropped', 'packet', n)]);
    assert.throws(read, /invalid metric/);
    db.exec('DELETE FROM metrics');
  }
  report(second, [item('dropped', 'packet', 1)]);
  report(second, [item('dropped', 'packet', 2)]);
  assert.throws(read, /conflicting/);
  db.exec("UPDATE metrics SET payload='bad json'");
  assert.throws(read);
});

test('拦截统计 GET 仅允许登录会话或带 system 范围只读令牌（IP 打码），拒绝未登录与非 system 令牌', async t => {
  const dir = temporary(t);
  const harness = createHarness();
  let reads = 0;
  const sampleView = {
    now,
    state: 'ok' as const,
    snapshot: {
      version: 1 as const,
      sampledAt: now,
      sshAlerts: 3,
      lastAlert: now - 1000,
      firewalls: [{
        id: 1,
        lastPull: now - 5000,
        firstReport: now - 3600_000,
        lastReport: now,
        reports: 2,
        processed: { packets: 100, bytes: 6400 },
        sources: [{ origin: 'CAPI' as const, active: 1, packets: 12, bytes: 768 }],
        hours: Array.from({ length: 24 }, (_, i) => i === 23 ? { packets: 12, bytes: 768 } : { packets: null, bytes: null }),
      }],
      activity: {
        moreBans: false,
        moreAlerts: false,
        bans: [{
          decisionId: 8, alertId: 1, address: '203.0.113.9', origin: 'crowdsec' as const,
          country: 'US', asn: 64500, network: 'Example Network', scenario: 'crowdsecurity/ssh-bf',
          events: 5, at: now - 1000, until: now + 14_399_000, start: now - 17_000, end: now - 2000,
        }],
        alerts: [{
          alertId: 1, address: '203.0.113.9', country: 'US', asn: 64500, network: 'Example Network',
          scenario: 'crowdsecurity/ssh-bf', events: 5, at: now - 1000, start: now - 17_000, end: now - 2000,
          banUntil: now + 14_399_000,
        }],
      },
    },
  };
  const server = createExecutorServer({ executor: harness.ex, accessToken: 'test-crowdsec', log() {},
    readTokens: createReadTokens({ dir, log() {} }),
    views: { crowdsec: async () => { reads++; return sampleView; } } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); harness.dispose(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const path = base + '/api/crowdsec';
  assert.equal((await fetch(path)).status, 401);
  const login = await fetch(base + '/login?token=test-crowdsec', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const postHeaders = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };
  const nonSysRes = await fetch(base + '/api/read-token/generate', { method: 'POST', headers: postHeaders,
    body: JSON.stringify({ name: 'pub-port', scopes: ['public', 'portfolio'] }) });
  const { token: nonSysToken } = await nonSysRes.json() as { token: string };
  const denied = await fetch(path, { headers: { authorization: 'Bearer ' + nonSysToken } });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json() as { code: string }).code, 'token_scope');
  assert.equal(reads, 0);

  const sysRes = await fetch(base + '/api/read-token/generate', { method: 'POST', headers: postHeaders,
    body: JSON.stringify({ name: 'mcp', scopes: READ_SCOPES }) });
  const { token: sysToken } = await sysRes.json() as { token: string };
  const okTok = await fetch(path, { headers: { authorization: 'Bearer ' + sysToken } });
  assert.equal(okTok.status, 200);
  const maskedText = await okTok.text();
  assert.equal(maskedText.includes('203.0.113.9'), false, '只读令牌应答不得泄露攻击源原始 IP');
  assert.match(maskedText, /acct-[0-9a-f]{8}/);
  assert.equal(reads, 1);

  assert.deepEqual(await (await fetch(path, { headers: { cookie } })).json(), sampleView);
  assert.equal(reads, 2);
});
