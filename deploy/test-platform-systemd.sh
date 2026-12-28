#!/usr/bin/env bash
# Actual systemd services, public HTTP and a single private writer, in the empty GitHub-hosted Linux runner only.
# With no argument (or all), each scenario inherits the running services, packages and session from the previous one.
# A scenario run alone builds its own starting deployment. The groups are sized for parallel runners: execution also
# holds the update-helper and control candidates, port starts from a fresh installation of its base release.
set -Eeuo pipefail
scenario=${1-all}
if (( $# > 1 )) || [[ ! $scenario =~ ^(all|migration|dex-keys|components|execution|port|topology|downgrade|dex-handoff|reconcile)$ ]]; then
  printf 'Usage: %s [all|migration|dex-keys|components|execution|port|topology|downgrade|dex-handoff|reconcile]\n' "$0" >&2
  exit 2
fi
runs() { [[ $scenario == all || $scenario == "$1" ]]; }

[[ ${TP_PLATFORM_DISPOSABLE_CI:-0} == 1 && ${GITHUB_ACTIONS:-false} == true && $(uname -s) == Linux && $EUID == 0 && $(cat /proc/1/comm) == systemd ]] ||
  { echo 'Requires a disposable GitHub Linux runner with systemd as PID 1.' >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd -P)
app=/opt/trading-platform
conf=/etc/trading-platform
data=/var/lib/trading-platform
handoff=/var/lib/trading-platform-import
updates=/var/lib/trading-platform-update
unitdir=/etc/systemd/system
service=trading-platform
control=trading-platform-control
market=trading-platform-market
extra_user=tp-market-ci-extra
market_socket=/run/trading-platform-market/market.sock
market_state=/var/lib/trading-platform-market
dex=trading-platform-dex
dex_socket=/run/trading-platform-dex/dex.sock
dex_state=/var/lib/trading-platform-dex
dex_conf=/etc/trading-platform-dex
prototype=/run/systemd/system/xyz-io-ladder.service
[[ ! -e "$prototype" && ! -L "$prototype" ]] || { echo "Fixture target already exists: $prototype" >&2; exit 1; }
units=("$service-crowdsec.service" "$service-crowdsec.timer" "$service.service" "$control.service" "$market.service" "$dex.service" "$service-import.path" "$service-import.service" "$service-update.path" "$service-update.service" "xyz-io-ladder.service")
for path in /var/lib/crowdsec /run/trading-platform-crowdsec "$app" "$conf" "$data" "$handoff" "$updates" /run/trading-platform /run/trading-platform-market /run/trading-platform-dex "$market_state" "$dex_state" "$dex_conf" "$unitdir/$service.service.d" "$unitdir/$service-update.service.d" "$unitdir/$market.service.d" "$unitdir/$dex.service.d" "${units[@]/#/$unitdir/}"; do
  [[ ! -e "$path" && ! -L "$path" ]] || { echo "Fixture target already exists: $path" >&2; exit 1; }
done
for account in "$service" "$control" "$service-ipc" "$market" "$market-ipc" "$dex" "$dex-ipc" "$extra_user"; do
  if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null; then echo 'Fixture account already exists' >&2; exit 1; fi
done
fixture=$(mktemp -d /var/lib/trading-platform-ci-XXXXXXXX)
if [[ $scenario == execution ]]; then
  # A completely non-default deployment. The root update service does not inherit this shell's TP_* overrides.
  site=$(mktemp -d /var/lib/tp-custom-XXXXXXXX)
  chmod 755 "$site"
  app=$site/app conf=$site/conf data=$site/data dex_conf=$site/dex-config handoff=$site/import updates=$site/update
  export TP_APP_DIR="$app" TP_CONF_DIR="$conf" TP_DATA_DIR="$data" TP_DEX_CONF_DIR="$dex_conf" TP_IMPORT_DIR="$handoff" TP_UPDATE_DIR="$updates"
fi
restore_opt() {
  if [[ -f "$fixture/opt-mode" ]]; then
    local uid mode
    read -r uid mode <"$fixture/opt-mode"
    chown "$uid" /opt
    chmod "$mode" /opt
    rm "$fixture/opt-mode"
  fi
}
cleanup() {
  result=$?
  trap - EXIT
  restore_opt
  if ((result)); then
    [[ ! -f "$fixture/out" ]] || tail -n 20 "$fixture/out"
    systemctl show "$service-update.path" "$service-update.service" "$service-import.path" "$service-import.service" \
      -p Id -p ActiveState -p SubState -p Result -p ExecMainStatus -p Paths -p Triggers --no-pager || true
    journalctl -u "$service" -u "$control" -u "$market" -u "$dex" -u "$service-update.path" -u "$service-update.service" \
      -u "$service-import.path" -u "$service-import.service" --no-pager -n 70 || true
    # Report only file type, owner/mode, the phase and an enumerated reason. Never open links or print a request,
    # access token, updater output array, password, or an arbitrary string written by a service account.
    node --input-type=module - "$updates" "$handoff" <<'JS' || true
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
for (const [dir, files] of [[process.argv[2], ['update-request.json', 'update-result.json']], [process.argv[3], ['request.json', 'result.json']]]) {
  for (const name of files) {
    const path = join(dir, name);
    let fd;
    try {
      const s = lstatSync(path);
      const summary = { path, uid:s.uid, gid:s.gid, mode:(s.mode & 0o7777).toString(8), type:s.isFile() ? 'file' : s.isDirectory() ? 'directory' : 'other' };
      if (s.isFile() && name.endsWith('result.json')) {
        fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        if (fstatSync(fd).isFile()) {
          const bytes = Buffer.alloc(32769), n = readSync(fd, bytes, 0, bytes.length, 0);
          if (n < bytes.length) {
            const v = JSON.parse(bytes.toString('utf8', 0, n));
            summary.phase = ['running','done','failed'].includes(v.phase) ? v.phase : 'unknown';
            summary.reason = ['请求文件不属于服务账户','不比已装版本','不是普通文件','已过期','中断'].find(r => String(v.message).includes(r)) ?? 'other';
          }
        }
      }
      console.log(summary);
    } catch (e) { console.log(path, e.code ?? 'unreadable'); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
}
JS
  fi
  for masked_unit in "$dex.service" "$service-crowdsec.timer" "$service-update.path" xyz-io-ladder.service; do
    systemctl unmask "$masked_unit" >/dev/null 2>&1 || true
  done
  systemctl disable --now "$service-update.path" "$service-import.path" "$control" "$market" "$dex" "$service" "xyz-io-ladder.service" >/dev/null 2>&1 || true
  if [[ -e "$unitdir/$service-crowdsec.timer" ]]; then
    systemctl disable --now "$service-crowdsec.timer" >/dev/null 2>&1 || true
    systemctl stop "$service-crowdsec.service" || true
  fi
  if [[ -f "$fixture/created-crowdsec" ]]; then rm -rf /var/lib/crowdsec /run/trading-platform-crowdsec; fi
  rm -f "${units[@]/#/$unitdir/}" "$prototype"
  systemctl daemon-reload || true
  for account in "$extra_user" "$dex" "$market" "$control" "$service"; do userdel "$account" >/dev/null 2>&1 || true; done
  for group in "$service" "$control" "$service-ipc" "$market" "$market-ipc" "$dex" "$dex-ipc"; do groupdel "$group" >/dev/null 2>&1 || true; done
  rm -rf "$app" "$conf" "$data" "$handoff" "$updates" "$unitdir/$service.service.d" "$unitdir/$service-update.service.d" "$unitdir/$market.service.d" "$unitdir/$dex.service.d" "$market_state" "$dex_state" "$dex_conf" "$fixture"
  if [[ $scenario == execution ]]; then rmdir "$site" || true; fi
  exit "$result"
}
trap cleanup EXIT
umask 022
# shellcheck source=deploy/ci-sign-fixture.sh
source "$root/deploy/ci-sign-fixture.sh"
ci_init_signer "$fixture"
mkdir "$fixture/source"
# The actual page import below enables the read-only monitor module using an empty fixture, without any keys.
# Keep the executor on loopback throughout this acceptance, including after its import-triggered restart.
mkdir -p "$fixture/workbench/modules/monitor" "$unitdir/$service.service.d" "$unitdir/$market.service.d" "$unitdir/$dex.service.d"
printf 'DATA_DIR=%s\n' "$fixture/workbench" >"$fixture/workbench.env"
chmod 600 "$fixture/workbench.env"
export TP_WORKBENCH_ENV="$fixture/workbench.env"
printf '[Service]\nIPAddressDeny=any\nIPAddressAllow=localhost\n' >"$unitdir/$service.service.d/ci-loopback.conf"
cp "$unitdir/$service.service.d/ci-loopback.conf" "$unitdir/$market.service.d/ci-loopback.conf"
cp "$unitdir/$service.service.d/ci-loopback.conf" "$unitdir/$dex.service.d/ci-loopback.conf"
# Upgrade from genuine single-process and two-process releases, including their installers' on-disk state.
old="$fixture/v0.63.0"
dual="$fixture/v0.64.0"
previous="$fixture/v0.66.0"
release_checksums="$root/deploy/ci-release-checksums.txt"
fetch_verified_release() {
  local dir=$1 version=${1##*/} asset cache_owner="" cached="" cache_ok=0
  local expected_sums="$dir/expected.sha256"
  mkdir "$dir"
  awk -v v="$version" '$1 == v { print $2 "  " $3 }' "$release_checksums" >"$expected_sums"
  [[ $(wc -l <"$expected_sums") == 2 ]] || { echo "Missing trusted checksums for $version in $release_checksums" >&2; exit 1; }
  if [[ -n ${TP_CI_RELEASE_CACHE:-} && -d "$TP_CI_RELEASE_CACHE" && ! -L "$TP_CI_RELEASE_CACHE" ]]; then
    cache_owner=$(stat -c '%U' -- "$TP_CI_RELEASE_CACHE" || true)
    if [[ -n "$cache_owner" && "$cache_owner" != root ]]; then
      cached="$TP_CI_RELEASE_CACHE/$version"
      cache_ok=1
      for asset in SHA256SUMS trading-platform.tar.gz install.sh; do
        # shellcheck disable=SC2016
        if ! runuser -u "$cache_owner" -- sh -ec 'test -d "$1" && test ! -L "$1" && test -f "$2" && test ! -L "$2" && cat -- "$2"' _ "$cached" "$cached/$asset" >"$dir/$asset" 2>/dev/null; then
          cache_ok=0
          break
        fi
      done
      if ((cache_ok)) && (cd "$dir" && sha256sum -c --quiet expected.sha256 && awk '$2 == "install.sh" || $2 == "trading-platform.tar.gz"' SHA256SUMS >required && [[ $(wc -l <required) == 2 ]] && sha256sum -c --quiet required); then
        rm -f -- "$expected_sums"
        return 0
      fi
      rm -f -- "$dir/SHA256SUMS" "$dir/trading-platform.tar.gz" "$dir/install.sh" "$dir/required"
    fi
  fi
  for asset in SHA256SUMS trading-platform.tar.gz install.sh; do
    curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --connect-timeout 10 --max-time 180 \
      "https://github.com/hxx344/trading-platform/releases/download/$version/$asset" -o "$dir/$asset"
  done
  (cd "$dir" && sha256sum -c --quiet expected.sha256 && awk '$2 == "install.sh" || $2 == "trading-platform.tar.gz"' SHA256SUMS >required && [[ $(wc -l <required) == 2 ]] && sha256sum -c --quiet required)
  rm -f -- "$expected_sums"
  if [[ -n "$cached" && -n "$cache_owner" && "$cache_owner" != root ]]; then
    (
      stage=$(runuser -u "$cache_owner" -- mktemp -d "$TP_CI_RELEASE_CACHE/.stage-XXXXXX") || exit 1
      [[ -n "$stage" ]] || exit 1
      trap 'runuser -u "$cache_owner" -- rm -rf -- "$stage" >/dev/null 2>&1 || true' EXIT
      for asset in SHA256SUMS trading-platform.tar.gz install.sh; do
        # shellcheck disable=SC2016
        runuser -u "$cache_owner" -- sh -ec 'cat > "$1"' _ "$stage/$asset" <"$dir/$asset" || exit 1
      done
      # shellcheck disable=SC2016
      runuser -u "$cache_owner" -- sh -ec 'rm -rf -- "$2"; mv -T -- "$1" "$2"' _ "$stage" "$cached" || exit 1
      trap - EXIT
    ) || echo "Warning: skipped caching $version into $TP_CI_RELEASE_CACHE" >&2
  fi
}
download_release() {
  # The historic cache retains the original assets. Only sign the two files verified
  # against the repository's pinned checksums, in the root-private working copy.
  fetch_verified_release "$1"
  ci_sign_release "$1" "${1##*/}" trading-platform.tar.gz install.sh
}
if runs migration || runs topology || runs reconcile; then download_release "$old"; fi
if runs topology || runs downgrade; then download_release "$dual"; fi
if runs reconcile; then download_release "$previous"; fi

pid() { local value; value=$(systemctl show -p MainPID --value "$1"); [[ "$value" =~ ^[1-9][0-9]*$ ]] && printf '%s\n' "$value"; }
if runs migration; then
  bash "$old/install.sh" --package "$old" >"$fixture/out" 2>&1
  legacy_pid=$(pid "$service")
  [[ ! -e "$unitdir/$control.service" ]]
fi
# Build all candidates with the production packager. Their independently changed files exercise component selection.
source="$fixture/source"
cp -R "$root/src" "$root/package.json" "$root/README.md" "$root/deploy" "$root/scripts" "$source/"
ci_pin_fixture_key "$source/deploy/"{install.sh,install-watch.sh,install-mev-worker.sh} "$source/src/service/update-manifest.ts"
mkdir "$source/web"
cp -R "$root/web/dist" "$source/web/"
# The fixture probe reports only pass/fail under its real control UID. Enable observation for
# a single package installation by the root update unit, after its process environment is set.
if runs port; then
  cat >>"$source/src/control/probe.ts" <<'JS'
if (import.meta.main && process.argv.includes('--listen-file')) {
  const fs = await import('node:fs');
  const dir = '/var/lib/trading-platform-update';
  if (fs.existsSync(dir + '/ci-check-probe')) {
    const ok = process.getuid?.() === fs.statSync(dir + '/ci-check-probe').uid &&
      !['CI_EXECUTION_ONLY', 'COINGECKO_DEMO_API_KEY', 'CI_UPDATE_PARENT_ONLY'].some(key => key in process.env);
    fs.writeFileSync(dir + '/ci-probe-result', ok ? 'ok' : 'failed', { mode: 0o600 });
  }
}
JS
fi
# A scenario builds up to seven candidates and the archive's compression level is not under test: gzip -9 spends over
# two seconds on each, mostly on the Lighter signer.
[[ $(grep -c 'gzip -n -9' "$source/deploy/package.sh") == 1 ]]
sed -i 's/gzip -n -9/gzip -n -1/' "$source/deploy/package.sh"
build() {
  node -e 'const fs = require("fs"), file=process.argv[1], pkg=JSON.parse(fs.readFileSync(file)); pkg.version=process.argv[2]; fs.writeFileSync(file, JSON.stringify(pkg));' "$source/package.json" "99.1.$1"
  bash "$source/deploy/package.sh" "$fixture/release-$1" >/dev/null
  ci_sign_release "$fixture/release-$1" "v99.1.$1"
}
install_release() { bash "$source/deploy/install.sh" --package "$fixture/release-$1" >"$fixture/out" 2>&1; }
# Leave the update path, helper, checksum verification, child environment and activation intact. Substitute only
# the transport, using a root-private offline release and, for the failing candidate, the usual CI probe wrapper.
page_install() {
  local version=$1 script=$2 phase=$3 request_id assets="$fixture/page-assets" result="$updates/update-result.json"
  mkdir -p "$assets" "$unitdir/$service-update.service.d"
  cp "$fixture/release-$version/trading-platform.tar.gz" "$assets/"
  cp "$script" "$assets/install.sh"
  ci_sign_release "$assets" "v99.1.$version" trading-platform.tar.gz install.sh
  cat >"$assets/curl" <<'SH'
#!/bin/bash
set -eu
for arg in "$@"; do
  case "$arg" in */download/*/SHA256SUMS|*/download/*/SHA256SUMS.sig|*/download/*/install.sh|*/download/*/trading-platform.tar.gz)
    cp -- "${0%/*}/${arg##*/}" "${!#}"; exit ;;
  esac
done
exit 1
SH
  chmod 700 "$assets/curl"
  printf '[Service]\nEnvironment="PATH=%s:%s"\n' "$assets" "$PATH" >"$unitdir/$service-update.service.d/ci-offline.conf"
  systemctl daemon-reload
  request_id=$(runuser -u "$control" -- node -e '
    const fs=require("fs"), p=process.argv[1], id=require("crypto").randomUUID();
    fs.writeFileSync(p+".next",JSON.stringify({id,version:process.argv[2],at:Date.now()}),{flag:"wx",mode:0o600});
    fs.renameSync(p+".next",p); console.log(id)' "$updates/update-request.json" "v99.1.$version")
  for _ in {1..1200}; do
    if [[ -f "$result" ]] && grep -Fq "$request_id" "$result" && grep -Eq '"phase":"(done|failed)"' "$result" &&
       [[ $(systemctl show -p ActiveState --value "$service-update.service") == inactive ]]; then break; fi
    sleep 0.1
  done
  [[ $(systemctl show -p ActiveState --value "$service-update.service") == inactive ]]
  [[ $(stat -c %U "$result") == "$control" && ! -e "$updates/update-request.json" ]]
  node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));
    if (r.id!==process.argv[2] || r.phase!==process.argv[3] || r.installed!=="v99.1.8") throw Error("Unexpected page update result");
    console.log(r.message)' "$result" "$request_id" "$phase" >"$fixture/out"
  rm "$unitdir/$service-update.service.d/ci-offline.conf"
  systemctl daemon-reload
  grep -Fq -- "--config $conf/config.json --data-dir $data --import-dir $handoff " "$unitdir/$service.service"
  grep -Fq -- "--import-dir $updates" "$unitdir/$control.service"
  grep -Fq -- "--keys-file $dex_conf/keys.env" "$unitdir/$dex.service"
  grep -Fxq "PathExists=$handoff/request.json" "$unitdir/$service-import.path"
  grep -Fq -- "--workbench-env $TP_WORKBENCH_ENV --unit" "$unitdir/$service-import.service"
  grep -Fxq "PathExists=$updates/update-request.json" "$unitdir/$service-update.path"
  [[ ! -e /var/lib/trading-platform && ! -e /var/lib/trading-platform-update && ! -e /etc/trading-platform ]]
  # Inspect the live executor's open inode as well as its data, rather than trusting command-line strings alone.
  local fd opened=0
  for fd in /proc/"$(pid "$service")"/fd/*; do
    if [[ "$fd" -ef "$data/executor-live.sqlite" ]]; then opened=1; break; fi
  done
  [[ $opened == 1 && $(stat -c '%d:%i' "$data/executor-live.sqlite") == "$original_database" ]]
  runuser -u "$service" -- node -e '
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1], {readOnly:true});
    const tasks=db.prepare("SELECT id,status FROM ci_pending").all();
    if(tasks.length!==1 || tasks[0].id!=="custom-site" || tasks[0].status!=="pending") throw Error("Lost pending task");
    db.close();' "$data/executor-live.sqlite"
}
# Only intentionally crashing candidates get a short negative probe. The real services, probe bodies,
# stable-PID checks and rollback all run unchanged. Match the package actually passed to the selected probe.
expect_unhealthy_release() {
  local version=$1 component=$2 exception=$3 unit good_sha bad_sha since began=$SECONDS
  shift 3
  local check="healthy_$component" installer="$fixture/check-$version.sh" trace="$fixture/health-$version"
  case "$component" in
    executor) unit=$service; good_sha=$(cat "$app/executor/.package-sha256") ;;
    control) unit=$control; good_sha=$(cat "$app/current/.package-sha256") ;;
    market) unit=$market; good_sha=$(cat "$app/current/.package-sha256") ;;
    dex) unit=$dex; good_sha=$(cat "$app/current/.package-sha256") ;;
    *) echo "Unknown component $component" >&2; return 1 ;;
  esac
  bad_sha=$(awk '$2 == "trading-platform.tar.gz" { print $1 }' "$fixture/release-$version/SHA256SUMS")
  [[ "$bad_sha" =~ ^[a-f0-9]{64}$ && "$good_sha" != "$bad_sha" && $(grep -Fxc "$check() {" "$source/deploy/install.sh") == 1 ]]
  {
    printf '%s() {\n  local bad_sha=%q trace=%q\n' "$check" "$bad_sha" "$trace"
    cat <<'PROBE'
  local actual_sha began=$SECONDS result=0
  actual_sha=$(read_value "$1/.package-sha256")
  if [[ "$actual_sha" == "$bad_sha" ]]; then local HEALTH_WAIT_S=8; fi
  ci_original_health "$@" || result=$?
  printf '%s %s %s %s\n' "$actual_sha" "$HEALTH_WAIT_S" "$result" "$((SECONDS - began))" >>"$trace"
  return "$result"
}
PROBE
    sed "s/^$check() {$/ci_original_health() {/" "$source/deploy/install.sh"
  } >"$installer"
  since=$(date +%s)
  if [[ $scenario == execution && $component == executor ]]; then
    page_install "$version" "$installer" failed
  elif bash "$installer" --package "$fixture/release-$version" "$@" >"$fixture/out" 2>&1; then echo "Broken $component accepted" >&2; return 1; fi
  # A short timeout alone is not proof of the intended fault. Require the candidate's own exception and both
  # results from the original probe: the bad generation timed out, and the previous one passed with the full budget.
  journalctl -q -u "$unit" --since "@$since" --grep "Error: $exception" -n 1 --no-pager -o cat | grep -Fq "Error: $exception"
  awk -v bad="$bad_sha" -v good="$good_sha" '
    $1 == bad && $2 == 8 && $3 == 1 && $4 >= 8 { failed++; elapsed=$4 }
    $1 == good && $2 == 90 && $3 == 0 { recovered++ }
    END { if (NR != 2 || failed != 1 || recovered != 1) exit 1; print "Bad generation failed its health check after " elapsed "s; previous generation passed with its 90s budget." }
  ' "$trace"
  echo "$component candidate v99.1.$version and rollback verified in $((SECONDS - began))s"
}
public_port=4720
url() { printf 'http://127.0.0.1:%s%s' "$public_port" "$1"; }
login() {
  local link
  link=$(tail -n1 "$data/access-url")
  [[ "$link" == "$(url '/login?token=')"* ]]
  curl --noproxy '*' --fail --silent --show-error --max-time 3 -c "$fixture/cookie" -o /dev/null "$link"
}
assert_page() {
  local body
  body=$(curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" "$(url /api/update)")
  node -e 'const actual = JSON.parse(process.argv[1]).current; if (!actual.packaged || actual.version !== process.argv[2]) process.exit(1)' "$body" "$1"
  curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" "$(url /)" >"$fixture/index"
  cmp -s "$fixture/index" "$app/current/web/dist/index.html"
}
market_probe() {
  runuser -u "$service" -g "$market-ipc" -- timeout 4 node "$1/src/market/probe.ts" --socket "$market_socket" --root "$1"
}
seed_market_funding() {
  [[ $(stat -c '%U:%G %a' "$market_state") == "$market:$market-ipc 700" ]]
  for account in "$service" "$control" "$dex"; do
    if runuser -u "$account" -- test -x "$market_state"; then echo 'Another service can enter the market state directory' >&2; return 1; fi
  done
  # Use the market UID and its production writer to seed evidence without connecting to external venues.
  runuser -u "$market" -g "$market-ipc" -- node --input-type=module - "$app/market/src/funding-ranking/checkpoint.ts" "$market_state" <<'JS'
import { pathToFileURL } from 'node:url';
const { fundingRankingCheckpoint } = await import(pathToFileURL(process.argv[2]));
const now = Date.now();
await fundingRankingCheckpoint(process.argv[3], () => { process.exitCode = 1; }).save({
  schemaVersion: 1, status: 'live', generatedAt: now,
  coverage: { venues: 1, onlineVenues: 1, contracts: 1, eligible: 1, missing: 0, stale: 0 },
  rows: [{ exchange: 'ci', exchangeName: 'CI', symbol: 'FIXTURE', quoteCurrency: 'USDT', fundingRate: 0, intervalHours: 8,
    rate8h: 0, annualizedRate: 0, sourceAt: null, receivedAt: now, transport: 'ws' }],
});
JS
  [[ $(stat -c '%U %a' "$market_state/funding-ranking.json") == "$market 600" ]]
}
market_funding_probe() {
  runuser -u "$service" -g "$market-ipc" -- curl --fail --silent --show-error --max-time 4 --unix-socket "$market_socket" \
    -H 'Content-Type: application/json' --data 'null' 'http://localhost/market/v1/call/fundingRanking.snapshot' |
    node --input-type=module -e '
      import { readFileSync } from "node:fs";
      const data = JSON.parse(readFileSync(0, "utf8"));
      if (data.status !== "snapshot" || data.rows?.[0]?.symbol !== "FIXTURE" || data.rows[0].receivedAt !== data.generatedAt) process.exitCode = 1;'
}
dex_probe() {
  runuser -u "$service" -g "$dex-ipc" -- timeout 4 node "$1/src/dex/probe.ts" --socket "$dex_socket" --root "$1"
}
# A marker table in varlighter.sqlite, written and counted as the account that owns that directory, proves the database
# itself moved between the execution data directory and the DEX state directory (docs/dexspread.md 11.5).
seed_dex_db() {
  runuser -u "$1" -- node -e '
    const { DatabaseSync } = require("node:sqlite"), db = new DatabaseSync(process.argv[1] + "/varlighter.sqlite");
    db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS ci_seed (v INTEGER); DELETE FROM ci_seed");
    const insert = db.prepare("INSERT INTO ci_seed VALUES (?)");
    for (let i = 0; i < 37; i++) insert.run(i);
    db.close();' "$2"
}
dex_db_rows() {
  runuser -u "$1" -- node -e '
    const { DatabaseSync } = require("node:sqlite"), db = new DatabaseSync(process.argv[1] + "/varlighter.sqlite");
    db.exec("PRAGMA busy_timeout=5000");
    process.stdout.write(String(db.prepare("SELECT COUNT(*) AS n FROM ci_seed").get().n));
    db.close();' "$2"
}
# Every downgrade below runs after the current installer removed the DEX service (docs/dexspread.md 11.5): the database is
# handed back to the execution data directory, so the components it checks are gone too.
assert_market_absent() {
  [[ ! -e "$unitdir/$market.service" && ! -e "$app/market" && ! -e "$app/market.env" && ! -e "$market_socket" ]]
  if systemctl is-active --quiet "$market"; then echo 'Market still running after downgrade' >&2; return 1; fi
  [[ ! -e "$unitdir/$dex.service" && ! -e "$app/dex" && ! -e "$app/dex.env" && ! -e "$dex_socket" && $(cat "$app/.dex-db" 2>/dev/null || echo executor) == executor ]]
  if systemctl is-active --quiet "$dex"; then echo 'DEX still running after downgrade' >&2; return 1; fi
}

# Standalone scenarios start real services against the observe-only configuration left by the page import.
# The installer provisions all accounts, units, sockets and deployment records from these input files.
write_imported_config() (
  umask 077
  mkdir "$conf"
  printf '{"secretsFile":"%s/secrets.json","pairs":[],"monitor":{"anthropic":{}},"port":%s}\n' "$conf" "$public_port" >"$conf/config.json"
  printf '{"accounts":{}}\n' >"$conf/secrets.json"
)
write_environment() {
  printf '%s\n' 'NODE_USE_ENV_PROXY=1' 'NO_PROXY=127.0.0.1' "COINGECKO_DEMO_API_KEY=$1" 'CI_EXECUTION_ONLY=marker' >"$conf/environment"
}
case $scenario in
  dex-keys|components|execution)
    write_imported_config
    build 1
    install_release 1
    executor_pid=$(pid "$service")
    control_pid=$(pid "$control")
    market_pid=$(pid "$market")
    first_market=$(readlink "$app/market")
    market_probe "$first_market"
    if [[ $scenario == components ]]; then
      seed_market_funding
      market_funding_probe
      install_release 1
      [[ $(pid "$market") == "$market_pid" ]]
      market_funding_probe
      if TP_UPDATE_DIR="$market_state" install_release 1; then echo 'Accepted market state as the root update handoff' >&2; exit 1; fi
      grep -q '行情状态目录须与其他服务目录隔离' "$fixture/out"
      [[ $(pid "$market") == "$market_pid" ]]
    fi
    if [[ $scenario != dex-keys ]]; then
      login
      assert_page v99.1.1
    fi
    ;;
  port)
    write_imported_config
    build 8
    install_release 8
    login
    assert_page v99.1.8
    ;;
  topology|downgrade|dex-handoff|reconcile)
    public_port=14720
    write_imported_config
    write_environment changed-market-key
    build 8
    if [[ $scenario == topology ]]; then
      install_release 8
      login
      assert_page v99.1.8
      market_probe "$app/market"
    elif [[ $scenario == downgrade ]]; then
      # As after the topology scenario: the genuine two-process release is live and the execution side owns the database.
      bash "$source/deploy/install.sh" --package "$dual" >"$fixture/out" 2>&1
      login
      assert_page v0.64.0
      assert_market_absent
      seed_dex_db "$service" "$data"
    elif [[ $scenario == dex-handoff ]]; then
      # Provision all four accounts and the DEX state directory before test-dex-handoff.sh installs v0.89.0.
      install_release 8
    elif [[ $scenario == reconcile ]]; then
      # The old installer must find a live two-process deployment and a session that survives the downgrade.
      bash "$source/deploy/install.sh" --package "$previous" >"$fixture/out" 2>&1
      login
      assert_page v0.66.0
      assert_market_absent
    fi
    ;;
esac

if runs migration; then
build 1
echo 'Migrating the genuine single writer to the private socket and the browser service'
seed_dex_db "$service" "$data"
install_release 1
[[ $(dex_db_rows "$dex" "$dex_state") == 37 ]]
executor_pid=$(pid "$service")
control_pid=$(pid "$control")
market_pid=$(pid "$market")
[[ "$executor_pid" != "$legacy_pid" && -S /run/trading-platform/execution.sock &&
   $(stat -c '%U:%G %a' /run/trading-platform) == "$service:$service-ipc 2750" &&
   $(stat -c '%U:%G %a' /run/trading-platform/execution.sock) == "$service:$service-ipc 660" ]]
[[ $(stat -c '%U:%G %a' "$updates") == "root:$control 770" && $(stat -c %u "/proc/$control_pid") != "$(stat -c %u "/proc/$executor_pid")" ]]
[[ ! -e "/proc/$control_pid/root$conf/config.json" && ! -e "/proc/$control_pid/root$data/access-url" ]]
if runuser -u "$control" -- test -r "$conf/secrets.json" || runuser -u "$control" -- test -w "$handoff" ||
    runuser -u "$control" -- kill -0 "$executor_pid" 2>/dev/null; then echo 'Control UID reached execution credentials, import queue or signal permission' >&2; exit 1; fi
systemctl is-enabled --quiet "$control"
systemctl is-enabled --quiet "$market"
[[ $(stat -c %U "/proc/$market_pid") == "$market" && -S "$market_socket" &&
   $(stat -c '%U:%G %a' "/run/$market") == "$market:$market-ipc 2750" && $(stat -c '%U:%G %a' "$market_socket") == "$market:$market-ipc 660" ]]
[[ ! -e "/proc/$market_pid/root$conf/config.json" && ! -e "/proc/$market_pid/root$data/access-url" &&
   ! -e "/proc/$market_pid/root$data/executor-live.sqlite" && "$(stat -c '%U %a' "$app/market.env")" == 'root 600' ]]
if runuser -u "$market" -g "$market-ipc" -- test -w "$data" || runuser -u "$market" -- test -r "$conf/secrets.json" ||
    runuser -u "$market" -- test -w "$updates" || runuser -u "$market" -- test -w "$handoff" ||
    runuser -u "$market" -- kill -0 "$executor_pid" 2>/dev/null; then echo 'Market UID reached private service resources' >&2; exit 1; fi
# Try each disallowed socket from a service UID with the exact IPC group used by its unit.
for recipient in "$market:$market-ipc:/run/trading-platform/execution.sock" "$control:$service-ipc:$market_socket"; do
  IFS=: read -r account group socket <<<"$recipient"
  runuser -u "$account" -g "$group" -- node -e '
    const s = require("net").connect(process.argv[1]);
    s.on("connect", () => { s.destroy(); process.exitCode = 1; });
    s.on("error", e => { if (e.code !== "EACCES") process.exitCode = 1; });' "$socket"
done
market_probe "$app/market"
dex_pid=$(pid "$dex")
[[ $(stat -c %U "/proc/$dex_pid") == "$dex" && -S "$dex_socket" && $(cat "$app/.dex-db") == dex &&
   $(stat -c '%U:%G %a' "/run/$dex") == "$dex:$dex-ipc 2750" && $(stat -c '%U:%G %a' "$dex_socket") == "$dex:$dex-ipc 660" &&
   $(stat -c '%U %a' "$dex_state") == "$dex 700" && "$(stat -c '%U %a' "$app/dex.env")" == 'root 600' ]]
[[ ! -e "/proc/$dex_pid/root$conf/config.json" && ! -e "/proc/$dex_pid/root$data/access-url" ]]
if runuser -u "$dex" -g "$dex-ipc" -- test -w "$data" || runuser -u "$dex" -- test -r "$conf/secrets.json" ||
    runuser -u "$dex" -- test -w "$updates" || runuser -u "$dex" -- test -w "$handoff" ||
    runuser -u "$dex" -- kill -0 "$executor_pid" 2>/dev/null || runuser -u "$market" -- test -r "$dex_state"; then
  echo 'DEX UID reached private service resources' >&2; exit 1
fi
for recipient in "$dex:$dex-ipc:/run/trading-platform/execution.sock" "$dex:$dex-ipc:$market_socket" "$control:$service-ipc:$dex_socket" "$market:$market-ipc:$dex_socket"; do
  IFS=: read -r account group socket <<<"$recipient"
  runuser -u "$account" -g "$group" -- node -e '
    const s = require("net").connect(process.argv[1]);
    s.on("connect", () => { s.destroy(); process.exitCode = 1; });
    s.on("error", e => { if (e.code !== "EACCES") process.exitCode = 1; });' "$socket"
done
dex_probe "$app/dex"
# Venue accounts for DEX live trading (docs/dexspread.md 12.13): root keeps the file, systemd hands its content to the
# service at start, the service account can see the file but not read it, and only the DEX service restarts.
executor_before=$(pid "$service"); dex_before=$(pid "$dex")
printf '%s\n\n%s\n' 7654321 0x00000000000000000000000000000000000E0E0E |
  bash "$source/deploy/install.sh" --package "$fixture/release-1" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
[[ $(stat -c '%U:%G %a' "$dex_conf") == 'root:root 755' && $(stat -c '%U:%G %a' "$dex_conf/keys.env") == 'root:root 600' ]]
if grep -Eqi '7654321|0E0E0E' "$fixture/out"; then echo 'Installer echoed a venue account' >&2; exit 1; fi
dex_pid=$(pid "$dex")
[[ $dex_pid != "$dex_before" && $(pid "$service") == "$executor_before" ]]
tr '\0' '\n' <"/proc/$dex_pid/environ" | grep -q '^TP_DEX_KEYS='
# The service accepted the file systemd read: its size check and stat baseline agree with a real EnvironmentFile.
journalctl --sync
journalctl -q -u "$dex" "_PID=$dex_pid" --no-pager -o cat | grep -Fq '场所账户：已取到 2 个场所'
# Entering nothing keeps the file byte for byte and metadata for metadata, and restarts nothing.
keys_ctime=$(stat -c %z "$dex_conf/keys.env")
printf '\n\n\n' | bash "$source/deploy/install.sh" --package "$fixture/release-1" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
[[ $(stat -c %z "$dex_conf/keys.env") == "$keys_ctime" && $(pid "$dex") == "$dex_pid" && $(pid "$service") == "$executor_before" ]]
runuser -u "$dex" -g "$dex-ipc" -- test -e "$dex_conf/keys.env"
if runuser -u "$dex" -g "$dex-ipc" -- test -r "$dex_conf/keys.env" || runuser -u "$dex" -g "$dex-ipc" -- test -w "$dex_conf" ||
    runuser -u "$service" -- test -r "$dex_conf/keys.env" || runuser -u "$control" -- test -r "$dex_conf/keys.env"; then
  echo 'A service account can read or replace the venue accounts' >&2; exit 1
fi
dex_probe "$app/dex"
dex_before=$dex_pid
bash "$source/deploy/install.sh" --package "$fixture/release-1" --unset-dex-keys >"$fixture/out" 2>&1
dex_pid=$(pid "$dex")
[[ ! -e "$dex_conf/keys.env" && $dex_pid != "$dex_before" && $(pid "$service") == "$executor_before" ]]
if tr '\0' '\n' <"/proc/$dex_pid/environ" | grep -q '^TP_DEX_KEYS='; then echo 'Removed venue accounts still reach the DEX service' >&2; exit 1; fi
dex_probe "$app/dex"
[[ -e "$app/.update-helper" ]]
login
assert_page v99.1.1

echo 'A killed market process restarts on its own; the logged-in page and the original execution generation continue'
seed_market_funding
market_funding_probe
kill -KILL "$market_pid"
assert_page v99.1.1
for _ in {1..50}; do
  if [[ $(pid "$market") != "$market_pid" ]] && market_probe "$app/market" 2>/dev/null; then break; fi
  sleep 0.5
done
market_probe "$app/market"
market_funding_probe
[[ $(pid "$market") != "$market_pid" && $(pid "$control") == "$control_pid" && $(pid "$service") == "$executor_pid" ]]
market_pid=$(pid "$market")

echo 'Rejecting an already shared market IPC group leaves all three processes running'
useradd --system --no-user-group --gid "$market-ipc" --no-create-home --shell /usr/sbin/nologin "$extra_user"
if install_release 1; then echo 'Accepted an unrelated user in the market IPC group' >&2; exit 1; fi
grep -q '行情通信组已用作其他账户的主组' "$fixture/out"
[[ $(pid "$market") == "$market_pid" && $(pid "$control") == "$control_pid" && $(pid "$service") == "$executor_pid" ]]
userdel "$extra_user"

echo 'Unsafe custom update parents are rejected before provisioning, preserving the live services'
mkdir "$fixture/parent-group" "$fixture/parent-other" "$fixture/parent-user" "$fixture/parent-trusted"
chmod 0770 "$fixture/parent-group"; chmod 0757 "$fixture/parent-other"
chown "$control:$control" "$fixture/parent-user"
ln -s "$fixture/parent-trusted" "$fixture/parent-link"
for parent in parent-group parent-other parent-user parent-link parent-missing; do
  if TP_UPDATE_DIR="$fixture/$parent/updates" install_release 1; then echo "Accepted unsafe update parent $parent" >&2; exit 1; fi
  grep -q '更新交接目录的父目录' "$fixture/out"
  [[ ! -e "$fixture/$parent/updates" && $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" ]]
done

echo 'The update path checks the request UID and returns its answer only to the control UID'
request_id=9d827fe0-5725-4d18-a5ec-2573cc94166f
update_reply() {
  local reason=$1
  for _ in {1..80}; do
    if [[ -f "$updates/update-result.json" ]] && grep -q "$reason" "$updates/update-result.json"; then
      if [[ $(stat -c '%U:%G %a' "$updates/update-result.json") == "$control:$control 600" ]]; then echo "Update helper answered: $reason"; return 0; fi
    fi
    sleep 0.25
  done
  echo "Timed out waiting for update helper: $reason" >&2; return 1
}
systemctl stop "$service-update.path"
printf '{"id":"%s","version":"v99.1.1","at":%s}\n' "$request_id" "$(date +%s%3N)" >"$fixture/root-request"
mv -T "$fixture/root-request" "$updates/update-request.json"
systemctl start "$service-update.path"
update_reply '请求文件不属于服务账户'
runuser -u "$control" -- node -e 'const fs=require("fs"), p=process.argv[1]; fs.writeFileSync(p+".next", JSON.stringify({id:process.argv[2],version:"v99.1.1",at:Date.now()}), {flag:"wx",mode:0o600}); fs.renameSync(p+".next",p);' "$updates/update-request.json" "$request_id"
update_reply '不比已装版本'
runuser -u "$control" -- mkdir "$updates/update-request.json"
update_reply '不是普通文件'
[[ ! -e "$updates/update-request.json" ]]
systemctl is-active --quiet "$service-update.path"

echo 'An actual page import restarts execution once and the subsequent page deployment keeps the imported generation'
# Exercise the installed reader under its real UID boundary before the page uses the same source.
setfacl -m u:nobody:--x "$fixture"
chown nobody:"$(id -gn nobody)" "$fixture/workbench" "$fixture/workbench/modules" "$fixture/workbench/modules/monitor"
printf 'sample' >"$fixture/workbench/owned.txt"
chown nobody:"$(id -gn nobody)" "$fixture/workbench/owned.txt"
chmod 600 "$fixture/workbench/owned.txt"
printf 'sample' >"$fixture/workbench/other-owner.txt"
node --input-type=module - "$app/current/src/service/workbench-source.ts" "$fixture/workbench" <<'JS'
import assert from 'node:assert/strict';
import { join } from 'node:path';
const [, , module, root] = process.argv;
const { optionalSourceText } = await import(module);
assert.equal(optionalSourceText(root, join(root, 'owned.txt'), 16), 'sample');
assert.throws(() => optionalSourceText(root, join(root, 'other-owner.txt'), 16), /所有者/);
JS
[[ $(stat -c '%U:%G %a' "$handoff") == "root:$service 770" ]]
page_import() {
  local body=$1 action=$2
  curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" -H 'x-pa-executor: 1' -H 'Content-Type: application/json' \
    --data "$body" "$(url /api/import)" >"$fixture/import-request"
  for _ in {1..120}; do
    if [[ -f "$handoff/result.json" ]] && node -e '
      const read = file => JSON.parse(require("fs").readFileSync(file, "utf8"));
      const request = read(process.argv[1]), reply = read(process.argv[2]);
      process.exit(reply.id === request.id && reply.action === process.argv[3] && reply.phase === "done" ? 0 : 1);
    ' "$fixture/import-request" "$handoff/result.json" "$action"; then
      [[ $(stat -c '%U:%G %a' "$handoff/result.json") == "$service:$service 600" ]]
      # Wait for the oneshot to finish its current request and release the installer/import lock.
      flock -w 90 "$app/.install.lock" true
      curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" -H 'x-pa-executor: 1' "$(url /api/import)" |
        node -e '
          const read = file => JSON.parse(require("fs").readFileSync(file, "utf8"));
          require("node:assert/strict").deepEqual(read(0).result, read(process.argv[1]));
        ' "$handoff/result.json"
      return
    fi
    sleep 0.5
  done
  echo "Timed out waiting for the $action reply" >&2
  return 1
}
page_import '{"action":"import","monitor":true}' import
[[ $(pid "$service") != "$executor_pid" && $(pid "$control") == "$control_pid" ]]
executor_pid=$(pid "$service")

echo 'Page and version changes preserve both real processes, cookies and their pinned packages across cleanup'
first_executor=$(readlink "$app/executor")
first_control=$(readlink "$app/control")
first_market=$(readlink "$app/market")
first_dex=$(readlink "$app/dex")
printf '%s\n' '' 'if (!process.argv.includes("--recover")) process.stderr.write("CI helper-only revision activated\n");' \
  >>"$source/src/service/import-helper-channel.ts"
for version in 2 3 4 5; do
  printf '\n<!-- simulated page release %s -->\n' "$version" >>"$source/web/dist/index.html"
  build "$version"
  install_release "$version"
  [[ $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" && -f "$first_executor/src/service/main.ts" && -f "$first_control/src/control/main.ts" ]]
  [[ $(pid "$market") == "$market_pid" && $(pid "$dex") == "$dex_pid" && -f "$first_market/src/market/main.ts" && -f "$first_dex/src/dex/main.ts" ]]
  assert_page "v99.1.$version"
  if [[ $version == 2 ]]; then
    # current contains the new helper while the pinned executor still submits and reads the same files.
    grep -Fq 'CI helper-only revision' "$app/current/src/service/import-helper-channel.ts"
    if grep -Fq 'CI helper-only revision' "$first_executor/src/service/import-helper-channel.ts"; then
      echo 'The executor unexpectedly picked up the helper-only revision' >&2; exit 1
    fi
    page_import '{"action":"preview"}' preview
    journalctl --sync
    journalctl -q -u "$service-import.service" --no-pager -o cat | grep -Fxq 'CI helper-only revision activated'
    [[ $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" && $(pid "$market") == "$market_pid" && $(pid "$dex") == "$dex_pid" ]]
  fi
done
fi

if runs dex-keys; then
echo 'Missing main configuration preserves the installation while explicit DEX account edits reach the running process'
mv -- "$conf/config.json" "$fixture/saved-main-config"
kept_release=$(readlink "$app/current"); kept_record=$(readlink "$app/.deployment"); dex_before=$(pid "$dex")
printf '4567890\n\n\n' | bash "$source/deploy/install.sh" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
dex_now=$(pid "$dex")
[[ $dex_now != "$dex_before" && $(pid "$service") == "$executor_pid" && ! -e "$conf/config.json" ]]
cmp -s "$dex_conf/keys.env" <(tr '\0' '\n' <"/proc/$dex_now/environ" | grep '^TP_DEX_KEYS=')
key_identity=$(stat -c '%i:%z' "$dex_conf/keys.env")
printf '\n\n\n' | bash "$source/deploy/install.sh" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
[[ $(pid "$dex") == "$dex_now" && $(stat -c '%i:%z' "$dex_conf/keys.env") == "$key_identity" ]]
# The DEX guards the inode as well as the bytes. Replacing it externally requires exactly one verified restart.
install -m 600 "$dex_conf/keys.env" "$dex_conf/equivalent"; mv -Tf "$dex_conf/equivalent" "$dex_conf/keys.env"
[[ $(stat -c '%i:%z' "$dex_conf/keys.env") != "$key_identity" ]]
printf '\n\n\n' | bash "$source/deploy/install.sh" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
dex_after_replacement=$(pid "$dex")
[[ $dex_after_replacement != "$dex_now" && $(stat -c '%U:%a' "$app/.dex-loaded-generation") == root:600 ]]
journalctl --sync
journalctl -q -u "$dex" "_PID=$dex_after_replacement" --no-pager -o cat | grep -Fq '场所账户：已取到 1 个场所'
printf '\n\n\n' | bash "$source/deploy/install.sh" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
[[ $(pid "$dex") == "$dex_after_replacement" && $(pid "$service") == "$executor_pid" ]]
printf '[Service]\nExecStartPre=/usr/bin/test -f %s/keys.env\n' "$dex_conf" >"$unitdir/$dex.service.d/ci-require-keys.conf"
systemctl daemon-reload
if bash "$source/deploy/install.sh" --unset-dex-keys >"$fixture/out" 2>&1; then echo 'Failed DEX reload reported success' >&2; exit 1; fi
grep -q '变更失败.*恢复原账户' "$fixture/out"
cmp -s "$dex_conf/keys.env" <(tr '\0' '\n' <"/proc/$(pid "$dex")/environ" | grep '^TP_DEX_KEYS=')
rm -- "$unitdir/$dex.service.d/ci-require-keys.conf"; systemctl daemon-reload
bash "$source/deploy/install.sh" --unset-dex-keys >"$fixture/out" 2>&1
[[ ! -e "$dex_conf/keys.env" && $(pid "$dex") != "$dex_now" && $(pid "$control") == "$control_pid" ]]
if tr '\0' '\n' <"/proc/$(pid "$dex")/environ" | grep -q '^TP_DEX_KEYS='; then echo 'Removed keys survived the reload' >&2; exit 1; fi
systemctl stop "$dex"
printf '4567890\n\n\n' | bash "$source/deploy/install.sh" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
[[ -f "$dex_conf/keys.env" && $(systemctl show -p ActiveState --value "$dex") == inactive ]]
bash "$source/deploy/install.sh" --unset-dex-keys >"$fixture/out" 2>&1
[[ ! -e "$dex_conf/keys.env" && $(systemctl show -p ActiveState --value "$dex") == inactive &&
   $(readlink "$app/current") == "$kept_release" && $(readlink "$app/.deployment") == "$kept_record" && ! -e "$conf/config.json" ]]
mv -- "$fixture/saved-main-config" "$conf/config.json"
printf '\n\n\n' | bash "$source/deploy/install.sh" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
dex_probe "$app/dex"

echo 'Legacy varLighter: "external" and false both disable DEX cleanly without TP_DEX_EXTERNAL or alerts'
assert_dex_off() {
  [[ $(cat "$app/.deployment/dex-mode") == off && $(cat "$app/.dex-db") == executor ]]
  [[ ! -e "$unitdir/$dex.service" && ! -L "$app/dex" && ! -e "$app/.deployment/dex" ]]
  [[ $(systemctl show -p ActiveState --value "$dex") == inactive && $(systemctl show -p MainPID --value "$dex") == 0 ]]
  if grep -Eq 'TP_DEX_EXTERNAL|--dex-socket' "$unitdir/$service.service"; then echo 'Executor unit still contains TP_DEX_EXTERNAL or --dex-socket' >&2; exit 1; fi
  if grep -zq 'TP_DEX_EXTERNAL=' "/proc/$(pid "$service")/environ"; then echo 'Executor environ still contains TP_DEX_EXTERNAL' >&2; exit 1; fi
}
runuser -u "$service" -- cat "$conf/config.json" >"$fixture/initial-dex-config"
for setting in '"external"' false; do
  runuser -u "$service" -- node -e '
    const fs = require("fs"), file = process.argv[1], config = JSON.parse(fs.readFileSync(file, "utf8"));
    config.varLighter = JSON.parse(process.argv[2]); fs.writeFileSync(file, JSON.stringify(config));
  ' "$conf/config.json" "$setting"
  install_release 1
  assert_dex_off
done
login
[[ $(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 3 "$(url /api/ready)") == 200 ]]
status_body=$(curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" "$(url /api/status)")
host_body=$(curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" "$(url /api/host)")
node -e '
  const status = JSON.parse(process.argv[1]), host = JSON.parse(process.argv[2]);
  if (status.dependencies.dex !== undefined) process.exit(1);
  if ((status.dependencies.incidents ?? []).some(i => i.key === "dex")) process.exit(1);
  if (host.connections.some(c => c.id === "dex")) process.exit(1);
' "$status_body" "$host_body"
runuser -u "$service" -- tee "$conf/config.json" <"$fixture/initial-dex-config" >/dev/null

echo 'Retired xyz-io-ladder.service still enabled/activating/active/masked-active/unknown blocks DEX activation fail-closed'
# A unit in /run can be masked in /etc without unlinking its source. Hold start in ExecStartPre to exercise
# ActiveState=activating before there is a MainPID. No private keys or external connections are involved.
cat >"$prototype" <<'UNIT'
[Unit]
Description=CI Mock Retired XYZ-IO Prototype
[Service]
Type=simple
ExecStartPre=/bin/sh -c 'until test -f /opt/trading-platform/.ci-xyz-ready; do sleep 0.1; done'
ExecStart=/bin/sleep infinity
[Install]
WantedBy=multi-user.target
UNIT
# Observe even a transient enable, restart, health probe or start, without logging installer arguments.
cat >"$fixture/observe-dex" <<'SH'
set -T
trap 'case ${FUNCNAME[0]:-} in probe_dex|healthy_dex|restart_checked_dex) echo "${FUNCNAME[0]}" >>"$CI_DEX_TRACE" ;; esac' DEBUG
SH
mkdir "$fixture/observe-bin"
cat >"$fixture/observe-bin/systemctl" <<'SH'
#!/bin/bash
case "$1" in
  start|restart|enable) if [[ ${!#} == trading-platform-dex || ${!#} == trading-platform-dex.service ]]; then echo "$1" >>"$CI_DEX_TRACE"; fi ;;
  show)
    if [[ " $* " == *" xyz-io-ladder.service "* ]]; then
      case ${CI_UNKNOWN_XYZ:-0} in
        1) exit 1 ;;
        late)
          if [[ -f "$CI_DEX_TRACE.first" ]]; then echo failed >>"$CI_DEX_TRACE.first"; exit 1; fi
          echo queried >"$CI_DEX_TRACE.first" ;;
      esac
    fi ;;
esac
exec /usr/bin/systemctl "$@"
SH
chmod 700 "$fixture/observe-bin/systemctl"
guarded_install() {
  PATH="$fixture/observe-bin:$PATH" BASH_ENV="$fixture/observe-dex" CI_DEX_TRACE="$fixture/dex-activations" install_release "${1:-1}"
}
systemctl daemon-reload
systemctl enable xyz-io-ladder.service
[[ $(systemctl show -p ActiveState --value xyz-io-ladder.service) == inactive ]]
systemctl is-enabled --quiet xyz-io-ladder.service
if guarded_install; then echo 'Accepted enabled retired prototype' >&2; exit 1; fi
grep -Fq '已拒绝启用平台 DEX 价差服务' "$fixture/out"
grep -Fq 'sudo systemctl disable --now xyz-io-ladder.service' "$fixture/out"
assert_dex_off
systemctl disable xyz-io-ladder.service
systemctl start --no-block xyz-io-ladder.service
for _ in {1..50}; do
  [[ $(systemctl show -p ActiveState --value xyz-io-ladder.service) == activating ]] && break
  sleep 0.1
done
[[ $(systemctl show -p ActiveState --value xyz-io-ladder.service) == activating && $(systemctl show -p MainPID --value xyz-io-ladder.service) == 0 ]]
if guarded_install; then echo 'Accepted activating retired prototype' >&2; exit 1; fi
grep -Fq '已拒绝启用平台 DEX 价差服务' "$fixture/out"
assert_dex_off
touch "$app/.ci-xyz-ready"
systemctl start xyz-io-ladder.service
prototype_pid=$(pid xyz-io-ladder.service)
systemctl is-active --quiet xyz-io-ladder.service
if guarded_install; then echo 'Accepted active retired prototype' >&2; exit 1; fi
grep -Fq '已拒绝启用平台 DEX 价差服务' "$fixture/out"
assert_dex_off

echo 'Masking the running prototype without --now must still refuse starting a second DEX writer'
systemctl mask xyz-io-ladder.service
[[ $(systemctl show -p LoadState --value xyz-io-ladder.service) == masked &&
   $(systemctl show -p ActiveState --value xyz-io-ladder.service) == active && -d /proc/$prototype_pid ]]
if guarded_install; then echo 'Accepted masked-while-active retired prototype' >&2; exit 1; fi
grep -Fq '已拒绝启用平台 DEX 价差服务' "$fixture/out"
if CI_UNKNOWN_XYZ=1 guarded_install; then echo 'Accepted unknown prototype state' >&2; exit 1; fi
grep -Fq '无法确认已停产原型 xyz-io-ladder.service' "$fixture/out"
assert_dex_off
[[ ! -e "$fixture/dex-activations" && -d /proc/$prototype_pid && $(systemctl show -p ActiveState --value xyz-io-ladder.service) == active ]]

# Reintroduce the old LoadState guard in a test copy. Stop before activation and require the exact wrong decision.
# shellcheck disable=SC2016
sed -e '/^xyz_ladder_active() {/a\  [[ $(systemctl show -p LoadState --value "$XYZ_LADDER_SERVICE") == loaded ]] || return 1' \
    -e '/^  dex_mode=$(resolve_dex_mode /a\  echo "CI masked prototype selected $dex_mode" >&2; return 1' \
    "$source/deploy/install.sh" >"$fixture/old-load-guard.sh"
[[ $(grep -Fc 'CI masked prototype selected' "$fixture/old-load-guard.sh") == 1 ]]
if bash "$fixture/old-load-guard.sh" --package "$fixture/release-1" >"$fixture/out" 2>&1; then exit 1; fi
grep -Fx 'CI masked prototype selected on' "$fixture/out"
assert_dex_off

echo 'Masking DEX unit preserves /dev/null symlink across upgrades without TP_DEX_EXTERNAL'
systemctl mask "$dex"
bash "$source/deploy/install.sh" --package "$fixture/release-1" >"$fixture/out" 2>&1
[[ -L "$unitdir/$dex.service" && "$(readlink -- "$unitdir/$dex.service")" == /dev/null ]]
[[ $(systemctl show -p UnitFileState --value "$dex") == masked && $(cat "$app/.deployment/dex-mode") == masked ]]
grep -Fq 'DEX 价差服务（已屏蔽，保留 mask）' "$fixture/out"
if grep -q '如需兼容旧版原型' "$fixture/out"; then echo 'Legacy prototype unmask hint still printed' >&2; exit 1; fi
if grep -Eq 'TP_DEX_EXTERNAL|--dex-socket' "$unitdir/$service.service"; then echo 'Masked DEX left TP_DEX_EXTERNAL or --dex-socket' >&2; exit 1; fi

systemctl unmask "$dex"
systemctl stop xyz-io-ladder.service
[[ $(systemctl show -p LoadState --value xyz-io-ladder.service) == masked &&
   $(systemctl show -p ActiveState --value xyz-io-ladder.service) == inactive && $(systemctl show -p MainPID --value xyz-io-ladder.service) == 0 ]]
install_release 1
[[ $(cat "$app/.deployment/dex-mode") == on && $(cat "$app/.dex-db") == dex ]]
systemctl is-active --quiet "$dex"
systemctl is-enabled --quiet "$dex"
dex_probe "$app/dex"
systemctl unmask xyz-io-ladder.service
rm -f "$prototype" "$app/.ci-xyz-ready"
systemctl daemon-reload

echo 'A persistent prototype query failure after executor activation must roll back cleanly with DEX off'
original_release=$(readlink "$app/current")
original_executor=$(readlink "$app/executor")
cp "$source/src/service/main.ts" "$fixture/before-late-failure"
printf '\n// changed executor for the late failure test\n' >>"$source/src/service/main.ts"
build 95
mv "$fixture/before-late-failure" "$source/src/service/main.ts"
if CI_UNKNOWN_XYZ=late guarded_install 95; then echo 'Accepted late loss of prototype state' >&2; exit 1; fi
[[ $(grep -Fxc failed "$fixture/dex-activations.first") == 2 && ! -e "$fixture/dex-activations" ]]
grep -Fq '已回退到 v99.1.1，平台 DEX 已停用' "$fixture/out"
[[ $(readlink "$app/current") == "$original_release" && $(cat "$app/.deployment/current") == "$original_release" &&
   $(readlink "/proc/$(pid "$service")/cwd") == "$original_executor" ]]
assert_dex_off
login
assert_page v99.1.1

install_release 1
[[ $(cat "$app/.deployment/dex-mode") == on && $(cat "$app/.dex-db") == dex ]]
systemctl is-active --quiet "$dex"
systemctl is-enabled --quiet "$dex"
dex_probe "$app/dex"
executor_pid=$(pid "$service")
fi

if runs components; then
echo 'Changing public subscriptions and historical/depth readers refreshes only the market generation and its reported identity'
for reader in monitor/perpetual-feed.ts vendor/perpetual-exchanges.mjs vendor/perpetual-price-reader.mjs; do
  printf '\n// simulated public market reader upgrade\n' >>"$source/src/$reader"
done
build 13
install_release 13
[[ $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" && $(pid "$market") != "$market_pid" ]]
market_probe "$app/market"
market_funding_probe
[[ -f "$first_market/src/market/probe.ts" ]]
if market_probe "$first_market" 2>/dev/null; then echo 'A market probe accepted a different running build' >&2; exit 1; fi
assert_page v99.1.13

echo 'A broken market-only package restores the previous market and preserves both non-market PIDs'
cp "$source/src/market/main.ts" "$fixture/good-market"
sed -i '1i if (import.meta.main) throw new Error("模拟行情服务启动失败");' "$source/src/market/main.ts"
build 14
dex_before=$(pid "$dex")
[[ ! -e "$dex_conf/keys.env" ]]
printf '2345678\n\n\n' | expect_unhealthy_release 14 market '模拟行情服务启动失败' --set-dex-keys --dex-keys-stdin
grep -q '已回退到 v99.1.13 并确认运行正常' "$fixture/out"
[[ $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" ]]
[[ ! -e "$dex_conf/keys.env" && $(pid "$dex") != "$dex_before" ]]
if tr '\0' '\n' <"/proc/$(pid "$dex")/environ" | grep -q '^TP_DEX_KEYS='; then echo 'Rollback retained the candidate accounts' >&2; exit 1; fi
market_probe "$app/market"
market_funding_probe
assert_page v99.1.13
cp "$fixture/good-market" "$source/src/market/main.ts"
market_pid=$(pid "$market")

echo 'A broken DEX-only package restores the previous DEX generation and keeps the database with it'
cp "$source/src/dex/main.ts" "$fixture/good-dex"
sed -i '1i if (import.meta.main) throw new Error("模拟 DEX 价差服务启动失败");' "$source/src/dex/main.ts"
build 15
expect_unhealthy_release 15 dex '模拟 DEX 价差服务启动失败'
grep -q '已回退到 v99.1.13 并确认运行正常' "$fixture/out"
[[ $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" && $(pid "$market") == "$market_pid" ]]
[[ $(cat "$app/.dex-db") == dex ]]
dex_probe "$app/dex"
assert_page v99.1.13
cp "$fixture/good-dex" "$source/src/dex/main.ts"
echo 'A configured instance repairs metadata-only drift; a legacy unit works without certifying delivery'
printf '4567890\n\n\n' | bash "$source/deploy/install.sh" --package "$fixture/release-13" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
dex_before=$(pid "$dex"); key_identity=$(stat -c '%i:%z' "$dex_conf/keys.env")
chmod 600 "$dex_conf/keys.env"
[[ $(stat -c '%i:%z' "$dex_conf/keys.env") != "$key_identity" ]]
install_release 13
dex_now=$(pid "$dex")
[[ $dex_now != "$dex_before" && $(pid "$control") == "$control_pid" && $(pid "$service") == "$executor_pid" ]]
install_release 13
[[ $(pid "$dex") == "$dex_now" ]]
cp -- "$source/deploy/$dex.service" "$fixture/modern-dex.service"
sed -i '/^EnvironmentFile=.*\/keys\.env$/d; s/ --keys-file [^ ]*\/keys\.env$//' "$source/deploy/$dex.service"
build 93
install_release 93
dex_legacy=$(pid "$dex")
[[ -s "$dex_conf/keys.env" && ! -e "$app/.dex-loaded-generation" && $dex_legacy != "$dex_now" ]]
if tr '\0' '\n' <"/proc/$dex_legacy/environ" | grep -q '^TP_DEX_KEYS='; then echo 'Old unit received unsupported account data' >&2; exit 1; fi
install_release 93
[[ $(pid "$dex") == "$dex_legacy" ]]
cp -- "$fixture/modern-dex.service" "$source/deploy/$dex.service"
install_release 13
cmp -s "$dex_conf/keys.env" <(tr '\0' '\n' <"/proc/$(pid "$dex")/environ" | grep '^TP_DEX_KEYS=')
bash "$source/deploy/install.sh" --package "$fixture/release-13" --unset-dex-keys >"$fixture/out" 2>&1
echo 'Config-only runs refuse a stale current link and leave running systemd services untouched'
rel_b=$(cat "$app/.deployment/current")
[[ "$rel_b" != "$first_market" && -d "$first_market" ]]
exec_pid_b=$(pid "$service"); ctrl_pid_b=$(pid "$control"); mkt_pid_b=$(pid "$market"); dex_pid_b=$(pid "$dex")
ln -sfn "$first_market" "$app/current"
if TP_RELEASE_BASE=https://127.0.0.1:9/none bash "$source/deploy/install.sh" --watch-off >"$fixture/out" 2>&1; then
  echo 'Stale current accepted by --watch-off' >&2; exit 1
fi
grep -Fq '不一致' "$fixture/out"
if printf 'stale-pw-check\n' | TP_RELEASE_BASE=https://127.0.0.1:9/none bash "$source/deploy/install.sh" --set-password --password-stdin >"$fixture/out" 2>&1; then
  echo 'Stale current accepted by --set-password' >&2; exit 1
fi
grep -Fq '不一致' "$fixture/out"
if printf '1234567\n\n\n' | TP_RELEASE_BASE=https://127.0.0.1:9/none bash "$source/deploy/install.sh" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1; then
  echo 'Stale current accepted by --set-dex-keys' >&2; exit 1
fi
grep -Fq '不一致' "$fixture/out"
[[ $(cat "$app/.deployment/current") == "$rel_b" && $(readlink "$app/market") == "$rel_b" && ! -e "$conf/login-password" && ! -e "$dex_conf/keys.env" ]]
[[ $(pid "$service") == "$exec_pid_b" && $(pid "$control") == "$ctrl_pid_b" && $(pid "$market") == "$mkt_pid_b" && $(pid "$dex") == "$dex_pid_b" ]]
[[ $(readlink "/proc/$mkt_pid_b/cwd") == "$rel_b" ]]
market_probe "$app/market"
ln -sfn "$rel_b" "$app/current"
fi

if runs execution; then
echo 'An update-helper-only package leaves both live process generations unchanged'
printf '\n// simulated root helper update\n' >>"$source/src/service/update-helper.ts"
build 11
install_release 11
[[ $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" && $(pid "$market") == "$market_pid" ]]
assert_page v99.1.11

echo 'Control code changes restart only the browser service; a repeat is a healthy no-op'
printf '\nif (import.meta.main) console.info("模拟控制面升级");\n' >>"$source/src/control/main.ts"
build 6
install_release 6
[[ $(pid "$service") == "$executor_pid" && $(pid "$control") != "$control_pid" ]]
control_pid=$(pid "$control")
assert_page v99.1.6
install_release 6
[[ $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" ]]
grep -q '无变化' "$fixture/out"

echo 'A control activation that exits keeps the execution PID and restores the known-good page and control code'
printf '%s\n\n%s\n' 3456789 0x00000000000000000000000000000000000E0E0E |
  bash "$source/deploy/install.sh" --package "$fixture/release-6" --set-dex-keys --dex-keys-stdin >"$fixture/out" 2>&1
cp -p "$dex_conf/keys.env" "$fixture/pre-control-keys"
dex_before=$(pid "$dex")
journalctl --sync
dex_cursor=$(journalctl -q -u "$dex" -n 1 --show-cursor --no-pager -o cat | sed -n 's/^-- cursor: //p')
[[ -n "$dex_cursor" ]]
cp "$source/src/control/main.ts" "$fixture/good-control"
sed -i '1i if (import.meta.main) throw new Error("模拟控制面启动失败");' "$source/src/control/main.ts"
build 7
expect_unhealthy_release 7 control '模拟控制面启动失败' --unset-dex-keys
grep -q '已回退到 v99.1.6 并确认运行正常' "$fixture/out"
[[ $(pid "$service") == "$executor_pid" ]]
dex_after=$(pid "$dex")
[[ "$dex_after" != "$dex_before" && $(stat -c '%u:%g:%a' "$dex_conf/keys.env") == "$(stat -c '%u:%g:%a' "$fixture/pre-control-keys")" ]]
cmp -s "$fixture/pre-control-keys" "$dex_conf/keys.env"
cmp -s "$dex_conf/keys.env" <(tr '\0' '\n' <"/proc/$dex_after/environ" | grep '^TP_DEX_KEYS=')
journalctl --sync
[[ $(journalctl -q -u "$dex" --after-cursor="$dex_cursor" --grep '^DEX 价差服务已就绪$' --no-pager -o cat | wc -l) == 2 ]]
journalctl -q -u "$dex" "_PID=$dex_after" --no-pager -o cat | grep -Fq '场所账户：已取到 2 个场所'
dex_probe "$app/dex"
bash "$source/deploy/install.sh" --package "$fixture/release-6" --unset-dex-keys >"$fixture/out" 2>&1
assert_page v99.1.6
control_pid=$(pid "$control")
cp "$fixture/good-control" "$source/src/control/main.ts"

echo 'An executor-only upgrade restarts one writer, keeps the control PID and preserves stored sessions'
printf '\nif (import.meta.main && !process.argv.includes("--check-config")) console.info("模拟执行面升级");\n' >>"$source/src/service/main.ts"
build 8
if [[ $scenario == execution ]]; then
  original_database=$(stat -c '%d:%i' "$data/executor-live.sqlite")
  # An inert task in the real state database must survive both the restart and the forced rollback.
  runuser -u "$service" -- node -e '
    const db = new (require("node:sqlite").DatabaseSync)(process.argv[1]);
    db.exec("PRAGMA busy_timeout=5000; CREATE TABLE ci_pending(id TEXT PRIMARY KEY, status TEXT)");
    db.prepare("INSERT INTO ci_pending VALUES (?, ?)").run("custom-site", "pending"); db.close();' "$data/executor-live.sqlite"
  page_install 8 "$fixture/release-8/install.sh" 'done'
else install_release 8; fi
[[ $(pid "$service") != "$executor_pid" && $(pid "$control") == "$control_pid" ]]
executor_pid=$(pid "$service")
assert_page v99.1.8

echo 'Failed execution code rolls back in order and still serves the last good release'
sed -i '1i if (import.meta.main && !process.argv.includes("--check-config")) throw new Error("模拟执行面启动失败");' "$source/src/service/main.ts"
build 9
expect_unhealthy_release 9 executor '模拟执行面启动失败'
grep -q '已回退到 v99.1.8 并确认运行正常' "$fixture/out"
[[ $(pid "$service") != "$executor_pid" && $(pid "$control") == "$control_pid" ]]
assert_page v99.1.8
fi

if runs port; then
echo 'Changing the public port updates both effective configurations and repeated installation can repair a stopped unit'
public_port=14720
node -e 'const fs = require("fs"), file = process.argv[1], c = JSON.parse(fs.readFileSync(file)); c.port=Number(process.argv[2]); fs.writeFileSync(file, JSON.stringify(c));' "$conf/config.json" "$public_port"
cp "$app/executor/src/service/main.ts" "$source/src/service/main.ts"
sed -i '1i if (import.meta.main) throw new Error("模拟新端口下控制面启动失败");' "$source/src/control/main.ts"
build 10
expect_unhealthy_release 10 control '模拟新端口下控制面启动失败'
grep -q '已回退到 v99.1.8 并确认运行正常' "$fixture/out"
login
assert_page v99.1.8
if curl --noproxy '*' -s --max-time 1 -o /dev/null http://127.0.0.1:4720/api/ready; then echo 'Rollback left the old port listening' >&2; exit 1; fi
write_environment fixture-market-key
install_release 8
login
assert_page v99.1.8
echo 'An execution-owned config cannot transfer reserved or other root-owned files, even on a failed install'
cp -p -- "$conf/config.json" "$fixture/config-ownership-before"
cp -- "$conf/secrets.json" "$conf/fixture-private.json"; chmod 600 "$conf/fixture-private.json"
for selected in environment fixture-private.json; do
  original=$(stat -c '%u:%g:%a:%i' "$conf/$selected")
  node -e 'const fs=require("fs"),[file,key]=process.argv.slice(1),c=JSON.parse(fs.readFileSync(file)); c.secretsFile=key; fs.writeFileSync(file,JSON.stringify(c));' "$conf/config.json" "$conf/$selected"
  if install_release 8; then echo 'Untrusted configuration was accepted' >&2; exit 1; fi
  [[ $(stat -c '%u:%g:%a:%i' "$conf/$selected") == "$original" && $(stat -c %U "$conf/config.json") == "$service" ]]
done
cp -p -- "$fixture/config-ownership-before" "$conf/config.json"; rm -- "$conf/fixture-private.json"
control_pid=$(pid "$control")
tr '\0' '\n' <"/proc/$control_pid/environ" >"$fixture/control-env"
grep -qx 'NODE_USE_ENV_PROXY=1' "$fixture/control-env"
tr '\0' '\n' <"/proc/$(pid "$market")/environ" >"$fixture/market-env"
grep -qx 'NODE_USE_ENV_PROXY=1' "$fixture/market-env"
grep -qx 'COINGECKO_DEMO_API_KEY=fixture-market-key' "$fixture/market-env"
if grep -q CI_EXECUTION_ONLY "$fixture/market-env" "$fixture/control-env" || grep -q COINGECKO_DEMO_API_KEY "$fixture/control-env"; then
  echo 'The environment crossed a service boundary' >&2; exit 1
fi
echo 'The real update unit receives proxy settings, and its temporary control probe has a clean environment'
runuser -u "$control" -- touch "$updates/ci-check-probe"
cat >"$fixture/check-helper-env" <<'SH'
#!/bin/sh
test "$NODE_USE_ENV_PROXY" = 1 && test "$NO_PROXY" = 127.0.0.1 &&
  test -z "${CI_EXECUTION_ONLY+x}${COINGECKO_DEMO_API_KEY+x}" && test "$CI_UPDATE_PARENT_ONLY" = fixture
SH
chmod 700 "$fixture/check-helper-env"
mkdir "$unitdir/$service-update.service.d"
cat >"$unitdir/$service-update.service.d/ci-probe.conf" <<UNIT
[Service]
Environment="PATH=$PATH" "TP_WORKBENCH_ENV=$TP_WORKBENCH_ENV" CI_UPDATE_PARENT_ONLY=fixture
ExecStartPre=$fixture/check-helper-env
ExecStartPost=/usr/bin/bash $source/deploy/install.sh --package $fixture/release-8
UNIT
systemctl daemon-reload
systemctl start "$service-update.service"
[[ $(cat "$updates/ci-probe-result") == ok && $(stat -c %U "$updates/ci-probe-result") == "$control" ]]
rm "$unitdir/$service-update.service.d/ci-probe.conf" "$updates/ci-check-probe" "$updates/ci-probe-result"
rmdir "$unitdir/$service-update.service.d"
systemctl daemon-reload
executor_pid=$(pid "$service")
market_pid=$(pid "$market")
sed -i 's/^COINGECKO_DEMO_API_KEY=fixture-market-key$/COINGECKO_DEMO_API_KEY=changed-market-key/' "$conf/environment"
install_release 8
[[ $(pid "$market") != "$market_pid" && $(pid "$service") == "$executor_pid" && $(pid "$control") == "$control_pid" ]]
systemctl stop "$control"
install_release 8
[[ $(pid "$service") == "$executor_pid" && $(pid "$control") != "$control_pid" ]]
assert_page v99.1.8
fi

if runs topology; then
echo 'The genuine v0.131.0 page helper cannot undo a CLI upgrade completed during its download'
# The old helper supplies no TP_APP_DIR. Keep the actual default path and the installer's
# parent checks. Some disposable runners grant the runner write access to /opt itself.
[[ -d /opt && ! -L /opt ]]
read -r opt_uid opt_mode < <(stat -c '%u %a' /opt)
printf 'Legacy update parent /opt uid=%s mode=%s\n' "$opt_uid" "$opt_mode"
if [[ $opt_uid != 0 ]] || (( (8#$opt_mode & 0022) != 0 )); then
  printf '%s %s\n' "$opt_uid" "$opt_mode" >"$fixture/opt-mode"
  chown 0 /opt
  chmod go-w /opt
fi
legacy_update="$fixture/v0.131.0"
download_release "$legacy_update"
mkdir -p "$fixture/legacy-update-code" "$fixture/legacy-update-bin" "$unitdir/$service-update.service.d"
tar -xzf "$legacy_update/trading-platform.tar.gz" -C "$fixture/legacy-update-code" trading-platform/package.json trading-platform/src
build 90
build 91
cat >"$fixture/legacy-update-bin/curl" <<'SH'
#!/usr/bin/env bash
set -eu
for arg in "$@"; do
  case "$arg" in
    */download/v99.1.90/install.sh)
      : >"$TP_CI_FIXTURE/legacy-downloading"
      for ((attempt=0; attempt<1200; attempt++)); do [[ ! -e "$TP_CI_FIXTURE/cli-finished" ]] || break; sleep 0.1; done
      [[ -e "$TP_CI_FIXTURE/cli-finished" ]] || exit 1
      cp -- "$TP_CI_FIXTURE/release-90/install.sh" "${!#}"; exit ;;
    */download/v99.1.90/SHA256SUMS|*/download/v99.1.90/SHA256SUMS.sig|*/download/v99.1.90/trading-platform.tar.gz) cp -- "$TP_CI_FIXTURE/release-90/${arg##*/}" "${!#}"; exit ;;
    */download/v99.1.8/SHA256SUMS|*/download/v99.1.8/SHA256SUMS.sig|*/download/v99.1.8/trading-platform.tar.gz) cp -- "$TP_CI_FIXTURE/release-8/${arg##*/}" "${!#}"; exit ;;
  esac
done
exit 1
SH
chmod 700 "$fixture/legacy-update-bin/curl"
cat >"$unitdir/$service-update.service.d/ci-legacy.conf" <<UNIT
[Service]
Environment="PATH=$fixture/legacy-update-bin:$PATH" "TP_CI_FIXTURE=$fixture"
ExecStart=
ExecStart=$(command -v node) $fixture/legacy-update-code/trading-platform/src/service/update-helper.ts --dir $updates --app-dir $app --data-dir $data --request-uid $(id -u "$control") --request-gid $(id -g "$control")
UNIT
systemctl daemon-reload
runuser -u "$control" -- node -e 'const fs=require("fs"),p=process.argv[1]; fs.writeFileSync(p+".next",JSON.stringify({id:require("crypto").randomUUID(),version:"v99.1.90",at:Date.now()}),{flag:"wx",mode:0o600}); fs.renameSync(p+".next",p);' "$updates/update-request.json"
for ((attempt=0; attempt<200; attempt++)); do [[ ! -e "$fixture/legacy-downloading" ]] || break; sleep 0.1; done
[[ -e "$fixture/legacy-downloading" ]]
install_release 91
: >"$fixture/cli-finished"
for ((attempt=0; attempt<300; attempt++)); do
  if [[ -f "$updates/update-result.json" ]] && grep -Fq '须高于已装版本 v99.1.91' "$updates/update-result.json"; then break; fi
  sleep 0.1
done
node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1])); if(r.phase!=="failed" || r.from!=="v99.1.8" || r.installed!=="v99.1.91" || !r.message.includes("须高于已装版本")) process.exit(1);' "$updates/update-result.json"
assert_page v99.1.91
restore_opt
rm -- "$unitdir/$service-update.service.d/ci-legacy.conf"; rmdir "$unitdir/$service-update.service.d"; systemctl daemon-reload
TP_CI_FIXTURE="$fixture" PATH="$fixture/legacy-update-bin:$PATH" bash "$source/deploy/install.sh" --version v99.1.8 >"$fixture/out" 2>&1
assert_page v99.1.8
echo 'Downgrade frees TCP for the original unit and can migrate forward again'
before_legacy=$(readlink "$app/current")
if bash "$old/install.sh" --version v0.63.0 --upgrade-from v0.62.0 >"$fixture/out" 2>&1; then echo 'Legacy installer ignored the page upgrade condition' >&2; exit 1; fi
grep -Fq -- '--upgrade-from' "$fixture/out"
[[ $(readlink "$app/current") == "$before_legacy" ]]
# Downgrading to v0.63.0-v0.66.0 requires dropping monitor.goldoil (introduced in v0.74.0) when scenario=all ran page_import.
node -e 'const fs=require("fs"),p=process.argv[1],c=JSON.parse(fs.readFileSync(p,"utf8")); if(c.monitor&&Object.hasOwn(c.monitor,"goldoil")){delete c.monitor.goldoil; fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n");}' "$conf/config.json"
bash "$source/deploy/install.sh" --package "$old" >"$fixture/out" 2>&1
[[ ! -e "$unitdir/$control.service" && ! -e "$app/control" && ! -e /run/trading-platform/execution.sock ]]
assert_market_absent
grep -qF "PathChanged=$handoff/update-request.json" "$unitdir/$service-update.path"
grep -qF -- "--dir $handoff --app-dir $app" "$unitdir/$service-update.service"
if systemctl is-active --quiet "$control"; then echo 'Control still running on downgrade' >&2; exit 1; fi
login
assert_page v0.63.0

echo 'Upgrade from the genuine two-process release and downgrade to its original public-data owner'
bash "$dual/install.sh" --package "$dual" >"$fixture/out" 2>&1
login
assert_page v0.64.0
assert_market_absent
seed_dex_db "$service" "$data"
install_release 8
login
assert_page v99.1.8
market_probe "$app/market"
dex_probe "$app/dex"
[[ $(cat "$app/.dex-db") == dex && $(dex_db_rows "$dex" "$dex_state") == 37 ]]
echo 'Removing the market service still succeeds after an unrelated user joins its socket group'
useradd --system --no-user-group --gid "$market-ipc" --no-create-home --shell /usr/sbin/nologin "$extra_user"
bash "$source/deploy/install.sh" --package "$dual" >"$fixture/out" 2>&1
login
assert_page v0.64.0
assert_market_absent
[[ $(dex_db_rows "$service" "$data") == 37 ]]
grep -Fq 'DEX 价差库已交回执行服务' "$fixture/out"
[[ $(id -gn "$extra_user") == "$market-ipc" ]]
userdel "$extra_user"
fi

if runs downgrade; then
echo 'A broken two-process downgrade cannot bring the previous market back with an unsafe socket group'
install_release 8
market_probe "$app/market"
last_good=$(readlink "$app/current")
useradd --system --no-user-group --gid "$market-ipc" --no-create-home --shell /usr/sbin/nologin "$extra_user"
broken_dual="$fixture/broken-dual"
mkdir -p "$broken_dual/source"
tar -xzf "$dual/trading-platform.tar.gz" -C "$broken_dual/source"
# An unsuccessful ExecStartPre fails the real systemctl restart job immediately, before the 90-second health wait.
printf '\n[Service]\nExecStartPre=/bin/false\nRestart=no\n' >>"$broken_dual/source/trading-platform/deploy/$service.service"
tar -C "$broken_dual/source" -cf - trading-platform | gzip -n -1 >"$broken_dual/trading-platform.tar.gz"
ci_sign_release "$broken_dual" "${dual##*/}" trading-platform.tar.gz
if bash "$source/deploy/install.sh" --package "$broken_dual" >"$fixture/out" 2>&1; then echo 'Broken downgrade accepted' >&2; exit 1; fi
systemctl is-failed --quiet "$service"
grep -Fxq 'ExecStartPre=/bin/false' "$unitdir/$service.service"
grep -Fq '上一版本 v99.1.8 的行情账户未通过核验，无法重新启用' "$fixture/out"
[[ $(cat "$app/.deployment/current") == "$last_good" && $(readlink "$app/current") != "$last_good" ]]
assert_market_absent
# The known-good two-process package can recover execution without granting the unrelated UID any new access.
bash "$source/deploy/install.sh" --package "$dual" >"$fixture/out" 2>&1
login
assert_page v0.64.0
assert_market_absent
[[ $(id -gn "$extra_user") == "$market-ipc" ]]
userdel "$extra_user"
fi

if runs reconcile; then
echo 'Reconciling a real old installer which changed current without updating the split deployment record'
split_dir=$(cat "$app/.deployment/current")
[[ $(readlink "$app/current") == "$split_dir" && -S /run/trading-platform/execution.sock ]]
systemctl disable --now "$control"
bash "$old/install.sh" --package "$old" >"$fixture/out" 2>&1
legacy_pid=$(pid "$service")
legacy_dir=$(readlink "$app/current")
[[ "$legacy_dir" != "$split_dir" && $(cat "$app/.deployment/current") == "$split_dir" ]]
sed -i '1i if (import.meta.main && process.argv.includes("--check-config")) throw new Error("模拟配置预检失败");' "$source/src/service/main.ts"
build 12
if install_release 12; then echo 'Broken config check accepted' >&2; exit 1; fi
grep -q '模拟配置预检失败' "$fixture/out"
[[ $(pid "$service") == "$legacy_pid" && $(readlink "$app/current") == "$legacy_dir" && $(cat "$app/.deployment/current") == "$legacy_dir" ]]
assert_page v0.63.0
# Default CrowdSec layout, no real firewall or external services. Existing servers without
# a database must not have a timer. Re-running the installer should discover a later install.
[[ ! -f "$unitdir/$service-crowdsec.timer" ]]
mkdir -m 700 /var/lib/crowdsec
touch "$fixture/created-crowdsec"
mkdir /var/lib/crowdsec/data
observer_dir=/run/trading-platform-crowdsec
db_path=/var/lib/crowdsec/data/crowdsec.db
touch "$db_path"
# Existing custom handoffs, other units and unowned files must survive a platform upgrade.
TP_UPDATE_DIR="$observer_dir" install_release 8
[[ $(stat -c '%U:%G %a' "$observer_dir") == "root:$control 770" && ! -e "$unitdir/$service-crowdsec.timer" ]]
touch "$observer_dir/unrelated"
install_release 8
[[ -f "$observer_dir/unrelated" && $(stat -c '%U:%G %a' "$observer_dir") == "root:$control 770" && ! -e "$unitdir/$service-crowdsec.service" ]]
rm "$observer_dir/unrelated"
rmdir "$observer_dir"
echo '# unrelated' >"$unitdir/$service-crowdsec.service"
install_release 8
[[ $(cat "$unitdir/$service-crowdsec.service") == '# unrelated' && ! -e "$unitdir/$service-crowdsec.timer" ]]
rm "$unitdir/$service-crowdsec.service"
systemctl daemon-reload
# Keep an uncheckpointed write in the actual WAL until the timer reads it.
node --input-type=module - "$fixture" <<'JS' &
import { existsSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
const db = new DatabaseSync('/var/lib/crowdsec/data/crowdsec.db');
db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
 CREATE TABLE bouncers(id INTEGER, name TEXT, type TEXT, revoked INTEGER, last_pull TEXT, created_at TEXT);
 INSERT INTO bouncers VALUES (1,'fixture-private','crowdsec-firewall-bouncer',0,datetime('now'),datetime('now','-1 hour'));
 CREATE TABLE metrics(generated_by TEXT, generated_type TEXT, received_at TEXT, payload TEXT);
 CREATE TABLE alerts(id INTEGER PRIMARY KEY, scenario TEXT, simulated INTEGER, created_at TEXT, source_scope TEXT,
   source_value TEXT, source_ip TEXT, source_range TEXT, events_count INTEGER, source_as_name TEXT, source_as_number TEXT,
   source_country TEXT, started_at TEXT, stopped_at TEXT, message TEXT, kind TEXT);
 INSERT INTO alerts VALUES(1,'crowdsecurity/ssh-bf',0,datetime('now','-5 minutes'),'Ip','192.0.2.47','192.0.2.47',NULL,
   6,'Example Network','64500','US',datetime('now','-6 minutes'),datetime('now','-5 minutes'),'fixture-secret','crowdsec');
 CREATE TABLE decisions(id INTEGER PRIMARY KEY, simulated INTEGER, origin TEXT, type TEXT, scope TEXT, value TEXT,
   scenario TEXT, created_at TEXT, until TEXT, alert_decisions INTEGER);
 INSERT INTO decisions VALUES(2,0,'crowdsec','ban','Ip','192.0.2.47','crowdsecurity/ssh-bf',datetime('now','-5 minutes'),
   datetime('now','+2 hours'),1);`);
db.prepare("INSERT INTO metrics VALUES ('fixture-private','RC',datetime('now'),?)").run(JSON.stringify({
  type: 'crowdsec-firewall-bouncer',
  metrics: [{ meta: { utc_now_timestamp: Math.floor(Date.now()/1000) },
    items: [{ name:'dropped', unit:'packet', value:42, labels:{origin:'crowdsec',ip_type:'ipv4'} }] }]
}));
const dir = process.argv[2];
writeFileSync(dir + '/wal-ready', '');
const deadline = Date.now() + 90000;
while (existsSync(dir) && !existsSync(dir + '/wal-done') && Date.now() < deadline) await delay(100);
// The following tests have no writer holding WAL sidecars open on the read-only mount.
db.exec('PRAGMA busy_timeout=2000; PRAGMA journal_mode=DELETE');
db.close();
JS
wal_pid=$!
for ((i=0; i<50; i++)); do [[ ! -e "$fixture/wal-ready" ]] || break; sleep 0.1; done
[[ -s "$db_path-wal" && -e "$fixture/wal-ready" ]]
install_release 8
login
assert_page v99.1.8
systemctl is-active --quiet "$service-crowdsec.timer"
snapshot="$observer_dir/stats.json"
for ((i=0; i<150; i++)); do [[ ! -e "$snapshot" ]] || break; sleep 0.1; done
grep -Fq '"packets":42' "$snapshot" || { journalctl -u "$service-crowdsec.service" --no-pager -n 20; exit 1; }
[[ -s "$db_path-wal" ]]
touch "$fixture/wal-done"
wait "$wal_pid"
[[ $(stat -c '%U:%G %a' "$snapshot") == "root:$service 640" ]]
if runuser -u "$service" -- test -w "$snapshot" || runuser -u "$service" -- test -r /var/lib/crowdsec/data/crowdsec.db ||
   runuser -u "$control" -- test -r "$snapshot"; then echo 'CrowdSec isolation failure' >&2; exit 1; fi
body=$(curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" "$(url /api/crowdsec)")
[[ "$body" == *'"packets":42'* && "$body" != *fixture-private* ]]
[[ "$body" == *'"address":"192.0.2.47"'* && "$body" == *'"decisionId":2'* && "$body" == *'"events":6'* &&
   "$body" == *'"alertId":1'* && "$body" != *fixture-secret* ]]
# A live timer must not reclaim a directory that changed owner between installations.
chgrp "$control" "$observer_dir"
chmod 0770 "$observer_dir"
touch "$observer_dir/unrelated"
install_release 8
if systemctl is-active --quiet "$service-crowdsec.timer" || systemctl is-enabled --quiet "$service-crowdsec.timer"; then
  echo 'Observer still armed on repurposed directory' >&2; exit 1
fi
[[ $(stat -c '%U:%G %a' "$observer_dir") == "root:$control 770" && -f "$observer_dir/unrelated" ]]
chgrp "$service" "$observer_dir"
chmod 0750 "$observer_dir"
install_release 8
systemctl is-active --quiet "$service-crowdsec.timer"

echo 'Masked crowdsec timer and update path keep /dev/null symlinks across upgrades'
rm -f "$unitdir/$service-crowdsec.timer" "$unitdir/$service-update.path"
systemctl daemon-reload
systemctl mask "$service-crowdsec.timer" "$service-update.path"
install_release 8
[[ -L "$unitdir/$service-crowdsec.timer" && "$(readlink -- "$unitdir/$service-crowdsec.timer")" == /dev/null ]]
[[ -L "$unitdir/$service-update.path" && "$(readlink -- "$unitdir/$service-update.path")" == /dev/null ]]
[[ ! -e "$app/.update-helper" ]]
systemctl unmask "$service-crowdsec.timer" "$service-update.path"
install_release 8
systemctl is-active --quiet "$service-crowdsec.timer"
systemctl is-active --quiet "$service-update.path"
[[ -f "$app/.update-helper" ]]
login
# Reject a linked source, retain the good sample, and report a failed first read without leaking details.
systemctl stop "$service-crowdsec.timer"
systemctl stop "$service-crowdsec.service"
if TP_UPDATE_DIR="$observer_dir/subdir" install_release 8; then echo 'Observer directory reassigned' >&2; exit 1; fi
grep -q '与已启用的拦截统计目录重叠' "$fixture/out"
[[ ! -e "$observer_dir/subdir" ]]
chmod 0600 "$unitdir/$service-crowdsec.service"
if TP_IMPORT_DIR="$observer_dir" install_release 8; then echo 'Observer directory taken over after mode drift' >&2; exit 1; fi
grep -q '与已启用的拦截统计目录重叠' "$fixture/out"
[[ $(stat -c '%U:%G %a' "$observer_dir") == "root:$service 750" && $(stat -c %a "$unitdir/$service-crowdsec.service") == 600 ]]
chmod 0644 "$unitdir/$service-crowdsec.service"
mv "$db_path" "$db_path.saved"
ln -s "$db_path.saved" "$db_path"
if systemctl start "$service-crowdsec.service"; then echo 'Accepted linked CrowdSec database' >&2; exit 1; fi
grep -Fq '"packets":42' "$snapshot"
mv "$snapshot" "$fixture/crowdsec-snapshot"
if systemctl start "$service-crowdsec.service"; then exit 1; fi
body=$(curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" "$(url /api/crowdsec)")
[[ "$body" == *'"state":"error"'* && "$body" == *'"snapshot":null'* ]]
mv -Tf "$db_path.saved" "$db_path"
systemctl reset-failed "$service-crowdsec.service"
systemctl start "$service-crowdsec.service"
grep -Fq '"packets":42' "$snapshot"
echo 'Roll back to the last two-process release and upgrade to the independent market again'
bash "$source/deploy/install.sh" --package "$previous" >"$fixture/out" 2>&1
[[ ! -e "$unitdir/$service-crowdsec.timer" && ! -e "$unitdir/$service-crowdsec.service" && ! -e "$snapshot" ]]
[[ -f "$observer_dir/unrelated" ]]
rm "$observer_dir/unrelated"
rmdir "$observer_dir"
login
assert_page v0.66.0
assert_market_absent
install_release 8
login
assert_page v99.1.8
market_probe "$app/market"
fi

if runs dex-handoff; then
  # shellcheck source=deploy/test-dex-handoff.sh
  (source "$root/deploy/test-dex-handoff.sh")
fi

if runs downgrade; then
  echo 'The installer carries Var Retry-After from a dead market into v0.166.2 before its executor starts'
  legacy_var="$fixture/v0.166.2"
  download_release "$legacy_var"
  install_release 8
  cooldown=var-screener-retry-at
  expected_var="$app/.ci-var-retry-at"
  cat >"$app/ci-var-before-start.mjs" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
if (readFileSync('VERSION', 'utf8').startsWith('v0.166.2 ')) {
  const [expected, state] = process.argv.slice(2);
  const saved = readFileSync(join(state, 'var-screener-retry-at'), 'utf8');
  assert.equal(saved, readFileSync(expected, 'utf8'));
  assert.ok(Number(saved) > Date.now(), 'the executor must start before the deadline');
}
JS
  printf '[Service]\nExecStartPre=%s %s %s %s\n' "$(command -v node)" "$app/ci-var-before-start.mjs" "$expected_var" "$data" \
    >"$unitdir/$service.service.d/ci-var-retry.conf"
  systemctl daemon-reload
  runuser -u "$service" -- rm -f -- "$data/$cooldown" "$data/$cooldown-handoff"
  node -p 'Date.now() + 115_000' >"$expected_var"
  runuser -u "$market" -- node --input-type=module - "$app/market/src/var-screener/cooldown.ts" "$market_state" "$expected_var" <<'JS'
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const [path, directory, expected] = process.argv.slice(2);
const { openStatsCooldown } = await import(pathToFileURL(path).href);
openStatsCooldown(directory, Date.now).save(Number(readFileSync(expected, 'utf8')));
JS
  [[ ! -e "$data/$cooldown" ]] && cmp -s "$expected_var" "$market_state/$cooldown"
  systemctl kill --signal=SIGKILL "$market"
  systemctl stop "$market"
  bash "$source/deploy/install.sh" --package "$legacy_var" >"$fixture/out" 2>&1
  cmp -s "$expected_var" "$data/$cooldown"
  [[ $(stat -c '%U:%a' "$data/$cooldown") == "$service:600" ]]

  echo 'An unhealthy market candidate also delivers its unsent deadline during automatic rollback'
  cp -- "$source/src/market/main.ts" "$fixture/before-var-fault"
  cat >"$source/src/market/main.ts" <<'JS'
import { readFileSync, writeSync } from 'node:fs';
import { openStatsCooldown } from '../var-screener/cooldown.ts';
if (import.meta.main) {
  const deadline = Number(readFileSync('/opt/trading-platform/.ci-var-retry-at', 'utf8'));
  openStatsCooldown(process.env.STATE_DIRECTORY, Date.now).save(deadline);
  writeSync(2, 'Error: Var 限流期限保存后被中止\n');
  process.kill(process.pid, 'SIGKILL');
}
JS
  build 94
  cp -- "$fixture/before-var-fault" "$source/src/market/main.ts"
  runuser -u "$service" -- rm -f -- "$data/$cooldown"
  node -p 'Date.now() + 118_000' >"$expected_var"
  expect_unhealthy_release 94 market 'Var 限流期限保存后被中止'
  grep -Fq '已回退到 v0.166.2 并确认运行正常' "$fixture/out"
  cmp -s "$expected_var" "$data/$cooldown"
  cmp -s "$expected_var" "$market_state/$cooldown"
fi

if runs port; then
  echo 'A password change empties the token store between execution generations'
  login
  issue_fixture_token() {
    (umask 077; : >"$fixture/$1.header")
    curl --noproxy '*' -fsS --max-time 3 -b "$fixture/cookie" -H 'x-pa-executor: 1' -H 'Content-Type: application/json' \
      -d '{"name":"systemd-fixture","scopes":["system"]}' "$(url /api/read-token/generate)" |
      node --input-type=module -e 'let s=""; for await (const c of process.stdin) s+=c; const t=JSON.parse(s).token; if (!/^tpr_[\w-]{43}$/.test(t)) process.exit(1); console.log("Authorization: Bearer "+t)' >"$fixture/$1.header"
  }
  readonly_status() { curl --noproxy '*' -sS --max-time 3 --header "@$fixture/$1.header" -o /dev/null -w '%{http_code}' "$(url /api/read-token/self)"; }
  issue_fixture_token before
  [[ $(readonly_status before) == 200 ]]
  mkdir -p "$unitdir/$service.service.d"
  cat >"$unitdir/$service.service.d/90-ci-password.conf" <<UNIT
[Service]
ExecStopPost=/bin/sh -ec 'echo fixture > "$data/read-token.json"'
ExecStartPre=/usr/bin/test ! -e $data/read-token.json
UNIT
  systemctl daemon-reload
  printf 'fixture-password-only\n' | bash "$source/deploy/install.sh" --set-password --password-stdin >"$fixture/out" 2>&1
  [[ $(readonly_status before) == 401 && ! -e $data/read-token.json && ! -e $app/.revoking-read-tokens ]]
  rm -- "$unitdir/$service.service.d/90-ci-password.conf"
  systemctl daemon-reload
  curl --noproxy '*' -fsS --max-time 3 -c "$fixture/cookie" -o /dev/null -d 'password=fixture-password-only' "$(url /login)"
  issue_fixture_token after
  [[ $(readonly_status after) == 200 ]]
  systemctl restart "$service"
  for _ in {1..60}; do if [[ $(readonly_status after) == 200 ]]; then break; fi; sleep 0.5; done
  [[ $(readonly_status after) == 200 && $(readonly_status before) == 401 ]]

  # Clear every ExecStartPre as an old override can do. The real ExecStart guard must block both candidate and fallback.
  # A default ACL on the deployment and configuration directories must still permit restoring a private 0600 manifest.
  getfacl --absolute-names "$app" "$conf" >"$fixture/password-dirs.acl"
  setfacl -m d:u::rwx,d:g::r-x,d:o::--- "$app" "$conf"
  saved_password=$(sha256sum -- "$conf/login-password")
  cat >"$unitdir/$service.service.d/99-ci-password-missing.conf" <<UNIT
[Service]
Restart=no
ExecStartPre=
ExecStartPre=/bin/sh -ec 'echo attempt >> "$data/ci-password-starts"'
ExecStopPost=/bin/sh -ec 'echo fixture > "$data/read-token.json"'
UNIT
  systemctl daemon-reload
  if printf 'fixture-password-second\n' | bash "$source/deploy/install.sh" --set-password --password-stdin >"$fixture/out" 2>&1; then exit 1; fi
  grep -Fq '已恢复设置密码前的配置文件' "$fixture/out"
  [[ $(sha256sum -- "$conf/login-password") == "$saved_password" && $(stat -c %a "$conf/login-password") == 600 ]]
  [[ $(wc -l <"$data/ci-password-starts") == 2 && -f $app/.revoking-read-tokens && -f $data/.read-token-start-pending ]]
  [[ $(systemctl show -p MainPID --value "$service") == 0 && $(systemctl show -p ActiveState --value "$service") == inactive ]]
  [[ $(readonly_status after || true) != 200 ]]
  setfacl --restore="$fixture/password-dirs.acl"
  rm -- "$unitdir/$service.service.d/99-ci-password-missing.conf"
  systemctl daemon-reload
  bash "$source/deploy/install.sh" >"$fixture/out" 2>&1
  [[ $(readonly_status after) == 401 && ! -e $app/.revoking-read-tokens && ! -e $data/.read-token-start-pending ]]
  curl --noproxy '*' -fsS --max-time 3 -c "$fixture/cookie" -o /dev/null -d 'password=fixture-password-only' "$(url /login)"
  issue_fixture_token recovered
  [[ $(readonly_status recovered) == 200 ]]
fi

printf 'Real systemd acceptance passed (%s).\n' "$scenario"
