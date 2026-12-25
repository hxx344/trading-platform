import { ALL_SYMBOLS, KORU_SYMBOL, type BitgetKoruConfig as Config, type BitgetKoruMarketView as Market,
  type BitgetKoruSymbol as Symbol, type BitgetKoruVenue as Venue, type ClassicLimits } from './types.ts';
import { available, bookValue, entryQuote, feeRate, money, sideSign } from './economics.ts';
import { computeTieredMargin, findLegQuote, getActiveHynixSymbols, getTiersFor, openingRiskPrice, openingTiers, pairOrderType, pairSizeIssue, parseUtc8TimestampMs, planAlignedFourLegShares,
  referencePriceOfLeg, shockPct, splittableInput, accountTierIssue } from './pricing.ts';
import type { DeskPlan } from './desk-model.ts';

export interface StressAccount {
  venue: Venue;
  utaLeverage?: Record<string, number>;
  classicLimits?: ClassicLimits;
  label: string;
  equity: number;
  available: number;
  mm: number;
  at: number;
  qty: Record<Symbol, number>;
  cap: Record<Symbol, number>;
}

export function stressPlan(cfg: Config, market: Market, now: number, target: number, hours: number | null,
  capitalLimit: number, bg: StressAccount | null, ct: StressAccount | null): DeskPlan {
  const cutoff = parseUtc8TimestampMs(cfg.dividendTerms.snapshotTimeUtc8);
  const until = hours ? now + hours * 3_600_000 : Math.max(now, cutoff ?? now) + 3_600_000;
  const drop = shockPct(cfg, market);
  const active = [KORU_SYMBOL, ...(cfg.hynixRatio ? getActiveHynixSymbols(cfg.hynixSplitMode).map(h => h.symbol) : [])];
  const relevant = market.legs.filter(l => (l.venue === 'bitget' || l.venue === cfg.counterVenue)
    && (active.includes(l.symbol) || bg?.qty[l.symbol] || ct?.qty[l.symbol]));
  const plan: DeskPlan = {
    asOf: now, expiresAt: Math.min(now, bg?.at ?? now, ct?.at ?? now, ...relevant.map(l => l.effectiveBookAt ?? 0)) + cfg.maxBookAgeMs,
    revision: cfg.revision, venue: cfg.counterVenue, account: ct?.label ?? null,
    makerVenue: cfg.counterVenue === 'binance' ? cfg.makerVenue : null,
    ...entryQuote(cfg, market, target, now, until),
    drop, maximum: null, maximumInput: null, worst: null, stress: [], stressIssue: null,
  };
  if (cutoff && cutoff > now) plan.expiresAt = Math.min(plan.expiresAt, cutoff);
  if (plan.quote?.periods.length) plan.expiresAt = Math.min(plan.expiresAt, plan.quote.periods[0].at);
  if (!bg || !ct || now >= plan.expiresAt || relevant.some(l => !available(l, cfg, now))) {
    plan.stressIssue = '缺少可核实的双边账户、维持保证金或新鲜盘口';
    return plan;
  }
  const tiersFor = (a: StressAccount) => new Map(active.map(sym =>
    [sym, openingTiers(market, a.venue, sym, a.utaLeverage, a.classicLimits)]));
  const bgTiers = tiersFor(bg), ctTiers = tiersFor(ct);
  for (const [account, tiers] of [[bg, bgTiers], [ct, ctTiers]] as const) {
    const missing = active.find(sym => !tiers.get(sym));
    if (missing) {
      plan.stressIssue = account.classicLimits ? `${account.venue} ${missing} 经典账户全仓杠杆或分档未核实`
        : `Bitget ${missing} 统一账户杠杆或分档未核实`;
      return plan;
    }
  }
  // 在切价到账前不计任何派息。反向外仓按同等绝对名义保守占用，不抵消本模块风险。
  const evaluate = (q: number, show: boolean, search = false) => {
    const aligned = planAlignedFourLegShares({ ...cfg, market, targetKoruUsd: q });
    if (!aligned || aligned.hynixLegs.some(l => !Number(l.shares))) return { fit: false, small: true, amount: 0 };
    const legs = [{ symbol: KORU_SYMBOL, shares: aligned.koruShares }, ...aligned.hynixLegs];
    const issue = pairSizeIssue(cfg, market, legs);
    if (issue && !(search && issue.lower)) return { fit: false, small: issue.small, amount: 0 };
    const size = new Map<Symbol, number>(legs.map(l => [l.symbol, Number(l.shares)]));
    let fit = true, small = false;
    const account = (a: StressAccount) => {
      let margin = 0, cost = 0, kNotional = 0;
      const lines: { qty: number; usd: number; projected: number; sym: Symbol; base: number; sign: number; existing: number }[] = [];
      for (const sym of ALL_SYMBOLS) {
        const added = size.get(sym) ?? 0;
        const existing = a.qty[sym];
        if (!existing && !added) continue;
        const leg = findLegQuote(market, a.venue, sym);
        if (!available(leg, cfg, now)) { fit = false; continue; }
        const px = referencePriceOfLeg(leg)!;
        const sign = sideSign(a.venue, sym);
        const qty = existing + added;
        const usd = qty * px;
        let projected = usd;
        if (added) {
          const book = bookValue(cfg, leg, sign * added);
          if (book === null || bookValue(cfg, leg, -sign * added) === null) fit = false;
          if (cfg.counterVenue === 'binance' && (leg.spreadBps ?? Infinity) > cfg.maxSpreadBps) fit = false;
          const bnMarket = leg.venue === 'binance' && pairOrderType(cfg, leg.venue) === 'market';
          if ((cfg.counterVenue === 'okx' && added < Number(leg.spec!.minQuantity))
            || (!bnMarket && (book ?? Infinity) < Number(leg.spec!.minNotionalUsd))) small = true;
          const reserved = cfg.counterVenue === 'binance' ? added * (openingRiskPrice(cfg, leg) ?? Infinity) : book ?? 0;
          const capValue = Math.max(usd, existing * px + reserved);
          if ((a.venue === 'okx' && sym === KORU_SYMBOL ? qty : capValue) > a.cap[sym]) fit = false;
          if (cfg.counterVenue === 'binance') projected = capValue;
          // 不将未成交的挂单价差与返佣当成可用保证金。
          const impact = (book ?? added * px) - added * px;
          cost += Math.max(0, feeRate(cfg, leg)) * reserved
            + (cfg.counterVenue === 'binance' ? Math.max(0, sign * impact) : Math.abs(impact));
        }
        if (sym === KORU_SYMBOL) kNotional = projected;
        const rules = (a.venue === 'bitget' ? bgTiers : ctTiers).get(sym);
        if (added && rules && projected > rules.maxUsd) {
          fit = false;
          if (show) plan.stressIssue = accountTierIssue(sym, rules.maxUsd, a.classicLimits ? a.venue : undefined);
        }
        const tiers = rules?.tiers ?? getTiersFor(market, a.venue, sym).tiers;
        const before = computeTieredMargin(existing * px, existing, tiers);
        const after = computeTieredMargin(projected, qty, tiers);
        margin += Math.max(0, after.imUsd - before.imUsd);
        lines.push({ qty, usd, projected, sym, base: before.mmUsd, sign, existing: existing * px });
      }
      if (margin + cost > a.available) fit = false;
      const buffer = (k: number, h: number) => {
        let equity = a.equity - cost, mm = 0, incremental = 0;
        for (const l of lines) {
          const shock = (l.sym === KORU_SYMBOL ? k : h) / 100;
          equity += (l.usd - l.existing) * l.sign * shock - l.existing * Math.abs(shock);
          const shocked = computeTieredMargin(l.projected * Math.max(0, 1 + shock), l.qty, getTiersFor(market, a.venue, l.sym).tiers).mmUsd;
          mm += shocked;
          incremental += Math.max(0, shocked - l.base);
        }
        return equity - Math.max(mm, a.mm + incremental);
      };
      const min = a.venue === 'bitget' ? cfg.minBitgetLagBufferPct : Math.max(5, cfg.warnCounterDivergencePct);
      if (buffer(0, 0) < kNotional * min / 100) fit = false;
      return buffer;
    };
    const b = account(bg), c = account(ct);
    const downside = b(-drop, 2), upside = c(Math.max(drop, cfg.warnCounterDivergencePct), -2);
    if (downside <= 0 || upside <= 0) fit = false;
    if (show && !plan.stressIssue) {
      for (const k of [-drop, 0, Math.max(drop, cfg.warnCounterDivergencePct)]) {
        for (const h of [-2, 0, 2]) {
          const left = money(b(k, h)), right = money(c(k, h));
          plan.stress.push({ k, h, bg: left, ct: right });
          plan.worst = Math.min(plan.worst ?? Infinity, left, right);
          if (left <= 0 || right <= 0) fit = false;
        }
      }
    } else {
      for (const [k, h] of [[-drop, -2], [Math.max(drop, cfg.warnCounterDivergencePct), 2], [-drop, 2], [Math.max(drop, cfg.warnCounterDivergencePct), -2]]) {
        if (Math.min(b(k, h), c(k, h)) < 0.01) fit = false;
      }
    }
    return { fit, small, amount: aligned.koruNotionalUsd };
  };
  const current = evaluate(target, !!plan.quote);
  const overLimit = cfg.counterVenue === 'binance' ? current.amount > money(capitalLimit) : target > capitalLimit;
  if (!current.fit || current.small || overLimit) plan.stressIssue ??= '试算量超出资金、深度、步长或压力约束';
  let lo = 0, hi = capitalLimit;
  // 理论上限可能恰好是可开的一整步，单纯二分会少算一步。
  const limit = cfg.counterVenue === 'binance' ? evaluate(capitalLimit, false, true) : null;
  let maximum = limit?.fit && !limit.small ? capitalLimit : 0;
  for (let i = 0; !limit?.fit && i < 30 && hi - lo >= 0.005; i++) {
    const mid = (lo + hi) / 2;
    const v = evaluate(mid, false, true);
    if (v.fit || v.small) lo = mid;
    else hi = mid;
    if (v.fit && !v.small) maximum = Math.max(maximum, Math.floor(mid * 100) / 100);
  }
  maximum = splittableInput(cfg, market, maximum);
  const verify = maximum > 0 ? evaluate(maximum, false) : null;
  plan.maximum = verify?.fit && !verify.small ? verify.amount : 0;
  plan.maximumInput = plan.maximum ? maximum : 0;
  return plan;
}
