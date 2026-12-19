// 以太坊主网多协议池子目录与逐块/增量状态读取（docs/mev.md）：
// 支持 Uniswap/Sushi/Pancake v2 & v3、Uniswap v4（StateView）、Curve（StableSwap-NG / Crypto-NG / 经典白名单）与 Balancer v2。
import { AbiReader, callData, decodeAggregate3, lower, selector, type Hex } from './codec.ts';
import {
  APPROVED_POOLS,
  BALANCER_V2_VAULT,
  FACTORIES,
  KIND_BALANCER_V2,
  KIND_CURVE_CRYPTO,
  KIND_CURVE_STABLE,
  KIND_V2,
  KIND_V3,
  KIND_V4,
  MULTICALL3,
  START_TOKENS,
  UNISWAP_V4_POOL_MANAGER,
  UNISWAP_V4_STATE_VIEW,
  V4_DEFAULT_TIERS,
  WETH,
  ZERO_ADDRESS,
  encodeV4Extra,
  v4PoolId,
  type FactoryInfo,
  type PoolKind,
  type TokenInfo,
} from './chain.ts';
import type { RpcClient } from './rpc.ts';

export interface Pool {
  /** 唯一标识：V2/V3 为池地址，V4 为 v4:<poolId>，Curve 为 curve:<pool>:<t0>:<t1>，Balancer 为 bal:<poolId>:<t0>:<t1>。 */
  id: string;
  /** 合约地址（V4 为 PoolManager，Balancer v2 为注册池地址）。 */
  address: string;
  /** 工厂地址（V4 为 PoolManager，Balancer v2 为 Vault，Curve 经典白名单为 0x0）。 */
  factory: string;
  kind: PoolKind;
  token0: string;
  token1: string;
  /** 手续费，百万分比（ppm）。 */
  feePpm: number;
  /** Uni v4 / Balancer v2 的 bytes32 poolId。 */
  poolId?: Hex;
  /** Uni v4 打包 extra（fee / tickSpacing / isNativeEth）。 */
  v4Extra?: Hex;
  /** Curve 池内 token0 / token1 对应的币索引。 */
  curveIndices?: readonly [number, number];
  /** 是否为二期自动发现的长尾池。 */
  discovered?: boolean;
}

export interface PoolState {
  /** token1 对 token0 的现货边际价（最小单位之比）。 */
  price: number;
  /** token0 与 token1 的虚拟/真实储备（最小单位），用于深度估算。 */
  reserve0: number;
  reserve1: number;
  /** 可选已扣费双向边际换算率（Curve get_dy 已含动态手续费，避免二次扣费或反向虚高）。 */
  rate01?: number;
  rate10?: number;
}

const AGGREGATE3 = 'aggregate3((address,bool,bytes)[])';
export const MULTICALL_CHUNK = 250;
export const BATCH_CHUNKS = 8;
export const MAX_TOKENS = 36;
export const MAX_POOLS = 800;

export const isReservePool = (kind: PoolKind): boolean => kind === KIND_V2;
export const isCurvePool = (kind: PoolKind): boolean => kind === KIND_CURVE_STABLE || kind === KIND_CURVE_CRYPTO;
export const isConcentratedPool = (kind: PoolKind): boolean => kind === KIND_V3 || kind === KIND_V4;

interface SubCall { target: string; data: Hex }
type SubResult = { success: boolean; data: Hex };

export async function multicall(rpc: RpcClient, calls: readonly SubCall[], block: string, timeoutMs?: number): Promise<SubResult[]> {
  if (!calls.length) return [];
  const chunks: SubCall[][] = [];
  for (let index = 0; index < calls.length; index += MULTICALL_CHUNK) chunks.push(calls.slice(index, index + MULTICALL_CHUNK));
  const outcomes: Awaited<ReturnType<RpcClient['batch']>> = [];
  for (let index = 0; index < chunks.length; index += BATCH_CHUNKS) {
    outcomes.push(...await rpc.batch(chunks.slice(index, index + BATCH_CHUNKS).map(chunk => ({
      method: 'eth_call',
      params: [{ to: MULTICALL3, data: callData(AGGREGATE3, [{ array: { tuple: ['address', 'bool', 'bytes'] } }], [chunk.map(call => [call.target, true, call.data])]) }, block],
    })), timeoutMs));
  }
  return outcomes.flatMap((entry, index) => {
    if (!entry.ok) throw entry.error;
    if (typeof entry.result !== 'string') throw new RangeError('Multicall 应答不是十六进制文本');
    return decodeAggregate3(entry.result, chunks[index]!.length);
  });
}

const word = (result: SubResult, bits: number, offset = 0): bigint | null => {
  if (!result.success) return null;
  try {
    const value = new AbiReader(result.data).uint(offset);
    return BigInt.asUintN(bits, value) === value ? value : null;
  } catch { return null; }
};

const addressWord = (result: SubResult): string | null => {
  if (!result.success) return null;
  try { return new AbiReader(result.data).address(0); } catch { return null; }
};

/** 读取 ERC-20 代币符号与精度；兼容 bytes32 形式 symbol（如主网 MKR）。 */
export async function readToken(rpc: RpcClient, address: string): Promise<TokenInfo | null> {
  const [decimals, symbol] = await multicall(rpc, [
    { target: address, data: selector('decimals()') },
    { target: address, data: selector('symbol()') },
  ], 'latest');
  const places = word(decimals!, 8);
  if (places === null || places > 36n || !symbol!.success) return null;
  let text = '';
  try {
    const reader = new AbiReader(symbol!.data);
    if (reader.length === 32) {
      text = Buffer.from(symbol!.data.slice(2), 'hex').toString('utf8');
    } else {
      text = Buffer.from(reader.bytesAt(reader.index(0)).slice(2), 'hex').toString('utf8');
    }
  } catch { return null; }
  const clean = text.replace(/[^\x20-\x7e]/g, '').trim().slice(0, 16);
  return clean ? { address: lower(address), symbol: clean, decimals: Number(places) } : null;
}

export interface DiscoverOptions {
  factories?: readonly FactoryInfo[];
  includeV4?: boolean;
  includeApprovedCurve?: boolean;
  extraPools?: readonly Pool[];
  timeoutMs?: number;
}

/** 按白名单代币两两组合发现主网 V2 / V3 / Uni v4 / Curve NG / 经典 Curve 白名单池。 */
export async function discoverPools(
  rpc: RpcClient,
  tokens: readonly string[],
  options: DiscoverOptions | readonly FactoryInfo[] = {},
  legacyTimeoutMs = 10_000,
): Promise<Pool[]> {
  const opts: DiscoverOptions = Array.isArray(options) ? { factories: options, timeoutMs: legacyTimeoutMs } : (options as DiscoverOptions);
  const factories = opts.factories ?? FACTORIES;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const includeV4 = opts.includeV4 ?? true;
  const includeApprovedCurve = opts.includeApprovedCurve ?? true;

  const starts = START_TOKENS.map(t => t.address);
  const unique = [...new Set(tokens.map(lower))];
  const list = [...starts.filter(a => unique.includes(a)), ...unique.filter(a => !starts.includes(a))].slice(0, MAX_TOKENS).sort();
  const allowedSet = new Set(list);

  // 1) V2 / V3 / Curve NG 工厂查询
  const queries: { call: SubCall; factory: FactoryInfo; token0: string; token1: string }[] = [];
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const token0 = list[i]!, token1 = list[j]!;
      for (const factory of factories) {
        const push = (data: Hex) => queries.push({ call: { target: factory.address, data }, factory, token0, token1 });
        if (factory.kind === KIND_V3) {
          for (const tier of factory.tiers) push(callData('getPool(address,address,uint24)', ['address', 'address', 'uint'], [token0, token1, tier]));
        } else if (factory.kind === KIND_V2) {
          push(callData('getPair(address,address)', ['address', 'address'], [token0, token1]));
        } else if (factory.kind === KIND_CURVE_STABLE || factory.kind === KIND_CURVE_CRYPTO) {
          push(callData('find_pool_for_coins(address,address,uint256)', ['address', 'address', 'uint'], [token0, token1, 0n]));
        }
      }
    }
  }

  const found = await multicall(rpc, queries.map(q => q.call), 'latest', timeoutMs);
  const v2v3Candidates: { address: string; factory: string; kind: typeof KIND_V2 | typeof KIND_V3; token0: string; token1: string; feeBps: number }[] = [];
  const curveCandidates: { address: string; factory: string; kind: typeof KIND_CURVE_STABLE | typeof KIND_CURVE_CRYPTO; token0: string; token1: string }[] = [];
  const seenV2V3 = new Set<string>();
  const seenCurve = new Set<string>();

  found.forEach((result, index) => {
    const { factory, token0, token1 } = queries[index]!;
    const address = addressWord(result);
    if (address === null) {
      // Curve 工厂在个别旧节点或无池时可能 revert，容错跳过；V2/V3 工厂必须返回完整应答。
      if (factory.kind === KIND_V2 || factory.kind === KIND_V3) throw new Error(`${factory.label} 工厂的池子地址读取不完整`);
      return;
    }
    if (address === ZERO_ADDRESS) return;
    if (factory.kind === KIND_V2 || factory.kind === KIND_V3) {
      if (seenV2V3.has(address)) return;
      seenV2V3.add(address);
      v2v3Candidates.push({ address, factory: factory.address, kind: factory.kind, token0, token1, feeBps: factory.feeBps });
    } else {
      const key = `curve:${address}:${token0}:${token1}`;
      if (seenCurve.has(key)) return;
      seenCurve.add(key);
      curveCandidates.push({ address, factory: factory.address, kind: factory.kind, token0, token1 });
    }
  });

  const pools: Pool[] = [];

  // 2) 核对 V2 / V3 池子代币与费率
  if (v2v3Candidates.length) {
    const details = await multicall(rpc, v2v3Candidates.flatMap(pool => [
      { target: pool.address, data: selector(pool.kind === KIND_V2 ? 'token0()' : 'fee()') },
      { target: pool.address, data: selector('token0()') },
      { target: pool.address, data: selector('token1()') },
    ]), 'latest', timeoutMs);
    v2v3Candidates.forEach((pool, index) => {
      const feeBits = pool.kind === KIND_V2 ? 160 : 24;
      const fee = word(details[index * 3]!, feeBits);
      const token0 = addressWord(details[index * 3 + 1]!);
      const token1 = addressWord(details[index * 3 + 2]!);
      if (fee === null || token0 === null || token1 === null) throw new Error(`池子 ${pool.address} 的费率或代币地址读取不完整`);
      if (token0 !== pool.token0 || token1 !== pool.token1) return;
      const feePpm = pool.kind === KIND_V2 ? pool.feeBps * 100 : Number(fee);
      if (!(feePpm >= 0 && feePpm < 100_000)) return;
      pools.push({ id: pool.address, address: pool.address, factory: pool.factory, kind: pool.kind, token0, token1, feePpm });
    });
  }

  // 3) 核对 Curve NG 池的币索引与费率
  if (curveCandidates.length) {
    const curveCalls: SubCall[] = curveCandidates.flatMap(c => [
      { target: c.address, data: callData('coins(uint256)', ['uint'], [0n]) },
      { target: c.address, data: callData('coins(uint256)', ['uint'], [1n]) },
      { target: c.address, data: callData('coins(uint256)', ['uint'], [2n]) },
      { target: c.address, data: selector('fee()') },
    ]);
    const curveDetails = await multicall(rpc, curveCalls, 'latest', timeoutMs);
    curveCandidates.forEach((c, idx) => {
      const base = idx * 4;
      const coins = [addressWord(curveDetails[base]!), addressWord(curveDetails[base + 1]!), addressWord(curveDetails[base + 2]!)];
      const idx0 = coins.indexOf(c.token0);
      const idx1 = coins.indexOf(c.token1);
      if (idx0 < 0 || idx1 < 0 || idx0 === idx1) return;
      // Curve fee() 精度为 1e10（1e10 = 100%，1e6 = 1bps = 100ppm）
      const rawFee = word(curveDetails[base + 3]!, 256);
      const feePpm = rawFee !== null ? Math.min(99_999, Math.round(Number(rawFee) / 10_000)) : 400;
      pools.push({
        id: `curve:${c.address}:${c.token0}:${c.token1}`,
        address: c.address,
        factory: c.factory,
        kind: c.kind,
        token0: c.token0,
        token1: c.token1,
        feePpm,
        curveIndices: [idx0, idx1],
      });
    });
  }

  // 4) 预登记的经典 Curve 白名单池（如 3pool）
  if (includeApprovedCurve) {
    for (const approved of APPROVED_POOLS) {
      for (let i = 0; i < approved.coins.length; i++) {
        for (let j = i + 1; j < approved.coins.length; j++) {
          const a = lower(approved.coins[i]!), b = lower(approved.coins[j]!);
          if (!allowedSet.has(a) || !allowedSet.has(b)) continue;
          const [token0, token1, idx0, idx1] = a < b ? [a, b, i, j] : [b, a, j, i];
          const id = `curve:${lower(approved.address)}:${token0}:${token1}`;
          if (pools.some(p => p.id === id)) continue;
          pools.push({
            id,
            address: lower(approved.address),
            factory: ZERO_ADDRESS,
            kind: approved.kind,
            token0,
            token1,
            feePpm: 400, // 3pool 约 4bps，实盘利润以 eth_call 为准
            curveIndices: [idx0, idx1],
          });
        }
      }
    }
  }

  // 5) Uniswap v4（通过 StateView.getSlot0 扫描主流起始代币配对的无 Hook 池，含原生 ETH 池）
  if (includeV4) {
    const v4Specs: { token0: string; token1: string; fee: number; tickSpacing: number; isNativeEth: boolean; poolId: Hex; v4Extra: Hex }[] = [];
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const token0 = list[i]!, token1 = list[j]!;
        if (!starts.includes(token0) && !starts.includes(token1)) continue;
        const hasWeth = token0 === WETH || token1 === WETH;
        for (const tier of V4_DEFAULT_TIERS) {
          for (const isNativeEth of hasWeth ? [true, false] : [false]) {
            const poolId = v4PoolId(token0, token1, tier.fee, tier.tickSpacing, isNativeEth);
            v4Specs.push({
              token0, token1, fee: tier.fee, tickSpacing: tier.tickSpacing, isNativeEth, poolId,
              v4Extra: encodeV4Extra(tier.fee, tier.tickSpacing, isNativeEth),
            });
          }
        }
      }
    }
    if (v4Specs.length) {
      try {
        const v4Res = await multicall(rpc, v4Specs.map(s => ({
          target: UNISWAP_V4_STATE_VIEW,
          data: callData('getSlot0(bytes32)', ['bytes32'], [s.poolId]),
        })), 'latest', timeoutMs);
        v4Specs.forEach((s, idx) => {
          const sqrtPrice = word(v4Res[idx]!, 160, 0);
          if (!sqrtPrice || sqrtPrice === 0n) return;
          const lpFee = word(v4Res[idx]!, 24, 96);
          const feePpm = lpFee !== null && lpFee < 100_000n ? Number(lpFee) : s.fee;
          pools.push({
            id: `v4:${s.poolId}`,
            address: UNISWAP_V4_POOL_MANAGER,
            factory: UNISWAP_V4_POOL_MANAGER,
            kind: KIND_V4,
            token0: s.token0,
            token1: s.token1,
            feePpm,
            poolId: s.poolId,
            v4Extra: s.v4Extra,
          });
        });
      } catch {
        // StateView 不可用（例如极简替身测试环境未挂载 StateView）时忽略 V4 扫描，不阻断 V2/V3 目录。
      }
    }
  }

  // 6) 合并外部传入的已验证长尾池 / Balancer v2 池（按当前白名单过滤且去重）
  if (opts.extraPools?.length) {
    const existingIds = new Set(pools.map(p => p.id));
    for (const extra of opts.extraPools) {
      if (!allowedSet.has(extra.token0) || !allowedSet.has(extra.token1) || existingIds.has(extra.id)) continue;
      existingIds.add(extra.id);
      pools.push(extra);
    }
  }

  return pools;
}

const Q96 = 2 ** 96;

/** 读取一组池子在固定区块的实时状态快照；键为 pool.id。 */
export async function readPoolSnapshot(
  rpc: RpcClient,
  pools: readonly Pool[],
  block: string,
  timeoutMs?: number,
): Promise<{ states: Map<string, PoolState>; unread: number }> {
  if (!pools.length) return { states: new Map(), unread: 0 };
  const calls: SubCall[] = [];
  const counts: number[] = [];

  for (const pool of pools) {
    if (pool.kind === KIND_V2) {
      calls.push({ target: pool.address, data: selector('getReserves()') });
      counts.push(1);
    } else if (pool.kind === KIND_V3) {
      calls.push({ target: pool.address, data: selector('slot0()') }, { target: pool.address, data: selector('liquidity()') });
      counts.push(2);
    } else if (pool.kind === KIND_V4 && pool.poolId) {
      calls.push(
        { target: UNISWAP_V4_STATE_VIEW, data: callData('getSlot0(bytes32)', ['bytes32'], [pool.poolId]) },
        { target: UNISWAP_V4_STATE_VIEW, data: callData('getLiquidity(bytes32)', ['bytes32'], [pool.poolId]) },
      );
      counts.push(2);
    } else if (isCurvePool(pool.kind) && pool.curveIndices) {
      const [i0, i1] = pool.curveIndices;
      calls.push(
        { target: pool.address, data: callData('balances(uint256)', ['uint'], [BigInt(i0)]) },
        { target: pool.address, data: callData('balances(uint256)', ['uint'], [BigInt(i1)]) },
      );
      counts.push(2);
    } else if (pool.kind === KIND_BALANCER_V2 && pool.poolId) {
      calls.push(
        { target: BALANCER_V2_VAULT, data: callData('getPoolTokens(bytes32)', ['bytes32'], [pool.poolId]) },
        { target: pool.address, data: selector('getNormalizedWeights()') },
      );
      counts.push(2);
    } else {
      counts.push(0);
    }
  }

  const results = await multicall(rpc, calls, block, timeoutMs);
  const states = new Map<string, PoolState>();
  let cursor = 0;
  let unread = 0;

  const curveQuoteCandidates: { pool: Pool; b0: bigint; b1: bigint; dx0: bigint; dx1: bigint }[] = [];

  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i]!;
    const n = counts[i]!;
    if (n === 0) { unread++; continue; }

    if (pool.kind === KIND_V2) {
      const res = results[cursor++]!;
      const r0 = word(res, 112, 0), r1 = word(res, 112, 32);
      if (r0 === null || r1 === null) unread++;
      else if (r0 > 0n && r1 > 0n) states.set(pool.id, { price: Number(r1) / Number(r0), reserve0: Number(r0), reserve1: Number(r1) });
      continue;
    }

    if (pool.kind === KIND_V3 || pool.kind === KIND_V4) {
      const s0 = results[cursor++]!, liq = results[cursor++]!;
      const sqrtPrice = word(s0, 160, 0), liquidity = word(liq, 128, 0);
      if (sqrtPrice === null || liquidity === null) { unread++; continue; }
      if (!sqrtPrice || !liquidity) continue;
      const root = Number(sqrtPrice) / Q96, depth = Number(liquidity);
      // V4 原生 ETH 池时 currency0=0x0 排在最前，而 pool.token0/token1 按 ERC-20 地址排序：若 token1 === WETH 须反转 price/reserves。
      const isNativeReversed = pool.kind === KIND_V4 && pool.v4Extra !== undefined && ((BigInt(pool.v4Extra) >> 48n) & 1n) === 1n && pool.token1 === WETH;
      const rawPrice = root * root;
      if (isNativeReversed) {
        states.set(pool.id, { price: 1 / rawPrice, reserve0: depth * root, reserve1: depth / root });
      } else {
        states.set(pool.id, { price: rawPrice, reserve0: depth / root, reserve1: depth * root });
      }
      continue;
    }

    if (isCurvePool(pool.kind)) {
      const b0 = word(results[cursor++]!, 256, 0), b1 = word(results[cursor++]!, 256, 0);
      if (b0 === null || b1 === null) { unread++; continue; }
      if (b0 > 0n && b1 > 0n && pool.curveIndices) {
        // StableSwap/CryptoSwap 储备倾斜时 b1/b0 严重失真，改用小额双向 get_dy 探测已扣费真实边际汇率
        const dx0 = b0 >= 10_000n ? b0 / 10_000n : b0;
        const dx1 = b1 >= 10_000n ? b1 / 10_000n : b1;
        if (dx0 > 0n && dx1 > 0n) curveQuoteCandidates.push({ pool, b0, b1, dx0, dx1 });
      }
      continue;
    }

    if (pool.kind === KIND_BALANCER_V2) {
      const res = results[cursor++]!;
      const weightRes = results[cursor++]!;
      if (!res.success || !weightRes.success) { unread++; continue; }
      try {
        const reader = new AbiReader(res.data);
        const tokensOff = reader.index(0), balsOff = reader.index(32);
        const tCount = reader.index(tokensOff), bCount = reader.index(balsOff);
        const wReader = new AbiReader(weightRes.data);
        const wOff = wReader.index(0), wCount = wReader.index(wOff);
        if (tCount !== bCount || tCount !== wCount || tCount < 2) { unread++; continue; }
        let r0: bigint | null = null, r1: bigint | null = null, w0: bigint | null = null, w1: bigint | null = null;
        for (let k = 0; k < tCount; k++) {
          const addr = reader.address(tokensOff + 32 + k * 32);
          const bal = reader.uint(balsOff + 32 + k * 32);
          const weight = wReader.uint(wOff + 32 + k * 32);
          if (addr === pool.token0) { r0 = bal; w0 = weight; }
          else if (addr === pool.token1) { r1 = bal; w1 = weight; }
        }
        if (r0 === null || r1 === null || !w0 || !w1) unread++;
        else if (r0 > 0n && r1 > 0n) {
          // Balancer 加权池现货边际价：(r1 / w1) / (r0 / w0)
          const price = (Number(r1) / Number(w1)) / (Number(r0) / Number(w0));
          if (Number.isFinite(price) && price > 0) states.set(pool.id, { price, reserve0: Number(r0), reserve1: Number(r1) });
        }
      } catch { unread++; }
    }
  }

  if (curveQuoteCandidates.length) {
    const quoteCalls: SubCall[] = curveQuoteCandidates.flatMap(({ pool, dx0, dx1 }) => {
      const [i0, i1] = pool.curveIndices!;
      const encode = (fromIdx: number, toIdx: number, amount: bigint): Hex => pool.kind === KIND_CURVE_CRYPTO
        ? callData('get_dy(uint256,uint256,uint256)', ['uint', 'uint', 'uint'], [BigInt(fromIdx), BigInt(toIdx), amount])
        : callData('get_dy(int128,int128,uint256)', ['int', 'int', 'uint'], [BigInt(fromIdx), BigInt(toIdx), amount]);
      return [
        { target: pool.address, data: encode(i0, i1, dx0) },
        { target: pool.address, data: encode(i1, i0, dx1) },
      ];
    });
    const quoteResults = await multicall(rpc, quoteCalls, block, timeoutMs);
    for (let i = 0; i < curveQuoteCandidates.length; i++) {
      const { pool, b0, b1, dx0, dx1 } = curveQuoteCandidates[i]!;
      const res01 = quoteResults[i * 2]!;
      const res10 = quoteResults[i * 2 + 1]!;
      // 同一池 balances 已读通时，get_dy 单池回滚（暂停/失衡/粉尘池）或正常返回 0n 按不可报价空池跳过，不计 unread；
      // 仅在 success === true 但返回数据解码异常时计 unread（按池计一次）。
      if (!res01.success || !res10.success) continue;
      const dy01 = word(res01, 256, 0);
      const dy10 = word(res10, 256, 0);
      if (dy01 === null || dy10 === null) { unread++; continue; }
      if (dy01 === 0n || dy10 === 0n) continue;
      const rate01 = Number(dy01) / Number(dx0);
      const rate10 = Number(dy10) / Number(dx1);
      const price = Math.sqrt(rate01 / rate10);
      if (Number.isFinite(rate01) && rate01 > 0 && Number.isFinite(rate10) && rate10 > 0 && Number.isFinite(price) && price > 0) {
        states.set(pool.id, { price, reserve0: Number(b0), reserve1: Number(b1), rate01, rate10 });
      }
    }
  }

  return { states, unread };
}

export async function readPoolStates(rpc: RpcClient, pools: readonly Pool[], block: string, timeoutMs?: number): Promise<Map<string, PoolState>> {
  return (await readPoolSnapshot(rpc, pools, block, timeoutMs)).states;
}
