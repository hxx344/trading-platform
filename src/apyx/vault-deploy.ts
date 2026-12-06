// ApyxCowVault 部署编码、Owner/Operator 调用 calldata 构造、EIP-712 金库鉴权签名与状态解码（docs/apyx.md）。
// 全程纯编码与本地签名计算，不联网、不落盘，运行时零外部依赖；test/apyx-vault-contract.test.ts 对照 ethers 与真实 EVM 字节码逐字节验证。
import { keccak256, signDigest } from '../aster/eip712.ts';
import { AbiReader, bytesOf, concatBytes, hexOf, isAddress, isHex, lower, selector, type Hex } from '../mev/codec.ts';
import { APYX_CONTRACTS, ETH_MAINNET_CHAIN_ID, VAULT_LEGACY_RUNTIME_HASH } from './contracts.ts';
import { VAULT_CREATION_CODE, VAULT_RUNTIME_CODE, VAULT_SOURCE_SHA256 } from './vault-artifact.ts';

const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));

export const VAULT_EIP712_NAME = 'ApyxCowVault';
export const VAULT_EIP712_VERSION = '1';

const VAULT_LEGACY_RUNTIME_BYTES = 15_133;

export function vaultDeploymentDigest(data: string): Hex {
  return hexOf(keccak256(bytesOf(data)));
}

export function classifyVaultRuntime(code: string): 'current' | 'legacy' | 'unknown' {
  if (code.length === VAULT_RUNTIME_CODE.length && lower(code) === VAULT_RUNTIME_CODE) return 'current';
  if (code.length === 2 + 2 * VAULT_LEGACY_RUNTIME_BYTES && isHex(code)
    && hexOf(keccak256(bytesOf(code))) === VAULT_LEGACY_RUNTIME_HASH) return 'legacy';
  return 'unknown';
}

export const VAULT_MAX_USDC_APPROVAL = 10_000_000n * 1_000_000n;
export const VAULT_MAX_APX_APPROVAL = 10_000_000n * 10n ** 18n;
export const VAULT_MAX_INVALIDATE_BATCH = 50;

export const VAULT_MIN_ORACLE_PRICE_BOUND = 10_000_000n; // 0.10 (1e8)
export const VAULT_MAX_ORACLE_PRICE_BOUND = 105_000_000n; // 1.05 (1e8)
export const VAULT_MAX_SELL_PRICE_BOUND = 120_000_000n; // 1.20 (1e8)
export const VAULT_MIN_STALENESS_SEC = 3_600;
export const VAULT_MAX_STALENESS_SEC = 14 * 86_400; // 1,209,600s
export const VAULT_MIN_ORDER_DURATION_SEC = 60;
export const VAULT_MAX_ORDER_DURATION_SEC = 600;
export const VAULT_MAX_BUY_DISCOUNT_BPS = 9_500;
export const VAULT_MAX_SELL_CR_RATIO_BPS = 10_500;

export const VAULT_KIND_SELL = hexOf(keccak256(utf8('sell')));
export const VAULT_BALANCE_ERC20 = hexOf(keccak256(utf8('erc20')));

const EIP712_DOMAIN_TYPEHASH = keccak256(
  utf8('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
);
export const VAULT_ORDER_APPROVAL_TYPEHASH = keccak256(
  utf8('VaultOrderApproval(bytes32 orderDigest,uint256 epoch)'),
);

const VAULT_NAME_HASH = keccak256(utf8(VAULT_EIP712_NAME));
const VAULT_VERSION_HASH = keccak256(utf8(VAULT_EIP712_VERSION));

export const VAULT_REASON_LABELS: Record<number, string> = {
  0: 'OK',
  1: 'WRONG_CHAIN',
  2: 'PAUSED',
  3: 'INVALIDATED_ORDER',
  4: 'OPERATOR_UNSET',
  5: 'MALFORMED_SIGNATURE',
  6: 'EPOCH_MISMATCH',
  7: 'DIGEST_MISMATCH',
  8: 'BAD_SIGNATURE',
  9: 'WRONG_SIGNER',
  10: 'BAD_RECEIVER',
  11: 'BAD_TOKENS',
  12: 'BAD_FEE_OR_KIND',
  13: 'BAD_PARTIAL_OR_BALANCE',
  14: 'BAD_VALID_TO',
  15: 'AMOUNT_BOUNDS',
  16: 'SELL_DISABLED',
  17: 'ORACLE_INVALID',
  18: 'ORACLE_STALE',
  19: 'ORACLE_BOUNDS',
  20: 'PRICE_OUT_OF_BOUNDS',
};

export interface VaultGuardConfig {
  /** Chainlink Capped CR 允许下限（1e8 标度，如 80_000_000n = 0.80）。 */
  minOracleCr: bigint;
  /** Chainlink Capped CR 允许上限（1e8 标度，如 100_000_000n = 1.00）。 */
  maxOracleCr: bigint;
  /** 预言机极端陈旧上限（秒，3600–1209600，默认 604800 = 7 天以覆盖周末与美股长假）。 */
  maxOracleStaleSec: number;
  /** Owner 硬顶：最高允许买价（1e8 标度，USDC/apxUSD，如 92_000_000n = 0.92）。 */
  ownerMaxBuyPrice: bigint;
  /** 买单相对 Capped CR 最小折价（bps，0–9500，默认 800 = 8.0%）。 */
  minBuyDiscountBps: number;
  /** 订单最长有效时长（秒，60–600，默认 600）。 */
  maxOrderDuration: number;
  /** 是否允许签发卖单（apxUSD -> USDC）。 */
  allowSellOrders: boolean;
  /** Owner 硬底：最低允许卖价（1e8 标度，默认 94_000_000n = 0.94；allowSellOrders=true 时须严格高于 ownerMaxBuyPrice）。 */
  ownerMinSellPrice: bigint;
  /** 卖单相对 Capped CR 最低比例（bps，0–10500，0 表示仅用 ownerMinSellPrice）。 */
  minSellCrRatioBps: number;
}

export interface VaultOnchainState {
  owner: string;
  pendingOwner: string;
  operator: string;
  paused: boolean;
  orderEpoch: bigint;
  minOracleCr: bigint;
  maxOracleCr: bigint;
  maxOracleStaleSec: number;
  ownerMaxBuyPrice: bigint;
  minBuyDiscountBps: number;
  maxOrderDuration: number;
  allowSellOrders: boolean;
  ownerMinSellPrice: bigint;
  minSellCrRatioBps: number;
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
  minOracleCr: 80_000_000n,
  maxOracleCr: 100_000_000n,
  maxOracleStaleSec: 7 * 86_400, // 604,800s (7 days)
  ownerMaxBuyPrice: 92_000_000n,
  minBuyDiscountBps: 800,
  maxOrderDuration: 600,
  allowSellOrders: false,
  ownerMinSellPrice: 94_000_000n,
  minSellCrRatioBps: 9_500,
};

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
    wordUint(cfg.minOracleCr),
    wordUint(cfg.maxOracleCr),
    wordUint(cfg.maxOracleStaleSec),
    wordUint(cfg.ownerMaxBuyPrice),
    wordUint(cfg.minBuyDiscountBps),
    wordUint(cfg.maxOrderDuration),
    wordBool(cfg.allowSellOrders),
    wordUint(cfg.ownerMinSellPrice),
    wordUint(cfg.minSellCrRatioBps),
  );
}

function requireZeroAddressFree(addr: string, label: string): string {
  if (!isAddress(addr)) throw new TypeError(`${label} 地址格式无效`);
  const normalized = lower(addr);
  if (/^0x0{40}$/.test(normalized)) throw new TypeError(`${label} 不能为零地址`);
  return normalized;
}

export function validateGuardConfig(cfg: VaultGuardConfig): VaultGuardConfig {
  if (
    cfg.minOracleCr < VAULT_MIN_ORACLE_PRICE_BOUND ||
    cfg.maxOracleCr > VAULT_MAX_ORACLE_PRICE_BOUND ||
    cfg.minOracleCr > cfg.maxOracleCr
  ) {
    throw new RangeError('预言机 CR 上下限超出安全区间 [0.10e8, 1.05e8] 或 min > max');
  }
  if (
    !Number.isSafeInteger(cfg.maxOracleStaleSec) ||
    cfg.maxOracleStaleSec < VAULT_MIN_STALENESS_SEC ||
    cfg.maxOracleStaleSec > VAULT_MAX_STALENESS_SEC
  ) {
    throw new RangeError(`maxOracleStaleSec 须为 [${VAULT_MIN_STALENESS_SEC}, ${VAULT_MAX_STALENESS_SEC}] 整数秒`);
  }
  if (cfg.ownerMaxBuyPrice < VAULT_MIN_ORACLE_PRICE_BOUND || cfg.ownerMaxBuyPrice > VAULT_MAX_ORACLE_PRICE_BOUND) {
    throw new RangeError('ownerMaxBuyPrice 须在 [0.10e8, 1.05e8] 范围内');
  }
  if (!Number.isSafeInteger(cfg.minBuyDiscountBps) || cfg.minBuyDiscountBps < 0 || cfg.minBuyDiscountBps > VAULT_MAX_BUY_DISCOUNT_BPS) {
    throw new RangeError(`minBuyDiscountBps 须为 [0, ${VAULT_MAX_BUY_DISCOUNT_BPS}] 整数 bps`);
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
  if (cfg.ownerMinSellPrice < VAULT_MIN_ORACLE_PRICE_BOUND || cfg.ownerMinSellPrice > VAULT_MAX_SELL_PRICE_BOUND) {
    throw new RangeError('ownerMinSellPrice 须在 [0.10e8, 1.20e8] 范围内');
  }
  if (!Number.isSafeInteger(cfg.minSellCrRatioBps) || cfg.minSellCrRatioBps < 0 || cfg.minSellCrRatioBps > VAULT_MAX_SELL_CR_RATIO_BPS) {
    throw new RangeError(`minSellCrRatioBps 须为 [0, ${VAULT_MAX_SELL_CR_RATIO_BPS}] 整数 bps`);
  }
  if (cfg.allowSellOrders) {
    if (cfg.ownerMinSellPrice <= cfg.ownerMaxBuyPrice) {
      throw new RangeError('开启卖单时须满足跨边价格隔离：ownerMinSellPrice 必须严格高于 ownerMaxBuyPrice');
    }
    if (cfg.minSellCrRatioBps > 0 && cfg.minSellCrRatioBps <= 10_000 - cfg.minBuyDiscountBps) {
      throw new RangeError('开启卖单且启用 CR 比例下限时，minSellCrRatioBps 必须严格大于 10000 - minBuyDiscountBps');
    }
  }
  return cfg;
}

/** 新旧金库使用相同的静态构造参数。operator 为零地址时暂不启用热钱包。 */
export function encodeVaultConstructorArgs(
  owner: string,
  operator: string,
  config: VaultGuardConfig,
): Hex {
  const cleanOwner = requireZeroAddressFree(owner, 'owner');
  if (!isAddress(operator)) throw new TypeError('operator 地址格式无效');
  const cleanOp = lower(operator);
  if (cleanOwner === cleanOp) {
    throw new TypeError('冷热分权拦截：owner 与 operator 不能是同一个地址');
  }
  const checkedCfg = validateGuardConfig(config);
  const args = concatBytes(
    wordAddress(cleanOwner),
    wordAddress(cleanOp),
    encodeGuardConfigTuple(checkedCfg),
  );
  return hexOf(args);
}

/** 构造本版 ApyxCowVault 的部署交易 data（to=null, value=0）。 */
export function encodeVaultDeploymentData(
  owner: string,
  operator: string,
  config: VaultGuardConfig = DEFAULT_VAULT_GUARD_CONFIG,
): Hex {
  return VAULT_CREATION_CODE + encodeVaultConstructorArgs(owner, operator, config).slice(2);
}

/** 计算指定金库地址与链号的 EIP-712 Domain Separator（32 字节）。 */
export function computeVaultDomainSeparator(
  vaultAddress: string,
  chainId: bigint = ETH_MAINNET_CHAIN_ID,
): Uint8Array {
  const cleanVault = requireZeroAddressFree(vaultAddress, 'vault');
  return keccak256(concatBytes(
    EIP712_DOMAIN_TYPEHASH,
    VAULT_NAME_HASH,
    VAULT_VERSION_HASH,
    wordUint(chainId),
    wordAddress(cleanVault),
  ));
}

/** 计算金库 VaultOrderApproval(bytes32 orderDigest,uint256 epoch) 的 EIP-712 摘要。 */
export function computeVaultOrderApprovalDigest(
  vaultAddress: string,
  orderDigest: string,
  epoch: bigint,
  chainId: bigint = ETH_MAINNET_CHAIN_ID,
): Uint8Array {
  if (epoch < 0n) throw new RangeError('epoch 不能为负');
  const domain = computeVaultDomainSeparator(vaultAddress, chainId);
  const structHash = keccak256(concatBytes(
    VAULT_ORDER_APPROVAL_TYPEHASH,
    wordBytes32(orderDigest),
    wordUint(epoch),
  ));
  return keccak256(concatBytes(Uint8Array.of(0x19, 0x01), domain, structHash));
}

/** 用热钱包私钥签发金库 VaultOrderApproval EIP-712 授权（65 字节低 s 签名）。 */
export function signVaultOrderApproval(
  vaultAddress: string,
  orderDigest: string,
  epoch: bigint,
  privateKey: string,
  chainId: bigint = ETH_MAINNET_CHAIN_ID,
): Hex {
  return signDigest(computeVaultOrderApprovalDigest(vaultAddress, orderDigest, epoch, chainId), privateKey);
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

/** 编码传入 CoW POST /api/v1/orders 与 ApyxCowVault.isValidSignature 的完整 signature 字节。 */
export function encodeVaultEip1271Signature(
  order: VaultCowOrderStruct,
  epoch: bigint,
  operatorSig: string,
): Hex {
  if (epoch < 0n) throw new RangeError('epoch 不能为负');
  const encodedSig = encodeDynamicBytes(operatorSig);
  const headOffset = 14n * 32n; // 12 words (GPv2OrderData) + 1 word (epoch) + 1 word (bytes offset)
  return hexOf(concatBytes(
    encodeCowOrderTuple(order),
    wordUint(epoch),
    wordUint(headOffset),
    encodedSig,
  ));
}

// ---- Owner / Operator 交易 Calldata 编码器 ----

export function encodeApproveRelayerCall(token: 'USDC' | 'apxUSD', expectedAllowance: bigint, amountRaw: bigint): Hex {
  if (token !== 'USDC' && token !== 'apxUSD') throw new TypeError('授权代币须为 USDC 或 apxUSD');
  const tokenAddress = token === 'USDC' ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd;
  const cap = token === 'USDC' ? VAULT_MAX_USDC_APPROVAL : VAULT_MAX_APX_APPROVAL;
  if (amountRaw < 0n || amountRaw > cap) {
    throw new RangeError(`${token} 授权额度须介于 0 与 ${cap.toString()} 之间`);
  }
  return (selector('approveRelayer(address,uint256,uint256)') + hexOf(concatBytes(
    wordAddress(tokenAddress),
    wordUint(expectedAllowance),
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
  const sig = 'setGuardConfig((uint256,uint256,uint256,uint256,uint16,uint16,bool,uint256,uint16))';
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

export function encodeInvalidateCowOrderCall(orderUid: string): Hex {
  if (typeof orderUid !== 'string' || !/^0x[0-9a-fA-F]{112}$/.test(orderUid)) {
    throw new TypeError('orderUid 须为 56 字节十六进制');
  }
  return (selector('invalidateCowOrder(bytes)') + hexOf(concatBytes(
    wordUint(32n),
    encodeDynamicBytes(orderUid),
  )).slice(2)).toLowerCase();
}

export function encodeInvalidateCowOrdersCall(orderUids: readonly string[]): Hex {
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
  return (selector('invalidateCowOrders(bytes[])') + hexOf(concatBytes(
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

// ---- 只读调用编码与状态解码 ----

export function encodeIsValidSignatureCall(orderDigest: string, signatureHex: string): Hex {
  return (selector('isValidSignature(bytes32,bytes)') + hexOf(concatBytes(
    wordBytes32(orderDigest),
    wordUint(64n),
    encodeDynamicBytes(signatureHex),
  )).slice(2)).toLowerCase();
}

export function encodeInspectOrderCall(orderDigest: string, signatureHex: string): Hex {
  return (selector('inspectOrder(bytes32,bytes)') + hexOf(concatBytes(
    wordBytes32(orderDigest),
    wordUint(64n),
    encodeDynamicBytes(signatureHex),
  )).slice(2)).toLowerCase();
}

export function encodeGetVaultStateCall(): Hex {
  return selector('getVaultState()').toLowerCase();
}

export function encodeGetGuardConfigCall(): Hex {
  return selector('getGuardConfig()').toLowerCase();
}

export function decodeVaultState(returnHex: string): VaultOnchainState {
  if (!isHex(returnHex)) throw new Error('getVaultState 返回非十六进制');
  const reader = new AbiReader(returnHex);
  if (reader.length !== 14 * 32) {
    throw new Error(`getVaultState 应返回 14 个 ABI 字，实际为 ${reader.length} 字节`);
  }
  const wordAt = (idx: number) => reader.uint(idx * 32);
  const boolAt = (idx: number) => {
    const word = wordAt(idx);
    if (word > 1n) throw new Error('getVaultState 返回无效的 ABI 布尔值');
    return word === 1n;
  };
  const guards = validateGuardConfig({
    minOracleCr: wordAt(5),
    maxOracleCr: wordAt(6),
    maxOracleStaleSec: Number(wordAt(7)),
    ownerMaxBuyPrice: wordAt(8),
    minBuyDiscountBps: Number(wordAt(9)),
    maxOrderDuration: Number(wordAt(10)),
    allowSellOrders: boolAt(11),
    ownerMinSellPrice: wordAt(12),
    minSellCrRatioBps: Number(wordAt(13)),
  });
  return {
    owner: reader.address(0),
    pendingOwner: reader.address(32),
    operator: reader.address(64),
    paused: boolAt(3),
    orderEpoch: wordAt(4),
    ...guards,
  };
}

export { VAULT_LEGACY_RUNTIME_HASH, VAULT_SOURCE_SHA256 };
