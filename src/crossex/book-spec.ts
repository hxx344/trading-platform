import type { BookSpec, Quote, Rule } from './market.ts';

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

// 主盘的面值、下架状态和限额不都在 BookSpec 里。复核规则时同时撤销排队中的旧授权，
// 但不影响独立的只读盘口。相同规则允许续期，失效后恢复也不会复活旧报价。
export function createHyperliquidRuleHistory() {
  type State = { order: number; key: string | null; revision: number; times: number[] };
  const states = new Map<string, State>();
  const revisions = new WeakMap<Rule, number>();
  const seen = new WeakMap<object, number>();
  let serial = 0;
  function begin(symbol: string) {
    const order = ++serial;
    return (parsed: { rule: Rule | null; ruleAt: number }, sources: ({ data: unknown; at: number } | null)[]) => {
      const times = sources.map(source => source?.at ?? 0);
      // 同一毫秒也可能有多个请求。缓存沿用原响应对象，不能因调用顺序靠后而变成新证据。
      const origins = sources.map(source => {
        const obj = source?.data;
        if (!obj || typeof obj !== 'object') return order;
        const first = Math.min(order, seen.get(obj) ?? order);
        seen.set(obj, first);
        return first;
      });
      const prior = states.get(symbol);
      const key = parsed.rule?.hlMaxNotional ? JSON.stringify(parsed.rule) : null;
      const matches = prior && prior.key === key;
      const rejected = { rule: null, ruleAt: 0 };
      // 三份证据可独立命中缓存。迟到响应及旧缓存不得覆盖已确认的冲突或收紧的限额。
      if (prior && !matches && (order < prior.order ||
          (key && times.some((at, i) => at < prior.times[i] || origins[i] < prior.revision)))) {
        // 遇到逆序冲突，仅可撤销，等待下一次独立确认。
        prior.key = null;
        prior.order = prior.revision = Math.max(prior.order, order);
        return rejected;
      }
      const revision = matches ? prior.revision : order;
      states.set(symbol, {
        order: Math.max(order, prior?.order ?? 0), key, revision,
        times: times.map((at, i) => Math.max(at, prior?.times[i] ?? 0)),
      });
      if (key && parsed.rule) revisions.set(parsed.rule, revision);
      return parsed;
    };
  }
  function current(q: Pick<Quote, 'rule' | 'symbol'>) {
    if (!q.rule?.hlMaxNotional) return true;
    const state = q.symbol && states.get(q.symbol);
    return !!state && !!state.key && revisions.get(q.rule) === state.revision;
  }
  return { begin, current };
}
