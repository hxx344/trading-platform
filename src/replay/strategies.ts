// Pluggable offline replay strategy adapters & strict parameter validators:
// 1. `dual-leg`: covers oil (BZ-CL), hynix, and goldoil dual-leg spread trading
// 2. `native-spread`: covers cross-exchange perpetual spread arbitrage with hedge delay & step alignment
import { ContractError } from '../contracts.ts';
import {
  checkTwoLegWindow,
  contractMultiplierOf,
  type LegMarketSnapshot,
  type OpenSimPosition,
  type ReplayStrategyInstance,
  type StrategyCloseIntent,
  type StrategyContext,
  type StrategyIntent,
} from './engine.ts';
import {
  DEFAULT_EXECUTION_PARAMS,
  type DualLegStrategyParams,
  type NativeSpreadStrategyParams,
  type ReplayEvent,
  type ReplayExecutionParams,
  type ReplayInstrumentSpec,
  type ReplayStrategyId,
  type ReplayStrategyParams,
} from './types.ts';
import { defaultParamsForStrategy } from './builtins.ts';

const IDENT_RE = /^[A-Za-z0-9._:-]{1,48}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readNum(
  raw: unknown,
  fallback: number,
  name: string,
  min: number,
  max: number,
  integer = false,
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new ContractError(400, 'invalid_param', `${name} 必须是有效数字`);
  }
  if (integer && !Number.isInteger(raw)) {
    throw new ContractError(400, 'invalid_param', `${name} 必须是整数`);
  }
  if (raw < min || raw > max) {
    throw new ContractError(400, 'invalid_param', `${name} 须在 ${min} 至 ${max} 之间`);
  }
  return raw;
}

function readIdent(raw: unknown, fallback: string, name: string): string {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string' || !IDENT_RE.test(raw.trim())) {
    throw new ContractError(400, 'invalid_param', `${name} 格式无效`);
  }
  return raw.trim();
}

export function validateExecutionParams(raw: unknown, defaults: ReplayExecutionParams = DEFAULT_EXECUTION_PARAMS): ReplayExecutionParams {
  if (raw !== undefined && !isRecord(raw)) {
    throw new ContractError(400, 'invalid_param', 'execution 必须是对象');
  }
  const src = raw ?? {};
  return {
    latencyMs: readNum(src.latencyMs, defaults.latencyMs, 'latencyMs', 0, 10_000, true),
    makerFeeBps: readNum(src.makerFeeBps, defaults.makerFeeBps, 'makerFeeBps', 0, 100),
    takerFeeBps: readNum(src.takerFeeBps, defaults.takerFeeBps, 'takerFeeBps', 0, 100),
    slippageBps: readNum(src.slippageBps, defaults.slippageBps, 'slippageBps', 0, 200),
    maxQuoteAgeMs: readNum(src.maxQuoteAgeMs, defaults.maxQuoteAgeMs, 'maxQuoteAgeMs', 100, 120_000, true),
    maxWindowSkewMs: readNum(src.maxWindowSkewMs, defaults.maxWindowSkewMs, 'maxWindowSkewMs', 50, 30_000, true),
    initialCapitalUsd: readNum(src.initialCapitalUsd, defaults.initialCapitalUsd, 'initialCapitalUsd', 100, 10_000_000),
  };
}

export function validateStrategyParams(
  strategy: ReplayStrategyId,
  raw: unknown,
  instruments: readonly ReplayInstrumentSpec[],
): ReplayStrategyParams {
  if (raw !== undefined && !isRecord(raw)) {
    throw new ContractError(400, 'invalid_param', 'strategyParams 必须是对象');
  }
  const src = raw ?? {};
  const defaults = defaultParamsForStrategy(strategy, instruments);

  if (strategy === 'dual-leg') {
    const def = defaults as DualLegStrategyParams;
    const rawLegA = src.legA !== undefined ? (isRecord(src.legA) ? src.legA : null) : {};
    const rawLegB = src.legB !== undefined ? (isRecord(src.legB) ? src.legB : null) : {};
    if (!rawLegA || !rawLegB) throw new ContractError(400, 'invalid_param', 'legA 与 legB 必须是对象');
    const legA = {
      venue: readIdent(rawLegA.venue, def.legA.venue, 'legA.venue'),
      symbol: readIdent(rawLegA.symbol, def.legA.symbol, 'legA.symbol'),
    };
    const legB = {
      venue: readIdent(rawLegB.venue, def.legB.venue, 'legB.venue'),
      symbol: readIdent(rawLegB.symbol, def.legB.symbol, 'legB.symbol'),
    };
    if (legA.venue === legB.venue && legA.symbol === legB.symbol) {
      throw new ContractError(400, 'invalid_param', '双腿策略的 A 腿与 B 腿不能完全相同');
    }
    const spreadMode = src.spreadMode === undefined ? def.spreadMode : src.spreadMode;
    if (spreadMode !== 'absolute' && spreadMode !== 'bps') {
      throw new ContractError(400, 'invalid_param', 'spreadMode 仅支持 absolute 或 bps');
    }
    const direction = src.direction === undefined ? def.direction : src.direction;
    if (direction !== 'both' && direction !== 'short-spread' && direction !== 'long-spread') {
      throw new ContractError(400, 'invalid_param', 'direction 仅支持 both / short-spread / long-spread');
    }
    const anchorSpread = readNum(src.anchorSpread, def.anchorSpread, 'anchorSpread', -10_000, 10_000);
    const openThreshold = readNum(src.openThreshold, def.openThreshold, 'openThreshold', -10_000, 10_000);
    const closeThreshold = readNum(src.closeThreshold, def.closeThreshold, 'closeThreshold', -10_000, 10_000);
    if (direction === 'both' && (openThreshold <= 0 || closeThreshold >= openThreshold)) {
      throw new ContractError(400, 'invalid_param', '双向均值回归模式须满足 openThreshold > 0 且 closeThreshold < openThreshold');
    }
    if (direction === 'short-spread' && closeThreshold >= openThreshold) {
      throw new ContractError(400, 'invalid_param', '做空价差须满足 closeThreshold < openThreshold');
    }
    if (direction === 'long-spread' && closeThreshold <= openThreshold) {
      throw new ContractError(400, 'invalid_param', '做多价差须满足 closeThreshold > openThreshold');
    }
    const orderNotionalUsd = readNum(src.orderNotionalUsd, def.orderNotionalUsd, 'orderNotionalUsd', 10, 1_000_000);
    const maxPositionNotionalUsd = readNum(
      src.maxPositionNotionalUsd,
      Math.max(def.maxPositionNotionalUsd, orderNotionalUsd),
      'maxPositionNotionalUsd',
      orderNotionalUsd,
      5_000_000,
    );
    const minHoldMs = readNum(src.minHoldMs, def.minHoldMs, 'minHoldMs', 0, 86_400_000, true);
    const cooldownMs = readNum(src.cooldownMs, def.cooldownMs, 'cooldownMs', 0, 86_400_000, true);
    const stopLossBps = readNum(src.stopLossBps, def.stopLossBps, 'stopLossBps', 0, 5_000);
    const useMakerLead = src.useMakerLead === undefined ? def.useMakerLead : src.useMakerLead;
    if (typeof useMakerLead !== 'boolean') {
      throw new ContractError(400, 'invalid_param', 'useMakerLead 必须是布尔值');
    }
    return {
      legA,
      legB,
      spreadMode,
      direction,
      anchorSpread,
      openThreshold,
      closeThreshold,
      orderNotionalUsd,
      maxPositionNotionalUsd,
      minHoldMs,
      cooldownMs,
      stopLossBps,
      useMakerLead,
    };
  }

  const def = defaults as NativeSpreadStrategyParams;
  const symbol = readIdent(src.symbol, def.symbol, 'symbol');
  const longVenue = readIdent(src.longVenue, def.longVenue, 'longVenue');
  const shortVenue = readIdent(src.shortVenue, def.shortVenue, 'shortVenue');
  if (longVenue === shortVenue) {
    throw new ContractError(400, 'invalid_param', '跨所价差策略的多空交易所不能相同');
  }
  const openSpreadBps = readNum(src.openSpreadBps, def.openSpreadBps, 'openSpreadBps', -1_000, 5_000);
  const closeSpreadBps = readNum(src.closeSpreadBps, def.closeSpreadBps, 'closeSpreadBps', -1_000, 5_000);
  if (closeSpreadBps >= openSpreadBps) {
    throw new ContractError(400, 'invalid_param', '跨所价差须满足 closeSpreadBps < openSpreadBps');
  }
  const stopLossBps = readNum(src.stopLossBps, def.stopLossBps, 'stopLossBps', 0, 5_000);
  const orderNotionalUsd = readNum(src.orderNotionalUsd, def.orderNotionalUsd, 'orderNotionalUsd', 10, 1_000_000);
  const maxPositionNotionalUsd = readNum(
    src.maxPositionNotionalUsd,
    Math.max(def.maxPositionNotionalUsd, orderNotionalUsd),
    'maxPositionNotionalUsd',
    orderNotionalUsd,
    5_000_000,
  );
  const hedgeDelayMs = readNum(src.hedgeDelayMs, def.hedgeDelayMs, 'hedgeDelayMs', 0, 10_000, true);
  const minHoldMs = readNum(src.minHoldMs, def.minHoldMs, 'minHoldMs', 0, 86_400_000, true);
  const cooldownMs = readNum(src.cooldownMs, def.cooldownMs, 'cooldownMs', 0, 86_400_000, true);
  const sustainedMs = readNum(src.sustainedMs, def.sustainedMs, 'sustainedMs', 0, 300_000, true);
  const maxBatches = readNum(src.maxBatches, def.maxBatches, 'maxBatches', 1, 10, true);
  return {
    symbol,
    longVenue,
    shortVenue,
    openSpreadBps,
    closeSpreadBps,
    stopLossBps,
    orderNotionalUsd,
    maxPositionNotionalUsd,
    hedgeDelayMs,
    minHoldMs,
    cooldownMs,
    sustainedMs,
    maxBatches,
  };
}

function positionUnrealizedBps(pos: OpenSimPosition, legA: LegMarketSnapshot, legB: LegMarketSnapshot): number {
  if (!legA.quote || !legB.quote || pos.notionalUsd <= 0) return 0;
  const closeA = Number(pos.legA.side === 'buy' ? legA.quote.bid : legA.quote.ask);
  const closeB = Number(pos.legB.side === 'buy' ? legB.quote.bid : legB.quote.ask);
  const openA = Number(pos.legA.openPrice);
  const openB = Number(pos.legB.openPrice);
  const multA = contractMultiplierOf(legA.spec);
  const multB = contractMultiplierOf(legB.spec);
  const pnlA = (pos.legA.side === 'buy' ? closeA - openA : openA - closeA) * Number(pos.legA.qty) * multA;
  const pnlB = (pos.legB.side === 'buy' ? closeB - openB : openB - closeB) * Number(pos.legB.qty) * multB;
  return ((pnlA + pnlB) / pos.notionalUsd) * 10_000;
}

function dualLegSpreads(legA: LegMarketSnapshot, legB: LegMarketSnapshot, mode: 'absolute' | 'bps'): {
  sellSpread: number;
  buySpread: number;
} {
  const bidA = Number(legA.quote!.bid);
  const askA = Number(legA.quote!.ask);
  const bidB = Number(legB.quote!.bid);
  const askB = Number(legB.quote!.ask);
  if (mode === 'bps') {
    return {
      sellSpread: ((bidA - askB) / askB) * 10_000,
      buySpread: ((askA - bidB) / bidB) * 10_000,
    };
  }
  return {
    sellSpread: bidA - askB,
    buySpread: askA - bidB,
  };
}

export function createDualLegStrategy(params: DualLegStrategyParams): ReplayStrategyInstance {
  let lastEvalPairSeq = '';
  const openNotional = (positions: readonly OpenSimPosition[]): number =>
    positions.reduce((sum, p) => sum + p.notionalUsd, 0);

  return {
    id: 'dual-leg',
    computeExitSpread(closeA: number, closeB: number): number {
      if (params.spreadMode === 'bps') {
        return closeB > 0 ? ((closeA - closeB) / closeB) * 10_000 : 0;
      }
      return closeA - closeB;
    },
    onEvent(event: ReplayEvent, ctx: StrategyContext): StrategyIntent | readonly StrategyIntent[] | null {
      if (event.type !== 'quote' && event.type !== 'depth') return null;
      const relevant = (event.venue === params.legA.venue && event.symbol === params.legA.symbol)
        || (event.venue === params.legB.venue && event.symbol === params.legB.symbol);
      if (!relevant) return null;

      const legA = ctx.getLeg(params.legA.venue, params.legA.symbol);
      const legB = ctx.getLeg(params.legB.venue, params.legB.symbol);
      if (!legA?.quote || !legB?.quote) return null;

      // Avoid double-evaluating identical quote pairs when paired depth frames arrive at the same tick.
      const pairKey = `${legA.quote.seq}:${legB.quote.seq}`;
      if (pairKey === lastEvalPairSeq) return null;
      lastEvalPairSeq = pairKey;

      const windowErr = checkTwoLegWindow(legA, legB, ctx.nowTs, ctx.execution);
      if (windowErr) {
        ctx.recordRejection(windowErr);
        return null;
      }

      const { sellSpread, buySpread } = dualLegSpreads(legA, legB, params.spreadMode);

      // 1. Evaluate open positions for stop-loss or regression close (skip positions with pending close in flight).
      const closeIntents: StrategyCloseIntent[] = [];
      for (const pos of ctx.positions) {
        if (ctx.pendingCloseIds.has(pos.id)) continue;
        const upnlBps = positionUnrealizedBps(pos, legA, legB);
        if (params.stopLossBps > 0 && upnlBps <= -params.stopLossBps) {
          closeIntents.push({
            kind: 'close',
            positionId: pos.id,
            legADelayMs: ctx.execution.latencyMs,
            legBDelayMs: ctx.execution.latencyMs,
            legAMaker: false,
            legBMaker: false,
            exitSpread: pos.direction === 'short-spread' ? buySpread : sellSpread,
            exitReason: 'stop-loss',
          });
          continue;
        }

        let regressionMet = false;
        let exitSpread = buySpread;
        if (params.direction === 'both') {
          if (pos.direction === 'short-spread') {
            regressionMet = (buySpread - params.anchorSpread) <= params.closeThreshold;
            exitSpread = buySpread;
          } else {
            regressionMet = (params.anchorSpread - sellSpread) <= params.closeThreshold;
            exitSpread = sellSpread;
          }
        } else if (pos.direction === 'short-spread') {
          regressionMet = buySpread <= params.closeThreshold;
          exitSpread = buySpread;
        } else {
          regressionMet = sellSpread >= params.closeThreshold;
          exitSpread = sellSpread;
        }

        if (regressionMet) {
          if (ctx.nowTs - pos.openTs < params.minHoldMs) {
            ctx.recordRejection('min_hold');
            continue;
          }
          closeIntents.push({
            kind: 'close',
            positionId: pos.id,
            legADelayMs: ctx.execution.latencyMs,
            legBDelayMs: ctx.execution.latencyMs,
            legAMaker: params.useMakerLead,
            legBMaker: false,
            exitSpread,
            exitReason: 'regression',
          });
        }
      }
      if (closeIntents.length > 0) return closeIntents;

      // 2. Evaluate new entry signals.
      let openDirection: 'short-spread' | 'long-spread' | null = null;
      let entrySpread = 0;
      if (params.direction === 'both') {
        if (sellSpread - params.anchorSpread >= params.openThreshold) {
          openDirection = 'short-spread';
          entrySpread = sellSpread;
        } else if (params.anchorSpread - buySpread >= params.openThreshold) {
          openDirection = 'long-spread';
          entrySpread = buySpread;
        }
      } else if (params.direction === 'short-spread') {
        if (sellSpread >= params.openThreshold) {
          openDirection = 'short-spread';
          entrySpread = sellSpread;
        }
      } else if (buySpread <= params.openThreshold) {
        openDirection = 'long-spread';
        entrySpread = buySpread;
      }

      if (!openDirection) return null;

      if (ctx.lastTradeCloseTs !== null && ctx.nowTs - ctx.lastTradeCloseTs < params.cooldownMs) {
        ctx.recordRejection('cooldown');
        return null;
      }
      if (openNotional(ctx.positions) + params.orderNotionalUsd > params.maxPositionNotionalUsd) {
        ctx.recordRejection('max_position');
        return null;
      }

      const equalQty = params.spreadMode === 'absolute'
        || params.legA.symbol === params.legB.symbol;

      return {
        kind: 'open',
        direction: openDirection,
        legA: {
          venue: params.legA.venue,
          symbol: params.legA.symbol,
          side: openDirection === 'short-spread' ? 'sell' : 'buy',
          delayMs: ctx.execution.latencyMs,
          maker: params.useMakerLead,
        },
        legB: {
          venue: params.legB.venue,
          symbol: params.legB.symbol,
          side: openDirection === 'short-spread' ? 'buy' : 'sell',
          delayMs: ctx.execution.latencyMs,
          maker: false,
        },
        orderNotionalUsd: params.orderNotionalUsd,
        equalQty,
        batches: 1,
        entrySpread,
      };
    },
  };
}

export function createNativeSpreadStrategy(params: NativeSpreadStrategyParams): ReplayStrategyInstance {
  let lastEvalPairSeq = '';
  let sustainedSince: number | null = null;
  const openNotional = (positions: readonly OpenSimPosition[]): number =>
    positions.reduce((sum, p) => sum + p.notionalUsd, 0);

  return {
    id: 'native-spread',
    computeExitSpread(closeA: number, closeB: number): number {
      return closeA > 0 ? ((closeB - closeA) / closeA) * 10_000 : 0;
    },
    onEvent(event: ReplayEvent, ctx: StrategyContext): StrategyIntent | readonly StrategyIntent[] | null {
      if (event.type !== 'quote' && event.type !== 'depth') return null;
      const relevant = event.symbol === params.symbol
        && (event.venue === params.longVenue || event.venue === params.shortVenue);
      if (!relevant) return null;

      const longLeg = ctx.getLeg(params.longVenue, params.symbol);
      const shortLeg = ctx.getLeg(params.shortVenue, params.symbol);
      if (!longLeg?.quote || !shortLeg?.quote) return null;

      const pairKey = `${longLeg.quote.seq}:${shortLeg.quote.seq}`;
      if (pairKey === lastEvalPairSeq) return null;
      lastEvalPairSeq = pairKey;

      const windowErr = checkTwoLegWindow(longLeg, shortLeg, ctx.nowTs, ctx.execution);
      if (windowErr) {
        sustainedSince = null;
        ctx.recordRejection(windowErr);
        return null;
      }

      const longAsk = Number(longLeg.quote.ask);
      const longBid = Number(longLeg.quote.bid);
      const shortBid = Number(shortLeg.quote.bid);
      const shortAsk = Number(shortLeg.quote.ask);

      // docs/native-spread.md:
      // Open gross spread = (shortBid - longAsk) / longAsk * 10000
      // Close gross spread = (shortAsk - longBid) / longBid * 10000
      const openSpreadBps = ((shortBid - longAsk) / longAsk) * 10_000;
      const closeSpreadBps = ((shortAsk - longBid) / longBid) * 10_000;

      // 1. Check exits on active positions (skip positions with pending close in flight).
      const closeIntents: StrategyCloseIntent[] = [];
      for (const pos of ctx.positions) {
        if (ctx.pendingCloseIds.has(pos.id)) continue;
        const upnlBps = positionUnrealizedBps(pos, longLeg, shortLeg);
        if (params.stopLossBps > 0 && upnlBps <= -params.stopLossBps) {
          sustainedSince = null;
          closeIntents.push({
            kind: 'close',
            positionId: pos.id,
            legADelayMs: ctx.execution.latencyMs,
            legBDelayMs: ctx.execution.latencyMs + params.hedgeDelayMs,
            legAMaker: false,
            legBMaker: false,
            exitSpread: closeSpreadBps,
            exitReason: 'stop-loss',
          });
          continue;
        }
        if (closeSpreadBps <= params.closeSpreadBps) {
          if (ctx.nowTs - pos.openTs < params.minHoldMs) {
            ctx.recordRejection('min_hold');
            continue;
          }
          sustainedSince = null;
          closeIntents.push({
            kind: 'close',
            positionId: pos.id,
            legADelayMs: ctx.execution.latencyMs,
            legBDelayMs: ctx.execution.latencyMs + params.hedgeDelayMs,
            legAMaker: false,
            legBMaker: false,
            exitSpread: closeSpreadBps,
            exitReason: 'regression',
          });
        }
      }
      if (closeIntents.length > 0) return closeIntents;

      // 2. Check open condition (immediate or sustained window).
      if (openSpreadBps < params.openSpreadBps) {
        sustainedSince = null;
        return null;
      }

      if (params.sustainedMs > 0) {
        if (sustainedSince === null) {
          sustainedSince = ctx.nowTs;
          return null;
        }
        if (ctx.nowTs - sustainedSince < params.sustainedMs) {
          return null;
        }
      }

      if (ctx.lastTradeCloseTs !== null && ctx.nowTs - ctx.lastTradeCloseTs < params.cooldownMs) {
        ctx.recordRejection('cooldown');
        return null;
      }
      if (openNotional(ctx.positions) + params.orderNotionalUsd > params.maxPositionNotionalUsd) {
        ctx.recordRejection('max_position');
        return null;
      }

      sustainedSince = null;
      return {
        kind: 'open',
        direction: 'long-spread',
        legA: {
          venue: params.longVenue,
          symbol: params.symbol,
          side: 'buy',
          delayMs: ctx.execution.latencyMs,
          maker: false,
        },
        legB: {
          venue: params.shortVenue,
          symbol: params.symbol,
          side: 'sell',
          delayMs: ctx.execution.latencyMs + params.hedgeDelayMs,
          maker: false,
        },
        orderNotionalUsd: params.orderNotionalUsd,
        equalQty: true,
        batches: params.maxBatches,
        entrySpread: openSpreadBps,
      };
    },
  };
}

export function createReplayStrategy(
  strategy: ReplayStrategyId,
  params: ReplayStrategyParams,
): ReplayStrategyInstance {
  if (strategy === 'dual-leg') {
    return createDualLegStrategy(params as DualLegStrategyParams);
  }
  return createNativeSpreadStrategy(params as NativeSpreadStrategyParams);
}
