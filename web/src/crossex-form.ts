import type { Account, Plan, ShortVenue, State, Venue } from '../../src/crossex/types.ts';
import { qtyForAmount } from '../../src/crossex/pricing.ts';
import Decimal from '../../src/vendor/decimal.mjs';

export const VENUE: Record<Venue, string> = { GATE: 'Gate', BINANCE: 'Binance', OKX: 'OKX' };
export const STATE_PATH = (short: ShortVenue) => '/api/crossex/state?short=' + short;
export type Draft = Omit<Plan, 'intervalSec'> & {
  unit: 'quantity' | 'amount';
  amount: string;
  timed: boolean;
  intervalSec: string;
};

export const DEFAULT_DRAFT: Draft = {
  action: 'open', short: 'BINANCE', unit: 'amount', amount: '500000', qty: '',
  timed: true, slice: '1000', intervalSec: '60', spreadBps: '0', slippageBps: '10',
  capital: '100000', gateLeverage: '25', shortLeverage: '20', feeBps: '7.5', dividend: '0',
};

export function availableToClose(state: Pick<State, 'owned'>, short: ShortVenue) {
  const long = new Decimal(state.owned.GATE);
  const hedge = new Decimal(state.owned[short]).negated();
  return long.gt(0) && hedge.eq(long) && new Decimal(state.owned[short === 'BINANCE' ? 'OKX' : 'BINANCE']).isZero()
    ? long.toFixed() : '';
}

export function ownershipError(state: State, plan: Plan) {
  const { account, owned } = state;
  if (!account) return null;
  for (const venue of Object.keys(VENUE) as Venue[]) {
    if (!new Decimal(account.positions[venue]).eq(owned[venue])) return '实仓与本模块持仓不符，请先核对';
  }
  if (plan.action === 'close' && new Decimal(plan.qty).gt(availableToClose(state, plan.short) || '0')) return '超出本模块可平股数';
  return null;
}

export function toClose(state: Pick<State, 'owned'>, short: ShortVenue): Partial<Draft> {
  return { action: 'close', unit: 'quantity', qty: availableToClose(state, short) };
}

function field(text: string, title: string, low: number, high?: number, integer = false) {
  const value = text.trim();
  if (!(integer ? /^\d{1,12}$/ : /^-?\d{1,12}(\.\d{1,8})?$/).test(value)) throw new Error('请填写有效的' + title);
  if (new Decimal(value).lt(low) || (high !== undefined && new Decimal(value).gt(high))) {
    throw new Error(title + (high === undefined ? '不能小于 ' + low : '须在 ' + low + ' 至 ' + high + ' 之间'));
  }
  return value;
}

export function toPlan(draft: Draft, market: State['market'], account: Account | null): Plan {
  const { action, short } = draft;
  if (market.short.venue !== short || market.gate.venue !== 'GATE') throw new Error('等待当前组合的盘口');
  const amountMode = action === 'open' && draft.unit === 'amount';
  const qty = amountMode
    ? qtyForAmount(market, field(draft.amount, '每腿参考金额', 0))
    : field(draft.qty, '每腿股数', 0);
  if (!qty || !new Decimal(qty).gt(0)) throw new Error(amountMode ? '无法折算股数，请核对标记价、步长和金额' : '每腿股数必须大于 0');
  const slice = draft.timed ? field(draft.slice, '每批上限', 0) : qty;
  if (!new Decimal(slice).gt(0)) throw new Error('每批股数必须大于 0');
  const intervalSec = draft.timed ? Number(field(draft.intervalSec, '间隔秒数', 1, 86400, true)) : 1;
  return {
    action, short, qty, slice: Decimal.min(slice, qty).toFixed(), intervalSec,
    spreadBps: field(draft.spreadBps, '最低价差', -10000, 10000),
    slippageBps: field(draft.slippageBps, '单腿滑点上限', 0, 500),
    capital: account ? DEFAULT_DRAFT.capital : field(draft.capital, '模拟本金', 0.00000001),
    gateLeverage: account?.leverage.GATE ?? field(draft.gateLeverage, 'Gate 模拟杠杆', 1, undefined, true),
    shortLeverage: account?.leverage[short] ?? field(draft.shortLeverage, '空腿模拟杠杆', 1, undefined, true),
    feeBps: field(draft.feeBps, '手续费率', 0, 10000),
    dividend: field(draft.dividend, '每股股息差', 0),
  };
}

export function num(value: string | number | undefined | null, digits = 4): string {
  if (value == null || value === '' || !Number.isFinite(Number(value))) return '—';
  return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: digits });
}

export function summary(plan: Plan) {
  const opening = plan.action === 'open';
  return [
    opening ? '开仓 · 买入 Gate，卖出 ' + VENUE[plan.short] : '只减平仓 · 卖出 Gate，买入 ' + VENUE[plan.short],
    '每腿 ' + plan.qty + ' 股 KORU，' + (new Decimal(plan.qty).gt(plan.slice)
      ? '每批最多 ' + plan.slice + ' 股，间隔 ' + plan.intervalSec + ' 秒' : '单次委托'),
    '最低价差 ' + plan.spreadBps + ' bp，单腿滑点上限 ' + plan.slippageBps + ' bp',
  ].join('\n');
}
