// 安装器仅改配置部署记录核对与防降级回归测试（#237，R3）：
// 1. 静态核验 deploy/install.sh、deploy/test-install.sh、deploy/test-platform-systemd.sh 维持 LF 换行并通过 bash -n 语法检查。
// 2. 在原生 Bash（Windows 下使用 Git Bash，严禁 WSL）中直接提取并运行 deploy/install.sh 的
//    validate_installed_release_dir、resolve_installed_root、keep_installed 与 page_upgrade 守卫，
//    全面覆盖健康 A->B 离线沿用、过时 current 回指 A（全部仅改配置入口）、缺失/损坏/符号链接 .deployment/current、
//    缺失 current 与缺失 .deployment（区分已配置拆分部署 vs 未配置单独 dex_keys_change）以及缺功能强制升级。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';

const ROOT = resolve(import.meta.dirname, '..');
const readRaw = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');
const readUnix = (rel: string) => readRaw(rel).replace(/\r\n/g, '\n');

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

function shellPath(p: string): string {
  if (process.platform !== 'win32') return p;
  const normalized = p.replace(/\\/g, '/');
  return normalized.replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
}

function makeSandbox(t: TestContext): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'tp-install-237-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('#237: 部署脚本均为 UTF-8 + LF 且通过原生 bash -n 语法检查', () => {
  const scripts = [
    'deploy/install.sh',
    'deploy/test-install.sh',
    'deploy/test-platform-systemd.sh',
  ];
  for (const rel of scripts) {
    if (process.platform !== 'win32') {
      assert.equal(readRaw(rel).includes('\r'), false, `${rel} 严禁包含 CRLF`);
    } else {
      const eol = spawnSync('git', ['ls-files', '--eol', '--', rel], { cwd: ROOT, encoding: 'utf8' });
      const line = eol.stdout.trim();
      if (line) {
        assert.match(line, /^i\/lf\s/, `${rel} 在 Git 索引中必须以 LF 存储，实际：${line}`);
      } else {
        assert.equal(readRaw(rel).includes('\r'), false, `${rel} 严禁包含 CRLF`);
      }
    }
  }
  const bash = nativeBash();
  if (!bash) return;
  for (const rel of scripts) {
    const checkRes: SpawnSyncReturns<string> = spawnSync(bash, ['-n'], {
      input: readUnix(rel),
      encoding: 'utf8',
    });
    assert.equal(checkRes.status, 0, `${rel} bash -n 失败：${checkRes.stderr}`);
  }
});

test('#237: resolve_installed_root 与 keep_installed 严格核对 .deployment/current 与 current，拒绝过时 current 静默降级', t => {
  const bash = nativeBash();
  if (!bash) {
    t.skip('当前环境缺少原生 bash，跳过 bash 片段执行');
    return;
  }
  const installSrc = readUnix('deploy/install.sh');
  const valStart = installSrc.indexOf('validate_installed_release_dir() {');
  const valEnd = installSrc.indexOf('\npage_upgrade=0', valStart);
  assert.ok(valStart > 0 && valEnd > valStart, '未找到 validate_installed_release_dir');
  const validateFn = installSrc.slice(valStart, valEnd);

  const resStart = installSrc.indexOf('resolve_installed_root() {');
  const resEnd = installSrc.indexOf('\nif ((keep_installed)); then', resStart);
  assert.ok(resStart > 0 && resEnd > resStart, '未找到 resolve_installed_root + keep_installed 段落');
  const resolveAndKeepBlock = installSrc.slice(resStart, resEnd);

  const root = makeSandbox(t);
  const rootPosix = shellPath(root);
  const shaA = 'a'.repeat(64);
  const shaB = 'b'.repeat(64);

  const runCase = (setupBash: string, flags: Record<string, string | number>) => {
    const caseDir = realpathSync.native(mkdtempSync(join(root, 'case-')));
    const appDir = join(caseDir, 'opt');
    const confDir = join(caseDir, 'etc');
    mkdirSync(join(appDir, 'releases', 'relA', 'src', 'service'), { recursive: true });
    mkdirSync(join(appDir, 'releases', 'relA', 'src', 'dex'), { recursive: true });
    mkdirSync(join(appDir, 'releases', 'relA', 'deploy'), { recursive: true });
    mkdirSync(join(appDir, 'releases', 'relB', 'src', 'service'), { recursive: true });
    mkdirSync(join(appDir, 'releases', 'relB', 'src', 'dex'), { recursive: true });
    mkdirSync(join(appDir, 'releases', 'relB', 'deploy'), { recursive: true });
    mkdirSync(join(appDir, '.deployments', 'state.B'), { recursive: true });
    mkdirSync(confDir, { recursive: true });

    const relAPosix = `${shellPath(appDir)}/releases/relA`;
    const relBPosix = `${shellPath(appDir)}/releases/relB`;
    writeFileSync(join(appDir, 'releases', 'relA', 'VERSION'), 'v9999.0.1\n');
    writeFileSync(join(appDir, 'releases', 'relA', '.package-sha256'), `${shaA}\n`);
    writeFileSync(join(appDir, 'releases', 'relA', 'src', 'service', 'watch-config.ts'), '');
    writeFileSync(join(appDir, 'releases', 'relA', 'src', 'service', 'mev-setup.ts'), '--worker-url\n');
    writeFileSync(join(appDir, 'releases', 'relA', 'src', 'dex', 'keys-setup.ts'), '');
    writeFileSync(join(appDir, 'releases', 'relA', 'deploy', 'backup.sh'), '');
    writeFileSync(join(appDir, 'releases', 'relA', 'deploy', 'trading-platform-backup.service'), '');
    writeFileSync(join(appDir, 'releases', 'relA', 'deploy', 'trading-platform-backup.timer'), '');

    writeFileSync(join(appDir, 'releases', 'relB', 'VERSION'), 'v9999.0.2\n');
    writeFileSync(join(appDir, 'releases', 'relB', '.package-sha256'), `${shaB}\n`);
    writeFileSync(join(appDir, 'releases', 'relB', 'src', 'service', 'watch-config.ts'), '');
    writeFileSync(join(appDir, 'releases', 'relB', 'src', 'service', 'mev-setup.ts'), '--worker-url\n');
    writeFileSync(join(appDir, 'releases', 'relB', 'src', 'dex', 'keys-setup.ts'), '');
    writeFileSync(join(appDir, 'releases', 'relB', 'deploy', 'backup.sh'), '');
    writeFileSync(join(appDir, 'releases', 'relB', 'deploy', 'trading-platform-backup.service'), '');
    writeFileSync(join(appDir, 'releases', 'relB', 'deploy', 'trading-platform-backup.timer'), '');
    writeFileSync(join(appDir, '.deployments', 'state.B', 'current'), `${relBPosix}\n`);
    writeFileSync(join(confDir, 'config.json'), '{}\n');

    const vars = {
      version: '',
      package_dir: '',
      import_workbench: 0,
      set_password: 0,
      token_revocation_pending: 0,
      watch_change: 0,
      mev_change: 0,
      set_mev: 0,
      set_mev_remote: 0,
      dex_keys_change: 0,
      set_dex_keys: 0,
      backup_change: 0,
      enable_backup: 0,
      ...flags,
    };
    const assigns = Object.entries(vars)
      .map(([k, v]) => (typeof v === 'string' ? `${k}=${JSON.stringify(v)}` : `${k}=${v}`))
      .join('\n');

    const script = [
      'set -euo pipefail',
      'fail() { printf "FAIL:%s\\n" "$*" >&2; exit 1; }',
      'SERVICE=trading-platform',
      `APP_DIR=${JSON.stringify(shellPath(appDir))}`,
      `CONF_DIR=${JSON.stringify(shellPath(confDir))}`,
      `REL_A=${JSON.stringify(relAPosix)}`,
      `REL_B=${JSON.stringify(relBPosix)}`,
      assigns,
      setupBash,
      validateFn,
      resolveAndKeepBlock,
      'printf "keep=%s root=%s sha=%s\\n" "$keep_installed" "$installed_root" "$installed_sha"',
    ].join('\n') + '\n';

    return spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, MSYS: 'winsymlinks:lnk' },
    });
  };

  const probe = runCase('ln -s "$REL_B" "$APP_DIR/current"; ln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"', { watch_change: 1 });
  void rootPosix;

  // 1. 健康状态（current == .deployment/current == relB）：离线仅改配置沿用 relB
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, new RegExp(`keep=1 root=.*/releases/relB sha=${shaB}`));

  // 2. 过时 current -> relA 而 .deployment/current == relB：所有仅改配置入口必须 fail-closed
  const staleSetup = [
    'ln -s "$REL_A" "$APP_DIR/current"',
    'ln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"',
    'ln -s "$REL_B" "$APP_DIR/executor"',
    'ln -s "$REL_B" "$APP_DIR/dex"',
  ].join('\n');
  const staleEntries: Array<[string, Record<string, string | number>]> = [
    ['--watch-off', { watch_change: 1 }],
    ['--set-password', { set_password: 1 }],
    ['--set-dex-keys', { dex_keys_change: 1, set_dex_keys: 1 }],
    ['--unset-dex-keys', { dex_keys_change: 1 }],
    ['--set-mev', { mev_change: 1, set_mev: 1 }],
    ['--enable-backup', { backup_change: 1, enable_backup: 1 }],
    ['token_revocation_pending', { token_revocation_pending: 1 }],
  ];
  for (const [label, flags] of staleEntries) {
    const r = runCase(staleSetup, flags);
    assert.notEqual(r.status, 0, `${label} 在过时 current 下必须失败，实际 stdout=${r.stdout}`);
    assert.match(r.stderr, /不一致/, `${label} 须明确报错不一致：${r.stderr}`);
  }

  // 未配置主机（无 config.json）下，若 current 与 .deployment/current 同时存在且不一致，单独 --set-dex-keys 也必须 fail-closed
  const staleUnconf = runCase(`${staleSetup}\nrm -f "$CONF_DIR/config.json"`, { dex_keys_change: 1, set_dex_keys: 1 });
  assert.notEqual(staleUnconf.status, 0);
  assert.match(staleUnconf.stderr, /不一致/);

  // 3. 显式 --version 或 --package 不受 config_only 拦截，允许回退或修复
  const explicitVer = runCase(staleSetup, { version: 'v9999.0.1', watch_change: 1 });
  assert.equal(explicitVer.status, 0, explicitVer.stderr);
  assert.match(explicitVer.stdout, /^keep=0 /);

  const explicitPkg = runCase(staleSetup, { package_dir: '/tmp/pkg', set_password: 1 });
  assert.equal(explicitPkg.status, 0, explicitPkg.stderr);
  assert.match(explicitPkg.stdout, /^keep=0 /);

  // 4. .deployment/current 缺失、符号链接或损坏 → fail-closed
  const missingDepCurrent = runCase(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"\nrm -f "$APP_DIR/.deployments/state.B/current"',
    { watch_change: 1 },
  );
  assert.notEqual(missingDepCurrent.status, 0);
  assert.match(missingDepCurrent.stderr, /无法核对部署记录/);

  const symlinkDepCurrent = runCase(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"\nrm -f "$APP_DIR/.deployments/state.B/current"\nln -s "$REL_B/VERSION" "$APP_DIR/.deployments/state.B/current"',
    { set_password: 1 },
  );
  assert.notEqual(symlinkDepCurrent.status, 0);
  assert.match(symlinkDepCurrent.stderr, /无法核对部署记录/);

  const badTargetDep = runCase(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"\nprintf "/tmp/evil\\n" >"$APP_DIR/.deployments/state.B/current"',
    { watch_change: 1 },
  );
  assert.notEqual(badTargetDep.status, 0);
  assert.match(badTargetDep.stderr, /不可用/);

  // 5. 缺失 current 但存在 .deployment：已配置场景 fail-closed；未配置单独 dex_keys_change 允许沿用 .deployment/current（兼容 test-install.sh:907-916）
  const missingCurrentConfigured = runCase(
    'ln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"\nln -s "$REL_B" "$APP_DIR/executor"',
    { watch_change: 1 },
  );
  assert.notEqual(missingCurrentConfigured.status, 0);
  assert.match(missingCurrentConfigured.stderr, /current 缺失/);

  const missingCurrentUnconfDex = runCase(
    'ln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"\nln -s "$REL_B" "$APP_DIR/executor"\nrm -f "$CONF_DIR/config.json"',
    { dex_keys_change: 1, set_dex_keys: 1 },
  );
  assert.equal(missingCurrentUnconfDex.status, 0, missingCurrentUnconfDex.stderr);
  assert.match(missingCurrentUnconfDex.stdout, new RegExp(`keep=1 root=.*/releases/relB sha=${shaB}`));

  // 6. 缺失 .deployment 但存在拆分链接：已配置场景 fail-closed；未配置单独 dex_keys_change 允许沿用 current
  const missingDepSplitConfigured = runCase(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$REL_B" "$APP_DIR/executor"',
    { watch_change: 1 },
  );
  assert.notEqual(missingDepSplitConfigured.status, 0);
  assert.match(missingDepSplitConfigured.stderr, /缺少部署记录/);

  const missingDepSplitUnconfDex = runCase(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$REL_B" "$APP_DIR/executor"\nrm -f "$CONF_DIR/config.json"',
    { dex_keys_change: 1 },
  );
  assert.equal(missingDepSplitUnconfDex.status, 0, missingDepSplitUnconfDex.stderr);
  assert.match(missingDepSplitUnconfDex.stdout, new RegExp(`keep=1 root=.*/releases/relB sha=${shaB}`));

  // 7. 传统单体部署（无 .deployment 且无拆分链接，只有有效 current）→ 正常沿用
  const legacyMono = runCase('ln -s "$REL_B" "$APP_DIR/current"', { watch_change: 1 });
  assert.equal(legacyMono.status, 0, legacyMono.stderr);
  assert.match(legacyMono.stdout, new RegExp(`keep=1 root=.*/releases/relB sha=${shaB}`));

  // 8. 全新主机（无 current、无 .deployment、无拆分链接）带 --set-password → 不拦截，keep_installed=0 走正常安装
  const freshHost = runCase('rm -f "$CONF_DIR/config.json"', { set_password: 1 });
  assert.equal(freshHost.status, 0, freshHost.stderr);
  assert.match(freshHost.stdout, /^keep=0 /);

  // 9. 健康状态下请求的新功能在已装版本缺失 → keep_installed=0（触发升级，不误沿用旧版）
  const missingFeature = runCase(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"\nrm -f "$REL_B/src/service/watch-config.ts"',
    { watch_change: 1 },
  );
  assert.equal(missingFeature.status, 0, missingFeature.stderr);
  assert.match(missingFeature.stdout, /^keep=0 /);

  // 10. current 非符号链接 / VERSION 缺失或为符号链接 → fail-closed
  const nonSymlinkCurrent = runCase(
    'mkdir -p "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"',
    { watch_change: 1 },
  );
  assert.notEqual(nonSymlinkCurrent.status, 0);
  assert.match(nonSymlinkCurrent.stderr, /不是符号链接/);

  const missingSha = runCase(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"\nrm -f "$REL_B/.package-sha256"',
    { watch_change: 1 },
  );
  assert.notEqual(missingSha.status, 0);
  assert.match(missingSha.stderr, /缺少有效的程序包摘要/);

  // 11. page_upgrade 守卫同样拦截过时 current 与 .deployment/current 不一致，并覆盖平台目录路径校验
  const pageStart = installSrc.indexOf('page_upgrade=0');
  const pageEnd = installSrc.indexOf('\nDEX_KEYS_FILE=', pageStart);
  assert.ok(pageStart > 0 && pageEnd > pageStart, '未找到 page_upgrade 守卫段落');
  const pageGuardBlock = installSrc.slice(pageStart, pageEnd);
  const runPageGuard = (setupBash: string, dirOverrides: Record<string, string> = {}) => {
    const caseDir = realpathSync.native(mkdtempSync(join(root, 'page-')));
    const appDir = join(caseDir, 'opt');
    mkdirSync(join(appDir, 'releases', 'relA'), { recursive: true });
    mkdirSync(join(appDir, 'releases', 'relB'), { recursive: true });
    mkdirSync(join(appDir, '.deployments', 'state.B'), { recursive: true });
    const relAPosix = `${shellPath(appDir)}/releases/relA`;
    const relBPosix = `${shellPath(appDir)}/releases/relB`;
    writeFileSync(join(appDir, 'releases', 'relA', 'VERSION'), 'v9999.0.1\n');
    writeFileSync(join(appDir, 'releases', 'relA', '.package-sha256'), `${shaA}\n`);
    writeFileSync(join(appDir, 'releases', 'relB', 'VERSION'), 'v9999.0.2\n');
    writeFileSync(join(appDir, 'releases', 'relB', '.package-sha256'), `${shaB}\n`);
    writeFileSync(join(appDir, '.deployments', 'state.B', 'current'), `${relBPosix}\n`);
    const casePosix = shellPath(caseDir);
    const dirs: Record<string, string> = {
      APP_DIR: shellPath(appDir),
      CONF_DIR: `${casePosix}/etc`,
      DATA_DIR: `${casePosix}/var-data`,
      IMPORT_DIR: `${casePosix}/var-import`,
      DEX_CONF_DIR: `${casePosix}/etc-dex`,
      UPDATE_DIR: `${casePosix}/var-update`,
      ...dirOverrides,
    };
    const dirAssigns = Object.entries(dirs).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join('\n');
    const script = [
      'set -euo pipefail',
      'fail() { printf "FAIL:%s\\n" "$*" >&2; exit 1; }',
      'trusted_page_directory() { return 0; }',
      'lock_install() { return 0; }',
      'confirm_page_directories() { return 0; }',
      'in_legacy_update_unit() { return 1; }',
      dirAssigns,
      `REL_A=${JSON.stringify(relAPosix)}`,
      `REL_B=${JSON.stringify(relBPosix)}`,
      'upgrade_from=v9999.0.2',
      'version=v9999.0.3',
      setupBash,
      validateFn,
      pageGuardBlock,
      'printf "page_ok=%s\\n" "$locked_version"',
    ].join('\n') + '\n';
    return spawnSync(bash, ['--noprofile', '--norc', '-s'], {
      input: script,
      encoding: 'utf8',
      env: { ...process.env, MSYS: 'winsymlinks:lnk' },
    });
  };
  const pageStale = runPageGuard('ln -s "$REL_A" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"');
  assert.notEqual(pageStale.status, 0);
  assert.match(pageStale.stderr, /部署记录与当前程序链接不一致/);
  const pageSplitMissingDep = runPageGuard('ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/releases/relB" "$APP_DIR/executor"');
  assert.notEqual(pageSplitMissingDep.status, 0);
  assert.match(pageSplitMissingDep.stderr, /已装拆分组件缺少部署记录/);
  const pageHealthy = runPageGuard('ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"');
  assert.equal(pageHealthy.status, 0, pageHealthy.stderr);
  assert.match(pageHealthy.stdout, /page_ok=v9999\.0\.2/);
  const pageBadDir = runPageGuard(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"',
    { CONF_DIR: '/etc/trading-platform/../evil' },
  );
  assert.notEqual(pageBadDir.status, 0);
  assert.match(pageBadDir.stderr, /平台目录须为规范绝对路径/);
  const pageSymlinkDir = runPageGuard(
    'ln -s "$REL_B" "$APP_DIR/current"\nln -s "$APP_DIR/.deployments/state.B" "$APP_DIR/.deployment"\nmkdir -p "$DATA_DIR"\nln -s "$DATA_DIR" "$CONF_DIR"',
  );
  assert.notEqual(pageSymlinkDir.status, 0);
  assert.match(pageSymlinkDir.stderr, /平台目录不能是符号链接/);
});
