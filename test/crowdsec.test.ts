import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { collectCrowdSec } from '../src/service/crowdsec-collector.ts';
import { snapshotView } from '../src/service/crowdsec.ts';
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
    CREATE TABLE alerts(scenario TEXT, simulated INTEGER, created_at DATETIME, source_ip TEXT);
    INSERT INTO alerts VALUES ('crowdsecurity/ssh-bf',0,'2026-12-12 11:29:59+00:00','192.0.2.5'),
      ('crowdsecurity/ssh-bf',0,'2026-12-11 11:30:00+00:00',''), ('crowdsecurity/http-bf',0,'2026-12-12 11:25:00',''),
      ('crowdsecurity/ssh-bf',1,'2026-12-12 11:26:00','');`);
  const report = (at: number, items: unknown[], who = 'private', type = 'RC') => {
    const payload = JSON.stringify({ type: 'crowdsec-firewall-bouncer', metrics: [{ meta: { utc_now_timestamp: at, window_size_seconds: 900 }, items }] });
    db.prepare("INSERT INTO metrics VALUES (?,?,'2026-12-12 11:30:00+00:00',?)").run(who, type, payload);
  };
  return { db, report, read: () => collectCrowdSec(file, now) };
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
  assert.doesNotMatch(JSON.stringify(view), /private|secret|192\.0\.2\.5/);
  assert.throws(() => snapshotView(snapshot, now - 60_000));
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

test('拦截统计 GET 仅登录会话可用，拒绝未登录及全部范围只读令牌', async t => {
  const dir = temporary(t);
  const harness = createHarness();
  let reads = 0;
  const server = createExecutorServer({ executor: harness.ex, accessToken: 'test-crowdsec', log() {},
    readTokens: createReadTokens({ dir, log() {} }),
    views: { crowdsec: async () => { reads++; return { now, state: 'missing', snapshot: null }; } } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); harness.dispose(); });
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const path = base + '/api/crowdsec';
  assert.equal((await fetch(path)).status, 401);
  const login = await fetch(base + '/login?token=test-crowdsec', { redirect: 'manual' });
  const cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  const result = await fetch(base + '/api/read-token/generate', { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify({ name: 'mcp', scopes: READ_SCOPES }) });
  const { token } = await result.json() as { token: string };
  assert.equal((await fetch(path, { headers: { authorization: 'Bearer ' + token } })).status, 403);
  assert.equal(reads, 0);
  assert.deepEqual(await (await fetch(path, { headers: { cookie } })).json(), { now, state: 'missing', snapshot: null });
  assert.equal(reads, 1);
});
