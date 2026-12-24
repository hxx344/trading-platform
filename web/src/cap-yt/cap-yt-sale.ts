import { exitAllocationTiming, type capYtExitWindow } from '../../../src/cap-yt/exit.ts';
import { CAP_YT_CASH_MAX_AGE_MS, capYtFreshAt, capYtSourcesAt, computeYtExpectedCashYieldUsd, type CapYtSnapshotView } from '../../../src/cap-yt/model.ts';

const DAY = 86_400_000;
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
const cents = (n: number) => Math.round(n * 100) / 100;
type Window = Exclude<ReturnType<typeof capYtExitWindow>, string>;

export type SaleInputs = {
  mode: 'recent' | 'flat' | 'custom';
  endPrice: string;
  endMillions: string;
  extraPct: string;
  carryPct: string;
  salePct: string;
};
export const defaultSaleInputs: SaleInputs = {
  mode: 'recent', endPrice: '', endMillions: '', extraPct: '0', carryPct: '0', salePct: '0',
};

function saleLoss(text: string) {
  const rate = Number(text) / 100;
  return text.trim() && Number.isFinite(rate) && rate >= 0 && rate < 1 ? rate : null;
}

const saleProceeds = (qty: number, price: number, loss: number) => qty * price * (1 - loss);

// Official allocations only. No spot revaluation of the uncovered CAP, no hourly extrapolation or APY forecast.
export function currentSale(data: CapYtSnapshotView, now: number, salePct: string) {
  const { campaign, settlement: s, saleBasis: basis } = data;
  const sources = capYtSourcesAt(data.sources, now, data.staleAfterMs);
  if (now >= campaign.maturityAt) return 'YT 已到期';
  if (!sources.cap.ok || !exitAllocationTiming(data, now)) return 'Cap 活动快照暂不可用';
  if (!s || !sources.asset.ok || !sources.rpc.ok || data.storage.degraded) {
    return '等待钱包和官方分配量核对';
  }
  const price = (data.exitMarket ?? data.market).ytPriceUsd;
  if (!sources.pendle.ok || !positive(price)) return '等待有效的 YT 报价';
  if (!basis || !positive(basis.qty)) return '当前没有可卖出的 YT';
  const loss = saleLoss(salePct);
  if (loss === null) return '请在套保与费用假设中填写 0 至低于 100% 的卖出损耗';
  const proceeds = saleProceeds(basis.qty, price, loss);
  const valid = sources.positions.ok && !data.assetStatus.positionsError && data.assetStatus.positionsStatus !== 'unavailable'
    && !s.missingClaims && !s.missingCosts && !s.cashIssue && s.cash !== null && Number.isFinite(s.netCostUsd)
    && (!s.cash || capYtFreshAt(s.cash.at, now, CAP_YT_CASH_MAX_AGE_MS));
  const remaining = valid && basis.adjusted !== null ? basis.adjusted - proceeds : null;
  const cost = remaining !== null && positive(basis.confirmed) ? remaining / basis.confirmed : null;
  const locked = remaining !== null && s.matchedCap !== null && s.matchedValueUsd !== null && positive(basis.matchedValue)
    ? basis.matchedValue - remaining : null;
  return { proceeds, remaining, cost, locked, loss, price };
}

export interface SalePoint {
  time: number;
  price: number;
  total: number;
  proceeds: number;
  interest: number;
  rewards: number;
  extraQty: number;
  capValue: number;
  hedgePnl: number | null;
  carry: number;
  net: number | null;
  delta: number;
  value: number;
}

export function salePath(data: CapYtSnapshotView, w: Window, input: SaleInputs) {
  const { at, capPriceUsd: price, ytTotal: total } = w.sample;
  const past = data.saleReference;
  const recent = input.mode === 'recent' && past && positive(past.capPriceUsd) && positive(past.ytTotal)
    && Number.isSafeInteger(past.at) && at - past.at >= DAY && at - past.at <= 7 * DAY ? past : null;
  // 将最近一段的变幅只使用一次。期限短于观察期时按剩余时长缩小，不按周复利。
  const factor = recent ? Math.min(1, (data.campaign.maturityAt - at) / (at - recent.at)) : 0;
  const autoPrice = recent ? price * (1 + factor * (price / recent.capPriceUsd - 1)) : price;
  const autoTotal = recent ? Math.max(w.eligible, total * (1 + factor * (total / recent.ytTotal - 1))) : total;
  const manual = input.mode === 'custom';
  const endPrice = manual ? Number(input.endPrice) : autoPrice;
  const endTotal = manual ? Number(input.endMillions) * 1e6 : autoTotal;
  if (!positive(endPrice) || !positive(endTotal) || endTotal < w.eligible) return '到期 CAP 价格须为正，全网合格 YT 不能低于本组合格量。';
  const extra = Number(input.extraPct) / 100, carry = Number(input.carryPct) / 100, sale = saleLoss(input.salePct);
  if (![input.extraPct, input.carryPct].every(v => v.trim())
    || ![extra, carry].every(Number.isFinite) || extra < 0 || extra > 1 || sale === null) {
    return '请填写有效的成本和比例。补空比例为 0–100%，卖出损耗为 0 至低于 100%。';
  }
  return { price, total, endPrice, endTotal, recent, extra, carry, sale };
}

// S 在段内线性变化，对份额 q/S 积分，不把退出日的规模倒套给此前每一天。
function averageShare(q: number, a: number, b: number) {
  return a === b ? q / a : q * Math.log1p((b - a) / a) / (b - a);
}

export function projectSale(data: CapYtSnapshotView, w: Window, input: SaleInputs) {
  const path = salePath(data, w, input);
  if (typeof path === 'string') return path;
  const { campaign: c, position: p, hedge: h, settlement: s, generatedAt: start } = data;
  const m = data.exitMarket ?? data.market;
  const days = (c.maturityAt - start) / DAY;
  const implied = m.impliedApyPct, underlying = m.underlyingApyPct;
  if (!positive(days) || days > 366 || !positive(implied) || !positive(m.ytPriceUsd)
    || underlying == null || !Number.isFinite(underlying) || underlying < 0
    || !positive(c.expansionThresholdYt) || !positive(c.expandedPoolCap) || !positive(c.currentPoolCap)
    || !positive(c.maturityAt - c.startAt) || !positive(c.dailyEmissionCap)
    || c.remainingCapPool == null || !Number.isFinite(c.remainingCapPool) || c.remainingCapPool < 0) {
    return '期限、奖励池或 APY 与有效 YT 报价不匹配，暂停逐日测算。';
  }
  const shorts = h.totalHedgedCap, accrued = p.accruedCap;
  const completeEntry = shorts === 0 || (h.positions.length > 0 && h.positions.every(v => positive(v.entryPriceUsd))
    && positive(h.lockedCapValueUsd));
  const missing = [];
  if (!s || s.missingCosts || !Number.isFinite(p.totalCostUsd)) missing.push('YT 投入成本');
  if (!s || s.missingClaims || !Number.isFinite(s.claimedYieldUsd)) missing.push('已领底息');
  if (s?.cash === null || s?.cashIssue) missing.push('Binance 空单历史流水');
  if (!missing.length && !Number.isFinite(s?.netCostUsd)) missing.push('净投入');
  if (!completeEntry) missing.push('空单开仓价');
  const qty = p.totalOnchainYt;
  const rate = Math.log1p(implied / 100) / 365;
  const ytFactor = (t: number) => -Math.expm1(-rate * t);
  const todayProceeds = saleProceeds(data.saleBasis?.qty ?? qty, m.ytPriceUsd, path.sale);
  // lockedCapValueUsd 可能补入缺价空单的市值，须先核实每笔开仓价，不能用已舍入的展示均价反算。
  const todayShort = shorts === 0 ? 0 : completeEntry ? h.lockedCapValueUsd! - shorts * path.price : null;
  // 净投入已扣减已领底息及已核实的 Binance 空单净收支，不再叠加历史盈亏。
  const todayNet = missing.length ? null : todayProceeds + accrued * path.price + todayShort! - (data.saleBasis?.adjusted ?? s!.netCostUsd!);
  const priceAt = (t: number) => t === days ? path.endPrice : path.price + (path.endPrice - path.price) * t / days;
  const sizeAt = (t: number) => t === days ? path.endTotal : path.total + (path.endTotal - path.total) * t / days;
  const expansion = path.total < c.expansionThresholdYt && path.endTotal >= c.expansionThresholdYt
    && c.expandedPoolCap > c.currentPoolCap
    ? days * (c.expansionThresholdYt - path.total) / (path.endTotal - path.total) : null;
  const rows: SalePoint[] = [];
  let remaining = c.remainingCapPool, emission = c.dailyEmissionCap;
  let rewards = 0, extraQty = 0, extraNotional = 0, carry = 0;
  let bestIndex = 0;
  function distribute(from: number, to: number) {
    if (to <= from || remaining <= 0) return;
    const distributed = Math.min(remaining, emission * (to - from));
    const until = Math.min(to, from + distributed / emission);
    rewards += distributed * averageShare(w.eligible, sizeAt(from), sizeAt(until));
    remaining -= distributed;
  }
  for (let i = 0; i <= Math.ceil(days); i++) {
    const t = Math.min(i, days), prev = Math.max(0, i - 1);
    const price = priceAt(t), total = sizeAt(t);
    if (i > 0) {
      if (expansion !== null && prev < expansion && expansion <= t) {
        distribute(prev, expansion);
        remaining += c.expandedPoolCap - c.currentPoolCap;
        emission = c.expandedPoolCap * DAY / (c.maturityAt - c.startAt);
        distribute(expansion, t);
      } else distribute(prev, t);
      // 在每一天末补当日可覆盖的新奖励，先用掉未被存量占用的空单。旧空成本从现在起算。
      carry += (shorts + extraQty) * (priceAt(prev) + price) / 2 * path.carry * (t - prev) / 365;
      const target = Math.max(0, rewards - w.freeShort) * path.extra;
      extraNotional += (target - extraQty) * price;
      extraQty = target;
    }
    const proceeds = todayProceeds * (ytFactor(days - t) / ytFactor(days));
    const interest = computeYtExpectedCashYieldUsd(qty, underlying / 100, t);
    if (interest === null) return '底息暂不可用。';
    const capValue = (accrued + rewards) * price;
    const shortChange = shorts * (path.price - price) + extraNotional - extraQty * price;
    const hedgePnl = todayShort === null ? null : todayShort + shortChange;
    const delta = proceeds - todayProceeds + interest + (accrued - shorts) * (price - path.price)
      + (rewards - extraQty) * price + extraNotional - carry;
    const net = todayNet === null ? null : todayNet + delta;
    const value = cents(net ?? delta);
    if (![price, total, proceeds, rewards, capValue, hedgePnl ?? 0, carry, delta, value].every(Number.isFinite)
      || !positive(price) || !positive(total) || Math.abs(value) > Number.MAX_SAFE_INTEGER / 100) return '输入超出测算范围，请调整情景。';
    const time = t === days ? c.maturityAt : start + i * DAY;
    rows.push({ time, price, total, proceeds, interest, rewards, extraQty, capValue, hedgePnl, carry, net, delta, value });
    if (value > rows[bestIndex]!.value) bestIndex = i;
  }
  return { path, rows, best: rows[bestIndex]!, today: rows[0]!, last: rows[rows.length - 1]!, missing, expansion };
}
