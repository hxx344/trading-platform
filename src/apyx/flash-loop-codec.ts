// 通用无特征 MorphoLoopVault 纯 ABI 编解码、静态护栏校验与链上事件解析（R3，零外部运行时依赖）。
// 公开仓库严禁内置任何部署字节码或业务合约源码：运行时仅依赖合约通用接口与 expectedCodeHash 指纹校验。
import { keccak256 } from '../aster/eip712.ts';
import { AbiReader, bytesOf, concatBytes, hexOf, isAddress, isHex, lower, selector, type Hex } from '../mev/codec.ts';
import { APYX_CONTRACTS, ETH_MAINNET_CHAIN_ID } from './contracts.ts';
import { FLASH_LOOP_CONTRACTS, MORPHO_APY_USDC_LLTV_18 } from './flash-loop-types.ts';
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
export const MORPHO_LOOP_MAX_AMOUNT_CAP = (1n << 128n) - 1n;

export const MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR = selector('NotAuthorized()').toLowerCase();
export const MORPHO_LOOP_POSITION_ADJUSTED_TOPIC = hexOf(
  keccak256(utf8('PositionAdjusted(address,uint8,address,uint256,uint256)')),
).toLowerCase();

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

/** 通用 MorphoLoopVault 7 项静态护栏（价格均为 1e8 标度 loanToken / collateralToken）。 */
export interface FlashLoopGuardConfig {
  maxBuyPrice: bigint;
  minSellPrice: bigint;
  maxLtvBps: number;
  maxTotalDebt: bigint;
  maxEquityPerTx: bigint;
  maxEquityTopUpPerTx: bigint;
  allowOperatorDeLoop: boolean;
}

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
}

/** 对应 MorphoLoopVault.getPositionState() 9 个固定 32 字节字（288 字节）。 */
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

export interface PositionAdjustedEvent {
  caller: string;
  actionType: 1 | 2 | 3 | 4;
  router: string;
  amount0: bigint;
  amount1: bigint;
}

export const DEFAULT_FLASH_LOOP_GUARD_CONFIG: FlashLoopGuardConfig = {
  maxBuyPrice: 150_000_000n, // 1.50 USDC / apyUSD（1e8 标度）
  minSellPrice: 155_000_000n, // 1.55 USDC / apyUSD（allowOperatorDeLoop=true 时须严格高于 maxBuyPrice）
  maxLtvBps: 6_800,
  maxTotalDebt: 50_000n * 1_000_000n,
  maxEquityPerTx: 20_000n * 1_000_000n,
  maxEquityTopUpPerTx: 2_000n * 1_000_000n,
  allowOperatorDeLoop: true,
};

const GUARD_CONFIG_TUPLE_SIG = '(uint256,uint256,uint16,uint256,uint256,uint256,bool)';
const MARKET_PARAMS_TUPLE_SIG = '(address,address,address,address,uint256)';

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

function encodeGuardConfigTuple(cfg: FlashLoopGuardConfig): Uint8Array {
  return concatBytes(
    wordUint(cfg.maxBuyPrice),
    wordUint(cfg.minSellPrice),
    wordUint(cfg.maxLtvBps),
    wordUint(cfg.maxTotalDebt),
    wordUint(cfg.maxEquityPerTx),
    wordUint(cfg.maxEquityTopUpPerTx),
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
  requireBigInt(cfg.maxTotalDebt, 'maxTotalDebt');
  requireBigInt(cfg.maxEquityPerTx, 'maxEquityPerTx');
  requireBigInt(cfg.maxEquityTopUpPerTx, 'maxEquityTopUpPerTx');

  if (cfg.maxBuyPrice <= 0n || cfg.maxBuyPrice > MORPHO_LOOP_MAX_PRICE_BOUND) {
    throw new RangeError('maxBuyPrice 须在 [1, 1e18] 范围内（1e8 标度）');
  }
  if (cfg.minSellPrice <= 0n || cfg.minSellPrice > MORPHO_LOOP_MAX_PRICE_BOUND) {
    throw new RangeError('minSellPrice 须在 [1, 1e18] 范围内（1e8 标度）');
  }
  if (!Number.isSafeInteger(cfg.maxLtvBps) || cfg.maxLtvBps < MORPHO_LOOP_MIN_LTV_BPS || cfg.maxLtvBps > MORPHO_LOOP_MAX_LTV_BPS) {
    throw new RangeError(`maxLtvBps 须为 [${MORPHO_LOOP_MIN_LTV_BPS}, ${MORPHO_LOOP_MAX_LTV_BPS}] 整数 bps`);
  }
  if (BigInt(cfg.maxLtvBps) * 10n ** 14n >= marketLltv) {
    throw new RangeError('maxLtvBps 须严格低于当前 Morpho 市场清算阈值 LLTV');
  }
  if (cfg.maxTotalDebt < 0n || cfg.maxTotalDebt > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('maxTotalDebt 超出 uint128 允许范围');
  }
  if (cfg.maxEquityPerTx < 0n || cfg.maxEquityPerTx > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('maxEquityPerTx 超出 uint128 允许范围');
  }
  if (cfg.maxEquityTopUpPerTx < 0n || cfg.maxEquityTopUpPerTx > MORPHO_LOOP_MAX_AMOUNT_CAP) {
    throw new RangeError('maxEquityTopUpPerTx 超出 uint128 允许范围');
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

// ---- Operator / Owner 交易 Calldata 编码器 ----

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

export function encodeOwnerWithdrawCollateralCall(assets: bigint, to: string): Hex {
  const cleanTo = requireZeroAddressFree(to, 'to');
  if (assets <= 0n) throw new RangeError('提取抵押品数量必须为正整数');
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

/** 解码 MorphoLoopVault.getState() 返回的 18 项定长结构体（精确 576 字节）。 */
export function decodeFlashLoopVaultState(returnHex: string): FlashLoopVaultOnchainState {
  if (typeof returnHex !== 'string' || !/^0x[0-9a-fA-F]{1152}$/.test(returnHex)) {
    throw new Error('金库 getState() 返回 ABI 长度无效（须为精确 576 字节）');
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
    maxLtvBps: readBounded(13, 65_535n, 'maxLtvBps'),
    maxTotalDebt: reader.uint(14 * 32),
    maxEquityPerTx: reader.uint(15 * 32),
    maxEquityTopUpPerTx: reader.uint(16 * 32),
    allowOperatorDeLoop: readBool(17),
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

/** 解析 MorphoLoopVault.PositionAdjusted 事件日志。 */
export function decodePositionAdjustedLog(
  log: { address?: unknown; topics?: unknown; data?: unknown } | null | undefined,
  vaultAddress: string,
): PositionAdjustedEvent | null {
  if (!log || typeof log !== 'object') return null;
  if (typeof log.address !== 'string' || lower(log.address) !== lower(vaultAddress)) return null;
  if (!Array.isArray(log.topics) || log.topics.length < 4) return null;
  const [t0, t1, t2, t3] = log.topics;
  if (typeof t0 !== 'string' || t0.toLowerCase() !== MORPHO_LOOP_POSITION_ADJUSTED_TOPIC) return null;
  if (typeof t1 !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(t1)) return null;
  if (typeof t2 !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(t2)) return null;
  if (typeof t3 !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(t3)) return null;
  if (typeof log.data !== 'string' || !/^0x[0-9a-fA-F]{128}$/.test(log.data)) return null;
  const actionNum = Number(BigInt(t2));
  if (actionNum !== 1 && actionNum !== 2 && actionNum !== 3 && actionNum !== 4) return null;
  const dataReader = new AbiReader(log.data.toLowerCase());
  return {
    caller: new AbiReader(t1.toLowerCase()).address(0),
    actionType: actionNum,
    router: new AbiReader(t3.toLowerCase()).address(0),
    amount0: dataReader.uint(0),
    amount1: dataReader.uint(32),
  };
}

export {
  EMPTY_BYTECODE_HASH,
  ETH_MAINNET_CHAIN_ID,
  ZERO_BYTES32,
  computeRuntimeCodeHash,
  isValidExpectedCodeHash,
};
