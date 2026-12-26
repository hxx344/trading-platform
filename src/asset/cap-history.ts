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
import { PositionsPermissionError } from './positions-values.ts';
import { cashBoundary, cashStamp, loadCashCheckpoint, saveCashCheckpoint, type CashAccumulator, type CashCheckpoint } from './cap-checkpoint.ts';

const SYMBOL = 'CAPUSDT';
export class CashPending extends Error {}
class PricePending extends CashPending {}

export function capSignature(positions: readonly Position[]) {
  return JSON.stringify(positions.filter(p => p.instrumentId === SYMBOL)
    .map(p => [p.side, p.positionSide, p.quantity, p.quantityUnit, p.pnlCurrency, p.entryPrice, p.sourceUpdatedAt]).sort());
}

const mismatch = () => new CashPending('Binance 成交回放与当前仓位不符，请核对活动开始时是否已有仓位');
const minute = (time: number) => Math.floor(time / 60_000) * 60_000;

type BnbPrice = ((time: number) => Promise<number>) & { prepare?: (times: number[]) => Promise<void> };
function emptyCash(): CashAccumulator {
  return { short: '0', long: '0', average: '0', funding: '0', fees: '0', realized: '0', trades: 0, fundingEvents: 0, bnbEstimated: false, mode: null };
}

// A fill crossing zero realizes the old side, but its commission belongs to both sides in proportion to size.
async function advance(events: HistoryEvent[], at: number, bnbPrice: BnbPrice, initial: CashAccumulator, seen: Set<string>) {
  let { short, long, average, funding, fees, realized, trades, fundingEvents, bnbEstimated, mode } = initial;
  const bnb: { time: number; fee: string; size: string; qty: string }[] = [];
  const tradeTimes = new Set(events.filter(e => e.kind === 'trade').map(e => e.time));
  for (const row of events) {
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
    const fee = row.fee;
    if (sign(fee) && row.feeCurrency === 'BNB') {
      bnb.push({ time: minute(row.time), fee, size, qty: row.quantity });
      bnbEstimated = true;
      trades++;
      continue;
    } else if (sign(fee) && row.feeCurrency !== 'USDT') throw new CashPending('手续费币种暂不支持折算');
    fees = add(fees, compare(size, row.quantity) === 0 ? fee : divide(multiply(fee, size), row.quantity, 18));
    trades++;
  }
  if (bnb.length) await bnbPrice.prepare?.(bnb.map(b => b.time));
  for (const item of bnb) {
    const price = await bnbPrice(item.time);
    if (!Number.isFinite(price) || price <= 0) throw new CashPending('手续费历史汇率待核');
    const fee = multiply(item.fee, String(price));
    fees = add(fees, compare(item.size, item.qty) === 0 ? fee : divide(multiply(fee, item.size), item.qty, 18));
  }
  return { short, long, average, funding, fees, realized, trades, fundingEvents, bnbEstimated, mode };
}

function settle(state: CashAccumulator, positions: readonly Position[], at: number): CapCash {
  const { short, long, average, funding, fees, realized, trades, fundingEvents, bnbEstimated, mode } = state;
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

export async function replayCapCash(events: HistoryEvent[], positions: readonly Position[], at: number, bnbPrice: BnbPrice) {
  events.sort((a, b) => newestFirst(b, a));
  return settle(await advance(events, at, bnbPrice, emptyCash(), new Set()), positions, at);
}

// Only public minute-open prices, never authenticated data. Bound work per refresh and retain progress after timeouts.
export function createBnbPriceReader(fetcher: typeof fetch) {
  const prices = new Map<number, number>();
  return (signal: AbortSignal): BnbPrice => {
    let requests = 0;
    const prepare = async (times: number[]) => {
      signal.throwIfAborted();
      const wanted = [...new Set(times)].filter(t => !prices.has(t)).sort((a, b) => a - b);
      for (let i = 0; i < wanted.length;) {
        const time = wanted[i]!;
        let j = i + 1;
        while (j < wanted.length && wanted[j]! - time < 1000 * 60_000) j++;
        if (++requests > 12) throw new PricePending('正在回补 BNB 手续费历史汇率');
        try {
          const limit = anySignal([signal], 4_000);
          const count = 1 + (wanted[j - 1]! - time) / 60_000;
          const url = 'https://api.binance.com/api/v3/klines?symbol=BNBUSDT&interval=1m&limit=' + count + '&startTime=' + time;
          const res = await fetcher(url, { signal: limit, redirect: 'error' });
          if (!res.ok) throw new Error();
          const rows = await readJsonResponse(res, { maxBytes: 512 * 1024, signal: limit });
          if (!Array.isArray(rows) || rows.length > count) throw new Error();
          const batch = new Map<number, number>();
          for (const row of rows) {
            if (!Array.isArray(row) || !Number.isSafeInteger(row[0]) || row[0] % 60_000 || row[0] < time || row[0] > wanted[j - 1]!
              || batch.has(row[0]) || typeof row[1] !== 'string' || !/^\d+(\.\d+)?$/.test(row[1])) throw new Error();
            const price = Number(row[1]);
            if (!(price > 0) || !Number.isFinite(price)) throw new Error();
            batch.set(row[0], price);
          }
          for (; i < j; i++) {
            const target = wanted[i]!, price = batch.get(target);
            if (!price) throw new Error();
            if (prices.size >= MAX_FILLS) prices.delete(prices.keys().next().value!);
            prices.set(target, price);
          }
        } catch { throw new PricePending('BNB 手续费历史汇率不可用，稍后重试'); }
      }
    };
    return Object.assign(async (time: number) => {
      signal.throwIfAborted();
      if (!prices.has(time)) await prepare([time]);
      return prices.get(time)!;
    }, { prepare });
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

  commit(history: AccountHistory, scope: string, events: readonly HistoryEvent[], start = CAP_YT_CAMPAIGN.startMs) {
    history.check();
    // Check the entire replay, not just the surviving scratch windows. A parallel reader can merge a
    // stable segment across weekly windows or advance the cutoff into this poll's uncommitted tail.
    const prefix = scope === 'pm-um' ? '/papi/v1/um/' : '/fapi/v1/';
    const uncovered = new Set(this.chunks);
    for (const kind of ['trade', 'funding'] as const) {
      const source = prefix + (kind === 'trade' ? 'userTrades' : 'income');
      const decode = kind === 'trade' ? decodeBinanceTrades : decodeBinanceFunding;
      const stable = history.load({ source, instrument: SYMBOL }, start, this.anchor);
      // replayCapCash orders events chronologically. Stable segments are disjoint and ordered by start.
      const rows = events.filter(e => e.kind === kind);
      let cursor = 0;
      for (const segment of stable) {
        const lo = Math.max(start, segment.start), hi = Math.min(this.anchor, segment.end);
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
    for (const { source, start: from, end, data } of uncovered) {
      if (from < start) continue;
      history.save({ source, instrument: SYMBOL }, from, end, JSON.parse(data), rowTime, this.anchor);
    }
    this.clear();
  }
}

// Evidence is local to the verified account generation. A transient empty page must not turn a cleared round into zero.
export class CapCashEvidence {
  private known = new Set<string>();
  private point: CashCheckpoint | null = null;

  checkpoint(history: AccountHistory, other: AccountHistory, scope: string, at: number) {
    // Recent trades have no stable raw window yet. Both margin modes must account for every
    // previously observed event, even if a round opened and closed entirely in the overlap.
    const previous = loadCashCheckpoint(other, scope === 'um' ? 'pm-um' : 'um', at);
    if (previous) {
      for (const key of previous.keys) this.known.add(key);
      for (const key of previous.recent) this.known.add(key);
    }
    const point = this.point?.scope === scope ? this.point : loadCashCheckpoint(history, scope, at);
    if (!point || point.cash.at > at) return null;
    if (cashStamp(history, other, scope, point.through) !== point.stamp) {
      // Replaying a changed ledger after a restart still has to explain previously verified events.
      for (const key of [...point.keys, ...point.recent]) this.known.add(key);
      return null;
    }
    return point;
  }
  remember(point: CashCheckpoint) {
    this.point = point;
    this.known = new Set([...point.keys, ...point.recent]);
  }
  canRestore(point: CashCheckpoint) {
    if (!this.known.size) return true;
    const seen = new Set([...point.keys, ...point.recent]);
    return [...this.known].every(key => seen.has(key));
  }
  private readonly modes = new Map<string, ReplayProgress>();
  progress(scope: string) {
    let current = this.modes.get(scope);
    if (!current) this.modes.set(scope, current = new ReplayProgress());
    return current;
  }
  check(events: HistoryEvent[], scope: string, other: AccountHistory, at: number, point?: CashCheckpoint | null) {
    const missing = () => new CashPending('Binance 本期历史记录缺失或保证金模式发生变化，等待完整流水');
    const seen = new Set([...(point?.keys ?? []), ...events.map(evidenceKey)]);
    for (const key of point?.recent ?? []) if (!seen.has(key)) throw missing();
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

// A displayed hit always retains the original sampling time. The caller verifies live account,
// position generation and permission before using this private result, including after a restart.
export function restoreCapCash(history: AccountHistory, other: AccountHistory, positions: readonly Position[], at: number,
  proof: CapCashEvidence, scope: string) {
  const point = proof.checkpoint(history, other, scope, at);
  if (!point || at - point.cash.at >= 60_000 || point.signature !== capSignature(positions) || !proof.canRestore(point)) return null;
  history.check();
  proof.remember(point);
  return point.cash;
}

export async function readCapCash(ctx: HistoryContext, scope: string, positions: Position[], at: number,
  history: AccountHistory | undefined, bnbPrice: BnbPrice,
  evidence?: { proof: CapCashEvidence; other: AccountHistory; onDenied?: (error: PositionsPermissionError) => void }) {
  if (!['um', 'pm-um'].includes(scope) || at < CAP_YT_CAMPAIGN.startMs) throw new CashPending('等待本期 Binance 合约流水');
  // Beyond the guaranteed lookback only already-covered local segments are authoritative, even if an API returns [].
  let refused: PositionsPermissionError | undefined;
  const bounded: HistoryContext = { now: ctx.now, async get(path, params) {
    if (refused) throw refused;
    if (Number(params.startTime) < ctx.now() - CYCLE_LOOKBACK_MS) throw new CashPending('本期早期 Binance 流水存在缺口，已超出安全回溯期');
    try { return await ctx.get(path, params); }
    catch (error) {
      // Revoke before the sibling request settles. Its abort and any further pagination are
      // independent of how quickly the transport reports a cancellation.
      if (error instanceof PositionsPermissionError && !refused) {
        refused = error;
        evidence?.onDenied?.(error);
      }
      throw error;
    }
  } };
  const point = history && evidence ? evidence.proof.checkpoint(history, evidence.other, scope, at) : null;
  const start = point ? point.through + 1 : CAP_YT_CAMPAIGN.startMs;
  const all: HistoryEvent[] = [];
  const progress = evidence?.proof.progress(scope) ?? new ReplayProgress();
  const checked = history ? progress.begin(history, at) : undefined;
  const edge = at - SNAPSHOT_SKEW_MS;
  const changed = () => new CashPending('Binance 采样期间仓位发生变化，等待下一轮核对');
  if (positions.some(p => p.instrumentId === SYMBOL && p.sourceUpdatedAt && Date.parse(p.sourceUpdatedAt) >= edge)) throw changed();
  // The latest trade window has no upper bound. Detect even a same-size close/reopen during the position request.
  const next = latestOpenWindows(start, at, BINANCE_LATEST_WINDOW_MS, async (start, end) => {
    const bounds = { start, end, history: checked, anchor: at };
    // Different rate-limit buckets. Drain both branches before releasing this account's scratch
    // windows. A late permission denial takes priority over an earlier transient error.
    const [trades, funding] = await Promise.allSettled([
      binanceTrades(bounded, scope, SYMBOL, bounds),
      binanceFunding(bounded, scope, SYMBOL, { ...bounds, end: end ?? at }),
    ]);
    for (const result of [trades, funding]) {
      if (result.status === 'rejected' && result.reason instanceof PositionsPermissionError) throw result.reason;
    }
    if (trades.status === 'rejected') throw trades.reason;
    if (funding.status === 'rejected') throw funding.reason;
    if (trades.value.some(fill => fill.time >= edge)) throw changed();
    return [...trades.value, ...funding.value];
  });
  for (let page; (page = await next());) {
    all.push(...page);
    if (all.length + (point?.ids.length ?? 0) > MAX_FILLS) throw new CashPending('本期 Binance 流水超过回放上限');
  }
  try {
    all.sort((a, b) => newestFirst(b, a));
    const through = cashBoundary(at);
    const ids = new Set(point?.ids);
    const stable = all.filter(row => row.time <= through);
    const tail = all.slice(stable.length);
    const state = await advance(stable, at, bnbPrice, point?.state ?? emptyCash(), ids);
    const cash = settle(await advance(tail, at, bnbPrice, state, new Set(ids)), positions, at);
    history?.check();
    if (history && evidence && point && cashStamp(history, evidence.other, scope, point.through) !== point.stamp) {
      throw new CashPending('并行读取的 Binance 流水不一致，等待重新核对');
    }
    const remember = evidence?.proof.check(all, scope, evidence.other, at, point);
    if (history) progress.commit(history, scope, all, start);
    remember?.();
    if (history && evidence && (ids.size || tail.length)) {
      const stamp = cashStamp(history, evidence.other, scope, through);
      if (stamp) {
        const next: CashCheckpoint = { scope, through, cash, state, stamp, signature: capSignature(positions),
          keys: [...(point?.keys ?? []), ...stable.map(evidenceKey)], ids: [...ids], recent: tail.map(evidenceKey) };
        saveCashCheckpoint(history, next);
        evidence.proof.remember(next);
      }
    }
    return cash;
  } catch (error) {
    if (!(error instanceof PricePending)) progress.clear();
    throw error;
  }
}
