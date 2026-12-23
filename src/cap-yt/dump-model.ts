// Cap 主力充币 Upbit 进度、待充值筹码与 Upbit 盘口微结构纯计算模型（无 I/O、零 node:*、零 42 位完整地址）。
// 前后端及只读令牌视图安全共享；字段名避开 read-redact 敏感标识键（address/wallet/walletId/account/txHash/url）。
import { shortHex } from './contracts.ts';

export const CAP_DUMP_ROUND_START_ISO = '2026-12-18T12:00:00.000Z';
export const CAP_DUMP_ROUND_START_MS = Date.parse(CAP_DUMP_ROUND_START_ISO);
export const CAP_DUMP_DEC17_BASELINE_CAP = 65_150_000;
export const CAP_DUMP_DEC17_BASELINE_CHANNELS = 7;
export const CAP_DUMP_KNOWN_UPBIT_CHANNELS = 8;
export const CAP_DUMP_BYBIT_INITIAL_STAGED_CAP = 49_500_000;
export const CAP_DUMP_UPBIT_MAX_AGE_MS = 180_000;
export const CAP_DUMP_ETH_GAS_READY_MIN = 0.002;
export const CAP_DUMP_ETH_GAS_TRIGGER_MIN = 0.005;
export const CAP_DUMP_ETH_GAS_REARM_MAX = 0.0005;
export const CAP_DUMP_MAX_CATCHUP_BLOCKS = 7_200;

export interface CapDumpHistoricalWave {
  id: string;
  label: string;
  windowText: string;
  depositedCap: number;
  upbitChannels: number;
  outcome: string;
}

export const CAP_DUMP_HISTORICAL_WAVES: readonly CapDumpHistoricalWave[] = [
  { id: 'aug06', label: '第 1 轮 · 上线换手', windowText: '08/05–08/08', depositedCap: 25_420_000, upbitChannels: 6, outcome: '首日巨量换手' },
  { id: 'sep23', label: '第 2 轮 · 冲高压盘', windowText: '09/22–09/26', depositedCap: 30_000_000, upbitChannels: 3, outcome: '冲高 74 KRW 压盘' },
  { id: 'oct13', label: '第 3 轮 · 暴跌 -39%', windowText: '10/12–10/17', depositedCap: 38_310_000, upbitChannels: 7, outcome: '163 → 99.7 KRW (-39%)' },
  { id: 'nov05', label: '第 4 轮 · 见顶回落', windowText: '11/04–11/07', depositedCap: 17_630_000, upbitChannels: 6, outcome: '152 KRW 见顶回落' },
  { id: 'dec17', label: '第 5 轮 · 上次暴跌 -44%', windowText: '12/17–12/18', depositedCap: 65_150_000, upbitChannels: 7, outcome: '182 → 103 KRW (-44%)' },
] as const;

export type CapDumpClusterGroup = 'core' | 'exchange_hot' | 'watch';
export type CapDumpClusterRole = 'multisig' | 'staged' | 'transit' | 'residual' | 'router' | 'exchange_hot' | 'watch';

export interface CapDumpWalletMeta {
  key: string;
  group: CapDumpClusterGroup;
  role: CapDumpClusterRole;
  roleLabel: string;
  addrShort: string;
  watchEthGas: boolean;
  note: string;
}

/** 仅含短标签与角色说明的追踪钱包元数据（零 42 位地址，前后端与告警引擎安全共享）。 */
export const CAP_DUMP_WALLET_META: readonly CapDumpWalletMeta[] = [
  { key: 'safe_6b00', group: 'core', role: 'multisig', roleLabel: '主力 Safe 多签', addrShort: '0x6b00…d596', watchEthGas: false, note: '12/19 向 Bybit 充 4,950 万、向 0x27e8/0x6c40 各发 500 万' },
  { key: 'burner_6c40', group: 'core', role: 'staged', roleLabel: '已装弹待发新仓', addrShort: '0x6c40…9dd5', watchEthGas: true, note: '12/19 领好 ETH Gas 并装入 500 万 CAP，尚未动用' },
  { key: 'burner_27e8', group: 'core', role: 'transit', roleLabel: '本轮活跃分批仓', addrShort: '0x27e8…f3ae', watchEthGas: true, note: '12/19–21 已分 10 笔向 Upbit 充入 984 万 CAP' },
  { key: 'res_0de2', group: 'core', role: 'residual', roleLabel: '12/17 残留分仓 #1', addrShort: '0x0de2…fc6d', watchEthGas: true, note: '12/17 暴跌波段曾向 Upbit 充入 611 万 CAP' },
  { key: 'res_3c4b', group: 'core', role: 'residual', roleLabel: '12/17 残留分仓 #2', addrShort: '0x3c4b…97f0', watchEthGas: true, note: '12/17 暴跌波段曾向 Upbit 充入 916 万 CAP' },
  { key: 'res_1f53', group: 'core', role: 'residual', roleLabel: '12/17 残留分仓 #3', addrShort: '0x1f53…703f', watchEthGas: true, note: '12/17 暴跌波段曾向 Upbit 充入 100 万 CAP' },
  { key: 'res_ff7d', group: 'core', role: 'residual', roleLabel: '12/17 残留分仓 #4', addrShort: '0xff7d…6c50', watchEthGas: true, note: '12/17 暴跌波段曾向 Upbit 充入 100 万 CAP' },
  { key: 'res_434d', group: 'core', role: 'residual', roleLabel: '12/17 残留分仓 #5', addrShort: '0x434d…2093', watchEthGas: true, note: '12/17 暴跌波段曾向 Upbit 充入 300 万 CAP' },
  { key: 'bithumb_01f9', group: 'exchange_hot', role: 'router', roleLabel: 'Bithumb 专用通道', addrShort: '0x01f9…0a43', watchEthGas: false, note: '单独展示不计核心合计；12/17 曾向 Upbit 路由 3,626 万 CAP' },
  { key: 'upbit_hot', group: 'exchange_hot', role: 'exchange_hot', roleLabel: 'Upbit 热钱包', addrShort: '0xbda4…cc6e', watchEthGas: false, note: 'Upbit 归集与提现热钱包，用于观测全所净流向' },
  { key: 'watch_7a84', group: 'watch', role: 'watch', roleLabel: '同期 Bybit 提币观察仓', addrShort: '0x7a84…f6ee', watchEthGas: true, note: '单独观察区不计核心合计；12/18 与主力同期从 Bybit 提币' },
] as const;

export interface CapDumpBaselineSpec {
  roundStartIso: string;
  anchorBlock: number;
  anchorAtIso: string;
  anchorDepositedCap: number;
  anchorDepositTxCount: number;
  anchorActiveChannels: readonly string[];
  anchorUpbitHotExternalInCap: number;
  anchorUpbitHotExternalOutCap: number;
  anchorBybitTrackedOutflowCap: number;
  baselineDec17Cap: number;
  baselineDec17Channels: number;
  knownChannels: number;
  bybitInitialStagedCap: number;
}

/** 经链上核验的冷启动锚点（截至主网区块 #26680988 / 2026-12-21T19:55:50Z）。 */
export const CAP_DUMP_BASELINE: CapDumpBaselineSpec = {
  roundStartIso: CAP_DUMP_ROUND_START_ISO,
  anchorBlock: 26_680_988,
  anchorAtIso: '2026-12-21T19:55:50.000Z',
  anchorDepositedCap: 9_840_000,
  anchorDepositTxCount: 10,
  anchorActiveChannels: ['upbit_dep_62fe'],
  anchorUpbitHotExternalInCap: 10_490_000,
  anchorUpbitHotExternalOutCap: 37_670_000,
  anchorBybitTrackedOutflowCap: 5_000_000,
  baselineDec17Cap: CAP_DUMP_DEC17_BASELINE_CAP,
  baselineDec17Channels: CAP_DUMP_DEC17_BASELINE_CHANNELS,
  knownChannels: CAP_DUMP_KNOWN_UPBIT_CHANNELS,
  bybitInitialStagedCap: CAP_DUMP_BYBIT_INITIAL_STAGED_CAP,
};

/** 链上 Multicall3 读取到的单钱包脱敏余额（按 key 索引，零 42 位地址）。 */
export interface OnchainDumpWalletRead {
  key: string;
  capBalance: number | null;
  ethBalance: number | null;
}

/** 脱敏后的 $CAP 链上异动信号（仅含角色名、短地址与紧凑指纹，可直接交给告警引擎、视图与 SQLite）。 */
export interface SanitizedCapTransferSignal {
  eventId: string;
  blockNumber: number;
  logIndex: number;
  at: number | null;
  amountCap: number;
  txShort: string;
  srcKey: string | null;
  srcGroup: CapDumpClusterGroup | null;
  srcLabel: string;
  srcTag: string;
  srcShort: string;
  srcIsSafe: boolean;
  srcIsTrackedOutflowSource: boolean;
  srcIsBybitHot: boolean;
  srcIsUpbitHot: boolean;
  srcIsUpbitCold: boolean;
  srcIsKnownUpbitDeposit: boolean;
  dstKey: string | null;
  dstGroup: CapDumpClusterGroup | null;
  dstLabel: string;
  dstTag: string;
  dstShort: string;
  dstIsKnownUpbitDeposit: boolean;
  dstIsUpbitHot: boolean;
  dstIsUpbitCold: boolean;
  dstIsBybitStaging: boolean;
  dstIsCoreWallet: boolean;
}

export interface CapDumpScanBatch {
  signals: readonly SanitizedCapTransferSignal[];
  scannedFromBlock: number;
  scannedToBlock: number;
  headBlock: number;
  truncated: boolean;
  droppedBlocks: number;
  endpointLabel: string;
}

export interface CapDumpWalletView {
  key: string;
  group: CapDumpClusterGroup;
  role: CapDumpClusterRole;
  roleLabel: string;
  addrShort: string;
  capBalance: number | null;
  capValueUsd: number | null;
  ethBalance: number | null;
  gasReady: boolean | null;
  note: string;
}

export type CapDumpFlowKind = 'upbit_deposit' | 'safe_outflow' | 'bybit_to_cluster' | 'upbit_hot_in' | 'upbit_hot_out';

export interface CapDumpFlowEventView {
  eventId: string;
  kind: CapDumpFlowKind;
  blockNumber: number;
  at: number | null;
  amountCap: number;
  amountUsd: number | null;
  srcKey: string | null;
  srcLabel: string;
  dstKey: string | null;
  dstLabel: string;
  dstChannelTag: string | null;
  txShort: string;
  viaTwoHop?: boolean;
}

export interface CapDumpUpbitMarketInput {
  fetchedAt: number;
  /** KRW-CAP order book clock, independent of the two tickers. */
  exchangeTimestamp: number | null;
  tickerAt?: number | null;
  fxAt?: number | null;
  krwUsdt: number | null;
  priceKrw: number | null;
  change24hPct: number | null;
  volume24hCap: number | null;
  volume24hKrw: number | null;
  bestBidKrw: number | null;
  bestAskKrw: number | null;
  levels: number;
  bids: ReadonlyArray<{ priceKrw: number; sizeCap: number }>;
  asks: ReadonlyArray<{ priceKrw: number; sizeCap: number }>;
  usedFallbackBook?: boolean;
}

export interface CapDumpUpbitMarketView {
  ok: boolean;
  fetchedAt: number | null;
  /** KRW-CAP order book clock, independent of the two tickers. */
  exchangeTimestamp: number | null;
  tickerAt?: number | null;
  fxAt?: number | null;
  krwUsdt: number | null;
  priceKrw: number | null;
  priceUsd: number | null;
  refPriceUsd: number | null;
  refPriceSource: string | null;
  premiumPct: number | null;
  change24hPct: number | null;
  volume24hCap: number | null;
  volume24hUsd: number | null;
  bestBidKrw: number | null;
  bestAskKrw: number | null;
  spreadBps: number | null;
  levels: number;
  bid2Cap: number | null;
  bid2Usd: number | null;
  bid2Complete: boolean;
  bid5Cap: number | null;
  bid5Usd: number | null;
  bid5Complete: boolean;
  ask2Cap: number | null;
  ask2Usd: number | null;
  ask2Complete: boolean;
  ask5Cap: number | null;
  ask5Usd: number | null;
  ask5Complete: boolean;
  /** 本页显式标明 USD 折算口径，避免与银行法定汇率混淆。 */
  fxBasisLabel: string;
}

export type CapDumpScanState = 'idle' | 'live' | 'catching_up' | 'gap_detected' | 'error';

export interface CapDumpScanStatusView {
  state: CapDumpScanState;
  lastScannedBlock: number | null;
  headBlock: number | null;
  behindBlocks: number;
  gapBlocks: number;
  ledgerComplete: boolean;
  lastScanAt: number | null;
  error: string | null;
  discoveredChannels: number;
}

export interface CapDumpProgressView {
  roundStartIso: string;
  anchorBlock: number;
  anchorAtIso: string;
  depositedCap: number;
  depositedUsd: number | null;
  depositTxCount: number;
  activeChannels: number;
  knownChannels: number;
  baselineDec17Cap: number;
  baselineDec17Channels: number;
  progressVsDec17Pct: number;
  upbitHotExternalInCap: number;
  upbitHotExternalOutCap: number;
  upbitHotNetExternalCap: number;
  ledgerComplete: boolean;
}

export interface CapDumpInventorySummaryView {
  corePendingCap: number | null;
  corePendingUsd: number | null;
  coreReadCount: number;
  coreTotalCount: number;
  safeCap: number | null;
  stagedNewCap: number | null;
  residualCap: number | null;
  routerCap: number | null;
  watchCap: number | null;
  upbitHotCap: number | null;
  bybitEstimate: {
    initialStagedCap: number;
    trackedOutflowCap: number;
    estimatedRemainingCap: number;
    estimatedRemainingUsd: number | null;
    isEstimate: true;
    note: string;
  };
  /** 仅当链上核心余额全部读通时计算的综合悬顶参考（链上核心 + Bybit 滞留估算）。 */
  combinedOverhangEstimateCap: number | null;
}

export interface CapYtDumpMonitorView {
  progress: CapDumpProgressView;
  inventory: CapDumpInventorySummaryView;
  wallets: CapDumpWalletView[];
  upbit: CapDumpUpbitMarketView;
  recentEvents: CapDumpFlowEventView[];
  historicalWaves: readonly CapDumpHistoricalWave[];
  scan: CapDumpScanStatusView;
}

function roundD(value: number | null, digits = 2): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

export function emptyUpbitMarketView(): CapDumpUpbitMarketView {
  return {
    ok: false,
    fetchedAt: null,
    exchangeTimestamp: null,
    krwUsdt: null,
    priceKrw: null,
    priceUsd: null,
    refPriceUsd: null,
    refPriceSource: null,
    premiumPct: null,
    change24hPct: null,
    volume24hCap: null,
    volume24hUsd: null,
    bestBidKrw: null,
    bestAskKrw: null,
    spreadBps: null,
    levels: 0,
    bid2Cap: null,
    bid2Usd: null,
    bid2Complete: false,
    bid5Cap: null,
    bid5Usd: null,
    bid5Complete: false,
    ask2Cap: null,
    ask2Usd: null,
    ask2Complete: false,
    ask5Cap: null,
    ask5Usd: null,
    ask5Complete: false,
    fxBasisLabel: '按 Upbit KRW-USDT 折算',
  };
}

/**
 * 纯函数计算 Upbit KRW-CAP 盘口深度、USD 折算价与相对全球参考价溢价（L093/L208/L217）。
 * 任一侧价格过期或无效时，premiumPct 严格返回 null；30 档未覆盖到 -2%/-5% 时完整度标记为 false。
 */
export function buildUpbitMarketView(params: {
  raw: CapDumpUpbitMarketInput | null;
  upbitOk: boolean;
  refPriceUsd: number | null;
  refPriceSource: string | null;
  refPriceFresh: boolean;
}): CapDumpUpbitMarketView {
  const { raw, upbitOk, refPriceUsd, refPriceSource, refPriceFresh } = params;
  if (!raw || !upbitOk) {
    return emptyUpbitMarketView();
  }
  const krwUsdt = raw.krwUsdt !== null && Number.isFinite(raw.krwUsdt) && raw.krwUsdt > 0 ? raw.krwUsdt : null;
  const priceKrw = raw.priceKrw !== null && Number.isFinite(raw.priceKrw) && raw.priceKrw > 0 ? raw.priceKrw : null;
  const priceUsd = priceKrw !== null && krwUsdt !== null ? priceKrw / krwUsdt : null;
  const validRef = refPriceFresh && refPriceUsd !== null && Number.isFinite(refPriceUsd) && refPriceUsd > 0 ? refPriceUsd : null;
  const premiumPct = priceUsd !== null && validRef !== null ? ((priceUsd - validRef) / validRef) * 100 : null;
  const volume24hCap = raw.volume24hCap !== null && Number.isFinite(raw.volume24hCap) && raw.volume24hCap >= 0 ? raw.volume24hCap : null;
  const volume24hUsd = raw.volume24hKrw !== null && Number.isFinite(raw.volume24hKrw) && raw.volume24hKrw >= 0 && krwUsdt !== null
    ? raw.volume24hKrw / krwUsdt
    : (volume24hCap !== null && priceUsd !== null ? volume24hCap * priceUsd : null);

  const cleanBids = raw.bids
    .filter(b => Number.isFinite(b.priceKrw) && b.priceKrw > 0 && Number.isFinite(b.sizeCap) && b.sizeCap > 0)
    .sort((a, b) => b.priceKrw - a.priceKrw);
  const cleanAsks = raw.asks
    .filter(a => Number.isFinite(a.priceKrw) && a.priceKrw > 0 && Number.isFinite(a.sizeCap) && a.sizeCap > 0)
    .sort((a, b) => a.priceKrw - b.priceKrw);

  const bestBidKrw = cleanBids[0]?.priceKrw ?? (raw.bestBidKrw !== null && raw.bestBidKrw > 0 ? raw.bestBidKrw : null);
  const bestAskKrw = cleanAsks[0]?.priceKrw ?? (raw.bestAskKrw !== null && raw.bestAskKrw > 0 ? raw.bestAskKrw : null);
  const validBook = bestBidKrw !== null && bestAskKrw !== null && bestAskKrw >= bestBidKrw;
  const midKrw = validBook ? (bestBidKrw + bestAskKrw) / 2 : null;
  const spreadBps = validBook && midKrw !== null && midKrw > 0 ? ((bestAskKrw - bestBidKrw) / midKrw) * 10_000 : null;

  let bid2Cap: number | null = null;
  let bid2Usd: number | null = null;
  let bid2Complete = false;
  let bid5Cap: number | null = null;
  let bid5Usd: number | null = null;
  let bid5Complete = false;
  let ask2Cap: number | null = null;
  let ask2Usd: number | null = null;
  let ask2Complete = false;
  let ask5Cap: number | null = null;
  let ask5Usd: number | null = null;
  let ask5Complete = false;

  if (validBook && midKrw !== null) {
    const bid2Floor = midKrw * 0.98;
    const bid5Floor = midKrw * 0.95;
    const ask2Ceil = midKrw * 1.02;
    const ask5Ceil = midKrw * 1.05;

    let b2c = 0; let b2k = 0;
    let b5c = 0; let b5k = 0;
    for (const lvl of cleanBids) {
      if (lvl.priceKrw >= bid2Floor) { b2c += lvl.sizeCap; b2k += lvl.sizeCap * lvl.priceKrw; }
      if (lvl.priceKrw >= bid5Floor) { b5c += lvl.sizeCap; b5k += lvl.sizeCap * lvl.priceKrw; }
    }
    let a2c = 0; let a2k = 0;
    let a5c = 0; let a5k = 0;
    for (const lvl of cleanAsks) {
      if (lvl.priceKrw <= ask2Ceil) { a2c += lvl.sizeCap; a2k += lvl.sizeCap * lvl.priceKrw; }
      if (lvl.priceKrw <= ask5Ceil) { a5c += lvl.sizeCap; a5k += lvl.sizeCap * lvl.priceKrw; }
    }

    const lowestBid = cleanBids[cleanBids.length - 1]?.priceKrw ?? null;
    const highestAsk = cleanAsks[cleanAsks.length - 1]?.priceKrw ?? null;
    const exhaustedBids = cleanBids.length > 0 && cleanBids.length < 15;
    const exhaustedAsks = cleanAsks.length > 0 && cleanAsks.length < 15;

    bid2Cap = roundD(b2c, 2);
    bid2Usd = krwUsdt !== null ? roundD(b2k / krwUsdt, 2) : null;
    bid2Complete = (lowestBid !== null && lowestBid <= bid2Floor) || exhaustedBids;

    bid5Cap = roundD(b5c, 2);
    bid5Usd = krwUsdt !== null ? roundD(b5k / krwUsdt, 2) : null;
    bid5Complete = (lowestBid !== null && lowestBid <= bid5Floor) || exhaustedBids;

    ask2Cap = roundD(a2c, 2);
    ask2Usd = krwUsdt !== null ? roundD(a2k / krwUsdt, 2) : null;
    ask2Complete = (highestAsk !== null && highestAsk >= ask2Ceil) || exhaustedAsks;

    ask5Cap = roundD(a5c, 2);
    ask5Usd = krwUsdt !== null ? roundD(a5k / krwUsdt, 2) : null;
    ask5Complete = (highestAsk !== null && highestAsk >= ask5Ceil) || exhaustedAsks;
  }

  return {
    ok: true,
    fetchedAt: raw.fetchedAt,
    exchangeTimestamp: raw.exchangeTimestamp,
    tickerAt: raw.tickerAt,
    fxAt: raw.fxAt,
    krwUsdt: roundD(krwUsdt, 2),
    priceKrw: roundD(priceKrw, 4),
    priceUsd: roundD(priceUsd, 5),
    refPriceUsd: roundD(validRef, 5),
    refPriceSource: validRef !== null ? refPriceSource : null,
    premiumPct: roundD(premiumPct, 2),
    change24hPct: roundD(raw.change24hPct, 2),
    volume24hCap: roundD(volume24hCap, 2),
    volume24hUsd: roundD(volume24hUsd, 2),
    bestBidKrw: roundD(bestBidKrw, 4),
    bestAskKrw: roundD(bestAskKrw, 4),
    spreadBps: roundD(spreadBps, 1),
    levels: Math.max(cleanBids.length, cleanAsks.length, raw.levels),
    bid2Cap,
    bid2Usd,
    bid2Complete,
    bid5Cap,
    bid5Usd,
    bid5Complete,
    ask2Cap,
    ask2Usd,
    ask2Complete,
    ask5Cap,
    ask5Usd,
    ask5Complete,
    fxBasisLabel: '按 Upbit KRW-USDT 折算',
  };
}

/** 汇总核心待充值筹码、路由/观察仓与 Bybit 滞留估算（L093：核心 8 仓未全读通时核心合计保持 null）。 */
export function buildCapDumpInventorySummary(params: {
  wallets: readonly CapDumpWalletView[];
  bybitTrackedOutflowCap: number;
  refPriceUsd: number | null;
}): CapDumpInventorySummaryView {
  const { wallets, bybitTrackedOutflowCap, refPriceUsd } = params;
  const usdPrice = refPriceUsd !== null && Number.isFinite(refPriceUsd) && refPriceUsd > 0 ? refPriceUsd : null;
  const byKey = new Map(wallets.map(w => [w.key, w]));
  const coreWallets = wallets.filter(w => w.group === 'core');
  let coreReadCount = 0;
  let coreSum = 0;
  for (const w of coreWallets) {
    if (w.capBalance !== null && Number.isFinite(w.capBalance)) {
      coreReadCount += 1;
      coreSum += w.capBalance;
    }
  }
  const coreComplete = coreWallets.length > 0 && coreReadCount === coreWallets.length;
  const corePendingCap = coreComplete ? roundD(coreSum, 2) : null;
  const corePendingUsd = corePendingCap !== null && usdPrice !== null ? roundD(corePendingCap * usdPrice, 2) : null;

  const safeCap = byKey.get('safe_6b00')?.capBalance ?? null;
  const stagedNewCap = byKey.get('burner_6c40')?.capBalance ?? null;
  const residualWallets = coreWallets.filter(w => w.role === 'transit' || w.role === 'residual');
  let residualComplete = residualWallets.length > 0;
  let residualSum = 0;
  for (const w of residualWallets) {
    if (w.capBalance === null || !Number.isFinite(w.capBalance)) {
      residualComplete = false;
      break;
    }
    residualSum += w.capBalance;
  }
  const residualCap = residualComplete ? roundD(residualSum, 2) : null;
  const routerCap = byKey.get('bithumb_01f9')?.capBalance ?? null;
  const watchCap = byKey.get('watch_7a84')?.capBalance ?? null;
  const upbitHotCap = byKey.get('upbit_hot')?.capBalance ?? null;

  const trackedOut = Math.max(0, roundD(bybitTrackedOutflowCap, 2) ?? 0);
  const estRemain = Math.max(0, roundD(CAP_DUMP_BYBIT_INITIAL_STAGED_CAP - trackedOut, 2) ?? 0);
  const estRemainUsd = usdPrice !== null ? roundD(estRemain * usdPrice, 2) : null;
  const combinedOverhangEstimateCap = corePendingCap !== null ? roundD(corePendingCap + estRemain, 2) : null;

  return {
    corePendingCap,
    corePendingUsd,
    coreReadCount,
    coreTotalCount: coreWallets.length,
    safeCap,
    stagedNewCap,
    residualCap,
    routerCap,
    watchCap,
    upbitHotCap,
    bybitEstimate: {
      initialStagedCap: CAP_DUMP_BYBIT_INITIAL_STAGED_CAP,
      trackedOutflowCap: trackedOut,
      estimatedRemainingCap: estRemain,
      estimatedRemainingUsd: estRemainUsd,
      isEstimate: true,
      note: '基于 12/19 转入 4,950 万扣除已追踪提币估算，交易所内部成交不可链上核实',
    },
    combinedOverhangEstimateCap,
  };
}

/** 构造对外展示用的事件短标签，保障绝不暴露 42 位地址或 64 位哈希。 */
export function safeDumpShort(hex: string): string {
  return shortHex(hex, 6, 4);
}

/** 当 Upbit、ETH RPC 或参考价过期时，清空依赖有效时间的派生盘口、链上实读余额与美元估值（供后端重建与前端 capYtDisplayAt 共用）。 */
export function expireDumpMonitorAt(
  dump: CapYtDumpMonitorView | undefined,
  upbitOk: boolean,
  priceOk: boolean,
  refPriceUsd: number | null,
  refPriceSource: string | null,
  rpcOk: boolean,
): CapYtDumpMonitorView | undefined {
  if (!dump) return undefined;
  let nextUpbit = dump.upbit;
  if (!upbitOk) {
    nextUpbit = emptyUpbitMarketView();
  } else if (!priceOk || refPriceUsd === null || !Number.isFinite(refPriceUsd) || refPriceUsd <= 0) {
    nextUpbit = { ...dump.upbit, refPriceUsd: null, refPriceSource: null, premiumPct: null };
  } else if (dump.upbit.ok) {
    // The global reference may switch venues even while Upbit's ticker or FX is unavailable.
    const prem = dump.upbit.priceUsd === null ? null : ((dump.upbit.priceUsd - refPriceUsd) / refPriceUsd) * 100;
    nextUpbit = { ...dump.upbit, refPriceUsd: roundD(refPriceUsd, 5), refPriceSource, premiumPct: roundD(prem, 2) };
  }
  const usdPrice = priceOk && refPriceUsd !== null && refPriceUsd > 0 ? refPriceUsd : null;
  const calcUsd = (cap: number | null): number | null =>
    cap !== null && usdPrice !== null ? roundD(cap * usdPrice, 2) : null;
  const nextWallets: CapDumpWalletView[] = rpcOk
    ? dump.wallets.map(w => ({
        ...w,
        capValueUsd: calcUsd(w.capBalance),
      }))
    : dump.wallets.map(w => ({
        ...w,
        capBalance: null,
        capValueUsd: null,
        ethBalance: null,
        gasReady: null,
      }));
  const nextInventory: CapDumpInventorySummaryView = rpcOk
    ? {
        ...dump.inventory,
        corePendingUsd: calcUsd(dump.inventory.corePendingCap),
        bybitEstimate: {
          ...dump.inventory.bybitEstimate,
          estimatedRemainingUsd: calcUsd(dump.inventory.bybitEstimate.estimatedRemainingCap),
        },
      }
    : buildCapDumpInventorySummary({
        wallets: nextWallets,
        bybitTrackedOutflowCap: dump.inventory.bybitEstimate.trackedOutflowCap,
        refPriceUsd: usdPrice,
      });
  return {
    ...dump,
    progress: {
      ...dump.progress,
      depositedUsd: calcUsd(dump.progress.depositedCap),
    },
    inventory: nextInventory,
    wallets: nextWallets,
    upbit: nextUpbit,
    recentEvents: dump.recentEvents.map(ev => ({
      ...ev,
      amountUsd: calcUsd(ev.amountCap),
    })),
  };
}
