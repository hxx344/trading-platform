import type { BookSpec, Quote } from './market.ts';

export function sameSpec(a: BookSpec, b: BookSpec) {
  return a.value === b.value && a.native === b.native && a.decimalSize === b.decimalSize;
}

export const needsBookSpec = (venue: string) => venue === 'GATE' || venue === 'OKX' || venue === 'HYPERLIQUID';

// 每个 MarketFeed 独立持有。在规格响应到达时立即更新，不依赖风险档、容量或另一腿成功。
export function createSpecHistory() {
  type State = { order: number; high: number; after: number; spec?: BookSpec; latest: number };
  const states = new Map<string, State>();
  let serial = 0;
  function begin(symbol: string) {
    const order = ++serial;
    return (next?: BookSpec) => {
      const now = Date.now();
      const state = states.get(symbol) ?? { order: 0, high: 0, after: 0, latest: 0 };
      const previous = state.spec;
      const matches = next && previous && sameSpec(next, previous);
      // 并发请求可逆序完成。旧请求不能复活已被后发请求撤销的面值。
      if (order < state.order) {
        if (!next || next.at < state.high) return;
        if (matches) return previous;
        // 后发请求也可能命中旧缓存。迟到的冲突证据只能撤盘，等待下次确认。
        state.high = next.at;
        state.after = Math.max(now, state.after, state.latest);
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
        state.after = Math.max(now, state.after, state.latest);
      }
      if (next) state.high = next.at;
      state.spec = next ? { ...next, validAfter: state.after } : undefined;
      states.set(symbol, state);
      return state.spec;
    };
  }
  function current(q: Quote) {
    if (!needsBookSpec(q.venue)) return true;
    const state = q.symbol ? states.get(q.symbol) : undefined;
    const spec = q.bookSpec;
    if (!state?.spec || !spec || !sameSpec(spec, state.spec) || spec.validAfter !== state.after
      || Date.now() - spec.at >= 30_000 || q.at <= state.after || (q.markAt && q.markAt <= state.after)) return false;
    if (Math.max(q.at, q.markAt) <= Date.now() + 1000) state.latest = Math.max(state.latest, q.at, q.markAt);
    return true;
  }
  return { begin, current };
}
