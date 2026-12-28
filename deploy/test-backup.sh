#!/usr/bin/env bash
# shellcheck disable=SC2016,SC2034  # checks are eval-ed on purpose, matching deploy/test-install.sh
# Linux end-to-end acceptance tests for automated backup & restore drill (R3, docs/backup.md):
# - Online SQLite WAL consistency under active writer (wal_autocheckpoint=0)
# - Strict 0600/0700 permissions on backup dir, archive, sidecar checksum, and drill output
# - L207 revocable file exclusion (read-token.json, http-session, access-url)
# - Outer & inner SHA-256 tamper rejection, tar symlink / traversal rejection
# - Source symlink & hardlink rejection (L063 / L201)
# - Retention rotation (--keep) and optional remote sync stubs without secret leakage
# - --dry-run, --drill isolated integrity check, and --apply --confirm-restore with pre-restore snapshot & WAL cleanup
# - install.sh --enable-backup / --disable-backup idempotency in TP_TEST_MODE=1
set -euo pipefail

[[ "$(uname -s)" == Linux ]] || { printf 'deploy/test-backup.sh 只在 Linux 上运行\n' >&2; exit 1; }
root=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d)
wal_pid=''
cleanup() {
  if [[ -n "$wal_pid" ]]; then
    touch "$tmp/wal-stop" 2>/dev/null || true
    wait "$wal_pid" 2>/dev/null || true
  fi
  rm -rf -- "$tmp"
}
trap cleanup EXIT

failures=0
check() {
  if eval "$2"; then
    printf 'ok   %s\n' "$1"
  else
    printf 'FAIL %s\n' "$1"
    if [[ -f "$tmp/out" ]]; then tail -n 12 "$tmp/out"; fi
    failures=$((failures + 1))
  fi
}

# Set up sandbox platform directories
conf_dir="$tmp/etc-tp"
dex_conf_dir="$tmp/etc-dex"
data_dir="$tmp/var-tp"
dex_state="$tmp/var-dex"
market_state="$tmp/var-market"
app_dir="$tmp/opt-tp"
backup_dir="$tmp/backups"
mkdir -p "$conf_dir" "$dex_conf_dir" "$data_dir" "$dex_state" "$market_state" "$app_dir/current"
chmod 750 "$conf_dir"
chmod 755 "$dex_conf_dir"
chmod 700 "$data_dir" "$dex_state" "$market_state"

printf 'v0.306.0 testfixture\n' >"$app_dir/current/VERSION"
printf '{"secretsFile":"%s/secrets.json","port":4720}\n' "$conf_dir" >"$conf_dir/config.json"
printf '{"accounts":{"demo":{"apiKey":"secret-k-1"}}}\n' >"$conf_dir/secrets.json"
printf 'scrypt:fixture-hash\n' >"$conf_dir/login-password"
printf 'HTTPS_PROXY=http://127.0.0.1:7890\n' >"$conf_dir/environment"
printf 'TP_DEX_KEYS=fixture-dex-key\n' >"$dex_conf_dir/keys.env"
printf 'asset-master-key-bytes\n' >"$data_dir/asset-credential.key"
hold_name='crossex-koru-deadbeef0123456789abcdef0123456789abcdef0123456789abcdef01234567.hold'
: >"$data_dir/$hold_name"
printf '{"venue":"lighter"}\n' >"$dex_state/live-keys.json"
printf '{"rank":1}\n' >"$market_state/funding-ranking.json"
# L207 revocable files that MUST NOT enter the backup archive
printf '{"tokens":[{"id":"revoked-1"}]}\n' >"$data_dir/read-token.json"
printf 'session-secret-1\n' >"$data_dir/http-session"
printf 'http://127.0.0.1:4720/?token=abc\n' >"$data_dir/access-url"
: >"$data_dir/.read-token-start-pending"
chmod 600 "$conf_dir/"* "$dex_conf_dir/keys.env" "$data_dir/"* "$dex_state/live-keys.json" "$market_state/funding-ranking.json"

# Seed static SQLite databases (asset + dex)
python3 -I -B - "$data_dir/asset.sqlite" "$dex_state/varlighter.sqlite" <<'PY'
import sqlite3, sys
for idx, path in enumerate(sys.argv[1:]):
    c = sqlite3.connect(path)
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)")
    c.execute("INSERT INTO items VALUES (1, ?)", (f"db-{idx}",))
    c.commit()
    c.close()
PY

# Spawn an active WAL writer keeping uncheckpointed frames in executor-live.sqlite-wal
python3 -I -B - "$data_dir/executor-live.sqlite" "$tmp/wal-ready" "$tmp/wal-stop" <<'PY' &
import os, sqlite3, sys, time
db_path, ready_path, stop_path = sys.argv[1:4]
conn = sqlite3.connect(db_path)
conn.execute("PRAGMA journal_mode=WAL")
conn.execute("PRAGMA wal_autocheckpoint=0")
conn.execute("CREATE TABLE orders (id INTEGER PRIMARY KEY, symbol TEXT NOT NULL, qty INTEGER NOT NULL)")
conn.execute("INSERT INTO orders VALUES (101, 'CL-USDT', 42)")
conn.execute("INSERT INTO orders VALUES (102, 'XAU-USDT', 88)")
conn.commit()
with open(ready_path, "w", encoding="utf-8") as fh:
    fh.write("ready\n")
deadline = time.time() + 60
while not os.path.exists(stop_path) and time.time() < deadline:
    time.sleep(0.05)
conn.close()
PY
wal_pid=$!

for ((i = 0; i < 100; i++)); do
  [[ -f "$tmp/wal-ready" ]] && break
  sleep 0.05
done
check '并发 WAL 写者已就绪且存在未 checkpoint 的 -wal 文件' '[[ -f "$tmp/wal-ready" && -s "$data_dir/executor-live.sqlite-wal" ]]'

run_backup() {
  bash "$root/deploy/backup.sh" --test-mode \
    --app-dir "$app_dir" \
    --conf-dir "$conf_dir" \
    --dex-conf-dir "$dex_conf_dir" \
    --data-dir "$data_dir" \
    --dex-state-dir "$dex_state" \
    --market-state-dir "$market_state" \
    --backup-dir "$backup_dir" \
    "$@" >"$tmp/out" 2>&1
}

run_restore() {
  bash "$root/deploy/restore.sh" --test-mode \
    --app-dir "$app_dir" \
    --conf-dir "$conf_dir" \
    --dex-conf-dir "$dex_conf_dir" \
    --data-dir "$data_dir" \
    --dex-state-dir "$dex_state" \
    --market-state-dir "$market_state" \
    "$@" >"$tmp/out" 2>&1
}

# 1. Online backup with active WAL writer
stamp1=20261218T010000Z
run_backup --stamp "$stamp1" --keep 5 && status=0 || status=$?
archive1="$backup_dir/tp-backup-$stamp1.tar.gz"
status_dir="$app_dir/backup-status"
status_file="$status_dir/status.json"
check '并发 WAL 写入期间在线备份成功' '[[ $status -eq 0 && -f "$archive1" && -f "$archive1.sha256" ]]'
check '备份目录为 700 且归档与外层校验文件均为 600' '[[ "$(stat -c %a "$backup_dir")" == 700 && "$(stat -c %a "$archive1")" == 600 && "$(stat -c %a "$archive1.sha256")" == 600 ]]'
check '#258 本地备份原子写出 0755/0644 脱敏状态与 0600 锁文件且不含敏感路径' '[[ "$(stat -c %a "$status_dir")" == 755 && "$(stat -c %a "$status_file")" == 644 && "$(stat -c %a "$status_dir/.status.lock")" == 600 ]] && ! grep -Fq "$tmp" "$status_file" && python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d[\"schemaVersion\"]==1 and d[\"local\"][\"ok\"] is True and d[\"local\"][\"backupId\"]==\"tp-backup-$stamp1\" and d[\"local\"][\"lastSuccessAt\"] and d[\"remote\"][\"enabled\"] is False, d" "$status_file"'
check '并发 WAL 写者仍持有原 -wal 文件未受干扰' '[[ -s "$data_dir/executor-live.sqlite-wal" ]]'
touch "$tmp/wal-stop"
wait "$wal_pid"
wal_pid=''

# #260 显式重名在发布前拒绝，新目标失败只回收本次已发布的文件。
publish_bin="$tmp/publish-bin"
mkdir "$publish_bin"
cp "$archive1" "$tmp/original.tar.gz"
cp "$archive1.sha256" "$tmp/original.sha256"
cat >"$publish_bin/mv" <<'STUB'
#!/usr/bin/env bash
case "${!#}" in
  *.tar.gz.sha256) step=sha ;;
  *.tar.gz) step=archive ;;
  *) step=other ;;
esac
if [[ "$step" == "$TP_TEST_FAIL_PUBLISH" ]]; then exit 1; fi
exec /usr/bin/mv "$@"
STUB
cat >"$publish_bin/sync" <<'STUB'
#!/usr/bin/env bash
if [[ "$TP_TEST_FAIL_PUBLISH" == sync ]]; then exit 1; fi
exec /usr/bin/sync "$@"
STUB
chmod 700 "$publish_bin/mv" "$publish_bin/sync"
failed_stamp=20261218T010011Z
failed_archive="$backup_dir/tp-backup-$failed_stamp.tar.gz"
for fault in sha archive sync; do
  TP_TEST_FAIL_PUBLISH="$fault" PATH="$publish_bin:$PATH" run_backup --stamp "$stamp1" --keep 1 && status=0 || status=$?
  check "原备份重名先于 $fault 失败且不受损" '[[ $status -ne 0 ]] && grep -q "备份时间戳已占用" "$tmp/out" && cmp "$tmp/original.tar.gz" "$archive1" && cmp "$tmp/original.sha256" "$archive1.sha256"'
  TP_TEST_FAIL_PUBLISH="$fault" PATH="$publish_bin:$PATH" run_backup --stamp "$failed_stamp" --keep 1 && status=0 || status=$?
  check "新备份 $fault 失败无孤儿且不轮换" '[[ $status -ne 0 && ! -e "$failed_archive" && ! -e "$failed_archive.sha256" ]] && grep -Eq "(发布备份校验文件|发布备份归档|同步备份目录)失败" "$tmp/out" && cmp "$tmp/original.tar.gz" "$archive1" && cmp "$tmp/original.sha256" "$archive1.sha256"'
done
ln -s -- missing "$failed_archive.sha256"
run_backup --stamp "$failed_stamp" && status=0 || status=$?
check '只有悬空摘要也保留旧目标' '[[ $status -ne 0 && -L "$failed_archive.sha256" && ! -e "$failed_archive" ]] && grep -q "备份时间戳已占用" "$tmp/out"'
rm -- "$failed_archive.sha256"

# 2. --dry-run and --drill verify WAL consistency, L207 exclusion, and secret preservation
run_restore --dry-run "$archive1" && status=0 || status=$?
check '--dry-run 只读核验通过且输出正式恢复指引' '[[ $status -eq 0 ]] && grep -q "校验通过（dry-run" "$tmp/out" && grep -q "受控生产恢复指引" "$tmp/out"'
drill_ok_at=$(python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d['drill']['ok'] is True and d['drill']['mode']=='dry-run' and d['drill']['lastSuccessAt']; print(d['drill']['lastSuccessAt'])" "$status_file")

drill_dir="$tmp/drill-1"
run_restore --drill "$drill_dir" "$archive1" && status=0 || status=$?
check '--drill 隔离演练通过且生成 600 演练报告' '[[ $status -eq 0 && "$(stat -c %a "$drill_dir")" == 700 && "$(stat -c %a "$drill_dir/drill-report.json")" == 600 && "$(stat -c %a "$drill_dir/data/executor-live.sqlite")" == 600 ]]'
drill_ok_at=$(python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d['drill']['ok'] is True and d['drill']['mode']=='drill' and d['drill']['lastSuccessAt']; print(d['drill']['lastSuccessAt'])" "$status_file")
check '--drill 恢复的 executor-live.sqlite 完整包含未 checkpoint 的 WAL 记录' 'python3 -I -B -c "import sqlite3, sys; rows = sqlite3.connect(sys.argv[1]).execute(\"SELECT id, symbol, qty FROM orders ORDER BY id\").fetchall(); assert rows == [(101, \"CL-USDT\", 42), (102, \"XAU-USDT\", 88)], rows" "$drill_dir/data/executor-live.sqlite"'
check '--drill 保留资产凭据密钥、CrossEx .hold 闭锁标记与 DEX 密钥且排除 L207 可吊销令牌/会话' '[[ -f "$drill_dir/data/asset-credential.key" && -f "$drill_dir/data/$hold_name" && -f "$drill_dir/dex-conf/keys.env" && -f "$drill_dir/dex-state/live-keys.json" && ! -e "$drill_dir/data/read-token.json" && ! -e "$drill_dir/data/http-session" && ! -e "$drill_dir/data/access-url" && ! -e "$drill_dir/data/.read-token-start-pending" ]]'

run_restore --drill "$drill_dir" "$archive1" && status=0 || status=$?
check '--drill 拒绝写入非空目标目录' '[[ $status -ne 0 ]] && grep -q "非空" "$tmp/out"'
run_restore --drill "$data_dir/inside-prod" "$archive1" && status=0 || status=$?
check '--drill 拒绝与生产数据目录重叠' '[[ $status -ne 0 ]] && grep -q "不得位于生产目录" "$tmp/out"'

# 3. Outer & inner SHA-256 tamper rejection and tar symlink rejection
tampered_outer="$tmp/tampered-outer.tar.gz"
cp "$archive1" "$tampered_outer"
printf 'X' >>"$tampered_outer"
sed "s|tp-backup-$stamp1.tar.gz|tampered-outer.tar.gz|" "$archive1.sha256" >"$tampered_outer.sha256"
run_restore --dry-run "$tampered_outer" && status=0 || status=$?
check '外层归档字节被篡改时拒绝恢复' '[[ $status -ne 0 ]] && grep -q "外层 SHA-256 校验失败" "$tmp/out"'
check '#258 演练失败记录 drill.ok=false 且不刷新原 drill.lastSuccessAt' 'python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d[\"drill\"][\"ok\"] is False and d[\"drill\"][\"reason\"]==\"verify_failed\" and d[\"drill\"][\"lastSuccessAt\"]==sys.argv[2], d" "$status_file" "$drill_ok_at"'

rm -f "$tampered_outer.sha256"
run_restore --dry-run "$tampered_outer" && status=0 || status=$?
check '缺少外层 .sha256 校验文件时拒绝恢复' '[[ $status -ne 0 ]] && grep -q "缺少外层校验文件" "$tmp/out"'

tampered_inner="$tmp/tampered-inner.tar.gz"
python3 -I -B - "$archive1" "$tampered_inner" <<'PY'
import hashlib, io, os, sys, tarfile
src, dst = sys.argv[1:3]
with tarfile.open(src, "r:gz") as tin, tarfile.open(dst, "w:gz") as tout:
    for m in tin.getmembers():
        if m.name.endswith("/conf/config.json"):
            data = b'{"tampered":true}\n'
            m.size = len(data)
            tout.addfile(m, io.BytesIO(data))
        elif m.isreg():
            tout.addfile(m, tin.extractfile(m))
        else:
            tout.addfile(m)
with open(dst, "rb") as fh:
    digest = hashlib.sha256(fh.read()).hexdigest()
with open(dst + ".sha256", "w", encoding="utf-8") as fh:
    fh.write(f"{digest}  {os.path.basename(dst)}\n")
PY
run_restore --dry-run "$tampered_inner" && status=0 || status=$?
check '外层摘要伪造一致但内层文件被篡改时拒绝恢复' '[[ $status -ne 0 ]] && grep -q "内层 SHA-256 校验失败" "$tmp/out"'

symlink_tar="$tmp/symlink-tar.tar.gz"
python3 -I -B - "$symlink_tar" <<'PY'
import hashlib, os, sys, tarfile
dst = sys.argv[1]
with tarfile.open(dst, "w:gz") as tf:
    ti = tarfile.TarInfo("tp-backup-20261218T010000Z/data/evil.sqlite")
    ti.type = tarfile.SYMTYPE
    ti.linkname = "/etc/passwd"
    tf.addfile(ti)
with open(dst, "rb") as fh:
    digest = hashlib.sha256(fh.read()).hexdigest()
with open(dst + ".sha256", "w", encoding="utf-8") as fh:
    fh.write(f"{digest}  {os.path.basename(dst)}\n")
PY
run_restore --dry-run "$symlink_tar" && status=0 || status=$?
check '归档内含符号链接成员时拒绝解压' '[[ $status -ne 0 ]] && grep -q "拒绝归档内的符号链接" "$tmp/out"'

# 4. Source symlink, hardlink, and insecure backup.conf rejection (L063 / L201)
ln -s "$conf_dir/config.json" "$data_dir/evil-link.sqlite"
run_backup --stamp 20261218T010001Z && status=0 || status=$?
rm -f "$data_dir/evil-link.sqlite"
check '数据目录出现符号链接 SQLite 时拒绝备份' '[[ $status -ne 0 ]] && grep -q "拒绝数据库或旁路符号链接" "$tmp/out"'

printf 'external-target\n' >"$tmp/outside.json"
ln "$tmp/outside.json" "$data_dir/hardlinked.json"
run_backup --stamp 20261218T010002Z && status=0 || status=$?
rm -f "$data_dir/hardlinked.json"
check '数据目录出现多硬链接文件时拒绝备份' '[[ $status -ne 0 ]] && grep -q "拒绝多硬链接文件" "$tmp/out"'

bad_conf="$tmp/bad-backup.conf"
printf 'TP_BACKUP_KEEP=5\n' >"$bad_conf"
chmod 644 "$bad_conf"
run_backup --config "$bad_conf" --stamp 20261218T010003Z && status=0 || status=$?
check '权限过宽（0644）的 backup.conf 被拒绝' '[[ $status -ne 0 ]] && grep -q "权限过宽" "$tmp/out"'

ro_work="$tmp/ro-work-tmpdir"
mkdir -p "$ro_work"
chmod 500 "$ro_work"
TP_BACKUP_WORK_TMPDIR="$ro_work" run_backup --stamp 20261218T010004Z && status=0 || status=$?
check 'TP_BACKUP_WORK_TMPDIR 不可写时拒绝静默回退 /tmp' '[[ $status -ne 0 ]] && grep -Eq "禁止静默回退 /tmp|无法在 .* 创建私有暂存目录" "$tmp/out"'
python3 -I -B - "$root/deploy/backup.sh" "$tmp/extracted-backup-helper.py" <<'PY'
import sys
src = open(sys.argv[1], encoding="utf-8").read()
marker = "<<'TP_BACKUP_PY'\n"
start = src.index(marker) + len(marker)
end = src.index("\nTP_BACKUP_PY\n", start)
open(sys.argv[2], "w", encoding="utf-8").write(src[start:end] + "\n")
PY
python3 -I -B "$tmp/extracted-backup-helper.py" snapshot-sqlite "$data_dir/asset.sqlite" "$ro_work" >"$tmp/snap-out" 2>&1 && snap_status=0 || snap_status=$?
chmod 700 "$ro_work"
check 'cmd_snapshot_sqlite 遇不可写 TP_BACKUP_WORK_TMPDIR 精确拒绝（禁止静默回退 /tmp）' '[[ $snap_status -ne 0 ]] && grep -q "禁止静默回退 /tmp" "$tmp/snap-out"'

# 5. Retention rotation (--keep 2) preserves unrelated files
printf 'keep-me\n' >"$backup_dir/unrelated-note.txt"
chmod 600 "$backup_dir/unrelated-note.txt"
run_backup --stamp 20261218T020000Z --keep 2 && status2=0 || status2=$?
run_backup --stamp 20261218T030000Z --keep 2 && status3=0 || status3=$?
check '保留份数轮换（--keep 2）仅清理最旧托管备份并保留无关文件' '[[ $status2 -eq 0 && $status3 -eq 0 && ! -e "$archive1" && ! -e "$archive1.sha256" && -f "$backup_dir/tp-backup-20261218T020000Z.tar.gz" && -f "$backup_dir/tp-backup-20261218T030000Z.tar.gz" && -f "$backup_dir/unrelated-note.txt" ]]'

# 6. Optional remote sync hook (rclone stub without secret leak, and exit 3 preserving local archive on error)
stub_bin="$tmp/stub-bin"
remote_store="$tmp/remote-store"
mkdir -p "$stub_bin" "$remote_store"
cat >"$stub_bin/rclone" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
# rclone copy --config <conf> -- <src> <dest>
src=$5
dest=$6
cp -- "$src" "$dest/"
SH
chmod 700 "$stub_bin/rclone"
rclone_conf="$tmp/rclone.conf"
printf '[offsite]\ntoken = SUPER_SECRET_RCLONE_TOKEN_999\n' >"$rclone_conf"
chmod 600 "$rclone_conf"
remote_conf="$tmp/remote.conf"
cat >"$remote_conf" <<EOF
TP_BACKUP_KEEP=5
TP_BACKUP_REMOTE_MODE=rclone
TP_BACKUP_REMOTE_DEST=$remote_store
TP_BACKUP_RCLONE_CONFIG=$rclone_conf
EOF
chmod 600 "$remote_conf"
PATH="$stub_bin:$PATH" run_backup --config "$remote_conf" --stamp 20261218T040000Z && status=0 || status=$?
check '开启 rclone 钩子时同步归档与校验文件且绝不泄露配置密钥' '[[ $status -eq 0 && -f "$remote_store/tp-backup-20261218T040000Z.tar.gz" && -f "$remote_store/tp-backup-20261218T040000Z.tar.gz.sha256" ]] && ! grep -q "SUPER_SECRET_RCLONE_TOKEN_999" "$tmp/out"'
remote_ok_at=$(python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d['remote']['enabled'] is True and d['remote']['ok'] is True and d['remote']['lastSuccessAt']; print(d['remote']['lastSuccessAt'])" "$status_file")

chmod 644 "$rclone_conf"
PATH="$stub_bin:$PATH" run_backup --config "$remote_conf" --stamp 20261218T050000Z && status=0 || status=$?
check '异地凭据权限过宽时以退出码 3 失败并保留已落盘的本地归档' '[[ $status -eq 3 && -f "$backup_dir/tp-backup-20261218T050000Z.tar.gz" && -f "$backup_dir/tp-backup-20261218T050000Z.tar.gz.sha256" ]]'
check '#258 异地失败时保持 local.ok=true、remote.lastSuccessAt 不刷新且零路径/密钥泄露' '! grep -Fq "$remote_store" "$status_file" && ! grep -Fq "SUPER_SECRET_RCLONE_TOKEN_999" "$status_file" && python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d[\"local\"][\"ok\"] is True and d[\"local\"][\"backupId\"]==\"tp-backup-20261218T050000Z\" and d[\"remote\"][\"ok\"] is False and d[\"remote\"][\"exitCode\"]==3 and d[\"remote\"][\"lastSuccessAt\"]==sys.argv[2], d" "$status_file" "$remote_ok_at"'

# 6a. --no-remote preserves existing remote section, and read-only backup-status never alters exit code 0 or 3
PATH="$stub_bin:$PATH" run_backup --config "$remote_conf" --no-remote --stamp 20261218T051000Z && status=0 || status=$?
check '#258 单次 --no-remote 保留既有 remote 段落不改写为 disabled' '[[ $status -eq 0 ]] && python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d[\"local\"][\"ok\"] is True and d[\"remote\"][\"enabled\"] is True and d[\"remote\"][\"ok\"] is False, d" "$status_file"'

chmod 555 "$status_dir"
PATH="$stub_bin:$PATH" run_backup --config "$remote_conf" --no-remote --stamp 20261218T051500Z && status_ok=0 || status_ok=$?
PATH="$stub_bin:$PATH" run_backup --config "$remote_conf" --stamp 20261218T052000Z && status_rem=0 || status_rem=$?
chmod 755 "$status_dir"
check '#258 backup-status 不可写仅记警告，绝不改变成功(0)与异地失败(3)退出码' '[[ $status_ok -eq 0 && $status_rem -eq 3 && -f "$backup_dir/tp-backup-20261218T051500Z.tar.gz" && -f "$backup_dir/tp-backup-20261218T052000Z.tar.gz" ]]'

# 6b. rsync over SSH passes UserKnownHostsFile / BatchMode / StrictHostKeyChecking without touching /root/.ssh
cat >"$stub_bin/rsync" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >"${TP_TEST_RSYNC_LOG:?}"
SH
chmod 700 "$stub_bin/rsync"
known_hosts="$tmp/known_hosts"
printf 'backup.example.invalid ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITEST\n' >"$known_hosts"
chmod 600 "$known_hosts"
rsync_conf="$tmp/rsync.conf"
cat >"$rsync_conf" <<EOF
TP_BACKUP_KEEP=5
TP_BACKUP_REMOTE_MODE=rsync
TP_BACKUP_REMOTE_DEST=backup@backup.example.invalid:/srv/tp-backups
TP_BACKUP_RSYNC_KNOWN_HOSTS=$known_hosts
EOF
chmod 600 "$rsync_conf"
rsync_log="$tmp/rsync-args.log"
TP_TEST_RSYNC_LOG="$rsync_log" PATH="$stub_bin:$PATH" run_backup --config "$rsync_conf" --stamp 20261218T053000Z && status=0 || status=$?
check 'rsync 远端同步（即使未配私钥）统一强制 BatchMode、StrictHostKeyChecking 与独立 known_hosts' '[[ $status -eq 0 && -f "$rsync_log" ]] && grep -Fq "BatchMode=yes" "$rsync_log" && grep -Fq "StrictHostKeyChecking=yes" "$rsync_log" && grep -Fq "UserKnownHostsFile=$known_hosts" "$rsync_log"'

chmod 666 "$known_hosts"
TP_TEST_RSYNC_LOG="$rsync_log" PATH="$stub_bin:$PATH" run_backup --config "$rsync_conf" --stamp 20261218T054000Z && status=0 || status=$?
check 'known_hosts 组/他人可写时 rsync 钩子以退出码 3 失败并保留本地归档' '[[ $status -eq 3 && -f "$backup_dir/tp-backup-20261218T054000Z.tar.gz" ]]'

# 7. Controlled production restore (--apply) with pre-restore snapshot, symlink rejection, & stale WAL / L207 cleanup
archive_latest="$backup_dir/tp-backup-20261218T054000Z.tar.gz"
run_restore --apply "$archive_latest" && status=0 || status=$?
check '--apply 未带 --confirm-restore 时拒绝覆盖生产目录' '[[ $status -eq 2 ]] && grep -q -- "--confirm-restore" "$tmp/out"'

# Symlink planted in production data dir must fail closed before replacing production files
ln -s "$conf_dir/config.json" "$data_dir/planted-link"
run_restore --apply "$archive_latest" --confirm-restore --pre-restore-dir "$tmp/pre-sym-reject" && status=0 || status=$?
rm -f "$data_dir/planted-link"
check '--apply 检测到生产目录存在符号链接时拒绝继续（L201）' '[[ $status -ne 0 ]] && grep -q "符号链接" "$tmp/out"'

# Mutate production DB (with WAL) and config + plant stale read-token.json & access-url + delete .hold
printf '{"mutated":true}\n' >"$conf_dir/config.json"
printf '{"tokens":[{"id":"stale-token"}]}\n' >"$data_dir/read-token.json"
printf 'http://127.0.0.1:4720/?token=stale\n' >"$data_dir/access-url"
rm -f "$data_dir/$hold_name"
python3 -I -B - "$data_dir/executor-live.sqlite" <<'PY'
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
c.execute("PRAGMA journal_mode=WAL")
c.execute("PRAGMA wal_autocheckpoint=0")
c.execute("DELETE FROM orders")
c.execute("INSERT INTO orders VALUES (999, 'BAD', 1)")
c.commit()
# Intentionally leave WAL frames present by not checkpointing before exit
PY
pre_dir="$tmp/pre-restore-snap"
run_restore --apply "$archive_latest" --confirm-restore --pre-restore-dir "$pre_dir" && status=0 || status=$?
check '--apply --confirm-restore 成功恢复生产文件与 .hold、保留现场并清理旧 WAL 与全部 4 个 L207 凭据文件' '[[ $status -eq 0 && -d "$pre_dir" && "$(stat -c %a "$pre_dir")" == 700 && -f "$pre_dir/conf/config.json" && -f "$data_dir/$hold_name" && ! -e "$data_dir/executor-live.sqlite-wal" && ! -e "$data_dir/read-token.json" && ! -e "$data_dir/http-session" && ! -e "$data_dir/access-url" && ! -e "$data_dir/.read-token-start-pending" && "$(stat -c %a "$data_dir/executor-live.sqlite")" == 600 ]] && grep -q "\"mutated\":true" "$pre_dir/conf/config.json" && grep -q "\"port\":4720" "$conf_dir/config.json"'
check '正式恢复后生产 executor-live.sqlite 回到备份前真实订单行' 'python3 -I -B -c "import sqlite3, sys; rows = sqlite3.connect(sys.argv[1]).execute(\"SELECT id, symbol, qty FROM orders ORDER BY id\").fetchall(); assert rows == [(101, \"CL-USDT\", 42), (102, \"XAU-USDT\", 88)], rows" "$data_dir/executor-live.sqlite"'

# 8. install.sh --enable-backup / --disable-backup idempotency (TP_TEST_MODE=1)
if [[ -f "$root/web/dist/index.html" && -f "$root/src/core/lighter-signer/lighter-signer.wasm" ]]; then
  # shellcheck source=deploy/ci-sign-fixture.sh
  source "$root/deploy/ci-sign-fixture.sh"
  inst_tmp="$tmp/install-sandbox"
  mkdir -p "$inst_tmp"
  ci_init_signer "$inst_tmp"
  src_copy="$inst_tmp/src"
  mkdir -p "$src_copy/deploy/main-watch" "$src_copy/web" "$src_copy/scripts"
  cp "$root/deploy/main-watch/main_watch.py" "$src_copy/deploy/main-watch/"
  cp -R "$root/src" "$root/package.json" "$root/README.md" "$src_copy/"
  cp -R "$root/web/dist" "$src_copy/web/"
  cp "$root/scripts/variational-balance.py" "$root/scripts/variational-request.py" "$root/scripts/import-workbook.py" "$root/scripts/apyx-rollback-config.ts" "$src_copy/scripts/"
  cp "$root/deploy/"{package.sh,component-digests.mjs,install.sh,install-watch.sh,install-mev-worker.sh,backup.sh,restore.sh,trading-platform-backup.service,trading-platform-backup.timer,trading-platform-crowdsec.service,trading-platform-crowdsec.timer,trading-platform.service,trading-platform-control.service,trading-platform-market.service,trading-platform-dex.service,trading-platform-mev-worker.service,trading-platform-import.service,trading-platform-import.path,trading-platform-update.service,trading-platform-update.path,config.example.json,secrets.example.json} "$src_copy/deploy/"
  ci_pin_fixture_key "$src_copy/deploy/"{install.sh,install-watch.sh,install-mev-worker.sh} "$src_copy/src/service/update-manifest.ts"
  sed -i 's/gzip -n -9/gzip -n -1/' "$src_copy/deploy/package.sh"
  bash "$src_copy/deploy/package.sh" "$inst_tmp/pkg" >/dev/null
  ci_sign_release "$inst_tmp/pkg" "v$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).version' "$root/package.json")"

  run_inst() {
    TP_TEST_MODE=1 TP_NODE_BIN="$(command -v node)" \
      TP_APP_DIR="$inst_tmp/opt" TP_CONF_DIR="$inst_tmp/etc" TP_DATA_DIR="$inst_tmp/var" \
      TP_UNIT_FILE="$inst_tmp/units/trading-platform.service" TP_IMPORT_DIR="$inst_tmp/import" \
      TP_UPDATE_DIR="$inst_tmp/update" TP_DEX_CONF_DIR="$inst_tmp/etc-dex" \
      TP_BACKUP_DIR="$inst_tmp/backups" TP_BACKUP_CONF_DIR="$inst_tmp/etc-backup" \
      bash "$inst_tmp/pkg/install.sh" "$@" >"$tmp/out" 2>&1
  }
  mkdir -p "$inst_tmp/units"
  run_inst --package "$inst_tmp/pkg" && status=0 || status=$?
  check 'install.sh 默认安装不自动开启备份定时器（兼容既有部署）' '[[ $status -eq 0 && ! -e "$inst_tmp/units/trading-platform-backup.timer" && ! -e "$inst_tmp/backups" ]]'

  run_inst --enable-backup --backup-keep 7 && status=0 || status=$?
  check 'install.sh --enable-backup 幂等渲染并安装备份定时单元与 0600 配置' '[[ $status -eq 0 && -f "$inst_tmp/units/trading-platform-backup.service" && -f "$inst_tmp/units/trading-platform-backup.timer" && "$(stat -c %a "$inst_tmp/backups")" == 700 && "$(stat -c %a "$inst_tmp/etc-backup/backup.conf")" == 600 && "$(stat -c %a "$inst_tmp/opt/backup-status")" == 755 && "$(stat -c %a "$inst_tmp/opt/backup-status/schedule.json")" == 644 ]] && ! grep -q "@" "$inst_tmp/units/trading-platform-backup.service" && grep -Fxq "TP_BACKUP_KEEP=7" "$inst_tmp/etc-backup/backup.conf"'
  sched_enabled_at=$(python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d['enabled'] is True and d['enabledAt']; print(d['enabledAt'])" "$inst_tmp/opt/backup-status/schedule.json")

  run_inst --enable-backup --backup-keep 7 && status=0 || status=$?
  check '重复执行 --enable-backup 无变化' '[[ $status -eq 0 ]] && grep -q "无变化" "$tmp/out" && python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d[\"enabled\"] is True and d[\"enabledAt\"]==sys.argv[2], d" "$inst_tmp/opt/backup-status/schedule.json" "$sched_enabled_at"'

  # Routine re-run without TP_BACKUP_DIR / TP_BACKUP_CONF_DIR preserves custom backup paths from managed unit
  TP_TEST_MODE=1 TP_NODE_BIN="$(command -v node)" \
    TP_APP_DIR="$inst_tmp/opt" TP_CONF_DIR="$inst_tmp/etc" TP_DATA_DIR="$inst_tmp/var" \
    TP_UNIT_FILE="$inst_tmp/units/trading-platform.service" TP_IMPORT_DIR="$inst_tmp/import" \
    TP_UPDATE_DIR="$inst_tmp/update" TP_DEX_CONF_DIR="$inst_tmp/etc-dex" \
    bash "$inst_tmp/pkg/install.sh" --package "$inst_tmp/pkg" >"$tmp/out" 2>&1 && status=0 || status=$?
  check '常规重装未传 TP_BACKUP_* 时自动沿用已装单元的自定义备份目录与配置目录' '[[ $status -eq 0 ]] && grep -Fq -- "--backup-dir $inst_tmp/backups" "$inst_tmp/units/trading-platform-backup.service" && grep -Fq -- "--optional-config $inst_tmp/etc-backup/backup.conf" "$inst_tmp/units/trading-platform-backup.service"'

  printf 'archive-placeholder\n' >"$inst_tmp/backups/tp-backup-20261218T000000Z.tar.gz"
  chmod 600 "$inst_tmp/backups/tp-backup-20261218T000000Z.tar.gz"
  run_inst --disable-backup && status=0 || status=$?
  check 'install.sh --disable-backup 撤下定时单元且保留已有历史归档' '[[ $status -eq 0 && ! -e "$inst_tmp/units/trading-platform-backup.timer" && ! -e "$inst_tmp/units/trading-platform-backup.service" && -f "$inst_tmp/backups/tp-backup-20261218T000000Z.tar.gz" && "$(stat -c %a "$inst_tmp/opt/backup-status/schedule.json")" == 644 ]] && python3 -I -B -c "import json,sys; d=json.load(open(sys.argv[1])); assert d[\"enabled\"] is False and d[\"disabledAt\"], d" "$inst_tmp/opt/backup-status/schedule.json"'

  run_inst --package "$inst_tmp/pkg" && status=0 || status=$?
  check '--disable-backup 后常规重装保持停用，不因残留 backup.conf 自动重开' '[[ $status -eq 0 && ! -e "$inst_tmp/units/trading-platform-backup.timer" && -f "$inst_tmp/etc-backup/backup.conf" ]]'
fi

if ((failures > 0)); then
  printf '%d 项灾备验收失败\n' "$failures" >&2
  exit 1
fi
printf '全部灾备备份与恢复演练验收通过\n'
