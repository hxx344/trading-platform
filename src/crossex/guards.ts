import { exactKeys } from '../contracts.ts';
import Decimal from '../vendor/decimal.mjs';
import { conflict, venues, type Ledger } from './ledger.ts';
import type { Account, Plan, ShortVenue, Venue } from './types.ts';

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

export function parseShort(raw: unknown): ShortVenue {
  if (raw !== 'BINANCE' && raw !== 'OKX') throw conflict('空腿仅支持 Binance 或 OKX');
  return raw;
}
export function parsePlan(raw: unknown): Plan {
  const p = exactKeys(raw, ['action', 'short', 'qty', 'slice', 'intervalSec', 'slippageBps', 'spreadBps',
    'capital', 'gateLeverage', 'shortLeverage', 'feeBps', 'dividend'], ['mode']);
  if (p.mode !== undefined && p.mode !== 'fok' && p.mode !== 'rpi') throw conflict('执行模式仅支持双 FOK 或 RPI 挂单加 IOC 对冲');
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
