#!/usr/bin/env bash
# Sourced in a subshell by the disposable systemd dex-handoff scenario, using its active services and verified packages.
# shellcheck disable=SC2154  # Paths, service names and probe functions come from that scenario.
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then echo 'Run deploy/test-platform-systemd.sh dex-handoff on the disposable CI runner.' >&2; exit 2; fi

before_split="$fixture/v0.89.0"
download_release "$before_split"
bash "$source/deploy/install.sh" --package "$before_split" >"$fixture/out" 2>&1
login
assert_page v0.89.0
echo 'Checking interrupted DEX database handoffs from and to the last in-process writer'

# Both releases use leg_positions. Keep one unconfigured simulated pair open and change its quantity on the authoritative
# side between attempts. An older snapshot has the very same table, row count and ID, so an equality check must read its value.
position() {
  runuser -u "$1" -- python3 - "$2" "$3" "$4" <<'PY'
import json, os, pathlib, re, sqlite3, sys
directory, action, wanted = pathlib.Path(sys.argv[1]), sys.argv[2], int(sys.argv[3])
file = directory / "varlighter.sqlite"
ident, symbol = "ci-handoff-open", "var:CI-HANDOFF|rh:CI-HANDOFF"
value = dict(id=ident, symbol=symbol, direction="a_rich", openedAt=1, qty=wanted,
             notionalUsd=100*wanted, entrySpread=10, entryBaseline=0, entryRegime="weekday",
             aEntry=101, bEntry=100, estimated=False, ratio=1, aFeeBps=0, bFeeBps=0)
def has_position(path, immutable=False):
    uri = path.as_uri() + ("?mode=ro&immutable=1" if immutable else "?mode=ro")
    db = sqlite3.connect(uri, uri=True, timeout=2)
    try:
        row = db.execute("SELECT symbol,json FROM leg_positions WHERE id=?", (ident,)).fetchone()
        return bool(row and row[0] == symbol and json.loads(row[1]) == value)
    finally:
        db.close()
if action == "backup":
    backups = (p for p in directory.iterdir() if re.fullmatch(r"varlighter\.sqlite\.bak-\d{8}T\d{6}Z", p.name))
    for p in backups:
        try:
            if has_position(p, True): break
        except sqlite3.OperationalError:
            continue  # Older fixtures may predate leg_positions.
    else:
        sys.exit(f"No archived database contains the expected position of {wanted}")
elif action in ("read", "main"):
    if not has_position(file, action == "main"): sys.exit(f"{file}: expected position {wanted} ({action})")
else:
    assert action in ("write", "wal") and file.is_file()
    db = sqlite3.connect(file, timeout=5)
    assert db.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
    db.execute("PRAGMA wal_autocheckpoint=0")
    if action == "wal": assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
    db.execute("INSERT OR REPLACE INTO leg_positions(id,symbol,json) VALUES (?,?,?)", (ident, symbol, json.dumps(value)))
    db.commit()
    if action == "wal":
        assert pathlib.Path(str(file) + "-wal").stat().st_size > 32
        os._exit(0)  # Leave a committed WAL transaction without a final SQLite close/checkpoint.
    db.close()
PY
}

# Verify the process that actually opened the inode for writing, including after the old executor returns.
has_write_fd() {
  local process=$1 file=$2 fd flags
  for fd in "/proc/$process/fd/"[0-9]*; do
    [[ "$fd" -ef "$file" ]] || continue
    flags=$(awk '/^flags:/{print $2}' "/proc/$process/fdinfo/${fd##*/}") || continue
    [[ -n "$flags" ]] && (( (8#$flags & 3) != 0 )) && return 0
  done
  return 1
}
only_writer() {
  local owner=$1 directory=$2 other=$3 unit process
  [[ $(stat -c %U "$directory/varlighter.sqlite") == "$owner" ]]
  has_write_fd "$(pid "$owner")" "$directory/varlighter.sqlite"
  for unit in "$service" "$dex" "$control" "$market"; do
    if [[ "$unit" != "$owner" ]] && runuser -u "$unit" -- test -w "$directory/varlighter.sqlite"; then
      echo "$unit has write access to $owner's database" >&2; return 1
    fi
    process=$(pid "$unit") || continue
    if [[ "$unit" != "$owner" ]] && has_write_fd "$process" "$directory/varlighter.sqlite"; then
      echo "$unit also has the authoritative database open for writing" >&2; return 1
    fi
    if has_write_fd "$process" "$other/varlighter.sqlite"; then
      echo "$unit still has the stale copy open for writing" >&2; return 1
    fi
  done
}

# These hooks exist only in this test's installer copy. A normal failed activation automatically rolls back, and TERM
# is deferred until health checks finish. KILL at the named point leaves the same on-disk state a retry would see.
cut_dir="$app/.ci-dex-handoff"
mkdir -m 755 "$cut_dir"
cat >"$cut_dir/rename.cjs" <<'JS'
const fs = require('node:fs');
const { basename, join } = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (basename(to) === 'varlighter.sqlite' && fs.existsSync(join(__dirname, 'replace'))) {
    fs.writeSync(2, 'CI interrupted before installing the verified database\n');
    process.exit(86);
  }
  return rename(from, to);
};
syncBuiltinESMExports();
JS
installer="$fixture/install-handoff.sh"
cat >"$installer" <<'SH'
ci_interrupt() {
  if [[ -f "$APP_DIR/.ci-dex-handoff/$1" ]]; then
    printf 'CI stopped handoff at %s\n' "$1" >&2
    kill -KILL "$$"
  fi
}
set_dex_db() {
  if [[ $1 == dex ]]; then ci_interrupt copied; fi
  if [[ $1 == executor ]]; then ci_interrupt copied-back; fi
  ci_set_owner "$@" || return 1
  ci_interrupt "marked-$1"
}
copy_dex_db() {
  printf 'CI selected DEX handoff tool %s\n' "$1" >&2
  if ci_copy_database "$@"; then return 0; fi
  if grep -Fxq 'CI interrupted before installing the verified database' "$work_dir/move-db.log"; then ci_interrupt replace; fi
  return 1
}
SH
# shellcheck disable=SC2016  # Match literal commands in the installer, not the current shell's variables.
for anchor in 'set_dex_db() {' 'copy_dex_db() {' '"$NODE_BIN" "$tool" import --dir'; do
  [[ $(grep -Fc "$anchor" "$source/deploy/install.sh") == 1 ]]
done
# shellcheck disable=SC2016
sed -e 's/^set_dex_db()/ci_set_owner()/' -e 's/^copy_dex_db()/ci_copy_database()/' \
  -e 's|"\$NODE_BIN" "\$tool" import --dir|"$NODE_BIN" --require "$APP_DIR/.ci-dex-handoff/rename.cjs" "$tool" import --dir|' \
  "$source/deploy/install.sh" >>"$installer"
apply_package() { bash "$installer" --package "$1" >"$fixture/out" 2>&1; }
interrupt_at() {
  local point=$1 package=$2 result=0
  touch "$cut_dir/$point"
  apply_package "$package" || result=$?
  [[ $result == 137 ]]
  grep -Fxq "CI stopped handoff at $point" "$fixture/out"
  rm -- "$cut_dir/$point"
  if systemctl is-active --quiet "$dex"; then echo 'DEX was running during a handoff' >&2; return 1; fi
}
current_package="$fixture/release-8"
only_writer "$service" "$data" "$dex_state"
position "$service" "$data" write 1

interrupt_at copied "$current_package"
[[ $(cat "$app/.dex-db" 2>/dev/null || echo executor) == executor ]]
position "$service" "$data" read 1
position "$dex" "$dex_state" read 1
position "$service" "$data" wal 2
position "$service" "$data" main 1
position "$service" "$data" read 2

interrupt_at marked-dex "$current_package"
[[ $(cat "$app/.dex-db") == dex ]]
position "$dex" "$dex_state" read 2
position "$dex" "$dex_state" write 3
apply_package "$current_package"
dex_probe "$app/dex"
only_writer "$dex" "$dex_state" "$data"
position "$dex" "$dex_state" read 3
position "$service" "$data" read 2
dex_writer=$(pid "$dex")
apply_package "$current_package"
[[ $(pid "$dex") == "$dex_writer" ]]
only_writer "$dex" "$dex_state" "$data"
position "$dex" "$dex_state" read 3

interrupt_at replace "$before_split"
[[ $(cat "$app/.dex-db") == dex && ! -e "$data/varlighter.sqlite" ]]
position "$service" "$data" backup 2
position "$dex" "$dex_state" read 3
interrupt_at marked-executor "$before_split"
[[ $(cat "$app/.dex-db") == executor ]]
position "$service" "$data" read 3
position "$service" "$data" write 4
apply_package "$before_split"
login
assert_page v0.89.0
only_writer "$service" "$data" "$dex_state"
position "$service" "$data" read 4
position "$dex" "$dex_state" read 3
executor_writer=$(pid "$service")
apply_package "$before_split"
[[ $(pid "$service") == "$executor_writer" ]]
only_writer "$service" "$data" "$dex_state"
position "$service" "$data" read 4
assert_paper_position() {
  curl --noproxy '*' -fsS --max-time 5 -b "$fixture/cookie" "$(url /api/varlighter/paper)" |
    node -e 'const rows = JSON.parse(require("node:fs").readFileSync(0, "utf8")).positions;
      const matches = rows.filter(p => p.id === "ci-handoff-open" && p.symbol === "var:CI-HANDOFF|rh:CI-HANDOFF");
      if (matches.length !== 1 || matches[0].qty !== Number(process.argv[1])) throw new Error("Restored paper position is missing or stale in the running executor");' "$1"
}
assert_paper_position 4
echo 'DEX handoff recovered all four interruptions and kept one writer on upgrade and downgrade'

echo 'Checking masked DEX rollback without a component link or a handoff tool in v0.89.0'
assert_masked_owner() {
  [[ $(cat "$app/.dex-db") == "$1" && ! -e "$app/dex" && ! -L "$app/dex" && ! -e "$app/.deployment/dex" ]]
  [[ $(readlink "$unitdir/$dex.service") == /dev/null && $(systemctl show -p LoadState --value "$dex") == masked ]]
  [[ $(systemctl show -p ActiveState --value "$dex") == inactive && $(systemctl show -p MainPID --value "$dex") == 0 ]]
}
[[ ! -e "$app/current/.dex-sha256" && ! -e "$app/current/src/dex/move-db.ts" ]]
bash "$source/deploy/install.sh" --package "$current_package" >"$fixture/out" 2>&1
only_writer "$dex" "$dex_state" "$data"
systemctl disable --now "$dex"
position "$dex" "$dex_state" wal 5
rm "$unitdir/$dex.service"
systemctl mask "$dex"
bash "$source/deploy/install.sh" --package "$current_package" >"$fixture/out" 2>&1
assert_masked_owner dex
[[ $(cat "$app/.deployment/dex-mode") == masked ]]
tool_release=$(readlink -f "$app/current")
[[ -f "$tool_release/src/dex/move-db.ts" ]]

# Negative control: restrict only the fixture installer to the pre-b7245ba0 tool sources.
# shellcheck disable=SC2016
sed '/^ *for dex_candidate_dir in /,/; do$/c\        for dex_candidate_dir in "$target" "$(readlink -f "$APP_DIR/dex" 2>/dev/null || true)"; do' \
  "$source/deploy/install.sh" >"$fixture/install-no-fallback.sh"
if bash "$fixture/install-no-fallback.sh" --package "$before_split" >"$fixture/out" 2>&1; then
  echo 'Rollback unexpectedly succeeded without the fallback tool sources' >&2; exit 1
fi
grep -Fq '找不到 DEX 价差组件目录，无法把库交回执行服务' "$fixture/out"
assert_masked_owner dex
position "$service" "$data" read 4
position "$dex" "$dex_state" main 4
position "$dex" "$dex_state" read 5
echo 'Removing the fallback prevented masked rollback before the database copy, as expected'

# Interrupt immediately before changing .dex-db. A newer WAL on the still-authoritative side must win on retry.
interrupt_at copied-back "$before_split"
grep -Fxq "CI selected DEX handoff tool $tool_release" "$fixture/out"
assert_masked_owner dex
position "$service" "$data" read 5
position "$dex" "$dex_state" wal 6
position "$dex" "$dex_state" main 5
bash "$source/deploy/install.sh" --package "$before_split" >"$fixture/out" 2>&1
assert_masked_owner executor
[[ $(stat -c '%U %a' "$data/varlighter.sqlite") == "$service 600" ]]
only_writer "$service" "$data" "$dex_state"
position "$service" "$data" read 6
login
assert_page v0.89.0
assert_paper_position 6
executor_writer=$(pid "$service")
position "$dex" "$dex_state" write 7
bash "$source/deploy/install.sh" --package "$before_split" >"$fixture/out" 2>&1
[[ $(pid "$service") == "$executor_writer" ]]
assert_masked_owner executor
only_writer "$service" "$data" "$dex_state"
position "$service" "$data" read 6
assert_paper_position 6
echo 'Masked DEX rollback retained the latest WAL and one paper position across interruption and retry'
if [[ $scenario == all ]]; then systemctl unmask "$dex"; fi
