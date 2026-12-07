// Apyx Flashbots MEV-Share SSE 事件流与 mev_sendBundle 同块 N Backrun 适配器（复用 src/eth/mev-share.ts，严守 L206/L213）。
// 业务差异：默认监听 Curve apxUSD/USDC 与 apyUSD/apxUSD 池，并将通用 EthMevShareHintEvent 映射为含 hasCurveSwapTopic / matchedPools 的 Apyx 提示结构。
import { lower, type Hex } from '../mev/codec.ts';
import {
  buildMevShareBackrunPayload,
  createEthMevShareStream,
  DEFAULT_MEV_SHARE_BACKOFF_MS,
  DEFAULT_MEV_SHARE_CONNECT_TIMEOUT_MS,
  DEFAULT_MEV_SHARE_IDLE_TIMEOUT_MS,
  DEFAULT_MEV_SHARE_SUBMIT_TIMEOUT_MS,
  parseEthMevShareHintPayload,
  submitMevShareBackrunBundle as submitEthMevShareBackrunBundle,
  type EthMevShareHintEvent,
  type EthMevShareHintLog,
  type EthMevShareHintTx,
  type EthMevShareStreamState,
  type EthMevShareStreamStatus,
  type MevShareBackrunParams,
  type MevShareBundlePayload,
  type MevShareBundleSubmitResult,
} from '../eth/mev-share.ts';
import { APYX_CONTRACTS, CURVE_TOKEN_EXCHANGE_TOPIC } from './contracts.ts';
import type { FetchImpl } from './rpc.ts';
import { sanitizeFlashLoopError } from './flash-loop-types.ts';

export {
  buildMevShareBackrunPayload,
  DEFAULT_MEV_SHARE_BACKOFF_MS,
  DEFAULT_MEV_SHARE_CONNECT_TIMEOUT_MS,
  DEFAULT_MEV_SHARE_IDLE_TIMEOUT_MS,
  DEFAULT_MEV_SHARE_SUBMIT_TIMEOUT_MS,
  type EthMevShareHintLog as MevShareHintLog,
  type EthMevShareHintTx as MevShareHintTx,
  type EthMevShareStreamState as MevShareStreamState,
  type MevShareBackrunParams,
  type MevShareBundlePayload,
  type MevShareBundleSubmitResult,
};

export const DEFAULT_MEV_SHARE_WATCH_POOLS = [
  lower(APYX_CONTRACTS.curveApxUsdc),
  lower(APYX_CONTRACTS.curveApyApx),
] as const;

const EMPTY_POOL_IDS: ReadonlySet<string> = new Set();

export interface MevShareHintEvent {
  /** 待同块 Backrun 的目标受保护交易哈希（32 字节 hex）。 */
  hash: Hex;
  /** 命中的监听池地址列表（去重小写）。 */
  matchedPools: string[];
  /** 是否在监听池日志中命中 Curve TokenExchange topic0。 */
  hasCurveSwapTopic: boolean;
  logs: EthMevShareHintLog[];
  txs: EthMevShareHintTx[];
  mevGasPrice: string | null;
  gasUsed: string | null;
  receivedAt: number;
}

export interface MevShareStreamStatus {
  state: EthMevShareStreamState;
  endpointLabel: string;
  connected: boolean;
  reconnectAttempts: number;
  eventsReceived: number;
  hintsMatched: number;
  lastEventAt: number | null;
  lastError: string | null;
}

export interface MevShareStreamOptions {
  /** MEV-Share SSE 源地址（默认 https://mev-share.flashbots.net）。 */
  sseUrl?: string;
  /** 监听的目标池/合约地址列表（默认 Curve apxUSD/USDC + apyUSD/apxUSD）。 */
  watchAddresses?: readonly string[];
  onHint: (hint: MevShareHintEvent) => void | Promise<void>;
  onStatusChange?: (status: MevShareStreamStatus) => void;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  fetchImpl?: FetchImpl;
  reconnectBackoffMs?: readonly number[];
  /** 仅用于初始建连与响应头超时（毫秒，默认 10_000ms）；建连成功后立即清除，绝不中断长连接 SSE 正文流。 */
  connectTimeoutMs?: number;
  /** 可选独立 SSE 空闲看门狗超时（毫秒，默认 60_000ms，传 0 关闭）；任何字节（含 `:ping` 心跳注释）均重置。 */
  idleTimeoutMs?: number;
  now?: () => number;
}

export interface MevShareStream {
  start(): void;
  stop(): void;
  getStatus(): MevShareStreamStatus;
  isRunning(): boolean;
}

function toApyxMevShareHint(ethHint: EthMevShareHintEvent): MevShareHintEvent {
  const matchedSet = new Set(ethHint.matchedAddresses);
  const hasCurveSwapTopic = ethHint.logs.some(
    log => matchedSet.has(log.address) && log.topics[0] === CURVE_TOKEN_EXCHANGE_TOPIC,
  );
  return {
    hash: ethHint.hash,
    matchedPools: ethHint.matchedAddresses,
    hasCurveSwapTopic,
    logs: ethHint.logs,
    txs: ethHint.txs,
    mevGasPrice: ethHint.mevGasPrice,
    gasUsed: ethHint.gasUsed,
    receivedAt: ethHint.receivedAt,
  };
}

function toApyxStreamStatus(status: EthMevShareStreamStatus): MevShareStreamStatus {
  return {
    state: status.state,
    endpointLabel: status.endpointLabel,
    connected: status.connected,
    reconnectAttempts: status.reconnectAttempts,
    eventsReceived: status.eventsReceived,
    hintsMatched: status.hintsMatched,
    lastEventAt: status.lastEventAt,
    lastError: status.lastError,
  };
}

/** 解析单条 MEV-Share SSE data JSON 并按目标池地址集合过滤。 */
export function parseMevShareHintPayload(
  rawJson: string,
  watchAddresses: ReadonlySet<string>,
  receivedAt: number,
): MevShareHintEvent | null {
  const ethHint = parseEthMevShareHintPayload(rawJson, watchAddresses, EMPTY_POOL_IDS, receivedAt);
  return ethHint ? toApyxMevShareHint(ethHint) : null;
}

/** 创建 Flashbots MEV-Share SSE 流客户端（委托 src/eth/mev-share.ts 统一流与退避重连框架）。 */
export function createMevShareStream(options: MevShareStreamOptions): MevShareStream {
  const watchAddresses = options.watchAddresses && options.watchAddresses.length > 0
    ? options.watchAddresses
    : DEFAULT_MEV_SHARE_WATCH_POOLS;
  const inner = createEthMevShareStream({
    sseUrl: options.sseUrl,
    watchAddresses,
    onHint: ethHint => options.onHint(toApyxMevShareHint(ethHint)),
    onStatusChange: options.onStatusChange
      ? status => options.onStatusChange!(toApyxStreamStatus(status))
      : undefined,
    log: options.log,
    fetchImpl: options.fetchImpl,
    reconnectBackoffMs: options.reconnectBackoffMs,
    connectTimeoutMs: options.connectTimeoutMs,
    idleTimeoutMs: options.idleTimeoutMs,
    now: options.now,
    sanitizeError: sanitizeFlashLoopError,
  });
  return {
    start: () => inner.start(),
    stop: () => inner.stop(),
    getStatus: () => toApyxStreamStatus(inner.getStatus()),
    isRunning: () => inner.isRunning(),
  };
}

/**
 * 向 Flashbots MEV-Share Relay 提交 mev_sendBundle 同块 N Backrun 捆绑包。
 * 委托 src/eth/mev-share.ts 统一签名提交与 L213 保守分类，使用 Apyx 脱敏器。
 */
export async function submitMevShareBackrunBundle(params: MevShareBackrunParams): Promise<MevShareBundleSubmitResult> {
  return submitEthMevShareBackrunBundle({
    ...params,
    sanitizeError: params.sanitizeError ?? sanitizeFlashLoopError,
  });
}
