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
// 定时检查与常驻采集分属两个低权限进程。信任根随首次安装固定，不通过通道更新。
import { createHash, createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const BRANCH = 'codex/xyz-io-stable';
const raw = 'https://raw.githubusercontent.com/hxx344/trading-platform/';
export const channelUrl = raw + BRANCH + '/channel.json';
export const files = ['reference-types.ts', 'reference-history.ts', 'reference-inventory.ts', 'reference-replay.ts',
  'reference-observe.ts', 'reference-lab.ts', 'reference-stream.ts', 'reference-spool.ts', 'reference-capture.ts'] as const;
export const publicKey = createPublicKey({ format: 'der', type: 'spki',
  key: Buffer.from('MCowBQYDK2VwAyEANhCQfLC3RABmth7NOkZVkd9b1MOBc1eTSQne61zkMkI=', 'base64') });
export const sha = (body: string) => createHash('sha256').update(body).digest('hex');
export type Sources = Record<string, string>;
export interface Envelope { body: string; signature: string }
export interface Bundle { release: Envelope; sources: Sources }
export interface Manifest {
  channel: string; version: number; commit: string; hashes: Record<string, string>;
}
interface State { highest: number; active?: Bundle; previous?: Bundle }
type Report = { ok: true; at: number; data: object };
type Result = Report | 'unavailable' | 'broken';
const LIMIT = 256 * 1024;

export function manifest(release: Envelope, key = publicKey): Manifest {
  const { body, signature } = release;
  if (typeof body !== 'string' || body.length > 4096 || typeof signature !== 'string'
    || !verify(null, Buffer.from(body), key, Buffer.from(signature, 'base64'))) throw Error('通道签名无效');
  const m: Manifest = JSON.parse(body);
  if (m.channel !== BRANCH || !Number.isSafeInteger(m.version) || m.version <= 0
    || !/^[a-f0-9]{40}$/.test(m.commit) || Object.keys(m.hashes).length !== files.length
    || !files.every(name => /^[a-f0-9]{64}$/.test(m.hashes[name]))) throw Error('更新清单格式错误');
  return m;
}

async function download(url: string): Promise<string> {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000), credentials: 'omit' });
  if (!response.ok || !response.body) throw Error('未取得更新');
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.length;
    if (total > LIMIT) throw Error('更新超出大小限制');
    parts.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
}

function save(dir: string, name: string, value: unknown) {
  const path = join(dir, name);
  writeFileSync(path + '.new', JSON.stringify(value) + '\n', { mode: 0o600, flush: true });
  renameSync(path + '.new', path);
}

// 每次都在空目录从已验签的内容运行，断电不留下半套活跃代码。子进程不继承发布机环境。
export function launch(sources: Sources, check: boolean, timeoutMs = check ? 8000 : 60_000): Result {
  const dir = mkdtempSync(join(tmpdir(), 'xyz-lab-'));
  try {
    for (const name of files) writeFileSync(join(dir, name), sources[name], { flag: 'wx', mode: 0o600 });
    const { XYZ_REFERENCE, XYZ_ACCOUNT, IO_ACCOUNT, SystemRoot } = process.env;
    const child = spawnSync(process.execPath, ['reference-lab.ts', check ? '--self-test' : '--observe'], {
      cwd: dir, windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: LIMIT,
      encoding: 'utf8', env: { XYZ_REFERENCE, XYZ_ACCOUNT, IO_ACCOUNT, SystemRoot },
    });
    // 多页查询的累计耗时可能超过整个观察窗口。离线自检不访问网络，仍按程序故障隔离。
    if (!check && (child.status === 75 || (child.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT')) return 'unavailable';
    if (child.status !== 0) return 'broken';
    try {
      const output = JSON.parse(child.stdout);
      if (output?.ok === true && Number.isSafeInteger(output.at) && output.data && typeof output.data === 'object'
        && Math.abs(Date.now() - output.at) < 90_000) return output;
    } catch { /* 按启动失败处理，避免打印子进程的原始应答。 */ }
    return 'broken';
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function checkBundle(b: Bundle, key = publicKey) {
  const m = manifest(b.release, key);
  if (!files.every(name => typeof b.sources[name] === 'string' && sha(b.sources[name]) === m.hashes[name]))
    throw Error('版本文件校验失败');
  return m;
}

export async function cycle(dir: string, { key = publicKey, get = download, run = launch } = {}) {
  const path = join(dir, 'versions.json');
  const state: State = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { highest: 0 };
  if (!Number.isSafeInteger(state.highest) || state.highest < 0) throw Error('版本状态损坏');
  const checked = (b: Bundle) => checkBundle(b, key);
  function intact(bundle?: Bundle): bundle is Bundle {
    if (!bundle) return false;
    try { checked(bundle); return true; } catch { return false; }
  }
  for (const saved of [state.active, state.previous]) {
    if (intact(saved)) state.highest = Math.max(state.highest, manifest(saved.release, key).version);
  }
  function report(bundle: Bundle, status: string, result: Result) {
    const { version, commit } = checked(bundle);
    const ok = typeof result !== 'string';
    save(dir, 'latest.json', { version, commit, status, ok, checkedAt: Date.now(), observation: ok ? result : null });
    return { version, status, ok };
  }
  function attempt(bundle: Bundle, test: boolean): Result {
    try {
      checked(bundle);
      if (test && typeof run(bundle.sources, true) === 'string') return 'broken';
      return run(bundle.sources, false);
    } catch { return 'broken'; }
  }

  let status = 'current', candidate: Bundle | undefined;
  try {
    const release: Envelope = JSON.parse(await get(channelUrl));
    const m = manifest(release, key);
    if (m.version > state.highest) {
      const sources = Object.fromEntries(await Promise.all(files.map(async name =>
        [name, await get(raw + m.commit + '/tools/varlighter/' + name)])));
      checked({ release, sources });
      candidate = { release, sources };
    } else if (m.version !== state.highest || m.version !== (state.active && manifest(state.active.release, key).version)
      || state.active?.release.body !== release.body) status = 'ignored';
  } catch { status = 'update-unavailable'; }

  if (candidate) {
    const result = attempt(candidate, true);
    const version = checked(candidate).version;
    if (typeof result !== 'string') {
      const previous = [state.active, state.previous].find(intact);
      save(dir, 'versions.json', { highest: version, active: candidate, previous });
      return report(candidate, 'upgraded', result);
    }
    if (result === 'broken') {
      state.highest = version; // 不反复激活故障版
      save(dir, 'versions.json', state);
      status = 'rejected';
    } else status = 'deferred'; // 外部数据暂不可用不等于代码故障
  }

  if (!state.active) throw Error('尚无可用版本，状态 ' + status);
  const result = attempt(state.active, false);
  if (result !== 'broken') return report(state.active, status, result);
  if (state.previous) {
    const previous = attempt(state.previous, true);
    if (typeof previous !== 'string') {
      save(dir, 'versions.json', { highest: state.highest, active: state.previous });
      return report(state.previous, 'rolled-back', previous);
    }
  }
  throw Error('当前版本运行失败，未切换到未验证版本');
}

// systemd 重启采集子服务时才加载新代码。下载、自检和 REST 请求都不阻塞 WS 进程。
export async function recorder(dir: string, key = publicKey) {
  const path = join(dir, 'versions.json');
  const original = readFileSync(path, 'utf8');
  const state: State = JSON.parse(original);
  const blocked = join(dir, 'capture-failed');
  // 观察程序启动成功不代表录制程序可启动。为录制单独保留已封存有效双腿样本的签名副本。
  const fallback = join(dir, 'capture-good.json');
  let known: Bundle | undefined;
  try { if (existsSync(fallback)) known = JSON.parse(readFileSync(fallback, 'utf8')); }
  catch { console.error('采集回退副本不可读'); }
  const failed = existsSync(blocked) ? readFileSync(blocked, 'utf8') : '';
  const tmp = mkdtempSync(join(tmpdir(), 'xyz-capture-'));
  let close: (() => void) | undefined;
  let version = 0;
  let promoted = false;
  const tried = new Set<number>();
  for (const current of [state.active, known, state.previous]) {
    if (!current) continue;
    try {
      const m = checkBundle(current, key);
      if (tried.has(m.version) || (String(m.version) === failed && state.previous)) continue;
      tried.add(m.version);
      const build = mkdtempSync(join(tmp, 'run-'));
      for (const name of files) writeFileSync(join(build, name), current.sources[name], { flag: 'wx', mode: 0o600 });
      const worker = await import(pathToFileURL(join(build, 'reference-capture.ts')).href);
      const started = worker.startCapture(join(dir, 'segments'), m.version, () => {
        if (promoted || version !== m.version) return;
        try { save(dir, 'capture-good.json', current); promoted = true; }
        catch { console.error('未能保存采集回退副本，等待下一次封口'); }
      });
      if (typeof started !== 'function') throw Error('采集未就绪');
      close = started;
      version = m.version;
      break;
    } catch { console.error('无法激活采集程序，尝试上一版'); }
  }
  if (!close) {
    rmSync(tmp, { recursive: true, force: true });
    throw Error('没有可用采集程序');
  }
  console.log('采集版本 r' + version);
  const bad = () => writeFileSync(blocked, String(version), { mode: 0o600, flush: true });
  const stop = () => {
    // 对端不响应 WebSocket 关闭握手时仍须释放进程锁。封口是同步的。
    if (import.meta.main) setTimeout(() => process.exit(0), 3000).unref();
    clearInterval(timer);
    process.off('SIGTERM', stop);
    process.off('SIGINT', stop);
    process.off('uncaughtExceptionMonitor', bad);
    close?.();
    rmSync(tmp, { recursive: true, force: true });
  };
  const timer = setInterval(() => {
    try { if (readFileSync(path, 'utf8') !== original) stop(); }
    catch { console.error('无法核对版本状态'); }
  }, 5000);
  process.once('uncaughtExceptionMonitor', bad);
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return stop;
}

if (import.meta.main && process.argv[2] === '--capture') {
  if (process.getuid?.() === 0) throw Error('仅限独立低权限服务');
  try { await recorder(process.cwd()); } catch {
    console.error('等待有效的采集版本');
    process.exitCode = 1;
  }
} else if (import.meta.main) {
  if (process.getuid?.() === 0) throw Error('仅限独立低权限服务');
  try {
    const result = await cycle(process.cwd());
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 75;
  } catch {
    save(process.cwd(), 'latest.json', { ok: false, checkedAt: Date.now() });
    console.error('原型更新或运行失败，等待下一轮');
    process.exitCode = 1;
  }
}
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
# 先核对两份配置。只允许补齐本脚本写出的单行参考地址，避免覆盖已有账户或改动取回范围。
matches_one() {
  [[ $(grep -Ec "^[[:space:]]*$2[[:space:]]*=" "$1") == 1 ]] && grep -Fqx "$2=$3" "$1"
}
for config in "$app/accounts.env" "$app/capture.env"; do
  if [[ -e $config || -L $config ]]; then
    [[ -f $config && ! -L $config && $(stat -c '%u:%h:%a' "$config") == 0:1:600 ]] || fail '已有配置须为 root:0600 的单链接普通文件'
    matches_one "$config" XYZ_REFERENCE "$ref" || fail '已有其他参考地址，原配置保留'
  fi
done
if [[ -e $app/capture.env && -n $peer ]]; then
  matches_one "$app/capture.env" XYZ_PEER "$peer" || fail '已配置其他取回范围，未修改'
fi

# Linux 默认 ACL 可能替代 umask，明确创建与下次安装校验一致的权限。
install -m 600 /dev/null "$work/accounts.env"
printf 'XYZ_REFERENCE=%s\n' "$ref" >"$work/accounts.env"
imported=0
if ((copy)) && { [[ ! -e $app/accounts.env ]] || cmp -s "$work/accounts.env" "$app/accounts.env"; }; then
  if timeout 5s "$node" --input-type=module - >"$work/imported" <<'XYZ_LAB_IMPORT'
import { readFileSync, lstatSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
const socketPath = '/run/trading-platform-dex/dex.sock';
const stat = path => lstatSync(path, { throwIfNoEntry: false });
let reason = '无法读取本机 DEX 账户接口';
const valid = x => typeof x === 'string' && /^0x[0-9a-fA-F]{40}$/.test(x);
const only = (obj, fields) => obj && typeof obj === 'object' && !Array.isArray(obj)
  && Object.keys(obj).every(key => fields.includes(key));
// 保持与 src/dex/keys.ts 的 v1 校验一致，拼错的 XYZ 不能按缺省同址处理。
function checkAccounts(src) {
  if (!only(src, ['lighter', 'rh', 'entropy', 'xyz', 'entropy_scalp'])) throw Error();
  for (const [venue, value] of Object.entries(src)) {
    if (venue === 'lighter' || venue === 'rh') {
      const index = value?.accountIndex;
      if (!only(value, ['accountIndex']) || !Number.isSafeInteger(index) || index < 0 || index > 2 ** 48 - 2) throw Error();
    } else if (!only(value, ['address']) || !valid(value.address)) throw Error();
  }
  return src;
}
async function online() {
  const response = await new Promise((resolve, reject) => {
    get({ socketPath, path: '/dex/v1/accounts', agent: false, signal: AbortSignal.timeout(2500) }, resolve)
      .on('error', reject);
  });
  if (response.statusCode !== 200) { response.destroy(); throw Error(); }
  let size = 0;
  const chunks = [];
  for await (const chunk of response) {
    if ((size += chunk.length) > 16384) throw Error();
    chunks.push(chunk);
  }
  reason = 'DEX 账户接口未返回有效配置';
  const state = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!only(state, ['accounts', 'problem']) || state.problem !== null) throw Error();
  return checkAccounts(state.accounts);
}
function offline() {
  // 不打开页面凭据。平台离线且可能存在页面覆盖时，不能使用旧的安装地址。
  reason = 'DEX 服务离线，无法确认页面账户';
  if (stat('/var/lib/trading-platform-dex/live-keys.json')) throw Error();
  const dir = '/etc/trading-platform-dex', file = dir + '/keys.env';
  reason = '未找到本机 DEX 服务或公开地址文件';
  const d = lstatSync(dir), f = lstatSync(file);
  reason = '公开地址文件权限或格式不符';
  if (!d.isDirectory() || d.uid !== 0 || (d.mode & 0o022) || !f.isFile() || f.uid !== 0 ||
      f.nlink !== 1 || (f.mode & 0o077) || f.size > 8224) throw Error();
  const [, raw] = /^TP_DEX_KEYS=([A-Za-z0-9_-]{1,8192})\n?$/.exec(readFileSync(file, 'utf8'));
  const { version, ...accounts } = JSON.parse(Buffer.from(raw, 'base64url').toString());
  if (version !== 1) throw Error();
  return checkAccounts(accounts);
}
try {
  const socket = stat(socketPath);
  if (socket && !socket.isSocket()) throw Error();
  const src = socket ? await online() : offline();
  reason = '主 Entropy 公开地址缺失';
  if (!src.entropy) throw Error();
  const io = src.entropy.address, xyz = src.xyz?.address ?? io;
  reason = '无法写入临时地址副本';
  writeFileSync(1, 'XYZ_ACCOUNT=' + xyz + '\nIO_ACCOUNT=' + io + '\n');
} catch { console.error(reason); process.exitCode = 1; }
XYZ_LAB_IMPORT
  then
    cat "$work/imported" >>"$work/accounts.env"
    imported=1
  else
    echo '未导入自有账户，继续采集公开行情。平台就绪后可重跑同一命令补录。' >&2
  fi
elif ((copy)); then
  echo '保留已有账户配置，跳过导入'
fi
if [[ ! -e $app/accounts.env ]] || ((imported)); then
  mv -T "$work/accounts.env" "$app/accounts.env"
  if ((imported)); then echo '已导入 XYZ 和 IO 公开地址，定时观察将使用该副本'; fi
fi
if [[ ! -e $app/capture.env ]]; then
  install -m 600 /dev/null "$work/capture.env"
  printf 'XYZ_REFERENCE=%s\nXYZ_PEER=%s\n' "$ref" "$peer" >"$work/capture.env"
  mv -T "$work/capture.env" "$app/capture.env"
  changed=1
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
