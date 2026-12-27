import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dirname, '..');

function readUnixText(relPath: string): string {
  const raw = readFileSync(join(ROOT, relPath), 'utf8');
  if (process.platform !== 'win32') {
    assert.equal(raw.includes('\r'), false, `${relPath} 必须保持 LF 行尾（发现 CR）`);
  } else {
    const eol = spawnSync('git', ['ls-files', '--eol', '--', relPath], { cwd: ROOT, encoding: 'utf8' });
    const line = eol.stdout.trim();
    if (line) {
      assert.match(line, /^i\/lf\s/, `${relPath} 在 Git 索引中必须保持 LF 行尾，实际：${line}`);
    } else {
      assert.equal(raw.includes('\r'), false, `${relPath} 必须保持 LF 行尾（发现 CR）`);
    }
  }
  const text = raw.replace(/\r\n/g, '\n');
  assert.equal(text.includes('\r'), false, `${relPath} 含孤立 CR 字符`);
  for (const [index, line] of text.split('\n').entries()) {
    assert.equal(/\s+$/.test(line), false, `${relPath}:${index + 1} 含尾随空白`);
  }
  return text;
}

function parseIniSections(content: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let current = '';
  for (const raw of content.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[([A-Za-z]+)\]$/.exec(line);
    if (header) {
      current = header[1]!;
      if (!sections.has(current)) sections.set(current, []);
      continue;
    }
    sections.get(current)?.push(line);
  }
  return sections;
}

test('P2-9 & P3-1: trading-platform-{update,import}.service 显式配置 UMask=0077 与 [Unit] 启动频次保护', () => {
  for (const rel of ['deploy/trading-platform-update.service', 'deploy/trading-platform-import.service']) {
    const text = readUnixText(rel);
    const sections = parseIniSections(text);
    const unitLines = sections.get('Unit') ?? [];
    const serviceLines = sections.get('Service') ?? [];

    const intervalLine = unitLines.find(line => line.startsWith('StartLimitIntervalSec='));
    const burstLine = unitLines.find(line => line.startsWith('StartLimitBurst='));
    assert.ok(intervalLine, `${rel} [Unit] 段缺少 StartLimitIntervalSec`);
    assert.ok(burstLine, `${rel} [Unit] 段缺少 StartLimitBurst`);
    const intervalSec = Number(intervalLine!.split('=')[1]);
    const burst = Number(burstLine!.split('=')[1]);
    assert.ok(Number.isInteger(intervalSec) && intervalSec > 0, `${rel} StartLimitIntervalSec 须为正整数`);
    assert.ok(Number.isInteger(burst) && burst > 5, `${rel} StartLimitBurst 须高于 systemd 默认 5 次阈值`);

    assert.ok(serviceLines.includes('UMask=0077'), `${rel} [Service] 段缺少 UMask=0077`);
    assert.ok(serviceLines.includes('Type=oneshot'), `${rel} [Service] 段缺少 Type=oneshot`);
  }
});

function findBash(): string | null {
  for (const candidate of ['C:\\Program Files\\Git\\bin\\bash.exe', 'bash']) {
    const probe: SpawnSyncReturns<string> = spawnSync(candidate, ['-c', '[[ -n "${BASH_VERSION:-}" ]]'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  return null;
}

test('P2-9: install-mev-worker.sh node_supported 严格限定 Node 24.15+，拒绝 Node 25+、24.14 与预发布版本', () => {
  const script = readUnixText('deploy/install-mev-worker.sh');
  const fnMatch = /node_supported\(\)\s*\{[\s\S]*?\n\}/.exec(script);
  assert.ok(fnMatch, '未找到 node_supported() 定义');
  const fnBody = fnMatch![0];
  assert.doesNotMatch(fnBody, /major\s*>\s*24/, 'node_supported 不得放行未验证的 Node 25+');
  assert.match(fnBody, /major\s*==\s*24\s*&&\s*minor\s*>=\s*15/);

  const bash = findBash();
  if (!bash) return;
  const syntax = spawnSync(bash, ['-n'], { input: script, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);

  const dir = mkdtempSync(join(tmpdir(), 'tp-mev-node-ver-'));
  try {
    const fakeNode = join(dir, 'fake-node.sh');
    const cases: ReadonlyArray<[string, boolean]> = [
      ['v22.15.0', false],
      ['v24.0.0', false],
      ['v24.08.0', false],
      ['v24.14.9', false],
      ['v24.15.0', true],
      ['v24.19.2', true],
      ['v25.0.0', false],
      ['v26.1.0', false],
      ['v24.15.0-rc.1', false],
      ['garbage', false],
    ];
    for (const [ver, expected] of cases) {
      writeFileSync(fakeNode, `#!/usr/bin/env bash\nprintf '%s\\n' '${ver}'\n`, { mode: 0o755 });
      try { chmodSync(fakeNode, 0o755); } catch { /* Windows */ }
      const run: SpawnSyncReturns<string> = spawnSync(bash, ['-c', `${fnBody}\nnode_supported "$1"`, 'bash', fakeNode], { encoding: 'utf8' });
      assert.equal(run.status === 0, expected, `node_supported(${ver}) 期望 ${expected}，实际退出码 ${run.status}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#105 P0: sweepStaleTaken / takeHandoff 在 root (currentUid=0) 下绝不在进程内递归删除非空目录，防止 TOCTOU 符号链接越权删文件 (L201/D4)', async () => {
  const { existsSync, mkdirSync, symlinkSync, utimesSync } = await import('node:fs');
  const { sweepStaleTaken, takeHandoff, TAKEN_QUARANTINE_TTL_MS } = await import('../src/service/take-handoff.ts');
  const sandbox = mkdtempSync(join(tmpdir(), 'tp-handoff-p0-'));
  const handoffDir = join(sandbox, 'import');
  const etcDir = join(sandbox, 'etc-trading-platform');
  mkdirSync(handoffDir, { recursive: true });
  mkdirSync(etcDir, { recursive: true });
  const rootSecret = join(etcDir, 'secrets.json');
  writeFileSync(rootSecret, '{"accounts":{"secret":"do-not-delete"}}');

  const now = 1_800_000_000_000;
  const staleSec = (now - TAKEN_QUARANTINE_TTL_MS - 60_000) / 1000;
  try {
    // 1) 顶层普通文件与顶层空目录在 currentUid=0 下仍安全单步清理
    const staleFile = join(handoffDir, 'request.json.taken-11111111-1111-4111-8111-111111111111');
    writeFileSync(staleFile, '{}');
    utimesSync(staleFile, staleSec, staleSec);
    const staleEmptyDir = join(handoffDir, 'request.json.taken-22222222-2222-4222-8222-222222222222');
    mkdirSync(staleEmptyDir);
    utimesSync(staleEmptyDir, staleSec, staleSec);

    // 2) 顶层非空目录（内含子文件与指向外部敏感目录的符号链接）：
    //    (a) 未传非 root owner 时，root 下必须跳过非空目录递归清理，绝不触碰子项或外部目录！
    const staleTrapDir = join(handoffDir, 'request.json.taken-33333333-3333-4333-8333-333333333333');
    mkdirSync(staleTrapDir);
    const trapChild = join(staleTrapDir, 'login-password');
    writeFileSync(trapChild, 'trap');
    try {
      symlinkSync(etcDir, join(staleTrapDir, 'etc-link'), 'dir');
    } catch { /* Windows 无符号链接权限时仍验证非空目录不被 root 进程内递归 */ }
    utimesSync(staleTrapDir, staleSec, staleSec);

    const removedWithoutOwner = sweepStaleTaken(handoffDir, { now, currentUid: 0 });
    assert.equal(removedWithoutOwner, 2, '仅单步删除顶层文件与空目录，跳过无非 root owner 的非空目录');
    assert.equal(existsSync(staleFile), false);
    assert.equal(existsSync(staleEmptyDir), false);
    assert.equal(existsSync(staleTrapDir), true, 'root 下无非 root owner 时绝不进程内递归删非空目录');
    assert.equal(existsSync(trapChild), true);
    assert.equal(existsSync(rootSecret), true, '外部敏感 secrets.json 必须完好无损');

    //    (b) 误传 root owner ({ uid: 0, gid: 0 }) 时同样拒绝在 root 进程内递归
    assert.equal(sweepStaleTaken(handoffDir, { now, currentUid: 0, owner: { uid: 0, gid: 0 } }), 0);
    assert.equal(existsSync(trapChild), true);
    assert.equal(existsSync(rootSecret), true);

    //    (c) 传入合法非 root owner ({ uid: 1007, gid: 1009 }) 时，root 进程严格通过 readerIdentity 降权委托，不走进程内递归
    const delegatedCalls: Array<{ dir: string; name: string; identity: { uid: number; gid: number } }> = [];
    const removedDelegated = sweepStaleTaken(handoffDir, {
      now,
      currentUid: 0,
      owner: { uid: 1007, gid: 1009 },
      spawnUnprivilegedRemove: (d, name, _owner, identity) => {
        delegatedCalls.push({ dir: d, name, identity });
        return true;
      },
    });
    assert.equal(removedDelegated, 1);
    assert.equal(delegatedCalls.length, 1);
    assert.deepEqual(delegatedCalls[0]!.identity, { uid: 1007, gid: 1009 }, '必须以非 root 服务账户 uid/gid 降权执行');
    assert.equal(existsSync(trapChild), true, 'root 父进程本身零进程内递归 unlink');
    assert.equal(existsSync(rootSecret), true);

    //    (d) takeHandoff 在 currentUid=0 且未传 spawn 钩子的模拟环境中同样 fail-closed 不在进程内递归
    assert.equal(takeHandoff(join(handoffDir, 'request.json'), 4096, 1007, { now, currentUid: 0, owner: { uid: 1007, gid: 1009 } }), null);
    assert.equal(existsSync(rootSecret), true);
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
});
