// 零外部依赖的最小 EVM ABI 编解码与 Multicall3 封装（docs/apyx.md）。
// 遵循 L208：全部大整数先在 BigInt 下缩放再转有限精度浮点数，避免 18 位小数直接 Number() 丢失精度。
export { CURVE_TOKEN_EXCHANGE_TOPIC } from './contracts.ts';

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as const;
export const SECONDS_PER_YEAR = 31_536_000;

export const ABI_SELECTORS = {
  totalSupply: '0x18160ddd',
  totalAssets: '0x01e1d114',
  balanceOf: '0x70a08231',
  allowance: '0xdd62ed3e',
  approve: '0x095ea7b3',
  transfer: '0xa9059cbb',
  convertToAssets: '0x07a2d13a',
  latestRoundData: '0xfeaf968c',
  getRoundData: '0x9a6fc8f5',
  coins: '0xc6610657',
  balances: '0x4903b0d1',
  getDyInt128: '0x5e0d443f',
  curveA: '0xf446c1d0',
  curveFee: '0xddca3f43',
  curveOffpegFeeMultiplier: '0x8edfdd5f',
  curveRouterExchange: '0xc872a3c5',
  curveRouterGetDy: '0x637653cb',
  morphoMarket: '0x5c60e39a',
  morphoIdToMarketParams: '0x2c3c9157',
  morphoOraclePrice: '0xa035b1fe',
  irmBorrowRateView: '0x8c00bf6b',
  irmRateAtTarget: '0x01977b57',
  aggregate3: '0x82ad56cb',
  getBlockNumber: '0x42cbb15c',
  getCurrentBlockTimestamp: '0x0f28c97d',
  getEthBalance: '0x4d2301cc',
} as const;

const MASK_256 = (1n << 256n) - 1n;
const SIGN_256 = 1n << 255n;
const MASK_128 = (1n << 128n) - 1n;

export interface Multicall3Call {
  target: string;
  allowFailure: boolean;
  callData: string;
}

export interface Multicall3Result {
  success: boolean;
  returnData: string;
}

export interface ChainlinkRoundData {
  roundId: bigint;
  answer: bigint;
  startedAt: bigint;
  updatedAt: bigint;
  answeredInRound: bigint;
}

export interface MorphoMarketParamsAbi {
  loanToken: string;
  collateralToken: string;
  oracle: string;
  irm: string;
  lltv: bigint;
}

export interface MorphoOnchainMarket {
  totalSupplyAssets: bigint;
  totalSupplyShares: bigint;
  totalBorrowAssets: bigint;
  totalBorrowShares: bigint;
  lastUpdate: bigint;
  fee: bigint;
}

export interface DecodedCurveTokenExchange {
  buyer: string;
  soldId: number;
  tokensSoldRaw: bigint;
  boughtId: number;
  tokensBoughtRaw: bigint;
}

/** Curve Router NG 每跳参数：[i, j, swap_type, pool_type, n_coins]。 */
export type CurveRouterSwapStepParams = readonly [
  bigint | number,
  bigint | number,
  bigint | number,
  bigint | number,
  bigint | number,
];

export interface CurveRouterExchangeParams {
  /** 路径数组（3–11 个地址：[token0, pool0, token1, ...]，不足 11 位自动补零地址）。 */
  route: readonly string[];
  /** 每跳参数（1–5 组，每组 5 个非负整数，不足 5 组自动补全零组）。 */
  swapParams: readonly CurveRouterSwapStepParams[];
  amount: bigint;
  minDy: bigint;
  /** 可选底层池地址数组（最多 5 个，不足补零地址）。 */
  pools?: readonly string[];
  receiver: string;
}

export interface DecodedCurveRouterExchange {
  route: string[];
  swapParams: [bigint, bigint, bigint, bigint, bigint][];
  amount: bigint;
  minDy: bigint;
  pools: string[];
  receiver: string;
}

function strip0x(hex: string): string {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('无效的十六进制数据');
  }
  return hex.slice(2);
}

export function encodeUint256(value: bigint | number): string {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n || n > MASK_256) throw new RangeError('uint256 超出范围');
  return n.toString(16).padStart(64, '0');
}

export function encodeInt128(value: bigint | number): string {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  const min = -(1n << 127n);
  const max = (1n << 127n) - 1n;
  if (n < min || n > max) throw new RangeError('int128 超出范围');
  const twos = n < 0n ? (1n << 256n) + n : n;
  return twos.toString(16).padStart(64, '0');
}

export function encodeAddress(address: string): string {
  const raw = strip0x(address);
  if (raw.length !== 40) throw new Error('无效的以太坊地址');
  return raw.toLowerCase().padStart(64, '0');
}

export function encodeBytes32(hex: string): string {
  const raw = strip0x(hex);
  if (raw.length !== 64) throw new Error('无效的 bytes32');
  return raw.toLowerCase();
}

export function encodeCall(selector: string, encodedWords: readonly string[] = []): string {
  const head = strip0x(selector);
  if (head.length !== 8) throw new Error('无效的函数选择器');
  return `0x${head.toLowerCase()}${encodedWords.join('')}`;
}

export function encodeAggregate3(calls: readonly Multicall3Call[]): string {
  // aggregate3((address target, bool allowFailure, bytes callData)[])
  const count = calls.length;
  const encodedTuples: string[] = [];
  for (const call of calls) {
    const dataHex = strip0x(call.callData).toLowerCase();
    if (dataHex.length % 2 !== 0) throw new Error('callData 十六进制长度须为偶数');
    const byteLen = dataHex.length / 2;
    const padChars = (64 - (dataHex.length % 64)) % 64;
    const tuple =
      encodeAddress(call.target) +
      encodeUint256(call.allowFailure ? 1n : 0n) +
      encodeUint256(96n) +
      encodeUint256(BigInt(byteLen)) +
      dataHex +
      '0'.repeat(padChars);
    encodedTuples.push(tuple);
  }
  // Outer tuple array: offset(32) + length + offsets[count] + tuples...
  let offsetBytes = count * 32;
  const offsets: string[] = [];
  for (const tuple of encodedTuples) {
    offsets.push(encodeUint256(BigInt(offsetBytes)));
    offsetBytes += tuple.length / 2;
  }
  return encodeCall(ABI_SELECTORS.aggregate3, [
    encodeUint256(32n),
    encodeUint256(BigInt(count)),
    ...offsets,
    ...encodedTuples,
  ]);
}

function readWordHex(body: string, byteOffset: number): string {
  const start = byteOffset * 2;
  if (byteOffset < 0 || start + 64 > body.length) throw new Error('ABI 响应长度不足');
  return body.slice(start, start + 64);
}

export function decodeUint256(hex: string, wordIndex = 0): bigint {
  const body = strip0x(hex);
  return BigInt(`0x${readWordHex(body, wordIndex * 32)}`);
}

export function decodeInt256(hex: string, wordIndex = 0): bigint {
  const unsigned = decodeUint256(hex, wordIndex);
  return (unsigned & SIGN_256) !== 0n ? unsigned - (1n << 256n) : unsigned;
}

export function decodeAddress(hex: string, wordIndex = 0): string {
  const body = strip0x(hex);
  const word = readWordHex(body, wordIndex * 32);
  return `0x${word.slice(24).toLowerCase()}`;
}

export function decodeRoundData(hex: string): ChainlinkRoundData {
  const body = strip0x(hex);
  if (body.length < 320) throw new Error('Chainlink RoundData 长度不足');
  return {
    roundId: BigInt(`0x${readWordHex(body, 0)}`),
    answer: decodeInt256(hex, 1),
    startedAt: BigInt(`0x${readWordHex(body, 64)}`),
    updatedAt: BigInt(`0x${readWordHex(body, 96)}`),
    answeredInRound: BigInt(`0x${readWordHex(body, 128)}`),
  };
}

export function decodeMorphoMarket(hex: string): MorphoOnchainMarket {
  const body = strip0x(hex);
  if (body.length < 384) throw new Error('Morpho market 返回长度不足');
  return {
    totalSupplyAssets: BigInt(`0x${readWordHex(body, 0)}`) & MASK_128,
    totalSupplyShares: BigInt(`0x${readWordHex(body, 32)}`) & MASK_128,
    totalBorrowAssets: BigInt(`0x${readWordHex(body, 64)}`) & MASK_128,
    totalBorrowShares: BigInt(`0x${readWordHex(body, 96)}`) & MASK_128,
    lastUpdate: BigInt(`0x${readWordHex(body, 128)}`) & MASK_128,
    fee: BigInt(`0x${readWordHex(body, 160)}`) & MASK_128,
  };
}

export function decodeAggregate3(hex: string, expectedCount?: number): Multicall3Result[] {
  const body = strip0x(hex);
  if (body.length < 128 || body.length % 2 !== 0) throw new Error('aggregate3 返回为空或截断');
  const bodyBytes = body.length / 2;
  const arrayOffset = Number(BigInt(`0x${readWordHex(body, 0)}`));
  if (!Number.isSafeInteger(arrayOffset) || arrayOffset < 0 || arrayOffset + 32 > bodyBytes) {
    throw new Error('aggregate3 偏移越界');
  }
  const count = Number(BigInt(`0x${readWordHex(body, arrayOffset)}`));
  if (!Number.isSafeInteger(count) || count < 0 || count > 2_000) {
    throw new Error('aggregate3 返回条数异常');
  }
  if (expectedCount !== undefined && count !== expectedCount) {
    throw new Error(`aggregate3 返回条数不匹配（期望 ${expectedCount}，实际 ${count}）`);
  }
  const elementsStart = arrayOffset + 32;
  const results: Multicall3Result[] = [];
  let totalReturnBytes = 0;
  for (let i = 0; i < count; i++) {
    const relOffset = Number(BigInt(`0x${readWordHex(body, elementsStart + i * 32)}`));
    if (!Number.isSafeInteger(relOffset) || relOffset < 0) throw new Error('aggregate3 元组偏移无效');
    const tupleStart = elementsStart + relOffset;
    const success = BigInt(`0x${readWordHex(body, tupleStart)}`) !== 0n;
    const bytesRelOffset = Number(BigInt(`0x${readWordHex(body, tupleStart + 32)}`));
    if (!Number.isSafeInteger(bytesRelOffset) || bytesRelOffset < 0) throw new Error('aggregate3 字节偏移无效');
    const bytesStart = tupleStart + bytesRelOffset;
    const byteLen = Number(BigInt(`0x${readWordHex(body, bytesStart)}`));
    if (!Number.isSafeInteger(byteLen) || byteLen < 0) throw new Error('aggregate3 项字节长度无效');
    totalReturnBytes += byteLen;
    if (totalReturnBytes > bodyBytes) {
      throw new Error('aggregate3 项累计字节长度超出载荷上限');
    }
    const dataHexStart = (bytesStart + 32) * 2;
    const dataHexEnd = dataHexStart + byteLen * 2;
    if (dataHexEnd > body.length) throw new Error('aggregate3 项数据截断');
    results.push({ success, returnData: `0x${body.slice(dataHexStart, dataHexEnd).toLowerCase()}` });
  }
  return results;
}

/**
 * 将整数 BigInt 按小数位数安全折算为展示数值，避免直接 Number(uint256) 在 >2^53 时失真。
 */
export function scaleBigInt(raw: bigint, decimals: number, fracDigits = 8): number {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 48) {
    throw new RangeError(`无效的小数位数：${decimals}`);
  }
  if (decimals === 0) return Number(raw);
  const sign = raw < 0n ? -1 : 1;
  const abs = raw < 0n ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = abs / base;
  const rem = abs % base;
  const keep = Math.min(decimals, Math.max(0, fracDigits));
  const scaledFrac = keep === 0 ? 0n : rem / (10n ** BigInt(decimals - keep));
  const num = Number(whole) + Number(scaledFrac) / (10 ** keep);
  return sign * num;
}

/** 从 JSON 数值或整数字符串安全解析 BigInt（兼容 Morpho API / 链上 6 位数值与 18 位字符串）。 */
export function parseRawBigInt(value: unknown): bigint | null {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || !Number.isInteger(value) || !Number.isSafeInteger(value)) return null;
    return BigInt(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

/** 将十进制人类数量转成指定小数位的整数最小单位（用于构造 Curve get_dy 入参）。 */
export function toTokenUnits(wholeAmount: number, decimals: number): bigint {
  if (!Number.isInteger(wholeAmount) || wholeAmount < 0) throw new RangeError('数量须为非负整数');
  return BigInt(wholeAmount) * (10n ** BigInt(decimals));
}

/**
 * 解码 Curve StableSwap-NG TokenExchange(address indexed buyer, int128 sold_id, uint256 tokens_sold, int128 bought_id, uint256 tokens_bought)。
 * 仅接受合法的 2+ topic 与 4×32B data；畸形日志返回 null（不抛异常阻断整批解析）。
 */
export function decodeCurveTokenExchangeLog(
  topics: readonly string[],
  data: string,
  expectedTopic0?: string,
): DecodedCurveTokenExchange | null {
  if (!Array.isArray(topics) || topics.length < 2) return null;
  const t0 = topics[0];
  const t1 = topics[1];
  if (typeof t0 !== 'string' || typeof t1 !== 'string') return null;
  if (expectedTopic0 && t0.toLowerCase() !== expectedTopic0.toLowerCase()) return null;
  if (!/^0x[0-9a-fA-F]{64}$/.test(t1)) return null;
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]{256,}$/.test(data)) return null;
  try {
    const buyer = decodeAddress(t1, 0);
    const soldIdBig = decodeInt256(data, 0);
    const tokensSoldRaw = decodeUint256(data, 1);
    const boughtIdBig = decodeInt256(data, 2);
    const tokensBoughtRaw = decodeUint256(data, 3);
    if (soldIdBig < 0n || soldIdBig > 15n || boughtIdBig < 0n || boughtIdBig > 15n) return null;
    if (tokensSoldRaw <= 0n || tokensBoughtRaw <= 0n) return null;
    return {
      buyer,
      soldId: Number(soldIdBig),
      tokensSoldRaw,
      boughtId: Number(boughtIdBig),
      tokensBoughtRaw,
    };
  } catch {
    return null;
  }
}

function encodeUint128(value: bigint): string {
  if (value < 0n || value > MASK_128) throw new RangeError('uint128 超出范围');
  return encodeUint256(value);
}

/** 编码 Morpho MarketParams 固定 5 字元组：(loanToken, collateralToken, oracle, irm, lltv)。 */
export function encodeMorphoMarketParamsWords(mp: MorphoMarketParamsAbi): string[] {
  return [
    encodeAddress(mp.loanToken),
    encodeAddress(mp.collateralToken),
    encodeAddress(mp.oracle),
    encodeAddress(mp.irm),
    encodeUint256(mp.lltv),
  ];
}

/** 编码 Morpho Market 固定 6 字元组：(totalSupplyAssets, totalSupplyShares, totalBorrowAssets, totalBorrowShares, lastUpdate, fee)。 */
export function encodeMorphoMarketWords(m: MorphoOnchainMarket): string[] {
  return [
    encodeUint128(m.totalSupplyAssets),
    encodeUint128(m.totalSupplyShares),
    encodeUint128(m.totalBorrowAssets),
    encodeUint128(m.totalBorrowShares),
    encodeUint128(m.lastUpdate),
    encodeUint128(m.fee),
  ];
}

/**
 * 编码 AdaptiveCurveIrm.borrowRateView(MarketParams, Market) 调用数据（静态 11 字共 356 字节）。
 */
export function encodeAdaptiveCurveBorrowRateView(
  marketParams: MorphoMarketParamsAbi,
  market: MorphoOnchainMarket,
): string {
  return encodeCall(ABI_SELECTORS.irmBorrowRateView, [
    ...encodeMorphoMarketParamsWords(marketParams),
    ...encodeMorphoMarketWords(market),
  ]);
}

/** 解码 AdaptiveCurveIrm.borrowRateView 返回的每秒借款利率（1e18 WAD 标度）。 */
export function decodeAdaptiveCurveBorrowRateView(hex: string): bigint {
  return decodeUint256(hex, 0);
}

/** 编码 AdaptiveCurveIrm.rateAtTarget(bytes32 marketId)。 */
export function encodeAdaptiveCurveRateAtTarget(marketId: string): string {
  return encodeCall(ABI_SELECTORS.irmRateAtTarget, [encodeBytes32(marketId)]);
}

/** 解码 AdaptiveCurveIrm.rateAtTarget(bytes32) 返回的 int256 目标利率（1e18 WAD / 秒）。 */
export function decodeAdaptiveCurveRateAtTarget(hex: string): bigint {
  return decodeInt256(hex, 0);
}

/**
 * 离线复算 Morpho AdaptiveCurveIrm.borrowRateView 的每秒借款利率（1e18 WAD）。
 * 用于单批 Multicall3 已同步读得 (Market, rateAtTarget, blockTimestamp) 时的零额外 RTT 计算或 borrowRateView 调用降级兜底。
 */
export function computeAdaptiveCurveBorrowRatePerSecond(
  market: MorphoOnchainMarket,
  rateAtTargetRaw: bigint,
  blockTimestampSec: bigint,
): bigint | null {
  if (rateAtTargetRaw < 0n || blockTimestampSec < 0n) return null;
  const WAD = 1e18;
  const TARGET_UTILIZATION = 0.9;
  const CURVE_STEEPNESS = 4;
  const ADJUSTMENT_SPEED = 50 / SECONDS_PER_YEAR;
  const INITIAL_RATE_AT_TARGET = 0.04 / SECONDS_PER_YEAR;
  const MIN_RATE_AT_TARGET = 0.001 / SECONDS_PER_YEAR;
  const MAX_RATE_AT_TARGET = 2.0 / SECONDS_PER_YEAR;

  let utilization = 0;
  if (market.totalSupplyAssets > 0n) {
    // L208：先在 BigInt 下缩放至 1e12 精度，避免 18 位小数直接转 Number 失真
    const scaled = (market.totalBorrowAssets * 1_000_000_000_000n) / market.totalSupplyAssets;
    utilization = Number(scaled) / 1e12;
  }
  if (!Number.isFinite(utilization) || utilization < 0) return null;

  const errNormFactor = utilization > TARGET_UTILIZATION ? (1 - TARGET_UTILIZATION) : TARGET_UTILIZATION;
  const err = (utilization - TARGET_UTILIZATION) / errNormFactor;

  const clampTarget = (v: number): number => Math.max(MIN_RATE_AT_TARGET, Math.min(MAX_RATE_AT_TARGET, v));

  let avgRateAtTarget: number;
  if (rateAtTargetRaw === 0n) {
    avgRateAtTarget = INITIAL_RATE_AT_TARGET;
  } else {
    const startRateAtTarget = scaleBigInt(rateAtTargetRaw, 18, 18);
    if (!Number.isFinite(startRateAtTarget) || startRateAtTarget <= 0) return null;
    const elapsed = blockTimestampSec > market.lastUpdate ? Number(blockTimestampSec - market.lastUpdate) : 0;
    const linearAdaptation = ADJUSTMENT_SPEED * err * Math.max(0, elapsed);
    const boundedLin = Math.max(-50, Math.min(50, linearAdaptation));
    const endRateAtTarget = clampTarget(startRateAtTarget * Math.exp(boundedLin));
    const midRateAtTarget = clampTarget(startRateAtTarget * Math.exp(boundedLin / 2));
    avgRateAtTarget = (startRateAtTarget + endRateAtTarget + 2 * midRateAtTarget) / 4;
  }

  const coeff = err < 0
    ? (1 - 1 / CURVE_STEEPNESS) * err + 1
    : (CURVE_STEEPNESS - 1) * err + 1;
  const avgRate = Math.max(0, coeff * avgRateAtTarget);
  if (!Number.isFinite(avgRate)) return null;
  return BigInt(Math.round(avgRate * WAD));
}

/**
 * 将 Morpho IRM 返回的每秒借款利率（1e18 WAD）精确换算为连续复利年化 APY（小数，如 0.3157 = 31.57%）。
 * 公式：APY = exp(ratePerSecond * 31_536_000) - 1。
 */
export function borrowRatePerSecondToApy(ratePerSecondRaw: bigint): number | null {
  if (ratePerSecondRaw < 0n) return null;
  if (ratePerSecondRaw === 0n) return 0;
  // 先在 BigInt 下乘以年秒数再按 1e18 缩放，保留 10 位小数精度
  const annualRate = scaleBigInt(ratePerSecondRaw * BigInt(SECONDS_PER_YEAR), 18, 10);
  if (!Number.isFinite(annualRate) || annualRate < 0 || annualRate > 50) return null;
  const apy = Math.expm1(annualRate);
  if (!Number.isFinite(apy) || apy < 0) return null;
  return Math.round(apy * 1_000_000) / 1_000_000;
}

/** 由借款年化、利用率与 Morpho 协议费率（1e18）推算存款年化 APY。 */
export function computeMorphoSupplyApy(
  borrowApy: number | null,
  utilization: number | null,
  feeRaw: bigint = 0n,
): number | null {
  if (borrowApy === null || utilization === null || !Number.isFinite(borrowApy) || !Number.isFinite(utilization)) {
    return null;
  }
  if (borrowApy < 0 || utilization < 0) return null;
  const feeRatio = feeRaw > 0n ? Math.min(1, Math.max(0, scaleBigInt(feeRaw, 18, 6))) : 0;
  const supply = borrowApy * Math.min(1, utilization) * (1 - feeRatio);
  if (!Number.isFinite(supply) || supply < 0) return null;
  return Math.round(supply * 1_000_000) / 1_000_000;
}

/** Curve StableSwap-NG 只读状态调用编码辅助。 */
export const encodeCurveA = (): string => encodeCall(ABI_SELECTORS.curveA);
export const encodeCurveFee = (): string => encodeCall(ABI_SELECTORS.curveFee);
export const encodeCurveOffpegFeeMultiplier = (): string => encodeCall(ABI_SELECTORS.curveOffpegFeeMultiplier);
export const encodeCurveCoins = (index: bigint | number): string =>
  encodeCall(ABI_SELECTORS.coins, [encodeUint256(index)]);
export const encodeCurveBalances = (index: bigint | number): string =>
  encodeCall(ABI_SELECTORS.balances, [encodeUint256(index)]);
export const encodeCurveGetDy = (i: bigint | number, j: bigint | number, dx: bigint): string =>
  encodeCall(ABI_SELECTORS.getDyInt128, [encodeInt128(i), encodeInt128(j), encodeUint256(dx)]);

function encodeCurveRouterRouteWords(route: readonly string[]): string[] {
  if (route.length < 3 || route.length > 11) {
    throw new RangeError('Curve Router NG route 长度须在 3 到 11 之间');
  }
  const words: string[] = [];
  for (let i = 0; i < 11; i++) {
    words.push(encodeAddress(route[i] ?? ZERO_ADDRESS));
  }
  return words;
}

function encodeCurveRouterSwapParamsWords(swapParams: readonly CurveRouterSwapStepParams[]): string[] {
  if (swapParams.length < 1 || swapParams.length > 5) {
    throw new RangeError('Curve Router NG swapParams 跳数须在 1 到 5 之间');
  }
  const words: string[] = [];
  for (let row = 0; row < 5; row++) {
    const step = swapParams[row];
    if (step) {
      if (step.length !== 5) throw new RangeError('Curve Router NG 每跳参数须为 5 元组');
      for (let col = 0; col < 5; col++) {
        words.push(encodeUint256(step[col]!));
      }
    } else {
      for (let col = 0; col < 5; col++) {
        words.push(encodeUint256(0n));
      }
    }
  }
  return words;
}

function encodeCurveRouterPoolsWords(pools?: readonly string[]): string[] {
  const list = pools ?? [];
  if (list.length > 5) throw new RangeError('Curve Router NG pools 长度不能超过 5');
  const words: string[] = [];
  for (let i = 0; i < 5; i++) {
    words.push(encodeAddress(list[i] ?? ZERO_ADDRESS));
  }
  return words;
}

/**
 * 编码 Curve Router NG (0x16C6521D...5353) exchange(address[11],uint256[5][5],uint256,uint256,address[5],address)。
 * 共 44 个静态 32 字节字（含 4 字节选择器共 1,412 字节）。
 */
export function encodeCurveRouterExchange(params: CurveRouterExchangeParams): string {
  return encodeCall(ABI_SELECTORS.curveRouterExchange, [
    ...encodeCurveRouterRouteWords(params.route),
    ...encodeCurveRouterSwapParamsWords(params.swapParams),
    encodeUint256(params.amount),
    encodeUint256(params.minDy),
    ...encodeCurveRouterPoolsWords(params.pools),
    encodeAddress(params.receiver),
  ]);
}

/** 编码 Curve Router NG 只读报价 get_dy(address[11],uint256[5][5],uint256,address[5])。 */
export function encodeCurveRouterGetDy(params: {
  route: readonly string[];
  swapParams: readonly CurveRouterSwapStepParams[];
  amount: bigint;
  pools?: readonly string[];
}): string {
  return encodeCall(ABI_SELECTORS.curveRouterGetDy, [
    ...encodeCurveRouterRouteWords(params.route),
    ...encodeCurveRouterSwapParamsWords(params.swapParams),
    encodeUint256(params.amount),
    ...encodeCurveRouterPoolsWords(params.pools),
  ]);
}

function decodeStrictAddressWord(body: string, wordIndex: number): string | null {
  const word = readWordHex(body, wordIndex * 32);
  if (!/^0{24}[0-9a-fA-F]{40}$/.test(word)) return null;
  return `0x${word.slice(24).toLowerCase()}`;
}

/**
 * 严格解码 Curve Router NG exchange(...) calldata（供冷钱包 P0-1 白名单收款人复核与路由审计）。
 * 选择器不符、字节长度不等于 1,412 或任一地址字高位非零均返回 null。
 */
export function decodeCurveRouterExchange(calldata: string): DecodedCurveRouterExchange | null {
  if (typeof calldata !== 'string' || !/^0x[0-9a-fA-F]+$/.test(calldata)) return null;
  if (calldata.length !== 10 + 44 * 64) return null;
  if (calldata.slice(0, 10).toLowerCase() !== ABI_SELECTORS.curveRouterExchange) return null;
  const body = calldata.slice(10);
  try {
    const route: string[] = [];
    for (let i = 0; i < 11; i++) {
      const addr = decodeStrictAddressWord(body, i);
      if (!addr) return null;
      route.push(addr);
    }
    const swapParams: [bigint, bigint, bigint, bigint, bigint][] = [];
    for (let row = 0; row < 5; row++) {
      const baseWord = 11 + row * 5;
      swapParams.push([
        BigInt(`0x${readWordHex(body, baseWord * 32)}`),
        BigInt(`0x${readWordHex(body, (baseWord + 1) * 32)}`),
        BigInt(`0x${readWordHex(body, (baseWord + 2) * 32)}`),
        BigInt(`0x${readWordHex(body, (baseWord + 3) * 32)}`),
        BigInt(`0x${readWordHex(body, (baseWord + 4) * 32)}`),
      ]);
    }
    const amount = BigInt(`0x${readWordHex(body, 36 * 32)}`);
    const minDy = BigInt(`0x${readWordHex(body, 37 * 32)}`);
    const pools: string[] = [];
    for (let i = 0; i < 5; i++) {
      const addr = decodeStrictAddressWord(body, 38 + i);
      if (!addr) return null;
      pools.push(addr);
    }
    const receiver = decodeStrictAddressWord(body, 43);
    if (!receiver) return null;
    return { route, swapParams, amount, minDy, pools, receiver };
  } catch {
    return null;
  }
}
