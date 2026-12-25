#!/usr/bin/env bash
# 统一交易平台：安装与升级（root 运行，可重复执行，保留配置与数据）。
#
#   首次安装请用 README 中带摘要校验的一键命令。
#   sudo bash install.sh --version v0.296.1   安装指定版本（也用于回退）
#   sudo bash install.sh --package <目录>     从本地目录安装（含 trading-platform.tar.gz、SHA256SUMS 与 SHA256SUMS.sig）
#   sudo bash install.sh --import-workbench --oil
#                                             命令行方式从本机工作台导入原油执行账户（Binance / Bybit / OKX，hub.sqlite 解密）并启动；
#                                             --import-workbench 须带下面至少一个模块选项（ASTER 配对已下线，不再导入），可加
#                                             --workbench-data <目录> 指定工作台数据目录；页面上也能导入，见下。
#                                             工作台有实盘启用的原油自动规则时拒绝导入该交易所账户
#   sudo bash install.sh --import-workbench --options
#                                             导入工作台期权模块（Greeks）的 Bybit 密钥与风险上限（可与 --oil 同用）；
#                                             工作台开着自动开仓、不是实盘主网，或还有未结束的订单 / 任务 / RFQ / 跟踪策略时拒绝
#   sudo bash install.sh --import-workbench --monitor --asset [--asset-owner <用户>]
#                                             启用行情监控（股数取默认值），并把工作台资产账本导入本服务数据目录（账本有多个
#                                             用户时用 --asset-owner 指定）；两项可分开用，也可与 --oil、--options 同用
#   sudo bash install.sh --import-workbench --monitor-alerts
#                                             同时启用行情监控，并导入工作台行情监控的原油 / 海力士告警档位（替换本服务现有档位）
#                                             与飞书机器人（写入 secrets.json 的 feishuMonitor）；回滚到 v0.29.x 前须先删掉 feishuMonitor
#   sudo bash install.sh --import-workbench --monitor-variational
#                                             同时启用行情监控，并导入工作台保存的 Var token（本服务没有、已过期或到期更早时替换；
#                                             运行中的服务下一次读取即用它，不重启）；可与 --monitor-alerts 同用
#   sudo bash install.sh --import-workbench --monitor-paper
#   sudo bash install.sh --import-workbench --monitor-settings
#                                             同时启用行情监控，并导入工作台合约价差的模拟与手工持仓记录（本服务已有的保留；写入
#                                             待载入文件，运行中的服务下一次检查时载入，不重启）；可与 --monitor-alerts、--monitor-variational 同用
#   sudo bash install.sh --set-password       设置或更换页面登录密码（输入两次，不回显；只存 scrypt 摘要，已登录的页面须重新登录，只读接口令牌全部吊销；
#                                             沿用当前已装版本，不联网升级；脚本化时加 --password-stdin 从标准输入读一行）
#   sudo bash install.sh --watch-url <地址> --watch-token-stdin < /path/to/heartbeat-token
#                                             开启副服务器巡检心跳：每 30 秒向副服务器 main-watch 的心跳地址（如 http://<副服务器 IP>:8792/heartbeat）
#                                             推送签名心跳；地址与令牌由副服务器的 install-watch.sh 打印。只换地址时可不带 --watch-token
#   sudo bash install.sh --watch-import       同上，地址与令牌取自本机工作台版本的心跳推送端配置 /etc/main-watch/sender，并停用那个推送端
#   sudo bash install.sh --watch-off          关闭巡检心跳（回退到 v0.46.0 及更早版本前须先执行）。这三项与 --set-password 一样
#                                             沿用当前已装版本、不联网升级（已装版本早于 v0.47.0 时先升级到最新版）
#   sudo bash install.sh --set-mev --mev-executor <合约地址> --mev-owner <利润收款地址>
#                                             开启或修改 MEV 套利本机托管模式（以太坊主网 PBS 原子套利，docs/mev.md）：随后依次询问以太坊主网节点地址、
#                                             发送用节点地址（可留空）、专用热钱包私钥，都不回显、不进命令行；留空沿用已保存的值。
#                                             脚本化时加 --mev-stdin，从标准输入读这三行（发送用节点地址填 - 表示去掉）。
#                                             开启后是观察模式，实盘在页面上核对后手动开始；沿用当前已装版本、不联网升级（已装版本不带本模块时先升级到最新版）
#   sudo bash install.sh --set-mev-remote --mev-worker-url <地址> [--mev-worker-id <名称>]
#                                             接入运行在以太坊节点机上的独立 MEV Worker（主平台零私钥，仅观察与调度，docs/mev.md 第 3 节）：
#                                             随后询问控制令牌（不回显，留空沿用已保存的值）；脚本化时加 --mev-token-stdin 从标准输入读一行令牌
#   sudo bash install.sh --unset-mev          关闭 MEV 套利并去掉节点地址、热钱包私钥或远端控制令牌（回退到不含该模块的版本前须先执行）；不换版本、不联网
#   sudo bash install.sh --set-dex-keys       录入或修改 DEX 价差实盘的场所账户（docs/dexspread.md 第 12.13 节）：依次询问 Lighter 主网账户编号、
#                                             Lighter RH 账户编号、Entropy 账户地址、Entropy 剥头皮账户地址（可选），都不回显、不进命令行；留空沿用已保存的值，填 - 去掉那个场所。
#                                             脚本化时加 --dex-keys-stdin，从标准输入读三或四行。这一版只读账户的保证金与持仓，不下单；
#                                             沿用当前已装版本、不联网升级（已装版本不带这项时先升级到最新版），随后只重启 DEX 价差服务
#   sudo bash install.sh --unset-dex-keys     去掉场所账户并重启 DEX 价差服务；不换版本、不联网
#   sudo bash install.sh --enable-backup [--backup-dir <目录>] [--backup-keep <份数>]
#                                             启用每日自动灾备备份定时器（trading-platform-backup.timer，docs/backup.md）：
#                                             在线一致性快照全部 SQLite 与配置密钥（0600/0700）并生成 SHA-256 清单；
#                                             默认按需启用，不改动未启用的既有部署；沿用当前已装版本、不联网升级
#   sudo bash install.sh --disable-backup     停用并撤下自动备份定时单元（保留已有备份归档）；不换版本、不联网
#
# 页面总在 127.0.0.1 监听（用 SSH 隧道打开）；在 config.json 写 "host": "<本机 Tailscale IP>" 后也在该地址监听，直接打开。
# 删除 /etc/trading-platform/login-password 再执行本脚本即取消密码，只能用数据目录 access-url 里的链接登录。
#
# 首次安装写入不含任何模块的空配置并启动服务；之后在本机页面「设置」的「从工作台导入」里勾选模块导入（由随本脚本安装的 root
# 导入助手 trading-platform-import.path/.service 执行，写好配置后自动重启服务）。已有配置只追加，旧版留下的 pairs 原样保留。
# 之后每次执行：先只下载校验清单和签名，程序包、Node.js、systemd 单元、配置都没变且服务在运行时直接结束；
# 有变化时先用新程序校验配置，校验不过就保持原版本；重启后 90 秒内没有正常监听就自动回退到上一版本。
set -euo pipefail
umask 022

REPO=hxx344/trading-platform
SERVICE=trading-platform
CONTROL=$SERVICE-control
MARKET=$SERVICE-market
SERVICE_USER=trading-platform
CONTROL_USER=trading-platform-control
MARKET_USER=trading-platform-market
IPC_GROUP=trading-platform-ipc
MARKET_IPC_GROUP=trading-platform-market-ipc
MARKET_SOCKET=/run/trading-platform-market/market.sock
MARKET_STATE=/var/lib/trading-platform-market
DEX=$SERVICE-dex
DEX_USER=trading-platform-dex
DEX_IPC_GROUP=trading-platform-dex-ipc
DEX_SOCKET=/run/trading-platform-dex/dex.sock
# The unit's StateDirectory; the installer creates it before the first copy (docs/dexspread.md 11.5).
DEX_STATE=/var/lib/trading-platform-dex
XYZ_LADDER_SERVICE=xyz-io-ladder.service
NODE_VERSION=24.15.0
KEEP_RELEASES=3
HEALTH_WAIT_S=90
APP_DIR=${TP_APP_DIR:-/opt/trading-platform}
CONF_DIR=${TP_CONF_DIR:-/etc/trading-platform}
# Venue accounts for DEX live trading (docs/dexspread.md 12.13). Root owns the directory and the file (0600): systemd
# hands the content to the DEX service as an EnvironmentFile, the service account cannot open the file. The content stays
# readable in /proc/<pid>/environ to processes of that account, so it holds account identifiers only (LESSONS L211).
DEX_CONF_DIR=${TP_DEX_CONF_DIR:-/etc/trading-platform-dex}
DATA_DIR=${TP_DATA_DIR:-/var/lib/trading-platform}
UNIT_FILE=${TP_UNIT_FILE:-/etc/systemd/system/$SERVICE.service}
RELEASE_BASE=${TP_RELEASE_BASE:-https://github.com/$REPO/releases}
# 测试模式：不要求 root、不建系统账号、不改属主、不调用 systemctl；只用于仓库自带的安装测试。
TEST_MODE=${TP_TEST_MODE:-0}
WORKBENCH_ENV=${TP_WORKBENCH_ENV:-/etc/project-aggregation.env}
# The workbench's heartbeat sender on this machine (its install-main-watch.sh --sender), read by --watch-import.
WATCH_SENDER=${TP_WATCH_SENDER:-/etc/main-watch/sender}
# The page's import requests: root owns it, the service's group writes requests, the root helper writes results.
IMPORT_DIR=${TP_IMPORT_DIR:-/var/lib/trading-platform-import}
UPDATE_DIR=${TP_UPDATE_DIR:-/var/lib/trading-platform-update}
if [[ "$TEST_MODE" == 1 && -z "${TP_UPDATE_DIR:-}" ]]; then UPDATE_DIR="$IMPORT_DIR-updates"; fi
BACKUP_DIR=${TP_BACKUP_DIR:-/var/backups/trading-platform}
BACKUP_CONF_DIR=${TP_BACKUP_CONF_DIR:-/etc/trading-platform-backup}
if [[ "$TEST_MODE" == 1 && -z "${TP_BACKUP_DIR:-}" ]]; then BACKUP_DIR="$APP_DIR-backups"; fi
if [[ "$TEST_MODE" == 1 && -z "${TP_BACKUP_CONF_DIR:-}" ]]; then BACKUP_CONF_DIR="$CONF_DIR-backup"; fi
backup_dir_explicit=0
if [[ -n "${TP_BACKUP_DIR:-}" ]]; then backup_dir_explicit=1; fi
backup_conf_explicit=0
if [[ -n "${TP_BACKUP_CONF_DIR:-}" ]]; then backup_conf_explicit=1; fi
UNIT_DIR=$(dirname "$UNIT_FILE")
IMPORT_UNITS=("$SERVICE-import.path" "$SERVICE-import.service")
# Each root helper watches its service account's private handoff, the trading import queue and the control update queue.
HELPER_UNITS=("${IMPORT_UNITS[@]}" "$SERVICE-update.path" "$SERVICE-update.service")
# Written once trading-platform-update.path is enabled and running; the service offers the page's update only with it.
# In the root-owned program directory: root never writes by path into the hand-off directory the service can change.
UPDATE_READY="$APP_DIR/.update-helper"

# Never fails: a closed terminal (SSH gone) or pipe must not end the script half way through a start.
log() { printf '%s\n' "$*" 2>/dev/null || true; }
# Runs a command a signal must not cut short (Ctrl-C reaches the whole foreground group); ignored signals survive exec.
steady() { ( trap '' INT TERM HUP; exec "$@" ); }
mode_denies_other_writers() {
  local mode
  mode=$(stat -c %a -- "$1") || return 1
  [[ "$mode" =~ ^[0-7]{1,4}$ ]] || return 1
  (( (8#$mode & 0022) == 0 ))
}
join() { local out='' item; for item in "$@"; do out+="${out:+、}$item"; done; printf '%s' "$out"; }
fail() { restore_import || true; printf '安装失败：%s\n' "$*" >&2; exit 1; }
# Set while config.json and its key file hold what an import wrote and the service has not run on them yet: any failure
# from then on puts the files back as they were, so neither the old program nor a rollback is left with them.
import_backup=''
backup_dir=''
config_backup_names=()
config_backup_present=()
restore_failed=0
dex_keys_applied=0
# What the backup undoes, for the messages: 导入, 设置密码 or both.
backup_what=''
interrupted=0
token_revocation_pending=0
revocation_marker="$APP_DIR/.revoking-read-tokens"
revocation_receipt="$APP_DIR/.read-tokens-revoked"
password_launcher="$APP_DIR/password-start"
password_stage=''
resume_password_writer=0
# systemd runs this as the executor account, after the old writer exits and before any release opens its token store.
# shellcheck disable=SC2016 # The child /bin/sh receives the marker and data directory as its own arguments.
revocation_prestart='if [ -f "$1" ]; then /usr/bin/rm -f -- "$2/http-session" "$2/read-token.json" && /usr/bin/rm -f -- "$2/.read-token-start-pending"; fi'
password_launcher_loaded() {
  local command
  command=$(systemctl show -p ExecStart --value "$SERVICE") && [[ $command == "{ path=$password_launcher ; "* ]]
}
stop_unproved_password_writer() {
  [[ $TEST_MODE != 1 ]] || return 0
  local state pid
  if steady systemctl stop "$SERVICE"; then
    state=$(systemctl show -p ActiveState --value "$SERVICE") || state=''
    if [[ $state == failed ]] && steady systemctl reset-failed "$SERVICE"; then
      state=$(systemctl show -p ActiveState --value "$SERVICE") || state=''
    fi
    if [[ $state == inactive ]] && pid=$(systemctl show -p MainPID --value "$SERVICE") && [[ $pid == 0 ]]; then return 0; fi
  fi
  fail '未能确认执行服务已停止，已保留吊销记录。请检查服务状态后重跑安装器。'
}
finish_password_revocation() {
  ((token_revocation_pending)) || return 0
  if [[ -e $revocation_witness || -L $revocation_witness ]]; then
    stop_unproved_password_writer
    fail '未确认执行服务启动前已清理旧凭据'
  fi
  rm -f -- "$DATA_DIR/read-token.json" || fail '重启后清理旧只读令牌文件失败'
  if ! sync "$DATA_DIR" || ! mv -Tf -- "$revocation_marker" "$revocation_receipt"; then fail '未能保存只读令牌吊销完成状态'; fi
  if ! sync "$APP_DIR"; then
    # Either name survives a crash. On this boot retry from pending if possible, or sync the completed receipt again.
    mv -Tf -- "$revocation_receipt" "$revocation_marker" || log '已保留吊销完成凭据，重跑安装器将重试目录同步。'
    fail '未能保存只读令牌吊销完成状态'
  fi
  token_revocation_pending=0
}
put_file() { # atomically replace a file in a root-owned directory
  [[ ! -L "$2" ]] && cmp -s "$1" "$2" && [[ $(stat -c '%u %a %h' "$2") == "$(id -u) $3 1" ]] && return 0
  install -m "$3" "$1" "$2.next" && mv -Tf "$2.next" "$2"
}
# Keep the actual exec gate in the unit itself. A drop-in resetting ExecStartPre must not expose even an older release.
guard_password_unit() {
  local input=$1 output=$2 prefix
  # shellcheck disable=SC2016 # Literal percent and dollar signs in systemd arguments must survive unit expansion.
  prefix=$("$NODE_BIN" -e 'console.log(process.argv.slice(1).map(p => JSON.stringify(p.replaceAll("%", "%%").replaceAll("$", () => "$$"))).join(" "))' "$password_launcher" "$DATA_DIR") || return 1
  TP_PASSWORD_EXEC="$prefix" awk '
    BEGIN { prefix = "ExecStart=" ENVIRON["TP_PASSWORD_EXEC"] " "; count = 0 }
    /^ExecStart=/ { count++; if (index($0,prefix)==1) { print; next }
      if ($0 !~ /^ExecStart=\//) exit 1; print prefix substr($0,11); next }
    { print } END { if (count != 1) exit 1 }' "$input" >"$output"
}
arm_password_revocation() {
  local dir="$UNIT_FILE.d" args
  if [[ ! -e $dir && ! -L $dir ]]; then mkdir -m 755 -- "$dir" || return 1; fi
  [[ -d $dir && ! -L $dir && $(stat -c %u "$dir") == "$(id -u)" ]] && mode_denies_other_writers "$dir" || return 1
  cat >"$work_dir/password-start" <<'SH' || return 1
#!/bin/sh
set -eu
marker=${0%/*}/.revoking-read-tokens
data=$1
shift
if [ -e "$marker" ] || [ -L "$marker" ]; then
  for path in "$data/.read-token-start-pending" "$data/read-token.json" "$data/http-session"; do
    if [ -e "$path" ] || [ -L "$path" ]; then
      echo '未确认执行服务启动前已清理旧凭据' >&2
      exit 1
    fi
  done
fi
exec "$@"
SH
  put_file "$work_dir/password-start" "$password_launcher" 755 && sync "$password_launcher" "$APP_DIR" || return 1
  if [[ -f $UNIT_FILE ]]; then
    guard_password_unit "$UNIT_FILE" "$work_dir/password-unit" &&
      put_file "$work_dir/password-unit" "$UNIT_FILE" 644 && sync "$UNIT_FILE" "$UNIT_DIR" || return 1
  fi
  # ':' disables systemd's variable expansion; quote arguments and escape its percent specifiers.
  args=$("$NODE_BIN" -e 'console.log(process.argv.slice(1).map(p => JSON.stringify(p.replaceAll("%", "%%"))).join(" "))' "$revocation_marker" "$DATA_DIR") || return 1
  printf "[Service]\nExecStartPre=:/bin/sh -ec '%s' sh %s\n" "$revocation_prestart" "$args" >"$work_dir/password-guard.conf" || return 1
  put_file "$work_dir/password-guard.conf" "$dir/70-trading-platform-password.conf" 644 &&
    sync "$dir/70-trading-platform-password.conf" "$dir" "$UNIT_DIR" || return 1
  [[ $TEST_MODE == 1 ]] || steady systemctl daemon-reload || return 1
  [[ $TEST_MODE == 1 || ! -f $UNIT_FILE ]] || password_launcher_loaded || return 1
  : >"$revocation_marker" || return 1
  token_revocation_pending=1
  sync "$revocation_marker" "$APP_DIR"
}
stop_password_writer() {
  [[ $TEST_MODE != 1 ]] || return 0
  local loaded state pid
  loaded=$(systemctl show -p LoadState --value "$SERVICE") || [[ $loaded == not-found ]] || return 1
  if [[ $loaded == not-found && ! -e $UNIT_FILE ]]; then return 0; fi
  [[ $loaded == loaded ]] && state=$(systemctl show -p ActiveState --value "$SERVICE") || return 1
  case $state in active|reloading) resume_password_writer=1 ;; inactive|failed) ;; *) return 1 ;; esac
  steady systemctl stop "$SERVICE" || return 1
  state=$(systemctl show -p ActiveState --value "$SERVICE") && pid=$(systemctl show -p MainPID --value "$SERVICE") &&
    [[ $state == inactive && $pid == 0 ]]
}
replace_saved_file() { # private source (absent means remove), destination in a trusted directory
  local source=$1 dest=$2 temporary
  if [[ ! -f "$source" ]]; then rm -f -- "$dest"; return; fi
  temporary=$(mktemp "${dest%/*}/.restore.XXXXXXXX") || return 1
  if cp --preserve=all -- "$source" "$temporary" && sync "$temporary" && mv -Tf -- "$temporary" "$dest"; then return 0; fi
  rm -f -- "$temporary" || true
  return 1
}
mark_dex_restart() {
  if [[ "$TEST_MODE" != 1 && ( -f "$STATE/dex" || -f "$candidate/dex" || -f "$UNIT_DIR/$DEX.service" ) ]]; then
    : >"$APP_DIR/.restarting-dex" && sync "$APP_DIR/.restarting-dex" "$APP_DIR" || return 1
  fi
}
stop_unrestored_dex() {
  ((dex_keys_applied)) || return 0
  [[ "$TEST_MODE" != 1 ]] || return 0
  local state pid stopped=0
  # A systemd restart can load the candidate as soon as the file is replaced, before our own restart.
  state=$(systemctl show -p ActiveState --value "$DEX") || state=''
  pid=$(systemctl show -p MainPID --value "$DEX") || pid=''
  if [[ "$state" == inactive && "$pid" == 0 ]]; then return 0; fi
  if steady systemctl stop "$DEX"; then stopped=1; fi
  state=$(systemctl show -p ActiveState --value "$DEX") || state=''
  pid=$(systemctl show -p MainPID --value "$DEX") || pid=''
  [[ "$state" =~ ^[a-z-]+$ ]] || state='未知'
  [[ "$pid" =~ ^[0-9]+$ ]] || pid='未知'
  if ((stopped)) && [[ "$state" == inactive && "$pid" == 0 ]]; then
    log '已停止候选 DEX 服务，确认没有主进程。'
  else log "未能确认候选 DEX 服务已停止（ActiveState=$state，MainPID=$pid），请立即核实 trading-platform-dex.service 的状态。"; fi
}
restore_import() {
  ((restore_failed == 0)) || return 1
  [[ -n "$import_backup" || "$dex_keys_applied" == 1 ]] || return 0
  local name index manifest metadata failed=()
  if [[ -n "$import_backup" ]]; then
    manifest="$import_backup/.files"
    if ((${#config_backup_names[@]} == 0)) || [[ ! -f "$manifest" || -L "$manifest" ]]; then
      failed+=('备份清单缺失、类型错误或本次原件列表为空')
    elif ! metadata=$(stat -c '%u:%a:%h' -- "$manifest") || [[ $metadata != "$(id -u):600:1" ]]; then
      failed+=("备份清单的属主、权限或链接数异常（${metadata:-无法读取}）")
    elif ! cmp -s -- "$manifest" <(printf '%s\n' "${config_backup_names[@]}"); then
      failed+=('备份清单读取失败或与本次原件不一致')
    fi
    for index in "${!config_backup_names[@]}"; do
      name=${config_backup_names[index]}
      [[ -n "$name" && "$name" != .* && "$name" != */* && ! -L "$import_backup/$name" &&
          ( ( "${config_backup_present[index]}" == 1 && -f "$import_backup/$name" ) ||
            ( "${config_backup_present[index]}" == 0 && ! -e "$import_backup/$name" ) ) ]] || failed+=('备份文件不完整')
    done
    if ((${#failed[@]})); then
      restore_failed=1
      stop_unrestored_dex
      printf '恢复%s前的配置失败：%s。原件已保留在 %s，请以 root 检查并恢复。\n' "$backup_what" "$(join "${failed[@]}")" "$backup_dir" >&2
      return 1
    fi
    for name in "${config_backup_names[@]}"; do
      replace_saved_file "$import_backup/$name" "$CONF_DIR/$name" || failed+=("$name")
    done
    sync "$CONF_DIR" || failed+=("$CONF_DIR")
    import_backup=''
  fi
  if ((dex_keys_applied)); then
    # The candidate DEX may already have started before a later component failed.
    mark_dex_restart || failed+=('DEX 重启标记')
    if ((!dex_had_keys)) || [[ -f "$backup_dir/.dex-keys.original" ]]; then
      replace_saved_file "$backup_dir/.dex-keys.original" "$DEX_KEYS_FILE" && sync "$DEX_CONF_DIR" || failed+=("$DEX_KEYS_FILE")
    else failed+=("$backup_dir/.dex-keys.original"); fi
  fi
  if ((${#failed[@]} == 0)); then dex_keys_applied=0; log "已恢复${backup_what}前的配置文件。"; return 0; fi
  restore_failed=1
  stop_unrestored_dex
  printf '恢复%s前的配置失败：%s。恢复目录已保留在 %s，请以 root 核对原件与清单后恢复。\n' "$backup_what" "$(join "${failed[@]}")" "$backup_dir" >&2
  return 1
}
usage() { sed -n '2,62p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

# TP_PAGE_UPGRADE_GUARD=1
# A verified installer with this capability enforces --upgrade-from under .install.lock.
version=''
explicit_version=0
upgrade_from=''
package_dir=''
import_workbench=0
workbench_data=''
import_oil=0
import_options=0
import_monitor=0
import_monitor_alerts=0
import_monitor_variational=0
import_monitor_paper=0
import_monitor_settings=0
import_asset=0
asset_owner=''
set_password=0
password_stdin=0
watch_url=''
watch_token=''
watch_token_stdin=0
watch_import=0
watch_off=0
set_mev=0
set_mev_remote=0
unset_mev=0
mev_stdin=0
mev_token_stdin=0
set_dex_keys=0
unset_dex_keys=0
dex_keys_stdin=0
mev_executor=''
mev_owner=''
mev_worker_url=''
mev_worker_id=''
enable_backup=0
disable_backup=0
backup_dir_arg=''
backup_keep_arg=''
while (($#)); do
  case "$1" in
    --import-workbench) import_workbench=1; shift ;;
    --workbench-data) [[ $# -ge 2 ]] || usage 2; workbench_data=$2; shift 2 ;;
    --oil) import_oil=1; shift ;;
    --options) import_options=1; shift ;;
    --monitor) import_monitor=1; shift ;;
    --monitor-alerts) import_monitor_alerts=1; shift ;;
    --monitor-variational) import_monitor_variational=1; shift ;;
    --monitor-paper) import_monitor_paper=1; shift ;;
    --monitor-settings) import_monitor_settings=1; shift ;;
    --asset) import_asset=1; shift ;;
    --asset-owner) [[ $# -ge 2 ]] || usage 2; asset_owner=$2; shift 2 ;;
    --set-password) set_password=1; shift ;;
    --password-stdin) password_stdin=1; shift ;;
    --watch-url) [[ $# -ge 2 && -n "$2" ]] || usage 2; watch_url=$2; shift 2 ;;
    --watch-token-stdin) watch_token_stdin=1; shift ;;
    --watch-token) [[ $# -ge 2 && -n "$2" ]] || usage 2; watch_token=$2; shift 2 ;;
    --watch-import) watch_import=1; shift ;;
    --watch-off) watch_off=1; shift ;;
    --set-mev) set_mev=1; shift ;;
    --set-mev-remote) set_mev_remote=1; shift ;;
    --unset-mev) unset_mev=1; shift ;;
    --mev-stdin) mev_stdin=1; shift ;;
    --mev-token-stdin) mev_token_stdin=1; shift ;;
    --set-dex-keys) set_dex_keys=1; shift ;;
    --unset-dex-keys) unset_dex_keys=1; shift ;;
    --dex-keys-stdin) dex_keys_stdin=1; shift ;;
    --mev-executor) [[ $# -ge 2 && -n "$2" ]] || usage 2; mev_executor=$2; shift 2 ;;
    --mev-owner) [[ $# -ge 2 && -n "$2" ]] || usage 2; mev_owner=$2; shift 2 ;;
    --mev-worker-url) [[ $# -ge 2 && -n "$2" ]] || usage 2; mev_worker_url=$2; shift 2 ;;
    --mev-worker-id) [[ $# -ge 2 && -n "$2" ]] || usage 2; mev_worker_id=$2; shift 2 ;;
    --enable-backup) enable_backup=1; shift ;;
    --disable-backup) disable_backup=1; shift ;;
    --backup-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; backup_dir_arg=$2; shift 2 ;;
    --backup-keep) [[ $# -ge 2 && -n "$2" ]] || usage 2; backup_keep_arg=$2; shift 2 ;;
    --version|--latest-version) [[ $# -ge 2 && -n "$2" ]] || usage 2; version=$2; explicit_version=0; if [[ $1 == --version ]]; then explicit_version=1; fi; shift 2 ;;
    --upgrade-from) [[ $# -ge 2 && -n "$2" ]] || usage 2; upgrade_from=$2; shift 2 ;;
    --package) [[ $# -ge 2 && -n "$2" ]] || usage 2; package_dir=$2; shift 2 ;;
    -h|--help) usage 0 ;;
    *) printf '未知参数：%s\n' "$1" >&2; usage 2 ;;
  esac
done
[[ -z "$version" || "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail '--version 须形如 v0.1.0'
[[ -z "$version" || -z "$package_dir" ]] || fail '--version 与 --package 只能二选一'
[[ -z "$upgrade_from" || ( -n "$version" && "$upgrade_from" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ) ]] || fail '页面升级须同时指定有效的起始版本与目标版本'
((import_workbench)) || [[ -z "$workbench_data" ]] || fail '--workbench-data 须和 --import-workbench 一起使用'
((import_workbench || !import_oil)) || fail '--oil 须和 --import-workbench 一起使用'
((import_workbench || !import_options)) || fail '--options 须和 --import-workbench 一起使用'
((import_workbench || !import_monitor)) || fail '--monitor 须和 --import-workbench 一起使用'
((import_workbench || !import_monitor_alerts)) || fail '--monitor-alerts 须和 --import-workbench 一起使用'
((import_workbench || !import_monitor_variational)) || fail '--monitor-variational 须和 --import-workbench 一起使用'
((import_workbench || !import_monitor_paper)) || fail '--monitor-paper 须和 --import-workbench 一起使用'
((import_workbench || !import_monitor_settings)) || fail '--monitor-settings 须和 --import-workbench 一起使用'
((import_workbench || !import_asset)) || fail '--asset 须和 --import-workbench 一起使用'
((import_asset)) || [[ -z "$asset_owner" ]] || fail '--asset-owner 须和 --asset 一起使用'
# The ASTER pairs are retired (docs/pair-removal.md): an import names at least one module.
((!import_workbench || import_oil || import_options || import_monitor || import_monitor_alerts || import_monitor_variational || import_monitor_paper || import_monitor_settings || import_asset)) \
  || fail '--import-workbench 须指定要导入的模块：--oil、--options、--monitor（或 --monitor-alerts、--monitor-variational、--monitor-paper、--monitor-settings）、--asset（ASTER 配对已下线，不再导入）'
((set_password || !password_stdin)) || fail '--password-stdin 须和 --set-password 一起使用'
watch_change=0
if [[ -n "$watch_url" ]] || ((watch_import || watch_off)); then watch_change=1; fi
[[ -z "$watch_url" ]] || ((!watch_import && !watch_off)) || fail '--watch-url、--watch-import、--watch-off 只能用一个'
((!watch_import || !watch_off)) || fail '--watch-url、--watch-import、--watch-off 只能用一个'
if ((watch_token_stdin)); then
  [[ -n "$watch_url" && -z "$watch_token" ]] || fail '--watch-token-stdin 须与 --watch-url 一起使用，且不能同时给出 --watch-token'
  ((!password_stdin && !mev_stdin && !mev_token_stdin && !dex_keys_stdin)) || fail '多个参数同时读取标准输入，请分开执行'
  [[ -f "$0" ]] || fail '请先下载 install.sh 再使用 --watch-token-stdin'
  IFS= read -r watch_token || [[ -n "$watch_token" ]] || fail '没有从标准输入读到心跳令牌'
  [[ -n "$watch_token" ]] || fail '心跳令牌不能为空'
fi
[[ -z "$watch_token" || -n "$watch_url" ]] || fail '--watch-token 须和 --watch-url 一起使用'
[[ -z "$watch_token" || "$watch_token" =~ ^[A-Za-z0-9_-]{32,256}$ ]] || fail '--watch-token 须为 32~256 位字母、数字、- 或 _（副服务器 /etc/main-watch/config 的 HEARTBEAT_TOKEN）'
mev_change=0
if ((set_mev || set_mev_remote || unset_mev)); then mev_change=1; fi
((set_mev + set_mev_remote + unset_mev <= 1)) || fail '--set-mev、--set-mev-remote 与 --unset-mev 只能用一个'
((set_mev)) || [[ -z "$mev_executor$mev_owner" ]] || fail '--mev-executor 与 --mev-owner 须和 --set-mev 一起使用'
((set_mev || !mev_stdin)) || fail '--mev-stdin 须和 --set-mev 一起使用'
((!set_mev)) || [[ "$mev_executor" =~ ^0x[0-9a-fA-F]{40}$ && "$mev_owner" =~ ^0x[0-9a-fA-F]{40}$ ]] || fail '--set-mev 须同时给出 --mev-executor 与 --mev-owner（0x 开头的 40 位十六进制地址）'
((set_mev_remote)) || [[ -z "$mev_worker_url$mev_worker_id" ]] || fail '--mev-worker-url 与 --mev-worker-id 须和 --set-mev-remote 一起使用'
((set_mev_remote || !mev_token_stdin)) || fail '--mev-token-stdin 须和 --set-mev-remote 一起使用'
((!set_mev_remote)) || [[ -n "$mev_worker_url" ]] || fail '--set-mev-remote 须给出 --mev-worker-url（远端 MEV Worker 地址，如 https://100.x.y.z:4735）'
((!(mev_stdin || mev_token_stdin) || !password_stdin)) || fail '--mev-stdin / --mev-token-stdin 与 --password-stdin 都读标准输入，请分两次执行'
dex_keys_change=0
if ((set_dex_keys || unset_dex_keys)); then dex_keys_change=1; fi
((!set_dex_keys || !unset_dex_keys)) || fail '--set-dex-keys 与 --unset-dex-keys 只能用一个'
((set_dex_keys || !dex_keys_stdin)) || fail '--dex-keys-stdin 须和 --set-dex-keys 一起使用'
((!dex_keys_stdin || (!password_stdin && !mev_stdin && !mev_token_stdin))) || fail '--dex-keys-stdin 与 --password-stdin、--mev-stdin、--mev-token-stdin 都读标准输入，请分开执行'
((!set_dex_keys || !(set_mev || set_mev_remote) || dex_keys_stdin || mev_stdin || mev_token_stdin)) || fail '--set-dex-keys 与 --set-mev / --set-mev-remote 都要在终端里逐项询问，请分两次执行'
backup_change=0
if ((enable_backup || disable_backup)); then backup_change=1; fi
((!enable_backup || !disable_backup)) || fail '--enable-backup 与 --disable-backup 只能用一个'
((enable_backup)) || [[ -z "$backup_dir_arg$backup_keep_arg" ]] || fail '--backup-dir 与 --backup-keep 须和 --enable-backup 一起使用'
[[ -z "$backup_keep_arg" || "$backup_keep_arg" =~ ^[1-9][0-9]*$ ]] || fail '--backup-keep 须为正整数'
if [[ -n "$backup_dir_arg" ]]; then
  BACKUP_DIR=$backup_dir_arg
  backup_dir_explicit=1
fi

[[ "$(uname -s)" == Linux ]] || fail '只支持 Linux。'
if [[ "$TEST_MODE" != 1 ]]; then
  [[ $EUID -eq 0 ]] || fail '需要 root 运行：sudo bash install.sh'
  for cmd in systemctl useradd groupadd getent runuser; do command -v "$cmd" >/dev/null || fail "缺少命令 $cmd"; done
fi
for cmd in curl tar gzip sha256sum awk flock stat; do command -v "$cmd" >/dev/null || fail "缺少命令 $cmd"; done

# Asked before anything is downloaded. A terminal gets two hidden prompts; anything else must say --password-stdin,
# so `curl … | sudo bash -s -- --set-password` cannot take the script's own next line as the password.
new_password=''
if ((set_password)); then
  if ((password_stdin)); then
    # A script read from stdin itself (curl … | bash -s) would give its own next line as the password.
    [[ -f "$0" ]] || fail '脚本本身从标准输入读入时不能用 --password-stdin：先下载 install.sh 再执行'
    IFS= read -r new_password || [[ -n "$new_password" ]] || fail '--password-stdin 没有从标准输入读到密码'
  elif [[ -t 0 ]]; then
    IFS= read -rs -p '新的页面登录密码（至少 8 个字符）：' new_password; printf '\n' >&2
    IFS= read -rs -p '再输入一次：' again; printf '\n' >&2
    [[ "$new_password" == "$again" ]] || fail '两次输入的密码不一致'
    unset again
  else
    [[ -f "$0" ]] || fail '标准输入不是终端：请先下载 install.sh，再在终端里执行 sudo bash install.sh --set-password'
    fail '标准输入不是终端：请在终端里执行，或加 --password-stdin 从标准输入读一行密码'
  fi
  ((${#new_password} >= 8)) || fail '密码至少 8 个字符'
fi
# The node address (it may carry the provider's key) and the hot wallet's key are asked for the same way: hidden
# prompts on a terminal, three lines with --mev-stdin. Neither is ever an argument, so neither shows in ps or history.
mev_input=''
if ((set_mev)); then
  if ((mev_stdin)); then
    [[ -f "$0" ]] || fail '脚本本身从标准输入读入时不能用 --mev-stdin：先下载 install.sh 再执行'
    IFS= read -r mev_rpc || true
    IFS= read -r mev_send || true
    IFS= read -r mev_key || true
  elif [[ -t 0 ]]; then
    IFS= read -rs -p '以太坊主网节点地址（https 或本机/私网 http，不回显；留空沿用已保存的）：' mev_rpc; printf '\n' >&2
    IFS= read -rs -p '发送交易用的节点地址（不回显；留空沿用已保存的或与上一项相同，填 - 去掉）：' mev_send; printf '\n' >&2
    IFS= read -rs -p '专用热钱包私钥（64 位十六进制，不回显；留空沿用已保存的）：' mev_key; printf '\n' >&2
  else
    [[ -f "$0" ]] || fail '标准输入不是终端：请先下载 install.sh，再在终端里执行 sudo bash install.sh --set-mev …'
    fail '标准输入不是终端：请在终端里执行，或加 --mev-stdin 从标准输入读三行（节点地址、发送用节点地址、热钱包私钥）'
  fi
  mev_input=$(printf '%s\n%s\n%s' "$mev_rpc" "$mev_send" "$mev_key")
  unset mev_rpc mev_send mev_key
elif ((set_mev_remote)); then
  if ((mev_token_stdin)); then
    [[ -f "$0" ]] || fail '脚本本身从标准输入读入时不能用 --mev-token-stdin：先下载 install.sh 再执行'
    IFS= read -r mev_token || true
  elif [[ -t 0 ]]; then
    IFS= read -rs -p '远端 MEV Worker 控制令牌（不回显；留空沿用已保存的）：' mev_token; printf '\n' >&2
  else
    [[ -f "$0" ]] || fail '标准输入不是终端：请先下载 install.sh，再在终端里执行 sudo bash install.sh --set-mev-remote …'
    fail '标准输入不是终端：请在终端里执行，或加 --mev-token-stdin 从标准输入读一行控制令牌'
  fi
  mev_input=$mev_token
  unset mev_token
fi
# Venue accounts for DEX live trading are asked for the same way and never become arguments.
dex_keys_input=''
if ((set_dex_keys)); then
  if ((dex_keys_stdin)); then
    [[ -f "$0" ]] || fail '脚本本身从标准输入读入时不能用 --dex-keys-stdin：先下载 install.sh 再执行'
    IFS= read -r dex_lighter || true
    IFS= read -r dex_rh || true
    IFS= read -r dex_entropy || true
    IFS= read -r dex_entropy_scalp || true
  elif [[ -t 0 ]]; then
    IFS= read -rs -p 'Lighter 主网账户编号（不回显；留空沿用已保存的，填 - 去掉）：' dex_lighter; printf '\n' >&2
    IFS= read -rs -p 'Lighter RH 账户编号（不回显；留空沿用已保存的，填 - 去掉）：' dex_rh; printf '\n' >&2
    IFS= read -rs -p 'Entropy（Hyperliquid）账户地址（0x 开头，不回显；留空沿用已保存的，填 - 去掉）：' dex_entropy; printf '\n' >&2
    IFS= read -rs -p 'Entropy 剥头皮（Hyperliquid）账户地址（0x 开头，不回显；留空沿用已保存的，填 - 去掉）：' dex_entropy_scalp; printf '\n' >&2
  else
    [[ -f "$0" ]] || fail '标准输入不是终端：请先下载 install.sh，再在终端里执行 sudo bash install.sh --set-dex-keys'
    fail '标准输入不是终端：请在终端里执行，或加 --dex-keys-stdin 从标准输入读三或四行（Lighter 主网账户编号、Lighter RH 账户编号、Entropy 账户地址、Entropy 剥头皮账户地址[可选]）'
  fi
  dex_keys_input=$(printf '%s\n%s\n%s\n%s' "$dex_lighter" "$dex_rh" "$dex_entropy" "$dex_entropy_scalp")
  unset dex_lighter dex_rh dex_entropy dex_entropy_scalp
fi


as_root_dir() { # path mode [owner group]
  if [[ "$TEST_MODE" == 1 ]]; then install -d -m "$2" "$1"; else install -d -m "$2" -o "${3:-root}" -g "${4:-root}" "$1"; fi
}
# Clear the environment before switching identities, including for the runuser and timeout processes.
clean_path=/usr/sbin:/usr/bin:/sbin:/bin
as_user() {
  local user=$1; shift
  if [[ "$TEST_MODE" == 1 ]]; then (cd / && env -i PATH="$PATH" TP_TEST_MARK="${TP_TEST_MARK:-}" "$@" 9>&-)
  else (cd / && env -i PATH="$clean_path" runuser -u "$user" -- "$@" 9>&-); fi
}
as_service() { as_user "$SERVICE_USER" "$@"; }
fetch() { # url target
  curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 --connect-timeout 15 --max-time 600 --retry 3 --retry-delay 2 "$1" -o "$2" \
    || fail "下载失败：$1（网络不通时可在别处下载后用 --package 安装）"
}

changes=()
skipped=()

# A page upgrade must use the directories of the installed units, even on the first upgrade from a helper
# which passed only TP_APP_DIR. Never source an environment file or read paths from a request or config.json.
trusted_page_directory() {
  local dir=$1
  [[ "$dir" == /* && "$(realpath -e -- "$dir")" == "$dir" ]] || return 1
  while [[ -n "$dir" ]]; do
    [[ -d "$dir" && "$(stat -c %u -- "$dir")" == "$EUID" ]] && mode_denies_other_writers "$dir" || return 1
    [[ "$TEST_MODE" != 1 ]] || break # The sandbox is under /tmp.
    dir=${dir%/*}
  done
}
installed_unit_path() { # installer-rendered unit, single ExecStart option, optional file suffix
  local file=$1 option=$2 suffix=${3:-} path
  [[ -f "$file" && ! -L "$file" && "$(stat -c '%u:%h' -- "$file")" == "$EUID:1" ]] && mode_denies_other_writers "$file" || return 1
  path=$(awk -v opt="$option" '/^ExecStart=/ {
    starts++; for (i=1; i<=NF; i++) if ($i == opt) { value=$(i+1); count++ }
  } END { if (starts != 1 || count != 1) exit 1; print value }' "$file") || return 1
  [[ "$path" == /*"$suffix" ]] || return 1
  path=${path%"$suffix"}
  # Only literal, canonical paths. No systemd expansion, quoting, sed metacharacters or symlink traversal.
  [[ "$path" =~ ^/[[:alnum:]_./+-]+$ && "$(realpath -m -- "$path")" == "$path" ]] || return 1
  printf '%s\n' "$path"
}
confirm_page_directories() {
  local unit="$UNIT_DIR/$SERVICE-update.service" app data update conf queue dex_conf path
  trusted_page_directory "$UNIT_DIR" || return 1
  app=$(installed_unit_path "$unit" --app-dir) && [[ "$app" == "$APP_DIR" ]] || return 1
  data=$(installed_unit_path "$unit" --data-dir) && update=$(installed_unit_path "$unit" --dir) || return 1
  conf=$(installed_unit_path "$UNIT_FILE" --config /config.json) && queue=$(installed_unit_path "$UNIT_FILE" --import-dir) || return 1
  [[ "$(installed_unit_path "$UNIT_FILE" --data-dir)" == "$data" &&
     "$(installed_unit_path "$UNIT_DIR/$CONTROL.service" --import-dir)" == "$update" ]] || return 1
  # Re-rendering the import helper must retain its existing source. Only copy the path, never load its contents.
  if [[ -f "$UNIT_DIR/$SERVICE-import.service" ]]; then
    WORKBENCH_ENV=$(installed_unit_path "$UNIT_DIR/$SERVICE-import.service" --workbench-env) || return 1
  fi
  if grep -q '^ExecStart=.* --conf-dir ' "$unit"; then
    # A stale helper (even at the same version) must not undo a concurrent CLI directory change.
    dex_conf=$(installed_unit_path "$unit" --dex-conf-dir) || return 1
    if [[ -f "$UNIT_DIR/$DEX.service" ]]; then
      [[ "$(installed_unit_path "$UNIT_DIR/$DEX.service" --keys-file /keys.env)" == "$dex_conf" ]] || return 1
    fi
    [[ "$(installed_unit_path "$unit" --conf-dir)" == "$conf" && "$(installed_unit_path "$unit" --import-dir)" == "$queue" &&
       "${TP_APP_DIR:-}" == "$app" && "${TP_DATA_DIR:-}" == "$data" && "${TP_CONF_DIR:-}" == "$conf" &&
       "${TP_IMPORT_DIR:-}" == "$queue" && "${TP_UPDATE_DIR:-}" == "$update" && "${TP_DEX_CONF_DIR:-}" == "$dex_conf" ]] || return 1
  else
    # Old helpers had no directory arguments for these three paths. Without a DEX unit its path is unknowable.
    [[ -z "${TP_CONF_DIR:-}${TP_DATA_DIR:-}${TP_IMPORT_DIR:-}${TP_UPDATE_DIR:-}${TP_DEX_CONF_DIR:-}" ]] || return 1
    dex_conf=$(installed_unit_path "$UNIT_DIR/$DEX.service" --keys-file /keys.env) || return 1
  fi
  for path in "$data" "$queue" "$update" "$dex_conf"; do
    trusted_page_directory "$(dirname -- "$path")" || return 1
  done
  if [[ -e "$dex_conf" || -L "$dex_conf" ]]; then trusted_page_directory "$dex_conf" || return 1; fi
  trusted_page_directory "$conf" && [[ -f "$conf/config.json" && ! -L "$conf/config.json" &&
    -d "$data" && -d "$queue" && -d "$update" ]] || return 1
  CONF_DIR=$conf DATA_DIR=$data IMPORT_DIR=$queue UPDATE_DIR=$update DEX_CONF_DIR=$dex_conf
}
lock_install() {
  exec 9>"$APP_DIR/.install.lock"
  flock -n 9 || fail '另一个安装进程正在运行。'
}
in_legacy_update_unit() {
  # Old root helpers pass only --version. Kernel membership and PID 1 identify the unit, including an overridden Slice.
  local unit="$SERVICE-update.service" controllers group expected
  [[ -r /proc/self/cgroup ]] || fail '无法读取当前进程的 systemd 归属'
  while IFS=: read -r _ controllers group; do
    [[ -z "$controllers" || ",$controllers," == *,name=systemd,* ]] || continue
    [[ "$group/" == *"/$unit/"* ]] || continue
    expected=$(systemctl show -p ControlGroup --value "$unit") || fail '无法读取页面更新单元的 systemd 归属'
    [[ -n "$expected" && "$group/" == "$expected/"* ]] || fail '无法确认页面更新单元的 systemd 归属'
    return 0
  done </proc/self/cgroup
  return 1
}
validate_installed_release_dir() { # dir, label
  local dir=$1 label=$2 tag sha
  [[ "$dir" == "$APP_DIR/releases/"* && -d "$dir" && ! -L "$dir" && "$(readlink -f -- "$dir")" == "$dir" ]] ||
    fail "${label}指向的程序目录不可用，请核对后显式指定 --version 或 --package"
  if [[ ! -f "$dir/VERSION" || -L "$dir/VERSION" ]] || ! read -r tag _ <"$dir/VERSION"; then
    fail "${label}缺少有效的 VERSION 文件，请核对后显式指定 --version 或 --package"
  fi
  [[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "${label}中的版本格式无效，请核对后显式指定 --version 或 --package"
  if [[ ! -f "$dir/.package-sha256" || -L "$dir/.package-sha256" ]] || ! read -r sha _ <"$dir/.package-sha256"; then
    fail "${label}缺少有效的程序包摘要，请核对后显式指定 --version 或 --package"
  fi
  [[ "$sha" =~ ^[a-f0-9]{64}$ ]] || fail "${label}中的程序包摘要格式无效，请核对后显式指定 --version 或 --package"
}
page_upgrade=0
if [[ -n "$upgrade_from" ]] || { [[ -n "$version" ]] && in_legacy_update_unit; }; then
  page_upgrade=1
  if [[ "$APP_DIR" == / ]] || ! trusted_page_directory "$APP_DIR"; then
    fail '无法确认页面更新的程序目录，已停止更新'
  fi
  lock_install
  if [[ -e "$APP_DIR/.deployment" || -L "$APP_DIR/.deployment" ]]; then
    [[ -d "$APP_DIR/.deployment" ]] || fail '部署记录目录异常，页面更新已停止'
    page_record="$APP_DIR/.deployment/current"
    if [[ ! -f "$page_record" || -L "$page_record" ]] || ! read -r page_recorded_root <"$page_record"; then
      fail '安装锁内无法核对部署记录，页面更新已停止'
    fi
    validate_installed_release_dir "$page_recorded_root" '部署记录 .deployment/current'
    [[ -L "$APP_DIR/current" ]] || fail '当前程序链接缺失或异常，页面更新已停止'
    page_current_root=$(readlink -- "$APP_DIR/current") || fail '无法读取当前程序链接，页面更新已停止'
    validate_installed_release_dir "$page_current_root" '当前程序链接 current'
    [[ "$page_current_root" == "$page_recorded_root" ]] ||
      fail '部署记录与当前程序链接不一致，页面更新已停止。请核对部署后从命令行显式指定 --version 或 --package'
  elif [[ -L "$APP_DIR/executor" || -L "$APP_DIR/control" || -L "$APP_DIR/market" || -L "$APP_DIR/dex" ]]; then
    fail '已装拆分组件缺少部署记录 .deployment，页面更新已停止。请核对部署后从命令行显式指定 --version 或 --package'
  fi
  locked_version=''
  if [[ -f "$APP_DIR/current/VERSION" && ! -L "$APP_DIR/current/VERSION" ]]; then read -r locked_version _ <"$APP_DIR/current/VERSION" || true; fi
  [[ "$locked_version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail '安装锁内无法确认当前版本，页面更新已停止'
  [[ -z "$upgrade_from" || "$locked_version" == "$upgrade_from" ]] || fail "确认更新时为 $upgrade_from，当前版本为 $locked_version，请重新确认"
  printf '%s\n' "$locked_version" "$version" | LC_ALL=C sort -V -C -u || fail "页面更新的目标 $version 须高于已装版本 $locked_version"
  confirm_page_directories || fail '无法确认原安装目录或目录已变化，页面更新已停止。请使用原安装路径重新执行一键部署命令'
fi
for platform_dir in "$APP_DIR" "$CONF_DIR" "$DATA_DIR" "$IMPORT_DIR" "$DEX_CONF_DIR" "$UPDATE_DIR"; do
  [[ "$platform_dir" =~ ^/[[:alnum:]_./+-]+$ && "$platform_dir" != / && "$platform_dir" != *//* && "$platform_dir/" != */./* && "$platform_dir/" != */../* ]] ||
    fail "平台目录须为规范绝对路径且不含特殊字符：$platform_dir"
  [[ ! -L "$platform_dir" ]] || fail "平台目录不能是符号链接：$platform_dir"
done
DEX_KEYS_FILE=$DEX_CONF_DIR/keys.env
revocation_witness="$DATA_DIR/.read-token-start-pending"

observer_dir=/run/trading-platform-crowdsec
observer_overlap=0
owned_observer_unit() {
  [[ -f "$1" && ! -L "$1" && $(stat -c '%u %a %h' -- "$1") == '0 644 1' ]] &&
    grep -Fxq '# Managed by trading-platform: CrowdSec observer v1' "$1"
}
owned_backup_unit() {
  local expected_uid=0
  [[ "$TEST_MODE" != 1 ]] || expected_uid=$(id -u)
  [[ -f "$1" && ! -L "$1" && $(stat -c '%u %a %h' -- "$1") == "$expected_uid 644 1" ]] &&
    grep -Fxq '# Managed by trading-platform: automated backup v1' "$1"
}
mode_is_private() {
  local mode
  mode=$(stat -c %a -- "$1") || return 1
  [[ "$mode" =~ ^[0-7]{1,4}$ ]] || return 1
  (( (8#$mode & 0077) == 0 ))
}
validate_backup_paths() {
  local dir dir_real protected protected_real
  local -a protected_list=("$APP_DIR" "$CONF_DIR" "$DEX_CONF_DIR" "$DATA_DIR" "$DEX_STATE" "$MARKET_STATE" "$IMPORT_DIR" "$UPDATE_DIR" "$observer_dir")
  if [[ "$TEST_MODE" != 1 ]]; then
    protected_list+=("$UNIT_DIR" /etc/systemd/system)
  fi
  for dir in "$BACKUP_DIR" "$BACKUP_CONF_DIR"; do
    [[ "$dir" =~ ^/[[:alnum:]_./+-]+$ && "$dir" != / && "$dir" != *//* && "$dir/" != */./* && "$dir/" != */../* ]] || {
      log "自动备份目录须为规范绝对路径且不含特殊字符：$dir"; return 1;
    }
    [[ ! -L "$dir" ]] || { log "自动备份目录不能是符号链接：$dir"; return 1; }
    dir_real=$(realpath -m -- "$dir") || return 1
    for protected in "${protected_list[@]}"; do
      protected_real=$(realpath -m -- "$protected") || return 1
      if [[ "$dir_real" == "$protected_real" || "$dir_real" == "$protected_real/"* || "$protected_real" == "$dir_real/"* ]]; then
        log "自动备份目录 $dir 不得与平台目录 $protected 重叠"; return 1
      fi
    done
  done
  local b_real c_real
  b_real=$(realpath -m -- "$BACKUP_DIR") || return 1
  c_real=$(realpath -m -- "$BACKUP_CONF_DIR") || return 1
  if [[ "$b_real" == "$c_real" || "$b_real" == "$c_real/"* || "$c_real" == "$b_real/"* ]]; then
    log "备份归档目录 $BACKUP_DIR 与备份配置目录 $BACKUP_CONF_DIR 不得重叠"; return 1
  fi
}
ensure_backup_status_dir() {
  local dir="$APP_DIR/backup-status" expected_uid=0 current_meta current_uid current_mode
  [[ "$TEST_MODE" != 1 ]] || expected_uid=$(id -u)
  [[ ! -L "$dir" ]] || { log "备份状态目录不能是符号链接：$dir"; return 1; }
  if [[ -e "$dir" ]]; then
    if [[ ! -d "$dir" ]]; then
      log "备份状态目录路径不是普通目录：$dir"
      return 1
    fi
    current_meta=$(stat -c '%u %a' -- "$dir") || return 1
    current_uid=${current_meta%% *}
    current_mode=${current_meta#* }
    if [[ "$current_uid" != "$expected_uid" ]]; then
      log "备份状态目录属主不符（须归属当前管理账户）：$dir"
      return 1
    fi
    if [[ ! "$current_mode" =~ ^[0-7]{1,4}$ ]] || (( 8#$current_mode != 8#755 )); then
      chmod 00755 -- "$dir" || return 1
      changes+=("收紧备份状态目录权限为 0755（$dir）")
    fi
    return 0
  fi
  as_root_dir "$dir" 755 root root || return 1
}
write_backup_schedule_state() {
  local want_enabled=$1 dir="$APP_DIR/backup-status" expected_uid=0
  [[ "$TEST_MODE" != 1 ]] || expected_uid=$(id -u)
  ensure_backup_status_dir || return 1
  "$NODE_BIN" --input-type=module - "$dir" "$want_enabled" "$expected_uid" <<'JS'
import { randomBytes } from 'node:crypto';
import { constants, closeSync, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

const [dir, wantRaw, uidRaw] = process.argv.slice(2);
const wantEnabled = wantRaw === '1';
const expectedUid = Number(uidRaw);
const target = join(dir, 'schedule.json');
const dirStat = lstatSync(dir);
if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('backup-status 不是普通目录');
if (dirStat.uid !== expectedUid || (dirStat.mode & 0o022) !== 0) throw new Error('backup-status 属主或权限不符');

let existing = null;
try {
  const fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.uid !== expectedUid || st.size > 4096) throw new Error('invalid schedule.json');
    const modeOk = (st.mode & 0o777) === 0o644;
    const parsed = JSON.parse(readFileSync(fd, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.schemaVersion === 1 && typeof parsed.enabled === 'boolean') {
      existing = { parsed, modeOk };
    }
  } finally { closeSync(fd); }
} catch (error) {
  if (error && typeof error === 'object' && error.code === 'ENOENT') {
    existing = null;
  } else {
    let st = null;
    try { st = lstatSync(target); } catch {}
    if (st && (st.isSymbolicLink() || !st.isFile())) throw new Error('schedule.json 为符号链接或非普通文件');
    existing = null;
  }
}

const isoRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
if (existing && existing.modeOk && existing.parsed.enabled === wantEnabled) {
  if (wantEnabled && typeof existing.parsed.enabledAt === 'string' && isoRe.test(existing.parsed.enabledAt)) process.exit(0);
  if (!wantEnabled && typeof existing.parsed.disabledAt === 'string' && isoRe.test(existing.parsed.disabledAt)) process.exit(0);
}

const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const payload = wantEnabled
  ? { schemaVersion: 1, enabled: true, enabledAt: (existing?.parsed?.enabled && typeof existing.parsed.enabledAt === 'string' && isoRe.test(existing.parsed.enabledAt)) ? existing.parsed.enabledAt : nowIso }
  : { schemaVersion: 1, enabled: false, disabledAt: nowIso };
const body = Buffer.from(JSON.stringify(payload) + '\n', 'utf8');
const tmp = join(dir, `.schedule.${randomBytes(6).toString('hex')}.tmp`);
const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
try {
  fchmodSync(fd, 0o644);
  let off = 0;
  while (off < body.length) off += writeSync(fd, body, off, body.length - off);
  fsyncSync(fd);
} catch (err) {
  closeSync(fd);
  try { unlinkSync(tmp); } catch {}
  throw err;
}
closeSync(fd);
try {
  let dstSt = null;
  try { dstSt = lstatSync(target); } catch {}
  if (dstSt && (dstSt.isSymbolicLink() || !dstSt.isFile())) throw new Error('目标 schedule.json 为符号链接或非普通文件');
  renameSync(tmp, target);
} catch (err) {
  try { unlinkSync(tmp); } catch {}
  throw err;
}
try {
  const dfd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(dfd); } finally { closeSync(dfd); }
} catch {}
JS
}
# systemd may adjust the state directory's ownership at startup. Reserve its path
# before provisioning another component's directory or a root helper handoff.
[[ ! -L "$MARKET_STATE" ]] || fail '行情状态目录不能是符号链接。'
[[ ! -e "$MARKET_STATE" || ( -d "$MARKET_STATE" &&
  $(stat -c '%U:%G' -- "$MARKET_STATE") == "$MARKET_USER:$MARKET_IPC_GROUP" ) ]] || fail '已有行情状态目录归属不符，已保留原目录。'
market_state_path=$(realpath -m -- "$MARKET_STATE") || fail '无法核对行情状态目录。'
for component_dir in "$APP_DIR" "$CONF_DIR" "$DATA_DIR" "$IMPORT_DIR" "$UPDATE_DIR" "$DEX_STATE" "$DEX_CONF_DIR" "$UNIT_DIR"; do
  component_path=$(realpath -m -- "$component_dir") || fail '无法核对服务目录。'
  if [[ "$component_path" == "$observer_dir" || "$component_path" == "$observer_dir/"* ||
        "$observer_dir" == "${component_path%/}/"* ]]; then
    # An older site's overrides take precedence. Conversely never reassign a live
    # RuntimeDirectory to another service or handoff, even before the first sample.
    # A modified or linked unit can still be active. File ownership is only
    # sufficient for replacement/removal, never required to reserve its path.
    if [[ -e "$UNIT_DIR/$SERVICE-crowdsec.service" || -L "$UNIT_DIR/$SERVICE-crowdsec.service" ]] ||
       { [[ "$TEST_MODE" != 1 ]] && [[ -n "$(systemctl show -p FragmentPath --value "$SERVICE-crowdsec.service" 2>/dev/null || true)" ]]; }; then
      fail '服务目录与已启用的拦截统计目录重叠，已保留原目录。'
    fi
    observer_overlap=1
  fi
  if [[ "$component_path" == "$market_state_path" || "$component_path" == "$market_state_path/"* ||
        "$market_state_path" == "${component_path%/}/"* ]]; then fail '行情状态目录须与其他服务目录隔离。'; fi
done

if ((!page_upgrade)); then
  as_root_dir "$APP_DIR" 755
  lock_install
fi
[[ ! -e $revocation_marker ]] || token_revocation_pending=1
if [[ -e $revocation_receipt ]]; then sync "$APP_DIR" || fail '未能确认上次只读令牌吊销的目录同步'; fi
work_dir=$(mktemp -d)
# An exit that bypasses fail (set -e, a signal) still puts imported files back before the backup goes with work_dir;
# the backup is cleared only once the service runs on them. A signal becomes an exit, so the EXIT trap runs.
cleanup_install() {
  trap '' INT TERM HUP
  if ((token_revocation_pending)); then
    printf '只读接口令牌吊销尚未确认。请检查服务与数据目录后重跑安装器，再生成新令牌。\n' >&2 || true
  fi
  if restore_import && ((resume_password_writer)); then
    steady systemctl start "$SERVICE" || log '原执行服务未能恢复启动，请检查服务并重跑安装器。'
  fi
  if [[ -n $password_stage ]]; then rm -rf -- "$password_stage"; fi
  if [[ -n "$backup_dir" && "$restore_failed" == 0 ]]; then rm -rf -- "$backup_dir"; fi
  rm -rf -- "$work_dir"
  flock -u 9
}
trap cleanup_install EXIT
trap 'exit 130' INT TERM HUP

# ---- 1. 校验清单与程序包 ----------------------------------------------------------
# 安装器可独立分发，三个脚本内置同一把 P-256 公钥。先验证原始字节，再解析版本与摘要。
RELEASE_PUBLIC_KEY='MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEVkaGwObWWyj9ZEacgtbVw5P/bsgi4lz4zTBMuPI8nNN3h9nQ8IWdHwS0thFPiixHvrGjHh0Tc0Pi0oD1c34g2g=='
declare -A release_hashes=()
verify_release_manifest() { # 私有临时目录，是否显式在线回退到签名前的固定版本
  local dir=$1 legacy=$2 LC_ALL=C line name
  local header='^# hxx344/trading-platform (v[0-9]+\.[0-9]+\.[0-9]+) [0-9a-f]{40}$'
  local row='^([0-9a-f]{64}) [ *]([A-Za-z0-9][A-Za-z0-9._-]*)$'
  if ((legacy)); then
    [[ $(sha256sum <"$dir/SHA256SUMS") == '2b4dd3643d8d0061378f0503bdddd57c565697e1ef68e55d0bd663cd9e24d274  -' ]] ||
      fail 'v0.296.1 的校验清单与固定摘要不一致。'
    release_version=v0.296.1
  else
    command -v openssl >/dev/null || fail '缺少 openssl，无法验证发布签名。'
    printf '%s\n' '-----BEGIN PUBLIC KEY-----' "$RELEASE_PUBLIC_KEY" '-----END PUBLIC KEY-----' >"$dir/release.pem"
    # P-256 的 DER 签名不超过 72 字节，拒绝验证器可能忽略的尾部数据。
    [[ $(stat -c %s -- "$dir/SHA256SUMS.sig") -le 72 ]] || fail '发布签名长度异常。'
    openssl dgst -sha256 -verify "$dir/release.pem" -signature "$dir/SHA256SUMS.sig" "$dir/SHA256SUMS" >/dev/null ||
      fail 'SHA256SUMS 发布签名校验失败。'
  fi
  # Bash 的 read 会跳过 NUL，拒绝可被不同读取器解析成不同内容的清单。
  if IFS= read -r -d '' _ <"$dir/SHA256SUMS"; then fail '发布清单含非法字符。'; fi
  {
    if ((!legacy)); then
      IFS= read -r line || fail '发布清单缺少版本。'
      [[ $line =~ $header ]] || fail '发布清单的仓库、版本或提交格式不正确。'
      release_version=${BASH_REMATCH[1]}
      if [[ -n $version && $version != "$release_version" ]]; then
        if ((page_upgrade)); then fail "清单版本 $release_version 与页面确认的 $version 不一致。"; fi
        fail "清单版本 $release_version 与指定的 $version 不一致。"
      fi
    fi
    while IFS= read -r line || [[ -n $line ]]; do
      [[ $line =~ $row ]] || fail '发布清单的摘要格式不正确。'
      name=${BASH_REMATCH[2]}
      [[ -z ${release_hashes[$name]:-} ]] || fail "发布清单的文件名重复：$name"
      release_hashes[$name]=${BASH_REMATCH[1]}
    done
  } <"$dir/SHA256SUMS"
}

# Changing only the password or the heartbeat keeps the installed release: nothing is downloaded and the program does
# not change. An installed release from before the heartbeat existed cannot switch it, so that case takes the latest.
# Reconcile .deployment/current and current before accepting any config-only run so a stale current link can never
# silently downgrade components or deployment state.
resolve_installed_root() {
  installed_root="$APP_DIR/current"
  installed_sha=''
  local config_only=0
  if [[ -z "$version$package_dir" ]] && ((!import_workbench)) &&
     ((set_password || token_revocation_pending || watch_change || mev_change || dex_keys_change || backup_change)); then
    config_only=1
  fi
  if ((!config_only)); then
    return 0
  fi
  local has_deployment=0 has_current=0 recorded_root='' current_root='' has_split=0 unconfigured_dex=0
  if ((dex_keys_change)) && ((!set_password && !token_revocation_pending && !watch_change && !mev_change && !backup_change)) &&
     [[ ! -e "$CONF_DIR/config.json" && ! -L "$CONF_DIR/config.json" ]]; then
    unconfigured_dex=1
  fi
  if [[ -L "$APP_DIR/executor" || -L "$APP_DIR/control" || -L "$APP_DIR/market" || -L "$APP_DIR/dex" ]]; then
    has_split=1
  fi
  if [[ -e "$APP_DIR/.deployment" || -L "$APP_DIR/.deployment" ]]; then
    has_deployment=1
    [[ -d "$APP_DIR/.deployment" ]] || fail '部署记录目录异常，请核对后显式指定 --version 或 --package'
    local record="$APP_DIR/.deployment/current"
    if [[ ! -f "$record" || -L "$record" ]] || ! read -r recorded_root <"$record"; then
      fail '无法核对部署记录，请核对后显式指定 --version 或 --package'
    fi
    validate_installed_release_dir "$recorded_root" '部署记录 .deployment/current'
  fi
  if [[ -e "$APP_DIR/current" || -L "$APP_DIR/current" ]]; then
    has_current=1
    [[ -L "$APP_DIR/current" ]] || fail '当前程序路径 current 不是符号链接，请核对后显式指定 --version 或 --package'
    current_root=$(readlink -- "$APP_DIR/current") || fail '无法读取当前程序链接，请核对后显式指定 --version 或 --package'
    validate_installed_release_dir "$current_root" '当前程序链接 current'
  fi
  if ((has_deployment && has_current)); then
    [[ "$current_root" == "$recorded_root" ]] ||
      fail '当前程序链接 current 与部署记录 .deployment/current 不一致，已停止仅改配置以防误切版本；请核对后显式指定 --version 或 --package'
    installed_root=$recorded_root
  elif ((has_deployment)); then
    if ((unconfigured_dex)); then
      installed_root=$recorded_root
    else
      fail '当前程序链接 current 缺失但存在部署记录，已停止仅改配置；请核对后显式指定 --version 或 --package'
    fi
  elif ((has_current)); then
    if ((has_split && !unconfigured_dex)); then
      fail '已装拆分组件缺少部署记录 .deployment，已停止仅改配置；请核对后显式指定 --version 或 --package'
    fi
    installed_root=$current_root
  else
    if ((has_split)); then
      fail '已装拆分组件缺少 current 与部署记录 .deployment，已停止仅改配置；请核对后显式指定 --version 或 --package'
    fi
    return 0
  fi
  read -r installed_sha _ <"$installed_root/.package-sha256" || fail '无法读取已装版本的程序包摘要'
}
resolve_installed_root
keep_installed=0
if [[ -z "$version$package_dir" && "$installed_sha" =~ ^[a-f0-9]{64}$ ]]; then
  if ((set_password || token_revocation_pending || watch_change || mev_change || dex_keys_change || backup_change)); then keep_installed=1; fi
  # Monotonic downgrade: any requested feature missing from the installed release (or an import) forces an upgrade.
  if ((import_workbench)); then keep_installed=0; fi
  if ((watch_change)) && [[ ! -f "$installed_root/src/service/watch-config.ts" ]]; then keep_installed=0; fi
  if ((set_mev)) && [[ ! -f "$installed_root/src/service/mev-setup.ts" ]]; then keep_installed=0; fi
  if ((set_mev_remote)) && ! grep -q -- '--worker-url' "$installed_root/src/service/mev-setup.ts" 2>/dev/null; then keep_installed=0; fi
  if ((set_dex_keys)) && [[ ! -f "$installed_root/src/dex/keys-setup.ts" ]]; then keep_installed=0; fi
  if ((enable_backup)) && [[ ! -f "$installed_root/deploy/backup.sh" || ! -f "$installed_root/deploy/$SERVICE-backup.service" || ! -f "$installed_root/deploy/$SERVICE-backup.timer" ]]; then keep_installed=0; fi
fi
if ((keep_installed)); then
  expected=$installed_sha
  source_label='当前已装版本'
else
  legacy_pin=0
  if [[ -n "$package_dir" ]]; then
    [[ -f "$package_dir/SHA256SUMS" && -f "$package_dir/trading-platform.tar.gz" ]] || fail "$package_dir 里缺少 SHA256SUMS 或 trading-platform.tar.gz"
    [[ -f "$package_dir/SHA256SUMS.sig" ]] || fail "$package_dir 里缺少签名 SHA256SUMS.sig"
    cp -- "$package_dir/SHA256SUMS" "$package_dir/SHA256SUMS.sig" "$work_dir/"
    source_label="本地目录 $package_dir"
  else
    if [[ -n "$version" ]]; then base="$RELEASE_BASE/download/$version"; source_label="版本 $version"; else base="$RELEASE_BASE/latest/download"; source_label='最新正式版'; fi
    fetch "$base/SHA256SUMS" "$work_dir/SHA256SUMS"
    if ((explicit_version)) && [[ $version == v0.296.1 ]] && ((!page_upgrade)); then legacy_pin=1
    else fetch "$base/SHA256SUMS.sig" "$work_dir/SHA256SUMS.sig"; fi
  fi
  verify_release_manifest "$work_dir" "$legacy_pin"
  # The bootstrap pins the resolved latest tag. Only an explicit --version or --package allows a downgrade.
  if ((!explicit_version)) && [[ -z $package_dir ]]; then
    # A repair can encounter a lost or stale current link. The persisted activation record
    # and the link independently constrain the default target, even if they disagree.
    check_installed_version() {
      local dir=$1 installed_tag
      if [[ ! -f "$dir/VERSION" || -L "$dir/VERSION" ]] || ! read -r installed_tag _ <"$dir/VERSION"; then
        fail '无法读取已装版本，请核对部署后显式指定 --version 或 --package。'
      fi
      [[ $installed_tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail '已装版本格式无效。'
      printf '%s\n' "$installed_tag" "$release_version" | LC_ALL=C sort -V -C || fail "最新发布 $release_version 低于已装版本 $installed_tag，回退请显式指定 --version。"
    }
    if [[ -e "$APP_DIR/.deployment" || -L "$APP_DIR/.deployment" ]]; then
      record="$APP_DIR/.deployment/current"
      if [[ ! -f $record || -L $record ]] || ! read -r recorded_root <"$record"; then
        fail '无法核对部署记录，请显式指定 --version 或 --package。'
      fi
      [[ "$recorded_root" == "$APP_DIR/releases/"* && "$(readlink -f -- "$recorded_root")" == "$recorded_root" ]] ||
        fail '部署记录中的程序目录不可用，请核对后显式指定 --version 或 --package。'
      check_installed_version "$recorded_root"
    elif [[ ! -d "$APP_DIR/current" && ( -L "$APP_DIR/executor" || -L "$APP_DIR/control" ) ]]; then
      fail '已装组件缺少部署记录，请核对后显式指定 --version 或 --package。'
    fi
    if [[ -e "$APP_DIR/current" || -L "$APP_DIR/current" ]]; then
      check_installed_version "$APP_DIR/current"
    fi
  fi
  # 页面助手和安装器分别下载清单，两次读到的内容必须完全一致。
  if [[ -v TP_VERIFIED_SUMS_SHA256 ]]; then
    [[ $TP_VERIFIED_SUMS_SHA256 =~ ^[a-fA-F0-9]{64}$ && $(sha256sum <"$work_dir/SHA256SUMS") == "${TP_VERIFIED_SUMS_SHA256,,}  -" ]] ||
      fail '发布清单与更新助手验证的摘要不一致。'
  fi
  expected=${release_hashes[trading-platform.tar.gz]:-}
  [[ -n "$expected" ]] || fail '校验清单里没有程序包的 SHA-256。'
fi
release_dir="$APP_DIR/releases/${expected:0:16}"
if [[ -d "$release_dir" && "$(cat "$release_dir/.package-sha256" 2>/dev/null || true)" != "$expected" ]]; then
  # A damaged marker or an abbreviated-name collision must not remove a package a live process may still use.
  release_dir="$APP_DIR/releases/$expected"
fi
current_sha=$(cat "$APP_DIR/current/.package-sha256" 2>/dev/null || true)
# The release `current` points at, if it is one of ours; a missing link or anything else is no version to roll back to.
previous_dir=''
if [[ -L "$APP_DIR/current" ]]; then
  target=$(readlink "$APP_DIR/current")
  [[ "$target" == "$APP_DIR/releases/"* && -d "$target" ]] && previous_dir=$target
fi
if ((keep_installed)); then
  if [[ "$installed_root" != "$APP_DIR/current" ]]; then previous_dir=$installed_root; fi
  [[ -n "$previous_dir" && "$(cat "$previous_dir/.package-sha256" 2>/dev/null)" == "$expected" ]] || fail '找不到当前已装版本的目录，请加 --version 或 --package 指定要用的版本'
  release_dir=$previous_dir
fi

as_root_dir "$APP_DIR/releases" 755
if [[ -f "$release_dir/.package-sha256" && "$(cat "$release_dir/.package-sha256")" == "$expected" ]]; then
  [[ "$current_sha" == "$expected" ]] && skipped+=('程序包（未变化）')
else
  [[ ! -e "$release_dir" ]] || fail "已有版本目录 $release_dir 校验标记异常，已保留原目录。"
  if [[ -n "$package_dir" ]]; then cp -- "$package_dir/trading-platform.tar.gz" "$work_dir/package.tar.gz"
  else log "下载程序包（$source_label）。"; fetch "$base/trading-platform.tar.gz" "$work_dir/package.tar.gz"; fi
  (cd "$work_dir" && printf '%s  %s\n' "$expected" package.tar.gz | sha256sum --check --status) || fail '程序包 SHA-256 与校验清单不一致。'
  mkdir "$work_dir/extract"
  tar -xzf "$work_dir/package.tar.gz" -C "$work_dir/extract" --no-same-owner --no-same-permissions
  [[ -f "$work_dir/extract/trading-platform/VERSION" && -f "$work_dir/extract/trading-platform/src/service/main.ts" ]] || fail '程序包结构不完整。'
  printf '%s\n' "$expected" >"$work_dir/extract/trading-platform/.package-sha256"
  chmod -R u=rwX,go=rX "$work_dir/extract/trading-platform"
  rm -rf "$release_dir.staging"
  mv "$work_dir/extract/trading-platform" "$release_dir.staging"
  [[ "$TEST_MODE" == 1 ]] || chown -R root:root "$release_dir.staging"
  mv "$release_dir.staging" "$release_dir"
fi
new_version=$(head -n1 "$release_dir/VERSION")
if ((!keep_installed)); then
  read -r packaged_version _ <<<"$new_version"
  [[ "$packaged_version" == "$release_version" ]] || fail "程序包版本 $packaged_version 与清单版本 $release_version 不一致"
fi
read_value() { if [[ -f "$1" ]]; then cat "$1"; fi; }
split=0
if [[ -e "$release_dir/src/control" || -e "$release_dir/deploy/$CONTROL.service" || -e "$release_dir/.control-sha256" ]]; then
  split=1
  [[ -f "$release_dir/src/control/main.ts" && -f "$release_dir/src/control/probe.ts" && -f "$release_dir/deploy/$CONTROL.service" &&
     "$(read_value "$release_dir/.executor-sha256")" =~ ^[0-9a-f]{64}$ && "$(read_value "$release_dir/.control-sha256")" =~ ^[0-9a-f]{64}$ ]] ||
    fail '控制面与执行面程序包不完整，未切换版本。'
fi
if [[ -e "$release_dir/src/market" || -e "$release_dir/deploy/$MARKET.service" || -e "$release_dir/.market-sha256" ]]; then
  [[ "$split" == 1 && -f "$release_dir/src/market/main.ts" && -f "$release_dir/src/market/probe.ts" &&
     -f "$release_dir/deploy/$MARKET.service" && "$(read_value "$release_dir/.market-sha256")" =~ ^[0-9a-f]{64}$ ]] ||
    fail '公开行情组件程序包不完整，未切换版本。'
fi
if [[ -e "$release_dir/src/dex" || -e "$release_dir/deploy/$DEX.service" || -e "$release_dir/.dex-sha256" ]]; then
  [[ "$split" == 1 && -f "$release_dir/src/dex/main.ts" && -f "$release_dir/src/dex/probe.ts" && -f "$release_dir/src/dex/move-db.ts" &&
     -f "$release_dir/deploy/$DEX.service" && "$(read_value "$release_dir/.dex-sha256")" =~ ^[0-9a-f]{64}$ ]] ||
    fail 'DEX 价差组件程序包不完整，未切换版本。'
fi
if ((enable_backup)); then
  [[ -f "$release_dir/deploy/backup.sh" && -f "$release_dir/deploy/$SERVICE-backup.service" && -f "$release_dir/deploy/$SERVICE-backup.timer" ]] ||
    fail "版本 $new_version 不含自动备份组件，请用最新版本启用"
  validate_backup_paths || fail '自动备份目录参数无效，未切换版本。'
fi

# ---- 2. Node.js -------------------------------------------------------------------
node_supported() {
  local found
  found=$("$1" -p 'process.versions.node' 2>/dev/null) || return 1
  [[ "$found" =~ ^24\.([0-9]+)\.[0-9]+$ ]] && ((BASH_REMATCH[1] >= 15))
}
ensure_node() {
  local candidate machine archive runtime_dir checksum
  if [[ "$TEST_MODE" == 1 && -n "${TP_NODE_BIN:-}" ]]; then NODE_BIN=$TP_NODE_BIN; node_supported "$NODE_BIN" || fail 'TP_NODE_BIN 不是 Node 24.15+。'; return; fi
  candidate=$(command -v node || true)
  [[ -z "$candidate" ]] || candidate=$(realpath "$candidate")
  # The service account cannot reach home directories (ProtectHome), so a node there is not used.
  if [[ -n "$candidate" && "$candidate" != /root/* && "$candidate" != /home/* ]] && node_supported "$candidate"; then NODE_BIN=$candidate; return; fi
  case "$(uname -m)" in x86_64) machine=x64 ;; aarch64|arm64) machine=arm64 ;; *) fail '自动安装 Node.js 只支持 x64 与 arm64。' ;; esac
  archive="node-v${NODE_VERSION}-linux-${machine}.tar.xz"
  runtime_dir="$APP_DIR/runtime/node-v${NODE_VERSION}-linux-${machine}"
  if [[ ! -x "$runtime_dir/bin/node" ]] || ! node_supported "$runtime_dir/bin/node"; then
    command -v xz >/dev/null || fail '缺少命令 xz（解压 Node.js 需要）'
    log "下载 Node.js $NODE_VERSION（约 30 MB）并核验官方 SHA-256。"
    # nodejs.org/dist/v24.15.0/SHASUMS256.txt, pinned with the version.
    case "$archive" in
      node-v24.15.0-linux-x64.tar.xz) checksum=472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6 ;;
      node-v24.15.0-linux-arm64.tar.xz) checksum=f3d5a797b5d210ce8e2cb265544c8e482eaedcb8aa409a8b46da7e8595d0dda0 ;;
      *) fail '缺少此版本 Node.js 包的固定校验值' ;;
    esac
    fetch "https://nodejs.org/dist/v${NODE_VERSION}/${archive}" "$work_dir/$archive"
    (cd "$work_dir" && printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status) || fail 'Node.js 包 SHA-256 不一致。'
    as_root_dir "$APP_DIR/runtime" 755
    rm -rf "$runtime_dir"
    tar -xJf "$work_dir/$archive" -C "$APP_DIR/runtime" --no-same-owner
    changes+=("Node.js $NODE_VERSION")
  fi
  NODE_BIN="$runtime_dir/bin/node"
  node_supported "$NODE_BIN" || fail 'Node.js 版本不满足 24.15+。'
}
ensure_node

# ---- 3. 系统账号与目录 -------------------------------------------------------------
if [[ "$TEST_MODE" != 1 ]] && ! getent passwd "$SERVICE_USER" >/dev/null; then
  useradd --system --user-group --no-create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
  changes+=("系统账号 $SERVICE_USER")
fi
as_root_dir "$CONF_DIR" 750 root "$SERVICE_USER"
as_root_dir "$DATA_DIR" 700 "$SERVICE_USER" "$SERVICE_USER"
as_root_dir "$IMPORT_DIR" 770 root "$SERVICE_USER"
ensure_backup_status_dir || fail '备份状态目录未通过安全校验'
CONTROL_UID='' CONTROL_GID=''
if ((split)) || [[ -f "$APP_DIR/control/.control-sha256" ]]; then
  if [[ "$TEST_MODE" == 1 ]]; then CONTROL_UID=$(id -u); CONTROL_GID=$(id -g)
  else
    getent group "$IPC_GROUP" >/dev/null || groupadd --system "$IPC_GROUP"
    if ! getent passwd "$CONTROL_USER" >/dev/null; then
      useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$CONTROL_USER"
      changes+=("系统账号 $CONTROL_USER")
    fi
    CONTROL_UID=$(id -u "$CONTROL_USER"); CONTROL_GID=$(id -g "$CONTROL_USER")
    [[ "$CONTROL_UID" != 0 && "$CONTROL_UID" != "$(id -u "$SERVICE_USER")" &&
       " $(id -G "$CONTROL_USER") " != *" $(id -g "$SERVICE_USER") "* &&
       " $(id -G "$SERVICE_USER") " != *" $CONTROL_GID "* &&
       "$CONTROL_GID" == "$(getent group "$CONTROL_USER" | cut -d: -f3)" ]] || fail '两个服务须使用不同的专用账户及私有组。'
  fi
  [[ "$UPDATE_DIR" == /* ]] || fail '更新交接目录须为绝对路径。'
  update_path=$(realpath -m "$UPDATE_DIR")
  protected_dirs=("$APP_DIR" "$CONF_DIR" "$DATA_DIR" "$IMPORT_DIR" /run/trading-platform /run/trading-platform-market /run/trading-platform-dex "$DEX_STATE")
  old_units=("$UNIT_FILE")
  if [[ "$TEST_MODE" != 1 ]]; then
    protected_dirs+=("$UNIT_DIR" /etc/systemd/system /opt/trading-platform /etc/trading-platform /var/lib/trading-platform /var/lib/trading-platform-import)
    [[ "$UNIT_FILE" == "/etc/systemd/system/$SERVICE.service" ]] || old_units+=("/etc/systemd/system/$SERVICE.service")
  fi
  # Keep previous non-standard locations protected when this invocation changes a directory override.
  for unit in "${old_units[@]}"; do
    [[ -f "$unit" ]] || continue
    while IFS= read -r old_dir; do protected_dirs+=("$old_dir"); done < <(awk '/^ExecStart=/ {
      for (i=1; i<=NF; i++) {
        if ($i == "--data-dir" || $i == "--import-dir") print $(i+1);
        if ($i == "--config") { dir=$(i+1); sub(/\/[^/]+$/, "", dir); print dir; }
        if ($i ~ /\/(current|executor)\/src\/service\/main[.]ts$/) { dir=$i; sub(/\/(current|executor)\/src\/service\/main[.]ts$/, "", dir); print dir; }
      }
    }' "$unit")
  done
  for protected in "${protected_dirs[@]}"; do
    protected_path=$(realpath -m "$protected")
    [[ "$update_path" != / && "$update_path" != "$protected_path" && "$protected_path" != "$update_path/"* &&
       "$update_path" != "$protected_path/"* ]] || fail '更新交接目录须与程序、配置、执行数据和导入交接目录隔离。'
  done
  # The root update helper uses lstat on the directory and its immediate parent. Check the same parent before
  # provisioning the leaf: install -d would otherwise follow a link or create a missing directory chain.
  expected_owner=0
  [[ "$TEST_MODE" != 1 ]] || expected_owner=$(id -u)
  update_parent=$(dirname -- "$UPDATE_DIR")
  if [[ ! -d "$update_parent" || -L "$update_parent" || "$(stat -c %u -- "$update_parent")" != "$expected_owner" ]] ||
      ! mode_denies_other_writers "$update_parent"; then
    fail "更新交接目录的父目录 $update_parent 须已存在、由安装账户所有，且不是符号链接，组和其他人不可写。"
  fi
  # Never take over another existing directory (including paths used by an older install with other overrides).
  # An existing handoff is already provisioned for the dedicated group. Leave its ownership and mode untouched.
  if [[ -e "$UPDATE_DIR" || -L "$UPDATE_DIR" ]]; then
    [[ -d "$UPDATE_DIR" && ! -L "$UPDATE_DIR" && "$(stat -c '%u:%g %a' "$UPDATE_DIR")" == "$expected_owner:$CONTROL_GID 770" ]] ||
      fail "已有的 $UPDATE_DIR 不属于专用更新交接目录，请指定独立新目录。"
  else
    as_root_dir "$UPDATE_DIR" 770 root "$CONTROL_USER"
  fi
fi
ensure_market_account() {
  local target=$1 market_uid market_gid market_groups market_ipc_gid members member gid
  local -a ipc_members
  # Validate the release about to take ownership, including an automatic rollback. Removing the market unit
  # must remain possible even if another local account has since joined its socket group.
  [[ "$TEST_MODE" != 1 && -f "$target/.market-sha256" ]] || return 0
  getent group "$MARKET_IPC_GROUP" >/dev/null || groupadd --system "$MARKET_IPC_GROUP" || return 1
  if ! getent passwd "$MARKET_USER" >/dev/null; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$MARKET_USER" || return 1
    changes+=("系统账号 $MARKET_USER")
  fi
  market_uid=$(id -u "$MARKET_USER") || return 1
  market_gid=$(id -g "$MARKET_USER") || return 1
  IFS=: read -r _ _ market_ipc_gid members <<<"$(getent group "$MARKET_IPC_GROUP")"
  [[ "$market_ipc_gid" =~ ^[0-9]+$ && "$market_uid" != 0 && "$market_uid" != "$(id -u "$SERVICE_USER")" && "$market_uid" != "$CONTROL_UID" &&
     "$market_gid" == "$(getent group "$MARKET_USER" | cut -d: -f3)" && "$market_gid" != "$market_ipc_gid" &&
     " $(id -G "$CONTROL_USER") " != *" $market_ipc_gid "* ]] || { log '行情服务须使用独立的账户和通信组。'; return 1; }
  for gid in 0 "$(id -g "$SERVICE_USER")" "$CONTROL_GID" "$(getent group "$IPC_GROUP" | cut -d: -f3)" \
      "$(getent group "$DEX_USER" | cut -d: -f3)" "$(getent group "$DEX_IPC_GROUP" | cut -d: -f3)"; do
    [[ -z "$gid" || ( "$market_gid" != "$gid" && "$market_ipc_gid" != "$gid" ) ]] || { log '行情服务不能共用交易、控制、DEX 价差或特权组。'; return 1; }
  done
  # A pre-existing group can also grant socket access through an unrelated account's primary GID.
  IFS=, read -r -a ipc_members <<<"$members"
  for member in "${ipc_members[@]}"; do
    [[ "$member" == "$MARKET_USER" || "$member" == "$SERVICE_USER" ]] || { log '行情通信组已授予其他账户，请恢复专用组后再安装。'; return 1; }
  done
  getent passwd | awk -F: -v gid="$market_ipc_gid" -v market="$MARKET_USER" -v executor="$SERVICE_USER" \
    '$4 == gid && $1 != market && $1 != executor { bad=1 } END { exit bad }' || { log '行情通信组已用作其他账户的主组，请恢复专用组后再安装。'; return 1; }
  # systemd adds a user's login groups to its service groups. An existing account must not bring unrelated access.
  market_groups=$(id -G "$MARKET_USER") || return 1
  for gid in $market_groups; do
    [[ "$gid" == "$market_gid" || "$gid" == "$market_ipc_gid" ]] || { log '行情账户已加入其他组，请恢复专用账户后再安装。'; return 1; }
  done
}
ensure_market_account "$release_dir" || fail '目标版本的行情账户未通过核验，已保留当前服务。'
# The DEX spread service (docs/dexspread.md 11.9) gets the same checks as the market account. The executor unit names its
# socket group, so the account and groups exist whenever the release carries the component, even with the module off.
ensure_dex_account() {
  local target=$1 dex_uid dex_gid dex_groups dex_ipc_gid members member gid
  local -a ipc_members
  [[ "$TEST_MODE" != 1 && -f "$target/.dex-sha256" ]] || return 0
  getent group "$DEX_IPC_GROUP" >/dev/null || groupadd --system "$DEX_IPC_GROUP" || return 1
  if ! getent passwd "$DEX_USER" >/dev/null; then
    useradd --system --user-group --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$DEX_USER" || return 1
    changes+=("系统账号 $DEX_USER")
  fi
  dex_uid=$(id -u "$DEX_USER") || return 1
  dex_gid=$(id -g "$DEX_USER") || return 1
  IFS=: read -r _ _ dex_ipc_gid members <<<"$(getent group "$DEX_IPC_GROUP")"
  [[ "$dex_ipc_gid" =~ ^[0-9]+$ && "$dex_uid" != 0 && "$dex_uid" != "$(id -u "$SERVICE_USER")" && "$dex_uid" != "$CONTROL_UID" &&
     "$dex_gid" == "$(getent group "$DEX_USER" | cut -d: -f3)" && "$dex_gid" != "$dex_ipc_gid" &&
     " $(id -G "$CONTROL_USER") " != *" $dex_ipc_gid "* ]] || { log 'DEX 价差服务须使用独立的账户和通信组。'; return 1; }
  if getent passwd "$MARKET_USER" >/dev/null; then
    [[ "$dex_uid" != "$(id -u "$MARKET_USER")" && " $(id -G "$MARKET_USER") " != *" $dex_ipc_gid "* ]] || { log 'DEX 价差服务不能与行情服务共用账户或通信组。'; return 1; }
  fi
  for gid in 0 "$(id -g "$SERVICE_USER")" "$CONTROL_GID" "$(getent group "$IPC_GROUP" | cut -d: -f3)" \
      "$(getent group "$MARKET_USER" | cut -d: -f3)" "$(getent group "$MARKET_IPC_GROUP" | cut -d: -f3)"; do
    [[ -z "$gid" || ( "$dex_gid" != "$gid" && "$dex_ipc_gid" != "$gid" ) ]] || { log 'DEX 价差服务不能共用交易、控制、行情或特权组。'; return 1; }
  done
  IFS=, read -r -a ipc_members <<<"$members"
  for member in "${ipc_members[@]}"; do
    [[ "$member" == "$DEX_USER" || "$member" == "$SERVICE_USER" ]] || { log 'DEX 价差通信组已授予其他账户，请恢复专用组后再安装。'; return 1; }
  done
  getent passwd | awk -F: -v gid="$dex_ipc_gid" -v dex="$DEX_USER" -v executor="$SERVICE_USER" \
    '$4 == gid && $1 != dex && $1 != executor { bad=1 } END { exit bad }' || { log 'DEX 价差通信组已用作其他账户的主组，请恢复专用组后再安装。'; return 1; }
  dex_groups=$(id -G "$DEX_USER") || return 1
  for gid in $dex_groups; do
    [[ "$gid" == "$dex_gid" || "$gid" == "$dex_ipc_gid" ]] || { log 'DEX 价差账户已加入其他组，请恢复专用账户后再安装。'; return 1; }
  done
}
ensure_dex_account "$release_dir" || fail '目标版本的 DEX 价差账户未通过核验，已保留当前服务。'
for name in config secrets; do
  example="$release_dir/deploy/$name.example.json"
  if ! cmp -s "$example" "$CONF_DIR/$name.example.json"; then install -m 644 "$example" "$CONF_DIR/$name.example.json"; fi
done
plain_or_absent() {
  [[ ! -L "$1" && ( ! -e "$1" || ( -f "$1" && "$(stat -c %h -- "$1")" == 1 ) ) ]]
}
# Config and its parent are fixed by the installer. A service-owned config must never nominate another
# account's file for takeover. A root-provisioned config can explicitly name a new custom key file beside it.
managed_secret=''
select_managed_secret() {
  local file name config_owner target_owner
  managed_secret=''
  for file in config.json secrets.json login-password; do
    plain_or_absent "$CONF_DIR/$file" || fail "$file 须为普通文件且只有一个硬链接"
  done
  [[ -f "$CONF_DIR/config.json" ]] || return 0
  file=$("$NODE_BIN" -e 'try { const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).secretsFile;
    if(typeof s==="string"){ if(/[\x00-\x1f\x7f]/u.test(s)) process.exit(1); process.stdout.write(s); } } catch {}' "$CONF_DIR/config.json") || fail '密钥文件路径含无效字符'
  [[ -n "$file" ]] || return 0
  [[ "$file" == /* && "$file" != *//* && "$file/" != */./* && "$file/" != */../* ]] || fail '密钥文件须使用规范的绝对路径'
  if [[ "$file" != "$CONF_DIR/"* ]]; then
    log "密钥文件在配置目录之外，未调整属主与权限；仅由服务账户按原权限读取。"
    return 0
  fi
  name=${file#"$CONF_DIR/"}
  case "$name" in ''|.*|*/*|config.json|login-password|environment|config.example.json|secrets.example.json|*.import.*|*.import-old.*)
    fail '密钥文件须为配置目录内独立的普通文件，不能使用保留名称、子目录或路径别名' ;; esac
  plain_or_absent "$file" || fail '密钥文件须为普通文件且只有一个硬链接'
  if [[ "$name" != secrets.json && -e "$file" ]]; then
    config_owner=$(stat -c %u -- "$CONF_DIR/config.json"); target_owner=$(stat -c %u -- "$file")
    if [[ "$target_owner" != "$service_uid" ]]; then
      if [[ "$config_owner" != "$(id -u)" || "$target_owner" != "$config_owner" ]] ||
        ! mode_denies_other_writers "$CONF_DIR/config.json" || ! mode_denies_other_writers "$file"; then
        fail '服务配置不能接管其他账户的自定义密钥文件，请由管理员确认属主'
      fi
      # For first adoption, validate the explicitly provisioned pair on root-private copies. This
      # also works with older release parsers that check the caller's UID when opening secrets.
      "$NODE_BIN" --input-type=module - "$release_dir" "$CONF_DIR/config.json" "$file" "$work_dir" <<'JS' || fail '自定义密钥文件与服务配置未通过校验，已保留原属主和权限'
import { copyFileSync, chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const [root, config, keys, work] = process.argv.slice(2);
const dir = mkdtempSync(join(work, 'check-keys-'));
try {
  if ([config, keys].some(path => statSync(path).size > 65536)) throw new Error();
  const { parseServiceConfig, loadServiceSecrets } = await import(pathToFileURL(join(root, 'src/service/config.ts')));
  const parsed = parseServiceConfig(JSON.parse(readFileSync(config, 'utf8')));
  if (parsed.secretsFile !== keys) throw new Error();
  const copy = join(dir, 'keys');
  copyFileSync(keys, copy); chmodSync(copy, 0o600);
  loadServiceSecrets({ ...parsed, secretsFile: copy });
} catch { process.exitCode = 1; }
finally { rmSync(dir, { recursive: true, force: true }); }
JS
    fi
  fi
  managed_secret=$name
}
if [[ "$TEST_MODE" == 1 ]]; then service_uid=$(id -u); else service_uid=$(id -u "$SERVICE_USER"); fi
select_managed_secret

# The originals stay behind a root-only directory on persistent storage. A manifest entry without
# a matching file means the original was absent. Ownership and permissions are part of the backup.
ensure_backup_dir() {
  if [[ -z "$backup_dir" ]]; then
    backup_dir=$(mktemp -d "$APP_DIR/.config-recovery.XXXXXXXX") || fail '无法创建私有配置恢复目录'
    # A default ACL replaces the process umask when the shell creates a file; request the mode explicitly.
    install -m 600 /dev/null "$backup_dir/.files" || fail '无法建立私有配置备份清单'
  fi
}
backup_names() {
  local what=$1 name existing present; shift
  ensure_backup_dir
  for name in "$@"; do
    [[ -n "$name" ]] || continue
    for existing in "${config_backup_names[@]}"; do [[ "$name" != "$existing" ]] || continue 2; done
    present=0
    if [[ -f "$CONF_DIR/$name" ]]; then
      cp --preserve=all -- "$CONF_DIR/$name" "$backup_dir/$name" || fail '无法保存配置原件'
      sync "$backup_dir/$name" || fail '无法同步配置原件'
      present=1
    fi
    printf '%s\n' "$name" >>"$backup_dir/.files" || fail '无法记录配置原件'
    config_backup_names+=("$name"); config_backup_present+=("$present")
  done
  sync "$backup_dir/.files" "$backup_dir" "$APP_DIR" || fail '无法持久保存配置原件'
  import_backup="$backup_dir"
  backup_what=${backup_what:+$backup_what与}$what
}
backup_conf_files() {
  backup_names "$1" config.json secrets.json "$managed_secret"
}
# Copy only whole EnvironmentFile assignments. An allowed-looking line inside a private quoted or continued
# value belongs to the private key. Preserve quoting for systemd and never pass private values on a command line.
project_environment() {
  if [[ -e "$CONF_DIR/environment" || -L "$CONF_DIR/environment" ]]; then
    if ! plain_or_absent "$CONF_DIR/environment" || [[ "$(stat -c %u -- "$CONF_DIR/environment")" != "$(id -u)" ]] ||
      ! mode_denies_other_writers "$CONF_DIR/environment"; then
      log 'environment 须由安装账户所有、只有一个硬链接且组和其他人不可写'; return 1
    fi
  fi
  "$NODE_BIN" --input-type=module - "$CONF_DIR/environment" "$1" <<'JS'
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [file, out] = process.argv.slice(2);
const source = existsSync(file) ? readFileSync(file, 'utf8').split('\0', 1)[0] : '';
const proxyKeys = new Set(['NODE_USE_ENV_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']);
const marketKeys = new Set(['COINGECKO_DEMO_API_KEY', 'PERPETUAL_COIN_IDS']);
const execution = createHash('sha256');
let proxy = '', market = '';
const newline = ch => ch === '\n' || ch === '\r';
for (let start = 0; start < source.length;) {
  let lineEnd = start;
  while (lineEnd < source.length && !newline(source[lineEnd])) lineEnd++;
  const line = source.slice(start, lineEnd), equals = line.indexOf('=');
  if (equals < 0 || /^[\t\v\f ]*[#;]/.test(line)) { start = lineEnd + 1; continue; }
  const key = line.slice(0, equals).trim();
  let end = start + equals + 1, mode = 'leading';
  for (; end < source.length; end++) {
    const ch = source[end];
    if (ch === '\\' && mode !== "'") { if (mode === 'leading') mode = 'raw'; end++; continue; }
    if (mode === '"' || mode === "'") { if (ch === mode) mode = 'leading'; continue; }
    if (newline(ch)) break;
    if (mode === 'leading' && !/[\t\v\f ]/.test(ch)) mode = ch === '"' || ch === "'" ? ch : 'raw';
  }
  const record = source.slice(start, end) + '\n';
  if (proxyKeys.has(key)) proxy += record;
  if (proxyKeys.has(key) || marketKeys.has(key)) market += record;
  if (!marketKeys.has(key)) execution.update(record);
  start = end + 1;
}
writeFileSync(join(out, 'control-proxy.env'), proxy, { mode: 0o600 });
if (existsSync(join(out, 'dex'))) writeFileSync(join(out, 'dex.env'), proxy, { mode: 0o600 });
if (existsSync(join(out, 'market'))) {
  writeFileSync(join(out, 'market.env'), market, { mode: 0o600 });
  writeFileSync(join(out, 'executor-env-key'), execution.digest('hex') + '\n', { mode: 0o600 });
}
JS
}
# Run as root: it reads the workbench's database and environment, and writes both files as root 600; the takeover
# below then hands them to the service account. A failed import writes nothing and stops the install.
if ((import_workbench)); then
  [[ -f "$release_dir/src/service/import-workbench.ts" ]] || fail "版本 $new_version 不支持 --import-workbench，请用最新版本导入"
  if ((import_oil)); then grep -q 'readWorkbenchOil' "$release_dir/src/service/import-workbench.ts" || fail "版本 $new_version 不支持 --oil，请用最新版本导入"; fi
  if ((import_options)); then grep -q 'readWorkbenchOptions' "$release_dir/src/service/import-workbench.ts" || fail "版本 $new_version 不支持 --options，请用最新版本导入"; fi
  if ((import_monitor)); then grep -q 'readWorkbenchMonitor' "$release_dir/src/service/import-workbench.ts" || fail "版本 $new_version 不支持 --monitor，请用最新版本导入"; fi
  if ((import_monitor_alerts)); then grep -q 'readWorkbenchAlerts' "$release_dir/src/service/import-workbench.ts" || fail "版本 $new_version 不支持 --monitor-alerts，请用最新版本导入"; fi
  if ((import_monitor_variational)); then grep -q 'readWorkbenchVariational' "$release_dir/src/service/import-workbench.ts" || fail "版本 $new_version 不支持 --monitor-variational，请用最新版本导入"; fi
  if ((import_monitor_paper)); then grep -q 'readWorkbenchPaper' "$release_dir/src/service/import-workbench.ts" || fail "版本 $new_version 不支持 --monitor-paper，请用最新版本导入"; fi
  if ((import_monitor_settings)); then grep -q 'inspectPerpetualImport' "$release_dir/src/service/import-workbench.ts" || fail "版本 $new_version 不支持 --monitor-settings，请用最新版本导入"; fi
  if ((import_asset)); then grep -q 'readWorkbenchAsset' "$release_dir/src/service/import-workbench.ts" || fail "版本 $new_version 不支持 --asset，请用最新版本导入"; fi
  backup_conf_files 导入
  import_args=(--config "$CONF_DIR/config.json" --workbench-env "$WORKBENCH_ENV")
  [[ -z "$workbench_data" ]] || import_args+=(--workbench-data "$workbench_data")
  ((!import_oil)) || import_args+=(--oil)
  ((!import_options)) || import_args+=(--options)
  ((!import_monitor)) || import_args+=(--monitor)
  ((!import_monitor_alerts)) || import_args+=(--monitor-alerts)
  ((!import_monitor_variational)) || import_args+=(--monitor-variational)
  ((!import_monitor_paper)) || import_args+=(--monitor-paper)
  ((!import_monitor_settings)) || import_args+=(--monitor-settings)
  # The ledger, the alert tiers, the Var token and the pending paper records go into the service's data directory, written
  # by the importer as that directory's owner.
  ((!import_asset)) || import_args+=(--asset)
  ((!import_asset && !import_monitor_alerts && !import_monitor_variational && !import_monitor_paper && !import_monitor_settings)) || import_args+=(--data-dir "$DATA_DIR")
  [[ -z "$asset_owner" ]] || import_args+=(--asset-owner "$asset_owner")
  # The service's proxy settings only (KEY=VALUE lines, exported in-subshell so nothing enters argv): importing options reads Bybit once.
  (
    cd /
    if [[ -f "$CONF_DIR/environment" ]]; then
      mkdir "$work_dir/import-proxy"
      project_environment "$work_dir/import-proxy" || exit 1
      while IFS= read -r env_line || [[ -n "$env_line" ]]; do
        env_line=${env_line%$'\r'}
        [[ "$env_line" =~ ^[[:space:]]*(NODE_USE_ENV_PROXY|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|http_proxy|https_proxy|all_proxy|no_proxy)=(.*)$ ]] || continue
        env_key=${BASH_REMATCH[1]} env_value=${BASH_REMATCH[2]}
        if [[ "$env_value" =~ ^\"(.*)\"$ || "$env_value" =~ ^\'(.*)\'$ ]]; then env_value=${BASH_REMATCH[1]}; fi
        case "$env_key" in
          NODE_USE_ENV_PROXY) export NODE_USE_ENV_PROXY="$env_value" ;;
          HTTP_PROXY) export HTTP_PROXY="$env_value" ;;
          HTTPS_PROXY) export HTTPS_PROXY="$env_value" ;;
          ALL_PROXY) export ALL_PROXY="$env_value" ;;
          NO_PROXY) export NO_PROXY="$env_value" ;;
          http_proxy) export http_proxy="$env_value" ;;
          https_proxy) export https_proxy="$env_value" ;;
          all_proxy) export all_proxy="$env_value" ;;
          no_proxy) export no_proxy="$env_value" ;;
        esac
      done <"$work_dir/import-proxy/control-proxy.env"
    fi
    exec "$NODE_BIN" "$release_dir/src/service/import-workbench.ts" "${import_args[@]}" 9>&-
  ) || fail '从工作台导入配置失败'
fi
# A first setup without an import starts on a config with no modules, so the page is up to import them from.
keep_unconfigured=0
if [[ ! -e "$CONF_DIR/config.json" && ! -L "$CONF_DIR/config.json" ]]; then
  if ((dex_keys_change)) && [[ -e "$APP_DIR/current" || -L "$APP_DIR/current" || -e "$APP_DIR/.deployment" || -L "$APP_DIR/.deployment" ]]; then
    keep_unconfigured=1
    log '已有部署，单独设置场所账户时保留缺失的主配置。'
  elif [[ -e "$CONF_DIR/secrets.json" || -L "$CONF_DIR/secrets.json" ]]; then
    log "$CONF_DIR/secrets.json 已存在但没有 config.json，未生成空配置；请先确认它的内容。"
  elif compgen -G "$DATA_DIR/executor*.sqlite" >/dev/null; then
    # A service that ran before and lost its config would start with none of its modules and leave their records unwatched.
    log "$DATA_DIR 里已有运行记录但没有 config.json，未生成空配置；请恢复原配置，或在确认后手动写入空配置。"
  else
    # Both or neither: a key file left without a config would need a manual look on the next run.
    "$NODE_BIN" -e 'const fs = require("fs"), [config, secrets] = process.argv.slice(1);
      fs.writeFileSync(secrets, JSON.stringify({ accounts: {} }, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      try { fs.writeFileSync(config, JSON.stringify({ secretsFile: secrets }, null, 2) + "\n", { mode: 0o600, flag: "wx" }); }
      catch (error) { fs.rmSync(secrets, { force: true }); throw error; }' \
      "$CONF_DIR/config.json" "$CONF_DIR/secrets.json" 9>&- || fail '无法生成空配置'
    changes+=('空配置（在页面导入模块）')
  fi
fi
# The heartbeat for the second server's main-watch (docs/watch.md): the address goes into config.json, the token into the
# key file. Run as root like the import; the token reaches the program on stdin, not on its command line.
if ((watch_change)); then
  [[ -f "$release_dir/src/service/watch-config.ts" ]] || fail "版本 $new_version 不支持巡检心跳（v0.47.0 起提供），请用最新版本"
  [[ -f "$CONF_DIR/config.json" ]] || fail "尚无 $CONF_DIR/config.json，无法设置巡检心跳"
  backup_conf_files 设置巡检心跳
  if ((watch_off)); then watch_args=(--off)
  elif ((watch_import)); then watch_args=(--from-sender "$WATCH_SENDER")
  else watch_args=(--url "$watch_url"); fi
  set_watch() { (cd / && "$NODE_BIN" "$release_dir/src/service/watch-config.ts" --config "$CONF_DIR/config.json" "${watch_args[@]}" 9>&-); }
  # Only --url reads the token line; the others get no pipe, whose writer could fail once they have exited.
  if [[ -n "$watch_url" ]]; then printf '%s\n' "$watch_token" | set_watch || fail '设置巡检心跳失败'
  else set_watch </dev/null || fail '设置巡检心跳失败'; fi
  watch_token=''
fi
# MEV arbitrage (docs/mev.md): the contract and owner addresses go into config.json, the node address and the hot
# wallet's key into the key file. Run as root like the import; the secrets reach the program on stdin only.
if ((mev_change)); then
  if [[ ! -f "$release_dir/src/service/mev-setup.ts" ]]; then
    # Turning off what a release without the module cannot hold needs nothing from that release.
    ((set_mev || set_mev_remote)) && fail "版本 $new_version 不支持 MEV 套利，请用最新版本"
    grep -q '"mev"' "$CONF_DIR/config.json" 2>/dev/null && fail "版本 $new_version 不含 MEV 套利模块：先在当前版本上执行 sudo bash install.sh --unset-mev，再安装它"
  else
    [[ -f "$CONF_DIR/config.json" ]] || fail "尚无 $CONF_DIR/config.json，无法设置 MEV 套利"
    backup_conf_files '设置 MEV 套利'
    set_mev_files() { (cd / && "$NODE_BIN" "$release_dir/src/service/mev-setup.ts" --config "$CONF_DIR/config.json" "$@" 9>&-); }
    if ((unset_mev)); then set_mev_files --off </dev/null || fail '关闭 MEV 套利失败'
    elif ((set_mev_remote)); then
      grep -q -- '--worker-url' "$release_dir/src/service/mev-setup.ts" || fail "版本 $new_version 不支持 MEV 远端节点模式，请用最新版本"
      mev_remote_args=(--remote --worker-url "$mev_worker_url")
      if [[ -n "$mev_worker_id" ]]; then mev_remote_args+=(--worker-id "$mev_worker_id"); fi
      printf '%s\n' "$mev_input" | set_mev_files "${mev_remote_args[@]}" || fail '设置 MEV 远端节点失败'
    else printf '%s\n' "$mev_input" | set_mev_files --executor "$mev_executor" --owner "$mev_owner" || fail '设置 MEV 套利失败'; fi
  fi
  mev_input=''
fi
# Plan against a private copy. The running DEX invalidates its accounts on any change to the live inode.
dex_candidate="$DEX_KEYS_FILE"
dex_keys_changed=0
dex_had_keys=0
if ((dex_keys_change)); then
  dex_candidate="$work_dir/dex-keys.next"
  if [[ -e "$DEX_CONF_DIR" || -L "$DEX_CONF_DIR" ]]; then
    if [[ ! -d "$DEX_CONF_DIR" || -L "$DEX_CONF_DIR" || "$(stat -c %u -- "$DEX_CONF_DIR")" != "$(id -u)" ]] ||
      ! mode_denies_other_writers "$DEX_CONF_DIR"; then
      fail 'DEX 账户目录须由安装账户所有且组和其他人不可写'
    fi
  fi
  plain_or_absent "$DEX_KEYS_FILE" || fail 'DEX 场所账户须为单链接普通文件'
  if [[ -f "$DEX_KEYS_FILE" ]]; then
    [[ "$(stat -c %u -- "$DEX_KEYS_FILE")" == "$(id -u)" ]] || fail 'DEX 场所账户文件须由安装账户所有'
    dex_had_keys=1
  fi
  if ((set_dex_keys)); then
    [[ -f "$release_dir/src/dex/keys-setup.ts" ]] || fail "版本 $new_version 不支持录入 DEX 价差场所账户，请用最新版本"
    if ((dex_had_keys)); then
      [[ $(stat -c %s -- "$DEX_KEYS_FILE") -le 16384 ]] || fail 'DEX 场所账户文件过大'
      install -m 600 -- "$DEX_KEYS_FILE" "$dex_candidate" || fail '无法准备 DEX 场所账户副本'
    fi
    dex_keys_out=$(printf '%s\n' "$dex_keys_input" | (cd / && "$NODE_BIN" "$release_dir/src/dex/keys-setup.ts" --file "$dex_candidate" 9>&-)) || fail '录入 DEX 价差场所账户失败'
  fi
  if ((dex_had_keys)) || [[ -f "$dex_candidate" ]]; then
    cmp -s -- "$dex_candidate" "$DEX_KEYS_FILE" || dex_keys_changed=1
  fi
  dex_keys_input=''
fi
configured=0
if [[ -f "$CONF_DIR/config.json" ]]; then
  configured=1
  # The service reads both files only when they belong to its account and nobody else can read them.
  select_managed_secret
  secrets_file=${managed_secret:+"$CONF_DIR/$managed_secret"}
  # The login password's digest is written below when asked for; set the hard way, it is taken over the same.
  if ((set_password)); then
    grep -q "'hash-password'" "$release_dir/src/service/main.ts" || fail "所选版本 $new_version 不支持 --set-password：先执行 sudo bash install.sh 升级（或加 --version 指定 v0.4.0 及以后的版本）再设置"
    password_hash=$(printf '%s\n' "$new_password" | as_service "$NODE_BIN" "$release_dir/src/service/main.ts" --hash-password) || fail '无法生成密码摘要'
    new_password=''
    [[ "$password_hash" == scrypt:* ]] || fail '密码摘要格式不对'
    # Undone like an import until the service runs on it: a failed check or start puts the old password back.
    backup_names 设置密码 login-password
    password_stage=$(mktemp -d "$CONF_DIR/.password-check.XXXXXXXX") || fail '无法准备密码检查目录'
    as_root_dir "$password_stage" 750 root "$SERVICE_USER"
    ln -s -- ../config.json "$password_stage/config.json"
    install -m 600 /dev/null "$password_stage/login-password" || fail '无法建立私有候选密码文件'
    printf '%s\n' "$password_hash" >"$password_stage/login-password" || fail '无法写入候选登录密码'
    [[ "$TEST_MODE" == 1 ]] || chown "$SERVICE_USER:$SERVICE_USER" "$password_stage/login-password"
    changes+=('登录密码（已打开的页面须重新登录，只读接口令牌已全部吊销）')
  fi
  for file in "$CONF_DIR/config.json" ${secrets_file:+"$secrets_file"} "$CONF_DIR/login-password"; do
    [[ -f "$file" && ! -L "$file" ]] || continue
    if [[ "$TEST_MODE" == 1 ]]; then wanted="$(id -un) 600"; else wanted="$SERVICE_USER 600"; fi
    if [[ "$(stat -c '%U %a' "$file")" != "$wanted" ]]; then
      [[ "$TEST_MODE" == 1 ]] || chown -h "$SERVICE_USER:$SERVICE_USER" "$file"
      chmod 600 "$file"
      changes+=("$file 改为仅 ${wanted%% *} 可读写（600）")
    fi
  done
fi

((configured || !set_password)) || fail "尚无 $CONF_DIR/config.json，无法设置登录密码"
((configured || !token_revocation_pending)) || fail '待完成的令牌吊销需要有效的服务配置'

# ---- 4. 校验配置 ----------------------------------------------------------------------
STATE="$APP_DIR/.deployment"
RECORDS="$APP_DIR/.deployments"
if ((!keep_unconfigured)); then as_root_dir "$RECORDS" 700; fi
candidate="$work_dir/candidate"
mkdir -m 700 "$candidate"
switch_link() { # real directory, link in the root-owned application directory
  [[ "$(readlink "$2" 2>/dev/null || true)" != "$1" ]] || return 0
  ln -sfn "$1" "$2.next" && mv -Tf "$2.next" "$2"
}
# Commit all component pins and their effective settings together. If the installer or host dies halfway through
# activation, the next run still compares against the last success and can restore its units and public listener.
save_record() {
  local snapshot
  snapshot=$(mktemp -d "$RECORDS/state.XXXXXXXX") || return 1
  cp -a "$1/." "$snapshot/" && switch_link "$snapshot" "$STATE"
}
# An explicitly restored monolith may have been activated by its own installer, which predates our record.
external_legacy=0
if ((!keep_unconfigured)) && [[ -d "$STATE" && -n "$previous_dir" && "$previous_dir" != "$(read_value "$STATE/current")" &&
      ! -f "$previous_dir/.executor-sha256" && ! -e "$APP_DIR/.restarting-executor" ]] &&
   grep -qF "$APP_DIR/current/src/service/main.ts" "$UNIT_FILE" &&
   { [[ "$TEST_MODE" == 1 ]] || { systemctl is-active --quiet "$SERVICE" && ! systemctl is-active --quiet "$SERVICE-control"; }; }; then
  external_legacy=1
fi
if ((!keep_unconfigured)) && { [[ ! -d "$STATE" ]] || ((external_legacy)); }; then
  initial="$work_dir/previous"
  mkdir -m 700 "$initial"
  printf '%s\n' "$previous_dir" >"$initial/current"
  # Bootstrap an existing installation (v0.63.0 and older had only current and the main unit).
  if [[ -n "$previous_dir" ]]; then cp "$UNIT_FILE" "$initial/executor.service" || fail '找不到已安装的服务单元，未切换版本。'; fi
  if [[ -n "$previous_dir" && -f "$previous_dir/.executor-sha256" && -f "$UNIT_DIR/$CONTROL.service" && -L "$APP_DIR/executor" && -L "$APP_DIR/control" ]]; then
    readlink -f "$APP_DIR/executor" >"$initial/executor"
    readlink -f "$APP_DIR/control" >"$initial/control"
    cp "$UNIT_DIR/$CONTROL.service" "$initial/control.service"
    cp "$APP_DIR/control-listen.json" "$APP_DIR/control-proxy.env" "$initial/"
  fi
  if [[ -n "$previous_dir" && -f "$previous_dir/.market-sha256" && -f "$UNIT_DIR/$MARKET.service" && -L "$APP_DIR/market" ]]; then
    readlink -f "$APP_DIR/market" >"$initial/market"
    cp "$UNIT_DIR/$MARKET.service" "$initial/market.service"
    cp "$APP_DIR/market.env" "$initial/market.env"
  fi
  if [[ -n "$previous_dir" && -f "$previous_dir/.dex-sha256" && -f "$UNIT_DIR/$DEX.service" && -L "$APP_DIR/dex" ]] && ! is_unit_masked "$DEX.service"; then
    readlink -f "$APP_DIR/dex" >"$initial/dex"
    cp "$UNIT_DIR/$DEX.service" "$initial/dex.service"
    cp "$APP_DIR/dex.env" "$initial/dex.env"
  fi
  for unit in "${HELPER_UNITS[@]}"; do
    [[ ! -f "$UNIT_DIR/$unit" ]] || cp "$UNIT_DIR/$unit" "$initial/$unit"
  done
  save_record "$initial" || fail '无法保存当前版本的回退信息，未切换版本。'
fi
previous_dir=$(read_value "$STATE/current")
previous_executor=$(read_value "$STATE/executor")
previous_control=$(read_value "$STATE/control")
previous_market=$(read_value "$STATE/market")
previous_dex=$(read_value "$STATE/dex")
# Hash as the service account. File metadata matters too: a readable key file with the wrong mode must fail a fresh
# check. Never read a service-configured key path as root, and store only the aggregate digest in the private record.
config_hash() {
  as_service "$NODE_BIN" -e 'const fs = require("fs"), path = require("path"), hash = require("crypto").createHash("sha256");
    const config = process.argv[1];
    function include(file, source = file) {
      if (typeof file !== "string") { hash.update("no-path\n"); return; }
      let fd;
      try {
        fd = fs.openSync(source, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        const s = fs.fstatSync(fd);
        hash.update(JSON.stringify([file, s.mode, s.uid, s.gid, s.size]) + "\n");
        if (!s.isFile() || s.size > 65536) return;
        const bytes = Buffer.alloc(65537); let size = 0, n;
        while (size < bytes.length && (n = fs.readSync(fd, bytes, size, bytes.length - size, null)) > 0) size += n;
        hash.update(bytes.subarray(0, size));
        return bytes.toString("utf8", 0, size);
      } catch (e) { hash.update(file + ":" + e.code + "\n"); }
      finally { if (fd !== undefined) fs.closeSync(fd); }
    }
    let secrets; try { secrets = JSON.parse(include(config)).secretsFile; } catch {}
    include(secrets); include(path.join(path.dirname(config), "login-password"), process.argv[2]);
    process.stdout.write(hash.digest("hex"));' "$CONF_DIR/config.json" "${1:-$CONF_DIR/login-password}"
}
node_identity="$NODE_BIN $(stat -Lc '%d:%i:%s:%Y:%Z' "$NODE_BIN")"
applied=''
if ((configured)); then
  # The staged path references the real config and secrets but has the candidate password beside it.
  check_dir=${password_stage:-$CONF_DIR}
  applied=$(config_hash "$check_dir/login-password")
  printf '%s\n' "$expected" "$applied" "$node_identity" >"$candidate/check-key"
  if cmp -s "$candidate/check-key" "$STATE/check-key" && [[ -f "$STATE/check-output" ]]; then
    cp "$STATE/check-output" "$candidate/check-output"
    skipped+=('配置检查（已验证）')
  elif check=$(as_service "$NODE_BIN" "$release_dir/src/service/main.ts" --config "$check_dir/config.json" --check-config 2>&1); then
    printf '%s\n' "$check" >"$candidate/check-output"
  else
    fail "配置检查未通过，服务保持原版本：$check"
  fi
  check=$(cat "$candidate/check-output")
  log "$check"
  if ((set_password || token_revocation_pending)); then
    [[ $(config_hash "$check_dir/login-password") == "$applied" ]] || fail '配置在密码校验期间变化，请重新执行'
    arm_password_revocation || fail '未能准备执行服务启动前的凭据清理'
    rm -f -- "$DATA_DIR/http-session" "$DATA_DIR/read-token.json" || fail '配置检查后清理旧会话与只读令牌文件失败'
    stop_password_writer || fail '切换登录密码前未能确认旧执行服务已经退出'
    if ((set_password)); then
      if ! sync "$password_stage/login-password" || ! mv -Tf -- "$password_stage/login-password" "$CONF_DIR/login-password" ||
          ! sync "$CONF_DIR"; then fail '未能启用候选登录密码'; fi
    fi
    [[ $(config_hash) == "$applied" ]] || fail '启用的服务配置与密码校验结果不一致，请重新执行'
  fi
elif ((keep_unconfigured)) || [[ -n "$previous_dir" || -L "$APP_DIR/current" ]]; then
  log '尚无 config.json，已保留当前程序、服务及数据。'
  ((dex_keys_change)) || exit 0
  keep_unconfigured=1
fi

# ---- 5. 准备独立组件和页面版本 --------------------------------------------------------
FLOCK_BIN=$(command -v flock)
render_to() {
  [[ -f "$1" ]] && sed -e "s|@NODE@|$NODE_BIN|g" -e "s|@APP_DIR@|$APP_DIR|g" -e "s|@CONF_DIR@|$CONF_DIR|g" -e "s|@DATA_DIR@|$DATA_DIR|g" \
    -e "s|@IMPORT_DIR@|$IMPORT_DIR|g" -e "s|@UPDATE_DIR@|$UPDATE_DIR|g" -e "s|@CONTROL_UID@|$CONTROL_UID|g" -e "s|@CONTROL_GID@|$CONTROL_GID|g" \
    -e "s|@FLOCK@|$FLOCK_BIN|g" -e "s|@WORKBENCH_ENV@|$WORKBENCH_ENV|g" -e "s|@DEX_CONF_DIR@|$DEX_CONF_DIR|g" \
    -e "s|@BACKUP_DIR@|$BACKUP_DIR|g" -e "s|@BACKUP_CONF_DIR@|$BACKUP_CONF_DIR|g" "$1" >"$2" && [[ -s "$2" ]]
}
# Build both forward and rollback records against the configuration that will actually remain on disk. The fixed
# code pins survive page releases; public listen settings and the expected runtime config must match the same files.
unit_full_name() {
  case "$1" in *.*) printf '%s' "$1" ;; *) printf '%s.service' "$1" ;; esac
}
# Check /dev/null mask symlinks explicitly and avoid --quiet on systemctl is-enabled (which exits 1 for masked).
is_unit_masked() {
  local unit state
  unit=$(unit_full_name "$1")
  if [[ -L "$UNIT_DIR/$unit" && "$(readlink -- "$UNIT_DIR/$unit" 2>/dev/null || true)" == /dev/null ]]; then return 0; fi
  [[ "$TEST_MODE" != 1 ]] || return 1
  if [[ -L "/run/systemd/system/$unit" && "$(readlink -- "/run/systemd/system/$unit" 2>/dev/null || true)" == /dev/null ]]; then return 0; fi
  state=$(systemctl show -p UnitFileState --value "$unit" 2>/dev/null || true)
  [[ "$state" == masked || "$state" == masked-runtime ]] && return 0
  state=$(systemctl is-enabled "$unit" 2>/dev/null || true)
  [[ "$state" == masked || "$state" == masked-runtime ]]
}
xyz_ladder_active() { # Fail-closed guard against retired xyz-io-ladder.service: 0 active/enabled, 1 confirmed stopped & disabled, 2 unknown
  local snapshot key value load='' active='' pid='' enabled='' status=0
  if [[ "$TEST_MODE" == 1 ]]; then [[ "${TP_TEST_XYZ_LADDER:-0}" == 1 ]] && return 0 || return 1; fi
  # A mask prevents a future start but does not stop an existing process. Read the properties together.
  snapshot=$(systemctl show -p ActiveState -p MainPID -p LoadState -p UnitFileState "$XYZ_LADDER_SERVICE") || status=$?
  if [[ "$status" == 0 || "$status" == 4 ]]; then
    while IFS='=' read -r key value; do
      case "$key" in
        ActiveState) active=$value ;;
        MainPID) pid=$value ;;
        LoadState) load=$value ;;
        UnitFileState) enabled=$value ;;
      esac
    done <<<"$snapshot"
    if [[ "$pid" =~ ^[1-9][0-9]*$ || "$active" =~ ^(active|activating|reloading|refreshing|deactivating)$ ]]; then return 0; fi
    if [[ "$load" == not-found && "$active" == inactive && "$pid" == 0 && ( -z "$enabled" || "$enabled" == not-found ) ]]; then return 1; fi
    if [[ "$status" == 0 && "$pid" == 0 && ( "$active" == inactive || "$active" == failed ) ]]; then
      case "$load:$enabled" in
        loaded:enabled|loaded:enabled-runtime|loaded:static|loaded:alias|loaded:indirect|loaded:generated) return 0 ;;
        loaded:disabled|loaded:linked|loaded:linked-runtime|masked:masked|masked:masked-runtime) return 1 ;;
      esac
    fi
  fi
  printf '无法确认已停产原型 %s 状态（ActiveState=%s，MainPID=%s，LoadState=%s，UnitFileState=%s）。\n' \
    "$XYZ_LADDER_SERVICE" "${active:-未知}" "${pid:-未知}" "${load:-未知}" "${enabled:-未知}" >&2
  return 2
}
confirm_dex_start() {
  local active=0
  xyz_ladder_active || active=$?
  if ((active == 0)); then
    log "检测到已停产的外部原型 $XYZ_LADDER_SERVICE 仍在运行或处于自启状态，已取消启动平台 DEX 价差服务以防双写账户。请先执行：sudo systemctl disable --now xyz-io-ladder.service xyz-io-lab-capture.service xyz-io-lab.timer xyz-io-lab.service"
  fi
  ((active == 1))
}
read_dex_config_setting() {
  local has_cfg=$1
  if ((!has_cfg)); then printf 'off\n'; return 0; fi
  as_service "$NODE_BIN" -e '
    const v = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).varLighter;
    process.stdout.write(v === false || v === "external" ? "off" : "on");
  ' "$CONF_DIR/config.json"
}
resolve_dex_mode() { # target, config_present, pre-read setting, candidate|rollback -> prints none|masked|off|on
  local target=$1 setting=${3:-} transition=$4 active=0
  if [[ ! -f "$target/.dex-sha256" ]]; then printf 'none\n'; return 0; fi
  if is_unit_masked "$DEX.service"; then printf 'masked\n'; return 0; fi
  if [[ -z "$setting" ]]; then setting=$(read_dex_config_setting "$2") || return 1; fi
  if [[ "$setting" == off ]]; then printf 'off\n'; return 0; fi
  xyz_ladder_active || active=$?
  if ((active == 1)); then printf 'on\n'; return 0; fi
  if ((active == 0)); then
    printf '检测到已停产的外部原型 %s 仍在运行或处于自启状态，已拒绝启用平台 DEX 价差服务以防双写账户。请先执行：sudo systemctl disable --now xyz-io-ladder.service xyz-io-lab-capture.service xyz-io-lab.timer xyz-io-lab.service（或在 config.json 中设置 "varLighter": false）。\n' \
      "$XYZ_LADDER_SERVICE" >&2
  fi
  # A late loss of systemd visibility or a newly started prototype during rollback must not trap the executor
  # on the failed candidate. Fall back to dex_mode=off so other components restore cleanly while DEX stays stopped.
  [[ "$transition" == rollback ]] || return 1
  printf 'off\n'
}
patch_executor_dex_unit() { # unit_file -> strip --dex-socket
  local file=$1
  awk '
    /^ExecStart=/ { sub(/[[:space:]]+--dex-socket[[:space:]]+[^[:space:]]+/, "") }
    { print }
  ' "$file" >"$file.next" && mv -Tf -- "$file.next" "$file"
}
stop_dex_unit() { # ensures DEX is inactive with MainPID=0
  local state pid
  state=$(systemctl show -p ActiveState --value "$DEX" 2>/dev/null || true)
  pid=$(systemctl show -p MainPID --value "$DEX" 2>/dev/null || true)
  if [[ "$state" == inactive && "$pid" == 0 ]]; then return 0; fi
  steady systemctl stop "$DEX" || return 1
  state=$(systemctl show -p ActiveState --value "$DEX" 2>/dev/null || true)
  if [[ "$state" == failed ]]; then
    steady systemctl reset-failed "$DEX" 2>/dev/null || true
    state=$(systemctl show -p ActiveState --value "$DEX" 2>/dev/null || true)
  fi
  pid=$(systemctl show -p MainPID --value "$DEX" 2>/dev/null || true)
  if [[ "$state" == inactive && "$pid" == 0 ]]; then return 0; fi
  printf '未能确认 %s 已停止（ActiveState=%s，MainPID=%s），操作已中止。\n' "$DEX" "${state:-未知}" "${pid:-未知}" >&2
  return 1
}
prepare_record() {
  local target=$1 pins=$2 out=$3 keys=$4 name existing unit dex_setting='' dex_mode
  dex_setting=$(read_dex_config_setting "$configured") || return 1
  dex_mode=$(resolve_dex_mode "$target" "$configured" "$dex_setting" "${5:-candidate}") || return 1
  printf '%s\n' "$dex_mode" >"$out/dex-mode" || return 1
  printf '%s\n' "$target" >"$out/current" || return 1
  render_to "$target/deploy/trading-platform.service" "$out/executor.service" || return 1
  if [[ "$dex_mode" == masked || "$dex_mode" == off ]]; then
    patch_executor_dex_unit "$out/executor.service" || return 1
  fi
  if [[ -f $password_launcher ]]; then
    guard_password_unit "$out/executor.service" "$out/executor.service.next" &&
      mv -Tf -- "$out/executor.service.next" "$out/executor.service" || return 1
  fi
  if [[ -f "$target/.control-sha256" ]]; then
    for name in executor control market dex; do
      [[ -f "$target/.$name-sha256" ]] || continue
      [[ "$name" != dex || "$dex_mode" == on ]] || continue
      existing=$(read_value "$pins/$name")
      if [[ -n "$existing" && -d "$existing" ]] && cmp -s "$target/.$name-sha256" "$existing/.$name-sha256"; then
        printf '%s\n' "$existing" >"$out/$name" || return 1
      else printf '%s\n' "$target" >"$out/$name" || return 1; fi
    done
    render_to "$target/deploy/$CONTROL.service" "$out/control.service" || return 1
    if ((configured)); then
      as_service "$NODE_BIN" "$target/src/service/config-fingerprint.ts" "$CONF_DIR/config.json" >"$out/config-key" &&
        [[ "$(read_value "$out/config-key")" =~ ^[0-9a-f]{64}$ ]] || return 1
      as_service "$NODE_BIN" --input-type=module - "$CONF_DIR/config.json" "$target/src/service/listen-config.ts" >"$out/control-listen.json" <<'JS' || return 1
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { parseListenConfig } = await import(pathToFileURL(process.argv[3]));
const { port, host } = parseListenConfig(JSON.parse(readFileSync(process.argv[2], 'utf8')));
console.log(JSON.stringify({ port, host }));
JS
    else printf '%s\n' '{"port":4720,"host":null}' >"$out/control-listen.json" || return 1; fi
    # Only the selected proxy settings reach the browser's separate UID. The main configuration and private key
    # files, including a key outside the config directory, remain readable only by the execution account.
    project_environment "$out" || return 1
    { printf '%s\n' "$node_identity"; cat "$target/.control-sha256"; sha256sum <"$out/control.service"; sha256sum <"$out/control-listen.json"; sha256sum <"$out/control-proxy.env"; } \
      | sha256sum | cut -d' ' -f1 >"$out/control-key" || return 1
    if [[ -f "$out/market" ]]; then
      render_to "$target/deploy/$MARKET.service" "$out/market.service" || return 1
      { printf '%s\n' "$node_identity"; cat "$target/.market-sha256"; sha256sum <"$out/market.service"; sha256sum <"$out/market.env"; } \
        | sha256sum | cut -d' ' -f1 >"$out/market-key" || return 1
    fi
    if [[ -f "$out/dex" ]]; then
      render_to "$target/deploy/$DEX.service" "$out/dex.service" || return 1
      # The venue accounts reach the service only at start, so a changed or removed file must restart it.
      { printf '%s\n' "$node_identity"; cat "$target/.dex-sha256"; sha256sum <"$out/dex.service"; sha256sum <"$out/dex.env"
        if [[ -f "$keys" ]]; then sha256sum <"$keys"; fi; } \
        | sha256sum | cut -d' ' -f1 >"$out/dex-key" || return 1
    fi
  fi
  {
    printf '%s\n' "$node_identity"
    if [[ -f "$out/executor" ]]; then cat "$target/.executor-sha256"; else cat "$target/.package-sha256"; if ((configured)); then config_hash; fi; fi
    sha256sum <"$out/executor.service"
    if [[ -f "$out/executor-env-key" ]]; then cat "$out/executor-env-key";
    elif [[ -f "$CONF_DIR/environment" ]]; then sha256sum <"$CONF_DIR/environment"; fi
  } | sha256sum | cut -d' ' -f1 >"$out/executor-key" || return 1
  for unit in "${HELPER_UNITS[@]}"; do
    if [[ -f "$target/deploy/$unit" ]]; then render_to "$target/deploy/$unit" "$out/$unit" || return 1
    elif [[ -f "$pins/$unit" ]]; then cp "$pins/$unit" "$out/$unit" || return 1; fi
    # Older releases and saved rollback units used the full execution environment. Keep the
    # root helpers on the proxy projection even when activating their older code.
    if [[ "$unit" == *.service && -f "$out/$unit" ]]; then
      awk -v file="$APP_DIR/helper-proxy.env" '/^EnvironmentFile=/ { next } { print } /^\[Service\]$/ { print "EnvironmentFile=-" file }' \
        "$out/$unit" >"$out/$unit.next" && mv -Tf "$out/$unit.next" "$out/$unit" || return 1
    fi
  done
  if [[ ! -f "$out/control-proxy.env" ]]; then project_environment "$out" || return 1; fi
}
if ((!keep_unconfigured)); then
  prepare_record "$release_dir" "$STATE" "$candidate" "$dex_candidate" || fail '无法准备所选版本的服务单元与生效配置，未切换版本。'
fi
if ((dex_keys_changed)); then
  ensure_backup_dir
  if ((dex_had_keys)); then
    cp --preserve=all -- "$DEX_KEYS_FILE" "$backup_dir/.dex-keys.original" || fail '无法保存 DEX 场所账户原件'
    sync "$backup_dir/.dex-keys.original" || fail '无法同步 DEX 场所账户原件'
  fi
  printf '%s\n%s\n' "$DEX_KEYS_FILE" "$dex_had_keys" >"$backup_dir/.dex-keys"
  sync "$backup_dir/.dex-keys" "$backup_dir" "$APP_DIR" || fail '无法持久保存 DEX 场所账户原件'
fi
apply_dex_keys() {
  ((dex_keys_changed)) || return 0
  if [[ ! -d "$DEX_CONF_DIR" ]]; then as_root_dir "$DEX_CONF_DIR" 755 || return 1; fi
  mark_dex_restart && replace_saved_file "$dex_candidate" "$DEX_KEYS_FILE" || return 1
  dex_keys_applied=1
  backup_what=${backup_what:+$backup_what与}设置DEX场所账户
  sync "$DEX_CONF_DIR"
}
helper_changed=0
arm_path() { # unit, description
  local unit=$1 what=$2 service_unit=${1%.path}.service
  if is_unit_masked "$unit" || is_unit_masked "$service_unit"; then
    if [[ "$TEST_MODE" != 1 ]] && systemctl is-active --quiet "$unit" 2>/dev/null; then
      steady systemctl stop "$unit" || true
    fi
    skipped+=("$what（单元已屏蔽，跳过启用）")
    return 1
  fi
  [[ -f "$UNIT_DIR/$unit" ]] || return 1
  if ! systemctl is-enabled --quiet "$unit"; then
    if systemctl enable --quiet "$unit"; then changes+=("$what"); else log "无法设置 $unit 开机自启，${what}暂不可用"; return 1; fi
  fi
  if ((helper_changed)) || ! systemctl is-active --quiet "$unit"; then
    systemctl restart "$unit" || { log "无法启动 $unit，${what}暂不可用"; return 1; }
  fi
}
ensure_import_path() {
  local active=$1
  arm_path "$SERVICE-import.path" 页面导入助手 || true
  if [[ -f "$active/src/service/update-helper.ts" ]] && arm_path "$SERVICE-update.path" 页面在线更新; then
    [[ -f "$UPDATE_READY" ]] || { printf '%s\n' "$(head -n1 "$active/VERSION")" >"$UPDATE_READY" && chmod 644 "$UPDATE_READY"; } || log "无法写入 $UPDATE_READY，页面在线更新暂不可用"
  else rm -f "$UPDATE_READY"; fi
}
running_from() { # WorkingDirectory pins the real package of the running process, even after an interrupted update.
  local pid
  pid=$(systemctl show -p MainPID --value "$1") && [[ "$pid" =~ ^[1-9][0-9]*$ && "$(readlink "/proc/$pid/cwd")" == "$2" ]]
}
journal_tail() { if [[ "$TEST_MODE" != 1 ]]; then steady journalctl -u "$SERVICE" -u "$CONTROL" -u "$MARKET" -u "$DEX" -n 40 --no-pager -o cat 2>/dev/null || true; fi; }
healthy_executor() {
  local expected_dir=$1 deadline=$((SECONDS + HEALTH_WAIT_S)) pid
  while ((SECONDS < deadline)); do
    if [[ "$DATA_DIR/access-url" -nt "$work_dir/before-start" ]] && systemctl is-active --quiet "$SERVICE"; then
      pid=$(systemctl show -p MainPID --value "$SERVICE")
      steady sleep 5
      if [[ "$pid" != 0 && "$(systemctl show -p MainPID --value "$SERVICE")" == "$pid" ]] && systemctl is-active --quiet "$SERVICE" &&
          { [[ -z "$expected_dir" ]] || running_from "$SERVICE" "$expected_dir"; }; then return 0; fi
    fi
    steady sleep 0.5
  done
  return 1
}
probe_control() {
  as_user "$CONTROL_USER" timeout --kill-after=1 4 "$NODE_BIN" "$1/src/control/probe.ts" --current "$APP_DIR/current" --listen-file "$APP_DIR/control-listen.json" \
    >"$work_dir/probe.log" 2>&1
}
probe_execution_config() {
  local attempt status
  for attempt in 1 2; do
    status=0
    as_service timeout --kill-after=1 4 "$NODE_BIN" "$1/src/control/probe.ts" --current "$1" --socket /run/trading-platform/execution.sock --config-check "$2" \
      >"$work_dir/config-probe.log" 2>&1 || status=$?
    case $status in 0|3) return "$status" ;; esac
    if ((attempt == 1)); then steady sleep 1; fi
  done
  return "$status"
}
healthy_control() {
  local target=$1 deadline=$((SECONDS + HEALTH_WAIT_S))
  while ((SECONDS < deadline)); do
    if systemctl is-active --quiet "$CONTROL" && probe_control "$target"; then return 0; fi
    steady sleep 0.5
  done
  [[ ! -s "$work_dir/probe.log" ]] || log "$(tail -c 600 "$work_dir/probe.log")"
  return 1
}
probe_market() {
  # Match the execution unit's UID and its dedicated group for this socket; ordinary login sessions lack that group.
  (cd / && env -i PATH="$clean_path" runuser -u "$SERVICE_USER" -g "$MARKET_IPC_GROUP" -- timeout --kill-after=1 4 "$NODE_BIN" \
    "$1/src/market/probe.ts" --socket "$MARKET_SOCKET" --root "$2" 9>&-) >"$work_dir/market-probe.log" 2>&1
}
healthy_market() {
  local target=$1 market=$2 deadline=$((SECONDS + HEALTH_WAIT_S))
  while ((SECONDS < deadline)); do
    if systemctl is-active --quiet "$MARKET" && running_from "$MARKET" "$market" && probe_market "$target" "$market"; then return 0; fi
    steady sleep 0.5
  done
  return 1
}
probe_dex() {
  (cd / && env -i PATH="$clean_path" runuser -u "$SERVICE_USER" -g "$DEX_IPC_GROUP" -- timeout --kill-after=1 4 "$NODE_BIN" \
    "$1/src/dex/probe.ts" --socket "$DEX_SOCKET" --root "$2" 9>&-) >"$work_dir/dex-probe.log" 2>&1
}
healthy_dex() {
  local target=$1 dex=$2 deadline=$((SECONDS + HEALTH_WAIT_S))
  while ((SECONDS < deadline)); do
    if systemctl is-active --quiet "$DEX" && running_from "$DEX" "$dex" && probe_dex "$target" "$dex"; then return 0; fi
    steady sleep 0.5
  done
  [[ ! -s "$work_dir/dex-probe.log" ]] || log "$(tail -c 600 "$work_dir/dex-probe.log")"
  return 1
}
# Which directory holds the live varlighter.sqlite: dex or executor (no file: executor). Root-owned, written right after
# each successful copy, so an interrupted run still knows which side to copy from (docs/dexspread.md 11.5).
DEX_DB_MARK="$APP_DIR/.dex-db"
# The marker decides which side owns the database after a crash, so both the file and the rename reach the disk.
set_dex_db() { printf '%s\n' "$1" >"$DEX_DB_MARK.next" && chmod 644 "$DEX_DB_MARK.next" && sync "$DEX_DB_MARK.next" && mv -Tf "$DEX_DB_MARK.next" "$DEX_DB_MARK" && sync "$APP_DIR"; }
# Copy the database between the two private directories with the DEX unit stopped. Root never opens a file in either
# directory: each side runs as the directory's owner with a clean environment, root only pipes them together (L201).
copy_dex_db() { # tool release, from user, from dir, to user, to dir
  local tool="$1/src/dex/move-db.ts"
  [[ -f "$tool" ]] || { log "找不到 $tool，无法复制 DEX 价差库。"; return 1; }
  steady systemctl stop "$DEX" 2>/dev/null || true
  if systemctl is-active --quiet "$DEX"; then log 'DEX 价差服务未能停止，未复制库。'; return 1; fi
  if (cd / && steady env -i PATH="$clean_path" runuser -u "$2" -- timeout --kill-after=5 600 env -i "$NODE_BIN" "$tool" export --dir "$3" 9>&- 2>"$work_dir/move-db-export.log" |
      steady env -i PATH="$clean_path" runuser -u "$4" -- timeout --kill-after=5 600 env -i "$NODE_BIN" "$tool" import --dir "$5" 9>&- 2>"$work_dir/move-db.log"); then
    log "DEX 价差库：$(tail -n 1 "$work_dir/move-db.log")"
    return 0
  fi
  log "复制 DEX 价差库失败：$(tail -c 400 "$work_dir/move-db-export.log" 2>/dev/null) $(tail -c 400 "$work_dir/move-db.log" 2>/dev/null)"
  return 1
}
# Run the same bounded format on both sides under separate service identities (LESSONS L201).
# The installer stays self-contained even when rolling back to a package without the handoff.
var_cooldown_io() { # user, export|legacy|bridge, state directory, deadline for an import
  local user=$1 program uid
  shift
  uid=$(id -u "$user") && [[ "$uid" =~ ^[1-9][0-9]*$ ]] || return 1
  read -r -d '' program <<'VAR_COOLDOWN_JS' || true
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [mode, directory, input] = process.argv.slice(1);
const uid = process.getuid?.();
const primary = 'var-screener-retry-at';
const handoff = primary + '-handoff';
const limit = 32;
function owned(stat) {
  return uid === undefined || stat.uid === uid;
}
function deadline(value) {
  const text = value.trim(), now = Date.now(), time = Number(text);
  return /^\d+$/.test(text) && Number.isSafeInteger(time) && now < time && time <= now + 120_000 ? time : 0;
}
function read(name) {
  const path = join(directory, name);
  let fd;
  try {
    const before = lstatSync(path);
    if (!before.isFile() || !owned(before) || before.nlink !== 1) throw new Error('文件须是服务账户所有的单链接普通文件');
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const after = fstatSync(fd);
    if (!after.isFile() || !owned(after) || after.nlink !== 1 || before.dev !== after.dev || before.ino !== after.ino) {
      throw new Error('读取时检查点已更换');
    }
    if (after.size > limit) return 0;
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    for (let bytes; length < buffer.length && (bytes = readSync(fd, buffer, length, buffer.length - length, null)) > 0;) length += bytes;
    return length <= limit ? deadline(buffer.toString('utf8', 0, length)) : 0;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
function write(name, time) {
  const path = join(directory, name);
  const temp = path + '.' + randomUUID() + '.tmp';
  const fd = openSync(temp, 'wx', 0o600);
  try {
    try { writeFileSync(fd, String(time) + '\n'); } finally { closeSync(fd); }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}
try {
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || !owned(dir)) throw new Error('状态目录须由相应的服务账户持有');
  if (mode === 'export') {
    process.stdout.write(String(read(primary)));
  } else {
    const forwarded = deadline(input);
    if (mode === 'bridge') {
      if (forwarded > read(handoff)) write(handoff, forwarded);
    } else if (mode === 'legacy') {
      const current = read(primary), next = Math.max(current, read(handoff), forwarded);
      if (next > current) write(primary, next);
    } else {
      throw new Error('未知交接方向');
    }
  }
} catch (error) {
  process.stderr.write('Var 限流期限交接失败：' + error.message + '\n');
  process.exitCode = 1;
}
VAR_COOLDOWN_JS
  as_user "$user" timeout --kill-after=1 5 "$NODE_BIN" --input-type=module -e "$program" "$@"
}
handoff_var_cooldown() { # target executor, target market, previous market, whether executor must change
  local exe=$1 market=$2 previous_market=$3 change_ex=$4 mode=legacy market_source=0 retry_at=0
  if [[ -n "$exe" && -f "$exe/src/service/observer-bridge.ts" ]]; then
    if [[ -n "$market" && -f "$market/src/market/observer-protocol.ts" ]]; then return 0; fi
    mode=bridge
  fi
  if [[ -d "$MARKET_STATE" && ( -f "$APP_DIR/market/src/market/observer-protocol.ts" ||
       ( -n "$previous_market" && -f "$previous_market/src/market/observer-protocol.ts" ) ) ]]; then
    market_source=1
  fi
  if [[ "$mode" == bridge ]] && ((!market_source)); then return 0; fi
  if [[ "$mode" == legacy ]]; then
    # An unchanged running old executor already owns the collector.
    if ((!change_ex)) && systemctl is-active --quiet "$SERVICE" &&
       { [[ -z "$exe" ]] || running_from "$SERVICE" "$exe"; }; then return 0; fi
    if [[ -e "$UNIT_FILE" ]] || [[ $(systemctl show --value -p LoadState "$SERVICE" 2>/dev/null) == loaded ]]; then
      : >"$APP_DIR/.restarting-executor" && steady systemctl stop "$SERVICE" || return 1
    fi
  fi
  if ((!market_source)); then
    # A previous market-only rollback may have left the latest deadline in the executor's handoff file.
    var_cooldown_io "$SERVICE_USER" legacy "$DATA_DIR" 0
    return $?
  fi
  if [[ -f "$UNIT_DIR/$MARKET.service" ]]; then
    if [[ -n "$market" && -f "$market/src/market/observer-protocol.ts" ]] &&
       { [[ $(systemctl show --value -p ActiveState "$MARKET") =~ ^(inactive|failed)$ ]] ||
         as_user "$MARKET_USER" timeout --kill-after=1 5 "$NODE_BIN" "$APP_DIR/market/src/market/probe.ts" \
           --socket /run/trading-platform-market/market.sock --var-idle; }; then
      : # The old executor cannot acquire a lease. Keep this market process running.
    else
      : >"$APP_DIR/.restarting-market" && steady systemctl stop "$MARKET" || return 1
    fi
  fi
  retry_at=$(var_cooldown_io "$MARKET_USER" export "$MARKET_STATE") || return 1
  [[ "$retry_at" =~ ^[0-9]{1,16}$ ]] || return 1
  var_cooldown_io "$SERVICE_USER" "$mode" "$DATA_DIR" "$retry_at"
}
enable_service() {
  if is_unit_masked "$1"; then
    log "服务单元 $1 已被屏蔽（mask），无法自启（如需恢复请先 systemctl unmask $1）"
    return 1
  fi
  systemctl is-enabled --quiet "$1" || { steady systemctl enable --quiet "$1" && changes+=("$1 开机自启"); }
}
# ---- 6. 激活（回退走同一条路径） ------------------------------------------------------
# Compare component keys separately. An independent market or control update must keep a healthy executor running. Unit/filesystem drift
# and a process running an unexpected release are also repaired, e.g. after a power cut between switching and starting.
activate() {
  local to=$1 from=$2 target exe ctl market dex dex_mode live changes_unit=0 moving=0 change_ex=0 change_ctl=0 change_market=0 change_dex=0
  local action_ex='' action_ctl='' action_market='' action_dex='' unit name probe_status dex_from
  target=$(read_value "$to/current")
  exe=$(read_value "$to/executor")
  ctl=$(read_value "$to/control")
  market=$(read_value "$to/market")
  dex=$(read_value "$to/dex")
  live=$(readlink "$APP_DIR/current" 2>/dev/null || true)
  [[ "$live" == "$target" ]] || moving=1
  cmp -s "$to/executor-key" "$from/executor-key" || change_ex=1
  if ((token_revocation_pending)); then
    change_ex=1
    # Fresh proof for each activation, including the fallback. Never create files as root in the service's directory.
    # shellcheck disable=SC2016 # The service-account shell opens its own argument with noclobber.
    as_service /bin/sh -ec 'rm -f -- "$1"; umask 077; set -C; : >"$1"' sh "$revocation_witness" || return 1
  fi
  [[ ! -e "$APP_DIR/.restarting-executor" ]] || change_ex=1
  if ! cmp -s "$to/executor.service" "$UNIT_FILE"; then changes_unit=1; change_ex=1; fi
  # Transfer before replacing links or units. An old market can immediately wake the still-running executor's fallback.
  if [[ "$TEST_MODE" != 1 ]] && ((configured)); then
    handoff_var_cooldown "$exe" "$market" "$(read_value "$from/market")" "$change_ex" ||
      { log '未能交接 Var 限流期限，未启动旧采集。'; return 1; }
  fi
  if [[ -n "$ctl" ]]; then
    cmp -s "$to/control-key" "$from/control-key" || change_ctl=1
    [[ ! -e "$APP_DIR/.restarting-control" ]] || change_ctl=1
    if ! cmp -s "$to/control.service" "$UNIT_DIR/$CONTROL.service"; then changes_unit=1; change_ctl=1; fi
    cmp -s "$to/control-listen.json" "$APP_DIR/control-listen.json" && cmp -s "$to/control-proxy.env" "$APP_DIR/control-proxy.env" || change_ctl=1
  elif [[ -f "$UNIT_DIR/$CONTROL.service" ]]; then
    # Downgrade to the monolith: release its TCP port before the old program can start.
    if [[ "$TEST_MODE" != 1 ]]; then steady systemctl disable --now --quiet "$CONTROL" || return 1; fi
    rm -f "$UNIT_DIR/$CONTROL.service" "$APP_DIR/control" "$APP_DIR/executor" "$APP_DIR/control-listen.json" "$APP_DIR/control-proxy.env" "$APP_DIR/.restarting-control" || return 1
    changes_unit=1
  fi
  if [[ -n "$market" ]]; then
    cmp -s "$to/market-key" "$from/market-key" || change_market=1
    [[ ! -e "$APP_DIR/.restarting-market" ]] || change_market=1
    if ! cmp -s "$to/market.service" "$UNIT_DIR/$MARKET.service"; then changes_unit=1; change_market=1; fi
    cmp -s "$to/market.env" "$APP_DIR/market.env" || change_market=1
  elif [[ -f "$UNIT_DIR/$MARKET.service" || -L "$APP_DIR/market" ]]; then
    if [[ "$TEST_MODE" != 1 && -f "$UNIT_DIR/$MARKET.service" ]]; then steady systemctl disable --now --quiet "$MARKET" || return 1; fi
    rm -f "$UNIT_DIR/$MARKET.service" "$APP_DIR/market" "$APP_DIR/market.env" "$APP_DIR/.restarting-market" || return 1
    changes_unit=1
  fi
  dex_mode=$(read_value "$to/dex-mode")
  if [[ -z "$dex_mode" ]]; then
    if [[ -n "$dex" ]]; then dex_mode=on
    elif is_unit_masked "$DEX.service"; then dex_mode=masked
    else dex_mode=off; fi
  fi
  if [[ "$dex_mode" == on ]]; then
    cmp -s "$to/dex-key" "$from/dex-key" || change_dex=1
    [[ ! -e "$APP_DIR/.restarting-dex" ]] || change_dex=1
    if ! cmp -s "$to/dex.service" "$UNIT_DIR/$DEX.service"; then changes_unit=1; change_dex=1; fi
    cmp -s "$to/dex.env" "$APP_DIR/dex.env" || change_dex=1
  elif [[ "$dex_mode" == masked ]]; then
    if [[ "$TEST_MODE" != 1 ]]; then
      stop_dex_unit || return 1
    fi
    if [[ -L "$APP_DIR/dex" || -f "$APP_DIR/dex.env" || -e "$APP_DIR/.restarting-dex" || -e "$APP_DIR/.dex-loaded-generation" ]]; then
      rm -f "$APP_DIR/dex" "$APP_DIR/dex.env" "$APP_DIR/.restarting-dex" "$APP_DIR/.dex-loaded-generation" || return 1
      changes_unit=1
    fi
  elif [[ -f "$UNIT_DIR/$DEX.service" || -L "$APP_DIR/dex" || "$(read_value "$DEX_DB_MARK")" == dex ]]; then
    # Module off or a release without the component: hand the database back before an older executor can open it.
    if [[ "$TEST_MODE" != 1 ]]; then
      if [[ -f "$UNIT_DIR/$DEX.service" ]] && ! is_unit_masked "$DEX.service"; then
        steady systemctl disable --now --quiet "$DEX" || return 1
      fi
      stop_dex_unit || return 1
      if [[ "$(read_value "$DEX_DB_MARK")" == dex ]]; then
        # move-db.ts is not part of the DEX fingerprint, and masked mode removes $APP_DIR/dex: fall back to current/previous/executor.
        dex_from=''
        for dex_candidate_dir in "$target" "$(readlink -f "$APP_DIR/dex" 2>/dev/null || true)" \
            "$(readlink -f "$APP_DIR/current" 2>/dev/null || true)" "${previous_dir:-}" \
            "$(read_value "$from/dex")" "$(read_value "$from/executor")"; do
          if [[ -n "$dex_candidate_dir" && -f "$dex_candidate_dir/src/dex/move-db.ts" ]]; then
            dex_from=$dex_candidate_dir
            break
          fi
        done
        [[ -n "$dex_from" && -f "$dex_from/src/dex/move-db.ts" ]] || { log '找不到 DEX 价差组件目录，无法把库交回执行服务。'; return 1; }
        copy_dex_db "$dex_from" "$DEX_USER" "$DEX_STATE" "$SERVICE_USER" "$DATA_DIR" && set_dex_db executor || return 1
        changes+=('DEX 价差库已交回执行服务')
      fi
    fi
    if ! is_unit_masked "$DEX.service"; then rm -f "$UNIT_DIR/$DEX.service" || return 1; fi
    rm -f "$APP_DIR/dex" "$APP_DIR/dex.env" "$APP_DIR/.restarting-dex" "$APP_DIR/.dex-loaded-generation" || return 1
    changes_unit=1
  fi
  # Persist a requested restart before changing its files. This covers interruption during rollback even when
  # the previous code directory is identical (for example an environment-only change with the same TCP port).
  if [[ "$TEST_MODE" != 1 ]] && ((configured)); then
    if ((change_ex)); then : >"$APP_DIR/.restarting-executor" || return 1; fi
    if [[ -n "$ctl" ]] && ((change_ctl)); then : >"$APP_DIR/.restarting-control" || return 1; fi
    if [[ -n "$market" ]] && ((change_market)); then : >"$APP_DIR/.restarting-market" || return 1; fi
    if [[ "$dex_mode" == on ]] && ((change_dex)); then : >"$APP_DIR/.restarting-dex" || return 1; fi
  fi
  put_file "$to/executor.service" "$UNIT_FILE" 644 || return 1
  put_file "$to/control-proxy.env" "$APP_DIR/helper-proxy.env" 600 || return 1
  helper_changed=0
  for unit in "${HELPER_UNITS[@]}"; do
    [[ -f "$to/$unit" ]] || continue
    if is_unit_masked "$unit"; then
      skipped+=("屏蔽单元 $unit")
      continue
    fi
    if ! cmp -s "$to/$unit" "$UNIT_DIR/$unit"; then
      put_file "$to/$unit" "$UNIT_DIR/$unit" 644 || return 1
      helper_changed=1
    fi
  done
  if ((helper_changed)); then changes+=('页面助手单元'); fi
  if [[ -n "$ctl" ]]; then
    put_file "$to/control.service" "$UNIT_DIR/$CONTROL.service" 644 && put_file "$to/control-listen.json" "$APP_DIR/control-listen.json" 644 &&
      put_file "$to/control-proxy.env" "$APP_DIR/control-proxy.env" 600 && switch_link "$exe" "$APP_DIR/executor" && switch_link "$ctl" "$APP_DIR/control" || return 1
  fi
  if [[ -n "$market" ]]; then
    put_file "$to/market.service" "$UNIT_DIR/$MARKET.service" 644 && put_file "$to/market.env" "$APP_DIR/market.env" 600 &&
      switch_link "$market" "$APP_DIR/market" || return 1
  fi
  if [[ "$dex_mode" == on ]]; then
    put_file "$to/dex.service" "$UNIT_DIR/$DEX.service" 644 && put_file "$to/dex.env" "$APP_DIR/dex.env" 600 &&
      switch_link "$dex" "$APP_DIR/dex" || return 1
  fi
  switch_link "$target" "$APP_DIR/current" || return 1
  if ((moving)); then changes+=("程序 $(head -n1 "$target/VERSION")"); fi
  if ((changes_unit)); then changes+=('systemd 单元'); else skipped+=('systemd 单元（未变化）'); fi
  if [[ "$TEST_MODE" == 1 ]]; then
    if ((token_revocation_pending)); then as_service /bin/sh -ec "$revocation_prestart" sh "$revocation_marker" "$DATA_DIR" || return 1; fi
    if ((token_revocation_pending)); then as_service "$password_launcher" "$DATA_DIR" /bin/true || return 1; fi
    skipped+=('systemctl（测试模式）'); return 0
  fi
  if ((!changes_unit && !helper_changed)); then
    for unit in "$SERVICE" "$CONTROL" "$MARKET" "$DEX" "${HELPER_UNITS[@]}"; do
      ! is_unit_masked "$unit" || continue
      [[ $(systemctl show -p NeedDaemonReload --value "$unit" 2>/dev/null) != yes ]] || { changes_unit=1; break; }
    done
  fi
  if ((changes_unit || helper_changed)); then steady systemctl daemon-reload || return 1; fi
  if ((!configured)); then skipped+=('启动服务（尚无 config.json）'); return 0; fi
  if ((token_revocation_pending)) && ! password_launcher_loaded; then
    stop_unproved_password_writer
    log '执行服务的实际启动命令缺少凭据清理检查。'; return 1
  fi
  enable_service "$SERVICE" || return 1
  if ! systemctl is-active --quiet "$SERVICE"; then action_ex=start
  elif ((change_ex)) || { [[ -n "$exe" ]] && ! running_from "$SERVICE" "$exe"; }; then action_ex=restart; fi
  # Page imports restart the executor independently of the installer. Compare the configuration in that process,
  # including when the files have since been changed back to the last installed values.
  if [[ -n "$exe" && -z "$action_ex" ]]; then
    probe_status=0
    probe_execution_config "$target" "$(read_value "$to/config-key")" || probe_status=$?
    case $probe_status in
      0) ;;
      3) action_ex=restart ;;
      *) log '暂时无法确认执行服务的实际配置，保留运行中的执行服务。'; return 1 ;;
    esac
  fi
  if [[ -n "$ctl" ]]; then
    enable_service "$CONTROL" || return 1
    if ! systemctl is-active --quiet "$CONTROL"; then action_ctl=start
    elif ((change_ctl)) || ! running_from "$CONTROL" "$ctl"; then action_ctl=restart
    elif ((moving)) || [[ "$(read_value "$from/current")" != "$target" ]]; then action_ctl=reload; fi
  fi
  # Confirm the market generation before touching a live writer or reloading the page. No service dependency
  # binds their lifetimes; an independent market restart can be rolled back while existing orders reconcile.
  if [[ -n "$market" ]]; then
    enable_service "$MARKET" || return 1
    if ! systemctl is-active --quiet "$MARKET"; then action_market=start
    elif ((change_market)) || ! running_from "$MARKET" "$market" || ! probe_market "$target" "$market"; then action_market=restart; fi
    if [[ -n "$action_market" ]]; then
      steady systemctl reset-failed "$MARKET" 2>/dev/null || true
      steady systemctl "$action_market" "$MARKET" && healthy_market "$target" "$market" || return 1
      rm -f "$APP_DIR/.restarting-market" || return 1
      changes+=("行情服务已$([[ $action_market == start ]] && echo 启动 || echo 重启)")
    else skipped+=('行情服务（运行正常）'); fi
  fi
  if [[ -n "$action_ex" ]]; then
    touch "$work_dir/before-start" || return 1
    steady systemctl reset-failed "$SERVICE" 2>/dev/null || true
    # restart also starts an inactive unit. A plain start could race an automatic start after the state check:
    # its access-url might already have been written before our marker, leaving a healthy generation unprovable.
    if ! steady systemctl restart "$SERVICE" || { ((token_revocation_pending)) && [[ -e $revocation_witness || -L $revocation_witness ]]; }; then
      if ((token_revocation_pending)); then
        stop_unproved_password_writer
      fi
      return 1
    fi
    healthy_executor "$exe" || return 1
    if [[ -n "$exe" ]] && ! probe_execution_config "$target" "$(read_value "$to/config-key")"; then
      log '新执行服务未能确认目标配置，正在恢复。'; return 1
    fi
    rm -f "$APP_DIR/.restarting-executor" || return 1
    changes+=("执行服务已$([[ $action_ex == start ]] && echo 启动 || echo 重启)")
  else skipped+=('执行服务（继续运行）'); fi
  # After the executor: a running pre-split executor writes varlighter.sqlite itself, the new one only forwards. Taking the
  # database over stops DEX first; a DEX failure rolls the whole deployment back like a market failure.
  if [[ "$dex_mode" == on ]]; then
    # The other components may have taken time to start. Recheck before enabling DEX or moving its database.
    confirm_dex_start || return 1
    enable_service "$DEX" || return 1
    if [[ "$(read_value "$DEX_DB_MARK")" != dex ]]; then
      as_root_dir "$DEX_STATE" 700 "$DEX_USER" "$DEX_USER" || return 1
      copy_dex_db "$target" "$SERVICE_USER" "$DATA_DIR" "$DEX_USER" "$DEX_STATE" && set_dex_db dex || return 1
      changes+=('DEX 价差库已移到独立服务')
      action_dex=start
    elif ! systemctl is-active --quiet "$DEX"; then action_dex=start
    elif ((change_dex)) || ! running_from "$DEX" "$dex" || ! probe_dex "$target" "$dex" ||
        { dex_unit_takes_keys "$to/dex.service" && ! dex_received_keys; }; then action_dex=restart; fi
    if [[ -n "$action_dex" ]]; then
      steady systemctl reset-failed "$DEX" 2>/dev/null || true
      restart_checked_dex "$target" "$dex" "$to/dex.service" || return 1
      rm -f "$APP_DIR/.restarting-dex" || return 1
      changes+=("DEX 价差服务已$([[ $action_dex == start ]] && echo 启动 || echo 重启)")
    else skipped+=('DEX 价差服务（运行正常）'); fi
  elif [[ "$dex_mode" == masked ]]; then
    stop_dex_unit || return 1
    rm -f "$APP_DIR/.restarting-dex" || return 1
    skipped+=('DEX 价差服务（已屏蔽，保留 mask）')
  fi
  if [[ -n "$ctl" ]]; then
    # Even an unchanged, apparently active unit can have stopped answering. Repair the browser process alone.
    if [[ -z "$action_ctl" ]] && ! probe_control "$target"; then action_ctl=restart; fi
    if [[ -n "$action_ctl" ]]; then
      steady systemctl reset-failed "$CONTROL" 2>/dev/null || true
      steady systemctl "$action_ctl" "$CONTROL" && healthy_control "$target" || return 1
      rm -f "$APP_DIR/.restarting-control" || return 1
      case $action_ctl in start) name=已启动 ;; restart) name=已重启 ;; reload) name=已重载页面 ;; esac
      changes+=("控制面$name")
    else skipped+=('控制面（运行正常）'); fi
  fi
}

# Hold signals until either the candidate or its predecessor has been verified, including control-only reloads.
trap 'interrupted=1; log "收到停止信号：版本正在切换，检查结束后再退出"' INT TERM HUP
trap '' PIPE
report_dex_keys() {
  if ((set_dex_keys)); then log "$dex_keys_out"
  elif ((unset_dex_keys)); then
    if ((dex_keys_changed)); then log 'DEX 价差场所账户已去掉'; else log 'DEX 价差场所账户（本来就没有）'; fi
  fi
}
dex_file_generation() {
  plain_or_absent "$DEX_KEYS_FILE" || return 1
  if [[ -f "$DEX_KEYS_FILE" ]]; then LC_ALL=C TZ=UTC stat -c '%d:%i:%s:%y:%z' -- "$DEX_KEYS_FILE"
  else printf 'absent\n'; fi
}
dex_unit_takes_keys() {
  grep -Fxq -e "EnvironmentFile=-$DEX_KEYS_FILE" -e "EnvironmentFile=$DEX_KEYS_FILE" -- "$1"
}
dex_received_keys() { # check or remember the exact process and file verified after restart
  local mode=${1:-check} pid stamp
  pid=$(systemctl show -p MainPID --value "$DEX") && [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  stamp=$(dex_file_generation) || return 1
  "$NODE_BIN" --input-type=module - "$pid" "$DEX_KEYS_FILE" "$stamp" >"$work_dir/dex-loaded-generation" <<'JS' || return 1
import { existsSync, readFileSync } from 'node:fs';
try {
  const [pid, file, stamp] = process.argv.slice(2);
  const received = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').filter(item => item.startsWith('TP_DEX_KEYS='));
  if (existsSync(file) ? received.length !== 1 || received[0] + '\n' !== readFileSync(file, 'utf8') : received.length !== 0) throw new Error();
  const proc = readFileSync(`/proc/${pid}/stat`, 'utf8'), boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const started = proc.slice(proc.lastIndexOf(') ') + 2).split(' ')[19];
  if (!/^\d+$/.test(started) || !boot) throw new Error();
  process.stdout.write(JSON.stringify([boot, pid, started, stamp]));
} catch { process.exitCode = 1; }
JS
  [[ "$(dex_file_generation)" == "$stamp" && "$(systemctl show -p MainPID --value "$DEX")" == "$pid" ]] || return 1
  if [[ "$mode" == remember ]]; then
    [[ "$stamp" == "$2" ]] && put_file "$work_dir/dex-loaded-generation" "$APP_DIR/.dex-loaded-generation" 600
  else cmp -s -- "$work_dir/dex-loaded-generation" "$APP_DIR/.dex-loaded-generation"; fi
}
restart_checked_dex() {
  local before=''
  [[ -f "$3" && -r "$3" ]] || return 1
  if dex_unit_takes_keys "$3"; then before=$(dex_file_generation) || return 1; else [[ $? == 1 ]] || return 1; fi
  confirm_dex_start || return 1
  steady systemctl restart "$DEX" && healthy_dex "$1" "$2" || return 1
  if [[ -z "$before" ]]; then
    # An earlier release can run while an account file is retained for a subsequent upgrade.
    rm -f -- "$APP_DIR/.dex-loaded-generation"
  else
    dex_received_keys remember "$before"
  fi
}
refresh_installed_dex() {
  steady systemctl reset-failed "$DEX" 2>/dev/null || true
  restart_checked_dex "$1" "$1" "$UNIT_DIR/$DEX.service" && rm -f -- "$APP_DIR/.restarting-dex"
}
if ((keep_unconfigured)); then
  # No replacement deployment can be prepared. Operate only on the account file and the installed DEX generation.
  dex_pin=''
  legacy_dex_unit=0
  if [[ "$TEST_MODE" != 1 ]]; then
    dex_status=$(systemctl show -p ActiveState --value "$DEX") || {
      if [[ $? == 4 && ! -e "$UNIT_DIR/$DEX.service" ]]; then dex_status=inactive
      else fail '无法核实 DEX 服务状态'; fi
    }
    case "$dex_status" in
      active|activating|reloading)
        dex_pin=$(readlink -f -- "$APP_DIR/dex") || fail '无法解析当前 DEX 程序，已保留原账户'
        [[ "$dex_pin" == "$APP_DIR/releases/"* && -f "$dex_pin/src/dex/probe.ts" ]] || fail '无法核实当前 DEX 程序，已保留原账户'
        [[ -f "$UNIT_DIR/$DEX.service" && -r "$UNIT_DIR/$DEX.service" ]] || fail '无法核实已安装的 DEX 服务单元'
        if dex_unit_takes_keys "$UNIT_DIR/$DEX.service"; then legacy_dex_unit=0
        elif [[ $? == 1 ]]; then legacy_dex_unit=1; else fail '无法读取当前 DEX 场所账户投递设置'; fi
        if ((!dex_keys_changed)) && [[ ! -e "$APP_DIR/.restarting-dex" ]] && { ((legacy_dex_unit)) || dex_received_keys; }; then dex_pin=''; fi ;;
      inactive|failed) ;;
      *) fail "DEX 服务正在切换状态（$dex_status），请稍后重试" ;;
    esac
  fi
  if apply_dex_keys && { [[ -z "$dex_pin" ]] || refresh_installed_dex "$dex_pin"; }; then
    dex_keys_applied=0
    report_dex_keys
    if ((legacy_dex_unit)); then log '当前 DEX 单元尚不支持场所账户投递，已保留指定的文件状态。'
    elif [[ -n "$dex_pin" ]]; then log '已确认当前 DEX 进程重新读取了场所账户。'; fi
    exit 0
  fi
  restore_import || fail '未能完整恢复原 DEX 账户，已保留恢复目录'
  if [[ -n "$dex_pin" ]] && ! refresh_installed_dex "$dex_pin"; then
    restore_failed=1
    steady systemctl stop "$DEX" || fail "无法确认或停止 DEX 服务，恢复目录 ${backup_dir:-无文件变更}"
    fail "原 DEX 场所账户无法重新载入，已停止 DEX 服务，恢复目录 ${backup_dir:-无文件变更}"
  fi
  fail 'DEX 场所账户变更失败，已保留原部署并恢复原账户状态'
fi
# Optional observer, independent of activation and of the privileged request channels.
# Point at current like the import helper, so even an old installer cannot run a stale collector.
reconcile_crowdsec() {
  [[ "$TEST_MODE" != 1 ]] || return 0
  local target=$1 observer="$SERVICE-crowdsec" unit modified=0 fragment snapshot="$observer_dir/stats.json"
  if ((observer_overlap)); then skipped+=('拦截统计（目录已由其他组件使用）'); return 0; fi
  for unit in "$observer.service" "$observer.timer"; do
    if is_unit_masked "$unit"; then
      if systemctl is-active --quiet "$unit" 2>/dev/null; then steady systemctl stop "$unit" || true; fi
      skipped+=("拦截统计（$unit 已被屏蔽，保留 mask）")
      return 0
    fi
  done
  if [[ ! -e "$UNIT_DIR/$observer.timer" && ! -e "$UNIT_DIR/$observer.service" &&
        ( ! -f /var/lib/crowdsec/data/crowdsec.db || ! -f "$target/src/service/crowdsec-collector.ts" ) ]]; then
    skipped+=('拦截统计（未检测到默认库或版本不支持）')
    return 0
  fi
  for unit in "$observer.service" "$observer.timer"; do
    fragment=$(systemctl show -p FragmentPath --value "$unit" 2>/dev/null || true)
    if [[ ( -n "$fragment" && "$fragment" != "$UNIT_DIR/$unit" ) ]] ||
        { [[ -e "$UNIT_DIR/$unit" || -L "$UNIT_DIR/$unit" ]] && ! owned_observer_unit "$UNIT_DIR/$unit"; }; then
      skipped+=("拦截统计（保留已有同名单元 $unit）")
      return 0
    fi
  done
  if [[ -e "$observer_dir" || -L "$observer_dir" ]]; then
    if ! owned_observer_unit "$UNIT_DIR/$observer.service" ||
        [[ ! -d "$observer_dir" || -L "$observer_dir" || $(stat -c '%u:%G %a' -- "$observer_dir") != "0:$SERVICE_USER 750" ]]; then
      # Stop only our own pair before systemd can change a repurposed directory on the next firing.
      if owned_observer_unit "$UNIT_DIR/$observer.service" && owned_observer_unit "$UNIT_DIR/$observer.timer"; then
        steady systemctl disable --now --quiet "$observer.timer" || return 1
        steady systemctl stop "$observer.service" || return 1
        changes+=('已停止拦截统计采集（运行目录已被其他服务使用）')
      fi
      skipped+=('拦截统计（保留已有同名目录）')
      return 0
    fi
  fi
  if [[ ! -f /var/lib/crowdsec/data/crowdsec.db || ! -f "$target/src/service/crowdsec-collector.ts" ]]; then
    if [[ -e "$UNIT_DIR/$observer.timer" ]]; then steady systemctl disable --now --quiet "$observer.timer" || return 1; fi
    if [[ -e "$UNIT_DIR/$observer.service" ]]; then
      steady systemctl stop "$observer.service" || return 1
      if [[ -f "$snapshot" && ! -L "$snapshot" && $(stat -c '%u:%G %a %h' -- "$snapshot") == "0:$SERVICE_USER 640 1" ]]; then
        rm -f -- "$snapshot" || return 1
      fi
      if [[ -d "$observer_dir" ]]; then rmdir --ignore-fail-on-non-empty -- "$observer_dir" || return 1; fi
    fi
    rm -f -- "$UNIT_DIR/$observer.timer" "$UNIT_DIR/$observer.service" || return 1
    steady systemctl daemon-reload || return 1
    changes+=('已撤下拦截统计采集')
    return 0
  fi
  for unit in "$observer.service" "$observer.timer"; do
    render_to "$target/deploy/$unit" "$work_dir/$unit" || return 1
    if ! cmp -s "$work_dir/$unit" "$UNIT_DIR/$unit" || [[ -L "$UNIT_DIR/$unit" || $(stat -c '%u %a %h' "$UNIT_DIR/$unit") != '0 644 1' ]]; then
      put_file "$work_dir/$unit" "$UNIT_DIR/$unit" 644 || return 1
      modified=1
    elif [[ $(systemctl show -p NeedDaemonReload --value "$unit") == yes ]]; then modified=1; fi
  done
  if ((modified)); then steady systemctl daemon-reload || return 1; fi
  enable_service "$observer.timer" || return 1
  if ((modified)) || ! systemctl is-active --quiet "$observer.timer"; then
    steady systemctl restart "$observer.timer" || return 1
    changes+=('CrowdSec 拦截统计定时采集')
  else skipped+=('拦截统计采集（运行正常）'); fi
}
# Optional daily disaster-recovery backup timer (docs/backup.md). Opt-in via --enable-backup or existing backup.conf /
# managed units, so existing deployments and tests stay untouched until opted in.
ensure_private_backup_dir() {
  local dir=$1 expected_uid=0 parent
  [[ "$TEST_MODE" != 1 ]] || expected_uid=$(id -u)
  [[ ! -L "$dir" ]] || { log "自动备份目录不能是符号链接：$dir"; return 1; }
  if [[ -e "$dir" ]]; then
    if [[ ! -d "$dir" || "$(stat -c %u -- "$dir")" != "$expected_uid" ]] || ! mode_is_private "$dir"; then
      log "已有自动备份目录 $dir 的类型、属主或权限不符（须 0700 且归属当前管理账户）"
      return 1
    fi
    return 0
  fi
  parent=$(dirname -- "$dir")
  [[ -d "$parent" && ! -L "$parent" ]] || { log "自动备份目录的父目录不存在或为符号链接：$parent"; return 1; }
  if [[ "$TEST_MODE" != 1 ]]; then
    if [[ "$(stat -c %u -- "$parent")" != 0 ]] || ! mode_denies_other_writers "$parent"; then
      log "自动备份目录的父目录 $parent 须由 root 所有且组和其他人不可写"
      return 1
    fi
  fi
  as_root_dir "$dir" 700 || return 1
}
update_backup_keep_conf() {
  local conf="$BACKUP_CONF_DIR/backup.conf" expected_uid=0 tmp_conf
  [[ "$TEST_MODE" != 1 ]] || expected_uid=$(id -u)
  ensure_private_backup_dir "$BACKUP_CONF_DIR" || return 1
  if [[ -e "$conf" || -L "$conf" ]]; then
    if [[ ! -f "$conf" || -L "$conf" || "$(stat -c '%u:%h' -- "$conf")" != "$expected_uid:1" ]] || ! mode_is_private "$conf"; then
      log "已有备份配置文件 $conf 须为单链接普通文件且权限为 0600"
      return 1
    fi
  fi
  tmp_conf=$(mktemp "$BACKUP_CONF_DIR/.backup.conf.XXXXXXXX") || return 1
  chmod 600 "$tmp_conf" || { rm -f -- "$tmp_conf"; return 1; }
  if ! "$NODE_BIN" --input-type=module - "$conf" "$tmp_conf" "$backup_keep_arg" <<'JS'
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const [src, dst, keep] = process.argv.slice(2);
const lines = existsSync(src) ? readFileSync(src, 'utf8').replace(/\r\n/g, '\n').split('\n') : ['# 统一交易平台自动备份配置（0600 root:root）'];
if (lines.length && lines[lines.length - 1] === '') lines.pop();
let replaced = false;
const next = lines.map(line => {
  if (/^\s*TP_BACKUP_KEEP\s*=/.test(line)) { replaced = true; return `TP_BACKUP_KEEP=${keep}`; }
  return line;
});
if (!replaced) next.push(`TP_BACKUP_KEEP=${keep}`);
writeFileSync(dst, next.join('\n') + '\n', { mode: 0o600 });
JS
  then
    rm -f -- "$tmp_conf"
    return 1
  fi
  if [[ -f "$conf" ]] && cmp -s -- "$tmp_conf" "$conf"; then
    rm -f -- "$tmp_conf"
    return 0
  fi
  if sync "$tmp_conf" && mv -Tf -- "$tmp_conf" "$conf" && sync "$BACKUP_CONF_DIR"; then
    changes+=("自动备份保留份数（TP_BACKUP_KEEP=$backup_keep_arg）")
    return 0
  fi
  rm -f -- "$tmp_conf" 2>/dev/null || true
  return 1
}
reconcile_backup() {
  local target=$1 reconcile_mode=${2:-apply} backup_unit="$SERVICE-backup" unit modified=0 fragment
  local managed_present=0 has_assets=0 expected_uid=0 existing_backup_dir='' existing_backup_conf=''
  local req_enable=$enable_backup req_disable=$disable_backup req_keep=$backup_keep_arg
  local req_dir_explicit=$backup_dir_explicit req_conf_explicit=$backup_conf_explicit
  if [[ "$reconcile_mode" == rollback ]]; then
    # Automatic rollback after a failed candidate must not apply the failed command's backup toggle/overrides.
    req_enable=0
    req_disable=0
    req_keep=''
    req_dir_explicit=0
    req_conf_explicit=0
  fi
  [[ "$TEST_MODE" != 1 ]] || expected_uid=$(id -u)
  for unit in "$backup_unit.service" "$backup_unit.timer"; do
    if is_unit_masked "$unit"; then
      if [[ "$TEST_MODE" != 1 ]] && systemctl is-active --quiet "$unit" 2>/dev/null; then
        steady systemctl stop "$unit" || true
      fi
      if ((req_enable || req_disable)) || [[ -e "$UNIT_DIR/$unit" || -L "$UNIT_DIR/$unit" ]]; then
        skipped+=("自动备份（$unit 已被屏蔽，保留 mask）")
      fi
      return 0
    fi
  done
  for unit in "$backup_unit.service" "$backup_unit.timer"; do
    if [[ "$TEST_MODE" != 1 ]]; then
      fragment=$(systemctl show -p FragmentPath --value "$unit" 2>/dev/null || true)
      if [[ -n "$fragment" && "$fragment" != "$UNIT_DIR/$unit" ]]; then
        if ((req_enable || req_disable)); then skipped+=("自动备份（保留已有同名单元 $unit）"); fi
        return 0
      fi
    fi
    if [[ -e "$UNIT_DIR/$unit" || -L "$UNIT_DIR/$unit" ]]; then
      if owned_backup_unit "$UNIT_DIR/$unit"; then
        managed_present=1
      else
        if ((req_enable || req_disable)); then skipped+=("自动备份（保留已有同名单元 $unit）"); fi
        return 0
      fi
    fi
  done
  if ((!req_enable && !req_disable && !managed_present)); then
    return 0
  fi
  if [[ -f "$target/deploy/backup.sh" && -f "$target/deploy/$backup_unit.service" && -f "$target/deploy/$backup_unit.timer" ]]; then
    has_assets=1
  fi
  if ((req_disable || !has_assets)); then
    if ((managed_present)); then
      if [[ "$TEST_MODE" != 1 ]]; then
        if [[ -e "$UNIT_DIR/$backup_unit.timer" ]]; then steady systemctl disable --now --quiet "$backup_unit.timer" || return 1; fi
        if [[ -e "$UNIT_DIR/$backup_unit.service" ]]; then steady systemctl stop "$backup_unit.service" 2>/dev/null || true; fi
      fi
      rm -f -- "$UNIT_DIR/$backup_unit.timer" "$UNIT_DIR/$backup_unit.service" || return 1
      if [[ "$TEST_MODE" != 1 ]]; then steady systemctl daemon-reload || return 1; fi
      write_backup_schedule_state 0 || return 1
      changes+=('已停用并撤下自动备份定时单元（已有备份归档已保留）')
    elif ((req_disable)); then
      if [[ -e "$APP_DIR/backup-status/schedule.json" || -L "$APP_DIR/backup-status/schedule.json" || -e "$APP_DIR/backup-status/status.json" || -L "$APP_DIR/backup-status/status.json" ]]; then
        write_backup_schedule_state 0 || return 1
      fi
      skipped+=('自动备份（本来就未启用）')
    fi
    return 0
  fi
  if owned_backup_unit "$UNIT_DIR/$backup_unit.service"; then
    if ((!req_dir_explicit)); then
      existing_backup_dir=$(installed_unit_path "$UNIT_DIR/$backup_unit.service" --backup-dir 2>/dev/null || true)
      if [[ -n "$existing_backup_dir" ]]; then BACKUP_DIR=$existing_backup_dir; fi
    fi
    if ((!req_conf_explicit)); then
      existing_backup_conf=$(installed_unit_path "$UNIT_DIR/$backup_unit.service" --optional-config /backup.conf 2>/dev/null || true)
      if [[ -n "$existing_backup_conf" ]]; then BACKUP_CONF_DIR=$existing_backup_conf; fi
    fi
  fi
  validate_backup_paths || return 1
  ensure_private_backup_dir "$BACKUP_DIR" || return 1
  ensure_backup_status_dir || return 1
  write_backup_schedule_state 1 || return 1
  if [[ -n "$req_keep" ]]; then
    update_backup_keep_conf || return 1
  fi
  for unit in "$backup_unit.service" "$backup_unit.timer"; do
    render_to "$target/deploy/$unit" "$work_dir/$unit" || return 1
    if ! cmp -s "$work_dir/$unit" "$UNIT_DIR/$unit" || [[ -L "$UNIT_DIR/$unit" || $(stat -c '%u %a %h' "$UNIT_DIR/$unit") != "$expected_uid 644 1" ]]; then
      put_file "$work_dir/$unit" "$UNIT_DIR/$unit" 644 || return 1
      modified=1
    elif [[ "$TEST_MODE" != 1 && $(systemctl show -p NeedDaemonReload --value "$unit") == yes ]]; then
      modified=1
    fi
  done
  if [[ "$TEST_MODE" == 1 ]]; then
    if ((modified)); then changes+=('自动备份定时单元'); else skipped+=('自动备份定时单元（未变化）'); fi
    return 0
  fi
  if ((modified)); then steady systemctl daemon-reload || return 1; fi
  enable_service "$backup_unit.timer" || return 1
  if ((modified)) || ! systemctl is-active --quiet "$backup_unit.timer"; then
    steady systemctl restart "$backup_unit.timer" || return 1
    changes+=('每日自动备份定时器')
  else skipped+=('自动备份定时器（运行正常）'); fi
}
activate_candidate() {
  resume_password_writer=0 # activate and its fallback now own recovery
  apply_dex_keys && activate "$candidate" "$STATE" || return 1
  if [[ ! -d "$STATE" ]] || ! diff -qr "$candidate" "$STATE/" >/dev/null; then
    save_record "$candidate" || { log '无法保存候选部署状态，将恢复上一部署。'; return 1; }
  fi
}
if activate_candidate; then
  import_backup=''
  dex_keys_applied=0
  if ((set_dex_keys)); then log "$dex_keys_out"
  elif ((unset_dex_keys)); then
    if ((dex_keys_changed)); then changes+=('DEX 价差场所账户已去掉'); else skipped+=('DEX 价差场所账户（本来就没有）'); fi
  fi
  # ExecStartPre cleaned any late write before this generation could load it. Confirm the witness before disarming.
  finish_password_revocation
  # Compatibility with a subsequent older installer.
  if ((configured)); then printf '%s\n' "$applied" >"$work_dir/applied"; put_file "$work_dir/applied" "$APP_DIR/.applied-config" 600; fi
else
  log '服务没有正常启动，最近日志：'; journal_tail
  restore_import || fail '自动恢复配置未完成，未使用部分恢复的配置重新激活服务'
  if [[ -n "$previous_dir" && -d "$previous_dir" && -f "$CONF_DIR/config.json" ]]; then
    read -r previous_version _ <"$previous_dir/VERSION"
    if ! previous_check=$(as_service "$NODE_BIN" "$previous_dir/src/service/main.ts" --config "$CONF_DIR/config.json" --check-config 2>&1); then
      fail "新版本 $new_version 启动失败；上一版本 $previous_version 不接受当前配置（$previous_check），未回退。请恢复兼容配置后重新执行本脚本"
    fi
    fallback="$work_dir/fallback"
    mkdir -m 700 "$fallback" || fail '无法准备回退记录。'
    ensure_market_account "$previous_dir" || fail "新版本 $new_version 启动失败，上一版本 $previous_version 的行情账户未通过核验，无法重新启用。"
    ensure_dex_account "$previous_dir" || fail "新版本 $new_version 启动失败，上一版本 $previous_version 的 DEX 价差账户未通过核验，无法重新启用。"
    if prepare_record "$previous_dir" "$STATE" "$fallback" "$DEX_KEYS_FILE" rollback && activate "$fallback" "$candidate"; then
      finish_password_revocation
      save_record "$fallback" || fail '已切回上一版，但无法保存部署状态。'
      reconcile_crowdsec "$previous_dir" || log '拦截统计单元恢复失败，请重跑安装器'
      reconcile_backup "$previous_dir" rollback || log '自动备份单元恢复失败，请重跑安装器'
      if [[ "$TEST_MODE" != 1 ]]; then ensure_import_path "$previous_dir"; fi
      if [[ "$(read_value "$fallback/dex-mode")" == off && "$(read_dex_config_setting "$configured")" == on ]]; then
        fail "新版本 $new_version 启动失败，已回退到 $previous_version，平台 DEX 已停用；请核实 $XYZ_LADDER_SERVICE 状态后重新执行安装"
      fi
      fail "新版本 $new_version 启动失败，已回退到 $previous_version 并确认运行正常；请按上面的日志处理"
    fi
    journal_tail
    fail "新版本 $new_version 启动失败，已尝试切回 $previous_version，但服务仍未正常运行；请按日志处理后重新执行本脚本"
  fi
  if [[ "$TEST_MODE" != 1 ]]; then
    [[ ! -f "$UNIT_DIR/$CONTROL.service" ]] || is_unit_masked "$CONTROL.service" || steady systemctl disable --now --quiet "$CONTROL" || true
    [[ ! -f "$UNIT_DIR/$MARKET.service" ]] || is_unit_masked "$MARKET.service" || steady systemctl disable --now --quiet "$MARKET" || true
    [[ ! -f "$UNIT_DIR/$DEX.service" ]] || is_unit_masked "$DEX.service" || steady systemctl disable --now --quiet "$DEX" || true
    is_unit_masked "$SERVICE.service" || steady systemctl disable --now --quiet "$SERVICE" || true
  fi
  fail '服务启动失败，尚无可运行的上一版；请按上面的日志检查配置后重新执行本脚本'
fi
if [[ "$TEST_MODE" != 1 || ${TP_TEST_ARM:-0} == 1 ]]; then ensure_import_path "$release_dir"; fi
reconcile_crowdsec "$release_dir" || log '拦截统计单元更新失败，交易服务不受影响，请重跑安装器'
if ((backup_change)); then
  reconcile_backup "$release_dir" || fail '自动备份配置失败，交易服务不受影响，请检查参数与目录权限后重试'
else
  reconcile_backup "$release_dir" || log '自动备份单元更新失败，交易服务不受影响，请重跑安装器'
fi
trap 'exit 130' INT TERM HUP
trap - PIPE
if ((interrupted)); then log '已收到停止信号；服务已正常运行，安装已完成。'; fi

# The workbench's sender on this machine, when it pushes to the same receiver: the receiver takes the newest beat, so the
# two would alternate with different answers. Only its timer is switched off; its files stay.
if ((watch_change && !watch_off && configured)) && [[ "$TEST_MODE" != 1 && -f "$WATCH_SENDER" ]] && ! is_unit_masked main-watch-sender.timer && systemctl is-enabled --quiet main-watch-sender.timer 2>/dev/null; then
  pushed_to=$("$NODE_BIN" -e 'try { const w = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).watch; if (w && typeof w.url === "string") process.stdout.write(w.url); } catch {}' "$CONF_DIR/config.json")
  sender_to=$(sed -n 's/^[[:space:]]*HEARTBEAT_URL[[:space:]]*=[[:space:]]*//p' "$WATCH_SENDER" | tail -n 1 | tr -d "\"' ")
  if [[ -n "$pushed_to" && "$pushed_to" == "$sender_to" ]]; then
    if systemctl disable --now --quiet main-watch-sender.timer; then changes+=('停用工作台版本的心跳推送 main-watch-sender.timer（同一地址改由本服务推送；副服务器从此只收到本服务的就绪情况，工作台是否正常不再上报）')
    else log '无法停用 main-watch-sender.timer：它与本服务推送到同一地址，请手工执行 sudo systemctl disable --now main-watch-sender.timer'; fi
  fi
fi

# ---- 7. 清理旧版本 -------------------------------------------------------------------
current_dir=$(readlink -f "$APP_DIR/current")
executor_dir=$(read_value "$STATE/executor")
control_dir=$(read_value "$STATE/control")
market_dir=$(read_value "$STATE/market")
dex_dir=$(read_value "$STATE/dex")
# The release whose move-db copied the database stays until the database is handed back.
dex_link=$(readlink -f "$APP_DIR/dex" 2>/dev/null || true)
kept=0
while IFS= read -r dir; do
  [[ -n "$dir" ]] || continue
  if [[ "$dir" == "$current_dir" || "$dir" == "$executor_dir" || "$dir" == "$control_dir" || "$dir" == "$market_dir" || "$dir" == "$previous_dir" ||
        "$dir" == "$previous_executor" || "$dir" == "$previous_control" || "$dir" == "$previous_market" ||
        "$dir" == "$dex_dir" || "$dir" == "$previous_dex" || "$dir" == "$dex_link" ]] || ((kept < KEEP_RELEASES)); then kept=$((kept + 1)); continue; fi
  rm -rf "$dir"
done < <(find "$APP_DIR/releases" -mindepth 1 -maxdepth 1 -type d ! -name '*.staging' -printf '%T@ %p\n' | sort -rn | cut -d' ' -f2-)
find "$APP_DIR/releases" -mindepth 1 -maxdepth 1 -type d -name '*.staging' -exec rm -rf {} +
find "$RECORDS" -mindepth 1 -maxdepth 1 -type d -name 'state.*' ! -path "$(readlink -f "$STATE")" -exec rm -rf {} +

# ---- 8. 小结 --------------------------------------------------------------------------
log "版本：$new_version"
if ((${#changes[@]})); then log "已更新：$(join "${changes[@]}")"; else log '无变化。'; fi
if ((${#skipped[@]})); then log "跳过：$(join "${skipped[@]}")"; fi
if ((!configured)); then
  log "下一步：参照 $CONF_DIR/config.example.json 与 secrets.example.json 写好 $CONF_DIR/config.json 与 secrets.json，再执行一次本脚本。"
else
  # bare: 1 when config.json names no module yet (only the service's own settings, and any retired pairs block).
  read -r bare port host < <("$NODE_BIN" -e 'let c = {}; try { c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch {}
    const own = new Set(["secretsFile", "port", "host", "budget", "summary", "watch", "disabledModules", "pairs"]);
    const bare = c && typeof c === "object" && !Array.isArray(c) && Object.keys(c).every(key => own.has(key)) ? 1 : 0;
    const h = typeof c.host === "string" ? c.host : ""; process.stdout.write(bare + " " + String(c.port ?? 4720) + " " + (h.includes(":") ? "[" + h + "]" : h) + "\n");' "$CONF_DIR/config.json")
  if [[ -f "$CONF_DIR/login-password" ]]; then login_hint='用登录密码登录'; else login_hint="用 sudo cat $DATA_DIR/access-url 里的链接登录（设置登录密码：sudo bash install.sh --set-password）"; fi
  if [[ -n "$host" ]]; then
    log "页面：http://$host:$port/ ，$login_hint（Tailscale 不通时：ssh -N -L $port:127.0.0.1:$port <服务器> 后打开 http://127.0.0.1:$port/）。"
  else
    log "本机页面：在自己电脑上执行 ssh -N -L $port:127.0.0.1:$port <服务器>，再打开 http://127.0.0.1:$port/ ，$login_hint；在 config.json 写 \"host\": \"<Tailscale IP>\" 可免隧道。"
  fi
  [[ "$bare" != 1 ]] || log "下一步：在页面「设置」的「从工作台导入」里点「读取工作台」，勾选要导入的模块后导入。"
fi
