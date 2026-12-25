// 零外部依赖的只读 EVM JSON-RPC 与 Multicall3 编解码辅助（供 HyperEVM HyperLend 与 Ethereum/Arbitrum Aave v3 共用）。
// - 遵循 L208：全部 uint256 先在 BigInt 域按小数位缩放，再转有限 number，杜绝 18 位精度丢失与 uint256.max 溢出；
// - 遵循 L218 / D4：仅在后端执行只读 eth_call，任何自定义节点 URL（可能含私有路径/API Key）绝不进入报错文案、日志或响应；
// - 遵循 L219 / L220 / L228：同批原子读取 Multicall3 区块号与区块时间戳，严格校验新鲜度，区分「断源/过期」与「零持仓」。
import { anySignal } from '../../any-signal.mjs';
import { ExchangeResponseError, readJsonResponse } from '../../vendor/response.mjs';

export type Fetcher = typeof fetch;

export const MULTICALL3_ADDRESS = '0xca11bde05977b3631167028862be2a173976ca11' as const;

export const EVM_SELECTORS = {
  aggregate3: '0x82ad56cb',
  getBlockNumber: '0x42cbb15c',
  getCurrentBlockTimestamp: '0x0f28c97d',
  getEthBalance: '0x4d2301cc',
  balanceOf: '0x70a08231',
  convertToAssets: '0x07a2d13a',
  getUserAccountData: '0xbf92857c',
  getUserEMode: '0xeddf1b79',
  getUserReserveData: '0x28dd2d01',
} as const;

export const MAX_EVM_RPC_BYTES = 2 * 1024 * 1024;
export const DEFAULT_EVM_ENDPOINT_TIMEOUT_MS = 8_000;
export const DEFAULT_EVM_ROUND_BUDGET_MS = 15_000;
export const DEFAULT_MAX_EVM_BLOCK_AGE_MS = 180_000;
export const DEFAULT_MAX_EVM_FUTURE_SKEW_MS = 60_000;
const MASK_256 = (1n << 256n) - 1n;
/** Aave v3 无负债时 healthFactor 返回 type(uint256).max；任何 > 1e24 WAD (即 HF > 1,000,000) 均视为无限健康度。 */
const INFINITE_HF_RAW_THRESHOLD = 10n ** 24n;

export interface EvmMulticallCall {
  readonly target: string;
  readonly allowFailure: boolean;
  readonly callData: string;
}

export interface EvmMulticallResult {
  readonly success: boolean;
  readonly returnData: string;
}

export type EvmRpcFailureCode =
  | 'invalid_address'
  | 'rpc_timeout'
  | 'rpc_rate_limited'
  | 'rpc_error'
  | 'stale_block'
  | 'future_block'
  | 'invalid_response'
  | 'incomplete_reserves';

export type EvmMulticallBatchOutcome =
  | {
      readonly ok: true;
      readonly blockNumber: number;
      readonly blockTimestampSec: number;
      readonly blockTimestampMs: number;
      readonly observedAt: number;
      readonly results: readonly EvmMulticallResult[];
    }
  | {
      readonly ok: false;
      readonly status: 'stale' | 'unavailable';
      readonly errorCode: EvmRpcFailureCode;
      readonly message: string;
      readonly observedAt: number;
      readonly blockTimestampMs: number | null;
    };

export interface EvmRpcReadOptions {
  readonly rpcUrls?: readonly string[];
  readonly fetcher?: Fetcher;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly endpointTimeoutMs?: number;
  readonly roundBudgetMs?: number;
  readonly maxBlockAgeMs?: number;
  readonly maxFutureSkewMs?: number;
}

export function normalizeEvmAddress(address: unknown): string | null {
  if (typeof address !== 'string') return null;
  const trimmed = address.trim();
  return /^0x[0-9a-fA-F]{40}$/.test(trimmed) ? trimmed.toLowerCase() : null;
}

function strip0x(hex: string): string {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('INVALID_HEX');
  }
  return hex.slice(2);
}

export function encodeUint256Word(value: bigint | number): string {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n || n > MASK_256) throw new RangeError('UINT256_RANGE');
  return n.toString(16).padStart(64, '0');
}

export function encodeAddressWord(address: string): string {
  const norm = normalizeEvmAddress(address);
  if (!norm) throw new Error('INVALID_ADDRESS');
  return norm.slice(2).padStart(64, '0');
}

export function encodeSelectorCall(selector: string, words: readonly string[] = []): string {
  const head = strip0x(selector).toLowerCase();
  if (head.length !== 8) throw new Error('INVALID_SELECTOR');
  return `0x${head}${words.join('')}`;
}

export function encodeMulticallAggregate3(calls: readonly EvmMulticallCall[]): string {
  const count = calls.length;
  const tuples: string[] = [];
  for (const call of calls) {
    const dataHex = strip0x(call.callData).toLowerCase();
    if (dataHex.length % 2 !== 0) throw new Error('INVALID_CALLDATA');
    const byteLen = dataHex.length / 2;
    const padChars = (64 - (dataHex.length % 64)) % 64;
    tuples.push(
      encodeAddressWord(call.target)
        + encodeUint256Word(call.allowFailure ? 1n : 0n)
        + encodeUint256Word(96n)
        + encodeUint256Word(BigInt(byteLen))
        + dataHex
        + '0'.repeat(padChars),
    );
  }
  let offsetBytes = count * 32;
  const offsets: string[] = [];
  for (const tuple of tuples) {
    offsets.push(encodeUint256Word(BigInt(offsetBytes)));
    offsetBytes += tuple.length / 2;
  }
  return encodeSelectorCall(EVM_SELECTORS.aggregate3, [
    encodeUint256Word(32n),
    encodeUint256Word(BigInt(count)),
    ...offsets,
    ...tuples,
  ]);
}

function readWord(body: string, byteOffset: number): bigint {
  const start = byteOffset * 2;
  if (byteOffset < 0 || start + 64 > body.length) throw new Error('ABI_SHORT');
  return BigInt(`0x${body.slice(start, start + 64)}`);
}

function toSafeOffset(word: bigint, bodyByteLen: number): number {
  if (word < 0n || word > BigInt(bodyByteLen)) throw new Error('ABI_OFFSET');
  return Number(word);
}

export function decodeMulticallAggregate3(hex: string, expectedCount?: number): EvmMulticallResult[] {
  const body = strip0x(hex);
  if (body.length < 128 || body.length % 2 !== 0) throw new Error('ABI_SHORT');
  const bodyByteLen = body.length / 2;
  const arrayOffset = toSafeOffset(readWord(body, 0), bodyByteLen);
  const countBig = readWord(body, arrayOffset);
  if (countBig > 4096n) throw new Error('ABI_COUNT_LIMIT');
  const count = Number(countBig);
  if (expectedCount !== undefined && count !== expectedCount) throw new Error('ABI_COUNT_MISMATCH');
  const tupleTableBase = arrayOffset + 32;
  const out: EvmMulticallResult[] = [];
  for (let i = 0; i < count; i++) {
    const rel = toSafeOffset(readWord(body, tupleTableBase + i * 32), bodyByteLen);
    const elemOffset = tupleTableBase + rel;
    const success = readWord(body, elemOffset) !== 0n;
    const bytesRel = toSafeOffset(readWord(body, elemOffset + 32), bodyByteLen);
    const bytesOffset = elemOffset + bytesRel;
    const byteLen = toSafeOffset(readWord(body, bytesOffset), bodyByteLen);
    const dataStart = (bytesOffset + 32) * 2;
    const dataEnd = dataStart + byteLen * 2;
    if (dataEnd > body.length) throw new Error('ABI_DATA_OOB');
    out.push({
      success,
      returnData: `0x${body.slice(dataStart, dataEnd).toLowerCase()}`,
    });
  }
  return out;
}

export function decodeUint256At(hex: string, wordIndex = 0): bigint {
  const body = strip0x(hex);
  return readWord(body, wordIndex * 32);
}

/**
 * L208 安全大整数缩放：先在 BigInt 内做半入（half-up）整除到指定小数位，再转有限 JS number。
 */
export function scaleUint256(raw: bigint, tokenDecimals: number, precisionDigits = 6): number {
  if (raw <= 0n) return 0;
  const safeDecimals = Math.max(0, Math.min(36, Math.trunc(tokenDecimals)));
  const safePrecision = Math.max(0, Math.min(12, Math.trunc(precisionDigits)));
  const scaleFactor = 10n ** BigInt(safePrecision);
  const divisor = 10n ** BigInt(safeDecimals);
  const scaled = (raw * scaleFactor + divisor / 2n) / divisor;
  const result = Number(scaled) / Number(scaleFactor);
  if (!Number.isFinite(result)) throw new Error('NUMERIC_OVERFLOW');
  return result;
}

export interface DecodedAaveAccountData {
  readonly totalCollateralUsd: number;
  readonly totalDebtUsd: number;
  readonly availableBorrowsUsd: number;
  readonly currentLiquidationThresholdPct: number;
  readonly ltvPct: number;
  /** 无债务时为 null（区别于 0 或断源），有债务时为精确到 4 位小数的有限健康因子。 */
  readonly healthFactor: number | null;
  readonly hasCollateral: boolean;
  readonly hasDebt: boolean;
  readonly hasPosition: boolean;
}

/**
 * 解码 Aave v3 / HyperLend `Pool.getUserAccountData(address)` 6 个 uint256 返回字：
 * [0] totalCollateralBase (1e8 USD), [1] totalDebtBase (1e8 USD), [2] availableBorrowsBase (1e8 USD),
 * [3] currentLiquidationThreshold (bps), [4] ltv (bps), [5] healthFactor (1e18 WAD)。
 */
export function decodeAaveUserAccountData(returnData: string): DecodedAaveAccountData | null {
  let body: string;
  try {
    body = strip0x(returnData);
  } catch {
    return null;
  }
  if (body.length < 64 * 6) return null;
  try {
    const collRaw = readWord(body, 0);
    const debtRaw = readWord(body, 32);
    const availRaw = readWord(body, 64);
    const liqThrBps = readWord(body, 96);
    const ltvBps = readWord(body, 128);
    const hfRaw = readWord(body, 160);

    if (liqThrBps > 10_000n || ltvBps > 10_000n) return null;

    const totalCollateralUsd = scaleUint256(collRaw, 8, 2);
    const totalDebtUsd = scaleUint256(debtRaw, 8, 2);
    const availableBorrowsUsd = scaleUint256(availRaw, 8, 2);
    const currentLiquidationThresholdPct = scaleUint256(liqThrBps, 2, 2);
    const ltvPct = scaleUint256(ltvBps, 2, 2);

    const hasDebt = debtRaw > 0n && totalDebtUsd > 0;
    const hasCollateral = collRaw > 0n && totalCollateralUsd > 0;
    let healthFactor: number | null = null;
    if (hasDebt) {
      healthFactor = hfRaw >= INFINITE_HF_RAW_THRESHOLD ? 999 : scaleUint256(hfRaw, 18, 4);
    }

    return {
      totalCollateralUsd,
      totalDebtUsd,
      availableBorrowsUsd,
      currentLiquidationThresholdPct,
      ltvPct,
      healthFactor,
      hasCollateral,
      hasDebt,
      hasPosition: hasCollateral || hasDebt,
    };
  } catch {
    return null;
  }
}

type SingleNodeFailure = {
  readonly kind: 'timeout' | 'rate_limited' | 'stale_block' | 'future_block' | 'invalid_response' | 'rpc_error';
  readonly blockTimestampMs?: number | null;
};

function validRpcUrls(urls: readonly string[] | undefined, defaults: readonly string[]): string[] {
  const source = urls && urls.length > 0 ? urls : defaults;
  const cleaned: string[] = [];
  for (const raw of source) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        cleaned.push(trimmed);
      }
    } catch {
      // 忽略格式非法的自定义 URL，绝不回显原串
    }
  }
  return cleaned;
}

function safeFailureMessage(chainLabel: string, code: EvmRpcFailureCode): string {
  switch (code) {
    case 'invalid_address':
      return `${chainLabel} 地址格式无效`;
    case 'rpc_timeout':
      return `${chainLabel} 只读 RPC 请求超时，数据源暂不可用`;
    case 'rpc_rate_limited':
      return `${chainLabel} 只读 RPC 触发限流（HTTP 429），数据源暂不可用`;
    case 'stale_block':
      return `${chainLabel} 节点区块时间已陈旧，拒绝以过期快照判定健康度`;
    case 'future_block':
      return `${chainLabel} 节点区块时间异常超前，已拒绝采用`;
    case 'incomplete_reserves':
      return `${chainLabel} 借贷明细子调用不完整，拒绝按零持仓放行`;
    case 'invalid_response':
      return `${chainLabel} 只读 RPC 返回数据格式不符`;
    default:
      return `${chainLabel} 只读 RPC 节点暂不可用`;
  }
}

/**
 * 在指定链上执行带区块头新鲜度校验与多节点故障转移的原子 Multicall3 `eth_call`。
 * 自动在调用列表最前方注入 `getBlockNumber` 与 `getCurrentBlockTimestamp`（同一区块原子执行），
 * 仅返回用户传入 `calls` 对应的 `results` 切片。
 */
export async function executeFreshMulticall3(
  chainLabel: string,
  defaultRpcUrls: readonly string[],
  calls: readonly EvmMulticallCall[],
  options: EvmRpcReadOptions = {},
): Promise<EvmMulticallBatchOutcome> {
  const now = options.now ?? Date.now;
  const fetcher: Fetcher = options.fetcher ?? fetch;
  const endpointTimeoutMs = Math.max(500, options.endpointTimeoutMs ?? DEFAULT_EVM_ENDPOINT_TIMEOUT_MS);
  const roundBudgetMs = Math.max(endpointTimeoutMs, options.roundBudgetMs ?? DEFAULT_EVM_ROUND_BUDGET_MS);
  const maxBlockAgeMs = Math.max(5_000, options.maxBlockAgeMs ?? DEFAULT_MAX_EVM_BLOCK_AGE_MS);
  const maxFutureSkewMs = Math.max(5_000, options.maxFutureSkewMs ?? DEFAULT_MAX_EVM_FUTURE_SKEW_MS);

  const startedAt = now();
  const urls = validRpcUrls(options.rpcUrls, defaultRpcUrls);
  if (urls.length === 0) {
    return {
      ok: false,
      status: 'unavailable',
      errorCode: 'rpc_error',
      message: safeFailureMessage(chainLabel, 'rpc_error'),
      observedAt: startedAt,
      blockTimestampMs: null,
    };
  }

  const fullCalls: EvmMulticallCall[] = [
    { target: MULTICALL3_ADDRESS, allowFailure: false, callData: EVM_SELECTORS.getBlockNumber },
    { target: MULTICALL3_ADDRESS, allowFailure: false, callData: EVM_SELECTORS.getCurrentBlockTimestamp },
    ...calls,
  ];
  const callData = encodeMulticallAggregate3(fullCalls);
  const payload = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'eth_call',
    params: [{ to: MULTICALL3_ADDRESS, data: callData }, 'latest'],
  });

  const roundController = new AbortController();
  const roundSignal = options.signal
    ? anySignal([options.signal, roundController.signal], roundBudgetMs)
    : anySignal([roundController.signal], roundBudgetMs);

  const failures: SingleNodeFailure[] = [];

  try {
    for (const url of urls) {
      const elapsed = now() - startedAt;
      if (roundSignal.aborted || elapsed >= roundBudgetMs) {
        failures.push({ kind: 'timeout' });
        break;
      }
      const remainingMs = Math.max(250, roundBudgetMs - elapsed);
      const reqSignal = anySignal([roundSignal], Math.min(endpointTimeoutMs, remainingMs));
      try {
        const response = await fetcher(url, {
          method: 'POST',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: payload,
          redirect: 'manual',
          cache: 'no-store',
          signal: reqSignal,
        });
        if (!response.ok || response.redirected) {
          void response.body?.cancel?.().catch(() => {});
          failures.push({ kind: response.status === 429 ? 'rate_limited' : 'rpc_error' });
          continue;
        }
        const parsed = await readJsonResponse(response, { maxBytes: MAX_EVM_RPC_BYTES }) as Record<string, unknown> | null;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          failures.push({ kind: 'invalid_response' });
          continue;
        }
        if (parsed.error !== undefined && parsed.error !== null) {
          failures.push({ kind: 'rpc_error' });
          continue;
        }
        if (typeof parsed.result !== 'string' || !parsed.result.startsWith('0x') || parsed.result.length < 130) {
          failures.push({ kind: 'invalid_response' });
          continue;
        }
        const decoded = decodeMulticallAggregate3(parsed.result, fullCalls.length);
        const blockNumCell = decoded[0];
        const blockTsCell = decoded[1];
        if (!blockNumCell?.success || !blockTsCell?.success || blockNumCell.returnData.length < 66 || blockTsCell.returnData.length < 66) {
          failures.push({ kind: 'invalid_response' });
          continue;
        }
        const blockNumBig = decodeUint256At(blockNumCell.returnData, 0);
        const blockTsBig = decodeUint256At(blockTsCell.returnData, 0);
        if (blockNumBig <= 0n || blockNumBig > BigInt(Number.MAX_SAFE_INTEGER) || blockTsBig <= 0n || blockTsBig > 10_000_000_000n) {
          failures.push({ kind: 'invalid_response' });
          continue;
        }
        const blockNumber = Number(blockNumBig);
        const blockTimestampSec = Number(blockTsBig);
        const blockTimestampMs = blockTimestampSec * 1000;
        // L049：以请求发起或核验当前时钟校准区块年龄，拒绝陈旧滞后节点与超前异常节点
        const checkedNow = now();
        const ageMs = checkedNow - blockTimestampMs;
        if (ageMs > maxBlockAgeMs) {
          failures.push({ kind: 'stale_block', blockTimestampMs });
          continue;
        }
        if (-ageMs > maxFutureSkewMs) {
          failures.push({ kind: 'future_block', blockTimestampMs });
          continue;
        }
        return {
          ok: true,
          blockNumber,
          blockTimestampSec,
          blockTimestampMs,
          observedAt: startedAt,
          results: decoded.slice(2),
        };
      } catch (error) {
        if (error instanceof ExchangeResponseError) {
          failures.push({ kind: error.code === 'aborted' ? 'timeout' : 'invalid_response' });
          continue;
        }
        const isAbort = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError' || reqSignal.aborted);
        failures.push({ kind: isAbort ? 'timeout' : 'rpc_error' });
      }
    }
  } finally {
    roundController.abort();
  }

  const staleHit = failures.find(f => f.kind === 'stale_block');
  if (staleHit) {
    return {
      ok: false,
      status: 'stale',
      errorCode: 'stale_block',
      message: safeFailureMessage(chainLabel, 'stale_block'),
      observedAt: startedAt,
      blockTimestampMs: staleHit.blockTimestampMs ?? null,
    };
  }
  const futureHit = failures.find(f => f.kind === 'future_block');
  if (futureHit) {
    return {
      ok: false,
      status: 'stale',
      errorCode: 'future_block',
      message: safeFailureMessage(chainLabel, 'future_block'),
      observedAt: startedAt,
      blockTimestampMs: futureHit.blockTimestampMs ?? null,
    };
  }
  const errorCode: EvmRpcFailureCode = failures.some(f => f.kind === 'timeout')
    ? 'rpc_timeout'
    : failures.some(f => f.kind === 'rate_limited')
      ? 'rpc_rate_limited'
      : failures.some(f => f.kind === 'invalid_response')
        ? 'invalid_response'
        : 'rpc_error';

  return {
    ok: false,
    status: 'unavailable',
    errorCode,
    message: safeFailureMessage(chainLabel, errorCode),
    observedAt: startedAt,
    blockTimestampMs: null,
  };
}
