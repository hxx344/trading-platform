#!/usr/bin/env bash
# Real systemd acceptance for install-watch.sh on an explicitly disposable Linux runner.
# 来源：project-aggregation 的 deploy/test-main-watch-systemd.sh（提交 7745181）；心跳由 main_watch.py --sender 单次推送代替
# 工作台的推送端安装，另加从发布文件引导安装的检查。平台自己的推送与接收端的互通在 test/watch.test.ts。
# shellcheck disable=SC2015
set -Eeuo pipefail
scenario=${1:-all}
if (( $# > 1 )) || [[ ! $scenario =~ ^(all|fresh|upgrade)$ ]]; then
  printf '用法：%s [all|fresh|upgrade]\n' "$0" >&2; exit 2
fi
runs() { [[ $scenario == all || $scenario == "$1" ]]; }
[[ ${TP_WATCH_DISPOSABLE_CI:-0} == 1 && ${GITHUB_ACTIONS:-false} == true && $(uname -s) == Linux && $EUID == 0 ]] || {
  echo 'Requires TP_WATCH_DISPOSABLE_CI=1 GITHUB_ACTIONS=true on a disposable Linux root runner.' >&2; exit 1;
}
[[ $(cat /proc/1/comm) == systemd ]] || { echo 'A real systemd PID 1 is required.' >&2; exit 1; }
repository=$(cd -- "$(dirname -- "$0")/.." && pwd -P)
service=main-watch
units=(main-watch.service main-watch.timer main-watch-heartbeat.service)
override=/run/systemd/system/main-watch-heartbeat.service.d/ci-listen.conf
timer_override=/run/systemd/system/main-watch.timer.d/ci-repair.conf
for path in "$override" "$timer_override"; do [[ ! -e $path && ! -L $path ]] || exit 1; done
for target in /opt/main-watch /etc/main-watch /var/lib/main-watch "${units[@]/#//etc/systemd/system/}" /usr/local/bin/main-watch; do
  [[ ! -e $target && ! -L $target ]] || { echo "Refusing to replace an existing fixture target: $target" >&2; exit 1; }
done
! id "$service" >/dev/null 2>&1 || { echo 'Service account already exists.' >&2; exit 1; }
umask 022
fixture=$(mktemp -d /opt/main-watch-ci-XXXXXXXX)
server_pid='' release_pid=''
cleanup() {
  result=$?
  trap - EXIT
  if ((result)); then journalctl -u main-watch.service -u main-watch-heartbeat.service -u main-watch.timer --no-pager -n 60 || true; fi
  [[ -z $server_pid ]] || kill "$server_pid" 2>/dev/null || true
  [[ -z $release_pid ]] || kill "$release_pid" 2>/dev/null || true
  rm -f -- "$override" "$timer_override"
  systemctl disable --now main-watch.timer main-watch-heartbeat.service >/dev/null 2>&1 || true
  rm -f "${units[@]/#//etc/systemd/system/}" /usr/local/bin/main-watch
  rm -rf /opt/main-watch /etc/main-watch /var/lib/main-watch /var/lib/private/main-watch
  systemctl daemon-reload || true
  userdel "$service" >/dev/null 2>&1 || true
  groupdel "$service" >/dev/null 2>&1 || true
  [[ $fixture == /opt/main-watch-ci-* && -d $fixture && ! -L $fixture ]] && rm -rf -- "$fixture"
  exit "$result"
}
trap cleanup EXIT
chmod 755 "$fixture"
mkdir "$fixture/source"
git -c safe.directory="$repository" -C "$repository" archive HEAD deploy/install-watch.sh deploy/main-watch deploy/ci-sign-fixture.sh | \
  tar -x -C "$fixture/source" --no-same-owner
chmod -R go-w,a+rX "$fixture/source"
program="$fixture/source/deploy/main-watch/main_watch.py"

# Loopback stand-ins: /api/ready answers 200, /hook records Feishu posts and fails while the flag file exists.
cat > "$fixture/server.py" <<'PY'
import http.server, json, os, sys
root = sys.argv[1]
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args): pass
    def do_GET(self):
        if self.path == '/ci-receiver':
            self.send_response_only(404); self.send_header('Server', 'main-watch'); self.end_headers(); return
        self.send_response(200 if self.path == '/api/ready' else 503); self.end_headers()
    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        failing = os.path.exists(os.path.join(root, 'fail'))
        if not failing:
            with open(os.path.join(root, 'posts.log'), 'ab') as handle: handle.write(body + b'\n')
        self.send_response(200); self.end_headers()
        self.wfile.write(json.dumps({'code': 19021, 'msg': 'sign match fail'} if failing else {'code': 0}).encode())
server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
with open(os.path.join(root, 'port.next'), 'w') as handle: handle.write(str(server.server_port))
os.replace(os.path.join(root, 'port.next'), os.path.join(root, 'port'))
server.serve_forever()
PY
python3 -I "$fixture/server.py" "$fixture" & server_pid=$!
for _ in {1..50}; do [[ -f $fixture/port ]] && break; sleep 0.1; done
port=$(cat "$fixture/port")
installer=("$fixture/source/deploy/install-watch.sh" --source "$fixture/source")
posts() { [[ -f $fixture/posts.log ]] && wc -l < "$fixture/posts.log" || echo 0; }
free_port() { python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'; }

# Expect a failure whose output names the intended reason, so unrelated errors cannot pass.
fails() { local reason=$1 output; shift; if output=$("$@" 2>&1); then echo "Expected failure: $*" >&2; exit 1; fi
  grep -q -- "$reason" <<< "$output" || { printf 'Unexpected failure reason for %s:\n%s\n' "$*" "$output" >&2; exit 1; }; }

if runs fresh; then
echo '== a rejected first install leaves no service behind'
touch "$fixture/fail"
fails '飞书测试消息发送失败' bash "${installer[@]}" --main "127.0.0.1:$port" --webhook "http://127.0.0.1:$port/hook"
[[ ! -e /opt/main-watch/main_watch.py && ! -e /etc/systemd/system/main-watch.timer && ! -e /etc/main-watch/config && ! -e /usr/local/bin/main-watch ]]
if systemctl is-enabled --quiet main-watch.timer; then echo 'Timer enabled after a rejected install' >&2; exit 1; fi
rm "$fixture/fail"

echo '== first install sends a test message and runs one real round'
bash "${installer[@]}" --main "127.0.0.1:$port" --checks "http://127.0.0.1:$port/down" \
  --webhook "http://127.0.0.1:$port/hook" --secret ci --threshold 1 | tee "$fixture/first.log"
grep -q '监控告警通道正常' "$fixture/posts.log"
grep -q 'sign' "$fixture/posts.log"
grep -q '服务异常' "$fixture/posts.log"  # threshold 1: the real systemd round alerted on /down
systemctl is-enabled --quiet main-watch.timer
systemctl is-active --quiet main-watch.timer
[[ $(stat -c '%U:%G %a' /etc/main-watch/config) == "root:$service 640" ]]
state=$(readlink -f /var/lib/main-watch)/state.json
[[ $(stat -c %U "$state") == "$service" ]]
python3 -I - "$state" "$port" <<'PY'
import json, sys
state = json.load(open(sys.argv[1]))
assert state[f'http://127.0.0.1:{sys.argv[2]}/api/ready']['fails'] == 0, state
assert state[f'http://127.0.0.1:{sys.argv[2]}/down']['alerted'] is True, state
PY
grep -q '失败 http://127.0.0.1:.*/down' "$fixture/first.log"
grep -q '正常 http://127.0.0.1:.*/api/ready' "$fixture/first.log"
mkdir -m 700 "$fixture/root-only"
(cd "$fixture/root-only" && /usr/local/bin/main-watch probe >"$fixture/probe-private.log") || true
grep -q '正常 http://127.0.0.1:.*/api/ready' "$fixture/probe-private.log"
grep -q '失败 http://127.0.0.1:.*/down.*HTTP 503' "$fixture/probe-private.log"

echo '== repeat without arguments is a no-op that keeps configuration'
before=$(posts)
config_before=$(sha256sum /etc/main-watch/config)
bash "${installer[@]}" | tee "$fixture/noop.log"
grep -q '跳过部署' "$fixture/noop.log"
[[ $(posts) == "$before" && $(sha256sum /etc/main-watch/config) == "$config_before" ]]

echo '== restoring an unchanged management command without its executable bit is repaired'
chmod 644 /usr/local/bin/main-watch
bash "${installer[@]}" --test >"$fixture/repair-command.log"
[[ $(stat -c %a /usr/local/bin/main-watch) == 755 && $(sha256sum /etc/main-watch/config) == "$config_before" ]]
grep -q '测试消息已发送' "$fixture/repair-command.log"

echo '== a rejected webhook rolls back configuration and keeps the timer running'
touch "$fixture/fail"
fails '飞书测试消息发送失败' bash "${installer[@]}" --threshold 5
[[ $(sha256sum /etc/main-watch/config) == "$config_before" ]]
systemctl is-active --quiet main-watch.timer
rm "$fixture/fail"

echo '== invalid arguments change nothing'
fails '配置无效' bash "${installer[@]}" --checks 'ftp://nope'
fails '须形如' bash "${installer[@]}" --version 0.47.0
[[ $(sha256sum /etc/main-watch/config) == "$config_before" ]]

echo '== changing only the extra checks keeps the readiness check'
bash "${installer[@]}" --checks "tcp://127.0.0.1:$port"
grep -qx "MAIN=127.0.0.1:$port" /etc/main-watch/config
grep -qx "CHECKS=tcp://127.0.0.1:$port" /etc/main-watch/config
probe=$(/usr/local/bin/main-watch probe)
grep -q "正常 http://127.0.0.1:$port/api/ready" <<< "$probe"

echo '== heartbeat receiver starts and prints the command for the platform'
hb_port=$(free_port)
bash "${installer[@]}" --heartbeat-listen "127.0.0.1:$hb_port" | tee "$fixture/heartbeat.log"
token=$(sed -n 's/^HEARTBEAT_TOKEN=//p' /etc/main-watch/config)
[[ ${#token} -ge 32 ]]
grep -qF -- "install.sh --watch-url http://127.0.0.1:$hb_port/heartbeat --watch-token-stdin" "$fixture/heartbeat.log"
if grep -qF -- "$token" "$fixture/heartbeat.log"; then echo 'Heartbeat token leaked to stdout' >&2; exit 1; fi
systemctl is-enabled --quiet main-watch-heartbeat.service
systemctl is-active --quiet main-watch-heartbeat.service
grep -q "失败 heartbeat://127.0.0.1:$hb_port：尚未收到主服务器心跳" "$fixture/heartbeat.log"
beat=$(readlink -f /var/lib/main-watch)/heartbeat.json
# One signed beat, as the platform pushes it: the token and the readiness address vary per check.
push() { printf 'HEARTBEAT_URL=http://127.0.0.1:%s/heartbeat\nHEARTBEAT_TOKEN=%s\nREADY_URL=http://127.0.0.1:%s%s\n' "$hb_port" "$1" "$port" "$2" > "$fixture/sender"
  python3 -I "$program" --sender --config "$fixture/sender"; }

echo '== the readiness check can be cleared once the heartbeat covers the main server'
bash "${installer[@]}" --main ''
grep -qx 'MAIN=' /etc/main-watch/config
probe=$(/usr/local/bin/main-watch probe || true)  # the heartbeat has not arrived yet, so the probe itself fails
if grep -q '/api/ready' <<< "$probe"; then echo 'Readiness check still present after clearing --main' >&2; exit 1; fi

echo '== a beat signed with the wrong token is refused'
fails '心跳推送被拒绝：HTTP 403' push "$(printf 'w%.0s' {1..40})" /api/ready
[[ ! -e $beat ]]

echo '== a real heartbeat makes the watcher healthy'
push "$token" /api/ready
python3 -I -c 'import json, sys; beat = json.load(open(sys.argv[1])); assert beat["ready"] is True and beat["peer"] == "127.0.0.1", beat' "$beat"
/usr/local/bin/main-watch probe | grep -q "正常 heartbeat://127.0.0.1:$hb_port"

echo '== the heartbeat alert from before the first beat recovers'
systemctl start main-watch.service
grep -q "服务恢复" "$fixture/posts.log"

echo '== an unready platform is reported through the heartbeat'
before=$(posts)
push "$token" /down
python3 -I -c 'import json, sys; beat = json.load(open(sys.argv[1])); assert beat["ready"] is False and "503" in beat["detail"], beat' "$beat"
systemctl start main-watch.service
grep -q '主服务器自检未就绪：HTTP 503' "$fixture/posts.log"
(( $(posts) > before ))

echo '== a hand-edited heartbeat token redeploys the receiver instead of skipping'
bash "${installer[@]}" | tee "$fixture/hand-edit-base.log"
grep -q '跳过部署' "$fixture/hand-edit-base.log"
receiver_started=$(systemctl show --property=ActiveEnterTimestampMonotonic --value main-watch-heartbeat.service)
sleep 1  # 让配置的修改时间晚于接收服务的启动时间
sed -i "s/^HEARTBEAT_TOKEN=.*/HEARTBEAT_TOKEN=$(printf 'h%.0s' {1..40})/" /etc/main-watch/config
[[ $(stat -c '%U:%G %a' /etc/main-watch/config) == "root:$service 640" ]]  # 只有接收服务过旧这一项不一致
bash "${installer[@]}" | tee "$fixture/hand-edit.log"
if grep -q '跳过部署' "$fixture/hand-edit.log"; then echo 'Stale heartbeat receiver was skipped' >&2; exit 1; fi
(( $(systemctl show --property=ActiveEnterTimestampMonotonic --value main-watch-heartbeat.service) > receiver_started ))
bash "${installer[@]}" | tee "$fixture/hand-edit-noop.log"
grep -q '跳过部署' "$fixture/hand-edit-noop.log"

echo '== installing from release files: signed checksums first, then verified and cached files'
# shellcheck source=deploy/ci-sign-fixture.sh
source "$fixture/source/deploy/ci-sign-fixture.sh"
ci_init_signer "$fixture"
release="$fixture/release/latest/download"
mkdir -p "$release"
cp "$fixture/source/deploy/install-watch.sh" "$program" "$release/"
ci_pin_fixture_key "$release/install-watch.sh"
ci_sign_release "$release" v99.1.1 main_watch.py install-watch.sh
release_port=$(free_port)
python3 -I -m http.server "$release_port" --bind 127.0.0.1 --directory "$fixture/release" >/dev/null 2>&1 & release_pid=$!
for _ in {1..50}; do curl -fsS -o /dev/null "http://127.0.0.1:$release_port/latest/download/SHA256SUMS" 2>/dev/null && break; sleep 0.1; done
export MAIN_WATCH_RELEASE_BASE="http://127.0.0.1:$release_port"
bash "$release/install-watch.sh" | tee "$fixture/release.log"
grep -q '下载巡检文件（latest）' "$fixture/release.log"
grep -q '版本 latest:.*跳过部署' "$fixture/release.log"  # the same program and units as the --source install
bash "$release/install-watch.sh" | tee "$fixture/release-cached.log"
grep -q '已缓存，跳过下载' "$fixture/release-cached.log"
[[ $(find /opt/main-watch/sources -mindepth 1 -maxdepth 1 -type d | wc -l) == 1 ]]
mkdir -p "$fixture/release/download/v99.1.2"
cp "$release/"{SHA256SUMS,SHA256SUMS.sig} "$fixture/release/download/v99.1.2/"
fails '清单版本.*不一致' bash "$release/install-watch.sh" --version v99.1.2
sed -i '1s/ v99\.1\.1 / v99.1.2 /' "$release/SHA256SUMS"
fails '签名' bash "$release/install-watch.sh"
cp "$fixture/release/download/v99.1.2/SHA256SUMS" "$release/"
ci_sign_release "$release" v99.1.0 main_watch.py install-watch.sh
fails '低于已验证版本' bash "$release/install-watch.sh"
ci_sign_release "$release" v99.1.1 main_watch.py install-watch.sh
printf '\n# changed after the checksum list was made\n' >> "$release/main_watch.py"
rm -rf /opt/main-watch/sources/*
fails 'SHA-256 与校验清单不一致' bash "$release/install-watch.sh"
[[ -z $(find /opt/main-watch/sources -mindepth 1 -maxdepth 1) ]]
ci_sign_release "$release" v99.1.1 install-watch.sh
fails '没有副服务器巡检文件' bash "$release/install-watch.sh"
fails '测试模式不能以 root 运行' env TP_TEST_MODE=1 \
  MAIN_WATCH_ROOT="$fixture/test-mode/root" MAIN_WATCH_ETC="$fixture/test-mode/etc" \
  MAIN_WATCH_SYSTEMD_DIR="$fixture/test-mode/systemd" MAIN_WATCH_BIN="$fixture/test-mode/main-watch" \
  bash "$release/install-watch.sh" --version v99.1.1
[[ ! -e "$fixture/test-mode" ]]
unset MAIN_WATCH_RELEASE_BASE
cmp -s "$program" /opt/main-watch/main_watch.py

echo '== disabling heartbeat stops the receiver'
bash "${installer[@]}" --heartbeat-listen '' --checks "http://127.0.0.1:$port/api/ready"
if systemctl is-active --quiet main-watch-heartbeat.service || systemctl is-enabled --quiet main-watch-heartbeat.service; then
  echo 'Heartbeat receiver still running after disabling heartbeat' >&2; exit 1
fi
/usr/local/bin/main-watch probe

echo '== a broken deployment is repaired instead of skipped'
# Only the last systemd round is unhealthy: files and permissions match again before the rerun.
# Keep the timer active as on a healthy install, but do not let a scheduled start overwrite the injected failure.
systemctl stop main-watch.timer main-watch.service
mkdir -p -- "${timer_override%/*}"
printf '[Timer]\nOnBootSec=\nOnUnitActiveSec=\nOnActiveSec=1d\n' > "$timer_override"
systemctl daemon-reload
systemctl start main-watch.timer
systemctl is-enabled --quiet main-watch.timer
systemctl is-active --quiet main-watch.timer
chmod 700 /etc/main-watch
if systemctl start main-watch.service; then echo 'Unreadable configuration unexpectedly passed' >&2; exit 1; fi
[[ $(systemctl show --property=Result --value main-watch.service) == exit-code ]]
[[ $(systemctl show --property=ExecMainStatus --value main-watch.service) == 2 ]]
chmod 750 /etc/main-watch
bash "${installer[@]}" | tee "$fixture/repair.log"
if grep -q '跳过部署' "$fixture/repair.log"; then echo 'Broken deployment was skipped' >&2; exit 1; fi
[[ $(stat -c '%U:%G %a' /etc/main-watch) == "root:$service 750" ]]
[[ $(systemctl show --property=Result --value main-watch.service) == success ]]
rm -- "$timer_override"
systemctl daemon-reload

echo '== management command and uninstall'
/usr/local/bin/main-watch check
/usr/local/bin/main-watch probe >/dev/null || true
bash "${installer[@]}" --uninstall
[[ ! -e /etc/systemd/system/main-watch.timer && ! -e /opt/main-watch && -f /etc/main-watch/config ]]
if systemctl is-active --quiet main-watch.timer; then echo 'Timer still active after uninstall' >&2; exit 1; fi
fi

if runs upgrade; then
echo '== upgrade the workbench receiver at 7745181 using its own config and units'
legacy_source="$fixture/workbench"
legacy_commit=7745181e4a8faf6e9e40e4cbc4e88a43392ae15f
legacy_repo="$repository/.watch-legacy"
[[ $(git -c safe.directory="$legacy_repo" -C "$legacy_repo" rev-parse HEAD) == "$legacy_commit" ]]
mkdir "$legacy_source"
git -c safe.directory="$legacy_repo" -C "$legacy_repo" archive "$legacy_commit" deploy/install-main-watch.sh tools/main-watch/main_watch.py |
  tar -x -C "$legacy_source" --no-same-owner
chmod -R go-w,a+rX "$legacy_source"
if [[ -e /etc/main-watch/config ]]; then mv -- /etc/main-watch/config "$fixture/pre-legacy-config"; fi
legacy_listen="127.0.0.1:$(free_port)"
legacy_token=$(printf 'c%.0s' {1..40})
legacy_secret='fixture-only-signing-value'
bash "$legacy_source/deploy/install-main-watch.sh" --source "$legacy_source" --revision "$legacy_commit" --main "127.0.0.1:$port" \
  --checks "tcp://127.0.0.1:$port" --heartbeat-listen "$legacy_listen" --heartbeat-token "$legacy_token" \
  --name 'fixture-receiver' --threshold 7 --remind 17 --webhook "http://127.0.0.1:$port/hook" --secret "$legacy_secret" >/dev/null
legacy_config=/etc/main-watch/config
for pair in "MAIN=127.0.0.1:$port" "CHECKS=tcp://127.0.0.1:$port" "HEARTBEAT_LISTEN=$legacy_listen" \
    "HEARTBEAT_TOKEN=$legacy_token" "FEISHU_WEBHOOK=http://127.0.0.1:$port/hook" "FEISHU_SECRET=$legacy_secret" \
    'NAME=fixture-receiver' 'FAIL_THRESHOLD=7' 'REMIND_MINUTES=17'; do grep -Fxq -- "$pair" "$legacy_config"; done
legacy_files=(/opt/main-watch/main_watch.py "${units[@]/#//etc/systemd/system/}" /usr/local/bin/main-watch "$legacy_config")
sha256sum "${legacy_files[@]}" >"$fixture/legacy.sha256"
legacy_state() {
  [[ $(stat -c '%U:%G %a' "$legacy_config") == "root:$service 640" ]] || return 1
  for name in main-watch.timer main-watch-heartbeat.service; do
    systemctl is-enabled --quiet "$name" && systemctl is-active --quiet "$name" || return 1
  done
  local headers
  headers=$(curl --noproxy '*' --max-time 2 -sS -D - -o /dev/null "http://$legacy_listen/heartbeat") || return 1
  grep -Eq '^HTTP/[^ ]+ 404 ' <<<"$headers" && grep -Eiq '^Server: main-watch[[:space:]]*$' <<<"$headers"
}
legacy_state
touch "$fixture/fail"
candidate_listen="127.0.0.1:$(free_port)"
mkdir "$fixture/status-bin"
cat >"$fixture/status-bin/systemctl" <<'SH'
#!/bin/sh
case "$*" in "show --all -p LoadState -p ActiveState -p UnitFileState $CI_STATUS_UNIT")
  printf 'LoadState=loaded\nActiveState=active\nUnitFileState=enabled\n'; exit 1 ;;
esac
exec /usr/bin/systemctl "$@"
SH
chmod 755 "$fixture/status-bin/systemctl"
for affected in main-watch.timer main-watch-heartbeat.service; do
  if PATH="$fixture/status-bin:$PATH" CI_STATUS_UNIT="$affected" bash "${installer[@]}" --heartbeat-listen "$candidate_listen" >"$fixture/status-failed.log" 2>&1; then exit 1; fi
  grep -Fq "无法确认 $affected 的原运行及启用状态" "$fixture/status-failed.log"
  sha256sum --check --status "$fixture/legacy.sha256"
  legacy_state
done
if bash "${installer[@]}" --heartbeat-listen "$candidate_listen" --test >"$fixture/upgrade-failed.log" 2>&1; then echo 'Expected a failed upgrade' >&2; exit 1; fi
grep -q '飞书测试消息发送失败' "$fixture/upgrade-failed.log"
grep -q '已恢复原有文件与定时器状态' "$fixture/upgrade-failed.log"
sha256sum --check --status "$fixture/legacy.sha256"
legacy_state

# A receiver refusing a stop cannot prevent recovery of the already stopped timer.
mkdir -p -- "${override%/*}"
printf '[Unit]\nRefuseManualStop=yes\n' >"$override"
systemctl daemon-reload
if bash "${installer[@]}" --heartbeat-listen "$candidate_listen" --test >"$fixture/upgrade-stop-failed.log" 2>&1; then exit 1; fi
grep -q '未能完整恢复巡检服务' "$fixture/upgrade-stop-failed.log"
systemctl is-active --quiet main-watch.timer
sha256sum --check --status "$fixture/legacy.sha256"
rm -- "$override"
systemctl daemon-reload

# Type=simple reports active even for this idle process. The rollback must retain the saved originals.
printf '[Service]\nExecStart=\nExecStart=/usr/bin/sleep infinity\n' >"$override"
systemctl daemon-reload
if bash "${installer[@]}" --heartbeat-listen "$candidate_listen" --test >"$fixture/upgrade-no-listener.log" 2>&1; then exit 1; fi
systemctl is-active --quiet main-watch-heartbeat.service
grep -q '飞书测试消息发送失败' "$fixture/upgrade-no-listener.log"
if grep -q '已恢复原有文件与定时器状态' "$fixture/upgrade-no-listener.log"; then exit 1; fi
saved=$(sed -n 's/^.*原文件备份保留在 \(.*\)。$/\1/p' "$fixture/upgrade-no-listener.log")
[[ $saved == /opt/main-watch/.install-*/backup && -d $saved && $(stat -c '%u:%a' "${saved%/*}") == 0:700 ]]
for index in "${!legacy_files[@]}"; do cmp -- "$saved/$index" "${legacy_files[$index]}"; done
sha256sum --check --status "$fixture/legacy.sha256"
# An unrelated process at the restored address redirects to a different listener with the expected identity.
cat >"$fixture/redirect.py" <<'PY'
import http.server, sys
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(302)
        self.send_header('Location', 'http://127.0.0.1:' + sys.argv[2] + '/ci-receiver')
        self.end_headers()
http.server.ThreadingHTTPServer(('127.0.0.1', int(sys.argv[1])), Handler).serve_forever()
PY
printf '[Service]\nExecStart=\nExecStart=/usr/bin/python3 -I %s/redirect.py %s %s\n' "$fixture" "${legacy_listen##*:}" "$port" >"$override"
systemctl daemon-reload
if bash "${installer[@]}" --heartbeat-listen "$candidate_listen" --test >"$fixture/upgrade-redirect.log" 2>&1; then exit 1; fi
[[ $(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' "http://$legacy_listen/heartbeat") == 302 ]]
saved=$(sed -n 's/^.*原文件备份保留在 \(.*\)。$/\1/p' "$fixture/upgrade-redirect.log")
[[ $saved == /opt/main-watch/.install-*/backup && -d $saved ]]
for index in "${!legacy_files[@]}"; do cmp -- "$saved/$index" "${legacy_files[$index]}"; done
rm -- "$override"
systemctl daemon-reload
systemctl restart main-watch-heartbeat.service
for _ in {1..40}; do if legacy_state; then break; fi; sleep 0.25; done
legacy_state
rm "$fixture/fail"
legacy_hash=$(sha256sum "$legacy_config")
bash "${installer[@]}" >"$fixture/upgrade.log" 2>&1
cmp "$program" /opt/main-watch/main_watch.py
grep -q '已部署版本' "$fixture/upgrade.log"
legacy_state
receiver_started=$(systemctl show --property=ActiveEnterTimestampMonotonic --value main-watch-heartbeat.service)
before=$(posts)
bash "${installer[@]}" >"$fixture/upgrade-again.log" 2>&1
grep -q '跳过部署' "$fixture/upgrade-again.log"
[[ $(posts) == "$before" && $(sha256sum "$legacy_config") == "$legacy_hash" ]]
[[ $(systemctl show --property=ActiveEnterTimestampMonotonic --value main-watch-heartbeat.service) == "$receiver_started" ]]
if grep -Fq -e "$legacy_token" -e "$legacy_secret" "$fixture"/upgrade*.log; then echo 'Upgrade logged a fixture credential' >&2; exit 1; fi
fi
printf 'main-watch systemd acceptance passed (%s)\n' "$scenario"
