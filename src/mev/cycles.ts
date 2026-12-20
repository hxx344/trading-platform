// 环路枚举、现货价粗筛、零费闪贷来源选择与合约 Hop 编码（docs/mev.md）。纯计算，不联网。
import {
  FLASH_BALANCER,
  FLASH_HOP0,
  FLASH_MORPHO,
  KIND_BALANCER_V2,
  KIND_CURVE_CRYPTO,
  KIND_CURVE_STABLE,
  KIND_V2,
  KIND_V3,
  KIND_V4,
  ZERO_BYTES32,
  encodeCurveExtra,
  type FlashSource,
} from './chain.ts';
import type { Hex } from './codec.ts';
import type { Pool, PoolState } from './pools.ts';

export interface Hop { pool: Pool; tokenIn: string; tokenOut: string }
export interface Cycle { id: string; start: string; hops: readonly Hop[] }

export const MAX_CYCLES = 8_000;

/** 为一跳构造合约 MevExecutor.Hop.extra 字段。 */
export function hopExtra(hop: Hop): Hex {
  const { pool } = hop;
  if (pool.kind === KIND_V4) return pool.v4Extra ?? ZERO_BYTES32;
  if (pool.kind === KIND_CURVE_STABLE || pool.kind === KIND_CURVE_CRYPTO) {
    const [i0, i1] = pool.curveIndices ?? [0, 1];
    return hop.tokenIn === pool.token0 ? encodeCurveExtra(i0, i1) : encodeCurveExtra(i1, i0);
  }
  if (pool.kind === KIND_BALANCER_V2) return pool.poolId ?? ZERO_BYTES32;
  return ZERO_BYTES32;
}

/** 转为合约 execute 的 Hop 元组 (pool, factory, tokenIn, tokenOut, extra)。 */
export function hopTuple(hop: Hop): readonly [string, string, string, string, Hex] {
  return [hop.pool.address, hop.pool.factory, hop.tokenIn, hop.tokenOut, hopExtra(hop)];
}

/** 根据环路第一跳与路径池型选择最优零费闪电贷来源。 */
export function selectFlashSource(cycle: Cycle, preferredExternal: FlashSource = FLASH_MORPHO): FlashSource {
  const firstKind = cycle.hops[0]?.pool.kind;
  if (firstKind === KIND_V2 || firstKind === KIND_V3 || firstKind === KIND_V4) return FLASH_HOP0;
  // Balancer v2 Vault 全局防重入锁禁止在 flashLoan 内再调 Vault.swap
  const hasBalancerHop = cycle.hops.some(h => h.pool.kind === KIND_BALANCER_V2);
  if (preferredExternal === FLASH_BALANCER && !hasBalancerHop) return FLASH_BALANCER;
  return FLASH_MORPHO;
}

/** 从每个起始代币出发的两跳与三跳环路；同一个池子（按 pool.id）在一条环路里只出现一次。 */
export function enumerateCycles(pools: readonly Pool[], starts: readonly string[], limit = MAX_CYCLES): Cycle[] {
  const edges = new Map<string, Hop[]>();
  const add = (pool: Pool, tokenIn: string, tokenOut: string) => {
    const list = edges.get(tokenIn) ?? [];
    list.push({ pool, tokenIn, tokenOut });
    edges.set(tokenIn, list);
  };
  for (const pool of pools) { add(pool, pool.token0, pool.token1); add(pool, pool.token1, pool.token0); }
  const cycles: Cycle[] = [];
  const push = (start: string, hops: Hop[]) => {
    cycles.push({ id: hops.map(hop => `${hop.pool.id}:${hop.tokenIn === hop.pool.token0 ? 0 : 1}`).join('>'), start, hops });
  };
  for (const start of starts) for (const first of edges.get(start) ?? []) for (const second of edges.get(first.tokenOut) ?? []) {
    if (second.tokenOut === start && second.pool.id !== first.pool.id && cycles.length < limit) push(start, [first, second]);
  }
  for (const start of starts) for (const first of edges.get(start) ?? []) for (const second of edges.get(first.tokenOut) ?? []) {
    if (second.tokenOut === start || second.pool.id === first.pool.id) continue;
    for (const third of edges.get(second.tokenOut) ?? []) {
      if (third.tokenOut !== start || third.pool.id === first.pool.id || third.pool.id === second.pool.id) continue;
      if (cycles.length >= limit) return cycles;
      push(start, [first, second, third]);
    }
  }
  return cycles;
}

interface CompiledCycleIndex {
  readonly compiledLen: number;
  readonly pools: readonly Pool[];
  readonly feeFactor: Float64Array;
  readonly rate01: Float64Array;
  readonly rate10: Float64Array;
  readonly hopCount: Uint8Array;
  readonly h0Pool: Int32Array;
  readonly h1Pool: Int32Array;
  readonly h2Pool: Int32Array;
  readonly h0Dir: Uint8Array;
  readonly h1Dir: Uint8Array;
  readonly h2Dir: Uint8Array;
  readonly keyToCycles: Map<string, Int32Array>;
  readonly seenStamp: Uint32Array;
  stamp: number;
}

const COMPILED_CYCLE_CACHE = new WeakMap<readonly Cycle[], CompiledCycleIndex>();
const TOP_K_BUFFER_CAP = 64;
const sharedTopIdx = new Int32Array(TOP_K_BUFFER_CAP);
const sharedTopEdge = new Float64Array(TOP_K_BUFFER_CAP);

function compileCycleIndex(cycles: readonly Cycle[]): CompiledCycleIndex {
  const cached = COMPILED_CYCLE_CACHE.get(cycles);
  if (cached && cached.compiledLen === cycles.length) return cached;

  const n = cycles.length;
  const pools: Pool[] = [];
  const poolIndexById = new Map<string, number>();
  const hopCount = new Uint8Array(n);
  const h0Pool = new Int32Array(n);
  const h1Pool = new Int32Array(n);
  const h2Pool = new Int32Array(n);
  const h0Dir = new Uint8Array(n);
  const h1Dir = new Uint8Array(n);
  const h2Dir = new Uint8Array(n);
  const keyLists = new Map<string, number[]>();

  const addKeyCycle = (key: string, ci: number): void => {
    let list = keyLists.get(key);
    if (!list) {
      list = [ci];
      keyLists.set(key, list);
      return;
    }
    if (list[list.length - 1] !== ci) list.push(ci);
  };

  for (let ci = 0; ci < n; ci++) {
    const c = cycles[ci]!;
    const hops = c.hops;
    const len = hops.length;
    if (len === 2 || len === 3) hopCount[ci] = len;

    for (let hi = 0; hi < len; hi++) {
      const hop = hops[hi]!;
      const pool = hop.pool;
      let pIdx = poolIndexById.get(pool.id);
      if (pIdx === undefined) {
        pIdx = pools.length;
        poolIndexById.set(pool.id, pIdx);
        pools.push(pool);
      }
      const dir = hop.tokenIn === pool.token0 ? 0 : 1;
      if (hi === 0) {
        h0Pool[ci] = pIdx;
        h0Dir[ci] = dir;
      } else if (hi === 1) {
        h1Pool[ci] = pIdx;
        h1Dir[ci] = dir;
      } else if (hi === 2) {
        h2Pool[ci] = pIdx;
        h2Dir[ci] = dir;
      }

      addKeyCycle(pool.id, ci);
      const idLower = pool.id.toLowerCase();
      if (idLower !== pool.id) addKeyCycle(idLower, ci);

      addKeyCycle(pool.address, ci);
      const addrLower = pool.address.toLowerCase();
      if (addrLower !== pool.address) addKeyCycle(addrLower, ci);

      if (pool.poolId) {
        addKeyCycle(pool.poolId, ci);
        const pidLower = pool.poolId.toLowerCase();
        if (pidLower !== pool.poolId) addKeyCycle(pidLower, ci);
      }
    }
  }

  const pCount = pools.length;
  const feeFactor = new Float64Array(pCount);
  for (let p = 0; p < pCount; p++) {
    feeFactor[p] = 1 - pools[p]!.feePpm / 1_000_000;
  }

  const keyToCycles = new Map<string, Int32Array>();
  for (const [k, list] of keyLists) {
    keyToCycles.set(k, Int32Array.from(list));
  }

  const compiled: CompiledCycleIndex = {
    compiledLen: n,
    pools,
    feeFactor,
    rate01: new Float64Array(pCount),
    rate10: new Float64Array(pCount),
    hopCount,
    h0Pool,
    h1Pool,
    h2Pool,
    h0Dir,
    h1Dir,
    h2Dir,
    keyToCycles,
    seenStamp: new Uint32Array(n),
    stamp: 0,
  };
  COMPILED_CYCLE_CACHE.set(cycles, compiled);
  return compiled;
}

/** 找出触及指定池子集合（支持 pool.id、pool.address 与 Balancer/V4 pool.poolId）的全部关联环路。 */
export function cyclesTouchingPools(cycles: readonly Cycle[], poolIds: ReadonlySet<string>): Cycle[] {
  if (!poolIds.size || !cycles.length) return [];
  const idx = compileCycleIndex(cycles);

  if (poolIds.size === 1) {
    const onlyKey = poolIds.values().next().value as string;
    const list = idx.keyToCycles.get(onlyKey) ?? idx.keyToCycles.get(onlyKey.toLowerCase());
    if (!list || list.length === 0) return [];
    const out = new Array<Cycle>(list.length);
    for (let i = 0; i < list.length; i++) out[i] = cycles[list[i]!]!;
    return out;
  }

  let stamp = (idx.stamp + 1) >>> 0;
  if (stamp === 0) {
    idx.seenStamp.fill(0);
    stamp = 1;
  }
  idx.stamp = stamp;
  const seen = idx.seenStamp;
  const matchedIndices: number[] = [];

  for (const key of poolIds) {
    const list = idx.keyToCycles.get(key) ?? idx.keyToCycles.get(key.toLowerCase());
    if (!list) continue;
    for (let i = 0; i < list.length; i++) {
      const ci = list[i]!;
      if (seen[ci] !== stamp) {
        seen[ci] = stamp;
        matchedIndices.push(ci);
      }
    }
  }
  if (matchedIndices.length === 0) return [];
  matchedIndices.sort((a, b) => a - b);
  const out = new Array<Cycle>(matchedIndices.length);
  for (let i = 0; i < matchedIndices.length; i++) out[i] = cycles[matchedIndices[i]!]!;
  return out;
}

function hopRate(hop: Hop, states: ReadonlyMap<string, PoolState>): number | null {
  const state = states.get(hop.pool.id);
  if (!state) return null;
  if (hop.tokenIn === hop.pool.token0) {
    if (state.rate01 !== undefined) return state.rate01;
    return state.price * (1 - hop.pool.feePpm / 1_000_000);
  }
  if (state.rate10 !== undefined) return state.rate10;
  return (1 / state.price) * (1 - hop.pool.feePpm / 1_000_000);
}

export function cycleEdgeBps(cycle: Cycle, states: ReadonlyMap<string, PoolState>): number | null {
  let rate = 1;
  for (const hop of cycle.hops) { const next = hopRate(hop, states); if (next === null) return null; rate *= next; }
  return Number.isFinite(rate) ? (rate - 1) * 10_000 : null;
}

export function tokenPricesUsd(pools: readonly Pool[], states: ReadonlyMap<string, PoolState>, usdc: string, usdcDecimals = 6): Map<string, number> {
  const prices = new Map<string, number>([[usdc, 1 / 10 ** usdcDecimals]]);
  for (let round = 0; round < 3; round++) {
    const best = new Map<string, { price: number; depth: number }>();
    for (const pool of pools) {
      // 仅使用 Uni/Sushi/Pancake V2/V3/V4 池推导美元参考价，避免 Curve/Balancer 倾斜储备污染美元估值与风控门槛
      if (pool.kind !== KIND_V2 && pool.kind !== KIND_V3 && pool.kind !== KIND_V4) continue;
      const state = states.get(pool.id);
      if (!state) continue;
      const known0 = prices.get(pool.token0), known1 = prices.get(pool.token1);
      if ((known0 === undefined) === (known1 === undefined)) continue;
      const [token, price, depth] = known0 !== undefined
        ? [pool.token1, known0 / state.price, state.reserve0 * known0]
        : [pool.token0, known1! * state.price, state.reserve1 * known1!];
      if (!(price > 0) || !Number.isFinite(price)) continue;
      const current = best.get(token);
      if (!current || depth > current.depth) best.set(token, { price, depth });
    }
    if (!best.size) break;
    for (const [token, entry] of best) prices.set(token, entry.price);
  }
  return prices;
}

export function poolDepthUsd(pool: Pool, state: PoolState | undefined, prices: ReadonlyMap<string, number>): number {
  const price0 = prices.get(pool.token0), price1 = prices.get(pool.token1);
  if (!state || price0 === undefined || price1 === undefined) return 0;
  const depth = state.reserve0 * price0 + state.reserve1 * price1;
  return Number.isFinite(depth) ? depth : 0;
}

export interface Candidate { cycle: Cycle; edgeBps: number }

export function rankCandidates(
  cycles: readonly Cycle[],
  states: ReadonlyMap<string, PoolState>,
  usable: ReadonlySet<string>,
  minEdgeBps: number,
  limit: number,
): Candidate[] {
  const n = cycles.length;
  if (n === 0 || limit <= 0 || usable.size === 0 || states.size === 0) return [];

  const idx = compileCycleIndex(cycles);
  const { pools, feeFactor, rate01, rate10, hopCount, h0Pool, h1Pool, h2Pool, h0Dir, h1Dir, h2Dir } = idx;
  const pCount = pools.length;

  // O(P) 预计算每个唯一池的正反向费后单跳倍率，不可用池置 NaN 以利用 IEEE-754 硬件零分支传播过滤。
  for (let p = 0; p < pCount; p++) {
    const pool = pools[p]!;
    if (!usable.has(pool.id)) {
      rate01[p] = Number.NaN;
      rate10[p] = Number.NaN;
      continue;
    }
    const st = states.get(pool.id);
    if (!st) {
      rate01[p] = Number.NaN;
      rate10[p] = Number.NaN;
      continue;
    }
    const ff = feeFactor[p]!;
    rate01[p] = st.rate01 !== undefined ? st.rate01 : st.price * ff;
    rate10[p] = st.rate10 !== undefined ? st.rate10 : (1 / st.price) * ff;
  }

  if (limit <= TOP_K_BUFFER_CAP) {
    let topLen = 0;
    let floorEdge = minEdgeBps;
    for (let i = 0; i < n; i++) {
      const hc = hopCount[i]!;
      let rate: number;
      if (hc === 2) {
        const p0 = h0Pool[i]!;
        const p1 = h1Pool[i]!;
        rate = (h0Dir[i] === 0 ? rate01[p0]! : rate10[p0]!) * (h1Dir[i] === 0 ? rate01[p1]! : rate10[p1]!);
      } else if (hc === 3) {
        const p0 = h0Pool[i]!;
        const p1 = h1Pool[i]!;
        const p2 = h2Pool[i]!;
        rate = (h0Dir[i] === 0 ? rate01[p0]! : rate10[p0]!)
          * (h1Dir[i] === 0 ? rate01[p1]! : rate10[p1]!)
          * (h2Dir[i] === 0 ? rate01[p2]! : rate10[p2]!);
      } else {
        const c = cycles[i]!;
        if (!c.hops.every(hop => usable.has(hop.pool.id))) continue;
        const fallbackEdge = cycleEdgeBps(c, states);
        if (fallbackEdge === null) continue;
        rate = fallbackEdge / 10_000 + 1;
      }
      if (!Number.isFinite(rate)) continue;
      const edgeBps = (rate - 1) * 10_000;
      if (!(edgeBps > floorEdge && edgeBps < 2_000)) continue;

      let pos = topLen;
      if (topLen < limit) {
        topLen++;
      } else {
        pos = limit - 1;
      }
      while (pos > 0 && sharedTopEdge[pos - 1]! < edgeBps) {
        sharedTopEdge[pos] = sharedTopEdge[pos - 1]!;
        sharedTopIdx[pos] = sharedTopIdx[pos - 1]!;
        pos--;
      }
      sharedTopEdge[pos] = edgeBps;
      sharedTopIdx[pos] = i;
      if (topLen === limit) floorEdge = sharedTopEdge[limit - 1]!;
    }

    const out = new Array<Candidate>(topLen);
    for (let k = 0; k < topLen; k++) {
      out[k] = { cycle: cycles[sharedTopIdx[k]!]!, edgeBps: sharedTopEdge[k]! };
    }
    return out;
  }

  const found: Candidate[] = [];
  for (let i = 0; i < n; i++) {
    const hc = hopCount[i]!;
    let edgeBps: number | null;
    if (hc === 2 || hc === 3) {
      const p0 = h0Pool[i]!;
      const p1 = h1Pool[i]!;
      let rate = (h0Dir[i] === 0 ? rate01[p0]! : rate10[p0]!) * (h1Dir[i] === 0 ? rate01[p1]! : rate10[p1]!);
      if (hc === 3) {
        const p2 = h2Pool[i]!;
        rate *= h2Dir[i] === 0 ? rate01[p2]! : rate10[p2]!;
      }
      edgeBps = Number.isFinite(rate) ? (rate - 1) * 10_000 : null;
    } else {
      const c = cycles[i]!;
      edgeBps = c.hops.every(hop => usable.has(hop.pool.id)) ? cycleEdgeBps(c, states) : null;
    }
    if (edgeBps !== null && edgeBps > minEdgeBps && edgeBps < 2_000) {
      found.push({ cycle: cycles[i]!, edgeBps });
    }
  }
  return found.sort((left, right) => right.edgeBps - left.edgeBps).slice(0, limit);
}
