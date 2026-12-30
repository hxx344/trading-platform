import type { LegacyVenue, PairConfig, Plan, PositionDetail, PositionPnlCalibration, ShortVenue, State,
} from '../../../src/crossex/types.ts';
import type { Quote } from '../../../src/crossex/market.ts';
import { LEGACY_VENUES } from '../../../src/crossex/types.ts';
import { computeLegBTargetQty, D } from '../../../src/crossex/pair-pricing.ts';
import { accountDetailFor, accountLevFor, accountPosFor, baseCoinOf, formatLegShort, fxRateForCoin, isLegacyExecution,
  isLegacyKoruPair, legacyKoruSymbol, ownedSymbolMap, quoteCoinOf, resolvePair, VENUE_SHORT_NAME,
} from '../../../src/crossex/pair.ts';
import { computePricing, evaluatePricing, positionIM, type PricingBase } from '../../../src/crossex/pricing.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { quoteView, koruQuote } from './crossex-funding.ts';
import { residualSummary } from './crossex-recovery.ts';
import { formatMarginRate } from './crossex-risk.ts';
import { ownershipError } from './crossex-ownership.ts';

export interface CalibratedLegView {
  entryPrice: string | undefined;
  rawEntryPrice: string | undefined;
  unrealizedPnl: string | undefined;
  rawUnrealizedPnl: string | undefined;
  calibrated: boolean;
  pnlDelta: string | undefined;
  repairRealizedPnl: string | undefined;
  repairCount: number;
  unavailableReason: string | undefined;
}

export function calibratedLegView(
  detail: PositionDetail | undefined,
  cal: PositionPnlCalibration | undefined,
): CalibratedLegView {
  if (cal?.status === 'adjusted' && cal.entryPrice !== undefined && cal.unrealizedPnl !== undefined) {
    return {
      entryPrice: cal.entryPrice,
      rawEntryPrice: detail?.entryPrice,
      unrealizedPnl: cal.unrealizedPnl,
      rawUnrealizedPnl: detail?.unrealizedPnl,
      calibrated: true,
      pnlDelta: cal.pnlDelta,
      repairRealizedPnl: cal.repairRealizedPnl,
      repairCount: cal.repairCount,
      unavailableReason: undefined,
    };
  }
  return {
    entryPrice: detail?.entryPrice,
    rawEntryPrice: undefined,
    unrealizedPnl: detail?.unrealizedPnl,
    rawUnrealizedPnl: undefined,
    calibrated: false,
    pnlDelta: undefined,
    repairRealizedPnl: undefined,
    repairCount: cal?.repairCount ?? 0,
    unavailableReason: cal?.status === 'unavailable' ? (cal.reason ?? '单腿校准暂不可用，已按交易所原值展示') : undefined,
  };
}

const legacyPositionVenues = new Map(LEGACY_VENUES.map(v => [legacyKoruSymbol(v), v] as const));

// 只从本组账户快照取实仓。行情选腿、杠杆配置和其他组份额都不是持仓证据。
export function positionRows({ account, owned, ownedBySymbol }: Pick<State, 'account' | 'owned' | 'ownedBySymbol'>) {
  const ownership = ownedSymbolMap(owned, ownedBySymbol);
  const symbols = [...Object.keys(ownership), ...Object.keys(account?.positionsBySymbol ?? {})].sort();
  const held: { symbol: string; posQty: string; ownedQty: string; legacyVenue: LegacyVenue | undefined }[] = [];
  const unconfirmed: { symbol: string; ownedQty: string }[] = [];
  // 原有 KORU 快照可能只有按场所的字段。按完整合约合并后保留 Gate 在前的展示顺序。
  for (const symbol of new Set([...legacyPositionVenues.keys(), ...symbols])) {
    const ownedQty = ownership[symbol] ?? '0';
    const posQty = account && accountPosFor(account, symbol);
    if (posQty != null && !new Decimal(posQty).isZero()) {
      held.push({ symbol, posQty, ownedQty, legacyVenue: legacyPositionVenues.get(symbol) });
    } else if (!new Decimal(ownedQty).isZero()) {
      unconfirmed.push({ symbol, ownedQty });
    }
  }
  return { held, unconfirmed };
}

// 明细和摘要共用账户读数。账户缺字段时，只用仍有效的本合约行情补估。
export function positionValuation(qty: string, detail: PositionDetail | undefined, quote: Quote | null | undefined, now: number) {
  const view = quote && quoteView(quote, now);
  const mark = detail?.markPrice ?? (view && !view.expired ? quote?.mark : null);
  const notional = detail?.notional ?? (mark ? new Decimal(qty).abs().times(mark).toFixed() : null);
  return { view, mark, notional };
}

export function positionMetrics(state: State, fallbackShort?: ShortVenue, now = state.now) {
  const { account, owned, market, job } = state;
  const shortHint = job?.plan.short ?? fallbackShort;
  const residual = residualSummary(owned, shortHint);
  const accountResidual = account ? residualSummary(account.positions, shortHint) : null;
  const venuesList: LegacyVenue[] = ['GATE', 'BINANCE', 'OKX'];
  const hasMismatch = Boolean(account && venuesList.some(v => !new Decimal(account.positions[v]).eq(owned[v])));
  let pnlSum = new Decimal(0), pnlCount = 0, activeCount = 0;
  let rawPnlSum = new Decimal(0), rawPnlCount = 0;
  let calibratedRepairCount = 0;
  let calibrationDeltaSum = new Decimal(0);
  let calibrationRealizedSum = new Decimal(0);
  let hasCalibrationRealized = false;
  let calibrationUnavailableReason: string | null = null;
  let notionalSum = new Decimal(0), notionalCount = 0;
  for (const v of venuesList) {
    const qty = account ? account.positions[v] : owned[v];
    if (new Decimal(qty).isZero()) continue;
    activeCount++;
    const symbol = legacyKoruSymbol(v);
    const detail = account ? accountDetailFor(account, symbol) : undefined;
    const cal = state.pnlCalibrations?.[symbol];
    const leg = calibratedLegView(detail, cal);
    if (leg.unrealizedPnl !== undefined) {
      try {
        const u = new Decimal(leg.unrealizedPnl);
        if (u.isFinite()) { pnlSum = pnlSum.plus(u); pnlCount++; }
      } catch { /* ignore */ }
    }
    if (detail?.unrealizedPnl !== undefined) {
      try {
        const rawU = new Decimal(detail.unrealizedPnl);
        if (rawU.isFinite()) { rawPnlSum = rawPnlSum.plus(rawU); rawPnlCount++; }
      } catch { /* ignore */ }
    }
    if (leg.calibrated) {
      calibratedRepairCount += leg.repairCount;
      if (leg.pnlDelta !== undefined) {
        try {
          const d = new Decimal(leg.pnlDelta);
          if (d.isFinite()) calibrationDeltaSum = calibrationDeltaSum.plus(d);
        } catch { /* ignore */ }
      }
      if (leg.repairRealizedPnl !== undefined) {
        try {
          const r = new Decimal(leg.repairRealizedPnl);
          if (r.isFinite()) { calibrationRealizedSum = calibrationRealizedSum.plus(r); hasCalibrationRealized = true; }
        } catch { /* ignore */ }
      }
    } else if (leg.unavailableReason && !calibrationUnavailableReason) {
      calibrationUnavailableReason = leg.unavailableReason;
    }
    const { notional: legNotional } = positionValuation(qty, detail, koruQuote(market, v), now);
    if (legNotional !== null) {
      try {
        const n = new Decimal(legNotional);
        if (n.isFinite()) { notionalSum = notionalSum.plus(n); notionalCount++; }
      } catch { /* ignore */ }
    }
  }
  const totalUnrealizedPnl = activeCount === 0 ? '0' : pnlCount > 0 ? pnlSum.toFixed() : null;
  const rawTotalUnrealizedPnl = activeCount === 0 ? '0' : rawPnlCount > 0 ? rawPnlSum.toFixed() : null;
  const totalNotional = activeCount === 0 ? '0' : notionalCount > 0 ? notionalSum.toFixed() : null;
  return {
    residual,
    accountResidual,
    hasMismatch,
    totalUnrealizedPnl,
    rawTotalUnrealizedPnl,
    calibratedRepairCount,
    calibrationDelta: calibratedRepairCount > 0 ? (calibrationDeltaSum.isZero() ? '0' : calibrationDeltaSum.toFixed()) : null,
    calibrationRepairRealized: calibratedRepairCount > 0 && hasCalibrationRealized
      ? (calibrationRealizedSum.isZero() ? '0' : calibrationRealizedSum.toFixed())
      : null,
    calibrationUnavailableReason,
    pnlPartial: activeCount > 0 && pnlCount > 0 && pnlCount < activeCount,
    totalNotional,
    notionalPartial: activeCount > 0 && notionalCount > 0 && notionalCount < activeCount,
    imrText: formatMarginRate(account?.initialMarginRate, account?.initialMargin),
    mmrText: formatMarginRate(account?.maintenanceMarginRate, account?.maintenanceMargin),
  };
}

export function marginLegLabels(pair: PairConfig) {
  const legs = [pair.legA, pair.legB];
  const labels = legs.map(formatLegShort);
  if (labels[0] !== labels[1]) return labels;
  return legs.map(({ venue, symbol, side }) =>
    `${VENUE_SHORT_NAME[venue]} ${baseCoinOf(symbol)}/${quoteCoinOf(symbol)} ${side === 'LONG' ? '多' : '空'}`);
}

// 只估算整笔计划新增的持仓 IM。已有仓位、挂单冻结和剩余计划的资金缓冲另列。
export function estimateOpeningMargin(plan: Plan, state: State, now: number) {
  const { market, account } = state;
  if (plan.action !== 'open' || state.pendingLeverage || state.accountError || (state.configured && !account)) return null;
  if (account && (!Number.isSafeInteger(account.at) || now < account.at || now >= account.at + 6000)) return null;
  const pair = resolvePair(plan), legacy = isLegacyExecution(plan);
  const { gate: a, short: b } = market;
  if (isLegacyKoruPair(pair)) {
    if (koruQuote(market, 'GATE') !== a || koruQuote(market, plan.short) !== b) return null;
  } else if (a.symbol !== pair.legA.symbol || b.symbol !== pair.legB.symbol) return null;
  if (a.venue !== pair.legA.venue || b.venue !== pair.legB.venue || !a.rule || !b.rule || !a.mark || !b.mark) return null;
  if ([a, b].some(q => q.error || q.halted || quoteView(q, now).expired || !Number.isSafeInteger(q.ruleAt)
    || q.ruleAt <= 0 || q.ruleAt > now + 1000 || now >= q.ruleAt + 30_000)) return null;
  const fxA = legacy ? '1' : fxRateForCoin(quoteCoinOf(pair.legA.symbol), account?.assetPrices);
  const fxB = legacy ? '1' : fxRateForCoin(quoteCoinOf(pair.legB.symbol), account?.assetPrices);
  if (!fxA || !fxB) return null;
  try {
    const levA = new D(plan.legALeverage ?? plan.gateLeverage), levB = new D(plan.legBLeverage ?? plan.shortLeverage);
    if (account && (!levA.eq(accountLevFor(account, pair.legA.symbol) ?? '0')
      || !levB.eq(accountLevFor(account, pair.legB.symbol) ?? '0'))) return null;
    const qtyA = new D(plan.qty), markA = new D(a.mark), markB = new D(b.mark);
    const stepA = new D(a.rule.step), stepB = new D(b.rule.step);
    if (![qtyA, markA, markB, levA, levB, stepA, stepB].every(n => n.isFinite() && n.gt(0))
      || !qtyA.mod(stepA).isZero() || (legacy && !qtyA.mod(stepB).isZero())) return null;
    const qtyB = legacy ? qtyA : computeLegBTargetQty(pair, qtyA, markA, markB, new D(fxA), new D(fxB), b.rule.step);
    if (!qtyB.isFinite() || !qtyB.gt(0)) return null;
    const legA = positionIM(qtyA.times(markA).times(fxA), levA);
    const legB = positionIM(qtyB.times(markB).times(fxB), levB);
    return { legA: legA.toFixed(), legB: legB.toFixed(), total: legA.plus(legB).toFixed(), unit: legacy ? 'USDT' : 'USD' };
  } catch { return null; }
}

/** Only a synchronized, reconciled pair can describe the next batch of this exact job. */
export function computeRemainingMargin(state: State): { qty: string; base: PricingBase } | null {
  const { job, account, market } = state;
  if (!job || !isLegacyExecution(job.plan) || job.plan.action !== 'open' || !['running', 'paused'].includes(job.status) ||
      job.pending || job.ioc || !account || state.accountError || market.short.venue !== job.plan.short ||
      ownershipError(state, job.plan)) return null;
  return {
    qty: new Decimal(job.plan.qty).minus(job.done).toFixed(),
    base: computePricing(market, job.plan, account, job.done, job.startOwned ?? '0'),
  };
}

export function checkRemainingMargin(
  computed: { qty: string; base: PricingBase } | null,
  state: State,
  now: number,
): { qty: string; margin: string } | null {
  if (!computed || !state.account) return null;
  const pricing = evaluatePricing(computed.base, state.market, state.account, now);
  if (pricing.expiresAt <= now || (pricing.errors.length && !pricing.waitForSpread) || !pricing.requiredMargin) return null;
  return { qty: computed.qty, margin: pricing.requiredMargin };
}

export function remainingMargin(state: State, now: number) {
  return checkRemainingMargin(computeRemainingMargin(state), state, now);
}
