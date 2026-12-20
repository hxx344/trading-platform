// 本地节点 Mempool（newPendingTransactions）同块 Backrun 模块（docs/mev.md 二期）。
// 反夹击硬不变量：构造的 Bundle 长度恒为 2，txs[0] 恒为目标交易，txs[1] 恒为我方套利交易，绝不抢跑或夹击。
import type { BuilderEndpointResult } from '../eth/builder-client.ts';
import { sanitizeEthError } from '../eth/endpoints.ts';
import type { EthPendingTxEvent } from '../eth/node-stream.ts';
import type { EthFetchImpl } from '../eth/http-pool.ts';
import { AbiReader, isHex, type Hex } from './codec.ts';
import { MAINNET_DEX_ROUTERS, UNISWAP_V4_POOL_MANAGER, WETH, type TokenInfo } from './chain.ts';
import { cyclesTouchingPools, selectFlashSource, type Cycle } from './cycles.ts';
import { COINBASE_BRIBE_GAS_OVERHEAD, executeData, gridSizes, simulateBundleLocal } from './simulate.ts';
import { freshHead, planTransaction, type Settings, type TradingHead } from './risk.ts';
import { sendRecorded, type ChainAccount } from './sender.ts';
import type { RpcClient } from './rpc.ts';
import type { MevStore } from './store.ts';

const MAX_SEEN_PENDING = 512;

/** 严格构造 2-tx 反跑 Bundle：[targetRawTx, backrunRawTx]。拒绝任意抢跑、同 tx 或 3-tx 夹击。 */
export function buildMempoolBackrunBundle(targetRawTx: Hex, backrunRawTx: Hex): readonly [Hex, Hex] {
  if (!isHex(targetRawTx) || targetRawTx.length < 10) throw new TypeError('目标交易 rawTx 无效');
  if (!isHex(backrunRawTx) || backrunRawTx.length < 10) throw new TypeError('反跑交易 rawTx 无效');
  const normTarget = targetRawTx.toLowerCase();
  const normBackrun = backrunRawTx.toLowerCase();
  if (normTarget === normBackrun) throw new RangeError('目标交易与反跑交易不可相同');
  return [normTarget, normBackrun] as const;
}

/** 快速判断 pending tx 是否值得进入本地模拟（须命中已知 DEX 路由或已监控池，且带非空调用数据）。 */
export function isInterestingPendingTx(tx: EthPendingTxEvent, watchedAddresses: ReadonlySet<string>): boolean {
  if (!tx.to || tx.input.length < 10) return false;
  return MAINNET_DEX_ROUTERS.has(tx.to) || watchedAddresses.has(tx.to);
}

const HEX_NIBBLE = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let c = 48; c <= 57; c++) table[c] = c - 48;
  for (let c = 65; c <= 70; c++) table[c] = c - 55;
  for (let c = 97; c <= 102; c++) table[c] = c - 87;
  return table;
})();

interface HexPatternEntry {
  readonly hex: string;
  readonly len: number;
  readonly hi16: number;
  readonly firstCode: number;
  /** >=0 表示 poolIdx；<0 表示 -(tokenIdx + 1) */
  readonly tag: number;
}

interface CompiledMempoolMatcher {
  readonly compiledLen: number;
  readonly poolIds: readonly string[];
  readonly toAddressPoolIds: Map<string, readonly string[]>;
  readonly tail16Mask: Uint8Array;
  readonly buckets: (HexPatternEntry[] | undefined)[];
  readonly tokenCount: number;
  readonly hopOffsets: Int32Array;
  readonly hopT0: Int32Array;
  readonly hopT1: Int32Array;
  readonly tokenHit: Uint8Array;
}

const MEMPOOL_MATCHER_CACHE = new WeakMap<readonly Cycle[], CompiledMempoolMatcher>();

/** 取十六进制串末尾 8 个 nibble（高 16 位 hi16 + 低 16 位 lo16），彻底避开 ABI 左补零、CREATE2 前导零及 bytes32 高位零碰撞。 */
function tail32OfHex(hex: string): { hi16: number; lo16: number } | null {
  const L = hex.length;
  if (L < 40) return null;
  let hi16 = 0;
  for (let k = L - 8; k < L - 4; k++) {
    const c = hex.charCodeAt(k);
    const n = c < 128 ? HEX_NIBBLE[c]! : -1;
    if (n < 0) return null;
    hi16 = (hi16 << 4) | n;
  }
  let lo16 = 0;
  for (let k = L - 4; k < L; k++) {
    const c = hex.charCodeAt(k);
    const n = c < 128 ? HEX_NIBBLE[c]! : -1;
    if (n < 0) return null;
    lo16 = (lo16 << 4) | n;
  }
  return { hi16, lo16 };
}

function getCompiledMempoolMatcher(allCycles: readonly Cycle[]): CompiledMempoolMatcher {
  const cached = MEMPOOL_MATCHER_CACHE.get(allCycles);
  if (cached && cached.compiledLen === allCycles.length) return cached;

  const poolIds: string[] = [];
  const seenPools = new Map<string, number>();
  const seenTokens = new Map<string, number>();
  const toAddressPoolIds = new Map<string, string[]>();
  const tail16Mask = new Uint8Array(65_536);
  const buckets = new Array<HexPatternEntry[] | undefined>(65_536);

  const registerPattern = (rawHexWith0x: string, tag: number): void => {
    const hex = (rawHexWith0x.startsWith('0x') || rawHexWith0x.startsWith('0X')
      ? rawHexWith0x.slice(2)
      : rawHexWith0x).toLowerCase();
    const t32 = tail32OfHex(hex);
    if (!t32) return;
    tail16Mask[t32.lo16] = 1;
    let list = buckets[t32.lo16];
    if (!list) {
      list = [];
      buckets[t32.lo16] = list;
    }
    list.push({
      hex,
      len: hex.length,
      hi16: t32.hi16,
      firstCode: hex.charCodeAt(0),
      tag,
    });
  };

  let totalHops = 0;
  for (let ci = 0; ci < allCycles.length; ci++) totalHops += allCycles[ci]!.hops.length;

  const hopOffsets = new Int32Array(allCycles.length + 1);
  const hopT0 = new Int32Array(totalHops);
  const hopT1 = new Int32Array(totalHops);
  let cursor = 0;

  const ensureToken = (tok: string): number => {
    let idx = seenTokens.get(tok);
    if (idx === undefined) {
      idx = seenTokens.size;
      seenTokens.set(tok, idx);
      registerPattern(tok, -(idx + 1));
    }
    return idx;
  };

  for (let ci = 0; ci < allCycles.length; ci++) {
    hopOffsets[ci] = cursor;
    const hops = allCycles[ci]!.hops;
    for (let hi = 0; hi < hops.length; hi++) {
      const pool = hops[hi]!.pool;
      if (!seenPools.has(pool.id)) {
        const pIdx = poolIds.length;
        seenPools.set(pool.id, pIdx);
        poolIds.push(pool.id);
        if (pool.poolId) {
          registerPattern(pool.poolId, pIdx);
        }
        if (pool.address !== UNISWAP_V4_POOL_MANAGER) {
          const addrLower = pool.address.toLowerCase();
          let list = toAddressPoolIds.get(addrLower);
          if (!list) {
            list = [];
            toAddressPoolIds.set(addrLower, list);
          }
          list.push(pool.id);
          registerPattern(addrLower, pIdx);
        }
      }
      hopT0[cursor] = ensureToken(pool.token0);
      hopT1[cursor] = ensureToken(pool.token1);
      cursor++;
    }
  }
  hopOffsets[allCycles.length] = cursor;

  const matcher: CompiledMempoolMatcher = {
    compiledLen: allCycles.length,
    poolIds,
    toAddressPoolIds,
    tail16Mask,
    buckets,
    tokenCount: seenTokens.size,
    hopOffsets,
    hopT0,
    hopT1,
    tokenHit: new Uint8Array(seenTokens.size),
  };
  MEMPOOL_MATCHER_CACHE.set(allCycles, matcher);
  return matcher;
}

/** 按目标交易触及的池地址 / poolId / 代币对单遍扫描筛选相关环路，避免 O(C*P) 全量重复子串匹配。 */
export function selectMempoolCycles(allCycles: readonly Cycle[], tx: EthPendingTxEvent, limit = 3): Cycle[] {
  if (!allCycles.length || limit <= 0) return [];
  const to = tx.to?.toLowerCase() ?? null;
  const calldata = tx.input.toLowerCase();
  const isRouter = Boolean(to && MAINNET_DEX_ROUTERS.has(to));

  const matcher = getCompiledMempoolMatcher(allCycles);
  const { poolIds, toAddressPoolIds, tail16Mask, buckets, tokenHit, hopOffsets, hopT0, hopT1 } = matcher;
  tokenHit.fill(0);

  let matchedPools: Set<string> | null = null;
  let hasMatchedToken = false;

  if (to) {
    const directPools = toAddressPoolIds.get(to);
    if (directPools) {
      matchedPools = new Set(directPools);
    }
  }

  const startOffset = calldata.startsWith('0x') ? 2 : 0;
  const dataLen = calldata.length;
  if (dataLen - startOffset >= 40) {
    let validRun = 0;
    let w32 = 0;
    for (let i = startOffset; i < dataLen; i++) {
      const code = calldata.charCodeAt(i);
      const nib = code < 128 ? HEX_NIBBLE[code]! : -1;
      if (nib < 0) {
        validRun = 0;
        w32 = 0;
        continue;
      }
      w32 = ((w32 << 4) | nib) | 0;
      validRun++;
      if (validRun < 40) continue;
      const lo16 = w32 & 0xffff;
      if (tail16Mask[lo16] === 0) continue;

      const entries = buckets[lo16];
      if (!entries) continue;
      const hi16 = (w32 >>> 16) & 0xffff;
      for (let e = 0; e < entries.length; e++) {
        const entry = entries[e]!;
        if (entry.hi16 !== hi16 || validRun < entry.len) continue;
        const pos = i - entry.len + 1;
        if (calldata.charCodeAt(pos) !== entry.firstCode) continue;
        if (!calldata.startsWith(entry.hex, pos)) continue;
        if (entry.tag >= 0) {
          if (!matchedPools) matchedPools = new Set();
          matchedPools.add(poolIds[entry.tag]!);
        } else {
          tokenHit[-entry.tag - 1] = 1;
          hasMatchedToken = true;
        }
      }
    }
  }

  if (matchedPools && matchedPools.size > 0) {
    return cyclesTouchingPools(allCycles, matchedPools).slice(0, limit);
  }
  // 直接调指定监控池（非已知路由器）但未命中任何环路时不再盲目模拟无关环路
  if (!isRouter) return [];

  if (hasMatchedToken) {
    const pairMatched: Cycle[] = [];
    const singleMatched: Cycle[] = [];
    for (let ci = 0; ci < allCycles.length; ci++) {
      const fromHop = hopOffsets[ci]!;
      const toHop = hopOffsets[ci + 1]!;
      let hasPair = false;
      let hasSingle = false;
      for (let h = fromHop; h < toHop; h++) {
        const hit0 = tokenHit[hopT0[h]!] === 1;
        const hit1 = tokenHit[hopT1[h]!] === 1;
        if (hit0 && hit1) {
          hasPair = true;
          break;
        }
        if (hit0 || hit1) hasSingle = true;
      }
      if (hasPair) {
        pairMatched.push(allCycles[ci]!);
        if (pairMatched.length >= limit) return pairMatched;
      } else if (hasSingle && singleMatched.length < limit) {
        singleMatched.push(allCycles[ci]!);
      }
    }
    if (pairMatched.length > 0) return pairMatched;
    if (singleMatched.length > 0) return singleMatched;
  }
  return allCycles.slice(0, limit);
}

export interface MempoolBackrunContext {
  rpc: RpcClient;
  sendRpc: RpcClient;
  store: MevStore;
  chainId: bigint;
  executor: string;
  operator: string;
  privateKey: string;
  identityPrivateKey: string;
  sign: (tx: {
    chainId: bigint;
    nonce: bigint;
    maxPriorityFeePerGas: bigint;
    maxFeePerGas: bigint;
    gasLimit: bigint;
    to: string;
    value: bigint;
    data: Hex;
  }, privateKey: string) => { raw: Hex; hash: Hex };
  getHead: () => TradingHead | null;
  getAccount: () => ChainAccount | null;
  getSettings: () => Settings;
  getWatchedAddresses: () => ReadonlySet<string>;
  getTopCycles: () => readonly Cycle[];
  getTokens: () => ReadonlyMap<string, TokenInfo>;
  getPrices: () => ReadonlyMap<string, number>;
  isLive: () => boolean;
  currentLiveSession?: () => string | null;
  getAllowedTokens?: () => ReadonlySet<string>;
  tryAcquireSendLock?: () => boolean;
  releaseSendLock?: () => void;
  canSend: (requiredWei: bigint, nonce: number) => string | null;
  onSendOutcome?: (outcome: {
    session: string | null;
    accepted: boolean;
    rejected: boolean;
    error: string | null;
    builderResults: readonly BuilderEndpointResult[];
  }) => void;
  pathText: (cycle: Cycle, tokens: ReadonlyMap<string, TokenInfo>) => string;
  fetchImpl?: EthFetchImpl;
  signal?: AbortSignal;
  getSignal?: () => AbortSignal | undefined;
  now?: () => number;
  log?: (line: string) => void;
}

export interface MempoolBackrunStats {
  seenTxs: number;
  simulated: number;
  submitted: number;
}

const sameSettings = (a: Settings, b: Settings): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

export function createMempoolBackrunner(ctx: MempoolBackrunContext) {
  const now = ctx.now ?? Date.now;
  const seen = new Set<string>();
  let inFlight = 0;
  let seenTxs = 0;
  let simulated = 0;
  let submitted = 0;

  function remember(hash: string): boolean {
    if (seen.has(hash)) return false;
    seen.add(hash);
    if (seen.size > MAX_SEEN_PENDING) {
      const oldest = seen.values().next().value;
      if (oldest) seen.delete(oldest);
    }
    return true;
  }

  async function handlePendingTx(tx: EthPendingTxEvent): Promise<{ simulated: boolean; submitted: boolean; reason: string | null }> {
    const settings = ctx.getSettings();
    if (!settings.mempoolBackrunEnabled) return { simulated: false, submitted: false, reason: 'Mempool Backrun 未启用' };
    if (!remember(tx.hash)) return { simulated: false, submitted: false, reason: '重复交易' };
    if (!isInterestingPendingTx(tx, ctx.getWatchedAddresses())) return { simulated: false, submitted: false, reason: '非目标 DEX 交易' };
    seenTxs += 1;
    if (inFlight >= 2) return { simulated: false, submitted: false, reason: '并发模拟已满' };

    const activeSignal = ctx.getSignal?.() ?? ctx.signal;
    if (activeSignal?.aborted) return { simulated: false, submitted: false, reason: '引擎已停止' };
    const capturedSession = ctx.currentLiveSession?.() ?? null;
    const head = ctx.getHead();
    const account = ctx.getAccount();
    if (!freshHead(head, now()) || !account) return { simulated: false, submitted: false, reason: '区块过期或链上状态未就绪' };

    const isAborted = (): boolean => Boolean(activeSignal?.aborted || (ctx.getSignal?.() ?? ctx.signal)?.aborted);
    let didSimulate = false;

    inFlight += 1;
    try {
      let victimRaw = tx.raw;
      if (!victimRaw) {
        try {
          const rawRes = await ctx.rpc.request('eth_getRawTransactionByHash', [tx.hash], 1_500);
          if (typeof rawRes === 'string' && isHex(rawRes) && rawRes.length >= 10) victimRaw = rawRes.toLowerCase();
        } catch {
          // 节点不支持 eth_getRawTransactionByHash 时仅作只读 eth_callMany 观察评估，无法打包 2-tx 私有 Bundle
        }
      }
      if (isAborted()) return { simulated: false, submitted: false, reason: '引擎已停止' };

      const tokens = ctx.getTokens();
      const prices = ctx.getPrices();
      const ethUnit = prices.get(WETH);
      if (ethUnit === undefined) return { simulated: false, submitted: false, reason: '缺少 WETH 定价' };
      const ethUsd = ethUnit * 1e18;
      const targetBlock = head.number + 1;
      const deadlineBlock = BigInt(targetBlock + Math.max(0, settings.bundleBlockSpan - 1));
      const cycles = selectMempoolCycles(ctx.getTopCycles(), tx, 3);
      if (!cycles.length) return { simulated: false, submitted: false, reason: '未命中可用环路' };

      for (const cycle of cycles) {
        if (isAborted()) return { simulated: didSimulate, submitted: false, reason: '引擎已停止' };
        const start = tokens.get(cycle.start);
        const unitUsd = prices.get(cycle.start);
        if (!start || unitUsd === undefined) continue;
        const startUsd = unitUsd * 10 ** start.decimals;
        const sizes = gridSizes(startUsd, start.decimals, settings.maxNotionalUsd);
        const probeSize = sizes[Math.min(2, sizes.length - 1)];
        if (!probeSize) continue;

        const flashSource = selectFlashSource(cycle);
        const probeData = executeData(cycle, {
          flashSource, amountIn: probeSize, minProfit: 0n, bribeWei: 0n, bribeBps: 0, deadlineBlock,
        });
        simulated += 1;
        didSimulate = true;
        const sim = await simulateBundleLocal(ctx.rpc, {
          calls: [
            { from: tx.from, to: tx.to, data: tx.input, value: tx.value, ...(tx.gas > 0n ? { gas: tx.gas } : {}) },
            { from: ctx.operator, to: ctx.executor, data: probeData },
          ],
          blockNumber: head.number,
          timeoutMs: 2_000,
        });
        if (isAborted()) return { simulated: true, submitted: false, reason: '引擎已停止' };
        if (!sim || !sim.ok || sim.results.length !== 2) continue;
        const ourResult = sim.results[1]!;
        if (!ourResult.returnData || ourResult.returnData.length < 66) continue;
        let grossProfit = 0n;
        try { grossProfit = new AbiReader(ourResult.returnData).uint(0); } catch { continue; }
        if (grossProfit <= 0n) continue;

        const useCoinbaseBribe = cycle.start === WETH && settings.submitMode !== 'public_rpc' && settings.bribeShare > 0;
        const baseGasEstimate = ourResult.gasUsed > 0n ? ourResult.gasUsed : 350_000n;
        const gasEstimate = baseGasEstimate + (useCoinbaseBribe ? COINBASE_BRIBE_GAS_OVERHEAD : 0n);
        const plan = planTransaction({
          profit: grossProfit, startDecimals: start.decimals, startUsd,
          startIsWeth: cycle.start === WETH, ethUsd, gasEstimate, baseFee: head.baseFee, settings,
        });
        const at = now();
        const path = ctx.pathText(cycle, tokens);
        if (!plan.ok) {
          if (isAborted()) return { simulated: true, submitted: false, reason: '引擎已停止' };
          ctx.store.addOpportunity({
            at, block: head.number, cycleId: cycle.id, path, start: cycle.start, edgeBps: 0,
            amountIn: probeSize, profit: grossProfit, profitUsd: plan.profitUsd, bribeUsd: plan.bribeUsd,
            costUsd: plan.costUsd, netUsd: plan.netUsd, outcome: 'thin', sourceKind: 'mempool_backrun', reason: plan.reason,
          });
          continue;
        }
        if (isAborted() || !sameSettings(ctx.getSettings(), settings)) {
          return { simulated: true, submitted: false, reason: '运行状态或风控参数已变化' };
        }
        if (!ctx.isLive() || !victimRaw) {
          if (isAborted()) return { simulated: true, submitted: false, reason: '引擎已停止' };
          ctx.store.addOpportunity({
            at, block: head.number, cycleId: cycle.id, path, start: cycle.start, edgeBps: 0,
            amountIn: probeSize, profit: grossProfit, profitUsd: plan.profitUsd, bribeUsd: plan.bribeUsd,
            costUsd: plan.costUsd, netUsd: plan.netUsd, outcome: 'observed', sourceKind: 'mempool_backrun',
            reason: !victimRaw ? '节点未返回原始 pending 交易字节' : null,
          });
          return { simulated: true, submitted: false, reason: !victimRaw ? '缺少目标 rawTx' : '观察模式记录' };
        }
        if (settings.submitMode === 'public_rpc' || settings.builderEndpoints.length === 0) {
          return { simulated: true, submitted: false, reason: 'Mempool 2-tx 反跑需要启用私有 Builder 通道' };
        }

        const preSignAccount = ctx.getAccount();
        if (!preSignAccount) return { simulated: true, submitted: false, reason: '账户状态未就绪' };
        const signedNonce = preSignAccount.nonce;
        const blocked = ctx.canSend(plan.worstCostWei, signedNonce);
        if (blocked) return { simulated: true, submitted: false, reason: blocked };
        if (!freshHead(ctx.getHead(), now(), head)) return { simulated: true, submitted: false, reason: '区块已过期或变化' };

        const finalData = executeData(cycle, {
          flashSource, amountIn: probeSize, minProfit: plan.minProfit,
          bribeWei: plan.bribeWei, bribeBps: plan.bribeBps, deadlineBlock,
        });
        const signed = ctx.sign({
          chainId: ctx.chainId,
          nonce: BigInt(signedNonce),
          maxPriorityFeePerGas: plan.maxPriorityFeePerGas,
          maxFeePerGas: plan.maxFeePerGas,
          gasLimit: plan.gasLimit,
          to: ctx.executor,
          value: 0n,
          data: finalData,
        }, ctx.privateKey);

        // 严守反夹击顺序不变量：[victimRaw, signed.raw]
        const bundleTxs = buildMempoolBackrunBundle(victimRaw, signed.raw);

        // 若本地节点支持 eth_callBundle，发单前再验证 2-tx 实际签名 Bundle
        const finalCheck = await simulateBundleLocal(ctx.rpc, {
          signedTxs: bundleTxs,
          blockNumber: head.number,
          timeoutMs: 1_500,
        });
        if (isAborted()) return { simulated: true, submitted: false, reason: '引擎已停止' };
        if (finalCheck && !finalCheck.ok) continue;

        // 跨 await 后同步临界区：必须先抢占统一发送互斥锁并重新核对实盘会话、最新参数、最新 nonce、窗口与白名单（L089/L091）
        if (ctx.tryAcquireSendLock && !ctx.tryAcquireSendLock()) {
          return { simulated: true, submitted: false, reason: '已有其他并发发单占用发送锁' };
        }
        try {
          const liveSignal = ctx.getSignal?.() ?? ctx.signal;
          if (isAborted() || liveSignal?.aborted || !ctx.isLive()) return { simulated: true, submitted: false, reason: '实盘已停止' };
          if (ctx.currentLiveSession && ctx.currentLiveSession() !== capturedSession) {
            return { simulated: true, submitted: false, reason: '实盘会话已切换' };
          }
          if (!sameSettings(ctx.getSettings(), settings)) return { simulated: true, submitted: false, reason: '风控参数已变化，取消发单' };
          const freshAccount = ctx.getAccount();
          if (!freshAccount) return { simulated: true, submitted: false, reason: '链上状态未就绪' };
          if (freshAccount.nonce !== signedNonce) return { simulated: true, submitted: false, reason: '账户 nonce 已推进，放弃旧签名' };
          const allowedNow = ctx.getAllowedTokens?.() ?? new Set(ctx.getTokens().keys());
          if (!cycle.hops.every(hop => allowedNow.has(hop.tokenIn) && allowedNow.has(hop.tokenOut))) {
            return { simulated: true, submitted: false, reason: '路径上的代币已移出白名单' };
          }
          const blockedNow = ctx.canSend(plan.worstCostWei, freshAccount.nonce);
          if (blockedNow) return { simulated: true, submitted: false, reason: blockedNow };

          const commitAt = now();
          if (!freshHead(ctx.getHead(), commitAt, head)) return { simulated: true, submitted: false, reason: '区块已过期或变化' };
          if (isAborted() || liveSignal?.aborted) return { simulated: true, submitted: false, reason: '引擎已停止' };
          ctx.store.transaction(() => {
            const opportunityId = ctx.store.addOpportunity({
              at: commitAt, block: head.number, cycleId: cycle.id, path, start: cycle.start, edgeBps: 0,
              amountIn: probeSize, profit: grossProfit, profitUsd: plan.profitUsd, bribeUsd: plan.bribeUsd,
              costUsd: plan.costUsd, netUsd: plan.netUsd, outcome: 'sent', sourceKind: 'mempool_backrun', reason: null,
            });
            ctx.store.recordTx({
              hash: signed.hash, nonce: freshAccount.nonce, raw: signed.raw, createdAt: commitAt,
              deadlineBlock: Number(deadlineBlock), submitMode: 'bundle', sourceKind: 'mempool_backrun',
              maxFeePerGas: plan.maxFeePerGas, maxPriorityFeePerGas: plan.maxPriorityFeePerGas,
              worstCostWei: plan.worstCostWei, opportunityId, start: cycle.start, path, expectedProfit: grossProfit,
            });
          });

          const sent = await sendRecorded(ctx.sendRpc, ctx.store, { hash: signed.hash, raw: signed.raw, nonce: freshAccount.nonce }, {
            submitMode: 'bundle',
            targetBlockNumber: targetBlock,
            blockSpan: settings.bundleBlockSpan,
            builderEndpoints: settings.builderEndpoints,
            identityPrivateKey: ctx.identityPrivateKey,
            bundleTxs,
            fetchImpl: ctx.fetchImpl,
            signal: liveSignal,
          });
          ctx.onSendOutcome?.({
            session: capturedSession,
            accepted: sent.accepted,
            rejected: sent.rejected,
            error: sent.error,
            builderResults: sent.builderResults,
          });
          if (sent.accepted) {
            submitted += 1;
            ctx.log?.(`mev: Mempool 2-tx 反跑已扇出 ${signed.hash}（目标 ${tx.hash.slice(0, 10)}…，预期净利 ${plan.netUsd.toFixed(2)} 美元）`);
            return { simulated: true, submitted: true, reason: null };
          }
          return { simulated: true, submitted: false, reason: sent.error };
        } finally {
          ctx.releaseSendLock?.();
        }
      }
      return { simulated: didSimulate, submitted: false, reason: '模拟无净利' };
    } catch (err) {
      if (isAborted()) return { simulated: didSimulate, submitted: false, reason: '引擎已停止' };
      const detail = sanitizeEthError(err);
      ctx.log?.(`mev: Mempool 反跑异常：${detail}`);
      return { simulated: didSimulate, submitted: false, reason: detail };
    } finally {
      inFlight -= 1;
    }
  }

  return {
    handlePendingTx,
    stats: (): MempoolBackrunStats => ({ seenTxs, simulated, submitted }),
  };
}
