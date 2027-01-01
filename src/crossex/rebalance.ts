// CrossEx 精简自动调仓引擎（提炼自 exdiv-arb EWY-KORU 思路，直接内嵌 CrossEx 页面与执行器）。
// 安全边界：独立 cx-reb- 前缀、发单前落盘意图与 inBatch 互斥、避开单腿杠杆降档红线、未知结果只按原号核对禁盲重发。
import { disarmAdl } from './adl-outcome.ts';
import { revokeJobResume } from './koru-basis.ts';
import { pepeOpeningIssue } from './pepe.ts';
import { randomUUID } from 'node:crypto';
import type Decimal from '../vendor/decimal.mjs';
import { ContractError } from '../contracts.ts';
import { nyseMarketCloseInfo } from '../market/nyse-calendar.ts';
import { beforeRebalanceWindow, cleanMakerReport, isFatalOrderRejection, makerBase, OrderEvidence, OrderRejected, pushedOrder } from './client.ts';
import { sameFillAverage, tradeAmountConflict } from './evidence-facts.ts';
import { FULL_FILL_TIME_SKEW_MS, rememberEvidence, watchEvidence } from './evidence.ts';
import type { Runtime } from './execution.ts';
import { currentMarks, fundingDeadline, koreaSession, koreaView } from './korea.ts';
import { validAsterQuote } from './aster-rules.ts';
import { inwardPrice, limitOrderIssue, mainHyperliquidQuote } from './limit-orders.ts';
import { requiredMarginForGenericLeg } from './pair-pricing.ts';
import { riskHeld } from './pricing.ts';
import { positionIdentityFor } from './portfolio-account.ts';
import { recordRebalanceCost } from './portfolio-cost.ts';
import { pickTierForNotional, readAccountAfterGenericSettled } from './generic-exec.ts';
import { D, isFlat, matchedPairPositions, requireCurrent, requireOwned, requireTradingPair } from './guards.ts';
import { conflict, flat, recordJoblessExecution, type Book, type Ledger } from './ledger.ts';
import type { Market, Quote, Tier } from './market.ts';
import {
  accountLevFor, accountPosFor,
  accountMaxLevFor,
  accountRisksFor,
  baseCoinOf,
  closeOrderSide,
  DEFAULT_REBALANCE_CONFIG,
  fxRateForCoin,
  hasLimitOnlyLeg,
  intentSymbol,
  koreaPair, isLegacyKoruPair,
  openOrderSide,
  ownedQtyFor,
  ownedSymbolMap, pairKey,
  quoteCoinOf,
  REBALANCE_LIMITS,
  setOwnedSymbol,
} from './pair.ts';
export { DEFAULT_REBALANCE_CONFIG, REBALANCE_LIMITS };
import {
  isAdlRebalanceOrderText,
  isMarketOrder,
  type Account,
  type Intent,
  type Order,
  type PairConfig,
  type RebalanceConfig,
  type RebalanceMetrics,
  type RebalancePending,
  type RebalanceState,
  type RebalanceStatusView,
} from './types.ts';

const down = (v: Decimal, step: string) => v.div(step).floor().times(step);
const up = (v: Decimal, step: string) => v.div(step).ceil().times(step);
const stale = (at: number, now: number, ttl: number) =>
  !Number.isSafeInteger(at) || at <= 0 || at > now + 1000 || now >= at + ttl;
const TIER_SAFETY_BUFFER = new D('0.98');
const MAX_REBALANCE_SLICES = 5;
const REBALANCE_COOLDOWN_MS = 60_000;
export const MAX_CONSECUTIVE_ZERO_FILLS = 5;
const REBALANCE_SETTLEMENT_DELAY_MS = 120_000;

function checkBookDepthWithinLimit(
  quote: Quote,
  qty: Decimal,
  side: 'BUY' | 'SELL',
  limitPx: Decimal,
): { ok: boolean; worst: Decimal | null; fillable: Decimal } {
  const levels = side === 'BUY' ? quote.asks : quote.bids;
  let rem = qty;
  let fillable = new D(0);
  let worst: Decimal | null = null;
  for (const [pxStr, szStr] of levels) {
    const px = new D(pxStr);
    const sz = new D(szStr);
    const within = side === 'BUY' ? px.lte(limitPx) : px.gte(limitPx);
    if (!within) break;
    fillable = fillable.plus(sz);
    if (rem.gt(0)) {
      const take = D.min(rem, sz);
      rem = rem.minus(take);
      if (rem.isZero()) worst = px;
    }
  }
  return { ok: rem.isZero() && worst !== null, worst, fillable };
}

import { emptyRebalanceState } from './portfolio-ledger.ts';
export { emptyRebalanceState };

export function parseRebalanceConfig(raw: unknown, current: RebalanceConfig = DEFAULT_REBALANCE_CONFIG): RebalanceConfig {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ContractError(400, 'invalid_rebalance_config', '调仓配置须为对象');
  }
  const input = raw as Record<string, unknown>;
  const num = (key: keyof typeof REBALANCE_LIMITS, integer = false): number => {
    const { min, max } = REBALANCE_LIMITS[key];
    const val = input[key] === undefined ? current[key] : input[key];
    if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max || (integer && !Number.isInteger(val))) {
      throw new ContractError(400, 'invalid_rebalance_config', `调仓参数 ${key} 超出合法范围（${min}–${max}）`);
    }
    return val;
  };
  const extras: Partial<RebalanceConfig> = {};
  for (const k of ['maxEwyUsd', 'maxDailyAddUsd', 'minAvailableUsd', 'maxCarryBps'] as const) {
    if (input[k] === null) continue;
    if (input[k] !== undefined || current[k] !== undefined) extras[k] = num(k);
  }
  for (const k of ['regularOnly', 'indexTarget'] as const) {
    const value = input[k] === undefined ? current[k] : input[k];
    if (value !== undefined && typeof value !== 'boolean') throw conflict('调仓布尔参数无效');
    if (value !== undefined) extras[k] = value;
  }
  const enabled = input.enabled === undefined ? current.enabled : input.enabled;
  if (typeof enabled !== 'boolean') throw new ContractError(400, 'invalid_rebalance_config', '自动调仓开关须为布尔值');
  const mode = input.mode === undefined ? current.mode : input.mode;
  if (mode !== 'close' && mode !== 'interval') throw new ContractError(400, 'invalid_rebalance_config', '触发模式仅支持美股收盘或定时');
  const tierGuard = input.tierGuard === undefined ? current.tierGuard : input.tierGuard;
  if (tierGuard !== 'cap' && tierGuard !== 'trim_anchor') {
    throw new ContractError(400, 'invalid_rebalance_config', '超档位保护仅支持安全封顶（cap）或减锚腿对齐（trim_anchor）');
  }
  const windowStartBeforeCloseMin = num('windowStartBeforeCloseMin', true);
  const windowEndBeforeCloseMin = num('windowEndBeforeCloseMin', true);
  if (windowStartBeforeCloseMin <= windowEndBeforeCloseMin) {
    throw new ContractError(400, 'invalid_rebalance_config', '收盘前开启分钟须大于结束分钟');
  }
  return {
    ...extras,
    enabled,
    mode,
    windowStartBeforeCloseMin,
    windowEndBeforeCloseMin,
    intervalMin: num('intervalMin', true),
    minDriftPct: num('minDriftPct'),
    minDeltaUsd: num('minDeltaUsd'),
    forceDeltaUsd: num('forceDeltaUsd'),
    slippageBps: num('slippageBps'),
    tierGuard,
  };
}

/**
 * 计算在当前杠杆下不触发降档的最大安全名义额（USD）。
 * 取所有 `tier.leverage >= currentLev` 的连续最高档上限 × 0.98 安全缓冲；若存在 positionMaxLeverage < currentLev 则直接返回 0。
 */
export function computeSafeTierCapUsd(
  tiers: readonly Tier[] | undefined,
  currentLeverage: string | undefined,
  positionMaxLeverage?: string | null,
): Decimal | null {
  if (!tiers?.length || !currentLeverage) return null;
  const lev = new D(currentLeverage);
  if (!lev.gt(0)) return null;
  if (positionMaxLeverage === null) return new D(0);
  if (positionMaxLeverage !== undefined) {
    try {
      const posMax = new D(positionMaxLeverage);
      if (posMax.lt(lev)) return new D(0);
    } catch { return new D(0); }
  }
  let cap: Decimal | null = null;
  for (const tier of tiers) {
    const tierMaxLev = new D(tier.leverage);
    if (tierMaxLev.gte(lev)) {
      cap = new D(tier.max);
    } else {
      break;
    }
  }
  return cap ? cap.times(TIER_SAFETY_BUFFER) : new D(0);
}

export interface ComputeRebalanceInput {
  repair?: RebalanceMetrics['repair'];
  daily?: RebalanceState['daily'];
  pair: PairConfig;
  owned: Readonly<Ledger['owned']>;
  ownedBySymbol?: Readonly<Record<string, string>>;
  account: Account | null;
  market: Market | null;
  config: RebalanceConfig;
  now: number;
}

export function closeWindow(pair: PairConfig, config: RebalanceConfig, now: number) {
  const close = nyseMarketCloseInfo(now).closeUtcMs;
  if (close === null) return false;
  if (pair.navQtyRatio) return now >= close && now < close + 180 * 60_000;
  return now >= close - config.windowStartBeforeCloseMin * 60_000 && now <= close - config.windowEndBeforeCloseMin * 60_000;
}

export function computeRebalanceMetrics(input: ComputeRebalanceInput): RebalanceMetrics {
  const metrics = rebalanceMetrics(input);
  if (metrics.ready && metrics.orderQty && metrics.limitPrice && input.market && metrics.targetLeg) {
    const quote = metrics.targetLeg === 'legA' ? input.market.gate : input.market.short;
    const issue = limitOrderIssue(quote, metrics.orderQty, metrics.limitPrice, metrics.reduceOnly, metrics.orderSide ?? undefined);
    if (issue) return { ...metrics, ready: false, blockedReason: issue };
  }
  return metrics;
}

function rebalanceMetrics(input: ComputeRebalanceInput): RebalanceMetrics {
  const { pair, owned, ownedBySymbol, account, market, config, now } = input;
  const closeInfo = nyseMarketCloseInfo(now);
  const inCloseWindow = closeWindow(pair, config, now);

  const map = ownedSymbolMap(owned, ownedBySymbol);
  const legAQty = ownedQtyFor({ owned, ownedBySymbol }, pair.legA.symbol);
  const legBQty = ownedQtyFor({ owned, ownedBySymbol }, pair.legB.symbol);
  const base: RebalanceMetrics = {
    ready: false,
    blockedReason: null,
    pair,
    legAQty,
    legBQty,
    legANotionalUsd: null,
    legBNotionalUsd: null,
    targetBNotionalUsd: null,
    currentRatio: null,
    deltaBUsd: null,
    driftPct: null,
    needsRebalance: false,
    action: 'none',
    targetLeg: null,
    targetSymbol: null,
    orderSide: null,
    reduceOnly: false,
    orderQty: null,
    estimatedNotionalUsd: null,
    limitPrice: null,
    tierCapUsd: null,
    tierHeadroomUsd: null,
    cappedByRisk: false,
    cappedReason: null,
    nyDate: closeInfo.nyDate,
    isTradingDay: closeInfo.isTradingDay,
    isEarlyClose: closeInfo.isEarlyClose,
    nextCloseUtcMs: closeInfo.nextCloseUtcMs,
    inCloseWindow,
  };

  if (market && [pair.legA, pair.legB].some((leg, i) => {
    const q = i ? market.short : market.gate;
    return leg.venue === 'HYPERLIQUID' && (leg.symbol !== q.symbol || !mainHyperliquidQuote(q));
  })) return { ...base, blockedReason: 'Hyperliquid 主盘交易规格不可用' };
  if (market && [pair.legA, pair.legB].some((leg, i) => {
    const q = i ? market.short : market.gate;
    return leg.venue === 'ASTER' && (leg.symbol !== q.symbol || !validAsterQuote(q));
  })) return { ...base, blockedReason: 'Aster 交易规格不可用' };
  const unitIssue = pepeOpeningIssue(pair);
  if (unitIssue) return { ...base, blockedReason: unitIssue };
  const absA = new D(legAQty).abs();
  const absB = new D(legBQty).abs();
  const korea = koreaPair(pair);
  const repair = korea && input.repair;
  if (repair && (new D(legAQty).gt(0) || new D(legBQty).lt(0) ||
      Object.entries(map).some(([sym, qty]) => ![pair.legA.symbol, pair.legB.symbol].includes(sym) && !new D(qty).isZero()))) {
    return { ...base, blockedReason: '组合方向或归属不符' };
  }
  if ((!repair && (absA.isZero() || absB.isZero())) || (absA.isZero() && absB.isZero())) {
    return {
      ...base,
      blockedReason: absA.isZero() && absB.isZero()
        ? '当前组合空仓'
        : (isLegacyKoruPair(pair) ? '单腿持仓残缺，请先使用一键平衡处理残腿' : '单腿持仓残缺，请核对持仓并手动平仓或补齐'),
    };
  }
  if (!repair && !matchedPairPositions(map, pair, { allowRatioDrift: true })) {
    return { ...base, blockedReason: '当前持仓与所选组合不匹配，请先切换回对应组合' };
  }
  if (!market?.gate.mark || !market?.short.mark || stale(market.gate.markAt, now, 12_000) || stale(market.short.markAt, now, 12_000)) {
    return { ...base, blockedReason: '两腿标记价缺失或已过期，暂不计算调仓量' };
  }
  const fxAStr = fxRateForCoin(quoteCoinOf(pair.legA.symbol), account?.assetPrices);
  const fxBStr = fxRateForCoin(quoteCoinOf(pair.legB.symbol), account?.assetPrices);
  if (!fxAStr || !fxBStr) {
    const missing = !fxAStr ? quoteCoinOf(pair.legA.symbol) : quoteCoinOf(pair.legB.symbol);
    return { ...base, blockedReason: `缺少 ${missing ?? '计价币'} 折 USD 实时估值，已暂停调仓计算` };
  }

  const fxA = new D(fxAStr), fxB = new D(fxBStr);
  const markA = new D(market.gate.mark), markB = new D(market.short.mark);
  const legANotional = absA.times(markA).times(fxA);
  const legBNotional = absB.times(markB).times(fxB);
  if (korea && !currentMarks(market, now)) return { ...base, blockedReason: '调仓两腿标记价不同步' };
  const view = korea ? koreaView(market, now, account, legAQty, legBQty) : null;
  const byIndex = korea && config.indexTarget && !repair;
  if (byIndex && (!view?.ia || !view.ib)) return { ...base, blockedReason: '指数价缺失，暂停指数调仓' };
  const targetBNotional = byIndex ? absA.mul(view!.ia!).mul(pair.ratio).div(view!.ib!).mul(markB).mul(fxB) : pair.navQtyRatio || pair.ratioMode === 'qty'
    ? absA.times(pair.navQtyRatio ?? pair.ratio).times(markB).times(fxB)
    : legANotional.times(pair.ratio);
  const deltaB = targetBNotional.minus(legBNotional);
  const driftPct = targetBNotional.gt(0) ? deltaB.div(targetBNotional).times(100) : new D(0);
  const currentRatio = legANotional.gt(0) ? legBNotional.div(legANotional) : new D(0);

  const levB = account ? accountLevFor(account, pair.legB.symbol) : undefined;
  const tiersB = (account ? accountRisksFor(account, pair.legB.symbol) : undefined) ?? market.short.rule?.tiers;
  const posMaxB = account ? accountMaxLevFor(account, pair.legB.symbol) : undefined;
  const tierCap = computeSafeTierCapUsd(tiersB, levB, posMaxB);
  const accountBNotional = riskHeld(account, pair.legB.symbol, absB).times(markB).times(fxB);
  const tierHeadroom = tierCap ? D.max(0, tierCap.minus(accountBNotional)) : null;

  const absDelta = deltaB.abs();
  const absDrift = driftPct.abs();
  const triggered = repair ? !absDelta.isZero() : (absDelta.gte(config.minDeltaUsd) && absDrift.gte(config.minDriftPct)) || absDelta.gte(config.forceDeltaUsd);

  const filled: RebalanceMetrics = {
    ...base,
    ready: true,
    legANotionalUsd: legANotional.toFixed(2),
    legBNotionalUsd: legBNotional.toFixed(2),
    targetBNotionalUsd: targetBNotional.toFixed(2),
    currentRatio: currentRatio.toFixed(4),
    deltaBUsd: deltaB.toFixed(2),
    driftPct: driftPct.toFixed(2),
    needsRebalance: triggered,
    tierCapUsd: tierCap ? tierCap.toFixed(2) : null,
    tierHeadroomUsd: tierHeadroom ? tierHeadroom.toFixed(2) : null,
  };

  if (!triggered) return filled;
  if (korea && config.regularOnly && repair !== 'reduce' && koreaSession(now) !== '常规交易') {
    return { ...filled, ready: false, blockedReason: '仅常规交易时段允许调仓' };
  }

  if (repair) return repairMetrics(input, filled, repair, deltaB, absA, absB);
  const slip = new D(config.slippageBps).div(10_000);
  // 减仓方向（legB 超配）：永远 reduceOnly 放行，保留至少 1 个 step 防误清零反手
  if (deltaB.lt(0)) {
    const ruleB = market.short.rule;
    if (!ruleB || !market.short.bid || !market.short.ask || stale(market.short.at, now, 6000) || stale(market.short.ruleAt, now, 30_000)) {
      return { ...filled, ready: false, blockedReason: '对冲腿盘口或规则缺失或已过期' };
    }
    const side = closeOrderSide(pair.legB.side);
    const rawQty = absDelta.div(markB.times(fxB));
    const maxSafeReduce = D.max(0, absB.minus(ruleB.step));
    const orderQty = D.min(down(rawQty, ruleB.step), maxSafeReduce, new D(ruleB.maxLimit));
    if (orderQty.lt(ruleB.min)) {
      return { ...filled, needsRebalance: false, blockedReason: `建议减仓量 ${orderQty.toFixed()} 低于最小下单量 ${ruleB.min}` };
    }
    const px = inwardPrice(market.short, side === 'BUY'
      ? down(new D(market.short.ask).times(new D(1).plus(slip)), ruleB.tick)
      : up(new D(market.short.bid).times(new D(1).minus(slip)), ruleB.tick), side === 'BUY');
    const depth = checkBookDepthWithinLimit(market.short, orderQty, side, px);
    if (!depth.ok) {
      return { ...filled, ready: false, blockedReason: `对冲腿盘口在滑点保护价 ${px.toFixed()} 内深度不足（可成交 ${depth.fillable.toFixed()} / 需 ${orderQty.toFixed()}）` };
    }
    return {
      ...filled,
      action: 'reduce',
      targetLeg: 'legB',
      targetSymbol: pair.legB.symbol,
      orderSide: side,
      reduceOnly: true,
      orderQty: orderQty.toFixed(),
      estimatedNotionalUsd: orderQty.times(markB).times(fxB).toFixed(2),
      limitPrice: px.toFixed(),
    };
  }

  // 加仓方向（legB 欠配）：P0-6 fail-closed，缺少账户/杠杆/风险档位一律阻断 add
  if (!account || !levB || !tiersB?.length || tierCap === null || tierHeadroom === null) {
    return { ...filled, ready: false, blockedReason: '缺少账户、对冲腿实时杠杆或风险档位，禁止加仓调仓' };
  }
  let maxSafeAddUsd = absDelta;
  let ewyRoom = tierHeadroom;
  if (korea && config.maxCarryBps != null && !view?.carry?.lte(config.maxCarryBps)) {
    return { ...filled, ready: false, blockedReason: '日净资金费缺失或超上限，暂停加仓' };
  }
  let cappedByRisk = false;
  let cappedReason: string | null = null;
  if (korea) {
    const spent = input.daily?.date === closeInfo.nyDate ? input.daily.added : '0';
    ewyRoom = D.min(config.maxEwyUsd == null ? Infinity : new D(config.maxEwyUsd).minus(accountBNotional),
      config.maxDailyAddUsd == null ? Infinity : new D(config.maxDailyAddUsd).minus(spent));
    if (ewyRoom.lt(maxSafeAddUsd)) {
      cappedByRisk = true;
      cappedReason = '已按 EWY 总额或当日调仓新增上限封顶';
      maxSafeAddUsd = D.max(0, ewyRoom);
    }
  }
  if (maxSafeAddUsd.gt(tierHeadroom)) {
    maxSafeAddUsd = tierHeadroom;
    cappedByRisk = true;
    const tierInfo = pickTierForNotional(tiersB, accountBNotional.plus(deltaB));
    cappedReason = tierInfo
      ? `加满将进入第 ${tierInfo.tier} 档（上限 ${tierInfo.maxLeverage}×，当前 ${levB}×），已按安全缓冲封顶`
      : '触及单腿杠杆降档红线，已安全封顶';
  }
  if (market.short.capacity !== null && new D(market.short.capacity).lt(maxSafeAddUsd)) {
    maxSafeAddUsd = D.max(0, new D(market.short.capacity));
    cappedByRisk = true;
    cappedReason = '受对冲腿当前可开额度限制，已自动封顶';
  }
  const marginCapUsd = D.max(0, new D(account.available).minus(korea ? config.minAvailableUsd ?? 0 : 0).times('0.9').times(levB));
  if (marginCapUsd.lt(maxSafeAddUsd)) {
    maxSafeAddUsd = marginCapUsd;
    cappedByRisk = true;
    cappedReason = '受账户可用保证金限制，已自动封顶';
  }
  if (account.openBlocked) {
    maxSafeAddUsd = new D(0);
    cappedByRisk = true;
    cappedReason = account.openBlocked;
    if (config.tierGuard === 'cap') {
      return { ...filled, cappedByRisk: true, cappedReason: account.openBlocked, blockedReason: account.openBlocked };
    }
  }

  const buildTrimAnchor = (): RebalanceMetrics => {
    const ruleA = market.gate.rule;
    if (!ruleA || !market.gate.bid || !market.gate.ask || stale(market.gate.at, now, 6000) || stale(market.gate.ruleAt, now, 30_000)) {
      return { ...filled, ready: false, blockedReason: '锚腿盘口或规则缺失或已过期' };
    }
    const desiredLegANotional = pair.navQtyRatio || pair.ratioMode === 'qty'
      ? absB.div(pair.navQtyRatio ?? pair.ratio).times(markA).times(fxA)
      : byIndex ? absB.mul(view!.ib!).div(pair.ratio).div(view!.ia!).mul(markA).mul(fxA) : legBNotional.div(pair.ratio);
    const excessAUsd = D.max(0, legANotional.minus(desiredLegANotional));
    const side = closeOrderSide(pair.legA.side);
    const orderQty = D.min(down(excessAUsd.div(markA.times(fxA)), ruleA.step), D.max(0, absA.minus(ruleA.step)), new D(ruleA.maxLimit));
    if (orderQty.lt(ruleA.min)) {
      return { ...filled, needsRebalance: false, cappedByRisk: true, cappedReason: `${cappedReason ?? '触及风险红线'}，且锚腿可减量不足起订量` };
    }
    const px = inwardPrice(market.gate, side === 'BUY'
      ? down(new D(market.gate.ask).times(new D(1).plus(slip)), ruleA.tick)
      : up(new D(market.gate.bid).times(new D(1).minus(slip)), ruleA.tick), side === 'BUY');
    const depth = checkBookDepthWithinLimit(market.gate, orderQty, side, px);
    if (!depth.ok) {
      return { ...filled, ready: false, cappedByRisk: true, cappedReason, blockedReason: `锚腿盘口在滑点保护价 ${px.toFixed()} 内深度不足（可成交 ${depth.fillable.toFixed()} / 需 ${orderQty.toFixed()}）` };
    }
    return {
      ...filled,
      action: 'trim_anchor',
      targetLeg: 'legA',
      targetSymbol: pair.legA.symbol,
      orderSide: side,
      reduceOnly: true,
      orderQty: orderQty.toFixed(),
      estimatedNotionalUsd: orderQty.times(markA).times(fxA).toFixed(2),
      limitPrice: px.toFixed(),
      cappedByRisk: true,
      cappedReason: `${cappedReason ?? '触及风险红线'}，已按策略改为减锚腿对齐`,
    };
  };

  // 若触顶且用户显式选择减锚腿对齐（trim_anchor）
  if (!pair.navQtyRatio && cappedByRisk && config.tierGuard === 'trim_anchor' && maxSafeAddUsd.lt(config.minDeltaUsd)) {
    return buildTrimAnchor();
  }

  const ruleB = market.short.rule;
  if (!ruleB || !market.short.bid || !market.short.ask || stale(market.short.at, now, 6000) || stale(market.short.ruleAt, now, 30_000)) {
    return { ...filled, ready: false, blockedReason: '对冲腿盘口或规则缺失或已过期' };
  }
  if (market.short.capacityError || stale(market.short.capacityAt, now, 6000)) {
    return { ...filled, ready: false, blockedReason: market.short.capacityError ?? '对冲腿开仓容量已过期' };
  }
  const side = openOrderSide(pair.legB.side);
  const px = inwardPrice(market.short, side === 'BUY'
    ? down(new D(market.short.ask).times(new D(1).plus(slip)), ruleB.tick)
    : up(new D(market.short.bid).times(new D(1).minus(slip)), ruleB.tick), side === 'BUY');
  const unit = D.max(markB, px, market.short.bid);
  const targetQty = absDelta.div(markB.times(fxB));
  const room = D.max(0, D.min(ewyRoom, tierHeadroom, marginCapUsd, market.short.capacity ?? Infinity,
    account.openBlocked ? 0 : Infinity));
  const rawQty = D.min(targetQty, room.div(unit.times(fxB)));
  if (rawQty.lt(targetQty) && !cappedByRisk) {
    cappedByRisk = true;
    cappedReason = '已按保护价和可用额度封顶';
  }
  const minPxB = side === 'BUY' ? D.min(px, new D(market.short.ask)) : px;
  const minB = ruleB.minNotional !== null ? D.max(ruleB.min, new D(ruleB.minNotional).div(minPxB)) : new D(ruleB.min);
  const orderQty = D.min(down(rawQty, ruleB.step), new D(ruleB.maxLimit));
  if (orderQty.lt(minB)) {
    // P1-18: add 受风控封顶后不足 minB 且配置了 trim_anchor 时，自动回落至减锚腿对齐
    if (!pair.navQtyRatio && cappedByRisk && config.tierGuard === 'trim_anchor') {
      return buildTrimAnchor();
    }
    return {
      ...filled,
      needsRebalance: false,
      cappedByRisk,
      cappedReason: cappedReason ?? `封顶后可加量 ${orderQty.toFixed()} 低于最小下单量 ${minB.toFixed()}`,
    };
  }
  const issue = addRisk(input, market.short, orderQty, px, absB, side, korea);
  if (issue) {
    if (!pair.navQtyRatio && config.tierGuard === 'trim_anchor' &&
        (issue === '最坏成交额超过档位或开仓容量' || issue === '预计可用保证金低于安全底线' || issue === 'EWY 仓位或当日新增上限不足')) {
      cappedByRisk = true;
      cappedReason ??= issue;
      return buildTrimAnchor();
    }
    return { ...filled, ready: false, blockedReason: issue };
  }
  const depth = checkBookDepthWithinLimit(market.short, orderQty, side, px);
  if (!depth.ok) {
    return { ...filled, ready: false, cappedByRisk, cappedReason, blockedReason: `对冲腿盘口在滑点保护价 ${px.toFixed()} 内深度不足（可成交 ${depth.fillable.toFixed()} / 需 ${orderQty.toFixed()}）` };
  }
  return {
    ...filled,
    action: 'add',
    targetLeg: 'legB',
    targetSymbol: pair.legB.symbol,
    orderSide: side,
    reduceOnly: false,
    orderQty: orderQty.toFixed(),
    estimatedNotionalUsd: orderQty.times(unit).times(fxB).toFixed(2, D.ROUND_CEIL),
    limitPrice: px.toFixed(),
    cappedByRisk,
    cappedReason,
  };
}

function addRisk(input: ComputeRebalanceInput, q: Quote, qty: Decimal, limit: Decimal, own: Decimal,
  side: 'BUY' | 'SELL', ewy: boolean) {
  const { account, config, now, market, daily } = input;
  if (!account || !q.symbol || !q.rule || !q.mark || !market || account.openBlocked || q.capacityError
    || stale(q.capacityAt, now, 6000)) return '账户或开仓容量异常，不能补仓';
  const lev = accountLevFor(account, q.symbol);
  const tiers = accountRisksFor(account, q.symbol) ?? q.rule.tiers;
  const cap = computeSafeTierCapUsd(tiers, lev, accountMaxLevFor(account, q.symbol));
  const quoteCoin = quoteCoinOf(q.symbol);
  const rate = fxRateForCoin(quoteCoin, account.assetPrices);
  if (!rate) return `缺少 ${quoteCoin ?? '计价币'} 估值`;
  if (q.rule.supportCross === false && quoteCoin && quoteCoin !== 'USDT' &&
      !account.assetCoins?.includes(quoteCoin)) {
    const label = `${q.venue} ${baseCoinOf(q.symbol) ?? q.symbol}`;
    return `${label} 仅支持逐仓模式，账户未检测到对应保证金币种 ${quoteCoin}`;
  }
  const worst = D.max(q.mark, limit, q.bid ?? 0).times(qty).times(rate);
  const held = riskHeld(account, q.symbol, own);
  const total = held.times(q.mark).times(rate).plus(worst);
  if (!lev || !cap || total.gt(cap) || (q.capacity != null && worst.gt(q.capacity))) return '最坏成交额超过档位或开仓容量';
  const korea = koreaPair(input.pair);
  const needed = requiredMarginForGenericLeg({ side, markUsd: new D(q.mark).mul(rate), limitUsd: limit.mul(rate), shares: qty,
    held, leverage: new D(lev), tiers, feeBps: '10' });
  if (!needed || new D(account.available).minus(needed).lt(korea ? (config.minAvailableUsd ?? 0) : 0)) return '预计可用保证金低于安全底线';
  if (korea && config.maxCarryBps != null && !koreaView(market, now, account, '0', '0')?.carry?.lte(config.maxCarryBps)) return '资金费缺失或超限';
  if (ewy) {
    const spent = daily?.date === nyseMarketCloseInfo(now).nyDate ? daily.added : '0';
    if ((config.maxEwyUsd != null && total.gt(config.maxEwyUsd)) ||
        (config.maxDailyAddUsd != null && worst.plus(spent).gt(config.maxDailyAddUsd))) return 'EWY 仓位或当日新增上限不足';
  }
  return null;
}

// 仅原组合的手动预览可修复单腿。显式选择新增风险或只减，不相互回落。
function repairMetrics(input: ComputeRebalanceInput, base: RebalanceMetrics, repair: 'reduce' | 'hedge',
  gap: Decimal, a: Decimal, b: Decimal): RebalanceMetrics {
  const { market, config, pair, now } = input;
  const reduceOnly = repair === 'reduce';
  const useA = reduceOnly ? gap.gt(0) : gap.lt(0);
  const target = useA ? pair.legA : pair.legB;
  const q = useA ? market!.gate : market!.short;
  const rule = q.rule;
  const fail = (blockedReason: string) => ({ ...base, ready: false, blockedReason });
  if (!rule || !q.bid || !q.ask || !q.mark || q.error || stale(q.at, now, 6000) || stale(q.ruleAt, now, 30000)) return fail('修复盘口或规则不可用');
  const side = reduceOnly ? closeOrderSide(target.side) : openOrderSide(target.side);
  const slip = new D(config.slippageBps).div(10000);
  const px = inwardPrice(q, side === 'BUY' ? down(new D(q.ask).mul(slip.plus(1)), rule.tick) : up(new D(q.bid).mul(new D(1).minus(slip)), rule.tick), side === 'BUY');
  const held = useA ? a : b;
  const other = useA ? b : a;
  const max = reduceOnly ? (other.isZero() ? held : D.max(0, held.minus(rule.min))) : new D(rule.maxLimit);
  const quoteCoin = quoteCoinOf(target.symbol);
  const fx = fxRateForCoin(quoteCoin, input.account?.assetPrices);
  if (!fx) return fail(`缺少 ${quoteCoin ?? '计价币'} 折 USD 实时估值`);
  const usdPrice = new D(q.mark).mul(fx);
  const required = reduceOnly && other.isZero() ? held : gap.abs().div(useA ? 3 : 1).div(usdPrice);
  const qty = down(D.min(required, max, rule.maxLimit), rule.step);
  if (!qty.gt(0) || qty.lt(rule.min) || (!reduceOnly && rule.minNotional != null && qty.mul(D.min(px, q.ask)).lt(rule.minNotional))) {
    return fail('缺口低于起订量，无法按此方式修复');
  }
  if (!reduceOnly) {
    const issue = addRisk(input, q, qty, px, held, side, !useA);
    if (issue) return fail(issue);
  }
  if (!checkBookDepthWithinLimit(q, qty, side, px).ok) return fail('保护价内深度不足');
  return { ...base, repair, targetLeg: useA ? 'legA' : 'legB', targetSymbol: target.symbol,
    orderSide: side, orderQty: qty.toFixed(), action: reduceOnly ? (useA ? 'trim_anchor' : 'reduce') : 'add',
    reduceOnly, estimatedNotionalUsd: reduceOnly ? qty.mul(usdPrice).toFixed(2)
      : qty.mul(D.max(q.mark, px, q.bid ?? 0)).mul(fx).toFixed(2, D.ROUND_CEIL),
    limitPrice: px.toFixed() };
}

// 只使用当前账户快照的持仓标识，不将交易所原始持仓号下发。
export function rebalancePositionVersion(account: Account, pair: PairConfig) {
  const identities = makerBase(account)?.positionsBySymbol;
  if (!account.positionVersion || (identities && [pair.legA, pair.legB].some(leg =>
      !new D(accountPosFor(account, leg.symbol)).isZero() && !identities[leg.symbol]))) {
    throw conflict('持仓身份缺失，请刷新后重新核实');
  }
  return account.positionVersion;
}

export function assertRebalancePreviewReady(metrics: RebalanceMetrics, hasPendingLeverage: boolean) {
  if (!metrics.ready || !metrics.needsRebalance || !metrics.orderQty || !metrics.targetSymbol ||
      !metrics.orderSide || !metrics.limitPrice || !metrics.targetLeg || metrics.action === 'none') {
    throw conflict(metrics.blockedReason ?? metrics.cappedReason ?? '当前偏离度在死区内，无需调仓');
  }
  if (!metrics.reduceOnly && hasPendingLeverage) {
    throw conflict('杠杆变更结果待核对，暂不能开仓');
  }
}

// 首笔已成交就落盘当天标记。只有本写者在原号、账户均核清后才能持有本轮余量。
// 进程重启或账本修订后不从 lastResult 猜测剩余授权，也不持锁等待冷却。
const closeRemainders = new WeakMap<Book, {
  revision: number; binding: string; job?: string; orderId: string; slices: number; ceiling: RebalanceMetrics; positions: string;
}>();

// positionVersion 即使只有一腿或单个字段也会生成。须另核实两个原始身份，数量由 requireOwned 单独核对。
function closePositions(account: Account, pair: PairConfig) {
  const ids = makerBase(account)?.positionsBySymbol;
  const a = ids?.[pair.legA.symbol], b = ids?.[pair.legB.symbol];
  const parts = [account.positionVersion, a?.[0], a?.[1], b?.[0], b?.[1]];
  return parts.every(p => typeof p === 'string' && p.trim()) ? JSON.stringify(parts) : null;
}

export function observeClosePositions(book: Book, account: Account) {
  const rest = closeRemainders.get(book);
  if (rest && (book.state.binding?.uid !== account.uid || closePositions(account, rest.ceiling.pair) !== rest.positions)) {
    closeRemainders.delete(book);
  }
}

export function hasCloseRemainder(book: Book, pair: PairConfig, day: string, now: number, metrics?: RebalanceMetrics) {
  const rest = closeRemainders.get(book);
  if (!rest) return false;
  const s = book.state, reb = s.rebalance, c = rest.ceiling;
  if (book.blocked || book.revision !== rest.revision || !s.binding || s.bindingVersion !== rest.binding || s.job?.id !== rest.job ||
      !reb?.config.enabled || reb.config.mode !== 'close' || reb.pending || reb.authorization !== pairKey(pair) ||
      pairKey(c.pair) !== reb.authorization || reb.lastAutoNyDate !== day || c.nyDate !== day ||
      !closeWindow(pair, reb.config, now) || rest.slices >= MAX_REBALANCE_SLICES ||
      reb.lastResult?.orderId !== rest.orderId || !reb.lastResult.auto || reb.lastResult.status !== 'partial' ||
      (metrics?.ready && (!metrics.needsRebalance || metrics.action !== c.action || metrics.targetLeg !== c.targetLeg ||
        metrics.targetSymbol !== c.targetSymbol || metrics.orderSide !== c.orderSide || metrics.reduceOnly !== c.reduceOnly))) {
    closeRemainders.delete(book);
    return false;
  }
  return true;
}

export function isDueAutoRebalance(state: RebalanceState, metrics: RebalanceMetrics | null, now: number, book?: Book): boolean {
  if (!state.config.enabled || state.pending) return false;
  if (state.consecutiveZeroFills >= MAX_CONSECUTIVE_ZERO_FILLS) return false;
  if (state.cooldownUntil && now < state.cooldownUntil) return false;
  if (!metrics) return false;
  const remainder = book && hasCloseRemainder(book, metrics.pair, metrics.nyDate, now, metrics);
  if (!metrics.ready || !metrics.needsRebalance || !metrics.orderQty) return false;
  if (state.daily && state.daily.date === metrics.nyDate && state.daily.attempts >= 48) return false;
  if (state.config.mode === 'close') {
    if (!metrics.inCloseWindow) return false;
    return state.lastAutoNyDate !== metrics.nyDate || !!remainder;
  }
  return state.lastAutoAt === null || now - state.lastAutoAt >= state.config.intervalMin * 60_000;
}

export function buildRebalanceView(state: RebalanceState | undefined, metrics: RebalanceMetrics | null): RebalanceStatusView {
  const s = state ?? emptyRebalanceState();
  const p = s.pending;
  return {
    config: s.config,
    authorizedPair: s.authorization,
    dailyAdded: s.daily?.date === metrics?.nyDate ? s.daily?.added : '0',
    lastAutoNyDate: s.lastAutoNyDate,
    lastAutoAt: s.lastAutoAt,
    lastResult: s.lastResult,
    pending: p ? {
      symbol: p.intent.symbol ?? '',
      side: p.intent.side,
      qty: p.intent.qty,
      filled: p.filled,
      orderId: p.orderId,
      clientOrderId: p.intent.text,
      reduceOnly: p.intent.reduceOnly,
      conflict: p.conflict,
      sentAt: p.sentAt,
      action: p.action,
    } : null,
    metrics,
  };
}

export function watchRebalanceEvidence(book: Book) {
  return watchEvidence(book, 'rebalance');
}

// Foreign texts on the same contract are kept only to detect an ID collision
// at binding. A textless candidate that could be ours must survive a rejection.
function hasUnboundCandidate(p: RebalancePending) {
  // Recheck persisted aliases from older versions, including after a restart.
  return !p.orderId && p.aliases?.some(row => !row.identityConflict && !beforeRebalanceWindow(row.at, p.sentAt));
}

export function hasRebalanceEvidence(p: RebalancePending) {
  return !!(p.conflict || p.evidenceSeen || p.orderId || p.positive || p.filled !== '0' || hasUnboundCandidate(p));
}

function validateRebalanceReport(pending: RebalancePending, order: Order) {
  const intent = pending.intent;
  const fullFilled = order.status === 'FILLED' && new D(order.filled).eq(intent.qty);
  const lastAt = pending.orderUpdateAt ?? 0;
  const timeOk = Number.isSafeInteger(order.at) && (
    order.at >= lastAt || (fullFilled && lastAt - order.at <= FULL_FILL_TIME_SKEW_MS)
  );
  const market = isMarketOrder(intent);
  const priceOk = market
    ? intent.price === '' && (order.price === '' || (/^\d{1,30}(?:\.\d{1,36})?$/.test(order.price) && new D(order.price).gte(0)))
    : order.price !== '' && intent.price !== '' && new D(order.price).eq(intent.price);
  const ok = !pending.conflict
    && order.text === intent.text
    && order.venue === intent.venue
    && intentSymbol(order) === intentSymbol(intent)
    && (order.orderType ?? 'LIMIT') === (intent.orderType ?? 'LIMIT')
    && (order.tif ?? 'IOC') === (intent.tif ?? 'IOC')
    && order.side === intent.side
    && order.reduceOnly === intent.reduceOnly
    && new D(order.qty).eq(intent.qty)
    && priceOk
    && new D(order.filled).gte(pending.filled)
    && new D(order.filled).lte(intent.qty)
    && !(pending.positive && !new D(order.filled).gt(0))
    && timeOk
    && pending.orderId === order.id
    && (!order.terminal || !tradeAmountConflict({ ...order, fillTick: intent.fillTick }, pending.trades ?? {}));
  if (!ok) {
    throw conflict('调仓委托身份、数量或回执与本地记录不符，请人工核对');
  }
}

export function rebalanceAbsentAfter(state: Ledger): number | null {
  const p = state.rebalance?.pending;
  if (!p || isMarketOrder(p.intent) || isAdlRebalanceOrderText(p.intent.text) || hasRebalanceEvidence(p)) return null;
  return Number.isSafeInteger(p.sentAt) ? p.sentAt + REBALANCE_SETTLEMENT_DELAY_MS : null;
}

export function rebalanceConflictHandoffAfter(state: Ledger): number | null {
  const p = state.rebalance?.pending;
  if (!p || !p.conflict) return null;
  const base = Math.max(
    Number.isSafeInteger(p.updatedAt) ? p.updatedAt : 0,
    Number.isSafeInteger(p.sentAt) ? p.sentAt : 0,
  );
  return base > 0 ? base + REBALANCE_SETTLEMENT_DELAY_MS : null;
}

export async function verifyMissingRebalance({ book, now, client, pause }: Runtime, text: unknown) {
  const { binding } = book.state;
  const p = book.state.rebalance?.pending;
  const after = rebalanceAbsentAfter(book.state);
  if (!binding || !p || p.intent.text !== text || after === null || now() < after) {
    throw conflict('待核调仓委托原号不符、仍在等待期或已有受理证据，不能归档');
  }
  const intent = p.intent;
  const sentAt = p.sentAt;
  const watch = watchRebalanceEvidence(book)!;
  const verify = async () => {
    const api = client();
    if (now() < after || now() - sentAt > 86_400_000) throw conflict('已超出委托查无核实窗口');
    try { await api.proveMissing(intent, sentAt, watch); }
    catch (error) {
      if (error instanceof OrderEvidence && !error.unrelated) {
        watch.record([{}]);
        book.update(s => {
          const cur = s.rebalance?.pending;
          if (cur && cur.intent.text === intent.text) {
            cur.evidenceSeen = true;
            if (!cur.orderId) cur.conflict = true;
            if (cur.conflict) cur.updatedAt = now();
          }
        });
      }
      throw conflict('无法完整证明原委托未创建，请保留原号并继续核对');
    }
    const account = await api.account(watch);
    if (account.uid === binding.uid) rememberEvidence(watch, account.openOrders);
    requireCurrent(account, now());
    if (account.uid !== binding.uid || account.at < after) {
      throw conflict('空仓现场早于 120 秒等待期结束时间，请刷新后重试');
    }
    // 调仓发生在已有持仓上：要求两次实仓均精确等于调仓前账本持仓（零变化）且无挂单。
    requireOwned(book.state, account, now());
    return account.at;
  };
  const first = await verify();
  await pause(3000);
  const second = await verify();
  if (second - first < 3000 || rebalanceAbsentAfter(book.state) !== after || now() - sentAt > 86_400_000) {
    throw conflict('查无证据不完整或已变化');
  }
  const message = `已人工核实并归档未创建调仓委托 ${intent.text}，未补发。两次实仓复核 ${first} / ${second}`;
  return {
    message,
    change(s: Ledger) {
      const at = now();
      if (!(second <= at && at - second < 6000)) throw conflict('归档前第二次空仓读数已过期，请重新核对');
      if (s.binding?.uid !== binding.uid || s.rebalance?.pending?.intent.text !== intent.text
        || rebalanceAbsentAfter(s) !== after || at < after || at - sentAt > 86_400_000) {
        throw conflict('归档前出现新证据，须再次核实原号');
      }
      const reb = s.rebalance!;
      reb.pending = null;
      if (p.adlOrderId && s.adl?.incident) {
        delete s.adl.incident.currentBatchQty;
        Object.assign(s.adl.incident, { status: 'review', message: '保护单已查无归档，请人工核实持仓' });
      }
      reb.config = { ...reb.config, enabled: false };
      reb.lastResult = { at, status: 'failed', message, symbol: intent.symbol, auto: Boolean(p.auto) };
      if (!s.job?.pending && !s.job?.ioc && !s.job?.pendingHedge) s.inBatch = false;
      s.notice = message;
    },
  };
}

export async function verifyHandoffRebalanceConflict({ book, now, client, pause, conflictAccount }: Runtime, input: Record<string, unknown>) {
  const { binding } = book.state;
  const p = book.state.rebalance?.pending;
  const after = rebalanceConflictHandoffAfter(book.state);
  if (!binding || !p || after === null) {
    throw conflict('仅可在待核调仓委托处于冲突态且满 120 秒时执行冲突交接');
  }
  if (input.uid !== binding.uid || input.revision !== book.revision) {
    throw conflict('账户或任务状态已变化，请刷新后重新确认');
  }
  if (input.pendingText !== p.intent.text) {
    throw conflict('冲突委托原号不符或已变化，请刷新核对');
  }
  if (now() < after) {
    throw conflict('尚未过 120 秒冲突观察等待期，请稍后再交接');
  }
  if (book.state.job?.pending || book.state.job?.ioc) {
    throw conflict('存在未决委托，请先核对订单与持仓');
  }
  const expectedRevision = book.revision;
  const api = conflictAccount ? { account: conflictAccount } : client();
  const flatRead = async () => {
    const watch = watchRebalanceEvidence(book);
    const snapshot = await api.account(watch);
    if (snapshot.uid === binding.uid) rememberEvidence(watch, snapshot.openOrders);
    requireCurrent(snapshot, now());
    if (snapshot.uid !== binding.uid) throw conflict('账户身份不符');
    if (book.revision !== expectedRevision) throw conflict('核实期间委托或账本已变化，请重新核对');
    if (snapshot.at < after) throw conflict('空仓现场早于 120 秒等待期结束时间，请刷新后重试');
    if (!isFlat(snapshot.positions, snapshot.positionsBySymbol)) throw conflict('尚未核实全部合约已空仓');
    return { at: snapshot.at, version: snapshot.positionVersion, peers: JSON.stringify(snapshot.peerPositionsBySymbol) };
  };
  const { at: first, version, peers } = await flatRead();
  await pause(3000);
  const { at: second, version: nextVersion, peers: nextPeers } = await flatRead();
  if (peers !== nextPeers || (peers && version !== nextVersion)) throw conflict('核实期间委托或账本已变化，请重新核对');
  if (second - first < 3000) throw conflict('两次空仓现场间隔不足');
  const message = `已人工确认冲突调仓委托（${p.intent.text}）外部全平并交接，两次空仓复核 ${first} / ${second}`;
  return {
    message,
    change(s: Ledger) {
      const at = now();
      if (!(second <= at && at - second < 6000)) throw conflict('交接前第二次空仓读数已过期，请重新核对');
      if (book.revision !== expectedRevision || book.blocked || s.binding?.uid !== binding.uid
        || s.rebalance?.pending?.intent.text !== p.intent.text || rebalanceConflictHandoffAfter(s) !== after || at < after) {
        throw conflict('交接前状态或冲突证据已变化，请重新核对');
      }
      const reb = s.rebalance!;
      reb.pending = null;
      if (p.adlOrderId && s.adl?.incident) {
        delete s.adl.arm;
        delete s.adl.incident.currentBatchQty;
        Object.assign(s.adl.incident, { status: 'done', message: '已核实外部全平并交接' });
      } else {
        disarmAdl(s, '已核实外部全平并交接，自动只减已停用');
      }
      delete reb.authorization;
      reb.config = { ...reb.config, enabled: false };
      reb.lastResult = { at, status: 'failed', message, symbol: p.intent.symbol, auto: Boolean(p.auto) };
      delete s.dividendPosition;
      delete s.closeReview;
      s.owned = flat();
      s.ownedBySymbol = {};
      if (!s.job?.pending && !s.job?.ioc && !s.job?.pendingHedge) s.inBatch = false;
      if (s.job) {
        revokeJobResume(s);
        delete s.job.genericRepair;
        if (['running', 'paused', 'review'].includes(s.job.status)) {
          s.job.stopRequested = true;
          s.job.status = 'stopped';
          s.job.message = message;
          s.job.nextAt = null;
          s.job.updatedAt = at;
        }
      }
      s.notice = message;
    },
  };
}

function finalizePendingDraft(draft: Ledger, pending: RebalancePending, order: Order, now: number, auto: boolean, keepArmForAdl = false) {
  recordRebalanceCost(draft, order);
  const sym = pending.intent.symbol ?? '';
  const filled = new D(order.filled);
  if (filled.gt(0) && sym) {
    const delta = order.side === 'BUY' ? filled : filled.neg();
    const nextOwned = new D(pending.baseOwned).plus(delta);
    setOwnedSymbol(draft, sym, nextOwned.toFixed());
    recordJoblessExecution(draft, order);
  }
  const reb = draft.rebalance ?? emptyRebalanceState();
  reb.pending = null;
  if (!draft.job?.pending && !draft.job?.ioc && !draft.job?.pendingHedge) {
    draft.inBatch = false;
  }
  const full = filled.gte(pending.intent.qty);
  if (pending.adlOrderId) {
    const adl = draft.adl;
    if (!adl?.incident || adl.event?.id !== pending.adlOrderId || !pending.intent.reduceOnly) throw conflict('ADL 保护记录不符');
    const priorReduced = pending.adlBatch?.priorReduced ?? adl.reducedTotal ?? '0';
    const priorBatches = pending.adlBatch?.priorBatches ?? adl.batchesDone ?? 0;
    const totalReduced = new D(priorReduced).plus(order.filled).toFixed();
    const batches = priorBatches + 1;
    const armed = Boolean(adl.arm);
    const hasConcurrentAdl = adl.incident.message.includes('又发现 ADL') || adl.incident.stopReason === 'double-adl';
    const forbidden = order.rejectionCode === 'RISK_CHECK_MARKET_FORBIDDEN';
    const fatalReject = isFatalOrderRejection(order.rejection)
      || ((order.status === 'FAIL' || order.status === 'REJECT') && filled.isZero() && !order.rejection);
    const prevRec = adl.recovery;
    if (filled.gt(0)) {
      adl.fillAt = order.at;
      // Signed adverse cost over the accumulated best-price notional, once per settled batch.
      // A legacy batch without a reference makes the entire incident's metric unavailable.
      try {
        const best = new D(pending.adlBatch?.best ?? '0'), average = new D(order.average ?? '0');
        if (!best.isFinite() || !average.isFinite() || !best.gt(0) || !average.gt(0) ||
            adl.slippage === null || (!adl.slippage && new D(priorReduced).gt(0))) throw new Error();
        const reference = new D(adl.slippage?.reference ?? '0').plus(best.mul(filled));
        const adverse = order.side === 'BUY' ? average.minus(best) : best.minus(average);
        const cost = new D(adl.slippage?.cost ?? '0').plus(adverse.mul(filled));
        adl.slippage = { reference: reference.toFixed(), cost: cost.toFixed() };
        adl.incident.slippageBps = cost.mul(10_000).div(reference).toFixed(4);
      } catch {
        adl.slippage = null;
        delete adl.incident.slippageBps;
      }
    }
    adl.reducedTotal = totalReduced;
    adl.batchesDone = batches;
    adl.incident.reduced = totalReduced;
    adl.incident.batches = batches;
    delete adl.incident.currentBatchQty;
    const orderLabel = isMarketOrder(pending.intent) ? '市价保护单' : '保护限价单';
    if (forbidden || fatalReject) {
      adl.incident.status = 'review';
      adl.incident.stopReason = forbidden ? 'unsupported' : 'rejected';
      adl.incident.message = forbidden
        ? '当前合约或账户禁止该只减委托，已停批请人工核对'
        : `第 ${batches} 批${orderLabel}被拒绝（${order.rejection ?? order.status}），已停批请人工核对`;
      delete adl.incident.phase;
      delete adl.incident.nextRetryAt;
      delete adl.incident.lastRetryReason;
      delete adl.arm;
    } else if (keepArmForAdl && armed && !hasConcurrentAdl) {
      adl.incident.status = 'checking';
      delete adl.incident.stopReason;
      delete adl.incident.nextRetryAt;
      delete adl.incident.lastRetryReason;
      const usedTier = pending.adlBatch?.tier ?? prevRec?.currentTier ?? 1;
      const nextTier: 1 | 2 | 3 = full ? (usedTier === 3 ? 2 : 1) : usedTier;
      const rec = adl.recovery = {
        phase: 'waiting-lag' as const,
        totalRecoveries: prevRec?.totalRecoveries ?? 0,
        progressRecoveries: filled.gt(0) ? 0 : (prevRec?.progressRecoveries ?? 0),
        transientStreak: prevRec?.transientStreak ?? 0,
        lagStreak: prevRec?.lagStreak ?? 0,
        staleOpenStreak: prevRec?.staleOpenStreak ?? 0,
        zeroFillStreak: full ? 0 : prevRec?.zeroFillStreak ?? 0,
        partialStreak: full ? 0 : prevRec?.partialStreak ?? 0,
        currentTier: nextTier,
        restarts: prevRec?.restarts ?? 0,
        lastHeartbeatAt: now,
        postCheckRequired: true,
        lastOrderAt: order.at,
        ...(filled.gt(0) ? { lastFilledAt: order.at } : prevRec?.lastFilledAt !== undefined ? { lastFilledAt: prevRec.lastFilledAt } : {}),
        ...(filled.gt(0) && sym ? { lastBatchBaseOwned: pending.baseOwned, lastBatchTargetSymbol: sym } : {}),
        lastBatchOutcome: filled.isZero() ? 'zero' : !full ? 'partial' : 'full',
        lastBatchFilled: order.filled,
        ...(prevRec?.restartPendingVerify ? { restartPendingVerify: true } : {}),
      };
      adl.incident.phase = rec.phase;
      adl.incident.retryCount = rec.totalRecoveries;
      adl.incident.message = filled.isZero()
        ? `第 ${batches} 批${orderLabel}零成交已核清，正在复核双腿实仓后等待续减`
        : !full
          ? `第 ${batches} 批${orderLabel}部分成交（${order.filled}），正在复核双腿实仓后续减`
          : `第 ${batches} 批${orderLabel}已成交，正在复核双腿实仓`;
    } else {
      adl.incident.status = 'review';
      delete adl.incident.phase;
      delete adl.incident.nextRetryAt;
      delete adl.incident.lastRetryReason;
      if (filled.isZero() || !full) {
        adl.incident.stopReason = hasConcurrentAdl ? (adl.incident.stopReason ?? 'conflict') : 'partial';
        if (!hasConcurrentAdl) {
          adl.incident.message = filled.isZero()
            ? `本批${orderLabel}零成交，已停批，请人工处理剩余敞口`
            : `本批${orderLabel}部分成交，已停批，请人工处理剩余敞口`;
        }
      } else {
        if (!hasConcurrentAdl) {
          adl.incident.message = keepArmForAdl && !armed
            ? `第 ${batches} 批${orderLabel}已核清（授权已撤，不再自动续发），请核对双腿实仓与剩余敞口`
            : `第 ${batches} 批${orderLabel}已核清（不再自动续发），请核对双腿实仓与剩余敞口`;
        }
        adl.incident.stopReason = hasConcurrentAdl ? (adl.incident.stopReason ?? 'conflict') : (adl.incident.stopReason ?? 'manual-reconcile');
      }
      delete adl.arm;
    }
    reb.lastResult = { at: now, status: 'partial', message: adl.incident.message, orderId: order.id,
      symbol: sym, side: order.side, filledQty: order.filled };
    return;
  }
  if (filled.gt(0) && draft.adl?.arm && draft.adl.incident?.status === 'checking') {
    if (!draft.adl.recovery || pairKey(pending.pair) !== draft.adl.arm.pair) throw conflict('待核调仓与 ADL 授权组合不符');
    draft.adl.recovery.ordinaryFill = { symbol: sym, at: order.at };
  }
  const korea = koreaPair(pending.pair);
  const recheck = korea || !!pending.pair.navQtyRatio;
  if (korea && pending.nyDate && pending.intent.symbol === pending.pair.legB.symbol && !pending.intent.reduceOnly && filled.gt(0)) {
    const daily = reb.daily?.date === pending.nyDate ? reb.daily : { date: pending.nyDate, added: '0', attempts: 0 };
    daily.added = new D(daily.added).plus(filled.mul(pending.intent.price).mul(pending.usdtUsd ?? '1')).toFixed();
    reb.daily = daily;
  }
  const base = baseCoinOf(sym);
  const unit = base === 'KORU' || base === 'EWY' ? '股' : base ?? '标的单位';
  let msg = filled.isZero()
    ? `调仓委托 ${order.id} 未成交（${order.status}）`
    : `${full ? '委托已成交' : '调仓部分成交'}：${sym} ${order.side === 'BUY' ? '买入' : '卖出'} ${order.filled} ${unit}`;
  if (filled.isZero()) {
    if (auto && isFatalOrderRejection(order.rejection)) {
      reb.config = { ...reb.config, enabled: false };
      reb.cooldownUntil = now + REBALANCE_COOLDOWN_MS;
      msg = `自动调仓委托 ${order.id} 被拒绝（${order.rejection}），已自动暂停自动调仓`;
      draft.notice = msg;
    } else if (auto) {
      reb.consecutiveZeroFills += 1;
      const backoffMs = Math.min(30 * 60_000, REBALANCE_COOLDOWN_MS * (2 ** Math.min(5, reb.consecutiveZeroFills - 1)));
      reb.cooldownUntil = now + backoffMs;
      if (reb.consecutiveZeroFills >= MAX_CONSECUTIVE_ZERO_FILLS) {
        reb.config = { ...reb.config, enabled: false };
        msg = `连续 ${reb.consecutiveZeroFills} 次自动调仓未成交，已自动暂停自动调仓，请检查盘口流动性与滑点`;
        draft.notice = msg;
      }
    }
  } else if (auto) {
    reb.consecutiveZeroFills = 0;
    reb.cooldownUntil = null;
  }
  reb.lastResult = {
    at: now,
    status: filled.isZero() ? 'skipped' : full && !recheck ? 'aligned' : 'partial',
    message: msg,
    orderId: order.id,
    symbol: sym,
    side: order.side,
    filledQty: order.filled,
    auto,
  };
  if (auto && filled.gt(0)) {
    reb.lastAutoAt = now;
    if (reb.config.mode === 'close' && pending.nyDate && !recheck) reb.lastAutoNyDate = pending.nyDate;
    if (recheck || (!full && reb.config.mode === 'close')) reb.cooldownUntil = now + REBALANCE_COOLDOWN_MS;
  }
  draft.rebalance = reb;
}

export async function resolvePendingRebalance(
  runtime: Runtime,
  opts?: {
    keepArmForAdl?: boolean;
    onSettled?: (order: Order, at: number) => void;
    onVerified?: (order: Order, account: Account) => void;
  },
): Promise<string> {
  const { book, client, now, pause } = runtime;
  const initial = book.state.rebalance?.pending;
  if (!initial) return '无待核调仓委托';
  const watch = watchRebalanceEvidence(book);
  if (!watch || book.blocked) throw conflict('未决委托或账本已变化，请重新核对');
  const current = () => {
    const p = book.state.rebalance?.pending;
    if (book.blocked || book.state.binding?.uid !== watch.uid || p?.intent.text !== initial.intent.text) {
      throw conflict('未决委托或账本已变化，请重新核对');
    }
    return p;
  };
  if (initial.conflict) {
    throw conflict('调仓委托存在冲突证据，不能自动结清，请人工核对或在外部全平满 120 秒后交接');
  }
  const api = client();
  const settleTerminal = async (order: Order) => {
    rememberEvidence(watch, [order]);
    const validate = () => {
      const pending = current();
      try {
        validateRebalanceReport(pending, order);
      } catch (error) {
        watch.record([{ conflict: true }]);
        throw error;
      }
      return pending;
    };
    const { latest, beforeOwned, settledAt, revision } = await runtime.reads.settle(initial.intent.text, () => {
      const latest = validate();
      const beforeOwned = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
      const at = now();
      book.update(s => finalizePendingDraft(s, latest, order, at, Boolean(latest.auto), Boolean(opts?.keepArmForAdl)));
      return { latest, beforeOwned, settledAt: at, revision: book.revision };
    });
    opts?.onSettled?.(order, settledAt);
    if (latest.adlOrderId && opts?.keepArmForAdl && book.state.adl?.incident?.status === 'checking' && book.state.adl.arm) {
      return `已核清调仓委托 ${order.id}（成交 ${order.filled}），交由 ADL 复核实仓`;
    }
    const acc = await readAccountAfterGenericSettled(runtime, api, [{ order, settledAt }], beforeOwned);
    requireOwned(book.state, acc, now());
    let verified = book.revision === revision && !book.blocked;
    if (!latest.adlOrderId && (koreaPair(latest.pair) || latest.pair.navQtyRatio) && new D(order.filled).gt(0)) {
      const state = book.state;
      const flat = [latest.pair.legA, latest.pair.legB].every(leg => new D(ownedQtyFor(state, leg.symbol)).isZero());
      const m = flat ? undefined : await runtime.market.readPair?.(latest.pair, true);
      requireOwned(book.state, acc, now());
      const checked = m && computeRebalanceMetrics({ ...state, pair: latest.pair, account: acc, market: m,
        config: state.rebalance!.config, daily: state.rebalance!.daily, now: now() });
      const aligned = flat || checked?.ready && !checked.needsRebalance && !checked.blockedReason && !checked.cappedReason;
      verified = verified && book.revision === revision && !!aligned;
      book.update(s => {
        const reb = s.rebalance!;
        const result = reb.lastResult!;
        result.status = aligned ? 'aligned' : 'partial';
        result.message = (aligned ? '已进入调仓死区' : '未对齐') + ' · 成交 ' + order.filled + '/' + order.qty
          + ' 股 · 剩余偏差 ' + (flat ? '0' : checked?.deltaBUsd ?? '待核') + ' USD';
        if (aligned && latest.auto && latest.nyDate && reb.config.mode === 'close') reb.lastAutoNyDate = latest.nyDate;
      });
    }
    if (verified && !book.blocked) opts?.onVerified?.(order, acc);
    return `已核清调仓委托 ${order.id}（成交 ${order.filled}）`;
  };
  // L212: WS push may fast-settle ONLY on a single pre-REST check (reads === 0) with a
  // strictly verified, protocol-clean exact full fill for an already-bound ADL order on an
  // unbroken WS session. Once REST lookup begins (or any check fails), WS fast-settle is
  // permanently disabled in memory and persisted on the pending record.
  const WS_CLOCK_SKEW_MS = 1000;
  let wsUnsafe = Boolean(initial.wsUnsafe || initial.reads > 0);
  const markWsUnsafe = (): 'lookup' => {
    wsUnsafe = true;
    runtime.adlOrderPush?.markUnsafe(initial.intent.text);
    try {
      const live = book.state.rebalance?.pending;
      if (live && live.intent.text === initial.intent.text && !live.wsUnsafe) {
        book.update(s => {
          if (s.rebalance?.pending?.intent.text === initial.intent.text) s.rebalance.pending.wsUnsafe = true;
        });
      }
    } catch { /* In-memory wsUnsafe + adlOrderPush.markUnsafe still disable WS fast-settle across ticks. */ }
    return 'lookup';
  };
  const inspectWsPush = (): Order | 'lookup' | null => {
    const push = runtime.adlOrderPush;
    if (!opts?.keepArmForAdl || !push) return null;
    const cur = current();
    if (!cur.adlOrderId || cur.conflict || !cur.orderId) return null;
    const { rows, overflow } = push.take(cur.intent.text, cur.sentAt);
    if (wsUnsafe || cur.wsUnsafe || cur.reads > 0 || overflow || cur.orderRegressed) return markWsUnsafe();
    if (!rows.length) return null;
    const tNow = now();
    let verifiedFull: Order | null = null;
    let sawUnsafe = false;
    let maxNonTermAt = -Infinity;
    let maxNonTermFilled = new D(0);
    for (const row of rows) {
      try {
        const parsed = pushedOrder(row, watch);
        if (!cleanMakerReport(parsed) || parsed.id !== cur.orderId ||
            parsed.at < cur.sentAt - WS_CLOCK_SKEW_MS || parsed.at > tNow + WS_CLOCK_SKEW_MS) {
          sawUnsafe = true;
          break;
        }
        if (parsed.terminal) {
          if (parsed.status === 'FILLED' && new D(parsed.filled).eq(cur.intent.qty)) {
            if (verifiedFull) {
              const sameFull = verifiedFull.id === parsed.id && verifiedFull.at === parsed.at &&
                verifiedFull.price === parsed.price && new D(verifiedFull.filled).eq(parsed.filled) &&
                !(verifiedFull.executedAmount && parsed.executedAmount && verifiedFull.executedAmount !== parsed.executedAmount) &&
                ((verifiedFull.average === null && parsed.average === null) ||
                  (verifiedFull.average !== null && parsed.average !== null && (new D(verifiedFull.average).eq(parsed.average) ||
                    sameFillAverage(cur.intent, verifiedFull, parsed))));
              if (!sameFull) {
                sawUnsafe = true;
                break;
              }
            } else {
              verifiedFull = parsed;
            }
          } else {
            sawUnsafe = true;
            break;
          }
        } else {
          if (verifiedFull) {
            sawUnsafe = true;
            break;
          }
          const fill = new D(parsed.filled);
          if (maxNonTermAt > -Infinity && (
            (parsed.at > maxNonTermAt && fill.lt(maxNonTermFilled)) ||
            (parsed.at < maxNonTermAt && fill.gt(maxNonTermFilled))
          )) {
            sawUnsafe = true;
            break;
          }
          if (parsed.at > maxNonTermAt || (parsed.at === maxNonTermAt && fill.gt(maxNonTermFilled))) {
            maxNonTermAt = parsed.at;
            maxNonTermFilled = fill;
          }
        }
      } catch {
        sawUnsafe = true;
        break;
      }
    }
    if (sawUnsafe) return markWsUnsafe();
    if (!verifiedFull) return null;
    const latest = current();
    if (latest.conflict || latest.orderRegressed || latest.wsUnsafe || verifiedFull.at < maxNonTermAt ||
        verifiedFull.at < (latest.orderUpdateAt ?? 0)) {
      return markWsUnsafe();
    }
    if (latest.orderRowAt === verifiedFull.at && latest.orderFill !== undefined &&
        new D(latest.orderFill).eq(verifiedFull.filled) && latest.orderAvg != null &&
        verifiedFull.average !== null && !new D(verifiedFull.average).eq(latest.orderAvg)) {
      return markWsUnsafe();
    }
    return verifiedFull;
  };
  if (opts?.keepArmForAdl && runtime.adlOrderPush) {
    let wsRes = inspectWsPush();
    if (wsRes && wsRes !== 'lookup') return settleTerminal(wsRes);
    if (!wsUnsafe && wsRes !== 'lookup' && runtime.adlOrderPush.live() && current().orderId) {
      await runtime.adlOrderPush.wait(initial.intent.text, 40);
      wsRes = inspectWsPush();
      if (wsRes && wsRes !== 'lookup') return settleTerminal(wsRes);
    }
    markWsUnsafe();
  }
  const ladder = opts?.keepArmForAdl ? [0, 60, 150, 300] : [0, 250, 500];
  let sawNonTerminal = false;
  for (let i = 0; i < ladder.length; i++) {
    const waitMs = ladder[i]!;
    if (waitMs > 0) await pause(waitMs);
    const cur = current();
    if (cur.conflict) {
      throw conflict('调仓委托存在冲突证据，不能自动结清，请人工核对或在外部全平满 120 秒后交接');
    }
    const order = await api.lookup(cur.intent, cur.orderId, watch).catch(error => {
      if (error instanceof OrderEvidence && !error.unrelated) {
        current();
        book.update(s => {
          if (s.rebalance?.pending) {
            s.rebalance.pending.conflict = true;
            s.rebalance.pending.evidenceSeen = true;
            s.rebalance.pending.updatedAt = now();
          }
        });
      }
      throw error;
    });
    if (!order) continue;
    if (order.terminal) {
      return settleTerminal(order);
    }
    rememberEvidence(watch, [order]);
    // The shared watch already saved the non-terminal progress. Never count it as an interrupted read.
    const pending = current();
    try {
      validateRebalanceReport(pending, order);
      sawNonTerminal = true;
    } catch (error) {
      watch.record([{ conflict: true }]);
      throw error;
    }
  }
  // A textless candidate is never proof of a fill or of absence. Give the exact lookup
  // time to bind before requiring a separate, manual two-snapshot flat handoff.
  if (!sawNonTerminal && hasRebalanceEvidence(current()) && now() >= initial.sentAt + REBALANCE_SETTLEMENT_DELAY_MS) {
    await runtime.reads.settle(initial.intent.text, () => {
      if (hasRebalanceEvidence(current()) && !current().conflict) watch.record([{ conflict: true }]);
    });
    if (current().conflict) {
      throw conflict('调仓委托存在冲突证据，不能自动结清，请人工核对或在外部全平满 120 秒后交接');
    }
  }
  throw conflict('调仓委托结果未确认，请按原编号核对，未重发');
}

export interface VerifiedRebalance { message: string; pairKey: string; orderIds: string[] }

// 新开或清零一腿会改变整户摘要。数量已由 requireOwned 核实，仍须逐腿比对原仓和共享份额的身份。
function verifiedSlicePositions(pair: PairConfig, before: Account, after: Account, order: Order) {
  const valid = (row: [string, string], at: number) =>
    /^[1-9]\d{0,39}$/.test(row[0]) && /^[1-9]\d{12}$/.test(row[1]) && Number(row[1]) <= at + 1000;
  return [pair.legA, pair.legB].every(({ symbol }) => {
    const prior = positionIdentityFor(before, symbol), current = positionIdentityFor(after, symbol);
    if (prior === undefined || current === undefined || (prior && !valid(prior, before.at)) ||
        (current && !valid(current, after.at))) return false;
    if (prior && current) return prior[0] === current[0] && prior[1] === current[1];
    if (prior === current) return true;
    if (symbol !== intentSymbol(order)) return false;
    return current
      ? !order.reduceOnly && new D(accountPosFor(after, symbol)).abs().eq(order.filled) && Number(current[1]) <= order.at
      : order.reduceOnly && new D(accountPosFor(before, symbol)).abs().eq(order.filled);
  });
}

export async function executeRebalance(
  runtime: Runtime,
  pair: PairConfig,
  opts: {
    auto?: boolean;
    preview?: RebalanceMetrics;
    positionVersion?: string;
    onDispatched?: () => void;
    assertCanSend?: () => void;
    checkL205?: (notionalUsd: number | null, reserve: boolean, pair: PairConfig, singleMargin?: string) => (() => void) | void;
  } = {},
): Promise<string | VerifiedRebalance> {
  const { book, market, client, now } = runtime;
  if (book.state.rebalance?.pending || book.state.inBatch || book.state.job?.pending || book.state.job?.ioc) {
    throw conflict('存在在途任务或未决委托，暂不执行调仓');
  }
  requireTradingPair(pair);
  const auto = Boolean(opts.auto);
  const preview = opts.preview;
  const start = book.state;
  const close = auto && !koreaPair(pair) && !pair.navQtyRatio && start.rebalance?.config.mode === 'close';
  const day = close ? nyseMarketCloseInfo(now()).nyDate : null;
  const rest = day && hasCloseRemainder(book, pair, day, now()) ? closeRemainders.get(book) : undefined;
  if (close && (start.rebalance?.lastAutoNyDate === day && !rest || (start.rebalance?.cooldownUntil ?? 0) > now())) {
    return '本轮收盘调仓已结束或尚在冷却';
  }
  const ceiling = preview ?? rest?.ceiling;
  if (preview) {
    if (!preview.ready || !preview.needsRebalance || !preview.orderQty || !preview.limitPrice
        || !preview.targetSymbol || !preview.orderSide || !preview.targetLeg || preview.action === 'none') {
      throw conflict('调仓预览已失效，请重新预览');
    }
    if (!preview.reduceOnly && book.state.leverage) {
      throw conflict('杠杆变更结果待核对，暂不能开仓');
    }
  }
  const api = client();
  const readPairMarket = () => market.readPair ? market.readPair(pair, true) : market.read(pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true);
  let lastMessage = '当前无需调仓';
  const verifiedIds: string[] = [];
  let anySent = false;
  let previewRemainingQty = ceiling?.orderQty ? new D(ceiling.orderQty) : null;

  for (let sliceIdx = 0; sliceIdx < MAX_REBALANCE_SLICES; sliceIdx++) {
    // P2-26: 每片循环内重读最新调仓配置，自动调仓中途停用立即停止续片
    const currentReb = book.state.rebalance ?? emptyRebalanceState();
    if (auto && !currentReb.config.enabled) break;
    if (previewRemainingQty && previewRemainingQty.lte(0)) break;

    let freshMarket: Market, account: Account;
    try {
      [freshMarket, account] = await Promise.all([readPairMarket(), api.account()]);
    } catch (error) {
      // 行情先失败时账户可能仍在途，后失败也可能遮掉已返回的换仓证据。仅撤销本次续片额度。
      if (rest && closeRemainders.get(book) === rest) closeRemainders.delete(book);
      throw error;
    }
    if (rest) observeClosePositions(book, account);
    requireCurrent(account, now());
    requireOwned(book.state, account, now());
    if (preview && rebalancePositionVersion(account, pair) !== opts.positionVersion) {
      throw conflict('调仓预览已失效，请重新预览');
    }
    // 配比依赖两腿标记价，非下单腿可以没有深度，但不能借用已切换的原生合约。
    const requireCurrentMarks = () => {
      if (market.isMarkCurrent?.(freshMarket.gate) === false || market.isMarkCurrent?.(freshMarket.short) === false) {
        throw conflict('调仓预览已失效，请重新预览');
      }
    };
    requireCurrentMarks();
    const metrics = computeRebalanceMetrics({
      pair,
      owned: book.state.owned,
      ownedBySymbol: book.state.ownedBySymbol,
      account,
      market: freshMarket,
      config: currentReb.config, daily: currentReb.daily, repair: preview?.repair,
      now: now(),
    });
    if (auto && koreaPair(pair) && currentReb.config.mode === 'close' && !metrics.inCloseWindow) break;
    if (close && (day !== metrics.nyDate || !metrics.inCloseWindow ||
        (rest && !hasCloseRemainder(book, pair, metrics.nyDate, now(), metrics)))) break;
    if (!metrics.ready || !metrics.needsRebalance || !metrics.orderQty || !metrics.targetSymbol || !metrics.orderSide || !metrics.limitPrice || !metrics.targetLeg || metrics.action === 'none') {
      if (sliceIdx === 0) {
        const msg = metrics.blockedReason ?? metrics.cappedReason ?? '偏离度在死区内，无需调仓';
        if (preview) throw conflict(msg);
        if (auto && metrics.cappedByRisk) {
          book.update(s => {
            const reb = s.rebalance ?? emptyRebalanceState();
            reb.lastResult = { at: now(), status: 'capped', message: msg, auto: true };
            s.rebalance = reb;
          });
        }
        return msg;
      }
      break;
    }

    if (!metrics.reduceOnly && book.state.leverage) {
      if (sliceIdx === 0) throw conflict('杠杆变更结果待核对，暂不能开仓');
      break;
    }

    // P0-6: 手动调仓确认强校验与预览一致性（方向/动作/目标腿/合约/只减一致、限价只收紧不放松、总量不超预览）
    const targetQuote = metrics.targetLeg === 'legA' ? freshMarket.gate : freshMarket.short;
    let orderQtyStr = metrics.orderQty;
    let limitPriceStr = metrics.limitPrice;
    if (ceiling) {
      if (metrics.action !== ceiling.action
        || metrics.targetLeg !== ceiling.targetLeg
        || metrics.targetSymbol !== ceiling.targetSymbol
        || metrics.orderSide !== ceiling.orderSide
        || metrics.reduceOnly !== ceiling.reduceOnly) {
        if (sliceIdx === 0) throw conflict('调仓方向、合约或只减属性已变化，请重新预览');
        break;
      }
      const targetRule = targetQuote.rule;
      if (!targetRule) {
        if (sliceIdx === 0) throw conflict('合约规则缺失，请重新预览');
        break;
      }
      const tightenedLimit = metrics.orderSide === 'BUY'
        ? D.min(ceiling.limitPrice!, metrics.limitPrice)
        : D.max(ceiling.limitPrice!, metrics.limitPrice);
      const cappedQty = D.min(new D(metrics.orderQty), previewRemainingQty!);
      const alignedQty = down(cappedQty, targetRule.step);
      const minPx = metrics.orderSide === 'BUY' && targetQuote.ask ? D.min(tightenedLimit, new D(targetQuote.ask)) : tightenedLimit;
      const minReq = !metrics.reduceOnly && targetRule.minNotional !== null
        ? D.max(targetRule.min, new D(targetRule.minNotional).div(minPx))
        : new D(targetRule.min);
      if (alignedQty.lt(minReq)) {
        if (sliceIdx === 0) throw conflict('调仓预览已失效，请重新预览');
        break;
      }
      const depthCheck = checkBookDepthWithinLimit(targetQuote, alignedQty, metrics.orderSide, tightenedLimit);
      if (!depthCheck.ok) {
        if (sliceIdx === 0) throw conflict('最新盘口已超出调仓预览保护价，请重新预览');
        break;
      }
      orderQtyStr = alignedQty.toFixed();
      limitPriceStr = tightenedLimit.toFixed();
    }

    const issue = limitOrderIssue(targetQuote, orderQtyStr, limitPriceStr, metrics.reduceOnly, metrics.orderSide);
    if (issue) throw conflict(issue);
    if (!metrics.reduceOnly) {
      const risk = addRisk({ pair, owned: book.state.owned, ownedBySymbol: book.state.ownedBySymbol,
        account, market: freshMarket, config: currentReb.config, daily: currentReb.daily, now: now() }, targetQuote,
        new D(orderQtyStr), new D(limitPriceStr), new D(ownedQtyFor(book.state, metrics.targetSymbol)).abs(),
        metrics.orderSide, koreaPair(pair) && metrics.targetLeg === 'legB');
      if (risk) throw conflict(risk);
    }
    let releaseQuota: (() => void) | void = undefined;
    if (!metrics.reduceOnly && opts.checkL205) {
      const targetMark = targetQuote.mark;
      const targetFx = fxRateForCoin(quoteCoinOf(metrics.targetSymbol), account.assetPrices);
      const worstUnit = targetMark ? D.max(targetMark, limitPriceStr, targetQuote.bid ?? 0) : null;
      const estUsd = worstUnit && targetFx
        ? Number(new D(orderQtyStr).times(worstUnit).times(targetFx).toFixed(2, D.ROUND_CEIL))
        : (metrics.estimatedNotionalUsd ? Number(metrics.estimatedNotionalUsd) : null);
      const lev = accountLevFor(account, metrics.targetSymbol);
      const tiers = accountRisksFor(account, metrics.targetSymbol) ?? targetQuote.rule?.tiers;
      const needed = targetMark && targetFx && lev && tiers
        ? requiredMarginForGenericLeg({
            side: metrics.orderSide,
            markUsd: new D(targetMark).mul(targetFx),
            limitUsd: new D(limitPriceStr).mul(targetFx),
            shares: new D(orderQtyStr),
            held: riskHeld(account, metrics.targetSymbol, new D(ownedQtyFor(book.state, metrics.targetSymbol)).abs()),
            leverage: new D(lev),
            tiers,
            feeBps: '10',
          })
        : null;
      const notional = estUsd !== null && Number.isFinite(estUsd) && estUsd > 0 ? estUsd : null;
      const singleMargin = needed ? needed.toFixed() : (notional !== null ? String(notional) : undefined);
      releaseQuota = opts.checkL205(notional, true, pair, singleMargin);
    }

    const targetLegSpec = metrics.targetLeg === 'legA' ? pair.legA : pair.legB;
    const intent: Intent = {
      venue: targetLegSpec.venue,
      symbol: metrics.targetSymbol,
      fillTick: targetQuote.rule?.tick,
      side: metrics.orderSide,
      qty: orderQtyStr,
      price: limitPriceStr,
      reduceOnly: metrics.reduceOnly,
      orderType: 'LIMIT',
      tif: 'IOC',
      text: `cx-reb-${randomUUID()}`,
    };
    const pending: RebalancePending = {
      intent,
      pair,
      targetLeg: metrics.targetLeg,
      reason: metrics.cappedReason ?? `对齐目标配比（偏离 ${metrics.driftPct}%）`,
      sentAt: now(),
      orderId: null,
      filled: '0',
      updatedAt: now(),
      orderUpdateAt: 0,
      evidenceSeen: false,
      positive: false,
      conflict: false,
      reads: 0,
      baseOwned: ownedQtyFor(book.state, metrics.targetSymbol),
      ...(koreaPair(pair) ? (() => {
        const fx = fxRateForCoin(quoteCoinOf(metrics.targetSymbol!), account.assetPrices);
        return fx ? { usdtUsd: fx } : {};
      })() : {}),
      action: metrics.action,
      nyDate: metrics.nyDate,
      auto,
    };

    const resolveManualSlice = async (ack?: string) => {
      const finalSlice = previewRemainingQty?.eq(intent.qty);
      const message = await resolvePendingRebalance(runtime, {
        onVerified(order, after) {
          const reb = book.state.rebalance, result = reb?.lastResult;
          // 只累计这次调用中逐片回读且核过实仓的原号。lastResult 单独不能证明核仓或前后切片成功。
          if (verifiedIds.length !== sliceIdx || !order.id || verifiedIds.includes(order.id) || order.text !== intent.text ||
              (ack !== undefined && order.id !== ack) || order.status !== 'FILLED' || !new D(order.filled).eq(intent.qty) ||
              result?.status !== 'aligned' || result.auto !== false || result.orderId !== order.id || result.symbol !== intent.symbol ||
              result.filledQty !== order.filled || reb?.pending || book.state.bindingVersion !== start.bindingVersion ||
              !verifiedSlicePositions(pair, account, after, order)) return;
          // 通用组合的 aligned 仅代表本片满成。用核仓后的归属和本片行情确认没有因限额等原因留下偏离。
          if (finalSlice && !koreaPair(pair) && !pair.navQtyRatio) {
            const checked = computeRebalanceMetrics({ ...book.state, pair, account: after, market: freshMarket,
              config: currentReb.config, daily: currentReb.daily, now: now() });
            if (!checked.ready || checked.needsRebalance || checked.blockedReason || checked.cappedReason) return;
          }
          verifiedIds.push(order.id);
        },
      });
      return finalSlice && verifiedIds.length === sliceIdx + 1
        ? { message, pairKey: pairKey(pair), orderIds: verifiedIds }
        : message;
    };

    const positions = close && closePositions(account, pair);
    // 正常回执和回执丢失均须在本次调用内按原号核清并重读实仓。后台核清没有此回调。
    const resolveSlice = (ack?: string) => preview && !auto ? resolveManualSlice(ack) : resolvePendingRebalance(runtime, !positions ? undefined : {
      onVerified(order, after) {
        const reb = book.state.rebalance, result = reb?.lastResult;
        const slices = (rest?.slices ?? 0) + 1;
        if (order.text !== intent.text || !order.id || (ack !== undefined && ack !== order.id) ||
            !result?.auto || result.status !== 'partial' || result.orderId !== order.id || result.filledQty !== order.filled ||
            slices >= MAX_REBALANCE_SLICES || !new D(order.filled).gt(0) || !new D(order.filled).lt(orderQtyStr) ||
            !reb?.config.enabled || reb.config.mode !== 'close' || reb.authorization !== pairKey(pair) ||
            book.state.bindingVersion !== start.bindingVersion || book.state.job?.id !== start.job?.id ||
            runtime.stopping() || closePositions(after, pair) !== positions) return;
        closeRemainders.set(book, { revision: book.revision, binding: start.bindingVersion, job: start.job?.id,
          orderId: order.id, slices, positions,
          ceiling: { ...metrics, orderQty: new D(orderQtyStr).minus(order.filled).toFixed(), limitPrice: limitPriceStr } });
      },
    });
    let acknowledged = false;
    // 通道可能重包临发异常。此标记只属于本张意图，仍须核实未发和全部反证。
    let expiredBeforeSend = false;
    try {
      opts.assertCanSend?.();
      if (!metrics.reduceOnly && book.state.leverage) {
        throw conflict('杠杆变更结果待核对，暂不能开仓');
      }
      // P0-7 / P2-28: 先校验连接与构造客户端再落盘 rebalance.pending，防凭据/锁失效误留未发单
      const checkDispatch = () => {
        opts.assertCanSend?.();
        const at = now();
        if (close && (book.state.bindingVersion !== start.bindingVersion || book.state.job?.id !== start.job?.id ||
            book.state.rebalance?.authorization !== currentReb.authorization || book.state.rebalance?.config.mode !== 'close' ||
            !closeWindow(pair, currentReb.config, at) || day !== nyseMarketCloseInfo(at).nyDate)) {
          throw conflict('收盘调仓授权或时段已变化');
        }
        const { gate, short } = freshMarket;
        const target = metrics.targetLeg === 'legA' ? gate : short;
        const clocks: [number, number][] = [[gate.markAt, 12_000], [short.markAt, 12_000],
          [target.ruleAt, 30_000], [target.at, 6000]];
        if (!metrics.reduceOnly) clocks.push([target.capacityAt, 6000]);
        if (gate.symbol !== pair.legA.symbol || short.symbol !== pair.legB.symbol ||
            gate.venue !== pair.legA.venue || short.venue !== pair.legB.venue ||
            Math.abs(gate.markAt - short.markAt) > 2000 || !gate.mark || !short.mark ||
            !target.rule || (!metrics.reduceOnly && target.capacityError) ||
            clocks.some(([time]) => !Number.isSafeInteger(time) || time <= 0 || time > at + 1000)) {
          throw conflict('调仓数据过期或已离开交易窗口');
        }
        if (koreaPair(pair)) {
          const session = nyseMarketCloseInfo(at);
          if ((!metrics.reduceOnly && currentReb.config.maxCarryBps != null && at >= fundingDeadline(freshMarket))
            || session.nyDate !== metrics.nyDate || (auto && currentReb.config.mode === 'close' &&
            (!session.closeUtcMs || at > session.closeUtcMs - currentReb.config.windowEndBeforeCloseMin * 60000))
            || (currentReb.config.regularOnly && preview?.repair !== 'reduce' && koreaSession(at) !== '常规交易')) throw conflict('调仓数据过期或已离开交易窗口');
        }
        let expired = false;
        for (const quote of [gate, short]) if (market.isMarkCurrent?.(quote) === false) {
          if (!market.isQuoteExpired?.(quote, true)) throw conflict('调仓预览已失效，请重新预览');
          expired = true;
        }
        if (market.isBookCurrent?.(target) === false) {
          if (!market.isQuoteExpired?.(target, false)) throw conflict('最新盘口已超出调仓预览保护价，请重新预览');
          expired = true;
        }
        if (!metrics.reduceOnly && book.state.leverage) {
          throw conflict('杠杆变更结果待核对，暂不能开仓');
        }
        const live = book.state.rebalance?.pending;
        if (runtime.stopping() || book.blocked || live?.intent.text !== intent.text || live.evidenceSeen || live.conflict ||
            book.state.bindingVersion !== start.bindingVersion || book.state.binding?.uid !== account.uid) {
          throw conflict('调仓状态已变化或服务正在停止，拒绝发单');
        }
        if (expired || clocks.some(([time, ttl]) => at >= time + ttl) ||
            (Number.isSafeInteger(account.at) && account.at > 0 && at >= account.at + 6000)) {
          expiredBeforeSend = true;
          throw conflict('调仓数据过期或已离开交易窗口');
        }
        requireOwned(book.state, account, at);
      };
      const beforeSend = () => {
        try { checkDispatch(); }
        catch (error) {
          throw new OrderRejected(error instanceof ContractError ? error.message : 'CrossEx 发送前检查未通过，请求未发出');
        }
      };
      const placeApi = client(beforeSend);
      if (rest && !hasCloseRemainder(book, pair, metrics.nyDate, now(), metrics)) throw conflict('收盘调仓余量已变化');
      if (auto && sliceIdx > 0 && anySent) {
        const curDaily = book.state.rebalance?.daily;
        if (curDaily?.date === metrics.nyDate && curDaily.attempts >= 48) break;
      }
      book.update(s => {
        const reb = s.rebalance ?? emptyRebalanceState();
        if (auto) {
          const daily = reb.daily?.date === metrics.nyDate ? reb.daily : { date: metrics.nyDate, added: '0', attempts: 0 };
          if (daily.attempts >= 48) throw conflict('今日调仓尝试已达上限');
          daily.attempts++;
          reb.daily = daily;
        }
        reb.pending = pending;
        s.rebalance = reb;
        s.inBatch = true;
      });
      closeRemainders.delete(book);
      anySent = sliceIdx > 0;

      const watch = watchRebalanceEvidence(book)!;
      // Check immediately after the durable write, and again at the transport boundary.
      beforeSend();
      const orderId = await placeApi.place(intent, watch);
      acknowledged = true;
      anySent = true;
      opts.onDispatched?.();
      watch.record([{ orderId }]);
      const result = await resolveSlice(orderId);
      if (typeof result !== 'string') return result;
      lastMessage = result;
      const filledThisSlice = book.state.rebalance?.lastResult?.filledQty;
      if (previewRemainingQty && filledThisSlice) {
        previewRemainingQty = D.max(0, previewRemainingQty.minus(filledThisSlice));
      }
    } catch (error) {
      if (acknowledged || book.blocked || book.state.rebalance?.pending?.intent.text !== intent.text) throw error;
      if (error instanceof OrderRejected) {
        await runtime.reads.settle(intent.text, () => {
          const curPending = book.state.rebalance?.pending;
          if (curPending?.intent.text !== intent.text) throw conflict('调仓状态已变化或服务正在停止，拒绝发单');
          if (hasRebalanceEvidence(curPending)) {
            const hasDirectEvidence = Boolean(
              curPending.evidenceSeen || curPending.orderId || curPending.positive || curPending.filled !== '0',
            );
            if (hasDirectEvidence && !curPending.conflict) {
              watchRebalanceEvidence(book)?.record([{ conflict: true }]);
            }
            throw conflict('委托拒绝与已见证据不符，保留原号');
          }
          book.update(s => {
            const reb = s.rebalance!;
            reb.pending = null;
            if (!s.job?.pending && !s.job?.ioc && !s.job?.pendingHedge) s.inBatch = false;
            const at = now();
            let stopMsg: string | undefined;
            if (auto) {
              if (expiredBeforeSend) {
                reb.cooldownUntil = at + REBALANCE_COOLDOWN_MS;
                stopMsg = '自动调仓发送前账户或行情已过期，委托未发出（' + intent.text + '），冷却后重新核对账户和行情';
              } else if (error.fatal) {
                reb.config = { ...reb.config, enabled: false };
                reb.cooldownUntil = at + REBALANCE_COOLDOWN_MS;
                stopMsg = '自动调仓委托未发出或被拒绝（' + intent.text + '）' + error.message + '，已自动暂停自动调仓';
                s.notice = stopMsg;
              } else {
                reb.consecutiveZeroFills += 1;
                const backoffMs = Math.min(30 * 60_000, REBALANCE_COOLDOWN_MS * (2 ** Math.min(5, reb.consecutiveZeroFills - 1)));
                reb.cooldownUntil = at + backoffMs;
                if (reb.consecutiveZeroFills >= MAX_CONSECUTIVE_ZERO_FILLS) {
                  reb.config = { ...reb.config, enabled: false };
                  stopMsg = `连续 ${reb.consecutiveZeroFills} 次自动调仓未成交，已自动暂停自动调仓，请检查盘口流动性与滑点`;
                  s.notice = stopMsg;
                }
              }
            } else {
              reb.cooldownUntil = at + REBALANCE_COOLDOWN_MS;
            }
            if (sliceIdx > 0 && anySent && reb.lastResult) {
              reb.lastResult = {
                ...reb.lastResult,
                at,
                status: 'partial',
                message: stopMsg ? `${reb.lastResult.message}；${stopMsg}` : `${reb.lastResult.message}；后续切片被拒绝：${error.message}`,
              };
            } else {
              reb.lastResult = {
                at,
                status: 'failed',
                message: stopMsg ?? ('调仓委托未发出或被拒绝（' + intent.text + '）' + error.message),
                symbol: metrics.targetSymbol!,
                auto,
              };
            }
          });
        });
        if (sliceIdx > 0 && anySent) {
          return `${lastMessage}；后续切片被拒绝：${error.message}`;
        }
        throw conflict(auto && expiredBeforeSend ? '自动调仓发送前账户或行情已过期，委托未发出' : error.message);
      }
      opts.onDispatched?.();
      if (error instanceof OrderEvidence && !error.unrelated) {
        book.update(s => {
          if (s.rebalance?.pending) {
            s.rebalance.pending.conflict = true;
            s.rebalance.pending.evidenceSeen = true;
            s.rebalance.pending.updatedAt = now();
          }
        });
      }
      return await resolveSlice();
    } finally {
      if (releaseQuota && !book.state.rebalance?.pending) {
        try { releaseQuota(); } catch { /* best effort */ }
        releaseQuota = undefined;
      }
    }

    const afterResult = book.state.rebalance?.lastResult;
    if (close || koreaPair(pair) || pair.navQtyRatio || !afterResult || afterResult.status === 'skipped' || afterResult.status === 'partial') break;
    if (runtime.stopping()) break;
  }
  return lastMessage;
}
