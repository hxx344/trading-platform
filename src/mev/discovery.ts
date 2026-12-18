// 二期长尾池自动发现与防蜜罐买卖回环检验（docs/mev.md）。
// 默认关闭，需在设置页显式开启；任何新发现的长尾池须先核对工厂归属，并通过 eth_call 买卖回环防蜜罐/高税检验，才能并入活跃池目录。
import type { EthLogEvent } from '../eth/node-stream.ts';
import { keccak256 } from '../aster/eip712.ts';
import { AbiReader, eventTopic, hexOf, isAddress, lower, selector, type Hex } from './codec.ts';
import {
  FACTORIES,
  KIND_V2,
  KIND_V3,
  KIND_V4,
  START_TOKENS,
  UNISWAP_V4_POOL_MANAGER,
  USDC,
  USDT,
  WETH,
  ZERO_ADDRESS,
  encodeV4Extra,
  v4PoolId,
  type TokenInfo,
} from './chain.ts';
import { executeData } from './simulate.ts';
import { readToken, type Pool } from './pools.ts';
import { RpcError, type RpcClient } from './rpc.ts';
import type { Cycle } from './cycles.ts';

export const MAX_DISCOVERED_POOLS = 200;
export const MAX_REJECTED_TOKENS = 4_096;
export const DISCOVERY_TTL_MS = 6 * 3_600_000;

/** 常见主网起始代币 balanceOf 映射存储槽（用于零余额执行合约的 eth_call 状态覆盖防蜜罐探测）。 */
const BALANCE_STORAGE_SLOTS: Readonly<Record<string, bigint>> = {
  [WETH]: 3n,
  [USDC]: 9n,
  [USDT]: 2n,
};

function erc20BalanceSlot(holder: string, slot: bigint): Hex {
  const key = Buffer.from(
    lower(holder).slice(2).padStart(64, '0') + slot.toString(16).padStart(64, '0'),
    'hex',
  );
  return hexOf(keccak256(key));
}

/** 工厂建池事件 topic0。 */
export const POOL_CREATED_TOPICS = {
  v2PairCreated: eventTopic('PairCreated(address,address,address,uint256)'),
  v3PoolCreated: eventTopic('PoolCreated(address,address,uint24,int24,address)'),
  v4Initialize: eventTopic('Initialize(bytes32,address,address,uint24,int24,address,uint160,int24)'),
} as const;

const NO_PROFIT_SELECTOR = selector('NoProfit(uint256,uint256)');

const FACTORY_MAP = new Map(FACTORIES.map(f => [f.address, f]));
const START_SET = new Set(START_TOKENS.map(t => t.address));

export interface DiscoveryCandidate {
  pool: Pool;
  candidateToken: string;
}

/** 从链上建池事件日志解析长尾候选池（仅接受已登记 V2/V3 工厂与无 Hook 的 Uni v4 池，且至少一侧为 WETH/USDC）。 */
export function parsePoolCreationLog(log: EthLogEvent): DiscoveryCandidate | null {
  if (log.removed || !log.topics.length) return null;
  const topic0 = log.topics[0]!;
  const emitter = lower(log.address);

  // 1) V2 PairCreated(address indexed token0, address indexed token1, address pair, uint256)
  if (topic0 === POOL_CREATED_TOPICS.v2PairCreated && log.topics.length >= 3) {
    const factory = FACTORY_MAP.get(emitter);
    if (!factory || factory.kind !== KIND_V2) return null;
    try {
      const t0 = lower('0x' + log.topics[1]!.slice(26));
      const t1 = lower('0x' + log.topics[2]!.slice(26));
      const pair = new AbiReader(log.data).address(0);
      if (!isAddress(t0) || !isAddress(t1) || !isAddress(pair) || t0 === t1) return null;
      const [token0, token1] = t0 < t1 ? [t0, t1] : [t1, t0];
      const candidateToken = START_SET.has(token0) ? token1 : START_SET.has(token1) ? token0 : null;
      if (!candidateToken || START_SET.has(candidateToken)) return null;
      return {
        candidateToken,
        pool: { id: pair, address: pair, factory: factory.address, kind: KIND_V2, token0, token1, feePpm: factory.feeBps * 100, discovered: true },
      };
    } catch { return null; }
  }

  // 2) V3 PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)
  if (topic0 === POOL_CREATED_TOPICS.v3PoolCreated && log.topics.length >= 4) {
    const factory = FACTORY_MAP.get(emitter);
    if (!factory || factory.kind !== KIND_V3) return null;
    try {
      const t0 = lower('0x' + log.topics[1]!.slice(26));
      const t1 = lower('0x' + log.topics[2]!.slice(26));
      const fee = Number(BigInt(log.topics[3]!));
      const poolAddr = new AbiReader(log.data).address(32);
      if (!isAddress(t0) || !isAddress(t1) || !isAddress(poolAddr) || fee <= 0 || fee >= 100_000) return null;
      const [token0, token1] = t0 < t1 ? [t0, t1] : [t1, t0];
      const candidateToken = START_SET.has(token0) ? token1 : START_SET.has(token1) ? token0 : null;
      if (!candidateToken || START_SET.has(candidateToken)) return null;
      return {
        candidateToken,
        pool: { id: poolAddr, address: poolAddr, factory: factory.address, kind: KIND_V3, token0, token1, feePpm: fee, discovered: true },
      };
    } catch { return null; }
  }

  // 3) Uniswap v4 Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)
  if (topic0 === POOL_CREATED_TOPICS.v4Initialize && emitter === UNISWAP_V4_POOL_MANAGER && log.topics.length >= 4) {
    try {
      const c0 = lower('0x' + log.topics[2]!.slice(26));
      const c1 = lower('0x' + log.topics[3]!.slice(26));
      const reader = new AbiReader(log.data);
      const fee = Number(reader.uint(0));
      const spacing = Number(reader.int(32));
      const hooks = reader.address(64);
      // 严守合约边界：首版强制无 Hook
      if (hooks !== ZERO_ADDRESS || fee <= 0 || fee >= 100_000 || spacing <= 0) return null;
      const isNativeEth = c0 === ZERO_ADDRESS;
      const a = isNativeEth ? WETH : c0;
      const b = c1;
      if (!isAddress(a) || !isAddress(b) || a === b) return null;
      const [token0, token1] = a < b ? [a, b] : [b, a];
      const candidateToken = START_SET.has(token0) ? token1 : START_SET.has(token1) ? token0 : null;
      if (!candidateToken || START_SET.has(candidateToken)) return null;
      const poolId = v4PoolId(token0, token1, fee, spacing, isNativeEth);
      return {
        candidateToken,
        pool: {
          id: `v4:${poolId}`,
          address: UNISWAP_V4_POOL_MANAGER,
          factory: UNISWAP_V4_POOL_MANAGER,
          kind: KIND_V4,
          token0,
          token1,
          feePpm: fee,
          poolId,
          v4Extra: encodeV4Extra(fee, spacing, isNativeEth),
          discovered: true,
        },
      };
    } catch { return null; }
  }

  return null;
}

/**
 * 防蜜罐/高扣税检验：用 eth_call 在两个方向模拟「起始币 -> 候选长尾币 -> 起始币」回环兑换。
 * 若代币无法卖出（蜜罐）或双向扣税/回滚导致无法完成回环，则直接拒绝入池。
 */
export async function verifyPoolNotHoneypot(
  rpc: RpcClient,
  params: {
    executor: string;
    operator: string;
    candidatePool: Pool;
    referencePool: Pool;
    startToken: string;
    probeAmount: bigint;
    deadlineBlock: bigint;
  },
): Promise<{ safe: boolean; reason: string | null }> {
  const { candidatePool, referencePool, startToken } = params;
  const middle = candidatePool.token0 === startToken ? candidatePool.token1 : candidatePool.token0;
  if (candidatePool.id === referencePool.id) return { safe: false, reason: '缺少对照池无法完成双向检验' };
  const refHasBoth = (referencePool.token0 === startToken && referencePool.token1 === middle)
    || (referencePool.token1 === startToken && referencePool.token0 === middle);
  if (!refHasBoth) return { safe: false, reason: '对照池代币不匹配' };

  const cycle: Cycle = {
    id: `probe:${candidatePool.id}>${referencePool.id}`,
    start: startToken,
    hops: [
      { pool: candidatePool, tokenIn: startToken, tokenOut: middle },
      { pool: referencePool, tokenIn: middle, tokenOut: startToken },
    ],
  };
  const data = executeData(cycle, {
    amountIn: params.probeAmount,
    minProfit: 0n,
    bribeWei: 0n,
    bribeBps: 0,
    deadlineBlock: params.deadlineBlock,
  });

  try {
    // 真实 MevExecutor 余额恒为 0，给 eth_call 附加 EIP-1186 stateDiff 预置 2 * probeAmount 余额，
    // 使正常池能完成闪兑还款并走到 NoProfit(after, before)，按 probeAmount 口径严格核验双向损耗 <= 15%。
    const slot = BALANCE_STORAGE_SLOTS[lower(startToken)];
    const callObj = { from: params.operator, to: params.executor, data };
    const callParams: unknown[] = slot !== undefined
      ? [
          callObj,
          'latest',
          {
            [lower(startToken)]: {
              stateDiff: {
                [erc20BalanceSlot(params.executor, slot)]: `0x${(params.probeAmount * 2n).toString(16).padStart(64, '0')}`,
              },
            },
          },
        ]
      : [callObj, 'latest'];
    const raw = await rpc.request('eth_call', callParams, 2_500);
    if (typeof raw === 'string' && raw.length >= 66) return { safe: true, reason: null };
    return { safe: false, reason: '蜜罐检验应答无效' };
  } catch (err) {
    if (err instanceof RpcError && (err.code === -32601 || err.code === -32602)) {
      return { safe: false, reason: '节点不支持 eth_call 状态覆盖，拒绝放行长尾候选池' };
    }
    const errData = (err as { data?: unknown })?.data;
    const hex: Hex | null = typeof errData === 'string' ? errData
      : errData && typeof errData === 'object' && typeof (errData as { data?: unknown }).data === 'string'
        ? (errData as { data: string }).data
        : null;
    // NoProfit(uint256 balanceAfter, uint256 balanceBefore)：
    // 严格按本次探测额 probeAmount 衡量净损耗（loss = before - after <= 15% * probeAmount），
    // 防止合约意外存在额外余额时 100% 扣税蜜罐被稀释误放行。
    if (hex && hex.toLowerCase().startsWith(NO_PROFIT_SELECTOR) && hex.length >= 138) {
      try {
        const reader = new AbiReader('0x' + hex.slice(10));
        const after = reader.uint(0), before = reader.uint(32);
        if (before >= params.probeAmount && before >= after) {
          const loss = before - after;
          if (loss * 100n <= params.probeAmount * 15n) return { safe: true, reason: null };
        }
        return { safe: false, reason: '双向买卖损耗超过 15%（疑似高税/蜜罐代币）' };
      } catch { /* fallthrough */ }
    }
    return { safe: false, reason: '买卖回环模拟失败（疑似蜜罐或无有效流动性）' };
  }
}

export function createLongTailDiscovery(options: {
  rpc: RpcClient;
  executor: string;
  operator: string;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const discovered = new Map<string, { pool: Pool; addedAt: number }>();
  const rejectedTokens = new Set<string>();
  let rejectedHoneypots = 0;

  function prune(): void {
    const cutoff = now() - DISCOVERY_TTL_MS;
    for (const [id, entry] of discovered) {
      if (entry.addedAt < cutoff) discovered.delete(id);
    }
  }

  function rememberRejected(token: string): void {
    rejectedTokens.add(token);
    if (rejectedTokens.size > MAX_REJECTED_TOKENS) {
      const oldest = rejectedTokens.values().next().value;
      if (oldest !== undefined) rejectedTokens.delete(oldest);
    }
  }

  async function inspectCandidate(
    candidate: DiscoveryCandidate,
    existingPools: readonly Pool[],
    deadlineBlock: bigint,
  ): Promise<{ admitted: boolean; reason: string | null; tokenInfo?: TokenInfo }> {
    prune();
    if (discovered.has(candidate.pool.id)) return { admitted: false, reason: '已收录' };
    if (rejectedTokens.has(candidate.candidateToken)) return { admitted: false, reason: '代币已在蜜罐拒绝表' };
    if (discovered.size >= MAX_DISCOVERED_POOLS) return { admitted: false, reason: '已达长尾池上限' };

    const tokenInfo = await readToken(options.rpc, candidate.candidateToken).catch(() => null);
    if (!tokenInfo) {
      rememberRejected(candidate.candidateToken);
      rejectedHoneypots += 1;
      return { admitted: false, reason: '无法读取 ERC-20 元数据' };
    }

    const startToken = candidate.pool.token0 === candidate.candidateToken ? candidate.pool.token1 : candidate.pool.token0;
    const reference = existingPools.find(p =>
      p.id !== candidate.pool.id
      && ((p.token0 === startToken && p.token1 === candidate.candidateToken) || (p.token1 === startToken && p.token0 === candidate.candidateToken)),
    );
    if (!reference) return { admitted: false, reason: '尚无同交易对对照池可成环' };

    const probeAmount = startToken === WETH ? 10n ** 15n : 10n ** 6n; // 0.001 WETH 或 1 USDC
    const check = await verifyPoolNotHoneypot(options.rpc, {
      executor: options.executor,
      operator: options.operator,
      candidatePool: candidate.pool,
      referencePool: reference,
      startToken,
      probeAmount,
      deadlineBlock,
    });
    if (!check.safe) {
      rememberRejected(candidate.candidateToken);
      rejectedHoneypots += 1;
      return { admitted: false, reason: check.reason };
    }

    discovered.set(candidate.pool.id, { pool: candidate.pool, addedAt: now() });
    return { admitted: true, reason: null, tokenInfo };
  }

  return {
    inspectCandidate,
    pools(): Pool[] { prune(); return [...discovered.values()].map(e => e.pool); },
    forgetPool(id: string): void { discovered.delete(id); },
    removeTokenPools(token: string): void {
      const target = lower(token);
      for (const [id, entry] of discovered) {
        if (entry.pool.token0 === target || entry.pool.token1 === target) discovered.delete(id);
      }
    },
    stats: () => ({ discoveredPools: discovered.size, rejectedHoneypots }),
    clear: () => { discovered.clear(); },
  };
}
