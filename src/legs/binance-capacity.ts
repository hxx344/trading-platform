import { reject } from '../contracts.ts';
import type { BinanceCapacity, BinanceTier } from '../connector.ts';
import { add, cmp, fromUnits, units } from '../decimal.ts';
import type { PlannedLeg } from './executor.ts';

export interface BinanceAdjustment {
  source: string | null;
  from: number;
  target: number;
  required: string;
  isolated: boolean;
  startedAt: number;
  count: number;
  state: 'pending' | 'verified' | 'refused';
}

const scale = units('1');
const ceil = (value: bigint, divisor: bigint) => (value + divisor - 1n) / divisor;

/** The two hedge-mode sides share one symbol limit. Keep all products exact until rounding the debit up. */
export function binanceDemand(leg: PlannedLeg, capacity: BinanceCapacity, ask: string, held: string, remaining: string) {
  const high = [ask, capacity.markPrice, leg.priceBound, leg.limitPrice, leg.chaseCeiling]
    .reduce<string>((price, candidate) => candidate && cmp(candidate, price) > 0 ? candidate : price, '0');
  const gross = add(held, leg.binanceOpposite ?? '0');
  const size = units(leg.instrument.contractSize);
  const required = fromUnits(ceil(units(add(gross, remaining)) * size * units(high), scale ** 2n));
  return {
    required,
    target(tiers: BinanceTier[]) {
      if (capacity.isolated && cmp(gross, '0') > 0) {
        return reject('binance_capacity', 'Binance 已有逐仓持仓，无法降低该合约杠杆', 409);
      }
      // A conclusive -2027 can arrive even when the displayed cap appeared sufficient.
      // Pick a *larger* bracket, not an adjacent multiple that leaves the limit unchanged.
      const next = tiers.find(tier => tier.leverage < capacity.leverage && cmp(tier.cap, capacity.maxNotional) > 0 && cmp(tier.cap, required) >= 0);
      return next?.leverage ?? reject('binance_capacity', `Binance ${leg.symbol} 需要 ${required} USDT 持仓额度，当前 ${capacity.leverage} 倍上限 ${capacity.maxNotional} USDT，无可用的更高额度档位`, 409);
    },
    checkMargin(target: number, available: string | null, code: 'binance_capacity' | 'price_moved' = 'binance_capacity') {
      // Existing exposure already consumes initial margin. Only charge the increase on that part.
      const from = BigInt(capacity.leverage), to = BigInt(target);
      const debit = (units(remaining) * from + units(gross) * (from - to)) * size * units(high);
      const minimum = ceil(debit, scale ** 2n * from * to);
      if (available === null || units(available) < minimum) {
        reject(code, `Binance 调至 ${target} 倍并开仓预计还需 ${fromUnits(minimum)} USDT 保证金，可用额度${available === null ? '无法核实' : '不足'}`, 409);
      }
    },
  };
}
