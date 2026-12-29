import Decimal from '../vendor/decimal.mjs';
import type { RecentExecutions } from './ledger.ts';
import { intentSymbol, isLegacyVenue, parseSymbolInfo } from './pair.ts';
import { isMarketOrderVenue, type Order } from './types.ts';

const D = Decimal.clone({ precision: 64 });
const positive = (v: unknown) => typeof v === 'string' && /^\d{1,40}(?:\.\d{1,60})?$/.test(v) && new D(v).gt(0)
  ? new D(v) : null;
const lead = /^cx-([mrf])-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;
const follow = /^cx-(i|h|br)-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})-[0-9a-f]{16}$/;

export interface HedgeQuality {
  batches: number;
  firstFilled: number;
  filled: number;
  rollback: number;
  unverified: number;
  priced: number;
  meanBps: string | null;
  worstBps: string | null;
  limited: boolean;
}

interface Batch {
  rowid: number;
  first: Order;
  hedges: Order[];
  rollback: boolean;
  conflict: boolean;
}

// 原号查询已经核验 FOK 和旧场所的 KORU，入账时会省略这两个默认字段。
function symbolOf(o: Order) {
  if (!o.symbol && !(o.symbol === undefined && isLegacyVenue(o.venue))) return;
  const symbol = intentSymbol(o);
  return parseSymbolInfo(symbol)?.venue === o.venue ? symbol : undefined;
}

function settled(o: Order) {
  const qty = positive(o.qty);
  const market = o.orderType === 'MARKET' && o.text.startsWith('cx-i-') && o.tif === 'IOC' &&
    o.price === '' && isMarketOrderVenue(o.venue);
  if (!qty || !o.id || !o.terminal || (!market && (o.orderType ?? 'LIMIT') !== 'LIMIT') ||
      !symbolOf(o) || !['BUY', 'SELL'].includes(o.side)) return false;
  const filled = positive(o.filled);
  if (!filled) return /^0(?:\.0+)?$/.test(o.filled) && ['CANCELLED', 'REJECT', 'FAIL'].includes(o.status);
  return o.status === 'FILLED' ? filled.eq(qty) : o.status === 'CANCELLED' && filled.lte(qty);
}

// 对冲目标取这批第一张已入账对冲委托量。两腿的合约单位、名义配比可能不同。
// 拆单按基准名义加权，每批在跨合约统计中权重相同。价格缺失不改变数量口径。
function measure(batch: Batch) {
  const { first, hedges } = batch;
  const base = hedges[0];
  if (batch.conflict || !base || symbolOf(base) === symbolOf(first) || !settled(first)) return;
  const seen = new Set<string>();
  let qty = new D(0), reference = new D(0), cost = new D(0), complete = true;
  for (const o of hedges) {
    if (!settled(o) || symbolOf(o) !== symbolOf(base) || o.side !== base.side || o.reduceOnly !== first.reduceOnly ||
        seen.has(o.id) || qty.plus(o.qty).gt(base.qty)) return;
    seen.add(o.id);
    if (new D(o.filled).isZero()) continue;
    qty = qty.plus(o.filled);
    const ref = positive(o.hedgeReferencePx);
    const px = positive(o.average);
    if (!ref || !px) { complete = false; continue; }
    reference = reference.plus(ref.times(o.filled));
    cost = cost.plus(px.minus(ref).times(o.filled).times(o.side === 'BUY' ? 1 : -1));
  }
  if (batch.rollback && qty.eq(base.qty)) return;
  return {
    firstFilled: new D(base.filled).eq(base.qty),
    filled: qty.eq(base.qty),
    slippage: complete && reference.gt(0) ? cost.times(10000).div(reference) : null,
  };
}

// 账户记录跨组合展示，配对则严格限在本次绑定、同一个组合、任务与批号内。
function aggregate(recent: RecentExecutions, binding: string, floor: number) {
  const batches: Batch[] = [];
  for (const entries of recent.groups.values()) {
    const byKey = new Map<string, Batch>();
    for (const { rowid, jobId, order, binding: owner, hedgeConflict } of entries) {
      if (rowid <= floor || rowid < recent.contiguousFrom || !jobId || binding !== owner) continue;
      const start = lead.exec(order.text);
      const next = start ? null : follow.exec(order.text);
      if (!start && !next) continue;
      const key = jobId + '/' + (start ?? next)![2];
      const found = byKey.get(key);
      if (start) {
        if (found) { found.conflict = true; continue; }
        if (!positive(order.filled)) continue;
        const expected = start[1] === 'f' ? 'FOK' : start[1] === 'r' ? 'RPI' : 'POC';
        const batch: Batch = { rowid, first: order, hedges: [], rollback: false, conflict: !!hedgeConflict || (order.tif ?? 'FOK') !== expected };
        batches.push(batch);
        byKey.set(key, batch);
      } else if (found) {
        if (hedgeConflict) found.conflict = true;
        if (next![1] === 'br') {
          if (!settled(order) || symbolOf(order) !== symbolOf(found.first) || !order.reduceOnly ||
              order.side === found.first.side) found.conflict = true;
          else if (positive(order.filled)) found.rollback = true;
        } else {
          if ((order.tif ?? 'FOK') !== (next![1] === 'h' ? 'FOK' : 'IOC')) found.conflict = true;
          found.hedges.push(order);
        }
      }
    }
  }
  const sample = batches.sort((a, b) => b.rowid - a.rowid).slice(0, 100);
  const result: HedgeQuality = {
    batches: sample.length, firstFilled: 0, filled: 0, rollback: 0, unverified: 0, priced: 0,
    meanBps: null, worstBps: null, limited: batches.length > 100 || recent.contiguousFrom > floor + 1,
  };
  let sum = new D(0), worst: InstanceType<typeof D> | null = null;
  for (const batch of sample) {
    const outcome = measure(batch);
    if (batch.rollback && !batch.conflict) result.rollback++;
    else if (!outcome) result.unverified++;
    if (outcome?.firstFilled) result.firstFilled++;
    if (outcome?.filled) result.filled++;
    if (outcome?.slippage) {
      sum = sum.plus(outcome.slippage);
      worst = worst ? D.max(worst, outcome.slippage) : outcome.slippage;
      result.priced++;
    }
  }
  result.meanBps = result.priced ? sum.div(result.priced).toFixed(4) : null;
  result.worstBps = worst?.toFixed(4) ?? null;
  return result;
}

// 账本每次入账、裁剪和换绑都会作废 groups。仅在展开账户记录后计算。
const cache = new WeakMap<RecentExecutions['groups'], { binding: string; floor: number; value: HedgeQuality }>();
export function hedgeQuality(recent: RecentExecutions, binding: string, floor?: number): HedgeQuality | undefined {
  if (!binding || floor === undefined || !Number.isSafeInteger(floor) || floor < 0) return;
  const previous = cache.get(recent.groups);
  if (previous?.binding === binding && previous.floor === floor) return previous.value;
  const value = aggregate(recent, binding, floor);
  cache.set(recent.groups, { binding, floor, value });
  return value;
}
