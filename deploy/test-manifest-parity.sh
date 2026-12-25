#!/usr/bin/env bash
# Cross-entrypoint release-manifest verification parity suite (#242).
# Drives all 5 real entrypoints (bootstrap.sh, install.sh, install-watch.sh, install-mev-worker.sh,
# and src/service/update-helper.ts) against one shared offline-signed corpus generated via
# deploy/ci-sign-fixture.sh, asserting identical accept/reject decisions and zero payload
# download/extract/exec/switch on every rejection. Target runtime: < 5s on Linux CI.
set -euo pipefail

[[ $(uname -s) == Linux ]] || { echo 'deploy/test-manifest-parity.sh 需要 Linux 环境。' >&2; exit 1; }
[[ $EUID -ne 0 ]] || { echo 'deploy/test-manifest-parity.sh 须以非 root 普通用户运行。' >&2; exit 1; }

root=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
tmp=$(realpath -- "$(mktemp -d)")
trap 'rm -rf -- "$tmp"' EXIT

# shellcheck source=deploy/ci-sign-fixture.sh
source "$root/deploy/ci-sign-fixture.sh"
ci_init_signer "$tmp"

mkdir -p "$tmp/entry" "$tmp/assets" "$tmp/stub-bin" "$tmp/results"

# Isolated copies of the 4 shell entrypoints with ONLY the offline test key pinned.
cp -- "$root/deploy/bootstrap.sh" "$root/deploy/install.sh" "$root/deploy/install-watch.sh" "$root/deploy/install-mev-worker.sh" "$tmp/entry/"
ci_pin_fixture_key "$tmp/entry/bootstrap.sh" "$tmp/entry/install.sh" "$tmp/entry/install-watch.sh" "$tmp/entry/install-mev-worker.sh"

# Harmless offline payload fixtures shared across all 5 entrypoints.
cat >"$tmp/assets/install.sh" <<'SH'
#!/usr/bin/env bash
# TP_PAGE_UPGRADE_GUARD=1
if [[ -n ${TP_PARITY_EXEC:-} ]]; then printf 'EXEC:install.sh %s\n' "$*" >>"$TP_PARITY_EXEC"; fi
exit 0
SH
cat >"$tmp/assets/install-watch.sh" <<'SH'
#!/usr/bin/env bash
if [[ -n ${TP_PARITY_EXEC:-} ]]; then printf 'EXEC:install-watch.sh %s\n' "$*" >>"$TP_PARITY_EXEC"; fi
exit 0
SH
cat >"$tmp/assets/install-mev-worker.sh" <<'SH'
#!/usr/bin/env bash
if [[ -n ${TP_PARITY_EXEC:-} ]]; then printf 'EXEC:install-mev-worker.sh %s\n' "$*" >>"$TP_PARITY_EXEC"; fi
exit 0
SH
printf '# offline parity main_watch fixture\n' >"$tmp/assets/main_watch.py"
printf 'offline-parity-tarball-fixture\n' >"$tmp/assets/trading-platform.tar.gz"
printf '#!/usr/bin/env bash\nexit 0\n' >"$tmp/assets/bootstrap.sh"

# Offline stubs for curl, sudo and tar. All verification runs through the real openssl/sha256sum/bash/node.
cat >"$tmp/stub-bin/curl" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
url='' out=''
while (($#)); do
  case $1 in
    -o) out=$2; shift 2 ;;
    --proto|--proto-redir|--max-time|--retry|--retry-max-time|--retry-delay|--connect-timeout|--max-filesize) shift 2 ;;
    https://*|http://*) url=$1; shift ;;
    *) shift ;;
  esac
done
[[ -n $url && -n $out ]] || { echo 'stub curl: missing url or -o' >&2; exit 2; }
rel=${url#*/releases/}
name=${url##*/}
if [[ -n ${TP_PARITY_FETCH_LOG:-} ]]; then printf '%s\n' "$rel" >>"$TP_PARITY_FETCH_LOG"; fi
if [[ $name == SHA256SUMS || $name == SHA256SUMS.sig ]]; then
  if [[ -f "$TP_PARITY_CASE/$name" ]]; then
    cp -- "$TP_PARITY_CASE/$name" "$out"
    exit 0
  fi
  echo "curl: (22) The requested URL returned error: 404 ($rel)" >&2
  exit 22
fi
if [[ -n ${TP_PARITY_ALLOW_TAG:-} && $rel != "download/$TP_PARITY_ALLOW_TAG/$name" ]]; then
  echo "curl: (22) The requested URL returned error: 404 ($rel)" >&2
  exit 22
fi
if [[ -f "$TP_PARITY_ASSETS/$name" ]]; then
  cp -- "$TP_PARITY_ASSETS/$name" "$out"
  exit 0
fi
echo "curl: (22) The requested URL returned error: 404 ($rel)" >&2
exit 22
SH
cat >"$tmp/stub-bin/sudo" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${TP_PARITY_EXEC:-} ]]; then printf 'SUDO:%s\n' "$*" >>"$TP_PARITY_EXEC"; fi
exec "$@"
SH
cat >"$tmp/stub-bin/tar" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
if [[ -n ${TP_PARITY_EXEC:-} ]]; then printf 'TAR:%s\n' "$*" >>"$TP_PARITY_EXEC"; fi
exit 42
SH
chmod 755 "$tmp/stub-bin/curl" "$tmp/stub-bin/sudo" "$tmp/stub-bin/tar"

node_bin=$(command -v node)
"$node_bin" "$root/test/manifest-parity-corpus.ts" --emit "$tmp/corpus" --key "$ci_signing_key" --assets "$tmp/assets"

prev_sha=$(printf '0%.0s' {1..64})
stub_path="$tmp/stub-bin:$PATH"

run_bootstrap_case() {
  local id=$1 mode=$2 req_ver=$3 expected=$4 reason_re=$5 target=${6:-install.sh}
  if [[ $expected == 'n/a' ]]; then
    printf '%s\tn/a\n' "$id"
    return 0
  fi
  local sb="$tmp/sb-boot-$id-$target"
  mkdir -p "$sb/site"
  printf '# sentinel local installer\n' >"$sb/site/$target"
  cp -- "$sb/site/$target" "$sb/sentinel"
  local fetch_log="$sb/fetch.log" exec_log="$sb/exec.log" out_log="$sb/out.log"
  : >"$fetch_log"
  local -a extra_args=()
  case $mode in
    legacy-explicit) extra_args=(--version "$req_ver") ;;
    legacy-latest) extra_args=(--latest-version "$req_ver") ;;
    legacy-other-version) extra_args=(--version "$req_ver") ;;
  esac
  local rc=0
  (
    cd "$sb/site" || exit 1
    PATH="$stub_path" \
      TP_PARITY_CASE="$tmp/corpus/$id" \
      TP_PARITY_ASSETS="$tmp/assets" \
      TP_PARITY_ALLOW_TAG="$req_ver" \
      TP_PARITY_FETCH_LOG="$fetch_log" \
      TP_PARITY_EXEC="$exec_log" \
      bash "$tmp/entry/bootstrap.sh" "$target" "${extra_args[@]}"
  ) >"$out_log" 2>&1 || rc=$?
  local actual=reject
  if ((rc == 0)) && [[ -s $exec_log ]] && grep -Fq "EXEC:$target" "$exec_log"; then
    actual=accept
  fi
  printf '%s\t%s\n' "$id" "$actual"
  if [[ $actual != "$expected" ]]; then
    printf 'FAIL bootstrap(%s) %s: expected=%s actual=%s rc=%d\n' "$target" "$id" "$expected" "$actual" "$rc" >&2
    cat "$out_log" >&2
    return 1
  fi
  if [[ $expected == accept ]]; then
    cmp -s -- "$tmp/assets/$target" "$sb/site/$target" || {
      printf 'FAIL bootstrap(%s) %s: verified local copy not updated\n' "$target" "$id" >&2
      return 1
    }
  else
    [[ ! -e $exec_log ]] || { printf 'FAIL bootstrap(%s) %s: sudo/script executed on reject\n' "$target" "$id" >&2; return 1; }
    cmp -s -- "$sb/sentinel" "$sb/site/$target" || { printf 'FAIL bootstrap(%s) %s: local installer modified on reject\n' "$target" "$id" >&2; return 1; }
    if [[ $id != wrong_version_mismatch ]] && grep -Fq "/$target" "$fetch_log"; then
      printf 'FAIL bootstrap(%s) %s: payload downloaded despite manifest rejection\n' "$target" "$id" >&2
      return 1
    fi
    if [[ -n $reason_re ]] && ! grep -Eq -- "$reason_re" "$out_log"; then
      printf 'FAIL bootstrap(%s) %s: unexpected reject message (want /%s/)\n' "$target" "$id" "$reason_re" >&2
      cat "$out_log" >&2
      return 1
    fi
  fi
}

run_install_case() {
  local id=$1 mode=$2 req_ver=$3 expected=$4 reason_re=$5
  if [[ $expected == 'n/a' ]]; then
    printf '%s\tn/a\n' "$id"
    return 0
  fi
  local sb="$tmp/sb-inst-$id"
  mkdir -p "$sb/opt/releases/prev" "$sb/opt/.deployment" "$sb/etc" "$sb/var" "$sb/import" "$sb/update" "$sb/etc-dex" "$sb/units"
  chmod 755 "$sb" "$sb/opt" "$sb/opt/releases" "$sb/opt/releases/prev" "$sb/opt/.deployment" "$sb/etc" "$sb/var" "$sb/import" "$sb/update" "$sb/etc-dex" "$sb/units"
  local pre_ver=v9999.0.0
  if [[ $mode == legacy-page-upgrade ]]; then pre_ver=v0.295.0; fi
  printf '%s abcdef123456\n' "$pre_ver" >"$sb/opt/releases/prev/VERSION"
  printf '%s\n' "$prev_sha" >"$sb/opt/releases/prev/.package-sha256"
  ln -s "$sb/opt/releases/prev" "$sb/opt/current"
  printf '%s\n' "$sb/opt/releases/prev" >"$sb/opt/.deployment/current"
  printf '{}\n' >"$sb/etc/config.json"
  local -a args=()
  case $mode in
    default|legacy-explicit|legacy-other-version) args=(--version "$req_ver") ;;
    legacy-latest) args=(--latest-version "$req_ver") ;;
    legacy-package)
      mkdir -p "$sb/pkg"
      cp -- "$tmp/corpus/$id/SHA256SUMS" "$tmp/assets/trading-platform.tar.gz" "$sb/pkg/"
      if [[ -f "$tmp/corpus/$id/SHA256SUMS.sig" ]]; then cp -- "$tmp/corpus/$id/SHA256SUMS.sig" "$sb/pkg/"; fi
      args=(--package "$sb/pkg")
      ;;
    legacy-page-upgrade)
      cat >"$sb/units/trading-platform-update.service" <<UNIT
[Service]
ExecStart=$node_bin $sb/opt/current/src/service/update-helper.ts --dir $sb/update --app-dir $sb/opt --data-dir $sb/var --conf-dir $sb/etc --import-dir $sb/import --dex-conf-dir $sb/etc-dex
UNIT
      cat >"$sb/units/trading-platform.service" <<UNIT
[Service]
ExecStart=$node_bin $sb/opt/current/src/service/main.ts --config $sb/etc/config.json --data-dir $sb/var --import-dir $sb/import
UNIT
      cat >"$sb/units/trading-platform-control.service" <<UNIT
[Service]
ExecStart=$node_bin $sb/opt/current/src/control/main.ts --import-dir $sb/update
UNIT
      chmod 644 "$sb/units/"*.service
      args=(--version "$req_ver" --upgrade-from "$pre_ver")
      ;;
  esac
  local fetch_log="$sb/fetch.log" exec_log="$sb/exec.log" out_log="$sb/out.log"
  : >"$fetch_log"
  local rc=0
  PATH="$stub_path" \
    TP_TEST_MODE=1 \
    TP_NODE_BIN="$node_bin" \
    TP_APP_DIR="$sb/opt" \
    TP_CONF_DIR="$sb/etc" \
    TP_DATA_DIR="$sb/var" \
    TP_UNIT_FILE="$sb/units/trading-platform.service" \
    TP_IMPORT_DIR="$sb/import" \
    TP_UPDATE_DIR="$sb/update" \
    TP_DEX_CONF_DIR="$sb/etc-dex" \
    TP_PARITY_CASE="$tmp/corpus/$id" \
    TP_PARITY_ASSETS="$tmp/assets" \
    TP_PARITY_ALLOW_TAG="$req_ver" \
    TP_PARITY_FETCH_LOG="$fetch_log" \
    TP_PARITY_EXEC="$exec_log" \
    bash "$tmp/entry/install.sh" "${args[@]}" >"$out_log" 2>&1 || rc=$?
  local actual=reject
  if [[ $id == legacy_v02961_exact_explicit ]]; then
    if ((rc != 0)) && grep -Fq 'download/v0.296.1/trading-platform.tar.gz' "$fetch_log" &&
       grep -Fq '程序包 SHA-256 与校验清单不一致' "$out_log" && [[ ! -e $exec_log ]]; then
      actual=accept
    fi
  elif ((rc == 42)) && [[ -s $exec_log ]] && grep -Fq 'TAR:' "$exec_log"; then
    actual=accept
  fi
  printf '%s\t%s\n' "$id" "$actual"
  if [[ $actual != "$expected" ]]; then
    printf 'FAIL install %s: expected=%s actual=%s rc=%d\n' "$id" "$expected" "$actual" "$rc" >&2
    cat "$out_log" >&2
    return 1
  fi
  [[ $(readlink -f -- "$sb/opt/current") == "$sb/opt/releases/prev" ]] || {
    printf 'FAIL install %s: current symlink mutated\n' "$id" >&2
    return 1
  }
  if [[ $expected == reject ]]; then
    [[ ! -e $exec_log ]] || { printf 'FAIL install %s: tar executed on reject\n' "$id" >&2; return 1; }
    if grep -Fq 'trading-platform.tar.gz' "$fetch_log"; then
      printf 'FAIL install %s: tarball fetched despite manifest rejection\n' "$id" >&2
      return 1
    fi
    if [[ -n $reason_re ]] && ! grep -Eq -- "$reason_re" "$out_log"; then
      printf 'FAIL install %s: unexpected reject message (want /%s/)\n' "$id" "$reason_re" >&2
      cat "$out_log" >&2
      return 1
    fi
  fi
}

run_watch_case() {
  local id=$1 mode=$2 req_ver=$3 expected=$4 reason_re=$5
  if [[ $expected == 'n/a' ]]; then
    printf '%s\tn/a\n' "$id"
    return 0
  fi
  local sb="$tmp/sb-watch-$id"
  mkdir -p "$sb/root" "$sb/etc" "$sb/systemd" "$sb/bin"
  printf 'v9999.0.0\n' >"$sb/root/.verified-version"
  local -a args=()
  case $mode in
    default|legacy-explicit|legacy-other-version) args=(--version "$req_ver") ;;
    legacy-latest) args=(--latest-version "$req_ver") ;;
  esac
  local fetch_log="$sb/fetch.log" exec_log="$sb/exec.log" out_log="$sb/out.log"
  : >"$fetch_log"
  local rc=0
  PATH="$stub_path" \
    TP_TEST_MODE=1 \
    MAIN_WATCH_ROOT="$sb/root" \
    MAIN_WATCH_ETC="$sb/etc" \
    MAIN_WATCH_SYSTEMD_DIR="$sb/systemd" \
    MAIN_WATCH_BIN="$sb/bin/main-watch" \
    TP_PARITY_CASE="$tmp/corpus/$id" \
    TP_PARITY_ASSETS="$tmp/assets" \
    TP_PARITY_ALLOW_TAG="$req_ver" \
    TP_PARITY_FETCH_LOG="$fetch_log" \
    TP_PARITY_EXEC="$exec_log" \
    bash "$tmp/entry/install-watch.sh" "${args[@]}" >"$out_log" 2>&1 || rc=$?
  local actual=reject
  if [[ $id == legacy_v02961_exact_explicit ]]; then
    if ((rc != 0)) && grep -Fq 'download/v0.296.1/main_watch.py' "$fetch_log" &&
       grep -Fq '巡检文件的 SHA-256 与校验清单不一致' "$out_log" && [[ ! -e $exec_log ]]; then
      actual=accept
    fi
  elif ((rc == 0)) && [[ -s $exec_log ]] && grep -Fq 'EXEC:install-watch.sh' "$exec_log"; then
    actual=accept
  fi
  printf '%s\t%s\n' "$id" "$actual"
  if [[ $actual != "$expected" ]]; then
    printf 'FAIL watch %s: expected=%s actual=%s rc=%d\n' "$id" "$expected" "$actual" "$rc" >&2
    cat "$out_log" >&2
    return 1
  fi
  if [[ $expected == reject ]]; then
    [[ ! -e $exec_log ]] || { printf 'FAIL watch %s: downloaded installer executed on reject\n' "$id" >&2; return 1; }
    [[ $(cat "$sb/root/.verified-version") == 'v9999.0.0' ]] || { printf 'FAIL watch %s: .verified-version mutated on reject\n' "$id" >&2; return 1; }
    if grep -Eq 'main_watch\.py|install-watch\.sh' "$fetch_log"; then
      printf 'FAIL watch %s: payload fetched despite manifest rejection\n' "$id" >&2
      return 1
    fi
    if [[ -n $reason_re ]] && ! grep -Eq -- "$reason_re" "$out_log"; then
      printf 'FAIL watch %s: unexpected reject message (want /%s/)\n' "$id" "$reason_re" >&2
      cat "$out_log" >&2
      return 1
    fi
  fi
}

run_mev_worker_case() {
  local id=$1 mode=$2 req_ver=$3 expected=$4 reason_re=$5
  if [[ $expected == 'n/a' ]]; then
    printf '%s\tn/a\n' "$id"
    return 0
  fi
  local sb="$tmp/sb-mev-$id"
  mkdir -p "$sb/opt/releases/prev" "$sb/etc" "$sb/var" "$sb/units"
  printf 'v9999.0.0 abcdef123456\n' >"$sb/opt/releases/prev/VERSION"
  printf '%s\n' "$prev_sha" >"$sb/opt/releases/prev/.package-sha256"
  ln -s "$sb/opt/releases/prev" "$sb/opt/current"
  printf '{}\n' >"$sb/etc/secrets.json"
  chmod 600 "$sb/etc/secrets.json"
  local -a args=()
  case $mode in
    default|legacy-explicit|legacy-other-version) args=(--version "$req_ver") ;;
    legacy-latest) args=(--latest-version "$req_ver") ;;
    legacy-package)
      mkdir -p "$sb/pkg"
      cp -- "$tmp/corpus/$id/SHA256SUMS" "$tmp/assets/trading-platform.tar.gz" "$sb/pkg/"
      if [[ -f "$tmp/corpus/$id/SHA256SUMS.sig" ]]; then cp -- "$tmp/corpus/$id/SHA256SUMS.sig" "$sb/pkg/"; fi
      args=(--package "$sb/pkg")
      ;;
  esac
  local fetch_log="$sb/fetch.log" exec_log="$sb/exec.log" out_log="$sb/out.log"
  : >"$fetch_log"
  local rc=0
  PATH="$stub_path" \
    TP_TEST_MODE=1 \
    TP_NODE_BIN="$node_bin" \
    MEV_WORKER_APP_DIR="$sb/opt" \
    MEV_WORKER_CONF_DIR="$sb/etc" \
    MEV_WORKER_DATA_DIR="$sb/var" \
    MEV_WORKER_UNIT_FILE="$sb/units/worker.service" \
    TP_PARITY_CASE="$tmp/corpus/$id" \
    TP_PARITY_ASSETS="$tmp/assets" \
    TP_PARITY_ALLOW_TAG="$req_ver" \
    TP_PARITY_FETCH_LOG="$fetch_log" \
    TP_PARITY_EXEC="$exec_log" \
    bash "$tmp/entry/install-mev-worker.sh" "${args[@]}" >"$out_log" 2>&1 || rc=$?
  local actual=reject
  if [[ $id == legacy_v02961_exact_explicit ]]; then
    if ((rc != 0)) && grep -Fq 'download/v0.296.1/trading-platform.tar.gz' "$fetch_log" &&
       grep -Fq '程序包 SHA-256 校验失败' "$out_log" && [[ ! -e $exec_log ]]; then
      actual=accept
    fi
  elif ((rc == 42)) && [[ -s $exec_log ]] && grep -Fq 'TAR:' "$exec_log"; then
    actual=accept
  fi
  printf '%s\t%s\n' "$id" "$actual"
  if [[ $actual != "$expected" ]]; then
    printf 'FAIL mev-worker %s: expected=%s actual=%s rc=%d\n' "$id" "$expected" "$actual" "$rc" >&2
    cat "$out_log" >&2
    return 1
  fi
  [[ $(readlink -f -- "$sb/opt/current") == "$sb/opt/releases/prev" ]] || {
    printf 'FAIL mev-worker %s: current symlink mutated\n' "$id" >&2
    return 1
  }
  if [[ $expected == reject ]]; then
    [[ ! -e $exec_log ]] || { printf 'FAIL mev-worker %s: tar executed on reject\n' "$id" >&2; return 1; }
    if grep -Fq 'trading-platform.tar.gz' "$fetch_log"; then
      printf 'FAIL mev-worker %s: tarball fetched despite manifest rejection\n' "$id" >&2
      return 1
    fi
    if [[ -n $reason_re ]] && ! grep -Eq -- "$reason_re" "$out_log"; then
      printf 'FAIL mev-worker %s: unexpected reject message (want /%s/)\n' "$id" "$reason_re" >&2
      cat "$out_log" >&2
      return 1
    fi
  fi
}

run_shell_column() {
  local col=$1
  local col_failures=0
  while IFS=$'\t' read -r id _origin mode req_ver exp_boot exp_inst exp_watch exp_mev _exp_helper reason_re; do
    if [[ $reason_re == '-' ]]; then reason_re=''; fi
    case $col in
      bootstrap) run_bootstrap_case "$id" "$mode" "$req_ver" "$exp_boot" "$reason_re" || col_failures=$((col_failures + 1)) ;;
      install) run_install_case "$id" "$mode" "$req_ver" "$exp_inst" "$reason_re" || col_failures=$((col_failures + 1)) ;;
      watch) run_watch_case "$id" "$mode" "$req_ver" "$exp_watch" "$reason_re" || col_failures=$((col_failures + 1)) ;;
      mev-worker) run_mev_worker_case "$id" "$mode" "$req_ver" "$exp_mev" "$reason_re" || col_failures=$((col_failures + 1)) ;;
    esac
  done <"$tmp/corpus/cases.tsv"
  ((col_failures == 0))
}

# Run all 5 real entrypoints in parallel against the exact same materialized corpus.
pids=()
names=(bootstrap install watch mev-worker update-helper)
for col in bootstrap install watch mev-worker; do
  run_shell_column "$col" >"$tmp/results/$col.tsv" 2>"$tmp/results/$col.err" &
  pids+=("$!")
done
"$node_bin" "$root/test/manifest-parity-corpus.ts" --verify-helper "$tmp/corpus" --pub "$ci_public_key" --assets "$tmp/assets" \
  >"$tmp/results/update-helper.json" 2>"$tmp/results/update-helper.err" &
pids+=("$!")

# Extra bootstrap coverage for install-watch.sh and install-mev-worker.sh plus install-watch test-mode guards.
run_extra_checks() {
  local extra_failures=0
  for extra_target in install-watch.sh install-mev-worker.sh; do
    run_bootstrap_case valid_standard default v9999.0.1 accept '' "$extra_target" >/dev/null || extra_failures=$((extra_failures + 1))
    run_bootstrap_case valid_binary_prefix default v9999.0.1 accept '' "$extra_target" >/dev/null || extra_failures=$((extra_failures + 1))
    run_bootstrap_case nul_in_manifest default v9999.0.1 reject '非法字符' "$extra_target" >/dev/null || extra_failures=$((extra_failures + 1))
    run_bootstrap_case duplicate_other_entry default v9999.0.1 reject '重复' "$extra_target" >/dev/null || extra_failures=$((extra_failures + 1))
    run_bootstrap_case missing_all_targets default v9999.0.1 reject '缺少' "$extra_target" >/dev/null || extra_failures=$((extra_failures + 1))
  done
  # install-watch.sh must refuse non-root without TP_TEST_MODE=1 and refuse TP_TEST_MODE=1 without explicit sandbox dirs.
  local out='' rc=0
  out=$(bash "$tmp/entry/install-watch.sh" --version v9999.0.1 2>&1) || rc=$?
  if ((rc == 0)) || ! grep -Fq 'root' <<<"$out"; then
    printf 'FAIL watch-guard non-root without TP_TEST_MODE=1 was not rejected\n' >&2
    extra_failures=$((extra_failures + 1))
  fi
  rc=0
  out=$(TP_TEST_MODE=1 bash "$tmp/entry/install-watch.sh" --version v9999.0.1 2>&1) || rc=$?
  if ((rc == 0)) || ! grep -Fq 'MAIN_WATCH_ROOT' <<<"$out"; then
    printf 'FAIL watch-guard TP_TEST_MODE=1 without sandbox paths was not rejected\n' >&2
    extra_failures=$((extra_failures + 1))
  fi
  ((extra_failures == 0))
}
run_extra_checks 2>"$tmp/results/extra.err" &
pids+=("$!")
names+=(extra)

failures=0
for i in "${!pids[@]}"; do
  rc=0
  wait "${pids[i]}" || rc=$?
  if [[ -s "$tmp/results/${names[i]}.err" ]]; then
    cat "$tmp/results/${names[i]}.err" >&2
  fi
  if ((rc != 0)); then
    failures=$((failures + 1))
  fi
done

# Print the full 5-entrypoint x corpus accept/reject matrix.
"$node_bin" - "$tmp/corpus/cases.json" "$tmp/results" <<'NODE'
const fs = require('node:fs');
const path = require('node:path');
const [casesPath, resDir] = process.argv.slice(2);
const cases = JSON.parse(fs.readFileSync(casesPath, 'utf8'));
const readTsv = name => {
  const file = path.join(resDir, `${name}.tsv`);
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => line.split('\t')),
  );
};
const helperFile = path.join(resDir, 'update-helper.json');
const helperRaw = fs.existsSync(helperFile) ? fs.readFileSync(helperFile, 'utf8').trim() : '';
const cols = {
  bootstrap: readTsv('bootstrap'),
  install: readTsv('install'),
  watch: readTsv('watch'),
  'mev-worker': readTsv('mev-worker'),
  'update-helper': helperRaw ? JSON.parse(helperRaw) : {},
};
const pad = (s, w) => String(s).padEnd(w);
console.log(`${pad('case', 34)} | ${pad('bootstrap', 9)} | ${pad('install', 7)} | ${pad('watch', 7)} | ${pad('mev-work', 8)} | update-helper`);
console.log('-'.repeat(92));
for (const c of cases) {
  console.log(
    `${pad(c.id, 34)} | ${pad(cols.bootstrap[c.id] ?? '?', 9)} | ${pad(cols.install[c.id] ?? '?', 7)} | ${pad(cols.watch[c.id] ?? '?', 7)} | ${pad(cols['mev-worker'][c.id] ?? '?', 8)} | ${cols['update-helper'][c.id] ?? '?'}`,
  );
}
NODE

if ((failures > 0)); then
  printf '五入口验签一致性验收失败（%d 组出错）\n' "$failures" >&2
  exit 1
fi
printf '五入口验签一致性验收全部通过（%d 条共享语料 × 5 入口）\n' "$(wc -l <"$tmp/corpus/cases.tsv")"
