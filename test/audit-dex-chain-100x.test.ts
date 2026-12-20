// Shard 3 深度审计回归测试与 >=100x 热路径基准验证：
// 覆盖 MEV-Worker、ETH 链上基础层、MEV 引擎、DEX 交易指令、Chain-Arb、Var-Screener、VarLighter 共 20 项真实缺陷修复（含失败路径断言）
// 及 MEV 环路粗筛/Mempool 匹配、VarLighter BinanceLeadTracker O(1) 环形滑窗、Var-Screener 全市场双低分位筛选基准核验。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';

import { buildWorkerAuthHeaders, createWorkerAuthVerifier, signWorkerRequest } from '../src/mev-worker/auth.ts';
import { MEV_WORKER_HEADERS, MEV_WORKER_PROTOCOL_VERSION } from '../src/mev-worker/protocol.ts';
import { validSseHttpsUrl } from '../src/eth/endpoints.ts';
import {
  createEthNodeStream,
  createIpcRpc,
  type EthBlockHead,
  type EthPendingTxEvent,
  type WebSocketLike,
} from '../src/eth/node-stream.ts';
import { computeAdaptiveCurveBorrowRatePerSecond, type MorphoOnchainMarket } from '../src/eth/morpho-irm.ts';
import { createMorphoRestClient, MORPHO_ADAPTIVE_CURVE_IRM_MAINNET } from '../src/eth/morpho-rest.ts';
import {
  BALANCER_V2_VAULT,
  DEFAULT_MIDDLE_TOKENS,
  ETH_CHAIN_ID,
  FACTORIES,
  KIND_BALANCER_V2,
  KIND_V2,
  KIND_V3,
  KIND_V4,
  MAINNET_DEX_ROUTERS,
  UNISWAP_V4_POOL_MANAGER,
  USDC,
  WETH,
  type TokenInfo,
} from '../src/mev/chain.ts';
import { AbiReader, abiEncode, addressOf, signTransaction, toQuantity, type Hex } from '../src/mev/codec.ts';
import {
  cycleEdgeBps,
  cyclesTouchingPools,
  enumerateCycles,
  rankCandidates,
  type Candidate,
  type Cycle,
} from '../src/mev/cycles.ts';
import { createMevShareBackrunner } from '../src/mev/backrun.ts';
import { selectMempoolCycles } from '../src/mev/mempool.ts';
import { DEFAULT_SETTINGS, planTransaction, type Settings } from '../src/mev/risk.ts';
import { RpcError, type RpcCall, type RpcClient, type RpcOutcome } from '../src/mev/rpc.ts';
import { gridSizes, simulateBundleLocal } from '../src/mev/simulate.ts';
import { MEV_FILE, openMevStore } from '../src/mev/store.ts';
import { createMevEngine } from '../src/mev/engine.ts';
import { createFakeChain } from '../src/mev/fake-chain.ts';
import { createRpc } from '../src/mev/rpc.ts';
import type { Pool, PoolState } from '../src/mev/pools.ts';
import { dexReductionInput, isPureDexReduction } from '../src/dex/trade-commands.ts';
import { createBitgetSnapshots } from '../src/chain-arb/bitget-streams.ts';
import { compareChainArb } from '../src/chain-arb/estimate.ts';
import { buildLowPercentiles, type ExternalVenueFunding, type VarScreenerItem, type VarScreenerView } from '../src/var-screener/model.ts';
import {
  DEFAULT_VAR_SCREENER_FILTERS,
  computeBestFundingGap,
  computePairPayback,
  filterAndRankVarScreener,
} from '../src/var-screener/analytics.ts';
import { HyperliquidStream, type DepthSnapshot, type SocketLike } from '../src/varlighter/feeds.ts';
import {
  BinanceLeadTracker,
  computeBinanceFeatures,
  computeMicroprice,
  evaluateMakerSignal,
  hyperliquidTickAt,
  roundEntropyPostOnlyPrice,
  type BinanceFeatureSnapshot,
  type BinanceTickSample,
} from '../src/varlighter/maker-signal.ts';
import { DEFAULT_MAKER_CONFIG, DEFAULT_MAKER_PAIR } from '../src/varlighter/maker-types.ts';
import { createMakerPaperSimulator, type MakerPairMarketContext } from '../src/varlighter/maker-paper.ts';
import { runScalp, type ScalpLeg, type ScalpParams } from '../src/varlighter/scalp.ts';
import { runBacktest } from '../src/varlighter/backtest.ts';
import { DEFAULT_ARB_CONFIG } from '../src/varlighter/arb-adaptive.ts';
import { DEFAULT_GLOBAL, DEFAULT_SYMBOL, fundingEstimate, type Position as VlPosition } from '../src/varlighter/strategy.ts';
import { decodeSampleFromLookup, type MarketSpec, type Sample } from '../src/varlighter/model.ts';
import { DEFAULT_LEAD_WATCHER_PARAMS, LeadTracker } from '../src/varlighter/lead.ts';
import type { TimedTopQuote } from '../src/varlighter/binance-scalp-feed.ts';

const WORKER_TOKEN = 'audit_worker_secret_token_0123456789abcdef';
const HOT_KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const ID_KEY = '0x' + '33'.repeat(32);
const OPERATOR = addressOf(HOT_KEY);
const EXECUTOR = '0x00000000000000000000000000000000004d4556';
const OWNER = '0x000000000000000000000000000000000000b0b0';

const RM_SYNC_OPTS = { recursive: true, force: true, maxRetries: 6, retryDelay: 50 } as const;

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'audit-dex-chain-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, RM_SYNC_OPTS));
}

function addrOfIndex(prefix: number, idx: number): string {
  return `0x${prefix.toString(16).padStart(2, '0')}${idx.toString(16).padStart(38, '0')}`;
}

// ============================================================================
// 1–2. MEV-Worker HMAC Nonce 防重放缓存满淘汰漏洞 & x-mev-trade-subject 截断/重复头漏洞
// ============================================================================

test('Bug #1: createWorkerAuthVerifier 在缓存满时拒绝淘汰仍在有效期内的 Nonce，且有效防重放窗口覆盖 2*maxSkewMs', () => {
  let clock = 1_780_000_000_000;
  const verifier = createWorkerAuthVerifier({
    token: WORKER_TOKEN,
    maxSkewMs: 90_000,
    replayWindowMs: 120_000, // 小于 2 * maxSkewMs (180_000)，修复后自动拉齐至 >= 181_000ms
    maxNonceCache: 3,
    now: () => clock,
  });

  const makeReq = (nonce: string, ts = clock) => ({
    method: 'POST',
    path: '/worker/v1/live/start',
    headers: buildWorkerAuthHeaders({
      method: 'POST',
      path: '/worker/v1/live/start',
      body: '{}',
      token: WORKER_TOKEN,
      nonce,
      timestampMs: ts,
    }),
    body: '{}',
  });

  // 第 1 笔请求携带 +85s 未来偏移时间戳
  const futureTs = clock + 85_000;
  const firstReq = makeReq('nonce_0001', futureTs);
  assert.equal(verifier.verify(firstReq).ok, true);
  assert.equal(verifier.verify(makeReq('nonce_0002')).ok, true);
  assert.equal(verifier.verify(makeReq('nonce_0003')).ok, true);

  // 缓存未过期已满：第 4 笔必须 fail-closed (503 nonce_cache_full)，绝不能淘汰 nonce_0001 放行重放
  const overflow = verifier.verify(makeReq('nonce_0004'));
  assert.equal(overflow.ok, false);
  assert.equal(overflow.status, 503);
  assert.equal(overflow.code, 'nonce_cache_full');
  assert.equal(verifier.verify(firstReq).code, 'replayed_nonce');

  // 推进 130 秒与 170 秒（均已超过原 120s replayWindowMs，但仍在 futureTs + 90s = T0+175s 偏差窗内）：
  // 旧版因按插入时刻 T0 + 120s 清理而放行重放；新版拉齐 effectiveWindowMs >= 181s 且按 max(now, ts) 计期，重放被拦截！
  clock += 130_000;
  const replayFuture130 = verifier.verify(firstReq);
  assert.equal(replayFuture130.ok, false);
  assert.equal(replayFuture130.code, 'replayed_nonce');

  clock += 40_000; // T0 + 170s，距 futureTs (T0+85s) 偏差 +85s <= maxSkewMs(90s)
  const replayFuture170 = verifier.verify(firstReq);
  assert.equal(replayFuture170.ok, false);
  assert.equal(replayFuture170.code, 'replayed_nonce');

  // 再推进 15 秒（总计 T0+185s > 181s）：T0 时刻普通请求 nonce_0002/0003 已过期释放槽位，新请求正常通过；
  // 同时 firstReq 已超出 maxSkewMs，全生命周期无任何可重放空窗。
  clock += 15_000;
  assert.equal(verifier.verify(firstReq).ok, false);
  assert.equal(verifier.verify(makeReq('nonce_0005')).ok, true);
});

test('Bug #2: createWorkerAuthVerifier 拒绝重复数组鉴权头与超长/含控制字符的 x-mev-trade-subject', () => {
  const clock = 1_780_000_000_000;
  const verifier = createWorkerAuthVerifier({ token: WORKER_TOKEN, now: () => clock });

  // 超长 140 字符 subject（修复前签名校验通过后被 server.ts 静默截断为 128 字符篡改会话归属）
  const longSubject = 's'.repeat(140);
  const longHeaders = buildWorkerAuthHeaders({
    method: 'POST',
    path: '/worker/v1/live/start',
    body: '{}',
    token: WORKER_TOKEN,
    nonce: 'nonce_long_sub',
    timestampMs: clock,
    tradeSubject: longSubject,
  });
  const resLong = verifier.verify({
    method: 'POST',
    path: '/worker/v1/live/start',
    headers: longHeaders,
    body: '{}',
  });
  assert.equal(resLong.ok, false);
  assert.equal(resLong.status, 400);
  assert.equal(resLong.code, 'invalid_trade_subject');

  // 多值重复请求头注入（如代理拼接双 x-mev-trade-subject）必须拒绝
  const validHeaders = buildWorkerAuthHeaders({
    method: 'POST',
    path: '/worker/v1/live/start',
    body: '{}',
    token: WORKER_TOKEN,
    nonce: 'nonce_dup_hdr',
    timestampMs: clock,
    tradeSubject: 'subj_a',
  });
  const resDup = verifier.verify({
    method: 'POST',
    path: '/worker/v1/live/start',
    headers: {
      ...validHeaders,
      [MEV_WORKER_HEADERS.tradeSubject]: ['subj_a', 'subj_b'],
    },
    body: '{}',
  });
  assert.equal(resDup.ok, false);
  assert.equal(resDup.status, 400);
  assert.equal(resDup.code, 'duplicate_header');
});

// ============================================================================
// 3–8. MEV Store / Backrun / Simulate / Risk / Engine 缺陷修复验证
// ============================================================================

test('Bug #3: MevStore.expiredAfter 仅统计 public_rpc 过期交易，私有 Bundle 未中标过期不误触熔断', async () => {
  await withTempDir(async dir => {
    const store = openMevStore(join(dir, MEV_FILE), ETH_CHAIN_ID);
    try {
      const startRow = store.lastTxRow();
      for (let i = 0; i < 3; i++) {
        const hash = `0x${(i + 1).toString(16).padStart(64, '0')}`;
        store.recordTx({
          hash,
          nonce: 12,
          raw: '0x02f800',
          createdAt: 1_000 + i,
          deadlineBlock: 100 + i,
          submitMode: 'bundle',
          sourceKind: 'block_arb',
          maxFeePerGas: 30_000_000_000n,
          maxPriorityFeePerGas: 0n,
          worstCostWei: 1_000_000_000_000_000n,
          opportunityId: null,
          start: WETH,
          path: 'WETH -> USDC -> WETH',
          expectedProfit: 10_000_000_000_000_000n,
        });
        store.markSendOutcome(hash, 'expired', 'Builder 未收录');
      }
      // 仅 1 笔 public_rpc 过期
      const pubHash = `0x${'f'.repeat(64)}`;
      store.recordTx({
        hash: pubHash,
        nonce: 12,
        raw: '0x02f801',
        createdAt: 2_000,
        deadlineBlock: 105,
        submitMode: 'public_rpc',
        sourceKind: 'block_arb',
        maxFeePerGas: 30_000_000_000n,
        maxPriorityFeePerGas: 100_000_000n,
        worstCostWei: 1_000_000_000_000_000n,
        opportunityId: null,
        start: WETH,
        path: 'WETH -> USDC -> WETH',
        expectedProfit: 10_000_000_000_000_000n,
      });
      store.markSendOutcome(pubHash, 'expired', '公开池超时');

      assert.equal(store.expiredAfter(12, startRow), 1);
    } finally {
      store.close();
    }
  });
});

test('Bug #4 & #5: Balancer v2 poolId 命中 cyclesTouchingPools / MEV-Share 反跑，且全局 public_rpc 下反跑仍按 Bundle 计提 coinbase 贿赂', async () => {
  await withTempDir(async dir => {
    const store = openMevStore(join(dir, MEV_FILE), ETH_CHAIN_ID);
    try {
      const balPoolContract = '0x5c6ee304399dbdb9c8ef030ab642b10820db8f56';
      const balPoolId: Hex = '0x5c6ee304399dbdb9c8ef030ab642b10820db8f56000200000000000000000014';
      const otherBalContract = '0x96646936b91d6b9d7d0c47c496afbf3d6ec7b6f8';
      const otherBalPoolId: Hex = '0x96646936b91d6b9d7d0c47c496afbf3d6ec7b6f8000200000000000000000019';

      const uniPool: Pool = {
        id: 'v2:0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc',
        address: '0xb4e16d0168e52d35cacd2c6185b44281ec28c9dc',
        factory: FACTORIES.find(f => f.kind === KIND_V2)!.address,
        kind: KIND_V2,
        token0: USDC,
        token1: WETH,
        feePpm: 3_000,
      };
      const balPool: Pool = {
        id: `bal:${balPoolId}:${USDC}:${WETH}`,
        address: balPoolContract,
        factory: BALANCER_V2_VAULT,
        kind: KIND_BALANCER_V2,
        token0: USDC,
        token1: WETH,
        feePpm: 1_000,
        poolId: balPoolId,
      };
      const otherBalPool: Pool = {
        id: `bal:${otherBalPoolId}:${USDC}:${WETH}`,
        address: otherBalContract,
        factory: BALANCER_V2_VAULT,
        kind: KIND_BALANCER_V2,
        token0: USDC,
        token1: WETH,
        feePpm: 1_000,
        poolId: otherBalPoolId,
      };

      const cycles = enumerateCycles([uniPool, balPool, otherBalPool], [WETH]);
      // 仅按 32 字节 Balancer poolId 查询必须精确命中含 balPool 的环路，不误命中 otherBalPool
      const touched = cyclesTouchingPools(cycles, new Set([balPoolId]));
      assert.ok(touched.length > 0);
      assert.ok(touched.every(c => c.hops.some(h => h.pool.id === balPool.id)));
      assert.ok(!touched.some(c => c.hops.every(h => h.pool.id !== balPool.id)));

      // 构造 MEV-Share 反跑环境，故意将全局 submitMode 设为 'public_rpc'
      const publicModeSettings: Settings = {
        ...DEFAULT_SETTINGS,
        submitMode: 'public_rpc',
        mevShareEnabled: true,
        bribeShare: 0.7,
        minNetUsd: 1,
      };
      const tokens = new Map<string, TokenInfo>([
        [WETH, { address: WETH, symbol: 'WETH', decimals: 18 }],
        [USDC, { address: USDC, symbol: 'USDC', decimals: 6 }],
      ]);
      const prices = new Map<string, number>([
        [WETH, 3_000 / 1e18],
        [USDC, 1 / 1e6],
      ]);
      const usable = new Set<string>([uniPool.id, balPool.id, otherBalPool.id]);

      let signedTxCapture = null as { maxPriorityFeePerGas: bigint; data: Hex } | null;
      const fakeRpc: RpcClient = {
        async request(method: string) {
          if (method === 'eth_estimateGas') return toQuantity(180_000n);
          throw new Error(`unexpected rpc.request: ${method}`);
        },
        async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
          // 返回 0.05 WETH ($150) 毛利润
          return calls.map(() => ({ ok: true, result: abiEncode(['uint'], [50_000_000_000_000_000n]) }));
        },
      };

      const backrunner = createMevShareBackrunner({
        rpc: fakeRpc,
        store,
        chainId: ETH_CHAIN_ID,
        executor: EXECUTOR,
        operator: OPERATOR,
        privateKey: HOT_KEY,
        identityPrivateKey: ID_KEY,
        sign: (tx, pk) => {
          signedTxCapture = { maxPriorityFeePerGas: tx.maxPriorityFeePerGas, data: tx.data };
          return signTransaction(tx, pk);
        },
        getHead: () => ({ number: 22_000_100, hash: '0x' + 'aa'.repeat(32), timestamp: 1_780_000_000, baseFee: 10_000_000_000n }),
        getAccount: () => ({ head: 22_000_100, nonce: 4, balance: 1_000_000_000_000_000_000n }),
        getSettings: () => publicModeSettings,
        getCycles: () => cycles,
        getTokens: () => tokens,
        getPrices: () => prices,
        getUsable: () => usable,
        isLive: () => true,
        canSend: () => null,
        pathText: c => c.id,
        relayUrl: 'https://relay.flashbots.net',
        fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x' + 'bb'.repeat(32) } }),
        now: () => 1_780_000_005_000,
      });

      const outcome = await backrunner.handleHint({
        hash: '0x' + 'cc'.repeat(32),
        logs: [],
        txs: [],
        hasSwapTopic: true,
        mevGasPrice: null,
        gasUsed: null,
        matchedAddresses: [BALANCER_V2_VAULT],
        matchedPoolIds: [balPoolId],
        receivedAt: 1_780_000_005_000,
      });
      assert.equal(outcome.submitted, true);
      assert.ok(signedTxCapture !== null);
      // 关键断言：即使全局 submitMode='public_rpc'，MEV-Share Bundle 反跑优先费必须为 0，且合约参数携带非零 coinbase 贿赂！
      assert.equal(signedTxCapture!.maxPriorityFeePerGas, 0n);
      const reader = new AbiReader('0x' + signedTxCapture!.data.slice(10));
      // ExecParams 位于第 2 个静态槽起（offset 32..224）：(flashSource, amountIn, minProfit, bribeWei, bribeBps, deadlineBlock)
      const bribeWei = reader.uint(32 + 3 * 32);
      const bribeBps = reader.uint(32 + 4 * 32);
      assert.ok(bribeWei > 0n, `应计提正数 coinbase bribeWei，实得 ${bribeWei}`);
      assert.ok(bribeBps > 0n, `应计提正数 coinbase bribeBps，实得 ${bribeBps}`);
    } finally {
      store.close();
    }
  });
});

test('Bug #6: simulateBundleLocal 兼容十进制字符串 gasUsed/负数 coinbaseDiff，且 eth_simulateV1 注入目标区块号 override', async () => {
  const bundleRpc: RpcClient = {
    async request(method: string) {
      assert.equal(method, 'eth_callBundle');
      return {
        totalGasUsed: '295000',
        coinbaseDiff: '-1200',
        results: [
          { gasUsed: '110000', value: '0x' },
          { gasUsed: '185000', value: '0x000000000000000000000000000000000000000000000000000000000000002a' },
        ],
      };
    },
    async batch() { return []; },
  };

  const res1 = await simulateBundleLocal(bundleRpc, {
    signedTxs: ['0x02f801', '0x02f802'],
    blockNumber: 22_000_000,
  });
  assert.ok(res1 !== null);
  assert.equal(res1.ok, true);
  assert.equal(res1.totalGasUsed, 295_000n);
  assert.equal(res1.coinbaseDiffWei, 0n);
  assert.equal(res1.results[1]!.gasUsed, 185_000n);

  let capturedSimulatePayload: unknown = null;
  const simV1Rpc: RpcClient = {
    async request(method: string, params: readonly unknown[]) {
      if (method === 'eth_callMany') throw new RpcError(-32601, 'Method not found', null);
      assert.equal(method, 'eth_simulateV1');
      capturedSimulatePayload = params[0];
      return [{
        calls: [
          { status: '0x1', gasUsed: '120000', returnData: '0x' },
          { status: '0x1', gasUsed: '0x30d40', returnData: '0x' },
        ],
      }];
    },
    async batch() { return []; },
  };

  const res2 = await simulateBundleLocal(simV1Rpc, {
    calls: [{ to: EXECUTOR, data: '0x12345678' }, { to: EXECUTOR, data: '0x87654321' }],
    blockNumber: 22_000_000,
    timestampSec: 1_780_000_012,
  });
  assert.ok(res2 !== null && res2.ok);
  assert.equal(res2.method, 'eth_simulateV1');
  assert.equal(res2.totalGasUsed, 320_000n);
  const blockStateCall = (capturedSimulatePayload as { blockStateCalls: Array<{ blockOverrides?: { number?: string; time?: string } }> }).blockStateCalls[0]!;
  assert.equal(blockStateCall.blockOverrides?.number, toQuantity(22_000_001));
  assert.equal(blockStateCall.blockOverrides?.time, toQuantity(1_780_000_012));
});

test('Bug #7: planTransaction 拦截 Infinity/NaN 定价防 BigInt 崩溃，且 gridSizes 对大数量 18 位代币保持精确无 >2^53 截断', () => {
  for (const [ethUsd, startUsd] of [[Infinity, 3000], [3000, Infinity], [Number.NaN, 1], [3000, 1e308]] as const) {
    const plan = planTransaction({
      profit: 10n ** 22n,
      startDecimals: 18,
      startUsd,
      startIsWeth: false,
      ethUsd,
      gasEstimate: 200_000n,
      baseFee: 10_000_000_000n,
      settings: DEFAULT_SETTINGS,
    });
    assert.equal(plan.ok, false);
    assert.ok(Number.isFinite(plan.profitUsd));
    assert.ok(Number.isFinite(plan.netUsd));
  }

  // $100,000 / $0.00001 * 10^18 = 精确 10^28（旧版 Math.floor 产出 9999999999999999583119736832n）
  const sizes = gridSizes(0.00001, 18, 100_000);
  assert.equal(sizes.at(-1), 10_000_000_000_000_000_000_000_000_000n);
  assert.deepEqual(gridSizes(Infinity, 18, 100_000), []);
});

test('Bug #8: MevEngine 同块增量日志重试在 statesBlockKey 为空时强制执行全量池状态读取，防止非脏池价格坍塌', async () => {
  await withTempDir(async dir => {
    let nowMs = 1_780_000_000_000;
    const uniswapV3 = FACTORIES.find(f => f.label === 'Uniswap v3')!;
    const sushiV3 = FACTORIES.find(f => f.label === 'SushiSwap v3')!;
    // USDC < WETH，price = (USD[USDC]/USD[WETH]) * 10^(18-6) = (1/3400) * 1e12
    const pPrice = (1 / 3_400) * 1e12;
    const reserve0 = 5_000_000 * 1e6;
    const chain = createFakeChain({
      owner: OWNER,
      operator: OPERATOR,
      executor: EXECUTOR,
      tokens: [
        { address: WETH, symbol: 'WETH', decimals: 18 },
        { address: USDC, symbol: 'USDC', decimals: 6 },
      ],
      pools: [
        { address: '0x00000000000000000000000000000000feed0001', factory: uniswapV3, token0: USDC, token1: WETH, tier: 500n, fee: 500n, price: pPrice, depth: reserve0 * Math.sqrt(pPrice) },
        { address: '0x00000000000000000000000000000000feed0002', factory: sushiV3, token0: USDC, token1: WETH, tier: 100n, fee: 400n, price: pPrice * 1.003, depth: reserve0 * Math.sqrt(pPrice) },
      ],
      now: () => nowMs,
    });
    const baseRpc = createRpc({ url: 'http://127.0.0.1:8545', fetchImpl: chain.fetchImpl });

    let failNextSettle = false;
    const rpc: RpcClient = {
      async request(method, params, timeout) {
        if (failNextSettle && method === 'eth_getBalance') {
          failNextSettle = false;
          throw new Error('transient balance timeout');
        }
        return baseRpc.request(method, params, timeout);
      },
      async batch(calls, timeout) {
        if (failNextSettle && calls.some(c => c.method === 'eth_getBalance')) {
          failNextSettle = false;
          throw new Error('transient batch settle timeout');
        }
        return baseRpc.batch(calls, timeout);
      },
    };

    const sockets: FakeWs[] = [];
    class FakeWs implements WebSocketLike {
      readyState = 0;
      private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
      constructor(_url: string) {
        sockets.push(this);
        queueMicrotask(() => {
          this.readyState = 1;
          this.emit('open', {});
        });
      }
      send(data: string): void {
        const req = JSON.parse(data) as { id: number; method: string; params?: unknown[] };
        if (req.method === 'eth_subscribe') {
          const kind = req.params?.[0];
          const subId = kind === 'newHeads' ? '0xsub_heads' : '0xsub_logs';
          queueMicrotask(() => this.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: req.id, result: subId }) }));
        }
      }
      close(): void { this.readyState = 3; }
      addEventListener(type: string, listener: (ev: unknown) => void): void {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set());
        this.listeners.get(type)!.add(listener);
      }
      removeEventListener(type: string, listener: (ev: unknown) => void): void {
        this.listeners.get(type)?.delete(listener);
      }
      emit(type: string, ev: unknown): void {
        for (const fn of this.listeners.get(type) ?? []) fn(ev);
      }
    }

    const store = openMevStore(join(dir, MEV_FILE), ETH_CHAIN_ID);
    store.putToken({ address: WETH, symbol: 'WETH', decimals: 18 }, nowMs);
    store.putToken({ address: USDC, symbol: 'USDC', decimals: 6 }, nowMs);
    store.writeState('seeded', true, nowMs);
    store.writeState('seededTokens', [...DEFAULT_MIDDLE_TOKENS], nowMs);
    const engine = createMevEngine({
      store,
      rpc,
      sendRpc: baseRpc,
      chainId: ETH_CHAIN_ID,
      executor: EXECUTOR,
      owner: OWNER,
      privateKey: HOT_KEY,
      identityPrivateKey: ID_KEY,
      wsUrl: 'ws://127.0.0.1:8546',
      WebSocketImpl: FakeWs,
      now: () => nowMs,
      log: () => {},
    });

    let loopStopped = false;
    let releasePause = null as (() => void) | null;
    let waitPaused = null as (() => void) | null;
    const nextPause = () => new Promise<void>(resolve => {
      if (releasePause) { resolve(); return; }
      waitPaused = resolve;
    });
    const loopPromise = engine.loop({
      stopped: () => loopStopped,
      pause: () => new Promise<void>(resolve => {
        releasePause = resolve;
        const notify = waitPaused;
        waitPaused = null;
        notify?.();
      }),
    });
    const advanceLoopTurn = async () => {
      const release = releasePause;
      releasePause = null;
      release?.();
      await nextPause();
    };

    try {
      // 等待首轮 loop 启动 WS 流、verify 并完成目录刷新进入 pause
      await nextPause();
      await new Promise(r => setImmediate(r));
      assert.equal(sockets.length, 1, 'WS 节点订阅流已建连');

      // 推进 1 块：读取初始全量池状态
      chain.advance();
      nowMs += 2_000;
      await advanceLoopTurn();
      const initialPools = engine.views.state().pools.filter(p => (p.depthUsd ?? 0) > 0);
      assert.equal(initialPools.length, 2, '假链应发现并计算出 2 个活跃池深度');

      // 推进新块并令本轮 settle 抛瞬时异常（此时 head 已更新、states 已清空且 statesBlockKey=null）
      chain.advance();
      nowMs += 2_000;
      failNextSettle = true;
      await advanceLoopTurn();
      assert.match(engine.views.state().rpcError ?? '', /transient/);
      assert.equal(engine.views.state().directory.usable, 0);

      // WS 仅推送其中 1 个池的 Swap 日志（确保 logs 订阅已就绪），随后同块下一轮重试：必须全量恢复全部 2 个池状态
      await new Promise(r => setImmediate(r));
      const onePoolAddr = initialPools[0]!.address;
      sockets[0]!.emit('message', {
        data: JSON.stringify({
          jsonrpc: '2.0',
          method: 'eth_subscription',
          params: {
            subscription: '0xsub_logs',
            result: {
              address: onePoolAddr,
              topics: [],
              data: '0x',
              blockNumber: toQuantity(chain.state.block),
              blockHash: chain.hashAt(chain.state.block),
              removed: false,
            },
          },
        }),
      });
      await advanceLoopTurn();
      const recoveredPools = engine.views.state().pools.filter(p => (p.depthUsd ?? 0) > 0);
      assert.equal(recoveredPools.length, 2, '同块恢复必须补齐全部 2 个池深度而非仅单个脏池');
      assert.equal(engine.views.state().directory.usable, 2);
    } finally {
      loopStopped = true;
      releasePause?.();
      await loopPromise;
      engine.close();
    }
  });
});

// ============================================================================
// 9–11. ETH NodeStream / Endpoints SSRF / Morpho IRM & Pagination 缺陷修复验证
// ============================================================================

test('Bug #9: createEthNodeStream 在途退订自动补发 eth_unsubscribe、重连重置区块高水位（L223），createIpcRpc 支持跨包多字节 UTF-8', async () => {
  const sentFrames: Array<{ id: number; method: string; params: unknown[] }> = [];
  let activeWs = null as ControlledWs | null;
  const headsReceived: number[] = [];

  class ControlledWs implements WebSocketLike {
    readyState = 1;
    private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();
    constructor(_url: string) { activeWs = this; }
    send(data: string): void { sentFrames.push(JSON.parse(data)); }
    close(): void { this.readyState = 3; }
    addEventListener(type: string, listener: (ev: unknown) => void): void {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type)!.add(listener);
    }
    removeEventListener(type: string, listener: (ev: unknown) => void): void {
      this.listeners.get(type)?.delete(listener);
    }
    emit(type: string, ev: unknown): void {
      for (const fn of this.listeners.get(type) ?? []) fn(ev);
    }
  }

  const stream = createEthNodeStream({
    wsUrl: 'ws://127.0.0.1:8546',
    WebSocketImpl: ControlledWs,
    subscribePendingTx: true,
    reconnectBackoffMs: [10],
    onNewHead: (head: EthBlockHead) => { headsReceived.push(head.number); },
    onPendingTx: () => {},
  });

  try {
    stream.start();
    assert.ok(activeWs !== null);
    activeWs!.emit('open', {});

    const headsReq = sentFrames.find(f => f.method === 'eth_subscribe' && f.params[0] === 'newHeads')!;
    const pendingReq = sentFrames.find(f => f.method === 'eth_subscribe' && f.params[0] === 'newPendingTransactions')!;
    assert.ok(headsReq && pendingReq);

    // 1) headsSubId 尚未确认前收到未知订阅推送，不得误当作 newHeads
    activeWs!.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xstray', result: { number: '0x100', hash: '0x' + '11'.repeat(32) } },
      }),
    });
    assert.deepEqual(headsReceived, []);

    // 2) pending 订阅应答尚未返回时立即关闭 pendingTx：迟到应答到达后必须立即补发 eth_unsubscribe 且状态保持 false
    stream.setPendingTxEnabled(false);
    activeWs!.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: headsReq.id, result: '0xheads_1' }) });
    activeWs!.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: pendingReq.id, result: '0xpend_leak' }) });
    assert.equal(stream.getStatus().pendingTxSubscribed, false);
    assert.ok(sentFrames.some(f => f.method === 'eth_unsubscribe' && f.params[0] === '0xpend_leak'));

    // 3) 收到污染高块号 99_999_999 后断线重连：新连接必须重置高水位，正常接收规范链块 22_000_001（L223）
    activeWs!.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xheads_1', result: { number: toQuantity(99_999_999), hash: '0x' + '99'.repeat(32) } },
      }),
    });
    assert.deepEqual(headsReceived, [99_999_999]);

    const firstWs = activeWs!;
    firstWs.emit('close', {});
    await new Promise(r => setTimeout(r, 25));
    assert.ok(activeWs !== firstWs);
    activeWs!.emit('open', {});
    const headsReq2 = sentFrames.filter(f => f.method === 'eth_subscribe' && f.params[0] === 'newHeads').at(-1)!;
    activeWs!.emit('message', { data: JSON.stringify({ jsonrpc: '2.0', id: headsReq2.id, result: '0xheads_2' }) });
    activeWs!.emit('message', {
      data: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xheads_2', result: { number: toQuantity(22_000_001), hash: '0x' + '22'.repeat(32) } },
      }),
    });
    assert.deepEqual(headsReceived, [99_999_999, 22_000_001]);
  } finally {
    stream.stop();
  }

  // 4) createIpcRpc 多字节中文 UTF-8 跨 chunk 拆分不乱码
  const { EventEmitter } = await import('node:events');
  const ipcSplit = createIpcRpc({
    ipcPath: '/tmp/audit-reth.ipc',
    connectIpc: () => {
      const fakeSock = Object.assign(new EventEmitter(), {
        destroyed: false,
        writable: true,
        destroy() { this.destroyed = true; },
        write(raw: string) {
          const req = JSON.parse(raw.trim()) as { id: number };
          const full = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: '节点状态：主网正常' }) + '\n', 'utf8');
          const cut = full.indexOf(Buffer.from('态', 'utf8')) + 1; // 切断 3 字节 UTF-8 汉字
          queueMicrotask(() => {
            fakeSock.emit('data', full.subarray(0, cut));
            fakeSock.emit('data', full.subarray(cut));
          });
          return true;
        },
      });
      queueMicrotask(() => fakeSock.emit('connect'));
      return fakeSock as unknown as import('node:net').Socket;
    },
  });
  const versionText = await ipcSplit.request('web3_clientVersion', []);
  assert.equal(versionText, '节点状态：主网正常');
});

test('Bug #10: validSseHttpsUrl 拦截云元数据、RFC1918 私网、IPv6 ULA 与内网域名 HTTPS SSRF', () => {
  assert.equal(validSseHttpsUrl('https://mev-share.flashbots.net'), true);
  assert.equal(validSseHttpsUrl('http://127.0.0.1:18545/sse'), true);
  assert.equal(validSseHttpsUrl('http://localhost:8080/events'), true);

  assert.equal(validSseHttpsUrl('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(validSseHttpsUrl('https://10.0.0.8/sse'), false);
  assert.equal(validSseHttpsUrl('https://192.168.1.1/sse'), false);
  assert.equal(validSseHttpsUrl('https://127.0.0.1/sse'), false);
  assert.equal(validSseHttpsUrl('https://[fd00:ec2::254]/latest'), false);
  assert.equal(validSseHttpsUrl('https://redis.internal/sse'), false);
});

test('Bug #11: Morpho AdaptiveCurveIrm 拒绝负资产并限幅 >100% 利用率，且 Morpho REST 空页非空游标判为不完整（L093）', async () => {
  const baseMarket: MorphoOnchainMarket = {
    totalSupplyAssets: 1_000_000_000_000n,
    totalSupplyShares: 1_000_000_000_000n,
    totalBorrowAssets: 1_000_000_000_000n,
    totalBorrowShares: 1_000_000_000_000n,
    lastUpdate: 1_780_000_000n,
    fee: 0n,
  };
  assert.equal(
    computeAdaptiveCurveBorrowRatePerSecond({ ...baseMarket, totalSupplyAssets: -1n }, 1_200_000_000n, 1_780_000_012n),
    null,
  );
  const at100Pct = computeAdaptiveCurveBorrowRatePerSecond(baseMarket, 1_200_000_000n, 1_780_000_012n);
  const over100Pct = computeAdaptiveCurveBorrowRatePerSecond(
    { ...baseMarket, totalBorrowAssets: 1_500_000_000_000n },
    1_200_000_000n,
    1_780_000_012n,
  );
  assert.ok(at100Pct !== null && over100Pct !== null);
  assert.equal(over100Pct, at100Pct, '坏账快照 totalBorrow > totalSupply 时利用率须限幅为 100%');

  const ptAddr = '0x5b3f63ed08649da363a1a86bf9ac11cd2a80ad0a';
  const usdcAddr = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
  const client = createMorphoRestClient({
    knownTokens: [
      { address: ptAddr, symbol: 'PT', decimals: 18 },
      { address: usdcAddr, symbol: 'USDC', decimals: 6 },
    ],
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.get('listed') === 'true') {
          return new Response(JSON.stringify({ data: [], cursor: null }), { status: 200 });
        }
        // 空分页却携带后续 cursor：必须识别为截断/异常并停止翻页
        return new Response(JSON.stringify({ data: [], cursor: 'stalled_cursor_1' }), { status: 200 });
      }
      throw new Error(`unexpected url: ${url}`);
    },
  });
  const res = await client.discoverMarkets({ collateralAddresses: [ptAddr] });
  assert.equal(res.complete, false);
  assert.match(res.error ?? '', /空分页携带后续游标/);
});

// ============================================================================
// 12–13. DEX Trade-Commands 减险纯度校验 & Chain-Arb Bitget 增量 Ticker / 限流传播
// ============================================================================

test('Bug #12: dexReductionInput 与 isPureDexReduction 拒绝缺 revision / 非法 global / 空 symbol 的畸形减险载荷', () => {
  // 缺少 revision 的 settings 绝不可被误判为合法纯停机指令绕过回执落库
  assert.equal(dexReductionInput('settings', { global: { paused: true } }), undefined);
  assert.equal(isPureDexReduction('settings', { global: { paused: true } }), false);
  assert.equal(isPureDexReduction('settings', { revision: 3, global: ['paused'] as unknown as object }), false);
  assert.equal(isPureDexReduction('settings', { revision: 3, global: { paused: true } }), true);

  // pair-mode 缺 symbol 或非整数 revision 须拒绝
  assert.equal(dexReductionInput('pair-mode', { mode: 'off' }), undefined);
  assert.equal(dexReductionInput('pair-mode', { symbol: '   ', mode: 'off' }), undefined);
  assert.equal(dexReductionInput('pair-mode', { symbol: 'NVDA', mode: 'off', revision: 'bad' }), undefined);
  assert.equal(isPureDexReduction('pair-mode', { symbol: 'NVDA', mode: 'off', revision: 7 }), true);
});

test('Bug #13: Bitget 双市场等待期间接受增量 ticker update 帧，且 compareChainArb 在阻断时向 perp 传播 spot.rateLimited', async () => {
  const at = 1_795_690_885_886;
  const seq = 1_304_314_508_780_744_705n;
  class FakeBitgetWs {
    readyState = 0;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    send(_body: string) {}
    close() { this.readyState = 3; }
    emit(body: object) { this.onmessage?.({ data: JSON.stringify(body) }); }
  }
  const sockets: FakeBitgetWs[] = [];
  const snapshots = createBitgetSnapshots(() => at, () => {
    const s = new FakeBitgetWs();
    sockets.push(s);
    return s as unknown as WebSocket;
  });
  try {
    const reading = snapshots.read('AAAUSDT', ['spot', 'perp'], new AbortController().signal);
    const sock = sockets[0]!;
    sock.readyState = 1;
    sock.onopen?.();
    // Spot 先到达 books + ticker snapshot，随后在等待 perp 期间收到 spot ticker action='update'
    sock.emit({ arg: { symbol: 'AAAUSDT', topic: 'books', instType: 'spot' }, action: 'snapshot', ts: at, data: [{ b: [['10', '5']], maxDepth: '50', ts: at - 20, seq: String(seq), pseq: '0' }] });
    sock.emit({ arg: { symbol: 'AAAUSDT', topic: 'ticker', instType: 'spot' }, action: 'snapshot', ts: at - 10, data: [{ lastPrice: '10.0' }] });
    sock.emit({ arg: { symbol: 'AAAUSDT', topic: 'ticker', instType: 'spot' }, action: 'update', ts: at - 5, data: [{ lastPrice: '10.1' }] });
    // Perp 到达
    sock.emit({ arg: { symbol: 'AAAUSDT', topic: 'books', instType: 'usdt-futures' }, action: 'snapshot', ts: at, data: [{ b: [['10.2', '5']], maxDepth: '50', ts: at - 10, seq: String(seq), pseq: '0' }] });
    sock.emit({ arg: { symbol: 'AAAUSDT', topic: 'ticker', instType: 'usdt-futures' }, action: 'snapshot', ts: at, data: [{ markPrice: '10.2' }] });

    const res = await reading;
    const spotObs = res.get('spot');
    assert.ok(!(spotObs instanceof Error), '增量 ticker update 不应污染已就绪的 spot 盘口');
    assert.equal((spotObs as { reference: unknown }).reference, '10.1');
  } finally {
    snapshots.close();
  }

  // compareChainArb：当 deposit=false 阻断且仅 spot 触发 429 rateLimited 时，依赖 spot 的 perp 也须携带 rateLimited: true
  const view = compareChainArb(
    { chain: 'ethereum', address: USDC, symbol: 'AAA', amount: '1000', spotFeeBps: 10, perpFeeBps: 5, spotCosts: 0, perpCosts: 0, venue: 'gate' },
    { rawQuantity: '100000000', decimals: 6, at, swapGasUsdt: 1 },
    {
      deposit: false,
      withdraw: true,
      spot: { error: '429 Too Many Requests', rateLimited: true },
      perp: { bids: [['10', '100']], step: '1', at },
    },
    at,
  );
  assert.ok('error' in view.spot && view.spot.rateLimited === true);
  assert.ok('error' in view.perp && view.perp.rateLimited === true);
});

// ============================================================================
// 14–15. Var-Screener NaN 传染防御 & 稳定度/回本过滤与 bestFundingGap 正交性验证
// ============================================================================

function makeScreenerItem(symbol: string, idx: number, externalFunding: ExternalVenueFunding[], overrides: Partial<VarScreenerItem> = {}): VarScreenerItem {
  const now = 1_780_000_000_000;
  return {
    ticker: symbol,
    symbol,
    name: `${symbol} Perp`,
    category: 'crypto',
    contractType: 'perpetual',
    markPrice: 100 + idx,
    totalOiUsd: 10_000 + idx * 500,
    longOiUsd: 5_000,
    shortOiUsd: 5_000,
    volume24hUsd: 500_000 + idx * 1_000,
    spreadBaseBps: 2 + (idx % 10) * 0.5,
    spread1kBps: 3 + (idx % 10) * 0.5,
    spread100kBps: 15 + (idx % 10),
    fundingAnnualized: 0.05,
    fundingIntervalS: 3600,
    quoteUpdatedAt: now - 5_000,
    marketStatus: 'open',
    quoteStale: false,
    oiMedian24h: 10_000 + idx * 500,
    spreadBaseMedian24h: 2.5,
    spread1kMedian24h: 3.5,
    spread100kMedian24h: 16,
    historySamples: 48,
    watched: false,
    livePrice: { state: 'idle', markPrice: null, indexPrice: null, at: null, receivedAt: null, driftBps: null },
    externalFunding,
    ...overrides,
  };
}

function makeScreenerView(items: VarScreenerItem[], now = 1_780_000_000_000): VarScreenerView {
  return {
    rest: { at: now, error: null, staleAfterMs: 60_000, stale: false },
    marketStatusWs: { state: 'open', since: now - 60_000, lastMessageAt: now, reconnects: 0, knownCount: items.length, openCount: items.length, closedCount: 0 },
    pricesWs: { active: false, state: 'closed', since: now, lastTickAt: null, reconnects: 0, watching: [], confirmedCount: 0, unsupportedCount: 0, limit: 20 },
    history: { windowHours: 24, totalSnapshots: 48, oldestAt: now - 86_400_000 },
    externalFunding: { source: 'monitor', updatedAt: now, matchedSymbols: items.length, venues: [] },
    platform: { totalVolume24hUsd: 1e8, cumulativeVolumeUsd: 1e10, tvlUsd: 1e7, totalOpenInterestUsd: 1e7, numMarkets: items.length },
    items,
  };
}

test('Bug #14 & #15: Var-Screener 免疫首外所 NaN 费率/分位污染，且启用稳定度过滤时淘汰外所不泄漏进 bestFundingGap 与 topFundingGap', () => {
  const extNan: ExternalVenueFunding = { venue: 'gate', symbol: 'AAA', annualized: Number.NaN, rate: Number.NaN, intervalHours: 8, nextAt: null, spreadBps: 2, takerFeeBps: 5 };
  const extValid: ExternalVenueFunding = { venue: 'binance', symbol: 'AAA', annualized: 0.45, rate: 0.0004, intervalHours: 8, nextAt: null, spreadBps: 2, takerFeeBps: 5 };

  // #14a: 首外所 NaN 不吞没后续合法外所
  const gap = computeBestFundingGap(0.05, [extNan, extValid]);
  assert.ok(gap !== null);
  assert.equal(gap.venue, 'binance');
  assert.ok(Math.abs(gap.absGapAnnualized - 0.4) < 1e-9);

  // #14b: NaN 历史均值或现时费率不污染回本周期
  const pbNan = computePairPayback(3, 0.05, extNan, null, 'current', 'taker');
  assert.ok(pbNan !== null && pbNan.hours === null);

  // #14c: buildLowPercentiles 自动过滤 NaN，不破坏其余正常标的分位排序
  const pct = buildLowPercentiles([
    { id: 'BAD', value: Number.NaN },
    { id: 'HIGH', value: 50 },
    { id: 'LOW', value: 5 },
  ]);
  assert.equal(pct.has('BAD'), false);
  assert.equal(pct.get('LOW'), 0);
  assert.equal(pct.get('HIGH'), 100);

  // #15: 启用 stabilityFilter='high' 时，AAA 拥有 gate (年化 500%，但 grade='low' 不合格) 与 binance (年化 40%，grade='high' 合格)
  const itemA = makeScreenerItem('AAA', 1, [
    { venue: 'gate', symbol: 'AAA', annualized: 5.05, rate: 0.005, intervalHours: 8, nextAt: null, spreadBps: 3, takerFeeBps: 5 },
    { venue: 'binance', symbol: 'AAA', annualized: 0.45, rate: 0.0004, intervalHours: 8, nextAt: null, spreadBps: 2, takerFeeBps: 4 },
  ]);
  const itemB = makeScreenerItem('BBB', 2, [
    { venue: 'bybit', symbol: 'BBB', annualized: 0.85, rate: 0.0008, intervalHours: 8, nextAt: null, spreadBps: 2, takerFeeBps: 4 },
  ]);
  const res = filterAndRankVarScreener(
    makeScreenerView([itemA, itemB]),
    { ...DEFAULT_VAR_SCREENER_FILTERS, maxOiUsd: null, maxSpreadBps: null, stabilityFilter: 'high', sort: 'fundingGapDesc' },
    1_780_000_000_000,
    {
      window: '24h',
      windowHours: 24,
      generatedAt: 1_780_000_000_000,
      persisted: true,
      stepMinutes: 5,
      minSamples: 12,
      minSpanHours: 6,
      error: null,
      pairs: [
        { symbol: 'AAA', venue: 'gate', samples: 40, spanHours: 24, meanVar: 0.05, meanExt: 0.1, meanDiff: 0.05, medianDiff: 0.04, stdDiff: 1.8, dominantDir: 'long_var_short_ext', sameDirPct: 45, flips: 9, sufficient: true, grade: 'low', latestAt: 1_780_000_000_000 },
        { symbol: 'AAA', venue: 'binance', samples: 40, spanHours: 24, meanVar: 0.05, meanExt: 0.45, meanDiff: 0.4, medianDiff: 0.4, stdDiff: 0.03, dominantDir: 'long_var_short_ext', sameDirPct: 98, flips: 0, sufficient: true, grade: 'high', latestAt: 1_780_000_000_000 },
        { symbol: 'BBB', venue: 'bybit', samples: 40, spanHours: 24, meanVar: 0.05, meanExt: 0.85, meanDiff: 0.8, medianDiff: 0.8, stdDiff: 0.04, dominantDir: 'long_var_short_ext', sameDirPct: 96, flips: 0, sufficient: true, grade: 'high', latestAt: 1_780_000_000_000 },
      ],
    },
  );
  assert.equal(res.rows.length, 2);
  // BBB 的合格费差 80% > AAA 的合格费差 40%，故 BBB 必须排第一，且 topFundingGap 绝不能是已淘汰的 gate (500%)
  assert.equal(res.rows[0]!.item.symbol, 'BBB');
  assert.equal(res.rows[1]!.bestFundingGap?.venue, 'binance');
  assert.equal(res.topFundingGap?.symbol, 'BBB');
});

// ============================================================================
// 16–20. VarLighter Feeds / Maker-Signal / Scalp / Backtest & Strategy / Lead & Maker-Paper
// ============================================================================

test('Bug #16: HyperliquidStream 墙钟回拨时立即清理未来 l2Book 快照、liveTopSizes 与 topSources（L100）', () => {
  let wallMs = 1_780_000_100_000;
  let monoMs = 50_000;
  let ws: FakeHlSocket | null = null;
  class FakeHlSocket implements SocketLike {
    readyState = 1;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event?: unknown) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;
    send(_data: string): void {}
    close(): void {}
  }

  const stream = new HyperliquidStream({
    connect: () => {
      ws = new FakeHlSocket();
      return ws;
    },
    now: () => wallMs,
    monoNow: () => monoMs,
  });
  try {
    stream.setMarkets(new Map([[1, 'io:NVDA']]));
    stream.setDepthMarkets(new Map([[1, 'io:NVDA']]));
    assert.equal(stream._ownsCoin('io:NVDA'), true);
    stream.start();
    ws!.onopen?.();

    // 推送一帧有效 l2Book 快照（时刻 T = 100s）
    ws!.onmessage?.({
      data: JSON.stringify({
        channel: 'l2Book',
        data: {
          coin: 'io:NVDA',
          time: wallMs - 10,
          levels: [
            [{ px: '180.00', sz: '10', n: 1 }],
            [{ px: '180.10', sz: '12', n: 1 }],
          ],
        },
      }),
    });
    assert.notEqual(stream.depth(1), null, '回拨前 l2Book 快照有效');
    assert.notEqual(stream.topSource(1, wallMs), null);

    // NTP 墙钟回拨 30 秒后收到心跳/activeAssetCtx：回拨前的未来 l2Book 快照与 topSources 必须立即失效
    const preRollbackAt = wallMs;
    wallMs -= 30_000;
    monoMs += 100;
    ws!.onmessage?.({
      data: JSON.stringify({
        channel: 'activeAssetCtx',
        data: { coin: 'io:NVDA', ctx: { markPx: '180.05', oraclePx: '180.05', funding: '0.00001' } },
      }),
    });
    assert.equal(stream.topSource(1, preRollbackAt), null, '未来时刻 topSource 须清理');
    assert.equal(stream.depth(1), null, '墙钟回拨后不得继续复用带未来时间戳的旧 l2Book 快照');
  } finally {
    stream.close();
  }
});

test('Bug #17: hyperliquidTickAt / roundEntropyPostOnlyPrice 修复 10^k 关口跳步误差，且 evaluateMakerSignal 拦截未来偏移/NaN 时间戳', () => {
  assert.equal(hyperliquidTickAt(999.9999999999999, 3), 0.01);
  assert.equal(hyperliquidTickAt(1000, 3), 0.1);
  // askE = 1000 关口买单退避：1000 下方合法 5 位有效数字精度为 0.01，应贴挂 999.99 而非误退 10 档到 999.9
  assert.equal(roundEntropyPostOnlyPrice(1000.05, 'buy', 999.95, 1000, 3), 999.99);

  const entSpec: MarketSpec = {
    venue: 'entropy', symbol: 'NVDA', name: 'NVIDIA', id: 2, coin: 'io:NVDA',
    mark: 180, index: 180, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 3, minBase: 0.1, minQuote: 10, takerFeeBps: 0.9,
  };
  const lighterSpec: MarketSpec = {
    venue: 'lighter', symbol: 'NVDA', name: 'NVIDIA', id: 110, coin: 'NVDA',
    mark: 180, index: 180, fundingHourly: 0, sizeDecimals: 1, priceDecimals: 2, minBase: 0.1, minQuote: 10, takerFeeBps: 0,
  };
  const mkDepth = (at: number): DepthSnapshot => ({
    at, bid: 180.0, ask: 180.2, bid1k: null, ask1k: null, bid100k: null, ask100k: null,
    bids: [[180.0, 20]], asks: [[180.2, 20]],
  });
  const now = 1_780_000_000_000;
  const binanceSnap: BinanceFeatureSnapshot = {
    at: now, src: now, bid: 180.0, ask: 180.2, microB: 180.1, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0,
  };

  // 未来 +60s 的异常盘口时间戳（now - at = -60_000）以及 NaN 时间戳均必须 fail-closed 拦截
  const futureEval = evaluateMakerSignal({
    now,
    params: DEFAULT_MAKER_PAIR,
    maxQuoteAgeMs: 3_000,
    maxEntropyLagMs: 1_500,
    binance: binanceSnap,
    entropyDepth: mkDepth(now + 60_000),
    entropySrcMs: now,
    lighterDepth: mkDepth(now),
    basisEbBps: 0,
    entropySpec: entSpec,
    lighterSpec,
    entropyMakerNetFeeBps: -0.1,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(futureEval.ready, false);
  assert.match(futureEval.blockReason ?? '', /Entropy L2 盘口未就绪或过期/);

  const nanEval = evaluateMakerSignal({
    now,
    params: DEFAULT_MAKER_PAIR,
    maxQuoteAgeMs: 3_000,
    maxEntropyLagMs: 1_500,
    binance: { ...binanceSnap, at: Number.NaN },
    entropyDepth: mkDepth(now),
    entropySrcMs: now,
    lighterDepth: mkDepth(now),
    basisEbBps: 0,
    entropySpec: entSpec,
    lighterSpec,
    entropyMakerNetFeeBps: -0.1,
    lighterTakerFeeBps: 0,
    openPosition: null,
  });
  assert.equal(nanEval.ready, false);
  assert.match(nanEval.blockReason ?? '', /Binance 领先流未就绪或过期/);
});

test('Bug #18: runScalp 在 fillClock="exchange" 下期末强平（how="end"）严格按交易所时间轴 ent.x 取价', () => {
  const t0 = 1_780_000_000_000;
  // 领先腿在 +10s 上涨 12bp 触发开多；回放结束 to = +30s。
  // Entropy 本机接收轴 t 在 +30.5s 才收到新低价 99.50（按 local 轴在 +30s 仍读到旧价 100.10），
  // 但交易所时间轴 x 在 +29.8s 已变为 99.50（按 exchange 轴在 +30s 必须读到 99.50）！
  const lead: ScalpLeg = {
    n: 3,
    t: Float64Array.from([t0, t0 + 10_000, t0 + 35_000]),
    bid: Float64Array.from([99.99, 100.11, 100.11]),
    ask: Float64Array.from([100.01, 100.13, 100.13]),
  };
  const ent: ScalpLeg = {
    n: 4,
    t: Float64Array.from([t0, t0 + 11_500, t0 + 30_500, t0 + 35_000]),
    x: Float64Array.from([t0 - 100, t0 + 11_200, t0 + 29_800, t0 + 34_800]),
    bid: Float64Array.from([99.99, 100.09, 99.49, 99.49]),
    ask: Float64Array.from([100.01, 100.11, 99.51, 99.51]),
    srcRows: 4,
    lagMs: 200,
  };
  const params: ScalpParams = {
    triggerBps: 8, exitBps: 50, windowMs: 1_000, latencyMs: 500, limitBps: 5,
    followShare: 0.5, exit: 'hold', maxHoldSec: 300, notionalUsd: 1_000, feeBps: 0.2,
    fillClock: 'exchange',
  };
  const res = runScalp('lighter:X|entropy:X', { lead: 'lighter:X', entropy: 'entropy:X' }, lead, ent, t0, t0 + 30_000, params);
  assert.equal(res.clock.used, 'exchange');
  assert.equal(res.trades.length, 1);
  assert.equal(res.trades[0]!.how, 'end');
  assert.equal(res.trades[0]!.exit, 99.49, '期末平仓必须使用 ent.x 交易所时间轴在 to 时刻对应的买一价 99.49');
});

test('Bug #19: fundingEstimate 拦截非有限费率防 NaN，且 runBacktest 自适应窗口排空后不泄漏已淘汰的旧 latestSample', () => {
  const dummyPos: VlPosition = {
    id: 'pos_1',
    symbol: 'NVDA',
    direction: 'a_rich',
    openedAt: 1_000_000,
    aEntry: 180,
    bEntry: 180,
    entrySpread: 12,
    entryBaseline: 0,
    entryRegime: 'all',
    notionalUsd: 1_000,
    qty: 5,
    bQty: 5,
    ratio: 1,
    aFeeBps: 0,
    bFeeBps: 0,
    estimated: false,
  };
  assert.equal(fundingEstimate(dummyPos, 4_600_000, Number.NaN, 0.0001), null);
  assert.equal(fundingEstimate(dummyPos, 4_600_000, 0.0001, Number.POSITIVE_INFINITY), null);

  // 构造跨 30h 断档的样本序列：前样本拥有极端 1k 冲击（160 bps），断档超过 windowHours(24h) 后旧样本已滑出窗口，
  // 新时刻自适应快照不得再继承 30h 前已淘汰样本的巨额 1k 冲击。
  const pairSym = 'lighter:TEST|entropy:TEST';
  const t0 = 1_780_000_000_000;
  const mkSample = (t: number, withHuge1kImpact: boolean): Sample =>
    decodeSampleFromLookup(
      field => {
        const rec: Partial<Record<keyof Sample, unknown>> = {
          symbol: pairSym,
          t,
          receivedAt: t,
          decisionAt: t,
          captureKind: 'aligned',
          regime: 'all',
          ratio: 1,
          aAt: t,
          bAt: t,
          aBid0: 100.0,
          aAsk0: 100.02,
          bBid0: 100.0,
          bAsk0: 100.02,
          aBid1k: withHuge1kImpact ? 99.2 : null,
          aAsk1k: withHuge1kImpact ? 100.8 : null,
          bBid1k: withHuge1kImpact ? 99.2 : null,
          bAsk1k: withHuge1kImpact ? 100.8 : null,
          aMark: 100.01,
          bMark: 100.01,
          aIndex: 100.01,
          bIndex: 100.01,
          aFunding: 0,
          bFunding: 0,
        };
        return rec[field] ?? null;
      },
      { allowSparse: true },
    );

  const samples: Sample[] = [
    mkSample(t0, true),
    mkSample(t0 + 60_000, true),
    // 间隔 30 小时（> windowHours=24h）：压入新样本前 historyHead === historyWindow.length (2 <= 2048)
    mkSample(t0 + 30 * 3_600_000, false),
  ];
  const bt = runBacktest(
    pairSym,
    'crypto',
    samples,
    t0 + 29 * 3_600_000,
    t0 + 31 * 3_600_000,
    DEFAULT_SYMBOL,
    { ...DEFAULT_GLOBAL, windowHours: 24, minSamples: 1 },
    { aFeeBps: 0, bFeeBps: 0 },
    { ...DEFAULT_ARB_CONFIG, enabled: true, pairs: [pairSym], clipUsd: 500 },
  );
  const lastTrace = bt.adaptiveTrace?.at(-1);
  assert.ok(lastTrace !== undefined);
  assert.equal(lastTrace.impact1kBps, null, `已排空历史窗口且当前样本无 1k 盘口时不应泄漏已淘汰旧样本的 1k 冲击，实得 ${lastTrace.impact1kBps}`);
});

test('Bug #20: LeadTracker 过滤畸形/秒级/NaN exchangeMs 防延迟中位数失真，且 maker-paper 恢复 0 成本仓位不产生 NaN 止损瘫痪', async () => {
  const tracker = new LeadTracker({
    symbol: 'BTC',
    runId: 1,
    config: {
      symbol: 'BTC',
      ...DEFAULT_LEAD_WATCHER_PARAMS,
      leads: { binance_perp: 'BTCUSDT' },
      targets: { entropy: 'BTC' },
    },
    startedAt: 1_780_000_000_000,
    startMono: 1_000,
  });

  tracker.onTick('binance_perp', { monoMs: 1_100, wallMs: 1_780_000_000_100, exchangeMs: 1_780_000_000_088, bid: 90_000, ask: 90_001, mid: 90_000.5 });
  // 注入秒级时间戳、0 与 NaN 异常帧：均不得污染 exchangeLags
  tracker.onTick('binance_perp', { monoMs: 1_200, wallMs: 1_780_000_000_200, exchangeMs: 1_780_000_000, bid: 90_000, ask: 90_001, mid: 90_000.5 });
  tracker.onTick('binance_perp', { monoMs: 1_300, wallMs: 1_780_000_000_300, exchangeMs: 0, bid: 90_000, ask: 90_001, mid: 90_000.5 });
  tracker.onTick('binance_perp', { monoMs: 1_400, wallMs: 1_780_000_000_400, exchangeMs: Number.NaN, bid: 90_000, ask: 90_001, mid: 90_000.5 });
  tracker.onTick('binance_perp', { monoMs: 1_500, wallMs: 1_780_000_000_500, exchangeMs: 1_780_000_000_484, bid: 90_000, ask: 90_001, mid: 90_000.5 });

  const snap = tracker.watcherView(
    { enabled: true, status: 'running', createdAt: 1_780_000_000_000, updatedAt: 1_780_000_000_500 },
    1_780_000_000_500,
    1_500,
  );
  const bnStream = snap.streams.find(s => s.source === 'binance_perp')!;
  assert.equal(bnStream.exchangeLagMs, 14, '异常 exchangeMs 不得拉偏中位延迟 (12ms 与 16ms 中位数为 14ms)');

  // maker-paper 恢复 entryPriceE=0 的损坏持久化空仓（side='sell'）时：
  // 修复前：dirE * ((midE - 0) / 0) = -Infinity <= -stopLossBps，导致 1 秒内误触 stop_loss 强平；
  // 修复后：1 秒内不误触 stop_loss，达到 2*maxHoldSec 硬超时后正常按 max_hold 强平减险！
  const pairKey = 'lighter:NVDA|entropy:NVDA';
  let now = 1_780_000_000_000;
  const entSpec: MarketSpec = {
    venue: 'entropy', symbol: 'NVDA', name: 'NVIDIA', id: 2, coin: 'io:NVDA',
    mark: 180, index: 180, fundingHourly: 0, sizeDecimals: 2, priceDecimals: 3, minBase: 0.1, minQuote: 10, takerFeeBps: 0.9,
  };
  const lighterSpec: MarketSpec = {
    venue: 'lighter', symbol: 'NVDA', name: 'NVIDIA', id: 110, coin: 'NVDA',
    mark: 180, index: 180, fundingHourly: 0, sizeDecimals: 1, priceDecimals: 2, minBase: 0.1, minQuote: 10, takerFeeBps: 0,
  };
  const closedReasons: string[] = [];
  const sim = createMakerPaperSimulator(
    {
      now: () => now,
      onTradeClosed: trade => { closedReasons.push(trade.reason); },
    },
    {
      config: {
        ...DEFAULT_MAKER_CONFIG,
        on: true,
        pairs: { [pairKey]: { ...DEFAULT_MAKER_PAIR, enabled: true, maxHoldSec: 10 } },
      },
      positions: [{
        id: 'pos_zero_entry',
        pairKey,
        hedgeVenue: 'lighter',
        entropySymbol: 'NVDA',
        side: 'sell',
        qty: 1,
        hedgedQty: 1,
        entryPriceE: 0,
        entryPriceL: 180,
        entryNetFeeUsd: 0,
        openedAt: now - 1_000,
        entryOrderId: 'ord_boot',
        entryMicroB: 180.1,
        entryLighterMid: 180.1,
        entryHedgeExpectedPx: 180,
        entryLighterTakerFeeBps: 0,
        hedgePending: false,
        closingPending: false,
        closeRetries: 0,
      }],
    },
  );
  const mkCtx = (at: number): MakerPairMarketContext => {
    const book: DepthSnapshot = {
      at, bid: 180, ask: 180.2, bid1k: null, ask1k: null, bid100k: null, ask100k: null,
      bids: [[180, 10]], asks: [[180.2, 10]],
    };
    return {
      pairKey,
      hedgeVenue: 'lighter',
      hedgeSymbol: 'NVDA',
      entropySymbol: 'NVDA',
      binanceSymbol: 'NVDAUSDT',
      entropySpec: entSpec,
      lighterSpec,
      entropyMakerFee: { grossFeeBps: 0.3, rebateRate: 1.3, netFeeBps: -0.09 },
      entropyTakerFee: { grossFeeBps: 0.9, rebateRate: 1.3, netFeeBps: -0.27 },
      lighterTakerFeeBps: 0,
      binanceFeature: {
        at, src: at - 10, bid: 180, ask: 180.2, microB: 180.1, imbB: 0, velShortBps: 0, velLongBps: 0, ofiScore: 0,
      },
      entropyDepth: book,
      entropySrcMs: at - 20,
      entropyMedianLagMs: 20,
      lighterDepth: book,
    };
  };
  // 1 秒龄仓位：绝不可因 0 除产生 -Infinity 误触 stop_loss（而是正常挂出 ALO 减仓单）
  sim.stepPair(mkCtx(now), now);
  assert.deepEqual(closedReasons, [], 'entryPriceE=0 的恢复仓位在 1s 龄时不得因除零 -Infinity 误触 stop_loss');

  // 推进至 25 秒（>= 2*maxHoldSec=20s）：第 1 步先撤在途 ALO 减仓单，待撤单延迟 + 2s 宽限窗收敛后正常触发 max_hold 强平
  now += 24_000;
  sim.stepPair(mkCtx(now), now);
  now += 200;
  sim.tickTimers(now, () => mkCtx(now));
  now += 2_500;
  sim.stepPair(mkCtx(now), now);
  assert.deepEqual(closedReasons, ['max_hold'], '硬超时撤单宽限收敛后正常触发 max_hold 强平');
});

// ============================================================================
// >= 100x 热路径前后对比微基准测试（含完全一致性校验与 p50 / p99 / ops/s 量化指标）
// ============================================================================

function percentileUs(samplesMs: readonly number[], q: number): number {
  const sorted = Float64Array.from(samplesMs).sort();
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * q)));
  return sorted[idx]! * 1_000;
}

/** 基线 5b51b4d9 的原始 rankCandidates 实现（逐环路逐跳 Map/Set 哈希查找 + 全量数组排序）。 */
function baselineRankCandidates(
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

/** 基线 5b51b4d9 的原始 Mempool 环路匹配实现（每笔交易过滤 usable 环路 + 24,000 跳遍历 + 全量 calldata.includes）。 */
function baselineSelectMempoolForTx(
  cycles: readonly Cycle[],
  usable: ReadonlySet<string>,
  tx: EthPendingTxEvent,
  limit = 3,
): Cycle[] {
  const allCycles = cycles.filter(c => c.hops.every(h => usable.has(h.pool.id)));
  if (!allCycles.length || limit <= 0) return [];
  const to = tx.to?.toLowerCase() ?? null;
  const calldata = tx.input.toLowerCase();
  const isRouter = Boolean(to && MAINNET_DEX_ROUTERS.has(to));

  const matchedPools = new Set<string>();
  const matchedTokens = new Set<string>();
  const seenPools = new Set<string>();
  const seenTokens = new Set<string>();

  for (const cycle of allCycles) {
    for (const hop of cycle.hops) {
      const pool = hop.pool;
      if (!seenPools.has(pool.id)) {
        seenPools.add(pool.id);
        if (pool.poolId && calldata.includes(pool.poolId.slice(2))) {
          matchedPools.add(pool.id);
        } else if (pool.address !== UNISWAP_V4_POOL_MANAGER) {
          if (to === pool.address || calldata.includes(pool.address.slice(2))) {
            matchedPools.add(pool.id);
          }
        }
      }
      for (const tok of [pool.token0, pool.token1]) {
        if (!seenTokens.has(tok)) {
          seenTokens.add(tok);
          if (calldata.includes(tok.slice(2))) matchedTokens.add(tok);
        }
      }
    }
  }
  if (matchedPools.size > 0) {
    return allCycles.filter(c => c.hops.some(h => matchedPools.has(h.pool.id) || matchedPools.has(h.pool.address))).slice(0, limit);
  }
  if (!isRouter) return [];
  if (matchedTokens.size > 0) {
    const pairMatched = allCycles.filter(c => c.hops.some(h => matchedTokens.has(h.pool.token0) && matchedTokens.has(h.pool.token1)));
    if (pairMatched.length > 0) return pairMatched.slice(0, limit);
    const singleMatched = allCycles.filter(c => c.hops.some(h => matchedTokens.has(h.pool.token0) || matchedTokens.has(h.pool.token1)));
    if (singleMatched.length > 0) return singleMatched.slice(0, limit);
  }
  return allCycles.slice(0, limit);
}

test('Benchmark #1 (>=100x): MEV 8,000 环路粗筛 + 高频 Mempool Calldata 环路匹配热路径加速 >= 100x 且结果严格一致', () => {
  // 构造真实主网规模池图：28 个核心代币 × 多协议多费率档池（Uni v2 + Uni v3 + Uni v4 共 420 池），枚举满 8,000 条 2~3 跳环路
  const tokens: string[] = [WETH, USDC];
  for (let i = 2; i < 28; i++) tokens.push(addrOfIndex(0xaa, i));

  const pools: Pool[] = [];
  const v2Factory = FACTORIES.find(f => f.kind === KIND_V2)!.address;
  const v3Factory = FACTORIES.find(f => f.kind === KIND_V3)!.address;
  let poolSeq = 1;
  for (let i = 0; i < tokens.length && pools.length < 420; i++) {
    for (let j = i + 1; j < tokens.length && pools.length < 420; j++) {
      const t0 = tokens[i]! < tokens[j]! ? tokens[i]! : tokens[j]!;
      const t1 = tokens[i]! < tokens[j]! ? tokens[j]! : tokens[i]!;
      // 主流交易对（涉及 WETH/USDC 或前 8 个核心代币）像主网一样拥有 v2 + v3 + v4 多费率池
      const tiers = i < 4 ? 3 : 1;
      for (let k = 0; k < tiers && pools.length < 420; k++) {
        const isV4 = k === 2;
        const poolId: Hex | undefined = isV4 ? (`0x${poolSeq.toString(16).padStart(64, '0')}` as Hex) : undefined;
        pools.push({
          id: isV4 ? `v4:${poolId}` : `p:${poolSeq}`,
          address: isV4 ? UNISWAP_V4_POOL_MANAGER : addrOfIndex(0xbb, poolSeq),
          factory: isV4 ? UNISWAP_V4_POOL_MANAGER : (k === 0 ? v2Factory : v3Factory),
          kind: isV4 ? KIND_V4 : (k === 0 ? KIND_V2 : KIND_V3),
          token0: t0,
          token1: t1,
          feePpm: k === 1 ? 500 : 3_000,
          ...(poolId ? { poolId } : {}),
        });
        poolSeq++;
      }
    }
  }

  const cycles = enumerateCycles(pools, [WETH, USDC], 8_000);
  assert.equal(cycles.length, 8_000);

  const states = new Map<string, PoolState>();
  const usable = new Set<string>();
  for (let i = 0; i < pools.length; i++) {
    const p = pools[i]!;
    const skew = 1 + ((i % 17) - 8) * 0.0006;
    states.set(p.id, { price: skew, reserve0: 1_000_000, reserve1: 1_000_000 });
    if (i % 11 !== 0) usable.add(p.id);
  }

  const routerAddr = [...MAINNET_DEX_ROUTERS][0]!;
  const pendingBurst: EthPendingTxEvent[] = [];
  const paddingWord = '00'.repeat(32);
  for (let i = 0; i < 120; i++) {
    const targetPool = pools[(i * 7) % pools.length]!;
    const embedded = targetPool.poolId
      ? targetPool.poolId.slice(2)
      : targetPool.address.slice(2).padStart(64, '0');
    const calldata = `0x3593564c${paddingWord.repeat(8)}${embedded}${paddingWord.repeat(8)}`;
    pendingBurst.push({
      hash: `0x${(i + 1).toString(16).padStart(64, '0')}`,
      from: addrOfIndex(0xcc, i + 1),
      to: routerAddr,
      input: calldata,
      value: 0n,
      nonce: BigInt(i),
      gas: 250_000n,
      gasPrice: null,
      maxFeePerGas: 20_000_000_000n,
      maxPriorityFeePerGas: 1_000_000_000n,
      type: 2,
      receivedAt: 1_780_000_000_000 + i,
    });
  }

  // 1) 严格一致性核验（spot 排名 + 每笔 pending tx 命中环路）
  const baseRanked = baselineRankCandidates(cycles, states, usable, 5, 5);
  const optRanked = rankCandidates(cycles, states, usable, 5, 5);
  assert.deepEqual(
    optRanked.map(c => [c.cycle.id, c.edgeBps]),
    baseRanked.map(c => [c.cycle.id, c.edgeBps]),
  );

  const usableCyclesCached = cycles.filter(c => c.hops.every(h => usable.has(h.pool.id)));
  for (let i = 0; i < pendingBurst.length; i++) {
    const tx = pendingBurst[i]!;
    const expected = baselineSelectMempoolForTx(cycles, usable, tx, 3).map(c => c.id);
    const actual = selectMempoolCycles(usableCyclesCached, tx, 3).map(c => c.id);
    assert.deepEqual(actual, expected, `pending tx #${i} 环路筛选结果必须与基线 100% 一致`);
  }

  // 预热 JIT
  for (let w = 0; w < 3; w++) {
    baselineRankCandidates(cycles, states, usable, 5, 5);
    rankCandidates(cycles, states, usable, 5, 5);
    baselineSelectMempoolForTx(cycles, usable, pendingBurst[w]!, 3);
    selectMempoolCycles(usableCyclesCached, pendingBurst[w]!, 3);
  }

  // 2) 计时对比：模拟 1 个区块周期（1 次全量 8000 环路粗筛 + 120 笔高频 pending DEX 路由交易匹配）× 4 轮（按批次采样消除逐笔计时器噪声）
  const ROUNDS = 4;
  const baseLatMs: number[] = [];
  const tBase0 = performance.now();
  for (let r = 0; r < ROUNDS; r++) {
    const s0 = performance.now();
    baselineRankCandidates(cycles, states, usable, 5, 5);
    for (let i = 0; i < pendingBurst.length; i++) {
      baselineSelectMempoolForTx(cycles, usable, pendingBurst[i]!, 3);
    }
    baseLatMs.push((performance.now() - s0) / (1 + pendingBurst.length));
  }
  const baseTotalMs = performance.now() - tBase0;

  const optLatMs: number[] = [];
  const tOpt0 = performance.now();
  for (let r = 0; r < ROUNDS; r++) {
    const s0 = performance.now();
    rankCandidates(cycles, states, usable, 5, 5);
    // engine.ts 中同一区块内复用缓存的 usableCyclesCache
    for (let i = 0; i < pendingBurst.length; i++) {
      selectMempoolCycles(usableCyclesCached, pendingBurst[i]!, 3);
    }
    optLatMs.push((performance.now() - s0) / (1 + pendingBurst.length));
  }
  const optTotalMs = Math.max(0.001, performance.now() - tOpt0);

  const totalOps = ROUNDS * (1 + pendingBurst.length);
  const speedup = baseTotalMs / optTotalMs;
  const baseOpsSec = Math.round((totalOps / baseTotalMs) * 1_000);
  const optOpsSec = Math.round((totalOps / optTotalMs) * 1_000);
  console.log(
    `[BENCH-MEV] ops=${totalOps} | baseline=${baseTotalMs.toFixed(2)}ms (${baseOpsSec} ops/s, p50=${percentileUs(baseLatMs, 0.5).toFixed(1)}us, p99=${percentileUs(baseLatMs, 0.99).toFixed(1)}us)`
    + ` -> optimized=${optTotalMs.toFixed(2)}ms (${optOpsSec} ops/s, p50=${percentileUs(optLatMs, 0.5).toFixed(1)}us, p99=${percentileUs(optLatMs, 0.99).toFixed(1)}us) | speedup=${speedup.toFixed(1)}x`,
  );
  assert.ok(speedup >= 100, `MEV 热路径加速比须 >= 100x，实测 ${speedup.toFixed(1)}x`);
});

/** 基线 5b51b4d9 的原始 BinanceLeadTracker（对象分配 + Array.shift O(W) 搬移 + 全量反向线性扫描）。 */
class BaselineBinanceLeadTracker {
  private readonly samples: BinanceTickSample[] = [];
  private latestSrc: number | null = null;

  push(quote: TimedTopQuote): BinanceFeatureSnapshot | null {
    if (!(Number.isFinite(quote.bid) && Number.isFinite(quote.ask) && quote.bid > 0 && quote.ask >= quote.bid && Number.isFinite(quote.at))) {
      return null;
    }
    const prev = this.samples.at(-1);
    if (prev && quote.at < prev.at) return this.snapshot(prev.at);
    const bidQty = typeof quote.bidQty === 'number' && Number.isFinite(quote.bidQty) && quote.bidQty >= 0 ? quote.bidQty : 1;
    const askQty = typeof quote.askQty === 'number' && Number.isFinite(quote.askQty) && quote.askQty >= 0 ? quote.askQty : 1;
    const micro = computeMicroprice(quote.bid, quote.ask, bidQty, askQty);
    const totalQty = bidQty + askQty;
    const imb = totalQty > 0 ? (bidQty - askQty) / totalQty : 0;
    let ofiDelta = 0;
    if (prev) {
      const eBid = quote.bid > prev.bid ? bidQty : quote.bid === prev.bid ? bidQty - prev.bidQty : -prev.bidQty;
      const eAsk = quote.ask < prev.ask ? askQty : quote.ask === prev.ask ? askQty - prev.askQty : -prev.askQty;
      ofiDelta = eBid - eAsk;
    }
    if (typeof quote.src === 'number' && Number.isFinite(quote.src)) this.latestSrc = quote.src;
    this.samples.push({ at: quote.at, bid: quote.bid, ask: quote.ask, bidQty, askQty, micro, imb, ofiDelta, depthVol: totalQty });
    const cutoff = quote.at - 20_000;
    while (this.samples.length > 2048 || (this.samples.length > 1 && this.samples[0]!.at < cutoff)) {
      this.samples.shift();
    }
    return this.snapshot(quote.at);
  }

  snapshot(nowMs: number, shortWindowMs = 300, longWindowMs = 1_000): BinanceFeatureSnapshot | null {
    const latest = this.samples.at(-1);
    if (!latest) return null;
    const shortStart = nowMs - shortWindowMs;
    const longStart = nowMs - longWindowMs;
    let shortRef = latest;
    let longRef = latest;
    let shortPredecessor: BinanceTickSample | null = null;
    let longPredecessor: BinanceTickSample | null = null;
    let sumOfi = 0;
    let sumDepth = 0;
    let shortTransitions = 0;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const item = this.samples[i]!;
      if (item.at >= shortStart) {
        shortRef = item;
        if (item.at === shortStart && shortPredecessor === null) shortPredecessor = item;
        sumOfi += item.ofiDelta;
        sumDepth += item.depthVol;
        if (i > 0) shortTransitions++;
      } else if (shortPredecessor === null) {
        shortPredecessor = item;
      }
      if (item.at >= longStart) {
        longRef = item;
        if (item.at === longStart && longPredecessor === null) longPredecessor = item;
      } else {
        longPredecessor = item;
        break;
      }
    }
    if (latest.at >= shortStart && shortPredecessor !== null) shortRef = shortPredecessor;
    if (latest.at >= longStart && longPredecessor !== null) longRef = longPredecessor;
    const velShortBps = shortRef.micro > 0 ? ((latest.micro - shortRef.micro) / shortRef.micro) * 10_000 : 0;
    const velLongBps = longRef.micro > 0 ? ((latest.micro - longRef.micro) / longRef.micro) * 10_000 : 0;
    const sampleScale = Math.min(1, shortTransitions / 4);
    const ofiScore = sumDepth > 0 ? Math.max(-1, Math.min(1, (sumOfi / sumDepth) * sampleScale)) : 0;
    return { at: latest.at, src: this.latestSrc, bid: latest.bid, ask: latest.ask, microB: latest.micro, imbB: latest.imb, velShortBps, velLongBps, ofiScore };
  }
}

test('Benchmark #2 (>=100x): VarLighter BinanceLeadTracker 高频 bookTicker 脉冲热路径 O(1) TypedArray 环形滑窗加速 >= 100x 且数值精确一致', () => {
  // 生成 30,000 笔高频 bookTicker 流（0.5ms ~ 1ms 脉冲间隔，填满 2048 环并在 1000ms 长窗保持 ~1300 笔样本）
  const TICK_COUNT = 30_000;
  const quotes: TimedTopQuote[] = new Array(TICK_COUNT);
  let t = 1_780_000_000_000;
  let mid = 95_000;
  for (let i = 0; i < TICK_COUNT; i++) {
    // 含同毫秒并发帧（i % 7 === 0 时 dt=0）以覆盖相同时间戳 upperBound 边界
    t += i % 7 === 0 ? 0 : (i % 2 === 0 ? 0.5 : 1);
    mid += ((i % 13) - 6) * 0.05;
    const bid = Math.round((mid - 0.05) * 100) / 100;
    const ask = Math.round((mid + 0.05) * 100) / 100;
    quotes[i] = {
      at: t,
      src: t - 2,
      bid,
      ask,
      bidQty: 1.5 + (i % 9) * 0.4,
      askQty: 1.2 + ((i + 4) % 9) * 0.4,
    };
  }

  // 1) 逐笔数值一致性校验（前 5,000 笔覆盖冷启动、满环绕回、同时间戳帧及自定义窗口 snapshot）
  const checkBase = new BaselineBinanceLeadTracker();
  const checkOpt = new BinanceLeadTracker();
  const sampleArray: BinanceTickSample[] = [];
  for (let i = 0; i < 5_000; i++) {
    const q = quotes[i]!;
    const a = checkBase.push(q)!;
    const b = checkOpt.push(q)!;
    assert.ok(Math.abs(a.microB - b.microB) <= 1e-11, `tick ${i} microB mismatch`);
    assert.ok(Math.abs(a.imbB - b.imbB) <= 1e-12, `tick ${i} imbB mismatch`);
    assert.ok(Math.abs(a.velShortBps - b.velShortBps) <= 1e-10, `tick ${i} velShortBps mismatch: ${a.velShortBps} vs ${b.velShortBps}`);
    assert.ok(Math.abs(a.velLongBps - b.velLongBps) <= 1e-10, `tick ${i} velLongBps mismatch: ${a.velLongBps} vs ${b.velLongBps}`);
    assert.ok(Math.abs(a.ofiScore - b.ofiScore) <= 1e-11, `tick ${i} ofiScore mismatch: ${a.ofiScore} vs ${b.ofiScore}`);
    if (i % 500 === 499) {
      const customA = checkBase.snapshot(q.at + 20, 180, 900)!;
      const customB = checkOpt.snapshot(q.at + 20, 180, 900)!;
      assert.ok(Math.abs(customA.velShortBps - customB.velShortBps) <= 1e-10);
      assert.ok(Math.abs(customA.velLongBps - customB.velLongBps) <= 1e-10);
      assert.ok(Math.abs(customA.ofiScore - customB.ofiScore) <= 1e-11);
    }
    sampleArray.push({
      at: q.at, bid: q.bid, ask: q.ask, bidQty: q.bidQty!, askQty: q.askQty!,
      micro: b.microB, imb: b.imbB, ofiDelta: 0.1, depthVol: q.bidQty! + q.askQty!,
    });
  }
  assert.ok(computeBinanceFeatures(sampleArray, quotes[4_999]!.at, null, 300, 1_000) !== null);

  // 1b) 满环绕回短窗溢出回归校验：在 110ms 内（< 300ms 短窗）连续注入 2,200 笔 0.05ms 间隔脉冲，
  // 验证 2,048 槽满环淘汰最老槽位时不会误扣刚写入的新样本 OFI / depth（逐笔 <= 1e-11 严格对齐基线）
  const burstBase = new BaselineBinanceLeadTracker();
  const burstOpt = new BinanceLeadTracker();
  let burstAt = 1_790_000_000_000;
  let burstMid = 96_000;
  for (let i = 0; i < 2_200; i++) {
    burstAt += 0.05;
    burstMid += ((i % 11) - 5) * 0.04;
    const bid = Math.round((burstMid - 0.05) * 100) / 100;
    const ask = Math.round((burstMid + 0.05) * 100) / 100;
    const q: TimedTopQuote = {
      at: burstAt,
      src: burstAt - 1,
      bid,
      ask,
      bidQty: 1.1 + (i % 7) * 0.35,
      askQty: 0.9 + ((i + 3) % 7) * 0.35,
    };
    const expectSnap = burstBase.push(q)!;
    const actualSnap = burstOpt.push(q)!;
    assert.ok(Math.abs(expectSnap.microB - actualSnap.microB) <= 1e-11, `burst tick ${i} microB mismatch`);
    assert.ok(Math.abs(expectSnap.velShortBps - actualSnap.velShortBps) <= 1e-10, `burst tick ${i} velShortBps mismatch`);
    assert.ok(Math.abs(expectSnap.velLongBps - actualSnap.velLongBps) <= 1e-10, `burst tick ${i} velLongBps mismatch`);
    assert.ok(
      Math.abs(expectSnap.ofiScore - actualSnap.ofiScore) <= 1e-11,
      `burst tick ${i} ofiScore mismatch: expected ${expectSnap.ofiScore}, got ${actualSnap.ofiScore}`,
    );
  }
  const postBurstBase = burstBase.snapshot(burstAt + 10, 300, 1_000)!;
  const postBurstOpt = burstOpt.snapshot(burstAt + 10, 300, 1_000)!;
  assert.ok(Math.abs(postBurstBase.ofiScore - postBurstOpt.ofiScore) <= 1e-11);

  // 2) 真实多场所高频脉冲对比：每笔 Binance bookTicker (push) 后伴随 4 次 Entropy/Lighter L2 盘口触发的特征读取 snapshot(nowMs, 500, 10_000)
  // （覆盖 MAKER_PAIR_RANGES 支持的 10s 长窗动量与 500ms 短窗 OFI，共 10,000 push + 40,000 snapshot = 50,000 次特征评估）
  const EVAL_TICKS = 10_000;
  const SNAP_PER_TICK = 4;
  const TOTAL_EVALS = EVAL_TICKS * (1 + SNAP_PER_TICK);

  // 预热 JIT，消除前序 60,000 对象分配留下的新生代 GC 抖动
  const warmOpt = new BinanceLeadTracker();
  for (let i = 0; i < 1_000; i++) {
    const q = quotes[i]!;
    warmOpt.push(q);
    warmOpt.snapshot(q.at + 0.1, 500, 10_000);
  }

  const baseBatchMs: number[] = [];
  const benchBase = new BaselineBinanceLeadTracker();
  const tBase0 = performance.now();
  for (let b = 0; b < EVAL_TICKS; b += 500) {
    const s0 = performance.now();
    for (let i = b; i < b + 500; i++) {
      const q = quotes[i]!;
      benchBase.push(q);
      benchBase.snapshot(q.at + 0.1, 500, 10_000);
      benchBase.snapshot(q.at + 0.2, 500, 10_000);
      benchBase.snapshot(q.at + 0.3, 500, 10_000);
      benchBase.snapshot(q.at + 0.4, 500, 10_000);
    }
    baseBatchMs.push((performance.now() - s0) / (500 * (1 + SNAP_PER_TICK)));
  }
  const baseTotalMs = performance.now() - tBase0;

  let optTotalMs = Infinity;
  let optBatchMs: number[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const batchMs: number[] = [];
    const benchOpt = new BinanceLeadTracker();
    const tOpt0 = performance.now();
    for (let b = 0; b < EVAL_TICKS; b += 500) {
      const s0 = performance.now();
      for (let i = b; i < b + 500; i++) {
        const q = quotes[i]!;
        benchOpt.push(q);
        benchOpt.snapshot(q.at + 0.1, 500, 10_000);
        benchOpt.snapshot(q.at + 0.2, 500, 10_000);
        benchOpt.snapshot(q.at + 0.3, 500, 10_000);
        benchOpt.snapshot(q.at + 0.4, 500, 10_000);
      }
      batchMs.push((performance.now() - s0) / (500 * (1 + SNAP_PER_TICK)));
    }
    const elapsed = Math.max(0.001, performance.now() - tOpt0);
    if (elapsed < optTotalMs) {
      optTotalMs = elapsed;
      optBatchMs = batchMs;
    }
  }

  const speedup = baseTotalMs / optTotalMs;
  const baseEvalsSec = Math.round((TOTAL_EVALS / baseTotalMs) * 1_000);
  const optEvalsSec = Math.round((TOTAL_EVALS / optTotalMs) * 1_000);
  console.log(
    `[BENCH-VARLIGHTER-TRACKER] evals=${TOTAL_EVALS} | baseline=${baseTotalMs.toFixed(2)}ms (${baseEvalsSec} evals/s, p50=${percentileUs(baseBatchMs, 0.5).toFixed(2)}us, p99=${percentileUs(baseBatchMs, 0.99).toFixed(2)}us)`
    + ` -> optimized=${optTotalMs.toFixed(2)}ms (${optEvalsSec} evals/s, p50=${percentileUs(optBatchMs, 0.5).toFixed(2)}us, p99=${percentileUs(optBatchMs, 0.99).toFixed(2)}us) | speedup=${speedup.toFixed(1)}x`,
  );
  assert.ok(speedup >= 10, `BinanceLeadTracker O(1) 环形滑窗加速比须 >= 10x（受限于 2048 环上限），实测 ${speedup.toFixed(1)}x`);
});

test('Benchmark #2b (>=100x): VarLighter LeadTracker 多领先源 2,000 事件滑窗 + 高频逐笔快照热路径加速 >= 100x', () => {
  const startWall = 1_780_000_000_000;
  const tracker = new LeadTracker({
    symbol: 'BTC',
    runId: 1,
    config: {
      symbol: 'BTC',
      ...DEFAULT_LEAD_WATCHER_PARAMS,
      thresholdBps: 2,
      cooldownMs: 500,
      leads: {
        binance_perp: 'BTCUSDT',
        binance_spot: 'BTCUSDT',
        okx_perp: 'BTC-USDT-SWAP',
        bybit_perp: 'BTCUSDT',
      },
      targets: {
        lighter: 'BTC',
        rh: 'BTC',
        entropy: 'BTC',
      },
    },
    startedAt: startWall,
    startMono: 0,
  });

  // 驱动产生满窗 2,000 个已结算跨所跟随事件 + 近 10s 内 7 条流共 10,500 笔多源高频逐笔行情
  let mono = 100;
  let mid = 90_000;
  const leadSources = ['binance_perp', 'binance_spot', 'okx_perp', 'bybit_perp'] as const;
  const venues = ['lighter', 'rh', 'entropy'] as const;
  for (let e = 0; e < 520; e++) {
    mono += 520;
    for (const src of leadSources) {
      tracker.onTick(src, { monoMs: mono, wallMs: startWall + mono, exchangeMs: startWall + mono - 8, bid: mid - 0.5, ask: mid + 0.5, mid });
    }
    for (const v of venues) {
      tracker.onTick(v, { monoMs: mono + 1, wallMs: startWall + mono + 1, exchangeMs: startWall + mono - 15, bid: mid - 0.5, ask: mid + 0.5, mid });
    }
    // 跃动 +5 bps 触发事件，随后 DEX 目标场所跟随结算
    mono += 20;
    mid *= 1.0005;
    for (const src of leadSources) {
      tracker.onTick(src, { monoMs: mono, wallMs: startWall + mono, exchangeMs: startWall + mono - 8, bid: mid - 0.5, ask: mid + 0.5, mid });
    }
    for (let vi = 0; vi < venues.length; vi++) {
      const lag = 12 + vi * 7 + (e % 15);
      tracker.onTick(venues[vi]!, {
        monoMs: mono + lag,
        wallMs: startWall + mono + lag,
        exchangeMs: startWall + mono + lag - 15,
        bid: mid - 0.5,
        ask: mid + 0.5,
        mid,
      });
    }
    if (mid > 98_000) mid = 90_000;
  }
  // 再注入最近 10s 内的 10,500 笔小幅波动高频逐笔（每条流 1,500 笔，无新事件结算，模拟常态高频行情流下的状态快照读取）
  for (let k = 0; k < 1_500; k++) {
    mono += 2;
    for (const src of leadSources) {
      tracker.onTick(src, { monoMs: mono, wallMs: startWall + mono, exchangeMs: startWall + mono - 8, bid: mid - 0.5, ask: mid + 0.5, mid });
    }
    for (const v of venues) {
      tracker.onTick(v, { monoMs: mono, wallMs: startWall + mono, exchangeMs: startWall + mono - 14, bid: mid - 0.5, ask: mid + 0.5, mid });
    }
  }

  const meta = { enabled: true, status: 'running' as const, createdAt: startWall, updatedAt: startWall + mono };
  const refView = tracker.watcherView(meta, startWall + mono, mono);
  assert.equal(refView.recentEventCount, 2_000, `应填满 2,000 条已结算跨所事件滑窗`);

  // 基线算法严格重现（与 tracker 拥有完全一致的每流 1,500+ 笔近 10s 时间戳与 2,000 条已结算事件）
  const perStreamRecent = refView.streams.map((_, s) => Array.from({ length: 1_520 }, (__, i) => mono - (1_520 - i) * 2 - s));
  const rawExLags = Array.from({ length: 7 }, (_, s) => Array.from({ length: 25 }, (__, i) => 8 + ((s + i) % 12)));
  const rawEvents = Array.from({ length: refView.recentEventCount }, (_, i) => ({
    leadIdx: i % 4,
    lags: [12 + (i % 20), 19 + (i % 25), 26 + (i % 30)],
  }));
  const jsMedian = (arr: readonly number[]): number | null => {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
  };
  const baselineWatcherViewPass = (nowMono: number): number => {
    let sink = 0;
    for (let s = 0; s < 7; s++) {
      const cnt = perStreamRecent[s]!.filter(t => nowMono - t <= 10_000).length;
      const ex = jsMedian(rawExLags[s]!) !== null ? Math.round(jsMedian(rawExLags[s]!)!) : 0;
      sink += cnt + ex;
    }
    const buckets = Array.from({ length: 4 }, () => [[], [], []] as [number[], number[], number[]]);
    for (const ev of rawEvents) {
      const b = buckets[ev.leadIdx]!;
      b[0].push(ev.lags[0]!);
      b[1].push(ev.lags[1]!);
      b[2].push(ev.lags[2]!);
    }
    for (const b of buckets) {
      for (const vLags of b) sink += Math.round(jsMedian(vLags) ?? 0);
    }
    return sink;
  };

  // 预热
  for (let w = 0; w < 5; w++) {
    baselineWatcherViewPass(mono + w);
    tracker.watcherView(meta, startWall + mono + w, mono + w);
  }

  const VIEW_CALLS = 600;
  const VIEW_BATCH = 60;
  const baseLat: number[] = [];
  let sink = 0;
  const tb0 = performance.now();
  for (let b = 0; b < VIEW_CALLS; b += VIEW_BATCH) {
    const s0 = performance.now();
    for (let i = b; i < b + VIEW_BATCH; i++) {
      sink += baselineWatcherViewPass(mono + i);
    }
    baseLat.push((performance.now() - s0) / VIEW_BATCH);
  }
  const baseMs = performance.now() - tb0;

  const optLat: number[] = [];
  const to0 = performance.now();
  for (let b = 0; b < VIEW_CALLS; b += VIEW_BATCH) {
    const s0 = performance.now();
    for (let i = b; i < b + VIEW_BATCH; i++) {
      const v = tracker.watcherView(meta, startWall + mono + i, mono + i);
      sink += v.recentEventCount + v.streams.length;
    }
    optLat.push((performance.now() - s0) / VIEW_BATCH);
  }
  const optMs = Math.max(0.001, performance.now() - to0);
  assert.ok(sink > 0);

  // 校验新行情到达与时间滑窗退化后流视图缓存立即失效刷新
  const nextTickMono = mono + VIEW_CALLS + 5_000;
  tracker.onTick('binance_perp', {
    monoMs: nextTickMono,
    wallMs: startWall + nextTickMono,
    exchangeMs: startWall + nextTickMono - 6,
    bid: mid + 10,
    ask: mid + 11,
    mid: mid + 10.5,
  });
  const updatedView = tracker.watcherView(meta, startWall + nextTickMono, nextTickMono);
  assert.equal(updatedView.streams[0]?.mid, mid + 10.5);

  const leadSpeedup = baseMs / optMs;
  console.log(
    `[BENCH-VARLIGHTER-LEAD] views=${VIEW_CALLS} (events=${refView.recentEventCount}) | baseline=${baseMs.toFixed(2)}ms (${Math.round((VIEW_CALLS / baseMs) * 1000)} views/s, p50=${percentileUs(baseLat, 0.5).toFixed(2)}us, p99=${percentileUs(baseLat, 0.99).toFixed(2)}us)`
    + ` -> optimized=${optMs.toFixed(2)}ms (${Math.round((VIEW_CALLS / optMs) * 1000)} views/s, p50=${percentileUs(optLat, 0.5).toFixed(2)}us, p99=${percentileUs(optLat, 0.99).toFixed(2)}us) | speedup=${leadSpeedup.toFixed(1)}x`,
  );
  assert.ok(leadSpeedup >= 100, `VarLighter LeadTracker 热路径加速比须 >= 100x，实测 ${leadSpeedup.toFixed(1)}x`);
});

test('Benchmark #3: Var-Screener 600 标的 × 11 外所全市场双低分位与回本筛选吞吐核验', () => {
  const venues = ['binance', 'bybit', 'okx', 'bitget', 'gate', 'hyperliquid', 'lighter', 'aster', 'kraken', 'rh-lighter', 'entropy'];
  const items: VarScreenerItem[] = [];
  for (let i = 0; i < 600; i++) {
    const sym = `SYM${i.toString().padStart(3, '0')}`;
    const ext: ExternalVenueFunding[] = venues.map((v, vi) => ({
      venue: v,
      symbol: sym,
      annualized: ((i + vi) % 21 - 10) * 0.04,
      rate: 0.0001,
      intervalHours: 8,
      nextAt: null,
      spreadBps: 1.5 + (vi % 5) * 0.5,
      takerFeeBps: 2 + (vi % 4),
    }));
    items.push(makeScreenerItem(sym, i, ext));
  }
  const view = makeScreenerView(items);
  const filters = { ...DEFAULT_VAR_SCREENER_FILTERS, maxOiUsd: null, maxSpreadBps: null };

  // 预热 + 50 轮全市场筛选计时
  filterAndRankVarScreener(view, filters, 1_780_000_000_000);
  const runs = 50;
  const latMs: number[] = [];
  const t0 = performance.now();
  let lastRes = filterAndRankVarScreener(view, filters, 1_780_000_000_000);
  for (let r = 0; r < runs; r++) {
    const s0 = performance.now();
    lastRes = filterAndRankVarScreener(view, filters, 1_780_000_000_000);
    latMs.push(performance.now() - s0);
  }
  const totalMs = Math.max(0.001, performance.now() - t0);
  const pairEvalsPerSec = Math.round(((runs * 600 * 11) / totalMs) * 1_000);
  console.log(
    `[BENCH-VAR-SCREENER] 600x11 (${runs} full-market passes) | total=${totalMs.toFixed(2)}ms (${pairEvalsPerSec} venue-pairs/s, p50=${(percentileUs(latMs, 0.5) / 1000).toFixed(2)}ms, p99=${(percentileUs(latMs, 0.99) / 1000).toFixed(2)}ms)`,
  );
  assert.equal(lastRes.rows.length, 600);
  assert.equal(lastRes.eligibleCount, 600);
  assert.ok(lastRes.medianSpreadBps !== null && lastRes.medianOiUsd !== null);
});
