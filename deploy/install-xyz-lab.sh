#!/usr/bin/env bash
# 发布命令把已审查的更新器嵌入此文件。首次安装按需复制两个公开地址，之后完全独立。
set -euo pipefail
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
unset NODE_OPTIONS NODE_PATH
fail() { echo "xyz-io-lab: $1" >&2; exit 1; }
[[ $EUID == 0 && -d /run/systemd/system ]] || fail '请在 Linux systemd 主机以 root 运行'
[[ ${1:-} =~ ^0x[0-9a-fA-F]{40}$ ]] || fail '需要参考地址，可选 --import 和 --peer <指定的 Tailscale IPv4>'
ref=$1
shift
copy=0
peer=
while (($#)); do
  case "$1" in
    --import) copy=1; shift ;;
    --peer)
      [[ ${2:-} =~ ^100\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || fail '需要 Tailscale IPv4'
      ((10#${BASH_REMATCH[1]} >= 64 && 10#${BASH_REMATCH[1]} < 128 && 10#${BASH_REMATCH[2]} <= 255 && 10#${BASH_REMATCH[3]} <= 255)) || fail '需要 Tailscale IPv4'
      peer=$2; shift 2 ;;
    *) fail '参数无效' ;;
  esac
done
app=/opt/xyz-io-lab
unit=/etc/systemd/system/xyz-io-lab
if [[ -e $app || -L $app ]]; then
  [[ -d $app && ! -L $app && $(stat -c %u "$app") == 0 && $(stat -c %a "$app") == 755 ]] || fail '程序目录须为 root:0755'
else
  install -d -m 755 "$app"
fi
exec 9>"$app/install.lock"
flock -n 9 || fail '另一个安装进程正在运行'
work=$(mktemp -d "$app/.setup.XXXXXXXX")
trap 'rm -rf -- "$work"' EXIT
cat >"$work/lab-update.ts" <<'XYZ_LAB_ENTRY'
// LAB_UPDATE_SOURCE
XYZ_LAB_ENTRY
[[ $(stat -c %s "$work/lab-update.ts") -gt 1024 ]] || fail '请使用已发布的安装包'
supported() { [[ -x $1 ]] && "$1" -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a===24 && b>=15?0:1)' &>/dev/null; }
node=$app/node
if ! supported "$node"; then
  if supported /usr/bin/node; then
    node=/usr/bin/node
  else
    case "$(uname -m)" in
      x86_64) arch=x64; checksum=472655581fb851559730c48763e0c9d3bc25975c59d518003fc0849d3e4ba0f6 ;;
      aarch64|arm64) arch=arm64; checksum=f3d5a797b5d210ce8e2cb265544c8e482eaedcb8aa409a8b46da7e8595d0dda0 ;;
      *) fail '仅支持 x64 与 arm64' ;;
    esac
    archive=node-v24.15.0-linux-$arch
    curl --proto '=https' --proto-redir '=https' --max-time 150 --retry 1 -fsSL "https://nodejs.org/dist/v24.15.0/$archive.tar.xz" -o "$work/node.tar.xz"
    printf '%s  %s\n' "$checksum" "$work/node.tar.xz" | sha256sum --check --status || fail 'Node 校验失败'
    tar -xJf "$work/node.tar.xz" -C "$work" --no-same-owner "$archive/bin/node"
    install -m 755 "$work/$archive/bin/node" "$work/node"
    supported "$work/node" || fail '独立运行时不可用'
    mv -fT "$work/node" "$node"
  fi
fi
changed=0
if [[ ! -e $app/accounts.env ]]; then
  printf 'XYZ_REFERENCE=%s\n' "$ref" >"$work/accounts.env"
  if ((copy)); then
    "$node" --input-type=module - >>"$work/accounts.env" <<'JS'
import { readFileSync, lstatSync } from 'node:fs';
try {
  const dir = '/etc/trading-platform-dex', file = dir + '/keys.env';
  const d = lstatSync(dir), f = lstatSync(file);
  if (!d.isDirectory() || d.uid !== 0 || (d.mode & 0o022) || !f.isFile() || f.uid !== 0 ||
      f.nlink !== 1 || (f.mode & 0o077) || f.size > 8224) throw Error();
  const [, raw] = /^TP_DEX_KEYS=([A-Za-z0-9_-]+)\n?$/.exec(readFileSync(file, 'utf8'));
  const src = JSON.parse(Buffer.from(raw, 'base64url').toString());
  const io = src.entropy?.address, xyz = src.xyz === undefined ? io : src.xyz?.address;
  if (src.version !== 1 || ![xyz, io].every(x => typeof x === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x))) throw Error();
  console.log('XYZ_ACCOUNT=' + xyz + '\nIO_ACCOUNT=' + io);
} catch { console.error('未导入，账户文件或公开地址无效'); process.exitCode = 1; }
JS
  fi
  mv -T "$work/accounts.env" "$app/accounts.env"
  changed=1
else
  grep -Fqx "XYZ_REFERENCE=$ref" "$app/accounts.env" || fail '已有其他参考地址，原配置保留'
  echo '沿用现有配置，跳过导入'
fi
if [[ ! -e $app/capture.env ]]; then
  printf 'XYZ_REFERENCE=%s\nXYZ_PEER=%s\n' "$ref" "$peer" >"$work/capture.env"
  mv -T "$work/capture.env" "$app/capture.env"
  changed=1
elif [[ -n $peer ]]; then
  grep -Fqx "XYZ_PEER=$peer" "$app/capture.env" || fail '已配置其他取回范围，未修改'
fi

cat >"$work/service" <<EOF
[Unit]
Description=XYZ IO read-only prototype
After=network-online.target

[Service]
Type=oneshot
User=xyz-io-lab
DynamicUser=yes
StateDirectory=xyz-io-lab
StateDirectoryMode=0700
WorkingDirectory=/var/lib/xyz-io-lab
EnvironmentFile=$app/accounts.env
ExecStart=/usr/bin/flock -n .lock $node $app/lab-update.ts
TimeoutStartSec=240
UMask=0077
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
ProtectProc=invisible
InaccessiblePaths=-/etc/trading-platform -/etc/trading-platform-dex -/var/lib/trading-platform -/var/lib/trading-platform-dex
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
MemoryMax=384M
TasksMax=48
EOF
sed -e 's/^Type=oneshot$/Type=simple\nRestart=always\nRestartSec=8s\nTimeoutStopSec=12s/' \
  -e 's/^Description=.*/Description=XYZ IO market stream/' \
  -e '/^RestrictAddressFamilies=/s/$/ AF_NETLINK/' \
  -e 's|/accounts.env$|/capture.env|' \
  -e 's|^ExecStart=/usr/bin/flock -n .lock \(.*\)$|ExecStart=/usr/bin/flock -n -F .capture.lock \1 --capture|' \
  "$work/service" >"$work/capture"
printf '\n[Install]\nWantedBy=multi-user.target\n' >>"$work/capture"
grep -q '^ExecStart=.* --capture$' "$work/capture" || fail '采集入口生成失败'
cat >"$work/timer" <<'EOF'
[Unit]
Description=Check for XYZ IO prototype updates and run every five minutes

[Timer]
OnActiveSec=5min
OnUnitInactiveSec=5min
AccuracySec=5s

[Install]
WantedBy=timers.target
EOF

put() {
  if ! cmp -s "$1" "$2"; then
    local next
    next=$(mktemp "$2.XXXXXXXX")
    install -m 644 "$1" "$next"
    mv -fT "$next" "$2"
    changed=1
  fi
}
put "$work/lab-update.ts" "$app/lab-update.ts"
put "$work/service" "$unit.service"
put "$work/capture" "$unit-capture.service"
put "$work/timer" "$unit.timer"
if ((changed)); then
  systemctl daemon-reload
  systemctl enable xyz-io-lab.timer xyz-io-lab-capture.service
  systemctl restart xyz-io-lab.timer
  if ! systemctl start xyz-io-lab.service; then
    systemctl start xyz-io-lab-capture.service
    fail '本次未能启动观察，已保留重试任务'
  fi
  systemctl restart xyz-io-lab-capture.service
  echo '已安装独立原型，持续采集与定时升级已开启'
else
  systemctl is-enabled --quiet xyz-io-lab.timer || systemctl enable xyz-io-lab.timer
  systemctl is-active --quiet xyz-io-lab.timer || systemctl start xyz-io-lab.timer
  systemctl is-enabled --quiet xyz-io-lab-capture.service || systemctl enable xyz-io-lab-capture.service
  systemctl is-active --quiet xyz-io-lab-capture.service || systemctl start xyz-io-lab-capture.service
  echo '原型未变，跳过重新安装和重启'
fi
