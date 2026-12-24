import { fromUnits, units } from '../../decimal.ts';
import { intentSymbol } from '../../crossex/pair.ts';
import type { CrossExService } from '../../crossex/service.ts';
import type { BitgetKoruEngine, BitgetKoruOrderFill } from '../../exdiv-arb/bitget-koru/types.ts';
import { positionLedger } from './position-ledger.ts';
import { round2, type StrategyAttributionRow } from './types.ts';

type Ledger = ReturnType<typeof positionLedger>;
type CrossOrders = ReturnType<CrossExService['performanceOrders']>;
type FourOrders = ReturnType<NonNullable<BitgetKoruEngine['performanceOrders']>>;
const inRange = (at: number, start: number | null, end: number) => (start === null || at >= start) && at <= end;
const usd = (n: bigint) => round2(Number(fromUnits(n)));

function project(row: StrategyAttributionRow, book: Ledger, fees: bigint | null) {
  const aliases = new Map<string, string>();
  book.apply(row, (id, venue) => {
    if (!aliases.has(id)) aliases.set(id, venue + ' · ' + (aliases.size + 1));
    return aliases.get(id)!;
  });
  row.tradeCount = book.count;
  row.feesUsd = null;
  if (row.turnoverUsd != null && fees !== null) {
    row.feesUsd = usd(fees);
    if (row.grossPnlUsd !== null) row.afterFeesUsd = round2(row.grossPnlUsd - row.feesUsd);
  }
  if (book.count && fees === null) row.notes.push('成交回执缺手续费或币种，扣费后金额待核');
  row.notes.push('成交扣费额含窗口内开平仓手续费，不含资金费、股息和浮盈，未并入净额');
}

export function applyCrossOrders(row: StrategyAttributionRow, source: CrossOrders, start: number | null, end: number) {
  const { orders, owned, account, pending, gap } = source;
  const ledger = positionLedger(start, end, gap || pending);
  row.notes = ['按当前绑定、合约与委托终态时间重放，笔数为有成交的委托数'];
  if (gap) row.notes.push('历史已裁剪或有旧任务缺少绑定代次，无法确认完整期初');
  if (pending) row.notes.push('存在待核委托或未完成批次');
  let fees = 0n, feeKnown = true;
  const seen = new Set<string>();
  for (const o of orders) {
    const symbol = intentSymbol(o);
    if (!o.terminal || !['BUY', 'SELL'].includes(o.side) || typeof o.reduceOnly !== 'boolean' ||
        units(o.filled) < 0n || units(o.filled) > units(o.qty)) ledger.invalidate();
    if (!units(o.filled)) continue;
    const id = JSON.stringify([o.venue, symbol, o.id]);
    if (!o.id || seen.has(id)) { ledger.invalidate(); continue; }
    seen.add(id);
    ledger.add({
      account: o.venue, venue: o.venue, symbol,
      side: (o.side === 'BUY') !== o.reduceOnly ? 'long' : 'short',
      qty: o.filled, price: o.average, time: o.at, close: o.reduceOnly,
      uncertain: !symbol.endsWith('_USDT') && !symbol.endsWith('_USDC'),
    });
    if (inRange(o.at, start, end)) {
      if (!o.fee || (units(o.fee) !== 0n && !['USDT', 'USDC', 'USD', 'USDG'].includes(o.feeCoin ?? ''))) feeKnown = false;
      else fees += units(o.fee);
    }
  }
  // 只对账当前模块归属，不把全户的其他保证金和浮盈分配给本策略。
  const held = new Map<string, bigint>();
  for (const lot of ledger.lots.values()) if (lot.qty) {
    if (held.has(lot.symbol)) ledger.invalidate();
    held.set(lot.symbol, lot.side === 'long' ? lot.qty : -lot.qty);
  }
  for (const s of new Set([...held.keys(), ...Object.keys(owned)])) {
    if ((held.get(s) ?? 0n) !== units(owned[s] ?? '0')) ledger.invalidate();
  }
  project(row, ledger, feeKnown ? fees : null);
  if (!held.size || ledger.invalid || [...ledger.lots.values()].some(l => l.uncertain)) return;
  if (!account || !Number.isSafeInteger(account.at) || account.at > end || end - account.at > 90_000 ||
      orders.some(o => units(o.filled) > 0n && o.at > account.at)) {
    row.notes.push('缺成交后 90 秒内有效的本地仓位快照，浮盈与保证金待核');
    return;
  }
  let margin = 0n, unrealized = 0n, marginsKnown = true, unrealizedKnown = true;
  for (const [symbol, qty] of held) {
    const detail = account.positionDetailsBySymbol?.[symbol];
    if (!detail || units(detail.qty) !== qty || units(account.positionsBySymbol?.[symbol] ?? '0') !== qty) {
      row.notes.push('场所仓位与归属无法逐腿核对，浮盈与保证金待核');
      return;
    }
    if (detail.initialMargin === undefined || units(detail.initialMargin) < 0n) marginsKnown = false;
    else margin += units(detail.initialMargin);
    if (detail.unrealizedPnl === undefined) unrealizedKnown = false;
    else unrealized += units(detail.unrealizedPnl);
  }
  row.marginUsd = marginsKnown ? usd(margin) : null;
  row.unrealizedUsd = unrealizedKnown ? usd(unrealized) : null;
  row.sampledAt = account.at;
}

export function applyFourOrders(row: StrategyAttributionRow, source: FourOrders, start: number | null, end: number) {
  const ledger = positionLedger(start, end, source.gap);
  row.notes = ['按四腿独立库逐笔重放。历史回执缺成交时间时可能沿用采集时间，旧 OKX 缺费记录可能为零'];
  const events: { account: string; venue: string; fill: BitgetKoruOrderFill; close: boolean }[] = [];
  const seen = new Set<string>();
  let fees = 0n;
  let unknownFee = false;
  for (const o of source.orders) {
    if (!['filled','canceled','expired','not_sent','rejected'].includes(o.status) ||
        o.ownerConflict || typeof o.reduceOnly !== 'boolean') ledger.invalidate();
    let qty = 0n, quote = 0n, fee = 0n;
    const account = JSON.stringify([o.venue, o.uid]);
    for (const [key, f] of Object.entries(o.fillsByTradeId)) {
      const id = JSON.stringify([account, f.symbol, f.tradeId]);
      if (!o.uid || !f.tradeId || key !== f.tradeId || seen.has(id) || !f.ordId || f.ordId !== o.remoteOrdId ||
          f.symbol !== o.symbol || !['buy', 'sell'].includes(f.side) || f.side !== o.side || units(f.qty) <= 0n ||
          (units(f.fee) && f.feeCcy !== 'USDT')) { ledger.invalidate(); continue; }
      seen.add(id);
      qty += units(f.qty);
      quote += units(f.qty) * units(f.price);
      fee += units(f.fee);
      events.push({ account, venue: o.venue, fill: f, close: o.reduceOnly });
    }
    if (qty !== units(o.filledQty) || qty !== units(o.bookedFilledQty) || qty > units(o.qty) ||
        quote !== BigInt(o.bookedQuoteUnits ?? '0') || fee !== units(o.bookedFee) || fee !== units(o.fee)) ledger.invalidate();
  }
  for (const { account, venue, fill: f, close } of events.sort((a, b) => a.fill.ts - b.fill.ts)) {
    ledger.add({ account, venue, symbol: f.symbol, qty: f.qty, price: f.price, time: f.ts, close,
      side: (f.side === 'buy') !== close ? 'long' : 'short' });
    if (inRange(f.ts, start, end)) {
      fees -= units(f.fee);
      if (venue === 'okx' && !units(f.fee)) unknownFee = true;
    }
  }
  project(row, ledger, unknownFee ? null : fees);
}
