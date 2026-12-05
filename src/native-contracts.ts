import { VENUES, decimalField, exactKeys, integer, oneOf, reject, type Action, type PairIntent, type Venue } from './contracts.ts';
import { cmp, fromUnits, units } from './decimal.ts';
import { isNativeSymbol } from './live/native-symbols.ts';

export interface NativePair { symbol: string; longVenue: Venue; shortVenue: Venue }
const NATIVE_OPEN_STRATEGIES = ['immediate', 'sustained-30s'] as const;
export type NativeOpenStrategyId = typeof NATIVE_OPEN_STRATEGIES[number];
export interface NativeAutomation { openPercent: string; closePercent: string; maxLegUsdt: string; rounds: number; openStrategy?: NativeOpenStrategyId }
export interface NativeTicket extends NativePair { action: Action; quantity: string; slippageBps: number; automation?: NativeAutomation }
export function parseNativeTicket(input: unknown): NativeTicket {
  const row = exactKeys(input, ['symbol', 'longVenue', 'shortVenue', 'action', 'quantity', 'slippageBps'], ['automation']);
  if (typeof row.symbol !== 'string' || !isNativeSymbol(row.symbol)) return reject('invalid_value', '原生 USDT 永续合约无效');
  const symbol = row.symbol;
  const longVenue = oneOf(row.longVenue, VENUES, '做多交易所'), shortVenue = oneOf(row.shortVenue, VENUES, '做空交易所');
  if (longVenue === shortVenue) reject('same_venue', '多空两腿须选择不同交易所');
  const action = oneOf(row.action, ['open', 'close'] as const, '开平仓');
  const ticket: NativeTicket = { symbol, longVenue, shortVenue, action, quantity: decimalField(row.quantity, '每腿基础币数量'), slippageBps: integer(row.slippageBps, 1, 1000, '价格保护基点') };
  if (row.automation === undefined) return ticket;
  const rule = exactKeys(row.automation, ['openPercent', 'closePercent', 'maxLegUsdt', 'rounds'], ['openStrategy']);
  const openStrategy = rule.openStrategy === undefined ? 'immediate' : oneOf(rule.openStrategy, NATIVE_OPEN_STRATEGIES, '开仓触发方式');
  const openPercent = decimalField(rule.openPercent, '开仓价差', 'any'), closePercent = decimalField(rule.closePercent, '平仓价差', 'any');
  if (action !== 'open' || cmp(openPercent, closePercent) <= 0 || cmp(closePercent, '-100') <= 0) reject('native_threshold', '自动规则须从开仓开始，开仓阈值须高于平仓阈值，平仓阈值须大于 -100%');
  return { ...ticket, automation: { openPercent, closePercent, maxLegUsdt: decimalField(rule.maxLegUsdt, '每腿开仓名义额上限'),
    rounds: integer(rule.rounds, 1, 100, '完整开平轮数'), ...(openStrategy === 'immediate' ? {} : { openStrategy }) } };
}

export type NativeBooks = readonly [{ bid: string; ask: string }, { bid: string; ask: string }];
/** Opening sells the short bid against the long ask. Closing buys the short ask against the long bid. */
export function spreadPrices(action: Action, [long, short]: NativeBooks): [string, string] {
  return action === 'open' ? [long.ask, short.bid] : [long.bid, short.ask];
}
export function meetsThreshold(action: Action, books: NativeBooks, threshold: string): boolean {
  const [long, short] = spreadPrices(action, books).map(units);
  const difference = (short - long) * units('100') - long * units(threshold);
  return action === 'open' ? difference >= 0n : difference <= 0n;
}
export function spreadPercent(action: Action, books: NativeBooks): string {
  const [long, short] = spreadPrices(action, books).map(units);
  return fromUnits((short - long) * units('100') / long);
}
export function nativeIntent(ticket: NativeTicket, bounds?: [string, string]): PairIntent {
  const leg = (venue: Venue, side: 'long' | 'short', index: number) => ({
    venue, symbol: ticket.symbol, side, orderType: 'market' as const, limitPrice: null, quantity: null, barrels: null,
    ...(bounds ? { priceBound: bounds[index] } : {}),
  });
  return { market: 'native', preset: 'cross-exchange', symbol: ticket.symbol, action: ticket.action, timeoutMs: 60_000, maxSlippageBps: ticket.slippageBps,
    legs: [leg(ticket.longVenue, 'long', 0), leg(ticket.shortVenue, 'short', 1)], native: ticket };
}
export const NATIVE_PORTFOLIO_READ_MS = 15_000;
/** Most pairs one GET /api/native-spread/funding read accepts. */
export const NATIVE_FUNDING_MAX_PAIRS = 40;

export function sameNativePair(a: NativePair, b: NativePair): boolean {
  return a.symbol === b.symbol && (a.longVenue === b.longVenue || a.longVenue === b.shortVenue || a.shortVenue === b.longVenue || a.shortVenue === b.shortVenue);
}
