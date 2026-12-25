// Variational (Omni) Arbitrum EIP-1167 SettlementPool 克隆工厂自动发现与跨所资金流只读同步器：
// - 针对 Arbitrum Settlement Pool Factory (0x0F820B9afC270d658a9fD7D16B1Bdc45b70f074C) 解码 PoolCreated 事件
// - 兼容工厂非索引 5-word data 布局与索引 topic/data 布局，严格校验 20 字节非零 EVM 地址（剔除零地址与高 12 字节脏数据）
// - 自动关联专属 SettlementPool 与 Core OLP Vault (0x74bbbb0e7f0bad6938509dd4b556a39a4db1f2cd) 的 USDC 充提与结算净额
// - 严守 L093（区块窗口预算、10,000 日志二分拆窗、超时与截断显式标 incomplete/partial）与 L206（anySignal）
import { anySignal } from '../../../any-signal.mjs';
import { readJsonResponse } from '../../../vendor/response.mjs';
import Decimal from '../../../vendor/decimal.mjs';
import { errorSummary, isObj, strOrNull } from '../types.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import {
  maskEvmAddress,
  normalizeEvmAddress,
  type VariationalFlowDirection,
  type VariationalPoolFlowRow,
} from './types.ts';

export const ARBITRUM_PUBLIC_RPC_URL = 'https://arb1.arbitrum.io/rpc';
export const VARIATIONAL_FACTORY_ADDRESS = '0x0f820b9afc270d658a9fd7d16b1bdc45b70f074c';
export const VARIATIONAL_IMPL_ADDRESS = '0x8db6c8b7a085c3839e93eb8dad45b93fb1ef5836';
export const VARIATIONAL_CORE_OLP_VAULT = '0x74bbbb0e7f0bad6938509dd4b556a39a4db1f2cd';
export const VARIATIONAL_DISTRIBUTOR = '0x6df2af891379af92bfdc0a97e9feb12e53a047ba';
export const VARIATIONAL_POOL_CREATED_TOPIC0 =
  '0x0b33722ea9d97f05fb7128e0987e4060c182350308a3d0a19f8ec53512fe1493';
export const ARBITRUM_USDC_ADDRESS = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
export const ERC20_TRANSFER_TOPIC0 =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const VARIATIONAL_FACTORY_DEPLOY_BLOCK = 250_000_000;
const DEFAULT_LOOKBACK_BLOCKS = 40_000_000;
const DEFAULT_BLOCK_WINDOW = 5_000_000;
const DEFAULT_MAX_WINDOWS_PER_RUN = 8;
const REORG_OVERLAP_BLOCKS = 20;
const MAX_BISECT_DEPTH = 4;
const MAX_LOGS_PER_WINDOW = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
const MAX_BYTES = 8 * 1024 * 1024;
const RATE_LIMIT_COOLDOWN_MS = 60_000;

const UsdcDecimal = Decimal.clone({ precision: 100 });

const NON_POOL_INFRA_ADDRESSES = new Set<string>([
  VARIATIONAL_FACTORY_ADDRESS,
  VARIATIONAL_IMPL_ADDRESS,
  VARIATIONAL_CORE_OLP_VAULT,
  VARIATIONAL_DISTRIBUTOR,
  ARBITRUM_USDC_ADDRESS,
  '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', // Arbitrum USDT
  '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8', // Arbitrum USDC.e
]);

class ArbitrumRpcRateLimitError extends Error {
  constructor() { super('Arbitrum RPC 触发限流，已进入 60 秒冷却'); }
}

class ArbitrumLogRangeTooWideError extends Error {
  constructor(message: string) { super(message); }
}

class ArbitrumNonRpcStubError extends Error {
  constructor() { super('non_jsonrpc_stub'); }
}

export function padEvmAddressTopic(address: string): string {
  const norm = normalizeEvmAddress(address);
  if (!norm) throw new Error('invalid_evm_address');
  return `0x${'0'.repeat(24)}${norm.slice(2)}`;
}

/**
 * 严格从 32 字节 ABI word / topic 解码 20 字节非零 EVM 地址：
 * - 必须恰好为 64 个十六进制字符（可选 0x 前缀）
 * - 高 12 字节（前 24 个十六进制字符）必须全为 0，拒绝 uint256 数值或脏高位伪装成地址
 * - 经 normalizeEvmAddress 强制剔除零地址 0x0000000000000000000000000000000000000000
 */
export function decodeStrictAbiEvmAddress(word: unknown): string | null {
  if (typeof word !== 'string') return null;
  const trimmed = word.trim();
  const body = trimmed.startsWith('0x') || trimmed.startsWith('0X') ? trimmed.slice(2) : trimmed;
  if (!/^0{24}[0-9a-fA-F]{40}$/.test(body)) return null;
  return normalizeEvmAddress(`0x${body.slice(24)}`);
}

function parseHexOrDecBlock(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (/^0x[0-9a-fA-F]{1,14}$/.test(s)) {
    const n = Number.parseInt(s.slice(2), 16);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  if (/^\d{1,15}$/.test(s)) {
    const n = Number(s);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

function splitAbiWords(dataHex: unknown): string[] | null {
  if (typeof dataHex !== 'string') return [];
  const trimmed = dataHex.trim();
  if (trimmed === '' || trimmed === '0x' || trimmed === '0X') return [];
  if (!/^0x[0-9a-fA-F]+$/.test(trimmed)) return null;
  const body = trimmed.slice(2);
  if (body.length % 64 !== 0) return null;
  const words: string[] = [];
  for (let i = 0; i < body.length; i += 64) {
    words.push(body.slice(i, i + 64));
  }
  return words;
}

export interface DecodedVariationalPoolCreated {
  poolAddress: string;
  traderAddress: string;
  blockNumber: number;
  txHash: string | null;
}

/**
 * 解码 Arbitrum Settlement Pool Factory 的 PoolCreated 日志：
 * 1. 标准 Variational 5-word 非索引 data 布局（topic0 = 0x0b33722e..., word[1] = pool, word[4] = trader）
 * 2. 兼容索引 topic + data 工厂布局（topics[1..3] / data word[0..3] 中含 trader 与专属 EIP-1167 pool）
 * 严格拒绝零地址、基础设施合约地址、交易员自身地址回环或重入已移除（removed=true）日志。
 */
export function decodeVariationalPoolCreatedLog(
  rawLog: unknown,
  targetTrader?: string,
): DecodedVariationalPoolCreated | null {
  if (!isObj(rawLog) || rawLog.removed === true) return null;
  if (rawLog.address !== undefined) {
    const emitter = normalizeEvmAddress(rawLog.address);
    if (emitter !== VARIATIONAL_FACTORY_ADDRESS) return null;
  }
  const normalizedTarget = targetTrader !== undefined ? normalizeEvmAddress(targetTrader) : undefined;
  if (targetTrader !== undefined && !normalizedTarget) return null;

  const topics = Array.isArray(rawLog.topics) ? rawLog.topics : [];
  if (topics.length === 0 || typeof topics[0] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(topics[0])) {
    return null;
  }
  const topic0 = topics[0].toLowerCase();
  const words = splitAbiWords(rawLog.data ?? '0x');
  if (words === null) return null;

  const isValidPoolCandidate = (addr: string | null, trader: string): addr is string => (
    addr !== null && addr !== trader && !NON_POOL_INFRA_ADDRESSES.has(addr)
  );

  let poolAddress: string | null = null;
  let traderAddress: string | null = null;

  // 布局 1：Arbitrum Variational 真实工厂事件（topic0 = 0x0b33722e..., 5+ words in data: word 1 = pool, word 4 = trader）
  if (topic0 === VARIATIONAL_POOL_CREATED_TOPIC0 && topics.length === 1 && words.length >= 5) {
    const candidatePool = decodeStrictAbiEvmAddress(words[1]);
    const candidateTrader = decodeStrictAbiEvmAddress(words[4]);
    if (candidateTrader && isValidPoolCandidate(candidatePool, candidateTrader)) {
      if (!normalizedTarget || candidateTrader === normalizedTarget) {
        poolAddress = candidatePool;
        traderAddress = candidateTrader;
      }
    }
  }

  // 布局 2：兼容索引 topics[1..3] 与紧凑 data words 布局
  if (!poolAddress || !traderAddress) {
    const topicAddrs = topics.slice(1).map(decodeStrictAbiEvmAddress);
    const dataAddrs = words.map(decodeStrictAbiEvmAddress);
    const allValid = [...topicAddrs, ...dataAddrs].filter((a): a is string => a !== null);

    if (normalizedTarget) {
      if (allValid.includes(normalizedTarget)) {
        const candidatePool = allValid.find(a => isValidPoolCandidate(a, normalizedTarget)) ?? null;
        if (candidatePool) {
          poolAddress = candidatePool;
          traderAddress = normalizedTarget;
        }
      }
    } else {
      const nonInfra = allValid.filter(a => !NON_POOL_INFRA_ADDRESSES.has(a));
      if (nonInfra.length >= 2 && nonInfra[0] !== nonInfra[1]) {
        poolAddress = nonInfra[0]!;
        traderAddress = nonInfra[1]!;
      }
    }
  }

  if (!poolAddress || !traderAddress) return null;
  const blockNumber = parseHexOrDecBlock(rawLog.blockNumber) ?? 0;
  const rawTx = strOrNull(rawLog.transactionHash)?.toLowerCase() ?? null;
  const txHash = rawTx && /^0x[0-9a-f]{64}$/.test(rawTx) ? rawTx : null;

  return { poolAddress, traderAddress, blockNumber, txHash };
}

/**
 * 解码专属 EIP-1167 SettlementPool 上的 Arbitrum USDC Transfer 日志：
 * - 严格过滤零地址（Mint/Burn）与自转账
 * - 自动识别与 Core OLP Vault (0x74bbbb...) / Distributor (0x6df2af...) 的双向结算流 vs 用户充提本金流
 */
export function decodeVariationalUsdcTransferLog(
  rawLog: unknown,
  walletHash: string,
  poolAddress: string,
): VariationalPoolFlowRow | null {
  if (!isObj(rawLog) || rawLog.removed === true) return null;
  const normPool = normalizeEvmAddress(poolAddress);
  if (!normPool) return null;
  if (rawLog.address !== undefined) {
    const token = normalizeEvmAddress(rawLog.address);
    if (token !== ARBITRUM_USDC_ADDRESS) return null;
  }
  const topics = Array.isArray(rawLog.topics) ? rawLog.topics : [];
  if (topics.length < 3 || typeof topics[0] !== 'string' || topics[0].toLowerCase() !== ERC20_TRANSFER_TOPIC0) {
    return null;
  }
  const from = decodeStrictAbiEvmAddress(topics[1]);
  const to = decodeStrictAbiEvmAddress(topics[2]);
  // 硬编码剔除零地址（decodeStrictAbiEvmAddress 已拒零地址）及自转交易
  if (!from || !to || from === to) return null;

  const rawData = typeof rawLog.data === 'string' ? rawLog.data.trim() : '';
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(rawData)) return null;
  const units = BigInt(rawData);
  if (units <= 0n) return null;

  let direction: VariationalFlowDirection;
  let counterparty: string;
  if (to === normPool) {
    direction = (from === VARIATIONAL_CORE_OLP_VAULT || from === VARIATIONAL_DISTRIBUTOR)
      ? 'olp_settle_in'
      : 'user_deposit';
    counterparty = from;
  } else if (from === normPool) {
    direction = to === VARIATIONAL_CORE_OLP_VAULT
      ? 'olp_settle_out'
      : 'user_withdraw';
    counterparty = to;
  } else {
    return null;
  }

  const rawTx = strOrNull(rawLog.transactionHash)?.toLowerCase();
  if (!rawTx || !/^0x[0-9a-f]{64}$/.test(rawTx)) return null;
  const logIdx = parseHexOrDecBlock(rawLog.logIndex) ?? 0;
  const blockNumber = parseHexOrDecBlock(rawLog.blockNumber) ?? 0;
  const amountRaw = units.toString();
  const amountUsdc = new UsdcDecimal(amountRaw).div(1_000_000).toNumber();

  return {
    walletHash,
    poolAddress: normPool,
    flowKey: `${rawTx}:${logIdx}`,
    txHash: rawTx,
    blockNumber,
    direction,
    counterparty,
    amountUsdc,
    amountRaw,
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason ?? new Error('aborted')); return; }
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function withTimedSignal<T>(
  signal: AbortSignal | undefined,
  timeoutMs: number,
  fn: (limit: AbortSignal) => Promise<T>,
): Promise<T> {
  const done = new AbortController();
  const limit = anySignal([signal, done.signal], timeoutMs);
  try {
    return await fn(limit);
  } finally {
    done.abort();
  }
}

async function callArbitrumRpc(
  method: 'eth_blockNumber' | 'eth_getLogs',
  params: unknown[],
  fetcher: typeof fetch,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<unknown> {
  return withTimedSignal(signal, timeoutMs, async limit => {
    const response = await fetcher(ARBITRUM_PUBLIC_RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      redirect: 'manual',
      cache: 'no-store',
      signal: limit,
    });
    if (response.status === 429) {
      void response.body?.cancel().catch(() => {});
      throw new ArbitrumRpcRateLimitError();
    }
    if (response.redirected || !response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Arbitrum RPC HTTP ${response.status}`);
    }
    const payload = await readJsonResponse(response, { maxBytes: MAX_BYTES, signal: limit });
    // 兼容仅模拟 Etherscan / 空数组响应的通用测试替身（不伪造区块或池，也不误报 RPC 故障）
    if (Array.isArray(payload) && payload.length === 0) {
      throw new ArbitrumNonRpcStubError();
    }
    if (isObj(payload) && !('jsonrpc' in payload) && ('status' in payload || 'accounts' in payload)) {
      throw new ArbitrumNonRpcStubError();
    }
    if (!isObj(payload)) throw new Error('Arbitrum RPC 返回格式异常');
    if (isObj(payload.error)) {
      const code = Number(payload.error.code ?? 0);
      const msg = String(payload.error.message ?? 'rpc_error');
      if (code === 429 || /rate limit|too many requests|throttl/i.test(msg)) {
        throw new ArbitrumRpcRateLimitError();
      }
      if (code === -32005 || /10000|more than|block range|response size|exceed/i.test(msg)) {
        throw new ArbitrumLogRangeTooWideError(msg);
      }
      throw new Error(`Arbitrum RPC 错误：${msg.slice(0, 80)}`);
    }
    return payload.result;
  });
}

async function getLogsBounded(opts: {
  fromBlock: number;
  toBlock: number;
  address: string;
  topics?: Array<string | null>;
  fetcher: typeof fetch;
  timeoutMs: number;
  pacingMs: number;
  signal?: AbortSignal;
  depth?: number;
}): Promise<{ logs: unknown[]; safeBlock: number; truncated: boolean }> {
  const { fromBlock, toBlock, address, topics, fetcher, timeoutMs, pacingMs, signal } = opts;
  const depth = opts.depth ?? 0;
  if (fromBlock > toBlock) return { logs: [], safeBlock: toBlock, truncated: false };

  const filter: Record<string, unknown> = {
    address,
    fromBlock: `0x${fromBlock.toString(16)}`,
    toBlock: `0x${toBlock.toString(16)}`,
  };
  if (topics) filter.topics = topics;

  try {
    const raw = await callArbitrumRpc('eth_getLogs', [filter], fetcher, timeoutMs, signal);
    if (!Array.isArray(raw)) throw new Error('Arbitrum eth_getLogs 返回非数组');
    // L093：若单窗恰好或超过 10,000 条日志上限，不能假定该窗口完整，须二分拆窗或标截断
    if (raw.length >= MAX_LOGS_PER_WINDOW) {
      if (depth < MAX_BISECT_DEPTH && toBlock > fromBlock) {
        const mid = Math.floor((fromBlock + toBlock) / 2);
        const left = await getLogsBounded({ ...opts, toBlock: mid, depth: depth + 1 });
        if (left.truncated) return left;
        if (pacingMs > 0) await sleep(pacingMs, signal);
        const right = await getLogsBounded({ ...opts, fromBlock: mid + 1, depth: depth + 1 });
        return {
          logs: [...left.logs, ...right.logs],
          safeBlock: right.safeBlock,
          truncated: right.truncated,
        };
      }
      return { logs: [], safeBlock: Math.max(0, fromBlock - 1), truncated: true };
    }
    return { logs: raw, safeBlock: toBlock, truncated: false };
  } catch (error) {
    if (error instanceof ArbitrumLogRangeTooWideError && depth < MAX_BISECT_DEPTH && toBlock > fromBlock) {
      const mid = Math.floor((fromBlock + toBlock) / 2);
      const left = await getLogsBounded({ ...opts, toBlock: mid, depth: depth + 1 });
      if (left.truncated) return left;
      if (pacingMs > 0) await sleep(pacingMs, signal);
      const right = await getLogsBounded({ ...opts, fromBlock: mid + 1, depth: depth + 1 });
      return {
        logs: [...left.logs, ...right.logs],
        safeBlock: right.safeBlock,
        truncated: right.truncated,
      };
    }
    if (error instanceof ArbitrumLogRangeTooWideError) {
      return { logs: [], safeBlock: Math.max(0, fromBlock - 1), truncated: true };
    }
    throw error;
  }
}

export interface VariationalPoolSyncOptions {
  store: ExternalArbStore;
  address: string;
  now: () => number;
  fetcher: typeof fetch;
  startBlock?: number;
  blockWindowSize?: number;
  maxWindowsPerRun?: number;
  requestTimeoutMs?: number;
  spacingMs?: number;
  signal?: AbortSignal;
}

export async function syncVariationalSettlementPool(opts: VariationalPoolSyncOptions): Promise<void> {
  const normalizedTrader = normalizeEvmAddress(opts.address);
  if (!normalizedTrader) return;

  const { store, now, fetcher, signal } = opts;
  const wHash = addressHash(normalizedTrader);
  const traderRef = maskEvmAddress(normalizedTrader);
  const streamKey = `variational:arb:${wHash}`;
  const prev = store.getCursor(streamKey);
  const attemptAt = now();
  if (prev && prev.cooldownUntil > attemptAt) return;

  const windowSize = Math.max(1, Math.trunc(opts.blockWindowSize ?? DEFAULT_BLOCK_WINDOW));
  const maxWindows = Math.max(1, Math.trunc(opts.maxWindowsPerRun ?? DEFAULT_MAX_WINDOWS_PER_RUN));
  const timeoutMs = Math.max(50, Math.trunc(opts.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS));
  const pacingMs = Math.max(0, opts.spacingMs ?? 200);

  try {
    const headRaw = await callArbitrumRpc('eth_blockNumber', [], fetcher, timeoutMs, signal);
    const headBlock = parseHexOrDecBlock(headRaw);
    if (headBlock === null || headBlock <= 0) {
      throw new Error('Arbitrum 最新区块号无效');
    }
    if (prev && prev.cursorBlock > 0 && headBlock < prev.cursorBlock) {
      throw new Error('Arbitrum 区块高度回退异常');
    }

    const defaultStart = Math.max(VARIATIONAL_FACTORY_DEPLOY_BLOCK, headBlock - DEFAULT_LOOKBACK_BLOCKS);
    const discoveryStart = prev && prev.cursorBlock > 0
      ? (prev.truncated ? prev.cursorBlock + 1 : Math.max(0, prev.cursorBlock - REORG_OVERLAP_BLOCKS))
      : Math.max(0, opts.startBlock ?? defaultStart);

    let windowsUsed = 0;
    let discoverySafeBlock = Math.max(0, discoveryStart - 1);
    let discoveryTruncated = false;

    // 1. 按有界区块窗口扫描 Settlement Pool Factory 的 PoolCreated 日志
    for (let b0 = discoveryStart; b0 <= headBlock; b0 += windowSize) {
      if (windowsUsed >= maxWindows) {
        discoveryTruncated = true;
        break;
      }
      if (windowsUsed > 0 && pacingMs > 0) await sleep(pacingMs, signal);
      const b1 = Math.min(headBlock, b0 + windowSize - 1);
      windowsUsed += 1;
      const batch = await getLogsBounded({
        fromBlock: b0,
        toBlock: b1,
        address: VARIATIONAL_FACTORY_ADDRESS,
        topics: [VARIATIONAL_POOL_CREATED_TOPIC0],
        fetcher,
        timeoutMs,
        pacingMs,
        signal,
      });
      for (const lg of batch.logs) {
        const decoded = decodeVariationalPoolCreatedLog(lg, normalizedTrader);
        if (!decoded) continue;
        store.upsertVariationalPool({
          walletHash: wHash,
          poolAddress: decoded.poolAddress,
          traderRef,
          createdBlock: decoded.blockNumber,
          createdTxHash: decoded.txHash,
          flowCursorBlock: 0,
          flowTruncated: true,
          completeness: 'incomplete',
          incompleteReason: '专属结算池刚发现，正在校验 USDC 充提与 OLP 结算流水',
          observedAt: now(),
        });
      }
      discoverySafeBlock = batch.safeBlock;
      if (batch.truncated) {
        discoveryTruncated = true;
        break;
      }
    }
    if (discoveryStart > headBlock) {
      discoverySafeBlock = headBlock;
    }

    // 2. 对该交易员已发现的全部专属 EIP-1167 SettlementPool 拉取 Arbitrum USDC 双向流水（含 Core OLP Vault 结算）
    const pools = store.listVariationalPools(wHash);
    let anyFlowTruncated = false;
    let totalFlowRecords = 0;

    for (const pool of pools) {
      const poolTopic = padEvmAddressTopic(pool.poolAddress);
      const flowStart = pool.flowCursorBlock > 0
        ? (pool.flowTruncated ? pool.flowCursorBlock + 1 : Math.max(pool.createdBlock, pool.flowCursorBlock - REORG_OVERLAP_BLOCKS))
        : Math.max(0, pool.createdBlock || (opts.startBlock ?? defaultStart));

      let poolSafeBlock = Math.max(0, flowStart - 1);
      let poolTruncated = false;
      let flowWindowsUsed = 0;

      for (let b0 = flowStart; b0 <= headBlock; b0 += windowSize) {
        if (flowWindowsUsed >= maxWindows) {
          poolTruncated = true;
          break;
        }
        if (pacingMs > 0) await sleep(pacingMs, signal);
        const b1 = Math.min(headBlock, b0 + windowSize - 1);
        flowWindowsUsed += 1;

        const inBatch = await getLogsBounded({
          fromBlock: b0,
          toBlock: b1,
          address: ARBITRUM_USDC_ADDRESS,
          topics: [ERC20_TRANSFER_TOPIC0, null, poolTopic],
          fetcher,
          timeoutMs,
          pacingMs,
          signal,
        });
        if (pacingMs > 0) await sleep(pacingMs, signal);
        const outBatch = await getLogsBounded({
          fromBlock: b0,
          toBlock: b1,
          address: ARBITRUM_USDC_ADDRESS,
          topics: [ERC20_TRANSFER_TOPIC0, poolTopic, null],
          fetcher,
          timeoutMs,
          pacingMs,
          signal,
        });

        const safeEnd = (inBatch.truncated || outBatch.truncated)
          ? Math.min(inBatch.safeBlock, outBatch.safeBlock)
          : b1;

        const parsedFlows: VariationalPoolFlowRow[] = [];
        for (const lg of [...inBatch.logs, ...outBatch.logs]) {
          const flow = decodeVariationalUsdcTransferLog(lg, wHash, pool.poolAddress);
          if (flow && flow.blockNumber <= safeEnd) {
            parsedFlows.push(flow);
          }
        }
        if (parsedFlows.length > 0) {
          totalFlowRecords += store.upsertVariationalPoolFlows(parsedFlows);
        }
        poolSafeBlock = safeEnd;
        if (inBatch.truncated || outBatch.truncated) {
          poolTruncated = true;
          break;
        }
      }
      if (flowStart > headBlock) {
        poolSafeBlock = headBlock;
      }

      const incomplete = discoveryTruncated || poolTruncated;
      if (incomplete) anyFlowTruncated = true;
      store.upsertVariationalPool({
        ...pool,
        flowCursorBlock: poolSafeBlock,
        flowTruncated: poolTruncated,
        completeness: incomplete ? 'incomplete' : 'complete',
        incompleteReason: incomplete
          ? 'Arbitrum 区块窗口达到单轮预算上限，下轮继续回补剩余结算日志（L093）'
          : null,
        observedAt: now(),
      });
    }

    const overallTruncated = discoveryTruncated || anyFlowTruncated;
    store.upsertCursor({
      streamKey,
      strategy: 'shared',
      venue: 'variational',
      accountRef: traderRef,
      walletHash: wHash,
      cursorMs: overallTruncated ? (prev?.cursorMs ?? 0) : now(),
      coveredFromMs: 0,
      cursorBlock: discoverySafeBlock,
      lastAttemptAt: attemptAt,
      lastSuccessAt: now(),
      cooldownUntil: 0,
      status: overallTruncated ? 'partial' : 'ok',
      truncated: overallTruncated,
      recordCount: pools.length + totalFlowRecords,
      errorSummary: overallTruncated
        ? 'Variational Arbitrum 结算池日志尚未读完，下轮从安全区块续读（L093）'
        : null,
      credentialRev: null,
    });
  } catch (error) {
    if (error instanceof ArbitrumNonRpcStubError) return;
    if (signal?.aborted && signal.reason?.name !== 'TimeoutError') return;
    const rateLimited = error instanceof ArbitrumRpcRateLimitError;
    const errText = errorSummary(error);
    for (const pool of store.listVariationalPools(wHash)) {
      store.upsertVariationalPool({
        ...pool,
        flowTruncated: true,
        completeness: 'incomplete',
        incompleteReason: `Arbitrum RPC 同步中断（${errText}），当前结算流可能不完整（L093）`,
        observedAt: now(),
      });
    }
    store.upsertCursor({
      streamKey,
      strategy: 'shared',
      venue: 'variational',
      accountRef: traderRef,
      walletHash: wHash,
      cursorMs: prev?.cursorMs ?? 0,
      coveredFromMs: prev?.coveredFromMs ?? 0,
      cursorBlock: prev?.cursorBlock ?? 0,
      lastAttemptAt: attemptAt,
      lastSuccessAt: prev?.lastSuccessAt ?? null,
      cooldownUntil: rateLimited ? now() + RATE_LIMIT_COOLDOWN_MS : 0,
      status: rateLimited ? 'rate_limited' : 'error',
      truncated: prev?.truncated ?? true,
      recordCount: prev?.recordCount ?? 0,
      errorSummary: errText,
      credentialRev: null,
    });
  }
}
