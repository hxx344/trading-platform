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
    'ReadWritePaths=@BACKUP_DIR@',
  ]) {
    assert.ok(svc.includes(directive), `trading-platform-backup.service 缺少加固项：${directive}`);
  }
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
    '@BACKUP_DIR@',
    '@BACKUP_CONF_DIR@',
    '# Managed by trading-platform: automated backup v1',
  ]) {
    assert.ok(installSh.includes(token), `deploy/install.sh 缺少 ${token}`);
  }

  // R3 documentation completeness & rollback baseline v0.306.0
  const doc = readUnix('docs/backup.md');
  assert.match(doc, /R3/);
  assert.match(doc, /v0\.306\.0/);
  assert.match(doc, /用户可见行为/);
  assert.match(doc, /影响面/);
  assert.match(doc, /失败表现与回滚/);
  assert.match(doc, /本期不做/);
  assert.match(doc, /L063/);
  assert.match(doc, /L201/);
  assert.match(doc, /L207/);
  assert.match(doc, /L211/);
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
    ['asset-credential.key:secret', 'executor-live.sqlite:sqlite'],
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

  // Valid config with comments, CRLF, and quoted values
  const ok = runConf('# comment\r\nTP_BACKUP_KEEP = "21"\r\nTP_BACKUP_REMOTE_MODE=\'rclone\'\nTP_BACKUP_REMOTE_DEST=offsite:bucket/tp\nTP_BACKUP_EXCLUDE_DBS=ticks.sqlite\n');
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
