// One campaign, including earlier fully closed rounds. Shared Binance readers already sign commissions as cash flows.
import { CAP_YT_CAMPAIGN } from '../cap-yt/contracts.ts';
import { readJsonResponse } from '../vendor/response.mjs';
import { anySignal } from '../any-signal.mjs';
import { binanceFunding, binanceTrades, decodeBinanceFunding, decodeBinanceTrades, type HistoryEvent } from './history-records.ts';
import { CYCLE_LOOKBACK_MS, add, compare, divide, magnitude, multiply, newestFirst, sign, subtract } from './positions-cycle.ts';
import { BINANCE_LATEST_WINDOW_MS, latestOpenWindows, millis, MAX_FILLS, SNAPSHOT_SKEW_MS, type HistoryContext } from './positions-history.ts';
import type { AccountHistory, HistoryRow } from './history-cache.ts';
import type { Position } from './positions-types.ts';
import type { CapCash } from '../cap-yt/cash.ts';

const SYMBOL = 'CAPUSDT';
export class CashPending extends Error {}
class PricePending extends CashPending {}

export function capSignature(positions: readonly Position[]) {
  return JSON.stringify(positions.filter(p => p.instrumentId === SYMBOL)
    .map(p => [p.side, p.positionSide, p.quantity, p.entryPrice, p.sourceUpdatedAt]).sort());
}

const mismatch = () => new CashPending('Binance 成交回放与当前仓位不符，请核对活动开始时是否已有仓位');
const minute = (time: number) => Math.floor(time / 60_000) * 60_000;

// A fill crossing zero realizes the old side, but its commission belongs to both sides in proportion to size.
export async function replayCapCash(events: HistoryEvent[], positions: readonly Position[], at: number,
  bnbPrice: (time: number) => Promise<number>): Promise<CapCash> {
  let short = '0', long = '0', average = '0', funding = '0', fees = '0', realized = '0';
  let trades = 0, fundingEvents = 0, bnbEstimated = false;
  let mode: 'net' | 'hedge' | null = null;
  const seen = new Set<string>();
  const tradeTimes = new Set(events.filter(e => e.kind === 'trade').map(e => e.time));
  for (const row of events.sort((a, b) => newestFirst(b, a))) {
    const key = row.kind + '/' + row.id;
    if (seen.has(key) || row.time < CAP_YT_CAMPAIGN.startMs || row.time > at) throw new CashPending('Binance 流水重复或超出统计区间');
    seen.add(key);
    if (row.kind !== 'trade') {
      if (row.kind !== 'funding' || row.currency !== 'USDT') throw new CashPending('资金费结算币种待核');
      if (!sign(row.amount)) continue;
      if (tradeTimes.has(row.time) || (sign(long) && sign(short)) || (!sign(short) && !sign(long))) {
        throw new CashPending('存在无法归属到空单的 Binance 资金费');
      }
      if (sign(short)) { funding = add(funding, row.amount); fundingEvents++; }
      continue;
    }
    const nextMode = row.positionSide === 'net' ? 'net' : 'hedge';
    if (row.symbol !== SYMBOL || (mode && mode !== nextMode && (sign(short) || sign(long)))) throw mismatch();
    mode = nextMode;
    const before = short;
    const buy = row.side === 'buy';
    if (row.positionSide === 'short') short = buy ? subtract(short, row.quantity) : add(short, row.quantity);
    else if (row.positionSide === 'long') long = buy ? add(long, row.quantity) : subtract(long, row.quantity);
    else {
      const net = (buy ? add : subtract)(subtract(long, short), row.quantity);
      short = sign(net) < 0 ? magnitude(net) : '0';
      long = sign(net) > 0 ? net : '0';
    }
    if (sign(short) < 0 || sign(long) < 0) throw mismatch();
    const size = magnitude(subtract(short, before));
    if (!sign(size)) continue;
    if (row.realizedPnl === null || row.fee === null || !row.feeCurrency) throw new CashPending('Binance 成交缺少手续费或平仓盈亏');
    if (!buy) average = divide(add(multiply(before, average), multiply(size, row.price)), short, 18);
    if (buy) realized = add(realized, row.realizedPnl);
    else if (compare(size, row.quantity) === 0 && sign(row.realizedPnl)) throw mismatch();
    let fee = row.fee;
    if (sign(fee) && row.feeCurrency === 'BNB') {
      const price = await bnbPrice(minute(row.time));
      if (!Number.isFinite(price) || price <= 0) throw new CashPending('手续费历史汇率待核');
      fee = multiply(fee, String(price));
      bnbEstimated = true;
    } else if (sign(fee) && row.feeCurrency !== 'USDT') throw new CashPending('手续费币种暂不支持折算');
    fees = add(fees, compare(size, row.quantity) === 0 ? fee : divide(multiply(fee, size), row.quantity, 18));
    trades++;
  }
  const held = positions.filter(p => p.instrumentId === SYMBOL);
  for (const side of ['long', 'short'] as const) {
    const rows = held.filter(p => p.side === side);
    if (rows.length > 1 || compare(rows[0]?.quantity ?? '0', side === 'long' ? long : short)
      || rows.some(p => p.quantityUnit !== 'CAP' || p.pnlCurrency !== 'USDT' || (p.positionSide && (p.positionSide === 'net') !== (mode === 'net')))) throw mismatch();
  }
  const entry = held.find(p => p.side === 'short')?.entryPrice;
  if (entry && compare(magnitude(subtract(average, entry)), '0.00000001') > 0) throw mismatch();
  const netUsd = Number(add(add(fees, funding), realized));
  if (![netUsd, Number(funding), Number(fees), Number(realized)].every(Number.isFinite)) throw mismatch();
  return { at, from: CAP_YT_CAMPAIGN.startMs, fundingUsd: Number(funding), feesUsd: Number(fees), realizedUsd: Number(realized),
    netUsd, trades, fundingEvents, bnbEstimated };
}

// Only public minute-open prices, never authenticated data. Bound work per refresh and retain progress after timeouts.
export function createBnbPriceReader(fetcher: typeof fetch) {
  const prices = new Map<number, number>();
  return (signal: AbortSignal) => {
    let requests = 0;
    return async (time: number) => {
      signal.throwIfAborted();
      const hit = prices.get(time);
      if (hit !== undefined) return hit;
      if (++requests > 12) throw new PricePending('正在回补 BNB 手续费历史汇率');
      try {
        const limit = anySignal([signal], 4_000);
        const url = 'https://api.binance.com/api/v3/klines?symbol=BNBUSDT&interval=1m&limit=1&startTime=' + time;
        const res = await fetcher(url, { signal: limit, redirect: 'error' });
        if (!res.ok) throw new Error();
        const rows = await readJsonResponse(res, { maxBytes: 4096, signal: limit });
        if (!Array.isArray(rows) || rows.length !== 1 || !Array.isArray(rows[0]) || rows[0][0] !== time
          || typeof rows[0][1] !== 'string' || !/^\d+(\.\d+)?$/.test(rows[0][1])) throw new Error();
        const price = Number(rows[0][1]);
        if (!(price > 0) || !Number.isFinite(price)) throw new Error();
        if (prices.size >= MAX_FILLS) prices.delete(prices.keys().next().value!);
        prices.set(time, price);
        return price;
      } catch { throw new PricePending('BNB 手续费历史汇率不可用，稍后重试'); }
    };
  };
}

// Use the same normalized fields for in-memory records and stable windows from the other margin mode.
function evidenceKey(event: HistoryEvent) {
  const canonical = (n: string | null) => n === null ? null : add(n, '0');
  const key = [event.kind, event.id, event.time];
  return JSON.stringify(event.kind === 'trade'
    ? [...key, event.symbol, event.positionSide, event.side, canonical(event.price), canonical(event.quantity),
      canonical(event.realizedPnl), canonical(event.fee), event.feeCurrency]
    : [...key, canonical(event.amount), event.currency]);
}

type Chunk = { source: string; start: number; end: number; data: string; size: number };
const DAY = 86_400_000;
const rowTime = (row: HistoryRow) => millis(row.time);
const overlaps = (a: Chunk, b: { start: number; end: number }) => a.start <= b.end && b.start <= a.end;

// Only the verified account generation owns this scratch data. No callbacks, encrypted account rows or
// network objects survive a request. A partial replay never creates coverage in the shared asset ledger.
class ReplayProgress {
  private chunks: Chunk[] = [];
  private anchor = 0;
  clear() { this.chunks = []; }

  begin(history: AccountHistory, at: number): AccountHistory {
    if (at < this.anchor) this.clear();
    this.anchor = at;
    return {
      check: history.check,
      load: (stream, start, end) => {
        const stable = history.load(stream, start, end);
        // The asset cycle reader may have filled a gap since the previous attempt. Prefer that record.
        this.chunks = this.chunks.filter(c => c.source !== stream.source || !stable.some(s => overlaps(c, s)));
        const local = this.chunks.filter(c => c.source === stream.source && c.end >= start && c.start <= end);
        return [...stable, ...local].sort((a, b) => a.start - b.start);
      },
      discard: (stream, segment) => {
        const i = this.chunks.findIndex(c => c === segment);
        if (i >= 0) this.chunks.splice(i, 1);
        else history.discard(stream, segment);
      },
      save: (stream, start, end, rows) => {
        history.check();
        if (end < start) return;
        let count = this.chunks.reduce((n, c) => n + c.size, 0);
        for (let from = start; from <= end;) {
          const to = Math.min(end, (Math.floor(from / DAY) + 1) * DAY - 1);
          const part = rows.filter(r => rowTime(r) >= from && rowTime(r) <= to);
          count += part.length;
          if (count > MAX_FILLS || this.chunks.length >= 1024) {
            this.clear();
            throw new CashPending('本期 Binance 流水超过回放上限');
          }
          this.chunks.push({ source: stream.source, start: from, end: to, data: JSON.stringify(part), size: part.length });
          from = to + 1;
        }
      },
    };
  }

  commit(history: AccountHistory, scope: string, events: readonly HistoryEvent[]) {
    history.check();
    // Check the entire replay, not just the surviving scratch windows. A parallel reader can merge a
    // stable segment across weekly windows or advance the cutoff into this poll's uncommitted tail.
    const prefix = scope === 'pm-um' ? '/papi/v1/um/' : '/fapi/v1/';
    const uncovered = new Set(this.chunks);
    for (const kind of ['trade', 'funding'] as const) {
      const source = prefix + (kind === 'trade' ? 'userTrades' : 'income');
      const decode = kind === 'trade' ? decodeBinanceTrades : decodeBinanceFunding;
      const stable = history.load({ source, instrument: SYMBOL }, CAP_YT_CAMPAIGN.startMs, this.anchor);
      // replayCapCash orders events chronologically. Stable segments are disjoint and ordered by start.
      const rows = events.filter(e => e.kind === kind);
      let cursor = 0;
      for (const segment of stable) {
        const lo = Math.max(CAP_YT_CAMPAIGN.startMs, segment.start), hi = Math.min(this.anchor, segment.end);
        while (cursor < rows.length && rows[cursor]!.time < lo) cursor++;
        const first = cursor;
        while (cursor < rows.length && rows[cursor]!.time <= hi) cursor++;
        const pending = rows.slice(first, cursor).map(evidenceKey).sort();
        const current = decode(JSON.parse(segment.data), SYMBOL)
          .filter(e => e.time >= lo && e.time <= hi).map(evidenceKey).sort();
        if (current.length !== pending.length || current.some((key, i) => key !== pending[i])) {
          throw new CashPending('并行读取的 Binance 流水不一致，等待重新核对');
        }
        for (const chunk of uncovered) if (chunk.source === source && overlaps(chunk, segment)) uncovered.delete(chunk);
      }
    }
    for (const { source, start, end, data } of uncovered) {
      history.save({ source, instrument: SYMBOL }, start, end, JSON.parse(data), rowTime, this.anchor);
    }
    this.clear();
  }
}

// Evidence is local to the verified account generation. A transient empty page must not turn a cleared round into zero.
export class CapCashEvidence {
  private known = new Set<string>();
  private readonly modes = new Map<string, ReplayProgress>();
  progress(scope: string) {
    let current = this.modes.get(scope);
    if (!current) this.modes.set(scope, current = new ReplayProgress());
    return current;
  }
  check(events: HistoryEvent[], scope: string, other: AccountHistory, at: number) {
    const missing = () => new CashPending('Binance 本期历史记录缺失或保证金模式发生变化，等待完整流水');
    const seen = new Set(events.map(evidenceKey));
    for (const key of this.known) if (!seen.has(key)) throw missing();
    // A different mode may have populated the asset cache before Cap YT was opened or this process started.
    // Require corroborating records in the current replay. Never add the two ledgers together.
    for (const kind of ['trade', 'funding']) {
      const source = (scope === 'um' ? '/papi/v1/um/' : '/fapi/v1/') + (kind === 'trade' ? 'userTrades' : 'income');
      for (const segment of other.load({ instrument: SYMBOL, source }, CAP_YT_CAMPAIGN.startMs, at)) {
        const decode = kind === 'trade' ? decodeBinanceTrades : decodeBinanceFunding;
        for (const row of decode(JSON.parse(segment.data), SYMBOL)) {
          if (row.time < CAP_YT_CAMPAIGN.startMs || row.time > at) continue;
          if (!seen.has(evidenceKey(row))) throw missing();
        }
      }
    }
    return () => { this.known = seen; };
  }
}

export async function readCapCash(ctx: HistoryContext, scope: string, positions: Position[], at: number,
  history: AccountHistory | undefined, bnbPrice: (time: number) => Promise<number>,
  evidence?: { proof: CapCashEvidence; other: AccountHistory }) {
  if (!['um', 'pm-um'].includes(scope) || at < CAP_YT_CAMPAIGN.startMs) throw new CashPending('等待本期 Binance 合约流水');
  // Beyond the guaranteed lookback only already-covered local segments are authoritative, even if an API returns [].
  const bounded: HistoryContext = { now: ctx.now, get(path, params) {
    if (Number(params.startTime) < ctx.now() - CYCLE_LOOKBACK_MS) throw new CashPending('本期早期 Binance 流水存在缺口，已超出安全回溯期');
    return ctx.get(path, params);
  } };
  const all: HistoryEvent[] = [];
  const progress = evidence?.proof.progress(scope) ?? new ReplayProgress();
  const checked = history ? progress.begin(history, at) : undefined;
  const edge = at - SNAPSHOT_SKEW_MS;
  const changed = () => new CashPending('Binance 采样期间仓位发生变化，等待下一轮核对');
  if (positions.some(p => p.instrumentId === SYMBOL && p.sourceUpdatedAt && Date.parse(p.sourceUpdatedAt) >= edge)) throw changed();
  // The latest trade window has no upper bound. Detect even a same-size close/reopen during the position request.
  const next = latestOpenWindows(CAP_YT_CAMPAIGN.startMs, at, BINANCE_LATEST_WINDOW_MS, async (start, end) => {
    const bounds = { start, end, history: checked, anchor: at };
    const trades = await binanceTrades(bounded, scope, SYMBOL, bounds);
    if (trades.some(fill => fill.time >= edge)) throw changed();
    const funding = await binanceFunding(bounded, scope, SYMBOL, { ...bounds, end: end ?? at });
    return [...trades, ...funding];
  });
  for (let page; (page = await next());) {
    all.push(...page);
    if (all.length > MAX_FILLS) throw new CashPending('本期 Binance 流水超过回放上限');
  }
  try {
    const cash = await replayCapCash(all, positions, at, bnbPrice);
    history?.check();
    const remember = evidence?.proof.check(all, scope, evidence.other, at);
    if (history) progress.commit(history, scope, all);
    remember?.();
    return cash;
  } catch (error) {
    if (!(error instanceof PricePending)) progress.clear();
    throw error;
  }
}
