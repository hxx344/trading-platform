import type { BookSpec, Quote } from './market.ts';

export function sameSpec(a: BookSpec, b: BookSpec) {
  return a.value === b.value && a.native === b.native && a.decimalSize === b.decimalSize
    && a.step === b.step && a.tick === b.tick
    && a.lighter?.maxQuote === b.lighter?.maxQuote && a.lighter?.minQuote === b.lighter?.minQuote
    && a.lighter?.maxBase === b.lighter?.maxBase && a.lighter?.maxPrice === b.lighter?.maxPrice
    && a.lighter?.reduceOnly === b.lighter?.reduceOnly;
}

export const needsBookSpec = (venue: string) => venue === 'GATE' || venue === 'OKX' || venue === 'HYPERLIQUID'
  || venue === 'DERIBIT' || venue === 'ASTER' || venue === 'KRAKEN' || venue === 'LIGHTER';

// 每个 MarketFeed 独立持有。在规格响应到达时立即更新，不依赖风险档、容量或另一腿成功。
export function createSpecHistory() {
  type State = { order: number; high: number; after: number; spec?: BookSpec };
  const states = new Map<string, State>();
  let serial = 0;
  function begin(symbol: string) {
    const order = ++serial;
    return (next?: BookSpec) => {
      const now = Date.now();
      const state = states.get(symbol) ?? { order: 0, high: 0, after: 0 };
      // 盘口/标记价准许最多领先本机 1 秒。撤销边界覆盖已经入缓冲但尚未被取用的帧。
      const cutoff = Math.max(now + 1000, state.after);
      const previous = state.spec;
      const matches = next && previous && sameSpec(next, previous);
      // 并发请求可逆序完成。旧请求不能复活已被后发请求撤销的面值。
      if (order < state.order) {
        if (!next || next.at < state.high) return;
        if (matches) return previous;
        // 后发请求也可能命中旧缓存。迟到的冲突证据只能撤盘，等待下次确认。
        state.high = next.at;
        state.after = cutoff;
        state.spec = undefined;
        return;
      }
      state.order = order;
      if (next && next.at < state.high) {
        if (matches && now - previous.at < 30_000) return previous;
        next = undefined;
      }
      if (next && now - next.at >= 30_000) next = undefined;
      if (!next || (!previous && state.after) || (previous && !matches)) {
        state.after = cutoff;
      }
      if (next) state.high = next.at;
      state.spec = next ? { ...next, validAfter: state.after } : undefined;
      states.set(symbol, state);
      return state.spec;
    };
  }
  function current(q: Quote, markOnly = false) {
    const now = Date.now();
    if (markOnly && (!q.mark || !q.markAt || q.markAt > now + 1000 || now - q.markAt >= 12_000)) return false;
    if (!needsBookSpec(q.venue)) return true;
    const state = q.symbol ? states.get(q.symbol) : undefined;
    const spec = q.bookSpec;
    if (!state?.spec || !spec || !sameSpec(spec, state.spec) || spec.validAfter !== state.after
      || now - spec.at >= 30_000 || (!markOnly && q.at <= state.after) || (q.markAt && q.markAt <= state.after)) return false;
    return true;
  }
  return { begin, current };
}
