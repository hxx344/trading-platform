import type { PairConfig, Plan, ShortVenue, State } from '../../../src/crossex/types.ts';
import { LEGACY_VENUES } from '../../../src/crossex/types.ts';
import { accountPosFor, isLegacyKoruPair, ownedSymbolMap, resolvePair, samePair, signedFactor, VENUE_NAME as VENUE,
} from '../../../src/crossex/pair.ts';
import Decimal from '../../../src/vendor/decimal.mjs';

export function availableToCloseForPair(state: Pick<State, 'owned' | 'ownedBySymbol'>, pair: PairConfig): string {
  if (isLegacyKoruPair(pair)) return availableToClose(state, pair.legB.venue as ShortVenue);
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  for (const [sym, raw] of Object.entries(ownedMap)) {
    if (sym !== pair.legA.symbol && sym !== pair.legB.symbol && !new Decimal(raw).isZero()) return '';
  }
  const legAQty = new Decimal(ownedMap[pair.legA.symbol] ?? '0');
  const legBQty = new Decimal(ownedMap[pair.legB.symbol] ?? '0');
  if (legAQty.isZero() || legBQty.isZero()) return '';
  if (legAQty.times(signedFactor(pair.legA.side)).lte(0) || legBQty.times(signedFactor(pair.legB.side)).lte(0)) return '';
  if (pair.ratioMode === 'qty' && !legAQty.abs().times(pair.ratio).eq(legBQty.abs())) return '';
  return legAQty.abs().toFixed();
}

export function genericOwnershipError(
  state: State,
  pair: PairConfig,
  action: 'open' | 'close',
  qty: string,
): string | null {
  const { account } = state;
  const ownedMap = ownedSymbolMap(state.owned, state.ownedBySymbol);
  if (account) {
    const tracked = new Set<string>([...Object.keys(ownedMap), pair.legA.symbol, pair.legB.symbol]);
    for (const sym of tracked) {
      const owned = new Decimal(ownedMap[sym] ?? '0');
      const actual = new Decimal(accountPosFor(account, sym));
      if (!actual.eq(owned)) return `实仓与本模块记录不一致（${sym}），请先核对订单与持仓`;
    }
  }
  for (const [sym, raw] of Object.entries(ownedMap)) {
    if (sym === pair.legA.symbol || sym === pair.legB.symbol) continue;
    if (!new Decimal(raw).isZero()) {
      return `当前持有其他合约仓位（${sym}），请先切回对应组合或平仓后再开新组合`;
    }
  }
  const legA = new Decimal(ownedMap[pair.legA.symbol] ?? '0');
  const legB = new Decimal(ownedMap[pair.legB.symbol] ?? '0');
  if (!legA.isZero() && legA.times(signedFactor(pair.legA.side)).lt(0)) {
    return `${pair.legA.symbol} 方向与所选组合相反，请核对组合方向`;
  }
  if (!legB.isZero() && legB.times(signedFactor(pair.legB.side)).lt(0)) {
    return `${pair.legB.symbol} 方向与所选组合相反，请核对组合方向`;
  }
  if (legA.isZero() !== legB.isZero() || (!legA.isZero() && pair.ratioMode === 'qty' && !legA.abs().times(pair.ratio).eq(legB.abs()))) {
    return pair.ratioMode === 'qty'
      ? '两腿持仓不匹配，请先使用一键平衡处理残腿'
      : '单腿持仓残缺，请核对持仓并手动平仓或补齐';
  }
  if (action === 'close') {
    const avail = legA.abs();
    if (avail.isZero() || new Decimal(qty).gt(avail)) return '超出本模块主腿可平股数';
  }
  return null;
}

export function matchedBase(owned: State['owned'], short: ShortVenue): string | null {
  const long = new Decimal(owned.GATE);
  const hedge = new Decimal(owned[short]).negated();
  const other = new Decimal(owned[short === 'BINANCE' ? 'OKX' : 'BINANCE']);
  return long.gte(0) && hedge.eq(long) && other.isZero() ? long.toFixed() : null;
}

export function availableToClose(state: Pick<State, 'owned'>, short: ShortVenue) {
  const base = matchedBase(state.owned, short);
  return base && new Decimal(base).gt(0) ? base : '';
}

export function ownershipError(state: State, plan: Pick<Plan, 'short' | 'pair' | 'action' | 'qty'>) {
  const pair = resolvePair(plan);
  if (state.portfolio) {
    if (!state.activePair || !samePair(state.activePair, pair) || (state.ownedPair && !samePair(state.ownedPair, pair))) {
      return '持仓归属与当前组合不符，请先核对';
    }
    // state 已按本组投影。第三合约余量和共享腿分量不符都必须保留，不能自行扣减或认领。
    const owned = ownedSymbolMap(state.owned, state.ownedBySymbol);
    const positions = state.account?.positionsBySymbol ?? {};
    const symbols = new Set([...Object.keys(owned), ...Object.keys(state.ownedBySymbol ?? {}), ...Object.keys(positions)]);
    for (const symbol of symbols) {
      const qty = new Decimal(owned[symbol] ?? '0');
      const recorded = state.ownedBySymbol?.[symbol];
      if (recorded != null && !qty.eq(recorded)) return '本组合约归属数量不一致，请先核对';
      if (symbol !== pair.legA.symbol && symbol !== pair.legB.symbol && !qty.isZero()) return '本组仍有其他合约持仓，请核对归属';
      if (positions[symbol] != null && !qty.eq(positions[symbol])) return '实仓与本组持仓不符，请先核对';
    }
  }
  if (!isLegacyKoruPair(pair)) return genericOwnershipError(state, pair, plan.action, plan.qty);
  const { account, owned } = state;
  if (!account) return null;
  for (const venue of LEGACY_VENUES) {
    if (!new Decimal(account.positions[venue]).eq(owned[venue])) return '实仓与本模块持仓不符，请先核对';
  }
  const base = matchedBase(owned, plan.short);
  if (plan.action === 'open') {
    if (base !== null) return null;
    const other: ShortVenue = plan.short === 'BINANCE' ? 'OKX' : 'BINANCE';
    if (availableToClose(state, other)) {
      return '当前持有 ' + VENUE[other] + ' 空腿持仓，请切回 ' + VENUE[other] + ' 或先平仓';
    }
    return '两腿持仓不匹配，请核对空腿场所及残腿';
  }
  if (!base || new Decimal(plan.qty).gt(base)) return '超出本模块可平股数';
  return null;
}
