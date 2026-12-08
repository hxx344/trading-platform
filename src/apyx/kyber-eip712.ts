// 以太坊主网 KyberSwap DSLO（Double Signatures Limit Order）协议 EIP-712 摘要、谓词编解码、策略白名单与日志解析。
// 严格对齐主网 DSLOProtocol（0xcab2fa2eeab7065b45cbcf6e3936dde2506b4f6c）源码，零外部依赖，全部金额采用 BigInt（L208）。
import { keccak256 } from '../aster/eip712.ts';
import { AbiReader, bytesOf, concatBytes, eventTopic, hexOf, isAddress, isHex, lower, selector, type Hex } from '../mev/codec.ts';
import {
  APYX_CONTRACTS,
  ETH_MAINNET_CHAIN_ID,
  KYBER_DSLO_CONTRACTS,
  KYBER_DSLO_DEFAULT_FEE_UNITS,
  KYBER_DSLO_DOMAIN_SEPARATOR_HEX,
  KYBER_DSLO_FEE_UNITS,
} from './contracts.ts';
import {
  ZERO_ADDRESS,
  encodeVaultKyberEip1271Signature,
  signVaultOrderApproval,
  type VaultDomainIdentity,
  type VaultLimitOrderStruct,
} from './vault-codec.ts';

const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));

export const KYBER_MAX_TTL_SEC = 600;
export const KYBER_MIN_TTL_SEC = 60;

export const KYBER_LIMIT_ORDER_TYPEHASH = keccak256(
  utf8(
    'Order(uint256 salt,address makerAsset,address takerAsset,address maker,address receiver,address allowedSender,uint256 makingAmount,uint256 takingAmount,uint256 feeConfig,bytes makerAssetData,bytes takerAssetData,bytes getMakerAmount,bytes getTakerAmount,bytes predicate,bytes interaction)',
  ),
);

// 主网实证事件签名
export const KYBER_ORDER_FILLED_TOPIC = eventTopic('OrderFilled(address,bytes32,uint256,uint256,uint256)');
export const KYBER_ORDER_CANCELED_TOPIC = eventTopic('OrderCanceled(address,bytes32,uint256)');
export const KYBER_FEE_COLLECTED_TOPIC = eventTopic('FeeCollected(address,address,uint256)');
export const KYBER_NONCE_INCREASED_TOPIC = eventTopic('NonceIncreased(address,uint256,uint256)');

// DSLOProtocol 辅助选择器
export const KYBER_SEL_GET_MAKER_AMOUNT = '0xf4a215c3'; // getMakerAmount(uint256,uint256,uint256)
export const KYBER_SEL_GET_TAKER_AMOUNT = '0x296637bf'; // getTakerAmount(uint256,uint256,uint256)
export const KYBER_SEL_PREDICATE_AND = '0x961d5b1e'; // and(address[],bytes[])
export const KYBER_SEL_NONCE_EQUALS = '0xcf6fc6e3'; // nonceEquals(address,uint256)
export const KYBER_SEL_TIMESTAMP_BELOW = '0x63592c2b'; // timestampBelow(uint256)

export type KyberDsloOrder = VaultLimitOrderStruct;

export interface KyberFeeConfigParts {
  feeRecipient: string;
  feeUnits: number;
  isTakerAssetFee: boolean;
  dirtyUpperBits: boolean;
}

export interface KyberParsedPredicate {
  nonce: bigint;
  expiredAt: number;
}

export interface KyberOrderFilledEvent {
  taker: string;
  orderHash: Hex;
  /** OrderFilled 的事件值是余量；remainingRaw() 的存储值才加一。 */
  remainingMakerAmount: bigint;
  makingAmount: bigint;
  takingAmount: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockHash: Hex;
}

export interface KyberFeeCollectedEvent {
  recipient: string;
  token: string;
  amount: bigint;
  txHash: Hex;
  logIndex: number;
  blockNumber: number;
  blockHash: Hex;
}

function wordUint(value: bigint | number): Uint8Array {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  if (n < 0n || n >= 1n << 256n) throw new RangeError('uint256 超出范围');
  const out = new Uint8Array(32);
  let cur = n;
  for (let i = 31; i >= 0 && cur > 0n; i--) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}

function wordAddress(address: string): Uint8Array {
  if (!isAddress(address)) throw new TypeError(`无效地址：${String(address)}`);
  const out = new Uint8Array(32);
  out.set(bytesOf(lower(address)), 12);
  return out;
}

function encodeDynamicBytes(hex: string): Uint8Array {
  if (!isHex(hex)) throw new TypeError('bytes 须为合法十六进制');
  const raw = bytesOf(hex.toLowerCase());
  const padLen = (32 - (raw.length % 32)) % 32;
  return concatBytes(wordUint(BigInt(raw.length)), raw, new Uint8Array(padLen));
}

export function packKyberFeeConfig(
  feeRecipient: string = KYBER_DSLO_CONTRACTS.feeRecipient,
  feeUnits: bigint | number = KYBER_DSLO_DEFAULT_FEE_UNITS,
  isTakerAssetFee = false,
): bigint {
  if (!isAddress(feeRecipient)) throw new TypeError('无效 feeRecipient 地址');
  const unitsBig = typeof feeUnits === 'bigint' ? feeUnits : BigInt(feeUnits);
  if (unitsBig < 0n || unitsBig > 0xffff_ffffn) throw new RangeError('feeUnits 超出 uint32 范围');
  return BigInt(lower(feeRecipient)) | (unitsBig << 160n) | (isTakerAssetFee ? 1n << 192n : 0n);
}

export function unpackKyberFeeConfig(feeConfig: bigint): KyberFeeConfigParts {
  if (feeConfig < 0n || feeConfig >= 1n << 256n) throw new RangeError('feeConfig 超出 uint256 范围');
  const recipientBig = feeConfig & ((1n << 160n) - 1n);
  const feeRecipient = '0x' + recipientBig.toString(16).padStart(40, '0');
  const feeUnits = Number((feeConfig >> 160n) & 0xffff_ffffn);
  const isTakerAssetFee = ((feeConfig >> 192n) & 1n) !== 0n;
  const dirtyUpperBits = (feeConfig >> 193n) !== 0n;
  return { feeRecipient, feeUnits, isTakerAssetFee, dirtyUpperBits };
}

/** 精确按主网 DSLOProtocol.sol 向上取整计算 Maker 协议费（isTakerAssetFee=false）。 */
export function computeKyberMakerFeeRaw(actualMakingRaw: bigint, feeUnits: bigint | number = KYBER_DSLO_DEFAULT_FEE_UNITS): bigint {
  const unitsBig = typeof feeUnits === 'bigint' ? feeUnits : BigInt(feeUnits);
  if (actualMakingRaw <= 0n || unitsBig <= 0n) return 0n;
  return (actualMakingRaw * unitsBig + KYBER_DSLO_FEE_UNITS - 1n) / KYBER_DSLO_FEE_UNITS;
}

export function encodeKyberLinearGetters(makingAmount: bigint, takingAmount: bigint): {
  getMakerAmount: Hex;
  getTakerAmount: Hex;
} {
  if (makingAmount <= 0n || takingAmount <= 0n) throw new RangeError('makingAmount / takingAmount 须为正整数');
  const tail = hexOf(concatBytes(wordUint(makingAmount), wordUint(takingAmount))).slice(2);
  return {
    getMakerAmount: `${KYBER_SEL_GET_MAKER_AMOUNT}${tail}` as Hex,
    getTakerAmount: `${KYBER_SEL_GET_TAKER_AMOUNT}${tail}` as Hex,
  };
}

export function verifyKyberLinearGetters(order: Pick<KyberDsloOrder, 'makingAmount' | 'takingAmount' | 'getMakerAmount' | 'getTakerAmount'>): boolean {
  const gm = order.getMakerAmount.toLowerCase();
  const gt = order.getTakerAmount.toLowerCase();
  if (gm === '0x' && gt === '0x') return true;
  const expected = encodeKyberLinearGetters(order.makingAmount, order.takingAmount);
  return gm === expected.getMakerAmount && gt === expected.getTakerAmount;
}

/** 编码主网标准 predicate：and([DSLO, DSLO], [nonceEquals(maker, nonce), timestampBelow(expiredAt)])。 */
export function encodeKyberStandardPredicate(
  maker: string,
  nonce: bigint,
  expiredAt: number,
  protocolAddress: string = KYBER_DSLO_CONTRACTS.protocol,
): Hex {
  if (!isAddress(maker)) throw new TypeError('maker 地址无效');
  if (!isAddress(protocolAddress)) throw new TypeError('protocolAddress 地址无效');
  if (nonce < 0n || nonce >= 1n << 256n) throw new RangeError('nonce 超出范围');
  if (!Number.isSafeInteger(expiredAt) || expiredAt <= 0 || expiredAt > 0xffff_ffff) {
    throw new RangeError('expiredAt 须为有效的 uint32 秒时间戳');
  }
  const nonceCall = (KYBER_SEL_NONCE_EQUALS + hexOf(concatBytes(wordAddress(maker), wordUint(nonce))).slice(2)).toLowerCase();
  const tsCall = (KYBER_SEL_TIMESTAMP_BELOW + hexOf(wordUint(expiredAt)).slice(2)).toLowerCase();

  // and(address[] targets, bytes[] data)
  const targetsWord = concatBytes(wordUint(2n), wordAddress(protocolAddress), wordAddress(protocolAddress));
  const enc0 = encodeDynamicBytes(nonceCall);
  const enc1 = encodeDynamicBytes(tsCall);
  const dataOff0 = 2n * 32n;
  const dataOff1 = dataOff0 + BigInt(enc0.length);
  const dataWord = concatBytes(wordUint(2n), wordUint(dataOff0), wordUint(dataOff1), enc0, enc1);

  const headTargetsOff = 64n;
  const headDataOff = headTargetsOff + BigInt(targetsWord.length);
  return (KYBER_SEL_PREDICATE_AND + hexOf(concatBytes(
    wordUint(headTargetsOff),
    wordUint(headDataOff),
    targetsWord,
    dataWord,
  )).slice(2)).toLowerCase() as Hex;
}

/** 严格解析并核验 predicate：仅接受 and([protocol, protocol], [nonceEquals(maker, n), timestampBelow(ts)])（两项顺序可互换）。 */
export function parseKyberStandardPredicate(
  predicateHex: string,
  expectedMaker: string,
  expectedProtocol: string = KYBER_DSLO_CONTRACTS.protocol,
): KyberParsedPredicate | null {
  if (typeof predicateHex !== 'string' || !isHex(predicateHex)) return null;
  const norm = predicateHex.toLowerCase();
  if (!norm.startsWith(KYBER_SEL_PREDICATE_AND) || norm.length < 10 + 128) return null;
  try {
    const argsHex = '0x' + norm.slice(10);
    const raw = bytesOf(argsHex);
    const reader = new AbiReader(argsHex);
    const targetsOff = Number(reader.uint(0));
    const dataOff = Number(reader.uint(32));
    if (!Number.isSafeInteger(targetsOff) || !Number.isSafeInteger(dataOff)) return null;
    if (targetsOff < 64 || targetsOff + 96 > raw.length) return null;
    if (dataOff < 64 || dataOff + 96 > raw.length) return null;

    const tLen = reader.uint(targetsOff);
    if (tLen !== 2n) return null;
    const expProto = lower(expectedProtocol);
    if (reader.address(targetsOff + 32) !== expProto || reader.address(targetsOff + 64) !== expProto) return null;

    const dLen = reader.uint(dataOff);
    if (dLen !== 2n) return null;
    const elemsBase = dataOff + 32;
    const off0 = Number(reader.uint(elemsBase));
    const off1 = Number(reader.uint(elemsBase + 32));
    if (!Number.isSafeInteger(off0) || !Number.isSafeInteger(off1)) return null;

    const readSub = (relOff: number): Uint8Array | null => {
      const pos = elemsBase + relOff;
      if (relOff < 64 || pos + 32 > raw.length) return null;
      const len = Number(reader.uint(pos));
      if (!Number.isSafeInteger(len) || len < 0 || pos + 32 + len > raw.length) return null;
      return raw.subarray(pos + 32, pos + 32 + len);
    };
    const sub0 = readSub(off0);
    const sub1 = readSub(off1);
    if (!sub0 || !sub1) return null;

    let nonce: bigint | null = null;
    let expiredAt: number | null = null;
    const expMaker = lower(expectedMaker);
    for (const sub of [sub0, sub1]) {
      const subHex = hexOf(sub).toLowerCase();
      if (sub.length === 68 && subHex.startsWith(KYBER_SEL_NONCE_EQUALS)) {
        if (nonce !== null) return null;
        const subReader = new AbiReader('0x' + subHex.slice(10));
        if (subReader.address(0) !== expMaker) return null;
        nonce = subReader.uint(32);
      } else if (sub.length === 36 && subHex.startsWith(KYBER_SEL_TIMESTAMP_BELOW)) {
        if (expiredAt !== null) return null;
        const subReader = new AbiReader('0x' + subHex.slice(10));
        const tsBig = subReader.uint(0);
        if (tsBig <= 0n || tsBig > 0xffff_ffffn) return null;
        expiredAt = Number(tsBig);
      } else {
        return null;
      }
    }
    if (nonce === null || expiredAt === null) return null;
    return { nonce, expiredAt };
  } catch {
    return null;
  }
}

export function hashKyberOrderStruct(order: KyberDsloOrder): Uint8Array {
  return keccak256(concatBytes(
    KYBER_LIMIT_ORDER_TYPEHASH,
    wordUint(order.salt),
    wordAddress(order.makerAsset),
    wordAddress(order.takerAsset),
    wordAddress(order.maker),
    wordAddress(order.receiver),
    wordAddress(order.allowedSender),
    wordUint(order.makingAmount),
    wordUint(order.takingAmount),
    wordUint(order.feeConfig),
    keccak256(bytesOf(order.makerAssetData.toLowerCase())),
    keccak256(bytesOf(order.takerAssetData.toLowerCase())),
    keccak256(bytesOf(order.getMakerAmount.toLowerCase())),
    keccak256(bytesOf(order.getTakerAmount.toLowerCase())),
    keccak256(bytesOf(order.predicate.toLowerCase())),
    keccak256(bytesOf(order.interaction.toLowerCase())),
  ));
}

export function computeKyberOrderDigest(
  order: KyberDsloOrder,
  domainSeparatorHex: string = KYBER_DSLO_DOMAIN_SEPARATOR_HEX,
): Hex {
  const domainBytes = bytesOf(domainSeparatorHex.toLowerCase());
  if (domainBytes.length !== 32) throw new TypeError('无效的 Kyber DSLO domainSeparator');
  const structHash = hashKyberOrderStruct(order);
  return hexOf(keccak256(concatBytes(Uint8Array.of(0x19, 0x01), domainBytes, structHash))).toLowerCase() as Hex;
}

export function classifyKyberOrderPair(makerAsset: string, takerAsset: string): {
  baseAsset: 'apxUSD' | 'apyUSD';
  side: 'buy' | 'sell';
} | null {
  const m = lower(makerAsset);
  const t = lower(takerAsset);
  const usdc = APYX_CONTRACTS.usdc.toLowerCase();
  const apx = APYX_CONTRACTS.apxUsd.toLowerCase();
  const apy = APYX_CONTRACTS.apyUsd.toLowerCase();
  if (m === usdc && t === apx) return { baseAsset: 'apxUSD', side: 'buy' };
  if (m === apx && t === usdc) return { baseAsset: 'apxUSD', side: 'sell' };
  if (m === usdc && t === apy) return { baseAsset: 'apyUSD', side: 'buy' };
  if (m === apy && t === usdc) return { baseAsset: 'apyUSD', side: 'sell' };
  return null;
}

/** 强制签前白名单策略校验（对应 Vault v3 链上硬约束）。 */
export function validateKyberOrderPolicy(
  order: KyberDsloOrder,
  opts: {
    expectedMaker: string;
    expectedNonce: bigint;
    maxFeeUnits?: number;
    expectedFeeRecipient?: string | null;
    protocolAddress?: string;
    nowSec?: number;
    maxTtlSec?: number;
  },
): KyberParsedPredicate {
  const pair = classifyKyberOrderPair(order.makerAsset, order.takerAsset);
  if (!pair) throw new Error('Kyber 订单代币对不在白名单（USDC <-> apxUSD / apyUSD）内');
  const expMaker = lower(opts.expectedMaker);
  if (lower(order.maker) !== expMaker) throw new Error('Kyber 订单 maker 与金库地址不匹配');
  const recv = lower(order.receiver);
  if (recv !== expMaker && recv !== ZERO_ADDRESS) throw new Error('Kyber 订单 receiver 须为金库地址或零地址');
  if (lower(order.allowedSender) !== ZERO_ADDRESS) throw new Error('Kyber 订单禁止设置私有 allowedSender');
  if (order.makingAmount <= 0n || order.takingAmount <= 0n || order.makingAmount >= 1n << 128n || order.takingAmount >= 1n << 128n) {
    throw new Error('Kyber 订单数量超出合法 uint128 正整数范围');
  }
  if (order.makerAssetData.toLowerCase() !== '0x' || order.takerAssetData.toLowerCase() !== '0x' || order.interaction.toLowerCase() !== '0x') {
    throw new Error('Kyber 订单禁止携带 makerAssetData / takerAssetData / interaction 回调载荷');
  }
  const fee = unpackKyberFeeConfig(order.feeConfig);
  const maxFeeUnits = opts.maxFeeUnits ?? Number(KYBER_DSLO_DEFAULT_FEE_UNITS);
  if (fee.isTakerAssetFee || fee.dirtyUpperBits || fee.feeUnits > maxFeeUnits) {
    throw new Error(`Kyber 订单费率配置不合规（feeUnits=${fee.feeUnits}, takerFee=${fee.isTakerAssetFee}）`);
  }
  const pinnedRecip = opts.expectedFeeRecipient ? lower(opts.expectedFeeRecipient) : null;
  if (fee.feeUnits > 0) {
    if (fee.feeRecipient === ZERO_ADDRESS) throw new Error('Kyber 收费订单缺少 feeRecipient');
    if (pinnedRecip && pinnedRecip !== ZERO_ADDRESS && fee.feeRecipient !== pinnedRecip) {
      throw new Error(`Kyber 订单 feeRecipient 不匹配（${fee.feeRecipient} != ${pinnedRecip}）`);
    }
  }
  if (!verifyKyberLinearGetters(order)) {
    throw new Error('Kyber 订单 getMakerAmount / getTakerAmount 未匹配标准线性计算器');
  }
  const parsedPred = parseKyberStandardPredicate(order.predicate, expMaker, opts.protocolAddress ?? KYBER_DSLO_CONTRACTS.protocol);
  if (!parsedPred) throw new Error('Kyber 订单 predicate 缺少标准 nonceEquals + timestampBelow 组合');
  if (parsedPred.nonce !== opts.expectedNonce) {
    throw new Error(`Kyber 订单 predicate nonce 不匹配（order=${parsedPred.nonce}, chain=${opts.expectedNonce}）`);
  }
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const maxTtl = opts.maxTtlSec ?? KYBER_MAX_TTL_SEC;
  if (parsedPred.expiredAt <= nowSec) throw new Error('Kyber 订单已过期');
  if (parsedPred.expiredAt > nowSec + maxTtl + 30) {
    throw new Error(`Kyber 订单过期时间超出允许窗口（>${maxTtl}s）`);
  }
  return parsedPred;
}

export function signVaultKyberOrder(
  order: KyberDsloOrder,
  opts: {
    vaultAddress: string;
    vaultEpoch: bigint;
    operatorPrivateKey: string;
    vaultDomain: VaultDomainIdentity;
    validFrom: number;
    domainSeparatorHex?: string;
  },
): { orderHash: Hex; signature: Hex; operatorSig: Hex } {
  const orderHash = computeKyberOrderDigest(order, opts.domainSeparatorHex ?? KYBER_DSLO_DOMAIN_SEPARATOR_HEX);
  const operatorSig = signVaultOrderApproval(
    opts.vaultAddress,
    orderHash,
    opts.vaultEpoch,
    opts.operatorPrivateKey,
    opts.vaultDomain.domainName,
    opts.vaultDomain.domainVersion,
    ETH_MAINNET_CHAIN_ID,
    opts.validFrom,
  );
  const signature = encodeVaultKyberEip1271Signature(order, opts.vaultEpoch, operatorSig, opts.validFrom);
  return { orderHash, signature, operatorSig };
}

export function encodeKyberRemainingRawCall(orderHash: string): Hex {
  if (!/^0x[0-9a-fA-F]{64}$/.test(orderHash)) throw new TypeError('orderHash 须为 bytes32');
  return (selector('remainingRaw(bytes32)') + orderHash.slice(2).toLowerCase()) as Hex;
}

export function encodeKyberNonceCall(maker: string): Hex {
  if (!isAddress(maker)) throw new TypeError('maker 地址无效');
  return (selector('nonce(address)') + hexOf(wordAddress(maker)).slice(2)).toLowerCase() as Hex;
}

export interface RawRpcLogLike {
  address?: string;
  topics?: string[];
  data?: string;
  transactionHash?: string;
  logIndex?: string | number;
  blockNumber?: string | number;
  blockHash?: string;
  removed?: boolean;
}

function parseHexNum(value: string | number | undefined): number | null {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value)) {
    const n = Number(BigInt(value));
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
  }
  return null;
}

export function decodeKyberOrderFilledLog(
  log: RawRpcLogLike,
  expectedProtocol: string = KYBER_DSLO_CONTRACTS.protocol,
): KyberOrderFilledEvent | null {
  if (!log || log.removed === true) return null;
  if (!log.address || lower(log.address) !== lower(expectedProtocol)) return null;
  const topics = log.topics;
  if (!Array.isArray(topics) || topics.length < 3) return null;
  if (topics[0]!.toLowerCase() !== KYBER_ORDER_FILLED_TOPIC) return null;
  if (!/^0x[0-9a-fA-F]{64}$/.test(topics[1]!) || !/^0x[0-9a-fA-F]{64}$/.test(topics[2]!)) return null;
  if (!log.data || !/^0x[0-9a-fA-F]{192}$/.test(log.data)) return null;
  if (!log.transactionHash || !/^0x[0-9a-fA-F]{64}$/.test(log.transactionHash)) return null;
  if (!log.blockHash || !/^0x[0-9a-fA-F]{64}$/.test(log.blockHash)) return null;
  const blockNumber = parseHexNum(log.blockNumber);
  const logIndex = parseHexNum(log.logIndex);
  if (blockNumber === null || logIndex === null) return null;
  const reader = new AbiReader(log.data.toLowerCase());
  const taker = ('0x' + topics[1]!.slice(26)).toLowerCase();
  const orderHash = topics[2]!.toLowerCase() as Hex;
  return {
    taker,
    orderHash,
    remainingMakerAmount: reader.uint(0),
    makingAmount: reader.uint(32),
    takingAmount: reader.uint(64),
    txHash: log.transactionHash.toLowerCase() as Hex,
    logIndex,
    blockNumber,
    blockHash: log.blockHash.toLowerCase() as Hex,
  };
}

/** OrderCanceled 未给 orderHash 建索引，按 maker 查出的同块日志仍需核对 data 中的订单哈希。 */
export function decodeKyberCancelLog(log: RawRpcLogLike, protocol: string = KYBER_DSLO_CONTRACTS.protocol) {
  if (!log || log.removed === true || log.address?.toLowerCase() !== protocol.toLowerCase()) return null;
  const topics = log.topics;
  if (topics?.length !== 2 || topics[0]?.toLowerCase() !== KYBER_ORDER_CANCELED_TOPIC
    || !/^0x0{24}[a-f0-9]{40}$/i.test(topics[1] ?? '') || !/^0x[a-f0-9]{128}$/i.test(log.data ?? '')
    || !/^0x[a-f0-9]{64}$/i.test(log.blockHash ?? '') || !/^0x[a-f0-9]{64}$/i.test(log.transactionHash ?? '')
    || parseHexNum(log.logIndex) === null) return null;
  const blockNumber = parseHexNum(log.blockNumber);
  if (blockNumber === null) return null;
  const data = log.data!.toLowerCase();
  return {
    owner: `0x${topics[1]!.slice(26).toLowerCase()}`,
    orderHash: data.slice(0, 66),
    remainingRaw: BigInt(`0x${data.slice(66)}`),
    blockNumber,
    blockHash: log.blockHash!.toLowerCase(),
  };
}

export function decodeKyberFeeCollectedLog(
  log: RawRpcLogLike,
  expectedProtocol: string = KYBER_DSLO_CONTRACTS.protocol,
): KyberFeeCollectedEvent | null {
  if (!log || log.removed === true) return null;
  if (!log.address || lower(log.address) !== lower(expectedProtocol)) return null;
  const topics = log.topics;
  if (!Array.isArray(topics) || topics.length < 3) return null;
  if (topics[0]!.toLowerCase() !== KYBER_FEE_COLLECTED_TOPIC) return null;
  if (!/^0x[0-9a-fA-F]{64}$/.test(topics[1]!) || !/^0x[0-9a-fA-F]{64}$/.test(topics[2]!)) return null;
  if (!log.data || !/^0x[0-9a-fA-F]{64}$/.test(log.data)) return null;
  if (!log.transactionHash || !/^0x[0-9a-fA-F]{64}$/.test(log.transactionHash)) return null;
  if (!log.blockHash || !/^0x[0-9a-fA-F]{64}$/.test(log.blockHash)) return null;
  const blockNumber = parseHexNum(log.blockNumber);
  const logIndex = parseHexNum(log.logIndex);
  if (blockNumber === null || logIndex === null) return null;
  const reader = new AbiReader(log.data.toLowerCase());
  return {
    recipient: ('0x' + topics[1]!.slice(26)).toLowerCase(),
    token: ('0x' + topics[2]!.slice(26)).toLowerCase(),
    amount: reader.uint(0),
    txHash: log.transactionHash.toLowerCase() as Hex,
    logIndex,
    blockNumber,
    blockHash: log.blockHash.toLowerCase() as Hex,
  };
}
