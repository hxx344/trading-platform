#!/usr/bin/env bash
# 统一交易平台：灾备校验、隔离恢复演练与受控生产恢复（R3，docs/backup.md）。
#
# 模式（三选一，另提供 --guide）：
#   --dry-run <归档.tar.gz>
#       只读演练校验：核验外层 .sha256、安全检查归档成员（拒绝符号链接/硬链接/路径穿越）、
#       核验内层 SHA256SUMS 与 manifest.json 一致性、拒绝 L207 可吊销会话文件、对每个 SQLite
#       库执行 PRAGMA integrity_check 并核对表数，打印正式恢复指引，绝不触碰生产目录。
#   --drill <隔离目录> <归档.tar.gz>
#       一键隔离恢复演练：完成上述全部校验后，将文件恢复到独立的隔离目录（强制 0700/0600，
#       拒绝与任何生产目录重叠），在恢复后的目录上再次逐库运行 PRAGMA integrity_check 并写出
#       drill-report.json，绝不触碰生产目录与运行中服务。
#   --apply <归档.tar.gz> --confirm-restore [--stop-services] [--pre-restore-dir <目录>]
#       受控生产恢复：先完成全部归档与 SQLite 完整性核验，再确认平台所有服务已停止（或显式加
#       --stop-services 停止并核实 MainPID=0），将当前生产现场备份至 pre-restore-<时间戳>（0700），
#       原子替换文件、清理旧 -wal/-shm/-journal 与可吊销会话文件（L207）、还原严格属主与权限，
#       并降权复验每个恢复后的 SQLite 库。
#   --guide
#       打印正式生产恢复检查清单与命令指引。
#
# 可选目录覆盖参数：
#   --archive <归档.tar.gz>     显式指定归档路径（也可直接作位置参数传入）
#   --sha256-file <文件>        显式指定外层校验文件（默认 <归档>.sha256）
#   --conf-dir <目录>           主配置目录（默认 /etc/trading-platform）
#   --dex-conf-dir <目录>       DEX 账户目录（默认 /etc/trading-platform-dex）
#   --data-dir <目录>           主数据目录（默认 /var/lib/trading-platform）
#   --dex-state-dir <目录>      DEX 状态目录（默认 /var/lib/trading-platform-dex）
#   --market-state-dir <目录>   行情状态目录（默认 /var/lib/trading-platform-market）
#   --app-dir <目录>            程序目录（默认 /opt/trading-platform）
#   --test-mode                 测试模式（不要求 root、不执行 chown/systemctl）
#   -h, --help                  显示本帮助
set -euo pipefail
umask 077

SERVICE=trading-platform
SERVICE_USER=${TP_SERVICE_USER:-trading-platform}
DEX_USER=${TP_DEX_USER:-trading-platform-dex}
DEX_IPC_GROUP=${TP_DEX_IPC_GROUP:-trading-platform-dex-ipc}
MARKET_USER=${TP_MARKET_USER:-trading-platform-market}
MARKET_IPC_GROUP=${TP_MARKET_IPC_GROUP:-trading-platform-market-ipc}
APP_DIR=${TP_APP_DIR:-/opt/trading-platform}
CONF_DIR=${TP_CONF_DIR:-/etc/trading-platform}
DEX_CONF_DIR=${TP_DEX_CONF_DIR:-/etc/trading-platform-dex}
DATA_DIR=${TP_DATA_DIR:-/var/lib/trading-platform}
DEX_STATE=${TP_DEX_STATE:-/var/lib/trading-platform-dex}
MARKET_STATE=${TP_MARKET_STATE:-/var/lib/trading-platform-market}
IMPORT_DIR=${TP_IMPORT_DIR:-/var/lib/trading-platform-import}
UPDATE_DIR=${TP_UPDATE_DIR:-/var/lib/trading-platform-update}
BACKUP_DIR=${TP_BACKUP_DIR:-}
BACKUP_STATUS_DIR=${TP_BACKUP_STATUS_DIR:-}
BACKUP_STATUS_FILE=${TP_BACKUP_STATUS_FILE:-}
TEST_MODE=${TP_TEST_MODE:-0}

MODE=''
ARCHIVE=''
SHA_FILE=''
DRILL_DIR=''
PRE_RESTORE_DIR=''
CONFIRM_RESTORE=0
STOP_SERVICES=0
INSTALL_LOCK_HELD=0
BACKUP_LOCK_HELD=0
DRILL_STATUS_ARMED=0
DRILL_STATUS_RECORDED=0
DRILL_FAIL_REASON='drill_failed'
DRILL_BACKUP_ID=''
DRILL_VERSION=''

log() { printf '[tp-restore] %s\n' "$*" 2>/dev/null || true; }
drill_status_path_safe() {
  local target_file=$1 target_dir dir_real app_real protected protected_real
  [[ "$target_file" == /* && "$target_file" != / && "$target_file" != *//* && "$target_file/" != */./* && "$target_file/" != */../* ]] || return 1
  target_dir=$(dirname -- "$target_file")
  [[ "$target_dir" == /* && "$target_dir" != / && ! -L "$target_dir" ]] || return 1
  dir_real=$(realpath -m -- "$target_dir") || return 1
  app_real=$(realpath -m -- "$APP_DIR") || return 1
  [[ "$dir_real" != / && "$dir_real" != "$app_real" ]] || return 1
  for protected in "$DATA_DIR" "$DEX_STATE" "$MARKET_STATE" "$IMPORT_DIR" "$UPDATE_DIR" "$CONF_DIR" "$DEX_CONF_DIR" "${TP_BACKUP_DIR:-/var/backups/trading-platform}" "${TP_BACKUP_CONF_DIR:-/etc/trading-platform-backup}" ${DRILL_DIR:+"$DRILL_DIR"} /etc/systemd/system; do
    [[ -n "$protected" && "$protected" == /* ]] || continue
    protected_real=$(realpath -m -- "$protected") || return 1
    if [[ "$dir_real" == "$protected_real" || "$dir_real" == "$protected_real/"* || "$protected_real" == "$dir_real/"* ]]; then
      return 1
    fi
  done
  return 0
}
record_drill_status() {
  local ok_raw=$1 exit_code=$2 reason_code=$3 bid=$4 ver=$5 sqlite_cnt=${6:-}
  [[ "$MODE" == dry-run || "$MODE" == drill ]] || return 0
  [[ -n "${PYTHON_BIN:-}" && -n "${BACKUP_STATUS_FILE:-}" ]] || return 0
  if ! drill_status_path_safe "$BACKUP_STATUS_FILE"; then
    printf '[tp-restore] 警告：脱敏状态路径未通过安全边界校验，已跳过写入（不影响演练结果与退出码）\n' >&2 || true
    return 0
  fi
  local extra="{\"mode\":\"$MODE\""
  if [[ "$sqlite_cnt" =~ ^[0-9]+$ ]]; then
    extra+=",\"sqliteCount\":$sqlite_cnt"
  fi
  extra+='}'
  if ! (cd / && env -i PATH="$CLEAN_PATH" "$PYTHON_BIN" -I -B - "$BACKUP_STATUS_FILE" "$ok_raw" "$exit_code" "$ver" "$bid" "$reason_code" "$TEST_MODE" "$extra" <<'TP_RESTORE_STATUS_PY'
import datetime
import json
import os
import re
import secrets
import stat
import sys
import time

try:
    import fcntl
except ImportError:
    fcntl = None

BACKUP_ID_RE = re.compile(r"^tp-backup-[0-9]{8}T[0-9]{6}Z$")
VERSION_RE = re.compile(r"^[A-Za-z0-9._-]{1,32}$")
ISO_UTC_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$")
SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
MAX_STATUS_BYTES = 16 * 1024
ALLOWED_LOCAL_REASONS = frozenset({
    "config_invalid", "scan_failed", "snapshot_failed", "empty_backup",
    "pack_failed", "publish_failed", "rotate_failed", "stamp_taken", "local_backup_failed",
})
ALLOWED_REMOTE_REASONS = frozenset({
    "remote_disabled", "remote_config_invalid", "remote_tool_missing", "remote_sync_failed",
})
ALLOWED_DRILL_REASONS = frozenset({
    "verify_failed", "drill_target_invalid", "drill_materialize_failed", "drill_failed",
})


def is_posix():
    return os.name == "posix"


def is_link(st):
    return stat.S_ISLNK(st.st_mode) or getattr(st, "st_reparse_tag", 0) != 0


def clean_iso(val):
    return val if isinstance(val, str) and ISO_UTC_RE.match(val) else None


def clean_backup_id(val):
    return val if isinstance(val, str) and BACKUP_ID_RE.match(val) else None


def clean_version(val):
    if not isinstance(val, str):
        return None
    parts = val.strip().split()
    if not parts:
        return None
    tok = parts[0]
    return tok if VERSION_RE.match(tok) else "unknown"


def clean_nonneg_int(val):
    return val if isinstance(val, int) and not isinstance(val, bool) and 0 <= val <= 100000 else None


def clean_exit_code(val):
    if val is None or val == "":
        return None
    try:
        n = int(val)
    except (TypeError, ValueError):
        return None
    return n if 0 <= n <= 255 else None


def open_status_dir(status_dir, test_mode):
    if not os.path.isabs(status_dir):
        raise RuntimeError("状态目录须为绝对路径")
    if not os.path.exists(status_dir) and not os.path.islink(status_dir):
        parent = os.path.dirname(status_dir)
        st_parent = os.lstat(parent)
        if is_link(st_parent) or not stat.S_ISDIR(st_parent.st_mode):
            raise RuntimeError("状态父目录无效")
        if is_posix() and test_mode != "1":
            if st_parent.st_uid != 0 or (stat.S_IMODE(st_parent.st_mode) & 0o022) != 0:
                raise RuntimeError("状态父目录须由 root 所有且组和其他人不可写")
        os.mkdir(status_dir, 0o755)
        if is_posix():
            os.chmod(status_dir, 0o755)

    st_before = os.lstat(status_dir)
    if is_link(st_before) or not stat.S_ISDIR(st_before.st_mode):
        raise RuntimeError("状态目录不能是符号链接且须为普通目录")
    if is_posix():
        expected_uid = os.geteuid()
        if st_before.st_uid != expected_uid or (stat.S_IMODE(st_before.st_mode) & 0o022) != 0:
            raise RuntimeError("状态目录属主或权限不安全")
        flags = os.O_RDONLY
        if hasattr(os, "O_DIRECTORY"):
            flags |= os.O_DIRECTORY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        dir_fd = os.open(status_dir, flags)
        try:
            st_after = os.fstat(dir_fd)
            if (
                not stat.S_ISDIR(st_after.st_mode)
                or st_after.st_dev != st_before.st_dev
                or st_after.st_ino != st_before.st_ino
                or st_after.st_uid != expected_uid
                or (stat.S_IMODE(st_after.st_mode) & 0o022) != 0
            ):
                raise RuntimeError("状态目录在打开期间发生变化")
            return dir_fd
        except Exception:
            os.close(dir_fd)
            raise
    return None


def _lstat_at(dir_path, name, dir_fd):
    return os.lstat(name, dir_fd=dir_fd) if dir_fd is not None else os.lstat(os.path.join(dir_path, name))


def _open_at(dir_path, name, flags, mode, dir_fd):
    return os.open(name, flags, mode, dir_fd=dir_fd) if dir_fd is not None else os.open(os.path.join(dir_path, name), flags, mode)


def _unlink_at(dir_path, name, dir_fd):
    if dir_fd is not None:
        os.unlink(name, dir_fd=dir_fd)
    else:
        os.unlink(os.path.join(dir_path, name))


def _replace_at(dir_path, src_name, dst_name, dir_fd):
    if dir_fd is not None:
        os.replace(src_name, dst_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    else:
        os.replace(os.path.join(dir_path, src_name), os.path.join(dir_path, dst_name))


def acquire_status_lock(status_dir, dir_fd):
    if not is_posix() or fcntl is None:
        return None
    flags = os.O_RDWR | os.O_CREAT
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = _open_at(status_dir, ".status.lock", flags, 0o600, dir_fd)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_uid != os.geteuid():
            raise RuntimeError("状态锁文件异常")
        os.fchmod(fd, 0o600)
        deadline = time.monotonic() + 2.0
        while True:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return fd
            except BlockingIOError:
                if time.monotonic() >= deadline:
                    raise RuntimeError("获取状态锁超时")
                time.sleep(0.05)
    except Exception:
        os.close(fd)
        raise


def read_existing_status(status_dir, name, dir_fd):
    try:
        st_before = _lstat_at(status_dir, name, dir_fd)
    except FileNotFoundError:
        return {}
    if is_link(st_before) or not stat.S_ISREG(st_before.st_mode):
        raise RuntimeError("已有状态文件为符号链接或非普通文件")
    if is_posix() and (st_before.st_nlink != 1 or st_before.st_uid != os.geteuid()):
        raise RuntimeError("已有状态文件属主或链接数异常")
    flags = os.O_RDONLY
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_NONBLOCK"):
        flags |= os.O_NONBLOCK
    fd = _open_at(status_dir, name, flags, 0, dir_fd)
    try:
        st_after = os.fstat(fd)
        if not stat.S_ISREG(st_after.st_mode) or st_after.st_size > MAX_STATUS_BYTES:
            raise RuntimeError("已有状态文件异常或超限")
        if is_posix() and (
            st_after.st_dev != st_before.st_dev
            or st_after.st_ino != st_before.st_ino
            or st_after.st_nlink != 1
            or st_after.st_uid != os.geteuid()
        ):
            raise RuntimeError("已有状态文件在读取期间发生变化")
        raw = os.read(fd, MAX_STATUS_BYTES + 1)
    finally:
        os.close(fd)
    if len(raw) > MAX_STATUS_BYTES or b"\x00" in raw:
        return {}
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except Exception:
        return {}
    return parsed if isinstance(parsed, dict) and parsed.get("schemaVersion") == 1 else {}


def sanitize_section(name, sec):
    if not isinstance(sec, dict):
        return None
    if name == "local":
        ok = sec.get("ok")
        if not isinstance(ok, bool):
            return None
        reason = sec.get("reason")
        return {
            "lastAttemptAt": clean_iso(sec.get("lastAttemptAt")),
            "lastSuccessAt": clean_iso(sec.get("lastSuccessAt")),
            "firstSuccessAt": clean_iso(sec.get("firstSuccessAt")) or clean_iso(sec.get("lastSuccessAt")),
            "ok": ok,
            "exitCode": clean_exit_code(sec.get("exitCode")),
            "version": clean_version(sec.get("version")),
            "backupId": clean_backup_id(sec.get("backupId")),
            "lastSuccessBackupId": clean_backup_id(sec.get("lastSuccessBackupId")),
            "entryCount": clean_nonneg_int(sec.get("entryCount")),
            "reason": None if ok else (reason if isinstance(reason, str) and reason in ALLOWED_LOCAL_REASONS else "local_backup_failed"),
        }
    if name == "remote":
        enabled = sec.get("enabled")
        mode = sec.get("mode")
        if not isinstance(enabled, bool) or mode not in ("off", "rclone", "rsync"):
            return None
        ok = sec.get("ok") if isinstance(sec.get("ok"), bool) else None
        reason = sec.get("reason")
        return {
            "enabled": enabled,
            "mode": mode,
            "lastAttemptAt": clean_iso(sec.get("lastAttemptAt")),
            "lastSuccessAt": clean_iso(sec.get("lastSuccessAt")),
            "ok": ok if enabled else None,
            "exitCode": clean_exit_code(sec.get("exitCode")) if enabled else None,
            "version": clean_version(sec.get("version")),
            "backupId": clean_backup_id(sec.get("backupId")),
            "lastSuccessBackupId": clean_backup_id(sec.get("lastSuccessBackupId")),
            "reason": None if (not enabled or ok is True) else (reason if ok is False and isinstance(reason, str) and reason in ALLOWED_REMOTE_REASONS else ("remote_sync_failed" if ok is False else None)),
        }
    if name == "drill":
        ok = sec.get("ok")
        mode = sec.get("mode")
        if not isinstance(ok, bool) or mode not in ("dry-run", "drill"):
            return None
        reason = sec.get("reason")
        return {
            "mode": mode,
            "lastAttemptAt": clean_iso(sec.get("lastAttemptAt")),
            "lastSuccessAt": clean_iso(sec.get("lastSuccessAt")),
            "ok": ok,
            "exitCode": clean_exit_code(sec.get("exitCode")),
            "version": clean_version(sec.get("version")),
            "backupId": clean_backup_id(sec.get("backupId")),
            "lastSuccessBackupId": clean_backup_id(sec.get("lastSuccessBackupId")),
            "sqliteCount": clean_nonneg_int(sec.get("sqliteCount")),
            "reason": None if ok else (reason if isinstance(reason, str) and reason in ALLOWED_DRILL_REASONS else "drill_failed"),
        }
    return None


def main():
    status_file, ok_raw, exit_code_raw, ver_raw, bid_raw, reason_raw, test_mode, extra_raw = sys.argv[1:9]
    status_dir = os.path.dirname(status_file)
    status_name = os.path.basename(status_file)
    if not SAFE_NAME_RE.match(status_name):
        raise RuntimeError("状态文件名无效")
    extra = json.loads(extra_raw) if extra_raw else {}
    if not isinstance(extra, dict):
        extra = {}

    now_iso = clean_iso(extra.get("nowIso")) or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    ok = ok_raw == "1"
    exit_code = clean_exit_code(exit_code_raw)
    version = clean_version(ver_raw)
    backup_id = clean_backup_id(bid_raw)
    mode = extra.get("mode") if extra.get("mode") in ("dry-run", "drill") else "dry-run"
    reason = None if ok else (reason_raw if reason_raw in ALLOWED_DRILL_REASONS else "drill_failed")

    dir_fd = open_status_dir(status_dir, test_mode)
    lock_fd = None
    tmp_name = f".status.{secrets.token_hex(6)}.tmp"
    created_tmp = False
    try:
        lock_fd = acquire_status_lock(status_dir, dir_fd)
        raw_existing = read_existing_status(status_dir, status_name, dir_fd)
        state = {
            "schemaVersion": 1,
            "updatedAt": now_iso,
            "local": sanitize_section("local", raw_existing.get("local")),
            "remote": sanitize_section("remote", raw_existing.get("remote")),
            "drill": sanitize_section("drill", raw_existing.get("drill")),
        }
        prev = state["drill"] or {}
        prev_success_at = clean_iso(prev.get("lastSuccessAt"))
        prev_success_bid = clean_backup_id(prev.get("lastSuccessBackupId"))
        if ok:
            state["drill"] = {
                "mode": mode,
                "lastAttemptAt": now_iso,
                "lastSuccessAt": now_iso,
                "ok": True,
                "exitCode": 0,
                "version": version,
                "backupId": backup_id,
                "lastSuccessBackupId": backup_id or prev_success_bid,
                "sqliteCount": clean_nonneg_int(extra.get("sqliteCount")),
                "reason": None,
            }
        else:
            state["drill"] = {
                "mode": mode,
                "lastAttemptAt": now_iso,
                "lastSuccessAt": prev_success_at,
                "ok": False,
                "exitCode": exit_code if exit_code is not None else 1,
                "version": version,
                "backupId": backup_id,
                "lastSuccessBackupId": prev_success_bid,
                "sqliteCount": None,
                "reason": reason,
            }

        payload = (json.dumps(state, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        if len(payload) > MAX_STATUS_BYTES:
            raise RuntimeError("状态文件大小超限")
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_BINARY"):
            flags |= os.O_BINARY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        fd = _open_at(status_dir, tmp_name, flags, 0o644, dir_fd)
        created_tmp = True
        try:
            if is_posix():
                os.fchmod(fd, 0o644)
            view = memoryview(payload)
            while view:
                n = os.write(fd, view)
                view = view[n:]
            os.fsync(fd)
        finally:
            os.close(fd)

        try:
            st_dst = _lstat_at(status_dir, status_name, dir_fd)
            if is_link(st_dst) or not stat.S_ISREG(st_dst.st_mode):
                raise RuntimeError("目标状态文件为符号链接或非普通文件")
        except FileNotFoundError:
            pass

        _replace_at(status_dir, tmp_name, status_name, dir_fd)
        created_tmp = False
        if dir_fd is not None:
            os.fsync(dir_fd)
    except Exception:
        if created_tmp:
            try:
                _unlink_at(status_dir, tmp_name, dir_fd)
            except OSError:
                pass
        raise
    finally:
        if lock_fd is not None:
            os.close(lock_fd)
        if dir_fd is not None:
            os.close(dir_fd)


if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        sys.stderr.write(f"[tp-restore-status] {exc}\n")
        sys.exit(1)
TP_RESTORE_STATUS_PY
  ); then
    printf '[tp-restore] 警告：更新演练脱敏状态文件失败（不影响演练结果与退出码）\n' >&2 || true
  fi
  return 0
}
fail() {
  local msg=$*
  if ((DRILL_STATUS_ARMED && !DRILL_STATUS_RECORDED)); then
    DRILL_STATUS_RECORDED=1
    record_drill_status 0 1 "${DRILL_FAIL_REASON:-drill_failed}" "$DRILL_BACKUP_ID" "$DRILL_VERSION" "" || true
  fi
  printf '[tp-restore] 恢复/演练失败：%s\n' "$msg" >&2
  exit 1
}
usage() { sed -n '2,31p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

print_guide() {
  cat <<'GUIDE'
====================================================================
统一交易平台：受控生产恢复指引（docs/backup.md）
====================================================================
1. 核对真实持仓：正式恢复会回退本地交易执行库；动手前请先在各交易所
   核对当前真实持仓与未结挂单，避免用旧快照覆盖最新成交记录。
2. 先做隔离演练（不动生产）：
   sudo bash /opt/trading-platform/current/deploy/restore.sh \
     --drill /tmp/tp-drill-check /var/backups/trading-platform/<归档>.tar.gz
   核对 /tmp/tp-drill-check/drill-report.json 后清理 /tmp/tp-drill-check。
3. 停止全部平台服务、定时器与特权助手并确认无残留进程：
   sudo systemctl stop \
     trading-platform-backup.timer \
     trading-platform-backup.service \
     trading-platform-crowdsec.timer \
     trading-platform-crowdsec.service \
     trading-platform-update.path \
     trading-platform-update.service \
     trading-platform-import.path \
     trading-platform-import.service \
     trading-platform-control.service \
     trading-platform-dex.service \
     trading-platform-market.service \
     trading-platform.service
4. 执行受控恢复（会自动先备份当前生产现场到 pre-restore-<时间戳>）：
   sudo bash /opt/trading-platform/current/deploy/restore.sh \
     --apply /var/backups/trading-platform/<归档>.tar.gz --confirm-restore
5. 核验配置并重新拉起服务：
   按备份时对应平台版本重新执行安装器（或按序启动各 systemd 服务），
   核对 /api/ready 及页面状态正常后再恢复自动策略。
====================================================================
GUIDE
}

set_mode() {
  [[ -z "$MODE" ]] || fail '--dry-run、--drill、--apply 与 --guide 只能选择一种模式'
  MODE=$1
}

while (($#)); do
  case "$1" in
    --dry-run) set_mode dry-run; shift ;;
    --drill) set_mode drill; [[ $# -ge 2 && -n "$2" ]] || usage 2; DRILL_DIR=$2; shift 2 ;;
    --apply) set_mode apply; shift ;;
    --guide) set_mode guide; shift ;;
    --archive) [[ $# -ge 2 && -n "$2" ]] || usage 2; ARCHIVE=$2; shift 2 ;;
    --sha256-file) [[ $# -ge 2 && -n "$2" ]] || usage 2; SHA_FILE=$2; shift 2 ;;
    --confirm-restore) CONFIRM_RESTORE=1; shift ;;
    --stop-services) STOP_SERVICES=1; shift ;;
    --pre-restore-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; PRE_RESTORE_DIR=$2; shift 2 ;;
    --conf-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; CONF_DIR=$2; shift 2 ;;
    --dex-conf-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; DEX_CONF_DIR=$2; shift 2 ;;
    --data-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; DATA_DIR=$2; shift 2 ;;
    --dex-state-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; DEX_STATE=$2; shift 2 ;;
    --market-state-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; MARKET_STATE=$2; shift 2 ;;
    --app-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; APP_DIR=$2; shift 2 ;;
    --backup-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; BACKUP_DIR=$2; shift 2 ;;
    --status-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; BACKUP_STATUS_DIR=$2; shift 2 ;;
    --status-file) [[ $# -ge 2 && -n "$2" ]] || usage 2; BACKUP_STATUS_FILE=$2; shift 2 ;;
    --test-mode) TEST_MODE=1; shift ;;
    -h|--help) usage 0 ;;
    -*) printf '未知参数：%s\n' "$1" >&2; usage 2 ;;
    *)
      if [[ -z "$ARCHIVE" ]]; then
        ARCHIVE=$1
        shift
      else
        printf '多余的位置参数：%s\n' "$1" >&2
        usage 2
      fi
      ;;
  esac
done

if [[ "$MODE" == guide ]]; then
  print_guide
  exit 0
fi

[[ -n "$MODE" ]] || { printf '请指定模式：--dry-run、--drill <目录>、--apply 或 --guide\n' >&2; usage 2; }
[[ -n "$ARCHIVE" ]] || { printf '请指定要校验或恢复的备份归档（.tar.gz）\n' >&2; usage 2; }

[[ "$(uname -s)" == Linux ]] || fail '只支持在 Linux 上直接运行 restore.sh'

if [[ "$MODE" == apply ]]; then
  if ((CONFIRM_RESTORE == 0)); then
    print_guide >&2
    printf '[tp-restore] 已拒绝正式恢复：必须显式传入 --confirm-restore 确认覆盖生产目录。\n' >&2
    exit 2
  fi
  if [[ "$TEST_MODE" != 1 && $EUID -ne 0 ]]; then
    fail '正式恢复需要 root 运行：sudo bash deploy/restore.sh --apply <归档> --confirm-restore'
  fi
fi

for cmd in python3 stat realpath install sync; do
  command -v "$cmd" >/dev/null || fail "缺少依赖命令：$cmd"
done
if [[ "$MODE" == apply ]]; then
  command -v flock >/dev/null || fail '缺少依赖命令：flock'
fi
PYTHON_BIN=$(command -v python3)
CLEAN_PATH=/usr/sbin:/usr/bin:/sbin:/bin

mode_denies_other_writers() {
  local mode
  mode=$(stat -c %a -- "$1") || return 1
  [[ "$mode" =~ ^[0-7]{1,4}$ ]] || return 1
  (( (8#$mode & 0022) == 0 ))
}

mode_is_private() {
  local mode
  mode=$(stat -c %a -- "$1") || return 1
  [[ "$mode" =~ ^[0-7]{1,4}$ ]] || return 1
  (( (8#$mode & 0077) == 0 ))
}

check_private_root_file() {
  local file=$1 label=$2 expected_uid
  expected_uid=$(id -u)
  if [[ -L "$file" || ! -f "$file" ]]; then
    printf '[tp-restore] %s 须为普通文件且不能是符号链接：%s\n' "$label" "$file" >&2
    return 1
  fi
  if [[ "$(stat -c '%u:%h' -- "$file")" != "$expected_uid:1" ]]; then
    printf '[tp-restore] %s 须由当前管理账户所有且只有一个硬链接：%s\n' "$label" "$file" >&2
    return 1
  fi
  if ! mode_is_private "$file"; then
    printf '[tp-restore] %s 权限过宽（须 0600 或更严格，禁止组和其他人访问）：%s\n' "$label" "$file" >&2
    return 1
  fi
}

check_trusted_root_file() {
  local file=$1 label=$2 expected_uid
  expected_uid=$(id -u)
  if [[ -L "$file" || ! -f "$file" ]]; then
    printf '[tp-restore] %s 须为普通文件且不能是符号链接：%s\n' "$label" "$file" >&2
    return 1
  fi
  if [[ "$(stat -c '%u:%h' -- "$file")" != "$expected_uid:1" ]]; then
    printf '[tp-restore] %s 须由当前管理账户所有且只有一个硬链接：%s\n' "$label" "$file" >&2
    return 1
  fi
  if ! mode_denies_other_writers "$file"; then
    printf '[tp-restore] %s 不允许组和其他人可写：%s\n' "$label" "$file" >&2
    return 1
  fi
}

if [[ -z "$BACKUP_STATUS_FILE" ]]; then
  if [[ -z "$BACKUP_STATUS_DIR" ]]; then BACKUP_STATUS_DIR="$APP_DIR/backup-status"; fi
  BACKUP_STATUS_FILE="$BACKUP_STATUS_DIR/status.json"
fi
if [[ "$MODE" == dry-run || "$MODE" == drill ]]; then
  DRILL_STATUS_ARMED=1
  DRILL_FAIL_REASON='verify_failed'
  archive_base=$(basename -- "$ARCHIVE")
  if [[ "$archive_base" =~ ^(tp-backup-[0-9]{8}T[0-9]{6}Z)\.tar\.gz$ ]]; then
    DRILL_BACKUP_ID=${BASH_REMATCH[1]}
  fi
fi

if [[ -z "$SHA_FILE" ]]; then
  SHA_FILE="$ARCHIVE.sha256"
fi

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/tp-restore-work.XXXXXXXX") || fail '无法创建私有临时目录'
chmod 700 "$work_dir" || fail '无法设置临时目录权限'
cleanup() {
  local rc=$?
  trap '' INT TERM HUP
  if ((DRILL_STATUS_ARMED && !DRILL_STATUS_RECORDED && rc != 0 && rc != 130)); then
    DRILL_STATUS_RECORDED=1
    record_drill_status 0 "$rc" "${DRILL_FAIL_REASON:-drill_failed}" "$DRILL_BACKUP_ID" "$DRILL_VERSION" "" || true
  fi
  rm -rf -- "$work_dir" 2>/dev/null || true
  if ((BACKUP_LOCK_HELD)); then flock -u 9 2>/dev/null || true; exec 9<&-; fi
  if ((INSTALL_LOCK_HELD)); then flock -u 8 2>/dev/null || true; exec 8<&-; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

helper_py="$work_dir/restore_helper.py"
install -m 600 /dev/null "$helper_py"
cat >"$helper_py" <<'TP_RESTORE_PY'
import hashlib
import json
import os
import re
import secrets
import sqlite3
import stat
import sys
import tarfile
import urllib.parse

EXCLUDED_REVOCABLE = frozenset({
    "read-token.json",
    "http-session",
    "access-url",
    ".read-token-start-pending",
})
ALLOWED_GROUPS = frozenset({"conf", "dex-conf", "data", "dex-state", "market-state"})
SQLITE_SIDECARS = ("-wal", "-shm", "-journal")
DATA_SUBDIR_WHITELIST = frozenset({
    ("perpetual", "opportunity-alerts.json"),
})
DATA_ALLOWED_SUBDIRS = frozenset(sub for sub, _ in DATA_SUBDIR_WHITELIST)
CAP_DISPUTE_DIR_RE = re.compile(r"^asset\.sqlite\.cap-disputed-[0-9a-f]{64}$")
CAP_DISPUTE_FILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$")
BACKUP_ID_RE = re.compile(r"^tp-backup-[0-9]{8}T[0-9]{6}Z$")
SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
SHA_LINE_RE = re.compile(r"^([0-9a-f]{64})  ([^\r\n]+)$")
MAX_MEMBERS = 4096
MAX_TOTAL_UNCOMPRESSED = 32 * 1024 * 1024 * 1024
CHUNK_SIZE = 1024 * 1024
SUPPORTS_DIR_FD = os.name == "posix"


def is_posix():
    return os.name == "posix"


def is_transient_name(name):
    if name.endswith(("-wal", "-shm", "-journal", ".tmp", ".next", ".lock")):
        return True
    if name.startswith((".partial-", "before-import-", ".backup")):
        return True
    if ".bak-" in name:
        return True
    return False


def is_allowed_data_subdir(sub):
    return sub in DATA_ALLOWED_SUBDIRS or bool(CAP_DISPUTE_DIR_RE.match(sub))


def is_allowed_data_subfile(sub, fname, allow_transient=False):
    if (sub, fname) in DATA_SUBDIR_WHITELIST:
        return True
    if CAP_DISPUTE_DIR_RE.match(sub) and CAP_DISPUTE_FILE_RE.match(fname):
        if allow_transient or not is_transient_name(fname):
            return True
    return False


def is_symlink_or_reparse(st):
    return stat.S_ISLNK(st.st_mode) or getattr(st, "st_reparse_tag", 0) != 0


def open_regular_nofollow(path):
    flags = os.O_RDONLY
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_NONBLOCK"):
        flags |= os.O_NONBLOCK
    st_before = os.lstat(path)
    if is_symlink_or_reparse(st_before):
        raise RuntimeError(f"拒绝符号链接：{path}")
    if not stat.S_ISREG(st_before.st_mode):
        raise RuntimeError(f"拒绝非普通文件：{path}")
    if is_posix() and st_before.st_nlink != 1:
        raise RuntimeError(f"拒绝多硬链接文件：{path}")
    fd = os.open(path, flags)
    try:
        st_after = os.fstat(fd)
        if not stat.S_ISREG(st_after.st_mode):
            raise RuntimeError(f"打开后核验不是普通文件：{path}")
        if is_posix() and (
            st_after.st_dev != st_before.st_dev
            or st_after.st_ino != st_before.st_ino
            or st_after.st_nlink != 1
        ):
            raise RuntimeError(f"文件在核验期间被替换或含硬链接：{path}")
        return fd, st_after
    except Exception:
        os.close(fd)
        raise


def sha256_file_nofollow(path):
    fd, st = open_regular_nofollow(path)
    hasher = hashlib.sha256()
    total = 0
    try:
        while True:
            chunk = os.read(fd, CHUNK_SIZE)
            if not chunk:
                break
            hasher.update(chunk)
            total += len(chunk)
    finally:
        os.close(fd)
    return hasher.hexdigest(), total


def verify_outer_sha256(archive_path, sha_path):
    if not os.path.exists(sha_path) and not os.path.islink(sha_path):
        raise RuntimeError(f"缺少外层校验文件：{sha_path}")
    fd, st = open_regular_nofollow(sha_path)
    try:
        if st.st_size > 4096:
            raise RuntimeError(f"外层校验文件过大：{sha_path}")
        raw = os.read(fd, 4097)
    finally:
        os.close(fd)
    if b"\x00" in raw:
        raise RuntimeError(f"外层校验文件含非法 NUL 字节：{sha_path}")
    lines = [ln for ln in raw.decode("utf-8").splitlines() if ln.strip()]
    if len(lines) != 1:
        raise RuntimeError(f"外层校验文件须恰好包含 1 行摘要：{sha_path}")
    match = SHA_LINE_RE.match(lines[0])
    if not match:
        raise RuntimeError(f"外层校验文件格式无效：{sha_path}")
    expected_sha, expected_name = match.group(1), match.group(2)
    actual_name = os.path.basename(archive_path)
    if expected_name != actual_name:
        raise RuntimeError(f"外层校验文件名不匹配（期望 {expected_name}，实际 {actual_name}）")
    actual_sha, archive_size = sha256_file_nofollow(archive_path)
    if actual_sha != expected_sha:
        raise RuntimeError(
            f"外层 SHA-256 校验失败（归档已损坏或被篡改）：期望 {expected_sha[:16]}...，实际 {actual_sha[:16]}..."
        )
    return actual_sha, archive_size


def check_member_relpath(raw_name):
    if not raw_name or "\x00" in raw_name or "\\" in raw_name:
        raise RuntimeError(f"归档成员路径含非法字符：{raw_name!r}")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in raw_name):
        raise RuntimeError(f"归档成员路径含控制字符：{raw_name!r}")
    if raw_name.startswith("/") or re.match(r"^[A-Za-z]:", raw_name):
        raise RuntimeError(f"拒绝绝对路径归档成员：{raw_name}")
    parts = [p for p in raw_name.split("/") if p != ""]
    if not parts or any(p in (".", "..") for p in parts):
        raise RuntimeError(f"拒绝路径穿越归档成员：{raw_name}")
    return parts


def sqlite_ro_uri(path):
    abs_path = os.path.abspath(path)
    if os.name == "nt":
        uri_path = "/" + urllib.parse.quote(abs_path.replace("\\", "/"), safe="/:")
    else:
        uri_path = urllib.parse.quote(abs_path, safe="/")
    return f"file:{uri_path}?mode=ro"


def verify_sqlite_db(db_path, expected_tables=None):
    fd, _ = open_regular_nofollow(db_path)
    os.close(fd)
    conn = sqlite3.connect(sqlite_ro_uri(db_path), uri=True, timeout=30.0)
    try:
        conn.execute("PRAGMA trusted_schema = OFF")
        conn.execute("PRAGMA query_only = ON")
        rows = conn.execute("PRAGMA integrity_check").fetchall()
        if rows != [("ok",)]:
            raise RuntimeError(f"SQLite 完整性校验失败：{db_path} -> {rows[:3]}")
        table_count = int(
            conn.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            ).fetchone()[0]
        )
        if expected_tables is not None and table_count != expected_tables:
            raise RuntimeError(
                f"SQLite 表数量与清单不一致：{db_path}（清单 {expected_tables}，实际 {table_count}）"
            )
        return {"path": db_path, "integrity": "ok", "tableCount": table_count}
    finally:
        conn.close()


def write_file_strict(dst_path, data_iter):
    parent = os.path.dirname(dst_path)
    os.makedirs(parent, mode=0o700, exist_ok=True)
    if is_posix():
        os.chmod(parent, 0o700)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(dst_path, flags, 0o600)
    hasher = hashlib.sha256()
    total = 0
    try:
        if is_posix():
            os.fchmod(fd, 0o600)
        for chunk in data_iter:
            hasher.update(chunk)
            view = memoryview(chunk)
            while view:
                n = os.write(fd, view)
                view = view[n:]
            total += len(chunk)
        os.fsync(fd)
    except Exception:
        os.close(fd)
        try:
            os.unlink(dst_path)
        except OSError:
            pass
        raise
    os.close(fd)
    return hasher.hexdigest(), total


def cmd_verify_and_extract(args):
    archive_path, sha_path, extract_root = args
    outer_sha, archive_size = verify_outer_sha256(archive_path, sha_path)

    os.makedirs(extract_root, mode=0o700, exist_ok=True)
    if is_posix():
        os.chmod(extract_root, 0o700)

    extracted = {}
    root_name = None
    total_size = 0
    seen_paths = set()

    with tarfile.open(archive_path, mode="r:gz") as tf:
        members = tf.getmembers()
        if not members:
            raise RuntimeError("归档为空")
        if len(members) > MAX_MEMBERS:
            raise RuntimeError(f"归档成员数超过上限（{len(members)} > {MAX_MEMBERS}）")

        for member in members:
            if member.issym() or member.islnk() or member.ischr() or member.isblk() or member.isfifo() or member.isdev():
                raise RuntimeError(f"拒绝归档内的符号链接、硬链接或特殊设备文件：{member.name}")
            if not (member.isdir() or member.isreg()):
                raise RuntimeError(f"拒绝未知归档成员类型：{member.name}")

            parts = check_member_relpath(member.name)
            norm = "/".join(parts)
            if norm in seen_paths:
                raise RuntimeError(f"归档含重复路径：{norm}")
            seen_paths.add(norm)

            if root_name is None:
                if not BACKUP_ID_RE.match(parts[0]):
                    raise RuntimeError(f"归档顶层目录名无效：{parts[0]}")
                root_name = parts[0]
            elif parts[0] != root_name:
                raise RuntimeError(f"归档包含多个顶层目录：{parts[0]} != {root_name}")

            if member.isdir():
                if len(parts) == 1:
                    continue
                if len(parts) == 2 and parts[1] in ALLOWED_GROUPS:
                    continue
                if len(parts) == 3 and parts[1] == "data" and is_allowed_data_subdir(parts[2]):
                    continue
                raise RuntimeError(f"归档包含未允许的子目录：{norm}")

            # Regular file checks
            if len(parts) == 2:
                if parts[1] not in ("manifest.json", "SHA256SUMS"):
                    raise RuntimeError(f"归档顶层包含未允许的文件：{norm}")
                rel = parts[1]
            elif len(parts) == 3:
                group, fname = parts[1], parts[2]
                if group not in ALLOWED_GROUPS:
                    raise RuntimeError(f"归档包含未知分组目录：{group}")
                if fname in EXCLUDED_REVOCABLE:
                    raise RuntimeError(f"拒绝包含 L207 禁止恢复的可吊销会话/令牌文件：{norm}")
                if not SAFE_FILENAME_RE.match(fname):
                    raise RuntimeError(f"归档文件名不符合安全命名规范：{norm}")
                rel = f"{group}/{fname}"
            elif len(parts) == 4 and parts[1] == "data" and is_allowed_data_subfile(parts[2], parts[3], allow_transient=False):
                rel = f"data/{parts[2]}/{parts[3]}"
            else:
                raise RuntimeError(f"归档目录层级超出允许范围：{norm}")

            if member.size < 0:
                raise RuntimeError(f"归档成员大小异常：{norm}")
            total_size += member.size
            if total_size > MAX_TOTAL_UNCOMPRESSED:
                raise RuntimeError("归档解压总大小超过安全上限")

            src_fh = tf.extractfile(member)
            if src_fh is None:
                raise RuntimeError(f"无法读取归档成员内容：{norm}")
            dst_path = os.path.join(extract_root, root_name, *rel.split("/"))

            def _chunks(fh):
                while True:
                    buf = fh.read(CHUNK_SIZE)
                    if not buf:
                        break
                    yield buf

            digest, written = write_file_strict(dst_path, _chunks(src_fh))
            src_fh.close()
            if written != member.size:
                raise RuntimeError(f"归档成员写入字节数不符：{norm}")
            extracted[rel] = {"path": dst_path, "sha256": digest, "size": written}

    if root_name is None:
        raise RuntimeError("归档缺少有效顶层目录")
    if "SHA256SUMS" not in extracted or "manifest.json" not in extracted:
        raise RuntimeError("归档缺少 SHA256SUMS 或 manifest.json")

    # Verify inner SHA256SUMS covers 100% of extracted files (except SHA256SUMS itself)
    with open(extracted["SHA256SUMS"]["path"], "rb") as fh:
        sums_raw = fh.read()
    if b"\x00" in sums_raw:
        raise RuntimeError("内层 SHA256SUMS 含非法 NUL 字节")
    expected_sums = {}
    for line in sums_raw.decode("utf-8").splitlines():
        if not line.strip():
            continue
        m = SHA_LINE_RE.match(line)
        if not m:
            raise RuntimeError(f"内层 SHA256SUMS 格式无效：{line}")
        digest, rel = m.group(1), m.group(2)
        if rel in expected_sums:
            raise RuntimeError(f"内层 SHA256SUMS 存在重复条目：{rel}")
        expected_sums[rel] = digest

    actual_files = {k: v for k, v in extracted.items() if k != "SHA256SUMS"}
    if set(expected_sums.keys()) != set(actual_files.keys()):
        missing = sorted(set(expected_sums.keys()) - set(actual_files.keys()))
        extra = sorted(set(actual_files.keys()) - set(expected_sums.keys()))
        raise RuntimeError(f"内层 SHA256SUMS 与归档文件集合不匹配（缺失：{missing}，多余：{extra}）")
    for rel, expected_digest in expected_sums.items():
        if actual_files[rel]["sha256"] != expected_digest:
            raise RuntimeError(f"内层 SHA-256 校验失败（文件被篡改）：{rel}")

    # Verify manifest.json 1-to-1 consistency with payload files
    with open(extracted["manifest.json"]["path"], "r", encoding="utf-8") as fh:
        manifest = json.load(fh)
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1:
        raise RuntimeError("manifest.json schemaVersion 不受支持")
    if manifest.get("backupId") != root_name:
        raise RuntimeError(f"manifest.json backupId 与归档目录名不一致：{manifest.get('backupId')} != {root_name}")
    entries = manifest.get("entries")
    if not isinstance(entries, list) or not entries:
        raise RuntimeError("manifest.json entries 为空或格式无效")

    payload_files = {k: v for k, v in actual_files.items() if k != "manifest.json"}
    manifest_map = {}
    for entry in entries:
        rel = entry.get("path")
        if not isinstance(rel, str) or rel in manifest_map:
            raise RuntimeError(f"manifest.json 条目 path 无效或重复：{rel!r}")
        if rel not in payload_files:
            raise RuntimeError(f"manifest.json 记录的文件在归档中缺失：{rel}")
        if entry.get("sha256") != payload_files[rel]["sha256"] or entry.get("size") != payload_files[rel]["size"]:
            raise RuntimeError(f"manifest.json 元数据与文件实际大小或摘要不符：{rel}")
        manifest_map[rel] = entry

    if set(manifest_map.keys()) != set(payload_files.keys()):
        extra = sorted(set(payload_files.keys()) - set(manifest_map.keys()))
        raise RuntimeError(f"归档包含未登记在 manifest.json 中的文件：{extra}")

    # Validate JSON config files and SQLite integrity
    sqlite_checks = []
    for rel in sorted(manifest_map):
        entry = manifest_map[rel]
        full = payload_files[rel]["path"]
        if rel in ("conf/config.json", "conf/secrets.json"):
            try:
                with open(full, "r", encoding="utf-8") as fh:
                    parsed = json.load(fh)
            except Exception as exc:
                raise RuntimeError(f"{rel} 不是合法 JSON：{exc}") from exc
            if not isinstance(parsed, dict):
                raise RuntimeError(f"{rel} 顶层必须是 JSON 对象")
        if entry.get("kind") == "sqlite" or rel.endswith(".sqlite"):
            expected_tables = entry.get("tableCount") if isinstance(entry.get("tableCount"), int) else None
            res = verify_sqlite_db(full, expected_tables=expected_tables)
            sqlite_checks.append(
                {"path": rel, "integrity": res["integrity"], "tableCount": res["tableCount"]}
            )

    summary = {
        "backupId": root_name,
        "createdAt": manifest.get("createdAt", ""),
        "platformVersion": manifest.get("platformVersion", "unknown"),
        "outerSha256": outer_sha,
        "archiveSize": archive_size,
        "bundleDir": os.path.join(extract_root, root_name),
        "entryCount": len(entries),
        "sqliteChecks": sqlite_checks,
        "warnings": manifest.get("warnings", []),
    }
    print(json.dumps(summary, ensure_ascii=False))


def cmd_materialize_drill(args):
    bundle_dir, drill_dir = args
    if os.path.islink(drill_dir):
        raise RuntimeError(f"演练目标目录不能是符号链接：{drill_dir}")
    if os.path.exists(drill_dir):
        if not os.path.isdir(drill_dir):
            raise RuntimeError(f"演练目标路径已存在且不是目录：{drill_dir}")
        if os.listdir(drill_dir):
            raise RuntimeError(f"演练目标目录非空，拒绝覆盖：{drill_dir}")
        if is_posix():
            os.chmod(drill_dir, 0o700)
    else:
        os.makedirs(drill_dir, mode=0o700, exist_ok=False)
        if is_posix():
            os.chmod(drill_dir, 0o700)

    with open(os.path.join(bundle_dir, "manifest.json"), "r", encoding="utf-8") as fh:
        manifest = json.load(fh)
    restored_files = []
    sqlite_results = []

    for meta_name in ("manifest.json", "SHA256SUMS"):
        src = os.path.join(bundle_dir, meta_name)
        dst = os.path.join(drill_dir, meta_name)
        with open(src, "rb") as fh:
            write_file_strict(dst, iter(lambda: fh.read(CHUNK_SIZE), b""))

    for entry in sorted(manifest["entries"], key=lambda e: e["path"]):
        rel = entry["path"]
        src = os.path.join(bundle_dir, *rel.split("/"))
        dst = os.path.join(drill_dir, *rel.split("/"))
        with open(src, "rb") as fh:
            digest, written = write_file_strict(dst, iter(lambda: fh.read(CHUNK_SIZE), b""))
        if digest != entry["sha256"] or written != entry["size"]:
            raise RuntimeError(f"演练落盘核验失败：{rel}")
        restored_files.append(rel)
        if entry.get("kind") == "sqlite" or rel.endswith(".sqlite"):
            expected_tables = entry.get("tableCount") if isinstance(entry.get("tableCount"), int) else None
            check = verify_sqlite_db(dst, expected_tables=expected_tables)
            sqlite_results.append(
                {"path": rel, "integrity": check["integrity"], "tableCount": check["tableCount"]}
            )

    report = {
        "status": "passed",
        "backupId": manifest["backupId"],
        "createdAt": manifest.get("createdAt", ""),
        "platformVersion": manifest.get("platformVersion", "unknown"),
        "drillDir": os.path.abspath(drill_dir),
        "restoredCount": len(restored_files),
        "sqliteChecks": sqlite_results,
    }
    report_bytes = (json.dumps(report, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    write_file_strict(os.path.join(drill_dir, "drill-report.json"), [report_bytes])
    print(json.dumps(report, ensure_ascii=False))


def cmd_verify_sqlite(args):
    db_path = args[0]
    expected_tables = int(args[1]) if len(args) > 1 and args[1] != "" else None
    res = verify_sqlite_db(db_path, expected_tables=expected_tables)
    print(json.dumps(res, ensure_ascii=False))


def parse_uid_set(spec):
    if spec == "any" or not spec:
        return None
    return frozenset(int(x) for x in spec.split(",") if x)


def open_dir_nofollow(dir_path, expected_uid=None, deny_other_writers=False):
    st_before = os.lstat(dir_path)
    if is_symlink_or_reparse(st_before) or not stat.S_ISDIR(st_before.st_mode):
        raise RuntimeError(f"目录不能是符号链接且须为普通目录：{dir_path}")
    if is_posix() and expected_uid is not None and st_before.st_uid != expected_uid:
        raise RuntimeError(f"目录属主不符（期望 uid={expected_uid}，实际 uid={st_before.st_uid}）：{dir_path}")
    if is_posix() and deny_other_writers and (stat.S_IMODE(st_before.st_mode) & 0o022) != 0:
        raise RuntimeError(f"受保护目录不允许组或其他人可写：{dir_path}")
    if SUPPORTS_DIR_FD:
        flags = os.O_RDONLY
        if hasattr(os, "O_DIRECTORY"):
            flags |= os.O_DIRECTORY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        dir_fd = os.open(dir_path, flags)
        try:
            st_after = os.fstat(dir_fd)
            if not stat.S_ISDIR(st_after.st_mode) or st_after.st_dev != st_before.st_dev or st_after.st_ino != st_before.st_ino:
                raise RuntimeError(f"目录在打开期间发生变化：{dir_path}")
            if is_posix() and expected_uid is not None and st_after.st_uid != expected_uid:
                raise RuntimeError(f"目录属主不符（期望 uid={expected_uid}，实际 uid={st_after.st_uid}）：{dir_path}")
            if is_posix() and deny_other_writers and (stat.S_IMODE(st_after.st_mode) & 0o022) != 0:
                raise RuntimeError(f"受保护目录不允许组或其他人可写：{dir_path}")
            return dir_fd
        except Exception:
            os.close(dir_fd)
            raise
    return None


def _lstat_at(dir_path, name, dir_fd):
    if dir_fd is not None:
        return os.lstat(name, dir_fd=dir_fd)
    return os.lstat(os.path.join(dir_path, name))


def _open_at(dir_path, name, flags, mode, dir_fd):
    if dir_fd is not None:
        return os.open(name, flags, mode, dir_fd=dir_fd)
    return os.open(os.path.join(dir_path, name), flags, mode)


def _unlink_at(dir_path, name, dir_fd):
    if dir_fd is not None:
        os.unlink(name, dir_fd=dir_fd)
    else:
        os.unlink(os.path.join(dir_path, name))


def _replace_at(dir_path, src_name, dst_name, dir_fd):
    if dir_fd is not None:
        os.replace(src_name, dst_name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
    else:
        os.replace(os.path.join(dir_path, src_name), os.path.join(dir_path, dst_name))


def open_subdir_nofollow(parent_dir, sub_name, parent_fd, expected_uid=None, create_mode=None):
    sub_path = os.path.join(parent_dir, sub_name)
    if create_mode is not None:
        try:
            if parent_fd is not None:
                os.mkdir(sub_name, create_mode, dir_fd=parent_fd)
            else:
                os.mkdir(sub_path, create_mode)
        except FileExistsError:
            pass
    st_before = _lstat_at(parent_dir, sub_name, parent_fd)
    if is_symlink_or_reparse(st_before) or not stat.S_ISDIR(st_before.st_mode):
        raise RuntimeError(f"子目录不能是符号链接且须为普通目录：{sub_path}")
    if is_posix() and expected_uid is not None and st_before.st_uid != expected_uid:
        raise RuntimeError(f"子目录属主不符（期望 uid={expected_uid}，实际 uid={st_before.st_uid}）：{sub_path}")
    if SUPPORTS_DIR_FD:
        flags = os.O_RDONLY
        if hasattr(os, "O_DIRECTORY"):
            flags |= os.O_DIRECTORY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        sub_fd = _open_at(parent_dir, sub_name, flags, 0, parent_fd)
        try:
            st_after = os.fstat(sub_fd)
            if not stat.S_ISDIR(st_after.st_mode) or st_after.st_dev != st_before.st_dev or st_after.st_ino != st_before.st_ino:
                raise RuntimeError(f"子目录在打开期间发生变化：{sub_path}")
            if is_posix() and expected_uid is not None and st_after.st_uid != expected_uid:
                raise RuntimeError(f"子目录属主不符（期望 uid={expected_uid}，实际 uid={st_after.st_uid}）：{sub_path}")
            if create_mode is not None:
                os.fchmod(sub_fd, create_mode)
            return sub_fd
        except Exception:
            os.close(sub_fd)
            raise
    return None


def _export_one_live_file(dir_path, name, emit_name, dir_fd, expected_uids, out):
    st_before = _lstat_at(dir_path, name, dir_fd)
    if is_symlink_or_reparse(st_before):
        raise RuntimeError(f"生产目录内存在符号链接，已拒绝继续：{os.path.join(dir_path, name)}")
    if not stat.S_ISREG(st_before.st_mode):
        raise RuntimeError(f"生产目录内存在非普通文件，已拒绝继续：{os.path.join(dir_path, name)}")
    if is_posix() and st_before.st_nlink != 1:
        raise RuntimeError(f"生产目录内存在多硬链接文件，已拒绝继续：{os.path.join(dir_path, name)}")
    if is_posix() and expected_uids is not None and st_before.st_uid not in expected_uids:
        raise RuntimeError(f"生产目录内文件属主异常（uid={st_before.st_uid}）：{os.path.join(dir_path, name)}")
    flags = os.O_RDONLY
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_NONBLOCK"):
        flags |= os.O_NONBLOCK
    fd = _open_at(dir_path, name, flags, 0, dir_fd)
    try:
        st_after = os.fstat(fd)
        if not stat.S_ISREG(st_after.st_mode):
            raise RuntimeError(f"打开后核验不是普通文件：{emit_name}")
        if is_posix() and (
            st_after.st_dev != st_before.st_dev
            or st_after.st_ino != st_before.st_ino
            or st_after.st_nlink != 1
        ):
            raise RuntimeError(f"文件在现场备份期间发生变化：{emit_name}")
        if is_posix() and expected_uids is not None and st_after.st_uid not in expected_uids:
            raise RuntimeError(f"打开后核验文件属主异常：{emit_name}")
        hasher = hashlib.sha256()
        size = 0
        while True:
            chunk = os.read(fd, CHUNK_SIZE)
            if not chunk:
                break
            hasher.update(chunk)
            size += len(chunk)
        header = {"name": emit_name, "size": size, "sha256": hasher.hexdigest()}
        out.write((json.dumps(header, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8"))
        os.lseek(fd, 0, os.SEEK_SET)
        remaining = size
        while remaining > 0:
            chunk = os.read(fd, min(CHUNK_SIZE, remaining))
            if not chunk:
                raise RuntimeError(f"读取生产文件提前结束：{emit_name}")
            out.write(chunk)
            remaining -= len(chunk)
    finally:
        os.close(fd)


def cmd_export_live_dir(args):
    src_dir, uid_spec, deny_writers_raw = args[0:3]
    include_data_subdirs = len(args) > 3 and args[3] == "1"
    expected_uids = parse_uid_set(uid_spec)
    deny_writers = deny_writers_raw == "1"
    dir_uid = (0 if (deny_writers and expected_uids and 0 in expected_uids) else (min(expected_uids) if expected_uids else None))
    dir_fd = open_dir_nofollow(src_dir, expected_uid=dir_uid, deny_other_writers=deny_writers)
    out = sys.stdout.buffer
    try:
        names = sorted(os.listdir(dir_fd if dir_fd is not None else src_dir))
        for name in names:
            if name in (".", "..") or "/" in name or "\\" in name or "\x00" in name:
                continue
            st_before = _lstat_at(src_dir, name, dir_fd)
            if is_symlink_or_reparse(st_before):
                raise RuntimeError(f"生产目录内存在符号链接，已拒绝继续：{os.path.join(src_dir, name)}")
            if stat.S_ISDIR(st_before.st_mode):
                continue
            if include_data_subdirs and CAP_DISPUTE_DIR_RE.match(name):
                raise RuntimeError(f"CAP 争议路径不是目录：{os.path.join(src_dir, name)}")
            _export_one_live_file(src_dir, name, name, dir_fd, expected_uids, out)
        if include_data_subdirs:
            for sub, fname in sorted(DATA_SUBDIR_WHITELIST):
                try:
                    sub_fd = open_subdir_nofollow(src_dir, sub, dir_fd, expected_uid=dir_uid)
                except FileNotFoundError:
                    continue
                try:
                    sub_path = os.path.join(src_dir, sub)
                    try:
                        _lstat_at(sub_path, fname, sub_fd)
                    except FileNotFoundError:
                        continue
                    _export_one_live_file(sub_path, fname, f"{sub}/{fname}", sub_fd, expected_uids, out)
                finally:
                    if sub_fd is not None:
                        os.close(sub_fd)
            for sub in names:
                if not CAP_DISPUTE_DIR_RE.match(sub):
                    continue
                sub_fd = open_subdir_nofollow(src_dir, sub, dir_fd, expected_uid=dir_uid)
                try:
                    sub_path = os.path.join(src_dir, sub)
                    sub_names = sorted(os.listdir(sub_fd if sub_fd is not None else sub_path))
                    for fname in sub_names:
                        if fname in (".", ".."):
                            continue
                        st_sub = _lstat_at(sub_path, fname, sub_fd)
                        if is_symlink_or_reparse(st_sub):
                            raise RuntimeError(f"生产目录内存在符号链接，已拒绝继续：{os.path.join(sub_path, fname)}")
                        if not CAP_DISPUTE_FILE_RE.match(fname):
                            raise RuntimeError(f"CAP 争议目录包含非法文件名：{os.path.join(sub_path, fname)}")
                        _export_one_live_file(sub_path, fname, f"{sub}/{fname}", sub_fd, expected_uids, out)
                finally:
                    if sub_fd is not None:
                        os.close(sub_fd)
        out.write(b'{"eof":true}\n')
        out.flush()
    finally:
        if dir_fd is not None:
            os.close(dir_fd)


def cmd_receive_live_dir(args):
    dst_dir = args[0]
    os.makedirs(dst_dir, mode=0o700, exist_ok=True)
    if is_posix():
        os.chmod(dst_dir, 0o700)
    dir_fd = open_dir_nofollow(dst_dir)
    inp = sys.stdin.buffer
    count = 0
    try:
        while True:
            line = inp.readline(65536)
            if not line or not line.endswith(b"\n"):
                raise RuntimeError("现场备份流未正常结束（缺少 eof 标记）")
            meta = json.loads(line.decode("utf-8"))
            if meta.get("eof") is True:
                break
            name = meta.get("name")
            expected_size = meta.get("size")
            expected_sha = meta.get("sha256")
            if not isinstance(name, str) or not name or "\\" in name or "\x00" in name:
                raise RuntimeError(f"现场备份流含非法文件名：{name!r}")
            sub_dir_name = None
            leaf_name = name
            if "/" in name:
                parts = name.split("/")
                if len(parts) != 2 or not is_allowed_data_subfile(parts[0], parts[1], allow_transient=True):
                    raise RuntimeError(f"现场备份流含未允许的子目录路径：{name!r}")
                sub_dir_name, leaf_name = parts[0], parts[1]
            elif name in (".", ".."):
                raise RuntimeError(f"现场备份流含非法文件名：{name!r}")
            if not isinstance(expected_size, int) or expected_size < 0:
                raise RuntimeError(f"现场备份流大小无效：{name}")
            if not isinstance(expected_sha, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
                raise RuntimeError(f"现场备份流摘要无效：{name}")
            target_dir = dst_dir
            target_fd = dir_fd
            opened_sub_fd = None
            try:
                if sub_dir_name is not None:
                    opened_sub_fd = open_subdir_nofollow(dst_dir, sub_dir_name, dir_fd, create_mode=0o700)
                    target_dir = os.path.join(dst_dir, sub_dir_name)
                    target_fd = opened_sub_fd
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
                if hasattr(os, "O_BINARY"):
                    flags |= os.O_BINARY
                if hasattr(os, "O_NOFOLLOW"):
                    flags |= os.O_NOFOLLOW
                fd = _open_at(target_dir, leaf_name, flags, 0o600, target_fd)
                try:
                    if is_posix():
                        os.fchmod(fd, 0o600)
                    hasher = hashlib.sha256()
                    written = 0
                    while written < expected_size:
                        chunk = inp.read(min(CHUNK_SIZE, expected_size - written))
                        if not chunk:
                            raise RuntimeError(f"现场备份流提前截断：{name}")
                        hasher.update(chunk)
                        view = memoryview(chunk)
                        while view:
                            n = os.write(fd, view)
                            view = view[n:]
                        written += len(chunk)
                    if hasher.hexdigest() != expected_sha:
                        raise RuntimeError(f"现场备份流 SHA-256 校验不一致：{name}")
                    os.fsync(fd)
                except Exception:
                    os.close(fd)
                    try:
                        _unlink_at(target_dir, leaf_name, target_fd)
                    except OSError:
                        pass
                    raise
                os.close(fd)
                if opened_sub_fd is not None:
                    os.fsync(opened_sub_fd)
                count += 1
            finally:
                if opened_sub_fd is not None:
                    os.close(opened_sub_fd)
        if dir_fd is not None:
            os.fsync(dir_fd)
    finally:
        if dir_fd is not None:
            os.close(dir_fd)
    print(json.dumps({"saved": count}))


def cmd_stream_verified_file(args):
    src_path = args[0]
    fd, _ = open_regular_nofollow(src_path)
    out = sys.stdout.buffer
    try:
        hasher = hashlib.sha256()
        size = 0
        while True:
            chunk = os.read(fd, CHUNK_SIZE)
            if not chunk:
                break
            hasher.update(chunk)
            size += len(chunk)
        header = {"size": size, "sha256": hasher.hexdigest()}
        out.write((json.dumps(header, separators=(",", ":")) + "\n").encode("utf-8"))
        os.lseek(fd, 0, os.SEEK_SET)
        remaining = size
        while remaining > 0:
            chunk = os.read(fd, min(CHUNK_SIZE, remaining))
            if not chunk:
                raise RuntimeError(f"读取待恢复文件提前结束：{src_path}")
            out.write(chunk)
            remaining -= len(chunk)
        out.flush()
    finally:
        os.close(fd)


def cmd_install_file(args):
    dest_dir, filename, is_sqlite_raw, dir_uid_spec, deny_writers_raw = args[0:5]
    target_uid = int(args[5]) if len(args) > 5 and args[5] != "" else None
    target_gid = int(args[6]) if len(args) > 6 and args[6] != "" else None
    sub_dir_name = None
    leaf_name = filename
    if "/" in filename:
        parts = filename.split("/")
        if len(parts) != 2 or not is_allowed_data_subfile(parts[0], parts[1], allow_transient=False) or deny_writers_raw == "1":
            raise RuntimeError(f"待恢复子目录路径不在白名单内：{filename}")
        sub_dir_name, leaf_name = parts[0], parts[1]
    elif not SAFE_FILENAME_RE.match(filename):
        raise RuntimeError(f"待恢复文件名不合规：{filename}")
    is_sqlite = is_sqlite_raw == "1"
    expected_dir_uid = None if dir_uid_spec in ("any", "") else int(dir_uid_spec)
    deny_writers = deny_writers_raw == "1"

    root_fd = open_dir_nofollow(dest_dir, expected_uid=expected_dir_uid, deny_other_writers=deny_writers)
    sub_fd = None
    target_dir = dest_dir
    dir_fd = root_fd
    inp = sys.stdin.buffer
    tmp_name = f".tp-restore.{secrets.token_hex(8)}.tmp"
    created_tmp = False
    try:
        if sub_dir_name is not None:
            sub_fd = open_subdir_nofollow(dest_dir, sub_dir_name, root_fd, expected_uid=expected_dir_uid, create_mode=0o700)
            target_dir = os.path.join(dest_dir, sub_dir_name)
            dir_fd = sub_fd
        try:
            st_target = _lstat_at(target_dir, leaf_name, dir_fd)
            if is_symlink_or_reparse(st_target) or not stat.S_ISREG(st_target.st_mode):
                raise RuntimeError(f"目标路径是符号链接或非普通文件，已拒绝覆盖：{os.path.join(target_dir, leaf_name)}")
        except FileNotFoundError:
            pass

        header_line = inp.readline(65536)
        if not header_line or not header_line.endswith(b"\n"):
            raise RuntimeError("恢复文件流缺少完整元数据头")
        meta = json.loads(header_line.decode("utf-8"))
        expected_size = meta.get("size")
        expected_sha = meta.get("sha256")
        if not isinstance(expected_size, int) or expected_size < 0:
            raise RuntimeError("恢复文件流大小无效")
        if not isinstance(expected_sha, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
            raise RuntimeError("恢复文件流摘要无效")

        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        if hasattr(os, "O_BINARY"):
            flags |= os.O_BINARY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        fd = _open_at(target_dir, tmp_name, flags, 0o600, dir_fd)
        created_tmp = True
        try:
            if is_posix():
                os.fchmod(fd, 0o600)
                if target_uid is not None and target_gid is not None:
                    os.fchown(fd, target_uid, target_gid)
            hasher = hashlib.sha256()
            written = 0
            while written < expected_size:
                chunk = inp.read(min(CHUNK_SIZE, expected_size - written))
                if not chunk:
                    raise RuntimeError(f"恢复文件流提前结束：{filename}")
                hasher.update(chunk)
                view = memoryview(chunk)
                while view:
                    n = os.write(fd, view)
                    view = view[n:]
                written += len(chunk)
            if inp.read(1):
                raise RuntimeError(f"恢复文件流包含多余尾部字节：{filename}")
            if hasher.hexdigest() != expected_sha:
                raise RuntimeError(f"恢复文件流 SHA-256 校验不一致：{filename}")
            os.fsync(fd)
        finally:
            os.close(fd)

        if is_sqlite:
            for suffix in ("-wal", "-shm", "-journal"):
                side_name = leaf_name + suffix
                try:
                    st_side = _lstat_at(target_dir, side_name, dir_fd)
                except FileNotFoundError:
                    continue
                if is_symlink_or_reparse(st_side) or not stat.S_ISREG(st_side.st_mode):
                    raise RuntimeError(f"发现异常 SQLite 旁路文件，已拒绝清理：{os.path.join(target_dir, side_name)}")
                _unlink_at(target_dir, side_name, dir_fd)

        _replace_at(target_dir, tmp_name, leaf_name, dir_fd)
        created_tmp = False
        if dir_fd is not None:
            os.fsync(dir_fd)
        if sub_fd is not None and root_fd is not None:
            os.fsync(root_fd)
    except Exception:
        if created_tmp:
            try:
                _unlink_at(target_dir, tmp_name, dir_fd)
            except OSError:
                pass
        raise
    finally:
        if sub_fd is not None:
            os.close(sub_fd)
        if root_fd is not None:
            os.close(root_fd)
    print(json.dumps({"installed": filename, "size": expected_size, "sha256": expected_sha}))


def is_managed_top_file(group, name, keep_set, extra_conf_secrets=()):
    if group == "conf":
        return name in ("config.json", "secrets.json", "login-password", "environment") or name in extra_conf_secrets
    if group == "dex-conf":
        return name == "keys.env"
    if group in ("data", "dex-state", "market-state"):
        for suffix in SQLITE_SIDECARS:
            if name.endswith(suffix):
                base_db = name[: -len(suffix)]
                if (
                    base_db.endswith(".sqlite")
                    and SAFE_FILENAME_RE.match(base_db)
                    and not is_transient_name(base_db)
                    and base_db not in keep_set
                ):
                    return True
                return False
        if name in EXCLUDED_REVOCABLE or is_transient_name(name) or not SAFE_FILENAME_RE.match(name):
            return False
        if name.endswith((".sqlite", ".key", ".json", ".hold")):
            return True
        if name in ("environment", "var-screener-retry-at", "var-screener-retry-at-handoff"):
            return True
        return False
    raise RuntimeError(f"未知分组：{group}")


def cmd_build_keep_spec(args):
    manifest_path, group = args[0], args[1]
    pre_conf_json = args[2] if len(args) > 2 else ""
    conf_dir_hint = args[3] if len(args) > 3 else ""
    with open(manifest_path, "r", encoding="utf-8") as fh:
        manifest = json.load(fh)
    keep = sorted({
        e["name"]
        for e in manifest.get("entries", [])
        if isinstance(e, dict) and e.get("group") == group and isinstance(e.get("name"), str)
    })
    extra_conf = []
    if group == "conf" and pre_conf_json and os.path.isfile(pre_conf_json) and not os.path.islink(pre_conf_json):
        try:
            with open(pre_conf_json, "r", encoding="utf-8") as fh:
                cfg = json.load(fh)
            sec_file = cfg.get("secretsFile") if isinstance(cfg, dict) else None
            if isinstance(sec_file, str) and sec_file and not any(ord(ch) < 32 or ord(ch) == 127 for ch in sec_file):
                norm_dir = os.path.normpath(conf_dir_hint) if conf_dir_hint else os.path.dirname(os.path.abspath(pre_conf_json))
                raw_sec = os.path.normpath(sec_file)
                norm_sec = raw_sec if os.path.isabs(raw_sec) else os.path.normpath(os.path.join(norm_dir, raw_sec))
                if os.path.realpath(os.path.dirname(norm_sec)) == os.path.realpath(norm_dir):
                    sec_name = os.path.basename(norm_sec)
                    if (
                        sec_name not in ("config.json", "secrets.json", "login-password", "environment")
                        and SAFE_FILENAME_RE.match(sec_name)
                        and not sec_name.endswith(".example.json")
                    ):
                        extra_conf.append(sec_name)
        except Exception:
            pass
    print(json.dumps({"keep": keep, "extraConfSecrets": sorted(set(extra_conf))}, ensure_ascii=False))


def cmd_export_unlisted(args):
    src_dir, group, uid_spec, deny_writers_raw = args[0:4]
    spec_raw = sys.stdin.read()
    spec = json.loads(spec_raw) if spec_raw.strip() else {}
    keep_set = frozenset(spec.get("keep", []))
    extra_conf_secrets = frozenset(spec.get("extraConfSecrets", []))
    expected_uids = parse_uid_set(uid_spec)
    deny_writers = deny_writers_raw == "1"
    dir_uid = (0 if (deny_writers and expected_uids and 0 in expected_uids) else (min(expected_uids) if expected_uids else None))
    dir_fd = open_dir_nofollow(src_dir, expected_uid=dir_uid, deny_other_writers=deny_writers)
    out = sys.stdout.buffer
    empty_cap_dirs = []
    try:
        names = sorted(os.listdir(dir_fd if dir_fd is not None else src_dir))
        for name in names:
            if name in (".", "..") or "/" in name or "\\" in name or "\x00" in name:
                continue
            st_before = _lstat_at(src_dir, name, dir_fd)
            if is_symlink_or_reparse(st_before):
                raise RuntimeError(f"目标目录内存在符号链接，已拒绝移出：{os.path.join(src_dir, name)}")
            if stat.S_ISDIR(st_before.st_mode):
                continue
            if group == "data" and CAP_DISPUTE_DIR_RE.match(name):
                raise RuntimeError(f"CAP 争议路径不是目录：{os.path.join(src_dir, name)}")
            if name in keep_set:
                continue
            if not is_managed_top_file(group, name, keep_set, extra_conf_secrets):
                continue
            _export_one_live_file(src_dir, name, name, dir_fd, expected_uids, out)

        if group == "data":
            for sub, fname in sorted(DATA_SUBDIR_WHITELIST):
                rel = f"{sub}/{fname}"
                if rel in keep_set:
                    continue
                try:
                    sub_fd = open_subdir_nofollow(src_dir, sub, dir_fd, expected_uid=dir_uid)
                except FileNotFoundError:
                    continue
                try:
                    sub_path = os.path.join(src_dir, sub)
                    try:
                        _lstat_at(sub_path, fname, sub_fd)
                    except FileNotFoundError:
                        continue
                    _export_one_live_file(sub_path, fname, rel, sub_fd, expected_uids, out)
                finally:
                    if sub_fd is not None:
                        os.close(sub_fd)

            for sub in names:
                if not CAP_DISPUTE_DIR_RE.match(sub):
                    continue
                sub_fd = open_subdir_nofollow(src_dir, sub, dir_fd, expected_uid=dir_uid)
                kept_in_sub = 0
                remaining_other = 0
                try:
                    sub_path = os.path.join(src_dir, sub)
                    sub_names = sorted(os.listdir(sub_fd if sub_fd is not None else sub_path))
                    for fname in sub_names:
                        if fname in (".", ".."):
                            continue
                        st_sub = _lstat_at(sub_path, fname, sub_fd)
                        if is_symlink_or_reparse(st_sub):
                            raise RuntimeError(f"CAP 争议目录内存在符号链接：{os.path.join(sub_path, fname)}")
                        if not CAP_DISPUTE_FILE_RE.match(fname):
                            raise RuntimeError(f"CAP 争议目录包含非法文件名：{os.path.join(sub_path, fname)}")
                        if is_transient_name(fname):
                            remaining_other += 1
                            continue
                        rel = f"{sub}/{fname}"
                        if rel in keep_set:
                            kept_in_sub += 1
                            continue
                        _export_one_live_file(sub_path, fname, rel, sub_fd, expected_uids, out)
                    if kept_in_sub == 0 and remaining_other == 0:
                        empty_cap_dirs.append(sub)
                finally:
                    if sub_fd is not None:
                        os.close(sub_fd)

        eof_line = json.dumps({"eof": True, "emptyCapDirs": empty_cap_dirs}, separators=(",", ":")) + "\n"
        out.write(eof_line.encode("utf-8"))
        out.flush()
    finally:
        if dir_fd is not None:
            os.close(dir_fd)


def _sha256_at(target_dir, leaf_name, target_fd):
    flags = os.O_RDONLY
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_NONBLOCK"):
        flags |= os.O_NONBLOCK
    st_before = _lstat_at(target_dir, leaf_name, target_fd)
    if is_symlink_or_reparse(st_before) or not stat.S_ISREG(st_before.st_mode):
        raise RuntimeError(f"保底目录目标不是普通文件：{os.path.join(target_dir, leaf_name)}")
    if is_posix() and st_before.st_nlink != 1:
        raise RuntimeError(f"保底目录目标包含多硬链接：{os.path.join(target_dir, leaf_name)}")
    fd = _open_at(target_dir, leaf_name, flags, 0, target_fd)
    try:
        st_after = os.fstat(fd)
        if not stat.S_ISREG(st_after.st_mode):
            raise RuntimeError(f"保底目录文件状态异常：{os.path.join(target_dir, leaf_name)}")
        hasher = hashlib.sha256()
        total = 0
        while True:
            chunk = os.read(fd, CHUNK_SIZE)
            if not chunk:
                break
            hasher.update(chunk)
            total += len(chunk)
        return hasher.hexdigest(), total
    finally:
        os.close(fd)


def cmd_archive_unlisted(args):
    dst_dir = args[0]
    inp = sys.stdin.buffer
    archived = []
    empty_cap_dirs = []
    dir_fd = None
    try:
        while True:
            line = inp.readline(65536)
            if not line or not line.endswith(b"\n"):
                raise RuntimeError("增量移出流未正常结束（缺少 eof 标记）")
            meta = json.loads(line.decode("utf-8"))
            if meta.get("eof") is True:
                raw_dirs = meta.get("emptyCapDirs", [])
                if isinstance(raw_dirs, list):
                    empty_cap_dirs = [d for d in raw_dirs if isinstance(d, str) and CAP_DISPUTE_DIR_RE.match(d)]
                break
            name = meta.get("name")
            expected_size = meta.get("size")
            expected_sha = meta.get("sha256")
            if not isinstance(name, str) or not name or "\\" in name or "\x00" in name:
                raise RuntimeError(f"增量移出流含非法文件名：{name!r}")
            sub_dir_name = None
            leaf_name = name
            if "/" in name:
                parts = name.split("/")
                if len(parts) != 2 or not is_allowed_data_subfile(parts[0], parts[1], allow_transient=False):
                    raise RuntimeError(f"增量移出流含未允许的子目录路径：{name!r}")
                sub_dir_name, leaf_name = parts[0], parts[1]
            elif name in (".", ".."):
                raise RuntimeError(f"增量移出流含非法文件名：{name!r}")
            if not isinstance(expected_size, int) or expected_size < 0:
                raise RuntimeError(f"增量移出流大小无效：{name}")
            if not isinstance(expected_sha, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
                raise RuntimeError(f"增量移出流摘要无效：{name}")

            if dir_fd is None and not os.path.isdir(dst_dir):
                os.makedirs(dst_dir, mode=0o700, exist_ok=True)
                if is_posix():
                    os.chmod(dst_dir, 0o700)
            if dir_fd is None:
                dir_fd = open_dir_nofollow(dst_dir)

            target_dir = dst_dir
            target_fd = dir_fd
            opened_sub_fd = None
            try:
                if sub_dir_name is not None:
                    opened_sub_fd = open_subdir_nofollow(dst_dir, sub_dir_name, dir_fd, create_mode=0o700)
                    target_dir = os.path.join(dst_dir, sub_dir_name)
                    target_fd = opened_sub_fd

                exists_already = True
                try:
                    _lstat_at(target_dir, leaf_name, target_fd)
                except FileNotFoundError:
                    exists_already = False

                if exists_already:
                    hasher = hashlib.sha256()
                    read_bytes = 0
                    chunks = []
                    while read_bytes < expected_size:
                        chunk = inp.read(min(CHUNK_SIZE, expected_size - read_bytes))
                        if not chunk:
                            raise RuntimeError(f"增量移出流提前截断：{name}")
                        hasher.update(chunk)
                        chunks.append(chunk)
                        read_bytes += len(chunk)
                    if hasher.hexdigest() != expected_sha:
                        raise RuntimeError(f"增量移出流 SHA-256 校验不一致：{name}")
                    ex_sha, ex_size = _sha256_at(target_dir, leaf_name, target_fd)
                    if ex_sha != expected_sha or ex_size != expected_size:
                        alt_name = f"{leaf_name}.displaced"
                        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
                        if hasattr(os, "O_BINARY"):
                            flags |= os.O_BINARY
                        if hasattr(os, "O_NOFOLLOW"):
                            flags |= os.O_NOFOLLOW
                        fd = _open_at(target_dir, alt_name, flags, 0o600, target_fd)
                        try:
                            if is_posix():
                                os.fchmod(fd, 0o600)
                            for chunk in chunks:
                                view = memoryview(chunk)
                                while view:
                                    n = os.write(fd, view)
                                    view = view[n:]
                            os.fsync(fd)
                        except Exception:
                            os.close(fd)
                            try:
                                _unlink_at(target_dir, alt_name, target_fd)
                            except OSError:
                                pass
                            raise
                        os.close(fd)
                        if opened_sub_fd is not None:
                            os.fsync(opened_sub_fd)
                else:
                    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
                    if hasattr(os, "O_BINARY"):
                        flags |= os.O_BINARY
                    if hasattr(os, "O_NOFOLLOW"):
                        flags |= os.O_NOFOLLOW
                    fd = _open_at(target_dir, leaf_name, flags, 0o600, target_fd)
                    try:
                        if is_posix():
                            os.fchmod(fd, 0o600)
                        hasher = hashlib.sha256()
                        written = 0
                        while written < expected_size:
                            chunk = inp.read(min(CHUNK_SIZE, expected_size - written))
                            if not chunk:
                                raise RuntimeError(f"增量移出流提前截断：{name}")
                            hasher.update(chunk)
                            view = memoryview(chunk)
                            while view:
                                n = os.write(fd, view)
                                view = view[n:]
                            written += len(chunk)
                        if hasher.hexdigest() != expected_sha:
                            raise RuntimeError(f"增量移出流 SHA-256 校验不一致：{name}")
                        os.fsync(fd)
                    except Exception:
                        os.close(fd)
                        try:
                            _unlink_at(target_dir, leaf_name, target_fd)
                        except OSError:
                            pass
                        raise
                    os.close(fd)
                    if opened_sub_fd is not None:
                        os.fsync(opened_sub_fd)

                archived.append({"name": name, "size": expected_size, "sha256": expected_sha})
            finally:
                if opened_sub_fd is not None:
                    os.close(opened_sub_fd)
        if dir_fd is not None:
            os.fsync(dir_fd)
    finally:
        if dir_fd is not None:
            os.close(dir_fd)
    print(json.dumps({"files": archived, "emptyCapDirs": empty_cap_dirs}, ensure_ascii=False))


def cmd_commit_unlisted(args):
    src_dir, group, uid_spec, deny_writers_raw = args[0:4]
    plan_raw = sys.stdin.read()
    plan = json.loads(plan_raw) if plan_raw.strip() else {}
    files = plan.get("files", [])
    empty_cap_dirs = plan.get("emptyCapDirs", [])
    if not files and not empty_cap_dirs:
        print(json.dumps({"evicted": [], "removedDirs": []}))
        return

    expected_uids = parse_uid_set(uid_spec)
    deny_writers = deny_writers_raw == "1"
    dir_uid = (0 if (deny_writers and expected_uids and 0 in expected_uids) else (min(expected_uids) if expected_uids else None))
    root_fd = open_dir_nofollow(src_dir, expected_uid=dir_uid, deny_other_writers=deny_writers)
    evicted = []
    removed_dirs = []
    try:
        for item in files:
            name = item["name"]
            expected_size = item["size"]
            expected_sha = item["sha256"]
            sub_dir_name = None
            leaf_name = name
            if "/" in name:
                parts = name.split("/")
                if group != "data" or len(parts) != 2 or not is_allowed_data_subfile(parts[0], parts[1], allow_transient=False):
                    raise RuntimeError(f"拒绝移除未在白名单内的子目录文件：{name}")
                sub_dir_name, leaf_name = parts[0], parts[1]
            sub_fd = None
            target_dir = src_dir
            target_fd = root_fd
            try:
                if sub_dir_name is not None:
                    sub_fd = open_subdir_nofollow(src_dir, sub_dir_name, root_fd, expected_uid=dir_uid)
                    target_dir = os.path.join(src_dir, sub_dir_name)
                    target_fd = sub_fd
                st_cur = _lstat_at(target_dir, leaf_name, target_fd)
                if is_symlink_or_reparse(st_cur) or not stat.S_ISREG(st_cur.st_mode):
                    raise RuntimeError(f"待移出路径不是普通文件：{os.path.join(target_dir, leaf_name)}")
                if is_posix() and expected_uids is not None and st_cur.st_uid not in expected_uids:
                    raise RuntimeError(f"待移出文件属主不符：{os.path.join(target_dir, leaf_name)}")
                actual_sha, actual_size = _sha256_at(target_dir, leaf_name, target_fd)
                if actual_sha != expected_sha or actual_size != expected_size:
                    raise RuntimeError(f"待移出文件在保底校验后发生变化，已中止移除：{name}")
                _unlink_at(target_dir, leaf_name, target_fd)
                if target_fd is not None:
                    os.fsync(target_fd)
                evicted.append(name)
            finally:
                if sub_fd is not None:
                    os.close(sub_fd)

        if group == "data":
            for cap_dir in empty_cap_dirs:
                if not isinstance(cap_dir, str) or not CAP_DISPUTE_DIR_RE.match(cap_dir):
                    continue
                try:
                    st_sub = _lstat_at(src_dir, cap_dir, root_fd)
                except FileNotFoundError:
                    continue
                if is_symlink_or_reparse(st_sub) or not stat.S_ISDIR(st_sub.st_mode):
                    continue
                try:
                    if root_fd is not None:
                        os.rmdir(cap_dir, dir_fd=root_fd)
                    else:
                        os.rmdir(os.path.join(src_dir, cap_dir))
                    removed_dirs.append(cap_dir)
                except OSError:
                    pass

        if root_fd is not None:
            os.fsync(root_fd)
    finally:
        if root_fd is not None:
            os.close(root_fd)
    print(json.dumps({"evicted": evicted, "removedDirs": removed_dirs}, ensure_ascii=False))


def cmd_clean_revocable(args):
    data_dir, dir_uid_spec = args[0:2]
    expected_dir_uid = None if dir_uid_spec in ("any", "") else int(dir_uid_spec)
    dir_fd = open_dir_nofollow(data_dir, expected_uid=expected_dir_uid, deny_other_writers=False)
    removed = []
    try:
        for name in sorted(EXCLUDED_REVOCABLE):
            try:
                st_item = _lstat_at(data_dir, name, dir_fd)
            except FileNotFoundError:
                continue
            if is_symlink_or_reparse(st_item) or not stat.S_ISREG(st_item.st_mode):
                raise RuntimeError(f"可吊销凭据路径为符号链接或非普通文件，已拒绝清理：{os.path.join(data_dir, name)}")
            _unlink_at(data_dir, name, dir_fd)
            removed.append(name)
        if dir_fd is not None:
            os.fsync(dir_fd)
    finally:
        if dir_fd is not None:
            os.close(dir_fd)
    print(json.dumps({"removed": removed}))


def main():
    if len(sys.argv) < 2:
        raise RuntimeError("缺少子命令")
    cmd = sys.argv[1]
    rest = sys.argv[2:]
    if cmd == "verify-and-extract":
        cmd_verify_and_extract(rest)
    elif cmd == "materialize-drill":
        cmd_materialize_drill(rest)
    elif cmd == "verify-sqlite":
        cmd_verify_sqlite(rest)
    elif cmd == "export-live-dir":
        cmd_export_live_dir(rest)
    elif cmd == "receive-live-dir":
        cmd_receive_live_dir(rest)
    elif cmd == "stream-verified-file":
        cmd_stream_verified_file(rest)
    elif cmd == "install-file":
        cmd_install_file(rest)
    elif cmd == "build-keep-spec":
        cmd_build_keep_spec(rest)
    elif cmd == "export-unlisted":
        cmd_export_unlisted(rest)
    elif cmd == "archive-unlisted":
        cmd_archive_unlisted(rest)
    elif cmd == "commit-unlisted":
        cmd_commit_unlisted(rest)
    elif cmd == "clean-revocable":
        cmd_clean_revocable(rest)
    else:
        raise RuntimeError(f"未知子命令：{cmd}")


if __name__ == "__main__":
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8")
    try:
        main()
    except Exception as exc:
        sys.stderr.write(f"[tp-restore-py] {exc}\n")
        sys.exit(1)
TP_RESTORE_PY

run_py() {
  (cd / && env -i PATH="$CLEAN_PATH" "$PYTHON_BIN" -I -B "$helper_py" "$@" 8<&- 9<&-)
}

check_no_overlap_with_prod() {
  local target=$1 label=$2 target_real protected protected_real
  [[ "$target" == /* && "$target" != / && "$target" != *//* && "$target/" != */./* && "$target/" != */../* ]] || \
    fail "${label}须为规范绝对路径且不能为根目录：$target"
  [[ ! -L "$target" ]] || fail "${label}不能是符号链接：$target"
  target_real=$(realpath -m -- "$target") || fail "无法解析${label}：$target"
  for protected in "$APP_DIR" "$CONF_DIR" "$DEX_CONF_DIR" "$DATA_DIR" "$DEX_STATE" "$MARKET_STATE" "$IMPORT_DIR" "$UPDATE_DIR" /etc /var/lib /opt /usr; do
    protected_real=$(realpath -m -- "$protected") || fail "无法解析受保护目录：$protected"
    if [[ "$target_real" == "$protected_real" || "$protected_real" == "$target_real/"* ]]; then
      fail "${label} $target 不得与生产或系统目录 $protected 重叠"
    fi
    if [[ "$protected" != /etc && "$protected" != /var/lib && "$protected" != /opt && "$protected" != /usr && "$target_real" == "$protected_real/"* ]]; then
      fail "${label} $target 不得位于生产目录 $protected 内部"
    fi
  done
}

# Step 1 (all modes): verify outer SHA-256, safe tar structure, inner SHA256SUMS, manifest, and SQLite integrity
extract_dir="$work_dir/verified"
DRILL_FAIL_REASON='verify_failed'
verify_json=$(run_py verify-and-extract "$ARCHIVE" "$SHA_FILE" "$extract_dir") || fail '归档校验或 SQLite 完整性检查未通过'
verify_json_file="$work_dir/verify.json"
install -m 600 /dev/null "$verify_json_file"
printf '%s\n' "$verify_json" >"$verify_json_file"

IFS=$'\t' read -r backup_id entry_count sqlite_count bundle_dir platform_version < <("$PYTHON_BIN" -I -B - "$verify_json_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    d = json.load(fh)
ver = str(d.get("platformVersion", "unknown")).strip().split()
ver_tok = ver[0] if ver else "unknown"
print(f"{d['backupId']}\t{d['entryCount']}\t{len(d['sqliteChecks'])}\t{d['bundleDir']}\t{ver_tok}")
PY
)
DRILL_BACKUP_ID=$backup_id
DRILL_VERSION=$platform_version

if [[ "$MODE" == dry-run ]]; then
  DRILL_STATUS_RECORDED=1
  record_drill_status 1 0 '' "$backup_id" "$platform_version" "$sqlite_count" || true
  log "校验通过（dry-run，未触碰任何生产目录）：$backup_id（共 $entry_count 项，已通过 $sqlite_count 个 SQLite 完整性校验）"
  printf '%s\n' "$verify_json"
  print_guide
  exit 0
fi

if [[ "$MODE" == drill ]]; then
  DRILL_FAIL_REASON='drill_target_invalid'
  check_no_overlap_with_prod "$DRILL_DIR" '隔离演练目录'
  DRILL_FAIL_REASON='drill_materialize_failed'
  drill_json=$(run_py materialize-drill "$bundle_dir" "$DRILL_DIR") || fail "隔离恢复演练落盘失败：$DRILL_DIR"
  sync "$DRILL_DIR" || true
  DRILL_STATUS_RECORDED=1
  record_drill_status 1 0 '' "$backup_id" "$platform_version" "$sqlite_count" || true
  log "隔离恢复演练通过（未触碰任何生产目录）：$DRILL_DIR（报告：$DRILL_DIR/drill-report.json）"
  printf '%s\n' "$drill_json"
  exit 0
fi

# ---- Controlled Production Restore (--apply --confirm-restore) ----
acquire_restore_locks() {
  local install_lock="$APP_DIR/.install.lock"
  local check_install=0 lock_dir='' archive_parent='' backup_lock=''

  [[ ! -L "$APP_DIR" ]] || fail "程序目录不能是符号链接：$APP_DIR"
  if [[ -d "$APP_DIR" ]]; then
    if [[ "$TEST_MODE" != 1 ]]; then
      if [[ "$(stat -c %u -- "$APP_DIR")" != 0 ]] || ! mode_denies_other_writers "$APP_DIR"; then
        fail "程序目录 $APP_DIR 须由 root 所有且组和其他人不可写"
      fi
      check_install=1
    elif [[ "$(stat -c %u -- "$APP_DIR")" == "$(id -u)" ]]; then
      check_install=1
    fi
  fi

  if ((check_install)); then
    [[ ! -L "$install_lock" ]] || fail "安装锁文件不能是符号链接：$install_lock"
    if [[ ! -e "$install_lock" && -w "$APP_DIR" ]]; then
      (umask 077; : >>"$install_lock") 2>/dev/null || true
    fi
    if [[ -e "$install_lock" || -L "$install_lock" ]]; then
      check_trusted_root_file "$install_lock" '安装锁文件' || fail "安装锁文件未通过安全校验：$install_lock"
      exec 8<"$install_lock" || fail "无法打开安装锁文件：$install_lock"
      if ! flock -n 8; then
        exec 8<&-
        fail "检测到安装或配置导入进程正在运行（锁冲突：$install_lock），已拒绝执行恢复"
      fi
      INSTALL_LOCK_HELD=1
    fi
  fi

  archive_parent=$(dirname -- "$(realpath -m -- "$ARCHIVE")")
  if [[ -n "$BACKUP_DIR" ]]; then
    lock_dir=$BACKUP_DIR
  elif [[ -e "$archive_parent/.backup.lock" || -L "$archive_parent/.backup.lock" ]]; then
    lock_dir=$archive_parent
  elif [[ "$TEST_MODE" != 1 && ( -d /var/backups/trading-platform || -L /var/backups/trading-platform ) ]]; then
    lock_dir=/var/backups/trading-platform
  elif [[ -d "$archive_parent" && ! -L "$archive_parent" && "$(stat -c %u -- "$archive_parent")" == "$(id -u)" ]] && mode_is_private "$archive_parent"; then
    lock_dir=$archive_parent
  fi

  if [[ -n "$lock_dir" ]]; then
    [[ ! -L "$lock_dir" && -d "$lock_dir" ]] || fail "备份目录不是普通目录或为符号链接：$lock_dir"
    [[ "$(stat -c %u -- "$lock_dir")" == "$(id -u)" ]] || fail "备份目录须由当前管理账户所有：$lock_dir"
    mode_is_private "$lock_dir" || fail "备份目录权限过宽（须 0700，禁止组和其他人访问）：$lock_dir"
    backup_lock="$lock_dir/.backup.lock"
    [[ ! -L "$backup_lock" ]] || fail "备份锁文件不能是符号链接：$backup_lock"
    if [[ ! -e "$backup_lock" && -w "$lock_dir" ]]; then
      (umask 077; : >>"$backup_lock") || fail "无法创建备份锁文件：$backup_lock"
    fi
    if [[ -e "$backup_lock" || -L "$backup_lock" ]]; then
      check_private_root_file "$backup_lock" '备份锁文件' || fail "备份锁文件未通过安全校验：$backup_lock"
      exec 9<"$backup_lock" || fail "无法打开备份锁文件：$backup_lock"
      if ! flock -n 9; then
        exec 9<&-
        if ((INSTALL_LOCK_HELD)); then
          flock -u 8 2>/dev/null || true
          exec 8<&-
          INSTALL_LOCK_HELD=0
        fi
        fail "检测到另一个备份或恢复进程正在运行（锁冲突：$backup_lock），已拒绝执行恢复"
      fi
      BACKUP_LOCK_HELD=1
    fi
  fi
}

acquire_restore_locks

PLATFORM_UNITS=(
  "$SERVICE-backup.timer"
  "$SERVICE-backup.service"
  "$SERVICE-crowdsec.timer"
  "$SERVICE-crowdsec.service"
  "$SERVICE-update.path"
  "$SERVICE-update.service"
  "$SERVICE-import.path"
  "$SERVICE-import.service"
  "$SERVICE-control.service"
  "$SERVICE-dex.service"
  "$SERVICE-market.service"
  "$SERVICE.service"
)

ensure_services_stopped() {
  [[ "$TEST_MODE" != 1 ]] || return 0
  command -v systemctl >/dev/null || fail '缺少 systemctl，无法核实平台服务是否已停止'
  local unit load active pid running=()
  for unit in "${PLATFORM_UNITS[@]}"; do
    load=$(systemctl show -p LoadState --value "$unit" 2>/dev/null || true)
    [[ "$load" == loaded ]] || continue
    active=$(systemctl show -p ActiveState --value "$unit" 2>/dev/null || true)
    pid=$(systemctl show -p MainPID --value "$unit" 2>/dev/null || echo 0)
    if [[ "$active" != inactive && "$active" != failed ]] || [[ "$pid" =~ ^[1-9][0-9]*$ ]]; then
      if ((STOP_SERVICES)); then
        log "正在停止 $unit ..."
        systemctl stop "$unit" || fail "停止 $unit 失败，已中止正式恢复"
        active=$(systemctl show -p ActiveState --value "$unit" 2>/dev/null || true)
        pid=$(systemctl show -p MainPID --value "$unit" 2>/dev/null || echo 0)
        if [[ ( "$active" != inactive && "$active" != failed ) || "$pid" =~ ^[1-9][0-9]*$ ]]; then
          fail "未能确认 $unit 已完全停止（ActiveState=${active:-未知}，MainPID=${pid:-未知}）"
        fi
      else
        running+=("$unit($active,pid=$pid)")
      fi
    fi
  done
  if ((${#running[@]} > 0)); then
    fail "检测到仍有平台服务运行：${running[*]}。请先停服或显式追加 --stop-services 后重试。"
  fi
}

ensure_services_stopped

# Pre-restore live snapshot (0700 root:root) before modifying any production file
if [[ -z "$PRE_RESTORE_DIR" ]]; then
  archive_dir=$(dirname -- "$(realpath -m -- "$ARCHIVE")")
  base_pre_dir="$archive_dir/pre-restore-$(date -u +%Y%m%dT%H%M%SZ)"
  PRE_RESTORE_DIR="$base_pre_dir"
  pre_seq=1
  while [[ -e "$PRE_RESTORE_DIR" || -L "$PRE_RESTORE_DIR" ]]; do
    PRE_RESTORE_DIR="${base_pre_dir}-${pre_seq}"
    pre_seq=$((pre_seq + 1))
  done
fi
check_no_overlap_with_prod "$PRE_RESTORE_DIR" '恢复前现场备份目录'
[[ ! -e "$PRE_RESTORE_DIR" ]] || fail "恢复前现场备份目录已存在，请指定新目录：$PRE_RESTORE_DIR"
install -d -m 700 -- "$PRE_RESTORE_DIR" || fail "无法创建恢复前现场备份目录：$PRE_RESTORE_DIR"

resolve_uid() {
  if [[ "$TEST_MODE" == 1 ]]; then
    id -u
  elif id -u "$1" >/dev/null 2>&1; then
    id -u "$1"
  else
    printf ''
  fi
}

resolve_gid() {
  if [[ "$TEST_MODE" == 1 ]]; then
    id -g
  elif id -g "$1" >/dev/null 2>&1; then
    id -g "$1"
  else
    printf ''
  fi
}

service_uid=$(resolve_uid "$SERVICE_USER")
service_gid=$(resolve_gid "$SERVICE_USER")
dex_uid=$(resolve_uid "$DEX_USER")
dex_gid=$(resolve_gid "$DEX_USER")
market_uid=$(resolve_uid "$MARKET_USER")
market_gid=$(resolve_gid "$MARKET_USER")

# Runs restore_helper.py as the given service account without exposing root-private work_dir.
# Pass stdin_mode=pipe when the caller pipes payload data on stdin (passes helper_py via inherited fd 3),
# or stdin_mode=file when stdin is unused (redirects helper_py onto fd 0).
run_py_as_owner() {
  local owner_user=$1 owner_uid=$2 owner_gid=$3 stdin_mode=$4
  shift 4
  local fd_boot='import os; h = os.fdopen(3, encoding="utf-8"); src = h.read(); h.close(); exec(compile(src, "restore_helper.py", "exec"), {"__name__": "__main__"})'
  if [[ "$TEST_MODE" == 1 ]]; then
    if [[ "$stdin_mode" == pipe ]]; then
      (cd / && env -i PATH="$PATH" "$PYTHON_BIN" -I -B -c "$fd_boot" "$@" 8<&- 9<&-) 3<"$helper_py"
    else
      (cd / && env -i PATH="$PATH" "$PYTHON_BIN" -I -B - "$@" <"$helper_py" 8<&- 9<&-)
    fi
    return
  fi
  if [[ "$stdin_mode" == pipe ]]; then
    if command -v setpriv >/dev/null; then
      (cd / && env -i PATH="$CLEAN_PATH" setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups --no-new-privs -- "$PYTHON_BIN" -I -B -c "$fd_boot" "$@" 8<&- 9<&-) 3<"$helper_py"
    else
      (cd / && env -i PATH="$CLEAN_PATH" runuser -u "$owner_user" -- "$PYTHON_BIN" -I -B -c "$fd_boot" "$@" 8<&- 9<&-) 3<"$helper_py"
    fi
  else
    if command -v setpriv >/dev/null; then
      (cd / && env -i PATH="$CLEAN_PATH" setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups --no-new-privs -- "$PYTHON_BIN" -I -B - "$@" <"$helper_py" 8<&- 9<&-)
    else
      (cd / && env -i PATH="$CLEAN_PATH" runuser -u "$owner_user" -- "$PYTHON_BIN" -I -B - "$@" <"$helper_py" 8<&- 9<&-)
    fi
  fi
}

snapshot_live_dir() {
  local group=$1 src=$2 owner_user=$3 owner_uid=$4 owner_gid=$5 dst uid_spec deny_writers=0
  dst="$PRE_RESTORE_DIR/$group"
  [[ -e "$src" || -L "$src" ]] || return 0
  [[ ! -L "$src" && -d "$src" ]] || fail "生产目录不能是符号链接：$src"
  if [[ "$group" == conf ]]; then
    deny_writers=1
    if [[ "$TEST_MODE" == 1 ]]; then uid_spec=$(id -u); else uid_spec="0${service_uid:+,$service_uid}"; fi
    run_py export-live-dir "$src" "$uid_spec" "$deny_writers" | run_py receive-live-dir "$dst" >/dev/null || \
      fail "备份当前生产配置现场失败：$src"
  elif [[ "$group" == dex-conf ]]; then
    deny_writers=1
    if [[ "$TEST_MODE" == 1 ]]; then uid_spec=$(id -u); else uid_spec='0'; fi
    run_py export-live-dir "$src" "$uid_spec" "$deny_writers" | run_py receive-live-dir "$dst" >/dev/null || \
      fail "备份当前 DEX 配置现场失败：$src"
  else
    [[ -n "$owner_uid" && -n "$owner_gid" ]] || fail "生产目录 $src 存在，但对应的系统账户 $owner_user 不存在"
    uid_spec=$owner_uid
    local include_subdirs=0
    if [[ "$group" == data ]]; then include_subdirs=1; fi
    run_py_as_owner "$owner_user" "$owner_uid" "$owner_gid" file export-live-dir "$src" "$uid_spec" 0 "$include_subdirs" \
      | run_py receive-live-dir "$dst" >/dev/null || fail "备份当前生产数据现场失败：$src"
  fi
}

snapshot_live_dir conf "$CONF_DIR" root 0 0
snapshot_live_dir dex-conf "$DEX_CONF_DIR" root 0 0
snapshot_live_dir data "$DATA_DIR" "$SERVICE_USER" "$service_uid" "$service_gid"
snapshot_live_dir dex-state "$DEX_STATE" "$DEX_USER" "$dex_uid" "$dex_gid"
snapshot_live_dir market-state "$MARKET_STATE" "$MARKET_USER" "$market_uid" "$market_gid"
sync "$PRE_RESTORE_DIR" || fail "同步恢复前现场目录失败：$PRE_RESTORE_DIR"
log "已保留恢复前生产现场：$PRE_RESTORE_DIR"

ensure_prod_dir() {
  local dir=$1 mode=$2 owner=$3 group=$4 expected_uid=''
  [[ ! -L "$dir" ]] || fail "目标生产目录不能是符号链接：$dir"
  if [[ -d "$dir" ]]; then
    if [[ "$TEST_MODE" != 1 ]]; then
      expected_uid=$(id -u "$owner") || fail "缺少系统账户：$owner"
      [[ "$(stat -c %u -- "$dir")" == "$expected_uid" ]] || fail "已有目标生产目录 $dir 属主不是 $owner，已拒绝接管（现场保留在 $PRE_RESTORE_DIR）"
    fi
    return 0
  fi
  if [[ "$TEST_MODE" == 1 ]]; then
    install -d -m "$mode" -- "$dir" || fail "无法准备目录：$dir"
  else
    install -d -m "$mode" -o "$owner" -g "$group" -- "$dir" || fail "无法准备目录：$dir"
  fi
}

apply_entries_tsv="$work_dir/apply-entries.tsv"
install -m 600 /dev/null "$apply_entries_tsv"
"$PYTHON_BIN" -I -B - "$bundle_dir/manifest.json" "$apply_entries_tsv" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    manifest = json.load(fh)
with open(sys.argv[2], "w", encoding="utf-8") as fh:
    for e in sorted(manifest["entries"], key=lambda x: x["path"]):
        tables = "" if e.get("tableCount") is None else str(e["tableCount"])
        fh.write(f"{e['path']}\t{e['group']}\t{e['name']}\t{e['kind']}\t{e['ownerRole']}\t{tables}\n")
PY

role_uid_gid() {
  case "$1" in
    root) printf '0\t0' ;;
    service) [[ -n "$service_uid" && -n "$service_gid" ]] || fail "缺少系统账户：$SERVICE_USER"; printf '%s\t%s' "$service_uid" "$service_gid" ;;
    dex) [[ -n "$dex_uid" && -n "$dex_gid" ]] || fail "缺少系统账户：$DEX_USER"; printf '%s\t%s' "$dex_uid" "$dex_gid" ;;
    market) [[ -n "$market_uid" && -n "$market_gid" ]] || fail "缺少系统账户：$MARKET_USER"; printf '%s\t%s' "$market_uid" "$market_gid" ;;
    *) fail "未知文件归属角色：$1" ;;
  esac
}

group_target_dir() {
  local grp
  case "$1" in
    conf) ensure_prod_dir "$CONF_DIR" 750 root "$SERVICE_USER"; printf '%s' "$CONF_DIR" ;;
    dex-conf) ensure_prod_dir "$DEX_CONF_DIR" 755 root root; printf '%s' "$DEX_CONF_DIR" ;;
    data) ensure_prod_dir "$DATA_DIR" 700 "$SERVICE_USER" "$SERVICE_USER"; printf '%s' "$DATA_DIR" ;;
    dex-state)
      grp=$DEX_USER
      if [[ "$TEST_MODE" != 1 ]] && getent group "$DEX_IPC_GROUP" >/dev/null 2>&1; then grp=$DEX_IPC_GROUP; fi
      ensure_prod_dir "$DEX_STATE" 700 "$DEX_USER" "$grp"
      printf '%s' "$DEX_STATE"
      ;;
    market-state)
      grp=$MARKET_USER
      if [[ "$TEST_MODE" != 1 ]] && getent group "$MARKET_IPC_GROUP" >/dev/null 2>&1; then grp=$MARKET_IPC_GROUP; fi
      ensure_prod_dir "$MARKET_STATE" 700 "$MARKET_USER" "$grp"
      printf '%s' "$MARKET_STATE"
      ;;
    *) fail "未知目标分组：$1" ;;
  esac
}

verify_restored_sqlite() {
  local owner_role=$1 db_path=$2 expected_tables=$3 user uid gid
  if [[ "$TEST_MODE" == 1 ]]; then
    run_py verify-sqlite "$db_path" "$expected_tables" >/dev/null
    return
  fi
  case "$owner_role" in
    service) user=$SERVICE_USER uid=$service_uid gid=$service_gid ;;
    dex) user=$DEX_USER uid=$dex_uid gid=$dex_gid ;;
    market) user=$MARKET_USER uid=$market_uid gid=$market_gid ;;
    *) user=root uid=0 gid=0 ;;
  esac
  [[ -n "$uid" && -n "$gid" ]] || return 1
  run_py_as_owner "$user" "$uid" "$gid" file verify-sqlite "$db_path" "$expected_tables" >/dev/null
}

restored_sqlite_list="$work_dir/restored-sqlites.tsv"
install -m 600 /dev/null "$restored_sqlite_list"
touched_dirs=()

while IFS=$'\t' read -r rel group name kind owner_role table_count; do
  [[ -n "$rel" ]] || continue
  dest_dir=$(group_target_dir "$group")
  src_file="$bundle_dir/$rel"
  is_sqlite=0
  if [[ "$kind" == sqlite ]]; then is_sqlite=1; fi

  if [[ "$group" == conf || "$group" == dex-conf ]]; then
    dir_uid_arg='0'
    t_uid=''
    t_gid=''
    if [[ "$TEST_MODE" == 1 ]]; then
      dir_uid_arg=$(id -u)
    else
      t_pair=$(role_uid_gid "$owner_role") || fail "缺少系统账户：$owner_role（现场保留在 $PRE_RESTORE_DIR）"
      IFS=$'\t' read -r t_uid t_gid <<<"$t_pair"
    fi
    run_py stream-verified-file "$src_file" \
      | run_py install-file "$dest_dir" "$name" "$is_sqlite" "$dir_uid_arg" 1 "$t_uid" "$t_gid" >/dev/null || \
      fail "原子恢复配置文件失败：$dest_dir/$name（现场保留在 $PRE_RESTORE_DIR）"
  else
    case "$group" in
      data) g_user=$SERVICE_USER g_uid=$service_uid g_gid=$service_gid ;;
      dex-state) g_user=$DEX_USER g_uid=$dex_uid g_gid=$dex_gid ;;
      market-state) g_user=$MARKET_USER g_uid=$market_uid g_gid=$market_gid ;;
      *) fail "未知数据分组：$group" ;;
    esac
    [[ -n "$g_uid" && -n "$g_gid" ]] || fail "缺少系统账户：$g_user（现场保留在 $PRE_RESTORE_DIR）"
    run_py stream-verified-file "$src_file" \
      | run_py_as_owner "$g_user" "$g_uid" "$g_gid" pipe install-file "$dest_dir" "$name" "$is_sqlite" "$g_uid" 0 >/dev/null || \
      fail "原子恢复数据文件失败：$dest_dir/$name（现场保留在 $PRE_RESTORE_DIR）"
  fi
  if ((is_sqlite)); then
    printf '%s\t%s\t%s\n' "$owner_role" "$dest_dir/$name" "$table_count" >>"$restored_sqlite_list"
  fi
  touched_dirs+=("$dest_dir")
done <"$apply_entries_tsv"

# Displace managed-pattern files not present in manifest.json into PRE_RESTORE_DIR (never destroy without archiving)
evict_unlisted_group() {
  local group=$1 src=$2 owner_user=$3 owner_uid=$4 owner_gid=$5
  local dst="$PRE_RESTORE_DIR/$group" uid_spec='' deny_writers=0
  local keep_spec_file="$work_dir/keep-$group.json"
  local plan_file="$work_dir/evict-plan-$group.json"
  [[ -e "$src" || -L "$src" ]] || return 0
  [[ ! -L "$src" && -d "$src" ]] || fail "目标生产目录不能是符号链接：$src（现场保留在 $PRE_RESTORE_DIR）"

  install -m 600 /dev/null "$keep_spec_file"
  install -m 600 /dev/null "$plan_file"
  run_py build-keep-spec "$bundle_dir/manifest.json" "$group" "$PRE_RESTORE_DIR/conf/config.json" "$CONF_DIR" >"$keep_spec_file" || \
    fail "生成恢复白名单集合失败：$group（现场保留在 $PRE_RESTORE_DIR）"

  if [[ "$group" == conf ]]; then
    deny_writers=1
    if [[ "$TEST_MODE" == 1 ]]; then uid_spec=$(id -u); else uid_spec="0${service_uid:+,$service_uid}"; fi
    run_py export-unlisted "$src" "$group" "$uid_spec" "$deny_writers" <"$keep_spec_file" \
      | run_py archive-unlisted "$dst" >"$plan_file" || \
      fail "归档配置目录增量受管文件至保底目录失败：$src（现场保留在 $PRE_RESTORE_DIR）"
    run_py commit-unlisted "$src" "$group" "$uid_spec" "$deny_writers" <"$plan_file" >/dev/null || \
      fail "移出配置目录增量受管文件失败：$src（现场保留在 $PRE_RESTORE_DIR）"
  elif [[ "$group" == dex-conf ]]; then
    deny_writers=1
    if [[ "$TEST_MODE" == 1 ]]; then uid_spec=$(id -u); else uid_spec='0'; fi
    run_py export-unlisted "$src" "$group" "$uid_spec" "$deny_writers" <"$keep_spec_file" \
      | run_py archive-unlisted "$dst" >"$plan_file" || \
      fail "归档 DEX 配置增量受管文件至保底目录失败：$src（现场保留在 $PRE_RESTORE_DIR）"
    run_py commit-unlisted "$src" "$group" "$uid_spec" "$deny_writers" <"$plan_file" >/dev/null || \
      fail "移出 DEX 配置增量受管文件失败：$src（现场保留在 $PRE_RESTORE_DIR）"
  else
    [[ -n "$owner_uid" && -n "$owner_gid" ]] || fail "缺少系统账户：$owner_user（现场保留在 $PRE_RESTORE_DIR）"
    uid_spec=$owner_uid
    run_py_as_owner "$owner_user" "$owner_uid" "$owner_gid" pipe export-unlisted "$src" "$group" "$uid_spec" 0 <"$keep_spec_file" \
      | run_py archive-unlisted "$dst" >"$plan_file" || \
      fail "归档数据目录增量受管文件至保底目录失败：$src（现场保留在 $PRE_RESTORE_DIR）"
    run_py_as_owner "$owner_user" "$owner_uid" "$owner_gid" pipe commit-unlisted "$src" "$group" "$uid_spec" 0 <"$plan_file" >/dev/null || \
      fail "移出数据目录增量受管文件失败：$src（现场保留在 $PRE_RESTORE_DIR）"
  fi
  touched_dirs+=("$src")
}

evict_unlisted_group conf "$CONF_DIR" root 0 0
evict_unlisted_group dex-conf "$DEX_CONF_DIR" root 0 0
evict_unlisted_group data "$DATA_DIR" "$SERVICE_USER" "$service_uid" "$service_gid"
evict_unlisted_group dex-state "$DEX_STATE" "$DEX_USER" "$dex_uid" "$dex_gid"
evict_unlisted_group market-state "$MARKET_STATE" "$MARKET_USER" "$market_uid" "$market_gid"
sync "$PRE_RESTORE_DIR" || fail "同步保底目录失败：$PRE_RESTORE_DIR"

# L207 safeguard: clear all 4 stale revocable session/token files as SERVICE_USER (dir_fd + O_NOFOLLOW)
if [[ -d "$DATA_DIR" && ! -L "$DATA_DIR" ]]; then
  [[ -n "$service_uid" && -n "$service_gid" ]] || fail "缺少系统账户：$SERVICE_USER"
  run_py_as_owner "$SERVICE_USER" "$service_uid" "$service_gid" file clean-revocable "$DATA_DIR" "$service_uid" >/dev/null || \
    fail "清理旧会话/令牌文件失败：$DATA_DIR（现场保留在 $PRE_RESTORE_DIR）"
  touched_dirs+=("$DATA_DIR")
fi

for dir in "${touched_dirs[@]}"; do
  sync "$dir" || fail "同步目录失败：$dir"
done

# Post-restore SQLite integrity verification under each directory's owner UID
while IFS=$'\t' read -r owner_role db_path table_count; do
  [[ -n "$db_path" ]] || continue
  verify_restored_sqlite "$owner_role" "$db_path" "$table_count" || \
    fail "恢复后 SQLite 复验未通过：$db_path（恢复前现场保留在 $PRE_RESTORE_DIR）"
done <"$restored_sqlite_list"

log "受控生产恢复完成：$backup_id（共恢复 $entry_count 项，已复验 $sqlite_count 个 SQLite 库）"
log "恢复前生产现场已保留于：$PRE_RESTORE_DIR"
log "下一步：请核对配置后通过安装器或 systemctl 重新启动平台服务并检查 /api/ready。"
