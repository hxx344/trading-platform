// Apyx apyUSD 单块循环贷低延迟基础设施单元测试（R3，零联网离线验证，含 ethers 逐字节对照与 L206/L208 边界检查）。
import assert from 'node:assert/strict';
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AbiCoder, id as ethersId, Interface, Transaction, verifyMessage, Wallet } from 'ethers';
import { ContractError } from '../src/contracts.ts';
import type { RpcCall, RpcClient, RpcOutcome } from '../src/mev/rpc.ts';
import { RpcError, RpcTransportError } from '../src/mev/rpc.ts';
import { FailoverBroadcastError } from '../src/apyx/wallet.ts';
import { selector } from '../src/mev/codec.ts';
import { ABI_SELECTORS, encodeAdaptiveCurveRateAtTarget } from '../src/apyx/abi.ts';
import { readDependencies } from './architecture-graph.ts';
import { APYX_CONTRACTS, CURVE_TOKEN_EXCHANGE_TOPIC } from '../src/apyx/contracts.ts';
import {
  APYX_MORPHO_APY_APX_MARKET_PARAMS,
  APYX_MORPHO_MARKET_PARAMS,
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_NOT_AUTHORIZED_SELECTOR,
  MORPHO_LOOP_UINT256_MAX,
  computeRuntimeCodeHash,
  encodeCurveRouterNgExchangeCall,
  encodeExecuteFlashLoopCall,
  encodeGetPositionStateCall,
  encodeGetStateCall,
  encodeIsRouterAllowedCall,
  encodeOperatorRepayCall,
  encodePoolSwapAdapterSwapCall,
  encodeWithdrawTokenCall,
} from '../src/apyx/flash-loop-codec.ts';
import {
  DEFAULT_EMERGENCY_MAX_GAS_GWEI,
  MAX_FLASH_LOOP_EMERGENCY_DELOOP_FEE_WEI,
  MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI,
  buildFlashLoopOwnerCalldata,
  createFailoverFlashLoopRpc,
  flashLoopIdentityPrivateKey,
  flashLoopOperatorAddress,
  parseFlashLoopWalletRpc,
  parseFlashLoopWalletSetup,
  planFlashLoopOperatorTx,
  planFlashLoopSelfCancelTx,
  readFlashLoopOnchainState,
  readFlashLoopWallet,
  removeFlashLoopWallet,
  resolveFlashLoopRpcUrls,
  signFlashLoopOperatorTx,
  signFlashLoopSelfCancelTx,
  writeFlashLoopWallet,
} from '../src/apyx/flash-loop-wallet.ts';
import {
  computeApyUsdHedgeQty,
  computeBuyPrice1e8,
  computeLadderRungMaxDebtRaw,
  computeRealAnchorLtvCapBps,
  computeSellPrice1e8,
  DEFAULT_FLASH_LOOP_BUILDERS,
  DEFAULT_FLASH_LOOP_CONFIG,
  findFlashLoopMarketById,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DISCOUNT_LADDER_PRESETS,
  FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS,
  getDefaultFlashLoopConfigForMarket,
  getFlashLoopMarket,
  parsePersistedFlashLoopConfig,
  planFlashLoopSizing,
  resolveFlashLoopEntryPolicy,
  sanitizeFlashLoopError,
  validateFlashLoopConfig,
  validBuilderUrl,
  validWsRpcUrl,
} from '../src/apyx/flash-loop-types.ts';
import {
  borrowRatePerSecondToApyPct,
  computeApyFullNavMetrics,
  computeDynamicFeePlan,
  computeDynamicMinOutRaw,
  computePostTradeUtilizationBps,
  computeProjectedLtvBps,
  computeProjectedLtvPct,
  curveNgDynamicFee,
  curveStableSwapGetD,
  curveStableSwapGetDy,
  curveStableSwapGetY,
  estimateAccruedMorphoDebt,
  estimateFlashLoopOpenNetEv,
  estimatePostTradeBorrowApyPct,
  maxBorrowForUtilizationBps,
  planDeLeverageToTargetLtv,
  quoteLocalApyPath,
  solveOptimalFlashLoopSize,
  verifyQuotePostLtvAndDiscount,
  type CurveNgPoolState,
  type LocalCurveApyPoolBundle,
} from '../src/apyx/flash-loop-math.ts';
import {
  CURVE_ROUTER_NG_ROUTER,
  PARASWAP_V62_ROUTER,
  PENDLE_ALLOWED_SY_ADDRESSES,
  PENDLE_OFFICIAL_SWAP_ADDRESSES,
  PENDLE_V4_ROUTER,
  quoteBestFlashLoopRoute,
  quoteCurveRouterNgRoute,
  quoteDirectCurveVaultRoute,
  quoteParaswapV62Route,
  quotePendleV4Route,
  quotePoolSwapAdapterRoute,
  verifyFlashLoopRouterCalldata,
} from '../src/apyx/flash-loop-router.ts';
import {
  cancelFlashLoopBundle,
  eip191PersonalSign,
  signFlashbotsBody,
  submitFlashLoopTransaction,
} from '../src/apyx/flash-loop-builder.ts';
import {
  buildMevShareBackrunPayload,
  createMevShareStream,
  parseMevShareHintPayload,
  submitMevShareBackrunBundle,
  type MevShareHintEvent,
} from '../src/apyx/mev-share.ts';
import {
  createBlockHeadWatcher,
  decodeCurveSwapWsLog,
  type BlockHeadInfo,
  type BlockHeadWatcherStatus,
  type CurveSwapLogEvent,
} from '../src/apyx/flash-loop-watcher.ts';
import {
  encodeTestParaswapSwapData as encodeBaseParaswapSwapData,
  encodeTestPendleSwapData,
  FakeWatcherWebSocket as FakeWebSocket,
  jsonResponse,
  PARASWAP_TEST_IFACE,
  PENDLE_TEST_IFACE,
  TEST_OFFICIAL_PENDLE_SWAP,
} from './helpers/apyx-fixtures.ts';

const TEST_IDENTITY_PK = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const TEST_IDENTITY_PK_2 = '0x1111111111111111111111111111111111111111111111111111111111111111';
const TEST_VAULT = '0x1111111111111111111111111111111111111111';
const TEST_OPERATOR = '0x2222222222222222222222222222222222222222';
const SAMPLE_RAW_TX = '0x02f86b01808459682f008459682f008252089411111111111111111111111111111111111111118080c080a01111111111111111111111111111111111111111111111111111111111111111a02222222222222222222222222222222222222222222222222222222222222222';
const SAMPLE_TX_HASH = '0x' + 'ab'.repeat(32);

// ============================================================================
// 1. flash-loop-types.ts：配置校验、URL/错误脱敏、防陈旧 CR LTV 与动态缩量
// ============================================================================

test('validateFlashLoopConfig：默认配置合法，且严守全部硬边界与跨字段约束', () => {
  const valid = validateFlashLoopConfig(DEFAULT_FLASH_LOOP_CONFIG);
  assert.equal(valid.enabled, false);
  assert.equal(valid.minDiscountPct, 8);
  assert.equal(valid.targetExitCrRatioPct, 97.5);
  assert.equal(valid.targetSafeLtvPct, 65);
  assert.equal(valid.emergencyDeLoopLtvPct, 78);
  assert.equal(valid.submitMode, 'bundle');
  assert.equal(valid.routerPreference, 'auto');
  assert.deepEqual(valid.builderEndpoints, [...DEFAULT_FLASH_LOOP_BUILDERS]);

  // 未知字段拒绝（含已从策略配置剥离的 wsRpcUrl，防止 API Key 落入 SQLite 与 HTTP 响应）
  assert.equal('wsRpcUrl' in DEFAULT_FLASH_LOOP_CONFIG, false);
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, extra: 1 }), /未知配置字段/);
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, wsRpcUrl: 'wss://eth.example.com/key' }), /未知配置字段/);
  // 折价越界拒绝（apyusd-usdc 严守 4% 下限；apyusd-apxusd 零 STRC 池下探至 3%）：阶梯首档与旧形态合成档同一规则
  type Rung = (typeof DEFAULT_FLASH_LOOP_CONFIG)['discountLadder'][number];
  const withRung0 = (base: typeof DEFAULT_FLASH_LOOP_CONFIG, patch: Partial<Rung>) => ({
    ...base,
    discountLadder: [{ ...base.discountLadder[0]!, ...patch }],
  });
  const legacyShape = { ...DEFAULT_FLASH_LOOP_CONFIG, discountLadderEnabled: false, discountLadder: [] };
  assert.throws(() => validateFlashLoopConfig(withRung0(DEFAULT_FLASH_LOOP_CONFIG, { minDiscountPct: 3.9 })), /最低折价/);
  assert.throws(() => validateFlashLoopConfig(withRung0(DEFAULT_FLASH_LOOP_CONFIG, { minDiscountPct: 3.5 })), /最低折价/);
  assert.throws(() => validateFlashLoopConfig(withRung0(DEFAULT_FLASH_LOOP_CONFIG, { minDiscountPct: 40.1 })), /最低折价/);
  assert.throws(() => validateFlashLoopConfig({ ...legacyShape, minDiscountPct: 3.9 }), /最低折价/);
  assert.throws(() => validateFlashLoopConfig({ ...legacyShape, minDiscountPct: 40.1 }), /最低折价/);
  const apxMarketDefault = validateFlashLoopConfig(getDefaultFlashLoopConfigForMarket('apyusd-apxusd'));
  assert.equal(apxMarketDefault.marketKey, 'apyusd-apxusd');
  assert.equal(apxMarketDefault.minDiscountPct, 3.5);
  assert.deepEqual(apxMarketDefault.discountLadder, [{ minDiscountPct: 3.5, maxDebtSharePct: 100, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 }]);
  assert.equal(apxMarketDefault.targetExitCrRatioPct, 98.5);
  assert.equal(apxMarketDefault.enableBinanceHedge, false);
  assert.equal(
    validateFlashLoopConfig(withRung0(apxMarketDefault, { minDiscountPct: 3.0 })).minDiscountPct,
    3,
  );
  assert.throws(
    () => validateFlashLoopConfig(withRung0(apxMarketDefault, { minDiscountPct: 2.9 })),
    /最低折价/,
  );
  // 退出比率必须严格高于首档开仓上限 (100 - 首档折价)
  assert.throws(
    () => validateFlashLoopConfig({ ...withRung0(DEFAULT_FLASH_LOOP_CONFIG, { minDiscountPct: 10 }), targetExitCrRatioPct: 90 }),
    /严格高于首档最高开仓比率/,
  );
  // emergencyDeLoopLtvPct 须 >= 各档目标 LTV 最大值 + 3 且 <= 83
  assert.throws(
    () => validateFlashLoopConfig({ ...withRung0(DEFAULT_FLASH_LOOP_CONFIG, { targetSafeLtvPct: 70 }), emergencyDeLoopLtvPct: 72.9 }),
    /紧急减仓/,
  );
  assert.throws(
    () => validateFlashLoopConfig({ ...withRung0(DEFAULT_FLASH_LOOP_CONFIG, { targetSafeLtvPct: 78 }), emergencyDeLoopLtvPct: 83.1 }),
    /紧急减仓/,
  );
  // 阶梯开启且非空时基础三项不参与校验：即使基础项越界也以阶梯为准
  const ignoredBase = validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, minDiscountPct: 3.9, targetSafeLtvPct: 80, offHoursMaxSafeLtvPct: 79 });
  assert.equal(ignoredBase.minDiscountPct, 8);
  assert.equal(ignoredBase.targetSafeLtvPct, 65);
  assert.equal(ignoredBase.offHoursMaxSafeLtvPct, 58);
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

  // 配置默认值与放宽区间（含遗留 exitMaxBorrowApyPct 持久化兼容）
  assert.equal(valid.maxDiscountPct, 22);
  assert.equal(valid.crDropStepPct, 10);
  assert.equal(valid.minCappedCr, 0.2);
  assert.equal(valid.offHoursMaxSafeLtvPct, 58);
  assert.equal(valid.hedgeMaxSpreadBps, 250);
  assert.equal(valid.maxStrcDropPct, 12);
  assert.equal(valid.marketKey, 'apyusd-usdc');
  assert.equal(valid.mevShareEnabled, false);
  assert.equal(valid.dynamicPriorityFee, true);
  assert.equal(valid.maxBribeEth, 0);
  assert.deepEqual(valid.rpcUrls, []);
  assert.ok(DEFAULT_FLASH_LOOP_BUILDERS.length >= 5, '默认 Builder 覆盖扩充至 >=5 家');

  // routerPreference 扩展支持 curve_ng 与 adapter；marketKey 支持 apyusd-apxusd 零 STRC 风险池
  assert.equal(validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, routerPreference: 'curve_ng' }).routerPreference, 'curve_ng');
  assert.equal(validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, routerPreference: 'adapter' }).routerPreference, 'adapter');
  assert.equal(validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, marketKey: 'apyusd-apxusd' }).marketKey, 'apyusd-apxusd');
  assert.equal(getFlashLoopMarket('apyusd-usdc').requiresStrcHedge, true);
  assert.equal(getFlashLoopMarket('apyusd-apxusd').requiresStrcHedge, false);
  assert.equal(findFlashLoopMarketById(FLASH_LOOP_CONTRACTS.morphoApyApxMarketId)?.key, 'apyusd-apxusd');

  // 跨字段安全边界与放宽区间检验
  assert.throws(() => validateFlashLoopConfig({ ...withRung0(DEFAULT_FLASH_LOOP_CONFIG, { minDiscountPct: 12 }), maxDiscountPct: 12 }), /严格低于防接飞刀上限/);
  assert.throws(() => validateFlashLoopConfig(withRung0(DEFAULT_FLASH_LOOP_CONFIG, { targetSafeLtvPct: 60, offHoursMaxSafeLtvPct: 62 })), /不能高于本档目标安全 LTV/);
  assert.throws(() => validateFlashLoopConfig({ ...legacyShape, targetSafeLtvPct: 60, offHoursMaxSafeLtvPct: 62 }), /休市期最大安全 LTV/);  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, minCappedCr: 0.05 }), /最低允许链上 Capped CR/);
  assert.equal(validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, minCappedCr: 0.1 }).minCappedCr, 0.1);
  assert.equal(validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, hedgeMaxSpreadBps: 500 }).hedgeMaxSpreadBps, 500);
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, maxBribeEth: 1.5 }), /条件贿赂/);
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, marketKey: 'unknown' as never }), /marketKey/);
  assert.throws(() => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, rpcUrls: ['http://public.rpc.example.com'] }), /备选 RPC/);

  // 兼容旧配置（含遗留 exitMaxBorrowApyPct 与缺省字段）无损加载且不误报未知键
  const unknownSeen: string[] = [];
  const legacyWithExitApy = { ...DEFAULT_FLASH_LOOP_CONFIG, exitMaxBorrowApyPct: 45 };
  const loadedLegacy = parsePersistedFlashLoopConfig(legacyWithExitApy, keys => unknownSeen.push(...keys));
  assert.equal('exitMaxBorrowApyPct' in loadedLegacy, false);
  assert.deepEqual(unknownSeen, []);

  const legacyRaw: Record<string, unknown> = { ...DEFAULT_FLASH_LOOP_CONFIG };
  for (const k of ['maxDiscountPct', 'crDropStepPct', 'minCappedCr', 'offHoursMaxSafeLtvPct', 'marketKey', 'mevShareEnabled', 'dynamicPriorityFee', 'maxBribeEth', 'rpcUrls']) {
    delete legacyRaw[k];
  }
  const upgraded = validateFlashLoopConfig(legacyRaw);
  assert.equal(upgraded.maxDiscountPct, 22);
  assert.equal(upgraded.minCappedCr, 0.2);
  assert.equal(upgraded.marketKey, 'apyusd-usdc');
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

test('循环贷报价按金库两次取整，6 位和 18 位借出币分别核验上限及多一个最小单位', () => {
  // 与金库内存 EVM 对照。抵押估值分别为 1 个借出币加 1.5、1.33… 个最小单位。
  for (const loanDecimals of [6, 18]) {
    const unit = 10n ** BigInt(loanDecimals);
    const limit = unit * 8n / 10n;
    const collateral = loanDecimals === 6 ? 1_000_001_500_000_000_000n : 1_500_000_000_000_000_002n;
    const input = {
      marketKey: loanDecimals === 6 ? 'apyusd-usdc' as const : 'apyusd-apxusd' as const,
      equityLoanRaw: unit / 10n,
      flashAmountLoanRaw: limit + 1n,
      expectedColOut18: collateral + 10n ** 14n,
      minColOut18: collateral,
      morphoOraclePrice: loanDecimals === 6 ? 10n ** 24n : 2n * 10n ** 36n / 3n,
      targetOracleLtvCapBps: 8000, vaultMaxLtvBps: 8000, effectiveAnchorCr: 1,
      vaultRate18: 10n ** 18n, minDiscountPct: 1, maxDiscountPct: 45,
    };
    const over = verifyQuotePostLtvAndDiscount(input);
    assert.equal(over.ltvOkAtExpected, true);
    assert.equal(over.discountOk, true);
    assert.equal(over.ok, false);
    assert.equal(over.ltvOkAtMinOut, false);
    assert.equal(over.effectiveLtvBpsAtMinOut, 8001);
    assert.equal(over.recommendedFlashLoanRaw, limit);
    const exact = verifyQuotePostLtvAndDiscount({ ...input, expectedColOut18: collateral, flashAmountLoanRaw: limit });
    assert.equal(exact.ok, true, exact.reason ?? '');
    assert.equal(exact.effectiveLtvBpsAtExpected, 8000);
  }
});

test('循环贷缩量后重新计算抵押估值，预览 LTV 向上、清算额度和健康因子向下取整', () => {
  for (const decimals of [6, 18]) {
    const unit = 10n ** BigInt(decimals);
    const oracle = 1_305_117_506_404_140_282_301_121n * (unit / 1_000_000n);
    const cap = decimals === 6 ? 6500 : 6800;
    const plan = planFlashLoopSizing({
      equityUsdc6: 2000n * unit + (decimals === 6 ? 1n : 2n),
      loanDecimals: decimals, effectiveAnchorCr: 1, cappedCr: 1, vaultRate18: 10n ** 18n,
      morphoOraclePrice24: oracle, spotApyPriceUsdc: 1.2,
      targetSafeLtvBps: cap, vaultMaxLtvBps: cap, vaultCurrentDebtUsdc6: unit,
      vaultCurrentCollateralApy18: 2n * 10n ** 18n, vaultMaxTotalDebtUsdc6: 50_000n * unit,
      morphoAvailableUsdc6: 100_000n * unit, morphoLiquidityBufferPct: 85,
    });
    assert.equal(plan.ok, true, plan.reason ?? '');
    const value = plan.estimatedApyOut18 * oracle / 10n ** 36n;
    assert.ok(plan.flashAmountUsdc6 <= value * BigInt(cap) / 10_000n);
    assert.equal(plan.effectiveOracleLtvBps, Number((plan.flashAmountUsdc6 * 10_000n + value - 1n) / value));
    const totalValue = (plan.estimatedApyOut18 + 2n * 10n ** 18n) * oracle / 10n ** 36n;
    const maxDebt = totalValue * 86n / 100n;
    assert.equal(plan.projectedHf, Number(maxDebt * 10_000n / plan.projectedDebtUsdc6) / 10_000);
  }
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
  };

  // 1) 无上限约束：精准达到 65% LTV 且严格满足链上 BigInt 边际不等式
  const normal = planFlashLoopSizing(baseInput);
  assert.equal(normal.ok, true);
  assert.equal(normal.cappedBy, 'none');
  assert.equal(normal.equityUsdc6, 2_000_000_000n);
  assert.equal(normal.totalUsdc6, normal.equityUsdc6 + normal.flashAmountUsdc6);
  assert.equal(normal.targetOracleLtvCapBps, 6500);
  assert.ok(normal.effectiveOracleLtvBps >= 6499 && normal.effectiveOracleLtvBps <= 6500);
  const maxOnchainBorrow = (normal.estimatedApyOut18 * baseInput.morphoOraclePrice24 / 10n ** 36n) * 6500n / 10_000n;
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

  // 3) Morpho 可用流动性不再设准入门槛：低于旧 $100k 门槛但足够时照常按缓冲缩量开仓；为零时以 sizing 拒绝码拒绝
  const smallPool = planFlashLoopSizing({
    ...baseInput,
    morphoAvailableUsdc6: 50_000_000_000n, // $50k，85% 缓冲 = $42.5k，足够 $2k 本金的目标借款
  });
  assert.equal(smallPool.ok, true);
  assert.equal(smallPool.flashAmountUsdc6, normal.flashAmountUsdc6);
  const emptyPool = planFlashLoopSizing({
    ...baseInput,
    morphoAvailableUsdc6: 0n,
  });
  assert.equal(emptyPool.ok, false);
  assert.equal(emptyPool.cappedBy, 'morpho_liquidity_below_min');
  assert.equal(emptyPool.flashAmountUsdc6, 0n);
  const dustPool = planFlashLoopSizing({
    ...baseInput,
    morphoAvailableUsdc6: 1n, // 缓冲后 floor 为 0
  });
  assert.equal(dustPool.ok, false);
  assert.equal(dustPool.cappedBy, 'morpho_liquidity_below_min');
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

  // 7) P0-5：彻底废除 num >= den 满债梭哈分支，硬限 equity * maxLeverage（绝不借满 $50,000 总债顶！）
  const extremeDip = planFlashLoopSizing({
    ...baseInput,
    spotApyPriceUsdc: 0.5, // oracle 1.305 * 0.65 / 0.50 = 1.696 >= 1（旧版会梭哈 $50k！）
    maxLeverage: 5,
  });
  assert.equal(extremeDip.ok, true);
  assert.equal(extremeDip.cappedBy, 'max_leverage');
  assert.equal(extremeDip.flashAmountUsdc6, 8_000_000_000n, '硬限 (5 - 1) * $2,000 = $8,000，绝不满债梭哈 $50k');
  assert.equal(extremeDip.totalUsdc6, 10_000_000_000n);

  // 8) P0-5：防接飞刀 maxDiscountPct 拦截真实脱锚暴跌
  const fallingKnife = planFlashLoopSizing({
    ...baseInput,
    spotApyPriceUsdc: 0.9, // 相对 anchor NAV 1.305 折价 ~31% > 22%
    maxDiscountPct: 22,
  });
  assert.equal(fallingKnife.ok, false);
  assert.equal(fallingKnife.cappedBy, 'max_discount_exceeded');

  // 9) S3/A1：交易后利用率 u_post <= 92% 拐点护栏自动缩量
  const utilGuarded = planFlashLoopSizing({
    ...baseInput,
    equityUsdc6: 20_000_000_000n,
    vaultMaxTotalDebtUsdc6: 500_000_000_000n,
    morphoTotalSupplyUsdc6: 1_000_000_000_000n, // $1M 供给
    morphoTotalBorrowUsdc6: 900_000_000_000n, // 当前 90%，92% 拐点最多再借 $20k
    morphoAvailableUsdc6: 100_000_000_000n,
    maxPostUtilizationBps: 9_200,
  });
  assert.equal(utilGuarded.ok, true);
  assert.equal(utilGuarded.cappedBy, 'morpho_utilization_cap');
  assert.equal(utilGuarded.flashAmountUsdc6, 20_000_000_000n);
  assert.equal(utilGuarded.postUtilizationBps, 9_200);

  // 10) 多市场支持：apyUSD/apxUSD（18d loanToken，oraclePrice = 1.47e36）
  const apxPoolSizing = planFlashLoopSizing({
    equityUsdc6: 2_000n * 10n ** 18n,
    effectiveAnchorCr: 1.0,
    cappedCr: 1.0,
    vaultRate18: 1_470_000_000_000_000_000n,
    morphoOraclePrice24: 1_470_000_000_000_000_000_000_000_000_000_000_000n, // 1.47e36
    spotApyPriceUsdc: 1.35, // ~8.16% 零 STRC 纯汇率折价
    targetSafeLtvBps: 6500,
    vaultMaxLtvBps: 6800,
    vaultCurrentDebtUsdc6: 0n,
    vaultMaxTotalDebtUsdc6: 50_000n * 10n ** 18n,
    morphoAvailableUsdc6: 200_000n * 10n ** 18n,
    morphoLiquidityBufferPct: 85,
    loanDecimals: 18,
  });
  assert.equal(apxPoolSizing.ok, true);
  assert.ok(apxPoolSizing.effectiveOracleLtvBps >= 6499 && apxPoolSizing.effectiveOracleLtvBps <= 6500);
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

const encodeTestParaswapSwapData = (p: Parameters<typeof encodeBaseParaswapSwapData>[0]): string =>
  encodeBaseParaswapSwapData({ beneficiary: TEST_VAULT, ...p });

test('quoteParaswapV62Route：正常构造 V6.2 calldata，且拒绝伪造 tx.to / 非零 value / 异常 spender', async () => {
  const seenRequests: Array<{ url: string; method: string; body?: string }> = [];
  const openAmtIn = 100_000_000_000n;
  const openDest = 76_631_950_000_000_000_000_000n;
  const openMinOut = (openDest * 9920n) / 10_000n;
  const validPsData = encodeTestParaswapSwapData({
    srcToken: APYX_CONTRACTS.usdc,
    destToken: APYX_CONTRACTS.apyUsd,
    fromAmount: openAmtIn,
    toAmount: openMinOut,
    quotedAmount: openDest,
    beneficiary: TEST_VAULT,
  });
  const goodFetch = async (url: string, init: RequestInit): Promise<Response> => {
    seenRequests.push({ url, method: init.method ?? 'GET', body: typeof init.body === 'string' ? init.body : undefined });
    if (url.includes('/prices?')) {
      return jsonResponse({
        priceRoute: {
          destAmount: openDest.toString(),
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
      data: validPsData,
    });
  };

  const okRes = await quoteParaswapV62Route({
    direction: 'open',
    amountInRaw: openAmtIn,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    fetchImpl: goodFetch,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.routerMode, 'paraswap');
  assert.equal(okRes.executable, true);
  assert.equal(okRes.routerAddress, PARASWAP_V62_ROUTER);
  assert.equal(okRes.expectedOutRaw, openDest);
  assert.equal(okRes.minOutRaw, openMinOut);
  assert.equal(okRes.routeSummary, 'CurveV1StableNG+UniswapV4');
  assert.equal(okRes.calldataVerified?.beneficiary, TEST_VAULT);
  assert.equal(okRes.calldataVerified?.partnerFeeZero, true);
  assert.equal(okRes.calldataVerified?.hasOpaqueAggregatorPayload, true);
  assert.equal(okRes.calldataVerified?.hopVerified, false);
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
  const closeAmtIn = 100_000n * 10n ** 18n;
  const route1Out = 124_500_000_000n;
  const route2Out = 126_800_000_000n;
  const pdData1 = encodeTestPendleSwapData({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: closeAmtIn,
    minOut: (route1Out * 9920n) / 10_000n,
  });
  const pdData2 = encodeTestPendleSwapData({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: closeAmtIn,
    minOut: (route2Out * 9920n) / 10_000n,
  });
  const pendleFetch = async (_url: string, init: RequestInit): Promise<Response> => {
    capturedBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return jsonResponse({
      action: 'pendle-swap',
      routes: [
        {
          contractParamInfo: { method: 'swapTokensToTokens' },
          tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, data: pdData1 },
          outputs: [{ token: APYX_CONTRACTS.usdc, amount: route1Out.toString() }],
        },
        {
          contractParamInfo: { method: 'swapTokensToTokens' },
          tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: pdData2 },
          outputs: [{ token: APYX_CONTRACTS.usdc, amount: route2Out.toString() }],
        },
      ],
    }, 201);
  };

  const res = await quotePendleV4Route({
    direction: 'close',
    amountInRaw: closeAmtIn,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    fetchImpl: pendleFetch,
  });
  assert.equal(res.ok, true);
  assert.equal(res.routerMode, 'pendle');
  assert.equal(res.executable, true);
  assert.equal(res.routerAddress, PENDLE_V4_ROUTER);
  assert.equal(res.expectedOutRaw, route2Out);
  assert.equal(res.routerData, pdData2);
  assert.equal(res.calldataVerified?.hopVerified, true);
  assert.equal(res.calldataVerified?.hasOpaqueAggregatorPayload, false);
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
  const amt100k = 100_000n * 10n ** 18n;
  const ps100kData = encodeTestParaswapSwapData({
    srcToken: APYX_CONTRACTS.apyUsd,
    destToken: APYX_CONTRACTS.usdc,
    fromAmount: amt100k,
    toAmount: (120_500_000_000n * 9920n) / 10_000n,
  });
  const pd100kData = encodeTestPendleSwapData({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: amt100k,
    minOut: (126_500_000_000n * 9920n) / 10_000n,
  });
  // 1) 显式 includeDirectBenchmark=true 时三路并报：Pendle 产出最高胜出，同时返回全部 3 个候选供前端展示
  const res1 = await quoteBestFlashLoopRoute({
    direction: 'close',
    amountInRaw: amt100k,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    includeDirectBenchmark: true,
    softDeadlineMs: 0,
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
        return jsonResponse({ to: FLASH_LOOP_CONTRACTS.paraswapV62, value: '0', data: ps100kData });
      }
      return jsonResponse({
        tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: pd100kData },
        outputs: [{ token: APYX_CONTRACTS.usdc, amount: '126500000000' }],
      }, 201);
    },
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.candidates.length, 3);
  assert.equal(res1.selected?.routerMode, 'pendle');
  assert.equal(res1.selected?.expectedOutRaw, 126_500_000_000n);

  // 1b) 默认实盘模式（不传 includeDirectBenchmark）：绝不触发不可执行 Direct 阻塞 Promise.all（S2）
  let directCalled = 0;
  const resLiveNoDirect = await quoteBestFlashLoopRoute({
    direction: 'close',
    amountInRaw: amt100k,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    directQuote: async () => {
      directCalled += 1;
      return { expectedOutRaw: 118_000_000_000n, directSubpath: 'curve_2hop' };
    },
    fetchImpl: async url => {
      if (url.includes('paraswap.io/prices')) {
        return jsonResponse({
          priceRoute: { destAmount: '120500000000', gasCost: '700000', contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62 },
        });
      }
      if (url.includes('paraswap.io/transactions')) {
        return jsonResponse({ to: FLASH_LOOP_CONTRACTS.paraswapV62, value: '0', data: ps100kData });
      }
      return jsonResponse({
        tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: pd100kData },
        outputs: [{ token: APYX_CONTRACTS.usdc, amount: '126500000000' }],
      }, 201);
    },
  });
  assert.equal(resLiveNoDirect.ok, true);
  assert.equal(directCalled, 0, '实盘默认不得调用 Direct 阻塞热路径');
  assert.equal(resLiveNoDirect.candidates.length, 2);

  // 2) 故障隔离：ParaSwap 卡死超时、Pendle HTTP 500 -> Direct 仅作只读参考（executable=false），绝不被选为可执行路由
  const started = Date.now();
  const res2 = await quoteBestFlashLoopRoute({
    direction: 'open',
    amountInRaw: 10_000_000_000n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    includeDirectBenchmark: true,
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

  // 3) 启用 Gas 折算（含 baseFee + priorityFeeWei）：高 Gas 环境下低耗 Gas 的 ParaSwap 净产出反超略高毛产出的 Pendle
  const amt10k = 10_000n * 10n ** 18n;
  const ps10kData = encodeTestParaswapSwapData({
    srcToken: APYX_CONTRACTS.apyUsd,
    destToken: APYX_CONTRACTS.usdc,
    fromAmount: amt10k,
    toAmount: (12_500_000_000n * 9920n) / 10_000n,
  });
  const pd10kData = encodeTestPendleSwapData({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: amt10k,
    minOut: (12_520_000_000n * 9920n) / 10_000n,
  });
  const res3 = await quoteBestFlashLoopRoute({
    direction: 'close',
    amountInRaw: amt10k,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    includeDirectBenchmark: true,
    softDeadlineMs: 0,
    baseFeePerGasWei: 80_000_000_000n, // 80 gwei
    priorityFeeWei: 20_000_000_000n, // +20 gwei = 100 gwei（S4 补齐 priorityFeeWei）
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
        return jsonResponse({ to: FLASH_LOOP_CONTRACTS.paraswapV62, value: '0', data: ps10kData });
      }
      return jsonResponse({
        tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: pd10kData, gas: '800000' },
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

  // 1) 5 个默认 Builder（>95% 出块覆盖）同块单次签名复用扇出：4 个成功、1 个模拟回滚拒绝
  const seenSigHeaders = new Set<string>();
  const okBundle = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'bundle',
    builderEndpoints: [...DEFAULT_FLASH_LOOP_BUILDERS],
    identityPrivateKey: TEST_IDENTITY_PK,
    replacementUuid: 'uuid-same-block-reuse',
    fallbackRpc: spyFallbackRpc,
    fetchImpl: async (url, init) => {
      const rawBody = String(init.body);
      const headers = init.headers as Record<string, string>;
      const sigHeader = headers['X-Flashbots-Signature'] ?? '';
      seenSigHeaders.add(sigHeader);
      const [addr, sig] = sigHeader.split(':');
      const recovered = verifyMessage(ethersId(rawBody), sig!).toLowerCase();
      const parsed = JSON.parse(rawBody) as { method: string; params: [{ blockNumber: string; replacementUuid?: string }] };
      assert.equal(parsed.params[0].replacementUuid, 'uuid-same-block-reuse');
      captured.push({
        url,
        method: parsed.method,
        blockNumber: parsed.params[0].blockNumber,
        sigValid: recovered === identityWallet.address.toLowerCase() && addr === recovered,
      });
      if (url.includes('titanbuilder')) return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0xbundle_titan' });
      if (url.includes('flashbots')) return jsonResponse({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0xbundle_fb' } });
      if (url.includes('beaverbuild')) return jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'simulation reverted' } });
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: '0xbundle_other' });
    },
  });
  assert.equal(okBundle.ok, true);
  assert.equal(okBundle.acceptedCount, DEFAULT_FLASH_LOOP_BUILDERS.length - 1);
  assert.equal(okBundle.attemptedCount, DEFAULT_FLASH_LOOP_BUILDERS.length);
  assert.equal(seenSigHeaders.size, 1, '同块所有 Builder 复用单次签名 X-Flashbots-Signature（S4）');
  assert.equal(okBundle.hasUnknownOutcome, false);
  assert.equal(okBundle.allDeterministicRejected, false);
  assert.equal(fallbackCalls, 0);
  assert.equal(captured.length, DEFAULT_FLASH_LOOP_BUILDERS.length);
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
  assert.equal(all503.attemptedCount, DEFAULT_FLASH_LOOP_BUILDERS.length);
  assert.equal(all503.hasUnknownOutcome, true);
  assert.equal(all503.allDeterministicRejected, false);
  assert.ok(all503.results.every(r => r.disposition === 'unknown'));
  assert.equal(fallbackCalls, 0, 'bundle 全败时绝不可滑落到公开 RPC');

  // 2b) 全部明确拒绝（JSON-RPC execution reverted + HTTP 400）-> allDeterministicRejected=true、hasUnknownOutcome=false
  const allRejected = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'bundle',
    builderEndpoints: ['https://rpc.titanbuilder.xyz', 'https://rpc.beaverbuild.org'],
    identityPrivateKey: TEST_IDENTITY_PK,
    fallbackRpc: spyFallbackRpc,
    fetchImpl: async url => url.includes('titanbuilder')
      ? jsonResponse({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } })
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

  // 2d) public_rpc 模式区分确定性 RpcError、L213 nonce too low（必须判 unknown！）与传输超时，并校验回显 txHash 一致性
  const pubRejected = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: {
      async request() { throw new RpcError(-32000, 'insufficient funds for gas * price + value', null); },
      async batch() { return []; },
    },
  });
  assert.equal(pubRejected.ok, false);
  assert.equal(pubRejected.allDeterministicRejected, true);
  assert.equal(pubRejected.hasUnknownOutcome, false);
  assert.equal(pubRejected.results[0]?.disposition, 'rejected');

  // P0-2 / L213：public_rpc 返回错号 txHash 时拒绝盲目采信，保留本地签名哈希并标 unknown
  const pubHashMismatch = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: {
      async request() { return '0x' + 'cd'.repeat(32); },
      async batch() { return []; },
    },
  });
  assert.equal(pubHashMismatch.ok, false);
  assert.equal(pubHashMismatch.txHash, SAMPLE_TX_HASH, '绝不被错号回显覆盖本地签名哈希');
  assert.equal(pubHashMismatch.hasUnknownOutcome, true);
  assert.equal(pubHashMismatch.allDeterministicRejected, false);
  assert.equal(pubHashMismatch.results[0]?.disposition, 'unknown');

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

  // 2e) P0-2 / L213 保守白名单校验：nonce too low、replacement transaction underpriced、-32603、already known 等一律 unknown！
  const uncertainCases: Array<{ code: number; message: string }> = [
    { code: -32000, message: 'nonce too low' },
    { code: -32000, message: 'replacement transaction underpriced' },
    { code: -32000, message: 'replacement underpriced' },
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
    assert.equal(r.hasUnknownOutcome, true, `应判为 unknown（L213）：${JSON.stringify(errCase)}`);
    assert.equal(r.allDeterministicRejected, false, `绝不可误判确定性拒绝：${JSON.stringify(errCase)}`);
    assert.equal(r.results[0]?.disposition, 'unknown');
  }

  const deterministicCases: Array<{ code: number; message: string }> = [
    { code: -32000, message: 'execution reverted: PriceOutOfBounds' },
    { code: -32000, message: 'insufficient funds for gas * price + value' },
    { code: -32000, message: 'intrinsic gas too low' },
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
  const cidReq = JSON.parse(ws1.sent[0]!) as { id: number; method: string };
  assert.equal(cidReq.method, 'eth_chainId');
  ws1.emitMessage({ jsonrpc: '2.0', id: cidReq.id, result: '0x1' });
  assert.equal(ws1.sent.length, 2);
  const subReq = JSON.parse(ws1.sent[1]!) as { id: number; method: string; params: string[] };
  assert.equal(subReq.method, 'eth_subscribe');
  assert.deepEqual(subReq.params, ['newHeads']);

  // 订阅确认 + 推送块 1000、重复块 1000、过期块 999、新块 1001
  const wsTsHex = '0x' + Math.floor(Date.now() / 1000).toString(16);
  ws1.emitMessage({ jsonrpc: '2.0', id: subReq.id, result: '0xsub1' });
  ws1.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: { number: '0x3e8', timestamp: wsTsHex } } }); // 1000
  ws1.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: { number: '0x3e8', timestamp: wsTsHex } } }); // 重复
  ws1.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: { number: '0x3e7', timestamp: wsTsHex } } }); // 更旧
  ws1.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub1', result: { number: '0x3e9', timestamp: wsTsHex } } }); // 1001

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
  const cidReq2 = JSON.parse(ws2.sent[0]!) as { id: number; method: string };
  assert.equal(cidReq2.method, 'eth_chainId');
  ws2.emitMessage({ jsonrpc: '2.0', id: cidReq2.id, result: '0x1' });
  const subReq2 = JSON.parse(ws2.sent[1]!) as { id: number };
  ws2.emitMessage({ jsonrpc: '2.0', id: subReq2.id, result: '0xsub2' });
  ws2.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub2', result: { number: '0x3eb', timestamp: wsTsHex } } }); // 1003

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
  ws2.emitMessage({ jsonrpc: '2.0', method: 'eth_subscription', params: { subscription: '0xsub2', result: { number: '0x3ec', timestamp: wsTsHex } } });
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
  'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,uint256,bool)',
  'function getPositionState() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
  'function isRouterAllowed(address) view returns (bool)',
  'function setGuardConfig((uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,bool))',
  'function setRouter(address,bool)',
  'function setMarket((address,address,address,address,uint256),(uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,bool))',
  'function setRemainingEquityBudget(uint256,uint256)',
  'function addEquityBudget(uint256)',
  'function operatorRepay(uint256,uint256,uint256)',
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
    g.emergencyMinSellPrice,
    g.maxLtvBps,
    g.emergencyLtvBps,
    g.maxTotalDebt,
    g.maxDebtIncreasePerTx,
    g.maxEquityPerTx,
    g.maxEquityTopUpPerTx,
    15_000_000_000n, // remainingEquityBudget
    g.maxBribeWei,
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
            if (data === encodeIsRouterAllowedCall(FLASH_LOOP_CONTRACTS.curveRouterNg)) {
              return { ok: true, result: coder.encode(['bool'], [true]) };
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

test('planFlashLoopOperatorTx / signFlashLoopOperatorTx：红线 #3（保留 estimateGas+getCode 删冗余 eth_call）、红线 #5 贿赂边界、L084 减险高 Gas 与 v2 operatorRepay', async () => {
  const seenMethodsByBatch: string[][] = [];
  function makeExecRpc(opts: { simRevert?: boolean; baseFeeHex?: string; codeHex?: string; ethWeiHex?: string; estGasHex?: string } = {}): RpcClient {
    return {
      async request() { throw new Error('unused'); },
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        seenMethodsByBatch.push(calls.map(c => c.method));
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
          if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x1957500', baseFeePerGas: opts.baseFeeHex ?? '0x2540be400' } };
          if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x7' };
          if (c.method === 'eth_getBalance') return { ok: true, result: opts.ethWeiHex ?? '0x2b5e3af16b1880000' }; // 50 ETH
          if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x77359400' };
          if (c.method === 'eth_getCode') return { ok: true, result: opts.codeHex ?? TEST_MOCK_RUNTIME_CODE };
          if (c.method === 'eth_estimateGas') {
            if (opts.simRevert) return { ok: false, error: new RpcError(3, 'execution reverted: PriceOutOfBounds', null) };
            return { ok: true, result: opts.estGasHex ?? '0xc3500' };
          }
          if (c.method === 'eth_call') {
            throw new Error('红线 #3 违规：planFlashLoopOperatorTx 模拟批次不应再发冗余 eth_call！');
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

  // 0) 字节码指纹不匹配在签名前即拒签（保留同批 eth_getCode，L216）
  await assert.rejects(
    () => planFlashLoopOperatorTx(makeExecRpc({ codeHex: '0x6099' }), TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, { kind: 'execute_flash_loop', params: loopParams }),
    /expectedCodeHash 不一致/,
  );

  // 1) eth_estimateGas 预模拟回滚在签名前即被拦截（无冗余 eth_call）
  await assert.rejects(
    () => planFlashLoopOperatorTx(makeExecRpc({ simRevert: true }), TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, { kind: 'execute_flash_loop', params: loopParams }),
    /链上预模拟回滚/,
  );

  // 2) 正常规划并签名，用 ethers.Transaction 完整验签，且验证批次严格含 eth_estimateGas + eth_getCode 且无 eth_call
  seenMethodsByBatch.length = 0;
  const plan = await planFlashLoopOperatorTx(
    makeExecRpc(),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_flash_loop', params: loopParams },
    { maxGasGwei: 80, priorityFeeGwei: 3 },
  );
  assert.equal(seenMethodsByBatch.length, 1);
  assert.ok(seenMethodsByBatch[0]!.includes('eth_estimateGas'), '必须保留 eth_estimateGas（红线 #3）');
  assert.ok(seenMethodsByBatch[0]!.includes('eth_getCode'), '必须保留 eth_getCode（L216）');
  assert.equal(seenMethodsByBatch[0]!.includes('eth_call'), false, '必须删除冗余 eth_call（红线 #3）');
  assert.equal(seenMethodsByBatch[0]!.includes('eth_maxPriorityFeePerGas'), false, '显式传 priorityFeeGwei 时不发冗余 eth_maxPriorityFeePerGas');

  const signed = signFlashLoopOperatorTx(plan, TEST_OP_PK);
  const parsedTx = Transaction.from(signed.raw);
  assert.equal(parsedTx.hash, signed.hash);
  assert.equal(parsedTx.chainId, 1n);
  assert.equal(parsedTx.from?.toLowerCase(), TEST_OP_ADDR);
  assert.equal(parsedTx.to?.toLowerCase(), TEST_VAULT);
  assert.equal(parsedTx.value, 0n);
  assert.equal(parsedTx.data.toLowerCase(), encodeExecuteFlashLoopCall(loopParams));

  // 2b) 红线 #5：条件 msg.value 贿赂仅用 Operator 自身 ETH 且严受 maxBribeWeiCap 约束
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeExecRpc(),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'execute_flash_loop', params: loopParams, bribeWei: 50_000_000_000_000_000n },
      { maxGasGwei: 80, priorityFeeGwei: 3, maxBribeWeiCap: 10_000_000_000_000_000n },
    ),
    /超出上限/,
  );
  const bribePlan = await planFlashLoopOperatorTx(
    makeExecRpc(),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_flash_loop', params: loopParams, bribeWei: 10_000_000_000_000_000n },
    { maxGasGwei: 80, priorityFeeGwei: 3, maxBribeWeiCap: 20_000_000_000_000_000n },
  );
  const signedBribe = signFlashLoopOperatorTx(bribePlan, TEST_OP_PK);
  assert.equal(Transaction.from(signedBribe.raw).value, 10_000_000_000_000_000n);

  // 2c) L084 高 Gas 独立预算：200 gwei baseFee 崩盘期开仓拒签，但紧急 execute_de_loop / operator_repay / emergency_pause 全部放行！
  const highGasHex = '0x2e90edd000'; // 200 gwei
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeExecRpc({ baseFeeHex: highGasHex }),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'execute_flash_loop', params: loopParams },
      { maxGasGwei: 80, priorityFeeGwei: 3 },
    ),
    /超出 maxGasGwei/,
  );
  const repayParams = { repayAssets: 5_000_000_000n, repayShares: 0n, maxAssetsIn: 5_000_000_000n };
  const repayPlan = await planFlashLoopOperatorTx(
    makeExecRpc({ baseFeeHex: highGasHex, estGasHex: '0x30d40' }), // 200k gas
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'operator_repay', params: repayParams, emergency: true },
    { maxGasGwei: 80, priorityFeeGwei: 5 },
  );
  assert.equal(repayPlan.kind, 'operator_repay');
  const signedRepay = signFlashLoopOperatorTx(repayPlan, TEST_OP_PK);
  assert.equal(Transaction.from(signedRepay.raw).data.toLowerCase(), encodeOperatorRepayCall(repayParams));
  const pausePlanHighGas = await planFlashLoopOperatorTx(
    makeExecRpc({ baseFeeHex: highGasHex, estGasHex: '0x11170' }), // 70k gas
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'emergency_pause' },
    { maxGasGwei: 80, priorityFeeGwei: 5 },
  );
  assert.equal(pausePlanHighGas.kind, 'emergency_pause');
  assert.equal(signFlashLoopOperatorTx(pausePlanHighGas, TEST_OP_PK).tx.value, 0n);
  const emergDeLoop = await planFlashLoopOperatorTx(
    makeExecRpc({ baseFeeHex: highGasHex }),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    {
      kind: 'execute_de_loop',
      emergency: true,
      params: {
        repayShares: MORPHO_LOOP_UINT256_MAX,
        withdrawCollateral: 10_000n * 10n ** 18n,
        minLoanOut: 1_000_000_000n,
        router: FLASH_LOOP_CONTRACTS.curveRouterNg,
        routerData: '0xc872a3c511223344',
        deadlineBlock: 26_572_040n,
      },
    },
    { maxGasGwei: 80, priorityFeeGwei: 5 },
  );
  assert.equal(emergDeLoop.kind, 'execute_de_loop');
  // P2-C1：严禁向 executeDeLoop 传入 withdrawCollateral = uint256.max
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeExecRpc({ baseFeeHex: highGasHex }),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      {
        kind: 'execute_de_loop',
        emergency: true,
        params: {
          repayShares: MORPHO_LOOP_UINT256_MAX,
          withdrawCollateral: MORPHO_LOOP_UINT256_MAX,
          minLoanOut: 1_000_000_000n,
          router: FLASH_LOOP_CONTRACTS.curveRouterNg,
          routerData: '0xc872a3c511223344',
          deadlineBlock: 26_572_040n,
        },
      },
      { maxGasGwei: 80, priorityFeeGwei: 5 },
    ),
    /withdrawCollateral = uint256\.max/,
  );
  assert.equal(signFlashLoopOperatorTx(emergDeLoop, TEST_OP_PK).tx.to, TEST_VAULT);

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
    /超出允许的条件贿赂上限/,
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
  const validOwnerDeLoopData = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd,
      APYX_CONTRACTS.curveApyApx,
      APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc,
      APYX_CONTRACTS.usdc,
    ],
    swapParams: [
      [0, 1, 1, 10, 2],
      [0, 1, 1, 10, 2],
    ],
    amountIn: 500n * 10n ** 18n,
    minDy: 600_000_000n,
    receiver: TEST_VAULT,
  });
  const deLoop = buildFlashLoopOwnerCalldata({
    action: 'ownerDeLoop',
    repayShares: '123456',
    withdrawCollateral: '500000000000000000000',
    minLoanOut: '600000000',
    router: FLASH_LOOP_CONTRACTS.curveRouterNg,
    routerData: validOwnerDeLoopData,
    deadlineBlock: '26572999',
  }, { ...ctx, loanToken: APYX_CONTRACTS.usdc });
  assert.equal(
    deLoop.data,
    iface.encodeFunctionData('ownerDeLoop', [123456n, 500n * 10n ** 18n, 600_000_000n, FLASH_LOOP_CONTRACTS.curveRouterNg, validOwnerDeLoopData, 26_572_999n]).toLowerCase(),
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

test('L206 静态门禁：所有 flash-loop、exec 子模块与 mev-share 源码禁止直接调用 AbortSignal.any', () => {
  const root = process.cwd();
  const files = [
    'src/apyx/flash-loop-codec.ts',
    'src/apyx/flash-loop-types.ts',
    'src/apyx/flash-loop-math.ts',
    'src/apyx/flash-loop-router.ts',
    'src/apyx/flash-loop-builder.ts',
    'src/apyx/flash-loop-watcher.ts',
    'src/apyx/flash-loop-wallet.ts',
    'src/apyx/mev-share.ts',
    'src/apyx/flash-loop-engine.ts',
    'src/apyx/flash-loop-store.ts',
    'src/apyx/exec-engine.ts',
    ...globSync('src/apyx/flash-loop/*.ts', { cwd: root }).map(f => f.replaceAll('\\', '/')).sort(),
    ...globSync('src/apyx/exec/*.ts', { cwd: root }).map(f => f.replaceAll('\\', '/')).sort(),
  ];
  assert.ok(files.some(f => f.startsWith('src/apyx/flash-loop/')), '应扫描 src/apyx/flash-loop/*.ts');
  assert.ok(files.some(f => f.startsWith('src/apyx/exec/')), '应扫描 src/apyx/exec/*.ts');
  for (const rel of files) {
    const content = readFileSync(join(root, rel), 'utf8');
    assert.equal(/\bAbortSignal\.any\s*\(/.test(content), false, `${rel} 严禁调用 AbortSignal.any（须用 anySignal）`);
  }
});

// ============================================================================
// 6. flash-loop-math.ts：0ms 纯 BigInt StableSwap-NG、Net EV 最优 (E*, F*)、u_post <= 92% 与全净值口径
// ============================================================================

function makeSampleLocalPools(opts: { apxDiscount?: boolean; shallow?: boolean; fallingKnife?: boolean } = {}): LocalCurveApyPoolBundle {
  // 失衡池（模拟 apxUSD 被砸盘至约 -13% 折价；fallingKnife 时模拟 >50% 崩盘防接飞刀测试）
  const scale = opts.shallow ? 1n : 10n;
  const apxUsdcPool: CurveNgPoolState = opts.apxDiscount === false
    ? {
        amp: 200n,
        fee: 4_000_000n, // 4 bps
        offpegFeeMultiplier: 20_000_000_000n, // 2x
        balances: [500_000n * scale * 10n ** 18n, 500_000n * scale * 1_000_000n],
        rates: [10n ** 18n, 10n ** 30n],
      }
    : opts.fallingKnife
      ? {
          amp: 20n,
          fee: 4_000_000n,
          offpegFeeMultiplier: 20_000_000_000n,
          balances: [1_950_000n * scale * 10n ** 18n, 120_000n * scale * 1_000_000n],
          rates: [10n ** 18n, 10n ** 30n],
        }
      : {
          amp: 20n, // 低 A 失衡模拟 ~13% 脱锚折价
          fee: 4_000_000n,
          offpegFeeMultiplier: 20_000_000_000n,
          balances: [1_500_000n * scale * 10n ** 18n, 350_000n * scale * 1_000_000n],
          rates: [10n ** 18n, 10n ** 30n],
        };
  const apyApxPool: CurveNgPoolState = {
    amp: 100n,
    fee: 4_000_000n,
    offpegFeeMultiplier: 20_000_000_000n,
    balances: [400_000n * scale * 10n ** 18n, 400_000n * scale * 10n ** 18n],
    rates: [1_050_000_000_000_000_000n, 10n ** 18n], // vaultRate = 1.05
  };
  return {
    apxUsdcPool,
    apyApxPool,
    vaultRate18: 1_050_000_000_000_000_000n,
  };
}

test('Curve NG 失衡池按协议顺序计算 D，先除两侧余额再除以币种数的幂', () => {
  const xp = [15_000_000n * 10n ** 18n + 39n, 3_500_000n * 10n ** 18n] as const;
  assert.equal(curveStableSwapGetD(xp, 2_000n), 18_234_122_162_728_197_569_927_714n);
});

test('循环贷折价恰好命中 10% 时通过报价复核，相邻价格按上下限区分', () => {
  const quote = (amount: bigint) => verifyQuotePostLtvAndDiscount({
    equityLoanRaw: amount - 500_000n, flashAmountLoanRaw: 500_000n,
    expectedColOut18: 10n ** 18n, minColOut18: 10n ** 18n, morphoOraclePrice: 10n ** 24n,
    targetOracleLtvCapBps: 6500, vaultMaxLtvBps: 6800, effectiveAnchorCr: 1,
    vaultRate18: 10n ** 18n, minDiscountPct: 10, maxDiscountPct: 20,
  });
  assert.equal(quote(900_000n).ok, true);
  assert.equal(quote(900_001n).ok, false);
  assert.equal(quote(800_000n).ok, true);
  assert.equal(quote(799_999n).ok, false);
});

test('自动开仓以最少实收量保档，两种借出币在首档、高档和相邻 wei 均不能跨档', () => {
  const wad = 10n ** 18n;
  for (const [marketKey, unit] of [['apyusd-usdc', 10n ** 6n], ['apyusd-apxusd', wad]] as const) {
    for (const minDiscountPct of [8, 10]) {
      const quote = (minColOut18: bigint) => verifyQuotePostLtvAndDiscount({
        marketKey, equityLoanRaw: BigInt(4000 - 100 * minDiscountPct) * unit, flashAmountLoanRaw: 6000n * unit,
        expectedColOut18: 10_000n * wad, minColOut18, morphoOraclePrice: unit * wad,
        targetOracleLtvCapBps: 7000, vaultMaxLtvBps: 7600, effectiveAnchorCr: 1,
        vaultRate18: wad, minDiscountPct, maxDiscountPct: 20,
        existing: { collateral18: 40_000n * wad, debtRaw: 26_000n * unit },
      });
      assert.equal(quote(9920n * wad).ltvOkAtMinOut, true);
      assert.equal(quote(9920n * wad).ok, false);
      assert.equal(quote(10_000n * wad - 1n).discountOk, false);
      assert.equal(quote(10_000n * wad).ok, true);
    }
  }
});

test('千枚抵押品按原始金额核对折价，单价显示相同时仍能区分相邻最小单位', () => {
  const wad = 10n ** 18n;
  for (const [marketKey, unit, anchor, rate, nav] of [
    ['apyusd-usdc', 10n ** 6n, 1, wad, 1_000_000_000n],
    ['apyusd-usdc', 10n ** 6n, 0.99, 145n * wad / 100n, 1_435_500_000n],
    ['apyusd-apxusd', wad, 0.83, wad + 1n, 1_000n * (wad + 1n)],
  ] as const) {
    const quote = (amount: bigint) => verifyQuotePostLtvAndDiscount({
      marketKey, equityLoanRaw: amount - 500n * unit, flashAmountLoanRaw: 500n * unit,
      expectedColOut18: 1_000n * wad, minColOut18: 1_000n * wad, morphoOraclePrice: unit * wad,
      targetOracleLtvCapBps: 6500, vaultMaxLtvBps: 6800, effectiveAnchorCr: anchor,
      vaultRate18: rate, minDiscountPct: 10, maxDiscountPct: 20,
    });
    const atMin = nav * 9n / 10n;
    const atMax = nav * 8n / 10n;
    assert.equal(quote(atMin).ok, true);
    assert.equal(quote(atMin + 1n).navMetrics.execPrice1e8, quote(atMin).navMetrics.execPrice1e8);
    assert.equal(quote(atMin + 1n).discountOk, false);
    assert.match(quote(atMin + 1n).reason ?? '', /低于最低触发线/);
    assert.equal(quote(atMax).ok, true);
    assert.equal(quote(atMax - 1n).discountOk, false);
    assert.match(quote(atMax - 1n).reason ?? '', /超过防接飞刀上限/);
  }
});

test('存量 LTV 超线时按合仓最坏产出缩量，允许合仓回到上限的加仓', () => {
  const wad = 10n ** 18n;
  for (const decimals of [6, 18]) {
    const unit = 10n ** BigInt(decimals);
    const existing = { collateral18: 10_000n * wad, debtRaw: 7_000n * unit };
    const base = {
      marketKey: decimals === 6 ? 'apyusd-usdc' as const : 'apyusd-apxusd' as const,
      equityLoanRaw: 250n * unit, flashAmountLoanRaw: 650n * unit, existing,
      expectedColOut18: 1_250n * wad, minColOut18: 1_000n * wad, morphoOraclePrice: unit * wad,
      targetOracleLtvCapBps: 6500, vaultMaxLtvBps: 6800, effectiveAnchorCr: 1,
      vaultRate18: wad, minDiscountPct: 5, maxDiscountPct: 30,
    };
    const quote = verifyQuotePostLtvAndDiscount(base);
    assert.equal(quote.ltvOkAtExpected, true);
    assert.equal(quote.effectiveLtvBpsAtMinOut, 6500);
    assert.equal(quote.ltvOkAtMinOut, false);
    assert.equal(quote.recommendedFlashLoanRaw, 480n * unit);
    assert.match(quote.reason ?? '', /合仓/);
    const reserved = verifyQuotePostLtvAndDiscount({ ...base, debtRoundingReserveRaw: 2n });
    assert.equal(reserved.recommendedFlashLoanRaw, 480n * unit - 2n);
    assert.equal(verifyQuotePostLtvAndDiscount({
      ...base, equityLoanRaw: 420n * unit, flashAmountLoanRaw: 480n * unit,
    }).ok, true);
    const plan = planFlashLoopSizing({
      loanDecimals: decimals, equityUsdc6: 420n * unit, spotApyPriceUsdc: 0.9,
      cappedCr: 1, effectiveAnchorCr: 1, vaultRate18: wad, morphoOraclePrice24: unit * wad,
      targetSafeLtvBps: 6500, vaultMaxLtvBps: 6800, vaultCurrentDebtUsdc6: existing.debtRaw,
      vaultCurrentCollateralApy18: existing.collateral18, vaultMaxTotalDebtUsdc6: 50_000n * unit,
      morphoAvailableUsdc6: 100_000n * unit, morphoLiquidityBufferPct: 85,
    });
    assert.equal(plan.ok, true, plan.reason ?? '');
    const totalValue = (existing.collateral18 + plan.estimatedApyOut18) * unit / wad;
    assert.ok(plan.projectedDebtUsdc6 <= totalValue * 68n / 100n);
    assert.ok(plan.flashAmountUsdc6 >= 480n * unit - 10n);
  }
});

test('flash-loop-math：纯 BigInt StableSwap-NG 不变量精确、单调凹性、动态费与 0ms 路径报价', () => {
  // 1) 平衡池不动点：xp=[1e24, 1e24], ampPrecise=50000 -> D = 2e24, getY(1e24) = 1e24
  const xp: [bigint, bigint] = [1_000_000n * 10n ** 18n, 1_000_000n * 10n ** 18n];
  const D = curveStableSwapGetD(xp, 50_000n);
  assert.equal(D, 2_000_000n * 10n ** 18n);
  const yExact = curveStableSwapGetY(1_000_000n * 10n ** 18n, 50_000n, D);
  assert.ok(yExact >= 1_000_000n * 10n ** 18n - 1n && yExact <= 1_000_000n * 10n ** 18n + 1n);

  // 2) 动态偏锚费率：平衡池返回基础费，失衡池趋近 offpegMultiplier * baseFee
  const baseFee = 4_000_000n;
  const offpeg = 20_000_000_000n; // 2x
  assert.equal(curveNgDynamicFee(10n ** 24n, 10n ** 24n, baseFee, offpeg), baseFee);
  const imbalFee = curveNgDynamicFee(10n ** 24n, 10n ** 21n, baseFee, offpeg);
  assert.ok(imbalFee > baseFee && imbalFee <= baseFee * 2n);

  // 3) get_dy 单调性与冲击凹性（大单单位边际产出严格低于小单）
  const pools = makeSampleLocalPools();
  const dy1k = curveStableSwapGetDy(pools.apxUsdcPool!, 1, 0, 1_000_000_000n);
  const dy100k = curveStableSwapGetDy(pools.apxUsdcPool!, 1, 0, 100_000_000_000n);
  assert.ok(dy1k > 1_050n * 10n ** 18n, '失衡折价池 1k USDC 应买出 > 1050 apxUSD');
  assert.ok(dy100k > dy1k && dy100k < dy1k * 100n, '满足单调递增且严格凹性滑点');

  // 4) 全路径 0ms 报价：同时覆盖 apyusd-usdc（curve_2hop vs curve_plus_deposit 自动择优）与 apyusd-apxusd
  const t0 = performance.now();
  const openUsdc = quoteLocalApyPath({ marketKey: 'apyusd-usdc', direction: 'open', amountInRaw: 10_000_000_000n, pools });
  const closeUsdc = quoteLocalApyPath({ marketKey: 'apyusd-usdc', direction: 'close', amountInRaw: 10_000n * 10n ** 18n, pools });
  const openApx = quoteLocalApyPath({ marketKey: 'apyusd-apxusd', direction: 'open', amountInRaw: 10_000n * 10n ** 18n, pools });
  const elapsed = performance.now() - t0;
  assert.equal(openUsdc.ok, true);
  assert.equal(closeUsdc.ok, true);
  assert.equal(openApx.ok, true);
  assert.ok(openUsdc.expectedOutRaw > 0n && closeUsdc.expectedOutRaw > 0n && openApx.expectedOutRaw > 0n);
  assert.ok(elapsed < 50, `本地纯 BigInt 数学报价须亚毫秒完成（实测 ${elapsed.toFixed(2)}ms）`);
});

test('flash-loop-math：apyUSD 全净值口径、周末投影 LTV、IRM 90% 拐点、报价后 LTV 二次校核、Net EV (E*, F*) 与动态小费', () => {
  // 1) apyUSD 全净值口径：apyExecPriceUsd / (effectiveAnchorCr * vaultRate)
  const navUsdc = computeApyFullNavMetrics({
    marketKey: 'apyusd-usdc',
    apyExecPrice: 0.945, // 相对 1.00 * 1.05 = 1.05 折价精确 10%
    effectiveAnchorCr: 1.0,
    vaultRate18: 1_050_000_000_000_000_000n,
  });
  assert.equal(navUsdc.ok, true);
  assert.ok(Math.abs(navUsdc.navRatio - 0.9) < 1e-6);
  assert.ok(Math.abs(navUsdc.discountPct - 10) < 1e-4);

  const navApx = computeApyFullNavMetrics({
    marketKey: 'apyusd-apxusd',
    apyExecPrice: 1.0, // 相对 1.05 vaultRate 折价 4.7619%，忽略 effectiveAnchorCr（零 STRC 敞口）
    effectiveAnchorCr: 0.85,
    vaultRate18: 1_050_000_000_000_000_000n,
  });
  assert.equal(navApx.ok, true);
  assert.ok(Math.abs(navApx.navRatio - 1 / 1.05) < 1e-4);

  // 2) 周末/休市投影 LTV（P0-3）：STRC 跌使 effectiveAnchorCr 低于 cappedCr 时严格放大 LTV，上涨时不缩减
  assert.ok(Math.abs(computeProjectedLtvPct(72, 0.96, 0.84) - 72 * (0.96 / 0.84)) < 1e-9);
  assert.equal(computeProjectedLtvPct(72, 0.96, 0.99), 72);
  assert.equal(computeProjectedLtvBps(7200n, 0.9, 0.8), 8100);

  // 3) Morpho AdaptiveCurveIRM 90% 拐点 4x 陡峭曲线与 u_post <= 92% 护栏
  assert.equal(computePostTradeUtilizationBps(1_000_000n, 900_000n, 20_000n), 9200);
  assert.equal(maxBorrowForUtilizationBps(1_000_000n, 900_000n, 9200), 20_000n);
  const apyAt90 = estimatePostTradeBorrowApyPct(10, 1_000_000n, 900_000n, 0n);
  const apyAt100 = estimatePostTradeBorrowApyPct(10, 1_000_000n, 900_000n, 100_000n);
  assert.ok(Math.abs(apyAt90 - 10) < 1e-6);
  assert.ok(Math.abs(apyAt100 - 46.41) < 1e-6, '连续利率乘四，复利年化为 1.1^4 - 1');
  assert.ok(Math.abs(estimatePostTradeBorrowApyPct(10, 0n, 0n, 1n) - 46.41) < 1e-6);
  assert.ok(Math.abs(estimatePostTradeBorrowApyPct(10, 1_000_000n, 900_000n, 20_000n)
    - (1.1 ** 1.6 - 1) * 100) < 1e-6);
  assert.ok(borrowRatePerSecondToApyPct(3_170_979_198n) > 10); // ~10% APR -> ~10.5% APY

  // 4) S3 报价后 LTV 二次校核：捕获大单滑点触发 MarginalLtvExceeded 并给出安全缩减闪电贷建议
  const postBad = verifyQuotePostLtvAndDiscount({
    marketKey: 'apyusd-usdc',
    equityLoanRaw: 2_000_000_000n,
    flashAmountLoanRaw: 6_000_000_000n,
    expectedColOut18: 8_500n * 10n ** 18n, // 均价 0.9412 (< 1.05 -> 折价 10.36%)
    minColOut18: 8_400n * 10n ** 18n, // maxBorrow @ 65% LTV, oracle=1.05 -> 5733 USDC < 6000 USDC！
    morphoOraclePrice: 1_050_000_000_000_000_000_000_000n, // 1.05e24
    targetOracleLtvCapBps: 6500,
    vaultMaxLtvBps: 6800,
    effectiveAnchorCr: 1.0,
    vaultRate18: 1_050_000_000_000_000_000n,
    minDiscountPct: 8,
    maxDiscountPct: 22,
  });
  assert.equal(postBad.ok, false);
  assert.equal(postBad.discountOk, true);
  assert.equal(postBad.ltvOkAtMinOut, false);
  assert.ok(postBad.recommendedFlashLoanRaw < 6_000_000_000n && postBad.recommendedFlashLoanRaw > 5_700_000_000n);

  const dynMin = computeDynamicMinOutRaw({
    expectedOutRaw: 10_000n,
    maxSlippageBps: 80,
    breakEvenMinOutRaw: 9_950n,
  });
  assert.equal(dynMin.ok, true);
  assert.equal(dynMin.minOutRaw, 9_950n, '动态滑点不得低于盈亏平衡产出');

  // 5) S3/A1 Net EV 全局最优 (E*, F*) 求解器：深砸盘自动放大仓位吃满正 EV 深度并严守 u_post <= 92%
  const deepPools = makeSampleLocalPools({ apxDiscount: true, shallow: false });
  const opt = solveOptimalFlashLoopSize({
    marketKey: 'apyusd-usdc',
    pools: deepPools,
    effectiveAnchorCr: 1.0,
    cappedCr: 1.0,
    morphoOraclePrice: 1_050_000_000_000_000_000_000_000n,
    targetSafeLtvBps: 6500,
    vaultMaxLtvBps: 6800,
    preferredEquityLoanRaw: 2_000_000_000n,
    maxEquityLoanRaw: 20_000_000_000n,
    vaultCurrentDebtLoanRaw: 0n,
    vaultMaxTotalDebtLoanRaw: 200_000_000_000n,
    morphoAvailableLoanRaw: 500_000_000_000n,
    morphoTotalSupplyLoanRaw: 1_000_000_000_000n,
    morphoTotalBorrowLoanRaw: 880_000_000_000n, // 88% -> 92% 拐点最多再借 $40k！
    morphoLiquidityBufferPct: 85,
    maxPostUtilizationBps: 9_200,
    currentBorrowApyPct: 12,
    expectedHoldDays: 3,
    targetExitCrRatioPct: 97,
    minDiscountPct: 5,
    maxDiscountPct: 30,
    maxSlippageBps: 80,
    gasCostUsd: 8,
    minNetEvUsd: 5,
  });
  assert.equal(opt.ok, true, opt.reason ?? '应找到正 EV 最优解');
  assert.ok(opt.equityLoanRaw > 2_000_000_000n, '大砸盘应自动放大 E* 超过固定 $2k');
  assert.ok(opt.flashAmountLoanRaw <= 40_000_000_000n, '严守 u_post <= 92% 拐点护栏');
  assert.ok(opt.postUtilizationBps <= 9_200);
  assert.ok(opt.netEvUsd > 100);

  // 平衡无折价池 0ms 预筛直接拒绝
  const calmOpt = solveOptimalFlashLoopSize({
    marketKey: 'apyusd-usdc',
    pools: makeSampleLocalPools({ apxDiscount: false }),
    effectiveAnchorCr: 1.0,
    cappedCr: 1.0,
    morphoOraclePrice: 1_050_000_000_000_000_000_000_000n,
    targetSafeLtvBps: 6500,
    vaultMaxLtvBps: 6800,
    preferredEquityLoanRaw: 2_000_000_000n,
    maxEquityLoanRaw: 20_000_000_000n,
    vaultCurrentDebtLoanRaw: 0n,
    vaultMaxTotalDebtLoanRaw: 200_000_000_000n,
    morphoAvailableLoanRaw: 500_000_000_000n,
    morphoTotalSupplyLoanRaw: 1_000_000_000_000n,
    morphoTotalBorrowLoanRaw: 500_000_000_000n,
    morphoLiquidityBufferPct: 85,
    currentBorrowApyPct: 12,
    targetExitCrRatioPct: 97,
    minDiscountPct: 8,
    maxDiscountPct: 22,
    maxSlippageBps: 80,
    gasCostUsd: 8,
  });
  assert.equal(calmOpt.ok, false);
  assert.match(calmOpt.reason ?? '', /低于最低触发线/);

  // 极端 >50% 崩盘池：0ms 预筛立即触发防接飞刀 maxDiscountPct 拦截
  const knifeOpt = solveOptimalFlashLoopSize({
    marketKey: 'apyusd-usdc',
    pools: makeSampleLocalPools({ fallingKnife: true }),
    effectiveAnchorCr: 1.0,
    cappedCr: 1.0,
    morphoOraclePrice: 1_050_000_000_000_000_000_000_000n,
    targetSafeLtvBps: 6500,
    vaultMaxLtvBps: 6800,
    preferredEquityLoanRaw: 2_000_000_000n,
    maxEquityLoanRaw: 20_000_000_000n,
    vaultCurrentDebtLoanRaw: 0n,
    vaultMaxTotalDebtLoanRaw: 200_000_000_000n,
    morphoAvailableLoanRaw: 500_000_000_000n,
    morphoTotalSupplyLoanRaw: 1_000_000_000_000n,
    morphoTotalBorrowLoanRaw: 500_000_000_000n,
    morphoLiquidityBufferPct: 85,
    currentBorrowApyPct: 12,
    targetExitCrRatioPct: 97,
    minDiscountPct: 8,
    maxDiscountPct: 22,
    maxSlippageBps: 80,
    gasCostUsd: 8,
  });
  assert.equal(knifeOpt.ok, false);
  assert.match(knifeOpt.reason ?? '', /超过防接飞刀上限/);

  // 借款利率与可用流动性不再设硬门槛：交给求解器按交易后借款利率扣持有期利息后判断
  const solverBase = {
    marketKey: 'apyusd-usdc' as const,
    pools: deepPools,
    effectiveAnchorCr: 1.0,
    cappedCr: 1.0,
    morphoOraclePrice: 1_050_000_000_000_000_000_000_000n,
    targetSafeLtvBps: 6500,
    vaultMaxLtvBps: 6800,
    preferredEquityLoanRaw: 2_000_000_000n,
    maxEquityLoanRaw: 2_000_000_000n,
    vaultCurrentDebtLoanRaw: 0n,
    vaultMaxTotalDebtLoanRaw: 200_000_000_000n,
    morphoAvailableLoanRaw: 500_000_000_000n,
    morphoTotalSupplyLoanRaw: 1_000_000_000_000n,
    morphoTotalBorrowLoanRaw: 500_000_000_000n,
    morphoLiquidityBufferPct: 85,
    maxPostUtilizationBps: 9_200,
    currentBorrowApyPct: 12,
    expectedHoldDays: 3,
    targetExitCrRatioPct: 97,
    minDiscountPct: 5,
    maxDiscountPct: 30,
    maxSlippageBps: 80,
    gasCostUsd: 8,
  };
  const lowApyOpt = solveOptimalFlashLoopSize(solverBase);
  assert.equal(lowApyOpt.ok, true, lowApyOpt.reason ?? '');
  const existingCol = 10_000n * 10n ** 18n;
  const existingDebt = 7_500n * 1_000_000n;
  const aggregate = solveOptimalFlashLoopSize({
    ...solverBase, vaultCurrentDebtLoanRaw: existingDebt,
    vaultCurrentCollateralApy18: existingCol, debtRoundingReserveRaw: 2n,
  });
  assert.equal(aggregate.ok, true, aggregate.reason ?? '');
  assert.ok(aggregate.flashAmountLoanRaw < lowApyOpt.flashAmountLoanRaw);
  const worstCol = existingCol + aggregate.estimatedColOut18 * 9920n / 10_000n;
  const wholeValue = worstCol * solverBase.morphoOraclePrice / 10n ** 36n;
  assert.ok(existingDebt + aggregate.flashAmountLoanRaw + 2n <= wholeValue * 68n / 100n);
  // 旧仓需先填上 720 USDC 的额度缺口，借 50 可行，借 250 已超限。不可从 1.25 倍本金起扫而漏掉低杠杆区间。
  const narrow = solveOptimalFlashLoopSize({
    ...solverBase, maxEquityLoanRaw: 1_000_000_000n, preferredEquityLoanRaw: 1_000_000_000n,
    vaultCurrentCollateralApy18: existingCol, vaultCurrentDebtLoanRaw: 7_520_000_000n,
    morphoOraclePrice: 10n ** 24n, debtRoundingReserveRaw: 2n,
  });
  assert.equal(narrow.ok, true, narrow.reason ?? '');
  assert.ok(narrow.flashAmountLoanRaw >= 50_000_000n && narrow.flashAmountLoanRaw < 250_000_000n);
  const narrowValue = (existingCol + narrow.estimatedColOut18 * 9920n / 10_000n) / 10n ** 12n;
  assert.ok(7_520_000_000n + narrow.flashAmountLoanRaw + 2n <= narrowValue * 68n / 100n);
  const originalQuote = quoteLocalApyPath({
    marketKey: solverBase.marketKey, direction: 'open', amountInRaw: lowApyOpt.totalLoanRaw, pools: deepPools,
  });
  assert.equal(lowApyOpt.estimatedColOut18, originalQuote.expectedOutRaw);
  // 原池对象被更新时，下一次求解须使用新的余额和不变量。
  const previousBalances = deepPools.apxUsdcPool!.balances;
  deepPools.apxUsdcPool!.balances = makeSampleLocalPools({ apxDiscount: false }).apxUsdcPool!.balances;
  const balancedPlan = solveOptimalFlashLoopSize(solverBase);
  assert.equal(balancedPlan.ok, false);
  assert.match(balancedPlan.reason ?? '', /低于最低触发线/);
  deepPools.apxUsdcPool!.balances = previousBalances;
  const highApyOpt = solveOptimalFlashLoopSize({ ...solverBase, currentBorrowApyPct: 45 });
  assert.equal(highApyOpt.ok, true, highApyOpt.reason ?? '借款利率高于旧 30% 上限但仍正收益时应能开仓');
  assert.ok(highApyOpt.borrowInterestUsd > lowApyOpt.borrowInterestUsd, '高借款利率须多扣持有期利息');
  const linearBudget = Number(highApyOpt.flashAmountLoanRaw) / 1e6 * highApyOpt.postBorrowApyPct / 100 * 3 / 365;
  assert.ok(Math.abs(highApyOpt.borrowInterestUsd - linearBudget) < 1e-8, '开仓预算保留高利率时的保守线性计提');
  const smallLiquidityOpt = solveOptimalFlashLoopSize({ ...solverBase, morphoAvailableLoanRaw: 20_000_000_000n });
  assert.equal(smallLiquidityOpt.ok, true, smallLiquidityOpt.reason ?? '可借流动性低于旧 $100k 门槛但足够时应能开仓');
  const zeroLiquidityOpt = solveOptimalFlashLoopSize({ ...solverBase, morphoAvailableLoanRaw: 0n });
  assert.equal(zeroLiquidityOpt.ok, false);
  assert.equal(zeroLiquidityOpt.flashAmountLoanRaw, 0n);

  // 不经求解器的自动开仓路径用同一口径复核净期望收益：同一笔规模的结果须与求解器一致，极端借款利率下为负
  const fallbackEvBase = {
    marketKey: 'apyusd-usdc' as const,
    totalLoanRaw: lowApyOpt.totalLoanRaw,
    flashAmountLoanRaw: lowApyOpt.flashAmountLoanRaw,
    estimatedColOut18: lowApyOpt.estimatedColOut18,
    vaultRate18: deepPools.vaultRate18,
    effectiveAnchorCr: solverBase.effectiveAnchorCr,
    targetExitCrRatioPct: solverBase.targetExitCrRatioPct,
    currentBorrowApyPct: solverBase.currentBorrowApyPct,
    morphoTotalSupplyLoanRaw: solverBase.morphoTotalSupplyLoanRaw,
    morphoTotalBorrowLoanRaw: solverBase.morphoTotalBorrowLoanRaw,
    gasCostUsd: solverBase.gasCostUsd,
    loanTokenPriceUsd: 1,
    hedgeEnabled: true,
    hedgeRatio: 0.8,
    strcFundingAnnualizedPct: 0,
    maxBribeUsd: 0,
  };
  const fallbackEv = estimateFlashLoopOpenNetEv(fallbackEvBase);
  assert.ok(Math.abs(fallbackEv.netEvUsd - lowApyOpt.netEvUsd) < 1e-6, `${fallbackEv.netEvUsd} vs ${lowApyOpt.netEvUsd}`);
  assert.equal(fallbackEv.minNetEvUsd, 5);
  const extremeApyEv = estimateFlashLoopOpenNetEv({ ...fallbackEvBase, currentBorrowApyPct: 3_000 });
  assert.ok(extremeApyEv.netEvUsd < extremeApyEv.minNetEvUsd, `极端借款利率下净期望收益应低于门槛，实际 ${extremeApyEv.netEvUsd}`);
  // 池子总量读不到时按拐点陡峭倍数保守估算交易后利率
  const noTotalsEv = estimateFlashLoopOpenNetEv({ ...fallbackEvBase, morphoTotalSupplyLoanRaw: null, morphoTotalBorrowLoanRaw: null });
  assert.ok(noTotalsEv.postBorrowApyPct > fallbackEv.postBorrowApyPct);
  assert.ok(noTotalsEv.netEvUsd < fallbackEv.netEvUsd);

  // 6) S4 + 红线 #5 动态 PriorityFee 与条件贿赂
  const calmFee = computeDynamicFeePlan({
    urgency: 'close_calm',
    dynamicEnabled: true,
    staticPriorityFeeWei: 3_000_000_000n,
    baseFeePerGasWei: 10_000_000_000n,
    networkPriorityFeeWei: 400_000_000n, // 0.4 gwei
    estimatedGas: 400_000n,
    ethPriceUsd: 3_000,
    maxGasWeiCap: 80_000_000_000n,
  });
  assert.equal(calmFee.priorityFeeWei, 500_000_000n, '常态平仓小费降至 0.5 gwei（省 83%）');
  assert.equal(calmFee.coinbaseBribeWei, 0n);

  const openBribeFee = computeDynamicFeePlan({
    urgency: 'open_competitive',
    dynamicEnabled: true,
    staticPriorityFeeWei: 3_000_000_000n,
    baseFeePerGasWei: 10_000_000_000n,
    networkPriorityFeeWei: 500_000_000n,
    estimatedGas: 400_000n,
    ethPriceUsd: 3_000,
    maxGasWeiCap: 80_000_000_000n,
    grossEdgeUsd: 500,
    discountPct: 14,
    maxBribeWeiCap: 15_000_000_000_000_000n, // 0.015 ETH
    useCoinbaseBribe: true,
  });
  assert.ok(openBribeFee.coinbaseBribeWei > 0n && openBribeFee.coinbaseBribeWei <= 15_000_000_000_000_000n);

  // 回归（#26）：高收益 open_competitive 利润驱动小费钳制至 maxGasWeiCap - baseFeePerGasWei，确保 baseFee + priorityFee <= maxGasWeiCap
  const openCappedFee = computeDynamicFeePlan({
    urgency: 'open_competitive',
    dynamicEnabled: true,
    staticPriorityFeeWei: 3_000_000_000n,
    baseFeePerGasWei: 10_000_000_000n, // 10 gwei
    networkPriorityFeeWei: 500_000_000n,
    estimatedGas: 400_000n,
    ethPriceUsd: 3_000,
    maxGasWeiCap: 80_000_000_000n, // 80 gwei
    grossEdgeUsd: 5_000, // 极高收益，未钳制前小费远超 80 gwei
    discountPct: 20,
    useCoinbaseBribe: false,
  });
  assert.equal(openCappedFee.priorityFeeWei, 70_000_000_000n, 'priorityFee 须钳制至 maxGasWeiCap - baseFee = 70 gwei');
  assert.equal(openCappedFee.maxFeePerGasWei, 80_000_000_000n);
  assert.ok(10_000_000_000n + openCappedFee.priorityFeeWei <= 80_000_000_000n);
});

// ============================================================================
// 7. 零 API 路由（Curve Router NG + PoolSwapAdapter）、Soft-Deadline 竞速与 Pendle Gas 扣费多路线
// ============================================================================

test('flash-loop-router：零 API Curve Router NG / PoolSwapAdapter 兜底、Soft-Deadline 收口、0ms 预筛与 Pendle 净产出选优', async () => {
  const pools = makeSampleLocalPools();
  const adapterAddr = '0x5555555555555555555555555555555555555555';

  // 1) 零 API Curve Router NG 0ms 构造 calldata，验证 selector = 0xc872a3c5 且 receiver 锁死金库地址
  const ngCand = await quoteCurveRouterNgRoute({
    direction: 'open',
    marketKey: 'apyusd-usdc',
    amountInRaw: 10_000_000_000n,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    localPools: pools,
  });
  assert.equal(ngCand.ok, true);
  assert.equal(ngCand.executable, true);
  assert.equal(ngCand.routerMode, 'curve_ng');
  assert.equal(ngCand.routerAddress, CURVE_ROUTER_NG_ROUTER);
  assert.ok(ngCand.routerData.startsWith('0xc872a3c5'));
  assert.ok(ngCand.routerData.endsWith(TEST_VAULT.slice(2).padStart(64, '0')));

  // 2) 零 API PoolSwapAdapter 0ms 构造 calldata（0xca644cbb，支持 apyusd-apxusd 零 STRC 市场）
  const adCand = await quotePoolSwapAdapterRoute({
    direction: 'open',
    marketKey: 'apyusd-apxusd',
    amountInRaw: 10_000n * 10n ** 18n,
    adapterAddress: adapterAddr,
    maxSlippageBps: 80,
    localPools: pools,
  });
  assert.equal(adCand.ok, true);
  assert.equal(adCand.executable, true);
  assert.equal(adCand.routerMode, 'adapter');
  assert.equal(adCand.routerAddress, adapterAddr);
  assert.ok(adCand.routerData.startsWith('0xca644cbb'));

  // 3) P1-11 + S2：ParaSwap 挂起 2s + Pendle 返回 500 -> Curve Router NG 在 Soft-Deadline (80ms) 内直接胜出并中止慢路！
  const t0 = Date.now();
  const fallbackRace = await quoteBestFlashLoopRoute({
    direction: 'close',
    amountInRaw: 10_000n * 10n ** 18n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    allowCurveNg: true,
    allowParaswap: true,
    allowPendle: true,
    localPools: pools,
    softDeadlineMs: 80,
    timeoutMs: 2_000,
    fetchImpl: async (url, init) => {
      if (url.includes('paraswap.io')) {
        return await new Promise<Response>((_res, rej) => {
          init.signal?.addEventListener('abort', () => rej(new Error('soft_aborted')), { once: true });
        });
      }
      return new Response('pendle down', { status: 500 });
    },
  });
  const dt = Date.now() - t0;
  assert.equal(fallbackRace.ok, true);
  assert.equal(fallbackRace.selected?.routerMode, 'curve_ng');
  assert.ok(dt < 600, `Soft-Deadline 须快速收口而非死等 2000ms（实测 ${dt}ms）`);

  // 4) 0ms 本地预筛未过门槛 -> 零外部 API 调用
  let externalCalls = 0;
  const preSkipped = await quoteBestFlashLoopRoute({
    direction: 'open',
    amountInRaw: 10_000_000_000n,
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    maxSlippageBps: 80,
    routerPreference: 'auto',
    localPools: pools,
    preScreenMinOutRaw: 999_999n * 10n ** 18n,
    skipExternalOnLocalPreScreenFail: true,
    fetchImpl: async () => { externalCalls += 1; return jsonResponse({}); },
  });
  assert.equal(preSkipped.ok, false);
  assert.equal(preSkipped.preScreenedOut, true);
  assert.equal(externalCalls, 0);

  // 5) S4 修复：Pendle 多路线按扣 (baseFee + priorityFee) * gas 后的 netOutRaw 选优而非盲选毛产出最高
  const pdHighGasData = encodeTestPendleSwapData({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 10_000n * 10n ** 18n,
    minOut: (10_530_000_000n * 9920n) / 10_000n,
  });
  const pdLowGasData = encodeTestPendleSwapData({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 10_000n * 10n ** 18n,
    minOut: (10_500_000_000n * 9920n) / 10_000n,
  });
  const pendleNetBest = await quotePendleV4Route({
    direction: 'close',
    amountInRaw: 10_000n * 10n ** 18n,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    baseFeePerGasWei: 80_000_000_000n,
    priorityFeeWei: 20_000_000_000n, // 100 gwei
    ethPriceUsd: 3_000, // 500k gas 差额 = $150
    fetchImpl: async () => jsonResponse({
      action: 'convert',
      routes: [
        {
          // 毛产出略高 $30 但多耗 500k Gas ($150) -> 净产出更差
          tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: pdHighGasData, gas: '1000000' },
          outputs: [{ token: APYX_CONTRACTS.usdc, amount: '10530000000' }],
        },
        {
          // 毛产出略低 $30 但仅耗 500k Gas -> 净产出反超 $120！
          tx: { to: FLASH_LOOP_CONTRACTS.pendleV4, value: '0', data: pdLowGasData, gas: '500000' },
          outputs: [{ token: APYX_CONTRACTS.usdc, amount: '10500000000' }],
        },
      ],
    }, 201),
  });
  assert.equal(pendleNetBest.ok, true);
  assert.equal(pendleNetBest.expectedOutRaw, 10_500_000_000n, 'Pendle 多路线应选中扣 Gas 后净产出更高的低耗 Gas 路线');
  assert.equal(pendleNetBest.routerData, pdLowGasData);
});

// ============================================================================
// 8. WS newHeads 完整区块头透传 + 同高重组重评 + Curve TokenExchange 日志监听（S1 + R10）
// ============================================================================

test('createBlockHeadWatcher：透传 newHeads 完整区块头、同高异哈希重组重评与 Curve TokenExchange 毫秒日志监听', () => {
  FakeWebSocket.instances = [];
  const receivedHeads: BlockHeadInfo[] = [];
  const swapLogs: CurveSwapLogEvent[] = [];
  const coder = AbiCoder.defaultAbiCoder();

  const watcher = createBlockHeadWatcher({
    wsUrl: 'wss://eth-ws.example.com/ws',
    WebSocketImpl: FakeWebSocket,
    now: () => 0x69345000 * 1000 + 15_000,
    readLatestBlock: async () => null,
    onNewBlock: (_n, _at, _src, head) => {
      if (head) receivedHeads.push(head);
    },
    onSwapLog: ev => {
      swapLogs.push(ev);
    },
  });

  watcher.start();
  const ws = FakeWebSocket.instances[0]!;
  ws.emitOpen();
  assert.equal(ws.sent.length, 1, '建连首帧应先校验 eth_chainId');
  const cidReq = JSON.parse(ws.sent[0]!) as { id: number; method: string };
  assert.equal(cidReq.method, 'eth_chainId');
  ws.emitMessage({ jsonrpc: '2.0', id: cidReq.id, result: '0x1' });
  assert.equal(ws.sent.length, 3, 'chainId 校验通过后同时发送 newHeads 与 Curve TokenExchange logs 订阅');
  const headsSub = JSON.parse(ws.sent[1]!) as { id: number; params: unknown[] };
  const logsSub = JSON.parse(ws.sent[2]!) as { id: number; params: [string, { address: string[]; topics: string[] }] };
  assert.deepEqual(headsSub.params, ['newHeads']);
  assert.equal(logsSub.params[0], 'logs');
  assert.deepEqual(logsSub.params[1].topics, [CURVE_TOKEN_EXCHANGE_TOPIC]);

  ws.emitMessage({ jsonrpc: '2.0', id: headsSub.id, result: '0xsub_heads' });
  ws.emitMessage({ jsonrpc: '2.0', id: logsSub.id, result: '0xsub_logs' });
  assert.equal(watcher.getStatus().logsSubscribed, true);

  // 透传完整区块头（hash/timestamp/baseFeePerGasWei）
  const hashA = '0x' + 'aa'.repeat(32);
  const hashB = '0x' + 'bb'.repeat(32);
  ws.emitMessage({
    jsonrpc: '2.0',
    method: 'eth_subscription',
    params: {
      subscription: '0xsub_heads',
      result: { number: '0x100', hash: hashA, timestamp: '0x69345000', baseFeePerGas: '0x3b9aca00' },
    },
  });
  // 同高同哈希去重
  ws.emitMessage({
    jsonrpc: '2.0',
    method: 'eth_subscription',
    params: {
      subscription: '0xsub_heads',
      result: { number: '0x100', hash: hashA, timestamp: '0x69345000', baseFeePerGas: '0x3b9aca00' },
    },
  });
  // R10：同高异哈希 1 块重组重新触发！
  ws.emitMessage({
    jsonrpc: '2.0',
    method: 'eth_subscription',
    params: {
      subscription: '0xsub_heads',
      result: { number: '0x100', hash: hashB, timestamp: '0x6934500c', baseFeePerGas: '0x77359400' },
    },
  });
  assert.equal(receivedHeads.length, 2);
  assert.equal(receivedHeads[0]!.hash, hashA);
  assert.equal(receivedHeads[0]!.baseFeePerGasWei, 1_000_000_000n);
  assert.equal(receivedHeads[1]!.hash, hashB);
  assert.equal(receivedHeads[1]!.baseFeePerGasWei, 2_000_000_000n);

  // Curve TokenExchange 砸盘日志推送 + removed=true 过滤
  const buyerTopic = '0x' + '0'.repeat(24) + TEST_OPERATOR.slice(2);
  const logData = coder.encode(['int128', 'uint256', 'int128', 'uint256'], [0, 250_000n * 10n ** 18n, 1, 225_000_000_000n]);
  ws.emitMessage({
    jsonrpc: '2.0',
    method: 'eth_subscription',
    params: {
      subscription: '0xsub_logs',
      result: {
        address: APYX_CONTRACTS.curveApxUsdc,
        topics: [CURVE_TOKEN_EXCHANGE_TOPIC, buyerTopic],
        data: logData,
        blockNumber: '0x100',
        removed: false,
      },
    },
  });
  ws.emitMessage({
    jsonrpc: '2.0',
    method: 'eth_subscription',
    params: {
      subscription: '0xsub_logs',
      result: {
        address: APYX_CONTRACTS.curveApxUsdc,
        topics: [CURVE_TOKEN_EXCHANGE_TOPIC, buyerTopic],
        data: logData,
        blockNumber: '0x100',
        removed: true,
      },
    },
  });
  assert.equal(swapLogs.length, 1, 'removed=true 日志须过滤不误触发');
  assert.equal(swapLogs[0]!.soldId, 0);
  assert.equal(swapLogs[0]!.boughtId, 1);
  assert.equal(swapLogs[0]!.tokensSoldRaw, 250_000n * 10n ** 18n);
  assert.equal(swapLogs[0]!.tokensBoughtRaw, 225_000_000_000n);
  assert.equal(decodeCurveSwapWsLog({ address: APYX_CONTRACTS.curveApxUsdc, topics: [CURVE_TOKEN_EXCHANGE_TOPIC], data: '0x' }, 0), null);
  watcher.stop();
});

// ============================================================================
// 9. mev-share.ts：Flashbots MEV-Share SSE 流解析、断线退避与 mev_sendBundle 同块 N Backrun
// ============================================================================

test('mev-share：SSE 提示筛选、分片流解析、L206 优雅取消与 mev_sendBundle 验签提交', async () => {
  const watchSet = new Set([APYX_CONTRACTS.curveApxUsdc.toLowerCase(), APYX_CONTRACTS.curveApyApx.toLowerCase()]);
  const targetHash = ('0x' + 'fe'.repeat(32)) as `0x${string}`;

  // 1) 过滤无关池，精准命中 Curve apxUSD/USDC TokenExchange 提示
  const ignored = parseMevShareHintPayload(
    JSON.stringify({ hash: targetHash, logs: [{ address: APYX_CONTRACTS.usdc, topics: [] }] }),
    watchSet,
    1000,
  );
  assert.equal(ignored, null);

  const matched = parseMevShareHintPayload(
    JSON.stringify({
      hash: targetHash,
      logs: [{ address: APYX_CONTRACTS.curveApxUsdc, topics: [CURVE_TOKEN_EXCHANGE_TOPIC] }],
    }),
    watchSet,
    1000,
  );
  assert.ok(matched);
  assert.equal(matched.hash, targetHash);
  assert.equal(matched.hasCurveSwapTopic, true);
  assert.deepEqual(matched.matchedPools, [APYX_CONTRACTS.curveApxUsdc.toLowerCase()]);

  // 2) SSE 流跨分片解析 + stop() 立即中止
  const seenHints: MevShareHintEvent[] = [];
  let streamCancelled = false;
  const encoder = new TextEncoder();
  const sseBody = new ReadableStream<Uint8Array>({
    start(controller) {
      const msg = `:ping\n\ndata: ${JSON.stringify({ hash: targetHash, txs: [{ to: APYX_CONTRACTS.curveApyApx, functionSelector: '0x3df02124' }] })}\n\n`;
      // 刻意拆成 2 片测试跨 chunk 拼接
      controller.enqueue(encoder.encode(msg.slice(0, 35)));
      controller.enqueue(encoder.encode(msg.slice(35)));
    },
    cancel() {
      streamCancelled = true;
    },
  });
  const stream = createMevShareStream({
    sseUrl: 'https://mev-share.flashbots.net',
    fetchImpl: async () => new Response(sseBody, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    onHint: h => { seenHints.push(h); },
  });
  stream.start();
  await sleep(40);
  assert.equal(seenHints.length, 1);
  assert.equal(seenHints[0]!.hash, targetHash);
  stream.stop();
  await sleep(10);
  assert.equal(stream.isRunning(), false);
  assert.equal(streamCancelled, true);

  // 3) mev_sendBundle 同块 N Backrun 构造与 EIP-191 验签提交
  const payload = buildMevShareBackrunPayload({
    targetTxHash: targetHash,
    backrunRawTx: SAMPLE_RAW_TX,
    targetBlockNumber: 26_572_200,
    maxBlockNumber: 26_572_201,
    refundPercent: 50,
  });
  assert.equal(payload.version, 'v0.1');
  assert.equal(payload.inclusion.block, '0x19575a8');
  assert.equal(payload.inclusion.maxBlock, '0x19575a9');
  assert.deepEqual(payload.body, [{ hash: targetHash }, { tx: SAMPLE_RAW_TX, canRevert: false }]);
  assert.deepEqual(payload.validity, { refund: [{ bodyIdx: 0, percent: 50 }] });

  const idWallet = new Wallet(TEST_IDENTITY_PK);
  const subOk = await submitMevShareBackrunBundle({
    targetTxHash: targetHash,
    backrunRawTx: SAMPLE_RAW_TX,
    backrunTxHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    identityPrivateKey: TEST_IDENTITY_PK,
    fetchImpl: async (_url, init) => {
      const rawBody = String(init.body);
      const sigHdr = (init.headers as Record<string, string>)['X-Flashbots-Signature']!;
      const [addr, sig] = sigHdr.split(':');
      assert.equal(verifyMessage(ethersId(rawBody), sig!).toLowerCase(), idWallet.address.toLowerCase());
      assert.equal(addr, idWallet.address.toLowerCase());
      const parsed = JSON.parse(rawBody) as { method: string };
      assert.equal(parsed.method, 'mev_sendBundle');
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0xmev_share_bundle_1' } });
    },
  });
  assert.equal(subOk.ok, true);
  assert.equal(subOk.disposition, 'accepted');
  assert.equal(subOk.bundleHash, '0xmev_share_bundle_1');

  const sub503 = await submitMevShareBackrunBundle({
    targetTxHash: targetHash,
    backrunRawTx: SAMPLE_RAW_TX,
    backrunTxHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    identityPrivateKey: TEST_IDENTITY_PK,
    fetchImpl: async () => new Response('down', { status: 503 }),
  });
  assert.equal(sub503.ok, false);
  assert.equal(sub503.disposition, 'unknown');
});

// ============================================================================
// 10. 多 RPC 故障转移与防裂脑高水位 + 同块单批内联读取 + P2-13 身份密钥隔离 + P2-12 互斥与 v2 Owner 动作
// ============================================================================

test('flash-loop-wallet：P2-13 禁止复用 operatorPrivateKey、多 RPC 防裂脑故障转移、单批内联 Curve/IRM 读取与 v2 Owner 互斥校验', async () => {
  // 1) P2-13：显式把 flashbotsIdentityKey 设成 operatorPrivateKey 被拒；缺省时内存生成独立临时密钥且稳定复用
  assert.throws(
    () => parseFlashLoopWalletSetup({
      operatorPrivateKey: TEST_OP_PK,
      flashbotsIdentityKey: TEST_OP_PK,
      vaultAddress: TEST_VAULT,
      expectedOwner: TEST_OWNER_ADDR,
      expectedCodeHash: TEST_EXPECTED_CODE_HASH,
      marketId: TEST_MARKET_ID,
    }, []),
    /完全独立/,
  );
  const eph1 = flashLoopIdentityPrivateKey({ operatorPrivateKey: TEST_OP_PK, vaultAddress: TEST_VAULT });
  const eph2 = flashLoopIdentityPrivateKey({ operatorPrivateKey: TEST_OP_PK, vaultAddress: TEST_VAULT });
  assert.notEqual(eph1, TEST_OP_PK, '缺省绝不回退复用 operatorPrivateKey');
  assert.equal(eph1, eph2, '同一金库+Operator 在进程内复用同一临时身份密钥');

  // 支持 apyUSD/apxUSD 零 STRC 市场与多 RPC / adapterAddress 绑定
  const apxSetup = parseFlashLoopWalletSetup({
    operatorPrivateKey: TEST_OP_PK,
    vaultAddress: TEST_VAULT,
    expectedOwner: TEST_OWNER_ADDR,
    expectedCodeHash: TEST_EXPECTED_CODE_HASH,
    marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId,
    rpcUrl: 'https://rpc1.example.com',
    rpcUrls: ['https://rpc2.example.com', 'https://rpc3.example.com'],
    adapterAddress: '0x5555555555555555555555555555555555555555',
  }, []);
  assert.equal(apxSetup.marketKey, 'apyusd-apxusd');
  const resolvedUrls = resolveFlashLoopRpcUrls(apxSetup.wallet, ['https://rpc4.example.com']);
  assert.equal(resolvedUrls[0], 'https://rpc1.example.com');
  assert.equal(resolvedUrls[1], 'https://rpc2.example.com');
  assert.ok(resolvedUrls.includes('https://rpc4.example.com'));

  // 2) 多 RPC 故障转移与防裂脑高水位（P1-12 / R7）
  const nowSec = Math.floor(Date.now() / 1000);
  const callLog: string[] = [];
  const failoverRpc = createFailoverFlashLoopRpc({
    urls: ['https://primary.example.com', 'https://lagging.example.com', 'https://healthy.example.com'],
    initialHighWatermark: 20_000_100,
    createClient: url => ({
      async request(method) {
        callLog.push(`${new URL(url).hostname}:${method}`);
        if (url.includes('primary')) throw new Error('network down');
        if (url.includes('lagging')) {
          return { number: '0x' + (20_000_050).toString(16), timestamp: '0x' + nowSec.toString(16) }; // 低于高水位 -> 拒绝裂脑！
        }
        return { number: '0x' + (20_000_105).toString(16), timestamp: '0x' + nowSec.toString(16) };
      },
      async batch(calls) {
        return calls.map(c => ({
          ok: true as const,
          result: c.method === 'eth_chainId' ? '0x1' : c.method === 'eth_getCode' ? '0x6001' : '0x',
        }));
      },
    }),
  });
  const headObj = await failoverRpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
  assert.equal(headObj.number, '0x' + (20_000_105).toString(16));
  assert.equal(failoverRpc.activeEndpointLabel(), 'healthy.example.com');
  assert.equal(failoverRpc.getHighWatermark(), 20_000_105);
  assert.deepEqual(callLog, [
    'primary.example.com:eth_getBlockByNumber',
    'lagging.example.com:eth_getBlockByNumber',
    'healthy.example.com:eth_getBlockByNumber',
  ]);

  // 3) S1：透传 WS newHeads 区块头 -> 单批 1-RTT 完成全量读取并内联解码 Curve 双池 + Morpho IRM
  const iface = new Interface(MORPHO_LOOP_ABI);
  const coder = AbiCoder.defaultAbiCoder();
  const g = DEFAULT_FLASH_LOOP_GUARD_CONFIG;
  const encState = iface.encodeFunctionResult('getState', [
    TEST_OWNER_ADDR, '0x0000000000000000000000000000000000000000', TEST_OP_ADDR, false,
    APYX_CONTRACTS.morphoBlue, TEST_MARKET_ID, APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd,
    6, 18, APYX_MORPHO_MARKET_PARAMS.lltv,
    g.maxBuyPrice, g.minSellPrice, g.emergencyMinSellPrice, g.maxLtvBps, g.emergencyLtvBps,
    g.maxTotalDebt, g.maxDebtIncreasePerTx, g.maxEquityPerTx, g.maxEquityTopUpPerTx,
    10_000_000_000n, g.maxBribeWei, g.allowOperatorDeLoop,
  ]);
  const encPos = iface.encodeFunctionResult('getPositionState', [0n, 0n, 0n, 1_050_000_000_000_000_000_000_000n, 0n, 0n, 5_000_000_000n, 0n, 500_000_000_000n]);
  const u256 = (v: bigint) => ({ success: true, returnData: coder.encode(['uint256'], [v]) });
  const round = (ans: bigint, ts: bigint) => ({ success: true, returnData: coder.encode(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [1n, ans, ts, ts, 1n]) });
  const morphoMkt = {
    success: true,
    returnData: coder.encode(['uint128', 'uint128', 'uint128', 'uint128', 'uint128', 'uint128'], [
      1_000_000_000_000n, 1_000_000_000_000n, 850_000_000_000n, 850_000_000_000n, BigInt(nowSec - 60), 0n,
    ]),
  };
  const rateAtTargetItem = { success: true, returnData: coder.encode(['int256'], [3_170_979_198n]) }; // ~10% APR at target
  const fullMcResult = coder.encode(
    ['tuple(bool success,bytes returnData)[]'],
    [[
      u256(1_000_000_000_000_000_000n), // [0] op ETH
      u256(0n), // [1] vault ETH
      u256(0n), // [2] vault apx
      u256(1_050_000_000_000_000_000n), // [3] vaultRate 1.05
      round(100_000_000n, BigInt(nowSec - 30)), // [4] CR 1.00
      // [5..11] Curve apxUSD/USDC
      u256(200n), u256(4_000_000n), u256(20_000_000_000n),
      u256(900_000n * 10n ** 18n), u256(400_000_000_000n),
      u256(1_080n * 10n ** 18n), u256(925_000_000n),
      // [12..18] Curve apyUSD/apxUSD
      u256(100n), u256(4_000_000n), u256(20_000_000_000n),
      u256(400_000n * 10n ** 18n), u256(400_000n * 10n ** 18n),
      u256(952n * 10n ** 18n), u256(1_050n * 10n ** 18n),
      // [19..20] Morpho market + rateAtTarget
      morphoMkt, rateAtTargetItem,
      // [21..24] apyUSD totalAssets/Supply, STRC oracle, apxUSD totalSupply
      u256(10_500_000n * 10n ** 18n), u256(10_000_000n * 10n ** 18n),
      round(95_000_000_00n, BigInt(nowSec - 15)), u256(50_000_000n * 10n ** 18n),
    ]],
  );
  void encodeAdaptiveCurveRateAtTarget;
  let batchCount = 0;
  const singleRttRpc: RpcClient = {
    async request() { throw new Error('unused'); },
    async batch(calls) {
      batchCount += 1;
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x2' };
        if (c.method === 'eth_getCode') return { ok: true, result: TEST_MOCK_RUNTIME_CODE };
        if (c.method === 'eth_call') {
          const callObj = c.params[0] as { to: string; data: string };
          if (callObj.to.toLowerCase() === APYX_CONTRACTS.multicall3.toLowerCase()) return { ok: true, result: fullMcResult };
          const d = callObj.data.toLowerCase();
          if (d === encodeGetStateCall()) return { ok: true, result: encState };
          if (d === encodeGetPositionStateCall()) return { ok: true, result: encPos };
          return { ok: true, result: coder.encode(['bool'], [true]) };
        }
        return { ok: false, error: new RpcError(-32601, 'unexpected', null) };
      });
    },
  };
  const fastState = await readFlashLoopOnchainState(
    singleRttRpc, TEST_VAULT, TEST_OP_ADDR, TEST_EXPECTED_CODE_HASH, TEST_MARKET_ID, Date.now,
    {
      blockHeader: {
        number: 26_572_200,
        hash: '0x' + '11'.repeat(32),
        parentHash: null,
        timestamp: nowSec * 1000,
        baseFeePerGasWei: 1_000_000_000n,
      },
      adapterAddress: '0x5555555555555555555555555555555555555555',
    },
  );
  assert.equal(batchCount, 1, '透传 WS newHeads 后仅用 1 次批量 RTT 完成全部同块读取（S1）');
  assert.equal(fastState.curveNgAllowed, true);
  assert.equal(fastState.adapterAllowed, true);
  assert.ok(fastState.inlineLocalPools, '同块内联采集本地 0ms Curve 双池数学参数');
  assert.ok(fastState.inlineBorrowApyPct != null && fastState.inlineBorrowApyPct > 0, '同块直算 Morpho IRM borrowApy');
  assert.equal(fastState.vaultState?.remainingEquityBudget, 10_000_000_000n);
  assert.equal(fastState.inlineApxTotalSupply18, (50_000_000n * 10n ** 18n).toString());

  // 4) P2-12 互斥同义金额字段拦截 + v2 Owner 新动作（setRemainingEquityBudget / addEquityBudget / ownerWithdrawCollateral(max)）
  const ctx = { vaultAddress: TEST_VAULT, operatorAddress: TEST_OP_ADDR };
  assert.throws(
    () => buildFlashLoopOwnerCalldata({ action: 'ownerWithdrawCollateral', amount: '10', assets: '10000', to: TEST_OWNER_ADDR }, ctx),
    /互斥金额字段/,
  );
  assert.throws(
    () => buildFlashLoopOwnerCalldata({
      action: 'ownerDeLoop',
      repayShares: '0',
      withdrawCollateral: '1000',
      withdrawCollateralApy: '1000',
      minLoanOut: '100',
      router: FLASH_LOOP_CONTRACTS.curveRouterNg,
      routerData: '0xc872a3c500',
      deadlineBlock: '26572999',
    }, ctx),
    /同义金额字段/,
  );
  const maxWithdraw = buildFlashLoopOwnerCalldata({ action: 'ownerWithdrawCollateral', withdrawAll: true, to: TEST_OWNER_ADDR }, ctx);
  assert.equal(maxWithdraw.data, iface.encodeFunctionData('ownerWithdrawCollateral', [MORPHO_LOOP_UINT256_MAX, TEST_OWNER_ADDR]).toLowerCase());
  const setBudget = buildFlashLoopOwnerCalldata({ action: 'setRemainingEquityBudget', expectedBudget: '0', newBudget: '20000000000' }, ctx);
  assert.equal(setBudget.data, iface.encodeFunctionData('setRemainingEquityBudget', [0n, 20_000_000_000n]).toLowerCase());
  const addBudget = buildFlashLoopOwnerCalldata({ action: 'addEquityBudget', delta: '5000000000' }, ctx);
  assert.equal(addBudget.data, iface.encodeFunctionData('addEquityBudget', [5_000_000_000n]).toLowerCase());
  assert.ok(APYX_MORPHO_APY_APX_MARKET_PARAMS.oracle.startsWith('0x770661ee'));
});

test('R3 回归 [P2-3 / P3-3]：dynamicFee 贿赂必须在 eth_estimateGas 前带入 msg.value 模拟，且 private_tx 严判 null/false/空串为 unknown', async () => {
  // 1) P2-3：options.dynamicFee 产出 coinbaseBribeWei > 0 时，必须在 eth_estimateGas 之前锁定并带入 value，且估算后绝不回写
  const observedEstimateValues: string[] = [];
  let seenBatches = 0;
  function makeBribeSimRpc(opts: { revertOnNonZeroValue?: boolean; baseFeeHex?: string } = {}): RpcClient {
    return {
      async request() { throw new Error('unused'); },
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        seenBatches += 1;
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
          if (c.method === 'eth_getBlockByNumber') {
            return { ok: true, result: { number: '0x1957500', baseFeePerGas: opts.baseFeeHex ?? '0x2540be400' } }; // 10 gwei
          }
          if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x9' };
          if (c.method === 'eth_getBalance') return { ok: true, result: '0x2b5e3af16b1880000' }; // 50 ETH
          if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x3b9aca00' }; // 1 gwei
          if (c.method === 'eth_getCode') return { ok: true, result: TEST_MOCK_RUNTIME_CODE };
          if (c.method === 'eth_estimateGas') {
            const txObj = (c.params[0] ?? {}) as { value?: string };
            const valHex = txObj.value ?? '0x0';
            observedEstimateValues.push(valHex);
            if (opts.revertOnNonZeroValue && BigInt(valHex) > 0n) {
              return { ok: false, error: new RpcError(3, 'execution reverted: BribeLimitExceeded', null) };
            }
            return { ok: true, result: '0xc3500' }; // 800k gas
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
  const dynBribeOpts = {
    maxGasGwei: 80,
    maxBribeWeiCap: 30_000_000_000_000_000n, // 0.03 ETH
    dynamicFee: {
      urgency: 'open_competitive' as const,
      dynamicEnabled: true,
      staticPriorityFeeWei: 2_000_000_000n,
      ethPriceUsd: 2_500,
      grossEdgeUsd: 500,
      discountPct: 16,
      useCoinbaseBribe: true,
    },
  };

  observedEstimateValues.length = 0;
  seenBatches = 0;
  const dynPlan = await planFlashLoopOperatorTx(
    makeBribeSimRpc(),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_flash_loop', params: loopParams },
    dynBribeOpts,
  );
  assert.ok(BigInt(dynPlan.bribeWei) > 0n, '动态费应产出正的 coinbaseBribeWei');
  assert.equal(observedEstimateValues.length, 1);
  assert.equal(
    BigInt(observedEstimateValues[0]!),
    BigInt(dynPlan.bribeWei),
    'eth_estimateGas 必须带入最终锁定 bribeWei 作为 msg.value 模拟，绝不估算后再回写',
  );
  assert.equal(dynPlan.tx.value, BigInt(dynPlan.bribeWei));

  // 若链上金库对带非零 msg.value 的模拟回滚（如 maxBribeWei 不足），必须在签名前即拦截
  observedEstimateValues.length = 0;
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeBribeSimRpc({ revertOnNonZeroValue: true }),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'execute_flash_loop', params: loopParams },
      dynBribeOpts,
    ),
    /链上预模拟回滚/,
  );
  assert.equal(observedEstimateValues.length, 1);
  assert.ok(BigInt(observedEstimateValues[0]!) > 0n);

  // 非 coinbaseBribe 动态费（如 close_calm）仍保持单批 1-RTT 且 value=0
  observedEstimateValues.length = 0;
  seenBatches = 0;
  const calmPlan = await planFlashLoopOperatorTx(
    makeBribeSimRpc(),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_flash_loop', params: loopParams },
    {
      maxGasGwei: 80,
      dynamicFee: {
        urgency: 'close_calm',
        dynamicEnabled: true,
        staticPriorityFeeWei: 2_000_000_000n,
        ethPriceUsd: 2_500,
        useCoinbaseBribe: false,
      },
    },
  );
  assert.equal(seenBatches, 1);
  assert.equal(observedEstimateValues[0], '0x0');
  assert.equal(calmPlan.bribeWei, '0');
  assert.equal(calmPlan.tx.value, 0n);

  // 2) P3-3：private_tx 仅在 result === true 或非空字符串（含匹配 txHash）时判 accepted；null/false/空串/空对象判 unknown
  const privTrue = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'private_tx',
    builderEndpoints: ['https://rpc.titanbuilder.xyz'],
    fetchImpl: async () => jsonResponse({ jsonrpc: '2.0', id: 1, result: true }),
  });
  assert.equal(privTrue.ok, true);
  assert.equal(privTrue.acceptedCount, 1);
  assert.equal(privTrue.results[0]?.accepted, true);
  assert.equal(privTrue.results[0]?.disposition, 'accepted');

  const privMismatch = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    submitMode: 'private_tx',
    builderEndpoints: ['https://rpc.titanbuilder.xyz'],
    fetchImpl: async () => jsonResponse({ jsonrpc: '2.0', id: 1, result: '0x' + 'cd'.repeat(32) }),
  });
  assert.equal(privMismatch.ok, false);
  assert.equal(privMismatch.acceptedCount, 0);
  assert.equal(privMismatch.hasUnknownOutcome, true);
  assert.equal(privMismatch.allDeterministicRejected, false);
  assert.equal(privMismatch.results[0]?.disposition, 'unknown');

  for (const unconfirmedResult of [null, false, '', '   ', {}, 0]) {
    const res = await submitFlashLoopTransaction({
      rawTx: SAMPLE_RAW_TX,
      txHash: SAMPLE_TX_HASH,
      targetBlockNumber: 26_572_200,
      submitMode: 'private_tx',
      builderEndpoints: ['https://rpc.titanbuilder.xyz'],
      fetchImpl: async () => jsonResponse({ jsonrpc: '2.0', id: 1, result: unconfirmedResult }),
    });
    assert.equal(res.ok, false, `private_tx result=${JSON.stringify(unconfirmedResult)} 不得判 accepted`);
    assert.equal(res.acceptedCount, 0);
    assert.equal(res.hasUnknownOutcome, true);
    assert.equal(res.allDeterministicRejected, false);
    assert.equal(res.results[0]?.accepted, false);
    assert.equal(res.results[0]?.disposition, 'unknown');
  }
});

// ============================================================================
// 11. v0.206.0 审查修复回归（P1 #1 / P2 #2 / P2 #4 / P2 #5 / P2 #6）
// ============================================================================

test('P1 #1：public_rpc 多 RPC 故障转移广播保留逐节点结果，A 超时 + B 拒收必判 unknown，仅全拒收才判 rejected', async () => {
  // 1) Endpoint A 超时 + Endpoint B 明确拒收（insufficient funds）-> 必须判 unknown（绝不被 B 拒收覆盖）
  const rpcATimeoutBReject = createFailoverFlashLoopRpc({
    urls: ['https://rpc-a.example.com', 'https://rpc-b.example.com'],
    createClient: url => ({
      async request() {
        if (url.includes('rpc-a')) throw new RpcTransportError('RPC 请求超过 4000 毫秒');
        throw new RpcError(-32000, 'insufficient funds for gas * price + value', null);
      },
      async batch() { return []; },
    }),
  });
  const resMixed = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    nonce: 42,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: rpcATimeoutBReject,
  });
  assert.equal(resMixed.ok, false);
  assert.equal(resMixed.outcome, 'unknown');
  assert.equal(resMixed.hasUnknownOutcome, true);
  assert.equal(resMixed.allDeterministicRejected, false);
  assert.equal(resMixed.attemptedCount, 2);
  assert.equal(resMixed.txHash, SAMPLE_TX_HASH);
  assert.equal(resMixed.nonce, 42);
  assert.equal(resMixed.results.length, 2);
  assert.equal(resMixed.results[0]?.endpointLabel, 'rpc-a.example.com');
  assert.equal(resMixed.results[0]?.disposition, 'unknown');
  assert.equal(resMixed.results[1]?.endpointLabel, 'rpc-b.example.com');
  assert.equal(resMixed.results[1]?.disposition, 'rejected');

  // 直接经 request('eth_sendRawTransaction') 抛出结构化 FailoverBroadcastError
  await assert.rejects(
    () => rpcATimeoutBReject.request('eth_sendRawTransaction', [SAMPLE_RAW_TX]),
    (err: unknown) => {
      assert.ok(err instanceof FailoverBroadcastError);
      assert.equal(err.disposition, 'unknown');
      assert.equal(err.hasUnknownOutcome, true);
      assert.equal(err.allDeterministicRejected, false);
      assert.equal(err.attempts.length, 2);
      return true;
    },
  );

  // 2) Endpoint A 明确拒收 + Endpoint B 明确拒收 -> 全部确定性拒收才判 rejected
  const rpcAllReject = createFailoverFlashLoopRpc({
    urls: ['https://rpc-a.example.com', 'https://rpc-b.example.com'],
    createClient: url => ({
      async request() {
        if (url.includes('rpc-a')) throw new RpcError(-32000, 'insufficient funds for gas * price + value', null);
        throw new RpcError(-32000, 'max fee per gas less than block base fee', null);
      },
      async batch() { return []; },
    }),
  });
  const resAllRej = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    nonce: 42,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: rpcAllReject,
  });
  assert.equal(resAllRej.ok, false);
  assert.equal(resAllRej.outcome, 'rejected');
  assert.equal(resAllRej.hasUnknownOutcome, false);
  assert.equal(resAllRej.allDeterministicRejected, true);
  assert.equal(resAllRej.attemptedCount, 2);
  assert.equal(resAllRej.nonce, 42);
  assert.ok(resAllRej.results.every(r => r.disposition === 'rejected'));

  // 3) Endpoint A 超时 + Endpoint B 受理回显匹配哈希 -> ok=true, outcome=accepted，同时保留 A 的 unknown 诊断
  const rpcATimeoutBOk = createFailoverFlashLoopRpc({
    urls: ['https://rpc-a.example.com', 'https://rpc-b.example.com'],
    createClient: url => ({
      async request() {
        if (url.includes('rpc-a')) throw new RpcTransportError('RPC 连接失败：ECONNRESET');
        return SAMPLE_TX_HASH;
      },
      async batch() { return []; },
    }),
  });
  const resRecovered = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    nonce: 42,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: rpcATimeoutBOk,
  });
  assert.equal(resRecovered.ok, true);
  assert.equal(resRecovered.outcome, 'accepted');
  assert.equal(resRecovered.acceptedCount, 1);
  assert.equal(resRecovered.attemptedCount, 2);
  assert.equal(resRecovered.results[0]?.disposition, 'unknown');
  assert.equal(resRecovered.results[1]?.disposition, 'accepted');

  // 4) Endpoint A 回显错号 + Endpoint B 明确拒收 -> 仍判 unknown（L213）
  const rpcAMismatchBRej = createFailoverFlashLoopRpc({
    urls: ['https://rpc-a.example.com', 'https://rpc-b.example.com'],
    createClient: url => ({
      async request() {
        if (url.includes('rpc-a')) return '0x' + 'ef'.repeat(32);
        throw new RpcError(-32000, 'insufficient funds', null);
      },
      async batch() { return []; },
    }),
  });
  const resMismatch = await submitFlashLoopTransaction({
    rawTx: SAMPLE_RAW_TX,
    txHash: SAMPLE_TX_HASH,
    nonce: 42,
    targetBlockNumber: 26_572_200,
    submitMode: 'public_rpc',
    fallbackRpc: rpcAMismatchBRej,
  });
  assert.equal(resMismatch.ok, false);
  assert.equal(resMismatch.outcome, 'unknown');
  assert.equal(resMismatch.hasUnknownOutcome, true);
  assert.equal(resMismatch.allDeterministicRejected, false);
});

test('P2 #2 (L084)：高 Gas 尖峰下紧急减杠杆放行并自动收缩 2x baseFee 缓冲与可配置费用顶，常态开仓仍严受上限约束', async () => {
  const makeGasRpc = (baseFeeGwei: bigint, estGas: bigint, ethBalanceWei: bigint): RpcClient => ({
    async request() { throw new Error('unused'); },
    async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getBlockByNumber') {
          return { ok: true, result: { number: '0x1957500', baseFeePerGas: '0x' + (baseFeeGwei * 1_000_000_000n).toString(16) } };
        }
        if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x9' };
        if (c.method === 'eth_getBalance') return { ok: true, result: '0x' + ethBalanceWei.toString(16) };
        if (c.method === 'eth_getCode') return { ok: true, result: TEST_MOCK_RUNTIME_CODE };
        if (c.method === 'eth_estimateGas') return { ok: true, result: '0x' + estGas.toString(16) };
        return { ok: false, error: new RpcError(-32601, 'unknown', null) };
      });
    },
  });

  const deLoopParams = {
    repayShares: MORPHO_LOOP_UINT256_MAX,
    withdrawCollateral: 10_000n * 10n ** 18n,
    minLoanOut: 1_000_000_000n,
    router: FLASH_LOOP_CONTRACTS.curveRouterNg,
    routerData: '0xc872a3c511223344' as const,
    deadlineBlock: 26_572_040n,
  };
  const openParams = {
    equityLoan: 2_000_000_000n,
    flashAmountLoan: 4_800_000_000n,
    minColOut: 5_500n * 10n ** 18n,
    router: FLASH_LOOP_CONTRACTS.curveRouterNg,
    routerData: '0xc872a3c511223344' as const,
    deadlineBlock: 26_572_040n,
  };

  // 1) 开仓即使误传 urgentGas=true 仍严受 maxGasGwei 约束，绝不放宽开仓
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeGasRpc(350n, 800_000n, 10n * 10n ** 18n),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'execute_flash_loop', params: openParams },
      { maxGasGwei: 80, priorityFeeGwei: 5, urgentGas: true },
    ),
    /超出 maxGasGwei/,
  );

  // 2) 400 gwei 高 Gas + 1.4M 估算 Gas（gasLimit=1.75M）：2x baseFee 本需 1.4 ETH，
  //    通过 urgentGas=true 启用独立紧急上限并自动收缩 2x 缓冲至 1.0 ETH 费用顶内顺利签发
  assert.ok(DEFAULT_EMERGENCY_MAX_GAS_GWEI >= 1_500);
  const plan400 = await planFlashLoopOperatorTx(
    makeGasRpc(400n, 1_400_000n, 5n * 10n ** 18n),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_de_loop', params: deLoopParams },
    { maxGasGwei: 80, priorityFeeGwei: 10, urgentGas: true },
  );
  assert.equal(plan400.action.kind, 'execute_de_loop');
  assert.equal(plan400.action.emergency, true);
  assert.ok(BigInt(plan400.worstFeeWei) <= MAX_FLASH_LOOP_EMERGENCY_DELOOP_FEE_WEI);
  assert.ok(BigInt(plan400.maxFeePerGas) >= 410_000_000_000n);
  const signed400 = signFlashLoopOperatorTx(plan400, TEST_OP_PK);
  assert.equal(Transaction.from(signed400.raw).to?.toLowerCase(), TEST_VAULT);

  // 3) 800 gwei 极端崩盘：支持配置更高 emergencyMaxFeeWei（1.5 ETH <= 2.0 ETH 绝对硬顶）顺利签发
  const customEmergFee = 1_500_000_000_000_000_000n;
  const plan800 = await planFlashLoopOperatorTx(
    makeGasRpc(800n, 1_200_000n, 5n * 10n ** 18n), // gasLimit = 1.5M, baseFee+tip = 820 gwei -> 1.23 ETH
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_de_loop', emergency: true, params: deLoopParams },
    { maxGasGwei: 80, priorityFeeGwei: 20, emergencyMaxGasGwei: 1_500, emergencyMaxFeeWei: customEmergFee },
  );
  assert.equal(plan800.maxFeeWeiCap, customEmergFee.toString());
  const signed800 = signFlashLoopOperatorTx(plan800, TEST_OP_PK);
  assert.ok(BigInt(signed800.worstFeeWei) <= customEmergFee);

  // 4) Operator 余额 0.80 ETH（足以覆盖 baseFee+tip=0.7175 ETH，但不足 2x 缓冲 1.4 ETH）-> 自动贴合余额安全签发
  const planTightEth = await planFlashLoopOperatorTx(
    makeGasRpc(400n, 1_400_000n, 800_000_000_000_000_000n),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_de_loop', emergency: true, params: deLoopParams },
    { maxGasGwei: 80, priorityFeeGwei: 10 },
  );
  assert.ok(BigInt(planTightEth.worstFeeWei) <= 800_000_000_000_000_000n);
  assert.ok(BigInt(planTightEth.maxFeePerGas) >= 410_000_000_000n);
  assert.ok(signFlashLoopOperatorTx(planTightEth, TEST_OP_PK).hash.startsWith('0x'));

  // 5) 越界保护：emergencyMaxFeeWei 超出 2.0 ETH 绝对硬顶拒签；篡改开仓 plan.maxFeeWeiCap 被 sign 拦截
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeGasRpc(400n, 1_000_000n, 5n * 10n ** 18n),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'execute_de_loop', emergency: true, params: deLoopParams },
      { emergencyMaxFeeWei: MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI + 1n },
    ),
    /emergencyMaxFeeWei/,
  );
  const openOkPlan = await planFlashLoopOperatorTx(
    makeGasRpc(10n, 800_000n, 5n * 10n ** 18n),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'execute_flash_loop', params: openParams },
    { maxGasGwei: 80, priorityFeeGwei: 2 },
  );
  assert.throws(
    () => signFlashLoopOperatorTx({
      ...openOkPlan,
      maxFeeWeiCap: MAX_FLASH_LOOP_EMERGENCY_HARD_FEE_WEI.toString(),
      tx: { ...openOkPlan.tx, maxFeePerGas: 300_000_000_000n },
    }, TEST_OP_PK),
    /最坏费用超过安全硬上限/,
  );
});

test('P2 #4：路由器 calldata 本地解码与不变量强核验（Curve NG 逐跳池/方向/滑点 + PoolSwapAdapter + ParaSwap/Pendle）', async () => {
  const amtIn = 10_000n * 10n ** 18n;
  const minOut = 10_200_000_000n;
  const attacker = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

  // 1) Curve Router NG 合法 2 跳（apyUSD -> apxUSD -> USDC）通过逐跳校验
  const validNg = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: amtIn,
    minDy: minOut,
    receiver: TEST_VAULT,
  });
  const ngVer = verifyFlashLoopRouterCalldata({
    routerMode: 'curve_ng',
    routerData: validNg,
    vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountInRaw: amtIn,
    minOutRaw: minOut,
  });
  assert.equal(ngVer.hopVerified, true);
  assert.equal(ngVer.hasOpaqueAggregatorPayload, false);
  assert.deepEqual(ngVer.verifiedPools, [APYX_CONTRACTS.curveApyApx.toLowerCase(), APYX_CONTRACTS.curveApxUsdc.toLowerCase()]);

  // 篡改收款人 / 篡改未知恶意池 / 篡改币种方向 (i,j) / 压低 minDy / 附加尾脏字节 -> 一律拦截
  const badNgReceiver = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: amtIn,
    minDy: minOut,
    receiver: attacker,
  });
  assert.throws(() => verifyFlashLoopRouterCalldata({
    routerMode: 'curve_ng', routerData: badNgReceiver, vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.usdc, amountInRaw: amtIn, minOutRaw: minOut,
  }), /_receiver/);

  const badNgPool = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, attacker, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: amtIn,
    minDy: minOut,
    receiver: TEST_VAULT,
  });
  assert.throws(() => verifyFlashLoopRouterCalldata({
    routerMode: 'curve_ng', routerData: badNgPool, vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.usdc, amountInRaw: amtIn, minOutRaw: minOut,
  }), /不在 Apyx 白名单/);

  const badNgDir = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[1, 0, 1, 10, 2], [0, 1, 1, 10, 2]], // 错误 (i,j)
    amountIn: amtIn,
    minDy: minOut,
    receiver: TEST_VAULT,
  });
  assert.throws(() => verifyFlashLoopRouterCalldata({
    routerMode: 'curve_ng', routerData: badNgDir, vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.usdc, amountInRaw: amtIn, minOutRaw: minOut,
  }), /方向或 swap_params 无效/);

  const badNgMinOut = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: amtIn,
    minDy: minOut - 1n,
    receiver: TEST_VAULT,
  });
  assert.throws(() => verifyFlashLoopRouterCalldata({
    routerMode: 'curve_ng', routerData: badNgMinOut, vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.usdc, amountInRaw: amtIn, minOutRaw: minOut,
  }), /低于滑点底线/);

  assert.throws(() => verifyFlashLoopRouterCalldata({
    routerMode: 'curve_ng', routerData: (validNg + 'deadbeef') as `0x${string}`, vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.usdc, amountInRaw: amtIn, minOutRaw: minOut,
  }), /长度异常/);

  // 2) PoolSwapAdapter 拦截非白名单池
  const badAdapter = encodePoolSwapAdapterSwapCall({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: amtIn,
    minAmountOut: minOut,
    steps: [
      { kind: 1, pool: attacker, tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.apxUsd, i: 0, j: 1, minOut: 0n },
      { kind: 1, pool: APYX_CONTRACTS.curveApxUsdc, tokenIn: APYX_CONTRACTS.apxUsd, tokenOut: APYX_CONTRACTS.usdc, i: 0, j: 1, minOut },
    ],
  });
  assert.throws(() => verifyFlashLoopRouterCalldata({
    routerMode: 'adapter', routerData: badAdapter, vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.usdc, amountInRaw: amtIn, minOutRaw: minOut,
  }), /不在 Apyx 白名单/);

  // 3) ParaSwap V6.2 自动路径拦截恶意收款人 / 非零 partnerAndFee / 非空 permit / 压低 toAmount / BalancerV2 非白名单选择器
  const badPsCases: Array<{ label: string; data: string; expectRe: RegExp }> = [
    {
      label: '窃取收款人',
      data: encodeTestParaswapSwapData({ srcToken: APYX_CONTRACTS.apyUsd, destToken: APYX_CONTRACTS.usdc, fromAmount: amtIn, toAmount: minOut, beneficiary: attacker }),
      expectRe: /beneficiary/,
    },
    {
      label: '隐含抽佣 partnerAndFee',
      data: encodeTestParaswapSwapData({ srcToken: APYX_CONTRACTS.apyUsd, destToken: APYX_CONTRACTS.usdc, fromAmount: amtIn, toAmount: minOut, partnerAndFee: 50n }),
      expectRe: /partnerAndFee/,
    },
    {
      label: '携带 permit',
      data: encodeTestParaswapSwapData({ srcToken: APYX_CONTRACTS.apyUsd, destToken: APYX_CONTRACTS.usdc, fromAmount: amtIn, toAmount: minOut, permit: '0x1234' }),
      expectRe: /permit/,
    },
    {
      label: '压低 toAmount',
      data: encodeTestParaswapSwapData({ srcToken: APYX_CONTRACTS.apyUsd, destToken: APYX_CONTRACTS.usdc, fromAmount: amtIn, toAmount: minOut - 10n }),
      expectRe: /低于滑点底线/,
    },
    {
      label: '非白名单 BalancerV2 选择器',
      data: PARASWAP_TEST_IFACE.encodeFunctionData('swapExactAmountInOnBalancerV2', ['0x1234', 0n, '0x']).toLowerCase(),
      expectRe: /非白名单选择器/,
    },
  ];
  for (const tc of badPsCases) {
    const cand = await quoteParaswapV62Route({
      direction: 'close',
      amountInRaw: amtIn,
      vaultAddress: TEST_VAULT,
      operatorAddress: TEST_OPERATOR,
      maxSlippageBps: 80,
      fetchImpl: async url => url.includes('/prices?')
        ? jsonResponse({ priceRoute: { destAmount: '10282258065', contractAddress: PARASWAP_V62_ROUTER } })
        : jsonResponse({ to: PARASWAP_V62_ROUTER, value: '0', data: tc.data }),
    });
    assert.equal(cand.ok, false, `ParaSwap 恶意载荷 [${tc.label}] 必须拒绝`);
    assert.match(cand.error ?? '', tc.expectRe);
  }

  // 4) Pendle V4 拦截恶意 pendleSwap / 伪造 receiver / 压低 minOut，并对 swapType>0 诚实标注 hasOpaqueAggregatorPayload=true
  const badPdSwap = encodeTestPendleSwapData({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: amtIn,
    minOut,
    pendleSwap: attacker,
  });
  const badPdCand = await quotePendleV4Route({
    direction: 'close',
    amountInRaw: amtIn,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    fetchImpl: async () => jsonResponse({
      tx: { to: PENDLE_V4_ROUTER, value: '0', data: badPdSwap },
      outputs: [{ token: APYX_CONTRACTS.usdc, amount: '10282258065' }],
    }),
  });
  assert.equal(badPdCand.ok, false);
  assert.match(badPdCand.error ?? '', /官方白名单/);

  const opaquePdData = encodeTestPendleSwapData({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: amtIn,
    minOut,
    swapType: 1,
    extRouter: PARASWAP_V62_ROUTER,
    extCalldata: '0xdeadbeef',
  });
  const opaquePdCand = await quotePendleV4Route({
    direction: 'close',
    amountInRaw: amtIn,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    fetchImpl: async () => jsonResponse({
      tx: { to: PENDLE_V4_ROUTER, value: '0', data: opaquePdData },
      outputs: [{ token: APYX_CONTRACTS.usdc, amount: '10282258065' }],
    }),
  });
  assert.equal(opaquePdCand.ok, true);
  assert.equal(opaquePdCand.calldataVerified?.hasOpaqueAggregatorPayload, true);
  assert.equal(opaquePdCand.calldataVerified?.hopVerified, false);

  // 4b) R3 复核 [P2 #6]：自动执行路径严格排除 Pendle redeemSyToToken（0x339a5572），防止任意 SY + 虚高产出抢占 DoS
  const redeemSyHijackData = PENDLE_TEST_IFACE.encodeFunctionData('redeemSyToToken', [
    TEST_VAULT,
    attacker, // arbitrary SY
    1n, // tiny netSyIn != amtIn
    [
      APYX_CONTRACTS.usdc,
      minOut * 2n,
      APYX_CONTRACTS.usdc,
      TEST_OFFICIAL_PENDLE_SWAP,
      [0, '0x0000000000000000000000000000000000000000', '0x', false],
    ],
  ]).toLowerCase();
  assert.throws(
    () => verifyFlashLoopRouterCalldata({
      routerMode: 'pendle',
      routerData: redeemSyHijackData,
      vaultAddress: TEST_VAULT,
      tokenIn: APYX_CONTRACTS.apyUsd,
      tokenOut: APYX_CONTRACTS.usdc,
      amountInRaw: amtIn,
      minOutRaw: minOut,
    }),
    /非白名单选择器 0x339a5572/,
  );
  const hijackPdCand = await quotePendleV4Route({
    direction: 'close',
    amountInRaw: amtIn,
    vaultAddress: TEST_VAULT,
    maxSlippageBps: 80,
    fetchImpl: async () => jsonResponse({
      tx: { to: PENDLE_V4_ROUTER, value: '0', data: redeemSyHijackData },
      outputs: [{ token: APYX_CONTRACTS.usdc, amount: (minOut * 3n).toString() }],
    }),
  });
  assert.equal(hijackPdCand.ok, false, 'redeemSyToToken 畸形抢占报价必须被自动路径拒绝');
  assert.match(hijackPdCand.error ?? '', /非白名单选择器 0x339a5572/);

  // 另核验其余 2 个白名单 Pendle 选择器（swapTokenToToken 0xafb99d95 / swapTokenToTokenViaSy 0xcc0355d2）均严格校验 tokenIn 与 amountIn
  const zeroAddr = '0x0000000000000000000000000000000000000000';
  const swapTokenOkData = PENDLE_TEST_IFACE.encodeFunctionData('swapTokenToToken', [
    TEST_VAULT,
    minOut,
    [APYX_CONTRACTS.apyUsd, amtIn, APYX_CONTRACTS.apyUsd, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
    [APYX_CONTRACTS.usdc, minOut, APYX_CONTRACTS.usdc, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
  ]).toLowerCase();
  const swapTokenVer = verifyFlashLoopRouterCalldata({
    routerMode: 'pendle',
    routerData: swapTokenOkData,
    vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountInRaw: amtIn,
    minOutRaw: minOut,
  });
  assert.equal(swapTokenVer.selector, '0xafb99d95');
  assert.equal(swapTokenVer.tokenIn, APYX_CONTRACTS.apyUsd.toLowerCase());
  assert.equal(swapTokenVer.amountInRaw, amtIn);

  const swapTokenViaSyOkData = PENDLE_TEST_IFACE.encodeFunctionData('swapTokenToTokenViaSy', [
    TEST_VAULT,
    APYX_CONTRACTS.apyUsd,
    [APYX_CONTRACTS.apyUsd, amtIn, APYX_CONTRACTS.apyUsd, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
    [APYX_CONTRACTS.usdc, minOut, APYX_CONTRACTS.usdc, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
  ]).toLowerCase();
  const swapTokenViaSyVer = verifyFlashLoopRouterCalldata({
    routerMode: 'pendle',
    routerData: swapTokenViaSyOkData,
    vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountInRaw: amtIn,
    minOutRaw: minOut,
  });
  assert.equal(swapTokenViaSyVer.selector, '0xcc0355d2');
  assert.equal(swapTokenViaSyVer.tokenIn, APYX_CONTRACTS.apyUsd.toLowerCase());
  assert.equal(swapTokenViaSyVer.amountInRaw, amtIn);
});

test('P2 #5：WS newHeads 静默断流不被 eth_blockNumber 心跳掩盖，超时强制重连并重新订阅', async () => {
  FakeWebSocket.instances = [];
  const logs: Array<{ level: string; message: string }> = [];
  const blocks: Array<{ n: number; source: 'ws' | 'http' }> = [];

  const watcher = createBlockHeadWatcher({
    wsUrl: 'wss://eth-ws.example.com/ws',
    httpPollFallbackMs: 80,
    reconnectBackoffMs: [60, 120],
    heartbeatMs: 100,
    staleWsMs: 600,
    staleHeadMs: 180,
    WebSocketImpl: FakeWebSocket,
    readLatestBlock: async () => 2001,
    onNewBlock: (n, _at, source) => { blocks.push({ n, source }); },
    log: (level, message) => { logs.push({ level, message }); },
  });

  try {
    watcher.start();
    const ws1 = FakeWebSocket.instances[0]!;
    ws1.emitOpen();
    const cid1 = JSON.parse(ws1.sent[0]!) as { id: number; method: string };
    assert.equal(cid1.method, 'eth_chainId');
    ws1.emitMessage({ jsonrpc: '2.0', id: cid1.id, result: '0x1' });
    const sub1 = JSON.parse(ws1.sent[1]!) as { id: number; method: string };
    assert.equal(sub1.method, 'eth_subscribe');
    ws1.emitMessage({ jsonrpc: '2.0', id: sub1.id, result: '0xsub_live' });
    ws1.emitMessage({
      jsonrpc: '2.0',
      method: 'eth_subscription',
      params: {
        subscription: '0xsub_live',
        result: { number: '0x7d0', hash: '0x' + '11'.repeat(32), timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) },
      }, // 2000
    });
    const firstHeadAt = watcher.getStatus().lastBlockReceivedAt;
    assert.ok(typeof firstHeadAt === 'number' && firstHeadAt > 0);

    // 模拟 newHeads 静默死亡，同时 WS 心跳 eth_blockNumber 持续正常返回应答！
    await sleep(125);
    const pingMsg = ws1.sent.map(s => JSON.parse(s) as { id: number; method: string }).find(m => m.method === 'eth_blockNumber');
    assert.ok(pingMsg, '心跳期间应发送 eth_blockNumber');
    ws1.emitMessage({ jsonrpc: '2.0', id: pingMsg.id, result: '0x7d0' });
    assert.equal(watcher.getStatus().lastBlockReceivedAt, firstHeadAt, '心跳应答绝不得刷新 lastBlockReceivedAt');

    // 等待超过 staleHeadMs (180ms) + reconnectBackoff (60ms) -> 必须识别静默断流、强关 ws1、告警并重连订阅 ws2
    await sleep(220);
    assert.equal(ws1.closed, true, '静默断流的 ws1 必须被强制关闭');
    assert.ok((watcher.getStatus().headStallReconnects ?? 0) >= 1, '应记录 headStallReconnects 计数');
    assert.ok(logs.some(l => l.level === 'warn' && /newHeads/.test(l.message)), '应输出 newHeads 静默断流告警日志');
    assert.ok(FakeWebSocket.instances.length >= 2, '应自动重建 WebSocket 连接');

    const ws2 = FakeWebSocket.instances[1]!;
    ws2.emitOpen();
    const cid2 = JSON.parse(ws2.sent[0]!) as { id: number; method: string };
    assert.equal(cid2.method, 'eth_chainId');
    ws2.emitMessage({ jsonrpc: '2.0', id: cid2.id, result: '0x1' });
    const sub2 = JSON.parse(ws2.sent[1]!) as { id: number; method: string; params: string[] };
    assert.equal(sub2.method, 'eth_subscribe');
    assert.deepEqual(sub2.params, ['newHeads']);
    ws2.emitMessage({ jsonrpc: '2.0', id: sub2.id, result: '0xsub_live_2' });
    ws2.emitMessage({
      jsonrpc: '2.0',
      method: 'eth_subscription',
      params: {
        subscription: '0xsub_live_2',
        result: { number: '0x7d2', hash: '0x' + '22'.repeat(32), timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) },
      }, // 2002
    });
    assert.equal(watcher.getStatus().state, 'ws_connected');
    assert.equal(watcher.getStatus().fallbackPolling, false);
    assert.ok(blocks.some(b => b.n === 2002 && b.source === 'ws'));
  } finally {
    watcher.stop();
  }
});

test('P2 #6：MEV-Share SSE 建连超时仅约束初始响应头，健康长连接越过 connectTimeoutMs 不被误杀；建连慢与真静默正确重连', async () => {
  const targetHash1 = ('0x' + 'aa'.repeat(32)) as `0x${string}`;
  const targetHash2 = ('0x' + 'bb'.repeat(32)) as `0x${string}`;
  const encoder = new TextEncoder();

  // 1) 健康长连接流跨越 2x connectTimeoutMs (200ms) 仍持续存活并接收后续事件，绝不触发重连！
  let fetchCalls = 0;
  let bodyController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let streamAborted = false;
  const hints: MevShareHintEvent[] = [];
  const liveStream = createMevShareStream({
    sseUrl: 'https://mev-share.flashbots.net',
    connectTimeoutMs: 200,
    idleTimeoutMs: 1_000,
    reconnectBackoffMs: [50],
    fetchImpl: async (_url, init) => {
      fetchCalls += 1;
      init.signal?.addEventListener('abort', () => { streamAborted = true; }, { once: true });
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) {
          bodyController = ctrl;
          ctrl.enqueue(encoder.encode(`data: ${JSON.stringify({ hash: targetHash1, txs: [{ to: APYX_CONTRACTS.curveApyApx }] })}\n\n`));
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    onHint: h => { hints.push(h); },
  });
  try {
    liveStream.start();
    await sleep(40);
    assert.equal(hints.length, 1);
    assert.equal(liveStream.getStatus().connected, true);

    // 等待超过 connectTimeoutMs (200ms -> 等 280ms)
    await sleep(280);
    assert.equal(streamAborted, false, '已建连的 SSE 长连接绝不能被 connectTimeoutMs 中止');
    assert.equal(fetchCalls, 1, '健康 SSE 流越过 connectTimeoutMs 不得重连');
    assert.equal(liveStream.getStatus().connected, true);
    assert.equal(liveStream.getStatus().reconnectAttempts, 0);

    // 在 connectTimeoutMs 之后继续推入事件，仍能正常解析送达
    bodyController!.enqueue(encoder.encode(`data: ${JSON.stringify({ hash: targetHash2, txs: [{ to: APYX_CONTRACTS.curveApxUsdc }] })}\n\n`));
    await sleep(30);
    assert.equal(hints.length, 2);
    assert.equal(hints[1]?.hash, targetHash2);
  } finally {
    liveStream.stop();
  }

  // 2) 初始建连（响应头迟迟未到）仍受 connectTimeoutMs 保护，超时中止并触发重连
  let slowConnectAttempts = 0;
  let connectAborted = false;
  const slowStream = createMevShareStream({
    sseUrl: 'https://mev-share.flashbots.net',
    connectTimeoutMs: 200,
    idleTimeoutMs: 1_000,
    reconnectBackoffMs: [40],
    fetchImpl: async (_url, init) => {
      slowConnectAttempts += 1;
      if (slowConnectAttempts === 1) {
        return await new Promise<Response>((_res, rej) => {
          init.signal?.addEventListener('abort', () => {
            connectAborted = true;
            rej(init.signal?.reason ?? new Error('connect_timeout'));
          }, { once: true });
        });
      }
      const body = new ReadableStream<Uint8Array>({ start() {} });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    onHint: () => {},
  });
  try {
    slowStream.start();
    await sleep(320);
    assert.equal(connectAborted, true, '初始建连超时必须中止 hang 住的 fetch');
    assert.ok(slowConnectAttempts >= 2, '建连超时后必须触发重连');
    assert.equal(slowStream.getStatus().connected, true);
  } finally {
    slowStream.stop();
  }

  // 3) 独立空闲看门狗：持续 :ping 注释保活不重连；彻底静默超 idleTimeoutMs 触发重连
  let idleFetchCalls = 0;
  let pingCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  const idleStream = createMevShareStream({
    sseUrl: 'https://mev-share.flashbots.net',
    connectTimeoutMs: 200,
    idleTimeoutMs: 220,
    reconnectBackoffMs: [40],
    fetchImpl: async () => {
      idleFetchCalls += 1;
      const body = new ReadableStream<Uint8Array>({
        start(ctrl) { pingCtrl = ctrl; },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    onHint: () => {},
  });
  try {
    idleStream.start();
    await sleep(120);
    pingCtrl!.enqueue(encoder.encode(':ping\n\n'));
    await sleep(140);
    assert.equal(idleFetchCalls, 1, 'SSE :ping 心跳注释应重置空闲看门狗不重连');
    // 停止发送任何字节，超过 idleTimeoutMs (220ms) + backoff (40ms) -> 触发重连
    await sleep(320);
    assert.ok(idleFetchCalls >= 2, '彻底静默超过 idleTimeoutMs 应触发重连');
  } finally {
    idleStream.stop();
  }
});

// ============================================================================
// 轨道 B 安全审计回归测试集（P0-5 / P1-C1 / P1-7 / P1-12 / P2-C1 / P2-1 / P2-2 / P2-5 / P2-6 / P2-7）
// ============================================================================

test('安全审计 [P1-C1 / P2-C1 / P2-7]：Morpho 单例 2x 余额上限（apyUSD/apxUSD）、未结利息估算与降杠杆二分收敛', () => {
  const E18 = 10n ** 18n;

  // 1) P1-C1：apyusd-apxusd 池 morphoAvailableLoan=1M, singletonBalance=1M -> 单笔闪电贷严格 <= 500k
  const apyApxPool: CurveNgPoolState = {
    amp: 5n,
    fee: 4_000_000n,
    offpegFeeMultiplier: 20_000_000_000n,
    balances: [25_000_000n * E18, 8_000_000n * E18], // 深度充裕且存在显著折价（>5%）
    rates: [145n * 10n ** 16n, E18], // vaultRate = 1.45
  };
  const optRes = solveOptimalFlashLoopSize({
    marketKey: 'apyusd-apxusd',
    pools: { apyApxPool, vaultRate18: 145n * 10n ** 16n },
    effectiveAnchorCr: 1,
    cappedCr: 1,
    morphoOraclePrice: 145n * 10n ** 34n, // 1.45e36
    targetSafeLtvBps: 7500,
    vaultMaxLtvBps: 8000,
    preferredEquityLoanRaw: 400_000n * E18,
    maxEquityLoanRaw: 400_000n * E18,
    vaultCurrentDebtLoanRaw: 0n,
    vaultMaxTotalDebtLoanRaw: 2_000_000n * E18,
    morphoAvailableLoanRaw: 1_000_000n * E18,
    morphoTotalSupplyLoanRaw: 2_000_000n * E18,
    morphoTotalBorrowLoanRaw: 1_000_000n * E18,
    morphoLiquidityBufferPct: 90,
    morphoSingletonLoanBalanceRaw: 1_000_000n * E18,
    currentBorrowApyPct: 5,
    targetExitCrRatioPct: 99,
    minDiscountPct: 1,
    maxDiscountPct: 40,
    maxSlippageBps: 80,
    gasCostUsd: 10,
    loanTokenPriceUsd: 1,
    hedgeEnabled: false,
  });
  assert.equal(optRes.ok, true, `solveOptimalFlashLoopSize 应通过: ${optRes.reason}`);
  assert.ok(
    optRes.flashAmountLoanRaw <= 500_000n * E18,
    `P1-C1: apyusd-apxusd 池单笔闪电贷(${optRes.flashAmountLoanRaw}) 必须 <= singletonBalance/2 (${500_000n * E18})`,
  );

  // planFlashLoopSizing 同样受 morphoSingletonLoanBalanceRaw / 2n 硬钳制
  const sizePlan = planFlashLoopSizing({
    equityUsdc6: 400_000n * E18,
    effectiveAnchorCr: 1,
    cappedCr: 1,
    vaultRate18: 145n * 10n ** 16n,
    morphoOraclePrice24: 145n * 10n ** 34n,
    spotApyPriceUsdc: 1.25,
    targetSafeLtvBps: 7500,
    vaultMaxLtvBps: 8000,
    vaultCurrentDebtUsdc6: 0n,
    vaultMaxTotalDebtUsdc6: 2_000_000n * E18,
    morphoAvailableUsdc6: 1_000_000n * E18,
    morphoLiquidityBufferPct: 90,
    morphoSingletonLoanBalanceRaw: 1_000_000n * E18,
    loanDecimals: 18,
  });
  assert.equal(sizePlan.ok, true);
  assert.ok(sizePlan.flashAmountUsdc6 <= 500_000n * E18);
  assert.equal(sizePlan.cappedBy, 'morpho_singleton_balance');

  // 单例余额为 1 wei -> floor(1 / 2) === 0 -> 拒绝
  const zeroSingletonPlan = planFlashLoopSizing({
    equityUsdc6: 1_000n * 1_000_000n,
    effectiveAnchorCr: 1,
    cappedCr: 1,
    vaultRate18: 145n * 10n ** 16n,
    morphoOraclePrice24: 145n * 10n ** 22n,
    spotApyPriceUsdc: 1.25,
    targetSafeLtvBps: 6500,
    vaultMaxLtvBps: 6800,
    vaultCurrentDebtUsdc6: 0n,
    vaultMaxTotalDebtUsdc6: 100_000n * 1_000_000n,
    morphoAvailableUsdc6: 50_000n * 1_000_000n,
    morphoLiquidityBufferPct: 85,
    morphoSingletonLoanBalanceRaw: 1n,
    loanDecimals: 6,
  });
  assert.equal(zeroSingletonPlan.ok, false);
  assert.equal(zeroSingletonPlan.cappedBy, 'morpho_singleton_balance');

  // 2) P2-C1：未结应计利息估算（<= 60s 原值；> 60s 按 borrowRateView / borrowApy 向上估算）
  const baseDebt = 100_000n * 1_000_000n;
  const t0 = 1_800_000_000;
  assert.equal(
    estimateAccruedMorphoDebt({ debtRaw: baseDebt, lastUpdateSec: t0 - 60, nowSec: t0, borrowApyPct: 20 }),
    baseDebt,
    '距上次计息 <= 60s 时保持原债务值',
  );
  assert.ok(estimateAccruedMorphoDebt({
    debtRaw: baseDebt, lastUpdateSec: t0 - 12, nowSec: t0, borrowApyPct: 20, includeShortAccrual: true,
  }) > baseDebt, '开仓额度应计入最近一个区块的利息');
  // 30 天未交互、50% APY -> 应显著高于原债务
  const accruedByApy = estimateAccruedMorphoDebt({
    debtRaw: baseDebt,
    lastUpdateSec: t0 - 30 * 86_400,
    nowSec: t0,
    borrowApyPct: 50,
  });
  assert.ok(accruedByApy > baseDebt + 3_000n * 1_000_000n, `30天50%APY应计利息偏低: ${accruedByApy}`);
  // 直接传每秒利率 WAD（~31.5% APR ≈ 1e10 wei/s）
  const accruedByRate = estimateAccruedMorphoDebt({
    debtRaw: baseDebt,
    lastUpdateSec: t0 - 10 * 86_400,
    nowSec: t0,
    borrowRatePerSecondWad: 10_000_000_000n,
  });
  assert.ok(accruedByRate > baseDebt + 800n * 1_000_000n, `10天按borrowRateView估算应计利息应严格递增: ${accruedByRate}`);

  // 3) P2-7：planDeLeverageToTargetLtv 在紧边界（targetLtvBps=999）也能精确二分收敛，绝不返回 postLtv > targetLtvBps
  const dlPlan = planDeLeverageToTargetLtv({
    collateralRaw: 10_000n * E18,
    debtRaw: 1_500n * 1_000_000n,
    borrowSharesRaw: 1_500n * 1_000_000n,
    morphoOraclePrice: 1_450_000n * 10n ** 18n, // 1.45 USDC/apyUSD (24d)
    cappedCr: 0.99,
    projectionAnchorCr: 0.95,
    targetLtvBps: 999, // offHoursSafeLtvPct=10% -> maxPostProjectedLtvBps=999
    estimatedSellPrice1e8: 130_000_000n,
    loanDecimals: 6,
    maxSlippageBps: 80,
  });
  assert.equal(dlPlan.alreadySafe, false);
  assert.ok(
    dlPlan.closeAll || dlPlan.expectedPostProjectedLtvBps <= 999,
    `P2-7: 非 closeAll 方案预期投影 LTV(${dlPlan.expectedPostProjectedLtvBps}) 必须严格 <= targetLtvBps(999)`,
  );
});

test('安全审计 [P0-5 / P1-7 / P1-12 / P2-1]：动态费实时 eth_maxPriorityFeePerGas、自定义 RPC 不追默认池、header not found 故障转移与 0-ETH 自转取消白名单', async () => {
  // 1) P1-7：配置自定义 RPC 时 resolveFlashLoopRpcUrls 绝不静默追加默认公共 RPC
  const customOnly = resolveFlashLoopRpcUrls({ rpcUrl: 'https://my-private-rpc.example.com' });
  assert.deepEqual(customOnly, ['https://my-private-rpc.example.com']);
  const multiCustom = resolveFlashLoopRpcUrls(
    { rpcUrl: 'https://rpc-a.example.com', rpcUrls: ['https://rpc-b.example.com'] },
    ['https://rpc-c.example.com'],
  );
  assert.deepEqual(multiCustom, ['https://rpc-a.example.com', 'https://rpc-b.example.com', 'https://rpc-c.example.com']);

  // 2) P2-1：createFailoverFlashLoopRpc.batch() 遇单项 header not found / unknown block / missing trie node 自动切备用节点
  const batchVisits: string[] = [];
  const failoverBatchRpc = createFailoverFlashLoopRpc({
    urls: ['https://node-missing.example.com', 'https://node-ok.example.com'],
    createClient: url => ({
      async request() { return '0x1'; },
      async batch(calls) {
        batchVisits.push(new URL(url).hostname);
        if (url.includes('node-missing')) {
          return calls.map((c, i) => i === 1
            ? { ok: false, error: new RpcError(-32000, 'header not found', 'eth_call') }
            : { ok: true, result: c.method === 'eth_chainId' ? '0x1' : '0x6001' });
        }
        return calls.map(c => ({ ok: true, result: c.method === 'eth_chainId' ? '0x1' : '0x1234' }));
      },
    }),
  });
  const batchOut = await failoverBatchRpc.batch([
    { method: 'eth_chainId', params: [] },
    { method: 'eth_call', params: [{ to: TEST_VAULT, data: '0x' }, '0x1957500'] },
  ]);
  assert.deepEqual(batchVisits, ['node-missing.example.com', 'node-ok.example.com']);
  assert.equal(batchOut[1]?.ok, true);
  assert.equal(failoverBatchRpc.activeEndpointLabel(), 'node-ok.example.com');

  // 3) P0-5：planFlashLoopOperatorTx 在 emergency / close_calm 下均实际拉取实时 eth_maxPriorityFeePerGas
  let tipQueries = 0;
  const makeLiveTipRpc = (netTipGwei: bigint): RpcClient => ({
    async request() { throw new Error('unused'); },
    async batch(calls) {
      return calls.map(c => {
        if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
        if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x1957500', baseFeePerGas: '0x3b9aca00' } }; // 1 gwei
        if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x5' };
        if (c.method === 'eth_getBalance') return { ok: true, result: '0x' + (10n * 10n ** 18n).toString(16) };
        if (c.method === 'eth_getCode') return { ok: true, result: TEST_MOCK_RUNTIME_CODE };
        if (c.method === 'eth_estimateGas') return { ok: true, result: '0x186a0' };
        if (c.method === 'eth_maxPriorityFeePerGas') {
          tipQueries++;
          return { ok: true, result: '0x' + (netTipGwei * 1_000_000_000n).toString(16) };
        }
        return { ok: false, error: new RpcError(-32601, 'unknown', c.method) };
      });
    },
  });
  const emPlan = await planFlashLoopOperatorTx(
    makeLiveTipRpc(18n), // 18 gwei network tip -> emergency = 36 gwei
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'emergency_pause' },
    {
      maxGasGwei: 80,
      urgentGas: true,
      priorityFeeGwei: 2,
      dynamicFee: { urgency: 'emergency', dynamicEnabled: true, staticPriorityFeeWei: 2_000_000_000n, ethPriceUsd: 2_500 },
    },
  );
  assert.equal(tipQueries, 1, 'emergency 动态费必须拉取实时 eth_maxPriorityFeePerGas');
  assert.equal(BigInt(emPlan.maxPriorityFeePerGas), 36_000_000_000n, 'emergency 优先费应为实时网络小费 2x = 36 gwei');

  // 4) P1-12：planFlashLoopSelfCancelTx & signFlashLoopSelfCancelTx 仅允许 0-ETH 自转取消且校验 +25% 提价与白名单
  const cancelPlan = await planFlashLoopSelfCancelTx(makeLiveTipRpc(10n), TEST_OP_ADDR, {
    nonce: 5,
    maxGasGwei: 80,
    minPriorityFeeWei: 25_000_000_000n, // 25 gwei
    minMaxFeePerGasWei: 40_000_000_000n, // 40 gwei
  });
  assert.equal(cancelPlan.tx.to?.toLowerCase(), TEST_OP_ADDR.toLowerCase());
  assert.equal(cancelPlan.tx.value, 0n);
  assert.equal(cancelPlan.tx.data, '0x');
  assert.equal(cancelPlan.tx.gasLimit, 21_000n);
  assert.equal(BigInt(cancelPlan.maxPriorityFeePerGas), 25_000_000_000n);
  assert.equal(BigInt(cancelPlan.maxFeePerGas), 40_000_000_000n);
  const signedCancel = signFlashLoopSelfCancelTx(cancelPlan, TEST_OP_PK);
  const parsedCancel = Transaction.from(signedCancel.raw);
  assert.equal(parsedCancel.to?.toLowerCase(), TEST_OP_ADDR.toLowerCase());
  assert.equal(parsedCancel.value, 0n);
  assert.equal(parsedCancel.data, '0x');
  // 篡改目标地址或 value 必须被白名单拦截
  assert.throws(
    () => signFlashLoopSelfCancelTx({ ...cancelPlan, tx: { ...cancelPlan.tx, to: TEST_VAULT } }, TEST_OP_PK),
    /必须严格等于 Operator 自身/,
  );
  assert.throws(
    () => signFlashLoopSelfCancelTx({ ...cancelPlan, tx: { ...cancelPlan.tx, value: 1n } }, TEST_OP_PK),
    /value 必须为 0/,
  );
});

test('安全审计 [P2-2 / P2-5 / P2-6]：Watcher 同块补全 hash、MEV-Share 缺 result 与 4xx 不确定错误过滤、Pendle V4 与 CurveV2 路由校验', async () => {
  // 1) P2-2：心跳先推同高度无 hash，随后 newHeads 推同高度带 hash -> 必须补全 lastHead/lastBlockHash、刷新 lastBlockReceivedAt 并停 HTTP 兜底
  FakeWebSocket.instances = [];
  const emitted: Array<{ n: number; hash: string | null; source: string }> = [];
  const watcher = createBlockHeadWatcher({
    wsUrl: 'wss://eth-ws.example.com/ws',
    httpPollFallbackMs: 50,
    reconnectBackoffMs: [60],
    heartbeatMs: 100,
    staleWsMs: 600,
    staleHeadMs: 500,
    WebSocketImpl: FakeWebSocket,
    readLatestBlock: async () => 3000,
    onNewBlock: (n, _at, source, head) => { emitted.push({ n, hash: head?.hash ?? null, source }); },
  });
  try {
    watcher.start();
    const ws = FakeWebSocket.instances[0]!;
    // 先模拟 WS 建连前短暂失连激活 HTTP 兜底，让 HTTP 兜底先回报块 3000（无 hash）
    ws.emitClose(1006);
    await sleep(30);
    assert.equal(watcher.getStatus().lastBlockNumber, 3000);
    assert.equal(watcher.getStatus().lastHead?.hash ?? null, null);
    assert.equal(watcher.getStatus().fallbackPolling, true, 'WS 断连期间应处于 HTTP 兜底轮询态');
    // 等待重连出 ws2 并建连订阅
    await sleep(80);
    const ws2 = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
    assert.notEqual(ws2, ws);
    ws2.emitOpen();
    const cid = JSON.parse(ws2.sent[0]!) as { id: number; method: string };
    assert.equal(cid.method, 'eth_chainId');
    ws2.emitMessage({ jsonrpc: '2.0', id: cid.id, result: '0x1' });
    const sub = JSON.parse(ws2.sent[1]!) as { id: number };
    ws2.emitMessage({ jsonrpc: '2.0', id: sub.id, result: '0xsub_p22' });
    // 同高度 newHeads 到达带完整 hash -> 必须补全 lastHead/lastBlockHash、刷新 lastBlockReceivedAt 并停止 HTTP 兜底！
    const blockHash3000 = '0x' + 'aa'.repeat(32);
    const freshTsHex = `0x${Math.floor(Date.now() / 1000).toString(16)}`;
    ws2.emitMessage({
      jsonrpc: '2.0',
      method: 'eth_subscription',
      params: { subscription: '0xsub_p22', result: { number: '0xbb8', hash: blockHash3000, timestamp: freshTsHex, baseFeePerGas: '0x3b9aca00' } },
    });
    assert.equal(watcher.getStatus().lastHead?.hash, blockHash3000, '同高度 newHeads 必须补全 lastHead.hash');
    assert.equal(watcher.getStatus().fallbackPolling, false, '同高度 newHeads 补全后必须停掉 HTTP 兜底');
    assert.ok(watcher.getStatus().lastBlockReceivedAt !== null, '同高度 newHeads 补全后必须刷新 lastBlockReceivedAt');
    // 后续同高度无 hash 心跳绝不得清空已补全的 lastBlockHash
    await sleep(130);
    const ping = ws2.sent.map(s => JSON.parse(s) as { id: number; method: string }).find(m => m.method === 'eth_blockNumber');
    assert.ok(ping, '心跳期间应发送 eth_blockNumber');
    ws2.emitMessage({ jsonrpc: '2.0', id: ping.id, result: '0xbb8' });
    assert.equal(watcher.getStatus().lastHead?.hash, blockHash3000, '心跳无 hash 绝不得清空已有 lastBlockHash');
  } finally {
    watcher.stop();
  }

  // 2) P2-5：MEV-Share 缺 result 判 unknown；HTTP 4xx 不确定错误判 unknown；确定性 4xx 仍判 rejected
  const targetHash = ('0x' + 'ef'.repeat(32)) as `0x${string}`;
  const resMissingResult = await submitMevShareBackrunBundle({
    targetTxHash: targetHash,
    backrunRawTx: SAMPLE_RAW_TX,
    backrunTxHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    identityPrivateKey: TEST_IDENTITY_PK,
    fetchImpl: async () => jsonResponse({ jsonrpc: '2.0', id: 1 }),
  });
  assert.equal(resMissingResult.ok, false);
  assert.equal(resMissingResult.disposition, 'unknown', '缺少 body.result 必须保守判 unknown');

  const res400AlreadyKnown = await submitMevShareBackrunBundle({
    targetTxHash: targetHash,
    backrunRawTx: SAMPLE_RAW_TX,
    backrunTxHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    identityPrivateKey: TEST_IDENTITY_PK,
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'already known in pool' } }), { status: 400 }),
  });
  assert.equal(res400AlreadyKnown.ok, false);
  assert.equal(res400AlreadyKnown.disposition, 'unknown', 'HTTP 400 already known 必须保守判 unknown');

  const res400Det = await submitMevShareBackrunBundle({
    targetTxHash: targetHash,
    backrunRawTx: SAMPLE_RAW_TX,
    backrunTxHash: SAMPLE_TX_HASH,
    targetBlockNumber: 26_572_200,
    identityPrivateKey: TEST_IDENTITY_PK,
    fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'invalid bundle signature' } }), { status: 400 }),
  });
  assert.equal(res400Det.ok, false);
  assert.equal(res400Det.disposition, 'rejected', 'HTTP 400 确定性语法/签错仍判 rejected');

  // 3) P2-6：Pendle V4 tokenMintSy / tokenRedeemSy / sy 白名单 & ParaSwap CurveV2 池/参数校核
  const zeroAddr = '0x0000000000000000000000000000000000000000';
  const badToken = '0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  const amtIn = 100n * 10n ** 18n;
  const minOut = 120n * 1_000_000n;

  // Pendle: 非预期 tokenMintSy 必须拒绝
  const badMintSy = PENDLE_TEST_IFACE.encodeFunctionData('swapTokenToToken', [
    TEST_VAULT,
    minOut,
    [APYX_CONTRACTS.apyUsd, amtIn, badToken, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
    [APYX_CONTRACTS.usdc, minOut, APYX_CONTRACTS.usdc, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
  ]).toLowerCase();
  assert.throws(
    () => verifyFlashLoopRouterCalldata({
      routerMode: 'pendle',
      routerData: badMintSy,
      vaultAddress: TEST_VAULT,
      tokenIn: APYX_CONTRACTS.apyUsd,
      tokenOut: APYX_CONTRACTS.usdc,
      amountInRaw: amtIn,
      minOutRaw: minOut,
    }),
    /tokenMintSy/,
  );

  // Pendle: tokenRedeemSy 高位非零脏字节必须被拒绝
  const okSwapToken = PENDLE_TEST_IFACE.encodeFunctionData('swapTokenToToken', [
    TEST_VAULT,
    minOut,
    [APYX_CONTRACTS.apyUsd, amtIn, APYX_CONTRACTS.apyUsd, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
    [APYX_CONTRACTS.usdc, minOut, APYX_CONTRACTS.usdc, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
  ]).toLowerCase();
  const dirtyRedeemSy = okSwapToken.replace(
    '000000000000000000000000' + APYX_CONTRACTS.usdc.slice(2).toLowerCase(),
    '000000000000000000000001' + APYX_CONTRACTS.usdc.slice(2).toLowerCase(),
  );
  // 确保替换了 tokenRedeemSy（第二次出现，或者直接污染最后一个 usdc 槽位）
  const lastIdx = okSwapToken.lastIndexOf('000000000000000000000000' + APYX_CONTRACTS.usdc.slice(2).toLowerCase());
  assert.ok(lastIdx > 0 && dirtyRedeemSy !== okSwapToken);
  const dirtyRedeemExact = okSwapToken.slice(0, lastIdx) + '000000000000000000000001' + APYX_CONTRACTS.usdc.slice(2).toLowerCase() + okSwapToken.slice(lastIdx + 64);
  assert.throws(
    () => verifyFlashLoopRouterCalldata({
      routerMode: 'pendle',
      routerData: dirtyRedeemExact,
      vaultAddress: TEST_VAULT,
      tokenIn: APYX_CONTRACTS.apyUsd,
      tokenOut: APYX_CONTRACTS.usdc,
      amountInRaw: amtIn,
      minOutRaw: minOut,
    }),
    /地址无效|高位|脏|address|非规范/i,
  );

  // Pendle swapTokenToTokenViaSy：未知 SY 不在白名单 -> hopVerified=false；白名单 SY (apyUsd) -> hopVerified=true
  assert.ok(PENDLE_ALLOWED_SY_ADDRESSES.has(APYX_CONTRACTS.apyUsd.toLowerCase()));
  const unknownSyData = PENDLE_TEST_IFACE.encodeFunctionData('swapTokenToTokenViaSy', [
    TEST_VAULT,
    badToken,
    [APYX_CONTRACTS.apyUsd, amtIn, APYX_CONTRACTS.apyUsd, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
    [APYX_CONTRACTS.usdc, minOut, APYX_CONTRACTS.usdc, TEST_OFFICIAL_PENDLE_SWAP, [0, zeroAddr, '0x', false]],
  ]).toLowerCase();
  const unknownSyVer = verifyFlashLoopRouterCalldata({
    routerMode: 'pendle',
    routerData: unknownSyData,
    vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountInRaw: amtIn,
    minOutRaw: minOut,
  });
  assert.equal(unknownSyVer.hopVerified, false, '非白名单 SY 绝不得置 hopVerified=true');
  assert.equal(unknownSyVer.partnerFeeZero, false);

  // ParaSwap CurveV2：白名单池 + 合法 i/j + curveData=0 放行；未知池或非法 curveData 或错方向拒绝
  const curveV2Ok = PARASWAP_TEST_IFACE.encodeFunctionData('swapExactAmountInOnCurveV2', [
    [0n, 0n, 1n, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, amtIn, 140n * 10n ** 18n, 145n * 10n ** 18n, '0x' + '00'.repeat(32), TEST_VAULT],
    0n,
    '0x',
  ]).toLowerCase();
  const cv2Ver = verifyFlashLoopRouterCalldata({
    routerMode: 'paraswap',
    routerData: curveV2Ok,
    vaultAddress: TEST_VAULT,
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.apxUsd,
    amountInRaw: amtIn,
    minOutRaw: 135n * 10n ** 18n,
  });
  assert.equal(cv2Ver.hopVerified, true);
  assert.deepEqual(cv2Ver.verifiedPools, [APYX_CONTRACTS.curveApyApx.toLowerCase()]);

  const curveV2BadPool = PARASWAP_TEST_IFACE.encodeFunctionData('swapExactAmountInOnCurveV2', [
    [0n, 0n, 1n, badToken, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, amtIn, 140n * 10n ** 18n, 145n * 10n ** 18n, '0x' + '00'.repeat(32), TEST_VAULT],
    0n,
    '0x',
  ]).toLowerCase();
  assert.throws(
    () => verifyFlashLoopRouterCalldata({
      routerMode: 'paraswap',
      routerData: curveV2BadPool,
      vaultAddress: TEST_VAULT,
      tokenIn: APYX_CONTRACTS.apyUsd,
      tokenOut: APYX_CONTRACTS.apxUsd,
      amountInRaw: amtIn,
      minOutRaw: 135n * 10n ** 18n,
    }),
    /不在 Apyx 白名单池清单/,
  );

  const curveV2BadData = PARASWAP_TEST_IFACE.encodeFunctionData('swapExactAmountInOnCurveV2', [
    [2n, 0n, 1n, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, amtIn, 140n * 10n ** 18n, 145n * 10n ** 18n, '0x' + '00'.repeat(32), TEST_VAULT],
    0n,
    '0x',
  ]).toLowerCase();
  assert.throws(
    () => verifyFlashLoopRouterCalldata({
      routerMode: 'paraswap',
      routerData: curveV2BadData,
      vaultAddress: TEST_VAULT,
      tokenIn: APYX_CONTRACTS.apyUsd,
      tokenOut: APYX_CONTRACTS.apxUsd,
      amountInRaw: amtIn,
      minOutRaw: 135n * 10n ** 18n,
    }),
    /curveData/,
  );

  const curveV2BadDir = PARASWAP_TEST_IFACE.encodeFunctionData('swapExactAmountInOnCurveV2', [
    [0n, 1n, 0n, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, amtIn, 140n * 10n ** 18n, 145n * 10n ** 18n, '0x' + '00'.repeat(32), TEST_VAULT],
    0n,
    '0x',
  ]).toLowerCase();
  assert.throws(
    () => verifyFlashLoopRouterCalldata({
      routerMode: 'paraswap',
      routerData: curveV2BadDir,
      vaultAddress: TEST_VAULT,
      tokenIn: APYX_CONTRACTS.apyUsd,
      tokenOut: APYX_CONTRACTS.apxUsd,
      amountInRaw: amtIn,
      minOutRaw: 135n * 10n ** 18n,
    }),
    /币种索引/,
  );
});

test('R3 审查回归 [P1-3]：planFlashLoopOperatorTx 与 planFlashLoopSelfCancelTx 严禁静默截断 minMaxFeePerGasWei/minPriorityFeeWei 签发欠价 RBF', async () => {
  const makeRbfRpc = (opts: {
    baseFeeGwei?: bigint;
    tipGwei?: bigint;
    ethWei?: bigint;
    estGas?: bigint;
  } = {}): RpcClient => {
    const baseFeeWei = (opts.baseFeeGwei ?? 10n) * 1_000_000_000n;
    const tipWei = (opts.tipGwei ?? 5n) * 1_000_000_000n;
    const ethWei = opts.ethWei ?? 10n * 10n ** 18n;
    const estGas = opts.estGas ?? 100_000n;
    return {
      async request() { throw new Error('unused'); },
      async batch(calls) {
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
          if (c.method === 'eth_getBlockByNumber') {
            return { ok: true, result: { number: '0x1957500', baseFeePerGas: '0x' + baseFeeWei.toString(16) } };
          }
          if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x5' };
          if (c.method === 'eth_getBalance') return { ok: true, result: '0x' + ethWei.toString(16) };
          if (c.method === 'eth_getCode') return { ok: true, result: TEST_MOCK_RUNTIME_CODE };
          if (c.method === 'eth_estimateGas') return { ok: true, result: '0x' + estGas.toString(16) };
          if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x' + tipWei.toString(16) };
          return { ok: false, error: new RpcError(-32601, 'unknown', c.method) };
        });
      },
    };
  };
  const isGasTooHigh409 = (err: unknown): boolean =>
    err instanceof ContractError && err.status === 409 && err.code === 'gas_too_high';

  // 1) planFlashLoopOperatorTx: maxGasWeiCap 钳制低于 minMaxFeePerGasWei -> 必须拒签 409 gas_too_high
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeRbfRpc({ baseFeeGwei: 10n, tipGwei: 5n }),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'emergency_pause' },
      {
        maxGasGwei: 80,
        emergencyMaxGasGwei: 100,
        minPriorityFeeWei: 20_000_000_000n,
        minMaxFeePerGasWei: 120_000_000_000n, // baseFee+tip=30 <= 100 cap, 但 100 < 120 替换门槛
      },
    ),
    isGasTooHigh409,
    'maxGasWeiCap 钳制后低于 minMaxFeePerGasWei 必须拒签 409 gas_too_high',
  );

  // 2) planFlashLoopOperatorTx: isRiskReducing 的 capByFee 钳制低于 minMaxFeePerGasWei -> 必须拒签 409 gas_too_high
  // estGas=100_000 -> gasLimit=125_000; capByFee = 80 gwei (>= minRequiredMaxFee=30 gwei, 但 < minMaxFeePerGasWei=100 gwei)
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeRbfRpc({ baseFeeGwei: 10n, tipGwei: 5n, estGas: 100_000n }),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'emergency_pause' },
      {
        emergencyMaxGasGwei: 500,
        emergencyMaxFeeWei: 125_000n * 80_000_000_000n,
        minPriorityFeeWei: 20_000_000_000n,
        minMaxFeePerGasWei: 100_000_000_000n,
      },
    ),
    isGasTooHigh409,
    'capByFee 钳制后低于 minMaxFeePerGasWei 必须拒签 409 gas_too_high',
  );

  // 3) planFlashLoopOperatorTx: isRiskReducing 的 capByBalance 钳制低于 minMaxFeePerGasWei -> 必须拒签 409 gas_too_high
  // gasLimit=125_000; ethWei 仅够 70 gwei (>= minRequiredMaxFee=30 gwei, 但 < minMaxFeePerGasWei=100 gwei)
  await assert.rejects(
    () => planFlashLoopOperatorTx(
      makeRbfRpc({ baseFeeGwei: 10n, tipGwei: 5n, estGas: 100_000n, ethWei: 125_000n * 70_000_000_000n }),
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'emergency_pause' },
      {
        emergencyMaxGasGwei: 500,
        minPriorityFeeWei: 20_000_000_000n,
        minMaxFeePerGasWei: 100_000_000_000n,
      },
    ),
    isGasTooHigh409,
    'capByBalance 钳制后低于 minMaxFeePerGasWei 必须拒签 409 gas_too_high',
  );

  // 4) planFlashLoopOperatorTx: 门槛满足上限时正常放行且不低于门槛
  const okOpPlan = await planFlashLoopOperatorTx(
    makeRbfRpc({ baseFeeGwei: 10n, tipGwei: 5n }),
    TEST_VAULT,
    TEST_OP_ADDR,
    TEST_EXPECTED_CODE_HASH,
    { kind: 'emergency_pause' },
    {
      emergencyMaxGasGwei: 200,
      minPriorityFeeWei: 20_000_000_000n,
      minMaxFeePerGasWei: 120_000_000_000n,
    },
  );
  assert.ok(BigInt(okOpPlan.maxPriorityFeePerGas) >= 20_000_000_000n);
  assert.ok(BigInt(okOpPlan.maxFeePerGas) >= 120_000_000_000n);

  // 5) planFlashLoopSelfCancelTx: maxGasWeiCap（显式与默认 1500 gwei）钳制低于 minMaxFeePerGasWei -> 必须拒签 409 gas_too_high
  await assert.rejects(
    () => planFlashLoopSelfCancelTx(makeRbfRpc({ baseFeeGwei: 10n, tipGwei: 5n }), TEST_OP_ADDR, {
      nonce: 5,
      maxGasGwei: 80,
      emergencyMaxGasGwei: 100,
      minPriorityFeeWei: 20_000_000_000n,
      minMaxFeePerGasWei: 120_000_000_000n,
    }),
    isGasTooHigh409,
    'self-cancel 受显式 emergencyMaxGasGwei 钳制低于 minMaxFeePerGasWei 必须拒签 409 gas_too_high',
  );
  await assert.rejects(
    () => planFlashLoopSelfCancelTx(makeRbfRpc({ baseFeeGwei: 10n, tipGwei: 5n }), TEST_OP_ADDR, {
      nonce: 5,
      maxGasGwei: 80,
      minPriorityFeeWei: 20_000_000_000n,
      minMaxFeePerGasWei: 1_600_000_000_000n, // 1600 gwei > 默认 1500 gwei 急停上限
    }),
    isGasTooHigh409,
    'self-cancel 受默认 1500 gwei 上限钳制低于 minMaxFeePerGasWei 必须拒签 409 gas_too_high',
  );
  await assert.rejects(
    () => planFlashLoopSelfCancelTx(makeRbfRpc({ baseFeeGwei: 10n, tipGwei: 5n }), TEST_OP_ADDR, {
      nonce: 5,
      maxGasGwei: 80,
      emergencyMaxGasGwei: 100,
      minPriorityFeeWei: 120_000_000_000n,
      minMaxFeePerGasWei: 130_000_000_000n,
    }),
    isGasTooHigh409,
    'self-cancel minPriorityFeeWei 超上限必须拒签 409 gas_too_high',
  );
});

test('审计 P2 & P3：WS 首帧链 ID 校验、块高上限拦截（newHeads/心跳/logs）、循环贷多 RPC 跳变防毒化自愈与 planFlashLoopOperatorTx 截止块上下界校验', async () => {
  // 1) createBlockHeadWatcher：首帧 eth_chainId 非主网（Base 0x2105）立即断开并降级 HTTP，不发 eth_subscribe
  {
    FakeWebSocket.instances = [];
    const blocks: Array<{ n: number; source: 'ws' | 'http' }> = [];
    let httpPolls = 0;
    const watcher = createBlockHeadWatcher({
      wsUrl: 'wss://wrong-chain.example.com/ws',
      httpPollFallbackMs: 40,
      reconnectBackoffMs: [5_000],
      WebSocketImpl: FakeWebSocket,
      readLatestBlock: async () => { httpPolls++; return 20_000_000; },
      onNewBlock: (n, _at, source) => { blocks.push({ n, source }); },
    });
    try {
      watcher.start();
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      assert.equal(ws.sent.length, 1);
      const req = JSON.parse(ws.sent[0]!) as { id: number; method: string };
      assert.equal(req.method, 'eth_chainId');
      ws.emitMessage({ jsonrpc: '2.0', id: req.id, result: '0x2105' });
      assert.equal(ws.sent.length, 1, '链 ID 不匹配时绝不可发送 eth_subscribe');
      assert.equal(ws.closed, true, '链 ID 不匹配须立刻关闭 WS 连接');
      assert.equal(watcher.getStatus().wsConnected, false);
      assert.equal(watcher.getStatus().fallbackPolling, true);
      await sleep(70);
      assert.ok(httpPolls >= 1, '断开后须切换 HTTP 兜底');
      assert.ok(blocks.some(b => b.n === 20_000_000 && b.source === 'http'));
    } finally {
      watcher.stop();
    }
  }

  // 2) createBlockHeadWatcher：WS newHeads、心跳 eth_blockNumber、logs 均不得超过 HTTP 锚点上界（+maxWsAheadBlocks）
  {
    FakeWebSocket.instances = [];
    let nowMs = 1_800_000_000_000;
    const nowSec = () => Math.floor(nowMs / 1000);
    const blocks: Array<{ n: number; source: 'ws' | 'http' }> = [];
    const swaps: CurveSwapLogEvent[] = [];
    const watcher = createBlockHeadWatcher({
      wsUrl: 'wss://rogue-height.example.com/ws',
      httpPollFallbackMs: 60_000,
      reconnectBackoffMs: [60_000],
      heartbeatMs: 25,
      staleWsMs: 60_000,
      maxWsAheadBlocks: 16,
      now: () => nowMs,
      getHttpAnchor: () => ({ blockNumber: 20_000_000, observedAtMs: nowMs }),
      WebSocketImpl: FakeWebSocket,
      readLatestBlock: async () => 20_000_000,
      onNewBlock: (n, _at, source) => { blocks.push({ n, source }); },
      onSwapLog: ev => { swaps.push(ev); },
    });
    try {
      watcher.start();
      const ws1 = FakeWebSocket.instances[0]!;
      ws1.emitOpen();
      const cid1 = JSON.parse(ws1.sent[0]!) as { id: number };
      ws1.emitMessage({ jsonrpc: '2.0', id: cid1.id, result: '0x1' });
      const subHead1 = JSON.parse(ws1.sent[1]!) as { id: number };
      ws1.emitMessage({ jsonrpc: '2.0', id: subHead1.id, result: '0xsubH1' });
      // 先收一个合法新块 20_000_005
      ws1.emitMessage({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xsubH1', result: { number: '0x' + (20_000_005).toString(16), timestamp: '0x' + (nowSec() - 2).toString(16) } },
      });
      assert.equal(watcher.getStatus().lastBlockNumber, 20_000_005);
      // 再推送虚高块 20_000_500 -> 拒收、不推进 lastBlockNumber、立刻断线降级
      ws1.emitMessage({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xsubH1', result: { number: '0x' + (20_000_500).toString(16), timestamp: '0x' + (nowSec() - 1).toString(16) } },
      });
      assert.equal(watcher.getStatus().lastBlockNumber, 20_000_005, 'newHeads 虚高块号不得污染 lastBlockNumber');
      assert.equal(ws1.closed, true, 'newHeads 虚高块号须触发断线降级');
      assert.equal(blocks.some(b => b.n === 20_000_500), false);
    } finally {
      watcher.stop();
    }

    // 测试 WS logs（Curve TokenExchange）携带虚高块号同样被拦截
    FakeWebSocket.instances = [];
    const watcherLogs = createBlockHeadWatcher({
      wsUrl: 'wss://rogue-logs.example.com/ws',
      httpPollFallbackMs: 60_000,
      reconnectBackoffMs: [60_000],
      maxWsAheadBlocks: 16,
      now: () => nowMs,
      getHttpAnchor: () => ({ blockNumber: 20_000_000, observedAtMs: nowMs }),
      WebSocketImpl: FakeWebSocket,
      readLatestBlock: async () => 20_000_000,
      onNewBlock: (n, _at, source) => { blocks.push({ n, source }); },
      onSwapLog: ev => { swaps.push(ev); },
    });
    try {
      watcherLogs.start();
      const ws2 = FakeWebSocket.instances[0]!;
      ws2.emitOpen();
      const cid2 = JSON.parse(ws2.sent[0]!) as { id: number };
      ws2.emitMessage({ jsonrpc: '2.0', id: cid2.id, result: '0x1' });
      const subHead2 = JSON.parse(ws2.sent[1]!) as { id: number };
      const subLog2 = JSON.parse(ws2.sent[2]!) as { id: number };
      ws2.emitMessage({ jsonrpc: '2.0', id: subHead2.id, result: '0xsubH2' });
      ws2.emitMessage({ jsonrpc: '2.0', id: subLog2.id, result: '0xsubL2' });
      const swapData = AbiCoder.defaultAbiCoder().encode(
        ['int128', 'uint256', 'int128', 'uint256'],
        [0n, 1_000_000_000_000_000_000n, 1n, 990_000_000n],
      );
      ws2.emitMessage({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: {
          subscription: '0xsubL2',
          result: {
            address: APYX_CONTRACTS.curveApxUsdc,
            topics: [CURVE_TOKEN_EXCHANGE_TOPIC, '0x' + '00'.repeat(12) + TEST_VAULT.slice(2)],
            data: swapData,
            blockNumber: '0x' + (20_000_999).toString(16),
            transactionHash: '0x' + 'aa'.repeat(32),
            logIndex: '0x0',
          },
        },
      });
      assert.equal(swaps.length, 0, '携带虚高块号的 WS swap 日志须被拦截');
      assert.equal(ws2.closed, true, '虚高块号 swap 日志须触发断线降级');
    } finally {
      watcherLogs.stop();
    }

    // 测试 WS 心跳 eth_blockNumber 返回虚高块号同样被拦截
    FakeWebSocket.instances = [];
    const watcherHb = createBlockHeadWatcher({
      wsUrl: 'wss://rogue-hb.example.com/ws',
      httpPollFallbackMs: 60_000,
      reconnectBackoffMs: [60_000],
      heartbeatMs: 100,
      staleWsMs: 60_000,
      maxWsAheadBlocks: 16,
      now: () => nowMs,
      getHttpAnchor: () => ({ blockNumber: 20_000_000, observedAtMs: nowMs }),
      WebSocketImpl: FakeWebSocket,
      readLatestBlock: async () => 20_000_000,
      onNewBlock: (n, _at, source) => { blocks.push({ n, source }); },
    });
    try {
      watcherHb.start();
      const ws3 = FakeWebSocket.instances[0]!;
      ws3.emitOpen();
      const cid3 = JSON.parse(ws3.sent[0]!) as { id: number };
      ws3.emitMessage({ jsonrpc: '2.0', id: cid3.id, result: '0x1' });
      await sleep(160);
      const hbFrame = ws3.sent.map(s => JSON.parse(s) as { id: number; method: string }).find(m => m.method === 'eth_blockNumber');
      assert.ok(hbFrame, '心跳应发送 eth_blockNumber');
      ws3.emitMessage({ jsonrpc: '2.0', id: hbFrame!.id, result: '0x' + (20_000_888).toString(16) });
      assert.equal(ws3.closed, true, '心跳返回虚高块号须断开 WS');
      assert.notEqual(watcherHb.getStatus().lastBlockNumber, 20_000_888);
    } finally {
      watcherHb.stop();
    }
  }

  // 3) createFailoverFlashLoopRpc：拦截 +1000 跳变、支持 2 节点共识与单节点自愈、resetHighWatermark 归零
  {
    let nowMs = 1_800_000_000_000;
    const nowSec = () => Math.floor(nowMs / 1000);
    let rogueHeight = 20_000_000;
    const rpc = createFailoverFlashLoopRpc({
      urls: ['https://fl-rogue.example.com', 'https://fl-good.example.com'],
      now: () => nowMs,
      maxHeadJumpBlocks: 64,
      createClient: url => ({
        async request(method) {
          const h = url.includes('rogue') ? rogueHeight : 20_000_002;
          if (method === 'eth_blockNumber') return '0x' + h.toString(16);
          return { number: '0x' + h.toString(16), timestamp: '0x' + (nowSec() - 2).toString(16) };
        },
        async batch(calls) {
          return calls.map(c => ({
            ok: true as const,
            result: c.method === 'eth_chainId' ? '0x1' : c.method === 'eth_getCode' ? '0x6001' : '0x',
          }));
        },
      }),
    });
    const ok1 = await rpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(ok1.number)), 20_000_000);
    rogueHeight = 20_001_000;
    const ok2 = await rpc.request('eth_blockNumber', []) as string;
    assert.equal(Number(BigInt(ok2)), 20_000_002, 'eth_blockNumber 跳变 +1000 须被拒收并切到健康备节点');
    assert.equal(rpc.getHighWatermark(), 20_000_000, 'F11: 无时间戳 eth_blockNumber 不得抬高 highWatermark');
    rpc.resetHighWatermark();
    assert.equal(rpc.getHighWatermark(), 0, 'resetHighWatermark 须立刻清零高水位');

    // 单源毒化高水位在 2 个新鲜节点一致回报 20_000_010 / 20_000_011 时自愈
    const healRpc = createFailoverFlashLoopRpc({
      urls: ['https://fl-b.example.com', 'https://fl-c.example.com'],
      now: () => nowMs,
      initialHighWatermark: 20_005_000,
      maxHeadJumpBlocks: 64,
      createClient: url => ({
        async request() {
          const h = url.includes('fl-b') ? 20_000_010 : 20_000_011;
          return { number: '0x' + h.toString(16), timestamp: '0x' + (nowSec() - 2).toString(16) };
        },
        async batch(calls) {
          return calls.map(c => ({
            ok: true as const,
            result: c.method === 'eth_chainId' ? '0x1' : c.method === 'eth_getCode' ? '0x6001' : '0x',
          }));
        },
      }),
    });
    const healed = await healRpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(healed.number)), 20_000_011);
    assert.equal(healRpc.getHighWatermark(), 20_000_011);
  }

  // 4) planFlashLoopOperatorTx：严格校验 deadlineBlock 下界（409 block_advanced 含「已达截止块」）与上界（409 deadline_block_too_far）
  {
    const curBlock = 26_572_032; // 0x1957500
    const mockRpc: RpcClient = {
      async request() { throw new Error('unused'); },
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
          if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x' + curBlock.toString(16), baseFeePerGas: '0x2540be400' } };
          if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x7' };
          if (c.method === 'eth_getBalance') return { ok: true, result: '0x2b5e3af16b1880000' };
          if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x77359400' };
          if (c.method === 'eth_getCode') return { ok: true, result: TEST_MOCK_RUNTIME_CODE };
          if (c.method === 'eth_estimateGas') return { ok: true, result: '0xc3500' };
          return { ok: false, error: new RpcError(-32601, 'unknown', null) };
        });
      },
    };
    const baseLoop = {
      equityLoan: 2_000_000_000n,
      flashAmountLoan: 4_800_000_000n,
      minColOut: 5_500n * 10n ** 18n,
      router: FLASH_LOOP_CONTRACTS.paraswapV62,
      routerData: '0xe3ead59e11223344' as const,
    };
    await assert.rejects(
      () => planFlashLoopOperatorTx(
        mockRpc,
        TEST_VAULT,
        TEST_OP_ADDR,
        TEST_EXPECTED_CODE_HASH,
        { kind: 'execute_flash_loop', params: { ...baseLoop, deadlineBlock: BigInt(curBlock) } },
        { maxDeadlineOffset: 16 },
      ),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'block_advanced' && err.message.includes('已达截止块'),
    );
    await assert.rejects(
      () => planFlashLoopOperatorTx(
        mockRpc,
        TEST_VAULT,
        TEST_OP_ADDR,
        TEST_EXPECTED_CODE_HASH,
        { kind: 'execute_flash_loop', params: { ...baseLoop, deadlineBlock: BigInt(curBlock + 17) } },
        { maxDeadlineOffset: 16 },
      ),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'deadline_block_too_far',
    );
    const ok = await planFlashLoopOperatorTx(
      mockRpc,
      TEST_VAULT,
      TEST_OP_ADDR,
      TEST_EXPECTED_CODE_HASH,
      { kind: 'execute_flash_loop', params: { ...baseLoop, deadlineBlock: BigInt(curBlock + 16) } },
      { maxDeadlineOffset: 16 },
    );
    assert.equal(ok.blockNumber, curBlock);

    // R3 回归 [B-P2-1]：eth_estimateGas 因区块推进而 EVM revert(code 3) 时，须优先归类为 409 block_advanced 而非 simulation_reverted
    const revertAfterDeadlineRpc: RpcClient = {
      async request() { throw new Error('unused'); },
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
          if (c.method === 'eth_getBlockByNumber') return { ok: true, result: { number: '0x' + curBlock.toString(16), baseFeePerGas: '0x2540be400' } };
          if (c.method === 'eth_getTransactionCount') return { ok: true, result: '0x7' };
          if (c.method === 'eth_getBalance') return { ok: true, result: '0x2b5e3af16b1880000' };
          if (c.method === 'eth_maxPriorityFeePerGas') return { ok: true, result: '0x77359400' };
          if (c.method === 'eth_getCode') return { ok: true, result: TEST_MOCK_RUNTIME_CODE };
          if (c.method === 'eth_estimateGas') return { ok: false, error: new RpcError(3, 'execution reverted: DeadlineExpired', null) };
          return { ok: false, error: new RpcError(-32601, 'unknown', null) };
        });
      },
    };
    await assert.rejects(
      () => planFlashLoopOperatorTx(
        revertAfterDeadlineRpc,
        TEST_VAULT,
        TEST_OP_ADDR,
        TEST_EXPECTED_CODE_HASH,
        { kind: 'execute_flash_loop', params: { ...baseLoop, deadlineBlock: BigInt(curBlock) } },
        { maxDeadlineOffset: 16 },
      ),
      (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'block_advanced',
      '[B-P2-1] 过期 deadline 导致的 estimateGas revert 须优先判 block_advanced 而非 simulation_reverted',
    );
  }

  // 5) R3 回归 [B-P1-1 / B-P2-2]：WS 链 ID 校验前抢跑消息丢弃、链 ID RPC 报错断开、WS 时间戳过期拦截、裸块号 HTTP 轮询不覆写锚点
  {
    FakeWebSocket.instances = [];
    let nowMs = 1_800_000_000_000;
    const nowSec = () => Math.floor(nowMs / 1000);
    const preBlocks: number[] = [];
    const preSwaps: CurveSwapLogEvent[] = [];
    const wPre = createBlockHeadWatcher({
      wsUrl: 'wss://pre-chain.example.com/ws',
      httpPollFallbackMs: 60_000,
      reconnectBackoffMs: [60_000],
      now: () => nowMs,
      WebSocketImpl: FakeWebSocket,
      readLatestBlock: async () => null,
      onNewBlock: n => { preBlocks.push(n); },
      onSwapLog: ev => { preSwaps.push(ev); },
    });
    try {
      wPre.start();
      const ws = FakeWebSocket.instances[0]!;
      ws.emitOpen();
      const cidReq = JSON.parse(ws.sent[0]!) as { id: number };
      // 在回复 eth_chainId 之前抢先推送 newHeads 与 logs -> 必须全部丢弃
      ws.emitMessage({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xfake', result: { number: '0x' + (20_000_001).toString(16), timestamp: '0x' + nowSec().toString(16) } },
      });
      assert.equal(preBlocks.length, 0, 'eth_chainId 未校验通过前不得接收任何 newHeads');
      assert.equal(preSwaps.length, 0);
      // eth_chainId 返回 JSON-RPC 错误 -> 立即关闭并降级 HTTP
      ws.emitMessage({ jsonrpc: '2.0', id: cidReq.id, error: { code: -32000, message: 'unauthorized' } });
      assert.equal(ws.closed, true, 'eth_chainId 返回错误须立即断开 WS');
      assert.equal(wPre.getStatus().fallbackPolling, true);
    } finally {
      wPre.stop();
    }

    // WS 推送过期时间戳（滞后 300s > 120s）-> 拒收并断开；同时验证裸数字 readLatestBlock 不会用陈旧值覆写 lastHttpAnchor 误杀健康 WS
    FakeWebSocket.instances = [];
    const staleBlocks: number[] = [];
    const wStale = createBlockHeadWatcher({
      wsUrl: 'wss://stale-ts.example.com/ws',
      httpPollFallbackMs: 25,
      reconnectBackoffMs: [60_000],
      maxWsAheadBlocks: 16,
      now: () => nowMs,
      WebSocketImpl: FakeWebSocket,
      readLatestBlock: async () => 19_999_000, // 模拟无时间戳的陈旧裸数字快照
      onNewBlock: n => { staleBlocks.push(n); },
    });
    try {
      wStale.start();
      const ws = FakeWebSocket.instances[0]!;
      await sleep(50); // 让兜底 HTTP 先轮询拿到裸数字 19_999_000
      ws.emitOpen();
      const cidReq = JSON.parse(ws.sent[0]!) as { id: number };
      ws.emitMessage({ jsonrpc: '2.0', id: cidReq.id, result: '0x1' });
      const subReq = JSON.parse(ws.sent[1]!) as { id: number };
      ws.emitMessage({ jsonrpc: '2.0', id: subReq.id, result: '0xsubS' });
      // 健康主网新块（20_000_000，新鲜时间戳）不得被前面裸数字 19_999_000 误杀
      ws.emitMessage({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xsubS', result: { number: '0x' + (20_000_000).toString(16), timestamp: '0x' + (nowSec() - 2).toString(16) } },
      });
      assert.equal(ws.closed, false, '[B-P1-1] 无时间戳裸数字不得覆写 lastHttpAnchor 误杀主网 WS');
      assert.equal(wStale.getStatus().lastBlockNumber, 20_000_000);
      // 随后推送过期时间戳（滞后 300s）-> 拒收并断开 WS
      ws.emitMessage({
        jsonrpc: '2.0',
        method: 'eth_subscription',
        params: { subscription: '0xsubS', result: { number: '0x' + (20_000_001).toString(16), timestamp: '0x' + (nowSec() - 300).toString(16) } },
      });
      assert.equal(ws.closed, true, 'WS 区块时间戳过期须拒收并断开连接');
      assert.equal(wStale.getStatus().lastBlockNumber, 20_000_000);
    } finally {
      wStale.stop();
    }
  }

  // 6) R3 回归 [B-P0-3 / B-P2-2]：createFailoverFlashLoopRpc batch() 跳变拦截与共识自愈、单节点 2 拍自愈及外部 recordHighWatermark 防复毒
  {
    let nowMs = 1_800_000_000_000;
    const nowSec = () => Math.floor(nowMs / 1000);
    const healedHeights: number[] = [];
    let rogueBatchH = 20_000_000;
    const batchRpc = createFailoverFlashLoopRpc({
      urls: ['https://fl-batch-a.example.com', 'https://fl-batch-b.example.com', 'https://fl-batch-c.example.com'],
      now: () => nowMs,
      initialHighWatermark: 20_005_000,
      maxHeadJumpBlocks: 64,
      onWatermarkHealed: h => { healedHeights.push(h); },
      createClient: url => ({
        async request() { throw new Error('unused'); },
        async batch(calls) {
          const h = url.includes('batch-a') ? rogueBatchH : url.includes('batch-b') ? 20_000_010 : 20_000_011;
          return calls.map(c => ({
            ok: true as const,
            result: c.method === 'eth_chainId'
              ? '0x1'
              : c.method === 'eth_getCode'
                ? '0x6001'
                : { number: '0x' + h.toString(16), timestamp: '0x' + (nowSec() - 2).toString(16) },
          }));
        },
      }),
    });
    rogueBatchH = 20_006_000; // 超出初始高水位上限 -> batch 拒绝并切至 b/c 共识自愈
    const batchRes = await batchRpc.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }]);
    assert.equal(batchRes[0]?.ok, true);
    assert.equal(batchRpc.getHighWatermark(), 20_000_011, 'batch() 路径须完成 2 节点共识自愈');
    assert.deepEqual(healedHeights, [20_000_011], '自愈须触发 onWatermarkHealed 回调');
    // 外部调用 recordHighWatermark(20_005_000) 超出上界，不得复毒高水位
    batchRpc.recordHighWatermark(20_005_000);
    assert.equal(batchRpc.getHighWatermark(), 20_000_011, '[B-P0-3] 外部超上界 recordHighWatermark 不得复毒已自愈高水位');

    // 单节点 poisonResetStaleMs 连续两拍严格递增新鲜块自愈
    let soleH = 20_000_020;
    const soleHealed: number[] = [];
    const soleRpc = createFailoverFlashLoopRpc({
      urls: ['https://fl-sole.example.com'],
      now: () => nowMs,
      initialHighWatermark: 20_005_000,
      maxHeadJumpBlocks: 64,
      poisonResetStaleMs: 120_000,
      onWatermarkHealed: h => { soleHealed.push(h); },
      createClient: () => ({
        async request() {
          return { number: '0x' + soleH.toString(16), timestamp: '0x' + (nowSec() - 2).toString(16) };
        },
        async batch(calls) {
          return calls.map(c => ({
            ok: true as const,
            result: c.method === 'eth_chainId' ? '0x1' : c.method === 'eth_getCode' ? '0x6001' : '0x',
          }));
        },
      }),
    });
    await assert.rejects(() => soleRpc.request('eth_getBlockByNumber', ['latest', false]));
    nowMs += 125_000;
    await assert.rejects(() => soleRpc.request('eth_getBlockByNumber', ['latest', false]));
    nowMs += 12_000;
    soleH = 20_000_021;
    const soleRecovered = await soleRpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
    assert.equal(Number(BigInt(soleRecovered.number)), 20_000_021);
    assert.deepEqual(soleHealed, [20_000_021], '单节点 2 拍自愈须触发 onWatermarkHealed');
  }
});

test('validateFlashLoopConfig 与 resolveFlashLoopEntryPolicy：动态折价阶梯 1..5 档校验、预设与双口径休市 LTV 解析', () => {
  // 1) 推荐预设：apyusd-usdc 与 apyusd-apxusd 均严格通过校验
  const usdcLadderCfg = validateFlashLoopConfig({
    ...DEFAULT_FLASH_LOOP_CONFIG,
    discountLadderEnabled: true,
    discountLadder: [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc']],
    emergencyDeLoopLtvPct: 78,
  });
  assert.equal(usdcLadderCfg.discountLadderEnabled, true);
  assert.equal(usdcLadderCfg.discountLadder.length, 3);
  assert.deepEqual(usdcLadderCfg.discountLadder[2], { minDiscountPct: 12, maxDebtSharePct: 100, targetSafeLtvPct: 75, offHoursMaxSafeLtvPct: 68 });

  const apxBase = getDefaultFlashLoopConfigForMarket('apyusd-apxusd');
  const apxLadderCfg = validateFlashLoopConfig({
    ...apxBase,
    discountLadderEnabled: true,
    discountLadder: [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-apxusd']],
    emergencyDeLoopLtvPct: 78,
  });
  assert.equal(apxLadderCfg.discountLadder.length, 3);
  assert.equal(apxLadderCfg.discountLadder[0]!.minDiscountPct, 3.5);

  // 2) 旧配置四种形态归一化：阶梯关闭 / 开启但为空 / 已配置但关闭 -> 按基础三项合成一档；开启且非空 -> 直接用阶梯
  const legacyBase = { ...DEFAULT_FLASH_LOOP_CONFIG, minDiscountPct: 9, targetSafeLtvPct: 66, offHoursMaxSafeLtvPct: 57 };
  const synthesized = [{ minDiscountPct: 9, maxDebtSharePct: 100, targetSafeLtvPct: 66, offHoursMaxSafeLtvPct: 57 }];
  const shapeOff = validateFlashLoopConfig({ ...legacyBase, discountLadderEnabled: false, discountLadder: [] });
  const shapeEmpty = validateFlashLoopConfig({ ...legacyBase, discountLadderEnabled: true, discountLadder: [] });
  const shapeConfiguredOff = validateFlashLoopConfig({
    ...legacyBase,
    discountLadderEnabled: false,
    discountLadder: [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc']],
  });
  const shapeOn = validateFlashLoopConfig({
    ...legacyBase,
    discountLadderEnabled: true,
    discountLadder: [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc']],
  });
  for (const cfg of [shapeOff, shapeEmpty, shapeConfiguredOff]) {
    assert.deepEqual(cfg.discountLadder, synthesized);
  }
  assert.deepEqual(shapeOn.discountLadder, [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc']]);
  // 旧形态缺 offHoursMaxSafeLtvPct 时沿用 min(58, targetSafeLtvPct)
  const { offHoursMaxSafeLtvPct: _dropOffHours, ...legacyNoOffHours } = { ...legacyBase, discountLadderEnabled: false, discountLadder: [] };
  assert.equal(validateFlashLoopConfig(legacyNoOffHours).discountLadder[0]!.offHoursMaxSafeLtvPct, 58);
  // 写出的配置带兼容镜像：discountLadderEnabled 恒为 true，基础三项等于首档，enabled 原样保留
  for (const cfg of [shapeOff, shapeEmpty, shapeConfiguredOff, shapeOn, validateFlashLoopConfig({ ...shapeOn, enabled: true })]) {
    const first = cfg.discountLadder[0]!;
    assert.equal(cfg.discountLadderEnabled, true);
    assert.equal(cfg.minDiscountPct, first.minDiscountPct);
    assert.equal(cfg.targetSafeLtvPct, first.targetSafeLtvPct);
    assert.equal(cfg.offHoursMaxSafeLtvPct, first.offHoursMaxSafeLtvPct);
    // 再次校验幂等
    assert.deepEqual(validateFlashLoopConfig(cfg), cfg);
    // v0.233.0 校验对基础三项的约束：写出的配置须全部满足，才能直接回滚
    const maxRungLtv = Math.max(...cfg.discountLadder.map(r => r.targetSafeLtvPct));
    assert.ok(cfg.targetExitCrRatioPct > 100 - cfg.minDiscountPct);
    assert.ok((cfg.maxDiscountPct ?? 0) > cfg.minDiscountPct);
    assert.ok(cfg.emergencyDeLoopLtvPct >= Math.max(cfg.targetSafeLtvPct, maxRungLtv) + 3);
    assert.ok(cfg.offHoursMaxSafeLtvPct <= cfg.targetSafeLtvPct);
  }
  assert.equal(validateFlashLoopConfig({ ...shapeOn, enabled: true }).enabled, true);
  assert.equal(shapeOn.enabled, false);

  // 阶梯开启时最多 5 档
  const sixRungs = Array.from({ length: 6 }, (_, i) => ({
    minDiscountPct: 5 + i * 2,
    maxDebtSharePct: 20 + i * 15,
    targetSafeLtvPct: 60 + i * 2,
    offHoursMaxSafeLtvPct: 55 + i * 2,
  }));
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, discountLadderEnabled: true, discountLadder: sixRungs }),
    /最多配置 5 个档位/,
  );

  // 3) 非空即校验（含 discountLadderEnabled: true）
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      discountLadderEnabled: true,
      discountLadder: [
        { minDiscountPct: 8, maxDebtSharePct: 50, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 },
        { minDiscountPct: 8, maxDebtSharePct: 80, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 63 },
      ],
    }),
    /严格高于上一档/,
  );
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      discountLadderEnabled: true,
      discountLadder: [
        { minDiscountPct: 8, maxDebtSharePct: 50, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 },
        { minDiscountPct: 10, maxDebtSharePct: 50, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 63 },
      ],
    }),
    /累计负债比例.*严格高于上一档/,
  );
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      discountLadderEnabled: true,
      discountLadder: [
        { minDiscountPct: 8, maxDebtSharePct: 50, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 60 },
        { minDiscountPct: 10, maxDebtSharePct: 80, targetSafeLtvPct: 68, offHoursMaxSafeLtvPct: 60 },
      ],
    }),
    /目标安全 LTV.*不能低于上一档/,
  );
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      discountLadderEnabled: true,
      discountLadder: [
        { minDiscountPct: 8, maxDebtSharePct: 50, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 60 },
        { minDiscountPct: 10, maxDebtSharePct: 80, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 59 },
      ],
    }),
    /休市期最大安全 LTV.*不能低于上一档/,
  );
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      discountLadderEnabled: true,
      discountLadder: [{ minDiscountPct: 8, maxDebtSharePct: 50, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 66 }],
    }),
    /不能高于本档目标安全 LTV/,
  );
  // apyusd-usdc 禁止低于 4%，最高档须 < maxDiscountPct，targetExitCrRatioPct > 100 - rung[0]
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      discountLadderEnabled: true,
      discountLadder: [{ minDiscountPct: 3.5, maxDebtSharePct: 100, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 }],
    }),
    /最低折价触发线/,
  );
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      maxDiscountPct: 12,
      discountLadderEnabled: true,
      discountLadder: [{ minDiscountPct: 12, maxDebtSharePct: 100, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 }],
    }),
    /严格低于防接飞刀上限/,
  );
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      targetExitCrRatioPct: 92,
      discountLadderEnabled: true,
      discountLadder: [{ minDiscountPct: 8, maxDebtSharePct: 100, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 }],
    }),
    /回归退出比率.*最高开仓比率/,
  );
  // 紧急线须 >= 各档目标 LTV 最大值 + 3；已配置但关闭的阶梯被基础三项合成档取代，不参与紧急线下界与逐档校验
  assert.throws(
    () => validateFlashLoopConfig({
      ...DEFAULT_FLASH_LOOP_CONFIG,
      discountLadderEnabled: true,
      discountLadder: [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc']],
      emergencyDeLoopLtvPct: 77.9,
    }),
    /紧急减仓/,
  );
  const disabledHighRung = validateFlashLoopConfig({
    ...DEFAULT_FLASH_LOOP_CONFIG,
    discountLadderEnabled: false,
    discountLadder: [
      ...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc'],
      { minDiscountPct: 1, maxDebtSharePct: 1, targetSafeLtvPct: 99, offHoursMaxSafeLtvPct: 99 },
    ],
    targetSafeLtvPct: 65,
    emergencyDeLoopLtvPct: 68,
  });
  assert.equal(disabledHighRung.emergencyDeLoopLtvPct, 68);
  assert.deepEqual(disabledHighRung.discountLadder, [{ minDiscountPct: 8, maxDebtSharePct: 100, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 }]);

  // 4) computeLadderRungMaxDebtRaw & resolveFlashLoopEntryPolicy 双口径 + vaultMaxLtvBps 钳制
  const baseMax = 50_000n * 1_000_000n;
  assert.equal(computeLadderRungMaxDebtRaw(baseMax, 50), 25_000n * 1_000_000n);
  assert.equal(computeLadderRungMaxDebtRaw(baseMax, 80), 40_000n * 1_000_000n);
  assert.equal(computeLadderRungMaxDebtRaw(baseMax, 100), 50_000n * 1_000_000n);

  const p0 = resolveFlashLoopEntryPolicy(usdcLadderCfg, 8.2, {
    requiresStrcHedge: true,
    offHours: true,
    baseMaxDebtRaw: baseMax,
    vaultMaxLtvBps: 6800,
    hasOnchainVaultState: true,
  });
  assert.equal(p0.matchedRungIndex, 0);
  assert.equal(p0.rungMaxTotalDebtRaw, 25_000n * 1_000_000n);
  assert.equal(p0.offHoursOpenMaxSafeLtvPct, 58);
  assert.equal(p0.offHoursHoldMaxSafeLtvPct, 68);
  assert.equal(p0.effectiveTargetSafeLtvBps, 5800);
  assert.equal(p0.vaultMaxLtvClamped, true, '即使当前命中 Rung 0，配置最高档 75% > 68% 仍须标记 vaultMaxLtvClamped');

  const p2 = resolveFlashLoopEntryPolicy(usdcLadderCfg, 12.5, {
    requiresStrcHedge: true,
    offHours: false,
    baseMaxDebtRaw: baseMax,
    vaultMaxLtvBps: 6800,
    hasOnchainVaultState: true,
  });
  assert.equal(p2.matchedRungIndex, 2);
  assert.equal(p2.effectiveTargetSafeLtvBps, 7500);
  assert.equal(p2.clampedTargetSafeLtvBps, 6800);
  assert.equal(p2.vaultMaxLtvClamped, true);

  const pUnclamped = resolveFlashLoopEntryPolicy(usdcLadderCfg, 12.5, {
    requiresStrcHedge: true,
    offHours: false,
    baseMaxDebtRaw: baseMax,
    vaultMaxLtvBps: 7600,
    hasOnchainVaultState: true,
  });
  assert.equal(pUnclamped.clampedTargetSafeLtvBps, 7500);
  assert.equal(pUnclamped.vaultMaxLtvClamped, false);

  // 折价未到首档（手动开仓）：matchedRung 为 null，但按首档的目标 LTV、休市开仓上限与累计负债上限执行
  const pBelow = resolveFlashLoopEntryPolicy(usdcLadderCfg, 6, {
    requiresStrcHedge: true,
    offHours: true,
    baseMaxDebtRaw: baseMax,
    vaultMaxLtvBps: 8000,
    hasOnchainVaultState: true,
  });
  const rung0 = usdcLadderCfg.discountLadder[0]!;
  assert.equal(pBelow.matchedRungIndex, null);
  assert.equal(pBelow.matchedRung, null);
  assert.equal(pBelow.activeRungIndex, 0);
  assert.deepEqual(pBelow.activeRung, rung0);
  assert.equal(pBelow.entryMinDiscountPct, rung0.minDiscountPct);
  assert.equal(pBelow.activeTargetSafeLtvPct, rung0.targetSafeLtvPct);
  assert.equal(pBelow.offHoursOpenMaxSafeLtvPct, rung0.offHoursMaxSafeLtvPct);
  assert.equal(pBelow.rungMaxTotalDebtRaw, computeLadderRungMaxDebtRaw(baseMax, rung0.maxDebtSharePct));
  assert.equal(pBelow.effectiveTargetSafeLtvBps, Math.round(rung0.offHoursMaxSafeLtvPct * 100));
  // 未传 baseMaxDebtRaw 时不施加档位累计负债上限
  assert.equal(resolveFlashLoopEntryPolicy(usdcLadderCfg, 6).rungMaxTotalDebtRaw, null);

  // 双口径不变量：任意档休市开仓上限 <= 休市持仓线 <= 紧急线 - 3；策略最高 LTV 与休市持仓线只在各档取最大
  for (const cfg of [usdcLadderCfg, apxLadderCfg, validateFlashLoopConfig(DEFAULT_FLASH_LOOP_CONFIG)]) {
    const maxTarget = Math.max(...cfg.discountLadder.map(r => r.targetSafeLtvPct));
    const maxOffHours = Math.max(...cfg.discountLadder.map(r => r.offHoursMaxSafeLtvPct));
    for (let i = 0; i < cfg.discountLadder.length; i++) {
      const p = resolveFlashLoopEntryPolicy(cfg, cfg.discountLadder[i]!.minDiscountPct, { offHours: true, requiresStrcHedge: true });
      assert.equal(p.matchedRungIndex, i);
      assert.equal(p.maxConfiguredTargetSafeLtvPct, maxTarget);
      assert.equal(p.offHoursHoldMaxSafeLtvPct, maxOffHours);
      assert.ok(p.offHoursOpenMaxSafeLtvPct <= p.offHoursHoldMaxSafeLtvPct);
      assert.ok(p.offHoursHoldMaxSafeLtvPct <= cfg.emergencyDeLoopLtvPct - 3);
    }
  }
  // 5) P1-1 回归：vaultMaxLtvBps < targetSafeLtvBps 且带 slippageMarginBps 时，须在完成 CR 与 vaultMaxLtvBps 钳制后再扣滑点（并不得二次乘以 CR）
  const oracle24 = 1_435_500_000_000_000_000_000_000n;
  const clampedSizing = planFlashLoopSizing({
    equityUsdc6: 2_000n * 1_000_000n,
    effectiveAnchorCr: 0.99,
    cappedCr: 0.99,
    vaultRate18: 1_450_000_000_000_000_000n,
    morphoOraclePrice24: oracle24,
    spotApyPriceUsdc: 1.248885, // 13% 折价
    targetSafeLtvBps: 7_500,
    vaultMaxLtvBps: 6_800,
    slippageMarginBps: 80,
    vaultCurrentDebtUsdc6: 0n,
    vaultMaxTotalDebtUsdc6: 50_000n * 1_000_000n,
    morphoAvailableUsdc6: 500_000n * 1_000_000n,
    morphoLiquidityBufferPct: 85,
    loanDecimals: 6,
  });
  assert.equal(clampedSizing.ok, true);
  assert.equal(clampedSizing.targetOracleLtvCapBps, 6_800);
  assert.equal(clampedSizing.cappedBy, 'vault_max_ltv');
  const worstMinOut18 = (clampedSizing.estimatedApyOut18 * 9_920n) / 10_000n;
  const postClampedCheck = verifyQuotePostLtvAndDiscount({
    marketKey: 'apyusd-usdc',
    equityLoanRaw: clampedSizing.equityUsdc6,
    flashAmountLoanRaw: clampedSizing.flashAmountUsdc6,
    expectedColOut18: clampedSizing.estimatedApyOut18,
    minColOut18: worstMinOut18,
    morphoOraclePrice: oracle24,
    targetOracleLtvCapBps: clampedSizing.targetOracleLtvCapBps,
    vaultMaxLtvBps: 6_800,
    effectiveAnchorCr: 0.99,
    vaultRate18: 1_450_000_000_000_000_000n,
    minDiscountPct: 8,
    maxDiscountPct: 22,
  });
  assert.equal(postClampedCheck.ltvOkAtMinOut, true, '先钳制 6800 后扣 80bps 滑点，最坏 minOut 下边际 LTV 必须严格通过');

  const crTightSizing = planFlashLoopSizing({
    equityUsdc6: 2_000n * 1_000_000n,
    effectiveAnchorCr: 0.90,
    cappedCr: 0.99,
    vaultRate18: 1_450_000_000_000_000_000n,
    morphoOraclePrice24: oracle24,
    spotApyPriceUsdc: 1.248885, // 13% 折价（杠杆约 4.5x < 5x maxLeverage，确保测到 CR 折算与滑点留白）
    targetSafeLtvBps: 7_500,
    vaultMaxLtvBps: 7_600,
    slippageMarginBps: 80,
    vaultCurrentDebtUsdc6: 0n,
    vaultMaxTotalDebtUsdc6: 50_000n * 1_000_000n,
    morphoAvailableUsdc6: 500_000n * 1_000_000n,
    morphoLiquidityBufferPct: 85,
    loanDecimals: 6,
  });
  assert.equal(crTightSizing.targetOracleLtvCapBps, 6_818, 'CR 折算结果不得与滑点裕度叠加错位');
  assert.equal(crTightSizing.cappedBy, 'none');
  assert.ok(crTightSizing.effectiveOracleLtvBps >= 6_740 && crTightSizing.effectiveOracleLtvBps <= 6_765);
});

test('F10 & F11 回归：ownerDeLoop 拒收 max 与伪造 routerData，HTTP/WS 缺时间戳拒收、eth_blockNumber 不抬水位及 3 节点冷启动中位数防毒化', async () => {
  // ---- 1) F10：ownerDeLoop 严格拒收 'max'/UINT256_MAX 并核验 routerData ----
  const ownerCtx = {
    vaultAddress: TEST_VAULT,
    operatorAddress: TEST_OPERATOR,
    loanToken: APYX_CONTRACTS.usdc,
    adapterAddress: null,
  };
  const validCurveData = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd,
      APYX_CONTRACTS.curveApyApx,
      APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc,
      APYX_CONTRACTS.usdc,
    ],
    swapParams: [
      [0, 1, 1, 10, 2],
      [0, 1, 1, 10, 2],
    ],
    amountIn: 500n * 10n ** 18n,
    minDy: 600_000_000n,
    receiver: TEST_VAULT,
  });

  for (const badWithdraw of ['max', 'MAX', MORPHO_LOOP_UINT256_MAX.toString()]) {
    assert.throws(
      () => buildFlashLoopOwnerCalldata({
        action: 'ownerDeLoop',
        repayShares: '123456',
        withdrawCollateral: badWithdraw,
        minLoanOut: '600000000',
        router: FLASH_LOOP_CONTRACTS.curveRouterNg,
        routerData: validCurveData,
        deadlineBlock: '26572999',
      }, ownerCtx),
      (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_amount',
      `F10: withdrawCollateral=${badWithdraw} 必须以 400 invalid_amount 拒绝`,
    );
  }
  assert.throws(
    () => buildFlashLoopOwnerCalldata({
      action: 'ownerDeLoop',
      repayShares: '123456',
      withdrawCollateral: '500000000000000000000',
      minLoanOut: '0',
      router: FLASH_LOOP_CONTRACTS.curveRouterNg,
      routerData: validCurveData,
      deadlineBlock: '26572999',
    }, ownerCtx),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_amount',
    'B-P2-5: ownerDeLoop minLoanOut=0 必须以 400 invalid_amount 拒绝',
  );

  // 伪造字节桩、错误收款人、卖出量不一致、loanToken 错配及非白名单 router 均以 400 invalid_router_data 拒绝
  const wrongReceiverData = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd,
      APYX_CONTRACTS.curveApyApx,
      APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc,
      APYX_CONTRACTS.usdc,
    ],
    swapParams: [
      [0, 1, 1, 10, 2],
      [0, 1, 1, 10, 2],
    ],
    amountIn: 500n * 10n ** 18n,
    minDy: 600_000_000n,
    receiver: TEST_OPERATOR,
  });
  const wrongAmountData = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd,
      APYX_CONTRACTS.curveApyApx,
      APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc,
      APYX_CONTRACTS.usdc,
    ],
    swapParams: [
      [0, 1, 1, 10, 2],
      [0, 1, 1, 10, 2],
    ],
    amountIn: 499n * 10n ** 18n,
    minDy: 600_000_000n,
    receiver: TEST_VAULT,
  });

  for (const badCase of [
    { label: 'forged stub', router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: '0xa373cf1a00', ctx: ownerCtx },
    { label: 'wrong receiver', router: FLASH_LOOP_CONTRACTS.curveRouterNg, routerData: wrongReceiverData, ctx: ownerCtx },
    { label: 'wrong amountIn', router: FLASH_LOOP_CONTRACTS.curveRouterNg, routerData: wrongAmountData, ctx: ownerCtx },
    { label: 'wrong loanToken (apxUSD market receiving USDC)', router: FLASH_LOOP_CONTRACTS.curveRouterNg, routerData: validCurveData, ctx: { ...ownerCtx, loanToken: APYX_CONTRACTS.apxUsd } },
    { label: 'non-whitelisted router', router: APYX_CONTRACTS.usdc, routerData: validCurveData, ctx: ownerCtx },
  ]) {
    assert.throws(
      () => buildFlashLoopOwnerCalldata({
        action: 'ownerDeLoop',
        repayShares: '123456',
        withdrawCollateral: '500000000000000000000',
        minLoanOut: '600000000',
        router: badCase.router,
        routerData: badCase.routerData,
        deadlineBlock: '26572999',
      }, badCase.ctx),
      (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_router_data',
      `F10: ${badCase.label} 必须以 400 invalid_router_data 拒绝`,
    );
  }

  // ---- 2) F11(a) & (b)：HTTP 区块头缺失 timestamp 被拒、eth_blockNumber(request & batch) 不推进 highWatermark ----
  const nowMs = 1_815_000_000_000;
  const freshTsHex = '0x' + (Math.floor(nowMs / 1000) - 2).toString(16);
  const tsCheckRpc = createFailoverFlashLoopRpc({
    urls: ['https://missing-ts.example.com', 'https://zero-ts.example.com', 'https://valid-ts.example.com'],
    now: () => nowMs,
    maxHeadJumpBlocks: 64,
    createClient: url => ({
      async request(method) {
        if (method === 'eth_blockNumber') {
          return '0x' + (20_000_015).toString(16);
        }
        if (url.includes('missing-ts')) return { number: '0x' + (20_000_005).toString(16) };
        if (url.includes('zero-ts')) return { number: '0x' + (20_000_005).toString(16), timestamp: '0x0' };
        return { number: '0x' + (20_000_005).toString(16), timestamp: freshTsHex };
      },
      async batch(calls) {
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true as const, result: '0x1' };
          if (c.method === 'eth_getCode') return { ok: true as const, result: '0x6001' };
          if (c.method === 'eth_blockNumber') return { ok: true as const, result: '0x' + (20_000_018).toString(16) };
          if (url.includes('missing-ts')) return { ok: true as const, result: { number: '0x' + (20_000_005).toString(16) } };
          if (url.includes('zero-ts')) return { ok: true as const, result: { number: '0x' + (20_000_005).toString(16), timestamp: '0x0' } };
          return { ok: true as const, result: { number: '0x' + (20_000_005).toString(16), timestamp: freshTsHex } };
        });
      },
    }),
  });
  const acceptedHead = await tsCheckRpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
  assert.equal(Number(BigInt(acceptedHead.number)), 20_000_005);
  assert.equal(tsCheckRpc.activeEndpointLabel(), 'valid-ts.example.com', 'F11: 缺 timestamp 与 0x0 节点必须全部被拒并切到有效节点');
  assert.equal(tsCheckRpc.getHighWatermark(), 20_000_005);

  const bnReq = await tsCheckRpc.request('eth_blockNumber', []) as string;
  assert.equal(Number(BigInt(bnReq)), 20_000_015);
  assert.equal(tsCheckRpc.getHighWatermark(), 20_000_005, 'F11: request(eth_blockNumber) 不得抬高 highWatermark');

  const bnBatch = await tsCheckRpc.batch([{ method: 'eth_blockNumber', params: [] }]);
  assert.equal(bnBatch[0]?.ok, true);
  assert.equal(tsCheckRpc.getHighWatermark(), 20_000_005, 'F11: batch(eth_blockNumber) 不得抬高 highWatermark');

  // ---- 3) F11(c)：3 节点冷启动（highWatermark === 0）首节点携带新鲜时间戳但高度虚高时被中位数拦截 ----
  for (const useBatch of [false, true]) {
    const coldRpc = createFailoverFlashLoopRpc({
      urls: ['https://rogue-cold.example.com', 'https://honest-b.example.com', 'https://honest-c.example.com'],
      now: () => nowMs,
      maxHeadJumpBlocks: 64,
      createClient: url => {
        const h = url.includes('rogue-cold') ? 20_005_000 : url.includes('honest-b') ? 20_000_000 : 20_000_001;
        return {
          async request() {
            return { number: '0x' + h.toString(16), timestamp: freshTsHex };
          },
          async batch(calls) {
            return calls.map(c => ({
              ok: true as const,
              result: c.method === 'eth_chainId'
                ? '0x1'
                : c.method === 'eth_getCode'
                  ? '0x6001'
                  : { number: '0x' + h.toString(16), timestamp: freshTsHex },
            }));
          },
        };
      },
    });
    if (useBatch) {
      const outs = await coldRpc.batch([{ method: 'eth_getBlockByNumber', params: ['latest', false] }]);
      assert.equal(outs[0]?.ok, true);
      const blkObj = (outs[0] && outs[0].ok ? outs[0].result : null) as { number: string };
      assert.equal(Number(BigInt(blkObj.number)), 20_000_000);
    } else {
      const blkObj = await coldRpc.request('eth_getBlockByNumber', ['latest', false]) as { number: string };
      assert.equal(Number(BigInt(blkObj.number)), 20_000_000);
    }
    assert.equal(coldRpc.activeEndpointLabel(), 'honest-b.example.com', `F11(${useBatch ? 'batch' : 'request'}): 3 节点冷启动虚高首节点必须被中位数拒绝`);
    assert.equal(coldRpc.getHighWatermark(), 20_000_000, 'F11: 冷启动高水位不得被首节点虚高块毒化');
  }

  // ---- 4) F11(d)：WS newHeads 缺失 timestamp 直接拒收并断线启用 HTTP 兜底 ----
  FakeWebSocket.instances = [];
  const wsAccepted: number[] = [];
  const wsNoTsWatcher = createBlockHeadWatcher({
    wsUrl: 'wss://no-ts-ws.example.com/ws',
    httpPollFallbackMs: 60_000,
    reconnectBackoffMs: [60_000],
    now: () => nowMs,
    WebSocketImpl: FakeWebSocket,
    readLatestBlock: async () => null,
    onNewBlock: n => { wsAccepted.push(n); },
  });
  try {
    wsNoTsWatcher.start();
    const ws = FakeWebSocket.instances[0]!;
    ws.emitOpen();
    const cidReq = JSON.parse(ws.sent[0]!) as { id: number };
    ws.emitMessage({ jsonrpc: '2.0', id: cidReq.id, result: '0x1' });
    const subReq = JSON.parse(ws.sent[1]!) as { id: number };
    ws.emitMessage({ jsonrpc: '2.0', id: subReq.id, result: '0xsub_nots' });
    ws.emitMessage({
      jsonrpc: '2.0',
      method: 'eth_subscription',
      params: { subscription: '0xsub_nots', result: { number: '0x' + (20_000_001).toString(16), hash: '0x' + 'ab'.repeat(32) } },
    });
    assert.equal(wsAccepted.length, 0, 'F11: 缺失 timestamp 的 WS newHeads 必须拒收');
    assert.equal(wsNoTsWatcher.getStatus().lastBlockNumber, null);
    assert.equal(ws.closed, true, 'F11: 缺失 timestamp 的 WS 连接必须断开降级');
    assert.equal(wsNoTsWatcher.getStatus().fallbackPolling, true);
  } finally {
    wsNoTsWatcher.stop();
  }

  // ---- 5) R3 审查回归 [B-P2-4]：WS 心跳 eth_blockNumber 仅作存活与越界探针，不无时间戳推进 lastBlockNumber 水位 ----
  FakeWebSocket.instances = [];
  const hbEmitted: number[] = [];
  const hbProbeWatcher = createBlockHeadWatcher({
    wsUrl: 'wss://hb-probe.example.com/ws',
    httpPollFallbackMs: 60_000,
    reconnectBackoffMs: [60_000],
    heartbeatMs: 80,
    staleWsMs: 60_000,
    now: () => nowMs,
    getHttpAnchor: () => ({ blockNumber: 20_000_000, observedAtMs: nowMs }),
    WebSocketImpl: FakeWebSocket,
    readLatestBlock: async () => null,
    onNewBlock: n => { hbEmitted.push(n); },
  });
  try {
    hbProbeWatcher.start();
    const wsHb = FakeWebSocket.instances[0]!;
    wsHb.emitOpen();
    const cidHb = JSON.parse(wsHb.sent[0]!) as { id: number };
    wsHb.emitMessage({ jsonrpc: '2.0', id: cidHb.id, result: '0x1' });
    const subHb = JSON.parse(wsHb.sent[1]!) as { id: number };
    wsHb.emitMessage({ jsonrpc: '2.0', id: subHb.id, result: '0xsub_hb' });
    await sleep(110);
    const hbPing = wsHb.sent.map(s => JSON.parse(s) as { id: number; method: string }).find(m => m.method === 'eth_blockNumber');
    assert.ok(hbPing);
    wsHb.emitMessage({ jsonrpc: '2.0', id: hbPing!.id, result: '0x' + (20_000_003).toString(16) });
    assert.equal(hbEmitted.length, 0, 'B-P2-4: 无时间戳 WS 心跳 eth_blockNumber 不得触发 onNewBlock');
    assert.equal(hbProbeWatcher.getStatus().lastBlockNumber, null, 'B-P2-4: 无时间戳 WS 心跳不得推进 lastBlockNumber');
  } finally {
    hbProbeWatcher.stop();
  }
});

test('Wave 4 结构拆分守护：门面行数、零 as unknown as、零循环依赖与外部运行时导出 100% 等价', async () => {
  const root = process.cwd();
  const countLines = (rel: string): number => readFileSync(join(root, rel), 'utf8').split(/\r?\n/).length;

  assert.ok(countLines('src/apyx/flash-loop-engine.ts') < 1_200, 'flash-loop-engine.ts 门面应 < 1200 行');
  assert.ok(countLines('src/apyx/exec-engine.ts') < 1_200, 'exec-engine.ts 门面应 < 1200 行');
  assert.ok(countLines('web/src/ApyxLoopVaultPanel.tsx') < 300, 'ApyxLoopVaultPanel.tsx 入口应 < 300 行');

  const splitFiles = [
    'src/apyx/flash-loop-engine.ts',
    'src/apyx/exec-engine.ts',
    'web/src/ApyxLoopVaultPanel.tsx',
    ...globSync('src/apyx/flash-loop/*.ts', { cwd: root }),
    ...globSync('src/apyx/exec/*.ts', { cwd: root }),
    ...globSync('web/src/apyx-loop/*.{ts,tsx}', { cwd: root }),
  ].map(f => f.replaceAll('\\', '/')).sort();

  assert.ok(splitFiles.filter(f => f.startsWith('src/apyx/flash-loop/')).length >= 10);
  assert.ok(splitFiles.filter(f => f.startsWith('src/apyx/exec/')).length >= 7);
  assert.ok(splitFiles.filter(f => f.startsWith('web/src/apyx-loop/')).length >= 7);

  for (const rel of splitFiles) {
    const content = readFileSync(join(root, rel), 'utf8');
    assert.equal(content.includes('as unknown as'), false, `${rel} 严禁出现 as unknown as`);
    assert.equal(/\bas\s+any\b/.test(content), false, `${rel} 严禁出现 as any`);
    assert.equal(/@ts-(?:ignore|expect-error|nocheck)\b/.test(content), false, `${rel} 严禁出现 @ts-* 抑制指令`);
  }

  // 两份宿主契约 context.ts 必须保持纯类型定义、零运行时依赖（仅允许 import type）
  for (const ctxRel of ['src/apyx/flash-loop/context.ts', 'src/apyx/exec/context.ts']) {
    const ctxText = readFileSync(join(root, ctxRel), 'utf8');
    const deps = readDependencies(ctxRel, ctxText);
    assert.deepEqual([...deps.values], [], `${ctxRel} 严禁包含运行时值导入`);
    assert.deepEqual([...deps.dynamic], [], `${ctxRel} 严禁包含动态导入`);
    const nonTypeImports = ctxText.split(/\r?\n/).filter(l => /^import\s+(?!type\b)/.test(l.trim()));
    assert.deepEqual(nonTypeImports, [], `${ctxRel} 仅允许 import type 导入`);
  }

  // 核对运行时导出符号与拆分前完全一致
  const flashLoopMod = await import('../src/apyx/flash-loop-engine.ts');
  assert.deepEqual(Object.keys(flashLoopMod).sort(), [
    'ApyxFlashLoopEngine',
    'FLASH_LOOP_FINAL_UNWIND_DEFAULT_MAX_SPREAD_BPS',
    'FLASH_LOOP_FINAL_UNWIND_HARD_MAX_SPREAD_BPS',
    'FlashLoopStrcHedger',
    'parseReceiptMorphoBorrowEvent',
    'parseReceiptMorphoRepayEvent',
    'parseReceiptMorphoWithdrawCollateralEvent',
  ]);
  assert.equal(typeof flashLoopMod.ApyxFlashLoopEngine, 'function');
  assert.equal(typeof flashLoopMod.FlashLoopStrcHedger, 'function');

  const execMod = await import('../src/apyx/exec-engine.ts');
  assert.deepEqual(Object.keys(execMod).sort(), [
    'ApyxExecEngine',
    'COW_ROLLOVER_CANCEL_REASON',
    'FINALIZING_TAIL_POLL_INTERVAL_MS',
    'MAX_FINALIZING_TAILS_PER_TIER',
    'MAX_FINALIZING_TAIL_AGE_SEC',
    'computeBuyLadderBudget',
    'formatRawUnits',
    'isActiveProvisionalFill',
    'isFinalizingRolloverTail',
    'isPreExpiryEoaRolloverTail',
  ]);
  assert.equal(typeof execMod.ApyxExecEngine, 'function');
  assert.equal(typeof execMod.computeBuyLadderBudget, 'function');
  assert.equal(typeof execMod.formatRawUnits, 'function');
});

test('主网小额实盘试单价格护栏换算：computeBuyPrice1e8 向上取整与 computeSellPrice1e8 向下取整（6d USDC / 18d apxUSD）', () => {
  assert.equal(FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.min, 5);
  assert.equal(FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.max, 1_000);

  // 零抵押、负值或非法小数位返回 null；零借款/零换回返回 0n（卖价 0n 严格低于任意正 minSellPrice）
  assert.equal(computeBuyPrice1e8(0n, 10n ** 18n, 6), 0n);
  assert.equal(computeBuyPrice1e8(1_000_000n, 0n, 6), null);
  assert.equal(computeBuyPrice1e8(-1n, 10n ** 18n, 6), null);
  assert.equal(computeBuyPrice1e8(1_000_000n, 10n ** 18n, 27), null);
  assert.equal(computeSellPrice1e8(0n, 10n ** 18n, 6), 0n);
  assert.equal(computeSellPrice1e8(1_000_000n, 0n, 6), null);
  assert.equal(computeSellPrice1e8(-1n, 10n ** 18n, 6), null);

  // 6d USDC：精确整除 $1.25 / apyUSD
  assert.equal(computeBuyPrice1e8(1_250_000n, 10n ** 18n, 6), 125_000_000n);
  assert.equal(computeSellPrice1e8(1_250_000n, 10n ** 18n, 6), 125_000_000n);

  // 6d USDC：非整除场景——买价向上取整（宁严勿宽，与合约 loan * 1e20 <= col * maxBuyPrice 严格等价）
  const col6 = 3n * 10n ** 18n;
  const loan6 = 4_000_000n; // 4/3 = 1.3333333333...
  const buy6 = computeBuyPrice1e8(loan6, col6, 6)!;
  assert.equal(buy6, 133_333_334n);
  assert.equal(loan6 * 10n ** 20n <= col6 * buy6, true);
  assert.equal(loan6 * 10n ** 20n <= col6 * (buy6 - 1n), false);

  // 6d USDC：卖价向下取整（宁严勿宽，与合约 loanOut * 1e20 >= withdraw * minSellPrice 严格等价）
  const sell6 = computeSellPrice1e8(loan6, col6, 6)!;
  assert.equal(sell6, 133_333_333n);
  assert.equal(loan6 * 10n ** 20n >= col6 * sell6, true);
  assert.equal(loan6 * 10n ** 20n >= col6 * (sell6 + 1n), false);

  // 18d apxUSD：scale = 10^(26 - 18) = 10^8
  const col18 = 3n * 10n ** 18n;
  const loan18 = 4n * 10n ** 18n;
  const buy18 = computeBuyPrice1e8(loan18, col18, 18)!;
  const sell18 = computeSellPrice1e8(loan18, col18, 18)!;
  assert.equal(buy18, 133_333_334n);
  assert.equal(sell18, 133_333_333n);
  assert.equal(loan18 * 10n ** 8n <= col18 * buy18, true);
  assert.equal(loan18 * 10n ** 8n <= col18 * (buy18 - 1n), false);
  assert.equal(loan18 * 10n ** 8n >= col18 * sell18, true);
  assert.equal(loan18 * 10n ** 8n >= col18 * (sell18 + 1n), false);
});

test('[P1-D1 / P1-D11 / P2-34] Failover batch 子项可重试故障切换、Watcher fallbackPoll 对象分支防跳变与求解器本金下限/低LTV窗口', async t => {
  await t.test('P1-D1: createFailoverFlashLoopRpc.batch 对子项 -32005/-32603 与 latest 块失败触发切换，确定性 revert(code=3) 与 eth_feeHistory 不切换', async () => {
    const hits = new Map<string, number>();
    let mode: 'rate_limit' | 'latest_fail' | 'revert' | 'fee_history' = 'rate_limit';
    const makeClient = (url: string): RpcClient => ({
      async request() { return '0x1'; },
      async batch(calls: readonly RpcCall[]): Promise<RpcOutcome[]> {
        hits.set(url, (hits.get(url) ?? 0) + 1);
        const isPrimary = url.includes('primary');
        return calls.map(c => {
          if (c.method === 'eth_chainId') return { ok: true, result: '0x1' };
          if (isPrimary) {
            if (mode === 'rate_limit' && c.method === 'eth_call') {
              return { ok: false, error: new RpcError(-32005, 'rate limit exceeded', undefined) };
            }
            if (mode === 'latest_fail' && c.method === 'eth_getBlockByNumber') {
              return { ok: false, error: new RpcError(-32000, 'header unavailable', undefined) };
            }
            if (mode === 'revert' && c.method === 'eth_call') {
              return { ok: false, error: new RpcError(3, 'execution reverted', '0x08c379a0') };
            }
            if (mode === 'fee_history' && c.method === 'eth_feeHistory') {
              return { ok: false, error: new RpcError(-32601, 'method not supported', undefined) };
            }
          }
          if (c.method === 'eth_getBlockByNumber') {
            return { ok: true, result: { number: '0x1312d00', timestamp: `0x${Math.floor(1_850_000_000_000 / 1000).toString(16)}` } };
          }
          return { ok: true, result: '0x0001' };
        });
      },
    });

    // 1) 主节点 batch 返回 eth_chainId 成功 + eth_call -32005 -> 必须冷却主节点并切换到备节点
    const nowMs = 1_850_000_000_000;
    const primaryUrl = 'https://primary.rpc.example.com';
    const backupUrl = 'https://backup.rpc.example.com';
    const rpc1 = createFailoverFlashLoopRpc({
      urls: [primaryUrl, backupUrl],
      createClient: makeClient,
      now: () => nowMs,
      cooldownMs: 30_000,
    });
    mode = 'rate_limit';
    const out1 = await rpc1.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_call', params: [{ to: TEST_VAULT, data: '0x12345678' }, 'latest'] },
    ]);
    assert.equal(out1[1]?.ok, true, 'P1-D1: 主节点 batch 子项可重试故障须自动切换备节点');
    assert.equal(hits.get(primaryUrl), 1);
    assert.equal(hits.get(backupUrl), 1);
    // 冷却期内再次请求应直接命中备节点，不钉死坏主节点
    await rpc1.batch([{ method: 'eth_call', params: [{ to: TEST_VAULT, data: '0x12345678' }, 'latest'] }]);
    assert.equal(hits.get(primaryUrl), 1, '坏主节点冷却期间不得再次被钉死选中');
    assert.equal(hits.get(backupUrl), 2);

    // 2) latest 块读取失败必须触发 failover
    hits.clear();
    mode = 'latest_fail';
    const rpc2 = createFailoverFlashLoopRpc({
      urls: [primaryUrl, backupUrl],
      createClient: makeClient,
      now: () => nowMs,
    });
    const out2 = await rpc2.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_getBlockByNumber', params: ['latest', false] },
    ]);
    assert.equal(out2[1]?.ok, true, 'P1-D1: latest 块子项失败须强制切换备节点');
    assert.equal(hits.get(backupUrl), 1);

    // 3) 确定性合约 revert(code=3) 不触发冷却切换
    hits.clear();
    mode = 'revert';
    const rpc3 = createFailoverFlashLoopRpc({
      urls: [primaryUrl, backupUrl],
      createClient: makeClient,
      now: () => nowMs,
    });
    const out3 = await rpc3.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_call', params: [{ to: TEST_VAULT, data: '0x12345678' }, 'latest'] },
    ]);
    assert.equal(out3[1]?.ok, false, '确定性 revert 不应切换节点');
    assert.equal(hits.get(backupUrl) ?? 0, 0);

    // 4) eth_feeHistory 失败不触发冷却切换
    hits.clear();
    mode = 'fee_history';
    const rpc4 = createFailoverFlashLoopRpc({
      urls: [primaryUrl, backupUrl],
      createClient: makeClient,
      now: () => nowMs,
    });
    const out4 = await rpc4.batch([
      { method: 'eth_chainId', params: [] },
      { method: 'eth_feeHistory', params: ['0x4', 'latest', [25]] },
    ]);
    assert.equal(out4[1]?.ok, false, 'eth_feeHistory 单独失败不应切换主节点');
    assert.equal(hits.get(backupUrl) ?? 0, 0);
  });

  await t.test('P1-D11: BlockHeadWatcher.runFallbackPoll 对象分支拒绝跳变块与 null timestamp，不覆写水位', async () => {
    const nowMs = 1_850_000_000_000;
    const seen: number[] = [];
    const responses: BlockHeadInfo[] = [
      { number: 20_000_000, hash: null, parentHash: null, timestamp: nowMs, baseFeePerGasWei: null }, // 合法初始块
      { number: 20_050_000, hash: null, parentHash: null, timestamp: nowMs, baseFeePerGasWei: null }, // 恶意跳变 +50000 块
      { number: 20_000_002, hash: null, parentHash: null, timestamp: null, baseFeePerGasWei: null },  // 缺失 timestamp
      { number: 20_000_002, hash: null, parentHash: null, timestamp: nowMs, baseFeePerGasWei: null }, // 合法推进 +2 块
    ];
    let idx = 0;
    const watcher = createBlockHeadWatcher({
      wsUrl: null,
      httpPollFallbackMs: 30,
      now: () => nowMs,
      readLatestBlock: async () => responses[idx++] ?? null,
      onNewBlock: n => { seen.push(n); },
    });
    try {
      watcher.start();
      await new Promise(r => setTimeout(r, 250));
      assert.deepEqual(seen, [20_000_000, 20_000_002], '跳变块与 null timestamp 均须被拒收，合法块正常推进');
      assert.equal(watcher.getStatus().lastBlockNumber, 20_000_002);
    } finally {
      watcher.stop();
    }
  });

  await t.test('P2-34: solveOptimalFlashLoopSize 严守 minEquityLoanRaw 下限，且低 LTV 休市/紧闪电贷硬顶可命中可行解', () => {
    const deepPools = makeSampleLocalPools({ apxDiscount: true, shallow: false });
    const base = {
      marketKey: 'apyusd-usdc' as const,
      pools: deepPools,
      effectiveAnchorCr: 1.0,
      cappedCr: 1.0,
      morphoOraclePrice: 1_050_000_000_000_000_000_000_000n,
      targetSafeLtvBps: 6500,
      vaultMaxLtvBps: 6800,
      vaultCurrentDebtLoanRaw: 0n,
      vaultMaxTotalDebtLoanRaw: 200_000_000_000n,
      morphoAvailableLoanRaw: 500_000_000_000n,
      morphoTotalSupplyLoanRaw: 1_000_000_000_000n,
      morphoTotalBorrowLoanRaw: 500_000_000_000n,
      morphoLiquidityBufferPct: 85,
      maxPostUtilizationBps: 9_200,
      currentBorrowApyPct: 12,
      expectedHoldDays: 3,
      targetExitCrRatioPct: 97,
      minDiscountPct: 5,
      maxDiscountPct: 30,
      maxSlippageBps: 80,
      gasCostUsd: 2,
      minNetEvUsd: 5,
    };

    // 1) flashHardCap < preferred/4（如 maxDebtIncreasePerTx = 100 USDC, preferred = maxEquity = minEquity = 500 USDC）：
    // 旧逻辑回落 maxTotal/2 = 300 < 500 会产出低于最小本金下限的方案；修复后严守 equityLoanRaw >= minEquityLoanRaw
    const tightCap = solveOptimalFlashLoopSize({
      ...base,
      preferredEquityLoanRaw: 500_000_000n,
      maxEquityLoanRaw: 500_000_000n,
      minEquityLoanRaw: 500_000_000n,
      maxDebtIncreasePerTxLoanRaw: 100_000_000n,
    });
    if (tightCap.ok) {
      assert.ok(tightCap.equityLoanRaw >= 500_000_000n, `严禁输出低于 minEquityLoanRaw 的本金（实际 ${tightCap.equityLoanRaw}）`);
      assert.ok(tightCap.flashAmountLoanRaw > 0n && tightCap.flashAmountLoanRaw <= 100_000_000n);
    }
    const belowMin = solveOptimalFlashLoopSize({
      ...base,
      preferredEquityLoanRaw: 400_000_000n,
      maxEquityLoanRaw: 400_000_000n,
      minEquityLoanRaw: 500_000_000n,
    });
    assert.equal(belowMin.ok, false, 'maxEquityLoanRaw < minEquityLoanRaw 须直接拒绝');

    // 2) 美股休市 / 低 LTV 上限（targetSafeLtvBps = 1500 = 15%）且 flashHardCap 充裕：
    // 可行窗口在 (preferred, 1.18 * preferred]，旧逻辑从 1.25 * preferred 起扫会全盘漏掉；修复后命中正 EV 可行解
    const lowLtv = solveOptimalFlashLoopSize({
      ...base,
      targetSafeLtvBps: 1500,
      vaultMaxLtvBps: 6800,
      preferredEquityLoanRaw: 2_000_000_000n,
      maxEquityLoanRaw: 2_000_000_000n,
      minEquityLoanRaw: 500_000_000n,
    });
    assert.equal(lowLtv.ok, true, lowLtv.reason ?? '低 LTV 休市窗口应命中正 EV 解');
    assert.ok(lowLtv.equityLoanRaw >= 500_000_000n);
    assert.ok(lowLtv.flashAmountLoanRaw > 0n);
    assert.ok(lowLtv.effectiveOracleLtvBps <= 1500, `LTV ${lowLtv.effectiveOracleLtvBps} 须 <= 1500 bps`);
    assert.ok(lowLtv.netEvUsd >= 5);
  });
});
