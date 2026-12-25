// MEV 以太坊主网节点与远端 Worker 部署指南（不依赖 DOM 的纯函数命令生成器，由 web/test/mev-form.test.mjs 覆盖）。
// 仅处理非敏感拓扑参数（IP/端口/地址/IPC 路径），绝不收集热钱包私钥或控制令牌。
import type { MevSetupView, MevWorkerView } from '../../../src/mev/views.ts';

export type DeployGuideTransport = 'ipc' | 'rpc';

export interface DeployGuideParams {
  workerHost: string;
  workerPort: string;
  workerId: string;
  owner: string;
  executor: string;
  transport: DeployGuideTransport;
  ipcPath: string;
  rethGroup: string;
  rpcUrl: string;
  wsUrl: string;
}

export interface NodeHardwareCard {
  id: string;
  title: string;
  value: string;
  detail: string;
}

const VERIFIED_BOOTSTRAP = "b=$(curl -qfsSL --proto '=https' --max-time 60 https://github.com/hxx344/trading-platform/releases/download/v0.382.0/bootstrap.sh) && [ \"$(printf '%s\\n' \"$b\" | sha256sum)\" = '7d5c4c398e18a20acb97dbff457dc23ebedfdd3d9d225289e48ac08b6c2f19ac  -' ] && bash -c \"$b\" --";
export const DEFAULT_OWNER_PLACEHOLDER = '0x<冷钱包利润收款地址>';
export const DEFAULT_PUBLIC_RPC_PLACEHOLDER = 'https://<以太坊主网专用RPC地址>';

export const DEFAULT_GUIDE_PARAMS: DeployGuideParams = {
  workerHost: '100.x.y.z',
  workerPort: '4735',
  workerId: 'eth-node-01',
  owner: '',
  executor: '',
  transport: 'ipc',
  ipcPath: '/var/lib/reth/reth.ipc',
  rethGroup: 'reth',
  rpcUrl: 'http://127.0.0.1:8545',
  wsUrl: 'ws://127.0.0.1:8546',
};

export const NODE_HARDWARE_BASELINE: readonly NodeHardwareCard[] = [
  {
    id: 'split',
    title: '双平面架构分工',
    value: '节点机跑 Worker · 主平台零私钥',
    detail: '热钱包私钥、节点 IPC/RPC 模拟、多 Builder 私有发单与反跑留在节点机；主平台只存控制令牌，负责观察、告警与参数调度。',
  },
  {
    id: 'node',
    title: '节点软件与硬件基线',
    value: 'Reth 2.5+ minimal + Lighthouse',
    detail: '推荐独立 NVMe ≥ 1TB、32GB+ 内存、4C+ AMD（如 Hetzner AX41 / OVH RISE-S）；同步前可先用外部专用 HTTPS RPC 过渡。',
  },
  {
    id: 'region',
    title: '地域与网络互联',
    value: '法兰克福 / 赫尔辛基 / 美东 + Tailscale',
    detail: '节点机尽量靠近 Titan / Beaver / Flashbots 等主流 Builder；与主平台经 Tailscale 私网互联，不要对公网暴露 4735 控制端口。',
  },
  {
    id: 'security',
    title: '凭据与资金边界',
    value: '0600 root + systemd LoadCredential',
    detail: '热钱包仅放 0.05–0.2 ETH 主网 Gas；私钥经终端交互写入节点机 root 密钥文件并注入内存，利润直转不可变冷钱包 owner。',
  },
];

const SAFE_SHELL_TOKEN = /^[A-Za-z0-9._:/@+=-]+$/;
const PORT_DIGITS = /^\d{1,5}$/;

function cleanLine(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

/** 将参数安全转义为 POSIX Shell 单个词；空值返回空串。 */
export function shellArg(value: string): string {
  const cleaned = cleanLine(value);
  if (!cleaned) return '';
  if (SAFE_SHELL_TOKEN.test(cleaned)) return cleaned;
  return `'${cleaned.replaceAll("'", `'\\''`)}'`;
}

/** 解析 host[:port] 或 [ipv6]:port。 */
export function splitHostPort(raw: string | null | undefined): { host: string; port: string } | null {
  const text = cleanLine(raw ?? '');
  if (!text) return null;
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close < 2) return null;
    const host = text.slice(1, close);
    const rest = text.slice(close + 1);
    if (rest.startsWith(':') && PORT_DIGITS.test(rest.slice(1))) return { host, port: rest.slice(1) };
    return { host, port: '' };
  }
  const colon = text.lastIndexOf(':');
  if (colon > 0 && text.indexOf(':') === colon && PORT_DIGITS.test(text.slice(colon + 1))) {
    return { host: text.slice(0, colon), port: text.slice(colon + 1) };
  }
  return { host: text, port: '' };
}

/** 从当前模块视图预填已知的非敏感部署参数（地址、节点标识与远端控制主机）。 */
export function initialGuideParams(setup: MevSetupView, worker?: MevWorkerView | null): DeployGuideParams {
  // 远端在线时 setup.rpcHost 是节点机的以太坊 RPC/IPC，控制面地址须取 worker.urlHost；离线等待态无 engine 时再退回 setup.rpcHost。
  const controlHostSource = worker?.mode === 'remote' ? worker.urlHost : (setup.remote ? setup.rpcHost : null);
  const remoteHost = splitHostPort(controlHostSource);
  return {
    ...DEFAULT_GUIDE_PARAMS,
    workerHost: remoteHost?.host || DEFAULT_GUIDE_PARAMS.workerHost,
    workerPort: remoteHost?.port || DEFAULT_GUIDE_PARAMS.workerPort,
    workerId: cleanLine(worker?.workerId ?? setup.workerId ?? '') || DEFAULT_GUIDE_PARAMS.workerId,
    owner: cleanLine(setup.owner ?? ''),
  };
}

/** 与 src/service/mev-config.ts 对齐：仅本机、RFC1918 私网、Tailscale CGNAT 与示例模板允许 http://，其余公网主机强制 https://。 */
export function isPrivateControlHost(rawHost: string): boolean {
  const host = cleanLine(rawHost).replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === '100.x.y.z' || host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const [a, b, c, d] = match.slice(1).map(Number) as [number, number, number, number];
  if ([a, b, c, d].some(n => n > 255)) return false;
  return a === 10 || a === 127 || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export function workerListenAddr(params: DeployGuideParams): string {
  const host = cleanLine(params.workerHost) || DEFAULT_GUIDE_PARAMS.workerHost;
  const rawPort = cleanLine(params.workerPort);
  const port = PORT_DIGITS.test(rawPort) && Number(rawPort) >= 1 && Number(rawPort) <= 65535 ? rawPort : DEFAULT_GUIDE_PARAMS.workerPort;
  const formattedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${formattedHost}:${port}`;
}

export function workerControlUrl(params: DeployGuideParams): string {
  const listen = workerListenAddr(params);
  const scheme = isPrivateControlHost(params.workerHost) ? 'http' : 'https';
  return `${scheme}://${listen}`;
}

export function rethStartCommand(params: DeployGuideParams): string {
  const ipc = cleanLine(params.ipcPath) || DEFAULT_GUIDE_PARAMS.ipcPath;
  return [
    '# 1) 生成执行层与共识层共享 JWT（仅首次）',
    'sudo install -d -m 750 /var/lib/reth /var/lib/lighthouse',
    'openssl rand -hex 32 | sudo tee /var/lib/reth/jwt.hex >/dev/null',
    'sudo chmod 640 /var/lib/reth/jwt.hex',
    '',
    '# 2) 执行层：Reth 2.5+ minimal 模式（约 500–700GB，开启 IPC + debug/txpool）',
    'reth node --chain mainnet --minimal \\',
    '  --datadir /var/lib/reth \\',
    '  --authrpc.addr 127.0.0.1 --authrpc.port 8551 --authrpc.jwtsecret /var/lib/reth/jwt.hex \\',
    `  --ipcpath ${shellArg(ipc)} \\`,
    '  --http --http.addr 127.0.0.1 --http.port 8545 --http.api eth,net,web3,debug,txpool \\',
    '  --ws --ws.addr 127.0.0.1 --ws.port 8546 --ws.api eth,net,web3,debug,txpool',
    '',
    '# 3) 共识层：Lighthouse Checkpoint 快速同步',
    'lighthouse bn --network mainnet \\',
    '  --datadir /var/lib/lighthouse \\',
    '  --execution-endpoint http://127.0.0.1:8551 \\',
    '  --execution-jwt /var/lib/reth/jwt.hex \\',
    '  --checkpoint-sync-url https://mainnet.checkpoint.sigp.io',
  ].join('\n');
}

export function workerInstallCommand(params: DeployGuideParams): string {
  const listen = workerListenAddr(params);
  const owner = cleanLine(params.owner) || DEFAULT_OWNER_PLACEHOLDER;
  const executor = cleanLine(params.executor);
  const workerId = cleanLine(params.workerId);
  const flags: string[] = [
    `--listen ${shellArg(listen)}`,
    `--owner ${shellArg(owner)}`,
  ];
  if (workerId) flags.push(`--worker-id ${shellArg(workerId)}`);
  if (executor) flags.push(`--executor ${shellArg(executor)}`);
  if (params.transport === 'ipc') {
    const ipc = cleanLine(params.ipcPath) || DEFAULT_GUIDE_PARAMS.ipcPath;
    const rpc = cleanLine(params.rpcUrl) || DEFAULT_GUIDE_PARAMS.rpcUrl;
    const ws = cleanLine(params.wsUrl);
    const group = cleanLine(params.rethGroup);
    flags.push(`--ipc-path ${shellArg(ipc)}`);
    if (group) flags.push(`--reth-group ${shellArg(group)}`);
    if (rpc) flags.push(`--rpc-url ${shellArg(rpc)}`);
    if (ws) flags.push(`--ws-url ${shellArg(ws)}`);
  } else {
    const rpc = cleanLine(params.rpcUrl) || DEFAULT_PUBLIC_RPC_PLACEHOLDER;
    const ws = cleanLine(params.wsUrl);
    flags.push(`--rpc-url ${shellArg(rpc)}`);
    if (ws) flags.push(`--ws-url ${shellArg(ws)}`);
  }
  const joined = flags.map(flag => `  ${flag}`).join(' \\\n');
  return [
    `${VERIFIED_BOOTSTRAP} install-mev-worker.sh \\`,
    joined,
  ].join('\n');
}

export function mainLinkCommand(params: DeployGuideParams): string {
  const url = workerControlUrl(params);
  const workerId = cleanLine(params.workerId);
  const args = [`--mev-worker-url ${shellArg(url)}`];
  if (workerId) args.push(`--mev-worker-id ${shellArg(workerId)}`);
  return [
    `${VERIFIED_BOOTSTRAP} install.sh --set-mev-remote ${args.join(' ')}`,
  ].join('\n');
}

export interface OpsCommandSet {
  upgrade: string;
  rotateToken: string;
  status: string;
  forkCheck: string;
  unbindAndUninstall: string;
}

export function opsCommands(params: DeployGuideParams): OpsCommandSet {
  const listen = workerListenAddr(params);
  const rpcForCheck = params.transport === 'ipc'
    ? (cleanLine(params.rpcUrl) || DEFAULT_GUIDE_PARAMS.rpcUrl)
    : (cleanLine(params.rpcUrl) || DEFAULT_PUBLIC_RPC_PLACEHOLDER);
  const workerId = cleanLine(params.workerId);
  const idFlag = workerId ? ` --mev-worker-id ${shellArg(workerId)}` : '';
  return {
    upgrade: [
      '# 节点机增量升级（代码/配置未变化时自动跳过不重启，失败自动原子回滚）',
      `${VERIFIED_BOOTSTRAP} install-mev-worker.sh`,
    ].join('\n'),
    rotateToken: [
      '# 1) 在节点机生成新令牌并仅轮换令牌（保留热钱包私钥不动）',
      'NEW_TOKEN=$(openssl rand -hex 32)',
      'printf \'%s\\n\' "$NEW_TOKEN" | sudo bash install-mev-worker.sh --control-token-stdin',
      '',
      '# 2) 在主平台同步更新控制令牌（终端交互粘贴新令牌，不回显）',
      `sudo bash install.sh --set-mev-remote --mev-worker-url ${shellArg(workerControlUrl(params))}${idFlag}`,
    ].join('\n'),
    status: [
      'sudo systemctl status trading-platform-mev-worker',
      'sudo journalctl -u trading-platform-mev-worker -n 60 --no-pager',
      `curl --noproxy '*' -fsS http://${listen}/healthz`,
    ].join('\n'),
    forkCheck: [
      '# 主网只读协议核验（核对 18 个主网核心地址、Uni v4 StateView 与 Curve NG 接口，不发交易）',
      `node /opt/mev-worker/current/scripts/mev-fork-check.ts --rpc ${shellArg(rpcForCheck)}`,
    ].join('\n'),
    unbindAndUninstall: [
      '# 主平台解绑远端 MEV（先在页面停止实盘并等在途交易结清）',
      'sudo bash install.sh --unset-mev',
      '',
      '# 节点机卸载服务与程序（自动保留 /etc/mev-worker 与 /var/lib/mev-worker）',
      'sudo bash install-mev-worker.sh --uninstall',
    ].join('\n'),
  };
}
