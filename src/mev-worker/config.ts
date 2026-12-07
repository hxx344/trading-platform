// 独立 MEV Worker 节点机配置与凭据解析（docs/mev.md，遵守 L211：私钥与控制令牌仅从 LoadCredential 或 0600 密钥文件读取，不走环境变量）。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { addressOf, isAddress, lower } from '../mev/codec.ts';
import { validEthHttpUrl, validEthWsUrl, validIpcPath } from '../eth/endpoints.ts';
import { validWorkerToken } from './auth.ts';

export interface MevWorkerConfig {
  /** HTTP 监听地址（默认 127.0.0.1:4735，生产建议绑定 Tailscale 100.64/10 或反代后监听 127.0.0.1）。 */
  listenHost: string;
  listenPort: number;
  dataDir: string;
  workerId: string | null;
  /** 可选已部署执行合约地址（未填时仍可通过控制面触发由本机热钱包部署）。 */
  executor?: string;
  owner: string;
  /** 本地或自备主网 HTTP RPC（与 ipcPath 至少配一个；两者同配时 IPC 优先）。 */
  rpcUrl?: string;
  sendRpcUrl?: string;
  /** 可选本机/私网 WebSocket URL。 */
  wsUrl?: string;
  /** 可选本机 Reth/Geth Unix IPC 路径（例如 /var/lib/reth/reth.ipc）。 */
  ipcPath?: string;
  pollMs?: number;
}

export interface MevWorkerSecrets {
  controlToken: string;
  privateKey: string;
}

function parseListen(value: unknown): { host: string; port: number } {
  if (typeof value !== 'string' || !value.trim()) return { host: '127.0.0.1', port: 4735 };
  const raw = value.trim();
  const idx = raw.lastIndexOf(':');
  if (idx <= 0) throw new Error('listen 须为 host:port 格式（例如 127.0.0.1:4735 或 100.x.y.z:4735）');
  const host = raw.slice(0, idx).replace(/^\[|\]$/g, '');
  const port = Number(raw.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('listen 端口无效');
  return { host, port };
}

export function parseWorkerConfig(raw: unknown): MevWorkerConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('worker 配置须为 JSON 对象');
  const obj = raw as Record<string, unknown>;
  const { host: listenHost, port: listenPort } = parseListen(obj.listen);
  const dataDir = typeof obj.dataDir === 'string' && obj.dataDir.trim() ? obj.dataDir.trim() : '/var/lib/mev-worker';
  const workerId = typeof obj.workerId === 'string' && obj.workerId.trim() ? obj.workerId.trim().slice(0, 64) : null;
  if (!isAddress(obj.owner) || /^0x0{40}$/i.test(String(obj.owner))) throw new Error('owner 须为有效的非零以太坊收款地址');
  const owner = lower(String(obj.owner));
  let executor: string | undefined;
  if (obj.executor !== undefined && obj.executor !== null && String(obj.executor).trim() !== '') {
    if (!isAddress(obj.executor)) throw new Error('executor 地址无效');
    executor = lower(String(obj.executor));
    if (executor === owner) throw new Error('executor 与 owner 不能相同');
  }
  const rpcUrl = typeof obj.rpcUrl === 'string' && obj.rpcUrl.trim() ? obj.rpcUrl.trim() : undefined;
  if (rpcUrl !== undefined && !validEthHttpUrl(rpcUrl)) throw new Error('rpcUrl 须为 https 或本机/私网 http 地址');
  const sendRpcUrl = typeof obj.sendRpcUrl === 'string' && obj.sendRpcUrl.trim() ? obj.sendRpcUrl.trim() : undefined;
  if (sendRpcUrl !== undefined && !validEthHttpUrl(sendRpcUrl)) throw new Error('sendRpcUrl 须为 https 或本机/私网 http 地址');
  const wsUrl = typeof obj.wsUrl === 'string' && obj.wsUrl.trim() ? obj.wsUrl.trim() : undefined;
  if (wsUrl !== undefined && !validEthWsUrl(wsUrl)) throw new Error('wsUrl 须为 wss 或本机/私网 ws 地址');
  const ipcPath = typeof obj.ipcPath === 'string' && obj.ipcPath.trim() ? obj.ipcPath.trim() : undefined;
  if (ipcPath !== undefined && !validIpcPath(ipcPath)) throw new Error('ipcPath 无效');
  if (!rpcUrl && !ipcPath) throw new Error('rpcUrl 与 ipcPath 至少需要配置一项');

  const pollMs = obj.pollMs === undefined ? undefined : Number(obj.pollMs);
  if (pollMs !== undefined && (!Number.isInteger(pollMs) || pollMs < 100 || pollMs > 30_000)) throw new Error('pollMs 须为 100–30000 整数');

  return {
    listenHost, listenPort, dataDir, workerId, owner,
    ...(executor ? { executor } : {}),
    ...(rpcUrl ? { rpcUrl } : {}),
    ...(sendRpcUrl ? { sendRpcUrl } : {}),
    ...(wsUrl ? { wsUrl } : {}),
    ...(ipcPath ? { ipcPath } : {}),
    ...(pollMs !== undefined ? { pollMs } : {}),
  };
}

export function parseWorkerSecrets(raw: unknown, config: MevWorkerConfig): MevWorkerSecrets {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('worker 密钥文件须为 JSON 对象');
  const obj = raw as Record<string, unknown>;
  if (!validWorkerToken(obj.controlToken)) throw new Error('controlToken 须为 32–256 位字母、数字、- 或 _');
  if (typeof obj.privateKey !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(obj.privateKey)) throw new Error('privateKey 须为 0x 开头的 64 位十六进制私钥');
  const operator = addressOf(obj.privateKey);
  if (operator === config.owner || (config.executor && operator === config.executor)) {
    throw new Error('热钱包私钥对应的地址不能与 owner 或 executor 相同');
  }
  return { controlToken: obj.controlToken, privateKey: obj.privateKey };
}

/**
 * 读取密钥文件（优先 systemd LoadCredential 的 `$CREDENTIALS_DIRECTORY/secrets`，遵守 L211 绝不把私钥放进环境变量）。
 */
export function resolveWorkerSecretsPath(explicitPath?: string): string {
  if (explicitPath && explicitPath.trim()) return explicitPath.trim();
  const credDir = process.env.CREDENTIALS_DIRECTORY;
  if (credDir && credDir.trim()) return join(credDir.trim(), 'secrets');
  return '/etc/mev-worker/secrets.json';
}

export function loadWorkerFiles(configPath: string, secretsPath?: string): { config: MevWorkerConfig; secrets: MevWorkerSecrets } {
  let configRaw: unknown;
  try { configRaw = JSON.parse(readFileSync(configPath, 'utf8')); }
  catch { throw new Error(`读取配置文件失败：${configPath}`); }
  const config = parseWorkerConfig(configRaw);
  const resolvedSecrets = resolveWorkerSecretsPath(secretsPath);
  let secretsRaw: unknown;
  try { secretsRaw = JSON.parse(readFileSync(resolvedSecrets, 'utf8')); }
  catch { throw new Error('读取 MEV Worker 密钥文件失败（请检查 LoadCredential 或 0600 权限）'); }
  const secrets = parseWorkerSecrets(secretsRaw, config);
  return { config, secrets };
}
