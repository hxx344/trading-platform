import { ALL_SYMBOLS, KORU_SYMBOL, type BitgetKoruConfig as Config, type BitgetKoruMarketView as Market,
  type BitgetKoruSymbol as Symbol, type BitgetKoruVenue as Venue } from './types.ts';
import { available, entryQuote, money, sideSign, sweep, taker } from './economics.ts';
import { computeTieredMargin, findLegQuote, getTiersFor, parseUtc8TimestampMs, planAlignedFourLegShares,
  referencePriceOfLeg, shockPct } from './pricing.ts';
import type { DeskPlan } from './desk-model.ts';

export interface StressAccount {
  venue: Venue;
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
  const relevant = market.legs.filter(l => (l.venue === 'bitget' || l.venue === cfg.counterVenue)
    && (l.symbol === KORU_SYMBOL || (cfg.hynixRatio && (cfg.hynixSplitMode === 'split_50_50'
      || l.symbol === (cfg.hynixSplitMode === 'skhy_only' ? 'SKHYUSDT' : 'SKHYNIXUSDT'))) || bg?.qty[l.symbol] || ct?.qty[l.symbol]));
  const plan: DeskPlan = {
    asOf: now, expiresAt: Math.min(now, bg?.at ?? now, ct?.at ?? now, ...relevant.map(l => l.effectiveBookAt ?? 0)) + cfg.maxBookAgeMs,
    revision: cfg.revision, venue: cfg.counterVenue, account: ct?.label ?? null,
    ...entryQuote(cfg, market, target, now, until),
    drop, maximum: null, maximumInput: null, worst: null, stress: [], stressIssue: null,
  };
  if (cutoff && cutoff > now) plan.expiresAt = Math.min(plan.expiresAt, cutoff);
  if (plan.quote?.periods.length) plan.expiresAt = Math.min(plan.expiresAt, plan.quote.periods[0].at);
  if (!bg || !ct || now >= plan.expiresAt || relevant.some(l => !available(l, cfg, now))) {
    plan.stressIssue = '缺少可核实的双边账户、维持保证金或新鲜盘口';
    return plan;
  }
  // 在切价到账前不计任何派息。反向外仓按同等绝对名义保守占用，不抵消本模块风险。
  const evaluate = (q: number, show: boolean) => {
    const aligned = planAlignedFourLegShares({ ...cfg, market, targetKoruUsd: q });
    if (!aligned || aligned.hynixLegs.some(l => !Number(l.shares))) return { fit: false, small: true, amount: 0 };
    const size = new Map<Symbol, number>([[KORU_SYMBOL, Number(aligned.koruShares)]]);
    for (const h of aligned.hynixLegs) size.set(h.symbol, Number(h.shares));
    let fit = true, small = false;
    const account = (a: StressAccount) => {
      let margin = 0, cost = 0, kNotional = 0;
      const lines: { qty: number; usd: number; sym: Symbol; base: number; sign: number; existing: number }[] = [];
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
        if (sym === KORU_SYMBOL) kNotional = usd;
        const book = sweep(leg, sign * added);
        if (added) {
          if (book === null || sweep(leg, -sign * added) === null) fit = false;
          if (added < Number(leg.spec!.minQuantity) || (book ?? Infinity) < Number(leg.spec!.minNotionalUsd)) small = true;
          if ((a.venue === 'okx' && sym === KORU_SYMBOL ? qty : Math.max(usd, existing * px + (book ?? 0))) > a.cap[sym]) fit = false;
          cost += Math.max(0, taker(cfg, a.venue)) * (book ?? 0) + Math.abs((book ?? added * px) - added * px);
        }
        const tiers = getTiersFor(market, a.venue, sym).tiers;
        const before = computeTieredMargin(existing * px, existing, tiers);
        const after = computeTieredMargin(usd, qty, tiers);
        margin += Math.max(0, after.imUsd - before.imUsd);
        lines.push({ qty, usd, sym, base: before.mmUsd, sign, existing: existing * px });
      }
      if (margin + cost > a.available) fit = false;
      const buffer = (k: number, h: number) => {
        let equity = a.equity - cost, mm = 0, incremental = 0;
        for (const l of lines) {
          const shock = (l.sym === KORU_SYMBOL ? k : h) / 100;
          equity += (l.usd - l.existing) * l.sign * shock - l.existing * Math.abs(shock);
          const shocked = computeTieredMargin(l.usd * Math.max(0, 1 + shock), l.qty, getTiersFor(market, a.venue, l.sym).tiers).mmUsd;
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
    if (show) {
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
  if (!current.fit || current.small || target > capitalLimit) plan.stressIssue = '试算量超出资金、深度、步长或压力约束';
  let lo = 0, hi = capitalLimit;
  let maximum = 0;
  for (let i = 0; i < 30 && hi - lo >= 0.005; i++) {
    const mid = (lo + hi) / 2;
    const v = evaluate(mid, false);
    if (v.fit || v.small) lo = mid;
    else hi = mid;
    if (v.fit && !v.small) maximum = Math.max(maximum, Math.floor(mid * 100) / 100);
  }
  const verify = maximum > 0 ? evaluate(maximum, false) : null;
  plan.maximum = verify?.fit && !verify.small ? verify.amount : 0;
  plan.maximumInput = plan.maximum ? maximum : 0;
  return plan;
}
