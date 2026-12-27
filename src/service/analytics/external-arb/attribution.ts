// 外部与链上套利纯本地归因聚合引擎（docs/analytics.md）：
// - 零外网请求：仅读取 analytics-external-arb.sqlite 本地缓存与自动化排重键
// - 防误算：CCIP 跨链单边流隔离、Morpho 未还债务不计盈利、链上配对成本法不按 0 成本虚计无本链成本的卖出
// - 防双计：自动剔除命中 apyx-exec / apyx-flash-loop 的链上 txHash 与 Binance STRCUSDT orderId
import {
  round2,
  round4,
  windowBounds,
  type DataQualityLevel,
  type StrategyAttributionRow,
} from '../types.ts';
import { addressHash, type ExternalArbStore } from './store.ts';
import { RH_HISTORY, rhStreamKey } from './rh-history.ts';
import { isCalibrationStreamKey } from './schedule.ts';
import { SYMBOL_TARGETS } from './binance-sync.ts';
import { morphoInterest } from './morpho-interest.ts';
import { bridgePairs, readWalletLedger } from './wallet-ledger.ts';
import { TokenAmount } from './ethereum-sync.ts';
import { formatBridgeQty, maskEvmAddress } from './types.ts';
import type {
  CalibrationCompleteness,
  DiscoveredSourceView,
  ExternalArbCalibrationSummary,
  ExternalArbDedupKeys,
  ExternalArbOverviewBadge,
  ExternalArbRange,
  ExternalArbReport,
  ExternalArbSnapshotNote,
  ExternalArbStrategy,
  ExternalArbStrategySummary,
  ExternalArbSyncState,
  ExternalArbVenueBreakdown,
  HyperliquidWalletCalibrationView,
  LighterWalletCalibrationView,
  OnchainProtocol,
  OnchainProtocolBreakdown,
  OnchainTxRow,
  SyncCursorRecord,
  VariationalSettlementPoolView,
  VenueFillRow,
  VenueFundingRow,
  WatchWalletView,
} from './types.ts';

const PROTOCOL_LABELS: Record<OnchainProtocol | 'eth_gas', string> = {
  uniswap_v4: 'Uniswap V4 单边/区间 LP',
  uniswap_v3: 'Uniswap V3 LP',
  pancake_v3: 'Pancake V3 LP',
  curve_apx: 'Curve apxUSD/apyUSD 池',
  pendle_v4: 'Pendle Router V4 (PT/YT)',
  morpho_blue: 'Morpho Blue 循环贷',
  aggregator_swap: 'CoW / Kyber / 1inch / 聚合器',
  unlock_receipt: 'Vault Unlock 赎回 (apyUSD→apxUSD)',
  merkl_reward: 'Merkl 链上激励',
  ccip_bridge: 'Chainlink CCIP / 跨链路由',
  bsc_swap: 'BSC 现货兑换（未扣 BNB Gas）',
  transfer: '其他转账',
  other_apx: '其他生态合约',
  eth_gas: 'Ethereum Gas 成本',
};

const VENUE_LABELS: Record<string, string> = {
  hyperliquid: 'Hyperliquid DEX',
  binance: 'Binance 合约',
  lighter: 'Lighter 主网',
  'rh-lighter': 'Lighter RH',
  ethereum: '以太坊主网',
  bsc: 'BSC',
  variational: 'Variational (Arbitrum)',
};

const EMPTY_CALIBRATION: ExternalArbCalibrationSummary = {
  hyperliquid: [],
  lighter: [],
  variationalPools: [],
  hasIncompleteTrees: false,
  hasMartingaleCritical: false,
  hasMartingaleWatch: false,
  hasSpotPerpIllusion: false,
  hasSubaccountConcealment: false,
};

function fmtSignedUsdInline(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  const sign = val > 0 ? '+' : val < 0 ? '-' : '';
  return `${sign}$${Math.abs(val).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtMultipleInline(val: number | null): string {
  if (val === null || !Number.isFinite(val)) return '—';
  return `${val.toFixed(2)}x`;
}

function readOnchainDeltas(tx: OnchainTxRow) {
  let susdat = 0;
  let unpricedFlow = true;
  let exact: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(tx.otherTokenFlowsJson);
    if (typeof parsed?.sUSDat === 'number' && Number.isFinite(parsed.sUSDat)) susdat = parsed.sUSDat;
    // 历史 LP 流水可能仍标作 lp_remove。除已单独核算的 sUSDat 外，不假设其他代币没有价值。
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      unpricedFlow = Object.keys(parsed).some(k => k !== 'sUSDat' || parsed[k] !== susdat);
    }
    if ((tx.ccipFlagged || tx.protocol === 'ccip_bridge') && parsed?.bridgeAmounts) {
      exact = parsed.bridgeAmounts;
    }
  } catch { /* 旧记录缺少附加流水时仍使用已落库的数值列 */ }
  const amount = (key: string, fallback: number) => {
    const value = exact?.[key];
    return typeof value === 'string' && /^-?\d{1,85}(?:\.\d{1,36})?$/.test(value) && Number(value) === fallback
      ? value : fallback;
  };
  return {
    stable: amount('stable', tx.usdcDelta), apx: amount('apx', tx.apxDelta),
    apy: amount('apy', tx.apyDelta), susdat: amount('susdat', susdat), unpricedFlow,
  };
}

interface VenueAgg {
  venues: ExternalArbVenueBreakdown[];
  grossPnlUsd: number | null;
  feesUsd: number | null;
  fundingUsd: number | null;
  netPnlUsd: number | null;
  fillCount: number;
  twapFillCount: number;
  excludedAutomatedFillCount: number;
  incomplete: boolean;
}

type FundingOwner = 'automatic' | 'manual' | 'unknown';
type StrcBalances = Map<NonNullable<VenueFillRow['positionSide']>, InstanceType<typeof TokenAmount>>;

function coversStrc(stream: SyncCursorRecord | undefined, account: string, revision: string | null | undefined,
  from: number, through: number): boolean {
  return Boolean(revision && stream?.strcVerified && stream.venue === 'binance' && stream.accountRef === account
    && stream.strategy === 'apyx-onchain-arb' && stream.credentialRev === revision && stream.status === 'ok'
    && !stream.truncated && stream.lastSuccessAt !== null && stream.cursorMs >= through
    && stream.coveredFromMs && stream.coveredFromMs > 0 && stream.coveredFromMs <= from);
}

// 同一凭据、账户与标的的两组流水均按时间升序。切换展示窗口不改变零仓起点，也不反推较早的持仓。
function strcFundingOwners(fills: VenueFillRow[], fundings: Array<VenueFundingRow & { zeroStartMs: number | null }>,
  keys: ExternalArbDedupKeys, historyComplete: (row: VenueFundingRow, start: number) => boolean) {
  const owners = new Map<string, FundingOwner>();
  const scope = (row: VenueFillRow | VenueFundingRow) => JSON.stringify([row.credentialRev, row.accountRef, row.symbol]);
  const accounts = new Map<string, {
    trades: VenueFillRow[]; cursor: number;
    balance?: { start: number; incomplete: boolean; automatic: StrcBalances; manual: StrcBalances };
  }>();
  for (const fill of fills) {
    if (fill.venue !== 'binance') continue;
    const id = scope(fill);
    let account = accounts.get(id);
    if (!account) {
      account = { trades: [], cursor: 0 };
      accounts.set(id, account);
    }
    account.trades.push(fill);
  }
  for (const funding of fundings) {
    if (funding.venue !== 'binance') continue;
    const start = funding.zeroStartMs;
    const account = accounts.get(scope(funding));
    owners.set(funding.fundingKey, 'unknown');
    if (!account || !funding.strcVerified || !funding.credentialRev || !start || funding.amountUsd === null
        || keys.missingOrderEvidence || !historyComplete(funding, start)) continue;
    if (account.balance?.start !== start) {
      account.balance = { start, incomplete: false, automatic: new Map(), manual: new Map() };
    }
    const held = account.balance;
    while (account.cursor < account.trades.length && account.trades[account.cursor]!.tsMs <= funding.tsMs) {
      const fill = account.trades[account.cursor++]!;
      if (fill.tsMs < start) continue;
      if (!fill.strcVerified || !fill.orderId || !fill.positionSide || !/^\d+(?:\.\d+)?$/.test(fill.qty) || new TokenAmount(fill.qty).isZero()) {
        held.incomplete = true;
        continue;
      }
      // 双向持仓的 LONG 与 SHORT 各自开平，等量不能互抵；单向 BOTH 独立处理。
      const positions = keys.binanceOrderIds.has(fill.orderId) ? held.automatic : held.manual;
      const amount = positions.get(fill.positionSide) ?? new TokenAmount(0);
      const next = fill.side === 'sell' ? amount.minus(fill.qty) : amount.plus(fill.qty);
      if (next.isZero()) positions.delete(fill.positionSide);
      else positions.set(fill.positionSide, next);
    }
    // 同一毫秒内的成交与扣费无法排序，自动与手动两种归属都须待核。
    if (held.incomplete || account.trades[account.cursor - 1]?.tsMs === funding.tsMs) continue;
    if (held.automatic.size && !held.manual.size) owners.set(funding.fundingKey, 'automatic');
    else if (!held.automatic.size && held.manual.size) owners.set(funding.fundingKey, 'manual');
  }
  return owners;
}

function aggregateVenueLegs(
  fills: readonly VenueFillRow[],
  fundings: readonly VenueFundingRow[],
  dedupKeys: ExternalArbDedupKeys | undefined,
  rhGaps = new Map<string, Set<typeof RH_HISTORY[number]>>(),
  fundingOwners?: ReadonlyMap<string, FundingOwner>,
  strcFundingGap = false,
): VenueAgg {
  interface Bucket {
    venue: string;
    symbol: string;
    regularFillCount: number;
    twapFillCount: number;
    fundingCount: number;
    excludedAutomatedFillCount: number;
    excludedAutomatedFundingCount: number;
    buyQty: number;
    sellQty: number;
    grossSum: number;
    grossKnown: boolean;
    hasFills: boolean;
    disputedFills: boolean;
    feeSum: number;
    feeKnown: boolean;
    fundingSum: number;
    fundingKnown: boolean;
    hasFunding: boolean;
  }

  const buckets = new Map<string, Bucket>();
  const getBucket = (venue: string, symbol: string): Bucket => {
    const key = `${venue}:${symbol}`;
    let cur = buckets.get(key);
    if (!cur) {
      cur = {
        venue,
        symbol,
        regularFillCount: 0,
        twapFillCount: 0,
        fundingCount: 0,
        excludedAutomatedFillCount: 0,
        excludedAutomatedFundingCount: 0,
        buyQty: 0,
        sellQty: 0,
        grossSum: 0,
        grossKnown: true,
        hasFills: false,
        disputedFills: false,
        feeSum: 0,
        feeKnown: true,
        fundingSum: 0,
        fundingKnown: true,
        hasFunding: false,
      };
      buckets.set(key, cur);
    }
    return cur;
  };

  let excludedTotal = 0;

  for (const fill of fills) {
    if (fill.venue === 'binance' && fill.strcVerified && fill.orderId && dedupKeys?.binanceOrderIds.has(fill.orderId)) {
      const b = getBucket(fill.venue, fill.symbol);
      b.excludedAutomatedFillCount += 1;
      excludedTotal += 1;
      continue;
    }
    const b = getBucket(fill.venue, fill.symbol);
    b.hasFills = true;
    if (fill.venue === 'binance' && dedupKeys && (!fill.strcVerified || !fill.orderId || dedupKeys.missingOrderEvidence)) {
      b.disputedFills = true;
      continue;
    }
    if (fill.sourceKind === 'twap_slice') {
      b.twapFillCount += 1;
    } else {
      b.regularFillCount += 1;
    }
    const q = Number(fill.qty);
    if (Number.isFinite(q) && q > 0) {
      if (fill.side === 'buy') b.buyQty += q;
      else b.sellQty += q;
    }
    if (fill.realizedPnlUsd !== null && Number.isFinite(fill.realizedPnlUsd)) {
      b.grossSum += fill.realizedPnlUsd;
    } else {
      b.grossKnown = false;
    }
    if (fill.feeUsd !== null && Number.isFinite(fill.feeUsd)) {
      b.feeSum += fill.feeUsd;
    } else {
      b.feeKnown = false;
    }
  }

  for (const f of fundings) {
    const b = getBucket(f.venue, f.symbol);
    const owner = fundingOwners?.get(f.fundingKey);
    if (owner === 'automatic') {
      b.excludedAutomatedFundingCount += 1;
      continue;
    }
    if (owner === 'unknown') {
      b.fundingKnown = false;
      continue;
    }
    b.hasFunding = true;
    b.fundingCount += 1;
    if (f.amountUsd !== null && Number.isFinite(f.amountUsd)) {
      b.fundingSum += f.amountUsd;
    } else {
      b.fundingKnown = false;
    }
  }

  if (strcFundingGap) getBucket('binance', 'STRCUSDT').fundingKnown = false;
  // 快照只能证明有这条腿。缺少逐笔历史时保留明细行，不能据此生成零成交或零盈亏。
  for (const symbol of rhGaps.keys()) getBucket('rh-lighter', symbol);
  const venues: ExternalArbVenueBreakdown[] = [];
  let totalGross = 0;
  let totalFees = 0;
  let totalFunding = 0;
  let allGrossKnown = true;
  let allFeesKnown = true;
  let allFundingKnown = true;
  let anyActivity = false;
  let fillCount = 0;
  let twapFillCount = 0;
  let incomplete = false;

  for (const b of buckets.values()) {
    const active = b.hasFills || b.hasFunding;
    const gaps = b.venue === 'rh-lighter' ? rhGaps.get(b.symbol) : undefined;
    const disputedFills = b.disputedFills;
    const missingFills = disputedFills || (!b.hasFills && gaps?.has('trades'));
    const uncertainOwner = b.venue === 'binance' && fundingOwners && !b.fundingKnown;
    const missingFunding = uncertainOwner || (!b.hasFunding && gaps?.has('positionFunding') === true);
    if (uncertainOwner) { allFundingKnown = false; incomplete = true; }
    const grossPnlUsd = active && !missingFills && b.grossKnown ? round2(b.grossSum) : null;
    const feesUsd = active && !missingFills && b.feeKnown ? round2(b.feeSum) : null;
    const fundingUsd = active && !missingFunding && b.fundingKnown ? round2(b.fundingSum) : null;
    const netPnlUsd = grossPnlUsd !== null && feesUsd !== null && fundingUsd !== null
      ? round2(grossPnlUsd + fundingUsd - feesUsd)
      : null;

    const rowComplete = active && grossPnlUsd !== null && feesUsd !== null && fundingUsd !== null;
    if (active) {
      anyActivity = true;
      fillCount += b.regularFillCount + b.twapFillCount;
      twapFillCount += b.twapFillCount;
      if (grossPnlUsd === null) { allGrossKnown = false; incomplete = true; } else totalGross += grossPnlUsd;
      if (feesUsd === null) { allFeesKnown = false; incomplete = true; } else totalFees += feesUsd;
      if (fundingUsd === null) { allFundingKnown = false; incomplete = true; } else totalFunding += fundingUsd;
    }

    const notes: string[] = [];
    if (b.twapFillCount > 0) notes.push(`含 ${b.twapFillCount} 笔 TWAP 切片`);
    if (b.excludedAutomatedFillCount > 0) notes.push(`已剔除 ${b.excludedAutomatedFillCount} 笔平台自动化对冲单`);
    if (disputedFills) notes.push('成交未核实或缺少订单证据，成交归属与净额待核');
    if (b.excludedAutomatedFundingCount > 0) {
      notes.push(`共用账户仅有自动化对冲单，已跳过 ${b.excludedAutomatedFundingCount} 笔资金费`);
    }
    if (uncertainOwner) notes.push(strcFundingGap ? '资金费流水未完整核验，净额待核' : '资金费时点的持仓归属或金额无法核实，净额待核');
    if (b.venue === 'rh-lighter') {
      if (gaps?.size) {
        const fields = [gaps.has('trades') && '成交', gaps.has('positionFunding') && '资金费'].filter(Boolean);
        notes.push(`${fields.join('和')}未完整同步，快照仅供参考`);
        incomplete = true;
      }
      if (!b.grossKnown || !b.feeKnown) notes.push('部分成交缺少可核实的盈亏或手续费');
      if (active) notes.push('按原合约数量统计，USDG 按 1 美元折算');
    } else if (active && (!b.grossKnown || !b.feeKnown)) notes.push('部分成交缺少 USD 计价盈亏或非稳定币手续费');

    venues.push({
      venue: b.venue,
      label: VENUE_LABELS[b.venue] ?? b.venue,
      symbol: b.symbol,
      regularFillCount: missingFills ? null : b.regularFillCount,
      twapFillCount: b.venue === 'rh-lighter' ? null : b.twapFillCount,
      fundingCount: missingFunding ? null : b.fundingCount,
      excludedAutomatedFillCount: b.excludedAutomatedFillCount,
      buyQty: missingFills ? null : round4(b.buyQty),
      sellQty: missingFills ? null : round4(b.sellQty),
      grossPnlUsd,
      feesUsd,
      fundingUsd,
      netPnlUsd,
      dataQuality: !active ? 'unavailable' : rowComplete && !gaps?.size ? 'complete' : 'partial',
      note: notes.length > 0 ? notes.join('；') : null,
    });
  }

  const grossOut = anyActivity && allGrossKnown ? round2(totalGross) : null;
  const feesOut = anyActivity && allFeesKnown ? round2(totalFees) : null;
  const fundingOut = anyActivity && allFundingKnown ? round2(totalFunding) : null;
  const netOut = grossOut !== null && feesOut !== null && fundingOut !== null
    ? round2(grossOut + fundingOut - feesOut)
    : null;

  return {
    venues,
    grossPnlUsd: grossOut,
    feesUsd: feesOut,
    fundingUsd: fundingOut,
    netPnlUsd: netOut,
    fillCount,
    twapFillCount,
    excludedAutomatedFillCount: excludedTotal,
    incomplete,
  };
}

interface CostPool {
  qty: number;
  costUsd: number;
}

interface OnchainAgg {
  protocols: OnchainProtocolBreakdown[];
  txCount: number;
  matchedRealizedUsd: number;
  hasMatchedRealized: boolean;
  merklRewardUsd: number;
  morphoStatus: ExternalArbReport['apyxOnchainArb']['morphoStatus'];
  ccipIsolation: ExternalArbReport['apyxOnchainArb']['ccipIsolation'];
  unmatchedSellCount: number;
  unmatchedLpExitCount: number;
  pendingLpCostCount: number;
  unmatchedMorphoRepayCount: number;
  excludedAutomatedTxCount: number;
  totalGasEth: number;
  totalGasUsd: number | null;
  missingGasPrice: boolean;
}

function consumeCostPool(pool: CostPool, qty: number): {
  matchedQty: number;
  unmatchedQty: number;
  costUsd: number;
} {
  const safeQty = Math.max(0, qty);
  const matchedQty = Math.min(safeQty, Math.max(0, pool.qty));
  let costUsd = 0;
  if (matchedQty > 1e-6 && pool.qty > 1e-6) {
    costUsd = (pool.costUsd / pool.qty) * matchedQty;
    pool.qty -= matchedQty;
    pool.costUsd = Math.max(0, pool.costUsd - costUsd);
  }
  return {
    matchedQty,
    unmatchedQty: Math.max(0, safeQty - matchedQty),
    costUsd,
  };
}

function aggregateOnchainLegs(
  allTxsUpToEnd: readonly OnchainTxRow[],
  windowStartMs: number | null,
  excludeTxHashes: ReadonlySet<string>,
  debtGaps: number,
): OnchainAgg {
  interface LpPoolEntry {
    protocol: OnchainProtocol;
    costUsd: number;
    hadDeposit: boolean;
    missingCost: boolean;
    liquidity?: bigint;
  }
  interface PendingUnlockEntry {
    costedApyQty: number;
    uncostedApyQty: number;
    costUsd: number;
  }
  // 成本按钱包、链和仓位隔离。借还另按事件顺序核算。
  interface WalletPools {
    apxUSD: CostPool;
    apyUSD: CostPool;
    sUSDat: CostPool;
    lpPositions: Map<string, LpPoolEntry>;
    pendingUnlocks: PendingUnlockEntry[];
  }
  const LP_PROTOCOLS = new Set<OnchainProtocol>(['uniswap_v4', 'uniswap_v3', 'pancake_v3', 'curve_apx']);
  const poolsByWallet = new Map<string, WalletPools>();
  const getPools = (walletHash: string): WalletPools => {
    let p = poolsByWallet.get(walletHash);
    if (!p) {
      p = {
        apxUSD: { qty: 0, costUsd: 0 },
        apyUSD: { qty: 0, costUsd: 0 },
        sUSDat: { qty: 0, costUsd: 0 },
        lpPositions: new Map(),
        pendingUnlocks: [],
      };
      poolsByWallet.set(walletHash, p);
    }
    return p;
  };

  const deductFromLpPools = (entries: readonly LpPoolEntry[], amount: number): number => {
    let remaining = Math.max(0, amount);
    let deducted = 0;
    for (const entry of entries) {
      if (remaining <= 1e-6) break;
      if (entry.costUsd <= 1e-6) continue;
      const take = Math.min(entry.costUsd, remaining);
      entry.costUsd = Math.max(0, entry.costUsd - take);
      remaining -= take;
      deducted += take;
    }
    return deducted;
  };

  interface ProtoBucket {
    protocol: OnchainProtocol;
    txCount: number;
    usdcNet: InstanceType<typeof TokenAmount>;
    apxNet: InstanceType<typeof TokenAmount>;
    apyNet: InstanceType<typeof TokenAmount>;
    susdatNet: InstanceType<typeof TokenAmount>;
    matchedRealized: number;
    hasMatched: boolean;
    pendingLpCostCount: number;
    gasEth: number;
    gasUsdSum: number;
    gasAllPriced: boolean;
  }

  const buckets = new Map<OnchainProtocol, ProtoBucket>();
  const getProto = (protocol: OnchainProtocol): ProtoBucket => {
    let b = buckets.get(protocol);
    if (!b) {
      b = {
        protocol,
        txCount: 0,
        usdcNet: new TokenAmount(0),
        apxNet: new TokenAmount(0),
        apyNet: new TokenAmount(0),
        susdatNet: new TokenAmount(0),
        matchedRealized: 0,
        hasMatched: false,
        pendingLpCostCount: 0,
        gasEth: 0,
        gasUsdSum: 0,
        gasAllPriced: true,
      };
      buckets.set(protocol, b);
    }
    return b;
  };

  let txCount = 0;
  let matchedRealizedTotal = 0;
  let hasMatchedRealized = false;
  let merklRewardUsd = 0;
  const { nonDebt: morphoNonDebtCount, ...totals } = morphoInterest(allTxsUpToEnd, windowStartMs, excludeTxHashes);
  const morphoStatus = { ...totals, ...(debtGaps ? { pendingWallets: debtGaps } : {}) };
  const { openDebtUsdc, closedInterestCostUsd, pendingCount: unmatchedMorphoRepayCount } = morphoStatus;
  let ccipTxCount = 0, carriedCount = 0, carriedUsd = 0;
  const pairs = bridgePairs(allTxsUpToEnd);
  const transit = new Map<string, { qty: number; costUsd: number }>();
  let unmatchedSellCount = 0;
  let unmatchedLpExitCount = 0;
  let excludedAutomatedTxCount = 0;
  let totalGasEth = 0;
  let totalGasUsdSum = 0;
  let missingGasPrice = false;

  for (const tx of allTxsUpToEnd) {
    const inWin = windowStartMs === null || tx.tsMs >= windowStartMs;
    if (tx.automatedSource !== null || excludeTxHashes.has(tx.txHash.toLowerCase())) {
      if (inWin) excludedAutomatedTxCount += 1;
      continue;
    }

    const deltas = readOnchainDeltas(tx);
    const susdatDelta = Number(deltas.susdat);
    const pools = getPools(tx.walletHash + ':' + (tx.chain ?? 'ethereum'));
    const bscTransfer = tx.chain === 'bsc' && tx.protocol === 'transfer';

    if (inWin && !bscTransfer) {
      txCount += 1;
      totalGasEth += tx.ethGasEth;
      if (tx.ethGasEth > 0) {
        if (tx.gasUsd !== null && Number.isFinite(tx.gasUsd)) {
          totalGasUsdSum += tx.gasUsd;
        } else {
          missingGasPrice = true;
        }
      }
      const pb = getProto(tx.ccipFlagged ? 'ccip_bridge' : tx.protocol);
      pb.txCount += 1;
      if (tx.txStatus !== 0) {
        pb.usdcNet = pb.usdcNet.plus(deltas.stable);
        pb.apxNet = pb.apxNet.plus(deltas.apx);
        pb.apyNet = pb.apyNet.plus(deltas.apy);
        pb.susdatNet = pb.susdatNet.plus(deltas.susdat);
      }
      pb.gasEth += tx.ethGasEth;
      if (tx.ethGasEth > 0) {
        if (tx.gasUsd !== null && Number.isFinite(tx.gasUsd)) pb.gasUsdSum += tx.gasUsd;
        else pb.gasAllPriced = false;
      }
    }

    // 失败交易仅耗 Gas，不改变代币库存与盈亏
    if (tx.txStatus === 0) continue;

    // 不把桥接本身计入利润。成本跟随同一条消息，单边转入不能创造成本，转出必须扣减原库存。
    const oneWay = tx.chain === 'ethereum' && tx.protocol === 'transfer'
      && ![tx.apxDelta, tx.apyDelta, susdatDelta].some(v => v > 0);
    if (tx.ccipFlagged || tx.protocol === 'ccip_bridge' || bscTransfer || oneWay) {
      if (!tx.apxDelta && !tx.apyDelta && !susdatDelta && !tx.usdcDelta) continue;
      if (inWin && !bscTransfer && (tx.ccipFlagged || tx.protocol === 'ccip_bridge')) ccipTxCount++;
      const proof = pairs.get(tx);
      for (const [sym, delta] of [['apxUSD', tx.apxDelta], ['apyUSD', tx.apyDelta], ['sUSDat', susdatDelta]] as const) {
        if (delta < -1e-6) {
          const used = consumeCostPool(pools[sym], -delta);
          if (proof?.token === sym && used.matchedQty > 1e-6 && used.unmatchedQty <= 1e-6) {
            transit.set(proof.messageId, { qty: used.matchedQty, costUsd: used.costUsd });
          }
        } else if (delta > 1e-6 && proof?.token === sym) {
          const carried = transit.get(proof.messageId);
          if (!carried) continue;
          transit.delete(proof.messageId);
          pools[sym].qty += carried.qty;
          pools[sym].costUsd += carried.costUsd;
          if (inWin) { carriedCount++; carriedUsd += carried.costUsd; }
        }
      }
      continue;
    }

    // USDC/USDT 净额包括存取、抵押和复合调用，不能据此重建债务。
    if (tx.protocol === 'morpho_blue') continue;

    // 3. Merkl 激励：USDC 稳定币直接计入已实现激励，核心生态代币作为真实协议奖励按 0 成本入池
    if (tx.protocol === 'merkl_reward') {
      if (tx.usdcDelta > 0 && inWin) {
        merklRewardUsd += tx.usdcDelta;
        matchedRealizedTotal += tx.usdcDelta;
        hasMatchedRealized = true;
        const pb = getProto(tx.protocol);
        pb.matchedRealized += tx.usdcDelta;
        pb.hasMatched = true;
      }
      if (tx.apxDelta > 0) pools.apxUSD.qty += tx.apxDelta;
      if (tx.apyDelta > 0) pools.apyUSD.qty += tx.apyDelta;
      if (susdatDelta > 0) pools.sUSDat.qty += susdatDelta;
      continue;
    }

    // 4. Vault Unlock Receipt 赎回（apyUSD -> apxUSD）：按实际已核销比例结转成本；异步请求落独立待领 FIFO 队列，绝不污染现成 apxUSD 池或按 0 成本塞入无源代币
    if (tx.protocol === 'unlock_receipt') {
      if (tx.apyDelta < -1e-6 && tx.apxDelta > 1e-6) {
        const outQty = -tx.apyDelta;
        const consumed = consumeCostPool(pools.apyUSD, outQty);
        const ratio = outQty > 1e-6 ? consumed.matchedQty / outQty : 0;
        if (ratio > 1e-6) {
          pools.apxUSD.qty += tx.apxDelta * ratio;
          pools.apxUSD.costUsd += consumed.costUsd;
        }
      } else if (tx.apyDelta < -1e-6) {
        const outQty = -tx.apyDelta;
        const consumed = consumeCostPool(pools.apyUSD, outQty);
        pools.pendingUnlocks.push({
          costedApyQty: consumed.matchedQty,
          uncostedApyQty: consumed.unmatchedQty,
          costUsd: consumed.costUsd,
        });
      } else if (tx.apxDelta > 1e-6) {
        const req = pools.pendingUnlocks.shift();
        if (req) {
          const totalApy = req.costedApyQty + req.uncostedApyQty;
          const ratio = totalApy > 1e-6 ? req.costedApyQty / totalApy : 0;
          if (ratio > 1e-6) {
            pools.apxUSD.qty += tx.apxDelta * ratio;
            pools.apxUSD.costUsd += req.costUsd;
          }
        }
      }
      continue;
    }

    // 5. 核心代币内部互换（如 apxUSD <-> apyUSD / apxUSD <-> sUSDat，无 USDC 现金流）：仅按已核销比例结转成本，无源部分不按 0 成本入池
    const tokenDeltas: Array<{ sym: 'apxUSD' | 'apyUSD' | 'sUSDat'; delta: number }> = [
      { sym: 'apxUSD', delta: tx.apxDelta },
      { sym: 'apyUSD', delta: tx.apyDelta },
      { sym: 'sUSDat', delta: susdatDelta },
    ];
    const positives = tokenDeltas.filter(d => d.delta > 1e-6);
    const negatives = tokenDeltas.filter(d => d.delta < -1e-6);

    const isLp = LP_PROTOCOLS.has(tx.protocol) && tx.action !== 'swap';
    if (isLp && tx.protocol !== 'curve_apx') {
      const key = tx.lpPositionKey;
      const entry = key ? pools.lpPositions.get(key) : undefined;
      const liquidity = tx.lpLiquidityDelta == null ? undefined : BigInt(tx.lpLiquidityDelta);
      if (entry && liquidity !== undefined && (entry.liquidity === undefined || entry.liquidity + liquidity < 0n)) {
        entry.missingCost = true;
      }
      const hasDust = tokenDeltas.some(d => d.delta !== 0 && Math.abs(d.delta) <= 1e-6);
      if (!key || tx.action === 'lp_ambiguous' || deltas.unpricedFlow || hasDust || entry?.missingCost
        || (positives.length > 0 && negatives.length > 0)
        || (positives.length > 0 && tx.usdcDelta < -1e-4) || (negatives.length > 0 && tx.usdcDelta > 1e-4)
        || (liquidity !== undefined && liquidity < 0n && !positives.length && !tx.usdcDelta && tx.action !== 'lp_remove')
        || (tx.chain === 'ethereum' && !entry && tx.action !== 'lp_mint')
        || (tx.chain === 'ethereum' && !tx.lpVerified && tx.action !== 'lp_remove')
        || (liquidity !== undefined && liquidity < 0n && !entry)
        || (liquidity !== undefined && liquidity > 0n && positives.length > 0)) {
        // 无 ERC-721 转移的增减仓不能归到某个 NFT。即使发生在窗口外，也会改变当时在仓的本金。
        if (!key) {
          for (const candidate of pools.lpPositions.values()) {
            if (candidate.protocol === tx.protocol) candidate.missingCost = true;
          }
        } else if (entry) {
          entry.missingCost = true;
        } else {
          pools.lpPositions.set(key, { protocol: tx.protocol, costUsd: 0, hadDeposit: false, missingCost: true });
        }
        // 实际转出的核心代币不能留给后续卖出复用。待核的 LP 本金不结转、不冲销。
        for (const neg of negatives) consumeCostPool(pools[neg.sym], -neg.delta);
        if (inWin) getProto(tx.protocol).pendingLpCostCount++;
        continue;
      }
    }

    if (Math.abs(tx.usdcDelta) < 1e-4 && positives.length > 0 && negatives.length > 0) {
      let totalOut = 0;
      let totalMatchedOut = 0;
      let carriedCost = 0;
      for (const neg of negatives) {
        const outQty = -neg.delta;
        totalOut += outQty;
        const consumed = consumeCostPool(pools[neg.sym], outQty);
        totalMatchedOut += consumed.matchedQty;
        carriedCost += consumed.costUsd;
      }
      const ratio = totalOut > 1e-6 ? totalMatchedOut / totalOut : 0;
      if (ratio > 1e-6) {
        const totalIn = positives.reduce((s, d) => s + d.delta, 0);
        for (const pos of positives) {
          const share = totalIn > 0 ? pos.delta / totalIn : 0;
          pools[pos.sym].qty += pos.delta * ratio;
          pools[pos.sym].costUsd += carriedCost * share;
        }
      }
      continue;
    }

    // 5b. 链上 LP 跨交易本金池（仅限非 swap 的 LP 动作，按仓位/NFT tokenId 与协议隔离核算，严禁吞掉直接卖出或一把清零全部 LP 本金）
    if (isLp) {
      // 建仓/增资（流出 USDC 和/或核心代币，无正向 USDC 卖款、无核心代币流入）：把本金记入对应 LP 仓位
      if (positives.length === 0 && tx.usdcDelta <= 1e-4 && (tx.usdcDelta < -1e-4 || negatives.length > 0)) {
        const lpKey = tx.lpPositionKey || tx.protocol;
        let entry = pools.lpPositions.get(lpKey);
        if (!entry) {
          entry = { protocol: tx.protocol, costUsd: 0, hadDeposit: false, missingCost: false };
          pools.lpPositions.set(lpKey, entry);
        }
        if (tx.lpLiquidityDelta != null) {
          const delta = BigInt(tx.lpLiquidityDelta);
          if (delta <= 0n) entry.missingCost = true;
          else entry.liquidity = (entry.liquidity ?? 0n) + delta;
        }
        let addedCost = 0;
        if (tx.usdcDelta < -1e-4) {
          addedCost += -tx.usdcDelta;
        }
        for (const neg of negatives) {
          const consumed = consumeCostPool(pools[neg.sym], -neg.delta);
          if (consumed.unmatchedQty > 1e-6) entry.missingCost = true;
          addedCost += consumed.costUsd;
        }
        if (entry.missingCost && inWin) getProto(tx.protocol).pendingLpCostCount++;
        if (addedCost > 1e-4) {
          entry.costUsd += addedCost;
          entry.hadDeposit = true;
        }
        continue;
      }

      const resolveLpTargets = (): LpPoolEntry[] => {
        if (tx.lpPositionKey) {
          const exact = pools.lpPositions.get(tx.lpPositionKey);
          if (exact) return exact.protocol === tx.protocol ? [exact] : [];
          return [];
        }
        const matched: LpPoolEntry[] = [];
        for (const entry of pools.lpPositions.values()) {
          if (entry.protocol === tx.protocol) matched.push(entry);
        }
        return matched;
      };
      const holding = tx.lpPositionKey ? pools.lpPositions.get(tx.lpPositionKey) : undefined;
      const delta = tx.lpLiquidityDelta == null ? undefined : BigInt(tx.lpLiquidityDelta);
      const before = holding?.liquidity;
      if (holding && before !== undefined && delta !== undefined) holding.liquidity = before + delta;
      const isFullClose = tx.action === 'lp_remove' || tx.action === 'lp_close' || tx.action === 'lp_close_burn'
        || (delta !== undefined && delta < 0n && holding?.liquidity === 0n);
      const fraction = !isFullClose && before && delta !== undefined && delta < 0n
        ? Number(-delta) / Number(before) : null;
      // 部分撤资只释放对应份额成本。无法证明退回代币的份额时不设固定美元估价。
      if (holding && !isFullClose && positives.length && (before === undefined || !before || delta === undefined || delta >= 0n)) {
        holding.missingCost = true;
        if (inWin) getProto(tx.protocol).pendingLpCostCount++;
        continue;
      }

      // 撤出流动性拿到核心代币（可能同时拿回剩余 USDC / 手续费）
      if (positives.length > 0 && negatives.length === 0 && tx.usdcDelta >= -1e-4) {
        const targets = resolveLpTargets();
        const hadTrackedDeposit = targets.some(t => t.hadDeposit);
        const totalPoolCost = targets.reduce((s, t) => s + t.costUsd, 0);
        const returnedUsdc = Math.max(0, tx.usdcDelta);

        if (!hadTrackedDeposit) {
          if (returnedUsdc > 1e-4 && inWin) {
            unmatchedLpExitCount += 1;
          }
          // 无追踪 LP 本金基数时，绝不按 0 成本将核心代币注入成本池
          continue;
        }

        const released = totalPoolCost * (fraction ?? 1);
        const usdcPrincipal = deductFromLpPools(targets, Math.min(released, returnedUsdc));
        const usdcSurplus = returnedUsdc - usdcPrincipal;
        if (usdcSurplus > 1e-4 && inWin) {
          matchedRealizedTotal += usdcSurplus;
          hasMatchedRealized = true;
          const pb = getProto(tx.protocol);
          pb.matchedRealized += usdcSurplus;
          pb.hasMatched = true;
        }

        const remCost = Math.max(0, released - usdcPrincipal);
        if (remCost > 1e-4) {
          const assignedCostUsd = deductFromLpPools(targets, remCost);
          if (assignedCostUsd > 1e-4) {
            const totalIn = positives.reduce((s, d) => s + d.delta, 0);
            for (const pos of positives) {
              const share = totalIn > 0 ? pos.delta / totalIn : 0;
              pools[pos.sym].qty += pos.delta;
              pools[pos.sym].costUsd += assignedCostUsd * share;
            }
          }
        }
        if (isFullClose && tx.lpPositionKey) pools.lpPositions.delete(tx.lpPositionKey);
        continue;
      }

      // NFT 销毁时结转该仓全部剩余成本。缺少唯一匹配时，不能消耗其他 NFT 或协议池的本金。
      if (isFullClose && tx.protocol !== 'curve_apx' && positives.length === 0 && negatives.length === 0 && tx.usdcDelta >= 0) {
        const entry = tx.lpPositionKey ? pools.lpPositions.get(tx.lpPositionKey) : undefined;
        if (!entry || entry.protocol !== tx.protocol || !entry.hadDeposit || entry.missingCost) {
          if (inWin) unmatchedLpExitCount++;
          continue;
        }
        pools.lpPositions.delete(tx.lpPositionKey!);
        if (inWin) {
          const realized = tx.usdcDelta - entry.costUsd;
          const pb = getProto(tx.protocol);
          pb.matchedRealized += realized;
          pb.hasMatched = true;
          matchedRealizedTotal += realized;
          hasMatchedRealized = true;
        }
        continue;
      }

      // 纯 USDC 撤出或收手续费（无核心代币流）：先冲减本仓/本协议 LP 本金；无任何追踪建仓记录时绝不虚计为 100% 利润
      if (positives.length === 0 && negatives.length === 0 && tx.usdcDelta > 1e-4) {
        const targets = resolveLpTargets();
        const hadTrackedDeposit = targets.length === 1 && targets[0]!.hadDeposit && !targets[0]!.missingCost;
        if (!hadTrackedDeposit) {
          if (inWin) unmatchedLpExitCount += 1;
          continue;
        }
        const principalReturn = deductFromLpPools(targets, fraction === null ? tx.usdcDelta : targets[0]!.costUsd * fraction);
        const realizedGain = tx.usdcDelta - principalReturn;
        if ((fraction !== null || realizedGain > 1e-4) && inWin) {
          matchedRealizedTotal += realizedGain;
          hasMatchedRealized = true;
          const pb = getProto(tx.protocol);
          pb.matchedRealized += realizedGain;
          pb.hasMatched = true;
        }
        continue;
      }
    }

    // 5c. 混合交易（同时含核心代币进出且含非零 USDC 现金流）：同时核销流出代币并按比例结转成本与已实现盈亏
    if (positives.length > 0 && negatives.length > 0 && Math.abs(tx.usdcDelta) >= 1e-4) {
      let totalOut = 0;
      let totalMatchedOut = 0;
      let carriedCost = 0;
      let unmatchedOut = 0;
      for (const neg of negatives) {
        const outQty = -neg.delta;
        totalOut += outQty;
        const consumed = consumeCostPool(pools[neg.sym], outQty);
        totalMatchedOut += consumed.matchedQty;
        unmatchedOut += consumed.unmatchedQty;
        carriedCost += consumed.costUsd;
      }
      const totalIn = positives.reduce((s, d) => s + d.delta, 0);
      if (tx.usdcDelta < -1e-4) {
        const knownCostUsd = carriedCost + (-tx.usdcDelta);
        const estTotalInput = knownCostUsd + unmatchedOut;
        const ratio = estTotalInput > 1e-6 ? Math.min(1, knownCostUsd / estTotalInput) : 0;
        if (ratio > 1e-6 && totalIn > 0) {
          for (const pos of positives) {
            const share = pos.delta / totalIn;
            pools[pos.sym].qty += pos.delta * ratio;
            pools[pos.sym].costUsd += knownCostUsd * share;
          }
        }
      } else {
        const proceedsUsd = tx.usdcDelta;
        const matchedRatio = totalOut > 1e-6 ? totalMatchedOut / totalOut : 0;
        const denom = proceedsUsd + totalIn;
        const usdcShare = denom > 1e-6 ? proceedsUsd / denom : 1;
        const posShare = 1 - usdcShare;
        if (matchedRatio > 1e-6) {
          const matchedProceeds = proceedsUsd * matchedRatio;
          const usdcCost = carriedCost * usdcShare;
          const pnl = matchedProceeds - usdcCost;
          if (inWin) {
            matchedRealizedTotal += pnl;
            hasMatchedRealized = true;
            const pb = getProto(tx.protocol);
            pb.matchedRealized += pnl;
            pb.hasMatched = true;
          }
          const posCost = carriedCost * posShare;
          if (posCost > 1e-4 && totalIn > 0) {
            for (const pos of positives) {
              const share = pos.delta / totalIn;
              pools[pos.sym].qty += pos.delta * matchedRatio;
              pools[pos.sym].costUsd += posCost * share;
            }
          }
        }
        if (unmatchedOut > 1e-3 && inWin) {
          unmatchedSellCount += 1;
        }
      }
      continue;
    }

    // 6. 买入核心代币（流出 USDC、流入核心代币）：按实付 USDC 记入加权平均成本池
    if (tx.usdcDelta < -1e-4 && positives.length > 0 && negatives.length === 0) {
      const spendUsd = -tx.usdcDelta;
      const totalIn = positives.reduce((s, d) => s + d.delta, 0);
      for (const pos of positives) {
        const share = totalIn > 0 ? pos.delta / totalIn : 0;
        pools[pos.sym].qty += pos.delta;
        pools[pos.sym].costUsd += spendUsd * share;
      }
      continue;
    }

    // 7. 卖出核心代币（流出核心代币、流入 USDC）：仅对有本链成本基础的已配对数量核销，超出部分记为未配对卖出（绝不按 0 成本虚增盈利）
    if (tx.usdcDelta > 1e-4 && negatives.length > 0 && positives.length === 0) {
      const proceedsUsd = tx.usdcDelta;
      const totalOut = negatives.reduce((s, d) => s + (-d.delta), 0);
      let txMatchedPnl = 0;
      let txHadMatched = false;
      let txUnmatched = false;

      for (const neg of negatives) {
        const sellQty = -neg.delta;
        const shareProceeds = totalOut > 0 ? proceedsUsd * (sellQty / totalOut) : 0;
        const consumed = consumeCostPool(pools[neg.sym], sellQty);
        if (consumed.matchedQty > 1e-6) {
          const matchedProceeds = shareProceeds * (consumed.matchedQty / sellQty);
          txMatchedPnl += matchedProceeds - consumed.costUsd;
          txHadMatched = true;
        }
        if (consumed.unmatchedQty > 1e-3) {
          txUnmatched = true;
        }
      }

      if (inWin) {
        if (txHadMatched) {
          matchedRealizedTotal += txMatchedPnl;
          hasMatchedRealized = true;
          const pb = getProto(tx.protocol);
          pb.matchedRealized += txMatchedPnl;
          pb.hasMatched = true;
        }
        if (txUnmatched) {
          unmatchedSellCount += 1;
        }
      }
      continue;
    }
  }

  // 同笔交易若还包括兑换，原协议保留成交和 Gas，独立费用行只承接利息。
  if (closedInterestCostUsd !== null) getProto('morpho_blue');
  const protocols: OnchainProtocolBreakdown[] = [];
  let pendingLpCostCount = 0;
  for (const b of buckets.values()) {
    const isolated = b.protocol === 'ccip_bridge';
    let matchedOut: number | null = b.hasMatched ? round2(b.matchedRealized) : null;
    let note: string | null = null;
    if (b.protocol === 'ccip_bridge') {
      matchedOut = null;
      const otherCalls = b.txCount - ccipTxCount;
      note = [
        ccipTxCount && `已隔离 ${ccipTxCount} 笔代币流动，不计入单链已实现利润`,
        otherCalls && `${otherCalls} 笔调用未见跟踪币种净流动，仅计 Gas`,
      ].filter(Boolean).join('。');
    } else if (b.protocol === 'morpho_blue') {
      const mNotes: string[] = [];
      if (morphoNonDebtCount) mNotes.push(`${morphoNonDebtCount} 笔非借还操作已排除`);
      if (closedInterestCostUsd !== null) {
        matchedOut = round2(-closedInterestCostUsd);
        mNotes.push(`按已结清的借还事件核实利息 $${closedInterestCostUsd.toFixed(2)}`);
      }
      if (openDebtUsdc > 1) {
        if (closedInterestCostUsd === null) matchedOut = null;
        mNotes.push(`历史流水未配对本金估算 $${openDebtUsdc.toFixed(2)}，未核验实时负债`);
      }
      if (debtGaps) mNotes.push('借还事件未覆盖钱包进度，费用与净额待核');
      if (unmatchedMorphoRepayCount > 0) {
        mNotes.push(`${unmatchedMorphoRepayCount} 笔借还证据不足，未计息`);
      }
      note = mNotes.length > 0 ? mNotes.join('；') : null;
    } else if (b.pendingLpCostCount > 0) {
      pendingLpCostCount += b.pendingLpCostCount;
      note = `${b.pendingLpCostCount} 笔 LP 流水成本待核，未计入已实现盈亏`;
    } else if (b.protocol === 'uniswap_v4') {
      note = '按仓位/NFT 关联核算单边及区间 LP 本金、撤出与手续费';
    }

    const quantity = (value: InstanceType<typeof TokenAmount>) => isolated ? value.toNumber() : round2(value.toNumber());
    protocols.push({
      protocol: b.protocol,
      label: PROTOCOL_LABELS[b.protocol],
      txCount: b.txCount,
      usdcNet: quantity(b.usdcNet),
      apxNet: quantity(b.apxNet),
      apyNet: quantity(b.apyNet),
      susdatNet: quantity(b.susdatNet),
      matchedRealizedUsd: matchedOut,
      gasEth: round4(b.gasEth),
      gasUsd: b.gasEth === 0 ? 0 : (b.gasAllPriced ? round2(b.gasUsdSum) : null),
      isolated,
      partial: b.pendingLpCostCount > 0 || b.protocol === 'bsc_swap' || (b.protocol === 'morpho_blue' && (debtGaps > 0 || unmatchedMorphoRepayCount > 0 || morphoStatus.openCycles > 0)),
      note,
    });
  }

  const totalGasUsd = totalGasEth === 0 ? 0 : (missingGasPrice ? null : round2(totalGasUsdSum));
  if (totalGasEth > 0) {
    protocols.push({
      protocol: 'eth_gas',
      label: PROTOCOL_LABELS.eth_gas,
      txCount,
      usdcNet: 0,
      apxNet: 0,
      apyNet: 0,
      susdatNet: 0,
      matchedRealizedUsd: totalGasUsd !== null ? round2(-totalGasUsd) : null,
      gasEth: round4(totalGasEth),
      gasUsd: totalGasUsd,
      isolated: false,
      note: missingGasPrice
        ? '部分交易缺少同步时 ETH 参考价，Gas 美元成本如实留空'
        : '仅统计由观察钱包发起交易的实际 Gas 消耗（按同步时 ETH 参考价折算，含失败交易）',
    });
  }

  const bridge = protocols.find(p => p.protocol === 'ccip_bridge');
  return {
    protocols,
    txCount,
    matchedRealizedUsd: round2(matchedRealizedTotal),
    hasMatchedRealized,
    merklRewardUsd: round2(merklRewardUsd),
    morphoStatus,
    ccipIsolation: {
      txCount: ccipTxCount,
      netStable: bridge?.usdcNet ?? 0,
      netApxUsd: bridge?.apxNet ?? 0,
      netApyUsd: bridge?.apyNet ?? 0,
      netSusdat: bridge?.susdatNet ?? 0,
      carriedCount, carriedUsd: round2(carriedUsd),
    },
    unmatchedSellCount,
    unmatchedLpExitCount,
    pendingLpCostCount,
    unmatchedMorphoRepayCount,
    excludedAutomatedTxCount,
    totalGasEth: round4(totalGasEth),
    totalGasUsd,
    missingGasPrice,
  };
}

export interface BuildExternalArbReportInput {
  store: ExternalArbStore | null;
  storeError: string | null;
  range: ExternalArbRange;
  nowMs: number;
  inProgress: boolean;
  lastRunAt: number | null;
  globalCooldownUntil: number;
  discoveredSources: DiscoveredSourceView[];
  dedupKeys: ExternalArbDedupKeys;
  activeScopeHashes?: {
    evm: ReadonlySet<string>;
    hyperliquid: ReadonlySet<string>;
    lighter: ReadonlySet<string>;
  };
  activeBinanceRev?: string | null;
  strcAuthorization?: Partial<Record<'um' | 'pm-um', number>>;
  binanceDenied?: boolean;
  discoveryFailed?: boolean;
}

export function buildExternalArbReport(input: BuildExternalArbReportInput): {
  report: ExternalArbReport;
  antRow: StrategyAttributionRow;
  apyxOnchainRow: StrategyAttributionRow;
  badge: ExternalArbOverviewBadge;
} {
  const { windowStartMs, windowEndMs } = windowBounds(input.range, input.nowMs);
  const excludedAutomatedWalletCount = input.dedupKeys.walletAddresses.size;

  if (!input.store) {
    const errMsg = input.storeError ?? '外部套利隔离账本不可用';
    const unavailableSync: ExternalArbSyncState = {
      available: false,
      error: errMsg,
      inProgress: false,
      lastRunAt: input.lastRunAt,
      lastSuccessAt: null,
      cooldownUntil: input.globalCooldownUntil,
      hasTruncatedStreams: false,
      hasPermissionDenied: false,
      hasRateLimited: false,
      streams: [],
    };
    const emptySummary: ExternalArbStrategySummary = {
      enabled: false,
      grossPnlUsd: null,
      feesUsd: null,
      fundingUsd: null,
      netPnlUsd: null,
      tradeCount: null,
      dataQuality: 'unavailable',
      notes: [errMsg],
    };
    const report: ExternalArbReport = {
      generatedAt: input.nowMs,
      range: input.range,
      windowStartMs,
      windowEndMs,
      syncState: unavailableSync,
      watchWallets: [],
      discoveredSources: input.discoveredSources,
      excludedAutomatedWalletCount,
      warnings: [errMsg],
      warningsByStrategy: { 'ant-arb': [errMsg], 'apyx-onchain-arb': [errMsg] },
      calibration: EMPTY_CALIBRATION,
      antArb: { summary: emptySummary, venues: [], snapshots: [] },
      apyxOnchainArb: {
        summary: emptySummary,
        onchainProtocols: [],
        hedgeVenues: [],
        snapshots: [],
        ccipIsolation: { txCount: 0, netStable: 0, netApxUsd: 0, netApyUsd: 0, netSusdat: 0 },
        morphoStatus: { borrowedUsdc: 0, repaidUsdc: 0, openDebtUsdc: 0, closedInterestCostUsd: null },
        unmatchedSellCount: 0,
        excludedAutomatedTxCount: 0,
        excludedAutomatedHedgeCount: 0,
        totalGasEth: 0,
        totalGasUsd: null,
      },
    };
    return {
      report,
      antRow: {
        module: 'ant-arb',
        label: 'ANT 跨场所套利',
        href: '#/analytics',
        enabled: false,
        paperOnly: false,
        grossPnlUsd: null,
        feesUsd: null,
        fundingUsd: null,
        slippageUsd: null,
        netPnlUsd: null,
        tradeCount: null,
        winCount: null,
        winRate: null,
        paperVsLive: null,
        dataQuality: 'unavailable',
        notes: [errMsg],
      },
      apyxOnchainRow: {
        module: 'apyx-onchain-arb',
        label: 'Apyx 链上+STRC 对冲',
        href: '#/analytics',
        enabled: false,
        paperOnly: false,
        grossPnlUsd: null,
        feesUsd: null,
        fundingUsd: null,
        slippageUsd: null,
        netPnlUsd: null,
        tradeCount: null,
        winCount: null,
        winRate: null,
        paperVsLive: null,
        dataQuality: 'unavailable',
        notes: [errMsg],
      },
      badge: {
        available: false,
        inProgress: false,
        lastSuccessAt: null,
        watchWalletCount: 0,
        discoveredSourceCount: input.discoveredSources.length,
        warningCount: 1,
      },
    };
  }

  const watchWallets: WatchWalletView[] = input.store.listWatchWallets();
  const automatedWalletHashes = new Set<string>(
    [...input.dedupKeys.walletAddresses].map(a => addressHash(a)),
  );
  const activeScopes = input.activeScopeHashes;
  const activeBinanceRev = input.activeBinanceRev;

  const isBinanceActive = (rev: string | null | undefined): boolean => {
    if (input.binanceDenied) return false;
    if (activeBinanceRev === undefined) return true;
    return activeBinanceRev !== null && rev === activeBinanceRev;
  };
  const isVenueWalletActive = (venue: string, walletHash: string | null): boolean => {
    if (venue === 'binance') return true;
    if (!walletHash || automatedWalletHashes.has(walletHash)) return false;
    if (!activeScopes) return true;
    if (venue === 'hyperliquid') return activeScopes.hyperliquid.has(walletHash);
    if (venue === 'lighter' || venue === 'rh-lighter') return activeScopes.lighter.has(walletHash);
    if (venue === 'ethereum' || venue === 'bsc' || venue === 'variational') return activeScopes.evm.has(walletHash);
    return true;
  };

  const activeSnapshots = input.store.queryAccountSnapshots('ant-arb')
    .filter(s => isVenueWalletActive(s.venue, s.walletHash));
  const activeRhStreams = new Set(activeSnapshots.filter(s => s.venue === 'rh-lighter')
    .flatMap(s => RH_HISTORY.map(kind => rhStreamKey(s, kind))));
  const allStreams = input.store.listCursors();
  const upgraded = new Set(allStreams.filter(s => s.streamKey.startsWith('eth:wallet:')).map(s => s.walletHash));
  const activeStreams = allStreams.filter(s => {
    if (s.streamKey.startsWith('eth:mainnet:') && upgraded.has(s.walletHash)) return false;
    if (s.venue === 'rh-lighter' && s.strategy === 'ant-arb' && !activeRhStreams.has(s.streamKey)) return false;
    if (s.venue === 'binance') {
      if (activeBinanceRev === undefined) return true;
      return activeBinanceRev !== null && s.credentialRev === activeBinanceRev;
    }
    return isVenueWalletActive(s.venue, s.walletHash);
  });
  const publicStreams = activeStreams.map(({ credentialRev: _rev, strcVerified: _verified, ...rest }) => {
    if (rest.venue === 'rh-lighter' && rest.strategy === 'ant-arb' && rest.status !== 'ok') {
      const resume = input.store?.historyResume(rest.streamKey);
      if (resume?.page) return { ...rest, rhBackfillFrontierMs: resume.frontier };
    }
    return rest;
  });

  const hasAnyWatchOrDiscovered = watchWallets.some(w => w.enabled) || input.discoveredSources.length > 0;

  let lastSuccessAt: number | null = null;
  let hasTruncatedStreams = false;
  let hasPermissionDenied = Boolean(input.binanceDenied);
  let hasRateLimited = false;
  let antTruncated = false;
  let apyxTruncated = false;
  let antPermDenied = hasPermissionDenied;
  let apyxPermDenied = hasPermissionDenied;
  for (const s of activeStreams) {
    if (s.lastSuccessAt !== null && (lastSuccessAt === null || s.lastSuccessAt > lastSuccessAt)) {
      lastSuccessAt = s.lastSuccessAt;
    }
    // 反赌狗校准流只影响校准区块的完整度，不降级 ANT / Apyx 已实现归因的口径。
    if (isCalibrationStreamKey(s.streamKey)) continue;
    if (s.truncated) {
      hasTruncatedStreams = true;
      if (s.strategy === 'ant-arb' || s.strategy === 'shared') antTruncated = true;
      if (s.strategy === 'apyx-onchain-arb' || s.strategy === 'shared') apyxTruncated = true;
    }
    if (s.status === 'permission_denied') {
      hasPermissionDenied = true;
      if (s.strategy === 'ant-arb' || s.strategy === 'shared') antPermDenied = true;
      if (s.strategy === 'apyx-onchain-arb' || s.strategy === 'shared') apyxPermDenied = true;
    }
    if (s.status === 'rate_limited' && s.cooldownUntil > input.nowMs) hasRateLimited = true;
  }

  const antWarnings = new Set<string>(), apyxWarnings = new Set<string>();
  const warn = (scope: ExternalArbStrategy | 'shared', message: string) => {
    if (scope !== 'apyx-onchain-arb') antWarnings.add(message);
    if (scope !== 'ant-arb') apyxWarnings.add(message);
  };
  const failedStreams = activeStreams.filter(s => !isCalibrationStreamKey(s.streamKey)
    && (s.status === 'error' || s.status === 'rate_limited'));
  for (const s of activeStreams) {
    // RH 的逐笔流按合约和具体缺项合并提示，避免同一缺口重复报分页、失败和未覆盖。
    if (s.venue === 'rh-lighter' && s.strategy === 'ant-arb') continue;
    // 校准流的缺口由校准区块单独提示。
    if (isCalibrationStreamKey(s.streamKey)) continue;
    const venue = VENUE_LABELS[s.venue] ?? s.venue;
    if (s.status === 'error') warn(s.strategy, `${venue} 上次同步失败，请在「观察地址与同步」查看详情。`);
    else if (s.status === 'rate_limited') warn(s.strategy, `${venue} 上次同步受限流影响，冷却后可重试。`);
    else if (s.truncated) warn(s.strategy, `${venue} 历史尚未读完，请在「观察地址与同步」查看进度。`);
  }
  if (hasPermissionDenied) {
    warn(antPermDenied && apyxPermDenied ? 'shared' : antPermDenied ? 'ant-arb' : 'apyx-onchain-arb',
      'Binance 只读权限校验未通过（L209），已排除该账户缓存');
  }

  // 1. ANT 跨场所套利归因（严格过滤当前启用观察钱包、自动发现源、当前 Binance 凭据修订，并排除自动化钱包）
  const antSnapshots: ExternalArbSnapshotNote[] = activeSnapshots.map(s => ({
    venue: VENUE_LABELS[s.venue] ?? s.venue,
    accountRef: s.accountRef,
    symbol: s.symbol,
    positionQty: s.positionQty,
    realizedPnlUsd: s.realizedPnlUsd,
    unrealizedPnlUsd: s.unrealizedPnlUsd,
    observedAt: s.observedAt,
    note: s.note,
  }));

  const streams = new Map(activeStreams.map(s => [s.streamKey, s]));
  const missingHistory = (key: string) => {
    const stream = streams.get(key);
    return !stream || stream.status !== 'ok' || stream.lastSuccessAt === null
      || stream.cursorMs < (windowStartMs ?? 0) || (stream.coveredFromMs ?? 0) > (windowStartMs ?? 0);
  };
  const hlGap = [...(activeScopes?.hyperliquid ?? [])].some(hash =>
    ['fills', 'twap', 'funding'].some(kind => missingHistory(`hl:${kind}:${hash}`)));
  const ethGap = [...(activeScopes?.evm ?? [])].some(hash =>
    missingHistory('eth:wallet:' + hash) || missingHistory('eth:debt:' + hash)
    || (streams.has('bsc:wallet:' + hash) && missingHistory('bsc:wallet:' + hash)));
  const bnGap = (strategy: 'ant-arb' | 'apyx-onchain-arb') => Boolean(activeBinanceRev) &&
    ['um', 'pm-um'].some(scope => {
      const product = activeStreams.filter(s => s.streamKey.startsWith(`bn:${scope}:`));
      const latest = Math.max(...product.map(s => s.lastAttemptAt));
      if (product.length && product.every(s => s.lastAttemptAt < latest || s.status === 'idle')) return false;
      return SYMBOL_TARGETS.some(t => t.strategy === strategy && ['trades', 'funding'].some(kind =>
        missingHistory(`bn:${scope}:${kind}:${t.symbol}`)));
    });
  if (input.discoveryFailed) warn('shared', '资产来源读取失败，已排除未核实归属的记录。');
  const antGap = input.discoveryFailed || hlGap || bnGap('ant-arb');
  const apyxGap = input.discoveryFailed || hlGap || ethGap || bnGap('apyx-onchain-arb');
  const gapNote = (walletGap: boolean, venueGap: boolean) => windowStartMs === null
    ? '全部仅汇总已同步记录。' + (walletGap ? '钱包历史或借还事件尚未核全。' : '')
      + (venueGap ? '交易所未覆盖全部历史，最长回看 365 天。' : '')
    : '部分历史流水未覆盖所选时段，汇总仅含已同步记录。可在「观察地址与同步」核对覆盖范围。';
  const antGapNote = gapNote(false, hlGap || bnGap('ant-arb'));
  const apyxGapNote = gapNote(ethGap, hlGap || bnGap('apyx-onchain-arb'));
  if (antGap) warn('ant-arb', antGapNote);
  if (apyxGap) warn('apyx-onchain-arb', apyxGapNote);
  const rhAccountReady = (hash: string | null) => {
    const account = streams.get(`rh-lighter:account:${hash}`);
    return account?.status === 'ok' && account.lastSuccessAt !== null && account.cursorMs >= (windowStartMs ?? 0);
  };
  const rhAccountGap = [...(activeScopes?.lighter ?? [])].some(hash => !rhAccountReady(hash));
  const rhGaps = new Map<string, Set<typeof RH_HISTORY[number]>>();
  const rhReasons = new Map<string, Set<string>>();
  for (const snapshot of activeSnapshots) {
    if (snapshot.venue !== 'rh-lighter') continue;
    for (const kind of RH_HISTORY) {
      const key = rhStreamKey(snapshot, kind);
      const stream = streams.get(key);
      if (rhAccountReady(snapshot.walletHash)
          && stream?.status === 'ok' && !stream.truncated && stream.lastSuccessAt !== null
          && (stream.coveredFromMs ?? 0) <= (windowStartMs ?? 0) && stream.cursorMs >= (windowStartMs ?? 0)) continue;
      const gaps = rhGaps.get(snapshot.symbol) ?? new Set();
      gaps.add(kind);
      rhGaps.set(snapshot.symbol, gaps);
      const reason = !stream ? '尚未同步'
        : stream.status !== 'ok' || stream.truncated ? stream.errorSummary ?? '尚未读完'
        : stream.cursorMs < (windowStartMs ?? 0) ? '最近同步早于所选时段'
        : windowStartMs === null ? '回看时段有限，未覆盖「全部」历史'
        : '回看范围不足';
      const fields = rhReasons.get(reason) ?? new Set<string>();
      fields.add(`${snapshot.symbol} ${kind === 'trades' ? '成交' : '资金费'}`);
      rhReasons.set(reason, fields);
    }
  }
  // RH 钱包可有多个子账户。新快照证明归属已消失时，不得继续计入该账户旧流水。
  const antActive = (row: VenueFillRow | VenueFundingRow) => {
    if (row.venue === 'binance') return isBinanceActive(row.credentialRev);
    if (!isVenueWalletActive(row.venue, row.walletHash)) return false;
    if (row.venue !== 'rh-lighter') return true;
    const key = 'fillKey' in row ? row.fillKey : row.fundingKey;
    return activeRhStreams.has(key.slice(0, key.lastIndexOf(':')));
  };
  const antFills = input.store.queryVenueFills('ant-arb', windowStartMs, windowEndMs).filter(antActive);
  const antFundings = input.store.queryVenueFunding('ant-arb', windowStartMs, windowEndMs).filter(antActive);
  const antAgg = aggregateVenueLegs(antFills, antFundings, undefined, rhGaps);
  const antEnabled = antFills.length > 0 || antFundings.length > 0;
  const antNotes: string[] = [];
  if (antGap) antNotes.push(antGapNote);
  const noRhSource = antEnabled && activeScopes?.lighter.size === 0;
  if (noRhSource || rhAccountGap || rhGaps.size) {
    const warning = noRhSource
      ? 'ANT 汇总未覆盖 Lighter RH。可在资产页连接 Lighter RH，或为观察地址勾选 Lighter 后同步。'
      : rhAccountGap
        ? 'Lighter RH 账户尚未核全，ANT 汇总仅含已同步记录。请检查观察地址并重新同步。'
        : `Lighter RH ${[...rhReasons].map(([reason, fields]) => [...fields].join('、') + ' ' + reason).join('。')}。汇总仅含已同步流水，快照不计入盈亏。`;
    antNotes.push(warning);
    warn('ant-arb', warning);
  }
  if (!antEnabled) {
    antNotes.push(hasAnyWatchOrDiscovered
      ? '所选时段暂无 ANT 成交与资金费流水，可核对数据源和回看范围'
      : '未配置观察地址或交易所数据源，ANT 跨场所套利暂未启用');
  } else {
    const venues = [...new Set(antAgg.venues.filter(v => v.dataQuality !== 'unavailable').map(v => v.label))];
    antNotes.push(`按已同步的 ${venues.join('、')} 合约成交与资金费汇总，滑点与回合胜率未单列`);
    if (antAgg.twapFillCount > 0) antNotes.push(`已合并 ${antAgg.twapFillCount} 笔 Hyperliquid TWAP 切片成交`);
    if (antTruncated && activeStreams.some(s => s.venue !== 'rh-lighter' && s.truncated && s.strategy !== 'apyx-onchain-arb')) {
      antNotes.push('部分来源历史尚未读完');
    }
    if (antPermDenied) antNotes.push('Binance 只读权限受阻，CEX 腿暂未覆盖');
  }

  const antQuality: DataQualityLevel = !antEnabled
    ? 'unavailable'
    : (antGap || noRhSource || rhAccountGap || antAgg.incomplete || antTruncated || antPermDenied || antAgg.netPnlUsd === null
      || failedStreams.some(s => s.strategy !== 'apyx-onchain-arb'))
      ? 'partial'
      : 'complete';

  const missingTradeCount = !antAgg.fillCount && (rhAccountGap || [...rhGaps.values()].some(gaps => gaps.has('trades')));
  const antSummary: ExternalArbStrategySummary = {
    enabled: antEnabled,
    grossPnlUsd: antEnabled ? antAgg.grossPnlUsd : null,
    feesUsd: antEnabled ? antAgg.feesUsd : null,
    fundingUsd: antEnabled ? antAgg.fundingUsd : null,
    netPnlUsd: antEnabled ? antAgg.netPnlUsd : null,
    tradeCount: antEnabled && !missingTradeCount ? antAgg.fillCount : null,
    dataQuality: antQuality,
    notes: antNotes,
  };

  // 2. Apyx 链上 + STRC 对冲归因
  const strcHistory = input.store.queryVenueFills('apyx-onchain-arb', windowStartMs, windowEndMs, true)
    .filter(f => (f.venue === 'binance' ? isBinanceActive(f.credentialRev) : isVenueWalletActive(f.venue, f.walletHash)));
  const strcFundings = input.store.queryVenueFunding('apyx-onchain-arb', windowStartMs, windowEndMs)
    .filter(f => (f.venue === 'binance' ? isBinanceActive(f.credentialRev) : isVenueWalletActive(f.venue, f.walletHash)));
  const strcSnapshots: ExternalArbSnapshotNote[] = input.store.queryAccountSnapshots('apyx-onchain-arb')
    .filter(s => isVenueWalletActive(s.venue, s.walletHash))
    .map(s => ({
      venue: VENUE_LABELS[s.venue] ?? s.venue,
      accountRef: s.accountRef,
      symbol: s.symbol,
      positionQty: s.positionQty,
      realizedPnlUsd: s.realizedPnlUsd,
      unrealizedPnlUsd: s.unrealizedPnlUsd,
      observedAt: s.observedAt,
      note: s.note,
    }));
  const { rows: allOnchainUpToEnd, debtGaps } = readWalletLedger(input.store, activeStreams, input.store.queryOnchainTxsUpTo(windowEndMs)
    .filter(tx => isVenueWalletActive('ethereum', tx.walletHash)), windowEndMs);

  const strcProduct = (account: string) => account === 'asset:binance(um)' ? 'um' : account === 'asset:binance(pm-um)' ? 'pm-um' : null;
  // 逐笔证据与连续覆盖都须核实。升级后重读为空或未覆盖的旧行仍保留待核，不能算手动或自动。
  for (const fill of strcHistory) {
    if (fill.venue !== 'binance' || !fill.strcVerified) continue;
    const product = strcProduct(fill.accountRef);
    fill.strcVerified = !!product && coversStrc(streams.get(`bn:${product}:trades:${fill.symbol}`),
      fill.accountRef, fill.credentialRev, fill.tsMs, fill.tsMs);
  }
  const strcFills = strcHistory.filter(f => windowStartMs === null || f.tsMs >= windowStartMs);
  const owners = strcFundingOwners(strcHistory, strcFundings, input.dedupKeys, (row, start) => {
    const product = strcProduct(row.accountRef);
    if (!product || (input.strcAuthorization && (input.strcAuthorization[product] ?? Infinity) > start)) return false;
    return coversStrc(streams.get(`bn:${product}:trades:${row.symbol}`), row.accountRef, row.credentialRev, start, row.tsMs)
      && coversStrc(streams.get(`bn:${product}:funding:${row.symbol}`), row.accountRef, row.credentialRev, row.tsMs, row.tsMs);
  });
  // 无资金费记录只有在整段收入流核实后才表示零。不能借另一产品线的成功覆盖，也不能以旧游标补证。
  const strcFundingGap = ['um', 'pm-um'].some(product => {
    const account = `asset:binance(${product})`;
    const trades = streams.get(`bn:${product}:trades:STRCUSDT`);
    const income = streams.get(`bn:${product}:funding:STRCUSDT`);
    const row = strcHistory.find(f => f.venue === 'binance' && f.accountRef === account)
      ?? strcFundings.find(f => f.venue === 'binance' && f.accountRef === account);
    if (!row && (!trades || trades.status === 'idle') && (!income || income.status === 'idle')) return false;
    if (!trades || !income) return true;
    const revision = row?.credentialRev ?? trades.credentialRev;
    const from = windowStartMs ?? row?.tsMs ?? trades.coveredFromMs ?? 0;
    return !coversStrc(trades, account, revision, trades.cursorMs, trades.cursorMs)
      || !coversStrc(income, account, revision, from, Math.max(from, Math.min(windowEndMs, trades.cursorMs)))
      || strcFills.some(f => f.venue === 'binance' && f.accountRef === account && f.tsMs > income.cursorMs);
  });
  const disputedFunding = strcFundingGap || [...owners.values()].includes('unknown');
  if (strcFundingGap) warn('apyx-onchain-arb', 'Binance STRC 资金费流水未完整核验，资金费与净额待核。');
  else if (disputedFunding) warn('apyx-onchain-arb', 'Binance STRC 存在混合持仓，或缺少可信零仓起点及连续成交证据，资金费与净额待核。');
  const strcAgg = aggregateVenueLegs(strcFills, strcFundings, input.dedupKeys, undefined, owners, strcFundingGap);
  const disputedFills = strcAgg.venues.some(v => v.venue === 'binance' && v.regularFillCount === null);
  if (disputedFills) warn('apyx-onchain-arb', 'Binance STRC 成交未核实或缺少订单证据，成交归属与净额待核。');
  const onchainAgg = aggregateOnchainLegs(allOnchainUpToEnd, windowStartMs, input.dedupKeys.txHashes, debtGaps);

  const ccip = onchainAgg.ccipIsolation;
  if (ccip.txCount > 0) {
    const flows = Object.entries({
      apxUSD: ccip.netApxUsd, apyUSD: ccip.netApyUsd, sUSDat: ccip.netSusdat, 'USDC/USDT': ccip.netStable,
    }).filter(([, amount]) => amount !== 0).map(([symbol, amount]) => `${symbol} ${formatBridgeQty(amount)}`);
    warn('apyx-onchain-arb', `已隔离 ${ccip.txCount} 笔 CCIP / 跨链流动，${flows.length ? '净额为 ' + flows.join('，') : '各币种流入与流出相抵'}，不计入单链利润。已核对 BSC 双边并结转 ${ccip.carriedCount ?? 0} 笔成本。`);
  }
  if (onchainAgg.unmatchedSellCount > 0) {
    warn('apyx-onchain-arb', `链上有 ${onchainAgg.unmatchedSellCount} 笔卖出超出本链成本池（可能源自跨链转入或窗口前存量），未按 0 成本虚计利润`);
  }
  if (onchainAgg.unmatchedLpExitCount > 0) {
    warn('apyx-onchain-arb', `链上有 ${onchainAgg.unmatchedLpExitCount} 笔 LP 撤出/领费缺少对应建仓本金记录，未计作已实现利润`);
  }
  if (onchainAgg.pendingLpCostCount > 0) {
    warn('apyx-onchain-arb', `链上有 ${onchainAgg.pendingLpCostCount} 笔 LP 流水缺少仓位归属或完整的代币计价，成本待核，未计入已实现盈亏`);
  }
  if (debtGaps) warn('apyx-onchain-arb', `Morpho 有 ${debtGaps} 个钱包的借还事件未与钱包进度对齐，费用与净额待核。`);
  if (onchainAgg.unmatchedMorphoRepayCount > 0) {
    warn('apyx-onchain-arb', `Morpho 有 ${onchainAgg.unmatchedMorphoRepayCount} 笔缺少完整借还事件或份额无法核对，未计息。费用与净额待核，未核验实时负债。`);
  }
  if (onchainAgg.morphoStatus.openCycles) {
    warn('apyx-onchain-arb', `Morpho Blue 有 ${onchainAgg.morphoStatus.openCycles} 个周期尚未结清，借还净本金 $${onchainAgg.morphoStatus.openDebtUsdc.toFixed(2)}。未核验实时负债。`);
  }
  if (onchainAgg.excludedAutomatedTxCount > 0 || strcAgg.excludedAutomatedFillCount > 0) {
    warn('apyx-onchain-arb',
      `已自动剔除平台自动化执行器记录（链上 ${onchainAgg.excludedAutomatedTxCount} 笔，Binance 对冲 ${strcAgg.excludedAutomatedFillCount} 笔），避免与 apyx-exec / apyx-flash-loop 双计`,
    );
  }

  // 严格门控：仅当窗口内存在真实链上交易或有效外部 STRC 成交/资金费时才启用；纯只读快照或全被剔除的自动化单不触发 enabled=true
  const hasStrcActivity = strcAgg.venues.some(v => (v.regularFillCount ?? 0) + (v.twapFillCount ?? 0) + (v.fundingCount ?? 0) > 0);
  const apyxEnabled = onchainAgg.txCount > 0 || hasStrcActivity;

  // 合并链上已配对盈利 + Morpho 结清利息 + ETH Gas + STRC 对冲腿
  let apyxGross: number | null = null;
  let apyxFees: number | null = null;
  let apyxFunding: number | null = null;
  let apyxNet: number | null = null;

  if (apyxEnabled) {
    const strcGrossPart = hasStrcActivity || disputedFills ? strcAgg.grossPnlUsd : 0;
    const strcFeePart = hasStrcActivity || disputedFills ? strcAgg.feesUsd : 0;
    const strcFundPart = disputedFunding ? null : hasStrcActivity ? strcAgg.fundingUsd : 0;

    const onchainGrossPart = onchainAgg.hasMatchedRealized ? onchainAgg.matchedRealizedUsd : 0;
    const morphoCostPart = onchainAgg.morphoStatus.closedInterestCostUsd ?? 0;
    const gasCostPart = onchainAgg.totalGasUsd;

    if (strcGrossPart !== null) {
      apyxGross = round2(strcGrossPart + onchainGrossPart);
    }
    if (strcFeePart !== null && gasCostPart !== null && !debtGaps && !onchainAgg.unmatchedMorphoRepayCount) {
      apyxFees = round2(strcFeePart + morphoCostPart + gasCostPart);
    }
    if (strcFundPart !== null) {
      apyxFunding = round2(strcFundPart);
    }
    if (apyxGross !== null && apyxFees !== null && apyxFunding !== null) {
      apyxNet = round2(apyxGross + apyxFunding - apyxFees);
    }
  }

  const hasBsc = onchainAgg.protocols.some(p => p.protocol === 'bsc_swap');
  if (hasBsc) warn('apyx-onchain-arb', '已计入 BSC 兑换，尚未扣除 BNB Gas。');
  const apyxHasPartialFactor =
    hasBsc || strcAgg.incomplete
    || apyxGap
    || failedStreams.some(s => s.strategy !== 'ant-arb')
    || apyxTruncated
    || apyxPermDenied
    || onchainAgg.ccipIsolation.txCount > 0
    || onchainAgg.unmatchedSellCount > 0
    || onchainAgg.unmatchedLpExitCount > 0
    || onchainAgg.pendingLpCostCount > 0
    || onchainAgg.unmatchedMorphoRepayCount > 0
    || Boolean(onchainAgg.morphoStatus.openCycles)
    || onchainAgg.missingGasPrice
    || apyxNet === null;

  const apyxNotes: string[] = [];
  if (apyxGap) apyxNotes.push(apyxGapNote);
  if (disputedFills || disputedFunding) apyxNotes.push('Binance STRC 成交或资金费归属不明，净额待核');
  if (!apyxEnabled && !disputedFills && !disputedFunding) {
    apyxNotes.push(hasAnyWatchOrDiscovered
      ? '所选时段暂无链上 apxUSD/apyUSD/sUSDat 或 STRC 对冲记录，可核对数据源和回看范围'
      : '未配置观察地址或交易所数据源，Apyx 链上+STRC 对冲暂未启用');
  } else if (apyxEnabled) {
    apyxNotes.push('合并 Ethereum 链上已配对盈利（UniV4/V3 LP、Pendle、Curve、CoW、Merkl）、Morpho 已核利息、Gas（按同步时 ETH 价）与 STRC 对冲（HL 含 TWAP + Binance 已排重）');
    if (hasBsc) apyxNotes.push('包含 BSC 兑换，未扣 BNB Gas');
    if (strcAgg.twapFillCount > 0) apyxNotes.push(`STRC 对冲已补齐 ${strcAgg.twapFillCount} 笔 Hyperliquid TWAP 切片`);
    if (onchainAgg.ccipIsolation.txCount > 0) apyxNotes.push(`已隔离 ${onchainAgg.ccipIsolation.txCount} 笔 CCIP 跨链腿`);
    if (onchainAgg.unmatchedSellCount > 0) apyxNotes.push(`${onchainAgg.unmatchedSellCount} 笔链上卖出缺少本链成本基础，未计入利润`);
    if (onchainAgg.unmatchedLpExitCount > 0) apyxNotes.push(`${onchainAgg.unmatchedLpExitCount} 笔 LP 撤出缺少建仓本金记录，未计作利润`);
    if (onchainAgg.pendingLpCostCount > 0) apyxNotes.push(`${onchainAgg.pendingLpCostCount} 笔 LP 流水成本待核，未计入已实现盈亏`);
    if (debtGaps) apyxNotes.push('Morpho 借还历史未对齐，费用与净额留空');
    if (onchainAgg.unmatchedMorphoRepayCount > 0) apyxNotes.push(`${onchainAgg.unmatchedMorphoRepayCount} 笔 Morpho 借还待核，费用与净额留空`);
    if (onchainAgg.missingGasPrice) apyxNotes.push('部分链上交易缺少 ETH 参考价，手续费与净盈亏如实留空');
    if (onchainAgg.excludedAutomatedTxCount > 0 || strcAgg.excludedAutomatedFillCount > 0) {
      apyxNotes.push(`已剔除自动化执行记录（链上 ${onchainAgg.excludedAutomatedTxCount} 笔 / 对冲 ${strcAgg.excludedAutomatedFillCount} 笔）`);
    }
    if (apyxTruncated) apyxNotes.push('存在分页截断流，数据质量降为 partial');
    if (apyxPermDenied) apyxNotes.push('Binance 只读权限受阻，CEX 对冲腿暂未覆盖');
  }

  const apyxQuality: DataQualityLevel = !apyxEnabled
    ? 'unavailable'
    : apyxHasPartialFactor
      ? 'partial'
      : 'complete';

  const apyxSummary: ExternalArbStrategySummary = {
    enabled: apyxEnabled,
    grossPnlUsd: apyxGross,
    feesUsd: apyxFees,
    fundingUsd: apyxFunding,
    netPnlUsd: apyxNet,
    tradeCount: apyxEnabled && !disputedFills ? (onchainAgg.txCount + strcAgg.fillCount) : null,
    dataQuality: apyxQuality,
    notes: apyxNotes,
  };

  // 3. 反赌狗校准汇总（HL 期现 MTM 校准 & openOrders 马丁风险、Lighter 2^48-k 全树 & trade/staking 剥离、Variational EIP-1167 结算池跨所闭环）
  const activeHlCalRows = input.store.listHlCalibrations()
    .filter(r => isVenueWalletActive('hyperliquid', r.walletHash));
  const hlByWallet = new Map(activeHlCalRows.map(r => [r.walletHash, r]));
  const hlCalibrationViews: HyperliquidWalletCalibrationView[] = activeHlCalRows.map(
    ({ walletHash: _wh, ...rest }) => rest,
  );

  const activeLtCalRows = input.store.listLighterCalibrations()
    .filter(r => isVenueWalletActive('lighter', r.walletHash));
  const ltByWallet = new Map(activeLtCalRows.map(r => [r.walletHash, r]));
  const lighterCalibrationViews: LighterWalletCalibrationView[] = activeLtCalRows.map(
    ({ walletHash: _wh, ...rest }) => rest,
  );

  const activeVarPools = input.store.listVariationalPools()
    .filter(p => isVenueWalletActive('variational', p.walletHash));
  const allVarFlows = activeVarPools.length > 0
    ? input.store.queryVariationalPoolFlows().filter(f => isVenueWalletActive('variational', f.walletHash))
    : [];
  const flowsByPoolKey = new Map<string, typeof allVarFlows>();
  for (const flow of allVarFlows) {
    const key = `${flow.walletHash}:${flow.poolAddress}`;
    const arr = flowsByPoolKey.get(key) ?? [];
    arr.push(flow);
    flowsByPoolKey.set(key, arr);
  }

  // 先按单池统计充值/提现/OLP 结算，再按 walletHash 汇总同地址名下全部 SettlementPool 的 OLP 净结算后再加一次 HL + Lighter，
  // 杜绝同一观察地址拥有 >= 2 个 SettlementPool 时在每池重复扣减全量 HL + Lighter 盈亏。
  const perPoolComputed = activeVarPools.map(pool => {
    const flows = flowsByPoolKey.get(`${pool.walletHash}:${pool.poolAddress}`) ?? [];
    let userDep = new TokenAmount(0);
    let userWdr = new TokenAmount(0);
    let olpIn = new TokenAmount(0);
    let olpOut = new TokenAmount(0);

    for (const fl of flows) {
      const units = /^\d+$/.test(fl.amountRaw)
        ? new TokenAmount(fl.amountRaw).div(1_000_000)
        : new TokenAmount(fl.amountUsdc);
      if (fl.direction === 'user_deposit') userDep = userDep.plus(units);
      else if (fl.direction === 'user_withdraw') userWdr = userWdr.plus(units);
      else if (fl.direction === 'olp_settle_in') olpIn = olpIn.plus(units);
      else if (fl.direction === 'olp_settle_out') olpOut = olpOut.plus(units);
    }

    const olpNet = olpIn.minus(olpOut);
    const estBal = userDep.minus(userWdr).plus(olpNet);
    return {
      pool,
      txCount: flows.length,
      userDep,
      userWdr,
      olpIn,
      olpOut,
      olpNet,
      estBal,
    };
  });

  const walletVarTotals = new Map<string, { olpNet: InstanceType<typeof TokenAmount>; allPoolsComplete: boolean }>();
  for (const item of perPoolComputed) {
    const prev = walletVarTotals.get(item.pool.walletHash);
    walletVarTotals.set(item.pool.walletHash, {
      olpNet: (prev?.olpNet ?? new TokenAmount(0)).plus(item.olpNet),
      allPoolsComplete: (prev?.allPoolsComplete ?? true) && item.pool.completeness === 'complete',
    });
  }

  const emittedClosedLoopWallets = new Set<string>();
  const variationalPoolViews: VariationalSettlementPoolView[] = perPoolComputed.map(item => {
    const { pool, txCount, userDep, userWdr, olpIn, olpOut, olpNet, estBal } = item;
    const olpNetSettlementUsdc = round2(olpNet.toNumber());
    const walletAgg = walletVarTotals.get(pool.walletHash)!;

    const hlLeg = hlByWallet.get(pool.walletHash);
    const ltLeg = ltByWallet.get(pool.walletHash);
    const hasCounterVenuePnl = (hlLeg?.calibratedNetPnlUsd !== null && hlLeg?.calibratedNetPnlUsd !== undefined)
      || (ltLeg?.mergedTradePnlUsd !== null && ltLeg?.mergedTradePnlUsd !== undefined);
    const isPrimaryWalletPool = !emittedClosedLoopWallets.has(pool.walletHash);
    emittedClosedLoopWallets.add(pool.walletHash);

    const crossVenueClosedLoopNetUsd = isPrimaryWalletPool && hasCounterVenuePnl
      ? round2((hlLeg?.calibratedNetPnlUsd ?? 0) + (ltLeg?.mergedTradePnlUsd ?? 0) + walletAgg.olpNet.toNumber())
      : null;
    const crossVenueCompleteness: CalibrationCompleteness = (
      walletAgg.allPoolsComplete
      && (!hlLeg || hlLeg.completeness === 'complete')
      && (!ltLeg || ltLeg.completeness === 'complete')
    ) ? 'complete' : 'incomplete';

    return {
      traderRef: pool.traderRef,
      maskedPoolAddress: maskEvmAddress(pool.poolAddress),
      completeness: pool.completeness,
      incompleteReason: pool.incompleteReason,
      createdBlock: pool.createdBlock,
      txCount,
      userDepositUsdc: round2(userDep.toNumber()),
      userWithdrawUsdc: round2(userWdr.toNumber()),
      olpSettleInUsdc: round2(olpIn.toNumber()),
      olpSettleOutUsdc: round2(olpOut.toNumber()),
      olpNetSettlementUsdc,
      estimatedPoolBalanceUsdc: round2(estBal.toNumber()),
      crossVenueClosedLoopNetUsd,
      crossVenueCompleteness,
      observedAt: pool.observedAt,
    };
  });

  for (const hl of hlCalibrationViews) {
    if (hl.completeness === 'incomplete') {
      warn('shared',
        `Hyperliquid 观察账户 ${hl.accountRef} 全子账户树或持仓校准未完整读取（已合并 ${hl.mergedAccountCount}/${1 + hl.subaccountCount} 户，失败 ${hl.failedSubaccountCount} 项，L093），禁止将残缺子树当作完整净值。`,
      );
    }
    if (hl.spotPerpIllusion) {
      warn('shared',
        `Hyperliquid 观察账户 ${hl.accountRef} 检出期现单腿 MTM 幻觉：单边永续 perpAllTime ${fmtSignedUsdInline(hl.perpAllTimePnlUsd)}，期现合并真实净利 portfolio.allTime ${fmtSignedUsdInline(hl.calibratedNetPnlUsd)}。`,
      );
    }
    if (hl.martingaleRisk === 'critical') {
      warn('shared',
        `Hyperliquid 观察账户 ${hl.accountRef} 检出高危马丁格尔挂单炸弹：未成交挂单 ${hl.openOrderCount} 张（挂单/净值 ${fmtMultipleInline(hl.restingOrderMultiple)}，潜在总杠杆 ${fmtMultipleInline(hl.potentialLeverage)} > 3.0x）！`,
      );
    } else if (hl.martingaleRisk === 'watch') {
      warn('shared',
        `Hyperliquid 观察账户 ${hl.accountRef} 挂单潜在总杠杆 ${fmtMultipleInline(hl.potentialLeverage)}（> 1.25x 观察提示，未成交挂单 ${hl.openOrderCount} 张）。`,
      );
    }
  }

  for (const lt of lighterCalibrationViews) {
    if (lt.completeness === 'incomplete') {
      warn('shared',
        `Lighter 观察账户 ${lt.accountRef} 全子账户树或 /pnl 序列未完整读取（失败 ${lt.failedPnlAccountCount} 户，L093），汇总已标记 incomplete。`,
      );
    }
    if (lt.subaccountLossConcealment) {
      warn('shared',
        `Lighter 观察账户 ${lt.accountRef} 检出子账户分片藏亏陷阱：主号交易 ${fmtSignedUsdInline(lt.mainTradePnlUsd)}，${lt.subaccountCount} 个 2^48-k 子号交易 ${fmtSignedUsdInline(lt.subaccountTradePnlUsd)}，全树合并纯交易 ${fmtSignedUsdInline(lt.mergedTradePnlUsd)}！`,
      );
    }
  }

  for (const vp of variationalPoolViews) {
    if (vp.completeness === 'incomplete') {
      warn('shared',
        `Variational 专属结算池 ${vp.maskedPoolAddress}（${vp.traderRef}）Arbitrum 日志尚未读完（L093），结算净额仅供参考。`,
      );
    }
  }

  const calibration: ExternalArbCalibrationSummary = {
    hyperliquid: hlCalibrationViews,
    lighter: lighterCalibrationViews,
    variationalPools: variationalPoolViews,
    hasIncompleteTrees: hlCalibrationViews.some(r => r.completeness === 'incomplete')
      || lighterCalibrationViews.some(r => r.completeness === 'incomplete')
      || variationalPoolViews.some(r => r.completeness === 'incomplete'),
    hasMartingaleCritical: hlCalibrationViews.some(r => r.martingaleRisk === 'critical'),
    hasMartingaleWatch: hlCalibrationViews.some(r => r.martingaleRisk === 'watch'),
    hasSpotPerpIllusion: hlCalibrationViews.some(r => r.spotPerpIllusion),
    hasSubaccountConcealment: lighterCalibrationViews.some(r => r.subaccountLossConcealment),
  };

  const syncState: ExternalArbSyncState = {
    available: true,
    error: null,
    inProgress: input.inProgress,
    lastRunAt: input.lastRunAt,
    lastSuccessAt,
    cooldownUntil: input.globalCooldownUntil,
    hasTruncatedStreams,
    hasPermissionDenied,
    hasRateLimited,
    streams: publicStreams,
  };

  const warningsByStrategy = { 'ant-arb': [...antWarnings], 'apyx-onchain-arb': [...apyxWarnings] };
  const warnings = [...new Set([...antWarnings, ...apyxWarnings])];
  const report: ExternalArbReport = {
    generatedAt: input.nowMs,
    range: input.range,
    windowStartMs,
    windowEndMs,
    syncState,
    watchWallets,
    discoveredSources: input.discoveredSources,
    excludedAutomatedWalletCount,
    warnings,
    warningsByStrategy,
    calibration,
    antArb: {
      summary: antSummary,
      venues: antAgg.venues,
      snapshots: antSnapshots,
    },
    apyxOnchainArb: {
      summary: apyxSummary,
      onchainProtocols: onchainAgg.protocols,
      hedgeVenues: strcAgg.venues,
      snapshots: strcSnapshots,
      ccipIsolation: onchainAgg.ccipIsolation,
      morphoStatus: onchainAgg.morphoStatus,
      unmatchedSellCount: onchainAgg.unmatchedSellCount,
      excludedAutomatedTxCount: onchainAgg.excludedAutomatedTxCount,
      excludedAutomatedHedgeCount: strcAgg.excludedAutomatedFillCount,
      totalGasEth: onchainAgg.totalGasEth,
      totalGasUsd: onchainAgg.totalGasUsd,
    },
  };

  const antRow: StrategyAttributionRow = {
    module: 'ant-arb',
    label: 'ANT 跨场所套利',
    href: '#/analytics',
    enabled: antSummary.enabled,
    paperOnly: false,
    grossPnlUsd: antSummary.grossPnlUsd,
    feesUsd: antSummary.feesUsd,
    fundingUsd: antSummary.fundingUsd,
    slippageUsd: null,
    netPnlUsd: antSummary.netPnlUsd,
    tradeCount: antSummary.tradeCount,
    winCount: null,
    winRate: null,
    paperVsLive: null,
    dataQuality: antSummary.dataQuality,
    notes: antSummary.notes,
  };

  const apyxOnchainRow: StrategyAttributionRow = {
    module: 'apyx-onchain-arb',
    label: 'Apyx 链上+STRC 对冲',
    href: '#/analytics',
    enabled: apyxSummary.enabled,
    paperOnly: false,
    grossPnlUsd: apyxSummary.grossPnlUsd,
    feesUsd: apyxSummary.feesUsd,
    fundingUsd: apyxSummary.fundingUsd,
    slippageUsd: null,
    netPnlUsd: apyxSummary.netPnlUsd,
    tradeCount: apyxSummary.tradeCount,
    winCount: null,
    winRate: null,
    paperVsLive: null,
    dataQuality: apyxSummary.dataQuality,
    notes: apyxSummary.notes,
  };

  const badge: ExternalArbOverviewBadge = {
    available: true,
    inProgress: input.inProgress,
    lastSuccessAt,
    watchWalletCount: watchWallets.length,
    discoveredSourceCount: input.discoveredSources.length,
    warningCount: warnings.length,
  };

  return { report, antRow, apyxOnchainRow, badge };
}
