// 备份与恢复演练只读巡检、飞书持久化去重与恢复通知测试（docs/backup.md，R3 #258）。
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  DEFAULT_DRILL_STALE_MS,
  DEFAULT_LOCAL_STALE_MS,
  DEFAULT_REMOTE_STALE_MS,
  defaultBackupStatusFile,
  readBackupStatusFile,
  resolveBackupThresholds,
  stableBackupEventId,
} from '../src/service/backup-health.ts';
import { openDependencyHistory } from '../src/service/dependency-history.ts';
import { healthCategory } from '../src/service/feishu-alerts.ts';
import { classifyAlertSeverity, classifyAlertTone, parseAlertText } from '../src/service/feishu-card.ts';
import { createNotifier } from '../src/service/feishu.ts';
import { createHealthWatch } from '../src/service/health-watch.ts';

const BASE_TIME = Date.UTC(2026, 11, 25, 4, 0, 0); // 2026-12-25T04:00:00Z
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function makeSandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'tp-backup-health-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function iso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + '\n', 'utf8');
  if (process.platform !== 'win32') chmodSync(file, 0o644);
}

function makeHealthyStatus(at: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const localAt = iso(at - 2 * HOUR_MS);
  const drillAt = iso(at - 3 * DAY_MS);
  return {
    schemaVersion: 1,
    updatedAt: iso(at),
    local: {
      lastAttemptAt: localAt,
      lastSuccessAt: localAt,
      firstSuccessAt: iso(at - 10 * DAY_MS),
      ok: true,
      exitCode: 0,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T020000Z',
      lastSuccessBackupId: 'tp-backup-20261225T020000Z',
      entryCount: 12,
      reason: null,
    },
    remote: {
      enabled: false,
      mode: 'off',
      lastAttemptAt: null,
      lastSuccessAt: null,
      ok: null,
      exitCode: null,
      version: null,
      backupId: null,
      lastSuccessBackupId: null,
      reason: null,
    },
    drill: {
      mode: 'drill',
      lastAttemptAt: drillAt,
      lastSuccessAt: drillAt,
      ok: true,
      exitCode: 0,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261222T020000Z',
      lastSuccessBackupId: 'tp-backup-20261222T020000Z',
      sqliteCount: 5,
      reason: null,
    },
    ...overrides,
  };
}

test('未启用与已停用静默、已启用待首次运行区分于正常、超窗缺失触发状态告警', async t => {
  const dir = makeSandbox(t);
  const statusDir = join(dir, 'backup-status');
  const statusFile = join(statusDir, 'status.json');
  const scheduleFile = join(statusDir, 'schedule.json');
  const clock = { now: BASE_TIME };
  const sent: string[] = [];

  const watch = createHealthWatch({
    notify: text => { sent.push(text); },
    backup: { statusFile, scheduleFile, requireRootOwner: false },
    now: () => clock.now,
  });

  // 1. Neither schedule.json nor status.json exists -> disabled, zero alerts, omitted from connections()
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'disabled');
  assert.equal(sent.length, 0);
  assert.equal(watch.connections(null).some(item => item.id === 'backup'), false);

  // 2. Enabled via schedule.json, waiting for first run within 36h -> unknown (distinct from ok & disabled), zero alerts
  writeJson(scheduleFile, { schemaVersion: 1, enabled: true, enabledAt: iso(BASE_TIME - 6 * HOUR_MS) });
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'unknown');
  assert.equal(watch.view().backup?.statusFileState, 'missing');
  assert.equal(sent.length, 0);
  const connPending = watch.connections(null).find(item => item.id === 'backup');
  assert.equal(connPending?.state, 'unknown');

  // 3. Past 36h without status.json -> error + one alert
  clock.now = BASE_TIME + 31 * HOUR_MS; // 37h since enabledAt
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'error');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^【备份状态异常】.*仍未生成脱敏状态文件.*事件ID：bk-status-/);
  assert.equal(healthCategory(sent[0]!), 'health-outage');
  assert.equal(classifyAlertSeverity(sent[0]!, { categoryCritical: true }), 'P1');

  // Repeated tick does not spam
  clock.now += 10_000;
  await watch.tick();
  assert.equal(sent.length, 1);

  // 4. Disabling backup clears open backup incidents without fabricating a recovery notice
  writeJson(scheduleFile, { schemaVersion: 1, enabled: false, disabledAt: iso(clock.now) });
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'disabled');
  assert.equal(sent.length, 1, '停用自动备份不应伪造恢复通知');
  assert.equal(watch.view().incidents.length, 0);
});

test('状态文件损坏、超限、含 NUL、字段含路径/URL 畸形与符号链接全部只读拒收且零原文泄露', async t => {
  const dir = makeSandbox(t);
  const statusDir = join(dir, 'backup-status');
  mkdirSync(statusDir, { recursive: true });
  const statusFile = join(statusDir, 'status.json');
  const clock = { now: BASE_TIME };
  const sent: string[] = [];

  const watch = createHealthWatch({
    notify: text => { sent.push(text); },
    backup: { statusFile, scheduleFile: null, requireRootOwner: false },
    now: () => clock.now,
  });

  // 1. Corrupt JSON
  writeFileSync(statusFile, '{not-valid-json', 'utf8');
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'error');
  assert.equal(watch.view().backup?.statusFileState, 'error');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^【备份状态异常】.*JSON 语法损坏/);

  // 2. Malformed field carrying sensitive path / URL / credential -> rejected as invalid_schema with ZERO echo
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: iso(clock.now),
      ok: true,
      exitCode: 0,
      version: 'v0.381.0',
      backupId: '/var/backups/trading-platform/secret-token-xyz.tar.gz',
      reason: 'https://user:pass@bucket.example.invalid/backups',
    },
  }));
  clock.now += 10_000;
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'error');
  const schemaAlert = sent.at(-1)!;
  assert.match(schemaAlert, /状态字段缺失或格式非法/);
  for (const leak of ['/var/backups', 'secret-token-xyz', 'https://', 'user:pass', 'bucket.example.invalid', statusFile]) {
    assert.equal(schemaAlert.includes(leak), false, `告警不得回显敏感原文：${leak}`);
  }
  assert.equal(JSON.stringify(watch.view()).includes(statusFile), false, '健康视图不得暴露宿主机状态文件路径');

  // 3. Oversized (> 16 KiB) & NUL bytes (sanitized 8-hex stat fingerprint only)
  writeFileSync(statusFile, ' '.repeat(17 * 1024), 'utf8');
  const oversized = await readBackupStatusFile(statusFile, { requireRootOwner: false });
  assert.equal(oversized.state, 'error');
  assert.equal(oversized.errorCode, 'too_large');
  assert.match(oversized.fingerprint ?? '', /^[0-9a-f]{8}$/);

  writeFileSync(statusFile, Buffer.from('{"schemaVersion":1}\0'));
  const nulRes = await readBackupStatusFile(statusFile, { requireRootOwner: false });
  assert.equal(nulRes.state, 'error');
  assert.equal(nulRes.errorCode, 'nul_bytes');
  assert.match(nulRes.fingerprint ?? '', /^[0-9a-f]{8}$/);

  // 4. Symlink/junction rejection on statusDir
  const realTarget = join(dir, 'outside-dir');
  mkdirSync(realTarget);
  writeJson(join(realTarget, 'status.json'), makeHealthyStatus(clock.now));
  const symDir = join(dir, 'sym-dir');
  symlinkSync(realTarget, symDir, process.platform === 'win32' ? 'junction' : 'dir');
  const symRes = await readBackupStatusFile(join(symDir, 'status.json'), { requireRootOwner: false });
  assert.equal(symRes.state, 'error');
  assert.equal(symRes.errorCode, 'symlink_or_non_regular');
  assert.match(symRes.fingerprint ?? '', /^[0-9a-f]{8}$/);

  // 5. Status file becomes healthy again -> recovery notice sent once; file itself is never modified by reader
  const healthyRaw = JSON.stringify(makeHealthyStatus(clock.now), null, 2) + '\n';
  writeFileSync(statusFile, healthyRaw, 'utf8');
  clock.now += 10_000;
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'ok');
  const rec = sent.at(-1)!;
  assert.match(rec, /^【备份状态异常恢复】/);
  assert.equal(healthCategory(rec), 'health-recovery');
  assert.equal(readFileSync(statusFile, 'utf8'), healthyRaw, '只读巡检绝不修改状态文件');
});

test('本地备份失败/超期、异地失败标明本地已成功、恢复演练失败/超期与恢复通知去重', async t => {
  const dir = makeSandbox(t);
  const statusFile = join(dir, 'backup-status', 'status.json');
  const clock = { now: BASE_TIME };
  const sent: string[] = [];

  const watch = createHealthWatch({
    notify: text => { sent.push(text); },
    backup: { statusFile, scheduleFile: null, requireRootOwner: false },
    now: () => clock.now,
  });

  // Start healthy
  writeJson(statusFile, makeHealthyStatus(clock.now));
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'ok');
  assert.equal(sent.length, 0);

  // 1. Local succeeds, remote fails (exit 3) -> ONLY remote alert fires, explicitly confirms local backup succeeded!
  const localOkTime = iso(clock.now);
  const remotePrevOk = iso(clock.now - 24 * HOUR_MS);
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: localOkTime,
      lastSuccessAt: localOkTime,
      firstSuccessAt: iso(clock.now - 10 * DAY_MS),
      ok: true,
      exitCode: 0,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T040000Z',
      lastSuccessBackupId: 'tp-backup-20261225T040000Z',
      entryCount: 15,
      reason: null,
    },
    remote: {
      enabled: true,
      mode: 'rclone',
      lastAttemptAt: iso(clock.now + 10_000),
      lastSuccessAt: remotePrevOk,
      ok: false,
      exitCode: 3,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T040000Z',
      lastSuccessBackupId: 'tp-backup-20261224T040000Z',
      reason: 'remote_sync_failed',
    },
  }));
  clock.now += 20_000;
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'warn');
  assert.equal(watch.view().backup?.local.state, 'ok');
  assert.equal(watch.view().backup?.remote.state, 'warn');
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^【异地备份同步异常】/);
  assert.match(sent[0]!, /本地备份已成功保留（归档 tp-backup-20261225T040000Z）/);
  assert.equal(sent.some(m => m.startsWith('【本地备份异常】')), false, '异地失败绝不误报为本地备份异常');
  assert.equal(healthCategory(sent[0]!), 'health-outage');
  assert.equal(classifyAlertSeverity(sent[0]!, { categoryCritical: true }), 'P1');

  // Remote recovers -> one recovery notice
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    remote: {
      enabled: true,
      mode: 'rclone',
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: iso(clock.now),
      ok: true,
      exitCode: 0,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T040000Z',
      lastSuccessBackupId: 'tp-backup-20261225T040000Z',
      reason: null,
    },
  }));
  clock.now += 10_000;
  await watch.tick();
  assert.equal(sent.length, 2);
  assert.match(sent[1]!, /^【异地备份同步异常恢复】/);
  assert.equal(healthCategory(sent[1]!), 'health-recovery');

  // 2. Local backup fails (lastSuccessAt preserved) -> repeated failure keeps same eventId and does NOT spam
  const prevLocalOk = iso(clock.now - 2 * HOUR_MS);
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: prevLocalOk,
      firstSuccessAt: iso(clock.now - 10 * DAY_MS),
      ok: false,
      exitCode: 1,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T050000Z',
      lastSuccessBackupId: 'tp-backup-20261225T020000Z',
      entryCount: null,
      reason: 'snapshot_failed',
    },
  }));
  clock.now += 10_000;
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'error');
  assert.equal(sent.length, 3);
  const expectedLocalId = stableBackupEventId('local', prevLocalOk);
  assert.match(sent[2]!, new RegExp(`^【本地备份异常】.*已有历史归档未被删除.*事件ID：${expectedLocalId}`));

  // Second local failure still anchored to prevLocalOk -> no duplicate alert
  clock.now += 12 * HOUR_MS;
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: prevLocalOk,
      firstSuccessAt: iso(clock.now - 10 * DAY_MS),
      ok: false,
      exitCode: 1,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T170000Z',
      lastSuccessBackupId: 'tp-backup-20261225T020000Z',
      entryCount: null,
      reason: 'pack_failed',
    },
  }));
  await watch.tick();
  assert.equal(sent.length, 3, '同一起本地失败重复运行不刷屏');

  // Local recovers -> one recovery notice referencing original eventId
  writeJson(statusFile, makeHealthyStatus(clock.now));
  clock.now += 10_000;
  await watch.tick();
  assert.equal(sent.length, 4);
  assert.match(sent[3]!, new RegExp(`^【本地备份异常恢复】.*原事件ID：${expectedLocalId}`));

  // 3. Restore drill failure & overdue (>35d) -> MUST classify as P1 warning (NOT green recovery card!)
  const prevDrillOk = iso(clock.now - 5 * DAY_MS);
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    drill: {
      mode: 'dry-run',
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: prevDrillOk,
      ok: false,
      exitCode: 1,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T020000Z',
      lastSuccessBackupId: 'tp-backup-20261220T020000Z',
      sqliteCount: null,
      reason: 'verify_failed',
    },
  }));
  clock.now += 10_000;
  await watch.tick();
  assert.equal(sent.length, 5);
  const drillAlert = sent[4]!;
  assert.match(drillAlert, /^【灾备演练异常】.*不会自动执行恢复/);
  assert.equal(healthCategory(drillAlert), 'health-outage');
  const parsedDrill = parseAlertText(drillAlert);
  assert.equal(classifyAlertTone(parsedDrill.title, parsedDrill.body), 'warning', '演练告警绝不能误判为绿色恢复卡');
  assert.equal(classifyAlertSeverity(drillAlert, { categoryCritical: true }), 'P1');

  // Drill passes -> recovers once
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    drill: {
      mode: 'drill',
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: iso(clock.now),
      ok: true,
      exitCode: 0,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T020000Z',
      lastSuccessBackupId: 'tp-backup-20261225T020000Z',
      sqliteCount: 5,
      reason: null,
    },
  }));
  clock.now += 10_000;
  await watch.tick();
  assert.equal(sent.length, 6);
  assert.match(sent[5]!, /^【灾备演练异常恢复】/);
  assert.equal(healthCategory(sent[5]!), 'health-recovery');

  // 4. Local stale (> 36h) & drill stale (> 35d) both alert independently
  clock.now += 36 * DAY_MS;
  await watch.tick();
  assert.equal(sent.length, 8);
  assert.ok(sent.slice(6).some(m => /^【本地备份异常】.*本地备份已超期/.test(m)));
  assert.ok(sent.slice(6).some(m => /^【灾备演练异常】.*灾备演练已超期/.test(m)));

  // Extra ticks while still stale do NOT repeat
  clock.now += HOUR_MS;
  await watch.tick();
  assert.equal(sent.length, 8);
});

test('跨进程重启去重（真实 notify.sqlite + dependency-history.sqlite）：重启不重发、保持事件 ID、恢复后发一次且新故障换新 ID', async t => {
  const dir = makeSandbox(t);
  const statusFile = join(dir, 'backup-status', 'status.json');
  const notifyDb = join(dir, 'notify.sqlite');
  const historyDb = join(dir, 'dependency-history.sqlite');
  const clock = { now: BASE_TIME };
  const feishuSecret = { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook-123456', secret: null };

  const bootProcess = () => {
    const notifier = createNotifier({
      file: notifyDb,
      feishu: feishuSecret,
      events: () => [],
      latestSeq: () => 0,
      now: () => clock.now,
      log: () => undefined,
    });
    const history = openDependencyHistory({
      file: historyDb,
      now: () => clock.now,
      log: () => undefined,
      delivery: ids => notifier.delivery(ids),
    });
    const watch = createHealthWatch({
      notify: text => notifier.notify(text, healthCategory(text)),
      history: history.recorder,
      backup: { statusFile, scheduleFile: null, requireRootOwner: false },
      now: () => clock.now,
      log: () => undefined,
    });
    watch.configureBackup({
      notifyKeyed: (key, text) => {
        const outcome = notifier.enqueue(text, { category: healthCategory(text), onceKey: key });
        return { outboxId: outcome.outboxId, deduplicated: Boolean(outcome.deduplicated) };
      },
    });
    return {
      notifier,
      history,
      watch,
      close() {
        history.close();
        notifier.close();
      },
    };
  };

  // Process 1 sees local failure anchored at T0
  const t0 = iso(BASE_TIME - 26 * HOUR_MS);
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: t0,
      firstSuccessAt: iso(BASE_TIME - 10 * DAY_MS),
      ok: false,
      exitCode: 1,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T031500Z',
      lastSuccessBackupId: 'tp-backup-20261224T020000Z',
      entryCount: null,
      reason: 'snapshot_failed',
    },
  }));

  const p1 = bootProcess();
  await p1.watch.tick();
  const expectedId = stableBackupEventId('local', t0);
  assert.equal(p1.notifier.status().recent.length, 1);
  assert.match(p1.notifier.status().recent[0]!.text, new RegExp(`【本地备份异常】.*事件ID：${expectedId}`));
  assert.equal(p1.watch.view().incidents[0]?.eventId, expectedId);
  p1.close();

  // Process 2 restarts while status.json still shows the same failure -> ZERO duplicate alert, incident remains alerted
  clock.now += 5 * 60_000;
  const p2 = bootProcess();
  await p2.watch.tick();
  assert.equal(p2.notifier.status().recent.length, 1, '重启后同一事件ID不得重复入队刷屏');
  assert.equal(p2.watch.view().incidents[0]?.alerted, true);
  assert.equal(p2.watch.view().incidents[0]?.eventId, expectedId);

  // Backup recovers in Process 2 -> EXACTLY ONE recovery notice queued with the original eventId
  clock.now += 10 * 60_000;
  const t2 = iso(clock.now);
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: t2,
      lastSuccessAt: t2,
      firstSuccessAt: iso(BASE_TIME - 10 * DAY_MS),
      ok: true,
      exitCode: 0,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T041500Z',
      lastSuccessBackupId: 'tp-backup-20261225T041500Z',
      entryCount: 12,
      reason: null,
    },
  }));
  await p2.watch.tick();
  assert.equal(p2.notifier.status().recent.length, 2);
  assert.match(p2.notifier.status().recent[0]!.text, new RegExp(`【本地备份异常恢复】.*原事件ID：${expectedId}`));
  assert.equal(p2.watch.view().incidents.length, 0);

  // Extra tick does not resend recovery
  clock.now += 10_000;
  await p2.watch.tick();
  assert.equal(p2.notifier.status().recent.length, 2);

  // Next day a NEW failure occurs (anchored at t2 != t0) -> new eventId -> fires a new alert
  clock.now += DAY_MS;
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: t2,
      firstSuccessAt: iso(BASE_TIME - 10 * DAY_MS),
      ok: false,
      exitCode: 1,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261226T041500Z',
      lastSuccessBackupId: 'tp-backup-20261225T041500Z',
      entryCount: null,
      reason: 'publish_failed',
    },
  }));
  await p2.watch.tick();
  const nextId = stableBackupEventId('local', t2);
  assert.notEqual(nextId, expectedId);
  assert.equal(p2.notifier.status().recent.length, 3);
  assert.match(p2.notifier.status().recent[0]!.text, new RegExp(`【本地备份异常】.*事件ID：${nextId}`));

  // Dependency history recorded the full episode lineage across restart
  const histPage = p2.history.query({ key: 'backup:local' });
  assert.ok(histPage.items.length >= 2);
  p2.close();
});

test('首次备份超过 35 天从未演练触发超期告警、入队失败重试与默认路径/阈值解析', async t => {
  const dir = makeSandbox(t);
  const statusFile = join(dir, 'backup-status', 'status.json');
  const clock = { now: BASE_TIME };
  const sent: string[] = [];
  let queueDown = true;

  const watch = createHealthWatch({
    notify: text => { sent.push(text); },
    notifyKeyed: (_key, text) => {
      if (queueDown) throw new Error('database is locked');
      sent.push(text);
      return { outboxId: sent.length, deduplicated: false };
    },
    backup: { statusFile, scheduleFile: null, requireRootOwner: false },
    now: () => clock.now,
    log: () => undefined,
  });

  // Never drilled, firstSuccessAt 40 days ago -> overdue drill alert; queue fails first then succeeds on retry
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: iso(clock.now - HOUR_MS),
      lastSuccessAt: iso(clock.now - HOUR_MS),
      firstSuccessAt: iso(clock.now - 40 * DAY_MS),
      ok: true,
      exitCode: 0,
      version: 'v0.381.0',
      backupId: 'tp-backup-20261225T030000Z',
      lastSuccessBackupId: 'tp-backup-20261225T030000Z',
      entryCount: 10,
      reason: null,
    },
    drill: null,
  }));
  await watch.tick();
  assert.equal(sent.length, 0);
  assert.equal(watch.view().incidents[0]?.alerted, false);

  queueDown = false;
  clock.now += 10_000;
  await watch.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^【灾备演练异常】.*尚无演练通过记录/);

  // Threshold env resolution & invalid fallback
  assert.deepEqual(resolveBackupThresholds({}, {}), {
    localStaleAfterMs: DEFAULT_LOCAL_STALE_MS,
    remoteStaleAfterMs: DEFAULT_REMOTE_STALE_MS,
    drillStaleAfterMs: DEFAULT_DRILL_STALE_MS,
  });
  assert.deepEqual(resolveBackupThresholds({}, {
    TP_BACKUP_LOCAL_STALE_HOURS: '48',
    TP_BACKUP_REMOTE_STALE_HOURS: '24',
    TP_BACKUP_DRILL_STALE_DAYS: '14',
  }), {
    localStaleAfterMs: 48 * HOUR_MS,
    remoteStaleAfterMs: 24 * HOUR_MS,
    drillStaleAfterMs: 14 * DAY_MS,
  });
  assert.deepEqual(resolveBackupThresholds({}, {
    TP_BACKUP_LOCAL_STALE_HOURS: '0',
    TP_BACKUP_REMOTE_STALE_HOURS: 'bad',
    TP_BACKUP_DRILL_STALE_DAYS: '9999',
  }), {
    localStaleAfterMs: DEFAULT_LOCAL_STALE_MS,
    remoteStaleAfterMs: DEFAULT_REMOTE_STALE_MS,
    drillStaleAfterMs: DEFAULT_DRILL_STALE_MS,
  });

  // defaultBackupStatusFile: release layout vs dev checkout vs env override
  const releaseRoot = join(dir, 'opt', 'releases', 'v0.381.0');
  mkdirSync(releaseRoot, { recursive: true });
  assert.equal(defaultBackupStatusFile(releaseRoot, {})?.path, join(dir, 'opt', 'backup-status', 'status.json'));
  assert.equal(defaultBackupStatusFile(join(dir, 'dev-checkout'), {}), null);
  assert.equal(defaultBackupStatusFile(dir, { TP_BACKUP_STATUS_FILE: statusFile })?.path, statusFile);
  assert.equal(defaultBackupStatusFile(dir, { TP_BACKUP_STATUS_FILE: 'relative/status.json' }), null);
});

test('P1-1 真实 notify.sqlite：状态文件与调度标记「损坏→恢复→7天内同错再损坏」必发新告警不发假恢复，重启仍去重', async t => {
  const dir = makeSandbox(t);
  const statusDir = join(dir, 'backup-status');
  const statusFile = join(statusDir, 'status.json');
  const scheduleFile = join(statusDir, 'schedule.json');
  const notifyDb = join(dir, 'notify.sqlite');
  const clock = { now: BASE_TIME };
  const feishuSecret = { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/test-hook-p1-1', secret: null };

  const boot = () => {
    const notifier = createNotifier({
      file: notifyDb,
      feishu: feishuSecret,
      events: () => [],
      latestSeq: () => 0,
      now: () => clock.now,
      log: () => undefined,
    });
    const watch = createHealthWatch({
      notify: text => notifier.notify(text, healthCategory(text)),
      backup: { statusFile, scheduleFile, requireRootOwner: false },
      now: () => clock.now,
      log: () => undefined,
    });
    watch.configureBackup({
      notifyKeyed: (key, text) => {
        const outcome = notifier.enqueue(text, { category: healthCategory(text), onceKey: key });
        return { outboxId: outcome.outboxId, deduplicated: Boolean(outcome.deduplicated) };
      },
    });
    return { notifier, watch, close: () => notifier.close() };
  };

  writeJson(scheduleFile, { schemaVersion: 1, enabled: true, enabledAt: iso(BASE_TIME - 2 * DAY_MS) });
  const p1 = boot();

  // 1. First invalid_json corruption -> outbox = 1
  writeFileSync(statusFile, '{broken-1', 'utf8');
  await p1.watch.tick();
  assert.equal(p1.notifier.status().recent.length, 1);
  const id1 = p1.watch.view().incidents[0]?.eventId;
  assert.match(id1 ?? '', /^bk-status-[0-9a-f]{8}$/);
  assert.match(p1.notifier.status().recent[0]!.text, /【备份状态异常】.*JSON 语法损坏/);

  // 2. Fix status.json -> outbox = 2 (recovery #1)
  clock.now += 60_000;
  writeJson(statusFile, makeHealthyStatus(clock.now));
  await p1.watch.tick();
  assert.equal(p1.notifier.status().recent.length, 2);
  assert.match(p1.notifier.status().recent[0]!.text, new RegExp(`【备份状态异常恢复】.*原事件ID：${id1}`));

  // 3. Second invalid_json corruption within 7-day window (same text!) -> MUST fire new alert (outbox = 3, distinct eventId)
  clock.now += 60_000;
  writeFileSync(statusFile, '{broken-1', 'utf8');
  await p1.watch.tick();
  assert.equal(p1.notifier.status().recent.length, 3, '7天内第二次同名损坏绝不能被旧 onceKey 静默吞掉');
  const id2 = p1.watch.view().incidents[0]?.eventId;
  assert.notEqual(id2, id1, '第二次损坏必须生成新的事件ID');
  assert.match(p1.notifier.status().recent[0]!.text, new RegExp(`【备份状态异常】.*事件ID：${id2}`));
  p1.close();

  // 4. Restart while STILL corrupted (untouched file) -> ZERO duplicate alert (outbox stays 3)
  clock.now += 60_000;
  const p2 = boot();
  await p2.watch.tick();
  assert.equal(p2.notifier.status().recent.length, 3, '重启面对同一未变更损坏文件不得重复告警');
  assert.equal(p2.watch.view().incidents[0]?.alerted, true);

  // 5. Fix status.json again -> outbox = 4 (recovery #2)
  clock.now += 60_000;
  writeJson(statusFile, makeHealthyStatus(clock.now));
  await p2.watch.tick();
  assert.equal(p2.notifier.status().recent.length, 4);
  assert.match(p2.notifier.status().recent[0]!.text, /【备份状态异常恢复】/);

  // 6. Schedule.json corrupt -> recover -> corrupt again within 7 days -> must alert both times
  clock.now += 60_000;
  writeFileSync(scheduleFile, '{bad-schedule', 'utf8');
  await p2.watch.tick();
  assert.equal(p2.notifier.status().recent.length, 5);
  const schedId1 = p2.watch.view().incidents[0]?.eventId;

  clock.now += 60_000;
  writeJson(scheduleFile, { schemaVersion: 1, enabled: true, enabledAt: iso(BASE_TIME - 2 * DAY_MS) });
  await p2.watch.tick();
  assert.equal(p2.notifier.status().recent.length, 6);

  clock.now += 60_000;
  writeFileSync(scheduleFile, '{bad-schedule', 'utf8');
  await p2.watch.tick();
  assert.equal(p2.notifier.status().recent.length, 7, 'schedule.json 7天内二次损坏也必须告警');
  assert.notEqual(p2.watch.view().incidents[0]?.eventId, schedId1);
  p2.close();
});

test('P1-2 / P2-2 / P2-4：未启用定时手工备份 36h/35d 不误报、--disable-backup 与删文件收敛、重启用保留首跑宽限、双超期不误报仅异地异常', async t => {
  const dir = makeSandbox(t);
  const statusDir = join(dir, 'backup-status');
  const statusFile = join(statusDir, 'status.json');
  const scheduleFile = join(statusDir, 'schedule.json');
  const clock = { now: BASE_TIME };
  const sent: string[] = [];

  const watch = createHealthWatch({
    notify: text => { sent.push(text); },
    backup: { statusFile, scheduleFile, requireRootOwner: false },
    now: () => clock.now,
  });

  // 1. P1-2: Unenabled host (no schedule.json) runs one manual backup.sh -> 48h & 40d later MUST NOT false-alarm overdue
  writeJson(statusFile, makeHealthyStatus(clock.now, { drill: null }));
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'ok');
  assert.match(watch.view().backup?.local.detail ?? '', /未启用定时备份/);
  assert.equal(sent.length, 0);

  clock.now += 40 * DAY_MS; // > 36h local & > 35d drill
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'ok', '未启用定时备份时手工单次快照不得触发 36h/35d 超期误报');
  assert.equal(sent.length, 0);

  // Deleting status.json on an unenabled host converges cleanly to disabled without status_missing alert
  rmSync(statusFile);
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'disabled');
  assert.equal(sent.length, 0);

  // Manual backup failure still alerts, and --disable-backup (schedule.json enabled=false) converges cleanly
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: iso(clock.now),
      lastSuccessAt: null,
      firstSuccessAt: null,
      ok: false,
      exitCode: 1,
      version: 'v0.381.1',
      backupId: null,
      lastSuccessBackupId: null,
      entryCount: null,
      reason: 'snapshot_failed',
    },
  }));
  await watch.tick();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /^【本地备份异常】/);

  writeJson(scheduleFile, { schemaVersion: 1, enabled: false, disabledAt: iso(clock.now) });
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'disabled');
  assert.equal(watch.view().incidents.length, 0);
  assert.equal(sent.length, 1, '停用收敛不得发假恢复');

  // 2. P2-2: Enable -> run (everSeenStatus=true) -> disable -> delete old status.json -> re-enable (no restart) -> fresh 36h grace!
  writeJson(scheduleFile, { schemaVersion: 1, enabled: true, enabledAt: iso(clock.now) });
  writeJson(statusFile, makeHealthyStatus(clock.now));
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'ok');

  writeJson(scheduleFile, { schemaVersion: 1, enabled: false, disabledAt: iso(clock.now) });
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'disabled');

  rmSync(statusFile);
  clock.now += HOUR_MS;
  writeJson(scheduleFile, { schemaVersion: 1, enabled: true, enabledAt: iso(clock.now) });
  await watch.tick();
  assert.equal(watch.view().backup?.state, 'unknown', '停用清旧状态后重新启用应享有首跑 36h 宽限而非立刻误报缺失');
  assert.equal(sent.length, 1);

  // 3. P2-4: Both local and remote stale simultaneously -> remote alert MUST NOT claim "仅异地同步异常"
  clock.now += 48 * HOUR_MS;
  const oldAt = iso(clock.now - 48 * HOUR_MS);
  writeJson(statusFile, makeHealthyStatus(clock.now, {
    local: {
      lastAttemptAt: oldAt,
      lastSuccessAt: oldAt,
      firstSuccessAt: iso(clock.now - 5 * DAY_MS),
      ok: true,
      exitCode: 0,
      version: 'v0.381.1',
      backupId: 'tp-backup-20261223T040000Z',
      lastSuccessBackupId: 'tp-backup-20261223T040000Z',
      entryCount: 10,
      reason: null,
    },
    remote: {
      enabled: true,
      mode: 'rclone',
      lastAttemptAt: oldAt,
      lastSuccessAt: oldAt,
      ok: true,
      exitCode: 0,
      version: 'v0.381.1',
      backupId: 'tp-backup-20261223T040000Z',
      lastSuccessBackupId: 'tp-backup-20261223T040000Z',
      reason: null,
    },
  }));
  await watch.tick();
  const remoteAlert = sent.find(m => m.startsWith('【异地备份同步异常】'));
  assert.ok(remoteAlert, '双超期时异地同步超期应触发告警');
  assert.doesNotMatch(remoteAlert, /仅异地同步异常/, '本地同时超期时绝不能误称“仅异地同步异常”');
  assert.match(remoteAlert, /本地备份当前亦需关注/);
});
