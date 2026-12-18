import { exactKeys } from '../contracts.ts';
import Decimal from '../vendor/decimal.mjs';
import { conflict, venues, type Ledger } from './ledger.ts';
import { isFokMode, isMakerMode, type Account, type BalanceStrategy, type Plan, type ShortVenue, type Venue } from './types.ts';

export const D = Decimal.clone({ precision: 64 });
export const active = (s: Ledger) => s.inBatch || !!s.job?.pending || ['running', 'review', 'paused'].includes(s.job?.status ?? '');
export const isFlat = (positions: Record<Venue, string>) => venues.every(venue => new D(positions[venue]).isZero());
export const matched = (positions: Record<Venue, string>, short: ShortVenue) =>
  new D(positions.GATE).gte(0) && new D(positions.GATE).neg().eq(positions[short])
  && new D(positions[short === 'OKX' ? 'BINANCE' : 'OKX']).isZero();

export function requireCurrent(account: Account, now: number) {
  if (!Number.isSafeInteger(account.at) || now - account.at < 0 || now - account.at >= 6000) throw conflict('账户现场已过期，请重新核对');
  if (account.openOrders.length) throw conflict('KORU 仍有挂单，请先核对');
}
export function requireOwned(state: Ledger, account: Account, now: number) {
  requireCurrent(account, now);
  if (!state.binding || state.binding.uid !== account.uid) throw conflict('账户身份已变化');
  if (venues.some(v => !new D(account.positions[v]).eq(state.owned[v]))) {
    throw conflict('实际持仓与本模块成交不符，禁止操作外部仓位');
  }
}

// 调整与核实都须看到专户的完整配对或空仓。只减平仓可改变配对数量，不能沿用调整前的数量。
export function requireLeverageReady(state: Ledger, account: Account, now: number) {
  if (state.inBatch || state.job?.pending) throw conflict('请先核清在途批次、未决委托和残腿');
  if (active(state)) throw conflict('请先完成或停止当前任务，待核对任务须先核实');
  requireOwned(state, account, now);
  if (!isFlat(state.owned) && (!state.job || !matched(state.owned, state.job.plan.short))) {
    throw conflict('两腿持仓不匹配，请先处理残腿');
  }
}

export function requirePlan(state: Ledger, account: Account, plan: Plan, now: number, done = '0', base?: string) {
  requireOwned(state, account, now);
  if (!matched(state.owned, plan.short)) throw conflict('两腿持仓不匹配，请核对空腿场所及残腿');
  if (plan.action === 'open') {
    if (base !== undefined) {
      const prior = new D(base);
      if (!prior.isFinite() || prior.lt(0) || !new D(state.owned.GATE).eq(prior.plus(done))) {
        throw conflict('实际持仓与本次开仓进度不一致');
      }
    }
    if (state.leverage) throw conflict('杠杆变更结果待核对');
    if (account.openBlocked) throw conflict(account.openBlocked);
    if (!new D(plan.gateLeverage).eq(account.leverage.GATE) || !new D(plan.shortLeverage).eq(account.leverage[plan.short])) {
      throw conflict('实际杠杆已变化，请重新预览');
    }
  } else if (new D(plan.qty).minus(done).gt(state.owned.GATE)) throw conflict('超出本模块可平股数');
}

export type ResidualState =
  | { kind: 'matched'; pairedQty: string; shortVenue: ShortVenue | null }
  | { kind: 'abnormal'; reason: string }
  | {
    kind: 'residual';
    pairedQty: string;
    residualQty: string;
    residualSide: 'long' | 'short';
    excessVenue: Venue;
    missingVenue: Venue;
    shortVenue: ShortVenue;
    reduceOrder: { venue: Venue; side: 'BUY' | 'SELL'; reduceOnly: true };
    hedgeOrder: { venue: Venue; side: 'BUY' | 'SELL'; reduceOnly: false };
  };

export function residualInfo(positions: Record<Venue, string>, fallbackShort?: ShortVenue): ResidualState {
  const gate = new D(positions.GATE);
  const bn = new D(positions.BINANCE);
  const okx = new D(positions.OKX);
  if (gate.lt(0) || bn.gt(0) || okx.gt(0)) {
    return { kind: 'abnormal', reason: '持仓方向异常，请到 CrossEx 人工核查' };
  }
  if (!bn.isZero() && !okx.isZero()) {
    return { kind: 'abnormal', reason: 'Binance 与 OKX 同时持有空仓，请到 CrossEx 人工核查' };
  }
  const shortVenue: ShortVenue | null = !bn.isZero() ? 'BINANCE' : !okx.isZero() ? 'OKX' : (fallbackShort ?? null);
  if (!shortVenue) {
    if (gate.isZero()) return { kind: 'matched', pairedQty: '0', shortVenue: null };
    return { kind: 'abnormal', reason: '缺少目标空腿场所，请先核对计划' };
  }
  const shortAbs = new D(positions[shortVenue]).neg();
  const diff = gate.minus(shortAbs);
  if (diff.isZero()) {
    return { kind: 'matched', pairedQty: gate.toFixed(), shortVenue: gate.gt(0) ? shortVenue : null };
  }
  if (diff.gt(0)) {
    return {
      kind: 'residual',
      pairedQty: shortAbs.toFixed(),
      residualQty: diff.toFixed(),
      residualSide: 'long',
      excessVenue: 'GATE',
      missingVenue: shortVenue,
      shortVenue,
      reduceOrder: { venue: 'GATE', side: 'SELL', reduceOnly: true },
      hedgeOrder: { venue: shortVenue, side: 'SELL', reduceOnly: false },
    };
  }
  return {
    kind: 'residual',
    pairedQty: gate.toFixed(),
    residualQty: diff.neg().toFixed(),
    residualSide: 'short',
    excessVenue: shortVenue,
    missingVenue: 'GATE',
    shortVenue,
    reduceOrder: { venue: shortVenue, side: 'BUY', reduceOnly: true },
    hedgeOrder: { venue: 'GATE', side: 'BUY', reduceOnly: false },
  };
}

export function requireBalanceReady(
  state: Ledger,
  account: Account,
  now: number,
  strategy: BalanceStrategy,
  fallbackShort?: ShortVenue,
) {
  if (!state.job) throw conflict('未找到对应任务记录，请刷新核对');
  if (state.job.status === 'running') throw conflict('任务正在运行中，请先暂停或停止后再一键平衡');
  if (state.job.pending || state.job.ioc) throw conflict('存在未决委托，请先核对订单与持仓');
  if (strategy === 'hedge' && state.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓补齐');
  requireOwned(state, account, now);
  const info = residualInfo(state.owned, state.job.plan.short ?? fallbackShort);
  if (info.kind === 'abnormal') throw conflict(info.reason);
  if (info.kind === 'matched') throw conflict('两腿持仓已平衡，无需操作');
  return info;
}

export function parseBalanceStrategy(raw: unknown): BalanceStrategy {
  if (raw !== 'reduce' && raw !== 'hedge') throw conflict('平衡模式仅支持只减平仓（reduce）或补齐缺失腿（hedge）');
  return raw;
}

export function parseSlippageBps(raw: unknown): string {
  if (typeof raw !== 'string' || !/^\d{1,4}(?:\.\d{1,8})?$/.test(raw) || new D(raw).lt(0) || new D(raw).gt(500)) {
    throw conflict('滑点上限须为 0 至 500 bp 的有效数值');
  }
  return new D(raw).toFixed();
}

export function parseShort(raw: unknown): ShortVenue {
  if (raw !== 'BINANCE' && raw !== 'OKX') throw conflict('空腿仅支持 Binance 或 OKX');
  return raw;
}
export function parsePlan(raw: unknown): Plan {
  const p = exactKeys(raw, ['action', 'short', 'qty', 'slice', 'intervalSec', 'slippageBps', 'spreadBps',
    'capital', 'gateLeverage', 'shortLeverage', 'feeBps', 'dividend'], ['mode']);
  if (!isFokMode(p.mode) && !isMakerMode(p.mode)) throw conflict('执行模式仅支持双 FOK、普通 Maker + IOC 或 RPI + IOC');
  if (p.action !== 'open' && p.action !== 'close') throw conflict('须指定开仓或平仓');
  if (typeof p.intervalSec !== 'number' || !Number.isInteger(p.intervalSec) || p.intervalSec < 1 || p.intervalSec > 86400) {
    throw conflict('间隔须为 1 至 86400 秒的整数');
  }
  function numeric(key: string, min: number, max: number) {
    const text = p[key];
    if (typeof text !== 'string' || !/^-?\d{1,18}(?:\.\d{1,24})?$/.test(text)
      || new D(text).lt(min) || new D(text).gt(max)) throw conflict('请核对参数范围和小数格式（' + key + '）');
    return new D(text).toFixed();
  }
  const qty = numeric('qty', 0, 1e12), slice = numeric('slice', 0, 1e12);
  if (!new D(qty).gt(0) || !new D(slice).gt(0) || new D(slice).gt(qty)) throw conflict('总股数和每批股数须大于零且每批不超总量');
  return {
    ...(p.mode === undefined ? {} : { mode: p.mode }),
    action: p.action, short: parseShort(p.short), qty, slice, intervalSec: p.intervalSec,
    spreadBps: numeric('spreadBps', -10000, 10000), slippageBps: numeric('slippageBps', 0, 500),
    capital: numeric('capital', -1e18, 1e18), gateLeverage: numeric('gateLeverage', 1, 1000),
    shortLeverage: numeric('shortLeverage', 1, 1000), feeBps: numeric('feeBps', 0, 10000),
    dividend: numeric('dividend', 0, 1e12),
  };
}
