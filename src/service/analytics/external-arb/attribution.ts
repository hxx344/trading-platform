// 外部与链上套利纯本地归因聚合引擎（docs/analytics.md）：
// - 零外网请求：仅读取 analytics-external-arb.sqlite 本地缓存与自动化排重键
// - 防误算：CCIP 跨链单边流隔离、Morpho 未还债务不计盈利、链上配对成本法不按 0 成本虚计无本链成本的卖出
// - 防双计：自动剔除命中 apyx-exec / apyx-flash-loop 的链上 txHash 与 Binance STRCUSDT orderId
import {
  round2,
  round4,
  windowBounds,
  type AnalyticsRange,
  type DataQualityLevel,
  type StrategyAttributionRow,
} from '../types.ts';
import type { ExternalArbStore } from './store.ts';
import type {
  DiscoveredSourceView,
  ExternalArbDedupKeys,
  ExternalArbOverviewBadge,
  ExternalArbReport,
  ExternalArbSnapshotNote,
  ExternalArbStrategySummary,
  ExternalArbSyncState,
  ExternalArbVenueBreakdown,
  OnchainProtocol,
  OnchainProtocolBreakdown,
  OnchainTxRow,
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
  ccip_bridge: 'Chainlink CCIP / 跨链净流动（隔离）',
  transfer: '其他转账',
  other_apx: '其他生态合约',
  eth_gas: 'Ethereum Gas 成本',
};

const VENUE_LABELS: Record<string, string> = {
  hyperliquid: 'Hyperliquid DEX',
  binance: 'Binance 合约',
  lighter: 'Lighter 主网',
  'rh-lighter': 'Lighter RH',
};

function parseOtherFlows(raw: string): Record<string, number> {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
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

function aggregateVenueLegs(
  fills: readonly VenueFillRow[],
  fundings: readonly VenueFundingRow[],
  excludeBinanceOrderIds: ReadonlySet<string>,
): VenueAgg {
  interface Bucket {
    venue: string;
    symbol: string;
    regularFillCount: number;
    twapFillCount: number;
    fundingCount: number;
    excludedAutomatedFillCount: number;
    buyQty: number;
    sellQty: number;
    grossSum: number;
    grossKnown: boolean;
    hasFills: boolean;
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
        buyQty: 0,
        sellQty: 0,
        grossSum: 0,
        grossKnown: true,
        hasFills: false,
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
    if (fill.venue === 'binance' && fill.orderId && excludeBinanceOrderIds.has(fill.orderId)) {
      const b = getBucket(fill.venue, fill.symbol);
      b.excludedAutomatedFillCount += 1;
      excludedTotal += 1;
      continue;
    }
    const b = getBucket(fill.venue, fill.symbol);
    b.hasFills = true;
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
    b.hasFunding = true;
    b.fundingCount += 1;
    if (f.amountUsd !== null && Number.isFinite(f.amountUsd)) {
      b.fundingSum += f.amountUsd;
    } else {
      b.fundingKnown = false;
    }
  }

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
    const grossPnlUsd = b.hasFills ? (b.grossKnown ? round2(b.grossSum) : null) : (b.hasFunding ? 0 : null);
    const feesUsd = b.hasFills ? (b.feeKnown ? round2(b.feeSum) : null) : (b.hasFunding ? 0 : null);
    const fundingUsd = b.hasFunding ? (b.fundingKnown ? round2(b.fundingSum) : null) : (b.hasFills ? 0 : null);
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
    if (active && !rowComplete) notes.push('部分成交缺少 USD 计价盈亏或非稳定币手续费');

    venues.push({
      venue: b.venue,
      label: VENUE_LABELS[b.venue] ?? b.venue,
      symbol: b.symbol,
      regularFillCount: b.regularFillCount,
      twapFillCount: b.twapFillCount,
      fundingCount: b.fundingCount,
      excludedAutomatedFillCount: b.excludedAutomatedFillCount,
      buyQty: round4(b.buyQty),
      sellQty: round4(b.sellQty),
      grossPnlUsd,
      feesUsd,
      fundingUsd,
      netPnlUsd,
      dataQuality: !active ? 'unavailable' : rowComplete ? 'complete' : 'partial',
      note: notes.length > 0 ? notes.join('；') : null,
    });
  }

  // 精确去重成交笔数（每条非排除的 venue_fills 记 1 笔）
  fillCount = fills.filter(f => !(f.venue === 'binance' && f.orderId && excludeBinanceOrderIds.has(f.orderId))).length;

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
  morphoStatus: {
    borrowedUsdc: number;
    repaidUsdc: number;
    openDebtUsdc: number;
    closedInterestCostUsd: number | null;
  };
  ccipIsolation: {
    txCount: number;
    netApxUsd: number;
    netApyUsd: number;
    netSusdat: number;
  };
  unmatchedSellCount: number;
  excludedAutomatedTxCount: number;
  totalGasEth: number;
  totalGasUsd: number | null;
  missingGasPrice: boolean;
}

function aggregateOnchainLegs(
  allTxsUpToEnd: readonly OnchainTxRow[],
  windowStartMs: number | null,
  excludeTxHashes: ReadonlySet<string>,
): OnchainAgg {
  // 按时间正序维护每个钱包的本链加权平均成本池（apxUSD / apyUSD / sUSDat）及 LP 跨交易本金池
  interface WalletPools {
    apxUSD: CostPool;
    apyUSD: CostPool;
    sUSDat: CostPool;
    lpCapitalUsd: number;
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
        lpCapitalUsd: 0,
      };
      poolsByWallet.set(walletHash, p);
    }
    return p;
  };

  interface ProtoBucket {
    protocol: OnchainProtocol;
    txCount: number;
    usdcNet: number;
    apxNet: number;
    apyNet: number;
    susdatNet: number;
    matchedRealized: number;
    hasMatched: boolean;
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
        usdcNet: 0,
        apxNet: 0,
        apyNet: 0,
        susdatNet: 0,
        matchedRealized: 0,
        hasMatched: false,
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
  let morphoBorrowed = 0;
  let morphoRepaid = 0;
  let ccipTxCount = 0;
  let ccipNetApx = 0;
  let ccipNetApy = 0;
  let ccipNetSusdat = 0;
  let unmatchedSellCount = 0;
  let excludedAutomatedTxCount = 0;
  let totalGasEth = 0;
  let totalGasUsdSum = 0;
  let missingGasPrice = false;

  // 维护每钱包 Morpho 全历史借还负债，判定债务是否已闭合
  let allTimeMorphoBorrowed = 0;
  let allTimeMorphoRepaid = 0;

  for (const tx of allTxsUpToEnd) {
    const inWin = windowStartMs === null || tx.tsMs >= windowStartMs;
    if (tx.automatedSource !== null || excludeTxHashes.has(tx.txHash.toLowerCase())) {
      if (inWin) excludedAutomatedTxCount += 1;
      continue;
    }

    const other = parseOtherFlows(tx.otherTokenFlowsJson);
    const susdatDelta = other.sUSDat ?? 0;
    const pools = getPools(tx.walletHash);

    if (inWin) {
      txCount += 1;
      totalGasEth += tx.ethGasEth;
      if (tx.ethGasEth > 0) {
        if (tx.gasUsd !== null && Number.isFinite(tx.gasUsd)) {
          totalGasUsdSum += tx.gasUsd;
        } else {
          missingGasPrice = true;
        }
      }
      const pb = getProto(tx.protocol);
      pb.txCount += 1;
      pb.usdcNet += tx.usdcDelta;
      pb.apxNet += tx.apxDelta;
      pb.apyNet += tx.apyDelta;
      pb.susdatNet += susdatDelta;
      pb.gasEth += tx.ethGasEth;
      if (tx.ethGasEth > 0) {
        if (tx.gasUsd !== null && Number.isFinite(tx.gasUsd)) pb.gasUsdSum += tx.gasUsd;
        else pb.gasAllPriced = false;
      }
    }

    // 失败交易仅耗 Gas，不改变代币库存与盈亏
    if (tx.txStatus === 0) continue;

    // 1. CCIP 跨链隔离：不计入已实现损益，也不按 0 成本塞入本链成本池
    if (tx.ccipFlagged || tx.protocol === 'ccip_bridge') {
      if (inWin) {
        ccipTxCount += 1;
        ccipNetApx += tx.apxDelta;
        ccipNetApy += tx.apyDelta;
        ccipNetSusdat += susdatDelta;
      }
      // 跨出本链时按当前平均成本核销库存，避免剩余库存虚高
      for (const [sym, delta] of [['apxUSD', tx.apxDelta], ['apyUSD', tx.apyDelta], ['sUSDat', susdatDelta]] as const) {
        if (delta < -1e-6 && pools[sym].qty > 1e-6) {
          const outQty = Math.min(-delta, pools[sym].qty);
          const avgCost = pools[sym].costUsd / pools[sym].qty;
          pools[sym].qty -= outQty;
          pools[sym].costUsd = Math.max(0, pools[sym].costUsd - outQty * avgCost);
        }
      }
      continue;
    }

    // 2. Morpho Blue 循环贷：记录借入/偿还 USDC（绝不将借入 USDC 计作盈利）
    if (tx.protocol === 'morpho_blue') {
      if (tx.usdcDelta > 0) {
        allTimeMorphoBorrowed += tx.usdcDelta;
        if (inWin) morphoBorrowed += tx.usdcDelta;
      } else if (tx.usdcDelta < 0) {
        allTimeMorphoRepaid += -tx.usdcDelta;
        if (inWin) morphoRepaid += -tx.usdcDelta;
      }
      continue;
    }

    // 3. Merkl 激励：USDC 稳定币直接计入已实现激励，核心生态代币按 0 成本入池或在未来核销
    if (tx.protocol === 'merkl_reward') {
      if (tx.usdcDelta > 0 && inWin) {
        merklRewardUsd += tx.usdcDelta;
        matchedRealizedTotal += tx.usdcDelta;
        hasMatchedRealized = true;
        const pb = getProto(tx.protocol);
        pb.matchedRealized += tx.usdcDelta;
        pb.hasMatched = true;
      }
      // 领取的 apxUSD/apyUSD 激励转入库存（成本为 0，在后续卖出时按真实成交价体现激励兑现）
      if (tx.apxDelta > 0) pools.apxUSD.qty += tx.apxDelta;
      if (tx.apyDelta > 0) pools.apyUSD.qty += tx.apyDelta;
      if (susdatDelta > 0) pools.sUSDat.qty += susdatDelta;
      continue;
    }

    // 4. Vault Unlock Receipt 赎回（apyUSD -> apxUSD）：成本结转，不伪造瞬时收益
    if (tx.protocol === 'unlock_receipt') {
      if (tx.apyDelta < -1e-6 && pools.apyUSD.qty > 1e-6) {
        const burnQty = Math.min(-tx.apyDelta, pools.apyUSD.qty);
        const carryCost = (pools.apyUSD.costUsd / pools.apyUSD.qty) * burnQty;
        pools.apyUSD.qty -= burnQty;
        pools.apyUSD.costUsd = Math.max(0, pools.apyUSD.costUsd - carryCost);
        // 若同笔铸出 apxUSD 则直接结转，否则暂记到 apxUSD 成本池（claim 时补数量）
        pools.apxUSD.costUsd += carryCost;
      }
      if (tx.apxDelta > 1e-6) {
        pools.apxUSD.qty += tx.apxDelta;
      }
      continue;
    }

    // 5. 核心代币内部互换（如 apxUSD <-> apyUSD / apxUSD <-> sUSDat，无 USDC 现金流）：成本结转
    const tokenDeltas: Array<{ sym: 'apxUSD' | 'apyUSD' | 'sUSDat'; delta: number }> = [
      { sym: 'apxUSD', delta: tx.apxDelta },
      { sym: 'apyUSD', delta: tx.apyDelta },
      { sym: 'sUSDat', delta: susdatDelta },
    ];
    const positives = tokenDeltas.filter(d => d.delta > 1e-6);
    const negatives = tokenDeltas.filter(d => d.delta < -1e-6);

    if (Math.abs(tx.usdcDelta) < 1e-4 && positives.length > 0 && negatives.length > 0) {
      let carriedCost = 0;
      for (const neg of negatives) {
        const p = pools[neg.sym];
        const qtyOut = Math.min(-neg.delta, p.qty);
        if (qtyOut > 1e-6 && p.qty > 1e-6) {
          const avg = p.costUsd / p.qty;
          const c = qtyOut * avg;
          p.qty -= qtyOut;
          p.costUsd = Math.max(0, p.costUsd - c);
          carriedCost += c;
        }
      }
      const totalIn = positives.reduce((s, d) => s + d.delta, 0);
      for (const pos of positives) {
        const share = totalIn > 0 ? pos.delta / totalIn : 0;
        pools[pos.sym].qty += pos.delta;
        pools[pos.sym].costUsd += carriedCost * share;
      }
      continue;
    }

    // 5b. 链上 LP 跨交易本金池（UniV4/UniV3/PancakeV3/Curve 单边或双边建仓 -> 撤出/换仓/收手续费）
    if (LP_PROTOCOLS.has(tx.protocol)) {
      // 建仓/增资（流出 USDC 和/或核心代币，无核心代币流入）：把本金记入 LP 资金池
      if (positives.length === 0 && (tx.usdcDelta < -1e-4 || negatives.length > 0)) {
        if (tx.usdcDelta < -1e-4) {
          pools.lpCapitalUsd += -tx.usdcDelta;
        }
        for (const neg of negatives) {
          const p = pools[neg.sym];
          const qtyOut = Math.min(-neg.delta, Math.max(0, p.qty));
          if (qtyOut > 1e-6 && p.qty > 1e-6) {
            const carried = (p.costUsd / p.qty) * qtyOut;
            p.qty -= qtyOut;
            p.costUsd = Math.max(0, p.costUsd - carried);
            pools.lpCapitalUsd += carried;
          }
        }
        continue;
      }

      // 撤出流动性拿到核心代币（可能同时拿回剩余 USDC / 手续费）：用 LP 本金池冲抵并把剩余成本结转给核心代币
      if (positives.length > 0 && negatives.length === 0 && tx.usdcDelta >= -1e-4) {
        const returnedUsdc = Math.max(0, tx.usdcDelta);
        let assignedCostUsd = 0;
        if (pools.lpCapitalUsd > 1e-4) {
          if (returnedUsdc >= pools.lpCapitalUsd) {
            const surplusUsd = returnedUsdc - pools.lpCapitalUsd;
            pools.lpCapitalUsd = 0;
            if (surplusUsd > 1e-4 && inWin) {
              matchedRealizedTotal += surplusUsd;
              hasMatchedRealized = true;
              const pb = getProto(tx.protocol);
              pb.matchedRealized += surplusUsd;
              pb.hasMatched = true;
            }
          } else {
            assignedCostUsd = pools.lpCapitalUsd - returnedUsdc;
            pools.lpCapitalUsd = 0;
          }
        }
        const totalIn = positives.reduce((s, d) => s + d.delta, 0);
        for (const pos of positives) {
          const share = totalIn > 0 ? pos.delta / totalIn : 0;
          pools[pos.sym].qty += pos.delta;
          pools[pos.sym].costUsd += assignedCostUsd * share;
        }
        continue;
      }

      // 纯 USDC 撤出或收手续费（无核心代币流）：先冲减 LP 本金，超出本金部分才计为已实现 LP 收益
      if (positives.length === 0 && negatives.length === 0 && tx.usdcDelta > 1e-4) {
        let realizedGain = 0;
        if (pools.lpCapitalUsd > 1e-4) {
          const principalReturn = Math.min(pools.lpCapitalUsd, tx.usdcDelta);
          pools.lpCapitalUsd -= principalReturn;
          realizedGain = tx.usdcDelta - principalReturn;
        } else if (tx.action === 'lp_collect') {
          realizedGain = tx.usdcDelta;
        }
        if (realizedGain > 1e-4 && inWin) {
          matchedRealizedTotal += realizedGain;
          hasMatchedRealized = true;
          const pb = getProto(tx.protocol);
          pb.matchedRealized += realizedGain;
          pb.hasMatched = true;
        }
        continue;
      }
    }

    // 6. 买入核心代币（流出 USDC、流入核心代币）：按实付 USDC 记入加权平均成本池
    if (tx.usdcDelta < -1e-4 && positives.length > 0) {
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
    if (tx.usdcDelta > 1e-4 && negatives.length > 0) {
      const proceedsUsd = tx.usdcDelta;
      const totalOut = negatives.reduce((s, d) => s + (-d.delta), 0);
      let txMatchedPnl = 0;
      let txHadMatched = false;
      let txUnmatched = false;

      for (const neg of negatives) {
        const sellQty = -neg.delta;
        const p = pools[neg.sym];
        const shareProceeds = totalOut > 0 ? proceedsUsd * (sellQty / totalOut) : 0;
        const matchedQty = Math.min(sellQty, Math.max(0, p.qty));
        if (matchedQty > 1e-6 && p.qty > 1e-6) {
          const avgCost = p.costUsd / p.qty;
          const matchedCost = matchedQty * avgCost;
          const matchedProceeds = shareProceeds * (matchedQty / sellQty);
          p.qty -= matchedQty;
          p.costUsd = Math.max(0, p.costUsd - matchedCost);
          txMatchedPnl += matchedProceeds - matchedCost;
          txHadMatched = true;
        }
        if (sellQty - matchedQty > 1e-3) {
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

  // Morpho 债务闭合判定（全历史借还差额 <= $1 视为已结清，真实借贷净利息 = repaid - borrowed）
  const openDebtUsdc = round2(Math.max(0, allTimeMorphoBorrowed - allTimeMorphoRepaid));
  const closedInterestCostUsd = (allTimeMorphoBorrowed > 0 || allTimeMorphoRepaid > 0) && openDebtUsdc <= 1
    ? round2(Math.max(0, morphoRepaid - morphoBorrowed))
    : null;

  const protocols: OnchainProtocolBreakdown[] = [];
  for (const b of buckets.values()) {
    const isolated = b.protocol === 'ccip_bridge';
    let matchedOut: number | null = b.hasMatched ? round2(b.matchedRealized) : null;
    let note: string | null = null;
    if (b.protocol === 'ccip_bridge') {
      matchedOut = null;
      note = '跨链净流动已单独隔离，不计入单链已实现利润';
    } else if (b.protocol === 'morpho_blue') {
      if (closedInterestCostUsd !== null) {
        matchedOut = round2(-closedInterestCostUsd);
        note = `负债已结清，借贷净利息成本 $${closedInterestCostUsd.toFixed(2)}`;
      } else if (openDebtUsdc > 1) {
        matchedOut = null;
        note = `存在未结清借贷本金 $${openDebtUsdc.toFixed(2)}，已禁止将借入现金流算作盈利`;
      }
    } else if (b.protocol === 'uniswap_v4') {
      note = '含单边/区间 LP 建仓、撤出与手续费（单边存 USDC 已按 NFT/池子关联计入成本）';
    }

    protocols.push({
      protocol: b.protocol,
      label: PROTOCOL_LABELS[b.protocol],
      txCount: b.txCount,
      usdcNet: round2(b.usdcNet),
      apxNet: round2(b.apxNet),
      apyNet: round2(b.apyNet),
      susdatNet: round2(b.susdatNet),
      matchedRealizedUsd: matchedOut,
      gasEth: round4(b.gasEth),
      gasUsd: b.gasEth === 0 ? 0 : (b.gasAllPriced ? round2(b.gasUsdSum) : null),
      isolated,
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
      note: missingGasPrice ? '部分交易缺少 ETH 参考价，Gas 美元成本如实留空' : '仅统计由观察钱包发起交易的实际 Gas 消耗（含失败回滚交易）',
    });
  }

  return {
    protocols,
    txCount,
    matchedRealizedUsd: round2(matchedRealizedTotal),
    hasMatchedRealized,
    merklRewardUsd: round2(merklRewardUsd),
    morphoStatus: {
      borrowedUsdc: round2(morphoBorrowed),
      repaidUsdc: round2(morphoRepaid),
      openDebtUsdc,
      closedInterestCostUsd,
    },
    ccipIsolation: {
      txCount: ccipTxCount,
      netApxUsd: round2(ccipNetApx),
      netApyUsd: round2(ccipNetApy),
      netSusdat: round2(ccipNetSusdat),
    },
    unmatchedSellCount,
    excludedAutomatedTxCount,
    totalGasEth: round4(totalGasEth),
    totalGasUsd,
    missingGasPrice,
  };
}

export interface BuildExternalArbReportInput {
  store: ExternalArbStore | null;
  storeError: string | null;
  range: AnalyticsRange;
  nowMs: number;
  inProgress: boolean;
  lastRunAt: number | null;
  globalCooldownUntil: number;
  discoveredSources: DiscoveredSourceView[];
  dedupKeys: ExternalArbDedupKeys;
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
      antArb: { summary: emptySummary, venues: [], snapshots: [] },
      apyxOnchainArb: {
        summary: emptySummary,
        onchainProtocols: [],
        hedgeVenues: [],
        snapshots: [],
        ccipIsolation: { txCount: 0, netApxUsd: 0, netApyUsd: 0, netSusdat: 0 },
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
  const streams = input.store.listCursors();
  const hasAnyWatchOrDiscovered = watchWallets.some(w => w.enabled) || input.discoveredSources.length > 0;
  const hasSyncedData = input.store.hasAnySyncedData();

  let lastSuccessAt: number | null = null;
  let hasTruncatedStreams = false;
  let hasPermissionDenied = false;
  let hasRateLimited = false;
  for (const s of streams) {
    if (s.lastSuccessAt !== null && (lastSuccessAt === null || s.lastSuccessAt > lastSuccessAt)) {
      lastSuccessAt = s.lastSuccessAt;
    }
    if (s.truncated) hasTruncatedStreams = true;
    if (s.status === 'permission_denied') hasPermissionDenied = true;
    if (s.status === 'rate_limited' && s.cooldownUntil > input.nowMs) hasRateLimited = true;
  }

  const warnings: string[] = [];
  if (hasTruncatedStreams) {
    warnings.push('部分同步流达到分页或预算上限，窗口内历史可能截断（L093）');
  }
  if (hasPermissionDenied) {
    warnings.push('Binance 只读权限校验未通过（L209），已暂停 CEX 同步并清理失效缓存');
  }
  if (hasRateLimited) {
    warnings.push('部分外部数据源处于限流冷却期，冷却结束后可重新同步');
  }

  // 1. ANT 跨场所套利归因
  const antFills = input.store.queryVenueFills('ant-arb', windowStartMs, windowEndMs);
  const antFundings = input.store.queryVenueFunding('ant-arb', windowStartMs, windowEndMs);
  const antSnapshots: ExternalArbSnapshotNote[] = input.store.queryAccountSnapshots('ant-arb').map(s => ({
    venue: VENUE_LABELS[s.venue] ?? s.venue,
    accountRef: s.accountRef,
    symbol: s.symbol,
    positionQty: s.positionQty,
    realizedPnlUsd: s.realizedPnlUsd,
    unrealizedPnlUsd: s.unrealizedPnlUsd,
    observedAt: s.observedAt,
    note: s.note,
  }));

  const antAgg = aggregateVenueLegs(antFills, antFundings, new Set());
  const antEnabled = hasSyncedData && (antAgg.venues.length > 0 || antSnapshots.some(s => s.symbol !== 'ALL_TIME'));
  const antNotes: string[] = [];
  if (!antEnabled) {
    antNotes.push(hasAnyWatchOrDiscovered
      ? '尚未同步到窗口内 ANT（Binance ANTUSDT / Hyperliquid io:ANTH）成交与资金费流水，请点击「立即同步」'
      : '未配置观察地址或交易所数据源，ANT 跨场所套利暂未启用');
  } else {
    antNotes.push('聚合 Hyperliquid（含 userTwapSliceFills 切片去重）与 Binance 合约已实现盈亏、手续费及资金费；滑点与回合胜率未单列');
    if (antAgg.twapFillCount > 0) antNotes.push(`已合并 ${antAgg.twapFillCount} 笔 Hyperliquid TWAP 切片成交`);
    if (hasTruncatedStreams) antNotes.push('存在分页截断流，数据质量降为 partial');
    if (hasPermissionDenied) antNotes.push('Binance 只读权限受阻，CEX 腿暂未覆盖');
  }

  const antQuality: DataQualityLevel = !antEnabled
    ? 'unavailable'
    : (antAgg.incomplete || hasTruncatedStreams || hasPermissionDenied || antAgg.netPnlUsd === null)
      ? 'partial'
      : 'complete';

  const antSummary: ExternalArbStrategySummary = {
    enabled: antEnabled,
    grossPnlUsd: antEnabled ? antAgg.grossPnlUsd : null,
    feesUsd: antEnabled ? antAgg.feesUsd : null,
    fundingUsd: antEnabled ? antAgg.fundingUsd : null,
    netPnlUsd: antEnabled ? antAgg.netPnlUsd : null,
    tradeCount: antEnabled ? antAgg.fillCount : null,
    dataQuality: antQuality,
    notes: antNotes,
  };

  // 2. Apyx 链上 + STRC 对冲归因
  const strcFills = input.store.queryVenueFills('apyx-onchain-arb', windowStartMs, windowEndMs);
  const strcFundings = input.store.queryVenueFunding('apyx-onchain-arb', windowStartMs, windowEndMs);
  const strcSnapshots: ExternalArbSnapshotNote[] = input.store.queryAccountSnapshots('apyx-onchain-arb').map(s => ({
    venue: VENUE_LABELS[s.venue] ?? s.venue,
    accountRef: s.accountRef,
    symbol: s.symbol,
    positionQty: s.positionQty,
    realizedPnlUsd: s.realizedPnlUsd,
    unrealizedPnlUsd: s.unrealizedPnlUsd,
    observedAt: s.observedAt,
    note: s.note,
  }));
  const allOnchainUpToEnd = input.store.queryOnchainTxsUpTo(windowEndMs);

  const strcAgg = aggregateVenueLegs(strcFills, strcFundings, input.dedupKeys.binanceOrderIds);
  const onchainAgg = aggregateOnchainLegs(allOnchainUpToEnd, windowStartMs, input.dedupKeys.txHashes);

  if (onchainAgg.ccipIsolation.txCount > 0) {
    warnings.push(
      `检测到 ${onchainAgg.ccipIsolation.txCount} 笔 Chainlink CCIP / 跨链净流动（apxUSD ${onchainAgg.ccipIsolation.netApxUsd.toFixed(2)}，apyUSD ${onchainAgg.ccipIsolation.netApyUsd.toFixed(2)}，sUSDat ${onchainAgg.ccipIsolation.netSusdat.toFixed(2)}），已从单链盈利中隔离`,
    );
  }
  if (onchainAgg.unmatchedSellCount > 0) {
    warnings.push(`链上有 ${onchainAgg.unmatchedSellCount} 笔卖出超出本链成本池（可能源自跨链转入或窗口前存量），未按 0 成本虚计利润`);
  }
  if (onchainAgg.morphoStatus.openDebtUsdc > 1) {
    warnings.push(`Morpho Blue 存在未闭合借贷负债 $${onchainAgg.morphoStatus.openDebtUsdc.toFixed(2)}，借入现金流不计入已实现盈利`);
  }
  if (onchainAgg.excludedAutomatedTxCount > 0 || strcAgg.excludedAutomatedFillCount > 0) {
    warnings.push(
      `已自动剔除平台自动化执行器记录（链上 ${onchainAgg.excludedAutomatedTxCount} 笔，Binance 对冲 ${strcAgg.excludedAutomatedFillCount} 笔），避免与 apyx-exec / apyx-flash-loop 双计`,
    );
  }

  const apyxEnabled = hasSyncedData && (
    onchainAgg.txCount > 0
    || strcAgg.venues.length > 0
    || strcSnapshots.some(s => s.symbol !== 'ALL_TIME')
  );

  // 合并链上已配对盈利 + Morpho 结清利息 + ETH Gas + STRC 对冲腿
  let apyxGross: number | null = null;
  let apyxFees: number | null = null;
  let apyxFunding: number | null = null;
  let apyxNet: number | null = null;

  if (apyxEnabled) {
    const hasStrc = strcAgg.venues.some(v => v.regularFillCount + v.twapFillCount + v.fundingCount > 0);
    const strcGrossPart = hasStrc ? strcAgg.grossPnlUsd : 0;
    const strcFeePart = hasStrc ? strcAgg.feesUsd : 0;
    const strcFundPart = hasStrc ? strcAgg.fundingUsd : 0;

    const onchainGrossPart = onchainAgg.hasMatchedRealized ? onchainAgg.matchedRealizedUsd : 0;
    const morphoCostPart = onchainAgg.morphoStatus.closedInterestCostUsd ?? 0;
    const gasCostPart = onchainAgg.totalGasUsd;

    if (strcGrossPart !== null) {
      apyxGross = round2(strcGrossPart + onchainGrossPart);
    }
    if (strcFeePart !== null && gasCostPart !== null) {
      apyxFees = round2(strcFeePart + morphoCostPart + gasCostPart);
    }
    if (strcFundPart !== null) {
      apyxFunding = round2(strcFundPart);
    }
    if (apyxGross !== null && apyxFees !== null && apyxFunding !== null) {
      apyxNet = round2(apyxGross + apyxFunding - apyxFees);
    }
  }

  const apyxHasPartialFactor =
    strcAgg.incomplete
    || hasTruncatedStreams
    || hasPermissionDenied
    || onchainAgg.ccipIsolation.txCount > 0
    || onchainAgg.unmatchedSellCount > 0
    || onchainAgg.morphoStatus.openDebtUsdc > 1
    || onchainAgg.missingGasPrice
    || apyxNet === null;

  const apyxNotes: string[] = [];
  if (!apyxEnabled) {
    apyxNotes.push(hasAnyWatchOrDiscovered
      ? '尚未同步到窗口内链上 apxUSD/apyUSD/sUSDat 或 STRC 对冲记录，请点击「立即同步」'
      : '未配置观察地址或交易所数据源，Apyx 链上+STRC 对冲暂未启用');
  } else {
    apyxNotes.push('合并 Ethereum 链上已配对盈利（UniV4/V3 LP、Pendle、Curve、CoW、Merkl）、Morpho 结清利息、Gas 与 STRC 对冲（HL 含 TWAP + Binance 已排重）');
    if (strcAgg.twapFillCount > 0) apyxNotes.push(`STRC 对冲已补齐 ${strcAgg.twapFillCount} 笔 Hyperliquid TWAP 切片`);
    if (onchainAgg.ccipIsolation.txCount > 0) apyxNotes.push(`已隔离 ${onchainAgg.ccipIsolation.txCount} 笔 CCIP 跨链腿`);
    if (onchainAgg.unmatchedSellCount > 0) apyxNotes.push(`${onchainAgg.unmatchedSellCount} 笔链上卖出缺少本链成本基础，未计入利润`);
    if (onchainAgg.missingGasPrice) apyxNotes.push('部分链上交易缺少 ETH 参考价，手续费与净盈亏如实留空');
    if (onchainAgg.excludedAutomatedTxCount > 0 || strcAgg.excludedAutomatedFillCount > 0) {
      apyxNotes.push(`已剔除自动化执行记录（链上 ${onchainAgg.excludedAutomatedTxCount} 笔 / 对冲 ${strcAgg.excludedAutomatedFillCount} 笔）`);
    }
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
    tradeCount: apyxEnabled ? (onchainAgg.txCount + strcAgg.fillCount) : null,
    dataQuality: apyxQuality,
    notes: apyxNotes,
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
    streams,
  };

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
