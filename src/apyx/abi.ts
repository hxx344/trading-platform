// 零外部依赖的最小 EVM ABI 编解码与 Multicall3 封装（docs/apyx.md）。
// 遵循 L208：全部大整数先在 BigInt 下缩放再转有限精度浮点数，避免 18 位小数直接 Number() 丢失精度。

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
  morphoMarket: '0x5c60e39a',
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

export function decodeAggregate3(hex: string): Multicall3Result[] {
  const body = strip0x(hex);
  if (body.length < 128) throw new Error('aggregate3 返回为空或截断');
  const arrayOffset = Number(BigInt(`0x${readWordHex(body, 0)}`));
  const count = Number(BigInt(`0x${readWordHex(body, arrayOffset)}`));
  if (!Number.isSafeInteger(count) || count < 0 || count > 2_000) {
    throw new Error('aggregate3 返回条数异常');
  }
  const elementsStart = arrayOffset + 32;
  const results: Multicall3Result[] = [];
  for (let i = 0; i < count; i++) {
    const relOffset = Number(BigInt(`0x${readWordHex(body, elementsStart + i * 32)}`));
    const tupleStart = elementsStart + relOffset;
    const success = BigInt(`0x${readWordHex(body, tupleStart)}`) !== 0n;
    const bytesRelOffset = Number(BigInt(`0x${readWordHex(body, tupleStart + 32)}`));
    const bytesStart = tupleStart + bytesRelOffset;
    const byteLen = Number(BigInt(`0x${readWordHex(body, bytesStart)}`));
    if (!Number.isSafeInteger(byteLen) || byteLen < 0) throw new Error('aggregate3 项字节长度无效');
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

/** 从 JSON 数值或整数字符串安全解析 BigInt（兼容 Morpho GraphQL 6 位数值与 18 位字符串）。 */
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
