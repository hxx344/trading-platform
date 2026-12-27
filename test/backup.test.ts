// 自动化灾备备份与恢复演练测试（docs/backup.md，R3）：
// 1. 静态核验部署脚本 LF 换行、语法（bash -n）、systemd 安全加固项、install.sh / package.sh / test-install.sh 联动一致性。
// 2. 在 Windows / Linux 原生环境中直接提取并实跑 deploy/backup.sh 与 deploy/restore.sh 内嵌 Python 快照/校验/演练引擎，
//    覆盖未 checkpoint WAL 一致性、L207 可吊销令牌排除、资产密钥保留、外/内层 SHA-256 篡改拒绝、符号链接与硬链接拒绝、
//    tar 符号链接/路径穿越拒绝、损坏 SQLite 拒绝、保留份数轮换与 --drill 隔离恢复演练。
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  createBackupHealthMonitor,
  stableBackupEventId,
} from '../src/service/backup-health.ts';
import { createHealthWatch } from '../src/service/health-watch.ts';

const ROOT = resolve(import.meta.dirname, '..');
const readRaw = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const readUnix = (rel: string) => readRaw(rel).replace(/\r\n/g, '\n');

function extractHeredoc(script: string, marker: string): string {
  const re = new RegExp(`<<'${marker}'[^\\n]*\\n([\\s\\S]+?)\\r?\\n${marker}(?:\\r?\\n|$)`);
  const match = re.exec(script);
  assert.ok(match?.[1], `未找到嵌入式脚本标记 ${marker}`);
  return match[1].replace(/\r\n/g, '\n');
}

function findPython(): string | undefined {
  for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    const res = spawnSync(candidate, ['-I', '-B', '-c', 'import sqlite3; assert hasattr(sqlite3.Connection, "backup")'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (res.status === 0) return candidate;
  }
  return undefined;
}

function nativeBash(): string | undefined {
  if (process.platform !== 'win32') return 'bash';
  try {
    const gitExecPath = execFileSync('git', ['--exec-path'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const bash = resolve(gitExecPath, '../../../bin/bash.exe');
    return existsSync(bash) ? bash : undefined;
  } catch {
    return undefined;
  }
}

function makeSandbox(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'tp-backup-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const BACKUP_PY = extractHeredoc(readUnix('deploy/backup.sh'), 'TP_BACKUP_PY');
const RESTORE_PY = extractHeredoc(readUnix('deploy/restore.sh'), 'TP_RESTORE_PY');

test('静态结构：新增与修改的 deploy 脚本严格 LF 换行、开启严格模式、systemd 单元含安全加固且与安装器/打包器一致', () => {
  const lfFiles = [
    'deploy/backup.sh',
    'deploy/restore.sh',
    'deploy/test-backup.sh',
    'deploy/trading-platform-backup.service',
    'deploy/trading-platform-backup.timer',
    'deploy/package.sh',
    'deploy/install.sh',
    'deploy/test-install.sh',
  ];
  for (const rel of lfFiles) {
    if (process.platform !== 'win32') {
      const raw = readRaw(rel);
      assert.equal(raw.includes('\r'), false, `${rel} 必须使用 LF 换行，不能包含 CR`);
    } else {
      const eol = spawnSync('git', ['ls-files', '--eol', '--', rel], { cwd: ROOT, encoding: 'utf8' });
      const line = eol.stdout.trim();
      if (line) {
        assert.match(line, /^i\/lf\s/, `${rel} 在 Git 索引中必须以 LF 存储，实际：${line}`);
      } else {
        assert.equal(readRaw(rel).includes('\r'), false, `未跟踪文件 ${rel} 必须使用 LF 换行`);
      }
    }
  }

  for (const rel of ['deploy/backup.sh', 'deploy/restore.sh', 'deploy/test-backup.sh']) {
    const src = readUnix(rel);
    assert.match(src, /^#!\/usr\/bin\/env bash\n/);
    assert.match(src, /\nset -euo pipefail\n/);
  }

  // Backup/restore scripts enforce umask 077 and never invoke shell eval/source on config files
  const backupSh = readUnix('deploy/backup.sh');
  const restoreSh = readUnix('deploy/restore.sh');
  const stripComments = (src: string) => src.split('\n').filter(line => !/^\s*#/.test(line)).join('\n');
  assert.match(backupSh, /\numask 077\n/);
  assert.match(restoreSh, /\numask 077\n/);
  assert.doesNotMatch(stripComments(backupSh), /(?:^|[;&|]\s*)eval\b/m);
  assert.doesNotMatch(stripComments(restoreSh), /(?:^|[;&|]\s*)eval\b/m);
  assert.doesNotMatch(stripComments(backupSh), /(?:^|[;&|]\s*)source\b/m);
  assert.match(backupSh, /--optional-config/);
  assert.match(backupSh, /sqlite3\.Connection|src_conn\.backup\(dst_conn/);
  assert.match(restoreSh, /--dry-run/);
  assert.match(restoreSh, /--drill/);
  assert.match(restoreSh, /--apply/);
  assert.match(restoreSh, /--confirm-restore/);
  assert.match(restoreSh, /PRAGMA integrity_check/);
  assert.match(restoreSh, /PRAGMA trusted_schema = OFF/);
  assert.match(restoreSh, /usage\(\) \{ sed -n '2,31p'/);
  assert.match(backupSh, /work_base="\$\{WORK_TMPDIR:-\$\{TMPDIR:-\/tmp\}\}"/);
  assert.match(backupSh, /TP_BACKUP_RSYNC_KNOWN_HOSTS/);

  // P1-2: PLATFORM_UNITS, print_guide, and docs/backup.md all cover helper .service & crowdsec units
  const doc = readUnix('docs/backup.md');
  assert.doesNotMatch(doc, /写入\s*`?\/root\/\.ssh\/known_hosts`?/);
  assert.match(doc, /不要.*\/root\/\.ssh\/known_hosts/);
  assert.match(doc, /TP_BACKUP_RSYNC_KNOWN_HOSTS/);
  for (const unit of [
    'trading-platform-backup.timer',
    'trading-platform-backup.service',
    'trading-platform-crowdsec.timer',
    'trading-platform-crowdsec.service',
    'trading-platform-update.path',
    'trading-platform-update.service',
    'trading-platform-import.path',
    'trading-platform-import.service',
    'trading-platform-control.service',
    'trading-platform-dex.service',
    'trading-platform-market.service',
    'trading-platform.service',
  ]) {
    const varForm = unit.replace(/^trading-platform/, '$SERVICE');
    assert.ok(restoreSh.includes(varForm), `restore.sh PLATFORM_UNITS 缺少 ${unit}`);
    assert.ok(restoreSh.includes(unit), `restore.sh print_guide 缺少 ${unit}`);
    assert.ok(doc.includes(unit), `docs/backup.md 恢复停服清单缺少 ${unit}`);
  }

  // Hardened systemd service & daily randomized timer
  const svc = readUnix('deploy/trading-platform-backup.service');
  const timer = readUnix('deploy/trading-platform-backup.timer');
  const marker = '# Managed by trading-platform: automated backup v1';
  assert.ok(svc.includes(marker));
  assert.ok(timer.includes(marker));
  for (const directive of [
    'Type=oneshot',
    'UMask=0077',
    'NoNewPrivileges=yes',
    'ProtectSystem=strict',
    'ProtectHome=yes',
    'PrivateTmp=yes',
    'PrivateDevices=yes',
    'PrivateNetwork=yes',
    'ProtectProc=invisible',
    'CapabilityBoundingSet=CAP_SETUID CAP_SETGID CAP_DAC_READ_SEARCH',
    'ConditionPathExists=@APP_DIR@/current/deploy/backup.sh',
    'ReadWritePaths=@BACKUP_DIR@ -@APP_DIR@/backup-status',
  ]) {
    assert.ok(svc.includes(directive), `trading-platform-backup.service 缺少加固项：${directive}`);
  }
  assert.match(svc, /^RestrictAddressFamilies=AF_UNIX$/m);
  assert.match(timer, /OnCalendar=\*-\*-\* \d{2}:\d{2}:\d{2}/);
  assert.match(timer, /RandomizedDelaySec=/);
  assert.match(timer, /Persistent=true/);

  // Packaging, installer, and install-test linkage
  const pkgSh = readUnix('deploy/package.sh');
  const installSh = readUnix('deploy/install.sh');
  const testInstallSh = readUnix('deploy/test-install.sh');
  for (const asset of [
    'backup.sh',
    'restore.sh',
    'trading-platform-backup.service',
    'trading-platform-backup.timer',
  ]) {
    assert.ok(pkgSh.includes(asset), `deploy/package.sh 未打包 ${asset}`);
    assert.ok(testInstallSh.includes(asset), `deploy/test-install.sh copy_source_tree 未复制 ${asset}`);
  }
  // Top-level SHA256SUMS keeps 5 assets for backward compatibility with test-install.sh part 1
  assert.match(pkgSh, /sha256sum trading-platform\.tar\.gz install\.sh install-watch\.sh install-mev-worker\.sh main_watch\.py >SHA256SUMS/);

  for (const token of [
    '--enable-backup',
    '--disable-backup',
    '--backup-dir',
    '--backup-keep',
    'reconcile_backup',
    'ensure_backup_status_dir',
    'write_backup_schedule_state',
    'backup-status',
    'schedule.json',
    '@BACKUP_DIR@',
    '@BACKUP_CONF_DIR@',
    '# Managed by trading-platform: automated backup v1',
  ]) {
    assert.ok(installSh.includes(token), `deploy/install.sh 缺少 ${token}`);
  }

  // #258 status handoff tokens in backup.sh / restore.sh / docs/backup.md
  assert.match(backupSh, /TP_STATUS_PY/);
  assert.match(backupSh, /--status-dir/);
  assert.match(backupSh, /--status-file/);
  assert.match(backupSh, /status_path_safe/);
  assert.match(backupSh, /record_local_status/);
  assert.match(backupSh, /record_remote_status/);
  assert.match(restoreSh, /TP_RESTORE_STATUS_PY/);
  assert.match(restoreSh, /--status-dir/);
  assert.match(restoreSh, /--status-file/);
  assert.match(restoreSh, /drill_status_path_safe/);
  assert.match(restoreSh, /record_drill_status/);

  // R3 documentation completeness & rollback baselines v0.306.0 / v0.382.0
  assert.match(doc, /R3/);
  assert.match(doc, /v0\.306\.0/);
  assert.match(doc, /v0\.382\.0/);
  assert.match(doc, /#258/);
  assert.match(doc, /backup-status\/status\.json/);
  assert.match(installSh, /chmod 00755 -- "\$dir"/);
  assert.match(doc, /用户可见行为/);
  assert.match(doc, /影响面/);
  assert.match(doc, /失败表现与回滚/);
  assert.match(doc, /本期不做/);
  assert.match(doc, /L063/);
  assert.match(doc, /L201/);
  assert.match(doc, /L207/);
  assert.match(doc, /L211/);
  assert.match(doc, /crossex-koru-.*\.hold/);
});

test('Bash 语法检查：所有相关 deploy/*.sh 通过 bash -n', t => {
  const bash = nativeBash();
  if (!bash) {
    t.skip('当前环境缺少原生 bash');
    return;
  }
  for (const rel of [
    'deploy/backup.sh',
    'deploy/restore.sh',
    'deploy/test-backup.sh',
    'deploy/package.sh',
    'deploy/install.sh',
    'deploy/test-install.sh',
  ]) {
    const res: SpawnSyncReturns<string> = spawnSync(bash, ['-n', join(ROOT, rel)], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${rel} bash -n 失败：${res.stderr}`);
  }
});

test('核心快照与演练闭环：在线 WAL 一致性备份、L207 排除、双层 SHA-256 清单与 --drill 完整性核验', async t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境缺少支持 sqlite3.backup 的 Python');
    return;
  }

  const root = makeSandbox(t);
  const helperBackup = join(root, 'backup_helper.py');
  const helperRestore = join(root, 'restore_helper.py');
  writeFileSync(helperBackup, BACKUP_PY, 'utf8');
  writeFileSync(helperRestore, RESTORE_PY, 'utf8');

  const confDir = join(root, 'conf');
  const dexConfDir = join(root, 'dex-conf');
  const dataDir = join(root, 'data');
  const dexStateDir = join(root, 'dex-state');
  const stageRoot = join(root, 'stage');
  const backupDir = join(root, 'backups');
  const backupId = 'tp-backup-20261218T031500Z';
  const bundleDir = join(stageRoot, backupId);
  for (const d of [confDir, dexConfDir, dataDir, dexStateDir, bundleDir, backupDir]) {
    mkdirSync(d, { recursive: true });
  }

  // Config, secrets, asset credential key, DEX keys, and L207 revocable files
  writeFileSync(join(confDir, 'config.json'), JSON.stringify({ secretsFile: join(confDir, 'secrets.json'), port: 4720 }) + '\n');
  writeFileSync(join(confDir, 'secrets.json'), JSON.stringify({ accounts: { demo: { key: 'k1' } } }) + '\n');
  writeFileSync(join(confDir, 'environment'), 'HTTPS_PROXY=http://127.0.0.1:7890\n');
  writeFileSync(join(dexConfDir, 'keys.env'), 'TP_DEX_KEYS=fixture-dex\n');
  writeFileSync(join(dataDir, 'asset-credential.key'), 'asset-key-material\n');
  // P0-2 (L063): 0-byte CrossEx pending-evidence hold marker must survive backup -> drill -> apply
  const holdName = 'crossex-koru-deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567.hold';
  writeFileSync(join(dataDir, holdName), '');
  writeFileSync(join(dexStateDir, 'live-keys.json'), '{"venue":"lighter"}\n');
  // L207 revocable credentials that must be excluded
  writeFileSync(join(dataDir, 'read-token.json'), '{"tokens":[{"id":"revoked"}]}\n');
  writeFileSync(join(dataDir, 'http-session'), 'session-token\n');
  writeFileSync(join(dataDir, 'access-url'), 'http://127.0.0.1:4720/?k=1\n');
  writeFileSync(join(dataDir, '.read-token-start-pending'), '');

  // Create an active WAL writer holding uncheckpointed frames open while snapshot-sqlite runs
  const execDb = join(dataDir, 'executor-live.sqlite');
  const readyFlag = join(root, 'wal-ready');
  const stopFlag = join(root, 'wal-stop');
  const writerCode = `
import os, sqlite3, sys, time
db, ready, stop = sys.argv[1:4]
conn = sqlite3.connect(db)
conn.execute("PRAGMA journal_mode=WAL")
conn.execute("PRAGMA wal_autocheckpoint=0")
conn.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, symbol TEXT NOT NULL, qty INTEGER NOT NULL)")
conn.execute("INSERT INTO orders VALUES (101, 'CL-USDT', 42)")
conn.execute("INSERT INTO orders VALUES (102, 'XAU-USDT', 88)")
conn.commit()
with open(ready, "w", encoding="utf-8") as fh:
    fh.write("ok\\n")
deadline = time.time() + 30
while not os.path.exists(stop) and time.time() < deadline:
    time.sleep(0.05)
conn.close()
`;
  const writer = spawn(py, ['-I', '-B', '-c', writerCode, execDb, readyFlag, stopFlag], { stdio: 'ignore' });
  t.after(async () => {
    try { writeFileSync(stopFlag, '1'); } catch { /* ignore */ }
    if (writer.exitCode === null) {
      writer.kill();
      await new Promise<void>(resolveExit => {
        writer.once('exit', () => resolveExit());
        setTimeout(resolveExit, 1000).unref();
      });
    }
  });

  const start = Date.now();
  while (!existsSync(readyFlag) && Date.now() - start < 10_000) {
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(existsSync(readyFlag), true, 'WAL 写者应在 10 秒内就绪');
  assert.equal(existsSync(`${execDb}-wal`), true, '应存在未 checkpoint 的 -wal 文件');

  const runBackupPy = (args: string[], input?: Buffer) => {
    const res = spawnSync(py, ['-I', '-B', helperBackup, ...args], {
      input,
      maxBuffer: 32 * 1024 * 1024,
    });
    assert.equal(res.status, 0, `backup_helper ${args[0]} 失败：${res.stderr.toString('utf8')}`);
    return res.stdout;
  };
  const runRestorePy = (args: string[]) => spawnSync(py, ['-I', '-B', helperRestore, ...args], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });

  // Scan groups and verify L207 exclusion
  const dataScan = JSON.parse(runBackupPy(['scan-group', dataDir, 'data', 'any', '']).toString('utf8')) as {
    entries: Array<{ name: string; kind: string; ownerRole: string }>;
    excluded: string[];
  };
  assert.deepEqual(
    dataScan.entries.map(e => `${e.name}:${e.kind}`),
    ['asset-credential.key:secret', `${holdName}:state`, 'executor-live.sqlite:sqlite'],
  );
  assert.deepEqual(dataScan.excluded, ['.read-token-start-pending', 'access-url', 'http-session', 'read-token.json']);

  const confScan = JSON.parse(runBackupPy(['scan-group', confDir, 'conf', 'any', '']).toString('utf8')) as {
    entries: Array<{ name: string; kind: string; ownerRole: string }>;
  };
  assert.deepEqual(
    confScan.entries.map(e => e.name),
    ['config.json', 'environment', 'secrets.json'],
  );

  // Snapshot live WAL database and stream all files through receive-stream
  const entries: Array<Record<string, unknown>> = [];
  const ingest = (group: string, dir: string, item: { name: string; kind: string; ownerRole: string }) => {
    const stream = item.kind === 'sqlite'
      ? runBackupPy(['snapshot-sqlite', join(dir, item.name)])
      : runBackupPy(['stream-file', join(dir, item.name), 'any']);
    const dst = join(bundleDir, group, item.name);
    const meta = JSON.parse(runBackupPy(['receive-stream', dst], stream).toString('utf8')) as Record<string, unknown>;
    entries.push({
      path: `${group}/${item.name}`,
      group,
      name: item.name,
      kind: item.kind,
      size: meta.size,
      sha256: meta.sha256,
      mode: '0600',
      ownerRole: item.ownerRole,
      ...(meta.sqliteIntegrity ? { sqliteIntegrity: meta.sqliteIntegrity } : {}),
      ...(typeof meta.tableCount === 'number' ? { tableCount: meta.tableCount } : {}),
    });
  };

  for (const item of confScan.entries) ingest('conf', confDir, item);
  ingest('dex-conf', dexConfDir, { name: 'keys.env', kind: 'secret', ownerRole: 'root' });
  for (const item of dataScan.entries) ingest('data', dataDir, item);
  ingest('dex-state', dexStateDir, { name: 'live-keys.json', kind: 'secret', ownerRole: 'dex' });

  // Stop WAL writer cleanly after online snapshot finished
  writeFileSync(stopFlag, '1');
  await new Promise<void>(resolveExit => {
    if (writer.exitCode !== null) resolveExit();
    else writer.once('exit', () => resolveExit());
  });

  // Build manifest & pack archive
  writeFileSync(
    join(bundleDir, 'manifest.json'),
    JSON.stringify({
      schemaVersion: 1,
      backupId,
      createdAt: '2026-12-18T03:15:00Z',
      hostname: 'test-host',
      platformVersion: 'v0.306.0 test',
      sources: { confDir, dexConfDir, dataDir, dexStateDir, marketStateDir: '' },
      entries: entries.sort((a, b) => String(a.path).localeCompare(String(b.path))),
      excluded: dataScan.excluded,
      warnings: [],
    }, null, 2) + '\n',
  );

  const archivePath = join(backupDir, `${backupId}.tar.gz`);
  const shaPath = `${archivePath}.sha256`;
  const packed = JSON.parse(runBackupPy(['pack-archive', stageRoot, backupId, archivePath, shaPath]).toString('utf8')) as {
    archiveName: string;
    outerSha256: string;
    fileCount: number;
  };
  assert.equal(packed.archiveName, `${backupId}.tar.gz`);
  assert.match(packed.outerSha256, /^[0-9a-f]{64}$/);
  assert.equal(packed.fileCount, entries.length + 1); // payload + manifest.json

  // Verify-and-extract + materialize-drill
  const verifiedRoot = join(root, 'verified');
  const verifiedRes = runRestorePy(['verify-and-extract', archivePath, shaPath, verifiedRoot]);
  assert.equal(verifiedRes.status, 0, verifiedRes.stderr);
  const verified = JSON.parse(verifiedRes.stdout) as {
    backupId: string;
    bundleDir: string;
    entryCount: number;
    sqliteChecks: Array<{ path: string; integrity: string; tableCount: number }>;
  };
  assert.equal(verified.backupId, backupId);
  assert.equal(verified.entryCount, entries.length);
  assert.deepEqual(verified.sqliteChecks, [{ path: 'data/executor-live.sqlite', integrity: 'ok', tableCount: 1 }]);

  const drillDir = join(root, 'drill-target');
  const drillRes = runRestorePy(['materialize-drill', verified.bundleDir, drillDir]);
  assert.equal(drillRes.status, 0, drillRes.stderr);
  const report = JSON.parse(readFileSync(join(drillDir, 'drill-report.json'), 'utf8')) as {
    status: string;
    restoredCount: number;
    sqliteChecks: Array<{ path: string; integrity: string; tableCount: number }>;
  };
  assert.equal(report.status, 'passed');
  assert.equal(report.restoredCount, entries.length);
  assert.equal(existsSync(join(drillDir, 'data', 'asset-credential.key')), true);
  assert.equal(existsSync(join(drillDir, 'data', holdName)), true);
  assert.equal(readFileSync(join(drillDir, 'data', holdName)).length, 0);
  assert.equal(existsSync(join(drillDir, 'data', 'read-token.json')), false);

  // Confirm drilled SQLite actually contains the uncheckpointed WAL rows
  const queryRes = spawnSync(
    py,
    ['-I', '-B', '-c', 'import json, sqlite3, sys; print(json.dumps(sqlite3.connect(sys.argv[1]).execute("SELECT id, symbol, qty FROM orders ORDER BY id").fetchall()))', join(drillDir, 'data', 'executor-live.sqlite')],
    { encoding: 'utf8' },
  );
  assert.equal(queryRes.status, 0, queryRes.stderr);
  assert.deepEqual(JSON.parse(queryRes.stdout), [[101, 'CL-USDT', 42], [102, 'XAU-USDT', 88]]);

  // Drill into non-empty directory must fail
  const nonEmptyRes = runRestorePy(['materialize-drill', verified.bundleDir, drillDir]);
  assert.notEqual(nonEmptyRes.status, 0);
  assert.match(nonEmptyRes.stderr, /非空/);
});

test('失败路径与安全护栏：篡改校验、非法 tar 成员、L207 夹带、损坏库、外部密钥告警、链接拒绝与保留轮换', t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境缺少支持 sqlite3.backup 的 Python');
    return;
  }

  const root = makeSandbox(t);
  const helperBackup = join(root, 'backup_helper.py');
  const helperRestore = join(root, 'restore_helper.py');
  writeFileSync(helperBackup, BACKUP_PY, 'utf8');
  writeFileSync(helperRestore, RESTORE_PY, 'utf8');

  const runRestore = (args: string[]) => spawnSync(py, ['-I', '-B', helperRestore, ...args], { encoding: 'utf8' });
  const runBackup = (args: string[]) => spawnSync(py, ['-I', '-B', helperBackup, ...args], { encoding: 'utf8' });

  // Helper to build synthetic tar.gz + matching outer .sha256 for adversarial cases
  const buildTar = (name: string, pyBuilder: string): { archive: string; sha: string } => {
    const archive = join(root, name);
    const res = spawnSync(py, ['-I', '-B', '-c', pyBuilder, archive], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
    const sha = `${archive}.sha256`;
    writeFileSync(sha, `${digest}  ${name}\n`, 'utf8');
    return { archive, sha };
  };

  // 1. Missing outer .sha256
  const emptyTar = buildTar('tp-backup-20261218T000001Z.tar.gz', `
import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    d = b"hi"
    ti = tarfile.TarInfo("tp-backup-20261218T000001Z/manifest.json")
    ti.size = len(d)
    tf.addfile(ti, io.BytesIO(d))
`);
  rmSync(emptyTar.sha);
  let r = runRestore(['verify-and-extract', emptyTar.archive, emptyTar.sha, join(root, 'ex1')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /缺少外层校验文件/);

  // 2. Outer SHA-256 mismatch
  writeFileSync(emptyTar.sha, `${'0'.repeat(64)}  tp-backup-20261218T000001Z.tar.gz\n`);
  r = runRestore(['verify-and-extract', emptyTar.archive, emptyTar.sha, join(root, 'ex2')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /外层 SHA-256 校验失败/);

  // 3. Tar symlink member rejected before extraction
  const symTar = buildTar('tp-backup-20261218T000002Z.tar.gz', `
import sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    ti = tarfile.TarInfo("tp-backup-20261218T000002Z/data/evil.sqlite")
    ti.type = tarfile.SYMTYPE
    ti.linkname = "/etc/shadow"
    tf.addfile(ti)
`);
  r = runRestore(['verify-and-extract', symTar.archive, symTar.sha, join(root, 'ex3')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /拒绝归档内的符号链接/);

  // 4. Path traversal member rejected
  const travTar = buildTar('tp-backup-20261218T000003Z.tar.gz', `
import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    d = b"x"
    ti = tarfile.TarInfo("tp-backup-20261218T000003Z/../escape.txt")
    ti.size = len(d)
    tf.addfile(ti, io.BytesIO(d))
`);
  r = runRestore(['verify-and-extract', travTar.archive, travTar.sha, join(root, 'ex4')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /拒绝路径穿越/);

  // 5. L207 revocable file smuggled into archive rejected
  const revTar = buildTar('tp-backup-20261218T000004Z.tar.gz', `
import io, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tf:
    d = b"{}"
    ti = tarfile.TarInfo("tp-backup-20261218T000004Z/data/read-token.json")
    ti.size = len(d)
    tf.addfile(ti, io.BytesIO(d))
`);
  r = runRestore(['verify-and-extract', revTar.archive, revTar.sha, join(root, 'ex5')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /L207/);

  // 6. Corrupted SQLite with valid outer + inner SHA-256 rejected by PRAGMA integrity_check
  const corruptTar = buildTar('tp-backup-20261218T000005Z.tar.gz', `
import hashlib, io, json, sys, tarfile
bid = "tp-backup-20261218T000005Z"
bad_db = b"not-a-valid-sqlite-database-payload" * 20
bad_sha = hashlib.sha256(bad_db).hexdigest()
manifest = json.dumps({
    "schemaVersion": 1,
    "backupId": bid,
    "createdAt": "2026-12-18T00:00:05Z",
    "entries": [{
        "path": "data/broken.sqlite", "group": "data", "name": "broken.sqlite",
        "kind": "sqlite", "size": len(bad_db), "sha256": bad_sha, "mode": "0600",
        "ownerRole": "service", "sqliteIntegrity": "ok", "tableCount": 1
    }]
}).encode("utf-8")
m_sha = hashlib.sha256(manifest).hexdigest()
sums = f"{bad_sha}  data/broken.sqlite\\n{m_sha}  manifest.json\\n".encode("utf-8")
with tarfile.open(sys.argv[1], "w:gz") as tf:
    for rel, content in [("data/broken.sqlite", bad_db), ("manifest.json", manifest), ("SHA256SUMS", sums)]:
        ti = tarfile.TarInfo(f"{bid}/{rel}")
        ti.size = len(content)
        tf.addfile(ti, io.BytesIO(content))
`);
  r = runRestore(['verify-and-extract', corruptTar.archive, corruptTar.sha, join(root, 'ex6')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /file is not a database|完整性校验失败|DatabaseError/);

  // 7. Inner SHA256SUMS mismatch rejected even with valid outer SHA-256
  const innerMismatchTar = buildTar('tp-backup-20261218T000006Z.tar.gz', `
import hashlib, io, json, sys, tarfile
bid = "tp-backup-20261218T000006Z"
cfg = b'{"port":4720}\\n'
manifest = json.dumps({
    "schemaVersion": 1, "backupId": bid, "createdAt": "2026-12-18T00:00:06Z",
    "entries": [{"path": "conf/config.json", "group": "conf", "name": "config.json", "kind": "config", "size": len(cfg), "sha256": "a"*64, "mode": "0600", "ownerRole": "service"}]
}).encode("utf-8")
sums = f"{'a'*64}  conf/config.json\\n{hashlib.sha256(manifest).hexdigest()}  manifest.json\\n".encode("utf-8")
with tarfile.open(sys.argv[1], "w:gz") as tf:
    for rel, content in [("conf/config.json", cfg), ("manifest.json", manifest), ("SHA256SUMS", sums)]:
        ti = tarfile.TarInfo(f"{bid}/{rel}")
        ti.size = len(content)
        tf.addfile(ti, io.BytesIO(content))
`);
  r = runRestore(['verify-and-extract', innerMismatchTar.archive, innerMismatchTar.sha, join(root, 'ex7')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /内层 SHA-256 校验失败/);

  // 8. External secretsFile warning without reading outside CONF_DIR
  const extConf = join(root, 'ext-conf');
  mkdirSync(extConf);
  writeFileSync(join(extConf, 'config.json'), JSON.stringify({ secretsFile: join(root, 'elsewhere', 'secret.json') }) + '\n');
  const extScanRes = runBackup(['scan-group', extConf, 'conf', 'any', '']);
  assert.equal(extScanRes.status, 0, extScanRes.stderr);
  const extScan = JSON.parse(extScanRes.stdout) as { entries: Array<{ name: string }>; warnings: string[] };
  assert.deepEqual(extScan.entries.map(e => e.name), ['config.json']);
  assert.equal(extScan.warnings.length, 1);
  assert.match(extScan.warnings[0]!, /secretsFile 位于配置目录之外/);

  // 9. Symlink / junction & hardlink rejection in scan-group
  const linkData = join(root, 'link-data');
  mkdirSync(linkData);
  const outside = join(root, 'outside.json');
  writeFileSync(outside, '{"x":1}\n');
  const linkTarget = join(linkData, 'evil.sqlite');
  symlinkSync(linkData, linkTarget, process.platform === 'win32' ? 'junction' : 'file');
  const symScan = runBackup(['scan-group', linkData, 'data', 'any', '']);
  assert.notEqual(symScan.status, 0);
  assert.match(symScan.stderr, /拒绝/);
  rmSync(linkTarget);

  if (process.platform !== 'win32') {
    linkSync(outside, join(linkData, 'dup.json'));
    const hlScan = runBackup(['scan-group', linkData, 'data', 'any', '']);
    assert.notEqual(hlScan.status, 0);
    assert.match(hlScan.stderr, /多硬链接/);
  }

  // 10. Retention rotation keeps exact N newest archives and leaves unrelated files untouched
  const rotDir = join(root, 'rotate');
  mkdirSync(rotDir);
  for (const s of ['20261215T030000Z', '20261216T030000Z', '20261217T030000Z', '20261218T030000Z']) {
    writeFileSync(join(rotDir, `tp-backup-${s}.tar.gz`), 'archive');
    writeFileSync(join(rotDir, `tp-backup-${s}.tar.gz.sha256`), 'sha');
  }
  writeFileSync(join(rotDir, 'manual-keep.tar.gz'), 'keep');
  const rotRes = runBackup(['rotate-backups', rotDir, '2']);
  assert.equal(rotRes.status, 0, rotRes.stderr);
  const rotOut = JSON.parse(rotRes.stdout) as { kept: number; removed: string[] };
  assert.equal(rotOut.kept, 2);
  assert.deepEqual(rotOut.removed, ['tp-backup-20261216T030000Z.tar.gz', 'tp-backup-20261215T030000Z.tar.gz']);
  assert.equal(existsSync(join(rotDir, 'tp-backup-20261215T030000Z.tar.gz.sha256')), false);
  assert.equal(existsSync(join(rotDir, 'tp-backup-20261217T030000Z.tar.gz')), true);
  assert.equal(existsSync(join(rotDir, 'tp-backup-20261218T030000Z.tar.gz')), true);
  assert.equal(existsSync(join(rotDir, 'manual-keep.tar.gz')), true);
});

test('配置白名单解析器（load_backup_conf）：解析合法键值、拒绝未知键与任意 shell 语法', t => {
  const bash = nativeBash();
  if (!bash) {
    t.skip('当前环境缺少原生 bash');
    return;
  }
  const backupSrc = readUnix('deploy/backup.sh');
  const start = backupSrc.indexOf('load_backup_conf() {');
  const end = backupSrc.indexOf('\nload_backup_conf "$BACKUP_CONF"', start);
  assert.ok(start > 0 && end > start, '应能提取 load_backup_conf 函数');
  const fnBody = backupSrc.slice(start, end);

  const root = makeSandbox(t);
  const runConf = (content: string) => {
    const conf = join(root, `c-${Math.random().toString(16).slice(2)}.conf`);
    writeFileSync(conf, content, 'utf8');
    const script = [
      'set -euo pipefail',
      'BACKUP_CONF_EXPLICIT=1',
      'BACKUP_DIR=/var/backups/trading-platform BACKUP_KEEP=14 EXCLUDE_DBS="" REMOTE_MODE=off REMOTE_DEST="" RCLONE_CONFIG="" RSYNC_SSH_KEY="" REMOTE_TIMEOUT=300 WORK_TMPDIR=""',
      'fail() { printf "FAIL:%s\\n" "$*" >&2; exit 1; }',
      'check_private_root_file() { return 0; }',
      fnBody,
      'load_backup_conf "$1"',
      'printf "%s|%s|%s|%s|%s\\n" "$BACKUP_DIR" "$BACKUP_KEEP" "$REMOTE_MODE" "$REMOTE_DEST" "$EXCLUDE_DBS"',
    ].join('\n') + '\n';
    return spawnSync(bash, ['--noprofile', '--norc', '-s', '--', conf.replaceAll('\\', '/')], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
    });
  };

  // Valid config with comments, CRLF, and quoted values including TP_BACKUP_RSYNC_KNOWN_HOSTS
  const ok = runConf('# comment\r\nTP_BACKUP_KEEP = "21"\r\nTP_BACKUP_REMOTE_MODE=\'rclone\'\nTP_BACKUP_REMOTE_DEST=offsite:bucket/tp\nTP_BACKUP_EXCLUDE_DBS=ticks.sqlite\nTP_BACKUP_RSYNC_KNOWN_HOSTS=/etc/trading-platform-backup/known_hosts\n');
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), '/var/backups/trading-platform|21|rclone|offsite:bucket/tp|ticks.sqlite');

  // Unknown key rejected
  const badKey = runConf('UNKNOWN_KEY=123\n');
  assert.notEqual(badKey.status, 0);
  assert.match(badKey.stderr, /不支持的配置项：UNKNOWN_KEY/);

  // Arbitrary shell command syntax rejected without execution
  const shellCmd = runConf('echo pwned\n');
  assert.notEqual(shellCmd.status, 0);
  assert.match(shellCmd.stderr, /无法解析的行/);
  assert.doesNotMatch(shellCmd.stdout, /pwned/);

  // Command substitution in value is treated strictly as literal string (never executed)
  const cmdSubst = runConf('TP_BACKUP_REMOTE_DEST=$(echo SHOULD_NOT_RUN)\n');
  assert.equal(cmdSubst.status, 0, cmdSubst.stderr);
  assert.equal(cmdSubst.stdout.trim(), '/var/backups/trading-platform|14|off|$(echo SHOULD_NOT_RUN)|');
});

test('L201 受控恢复引擎（restore_helper.py）：现场流式备份、原子替换、旁路与 L207 清理及符号链接拒绝', t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境缺少支持 sqlite3.backup 的 Python');
    return;
  }
  const root = makeSandbox(t);
  const helperRestore = join(root, 'restore_helper.py');
  writeFileSync(helperRestore, RESTORE_PY, 'utf8');

  const liveDir = join(root, 'live-data');
  const snapDir = join(root, 'pre-restore-data');
  const srcPayload = join(root, 'payload');
  mkdirSync(liveDir);
  mkdirSync(srcPayload);

  // Seed live dir with DB + stale WAL/SHM + all 4 L207 revocable files
  writeFileSync(join(liveDir, 'executor-live.sqlite'), 'old-db-bytes');
  writeFileSync(join(liveDir, 'executor-live.sqlite-wal'), 'stale-wal');
  writeFileSync(join(liveDir, 'executor-live.sqlite-shm'), 'stale-shm');
  writeFileSync(join(liveDir, 'read-token.json'), '{"tokens":[]}');
  writeFileSync(join(liveDir, 'http-session'), 'sess');
  writeFileSync(join(liveDir, 'access-url'), 'http://127.0.0.1:4720/?k=1');
  writeFileSync(join(liveDir, '.read-token-start-pending'), '');

  // 1. Live snapshot via pipe (export-live-dir -> receive-live-dir)
  const exp = spawnSync(py, ['-I', '-B', helperRestore, 'export-live-dir', liveDir, 'any', '0'], { maxBuffer: 16 * 1024 * 1024 });
  assert.equal(exp.status, 0, exp.stderr.toString('utf8'));
  const rec = spawnSync(py, ['-I', '-B', helperRestore, 'receive-live-dir', snapDir], { input: exp.stdout, encoding: 'utf8' });
  assert.equal(rec.status, 0, rec.stderr);
  assert.equal(readFileSync(join(snapDir, 'executor-live.sqlite-wal'), 'utf8'), 'stale-wal');
  assert.equal(readFileSync(join(snapDir, 'access-url'), 'utf8'), 'http://127.0.0.1:4720/?k=1');

  // 2. Atomic install-file replaces DB & cleans stale -wal / -shm, and preserves 0-byte .hold
  const newDbSrc = join(srcPayload, 'executor-live.sqlite');
  writeFileSync(newDbSrc, 'restored-db-bytes');
  const streamDb = spawnSync(py, ['-I', '-B', helperRestore, 'stream-verified-file', newDbSrc]);
  assert.equal(streamDb.status, 0);
  const instDb = spawnSync(py, ['-I', '-B', helperRestore, 'install-file', liveDir, 'executor-live.sqlite', '1', 'any', '0'], {
    input: streamDb.stdout,
    encoding: 'utf8',
  });
  assert.equal(instDb.status, 0, instDb.stderr);
  assert.equal(readFileSync(join(liveDir, 'executor-live.sqlite'), 'utf8'), 'restored-db-bytes');
  assert.equal(existsSync(join(liveDir, 'executor-live.sqlite-wal')), false);
  assert.equal(existsSync(join(liveDir, 'executor-live.sqlite-shm')), false);

  const holdName = 'crossex-koru-0123456789abcdef.hold';
  const holdSrc = join(srcPayload, holdName);
  writeFileSync(holdSrc, '');
  const streamHold = spawnSync(py, ['-I', '-B', helperRestore, 'stream-verified-file', holdSrc]);
  assert.equal(streamHold.status, 0);
  const instHold = spawnSync(py, ['-I', '-B', helperRestore, 'install-file', liveDir, holdName, '0', 'any', '0'], {
    input: streamHold.stdout,
    encoding: 'utf8',
  });
  assert.equal(instHold.status, 0, instHold.stderr);
  assert.equal(existsSync(join(liveDir, holdName)), true);

  // 3. clean-revocable removes all 4 L207 files (including access-url)
  const cleaned = spawnSync(py, ['-I', '-B', helperRestore, 'clean-revocable', liveDir, 'any'], { encoding: 'utf8' });
  assert.equal(cleaned.status, 0, cleaned.stderr);
  for (const rev of ['read-token.json', 'http-session', 'access-url', '.read-token-start-pending']) {
    assert.equal(existsSync(join(liveDir, rev)), false, `应清理 L207 文件 ${rev}`);
  }

  // 4. Failure paths (L201): symlink planted in liveDir rejected by export-live-dir, install-file, and clean-revocable
  const outsideDir = join(root, 'outside');
  mkdirSync(outsideDir);
  const symName = 'target.json';
  symlinkSync(outsideDir, join(liveDir, symName), process.platform === 'win32' ? 'junction' : 'dir');
  const expBad = spawnSync(py, ['-I', '-B', helperRestore, 'export-live-dir', liveDir, 'any', '0'], { encoding: 'utf8' });
  assert.notEqual(expBad.status, 0);
  assert.match(expBad.stderr, /符号链接/);

  const instBad = spawnSync(py, ['-I', '-B', helperRestore, 'install-file', liveDir, symName, '0', 'any', '0'], {
    input: streamHold.stdout,
    encoding: 'utf8',
  });
  assert.notEqual(instBad.status, 0);
  assert.match(instBad.stderr, /符号链接|非普通文件/);
  rmSync(join(liveDir, symName));

  symlinkSync(outsideDir, join(liveDir, 'read-token.json'), process.platform === 'win32' ? 'junction' : 'dir');
  const cleanBad = spawnSync(py, ['-I', '-B', helperRestore, 'clean-revocable', liveDir, 'any'], { encoding: 'utf8' });
  assert.notEqual(cleanBad.status, 0);
  assert.match(cleanBad.stderr, /符号链接|非普通文件/);
});

test('P1-4 自定义 secretsFile 属主隔离：服务账户 config.json 禁止收编 root 属主文件，保留名被忽略', t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境缺少支持 sqlite3.backup 的 Python');
    return;
  }
  const root = makeSandbox(t);
  const helperBackup = join(root, 'backup_helper.py');
  writeFileSync(helperBackup, BACKUP_PY, 'utf8');
  const confDir = join(root, 'conf');
  mkdirSync(confDir);
  writeFileSync(join(confDir, 'config.json'), JSON.stringify({ secretsFile: join(confDir, 'root-owned.json') }) + '\n');
  writeFileSync(join(confDir, 'root-owned.json'), '{"k":"v"}\n');

  // Exercise exact POSIX UID boundary logic via deterministic monkeypatch of os.lstat/os.fstat in backup_helper
  const harness = `
import importlib.util, os, stat, sys
spec = importlib.util.spec_from_file_location("bh", sys.argv[1])
bh = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bh)
conf_dir = sys.argv[2]
real_lstat, real_fstat, real_open = os.lstat, os.fstat, os.open
fd_map = {}
class FakeStat:
    def __init__(self, base, uid, mode=None):
        self.st_mode = mode if mode is not None else base.st_mode
        self.st_uid = uid
        self.st_nlink = 1
        self.st_dev = base.st_dev
        self.st_ino = base.st_ino
        self.st_size = base.st_size
def uid_for(path):
    bn = os.path.basename(os.path.normpath(path))
    if os.path.normpath(path) == os.path.normpath(conf_dir):
        return 0, stat.S_IFDIR | 0o750
    if bn == "config.json":
        return 999, stat.S_IFREG | 0o600
    if bn == "root-owned.json":
        return 0, stat.S_IFREG | 0o600
    return 999, stat.S_IFREG | 0o600
def fake_lstat(p):
    uid, mode = uid_for(p)
    return FakeStat(real_lstat(p), uid, mode)
def fake_open(p, flags, *a, **kw):
    fd = real_open(p, flags, *a, **kw)
    fd_map[fd] = p
    return fd
def fake_fstat(fd):
    p = fd_map.get(fd)
    if p is None:
        return real_fstat(fd)
    uid, mode = uid_for(p)
    return FakeStat(real_fstat(fd), uid, mode)
bh.is_posix = lambda: True
os.lstat, os.open, os.fstat = fake_lstat, fake_open, fake_fstat
bh.cmd_scan_group([conf_dir, "conf", "0,999", ""])
`;
  const rejected = spawnSync(py, ['-I', '-B', '-X', 'utf8', '-c', harness, helperBackup, confDir], { encoding: 'utf8' });
  assert.notEqual(rejected.status, 0, '服务账户 config.json 指向 root 属主自定义密钥必须被拒');
  assert.match(rejected.stderr, /文件属主不符/);

  // Same setup when custom secretsFile IS owned by service UID (999) succeeds
  writeFileSync(join(confDir, 'config.json'), JSON.stringify({ secretsFile: join(confDir, 'service-owned.json') }) + '\n');
  writeFileSync(join(confDir, 'service-owned.json'), '{"k":"v"}\n');
  const accepted = spawnSync(py, ['-I', '-B', '-X', 'utf8', '-c', harness, helperBackup, confDir], { encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  const parsed = JSON.parse(accepted.stdout) as { entries: Array<{ name: string; ownerRole: string }> };
  assert.deepEqual(parsed.entries.map(e => `${e.name}:${e.ownerRole}`), ['config.json:service', 'service-owned.json:service']);
});

test('P1-1 rsync SSH 同步参数与 P1-3 install.sh 组合升级/回滚/自定义配置目录保留', t => {
  const bash = nativeBash();
  if (!bash) {
    t.skip('当前环境缺少原生 bash');
    return;
  }
  const root = makeSandbox(t);
  const shellPath = (p: string) => p.replaceAll('\\', '/');

  // 1. Test sync_remote rsync SSH branch in deploy/backup.sh (with and without SSH key, plus bad known_hosts rejection)
  const backupSrc = readUnix('deploy/backup.sh');
  const syncStart = backupSrc.indexOf('sync_remote() {');
  const syncEnd = backupSrc.indexOf('\nif [[ "$REMOTE_MODE" != off ]]; then', syncStart);
  assert.ok(syncStart > 0 && syncEnd > syncStart);
  const syncFn = backupSrc.slice(syncStart, syncEnd);

  const runSync = (mode: string, dest: string, sshKey: string, knownHosts: string, khOk: boolean) => {
    const script = [
      'set -euo pipefail',
      'log() { :; }',
      'timeout() { shift 2; "$@"; }',
      'rsync() { printf "RSYNC:%s\\n" "$*"; }',
      'check_private_root_file() { return 0; }',
      `check_trusted_root_file() { return ${khOk ? 0 : 1}; }`,
      `REMOTE_MODE=${JSON.stringify(mode)} REMOTE_DEST=${JSON.stringify(dest)} RSYNC_SSH_KEY=${JSON.stringify(sshKey)} RSYNC_KNOWN_HOSTS=${JSON.stringify(knownHosts)} REMOTE_TIMEOUT=60`,
      'final_archive=/tmp/a.tar.gz final_sha=/tmp/a.tar.gz.sha256 RCLONE_CONFIG=/tmp/r.conf',
      syncFn,
      'sync_remote',
    ].join('\n') + '\n';
    return spawnSync(bash, ['--noprofile', '--norc', '-s'], { input: script, encoding: 'utf8' });
  };

  // Without SSH key, remote host:path still forces BatchMode + StrictHostKeyChecking + UserKnownHostsFile
  const noKey = runSync('rsync', 'backup@host:/srv/bk', '', '/etc/trading-platform-backup/known_hosts', true);
  assert.equal(noKey.status, 0, noKey.stderr);
  assert.match(noKey.stdout, /UserKnownHostsFile=\/etc\/trading-platform-backup\/known_hosts/);
  assert.match(noKey.stdout, /BatchMode=yes/);
  assert.match(noKey.stdout, /StrictHostKeyChecking=yes/);

  // With SSH key, passes -i <key> AND UserKnownHostsFile
  const withKey = runSync('rsync', 'backup@host:/srv/bk', '/etc/trading-platform-backup/id_ed25519', '/etc/trading-platform-backup/known_hosts', true);
  assert.equal(withKey.status, 0, withKey.stderr);
  assert.match(withKey.stdout, /-i \/etc\/trading-platform-backup\/id_ed25519/);
  assert.match(withKey.stdout, /UserKnownHostsFile=\/etc\/trading-platform-backup\/known_hosts/);

  // Invalid / untrusted known_hosts fails closed
  const badKh = runSync('rsync', 'backup@host:/srv/bk', '', '/etc/trading-platform-backup/known_hosts', false);
  assert.notEqual(badKh.status, 0);

  // 2. Test install.sh keep_installed monotonic rule (P1-3 #1)
  const installSrc = readUnix('deploy/install.sh');
  const keepStart = installSrc.indexOf('keep_installed=0');
  const keepEnd = installSrc.indexOf('\nif ((keep_installed)); then', keepStart);
  assert.ok(keepStart > 0 && keepEnd > keepStart);
  const keepBlock = installSrc.slice(keepStart, keepEnd);

  const relHasBackup = join(root, 'rel-has-backup');
  const relOld = join(root, 'rel-old');
  mkdirSync(join(relHasBackup, 'deploy'), { recursive: true });
  mkdirSync(join(relOld, 'src', 'service'), { recursive: true });
  writeFileSync(join(relHasBackup, 'deploy', 'backup.sh'), '');
  writeFileSync(join(relHasBackup, 'deploy', 'trading-platform-backup.service'), '');
  writeFileSync(join(relHasBackup, 'deploy', 'trading-platform-backup.timer'), '');

  const evalKeep = (installedRoot: string, flags: Record<string, number>) => {
    const vars = {
      set_password: 0, token_revocation_pending: 0, watch_change: 0, mev_change: 0, set_mev: 0,
      set_mev_remote: 0, dex_keys_change: 0, set_dex_keys: 0, backup_change: 0, enable_backup: 0,
      import_workbench: 0, ...flags,
    };
    const assigns = Object.entries(vars).map(([k, v]) => `${k}=${v}`).join(' ');
    const script = [
      'set -euo pipefail',
      `SERVICE=trading-platform version='' package_dir='' installed_sha=${'a'.repeat(64)}`,
      `APP_DIR=${JSON.stringify(shellPath(root))} installed_root=${JSON.stringify(shellPath(installedRoot))}`,
      assigns,
      keepBlock,
      'printf "%s\\n" "$keep_installed"',
    ].join('\n') + '\n';
    const r = spawnSync(bash, ['--noprofile', '--norc', '-s'], { input: script, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return Number(r.stdout.trim());
  };

  assert.equal(evalKeep(relHasBackup, { backup_change: 1, enable_backup: 1 }), 1, '已含备份组件时 --enable-backup 沿用现版');
  assert.equal(evalKeep(relOld, { backup_change: 1, enable_backup: 1 }), 0, '旧版缺备份组件时 --enable-backup 触发升级');
  assert.equal(evalKeep(relOld, { backup_change: 1 }), 1, '单独 --disable-backup 沿用现版');
  assert.equal(evalKeep(relHasBackup, { mev_change: 1, set_mev: 1, backup_change: 1, enable_backup: 1 }), 0, '--set-mev 缺模块 + --enable-backup 不得覆盖强制升级');
  assert.equal(evalKeep(relHasBackup, { dex_keys_change: 1, set_dex_keys: 1, backup_change: 1 }), 0, '--set-dex-keys 缺模块 + --disable-backup 不得覆盖强制升级');
  assert.equal(evalKeep(relHasBackup, { import_workbench: 1, backup_change: 1, enable_backup: 1 }), 0, '--import-workbench + --enable-backup 不得跳过升级');

  // 3. Test install.sh reconcile_backup rollback isolation & BACKUP_CONF_DIR preservation (P1-3 #2 & #3)
  const recStart = installSrc.indexOf('reconcile_backup() {');
  const recEnd = installSrc.indexOf('\nactivate_candidate() {', recStart);
  const pathFnStart = installSrc.indexOf('installed_unit_path() {');
  const pathFnEnd = installSrc.indexOf('\nconfirm_page_directories() {', pathFnStart);
  assert.ok(recStart > 0 && recEnd > recStart && pathFnStart > 0 && pathFnEnd > pathFnStart);
  const recFn = installSrc.slice(recStart, recEnd);
  const pathFn = installSrc.slice(pathFnStart, pathFnEnd);

  const unitDir = join(root, 'units');
  const workDir = join(root, 'work');
  const prevTarget = join(root, 'prev-rel');
  const customBkPosix = '/var/backups/tp-test-custom';
  const customConfPosix = '/etc/tp-test-custom-conf';
  const defaultBkPosix = '/var/backups/tp-test-default';
  const defaultConfPosix = '/etc/tp-test-default-conf';
  mkdirSync(unitDir); mkdirSync(workDir);
  mkdirSync(join(prevTarget, 'deploy'), { recursive: true });
  writeFileSync(join(prevTarget, 'deploy', 'backup.sh'), '#!/usr/bin/env bash\n');
  writeFileSync(join(prevTarget, 'deploy', 'trading-platform-backup.service'), readUnix('deploy/trading-platform-backup.service'));
  writeFileSync(join(prevTarget, 'deploy', 'trading-platform-backup.timer'), readUnix('deploy/trading-platform-backup.timer'));
  // Existing managed unit points to customBkPosix and customConfPosix
  const existingSvc = readUnix('deploy/trading-platform-backup.service')
    .replaceAll('@APP_DIR@', '/opt/tp-test-app')
    .replaceAll('@CONF_DIR@', '/etc/tp-test-conf')
    .replaceAll('@DEX_CONF_DIR@', '/etc/tp-test-dex')
    .replaceAll('@DATA_DIR@', '/var/lib/tp-test-data')
    .replaceAll('@IMPORT_DIR@', '/var/lib/tp-test-import')
    .replaceAll('@UPDATE_DIR@', '/var/lib/tp-test-update')
    .replaceAll('@BACKUP_DIR@', customBkPosix)
    .replaceAll('@BACKUP_CONF_DIR@', customConfPosix);
  writeFileSync(join(unitDir, 'trading-platform-backup.service'), existingSvc);
  writeFileSync(join(unitDir, 'trading-platform-backup.timer'), readUnix('deploy/trading-platform-backup.timer'));

  const runReconcile = (mode: 'rollback' | 'apply', extraVars: string) => {
    const script = [
      'set -euo pipefail',
      'SERVICE=trading-platform TEST_MODE=1',
      `UNIT_DIR=${JSON.stringify(shellPath(unitDir))} work_dir=${JSON.stringify(shellPath(workDir))}`,
      'APP_DIR=/opt/tp-test-app CONF_DIR=/etc/tp-test-conf DEX_CONF_DIR=/etc/tp-test-dex',
      'DATA_DIR=/var/lib/tp-test-data IMPORT_DIR=/var/lib/tp-test-import UPDATE_DIR=/var/lib/tp-test-update',
      `BACKUP_DIR=${defaultBkPosix} BACKUP_CONF_DIR=${defaultConfPosix}`,
      extraVars,
      'changes=() skipped=() keep_called=0 status_dir_called=0 schedule_state=""',
      'log() { :; }',
      'is_unit_masked() { return 1; }',
      'mode_denies_other_writers() { return 0; }',
      'owned_backup_unit() { [[ -f "$1" ]] && grep -Fxq "# Managed by trading-platform: automated backup v1" "$1"; }',
      'validate_backup_paths() { return 0; }',
      'ensure_private_backup_dir() { return 0; }',
      'ensure_backup_status_dir() { status_dir_called=$((status_dir_called + 1)); }',
      'write_backup_schedule_state() { schedule_state=$1; }',
      'update_backup_keep_conf() { keep_called=1; }',
      'put_file() { cp "$1" "$2"; }',
      'render_to() { sed -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@CONF_DIR@|$CONF_DIR|g" -e "s|@DEX_CONF_DIR@|$DEX_CONF_DIR|g" -e "s|@DATA_DIR@|$DATA_DIR|g" -e "s|@IMPORT_DIR@|$IMPORT_DIR|g" -e "s|@UPDATE_DIR@|$UPDATE_DIR|g" -e "s|@BACKUP_DIR@|$BACKUP_DIR|g" -e "s|@BACKUP_CONF_DIR@|$BACKUP_CONF_DIR|g" "$1" >"$2"; }',
      pathFn,
      recFn,
      `reconcile_backup ${JSON.stringify(shellPath(prevTarget))} ${mode}`,
      'printf "%s|%s|%s|%s|%s|%s\\n" "$BACKUP_DIR" "$BACKUP_CONF_DIR" "$keep_called" "$status_dir_called" "$schedule_state" "$(test -f "$UNIT_DIR/trading-platform-backup.timer" && echo kept || echo gone)"',
    ].join('\n') + '\n';
    return spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
    });
  };

  // Rollback invocation when failed command passed --disable-backup & --backup-keep 99 must preserve existing units & custom dirs
  const rb = runReconcile(
    'rollback',
    'enable_backup=0 disable_backup=1 backup_keep_arg=99 backup_dir_explicit=1 backup_conf_explicit=1',
  );
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(rb.stdout.trim(), `${customBkPosix}|${customConfPosix}|0|1|1|kept`);

  // Routine upgrade without explicit backup overrides also preserves custom BACKUP_DIR and BACKUP_CONF_DIR
  const upg = runReconcile(
    'apply',
    'enable_backup=0 disable_backup=0 backup_keep_arg="" backup_dir_explicit=0 backup_conf_explicit=0',
  );
  assert.equal(upg.status, 0, upg.stderr);
  assert.equal(upg.stdout.trim(), `${customBkPosix}|${customConfPosix}|0|1|1|kept`);

  // Explicit --disable-backup writes schedule_state=0 and removes managed units
  const dis = runReconcile(
    'apply',
    'enable_backup=0 disable_backup=1 backup_keep_arg="" backup_dir_explicit=0 backup_conf_explicit=0',
  );
  assert.equal(dis.status, 0, dis.stderr);
  assert.equal(dis.stdout.trim(), `${defaultBkPosix}|${defaultConfPosix}|0|0|0|gone`);

  // P1-2: --disable-backup when no managed unit exists yet manual status.json exists STILL writes schedule_state=0
  const manualAppDir = join(root, 'manual-app');
  mkdirSync(join(manualAppDir, 'backup-status'), { recursive: true });
  writeFileSync(join(manualAppDir, 'backup-status', 'status.json'), '{"schemaVersion":1}\n');
  const disManualScript = [
    'set -euo pipefail',
    'SERVICE=trading-platform TEST_MODE=1',
    `UNIT_DIR=${JSON.stringify(shellPath(join(root, 'empty-units')))} work_dir=${JSON.stringify(shellPath(workDir))}`,
    `APP_DIR=${JSON.stringify(shellPath(manualAppDir))} CONF_DIR=/etc/tp-test-conf DEX_CONF_DIR=/etc/tp-test-dex`,
    'DATA_DIR=/var/lib/tp-test-data IMPORT_DIR=/var/lib/tp-test-import UPDATE_DIR=/var/lib/tp-test-update',
    `BACKUP_DIR=${defaultBkPosix} BACKUP_CONF_DIR=${defaultConfPosix}`,
    'enable_backup=0 disable_backup=1 backup_keep_arg="" backup_dir_explicit=0 backup_conf_explicit=0',
    'changes=() skipped=() schedule_state=""',
    'log() { :; }',
    'is_unit_masked() { return 1; }',
    'owned_backup_unit() { return 1; }',
    'write_backup_schedule_state() { schedule_state=$1; }',
    recFn,
    `reconcile_backup ${JSON.stringify(shellPath(prevTarget))} apply`,
    'printf "%s\\n" "$schedule_state"',
  ].join('\n') + '\n';
  mkdirSync(join(root, 'empty-units'), { recursive: true });
  const disManual = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
    input: disManualScript,
    encoding: 'utf8',
    env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
  });
  assert.equal(disManual.status, 0, disManual.stderr);
  assert.equal(disManual.stdout.trim(), '0', '手工跑过 backup.sh 留下 status.json 时 --disable-backup 必须写 schedule.json enabled=false');
});

test('P1-B3: backup.sh / restore.sh 按白名单安全闭环备份、校验、演练、现场快照与恢复 DATA_DIR/perpetual/opportunity-alerts.json', async t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境缺少支持 sqlite3.backup 的 Python');
    return;
  }
  const root = makeSandbox(t);
  const helperBackup = join(root, 'backup_helper.py');
  const helperRestore = join(root, 'restore_helper.py');
  writeFileSync(helperBackup, BACKUP_PY, 'utf8');
  writeFileSync(helperRestore, RESTORE_PY, 'utf8');

  const dataDir = join(root, 'data');
  const perpDir = join(dataDir, 'perpetual');
  const otherDir = join(dataDir, 'unlisted');
  const stageRoot = join(root, 'stage');
  const backupId = 'tp-backup-20261219T120000Z';
  const bundleDir = join(stageRoot, backupId);
  const outArchive = join(root, `${backupId}.tar.gz`);
  const outSha = join(root, `${backupId}.tar.gz.sha256`);
  mkdirSync(perpDir, { recursive: true });
  mkdirSync(otherDir, { recursive: true });
  mkdirSync(bundleDir, { recursive: true });

  const alertsPayload = JSON.stringify({ version: 1, revision: 9, config: { enabled: true, rules: [{ id: 'r1' }] } }) + '\n';
  writeFileSync(join(perpDir, 'opportunity-alerts.json'), alertsPayload, 'utf8');
  writeFileSync(join(perpDir, 'unlisted-secret.json'), '{"ignore":true}\n', 'utf8');
  writeFileSync(join(otherDir, 'evil.json'), '{"ignore":true}\n', 'utf8');

  // 1. scan-group discovers ONLY whitelisted perpetual/opportunity-alerts.json (ignores unlisted subdirs/files).
  const scanRes = spawnSync(py, ['-I', '-B', helperBackup, 'scan-group', dataDir, 'data', 'any', ''], { encoding: 'utf8' });
  assert.equal(scanRes.status, 0, scanRes.stderr);
  const scanJson = JSON.parse(scanRes.stdout) as { entries: Array<{ name: string; kind: string; ownerRole: string }> };
  assert.deepEqual(scanJson.entries, [{ name: 'perpetual/opportunity-alerts.json', kind: 'state', ownerRole: 'service' }]);

  // 2. stream-subfile rejects non-whitelisted path and streams whitelisted file cleanly.
  const badSub = spawnSync(py, ['-I', '-B', helperBackup, 'stream-subfile', dataDir, 'perpetual/unlisted-secret.json', 'any', '1048576'], { encoding: 'utf8' });
  assert.notEqual(badSub.status, 0, '非白名单子目录文件必须被 stream-subfile 拒绝');

  const streamRes = spawnSync(py, ['-I', '-B', helperBackup, 'stream-subfile', dataDir, 'perpetual/opportunity-alerts.json', 'any', '1048576']);
  assert.equal(streamRes.status, 0, streamRes.stderr.toString('utf8'));
  const stagedAlerts = join(bundleDir, 'data', 'perpetual', 'opportunity-alerts.json');
  const recvRes = spawnSync(py, ['-I', '-B', helperBackup, 'receive-stream', stagedAlerts], { input: streamRes.stdout });
  assert.equal(recvRes.status, 0, recvRes.stderr.toString('utf8'));
  const meta = JSON.parse(recvRes.stdout.toString('utf8')) as { size: number; sha256: string };

  writeFileSync(join(bundleDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    backupId,
    createdAt: '2026-12-19T12:00:00Z',
    platformVersion: 'v0.330.0',
    entries: [{
      path: 'data/perpetual/opportunity-alerts.json',
      group: 'data',
      name: 'perpetual/opportunity-alerts.json',
      kind: 'state',
      size: meta.size,
      sha256: meta.sha256,
      mode: '0600',
      ownerRole: 'service',
    }],
    excluded: [],
    warnings: [],
  }, null, 2) + '\n', 'utf8');

  const packRes = spawnSync(py, ['-I', '-B', helperBackup, 'pack-archive', stageRoot, backupId, outArchive, outSha], { encoding: 'utf8' });
  assert.equal(packRes.status, 0, packRes.stderr);

  // 3. restore verify-and-extract & materialize-drill succeed and preserve content.
  const extractDir = join(root, 'extract');
  const verifyRes = spawnSync(py, ['-I', '-B', helperRestore, 'verify-and-extract', outArchive, outSha, extractDir], { encoding: 'utf8' });
  assert.equal(verifyRes.status, 0, verifyRes.stderr);
  const drillDir = join(root, 'drill');
  const drillRes = spawnSync(py, ['-I', '-B', helperRestore, 'materialize-drill', join(extractDir, backupId), drillDir], { encoding: 'utf8' });
  assert.equal(drillRes.status, 0, drillRes.stderr);
  assert.equal(readFileSync(join(drillDir, 'data', 'perpetual', 'opportunity-alerts.json'), 'utf8'), alertsPayload);

  // 4. pre-restore live snapshot (export-live-dir -> receive-live-dir) preserves perpetual/opportunity-alerts.json!
  const preRestoreDst = join(root, 'pre-restore-data');
  const expRes = spawnSync(py, ['-I', '-B', helperRestore, 'export-live-dir', dataDir, 'any', '0', '1']);
  assert.equal(expRes.status, 0, expRes.stderr.toString('utf8'));
  const recLiveRes = spawnSync(py, ['-I', '-B', helperRestore, 'receive-live-dir', preRestoreDst], { input: expRes.stdout });
  assert.equal(recLiveRes.status, 0, recLiveRes.stderr.toString('utf8'));
  assert.equal(readFileSync(join(preRestoreDst, 'perpetual', 'opportunity-alerts.json'), 'utf8'), alertsPayload);

  // 5. install-file atomically creates perpetual/ and installs opportunity-alerts.json, rejecting non-whitelisted subpaths!
  const freshDataDir = join(root, 'fresh-data');
  mkdirSync(freshDataDir);
  const streamedFile = spawnSync(py, ['-I', '-B', helperRestore, 'stream-verified-file', join(extractDir, backupId, 'data', 'perpetual', 'opportunity-alerts.json')]);
  assert.equal(streamedFile.status, 0, streamedFile.stderr.toString('utf8'));
  const badInstall = spawnSync(py, ['-I', '-B', helperRestore, 'install-file', freshDataDir, 'perpetual/evil.json', '0', 'any', '0'], { input: streamedFile.stdout });
  assert.notEqual(badInstall.status, 0, 'install-file 必须拒绝非白名单子目录文件');
  const okInstall = spawnSync(py, ['-I', '-B', helperRestore, 'install-file', freshDataDir, 'perpetual/opportunity-alerts.json', '0', 'any', '0'], { input: streamedFile.stdout });
  assert.equal(okInstall.status, 0, okInstall.stderr.toString('utf8'));
  assert.equal(readFileSync(join(freshDataDir, 'perpetual', 'opportunity-alerts.json'), 'utf8'), alertsPayload);
});

test('P1-B4 & P2-9/10/11: 部署脚本回滚保留备份、路径字符集/符号链接校验、原子恢复与 bash -n 静态核验', t => {
  const mevSh = readUnix('deploy/install-mev-worker.sh');
  const watchSh = readUnix('deploy/install-watch.sh');
  const installSh = readUnix('deploy/install.sh');
  const mainWatchPy = readUnix('deploy/main-watch/main_watch.py');

  // P1-B4: rollback_worker tracks restore_failed and cleanup_install preserves $backup_dir on failure.
  assert.match(mevSh, /local restore_failed=0/);
  assert.match(mevSh, /return "\$restore_failed"/);
  assert.match(mevSh, /if ! rollback_worker; then/);
  assert.match(mevSh, /preserve_backup=1/);
  assert.match(mevSh, /backup_dir=\$\(mktemp -d "\$APP_DIR\/\.backup\.XXXXXXXX"\)/);

  // P2-9: dir charset/non-root/non-overlap validation, tar --no-same-permissions, ! -L lock, atomic sha256 write.
  assert.match(mevSh, /worker_dir.*=~\s*\^\/\[\[:alnum:\]_\.\/\+\-\]\+\$/);
  assert.match(mevSh, /--no-same-owner --no-same-permissions/);
  assert.match(mevSh, /\[\[ ! -L "\$APP_DIR\/\.install\.lock" \]\]/);
  assert.match(mevSh, /applied_tmp=\$\(mktemp "\$APP_DIR\/\.mev-worker-applied-sha256\.XXXXXXXX"\)/);

  // P2-10: main_watch.py disables HTTP redirects; install-watch.sh uses atomic restore_atomic.
  assert.match(mainWatchPy, /class _NoRedirectHandler\(urllib\.request\.HTTPRedirectHandler\)/);
  assert.doesNotMatch(mainWatchPy, /urllib\.request\.urlopen\(/);
  assert.match(watchSh, /restore_atomic\(\)/);
  assert.match(watchSh, /restore_atomic "\$backup\/\$index" "\$target"/);

  // P2-11: install.sh validates TP_{APP,CONF,DATA,IMPORT,DEX_CONF,UPDATE}_DIR charset and ! -L.
  assert.match(installSh, /for platform_dir in "\$APP_DIR" "\$CONF_DIR" "\$DATA_DIR" "\$IMPORT_DIR" "\$DEX_CONF_DIR" "\$UPDATE_DIR"; do/);
  assert.match(installSh, /\[\[ ! -L "\$platform_dir" \]\]/);

  const bash = nativeBash();
  if (!bash) {
    t.skip('当前环境缺少原生 bash');
    return;
  }
  for (const rel of ['deploy/install-mev-worker.sh', 'deploy/install-watch.sh', 'deploy/install.sh', 'deploy/backup.sh', 'deploy/restore.sh']) {
    const res: SpawnSyncReturns<string> = spawnSync(bash, ['-n', join(ROOT, rel)], { encoding: 'utf8' });
    assert.equal(res.status, 0, `${rel} bash -n 失败：${res.stderr}`);
  }
});

test('#258 脱敏状态原子写入契约（TP_STATUS_PY / TP_RESTORE_STATUS_PY）：失败不刷 lastSuccessAt、三阶段隔离、零敏感泄露与符号链接拒绝', t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境缺少支持 sqlite3.backup 的 Python');
    return;
  }
  const root = makeSandbox(t);
  const statusPy = join(root, 'backup_status.py');
  const restoreStatusPy = join(root, 'restore_status.py');
  writeFileSync(statusPy, extractHeredoc(readUnix('deploy/backup.sh'), 'TP_STATUS_PY'), 'utf8');
  writeFileSync(restoreStatusPy, extractHeredoc(readUnix('deploy/restore.sh'), 'TP_RESTORE_STATUS_PY'), 'utf8');

  const statusDir = join(root, 'backup-status');
  const statusFile = join(statusDir, 'status.json');
  const runBackupStatus = (args: string[]) =>
    spawnSync(py, ['-I', '-B', statusPy, statusFile, ...args], { encoding: 'utf8' });
  const runRestoreStatus = (args: string[]) =>
    spawnSync(py, ['-I', '-B', restoreStatusPy, statusFile, ...args], { encoding: 'utf8' });

  // 1. Local success records lastSuccessAt / firstSuccessAt / lastSuccessBackupId and strips commit hash from version
  let res = runBackupStatus([
    'local', '1', '0', 'v0.381.0 a683d204', 'tp-backup-20261224T031500Z', '', '1',
    JSON.stringify({ entryCount: 11, nowIso: '2026-12-24T03:15:10Z' }),
  ]);
  assert.equal(res.status, 0, res.stderr);
  let doc = JSON.parse(readFileSync(statusFile, 'utf8')) as Record<string, any>;
  assert.equal(doc.schemaVersion, 1);
  assert.equal(doc.local.ok, true);
  assert.equal(doc.local.exitCode, 0);
  assert.equal(doc.local.version, 'v0.381.0');
  assert.equal(doc.local.backupId, 'tp-backup-20261224T031500Z');
  assert.equal(doc.local.lastSuccessAt, '2026-12-24T03:15:10Z');
  assert.equal(doc.local.firstSuccessAt, '2026-12-24T03:15:10Z');
  assert.equal(doc.local.lastSuccessBackupId, 'tp-backup-20261224T031500Z');
  assert.equal(doc.local.entryCount, 11);
  assert.equal(doc.local.reason, null);

  // 2. Remote success updates remote without clobbering local
  res = runBackupStatus([
    'remote', '1', '0', 'v0.381.0', 'tp-backup-20261224T031500Z', '', '1',
    JSON.stringify({ enabled: true, mode: 'rclone', nowIso: '2026-12-24T03:15:25Z' }),
  ]);
  assert.equal(res.status, 0, res.stderr);
  doc = JSON.parse(readFileSync(statusFile, 'utf8')) as Record<string, any>;
  assert.equal(doc.local.lastSuccessAt, '2026-12-24T03:15:10Z');
  assert.equal(doc.remote.enabled, true);
  assert.equal(doc.remote.mode, 'rclone');
  assert.equal(doc.remote.ok, true);
  assert.equal(doc.remote.lastSuccessAt, '2026-12-24T03:15:25Z');

  // 3. Local failure MUST NOT refresh lastSuccessAt / firstSuccessAt / lastSuccessBackupId, and preserves remote
  res = runBackupStatus([
    'local', '0', '1', 'v0.381.0', 'tp-backup-20261225T031500Z', 'snapshot_failed', '1',
    JSON.stringify({ nowIso: '2026-12-25T03:15:12Z' }),
  ]);
  assert.equal(res.status, 0, res.stderr);
  doc = JSON.parse(readFileSync(statusFile, 'utf8')) as Record<string, any>;
  assert.equal(doc.local.ok, false);
  assert.equal(doc.local.exitCode, 1);
  assert.equal(doc.local.lastAttemptAt, '2026-12-25T03:15:12Z');
  assert.equal(doc.local.lastSuccessAt, '2026-12-24T03:15:10Z', '本地失败绝不刷新 lastSuccessAt');
  assert.equal(doc.local.firstSuccessAt, '2026-12-24T03:15:10Z');
  assert.equal(doc.local.lastSuccessBackupId, 'tp-backup-20261224T031500Z');
  assert.equal(doc.local.reason, 'snapshot_failed');
  assert.equal(doc.remote.ok, true, '本地失败不得覆盖 remote 段落');

  // 4. Local succeeds on Dec 25, then remote fails (exit 3): local stays ok=true, remote keeps prior lastSuccessAt
  res = runBackupStatus([
    'local', '1', '0', 'v0.381.0', 'tp-backup-20261225T032000Z', '', '1',
    JSON.stringify({ entryCount: 12, nowIso: '2026-12-25T03:20:05Z' }),
  ]);
  assert.equal(res.status, 0, res.stderr);
  res = runBackupStatus([
    'remote', '0', '3', 'v0.381.0', 'tp-backup-20261225T032000Z', 'remote_sync_failed', '1',
    JSON.stringify({ enabled: true, mode: 'rclone', nowIso: '2026-12-25T03:20:20Z' }),
  ]);
  assert.equal(res.status, 0, res.stderr);
  doc = JSON.parse(readFileSync(statusFile, 'utf8')) as Record<string, any>;
  assert.equal(doc.local.ok, true);
  assert.equal(doc.local.backupId, 'tp-backup-20261225T032000Z');
  assert.equal(doc.local.firstSuccessAt, '2026-12-24T03:15:10Z', '首次成功时点跨多次成功保持不变');
  assert.equal(doc.remote.ok, false);
  assert.equal(doc.remote.exitCode, 3);
  assert.equal(doc.remote.lastAttemptAt, '2026-12-25T03:20:20Z');
  assert.equal(doc.remote.lastSuccessAt, '2026-12-24T03:15:25Z', '异地失败绝不刷新 remote.lastSuccessAt');
  assert.equal(doc.remote.lastSuccessBackupId, 'tp-backup-20261224T031500Z');
  assert.equal(doc.remote.backupId, 'tp-backup-20261225T032000Z');
  assert.equal(doc.remote.reason, 'remote_sync_failed');

  // 5. Restore drill (--drill) success -> failure preserves drill.lastSuccessAt & keeps local/remote untouched
  res = runRestoreStatus([
    '1', '0', 'v0.381.0', 'tp-backup-20261225T032000Z', '', '1',
    JSON.stringify({ mode: 'drill', sqliteCount: 4, nowIso: '2026-12-25T04:00:00Z' }),
  ]);
  assert.equal(res.status, 0, res.stderr);
  res = runRestoreStatus([
    '0', '1', 'v0.381.0', 'tp-backup-20261225T032000Z', 'verify_failed', '1',
    JSON.stringify({ mode: 'dry-run', nowIso: '2026-12-25T05:00:00Z' }),
  ]);
  assert.equal(res.status, 0, res.stderr);
  doc = JSON.parse(readFileSync(statusFile, 'utf8')) as Record<string, any>;
  assert.equal(doc.local.ok, true);
  assert.equal(doc.remote.ok, false);
  assert.equal(doc.drill.mode, 'dry-run');
  assert.equal(doc.drill.ok, false);
  assert.equal(doc.drill.exitCode, 1);
  assert.equal(doc.drill.lastAttemptAt, '2026-12-25T05:00:00Z');
  assert.equal(doc.drill.lastSuccessAt, '2026-12-25T04:00:00Z', '演练失败绝不刷新 drill.lastSuccessAt');
  assert.equal(doc.drill.lastSuccessBackupId, 'tp-backup-20261225T032000Z');
  assert.equal(doc.drill.reason, 'verify_failed');

  // 6. Strict sanitization: paths, remote URLs, buckets, hosts, tokens are NEVER written into status.json
  res = runBackupStatus([
    'remote', '0', '3', 'v0.381.0/etc/secrets', '/var/backups/tp-backup-20261225T032000Z.tar.gz',
    'https://user:supersecret@s3.example.invalid/private-bucket', '1',
    JSON.stringify({ enabled: true, mode: 'rclone', nowIso: '2026-12-25T06:00:00Z' }),
  ]);
  assert.equal(res.status, 0, res.stderr);
  const rawAfter = readFileSync(statusFile, 'utf8');
  for (const forbidden of ['/etc/', '/var/backups', 'https://', 'supersecret', 's3.example.invalid', 'private-bucket']) {
    assert.equal(rawAfter.includes(forbidden), false, `脱敏状态文件不得包含敏感内容：${forbidden}`);
  }
  doc = JSON.parse(rawAfter) as Record<string, any>;
  assert.equal(doc.remote.version, 'unknown');
  assert.equal(doc.remote.backupId, null);
  assert.equal(doc.remote.reason, 'remote_sync_failed');

  // 7. L201 symlink rejection: status directory or status file symlink fails closed without modifying target
  const victim = join(root, 'victim-dir');
  mkdirSync(victim);
  const symDir = join(root, 'sym-status-dir');
  symlinkSync(victim, symDir, process.platform === 'win32' ? 'junction' : 'dir');
  const symRes = spawnSync(
    py,
    ['-I', '-B', statusPy, join(symDir, 'status.json'), 'local', '1', '0', 'v0.381.0', 'tp-backup-20261225T032000Z', '', '1', '{}'],
    { encoding: 'utf8' },
  );
  assert.notEqual(symRes.status, 0, '符号链接状态目录必须拒绝写入');
  assert.equal(existsSync(join(victim, 'status.json')), false, '符号链接目标目录绝不能被写入');

  // 8. Bash safety wrapper: path inside DATA_DIR is rejected with warning and exit 0 (never alters backup exit code)
  const bash = nativeBash();
  if (bash) {
    const backupSrc = readUnix('deploy/backup.sh');
    const safeStart = backupSrc.indexOf('status_path_safe() {');
    const safeEnd = backupSrc.indexOf('\nwrite_status_file() {', safeStart);
    assert.ok(safeStart > 0 && safeEnd > safeStart);
    const safeFn = backupSrc.slice(safeStart, safeEnd);
    const checkSafe = (targetFile: string) => {
      const script = [
        'set -euo pipefail',
        'APP_DIR=/opt/trading-platform DATA_DIR=/var/lib/trading-platform DEX_STATE=/var/lib/trading-platform-dex',
        'MARKET_STATE=/var/lib/trading-platform-market IMPORT_DIR=/var/lib/trading-platform-import UPDATE_DIR=/var/lib/trading-platform-update',
        'CONF_DIR=/etc/trading-platform DEX_CONF_DIR=/etc/trading-platform-dex BACKUP_DIR=/var/backups/trading-platform',
        'BACKUP_CONF=/etc/trading-platform-backup/backup.conf',
        safeFn,
        `status_path_safe ${JSON.stringify(targetFile)}`,
      ].join('\n') + '\n';
      return spawnSync(bash, ['--noprofile', '--norc', '-s'], { input: script, encoding: 'utf8', env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
    };
    assert.equal(checkSafe('/opt/trading-platform/backup-status/status.json').status, 0);
    assert.notEqual(checkSafe('/var/lib/trading-platform/status.json').status, 0, '禁止写入服务可写 DATA_DIR');
    assert.notEqual(checkSafe('/var/lib/trading-platform/sub/status.json').status, 0, '禁止写入 DATA_DIR 子目录');
    assert.notEqual(checkSafe('/var/backups/trading-platform/status.json').status, 0, '禁止写入私有 0700 BACKUP_DIR');
    assert.notEqual(checkSafe('/etc/trading-platform-backup/sub/status.json').status, 0, '禁止写入备份配置目录子目录');
    assert.notEqual(checkSafe('/opt/trading-platform/status.json').status, 0, '禁止直接写入 APP_DIR 根');

    // P2-3: restore.sh drill_status_path_safe also blocks BACKUP_DIR, BACKUP_CONF_DIR, and DRILL_DIR
    const restoreSrc = readUnix('deploy/restore.sh');
    const drillSafeStart = restoreSrc.indexOf('drill_status_path_safe() {');
    const drillSafeEnd = restoreSrc.indexOf('\nrecord_drill_status() {', drillSafeStart);
    assert.ok(drillSafeStart > 0 && drillSafeEnd > drillSafeStart);
    const drillSafeFn = restoreSrc.slice(drillSafeStart, drillSafeEnd);
    const checkDrillSafe = (targetFile: string) => {
      const script = [
        'set -euo pipefail',
        'APP_DIR=/opt/trading-platform DATA_DIR=/var/lib/trading-platform DEX_STATE=/var/lib/trading-platform-dex',
        'MARKET_STATE=/var/lib/trading-platform-market IMPORT_DIR=/var/lib/trading-platform-import UPDATE_DIR=/var/lib/trading-platform-update',
        'CONF_DIR=/etc/trading-platform DEX_CONF_DIR=/etc/trading-platform-dex',
        'TP_BACKUP_DIR=/var/backups/trading-platform TP_BACKUP_CONF_DIR=/etc/trading-platform-backup DRILL_DIR=/tmp/tp-drill-out',
        drillSafeFn,
        `drill_status_path_safe ${JSON.stringify(targetFile)}`,
      ].join('\n') + '\n';
      return spawnSync(bash, ['--noprofile', '--norc', '-s'], { input: script, encoding: 'utf8', env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
    };
    assert.equal(checkDrillSafe('/opt/trading-platform/backup-status/status.json').status, 0);
    assert.notEqual(checkDrillSafe('/var/backups/trading-platform/status.json').status, 0, 'restore.sh 禁止写入 BACKUP_DIR');
    assert.notEqual(checkDrillSafe('/etc/trading-platform-backup/sub/status.json').status, 0, 'restore.sh 禁止写入 BACKUP_CONF_DIR');
    assert.notEqual(checkDrillSafe('/tmp/tp-drill-out/status.json').status, 0, 'restore.sh 禁止写入 DRILL_DIR');
  }
});

test('P1-6: 重新启用 5 天前停用的自动备份（含历史成功与启用前旧失败）首周期内不误报警，超期或启用后新失败正常告警', async t => {
  const root = makeSandbox(t);
  const HOUR_MS = 3_600_000;
  const DAY_MS = 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

  // Case 1: Backup ran 5 days ago (drill 40 days ago), was disabled, and re-enabled today at T0.
  const t0 = Date.UTC(2026, 11, 27, 10, 0, 0);
  const statusDir1 = join(root, 'reenable-ok');
  mkdirSync(statusDir1, { recursive: true });
  const statusFile1 = join(statusDir1, 'status.json');
  const scheduleFile1 = join(statusDir1, 'schedule.json');

  const oldLocalIso = iso(t0 - 5 * DAY_MS);
  const oldDrillIso = iso(t0 - 40 * DAY_MS);
  writeFileSync(statusFile1, JSON.stringify({
    schemaVersion: 1,
    updatedAt: oldLocalIso,
    local: {
      lastAttemptAt: oldLocalIso,
      lastSuccessAt: oldLocalIso,
      firstSuccessAt: iso(t0 - 60 * DAY_MS),
      ok: true,
      exitCode: 0,
      version: 'v0.391.2',
      backupId: 'tp-backup-20261222T031500Z',
      lastSuccessBackupId: 'tp-backup-20261222T031500Z',
      entryCount: 14,
      reason: null,
    },
    remote: {
      enabled: true,
      mode: 'rclone',
      lastAttemptAt: oldLocalIso,
      lastSuccessAt: oldLocalIso,
      ok: true,
      exitCode: 0,
      version: 'v0.391.2',
      backupId: 'tp-backup-20261222T031500Z',
      lastSuccessBackupId: 'tp-backup-20261222T031500Z',
      reason: null,
    },
    drill: {
      mode: 'drill',
      lastAttemptAt: oldDrillIso,
      lastSuccessAt: oldDrillIso,
      ok: true,
      exitCode: 0,
      version: 'v0.391.2',
      backupId: 'tp-backup-20261117T031500Z',
      lastSuccessBackupId: 'tp-backup-20261117T031500Z',
      sqliteCount: 4,
      reason: null,
    },
  }, null, 2) + '\n', 'utf8');
  writeFileSync(scheduleFile1, JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    enabledAt: iso(t0),
  }, null, 2) + '\n', 'utf8');

  const clock1 = { now: t0 + 15_000 }; // 15s after install.sh --enable-backup
  const alerts1: string[] = [];
  const watch1 = createHealthWatch({
    notify: text => { alerts1.push(text); },
    backup: { statusFile: statusFile1, scheduleFile: scheduleFile1, requireRootOwner: false },
    now: () => clock1.now,
  });

  await watch1.tick();
  assert.equal(watch1.view().backup?.state, 'ok', '重启用 15 秒内不应判为 error/warn');
  assert.equal(watch1.view().backup?.local.state, 'ok');
  assert.equal(watch1.view().backup?.remote.state, 'ok');
  assert.equal(watch1.view().backup?.drill.state, 'ok');
  assert.equal(alerts1.length, 0, '停用 5 天后重新启用不得在首周期内误发飞书故障告警');

  // Still within 36h window (20h after re-enabling) -> zero alerts
  clock1.now = t0 + 20 * HOUR_MS;
  await watch1.tick();
  assert.equal(alerts1.length, 0);

  // Past 36h after re-enabling without any new backup -> local & remote overdue alerts fire, drill (35d) still within grace
  clock1.now = t0 + 37 * HOUR_MS;
  await watch1.tick();
  assert.equal(watch1.view().backup?.local.state, 'error');
  assert.equal(watch1.view().backup?.remote.state, 'warn');
  assert.equal(watch1.view().backup?.drill.state, 'ok');
  assert.equal(alerts1.some(a => a.startsWith('【本地备份异常】')), true);
  assert.equal(alerts1.some(a => a.startsWith('【异地备份同步异常】')), true);
  assert.equal(alerts1.some(a => a.startsWith('【灾备演练异常】')), false);

  // Past 35d after re-enabling without any new drill -> drill overdue alert fires
  clock1.now = t0 + 36 * DAY_MS;
  await watch1.tick();
  assert.equal(watch1.view().backup?.drill.state, 'warn');
  assert.equal(alerts1.some(a => a.startsWith('【灾备演练异常】')), true);

  // Case 2: Historical status.json has pre-enable FAILURES (lastAttemptAt < enabledAtMs).
  const statusDir2 = join(root, 'reenable-prev-fail');
  mkdirSync(statusDir2, { recursive: true });
  const statusFile2 = join(statusDir2, 'status.json');
  const scheduleFile2 = join(statusDir2, 'schedule.json');
  const prevSuccessIso = iso(t0 - 6 * DAY_MS);
  const prevFailIso = iso(t0 - 5 * DAY_MS);

  writeFileSync(statusFile2, JSON.stringify({
    schemaVersion: 1,
    updatedAt: prevFailIso,
    local: {
      lastAttemptAt: prevFailIso,
      lastSuccessAt: prevSuccessIso,
      firstSuccessAt: prevSuccessIso,
      ok: false,
      exitCode: 1,
      version: 'v0.391.2',
      backupId: 'tp-backup-20261222T031500Z',
      lastSuccessBackupId: 'tp-backup-20261221T031500Z',
      entryCount: null,
      reason: 'snapshot_failed',
    },
    remote: {
      enabled: true,
      mode: 'rsync',
      lastAttemptAt: prevFailIso,
      lastSuccessAt: prevSuccessIso,
      ok: false,
      exitCode: 3,
      version: 'v0.391.2',
      backupId: 'tp-backup-20261222T031500Z',
      lastSuccessBackupId: 'tp-backup-20261221T031500Z',
      reason: 'remote_sync_failed',
    },
    drill: {
      mode: 'dry-run',
      lastAttemptAt: prevFailIso,
      lastSuccessAt: oldDrillIso,
      ok: false,
      exitCode: 1,
      version: 'v0.391.2',
      backupId: 'tp-backup-20261222T031500Z',
      lastSuccessBackupId: 'tp-backup-20261117T031500Z',
      sqliteCount: null,
      reason: 'verify_failed',
    },
  }, null, 2) + '\n', 'utf8');
  writeFileSync(scheduleFile2, JSON.stringify({
    schemaVersion: 1,
    enabled: true,
    enabledAt: iso(t0),
  }, null, 2) + '\n', 'utf8');

  const clock2 = { now: t0 + 15_000 };
  const monitor2 = createBackupHealthMonitor({
    statusFile: statusFile2,
    scheduleFile: scheduleFile2,
    requireRootOwner: false,
    now: () => clock2.now,
  });

  const firstEval = await monitor2.check();
  assert.equal(firstEval.view.state, 'unknown');
  assert.equal(firstEval.view.local.state, 'unknown');
  assert.equal(firstEval.view.remote.state, 'unknown');
  assert.equal(firstEval.view.drill.state, 'unknown');
  assert.match(firstEval.view.local.detail, /等待启用后首轮/);
  assert.match(firstEval.view.remote.detail, /等待启用后首轮/);
  assert.match(firstEval.view.drill.detail, /等待启用后首轮/);
  assert.equal(firstEval.reports.every(r => r.problem === null), true, '启用前旧失败在首周期内不得告警');

  // If a NEW attempt after enabledAtMs fails (lastAttemptAt >= enabledAtMs), it MUST alert immediately with a fresh generation eventId!
  const postEnableFailIso = iso(t0 + 10 * 60_000);
  clock2.now = t0 + 11 * 60_000;
  const doc2 = JSON.parse(readFileSync(statusFile2, 'utf8')) as Record<string, any>;
  doc2.updatedAt = postEnableFailIso;
  doc2.local.lastAttemptAt = postEnableFailIso;
  writeFileSync(statusFile2, JSON.stringify(doc2, null, 2) + '\n', 'utf8');

  const secondEval = await monitor2.check();
  assert.equal(secondEval.view.local.state, 'error', '启用后新发生的失败必须立即报错');
  const localRep = secondEval.reports.find(r => r.key === 'backup:local');
  assert.ok(localRep?.problem);
  assert.notEqual(
    localRep?.eventId,
    stableBackupEventId('local', prevSuccessIso),
    '重启用世代的新失败应生成不同于停用前旧世代的事件ID，防止被 7 天 once 表静默吞没',
  );
});

test('P1-5 (1): backup.sh / restore.sh 基于 dir_fd+O_NOFOLLOW 闭环纳管 DATA_DIR/environment 与 asset.sqlite.cap-disputed-<64hex>（含超 128 字符争议标记与失败路径拒绝）', t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境缺少支持 sqlite3.backup 的 Python');
    return;
  }
  const root = makeSandbox(t);
  const helperBackup = join(root, 'backup_helper.py');
  const helperRestore = join(root, 'restore_helper.py');
  writeFileSync(helperBackup, BACKUP_PY, 'utf8');
  writeFileSync(helperRestore, RESTORE_PY, 'utf8');

  const dataDir = join(root, 'data');
  const capHash = createHash('sha256').update('rev-2026-12-27').digest('hex');
  const capDirName = `asset.sqlite.cap-disputed-${capHash}`;
  const capDir = join(dataDir, capDirName);
  const invalidCapDir = join(dataDir, 'asset.sqlite.cap-disputed-not64hex');
  const stageRoot = join(root, 'stage');
  const backupId = 'tp-backup-20261227T031500Z';
  const bundleDir = join(stageRoot, backupId);
  mkdirSync(capDir, { recursive: true });
  mkdirSync(invalidCapDir, { recursive: true });
  mkdirSync(bundleDir, { recursive: true });

  // Real capDisputeJournal marker with long hex key (> 128 chars total filename) + 0-byte payload
  const longScopeSlotHex = Buffer.from(`${'a'.repeat(40)}/${'b'.repeat(40)}`).toString('hex'); // 162 hex chars
  const longMarker = `${longScopeSlotHex}-1766800000000-01234567-89ab-4cde-8f01-23456789abcd`;
  assert.ok(longMarker.length > 128, '真实 CAP 争议标记文件名可超过 128 字符');
  writeFileSync(join(capDir, longMarker), '');
  writeFileSync(join(dataDir, 'environment'), 'mainnet\n', 'utf8');
  writeFileSync(join(dataDir, 'totp.json'), '{"enabled":true}\n', 'utf8');
  writeFileSync(join(invalidCapDir, 'ignored-marker'), '');

  // 1. scan-group discovers DATA_DIR/environment, totp.json (classified as secret), and asset.sqlite.cap-disputed-<64hex>/<marker>
  const scanRes = spawnSync(py, ['-I', '-B', helperBackup, 'scan-group', dataDir, 'data', 'any', ''], { encoding: 'utf8' });
  assert.equal(scanRes.status, 0, scanRes.stderr);
  const scanJson = JSON.parse(scanRes.stdout) as { entries: Array<{ name: string; kind: string; ownerRole: string }> };
  assert.deepEqual(scanJson.entries, [
    { name: `${capDirName}/${longMarker}`, kind: 'state', ownerRole: 'service' },
    { name: 'environment', kind: 'state', ownerRole: 'service' },
    { name: 'totp.json', kind: 'secret', ownerRole: 'service' },
  ]);

  // 2. Stream, stage, pack archive, verify-and-extract, and materialize-drill
  const manifestEntries: Array<Record<string, unknown>> = [];
  for (const item of scanJson.entries) {
    const stream: SpawnSyncReturns<Buffer> = item.name.includes('/')
      ? spawnSync(py, ['-I', '-B', helperBackup, 'stream-subfile', dataDir, item.name, 'any', '16777216'])
      : spawnSync(py, ['-I', '-B', helperBackup, 'stream-file', join(dataDir, item.name), 'any', '16777216']);
    assert.equal(stream.status, 0, stream.stderr.toString('utf8'));
    const dst = join(bundleDir, 'data', ...item.name.split('/'));
    const recv: SpawnSyncReturns<Buffer> = spawnSync(py, ['-I', '-B', helperBackup, 'receive-stream', dst], { input: stream.stdout });
    assert.equal(recv.status, 0, recv.stderr.toString('utf8'));
    const meta = JSON.parse(recv.stdout.toString('utf8')) as { size: number; sha256: string };
    manifestEntries.push({
      path: `data/${item.name}`,
      group: 'data',
      name: item.name,
      kind: item.kind,
      size: meta.size,
      sha256: meta.sha256,
      mode: '0600',
      ownerRole: item.ownerRole,
    });
  }

  writeFileSync(join(bundleDir, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    backupId,
    createdAt: '2026-12-27T03:15:00Z',
    platformVersion: 'v0.392.1',
    entries: manifestEntries,
    excluded: [],
    warnings: [],
  }, null, 2) + '\n', 'utf8');

  const archivePath = join(root, `${backupId}.tar.gz`);
  const shaPath = `${archivePath}.sha256`;
  const packRes = spawnSync(py, ['-I', '-B', helperBackup, 'pack-archive', stageRoot, backupId, archivePath, shaPath], { encoding: 'utf8' });
  assert.equal(packRes.status, 0, packRes.stderr);

  const verifiedDir = join(root, 'verified');
  const verifyRes = spawnSync(py, ['-I', '-B', helperRestore, 'verify-and-extract', archivePath, shaPath, verifiedDir], { encoding: 'utf8' });
  assert.equal(verifyRes.status, 0, verifyRes.stderr);

  const drillDir = join(root, 'drill');
  const drillRes = spawnSync(py, ['-I', '-B', helperRestore, 'materialize-drill', join(verifiedDir, backupId), drillDir], { encoding: 'utf8' });
  assert.equal(drillRes.status, 0, drillRes.stderr);
  assert.equal(readFileSync(join(drillDir, 'data', 'environment'), 'utf8'), 'mainnet\n');
  assert.equal(existsSync(join(drillDir, 'data', capDirName, longMarker)), true);
  assert.equal(readFileSync(join(drillDir, 'data', capDirName, longMarker)).length, 0);

  // 3. pre-restore-* live snapshot (export-live-dir -> receive-live-dir) preserves environment & cap-disputed dir
  const preRestoreData = join(root, 'pre-restore-data');
  const expLive = spawnSync(py, ['-I', '-B', helperRestore, 'export-live-dir', dataDir, 'any', '0', '1']);
  assert.equal(expLive.status, 0, expLive.stderr.toString('utf8'));
  const recLive = spawnSync(py, ['-I', '-B', helperRestore, 'receive-live-dir', preRestoreData], { input: expLive.stdout });
  assert.equal(recLive.status, 0, recLive.stderr.toString('utf8'));
  assert.equal(readFileSync(join(preRestoreData, 'environment'), 'utf8'), 'mainnet\n');
  assert.equal(existsSync(join(preRestoreData, capDirName, longMarker)), true);

  // 4. install-file atomically restores environment & cap-disputed marker into clean target DATA_DIR
  const applyTarget = join(root, 'apply-data');
  mkdirSync(applyTarget);
  for (const item of scanJson.entries) {
    const srcFile = join(verifiedDir, backupId, 'data', ...item.name.split('/'));
    const s: SpawnSyncReturns<Buffer> = spawnSync(py, ['-I', '-B', helperRestore, 'stream-verified-file', srcFile]);
    assert.equal(s.status, 0);
    const inst: SpawnSyncReturns<Buffer> = spawnSync(py, ['-I', '-B', helperRestore, 'install-file', applyTarget, item.name, '0', 'any', '0'], { input: s.stdout });
    assert.equal(inst.status, 0, inst.stderr.toString('utf8'));
  }
  assert.equal(readFileSync(join(applyTarget, 'environment'), 'utf8'), 'mainnet\n');
  assert.equal(existsSync(join(applyTarget, capDirName, longMarker)), true);

  // 5. Failure paths: symlink/junction on cap-disputed directory & non-64hex subdir rejected fail-closed
  const badSubStream = spawnSync(py, ['-I', '-B', helperBackup, 'stream-subfile', dataDir, 'asset.sqlite.cap-disputed-not64hex/ignored-marker', 'any', '1024'], { encoding: 'utf8' });
  assert.notEqual(badSubStream.status, 0);

  const badSubInstall = spawnSync(py, ['-I', '-B', helperRestore, 'install-file', applyTarget, 'asset.sqlite.cap-disputed-not64hex/ignored-marker', '0', 'any', '0'], {
    input: '{"size":0,"sha256":"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"}\n',
    encoding: 'utf8',
  });
  assert.notEqual(badSubInstall.status, 0);

  const symDataDir = join(root, 'sym-cap-data');
  const outsideDir = join(root, 'outside-cap');
  mkdirSync(symDataDir);
  mkdirSync(outsideDir);
  writeFileSync(join(outsideDir, longMarker), '');
  symlinkSync(outsideDir, join(symDataDir, capDirName), process.platform === 'win32' ? 'junction' : 'dir');
  const symScan = spawnSync(py, ['-I', '-B', helperBackup, 'scan-group', symDataDir, 'data', 'any', ''], { encoding: 'utf8' });
  assert.notEqual(symScan.status, 0, '符号链接/junction 的 cap-disputed 目录必须被拒绝');
  assert.match(symScan.stderr, /符号链接/);
  const symExport = spawnSync(py, ['-I', '-B', helperRestore, 'export-live-dir', symDataDir, 'any', '0', '1'], { encoding: 'utf8' });
  assert.notEqual(symExport.status, 0, 'pre-restore 导出遇符号链接 cap-disputed 目录必须拒绝');
});

test('P1-5 (2): restore.sh --apply 两阶段移出不在 manifest.json 内的增量受管秘密/状态文件至保底目录（保底失败或中途篡改零误删）', t => {
  const py = findPython();
  if (!py) {
    t.skip('当前环境缺少支持 sqlite3.backup 的 Python');
    return;
  }
  const root = makeSandbox(t);
  const helperBackup = join(root, 'backup_helper.py');
  const helperRestore = join(root, 'restore_helper.py');
  writeFileSync(helperBackup, BACKUP_PY, 'utf8');
  writeFileSync(helperRestore, RESTORE_PY, 'utf8');

  const confDir = join(root, 'live-conf');
  const dexConfDir = join(root, 'live-dex-conf');
  const dataDir = join(root, 'live-data');
  const preRestoreDir = join(root, 'pre-restore-20261227T040000Z');
  const oldCapHash = '1'.repeat(64);
  const newCapHash = '2'.repeat(64);
  const oldCapSub = `asset.sqlite.cap-disputed-${oldCapHash}`;
  const newCapSub = `asset.sqlite.cap-disputed-${newCapHash}`;
  mkdirSync(confDir, { recursive: true });
  mkdirSync(dexConfDir, { recursive: true });
  mkdirSync(join(dataDir, 'perpetual'), { recursive: true });
  mkdirSync(join(dataDir, oldCapSub), { recursive: true });
  mkdirSync(join(dataDir, newCapSub), { recursive: true });
  mkdirSync(join(preRestoreDir, 'conf'), { recursive: true });

  // Pre-restore conf/config.json had a custom secretsFile custom-post.json; archive manifest only had config.json & secrets.json
  const preConfPayload = JSON.stringify({ secretsFile: join(confDir, 'custom-post.json'), port: 4720 }) + '\n';
  writeFileSync(join(preRestoreDir, 'conf', 'config.json'), preConfPayload, 'utf8');
  writeFileSync(join(confDir, 'config.json'), JSON.stringify({ secretsFile: join(confDir, 'secrets.json'), port: 4720 }) + '\n', 'utf8');
  writeFileSync(join(confDir, 'secrets.json'), '{"accounts":{}}\n', 'utf8');
  writeFileSync(join(confDir, 'login-password'), 'scrypt:added-later\n', 'utf8');
  writeFileSync(join(confDir, 'custom-post.json'), '{"accounts":{"added":"later"}}\n', 'utf8');
  // Non-managed example files in CONF_DIR must NOT be touched
  writeFileSync(join(confDir, 'config.example.json'), '{"example":true}\n', 'utf8');
  writeFileSync(join(confDir, 'secrets.example.json'), '{"example":true}\n', 'utf8');

  // dex-conf gained keys.env after backup (archive manifest had 0 dex-conf entries)
  writeFileSync(join(dexConfDir, 'keys.env'), 'TP_DEX_KEYS=post-backup-dex-key\n', 'utf8');

  // data dir has manifest entries + post-backup incremental files (totp.json, *-account.json, new *.sqlite + -wal/-shm, alerts, new cap-disputed)
  writeFileSync(join(dataDir, 'environment'), 'mainnet\n', 'utf8');
  const createMiniDb = (dbFile: string) => {
    const r = spawnSync(py, ['-I', '-B', '-c', 'import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute("CREATE TABLE t(x INT)"); c.commit(); c.close()', dbFile], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  };
  createMiniDb(join(dataDir, 'executor-live.sqlite'));
  createMiniDb(join(dataDir, 'security-audit.sqlite'));
  writeFileSync(join(dataDir, 'security-audit.sqlite-wal'), 'audit-wal-bytes', 'utf8');
  writeFileSync(join(dataDir, 'security-audit.sqlite-shm'), 'audit-shm-bytes', 'utf8');
  writeFileSync(join(dataDir, 'totp.json'), '{"secretBase32":"JBSWY3DPEHPK3PXP"}\n', 'utf8');
  writeFileSync(join(dataDir, 'bybit-account.json'), '{"uid":"u-post-backup"}\n', 'utf8');
  writeFileSync(join(dataDir, 'perpetual', 'opportunity-alerts.json'), '{"rules":[]}\n', 'utf8');
  writeFileSync(join(dataDir, oldCapSub, 'kept-marker'), '');
  writeFileSync(join(dataDir, oldCapSub, 'post-backup-marker'), '');
  writeFileSync(join(dataDir, newCapSub, 'new-dispute-marker'), '');

  const manifestPath = join(root, 'manifest.json');
  writeFileSync(manifestPath, JSON.stringify({
    schemaVersion: 1,
    backupId: 'tp-backup-20261220T031500Z',
    entries: [
      { path: 'conf/config.json', group: 'conf', name: 'config.json', kind: 'config', ownerRole: 'service' },
      { path: 'conf/secrets.json', group: 'conf', name: 'secrets.json', kind: 'secret', ownerRole: 'service' },
      { path: 'data/environment', group: 'data', name: 'environment', kind: 'state', ownerRole: 'service' },
      { path: 'data/executor-live.sqlite', group: 'data', name: 'executor-live.sqlite', kind: 'sqlite', ownerRole: 'service' },
      { path: `data/${oldCapSub}/kept-marker`, group: 'data', name: `${oldCapSub}/kept-marker`, kind: 'state', ownerRole: 'service' },
    ],
  }, null, 2) + '\n', 'utf8');

  const buildKeep = (group: string) => {
    const res = spawnSync(py, ['-I', '-B', helperRestore, 'build-keep-spec', manifestPath, group, join(preRestoreDir, 'conf', 'config.json'), confDir], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };

  // Failure Path 1: If archive-unlisted fails (e.g. target path is a regular file instead of a directory), NO live files are removed!
  const blockedDst = join(root, 'blocked-file-not-dir');
  writeFileSync(blockedDst, 'blocker', 'utf8');
  const dataKeepJson = buildKeep('data');
  const expData1 = spawnSync(py, ['-I', '-B', helperRestore, 'export-unlisted', dataDir, 'data', 'any', '0'], {
    input: Buffer.from(dataKeepJson, 'utf8'),
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(expData1.status, 0, expData1.stderr.toString('utf8'));
  const failedArchive = spawnSync(py, ['-I', '-B', helperRestore, 'archive-unlisted', blockedDst], { input: expData1.stdout, encoding: 'utf8' });
  assert.notEqual(failedArchive.status, 0, '保底目录不可写或非目录时 archive-unlisted 必须失败中止');
  assert.equal(existsSync(join(dataDir, 'totp.json')), true, '保底落盘失败时严禁删除任何生产文件');
  assert.equal(existsSync(join(dataDir, 'bybit-account.json')), true);
  assert.equal(existsSync(join(dataDir, 'security-audit.sqlite')), true);

  // Failure Path 2: Archive succeeds, then totp.json is modified before commit-unlisted -> commit-unlisted detects SHA mismatch and aborts!
  const archivePlanRes = spawnSync(py, ['-I', '-B', helperRestore, 'archive-unlisted', join(preRestoreDir, 'data')], {
    input: expData1.stdout,
    encoding: 'utf8',
  });
  assert.equal(archivePlanRes.status, 0, archivePlanRes.stderr);
  const origTotp = readFileSync(join(dataDir, 'totp.json'), 'utf8');
  writeFileSync(join(dataDir, 'totp.json'), '{"tamperedAfterArchive":true}\n', 'utf8');
  const tamperedCommit = spawnSync(py, ['-I', '-B', helperRestore, 'commit-unlisted', dataDir, 'data', 'any', '0'], {
    input: archivePlanRes.stdout,
    encoding: 'utf8',
  });
  assert.notEqual(tamperedCommit.status, 0, '保底核验后文件发生变更时 commit-unlisted 必须拒绝删除');
  assert.equal(existsSync(join(dataDir, 'totp.json')), true);
  // Restore original totp.json content for clean full displacement run
  writeFileSync(join(dataDir, 'totp.json'), origTotp, 'utf8');

  // Success Path: Full two-phase displacement across conf, dex-conf, and data
  for (const [grp, dir, deny] of [
    ['conf', confDir, '1'],
    ['dex-conf', dexConfDir, '1'],
    ['data', dataDir, '0'],
  ] as const) {
    const keepSpec = buildKeep(grp);
    const exp: SpawnSyncReturns<Buffer> = spawnSync(py, ['-I', '-B', helperRestore, 'export-unlisted', dir, grp, 'any', deny], {
      input: Buffer.from(keepSpec, 'utf8'),
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(exp.status, 0, exp.stderr.toString('utf8'));
    const arc: SpawnSyncReturns<string> = spawnSync(py, ['-I', '-B', helperRestore, 'archive-unlisted', join(preRestoreDir, grp)], {
      input: exp.stdout,
      encoding: 'utf8',
    });
    assert.equal(arc.status, 0, arc.stderr);
    const com: SpawnSyncReturns<string> = spawnSync(py, ['-I', '-B', helperRestore, 'commit-unlisted', dir, grp, 'any', deny], {
      input: arc.stdout,
      encoding: 'utf8',
    });
    assert.equal(com.status, 0, com.stderr);
  }

  // Unlisted managed files are gone from live directories AND preserved byte-for-byte in preRestoreDir
  assert.equal(existsSync(join(confDir, 'login-password')), false);
  assert.equal(existsSync(join(confDir, 'custom-post.json')), false);
  assert.equal(readFileSync(join(preRestoreDir, 'conf', 'login-password'), 'utf8'), 'scrypt:added-later\n');
  assert.equal(readFileSync(join(preRestoreDir, 'conf', 'custom-post.json'), 'utf8'), '{"accounts":{"added":"later"}}\n');
  // Non-managed *.example.json files in CONF_DIR remain untouched
  assert.equal(existsSync(join(confDir, 'config.example.json')), true);
  assert.equal(existsSync(join(confDir, 'secrets.example.json')), true);

  assert.equal(existsSync(join(dexConfDir, 'keys.env')), false);
  assert.equal(readFileSync(join(preRestoreDir, 'dex-conf', 'keys.env'), 'utf8'), 'TP_DEX_KEYS=post-backup-dex-key\n');

  for (const rel of [
    ['totp.json'],
    ['bybit-account.json'],
    ['security-audit.sqlite'],
    ['security-audit.sqlite-wal'],
    ['security-audit.sqlite-shm'],
    ['perpetual', 'opportunity-alerts.json'],
    [oldCapSub, 'post-backup-marker'],
    [newCapSub, 'new-dispute-marker'],
  ]) {
    assert.equal(existsSync(join(dataDir, ...rel)), false, `增量受管文件 ${rel.join('/')} 应已从生产目录移出`);
    assert.equal(existsSync(join(preRestoreDir, 'data', ...rel)), true, `增量受管文件 ${rel.join('/')} 必须保留在保底目录`);
  }
  assert.equal(readFileSync(join(preRestoreDir, 'data', 'totp.json'), 'utf8'), origTotp);
  assert.equal(readFileSync(join(preRestoreDir, 'data', 'security-audit.sqlite-wal'), 'utf8'), 'audit-wal-bytes');
  assert.equal(existsSync(join(dataDir, newCapSub)), false, '已排空的增量 cap-disputed 子目录应被清理');

  // Manifest entries remain intact, and re-scanning live directories matches manifest.json 1-to-1
  assert.equal(readFileSync(join(dataDir, 'environment'), 'utf8'), 'mainnet\n');
  assert.equal(existsSync(join(dataDir, 'executor-live.sqlite')), true);
  assert.equal(existsSync(join(dataDir, oldCapSub, 'kept-marker')), true);

  const postDataScan = JSON.parse(
    spawnSync(py, ['-I', '-B', helperBackup, 'scan-group', dataDir, 'data', 'any', ''], { encoding: 'utf8' }).stdout,
  ) as { entries: Array<{ name: string }> };
  assert.deepEqual(
    postDataScan.entries.map(e => e.name),
    [`${oldCapSub}/kept-marker`, 'environment', 'executor-live.sqlite'],
  );
});

test('P1-5 (3): backup.sh 与 restore.sh --apply 协调 .install.lock 与 .backup.lock（非阻塞锁冲突立即拒绝、释放已持锁并兼容只读 APP_DIR）', t => {
  const bash = nativeBash();
  if (!bash) {
    t.skip('当前环境缺少原生 bash');
    return;
  }
  const root = makeSandbox(t);
  const shellPath = (p: string) => p.replaceAll('\\', '/');

  const backupSrc = readUnix('deploy/backup.sh');
  const bHelpersStart = backupSrc.indexOf('mode_denies_other_writers() {');
  const bHelpersEnd = backupSrc.indexOf('\nload_backup_conf() {', bHelpersStart);
  const bLockStart = backupSrc.indexOf('acquire_maintenance_locks() {');
  const bLockEnd = backupSrc.indexOf('\nacquire_maintenance_locks\n', bLockStart);
  assert.ok(bHelpersStart > 0 && bHelpersEnd > bHelpersStart && bLockStart > 0 && bLockEnd > bLockStart);
  const backupHelpersFn = backupSrc.slice(bHelpersStart, bHelpersEnd);
  const backupLockFn = backupSrc.slice(bLockStart, bLockEnd);

  const restoreSrc = readUnix('deploy/restore.sh');
  const rHelpersStart = restoreSrc.indexOf('mode_denies_other_writers() {');
  const rHelpersEnd = restoreSrc.indexOf('\nif [[ -z "$BACKUP_STATUS_FILE" ]]; then', rHelpersStart);
  const rLockStart = restoreSrc.indexOf('acquire_restore_locks() {');
  const rLockEnd = restoreSrc.indexOf('\nacquire_restore_locks\n', rLockStart);
  assert.ok(rHelpersStart > 0 && rHelpersEnd > rHelpersStart && rLockStart > 0 && rLockEnd > rLockStart);
  const restoreHelpersFn = restoreSrc.slice(rHelpersStart, rHelpersEnd);
  const restoreLockFn = restoreSrc.slice(rLockStart, rLockEnd);

  const appDir = join(root, 'opt-tp');
  const backupDir = join(root, 'backups');
  mkdirSync(appDir, { recursive: true });
  mkdirSync(backupDir, { recursive: true });
  const archiveFile = join(backupDir, 'tp-backup-20261227T031500Z.tar.gz');
  writeFileSync(archiveFile, 'stub', 'utf8');

  // Windows Git Bash lacks util-linux flock(1); stub stat/flock deterministically while exercising the exact bash lock functions.
  const runBackupLocks = (opts: { busyFd?: 8 | 9; readOnlyAppDir?: boolean; badInstallMode?: boolean }) => {
    const traceFile = join(root, `trace-b-${Math.random().toString(16).slice(2)}.log`);
    const script = [
      'set -euo pipefail',
      'TEST_MODE=1 STATUS_ARMED=1 INSTALL_LOCK_HELD=0 BACKUP_LOCK_HELD=0',
      `APP_DIR=${JSON.stringify(shellPath(appDir))} BACKUP_DIR=${JSON.stringify(shellPath(backupDir))}`,
      `TRACE_FILE=${JSON.stringify(shellPath(traceFile))}`,
      'fail() { printf "FAIL|armed=%s|%s\\n" "$STATUS_ARMED" "$*" >&2; exit 1; }',
      'stat() {',
      '  local fmt="$2" target="${!#}" uid',
      '  uid=$(id -u)',
      '  if [[ "$fmt" == "%u" ]]; then printf "%s\\n" "$uid"; return 0; fi',
      '  if [[ "$fmt" == "%u:%h" ]]; then printf "%s:1\\n" "$uid"; return 0; fi',
      `  if [[ "$fmt" == "%a" ]]; then`,
      `    if [[ "$target" == */.install.lock ]]; then printf "${opts.badInstallMode ? '666' : '644'}\\n"; else printf "600\\n"; fi`,
      '    return 0',
      '  fi',
      '  command stat "$@"',
      '}',
      'flock() {',
      '  printf "flock:%s\\n" "$*" >>"$TRACE_FILE"',
      `  if [[ "$1" == "-n" && "$2" == "${opts.busyFd ?? 0}" ]]; then return 1; fi`,
      '  return 0',
      '}',
      backupHelpersFn,
      backupLockFn,
      opts.readOnlyAppDir ? 'test() { if [[ "$1" == "-w" && "$2" == "$APP_DIR" ]]; then return 1; fi; builtin test "$@"; }' : ':',
      'acquire_maintenance_locks',
      'printf "OK|install=%s|backup=%s|armed=%s\\n" "$INSTALL_LOCK_HELD" "$BACKUP_LOCK_HELD" "$STATUS_ARMED"',
    ].join('\n') + '\n';
    const res = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
    });
    const trace = existsSync(traceFile) ? readFileSync(traceFile, 'utf8') : '';
    return { res, trace };
  };

  // 1. Normal acquisition creates & locks both .install.lock (fd 8) and .backup.lock (fd 9)
  const okB = runBackupLocks({});
  assert.equal(okB.res.status, 0, okB.res.stderr);
  assert.equal(okB.res.stdout.trim(), 'OK|install=1|backup=1|armed=1');
  assert.match(okB.trace, /flock:-n 8/);
  assert.match(okB.trace, /flock:-n 9/);
  assert.equal(existsSync(join(appDir, '.install.lock')), true);
  assert.equal(existsSync(join(backupDir, '.backup.lock')), true);

  // 2. .install.lock busy -> immediate non-blocking failure with clear conflict message & STATUS_ARMED=0
  const busyInstallB = runBackupLocks({ busyFd: 8 });
  assert.notEqual(busyInstallB.res.status, 0);
  assert.match(busyInstallB.res.stderr, /armed=0/);
  assert.match(busyInstallB.res.stderr, /锁冲突.*\.install\.lock/);
  assert.doesNotMatch(busyInstallB.trace, /flock:-n 9/, '.install.lock 冲突时应立即退出不继续抢 .backup.lock');

  // 3. .backup.lock busy -> immediate non-blocking failure AND releases already-acquired .install.lock (flock -u 8)
  const busyBackupB = runBackupLocks({ busyFd: 9 });
  assert.notEqual(busyBackupB.res.status, 0);
  assert.match(busyBackupB.res.stderr, /armed=0/);
  assert.match(busyBackupB.res.stderr, /锁冲突.*\.backup\.lock/);
  assert.match(busyBackupB.trace, /flock:-u 8/, '.backup.lock 冲突退出前必须释放已持有的 .install.lock');

  // 4. World-writable .install.lock (0666) rejected fail-closed with STATUS_ARMED=1
  const badModeB = runBackupLocks({ badInstallMode: true });
  assert.notEqual(badModeB.res.status, 0);
  assert.match(badModeB.res.stderr, /armed=1/);
  assert.match(badModeB.res.stderr, /安装锁文件未通过安全校验/);

  // 5. Read-only APP_DIR (systemd ProtectSystem=strict) with existing 0644 .install.lock opens fd 8 read-only and succeeds
  const roAppB = runBackupLocks({ readOnlyAppDir: true });
  assert.equal(roAppB.res.status, 0, roAppB.res.stderr);
  assert.equal(roAppB.res.stdout.trim(), 'OK|install=1|backup=1|armed=1');

  // 6. Test restore.sh --apply acquire_restore_locks on .install.lock & .backup.lock conflicts
  const runRestoreLocks = (busyFd?: 8 | 9) => {
    const traceFile = join(root, `trace-r-${Math.random().toString(16).slice(2)}.log`);
    const script = [
      'set -euo pipefail',
      'TEST_MODE=1 INSTALL_LOCK_HELD=0 BACKUP_LOCK_HELD=0 BACKUP_DIR=""',
      `APP_DIR=${JSON.stringify(shellPath(appDir))} ARCHIVE=${JSON.stringify(shellPath(archiveFile))}`,
      `TRACE_FILE=${JSON.stringify(shellPath(traceFile))}`,
      'fail() { printf "FAIL|%s\\n" "$*" >&2; exit 1; }',
      'stat() {',
      '  local fmt="$2" target="${!#}" uid',
      '  uid=$(id -u)',
      '  if [[ "$fmt" == "%u" ]]; then printf "%s\\n" "$uid"; return 0; fi',
      '  if [[ "$fmt" == "%u:%h" ]]; then printf "%s:1\\n" "$uid"; return 0; fi',
      '  if [[ "$fmt" == "%a" ]]; then',
      '    if [[ "$target" == */.install.lock ]]; then printf "644\\n"; elif [[ "$target" == */backups ]]; then printf "700\\n"; else printf "600\\n"; fi',
      '    return 0',
      '  fi',
      '  command stat "$@"',
      '}',
      'flock() {',
      '  printf "flock:%s\\n" "$*" >>"$TRACE_FILE"',
      `  if [[ "$1" == "-n" && "$2" == "${busyFd ?? 0}" ]]; then return 1; fi`,
      '  return 0',
      '}',
      restoreHelpersFn,
      restoreLockFn,
      'acquire_restore_locks',
      'printf "OK|install=%s|backup=%s\\n" "$INSTALL_LOCK_HELD" "$BACKUP_LOCK_HELD"',
    ].join('\n') + '\n';
    const res = spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' },
    });
    const trace = existsSync(traceFile) ? readFileSync(traceFile, 'utf8') : '';
    return { res, trace };
  };

  const okR = runRestoreLocks();
  assert.equal(okR.res.status, 0, okR.res.stderr);
  assert.equal(okR.res.stdout.trim(), 'OK|install=1|backup=1');

  const busyInstallR = runRestoreLocks(8);
  assert.notEqual(busyInstallR.res.status, 0);
  assert.match(busyInstallR.res.stderr, /锁冲突.*\.install\.lock.*已拒绝执行恢复/);

  const busyBackupR = runRestoreLocks(9);
  assert.notEqual(busyBackupR.res.status, 0);
  assert.match(busyBackupR.res.stderr, /锁冲突.*\.backup\.lock.*已拒绝执行恢复/);
  assert.match(busyBackupR.trace, /flock:-u 8/);
});
