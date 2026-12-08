// 以太坊主网 CoW Protocol (GPv2) 零外部依赖 EIP-712 / ERC-1271 订单与撤单签名器（docs/apyx.md 第 6 节）。
// 强制白名单硬锁：
// - 仅允许以太坊主网（chainId = 1）与官方 GPv2Settlement（0x9008...ab41）；
// - 默认仅允许 USDC <-> apxUSD 双向交易对；仅当显式开启 allowSecondaryBase（v3 通用金库次标的通道）时额外允许 USDC <-> apyUSD 双向交易对，严禁 apxUSD <-> apyUSD 或其他 ERC-20；
// - receiver 必须严格等于交易主体自身（EOA 模式为热钱包，Vault 模式为金库合约地址）；
// - feeAmount 必须为 0，partiallyFillable 必须为 false（Fill-or-Kill）；
// - validTo 强制落在短有效期窗口 [60s, 600s] 内，禁止签发长期/永久限价单。
import { addressOf, keccak256, signDigest } from '../aster/eip712.ts';
import { bytesOf, callData, concatBytes, hexOf, isAddress, lower } from '../mev/codec.ts';
import { APYX_CONTRACTS, COW_CONTRACTS, ETH_MAINNET_CHAIN_ID } from './contracts.ts';
import { encodeVaultEip1271Signature, signVaultOrderApproval } from './vault-codec.ts';

const utf8 = (value: string): Uint8Array => Uint8Array.from(Buffer.from(value, 'utf8'));

export const COW_DOMAIN_NAME = 'Gnosis Protocol';
export const COW_DOMAIN_VERSION = 'v2';

export const COW_MIN_TTL_SEC = 60;
export const COW_MAX_TTL_SEC = 600;
export const COW_MAX_BATCH_CANCEL = 50;

/** 方案 A 无特征中性默认 appData（去除链上恒定 appCode 指纹，同时保留旧摘要用于孤儿单历史兼容匹配）。 */
export const COW_DEFAULT_APP_DATA = JSON.stringify({
  version: '1.1.0',
  metadata: {},
});
/** 历史旧版默认 appData 的 32 字节 keccak256 摘要，仅用于升级后孤儿单与历史归档核对兼容。 */
export const COW_LEGACY_APP_DATA_HASH = '0x75dbf58e7949b93d6067f4b413a558831db27697e1825f4b307b2daab93ae3b7';

const EIP712_DOMAIN_TYPEHASH = keccak256(
  utf8('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
export const COW_ORDER_TYPEHASH = keccak256(
  utf8('Order(address sellToken,address buyToken,address receiver,uint256 sellAmount,uint256 buyAmount,uint32 validTo,bytes32 appData,uint256 feeAmount,string kind,bool partiallyFillable,string sellTokenBalance,string buyTokenBalance)'),
);
export const COW_ORDER_CANCELLATIONS_TYPEHASH = keccak256(
  utf8('OrderCancellations(bytes[] orderUids)'),
);

const KIND_SELL_HASH = keccak256(utf8('sell'));
const BALANCE_ERC20_HASH = keccak256(utf8('erc20'));

const USDC_LOWER = lower(APYX_CONTRACTS.usdc);
const APX_LOWER = lower(APYX_CONTRACTS.apxUsd);
const APY_LOWER = lower(APYX_CONTRACTS.apyUsd);
const SETTLEMENT_LOWER = lower(COW_CONTRACTS.settlement);

function wordUint(value: bigint): Uint8Array {
  if (value < 0n || value >= (1n << 256n)) throw new RangeError('uint256 超出范围');
  const out = new Uint8Array(32);
  let n = value;
  for (let i = 31; i >= 0 && n > 0n; i--) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}

function wordAddress(address: string): Uint8Array {
  if (!isAddress(address)) throw new Error('无效的以太坊地址');
  const out = new Uint8Array(32);
  out.set(bytesOf(lower(address)), 12);
  return out;
}

function wordBytes32(hex: string): Uint8Array {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) throw new Error('无效的 bytes32');
  return bytesOf(hex.toLowerCase());
}

function wordBool(flag: boolean): Uint8Array {
  const out = new Uint8Array(32);
  out[31] = flag ? 1 : 0;
  return out;
}

/** 以太坊主网 GPv2Settlement 的 EIP-712 Domain Separator（32 字节）。 */
export const COW_MAINNET_DOMAIN_SEPARATOR: Uint8Array = keccak256(concatBytes(
  EIP712_DOMAIN_TYPEHASH,
  keccak256(utf8(COW_DOMAIN_NAME)),
  keccak256(utf8(COW_DOMAIN_VERSION)),
  wordUint(ETH_MAINNET_CHAIN_ID),
  wordAddress(SETTLEMENT_LOWER),
));

export const COW_MAINNET_DOMAIN_SEPARATOR_HEX = hexOf(COW_MAINNET_DOMAIN_SEPARATOR);

export function computeAppDataHash(appData: string): string {
  return hexOf(keccak256(utf8(appData)));
}

export const COW_DEFAULT_APP_DATA_HASH = computeAppDataHash(COW_DEFAULT_APP_DATA);

export const COW_KNOWN_APP_DATA_HASHES: readonly string[] = [
  COW_DEFAULT_APP_DATA_HASH,
  COW_LEGACY_APP_DATA_HASH,
];

/** 兼容当前无特征默认 appData 与历史旧版默认 appData，用于冷启动孤儿单与旧归档识别。 */
export function isKnownCowAppDataHash(appDataHash: string | null | undefined, extraHashes?: readonly string[]): boolean {
  if (typeof appDataHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(appDataHash)) return false;
  const low = appDataHash.toLowerCase();
  if (COW_KNOWN_APP_DATA_HASHES.includes(low)) return true;
  if (extraHashes && extraHashes.some(h => h.toLowerCase() === low)) return true;
  return false;
}

export interface CowOrderParams {
  sellToken: string;
  buyToken: string;
  receiver: string;
  sellAmount: bigint;
  buyAmount: bigint;
  validTo: number;
  appData?: string;
  appDataHash?: string;
  feeAmount?: bigint;
  kind?: 'sell';
  partiallyFillable?: false;
  sellTokenBalance?: 'erc20';
  buyTokenBalance?: 'erc20';
}

export type CowSigningScheme = 'eip712' | 'eip1271';

export interface CowOrderCreationPayload {
  sellToken: string;
  buyToken: string;
  receiver: string;
  sellAmount: string;
  buyAmount: string;
  validTo: number;
  appData: string;
  appDataHash: string;
  feeAmount: '0';
  kind: 'sell';
  partiallyFillable: false;
  sellTokenBalance: 'erc20';
  buyTokenBalance: 'erc20';
  signingScheme: CowSigningScheme;
  signature: string;
  from: string;
}

export interface SignedCowOrder {
  owner: string;
  signer: string;
  signingScheme: CowSigningScheme;
  vaultEpoch: bigint | null;
  validFrom?: number | null;
  orderStructHash: string;
  orderDigest: string;
  orderUid: string;
  signature: string;
  payload: CowOrderCreationPayload;
}

export interface CowCancellationsPayload {
  orderUids: string[];
  signature: string;
  signingScheme: 'eip712';
}

export interface SignedCowCancellations {
  owner: string;
  digest: string;
  signature: string;
  payload: CowCancellationsPayload;
}

/** 校验并规范化受白名单硬锁保护的 CoW 限价单参数。 */
export function validateWhitelistedCowOrder(
  params: CowOrderParams,
  owner: string,
  nowSec: number,
  options: { allowSecondaryBase?: boolean } = {},
): {
  sellToken: string;
  buyToken: string;
  receiver: string;
  sellAmount: bigint;
  buyAmount: bigint;
  validTo: number;
  appData: string;
  appDataHash: string;
} {
  if (!isAddress(owner) || /^0x0{40}$/i.test(owner)) throw new Error('无效的交易钱包地址');
  const ownerLower = lower(owner);
  if (!isAddress(params.sellToken) || !isAddress(params.buyToken)) {
    throw new Error('订单代币地址无效');
  }
  const sellLower = lower(params.sellToken);
  const buyLower = lower(params.buyToken);
  const isBuyApx = sellLower === USDC_LOWER && buyLower === APX_LOWER;
  const isSellApx = sellLower === APX_LOWER && buyLower === USDC_LOWER;
  const allowSecondary = options.allowSecondaryBase === true;
  const isBuyApy = allowSecondary && sellLower === USDC_LOWER && buyLower === APY_LOWER;
  const isSellApy = allowSecondary && sellLower === APY_LOWER && buyLower === USDC_LOWER;
  if (!isBuyApx && !isSellApx && !isBuyApy && !isSellApy) {
    throw new Error(
      allowSecondary
        ? '白名单拦截：仅允许以太坊主网 USDC <-> apxUSD 或 USDC <-> apyUSD 双向交易对'
        : '白名单拦截：仅允许以太坊主网 USDC <-> apxUSD 双向交易对',
    );
  }
  if (!isAddress(params.receiver) || lower(params.receiver) !== ownerLower) {
    throw new Error('白名单拦截：订单收款地址必须严格等于交易主体地址');
  }
  if (params.kind !== undefined && params.kind !== 'sell') {
    throw new Error('白名单拦截：仅允许 kind = sell 限价单');
  }
  if (params.partiallyFillable !== undefined && params.partiallyFillable !== false) {
    throw new Error('白名单拦截：仅允许 Fill-or-Kill（partiallyFillable = false）');
  }
  if (params.feeAmount !== undefined && params.feeAmount !== 0n) {
    throw new Error('白名单拦截：CoW 限价单 feeAmount 必须为 0');
  }
  if (params.sellTokenBalance !== undefined && params.sellTokenBalance !== 'erc20') {
    throw new Error('白名单拦截：仅允许 erc20 余额来源');
  }
  if (params.buyTokenBalance !== undefined && params.buyTokenBalance !== 'erc20') {
    throw new Error('白名单拦截：仅允许 erc20 余额接收');
  }
  if (typeof params.sellAmount !== 'bigint' || params.sellAmount <= 0n) {
    throw new Error('卖出数量必须为正整数');
  }
  if (typeof params.buyAmount !== 'bigint' || params.buyAmount <= 0n) {
    throw new Error('买入数量必须为正整数');
  }
  if (!Number.isSafeInteger(nowSec) || nowSec <= 0) {
    throw new Error('nowSec 必须为正安全整数');
  }
  if (!Number.isSafeInteger(params.validTo) || params.validTo <= 0 || params.validTo > 0xffffffff) {
    throw new Error('validTo 超出 uint32 范围');
  }
  const ttl = params.validTo - nowSec;
  if (ttl < COW_MIN_TTL_SEC || ttl > COW_MAX_TTL_SEC) {
    throw new Error(`白名单拦截：订单有效期 ${ttl} 秒超出允许范围（${COW_MIN_TTL_SEC}–${COW_MAX_TTL_SEC} 秒）`);
  }
  const appData = params.appData ?? COW_DEFAULT_APP_DATA;
  const computedHash = computeAppDataHash(appData);
  const appDataHash = params.appDataHash ? params.appDataHash.toLowerCase() : computedHash;
  if (appDataHash !== computedHash) {
    throw new Error('appDataHash 与 appData 原文摘要不一致');
  }
  return {
    sellToken: sellLower,
    buyToken: buyLower,
    receiver: ownerLower,
    sellAmount: params.sellAmount,
    buyAmount: params.buyAmount,
    validTo: params.validTo,
    appData,
    appDataHash,
  };
}

export function hashCowOrderStruct(order: {
  sellToken: string;
  buyToken: string;
  receiver: string;
  sellAmount: bigint;
  buyAmount: bigint;
  validTo: number;
  appDataHash: string;
}): Uint8Array {
  return keccak256(concatBytes(
    COW_ORDER_TYPEHASH,
    wordAddress(order.sellToken),
    wordAddress(order.buyToken),
    wordAddress(order.receiver),
    wordUint(order.sellAmount),
    wordUint(order.buyAmount),
    wordUint(BigInt(order.validTo)),
    wordBytes32(order.appDataHash),
    wordUint(0n),
    KIND_SELL_HASH,
    wordBool(false),
    BALANCE_ERC20_HASH,
    BALANCE_ERC20_HASH,
  ));
}

export function computeCowOrderDigest(structHash: Uint8Array): Uint8Array {
  return keccak256(concatBytes(Uint8Array.of(0x19, 0x01), COW_MAINNET_DOMAIN_SEPARATOR, structHash));
}

/** 构造 CoW Protocol 56 字节 orderUid = orderDigest(32) || owner(20) || validTo(uint32 BE, 4)。 */
export function packCowOrderUid(orderDigest: Uint8Array, owner: string, validTo: number): string {
  if (orderDigest.length !== 32) throw new Error('orderDigest 须为 32 字节');
  if (!isAddress(owner)) throw new Error('owner 地址无效');
  if (!Number.isSafeInteger(validTo) || validTo < 0 || validTo > 0xffffffff) {
    throw new Error('validTo 须为 uint32');
  }
  const validBuf = new Uint8Array(4);
  new DataView(validBuf.buffer).setUint32(0, validTo, false);
  return hexOf(concatBytes(orderDigest, bytesOf(lower(owner)), validBuf));
}

/** 校验并拆解 56 字节 orderUid。 */
export function unpackCowOrderUid(orderUid: string): { orderDigest: string; owner: string; validTo: number } {
  if (typeof orderUid !== 'string' || !/^0x[0-9a-fA-F]{112}$/.test(orderUid)) {
    throw new Error('无效的 CoW orderUid（须为 56 字节十六进制）');
  }
  const normalized = orderUid.toLowerCase();
  const bytes = bytesOf(normalized);
  const orderDigest = hexOf(bytes.subarray(0, 32));
  const owner = hexOf(bytes.subarray(32, 52));
  const validTo = new DataView(bytes.buffer, bytes.byteOffset + 52, 4).getUint32(0, false);
  return { orderDigest, owner, validTo };
}

/** 对通过白名单校验的 EOA CoW 限价单进行纯 TS EIP-712 签名并生成提交载荷。 */
export function signCowOrder(
  params: CowOrderParams,
  privateKey: string,
  nowSec = Math.floor(Date.now() / 1000),
): SignedCowOrder {
  const owner = lower(addressOf(privateKey));
  const checked = validateWhitelistedCowOrder(params, owner, nowSec);
  const structHash = hashCowOrderStruct(checked);
  const digest = computeCowOrderDigest(structHash);
  const signature = signDigest(digest, privateKey);
  const orderUid = packCowOrderUid(digest, owner, checked.validTo);
  return {
    owner,
    signer: owner,
    signingScheme: 'eip712',
    vaultEpoch: null,
    validFrom: null,
    orderStructHash: hexOf(structHash),
    orderDigest: hexOf(digest),
    orderUid,
    signature,
    payload: {
      sellToken: checked.sellToken,
      buyToken: checked.buyToken,
      receiver: checked.receiver,
      sellAmount: checked.sellAmount.toString(),
      buyAmount: checked.buyAmount.toString(),
      validTo: checked.validTo,
      appData: checked.appData,
      appDataHash: checked.appDataHash,
      feeAmount: '0',
      kind: 'sell',
      partiallyFillable: false,
      sellTokenBalance: 'erc20',
      buyTokenBalance: 'erc20',
      signingScheme: 'eip712',
      signature,
      from: owner,
    },
  };
}

/**
 * 为通用冷热分权 ERC-1271 金库（CowSignerVault v2）签发 CoW 限价单：
 * - from / receiver / orderUid.owner 均为金库合约地址；
 * - operator 私钥仅签署金库自定义域隔离的 VaultOrderApproval(orderDigest, epoch, validFrom)；
 * - 完整 signature = abi.encode(OrderData, epoch, validFrom, operatorSig)（608 字节），透传给金库 isValidSignature。
 */
export function signVaultCowOrder(
  params: CowOrderParams,
  options: {
    vaultAddress: string;
    operatorPrivateKey: string;
    orderEpoch: bigint;
    domainName: string;
    domainVersion: string;
    validFrom?: number;
    nowSec?: number;
    allowSecondaryBase?: boolean;
  },
): SignedCowOrder {
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  if (!isAddress(options.vaultAddress) || /^0x0{40}$/i.test(options.vaultAddress)) {
    throw new Error('无效的 Vault 金库合约地址');
  }
  const vault = lower(options.vaultAddress);
  const operator = lower(addressOf(options.operatorPrivateKey));
  if (operator === vault) {
    throw new Error('冷热分权拦截：操作员热钱包地址不能与金库地址相同');
  }
  if (typeof options.orderEpoch !== 'bigint' || options.orderEpoch <= 0n) {
    throw new Error('金库 orderEpoch 须为正整数');
  }
  const validFrom = options.validFrom ?? 0;
  if (!Number.isSafeInteger(validFrom) || validFrom < 0 || validFrom > 0xffffffff) {
    throw new Error('金库 validFrom 须为有效的 uint32 秒数');
  }
  const checked = validateWhitelistedCowOrder(params, vault, nowSec, {
    allowSecondaryBase: options.allowSecondaryBase === true,
  });
  if (validFrom > 0) {
    if (validFrom >= checked.validTo) {
      throw new Error('白名单拦截：validFrom 必须严格早于 validTo');
    }
    if (checked.validTo - validFrom > COW_MAX_TTL_SEC) {
      throw new Error(`白名单拦截：validTo - validFrom 超出允许范围（最大 ${COW_MAX_TTL_SEC} 秒）`);
    }
  }
  const structHash = hashCowOrderStruct(checked);
  const digest = computeCowOrderDigest(structHash);
  const digestHex = hexOf(digest);
  const orderUid = packCowOrderUid(digest, vault, checked.validTo);
  const operatorSig = signVaultOrderApproval(
    vault,
    digestHex,
    options.orderEpoch,
    options.operatorPrivateKey,
    options.domainName,
    options.domainVersion,
    ETH_MAINNET_CHAIN_ID,
    validFrom,
  );
  const signature = encodeVaultEip1271Signature({
    sellToken: checked.sellToken,
    buyToken: checked.buyToken,
    receiver: checked.receiver,
    sellAmount: checked.sellAmount,
    buyAmount: checked.buyAmount,
    validTo: checked.validTo,
    appData: checked.appDataHash,
  }, options.orderEpoch, operatorSig, validFrom);

  return {
    owner: vault,
    signer: operator,
    signingScheme: 'eip1271',
    vaultEpoch: options.orderEpoch,
    validFrom,
    orderStructHash: hexOf(structHash),
    orderDigest: digestHex,
    orderUid,
    signature,
    payload: {
      sellToken: checked.sellToken,
      buyToken: checked.buyToken,
      receiver: checked.receiver,
      sellAmount: checked.sellAmount.toString(),
      buyAmount: checked.buyAmount.toString(),
      validTo: checked.validTo,
      appData: checked.appData,
      appDataHash: checked.appDataHash,
      feeAmount: '0',
      kind: 'sell',
      partiallyFillable: false,
      sellTokenBalance: 'erc20',
      buyTokenBalance: 'erc20',
      signingScheme: 'eip1271',
      signature,
      from: vault,
    },
  };
}

/** 计算 CoW 批量链下撤单 OrderCancellations(bytes[] orderUids) 的 EIP-712 摘要。 */
export function computeCowCancellationsDigest(orderUids: readonly string[]): Uint8Array {
  const uidHashes = orderUids.map(uid => keccak256(bytesOf(uid.toLowerCase())));
  const arrayHash = keccak256(concatBytes(...uidHashes));
  const structHash = keccak256(concatBytes(COW_ORDER_CANCELLATIONS_TYPEHASH, arrayHash));
  return keccak256(concatBytes(Uint8Array.of(0x19, 0x01), COW_MAINNET_DOMAIN_SEPARATOR, structHash));
}

/** 签名 CoW 批量链下零 Gas 撤单载荷，严格核验所有 orderUid 均归属当前热钱包。 */
export function signCowCancellations(orderUids: readonly string[], privateKey: string): SignedCowCancellations {
  if (!Array.isArray(orderUids) || orderUids.length === 0) {
    throw new Error('撤单列表不能为空');
  }
  if (orderUids.length > COW_MAX_BATCH_CANCEL) {
    throw new Error(`单批撤单数量超过上限 ${COW_MAX_BATCH_CANCEL}`);
  }
  const owner = lower(addressOf(privateKey));
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const raw of orderUids) {
    const uid = raw.toLowerCase();
    const unpacked = unpackCowOrderUid(uid);
    if (unpacked.owner !== owner) {
      throw new Error('白名单拦截：撤单包含不属于当前热钱包的 orderUid');
    }
    if (!seen.has(uid)) {
      seen.add(uid);
      normalized.push(uid);
    }
  }
  const digest = computeCowCancellationsDigest(normalized);
  const signature = signDigest(digest, privateKey);
  return {
    owner,
    digest: hexOf(digest),
    signature,
    payload: {
      orderUids: normalized,
      signature,
      signingScheme: 'eip712',
    },
  };
}

/** 构造链上只读查询 GPv2Settlement.filledAmount(bytes orderUid) 的 calldata（CoW API 故障时的链上真相兜底）。 */
export function encodeCowFilledAmountCall(orderUid: string): string {
  unpackCowOrderUid(orderUid);
  return callData('filledAmount(bytes)', ['bytes'], [orderUid.toLowerCase()]).toLowerCase();
}

export const COW_INVALIDATED_FILLED_AMOUNT = (1n << 256n) - 1n;
