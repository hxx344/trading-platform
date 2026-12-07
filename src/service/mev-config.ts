// MEV 套利模块配置与密钥校验（docs/mev.md）：
// 支持两种形态：
// 1) 远端节点模式（目标生产形态）：config.mev = { mode: 'remote', url, workerId? }，secrets.mev = { controlToken }（主平台零私钥）；
// 2) 本机托管模式（单机/开发兼容）：config.mev = { mode?: 'local', executor, owner, wsUrl?, ipcPath? }，secrets.mev = { rpcUrl, privateKey, sendRpcUrl? }。
import { ContractError, exactKeys } from '../contracts.ts';
import { addressOf, isAddress, lower } from '../mev/codec.ts';
import { sanitizeEndpointLabel, validEthHttpUrl, validEthWsUrl, validIpcPath } from '../eth/endpoints.ts';
import { validWorkerToken } from '../mev-worker/auth.ts';

export interface MevLocalConfig {
  mode?: 'local';
  executor: string;
  owner: string;
  wsUrl?: string;
  ipcPath?: string;
}

export interface MevRemoteConfig {
  mode: 'remote';
  url: string;
  workerId?: string;
}

export type MevServiceConfig = MevLocalConfig | MevRemoteConfig;

export interface MevLocalSecrets {
  rpcUrl: string;
  sendRpcUrl?: string;
  privateKey: string;
}

export interface MevRemoteSecrets {
  controlToken: string;
}

export type MevSecrets = MevLocalSecrets | MevRemoteSecrets;

export const isRemoteMevConfig = (config: MevServiceConfig | undefined): config is MevRemoteConfig => config?.mode === 'remote';
export const isRemoteMevSecrets = (secrets: MevSecrets | undefined): secrets is MevRemoteSecrets =>
  Boolean(secrets && 'controlToken' in secrets && typeof secrets.controlToken === 'string');

const reason = (error: unknown): string => error instanceof ContractError || error instanceof Error ? error.message : '格式错误';

/** 节点与远端 Worker URL 校验：允许 https://，或本机/私网/Tailscale 段 http://。 */
export function validRpcUrl(value: unknown): value is string {
  return validEthHttpUrl(value);
}

export function parseMevConfig(value: unknown): MevServiceConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('mev 无效：须为对象');
  const rawObj = value as Record<string, unknown>;
  if (rawObj.mode === 'remote') {
    let raw: Record<string, unknown>;
    try { raw = exactKeys(value, ['mode', 'url'], ['workerId']); } catch (error) { throw new Error(`mev 远端配置无效：${reason(error)}`); }
    if (!validRpcUrl(raw.url)) throw new Error('mev.url 须为 https 地址（本机或私网/Tailscale 可用 http）');
    const parsedUrl = new URL(String(raw.url).trim());
    if ((parsedUrl.pathname !== '/' && parsedUrl.pathname !== '') || parsedUrl.search || parsedUrl.hash) {
      throw new Error('mev.url 须为纯净源站地址（不含路径前缀、查询参数或片段，如 https://100.x.y.z:4735）');
    }
    const url = parsedUrl.origin;
    const workerId = raw.workerId !== undefined ? String(raw.workerId).trim() : undefined;
    if (workerId !== undefined && (!workerId || workerId.length > 64)) throw new Error('mev.workerId 须为 1–64 字符');
    return { mode: 'remote', url, ...(workerId ? { workerId } : {}) };
  }

  let raw: Record<string, unknown>;
  try { raw = exactKeys(value, ['executor', 'owner'], ['mode', 'wsUrl', 'ipcPath']); } catch (error) { throw new Error(`mev 无效：${reason(error)}`); }
  if (raw.mode !== undefined && raw.mode !== 'local') throw new Error('mev.mode 须为 local 或 remote');
  if (!isAddress(raw.executor) || !isAddress(raw.owner)) throw new Error('mev.executor 与 mev.owner 须为 0x 开头的 40 位十六进制地址');
  if (lower(raw.executor) === lower(raw.owner)) throw new Error('mev.executor 与 mev.owner 不能是同一个地址');
  if (raw.wsUrl !== undefined && !validEthWsUrl(raw.wsUrl)) throw new Error('mev.wsUrl 须为 wss 地址（本机或私网可用 ws）');
  if (raw.ipcPath !== undefined && !validIpcPath(raw.ipcPath)) throw new Error('mev.ipcPath 无效');
  return {
    ...(raw.mode === 'local' ? { mode: 'local' as const } : {}),
    executor: lower(raw.executor),
    owner: lower(raw.owner),
    ...(typeof raw.wsUrl === 'string' ? { wsUrl: raw.wsUrl.trim() } : {}),
    ...(typeof raw.ipcPath === 'string' ? { ipcPath: raw.ipcPath.trim() } : {}),
  };
}

export function parseMevSecrets(value: Record<string, unknown>): MevSecrets | undefined {
  if (value.mev === undefined) return undefined;
  if (!value.mev || typeof value.mev !== 'object' || Array.isArray(value.mev)) throw new Error('mev 密钥须为对象');
  const rec = value.mev as Record<string, unknown>;
  if ('controlToken' in rec) {
    let raw: Record<string, unknown>;
    try { raw = exactKeys(rec, ['controlToken'], []); } catch { throw new Error('mev 的远端密钥只允许包含 controlToken'); }
    if (!validWorkerToken(raw.controlToken)) throw new Error('mev 的 controlToken 须为 32–256 位字母、数字、- 或 _');
    return { controlToken: raw.controlToken };
  }
  let raw: Record<string, unknown>;
  try { raw = exactKeys(rec, ['rpcUrl', 'privateKey'], ['sendRpcUrl']); } catch { throw new Error('mev 的字段须为 rpcUrl、privateKey，可另有 sendRpcUrl'); }
  if (!validRpcUrl(raw.rpcUrl) || (raw.sendRpcUrl !== undefined && !validRpcUrl(raw.sendRpcUrl))) {
    throw new Error('mev 的节点地址须为 https 地址（本机或内网自建节点可用 http）');
  }
  if (typeof raw.privateKey !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(raw.privateKey)) throw new Error('mev 的私钥格式无效');
  try { addressOf(raw.privateKey); } catch { throw new Error('mev 的私钥格式无效'); }
  return { rpcUrl: raw.rpcUrl, privateKey: raw.privateKey, ...(typeof raw.sendRpcUrl === 'string' ? { sendRpcUrl: raw.sendRpcUrl } : {}) };
}

/** 校验配置与密钥形态匹配及本机热钱包专用性；远端模式主平台不持私钥，仅校验存在 controlToken。 */
export function assertDedicatedWallet(config: MevServiceConfig, secrets: MevSecrets, others: readonly string[]): void {
  if (isRemoteMevConfig(config)) {
    if (!isRemoteMevSecrets(secrets)) throw new Error('config.json 的 mev 为远端节点模式，密钥文件须提供 controlToken（不得在主平台存私钥）');
    return;
  }
  if (isRemoteMevSecrets(secrets)) throw new Error('config.json 的 mev 为本机托管模式，密钥文件须提供 rpcUrl 与 privateKey');
  const operator = addressOf(secrets.privateKey);
  if (operator === config.owner || operator === config.executor) throw new Error('mev 的热钱包不能是 owner 或执行合约的地址');
  if (others.some(address => lower(address) === operator)) throw new Error('mev 的热钱包与某个 ASTER 账户共用同一个钱包；热钱包必须专用');
}

const short = (address: string): string => `${address.slice(0, 6)}…${address.slice(-4)}`;

export function mevSummary(config: MevServiceConfig | undefined, secrets: MevSecrets | undefined): string {
  if (!config || !secrets) return '';
  if (isRemoteMevConfig(config)) {
    const label = config.workerId ? `${config.workerId} @ ` : '';
    return `，MEV 套利（以太坊主网，远端节点 ${label}${sanitizeEndpointLabel(config.url)}）`;
  }
  if (isRemoteMevSecrets(secrets)) return '';
  return `，MEV 套利（以太坊主网，执行合约 ${short(config.executor)}，热钱包 ${short(addressOf(secrets.privateKey))}）`;
}
