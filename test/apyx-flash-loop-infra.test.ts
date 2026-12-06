// Apyx apyUSD 单块循环贷低延迟基础设施单元测试（R3，零联网离线验证，含 ethers 逐字节对照与 L206/L208 边界检查）。
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AbiCoder, id as ethersId, Interface, Transaction, verifyMessage, Wallet } from 'ethers';
import type { RpcCall, RpcClient, RpcOutcome } from '../src/mev/rpc.ts';
import { RpcError } from '../src/mev/rpc.ts';
import { selector } from '../src/mev/codec.ts';
import { ABI_SELECTORS } from '../src/apyx/abi.ts';
import { APYX_CONTRACTS } from '../src/apyx/contracts.ts';
import {
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  computeRuntimeCodeHash,
  encodeExecuteFlashLoopCall,
  encodeGetPositionStateCall,
  encodeGetStateCall,
  encodeIsRouterAllowedCall,
  encodeWithdrawTokenCall,
} from '../src/apyx/flash-loop-codec.ts';
import {
  buildFlashLoopOwnerCalldata,
  flashLoopIdentityPrivateKey,
  flashLoopOperatorAddress,
  parseFlashLoopWalletRpc,
  parseFlashLoopWalletSetup,
  planFlashLoopOperatorTx,
  readFlashLoopOnchainState,
  readFlashLoopWallet,
  removeFlashLoopWallet,
  signFlashLoopOperatorTx,
  writeFlashLoopWallet,
} from '../src/apyx/flash-loop-wallet.ts';
import {
  computeApyUsdHedgeQty,
  computeRealAnchorLtvCapBps,
  DEFAULT_FLASH_LOOP_BUILDERS,
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_CONTRACTS,
  planFlashLoopSizing,
  sanitizeFlashLoopError,
  validateFlashLoopConfig,
  validBuilderUrl,
  validWsRpcUrl,
} from '../src/apyx/flash-loop-types.ts';
import {
  PARASWAP_V62_ROUTER,
  PENDLE_V4_ROUTER,
  quoteBestFlashLoopRoute,
  quoteDirectCurveVaultRoute,
  quoteParaswapV62Route,
  quotePendleV4Route,
} from '../src/apyx/flash-loop-router.ts';
import {
  cancelFlashLoopBundle,
  eip191PersonalSign,
  signFlashbotsBody,
  submitFlashLoopTransaction,
} from '../src/apyx/flash-loop-builder.ts';
import {
  createBlockHeadWatcher,
  type BlockHeadWatcherStatus,
  type WebSocketLike,
} from '../src/apyx/flash-loop-watcher.ts';

const TEST_IDENTITY_PK = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const TEST_IDENTITY_PK_2 = '0x1111111111111111111111111111111111111111111111111111111111111111';
const TEST_VAULT = '0x1111111111111111111111111111111111111111';
const TEST_OPERATOR = '0x2222222222222222222222222222222222222222';
const SAMPLE_RAW_TX = '0x02f86b01808459682f008459682f008252089411111111111111111111111111111111111111118080c080a01111111111111111111111111111111111111111111111111111111111111111a02222222222222222222222222222222222222222222222222222222222222222';
const SAMPLE_TX_HASH = '0x' + 'ab'.repeat(32);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

// ============================================================================
// 1. flash-loop-types.ts：配置校验、URL/错误脱敏、防陈旧 CR LTV 与动态缩量
// ============================================================================

test('validateFlashLoopConfig：默认配置合法，且严守全部硬边界与跨字段约束', () => {
  const valid = validateFlashLoopConfig(DEFAULT_FLASH_LOOP_CONFIG);
  assert.equal(valid.enabled, false);
  assert.equal(valid.minDiscountPct, 8);
  assert.equal(valid.targetSafeLtvPct, 65);
  assert.equal(valid.emergencyDeLoopLtvPct, 78);
  assert.equal(valid.submitMode, 'bundle');
  assert.equal(valid.routerPreference, 'auto');
  assert.deepEqual(valid.builderEndpoints, [...DEFAULT_FLASH_LOOP_BUILDERS]);

  // 未知字段拒绝（含已从策略配置剥离的 wsRpcUrl，防止 API Key 落入 SQLite 与 HTTP 响应）
  assert.equal('wsRpcUrl' in DEFAULT_FLASH_LOOP_CONFIG, false);
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, extra: 1 }), /未知配置字段/);
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, wsRpcUrl: 'wss://eth.example.com/key' }), /未知配置字段/);
  // 折价越界拒绝
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, minDiscountPct: 3.9 }), /最低折价/);
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, minDiscountPct: 40.1 }), /最低折价/);
  // 退出比率必须严格高于开仓上限 (100 - minDiscountPct)
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, minDiscountPct: 10, targetExitCrRatioPct: 90 }),
    /严格高于最高开仓比率/,
  );
  // emergencyDeLoopLtvPct 须 >= targetSafeLtvPct + 3 且 <= 83
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, targetSafeLtvPct: 70, emergencyDeLoopLtvPct: 72.9 }),
    /紧急减仓/,
  );
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, targetSafeLtvPct: 78, emergencyDeLoopLtvPct: 83.1 }),
    /紧急减仓/,
  );
  // priorityFeeGwei 不能超过 maxGasGwei
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, maxGasGwei: 10, priorityFeeGwei: 10.5 }),
    /priorityFeeGwei/,
  );
  // 整数字段禁止小数
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, maxSlippageBps: 80.5 }),
    /整数/,
  );
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, blockDeadlineOffset: 11 }),
    /目标块偏移量/,
  );
  // Builder 端点校验与去重（仅允许纯净源站 https://<host>，严禁路径或查询参数 API Key）
  const deduped = validateFlashLoopConfig({
    ...DEFAULT_FLASH_LOOP_CONFIG,
    builderEndpoints: ['https://rpc.titanbuilder.xyz/', 'https://rpc.titanbuilder.xyz', 'https://relay.flashbots.net'],
  });
  assert.deepEqual(deduped.builderEndpoints, ['https://rpc.titanbuilder.xyz', 'https://relay.flashbots.net']);
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, builderEndpoints: ['http://rpc.titanbuilder.xyz'] }),
    /纯净源站/,
  );
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, builderEndpoints: ['https://rpc.titanbuilder.xyz/v1/secret-key'] }),
    /纯净源站/,
  );
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, builderEndpoints: ['https://rpc.titanbuilder.xyz/?api_key=abc'] }),
    /纯净源站/,
  );
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, submitMode: 'bundle', builderEndpoints: [] }),
    /至少须配置 1 个 Builder/,
  );
  // public_rpc 允许空 builderEndpoints
  const pubCfg = validateFlashLoopConfig({
    ...DEFAULT_FLASH_LOOP_CONFIG,
    submitMode: 'public_rpc',
    builderEndpoints: [],
  });
  assert.deepEqual(pubCfg.builderEndpoints, []);
});

test('validWsRpcUrl / validBuilderUrl / sanitizeFlashLoopError：严格 URL 边界与凭据零泄露', () => {
  assert.equal(validWsRpcUrl('wss://eth-mainnet.example.com/v2/key'), true);
  assert.equal(validWsRpcUrl('ws://127.0.0.1:8546'), true);
  assert.equal(validWsRpcUrl('ws://localhost:8546'), true);
  assert.equal(validWsRpcUrl('ws://10.0.1.5:8546'), true);
  assert.equal(validWsRpcUrl('ws://192.168.1.9:8546'), true);
  assert.equal(validWsRpcUrl('ws://100.64.12.3:8546'), true); // Tailscale CGNAT
  assert.equal(validWsRpcUrl('ws://public.rpc.example.com:8546'), false);
  assert.equal(validWsRpcUrl('https://eth-mainnet.example.com'), false);
  assert.equal(validWsRpcUrl('wss://user:pass@eth-mainnet.example.com'), false);
  assert.equal(validWsRpcUrl('wss://eth-mainnet.example.com#frag'), false);
  assert.equal(validWsRpcUrl(''), false);

  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz'), true);
  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz/'), true);
  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz:8443'), true);
  assert.equal(validBuilderUrl('http://rpc.titanbuilder.xyz'), false);
  assert.equal(validBuilderUrl('https://user:pass@rpc.titanbuilder.xyz'), false);
  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz#x'), false);
  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz/v2/SECRET_API_KEY'), false);
  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz/?api_key=SECRET'), false);
  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz?key=1'), false);
  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz?'), false);
  assert.equal(validBuilderUrl('https://rpc.titanbuilder.xyz/.'), false);

  const secretErr = new Error(
    `RPC fail https://user:pw@secret.alchemy.com/v2/SUPER_SECRET_KEY?api_key=abc ` +
    `ws=wss://node.example.com/ws/TOKEN999 pk=${TEST_IDENTITY_PK} Bearer my_jwt_token`,
  );
  const cleaned = sanitizeFlashLoopError(secretErr, 300);
  assert.ok(!cleaned.includes('SUPER_SECRET_KEY'));
  assert.ok(!cleaned.includes('TOKEN999'));
  assert.ok(!cleaned.includes('user:pw'));
  assert.ok(!cleaned.includes(TEST_IDENTITY_PK.slice(2)));
  assert.ok(!cleaned.includes('my_jwt_token'));
  assert.ok(cleaned.includes('https://secret.alchemy.com/***'));
  assert.ok(cleaned.includes('wss://node.example.com/***'));
  assert.ok(cleaned.includes('[hex-redacted]'));
});

test('computeRealAnchorLtvCapBps：严格防周末陈旧 CR 爆仓公式且永远向下取整', () => {
  // 正常工作日：effectiveAnchorCr === cappedCr
  assert.equal(computeRealAnchorLtvCapBps(6500, 0.887466, 0.887466, 6800), 6500);
  // 周末 STRC 上涨（effectiveAnchorCr > cappedCr）：不得放大 LTV
  assert.equal(computeRealAnchorLtvCapBps(6500, 0.887466, 0.95, 6800), 6500);
  // 周末 STRC 下跌 10%（0.90 -> 0.81）：精准折算 6500 * 0.81 / 0.90 = 5850 bps
  assert.equal(computeRealAnchorLtvCapBps(6500, 0.9, 0.81, 6800), 5850);
  // 非整除用例：6500 * 0.80 / 0.90 = 5777.777... -> 严格 floor 为 5777（绝不向上舍入）
  assert.equal(computeRealAnchorLtvCapBps(6500, 0.9, 0.8, 6800), 5777);
  // 受金库合约硬上限 vaultMaxLtvBps 截断
  assert.equal(computeRealAnchorLtvCapBps(7500, 0.9, 0.9, 6800), 6800);
  // 无效参数 fail-closed 返回 0
  assert.equal(computeRealAnchorLtvCapBps(6500, 0, 0.85, 6800), 0);
  assert.equal(computeRealAnchorLtvCapBps(6500, 0.9, -0.1, 6800), 0);
  assert.equal(computeRealAnchorLtvCapBps(0, 0.9, 0.9, 6800), 0);
});

test('planFlashLoopSizing：正常杠杆计算、Morpho 池流动性不足自动缩量、硬门槛拒单与周末降杠杆', () => {
  // 主网实测口径（#5 块 26571826）
  const baseInput = {
    equityUsdc6: 2_000_000_000n, // $2,000 USDC
    effectiveAnchorCr: 0.887466,
    cappedCr: 0.887466,
    vaultRate18: 1_470_268_020_000_000_000n,
    morphoOraclePrice24: 1_305_117_506_404_140_282_301_121n,
    spotApyPriceUsdc: 1.2, // 约 -8% 脱锚
    targetSafeLtvBps: 6500,
    vaultMaxLtvBps: 6800,
    vaultCurrentDebtUsdc6: 0n,
    vaultMaxTotalDebtUsdc6: 50_000_000_000n, // $50,000
    morphoAvailableUsdc6: 919_190_000_000n, // $919,190
    morphoLiquidityBufferPct: 85,
    minMorphoAvailableUsdc6: 100_000_000_000n, // $100,000
  };

  // 1) 无上限约束：精准达到 65% LTV 且严格满足链上 BigInt 边际不等式
  const normal = planFlashLoopSizing(baseInput);
  assert.equal(normal.ok, true);
  assert.equal(normal.cappedBy, 'none');
  assert.equal(normal.equityUsdc6, 2_000_000_000n);
  assert.equal(normal.totalUsdc6, normal.equityUsdc6 + normal.flashAmountUsdc6);
  assert.equal(normal.targetOracleLtvCapBps, 6500);
  assert.ok(normal.effectiveOracleLtvBps >= 6499 && normal.effectiveOracleLtvBps <= 6500);
  const maxOnchainBorrow = (normal.estimatedApyOut18 * baseInput.morphoOraclePrice24 * 6500n) / (10n ** 36n * 10_000n);
  assert.ok(normal.flashAmountUsdc6 <= maxOnchainBorrow, '严守链上边际 LTV 整数不等式');
  assert.ok(normal.projectedHf !== null && Math.abs(normal.projectedHf - 8600 / 6500) < 0.002);

  // 2) Morpho 可用流动性不足目标额时自动缩量（而不是 FOK 流单！）
  const shrunk = planFlashLoopSizing({
    ...baseInput,
    equityUsdc6: 100_000_000_000n, // $100k 自有本金，理想借 ~$241k
    vaultMaxTotalDebtUsdc6: 500_000_000_000n,
    morphoAvailableUsdc6: 150_000_000_000n, // 池子仅剩 $150k，85% 缓冲 = $127.5k
  });
  assert.equal(shrunk.ok, true);
  assert.equal(shrunk.cappedBy, 'morpho_liquidity_buffer');
  assert.equal(shrunk.flashAmountUsdc6, 127_500_000_000n);
  assert.equal(shrunk.totalUsdc6, 227_500_000_000n);
  assert.ok(shrunk.effectiveOracleLtvBps < 6500, '缩量后实际 LTV 更安全');
  assert.ok(shrunk.projectedHf !== null && shrunk.projectedHf > 1.33);

  // 3) Morpho 可用流动性比最低准入门槛少 1 wei -> 严格拒绝（L208）
  const belowMin = planFlashLoopSizing({
    ...baseInput,
    morphoAvailableUsdc6: baseInput.minMorphoAvailableUsdc6 - 1n,
  });
  assert.equal(belowMin.ok, false);
  assert.equal(belowMin.cappedBy, 'morpho_liquidity_below_min');

  // 4) 剩余总债务空间封顶缩量
  const debtCapped = planFlashLoopSizing({
    ...baseInput,
    vaultCurrentDebtUsdc6: 48_000_000_000n, // 仅剩 $2,000 额度
    vaultMaxTotalDebtUsdc6: 50_000_000_000n,
  });
  assert.equal(debtCapped.ok, true);
  assert.equal(debtCapped.cappedBy, 'max_total_debt');
  assert.equal(debtCapped.flashAmountUsdc6, 2_000_000_000n);
  assert.equal(debtCapped.projectedDebtUsdc6, 50_000_000_000n);

  // 5) 负债已达上限 -> 拒绝
  const fullDebt = planFlashLoopSizing({
    ...baseInput,
    vaultCurrentDebtUsdc6: 50_000_000_000n,
    vaultMaxTotalDebtUsdc6: 50_000_000_000n,
  });
  assert.equal(fullDebt.ok, false);
  assert.equal(fullDebt.cappedBy, 'debt_cap_reached');

  // 6) 周末 STRC 下跌 10% -> 自动按防陈旧 CR 公式降杠杆
  const weekendDrop = planFlashLoopSizing({
    ...baseInput,
    cappedCr: 0.9,
    effectiveAnchorCr: 0.81,
  });
  assert.equal(weekendDrop.ok, true);
  assert.equal(weekendDrop.targetOracleLtvCapBps, 5850);
  assert.ok(weekendDrop.flashAmountUsdc6 < normal.flashAmountUsdc6);
  assert.ok(weekendDrop.effectiveOracleLtvBps <= 5850);
});

test('computeApyUsdHedgeQty：全 BigInt 换算 apyUSD -> STRC 空单量与 L208 最小单位边界', () => {
  // 1000 apyUSD * 1.5 vaultRate * 0.80 CR * 0.80 hedgeRatio = $960 / $100 = 9.60 STRC
  const exact = computeApyUsdHedgeQty({
    apyQty18: 1_000n * 10n ** 18n,
    vaultRate18: 15n * 10n ** 17n,
    effectiveAnchorCr: 0.8,
    hedgeRatio: 0.8,
    strcRefPrice: '100',
    qtyStep: '0.1',
  });
  assert.equal(exact.apxEquivalent18, 1_500n * 10n ** 18n);
  assert.equal(exact.targetNotionalUsd, 960);
  assert.equal(exact.qty, '9.6');

  // L208 边界：少 1 wei 必须严格向下落入上一档步长 9.5（不可浮点凑成 9.6）
  const oneWeiLess = computeApyUsdHedgeQty({
    apyQty18: 1_000n * 10n ** 18n - 1n,
    vaultRate18: 15n * 10n ** 17n,
    effectiveAnchorCr: 0.8,
    hedgeRatio: 0.8,
    strcRefPrice: '100',
    qtyStep: '0.1',
  });
  assert.equal(oneWeiLess.qty, '9.5');

  // 零或非法输入返回 0
  assert.equal(
    computeApyUsdHedgeQty({
      apyQty18: 0n,
      vaultRate18: 10n ** 18n,
      effectiveAnchorCr: 0.9,
      hedgeRatio: 0.8,
      strcRefPrice: '87.5',
      qtyStep: '0.01',
    }).qty,
    '0',
  );
});

// ============================================================================
// 2. flash-loop-router.ts：ParaSwap V6.2 + Pendle V4 + Direct 三路比价与安全核验
// ============================================================================

test('quoteParaswapV62Route：正常构造 V6.2 calldata，且拒绝伪造 tx.to / 非零 value / 异常 spender', async () => {
  const seenRequests: Array<{ url: string; method: string; body?: string }> = [];
  const goodFetch = async (url: string, init: RequestInit): Promise<Response> => {
    seenRequests.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined });
    if (url.includes('/prices?')) {
      return jsonResponse({
        priceRoute: {
          destAmount: '76631950000000000000000',
          gasCost: '680000',
          contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
          tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62,
          bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }, { exchange: 'UniswapV4' }] }] }],
        },
      });
    }
    return jsonResponse({
      to: FLASH_LOOP_CONTRACTS.paraswapV62,
      value: '0',
      data: '0xe3ead59e' + '11'.repeat(64),
    });
  };

  const okRes = await quoteParaswapV62Route({
    direction: 'open',
    amountInRaw: 100_000_000_000n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    fetchImpl: goodFetch,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.routerMode, 'paraswap');
  assert.equal(okRes.executable, true);
  assert.equal(okRes.routerAddress, PARASWAP_V62_ROUTER);
  assert.equal(okRes.expectedOutRaw, 76_631_950_000_000_000_000_000n);
  assert.equal(okRes.minOutRaw, (76_631_950_000_000_000_000_000n * 9920n) / 10_000n);
  assert.equal(okRes.routeSummary, 'CurveV1StableNG+UniswapV4');
  assert.ok(seenRequests[0]!.url.includes('version=6.2'));
  assert.equal(seenRequests[0]!.url.includes('partner=apyx'), false, '通用无特征路由请求不得携带 partner=apyx');
  const postPayload = JSON.parse(seenRequests[1]!.body!) as Record<string, unknown>;
  assert.equal(postPayload.userAddress, TEST_VAULT);
  assert.equal(postPayload.txOrigin, TEST_OPERATOR);
  assert.equal(postPayload.slippage, 80);

  // 安全核验：priceRoute.contractAddress 缺失必须拒绝（P3-1）
  const missingContract = await quoteParaswapV62Route({
    direction: 'open',
    amountInRaw: 10_000_000_000n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    fetchImpl: async url => url.includes('/prices?')
      ? jsonResponse({ priceRoute: { destAmount: '7800000000000000000000' } })
      : jsonResponse({ to: FLASH_LOOP_CONTRACTS.paraswapV62, value: '0', data: '0xe3ead59e00' }),
  });
  assert.equal(missingContract.ok, false);
  assert.match(missingContract.error ?? '', /contractAddress 缺失/);

  // 安全核验：恶意 tx.to 必须拒绝
  const badTo = await quoteParaswapV62Route({
    direction: 'open',
    amountInRaw: 10_000_000_000n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    fetchImpl: async url => url.includes('/prices?')
      ? jsonResponse({ priceRoute: { destAmount: '7800000000000000000000', contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62 } })
      : jsonResponse({ to: '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef', value: '0', data: '0xe3ead59e00' }),
  });
  assert.equal(badTo.ok, false);
  assert.match(badTo.error ?? '', /白名单/);

  // 安全核验：非零 tx.value 必须拒绝
  const badValue = await quoteParaswapV62Route({
    direction: 'open',
    amountInRaw: 10_000_000_000n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    fetchImpl: async url => url.includes('/prices?')
      ? jsonResponse({ priceRoute: { destAmount: '7800000000000000000000', contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62 } })
      : jsonResponse({ to: FLASH_LOOP_CONTRACTS.paraswapV62, value: '1', data: '0xe3ead59e00' }),
  });
  assert.equal(badValue.ok, false);
  assert.match(badValue.error ?? '', /非零 tx\.value/);

  // 安全核验：tokenTransferProxy 错配必须拒绝
  const badProxy = await quoteParaswapV62Route({
    direction: 'open',
    amountInRaw: 10_000_000_000n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    fetchImpl: async () => jsonResponse({
      priceRoute: {
        destAmount: '7800000000000000000000',
        contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
        tokenTransferProxy: '0x3333333333333333333333333333333333333333',
      },
    }),
  });
  assert.equal(badProxy.ok, false);
  assert.match(badProxy.error ?? '', /tokenTransferProxy/);
});

test('quotePendleV4Route：兼容 v3 /convert（HTTP 201 与多 routes 选优），拒绝伪造 to / 非零 value', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  const pendleFetch = async (_url: string, init: RequestInit): Promise<Response> => {
    capturedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return jsonResponse({
      action: 'pendle-swap',
      routes: [
        {
          contractParamInfo: { method: 'swapTokensToTokens' },
          tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, data: '0xa373cf1a' + 'aa'.repeat(32) },
          outputs: [{ token: APYX_CONTRACTS.usdc, amount: '124500000000' }],
        },
        {
          contractParamInfo: { method: 'swapTokensToTokens' },
          tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: '0xa373cf1a' + 'bb'.repeat(32) },
          outputs: [{ token: APYX_CONTRACTS.usdc, amount: '126800000000' }],
        },
      ],
    }, 201);
  };

  const res = await quotePendleV4Route({
    direction: 'close',
    amountInRaw: 100_000n * 10n ** 18n,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    fetchImpl: pendleFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.routerMode, 'pendle');
  assert.equal(res.executable, true);
  assert.equal(res.routerAddress, PENDLE_V4_ROUTER);
  assert.equal(res.expectedOutRaw, 126_800_000_000n);
  assert.equal(res.routerData, '0xa373cf1a' + 'bb'.repeat(32));
  assert.equal(capturedBodies[0]?.slippage, 0.008);
  assert.equal(capturedBodies[0]?.enableAggregator, true);

  // 安全核验：错误 tx.to 拒绝
  const badTo = await quotePendleV4Route({
    direction: 'close',
    amountInRaw: 100_000n * 10n ** 18n,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    fetchImpl: async () => jsonResponse({
      tx: { to: '0x9999999999999999999999999999999999999999', value: '0', data: '0xa373cf1a00' },
      outputs: [{ token: APYX_CONTRACTS.usdc, amount: '126800000000' }],
    }),
  });
  assert.equal(badTo.ok, false);
  assert.match(badTo.error ?? '', /Router V4 白名单/);

  // 安全核验：非零 value 拒绝
  const badVal = await quotePendleV4Route({
    direction: 'close',
    amountInRaw: 100_000n * 10n ** 18n,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    fetchImpl: async () => jsonResponse({
      tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '100', data: '0xa373cf1a00' },
      outputs: [{ token: APYX_CONTRACTS.usdc, amount: '126800000000' }],
    }),
  });
  assert.equal(badVal.ok, false);
  assert.match(badVal.error ?? '', /非零 tx\.value/);

  // 诊断透传：HTTP 400 JSON message 应经脱敏后附带在错误说明中
  const badReq = await quotePendleV4Route({
    direction: 'open',
    amountInRaw: 5_000_000_000n,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    fetchImpl: async () => jsonResponse({ message: 'Invalid receiver address', statusCode: 400 }, 400),
  });
  assert.equal(badReq.ok, false);
  assert.match(badReq.error ?? '', /HTTP 400：Invalid receiver address/);
});

test('quoteDirectCurveVaultRoute：链上 Multicall3 自动比较 previewDeposit 与 Curve apyUSD/apxUSD 择优', async () => {
  const coder = AbiCoder.defaultAbiCoder();
  const previewSelector = selector('previewDeposit(uint256)');

  function makeDirectRpc(depositOut: bigint, curveOut: bigint): RpcClient {
    return {
      async request(method: string, params: readonly unknown[]): Promise<unknown> {
        assert.equal(method, 'eth_call');
        const call = params[0] as { to: string; data: string };
        const to = call.to.toLowerCase();
        if (to === APYX_CONTRACTS.curveApxUsdc.toLowerCase()) {
          // 核对首参 sold_id (i)：i=1 为开仓 USDC->apxUSD，i=0 为平仓 apxUSD->USDC
          const soldIdWord = call.data.slice(10, 74);
          return coder.encode(['uint256'], [soldIdWord.endsWith('1')
            ? 111_452n * 10n ** 18n
            : 85_000_000_000n]);
        }
        if (to === APYX_CONTRACTS.curveApyApx.toLowerCase()) {
          return coder.encode(['uint256'], [100_000n * 10n ** 18n]);
        }
        if (to === APYX_CONTRACTS.multicall3.toLowerCase()) {
          assert.ok(call.data.includes(previewSelector.slice(2)));
          return coder.encode(
            ['tuple(bool,bytes)[]'],
            [[
              [true, coder.encode(['uint256'], [depositOut])],
              [true, coder.encode(['uint256'], [curveOut])],
            ]],
          );
        }
        throw new Error(`unexpected target ${to}`);
      },
      async batch() { return []; },
    };
  }

  // Curve 二级折价胜出
  const curveWins = await quoteDirectCurveVaultRoute({
    direction: 'open',
    amountInRaw: 100_000_000_000n,
    maxSlippageBps: 80,
    rpcClient: makeDirectRpc(75_800n * 10n ** 18n, 76_579n * 10n ** 18n),
  });
  assert.equal(curveWins.ok, true);
  assert.equal(curveWins.routerMode, 'direct');
  assert.equal(curveWins.executable, false);
  assert.equal(curveWins.routerAddress, null);
  assert.equal(curveWins.routerData, '0x');
  assert.equal(curveWins.directSubpath, 'curve_2hop');
  assert.equal(curveWins.expectedOutRaw, 76_579n * 10n ** 18n);

  // ERC-4626 deposit() 胜出
  const depositWins = await quoteDirectCurveVaultRoute({
    direction: 'open',
    amountInRaw: 100_000_000_000n,
    maxSlippageBps: 80,
    rpcClient: makeDirectRpc(77_100n * 10n ** 18n, 76_579n * 10n ** 18n),
  });
  assert.equal(depositWins.ok, true);
  assert.equal(depositWins.directSubpath, 'curve_plus_deposit');
  assert.equal(depositWins.expectedOutRaw, 77_100n * 10n ** 18n);

  // 平仓 2-hop
  const closeDirect = await quoteDirectCurveVaultRoute({
    direction: 'close',
    amountInRaw: 68_000n * 10n ** 18n,
    maxSlippageBps: 80,
    rpcClient: makeDirectRpc(0n, 0n),
  });
  assert.equal(closeDirect.ok, true);
  assert.equal(closeDirect.expectedOutRaw, 85_000_000_000n);
  assert.equal(closeDirect.routerData, '0x');
});

test('quoteBestFlashLoopRoute：并行三路比价选最优、单路超时/报错不拖垮其他路、支持 Gas 净产出排序', async () => {
  // 1) 三路均正常：Pendle 产出最高胜出，同时返回全部 3 个候选供前端展示
  const res1 = await quoteBestFlashLoopRoute({
    direction: 'close',
    amountInRaw: 100_000n * 10n ** 18n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    directQuote: async () => ({ expectedOutRaw: 118_000_000_000n, directSubpath: 'curve_2hop' }),
    fetchImpl: async url => {
      if (url.includes('paraswap.io/prices')) {
        return jsonResponse({
          priceRoute: {
            destAmount: '120500000000',
            gasCost: '700000',
            contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
          },
        });
      }
      if (url.includes('paraswap.io/transactions')) {
        return jsonResponse({ to: FLASH_LOOP_CONTRACTS.paraswapV62, value: '0', data: '0xe3ead59e00' });
      }
      return jsonResponse({
        tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: '0xa373cf1a00' },
        outputs: [{ token: APYX_CONTRACTS.usdc, amount: '126500000000' }],
      }, 201);
    },
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.candidates.length, 3);
  assert.equal(res1.selected?.routerMode, 'pendle');
  assert.equal(res1.selected?.expectedOutRaw, 126_500_000_000n);

  // 2) 故障隔离：ParaSwap 卡死超时、Pendle HTTP 500 -> Direct 仅作只读参考（executable=false），绝不被选为可执行路由
  const started = Date.now();
  const res2 = await quoteBestFlashLoopRoute({
    direction: 'open',
    amountInRaw: 10_000_000_000n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    timeoutMs: 120,
    directQuote: async () => ({ expectedOutRaw: 7_863n * 10n ** 18n, directSubpath: 'curve_2hop' }),
    fetchImpl: async (url, init) => {
      if (url.includes('paraswap.io')) {
        return await new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true });
        });
      }
      return new Response('server error', { status: 500 });
    },
  });
  assert.equal(res2.ok, false);
  assert.equal(res2.selected, null);
  assert.equal(res2.candidates.length, 3);
  assert.equal(res2.candidates.find(c => c.routerMode === 'direct')?.ok, true);
  assert.equal(res2.candidates.find(c => c.routerMode === 'direct')?.executable, false);
  assert.equal(res2.candidates.find(c => c.routerMode === 'paraswap')?.ok, false);
  assert.equal(res2.candidates.find(c => c.routerMode === 'pendle')?.ok, false);
  assert.ok(Date.now() - started < 1_500, '超时控制生效且未阻塞');

  // 3) 启用 Gas 折算时：高 Gas 环境下低耗 Gas 的 ParaSwap 净产出反超略高毛产出的 Pendle（且 Direct 仍不参与执行竞选）
  const res3 = await quoteBestFlashLoopRoute({
    direction: 'close',
    amountInRaw: 10_000n * 10n ** 18n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    gasPriceWei: 100_000_000_000n, // 100 gwei
    ethPriceUsd: 3_000, // 300k gas 差额 = $90
    directQuote: async () => ({ expectedOutRaw: 13_000_000_000n, directSubpath: 'curve_2hop', estimatedGas: 500_000n }),
    fetchImpl: async url => {
      if (url.includes('paraswap.io/prices')) {
        return jsonResponse({
          priceRoute: {
            destAmount: '12500000000',
            gasCost: '500000',
            contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
          },
        });
      }
      if (url.includes('paraswap.io/transactions')) {
        return jsonResponse({ to: FLASH_LOOP_CONTRACTS.paraswapV62, value: '0', data: '0xe3ead59e00' });
      }
      return jsonResponse({
        tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: '0xa373cf1a00', gas: '800000' },
        outputs: [{ token: APYX_CONTRACTS.usdc, amount: '12520000000' }],
      }, 201);
    },
  });
  assert.equal(res3.ok, true);
  assert.equal(res3.selected?.routerMode, 'paraswap');
  assert.ok(res3.selected!.netOutRaw > res3.candidates.find(c => c.routerMode === 'pendle')!.netOutRaw);
});

// ============================================================================
// 3. flash-loop-builder.ts：X-Flashbots-Signature 逐字节验真与多 Builder 防漏防夹
// ============================================================================

test('signFlashbotsBody / eip191PersonalSign：与 ethers.Wallet.signMessage 逐字节完全一致', async () => {
  const bodies = [
    JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendBundle', params: [{ txs: [SAMPLE_RAW_TX], blockNumber: '0x195725a' }] }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'eth_sendPrivateTransaction', params: [{ tx: SAMPLE_RAW_TX }] }),
    '{"hello":"你好世界-apyUSD-🚀"}',
  ];
  for (const pk of [TEST_IDENTITY_PK, TEST_IDENTITY_PK_2]) {
    const wallet = new Wallet(pk);
    for (const body of bodies) {
      const ours = signFlashbotsBody(body, pk);
      const expectedBodyHash = ethersId(body);
      const expectedSig = await wallet.signMessage(expectedBodyHash);
      assert.equal(ours.bodyHash, expectedBodyHash);
      assert.equal(ours.address, wallet.address.toLowerCase());
      assert.equal(ours.signature, expectedSig);
      assert.equal(ours.headerValue, `${wallet.address.toLowerCase()}:${expectedSig}`);
      // 再用 ethers.verifyMessage 验签还原地址
      const [hdrAddr, hdrSig] = ours.headerValue.split(':');
      assert.equal(verifyMessage(expectedBodyHash, hdrSig!).toLowerCase(), hdrAddr);
      assert.equal(eip191PersonalSign('plain-message', pk), await wallet.signMessage('plain-message'));
    }
  }
});

test('submitFlashLoopTransaction：bundle 并发扇出验签，全部失败绝不滑落公开内存池', async () => {
  const identityWallet = new Wallet(TEST_IDENTITY_PK);
  const captured: Array<{ url: string; method: string; blockNumber: string; sigValid: boolean }> = [];
  let fallbackCalls = 0;
  const spyFallbackRpc: RpcClient = {
    async request() {
      fallbackCalls += 1;
      throw new Error('不应在私有模式下调用公开 RPC！');
    },
    async batch() { return []; },
  };

  // 1) 2 个 Builder 成功（分别返回对象与字符串 bundleHash），1 个失败
  const okBundle = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'bundle',
    builderEndpoints: [...DEFAULT_FLASH_LOOP_BUILDERS],
    identityPrivateKey: TEST_IDENTITY_PK,
    fallbackRpc: spyFallbackRpc,
    fetchImpl: async (url, init) => {
      const rawBody = String(init.body);
      const headers = init.headers as Record<string, string>;
      const sigHeader = headers['X-Flashbots-Signature'] ?? '';
      const [addr, sig] = sigHeader.split(':');
      const recovered = verifyMessage(ethersId(rawBody), sig!).toLowerCase();
      const parsed = JSON.parse(rawBody) as { method: string; params: [{ blockNumber: string }] };
      captured.push({
        url,
        method: parsed.method,
        blockNumber: parsed.params[0].blockNumber,
        sigValid: recovered === identityWallet.address.toLowerCase() && addr === recovered,
      });
      if (url.includes('titanbuilder')) return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0xbundle_titan' });
      if (url.includes('flashbots')) return jsonResponse({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0xbundle_fb' } });
      return jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'simulation reverted' } });
    },
  });
  assert.equal(okBundle.ok, true);
  assert.equal(okBundle.acceptedCount, 2);
  assert.equal(okBundle.attemptedCount, 3);
  assert.equal(okBundle.hasUnknownOutcome, false);
  assert.equal(okBundle.allDeterministicRejected, false);
  assert.equal(fallbackCalls, 0);
  assert.equal(captured.length, 3);
  assert.ok(captured.every(c => c.method === 'eth_sendBundle' && c.blockNumber === '0x19575a8' && c.sigValid));
  assert.equal(okBundle.results.find(r => r.endpointLabel === 'rpc.titanbuilder.xyz')?.bundleHash, '0xbundle_titan');
  assert.equal(okBundle.results.find(r => r.endpointLabel === 'rpc.titanbuilder.xyz')?.disposition, 'accepted');
  assert.equal(okBundle.results.find(r => r.endpointLabel === 'relay.flashbots.net')?.bundleHash, '0xbundle_fb');
  assert.equal(okBundle.results.find(r => r.endpointLabel === 'rpc.beaverbuild.org')?.accepted, false);
  assert.equal(okBundle.results.find(r => r.endpointLabel === 'rpc.beaverbuild.org')?.disposition, 'rejected');

  // 2) 全部 Builder 返回 HTTP 503 -> disposition='unknown'、hasUnknownOutcome=true、allDeterministicRejected=false，且严禁滑落公开 RPC！
  const all503 = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'bundle',
    builderEndpoints: [...DEFAULT_FLASH_LOOP_BUILDERS],
    identityPrivateKey: TEST_IDENTITY_PK,
    fallbackRpc: spyFallbackRpc,
    fetchImpl: async () => new Response('down', { status: 503 }),
  });
  assert.equal(all503.ok, false);
  assert.equal(all503.acceptedCount, 0);
  assert.equal(all503.attemptedCount, 3);
  assert.equal(all503.hasUnknownOutcome, true);
  assert.equal(all503.allDeterministicRejected, false);
  assert.ok(all503.results.every(r => r.disposition === 'unknown'));
  assert.equal(fallbackCalls, 0, 'bundle 全败时绝不可滑落到公开 RPC');

  // 2b) 全部明确拒绝（JSON-RPC error + HTTP 400）-> allDeterministicRejected=true、hasUnknownOutcome=false
  const allRejected = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'bundle',
    builderEndpoints: ['https://rpc.titanbuilder.xyz', 'https://rpc.beaverbuild.org'],
    identityPrivateKey: TEST_IDENTITY_PK,
    fallbackRpc: spyFallbackRpc,
    fetchImpl: async url => url.includes('titanbuilder')
      ? jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'nonce too low' } })
      : jsonResponse({ error: { message: 'invalid bundle' } }, 400),
  });
  assert.equal(allRejected.ok, false);
  assert.equal(allRejected.hasUnknownOutcome, false);
  assert.equal(allRejected.allDeterministicRejected, true);
  assert.ok(allRejected.results.every(r => r.disposition === 'rejected'));

  // 2c) 混合结果：1 路明确拒绝 + 1 路超时/429 -> hasUnknownOutcome=true、allDeterministicRejected=false
  const mixedUnknown = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'bundle',
    builderEndpoints: ['https://rpc.titanbuilder.xyz', 'https://rpc.beaverbuild.org', 'https://relay.flashbots.net'],
    identityPrivateKey: TEST_IDENTITY_PK,
    timeoutMs: 60,
    fetchImpl: async (url, init) => {
      if (url.includes('titanbuilder')) {
        return jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'simulation reverted' } });
      }
      if (url.includes('beaverbuild')) {
        return new Response('rate limited', { status: 429 });
      }
      return await new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('timeout')), { once: true });
      });
    },
  });
  assert.equal(mixedUnknown.ok, false);
  assert.equal(mixedUnknown.hasUnknownOutcome, true);
  assert.equal(mixedUnknown.allDeterministicRejected, false);
  assert.equal(mixedUnknown.results.find(r => r.endpointLabel === 'rpc.titanbuilder.xyz')?.disposition, 'rejected');
  assert.equal(mixedUnknown.results.find(r => r.endpointLabel === 'rpc.beaverbuild.org')?.disposition, 'unknown');
  assert.equal(mixedUnknown.results.find(r => r.endpointLabel === 'relay.flashbots.net')?.disposition, 'unknown');

  // 2d) public_rpc 模式区分确定性 RpcError 与传输超时
  const pubRejected = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: {
      async request() { throw new RpcError(-32000, 'nonce too low', null); },
      async batch() { return []; },
    },
  });
  assert.equal(pubRejected.ok, false);
  assert.equal(pubRejected.allDeterministicRejected, true);
  assert.equal(pubRejected.hasUnknownOutcome, false);
  assert.equal(pubRejected.results[0]?.disposition, 'rejected');

  const pubUnknown = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: {
      async request() { throw new Error('RPC 请求超时'); },
      async batch() { return []; },
    },
  });
  assert.equal(pubUnknown.ok, false);
  assert.equal(pubUnknown.allDeterministicRejected, false);
  assert.equal(pubUnknown.hasUnknownOutcome, true);
  assert.equal(pubUnknown.notSent, false);
  assert.equal(pubUnknown.results[0]?.disposition, 'unknown');

  // 2e) 保守白名单校验（#31 P1-1）：-32603、already known、known transaction、context deadline exceeded、eof、connection reset、未知错误一律 unknown；
  // 仅典型确定性未入池拒绝（nonce too low / execution reverted / insufficient funds / -32602）判 rejected
  const uncertainCases: Array<{ code: number; message: string }> = [
    { code: -32603, message: 'internal error' },
    { code: -32603, message: 'execution reverted' },
    { code: -32000, message: 'already known' },
    { code: -32000, message: 'known transaction: 0xdeadbeef' },
    { code: -32000, message: 'context deadline exceeded' },
    { code: -32000, message: 'unexpected EOF' },
    { code: -32000, message: 'read tcp: connection reset by peer' },
    { code: -32000, message: 'unrecognized relay custom error' },
  ];
  for (const errCase of uncertainCases) {
    const r = await submitFlashLoopTransaction({
      rawTx: SAMPLE_RAW_TX,
      txHash: SAMPLE_TX_HASH,
      targetBlockNumber: 26_572_200,
      submitMode: 'bundle',
      builderEndpoints: ['https://rpc.titanbuilder.xyz'],
      identityPrivateKey: TEST_IDENTITY_PK,
      fetchImpl: async () => jsonResponse({ jsonrpc: '2.0', id: 1, error: errCase }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.notSent, false);
    assert.equal(r.hasUnknownOutcome, true, `应判为 unknown：${JSON.stringify(errCase)}`);
    assert.equal(r.allDeterministicRejected, false, `绝不可误判确定性拒绝：${JSON.stringify(errCase)}`);
    assert.equal(r.results[0]?.disposition, 'unknown');
  }

  const deterministicCases: Array<{ code: number; message: string }> = [
    { code: -32000, message: 'nonce too low' },
    { code: -32000, message: 'execution reverted: PriceOutOfBounds' },
    { code: -32000, message: 'insufficient funds for gas * price + value' },
    { code: -32000, message: 'replacement transaction underpriced' },
    { code: -32602, message: 'invalid params' },
  ];
  for (const errCase of deterministicCases) {
    const r = await submitFlashLoopTransaction({
      rawTx: SAMPLE_RAW_TX,
      txHash: SAMPLE_TX_HASH,
      targetBlockNumber: 26_572_200,
      submitMode: 'bundle',
      builderEndpoints: ['https://rpc.titanbuilder.xyz'],
      identityPrivateKey: TEST_IDENTITY_PK,
      fetchImpl: async () => jsonResponse({ jsonrpc: '2.0', id: 1, error: errCase }),
    });
    assert.equal(r.ok, false);
    assert.equal(r.notSent, false);
    assert.equal(r.hasUnknownOutcome, false);
    assert.equal(r.allDeterministicRejected, true, `应判为确定性拒绝：${JSON.stringify(errCase)}`);
    assert.equal(r.results[0]?.disposition, 'rejected');
  }

  // 2f) attemptedCount === 0（未发任何网络请求，如缺签名私钥或无可用 Builder）标 notSent=true 且可安全回滚 rejected
  const notSentNoKey = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'bundle',
    builderEndpoints: ['https://rpc.titanbuilder.xyz'],
  });
  assert.equal(notSentNoKey.ok, false);
  assert.equal(notSentNoKey.attemptedCount, 0);
  assert.equal(notSentNoKey.notSent, true);
  assert.equal(notSentNoKey.hasUnknownOutcome, false);
  assert.equal(notSentNoKey.allDeterministicRejected, true);

  const notSentNoBuilders = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'bundle',
    builderEndpoints: [],
    identityPrivateKey: TEST_IDENTITY_PK,
  });
  assert.equal(notSentNoBuilders.ok, false);
  assert.equal(notSentNoBuilders.attemptedCount, 0);
  assert.equal(notSentNoBuilders.notSent, true);
  assert.equal(notSentNoBuilders.hasUnknownOutcome, false);
  assert.equal(notSentNoBuilders.allDeterministicRejected, true);

  // 3) private_tx 模式：按 Builder 适配正确方法名，且全败同样绝不滑落公开 RPC
  const privateMethods = new Map<string, { method: string; params: unknown[] }>();
  const privRes = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'private_tx',
    builderEndpoints: ['https://rpc.titanbuilder.xyz', 'https://rpc.beaverbuild.org', 'https://relay.flashbots.net'],
    identityPrivateKey: TEST_IDENTITY_PK,
    fallbackRpc: spyFallbackRpc,
    fetchImpl: async (url, init) => {
      const parsed = JSON.parse(String(init.body)) as { method: string; params: unknown[] };
      privateMethods.set(new URL(url).hostname, parsed);
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: SAMPLE_TX_HASH });
    },
  });
  assert.equal(privRes.ok, true);
  assert.equal(privRes.acceptedCount, 3);
  assert.equal(privateMethods.get('rpc.titanbuilder.xyz')?.method, 'eth_sendPrivateTransaction');
  assert.deepEqual(privateMethods.get('rpc.titanbuilder.xyz')?.params, [{ tx: SAMPLE_RAW_TX }]);
  assert.equal(privateMethods.get('rpc.beaverbuild.org')?.method, 'eth_sendPrivateRawTransaction');
  assert.deepEqual(privateMethods.get('rpc.beaverbuild.org')?.params, [SAMPLE_RAW_TX]);
  assert.equal(privateMethods.get('relay.flashbots.net')?.method, 'eth_sendPrivateTransaction');
  assert.equal(fallbackCalls, 0);

  // 4) public_rpc 模式（仅显式选择）：走 fallbackRpc
  let publicSentRaw: string | null = null;
  const pubRpc: RpcClient = {
    async request(method: string, params: readonly unknown[]): Promise<unknown> {
      assert.equal(method, 'eth_sendRawTransaction');
      publicSentRaw = String(params[0]);
      return SAMPLE_TX_HASH;
    },
    async batch() { return []; },
  };
  const pubRes = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: pubRpc,
  });
  assert.equal(pubRes.ok, true);
  assert.equal(pubRes.acceptedCount, 1);
  assert.equal(publicSentRaw, SAMPLE_RAW_TX);

  // 5) cancelFlashLoopBundle 携带 replacementUuid 与签名
  let cancelMethod = '';
  const cancelRes = await cancelFlashLoopBundle({
    replacementUuid: 'uuid-test-1',
    builderEndpoints: ['https://rpc.titanbuilder.xyz'],
    identityPrivateKey: TEST_IDENTITY_PK,
    fetchImpl: async (_url, init) => {
      const parsed = JSON.parse(String(init.body)) as { method: string };
      cancelMethod = parsed.method;
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: true });
    },
  });
  assert.equal(cancelMethod, 'eth_cancelBundle');
  assert.equal(cancelRes[0]?.accepted, true);
});

// ============================================================================
// 4. flash-loop-watcher.ts：WebSocket newHeads 订阅、去重、断线退避重连与 HTTP 兜底
// ============================================================================

class FakeWebSocket implements WebSocketLike {
  static instances: FakeWebSocket[] = [];
  readyState = 0;
  readonly url: string;
  readonly sent: string[] = [];
  closed = false;
  readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  totalListenerCount(): number {
    let count = 0;
    for (const set of this.listeners.values()) count += set.size;
    return count;
  }

  emitOpen(): void {
    this.readyState = 1;
    for (const fn of [...(this.listeners.get('open') ?? [])]) fn({});
  }

  emitMessage(obj: unknown): void {
    const data = JSON.stringify(obj);
    for (const fn of [...(this.listeners.get('message') ?? [])]) fn({ data });
  }

  emitClose(code = 1006): void {
    this.readyState = 3;
    for (const fn of [...(this.listeners.get('close') ?? [])]) fn({ code });
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

test('createBlockHeadWatcher：WS newHeads 订阅去重、断线切 HTTP 兜底并退避重连、恢复后停兜底、stop 零泄漏', async () => {
  FakeWebSocket.instances = [];
  const blocks: Array<{ n: number; source: 'ws' | 'http' }> = [];
  const statuses: BlockHeadWatcherStatus[] = [];
  let httpHead = 1000;
  let httpPollCount = 0;

  const watcher = createBlockHeadWatcher({
    wsUrl: 'wss://eth-ws.example.com/ws',
    httpPollFallbackMs: 60,
    reconnectBackoffMs: [80, 160],
    heartbeatMs: 5_000,
    staleWsMs: 10_000,
    WebSocketImpl: FakeWebSocket,
    readLatestBlock: async () => {
      httpPollCount += 1;
      return httpHead;
    },
    onNewBlock: (n, _at, source) => {
      blocks.push({ n, source });
    },
    onStatusChange: s => statuses.push(s),
  });

  watcher.start();
  assert.equal(watcher.isRunning(), true);
  assert.equal(FakeWebSocket.instances.length, 1);

  const ws1 = FakeWebSocket.instances[0]!;
  ws1.emitOpen();
  assert.equal(ws1.sent.length, 1);
  const subReq = JSON.parse(ws1.sent[0]!) as { id: number; method: string; params: string[] };
  assert.equal(subReq.method, 'eth_subscribe');
  assert.deepEqual(subReq.params, ['newHeads']);

  // 订阅确认 + 推送块 1000、重复块 1000、过期块 999、新块 1001
  ws1.emitMessage({ jsonrpc: '2.0', id: subReq.id, result: '0xsub1' });
  ws1.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: { number: '0x3e8' } } }); // 1000
  ws1.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: { number: '0x3e8' } } }); // 重复
  ws1.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: { number: '0x3e7' } } }); // 更旧
  ws1.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: { number: '0x3e9' } } }); // 1001

  assert.deepEqual(blocks, [
    { n: 1000, source: 'ws' },
    { n: 1001, source: 'ws' },
  ]);
  assert.equal(httpPollCount, 0, 'WS 正常期间不触发 HTTP 兜底轮询');

  // 模拟断线 -> 立即摘除旧 WS 监听器、开启 HTTP 兜底抓到 1002，并在 80ms 后重连建立 ws2
  httpHead = 1002;
  ws1.emitClose(1006);
  assert.equal(ws1.totalListenerCount(), 0, '旧 WebSocket 监听器应彻底摘除');
  assert.equal(watcher.getStatus().fallbackPolling, true);

  await sleep(120);
  assert.ok(httpPollCount >= 1, '断线期间 HTTP 兜底已运行');
  assert.ok(blocks.some(b => b.n === 1002 && b.source === 'http'), 'HTTP 兜底补齐块 1002');
  assert.equal(FakeWebSocket.instances.length, 2, '退避重连已创建第 2 条 WebSocket');

  // ws2 建连并推送 1003 -> 暂停 HTTP 兜底轮询
  const ws2 = FakeWebSocket.instances[1]!;
  ws2.emitOpen();
  const subReq2 = JSON.parse(ws2.sent[0]!) as { id: number };
  ws2.emitMessage({ jsonrpc: '2.0', id: subReq2.id, result: '0xsub2' });
  ws2.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub2', result: { number: '0x3eb' } } }); // 1003

  assert.equal(watcher.getStatus().state, 'ws_connected');
  assert.equal(watcher.getStatus().fallbackPolling, false);
  const pollSnapshot = httpPollCount;
  await sleep(140);
  assert.equal(httpPollCount, pollSnapshot, 'WS 恢复推送新块后已暂停 HTTP 兜底');
  assert.equal(blocks[blocks.length - 1]?.n, 1003);
  assert.equal(blocks[blocks.length - 1]?.source, 'ws');

  // stop() 彻底清理 WebSocket、监听器与状态，不再接收后续事件
  watcher.stop();
  assert.equal(watcher.isRunning(), false);
  assert.equal(watcher.getStatus().state, 'stopped');
  assert.equal(ws2.closed, true);
  assert.equal(ws2.totalListenerCount(), 0, 'stop() 后监听器归零无泄漏');
  ws2.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub2', result: { number: '0x3ec' } } });
  assert.equal(blocks.length, 4);
  assert.ok(statuses.length >= 4);
});

test('createBlockHeadWatcher：空 wsUrl 直接跑纯 HTTP 轮询，非法公网 ws:// 直接拒接', async () => {
  assert.throws(() => createBlockHeadWatcher({
    wsUrl: 'ws://public.example.com:8546',
    readLatestBlock: async () => 1,
    onNewBlock: () => {},
  }), /无效的 WebSocket/);

  let head = 500;
  let aborted = false;
  const seen: number[] = [];
  const watcher = createBlockHeadWatcher({
    wsUrl: '',
    httpPollFallbackMs: 50,
    readLatestBlock: async signal => {
      signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
      return head++;
    },
    onNewBlock: n => { seen.push(n); },
  });
  watcher.start();
  await sleep(130);
  watcher.stop();
  assert.ok(seen.length >= 2 && seen[0] === 500 && seen[1] === 501);
  assert.equal(watcher.getStatus().state, 'stopped');
  // aborted 标志可能因同步完成未触发，验证 stop 不报错且不继续增长
  const countAtStop = seen.length;
  await sleep(80);
  assert.equal(seen.length, countAtStop);
  void aborted;
});

// ============================================================================
// 5. flash-loop-wallet.ts：0o600 原子落盘、冷热互斥、白名单交易签名与 Owner Calldata
// ============================================================================

const TEST_OWNER_ADDR = '0x3333333333333333333333333333333333333333';
const TEST_OP_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const TEST_OP_WALLET = new Wallet(TEST_OP_PK);
const TEST_OP_ADDR = TEST_OP_WALLET.address.toLowerCase();
const TEST_MOCK_RUNTIME_CODE = '0x600460005260206000f3';
const TEST_EXPECTED_CODE_HASH = computeRuntimeCodeHash(TEST_MOCK_RUNTIME_CODE);
const TEST_MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase();
const MORPHO_LOOP_ABI = [
  'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint16,uint256,uint256,uint256,bool)',
  'function getPositionState() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
  'function isRouterAllowed(address) view returns (bool)',
  'function setGuardConfig((uint256,uint256,uint16,uint256,uint256,uint256,bool))',
  'function setRouter(address,bool)',
  'function setMarket((address,address,address,address,uint256),(uint256,uint256,uint16,uint256,uint256,uint256,bool))',
  'function ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256)',
  'function ownerRepay(uint256,uint256)',
  'function ownerWithdrawCollateral(uint256,address)',
  'function withdrawToken(address,address,uint256)',
  'function rescueERC20(address,address)',
  'function withdrawETH(address,uint256)',
  'function setOperator(address)',
  'function transferOwnership(address)',
  'function acceptOwnership()',
  'function cancelOwnershipTransfer()',
  'function pause()',
  'function unpause()',
  'function emergencyPause()',
];

test('flash-loop-wallet：0o600 原子持久化、5 元组指纹、旧文件 fail-closed、冷热分权与跨模块钱包互斥', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-fl-wallet-'));
  try {
    // 1) 正常解析自动生成独立 flashbotsIdentityKey，且强制 5 元组指纹
    const parsed = parseFlashLoopWalletSetup({
      operatorPrivateKey: TEST_OP_PK,
      vaultAddress: TEST_VAULT,
      expectedOwner: TEST_OWNER_ADDR,
      expectedCodeHash: TEST_EXPECTED_CODE_HASH,
      marketId: TEST_MARKET_ID,
      rpcUrl: 'https://eth-mainnet.example.com/v2/secret',
      wsRpcUrl: 'wss://eth-ws.example.com/ws',
    }, ['0x4444444444444444444444444444444444444444']);
    assert.equal(parsed.operatorAddress, TEST_OP_ADDR);
    assert.equal(parsed.vaultAddress, TEST_VAULT);
    assert.equal(parsed.expectedOwner, TEST_OWNER_ADDR);
    assert.equal(parsed.expectedCodeHash, TEST_EXPECTED_CODE_HASH);
    assert.equal(parsed.marketId, TEST_MARKET_ID);
    assert.notEqual(flashLoopIdentityPrivateKey(parsed.wallet), TEST_OP_PK);

    writeFlashLoopWallet(dir, parsed.wallet);
    const loaded = readFlashLoopWallet(dir);
    assert.ok(loaded);
    assert.equal(flashLoopOperatorAddress(loaded), TEST_OP_ADDR);
    assert.equal(loaded.vaultAddress, TEST_VAULT);
    assert.equal(loaded.expectedCodeHash, TEST_EXPECTED_CODE_HASH);
    assert.equal(loaded.wsRpcUrl, 'wss://eth-ws.example.com/ws');

    // 2) RPC 更新字段解析
    const rpcUpdate = parseFlashLoopWalletRpc({ rpcUrl: 'https://rpc.example.com', wsRpcUrl: '' });
    assert.equal(rpcUpdate.hasRpcUrl, true);
    assert.equal(rpcUpdate.rpcUrl, 'https://rpc.example.com');
    assert.equal(rpcUpdate.hasWsRpcUrl, true);
    assert.equal(rpcUpdate.wsRpcUrl, undefined);

    // 3) 缺少 expectedCodeHash / expectedOwner、冷热分权与跨模块互斥拦截
    assert.throws(
      () => parseFlashLoopWalletSetup({ operatorPrivateKey: TEST_OP_PK, vaultAddress: TEST_VAULT, expectedOwner: TEST_OWNER_ADDR }, []),
      /expectedCodeHash/,
    );
    assert.throws(
      () => parseFlashLoopWalletSetup({ operatorPrivateKey: TEST_OP_PK, vaultAddress: TEST_OP_ADDR, expectedOwner: TEST_OWNER_ADDR, expectedCodeHash: TEST_EXPECTED_CODE_HASH }, []),
      /不能与 Vault 金库地址相同/,
    );
    assert.throws(
      () => parseFlashLoopWalletSetup({ operatorPrivateKey: TEST_OP_PK, vaultAddress: TEST_VAULT, expectedOwner: TEST_OP_ADDR, expectedCodeHash: TEST_EXPECTED_CODE_HASH }, []),
      /Owner 冷钱包地址不能与 Operator/,
    );
    assert.throws(
      () => parseFlashLoopWalletSetup({ operatorPrivateKey: TEST_OP_PK, vaultAddress: TEST_VAULT, expectedOwner: TEST_OWNER_ADDR, expectedCodeHash: TEST_EXPECTED_CODE_HASH }, [TEST_OP_ADDR]),
      /已被本平台其他模块/,
    );
    assert.throws(
      () => parseFlashLoopWalletSetup({ operatorPrivateKey: TEST_OP_PK, vaultAddress: TEST_VAULT, expectedOwner: TEST_OWNER_ADDR, expectedCodeHash: TEST_EXPECTED_CODE_HASH }, [TEST_VAULT]),
      /地址冲突/,
    );

    // 4) 旧版无指纹钱包文件严格 fail-closed 提示重新绑定，且不删除磁盘旧文件（保留回滚能力）
    writeFileSync(join(dir, 'apyx-flash-loop-wallet.json'), JSON.stringify({
      operatorPrivateKey: TEST_OP_PK,
      vaultAddress: TEST_VAULT,
      expectedOwner: TEST_OWNER_ADDR,
    }), 'utf8');
    assert.throws(() => readFlashLoopWallet(dir), /旧版循环贷金库配置/);
    assert.ok(readFileSync(join(dir, 'apyx-flash-loop-wallet.json'), 'utf8').includes(TEST_VAULT));

    // 5) 损坏钱包文件抛出不含私钥的安全错
    writeFileSync(join(dir, 'apyx-flash-loop-wallet.json'), `{"operatorPrivateKey":"${TEST_OP_PK}"`, 'utf8');
    assert.throws(() => readFlashLoopWallet(dir), err => {
      const msg = err instanceof Error ? err.message : String(err);
      return msg.includes('不是有效的 JSON') && !msg.includes(TEST_OP_PK.slice(2));
    });

    removeFlashLoopWallet(dir);
    assert.equal(readFlashLoopWallet(dir), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readFlashLoopOnchainState：两批同块锁定、{ from: operator } 隐私读取、expectedCodeHash 指纹与路由白名单核验', async () => {
  const iface = new Interface(MORPHO_LOOP_ABI);
  const coder = AbiCoder.defaultAbiCoder();
  const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  const encodedVaultState = iface.encodeFunctionResult('getState', [
    TEST_OWNER_ADDR,
    '0x0000000000000000000000000000000000000000',
    TEST_OP_ADDR,
    false,
    APYX_CONTRACTS.morphoBlue,
    TEST_MARKET_ID,
    APYX_CONTRACTS.usdc,
    APYX_CONTRACTS.apyUsd,
    6,
    18,
    APYX_MORPHO_MARKET_PARAMS.lltv,
    g.maxBuyPrice,
    g.minSellPrice,
    g.maxLtvBps,
    g.maxTotalDebt,
    g.maxEquityPerTx,
    g.maxEquityTopUpPerTx,
    g.allowOperatorDeLoop,
  ]);
  const encodedPositionState = iface.encodeFunctionResult('getPositionState', [
    5_000n * 10n ** 18n,
    4_000_000_000_000_000n,
    4_000_000_000n,
    1_305_000_000_000_000_000_000_000n,
    6130n,
    14029n,
    2_500_000_000n,
    0n,
    919_190_000_000n,
  ]);
  const mcResult = coder.encode(
    ['tuple(bool success,bytes returnData)[]'],
    [[
      { success: true, returnData: coder.encode(['uint256'], [1_000_000_000_000_000_000n]) },
      { success: true, returnData: coder.encode(['uint256'], [0n]) },
      { success: true, returnData: coder.encode(['uint256'], [0n]) },
      { success: true, returnData: coder.encode(['uint256'], [1_470_000_000_000_000_000n]) },
      { success: true, returnData: coder.encode(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [1n, 88_746_600n, 1_765_000_000n, 1_765_000_000n, 1n]) },
    ]],
  );

  function makeStateRpc(chainHex: string, codeHex: string, opts: { unauth?: boolean; paraswapOk?: boolean; pendleOk?: boolean } = {}): RpcClient {
    const seenFroms: string[] = [];
    return {
      async request() { throw new Error('unused'); },
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: chainHex };
          if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x1957500', timestamp: '0x69345000', baseFeePerGas: '0x3b9aca00' } };
          if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x5' };
          if (c.method === 'eth_getCode') return { ok: true, result: codeHex };
          if (c.method === 'eth_call') {
            const callObj = c.params[0] as { from?: string; to: string; data: string };
            const to = callObj.to.toLowerCase();
            const data = callObj.data.toLowerCase();
            if (to === APYX_CONTRACTS.multicall3.toLowerCase() && data.startsWith(ABI_SELECTORS.aggregate3)) {
              return { ok: true, result: mcResult };
            }
            seenFroms.push((callObj.from ?? '').toLowerCase());
            if (opts.unauth || callObj.from?.toLowerCase() !== TEST_OP_ADDR) {
              return { ok: false, error: new RpcError(3, 'execution reverted: NotAuthorized', MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR) };
            }
            if (data === encodeGetStateCall()) return { ok: true, result: encodedVaultState };
            if (data === encodeGetPositionStateCall()) return { ok: true, result: encodedPositionState };
            if (data === encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.paraswapV62)) {
              return { ok: true, result: coder.encode(['bool'], [opts.paraswapOk ?? true]) };
            }
            if (data === encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.pendleV4)) {
              return { ok: true, result: coder.encode(['bool'], [opts.pendleOk ?? false]) };
            }
          }
          return { ok: false, error: new RpcError(-32601, 'unknown', null) };
        });
      },
    };
  }

  const okState = await readFlashLoopOnchainState(makeStateRpc('0x1', TEST_MOCK_RUNTIME_CODE), TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, TEST_MARKET_ID);
  assert.equal(okState.codeVerified, true);
  assert.equal(okState.codeHashMismatch, false);
  assert.equal(okState.codeMissing, false);
  assert.equal(okState.stateReadUnauthorized, false);
  assert.equal(okState.marketMatches, true);
  assert.equal(okState.operatorMatches, true);
  assert.equal(okState.ownerSeparationOk, true);
  assert.equal(okState.paraswapAllowed, true);
  assert.equal(okState.pendleAllowed, false);
  assert.equal(okState.vaultState?.maxLtvBps, 6800);
  assert.equal(okState.positionState?.debt, 4_000_000_000n);
  assert.equal(okState.positionState?.morphoAvailableLoan, 919_190_000_000n);

  // Operator 撤权触发 NotAuthorized -> stateReadUnauthorized=true
  const unauthState = await readFlashLoopOnchainState(
    makeStateRpc('0x1', TEST_MOCK_RUNTIME_CODE, { unauth: true }),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    TEST_MARKET_ID,
  );
  assert.equal(unauthState.codeVerified, true);
  assert.equal(unauthState.stateReadUnauthorized, true);
  assert.equal(unauthState.vaultState, null);

  // 字节码被篡改时标记 codeHashMismatch=true
  const badCode = await readFlashLoopOnchainState(makeStateRpc('0x1', '0x6001600055'), TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, TEST_MARKET_ID);
  assert.equal(badCode.codeVerified, false);
  assert.equal(badCode.codeHashMismatch, true);

  // 空代码标记 codeMissing=true
  const emptyCode = await readFlashLoopOnchainState(makeStateRpc('0x1', '0x'), TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, TEST_MARKET_ID);
  assert.equal(emptyCode.codeVerified, false);
  assert.equal(emptyCode.codeMissing, true);

  // 非以太坊主网拒绝采信
  await assert.rejects(() => readFlashLoopOnchainState(makeStateRpc('0x2105', TEST_MOCK_RUNTIME_CODE), TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, TEST_MARKET_ID), /并非以太坊主网/);
});

test('planFlashLoopOperatorTx / signFlashLoopOperatorTx：签名前指纹核验、预模拟拦截、签名对照 ethers、严锁白名单防篡改', async () => {
  function makeExecRpc(opts: { simRevert?: boolean; baseFeeHex?: string; codeHex?: string } = {}): RpcClient {
    return {
      async request() { throw new Error('unused'); },
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
          if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x1957500', baseFeePerGas: opts.baseFeeHex ?? '0x2540be400' } };
          if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x7' };
          if (c.method === 'eth_getBalance') return { ok: true, result: '0xde0b6b3a7640000' };
          if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x77359400' };
          if (c.method === 'eth_getCode') return { ok: true, result: opts.codeHex ?? TEST_MOCK_RUNTIME_CODE };
          if (c.method === 'eth_estimateGas') return { ok: true, result: '0xc3500' };
          if (c.method === 'eth_call') {
            if (opts.simRevert) return { ok: false, error: new RpcError(3, 'execution reverted: PriceOutOfBounds', null) };
            return { ok: true, result: '0x' };
          }
          return { ok: false, error: new RpcError(-32601, 'unknown', null) };
        });
      },
    };
  }

  const loopParams = {
    equityLoan: 2_000_000_000n,
    flashAmountLoan: 4_800_000_000n,
    minColOut: 5_500n * 10n ** 18n,
    router: FLASH_LOOP_CONTRACTS.paraswapV62,
    routerData: '0xe3ead59e11223344' as const,
    deadlineBlock: 26_572_034n,
  };

  // 0) 字节码指纹不匹配在签名前即拒签
  await assert.rejects(
    () => planFlashLoopOperatorTx(makeExecRpc({ codeHex: '0x6099' }), TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, { kind: 'execute_flash_loop', params: loopParams }),
    /expectedCodeHash 不一致/,
  );

  // 1) 预模拟回滚在签名前即被拦截
  await assert.rejects(
    () => planFlashLoopOperatorTx(makeExecRpc({ simRevert: true }), TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, { kind: 'execute_flash_loop', params: loopParams }),
    /链上预模拟回滚/,
  );

  // 2) 正常规划并签名，用 ethers.Transaction 完整验签
  const plan = await planFlashLoopOperatorTx(
    makeExecRpc(),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_flash_loop', params: loopParams },
    { maxGasGwei: 80, priorityFeeGwei: 3 },
  );
  const signed = signFlashLoopOperatorTx(plan, TEST_OP_PK);
  const parsedTx = Transaction.from(signed.raw);
  assert.equal(parsedTx.hash, signed.hash);
  assert.equal(parsedTx.chainId, 1n);
  assert.equal(parsedTx.from?.toLowerCase(), TEST_OP_ADDR);
  assert.equal(parsedTx.to?.toLowerCase(), TEST_VAULT);
  assert.equal(parsedTx.value, 0n);
  assert.equal(parsedTx.data.toLowerCase(), encodeExecuteFlashLoopCall(loopParams));

  // 3) 篡改 calldata 为 withdrawToken / 篡改 to / 篡改 value 全部被白名单硬锁拦截
  assert.throws(
    () => signFlashLoopOperatorTx({
      ...plan,
      tx: { ...plan.tx, data: encodeWithdrawTokenCall(APYX_CONTRACTS.usdc, TEST_OP_ADDR, 1_000_000n) },
    }, TEST_OP_PK),
    /仅允许调用 executeFlashLoop/,
  );
  assert.throws(
    () => signFlashLoopOperatorTx({ ...plan, tx: { ...plan.tx, to: APYX_CONTRACTS.usdc } }, TEST_OP_PK),
    /目标合约必须严格等于/,
  );
  assert.throws(
    () => signFlashLoopOperatorTx({ ...plan, tx: { ...plan.tx, value: 1n } }, TEST_OP_PK),
    /value 必须为 0/,
  );
  assert.throws(
    () => signFlashLoopOperatorTx(plan, TEST_IDENTITY_PK),
    /签名私钥与计划 Operator 地址不一致/,
  );
});

test('buildFlashLoopOwnerCalldata：全部 MorphoLoopVault 冷钱包管理/逃生 calldata 与 ethers.Interface 逐字节一致，并拒绝已废弃动作', () => {
  const iface = new Interface(MORPHO_LOOP_ABI);
  const erc20Iface = new Interface(['function transfer(address to, uint256 value) returns (bool)']);
  const ctx = { vaultAddress: TEST_VAULT, operatorAddress: TEST_OP_ADDR };

  // 已移除的公开部署与协议解锁动作必须拒绝
  for (const removed of ['deploy', 'setRouterEnabled', 'ownerStartUnlock', 'ownerClaimUnlock']) {
    assert.throws(() => buildFlashLoopOwnerCalldata({ action: removed }, ctx), /不支持/);
  }

  // depositUsdc
  const deposit = buildFlashLoopOwnerCalldata({ action: 'depositUsdc', amount: '2500.5' }, ctx);
  assert.equal(deposit.to, APYX_CONTRACTS.usdc.toLowerCase());
  assert.equal(deposit.data, erc20Iface.encodeFunctionData('transfer', [TEST_VAULT, 2_500_500_000n]).toLowerCase());

  // setRouter
  const routerToggle = buildFlashLoopOwnerCalldata({ action: 'setRouter', router: FLASH_LOOP_CONTRACTS.pendleV4, allowed: true }, ctx);
  assert.equal(routerToggle.data, iface.encodeFunctionData('setRouter', [FLASH_LOOP_CONTRACTS.pendleV4, true]).toLowerCase());

  // ownerDeLoop
  const deLoop = buildFlashLoopOwnerCalldata({
    action: 'ownerDeLoop',
    repayShares: '123456',
    withdrawCollateral: '500000000000000000000',
    minLoanOut: '600000000',
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: '0xa373cf1a00',
    deadlineBlock: '26572999',
  }, ctx);
  assert.equal(
    deLoop.data,
    iface.encodeFunctionData('ownerDeLoop', [123456n, 500n * 10n ** 18n, 600_000_000n, FLASH_LOOP_CONTRACTS.pendleV4, '0xa373cf1a00', 26_572_999n]).toLowerCase(),
  );
  assert.ok(deLoop.warnings.some(w => w.includes('绕过')));

  // ownerRepay & ownerWithdrawCollateral
  const repay = buildFlashLoopOwnerCalldata({ action: 'ownerRepay', assets: '1000000000' }, ctx);
  assert.equal(repay.data, iface.encodeFunctionData('ownerRepay', [1_000_000_000n, 0n]).toLowerCase());
  const wCol = buildFlashLoopOwnerCalldata({ action: 'ownerWithdrawCollateral', amount: '12.5', to: TEST_OWNER_ADDR }, ctx);
  assert.equal(wCol.data, iface.encodeFunctionData('ownerWithdrawCollateral', [12_500_000_000_000_000_000n, TEST_OWNER_ADDR]).toLowerCase());

  // withdrawToken / rescueERC20 / withdrawETH / Ownable2Step / pause
  const wTok = buildFlashLoopOwnerCalldata({ action: 'withdrawToken', tokenAddress: APYX_CONTRACTS.apyUsd, amount: '5.25', to: TEST_OWNER_ADDR }, ctx);
  assert.equal(wTok.data, iface.encodeFunctionData('withdrawToken', [APYX_CONTRACTS.apyUsd, TEST_OWNER_ADDR, 5_250_000_000_000_000_000n]).toLowerCase());
  const rescue = buildFlashLoopOwnerCalldata({ action: 'rescueERC20', tokenAddress: APYX_CONTRACTS.apxUsd, to: TEST_OWNER_ADDR }, ctx);
  assert.equal(rescue.data, iface.encodeFunctionData('rescueERC20', [APYX_CONTRACTS.apxUsd, TEST_OWNER_ADDR]).toLowerCase());
  const wEth = buildFlashLoopOwnerCalldata({ action: 'withdrawETH', amountEth: '0.1', to: TEST_OWNER_ADDR }, ctx);
  assert.equal(wEth.data, iface.encodeFunctionData('withdrawETH', [TEST_OWNER_ADDR, 100_000_000_000_000_000n]).toLowerCase());
  const xfer = buildFlashLoopOwnerCalldata({ action: 'transferOwnership', newOwner: TEST_OWNER_ADDR }, ctx);
  assert.equal(xfer.data, iface.encodeFunctionData('transferOwnership', [TEST_OWNER_ADDR]).toLowerCase());
  assert.equal(buildFlashLoopOwnerCalldata({ action: 'acceptOwnership' }, ctx).data, iface.encodeFunctionData('acceptOwnership').toLowerCase());
  assert.equal(buildFlashLoopOwnerCalldata({ action: 'cancelOwnershipTransfer' }, ctx).data, iface.encodeFunctionData('cancelOwnershipTransfer').toLowerCase());
  assert.equal(buildFlashLoopOwnerCalldata({ action: 'pause' }, ctx).data, iface.encodeFunctionData('pause').toLowerCase());
  assert.equal(buildFlashLoopOwnerCalldata({ action: 'unpause' }, ctx).data, iface.encodeFunctionData('unpause').toLowerCase());
  assert.equal(buildFlashLoopOwnerCalldata({ action: 'emergencyPause' }, ctx).data, iface.encodeFunctionData('emergencyPause').toLowerCase());
});

test('L206 静态门禁：所有 flash-loop 源码禁止直接调用 AbortSignal.any', () => {
  const root = process.cwd();
  const files = [
    'src/apyx/flash-loop-codec.ts',
    'src/apyx/flash-loop-types.ts',
    'src/apyx/flash-loop-router.ts',
    'src/apyx/flash-loop-builder.ts',
    'src/apyx/flash-loop-watcher.ts',
    'src/apyx/flash-loop-wallet.ts',
    'src/apyx/flash-loop-engine.ts',
    'src/apyx/flash-loop-store.ts',
  ];
  for (const rel of files) {
    const content = readFileSync(join(root, rel), 'utf8');
    assert.equal(/\bAbortSignal\.any\s*\(/.test(content), false, `${rel} 严禁调用 AbortSignal.any（须用 anySignal）`);
  }
});
