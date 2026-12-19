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

/** 找出触及指定池子集合（如刚收到 Swap/Sync 日志的池子）的全部关联环路。 */
export function cyclesTouchingPools(cycles: readonly Cycle[], poolIds: ReadonlySet<string>): Cycle[] {
  if (!poolIds.size) return [];
  return cycles.filter(c => c.hops.some(h => poolIds.has(h.pool.id) || poolIds.has(h.pool.address)));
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
  const found: Candidate[] = [];
  for (const cycle of cycles) {
    if (!cycle.hops.every(hop => usable.has(hop.pool.id))) continue;
    const edgeBps = cycleEdgeBps(cycle, states);
    if (edgeBps !== null && edgeBps > minEdgeBps && edgeBps < 2_000) found.push({ cycle, edgeBps });
  }
  return found.sort((left, right) => right.edgeBps - left.edgeBps).slice(0, limit);
}
