import type Decimal from '../../../src/vendor/decimal.mjs';
import type { Quote } from '../../../src/crossex/market.ts';
import type { Account, CatalogResponse, PairConfig, State } from '../../../src/crossex/types.ts';
import { accountLevFor, accountMaxLevFor, accountPosFor, accountRisksFor, fxRateForCoin, hasLimitOnlyLeg,
  isLegacyKoruPair, isTradingPair, limitOnlyVenue, pairKey, type ParsedSymbol } from '../../../src/crossex/pair.ts';
import { D, requiredMarginForGenericMarketLeg } from '../../../src/crossex/pair-pricing.ts';
import { quoteErrors, riskHeld } from '../../../src/crossex/pricing.ts';
import { historyIdentity } from '../../../src/crossex/price-identity.ts';
import { needsBookSpec } from '../../../src/crossex/book-spec.ts';
import { HL_MAX_NOTIONAL, limitOrderIssue, mainHyperliquidQuote } from '../../../src/crossex/limit-orders.ts';
import { currentAsterQuote } from '../../../src/crossex/aster-rules.ts';
import { entryIdentity } from '../../../src/crossex/entry-identity.ts';
import { entrySymbols, resolveEntry } from '../crossex/crossex-entry.ts';
import { DEFAULT_DRAFT, entryDraft, estimateOpeningMargin, quoteView } from '../crossex/crossex-form.ts';
import { currentTaskAccount } from '../crossex/crossex-display.ts';
import { costMarket, feeRates } from '../crossex/entry-costs.ts';
import type { MakerBooks } from '../crossex/maker-advice.ts';
import { validSessionScope } from '../domain-trade-requests.ts';
import { amount, available, evaluate, sweep, type Leg } from './comparison-depth.ts';
import { comparisonIssue, mapSelection, type Mapped } from './comparison-mapping.ts';

export function catalogPair(mapped: Mapped, catalog: CatalogResponse, now: number) {
  const pair = resolveEntry(entrySymbols(mapped.contracts)!, catalog);
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(catalog.updatedAt) || catalog.updatedAt <= 0 || catalog.updatedAt > now + 1000
    || now - catalog.updatedAt >= 600_000) throw new Error('CrossEx 在售目录时间无效或已过期');
  return pair;
}

function leg(q: Quote, symbol: ParsedSymbol, size: number, buy: boolean, catalog: CatalogResponse, now: number): Leg {
  const { venue, base, quote } = symbol;
  const { bookSpec: spec, rule } = q;
  const item = catalog.items.find(it => it.symbol === symbol.symbol)!;
  if (!rule || item.supportCross !== true || rule.supportCross === false) throw new Error('CrossEx 全仓规则未确认');
  if (!amount(item.step).eq(rule.step) || !amount(item.tick).eq(rule.tick) || !amount(item.min).eq(rule.min)) {
    throw new Error('CrossEx 在售目录与实时规格不同');
  }
  if (needsBookSpec(venue) && !spec) throw new Error('CrossEx 盘口面值待核');
  if (spec) {
    amount(spec.value);
    const raw = size === 1000 ? '1000PEPEUSDT' : entryIdentity(venue, base, quote)?.native;
    if (venue === 'LIGHTER' ? !spec.native || !new RegExp('^' + base + ':\\d+$').test(spec.native)
      : (spec.native != null && spec.native !== raw) || (venue === 'OKX' && !spec.native)) {
      throw new Error('CrossEx 盘口与原生合约身份不符');
    }
  }
  if ((venue === 'HYPERLIQUID' && !mainHyperliquidQuote(q)) ||
      (venue === 'ASTER' && !currentAsterQuote(q, symbol.symbol, now))) throw new Error('CrossEx 主盘或交易规格待核');
  const result: Leg = {
    at: q.at,
    levels: (buy ? q.asks : q.bids).map(([px, qty]) =>
      [new D(px).div(size).toFixed(), new D(qty).times(size).toFixed()]),
    step: amount(rule.step).times(size), min: amount(rule.min).times(size),
    max: amount(rule.maxLimit).times(size), minValue: rule.minNotional == null ? new D(0) : amount(rule.minNotional, true),
  };
  if (!limitOnlyVenue(venue)) return result;
  // The transfer price for an immediate fill is the terminal ordinary-book level.
  // Apply the same venue vetoes as pricing, including at each feasible range boundary.
  result.orderIssue = (qty, price) => limitOrderIssue(q, qty, price, false, buy ? 'BUY' : 'SELL');
  if (venue === 'LIGHTER') {
    const limits = spec?.lighter;
    if (!limits || typeof limits.reduceOnly !== 'boolean' || spec.value !== '1' || spec.step !== rule.step ||
      spec.tick !== rule.tick || q.quoteCoin !== 'USDC') throw new Error('Lighter 单笔限额或交易规格待核');
    if (limits.reduceOnly) throw new Error('Lighter 当前仅允许减仓');
    amount(limits.maxPrice);
    result.maxValue = amount(limits.maxQuote);
    result.minValue = D.max(result.minValue, amount(limits.minQuote, true));
    result.max = D.min(result.max, amount(limits.maxBase));
  } else if (venue === 'HYPERLIQUID') {
    result.maxValue = new D(HL_MAX_NOTIONAL);
    result.minValue = D.max(result.minValue, 10);
  } else if (venue === 'ASTER') {
    if (!spec?.aster || !q.mark || quoteView(q, now).expired) throw new Error('Aster 标记价或交易规格待核');
    result.max = D.min(result.max, amount(spec.aster.maxQty));
    result.minValue = D.max(result.minValue, amount(spec.aster.minQuote));
  }
  return result;
}

function crossLimit(state: State, pair: PairConfig, quotes: Quote[], sizes: number[], account: Account,
  rates: ReturnType<typeof feeRates>, fx: Decimal, now: number, limit: Decimal) {
  if (account.openBlocked || state.pendingLeverage || state.leverageBlocked) return '账户限制开仓或杠杆待核';
  let gross = new D(0);
  const legs: Omit<Parameters<typeof requiredMarginForGenericMarketLeg>[0], 'shares'>[] = [];
  for (const [i, leg] of [pair.legA, pair.legB].entries()) {
    const q = quotes[i], rule = q.rule!, symbol = leg.symbol;
    if (q.capacityUnavailable || quoteErrors(q, now, true).length) return '方向容量缺失或已过期';
    const leverage = amount(accountLevFor(account, symbol));
    const mark = amount(q.mark).times(fx).div(sizes[i]);
    const levels = leg.side === 'LONG' ? q.asks : q.bids;
    const best = new D(levels[0][0]).times(fx).div(sizes[i]);
    const worst = new D(levels[levels.length - 1][0]).times(fx).div(sizes[i]);
    const price = D.max(mark, best, worst);
    const held = riskHeld(account, symbol, new D(accountPosFor(account, symbol)).abs()).times(sizes[i]);
    const ceiling = held.gt(0) ? accountMaxLevFor(account, symbol) : undefined;
    if (ceiling === null || (ceiling && leverage.gt(ceiling))) return '持仓杠杆上限待核';
    const tiers = accountRisksFor(account, symbol) ?? rule.tiers;
    const blocked = tiers.findIndex(t => amount(t.leverage).lt(leverage));
    const tier = tiers[blocked < 0 ? tiers.length - 1 : blocked - 1];
    if (!tier) return '缺少适用的保证金风险档位';
    limit = D.min(limit, amount(tier.max).minus(mark.times(held)).div(price));
    if (q.capacity !== null) limit = D.min(limit, amount(q.capacity, true).div(price));
    if (rule.hlMaxNotional) limit = D.min(limit, amount(rule.hlMaxNotional).times(fx).div(price));
    gross = gross.plus(price);
    const rate = rates[i].bps;
    if (!rate) return '手续费率待核';
    legs.push({ side: leg.side === 'LONG' ? 'BUY' : 'SELL', bestUsd: best, refUsd: worst, markUsd: mark,
      held, leverage, tiers, feeBps: rate.toFixed(), slippageBps: '0' });
  }
  const p = state.portfolio;
  if (p) {
    const row = p.pairs.find(r => r.key === pairKey(pair));
    if (row?.pending || row?.residual || row?.pendingLeverage || (row && amount(row.reservedUsd, true).gt(0))) {
      return '本组仍有在途、残腿或预留保证金';
    }
    const total = amount(p.limits.maxTotalUsd, true), single = amount(p.limits.maxPairUsd, true);
    if (total.gt(0)) {
      if (p.exposureUsd == null) return '全户敞口待核';
      // available already excludes peer margin. reservedUsd is margin, not gross pending notional.
      if (amount(p.reservedUsd, true).gt(0)) return '已有任务预留，全户在途名义额待核';
      limit = D.min(limit, total.minus(amount(p.exposureUsd, true)).div(gross));
    }
    if (single.gt(0)) {
      if (row && row.exposureUsd == null) return '本组敞口待核';
      limit = D.min(limit, single.minus(amount(row?.exposureUsd ?? '0', true)).div(gross));
    }
  }
  if (!limit.gt(0)) return limit;
  // Use the whole visible sweep as a conservative unit budget. The pricing helper includes
  // reserves, tier maintenance and adverse mark-to-book loss, without assuming extra slippage.
  let budget = new D(0);
  for (const leg of legs) {
    const required = requiredMarginForGenericMarketLeg({ ...leg, shares: limit });
    if (!required?.gt(0)) return '可开量保证金档位待核';
    budget = budget.plus(required);
  }
  const cash = amount(account.available, true);
  return cash.gte(budget) ? limit : limit.times(cash).div(budget);
}

export function crossEstimate(mapped: Mapped, catalog: CatalogResponse, pair: PairConfig, state: State,
  books: MakerBooks | null, quantity: string, readOnly: boolean) {
  return evaluate(() => {
    if (!validSessionScope(state.sessionScope) || (state.configured && !state.bindingVersion)) return { error: 'CrossEx 会话或账户绑定待核' };
    const match = mapSelection({ channel: 'crossex', pair });
    const id = historyIdentity(pair);
    if (!id || 'error' in match || match.contracts !== mapped.contracts) return { error: '当前 CrossEx 组合与所选合约或方向不符' };
    const error = comparisonIssue(id.reverse ? [id.b, id.a] : [id.a, id.b]);
    if (error) return { error };
    const market = costMarket(books, pair, state);
    if (!books || !market) return { error: 'CrossEx 普通盘缺失、撤盘、过期或两腿相差超过 2 秒' };
    const now = books.time, { reverse, sizes } = id;
    catalogPair(mapped, catalog, now);
    const sizeA = sizes?.a ?? 1, sizeB = sizes?.b ?? 1;
    const a = leg(market.gate, id.a, sizeA, !reverse, catalog, now);
    const b = leg(market.short, id.b, sizeB, reverse, catalog, now);
    const legacy = isLegacyKoruPair(pair);
    const { row, fill, min, max } = sweep(reverse ? b : a, reverse ? a : b, quantity, legacy ? 'USDT' : 'USD');
    if (!min || !max) return row;
    const account = state.configured ? currentTaskAccount(state, now) : null;
    const fx = legacy ? '1' : fxRateForCoin(id.a.quote, account?.assetPrices);
    const rates = feeRates(state, pair, { mode: 'fok', feeBps: DEFAULT_DRAFT.feeBps }, now);
    const [long, short] = reverse ? [rates[1], rates[0]] : rates;
    row.feeSource = [long, short].map(r => r.bps ? r.source + ' ' + r.bps.toFixed() : '缺费率').join(' / ') + ' bp';
    if (!fx) {
      row.feeSource = row.marginSource = row.capacitySource = '缺结算币美元估值';
      return row;
    }
    if (fill && long.bps && short.bps) {
      row.fees = fill.buy.times(long.bps).plus(fill.sell.times(short.bps)).times(fx).div(10_000).toFixed();
    }
    if (readOnly || !isTradingPair(pair)) {
      row.capacitySource = row.marginSource = '该组合仅供查看行情';
      return row;
    }
    if (state.configured && (!account || !account.uid)) {
      row.capacitySource = row.marginSource = '账户现场缺失或过期';
      return row;
    }
    const levA = account ? accountLevFor(account, pair.legA.symbol) : '1';
    const levB = account ? accountLevFor(account, pair.legB.symbol) : '1';
    if (!levA || !levB || state.pendingLeverage) {
      row.capacitySource = row.marginSource = '账户杠杆待核';
      return row;
    }
    const qty = (fill?.qty ?? min).div(sizeA).toFixed();
    const plan = { ...entryDraft(pair), pair, qty, slice: qty, intervalSec: 0, exit: undefined,
      gateLeverage: levA, shortLeverage: levB };
    const margin = estimateOpeningMargin(plan, { ...state, market }, now);
    if (!margin || !new D(margin.total).gt(0)) {
      row.capacitySource = row.marginSource = '标记价、杠杆或保证金规则待核';
      return row;
    }
    row.marginSource = '标记价 · ' + (account ? '账户 ' : '假设 ') + (reverse ? [levB, levA] : [levA, levB]).join('× / ') + '×';
    if (fill) {
      row.margin = margin.total;
      row.utilization = fill.buy.times(fx).div(margin.total).toFixed();
    }
    if (!account) row.capacitySource = '未连接专户';
    else try {
      const limit = crossLimit(state, pair, [market.gate, market.short], [sizeA, sizeB], account, rates, new D(fx), now, max);
      if (typeof limit === 'string') row.capacitySource = limit;
      else available(row, '共享余额、档位与限额估算', limit);
    } catch { row.capacitySource = '账户可用余额或额度待核'; }
    if (hasLimitOnlyLeg(pair)) row.capacitySource += ' · 仅限价';
    return row;
  });
}
