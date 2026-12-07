import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { Interface } from 'ethers/abi';
import { APYX_CONTRACTS } from '../src/apyx/contracts.ts';
import {
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  MORPHO_LOOP_MAX_AMOUNT_CAP,
  MORPHO_LOOP_MAX_PRICE_BOUND,
  MORPHO_LOOP_MIN_EMERGENCY_LTV_GAP_BPS,
  MORPHO_LOOP_MIN_LTV_BPS,
  MORPHO_LOOP_UINT256_MAX,
  computeRuntimeCodeHash,
  encodeCurveRouterNgExchangeCall,
  encodePoolSwapAdapterSplitCall,
  encodePoolSwapAdapterSwapCall,
} from '../src/apyx/flash-loop-codec.ts';
import {
  computeRealAnchorLtvCapBps,
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_CONFIG_BOUNDS,
  FLASH_LOOP_CONTRACTS,
  MORPHO_APY_USDC_LLTV_18,
  validateFlashLoopConfig,
} from '../src/apyx/flash-loop-types.ts';
import { buildFlashLoopOwnerCalldata, serializeFlashLoopGuardConfig } from '../src/apyx/flash-loop-wallet.ts';
import { APYX_TABS, apyxHref } from '../web/src/apyx-exec-form.ts';
import {
  clearFlashLoopBinding,
  FLASH_LOOP_BINDING_STORAGE_KEY,
  flBindingMatchesWallet,
  flBoundFundingBlocker,
  flBrowserLiveStartBlocker,
  flVaultIntentBlocker,
  hasPinnedPoolSwapAdapter,
  readFlashLoopBinding,
  saveFlashLoopBinding,
  subscribeFlashLoopBinding,
  type FlashLoopVaultBinding,
} from '../web/src/apyx-flash-loop-binding.ts';
import {
  buildFlAddEquityBudgetRequest,
  buildFlOwnerDeLoopRequest,
  buildFlOwnerWithdrawCollateralRequest,
  buildFlQuickDepositApxRequest,
  buildFlQuickDepositRequest,
  buildFlQuickWithdrawRequest,
  buildFlSetRemainingEquityBudgetRequest,
  buildFlSetRouterRequest,
  buildFlashLoopOwnerCalldataRequest,
  buildFlashLoopRpcPatch,
  buildFlashLoopSafeTxBuilderJson,
  computeRemainingShortQty,
  computeRouteSlippageBps,
  computeUnlockReceiptFeeInfo,
  createIndependentSnapshotController,
  CURVE_ROUTER_NG_ADDRESS,
  DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  evaluateOwnerDeLoopOracleFloor,
  FLASH_LOOP_GUARD_UI_BOUNDS,
  FLASH_LOOP_OWNER_ACTIONS,
  flashLoopConfigToDraft,
  flashLoopDeLoopBlocker,
  flashLoopDeLoopConfirmText,
  flashLoopEmergencyPauseConfirmText,
  flashLoopGuardSummary,
  flashLoopLiveStartBlocker,
  flashLoopLiveStartConfirmText,
  flashLoopManualTriggerConfirmText,
  flashLoopReadyChecklist,
  flashLoopResetRevertsConfirmText,
  formatFlashLoopCalldataJson,
  formatHealthFactor1e4,
  guardDraftFromFlashLoopSerialized,
  hasFlashLoopLiveToClose,
  morphoOraclePriceToNumber,
  OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS,
  parseBuilderSummaryBadge,
  parseFlashLoopProfileJson,
  parseOptionalFiniteNumber,
  previewFlashLoopLeverage,
  rawLoanToNumber,
  resolveActiveFlashLoopMarket,
  resolveFlashLoopDeLoopMode,
  resolveKnownEscapeRouterLabel,
  resolveOwnerDeLoopLowFloorAck,
  validateFlashLoopBindDraft,
  validateFlashLoopConfigDraft,
  validateFlashLoopGuardDraft,
  ZERO_ETH_ADDRESS,
  type FlashLoopOwnerCalldataDraft,
  type FlashLoopStateView,
} from '../web/src/apyx-flash-loop-form.ts';
import {
  encodeFlashLoopVaultIntent,
  FlashLoopIntentMismatchError,
  flGuardIntentSummary,
  inspectOwnerDeLoopRouterData,
  OWNER_DELOOP_KNOWN_POOLS,
  PENDLE_OFFICIAL_SWAP_ADDRESSES,
  readFlashLoopIndependentSnapshot,
  verifyFlashLoopVaultIntent,
  verifyFlashLoopWalletVault,
} from '../web/src/apyx-flash-loop-intent.ts';
import { VaultIntentMismatchError } from '../web/src/apyx-vault-intent.ts';
import {
  clearPendingBrowserTx,
  createReadOnlyJsonRpcProvider,
  readPendingBrowserTx,
  savePendingBrowserTx,
  type Eip1193Provider,
} from '../web/src/eth-browser-wallet.ts';
import { parseRoute } from '../web/src/route-parse.ts';

const VAULT_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OWNER_ADDR = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OP_ADDR = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
const NEW_OWNER_ADDR = '0xcccccccccccccccccccccccccccccccccccccccc';
const DUMMY_PK = '22'.repeat(32);
const MOCK_CODE_HASH = computeRuntimeCodeHash('0x600560005260206000f3');
const MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase();

function makeReadyState(overrides: Partial<FlashLoopStateView> = {}): FlashLoopStateView {
  return {
    status: 'stopped',
    mode: 'observe',
    sessionId: '11111111-1111-4111-8111-111111111111',
    revision: 4,
    haltReason: null,
    lastError: null,
    lastBlockNumber: 25_000_100,
    lastTickAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
    config: { ...DEFAULT_FLASH_LOOP_CONFIG },
    watcher: {
      state: 'ws_connected',
      wsConfigured: true,
      wsConnected: true,
      fallbackPolling: false,
      lastBlockNumber: 25_000_100,
      lastBlockAt: 1_800_000_000_000,
      lastSource: 'ws',
      reconnectAttempts: 0,
      lastError: null,
    },
    wallet: {
      configured: true,
      vaultAddress: VAULT_ADDR,
      operatorAddress: OP_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_CODE_HASH,
      marketId: MARKET_ID,
      rpcHost: 'eth.example.com',
      wsRpcHost: 'ws.example.com',
      flashbotsIdentityAddress: '0xdddddddddddddddddddddddddddddddddddddddd',
      onchain: {
        chainId: 1,
        blockNumber: 25_000_100,
        blockTimestamp: 1_800_000_000_000,
        baseFeePerGasWei: '15000000000',
        operatorAddress: OP_ADDR,
        operatorNonce: 5,
        operatorEthWei: '250000000000000000',
        vaultAddress: VAULT_ADDR,
        expectedCodeHash: MOCK_CODE_HASH,
        codeHashActual: MOCK_CODE_HASH,
        codeVerified: true,
        codeHashMismatch: false,
        codeMissing: false,
        stateReadUnauthorized: false,
        marketMatches: true,
        operatorMatches: true,
        ownerSeparationOk: true,
        paraswapAllowed: true,
        pendleAllowed: true,
        vaultEthWei: '0',
        apxBalance: '0',
        vaultRate18: '1469600000000000000',
        cappedCr1e8: '88841400',
        cappedCrUpdatedAtMs: 1_800_000_000_000,
        vaultState: {
          owner: OWNER_ADDR,
          pendingOwner: ZERO_ETH_ADDRESS,
          operator: OP_ADDR,
          paused: false,
          morpho: APYX_CONTRACTS.morphoBlue.toLowerCase(),
          marketId: MARKET_ID,
          loanToken: APYX_CONTRACTS.usdc.toLowerCase(),
          collateralToken: APYX_CONTRACTS.apyUsd.toLowerCase(),
          loanDecimals: 6,
          collateralDecimals: 18,
          lltv: MORPHO_APY_USDC_LLTV_18.toString(),
          maxBuyPrice: '102000000',
          minSellPrice: '105000000',
          emergencyMinSellPrice: '80000000',
          maxLtvBps: 6800,
          emergencyLtvBps: 7500,
          maxTotalDebt: '50000000000',
          maxDebtIncreasePerTx: '25000000000',
          maxEquityPerTx: '20000000000',
          maxEquityTopUpPerTx: '2000000000',
          remainingEquityBudget: '20000000000',
          maxBribeWei: '0',
          allowOperatorDeLoop: true,
        },
        positionState: {
          collateral: '0',
          borrowShares: '0',
          debt: '0',
          oraclePrice: '1305600000000000000000000',
          ltvBps: 0,
          healthFactor1e4: '0',
          loanBalance: '5000000000',
          collateralBalance: '0',
          morphoAvailableLoan: '250000000000',
        },
        checkedAt: 1_800_000_000_000,
        error: null,
      },
      lastError: null,
    },
    binance: {
      configured: true,
      account: 'bn-main-1',
      symbol: 'STRCUSDT',
      externalConflict: null,
    },
    morpho: {
      availableUsdc: 250_000,
      utilization: 0.88,
      borrowApy: 0.145,
      oraclePrice: 1.3056,
      vaultRate: 1.4696,
    },
    anchor: {
      cappedCr: 0.888414,
      liveEstimatedCr: 0.875,
      effectiveAnchorCr: 0.875,
      offHours: false,
      apxSpotPrice: 0.805,
      apySpotPrice: 1.185,
      discountPct: 8.5,
      realAnchorLtvCapBps: 6401,
    },
    latestQuote: null,
    activePositions: [],
    recentTxs: [],
    unlocks: [],
    stats: {
      totalOpens: 0,
      totalDeLoops: 0,
      consecutiveReverts: 0,
      totalRealizedPnlUsdc: 0,
    },
    blockers: [],
    ...overrides,
  };
}

test('Apyx 五页签路由解析与页签清单包含 apyUSD 循环贷', () => {
  assert.equal(APYX_TABS.length, 5);
  assert.deepEqual(APYX_TABS.at(-1), { id: 'flash-loop', label: 'apyUSD 循环贷' });
  assert.equal(apyxHref('flash-loop'), '#/apyx/flash-loop');
  assert.deepEqual(parseRoute('#/apyx/flash-loop'), { page: 'apyx', tab: 'flash-loop' });
  assert.deepEqual(parseRoute('#/apyx'), { page: 'apyx', tab: 'monitor' });
  assert.deepEqual(parseRoute('#/apyx/trade'), { page: 'apyx', tab: 'trade' });
  assert.deepEqual(parseRoute('#/apyx/wallet'), { page: 'apyx', tab: 'wallet' });
  assert.deepEqual(parseRoute('#/apyx/history'), { page: 'apyx', tab: 'history' });
});

test('循环贷策略配置前端校验与后端 FLASH_LOOP_CONFIG_BOUNDS / validateFlashLoopConfig 1:1 同步', () => {
  const defaultDraft = flashLoopConfigToDraft(DEFAULT_FLASH_LOOP_CONFIG);
  const parsed = validateFlashLoopConfigDraft(defaultDraft);
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(validateFlashLoopConfig(parsed.config), DEFAULT_FLASH_LOOP_CONFIG);
  }

  // 边界下限 / 上限拒绝
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, minDiscountPct: String(FLASH_LOOP_CONFIG_BOUNDS.minDiscountPct.min - 0.1) }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, targetSafeLtvPct: String(FLASH_LOOP_CONFIG_BOUNDS.targetSafeLtvPct.max + 1) }).ok, false);

  // 跨字段：targetExitCrRatioPct 须严格高于 100 - minDiscountPct
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, minDiscountPct: '8', targetExitCrRatioPct: '92' }).ok, false);
  // 跨字段：emergencyDeLoopLtvPct 须至少高于 targetSafeLtvPct + 3
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, targetSafeLtvPct: '70', emergencyDeLoopLtvPct: '72.9' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, targetSafeLtvPct: '70', emergencyDeLoopLtvPct: '73' }).ok, true);
  // 跨字段：priorityFeeGwei 不能大于 maxGasGwei
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, maxGasGwei: '10', priorityFeeGwei: '12' }).ok, false);

  // Builder 端点（P0-4 / P3）：仅允许纯净源站 https://<host>，拒绝路径凭据、查询参数、http、账密与超过 8 个，且按 origin 归一化去重
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, submitMode: 'bundle', builderEndpointsText: '' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, submitMode: 'public_rpc', builderEndpointsText: '' }).ok, true);
  const normBuilders = validateFlashLoopConfigDraft({
    ...defaultDraft,
    builderEndpointsText: 'https://RPC.TITANBUILDER.XYZ/\nhttps://rpc.titanbuilder.xyz\nhttps://rpc.beaverbuild.org/',
  });
  assert.equal(normBuilders.ok, true);
  if (normBuilders.ok) {
    assert.deepEqual(normBuilders.config.builderEndpoints, ['https://rpc.titanbuilder.xyz', 'https://rpc.beaverbuild.org']);
    assert.deepEqual(validateFlashLoopConfig(normBuilders.config).builderEndpoints, normBuilders.config.builderEndpoints);
  }
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, builderEndpointsText: 'http://insecure.builder.xyz' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, builderEndpointsText: 'https://rpc.titanbuilder.xyz/v2/secret-api-key' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, builderEndpointsText: 'https://rpc.titanbuilder.xyz/?apiKey=123' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, builderEndpointsText: 'https://user:pass@rpc.titanbuilder.xyz' }).ok, false);
  const thirteenBuilders = Array.from({ length: 13 }, (_, i) => `https://b${i}.example.com`).join('\n');
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, builderEndpointsText: thirteenBuilders }).ok, false);
  // 确认策略配置不包含 wsRpcUrl（仅存于 0o600 钱包/暂存文件）
  assert.equal('wsRpcUrl' in defaultDraft, false);

  // Phase 1/2 新增 10 项策略配置边界与跨字段校验
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, minDiscountPct: '15', maxDiscountPct: '15' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, targetSafeLtvPct: '60', offHoursMaxSafeLtvPct: '61' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, maxMorphoBorrowApyPct: '40', exitMaxBorrowApyPct: '39' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, maxBribeEth: '1.1' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, rpcUrlsText: 'http://public.rpc.example.com' }).ok, false);
  const v2CfgOk = validateFlashLoopConfigDraft({
    ...defaultDraft,
    marketKey: 'apyusd-apxusd',
    routerPreference: 'curve_ng',
    maxDiscountPct: '28',
    crDropStepPct: '2.5',
    minCappedCr: '0.85',
    offHoursMaxSafeLtvPct: '55',
    exitMaxBorrowApyPct: '60',
    mevShareEnabled: true,
    dynamicPriorityFee: false,
    maxBribeEth: '0.05',
    rpcUrlsText: 'https://ethereum-rpc.publicnode.com\nhttp://127.0.0.1:8545',
  });
  assert.equal(v2CfgOk.ok, true);
  if (v2CfgOk.ok) {
    assert.deepEqual(validateFlashLoopConfig(v2CfgOk.config), v2CfgOk.config);
  }
});

test('金库静态 GuardConfig 护栏常数收窄至合理单价区间且跨边隔离一致', () => {
  // P2：前端护栏单价边界必须严格收窄于合约 1..1e18 极端值，杜绝错单位输入通过校验
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxBuyPriceMinRaw, 20_000_000n);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxBuyPriceMaxRaw, 500_000_000n);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.minSellPriceMinRaw, 20_000_000n);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.minSellPriceMaxRaw, 500_000_000n);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.emergencyMinSellPriceMinRaw, 10_000_000n);
  assert.ok(FLASH_LOOP_GUARD_UI_BOUNDS.maxBuyPriceMaxRaw < MORPHO_LOOP_MAX_PRICE_BOUND);
  assert.ok(FLASH_LOOP_GUARD_UI_BOUNDS.minSellPriceMaxRaw < MORPHO_LOOP_MAX_PRICE_BOUND);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxLtvBpsMin, MORPHO_LOOP_MIN_LTV_BPS);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.minEmergencyLtvGapBps, MORPHO_LOOP_MIN_EMERGENCY_LTV_GAP_BPS);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxTotalDebtMaxRaw, MORPHO_LOOP_MAX_AMOUNT_CAP);

  const defaultCheck = validateFlashLoopGuardDraft(DEFAULT_FLASH_LOOP_GUARD_DRAFT);
  assert.equal(defaultCheck.ok, true);
  if (defaultCheck.ok) {
    assert.deepEqual(defaultCheck.guardConfig, serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG));
    const roundTrip = guardDraftFromFlashLoopSerialized(defaultCheck.guardConfig);
    assert.equal(validateFlashLoopGuardDraft(roundTrip).ok, true);
  }

  // 支持 apyUSD 高于 1.05（例如 1.50 / 1.55 / 2.20），并强制 maxLtvBps < 8600 与 emergencyLtvBps 200bps 滞回带
  assert.equal(
    validateFlashLoopGuardDraft({
      ...DEFAULT_FLASH_LOOP_GUARD_DRAFT,
      maxBuyPrice: '1.80',
      minSellPrice: '2.20',
      emergencyMinSellPrice: '2.20',
      maxLtvBps: '8599',
      emergencyLtvBps: '0',
    }).ok,
    true,
  );
  assert.equal(validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxLtvBps: '8600' }).ok, false);
  // 启用紧急低卖价时，emergencyLtvBps 须 >= maxLtvBps + 200 且严格低于 LLTV（8600）
  assert.equal(validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxLtvBps: '6800', emergencyLtvBps: '6999' }).ok, false);
  assert.equal(validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxLtvBps: '6800', emergencyLtvBps: '7000' }).ok, true);
  assert.equal(validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxLtvBps: '6800', emergencyLtvBps: '8600' }).ok, false);
  // emergencyMinSellPrice === minSellPrice 时允许 0 或 [maxLtvBps, lltv)
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: '1.05', emergencyLtvBps: '0' }).ok,
    true,
  );
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: '1.05', emergencyLtvBps: '6799' }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: '1.05', emergencyLtvBps: '6800' }).ok,
    true,
  );

  // 开启 allowOperatorDeLoop 时强制跨边隔离
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, allowOperatorDeLoop: true, maxBuyPrice: '1.55', minSellPrice: '1.55' }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, allowOperatorDeLoop: false, maxBuyPrice: '1.55', minSellPrice: '1.50' }).ok,
    true,
  );
  assert.match(flashLoopGuardSummary(serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG)), /LTV ≤ 68%/);
  assert.match(flashLoopGuardSummary(serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG)), /紧急 LTV 75%/);
});

test('防周末陈旧 CR 杠杆与健康因子预览与后端 computeRealAnchorLtvCapBps 精确一致', () => {
  // 周末 STRC 走弱：cappedCr 停在 0.96，liveEstimatedCr 跌至 0.84
  const weekend = previewFlashLoopLeverage({
    equityUsdc: 2_000,
    targetSafeLtvPct: 65,
    vaultMaxLtvBps: 6_800,
    cappedCr: 0.96,
    liveEstimatedCr: 0.84,
    spotApyPriceUsdc: 1.15,
    oraclePriceUsdc: 1.40,
    morphoAvailableUsdc: 500_000,
    morphoLiquidityBufferPct: 85,
    minMorphoAvailableUsdc: 100_000,
    currentDebtUsdc: 0,
    maxTotalDebtUsdc: 50_000,
  });
  assert.equal(weekend.valid, true);
  assert.equal(weekend.weekendClamped, true);
  assert.equal(weekend.targetOracleLtvCapBps, computeRealAnchorLtvCapBps(6_500, 0.96, 0.84, 6_800));
  assert.ok(weekend.estOracleHf !== null && weekend.estRealAnchorHf !== null);
  assert.ok(weekend.estRealAnchorHf! < weekend.estOracleHf!, '周一补跌后真实锚 HF 应低于陈旧预言机 HF');
  assert.ok(weekend.estRealAnchorHf! > 1.25, '钳制后周一开盘补跌仍应保持充裕安全边际');

  // Morpho 可用流动性不足最低准入
  const dryMorpho = previewFlashLoopLeverage({
    equityUsdc: 2_000,
    targetSafeLtvPct: 65,
    vaultMaxLtvBps: 6_800,
    cappedCr: 0.90,
    liveEstimatedCr: 0.90,
    spotApyPriceUsdc: 1.20,
    oraclePriceUsdc: 1.32,
    morphoAvailableUsdc: 50_000,
    morphoLiquidityBufferPct: 85,
    minMorphoAvailableUsdc: 100_000,
  });
  assert.equal(dryMorpho.cappedBy, 'morpho_liquidity');
  assert.equal(dryMorpho.estFlashUsdc, 0);
});

test('MorphoLoopVault profile.json 导入、5 元组绑定校验与全部 17 项冷钱包 Owner Calldata + 中性 Safe JSON 对齐后端', () => {
  const profileCheck = parseFlashLoopProfileJson(JSON.stringify({
    schemaVersion: 1,
    contractType: 'MorphoLoopVault',
    chainId: 1,
    vaultAddress: VAULT_ADDR,
    expectedCodeHash: MOCK_CODE_HASH,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    morpho: APYX_CONTRACTS.morphoBlue,
    marketId: MARKET_ID,
  }));
  assert.equal(profileCheck.ok, true);
  assert.equal(parseFlashLoopProfileJson(JSON.stringify({ schemaVersion: 1, contractType: 'MorphoLoopVault', chainId: 1, mnemonic: 'x' })).ok, false);

  const bindOk = validateFlashLoopBindDraft({
    vaultAddress: VAULT_ADDR,
    expectedOwner: OWNER_ADDR,
    expectedCodeHash: MOCK_CODE_HASH,
    marketId: MARKET_ID,
    operatorPrivateKey: DUMMY_PK,
    rpcUrl: '',
    wsRpcUrl: '',
  });
  assert.equal(bindOk.ok, true);
  assert.equal(
    validateFlashLoopBindDraft({
      vaultAddress: VAULT_ADDR,
      expectedOwner: VAULT_ADDR,
      expectedCodeHash: MOCK_CODE_HASH,
      marketId: MARKET_ID,
      operatorPrivateKey: DUMMY_PK,
      rpcUrl: '',
      wsRpcUrl: '',
    }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopBindDraft({
      vaultAddress: VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: '0x' + '00'.repeat(32),
      marketId: MARKET_ID,
      operatorPrivateKey: DUMMY_PK,
      rpcUrl: '',
      wsRpcUrl: '',
    }).ok,
    false,
  );

  // 全部 20 项 v2 Owner Calldata 经 buildFlashLoopOwnerCalldataRequest 直连后端 buildFlashLoopOwnerCalldata 验证
  const validCurveNgCloseData = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [
      [0, 1, 1, 1, 2],
      [0, 1, 1, 1, 2],
    ],
    amountIn: 500n * 10n ** 18n,
    minDy: 600n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  const baseDraft: FlashLoopOwnerCalldataDraft = {
    action: 'setGuardConfig',
    vaultAddress: VAULT_ADDR,
    newOperator: ZERO_ETH_ADDRESS,
    newOwner: NEW_OWNER_ADDR,
    depositUsdcAmount: '2500',
    depositApxAmount: '2500',
    expectedEquityBudget: '0',
    newEquityBudget: '5000',
    addEquityBudgetDelta: '2000',
    routerAddress: CURVE_ROUTER_NG_ADDRESS,
    routerAllowed: true,
    repayAssetsUsdc: '1000',
    repayShares: '500000000000',
    repayBy: 'assets',
    withdrawCollateralApy: '500',
    minUsdcOut: '600',
    routerData: validCurveNgCloseData,
    deadlineBlock: '25000120',
    tokenAddress: APYX_CONTRACTS.usdc,
    to: OWNER_ADDR,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    marketLoanToken: APYX_CONTRACTS.usdc,
    marketCollateralToken: APYX_CONTRACTS.apyUsd,
    marketOracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle,
    marketIrm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm,
    marketLltv: MORPHO_APY_USDC_LLTV_18.toString(),
    guard: DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  };
  assert.equal(FLASH_LOOP_OWNER_ACTIONS.length, 20);
  for (const item of FLASH_LOOP_OWNER_ACTIONS) {
    const req = buildFlashLoopOwnerCalldataRequest({ ...baseDraft, action: item.id });
    assert.equal(req.ok, true, `action=${item.id} 应通过前端校验`);
    if (req.ok) {
      const reply = buildFlashLoopOwnerCalldata(req.body, { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR });
      const local = encodeFlashLoopVaultIntent(req.body);
      assert.equal(verifyFlashLoopVaultIntent(local, reply), local, `action=${item.id} 本地编码须与后端逐字节一致`);
      assert.ok(reply.data.startsWith('0x') && reply.data.length >= 10);
      const rawJson = JSON.parse(formatFlashLoopCalldataJson(reply)) as { to: string | null; value: string; data: string };
      assert.equal(rawJson.value, '0');
      const safeRes = buildFlashLoopSafeTxBuilderJson(reply, { createdAt: 1_800_000_000_000 });
      assert.equal(safeRes.ok, true);
      if (safeRes.ok) {
        assert.ok(safeRes.filename.startsWith('vault-'));
        const parsedSafe = JSON.parse(safeRes.json) as { version: string; chainId: string; meta: { name: string; description: string }; transactions: { to: string; data: string }[] };
        assert.equal(parsedSafe.version, '1.0');
        assert.equal(parsedSafe.chainId, '1');
        assert.equal(parsedSafe.meta.name, `Vault · ${reply.action === 'depositApxUsd' ? 'depositToken' : reply.action}`);
        assert.equal(/[\u4e00-\u9fff]/.test(parsedSafe.meta.name + parsedSafe.meta.description), false, 'P3-6：Safe JSON meta 严禁含中文');
        assert.equal(/apyx|morpho|pendle|paraswap|curve|apyusd|apxusd/i.test(parsedSafe.meta.name + parsedSafe.meta.description), false, 'P3-6：Safe JSON meta 严禁含策略/协议名');
        assert.equal(parsedSafe.transactions[0]!.to, reply.to);
        assert.equal(parsedSafe.transactions[0]!.data, reply.data);
      }
    }
  }

  // 快捷高频卡片构造器直连后端
  const qDep = buildFlQuickDepositRequest(VAULT_ADDR, '3000');
  assert.equal(qDep.ok, true);
  if (qDep.ok) assert.equal(buildFlashLoopOwnerCalldata(qDep.body).to, APYX_CONTRACTS.usdc.toLowerCase());

  const qWdAll = buildFlQuickWithdrawRequest({ vaultAddress: VAULT_ADDR, asset: 'apyUSD', withdrawAll: true, amount: '', to: OWNER_ADDR });
  assert.equal(qWdAll.ok, true);
  if (qWdAll.ok) assert.equal(buildFlashLoopOwnerCalldata(qWdAll.body).method, 'rescueERC20(address,address)');

  const qRt = buildFlSetRouterRequest(VAULT_ADDR, FLASH_LOOP_CONTRACTS.paraswapV62, true);
  assert.equal(qRt.ok, true);
  if (qRt.ok) assert.equal(buildFlashLoopOwnerCalldata(qRt.body).method, 'setRouter(address,bool)');

  const qEsc = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: '0xa373cf1a00112233',
    deadlineBlock: '25000200',
  });
  assert.equal(qEsc.ok, true);
  if (qEsc.ok) assert.equal(buildFlashLoopOwnerCalldata(qEsc.body).method, 'ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256)');

  const qCol = buildFlOwnerWithdrawCollateralRequest(VAULT_ADDR, '150', OWNER_ADDR);
  assert.equal(qCol.ok, true);
  if (qCol.ok) assert.equal(buildFlashLoopOwnerCalldata(qCol.body).method, 'ownerWithdrawCollateral(uint256,address)');
});

test('实盘启动预检、3 步清单、二次确认文案、UnlockReceipt 3–20 天费率与 CSP 静态门禁', () => {
  const ready = makeReadyState();
  assert.equal(flashLoopLiveStartBlocker(ready, null), null);
  assert.equal(flashLoopReadyChecklist(ready).allDone, true);

  assert.match(flashLoopLiveStartConfirmText(ready), /循环贷金库/);
  assert.match(flashLoopLiveStartConfirmText(ready), /STRCUSDT/);
  assert.match(flashLoopManualTriggerConfirmText(ready, 2_000, 'auto'), /2000 USDC/);
  assert.match(flashLoopDeLoopConfirmText(ready, { closeAll: true }), /onMorphoRepay/);
  assert.match(flashLoopEmergencyPauseConfirmText(ready), /emergencyPause/);

  // 各类阻断拦截
  assert.match(flashLoopLiveStartBlocker(ready, '网络超时') ?? '', /状态刷新失败/);
  assert.match(
    flashLoopLiveStartBlocker(makeReadyState({
      wallet: { ...ready.wallet, onchain: { ...ready.wallet.onchain!, vaultState: { ...ready.wallet.onchain!.vaultState!, paused: true } } },
    }), null) ?? '',
    /锁定/,
  );
  assert.match(
    flashLoopLiveStartBlocker(makeReadyState({
      morpho: { ...ready.morpho, borrowApy: 0.45 },
    }), null) ?? '',
    /借款年化/,
  );
  assert.match(
    flashLoopLiveStartBlocker(makeReadyState({
      binance: { ...ready.binance, externalConflict: '已有外部 STRCUSDT 仓位' },
    }), null) ?? '',
    /外部 STRCUSDT/,
  );

  // UnlockReceipt 3-20 天动态费率
  const t0 = 1_800_000_000_000;
  assert.equal(computeUnlockReceiptFeeInfo(t0, t0 + 2 * 86_400_000).phase, 'locked');
  const day3 = computeUnlockReceiptFeeInfo(t0, t0 + 3 * 86_400_000);
  assert.equal(day3.phase, 'early_window');
  assert.equal(day3.feePct, 2.6);
  const day20 = computeUnlockReceiptFeeInfo(t0, t0 + 20 * 86_400_000);
  assert.equal(day20.phase, 'matured');
  assert.equal(day20.feePct, 0.1);

  // Builder 摘要、HF 与滑点计算
  assert.equal(parseBuilderSummaryBadge('{"acceptedCount":2,"totalBuilders":3}'), '2/3 Builder 受理');
  assert.equal(formatHealthFactor1e4('13500'), '1.350');
  assert.equal(formatHealthFactor1e4('0'), '—');
  assert.equal(computeRouteSlippageBps('10000', '9920'), 80);

  // 严格 CSP 与零泄露静态门禁：所有循环贷前端文件零内联 style=、零 <script、零 <img、零旧合约名
  for (const rel of [
    'web/src/ApyxFlashLoopTab.tsx',
    'web/src/ApyxLoopVaultPanel.tsx',
    'web/src/apyx-flash-loop-form.ts',
    'web/src/apyx-flash-loop-binding.ts',
    'web/src/apyx-flash-loop-intent.ts',
  ]) {
    const tsxRaw = readFileSync(join(process.cwd(), rel), 'utf8');
    const tsxCode = tsxRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.equal(/\bstyle\s*=/.test(tsxCode), false, `${rel} 禁止内联 style= 属性`);
    assert.equal(/<script\b/i.test(tsxCode), false, `${rel} 禁止内联 <script> 标签`);
    assert.equal(/<img\b/i.test(tsxCode), false, `${rel} 禁止 <img> 标签（严守 img-src self CSP）`);
    assert.equal(tsxRaw.includes('ApyxFlashLoopVault'), false, `${rel} 严禁残留旧合约名 ApyxFlashLoopVault`);
    assert.equal(tsxRaw.includes('ApyxCowVault'), false, `${rel} 严禁残留旧合约名 ApyxCowVault`);
  }

  // DomainTradeRecovery 登记全部 9 项 fl-* 编号写操作（含 fl-reset-reverts，已移除 fl-vault-deploy）
  const recoveryRaw = readFileSync(join(process.cwd(), 'web/src/DomainTradeRecovery.tsx'), 'utf8');
  for (const op of [
    'fl-config', 'fl-start', 'fl-pause', 'fl-stop', 'fl-trigger',
    'fl-deloop', 'fl-emergency-pause', 'fl-dismiss', 'fl-reset-reverts',
  ]) {
    assert.ok(recoveryRaw.includes(`'${op}'`), `DomainTradeRecovery 应登记 ${op}`);
  }
  assert.equal(recoveryRaw.includes("'fl-vault-deploy'"), false);
});

test('R3 审查回归：ownerDeLoop 零还债拦截、部分 RPC 更新、Builder 数组回执、命名空间隔离与工具函数', () => {
  // P0-1: 有负债时 repayShares = 0 必须硬拦截，显式 allowZeroRepay 或无债时放行
  const blockedZeroRepay = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: '0xa373cf1a00112233',
    deadlineBlock: '25000200',
    currentBorrowShares: '3620000000000000',
    allowZeroRepay: false,
  });
  assert.equal(blockedZeroRepay.ok, false);
  if (!blockedZeroRepay.ok) assert.match(blockedZeroRepay.error, /零还债/);

  const explicitZeroRepay = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: '0xa373cf1a00112233',
    deadlineBlock: '25000200',
    currentBorrowShares: '3620000000000000',
    allowZeroRepay: true,
  });
  assert.equal(explicitZeroRepay.ok, true);

  const debtFreeZeroRepay = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: '0xa373cf1a00112233',
    deadlineBlock: '25000200',
    currentBorrowShares: '0',
    allowZeroRepay: false,
  });
  assert.equal(debtFreeZeroRepay.ok, true);

  // 二轮 P1: 链上借债份额未知（currentBorrowShares === null）时严格 fail-closed 拦截 repayShares = 0，显式勾选放行
  const unknownDebtZeroRepay = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: '0xa373cf1a00112233',
    deadlineBlock: '25000200',
    currentBorrowShares: null,
    allowZeroRepay: false,
  });
  assert.equal(unknownDebtZeroRepay.ok, false);
  if (!unknownDebtZeroRepay.ok) assert.match(unknownDebtZeroRepay.error, /尚未读到链上借债份额/);

  const unknownDebtExplicit = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: '0xa373cf1a00112233',
    deadlineBlock: '25000200',
    currentBorrowShares: null,
    allowZeroRepay: true,
  });
  assert.equal(unknownDebtExplicit.ok, true);

  // P0-2 / 二轮 P0 / P1-2: 确认文案包含明确模式（含观察模式下存在实盘仓/链上抵押时的实盘警示）与重置熔断信息
  const liveReady = makeReadyState({ mode: 'live', haltReason: '连续回滚达上限', stats: { totalOpens: 1, totalDeLoops: 0, consecutiveReverts: 3, totalRealizedPnlUsdc: 0 } });
  assert.match(flashLoopDeLoopConfirmText(liveReady, { closeAll: true }), /实盘模式/);
  const pureObserve = makeReadyState({ mode: 'observe' });
  assert.equal(hasFlashLoopLiveToClose(pureObserve), false);
  assert.equal(resolveFlashLoopDeLoopMode(pureObserve), 'observe');
  assert.match(flashLoopDeLoopConfirmText(pureObserve, { closeAll: true }), /观察模式/);
  assert.match(flashLoopDeLoopConfirmText(pureObserve, { closeAll: true }), /observe（观察演练）/);

  const observeWithLivePos = makeReadyState({
    mode: 'observe',
    activePositions: [{
      id: '33333333-3333-4333-8333-333333333333',
      mode: 'live',
      status: 'hedged',
      vaultAddress: VAULT_ADDR,
      equityUsdc: 2_000,
      debtUsdc: 3_600,
      collateralApy: 4_300,
      equityUsdcRaw: '2000000000',
      debtUsdcRaw: '3600000000',
      collateralApyRaw: '4300000000000000000000',
      borrowSharesRaw: '3600000000000000',
      closedCollateralApyRaw: '0',
      repaidDebtUsdcRaw: '0',
      entryPriceUsdc: 1.2,
      entryAnchorCr: 0.875,
      entryVaultRate: 1.4696,
      entryVaultRate18: '1469600000000000000',
      routerUsed: 'paraswap',
      openTxHash: `0x${'a1'.repeat(32)}`,
      closeTxHash: null,
      hedgeSymbol: 'STRCUSDT',
      hedgeRatio: 0.8,
      targetHedgeQty: '51.4',
      hedgeQty: '51.4',
      unwoundHedgeQty: '0',
      hedgeAvgPrice: '85.42',
      unwindAvgPrice: null,
      hedgeFeeUsdc: 1.9,
      realizedPnlUsdc: null,
      attentionReason: null,
      binanceAccountKey: null,
      marketKey: 'apyusd-usdc',
      marketId: MARKET_ID,
      createdAt: 1_800_000_000_000,
      updatedAt: 1_800_000_000_000,
      closedAt: null,
    }],
  });
  assert.equal(hasFlashLoopLiveToClose(observeWithLivePos), true);
  assert.equal(resolveFlashLoopDeLoopMode(observeWithLivePos), 'live');
  const warnLivePosText = flashLoopDeLoopConfirmText(observeWithLivePos, { closeAll: true });
  assert.match(warnLivePosText, /实盘模式（链上真实执行）/);
  assert.match(warnLivePosText, /当前会话处于观察模式，但检测到存在活跃实盘仓位或金库链上抵押/);

  const observeWithOnchainColl = makeReadyState({
    mode: 'observe',
    wallet: {
      ...liveReady.wallet,
      onchain: {
        ...liveReady.wallet.onchain!,
        positionState: { ...liveReady.wallet.onchain!.positionState!, collateral: '500000000000000000000' },
      },
    },
  });
  assert.equal(hasFlashLoopLiveToClose(observeWithOnchainColl), true);
  assert.equal(resolveFlashLoopDeLoopMode(observeWithOnchainColl), 'live');
  const warnOnchainText = flashLoopDeLoopConfirmText(observeWithOnchainColl, { closeAll: true });
  assert.match(warnOnchainText, /实盘模式（链上真实执行）/);
  assert.match(warnOnchainText, /主网真实链上交易/);

  // 三轮 P0 纵深防护：已配金库 + 观察模式 + 链上 positionState 未知时，closeAll 严格 fail-closed 拦截
  const observeUnknownOnchain = makeReadyState({
    mode: 'observe',
    wallet: { ...liveReady.wallet, configured: true, onchain: null },
  });
  assert.match(flashLoopDeLoopBlocker(observeUnknownOnchain) ?? '', /尚未读到金库链上状态/);
  assert.equal(flashLoopDeLoopBlocker(observeUnknownOnchain, { positionId: 'pos-obs-1' }), null);
  assert.equal(flashLoopDeLoopBlocker(pureObserve), null);
  assert.equal(flashLoopDeLoopBlocker(makeReadyState({ mode: 'observe', wallet: { ...liveReady.wallet, configured: false, vaultAddress: null, onchain: null } })), null);

  assert.match(flashLoopResetRevertsConfirmText(liveReady), /3\/3/);
  assert.match(flashLoopResetRevertsConfirmText(liveReady), /连续回滚达上限/);

  // P1-3: parseBuilderSummaryBadge 兼容真实 BuilderEndpointResult[] 数组（受理/全拒/未知/观察模拟）与旧对象
  assert.equal(
    parseBuilderSummaryBadge(JSON.stringify([
      { endpointLabel: 'rpc.titanbuilder.xyz', accepted: true, disposition: 'accepted' },
      { endpointLabel: 'rpc.beaverbuild.org', accepted: true, disposition: 'accepted' },
      { endpointLabel: 'relay.flashbots.net', accepted: false, disposition: 'rejected' },
    ])),
    '2/3 Builder 受理',
  );
  assert.equal(
    parseBuilderSummaryBadge(JSON.stringify([
      { endpointLabel: 'rpc.titanbuilder.xyz', accepted: true, disposition: 'accepted' },
      { endpointLabel: 'rpc.beaverbuild.org', accepted: false, disposition: 'unknown' },
    ])),
    '1/2 Builder 受理（1 传输未知）',
  );
  assert.equal(
    parseBuilderSummaryBadge(JSON.stringify([
      { endpointLabel: 'rpc.titanbuilder.xyz', accepted: false, disposition: 'rejected' },
      { endpointLabel: 'rpc.beaverbuild.org', accepted: false, disposition: 'rejected' },
      { endpointLabel: 'relay.flashbots.net', accepted: false, disposition: 'rejected' },
    ])),
    '0/3 Builder 受理',
  );
  assert.equal(
    parseBuilderSummaryBadge(JSON.stringify([
      { endpointLabel: 'observe-sim', accepted: true },
    ])),
    '观察模拟',
  );

  // P1-5 & P3-11: buildFlashLoopRpcPatch 仅提交变更项、显式勾选才发 null、拒绝公网 http://、允许 Tailscale http://
  const wsOnly = buildFlashLoopRpcPatch({ rpcUrl: '', wsRpcUrl: 'wss://eth.example.com/ws' });
  assert.equal(wsOnly.ok, true);
  if (wsOnly.ok) {
    assert.deepEqual(wsOnly.body, { wsRpcUrl: 'wss://eth.example.com/ws' });
    assert.equal('rpcUrl' in wsOnly.body, false);
  }
  const rpcOnly = buildFlashLoopRpcPatch({ rpcUrl: 'http://100.88.1.2:8545', wsRpcUrl: '' });
  assert.equal(rpcOnly.ok, true);
  if (rpcOnly.ok) {
    assert.deepEqual(rpcOnly.body, { rpcUrl: 'http://100.88.1.2:8545' });
    assert.equal('wsRpcUrl' in rpcOnly.body, false);
  }
  const explicitClear = buildFlashLoopRpcPatch({ rpcUrl: '', clearRpc: true, wsRpcUrl: '', clearWsRpc: false });
  assert.equal(explicitClear.ok, true);
  if (explicitClear.ok) assert.deepEqual(explicitClear.body, { rpcUrl: null });
  assert.equal(buildFlashLoopRpcPatch({ rpcUrl: '', wsRpcUrl: '' }).ok, false);
  assert.equal(buildFlashLoopRpcPatch({ rpcUrl: 'http://public-rpc.example.com', wsRpcUrl: '' }).ok, false);
  assert.equal(
    validateFlashLoopBindDraft({
      vaultAddress: VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_CODE_HASH,
      marketId: MARKET_ID,
      operatorPrivateKey: DUMMY_PK,
      rpcUrl: 'http://public-rpc.example.com',
      wsRpcUrl: '',
    }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopBindDraft({
      vaultAddress: VAULT_ADDR,
      expectedOwner: OWNER_ADDR,
      expectedCodeHash: MOCK_CODE_HASH,
      marketId: MARKET_ID,
      operatorPrivateKey: DUMMY_PK,
      rpcUrl: 'http://100.88.1.2:8545',
      wsRpcUrl: 'ws://100.88.1.2:8546',
    }).ok,
    true,
  );

  // P2-10 & P3-11: 残余空单与保留合法 0 的可选数值解析
  assert.equal(computeRemainingShortQty('51.4', '51.4'), 0);
  assert.equal(computeRemainingShortQty('51.4', '20.15'), 31.25);
  assert.equal(computeRemainingShortQty('0', '0'), 0);
  assert.equal(computeRemainingShortQty(null, null), 0);
  assert.equal(parseOptionalFiniteNumber('0', 50_000), 0);
  assert.equal(parseOptionalFiniteNumber('', 50_000), 50_000);
  assert.equal(parseOptionalFiniteNumber('invalid', 50_000), 50_000);

  // P2-8: 浏览器待确认交易 sessionStorage 命名空间与 CoW Vault 完全隔离
  const memStore = new Map<string, string>();
  const origStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => memStore.get(k) ?? null,
      setItem: (k: string, v: string) => { memStore.set(k, v); },
      removeItem: (k: string) => { memStore.delete(k); },
    },
  });
  try {
    savePendingBrowserTx({
      txHash: `0x${'11'.repeat(32)}`,
      kind: 'owner_action',
      label: 'CoW 授权',
      from: OWNER_ADDR,
      startedAt: Date.now(),
      vaultAddress: VAULT_ADDR,
    });
    savePendingBrowserTx({
      txHash: `0x${'22'.repeat(32)}`,
      kind: 'owner_action',
      label: 'FlashLoop 逃生',
      from: OWNER_ADDR,
      startedAt: Date.now(),
      vaultAddress: VAULT_ADDR,
    }, 'flash-loop');
    assert.equal(readPendingBrowserTx({ kind: 'owner_action', vaultAddress: VAULT_ADDR })?.label, 'CoW 授权');
    assert.equal(readPendingBrowserTx({ kind: 'owner_action', vaultAddress: VAULT_ADDR }, 'flash-loop')?.label, 'FlashLoop 逃生');
    clearPendingBrowserTx('flash-loop');
    assert.equal(readPendingBrowserTx({ kind: 'owner_action', vaultAddress: VAULT_ADDR }, 'flash-loop'), null);
    assert.equal(readPendingBrowserTx({ kind: 'owner_action', vaultAddress: VAULT_ADDR })?.label, 'CoW 授权');
  } finally {
    if (origStorage === undefined) {
      delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
    } else {
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, writable: true, value: origStorage });
    }
  }
});

test('R3 Round-1 回归 [P1 #1 / P2 #5]：浏览器 5 元组本地固定读写、flBrowserLiveStartBlocker 与 flVaultIntentBlocker 通道隔离', () => {
  const ready = makeReadyState();
  const pin: FlashLoopVaultBinding = {
    vaultAddress: ready.wallet.vaultAddress!,
    owner: ready.wallet.expectedOwner!,
    operator: ready.wallet.operatorAddress!,
    expectedCodeHash: ready.wallet.expectedCodeHash!,
    marketId: ready.wallet.marketId!,
  };

  // 1) localStorage 读写与清除
  const mem = new Map<string, string>();
  const origLocal = (globalThis as { localStorage?: unknown }).localStorage;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    },
  });
  try {
    assert.equal(readFlashLoopBinding(), null);
    saveFlashLoopBinding(pin);
    assert.deepEqual(readFlashLoopBinding(), pin);
    clearFlashLoopBinding();
    assert.equal(readFlashLoopBinding(), null);
  } finally {
    if (origLocal === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    } else {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: origLocal });
    }
  }

  // 2) P1 #1: 未核对 5 元组或服务端返回被篡改的 codeHash 时，flBrowserLiveStartBlocker 必须阻断启动实盘
  assert.equal(flBindingMatchesWallet(pin, ready.wallet), true);
  assert.equal(flBoundFundingBlocker(ready.wallet, pin), null);
  assert.equal(flBrowserLiveStartBlocker(ready.wallet, pin, flashLoopLiveStartBlocker(ready, null)), null);
  assert.match(
    flBrowserLiveStartBlocker(ready.wallet, null, flashLoopLiveStartBlocker(ready, null)) ?? '',
    /profile\.json|本机/,
  );
  const tamperedWallet = { ...ready.wallet, expectedCodeHash: '0x' + 'ee'.repeat(32) };
  assert.match(flBrowserLiveStartBlocker(tamperedWallet, pin, null) ?? '', /本机/);

  // 3) 恢复通道 vs 正向通道：stateReadUnauthorized 放行 pause / setRouter(false) / acceptOwnership，拒绝 setRouter(true) / depositUsdc
  const unauthWallet = {
    ...ready.wallet,
    onchain: { ...ready.wallet.onchain!, stateReadUnauthorized: true, paraswapAllowed: null, pendleAllowed: null },
  };
  assert.equal(flVaultIntentBlocker(unauthWallet, pin, { action: 'pause', vaultAddress: VAULT_ADDR }, null), null);
  assert.equal(
    flVaultIntentBlocker(unauthWallet, pin, { action: 'setRouter', vaultAddress: VAULT_ADDR, router: FLASH_LOOP_CONTRACTS.pendleV4, allowed: false }, null),
    null,
  );
  assert.equal(flVaultIntentBlocker(unauthWallet, pin, { action: 'acceptOwnership', vaultAddress: VAULT_ADDR }, null), null);
  assert.ok(
    flVaultIntentBlocker(unauthWallet, pin, { action: 'setRouter', vaultAddress: VAULT_ADDR, router: FLASH_LOOP_CONTRACTS.pendleV4, allowed: true }, null),
    'stateReadUnauthorized 时正向启用路由必须阻断',
  );
  assert.ok(
    flVaultIntentBlocker(unauthWallet, pin, { action: 'depositUsdc', vaultAddress: VAULT_ADDR, amount: '100' }, null),
    'stateReadUnauthorized 时转入 USDC 必须阻断',
  );
});

test('Phase 0 P0-1 / P1-3 / P1-4 / P2-7 / P2-8 / P3-5 与 v2 全量冷钱包安全回归', async () => {
  const ATTACKER = '0x9999999999999999999999999999999999999999';
  const ADAPTER_ADDR = '0x7777777777777777777777777777777777777777';
  const sampleCode = '0x600560005260206000f3';
  const pin: FlashLoopVaultBinding = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: MOCK_CODE_HASH,
    marketId: MARKET_ID,
  };

  // 1) P0-1: ParaSwap V6.2 / Pendle V4 / Curve Router NG / PoolSwapAdapter 白名单解码与收款人/零分账强校验
  const psIface = new Interface([
    'function swapExactAmountIn(address executor, (address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
  ]);
  const psGood = psIface.encodeFunctionData('swapExactAmountIn', [
    '0x1234567890123456789012345678901234567890',
    [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 100n * 10n ** 6n, 101n * 10n ** 6n, '0x' + '00'.repeat(32), VAULT_ADDR],
    0n,
    '0x',
    '0x1234',
  ]);
  const psOk = inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.paraswapV62, routerData: psGood, vaultAddress: VAULT_ADDR });
  assert.equal(psOk.ok, true);
  if (psOk.ok) assert.match(psOk.decoded.summary, /ParaSwap V6\.2/);

  // 篡改 beneficiary、partnerAndFee、permit 或尾部脏字节必须全部拦截
  const psSteal = psIface.encodeFunctionData('swapExactAmountIn', [
    '0x1234567890123456789012345678901234567890',
    [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 100n * 10n ** 6n, 101n * 10n ** 6n, '0x' + '00'.repeat(32), ATTACKER],
    0n, '0x', '0x1234',
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.paraswapV62, routerData: psSteal, vaultAddress: VAULT_ADDR }).ok, false);
  const psFee = psIface.encodeFunctionData('swapExactAmountIn', [
    '0x1234567890123456789012345678901234567890',
    [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 100n * 10n ** 6n, 101n * 10n ** 6n, '0x' + '00'.repeat(32), VAULT_ADDR],
    1n, '0x', '0x1234',
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.paraswapV62, routerData: psFee, vaultAddress: VAULT_ADDR }).ok, false);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.paraswapV62, routerData: psGood + 'deadbeef', vaultAddress: VAULT_ADDR }).ok, false);

  const pdIface = new Interface([
    'function swapTokenToToken(address receiver, uint256 minTokenOut, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
    'function swapTokensToTokens(address pendleSwap, (address tokenIn, address tokenOut, uint256 minOut, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData)[] swaps, uint256[] netSwaps)',
  ]);
  const OFFICIAL_PENDLE_SWAP = [...PENDLE_OFFICIAL_SWAP_ADDRESSES][0]!;
  const pdGood = pdIface.encodeFunctionData('swapTokenToToken', [
    VAULT_ADDR,
    100n * 10n ** 6n,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 100n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdGood, vaultAddress: VAULT_ADDR }).ok, true);
  const pdSteal = pdIface.encodeFunctionData('swapTokenToToken', [
    ATTACKER,
    100n * 10n ** 6n,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 100n * 10n ** 6n, APYX_CONTRACTS.usdc, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdSteal, vaultAddress: VAULT_ADDR }).ok, false);
  // P0 #3: 拒绝任意攻击者 pendleSwap、拒绝 swapType != 0 不透明 extCalldata、拒绝多条 swapTokensToTokens 批量走私、拒绝 ParaSwap BalancerV2
  const pdBadSwapAddr = pdIface.encodeFunctionData('swapTokenToToken', [
    VAULT_ADDR,
    100n * 10n ** 6n,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ATTACKER, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 100n * 10n ** 6n, APYX_CONTRACTS.usdc, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdBadSwapAddr, vaultAddress: VAULT_ADDR }).ok, false);
  const pdOpaqueExt = pdIface.encodeFunctionData('swapTokenToToken', [
    VAULT_ADDR,
    100n * 10n ** 6n,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, OFFICIAL_PENDLE_SWAP, [1, FLASH_LOOP_CONTRACTS.paraswapV62, '0xdeadbeef', false]],
    [APYX_CONTRACTS.usdc, 100n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdOpaqueExt, vaultAddress: VAULT_ADDR }).ok, false);
  const pdSingleBatch = pdIface.encodeFunctionData('swapTokensToTokens', [
    OFFICIAL_PENDLE_SWAP,
    [[APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 6n, [0, ZERO_ETH_ADDRESS, '0x', false]]],
    [100n * 10n ** 18n],
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdSingleBatch, vaultAddress: VAULT_ADDR }).ok, true);
  const pdMultiSmuggle = pdIface.encodeFunctionData('swapTokensToTokens', [
    OFFICIAL_PENDLE_SWAP,
    [
      [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, 1n, [0, ZERO_ETH_ADDRESS, '0x', false]],
      [APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 6n, [0, ZERO_ETH_ADDRESS, '0x', false]],
    ],
    [100n * 10n ** 18n, 100n * 10n ** 18n],
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdMultiSmuggle, vaultAddress: VAULT_ADDR }).ok, false);
  const psBalIface = new Interface([
    'function swapExactAmountInOnBalancerV2((uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, uint256 beneficiaryAndApproveFlag) balancerData, uint256 partnerAndFee, bytes permit, bytes data)',
  ]);
  const psBalData = psBalIface.encodeFunctionData('swapExactAmountInOnBalancerV2', [
    [100n * 10n ** 18n, 100n * 10n ** 6n, 100n * 10n ** 6n, '0x' + '00'.repeat(32), BigInt(VAULT_ADDR)],
    0n,
    '0x',
    '0x1234',
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.paraswapV62, routerData: psBalData, vaultAddress: VAULT_ADDR }).ok, false);
  // 拒绝未知选择器（如任意 callAndReflect / 占位 0xa373cf1a）
  assert.equal(inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: '0xa373cf1a00112233', vaultAddress: VAULT_ADDR }).ok, false);

  const curveGood = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 1, 2], [0, 1, 1, 1, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 100n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  const curveSteal = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 1, 2], [0, 1, 1, 1, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 100n * 10n ** 6n,
    receiver: ATTACKER,
  });
  assert.equal(inspectOwnerDeLoopRouterData({ router: CURVE_ROUTER_NG_ADDRESS, routerData: curveGood, vaultAddress: VAULT_ADDR }).ok, true);
  assert.equal(inspectOwnerDeLoopRouterData({ router: CURVE_ROUTER_NG_ADDRESS, routerData: curveSteal, vaultAddress: VAULT_ADDR }).ok, false);

  const adapterSwap = encodePoolSwapAdapterSwapCall({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 100n * 10n ** 18n,
    minAmountOut: 100n * 10n ** 6n,
    steps: [
      { kind: 1, pool: APYX_CONTRACTS.curveApyApx, tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.apxUsd, i: 0, j: 1, minOut: 0n },
      { kind: 1, pool: APYX_CONTRACTS.curveApxUsdc, tokenIn: APYX_CONTRACTS.apxUsd, tokenOut: APYX_CONTRACTS.usdc, i: 0, j: 1, minOut: 0n },
    ],
  });
  const adapterSplit = encodePoolSwapAdapterSplitCall({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 100n * 10n ** 18n,
    minAmountOut: 100n * 10n ** 6n,
    branches: [
      {
        amountIn: 60n * 10n ** 18n,
        steps: [
          { kind: 1, pool: APYX_CONTRACTS.curveApyApx, tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.apxUsd, i: 0, j: 1, minOut: 0n },
          { kind: 1, pool: APYX_CONTRACTS.curveApxUsdc, tokenIn: APYX_CONTRACTS.apxUsd, tokenOut: APYX_CONTRACTS.usdc, i: 0, j: 1, minOut: 0n },
        ],
      },
      {
        amountIn: 40n * 10n ** 18n,
        steps: [
          { kind: 4, pool: APYX_CONTRACTS.apyUsd, tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.apxUsd, i: 0, j: 0, minOut: 0n },
          { kind: 1, pool: APYX_CONTRACTS.curveApxUsdc, tokenIn: APYX_CONTRACTS.apxUsd, tokenOut: APYX_CONTRACTS.usdc, i: 0, j: 1, minOut: 0n },
        ],
      },
    ],
  });
  assert.equal(inspectOwnerDeLoopRouterData({ router: ADAPTER_ADDR, routerData: adapterSwap, vaultAddress: VAULT_ADDR, adapterAddress: ADAPTER_ADDR }).ok, true);
  assert.equal(inspectOwnerDeLoopRouterData({ router: ADAPTER_ADDR, routerData: adapterSplit, vaultAddress: VAULT_ADDR, adapterAddress: ADAPTER_ADDR }).ok, true);
  assert.equal(resolveKnownEscapeRouterLabel(ATTACKER), null);

  // P0-1: 拒绝 minUsdcOut = 0 / 空 / 未知路由器地址
  assert.equal(
    buildFlOwnerDeLoopRequest({
      vaultAddress: VAULT_ADDR, repayShares: '100', withdrawCollateralApy: '100', minUsdcOut: '0',
      router: CURVE_ROUTER_NG_ADDRESS, routerData: curveGood, deadlineBlock: '25000200',
    }).ok,
    false,
  );
  assert.equal(
    buildFlOwnerDeLoopRequest({
      vaultAddress: VAULT_ADDR, repayShares: '100', withdrawCollateralApy: '100', minUsdcOut: '100',
      router: ATTACKER, routerData: curveGood, deadlineBlock: '25000200',
    }).ok,
    false,
  );

  // 2) P0-1 + P1-4: 独立节点 / 只读 RPC 完整 23 字（736B）v2 getState() + getPositionState() + eth_call(ownerDeLoop) 预演
  const flAbi = new Interface([
    'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,uint256,bool)',
    'function getPositionState() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
    'function isRouterAllowed(address) view returns (bool)',
    'function ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256) returns (uint256,uint256)',
  ]);
  let simLoanFromSwap = 122n * 10n ** 6n;
  let simRevert = false;
  let onchainBorrowShares = 100_000n;
  const headTimeHex = '0x' + Math.floor(Date.now() / 1000).toString(16);
  const jsonResp = (payload: unknown): Response => new Response(JSON.stringify(payload), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  const roProvider: Eip1193Provider = createReadOnlyJsonRpcProvider('https://ethereum-rpc.publicnode.com', {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: unknown[] };
      if (body.method === 'eth_chainId') return jsonResp({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      if (body.method === 'eth_getBlockByNumber') return jsonResp({ jsonrpc: '2.0', id: body.id, result: { number: '0x100', timestamp: headTimeHex } });
      if (body.method === 'eth_getCode') return jsonResp({ jsonrpc: '2.0', id: body.id, result: sampleCode });
      if (body.method === 'eth_call') {
        const call = body.params[0] as { data: string };
        const sel = call.data.slice(0, 10).toLowerCase();
        if (sel === flAbi.getFunction('getState')!.selector.toLowerCase()) {
          const encoded = flAbi.encodeFunctionResult('getState', [
            OWNER_ADDR, ZERO_ETH_ADDRESS, OP_ADDR, false, APYX_CONTRACTS.morphoBlue, MARKET_ID,
            APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, MORPHO_APY_USDC_LLTV_18,
            102_000_000n, 105_000_000n, 80_000_000n, 6800, 7500, 50_000_000_000n, 25_000_000_000n,
            20_000_000_000n, 2_000_000_000n, 15_000_000_000n, 0n, true,
          ]);
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: encoded });
        }
        if (sel === flAbi.getFunction('isRouterAllowed')!.selector.toLowerCase()) {
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: flAbi.encodeFunctionResult('isRouterAllowed', [true]) });
        }
        if (sel === flAbi.getFunction('getPositionState')!.selector.toLowerCase()) {
          const encoded = flAbi.encodeFunctionResult('getPositionState', [
            100n * 10n ** 18n, onchainBorrowShares, 100n * 10n ** 6n, 1_300_000_000_000_000_000_000_000n,
            6000n, 14_333n, 500n * 10n ** 6n, 0n, 200_000n * 10n ** 6n,
          ]);
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: encoded });
        }
        if (sel === flAbi.getFunction('ownerDeLoop')!.selector.toLowerCase()) {
          if (simRevert) {
            return jsonResp({ jsonrpc: '2.0', id: body.id, error: { code: 3, message: 'execution reverted: SlippageExceeded' } });
          }
          const encoded = flAbi.encodeFunctionResult('ownerDeLoop', [100n * 10n ** 6n, simLoanFromSwap]);
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: encoded });
        }
      }
      throw new Error(`unexpected method ${body.method}`);
    },
  });

  const deLoopIntent = {
    action: 'ownerDeLoop' as const,
    vaultAddress: VAULT_ADDR,
    repayShares: '100000',
    withdrawCollateral: (100n * 10n ** 18n).toString(),
    minLoanOut: (118n * 10n ** 6n).toString(),
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveGood,
    deadlineBlock: '25000200',
  };
  const verifiedDeLoop = await verifyFlashLoopWalletVault(roProvider, pin, deLoopIntent, null);
  assert.equal(verifiedDeLoop.onchainRemainingEquityBudget, 15_000_000_000n);
  assert.equal(verifiedDeLoop.onchainPosition?.borrowShares, 100_000n);
  assert.equal(verifiedDeLoop.deLoopSimulation?.repayAssets, 100n * 10n ** 6n);
  assert.equal(verifiedDeLoop.deLoopSimulation?.loanFromSwap, 122n * 10n ** 6n);
  assert.equal(verifiedDeLoop.deLoopSimulation?.netLoanDelta, 22n * 10n ** 6n);
  assert.equal(verifiedDeLoop.deLoopSimulation?.oracleFloor.belowSafeFloor, false);

  // 独立节点实测有负债时拒收 repayShares=0（不信后端）
  await assert.rejects(
    verifyFlashLoopWalletVault(roProvider, pin, { ...deLoopIntent, repayShares: '0' }, null, { allowZeroRepay: false }),
    /未偿还负债/,
  );
  // 模拟收回低于 minLoanOut 必须拦截
  simLoanFromSwap = 117n * 10n ** 6n;
  await assert.rejects(verifyFlashLoopWalletVault(roProvider, pin, deLoopIntent, null), /低于设定下限/);
  simLoanFromSwap = 122n * 10n ** 6n;
  // 模拟 revert 必须拦截
  simRevert = true;
  await assert.rejects(verifyFlashLoopWalletVault(roProvider, pin, deLoopIntent, null), /预演回滚/);
  simRevert = false;

  // 独立快照读取（供 P1-3 从独立节点载入链上护栏 + P2-7 路由状态）
  const indepSnap = await readFlashLoopIndependentSnapshot(roProvider, pin, [CURVE_ROUTER_NG_ADDRESS]);
  assert.equal(indepSnap.onchainGuard.emergencyMinSellPrice, '80000000');
  assert.equal(indepSnap.onchainGuard.emergencyLtvBps, 7500);
  assert.equal(indepSnap.onchainGuard.maxDebtIncreasePerTx, '25000000000');
  assert.equal(indepSnap.routerAllowed[CURVE_ROUTER_NG_ADDRESS.toLowerCase()], true);

  // 3) P1-3: flGuardIntentSummary 包含全部 11 字段，setGuardConfig/setMarket 选择器与 #22 精确一致，setMarket 摘要含 5 项 marketParams 与 marketId
  const guardSummary = flGuardIntentSummary(serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG));
  assert.match(guardSummary, /紧急卖价/);
  assert.match(guardSummary, /紧急 LTV 75\.00%/);
  assert.match(guardSummary, /单笔债增/);
  assert.match(guardSummary, /单笔本金/);
  assert.match(guardSummary, /单笔补债/);
  assert.match(guardSummary, /贿赂顶/);
  const setGuardEncoded = encodeFlashLoopVaultIntent({
    action: 'setGuardConfig',
    vaultAddress: VAULT_ADDR,
    guardConfig: serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG),
  });
  assert.equal(setGuardEncoded.data.slice(0, 10).toLowerCase(), '0x1f118080');
  const setMarketEncoded = encodeFlashLoopVaultIntent({
    action: 'setMarket',
    vaultAddress: VAULT_ADDR,
    marketParams: {
      loanToken: APYX_CONTRACTS.usdc,
      collateralToken: APYX_CONTRACTS.apyUsd,
      oracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle,
      irm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm,
      lltv: MORPHO_APY_USDC_LLTV_18.toString(),
    },
    guardConfig: serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG),
  });
  assert.equal(setMarketEncoded.data.slice(0, 10).toLowerCase(), '0xa67f2a50');
  assert.match(setMarketEncoded.description, new RegExp(MARKET_ID, 'i'));
  assert.match(setMarketEncoded.description, /loanToken=/);
  assert.match(setMarketEncoded.description, /collateralToken=/);
  assert.match(setMarketEncoded.description, /oracle=/);
  assert.match(setMarketEncoded.description, /irm=/);
  assert.match(setMarketEncoded.description, /lltv=/);

  // 4) v2 新方法逐字节对齐后端：ownerWithdrawCollateral(max)、setRemainingEquityBudget、addEquityBudget、depositApxUsd
  const maxColReq = buildFlOwnerWithdrawCollateralRequest(VAULT_ADDR, '', OWNER_ADDR, true);
  assert.equal(maxColReq.ok, true);
  if (maxColReq.ok) {
    const localMax = encodeFlashLoopVaultIntent(maxColReq.body);
    const remoteMax = buildFlashLoopOwnerCalldata(maxColReq.body, { vaultAddress: VAULT_ADDR });
    assert.equal(verifyFlashLoopVaultIntent(localMax, remoteMax), localMax);
    assert.ok(localMax.data.includes(MORPHO_LOOP_UINT256_MAX.toString(16)));
  }
  const zeroBdg = buildFlSetRemainingEquityBudgetRequest(VAULT_ADDR, '0', '0');
  assert.equal(zeroBdg.ok, true);
  if (zeroBdg.ok) {
    assert.equal(verifyFlashLoopVaultIntent(encodeFlashLoopVaultIntent(zeroBdg.body), buildFlashLoopOwnerCalldata(zeroBdg.body)).action, 'setRemainingEquityBudget');
  }
  const addBdg = buildFlAddEquityBudgetRequest(VAULT_ADDR, '1500');
  assert.equal(addBdg.ok, true);
  if (addBdg.ok) {
    assert.equal(verifyFlashLoopVaultIntent(encodeFlashLoopVaultIntent(addBdg.body), buildFlashLoopOwnerCalldata(addBdg.body)).action, 'addEquityBudget');
  }
  const depApx = buildFlQuickDepositApxRequest(VAULT_ADDR, '1000');
  assert.equal(depApx.ok, true);
  if (depApx.ok) {
    assert.equal(verifyFlashLoopVaultIntent(encodeFlashLoopVaultIntent(depApx.body), buildFlashLoopOwnerCalldata(depApx.body)).action, 'depositApxUsd');
  }

  // 5) P2-7 & P2-8 & P3-5: 离线应急放行恢复/禁路由/清零预算，严禁正向；acceptOwnership 校验 marketMatches；跨标签同步
  const offlineWallet: FlashLoopStateView['wallet'] = {
    configured: false, vaultAddress: null, operatorAddress: null, expectedOwner: null, expectedCodeHash: null,
    marketId: null, rpcHost: 'offline', wsRpcHost: null, flashbotsIdentityAddress: null, onchain: null, lastError: 'down',
  };
  assert.equal(
    flVaultIntentBlocker(offlineWallet, pin, { action: 'setRouter', vaultAddress: VAULT_ADDR, router: FLASH_LOOP_CONTRACTS.pendleV4, allowed: false }, '502', { offlineEmergency: true }),
    null,
  );
  assert.equal(
    flVaultIntentBlocker(offlineWallet, pin, { action: 'setRemainingEquityBudget', vaultAddress: VAULT_ADDR, expectedBudget: '0', newBudget: '0' }, '502', { offlineEmergency: true }),
    null,
  );
  assert.ok(
    flVaultIntentBlocker(offlineWallet, pin, { action: 'setRouter', vaultAddress: VAULT_ADDR, router: FLASH_LOOP_CONTRACTS.pendleV4, allowed: true }, '502', { offlineEmergency: true }),
  );
  assert.ok(
    flVaultIntentBlocker(offlineWallet, pin, { action: 'addEquityBudget', vaultAddress: VAULT_ADDR, delta: '1000000' }, '502', { offlineEmergency: true }),
  );
  const badMarketState = makeReadyState();
  badMarketState.wallet.onchain!.marketMatches = false;
  badMarketState.wallet.onchain!.vaultState!.pendingOwner = NEW_OWNER_ADDR;
  assert.match(
    flVaultIntentBlocker(badMarketState.wallet, pin, { action: 'acceptOwnership', vaultAddress: VAULT_ADDR }, null) ?? '',
    /市场参数/,
    'P3-5：acceptOwnership 须校核 marketMatches',
  );

  // subscribeFlashLoopBinding 跨标签同步
  const mem = new Map<string, string>();
  const listeners: ((e: { key?: string | null }) => void)[] = [];
  const origLocal = (globalThis as { localStorage?: unknown }).localStorage;
  const origWin = (globalThis as { window?: unknown }).window;
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); },
    },
  });
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: (_type: string, fn: (e: { key?: string | null }) => void) => { listeners.push(fn); },
      removeEventListener: (_type: string, fn: (e: { key?: string | null }) => void) => {
        const idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      },
    },
  });
  try {
    const seen: (FlashLoopVaultBinding | null)[] = [];
    const unsub = subscribeFlashLoopBinding(next => seen.push(next));
    saveFlashLoopBinding(pin);
    for (const fn of listeners) fn({ key: FLASH_LOOP_BINDING_STORAGE_KEY });
    clearFlashLoopBinding();
    for (const fn of listeners) fn({ key: FLASH_LOOP_BINDING_STORAGE_KEY });
    unsub();
    assert.equal(seen.length, 2);
    assert.deepEqual(seen[0], pin);
    assert.equal(seen[1], null);

    // P0 #2: PoolSwapAdapter 必须 address + codeHash 成对固定，单边字段自动丢弃
    const adapterCode = '0x600160005260206000f3';
    const adapterCodeHash = computeRuntimeCodeHash(adapterCode);
    const pinWithAdapter: FlashLoopVaultBinding = { ...pin, adapterAddress: ADAPTER_ADDR, adapterCodeHash };
    assert.equal(hasPinnedPoolSwapAdapter(pinWithAdapter), true);
    assert.equal(hasPinnedPoolSwapAdapter({ ...pin, adapterAddress: ADAPTER_ADDR }), false);
    saveFlashLoopBinding(pinWithAdapter);
    assert.deepEqual(readFlashLoopBinding(), pinWithAdapter);
    saveFlashLoopBinding({ ...pin, adapterAddress: ADAPTER_ADDR });
    assert.equal(readFlashLoopBinding()?.adapterAddress, undefined);
  } finally {
    if (origLocal === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origLocal });
    if (origWin === undefined) delete (globalThis as { window?: unknown }).window;
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWin });
  }

  // 6) R3 复核回归：P0 #1 (18d apyUSD/apxUSD 精度)、P0 #2 (PoolSwapAdapter eth_getCode 指纹核验)、P1 #2 (FlashLoopIntentMismatchError)、P2-1 (ownerDeLoop 过期块高与陈旧块头)、P3-3 (Adapter step 严校验)
  const apxMarketId = FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase();
  const apxDeLoopReq = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '100',
    withdrawCollateralApy: '100',
    minUsdcOut: '10000',
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveGood,
    deadlineBlock: '25000200',
    loanDecimals: 18,
    loanSymbol: 'apxUSD',
  });
  assert.equal(apxDeLoopReq.ok, true);
  if (apxDeLoopReq.ok && apxDeLoopReq.body.action === 'ownerDeLoop') {
    assert.equal(apxDeLoopReq.body.minLoanOut, (10_000n * 10n ** 18n).toString(), 'P0 #1：18 位 apxUSD 市场 minLoanOut 须按 1e18 缩放');
  }
  const apxGuard18 = validateFlashLoopGuardDraft(DEFAULT_FLASH_LOOP_GUARD_DRAFT, MORPHO_APY_USDC_LLTV_18, 18);
  assert.equal(apxGuard18.ok, true);
  if (apxGuard18.ok) {
    assert.equal(apxGuard18.guardConfig.maxTotalDebt, (50_000n * 10n ** 18n).toString());
    const rt18 = guardDraftFromFlashLoopSerialized(apxGuard18.guardConfig, 18);
    assert.equal(rt18.maxTotalDebt, '50000');
    const encGuard18 = encodeFlashLoopVaultIntent(
      { action: 'setGuardConfig', vaultAddress: VAULT_ADDR, guardConfig: apxGuard18.guardConfig },
      { loanToken: APYX_CONTRACTS.apxUsd, loanDecimals: 18 },
    );
    assert.match(encGuard18.description, /50000\.0 apxUSD/);
    const encRepay18 = encodeFlashLoopVaultIntent(
      { action: 'ownerRepay', vaultAddress: VAULT_ADDR, assets: (123n * 10n ** 18n).toString(), shares: '0' },
      { loanToken: APYX_CONTRACTS.apxUsd, loanDecimals: 18 },
    );
    assert.match(encRepay18.description, /123\.0 apxUSD/);
  }
  const apxState = makeReadyState();
  apxState.config.marketKey = 'apyusd-apxusd';
  apxState.wallet.marketId = apxMarketId;
  apxState.wallet.onchain!.vaultState!.marketId = apxMarketId;
  apxState.wallet.onchain!.vaultState!.loanToken = APYX_CONTRACTS.apxUsd.toLowerCase();
  apxState.wallet.onchain!.vaultState!.loanDecimals = 18;
  apxState.morpho.marketKey = 'apyusd-apxusd';
  apxState.morpho.loanSymbol = 'apxUSD';
  // 5000 USDC raw (5e9) 在 18d apxUSD 市场远不足 2000 apxUSD (2e21)，checklist 与 liveStartBlocker 必须拦截
  apxState.wallet.onchain!.positionState!.loanBalance = '5000000000';
  assert.equal(flashLoopReadyChecklist(apxState).steps[1]!.done, false);
  assert.match(flashLoopLiveStartBlocker(apxState, null) ?? '', /apxUSD/);
  apxState.wallet.onchain!.positionState!.loanBalance = (5_000n * 10n ** 18n).toString();
  assert.equal(flashLoopReadyChecklist(apxState).steps[1]!.done, true);

  // R2 P1：ApyxFlashLoopTab 18d 市场推导（本机 pin.marketId 优先于后端字段）与 rawLoanToNumber 防 10^12 倍放大
  const serverSpoofedUsdc = makeReadyState();
  assert.equal(resolveActiveFlashLoopMarket(serverSpoofedUsdc, { marketId: apxMarketId }).key, 'apyusd-apxusd');
  assert.equal(resolveActiveFlashLoopMarket(serverSpoofedUsdc, { marketId: apxMarketId }).loanDecimals, 18);
  assert.equal(resolveActiveFlashLoopMarket(serverSpoofedUsdc, { marketId: apxMarketId }).loanSymbol, 'apxUSD');
  const observeApxState = makeReadyState();
  observeApxState.wallet.marketId = null;
  observeApxState.wallet.onchain = null;
  observeApxState.morpho.marketKey = 'apyusd-apxusd';
  assert.equal(resolveActiveFlashLoopMarket(observeApxState, null).loanDecimals, 18);
  assert.equal(rawLoanToNumber(10_000n * 10n ** 18n, 18), 10_000);
  assert.equal(rawLoanToNumber(10_000n * 10n ** 6n, 6), 10_000);
  const apxLevPrev = previewFlashLoopLeverage({
    equityUsdc: 2000,
    targetSafeLtvPct: 60,
    vaultMaxLtvBps: 6800,
    cappedCr: 1.0,
    liveEstimatedCr: 1.0,
    spotApyPriceUsdc: 1.0,
    oraclePriceUsdc: 1.05,
    morphoAvailableUsdc: 200_000,
    morphoLiquidityBufferPct: 20,
    minMorphoAvailableUsdc: 10_000,
    currentDebtUsdc: rawLoanToNumber(10_000n * 10n ** 18n, 18),
    maxTotalDebtUsdc: 50_000,
  });
  assert.equal(apxLevPrev.valid, true);
  assert.ok(apxLevPrev.estFlashUsdc > 0, '18d 市场 10,000 apxUSD 负债不得被误按 1e6 放大导致 estFlashUsdc 钳制为 0');

  // R2 P3：Pendle V4 swapTokenToTokenViaSy 解码摘要展示 SY 地址
  const pdViaSyIface = new Interface([
    'function swapTokenToTokenViaSy(address receiver, address SY, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  ]);
  const SY_ADDR = '0x5555555555555555555555555555555555555555';
  const pdViaSy = pdViaSyIface.encodeFunctionData('swapTokenToTokenViaSy', [
    VAULT_ADDR,
    SY_ADDR,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 100n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  const pdViaSyRes = inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdViaSy, vaultAddress: VAULT_ADDR });
  assert.equal(pdViaSyRes.ok, true);
  if (pdViaSyRes.ok) {
    assert.match(pdViaSyRes.decoded.summary, /SY=0x5555…5555/);
  }

  // P0 #2: profile.json 拒绝单边 adapterAddress 无 adapterCodeHash，接受成对字段
  const profileBase = {
    schemaVersion: 1,
    contractType: 'MorphoLoopVault',
    chainId: 1,
    vaultAddress: VAULT_ADDR,
    expectedCodeHash: MOCK_CODE_HASH,
    marketId: MARKET_ID,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
  };
  assert.equal(parseFlashLoopProfileJson(JSON.stringify({ ...profileBase, adapterAddress: ADAPTER_ADDR })).ok, false);
  const adapterCodeBytes = '0x600160005260206000f3';
  const adapterCodeHash2 = computeRuntimeCodeHash(adapterCodeBytes);
  const profAdapterOk = parseFlashLoopProfileJson(JSON.stringify({ ...profileBase, adapterAddress: ADAPTER_ADDR, adapterCodeHash: adapterCodeHash2 }));
  assert.equal(profAdapterOk.ok, true);
  if (profAdapterOk.ok) {
    assert.equal(profAdapterOk.profile.adapterAddress, ADAPTER_ADDR);
    assert.equal(profAdapterOk.profile.adapterCodeHash, adapterCodeHash2);
  }

  // P0 #2 + P2-1: verifyFlashLoopWalletVault 校验 PoolSwapAdapter eth_getCode 指纹，并校验 ownerDeLoop deadlineBlock > height 与块头新鲜度
  const pinWithAdapter2: FlashLoopVaultBinding = { ...pin, adapterAddress: ADAPTER_ADDR, adapterCodeHash: adapterCodeHash2 };
  let returnedAdapterCode = adapterCodeBytes;
  let headTsSec = Math.floor(Date.now() / 1000);
  const adapterRoProvider: Eip1193Provider = createReadOnlyJsonRpcProvider('https://ethereum-rpc.publicnode.com', {
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { id: number; method: string; params: unknown[] };
      if (body.method === 'eth_chainId') return jsonResp({ jsonrpc: '2.0', id: body.id, result: '0x1' });
      if (body.method === 'eth_getBlockByNumber') {
        return jsonResp({ jsonrpc: '2.0', id: body.id, result: { number: '0x100', timestamp: '0x' + headTsSec.toString(16) } });
      }
      if (body.method === 'eth_getCode') {
        const addr = String(body.params[0]).toLowerCase();
        return jsonResp({ jsonrpc: '2.0', id: body.id, result: addr === ADAPTER_ADDR.toLowerCase() ? returnedAdapterCode : sampleCode });
      }
      if (body.method === 'eth_call') {
        const call = body.params[0] as { data: string };
        const sel = call.data.slice(0, 10).toLowerCase();
        if (sel === flAbi.getFunction('getState')!.selector.toLowerCase()) {
          const encoded = flAbi.encodeFunctionResult('getState', [
            OWNER_ADDR, ZERO_ETH_ADDRESS, OP_ADDR, false, APYX_CONTRACTS.morphoBlue, MARKET_ID,
            APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, MORPHO_APY_USDC_LLTV_18,
            102_000_000n, 105_000_000n, 80_000_000n, 6800, 7500, 50_000_000_000n, 25_000_000_000n,
            20_000_000_000n, 2_000_000_000n, 15_000_000_000n, 0n, true,
          ]);
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: encoded });
        }
        if (sel === flAbi.getFunction('isRouterAllowed')!.selector.toLowerCase()) {
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: flAbi.encodeFunctionResult('isRouterAllowed', [true]) });
        }
        if (sel === flAbi.getFunction('getPositionState')!.selector.toLowerCase()) {
          const encoded = flAbi.encodeFunctionResult('getPositionState', [
            100n * 10n ** 18n, 100_000n, 100n * 10n ** 6n, 1_300_000_000_000_000_000_000_000n,
            6000n, 14_333n, 500n * 10n ** 6n, 0n, 200_000n * 10n ** 6n,
          ]);
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: encoded });
        }
        if (sel === flAbi.getFunction('ownerDeLoop')!.selector.toLowerCase()) {
          return jsonResp({ jsonrpc: '2.0', id: body.id, result: flAbi.encodeFunctionResult('ownerDeLoop', [100n * 10n ** 6n, 122n * 10n ** 6n]) });
        }
      }
      throw new Error(`unexpected ${body.method}`);
    },
  });
  // 指纹一致时放行 setRouter(adapter, true) 与 ownerDeLoop(adapter)
  await verifyFlashLoopWalletVault(adapterRoProvider, pinWithAdapter2, { action: 'setRouter', vaultAddress: VAULT_ADDR, router: ADAPTER_ADDR, allowed: true }, null);
  const adapterDeLoop = { ...deLoopIntent, router: ADAPTER_ADDR, routerData: adapterSwap };
  const verifiedAdapterDeLoop = await verifyFlashLoopWalletVault(adapterRoProvider, pinWithAdapter2, adapterDeLoop, null);
  assert.equal(verifiedAdapterDeLoop.deLoopSimulation?.decodedRoute.routerKind, 'pool_adapter');
  // 未在本机固定 adapterCodeHash 时，即使传 options.adapterAddress 也必须拒绝
  await assert.rejects(
    verifyFlashLoopWalletVault(adapterRoProvider, pin, adapterDeLoop, null, { adapterAddress: ADAPTER_ADDR }),
    /不在本地白名单解码器清单/,
  );
  // Adapter 链上字节码被篡改时必须阻断 setRouter(true) 与 readFlashLoopIndependentSnapshot
  returnedAdapterCode = '0x600260005260206000f3';
  await assert.rejects(
    verifyFlashLoopWalletVault(adapterRoProvider, pinWithAdapter2, { action: 'setRouter', vaultAddress: VAULT_ADDR, router: ADAPTER_ADDR, allowed: true }, null),
    /PoolSwapAdapter 代码指纹/,
  );
  await assert.rejects(
    readFlashLoopIndependentSnapshot(adapterRoProvider, pinWithAdapter2, [CURVE_ROUTER_NG_ADDRESS]),
    /PoolSwapAdapter 字节码指纹/,
  );
  returnedAdapterCode = adapterCodeBytes;

  // P2-1: ownerDeLoop 拒绝 deadlineBlock <= height 与陈旧区块头
  await assert.rejects(
    verifyFlashLoopWalletVault(adapterRoProvider, pin, { ...deLoopIntent, deadlineBlock: '256' }, null),
    /截止块高/,
  );
  headTsSec = Math.floor(Date.now() / 1000) - 3600;
  await assert.rejects(
    verifyFlashLoopWalletVault(adapterRoProvider, pin, deLoopIntent, null),
    /最新区块过旧/,
  );

  // P1 #2: verifyFlashLoopVaultIntent 抛出显式 FlashLoopIntentMismatchError（VaultIntentMismatchError 子类）
  const localFlPause = encodeFlashLoopVaultIntent({ action: 'pause', vaultAddress: VAULT_ADDR });
  assert.throws(
    () => verifyFlashLoopVaultIntent(localFlPause, { ...localFlPause, data: '0xdeadbeef' }),
    err => err instanceof FlashLoopIntentMismatchError && err instanceof VaultIntentMismatchError,
  );

  // P3-3: PoolSwapAdapter step 严校 sIn !== sOut 与 ERC4626 i===0 && j===0
  const adapterIface = new Interface([
    'function swap(address tokenIn, address tokenOut, uint256 amountIn, uint256 minAmountOut, (uint8 kind, address pool, address tokenIn, address tokenOut, int128 i, int128 j, uint256 minOut)[] steps)',
  ]);
  const badSameTokenStep = adapterIface.encodeFunctionData('swap', [
    APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 100n * 10n ** 6n,
    [
      [1, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apyUsd, 0, 1, 0n],
      [1, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 0, 1, 0n],
    ],
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: ADAPTER_ADDR, routerData: badSameTokenStep, vaultAddress: VAULT_ADDR, adapterAddress: ADAPTER_ADDR }).ok, false);
  const bad4626Indices = adapterIface.encodeFunctionData('swap', [
    APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 100n * 10n ** 6n,
    [
      [4, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, 1, 0, 0n],
      [1, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.usdc, 0, 1, 0n],
    ],
  ]);
  assert.equal(inspectOwnerDeLoopRouterData({ router: ADAPTER_ADDR, routerData: bad4626Indices, vaultAddress: VAULT_ADDR, adapterAddress: ADAPTER_ADDR }).ok, false);
});

test('v0.206.0 R3 审查修复：ownerDeLoop 独立预言机底线、白名单池拦截、诚实已证/未证摘要、护栏错单位拦截与 L089/L054 独立快照作废', async () => {
  const UNKNOWN_POOL = '0x8888888888888888888888888888888888888888';
  const ADAPTER_ADDR = '0x7777777777777777777777777777777777777777';
  const EXECUTOR_ADDR = '0x1234567890123456789012345678901234567890';
  const SY_ADDR = '0x5555555555555555555555555555555555555555';
  const sampleCode = '0x600560005260206000f3';
  const pin: FlashLoopVaultBinding = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: MOCK_CODE_HASH,
    marketId: MARKET_ID,
  };

  // ---- 1) P1 #7(a)：独立预言机 minLoanOut 参考底线与折价比率计算（6 位 USDC 与 18 位 apxUSD 双市场） ----
  const usdcFloorOk = evaluateOwnerDeLoopOracleFloor({
    withdrawCollateralRaw: 100n * 10n ** 18n,
    oraclePriceRaw: 1_300_000_000_000_000_000_000_000n, // 1.30 USDC / apyUSD (1e24)
    quotedMinLoanOutRaw: 120n * 10n ** 6n,
    simLoanFromSwapRaw: 124n * 10n ** 6n,
    loanDecimals: 6,
    loanSymbol: 'USDC',
  });
  assert.ok(usdcFloorOk);
  assert.equal(usdcFloorOk.oracleReferenceLoanOutRaw, 130n * 10n ** 6n);
  assert.equal(usdcFloorOk.safeFloorLoanOutRaw, 117n * 10n ** 6n);
  assert.equal(usdcFloorOk.safeFloorRatioBps, OWNER_DELOOP_SAFE_FLOOR_RATIO_BPS);
  assert.equal(usdcFloorOk.minOutToOracleBps, 9230); // 120/130 = 92.30%
  assert.equal(usdcFloorOk.discountVsOraclePct, 7.69);
  assert.equal(usdcFloorOk.belowSafeFloor, false);
  assert.equal(usdcFloorOk.criticalLow, false);
  assert.equal(usdcFloorOk.mevSpreadVsSimBps, 322); // (124 - 120) / 124 = 3.22%

  const usdcFloorLow = evaluateOwnerDeLoopOracleFloor({
    withdrawCollateralRaw: 100n * 10n ** 18n,
    oraclePriceRaw: 1_300_000_000_000_000_000_000_000n,
    quotedMinLoanOutRaw: 85n * 10n ** 6n, // 65.38% < 70% critical & < 90% safe floor
    simLoanFromSwapRaw: 125n * 10n ** 6n,
    loanDecimals: 6,
    loanSymbol: 'USDC',
  });
  assert.ok(usdcFloorLow);
  assert.equal(usdcFloorLow.belowSafeFloor, true);
  assert.equal(usdcFloorLow.criticalLow, true);
  assert.equal(usdcFloorLow.minOutToOracleBps, 6538);
  assert.equal(usdcFloorLow.discountVsOraclePct, 34.61);
  assert.equal(usdcFloorLow.mevSpreadVsSimBps, 3200); // 32% MEV sandwich exposure!
  assert.match(usdcFloorLow.summary, /低于安全底线/);

  const apxFloor18 = evaluateOwnerDeLoopOracleFloor({
    withdrawCollateralRaw: 100n * 10n ** 18n,
    oraclePriceRaw: 1_470_000_000_000_000_000_000_000_000_000_000_000n, // 1.47 apxUSD / apyUSD (1e36)
    quotedMinLoanOutRaw: 135n * 10n ** 18n,
    loanDecimals: 18,
    loanSymbol: 'apxUSD',
  });
  assert.ok(apxFloor18);
  assert.equal(apxFloor18.oracleReferenceLoanOutRaw, 147n * 10n ** 18n);
  assert.equal(apxFloor18.belowSafeFloor, false);
  assert.equal(morphoOraclePriceToNumber(1_300_000_000_000_000_000_000_000n, 6), 1.3);
  assert.equal(morphoOraclePriceToNumber(1_470_000_000_000_000_000_000_000_000_000_000_000n, 18), 1.47);

  // ---- 2) P1 #7(b) & (c)：白名单池强校验 & 严禁在中间跳未证明时宣称「分账/费率=0」 ----
  assert.equal(OWNER_DELOOP_KNOWN_POOLS.has(APYX_CONTRACTS.curveApyApx.toLowerCase()), true);
  assert.equal(OWNER_DELOOP_KNOWN_POOLS.has(APYX_CONTRACTS.curveApxUsdc.toLowerCase()), true);
  assert.equal(OWNER_DELOOP_KNOWN_POOLS.has(APYX_CONTRACTS.apyUsd.toLowerCase()), true);
  assert.equal(OWNER_DELOOP_KNOWN_POOLS.has(UNKNOWN_POOL), false);

  // Curve Router NG：全部白名单池通过且明确标明已证项（无误导性「分账/费率=0」）
  const curveGood = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  const curveOk = inspectOwnerDeLoopRouterData({
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveGood,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(curveOk.ok, true);
  if (curveOk.ok) {
    assert.equal(curveOk.decoded.intermediateHopsVerified, true);
    assert.equal(curveOk.decoded.zeroFeeSplitProven, true);
    assert.deepEqual(curveOk.decoded.unknownPools, []);
    assert.deepEqual(curveOk.decoded.unprovenAspects, []);
    assert.match(curveOk.decoded.summary, /Curve apyUSD\/apxUSD/);
    assert.match(curveOk.decoded.summary, /Curve apxUSD\/USDC/);
    assert.equal(curveOk.decoded.summary.includes('分账/费率=0'), false);
  }

  // Curve Router NG：含未知中间池必须高危拦截
  const curveUnknownHop = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, UNKNOWN_POOL, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  const curveUnknownRes = inspectOwnerDeLoopRouterData({
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveUnknownHop,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(curveUnknownRes.ok, false);
  if (!curveUnknownRes.ok) assert.match(curveUnknownRes.error, /不在主网白名单池清单/);

  // Curve Router NG：_pools 基础池含未知地址必须高危拦截
  const curveUnknownBasePool = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    pools: [UNKNOWN_POOL, ZERO_ETH_ADDRESS, ZERO_ETH_ADDRESS, ZERO_ETH_ADDRESS, ZERO_ETH_ADDRESS],
    receiver: VAULT_ADDR,
  });
  assert.equal(
    inspectOwnerDeLoopRouterData({
      router: CURVE_ROUTER_NG_ADDRESS,
      routerData: curveUnknownBasePool,
      vaultAddress: VAULT_ADDR,
    }).ok,
    false,
  );

  // PoolSwapAdapter：含未知中间池必须高危拦截；白名单池通过
  const adapterUnknownPool = encodePoolSwapAdapterSwapCall({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 100n * 10n ** 18n,
    minAmountOut: 120n * 10n ** 6n,
    steps: [
      { kind: 1, pool: UNKNOWN_POOL, tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.apxUsd, i: 0, j: 1, minOut: 0n },
      { kind: 1, pool: APYX_CONTRACTS.curveApxUsdc, tokenIn: APYX_CONTRACTS.apxUsd, tokenOut: APYX_CONTRACTS.usdc, i: 0, j: 1, minOut: 0n },
    ],
  });
  const adapterUnknownRes = inspectOwnerDeLoopRouterData({
    router: ADAPTER_ADDR,
    routerData: adapterUnknownPool,
    vaultAddress: VAULT_ADDR,
    adapterAddress: ADAPTER_ADDR,
  });
  assert.equal(adapterUnknownRes.ok, false);
  if (!adapterUnknownRes.ok) assert.match(adapterUnknownRes.error, /不在主网白名单池清单/);

  // ParaSwap V6.2 swapExactAmountInOnCurveV2：白名单池放行，未知池拦截
  const psCurveV2Iface = new Interface([
    'function swapExactAmountInOnCurveV2((uint256 curveData, uint256 i, uint256 j, address poolAddress, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV2Data, uint256 partnerAndFee, bytes permit)',
  ]);
  const psV2Known = psCurveV2Iface.encodeFunctionData('swapExactAmountInOnCurveV2', [
    [0n, 0n, 1n, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, 100n * 10n ** 18n, 140n * 10n ** 18n, 145n * 10n ** 18n, '0x' + '00'.repeat(32), VAULT_ADDR],
    0n,
    '0x',
  ]);
  const psV2KnownRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.paraswapV62,
    routerData: psV2Known,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.apxUsd,
  });
  assert.equal(psV2KnownRes.ok, true);
  if (psV2KnownRes.ok) {
    assert.equal(psV2KnownRes.decoded.intermediateHopsVerified, true);
    assert.equal(psV2KnownRes.decoded.zeroFeeSplitProven, true);
    assert.deepEqual(psV2KnownRes.decoded.unknownPools, []);
  }
  const psV2Unknown = psCurveV2Iface.encodeFunctionData('swapExactAmountInOnCurveV2', [
    [0n, 0n, 1n, UNKNOWN_POOL, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, 100n * 10n ** 18n, 140n * 10n ** 18n, 145n * 10n ** 18n, '0x' + '00'.repeat(32), VAULT_ADDR],
    0n,
    '0x',
  ]);
  assert.equal(
    inspectOwnerDeLoopRouterData({
      router: FLASH_LOOP_CONTRACTS.paraswapV62,
      routerData: psV2Unknown,
      vaultAddress: VAULT_ADDR,
    }).ok,
    false,
  );

  // ParaSwap V6.2 swapExactAmountIn（不透明 executorData）：严禁宣称「分账/费率=0」，诚实列明已证与未证并标出未知执行器
  const psOpaqueIface = new Interface([
    'function swapExactAmountIn(address executor, (address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
  ]);
  const psOpaque = psOpaqueIface.encodeFunctionData('swapExactAmountIn', [
    EXECUTOR_ADDR,
    [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 120n * 10n ** 6n, 125n * 10n ** 6n, '0x' + '00'.repeat(32), VAULT_ADDR],
    0n,
    '0x',
    '0x1234',
  ]);
  const psOpaqueRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.paraswapV62,
    routerData: psOpaque,
    vaultAddress: VAULT_ADDR,
  });
  assert.equal(psOpaqueRes.ok, true);
  if (psOpaqueRes.ok) {
    assert.equal(psOpaqueRes.decoded.intermediateHopsVerified, false);
    assert.equal(psOpaqueRes.decoded.zeroFeeSplitProven, false);
    assert.deepEqual(psOpaqueRes.decoded.unknownPools, [EXECUTOR_ADDR]);
    assert.ok(psOpaqueRes.decoded.provenChecks.length >= 3);
    assert.ok(psOpaqueRes.decoded.unprovenAspects.length >= 1);
    assert.equal(psOpaqueRes.decoded.summary.includes('分账/费率=0'), false, '不透明 executorData 绝不能显示「分账/费率=0」');
    assert.match(psOpaqueRes.decoded.summary, /已证：/);
    assert.match(psOpaqueRes.decoded.summary, /未证：/);
  }
  const encodedOpaqueDeLoop = encodeFlashLoopVaultIntent({
    action: 'ownerDeLoop',
    vaultAddress: VAULT_ADDR,
    repayShares: '100000',
    withdrawCollateral: (100n * 10n ** 18n).toString(),
    minLoanOut: (120n * 10n ** 6n).toString(),
    router: FLASH_LOOP_CONTRACTS.paraswapV62,
    routerData: psOpaque,
    deadlineBlock: '25000200',
  });
  assert.ok(encodedOpaqueDeLoop.warnings.some(w => /尚未证明全部中间跳/.test(w)));

  // Pendle V4（内部跳与 SY 未在本地白名单核验）：严禁宣称「分账/费率=0」，诚实标注已证/未证及非白名单 SY
  const pdViaSyIface = new Interface([
    'function swapTokenToTokenViaSy(address receiver, address SY, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  ]);
  const OFFICIAL_PENDLE_SWAP = [...PENDLE_OFFICIAL_SWAP_ADDRESSES][0]!;
  const pdViaSy = pdViaSyIface.encodeFunctionData('swapTokenToTokenViaSy', [
    VAULT_ADDR,
    SY_ADDR,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 120n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  const pdRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: pdViaSy,
    vaultAddress: VAULT_ADDR,
  });
  assert.equal(pdRes.ok, true);
  if (pdRes.ok) {
    assert.equal(pdRes.decoded.intermediateHopsVerified, false);
    assert.equal(pdRes.decoded.zeroFeeSplitProven, false);
    assert.deepEqual(pdRes.decoded.unknownPools, [SY_ADDR]);
    assert.equal(pdRes.decoded.summary.includes('分账/费率=0'), false, 'Pendle V4 未证明内部路由与费率，绝不能显示「分账/费率=0」');
    assert.match(pdRes.decoded.summary, /已证：/);
    assert.match(pdRes.decoded.summary, /未证：/);
  }

  // verifyFlashLoopWalletVault 端到端低报价拦截与 allowLowOracleFloor 显式放行 + 预言机 0 拦截
  const flAbi = new Interface([
    'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,uint256,bool)',
    'function getPositionState() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
    'function isRouterAllowed(address) view returns (bool)',
    'function ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256) returns (uint256,uint256)',
  ]);
  let mockOraclePrice = 1_300_000_000_000_000_000_000_000n;
  let mockHeadNumber = 0x100; // 256
  const makeRpc = (): Eip1193Provider => ({
    async request({ method, params = [] }) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        return { number: `0x${mockHeadNumber.toString(16)}`, timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` };
      }
      if (method === 'eth_getCode') return sampleCode;
      if (method === 'eth_call') {
        const call = (params as unknown[])[0] as { data: string };
        const sel = call.data.slice(0, 10).toLowerCase();
        if (sel === flAbi.getFunction('getState')!.selector.toLowerCase()) {
          return flAbi.encodeFunctionResult('getState', [
            OWNER_ADDR, ZERO_ETH_ADDRESS, OP_ADDR, false, APYX_CONTRACTS.morphoBlue, MARKET_ID,
            APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, MORPHO_APY_USDC_LLTV_18,
            102_000_000n, 105_000_000n, 80_000_000n, 6800, 7500, 50_000_000_000n, 25_000_000_000n,
            20_000_000_000n, 2_000_000_000n, 15_000_000_000n, 0n, true,
          ]);
        }
        if (sel === flAbi.getFunction('isRouterAllowed')!.selector.toLowerCase()) {
          return flAbi.encodeFunctionResult('isRouterAllowed', [true]);
        }
        if (sel === flAbi.getFunction('getPositionState')!.selector.toLowerCase()) {
          return flAbi.encodeFunctionResult('getPositionState', [
            100n * 10n ** 18n, 100_000n, 100n * 10n ** 6n, mockOraclePrice,
            6000n, 14_333n, 500n * 10n ** 6n, 0n, 200_000n * 10n ** 6n,
          ]);
        }
        if (sel === flAbi.getFunction('ownerDeLoop')!.selector.toLowerCase()) {
          return flAbi.encodeFunctionResult('ownerDeLoop', [100n * 10n ** 6n, 125n * 10n ** 6n]);
        }
      }
      throw new Error(`unexpected ${method}`);
    },
  });
  const lowMinOutIntent = {
    action: 'ownerDeLoop' as const,
    vaultAddress: VAULT_ADDR,
    repayShares: '100000',
    withdrawCollateral: (100n * 10n ** 18n).toString(),
    minLoanOut: (100n * 10n ** 6n).toString(), // 76.92% < 90% 安全底线
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveGood,
    deadlineBlock: '25000200',
  };
  await assert.rejects(
    verifyFlashLoopWalletVault(makeRpc(), pin, lowMinOutIntent, null),
    /低于安全底线 90\.00%/,
  );
  const lowAckRes = await verifyFlashLoopWalletVault(makeRpc(), pin, lowMinOutIntent, null, { allowLowOracleFloor: true });
  assert.equal(lowAckRes.deLoopSimulation?.oracleFloor.belowSafeFloor, true);
  assert.equal(lowAckRes.deLoopSimulation?.oracleFloor.minOutToOracleBps, 7692);
  assert.equal(lowAckRes.deLoopSimulation?.oracleFloor.mevSpreadVsSimBps, 2000); // 20% MEV 敞口

  mockOraclePrice = 0n;
  await assert.rejects(
    verifyFlashLoopWalletVault(makeRpc(), pin, { ...lowMinOutIntent, minLoanOut: (120n * 10n ** 6n).toString() }, null),
    /预言机价格或撤押数量无效/,
  );
  mockOraclePrice = 1_300_000_000_000_000_000_000_000n;

  // ---- 3) P2：护栏单价表单拒绝错单位输入（1e8 整数、百分比、bps、10x 放大/缩小、偏离预言机），放行合法单价 ----
  for (const badBuy of ['102000000', '102', '9500', '10.2', '5.01', '0.19', '0.102', '0.01', '0.00000001']) {
    const res = validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: badBuy, allowOperatorDeLoop: false });
    assert.equal(res.ok, false, `maxBuyPrice=${badBuy} 须因单位/范围非法被拦截`);
    if (!res.ok) assert.match(res.error, /合理单价|小数单价/);
  }
  for (const badSell of ['105000000', '105', '10.5', '0.15', '0.0001']) {
    const res = validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, minSellPrice: badSell, allowOperatorDeLoop: false });
    assert.equal(res.ok, false, `minSellPrice=${badSell} 须因单位/范围非法被拦截`);
  }
  for (const badEmg of ['80000000', '80', '8.0', '0.09', '0.08', '0.00000001']) {
    const res = validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: badEmg });
    assert.equal(res.ok, false, `emergencyMinSellPrice=${badEmg} 须被拦截`);
  }
  // 带预言机参考价（如 1.30）时拦截明显偏离（例如 4.50 或 0.25），放行合理区间
  const refOutHigh = validateFlashLoopGuardDraft(
    { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: '4.50', minSellPrice: '4.60', emergencyMinSellPrice: '0.80' },
    MORPHO_APY_USDC_LLTV_18,
    6,
    { referencePrice: 1.3 },
  );
  assert.equal(refOutHigh.ok, false);
  if (!refOutHigh.ok) assert.match(refOutHigh.error, /偏离当前预言机参考价/);
  const refOutLow = validateFlashLoopGuardDraft(
    { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: '0.25', minSellPrice: '1.05', emergencyMinSellPrice: '0.20' },
    MORPHO_APY_USDC_LLTV_18,
    6,
    { referencePrice: 1.3 },
  );
  assert.equal(refOutLow.ok, false);
  // 合法单价全部放行（含深度脱锚紧急卖价 0.20 与参考价 1.30 下的正常护栏）
  assert.equal(
    validateFlashLoopGuardDraft(
      { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: '1.15', minSellPrice: '1.35', emergencyMinSellPrice: '0.25' },
      MORPHO_APY_USDC_LLTV_18,
      6,
      { referencePrice: 1.3 },
    ).ok,
    true,
  );
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: '0.15' }).ok,
    true,
  );

  // ---- 4) P2 + L089 + L054：链上交易确认后独立节点快照立即作废、淘汰在途旧读取并重读新快照 ----
  const ctrl = createIndependentSnapshotController<{ block: number; budget: string }>();
  const firstRead = await ctrl.refresh(async () => ({ block: 100, budget: '1000' }), { now: () => 10_000 });
  assert.equal(firstRead.applied, true);
  assert.deepEqual(ctrl.getState().snapshot, { block: 100, budget: '1000' });
  assert.equal(ctrl.getState().stale, false);

  // 场景 A：发起慢速旧读取（交易确认前），期间交易确认触发 onTxConfirmed 并快速返回新快照；慢速旧读取迟到时必须被丢弃（L089）
  let resolveSlowPreTx!: (v: { block: number; budget: string }) => void;
  const slowPreTxPromise = ctrl.refresh(
    () => new Promise(resolve => { resolveSlowPreTx = resolve; }),
    { now: () => 11_000 },
  );
  let resolvePostTx!: (v: { block: number; budget: string }) => void;
  const confirmPromise = ctrl.onTxConfirmed(
    () => new Promise(resolve => { resolvePostTx = resolve; }),
    { reason: 'setRemainingEquityBudget 已确认', now: () => 12_000 },
  );
  // 确认瞬间旧缓存必须立即清空并标 stale，绝不残留旧值
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().stale, true);
  assert.equal(ctrl.getState().loading, true);

  resolvePostTx({ block: 105, budget: '5000' });
  const postRes = await confirmPromise;
  assert.equal(postRes.applied, true);
  assert.deepEqual(ctrl.getState().snapshot, { block: 105, budget: '5000' });
  assert.equal(ctrl.getState().stale, false);

  // 交易前发出的慢读取现在迟到返回，绝不能覆盖确认后的新快照！
  resolveSlowPreTx({ block: 100, budget: '1000' });
  const slowRes = await slowPreTxPromise;
  assert.equal(slowRes.applied, false);
  assert.deepEqual(ctrl.getState().snapshot, { block: 105, budget: '5000' });

  // 场景 B：交易确认后重读失败时，旧缓存必须保持 null（stale=true），绝不恢复交易前陈旧快照
  const failConfirm = await ctrl.onTxConfirmed(
    async () => { throw new Error('RPC timeout'); },
    { reason: '交易已确认' },
  );
  assert.equal(failConfirm.applied, false);
  assert.equal(ctrl.getState().snapshot, null);
  assert.equal(ctrl.getState().stale, true);
  assert.match(ctrl.getState().lastError ?? '', /RPC timeout/);

  // 场景 C：readFlashLoopIndependentSnapshot L054 最低确认块高校验（落后节点被拒，达标节点放行）
  mockHeadNumber = 256;
  await assert.rejects(
    readFlashLoopIndependentSnapshot(makeRpc(), pin, [CURVE_ROUTER_NG_ADDRESS], { minBlockNumber: 300 }),
    /落后于交易确认区块 #300/,
  );
  mockHeadNumber = 305;
  const freshPostTxSnap = await readFlashLoopIndependentSnapshot(makeRpc(), pin, [CURVE_ROUTER_NG_ADDRESS], { minBlockNumber: 300 });
  assert.equal(freshPostTxSnap.blockNumber, 305);
  assert.equal(freshPostTxSnap.routerAllowed[CURVE_ROUTER_NG_ADDRESS.toLowerCase()], true);
});

test('Apyx v0.206.0 R3 独立审查整改回归：低底线复位/L054块高水位锁块/只读RPC切换失效/Pendle redeemSyToToken/P3防护', async () => {
  const sampleCode = '0x600560005260206000f3';
  const adapterCode = '0x600760005260206000f3';
  const ADAPTER_ADDR = '0x4444444444444444444444444444444444444444';
  const MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId;
  const pin: FlashLoopVaultBinding = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: computeRuntimeCodeHash(sampleCode),
    marketId: MARKET_ID,
    adapterAddress: ADAPTER_ADDR,
    adapterCodeHash: computeRuntimeCodeHash(adapterCode),
  };

  // ---- 1) P1 #1：resolveOwnerDeLoopLowFloorAck 杜绝复选框隐藏时残留 true 隐式放行 + 源码复位覆盖 ----
  // 未加载独立快照时复选框可见且允许用户显式勾选
  assert.deepEqual(
    resolveOwnerDeLoopLowFloorAck({ hasIndependentSnapshot: false, belowSafeFloor: null, checked: true }),
    { showCheckbox: true, effectiveAllow: true, shouldReset: false },
  );
  // 加载独立快照后若 minLoanOut >= 90%（belowSafeFloor=false），即使先前 checked=true 也必须隐藏复选框、强制 effectiveAllow=false 并要求复位
  assert.deepEqual(
    resolveOwnerDeLoopLowFloorAck({ hasIndependentSnapshot: true, belowSafeFloor: false, checked: true }),
    { showCheckbox: false, effectiveAllow: false, shouldReset: true },
  );
  // 加载独立快照但尚未填写合法金额（belowSafeFloor=null）时同样隐藏且禁止残留 true
  assert.deepEqual(
    resolveOwnerDeLoopLowFloorAck({ hasIndependentSnapshot: true, belowSafeFloor: null, checked: true }),
    { showCheckbox: false, effectiveAllow: false, shouldReset: true },
  );
  // 加载独立快照且确属 belowSafeFloor=true 时复选框可见，未勾选拒绝、勾选生效
  assert.deepEqual(
    resolveOwnerDeLoopLowFloorAck({ hasIndependentSnapshot: true, belowSafeFloor: true, checked: false }),
    { showCheckbox: true, effectiveAllow: false, shouldReset: false },
  );
  assert.deepEqual(
    resolveOwnerDeLoopLowFloorAck({ hasIndependentSnapshot: true, belowSafeFloor: true, checked: true }),
    { showCheckbox: true, effectiveAllow: true, shouldReset: false },
  );

  // 静态核对 ApyxLoopVaultPanel.tsx：两处「带入全仓」、快照变更、金库/绑定/action/vaultAddress 切换与 exportPreview 均不存在隐式绕过
  const panelSrc = readFileSync(join(process.cwd(), 'web/src/ApyxLoopVaultPanel.tsx'), 'utf8');
  assert.match(panelSrc, /resolveOwnerDeLoopLowFloorAck/);
  assert.equal(
    panelSrc.includes('allowLowOracleFloor || Boolean(preview.verifyOpts?.allowLowOracleFloor)'),
    false,
    'exportPreview 绝不可通过 preview.verifyOpts?.allowLowOracleFloor 沿用旧低底线放行态',
  );
  assert.match(panelSrc, /minConfirmedBlockRef/);
  assert.match(panelSrc, /独立只读 RPC 核验失败，旧快照已作废/);
  assert.match(panelSrc, /if \(res\.superseded\) return;/);

  // ---- 2) P1 #2：readFlashLoopIndependentSnapshot 无 minBlockNumber 时仍强制 eth_getBlockByNumber + vaultHeadIsCurrent + 全链路单块锁块 ----
  const flAbi = new Interface([
    'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,uint256,bool)',
    'function getPositionState() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
    'function isRouterAllowed(address) view returns (bool)',
  ]);
  let mockHeadNumber = 22_000_256;
  let mockHeadTsSec = Math.floor(Date.now() / 1000);
  const observedCalls: { method: string; tag: unknown }[] = [];
  const makeTrackedRpc = (): Eip1193Provider => ({
    async request({ method, params = [] }) {
      const p = params as unknown[];
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        observedCalls.push({ method, tag: p[0] });
        return { number: `0x${mockHeadNumber.toString(16)}`, timestamp: `0x${mockHeadTsSec.toString(16)}` };
      }
      if (method === 'eth_getCode') {
        observedCalls.push({ method, tag: p[1] });
        const addr = String(p[0]).toLowerCase();
        return addr === ADAPTER_ADDR.toLowerCase() ? adapterCode : sampleCode;
      }
      if (method === 'eth_call') {
        observedCalls.push({ method, tag: p[1] });
        const call = p[0] as { data: string };
        const sel = call.data.slice(0, 10).toLowerCase();
        if (sel === flAbi.getFunction('getState')!.selector.toLowerCase()) {
          return flAbi.encodeFunctionResult('getState', [
            OWNER_ADDR, ZERO_ETH_ADDRESS, OP_ADDR, false, APYX_CONTRACTS.morphoBlue, MARKET_ID,
            APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, MORPHO_APY_USDC_LLTV_18,
            102_000_000n, 105_000_000n, 80_000_000n, 6800, 7500, 50_000_000_000n, 25_000_000_000n,
            20_000_000_000n, 2_000_000_000n, 15_000_000_000n, 0n, true,
          ]);
        }
        if (sel === flAbi.getFunction('getPositionState')!.selector.toLowerCase()) {
          return flAbi.encodeFunctionResult('getPositionState', [
            100n * 10n ** 18n, 100_000n, 100n * 10n ** 6n, 1_300_000_000_000_000_000_000_000n,
            6000n, 14_333n, 500n * 10n ** 6n, 0n, 200_000n * 10n ** 6n,
          ]);
        }
        if (sel === flAbi.getFunction('isRouterAllowed')!.selector.toLowerCase()) {
          return flAbi.encodeFunctionResult('isRouterAllowed', [true]);
        }
      }
      throw new Error(`unexpected ${method}`);
    },
  });

  // 不传 minBlockNumber 时依然必须查询 eth_getBlockByNumber('latest', false) 并把所有 eth_getCode / eth_call 锁在同一 hex 块高
  observedCalls.length = 0;
  const pinnedSnap = await readFlashLoopIndependentSnapshot(makeTrackedRpc(), pin, [CURVE_ROUTER_NG_ADDRESS]);
  const expectedTag = `0x${mockHeadNumber.toString(16)}`;
  assert.equal(pinnedSnap.blockNumber, mockHeadNumber);
  assert.ok(observedCalls.some(c => c.method === 'eth_getBlockByNumber' && c.tag === 'latest'));
  const readTags = observedCalls.filter(c => c.method === 'eth_getCode' || c.method === 'eth_call').map(c => c.tag);
  assert.ok(readTags.length >= 5, '应包含 vault getCode、getState、getPositionState、adapter getCode 与 router isRouterAllowed');
  assert.ok(readTags.every(tag => tag === expectedTag), `所有独立快照查询必须锁在同一块高 ${expectedTag}，实得 ${JSON.stringify(readTags)}`);

  // 不传 minBlockNumber 时，节点最新区块时间戳过旧也必须被 vaultHeadIsCurrent 拒收
  mockHeadTsSec = Math.floor(Date.now() / 1000) - 3600;
  await assert.rejects(
    readFlashLoopIndependentSnapshot(makeTrackedRpc(), pin, [CURVE_ROUTER_NG_ADDRESS]),
    /最新区块过旧或超前/,
  );
  mockHeadTsSec = Math.floor(Date.now() / 1000);

  // ---- 3) P1 #2 + P2 #3 + P3 #1/#3：控制器单调块高水位、只读 RPC 切换失败作废、首次挂载不误报 stale、过期报错不覆盖 ----
  const wmCtrl = createIndependentSnapshotController<{ block: number; rpc: string }>();
  // P3 #1：首次挂载（无快照、非加载中、非 stale）调用 invalidate({ onlyIfActive: true }) 不得误报黄色失效胶囊
  wmCtrl.invalidate('初始挂载钱包变更', { onlyIfActive: true });
  assert.equal(wmCtrl.getState().stale, false);
  assert.equal(wmCtrl.getState().epoch, 0);

  // 正常加载 RPC-A 快照后，P2 #3 切换到 RPC-B 失败并调用 invalidate，旧快照必须清空而非残留
  const snapA = await wmCtrl.refresh(async () => ({ block: 22_000_256, rpc: 'rpc-a' }));
  assert.equal(snapA.applied, true);
  assert.equal(wmCtrl.getState().snapshot?.rpc, 'rpc-a');
  wmCtrl.invalidate('独立只读 RPC 核验失败，旧快照已作废');
  assert.equal(wmCtrl.getState().snapshot, null);
  assert.equal(wmCtrl.getState().stale, true);

  // P1 #2：交易在区块 #22000300 确认后，首次自动重读命中滞后节点 #22000299 失败 -> 后续手动 refresh 仍必须透传 minBlockNumber=22000300 拒收滞后节点
  mockHeadNumber = 22_000_299;
  const fetchWithWatermark = async (minBlock: number) => {
    const snap = await readFlashLoopIndependentSnapshot(
      makeTrackedRpc(),
      pin,
      [CURVE_ROUTER_NG_ADDRESS],
      minBlock > 0 ? { minBlockNumber: minBlock } : {},
    );
    return { block: snap.blockNumber ?? 0, rpc: 'wallet' };
  };
  const firstPostTx = await wmCtrl.onTxConfirmed(fetchWithWatermark, {
    reason: 'tx confirmed #22000300',
    minBlockNumber: 22_000_300,
  });
  assert.equal(firstPostTx.applied, false);
  assert.equal(firstPostTx.superseded, false);
  assert.equal(wmCtrl.getState().minBlockNumber, 22_000_300);
  assert.equal(wmCtrl.getState().snapshot, null);

  // 手动重试仍命中 #22000299：水位保留，绝不能把滞后快照写回并标 stale=false
  const retryLagging = await wmCtrl.refresh(fetchWithWatermark);
  assert.equal(retryLagging.applied, false);
  assert.equal(wmCtrl.getState().snapshot, null);
  assert.equal(wmCtrl.getState().stale, true);
  assert.match(wmCtrl.getState().lastError ?? '', /落后于交易确认区块 #22000300/);

  // 节点追上至 #22000300：刷新成功，且水位保持 22000300
  mockHeadNumber = 22_000_300;
  const retryFresh = await wmCtrl.refresh(fetchWithWatermark);
  assert.equal(retryFresh.applied, true);
  assert.equal(wmCtrl.getState().snapshot?.block, 22_000_300);
  assert.equal(wmCtrl.getState().stale, false);

  // 即使已刷新成功，后续命中 #22000299 落后副本依然被水位拦截（不倒退至交易前状态）
  mockHeadNumber = 22_000_299;
  const regressedRetry = await wmCtrl.refresh(fetchWithWatermark);
  assert.equal(regressedRetry.applied, false);
  assert.equal(wmCtrl.getState().stale, true);

  // 切换金库/绑定时 resetWatermark=true 清零水位，允许新金库正常读取
  wmCtrl.invalidate('切换金库', { resetWatermark: true });
  assert.equal(wmCtrl.getState().minBlockNumber, 0);
  assert.equal(wmCtrl.getState().snapshot, null);

  // P3 #3：被更新代次取代的旧 refresh 抛错时必须返回 superseded=true 且不破坏新代次成功快照
  let rejectOld!: (err: Error) => void;
  const oldReq = wmCtrl.refresh(() => new Promise((_, reject) => { rejectOld = reject; }));
  const newReq = await wmCtrl.refresh(async () => ({ block: 22_000_400, rpc: 'fresh' }));
  assert.equal(newReq.applied, true);
  assert.equal(newReq.superseded, false);
  rejectOld(new Error('old slow RPC failure'));
  const oldRes = await oldReq;
  assert.equal(oldRes.applied, false);
  assert.equal(oldRes.superseded, true);
  assert.deepEqual(wmCtrl.getState().snapshot, { block: 22_000_400, rpc: 'fresh' });
  assert.equal(wmCtrl.getState().stale, false);
  assert.equal(wmCtrl.getState().lastError, null);

  // ---- 4) P2 #4：Pendle V4 redeemSyToToken 严格校验 SY 非零 / netSyIn > 0 / SY === collateralToken，且省略参考代币时不虚报「起止代币一致」 ----
  const pdRedeemIface = new Interface([
    'function redeemSyToToken(address receiver, address SY, uint256 netSyIn, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  ]);
  const OFFICIAL_PENDLE_SWAP = [...PENDLE_OFFICIAL_SWAP_ADDRESSES][0]!;
  const WRONG_SY = '0x5555555555555555555555555555555555555555';
  const makeRedeemSy = (sy: string, netSyIn: bigint, tokenOut: string) =>
    pdRedeemIface.encodeFunctionData('redeemSyToToken', [
      VAULT_ADDR,
      sy,
      netSyIn,
      [tokenOut, 120n * 10n ** 6n, tokenOut, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
    ]);

  // 拒绝 SY=0x0
  const zeroSyRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: makeRedeemSy(ZERO_ETH_ADDRESS, 100n * 10n ** 18n, APYX_CONTRACTS.usdc),
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(zeroSyRes.ok, false);
  if (!zeroSyRes.ok) assert.match(zeroSyRes.error, /SY 地址为零地址/);

  // 拒绝 netSyIn=0
  const zeroNetSyRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: makeRedeemSy(APYX_CONTRACTS.apyUsd, 0n, APYX_CONTRACTS.usdc),
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(zeroNetSyRes.ok, false);
  if (!zeroNetSyRes.ok) assert.match(zeroNetSyRes.error, /netSyIn 须严格大于 0/);

  // 拒绝 SY 与 collateralToken 不匹配
  const mismatchSyRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: makeRedeemSy(WRONG_SY, 100n * 10n ** 18n, APYX_CONTRACTS.usdc),
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(mismatchSyRes.ok, false);
  if (!mismatchSyRes.ok) assert.match(mismatchSyRes.error, /SY\(tokenIn\).*不一致/);

  // SY === collateralToken 且 tokenOut === loanToken 时放行，并诚实标注「起止代币一致」
  const matchedSyRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: makeRedeemSy(APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.usdc),
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(matchedSyRes.ok, true);
  if (matchedSyRes.ok) {
    assert.equal(matchedSyRes.decoded.tokenIn, APYX_CONTRACTS.apyUsd.toLowerCase());
    assert.equal(matchedSyRes.decoded.tokenOut, APYX_CONTRACTS.usdc.toLowerCase());
    assert.ok(matchedSyRes.decoded.provenChecks.includes('起止代币一致'));
    assert.match(matchedSyRes.decoded.summary, /起止代币/);
  }

  // 省略 collateralToken / loanToken 时绝不能虚报「起止代币一致」
  const omittedTokensRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: makeRedeemSy(WRONG_SY, 100n * 10n ** 18n, APYX_CONTRACTS.usdc),
    vaultAddress: VAULT_ADDR,
  });
  assert.equal(omittedTokensRes.ok, true);
  if (omittedTokensRes.ok) {
    assert.equal(omittedTokensRes.decoded.provenChecks.includes('起止代币一致'), false);
    assert.equal(omittedTokensRes.decoded.summary.includes('起止代币'), false);
    assert.ok(omittedTokensRes.decoded.unprovenAspects.some(s => /未核对输入代币与输出代币/.test(s)));
  }

  // ---- 5) P3 #2：parseGuardPrice1e8 面对极大 referencePrice 溢出至 Infinity 时返回结构化错误而非抛 RangeError ----
  const overflowRefRes = validateFlashLoopGuardDraft(
    { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: '1.05', minSellPrice: '1.10', emergencyMinSellPrice: '0.80' },
    MORPHO_APY_USDC_LLTV_18,
    6,
    { referencePrice: 1e308 },
  );
  assert.equal(overflowRefRes.ok, false);
  if (!overflowRefRes.ok) assert.match(overflowRefRes.error, /数值溢出/);
});
