// HyperEVM (chainId = 999) HyperLend / kHYPE / wstHYPE / WHYPE E-Mode 只读 Multicall3 适配器。
// - 全部读取通过后端有界超时 JSON-RPC Multicall3 批量 eth_call 完成（支持自定义 RPC 与注入 Fetcher，严守 L218 CSP 边界）；
// - 精确核算 E-Mode 同币种负债内生对冲：(kHYPE / wstHYPE / beHYPE / WHYPE 折合 HYPE 多头 - WHYPE 等同币负债) 的净链上 HYPE Delta，
//   防止把已由同币负债内部抵消 80%+ 的循环仓（如 0xba5d9c.. 164k kHYPE / 136.7k WHYPE）误判为裸多敞口；
// - 严格遵循 L219：RPC 超时、断源、区块陈旧或明细子调用残缺一律返回 stale/unavailable（account=null, hypeDelta=null），
//   绝不静默当成零持仓或安全健康度放行。
import {
  decodeAaveUserAccountData,
  decodeUint256At,
  encodeAddressWord,
  encodeSelectorCall,
  encodeUint256Word,
  EVM_SELECTORS,
  executeFreshMulticall3,
  MULTICALL3_ADDRESS,
  normalizeEvmAddress,
  scaleUint256,
  type DecodedAaveAccountData,
  type EvmMulticallCall,
  type EvmRpcFailureCode,
  type EvmRpcReadOptions,
} from './evm-rpc.ts';

export const HYPEREVM_CHAIN_ID = 999 as const;
export const DEFAULT_HYPEREVM_RPC_URLS: readonly string[] = ['https://rpc.hyperliquid.xyz/evm'];

export const HYPERLEND_CONTRACTS = {
  pool: '0x00a89d7a5a02160f20150ebea7a2b5e4879a1a8b',
  protocolDataProvider: '0x4f4d4ca1e0a8a21fe0b460613bebe917f2eb4326',
  multicall3: MULTICALL3_ADDRESS,
} as const;

export interface HyperLendReserveSpec {
  readonly symbol: 'WHYPE' | 'kHYPE' | 'wstHYPE' | 'beHYPE' | 'USDC' | 'USDT0' | 'USDe' | 'sUSDe' | 'UBTC' | 'UETH';
  readonly underlying: string;
  readonly decimals: number;
  readonly isHypeCorrelated: boolean;
}

export const HYPERLEND_RESERVES: readonly HyperLendReserveSpec[] = [
  { symbol: 'WHYPE', underlying: '0x5555555555555555555555555555555555555555', decimals: 18, isHypeCorrelated: true },
  { symbol: 'kHYPE', underlying: '0xfd739d4e423301ce9385c1fb8850539d657c296d', decimals: 18, isHypeCorrelated: true },
  { symbol: 'wstHYPE', underlying: '0x94e8396e0869c9f2200760af0621afd240e1cf38', decimals: 18, isHypeCorrelated: true },
  { symbol: 'beHYPE', underlying: '0xd8fc8f0b03eba61f64d08b0bef69d80916e5dda9', decimals: 18, isHypeCorrelated: true },
  { symbol: 'USDC', underlying: '0xb88339cb7199b77e23db6e890353e22632ba630f', decimals: 6, isHypeCorrelated: false },
  { symbol: 'USDT0', underlying: '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb', decimals: 6, isHypeCorrelated: false },
  { symbol: 'USDe', underlying: '0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34', decimals: 18, isHypeCorrelated: false },
  { symbol: 'sUSDe', underlying: '0x211cc4dd073734da055fbf44a2b4667d5e5fe5d2', decimals: 18, isHypeCorrelated: false },
  { symbol: 'UBTC', underlying: '0x9fdbda0a5e284c32744d2f17ee5c74b284993463', decimals: 8, isHypeCorrelated: false },
  { symbol: 'UETH', underlying: '0xbe6727b535545c67d5caa73dea54865b92cf7907', decimals: 18, isHypeCorrelated: false },
] as const;

export const HYPEREVM_WALLET_HYPE_TOKENS = [
  { symbol: 'WHYPE', address: '0x5555555555555555555555555555555555555555', decimals: 18 },
  { symbol: 'kHYPE', address: '0xfd739d4e423301ce9385c1fb8850539d657c296d', decimals: 18 },
  { symbol: 'wstHYPE', address: '0x94e8396e0869c9f2200760af0621afd240e1cf38', decimals: 18 },
] as const;

export interface HyperLendReservePosition {
  readonly symbol: HyperLendReserveSpec['symbol'];
  readonly decimals: number;
  readonly isHypeCorrelated: boolean;
  readonly suppliedQty: number;
  readonly stableDebtQty: number;
  readonly variableDebtQty: number;
  readonly totalDebtQty: number;
  readonly supplyAprPct: number;
  readonly borrowAprPct: number;
  readonly usedAsCollateral: boolean;
}

export interface HyperLendAccountSummary extends DecodedAaveAccountData {
  readonly eModeCategoryId: number;
  readonly eModeActive: boolean;
}

export type HypeLstRateSource = 'onchain_erc4626' | 'oracle_implied' | 'explicit_override' | 'par_fallback';

export interface HyperLendHypeDelta {
  /** kHYPE -> HYPE 折算系数（如 1.0304）。 */
  readonly kHypeToHypeRatio: number;
  readonly wstHypeToHypeRatio: number;
  readonly rateSource: HypeLstRateSource;
  /** HyperLend 协议内抵押折合 HYPE 总多头（kHYPE*ratio + wstHYPE*ratio + beHYPE + WHYPE）。 */
  readonly grossLendingHypeLong: number;
  /** HyperLend 协议内同币种负债折合 HYPE 总额（WHYPE 借款 + kHYPE/wstHYPE 借款折合）。 */
  readonly grossLendingHypeDebt: number;
  /** 被同币种负债在协议内部自动对冲掉的 HYPE 数量 min(long, debt)。 */
  readonly internallyHedgedHype: number;
  /** 同币种负债内生对冲覆盖率（0–100%，如 0xba5d9c.. 为 80.9%）。 */
  readonly internalDebtHedgeRatioPct: number;
  /** HyperLend 借贷账本真实净 HYPE Delta = grossLendingHypeLong - grossLendingHypeDebt。 */
  readonly netLendingHypeDelta: number;
  /** 同地址 HyperEVM 钱包闲置持有的原生 HYPE + WHYPE + kHYPE + wstHYPE 折合 HYPE 数量。 */
  readonly walletIdleHypeLong: number;
  /** 链上合计净 HYPE Delta = netLendingHypeDelta + walletIdleHypeLong。 */
  readonly totalOnChainNetHypeDelta: number;
  /** 是否识别为同币种负债内生对冲循环仓（E-Mode 激活或同币负债抵消 >= 50%）。 */
  readonly isCorrelatedEModeLoop: boolean;
  /** 明细分项便于面板展示。 */
  readonly breakdown: {
    readonly kHypeSupplied: number;
    readonly kHypeAsHype: number;
    readonly wstHypeSupplied: number;
    readonly wstHypeAsHype: number;
    readonly whypeSupplied: number;
    readonly whypeDebt: number;
    readonly nativeHypeWallet: number;
    readonly kHypeWallet: number;
    readonly wstHypeWallet: number;
    readonly whypeWallet: number;
  };
}

export type HyperLendReadResult =
  | {
      readonly status: 'ok';
      readonly chainId: typeof HYPEREVM_CHAIN_ID;
      readonly blockNumber: number;
      readonly blockTimestampMs: number;
      readonly observedAt: number;
      readonly account: HyperLendAccountSummary;
      readonly reserves: readonly HyperLendReservePosition[];
      readonly hypeDelta: HyperLendHypeDelta;
    }
  | {
      readonly status: 'stale' | 'unavailable';
      readonly chainId: typeof HYPEREVM_CHAIN_ID;
      readonly errorCode: EvmRpcFailureCode;
      readonly message: string;
      readonly observedAt: number;
      readonly blockTimestampMs: number | null;
      readonly account: null;
      readonly reserves: readonly [];
      readonly hypeDelta: null;
    };

export interface HyperLendReadOptions extends EvmRpcReadOptions {
  /** 可选外部已知 HYPE 美元标记价（当链上 ERC-4626 convertToAssets 不可用且存在多资产混合借贷时辅助校准）。 */
  readonly hypeMarkPxUsd?: number | null;
  /** 可选显式覆盖 kHYPE -> HYPE 汇率（测试或固定快照核对）。 */
  readonly kHypeToHypeRatioOverride?: number | null;
  readonly wstHypeToHypeRatioOverride?: number | null;
}

const round4 = (v: number): number => Math.round(v * 10_000) / 10_000;
const round2 = (v: number): number => Math.round(v * 100) / 100;
const isSaneLstRatio = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0.9 && v <= 2.5;

export interface ComputeHyperLendHypeDeltaInput {
  readonly account: Pick<
    HyperLendAccountSummary,
    'totalCollateralUsd' | 'totalDebtUsd' | 'currentLiquidationThresholdPct' | 'eModeCategoryId'
  >;
  readonly reserves: readonly Pick<
    HyperLendReservePosition,
    'symbol' | 'isHypeCorrelated' | 'suppliedQty' | 'totalDebtQty'
  >[];
  readonly walletBalances?: {
    readonly nativeHype?: number;
    readonly whype?: number;
    readonly kHype?: number;
    readonly wstHype?: number;
  };
  readonly onchainKHypeRatio?: number | null;
  readonly onchainWstHypeRatio?: number | null;
  readonly overrideKHypeRatio?: number | null;
  readonly overrideWstHypeRatio?: number | null;
  readonly hypeMarkPxUsd?: number | null;
}

/**
 * 纯函数：核算 HyperLend E-Mode `kHYPE / wstHYPE / WHYPE` 同币种负债内生对冲与净链上 HYPE Delta。
 * - 当协议内为典型单一 `kHYPE`（或 `wstHYPE`）抵押借 `WHYPE` 循环仓，且合约非 ERC-4626 未返回 `convertToAssets` 时，
 *   自动由 HyperLend 自身预言机估值比 `(totalCollateralUsd / kHypeQty) / (totalDebtUsd / whypeDebtQty)` 精确还原链上折算率！
 */
export function computeHyperLendHypeDelta(input: ComputeHyperLendHypeDeltaInput): HyperLendHypeDelta {
  const bySymbol = new Map(input.reserves.map(r => [r.symbol, r]));
  const whypeSupplied = bySymbol.get('WHYPE')?.suppliedQty ?? 0;
  const kHypeSupplied = bySymbol.get('kHYPE')?.suppliedQty ?? 0;
  const wstHypeSupplied = bySymbol.get('wstHYPE')?.suppliedQty ?? 0;
  const beHypeSupplied = bySymbol.get('beHYPE')?.suppliedQty ?? 0;

  const whypeDebt = bySymbol.get('WHYPE')?.totalDebtQty ?? 0;
  const kHypeDebt = bySymbol.get('kHYPE')?.totalDebtQty ?? 0;
  const wstHypeDebt = bySymbol.get('wstHYPE')?.totalDebtQty ?? 0;
  const beHypeDebt = bySymbol.get('beHYPE')?.totalDebtQty ?? 0;

  const hasNonHypeCollateral = input.reserves.some(r => !r.isHypeCorrelated && r.suppliedQty > 0.0001);
  const hasNonWhypeDebt = input.reserves.some(r => r.symbol !== 'WHYPE' && r.totalDebtQty > 0.0001);

  // 确定 HYPE 基准美元单价（优先由唯一 WHYPE 债务在 HyperLend 预言机内的精确隐含单价导出，其次用外部传入 hypeMarkPxUsd）
  const impliedWhypeOraclePx = !hasNonWhypeDebt && whypeDebt > 0.01 && input.account.totalDebtUsd > 0
    ? input.account.totalDebtUsd / whypeDebt
    : (typeof input.hypeMarkPxUsd === 'number' && Number.isFinite(input.hypeMarkPxUsd) && input.hypeMarkPxUsd > 0
        ? input.hypeMarkPxUsd
        : null);

  let rateSource: HypeLstRateSource = 'par_fallback';
  let kRatio = 1.0;
  if (isSaneLstRatio(input.overrideKHypeRatio)) {
    kRatio = input.overrideKHypeRatio;
    rateSource = 'explicit_override';
  } else if (isSaneLstRatio(input.onchainKHypeRatio)) {
    kRatio = input.onchainKHypeRatio;
    rateSource = 'onchain_erc4626';
  } else if (
    !hasNonHypeCollateral
    && kHypeSupplied > 0.01
    && wstHypeSupplied <= 0.0001
    && whypeSupplied <= 0.0001
    && beHypeSupplied <= 0.0001
    && impliedWhypeOraclePx !== null
    && input.account.totalCollateralUsd > 0
  ) {
    const implied = (input.account.totalCollateralUsd / kHypeSupplied) / impliedWhypeOraclePx;
    if (isSaneLstRatio(implied)) {
      kRatio = implied;
      rateSource = 'oracle_implied';
    }
  }

  let wstRatio = 1.0;
  if (isSaneLstRatio(input.overrideWstHypeRatio)) {
    wstRatio = input.overrideWstHypeRatio;
    if (rateSource === 'par_fallback') rateSource = 'explicit_override';
  } else if (isSaneLstRatio(input.onchainWstHypeRatio)) {
    wstRatio = input.onchainWstHypeRatio;
    if (rateSource === 'par_fallback') rateSource = 'onchain_erc4626';
  } else if (
    !hasNonHypeCollateral
    && wstHypeSupplied > 0.01
    && kHypeSupplied <= 0.0001
    && whypeSupplied <= 0.0001
    && beHypeSupplied <= 0.0001
    && impliedWhypeOraclePx !== null
    && input.account.totalCollateralUsd > 0
  ) {
    const implied = (input.account.totalCollateralUsd / wstHypeSupplied) / impliedWhypeOraclePx;
    if (isSaneLstRatio(implied)) {
      wstRatio = implied;
      if (rateSource === 'par_fallback') rateSource = 'oracle_implied';
    }
  }

  const kHypeAsHype = kHypeSupplied * kRatio;
  const wstHypeAsHype = wstHypeSupplied * wstRatio;
  const grossLendingHypeLong = kHypeAsHype + wstHypeAsHype + beHypeSupplied + whypeSupplied;
  const grossLendingHypeDebt = whypeDebt + kHypeDebt * kRatio + wstHypeDebt * wstRatio + beHypeDebt;

  const internallyHedgedHype = Math.min(grossLendingHypeLong, grossLendingHypeDebt);
  const internalDebtHedgeRatioPct = grossLendingHypeLong > 0
    ? round2(Math.min(100, (internallyHedgedHype / grossLendingHypeLong) * 100))
    : 0;
  const netLendingHypeDelta = grossLendingHypeLong - grossLendingHypeDebt;

  const nativeHypeWallet = Math.max(0, input.walletBalances?.nativeHype ?? 0);
  const whypeWallet = Math.max(0, input.walletBalances?.whype ?? 0);
  const kHypeWallet = Math.max(0, input.walletBalances?.kHype ?? 0);
  const wstHypeWallet = Math.max(0, input.walletBalances?.wstHype ?? 0);
  const walletIdleHypeLong = nativeHypeWallet + whypeWallet + kHypeWallet * kRatio + wstHypeWallet * wstRatio;
  const totalOnChainNetHypeDelta = netLendingHypeDelta + walletIdleHypeLong;

  const eModeDetected = input.account.eModeCategoryId > 0
    || (grossLendingHypeLong > 0 && grossLendingHypeDebt > 0 && input.account.currentLiquidationThresholdPct >= 85);
  const isCorrelatedEModeLoop = grossLendingHypeLong > 0
    && grossLendingHypeDebt > 0
    && (eModeDetected || internalDebtHedgeRatioPct >= 50);

  return {
    kHypeToHypeRatio: round4(kRatio),
    wstHypeToHypeRatio: round4(wstRatio),
    rateSource,
    grossLendingHypeLong: round4(grossLendingHypeLong),
    grossLendingHypeDebt: round4(grossLendingHypeDebt),
    internallyHedgedHype: round4(internallyHedgedHype),
    internalDebtHedgeRatioPct,
    netLendingHypeDelta: round4(netLendingHypeDelta),
    walletIdleHypeLong: round4(walletIdleHypeLong),
    totalOnChainNetHypeDelta: round4(totalOnChainNetHypeDelta),
    isCorrelatedEModeLoop,
    breakdown: {
      kHypeSupplied: round4(kHypeSupplied),
      kHypeAsHype: round4(kHypeAsHype),
      wstHypeSupplied: round4(wstHypeSupplied),
      wstHypeAsHype: round4(wstHypeAsHype),
      whypeSupplied: round4(whypeSupplied),
      whypeDebt: round4(whypeDebt),
      nativeHypeWallet: round4(nativeHypeWallet),
      kHypeWallet: round4(kHypeWallet),
      wstHypeWallet: round4(wstHypeWallet),
      whypeWallet: round4(whypeWallet),
    },
  };
}

function decodeLstConvertToAssets(cell: { success: boolean; returnData: string } | undefined): number | null {
  if (!cell?.success || cell.returnData.length < 66) return null;
  try {
    const raw = decodeUint256At(cell.returnData, 0);
    const ratio = scaleUint256(raw, 18, 6);
    return isSaneLstRatio(ratio) ? ratio : null;
  } catch {
    return null;
  }
}

function decodeReserveData(
  spec: HyperLendReserveSpec,
  cell: { success: boolean; returnData: string } | undefined,
): HyperLendReservePosition | null {
  // ProtocolDataProvider.getUserReserveData 返回 9 个 word (9 * 64 + 2 = 578 字符；至少前 3 个余额 word = 194 字符)
  if (!cell?.success || cell.returnData.length < 2 + 64 * 3) return null;
  try {
    const aBalRaw = decodeUint256At(cell.returnData, 0);
    const sDebtRaw = decodeUint256At(cell.returnData, 1);
    const vDebtRaw = decodeUint256At(cell.returnData, 2);
    const hasRates = cell.returnData.length >= 2 + 64 * 9;
    const liqRateRay = hasRates ? decodeUint256At(cell.returnData, 5) : 0n;
    const varBorrowRateRay = hasRates ? decodeUint256At(cell.returnData, 6) : 0n;
    const usedAsCollateral = hasRates ? decodeUint256At(cell.returnData, 8) !== 0n : aBalRaw > 0n;

    const suppliedQty = scaleUint256(aBalRaw, spec.decimals, 6);
    const stableDebtQty = scaleUint256(sDebtRaw, spec.decimals, 6);
    const variableDebtQty = scaleUint256(vDebtRaw, spec.decimals, 6);
    // RAY = 1e27 -> 乘 100 转百分比即按 25 位小数缩放
    const supplyAprPct = scaleUint256(liqRateRay, 25, 2);
    const borrowAprPct = scaleUint256(varBorrowRateRay, 25, 2);

    return {
      symbol: spec.symbol,
      decimals: spec.decimals,
      isHypeCorrelated: spec.isHypeCorrelated,
      suppliedQty,
      stableDebtQty,
      variableDebtQty,
      totalDebtQty: round4(stableDebtQty + variableDebtQty),
      supplyAprPct,
      borrowAprPct,
      usedAsCollateral,
    };
  } catch {
    return null;
  }
}

/**
 * 通过单次原子 Multicall3 `eth_call` 读取指定 `0x` 地址在 HyperEVM (`chainId = 999`) 上的 HyperLend 账户概览、
 * E-Mode 状态、`kHYPE / wstHYPE / WHYPE` 存借明细与同地址钱包 HYPE 系余额。
 */
export async function readHyperLendAccount(
  walletAddress: string,
  options: HyperLendReadOptions = {},
): Promise<HyperLendReadResult> {
  const now = options.now ?? Date.now;
  const user = normalizeEvmAddress(walletAddress);
  if (!user) {
    return {
      status: 'unavailable',
      chainId: HYPEREVM_CHAIN_ID,
      errorCode: 'invalid_address',
      message: 'HyperEVM 地址格式无效',
      observedAt: now(),
      blockTimestampMs: null,
      account: null,
      reserves: [],
      hypeDelta: null,
    };
  }

  const userWord = encodeAddressWord(user);
  const oneEtherWord = encodeUint256Word(10n ** 18n);

  // Multicall3 调用布局：
  // [0] Pool.getUserAccountData(user) (必选)
  // [1] Pool.getUserEMode(user) (可选容错)
  // [2] kHYPE.convertToAssets(1e18) (可选容错)
  // [3] wstHYPE.convertToAssets(1e18) (可选容错)
  // [4..4+R-1] ProtocolDataProvider.getUserReserveData(reserve, user)
  // [4+R] Multicall3.getEthBalance(user) (原生 HYPE 余额)
  // [4+R+1..4+R+3] WHYPE / kHYPE / wstHYPE wallet balanceOf(user)
  const calls: EvmMulticallCall[] = [
    {
      target: HYPERLEND_CONTRACTS.pool,
      allowFailure: false,
      callData: encodeSelectorCall(EVM_SELECTORS.getUserAccountData, [userWord]),
    },
    {
      target: HYPERLEND_CONTRACTS.pool,
      allowFailure: true,
      callData: encodeSelectorCall(EVM_SELECTORS.getUserEMode, [userWord]),
    },
    {
      target: HYPERLEND_RESERVES[1]!.underlying, // kHYPE
      allowFailure: true,
      callData: encodeSelectorCall(EVM_SELECTORS.convertToAssets, [oneEtherWord]),
    },
    {
      target: HYPERLEND_RESERVES[2]!.underlying, // wstHYPE
      allowFailure: true,
      callData: encodeSelectorCall(EVM_SELECTORS.convertToAssets, [oneEtherWord]),
    },
    ...HYPERLEND_RESERVES.map((spec): EvmMulticallCall => ({
      target: HYPERLEND_CONTRACTS.protocolDataProvider,
      allowFailure: true,
      callData: encodeSelectorCall(EVM_SELECTORS.getUserReserveData, [encodeAddressWord(spec.underlying), userWord]),
    })),
    {
      target: HYPERLEND_CONTRACTS.multicall3,
      allowFailure: true,
      callData: encodeSelectorCall(EVM_SELECTORS.getEthBalance, [userWord]),
    },
    ...HYPEREVM_WALLET_HYPE_TOKENS.map((tok): EvmMulticallCall => ({
      target: tok.address,
      allowFailure: true,
      callData: encodeSelectorCall(EVM_SELECTORS.balanceOf, [userWord]),
    })),
  ];

  const batch = await executeFreshMulticall3('HyperEVM (HyperLend)', DEFAULT_HYPEREVM_RPC_URLS, calls, options);
  if (!batch.ok) {
    return {
      status: batch.status,
      chainId: HYPEREVM_CHAIN_ID,
      errorCode: batch.errorCode,
      message: batch.message,
      observedAt: batch.observedAt,
      blockTimestampMs: batch.blockTimestampMs,
      account: null,
      reserves: [],
      hypeDelta: null,
    };
  }

  const accountCell = batch.results[0];
  const decodedAccount = accountCell?.success ? decodeAaveUserAccountData(accountCell.returnData) : null;
  if (!decodedAccount) {
    return {
      status: 'unavailable',
      chainId: HYPEREVM_CHAIN_ID,
      errorCode: 'invalid_response',
      message: 'HyperEVM (HyperLend) 账户概览解码失败',
      observedAt: batch.observedAt,
      blockTimestampMs: batch.blockTimestampMs,
      account: null,
      reserves: [],
      hypeDelta: null,
    };
  }

  const eModeCell = batch.results[1];
  let eModeCategoryId = 0;
  if (eModeCell?.success && eModeCell.returnData.length >= 66) {
    try {
      const cat = decodeUint256At(eModeCell.returnData, 0);
      if (cat >= 0n && cat <= 255n) eModeCategoryId = Number(cat);
    } catch {
      eModeCategoryId = 0;
    }
  }

  const onchainKHypeRatio = decodeLstConvertToAssets(batch.results[2]);
  const onchainWstHypeRatio = decodeLstConvertToAssets(batch.results[3]);

  const reserveOffset = 4;
  const reserves: HyperLendReservePosition[] = [];
  for (let i = 0; i < HYPERLEND_RESERVES.length; i++) {
    const spec = HYPERLEND_RESERVES[i]!;
    const cell = batch.results[reserveOffset + i];
    const parsed = decodeReserveData(spec, cell);
    if (!parsed) {
      // L219 fail-closed：若账户实际持有抵押或债务，核心 HYPE 系储备明细任一读取失败时严禁按 0 替代！
      if (decodedAccount.hasPosition && spec.isHypeCorrelated) {
        return {
          status: 'unavailable',
          chainId: HYPEREVM_CHAIN_ID,
          errorCode: 'incomplete_reserves',
          message: `HyperLend ${spec.symbol} 存借明细读取失败，拒绝按零敞口核算`,
          observedAt: batch.observedAt,
          blockTimestampMs: batch.blockTimestampMs,
          account: null,
          reserves: [],
          hypeDelta: null,
        };
      }
      continue;
    }
    if (parsed.suppliedQty > 0 || parsed.totalDebtQty > 0) {
      reserves.push(parsed);
    }
  }

  const walletOffset = reserveOffset + HYPERLEND_RESERVES.length;
  const decodeWalletToken = (idx: number, decimals = 18): number => {
    const cell = batch.results[idx];
    if (!cell?.success || cell.returnData.length < 66) return 0;
    try {
      return scaleUint256(decodeUint256At(cell.returnData, 0), decimals, 6);
    } catch {
      return 0;
    }
  };
  const walletBalances = {
    nativeHype: decodeWalletToken(walletOffset, 18),
    whype: decodeWalletToken(walletOffset + 1, 18),
    kHype: decodeWalletToken(walletOffset + 2, 18),
    wstHype: decodeWalletToken(walletOffset + 3, 18),
  };

  const eModeActive = eModeCategoryId > 0
    || (decodedAccount.hasPosition && decodedAccount.currentLiquidationThresholdPct >= 85);
  const account: HyperLendAccountSummary = {
    ...decodedAccount,
    eModeCategoryId,
    eModeActive,
  };

  const hypeDelta = computeHyperLendHypeDelta({
    account,
    reserves,
    walletBalances,
    onchainKHypeRatio,
    onchainWstHypeRatio,
    overrideKHypeRatio: options.kHypeToHypeRatioOverride,
    overrideWstHypeRatio: options.wstHypeToHypeRatioOverride,
    hypeMarkPxUsd: options.hypeMarkPxUsd,
  });

  return {
    status: 'ok',
    chainId: HYPEREVM_CHAIN_ID,
    blockNumber: batch.blockNumber,
    blockTimestampMs: batch.blockTimestampMs,
    observedAt: batch.observedAt,
    account,
    reserves,
    hypeDelta,
  };
}
