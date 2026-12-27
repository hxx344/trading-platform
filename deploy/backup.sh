#!/usr/bin/env bash
# 统一交易平台：自动化灾备备份（R3，docs/backup.md）。
#
# 功能：
#   - 使用 SQLite Online Backup API（Python sqlite3.Connection.backup）做在线一致性快照，
#     自动合并 WAL 已提交页，不锁死或损坏运行中交易服务。
#   - 严格遵守 L063 / L201 / L207 / L211：
#       * 服务数据目录（/var/lib/trading-platform*）降权至各自目录属主执行快照与读取，
#         root 绝不按路径直接打开服务可写目录内文件，也不创建 root 属主的 -wal/-shm 旁路文件。
#       * 拒绝符号链接、硬链接（nlink != 1）、非普通文件及目录越界。
#       * 显式排除可吊销会话与只读令牌文件（read-token.json / http-session / access-url 等）。
#       * 所有暂存、归档与外部校验文件均强制 0700 / 0600 权限，原子落盘并 fsync。
#   - 生成内层 SHA256SUMS + manifest.json 与外层 .tar.gz.sha256 双层校验链。
#   - 新备份落盘校验后再按保留份数（默认 14）轮换旧备份；支持可选异地同步钩子（默认关闭）。
#
# 用法：
#   sudo bash deploy/backup.sh [选项]
#   选项：
#     --backup-dir <目录>        备份输出目录（默认 /var/backups/trading-platform）
#     --conf-dir <目录>          主配置目录（默认 /etc/trading-platform）
#     --dex-conf-dir <目录>      DEX 账户目录（默认 /etc/trading-platform-dex）
#     --data-dir <目录>          主数据目录（默认 /var/lib/trading-platform）
#     --dex-state-dir <目录>     DEX 状态目录（默认 /var/lib/trading-platform-dex）
#     --market-state-dir <目录>  行情状态目录（默认 /var/lib/trading-platform-market）
#     --app-dir <目录>           程序目录，用于读取当前版本号（默认 /opt/trading-platform）
#     --status-dir <目录>        脱敏状态只读交接目录（默认 <app-dir>/backup-status，0755 root:root）
#     --status-file <文件>       脱敏状态文件路径（默认 <status-dir>/status.json，0644 root:root）
#     --config <文件>            备份配置文件（指定时必须存在）
#     --optional-config <文件>   可选备份配置文件（不存在时使用默认参数；默认 /etc/trading-platform-backup/backup.conf）
#     --keep <份数>              本地保留最近份数（正整数，默认 14）
#     --exclude-dbs <列表>       逗号分隔的精确 SQLite 文件名排除表（如 ticks.sqlite）
#     --stamp <UTC时间戳>        指定备份时间戳 YYYYMMDDTHHMMSSZ（仅测试/排障用）
#     --no-remote                跳过异地同步钩子
#     --test-mode                测试模式（不要求 root、不降权、允许非 root 父目录）
#     -h, --help                 显示本帮助
set -euo pipefail
umask 077

SERVICE_USER=${TP_SERVICE_USER:-trading-platform}
DEX_USER=${TP_DEX_USER:-trading-platform-dex}
MARKET_USER=${TP_MARKET_USER:-trading-platform-market}
APP_DIR=${TP_APP_DIR:-/opt/trading-platform}
CONF_DIR=${TP_CONF_DIR:-/etc/trading-platform}
DEX_CONF_DIR=${TP_DEX_CONF_DIR:-/etc/trading-platform-dex}
DATA_DIR=${TP_DATA_DIR:-/var/lib/trading-platform}
DEX_STATE=${TP_DEX_STATE:-/var/lib/trading-platform-dex}
MARKET_STATE=${TP_MARKET_STATE:-/var/lib/trading-platform-market}
IMPORT_DIR=${TP_IMPORT_DIR:-/var/lib/trading-platform-import}
UPDATE_DIR=${TP_UPDATE_DIR:-/var/lib/trading-platform-update}
BACKUP_CONF=${TP_BACKUP_CONF:-/etc/trading-platform-backup/backup.conf}
BACKUP_CONF_EXPLICIT=0
BACKUP_DIR=${TP_BACKUP_DIR:-/var/backups/trading-platform}
BACKUP_KEEP=${TP_BACKUP_KEEP:-14}
EXCLUDE_DBS=${TP_BACKUP_EXCLUDE_DBS:-}
REMOTE_MODE=${TP_BACKUP_REMOTE_MODE:-off}
REMOTE_DEST=${TP_BACKUP_REMOTE_DEST:-}
RCLONE_CONFIG=${TP_BACKUP_RCLONE_CONFIG:-/etc/trading-platform-backup/rclone.conf}
RSYNC_SSH_KEY=${TP_BACKUP_RSYNC_SSH_KEY:-}
RSYNC_KNOWN_HOSTS=${TP_BACKUP_RSYNC_KNOWN_HOSTS:-/etc/trading-platform-backup/known_hosts}
REMOTE_TIMEOUT=${TP_BACKUP_REMOTE_TIMEOUT:-300}
WORK_TMPDIR=${TP_BACKUP_WORK_TMPDIR:-}
BACKUP_STATUS_DIR=${TP_BACKUP_STATUS_DIR:-}
BACKUP_STATUS_FILE=${TP_BACKUP_STATUS_FILE:-}
TEST_MODE=${TP_TEST_MODE:-0}
NO_REMOTE=0
STAMP_OVERRIDE=''

cli_backup_dir=''
cli_keep=''
cli_exclude_dbs=''
cli_exclude_set=0

STATUS_ARMED=0
LOCAL_STATUS_RECORDED=0
CURRENT_FAIL_REASON='local_backup_failed'
REMOTE_FAIL_REASON='remote_sync_failed'

log() { printf '[tp-backup] %s\n' "$*" 2>/dev/null || true; }
read_platform_version() {
  local token=''
  if [[ -f "$APP_DIR/current/VERSION" && ! -L "$APP_DIR/current/VERSION" ]]; then
    read -r token _ <"$APP_DIR/current/VERSION" 2>/dev/null || token=''
  fi
  if [[ "$token" =~ ^[A-Za-z0-9._-]{1,32}$ ]]; then
    printf '%s' "$token"
  else
    printf 'unknown'
  fi
}
status_path_safe() {
  local target_file=$1 target_dir dir_real app_real protected protected_real
  [[ "$target_file" == /* && "$target_file" != / && "$target_file" != *//* && "$target_file/" != */./* && "$target_file/" != */../* ]] || return 1
  target_dir=$(dirname -- "$target_file")
  [[ "$target_dir" == /* && "$target_dir" != / && ! -L "$target_dir" ]] || return 1
  dir_real=$(realpath -m -- "$target_dir") || return 1
  app_real=$(realpath -m -- "$APP_DIR") || return 1
  [[ "$dir_real" != / && "$dir_real" != "$app_real" ]] || return 1
  local conf_parent='' conf_parent_real=''
  if [[ -n "$BACKUP_CONF" && "$BACKUP_CONF" == /* ]]; then
    conf_parent=$(dirname -- "$BACKUP_CONF")
    conf_parent_real=$(realpath -m -- "$conf_parent") || return 1
    [[ "$dir_real" != "$conf_parent_real" ]] || return 1
    if (( ${BACKUP_CONF_EXPLICIT:-0} == 0 )) || [[ "$conf_parent_real" != /tmp && "$conf_parent_real" != /var/tmp && "$app_real" != "$conf_parent_real/"* ]]; then
      if [[ "$dir_real" == "$conf_parent_real/"* || "$conf_parent_real" == "$dir_real/"* ]]; then
        return 1
      fi
    fi
  fi
  for protected in "$DATA_DIR" "$DEX_STATE" "$MARKET_STATE" "$IMPORT_DIR" "$UPDATE_DIR" "$CONF_DIR" "$DEX_CONF_DIR" "$BACKUP_DIR" "${TP_BACKUP_CONF_DIR:-/etc/trading-platform-backup}" /etc/systemd/system; do
    [[ -n "$protected" && "$protected" == /* ]] || continue
    protected_real=$(realpath -m -- "$protected") || return 1
    if [[ "$dir_real" == "$protected_real" || "$dir_real" == "$protected_real/"* || "$protected_real" == "$dir_real/"* ]]; then
      return 1
    fi
  done
  return 0
}
write_status_file() {
  local stage=$1 ok_raw=$2 exit_code=$3 ver=$4 bid=$5 reason_code=$6 extra_json=$7
  [[ -n "${PYTHON_BIN:-}" && -n "${BACKUP_STATUS_FILE:-}" ]] || return 0
  if ! status_path_safe "$BACKUP_STATUS_FILE"; then
    printf '[tp-backup] 警告：脱敏状态路径未通过安全边界校验，已跳过写入（不影响备份结果与退出码）\n' >&2 || true
    return 0
  fi
  if ! (cd / && env -i PATH="$CLEAN_PATH" "$PYTHON_BIN" -I -B - "$BACKUP_STATUS_FILE" "$stage" "$ok_raw" "$exit_code" "$ver" "$bid" "$reason_code" "$TEST_MODE" "$extra_json" 9>&- <<'TP_STATUS_PY'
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

ALLOWED_REASONS = {
    "local": frozenset({
        "config_invalid",
        "scan_failed",
        "snapshot_failed",
        "empty_backup",
        "pack_failed",
        "publish_failed",
        "rotate_failed",
        "stamp_taken",
        "local_backup_failed",
    }),
    "remote": frozenset({
        "remote_disabled",
        "remote_config_invalid",
        "remote_tool_missing",
        "remote_sync_failed",
    }),
    "drill": frozenset({
        "verify_failed",
        "drill_target_invalid",
        "drill_materialize_failed",
        "drill_failed",
    }),
}

FALLBACK_REASON = {
    "local": "local_backup_failed",
    "remote": "remote_sync_failed",
    "drill": "drill_failed",
}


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


def clean_reason(stage, val):
    if not isinstance(val, str) or not val:
        return FALLBACK_REASON[stage]
    return val if val in ALLOWED_REASONS[stage] else FALLBACK_REASON[stage]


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


def acquire_status_lock(status_dir, dir_fd):
    if not is_posix() or fcntl is None:
        return None
    lock_name = ".status.lock"
    flags = os.O_RDWR | os.O_CREAT
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = _open_at(status_dir, lock_name, flags, 0o600, dir_fd)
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


def sanitize_existing_section(name, sec):
    if not isinstance(sec, dict):
        return None
    if name == "local":
        ok = sec.get("ok")
        if not isinstance(ok, bool):
            return None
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
            "reason": None if ok else clean_reason("local", sec.get("reason")),
        }
    if name == "remote":
        enabled = sec.get("enabled")
        mode = sec.get("mode")
        if not isinstance(enabled, bool) or mode not in ("off", "rclone", "rsync"):
            return None
        ok = sec.get("ok") if isinstance(sec.get("ok"), bool) else None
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
            "reason": None if (not enabled or ok is True) else (clean_reason("remote", sec.get("reason")) if ok is False else None),
        }
    if name == "drill":
        ok = sec.get("ok")
        mode = sec.get("mode")
        if not isinstance(ok, bool) or mode not in ("dry-run", "drill"):
            return None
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
            "reason": None if ok else clean_reason("drill", sec.get("reason")),
        }
    return None


def main():
    status_file, stage, ok_raw, exit_code_raw, ver_raw, bid_raw, reason_raw, test_mode, extra_raw = sys.argv[1:10]
    if stage not in ("local", "remote", "drill"):
        raise RuntimeError("未知状态阶段")
    status_dir = os.path.dirname(status_file)
    status_name = os.path.basename(status_file)
    if not SAFE_NAME_RE.match(status_name):
        raise RuntimeError("状态文件名无效")
    extra = json.loads(extra_raw) if extra_raw else {}
    if not isinstance(extra, dict):
        extra = {}

    now_iso = clean_iso(extra.get("nowIso")) or datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    ok = True if ok_raw == "1" else (False if ok_raw == "0" else None)
    exit_code = clean_exit_code(exit_code_raw)
    version = clean_version(ver_raw)
    backup_id = clean_backup_id(bid_raw)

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
            "local": sanitize_existing_section("local", raw_existing.get("local")),
            "remote": sanitize_existing_section("remote", raw_existing.get("remote")),
            "drill": sanitize_existing_section("drill", raw_existing.get("drill")),
        }

        if stage == "local":
            prev = state["local"] or {}
            prev_success_at = clean_iso(prev.get("lastSuccessAt"))
            prev_first_success = clean_iso(prev.get("firstSuccessAt")) or prev_success_at
            prev_success_bid = clean_backup_id(prev.get("lastSuccessBackupId"))
            if ok is True:
                state["local"] = {
                    "lastAttemptAt": now_iso,
                    "lastSuccessAt": now_iso,
                    "firstSuccessAt": prev_first_success or now_iso,
                    "ok": True,
                    "exitCode": 0,
                    "version": version,
                    "backupId": backup_id,
                    "lastSuccessBackupId": backup_id or prev_success_bid,
                    "entryCount": clean_nonneg_int(extra.get("entryCount")),
                    "reason": None,
                }
            else:
                state["local"] = {
                    "lastAttemptAt": now_iso,
                    "lastSuccessAt": prev_success_at,
                    "firstSuccessAt": prev_first_success,
                    "ok": False,
                    "exitCode": exit_code if exit_code is not None else 1,
                    "version": version,
                    "backupId": backup_id,
                    "lastSuccessBackupId": prev_success_bid,
                    "entryCount": None,
                    "reason": clean_reason("local", reason_raw),
                }
        elif stage == "remote":
            prev = state["remote"] or {}
            prev_attempt_at = clean_iso(prev.get("lastAttemptAt"))
            prev_success_at = clean_iso(prev.get("lastSuccessAt"))
            prev_success_bid = clean_backup_id(prev.get("lastSuccessBackupId"))
            prev_bid = clean_backup_id(prev.get("backupId"))
            prev_ver = clean_version(prev.get("version"))
            enabled = bool(extra.get("enabled", False))
            mode = extra.get("mode") if extra.get("mode") in ("off", "rclone", "rsync") else ("off" if not enabled else "rclone")
            if not enabled or mode == "off":
                state["remote"] = {
                    "enabled": False,
                    "mode": "off",
                    "lastAttemptAt": prev_attempt_at,
                    "lastSuccessAt": prev_success_at,
                    "ok": None,
                    "exitCode": None,
                    "version": prev_ver,
                    "backupId": prev_bid,
                    "lastSuccessBackupId": prev_success_bid,
                    "reason": None,
                }
            elif ok is True:
                state["remote"] = {
                    "enabled": True,
                    "mode": mode,
                    "lastAttemptAt": now_iso,
                    "lastSuccessAt": now_iso,
                    "ok": True,
                    "exitCode": 0,
                    "version": version,
                    "backupId": backup_id,
                    "lastSuccessBackupId": backup_id or prev_success_bid,
                    "reason": None,
                }
            else:
                state["remote"] = {
                    "enabled": True,
                    "mode": mode,
                    "lastAttemptAt": now_iso,
                    "lastSuccessAt": prev_success_at,
                    "ok": False,
                    "exitCode": exit_code if exit_code is not None else 3,
                    "version": version,
                    "backupId": backup_id,
                    "lastSuccessBackupId": prev_success_bid,
                    "reason": clean_reason("remote", reason_raw),
                }
        else:
            prev = state["drill"] or {}
            prev_success_at = clean_iso(prev.get("lastSuccessAt"))
            prev_success_bid = clean_backup_id(prev.get("lastSuccessBackupId"))
            mode = extra.get("mode") if extra.get("mode") in ("dry-run", "drill") else "dry-run"
            if ok is True:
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
                    "reason": clean_reason("drill", reason_raw),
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
        sys.stderr.write(f"[tp-backup-status] {exc}\n")
        sys.exit(1)
TP_STATUS_PY
  ); then
    printf '[tp-backup] 警告：更新脱敏状态文件失败（不影响本次备份结果与退出码）\n' >&2 || true
  fi
  return 0
}
record_local_status() {
  local ok_raw=$1 exit_code=$2 reason_code=$3 bid=$4 count_raw=${5:-} extra='{}' ver='unknown'
  ver=$(read_platform_version) || ver='unknown'
  if [[ "$count_raw" =~ ^[0-9]+$ ]]; then
    extra="{\"entryCount\":$count_raw}"
  fi
  write_status_file local "$ok_raw" "$exit_code" "$ver" "$bid" "$reason_code" "$extra" || true
}
record_remote_status() {
  local ok_raw=$1 exit_code=$2 reason_code=$3 bid=$4 ver='unknown' extra
  ver=$(read_platform_version) || ver='unknown'
  if [[ "$REMOTE_MODE" == rclone || "$REMOTE_MODE" == rsync ]]; then
    extra="{\"enabled\":true,\"mode\":\"$REMOTE_MODE\"}"
  else
    extra='{"enabled":false,"mode":"off"}'
  fi
  write_status_file remote "$ok_raw" "$exit_code" "$ver" "$bid" "$reason_code" "$extra" || true
}
fail() {
  local msg=$*
  if ((STATUS_ARMED && !LOCAL_STATUS_RECORDED)); then
    LOCAL_STATUS_RECORDED=1
    record_local_status 0 1 "${CURRENT_FAIL_REASON:-local_backup_failed}" "${backup_id:-}" "" || true
  fi
  printf '[tp-backup] 备份失败：%s\n' "$msg" >&2
  exit 1
}
usage() { sed -n '2,35p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while (($#)); do
  case "$1" in
    --backup-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; cli_backup_dir=$2; shift 2 ;;
    --conf-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; CONF_DIR=$2; shift 2 ;;
    --dex-conf-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; DEX_CONF_DIR=$2; shift 2 ;;
    --data-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; DATA_DIR=$2; shift 2 ;;
    --dex-state-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; DEX_STATE=$2; shift 2 ;;
    --market-state-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; MARKET_STATE=$2; shift 2 ;;
    --app-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; APP_DIR=$2; shift 2 ;;
    --status-dir) [[ $# -ge 2 && -n "$2" ]] || usage 2; BACKUP_STATUS_DIR=$2; shift 2 ;;
    --status-file) [[ $# -ge 2 && -n "$2" ]] || usage 2; BACKUP_STATUS_FILE=$2; shift 2 ;;
    --config) [[ $# -ge 2 && -n "$2" ]] || usage 2; BACKUP_CONF=$2; BACKUP_CONF_EXPLICIT=1; shift 2 ;;
    --optional-config) [[ $# -ge 2 && -n "$2" ]] || usage 2; BACKUP_CONF=$2; BACKUP_CONF_EXPLICIT=0; shift 2 ;;
    --keep) [[ $# -ge 2 && -n "$2" ]] || usage 2; cli_keep=$2; shift 2 ;;
    --exclude-dbs) [[ $# -ge 2 ]] || usage 2; cli_exclude_dbs=$2; cli_exclude_set=1; shift 2 ;;
    --stamp) [[ $# -ge 2 && -n "$2" ]] || usage 2; STAMP_OVERRIDE=$2; shift 2 ;;
    --no-remote) NO_REMOTE=1; shift ;;
    --test-mode) TEST_MODE=1; shift ;;
    -h|--help) usage 0 ;;
    *) printf '未知参数：%s\n' "$1" >&2; usage 2 ;;
  esac
done

[[ "$(uname -s)" == Linux ]] || fail '只支持在 Linux 上直接运行 backup.sh'
if [[ "$TEST_MODE" != 1 && $EUID -ne 0 ]]; then
  fail '需要 root 运行：sudo bash deploy/backup.sh'
fi

for cmd in python3 flock stat realpath install sync; do
  command -v "$cmd" >/dev/null || fail "缺少依赖命令：$cmd"
done
PYTHON_BIN=$(command -v python3)
CLEAN_PATH=/usr/sbin:/usr/bin:/sbin:/bin
if [[ -z "$BACKUP_STATUS_FILE" ]]; then
  if [[ -z "$BACKUP_STATUS_DIR" ]]; then BACKUP_STATUS_DIR="$APP_DIR/backup-status"; fi
  BACKUP_STATUS_FILE="$BACKUP_STATUS_DIR/status.json"
fi
STATUS_ARMED=1
CURRENT_FAIL_REASON='config_invalid'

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
    printf '[tp-backup] %s 须为普通文件且不能是符号链接：%s\n' "$label" "$file" >&2
    return 1
  fi
  if [[ "$(stat -c '%u:%h' -- "$file")" != "$expected_uid:1" ]]; then
    printf '[tp-backup] %s 须由当前管理账户所有且只有一个硬链接：%s\n' "$label" "$file" >&2
    return 1
  fi
  if ! mode_is_private "$file"; then
    printf '[tp-backup] %s 权限过宽（须 0600 或更严格，禁止组和其他人访问）：%s\n' "$label" "$file" >&2
    return 1
  fi
}

check_trusted_root_file() {
  local file=$1 label=$2 expected_uid
  expected_uid=$(id -u)
  if [[ -L "$file" || ! -f "$file" ]]; then
    printf '[tp-backup] %s 须为普通文件且不能是符号链接：%s\n' "$label" "$file" >&2
    return 1
  fi
  if [[ "$(stat -c '%u:%h' -- "$file")" != "$expected_uid:1" ]]; then
    printf '[tp-backup] %s 须由当前管理账户所有且只有一个硬链接：%s\n' "$label" "$file" >&2
    return 1
  fi
  if ! mode_denies_other_writers "$file"; then
    printf '[tp-backup] %s 不允许组和其他人可写：%s\n' "$label" "$file" >&2
    return 1
  fi
}

load_backup_conf() {
  local conf=$1 line key val
  if [[ ! -e "$conf" && ! -L "$conf" ]]; then
    ((BACKUP_CONF_EXPLICIT == 0)) || fail "指定的配置文件不存在：$conf"
    return 0
  fi
  check_private_root_file "$conf" '备份配置文件' || fail "备份配置文件未通过安全校验：$conf"
  if IFS= read -r -d '' _ <"$conf"; then
    fail "备份配置文件含非法 NUL 字节：$conf"
  fi
  while IFS= read -r line || [[ -n "$line" ]]; do
    line=${line%$'\r'}
    [[ -z "$line" || "$line" =~ ^[[:space:]]*# ]] && continue
    [[ "$line" =~ ^[[:space:]]*([A-Z0-9_]+)[[:space:]]*=(.*)$ ]] || fail "备份配置文件存在无法解析的行（拒绝执行任意 shell 语法）"
    key=${BASH_REMATCH[1]}
    val=${BASH_REMATCH[2]}
    # Trim leading/trailing horizontal whitespace without eval
    val=${val#"${val%%[![:space:]]*}"}
    val=${val%"${val##*[![:space:]]}"}
    if [[ "$val" =~ ^\"([^\"]*)\"$ || "$val" =~ ^\'([^\']*)\'$ ]]; then
      val=${BASH_REMATCH[1]}
    fi
    case "$key" in
      TP_BACKUP_DIR) BACKUP_DIR=$val ;;
      TP_BACKUP_KEEP) BACKUP_KEEP=$val ;;
      TP_BACKUP_EXCLUDE_DBS) EXCLUDE_DBS=$val ;;
      TP_BACKUP_REMOTE_MODE) REMOTE_MODE=$val ;;
      TP_BACKUP_REMOTE_DEST) REMOTE_DEST=$val ;;
      TP_BACKUP_RCLONE_CONFIG) RCLONE_CONFIG=$val ;;
      TP_BACKUP_RSYNC_SSH_KEY) RSYNC_SSH_KEY=$val ;;
      TP_BACKUP_RSYNC_KNOWN_HOSTS) RSYNC_KNOWN_HOSTS=$val ;;
      TP_BACKUP_REMOTE_TIMEOUT) REMOTE_TIMEOUT=$val ;;
      TP_BACKUP_WORK_TMPDIR) WORK_TMPDIR=$val ;;
      *) fail "备份配置文件包含不支持的配置项：$key" ;;
    esac
  done <"$conf"
}

load_backup_conf "$BACKUP_CONF"

# CLI arguments take precedence over backup.conf
if [[ -n "$cli_backup_dir" ]]; then BACKUP_DIR=$cli_backup_dir; fi
if [[ -n "$cli_keep" ]]; then BACKUP_KEEP=$cli_keep; fi
if ((cli_exclude_set)); then EXCLUDE_DBS=$cli_exclude_dbs; fi
if ((NO_REMOTE)); then REMOTE_MODE=off; fi

[[ "$BACKUP_KEEP" =~ ^[1-9][0-9]*$ ]] || fail "--keep / TP_BACKUP_KEEP 须为正整数（收到：$BACKUP_KEEP）"
if ! [[ "$REMOTE_TIMEOUT" =~ ^[0-9]+$ ]] || ((REMOTE_TIMEOUT < 10 || REMOTE_TIMEOUT > 3600)); then
  fail "TP_BACKUP_REMOTE_TIMEOUT 须为 10~3600 的整数"
fi
case "$REMOTE_MODE" in
  off|rclone|rsync) ;;
  *) fail "TP_BACKUP_REMOTE_MODE 仅支持 off、rclone 或 rsync（收到：$REMOTE_MODE）" ;;
esac
if [[ -n "$STAMP_OVERRIDE" ]]; then
  [[ "$STAMP_OVERRIDE" =~ ^[0-9]{8}T[0-9]{6}Z$ ]] || fail "--stamp 须形如 YYYYMMDDTHHMMSSZ"
fi
if [[ -n "$WORK_TMPDIR" ]]; then
  [[ "$WORK_TMPDIR" == /* && ! -L "$WORK_TMPDIR" && -d "$WORK_TMPDIR" ]] || fail "TP_BACKUP_WORK_TMPDIR 须为已存在的绝对目录且不是符号链接：$WORK_TMPDIR"
fi

# Validate BACKUP_DIR isolation and strict 0700 permissions
[[ "$BACKUP_DIR" == /* && "$BACKUP_DIR" != / && "$BACKUP_DIR" != *//* && "$BACKUP_DIR/" != */./* && "$BACKUP_DIR/" != */../* ]] || \
  fail "备份目录须为规范绝对路径且不能为根目录：$BACKUP_DIR"
[[ ! -L "$BACKUP_DIR" ]] || fail "备份目录不能是符号链接：$BACKUP_DIR"
backup_real=$(realpath -m -- "$BACKUP_DIR") || fail "无法解析备份目录：$BACKUP_DIR"
for protected in "$APP_DIR" "$CONF_DIR" "$DEX_CONF_DIR" "$DATA_DIR" "$DEX_STATE" "$MARKET_STATE" "$IMPORT_DIR" "$UPDATE_DIR" /etc/systemd/system; do
  protected_real=$(realpath -m -- "$protected") || fail "无法核对受保护目录：$protected"
  if [[ "$backup_real" == "$protected_real" || "$backup_real" == "$protected_real/"* || "$protected_real" == "$backup_real/"* ]]; then
    fail "备份目录 $BACKUP_DIR 不得与平台运行/配置/数据目录 $protected 重叠"
  fi
done

if [[ -e "$BACKUP_DIR" ]]; then
  [[ -d "$BACKUP_DIR" && ! -L "$BACKUP_DIR" ]] || fail "备份目录路径不是普通目录：$BACKUP_DIR"
  [[ "$(stat -c %u -- "$BACKUP_DIR")" == "$(id -u)" ]] || fail "备份目录须由当前管理账户所有：$BACKUP_DIR"
  mode_is_private "$BACKUP_DIR" || fail "备份目录权限过宽（须 0700，禁止组和其他人访问）：$BACKUP_DIR"
else
  backup_parent=$(dirname -- "$BACKUP_DIR")
  [[ -d "$backup_parent" && ! -L "$backup_parent" ]] || fail "备份目录的父目录不存在或为符号链接：$backup_parent"
  if [[ "$TEST_MODE" != 1 ]]; then
    if [[ "$(stat -c %u -- "$backup_parent")" != 0 ]] || ! mode_denies_other_writers "$backup_parent"; then
      fail "备份目录的父目录 $backup_parent 须由 root 所有且组和其他人不可写"
    fi
  fi
  install -d -m 700 -- "$BACKUP_DIR" || fail "无法创建备份目录：$BACKUP_DIR"
fi

# Exclusive maintenance locks prevent overlapping backups and concurrent install.sh / import-helper runs
INSTALL_LOCK_HELD=0
BACKUP_LOCK_HELD=0

acquire_maintenance_locks() {
  local lock_file="$BACKUP_DIR/.backup.lock"
  local install_lock="$APP_DIR/.install.lock"
  local check_install=0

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
      STATUS_ARMED=0
      if ! flock -n 8; then
        exec 8<&-
        fail "检测到安装或配置导入进程正在运行（锁冲突：$install_lock），本次备份已退出"
      fi
      INSTALL_LOCK_HELD=1
      STATUS_ARMED=1
    fi
  fi

  [[ ! -L "$lock_file" ]] || fail "备份锁文件不能是符号链接：$lock_file"
  if [[ ! -e "$lock_file" ]]; then
    (umask 077; : >>"$lock_file") || fail "无法创建备份锁文件：$lock_file"
  fi
  check_private_root_file "$lock_file" '备份锁文件' || fail "备份锁文件未通过安全校验：$lock_file"
  exec 9>>"$lock_file" || fail "无法打开备份锁文件：$lock_file"
  STATUS_ARMED=0
  if ! flock -n 9; then
    exec 9>&-
    if ((INSTALL_LOCK_HELD)); then
      flock -u 8 2>/dev/null || true
      exec 8<&-
      INSTALL_LOCK_HELD=0
    fi
    fail "另一个备份或恢复进程正在运行（锁冲突：$lock_file），本次已退出"
  fi
  BACKUP_LOCK_HELD=1
  STATUS_ARMED=1
}

acquire_maintenance_locks
CURRENT_FAIL_REASON='local_backup_failed'

archive_tmp=''
sha_tmp=''
work_base="${WORK_TMPDIR:-${TMPDIR:-/tmp}}"
work_dir=$(mktemp -d "$work_base/tp-backup-work.XXXXXXXX") || fail "无法在 $work_base 创建私有暂存目录"
chmod 700 "$work_dir" || fail '无法设置暂存目录权限'
cleanup() {
  local rc=$?
  trap '' INT TERM HUP
  if ((STATUS_ARMED && !LOCAL_STATUS_RECORDED && rc != 0 && rc != 130)); then
    LOCAL_STATUS_RECORDED=1
    record_local_status 0 "$rc" "${CURRENT_FAIL_REASON:-local_backup_failed}" "${backup_id:-}" "" || true
  fi
  if [[ -n "$archive_tmp" ]]; then rm -f -- "$archive_tmp" 2>/dev/null || true; fi
  if [[ -n "$sha_tmp" ]]; then rm -f -- "$sha_tmp" 2>/dev/null || true; fi
  rm -rf -- "$work_dir" 2>/dev/null || true
  if ((BACKUP_LOCK_HELD)); then flock -u 9 2>/dev/null || true; exec 9>&-; fi
  if ((INSTALL_LOCK_HELD)); then flock -u 8 2>/dev/null || true; exec 8<&-; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# Write the embedded Python engine into root-private work_dir (0600).
# For unprivileged service workers, root redirects this file onto stdin (fd 0) before dropping privileges,
# so service accounts never gain traversal access to work_dir.
helper_py="$work_dir/backup_helper.py"
install -m 600 /dev/null "$helper_py"
cat >"$helper_py" <<'TP_BACKUP_PY'
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
import tarfile
import tempfile
import urllib.parse

EXCLUDED_REVOCABLE = frozenset({
    "read-token.json",
    "http-session",
    "access-url",
    ".read-token-start-pending",
})

SQLITE_SIDECARS = ("-wal", "-shm", "-journal")
MAX_CONFIG_BYTES = 1 * 1024 * 1024
MAX_STATE_BYTES = 16 * 1024 * 1024
CHUNK_SIZE = 1024 * 1024
SAFE_FILENAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
BACKUP_ARCHIVE_RE = re.compile(r"^tp-backup-[0-9]{8}T[0-9]{6}Z\.tar\.gz$")
# Whitelisted nested state files under DATA_DIR (P1-B3 / P1-5: docs/backup.md).
DATA_SUBDIR_WHITELIST = (
    ("perpetual", "opportunity-alerts.json"),
)
DATA_SUBDIR_WHITELIST_SET = frozenset(DATA_SUBDIR_WHITELIST)
CAP_DISPUTE_DIR_RE = re.compile(r"^asset\.sqlite\.cap-disputed-[0-9a-f]{64}$")
CAP_DISPUTE_FILE_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$")
SUPPORTS_DIR_FD = os.name == "posix"


def is_posix():
    return os.name == "posix"


def is_symlink_or_reparse(st):
    return stat.S_ISLNK(st.st_mode) or getattr(st, "st_reparse_tag", 0) != 0


def is_allowed_data_subfile(sub, fname):
    if (sub, fname) in DATA_SUBDIR_WHITELIST_SET:
        return True
    if CAP_DISPUTE_DIR_RE.match(sub) and CAP_DISPUTE_FILE_RE.match(fname) and not is_transient_name(fname):
        return True
    return False


def open_dir_nofollow(dir_path, expected_uids=None, parent_fd=None, rel_name=None):
    target = rel_name if (parent_fd is not None and rel_name is not None) else dir_path
    st_before = os.lstat(target, dir_fd=parent_fd) if parent_fd is not None else os.lstat(target)
    if is_symlink_or_reparse(st_before) or not stat.S_ISDIR(st_before.st_mode):
        raise RuntimeError(f"目录不能是符号链接且须为普通目录：{dir_path}")
    if is_posix() and expected_uids is not None and st_before.st_uid not in expected_uids:
        raise RuntimeError(f"目录属主不符（uid={st_before.st_uid}）：{dir_path}")
    if SUPPORTS_DIR_FD:
        flags = os.O_RDONLY
        if hasattr(os, "O_DIRECTORY"):
            flags |= os.O_DIRECTORY
        if hasattr(os, "O_NOFOLLOW"):
            flags |= os.O_NOFOLLOW
        dir_fd = os.open(target, flags, dir_fd=parent_fd) if parent_fd is not None else os.open(target, flags)
        try:
            st_after = os.fstat(dir_fd)
            if not stat.S_ISDIR(st_after.st_mode) or st_after.st_dev != st_before.st_dev or st_after.st_ino != st_before.st_ino:
                raise RuntimeError(f"目录在打开期间发生变化：{dir_path}")
            if is_posix() and expected_uids is not None and st_after.st_uid not in expected_uids:
                raise RuntimeError(f"打开后核验目录属主不符（uid={st_after.st_uid}）：{dir_path}")
            return dir_fd
        except Exception:
            os.close(dir_fd)
            raise
    return None


def open_regular_nofollow_at(dir_fd, dir_path, name, expected_uids=None, max_bytes=None):
    full_path = os.path.join(dir_path, name)
    flags = os.O_RDONLY
    if hasattr(os, "O_BINARY"):
        flags |= os.O_BINARY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if hasattr(os, "O_NONBLOCK"):
        flags |= os.O_NONBLOCK
    st_before = os.lstat(name, dir_fd=dir_fd) if dir_fd is not None else os.lstat(full_path)
    if is_symlink_or_reparse(st_before):
        raise RuntimeError(f"拒绝符号链接：{full_path}")
    if not stat.S_ISREG(st_before.st_mode):
        raise RuntimeError(f"拒绝非普通文件：{full_path}")
    if is_posix() and st_before.st_nlink != 1:
        raise RuntimeError(f"拒绝多硬链接文件（nlink={st_before.st_nlink}）：{full_path}")
    if is_posix() and expected_uids is not None and st_before.st_uid not in expected_uids:
        raise RuntimeError(f"文件属主不符（uid={st_before.st_uid}）：{full_path}")
    fd = os.open(name, flags, dir_fd=dir_fd) if dir_fd is not None else os.open(full_path, flags)
    try:
        st_after = os.fstat(fd)
        if not stat.S_ISREG(st_after.st_mode):
            raise RuntimeError(f"打开后核验不是普通文件：{full_path}")
        if is_posix() and (
            st_after.st_dev != st_before.st_dev
            or st_after.st_ino != st_before.st_ino
            or st_after.st_nlink != 1
        ):
            raise RuntimeError(f"文件在打开期间发生变化或含硬链接：{full_path}")
        if is_posix() and expected_uids is not None and st_after.st_uid not in expected_uids:
            raise RuntimeError(f"打开后核验属主不符：{full_path}")
        if max_bytes is not None and st_after.st_size > max_bytes:
            raise RuntimeError(f"文件超过大小上限（{st_after.st_size} > {max_bytes}）：{full_path}")
        return fd, st_after
    except Exception:
        os.close(fd)
        raise


def open_regular_nofollow(path, expected_uids=None, max_bytes=None):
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
        raise RuntimeError(f"拒绝多硬链接文件（nlink={st_before.st_nlink}）：{path}")
    if is_posix() and expected_uids is not None and st_before.st_uid not in expected_uids:
        raise RuntimeError(f"文件属主不符（uid={st_before.st_uid}）：{path}")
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
            raise RuntimeError(f"文件在打开期间发生变化或含硬链接：{path}")
        if is_posix() and expected_uids is not None and st_after.st_uid not in expected_uids:
            raise RuntimeError(f"打开后核验属主不符：{path}")
        if max_bytes is not None and st_after.st_size > max_bytes:
            raise RuntimeError(f"文件超过大小上限（{st_after.st_size} > {max_bytes}）：{path}")
        return fd, st_after
    except Exception:
        os.close(fd)
        raise


def verify_sqlite_sidecars(db_path, expected_uids):
    total_size = 0
    for suffix in ("",) + SQLITE_SIDECARS:
        p = db_path + suffix
        try:
            st = os.lstat(p)
        except FileNotFoundError:
            if suffix == "":
                raise RuntimeError(f"数据库不存在：{p}")
            continue
        if is_symlink_or_reparse(st):
            raise RuntimeError(f"拒绝数据库或旁路符号链接：{p}")
        if not stat.S_ISREG(st.st_mode):
            raise RuntimeError(f"拒绝数据库或旁路非普通文件：{p}")
        if is_posix() and st.st_nlink != 1:
            raise RuntimeError(f"拒绝数据库或旁路多硬链接文件：{p}")
        if is_posix() and expected_uids is not None and st.st_uid not in expected_uids:
            raise RuntimeError(f"数据库或旁路文件属主不符（L063 禁止收编陌生 UID 文件，uid={st.st_uid}）：{p}")
        total_size += st.st_size
    return total_size


def ensure_free_space(target_dir, needed_bytes):
    if not hasattr(os, "statvfs"):
        return
    vfs = os.statvfs(target_dir)
    avail = vfs.f_bavail * vfs.f_frsize
    required = needed_bytes * 2 + 4 * 1024 * 1024
    if avail < required:
        raise RuntimeError(
            f"临时目录 {target_dir} 可用空间不足（可用 {avail // (1024 * 1024)} MiB，至少需要 {required // (1024 * 1024)} MiB）"
        )


def is_transient_name(name):
    if name.endswith(("-wal", "-shm", "-journal", ".tmp", ".next", ".lock")):
        return True
    if name.startswith((".partial-", "before-import-", ".backup")):
        return True
    if ".bak-" in name:
        return True
    return False


def classify_state_file(name):
    lower = name.lower()
    if (
        lower.endswith(".key")
        or "secret" in lower
        or "credential" in lower
        or "account" in lower
        or "keys" in lower
        or "session" in lower
        or lower in ("alert-fallback.json", "totp.json")
    ):
        return "secret"
    return "state"


def parse_expected_uids(spec):
    if spec == "any":
        return None
    return frozenset(int(part) for part in spec.split(",") if part)


def cmd_scan_group(args):
    src_dir, group, uid_spec, exclude_csv = args
    expected_uids = parse_expected_uids(uid_spec)
    exclude_dbs = frozenset(x.strip() for x in exclude_csv.split(",") if x.strip())

    if not os.path.exists(src_dir) and not os.path.islink(src_dir):
        print(json.dumps({"present": False, "entries": [], "excluded": [], "warnings": []}))
        return

    st_dir = os.lstat(src_dir)
    if stat.S_ISLNK(st_dir.st_mode) or not stat.S_ISDIR(st_dir.st_mode):
        raise RuntimeError(f"源目录不能是符号链接且必须为目录：{src_dir}")
    if is_posix() and group in ("conf", "dex-conf"):
        if expected_uids is not None:
            dir_uid = 0 if 0 in expected_uids else min(expected_uids)
            if st_dir.st_uid != dir_uid:
                raise RuntimeError(f"配置目录属主不符（期望 uid={dir_uid}，实际 uid={st_dir.st_uid}）：{src_dir}")
        if (stat.S_IMODE(st_dir.st_mode) & 0o022) != 0:
            raise RuntimeError(f"配置目录不允许组或其他人可写：{src_dir}")

    entries = []
    excluded = []
    warnings = []
    names = sorted(os.listdir(src_dir))

    if group == "conf":
        wanted = {}
        for fixed, (kind, role) in (
            ("config.json", ("config", "service")),
            ("secrets.json", ("secret", "service")),
            ("login-password", ("secret", "service")),
            ("environment", ("secret", "root")),
        ):
            full = os.path.join(src_dir, fixed)
            if os.path.exists(full) or os.path.islink(full):
                wanted[fixed] = (kind, role)

        cfg_path = os.path.join(src_dir, "config.json")
        cfg_uid = None
        custom_secrets = set()
        if "config.json" in wanted:
            fd, st_cfg = open_regular_nofollow(cfg_path, expected_uids=expected_uids, max_bytes=MAX_CONFIG_BYTES)
            cfg_uid = st_cfg.st_uid
            try:
                raw = os.read(fd, MAX_CONFIG_BYTES + 1)
            finally:
                os.close(fd)
            try:
                cfg_obj = json.loads(raw.decode("utf-8"))
            except Exception as exc:
                raise RuntimeError(f"config.json 不是合法 JSON：{exc}") from exc
            sec_file = cfg_obj.get("secretsFile") if isinstance(cfg_obj, dict) else None
            if isinstance(sec_file, str) and sec_file:
                if any(ord(ch) < 32 or ord(ch) == 127 for ch in sec_file):
                    raise RuntimeError("config.json 中的 secretsFile 包含控制字符")
                norm_dir = os.path.normpath(src_dir)
                raw_sec = os.path.normpath(sec_file)
                norm_sec = raw_sec if os.path.isabs(raw_sec) else os.path.normpath(os.path.join(norm_dir, raw_sec))
                if os.path.realpath(os.path.dirname(norm_sec)) == os.path.realpath(norm_dir):
                    sec_name = os.path.basename(norm_sec)
                    if (
                        sec_name not in wanted
                        and sec_name not in ("config.json", "secrets.json", "login-password", "environment")
                        and SAFE_FILENAME_RE.match(sec_name)
                        and not sec_name.endswith(".example.json")
                    ):
                        full_sec = os.path.join(src_dir, sec_name)
                        if os.path.exists(full_sec) or os.path.islink(full_sec):
                            wanted[sec_name] = ("secret", "service")
                            custom_secrets.add(sec_name)
                else:
                    warnings.append(
                        "config.json 中的 secretsFile 位于配置目录之外，出于安全边界未自动纳入备份，请管理员单独备份该文件"
                    )

        for name in sorted(wanted):
            kind, role = wanted[name]
            full = os.path.join(src_dir, name)
            if role == "root" and expected_uids is not None and 0 in expected_uids:
                file_uids = frozenset({0})
            elif name in custom_secrets and expected_uids is not None and cfg_uid is not None and cfg_uid != 0:
                # L201 / install.sh:1129: service-owned config.json must never nominate a root-owned file as secretsFile
                file_uids = frozenset({cfg_uid})
            else:
                file_uids = expected_uids
            fd, st_entry = open_regular_nofollow(full, expected_uids=file_uids, max_bytes=MAX_CONFIG_BYTES)
            os.close(fd)
            if name in custom_secrets and is_posix() and expected_uids is not None and cfg_uid == 0 and st_entry.st_uid == 0:
                role = "root"
            entries.append({"name": name, "kind": kind, "ownerRole": role})

    elif group == "dex-conf":
        full = os.path.join(src_dir, "keys.env")
        if os.path.exists(full) or os.path.islink(full):
            fd, _ = open_regular_nofollow(full, expected_uids=expected_uids, max_bytes=65536)
            os.close(fd)
            entries.append({"name": "keys.env", "kind": "secret", "ownerRole": "root"})

    elif group in ("data", "dex-state", "market-state"):
        owner_role = {"data": "service", "dex-state": "dex", "market-state": "market"}[group]
        root_fd = open_dir_nofollow(src_dir, expected_uids=expected_uids)
        try:
            names = sorted(os.listdir(root_fd if root_fd is not None else src_dir))
            for name in names:
                if group == "data" and CAP_DISPUTE_DIR_RE.match(name):
                    sub_path = os.path.join(src_dir, name)
                    sub_fd = open_dir_nofollow(sub_path, expected_uids=expected_uids, parent_fd=root_fd, rel_name=name)
                    try:
                        sub_names = sorted(os.listdir(sub_fd if sub_fd is not None else sub_path))
                        for fname in sub_names:
                            st_sub = os.lstat(fname, dir_fd=sub_fd) if sub_fd is not None else os.lstat(os.path.join(sub_path, fname))
                            if is_symlink_or_reparse(st_sub):
                                raise RuntimeError(f"拒绝符号链接：{os.path.join(sub_path, fname)}")
                            if is_transient_name(fname):
                                continue
                            if not CAP_DISPUTE_FILE_RE.match(fname):
                                raise RuntimeError(f"CAP 争议目录包含非法文件名：{os.path.join(sub_path, fname)}")
                            fd, _ = open_regular_nofollow_at(
                                sub_fd,
                                sub_path,
                                fname,
                                expected_uids=expected_uids,
                                max_bytes=MAX_STATE_BYTES,
                            )
                            os.close(fd)
                            entries.append({
                                "name": f"{name}/{fname}",
                                "kind": "state",
                                "ownerRole": owner_role,
                            })
                    finally:
                        if sub_fd is not None:
                            os.close(sub_fd)
                    continue
                if name in EXCLUDED_REVOCABLE:
                    excluded.append(name)
                    continue
                if is_transient_name(name):
                    continue
                if not SAFE_FILENAME_RE.match(name):
                    continue
                full = os.path.join(src_dir, name)
                if name.endswith(".sqlite"):
                    if name in exclude_dbs:
                        excluded.append(name)
                        continue
                    verify_sqlite_sidecars(full, expected_uids)
                    entries.append({"name": name, "kind": "sqlite", "ownerRole": owner_role})
                elif name.endswith((".key", ".json", ".hold")) or name in (
                    "environment",
                    "var-screener-retry-at",
                    "var-screener-retry-at-handoff",
                ):
                    fd, _ = open_regular_nofollow_at(
                        root_fd,
                        src_dir,
                        name,
                        expected_uids=expected_uids,
                        max_bytes=MAX_STATE_BYTES,
                    )
                    os.close(fd)
                    entries.append({"name": name, "kind": classify_state_file(name), "ownerRole": owner_role})
            if group == "data":
                for sub, fname in DATA_SUBDIR_WHITELIST:
                    sub_path = os.path.join(src_dir, sub)
                    try:
                        sub_fd = open_dir_nofollow(sub_path, expected_uids=expected_uids, parent_fd=root_fd, rel_name=sub)
                    except FileNotFoundError:
                        continue
                    try:
                        try:
                            fd, _ = open_regular_nofollow_at(
                                sub_fd,
                                sub_path,
                                fname,
                                expected_uids=expected_uids,
                                max_bytes=MAX_STATE_BYTES,
                            )
                        except FileNotFoundError:
                            continue
                        os.close(fd)
                        entries.append({
                            "name": f"{sub}/{fname}",
                            "kind": classify_state_file(fname),
                            "ownerRole": owner_role,
                        })
                    finally:
                        if sub_fd is not None:
                            os.close(sub_fd)
        finally:
            if root_fd is not None:
                os.close(root_fd)
    else:
        raise RuntimeError(f"未知备份分组：{group}")

    print(
        json.dumps(
            {"present": True, "entries": entries, "excluded": sorted(set(excluded)), "warnings": warnings},
            ensure_ascii=False,
        )
    )


def sqlite_file_uri(path, read_only=False):
    abs_path = os.path.abspath(path)
    if os.name == "nt":
        uri_path = "/" + urllib.parse.quote(abs_path.replace("\\", "/"), safe="/:")
    else:
        uri_path = urllib.parse.quote(abs_path, safe="/")
    suffix = "?mode=ro" if read_only else ""
    return f"file:{uri_path}{suffix}"


def cmd_snapshot_sqlite(args):
    src_path = args[0]
    work_tmpdir = args[1] if len(args) > 1 and args[1] else None
    expected_uids = frozenset({os.geteuid()}) if is_posix() else None

    total_size = verify_sqlite_sidecars(src_path, expected_uids)
    fd_check, _ = open_regular_nofollow(src_path, expected_uids=expected_uids)
    os.close(fd_check)

    if work_tmpdir:
        if not (os.path.isdir(work_tmpdir) and not os.path.islink(work_tmpdir) and os.access(work_tmpdir, os.W_OK | os.X_OK)):
            raise RuntimeError(
                f"TP_BACKUP_WORK_TMPDIR 对降权服务账户不可写或不是普通目录（禁止静默回退 /tmp）：{work_tmpdir}"
            )
        tmp_base = work_tmpdir
    else:
        tmp_base = tempfile.gettempdir()
    ensure_free_space(tmp_base, total_size)
    snap_dir = tempfile.mkdtemp(prefix="tp-snap-", dir=tmp_base)
    try:
        if is_posix():
            os.chmod(snap_dir, 0o700)
        dst_path = os.path.join(snap_dir, "snapshot.sqlite")
        dst_flags = os.O_CREAT | os.O_EXCL | os.O_RDWR
        if hasattr(os, "O_BINARY"):
            dst_flags |= os.O_BINARY
        dst_fd = os.open(dst_path, dst_flags, 0o600)
        if is_posix():
            os.fchmod(dst_fd, 0o600)
        os.close(dst_fd)

        wal_exists = False
        try:
            wal_exists = os.lstat(src_path + "-wal").st_size > 0
        except FileNotFoundError:
            wal_exists = False

        src_conn = None
        dst_conn = None
        try:
            try:
                src_conn = sqlite3.connect(sqlite_file_uri(src_path, read_only=False), uri=True, timeout=30.0)
                src_conn.execute("PRAGMA query_only = ON")
                src_conn.execute("PRAGMA busy_timeout = 30000")
            except sqlite3.OperationalError:
                if wal_exists:
                    raise
                if src_conn is not None:
                    src_conn.close()
                src_conn = sqlite3.connect(sqlite_file_uri(src_path, read_only=True), uri=True, timeout=30.0)
                src_conn.execute("PRAGMA busy_timeout = 30000")

            dst_conn = sqlite3.connect(dst_path, timeout=30.0)
            src_conn.backup(dst_conn, pages=256, sleep=0.05)
        finally:
            if dst_conn is not None:
                dst_conn.close()
            if src_conn is not None:
                src_conn.close()

        verify_conn = sqlite3.connect(dst_path, timeout=30.0)
        try:
            verify_conn.execute("PRAGMA trusted_schema = OFF")
            verify_conn.execute("PRAGMA journal_mode = DELETE")
            rows = verify_conn.execute("PRAGMA integrity_check").fetchall()
            if rows != [("ok",)]:
                raise RuntimeError(f"快照完整性检查未通过：{src_path} -> {rows[:3]}")
            table_count = verify_conn.execute(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
            ).fetchone()[0]
        finally:
            verify_conn.close()

        hasher = hashlib.sha256()
        size = 0
        fd, _ = open_regular_nofollow(dst_path, expected_uids=expected_uids)
        try:
            while True:
                chunk = os.read(fd, CHUNK_SIZE)
                if not chunk:
                    break
                hasher.update(chunk)
                size += len(chunk)
            header = {
                "size": size,
                "sha256": hasher.hexdigest(),
                "sqliteIntegrity": "ok",
                "tableCount": int(table_count),
            }
            out = sys.stdout.buffer
            out.write((json.dumps(header, separators=(",", ":")) + "\n").encode("utf-8"))
            os.lseek(fd, 0, os.SEEK_SET)
            while True:
                chunk = os.read(fd, CHUNK_SIZE)
                if not chunk:
                    break
                out.write(chunk)
            out.flush()
        finally:
            os.close(fd)
    finally:
        shutil.rmtree(snap_dir, ignore_errors=True)


def _stream_fd(fd, display_path, max_bytes):
    chunks = []
    hasher = hashlib.sha256()
    total = 0
    while True:
        chunk = os.read(fd, CHUNK_SIZE)
        if not chunk:
            break
        total += len(chunk)
        if total > max_bytes:
            raise RuntimeError(f"文件超过读取上限：{display_path}")
        hasher.update(chunk)
        chunks.append(chunk)
    header = {"size": total, "sha256": hasher.hexdigest()}
    out = sys.stdout.buffer
    out.write((json.dumps(header, separators=(",", ":")) + "\n").encode("utf-8"))
    for chunk in chunks:
        out.write(chunk)
    out.flush()


def cmd_stream_file(args):
    src_path = args[0]
    uid_spec = args[1] if len(args) > 1 else "any"
    max_bytes = int(args[2]) if len(args) > 2 else MAX_STATE_BYTES
    expected_uids = parse_expected_uids(uid_spec)
    abs_src = os.path.abspath(src_path)
    parent_dir = os.path.dirname(abs_src)
    base_name = os.path.basename(abs_src)
    dir_fd = open_dir_nofollow(parent_dir)
    try:
        fd, _ = open_regular_nofollow_at(
            dir_fd,
            parent_dir,
            base_name,
            expected_uids=expected_uids,
            max_bytes=max_bytes,
        )
        try:
            _stream_fd(fd, src_path, max_bytes)
        finally:
            os.close(fd)
    finally:
        if dir_fd is not None:
            os.close(dir_fd)


def cmd_stream_subfile(args):
    src_dir, rel_name = args[0], args[1]
    uid_spec = args[2] if len(args) > 2 else "any"
    max_bytes = int(args[3]) if len(args) > 3 else MAX_STATE_BYTES
    parts = rel_name.split("/")
    if len(parts) != 2 or not is_allowed_data_subfile(parts[0], parts[1]):
        raise RuntimeError(f"拒绝未在白名单内的子目录文件：{rel_name}")
    sub, fname = parts[0], parts[1]
    expected_uids = parse_expected_uids(uid_spec)
    root_fd = open_dir_nofollow(src_dir, expected_uids=expected_uids)
    try:
        sub_path = os.path.join(src_dir, sub)
        sub_fd = open_dir_nofollow(sub_path, expected_uids=expected_uids, parent_fd=root_fd, rel_name=sub)
        try:
            fd, _ = open_regular_nofollow_at(
                sub_fd,
                sub_path,
                fname,
                expected_uids=expected_uids,
                max_bytes=max_bytes,
            )
            try:
                _stream_fd(fd, os.path.join(sub_path, fname), max_bytes)
            finally:
                os.close(fd)
        finally:
            if sub_fd is not None:
                os.close(sub_fd)
    finally:
        if root_fd is not None:
            os.close(root_fd)


def cmd_receive_stream(args):
    dst_path = args[0]
    inp = sys.stdin.buffer
    header_line = inp.readline(65536)
    if not header_line or not header_line.endswith(b"\n"):
        raise RuntimeError("快照流缺少完整元数据头")
    meta = json.loads(header_line.decode("utf-8"))
    expected_size = meta.get("size")
    expected_sha = meta.get("sha256")
    if not isinstance(expected_size, int) or expected_size < 0:
        raise RuntimeError("快照流元数据 size 无效")
    if not isinstance(expected_sha, str) or not re.fullmatch(r"[0-9a-f]{64}", expected_sha):
        raise RuntimeError("快照流元数据 sha256 无效")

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
    try:
        if is_posix():
            os.fchmod(fd, 0o600)
        hasher = hashlib.sha256()
        written = 0
        while written < expected_size:
            to_read = min(CHUNK_SIZE, expected_size - written)
            chunk = inp.read(to_read)
            if not chunk:
                raise RuntimeError(f"快照流提前结束（期望 {expected_size} 字节，实际 {written} 字节）")
            hasher.update(chunk)
            view = memoryview(chunk)
            while view:
                n = os.write(fd, view)
                view = view[n:]
            written += len(chunk)
        extra = inp.read(1)
        if extra:
            raise RuntimeError("快照流包含多余尾部字节")
        actual_sha = hasher.hexdigest()
        if actual_sha != expected_sha:
            raise RuntimeError("快照流 SHA-256 校验不一致")
        os.fsync(fd)
    except Exception:
        os.close(fd)
        try:
            os.unlink(dst_path)
        except OSError:
            pass
        raise
    os.close(fd)
    print(json.dumps(meta, ensure_ascii=False))


def sha256_file(path):
    hasher = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(CHUNK_SIZE)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def cmd_pack_archive(args):
    stage_root, backup_id, out_archive_tmp, out_sha_tmp = args
    bundle_dir = os.path.join(stage_root, backup_id)
    if not os.path.isdir(bundle_dir) or os.path.islink(bundle_dir):
        raise RuntimeError(f"打包目录无效：{bundle_dir}")

    rel_files = []
    total_payload_bytes = 0
    for root, dirs, files in os.walk(bundle_dir):
        dirs.sort()
        files.sort()
        for d in dirs:
            p = os.path.join(root, d)
            if os.path.islink(p):
                raise RuntimeError(f"暂存目录包含符号链接：{p}")
        for f in files:
            if f == "SHA256SUMS":
                continue
            p = os.path.join(root, f)
            st = os.lstat(p)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                raise RuntimeError(f"暂存目录包含非法文件：{p}")
            rel = os.path.relpath(p, bundle_dir).replace(os.sep, "/")
            rel_files.append((rel, p))
            total_payload_bytes += st.st_size

    ensure_free_space(os.path.dirname(os.path.abspath(out_archive_tmp)), total_payload_bytes)

    rel_files.sort(key=lambda item: item[0])
    sums_lines = [f"{sha256_file(p)}  {rel}\n" for rel, p in rel_files]
    sums_path = os.path.join(bundle_dir, "SHA256SUMS")
    sums_flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC
    if hasattr(os, "O_BINARY"):
        sums_flags |= os.O_BINARY
    sums_fd = os.open(sums_path, sums_flags, 0o600)
    try:
        if is_posix():
            os.fchmod(sums_fd, 0o600)
        os.write(sums_fd, "".join(sums_lines).encode("utf-8"))
        os.fsync(sums_fd)
    finally:
        os.close(sums_fd)

    def _tar_filter(info):
        info.uid = 0
        info.gid = 0
        info.uname = "root"
        info.gname = "root"
        info.mode = 0o700 if info.isdir() else 0o600
        return info

    arc_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_BINARY"):
        arc_flags |= os.O_BINARY
    archive_fd = os.open(out_archive_tmp, arc_flags, 0o600)
    try:
        if is_posix():
            os.fchmod(archive_fd, 0o600)
        with os.fdopen(archive_fd, "wb") as raw_fh:
            with tarfile.open(fileobj=raw_fh, mode="w:gz", format=tarfile.PAX_FORMAT) as tf:
                root_info = tarfile.TarInfo(name=backup_id)
                root_info.type = tarfile.DIRTYPE
                root_info.mode = 0o700
                root_info.uid = 0
                root_info.gid = 0
                root_info.uname = "root"
                root_info.gname = "root"
                tf.addfile(root_info)

                seen_dirs = {backup_id}
                all_files = sorted(rel_files + [("SHA256SUMS", sums_path)], key=lambda item: item[0])
                for rel, full in all_files:
                    parts = rel.split("/")
                    cur = backup_id
                    for part in parts[:-1]:
                        cur = f"{cur}/{part}"
                        if cur not in seen_dirs:
                            di = tarfile.TarInfo(name=cur)
                            di.type = tarfile.DIRTYPE
                            di.mode = 0o700
                            di.uid = 0
                            di.gid = 0
                            di.uname = "root"
                            di.gname = "root"
                            tf.addfile(di)
                            seen_dirs.add(cur)
                    tf.add(full, arcname=f"{backup_id}/{rel}", recursive=False, filter=_tar_filter)
            raw_fh.flush()
            os.fsync(raw_fh.fileno())
    except Exception:
        try:
            os.unlink(out_archive_tmp)
        except OSError:
            pass
        raise

    outer_sha = sha256_file(out_archive_tmp)
    archive_name = f"{backup_id}.tar.gz"
    sha_flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_BINARY"):
        sha_flags |= os.O_BINARY
    sha_fd = os.open(out_sha_tmp, sha_flags, 0o600)
    try:
        if is_posix():
            os.fchmod(sha_fd, 0o600)
        os.write(sha_fd, f"{outer_sha}  {archive_name}\n".encode("utf-8"))
        os.fsync(sha_fd)
    finally:
        os.close(sha_fd)

    print(json.dumps({"archiveName": archive_name, "outerSha256": outer_sha, "fileCount": len(rel_files)}))


def cmd_rotate_backups(args):
    backup_dir, keep_raw = args
    keep = int(keep_raw)
    if keep < 1:
        raise RuntimeError("keep 须 >= 1")
    archives = []
    for name in os.listdir(backup_dir):
        if not BACKUP_ARCHIVE_RE.match(name):
            continue
        p = os.path.join(backup_dir, name)
        st = os.lstat(p)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            continue
        archives.append(name)
    archives.sort(reverse=True)
    removed = []
    for old_name in archives[keep:]:
        for target in (old_name, old_name + ".sha256"):
            p = os.path.join(backup_dir, target)
            try:
                st = os.lstat(p)
                if not stat.S_ISLNK(st.st_mode) and stat.S_ISREG(st.st_mode):
                    os.unlink(p)
            except FileNotFoundError:
                pass
        removed.append(old_name)
    print(json.dumps({"kept": len(archives[:keep]), "removed": removed}))


def main():
    if len(sys.argv) < 2:
        raise RuntimeError("缺少子命令")
    cmd = sys.argv[1]
    rest = sys.argv[2:]
    if cmd == "scan-group":
        cmd_scan_group(rest)
    elif cmd == "snapshot-sqlite":
        cmd_snapshot_sqlite(rest)
    elif cmd == "stream-file":
        cmd_stream_file(rest)
    elif cmd == "stream-subfile":
        cmd_stream_subfile(rest)
    elif cmd == "receive-stream":
        cmd_receive_stream(rest)
    elif cmd == "pack-archive":
        cmd_pack_archive(rest)
    elif cmd == "rotate-backups":
        cmd_rotate_backups(rest)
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
        sys.stderr.write(f"[tp-backup-py] {exc}\n")
        sys.exit(1)
TP_BACKUP_PY

run_as_owner() {
  local owner_user=$1 owner_uid=$2 owner_gid=$3
  shift 3
  if [[ "$TEST_MODE" == 1 ]]; then
    (cd / && env -i PATH="$PATH" "$PYTHON_BIN" -I -B - "$@" <"$helper_py" 8<&- 9>&-)
  elif command -v setpriv >/dev/null; then
    (cd / && env -i PATH="$CLEAN_PATH" setpriv --reuid="$owner_uid" --regid="$owner_gid" --clear-groups --no-new-privs -- "$PYTHON_BIN" -I -B - "$@" <"$helper_py" 8<&- 9>&-)
  else
    (cd / && env -i PATH="$CLEAN_PATH" runuser -u "$owner_user" -- "$PYTHON_BIN" -I -B - "$@" <"$helper_py" 8<&- 9>&-)
  fi
}

run_as_root_py() {
  (cd / && env -i PATH="$CLEAN_PATH" "$PYTHON_BIN" -I -B "$helper_py" "$@" 8<&- 9>&-)
}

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

stamp_taken() {
  local target="$BACKUP_DIR/tp-backup-$1.tar.gz"
  [[ -e "$target" || -L "$target" || -e "$target.sha256" || -L "$target.sha256" ]]
}
if [[ -n "$STAMP_OVERRIDE" ]]; then
  stamp=$STAMP_OVERRIDE
  CURRENT_FAIL_REASON='stamp_taken'
  if stamp_taken "$stamp"; then fail "备份时间戳已占用：$stamp"; fi
  CURRENT_FAIL_REASON='local_backup_failed'
else
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  while stamp_taken "$stamp"; do
    sleep 1
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
  done
fi
backup_id="tp-backup-$stamp"
created_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
bundle_dir="$work_dir/stage/$backup_id"
install -d -m 700 -- "$bundle_dir"

platform_version='unknown'
if [[ -f "$APP_DIR/current/VERSION" && ! -L "$APP_DIR/current/VERSION" ]]; then
  read -r platform_version <"$APP_DIR/current/VERSION" || platform_version='unknown'
fi

entries_jsonl="$work_dir/entries.jsonl"
excluded_file="$work_dir/excluded.txt"
warnings_file="$work_dir/warnings.txt"
install -m 600 /dev/null "$entries_jsonl"
install -m 600 /dev/null "$excluded_file"
install -m 600 /dev/null "$warnings_file"

service_uid=$(resolve_uid "$SERVICE_USER")
service_gid=$(resolve_gid "$SERVICE_USER")
dex_uid=$(resolve_uid "$DEX_USER")
dex_gid=$(resolve_gid "$DEX_USER")
market_uid=$(resolve_uid "$MARKET_USER")
market_gid=$(resolve_gid "$MARKET_USER")

backup_group() {
  local group=$1 src_dir=$2 owner_user=$3 owner_uid=$4 owner_gid=$5
  local uid_spec scan_json
  if [[ ! -e "$src_dir" && ! -L "$src_dir" ]]; then
    return 0
  fi
  [[ ! -L "$src_dir" && -d "$src_dir" ]] || fail "源目录不能是符号链接且须为普通目录：$src_dir"

  if [[ "$group" == conf ]]; then
    if [[ "$TEST_MODE" == 1 ]]; then
      uid_spec=$(id -u)
    else
      uid_spec="0${service_uid:+,$service_uid}"
    fi
    CURRENT_FAIL_REASON='scan_failed'
    scan_json=$(run_as_root_py scan-group "$src_dir" "$group" "$uid_spec" "$EXCLUDE_DBS") || fail "扫描配置目录失败：$src_dir"
  elif [[ "$group" == dex-conf ]]; then
    if [[ "$TEST_MODE" == 1 ]]; then
      uid_spec=$(id -u)
    else
      uid_spec='0'
    fi
    CURRENT_FAIL_REASON='scan_failed'
    scan_json=$(run_as_root_py scan-group "$src_dir" "$group" "$uid_spec" "$EXCLUDE_DBS") || fail "扫描 DEX 配置目录失败：$src_dir"
  else
    CURRENT_FAIL_REASON='scan_failed'
    if [[ -z "$owner_uid" || -z "$owner_gid" ]]; then
      fail "目录 $src_dir 存在，但对应的系统账户 $owner_user 不存在"
    fi
    if [[ "$TEST_MODE" != 1 ]]; then
      [[ "$(stat -c %u -- "$src_dir")" == "$owner_uid" ]] || fail "目录 $src_dir 的属主不是 $owner_user（uid=$owner_uid）"
    fi
    uid_spec=$owner_uid
    scan_json=$(run_as_owner "$owner_user" "$owner_uid" "$owner_gid" scan-group "$src_dir" "$group" "$uid_spec" "$EXCLUDE_DBS") || fail "扫描数据目录失败：$src_dir"
  fi

  local scan_json_file="$work_dir/scan-$group.json"
  local parsed_list="$work_dir/scan-$group.tsv"
  install -m 600 /dev/null "$scan_json_file"
  install -m 600 /dev/null "$parsed_list"
  printf '%s\n' "$scan_json" >"$scan_json_file"
  "$PYTHON_BIN" -I -B - "$scan_json_file" "$parsed_list" "$excluded_file" "$warnings_file" <<'PARSE_SCAN_PY'
import json, sys
in_json, out_tsv, exc_file, warn_file = sys.argv[1:5]
with open(in_json, "r", encoding="utf-8") as fh:
    data = json.load(fh)
with open(out_tsv, "w", encoding="utf-8") as fh:
    for item in data.get("entries", []):
        fh.write(f"{item['name']}\t{item['kind']}\t{item['ownerRole']}\n")
with open(exc_file, "a", encoding="utf-8") as fh:
    for name in data.get("excluded", []):
        fh.write(f"{name}\n")
with open(warn_file, "a", encoding="utf-8") as fh:
    for msg in data.get("warnings", []):
        fh.write(f"{msg}\n")
PARSE_SCAN_PY

  local name kind owner_role dst_rel dst_path meta_json
  CURRENT_FAIL_REASON='snapshot_failed'
  while IFS=$'\t' read -r name kind owner_role; do
    [[ -n "$name" ]] || continue
    dst_rel="$group/$name"
    dst_path="$bundle_dir/$dst_rel"
    if [[ "$kind" == sqlite ]]; then
      meta_json=$(
        run_as_owner "$owner_user" "$owner_uid" "$owner_gid" snapshot-sqlite "$src_dir/$name" "$WORK_TMPDIR" \
          | run_as_root_py receive-stream "$dst_path"
      ) || fail "SQLite 在线快照失败：$src_dir/$name"
    elif [[ "$group" == conf || "$group" == dex-conf ]]; then
      local stream_uids=$uid_spec
      if [[ "$TEST_MODE" != 1 ]]; then
        if [[ "$owner_role" == root ]]; then
          stream_uids='0'
        elif [[ "$group" == conf && "$name" != config.json && "$name" != secrets.json && "$name" != login-password && -n "$service_uid" ]]; then
          stream_uids=$service_uid
        fi
      fi
      meta_json=$(
        run_as_root_py stream-file "$src_dir/$name" "$stream_uids" 1048576 \
          | run_as_root_py receive-stream "$dst_path"
      ) || fail "读取配置文件失败：$src_dir/$name"
    elif [[ "$name" == */* ]]; then
      meta_json=$(
        run_as_owner "$owner_user" "$owner_uid" "$owner_gid" stream-subfile "$src_dir" "$name" "$uid_spec" 16777216 \
          | run_as_root_py receive-stream "$dst_path"
      ) || fail "读取子目录状态文件失败：$src_dir/$name"
    else
      meta_json=$(
        run_as_owner "$owner_user" "$owner_uid" "$owner_gid" stream-file "$src_dir/$name" "$uid_spec" 16777216 \
          | run_as_root_py receive-stream "$dst_path"
      ) || fail "读取状态文件失败：$src_dir/$name"
    fi
    "$PYTHON_BIN" -I -B - "$dst_rel" "$group" "$name" "$kind" "$owner_role" "$meta_json" >>"$entries_jsonl" <<'RECORD_ENTRY_PY'
import json, sys
path, group, name, kind, role, raw = sys.argv[1:7]
meta = json.loads(raw)
entry = {
    "path": path,
    "group": group,
    "name": name,
    "kind": kind,
    "size": meta["size"],
    "sha256": meta["sha256"],
    "mode": "0600",
    "ownerRole": role,
}
if "sqliteIntegrity" in meta:
    entry["sqliteIntegrity"] = meta["sqliteIntegrity"]
if "tableCount" in meta:
    entry["tableCount"] = meta["tableCount"]
print(json.dumps(entry, ensure_ascii=False))
RECORD_ENTRY_PY
  done <"$parsed_list"
}

backup_group conf "$CONF_DIR" root 0 0
backup_group dex-conf "$DEX_CONF_DIR" root 0 0
backup_group data "$DATA_DIR" "$SERVICE_USER" "$service_uid" "$service_gid"
backup_group dex-state "$DEX_STATE" "$DEX_USER" "$dex_uid" "$dex_gid"
backup_group market-state "$MARKET_STATE" "$MARKET_USER" "$market_uid" "$market_gid"

if [[ ! -s "$entries_jsonl" ]]; then
  CURRENT_FAIL_REASON='empty_backup'
  fail '未发现任何可备份的配置或数据库文件，已中止以避免生成空归档'
fi
CURRENT_FAIL_REASON='pack_failed'

manifest_path="$bundle_dir/manifest.json"
install -m 600 /dev/null "$manifest_path"
"$PYTHON_BIN" -I -B - \
  "$manifest_path" "$backup_id" "$created_at" "$platform_version" \
  "$CONF_DIR" "$DEX_CONF_DIR" "$DATA_DIR" "$DEX_STATE" "$MARKET_STATE" \
  "$entries_jsonl" "$excluded_file" "$warnings_file" <<'BUILD_MANIFEST_PY'
import json, os, socket, sys

(
    manifest_path,
    backup_id,
    created_at,
    platform_version,
    conf_dir,
    dex_conf_dir,
    data_dir,
    dex_state,
    market_state,
    entries_jsonl,
    excluded_file,
    warnings_file,
) = sys.argv[1:13]

entries = []
with open(entries_jsonl, "r", encoding="utf-8") as fh:
    for line in fh:
        line = line.strip()
        if line:
            entries.append(json.loads(line))
entries.sort(key=lambda e: e["path"])

excluded = []
with open(excluded_file, "r", encoding="utf-8") as fh:
    excluded = sorted({line.strip() for line in fh if line.strip()})

warnings = []
with open(warnings_file, "r", encoding="utf-8") as fh:
    warnings = sorted({line.strip() for line in fh if line.strip()})

manifest = {
    "schemaVersion": 1,
    "backupId": backup_id,
    "createdAt": created_at,
    "hostname": socket.gethostname(),
    "platformVersion": platform_version,
    "sources": {
        "confDir": conf_dir,
        "dexConfDir": dex_conf_dir,
        "dataDir": data_dir,
        "dexStateDir": dex_state,
        "marketStateDir": market_state,
    },
    "entries": entries,
    "excluded": excluded,
    "warnings": warnings,
}
fd = os.open(manifest_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    if os.name == "posix":
        os.fchmod(fd, 0o600)
    os.write(fd, (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode("utf-8"))
    os.fsync(fd)
finally:
    os.close(fd)
BUILD_MANIFEST_PY

archive_tmp="$BACKUP_DIR/.$backup_id.tar.gz.staging.$$"
sha_tmp="$BACKUP_DIR/.$backup_id.tar.gz.sha256.staging.$$"
final_archive="$BACKUP_DIR/$backup_id.tar.gz"
final_sha="$BACKUP_DIR/$backup_id.tar.gz.sha256"

pack_result=$(run_as_root_py pack-archive "$work_dir/stage" "$backup_id" "$archive_tmp" "$sha_tmp") || {
  rm -f -- "$archive_tmp" "$sha_tmp" 2>/dev/null || true
  fail '打包备份归档失败'
}
# 同目录不覆盖移动。部分 mv -n 遇到重名会成功返回但保留源文件。
publish_new() {
  mv -Tn -- "$1" "$2" && [[ ! -e "$1" ]]
}
CURRENT_FAIL_REASON='publish_failed'
if ! publish_new "$sha_tmp" "$final_sha"; then
  fail '发布备份校验文件失败'
fi
sha_tmp=''
if ! publish_new "$archive_tmp" "$final_archive"; then
  rm -f -- "$final_sha" 2>/dev/null || true
  fail '发布备份归档失败'
fi
archive_tmp=''
if ! sync "$BACKUP_DIR"; then
  rm -f -- "$final_archive" "$final_sha" 2>/dev/null || true
  fail '同步备份目录失败'
fi

CURRENT_FAIL_REASON='rotate_failed'
rotate_result=$(run_as_root_py rotate-backups "$BACKUP_DIR" "$BACKUP_KEEP") || fail '本地备份保留轮换失败'
sync "$BACKUP_DIR" || true

entry_count=$(wc -l <"$entries_jsonl" | tr -d '[:space:]')
LOCAL_STATUS_RECORDED=1
record_local_status 1 0 '' "$backup_id" "$entry_count" || true
if [[ "$REMOTE_MODE" == off ]] && ((NO_REMOTE == 0)); then
  record_remote_status none '' '' '' || true
fi
log "本地备份完成：$final_archive（共 $entry_count 项；保留策略：$BACKUP_KEEP 份）"
log "校验与轮换摘要：$pack_result $rotate_result"

# Optional remote sync hook (off by default, fail-closed validation, never logs or exposes credentials)
sync_remote() {
  REMOTE_FAIL_REASON='remote_sync_failed'
  [[ "$REMOTE_MODE" != off ]] || return 0
  [[ -n "$REMOTE_DEST" ]] || { REMOTE_FAIL_REASON='remote_config_invalid'; printf '[tp-backup] 异地同步失败：未配置 TP_BACKUP_REMOTE_DEST\n' >&2; return 1; }
  [[ "$REMOTE_DEST" != -* && "$REMOTE_DEST" =~ ^[A-Za-z0-9._:@/+-]+$ ]] || {
    REMOTE_FAIL_REASON='remote_config_invalid'
    printf '[tp-backup] 异地同步失败：TP_BACKUP_REMOTE_DEST 含非法字符或以 - 开头\n' >&2
    return 1
  }
  case "$REMOTE_MODE" in
    rclone)
      command -v rclone >/dev/null || { REMOTE_FAIL_REASON='remote_tool_missing'; printf '[tp-backup] 异地同步失败：缺少 rclone 命令\n' >&2; return 1; }
      check_private_root_file "$RCLONE_CONFIG" 'rclone 配置文件' || { REMOTE_FAIL_REASON='remote_config_invalid'; return 1; }
      timeout --kill-after=10 "$REMOTE_TIMEOUT" rclone copy --config "$RCLONE_CONFIG" -- "$final_archive" "$REMOTE_DEST" || return 1
      timeout --kill-after=10 "$REMOTE_TIMEOUT" rclone copy --config "$RCLONE_CONFIG" -- "$final_sha" "$REMOTE_DEST" || return 1
      log "异地同步完成（rclone -> $REMOTE_DEST）"
      ;;
    rsync)
      command -v rsync >/dev/null || { REMOTE_FAIL_REASON='remote_tool_missing'; printf '[tp-backup] 异地同步失败：缺少 rsync 命令\n' >&2; return 1; }
      local use_ssh=0 ssh_cmd=''
      if [[ -n "$RSYNC_SSH_KEY" ]] || [[ "$REMOTE_DEST" == *:* && "$REMOTE_DEST" != *::* ]]; then
        use_ssh=1
      fi
      if ((use_ssh)); then
        [[ -n "$RSYNC_KNOWN_HOSTS" && "$RSYNC_KNOWN_HOSTS" =~ ^/[A-Za-z0-9._/+-]+$ ]] || {
          REMOTE_FAIL_REASON='remote_config_invalid'
          printf '[tp-backup] 异地同步失败：TP_BACKUP_RSYNC_KNOWN_HOSTS 须为规范绝对路径\n' >&2
          return 1
        }
        check_trusted_root_file "$RSYNC_KNOWN_HOSTS" 'rsync known_hosts 文件' || { REMOTE_FAIL_REASON='remote_config_invalid'; return 1; }
        ssh_cmd="ssh -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$RSYNC_KNOWN_HOSTS"
        if [[ -n "$RSYNC_SSH_KEY" ]]; then
          [[ "$RSYNC_SSH_KEY" =~ ^/[A-Za-z0-9._/+-]+$ ]] || { REMOTE_FAIL_REASON='remote_config_invalid'; printf '[tp-backup] 异地同步失败：SSH 私钥路径含非法字符\n' >&2; return 1; }
          check_private_root_file "$RSYNC_SSH_KEY" 'rsync SSH 私钥' || { REMOTE_FAIL_REASON='remote_config_invalid'; return 1; }
          ssh_cmd="ssh -i $RSYNC_SSH_KEY -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$RSYNC_KNOWN_HOSTS"
        fi
        timeout --kill-after=10 "$REMOTE_TIMEOUT" rsync -a --chmod=F600 --timeout=60 \
          -e "$ssh_cmd" -- "$final_archive" "$final_sha" "$REMOTE_DEST" || return 1
      else
        timeout --kill-after=10 "$REMOTE_TIMEOUT" rsync -a --chmod=F600 --timeout=60 \
          -- "$final_archive" "$final_sha" "$REMOTE_DEST" || return 1
      fi
      log "异地同步完成（rsync -> $REMOTE_DEST）"
      ;;
  esac
}

if [[ "$REMOTE_MODE" != off ]]; then
  if ! sync_remote; then
    record_remote_status 0 3 "${REMOTE_FAIL_REASON:-remote_sync_failed}" "$backup_id" || true
    printf '[tp-backup] 本地归档已安全保留于 %s，但异地同步（%s）失败，请检查网络或配置\n' "$final_archive" "$REMOTE_MODE" >&2
    exit 3
  fi
  record_remote_status 1 0 '' "$backup_id" || true
fi
