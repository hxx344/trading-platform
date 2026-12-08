// 通用无特征 MorphoLoopVault v2、PoolSwapAdapter 与 Curve Router NG 纯 ABI 编解码、11 项静态护栏校验与链上事件解析（R3，零外部运行时依赖）。
// 公开仓库严禁内置任何部署字节码或业务合约源码：运行时仅依赖合约通用接口与 expectedCodeHash 指纹校验。
import { keccak256 } from '../aster/eip712.ts';
import { AbiReader, bytesOf, concatBytes, hexOf, isAddress, isHex, lower, selector, type Hex } from '../mev/codec.ts';
import { APYX_CONTRACTS, APYX_DECIMALS, ETH_MAINNET_CHAIN_ID } from './contracts.ts';
import { FLASH_LOOP_CONTRACTS, FLASH_LOOP_MARKETS, MORPHO_APY_USDC_LLTV_18, type FlashLoopMarketKey } from './flash-loop-types.ts';
import {
  EMPTY_BYTECODE_HASH,
  ZERO_BYTES32,
  computeRuntimeCodeHash,
  isValidExpectedCodeHash,
} from './vault-codec.ts';

const utf8 = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, 'utf8'));

export const MORPHO_LOOP_PRICE_SCALE = 100_000_000n; // 1e8 标度（loanToken / collateralToken）
export const MORPHO_LOOP_MAX_PRICE_BOUND = 10n ** 18n;
export const MORPHO_LOOP_WAD = 10n ** 18n;
export const MORPHO_LOOP_MIN_LTV_BPS = 1_000;
export const MORPHO_LOOP_MAX_LTV_BPS = 9_999;
/** 当 emergencyMinSellPrice < minSellPrice 时，emergencyLtvBps 至少高于 maxLtvBps 的滞回隔离带（200 bps，防 12 秒计息刷血 P0）。 */
export const MORPHO_LOOP_MIN_EMERGENCY_LTV_GAP_BPS = 200;
export const MORPHO_LOOP_MAX_AMOUNT_CAP = (1n << 128n) - 1n;
export const MORPHO_LOOP_MAX_BRIBE_WEI = (1n << 96n) - 1n;
export const MORPHO_LOOP_UINT256_MAX = (1n << 256n) - 1n;

export const MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR = selector('NotAuthorized()').toLowerCase();
export const MORPHO_LOOP_BUDGET_CHANGED_SELECTOR = selector('BudgetChanged(uint256,uint256)').toLowerCase();
export const MORPHO_LOOP_BRIBE_LIMIT_EXCEEDED_SELECTOR = selector('BribeLimitExceeded()').toLowerCase();
export const MORPHO_LOOP_POSITION_ADJUSTED_TOPIC = hexOf(
  keccak256(utf8('PositionAdjusted(address,uint8,address,uint256,uint256)')),
).toLowerCase();
export const MORPHO_LOOP_EQUITY_BUDGET_UPDATED_TOPIC = hexOf(
  keccak256(utf8('EquityBudgetUpdated(uint256,uint256)')),
).toLowerCase();
export const MORPHO_LOOP_BRIBE_PAID_TOPIC = hexOf(
  keccak256(utf8('BribePaid(address,uint256)')),
).toLowerCase();

const POOL_SWAP_STEP_TUPLE_SIG = '(uint8,address,address,address,int128,int128,uint256)';
const POOL_SWAP_BRANCH_TUPLE_SIG = `(uint256,${POOL_SWAP_STEP_TUPLE_SIG}[])`;
export const POOL_SWAP_ADAPTER_SWAP_SIG = `swap(address,address,uint256,uint256,${POOL_SWAP_STEP_TUPLE_SIG}[])`;
export const POOL_SWAP_ADAPTER_SPLIT_SIG = `swapSplit(address,address,uint256,uint256,${POOL_SWAP_BRANCH_TUPLE_SIG}[])`;
export const POOL_SWAP_ADAPTER_SWAP_SELECTOR = selector(POOL_SWAP_ADAPTER_SWAP_SIG).toLowerCase(); // 0xca644cbb
export const POOL_SWAP_ADAPTER_SPLIT_SELECTOR = selector(POOL_SWAP_ADAPTER_SPLIT_SIG).toLowerCase(); // 0x096deee6
export const CURVE_ROUTER_NG_EXCHANGE_SIG = 'exchange(address[11],uint256[5][5],uint256,uint256,address[5],address)';
export const CURVE_ROUTER_NG_EXCHANGE_SELECTOR = selector(CURVE_ROUTER_NG_EXCHANGE_SIG).toLowerCase();

export interface MorphoMarketParams {
  loanToken: string;
  collateralToken: string;
  oracle: string;
  irm: string;
  lltv: bigint;
}

/** 当前 Apyx apyUSD / USDC Morpho Blue 市场标准参数（来自链下配置，绝不硬编码进合约字节码）。 */
export const APYX_MORPHO_MARKET_PARAMS: MorphoMarketParams = {
  loanToken: lower(APYX_CONTRACTS.usdc),
  collateralToken: lower(APYX_CONTRACTS.apyUsd),
  oracle: lower(FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle),
  irm: lower(FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm),
  lltv: MORPHO_APY_USDC_LLTV_18,
};

/** Apyx apyUSD / apxUSD Morpho Blue 零 STRC 风险池标准参数（已在主网 idToMarketParams 实证）。 */
export const APYX_MORPHO_APY_APX_MARKET_PARAMS: MorphoMarketParams = {
  loanToken: lower(APYX_CONTRACTS.apxUsd),
  collateralToken: lower(APYX_CONTRACTS.apyUsd),
  oracle: lower(FLASH_LOOP_CONTRACTS.morphoApyApxOracle),
  irm: lower(FLASH_LOOP_CONTRACTS.morphoApyApxIrm),
  lltv: MORPHO_APY_USDC_LLTV_18,
};

/** 通用 MorphoLoopVault v2 11 项静态护栏（价格均为 1e8 标度 loanToken / collateralToken）。 */
export interface FlashLoopGuardConfig {
  maxBuyPrice: bigint;
  minSellPrice: bigint;
  /** 紧急降杠杆最低卖价（仅当 beforeDebt > maxBorrow(emergencyLtvBps) 且严格降债降 LTV 时激活，须 1 <= emergencyMinSellPrice <= minSellPrice）。 */
  emergencyMinSellPrice: bigint;
  maxLtvBps: number;
  /** 独立紧急降杠杆触发阈值（bps）：当 emergencyMinSellPrice < minSellPrice 时须 >= maxLtvBps + 200 且 < lltv；当两者相等时允许 0 或 [maxLtvBps, lltv)。 */
  emergencyLtvBps: number;
  maxTotalDebt: bigint;
  /** 单笔新增债务（flashAmountLoan）上限（[0..uint128.max]）。 */
  maxDebtIncreasePerTx: bigint;
  /** 单笔自有本金上限（== 0 时全面禁止 executeFlashLoop，含 equityLoan == 0）。 */
  maxEquityPerTx: bigint;
  maxEquityTopUpPerTx: bigint;
  /** 单笔 Operator 自身 ETH msg.value 条件贿赂硬上限（[0..uint96.max]，默认 0 关闭，严禁动用金库本金）。 */
  maxBribeWei: bigint;
  allowOperatorDeLoop: boolean;
}

/** 对应 MorphoLoopVault v2 getState() 23 个固定 32 字节字（精确 736 字节）。 */
export interface FlashLoopVaultOnchainState extends FlashLoopGuardConfig {
  owner: string;
  pendingOwner: string;
  operator: string;
  paused: boolean;
  morpho: string;
  marketId: Hex;
  loanToken: string;
  collateralToken: string;
  loanDecimals: number;
  collateralDecimals: number;
  lltv: bigint;
  /** 冷钱包按需充值的累计可用自有本金预算（部署/setMarket 后初始为 0，由冷钱包 setRemainingEquityBudget / addEquityBudget 充值）。 */
  remainingEquityBudget: bigint;
}

/** 对应 MorphoLoopVault.getPositionState() 9 个固定 32 字节字（精确 288 字节）。 */
export interface FlashLoopPositionOnchainState {
  collateral: bigint;
  borrowShares: bigint;
  debt: bigint;
  oraclePrice: bigint;
  ltvBps: bigint;
  healthFactor1e4: bigint;
  loanBalance: bigint;
  collateralBalance: bigint;
  morphoAvailableLoan: bigint;
}

export interface ExecuteFlashLoopParams {
  equityLoan: bigint;
  flashAmountLoan: bigint;
  minColOut: bigint;
  router: string;
  routerData: Hex;
  deadlineBlock: bigint;
}

export interface ExecuteDeLoopParams {
  repayShares: bigint;
  withdrawCollateral: bigint;
  minLoanOut: bigint;
  router: string;
  routerData: Hex;
  deadlineBlock: bigint;
}

export interface OperatorRepayParams {
  repayAssets: bigint;
  repayShares: bigint;
  maxAssetsIn: bigint;
}

export interface PositionAdjustedEvent {
  caller: string;
  /** 1=flashLoop, 2=deLoop, 3=ownerDeLoop, 4=ownerRepay, 5=operatorRepay */
  actionType: 1 | 2 | 3 | 4 | 5;
  router: string;
  amount0: bigint;
  amount1: bigint;
}

export interface PoolSwapAdapterStep {
  /** 1=Curve exchange(int128,int128,uint256,uint256), 2=exchange(uint256,...), 3=ERC4626 deposit, 4=ERC4626 redeem */
  kind: 1 | 2 | 3 | 4;
  pool: string;
  tokenIn: string;
  tokenOut: string;
  i: number | bigint;
  j: number | bigint;
  minOut: bigint;
}

export interface PoolSwapAdapterSplitBranch {
  amountIn: bigint;
  steps: readonly PoolSwapAdapterStep[];
}

/**
 * 贴合当前主网 apyUSD 真实净值（vaultRate ≈ 1.4713、CR ≈ 0.9112 → fullNav ≈ $1.34）的 v2 默认 11 项静态护栏：
 * - 修复旧版 $1.02/$1.05 在 apyUSD 复利上行后 100% 拦死插针买单的问题，仍严格维持 minSellPrice > maxBuyPrice 跨边隔离；
 * - emergencyMinSellPrice 默认 $1.00 仅在超过独立 emergencyLtvBps（默认 7500 bps，较 maxLtvBps=6800 留足 700 bps 滞回带）且严格降债降 LTV 时激活；
 * - maxBribeWei 默认 0（关闭条件贿赂，须冷钱包显式开启）。
 */
export const DEFAULT_FLASH_LOOP_GUARD_CONFIG: FlashLoopGuardConfig = {
  maxBuyPrice: 126_000_000n, // $1.26 USDC / apyUSD（1e8 标度）
  minSellPrice: 128_000_000n, // $1.28 USDC / apyUSD（allowOperatorDeLoop=true 时严格高于 maxBuyPrice）
  emergencyMinSellPrice: 100_000_000n, // $1.00 USDC / apyUSD（仅超 emergencyLtvBps 且严格降债降 LTV 时激活）
  maxLtvBps: 6_800,
  emergencyLtvBps: 7_500, // 75.00%（与 68.00% 保持 700 bps 滞回带 >= 200 bps，严格低于 86.00% LLTV）
  maxTotalDebt: 50_000n * 1_000_000n,
  maxDebtIncreasePerTx: 25_000n * 1_000_000n,
  maxEquityPerTx: 20_000n * 1_000_000n,
  maxEquityTopUpPerTx: 2_000n * 1_000_000n,
  maxBribeWei: 0n,
  allowOperatorDeLoop: true,
};

/** 按 Morpho 市场区分的默认静态护栏三价（1e8 标度，均满足 minSellPrice > maxBuyPrice >= emergencyMinSellPrice）。 */
export const FLASH_LOOP_MARKET_GUARD_PRICES: Readonly<Record<
  FlashLoopMarketKey,
  Pick<FlashLoopGuardConfig, 'maxBuyPrice' | 'minSellPrice' | 'emergencyMinSellPrice'>
>> = {
  'apyusd-usdc': {
    maxBuyPrice: 126_000_000n,
    minSellPrice: 128_000_000n,
    emergencyMinSellPrice: 100_000_000n,
  },
  'apyusd-apxusd': {
    maxBuyPrice: 143_000_000n,
    minSellPrice: 144_000_000n,
    emergencyMinSellPrice: 115_000_000n,
  },
};

export function defaultFlashLoopGuardConfigForMarket(marketKey: FlashLoopMarketKey): FlashLoopGuardConfig {
  const spec = FLASH_LOOP_MARKETS[marketKey] ?? FLASH_LOOP_MARKETS['apyusd-usdc'];
  const prices = FLASH_LOOP_MARKET_GUARD_PRICES[marketKey] ?? FLASH_LOOP_MARKET_GUARD_PRICES['apyusd-usdc'];
  const scaleLoan = (v6: bigint): bigint => {
    if (spec.loanDecimals === APYX_DECIMALS.usdc) return v6;
    if (spec.loanDecimals > APYX_DECIMALS.usdc) return v6 * (10n ** BigInt(spec.loanDecimals - APYX_DECIMALS.usdc));
    return v6 / (10n ** BigInt(APYX_DECIMALS.usdc - spec.loanDecimals));
  };
  const D = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  return {
    ...D,
    ...prices,
    maxTotalDebt: scaleLoan(D.maxTotalDebt),
    maxDebtIncreasePerTx: scaleLoan(D.maxDebtIncreasePerTx),
    maxEquityPerTx: scaleLoan(D.maxEquityPerTx),
    maxEquityTopUpPerTx: scaleLoan(D.maxEquityTopUpPerTx),
  };
}

export const GUARD_CONFIG_TUPLE_SIG = '(uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,bool)';
export const MARKET_PARAMS_TUPLE_SIG = '(address,address,address,address,uint256)';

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

function wordInt128(value: bigint | number): Uint8Array {
  const n = typeof value === 'bigint' ? value : BigInt(value);
  const min = -(1n << 127n);
  const max = (1n << 127n) - 1n;
  if (n < min || n > max) throw new RangeError('int128 超出范围');
  const twos = n < 0n ? (1n << 256n) + n : n;
  return wordUint(twos);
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

function encodeGuardConfigTuple(cfg: FlashLoopGuardConfig): Uint8Array {
  return concatBytes(
    wordUint(cfg.maxBuyPrice),
    wordUint(cfg.minSellPrice),
    wordUint(cfg.emergencyMinSellPrice),
    wordUint(cfg.maxLtvBps),
    wordUint(cfg.emergencyLtvBps),
    wordUint(cfg.maxTotalDebt),
    wordUint(cfg.maxDebtIncreasePerTx),
    wordUint(cfg.maxEquityPerTx),
    wordUint(cfg.maxEquityTopUpPerTx),
    wordUint(cfg.maxBribeWei),
    wordBool(cfg.allowOperatorDeLoop),
  );
}

function encodeMarketParamsTuple(mp: MorphoMarketParams): Uint8Array {
  return concatBytes(
    wordAddress(mp.loanToken),
    wordAddress(mp.collateralToken),
    wordAddress(mp.oracle),
    wordAddress(mp.irm),
    wordUint(mp.lltv),
  );
}

/** 计算 Morpho Blue marketId = keccak256(abi.encode(MarketParams))。 */
export function computeMorphoMarketId(mp: MorphoMarketParams): Hex {
  validateMorphoMarketParams(mp);
  return hexOf(keccak256(encodeMarketParamsTuple(mp))).toLowerCase();
}

export function validateMorphoMarketParams(mp: MorphoMarketParams): MorphoMarketParams {
  const loanToken = requireZeroAddressFree(mp.loanToken, 'loanToken');
  const collateralToken = requireZeroAddressFree(mp.collateralToken, 'collateralToken');
  if (loanToken === collateralToken) throw new RangeError('loanToken 与 collateralToken 不能相同');
  const oracle = requireZeroAddressFree(mp.oracle, 'oracle');
  const irm = requireZeroAddressFree(mp.irm, 'irm');
  requireBigInt(mp.lltv, 'lltv');
  if (mp.lltv <= 0n || mp.lltv >= MORPHO_LOOP_WAD) {
    throw new RangeError('lltv 须严格介于 0 与 1e18 之间');
  }
  return { loanToken, collateralToken, oracle, irm, lltv: mp.lltv };
}

export function validateFlashLoopGuardConfig(
  cfg: FlashLoopGuardConfig,
  marketLltv: bigint = MORPHO_APY_USDC_LLTV_18,
): FlashLoopGuardConfig {
  requireBigInt(cfg.maxBuyPrice, 'maxBuyPrice');
  requireBigInt(cfg.minSellPrice, 'minSellPrice');
  requireBigInt(cfg.emergencyMinSellPrice, 'emergencyMinSellPrice');
  requireBigInt(cfg.maxTotalDebt, 'maxTotalDebt');
  requireBigInt(cfg.maxDebtIncreasePerTx, 'maxDebtIncreasePerTx');
  requireBigInt(cfg.maxEquityPerTx, 'maxEquityPerTx');
  requireBigInt(cfg.maxEquityTopUpPerTx, 'maxEquityTopUpPerTx');
  requireBigInt(cfg.maxBribeWei, 'maxBribeWei');

  if (cfg.maxBuyPrice <= 0n || cfg.maxBuyPrice > MORPHO_LOOP_MAX_PRICE_BOUND) {
    throw new RangeError('maxBuyPrice 须在 [1, 1e18] 范围内（1e8 标度）');
  }
  if (cfg.minSellPrice <= 0n || cfg.minSellPrice > MORPHO_LOOP_MAX_PRICE_BOUND) {
    throw new RangeError('minSellPrice 须在 [1, 1e18] 范围内（1e8 标度）');
  }
  if (cfg.emergencyMinSellPrice <= 0n || cfg.emergencyMinSellPrice > cfg.minSellPrice) {
    throw new RangeError('emergencyMinSellPrice 须在 [1, minSellPrice] 范围内（1e8 标度）');
  }
  if (!Number.isSafeInteger(cfg.maxLtvBps) || cfg.maxLtvBps < MORPHO_LOOP_MIN_LTV_BPS || cfg.maxLtvBps > MORPHO_LOOP_MAX_LTV_BPS) {
    throw new RangeError(`maxLtvBps 须为 [${MORPHO_LOOP_MIN_LTV_BPS}, ${MORPHO_LOOP_MAX_LTV_BPS}] 整数 bps`);
  }
  if (BigInt(cfg.maxLtvBps) * 10n ** 14n >= marketLltv) {
    throw new RangeError('maxLtvBps 须严格低于当前 Morpho 市场清算阈值 LLTV');
  }
  if (!Number.isSafeInteger(cfg.emergencyLtvBps) || cfg.emergencyLtvBps < 0 || cfg.emergencyLtvBps > MORPHO_LOOP_MAX_LTV_BPS) {
    throw new RangeError(`emergencyLtvBps 须为 [0, ${MORPHO_LOOP_MAX_LTV_BPS}] 整数 bps`);
  }
  if (cfg.emergencyMinSellPrice < cfg.minSellPrice) {
    if (cfg.emergencyLtvBps < cfg.maxLtvBps + MORPHO_LOOP_MIN_EMERGENCY_LTV_GAP_BPS) {
      throw new RangeError(
        `启用紧急低卖价（emergencyMinSellPrice < minSellPrice）时，emergencyLtvBps 须至少高于 maxLtvBps + ${MORPHO_LOOP_MIN_EMERGENCY_LTV_GAP_BPS} bps`,
      );
    }
    if (BigInt(cfg.emergencyLtvBps) * 10n ** 14n >= marketLltv) {
      throw new RangeError('emergencyLtvBps 须严格低于当前 Morpho 市场清算阈值 LLTV');
    }
  } else if (cfg.emergencyLtvBps !== 0) {
    if (cfg.emergencyLtvBps < cfg.maxLtvBps) {
      throw new RangeError('emergencyLtvBps 非零时不得低于 maxLtvBps');
    }
    if (BigInt(cfg.emergencyLtvBps) * 10n ** 14n >= marketLltv) {
      throw new RangeError('emergencyLtvBps 须严格低于当前 Morpho 市场清算阈值 LLTV');
    }
  }
  if (cfg.maxTotalDebt < 0n || cfg.maxTotalDebt > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('maxTotalDebt 超出 uint128 允许范围');
  }
  if (cfg.maxDebtIncreasePerTx < 0n || cfg.maxDebtIncreasePerTx > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('maxDebtIncreasePerTx 超出 uint128 允许范围');
  }
  if (cfg.maxEquityPerTx < 0n || cfg.maxEquityPerTx > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('maxEquityPerTx 超出 uint128 允许范围');
  }
  if (cfg.maxEquityTopUpPerTx < 0n || cfg.maxEquityTopUpPerTx > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('maxEquityTopUpPerTx 超出 uint128 允许范围');
  }
  if (cfg.maxBribeWei < 0n || cfg.maxBribeWei > MORPHO_LOOP_MAX_BRIBE_WEI) {
    throw new RangeError('maxBribeWei 超出 uint96 允许范围');
  }
  if (typeof cfg.allowOperatorDeLoop !== 'boolean') {
    throw new TypeError('allowOperatorDeLoop 须为布尔值');
  }
  if (cfg.allowOperatorDeLoop && cfg.minSellPrice <= cfg.maxBuyPrice) {
    throw new RangeError('开启热钱包平仓时须满足跨边隔离：minSellPrice 必须严格高于 maxBuyPrice');
  }
  return cfg;
}

function validateRouterAndData(router: string, routerData: Hex): { router: string; routerData: Hex } {
  const cleanRouter = requireZeroAddressFree(router, 'router');
  if (!isHex(routerData)) throw new TypeError('routerData 须为合法十六进制');
  const normalized = routerData.toLowerCase();
  if (bytesOf(normalized).length < 4) {
    throw new RangeError('外部白名单路由器 routerData 至少须包含 4 字节函数选择器');
  }
  return { router: cleanRouter, routerData: normalized };
}

function encodeLoopSixArgCall(
  signature: string,
  arg0: bigint,
  arg1: bigint,
  arg2: bigint,
  router: string,
  routerData: Hex,
  deadlineBlock: bigint,
): Hex {
  const checked = validateRouterAndData(router, routerData);
  if (deadlineBlock < 0n) throw new RangeError('deadlineBlock 不能为负');
  const headOffset = 6n * 32n;
  return (
    selector(signature) +
    hexOf(
      concatBytes(
        wordUint(arg0),
        wordUint(arg1),
        wordUint(arg2),
        wordAddress(checked.router),
        wordUint(headOffset),
        wordUint(deadlineBlock),
        encodeDynamicBytes(checked.routerData),
      ),
    ).slice(2)
  ).toLowerCase();
}

// ---- Operator / Owner 交易 Calldata 编码器（MorphoLoopVault v2） ----

export function encodeExecuteFlashLoopCall(params: ExecuteFlashLoopParams): Hex {
  if (params.equityLoan < 0n || params.flashAmountLoan < 0n) {
    throw new RangeError('equityLoan 与 flashAmountLoan 不能为负');
  }
  if (params.equityLoan + params.flashAmountLoan === 0n) {
    throw new RangeError('总投入借款代币数量不能为 0');
  }
  if (params.minColOut <= 0n) {
    throw new RangeError('minColOut 必须为正整数');
  }
  return encodeLoopSixArgCall(
    'executeFlashLoop(uint256,uint256,uint256,address,bytes,uint256)',
    params.equityLoan,
    params.flashAmountLoan,
    params.minColOut,
    params.router,
    params.routerData,
    params.deadlineBlock,
  );
}

export function encodeExecuteDeLoopCall(params: ExecuteDeLoopParams): Hex {
  if (params.repayShares < 0n) throw new RangeError('repayShares 不能为负');
  if (params.withdrawCollateral <= 0n) throw new RangeError('withdrawCollateral 必须为正整数');
  if (params.minLoanOut <= 0n) throw new RangeError('minLoanOut 必须为正整数');
  return encodeLoopSixArgCall(
    'executeDeLoop(uint256,uint256,uint256,address,bytes,uint256)',
    params.repayShares,
    params.withdrawCollateral,
    params.minLoanOut,
    params.router,
    params.routerData,
    params.deadlineBlock,
  );
}

/** MorphoLoopVault v2：热钱包零风险直还 Morpho 债务（仅用金库账上闲置 loanToken，不动用抵押品与路由器）。 */
export function encodeOperatorRepayCall(params: OperatorRepayParams): Hex {
  if (params.repayAssets < 0n || params.repayShares < 0n) {
    throw new RangeError('repayAssets 与 repayShares 不能为负');
  }
  if ((params.repayAssets === 0n) === (params.repayShares === 0n)) {
    throw new RangeError('operatorRepay 须且仅能指定 repayAssets 或 repayShares 其中之一为正整数');
  }
  if (params.maxAssetsIn <= 0n) {
    throw new RangeError('maxAssetsIn 必须为正整数');
  }
  return (
    selector('operatorRepay(uint256,uint256,uint256)') +
    hexOf(concatBytes(wordUint(params.repayAssets), wordUint(params.repayShares), wordUint(params.maxAssetsIn))).slice(2)
  ).toLowerCase();
}

export function encodeOwnerDeLoopCall(params: ExecuteDeLoopParams): Hex {
  if (params.repayShares < 0n) throw new RangeError('repayShares 不能为负');
  if (params.withdrawCollateral <= 0n) throw new RangeError('withdrawCollateral 必须为正整数');
  if (params.minLoanOut < 0n) throw new RangeError('minLoanOut 不能为负');
  return encodeLoopSixArgCall(
    'ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256)',
    params.repayShares,
    params.withdrawCollateral,
    params.minLoanOut,
    params.router,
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

/** 支持传入 type(uint256).max（MORPHO_LOOP_UINT256_MAX）按链上实时抵押全额提取（防 1-wei supplyCollateral 抢跑 DoS）。 */
export function encodeOwnerWithdrawCollateralCall(assets: bigint, to: string): Hex {
  const cleanTo = requireZeroAddressFree(to, 'to');
  if (assets <= 0n || assets > MORPHO_LOOP_UINT256_MAX) {
    throw new RangeError('提取抵押品数量必须为正 uint256 整数（全提可传 type(uint256).max）');
  }
  return (
    selector('ownerWithdrawCollateral(uint256,address)') +
    hexOf(concatBytes(wordUint(assets), wordAddress(cleanTo))).slice(2)
  ).toLowerCase();
}

export function encodeSetGuardConfigCall(
  config: FlashLoopGuardConfig,
  marketLltv: bigint = MORPHO_APY_USDC_LLTV_18,
): Hex {
  const checked = validateFlashLoopGuardConfig(config, marketLltv);
  return (
    selector(`setGuardConfig(${GUARD_CONFIG_TUPLE_SIG})`) +
    hexOf(encodeGuardConfigTuple(checked)).slice(2)
  ).toLowerCase();
}

/** MorphoLoopVault v2 CAS 设置累计本金预算：newBudget != 0 时校验 expectedBudget，== 0 时立即清零。 */
export function encodeSetRemainingEquityBudgetCall(expectedBudget: bigint, newBudget: bigint): Hex {
  requireBigInt(expectedBudget, 'expectedBudget');
  requireBigInt(newBudget, 'newBudget');
  if (expectedBudget < 0n || expectedBudget > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('expectedBudget 超出 uint128 允许范围');
  }
  if (newBudget < 0n || newBudget > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('newBudget 超出 uint128 允许范围');
  }
  return (
    selector('setRemainingEquityBudget(uint256,uint256)') +
    hexOf(concatBytes(wordUint(expectedBudget), wordUint(newBudget))).slice(2)
  ).toLowerCase();
}

/** MorphoLoopVault v2 单调累充自有本金预算（delta > 0）。 */
export function encodeAddEquityBudgetCall(delta: bigint): Hex {
  requireBigInt(delta, 'delta');
  if (delta <= 0n || delta > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('delta 须为正且不超过 uint128.max');
  }
  return (
    selector('addEquityBudget(uint256)') +
    hexOf(wordUint(delta)).slice(2)
  ).toLowerCase();
}

export function encodeSetRouterCall(router: string, allowed: boolean): Hex {
  const cleanRouter = requireZeroAddressFree(router, 'router');
  return (
    selector('setRouter(address,bool)') +
    hexOf(concatBytes(wordAddress(cleanRouter), wordBool(allowed))).slice(2)
  ).toLowerCase();
}

export function encodeSetMarketCall(
  market: MorphoMarketParams,
  guard: FlashLoopGuardConfig,
): Hex {
  const cleanMarket = validateMorphoMarketParams(market);
  const cleanGuard = validateFlashLoopGuardConfig(guard, cleanMarket.lltv);
  return (
    selector(`setMarket(${MARKET_PARAMS_TUPLE_SIG},${GUARD_CONFIG_TUPLE_SIG})`) +
    hexOf(concatBytes(encodeMarketParamsTuple(cleanMarket), encodeGuardConfigTuple(cleanGuard))).slice(2)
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

// ---- 零 API 通用路由器（PoolSwapAdapter & Curve Router NG）纯本地 Calldata 编码器 ----

function validateAndEncodeAdapterStep(step: PoolSwapAdapterStep): Uint8Array {
  if (step.kind !== 1 && step.kind !== 2 && step.kind !== 3 && step.kind !== 4) {
    throw new RangeError(`PoolSwapAdapter Step.kind 无效：${String(step.kind)}`);
  }
  const pool = requireZeroAddressFree(step.pool, 'step.pool');
  const tokenIn = requireZeroAddressFree(step.tokenIn, 'step.tokenIn');
  const tokenOut = requireZeroAddressFree(step.tokenOut, 'step.tokenOut');
  if (tokenIn === tokenOut) throw new RangeError('Step tokenIn 与 tokenOut 不能相同');
  const iBig = typeof step.i === 'bigint' ? step.i : BigInt(step.i);
  const jBig = typeof step.j === 'bigint' ? step.j : BigInt(step.j);
  if (step.kind === 1 || step.kind === 2) {
    if (iBig < 0n || jBig < 0n || iBig === jBig) {
      throw new RangeError('Curve exchange 步骤要求 i >= 0, j >= 0 且 i != j');
    }
  } else {
    if (iBig !== 0n || jBig !== 0n) {
      throw new RangeError('ERC-4626 步骤要求 i = 0 且 j = 0');
    }
    if (step.kind === 3 && pool !== tokenOut) {
      throw new RangeError('ERC-4626 deposit 步骤要求 pool == tokenOut');
    }
    if (step.kind === 4 && pool !== tokenIn) {
      throw new RangeError('ERC-4626 redeem 步骤要求 pool == tokenIn');
    }
  }
  if (step.minOut < 0n) throw new RangeError('step.minOut 不能为负');
  return concatBytes(
    wordUint(step.kind),
    wordAddress(pool),
    wordAddress(tokenIn),
    wordAddress(tokenOut),
    wordInt128(iBig),
    wordInt128(jBig),
    wordUint(step.minOut),
  );
}

function validateAndEncodeAdapterStepsArray(
  tokenIn: string,
  tokenOut: string,
  steps: readonly PoolSwapAdapterStep[],
): Uint8Array {
  if (steps.length < 1 || steps.length > 4) {
    throw new RangeError('PoolSwapAdapter steps 长度须介于 1 与 4 之间');
  }
  const encoded: Uint8Array[] = [wordUint(steps.length)];
  for (let k = 0; k < steps.length; k++) {
    const s = steps[k]!;
    if (k === 0 && lower(s.tokenIn) !== tokenIn) {
      throw new RangeError('首跳 step.tokenIn 须等于 tokenIn');
    }
    if (k > 0 && lower(s.tokenIn) !== lower(steps[k - 1]!.tokenOut)) {
      throw new RangeError(`第 ${k + 1} 跳 step.tokenIn 与前一跳 tokenOut 不连续`);
    }
    if (k === steps.length - 1 && lower(s.tokenOut) !== tokenOut) {
      throw new RangeError('末跳 step.tokenOut 须等于 tokenOut');
    }
    encoded.push(validateAndEncodeAdapterStep(s));
  }
  return concatBytes(...encoded);
}

/** 编码无状态通用 PoolSwapAdapter.swap(tokenIn, tokenOut, amountIn, minAmountOut, steps)（0xca644cbb）。 */
export function encodePoolSwapAdapterSwapCall(params: {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  minAmountOut: bigint;
  steps: readonly PoolSwapAdapterStep[];
}): Hex {
  const tokenIn = requireZeroAddressFree(params.tokenIn, 'tokenIn');
  const tokenOut = requireZeroAddressFree(params.tokenOut, 'tokenOut');
  if (tokenIn === tokenOut) throw new RangeError('tokenIn 与 tokenOut 不能相同');
  if (params.amountIn <= 0n) throw new RangeError('amountIn 须为正整数');
  if (params.minAmountOut < 0n) throw new RangeError('minAmountOut 不能为负');
  const stepsBody = validateAndEncodeAdapterStepsArray(tokenIn, tokenOut, params.steps);
  const headOffset = 5n * 32n; // 5 个顶层参数
  return (
    POOL_SWAP_ADAPTER_SWAP_SELECTOR +
    hexOf(
      concatBytes(
        wordAddress(tokenIn),
        wordAddress(tokenOut),
        wordUint(params.amountIn),
        wordUint(params.minAmountOut),
        wordUint(headOffset),
        stepsBody,
      ),
    ).slice(2)
  ).toLowerCase();
}

/** 编码无状态通用 PoolSwapAdapter.swapSplit(tokenIn, tokenOut, amountIn, minAmountOut, branches)（0x096deee6）。 */
export function encodePoolSwapAdapterSplitCall(params: {
  tokenIn: string;
  tokenOut: string;
  amountIn: bigint;
  minAmountOut: bigint;
  branches: readonly PoolSwapAdapterSplitBranch[];
}): Hex {
  const tokenIn = requireZeroAddressFree(params.tokenIn, 'tokenIn');
  const tokenOut = requireZeroAddressFree(params.tokenOut, 'tokenOut');
  if (tokenIn === tokenOut) throw new RangeError('tokenIn 与 tokenOut 不能相同');
  if (params.amountIn <= 0n) throw new RangeError('amountIn 须为正整数');
  if (params.minAmountOut < 0n) throw new RangeError('minAmountOut 不能为负');
  if (params.branches.length < 1 || params.branches.length > 4) {
    throw new RangeError('PoolSwapAdapter branches 数量须介于 1 与 4 之间');
  }
  let sumIn = 0n;
  const encodedBranches: Uint8Array[] = [];
  for (const br of params.branches) {
    if (br.amountIn <= 0n) throw new RangeError('支路 amountIn 须为正整数');
    sumIn += br.amountIn;
    const stepsArray = validateAndEncodeAdapterStepsArray(tokenIn, tokenOut, br.steps);
    // SplitBranch tuple: (uint256 amountIn, Step[] steps) -> head=[amountIn, offset=64], tail=stepsArray
    encodedBranches.push(concatBytes(wordUint(br.amountIn), wordUint(64n), stepsArray));
  }
  if (sumIn !== params.amountIn) {
    throw new RangeError('所有支路 amountIn 之和必须精确等于总 amountIn');
  }
  // branches[] dynamic array encoding: count + relative offsets[n] + branch payloads
  let relOffset = BigInt(encodedBranches.length) * 32n;
  const branchOffsets: Uint8Array[] = [];
  for (const b of encodedBranches) {
    branchOffsets.push(wordUint(relOffset));
    relOffset += BigInt(b.length);
  }
  const branchesBody = concatBytes(wordUint(encodedBranches.length), ...branchOffsets, ...encodedBranches);
  const headOffset = 5n * 32n;
  return (
    POOL_SWAP_ADAPTER_SPLIT_SELECTOR +
    hexOf(
      concatBytes(
        wordAddress(tokenIn),
        wordAddress(tokenOut),
        wordUint(params.amountIn),
        wordUint(params.minAmountOut),
        wordUint(headOffset),
        branchesBody,
      ),
    ).slice(2)
  ).toLowerCase();
}

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

/**
 * 编码以太坊主网 Curve Router NG v1.1（0x16C6521Dff6baB339122a0FE25a9116693265353）零 API 本地 calldata：
 * exchange(address[11] _route, uint256[5][5] _swap_params, uint256 _amount, uint256 _min_dy, address[5] _pools, address _receiver)
 * 注：_swap_params 每行 [i, j, swap_type, pool_type, n_coins]，其中 swap_type=1/pool_type=10 为 StableSwap-NG 兑换，swap_type=9/i=0 为 ERC-4626 deposit。
 */
export function encodeCurveRouterNgExchangeCall(params: {
  route: readonly string[];
  swapParams: readonly (readonly [number, number, number, number, number])[];
  amountIn: bigint;
  minDy: bigint;
  pools?: readonly string[];
  receiver: string;
}): Hex {
  if (params.route.length < 3 || params.route.length > 11 || params.route.length % 2 !== 1) {
    throw new RangeError('Curve Router NG route 须为 3..11 的奇数长度路径');
  }
  if (params.swapParams.length < 1 || params.swapParams.length > 5) {
    throw new RangeError('Curve Router NG swapParams 跳数须为 1..5');
  }
  if (params.route.length !== params.swapParams.length * 2 + 1) {
    throw new RangeError(
      `Curve Router NG route 长度（${params.route.length}）与 swapParams 跳数（${params.swapParams.length}）不一致，须满足 route.length === swapParams.length * 2 + 1`,
    );
  }
  if (params.pools && params.pools.length > 5) {
    throw new RangeError('Curve Router NG pools 长度不能超过 5');
  }
  if (params.amountIn <= 0n) throw new RangeError('amountIn 须为正整数');
  if (params.minDy < 0n) throw new RangeError('minDy 不能为负');
  const receiver = requireZeroAddressFree(params.receiver, 'receiver');

  const routeWords: Uint8Array[] = [];
  for (let idx = 0; idx < 11; idx++) {
    const addr = idx < params.route.length ? params.route[idx]! : ZERO_ADDR;
    if (!isAddress(addr)) throw new TypeError(`route[${idx}] 地址无效`);
    routeWords.push(wordAddress(addr));
  }

  const swapWords: Uint8Array[] = [];
  for (let row = 0; row < 5; row++) {
    const entry = row < params.swapParams.length ? params.swapParams[row]! : ([0, 0, 0, 0, 0] as const);
    for (let col = 0; col < 5; col++) {
      const v = entry[col]!;
      if (!Number.isSafeInteger(v) || v < 0) throw new RangeError(`swapParams[${row}][${col}] 无效`);
      swapWords.push(wordUint(v));
    }
  }

  const poolWords: Uint8Array[] = [];
  for (let idx = 0; idx < 5; idx++) {
    const addr = params.pools && idx < params.pools.length ? params.pools[idx]! : ZERO_ADDR;
    if (!isAddress(addr)) throw new TypeError(`pools[${idx}] 地址无效`);
    poolWords.push(wordAddress(addr));
  }

  return (
    CURVE_ROUTER_NG_EXCHANGE_SELECTOR +
    hexOf(
      concatBytes(
        ...routeWords,
        ...swapWords,
        wordUint(params.amountIn),
        wordUint(params.minDy),
        ...poolWords,
        wordAddress(receiver),
      ),
    ).slice(2)
  ).toLowerCase();
}

// ---- 只读视图编码与解码（全部须带 { from: operator } 或 { from: owner }） ----

export function encodeGetStateCall(): Hex {
  return selector('getState()').toLowerCase();
}

export function encodeGetPositionStateCall(): Hex {
  return selector('getPositionState()').toLowerCase();
}

export function encodeGetMarketParamsCall(): Hex {
  return selector('getMarketParams()').toLowerCase();
}

export function encodeIsRouterAllowedCall(router: string): Hex {
  const clean = requireZeroAddressFree(router, 'router');
  return (selector('isRouterAllowed(address)') + hexOf(wordAddress(clean)).slice(2)).toLowerCase();
}

/** 解码 MorphoLoopVault v2 getState() 返回的 23 项定长结构体（精确 736 字节，L216 严格长度核验）。 */
export function decodeFlashLoopVaultState(returnHex: string): FlashLoopVaultOnchainState {
  if (typeof returnHex !== 'string' || !/^0x[0-9a-fA-F]{1472}$/.test(returnHex)) {
    throw new Error('金库 v2 getState() 返回 ABI 长度无效（须为精确 736 字节 / 23 字）');
  }
  const normalized = returnHex.toLowerCase();
  const rawBytes = bytesOf(normalized);
  const reader = new AbiReader(normalized);
  const readBool = (idx: number): boolean => {
    const v = reader.uint(idx * 32);
    if (v !== 0n && v !== 1n) throw new RangeError('金库 getState() 布尔字段值无效');
    return v === 1n;
  };
  const readBounded = (idx: number, maxVal: bigint, label: string): number => {
    const v = reader.uint(idx * 32);
    if (v > maxVal) throw new RangeError(`金库 getState() ${label} 超出边界`);
    return Number(v);
  };
  const readBytes32 = (idx: number): Hex => {
    const start = idx * 32;
    return hexOf(rawBytes.subarray(start, start + 32)).toLowerCase();
  };
  return {
    owner: reader.address(0 * 32),
    pendingOwner: reader.address(1 * 32),
    operator: reader.address(2 * 32),
    paused: readBool(3),
    morpho: reader.address(4 * 32),
    marketId: readBytes32(5),
    loanToken: reader.address(6 * 32),
    collateralToken: reader.address(7 * 32),
    loanDecimals: readBounded(8, 255n, 'loanDecimals'),
    collateralDecimals: readBounded(9, 255n, 'collateralDecimals'),
    lltv: reader.uint(10 * 32),
    maxBuyPrice: reader.uint(11 * 32),
    minSellPrice: reader.uint(12 * 32),
    emergencyMinSellPrice: reader.uint(13 * 32),
    maxLtvBps: readBounded(14, 65_535n, 'maxLtvBps'),
    emergencyLtvBps: readBounded(15, 65_535n, 'emergencyLtvBps'),
    maxTotalDebt: reader.uint(16 * 32),
    maxDebtIncreasePerTx: reader.uint(17 * 32),
    maxEquityPerTx: reader.uint(18 * 32),
    maxEquityTopUpPerTx: reader.uint(19 * 32),
    remainingEquityBudget: reader.uint(20 * 32),
    maxBribeWei: reader.uint(21 * 32),
    allowOperatorDeLoop: readBool(22),
  };
}

/** 解码 MorphoLoopVault.getPositionState() 返回的 9 项定长结构体（精确 288 字节）。 */
export function decodeFlashLoopPositionState(returnHex: string): FlashLoopPositionOnchainState {
  if (typeof returnHex !== 'string' || !/^0x[0-9a-fA-F]{576}$/.test(returnHex)) {
    throw new Error('金库 getPositionState() 返回 ABI 长度无效（须为精确 288 字节）');
  }
  const normalized = returnHex.toLowerCase();
  const reader = new AbiReader(normalized);
  return {
    collateral: reader.uint(0 * 32),
    borrowShares: reader.uint(1 * 32),
    debt: reader.uint(2 * 32),
    oraclePrice: reader.uint(3 * 32),
    ltvBps: reader.uint(4 * 32),
    healthFactor1e4: reader.uint(5 * 32),
    loanBalance: reader.uint(6 * 32),
    collateralBalance: reader.uint(7 * 32),
    morphoAvailableLoan: reader.uint(8 * 32),
  };
}

/** 解码 MorphoLoopVault.getMarketParams() 返回的 5 项定长结构体（精确 160 字节）。 */
export function decodeMorphoMarketParams(returnHex: string): MorphoMarketParams {
  if (typeof returnHex !== 'string' || !/^0x[0-9a-fA-F]{320}$/.test(returnHex)) {
    throw new Error('金库 getMarketParams() 返回 ABI 长度无效（须为精确 160 字节）');
  }
  const reader = new AbiReader(returnHex.toLowerCase());
  return {
    loanToken: reader.address(0 * 32),
    collateralToken: reader.address(1 * 32),
    oracle: reader.address(2 * 32),
    irm: reader.address(3 * 32),
    lltv: reader.uint(4 * 32),
  };
}

/** 解码单布尔返回（isRouterAllowed，精确 32 字节且仅允许 0 或 1）。 */
export function decodeBoolResult(returnHex: string): boolean {
  if (typeof returnHex !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(returnHex)) {
    throw new Error('布尔返回值 ABI 长度无效（须为精确 32 字节）');
  }
  const v = new AbiReader(returnHex.toLowerCase()).uint(0);
  if (v !== 0n && v !== 1n) throw new RangeError('布尔返回值非 0/1');
  return v === 1n;
}

/** 解析 MorphoLoopVault v2 PositionAdjusted 事件日志（严格校验 !log.removed、topics.length === 4、try/catch，P2-12）。 */
export function decodePositionAdjustedLog(
  log: { address?: unknown; topics?: unknown; data?: unknown; removed?: unknown } | null | undefined,
  vaultAddress: string,
): PositionAdjustedEvent | null {
  if (!log || typeof log !== 'object') return null;
  if (log.removed === true) return null;
  if (typeof log.address !== 'string' || !isAddress(log.address) || lower(log.address) !== lower(vaultAddress)) return null;
  if (!Array.isArray(log.topics) || log.topics.length !== 4) return null;
  const [t0, t1, t2, t3] = log.topics;
  if (typeof t0 !== 'string' || t0.toLowerCase() !== MORPHO_LOOP_POSITION_ADJUSTED_TOPIC) return null;
  if (typeof t1 !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(t1)) return null;
  if (typeof t2 !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(t2)) return null;
  if (typeof t3 !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(t3)) return null;
  if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{128}$/.test(log.data)) return null;
  try {
    const actionBig = BigInt(t2);
    if (actionBig < 1n || actionBig > 5n) return null;
    const actionNum = Number(actionBig) as 1 | 2 | 3 | 4 | 5;
    const caller = new AbiReader(t1.toLowerCase()).address(0);
    const router = new AbiReader(t3.toLowerCase()).address(0);
    const dataReader = new AbiReader(log.data.toLowerCase());
    return {
      caller,
      actionType: actionNum,
      router,
      amount0: dataReader.uint(0),
      amount1: dataReader.uint(32),
    };
  } catch {
    return null;
  }
}

export {
  EMPTY_BYTECODE_HASH,
  ETH_MAINNET_CHAIN_ID,
  ZERO_BYTES32,
  computeRuntimeCodeHash,
  isValidExpectedCodeHash,
};
