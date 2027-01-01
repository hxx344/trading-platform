#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034  # checks are eval-ed later on purpose
# Runs install.sh as an ordinary user in test mode (temporary directories, no system account, no systemctl):
# first install without config, unchanged rerun, permission repair, a config the new program rejects, an upgrade,
# the watchdog heartbeat's switches, and a deterministic package. The systemd start, health check and rollback run separately in test-platform-systemd.sh.
# An optional part (1 to 9) runs only that group after the shared setup and first install, so CI can run the groups in
# parallel: 1 packaging and arming the page helpers; 2 importing the oil and options accounts from the workbench and its
# failure paths; 3 the watchdog heartbeat; 4 directories, environment projection and DEX venue accounts; 5 upgrade and key
# file takeover; 6 login password, read-token revocation and listen address; 7 importing
# the monitor and the asset ledger; 8 MEV; 9 repair and DEX account rollback. With no argument all of them run in file order.
set -euo pipefail
part=${1:-all}
[[ $part =~ ^(all|[1-9])$ ]] || { printf '用法：%s [1-9]\n' "$0" >&2; exit 2; }
part_is() { [[ $part == all || $part == "$1" ]]; }
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# shellcheck source=deploy/ci-sign-fixture.sh
source "$root/deploy/ci-sign-fixture.sh"
ci_init_signer "$tmp"
# Keep the offline releases distinct from the real, pinned pre-signature rollback.
base_tag=v9999.0.0
export TP_TEST_MODE=1 TP_NODE_BIN TP_APP_DIR="$tmp/opt" TP_CONF_DIR="$tmp/etc" TP_DATA_DIR="$tmp/var" TP_UNIT_FILE="$tmp/unit.service" TP_IMPORT_DIR="$tmp/import" TP_UPDATE_DIR="$tmp/update" TP_DEX_CONF_DIR="$tmp/etc-dex"
TP_NODE_BIN=$(command -v node)
# Every install.sh run starts node on the same release files; the compile cache saves re-parsing them each time.
export NODE_COMPILE_CACHE=${NODE_COMPILE_CACHE:-$tmp/node-compile-cache}
install_sh="$tmp/a/install.sh"
failures=0
check() { if eval "$2"; then printf 'ok   %s\n' "$1"; else printf 'FAIL %s\n' "$1"; if [[ -f "$tmp/out" ]]; then tail -n 8 "$tmp/out"; fi; failures=$((failures + 1)); fi; }
run() { bash "$install_sh" "$@" >"$tmp/out" 2>&1; }
# Each background copy counts only its own assertions. Preserve errexit in the child and wait for every copy
# even on a failed check or interrupted host, before the EXIT trap removes the shared package and logs.
batch_pids=() batch_logs=()
start_install_batch() {
  local dir=$1 task=$2 failures=0; shift 2
  mkdir -p "$dir"
  batch_logs+=("$dir/batch.log")
  ( "$task" "$dir" "$@"; exit "$failures" ) >"$dir/batch.log" 2>&1 &
  batch_pids+=("$!")
}
wait_install_batches() {
  local i rc
  for i in "${!batch_pids[@]}"; do
    rc=0; wait "${batch_pids[i]}" || rc=$?
    cat "${batch_logs[i]}" || failures=$((failures + 1))
    if ((rc)); then
      printf '安装测试子任务失败（退出码 %d）：%s\n' "$rc" "${batch_logs[i]}" >&2
      failures=$((failures + (rc >= 128 ? 1 : rc)))
    fi
    unset 'batch_pids[i]' 'batch_logs[i]'
  done
}
if [[ $part == 5 || $part == 6 || $part == 8 ]]; then
  trap 'exit 129' HUP
  trap 'exit 130' INT
  trap 'exit 143' TERM
  # A signal may arrive after spawning a batch but before its PID is appended.
  trap 'trap "" HUP INT TERM; wait_install_batches; wait; rm -rf "$tmp"' EXIT
fi
# The packages built from modified copies are fixtures and their compression level is not under test: gzip -9 spends
# over two seconds on each, mostly on the Lighter signer. The first package keeps the production packager as it is.
fast_gzip() {
  [[ $(grep -c 'gzip -n -9' "$1/deploy/package.sh") == 1 ]] || { printf '%s 里的 gzip -n -9 不是恰好一处\n' "$1/deploy/package.sh" >&2; exit 1; }
  sed -i 's/gzip -n -9/gzip -n -1/' "$1/deploy/package.sh"
}
# A step that a part run alone needs from an earlier part: its failure ends the run with the installer's output.
prepare() { run "$@" || { printf '前置步骤失败：%s\n' "$*"; cat "$tmp/out"; exit 1; }; }
# The venue account of the DEX checks in parts 4 and 9.
dex_account=7654321
dex_address=0x00000000000000000000000000000000000E0E0E
copy_source_tree() {
  local dest=$1 tag=${2:-$base_tag}
  mkdir -p "$dest/deploy/main-watch" && cp "$root/deploy/main-watch/main_watch.py" "$dest/deploy/main-watch/"
  cp -R "$root/src" "$root/package.json" "$root/README.md" "$dest/"
  node -e 'const fs=require("fs"),file=process.argv[1],pkg=JSON.parse(fs.readFileSync(file)); pkg.version=process.argv[2]; fs.writeFileSync(file,JSON.stringify(pkg));' "$dest/package.json" "${tag#v}"
  mkdir -p "$dest/web" && cp -R "$root/web/dist" "$dest/web/"
  mkdir -p "$dest/scripts" && cp "$root/scripts/variational-balance.py" "$root/scripts/variational-request.py" "$root/scripts/import-workbook.py" "$root/scripts/apyx-rollback-config.ts" "$dest/scripts/"
  cp "$root/deploy/"{package.sh,component-digests.mjs,install.sh,install-watch.sh,install-mev-worker.sh,backup.sh,restore.sh,trading-platform-backup.service,trading-platform-backup.timer,trading-platform-crowdsec.service,trading-platform-crowdsec.timer,trading-platform.service,trading-platform-control.service,trading-platform-market.service,trading-platform-dex.service,trading-platform-mev-worker.service,trading-platform-import.service,trading-platform-import.path,trading-platform-update.service,trading-platform-update.path,config.example.json,secrets.example.json} "$dest/deploy/"
  ci_pin_fixture_key "$dest/deploy/"{install.sh,install-watch.sh,install-mev-worker.sh} "$dest/src/service/update-manifest.ts"
}

copy_source_tree "$tmp/src-a"
if ! part_is 1; then fast_gzip "$tmp/src-a"; fi
bash "$tmp/src-a/deploy/package.sh" "$tmp/a" >/dev/null
if part_is 1; then
bash "$tmp/src-a/deploy/package.sh" "$tmp/a2" >/dev/null
check '同一源码打出的包校验和相同' 'cmp -s "$tmp/a/SHA256SUMS" "$tmp/a2/SHA256SUMS"'
tar -tzf "$tmp/a/trading-platform.tar.gz" >"$tmp/a.list"
check '发布包含 CrowdSec 只读采集器和定时单元' '[[ $(grep -Exc "trading-platform/(src/service/crowdsec-collector\.ts|deploy/trading-platform-crowdsec\.(service|timer))" "$tmp/a.list") == 3 ]]'
check '发布包含自动备份恢复脚本与定时单元' '[[ $(grep -Exc "trading-platform/deploy/(backup\.sh|restore\.sh|trading-platform-backup\.(service|timer))" "$tmp/a.list") == 4 ]]'
check '发布包含构建好的页面' 'grep -q "/web/dist/index.html$" "$tmp/a.list" && grep -q "/web/dist/assets/.*\.js$" "$tmp/a.list"'
check '发布包含 Var 请求脚本（行情监控 M-3d）' 'grep -q "/scripts/variational-request.py$" "$tmp/a.list"'
check '发布包含行情服务、探针、单元和独立组件摘要' '[[ $(grep -Exc "trading-platform/(src/market/(main|probe)\.ts|deploy/trading-platform-market\.service|\.market-sha256)" "$tmp/a.list") == 4 ]]'
check '发布包含 DEX 价差服务、探针、复制工具、单元和独立组件摘要' '[[ $(grep -Exc "trading-platform/(src/dex/(main|probe|move-db)\.ts|deploy/trading-platform-dex\.service|\.dex-sha256)" "$tmp/a.list") == 5 ]]'
check '发布包含独立 MEV Worker 服务、单元和组件摘要' '[[ $(grep -Exc "trading-platform/(src/mev-worker/main\.ts|deploy/trading-platform-mev-worker\.service|\.mev-worker-sha256)" "$tmp/a.list") == 3 ]]'
# Component fingerprints (docs/dexspread.md 11.3): a DEX-only change moves only the DEX digest; an executor import of
# src/varlighter fails the packaging. A worker-only change moves only the mev-worker digest.
for fp in fp1 fp2 fp3 fp4 fp-preview; do mkdir -p "$tmp/$fp" && cp -R "$root/src" "$root/scripts" "$root/package.json" "$tmp/$fp/"; done
printf '\n// 指纹测试\n' >>"$tmp/fp2/src/varlighter/engine.ts"
sed -i "1i import '../varlighter/model.ts';" "$tmp/fp3/src/service/main.ts"
printf '\n// worker 指纹测试\n' >>"$tmp/fp4/src/mev-worker/server.ts"
node "$root/deploy/component-digests.mjs" "$tmp/fp1" >/dev/null && node "$root/deploy/component-digests.mjs" "$tmp/fp2" >/dev/null && node "$root/deploy/component-digests.mjs" "$tmp/fp4" >/dev/null
same_digests() { local n; for n in executor control market mev-worker; do cmp -s "$tmp/fp1/.$n-sha256" "$tmp/fp2/.$n-sha256" || return 1; done; ! cmp -s "$tmp/fp1/.dex-sha256" "$tmp/fp2/.dex-sha256"; }
same_worker_digests() { local n; for n in executor control market dex; do cmp -s "$tmp/fp1/.$n-sha256" "$tmp/fp4/.$n-sha256" || return 1; done; ! cmp -s "$tmp/fp1/.mev-worker-sha256" "$tmp/fp4/.mev-worker-sha256"; }
check '只改 src/varlighter/ 时执行面、控制面、行情、MEV Worker 指纹不变，只有 DEX 的变' 'same_digests'
check '只改 src/mev-worker/server.ts 时主平台各组件指纹不变，只有 mev-worker 的变' 'same_worker_digests'
printf '\n// 更新预览指纹测试\n' >>"$tmp/fp-preview/src/service/update-request.ts"
node "$root/deploy/component-digests.mjs" "$tmp/fp-preview" >/dev/null
preview_digests() {
  local n
  for n in executor market dex mev-worker; do cmp -s "$tmp/fp1/.$n-sha256" "$tmp/fp-preview/.$n-sha256" || return 1; done
  ! cmp -s "$tmp/fp1/.control-sha256" "$tmp/fp-preview/.control-sha256"
}
check '只改更新预览请求校验时只有控制面指纹变化' 'preview_digests'
check '执行面导入 src/varlighter 时打包失败并说明原因' '! node "$root/deploy/component-digests.mjs" "$tmp/fp3" >"$tmp/fp3.out" 2>&1 && grep -Fq "执行面不得导入 DEX 价差引擎" "$tmp/fp3.out"'
mkdir -p "$tmp/fp5" && cp -R "$root/src" "$root/scripts" "$root/package.json" "$tmp/fp5/"
sed -i "1i import '../mev-worker/server.ts';" "$tmp/fp5/src/service/main.ts"
check '执行面导入 src/mev-worker 运行时时打包失败并说明原因' '! node "$root/deploy/component-digests.mjs" "$tmp/fp5" >"$tmp/fp5.out" 2>&1 && grep -Fq "执行面不得导入独立 MEV Worker 运行时" "$tmp/fp5.out"'
check '发布包含原表转换脚本（资产 A-6）' 'grep -q "/scripts/import-workbook.py$" "$tmp/a.list"'
check '发布包含 Apyx 回滚清理脚本（docs/apyx.md §11.1）' 'grep -q "/scripts/apyx-rollback-config.ts$" "$tmp/a.list"'
check '发布文件含巡检与 MEV Worker 安装脚本，且与源码、校验清单一致' 'cmp -s "$tmp/src-a/deploy/install-watch.sh" "$tmp/a/install-watch.sh" && cmp -s "$tmp/src-a/deploy/install-mev-worker.sh" "$tmp/a/install-mev-worker.sh" && cmp -s "$root/deploy/main-watch/main_watch.py" "$tmp/a/main_watch.py" && (cd "$tmp/a" && sha256sum -c --quiet SHA256SUMS) && [[ "$(wc -l <"$tmp/a/SHA256SUMS")" == 5 ]]'
  (cd "$tmp/a" && sha256sum components.json >>SHA256SUMS)
fi
ci_sign_release "$tmp/a" "$base_tag"

if part_is 1 || part_is 5 || part_is 6 || part_is 9; then
# A second package with different contents, for the upgrade; part 1 derives the release without the update helper from it.
copy_source_tree "$tmp/src-b" v9999.0.2
printf '\n升级测试\n' >>"$tmp/src-b/README.md"
printf '\n// upgrade-fixture-b\n' >>"$tmp/src-b/src/service/main.ts"
printf '\n// upgrade-fixture-b\n' >>"$tmp/src-b/src/dex/main.ts"
fast_gzip "$tmp/src-b"
bash "$tmp/src-b/deploy/package.sh" "$tmp/b" >/dev/null
ci_sign_release "$tmp/b" v9999.0.2
fi
if part_is 2 || part_is 3 || part_is 6 || part_is 8; then
# A program whose config check always fails: the files a run changes are put back, the old release stays current.
copy_source_tree "$tmp/src-c"
sed -i "s|if (values\['check-config'\]) {|if (values['check-config']) { throw new Error('测试：配置检查失败');|" "$tmp/src-c/src/service/main.ts"
fast_gzip "$tmp/src-c"
bash "$tmp/src-c/deploy/package.sh" "$tmp/c" >/dev/null
ci_sign_release "$tmp/c" "$base_tag"
fi

run --package "$tmp/a" && status=0 || status=$?
check '首次安装成功' '[[ $status -eq 0 ]]'
check '首次安装生成不含 pairs 的空配置并通过检查' '! grep -q "\"pairs\"" "$TP_CONF_DIR/config.json" && [[ "$(stat -c %a "$TP_CONF_DIR/config.json")" == 600 && "$(stat -c %a "$TP_CONF_DIR/secrets.json")" == 600 ]] && grep -q "配置有效：0 个账户，端口 4720" "$tmp/out" && ! grep -q "ASTER 配对已下线" "$tmp/out"'
check '首次安装提示在页面导入' 'grep -q "下一步：在页面「设置」的「从工作台导入」" "$tmp/out"'
check '导入目录权限 770' '[[ "$(stat -c %a "$TP_IMPORT_DIR")" == 770 ]]'
check '导入助手单元已填入路径' '! grep -q "@" "$tmp/trading-platform-import.service" "$tmp/trading-platform-import.path" && grep -q "PathExists=$TP_IMPORT_DIR/request.json" "$tmp/trading-platform-import.path" && grep -q "ExecStart=$(command -v flock) -w 100 $TP_APP_DIR/.install.lock $TP_NODE_BIN $TP_APP_DIR/current/src/service/import-helper.ts --dir $TP_IMPORT_DIR --config $TP_CONF_DIR/config.json --data-dir $TP_DATA_DIR" "$tmp/trading-platform-import.service" && grep -q "ExecStopPost=$(command -v flock) -w 60 $TP_APP_DIR/.install.lock $TP_NODE_BIN $TP_APP_DIR/current/src/service/import-helper.ts --recover --dir $TP_IMPORT_DIR" "$tmp/trading-platform-import.service"'
check '在线更新助手单元已填入路径（docs/update.md）' '! grep -q "@" "$tmp/trading-platform-update.service" "$tmp/trading-platform-update.path" && grep -q "PathExists=$TP_UPDATE_DIR/update-request.json" "$tmp/trading-platform-update.path" && grep -Fxq "ExecStart=$TP_NODE_BIN $TP_APP_DIR/current/src/service/update-helper.ts --dir $TP_UPDATE_DIR --app-dir $TP_APP_DIR --data-dir $TP_DATA_DIR --request-uid $(id -u) --request-gid $(id -g) --conf-dir $TP_CONF_DIR --import-dir $TP_IMPORT_DIR --dex-conf-dir $TP_DEX_CONF_DIR" "$tmp/trading-platform-update.service" && grep -q "ExecStopPost=$TP_NODE_BIN $TP_APP_DIR/current/src/service/update-helper.ts --recover --dir $TP_UPDATE_DIR --app-dir $TP_APP_DIR --data-dir $TP_DATA_DIR --request-uid $(id -u) --request-gid $(id -g)$" "$tmp/trading-platform-update.service"'
check '测试模式不写在线更新就绪标记（只在 systemd 启用 .path 后写）' '[[ ! -e "$TP_APP_DIR/.update-helper" && ! -e "$TP_IMPORT_DIR/.update-helper" ]]'
check '当前版本指向新包' '[[ -f "$TP_APP_DIR/current/src/service/main.ts" ]]'
check '示例配置已放入' '[[ -f "$TP_CONF_DIR/config.example.json" && -f "$TP_CONF_DIR/secrets.example.json" ]]'
check '数据目录权限 700' '[[ "$(stat -c %a "$TP_DATA_DIR")" == 700 ]]'
check 'systemd 单元已填入路径' '! grep -q "@" "$TP_UNIT_FILE" && grep -q "ExecStart=$TP_NODE_BIN $TP_APP_DIR/executor/src/service/main.ts --config $TP_CONF_DIR/config.json --data-dir $TP_DATA_DIR --import-dir $TP_IMPORT_DIR --socket /run/trading-platform/execution.sock" "$TP_UNIT_FILE" && grep -q "ReadWritePaths=$TP_DATA_DIR -$TP_IMPORT_DIR" "$TP_UNIT_FILE"'
check '行情单元只接收专用环境，通过独立通信组向执行账户提供套接字' '! grep -q "@" "$tmp/trading-platform-market.service" && grep -Fqx "Group=trading-platform-market-ipc" "$tmp/trading-platform-market.service" && grep -Fqx "ExecStart=$TP_NODE_BIN $TP_APP_DIR/market/src/market/main.ts --socket /run/trading-platform-market/market.sock" "$tmp/trading-platform-market.service" && grep -Fqx "EnvironmentFile=-$TP_APP_DIR/market.env" "$tmp/trading-platform-market.service" && grep -Fq -- "--market-socket /run/trading-platform-market/market.sock" "$TP_UNIT_FILE" && [[ $(stat -c %a "$TP_APP_DIR/market.env") == 600 ]]'
check 'DEX 价差单元以专用账户运行、状态目录 700，执行单元加入其通信组并带套接字参数' '! grep -q "@" "$tmp/trading-platform-dex.service" && grep -Fqx "User=trading-platform-dex" "$tmp/trading-platform-dex.service" && grep -Fqx "Group=trading-platform-dex-ipc" "$tmp/trading-platform-dex.service" && grep -Fqx "StateDirectoryMode=0700" "$tmp/trading-platform-dex.service" && grep -Fqx "ExecStart=$TP_NODE_BIN $TP_APP_DIR/dex/src/dex/main.ts --socket /run/trading-platform-dex/dex.sock --state-dir /var/lib/trading-platform-dex --keys-file $TP_DEX_CONF_DIR/keys.env" "$tmp/trading-platform-dex.service" && grep -Fqx "EnvironmentFile=-$TP_DEX_CONF_DIR/keys.env" "$tmp/trading-platform-dex.service" && grep -Fq "InaccessiblePaths=$TP_CONF_DIR $TP_DATA_DIR" "$tmp/trading-platform-dex.service" && grep -Fq -- "--dex-socket /run/trading-platform-dex/dex.sock" "$TP_UNIT_FILE" && grep -q "^SupplementaryGroups=.*trading-platform-dex-ipc" "$TP_UNIT_FILE" && [[ $(stat -c %a "$TP_APP_DIR/dex.env") == 600 && -n "$(cat "$TP_APP_DIR/.deployment/dex")" ]]'
first=$(readlink -f "$TP_APP_DIR/current")

if part_is 1; then
# The signed preview must describe the installed bytes, including unit-only changes.
node --input-type=module - "$first" "$tmp/a" "$base_tag" <<'JS'
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [root, dist, version] = process.argv.slice(2);
const { verifyRelease } = await import(root + '/src/service/update-manifest.ts');
const verified = verifyRelease(readFileSync(dist + '/SHA256SUMS'), readFileSync(dist + '/SHA256SUMS.sig'), version);
const meta = JSON.parse(readFileSync(dist + '/components.json', 'utf8'));
const sha = path => createHash('sha256').update(readFileSync(path)).digest('hex');
assert.equal(verified.get('components.json'), sha(dist + '/components.json'));
assert.equal(meta.version, version);
assert.equal(meta.schema, 1);
assert.equal(readFileSync(root + '/.installer-sha256', 'utf8').trim(), sha(dist + '/install.sh'));
for (const name of ['executor', 'market', 'dex', 'control']) {
  const unit = name === 'executor' ? 'trading-platform.service' : 'trading-platform-' + name + '.service';
  assert.deepEqual(meta.services[name], {
    code: readFileSync(root + '/.' + name + '-sha256', 'utf8').trim(), unit: sha(root + '/deploy/' + unit),
  });
}
JS
# a2 contains the same bytes as the cached installation. Missing signatures must still fail.
cp "$tmp/a/SHA256SUMS" "$tmp/a2/"
run --package "$tmp/a2" && status=0 || status=$?
check '程序包命中缓存仍拒绝缺签名的清单' '[[ $status -ne 0 && $(readlink -f "$TP_APP_DIR/current") == "$first" ]] && grep -Eq "签名|SHA256SUMS\.sig" "$tmp/out"'
other_digest=$(sha256sum <"$tmp/b/SHA256SUMS")
TP_VERIFIED_SUMS_SHA256=${other_digest%% *} run --package "$tmp/a" && status=0 || status=$?
check '两次下载的清单都有效但内容不同，拒绝切换' '[[ $status -ne 0 && $(readlink -f "$TP_APP_DIR/current") == "$first" ]] && grep -q "清单与更新助手验证的摘要不一致" "$tmp/out"'
# Replace both the package and its digest with another valid build, replaying a's signature.
cp "$tmp/a/SHA256SUMS.sig" "$tmp/b/trading-platform.tar.gz" "$tmp/a2/"
(cd "$tmp/a2" && { head -n1 "$tmp/a/SHA256SUMS"; sha256sum trading-platform.tar.gz install.sh install-watch.sh install-mev-worker.sh main_watch.py; } >SHA256SUMS)
run --package "$tmp/a2" && status=0 || status=$?
check '同时替换程序包和清单中的摘要仍无法通过验签' '[[ $status -ne 0 && $(readlink -f "$TP_APP_DIR/current") == "$first" ]] && grep -q "签名" "$tmp/out"'
ci_sign_release "$tmp/a2" "$base_tag" trading-platform.tar.gz install.sh
run --package "$tmp/a2" && status=0 || status=$?
check '签名有效但包内版本与清单不符时保留原版本' '[[ $status -ne 0 && $(readlink -f "$TP_APP_DIR/current") == "$first" ]] && grep -q "程序包版本.*不一致" "$tmp/out"'

# Exercise the actual one-line bootstrap, with three harmless installers and no network or privilege change.
boot="$tmp/bootstrap"
mkdir -p "$boot/bin" "$boot/assets" "$boot/site"
cp "$root/deploy/bootstrap.sh" "$boot/"
ci_pin_fixture_key "$boot/bootstrap.sh"
cat >"$boot/bin/curl" <<'SH'
#!/usr/bin/env bash
set -eu
for arg in "$@"; do
  case "$arg" in
    */latest/download/SHA256SUMS|*/latest/download/SHA256SUMS.sig|*/download/"$TP_BOOT_TAG"/install*.sh)
      cp -- "$TP_BOOT_ASSETS/${arg##*/}" "${!#}"; exit ;;
  esac
done
exit 1
SH
printf '%s\n' '#!/bin/bash' 'exec "$@"' >"$boot/bin/sudo"
chmod +x "$boot/bin/"{curl,sudo}
for name in install.sh install-watch.sh install-mev-worker.sh; do
  printf '%s\n' 'read -r input' 'printf "%s\\n" "${0##*/} $* $input" >ran' >"$boot/assets/$name"
done
ci_sign_release "$boot/assets" "$base_tag" install.sh install-watch.sh install-mev-worker.sh
bootstrap_fixture() (
  cd "$boot/site" || exit 1
  TP_BOOT_ASSETS="$boot/assets" TP_BOOT_TAG="$base_tag" PATH="$boot/bin:$PATH" bash "$boot/bootstrap.sh" "$@" <<<fixture >"$tmp/out" 2>&1
)
for name in install.sh install-watch.sh install-mev-worker.sh; do
  bootstrap_fixture "$name" && status=0 || status=$?
  check "引导器核验 $name 并传入清单版本" '[[ $status -eq 0 && $(cat "$boot/site/ran") == "$name --latest-version $base_tag fixture" ]] && cmp -s "$boot/assets/$name" "$boot/site/$name"'
done
bootstrap_fixture install.sh --set-password --password-stdin && status=0 || status=$?
check '引导器保留仅修改配置的参数与标准输入' '[[ $status -eq 0 && $(cat "$boot/site/ran") == "install.sh --set-password --password-stdin fixture" ]]'
rm -f "$boot/site/ran"
cp "$boot/site/install.sh" "$boot/original"
printf '\n# altered\n' >>"$boot/assets/install.sh"
bootstrap_fixture install.sh && status=0 || status=$?
check '引导器拒绝被替换的安装器，保留本地副本' '[[ $status -ne 0 && ! -e "$boot/site/ran" ]] && cmp -s "$boot/original" "$boot/site/install.sh"'
(cd "$boot/assets" && { head -n1 SHA256SUMS; sha256sum install.sh install-watch.sh install-mev-worker.sh; } >forged && mv forged SHA256SUMS)
bootstrap_fixture install.sh && status=0 || status=$?
check '引导器拒绝同时被替换的安装器和清单' '[[ $status -ne 0 && ! -e "$boot/site/ran" ]] && cmp -s "$boot/original" "$boot/site/install.sh"'
fi

if part_is 4; then
for unsafe_queue in "$TP_APP_DIR/releases" "$TP_APP_DIR/runtime/updates" "$TP_CONF_DIR/queue" "$TP_DATA_DIR/queue" "$TP_IMPORT_DIR/queue" "/run/trading-platform-market/update" "$tmp"; do
  before_mode=$(stat -c '%u:%g %a' "$unsafe_queue" 2>/dev/null || echo absent)
  TP_UPDATE_DIR="$unsafe_queue" run --package "$tmp/a" && status=0 || status=$?
  check '拒绝更新交接目录与运行目录重叠且保持其权限' '[[ $status -ne 0 && "$(stat -c "%u:%g %a" "$unsafe_queue" 2>/dev/null || echo absent)" == "$before_mode" ]] && grep -q "更新交接目录须与" "$tmp/out"'
done
mkdir -m 700 "$tmp/mode-parent" "$tmp/mode-reader"
cat >"$tmp/mode-reader/stat" <<'SH'
#!/usr/bin/env bash
if [[ ${2-} == %a && ${!#} == "$TP_CI_MODE_PARENT" ]]; then
  case "$TP_CI_MODE_RESULT" in error) exit 1 ;; empty) exit 0 ;; invalid) echo 888; exit 0 ;; esac
fi
exec /usr/bin/stat "$@"
SH
chmod 700 "$tmp/mode-reader/stat"
for result in error empty invalid; do
  PATH="$tmp/mode-reader:$PATH" TP_CI_MODE_PARENT="$tmp/mode-parent" TP_CI_MODE_RESULT="$result" TP_UPDATE_DIR="$tmp/mode-parent/queue" run --package "$tmp/a" && status=0 || status=$?
  check "权限读数无法验证（$result）时不接管目录" '[[ $status -ne 0 && ! -e "$tmp/mode-parent/queue" ]] && grep -q "须已存在、由安装账户所有" "$tmp/out"'
done
unsafe_queue="$TP_DATA_DIR/legacy-queue"
TP_DATA_DIR="$tmp/other-data" TP_UPDATE_DIR="$unsafe_queue" run --package "$tmp/a" && status=0 || status=$?
check '修改目录参数时保护已安装单元的交易数据目录' '[[ $status -ne 0 && ! -e "$TP_DATA_DIR/legacy-queue" ]] && grep -q "更新交接目录须与" "$tmp/out"'
run --package "$tmp/a"
check '重复执行无变化' 'grep -q "无变化" "$tmp/out" && grep -q "程序包（未变化）" "$tmp/out" && grep -q "systemd 单元（未变化）" "$tmp/out"'
cat >"$TP_CONF_DIR/environment" <<'ENV'
NO_PROXY=localhost
COINGECKO_DEMO_API_KEY=first
PERPETUAL_COIN_IDS='{"BTC":"bitcoin"}'
PRIVATE_QUOTED='line one
HTTPS_PROXY=private-marker
COINGECKO_DEMO_API_KEY=private-marker
line four'
PRIVATE_CONTINUED=line-one\
HTTP_PROXY=private-marker
ENV
run --package "$tmp/a"
check '代理与公开行情变量分别投影，私有多行配置留在执行面' 'grep -Fxq "COINGECKO_DEMO_API_KEY=first" "$TP_APP_DIR/market.env" && [[ $(wc -l <"$TP_APP_DIR/market.env") == 3 && $(cat "$TP_APP_DIR/control-proxy.env") == "NO_PROXY=localhost" ]] && ! grep -q private-marker "$TP_APP_DIR/control-proxy.env" "$TP_APP_DIR/market.env"'
check 'root 助手只加载同一份代理白名单' 'cmp -s "$TP_APP_DIR/control-proxy.env" "$TP_APP_DIR/helper-proxy.env" && [[ $(stat -c %a "$TP_APP_DIR/helper-proxy.env") == 600 ]] && grep -Fxq "EnvironmentFile=-$TP_APP_DIR/helper-proxy.env" "$tmp/trading-platform-update.service" && grep -Fxq "EnvironmentFile=-$TP_APP_DIR/helper-proxy.env" "$tmp/trading-platform-import.service"'
cp "$TP_APP_DIR/.deployment/executor-key" "$tmp/exec.env.before"
cp "$TP_APP_DIR/.deployment/control-key" "$tmp/control.env.before"
cp "$TP_APP_DIR/.deployment/market-key" "$tmp/market.env.before"
sed -i 's/^COINGECKO_DEMO_API_KEY=first$/COINGECKO_DEMO_API_KEY=second/' "$TP_CONF_DIR/environment"
run --package "$tmp/a"
check '只改公开行情键时只有行情组件配置摘要变化' 'cmp -s "$TP_APP_DIR/.deployment/executor-key" "$tmp/exec.env.before" && cmp -s "$TP_APP_DIR/.deployment/control-key" "$tmp/control.env.before" && ! cmp -s "$TP_APP_DIR/.deployment/market-key" "$tmp/market.env.before"'
rm "$TP_CONF_DIR/environment"
run --package "$tmp/a"
set_var_lighter() { node -e 'const fs = require("fs"), f = process.argv[1], c = JSON.parse(fs.readFileSync(f, "utf8")); if (process.argv[2] === "off") c.varLighter = false; else if (process.argv[2] === "external") c.varLighter = "external"; else delete c.varLighter; fs.writeFileSync(f, JSON.stringify(c, null, 2) + "\n")' "$TP_CONF_DIR/config.json" "$1"; }
# Simulate an upgrade from v0.354.0 (unit still carrying Environment=TP_DEX_EXTERNAL=1 and active DEX unit files).
printf 'Environment=TP_DEX_EXTERNAL=1\n' >>"$TP_UNIT_FILE"
set_var_lighter external
TP_TEST_XYZ_LADDER=1 run --package "$tmp/a" && status=0 || status=$?
check '遗留 varLighter: "external" 从活跃/旧待机单元迁移为 off，去掉 DEX 单元并清除 TP_DEX_EXTERNAL' '[[ $status -eq 0 && ! -e "$tmp/trading-platform-dex.service" && ! -L "$TP_APP_DIR/dex" && ! -e "$TP_APP_DIR/dex.env" && ! -e "$TP_APP_DIR/.deployment/dex" && "$(cat "$TP_APP_DIR/.deployment/dex-mode")" == "off" ]] && ! grep -Eq "TP_DEX_EXTERNAL|--dex-socket" "$TP_UNIT_FILE"'
set_var_lighter on
TP_TEST_XYZ_LADDER=1 run --package "$tmp/a" && status=0 || status=$?
check '配置启用 DEX 且检测到已停产 xyz-io-ladder.service 仍在运行/自启时 fail-closed 拒绝并给出关停命令' '[[ $status -ne 0 && ! -e "$tmp/trading-platform-dex.service" && "$(cat "$TP_APP_DIR/.deployment/dex-mode")" == "off" ]] && grep -Fq "检测到已停产的外部原型 xyz-io-ladder.service 仍在运行或处于自启状态" "$tmp/out" && grep -Fq "sudo systemctl disable --now xyz-io-ladder.service" "$tmp/out"'
rm -f "$tmp/trading-platform-dex.service" && ln -s /dev/null "$tmp/trading-platform-dex.service"
run --package "$tmp/a" && status=0 || status=$?
check '手工 mask DEX 单元时保留 /dev/null 符号链接不覆盖不报错，主服务去掉 --dex-socket 且不注入 TP_DEX_EXTERNAL' '[[ $status -eq 0 && -L "$tmp/trading-platform-dex.service" && "$(readlink "$tmp/trading-platform-dex.service")" == /dev/null && "$(cat "$TP_APP_DIR/.deployment/dex-mode")" == "masked" && ! -L "$TP_APP_DIR/dex" ]] && ! grep -Eq "TP_DEX_EXTERNAL|--dex-socket" "$TP_UNIT_FILE"'
rm -f "$tmp/trading-platform-dex.service"
run --package "$tmp/a" && status=0 || status=$?
check '恢复正常配置后重新安装恢复 DEX 价差单元与 --dex-socket' '[[ $status -eq 0 && -f "$tmp/trading-platform-dex.service" && -L "$TP_APP_DIR/dex" && -f "$TP_APP_DIR/.deployment/dex" && "$(cat "$TP_APP_DIR/.deployment/dex-mode")" == "on" ]] && grep -Fq -- "--dex-socket /run/trading-platform-dex/dex.sock" "$TP_UNIT_FILE" && ! grep -q "TP_DEX_EXTERNAL" "$TP_UNIT_FILE"'
set_var_lighter off
run --package "$tmp/a" && status=0 || status=$?
check '写 varLighter: false 后重新安装去掉 DEX 价差单元、链接与组件记录（docs/dexspread.md 11.9）' '[[ $status -eq 0 && ! -e "$tmp/trading-platform-dex.service" && ! -L "$TP_APP_DIR/dex" && ! -e "$TP_APP_DIR/dex.env" && ! -e "$TP_APP_DIR/.deployment/dex" && "$(cat "$TP_APP_DIR/.deployment/dex-mode")" == "off" ]] && ! grep -Eq "TP_DEX_EXTERNAL|--dex-socket" "$TP_UNIT_FILE"'
set_var_lighter on
run --package "$tmp/a" && status=0 || status=$?
check '关闭后重新启用配置恢复 DEX 价差单元与 --dex-socket' '[[ $status -eq 0 && -f "$tmp/trading-platform-dex.service" && -L "$TP_APP_DIR/dex" && -f "$TP_APP_DIR/.deployment/dex" && "$(cat "$TP_APP_DIR/.deployment/dex-mode")" == "on" ]] && grep -Fq -- "--dex-socket /run/trading-platform-dex/dex.sock" "$TP_UNIT_FILE" && ! grep -q "TP_DEX_EXTERNAL" "$TP_UNIT_FILE"'
# Venue accounts for DEX live trading (docs/dexspread.md 12.13): three hidden lines, a root-only file outside the
# service's directories, never echoed; a change moves only the DEX component key, removal needs nothing from the release.
cp "$TP_APP_DIR/.deployment/dex-key" "$tmp/dex-key.none"; cp "$TP_APP_DIR/.deployment/executor-key" "$tmp/executor-key.none"
run --package "$tmp/a" --dex-keys-stdin </dev/null && status=0 || status=$?
check '--dex-keys-stdin 须和 --set-dex-keys 一起用' '[[ $status -ne 0 ]] && grep -q -- "须和 --set-dex-keys 一起使用" "$tmp/out"'
run --package "$tmp/a" --set-dex-keys --unset-dex-keys </dev/null && status=0 || status=$?
check '--set-dex-keys 与 --unset-dex-keys 不能同用' '[[ $status -ne 0 ]] && grep -q "只能用一个" "$tmp/out"'
run --package "$tmp/a" --set-dex-keys </dev/null && status=0 || status=$?
check '--set-dex-keys 不在终端里又没给 --dex-keys-stdin 时被拒' '[[ $status -ne 0 && ! -e "$TP_DEX_CONF_DIR/keys.env" ]] && grep -q "加 --dex-keys-stdin 从标准输入读三或四行" "$tmp/out"'
printf 'not-a-number\n\n%s\n' "$dex_address" | run --package "$tmp/a" --set-dex-keys --dex-keys-stdin && status=0 || status=$?
check '格式不对的账户编号被拒，不写文件、不回显' '[[ $status -ne 0 && ! -e "$TP_DEX_CONF_DIR/keys.env" ]] && grep -q "Lighter 账户编号须为非负整数" "$tmp/out" && ! grep -Eqi "not-a-number|$dex_address" "$tmp/out"'
printf '%s\n\n%s\n' "$dex_account" "$dex_address" | run --package "$tmp/a" --set-dex-keys --dex-keys-stdin && status=0 || status=$?
check '--set-dex-keys 写入场所账户文件（600），输出不带账户编号与地址' '[[ $status -eq 0 && "$(stat -c %a "$TP_DEX_CONF_DIR/keys.env")" == 600 ]] && grep -q "DEX 价差实盘账户：已配置 Lighter、Entropy" "$tmp/out" && ! grep -Eqi "$dex_account|$dex_address" "$tmp/out" && grep -Eqx "TP_DEX_KEYS=[A-Za-z0-9_-]+" "$TP_DEX_CONF_DIR/keys.env"'
check '场所账户不进配置与密钥文件' '! grep -Eqi "$dex_account|$dex_address|TP_DEX_KEYS" "$TP_CONF_DIR/config.json" "$TP_CONF_DIR/secrets.json"'
check '场所账户变了只动 DEX 的组件键，执行面的不变' '! cmp -s "$tmp/dex-key.none" "$TP_APP_DIR/.deployment/dex-key" && cmp -s "$tmp/executor-key.none" "$TP_APP_DIR/.deployment/executor-key"'
scalp_address='0x00000000000000000000000000000000000000cD'
printf '\n\n\n%s\n' "$scalp_address" | run --package "$tmp/a" --set-dex-keys --dex-keys-stdin && status=0 || status=$?
check '第 4 行可独立录入 Entropy 剥头皮账户且不回显地址' '[[ $status -eq 0 ]] && grep -q "DEX 价差实盘账户：已配置 Lighter、Entropy、Entropy 剥头皮" "$tmp/out" && ! grep -Eqi "$scalp_address" "$tmp/out"'
printf '\n\n\n-\n' | run --package "$tmp/a" --set-dex-keys --dex-keys-stdin && status=0 || status=$?
check '第 4 行填 - 去掉 Entropy 剥头皮账户' '[[ $status -eq 0 ]] && grep -q "DEX 价差实盘账户：已配置 Lighter、Entropy$" "$tmp/out"'
cp "$TP_APP_DIR/.deployment/dex-key" "$tmp/dex-key.set"; cp "$TP_DEX_CONF_DIR/keys.env" "$tmp/keys.set"; dex_keys_identity=$(stat -c '%i %z' "$TP_DEX_CONF_DIR/keys.env")
cp -p "$TP_CONF_DIR/config.json" "$tmp/dex-config.valid"
node -e 'const fs=require("fs"),file=process.argv[1],c=JSON.parse(fs.readFileSync(file)); c.budget={ limitPerMinute: 1 }; fs.writeFileSync(file,JSON.stringify(c));' "$TP_CONF_DIR/config.json"
for option in --set-dex-keys --unset-dex-keys; do
  if [[ "$option" == --set-dex-keys ]]; then printf '1234567\n\n\n' | run "$option" --dex-keys-stdin && status=0 || status=$?
  else run "$option" </dev/null && status=0 || status=$?; fi
  check "$option 候选预检失败保留正在使用的账户、inode 和部署记录" '[[ $status -ne 0 && $(stat -c "%i %z" "$TP_DEX_CONF_DIR/keys.env") == "$dex_keys_identity" ]] && grep -q "配置检查未通过" "$tmp/out" && cmp -s "$tmp/keys.set" "$TP_DEX_CONF_DIR/keys.env" && cmp -s "$tmp/dex-key.set" "$TP_APP_DIR/.deployment/dex-key"'
done
cp -p "$tmp/dex-config.valid" "$TP_CONF_DIR/config.json"
printf '\n\n\n' | run --package "$tmp/a" --set-dex-keys --dex-keys-stdin && status=0 || status=$?
check '三项都留空时沿用已保存的值，文件与组件键不变' '[[ $status -eq 0 ]] && grep -q "与现有配置相同，未改动" "$tmp/out" && cmp -s "$tmp/keys.set" "$TP_DEX_CONF_DIR/keys.env" && cmp -s "$tmp/dex-key.set" "$TP_APP_DIR/.deployment/dex-key"'
check '没有改动时连文件的元数据也不碰（运行中的服务按 ctime 核对，碰了会停用账户）' '[[ "$(stat -c "%i %z" "$TP_DEX_CONF_DIR/keys.env")" == "$dex_keys_identity" ]]'
run --package "$tmp/a" && status=0 || status=$?
check '普通重装保留场所账户文件' '[[ $status -eq 0 ]] && cmp -s "$tmp/keys.set" "$TP_DEX_CONF_DIR/keys.env" && cmp -s "$tmp/dex-key.set" "$TP_APP_DIR/.deployment/dex-key"'
mkdir "$tmp/dex-sync-fault"
cat >"$tmp/dex-sync-fault/sync" <<'SH'
#!/usr/bin/env bash
if [[ $# == 1 && $1 == "$TP_DEX_CONF_DIR" ]]; then exit 1; fi
exec /usr/bin/sync "$@"
SH
chmod +x "$tmp/dex-sync-fault/sync"
PATH="$tmp/dex-sync-fault:$PATH" run --unset-dex-keys </dev/null && status=0 || status=$?
dex_saved=("$TP_APP_DIR"/.config-recovery.*)
check '清除或恢复账户时无法落盘，保留私有原件并告知恢复位置' '[[ $status -ne 0 && ${#dex_saved[@]} == 1 && $(stat -c %a "${dex_saved[0]}") == 700 ]] && grep -Fq "${dex_saved[0]}" "$tmp/out" && cmp -s "${dex_saved[0]}/.dex-keys.original" "$tmp/keys.set" && cmp -s "$TP_DEX_CONF_DIR/keys.env" "$tmp/keys.set" && [[ $(stat -c "%u:%g:%a" "${dex_saved[0]}/.dex-keys.original") == "$(stat -c "%u:%g:%a" "$TP_DEX_CONF_DIR/keys.env")" ]] && grep -Fxq "$TP_DEX_CONF_DIR/keys.env" "${dex_saved[0]}/.dex-keys"'
if [[ -d "${dex_saved[0]}" ]]; then mv -- "${dex_saved[0]}" "$tmp/dex-failed-recovery"; fi
run --package "$tmp/a" --unset-dex-keys </dev/null && status=0 || status=$?
check '--unset-dex-keys 删除文件，DEX 的组件键回到没有账户时' '[[ $status -eq 0 && ! -e "$TP_DEX_CONF_DIR/keys.env" ]] && grep -q "DEX 价差场所账户已去掉" "$tmp/out" && cmp -s "$tmp/dex-key.none" "$TP_APP_DIR/.deployment/dex-key"'
run --package "$tmp/a" --unset-dex-keys </dev/null && status=0 || status=$?
check '没有场所账户时 --unset-dex-keys 不报错' '[[ $status -eq 0 ]] && grep -q "DEX 价差场所账户（本来就没有）" "$tmp/out"'
fi

if part_is 1; then
# Arming the page helpers (docs/update.md) against a stand-in systemctl: units are neither enabled nor active, `enable`
# fails for the units listed in TP_FAKE_FAIL. The update helper's marker goes into the root-owned program directory.
mkdir -p "$tmp/fakebin"
cat >"$tmp/fakebin/systemctl" <<'EOS'
#!/usr/bin/env bash
case $1 in
  is-enabled|is-active) exit 1 ;;
  enable) for unit in ${TP_FAKE_FAIL:-}; do [[ ${!#} == "$unit" ]] && exit 1; done; exit 0 ;;
  *) exit 0 ;;
esac
EOS
chmod +x "$tmp/fakebin/systemctl"
arm() { PATH="$tmp/fakebin:$PATH" TP_TEST_ARM=1 run "$@"; }
arm --package "$tmp/a" && status=0 || status=$?
check '启用在线更新助手后在程序目录写就绪标记（644），交接目录里没有' '[[ $status -eq 0 && -f "$TP_APP_DIR/.update-helper" && ! -L "$TP_APP_DIR/.update-helper" && "$(stat -c %a "$TP_APP_DIR/.update-helper")" == 644 && ! -e "$TP_IMPORT_DIR/.update-helper" ]] && grep -q "页面在线更新" "$tmp/out"'
TP_FAKE_FAIL=trading-platform-update.path arm --package "$tmp/a" && status=0 || status=$?
check '在线更新助手启用失败时删掉就绪标记，安装照常成功' '[[ $status -eq 0 && ! -e "$TP_APP_DIR/.update-helper" ]] && grep -q "无法设置 trading-platform-update.path 开机自启，页面在线更新暂不可用" "$tmp/out"'
arm --package "$tmp/a" >/dev/null && [[ -f "$TP_APP_DIR/.update-helper" ]]
# A release from before the online update (no update-helper.ts): the marker goes, the units stay.
mkdir -p "$tmp/src-d" && cp -R "$tmp/src-b/." "$tmp/src-d/" && rm "$tmp/src-d/src/service/update-helper.ts"
printf '\n没有在线更新助手\n' >>"$tmp/src-d/README.md"
bash "$tmp/src-d/deploy/package.sh" "$tmp/d" >/dev/null
ci_sign_release "$tmp/d" v9999.0.2
arm --package "$tmp/d" && status=0 || status=$?
check '装没有在线更新助手的版本时删掉就绪标记、保留单元' '[[ $status -eq 0 && ! -e "$TP_APP_DIR/.update-helper" && -f "$tmp/trading-platform-update.path" ]]'
rm -f "$tmp/trading-platform-update.path" && ln -s /dev/null "$tmp/trading-platform-update.path"
arm --package "$tmp/a" && status=0 || status=$?
check '手工 mask 在线更新单元时保留 /dev/null 符号链接、清除就绪标记并继续完成安装' '[[ $status -eq 0 && -L "$tmp/trading-platform-update.path" && "$(readlink "$tmp/trading-platform-update.path")" == /dev/null && ! -e "$TP_APP_DIR/.update-helper" ]] && grep -q "单元已屏蔽，跳过启用" "$tmp/out"'
rm -f "$tmp/trading-platform-update.path"
run --package "$tmp/a" >/dev/null || true
fi

# What a server set up before the ASTER pairs were retired still has (docs/pair-removal.md): the pair, its three accounts
# (test-only keys from the ASTER stand-in) and the ADL reserve. The new program accepts and ignores them silently.
(cd "$root" && node --input-type=module -e '
  const { MAIN, LONG, SHORT } = await import("./test/aster-fake.ts");
  process.stdout.write(JSON.stringify({ accounts: { main: MAIN, "long-1": LONG, "short-1": SHORT } }));') >"$TP_CONF_DIR/secrets.json"
node -e 'const [secretsFile] = process.argv.slice(1);
  const transfer = { threshold: "10", minTransfer: "1", maxTransfer: "1000", bufferRatio: "0.05", longReserve: "0", shortReserve: "0", cooldownMs: 30000, checkIntervalMs: 5000 };
  process.stdout.write(JSON.stringify({ secretsFile, port: 4720, budget: { limitPerMinute: 1200, adlReserve: 200 }, pairs: [{ id: "pair-1", main: "main", long: "long-1", short: "short-1", transfer }] }, null, 2));' "$TP_CONF_DIR/secrets.json" >"$TP_CONF_DIR/config.json"
chmod 644 "$TP_CONF_DIR/config.json" "$TP_CONF_DIR/secrets.json"
run --package "$tmp/a" && status=0 || status=$?
check '写好配置后执行成功' '[[ $status -eq 0 ]]'
check '配置经新程序校验' 'grep -q "配置有效：3 个账户，端口 4720，飞书未配置" "$tmp/out"'
check '已下线配对的 pairs 与 budget.adlReserve 被静默忽略且原样保留' '! grep -q "ASTER 配对已下线" "$tmp/out" && ! grep -q "adlReserve" "$tmp/out" && grep -q "\"short\": \"short-1\"" "$TP_CONF_DIR/config.json"'
check '没有模块时仍提示在页面导入' 'grep -q "下一步：在页面「设置」的「从工作台导入」" "$tmp/out"'
check '配置检查同时载入页面' 'grep -Eq "页面 [1-9][0-9]* 个文件" "$tmp/out"'
check '配置与密钥改为 600' '[[ "$(stat -c %a "$TP_CONF_DIR/config.json")" == 600 && "$(stat -c %a "$TP_CONF_DIR/secrets.json")" == 600 ]]'
check '输出 SSH 隧道说明' 'grep -q "ssh -N -L 4720:127.0.0.1:4720" "$tmp/out"'

if part_is 5; then
sed -i 's/"limitPerMinute": 1200/"limitPerMinute": 1/' "$TP_CONF_DIR/config.json"
run --package "$tmp/b" && status=0 || status=$?
check '配置无效时安装失败' '[[ $status -ne 0 ]] && grep -q "配置检查未通过，服务保持原版本" "$tmp/out"'
check '配置无效时仍是原版本' '[[ "$(readlink -f "$TP_APP_DIR/current")" == "$first" ]]'

sed -i 's/"limitPerMinute": 1,/"limitPerMinute": 1200,/' "$TP_CONF_DIR/config.json"
mkdir "$tmp/release-bin"
cat >"$tmp/release-bin/curl" <<'SH'
#!/usr/bin/env bash
set -eu
for arg in "$@"; do
  case "$arg" in */download/*/SHA256SUMS|*/download/*/SHA256SUMS.sig|*/download/*/install.sh|*/download/*/trading-platform.tar.gz) cp -- "$TP_FIXTURE_ASSETS/${arg##*/}" "${!#}"; exit; esac
done
exit 1
SH
cat >"$tmp/release-bin/bash" <<'SH'
#!/bin/bash
if [[ ${1:-} == */tp-update-*/install.sh && -n ${TP_DROP:-} ]]; then
  [[ -n ${!TP_DROP} ]] || exit 86
  unset "$TP_DROP"
fi
exec /bin/bash "$@"
SH
chmod +x "$tmp/release-bin/"{curl,bash}
run_release() { local assets=$1; shift; TP_FIXTURE_ASSETS="$assets" PATH="$tmp/release-bin:$PATH" run "$@"; }
# Execute the actual rendered command in a clean environment. Only curl is offline, and the negative controls
# each drop one directory at the bash boundary. No installation paths can leak in from the parent test process.
page_release() {
  local unit_dir=${TP_UNIT_FILE%/*} request_id
  local -a command
  read -r -a command < <(sed -n 's/^ExecStart=//p' "$unit_dir/trading-platform-update.service")
  request_id=$(node -e 'const id=require("crypto").randomUUID(); require("fs").writeFileSync(process.argv[1],
    JSON.stringify({id, version:"v9999.0.2", at:Date.now()}), {flag:"wx",mode:0o600}); console.log(id)' "$TP_UPDATE_DIR/update-request.json")
  env -i PATH="$tmp/release-bin:$PATH" NODE_COMPILE_CACHE="$NODE_COMPILE_CACHE" TP_FIXTURE_ASSETS="$tmp/b" \
    TP_TEST_MODE=1 TP_NODE_BIN="$TP_NODE_BIN" TP_UNIT_FILE="$TP_UNIT_FILE" TP_DROP="${2:-}" "${command[@]}" >"$tmp/out" 2>&1
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));
    if(r.id!==process.argv[2] || r.phase!==process.argv[3] || (r.phase==="failed" && !r.message.includes("无法确认原安装目录")))
      throw Error("Unexpected update receipt: " + r.phase + " " + r.message)' "$TP_UPDATE_DIR/update-result.json" "$request_id" "$1"
}
assert_page_dirs() {
  local unit_dir=${TP_UNIT_FILE%/*}
  grep -Fq -- "--config $TP_CONF_DIR/config.json --data-dir $TP_DATA_DIR --import-dir $TP_IMPORT_DIR " "$TP_UNIT_FILE"
  grep -Fq -- "--import-dir $TP_UPDATE_DIR" "$unit_dir/trading-platform-control.service"
  grep -Fxq "PathExists=$TP_IMPORT_DIR/request.json" "$unit_dir/trading-platform-import.path"
  grep -Fxq "PathExists=$TP_UPDATE_DIR/update-request.json" "$unit_dir/trading-platform-update.path"
  grep -Fq -- "--keys-file $TP_DEX_CONF_DIR/keys.env" "$unit_dir/trading-platform-dex.service"
}
# Keep each installation independent. The other four directories use the standard layout below the sandbox.
test_custom_page_dir() {
  local custom=$1 site="$tmp/site-$1"
  mkdir -p "$site/etc" "$site/var/lib"
  local -x TP_APP_DIR="$site/opt" TP_UNIT_FILE="$site/unit.service" TP_CONF_DIR="$site/etc/trading-platform" TP_DEX_CONF_DIR="$site/etc/trading-platform-dex"
  local -x TP_DATA_DIR="$site/var/lib/trading-platform" TP_IMPORT_DIR="$site/var/lib/trading-platform-import" TP_UPDATE_DIR="$site/var/lib/trading-platform-update"
  printf -v "$custom" '%s' "$site/custom"
  prepare --package "$tmp/a"
  page_release 'done'
  assert_page_dirs
  printf 'ok   单独指定 %s 时保留原安装目录和更新回执\n' "$custom"
}
# The five installations use only the two signed packages and the offline command
# fixtures. Give each batch its own output, compile cache and page-update directories.
custom_dir_batch() {
  local source=$tmp tmp=$1 custom
  shift
  local -x TMPDIR="$tmp" NODE_COMPILE_CACHE="$tmp/node-compile-cache"
  cp -R "$source/a" "$source/b" "$source/release-bin" "$tmp/"
  for custom in "$@"; do test_custom_page_dir "$custom"; done
}
if [[ $part == 5 ]]; then
  start_install_batch "$tmp/custom-a" custom_dir_batch TP_CONF_DIR TP_DATA_DIR TP_IMPORT_DIR
  start_install_batch "$tmp/custom-b" custom_dir_batch TP_UPDATE_DIR TP_DEX_CONF_DIR
fi

read -r original_tag _ <"$first/VERSION"
# The only pre-signature release. Use the exact published manifest and a dummy archive:
# the trusted manifest reaches the archive check, a modified one must fail before that.
mkdir "$tmp/legacy"
cat >"$tmp/legacy/SHA256SUMS" <<'SUMS'
d072f17a958d37fc2f9dc4e4e632a90d9c917839716f52862a7f2e7bb039c596  trading-platform.tar.gz
a19acd033ce3441778df19cc134f949013322a3ab0f5122e34d0cc72657ee3fa  install.sh
70b42f586e1922af35dbfb1fdf2e961df3fcb4ab5136b9b8849d2ded199be5de  install-watch.sh
c08473445e75a66af5608543b4fc6fc99e506417ec54e924c8dc992dc6c38cbc  install-mev-worker.sh
94e68e21e98d0b58dc02ef367126e905a6ca02ef16a4263a9f07da90b7859225  main_watch.py
SUMS
touch "$tmp/legacy/trading-platform.tar.gz"
run_release "$tmp/legacy" --version v0.296.1 && status=0 || status=$?
check '显式历史回退允许固定清单但仍核对程序包' '[[ $status -ne 0 ]] && grep -q "程序包 SHA-256 与校验清单不一致" "$tmp/out"'
run --package "$tmp/legacy" && status=0 || status=$?
check '历史回退例外不适用于离线包' '[[ $status -ne 0 ]] && grep -q "缺少签名" "$tmp/out"'
run_release "$tmp/legacy" --latest-version v0.296.1 && status=0 || status=$?
check '自动解析的版本不能使用无签名回退例外' '[[ $status -ne 0 ]] && grep -q "SHA256SUMS.sig" "$tmp/out"'
printf '\n' >>"$tmp/legacy/SHA256SUMS"
run_release "$tmp/legacy" --version v0.296.1 && status=0 || status=$?
check '历史回退拒绝清单变动且保留原版本' '[[ $status -ne 0 && $(readlink -f "$TP_APP_DIR/current") == "$first" ]] && grep -q "固定摘要不一致" "$tmp/out"'
run_release "$tmp/b" --version v9999.0.3 && status=0 || status=$?
check '命令行指定版本时拒绝另一版本的有效签名' '[[ $status -ne 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$first" ]] && grep -q "清单版本.*不一致" "$tmp/out"'
run_release "$tmp/b" --version v9999.0.3 --upgrade-from "$original_tag" && status=0 || status=$?
check '页面确认的目标与签名清单不符时保留原版' '[[ $status -ne 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$first" ]] && grep -q "与页面确认的.*不一致" "$tmp/out"'
for dropped in TP_CONF_DIR TP_DATA_DIR TP_IMPORT_DIR TP_UPDATE_DIR TP_DEX_CONF_DIR; do
  page_release failed "$dropped"
  check "子进程缺失 $dropped 时拒绝更新并保留原版本" '[[ $(readlink -f "$TP_APP_DIR/current") == "$first" ]]'
done
chmod g+w "$TP_UNIT_FILE"
page_release failed
chmod g-w "$TP_UNIT_FILE"
check '不从组可写的执行单元恢复安装路径' '[[ $(readlink -f "$TP_APP_DIR/current") == "$first" ]]'
page_release 'done'
assert_page_dirs
check '自定义目录通过真实更新助手和安装器升级成功' 'grep -q "已更新：程序 v" "$tmp/out"'
check '升级后指向新包且保留旧包' '[[ "$(readlink -f "$TP_APP_DIR/current")" != "$first" && -d "$first" ]] && grep -q "升级测试" "$TP_APP_DIR/current/README.md"'
check '升级保留配置（含已下线配对的 pairs）' 'grep -q "\"short\": \"short-1\"" "$TP_CONF_DIR/config.json" && grep -q "\"limitPerMinute\": 1200," "$TP_CONF_DIR/config.json"'

second=$(readlink -f "$TP_APP_DIR/current")
# The download completed against the previous release. Another maintenance process wins the installation lock.
( flock -x 8; run_release "$tmp/a" --version v9999.0.1 --upgrade-from "$original_tag" ) 8>"$TP_APP_DIR/.install.lock" && status=0 || status=$?
check '页面须先取得安装锁才能判断当前版本' '[[ $status -ne 0 ]] && grep -q "另一个安装进程" "$tmp/out"'
run_release "$tmp/a" --version v9999.0.1 --upgrade-from "$original_tag" && status=0 || status=$?
check '锁内发现命令行已切到更高版本，拒绝过期页面请求' '[[ $status -ne 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$second" ]] && grep -q "当前版本为 v9999.0.2，请重新确认" "$tmp/out"'
run_release "$tmp/a" --version "$original_tag" --upgrade-from v9999.0.2 && status=0 || status=$?
check '页面即使提供当前起始版本也不能降级' '[[ $status -ne 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$second" ]] && grep -q "须高于已装版本" "$tmp/out"'
run_release "$tmp/a" --latest-version "$original_tag" && status=0 || status=$?
check '引导器解析的 latest 不得自动降级' '[[ $status -ne 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$second" ]] && grep -q "低于已装版本" "$tmp/out"'
mv "$TP_APP_DIR/current" "$TP_APP_DIR/current.saved"
run_release "$tmp/a" --latest-version "$original_tag" && status=0 || status=$?
check '修复安装缺失 current 仍使用持久部署记录防降级' '[[ $status -ne 0 && ! -L "$TP_APP_DIR/current" ]] && grep -q "低于已装版本" "$tmp/out"'
ln -s "$first" "$TP_APP_DIR/current"
run_release "$tmp/a" --latest-version "$original_tag" && status=0 || status=$?
check '过时的 current 不能覆盖更新的部署记录' '[[ $status -ne 0 && "$(cat "$TP_APP_DIR/.deployment/current")" == "$second" ]] && grep -q "低于已装版本" "$tmp/out"'
# #237: Stale current pointing at A while .deployment/current is B (with distinct component digests) must fail closed on config-only runs.
check '升级包 B 与 A 具有不同的组件摘要' '! cmp -s "$first/.executor-sha256" "$second/.executor-sha256" && ! cmp -s "$first/.dex-sha256" "$second/.dex-sha256"'
cp -- "$TP_CONF_DIR/config.json" "$tmp/config.before-stale"
cp -- "$TP_UNIT_FILE" "$tmp/unit.before-stale"
TP_RELEASE_BASE=https://127.0.0.1:9/none run --watch-off && status=0 || status=$?
check '过时 current 下 --watch-off 拒绝仅改配置且不降级组件与部署记录' '[[ $status -ne 0 && "$(cat "$TP_APP_DIR/.deployment/current")" == "$second" && "$(readlink -f "$TP_APP_DIR/executor")" == "$second" && "$(readlink -f "$TP_APP_DIR/dex")" == "$second" ]] && cmp -s "$tmp/config.before-stale" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/unit.before-stale" "$TP_UNIT_FILE" && grep -q "不一致" "$tmp/out"'
printf 'stale-current-pw\n' | TP_RELEASE_BASE=https://127.0.0.1:9/none run --set-password --password-stdin && status=0 || status=$?
check '过时 current 下 --set-password 拒绝执行且不写密码不降级' '[[ $status -ne 0 && ! -e "$TP_CONF_DIR/login-password" && "$(cat "$TP_APP_DIR/.deployment/current")" == "$second" && "$(readlink -f "$TP_APP_DIR/executor")" == "$second" ]] && grep -q "不一致" "$tmp/out"'
printf '%s\n\n%s\n' "$dex_account" "$dex_address" | TP_RELEASE_BASE=https://127.0.0.1:9/none run --set-dex-keys --dex-keys-stdin && status=0 || status=$?
check '过时 current 下 --set-dex-keys 拒绝执行且不写账户不降级' '[[ $status -ne 0 && ! -e "$TP_DEX_CONF_DIR/keys.env" && "$(cat "$TP_APP_DIR/.deployment/current")" == "$second" && "$(readlink -f "$TP_APP_DIR/dex")" == "$second" ]] && grep -q "不一致" "$tmp/out"'
TP_RELEASE_BASE=https://127.0.0.1:9/none run --unset-dex-keys && status=0 || status=$?
check '过时 current 下 --unset-dex-keys 拒绝执行且保留部署记录' '[[ $status -ne 0 && "$(cat "$TP_APP_DIR/.deployment/current")" == "$second" && "$(readlink -f "$TP_APP_DIR/dex")" == "$second" ]] && grep -q "不一致" "$tmp/out"'
mv -Tf "$TP_APP_DIR/current.saved" "$TP_APP_DIR/current"
mv -- "$TP_APP_DIR/.deployment/current" "$tmp/dep-current.saved"
TP_RELEASE_BASE=https://127.0.0.1:9/none run --watch-off && status=0 || status=$?
mv -- "$tmp/dep-current.saved" "$TP_APP_DIR/.deployment/current"
check '部署记录 .deployment/current 缺失时仅改配置 fail-closed' '[[ $status -ne 0 && "$(readlink -f "$TP_APP_DIR/executor")" == "$second" ]] && grep -q "无法核对部署记录" "$tmp/out"'
TP_RELEASE_BASE=https://127.0.0.1:9/none run --watch-off && status=0 || status=$?
check '健康状态下 --watch-off 仍可离线仅改配置且保持在版本 B' '[[ $status -eq 0 && "$(cat "$TP_APP_DIR/.deployment/current")" == "$second" && "$(readlink -f "$TP_APP_DIR/current")" == "$second" && "$(readlink -f "$TP_APP_DIR/executor")" == "$second" ]]'
mv "$second/VERSION" "$second/VERSION.saved"
run_release "$tmp/b" --latest-version v9999.0.2 && status=0 || status=$?
mv "$second/VERSION.saved" "$second/VERSION"
check '已装目录缺 VERSION 拒绝默认安装' '[[ $status -ne 0 ]] && grep -q "无法读取已装版本" "$tmp/out"'
run_release "$tmp/a" --version "$original_tag" && status=0 || status=$?
check '命令行显式指定 --version 可装回上一版本' '[[ $status -eq 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$first" ]]'

# Emulate the first page update from v0.287.0. The old code supplied only TP_APP_DIR.
sed -i 's/ --conf-dir .*//' "$tmp/trading-platform-update.service"
legacy_page_release() (
  unset TP_CONF_DIR TP_DATA_DIR TP_IMPORT_DIR TP_UPDATE_DIR TP_DEX_CONF_DIR
  run_release "$tmp/b" --version v9999.0.2 --upgrade-from "$original_tag"
)
mv "$tmp/trading-platform-dex.service" "$tmp/dex.saved"
legacy_page_release && status=0 || status=$?
check '旧助手缺少可信 DEX 配置目录时停止，不猜默认路径' '[[ $status -ne 0 && $(readlink -f "$TP_APP_DIR/current") == "$first" ]] && grep -q "无法确认原安装目录" "$tmp/out"'
mv "$tmp/dex.saved" "$tmp/trading-platform-dex.service"
legacy_page_release
assert_page_dirs
check '旧助手首次更新从已安装单元恢复全部自定义目录' '[[ $(readlink -f "$TP_APP_DIR/current") == "$second" ]]'
prepare --package "$tmp/a"

if [[ $part == all ]]; then
  for custom in TP_CONF_DIR TP_DATA_DIR TP_IMPORT_DIR TP_UPDATE_DIR TP_DEX_CONF_DIR; do
    test_custom_page_dir "$custom"
  done
else
  wait_install_batches
fi

run --version 0.1.0 && status=0 || status=$?
check '版本号格式校验' '[[ $status -ne 0 ]] && grep -q "须形如 v0.1.0" "$tmp/out"'

# A secretsFile outside the config directory is never taken over (P3-1 of the step 4 review).
mkdir -p "$tmp/outside"
cp "$TP_CONF_DIR/secrets.json" "$tmp/outside/secrets.json"; chmod 640 "$tmp/outside/secrets.json"
sed -i "s|$TP_CONF_DIR/secrets.json|$tmp/outside/secrets.json|" "$TP_CONF_DIR/config.json"
run --package "$tmp/a" && status=0 || status=$?
check '目录外的密钥文件不改权限' '[[ "$(stat -c %a "$tmp/outside/secrets.json")" == 640 ]] && grep -q "未调整属主与权限" "$tmp/out"'
sed -i "s|$tmp/outside/secrets.json|$TP_CONF_DIR/secrets.json|" "$TP_CONF_DIR/config.json"
cp -p "$TP_CONF_DIR/config.json" "$tmp/original-config"
select_keys() { node -e 'const fs=require("fs"), [file,key]=process.argv.slice(1), cfg=JSON.parse(fs.readFileSync(file)); cfg.secretsFile=key; fs.writeFileSync(file,JSON.stringify(cfg));' "$TP_CONF_DIR/config.json" "$1"; }
printf 'CI_PRIVATE=fixture\n' >"$TP_CONF_DIR/environment"; chmod 640 "$TP_CONF_DIR/environment"
before=$(stat -c '%u:%g:%a:%i' "$TP_CONF_DIR/environment")
for alias in environment './environment' 'sub/../environment'; do
  select_keys "$TP_CONF_DIR/$alias"
  run --package "$tmp/a" && status=0 || status=$?
  check '保留文件及路径别名在接管前被拒绝' '[[ $status -ne 0 && $(stat -c "%u:%g:%a:%i" "$TP_CONF_DIR/environment") == "$before" && $(cat "$TP_CONF_DIR/environment") == CI_PRIVATE=fixture ]]'
done
ln "$TP_CONF_DIR/environment" "$TP_CONF_DIR/linked.json"
select_keys "$TP_CONF_DIR/linked.json"
run --package "$tmp/a" && status=0 || status=$?
check '密钥硬链接不改变原处权限' '[[ $status -ne 0 && $(stat -c "%u:%g:%a:%i" "$TP_CONF_DIR/environment") == "$before" ]] && grep -q "硬链接" "$tmp/out"'
rm "$TP_CONF_DIR/linked.json" "$TP_CONF_DIR/environment"
cp -p "$TP_CONF_DIR/secrets.json" "$TP_CONF_DIR/venue-keys.json"
select_keys "$TP_CONF_DIR/venue-keys.json"
run --package "$tmp/a" && status=0 || status=$?
check '合法的同目录自定义密钥文件可正常使用' '[[ $status -eq 0 ]] && cmp -s "$TP_CONF_DIR/secrets.json" "$TP_CONF_DIR/venue-keys.json"'
cp -p "$tmp/original-config" "$TP_CONF_DIR/config.json"; rm "$TP_CONF_DIR/venue-keys.json"
fi

# Parts 2 and 7 import from the same workbench on this machine, so both build its files: the environment file naming
# its data directory, and its oil execution accounts (hub.sqlite, encrypted with credentials.key).
if part_is 2 || part_is 7; then
mkdir -p "$tmp/wb/data"
printf 'DATA_DIR=%s\n' "$tmp/wb/data" >"$tmp/wb/workbench.env"
(cd "$root" && node --input-type=module -e '
  const { DatabaseSync } = await import("node:sqlite");
  const { randomBytes, createCipheriv } = await import("node:crypto");
  const { writeFileSync } = await import("node:fs");
  const [dir] = process.argv.slice(1);
  const key = randomBytes(32);
  writeFileSync(dir + "/data/credentials.key", key, { mode: 0o600 });
  const encrypt = value => { const iv = randomBytes(12); const cipher = createCipheriv("aes-256-gcm", key, iv); const data = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]); return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64"); };
  const db = new DatabaseSync(dir + "/data/hub.sqlite");
  db.exec("CREATE TABLE execution_accounts (exchange TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0, credentials TEXT, account_mode TEXT NOT NULL, identity TEXT)");
  db.prepare("INSERT INTO execution_accounts VALUES (?, ?, ?, ?, ?)").run("binance", 2, encrypt({ purpose: "execution", exchange: "binance", apiKey: "k".repeat(64), apiSecret: "s".repeat(64) }), "standard", "123456789");
  db.prepare("INSERT INTO execution_accounts VALUES (?, ?, ?, ?, ?)").run("okx", 1, encrypt({ purpose: "execution", exchange: "okx", apiKey: "q".repeat(36), apiSecret: "w".repeat(32), passphrase: "Pp-" + "z".repeat(12) }), "cross", "5551234567");
  db.close();
' "$tmp/wb")
fi

if part_is 2; then
# Importing from the workbench: its oil execution accounts are added beside the retired pair (kept as it is), and the
# result passes the new program's config check; when it does not, or the run is stopped, the files are put back.
cp -p "$TP_CONF_DIR/config.json" "$tmp/config.before"; cp -p "$TP_CONF_DIR/secrets.json" "$tmp/secrets.before"
current_before=$(readlink -f "$TP_APP_DIR/current")
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/c" --import-workbench --oil && status=0 || status=$?
check '导入后检查失败时恢复导入前的配置' '[[ $status -ne 0 ]] && grep -q "导入原油执行账户 Binance standard 账户 \*\*\*6789" "$tmp/out" && grep -q "已恢复导入前的配置文件" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json" && [[ "$(stat -c %a "$TP_CONF_DIR/secrets.json")" == 600 ]]'
check '导入后检查失败时仍是原版本' '[[ "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]]'
mkdir "$tmp/restore-fault"
cat >"$tmp/restore-fault/mv" <<'SH'
#!/usr/bin/env bash
if [[ ${!#} == "$TP_CONF_DIR/secrets.json" && "$*" == *"/.restore."* ]]; then exit 1; fi
exec /usr/bin/mv "$@"
SH
chmod +x "$tmp/restore-fault/mv"
PATH="$tmp/restore-fault:$PATH" TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/c" --import-workbench --oil && status=0 || status=$?
saved=("$TP_APP_DIR"/.config-recovery.*)
check '一项恢复失败时保留完整私有原件并标出位置' '[[ $status -ne 0 && ${#saved[@]} == 1 && $(stat -c %a "${saved[0]}") == 700 ]] && grep -Fq "${saved[0]}" "$tmp/out" && cmp -s "$tmp/config.before" "${saved[0]}/config.json" && cmp -s "$tmp/secrets.before" "${saved[0]}/secrets.json" && [[ $(stat -c "%u:%g:%a" "${saved[0]}/secrets.json") == "$(stat -c "%u:%g:%a" "$tmp/secrets.before")" ]]'
check '失败的原子替换保留完整目标，已恢复项可正常读取' 'cmp -s "$TP_CONF_DIR/config.json" "$tmp/config.before" && node -e "JSON.parse(require(\"fs\").readFileSync(process.argv[1]))" "$TP_CONF_DIR/secrets.json" && [[ -z $(find "$TP_CONF_DIR" -name ".restore.*" -print -quit) ]]'
cp -p "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json"
mkdir "$tmp/manifest-fault"
cat >"$tmp/manifest-fault/sync" <<'SH'
#!/usr/bin/env bash
set -eu
/usr/bin/sync "$@"
if [[ $# == 3 && $1 == "$TP_APP_DIR"/.config-recovery.*/.files ]]; then
  printf '%s\n' "${1%/*}" >"$TP_TEST_FAULT_RECORD"
  case "$TP_TEST_MANIFEST" in
    missing) rm -- "$1" ;;
    unreadable) chmod 000 "$1" ;;
    invalid) printf '../invalid\n' >>"$1" ;;
  esac
fi
SH
chmod +x "$tmp/manifest-fault/sync"
cat >"$tmp/manifest-fault/mv" <<'SH'
#!/usr/bin/env bash
if [[ $TP_TEST_MANIFEST == invalid && -f "$TP_TEST_FAULT_RECORD" && ${!#} == "$TP_APP_DIR/.deployment" ]]; then
  : >"$TP_TEST_FAULT_RECORD.activation"; exit 1
fi
exec /usr/bin/mv "$@"
SH
chmod +x "$tmp/manifest-fault/mv"
for fault in missing unreadable invalid; do
  fault_package="$tmp/c"; if [[ $fault == invalid ]]; then fault_package="$tmp/a"; fi
  rm -f -- "$tmp/fault-record"
  PATH="$tmp/manifest-fault:$PATH" TP_TEST_FAULT_RECORD="$tmp/fault-record" TP_TEST_MANIFEST="$fault" TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$fault_package" --import-workbench --oil && status=0 || status=$?
  retained=$(cat "$tmp/fault-record")
  check "恢复清单 $fault 时报告私有目录、保留完整原件并停止" '[[ $status -ne 0 && $(stat -c %a "$retained") == 700 && "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]] && grep -Fq "$retained" "$tmp/out" && grep -q "备份清单" "$tmp/out" && ! grep -q "已恢复导入前" "$tmp/out" && cmp -s "$tmp/config.before" "$retained/config.json" && cmp -s "$tmp/secrets.before" "$retained/secrets.json"'
  if [[ $fault == invalid ]]; then
    check '部署提交失败且清单损坏时不使用半恢复的配置启动上一版本' '[[ -e "$tmp/fault-record.activation" ]] && grep -q "未使用部分恢复的配置重新激活服务" "$tmp/out" && ! grep -q "已回退到" "$tmp/out"'
  fi
  cp -p -- "$tmp/config.before" "$TP_CONF_DIR/config.json"; cp -p -- "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json"
done
# Stopped by a signal while the new program checks the imported files: they are put back all the same.
copy_source_tree "$tmp/src-d"
sed -i "s|if (values\['check-config'\]) {|if (values['check-config']) { (await import('node:fs')).writeFileSync(process.env.TP_TEST_MARK, ''); await new Promise(resolve => setTimeout(resolve, 1500));|" "$tmp/src-d/src/service/main.ts"
fast_gzip "$tmp/src-d"
bash "$tmp/src-d/deploy/package.sh" "$tmp/d" >/dev/null
ci_sign_release "$tmp/d" "$base_tag"
rm -f "$tmp/mark"
TP_TEST_MARK="$tmp/mark" TP_WORKBENCH_ENV="$tmp/wb/workbench.env" bash "$install_sh" --package "$tmp/d" --import-workbench --oil >"$tmp/out" 2>&1 &
pid=$!
for _ in $(seq 100); do [[ -e "$tmp/mark" ]] && break; sleep 0.1; done
kill -TERM "$pid"; wait "$pid" && status=0 || status=$?
check '导入后收到停止信号时恢复导入前的配置' '[[ -e "$tmp/mark" && $status -eq 130 ]] && grep -q "导入原油执行账户 Binance standard 账户 \*\*\*6789" "$tmp/out" && grep -q "已恢复导入前的配置文件" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json"'
check '收到停止信号时仍是原版本' '[[ "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]]'

TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --oil && status=0 || status=$?
check '--oil 导入原油执行账户并通过配置检查' '[[ $status -eq 0 ]] && grep -q "导入原油执行账户 Binance standard 账户 \*\*\*6789" "$tmp/out" && grep -q "配置有效：3 个账户" "$tmp/out" && grep -q "，模块：原油" "$tmp/out" && ! grep -q "notionalLimits" "$TP_CONF_DIR/config.json"'
check '--oil 一并导入 OKX 执行账户（带 Passphrase）' 'grep -q "导入原油执行账户 OKX cross 账户 \*\*\*4567，凭据版本 1" "$tmp/out" && grep -Eq "\"venue\"[[:space:]]*:[[:space:]]*\"okx\"" "$TP_CONF_DIR/config.json" && grep -q "\"passphrase\": \"Pp-zzzzzzzzzzzz\"" "$TP_CONF_DIR/secrets.json"'
check '导入原油账户的输出不含密钥' '! grep -q "kkkkkkkk\|ssssssss\|qqqqqqqq\|wwwwwwww\|zzzzzzzz" "$tmp/out"'
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --oil && status=0 || status=$?
check '导入后配置与密钥仍为 600，已下线配对的 pairs 与账户原样保留' '[[ "$(stat -c %a "$TP_CONF_DIR/config.json")" == 600 && "$(stat -c %a "$TP_CONF_DIR/secrets.json")" == 600 ]] && grep -q "\"short\": \"short-1\"" "$TP_CONF_DIR/config.json" && grep -q "\"short-1\"" "$TP_CONF_DIR/secrets.json"'
check '重复导入原油账户保留现有设置、不改动配置' '[[ $status -eq 0 ]] && grep -q "已在本项目配置中，保留现有设置" "$tmp/out" && grep -q "没有新的原油执行账户，配置未改动" "$tmp/out" && grep -q "无变化" "$tmp/out"'
run --package "$tmp/a" --import-workbench --pairs wb-gold && status=0 || status=$?
check '不再接受 --pairs' '[[ $status -ne 0 ]] && grep -q "未知参数：--pairs" "$tmp/out"'
run --package "$tmp/a" --import-workbench && status=0 || status=$?
check '--import-workbench 须指定要导入的模块' '[[ $status -ne 0 ]] && grep -q -- "--import-workbench 须指定要导入的模块" "$tmp/out"'
run --package "$tmp/a" --oil && status=0 || status=$?
check '--oil 须和 --import-workbench 一起用' '[[ $status -ne 0 ]] && grep -q -- "--oil 须和 --import-workbench 一起使用" "$tmp/out"'
run --package "$tmp/a" --options && status=0 || status=$?
check '--options 须和 --import-workbench 一起用' '[[ $status -ne 0 ]] && grep -q -- "--options 须和 --import-workbench 一起使用" "$tmp/out"'
# The workbench here has no options key: the account is skipped with the reason and nothing else changes.
cp "$TP_CONF_DIR/config.json" "$tmp/config.before"
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --options && status=0 || status=$?
check '--options 在工作台没有期权密钥时跳过且不改配置' '[[ $status -eq 0 ]] && grep -q "跳过期权账户：工作台期权模块没有配置 Bybit 密钥" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json"'
fi

if part_is 7; then
# Run alone, this part first reaches the configuration part 2 leaves behind: the oil accounts beside the retired pair.
if [[ $part == 7 ]]; then
  TP_WORKBENCH_ENV="$tmp/wb/workbench.env" prepare --package "$tmp/a" --import-workbench --oil
  if ! grep -q "\"passphrase\": \"Pp-zzzzzzzzzzzz\"" "$TP_CONF_DIR/secrets.json"; then
    printf '前置步骤没有导入原油账户\n'; exit 1
  fi
  cp "$TP_CONF_DIR/config.json" "$tmp/config.before"
fi
run --package "$tmp/a" --monitor && status=0 || status=$?
check '--monitor 须和 --import-workbench 一起用' '[[ $status -ne 0 ]] && grep -q -- "--monitor 须和 --import-workbench 一起使用" "$tmp/out"'
run --package "$tmp/a" --monitor-alerts && status=0 || status=$?
check '--monitor-alerts 须和 --import-workbench 一起用' '[[ $status -ne 0 ]] && grep -q -- "--monitor-alerts 须和 --import-workbench 一起使用" "$tmp/out"'
run --package "$tmp/a" --monitor-variational && status=0 || status=$?
check '--monitor-variational 须和 --import-workbench 一起用' '[[ $status -ne 0 ]] && grep -q -- "--monitor-variational 须和 --import-workbench 一起使用" "$tmp/out"'
run --package "$tmp/a" --monitor-paper && status=0 || status=$?
check '--monitor-paper 须和 --import-workbench 一起用' '[[ $status -ne 0 ]] && grep -q -- "--monitor-paper 须和 --import-workbench 一起使用" "$tmp/out"'
run --package "$tmp/a" --asset && status=0 || status=$?
check '--asset 须和 --import-workbench 一起用' '[[ $status -ne 0 ]] && grep -q -- "--asset 须和 --import-workbench 一起使用" "$tmp/out"'
run --package "$tmp/a" --import-workbench --asset-owner alice && status=0 || status=$?
check '--asset-owner 须和 --asset 一起用' '[[ $status -ne 0 ]] && grep -q -- "--asset-owner 须和 --asset 一起使用" "$tmp/out"'
# The workbench's asset ledger with two users (alice and bob); the import copies one of them into the data directory.
# Enabling the monitor here is safe: only --check-config runs in test mode, which reads no market data.
mkdir -p "$tmp/wb/data/modules/asset"
(cd "$root" && node --input-type=module -e '
  const { writeWorkbenchLedger } = await import("./test/asset-fixture.ts");
  writeWorkbenchLedger(process.argv[1]);
' "$tmp/wb/data/modules/asset/ledger.sqlite")
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor --asset && status=0 || status=$?
check '账本有多个用户时须指定 --asset-owner，不改任何文件' '[[ $status -ne 0 && ! -e "$TP_DATA_DIR/asset.sqlite" ]] && grep -q "有多个用户（alice、bob），请用 --asset-owner <用户> 指定，未改动任何文件" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json"'
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor --asset --asset-owner alice && status=0 || status=$?
check '--monitor --asset 启用行情监控、导入资产账本并通过配置检查' '[[ $status -eq 0 ]] && grep -q "启用行情监控 Anthropic 价差" "$tmp/out" && grep -q "已写入资产账本 $TP_DATA_DIR/asset.sqlite：用户 alice" "$tmp/out" && grep -q "配置有效：.*行情监控、资产账本" "$tmp/out"'
check '导入的资产账本仅服务账户可读写且不含凭据' '[[ "$(stat -c %a "$TP_DATA_DIR/asset.sqlite")" == 600 ]] && ! grep -q "ciphertext-\|tail-k3y9" "$TP_DATA_DIR/asset.sqlite" "$tmp/out"'
cp "$TP_CONF_DIR/config.json" "$tmp/config.before"
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor --asset --asset-owner bob && status=0 || status=$?
check '重复导入只替换资产账本、保留配置' '[[ $status -eq 0 ]] && grep -q "已写入资产账本 $TP_DATA_DIR/asset.sqlite：用户 bob" "$tmp/out" && grep -q "配置未改动（资产账本已启用，只重新导入了账本" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json"'
# The workbench's market alerts (M-3b): the oil tiers and the one robot come over; Hynix has no file here.
mkdir -p "$tmp/wb/data/modules/monitor/oil"
printf '%s' '{"schemaVersion":1,"config":{"enabled":true,"rules":[{"id":"r1","label":"价差 5","metric":"spread","operator":"gte","threshold":5,"cooldownMinutes":30,"hysteresis":0.1,"enabled":true}]}}' >"$tmp/wb/data/modules/monitor/oil/monitor.json"
printf '%s' '{"version":1,"config":{"webhookUrl":"https://open.feishu.cn/open-apis/bot/v2/hook/install-test-hook-0001","signingSecret":"install-sign-0001"},"candidates":[]}' >"$tmp/wb/data/modules/monitor/notifications.json"
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor-alerts && status=0 || status=$?
check '--monitor-alerts 导入原油档位与机器人并通过配置检查' '[[ $status -eq 0 ]] && grep -q "导入行情告警：替换本服务的原油 1 档" "$tmp/out" && grep -q "已写入告警档位（原油 1 档）" "$tmp/out" && grep -q "海力士告警 未导入：工作台没有 hynix/alerts.json" "$tmp/out" && grep -q "\"feishuMonitor\"" "$TP_CONF_DIR/secrets.json" && [[ -f "$TP_DATA_DIR/monitor.sqlite" ]]'
check '导入告警的输出不含机器人地址与签名' '! grep -q "install-test-hook\|install-sign" "$tmp/out"'
# The workbench's Var token (M-3d-2): mode 644 is refused as the workbench refuses it; at 600 it comes over, privately.
var_token=$(cd "$root" && node --input-type=module -e 'const { fakeVariationalToken } = await import("./test/monitor-fake.ts"); process.stdout.write(fakeVariationalToken(Date.now() + 86400000, "install"));')
printf '{"version":1,"revision":3,"token":"%s","updatedAt":"2026-11-14T00:00:00.000Z"}\n' "$var_token" >"$tmp/wb/data/modules/monitor/variational-session.json"
chmod 644 "$tmp/wb/data/modules/monitor/variational-session.json"
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor-variational && status=0 || status=$?
check '--monitor-variational 不导入权限不是 600 的 token 文件' '[[ $status -eq 0 && ! -e "$TP_DATA_DIR/monitor-variational-session.json" ]] && grep -q "跳过 Var token：variational-session.json 权限不是 600" "$tmp/out"'
chmod 600 "$tmp/wb/data/modules/monitor/variational-session.json"
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor-variational && status=0 || status=$?
check '--monitor-variational 导入 token、仅服务账户可读写且输出不含 token' '[[ $status -eq 0 && "$(stat -c %a "$TP_DATA_DIR/monitor-variational-session.json")" == 600 ]] && grep -q "已写入Var token（版本 1，声明到期" "$tmp/out" && grep -q "$var_token" "$TP_DATA_DIR/monitor-variational-session.json" && ! grep -q "$var_token" "$tmp/out"'
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor-variational && status=0 || status=$?
check '重复导入同一个 Var token 时跳过' '[[ $status -eq 0 ]] && grep -q "跳过 Var token：本服务的 Var token 声明到期" "$tmp/out" && grep -q "\"revision\":1," "$TP_DATA_DIR/monitor-variational-session.json"'
# The workbench's paper records (M-5e2): written to the pending file only, which the service merges on its next check.
mkdir -p "$tmp/wb/data/modules/monitor/perpetual"
printf '%s\n' '{"version":1,"revision":3,"config":{"enabled":false,"rules":[]},"ruleStates":{},"history":[]}' >"$tmp/wb/data/modules/monitor/perpetual/opportunity-alerts.json"
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor-settings && status=0 || status=$?
check '--monitor-settings 交接已校验的机会提醒设置' '[[ $status -eq 0 && "$(stat -c %a "$TP_DATA_DIR/perpetual-alerts.import.json")" == 600 ]] && grep -q "\"revision\":3" "$TP_DATA_DIR/perpetual-alerts.import.json"'
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor-settings && status=0 || status=$?
check '重复导入保留已有待载入项' '[[ $status -eq 0 ]] && grep -q "已在本服务保存或待载入" "$tmp/out"'

(cd "$root" && node --input-type=module -e '
  const { writeFileSync } = await import("node:fs");
  const { paperPosition, paperState } = await import("./test/monitor-paper-fixture.ts");
  writeFileSync(process.argv[1], JSON.stringify(paperState([paperPosition("install-a1"), paperPosition("install-s1", { closedAt: Date.now() - 3600000 })])));
' "$tmp/wb/data/modules/monitor/perpetual/paper-positions.json")
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor-paper && status=0 || status=$?
check '--monitor-paper 写待载入文件、仅服务账户可读写，不碰持仓记录' '[[ $status -eq 0 && "$(stat -c %a "$TP_DATA_DIR/perpetual-paper-positions.import.json")" == 600 && ! -e "$TP_DATA_DIR/perpetual-paper-positions.json" ]] && grep -q "已写入持仓记录 2 条（待载入文件）" "$tmp/out" && grep -q "install-s1" "$TP_DATA_DIR/perpetual-paper-positions.import.json"'
TP_WORKBENCH_ENV="$tmp/wb/workbench.env" run --package "$tmp/a" --import-workbench --monitor-paper && status=0 || status=$?
check '重复导入持仓记录时跳过' '[[ $status -eq 0 ]] && grep -q "跳过持仓记录：本服务已有这些记录" "$tmp/out"'
fi

if part_is 3; then
# The heartbeat for the second server's main-watch: the address lands in config.json, the token in the key file (from
# stdin, never printed), the new program checks both, and a failed check puts them back.
watch_token=watch-install-token-0123456789abcdefgh
watch_to=http://203.0.113.9:8792/heartbeat
run --package "$tmp/a" --watch-token "$watch_token" && status=0 || status=$?
check '--watch-token 须和 --watch-url 一起用' '[[ $status -ne 0 ]] && grep -q -- "--watch-token 须和 --watch-url 一起使用" "$tmp/out"'
run --package "$tmp/a" --watch-url "$watch_to" --watch-off && status=0 || status=$?
check '--watch-url 与 --watch-off 不能同用' '[[ $status -ne 0 ]] && grep -q "只能用一个" "$tmp/out"'
run --package "$tmp/a" --watch-url "$watch_to" --watch-token short-token && status=0 || status=$?
check '过短的心跳令牌被拒且不回显' '[[ $status -ne 0 ]] && grep -q "须为 32~256 位" "$tmp/out" && ! grep -q "short-token" "$tmp/out"'
cp -p "$TP_CONF_DIR/config.json" "$tmp/config.before"; cp -p "$TP_CONF_DIR/secrets.json" "$tmp/secrets.before"
run --package "$tmp/a" --watch-url "$watch_to" && status=0 || status=$?
check '没存过令牌时只给地址被拒，不改任何文件' '[[ $status -ne 0 ]] && grep -q "还没有保存过心跳令牌" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json"'
run --package "$tmp/a" --watch-url "ftp://203.0.113.9/heartbeat" --watch-token "$watch_token" && status=0 || status=$?
check '不是 http(s) 的心跳地址被拒，不改任何文件' '[[ $status -ne 0 ]] && grep -q "watch.url 须为" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json"'
current_before=$(readlink -f "$TP_APP_DIR/current")
run --package "$tmp/c" --watch-url "$watch_to" --watch-token "$watch_token" && status=0 || status=$?
check '开启心跳后配置检查失败时恢复两个文件、仍是原版本' '[[ $status -ne 0 ]] && grep -q "巡检心跳：每 30 秒推送到 $watch_to" "$tmp/out" && grep -q "已恢复设置巡检心跳前的配置文件" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json" && [[ "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]]'
run --package "$tmp/a" --watch-url "$watch_to" --watch-token "$watch_token" && status=0 || status=$?
check '--watch-url 写入地址与令牌并通过配置检查' '[[ $status -eq 0 ]] && grep -q "巡检心跳：每 30 秒推送到 $watch_to" "$tmp/out" && grep -q "配置有效：.*巡检心跳" "$tmp/out" && [[ "$("$TP_NODE_BIN" -p "JSON.parse(require(\"fs\").readFileSync(process.argv[1], \"utf8\")).watch.url" "$TP_CONF_DIR/config.json")" == "$watch_to" && "$("$TP_NODE_BIN" -p "JSON.parse(require(\"fs\").readFileSync(process.argv[1], \"utf8\")).watch.token" "$TP_CONF_DIR/secrets.json")" == "$watch_token" ]]'
check '心跳令牌只在密钥文件里，两个文件仍为 600' '! grep -q "$watch_token" "$tmp/out" "$TP_CONF_DIR/config.json" && [[ "$(stat -c %a "$TP_CONF_DIR/config.json")" == 600 && "$(stat -c %a "$TP_CONF_DIR/secrets.json")" == 600 ]]'
check '开启心跳不动其余配置' '[[ "$("$TP_NODE_BIN" -e "const f = p => { const v = JSON.parse(require(\"fs\").readFileSync(p, \"utf8\")); delete v.watch; return JSON.stringify(v); }; process.stdout.write(String(f(process.argv[1]) === f(process.argv[2]) && f(process.argv[3]) === f(process.argv[4])))" "$tmp/config.before" "$TP_CONF_DIR/config.json" "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json")" == true ]]'
run --package "$tmp/a" --watch-url "$watch_to" --watch-token-stdin <<<"$watch_token" && status=0 || status=$?
check '从标准输入重复开启心跳不改动配置' '[[ $status -eq 0 ]] && grep -q "巡检心跳已是推送到 $watch_to，配置未改动" "$tmp/out" && grep -q "无变化" "$tmp/out"'
run --package "$tmp/a" --watch-url http://203.0.113.10:8792/heartbeat && status=0 || status=$?
check '只换心跳地址时沿用已存的令牌' '[[ $status -eq 0 ]] && grep -q "巡检心跳：每 30 秒推送到 http://203.0.113.10:8792/heartbeat" "$tmp/out" && grep -q "配置有效：.*巡检心跳" "$tmp/out" && grep -q "http://203.0.113.10:8792/heartbeat" "$TP_CONF_DIR/config.json" && grep -q "\"token\": \"$watch_token\"" "$TP_CONF_DIR/secrets.json"'
TP_WATCH_SENDER="$tmp/none/sender" run --package "$tmp/a" --watch-import && status=0 || status=$?
check '--watch-import 找不到工作台推送端配置时说明改用 --watch-url' '[[ $status -ne 0 ]] && grep -q "没有找到工作台心跳推送端的配置" "$tmp/out" && grep -q "请改用 --watch-url 与 --watch-token" "$tmp/out"'
sender_token=sender-file-token-0123456789abcdefghij
printf 'HEARTBEAT_URL=http://203.0.113.11:8792/heartbeat\nHEARTBEAT_TOKEN=%s\nREADY_URL=http://127.0.0.1:3100/api/ready\nTIMEOUT=5\n' "$sender_token" >"$tmp/sender"
TP_WATCH_SENDER="$tmp/sender" run --package "$tmp/a" --watch-import && status=0 || status=$?
check '--watch-import 取工作台推送端的地址与令牌，输出不含令牌' '[[ $status -eq 0 ]] && grep -q "巡检心跳：每 30 秒推送到 http://203.0.113.11:8792/heartbeat" "$tmp/out" && grep -q "配置有效：.*巡检心跳" "$tmp/out" && grep -q "http://203.0.113.11:8792/heartbeat" "$TP_CONF_DIR/config.json" && grep -q "\"token\": \"$sender_token\"" "$TP_CONF_DIR/secrets.json" && ! grep -q "$sender_token" "$tmp/out"'
run --package "$tmp/a" --watch-off && status=0 || status=$?
check '--watch-off 去掉地址与令牌，配置回到开启前' '[[ $status -eq 0 ]] && grep -q "巡检心跳已关闭" "$tmp/out" && ! grep -q "配置有效：.*巡检心跳" "$tmp/out" && ! grep -q "\"watch\"" "$TP_CONF_DIR/config.json" "$TP_CONF_DIR/secrets.json" && [[ "$("$TP_NODE_BIN" -e "const f = p => JSON.stringify(JSON.parse(require(\"fs\").readFileSync(p, \"utf8\"))); process.stdout.write(String(f(process.argv[1]) === f(process.argv[2]) && f(process.argv[3]) === f(process.argv[4])))" "$tmp/config.before" "$TP_CONF_DIR/config.json" "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json")" == true ]]'
run --package "$tmp/a" --watch-off && status=0 || status=$?
check '重复关闭心跳不改动配置' '[[ $status -eq 0 ]] && grep -q "巡检心跳本来就没有开启，配置未改动" "$tmp/out"'
# No --version or --package: the installed release is kept, nothing is fetched (TP_RELEASE_BASE points nowhere).
current_before=$(readlink -f "$TP_APP_DIR/current")
TP_RELEASE_BASE=https://127.0.0.1:9/none run --watch-url "$watch_to" --watch-token "$watch_token" && status=0 || status=$?
check '只开心跳时沿用已装版本、不联网' '[[ $status -eq 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]] && grep -q "程序包（未变化）" "$tmp/out" && grep -q "巡检心跳：每 30 秒推送到 $watch_to" "$tmp/out" && grep -q "配置有效：.*巡检心跳" "$tmp/out"'
TP_RELEASE_BASE=https://127.0.0.1:9/none run --watch-off && status=0 || status=$?
check '只关心跳时沿用已装版本、不联网' '[[ $status -eq 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]] && grep -q "巡检心跳已关闭" "$tmp/out"'
fi

if part_is 8; then
# MEV arbitrage (docs/mev.md): the two addresses land in config.json, the node address and the hot wallet's key in the
# key file (from stdin, never printed), the new program checks both, and --unset-mev takes them out again.
mev_key=0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318
mev_executor=0x00000000000000000000000000000000004D4556
mev_owner=0x000000000000000000000000000000000000B0B0
mev_rpc=https://eth.example.invalid/v2/rpc-key-secret
mev_field() { "$TP_NODE_BIN" -p "JSON.parse(require(\"fs\").readFileSync(process.argv[1], \"utf8\")).mev?.[process.argv[2]] ?? \"\"" "$1" "$2"; }
# The standalone worker only reads package a. Its unit, install lock, cache and output stay outside the host fixture.
run_mev_worker_checks() {
  local package="$tmp/a" status mw_token2
  local tmp=$1
  local mw_app="$tmp/opt" mw_etc="$tmp/etc" mw_var="$tmp/var" mw_unit="$tmp/worker.service"
  local -x MEV_WORKER_APP_DIR="$mw_app" MEV_WORKER_CONF_DIR="$mw_etc" MEV_WORKER_DATA_DIR="$mw_var" MEV_WORKER_UNIT_FILE="$mw_unit"
  local -x TMPDIR="$tmp" NODE_COMPILE_CACHE="$tmp/node-compile-cache"
  check 'install-mev-worker.sh 语法正确' 'bash -n "$root/deploy/install-mev-worker.sh"'
  printf '%s\n\n' "$mev_key" | bash "$package/install-mev-worker.sh" --package "$package" --owner "$mev_owner" --rpc-url "$mev_rpc" --worker-id node-01 --reth-group reth --key-stdin >"$tmp/out" 2>&1 && status=0 || status=$?
  check 'install-mev-worker.sh 首次安装生成 LoadCredential 单元与 0600 密钥（不回显私钥）' '[[ $status -eq 0 ]] && grep -q "LoadCredential=secrets:$mw_etc/secrets.json" "$mw_unit" && grep -q "SupplementaryGroups=reth" "$mw_unit" && [[ "$(stat -c %a "$mw_etc/secrets.json")" == 600 ]] && ! grep -q "${mev_key#0x}" "$tmp/out" "$mw_unit" "$mw_etc/config.json"'
  bash "$package/install-mev-worker.sh" --package "$package" >"$tmp/out" 2>&1 && status=0 || status=$?
  check 'install-mev-worker.sh 重复执行无变化时增量跳过' '[[ $status -eq 0 ]] && grep -q "无变化" "$tmp/out"'
  mkdir "$tmp/altered"
  cp "$package/"{trading-platform.tar.gz,SHA256SUMS,SHA256SUMS.sig} "$tmp/altered/"
  sed -i '1s/.$/a/' "$tmp/altered/SHA256SUMS"
  bash "$package/install-mev-worker.sh" --package "$tmp/altered" >"$tmp/out" 2>&1 && status=0 || status=$?
  check 'MEV Worker 命中缓存仍拒绝篡改过的发布清单' '[[ $status -ne 0 ]] && grep -q "签名" "$tmp/out"'
  ci_sign_release "$tmp/altered" v9998.0.0 trading-platform.tar.gz
  mkdir "$tmp/bin"
  cat >"$tmp/bin/curl" <<'SH'
#!/bin/bash
for arg in "$@"; do
  case "$arg" in */latest/download/SHA256SUMS*) cp -- "$TMPDIR/altered/${arg##*/}" "${!#}"; exit ;; esac
done
exit 1
SH
  chmod +x "$tmp/bin/curl"
  PATH="$tmp/bin:$PATH" bash "$package/install-mev-worker.sh" >"$tmp/out" 2>&1 && status=0 || status=$?
  check 'MEV Worker 拒绝 latest 返回较早的签名版本' '[[ $status -ne 0 ]] && grep -q "低于已装版本" "$tmp/out"'
  mv "$mw_app/current" "$mw_app/current.saved"
  PATH="$tmp/bin:$PATH" bash "$package/install-mev-worker.sh" >"$tmp/out" 2>&1 && status=0 || status=$?
  mv -Tf "$mw_app/current.saved" "$mw_app/current"
  check 'MEV Worker 有安装标记但缺少 current 拒绝默认安装' '[[ $status -ne 0 ]] && grep -q "无法读取已装版本" "$tmp/out"'
  printf 'bad-token\n' | bash "$package/install-mev-worker.sh" --package "$package" --control-token-stdin >"$tmp/out" 2>&1 && status=0 || status=$?
  check 'install-mev-worker.sh 校验失败时保留原密钥文件' '[[ $status -ne 0 ]] && ! grep -q "bad-token" "$mw_etc/secrets.json"'
  mw_token2=mev_ctrl_token_rotated_9876543210abcdefghijklmnopqrstuvwxyz
  printf '%s\n' "$mw_token2" | bash "$package/install-mev-worker.sh" --package "$package" --control-token-stdin >"$tmp/out" 2>&1 && status=0 || status=$?
  check 'install-mev-worker.sh --control-token-stdin 仅轮换令牌并保留私钥' '[[ $status -eq 0 ]] && grep -q "$mw_token2" "$mw_etc/secrets.json" && grep -q "$mev_key" "$mw_etc/secrets.json" && ! grep -q "$mw_token2" "$tmp/out"'
  bash "$package/install-mev-worker.sh" --uninstall >"$tmp/out" 2>&1 && status=0 || status=$?
  check 'install-mev-worker.sh --uninstall 移除服务与程序并保留配置与数据目录' '[[ $status -eq 0 && ! -e "$mw_unit" && ! -e "$mw_app" && -f "$mw_etc/secrets.json" && -d "$mw_var" ]]'
}
# Exercise the signed installer in its own sandbox. Keep /etc and /run links independent, including dangling links
# after a bad rollback. Stopping a unit must not disable it and enabling it must not start it.
run_mev_rollback_checks() {
  local package="$tmp/a" status fault running enabled
  local tmp=$1
  local -x MEV_WORKER_APP_DIR="$tmp/opt" MEV_WORKER_CONF_DIR="$tmp/etc" MEV_WORKER_DATA_DIR="$tmp/var" MEV_WORKER_UNIT_FILE="$tmp/worker.service"
  local -x TMPDIR="$tmp" NODE_COMPILE_CACHE="$tmp/node-compile-cache" TP_TEST_MEV_SYSTEMCTL="$tmp/bin/systemctl"
  local -x PATH="$tmp/bin:$PATH"
  mkdir "$tmp/bin"
  cat >"$TP_TEST_MEV_SYSTEMCTL" <<'SH'
#!/bin/bash
set -eu
cd "$TMPDIR"
unit=$MEV_WORKER_UNIT_FILE
case $1 in
  show)
    if [[ ! -f $unit ]]; then
      if [[ -L persistent && -e ignore-disable ]]; then touch checked-after-delete; fi
      printf 'LoadState=not-found\nActiveState=inactive\nUnitFileState=\n'
      exit 4
    fi
    enabled=disabled
    if [[ -L persistent ]]; then enabled=enabled
    elif [[ -L temporary ]]; then enabled=enabled-runtime; fi
    printf 'LoadState=loaded\nActiveState=%s\nUnitFileState=%s\n' "$(<running)" "$enabled"
    ;;
  daemon-reload) ;;
  is-active) [[ $(<running) == active ]] ;;
  enable)
    [[ -f $unit ]]
    if [[ $2 == --runtime ]]; then ln -sfn "$unit" temporary
    else ln -sfn "$unit" persistent; fi
    ;;
  disable)
    [[ -f $unit ]]
    if [[ ! -e ignore-disable ]]; then rm -f persistent; fi
    ;;
  stop) [[ -f $unit ]]; echo inactive >running ;;
  restart)
    [[ -f $unit ]]
    if [[ $(readlink "$MEV_WORKER_APP_DIR/current") != previous ]]; then
      [[ -L persistent ]] && ! cmp -s "$unit" original.service || exit 2
      touch restarted
      if [[ $FAIL_AT == restart ]]; then echo failed >running; exit 1; fi
    else
      cmp -s "$unit" original.service
    fi
    echo active >running
    ;;
  *) exit 2 ;;
esac
SH
  cat >"$tmp/bin/curl" <<'SH'
#!/bin/bash
[[ ${!#} == http://127.0.0.1:4735/healthz && $FAIL_AT == health ]] && touch "$TMPDIR/probed"
exit 1
SH
  printf '#!/bin/bash\n[[ $1 == 0.5 ]]\n' >"$tmp/bin/sleep"
  chmod +x "$tmp/bin/"*
  inject_failure() {
    rm -f "$tmp/restarted" "$tmp/probed"
    printf '%s\n\n' "$mev_key" | FAIL_AT="$fault" bash "$package/install-mev-worker.sh" --package "$package" --key-stdin \
      --owner "$mev_owner" --rpc-url "$mev_rpc" --worker-id candidate >"$tmp/out" 2>&1 && status=0 || status=$?
  }
  reached_failure() {
    [[ $status -ne 0 && -f "$tmp/restarted" ]] && ! grep -q '未能完整恢复' "$tmp/out" || return 1
    if [[ $fault == restart ]]; then grep -q 'systemctl restart .*失败' "$tmp/out" && [[ ! -e "$tmp/probed" ]]
    else grep -q '未通过 /healthz' "$tmp/out" && [[ -f "$tmp/probed" ]]; fi
  }
  echo inactive >"$tmp/running"
  for fault in restart health; do
    inject_failure
    check "MEV Worker 首装 $fault 失败后已停止且移除新单元、链接、配置和密钥" \
      'reached_failure && [[ $(<"$tmp/running") == inactive && ! -L "$tmp/persistent" && ! -L "$tmp/temporary" && ! -f "$MEV_WORKER_UNIT_FILE" && ! -L "$tmp/opt/current" && ! -e "$tmp/etc/config.json" && ! -e "$tmp/etc/secrets.json" ]]'
  done
  fault=health
  touch "$tmp/ignore-disable"
  inject_failure
  local -a first_backups=("$tmp/opt"/.backup.*)
  check 'MEV Worker 首装禁用假成功，删除前识别悬空链接风险、删除后仍核对并报告恢复不完整' \
    '[[ $status -ne 0 && -f "$tmp/probed" && $(<"$tmp/running") == inactive && -L "$tmp/persistent" && ! -e "$MEV_WORKER_UNIT_FILE" && -f "$tmp/checked-after-delete" && ! -L "$tmp/opt/current" && ! -e "$tmp/etc/secrets.json" && ${#first_backups[@]} == 1 && -d "${first_backups[0]}" ]] && grep -q "首次安装回滚未确认" "$tmp/out" && grep -q "未能完整恢复" "$tmp/out" && grep -Fq "${first_backups[0]}" "$tmp/out"'
  rm -f "$tmp/ignore-disable" "$tmp/persistent"
  if [[ -d ${first_backups[0]} ]]; then mv -- "${first_backups[0]}" "$tmp/first-backup"; fi
  # The previous deployment uses a relative link and differs from the candidate in every restored file.
  mkdir "$tmp/opt/previous"
  ln -s previous "$tmp/opt/current"
  printf '[Unit]\nDescription=Old worker\n[Service]\nExecStart=/usr/bin/true\n[Install]\nWantedBy=multi-user.target\n' >"$tmp/original.service"
  printf '{"workerId":"old"}\n' >"$tmp/config.json"
  printf '{}\n' >"$tmp/secrets.json"
  cp "$tmp/original.service" "$MEV_WORKER_UNIT_FILE"
  cp "$tmp/"{config,secrets}.json "$tmp/etc/"
  chmod 600 "$tmp/etc/secrets.json"
  original_state() {
    [[ $(<"$tmp/running") == "$running" && $(readlink "$tmp/opt/current") == previous ]] || return 1
    cmp -s "$MEV_WORKER_UNIT_FILE" "$tmp/original.service" && cmp -s "$tmp/etc/config.json" "$tmp/config.json" && cmp -s "$tmp/etc/secrets.json" "$tmp/secrets.json" || return 1
    case $enabled in
      enabled) [[ -L "$tmp/persistent" && ! -L "$tmp/temporary" ]] ;;
      enabled-runtime) [[ ! -L "$tmp/persistent" && -L "$tmp/temporary" ]] ;;
      disabled) [[ ! -L "$tmp/persistent" && ! -L "$tmp/temporary" ]] ;;
    esac
  }
  for fault in restart health; do
    for running in active inactive; do
      for enabled in enabled disabled enabled-runtime; do
        echo "$running" >"$tmp/running"
        rm -f "$tmp/persistent" "$tmp/temporary"
        if [[ $enabled == enabled ]]; then ln -s "$MEV_WORKER_UNIT_FILE" "$tmp/persistent"
        elif [[ $enabled == enabled-runtime ]]; then ln -s "$MEV_WORKER_UNIT_FILE" "$tmp/temporary"; fi
        inject_failure
        check "MEV Worker $fault 失败后恢复原文件、current、$running + $enabled" 'reached_failure && original_state'
      done
    done
  done
  # Never guess a transitioning service's state or trust a successful disable without reading back both states.
  fault=restart
  enabled=disabled
  rm -f "$tmp/persistent" "$tmp/temporary"
  running=activating
  echo "$running" >"$tmp/running"
  inject_failure
  check 'MEV Worker 过渡状态不切换、不重启' \
    '[[ $status -ne 0 && ! -f "$tmp/restarted" ]] && grep -q "无法确认 MEV Worker 原有运行状态" "$tmp/out" && original_state'
  echo inactive >"$tmp/running"
  touch "$tmp/ignore-disable"
  inject_failure
  local -a backups=("$tmp/opt"/.backup.*)
  check 'MEV Worker 假成功的禁用命令被回读发现，保留私有备份' \
    '[[ $status -ne 0 && -f "$tmp/restarted" && -L "$tmp/persistent" && ${#backups[@]} == 1 && $(stat -c %a "${backups[0]}") == 700 ]] && grep -q "未能完整恢复" "$tmp/out" && grep -Fq "${backups[0]}" "$tmp/out" && cmp -s "${backups[0]}/secrets.json" "$tmp/secrets.json"'
}
if [[ $part == 8 ]]; then
  start_install_batch "$tmp/mw" run_mev_worker_checks
  start_install_batch "$tmp/mw-rollback" run_mev_rollback_checks
fi
# Keep local and remote MEV configuration in sequence on the same host.
cp -p "$TP_CONF_DIR/config.json" "$tmp/config.before"; cp -p "$TP_CONF_DIR/secrets.json" "$tmp/secrets.before"
run --package "$tmp/a" --mev-executor "$mev_executor" && status=0 || status=$?
check '--mev-executor 须和 --set-mev 一起用' '[[ $status -ne 0 ]] && grep -q -- "须和 --set-mev 一起使用" "$tmp/out"'
run --package "$tmp/a" --set-mev --mev-stdin --mev-executor "$mev_executor" </dev/null && status=0 || status=$?
check '--set-mev 缺地址被拒' '[[ $status -ne 0 ]] && grep -q "须同时给出 --mev-executor 与 --mev-owner" "$tmp/out"'
run --package "$tmp/a" --set-mev --unset-mev --mev-executor "$mev_executor" --mev-owner "$mev_owner" </dev/null && status=0 || status=$?
check '--set-mev 与 --unset-mev 不能同用' '[[ $status -ne 0 ]] && grep -q "只能用一个" "$tmp/out"'
run --package "$tmp/a" --set-mev --mev-executor "$mev_executor" --mev-owner "$mev_owner" </dev/null && status=0 || status=$?
check '不在终端且没有 --mev-stdin 时不读私钥' '[[ $status -ne 0 ]] && grep -q "加 --mev-stdin 从标准输入读三行" "$tmp/out"'
printf '%s\n\n%s\n' "$mev_rpc" not-a-key-0123 | run --package "$tmp/a" --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner "$mev_owner" && status=0 || status=$?
check '格式不对的私钥被拒且不回显，不改任何文件' '[[ $status -ne 0 ]] && grep -q "mev 的私钥格式无效" "$tmp/out" && ! grep -q "not-a-key-0123\|rpc-key-secret" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json"'
printf '%s\n\n%s\n' "http://203.0.113.9:8545/rpc-key-secret" "$mev_key" | run --package "$tmp/a" --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner "$mev_owner" && status=0 || status=$?
check '公网明文 http 的节点地址被拒且不回显' '[[ $status -ne 0 ]] && grep -q "节点地址须为 https 地址" "$tmp/out" && ! grep -q "rpc-key-secret\|203.0.113.9:8545" "$tmp/out" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json"'
printf '\n\n%s\n' "$mev_key" | run --package "$tmp/a" --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner "$mev_owner" && status=0 || status=$?
check '第一次开启没给节点地址被拒' '[[ $status -ne 0 ]] && grep -q "还没有保存过节点地址" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json"'
printf '%s\n\n%s\n' "$mev_rpc" "$mev_key" | run --package "$tmp/a" --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner "$mev_executor" && status=0 || status=$?
check '合约与 owner 同一地址被拒' '[[ $status -ne 0 ]] && grep -q "不能是同一个地址" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json"'
current_before=$(readlink -f "$TP_APP_DIR/current")
printf '%s\n\n%s\n' "$mev_rpc" "$mev_key" | run --package "$tmp/c" --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner "$mev_owner" && status=0 || status=$?
check '开启 MEV 后配置检查失败时恢复两个文件、仍是原版本' '[[ $status -ne 0 ]] && grep -q "已恢复设置 MEV 套利前的配置文件" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json" && [[ "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]]'
printf '%s\n\n%s\n' "$mev_rpc" "$mev_key" | run --package "$tmp/a" --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner "$mev_owner" && status=0 || status=$?
check '--set-mev 写入地址、节点与私钥并通过配置检查' '[[ $status -eq 0 ]] && grep -q "MEV 套利（以太坊主网）：执行合约 0x00000000000000000000000000000000004d4556，利润收款 0x000000000000000000000000000000000000b0b0，热钱包 0x[0-9a-f]\{40\}，节点 eth.example.invalid" "$tmp/out" && grep -q "配置有效：.*MEV" "$tmp/out" && [[ "$(mev_field "$TP_CONF_DIR/config.json" executor)" == 0x00000000000000000000000000000000004d4556 && "$(mev_field "$TP_CONF_DIR/secrets.json" rpcUrl)" == "$mev_rpc" && "$(mev_field "$TP_CONF_DIR/secrets.json" privateKey)" == "$mev_key" ]]'
check '私钥与节点地址只在密钥文件里，两个文件仍为 600' '! grep -q "${mev_key#0x}\|rpc-key-secret" "$tmp/out" "$TP_CONF_DIR/config.json" && [[ "$(stat -c %a "$TP_CONF_DIR/config.json")" == 600 && "$(stat -c %a "$TP_CONF_DIR/secrets.json")" == 600 ]]'
check '开启 MEV 不动其余配置' '[[ "$("$TP_NODE_BIN" -e "const f = p => { const v = JSON.parse(require(\"fs\").readFileSync(p, \"utf8\")); delete v.mev; return JSON.stringify(v); }; process.stdout.write(String(f(process.argv[1]) === f(process.argv[2]) && f(process.argv[3]) === f(process.argv[4])))" "$tmp/config.before" "$TP_CONF_DIR/config.json" "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json")" == true ]]'
printf '%s\n\n%s\n' "$mev_rpc" "$mev_key" | run --package "$tmp/a" --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner "$mev_owner" && status=0 || status=$?
check '重复开启 MEV 不改动配置' '[[ $status -eq 0 ]] && grep -q "与现有配置相同，未改动" "$tmp/out" && grep -q "无变化" "$tmp/out"'
printf '\nhttps://send.example.invalid/key-two\n\n' | run --package "$tmp/a" --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner 0x000000000000000000000000000000000000C0C0 && status=0 || status=$?
check '只换 owner 与发送节点时沿用已存的节点地址与私钥' '[[ $status -eq 0 ]] && grep -q "发送走 send.example.invalid" "$tmp/out" && ! grep -q "key-two" "$tmp/out" && [[ "$(mev_field "$TP_CONF_DIR/config.json" owner)" == 0x000000000000000000000000000000000000c0c0 && "$(mev_field "$TP_CONF_DIR/secrets.json" rpcUrl)" == "$mev_rpc" && "$(mev_field "$TP_CONF_DIR/secrets.json" privateKey)" == "$mev_key" && "$(mev_field "$TP_CONF_DIR/secrets.json" sendRpcUrl)" == https://send.example.invalid/key-two ]]'
printf '\n-\n\n' | TP_RELEASE_BASE=https://127.0.0.1:9/none run --set-mev --mev-stdin --mev-executor "$mev_executor" --mev-owner "$mev_owner" && status=0 || status=$?
check '只改 MEV 时沿用已装版本、不联网；- 去掉发送节点' '[[ $status -eq 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]] && grep -q "程序包（未变化）" "$tmp/out" && [[ -z "$(mev_field "$TP_CONF_DIR/secrets.json" sendRpcUrl)" ]]'
TP_RELEASE_BASE=https://127.0.0.1:9/none run --unset-mev && status=0 || status=$?
check '--unset-mev 去掉地址、节点与私钥，配置回到开启前' '[[ $status -eq 0 ]] && grep -q "MEV 套利已关闭" "$tmp/out" && ! grep -q "配置有效：.*MEV" "$tmp/out" && ! grep -q "\"mev\"" "$TP_CONF_DIR/config.json" "$TP_CONF_DIR/secrets.json" && [[ "$("$TP_NODE_BIN" -e "const f = p => JSON.stringify(JSON.parse(require(\"fs\").readFileSync(p, \"utf8\"))); process.stdout.write(String(f(process.argv[1]) === f(process.argv[2]) && f(process.argv[3]) === f(process.argv[4])))" "$tmp/config.before" "$TP_CONF_DIR/config.json" "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json")" == true ]]'
run --package "$tmp/a" --unset-mev && status=0 || status=$?
check '重复关闭 MEV 不改动配置' '[[ $status -eq 0 ]] && grep -q "MEV 套利本来就没有开启，配置未改动" "$tmp/out"'
# Dual-plane remote MEV Worker (--set-mev-remote, zero privateKey on main host).
cp -p "$TP_CONF_DIR/config.json" "$tmp/config.before"; cp -p "$TP_CONF_DIR/secrets.json" "$tmp/secrets.before"
mev_token=mev_ctrl_token_abcdefghijklmnopqrstuvwxyz0123456789
run --package "$tmp/a" --set-mev-remote --mev-token-stdin </dev/null && status=0 || status=$?
check '--set-mev-remote 缺 --mev-worker-url 被拒' '[[ $status -ne 0 ]] && grep -q "须给出 --mev-worker-url" "$tmp/out"'
run --package "$tmp/a" --set-mev --set-mev-remote --mev-worker-url https://100.64.0.9:4735 --mev-executor "$mev_executor" --mev-owner "$mev_owner" </dev/null && status=0 || status=$?
check '--set-mev 与 --set-mev-remote 不能同用' '[[ $status -ne 0 ]] && grep -q "只能用一个" "$tmp/out"'
printf 'short-tok\n' | run --package "$tmp/a" --set-mev-remote --mev-worker-url https://100.64.0.9:4735 --mev-token-stdin && status=0 || status=$?
check '过短控制令牌被拒且不回显' '[[ $status -ne 0 ]] && ! grep -q "short-tok" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json"'
printf '%s\n' "$mev_token" | run --package "$tmp/c" --set-mev-remote --mev-worker-url https://100.64.0.9:4735 --mev-token-stdin && status=0 || status=$?
check '--set-mev-remote 配置检查失败时恢复双文件' '[[ $status -ne 0 ]] && grep -q "已恢复设置 MEV 套利前的配置文件" "$tmp/out" && cmp -s "$tmp/config.before" "$TP_CONF_DIR/config.json" && cmp -s "$tmp/secrets.before" "$TP_CONF_DIR/secrets.json"'
printf '%s\n' "$mev_token" | run --package "$tmp/a" --set-mev-remote --mev-worker-url https://100.64.0.9:4735 --mev-worker-id hetzner-reth-01 --mev-token-stdin && status=0 || status=$?
check '--set-mev-remote 写入远端节点配置与控制令牌（主平台零私钥）' '[[ $status -eq 0 ]] && grep -q "MEV 套利（以太坊主网远端节点（hetzner-reth-01））：控制地址 100.64.0.9:4735（主平台零私钥）" "$tmp/out" && ! grep -q "$mev_token" "$tmp/out" "$TP_CONF_DIR/config.json" && [[ "$(mev_field "$TP_CONF_DIR/config.json" mode)" == remote && "$(mev_field "$TP_CONF_DIR/secrets.json" controlToken)" == "$mev_token" && -z "$(mev_field "$TP_CONF_DIR/secrets.json" privateKey)" ]]'
printf '\n' | TP_RELEASE_BASE=https://127.0.0.1:9/none run --set-mev-remote --mev-worker-url https://100.64.0.9:4735 --mev-worker-id hetzner-reth-01 --mev-token-stdin && status=0 || status=$?
check '重复 --set-mev-remote 空行沿用令牌、不联网且无变化' '[[ $status -eq 0 ]] && grep -q "与现有配置相同，未改动" "$tmp/out" && grep -q "程序包（未变化）" "$tmp/out"'
TP_RELEASE_BASE=https://127.0.0.1:9/none run --unset-mev && status=0 || status=$?
check '--unset-mev 清除远端 MEV 配置并回到开启前' '[[ $status -eq 0 ]] && ! grep -q "\"mev\"" "$TP_CONF_DIR/config.json" "$TP_CONF_DIR/secrets.json"'
if [[ $part == all ]]; then
  mkdir -p "$tmp/mw" "$tmp/mw-rollback"
  run_mev_worker_checks "$tmp/mw"
  run_mev_rollback_checks "$tmp/mw-rollback"
else
  wait_install_batches
fi
fi

if part_is 9; then
# Run alone, this part makes the venue account file that part 4 saves for the rollback faults below.
if [[ ! -f "$tmp/keys.set" ]]; then
  printf '%s\n\n%s\n' "$dex_account" "$dex_address" | prepare --package "$tmp/a" --set-dex-keys --dex-keys-stdin
  cp "$TP_DEX_CONF_DIR/keys.env" "$tmp/keys.set"
  prepare --package "$tmp/a" --unset-dex-keys </dev/null
fi
# No current link (data and config left from an earlier install): installs and points current at the release.
rm "$TP_APP_DIR/current"
run --package "$tmp/b" && status=0 || status=$?
check '没有 current 链接时重新安装' '[[ $status -eq 0 && -L "$TP_APP_DIR/current" && "$(readlink "$TP_APP_DIR/current")" == "$TP_APP_DIR/releases/"* ]]'

# A data directory that already ran the service, with its config gone: no empty config is made up for it.
mkdir -p "$tmp/var2" && : >"$tmp/var2/executor-live.sqlite"
TP_CONF_DIR="$tmp/etc2" TP_DATA_DIR="$tmp/var2" run --package "$tmp/b" && status=0 || status=$?
check '已有运行记录时不生成空配置' '[[ $status -eq 0 && ! -e "$tmp/etc2/config.json" ]] && grep -q "已有运行记录但没有 config.json" "$tmp/out"'
kept=$(readlink "$TP_APP_DIR/current"); recorded=$(readlink "$TP_APP_DIR/.deployment")
printf '3456789\n\n\n' | TP_CONF_DIR="$tmp/etc2" TP_DATA_DIR="$tmp/var2" run --set-dex-keys --dex-keys-stdin && status=0 || status=$?
check '已装但主配置缺失时，单独预置账户并保留程序与部署记录' '[[ $status -eq 0 && ! -e "$tmp/etc2/config.json" && "$(readlink "$TP_APP_DIR/current")" == "$kept" && "$(readlink "$TP_APP_DIR/.deployment")" == "$recorded" ]] && grep -q "^TP_DEX_KEYS=" "$TP_DEX_CONF_DIR/keys.env"'
TP_CONF_DIR="$tmp/etc2" TP_DATA_DIR="$tmp/var2" run --unset-dex-keys && status=0 || status=$?
check '主配置缺失时显式撤销账户，保留已有数据' '[[ $status -eq 0 && ! -e "$TP_DEX_CONF_DIR/keys.env" && ! -e "$tmp/etc2/config.json" && -f "$tmp/var2/executor-live.sqlite" ]] && grep -q "DEX 价差场所账户已去掉" "$tmp/out"'
mkdir "$tmp/no-main-data"
for hidden in current .deployment; do
  mv -- "$TP_APP_DIR/$hidden" "$tmp/hidden-deployment-marker"
  for option in --set-dex-keys --unset-dex-keys; do
    if [[ $option == --set-dex-keys ]]; then
      printf '3456789\n\n\n' | TP_CONF_DIR="$tmp/etc2" TP_DATA_DIR="$tmp/no-main-data" run "$option" --dex-keys-stdin && status=0 || status=$?
    else TP_CONF_DIR="$tmp/etc2" TP_DATA_DIR="$tmp/no-main-data" run "$option" && status=0 || status=$?; fi
    check "$option 在只剩一份部署标记且配置、密钥、库全部缺失时保留缺失状态" '[[ $status -eq 0 && ! -L "$TP_APP_DIR/$hidden" && ! -e "$tmp/etc2/config.json" && ! -e "$tmp/etc2/secrets.json" ]] && { [[ $option == --set-dex-keys && -s "$TP_DEX_CONF_DIR/keys.env" ]] || [[ $option == --unset-dex-keys && ! -e "$TP_DEX_CONF_DIR/keys.env" ]]; }'
  done
  mv -- "$tmp/hidden-deployment-marker" "$TP_APP_DIR/$hidden"
done

# Keep the full installer in test mode. Only the existing DEX status branch uses this isolated service model.
fault_bin="$tmp/dex-rollback-bin"; mkdir "$fault_bin"
awk '
  /^stop_unrestored_dex\(\) \{$/ { stopping=1 }
  stopping && /^  \[\[ "\$TEST_MODE" != 1 \]\] \|\| return 0$/ { stopping=0; stopguard++; next }
  /^healthy_dex\(\) \{$/ { print; print "  return 1"; health++; next }
  /^if \(\(keep_unconfigured\)\); then$/ { missing=1 }
  missing && /^  if \[\[ "\$TEST_MODE" != 1 \]\]; then$/ { print "  if true; then"; status++; missing=0; next }
  { print }
  END { if (health != 1 || status != 1 || stopguard != 1) exit 1 }
' "$install_sh" >"$tmp/dex-rollback-installer.sh"
cat >"$fault_bin/systemctl" <<'SH'
#!/usr/bin/env bash
set -eu
d=$TP_CI_DEX_FAULT
case "$1" in
  show) case "$3" in ActiveState) cat "$d/state";; MainPID) cat "$d/pid";; *) exit 1;; esac ;;
  reset-failed) ;;
  restart) echo active >"$d/state"; echo 202 >"$d/pid"; cp -- "$TP_DEX_CONF_DIR/keys.env" "$d/loaded"; touch "$d/fail-restore" ;;
  stop) touch "$d/stop"; [[ ${d##*/} != stop-error ]] || exit 1; echo inactive >"$d/state"; echo 0 >"$d/pid" ;;
  *) exit 1 ;;
esac
SH
cat >"$fault_bin/mv" <<'SH'
#!/usr/bin/env bash
if [[ ${!#} == "$TP_DEX_CONF_DIR/keys.env" && -f "$TP_CI_DEX_FAULT/fail-restore" ]]; then exit 1; fi
exec /usr/bin/mv "$@"
SH
cat >"$fault_bin/sync" <<'SH'
#!/usr/bin/env bash
if [[ $# == 3 && $1 == "$TP_APP_DIR"/.config-recovery.*/.dex-keys ]]; then printf '%s\n' "${1%/*}" >"$TP_CI_DEX_FAULT/backup"; fi
if [[ ${TP_CI_DEX_FAULT##*/} == inactive && $# == 1 && $1 == "$TP_DEX_CONF_DIR" ]]; then touch "$TP_CI_DEX_FAULT/fail-restore"; exit 1; fi
if [[ ${TP_CI_DEX_FAULT##*/} == autorestart && $# == 1 && $1 == "$TP_DEX_CONF_DIR" ]]; then
  echo active >"$TP_CI_DEX_FAULT/state"; echo 303 >"$TP_CI_DEX_FAULT/pid"
  cp -- "$TP_DEX_CONF_DIR/keys.env" "$TP_CI_DEX_FAULT/loaded"; touch "$TP_CI_DEX_FAULT/fail-restore"; exit 1
fi
exec /usr/bin/sync "$@"
SH
chmod 700 "$fault_bin/"{systemctl,mv,sync}
for fault in active inactive autorestart stop-error; do
  fault_dir="$tmp/$fault"; mkdir "$fault_dir"; cp -p -- "$tmp/keys.set" "$TP_DEX_CONF_DIR/keys.env"
  if [[ $fault == inactive ]]; then echo inactive >"$fault_dir/state"; echo 0 >"$fault_dir/pid"
  else echo active >"$fault_dir/state"; echo 101 >"$fault_dir/pid"; fi
  printf '1234567\n\n\n' | PATH="$fault_bin:$PATH" TP_CI_DEX_FAULT="$fault_dir" TP_CONF_DIR="$tmp/etc2" TP_DATA_DIR="$tmp/no-main-data" \
    bash "$tmp/dex-rollback-installer.sh" --set-dex-keys --dex-keys-stdin >"$tmp/out" 2>&1 && status=0 || status=$?
  retained=$(cat "$fault_dir/backup")
  check "账户原件恢复失败（$fault）时报告目录并保留完整私有原件" '[[ $status -ne 0 && $(stat -c %a "$retained") == 700 ]] && grep -Fq "$retained" "$tmp/out" && cmp -s "$tmp/keys.set" "$retained/.dex-keys.original"'
  case "$fault" in
    active|autorestart) check "回滚失败终止已载入候选账户的进程（$fault）" 'cmp -s "$fault_dir/loaded" "$TP_DEX_CONF_DIR/keys.env" && ! cmp -s "$fault_dir/loaded" "$tmp/keys.set" && [[ -f "$fault_dir/stop" && $(cat "$fault_dir/pid") == 0 ]] && grep -q "已停止候选 DEX 服务" "$tmp/out"' ;;
    inactive) check '原来已停的 DEX 不被启动或干预' '[[ ! -e "$fault_dir/loaded" && ! -e "$fault_dir/stop" && $(cat "$fault_dir/state") == inactive ]]' ;;
    stop-error) check '停止失败如实报告候选仍未确认停止' '[[ -f "$fault_dir/stop" && $(cat "$fault_dir/state") == active ]] && grep -q "未能确认候选 DEX 服务已停止（ActiveState=active，MainPID=202）" "$tmp/out" && ! grep -q "已停止候选 DEX 服务" "$tmp/out"' ;;
  esac
  mv -- "$retained" "$fault_dir/retained"
done
rm -f -- "$TP_DEX_CONF_DIR/keys.env"
fresh="$tmp/fresh-dex"; mkdir "$fresh"
printf '3456789\n\n\n' | TP_APP_DIR="$fresh/opt" TP_CONF_DIR="$fresh/etc" TP_DEX_CONF_DIR="$fresh/dex" TP_DATA_DIR="$fresh/data" \
  TP_UNIT_FILE="$fresh/unit.service" TP_IMPORT_DIR="$fresh/import" TP_UPDATE_DIR="$fresh/update" run --package "$tmp/a" --set-dex-keys --dex-keys-stdin && status=0 || status=$?
check '全新程序目录可首次安装并同时设置 DEX 账户' '[[ $status -eq 0 && -L "$fresh/opt/current" && -f "$fresh/etc/config.json" && -f "$fresh/etc/secrets.json" && -s "$fresh/dex/keys.env" ]]'
fi

if part_is 6; then
# Login password: one line on stdin outside a terminal; only the digest lands, private, and older page sessions go.
printf 'test-password-123\n' | run --set-password && status=0 || status=$?
check '非终端没有 --password-stdin 时不读密码' '[[ $status -ne 0 && ! -e "$TP_CONF_DIR/login-password" ]] && grep -q "加 --password-stdin" "$tmp/out"'
printf 'short\n' | run --set-password --password-stdin && status=0 || status=$?
check '过短的登录密码被拒' '[[ $status -ne 0 && ! -e "$TP_CONF_DIR/login-password" ]] && grep -q "至少 8 个字符" "$tmp/out"'
: >"$TP_DATA_DIR/http-session"
printf '{}\n' >"$TP_DATA_DIR/read-token.json"
printf 'wrong-check-123\n' | run --package "$tmp/c" --set-password --password-stdin && status=0 || status=$?
check '配置检查失败时撤销新密码、不作废会话与令牌' '[[ $status -ne 0 && ! -e "$TP_CONF_DIR/login-password" && -e "$TP_DATA_DIR/http-session" && -e "$TP_DATA_DIR/read-token.json" ]] && grep -q "已恢复设置密码前的配置文件" "$tmp/out"'
current_before=$(readlink -f "$TP_APP_DIR/current")
# No --version or --package: the installed release is kept, nothing is fetched (TP_RELEASE_BASE points nowhere).
printf 'test-password-123\n' | TP_RELEASE_BASE=https://127.0.0.1:9/none run --set-password --password-stdin && status=0 || status=$?
check '只改密码时沿用已装版本、不联网' '[[ $status -eq 0 && "$(readlink -f "$TP_APP_DIR/current")" == "$current_before" ]] && grep -q "程序包（未变化）" "$tmp/out"'
check '设置登录密码只存摘要且为 600' '[[ $status -eq 0 && "$(stat -c %a "$TP_CONF_DIR/login-password")" == 600 ]] && grep -q "^scrypt:32768:8:1:" "$TP_CONF_DIR/login-password" && ! grep -q "test-password-123" "$TP_CONF_DIR/login-password" "$tmp/out"'
check '设置密码后旧会话与只读令牌作废、配置检查与提示认出密码' '[[ ! -e "$TP_DATA_DIR/http-session" && ! -e "$TP_DATA_DIR/read-token.json" ]] && grep -q "登录密码已设置" "$tmp/out" && grep -q "用登录密码登录" "$tmp/out" && grep -q "登录密码（已打开的页面须重新登录，只读接口令牌已全部吊销）" "$tmp/out"'

# Place an inert old-writer marker immediately before the real service-account ExecStartPre command.
revocation="$tmp/password-cycle"
mkdir -p "$revocation/bin"
awk 'BEGIN { found=0; gated=0 }
/^    if \(\(token_revocation_pending\)\); then as_service \/bin\/sh -ec "\$revocation_prestart"/ {
  print "    source \"$TP_CI_PASSWORD_CYCLE/before\" || return 1"
  print "    if [[ $TP_CI_PASSWORD_OUTCOME != missing-${to##*/} ]]; then"
  print
  print "    fi"
  found++; next
} /^    if \(\(token_revocation_pending\)\); then as_service "\$password_launcher"/ {
  print; print "    source \"$TP_CI_PASSWORD_CYCLE/after\" || return 1"; gated++; next
} { print } END { if (found != 1 || gated != 1) exit 1 }' "$install_sh" >"$revocation/install.sh"
cat >"$revocation/before" <<'SH'
[[ -f "$revocation_witness" && -f "$revocation_marker" ]] || return 1
if [[ ${to##*/} == candidate ]]; then
  [[ ! -e "$TP_DATA_DIR/read-token.json" ]] || return 1
  printf 'fixture marker\n' >"$TP_DATA_DIR/read-token.json"
  printf 'old-flush\nold-exit\n' >>"$TP_CI_PASSWORD_CYCLE/events"
else [[ ${to##*/} == fallback && -f "$TP_DATA_DIR/read-token.json" ]] || return 1; fi
SH
cat >"$revocation/after" <<'SH'
[[ ! -e "$TP_DATA_DIR/read-token.json" && ! -e "$revocation_witness" ]] || return 1
echo "${to##*/}-load-empty" >>"$TP_CI_PASSWORD_CYCLE/events"
if [[ ${to##*/} == candidate && $TP_CI_PASSWORD_OUTCOME =~ ^(fallback|unconfirmed|missing-fallback)$ ]]; then
  printf 'candidate fixture marker\n' >"$TP_DATA_DIR/read-token.json"
  echo candidate-failed >>"$TP_CI_PASSWORD_CYCLE/events"; return 1
fi
if [[ ${to##*/} == fallback && $TP_CI_PASSWORD_OUTCOME == unconfirmed ]]; then echo fallback-failed >>"$TP_CI_PASSWORD_CYCLE/events"; return 1; fi
echo "${to##*/}-ready" >>"$TP_CI_PASSWORD_CYCLE/events"
SH
cat >"$revocation/bin/rm" <<'SH'
#!/usr/bin/env bash
if [[ ${!#} == "$TP_DATA_DIR/read-token.json" ]]; then
  if [[ " $* " == *" $TP_DATA_DIR/http-session "* ]]; then echo first-remove >>"$TP_CI_PASSWORD_CYCLE/events"
  else
    echo final-remove >>"$TP_CI_PASSWORD_CYCLE/events"
    touch "$TP_CI_PASSWORD_CYCLE/finishing"
    [[ $TP_CI_PASSWORD_OUTCOME != final-error ]] || exit 1
  fi
fi
exec /usr/bin/rm "$@"
SH
chmod 700 "$revocation/bin/rm"
cat >"$revocation/bin/sync" <<'SH'
#!/usr/bin/env bash
if [[ $TP_CI_PASSWORD_OUTCOME == receipt-sync && $# == 1 && $1 == "$TP_APP_DIR" && ! -e $TP_APP_DIR/.revoking-read-tokens && -e $TP_APP_DIR/.read-tokens-revoked ]]; then
  if [[ -f $TP_CI_PASSWORD_CYCLE/finishing ]]; then exit 1; fi
fi
exec /usr/bin/sync "$@"
SH
chmod 700 "$revocation/bin/sync"
run_revocation_batch() {
  local work_rev=$1; shift
  local outcome sequence status
  for outcome in "$@"; do
    rm -f "$work_rev/finishing"
    : >"$work_rev/events"
    printf 'fixture marker\n' >"$TP_DATA_DIR/read-token.json"
    printf 'fixture-login-123\n' | PATH="$work_rev/bin:$PATH" TP_CI_PASSWORD_CYCLE="$work_rev" TP_CI_PASSWORD_OUTCOME="$outcome" \
      bash "$work_rev/install.sh" --package "$tmp/a" --set-password --password-stdin >"$tmp/out" 2>&1 && status=0 || status=$?
    sequence=$(paste -sd' ' "$work_rev/events")
    case "$outcome" in
      ok) check '新进程读到空状态才确认重启并最后清理' '[[ $status == 0 && ! -e "$TP_DATA_DIR/read-token.json" && $sequence == "first-remove old-flush old-exit candidate-load-empty candidate-ready final-remove" ]]' ;;
      fallback) check '回退旧版同样先清理、读空状态再就绪' '[[ $status != 0 && ! -e "$TP_DATA_DIR/read-token.json" && $sequence == "first-remove old-flush old-exit candidate-load-empty candidate-failed fallback-load-empty fallback-ready final-remove" ]] && grep -q "并确认运行正常" "$tmp/out"' ;;
      unconfirmed) check '回退未确认时如实报告吊销状态' '[[ $status != 0 && $sequence == "first-remove old-flush old-exit candidate-load-empty candidate-failed fallback-load-empty fallback-failed" ]] && grep -q "令牌吊销尚未确认" "$tmp/out"' ;;
      final-error) check '最后清理失败时保留重试标记' '[[ $status != 0 && $sequence == "first-remove old-flush old-exit candidate-load-empty candidate-ready final-remove" ]] && grep -q "令牌吊销尚未确认" "$tmp/out"' ;;
      missing-candidate) check '候选缺证时不能进入服务，上一版清理后可启动' '[[ $status != 0 && $sequence == "first-remove old-flush old-exit fallback-load-empty fallback-ready final-remove" ]] && grep -q "未确认执行服务启动前已清理" "$tmp/out"' ;;
      missing-fallback) check '回退缺证时旧程序也不能进入服务' '[[ $status != 0 && $sequence == "first-remove old-flush old-exit candidate-load-empty candidate-failed" ]] && grep -q "未确认执行服务启动前已清理" "$tmp/out"' ;;
      receipt-sync) check '完成凭据的目录同步失败时保留重试状态' '[[ $status != 0 && -f "$TP_APP_DIR/.revoking-read-tokens" ]] && grep -q "未能保存只读令牌吊销完成状态" "$tmp/out"' ;;
    esac
    case "$outcome" in unconfirmed|final-error|missing-fallback|receipt-sync)
      check '失败记录持久保留' '[[ -f "$TP_APP_DIR/.revoking-read-tokens" ]]'
      prepare --package "$tmp/a"
      ;;
    esac
    check '完成或重跑后清除持久标记' '[[ ! -e "$TP_APP_DIR/.revoking-read-tokens" && ! -e "$TP_DATA_DIR/read-token.json" && ! -e "$TP_DATA_DIR/.read-token-start-pending" ]]'
  done
}
check_listen_hosts() {
  local status
  "$TP_NODE_BIN" -e 'const fs = require("fs"), p = process.argv[1], c = JSON.parse(fs.readFileSync(p, "utf8")); c.host = "100.64.0.5"; fs.writeFileSync(p, JSON.stringify(c, null, 2));' "$TP_CONF_DIR/config.json"
  run --package "$tmp/b" && status=0 || status=$?
  check '配置 host 后直接给出页面地址' '[[ $status -eq 0 ]] && grep -q "监听 127.0.0.1 与 100.64.0.5，登录密码已设置" "$tmp/out" && grep -q "注意：100.64.0.5 现在不在本机网卡上" "$tmp/out" && grep -q "页面：http://100.64.0.5:4720/ ，用登录密码登录" "$tmp/out"'
  "$TP_NODE_BIN" -e 'const fs = require("fs"), p = process.argv[1], c = JSON.parse(fs.readFileSync(p, "utf8")); c.host = "0.0.0.0"; fs.writeFileSync(p, JSON.stringify(c, null, 2));' "$TP_CONF_DIR/config.json"
  run --package "$tmp/b" && status=0 || status=$?
  check '通配监听地址被配置检查拒绝' '[[ $status -ne 0 ]] && grep -q "不能是 0.0.0.0" "$tmp/out"'
}
if [[ $part == all ]]; then
  run_revocation_batch "$revocation" ok fallback unconfirmed final-error missing-candidate missing-fallback receipt-sync
  check_listen_hosts
else
  # Balance the 7 independent outcomes by installer invocations (including recovery) across isolated sandboxes.
  rev_sandbox() {
    local sb=$1; shift
    local orig_app=$TP_APP_DIR orig_conf=$TP_CONF_DIR orig_data=$TP_DATA_DIR orig_import=$TP_IMPORT_DIR orig_update=$TP_UPDATE_DIR orig_dex=$TP_DEX_CONF_DIR orig_tmp=$tmp
    cp -a "$orig_app" "$sb/opt"
    cp -a "$orig_conf" "$sb/etc"
    cp -a "$orig_data" "$sb/var"
    cp -a "$orig_import" "$sb/import"
    cp -a "$orig_update" "$sb/update"
    if [[ -d "$orig_dex" ]]; then cp -a "$orig_dex" "$sb/etc-dex"; fi
    cp -a "$TP_UNIT_FILE" "$sb/unit.service"
    cp -a "$revocation" "$sb/rev"
    local link link_target dep_file
    for link in "$sb/opt"/* "$sb/opt"/.deployment; do
      if [[ -L "$link" ]]; then
        link_target=$(readlink "$link")
        if [[ "$link_target" == "$orig_app"* ]]; then
          ln -sfn "$sb/opt${link_target#"$orig_app"}" "$link"
        fi
      fi
    done
    rewrite_sandbox_paths() {
      sed -i \
        -e "s|$orig_app|$sb/opt|g" \
        -e "s|$orig_conf|$sb/etc|g" \
        -e "s|$orig_data|$sb/var|g" \
        -e "s|$orig_import|$sb/import|g" \
        -e "s|$orig_update|$sb/update|g" \
        -e "s|$orig_dex|$sb/etc-dex|g" "$1"
    }
    rewrite_sandbox_paths "$sb/etc/config.json"
    rewrite_sandbox_paths "$sb/unit.service"
    if [[ -d "$sb/opt/.deployment" ]]; then
      for dep_file in "$sb/opt/.deployment"/*; do
        if [[ -f "$dep_file" ]]; then rewrite_sandbox_paths "$dep_file"; fi
      done
    fi
    ln -s "$orig_tmp/a" "$sb/a"
    local TP_APP_DIR="$sb/opt" TP_CONF_DIR="$sb/etc" TP_DATA_DIR="$sb/var" TP_UNIT_FILE="$sb/unit.service" TP_IMPORT_DIR="$sb/import" TP_UPDATE_DIR="$sb/update" TP_DEX_CONF_DIR="$sb/etc-dex"
    local tmp="$sb"
    local -x TMPDIR="$sb" NODE_COMPILE_CACHE="$sb/node-compile-cache"
    if [[ $1 == listen ]]; then
      ln -s "$orig_tmp/b" "$sb/b"
      check_listen_hosts
    else
      run_revocation_batch "$sb/rev" "$@"
    fi
  }
  start_install_batch "$tmp/rev-a" rev_sandbox ok unconfirmed
  start_install_batch "$tmp/rev-b" rev_sandbox final-error missing-candidate
  start_install_batch "$tmp/rev-c" rev_sandbox missing-fallback fallback
  start_install_batch "$tmp/rev-d" rev_sandbox receipt-sync
  start_install_batch "$tmp/listen" rev_sandbox listen
  wait_install_batches
fi
fi

if ((failures)); then printf '%d 项失败；最后一次输出：\n' "$failures"; cat "$tmp/out"; exit 1; fi
if [[ $part == all ]]; then printf '安装测试全部通过\n'; else printf '安装测试第 %s 部分通过\n' "$part"; fi
