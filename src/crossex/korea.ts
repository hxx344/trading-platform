import Decimal from '../vendor/decimal.mjs';
import { nyseMarketCloseInfo, nyLocalToUtcMs } from '../market/nyse-calendar.ts';
import type { Market, Quote } from './market.ts';
import type { Account, KoreaRules, Plan } from './types.ts';
import type { Pricing } from './pricing.ts';
import { koreaPair, resolvePair } from './pair.ts';

const D = Decimal.clone({ precision: 64 });
export const KORU = 'BINANCE_FUTURE_KORU_USDT', EWY = 'GATE_FUTURE_EWY_USDT';
export const driftLimitPct = 2;
export const koreaFields = {
  maxDiscountBps: 'KORU 最大贴水 bp', maxPremiumBps: 'EWY 最大溢价 bp',
  maxCarryBps: '每日净付上限 bp', dividendBps: '预期事件收益 bp', minEdgeBps: '扣费后最低空间 bp',
  takeProfitUsd: '组合净浮盈止盈 USD', exitDiscountBps: '贴水达标退出 bp',
  maxNakedUsd: '单批首腿风险上限 USD', maxNakedSec: '未对冲时限 秒',
} as const;
export function parseKoreaRules(raw: unknown, action: Plan['action']): KoreaRules {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('组合条件格式错误');
  const out: KoreaRules = {};
  for (const [k, val] of Object.entries(raw)) {
    if (!Object.hasOwn(koreaFields, k)) throw new Error('未知组合条件');
    const key = k as keyof KoreaRules;
    const exit = key === 'takeProfitUsd' || key === 'exitDiscountBps';
    const common = key === 'maxNakedSec' || key === 'maxNakedUsd';
    if (!common && (action === 'close') !== exit) throw new Error('条件与开平方向不符');
    const positive = common || key === 'takeProfitUsd';
    const max = key === 'maxNakedSec' ? 45 : key.endsWith('Usd') ? 1e10 : 10000;
    if (typeof val !== 'number' || !Number.isFinite(val) || val > max || val < 0 || (positive && val === 0)
      || (key === 'maxNakedSec' && !Number.isInteger(val))) throw new Error(koreaFields[key] + ' 超出范围');
    out[key] = val;
  }
  if ((out.minEdgeBps == null) !== (out.dividendBps == null)) throw new Error('事件收益与最低空间必须同时填写');
  return out;
}

export function koreaSession(now: number) {
  const day = nyseMarketCloseInfo(now);
  if (!day.isTradingDay || !day.closeUtcMs) return '休市';
  return now < nyLocalToUtcMs(day.nyDate, 9, 30) ? '盘前' : now >= day.closeUtcMs ? '盘后' : '常规交易';
}
export function currentMarks(m: Market, now: number) {
  return m.gate.symbol === KORU && m.short.symbol === EWY && Math.abs(m.gate.markAt - m.short.markAt) <= 2000
    && [m.gate, m.short].every(q => q.mark && q.markAt <= now + 1000 && q.markAt > now - 12000);
}
function funding(q: Quote, notional: Decimal, sign: number, now: number) {
  if (q.funding == null || !q.nextFunding || q.nextFunding <= now || (q.fundingAt ?? q.markAt) <= now - 12000) return {};
  const next = notional.times(q.funding).times(sign);
  const hours = q.intervalHours;
  return { next, day: hours && hours > 0 && hours <= 24 && q.nextFunding - now <= hours * 3600000 + 1000
    ? next.mul(24).div(hours) : undefined };
}
export function koreaView(m: Market, now: number, account: Account | null, a: string, b: string) {
  if (!currentMarks(m, now)) return null;
  const A = m.gate, B = m.short;
  const qa = new D(a).abs(), qb = new D(b).abs();
  const na = qa.mul(A.mark!), nb = qb.mul(B.mark!);
  const ia = A.indexPrice && new D(A.indexPrice).gt(0) ? new D(A.indexPrice) : null;
  const ib = B.indexPrice && new D(B.indexPrice).gt(0) ? new D(B.indexPrice) : null;
  const fa = funding(A, na, 1, now), fb = funding(B, nb, -1, now);
  const u = funding(A, new D(10000), 1, now), v = funding(B, new D(30000), -1, now);
  const carry = u.day && v.day ? u.day.plus(v.day).neg() : null;
  const day = fa.day && fb.day ? fa.day.plus(fb.day) : null;
  const details = account && account.at <= now && now - account.at < 6000 ? account.positionDetailsBySymbol : undefined;
  const da = details?.[KORU], db = details?.[EWY];
  const valid = da && db && new D(da.qty).eq(qa.neg()) && new D(db.qty).eq(qb) && qa.gt(0) && qb.gt(0);
  const sum = (k: 'fundingFee' | 'tradingFee' | 'unrealizedPnl') =>
    valid && da[k] != null && db[k] != null ? new D(da[k]!).plus(db[k]!) : null;
  const fundingTotal = sum('fundingFee'), fees = sum('tradingFee'), gross = sum('unrealizedPnl');
  const net = gross && fees && fundingTotal ? gross.plus(fundingTotal).minus(fees) : null;
  return {
    na, nb, ia, ib, target: na.mul(3), gap: na.mul(3).minus(nb), fa, fb, carry, day,
    indexGap: ia && ib ? qa.mul(ia).mul(3).minus(qb.mul(ib)) : null,
    discount: ia ? ia.minus(A.mark!).mul(10000).div(ia) : null,
    premium: ib ? new D(B.mark!).minus(ib).mul(10000).div(ib) : null,
    gross, fundingTotal, fees, net,
  };
}

export function koreaCost(m: Market, p: Pricing, plan: Plan) {
  const trade = plan.action === 'open' ? p.open : p.close;
  if (!trade || !p.nextB || !m.gate.mark || !m.short.mark || !p.next || !new D(p.next).gt(0)) return null;
  const a = new D(p.next), b = new D(p.nextB);
  const slippage = new D(m.gate.mark).minus(trade.gateVwap).times(a)
    .plus(new D(trade.shortVwap).minus(m.short.mark).times(b)).times(plan.action === 'open' ? 1 : -1);
  return slippage.plus(trade.fee).times(10000).div(a.times(m.gate.mark));
}

// 每批先看两腿真实方向的限价与深度。信号缺失不能被当作零成本。
export function koreaCondition(m: Market, plan: Plan, p: Pricing, account: Account | null,
  owned: Readonly<Record<string, string>>, now: number): string | undefined {
  const k = plan.korea;
  if (!k || !koreaPair(resolvePair(plan))) return;
  const view = koreaView(m, now, account, owned[KORU] ?? '0', owned[EWY] ?? '0');
  if (!view) return '两腿标记价未同步';
  if (plan.action === 'close') {
    if (k.takeProfitUsd == null && k.exitDiscountBps == null) return;
    if ((k.takeProfitUsd != null && view.net?.gte(k.takeProfitUsd)) ||
        (k.exitDiscountBps != null && view.discount?.gte(k.exitDiscountBps))) return;
    return '等待组合净浮盈或贴水达到退出条件，缺数据不触发';
  }
  if (k.maxDiscountBps != null && !view.discount?.lte(k.maxDiscountBps)) return '等待 KORU 贴水达标';
  if (k.maxPremiumBps != null && !view.premium?.lte(k.maxPremiumBps)) return '等待 EWY 溢价达标';
  if (k.maxCarryBps != null && !view.carry?.lte(k.maxCarryBps)) return '等待日净资金费达标';
  if (k.minEdgeBps != null && k.dividendBps != null) {
    const cost = koreaCost(m, p, plan);
    if (!cost || !view.discount || !view.premium || !view.carry) return '缺少基差、深度或资金费周期';
    const edge = new D(k.dividendBps).minus(view.discount).minus(view.premium.mul(3))
      .minus(cost).minus(new D(plan.feeBps).mul(4)).minus(view.carry);
    if (edge.lt(k.minEdgeBps)) return '等待扣除进场成本、退出手续费及一天资金费后收益达标';
  }
}
