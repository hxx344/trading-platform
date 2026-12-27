#!/usr/bin/env bash
# 以太坊主网 MEV Worker 独立节点机一键部署与增量升级脚本（docs/mev.md 第 3 节）。
#
#   首次安装请用 README 中带摘要校验的一键命令。
#   sudo bash install-mev-worker.sh --owner 0x... --ipc-path /var/lib/reth/reth.ipc --listen 100.64.0.9:4735
#
# 重复执行为增量幂等升级：先核对 SHA256SUMS、.mev-worker-sha256、Node.js、配置、密钥与单元摘要，
# 无变化且现网文件与服务正常时直接跳过下载、解压与重启；有变化时先通过 --check-config 校验再切换，失败或中断自动原子回滚。
# 遵守 L211：私钥与控制令牌绝不走命令行参数或环境变量，以 0600 root 文件写入并经 systemd LoadCredential 注入。
set -euo pipefail
umask 022

REPO=hxx344/trading-platform
SERVICE=trading-platform-mev-worker
SERVICE_USER=mev-worker
NODE_VERSION=24.15.0
KEEP_RELEASES=3
HEALTH_WAIT_S=30
APP_DIR=${MEV_WORKER_APP_DIR:-/opt/mev-worker}
CONF_DIR=${MEV_WORKER_CONF_DIR:-/etc/mev-worker}
DATA_DIR=${MEV_WORKER_DATA_DIR:-/var/lib/mev-worker}
UNIT_FILE=${MEV_WORKER_UNIT_FILE:-/etc/systemd/system/$SERVICE.service}
RELEASE_BASE=${MEV_WORKER_RELEASE_BASE:-https://github.com/$REPO/releases}
TEST_MODE=${TP_TEST_MODE:-0}
UNIT_DIR=$(dirname "$UNIT_FILE")
worker_ctl=systemctl
if [[ "$TEST_MODE" == 1 ]]; then
  # 离线回滚测试显式传入替身路径，普通测试跳过服务操作。
  worker_ctl=${TP_TEST_MEV_SYSTEMCTL:-}
  HEALTH_WAIT_S=1
fi

log() { printf '[mev-worker] %s\n' "$*" 2>/dev/null || true; }
join() { local out='' item; for item in "$@"; do out+="${out:+、}$item"; done; printf '%s' "$out"; }
steady() { ( trap '' INT TERM HUP; exec "$@" ); }
fail() { printf '[mev-worker] 安装失败：%s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'USAGE'
用法（以太坊节点机）：sudo bash install-mev-worker.sh [选项]
  --owner 0x...           利润收款冷钱包地址（首次安装必填；升级时留空沿用）
  --executor 0x...|-      已部署的主网 MevExecutor 合约地址（可选；传 - 清除）
  --listen HOST:PORT      Worker HTTP 控制面监听地址，默认 127.0.0.1:4735（建议绑定 Tailscale IP）
  --worker-id NAME        节点标识（可选，显示在主平台页面；传 - 清除）
  --ipc-path PATH|-       本机 Reth/Geth Unix IPC 路径（如 /var/lib/reth/reth.ipc；与 --rpc-url 至少配一个）
  --rpc-url URL|-         主网 HTTP RPC 地址（https 或本机/私网 http，如 http://127.0.0.1:8545）
  --send-rpc-url URL|-    可选专用发送节点地址（传 - 清除）
  --ws-url URL|-          可选 WebSocket 地址（wss 或本机/私网 ws；传 - 清除）
  --poll-ms N             区块轮询间隔（毫秒，100–30000；可选）
  --reth-group GROUP|-    可选：将 mev-worker 加入该系统组（SupplementaryGroups）以便访问 reth.ipc
  --key-stdin             从标准输入读取两行：第 1 行热钱包私钥（空行沿用），第 2 行控制令牌（空行沿用或首次自动生成）
  --control-token-stdin   仅从标准输入读取一行新的控制令牌（不改热钱包私钥）
  --version vX.Y.Z        安装指定版本（也用于回退）；默认最新正式版
  --package DIR           从本地发布目录安装（含 trading-platform.tar.gz、SHA256SUMS 与 SHA256SUMS.sig）
  --uninstall             停止并移除服务与程序目录，保留 /etc/mev-worker 与 /var/lib/mev-worker
  -h, --help              显示本说明
USAGE
  exit "${1:-0}"
}

mode_denies_other_writers() {
  local mode
  mode=$(stat -c %a -- "$1") || return 1
  [[ "$mode" =~ ^[0-7]{1,4}$ ]] || return 1
  (( (8#$mode & 0022) == 0 ))
}

plain_or_absent() {
  [[ ! -e "$1" && ! -L "$1" ]] && return 0
  [[ -f "$1" && ! -L "$1" && "$(stat -c %h -- "$1")" == 1 ]]
}

# L201：剥离尾斜杠后逐级核验目标与父目录均为安装账户所有、非符号链接且组/其他人不可写。
trusted_ancestors() {
  [[ "$TEST_MODE" != 1 ]] || return 0
  local target=$1 cur expected_uid=0
  [[ "$target" == /* ]] || fail "路径须为绝对路径：$target"
  cur=$target
  while [[ "$cur" == */ && "$cur" != / ]]; do cur=${cur%/}; done
  while [[ "$cur" != / ]]; do
    if [[ -L "$cur" ]]; then fail "路径含符号链接，拒绝信任：$cur"; fi
    if [[ -e "$cur" ]]; then
      [[ "$(stat -c %u -- "$cur")" == "$expected_uid" ]] || fail "路径不由 root 所有，拒绝信任：$cur"
      mode_denies_other_writers "$cur" || fail "路径组或其他人可写，拒绝信任：$cur"
    fi
    cur=$(dirname -- "$cur")
  done
}

version=''
explicit_version=0
package_dir=''
uninstall=0
opt_listen=''
opt_worker_id=''
opt_owner=''
opt_executor=''
opt_rpc_url=''
opt_send_rpc_url=''
opt_ws_url=''
opt_ipc_path=''
opt_poll_ms=''
opt_reth_group=''
key_stdin=0
control_token_stdin=0
has_reth_group=0

while (($#)); do
  case "$1" in
    --owner) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_owner=$2; shift 2 ;;
    --executor) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_executor=$2; shift 2 ;;
    --listen) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_listen=$2; shift 2 ;;
    --worker-id) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_worker_id=$2; shift 2 ;;
    --ipc-path) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_ipc_path=$2; shift 2 ;;
    --rpc-url) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_rpc_url=$2; shift 2 ;;
    --send-rpc-url) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_send_rpc_url=$2; shift 2 ;;
    --ws-url) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_ws_url=$2; shift 2 ;;
    --poll-ms) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_poll_ms=$2; shift 2 ;;
    --reth-group) [[ $# -ge 2 && -n "$2" ]] || usage 2; opt_reth_group=$2; has_reth_group=1; shift 2 ;;
    --key-stdin) key_stdin=1; shift ;;
    --control-token-stdin) control_token_stdin=1; shift ;;
    --version|--latest-version) [[ $# -ge 2 && -n "$2" ]] || usage 2; version=$2; explicit_version=0; if [[ $1 == --version ]]; then explicit_version=1; fi; shift 2 ;;
    --package) [[ $# -ge 2 && -n "$2" ]] || usage 2; package_dir=$2; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    -h|--help) usage 0 ;;
    *) printf '未知参数：%s\n' "$1" >&2; usage 2 ;;
  esac
done

[[ -z "$version" || "$version" =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail '--version 须形如 v0.209.0'
[[ -z "$version" || -z "$package_dir" ]] || fail '--version 与 --package 只能二选一'
((!key_stdin || !control_token_stdin)) || fail '--key-stdin 与 --control-token-stdin 只能用一个'
if ((has_reth_group)) && [[ "$opt_reth_group" != '-' && ! "$opt_reth_group" =~ ^[a-zA-Z0-9._-]{1,64}$ ]]; then
  fail '--reth-group 组名格式无效'
fi

[[ "$(uname -s)" == Linux ]] || fail '只支持 Linux。'
if [[ "$TEST_MODE" != 1 ]]; then
  [[ $EUID -eq 0 ]] || fail '需要 root 运行：sudo bash install-mev-worker.sh'
  for cmd in systemctl useradd getent; do command -v "$cmd" >/dev/null || fail "缺少命令 $cmd"; done
fi
for cmd in curl tar gzip sha256sum awk flock stat find sort cut cmp; do command -v "$cmd" >/dev/null || fail "缺少命令 $cmd"; done

APP_DIR=${APP_DIR%/}; [[ -n "$APP_DIR" ]] || APP_DIR='/'
CONF_DIR=${CONF_DIR%/}; [[ -n "$CONF_DIR" ]] || CONF_DIR='/'
DATA_DIR=${DATA_DIR%/}; [[ -n "$DATA_DIR" ]] || DATA_DIR='/'
UNIT_DIR=$(dirname -- "$UNIT_FILE")

for worker_dir in "$APP_DIR" "$CONF_DIR" "$DATA_DIR" "$UNIT_DIR"; do
  [[ "$worker_dir" =~ ^/[[:alnum:]_./+-]+$ && "$worker_dir" != / && "$worker_dir" != *//* && "$worker_dir/" != */./* && "$worker_dir/" != */../* ]] ||
    fail "MEV Worker 目录须为规范绝对路径且不能为根目录或含特殊字符：$worker_dir"
  [[ ! -L "$worker_dir" ]] || fail "MEV Worker 目录不得为符号链接：$worker_dir"
done
[[ "$UNIT_FILE" =~ ^/[[:alnum:]_./+-]+$ && "$UNIT_FILE" != *//* && "$UNIT_FILE/" != */./* && "$UNIT_FILE/" != */../* ]] ||
  fail "systemd 单元路径须为规范绝对路径且不含特殊字符：$UNIT_FILE"
[[ ! -L "$UNIT_FILE" ]] || fail "systemd 单元路径不得为符号链接：$UNIT_FILE"

app_real=$(realpath -m -- "$APP_DIR")
conf_real=$(realpath -m -- "$CONF_DIR")
data_real=$(realpath -m -- "$DATA_DIR")
for pair in "$app_real:$conf_real" "$app_real:$data_real" "$conf_real:$data_real"; do
  left=${pair%%:*}
  right=${pair#*:}
  if [[ "$left" == "$right" || "$left" == "$right/"* || "$right" == "$left/"* ]]; then
    fail "MEV Worker 程序/配置/数据目录不得重叠（$left 与 $right）"
  fi
done

trusted_ancestors "$APP_DIR"
trusted_ancestors "$CONF_DIR"
trusted_ancestors "$(dirname -- "$DATA_DIR")"
trusted_ancestors "$UNIT_DIR"

if ((uninstall)); then
  if [[ -d "$APP_DIR" ]]; then
    [[ ! -L "$APP_DIR/.install.lock" ]] || fail "锁文件不能是符号链接：$APP_DIR/.install.lock"
    exec 9>"$APP_DIR/.install.lock"
    flock -n 9 || fail '另一个 MEV Worker 安装正在运行，无法卸载。'
  fi
  if [[ "$TEST_MODE" != 1 ]]; then
    steady systemctl disable --now "$SERVICE" >/dev/null 2>&1 || true
    rm -f -- "$UNIT_FILE"
    steady systemctl daemon-reload || true
    steady systemctl reset-failed "$SERVICE" >/dev/null 2>&1 || true
  else
    rm -f -- "$UNIT_FILE"
  fi
  rm -rf -- "$APP_DIR"
  flock -u 9 2>/dev/null || true
  log "已卸载 $SERVICE 服务与程序目录 $APP_DIR。配置与账本保留在 $CONF_DIR 与 $DATA_DIR，如需彻底清除请手工删除。"
  exit 0
fi

plain_or_absent "$CONF_DIR/config.json" || fail "配置文件须为单链接普通文件：$CONF_DIR/config.json"
plain_or_absent "$CONF_DIR/secrets.json" || fail "密钥文件须为单链接普通文件：$CONF_DIR/secrets.json"
plain_or_absent "$UNIT_FILE" || fail "systemd 单元须为单链接普通文件：$UNIT_FILE"

# 提前从 stdin 或终端读取私钥与控制令牌，绝不落入命令行参数或环境变量（L211）。
in_key=''
in_token=''
if ((key_stdin)); then
  [[ -f "$0" ]] || fail '脚本本身从标准输入读入时不能用 --key-stdin：请先下载 install-mev-worker.sh 再执行'
  IFS= read -r in_key || true
  IFS= read -r in_token || true
elif ((control_token_stdin)); then
  [[ -f "$0" ]] || fail '脚本本身从标准输入读入时不能用 --control-token-stdin：请先下载 install-mev-worker.sh 再执行'
  IFS= read -r in_token || [[ -n "$in_token" ]] || fail '--control-token-stdin 没有从标准输入读到控制令牌'
  [[ -n "$in_token" ]] || fail '控制令牌不能为空'
elif [[ ! -f "$CONF_DIR/secrets.json" ]]; then
  if [[ -t 0 ]]; then
    IFS= read -rs -p 'ETH MEV 专用热钱包私钥（64 位十六进制，不回显）：' in_key; printf '\n' >&2
    IFS= read -rs -p '主平台连接用控制令牌（不回显；留空自动生成 64 位随机令牌）：' in_token; printf '\n' >&2
  else
    fail '首次安装缺少密钥文件且标准输入不是终端：请在终端执行，或使用 --key-stdin 从标准输入提供私钥'
  fi
fi

install -d -m 755 "$APP_DIR"
[[ ! -L "$APP_DIR/.install.lock" ]] || fail "锁文件不能是符号链接：$APP_DIR/.install.lock"
exec 9>"$APP_DIR/.install.lock"
flock -n 9 || fail '另一个 MEV Worker 安装正在运行。'

work_dir=$(mktemp -d "$APP_DIR/.work.XXXXXXXX")
chmod 700 "$work_dir"
backup_dir=''
previous_dir=''
was_active=0
was_enabled=not-found
activation_started=0
rollback_armed=0

# 与巡检安装器一样，单次读取两种状态。拒绝无法原样恢复的过渡态、屏蔽单元和查询错误。
read_worker_state() {
  local snapshot rc=0 load='' active='' enabled=unread key value
  snapshot=$("$worker_ctl" show --all -p LoadState -p ActiveState -p UnitFileState "$SERVICE.service") || rc=$?
  while IFS='=' read -r key value; do
    case $key in LoadState) load=$value ;; ActiveState) active=$value ;; UnitFileState) enabled=$value ;; esac
  done <<<"$snapshot"
  service_active_state=$active
  if [[ $load == not-found && $active == inactive && ( -z $enabled || $enabled == not-found ) && ! -e $UNIT_FILE && ! -L $UNIT_FILE ]]; then
    # EXIT 回滚时明确返回本次核对状态，不让安装命令的失败状态成为回读结果。
    [[ $rc == 0 || $rc == 4 ]] || return 1
    service_running=0
    service_enabled=not-found
    return 0
  fi
  [[ $rc == 0 && $load == loaded && -f $UNIT_FILE ]] || return 1
  case $active in active) service_running=1 ;; inactive|failed) service_running=0 ;; *) return 1 ;; esac
  case $enabled in enabled|enabled-runtime|disabled) service_enabled=$enabled ;; *) return 1 ;; esac
}

restore_atomic() {
  local src=$1 dst=$2 tmp
  if [[ ! -f "$src" ]]; then rm -f -- "$dst"; return $?; fi
  tmp=$(mktemp "${dst%/*}/.restore.XXXXXXXX") || return 1
  if cp --preserve=all -- "$src" "$tmp" && sync "$tmp" && mv -Tf -- "$tmp" "$dst"; then return 0; fi
  rm -f -- "$tmp" || true
  return 1
}

rollback_worker() {
  rollback_armed=0
  [[ -n "$backup_dir" && -d "$backup_dir" ]] || return 0
  local restore_failed=0
  log '正在原子回滚 MEV Worker 至切换前版本与配置...'
  if ((activation_started)); then
    # 必须趁候选单元还在时停止它，并移除本轮可能新增的持久启用链接。原持久链接保留。
    steady "$worker_ctl" stop "$SERVICE" || restore_failed=1
    if [[ $was_enabled != enabled ]]; then
      steady "$worker_ctl" disable "$SERVICE" >/dev/null || restore_failed=1
    fi
    # 首装删除单元后 show 只能看到 not-found，无法再判断是否残留悬空的启动链接。
    if [[ $was_enabled == not-found ]]; then
      if ! read_worker_state || [[ $service_active_state != inactive || $service_enabled != disabled ]]; then
        log "首次安装回滚未确认 $SERVICE 已停止且禁用，请核对服务和启动链接。"
        restore_failed=1
      fi
    fi
  fi
  restore_atomic "$backup_dir/config.json" "$CONF_DIR/config.json" || restore_failed=1
  restore_atomic "$backup_dir/secrets.json" "$CONF_DIR/secrets.json" || restore_failed=1
  restore_atomic "$backup_dir/unit.service" "$UNIT_FILE" || restore_failed=1
  if [[ -n "$previous_dir" ]]; then
    if ! (ln -sfn -- "$previous_dir" "$APP_DIR/.current.next" && mv -Tf -- "$APP_DIR/.current.next" "$APP_DIR/current"); then
      restore_failed=1
    fi
  else
    rm -f -- "$APP_DIR/current" || restore_failed=1
  fi
  if [[ -n $worker_ctl ]]; then
    steady "$worker_ctl" daemon-reload || return 1
    if ((activation_started && !restore_failed)); then
      if [[ $was_enabled == enabled-runtime ]]; then
        steady "$worker_ctl" enable --runtime "$SERVICE" >/dev/null || restore_failed=1
      fi
      if ((was_active)); then
        steady "$worker_ctl" restart "$SERVICE" || restore_failed=1
      fi
    fi
    if ((activation_started)); then
      if ! read_worker_state; then
        log "回滚重载后无法读取 $SERVICE 的服务状态。"
        restore_failed=1
      elif [[ $service_running != "$was_active" || $service_enabled != "$was_enabled" ]]; then
        log "回滚后 $SERVICE 运行状态或启用方式不符，请核对服务。"
        restore_failed=1
      fi
    fi
  fi
  return "$restore_failed"
}

cleanup_install() {
  local rc=$?
  trap '' EXIT INT TERM HUP
  local preserve_backup=0
  if ((rollback_armed)); then
    if ! rollback_worker; then
      preserve_backup=1
      printf '安装失败：MEV Worker 自动回滚未能完整恢复；切换前备份（含配置与 secrets.json）已保留在 %s，请手工核对恢复。\n' "$backup_dir" >&2 || true
    fi
  fi
  if [[ -n "$backup_dir" && "$preserve_backup" == 0 ]]; then
    rm -rf -- "$backup_dir" 2>/dev/null || true
  fi
  rm -rf -- "$work_dir" 2>/dev/null || true
  flock -u 9 2>/dev/null || true
  exit "$rc"
}
trap cleanup_install EXIT
trap 'exit 130' INT TERM HUP

fetch() {
  local proto='=https'
  if [[ "$1" =~ ^http://127\.0\.0\.1:[0-9]+/ ]]; then proto='=http'; fi
  curl --proto "$proto" --proto-redir "$proto" --tlsv1.2 --retry 2 --retry-max-time 120 \
    --connect-timeout 15 --max-time 180 -fsSL "$1" -o "$2"
}

updated=()
skipped=()

# ---- 1. 校验清单与程序包（增量跳过已解压的同版本包） ----------------------------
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
      [[ -z $version || $version == "$release_version" ]] || fail "清单版本 $release_version 与指定的 $version 不一致。"
    fi
    while IFS= read -r line || [[ -n $line ]]; do
      [[ $line =~ $row ]] || fail '发布清单的摘要格式不正确。'
      name=${BASH_REMATCH[2]}
      [[ -z ${release_hashes[$name]:-} ]] || fail "发布清单的文件名重复：$name"
      release_hashes[$name]=${BASH_REMATCH[1]}
    done
  } <"$dir/SHA256SUMS"
}

legacy_pin=0
if [[ -n "$package_dir" ]]; then
  [[ -f "$package_dir/SHA256SUMS" && -f "$package_dir/trading-platform.tar.gz" ]] || fail "$package_dir 缺少 SHA256SUMS 或 trading-platform.tar.gz"
  [[ -f "$package_dir/SHA256SUMS.sig" ]] || fail "$package_dir 缺少签名 SHA256SUMS.sig"
  cp -- "$package_dir/SHA256SUMS" "$package_dir/SHA256SUMS.sig" "$work_dir/"
  source_label="本地目录 $package_dir"
else
  if [[ -n "$version" ]]; then base="$RELEASE_BASE/download/$version"; source_label="版本 $version"
  else base="$RELEASE_BASE/latest/download"; source_label='最新正式版'; fi
  fetch "$base/SHA256SUMS" "$work_dir/SHA256SUMS" || fail '下载 SHA256SUMS 失败。'
  if ((explicit_version)) && [[ $version == v0.296.1 ]]; then legacy_pin=1
  else fetch "$base/SHA256SUMS.sig" "$work_dir/SHA256SUMS.sig" || fail '下载发布签名 SHA256SUMS.sig 失败。'; fi
fi
verify_release_manifest "$work_dir" "$legacy_pin"
# The bootstrap pins the resolved latest tag. Only an explicit --version or --package allows a downgrade.
if ((!explicit_version)) && [[ -z $package_dir && ( -e "$APP_DIR/current" || -L "$APP_DIR/current" || -e "$APP_DIR/.mev-worker-applied-sha256" ) ]]; then
  if [[ ! -f "$APP_DIR/current/VERSION" || -L "$APP_DIR/current/VERSION" ]] || ! read -r installed_tag _ <"$APP_DIR/current/VERSION"; then
    fail '无法读取已装版本，请核对部署后显式指定 --version 或 --package。'
  fi
  [[ $installed_tag =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail '已装版本格式无效。'
  printf '%s\n' "$installed_tag" "$release_version" | LC_ALL=C sort -V -C || fail "最新发布 $release_version 低于已装版本 $installed_tag，回退请显式指定 --version。"
fi
expected=${release_hashes[trading-platform.tar.gz]:-}
[[ -n "$expected" ]] || fail '校验清单里没有 trading-platform.tar.gz 的 SHA-256。'

release_dir="$APP_DIR/releases/${expected:0:16}"
if [[ -d "$release_dir" && "$(cat "$release_dir/.package-sha256" 2>/dev/null || true)" != "$expected" ]]; then
  release_dir="$APP_DIR/releases/$expected"
fi

if [[ -d "$release_dir" && "$(cat "$release_dir/.package-sha256" 2>/dev/null || true)" == "$expected" ]]; then
  skipped+=("程序包（${expected:0:12} 已存在）")
else
  tarball="$work_dir/trading-platform.tar.gz"
  if [[ -n "$package_dir" ]]; then cp -- "$package_dir/trading-platform.tar.gz" "$tarball"
  else fetch "$base/trading-platform.tar.gz" "$tarball"; fi
  (cd "$work_dir" && printf '%s  trading-platform.tar.gz\n' "$expected" | sha256sum --check --status) || fail '程序包 SHA-256 校验失败。'
  install -d -m 755 "$APP_DIR/releases"
  extract_dir="$work_dir/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$tarball" -C "$extract_dir" --no-same-owner --no-same-permissions
  [[ -f "$extract_dir/trading-platform/src/mev-worker/main.ts" ]] || fail "所选程序包（$source_label）不包含 MEV Worker，请使用 v0.209.0 及以上版本"
  printf '%s\n' "$expected" >"$extract_dir/trading-platform/.package-sha256"
  rm -rf -- "$release_dir"
  mv -- "$extract_dir/trading-platform" "$release_dir"
  updated+=("程序包（$source_label）")
fi
[[ -f "$release_dir/VERSION" ]] || fail '程序包版本缺失。'
read -r packaged_version _ <"$release_dir/VERSION" || fail '无法读取程序包版本。'
[[ "$packaged_version" == "$release_version" ]] || fail "程序包版本 $packaged_version 与清单版本 $release_version 不一致"

# ---- 2. Node.js 24.15+（优先复用本机或已缓存运行时） ----------------------------
node_supported() {
  local bin=$1 ver major minor
  [[ -x "$bin" ]] || return 1
  ver=$("$bin" -v 2>/dev/null || true)
  [[ "$ver" =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || return 1
  major=$((10#${BASH_REMATCH[1]})) minor=$((10#${BASH_REMATCH[2]}))
  (( major == 24 && minor >= 15 ))
}

NODE_BIN=''
if [[ "$TEST_MODE" == 1 && -n "${TP_NODE_BIN:-}" ]]; then NODE_BIN=$TP_NODE_BIN; fi
ensure_node() {
  if [[ -n "$NODE_BIN" ]] && node_supported "$NODE_BIN"; then skipped+=("Node.js（复用 $NODE_BIN）"); return; fi
  local arch_label candidate resolved machine archive runtime_dir checksum
  case "$(uname -m)" in x86_64) arch_label=x64 ;; aarch64|arm64) arch_label=arm64 ;; *) arch_label='' ;; esac
  for candidate in "$(command -v node 2>/dev/null || true)" \
    ${arch_label:+"$APP_DIR/runtime/node-v${NODE_VERSION}-linux-${arch_label}/bin/node"} \
    ${arch_label:+"/opt/trading-platform/runtime/node-v${NODE_VERSION}-linux-${arch_label}/bin/node"}; do
    [[ -n "$candidate" ]] || continue
    resolved=$(readlink -f -- "$candidate" 2>/dev/null || true)
    if [[ -n "$resolved" && "$resolved" != /root/* && "$resolved" != /home/* ]] && node_supported "$resolved"; then
      NODE_BIN=$resolved
      skipped+=("Node.js（$("$NODE_BIN" -v)）")
      return
    fi
  done
  case "$(uname -m)" in x86_64) machine=x64 ;; aarch64|arm64) machine=arm64 ;; *) fail '自动安装 Node.js 仅支持 x64 与 arm64。' ;; esac
  archive="node-v${NODE_VERSION}-linux-${machine}.tar.xz"
  runtime_dir="$APP_DIR/runtime/node-v${NODE_VERSION}-linux-${machine}"
  command -v xz >/dev/null || fail '缺少命令 xz（解压 Node.js 需要）'
  case "$archive" in
    node-v24.15.0-linux-x64.tar.xz) checksum=472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6 ;;
    node-v24.15.0-linux-arm64.tar.xz) checksum=f3d5a797b5d210ce8e2cb265544c8e482eaedcb8aa409a8b46da7e8595d0dda0 ;;
    *) fail '缺少此版本 Node.js 包的固定校验值' ;;
  esac
  log "下载 Node.js $NODE_VERSION 并校验官方 SHA-256..."
  fetch "https://nodejs.org/dist/v${NODE_VERSION}/${archive}" "$work_dir/$archive"
  (cd "$work_dir" && printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --status) || fail 'Node.js 包 SHA-256 不一致。'
  install -d -m 755 "$APP_DIR/runtime"
  rm -rf -- "$runtime_dir"
  tar -xJf "$work_dir/$archive" -C "$APP_DIR/runtime" --no-same-owner --no-same-permissions
  NODE_BIN="$runtime_dir/bin/node"
  node_supported "$NODE_BIN" || fail 'Node.js 版本不满足 24.15+。'
  updated+=("Node.js $NODE_VERSION")
}
ensure_node

# ---- 3. 专用系统账户与目录 -----------------------------------------------------
if [[ "$TEST_MODE" != 1 ]]; then
  if ! getent passwd "$SERVICE_USER" >/dev/null; then
    useradd --system --user-group --no-create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$SERVICE_USER"
    updated+=("系统账号 $SERVICE_USER")
  fi
  install -d -m 750 -o root -g "$SERVICE_USER" "$CONF_DIR"
  install -d -m 700 -o "$SERVICE_USER" -g "$SERVICE_USER" "$DATA_DIR"
else
  install -d -m 700 "$CONF_DIR" "$DATA_DIR"
fi

# ---- 4. 生成并校验候选配置与密钥（私钥与令牌仅走 stdin，不入命令行） --------------
staged_config="$work_dir/config.json"
staged_secrets="$work_dir/secrets.json"
staged_meta="$work_dir/meta.txt"
install -m 600 /dev/null "$staged_secrets"
install -m 600 /dev/null "$staged_meta"

printf '%s\n%s\n' "$in_key" "$in_token" | "$NODE_BIN" -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const [
  existingCfgPath, existingSecPath, outCfgPath, outSecPath, outMetaPath,
  dataDir, listen, workerId, owner, executor, rpcUrl, sendRpcUrl, wsUrl, ipcPath, pollMs,
] = process.argv.slice(1);
const lines = fs.readFileSync(0, "utf8").replace(/\r?\n$/, "").split(/\r?\n/);
const rawKey = (lines[0] ?? "").trim();
const rawToken = (lines[1] ?? "").trim();
const readJson = p => fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
const cfg = readJson(existingCfgPath);
const sec = readJson(existingSecPath);
cfg.dataDir = cfg.dataDir || dataDir;
if (listen) cfg.listen = listen;
else if (!cfg.listen) cfg.listen = "127.0.0.1:4735";
const applyOpt = (key, val) => { if (val === "-") delete cfg[key]; else if (val) cfg[key] = val; };
applyOpt("workerId", workerId);
if (owner) cfg.owner = owner;
applyOpt("executor", executor);
applyOpt("rpcUrl", rpcUrl);
applyOpt("sendRpcUrl", sendRpcUrl);
applyOpt("wsUrl", wsUrl);
applyOpt("ipcPath", ipcPath);
if (pollMs) cfg.pollMs = Number(pollMs);
let generatedToken = "";
const normKey = rawKey ? (/^0x/i.test(rawKey) ? "0x" + rawKey.slice(2) : "0x" + rawKey) : sec.privateKey;
let nextToken = rawToken || sec.controlToken;
if (!nextToken) {
  nextToken = crypto.randomBytes(32).toString("hex");
  generatedToken = nextToken;
}
if (!normKey) {
  process.stderr.write("缺少专用热钱包私钥（首次安装请提供热钱包私钥）\n");
  process.exit(1);
}
fs.writeFileSync(outCfgPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o640 });
fs.writeFileSync(outSecPath, JSON.stringify({ controlToken: nextToken, privateKey: normKey }, null, 2) + "\n", { mode: 0o600 });
fs.writeFileSync(outMetaPath, [String(cfg.listen), String(cfg.workerId || ""), generatedToken].join("\n") + "\n", { mode: 0o600 });
' "$CONF_DIR/config.json" "$CONF_DIR/secrets.json" \
  "$staged_config" "$staged_secrets" "$staged_meta" \
  "$DATA_DIR" "$opt_listen" "$opt_worker_id" "$opt_owner" "$opt_executor" \
  "$opt_rpc_url" "$opt_send_rpc_url" "$opt_ws_url" "$opt_ipc_path" "$opt_poll_ms" 9>&-
in_key=''
in_token=''

# 使用目标版本的 --check-config 校验候选配置与密钥，失败则不触碰现网文件与服务。
check_summary=$("$NODE_BIN" "$release_dir/src/mev-worker/main.ts" --config "$staged_config" --secrets "$staged_secrets" --check-config 9>&-) || fail '候选配置校验失败，已保留原配置与服务'

# ---- 5. 渲染 systemd 单元（预检 --reth-group 存在性） --------------------------
effective_reth_group=''
if ((has_reth_group)); then
  if [[ "$opt_reth_group" != '-' ]]; then effective_reth_group=$opt_reth_group; fi
elif [[ -f "$UNIT_FILE" ]]; then
  effective_reth_group=$(sed -n 's/^SupplementaryGroups=//p' "$UNIT_FILE" | head -n 1 || true)
fi

if [[ -n "$effective_reth_group" && "$TEST_MODE" != 1 ]]; then
  getent group "$effective_reth_group" >/dev/null || fail "系统组不存在：$effective_reth_group（请先确认 Reth/Geth 所属组名）"
fi

supp_line=''
if [[ -n "$effective_reth_group" ]]; then
  supp_line="SupplementaryGroups=$effective_reth_group"$'\n'
fi

staged_unit="$work_dir/$SERVICE.service"
"$NODE_BIN" - "$release_dir/deploy/trading-platform-mev-worker.service" "$staged_unit" \
  "$NODE_BIN" "$APP_DIR" "$CONF_DIR" "$DATA_DIR" "$supp_line" 9>&- <<'JS'
const fs = require('node:fs');
const [src, dst, nodeBin, appDir, confDir, dataDir, supp] = process.argv.slice(2);
const text = fs.readFileSync(src, 'utf8')
  .replaceAll('@NODE@', nodeBin)
  .replaceAll('@APP_DIR@', appDir)
  .replaceAll('@CONF_DIR@', confDir)
  .replaceAll('@DATA_DIR@', dataDir)
  .replaceAll('@SUPPLEMENTARY_GROUPS@', supp);
fs.writeFileSync(dst, text, { mode: 0o644 });
JS

# ---- 6. 增量指纹比对：按 .mev-worker-sha256 隔离无关主平台发布，并核验现网文件与权限 ---
worker_code_sha=$(cat "$release_dir/.mev-worker-sha256" 2>/dev/null || cat "$release_dir/.package-sha256")
node_identity="$NODE_BIN $("$NODE_BIN" -v)"
desired_applied=$( {
  printf '%s\n%s\n' "$node_identity" "$worker_code_sha"
  sha256sum <"$staged_config"
  sha256sum <"$staged_secrets"
  sha256sum <"$staged_unit"
} | sha256sum | awk '{ print $1 }' )

prev_applied=$(cat "$APP_DIR/.mev-worker-applied-sha256" 2>/dev/null || true)
current_target=$(readlink -f -- "$APP_DIR/current" 2>/dev/null || true)
current_worker_sha=$(cat "$APP_DIR/current/.mev-worker-sha256" 2>/dev/null || true)
release_real=$(readlink -f -- "$release_dir")
service_running=1
if [[ -n $worker_ctl ]]; then
  read_worker_state || fail '无法确认 MEV Worker 原有运行状态与启用方式，已停止切换'
  was_active=$service_running
  was_enabled=$service_enabled
fi

if [[ "$desired_applied" == "$prev_applied" && -n "$current_target" && -d "$current_target" && "$current_worker_sha" == "$worker_code_sha" &&
      "$service_running" == 1 && -f "$CONF_DIR/config.json" && -f "$CONF_DIR/secrets.json" && -f "$UNIT_FILE" ]] &&
   cmp -s -- "$staged_config" "$CONF_DIR/config.json" &&
   cmp -s -- "$staged_secrets" "$CONF_DIR/secrets.json" &&
   cmp -s -- "$staged_unit" "$UNIT_FILE" &&
   [[ "$(stat -c %a -- "$CONF_DIR/secrets.json")" == 600 ]]; then
  log "无变化：MEV Worker 组件摘要、Node.js、现网配置/密钥/单元与权限均未变化，服务运行正常，跳过重启。"
  log "$check_summary"
  exit 0
fi

# ---- 7. 备份原件、开启回滚守卫、原子替换、重启与健康检查 -------------------------
backup_dir=$(mktemp -d "$APP_DIR/.backup.XXXXXXXX")
chmod 700 "$backup_dir"
if [[ -L "$APP_DIR/current" ]]; then previous_dir=$(readlink "$APP_DIR/current"); fi
[[ ! -f "$CONF_DIR/config.json" ]] || cp --preserve=all -- "$CONF_DIR/config.json" "$backup_dir/config.json"
[[ ! -f "$CONF_DIR/secrets.json" ]] || cp --preserve=all -- "$CONF_DIR/secrets.json" "$backup_dir/secrets.json"
[[ ! -f "$UNIT_FILE" ]] || cp --preserve=all -- "$UNIT_FILE" "$backup_dir/unit.service"

rollback_armed=1

if [[ "$TEST_MODE" != 1 ]]; then
  install -m 640 -o root -g "$SERVICE_USER" "$staged_config" "$CONF_DIR/.config.next" && mv -Tf -- "$CONF_DIR/.config.next" "$CONF_DIR/config.json"
  install -m 600 -o root -g root "$staged_secrets" "$CONF_DIR/.secrets.next" && mv -Tf -- "$CONF_DIR/.secrets.next" "$CONF_DIR/secrets.json"
else
  install -m 600 "$staged_config" "$CONF_DIR/.config.next" && mv -Tf -- "$CONF_DIR/.config.next" "$CONF_DIR/config.json"
  install -m 600 "$staged_secrets" "$CONF_DIR/.secrets.next" && mv -Tf -- "$CONF_DIR/.secrets.next" "$CONF_DIR/secrets.json"
fi
install -d -m 755 "$UNIT_DIR"
install -m 644 "$staged_unit" "$UNIT_FILE.next" && mv -Tf -- "$UNIT_FILE.next" "$UNIT_FILE"
ln -sfn -- "$release_dir" "$APP_DIR/.current.next" && mv -Tf -- "$APP_DIR/.current.next" "$APP_DIR/current"
updated+=("配置与 systemd 单元")

{
  IFS= read -r CFG_LISTEN || true
  IFS= read -r CFG_WORKER_ID || true
  IFS= read -r GENERATED_TOKEN || true
} <"$staged_meta"

if [[ -n $worker_ctl ]]; then
  steady "$worker_ctl" daemon-reload || fail 'systemctl daemon-reload 失败，开始自动回滚'
  activation_started=1
  steady "$worker_ctl" enable "$SERVICE" >/dev/null || fail "systemctl enable $SERVICE 失败，开始自动回滚"
  steady "$worker_ctl" restart "$SERVICE" || fail "systemctl restart $SERVICE 失败，开始自动回滚"
  probe_host=${CFG_LISTEN%:*}
  probe_port=${CFG_LISTEN##*:}
  probe_host=${probe_host#[}
  probe_host=${probe_host%]}
  if [[ "$probe_host" == '0.0.0.0' || "$probe_host" == '' ]]; then probe_host='127.0.0.1'; fi
  if [[ "$probe_host" == '::' ]]; then probe_host='[::1]'; elif [[ "$probe_host" == *:* ]]; then probe_host="[$probe_host]"; fi
  healthy=0
  for ((i = 0; i < HEALTH_WAIT_S * 2; i++)); do
    if "$worker_ctl" is-active --quiet "$SERVICE" && curl --noproxy '*' -fsS --max-time 2 "http://${probe_host}:${probe_port}/healthz" >/dev/null 2>&1; then
      healthy=1; break
    fi
    sleep 0.5
  done
  if ((!healthy)); then
    fail "$SERVICE 启动后 ${HEALTH_WAIT_S}s 内未通过 /healthz 健康检查，开始自动回滚。请查看：journalctl -u $SERVICE -n 50 --no-pager"
  fi
  updated+=("重启并验证 $SERVICE")
fi

[[ ! -L "$APP_DIR/.mev-worker-applied-sha256" ]] || fail "状态文件不能是符号链接：$APP_DIR/.mev-worker-applied-sha256"
applied_tmp=$(mktemp "$APP_DIR/.mev-worker-applied-sha256.XXXXXXXX")
chmod 644 "$applied_tmp"
printf '%s\n' "$desired_applied" >"$applied_tmp"
sync "$applied_tmp"
mv -Tf -- "$applied_tmp" "$APP_DIR/.mev-worker-applied-sha256"
rollback_armed=0

# 清理旧版本目录（使用 find 避免 SC2012，保留最新 KEEP_RELEASES 个及当前运行目录）
active_real=$(readlink -f -- "$APP_DIR/current" 2>/dev/null || true)
if [[ -d "$APP_DIR/releases" ]]; then
  kept=0
  while IFS= read -r dir; do
    [[ -n "$dir" && -d "$dir" ]] || continue
    real=$(readlink -f -- "$dir")
    if [[ "$real" == "$release_real" || "$real" == "$active_real" ]]; then continue; fi
    kept=$((kept + 1))
    if ((kept >= KEEP_RELEASES)); then rm -rf -- "$dir"; fi
  done < <(find "$APP_DIR/releases" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' 2>/dev/null | sort -rn | cut -d' ' -f2-)
fi

log "$check_summary"
if ((${#updated[@]})); then log "已更新：$(join "${updated[@]}")"; fi
if ((${#skipped[@]})); then log "已跳过：$(join "${skipped[@]}")"; fi
if [[ -n "${GENERATED_TOKEN:-}" ]]; then
  log "首次安装已自动生成控制令牌（仅显示一次，请妥善保存用于主平台对接）："
  printf '%s\n' "$GENERATED_TOKEN"
fi
id_arg=''
if [[ -n "${CFG_WORKER_ID:-}" ]]; then id_arg=" --mev-worker-id $CFG_WORKER_ID"; fi
log "主平台对接命令（将令牌通过标准输入传入，主平台零私钥）："
log "  sudo bash install.sh --set-mev-remote --mev-worker-url http://${CFG_LISTEN}${id_arg} --mev-token-stdin < /path/to/mev-control-token"
