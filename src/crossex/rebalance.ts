// CrossEx 精简自动调仓引擎（提炼自 exdiv-arb EWY-KORU 思路，直接内嵌 CrossEx 页面与执行器）。
// 安全边界：独立 cx-reb- 前缀、发单前落盘意图与 inBatch 互斥、避开单腿杠杆降档红线、未知结果只按原号核对禁盲重发。
import { randomUUID } from 'node:crypto';
import type Decimal from '../vendor/decimal.mjs';
import { ContractError } from '../contracts.ts';
import { nyseMarketCloseInfo } from '../market/nyse-calendar.ts';
import { OrderEvidence, OrderRejected } from './client.ts';
import type { Runtime } from './execution.ts';
import { pickTierForNotional } from './generic-exec.ts';
import { D, matchedPairPositions, requireCurrent, requireOwned } from './guards.ts';
import { conflict, type Ledger } from './ledger.ts';
import type { Market, Tier } from './market.ts';
import {
  accountLevFor,
  accountMaxLevFor,
  accountRisksFor,
  closeOrderSide,
  DEFAULT_REBALANCE_CONFIG,
  fxRateForCoin,
  openOrderSide,
  ownedQtyFor,
  ownedSymbolMap,
  quoteCoinOf,
  REBALANCE_LIMITS,
  setOwnedSymbol,
} from './pair.ts';
export { DEFAULT_REBALANCE_CONFIG, REBALANCE_LIMITS };
import type {
  Account,
  Intent,
  Order,
  PairConfig,
  RebalanceConfig,
  RebalanceMetrics,
  RebalancePending,
  RebalanceState,
  RebalanceStatusView,
} from './types.ts';

const down = (v: Decimal, step: string) => v.div(step).floor().times(step);
const up = (v: Decimal, step: string) => v.div(step).ceil().times(step);
const stale = (at: number, now: number, ttl: number) =>
  !Number.isSafeInteger(at) || at <= 0 || at > now + 1000 || now >= at + ttl;
const TIER_SAFETY_BUFFER = new D('0.98');
const MAX_REBALANCE_SLICES = 5;
const REBALANCE_COOLDOWN_MS = 60_000;

export const emptyRebalanceState = (): RebalanceState => ({
  config: { ...DEFAULT_REBALANCE_CONFIG },
  lastAutoNyDate: null,
  lastAutoAt: null,
  lastResult: null,
  pending: null,
  cooldownUntil: null,
  consecutiveZeroFills: 0,
});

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
  if (positionMaxLeverage !== undefined && positionMaxLeverage !== null) {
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
  pair: PairConfig;
  owned: Readonly<Ledger['owned']>;
  ownedBySymbol?: Readonly<Record<string, string>>;
  account: Account | null;
  market: Market | null;
  config: RebalanceConfig;
  now: number;
}

export function computeRebalanceMetrics(input: ComputeRebalanceInput): RebalanceMetrics {
  const { pair, owned, ownedBySymbol, account, market, config, now } = input;
  const closeInfo = nyseMarketCloseInfo(now);
  const inCloseWindow = closeInfo.isTradingDay && closeInfo.closeUtcMs !== null
    && now >= closeInfo.closeUtcMs - config.windowStartBeforeCloseMin * 60_000
    && now <= closeInfo.closeUtcMs - config.windowEndBeforeCloseMin * 60_000;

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

  const absA = new D(legAQty).abs();
  const absB = new D(legBQty).abs();
  if (absA.isZero() || absB.isZero()) {
    return { ...base, blockedReason: absA.isZero() && absB.isZero() ? '当前组合空仓' : '单腿持仓残缺，请先使用一键平衡处理残腿' };
  }
  if (!matchedPairPositions(map, pair, { allowRatioDrift: true })) {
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
  const targetBNotional = pair.ratioMode === 'qty'
    ? absA.times(pair.ratio).times(markB).times(fxB)
    : legANotional.times(pair.ratio);
  const deltaB = targetBNotional.minus(legBNotional);
  const driftPct = targetBNotional.gt(0) ? deltaB.div(targetBNotional).times(100) : new D(0);
  const currentRatio = legANotional.gt(0) ? legBNotional.div(legANotional) : new D(0);

  const levB = account ? accountLevFor(account, pair.legB.symbol) : undefined;
  const tiersB = (account ? accountRisksFor(account, pair.legB.symbol) : undefined) ?? market.short.rule?.tiers;
  const posMaxB = account ? accountMaxLevFor(account, pair.legB.symbol) : undefined;
  const tierCap = computeSafeTierCapUsd(tiersB, levB, posMaxB);
  const tierHeadroom = tierCap ? D.max(0, tierCap.minus(legBNotional)) : null;

  const absDelta = deltaB.abs();
  const absDrift = driftPct.abs();
  const triggered = (absDelta.gte(config.minDeltaUsd) && absDrift.gte(config.minDriftPct)) || absDelta.gte(config.forceDeltaUsd);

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
    const px = side === 'BUY'
      ? down(new D(market.short.ask).times(new D(1).plus(slip)), ruleB.tick)
      : up(new D(market.short.bid).times(new D(1).minus(slip)), ruleB.tick);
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

  // 加仓方向（legB 欠配）：检查单腿杠杆降档红线、可用保证金与 open_capacity
  let maxSafeAddUsd = absDelta;
  let cappedByRisk = false;
  let cappedReason: string | null = null;
  if (tierHeadroom !== null && maxSafeAddUsd.gt(tierHeadroom)) {
    maxSafeAddUsd = tierHeadroom;
    cappedByRisk = true;
    const tierInfo = tiersB ? pickTierForNotional(tiersB, targetBNotional) : null;
    cappedReason = tierInfo
      ? `加满将进入第 ${tierInfo.tier} 档（上限 ${tierInfo.maxLeverage}×，当前 ${levB ?? '—'}×），已按安全缓冲封顶`
      : '触及单腿杠杆降档红线，已安全封顶';
  }
  if (market.short.capacity !== null && new D(market.short.capacity).lt(maxSafeAddUsd)) {
    maxSafeAddUsd = D.max(0, new D(market.short.capacity));
    cappedByRisk = true;
    cappedReason = '受对冲腿当前可开额度限制，已自动封顶';
  }
  if (account && levB && new D(levB).gt(0)) {
    const marginCapUsd = D.max(0, new D(account.available).times('0.9').times(levB));
    if (marginCapUsd.lt(maxSafeAddUsd)) {
      maxSafeAddUsd = marginCapUsd;
      cappedByRisk = true;
      cappedReason = '受账户可用保证金限制，已自动封顶';
    }
  }
  if (account?.openBlocked) {
    maxSafeAddUsd = new D(0);
    cappedByRisk = true;
    cappedReason = account.openBlocked;
    if (config.tierGuard === 'cap') {
      return { ...filled, cappedByRisk: true, cappedReason: account.openBlocked, blockedReason: account.openBlocked };
    }
  }

  // 若触顶且用户显式选择减锚腿对齐（trim_anchor）
  const ruleA = market.gate.rule;
  if (cappedByRisk && config.tierGuard === 'trim_anchor' && maxSafeAddUsd.lt(config.minDeltaUsd)) {
    if (!ruleA || !market.gate.bid || !market.gate.ask || stale(market.gate.at, now, 6000) || stale(market.gate.ruleAt, now, 30_000)) {
      return { ...filled, ready: false, blockedReason: '锚腿盘口或规则缺失或已过期' };
    }
    const desiredLegANotional = pair.ratioMode === 'qty'
      ? absB.div(pair.ratio).times(markA).times(fxA)
      : legBNotional.div(pair.ratio);
    const excessAUsd = D.max(0, legANotional.minus(desiredLegANotional));
    const side = closeOrderSide(pair.legA.side);
    const orderQty = D.min(down(excessAUsd.div(markA.times(fxA)), ruleA.step), D.max(0, absA.minus(ruleA.step)), new D(ruleA.maxLimit));
    if (orderQty.lt(ruleA.min)) {
      return { ...filled, needsRebalance: false, cappedByRisk: true, cappedReason: `${cappedReason ?? '触及风险红线'}，且锚腿可减量不足起订量` };
    }
    const px = side === 'BUY'
      ? down(new D(market.gate.ask).times(new D(1).plus(slip)), ruleA.tick)
      : up(new D(market.gate.bid).times(new D(1).minus(slip)), ruleA.tick);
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
  }

  const ruleB = market.short.rule;
  if (!ruleB || !market.short.bid || !market.short.ask || stale(market.short.at, now, 6000) || stale(market.short.ruleAt, now, 30_000)) {
    return { ...filled, ready: false, blockedReason: '对冲腿盘口或规则缺失或已过期' };
  }
  if (market.short.capacityError || stale(market.short.capacityAt, now, 6000)) {
    return { ...filled, ready: false, blockedReason: market.short.capacityError ?? '对冲腿开仓容量已过期' };
  }
  const side = openOrderSide(pair.legB.side);
  const px = side === 'BUY'
    ? down(new D(market.short.ask).times(new D(1).plus(slip)), ruleB.tick)
    : up(new D(market.short.bid).times(new D(1).minus(slip)), ruleB.tick);
  const rawQty = maxSafeAddUsd.div(markB.times(fxB));
  const minB = ruleB.minNotional !== null ? D.max(ruleB.min, new D(ruleB.minNotional).div(px)) : new D(ruleB.min);
  const orderQty = D.min(down(rawQty, ruleB.step), new D(ruleB.maxLimit));
  if (orderQty.lt(minB)) {
    return {
      ...filled,
      needsRebalance: false,
      cappedByRisk,
      cappedReason: cappedReason ?? `封顶后可加量 ${orderQty.toFixed()} 低于最小下单量 ${minB.toFixed()}`,
    };
  }
  return {
    ...filled,
    action: 'add',
    targetLeg: 'legB',
    targetSymbol: pair.legB.symbol,
    orderSide: side,
    reduceOnly: false,
    orderQty: orderQty.toFixed(),
    estimatedNotionalUsd: orderQty.times(markB).times(fxB).toFixed(2),
    limitPrice: px.toFixed(),
    cappedByRisk,
    cappedReason,
  };
}

export function isDueAutoRebalance(state: RebalanceState, metrics: RebalanceMetrics | null, now: number): boolean {
  if (!state.config.enabled || state.pending) return false;
  if (state.cooldownUntil && now < state.cooldownUntil) return false;
  if (!metrics || !metrics.ready || !metrics.needsRebalance || !metrics.orderQty) return false;
  if (state.config.mode === 'close') {
    if (!metrics.inCloseWindow) return false;
    return state.lastAutoNyDate !== metrics.nyDate;
  }
  return state.lastAutoAt === null || now - state.lastAutoAt >= state.config.intervalMin * 60_000;
}

export function buildRebalanceView(state: RebalanceState | undefined, metrics: RebalanceMetrics | null): RebalanceStatusView {
  const s = state ?? emptyRebalanceState();
  const p = s.pending;
  return {
    config: s.config,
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

function finalizePendingDraft(draft: Ledger, pending: RebalancePending, order: Order, now: number, auto: boolean) {
  const sym = pending.intent.symbol ?? '';
  const filled = new D(order.filled);
  if (filled.gt(0) && sym) {
    const delta = order.side === 'BUY' ? filled : filled.neg();
    const nextOwned = new D(pending.baseOwned).plus(delta);
    setOwnedSymbol(draft, sym, nextOwned.toFixed());
  }
  const reb = draft.rebalance ?? emptyRebalanceState();
  reb.pending = null;
  draft.inBatch = false;
  const full = filled.gte(pending.intent.qty);
  reb.lastResult = {
    at: now,
    status: filled.isZero() ? 'skipped' : full ? 'aligned' : 'partial',
    message: filled.isZero()
      ? `调仓委托 ${order.id} 未成交（${order.status}）`
      : `调仓完成：${sym} ${order.side === 'BUY' ? '买入' : '卖出'} ${order.filled} 股`,
    orderId: order.id,
    symbol: sym,
    side: order.side,
    filledQty: order.filled,
    auto,
  };
  if (filled.isZero()) {
    reb.consecutiveZeroFills += 1;
    reb.cooldownUntil = now + REBALANCE_COOLDOWN_MS;
  } else {
    reb.consecutiveZeroFills = 0;
    reb.cooldownUntil = null;
  }
  if (auto && filled.gt(0)) {
    reb.lastAutoAt = now;
    if (reb.config.mode === 'close' && pending.nyDate) reb.lastAutoNyDate = pending.nyDate;
  }
  draft.rebalance = reb;
}

export async function resolvePendingRebalance(runtime: Runtime): Promise<string> {
  const { book, client, now, pause } = runtime;
  const pending = book.state.rebalance?.pending;
  if (!pending) return '无待核调仓委托';
  const api = client();
  for (let i = 0; i < 3; i++) {
    if (i) await pause(i * 250);
    const order = await api.lookup(pending.intent, pending.orderId).catch(error => {
      if (error instanceof OrderEvidence && !error.unrelated) {
        book.update(s => {
          if (s.rebalance?.pending) s.rebalance.pending.conflict = true;
        });
      }
      throw error;
    });
    if (!order) continue;
    if (order.terminal) {
      book.update(s => finalizePendingDraft(s, pending, order, now(), Boolean(pending.auto)));
      try {
        const acc = await api.account();
        requireOwned(book.state, acc, now());
        return `已核清调仓委托 ${order.id}（成交 ${order.filled}）`;
      } catch (error) {
        const reason = error instanceof Error ? error.message : '账户回读失败';
        return `已核清调仓委托 ${order.id}（成交 ${order.filled}），但复核实仓失败：${reason}`;
      }
    }
    book.update(s => {
      if (s.rebalance?.pending) {
        s.rebalance.pending.orderId = order.id;
        s.rebalance.pending.filled = order.filled;
        s.rebalance.pending.updatedAt = order.at;
        s.rebalance.pending.reads += 1;
      }
    });
  }
  throw conflict('调仓委托结果未确认，请按原编号核对，未重发');
}

export async function executeRebalance(
  runtime: Runtime,
  pair: PairConfig,
  opts: {
    auto?: boolean;
    onDispatched?: () => void;
    assertCanSend?: () => void;
    checkL205?: (notionalUsd: number | null, reserve: boolean, pair: PairConfig) => (() => void) | void;
  } = {},
): Promise<string> {
  const { book, market, client, now } = runtime;
  if (book.state.rebalance?.pending || book.state.inBatch || book.state.job?.pending || book.state.job?.ioc) {
    throw conflict('存在在途任务或未决委托，暂不执行调仓');
  }
  const auto = Boolean(opts.auto);
  const rebState = book.state.rebalance ?? emptyRebalanceState();
  const api = client();
  const readPairMarket = () => market.readPair ? market.readPair(pair, true) : market.read(pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true);
  let lastMessage = '当前无需调仓';
  let anySent = false;

  for (let sliceIdx = 0; sliceIdx < MAX_REBALANCE_SLICES; sliceIdx++) {
    const [freshMarket, account] = await Promise.all([readPairMarket(), api.account()]);
    requireCurrent(account, now());
    requireOwned(book.state, account, now());
    const metrics = computeRebalanceMetrics({
      pair,
      owned: book.state.owned,
      ownedBySymbol: book.state.ownedBySymbol,
      account,
      market: freshMarket,
      config: rebState.config,
      now: now(),
    });
    if (!metrics.ready || !metrics.needsRebalance || !metrics.orderQty || !metrics.targetSymbol || !metrics.orderSide || !metrics.limitPrice || !metrics.targetLeg || metrics.action === 'none') {
      if (sliceIdx === 0) {
        const msg = metrics.blockedReason ?? metrics.cappedReason ?? '偏离度在死区内，无需调仓';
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

    let releaseQuota: (() => void) | void = undefined;
    if (!metrics.reduceOnly && opts.checkL205) {
      const estUsd = metrics.estimatedNotionalUsd ? Number(metrics.estimatedNotionalUsd) : null;
      releaseQuota = opts.checkL205(estUsd !== null && Number.isFinite(estUsd) && estUsd > 0 ? estUsd : null, true, pair);
    }

    const targetLegSpec = metrics.targetLeg === 'legA' ? pair.legA : pair.legB;
    const intent: Intent = {
      venue: targetLegSpec.venue,
      symbol: metrics.targetSymbol,
      side: metrics.orderSide,
      qty: metrics.orderQty,
      price: metrics.limitPrice,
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
      positive: false,
      conflict: false,
      reads: 0,
      baseOwned: ownedQtyFor(book.state, metrics.targetSymbol),
      action: metrics.action,
      nyDate: metrics.nyDate,
      auto,
    };

    try {
      opts.assertCanSend?.();
      book.update(s => {
        const reb = s.rebalance ?? emptyRebalanceState();
        reb.pending = pending;
        s.rebalance = reb;
        s.inBatch = true;
      });
      anySent = sliceIdx > 0;

      const orderId = await client(() => {
        opts.assertCanSend?.();
        if (runtime.stopping() || book.state.rebalance?.pending?.intent.text !== intent.text) {
          throw conflict('调仓状态已变化或服务正在停止，拒绝发单');
        }
      }).place(intent);
      anySent = true;
      opts.onDispatched?.();
      book.update(s => {
        if (s.rebalance?.pending) {
          s.rebalance.pending.orderId = orderId;
          s.rebalance.pending.updatedAt = now();
        }
      });
      lastMessage = await resolvePendingRebalance(runtime);
    } catch (error) {
      if (error instanceof OrderRejected) {
        book.update(s => {
          const reb = s.rebalance ?? emptyRebalanceState();
          reb.pending = null;
          s.inBatch = false;
          reb.cooldownUntil = now() + REBALANCE_COOLDOWN_MS;
          if (sliceIdx > 0 && anySent && reb.lastResult) {
            reb.lastResult = {
              ...reb.lastResult,
              at: now(),
              status: 'partial',
              message: `${reb.lastResult.message}；后续切片被拒绝：${error.message}`,
            };
          } else {
            reb.lastResult = { at: now(), status: 'failed', message: error.message, symbol: metrics.targetSymbol!, auto };
          }
          s.rebalance = reb;
        });
        if (sliceIdx > 0 && anySent) {
          return `${lastMessage}；后续切片被拒绝：${error.message}`;
        }
        throw conflict(error.message);
      }
      if (!book.state.rebalance?.pending) throw error;
      opts.onDispatched?.();
      if (error instanceof OrderEvidence && !error.unrelated) {
        book.update(s => { if (s.rebalance?.pending) s.rebalance.pending.conflict = true; });
      }
      return await resolvePendingRebalance(runtime);
    } finally {
      if (releaseQuota && !book.state.rebalance?.pending) {
        try { releaseQuota(); } catch { /* best effort */ }
        releaseQuota = undefined;
      }
    }

    const afterResult = book.state.rebalance?.lastResult;
    if (!afterResult || afterResult.status === 'skipped' || afterResult.status === 'partial') break;
    if (runtime.stopping()) break;
  }
  return lastMessage;
}
