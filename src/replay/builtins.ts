// Deterministic in-memory benchmark datasets (`tp-rec-v1`) so users can run replay simulations
// immediately without recording live market data first.
import { decimal } from '../decimal.ts';
import {
  DEFAULT_EXECUTION_PARAMS,
  REPLAY_FORMAT_VERSION,
  type DualLegStrategyParams,
  type NativeSpreadStrategyParams,
  type ReplayDatasetInfo,
  type ReplayDepthLevel,
  type ReplayEvent,
  type ReplayInstrumentSpec,
  type ReplayMeta,
  type ReplayParsedDataset,
  type ReplayStrategyId,
  type ReplayStrategyParams,
} from './types.ts';

export interface BuiltinDatasetBundle {
  info: ReplayDatasetInfo;
  parsed: ReplayParsedDataset;
}

const FIXED_BASE_TS = Date.UTC(2026, 11, 15, 8, 0, 0); // 2026-12-15T08:00:00Z

function fmt(value: number, decimals: number): string {
  return decimal(value.toFixed(decimals), 'nonnegative');
}

function makeBookLevels(mid: number, halfSpread: number, tick: number, decimals: number, baseQty: number, qtyDecimals: number): {
  bid: string;
  ask: string;
  bids: ReplayDepthLevel[];
  asks: ReplayDepthLevel[];
} {
  const bestBid = Math.round((mid - halfSpread) / tick) * tick;
  const bestAsk = Math.max(bestBid + tick, Math.round((mid + halfSpread) / tick) * tick);
  const bids: ReplayDepthLevel[] = [];
  const asks: ReplayDepthLevel[] = [];
  for (let i = 0; i < 5; i++) {
    const qty = fmt(baseQty * (1 + i * 0.65), qtyDecimals);
    bids.push({ price: fmt(bestBid - i * tick, decimals), qty });
    asks.push({ price: fmt(bestAsk + i * tick, decimals), qty });
  }
  return { bid: fmt(bestBid, decimals), ask: fmt(bestAsk, decimals), bids, asks };
}

function buildOilBzClDataset(): BuiltinDatasetBundle {
  const datasetId = 'builtin:oil-bz-cl-reversion';
  const instruments: ReplayInstrumentSpec[] = [
    { venue: 'binance', symbol: 'BZUSDT', priceStep: '0.01', qtyStep: '0.01', minQty: '0.01', minNotional: '5', contractMultiplier: '1', quoteCurrency: 'USDT' },
    { venue: 'binance', symbol: 'CLUSDT', priceStep: '0.01', qtyStep: '0.01', minQty: '0.01', minNotional: '5', contractMultiplier: '1', quoteCurrency: 'USDT' },
  ];
  const meta: ReplayMeta = {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId,
    title: '原油 BZ-CL 价差均值回归（内置基准）',
    description: 'Binance BZUSDT/CLUSDT 9 分钟确定性基准行情（含 5 档深度、标记价、资金费、多轮完整价差回归周期及 1 处陈旧盘口保护窗口）。',
    createdAt: FIXED_BASE_TS,
    instruments,
    tags: ['builtin', 'oil', 'dual-leg'],
  };

  const events: ReplayEvent[] = [];
  let seqBz = 0;
  let seqCl = 0;
  const steps = 180; // 9 minutes at 3s intervals (matches docs/oil.md 3s dual-leg polling)
  for (let i = 0; i < steps; i++) {
    const ts = FIXED_BASE_TS + i * 3_000;
    // Deterministic smooth oil price path + multi-cycle spread oscillation around 3.50 USDT/bbl.
    const clMid = 70.20 + Math.sin(i / 17) * 0.45 + Math.cos(i / 41) * 0.25;
    // Spread cycles reach +0.85 above anchor (4.35) and -0.82 below anchor (2.68) with clean reversions.
    let spread = 3.50 + Math.sin((i / 28) * Math.PI) * 0.85 + Math.sin(i / 7) * 0.08;
    // Inject one sharp temporary anomaly spike around step 112-115.
    if (i >= 112 && i <= 115) spread += 0.35;
    const bzMid = clMid + spread;

    // Inject a deliberate L214-monotonic stale-quote window on steps 70-71:
    // BZ sourceTs freezes at step 69's timestamp (never regresses), creating a 3.0s skew at step 70
    // and a 6.015s stale quote (> 5s default maxQuoteAgeMs) at step 71.
    const bzSourceTs = (i === 70 || i === 71)
      ? (FIXED_BASE_TS + 69 * 3_000) - 15
      : ts - 15;
    const clSourceTs = ts - 12;
    const thinBook = i === 113;
    const bzBook = makeBookLevels(bzMid, 0.02, 0.01, 2, thinBook ? 2.5 : 40, 2);
    const clBook = makeBookLevels(clMid, 0.02, 0.01, 2, thinBook ? 2.5 : 50, 2);

    events.push({
      type: 'quote',
      venue: 'binance',
      symbol: 'BZUSDT',
      sourceTs: bzSourceTs,
      recvTs: ts,
      seq: ++seqBz,
      bid: bzBook.bid,
      ask: bzBook.ask,
      bidQty: bzBook.bids[0]!.qty,
      askQty: bzBook.asks[0]!.qty,
    });
    events.push({
      type: 'depth',
      venue: 'binance',
      symbol: 'BZUSDT',
      sourceTs: bzSourceTs,
      recvTs: ts,
      seq: ++seqBz,
      bids: bzBook.bids,
      asks: bzBook.asks,
    });
    events.push({
      type: 'quote',
      venue: 'binance',
      symbol: 'CLUSDT',
      sourceTs: clSourceTs,
      recvTs: ts + 8,
      seq: ++seqCl,
      bid: clBook.bid,
      ask: clBook.ask,
      bidQty: clBook.bids[0]!.qty,
      askQty: clBook.asks[0]!.qty,
    });
    events.push({
      type: 'depth',
      venue: 'binance',
      symbol: 'CLUSDT',
      sourceTs: clSourceTs,
      recvTs: ts + 8,
      seq: ++seqCl,
      bids: clBook.bids,
      asks: clBook.asks,
    });

    if (i % 15 === 0) {
      events.push({
        type: 'mark',
        venue: 'binance',
        symbol: 'BZUSDT',
        sourceTs: ts,
        recvTs: ts + 10,
        seq: ++seqBz,
        markPrice: fmt(bzMid, 2),
        indexPrice: fmt(bzMid - 0.01, 2),
      });
      events.push({
        type: 'mark',
        venue: 'binance',
        symbol: 'CLUSDT',
        sourceTs: ts,
        recvTs: ts + 10,
        seq: ++seqCl,
        markPrice: fmt(clMid, 2),
        indexPrice: fmt(clMid - 0.01, 2),
      });
    }
    if (i === 0 || i === 90) {
      events.push({
        type: 'funding',
        venue: 'binance',
        symbol: 'BZUSDT',
        sourceTs: ts,
        recvTs: ts + 12,
        seq: ++seqBz,
        rate: '0.0001',
        intervalHours: 8,
        nextFundingTs: FIXED_BASE_TS + 8 * 3_600_000,
      });
      events.push({
        type: 'funding',
        venue: 'binance',
        symbol: 'CLUSDT',
        sourceTs: ts,
        recvTs: ts + 12,
        seq: ++seqCl,
        rate: '0.00008',
        intervalHours: 8,
        nextFundingTs: FIXED_BASE_TS + 8 * 3_600_000,
      });
    }
  }

  const defaultParams: DualLegStrategyParams = {
    legA: { venue: 'binance', symbol: 'BZUSDT' },
    legB: { venue: 'binance', symbol: 'CLUSDT' },
    spreadMode: 'absolute',
    direction: 'both',
    anchorSpread: 3.50,
    openThreshold: 0.45,
    closeThreshold: 0.12,
    orderNotionalUsd: 1_500,
    maxPositionNotionalUsd: 3_000,
    minHoldMs: 9_000,
    cooldownMs: 6_000,
    stopLossBps: 220,
    useMakerLead: false,
  };

  const parsed: ReplayParsedDataset = {
    meta,
    events,
    malformedLines: 0,
    duplicateDropped: 0,
    outOfOrderDropped: 0,
    sourceFormat: 'tp-rec-v1',
    truncated: false,
  };

  const info: ReplayDatasetInfo = {
    id: datasetId,
    kind: 'builtin',
    title: meta.title,
    description: meta.description ?? '',
    format: 'tp-rec-v1',
    recommendedStrategy: 'dual-leg',
    sizeBytes: events.length * 140,
    eventCount: events.length,
    startTs: events[0]?.recvTs ?? null,
    endTs: events.at(-1)?.recvTs ?? null,
    instruments,
    defaultExecution: { ...DEFAULT_EXECUTION_PARAMS },
    defaultParams,
  };

  return { info, parsed };
}

function buildBtcCrossExchangeDataset(): BuiltinDatasetBundle {
  const datasetId = 'builtin:btc-cross-exchange';
  const instruments: ReplayInstrumentSpec[] = [
    { venue: 'binance', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.001', minQty: '0.001', minNotional: '5', contractMultiplier: '1', quoteCurrency: 'USDT' },
    { venue: 'okx', symbol: 'BTCUSDT', priceStep: '0.1', qtyStep: '0.005', minQty: '0.005', minNotional: '5', contractMultiplier: '1', quoteCurrency: 'USDT' },
  ];
  const meta: ReplayMeta = {
    type: 'meta',
    format: REPLAY_FORMAT_VERSION,
    datasetId,
    title: 'BTC 跨所合约价差（Binance ↔ OKX 内置基准）',
    description: 'Binance 与 OKX BTCUSDT 永续合约跨所基差行情（含不同步长 0.001/0.005 对齐、对冲延迟窗口、2.0s 跨窗偏移保护及 1 次止损场景）。',
    createdAt: FIXED_BASE_TS,
    instruments,
    tags: ['builtin', 'native-spread', 'btc'],
  };

  const events: ReplayEvent[] = [];
  let seqBin = 0;
  let seqOkx = 0;
  const steps = 180;
  for (let i = 0; i < steps; i++) {
    const ts = FIXED_BASE_TS + i * 2_000;
    const binMid = 96_200 + Math.sin(i / 19) * 280 + Math.cos(i / 37) * 140;

    // Cross-exchange basis in bps: mostly oscillating 2..28 bps, plus a widening stop-loss episode around step 122..136.
    let basisBps = 8 + Math.sin((i / 22) * Math.PI) * 18;
    if (i >= 120 && i <= 135) {
      basisBps = 22 + (i - 120) * 5.2; // widens sharply past stop-loss
    } else if (i > 135 && i <= 145) {
      basisBps = 4; // snaps back
    }
    const okxMid = binMid * (1 + basisBps / 10_000);

    // Deliberate L214-monotonic 2.01s cross-leg skew at step 42:
    // OKX sourceTs holds step 41's timestamp (never regresses) while Binance advances by 2s (> 1500ms default maxWindowSkewMs).
    const okxSourceTs = i === 42
      ? (FIXED_BASE_TS + 41 * 2_000) - 20
      : ts - 20;
    const binBook = makeBookLevels(binMid, 0.8, 0.1, 1, 0.6, 3);
    const okxBook = makeBookLevels(okxMid, 1.0, 0.1, 1, 0.5, 3);

    events.push({
      type: 'quote',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: ts - 10,
      recvTs: ts,
      seq: ++seqBin,
      bid: binBook.bid,
      ask: binBook.ask,
      bidQty: binBook.bids[0]!.qty,
      askQty: binBook.asks[0]!.qty,
    });
    events.push({
      type: 'depth',
      venue: 'binance',
      symbol: 'BTCUSDT',
      sourceTs: ts - 10,
      recvTs: ts,
      seq: ++seqBin,
      bids: binBook.bids,
      asks: binBook.asks,
    });
    events.push({
      type: 'quote',
      venue: 'okx',
      symbol: 'BTCUSDT',
      sourceTs: okxSourceTs,
      recvTs: ts + 15,
      seq: ++seqOkx,
      bid: okxBook.bid,
      ask: okxBook.ask,
      bidQty: okxBook.bids[0]!.qty,
      askQty: okxBook.asks[0]!.qty,
    });
    events.push({
      type: 'depth',
      venue: 'okx',
      symbol: 'BTCUSDT',
      sourceTs: okxSourceTs,
      recvTs: ts + 15,
      seq: ++seqOkx,
      bids: okxBook.bids,
      asks: okxBook.asks,
    });

    if (i % 20 === 0) {
      events.push({
        type: 'funding',
        venue: 'binance',
        symbol: 'BTCUSDT',
        sourceTs: ts,
        recvTs: ts + 25,
        seq: ++seqBin,
        rate: '0.0001',
        intervalHours: 8,
      });
      events.push({
        type: 'funding',
        venue: 'okx',
        symbol: 'BTCUSDT',
        sourceTs: ts,
        recvTs: ts + 25,
        seq: ++seqOkx,
        rate: '0.00014',
        intervalHours: 8,
      });
    }
  }

  const defaultParams: NativeSpreadStrategyParams = {
    symbol: 'BTCUSDT',
    longVenue: 'binance',
    shortVenue: 'okx',
    openSpreadBps: 18,
    closeSpreadBps: 4,
    stopLossBps: 55,
    orderNotionalUsd: 2_500,
    maxPositionNotionalUsd: 5_000,
    hedgeDelayMs: 120,
    minHoldMs: 6_000,
    cooldownMs: 4_000,
    sustainedMs: 0,
    maxBatches: 1,
  };

  const parsed: ReplayParsedDataset = {
    meta,
    events,
    malformedLines: 0,
    duplicateDropped: 0,
    outOfOrderDropped: 0,
    sourceFormat: 'tp-rec-v1',
    truncated: false,
  };

  const info: ReplayDatasetInfo = {
    id: datasetId,
    kind: 'builtin',
    title: meta.title,
    description: meta.description ?? '',
    format: 'tp-rec-v1',
    recommendedStrategy: 'native-spread',
    sizeBytes: events.length * 145,
    eventCount: events.length,
    startTs: events[0]?.recvTs ?? null,
    endTs: events.at(-1)?.recvTs ?? null,
    instruments,
    defaultExecution: { ...DEFAULT_EXECUTION_PARAMS, latencyMs: 60 },
    defaultParams,
  };

  return { info, parsed };
}

let cachedBuiltins: readonly BuiltinDatasetBundle[] | null = null;

export function getBuiltinDatasets(): readonly BuiltinDatasetBundle[] {
  if (!cachedBuiltins) {
    cachedBuiltins = [buildOilBzClDataset(), buildBtcCrossExchangeDataset()];
  }
  return cachedBuiltins;
}

export function getBuiltinDataset(id: string): BuiltinDatasetBundle | null {
  return getBuiltinDatasets().find(item => item.info.id === id) ?? null;
}

export function defaultParamsForStrategy(
  strategy: ReplayStrategyId,
  instruments: readonly ReplayInstrumentSpec[],
): ReplayStrategyParams {
  if (strategy === 'native-spread') {
    const first = instruments[0];
    const second = instruments.find(inst => inst.symbol === first?.symbol && inst.venue !== first?.venue) ?? instruments[1];
    return {
      symbol: first?.symbol ?? 'BTCUSDT',
      longVenue: first?.venue ?? 'binance',
      shortVenue: second?.venue ?? 'okx',
      openSpreadBps: 18,
      closeSpreadBps: 4,
      stopLossBps: 55,
      orderNotionalUsd: 2_500,
      maxPositionNotionalUsd: 5_000,
      hedgeDelayMs: 120,
      minHoldMs: 10_000,
      cooldownMs: 10_000,
      sustainedMs: 0,
      maxBatches: 1,
    };
  }
  const legA = instruments[0] ?? { venue: 'binance', symbol: 'BZUSDT' };
  const legB = instruments[1] ?? { venue: 'binance', symbol: 'CLUSDT' };
  return {
    legA: { venue: legA.venue, symbol: legA.symbol },
    legB: { venue: legB.venue, symbol: legB.symbol },
    spreadMode: legA.symbol === 'BZUSDT' && legB.symbol === 'CLUSDT' ? 'absolute' : 'bps',
    direction: 'both',
    anchorSpread: legA.symbol === 'BZUSDT' && legB.symbol === 'CLUSDT' ? 3.5 : 0,
    openThreshold: legA.symbol === 'BZUSDT' && legB.symbol === 'CLUSDT' ? 0.45 : 18,
    closeThreshold: legA.symbol === 'BZUSDT' && legB.symbol === 'CLUSDT' ? 0.12 : 4,
    orderNotionalUsd: 1_500,
    maxPositionNotionalUsd: 3_000,
    minHoldMs: 9_000,
    cooldownMs: 6_000,
    stopLossBps: 200,
    useMakerLead: false,
  };
}
