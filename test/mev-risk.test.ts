// MEV 套利的以太坊主网 PBS 出价与风控（src/mev/risk.ts）、多协议环路枚举与粗筛（src/mev/cycles.ts）、试算档位（src/mev/simulate.ts）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KIND_CURVE_STABLE, KIND_V2, KIND_V3, KIND_V4, UNISWAP_V4_POOL_MANAGER, USDC, WETH } from '../src/mev/chain.ts';
import { cycleEdgeBps, enumerateCycles, poolDepthUsd, rankCandidates, tokenPricesUsd } from '../src/mev/cycles.ts';
import type { Pool, PoolState } from '../src/mev/pools.ts';
import {
  DEFAULT_SETTINGS,
  MAX_TIP_BUDGET_SHARE,
  MIN_TIP_WEI,
  SettingsError,
  gate,
  parseSettings,
  planTransaction,
  storedSettings,
  utcDayStart,
  type PlanInput,
} from '../src/mev/risk.ts';
import { gridSizes, refineSizes } from '../src/mev/simulate.ts';

const publicSettings = { ...DEFAULT_SETTINGS, submitMode: 'public_rpc' as const, bribeShare: 0.3, dailyGasBudgetEth: 0.05, minNetUsd: 0.3 };
const basePublic: PlanInput = {
  startIsWeth: true,
  profit: 2n * 10n ** 15n,
  startDecimals: 18,
  startUsd: 3_400,
  ethUsd: 3_400,
  gasEstimate: 380_000n,
  baseFee: 500_000_000n, // 0.5 gwei
  settings: publicSettings,
};

test('PBS 私有 bundle（WETH 起点）：priorityFee 置 0，按 bribeShare 从合约利润出 block.coinbase 贿赂', () => {
  const input: PlanInput = {
    startIsWeth: true,
    profit: 10n * 10n ** 15n, // 0.01 ETH (~$34)
    startDecimals: 18,
    startUsd: 3_400,
    ethUsd: 3_400,
    gasEstimate: 300_000n,
    baseFee: 1_000_000_000n, // 1 gwei
    settings: { ...DEFAULT_SETTINGS, submitMode: 'bundle', bribeShare: 0.7, minNetUsd: 2 },
  };
  const plan = planTransaction(input);
  assert.ok(plan.ok);
  if (!plan.ok) return;
  assert.equal(plan.maxPriorityFeePerGas, 0n, 'PBS WETH 私有 bundle 不必再付高 priorityFee');
  // netAfterGas = 0.01 ETH - 300_000 * 1 gwei = 0.0097 ETH；70% 给 Builder 贿赂
  const expectedNet = 10n * 10n ** 15n - 300_000n * 1_000_000_000n;
  assert.equal(plan.bribeWei, expectedNet * 7000n / 10_000n);
  assert.equal(plan.bribeBps, Math.round(7000 * Number(expectedNet) / Number(input.profit)));
  assert.ok(plan.bribeUsd > 22 && plan.bribeUsd < 24);
  assert.ok(plan.netUsd > 9 && plan.netUsd < 11);
  // 净利 + 贿赂 + baseGas == 毛利（美元口径一致）
  assert.ok(Math.abs((plan.netUsd + plan.bribeUsd + plan.costUsd) - plan.profitUsd) < 1e-6);
  // minProfit 是给 owner 的扣贿赂后净利下限
  assert.ok(plan.minProfit > 0n && plan.minProfit + plan.bribeWei <= input.profit);
});

test('非 WETH 起点或 public_rpc：bribeWei 为 0，改用 priorityFee 出价并受每日预算上限保护', () => {
  const plan = planTransaction(basePublic);
  assert.ok(plan.ok);
  if (!plan.ok) return;
  assert.equal(plan.gasLimit, 494_000n);
  assert.equal(plan.bribeWei, 0n);
  assert.equal(plan.bribeBps, 0);
  const netAvailable = basePublic.profit - basePublic.gasEstimate * basePublic.baseFee;
  assert.equal(plan.maxPriorityFeePerGas, netAvailable * 3_000n / 10_000n / basePublic.gasEstimate);
  assert.equal(plan.maxFeePerGas, basePublic.baseFee * 3n + plan.maxPriorityFeePerGas);
  assert.equal(plan.worstCostWei, plan.gasLimit * plan.maxFeePerGas);
  assert.ok(Math.abs(plan.profitUsd - 6.8) < 1e-9);
  assert.ok(Math.abs(plan.netUsd - (plan.profitUsd - plan.costUsd)) < 1e-9);
  assert.ok(Number(plan.minProfit) / 1e18 * 3_400 >= plan.costUsd);

  // 非 WETH 起点即使在 bundle 模式下也不能靠 coinbase 付 WETH 贿赂，因此退回 priorityFee 出价
  const usdcBundle = planTransaction({
    startIsWeth: false,
    profit: 20n * 10n ** 6n, // $20 USDC
    startDecimals: 6,
    startUsd: 1,
    ethUsd: 3_400,
    gasEstimate: 300_000n,
    baseFee: 1_000_000_000n,
    settings: { ...DEFAULT_SETTINGS, submitMode: 'bundle', bribeShare: 0.5, dailyGasBudgetEth: 0.1 },
  });
  assert.ok(usdcBundle.ok);
  if (!usdcBundle.ok) return;
  assert.equal(usdcBundle.bribeWei, 0n);
  assert.ok(usdcBundle.maxPriorityFeePerGas > 0n);
});

test('出价：净利不足、gas 超限、依据无效、费用超过利润时不发并给出原因', () => {
  const thin = planTransaction({ ...basePublic, profit: 10n ** 14n });
  assert.ok(!thin.ok && /不足以覆盖|低于门槛/.test(thin.reason));
  const multiple = planTransaction({ ...basePublic, profit: 5n * 10n ** 14n, settings: { ...publicSettings, minNetUsd: 0.01, gasMultiple: 100 } });
  assert.ok(!multiple.ok && /基础 Gas 的 100 倍/.test(multiple.reason));
  const heavy = planTransaction({ ...basePublic, gasEstimate: 1_500_000n });
  assert.ok(!heavy.ok && /超过单笔上限/.test(heavy.reason));
  for (const bad of [{ ethUsd: 0 }, { startUsd: Number.NaN }, { profit: 0n }, { gasEstimate: 0n }, { baseFee: -1n }]) {
    const result = planTransaction({ ...basePublic, ...bad });
    assert.ok(!result.ok && result.reason === '测算依据无效');
  }
  const floor = planTransaction({ ...basePublic, profit: 10n ** 12n, settings: { ...publicSettings, minNetUsd: 0.01, gasMultiple: 1 } });
  assert.ok(!floor.ok, '利润太小时净利为负');
  assert.equal(MIN_TIP_WEI, 100_000_000n);
});

test('出价：单笔 priorityFee 合计封顶在每日预算的一份，大利润不会一笔花光预算', () => {
  const smallBudget = { ...publicSettings, dailyGasBudgetEth: 0.003 };
  const budget = BigInt(Math.floor(smallBudget.dailyGasBudgetEth * MAX_TIP_BUDGET_SHARE * 1e18));
  const capped = planTransaction({ ...basePublic, profit: 5n * 10n ** 15n, settings: smallBudget });
  assert.ok(capped.ok);
  if (!capped.ok) return;
  const cap = budget / capped.gasLimit;
  assert.equal(capped.maxPriorityFeePerGas, cap);
  for (const input of [
    { ...basePublic, profit: 10n ** 17n },
    { ...basePublic, startIsWeth: false, startDecimals: 6, startUsd: 1, profit: 20n * 10n ** 6n, ethUsd: 34 },
  ]) {
    const big = planTransaction({ ...input, settings: smallBudget });
    assert.ok(big.ok);
    if (!big.ok) return;
    assert.equal(big.maxPriorityFeePerGas, cap);
    assert.ok(big.gasLimit * big.maxPriorityFeePerGas <= budget);
  }
});

test('出价：同一个 nonce 上的替换交易两项费用都比上一笔高出 25% 以上', () => {
  const first = planTransaction(basePublic);
  assert.ok(first.ok);
  if (!first.ok) return;
  const second = planTransaction({ ...basePublic, feeFloor: { maxFeePerGas: first.maxFeePerGas, maxPriorityFeePerGas: first.maxPriorityFeePerGas } });
  assert.ok(second.ok);
  if (!second.ok) return;
  assert.equal(second.maxPriorityFeePerGas, first.maxPriorityFeePerGas * 5n / 4n + 1n);
  assert.equal(second.maxFeePerGas, first.maxFeePerGas * 5n / 4n + 1n);
  assert.ok(second.maxFeePerGas >= basePublic.baseFee + second.maxPriorityFeePerGas);
  assert.ok(second.costUsd > first.costUsd && second.netUsd < first.netUsd);
  const pricey = planTransaction({ ...basePublic, feeFloor: { maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 5n * 10n ** 11n } });
  assert.ok(!pricey.ok);
});

test('发送前的账户级检查：熔断与余额停实盘，预算只是放不下这一笔时不停', () => {
  const settings = { ...DEFAULT_SETTINGS, dailyGasBudgetEth: 0.003, minWalletEth: 0.002 };
  const input = { settings, spentTodayWei: 0n, requiredWei: 6n * 10n ** 14n, walletWei: 10n ** 16n, consecutiveReverts: 0 };
  assert.equal(gate(input), null);
  assert.deepEqual(gate({ ...input, consecutiveReverts: 5 }), { reason: '连续 5 笔上链回滚', halt: true });
  const low = gate({ ...input, walletWei: 10n ** 15n });
  assert.ok(low && low.halt && /低于下限/.test(low.reason));
  const tight = gate({ ...input, spentTodayWei: 2n * 10n ** 15n, requiredWei: 11n * 10n ** 14n });
  assert.ok(tight && !tight.halt && /预算/.test(tight.reason));
  const spent = gate({ ...input, spentTodayWei: 3n * 10n ** 15n });
  assert.ok(spent && spent.halt);
  assert.equal(gate({ ...input, spentTodayWei: 2n * 10n ** 15n, requiredWei: 10n ** 15n }), null);
  const short = gate({ ...input, settings: { ...settings, dailyGasBudgetEth: 1 }, walletWei: 3n * 10n ** 15n, requiredWei: 31n * 10n ** 14n });
  assert.deepEqual(short, { reason: '热钱包余额不够支付这一笔的最坏费用', halt: false });
  assert.equal(utcDayStart(Date.UTC(2026, 10, 25, 23, 59)), Date.UTC(2026, 10, 25));
});

test('参数校验：整份校验 PBS 与二期字段，缺项/多项/不合规 Builder 都拒绝；旧版 tipShare 自动迁移到 bribeShare', () => {
  assert.deepEqual(parseSettings({ ...DEFAULT_SETTINGS }), DEFAULT_SETTINGS);
  const missing = Object.fromEntries(Object.entries(DEFAULT_SETTINGS).filter(([key]) => key !== 'minNetUsd'));
  const badCases: unknown[] = [
    null, [], 'x', missing,
    { ...DEFAULT_SETTINGS, other: 1 },
    { ...DEFAULT_SETTINGS, maxGasLimit: 500_000.5 },
    { ...DEFAULT_SETTINGS, minNetUsd: '1' },
    { ...DEFAULT_SETTINGS, dailyGasBudgetEth: 6 },
    { ...DEFAULT_SETTINGS, minWalletEth: 0 },
    { ...DEFAULT_SETTINGS, maxSimulationsPerBlock: 25 },
    { ...DEFAULT_SETTINGS, minProfitRatio: 0.05 },
    { ...DEFAULT_SETTINGS, bribeShare: Number.NaN },
    { ...DEFAULT_SETTINGS, bribeShare: 0.99 },
    { ...DEFAULT_SETTINGS, submitMode: 'flashbots' },
    { ...DEFAULT_SETTINGS, submitMode: 'bundle', builderEndpoints: [] },
    { ...DEFAULT_SETTINGS, builderEndpoints: ['http://rpc.titanbuilder.xyz'] },
    { ...DEFAULT_SETTINGS, builderEndpoints: ['https://user:pass@rpc.titanbuilder.xyz'] },
    { ...DEFAULT_SETTINGS, builderEndpoints: ['https://rpc.titanbuilder.xyz?key=secret'] },
    { ...DEFAULT_SETTINGS, builderEndpoints: ['https://127.0.0.1'] },
    { ...DEFAULT_SETTINGS, builderEndpoints: ['https://169.254.169.254'] },
    { ...DEFAULT_SETTINGS, builderEndpoints: ['https://[fd00:ec2::254]'] },
    { ...DEFAULT_SETTINGS, builderEndpoints: ['https://metadata.google.internal'] },
    { ...DEFAULT_SETTINGS, builderEndpoints: ['https://10.0.0.1'] },
    { ...DEFAULT_SETTINGS, bundleBlockSpan: 0 },
    { ...DEFAULT_SETTINGS, bundleBlockSpan: 6 },
    { ...DEFAULT_SETTINGS, mevShareEnabled: 'yes' },
    { ...DEFAULT_SETTINGS, mevShareRefundPct: 96 },
    { ...DEFAULT_SETTINGS, maxControlDisconnectSec: 10 },
  ];
  for (const bad of badCases) assert.throws(() => parseSettings(bad), SettingsError);
  // public_rpc 允许空 Builder 列表；合法 Builder 端点去重并去掉尾部斜杠
  assert.deepEqual(parseSettings({ ...DEFAULT_SETTINGS, submitMode: 'public_rpc', builderEndpoints: [] }).builderEndpoints, []);
  assert.deepEqual(
    parseSettings({ ...DEFAULT_SETTINGS, builderEndpoints: ['https://rpc.titanbuilder.xyz/', 'https://rpc.titanbuilder.xyz'] }).builderEndpoints,
    ['https://rpc.titanbuilder.xyz'],
  );
  assert.deepEqual(storedSettings(null), DEFAULT_SETTINGS);
  assert.deepEqual(storedSettings({ minNetUsd: 5, tipShare: 0.45, retired: true }), { ...DEFAULT_SETTINGS, minNetUsd: 5, bribeShare: 0.45 });
  assert.deepEqual(storedSettings({ minNetUsd: -5 }), DEFAULT_SETTINGS);
});

const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const C = '0x00000000000000000000000000000000000000c3';
const pool = (id: string, token0: string, token1: string, feePpm: number, kind: Pool['kind'] = KIND_V3, address = id): Pool =>
  ({ id, address, factory: '0x' + 'f'.repeat(40), kind, token0, token1, feePpm });

test('环路：支持多协议池与 Uniswap v4 Singleton 共享地址（按唯一 pool.id 区分）', () => {
  const v4a = pool('v4:pool-a', A, B, 500, KIND_V4, UNISWAP_V4_POOL_MANAGER);
  const v4b = pool('v4:pool-b', A, B, 3000, KIND_V4, UNISWAP_V4_POOL_MANAGER);
  const pools = [v4a, v4b, pool('0x03', B, C, 500, KIND_CURVE_STABLE), pool('0x04', A, C, 3000, KIND_V2)];
  const cycles = enumerateCycles(pools, [A]);
  assert.ok(cycles.length > 0);
  for (const cycle of cycles) {
    assert.equal(cycle.start, A);
    assert.equal(cycle.hops[0]!.tokenIn, A);
    assert.equal(cycle.hops.at(-1)!.tokenOut, A);
    assert.ok(cycle.hops.length >= 2 && cycle.hops.length <= 4);
    cycle.hops.forEach((hop, index) => { if (index) assert.equal(hop.tokenIn, cycle.hops[index - 1]!.tokenOut); });
    assert.equal(new Set(cycle.hops.map(hop => hop.pool.id)).size, cycle.hops.length);
  }
  assert.equal(new Set(cycles.map(cycle => cycle.id)).size, cycles.length);
  assert.equal(cycles.filter(cycle => cycle.hops.length === 2).length, 2, '同一 PoolManager 上的两个 v4 池子可组成两跳双向环');
  assert.ok(cycles.some(cycle => cycle.hops.length === 3 && cycle.hops.some(hop => hop.pool.kind === KIND_CURVE_STABLE)));
  assert.equal(enumerateCycles(pools, [C]).every(cycle => cycle.start === C), true);
  assert.equal(enumerateCycles(pools, [A], 3).length, 3);
  assert.deepEqual(enumerateCycles([pools[0]!], [A]), []);
});

test('粗筛：按现货价与手续费估毛收益，只留超过门槛且池子都够深的环路，按收益从高到低', () => {
  const pools = [pool('0x01', A, B, 500), pool('0x02', A, B, 500), pool('0x03', A, B, 500)];
  const state = (price: number): PoolState => ({ price, reserve0: 1e24, reserve1: 1e24 * price });
  const states = new Map([['0x01', state(1)], ['0x02', state(1.004)], ['0x03', state(1.01)]]);
  const cycles = enumerateCycles(pools, [A]);
  const usable = new Set(pools.map(entry => entry.id));
  const ranked = rankCandidates(cycles, states, usable, 5, 10);
  assert.ok(ranked.length >= 3);
  assert.ok(ranked.every((entry, index) => entry.edgeBps >= 5 && (index === 0 || ranked[index - 1]!.edgeBps >= entry.edgeBps)));
  const best = ranked[0]!;
  assert.deepEqual(best.cycle.hops.map(hop => hop.pool.id), ['0x03', '0x01']);
  assert.ok(best.edgeBps > 85 && best.edgeBps < 92);
  assert.equal(cycleEdgeBps(best.cycle, states), best.edgeBps);
  assert.equal(cycleEdgeBps(best.cycle, new Map([['0x01', state(1)]])), null);
  assert.equal(rankCandidates(cycles, states, usable, 5, 1).length, 1);
  assert.ok(rankCandidates(cycles, states, new Set(['0x01', '0x02']), 5, 10).every(entry => entry.cycle.hops.every(hop => hop.pool.id !== '0x03')));
  assert.deepEqual(rankCandidates(cycles, states, usable, 500, 10), []);
});

test('美元价与深度：从含 USDC 的池子推出各代币价格，深度是两侧储备的美元合计', () => {
  const usdc = B, weth = A;
  const deep = pool('0x01', weth, usdc, 500);
  const states = new Map<string, PoolState>([['0x01', { price: 3_400e6 / 1e18, reserve0: 100e18, reserve1: 340_000e6 }]]);
  const prices = tokenPricesUsd([deep], states, usdc);
  assert.ok(Math.abs(prices.get(usdc)! * 1e6 - 1) < 1e-9);
  assert.ok(Math.abs(prices.get(weth)! * 1e18 - 3_400) < 1e-6);
  assert.ok(Math.abs(poolDepthUsd(deep, states.get('0x01'), prices) - 680_000) < 1);
  assert.equal(poolDepthUsd(deep, undefined, prices), 0);
  assert.equal(poolDepthUsd(pool('0x09', C, weth, 500), { price: 1, reserve0: 1e18, reserve1: 1e18 }, new Map()), 0);
});

test('试算档位：按美元名义从小到大且不超过上限；细化档位围绕最优一档', () => {
  const grid = gridSizes(3_400, 18, 100_000);
  assert.equal(grid.length, 7);
  assert.ok(grid.every((amount, index) => amount > 0n && (index === 0 || amount > grid[index - 1]!)));
  assert.ok(Math.abs(Number(grid.at(-1)) / 1e18 * 3_400 - 100_000) < 1e-6);
  assert.deepEqual(gridSizes(0, 18, 50_000), []);
  assert.deepEqual(gridSizes(1, 6, 40), []);
  assert.deepEqual(refineSizes(1_000n, 1_500n), [600n, 800n, 1_250n]);
  assert.deepEqual(refineSizes(1n, 10n), []);
});
