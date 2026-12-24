import { cmp, isZero } from '../../decimal.ts';
import { ALL_SYMBOLS, KORU_SYMBOL, type BitgetKoruConfig as Config, type BitgetKoruMarketView as Market } from './types.ts';
import type { BitgetKoruAccountPositionRecord as Position } from './store.ts';
import { available, bookValue, carry, feeRate, money, sideSign, sweep, taker } from './economics.ts';
import { findLegQuote, pairSizeIssue, parseUtc8TimestampMs, referencePriceOfLeg } from './pricing.ts';
import type { Portfolio, Statement } from './desk-model.ts';
import type { CashBill } from './clients.ts';

export function portfolio(cfg: Config, market: Market, positions: Position[], now: number, stale: boolean, expiresAt = now + cfg.maxBookAgeMs): Portfolio {
  const rows: Portfolio['rows'] = [];
  let realized = 0, fees = 0, floating = 0, exit = 0, exitFees = 0;
  let invalid = stale, thin = false;
  const holding = [];
  for (const p of positions) {
    realized += p.realizedPnlUsd;
    fees += p.feesUsd;
    if (p.status === 'attention' || p.reductionPending) invalid = true;
  }
  const held = positions.filter(p => ALL_SYMBOLS.some(sym => !isZero(p.ownedQtyBySymbol[sym])));
  const bg = held.find(p => p.venue === 'bitget'), bn = held.find(p => p.venue === 'binance');
  const paired = cfg.counterVenue === 'binance' && held.length === 2 && !!bg && !!bn;
  let exitIssue = bn && !paired ? '对手所或持仓组合不符，请按平仓预览核对' : null;
  if (paired && bg && bn) {
    for (const sym of ALL_SYMBOLS) {
      const bgQty = bg.ownedQtyBySymbol[sym];
      if (cmp(bgQty, bn.ownedQtyBySymbol[sym]) !== 0) {
        exitIssue = sym + ' 未配平，请按平仓预览核对';
        break;
      }
      if (isZero(bgQty)) continue;
      if (sym !== KORU_SYMBOL && !cfg.hynixRatio) {
        exitIssue = '有存量护盾，请恢复原目标倍数（大于 0）并保存，再重新预览配对只减平仓';
        break;
      }
      const issue = pairSizeIssue(cfg, market, [{ symbol: sym, shares: bgQty }], true);
      if (issue) { exitIssue = issue.reason; break; }
    }
  } else if (bg && cfg.counterVenue === 'binance' && !held.some(p => p.venue === 'okx')) {
    exitIssue = '未配平，请按平仓预览核对';
  }
  // 同一交易所多户平仓共用一份深度，用合计量的 VWAP 分配估值。
  for (const leg of market.legs) {
    const { venue, symbol } = leg;
    const sign = sideSign(venue, symbol);
    const accounts = positions.filter(p => p.venue === venue && Number(p.ownedQtyBySymbol[symbol]) > 0);
    const total = accounts.reduce((n, p) => n + Number(p.ownedQtyBySymbol[symbol]), 0);
    if (!total) continue;
    expiresAt = Math.min(expiresAt, (leg.effectiveBookAt ?? 0) + cfg.maxBookAgeMs);
    const fresh = available(leg, cfg, now);
    const close = !fresh || exitIssue ? null
      : paired ? bookValue(cfg, leg, -sign * total) : sweep(leg, -sign * total);
    const mid = fresh ? referencePriceOfLeg(leg) : null;
    if (close == null) thin = true;
    else exitFees += close * (paired ? feeRate(cfg, leg) : taker(cfg, venue));
    holding.push({ leg, signed: sign * total });
    for (const p of accounts) {
      const avg = Number(p.avgPxBySymbol[symbol]) || null;
      const qty = Number(p.ownedQtyBySymbol[symbol]) * sign;
      const pnl = avg && mid ? (mid - avg) * qty : null;
      const exitPnl = avg && close !== null ? (close / total - avg) * qty : null;
      if (pnl == null) invalid = true;
      else floating += pnl;
      if (exitPnl != null) exit += exitPnl;
      rows.push({ venue, symbol, account: p.accountId, qty, avg, mid, pnl, exitPnl });
    }
  }
  if (positions.some(p => ALL_SYMBOLS.some(s => Number(p.ownedQtyBySymbol[s]) && !findLegQuote(market, p.venue, s)))) invalid = true;
  const cutoff = parseUtc8TimestampMs(cfg.dividendTerms.snapshotTimeUtc8) ?? now;
  const periods = invalid ? null : carry(holding, now, Math.max(now, cutoff) + 3_600_000);
  if (cutoff > now) expiresAt = Math.min(expiresAt, cutoff);
  if (periods?.length) expiresAt = Math.min(expiresAt, periods[0].at);
  return { expiresAt, makerVenue: paired && !exitIssue ? cfg.makerVenue : null,
    rows, realized: money(realized), fees: money(fees), floating: invalid ? null : money(floating),
    exit: invalid || thin ? null : money(realized - fees + exit - exitFees),
    exitFees: invalid || thin ? null : money(exitFees), next: periods?.[0] ?? null,
    carry: periods ? money(periods.reduce((n, row) => n + row.cost, 0)) : null,
    issue: invalid ? '持仓、均价或盘口待核' : exitIssue ?? (thin ? '反向深度不足' : null) };
}

export function statement(snapshot: number, checked: number, qty: number | null, perShare: number | null,
  reads: PromiseSettledResult<CashBill[]>[]): Statement {
  const all = reads.flatMap(r => r.status === 'fulfilled' ? r.value : []);
  const partial = !reads.length || reads.some(r => r.status === 'rejected') || all.some(b => b.kind === 'review');
  const paid = all.filter(b => b.kind === 'dividend' && b.symbol === 'KORUUSDT' && b.venue === 'bitget'
    && b.time >= snapshot && b.time < snapshot + 86_400_000);
  const received = !partial && paid.length ? money(paid.reduce((n, b) => n + b.amount, 0)) : null;
  const expected = qty !== null && perShare ? money(qty * perShare) : null;
  const funding = partial ? null : money(all.filter(b => b.kind === 'funding').reduce((n, b) => n + b.amount, 0));
  const note = partial ? '流水不完整或类型不明，待核' : checked < snapshot ? '等待快照' : qty === null ? '快照或归属不明，请核对外仓'
    : expected === null ? '缺少每股金额，请人工核对'
    : received === null ? '未见明确现金股息记录，待核' : expected !== received ? '应收与账户流水有差异' : '账户流水与估算相符';
  return { snapshot, checked, qty, expected, received, funding, note,
    bills: all.sort((a, b) => b.time - a.time).slice(0, 60) };
}
