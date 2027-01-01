import type { Result } from './public-adapter.ts';
import type { BookSpec, Quote, Rule } from './market.ts';

export function sameSpec(a: BookSpec, b: BookSpec) {
  return a.value === b.value && a.native === b.native && a.decimalSize === b.decimalSize
    && a.step === b.step && a.tick === b.tick
    && a.aster?.minQty === b.aster?.minQty && a.aster?.maxQty === b.aster?.maxQty
    && a.aster?.minPrice === b.aster?.minPrice && a.aster?.maxPrice === b.aster?.maxPrice
    && a.aster?.minQuote === b.aster?.minQuote && a.aster?.up === b.aster?.up && a.aster?.down === b.aster?.down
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
  function status(q: Quote, markOnly = false): 'current' | 'expired' | 'revoked' {
    const now = Date.now();
    if (markOnly && (!q.mark || !q.markAt || q.markAt > now + 1000)) return 'revoked';
    if (needsBookSpec(q.venue)) {
      const state = q.symbol ? states.get(q.symbol) : undefined;
      const spec = q.bookSpec;
      // 即使同时过期，也须优先识别规格变更、撤盘和失效的旧帧。
      if (!state?.spec || !spec || !sameSpec(spec, state.spec) || spec.validAfter !== state.after ||
          (!markOnly && q.at <= state.after) || (q.markAt && q.markAt <= state.after)) return 'revoked';
      if (now - spec.at >= 30_000) return 'expired';
    }
    return markOnly && now - q.markAt >= 12_000 ? 'expired' : 'current';
  }
  return { begin, current: (q: Quote, markOnly = false) => status(q, markOnly) === 'current', status };
}

// 合约的面值、下架状态和限额不都在 BookSpec 里。复核规则时同时撤销排队中的旧授权，
// 但不影响独立的只读盘口。相同规则允许续期，失效后恢复也不会复活旧报价。
export function createTradingRuleHistory() {
  type Source = 'contract' | 'tiers' | 'native';
  type Proof = { order: number; high: number; key: string | null; since: number };
  type State = { revision: number; proofs: Partial<Record<Source, Proof>> };
  const states = new Map<string, State>();
  const revisions = new WeakMap<Rule, number>();
  type Read = Promise<Result | null>;
  const requests = new WeakMap<Read, { order: number; finished: number }>();
  let serial = 0;
  // 在真实请求发起时编号。ADL 可能先为另一腿填入双腿缓存，不能等首次使用本腿才编号。
  function request(start: () => Read) {
    const stamp = { order: ++serial, finished: 0 };
    const read = start();
    requests.set(read, stamp);
    const finish = () => { stamp.finished = ++serial; };
    void read.then(finish, finish);
    return read;
  }
  function project(read: Read, select: (result: Result | null) => Result | null) {
    const derived = read.then(select);
    const stamp = requests.get(read);
    if (stamp) requests.set(derived, stamp);
    return derived;
  }
  function begin(symbol: string) {
    const state: State = states.get(symbol) ?? { revision: 0, proofs: {} };
    states.set(symbol, state);
    const received = new Map<Source, Proof>();
    // 每路响应独立撤销，不能等另一条慢请求。只有各路版本仍一致才签发新规则。
    async function watch(source: Source, read: Promise<Result | null> | null, signature: (data: unknown) => string) {
      const result = await read;
      const data = result?.data;
      const at = result?.at ?? 0;
      let key: string | null = null;
      const stamp = read && requests.get(read);
      const order = stamp?.order ?? 0;
      if (order && data && typeof data === 'object') {
        try { key = signature(data); } catch { /* 无效响应撤销旧版。 */ }
      }
      let proof = state.proofs[source];
      if (!proof || key !== proof.key) {
        // 后一请求发出前就已结束的旧缓存只能拒签。真正乱序的冲突须撤销所有在途旧证据。
        if (proof && stamp?.finished && stamp.finished < proof.order) return result;
        if (proof && (order < proof.order || at < proof.high || order < proof.since)) key = null;
        const since = key === null ? serial + 1 : proof ? order : 0;
        state.proofs[source] = proof = { order: Math.max(order, proof?.order ?? 0),
          high: Math.max(at, proof?.high ?? 0), key, since };
        state.revision++;
      } else {
        proof.order = Math.max(order, proof.order);
        if (key === null) proof.since = serial + 1;
        proof.high = Math.max(at, proof.high);
      }
      if (proof.key && order >= proof.since) received.set(source, proof);
      return result;
    }
    function verify(parsed: { rule: Rule | null; ruleAt: number }) {
      if (!parsed.rule || (!parsed.rule.hlMaxNotional && !symbol.startsWith('ASTER_'))) return parsed;
      if (received.size !== 3 ||
          [...received].some(([source, proof]) => proof !== state.proofs[source])) {
        return { rule: null, ruleAt: 0 };
      }
      revisions.set(parsed.rule, state.revision);
      return parsed;
    }
    return { watch, verify };
  }
  function current(q: Pick<Quote, 'rule' | 'symbol'>) {
    if (!q.rule || (!q.rule.hlMaxNotional && !q.symbol?.startsWith('ASTER_'))) return true;
    const state = q.symbol && states.get(q.symbol);
    return !!state && revisions.get(q.rule) === state.revision;
  }
  return { request, project, begin, current };
}
