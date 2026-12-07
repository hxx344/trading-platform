// 通用无特征 ERC-1271 CoW 金库纯 ABI 编解码、EIP-712 域隔离签名与链上代码指纹计算（docs/apyx.md）。
// 公开仓库严禁内置任何部署字节码或业务合约源码：运行时仅依赖合约通用接口、自定义 EIP-712 域名与链上 expectedCodeHash 指纹校验。
import { keccak256, signDigest } from '../aster/eip712.ts';
import { AbiReader, bytesOf, concatBytes, hexOf, isAddress, isHex, lower, selector, type Hex } from '../mev/codec.ts';
import { APYX_CONTRACTS, ETH_MAINNET_CHAIN_ID } from './contracts.ts';

const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));

export const VAULT_MAX_USDC_APPROVAL = 10_000_000n * 1_000_000n;
export const VAULT_MAX_APX_APPROVAL = 10_000_000n * 10n ** 18n;
export const VAULT_MAX_INVALIDATE_BATCH = 50;

export const VAULT_MIN_PRICE_BOUND = 10_000_000n; // 0.10 (1e8)
export const VAULT_MAX_BUY_PRICE_BOUND = 105_000_000n; // 1.05 (1e8)
export const VAULT_MAX_SELL_PRICE_BOUND = 120_000_000n; // 1.20 (1e8)
export const VAULT_MIN_ORDER_DURATION_SEC = 60;
export const VAULT_MAX_ORDER_DURATION_SEC = 600;

export const ZERO_BYTES32 = '0x0000000000000000000000000000000000000000000000000000000000000000';
export const EMPTY_BYTECODE_HASH = '0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470';

export const VAULT_KIND_SELL = hexOf(keccak256(utf8('sell')));
export const VAULT_BALANCE_ERC20 = hexOf(keccak256(utf8('erc20')));

const EIP712_DOMAIN_TYPEHASH = keccak256(
  utf8('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
export const VAULT_ORDER_APPROVAL_TYPEHASH = keccak256(
  utf8('VaultOrderApproval(bytes32 orderDigest,uint256 epoch,uint32 validFrom)'),
);
/** 兼容旧版 v1 576 字节金库证书的历史孤儿单核验。 */
export const VAULT_V1_ORDER_APPROVAL_TYPEHASH = keccak256(
  utf8('VaultOrderApproval(bytes32 orderDigest,uint256 epoch)'),
);

export interface VaultDomainIdentity {
  domainName: string;
  domainVersion: string;
}

export interface VaultGuardConfig {
  /** 静态买单价格硬上限（1e8 标度，USDC/apxUSD，如 92_000_000n = 0.92）。 */
  maxBuyPrice: bigint;
  /** 静态卖单价格硬下限（1e8 标度，如 94_000_000n = 0.94；allowSellOrders=true 时须严格高于 maxBuyPrice）。 */
  minSellPrice: bigint;
  /** 订单最长有效时长（秒，60–600，默认 600）。 */
  maxOrderDuration: number;
  /** 是否允许签发卖单（baseToken -> quoteToken）。 */
  allowSellOrders: boolean;
}

export interface VaultOnchainState {
  owner: string;
  pendingOwner: string;
  operator: string;
  paused: boolean;
  orderEpoch: bigint;
  settlement: string;
  vaultRelayer: string;
  quoteToken: string;
  baseToken: string;
  quoteDecimals: number;
  baseDecimals: number;
  maxBuyPrice: bigint;
  minSellPrice: bigint;
  maxOrderDuration: number;
  allowSellOrders: boolean;
  domainSeparator: Hex;
  cowDomainSeparator: Hex;
}

export interface VaultCowOrderStruct {
  sellToken: string;
  buyToken: string;
  receiver: string;
  sellAmount: bigint;
  buyAmount: bigint;
  validTo: number;
  appData: string;
  feeAmount?: bigint;
  kind?: string;
  partiallyFillable?: boolean;
  sellTokenBalance?: string;
  buyTokenBalance?: string;
}

export const DEFAULT_VAULT_GUARD_CONFIG: VaultGuardConfig = {
  maxBuyPrice: 92_000_000n,
  minSellPrice: 94_000_000n,
  maxOrderDuration: 600,
  allowSellOrders: false,
};

export function isValidExpectedCodeHash(value: unknown): value is Hex {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) return false;
  const clean = value.toLowerCase();
  return clean !== ZERO_BYTES32 && clean !== EMPTY_BYTECODE_HASH;
}

export function isValidVaultDomainName(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 64 && !/[\x00-\x1f\x7f]/.test(trimmed);
}

export function isValidVaultDomainVersion(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 32 && !/[\x00-\x1f\x7f]/.test(trimmed);
}

export function computeRuntimeCodeHash(codeHex: string): Hex {
  if (typeof codeHex !== 'string' || !/^0x([0-9a-fA-F]{2})+$/.test(codeHex)) {
    throw new TypeError('无效的合约运行时字节码十六进制');
  }
  return hexOf(keccak256(bytesOf(codeHex.toLowerCase()))).toLowerCase();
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

function wordBytes32(hex: string): Uint8Array {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hex)) {
    throw new TypeError(`无效 bytes32：${String(hex)}`);
  }
  return bytesOf(hex.toLowerCase());
}

function wordBool(flag: boolean): Uint8Array {
  const out = new Uint8Array(32);
  out[31] = flag ? 1 : 0;
  return out;
}

function encodeDynamicBytes(hex: string): Uint8Array {
  if (!isHex(hex)) throw new TypeError('bytes 须为合法十六进制');
  const raw = bytesOf(hex.toLowerCase());
  const padLen = (32 - (raw.length % 32)) % 32;
  return concatBytes(wordUint(BigInt(raw.length)), raw, new Uint8Array(padLen));
}

function encodeDynamicBytesArray(items: readonly string[]): Uint8Array {
  const encodedItems = items.map(encodeDynamicBytes);
  let offset = encodedItems.length * 32;
  const offsets: Uint8Array[] = [];
  for (const part of encodedItems) {
    offsets.push(wordUint(BigInt(offset)));
    offset += part.length;
  }
  return concatBytes(wordUint(BigInt(encodedItems.length)), ...offsets, ...encodedItems);
}

function encodeGuardConfigTuple(cfg: VaultGuardConfig): Uint8Array {
  return concatBytes(
    wordUint(cfg.maxBuyPrice),
    wordUint(cfg.minSellPrice),
    wordUint(cfg.maxOrderDuration),
    wordBool(cfg.allowSellOrders),
  );
}

function requireZeroAddressFree(addr: string, label: string): string {
  if (!isAddress(addr)) throw new TypeError(`${label} 地址格式无效`);
  const normalized = lower(addr);
  if (/^0x0{40}$/.test(normalized)) throw new TypeError(`${label} 不能为零地址`);
  return normalized;
}

export function validateGuardConfig(cfg: VaultGuardConfig): VaultGuardConfig {
  if (cfg.maxBuyPrice < VAULT_MIN_PRICE_BOUND || cfg.maxBuyPrice > VAULT_MAX_BUY_PRICE_BOUND) {
    throw new RangeError('maxBuyPrice 须在 [0.10e8, 1.05e8] 范围内');
  }
  if (cfg.minSellPrice < VAULT_MIN_PRICE_BOUND || cfg.minSellPrice > VAULT_MAX_SELL_PRICE_BOUND) {
    throw new RangeError('minSellPrice 须在 [0.10e8, 1.20e8] 范围内');
  }
  if (
    !Number.isSafeInteger(cfg.maxOrderDuration) ||
    cfg.maxOrderDuration < VAULT_MIN_ORDER_DURATION_SEC ||
    cfg.maxOrderDuration > VAULT_MAX_ORDER_DURATION_SEC
  ) {
    throw new RangeError(`maxOrderDuration 须为 [${VAULT_MIN_ORDER_DURATION_SEC}, ${VAULT_MAX_ORDER_DURATION_SEC}] 整数秒`);
  }
  if (typeof cfg.allowSellOrders !== 'boolean') {
    throw new TypeError('allowSellOrders 须为布尔值');
  }
  if (cfg.allowSellOrders && cfg.minSellPrice <= cfg.maxBuyPrice) {
    throw new RangeError('开启卖单时须满足跨边价格隔离：minSellPrice 必须严格高于 maxBuyPrice');
  }
  return cfg;
}

/** 计算指定金库地址与自定义 EIP-712 域名的 Domain Separator（32 字节）。 */
export function computeVaultDomainSeparator(
  vaultAddress: string,
  domainName: string,
  domainVersion: string,
  chainId: bigint = ETH_MAINNET_CHAIN_ID,
): Uint8Array {
  const cleanVault = requireZeroAddressFree(vaultAddress, 'vault');
  if (!isValidVaultDomainName(domainName)) throw new TypeError('无效的金库 EIP-712 domainName');
  if (!isValidVaultDomainVersion(domainVersion)) throw new TypeError('无效的金库 EIP-712 domainVersion');
  return keccak256(concatBytes(
    EIP712_DOMAIN_TYPEHASH,
    keccak256(utf8(domainName.trim())),
    keccak256(utf8(domainVersion.trim())),
    wordUint(chainId),
    wordAddress(cleanVault),
  ));
}

function requireValidFrom(validFrom: number): number {
  if (!Number.isSafeInteger(validFrom) || validFrom < 0 || validFrom > 0xffffffff) {
    throw new RangeError('validFrom 须为有效的 uint32 整数秒（0 表示不启用）');
  }
  return validFrom;
}

/** 计算 CowSignerVault v2 VaultOrderApproval(bytes32 orderDigest,uint256 epoch,uint32 validFrom) 的 EIP-712 摘要。 */
export function computeVaultOrderApprovalDigest(
  vaultAddress: string,
  orderDigest: string,
  epoch: bigint,
  domainName: string,
  domainVersion: string,
  chainId: bigint = ETH_MAINNET_CHAIN_ID,
  validFrom = 0,
): Uint8Array {
  if (epoch < 0n) throw new RangeError('epoch 不能为负');
  requireValidFrom(validFrom);
  const domain = computeVaultDomainSeparator(vaultAddress, domainName, domainVersion, chainId);
  const structHash = keccak256(concatBytes(
    VAULT_ORDER_APPROVAL_TYPEHASH,
    wordBytes32(orderDigest),
    wordUint(epoch),
    wordUint(validFrom),
  ));
  return keccak256(concatBytes(Uint8Array.of(0x19, 0x01), domain, structHash));
}

/** 兼容旧版 v1 金库证书 VaultOrderApproval(bytes32 orderDigest,uint256 epoch) 的历史孤儿单摘要。 */
export function computeVaultV1OrderApprovalDigest(
  vaultAddress: string,
  orderDigest: string,
  epoch: bigint,
  domainName: string,
  domainVersion: string,
  chainId: bigint = ETH_MAINNET_CHAIN_ID,
): Uint8Array {
  if (epoch < 0n) throw new RangeError('epoch 不能为负');
  const domain = computeVaultDomainSeparator(vaultAddress, domainName, domainVersion, chainId);
  const structHash = keccak256(concatBytes(
    VAULT_V1_ORDER_APPROVAL_TYPEHASH,
    wordBytes32(orderDigest),
    wordUint(epoch),
  ));
  return keccak256(concatBytes(Uint8Array.of(0x19, 0x01), domain, structHash));
}

/** 用热钱包私钥签发 CowSignerVault v2 VaultOrderApproval EIP-712 授权（65 字节低 s 签名）。 */
export function signVaultOrderApproval(
  vaultAddress: string,
  orderDigest: string,
  epoch: bigint,
  privateKey: string,
  domainName: string,
  domainVersion: string,
  chainId: bigint = ETH_MAINNET_CHAIN_ID,
  validFrom = 0,
): Hex {
  return signDigest(
    computeVaultOrderApprovalDigest(vaultAddress, orderDigest, epoch, domainName, domainVersion, chainId, validFrom),
    privateKey,
  );
}

function encodeCowOrderTuple(order: VaultCowOrderStruct): Uint8Array {
  return concatBytes(
    wordAddress(order.sellToken),
    wordAddress(order.buyToken),
    wordAddress(order.receiver),
    wordUint(order.sellAmount),
    wordUint(order.buyAmount),
    wordUint(order.validTo),
    wordBytes32(order.appData),
    wordUint(order.feeAmount ?? 0n),
    wordBytes32(order.kind ?? VAULT_KIND_SELL),
    wordBool(order.partiallyFillable ?? false),
    wordBytes32(order.sellTokenBalance ?? VAULT_BALANCE_ERC20),
    wordBytes32(order.buyTokenBalance ?? VAULT_BALANCE_ERC20),
  );
}

/** 编码 CowSignerVault v2 证书（608 字节）：abi.encode(OrderData, uint256 epoch, uint32 validFrom, bytes operatorSig)。 */
export function encodeVaultEip1271Signature(
  order: VaultCowOrderStruct,
  epoch: bigint,
  operatorSig: string,
  validFrom = 0,
): Hex {
  if (epoch < 0n) throw new RangeError('epoch 不能为负');
  requireValidFrom(validFrom);
  const encodedSig = encodeDynamicBytes(operatorSig);
  const headOffset = 15n * 32n; // 12 words (OrderData) + 1 word (epoch) + 1 word (validFrom) + 1 word (bytes offset 0x1e0)
  return hexOf(concatBytes(
    encodeCowOrderTuple(order),
    wordUint(epoch),
    wordUint(validFrom),
    wordUint(headOffset),
    encodedSig,
  ));
}

/** 编码旧版 v1 金库证书（576 字节）：仅用于历史孤儿单兼容核验。 */
export function encodeVaultV1Eip1271Signature(
  order: VaultCowOrderStruct,
  epoch: bigint,
  operatorSig: string,
): Hex {
  if (epoch < 0n) throw new RangeError('epoch 不能为负');
  const encodedSig = encodeDynamicBytes(operatorSig);
  const headOffset = 14n * 32n;
  return hexOf(concatBytes(
    encodeCowOrderTuple(order),
    wordUint(epoch),
    wordUint(headOffset),
    encodedSig,
  ));
}

// ---- Owner / Operator 通用金库 Calldata 编码器 ----

export function encodeApproveRelayerCall(
  token: 'USDC' | 'apxUSD',
  expectedAllowanceRaw: bigint,
  amountRaw: bigint,
): Hex {
  const tokenAddress = token === 'USDC' ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd;
  const cap = token === 'USDC' ? VAULT_MAX_USDC_APPROVAL : VAULT_MAX_APX_APPROVAL;
  if (expectedAllowanceRaw < 0n || expectedAllowanceRaw >= 1n << 256n) {
    throw new RangeError(`${token} 预期当前授权额度须为有效 uint256`);
  }
  if (amountRaw < 0n || amountRaw > cap) {
    throw new RangeError(`${token} 授权额度须介于 0 与 ${cap.toString()} 之间`);
  }
  return (selector('approveRelayer(address,uint256,uint256)') + hexOf(concatBytes(
    wordAddress(tokenAddress),
    wordUint(expectedAllowanceRaw),
    wordUint(amountRaw),
  )).slice(2)).toLowerCase();
}

export function encodeRevokeRelayerApprovalsCall(): Hex {
  return selector('revokeRelayerApprovals()').toLowerCase();
}

export function encodeSetOperatorCall(newOperator: string): Hex {
  if (!isAddress(newOperator)) throw new TypeError('newOperator 地址无效');
  return (selector('setOperator(address)') + hexOf(wordAddress(newOperator)).slice(2)).toLowerCase();
}

export function encodeSetGuardConfigCall(config: VaultGuardConfig): Hex {
  const checked = validateGuardConfig(config);
  const sig = 'setGuardConfig((uint256,uint256,uint16,bool))';
  return (selector(sig) + hexOf(encodeGuardConfigTuple(checked)).slice(2)).toLowerCase();
}

export function encodePauseCall(): Hex {
  return selector('pause()').toLowerCase();
}

export function encodeUnpauseCall(): Hex {
  return selector('unpause()').toLowerCase();
}

export function encodeEmergencyPauseCall(): Hex {
  return selector('emergencyPause()').toLowerCase();
}

export function encodeBumpOrderEpochCall(): Hex {
  return selector('bumpOrderEpoch()').toLowerCase();
}

export function encodeInvalidateOrderCall(orderUid: string): Hex {
  if (typeof orderUid !== 'string' || !/^0x[0-9a-fA-F]{112}$/.test(orderUid)) {
    throw new TypeError('orderUid 须为 56 字节十六进制');
  }
  return (selector('invalidateOrder(bytes)') + hexOf(concatBytes(
    wordUint(32n),
    encodeDynamicBytes(orderUid),
  )).slice(2)).toLowerCase();
}

export function encodeInvalidateOrdersCall(orderUids: readonly string[]): Hex {
  if (!Array.isArray(orderUids) || orderUids.length === 0) {
    throw new RangeError('orderUids 不能为空');
  }
  if (orderUids.length > VAULT_MAX_INVALIDATE_BATCH) {
    throw new RangeError(`单批作废订单数量不能超过 ${VAULT_MAX_INVALIDATE_BATCH}`);
  }
  for (const uid of orderUids) {
    if (typeof uid !== 'string' || !/^0x[0-9a-fA-F]{112}$/.test(uid)) {
      throw new TypeError('orderUid 须为 56 字节十六进制');
    }
  }
  return (selector('invalidateOrders(bytes[])') + hexOf(concatBytes(
    wordUint(32n),
    encodeDynamicBytesArray(orderUids),
  )).slice(2)).toLowerCase();
}

export function encodeTransferOwnershipCall(newOwner: string): Hex {
  const clean = requireZeroAddressFree(newOwner, 'newOwner');
  return (selector('transferOwnership(address)') + hexOf(wordAddress(clean)).slice(2)).toLowerCase();
}

export function encodeCancelOwnershipTransferCall(): Hex {
  return selector('cancelOwnershipTransfer()').toLowerCase();
}

export function encodeAcceptOwnershipCall(): Hex {
  return selector('acceptOwnership()').toLowerCase();
}

export function encodeWithdrawTokenCall(tokenAddress: string, to: string, amountRaw: bigint): Hex {
  const cleanToken = requireZeroAddressFree(tokenAddress, 'token');
  const cleanTo = requireZeroAddressFree(to, 'to');
  if (amountRaw <= 0n) throw new RangeError('提币数量必须为正整数');
  return (selector('withdrawToken(address,address,uint256)') + hexOf(concatBytes(
    wordAddress(cleanToken),
    wordAddress(cleanTo),
    wordUint(amountRaw),
  )).slice(2)).toLowerCase();
}

export function encodeRescueErc20Call(tokenAddress: string, to: string): Hex {
  const cleanToken = requireZeroAddressFree(tokenAddress, 'token');
  const cleanTo = requireZeroAddressFree(to, 'to');
  return (selector('rescueERC20(address,address)') + hexOf(concatBytes(
    wordAddress(cleanToken),
    wordAddress(cleanTo),
  )).slice(2)).toLowerCase();
}

export function encodeWithdrawEthCall(to: string, amountWei: bigint): Hex {
  const cleanTo = requireZeroAddressFree(to, 'to');
  if (amountWei <= 0n) throw new RangeError('提取 ETH 数量必须为正整数');
  return (selector('withdrawETH(address,uint256)') + hexOf(concatBytes(
    wordAddress(cleanTo),
    wordUint(amountWei),
  )).slice(2)).toLowerCase();
}

export function encodeGetStateCall(): Hex {
  return selector('getState()').toLowerCase();
}

export function encodeIsValidSignatureCall(orderDigest: string, signatureHex: string): Hex {
  return (selector('isValidSignature(bytes32,bytes)') + hexOf(concatBytes(
    wordBytes32(orderDigest),
    wordUint(64n),
    encodeDynamicBytes(signatureHex),
  )).slice(2)).toLowerCase();
}

/** 解码通用金库 getState() 返回的 17 项定长结构体（精确 544 字节）。 */
export function decodeVaultState(retHex: string): VaultOnchainState {
  if (typeof retHex !== 'string' || !/^0x[0-9a-fA-F]{1088}$/.test(retHex)) {
    throw new Error('金库 getState() 返回 ABI 长度无效（须为精确 544 字节）');
  }
  const normalized = retHex.toLowerCase();
  const rawBytes = bytesOf(normalized);
  const reader = new AbiReader(normalized);
  const readBool = (wordIndex: number): boolean => {
    const v = reader.uint(wordIndex * 32);
    if (v !== 0n && v !== 1n) throw new RangeError('金库 getState() 布尔字段值无效');
    return v === 1n;
  };
  const readUintBounded = (wordIndex: number, maxVal: bigint, label: string): number => {
    const v = reader.uint(wordIndex * 32);
    if (v > maxVal) throw new RangeError(`金库 getState() ${label} 超出边界`);
    return Number(v);
  };
  const readBytes32 = (wordIndex: number): Hex => {
    const start = wordIndex * 32;
    return hexOf(rawBytes.subarray(start, start + 32)).toLowerCase();
  };
  return {
    owner: reader.address(0 * 32),
    pendingOwner: reader.address(1 * 32),
    operator: reader.address(2 * 32),
    paused: readBool(3),
    orderEpoch: reader.uint(4 * 32),
    settlement: reader.address(5 * 32),
    vaultRelayer: reader.address(6 * 32),
    quoteToken: reader.address(7 * 32),
    baseToken: reader.address(8 * 32),
    quoteDecimals: readUintBounded(9, 255n, 'quoteDecimals'),
    baseDecimals: readUintBounded(10, 255n, 'baseDecimals'),
    maxBuyPrice: reader.uint(11 * 32),
    minSellPrice: reader.uint(12 * 32),
    maxOrderDuration: readUintBounded(13, 65_535n, 'maxOrderDuration'),
    allowSellOrders: readBool(14),
    domainSeparator: readBytes32(15),
    cowDomainSeparator: readBytes32(16),
  };
}
