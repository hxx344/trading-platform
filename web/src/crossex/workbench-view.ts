import type { Account, PairConfig, PortfolioRow, State } from '../../../src/crossex/types.ts';
import { accountDetailFor, accountPosFor, baseCoinOf, fxRateForCoin, ownedSymbolMap, pairKey,
  quoteCoinOf, signedFactor } from '../../../src/crossex/pair.ts';
import { D } from '../../../src/crossex/pair-pricing.ts';
import { calibratedLegView, positionValuation } from './crossex-form.ts';
import { currentTaskAccount } from './crossex-display.ts';
import { holdingResult, holdingView } from './desk-insights.ts';
import { portfolioQuote, type PortfolioItem } from './portfolio-form.ts';
import { priceUnit } from './trade-trend.ts';

export function pairName(pair: PairConfig) {
  const a = pair.legA.symbol, b = pair.legB.symbol;
  const common = priceUnit(a) === priceUnit(b);
  if (common && baseCoinOf(a) === baseCoinOf(b)) return baseCoinOf(a) + '/' + priceUnit(a);
  const name = (symbol: string) => baseCoinOf(symbol) + (common ? '' : '/' + priceUnit(symbol));
  return name(a) + ' / ' + name(b);
}

export function itemStatus({ job, attention, held, row, routine }: PortfolioItem) {
  if (attention) return '需核对';
  if (routine) return '挂单在途';
  if (job?.status === 'paused') return '已暂停';
  if (job?.status === 'running') return '执行中';
  if (held) return '持仓中';
  if (row.adl || row.rebalance) return '保护中';
  return row.saved ? '已收藏' : '空仓';
}

export function currentSpread(row: PortfolioRow, now: number, unavailable: boolean) {
  return !unavailable && portfolioQuote(row, now) === 'fresh' ? row.spreadBps : null;
}

function legFigures(state: State, row: PortfolioRow, account: Account | null, index: 0 | 1, now: number) {
  const leg = index ? row.pair.legB : row.pair.legA;
  const { symbol } = leg;
  const qty = new D(index ? row.ownedB : row.ownedA);
  const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
  const match = !!account && qty.eq(accountPosFor(account, symbol)) && qty.eq(owned[symbol] ?? '0')
    && qty.times(signedFactor(leg.side)).gte(0);
  const shared = !!account?.peerPositionsBySymbol?.[symbol];
  const detail = account && accountDetailFor(account, symbol);
  const fx = fxRateForCoin(quoteCoinOf(symbol), account?.assetPrices);
  const base = { leg, qty: qty.toFixed(), shared, match, pnlNote: '' };
  // 不能把交易所整仓的名义、浮盈分配给共享腿，也不以估计汇率填 USD。
  if (!match || shared || !fx || (detail && !qty.eq(detail.qty))) {
    return { ...base, match: match && (shared || !detail || qty.eq(detail.qty)), notional: null, pnl: null };
  }
  const quote = index ? state.market.short : state.market.gate;
  const { notional } = positionValuation(base.qty, detail ?? undefined, quote.symbol === symbol ? quote : null, now);
  const view = calibratedLegView(detail ?? undefined, state.pnlCalibrations?.[symbol]);
  const pnl = view.unrealizedPnl;
  return {
    ...base, notional: notional == null ? null : new D(notional).abs().times(fx).toFixed(),
    pnl: pnl == null ? null : new D(pnl).times(fx).toFixed(),
    pnlNote: view.calibrated ? '已校准' : view.unavailableReason ? '校准不可用' : '',
  };
}

// 两腿均非零不能证明名义配比仍然符合目标。只有数量配比可以直接从持仓核实。
function matchedStatus(state: State, row: PortfolioRow) {
  if (new D(row.ownedA).isZero() || new D(row.ownedB).isZero()) return '单腿持仓';
  if (row.pair.ratioMode === 'qty') {
    return new D(row.ownedA).abs().times(row.pair.ratio).eq(new D(row.ownedB).abs()) ? '两腿已配平' : '数量配比偏离';
  }
  const metrics = state.rebalance?.metrics;
  if (metrics?.ready && metrics.needsRebalance && pairKey(metrics.pair) === row.key
    && new D(row.ownedA).eq(metrics.legAQty) && new D(row.ownedB).eq(metrics.legBQty)) return '配比偏离';
  return '双腿持仓';
}

export function workbenchPosition(state: State, item: PortfolioItem, now: number, unavailable: boolean) {
  const { row } = item;
  const same = !unavailable && state.activePair && pairKey(state.activePair) === row.key && pairKey(row.pair) === row.key
    && (!state.ownedPair || pairKey(state.ownedPair) === row.key);
  const account = same ? currentTaskAccount(state, now) : null;
  const legs = ([0, 1] as const).map(index => legFigures(state, row, account, index, now));
  const mismatch = legs.some(leg => !leg.match);
  const shared = legs.some(leg => leg.shared);
  const confirmed = !!account && !mismatch && !item.attention && !item.routine;
  const funding = confirmed && !shared ? holdingResult(state, row, now)?.funding ?? holdingView(state, row, now)?.paid : null;
  const status = !account ? '账户待刷新' : mismatch ? '持仓归属待核' : item.attention ? item.issue || '需核对'
    : item.routine ? '挂单在途' : shared ? '共享合约' : !item.held ? '本组空仓' : matchedStatus(state, row);
  // 摘要与两腿同口径。整组有账本数但单腿不可拆分时，保留来源，不用缺失腿补零。
  const [a, b] = legs;
  const complete = a.pnl != null && b.pnl != null;
  const pnl = !account || mismatch ? null : complete ? new D(a.pnl!).plus(b.pnl!).toFixed() : row.pnlUsd;
  const pnlNote = complete ? [...new Set(legs.map(leg => leg.pnlNote).filter(Boolean))].join(' / ')
    : pnl != null && item.held ? '组合记录' : '';
  return { legs, status, funding: funding?.toFixed(), confirmed, pnl, pnlNote };
}
