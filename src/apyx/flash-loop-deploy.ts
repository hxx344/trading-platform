// ApyxFlashLoopVault 部署编码、Owner/Operator 全量 calldata 编码器与链上状态/仓位解码器（R3，零外部运行时依赖）。
// 全程纯编码与离线校验，不联网、不落盘；test/apyx-flash-loop-contract.test.ts 对照 ethers 与真实 EVM 字节码逐字节验证。
import { bytesOf, concatBytes, hexOf, isAddress, isHex, lower, selector, type Hex } from '../mev/codec.ts';
import { APYX_CONTRACTS, ETH_MAINNET_CHAIN_ID } from './contracts.ts';
import {
  FLASH_LOOP_ABI,
  FLASH_LOOP_CREATION_CODE,
  FLASH_LOOP_IMMUTABLE_OFFSETS,
  FLASH_LOOP_IMMUTABLE_REFERENCES,
  FLASH_LOOP_RUNTIME_CODE,
  FLASH_LOOP_SOURCE_SHA256,
} from './flash-loop-artifact.ts';

export const FLASH_LOOP_CONTRACTS = {
  chainId: ETH_MAINNET_CHAIN_ID,
  usdc: APYX_CONTRACTS.usdc,
  apxUsd: APYX_CONTRACTS.apxUsd,
  apyUsd: APYX_CONTRACTS.apyUsd,
  unlockReceipt: '0x9bf51F33955EC70f87C4b5C49441815589043237',
  crOracle: APYX_CONTRACTS.crOracle,
  morpho: APYX_CONTRACTS.morphoBlue,
  morphoOracle: '0xff1487BDa8049a536F912e41E27B82a8A3845862',
  morphoIrm: '0x870aC11D48B15DB9a138Cf899d20F13F79Ba00BC',
  morphoLltv: 860_000_000_000_000_000n,
  morphoMarketId: '0x9c28c8fa039a8df548a7f27adf062d751b0f2e9b9131931810535543adb23291',
  curveApxUsdc: APYX_CONTRACTS.curveApxUsdc,
  curveApyApx: APYX_CONTRACTS.curveApyApx,
  paraswapV62: '0x6A000F20005980200259B80c5102003040001068',
  pendleV4: '0x888888888889758F76e7103c6CbF23ABbF58F946',
} as const;

export const FLASH_LOOP_ROUTER_DIRECT_AUTO = 0 as const;
export const FLASH_LOOP_ROUTER_PARASWAP = 1 as const;
export const FLASH_LOOP_ROUTER_PENDLE = 2 as const;

export type FlashLoopRouterCode =
  | typeof FLASH_LOOP_ROUTER_DIRECT_AUTO
  | typeof FLASH_LOOP_ROUTER_PARASWAP
  | typeof FLASH_LOOP_ROUTER_PENDLE;

export type FlashLoopRouterName = 'direct' | 'paraswap' | 'pendle';

export const FLASH_LOOP_GUARD_BOUNDS = {
  minOracleCrMin: 10_000_000n, // 0.10e8
  minOracleCrMax: 105_000_000n, // 1.05e8
  maxOracleCrMax: 105_000_000n, // 1.05e8
  maxOracleStaleSecMin: 3_600, // 1 hour
  maxOracleStaleSecMax: 14 * 86_400, // 14 days (1,209,600s)
  ownerMaxBuyPriceMin: 10_000_000n, // 0.10e8
  ownerMaxBuyPriceMax: 105_000_000n, // 1.05e8
  minBuyDiscountBpsMin: 0,
  minBuyDiscountBpsMax: 9_500,
  ownerMaxLtvBpsMin: 1_000,
  ownerMaxLtvBpsMax: 8_200,
  ownerMaxTotalDebtUsdcMin: 0n,
  ownerMaxTotalDebtUsdcMax: 10_000_000n * 1_000_000n,
  maxEquityPerTxUsdcMin: 0n,
  maxEquityPerTxUsdcMax: 10_000_000n * 1_000_000n,
  ownerMinSellPriceMin: 10_000_000n, // 0.10e8
  ownerMinSellPriceMax: 120_000_000n, // 1.20e8
  minSellCrRatioBpsMin: 0,
  minSellCrRatioBpsMax: 10_500,
  maxEquityTopUpPerTxUsdcMin: 0n,
  maxEquityTopUpPerTxUsdcMax: 10_000_000n * 1_000_000n,
  maxVaultRateMin: 10n ** 18n,
  maxVaultRateMax: 5n * 10n ** 18n,
} as const;

export interface FlashLoopGuardConfig {
  /** Chainlink Capped CR 允许下限（1e8 标度，[0.10e8, 1.05e8]，默认 70_000_000n）。 */
  minOracleCr: bigint;
  /** Chainlink Capped CR 允许上限（1e8 标度，[minOracleCr, 1.05e8]，默认 100_000_000n）。 */
  maxOracleCr: bigint;
  /** 预言机陈旧上限（秒，[3600, 1209600]，默认 604800 = 7 天）。 */
  maxOracleStaleSec: number;
  /** Owner 最高买价硬顶（折算 apxUSD 等效单价 1e8，[0.10e8, 1.05e8]，默认 92_000_000n）。 */
  ownerMaxBuyPrice: bigint;
  /** 开仓相对 Capped CR 最小折价（bps，[0, 9500]，默认 800）。 */
  minBuyDiscountBps: number;
  /** 全仓与单笔边际 LTV 硬顶（bps，[1000, 8200]，严格低于 86% LLTV，默认 6800）。 */
  ownerMaxLtvBps: number;
  /** 全仓总借款 USDC 硬顶（6 位小数，[0, 10_000_000e6]，默认 50_000e6）。 */
  ownerMaxTotalDebtUsdc: bigint;
  /** 单笔开仓最多动用金库自有 USDC 本金（6 位小数，[0, 10_000_000e6]，默认 20_000e6）。 */
  maxEquityPerTxUsdc: bigint;
  /** 是否允许 operator 触发 executeDeLoop 平仓（默认 true）。 */
  allowOperatorDeLoop: boolean;
  /** Owner 最低卖价硬底（折算 apxUSD 等效单价 1e8，[0.10e8, 1.20e8]，默认 94_000_000n）。 */
  ownerMinSellPrice: bigint;
  /** 平仓相对 Capped CR 最低卖价比例（bps，[0, 10500]，0 表示仅按 ownerMinSellPrice，默认 9400）。 */
  minSellCrRatioBps: number;
  /** 单笔平仓允许动用金库自有 USDC 补足还债缺口上限（6 位小数，[0, 10_000_000e6]，默认 2_000e6）。 */
  maxEquityTopUpPerTxUsdc: bigint;
  /** 是否启用硬编码 ParaSwap V6.2 路由器（默认 true）。 */
  allowParaswapRouter: boolean;
  /** 是否启用硬编码 Pendle V4 路由器（默认 true）。 */
  allowPendleRouter: boolean;
  /** apyUSD.convertToAssets(1e18) 允许上限（18 位小数，[1e18, 5e18]，默认 3e18）。 */
  maxVaultRate: bigint;
}

export interface FlashLoopVaultOnchainState extends FlashLoopGuardConfig {
  owner: string;
  pendingOwner: string;
  operator: string;
  paused: boolean;
}

export interface FlashLoopPositionOnchainState {
  collateralApy: bigint;
  borrowShares: bigint;
  debtUsdc: bigint;
  oraclePrice: bigint;
  vaultRate: bigint;
  cr: bigint;
  crValid: boolean;
  ltvBps: bigint;
  healthFactor1e4: bigint;
  usdcBalance: bigint;
  apyBalance: bigint;
  apxBalance: bigint;
  morphoAvailableUsdc: bigint;
}

export interface ExecuteFlashLoopParams {
  equityUsdc: bigint;
  flashAmountUsdc: bigint;
  minApyOut: bigint;
  routerMode: FlashLoopRouterCode | FlashLoopRouterName;
  routerData?: Hex;
  deadlineBlock: bigint;
}

export interface ExecuteDeLoopParams {
  repayShares: bigint;
  withdrawCollateralApy: bigint;
  minUsdcOut: bigint;
  routerMode: FlashLoopRouterCode | FlashLoopRouterName;
  routerData?: Hex;
  deadlineBlock: bigint;
}

export const DEFAULT_FLASH_LOOP_GUARD_CONFIG: FlashLoopGuardConfig = {
  minOracleCr: 70_000_000n,
  maxOracleCr: 100_000_000n,
  maxOracleStaleSec: 7 * 86_400, // 604,800s
  ownerMaxBuyPrice: 92_000_000n,
  minBuyDiscountBps: 800,
  ownerMaxLtvBps: 6_800,
  ownerMaxTotalDebtUsdc: 50_000n * 1_000_000n,
  maxEquityPerTxUsdc: 20_000n * 1_000_000n,
  allowOperatorDeLoop: true,
  ownerMinSellPrice: 94_000_000n,
  minSellCrRatioBps: 9_400,
  maxEquityTopUpPerTxUsdc: 2_000n * 1_000_000n,
  allowParaswapRouter: true,
  allowPendleRouter: true,
  maxVaultRate: 3n * 10n ** 18n,
};

const GUARD_CONFIG_TUPLE_SIG =
  '(uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,bool,uint256,uint16,uint256,bool,bool,uint256)';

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

function wordBool(flag: boolean): Uint8Array {
  if (typeof flag !== 'boolean') throw new TypeError('布尔字段类型无效');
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

function requireZeroAddressFree(addr: string, label: string): string {
  if (!isAddress(addr)) throw new TypeError(`${label} 地址格式无效`);
  const normalized = lower(addr);
  if (/^0x0{40}$/.test(normalized)) throw new TypeError(`${label} 不能为零地址`);
  return normalized;
}

function requireBigInt(value: unknown, label: string): bigint {
  if (typeof value !== 'bigint') throw new TypeError(`${label} 须为 bigint`);
  return value;
}

export function normalizeFlashLoopRouterMode(
  mode: FlashLoopRouterCode | FlashLoopRouterName,
): FlashLoopRouterCode {
  if (mode === 0 || mode === 'direct') return FLASH_LOOP_ROUTER_DIRECT_AUTO;
  if (mode === 1 || mode === 'paraswap') return FLASH_LOOP_ROUTER_PARASWAP;
  if (mode === 2 || mode === 'pendle') return FLASH_LOOP_ROUTER_PENDLE;
  throw new RangeError(`无效路由器模式：${String(mode)}`);
}

function encodeGuardConfigTuple(cfg: FlashLoopGuardConfig): Uint8Array {
  return concatBytes(
    wordUint(cfg.minOracleCr),
    wordUint(cfg.maxOracleCr),
    wordUint(cfg.maxOracleStaleSec),
    wordUint(cfg.ownerMaxBuyPrice),
    wordUint(cfg.minBuyDiscountBps),
    wordUint(cfg.ownerMaxLtvBps),
    wordUint(cfg.ownerMaxTotalDebtUsdc),
    wordUint(cfg.maxEquityPerTxUsdc),
    wordBool(cfg.allowOperatorDeLoop),
    wordUint(cfg.ownerMinSellPrice),
    wordUint(cfg.minSellCrRatioBps),
    wordUint(cfg.maxEquityTopUpPerTxUsdc),
    wordBool(cfg.allowParaswapRouter),
    wordBool(cfg.allowPendleRouter),
    wordUint(cfg.maxVaultRate),
  );
}

export function validateFlashLoopGuardConfig(cfg: FlashLoopGuardConfig): FlashLoopGuardConfig {
  const b = FLASH_LOOP_GUARD_BOUNDS;
  requireBigInt(cfg.minOracleCr, 'minOracleCr');
  requireBigInt(cfg.maxOracleCr, 'maxOracleCr');
  requireBigInt(cfg.ownerMaxBuyPrice, 'ownerMaxBuyPrice');
  requireBigInt(cfg.ownerMaxTotalDebtUsdc, 'ownerMaxTotalDebtUsdc');
  requireBigInt(cfg.maxEquityPerTxUsdc, 'maxEquityPerTxUsdc');
  requireBigInt(cfg.ownerMinSellPrice, 'ownerMinSellPrice');
  requireBigInt(cfg.maxEquityTopUpPerTxUsdc, 'maxEquityTopUpPerTxUsdc');
  requireBigInt(cfg.maxVaultRate, 'maxVaultRate');

  if (cfg.minOracleCr < b.minOracleCrMin || cfg.maxOracleCr > b.maxOracleCrMax || cfg.minOracleCr > cfg.maxOracleCr) {
    throw new RangeError('预言机 CR 上下限超出 [0.10e8, 1.05e8] 或 min > max');
  }
  if (
    !Number.isSafeInteger(cfg.maxOracleStaleSec) ||
    cfg.maxOracleStaleSec < b.maxOracleStaleSecMin ||
    cfg.maxOracleStaleSec > b.maxOracleStaleSecMax
  ) {
    throw new RangeError(`maxOracleStaleSec 须为 [${b.maxOracleStaleSecMin}, ${b.maxOracleStaleSecMax}] 整数秒`);
  }
  if (cfg.ownerMaxBuyPrice < b.ownerMaxBuyPriceMin || cfg.ownerMaxBuyPrice > b.ownerMaxBuyPriceMax) {
    throw new RangeError('ownerMaxBuyPrice 须在 [0.10e8, 1.05e8] 范围内');
  }
  if (
    !Number.isSafeInteger(cfg.minBuyDiscountBps) ||
    cfg.minBuyDiscountBps < b.minBuyDiscountBpsMin ||
    cfg.minBuyDiscountBps > b.minBuyDiscountBpsMax
  ) {
    throw new RangeError(`minBuyDiscountBps 须为 [${b.minBuyDiscountBpsMin}, ${b.minBuyDiscountBpsMax}] 整数 bps`);
  }
  if (
    !Number.isSafeInteger(cfg.ownerMaxLtvBps) ||
    cfg.ownerMaxLtvBps < b.ownerMaxLtvBpsMin ||
    cfg.ownerMaxLtvBps > b.ownerMaxLtvBpsMax
  ) {
    throw new RangeError(`ownerMaxLtvBps 须为 [${b.ownerMaxLtvBpsMin}, ${b.ownerMaxLtvBpsMax}] 整数 bps`);
  }
  if (
    cfg.ownerMaxTotalDebtUsdc < b.ownerMaxTotalDebtUsdcMin ||
    cfg.ownerMaxTotalDebtUsdc > b.ownerMaxTotalDebtUsdcMax
  ) {
    throw new RangeError('ownerMaxTotalDebtUsdc 超出 [0, 10_000_000e6] 范围');
  }
  if (cfg.maxEquityPerTxUsdc < b.maxEquityPerTxUsdcMin || cfg.maxEquityPerTxUsdc > b.maxEquityPerTxUsdcMax) {
    throw new RangeError('maxEquityPerTxUsdc 超出 [0, 10_000_000e6] 范围');
  }
  if (typeof cfg.allowOperatorDeLoop !== 'boolean') {
    throw new TypeError('allowOperatorDeLoop 须为布尔值');
  }
  if (cfg.ownerMinSellPrice < b.ownerMinSellPriceMin || cfg.ownerMinSellPrice > b.ownerMinSellPriceMax) {
    throw new RangeError('ownerMinSellPrice 须在 [0.10e8, 1.20e8] 范围内');
  }
  if (
    !Number.isSafeInteger(cfg.minSellCrRatioBps) ||
    cfg.minSellCrRatioBps < b.minSellCrRatioBpsMin ||
    cfg.minSellCrRatioBps > b.minSellCrRatioBpsMax
  ) {
    throw new RangeError(`minSellCrRatioBps 须为 [${b.minSellCrRatioBpsMin}, ${b.minSellCrRatioBpsMax}] 整数 bps`);
  }
  if (
    cfg.maxEquityTopUpPerTxUsdc < b.maxEquityTopUpPerTxUsdcMin ||
    cfg.maxEquityTopUpPerTxUsdc > b.maxEquityTopUpPerTxUsdcMax
  ) {
    throw new RangeError('maxEquityTopUpPerTxUsdc 超出 [0, 10_000_000e6] 范围');
  }
  if (typeof cfg.allowParaswapRouter !== 'boolean' || typeof cfg.allowPendleRouter !== 'boolean') {
    throw new TypeError('路由器启停开关须为布尔值');
  }
  if (cfg.maxVaultRate < b.maxVaultRateMin || cfg.maxVaultRate > b.maxVaultRateMax) {
    throw new RangeError('maxVaultRate 须在 [1e18, 5e18] 范围内');
  }
  if (cfg.allowOperatorDeLoop) {
    if (cfg.ownerMinSellPrice <= cfg.ownerMaxBuyPrice) {
      throw new RangeError('开启热钱包平仓时须满足跨边隔离：ownerMinSellPrice 必须严格高于 ownerMaxBuyPrice');
    }
    if (cfg.minSellCrRatioBps > 0 && cfg.minSellCrRatioBps <= 10_000 - cfg.minBuyDiscountBps) {
      throw new RangeError('开启热钱包平仓且启用 CR 比例下限时，minSellCrRatioBps 必须严格大于 10000 - minBuyDiscountBps');
    }
  }
  return cfg;
}

/** 构造 ApyxFlashLoopVault 部署交易 data（冷钱包发 to=null, value=0）。operator 允许传入零地址（暂不启用热钱包）。 */
export function encodeFlashLoopDeployData(
  owner: string,
  operator: string,
  config: FlashLoopGuardConfig = DEFAULT_FLASH_LOOP_GUARD_CONFIG,
): Hex {
  const cleanOwner = requireZeroAddressFree(owner, 'owner');
  if (!isAddress(operator)) throw new TypeError('operator 地址格式无效');
  const cleanOp = lower(operator);
  if (cleanOwner === cleanOp) {
    throw new TypeError('冷热分权拦截：owner 与 operator 不能是同一个地址');
  }
  const checkedCfg = validateFlashLoopGuardConfig(config);
  const args = concatBytes(wordAddress(cleanOwner), wordAddress(cleanOp), encodeGuardConfigTuple(checkedCfg));
  return (FLASH_LOOP_CREATION_CODE + hexOf(args).slice(2)).toLowerCase();
}

function validateRouterDataForMode(code: FlashLoopRouterCode, routerData: Hex): Hex {
  if (!isHex(routerData)) throw new TypeError('routerData 须为合法十六进制');
  const normalized = routerData.toLowerCase();
  if (code === FLASH_LOOP_ROUTER_DIRECT_AUTO) {
    if (normalized !== '0x') throw new RangeError('direct 兜底路由的 routerData 必须为 0x');
  } else if (bytesOf(normalized).length < 4) {
    throw new RangeError('外部聚合路由的 routerData 至少须包含 4 字节函数选择器');
  }
  return normalized;
}

function encodeLoopSixArgCall(
  signature: string,
  arg0: bigint,
  arg1: bigint,
  arg2: bigint,
  routerMode: FlashLoopRouterCode | FlashLoopRouterName,
  routerData: Hex | undefined,
  deadlineBlock: bigint,
): Hex {
  const code = normalizeFlashLoopRouterMode(routerMode);
  const dataHex = validateRouterDataForMode(code, routerData ?? '0x');
  if (deadlineBlock < 0n) throw new RangeError('deadlineBlock 不能为负');
  const headOffset = 6n * 32n;
  return (
    selector(signature) +
    hexOf(
      concatBytes(
        wordUint(arg0),
        wordUint(arg1),
        wordUint(arg2),
        wordUint(code),
        wordUint(headOffset),
        wordUint(deadlineBlock),
        encodeDynamicBytes(dataHex),
      ),
    ).slice(2)
  ).toLowerCase();
}

// ---- Operator / Owner 交易 Calldata 编码器 ----

export function encodeExecuteFlashLoopCall(params: ExecuteFlashLoopParams): Hex {
  if (params.equityUsdc < 0n || params.flashAmountUsdc < 0n) {
    throw new RangeError('equityUsdc 与 flashAmountUsdc 不能为负');
  }
  if (params.equityUsdc + params.flashAmountUsdc === 0n) {
    throw new RangeError('总投入 USDC 不能为 0');
  }
  if (params.minApyOut <= 0n) {
    throw new RangeError('minApyOut 必须为正整数');
  }
  return encodeLoopSixArgCall(
    'executeFlashLoop(uint256,uint256,uint256,uint8,bytes,uint256)',
    params.equityUsdc,
    params.flashAmountUsdc,
    params.minApyOut,
    params.routerMode,
    params.routerData,
    params.deadlineBlock,
  );
}

export function encodeExecuteDeLoopCall(params: ExecuteDeLoopParams): Hex {
  if (params.repayShares < 0n) throw new RangeError('repayShares 不能为负');
  if (params.withdrawCollateralApy <= 0n) throw new RangeError('withdrawCollateralApy 必须为正整数');
  if (params.minUsdcOut <= 0n) throw new RangeError('minUsdcOut 必须为正整数');
  return encodeLoopSixArgCall(
    'executeDeLoop(uint256,uint256,uint256,uint8,bytes,uint256)',
    params.repayShares,
    params.withdrawCollateralApy,
    params.minUsdcOut,
    params.routerMode,
    params.routerData,
    params.deadlineBlock,
  );
}

export function encodeOwnerDeLoopCall(params: ExecuteDeLoopParams): Hex {
  if (params.repayShares < 0n) throw new RangeError('repayShares 不能为负');
  if (params.withdrawCollateralApy <= 0n) throw new RangeError('withdrawCollateralApy 必须为正整数');
  if (params.minUsdcOut < 0n) throw new RangeError('minUsdcOut 不能为负');
  return encodeLoopSixArgCall(
    'ownerDeLoop(uint256,uint256,uint256,uint8,bytes,uint256)',
    params.repayShares,
    params.withdrawCollateralApy,
    params.minUsdcOut,
    params.routerMode,
    params.routerData,
    params.deadlineBlock,
  );
}

export function encodeOwnerRepayCall(assets: bigint, shares: bigint): Hex {
  if (assets < 0n || shares < 0n) throw new RangeError('assets 与 shares 不能为负');
  if ((assets === 0n) === (shares === 0n)) {
    throw new RangeError('assets 与 shares 必须且仅能指定其中一个为正整数');
  }
  return (
    selector('ownerRepay(uint256,uint256)') +
    hexOf(concatBytes(wordUint(assets), wordUint(shares))).slice(2)
  ).toLowerCase();
}

export function encodeOwnerWithdrawCollateralCall(assets: bigint, to: string): Hex {
  const cleanTo = requireZeroAddressFree(to, 'to');
  if (assets <= 0n) throw new RangeError('提取抵押品数量必须为正整数');
  return (
    selector('ownerWithdrawCollateral(uint256,address)') +
    hexOf(concatBytes(wordUint(assets), wordAddress(cleanTo))).slice(2)
  ).toLowerCase();
}

export function encodeOwnerStartUnlockCall(apyShares: bigint): Hex {
  if (apyShares <= 0n) throw new RangeError('解锁 apyUSD 份额必须为正整数');
  return (selector('ownerStartUnlock(uint256)') + hexOf(wordUint(apyShares)).slice(2)).toLowerCase();
}

export function encodeOwnerClaimUnlockCall(tokenId: bigint, receiver: string): Hex {
  const cleanReceiver = requireZeroAddressFree(receiver, 'receiver');
  if (tokenId < 0n) throw new RangeError('tokenId 不能为负');
  return (
    selector('ownerClaimUnlock(uint256,address)') +
    hexOf(concatBytes(wordUint(tokenId), wordAddress(cleanReceiver))).slice(2)
  ).toLowerCase();
}

export function encodeSetGuardConfigCall(config: FlashLoopGuardConfig): Hex {
  const checked = validateFlashLoopGuardConfig(config);
  return (
    selector(`setGuardConfig(${GUARD_CONFIG_TUPLE_SIG})`) +
    hexOf(encodeGuardConfigTuple(checked)).slice(2)
  ).toLowerCase();
}

export function encodeSetRouterEnabledCall(allowParaswap: boolean, allowPendle: boolean): Hex {
  return (
    selector('setRouterEnabled(bool,bool)') +
    hexOf(concatBytes(wordBool(allowParaswap), wordBool(allowPendle))).slice(2)
  ).toLowerCase();
}

export function encodeSetOperatorCall(newOperator: string): Hex {
  if (!isAddress(newOperator)) throw new TypeError('newOperator 地址无效');
  return (selector('setOperator(address)') + hexOf(wordAddress(newOperator)).slice(2)).toLowerCase();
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

export function encodeWithdrawTokenCall(tokenAddress: string, to: string, amountRaw: bigint): Hex {
  const cleanToken = requireZeroAddressFree(tokenAddress, 'token');
  const cleanTo = requireZeroAddressFree(to, 'to');
  if (amountRaw <= 0n) throw new RangeError('提币数量必须为正整数');
  return (
    selector('withdrawToken(address,address,uint256)') +
    hexOf(concatBytes(wordAddress(cleanToken), wordAddress(cleanTo), wordUint(amountRaw))).slice(2)
  ).toLowerCase();
}

export function encodeRescueErc20Call(tokenAddress: string, to: string): Hex {
  const cleanToken = requireZeroAddressFree(tokenAddress, 'token');
  const cleanTo = requireZeroAddressFree(to, 'to');
  return (
    selector('rescueERC20(address,address)') +
    hexOf(concatBytes(wordAddress(cleanToken), wordAddress(cleanTo))).slice(2)
  ).toLowerCase();
}

export function encodeWithdrawEthCall(to: string, amountWei: bigint): Hex {
  const cleanTo = requireZeroAddressFree(to, 'to');
  if (amountWei <= 0n) throw new RangeError('提取 ETH 数量必须为正整数');
  return (
    selector('withdrawETH(address,uint256)') +
    hexOf(concatBytes(wordAddress(cleanTo), wordUint(amountWei))).slice(2)
  ).toLowerCase();
}

export function encodeTransferOwnershipCall(newOwner: string): Hex {
  const clean = requireZeroAddressFree(newOwner, 'newOwner');
  return (selector('transferOwnership(address)') + hexOf(wordAddress(clean)).slice(2)).toLowerCase();
}

export function encodeAcceptOwnershipCall(): Hex {
  return selector('acceptOwnership()').toLowerCase();
}

export function encodeCancelOwnershipTransferCall(): Hex {
  return selector('cancelOwnershipTransfer()').toLowerCase();
}

// ---- 只读视图编码与解码 ----

export function encodeGetVaultStateCall(): Hex {
  return selector('getVaultState()').toLowerCase();
}

export function encodeGetPositionStateCall(): Hex {
  return selector('getPositionState()').toLowerCase();
}

export function encodeGetGuardConfigCall(): Hex {
  return selector('getGuardConfig()').toLowerCase();
}

export function decodeFlashLoopVaultState(returnHex: string): FlashLoopVaultOnchainState {
  if (!isHex(returnHex)) throw new Error('getVaultState 返回非十六进制');
  const bytes = bytesOf(returnHex.toLowerCase());
  if (bytes.length < 19 * 32) {
    throw new Error(`getVaultState 返回长度不足（${bytes.length} 字节）`);
  }
  const wordAt = (idx: number): bigint => {
    const start = idx * 32;
    return BigInt('0x' + Buffer.from(bytes.subarray(start, start + 32)).toString('hex'));
  };
  const addrAt = (idx: number): string => {
    const start = idx * 32;
    return '0x' + Buffer.from(bytes.subarray(start + 12, start + 32)).toString('hex');
  };
  return {
    owner: addrAt(0),
    pendingOwner: addrAt(1),
    operator: addrAt(2),
    paused: wordAt(3) !== 0n,
    minOracleCr: wordAt(4),
    maxOracleCr: wordAt(5),
    maxOracleStaleSec: Number(wordAt(6)),
    ownerMaxBuyPrice: wordAt(7),
    minBuyDiscountBps: Number(wordAt(8)),
    ownerMaxLtvBps: Number(wordAt(9)),
    ownerMaxTotalDebtUsdc: wordAt(10),
    maxEquityPerTxUsdc: wordAt(11),
    allowOperatorDeLoop: wordAt(12) !== 0n,
    ownerMinSellPrice: wordAt(13),
    minSellCrRatioBps: Number(wordAt(14)),
    maxEquityTopUpPerTxUsdc: wordAt(15),
    allowParaswapRouter: wordAt(16) !== 0n,
    allowPendleRouter: wordAt(17) !== 0n,
    maxVaultRate: wordAt(18),
  };
}

export function decodeFlashLoopPositionState(returnHex: string): FlashLoopPositionOnchainState {
  if (!isHex(returnHex)) throw new Error('getPositionState 返回非十六进制');
  const bytes = bytesOf(returnHex.toLowerCase());
  if (bytes.length < 13 * 32) {
    throw new Error(`getPositionState 返回长度不足（${bytes.length} 字节）`);
  }
  const wordAt = (idx: number): bigint => {
    const start = idx * 32;
    return BigInt('0x' + Buffer.from(bytes.subarray(start, start + 32)).toString('hex'));
  };
  return {
    collateralApy: wordAt(0),
    borrowShares: wordAt(1),
    debtUsdc: wordAt(2),
    oraclePrice: wordAt(3),
    vaultRate: wordAt(4),
    cr: wordAt(5),
    crValid: wordAt(6) !== 0n,
    ltvBps: wordAt(7),
    healthFactor1e4: wordAt(8),
    usdcBalance: wordAt(9),
    apyBalance: wordAt(10),
    apxBalance: wordAt(11),
    morphoAvailableUsdc: wordAt(12),
  };
}

export {
  FLASH_LOOP_ABI,
  FLASH_LOOP_CREATION_CODE,
  FLASH_LOOP_IMMUTABLE_OFFSETS,
  FLASH_LOOP_IMMUTABLE_REFERENCES,
  FLASH_LOOP_RUNTIME_CODE,
  FLASH_LOOP_SOURCE_SHA256,
};
