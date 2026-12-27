// Flashbots MEV-Share 同块 Backrun 处理器（docs/mev.md 二期）。
// 反夹击铁律：所有 mev_sendBundle 的 body 长度恒为 2，body[0] 恒为 { hash: targetTxHash }，body[1] 恒为我方 Backrun 且 canRevert=false。
import {
  buildMevShareBackrunPayload,
  submitMevShareBackrunBundle,
  type EthMevShareHintEvent,
  type MevShareBundleSubmitResult,
} from '../eth/mev-share.ts';
import type { BuilderEndpointResult } from '../eth/builder-client.ts';
import { sanitizeEthError } from '../eth/endpoints.ts';
import type { EthFetchImpl } from '../eth/http-pool.ts';
import { toQuantity, type Hex } from './codec.ts';
import { BALANCER_V2_VAULT, UNISWAP_V4_POOL_MANAGER, WETH, type TokenInfo } from './chain.ts';
import { cyclesTouchingPools, selectFlashSource, type Cycle } from './cycles.ts';
import { bestSize, COINBASE_BRIBE_GAS_OVERHEAD, estimateCosts, executeData } from './simulate.ts';
import { freshHead, gate, planTransaction, utcDayStart, type Settings, type TradingHead } from './risk.ts';
import type { RpcClient } from './rpc.ts';
import type { MevStore } from './store.ts';
import type { ChainAccount } from './sender.ts';

const MAX_SEEN_HINTS = 256;

export interface MevShareBackrunContext {
  rpc: RpcClient;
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
  getCycles: () => readonly Cycle[];
  getTokens: () => ReadonlyMap<string, TokenInfo>;
  getPrices: () => ReadonlyMap<string, number>;
  getUsable: () => ReadonlySet<string>;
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
  relayUrl?: string;
  fetchImpl?: EthFetchImpl;
  signal?: AbortSignal;
  getSignal?: () => AbortSignal | undefined;
  now?: () => number;
  log?: (line: string) => void;
}

export interface MevShareBackrunOutcome {
  attempted: boolean;
  submitted: boolean;
  reason: string | null;
  result?: MevShareBundleSubmitResult;
}

/** 校验并构造严格的 2-tx 反跑 mev_sendBundle（禁止任何抢跑或夹击顺序）。 */
export function assertStrictBackrunPayload(params: {
  targetTxHash: Hex;
  backrunRawTx: Hex;
  targetBlockNumber: number;
  maxBlockNumber?: number;
  refundPercent?: number;
}) {
  const payload = buildMevShareBackrunPayload(params);
  if (payload.body.length !== 2 || !('hash' in payload.body[0]) || !('tx' in payload.body[1]) || payload.body[1].canRevert !== false) {
    throw new Error('违反反夹击不变量：Backrun Bundle 须严格为 [targetHash, backrunTx(canRevert=false)]');
  }
  return payload;
}

const sameSettings = (a: Settings, b: Settings): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);

export function createMevShareBackrunner(ctx: MevShareBackrunContext) {
  const now = ctx.now ?? Date.now;
  const seen = new Set<string>();
  let inFlight = false;
  let submittedCount = 0;

  function remember(hash: string): boolean {
    if (seen.has(hash)) return false;
    seen.add(hash);
    if (seen.size > MAX_SEEN_HINTS) {
      const first = seen.values().next().value;
      if (first) seen.delete(first);
    }
    return true;
  }

  async function handleHint(hint: EthMevShareHintEvent): Promise<MevShareBackrunOutcome> {
    if (!remember(hint.hash)) return { attempted: false, submitted: false, reason: '重复提示' };
    if (inFlight) return { attempted: false, submitted: false, reason: '已有在途 Backrun 评估' };
    const settings = ctx.getSettings();
    if (!settings.mevShareEnabled) return { attempted: false, submitted: false, reason: 'MEV-Share 未启用' };
    const activeSignal = ctx.getSignal?.() ?? ctx.signal;
    if (activeSignal?.aborted) return { attempted: false, submitted: false, reason: '引擎已停止' };
    const capturedSession = ctx.currentLiveSession?.() ?? null;
    const head = ctx.getHead();
    const account = ctx.getAccount();
    if (!freshHead(head, now()) || !account) return { attempted: false, submitted: false, reason: '区块过期或链上状态未就绪' };

    // V4 与 Balancer V2 共享单例合约只按精确 poolId 匹配，排除裸单例地址防止无关池 Swap 误触发全部同协议环路
    const matchedKeys = new Set<string>([
      ...hint.matchedAddresses.filter(addr => addr !== UNISWAP_V4_POOL_MANAGER && addr !== BALANCER_V2_VAULT),
      ...hint.matchedPoolIds.flatMap(id => {
        const norm = id.toLowerCase();
        return [norm, `v4:${norm}`];
      }),
    ]);
    const usable = ctx.getUsable();
    const touched = cyclesTouchingPools(ctx.getCycles(), matchedKeys)
      .filter(c => c.hops.every(h => usable.has(h.pool.id)))
      .slice(0, 2);
    if (!touched.length) return { attempted: false, submitted: false, reason: '未命中可用环路' };

    const isAborted = (): boolean => Boolean(activeSignal?.aborted || (ctx.getSignal?.() ?? ctx.signal)?.aborted);

    inFlight = true;
    try {
      const tokens = ctx.getTokens();
      const prices = ctx.getPrices();
      const ethUnit = prices.get(WETH);
      if (ethUnit === undefined) return { attempted: false, submitted: false, reason: '缺少 WETH 定价' };
      const ethUsd = ethUnit * 1e18;
      const targetBlock = head.number + 1;

      for (const cycle of touched) {
        if (isAborted()) return { attempted: true, submitted: false, reason: '引擎已停止' };
        const start = tokens.get(cycle.start);
        const unitUsd = prices.get(cycle.start);
        if (!start || unitUsd === undefined) continue;
        const startUsd = unitUsd * 10 ** start.decimals;
        const flashSource = selectFlashSource(cycle);
        const target = {
          executor: ctx.executor,
          operator: ctx.operator,
          cycle,
          deadlineBlock: BigInt(targetBlock + Math.max(0, settings.bundleBlockSpan - 1)),
          block: toQuantity(head.number),
          flashSource,
        };
        const { best } = await bestSize(ctx.rpc, target, startUsd, start.decimals, settings.maxNotionalUsd);
        if (isAborted()) return { attempted: true, submitted: false, reason: '引擎已停止' };
        if (!best) continue;
        // MEV-Share 反跑恒走 mev_sendBundle 私有 Bundle 通道（绝不发 public_rpc），即使全局默认通道设为 public_rpc 也须按 Bundle 计提 coinbase 贿赂而非烧优先费。
        const bundleSettings: Settings = settings.submitMode === 'bundle' ? settings : { ...settings, submitMode: 'bundle' };
        const useCoinbaseBribe = cycle.start === WETH && bundleSettings.bribeShare > 0;
        const probeBribeWei = useCoinbaseBribe && best.profit > 1n ? 1n : 0n;
        const probeBribeBps = useCoinbaseBribe && best.profit > 1n
          ? Math.min(9_500, Math.max(1, Math.floor(bundleSettings.bribeShare * 10_000)))
          : 0;
        const rawCosts = await estimateCosts(ctx.rpc, target, best.amountIn, probeBribeWei, probeBribeBps);
        if (isAborted()) return { attempted: true, submitted: false, reason: '引擎已停止' };
        if (!rawCosts) continue;
        const gasEstimate = useCoinbaseBribe && probeBribeWei === 0n
          ? rawCosts.gas + COINBASE_BRIBE_GAS_OVERHEAD
          : rawCosts.gas;
        const plan = planTransaction({
          profit: best.profit,
          startDecimals: start.decimals,
          startUsd,
          startIsWeth: cycle.start === WETH,
          ethUsd,
          gasEstimate,
          baseFee: head.baseFee,
          settings: bundleSettings,
        });
        const at = now();
        const path = ctx.pathText(cycle, tokens);
        if (!plan.ok) {
          if (isAborted()) return { attempted: true, submitted: false, reason: '引擎已停止' };
          ctx.store.addOpportunity({
            at, block: head.number, cycleId: cycle.id, path, start: cycle.start, edgeBps: 0,
            amountIn: best.amountIn, profit: best.profit, profitUsd: plan.profitUsd, bribeUsd: plan.bribeUsd,
            costUsd: plan.costUsd, netUsd: plan.netUsd, outcome: 'thin', sourceKind: 'mev_share', reason: plan.reason,
          });
          continue;
        }
        if (isAborted() || !sameSettings(ctx.getSettings(), settings)) {
          return { attempted: true, submitted: false, reason: '运行状态或风控参数已变化' };
        }
        if (!ctx.isLive()) {
          if (isAborted()) return { attempted: true, submitted: false, reason: '引擎已停止' };
          ctx.store.addOpportunity({
            at, block: head.number, cycleId: cycle.id, path, start: cycle.start, edgeBps: 0,
            amountIn: best.amountIn, profit: best.profit, profitUsd: plan.profitUsd, bribeUsd: plan.bribeUsd,
            costUsd: plan.costUsd, netUsd: plan.netUsd, outcome: 'observed', sourceKind: 'mev_share', reason: null,
          });
          return { attempted: true, submitted: false, reason: '观察模式记录' };
        }

        // 跨 await 后同步临界区：抢占统一发送互斥锁、重读最新会话/参数/账户/区块/白名单并按最新 nonce 签名（L089/L091）
        if (ctx.tryAcquireSendLock && !ctx.tryAcquireSendLock()) {
          return { attempted: true, submitted: false, reason: '已有其他并发发单占用发送锁' };
        }
        try {
          const liveSignal = ctx.getSignal?.() ?? ctx.signal;
          if (isAborted() || liveSignal?.aborted || !ctx.isLive()) return { attempted: true, submitted: false, reason: '实盘已停止' };
          if (ctx.currentLiveSession && ctx.currentLiveSession() !== capturedSession) {
            return { attempted: true, submitted: false, reason: '实盘会话已切换' };
          }
          if (!sameSettings(ctx.getSettings(), settings)) return { attempted: true, submitted: false, reason: '风控参数已变化，取消发单' };
          const freshAccount = ctx.getAccount();
          if (!freshAccount) return { attempted: true, submitted: false, reason: '链上状态未就绪' };
          const allowedNow = ctx.getAllowedTokens?.() ?? new Set(ctx.getTokens().keys());
          if (!cycle.hops.every(hop => allowedNow.has(hop.tokenIn) && allowedNow.has(hop.tokenOut))) {
            return { attempted: true, submitted: false, reason: '路径上的代币已移出白名单' };
          }

          const blockReason = ctx.canSend(plan.worstCostWei, freshAccount.nonce);
          if (blockReason) return { attempted: true, submitted: false, reason: blockReason };

          const commitAt = now();
          const { feeWei: spentTodayWei } = ctx.store.settledSince(utcDayStart(commitAt));
          const gated = gate({ settings, spentTodayWei, requiredWei: plan.worstCostWei, walletWei: freshAccount.balance, consecutiveReverts: 0 });
          if (gated) return { attempted: true, submitted: false, reason: gated.reason };
          if (!freshHead(ctx.getHead(), now(), head)) return { attempted: true, submitted: false, reason: '区块已过期或变化' };

          const data = executeData(cycle, {
            flashSource,
            amountIn: best.amountIn,
            minProfit: plan.minProfit,
            bribeWei: plan.bribeWei,
            bribeBps: plan.bribeBps,
            deadlineBlock: target.deadlineBlock,
          });
          const signed = ctx.sign({
            chainId: ctx.chainId,
            nonce: BigInt(freshAccount.nonce),
            maxPriorityFeePerGas: plan.maxPriorityFeePerGas,
            maxFeePerGas: plan.maxFeePerGas,
            gasLimit: plan.gasLimit,
            to: ctx.executor,
            value: 0n,
            data,
          }, ctx.privateKey);

          // 先校验严格反跑顺序再落库提交
          assertStrictBackrunPayload({
            targetTxHash: hint.hash,
            backrunRawTx: signed.raw,
            targetBlockNumber: targetBlock,
            maxBlockNumber: targetBlock + Math.max(0, settings.bundleBlockSpan - 1),
            refundPercent: settings.mevShareRefundPct,
          });

          if (isAborted() || liveSignal?.aborted) return { attempted: true, submitted: false, reason: '引擎已停止' };
          ctx.store.transaction(() => {
            const opportunityId = ctx.store.addOpportunity({
              at: commitAt, block: head.number, cycleId: cycle.id, path, start: cycle.start, edgeBps: 0,
              amountIn: best.amountIn, profit: best.profit, profitUsd: plan.profitUsd, bribeUsd: plan.bribeUsd,
              costUsd: plan.costUsd, netUsd: plan.netUsd, outcome: 'sent', sourceKind: 'mev_share', reason: null,
            });
            ctx.store.recordTx({
              hash: signed.hash, nonce: freshAccount.nonce, raw: signed.raw, createdAt: commitAt,
              deadlineBlock: Number(target.deadlineBlock), submitMode: 'bundle', sourceKind: 'mev_share',
              maxFeePerGas: plan.maxFeePerGas, maxPriorityFeePerGas: plan.maxPriorityFeePerGas,
              worstCostWei: plan.worstCostWei, opportunityId, start: cycle.start, path, expectedProfit: best.profit,
            });
          });

          const res = await submitMevShareBackrunBundle({
            targetTxHash: hint.hash,
            backrunRawTx: signed.raw,
            backrunTxHash: signed.hash,
            targetBlockNumber: targetBlock,
            maxBlockNumber: targetBlock + Math.max(0, settings.bundleBlockSpan - 1),
            refundPercent: settings.mevShareRefundPct,
            relayUrl: ctx.relayUrl,
            identityPrivateKey: ctx.identityPrivateKey,
            fetchImpl: ctx.fetchImpl,
            signal: liveSignal,
            now,
          });
          const builderResult: BuilderEndpointResult = {
            endpointLabel: res.endpointLabel,
            method: 'mev_sendBundle',
            targetBlockNumber: res.targetBlockNumber,
            accepted: res.ok,
            disposition: res.disposition,
            httpStatus: res.httpStatus,
            bundleHash: res.bundleHash,
            txHash: res.backrunTxHash,
            latencyMs: res.latencyMs,
            error: res.error,
          };
          if (res.ok) {
            submittedCount += 1;
            try {
              ctx.store.markSendOutcome(signed.hash, 'sent', null, res.bundleHash);
            } catch { /* store 已关闭时容错跳过，避免在途中止阶段抛错覆盖结果 */ }
            if (!isAborted()) {
              ctx.log?.(`mev: MEV-Share 同块反跑已提交 ${signed.hash}（目标 ${hint.hash.slice(0, 10)}…，预期净利 ${plan.netUsd.toFixed(2)} 美元）`);
            }
          } else {
            try {
              ctx.store.markSendOutcome(signed.hash, res.notSent ? 'expired' : 'unknown', res.error);
            } catch { /* store 已关闭时容错跳过，避免在途中止阶段抛错覆盖结果 */ }
          }
          ctx.onSendOutcome?.({
            session: capturedSession,
            accepted: res.ok,
            rejected: res.disposition === 'rejected',
            error: res.error,
            builderResults: [builderResult],
          });
          if (res.ok) return { attempted: true, submitted: true, reason: null, result: res };
          return { attempted: true, submitted: false, reason: res.error, result: res };
        } finally {
          ctx.releaseSendLock?.();
        }
      }
      return { attempted: true, submitted: false, reason: '模拟无净利' };
    } catch (err) {
      if (isAborted()) return { attempted: true, submitted: false, reason: '引擎已停止' };
      const detail = sanitizeEthError(err);
      ctx.log?.(`mev: MEV-Share 反跑异常：${detail}`);
      return { attempted: true, submitted: false, reason: detail };
    } finally {
      inFlight = false;
    }
  }

  return {
    handleHint,
    submittedCount: () => submittedCount,
  };
}
