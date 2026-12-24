import { anySignal } from '../../any-signal.mjs';
import { cmp, floorToStep, fromUnits, isZero, min, mul, sub, units } from '../../decimal.ts';
import { budgetOf, legRule, sharedStep } from './execution.ts';
import { sleepAbortable } from './order-runner.ts';
import { divFloorToStep, findLegQuote, minimumPrice, numberToDecimal, referencePriceOfLeg } from './pricing.ts';
import {
  ALL_SYMBOLS, KORU_SYMBOL, type BitgetKoruConfig, type BitgetKoruJob, type BitgetKoruMarketView,
  type BitgetKoruPreviewLeg as Leg, type BitgetKoruSymbol, type ParallelProgress,
} from './types.ts';

export type Group = 'koru' | 'hynix';
type Market = Pick<BitgetKoruMarketView, 'legs'>;
type Shares = Record<BitgetKoruSymbol, string>;
export type Pair = { maker: Leg; hedge: Leg };
export const groupOf = (sym: BitgetKoruSymbol): Group => sym === KORU_SYMBOL ? 'koru' : 'hynix';
export const direction = (leg: Leg) => (leg.symbol === KORU_SYMBOL) !== leg.reduceOnly ? 1 : -1;

export function pairsFor(legs: Leg[]): Pair[] {
  const result: Pair[] = [];
  for (const symbol of ALL_SYMBOLS) {
    const group = legs.filter(l => l.symbol === symbol);
    if (!group.length) continue;
    const maker = group.find(l => l.orderType === 'post_only');
    const hedge = group.find(l => l.orderType === 'market');
    if (group.length !== 2 || !maker || !hedge || maker.venue === hedge.venue || maker.side === hedge.side
      || maker.reduceOnly !== hedge.reduceOnly || cmp(maker.shares, hedge.shares) !== 0) {
      throw new Error(`${symbol} 挂单与市价对冲须跨所等股、反向且开平一致`);
    }
    result.push({ maker, hedge });
  }
  return result;
}

// 以两所相同的标记基准折算单边股数。未对冲的一侧只增加最坏敞口，不能预支另一组的成交。
// 每个品种最多一张 Maker。市价量严格包含在已记 Maker 的差额内，不再重复加一次。
export function deviationRisk(
  cfg: BitgetKoruConfig, market: Market, owned: { bitget: Shares; binance: Shares },
  available: number, orders: BitgetKoruJob['orders'], symbols: Set<BitgetKoruSymbol>, reduceOnly = false,
) {
  const r = cfg.hynixRatio;
  const prices = new Map<BitgetKoruSymbol, number>();
  let current = 0, low = 0, high = 0;
  // L084 只减需遵守用户偏离上限，但不占用新增保证金。
  const limit = reduceOnly ? cfg.maxDeviationUsd : Math.min(cfg.maxDeviationUsd, Math.max(0, available) /
    (Math.max(1, r) * Math.max(0.05, cfg.lagDropPct / 100)));
  if (!Number.isFinite(limit)) throw new Error('缺少双方可用保证金');
  for (const sym of ALL_SYMBOLS) {
    const bg = Number(owned.bitget[sym]), bn = Number(owned.binance[sym]);
    if (!symbols.has(sym) && !bg && !bn) continue;
    if (!r && sym !== KORU_SYMBOL && (bg || bn)) {
      throw new Error('存在存量海力士护盾，请在配置中恢复原目标倍数（大于 0）并保存，再重新预览配对只减平仓');
    }
    const a = referencePriceOfLeg(findLegQuote(market, 'bitget', sym));
    const b = referencePriceOfLeg(findLegQuote(market, 'binance', sym));
    if (!a || !b) throw new Error(`${sym} 缺少偏离参考价`);
    const px = (a + b) / 2;
    const value = sym === KORU_SYMBOL ? px : r ? -px / r : 0;
    prices.set(sym, Math.abs(value));
    let minQty = Math.min(bg, bn), maxQty = Math.max(bg, bn);
    for (const o of orders) {
      if (o.orderType !== 'post_only' || o.symbol !== sym || !['intent', 'working', 'partially_filled', 'uncertain'].includes(o.status)) continue;
      const pending = Number(sub(o.qty, o.bookedFilledQty));
      if (o.reduceOnly) minQty -= pending;
      else maxQty += pending;
    }
    current += value * Number(owned[cfg.makerVenue][sym]);
    low += Math.min(value * minQty, value * maxQty);
    high += Math.max(value * minQty, value * maxQty);
  }
  return {
    deviationUsd: r ? current : null,
    effectiveLimitUsd: r ? limit : null,
    unit: (sym: BitgetKoruSymbol) => prices.get(sym)!,
    // 正向只看最高值，反向只看最低值。落后组即使在界外也可向安全方向推进。
    worst: (leg: Leg) => direction(leg) === 1 ? high : -low,
    room: (leg: Leg) => r ? limit - (direction(leg) === 1 ? high : -low) : Infinity,
  };
}
export type Risk = ReturnType<typeof deviationRisk>;

export function progressFor(cfg: BitgetKoruConfig, batches: Leg[][], risk: Risk): ParallelProgress {
  const make = (group: Group) => ({
    completed: 0, total: batches.filter(batch => batch.some(l => groupOf(l.symbol) === group)).length,
    nextAt: null, pauseReason: null,
  });
  return {
    makerVenue: cfg.makerVenue, maxDeviationUsd: cfg.maxDeviationUsd, resumeDeviationUsd: cfg.resumeDeviationUsd,
    effectiveLimitUsd: risk.effectiveLimitUsd, deviationUsd: risk.deviationUsd,
    koru: make('koru'), hynix: make('hynix'),
  };
}

export function pairMinimum(market: Market, pair: Pair): string {
  const legs = [pair.maker, pair.hedge];
  const step = units(sharedStep(market, legs));
  let minimum = step;
  for (const leg of legs) {
    const spec = legRule(market, leg);
    const q = findLegQuote(market, leg.venue, leg.symbol);
    const px = units(minimumPrice(q, leg.orderType, leg.limitPrice));
    const notional = units(spec.minNotionalUsd) * units('1');
    for (const qty of [units(spec.minQuantity), (notional + px - 1n) / px]) {
      if (qty > minimum) minimum = (qty + step - 1n) / step * step;
    }
  }
  return fromUnits(minimum);
}

// 裁量时给剩余计划留出共同最小量。不能成单的尾差等待额度恢复，绝不上取整突破上限。
export function fitRisk(market: Market, pair: Pair, requested: string, risk: Risk): string {
  const room = risk.room(pair.maker);
  if (room === Infinity) return requested;
  const unit = risk.unit(pair.maker.symbol);
  const step = sharedStep(market, [pair.maker, pair.hedge]);
  const minimum = pairMinimum(market, pair);
  if (room <= 0 || !unit) return '0';
  const cap = divFloorToStep(numberToDecimal(room, 12), numberToDecimal(unit, 12), step);
  let qty = min(cap, requested);
  if (Number(qty) * unit > room + 1e-8) qty = sub(qty, step);
  if (cmp(qty, requested) < 0 && cmp(sub(requested, qty), minimum) < 0) qty = floorToStep(sub(requested, minimum), step);
  return cmp(qty, minimum) >= 0 ? qty : '0';
}

export function scaleLeg(leg: Leg, shares: string): Leg {
  return { ...leg, shares, notionalUsd: Number(mul(shares, budgetOf(leg))),
    estimatedFeeUsd: leg.estimatedFeeUsd * Number(shares) / Number(leg.shares) };
}

type Runner = {
  job: BitgetKoruJob;
  batches: Leg[][];
  now: () => number;
  save: () => void;
  signal: AbortSignal;
  checkLease: () => void;
  risk: () => Risk;
  market: () => Market;
  prepare: (pair: Pair, signal: AbortSignal) => Promise<void>;
  send: (pair: Pair, qty: string, signal: AbortSignal, hardStop: AbortSignal) => Promise<{ filled: string; clipped: boolean }>;
};

export async function runGroups(run: Runner): Promise<void> {
  const { job, now, batches } = run;
  const schedule = job.schedule!;
  const progress = job.parallel!;
  const halt = new AbortController();
  const hard = new AbortController();
  const hardStop = anySignal([run.signal, hard.signal]);
  const signal = anySignal([hardStop, halt.signal]);
  class ShortFill extends Error {}
  let lastRenew = -Infinity;
  let change = new AbortController();
  const wake = () => {
    const prev = change;
    change = new AbortController();
    prev.abort();
  };
  const save = () => {
    const groups = [progress.koru, progress.hynix].filter(g => g.total);
    schedule.completed = Math.min(...groups.map(g => g.completed === g.total ? schedule.total : g.completed));
    const waiting = groups.filter(g => g.nextAt !== null);
    schedule.nextAt = !waiting.length || groups.some(g => g.completed < g.total && !g.nextAt) ? null : Math.min(...waiting.map(g => g.nextAt!));
    job.updatedAt = now();
    run.save();
    wake();
  };
  const check = () => {
    if (signal.aborted || job.stopRequested) throw new Error('已停止续批，已受理委托按原号核清');
    if (now() - lastRenew >= 100) {
      lastRenew = now();
      try { run.checkLease(); }
      catch (err) { hard.abort(); throw err; }
    }
  };
  const work = async (key: Group) => {
    const group = progress[key];
    const other = progress[key === 'koru' ? 'hynix' : 'koru'];
    for (const batch of batches) {
      const pairs = pairsFor(batch).filter(p => groupOf(p.maker.symbol) === key);
      if (!pairs.length) continue;
      if (group.completed && schedule.intervalSec) {
        let wait = Math.ceil(schedule.intervalSec * 1000);
        group.nextAt = now() + wait;
        save();
        while (wait > 0) {
          const part = Math.min(15_000, wait);
          await sleepAbortable(part, signal);
          wait -= part;
          check();
        }
        group.nextAt = null;
        save();
      }
      for (const pair of pairs) {
        let left = pair.maker.shares;
        let stalled = 0;
        while (!isZero(left)) {
          check();
          await run.prepare(pair, signal);
          check();
          const risk = run.risk();
          const threshold = progress.resumeDeviationUsd * ((risk.effectiveLimitUsd ?? progress.maxDeviationUsd) / progress.maxDeviationUsd);
          const waiting = group.pauseReason && risk.worst(pair.maker) > threshold + 1e-8;
          const qty = waiting ? '0' : fitRisk(run.market(), pair, left, risk);
          if (isZero(qty)) {
            // 另一组可能越过中线而尚未被唤醒。按本轮实仓重算，不能从两个旧暂停标志判死锁。
            if (other.completed === other.total || (other.pauseReason && ++stalled >= 5)) throw new Error('剩余额度不足共同最小量，无法在偏离上限内继续，请核对目标与余量');
            if (!group.pauseReason) {
              group.pauseReason = '偏离或保证金额度不足，等待另一组追赶至恢复阈值';
              save();
            }
            await sleepAbortable(other.nextAt ? 15_000 : 500, anySignal([signal, change.signal]));
            continue;
          }
          group.pauseReason = null;
          stalled = 0;
          const result = await run.send(pair, qty, signal, hardStop);
          if (isZero(result.filled) && !result.clipped) throw new ShortFill(`${pair.maker.symbol} 挂单零成交，已停止续批`);
          left = sub(left, result.filled);
          const after = run.risk();
          if (result.clipped || (after.effectiveLimitUsd !== null &&
            after.room(pair.maker) + 1e-8 < Number(pairMinimum(run.market(), pair)) * after.unit(pair.maker.symbol))) {
            group.pauseReason = '偏离达到动态上限，等待恢复';
          }
          if (!result.clipped && cmp(result.filled, qty) < 0) throw new ShortFill(`${pair.maker.symbol} 挂单部分成交，已按实成对冲并停止续批`);
          if (!isZero(left)) save();
        }
      }
      group.completed++;
      if (group.completed === group.total) group.pauseReason = null;
      run.risk();
      save();
    }
  };
  // 任一路失败都立即打断其它 Maker，等待两边完整查撤后才允许外层释放 UID 锁。
  let failure: unknown;
  await Promise.allSettled((['koru', 'hynix'] as const).map(async key => {
    try { await work(key); }
    catch (err) {
      // 自然零成交或已配平部成仅禁止新增 Maker。另一组撤余时仍须处理刚核实的末笔。
      // 用户停止、失租、身份/账本/对冲异常则同时撤销市价授权。
      if (!(err instanceof ShortFill) && !halt.signal.aborted) hard.abort();
      if (!failure || (failure instanceof ShortFill && job.status === 'attention')) failure = err;
      halt.abort();
    }
  }));
  progress.koru.nextAt = progress.hynix.nextAt = null;
  schedule.nextAt = null;
  if (failure) throw failure;
}
