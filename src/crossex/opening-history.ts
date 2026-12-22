import Decimal from '../vendor/decimal.mjs';
import { analyzeCrossExHistory, balancePrefix, type HistorySummary } from './history.ts';
import { historyRepairBatches } from './history-repairs.ts';
import { conflict } from './ledger.ts';
import { intentSymbol, openOrderSide, resolvePair } from './pair.ts';
import { isMarketOrder } from './types.ts';
import type { CrossExClient, HistoryKind, HistoryPageReply, Job, LegSpec, Order, Trade } from './types.ts';

const D = Decimal.clone({ precision: 64 });
const MAX_PAGES = 50;
const PAGE_SIZE = 100;
const BATCH_PAGES = 5;
export const OPENING_ORDER_LIMIT = 10_000;

export interface OpeningSummary extends HistorySummary {
  quoteCoin: string;
  spreadLossInQuote: string;
}

export interface OpeningHistoryPage {
  jobId: string;
  bindingVersion: string;
  orderCount: number;
  coveredOrders: number;
  tradeCount: number;
  page: number;
  pages: number;
  trades: Trade[];
  more: boolean;
  retryable: boolean;
  issue: string | null;
  summary: OpeningSummary | null;
}

type Target = { order: Order; received: InstanceType<typeof D>; feesKnown: boolean };
type Stream = {
  leg: LegSpec;
  byId: Map<string, Target>;
  byText: Map<string, Target>;
  kind: HistoryKind;
  next: number;
  pagesRead: number;
  seen: Map<string, string>;
  done: boolean;
  issue: string | null;
};

function hasFee(row: Order | Trade): boolean {
  return row.fee !== undefined && (!!row.feeCoin || new D(row.fee).isZero());
}

function invalid() {
  return conflict('本次开仓的成交与原单不一致，无法确认实际成本');
}

function streamFor(leg: LegSpec, orders: Order[], done: string): Stream {
  const byId = new Map<string, Target>(), byText = new Map<string, Target>();
  let total = new D(0);
  for (const order of orders) {
    if (intentSymbol(order) !== leg.symbol) continue;
    if (order.venue !== leg.venue || order.side !== openOrderSide(leg.side) || order.reduceOnly ||
        !order.terminal || !order.id || !order.text || byId.has(order.id) || byText.has(order.text)) throw invalid();
    const target = { order, received: new D(0), feesKnown: true };
    byId.set(order.id, target);
    byText.set(order.text, target);
    total = total.plus(order.filled);
  }
  if (!total.eq(done)) throw conflict('本次开仓的终态委托记录不全，无法确认实际成本');
  return { leg, byId, byText, kind: 'trades', next: 1, pagesRead: 0, seen: new Map(), done: false, issue: null };
}

const covered = (t: Target) => t.received.eq(t.order.filled);
const needsOrderFee = (t: Target) => !hasFee(t.order) && (!covered(t) || !t.feesKnown);

// The order ID is scoped to a venue and contract. If a fill supplies both references they must agree.
function acceptRow(stream: Stream, row: Trade | Order, trades: Trade[]) {
  const id = 'filled' in row ? row.id : row.orderId;
  const byId = id ? stream.byId.get(id) : undefined;
  const byText = row.text ? stream.byText.get(row.text) : undefined;
  const target = byId ?? byText;
  if (!target) return;
  const order = target.order;
  if ((id && byId !== target) || (row.text && byText !== target) || row.side !== order.side) throw invalid();
  if ('filled' in row) {
    if (!row.terminal || row.reduceOnly !== order.reduceOnly || !new D(row.filled).eq(order.filled) ||
        !new D(row.qty).eq(order.qty) || (row.tif ?? 'FOK') !== (order.tif ?? 'FOK') ||
        isMarketOrder(row) !== isMarketOrder(order) || (!isMarketOrder(order) && !new D(row.price).eq(order.price))) throw invalid();
    if (needsOrderFee(target) && hasFee(row)) target.order = { ...order, fee: row.fee, feeCoin: row.feeCoin };
    return;
  }
  if (!isMarketOrder(order)) {
    const diff = new D(row.price).cmp(order.price);
    if (order.side === 'BUY' ? diff > 0 : diff < 0) throw invalid();
  }
  target.received = target.received.plus(row.qty);
  if (target.received.gt(order.filled)) throw invalid();
  target.feesKnown &&= hasFee(row);
  trades.push({ ...row, orderId: order.id });
}

function acceptPage(stream: Stream, page: HistoryPageReply, trades: Trade[]) {
  const { headers: h, rawCount, rows } = page;
  const offset = (stream.next - 1) * PAGE_SIZE;
  if (page.foreignVenueCount || page.nonKoruCount || rawCount !== rows.length || rawCount > PAGE_SIZE ||
      h.headerInvalid || h.hasContentRange || (h.offset !== null && h.offset !== offset) ||
      (h.limit !== null && (h.limit < rawCount || (rawCount < PAGE_SIZE && h.limit <= rawCount))) ||
      (h.total !== null && (h.total < offset + rawCount || (rawCount < PAGE_SIZE && h.total > offset + rawCount)))) {
    stream.issue = '交易所分页信息不一致';
    return;
  }
  const before = stream.seen.size;
  for (const row of rows) {
    if (row.venue !== stream.leg.venue || intentSymbol(row) !== stream.leg.symbol ||
        ('filled' in row) !== (stream.kind === 'orders')) throw invalid();
    const previous = stream.seen.get(row.id);
    const value = JSON.stringify(row);
    if (previous !== undefined) {
      if (previous !== value) throw invalid();
      continue;
    }
    stream.seen.set(row.id, value);
    acceptRow(stream, row, trades);
  }
  const targets = [...stream.byId.values()];
  const found = stream.kind === 'trades' ? targets.every(covered) : !targets.some(needsOrderFee);
  const exhausted = rawCount < PAGE_SIZE || h.total === offset + rawCount;
  if (!found && !exhausted && stream.seen.size === before) stream.issue = '历史翻页没有新增记录';
  if (!found && !exhausted && stream.next >= MAX_PAGES) stream.issue = '已达自动补查页数上限';
  stream.next++;
  if (!found && !exhausted) return;
  if (stream.kind === 'trades' && targets.some(needsOrderFee)) {
    stream.kind = 'orders';
    stream.next = 1;
    stream.seen.clear();
  } else {
    stream.done = true;
    stream.seen.clear();
  }
}

export function createOpeningScan(job: Job, executions: Order[]) {
  if (executions.length > OPENING_ORDER_LIMIT) throw conflict('本次开仓委托超过自动核对上限');
  const pair = resolvePair(job.plan);
  const repairBatches = historyRepairBatches(executions.map(order => ({ jobId: job.id, order })), executions);
  const orders = executions.filter(o => new D(o.filled).gt(0) && (!balancePrefix.test(o.text) || repairBatches[o.text]));
  const streams = [pair.legA, pair.legB].map(leg => streamFor(leg, orders, job.done));
  const targets = streams.flatMap(s => [...s.byId.values()]);
  if (targets.length !== orders.length) throw invalid();
  const trades: Trade[] = [];
  let summary: OpeningSummary | null = null;
  let issue: string | null = null;
  let finished = false;

  async function advance(api: CrossExClient, current: () => boolean, now: () => number) {
    if (finished) return;
    const deadline = now() + 12_000;
    const read = api.historyPage;
    if (!read) throw conflict('当前连接不支持成交补查');
    await Promise.all(streams.map(async stream => {
      for (let i = 0; i < BATCH_PAGES && !stream.done && !stream.issue && now() < deadline; i++) {
        if (!current()) throw conflict('开仓任务已变化，请刷新');
        const reply = await read(stream.kind, stream.leg.venue, stream.next, stream.leg.symbol);
        if (!current()) throw conflict('开仓任务已变化，请刷新');
        acceptPage(stream, reply, trades);
        stream.pagesRead++;
      }
    }));
    if (!streams.every(s => s.done || s.issue)) return;
    // Scope the analysis IDs too. The general account history matcher indexes raw order/trade IDs.
    const scoped = (row: Order | Trade, id: string) => intentSymbol(row) + ':' + id;
    const result = analyzeCrossExHistory(
      targets.map(({ order }) => ({ ...order, id: scoped(order, order.id) })),
      trades.map(t => ({ ...t, id: scoped(t, t.id), orderId: scoped(t, t.orderId!) })),
      { repairBatches },
    );
    const completePairs = !result.unmatched.length && result.summary.pairedQty !== null && new D(result.summary.pairedQty).eq(job.done);
    // The account-wide summary only aggregates USDT. Here every batch has the same quote.
    const quoteCoin = result.pairs[0]?.quoteCoin ?? 'USDT';
    if (result.pairs.some(p => (p.quoteCoin ?? 'USDT') !== quoteCoin)) throw invalid();
    summary = completePairs ? {
      ...result.summary, quoteCoin,
      spreadLossInQuote: result.summary.totalSpreadLoss ?? result.pairs.reduce((sum, p) => sum.plus(p.spreadLoss), new D(0)).toFixed(),
    } : null;
    issue = streams.find(s => s.issue)?.issue ?? (!completePairs ? '原单批次未能完整关联'
      : !targets.every(covered) ? '逐笔成交尚未补齐，暂按终态委托补算'
      : !summary?.pairedFees.complete ? '交易所尚未返回全部手续费'
      : summary.pairedFees.hasUnknownCoin ? '部分手续费币种未知' : null);
    trades.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
    finished = true;
  }

  function result(bindingVersion: string, requested: number): OpeningHistoryPage {
    const pages = Math.max(1, Math.ceil(trades.length / 50));
    const page = Math.min(pages, requested);
    return {
      bindingVersion, jobId: job.id, orderCount: targets.length, coveredOrders: targets.filter(covered).length,
      tradeCount: trades.length, page, pages, trades: finished ? trades.slice((page - 1) * 50, page * 50) : [],
      more: !finished, issue, summary,
      retryable: finished && !!issue && streams.every(s => !s.issue && s.pagesRead <= BATCH_PAGES),
    };
  }
  return { advance, result };
}
