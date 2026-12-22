import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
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
import { buildClosePreviewKey, matchesClosePreview, type ClosePreviewIntent } from '../web/src/ApyxFlashLoopClosePreview.ts';
import { APYX_TABS, apyxHref } from '../web/src/apyx-exec-form.ts';
import {
  buildFlashLoopRejectAddresses,
  clearFlashLoopBinding,
  FLASH_LOOP_BINDING_STORAGE_KEY,
  flBackendConflictReason,
  flBindingMatchesWallet,
  flBoundFundingBlocker,
  flBrowserLiveStartBlocker,
  flPendingOwnerConflictReason,
  flVaultIntentBlocker,
  hasPinnedPoolSwapAdapter,
  normalizeOfflineFlashState,
  readFlashLoopBinding,
  saveFlashLoopBinding,
  subscribeFlashLoopBinding,
  type FlashLoopVaultBinding,
} from '../web/src/apyx-flash-loop-binding.ts';
import {
  applyFlashLoopDiscountLadderPresetToDraft,
  applyFlashLoopMarketPresetToDraft,
  applyFlashLoopMarketSwitchToDraft,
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
  createNextLadderRungDraft,
  CURVE_ROUTER_NG_ADDRESS,
  DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  defaultFlashLoopGuardDraftForMarket,
  evaluateOwnerDeLoopOracleFloor,
  FLASH_LOOP_DISCOUNT_LADDER_PRESETS,
  FLASH_LOOP_GUARD_UI_BOUNDS,
  FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS,
  recommendFlashLoopGuardDraft,
  FLASH_LOOP_OWNER_ACTIONS,
  flashLoopAdvancedDraftError,
  flashLoopConfigToDraft,
  flashLoopDeLoopBlocker,
  flashLoopDeLoopConfirmText,
  flashLoopEmergencyPauseConfirmText,
  flashLoopGuardSummary,
  flashLoopLiveStartBlocker,
  flashLoopLiveStartConfirmText,
  flashLoopLiveTestCloseBlocker,
  flashLoopLiveTestCloseConfirmText,
  flashLoopLiveTestOpenBlocker,
  flashLoopLiveTestOpenConfirmText,
  flashLoopManualTriggerConfirmText,
  flashLoopReadyChecklist,
  flashLoopResetRevertsConfirmText,
  formatFlashLoopCalldataJson,
  formatFlashLoopSmallAmount,
  formatHealthFactor1e4,
  type FlashLoopLiveTestPreview,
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

  type RungDraft = (typeof defaultDraft)['discountLadder'][number];
  const withRung0 = (patch: Partial<RungDraft>, rest: Partial<typeof defaultDraft> = {}) => ({
    ...defaultDraft,
    ...rest,
    discountLadder: [{ ...defaultDraft.discountLadder[0]!, ...patch }],
  });
  assert.deepEqual(defaultDraft.discountLadder, [{ minDiscountPct: '8', maxDebtSharePct: '100', targetSafeLtvPct: '65', offHoursMaxSafeLtvPct: '58' }]);
  assert.equal('minDiscountPct' in defaultDraft, false);
  assert.equal('targetSafeLtvPct' in defaultDraft, false);
  assert.equal('discountLadderEnabled' in defaultDraft, false);

  // 阶梯是唯一入场配置，至少 1 档
  const emptyLadder = validateFlashLoopConfigDraft({ ...defaultDraft, discountLadder: [] });
  assert.equal(emptyLadder.ok, false);
  if (!emptyLadder.ok) assert.match(emptyLadder.error, /至少须配置 1 个档位/);

  // 边界下限 / 上限拒绝（逐档）
  assert.equal(validateFlashLoopConfigDraft(withRung0({ minDiscountPct: String(FLASH_LOOP_CONFIG_BOUNDS.minDiscountPct.min - 0.1) })).ok, false);
  assert.equal(validateFlashLoopConfigDraft(withRung0({ targetSafeLtvPct: String(FLASH_LOOP_CONFIG_BOUNDS.targetSafeLtvPct.max + 1) })).ok, false);

  // 跨字段：targetExitCrRatioPct 须严格高于 100 - 首档折价
  assert.equal(validateFlashLoopConfigDraft(withRung0({ minDiscountPct: '8' }, { targetExitCrRatioPct: '92' })).ok, false);
  assert.equal(validateFlashLoopConfigDraft(withRung0({ minDiscountPct: '8' }, { targetExitCrRatioPct: '92.01' })).ok, true);
  // 跨字段：emergencyDeLoopLtvPct 须至少高于各档目标 LTV 最大值 + 3
  assert.equal(validateFlashLoopConfigDraft(withRung0({ targetSafeLtvPct: '70' }, { emergencyDeLoopLtvPct: '72.9' })).ok, false);
  assert.equal(validateFlashLoopConfigDraft(withRung0({ targetSafeLtvPct: '70' }, { emergencyDeLoopLtvPct: '73' })).ok, true);
  const twoRungs = {
    ...defaultDraft,
    discountLadder: [
      { minDiscountPct: '8', maxDebtSharePct: '50', targetSafeLtvPct: '60', offHoursMaxSafeLtvPct: '55' },
      { minDiscountPct: '12', maxDebtSharePct: '100', targetSafeLtvPct: '72', offHoursMaxSafeLtvPct: '60' },
    ],
  };
  assert.equal(validateFlashLoopConfigDraft({ ...twoRungs, emergencyDeLoopLtvPct: '74.9' }).ok, false);
  const twoRungsOk = validateFlashLoopConfigDraft({ ...twoRungs, emergencyDeLoopLtvPct: '75' });
  assert.equal(twoRungsOk.ok, true);
  if (twoRungsOk.ok) {
    // 兼容镜像：基础三项等于首档、阶梯开关恒为 true，后端可原样接受
    assert.equal(twoRungsOk.config.discountLadderEnabled, true);
    assert.equal(twoRungsOk.config.minDiscountPct, 8);
    assert.equal(twoRungsOk.config.targetSafeLtvPct, 60);
    assert.equal(twoRungsOk.config.offHoursMaxSafeLtvPct, 55);
    assert.deepEqual(validateFlashLoopConfig(twoRungsOk.config), twoRungsOk.config);
  }
  // 最高档须低于防接飞刀上限
  assert.equal(validateFlashLoopConfigDraft({ ...twoRungs, emergencyDeLoopLtvPct: '75', maxDiscountPct: '12' }).ok, false);

  // 页面不提供 enabled / minMorphoAvailableUsdc / maxMorphoBorrowApyPct 输入框，草稿与提交原样携带已保存值
  const carried = validateFlashLoopConfigDraft(flashLoopConfigToDraft({
    ...DEFAULT_FLASH_LOOP_CONFIG,
    enabled: false,
    minMorphoAvailableUsdc: 250_000,
    maxMorphoBorrowApyPct: 33,
  }));
  assert.equal(carried.ok, true);
  if (carried.ok) {
    assert.equal(carried.config.enabled, false);
    assert.equal(carried.config.minMorphoAvailableUsdc, 250_000);
    assert.equal(carried.config.maxMorphoBorrowApyPct, 33);
  }
  // 旧形态（阶梯关闭）载入草稿时按基础三项合成一档；保存后写成阶梯开启
  const legacyDraft = flashLoopConfigToDraft({
    ...DEFAULT_FLASH_LOOP_CONFIG,
    discountLadderEnabled: false,
    discountLadder: [{ minDiscountPct: 15, maxDebtSharePct: 100, targetSafeLtvPct: 70, offHoursMaxSafeLtvPct: 60 }],
    minDiscountPct: 12,
    targetSafeLtvPct: 60,
    offHoursMaxSafeLtvPct: 50,
  });
  assert.deepEqual(legacyDraft.discountLadder, [{ minDiscountPct: '12', maxDebtSharePct: '100', targetSafeLtvPct: '60', offHoursMaxSafeLtvPct: '50' }]);
  const legacySaved = validateFlashLoopConfigDraft(legacyDraft);
  assert.equal(legacySaved.ok, true);
  if (legacySaved.ok) {
    assert.equal(legacySaved.config.discountLadderEnabled, true);
    assert.deepEqual(legacySaved.config.discountLadder, [{ minDiscountPct: 12, maxDebtSharePct: 100, targetSafeLtvPct: 60, offHoursMaxSafeLtvPct: 50 }]);
  }
  // 高级区字段出错才返回高级区错误（用于自动展开高级参数）
  assert.equal(flashLoopAdvancedDraftError(defaultDraft), null);
  assert.equal(flashLoopAdvancedDraftError({ ...defaultDraft, discountLadder: [] }), null);
  assert.match(flashLoopAdvancedDraftError({ ...defaultDraft, cooldownSec: '5' }) ?? '', /STRC 急跌后暂停开仓/);
  assert.notEqual(flashLoopAdvancedDraftError({ ...defaultDraft, maxSlippageBps: '9999' }), null);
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

  // Phase 1/2 策略配置边界与跨字段校验（含 minCappedCr/hedgeMaxSpreadBps 放宽边界，已移除 exitMaxBorrowApyPct 干扰）
  assert.equal(validateFlashLoopConfigDraft(withRung0({ minDiscountPct: '15' }, { maxDiscountPct: '15' })).ok, false);
  assert.equal(validateFlashLoopConfigDraft(withRung0({ targetSafeLtvPct: '60', offHoursMaxSafeLtvPct: '61' })).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, minCappedCr: '0.09' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, hedgeMaxSpreadBps: '501' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, maxBribeEth: '1.1' }).ok, false);
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, rpcUrlsText: 'http://public.rpc.example.com' }).ok, false);
  const v2CfgOk = validateFlashLoopConfigDraft({
    ...defaultDraft,
    marketKey: 'apyusd-apxusd',
    routerPreference: 'curve_ng',
    maxDiscountPct: '28',
    crDropStepPct: '10',
    minCappedCr: '0.15',
    discountLadder: [{ ...defaultDraft.discountLadder[0]!, offHoursMaxSafeLtvPct: '55' }],
    hedgeMaxSpreadBps: '450',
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
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxBuyPriceMinRaw, 10_000_000n);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxBuyPriceMaxRaw, 500_000_000n);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.minSellPriceMinRaw, 10_000_000n);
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
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: DEFAULT_FLASH_LOOP_GUARD_DRAFT.minSellPrice, emergencyLtvBps: '0' }).ok,
    true,
  );
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: DEFAULT_FLASH_LOOP_GUARD_DRAFT.minSellPrice, emergencyLtvBps: '6799' }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: DEFAULT_FLASH_LOOP_GUARD_DRAFT.minSellPrice, emergencyLtvBps: '6800' }).ok,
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
  assert.match(flashLoopGuardSummary(null), /\$1\.26.*\$1\.28.*\$1\.00/);

  // 实时净值推荐护栏：满足跨边隔离、通过前端校验，极端参考价与缺失值均安全回退
  const recUsdc = recommendFlashLoopGuardDraft(1.3407, 'apyusd-usdc');
  assert.equal(recUsdc.maxBuyPrice, '1.26');
  assert.equal(recUsdc.minSellPrice, '1.28');
  assert.equal(recUsdc.emergencyMinSellPrice, '1.01');
  assert.equal(validateFlashLoopGuardDraft(recUsdc, MORPHO_APY_USDC_LLTV_18, 6, { referencePrice: 1.3407 }).ok, true);

  const recApx = recommendFlashLoopGuardDraft(1.4713, 'apyusd-apxusd');
  assert.equal(recApx.maxBuyPrice, '1.43');
  assert.equal(recApx.minSellPrice, '1.44');
  assert.equal(recApx.emergencyMinSellPrice, '1.15');
  assert.equal(validateFlashLoopGuardDraft(recApx, MORPHO_APY_USDC_LLTV_18, 18, { referencePrice: 1.4713 }).ok, true);

  for (const edgeRef of [0.084, 0.21, 4.99, null, Number.NaN, -1]) {
    const rec = recommendFlashLoopGuardDraft(edgeRef, 'apyusd-usdc');
    assert.ok(Number(rec.minSellPrice) > Number(rec.maxBuyPrice));
    assert.ok(Number(rec.emergencyMinSellPrice) <= Number(rec.maxBuyPrice));
    assert.equal(
      validateFlashLoopGuardDraft(rec, MORPHO_APY_USDC_LLTV_18, 6, edgeRef && edgeRef > 0 ? { referencePrice: edgeRef } : {}).ok,
      true,
    );
  }
  assert.deepEqual(recommendFlashLoopGuardDraft(null, 'apyusd-apxusd'), defaultFlashLoopGuardDraftForMarket('apyusd-apxusd'));

  // 关闭独立紧急低卖价（emergencyLtvBps = '0' 或 < maxLtvBps + 200）时，推荐护栏保持 emergencyMinSellPrice === minSellPrice 并通过校验
  const disabledEmgBase = { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: '1.28', emergencyLtvBps: '0' };
  const recDisabledEmg = recommendFlashLoopGuardDraft(1.3407, 'apyusd-usdc', disabledEmgBase);
  assert.equal(recDisabledEmg.emergencyMinSellPrice, recDisabledEmg.minSellPrice);
  assert.equal(recDisabledEmg.emergencyLtvBps, '0');
  assert.equal(validateFlashLoopGuardDraft(recDisabledEmg, MORPHO_APY_USDC_LLTV_18, 6, { referencePrice: 1.3407 }).ok, true);
  const recDisabledEmgFallback = recommendFlashLoopGuardDraft(null, 'apyusd-usdc', disabledEmgBase);
  assert.equal(recDisabledEmgFallback.emergencyMinSellPrice, recDisabledEmgFallback.minSellPrice);
  assert.equal(validateFlashLoopGuardDraft(recDisabledEmgFallback, MORPHO_APY_USDC_LLTV_18, 6).ok, true);

  // 低 CR (< 0.20) 放宽校验下限至 $0.10：手动填写 $0.10–$0.19 与实时净值推荐均不得被 $0.20 误卡或向上夹高
  assert.equal(
    validateFlashLoopGuardDraft(
      { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: '0.12', minSellPrice: '0.15', emergencyMinSellPrice: '0.10' },
      MORPHO_APY_USDC_LLTV_18,
      6,
      { referencePrice: 0.174 },
    ).ok,
    true,
  );
  assert.equal(
    validateFlashLoopGuardDraft(
      { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: '0.09', minSellPrice: '0.15', emergencyMinSellPrice: '0.10' },
      MORPHO_APY_USDC_LLTV_18,
      6,
    ).ok,
    false,
  );
  const recLowCr = recommendFlashLoopGuardDraft(0.174, 'apyusd-usdc');
  assert.equal(recLowCr.maxBuyPrice, '0.16');
  assert.equal(recLowCr.minSellPrice, '0.18');
  assert.equal(recLowCr.emergencyMinSellPrice, '0.13');
  assert.equal(validateFlashLoopGuardDraft(recLowCr, MORPHO_APY_USDC_LLTV_18, 6, { referencePrice: 0.174 }).ok, true);

  // R3 静态防线：ApyxFlashLoopTab 的市场切换与「应用当前市场推荐」均走 mutateDraft（遵守 L089 editSeqRef 乐观锁）
  const flTabSrc = readFileSync(join(process.cwd(), 'web/src/ApyxFlashLoopTab.tsx'), 'utf8');
  assert.match(flTabSrc, /mutateDraft\(prev => applyFlashLoopMarketPresetToDraft\(prev\)\)/);
  assert.match(flTabSrc, /mutateDraft\(prev => applyFlashLoopMarketSwitchToDraft\(prev, nextMarket\)\)/);

  // 市场切换自动联动未改动默认值，保留用户自定义字段；前端表单按市场校验折价下限
  const baseDraft = flashLoopConfigToDraft(DEFAULT_FLASH_LOOP_CONFIG);
  const switchedToApx = applyFlashLoopMarketSwitchToDraft(baseDraft, 'apyusd-apxusd');
  const rung0 = (draft: typeof baseDraft, minDiscountPct: string) => ({
    ...draft,
    discountLadder: [{ ...draft.discountLadder[0]!, minDiscountPct }, ...draft.discountLadder.slice(1)],
  });
  assert.equal(switchedToApx.marketKey, 'apyusd-apxusd');
  assert.deepEqual(switchedToApx.discountLadder, [{ minDiscountPct: '3.5', maxDebtSharePct: '100', targetSafeLtvPct: '65', offHoursMaxSafeLtvPct: '58' }]);
  assert.equal(switchedToApx.targetExitCrRatioPct, '98.5');
  assert.equal(switchedToApx.enableBinanceHedge, false);
  assert.equal(validateFlashLoopConfigDraft(switchedToApx).ok, true);
  assert.equal(validateFlashLoopConfigDraft(rung0(switchedToApx, '2.9')).ok, false);
  assert.equal(validateFlashLoopConfigDraft(rung0(baseDraft, '3.5')).ok, false);
  // 切回原市场时未自定义的阶梯同步回该市场默认
  assert.deepEqual(applyFlashLoopMarketSwitchToDraft(switchedToApx, 'apyusd-usdc').discountLadder, baseDraft.discountLadder);

  // 自定义阶梯：切换市场与「应用当前市场推荐」都不覆盖
  const customDraft = rung0(baseDraft, '11');
  const switchedCustom = applyFlashLoopMarketSwitchToDraft(customDraft, 'apyusd-apxusd');
  assert.equal(switchedCustom.discountLadder[0]!.minDiscountPct, '11');
  assert.equal(switchedCustom.targetExitCrRatioPct, '98.5');
  assert.equal(applyFlashLoopMarketPresetToDraft(switchedCustom).discountLadder[0]!.minDiscountPct, '11');

  // 多档预设仅点击填入；未改动的预设随市场切换同步为目标市场的预设
  const usdcPreset = applyFlashLoopDiscountLadderPresetToDraft(baseDraft);
  assert.equal(usdcPreset.discountLadder.length, FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc'].length);
  assert.equal(usdcPreset.discountLadder[0]!.minDiscountPct, String(FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc'][0]!.minDiscountPct));
  const apxPresetDraft = applyFlashLoopMarketSwitchToDraft(usdcPreset, 'apyusd-apxusd');
  assert.equal(apxPresetDraft.discountLadder[0]!.minDiscountPct, String(FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-apxusd'][0]!.minDiscountPct));
  // 未切市场但阶梯仍是另一市场的默认时，「应用当前市场推荐」同步为当前市场默认
  const staleMarket = { ...baseDraft, marketKey: 'apyusd-apxusd' as const };
  assert.equal(applyFlashLoopMarketPresetToDraft(staleMarket).discountLadder[0]!.minDiscountPct, '3.5');

  // 页面静态防线：阶梯卡片始终显示、最后一档不可删；基础三项、阶梯开关、enabled 与两项门禁输入框已移除；高级参数受控折叠
  assert.match(flTabSrc, /discountLadder\.length <= 1/);
  assert.doesNotMatch(flTabSrc, /draftField\('minDiscountPct'/);
  assert.doesNotMatch(flTabSrc, /draftField\('targetSafeLtvPct'/);
  assert.doesNotMatch(flTabSrc, /draftField\('offHoursMaxSafeLtvPct'/);
  assert.doesNotMatch(flTabSrc, /draftField\('minMorphoAvailableUsdc'/);
  assert.doesNotMatch(flTabSrc, /draftField\('maxMorphoBorrowApyPct'/);
  assert.doesNotMatch(flTabSrc, /discountLadderEnabled/);
  assert.doesNotMatch(flTabSrc, /draftState\.draft\.enabled\b/);
  assert.match(flTabSrc, /open=\{advOpen\}/);
  assert.match(flTabSrc, /if \(advancedDraftError\) setAdvOpen\(true\)/);
  assert.match(flTabSrc, /STRC 急跌后暂停开仓/);
});

test('防周末陈旧 CR 杠杆与健康因子预览与后端 computeRealAnchorLtvCapBps 精确一致', () => {
  // 周末 STRC 走弱：cappedCr 停在 0.96，liveEstimatedCr 跌至 0.84
  const weekend = previewFlashLoopLeverage({
    equityUsdc: 2_000,
    discountLadder: [{ minDiscountPct: 8, maxDebtSharePct: 100, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 }],
    vaultMaxLtvBps: 6_800,
    cappedCr: 0.96,
    liveEstimatedCr: 0.84,
    spotApyPriceUsdc: 1.15,
    oraclePriceUsdc: 1.40,
    morphoAvailableUsdc: 500_000,
    morphoLiquidityBufferPct: 85,
    currentDebtUsdc: 0,
    maxTotalDebtUsdc: 50_000,
  });
  assert.equal(weekend.valid, true);
  assert.equal(weekend.weekendClamped, true);
  assert.equal(weekend.targetOracleLtvCapBps, computeRealAnchorLtvCapBps(6_500, 0.96, 0.84, 6_800));
  assert.ok(weekend.estOracleHf !== null && weekend.estRealAnchorHf !== null);
  assert.ok(weekend.estRealAnchorHf! < weekend.estOracleHf!, '周一补跌后真实锚 HF 应低于陈旧预言机 HF');
  assert.ok(weekend.estRealAnchorHf! > 1.25, '钳制后周一开盘补跌仍应保持充裕安全边际');

  // Morpho 可借额不再设最低准入：缓冲后可借额小于规划量时按可借额缩量，为零时不开杠杆
  const smallPoolInput = {
    equityUsdc: 2_000,
    discountLadder: [{ minDiscountPct: 8, maxDebtSharePct: 100, targetSafeLtvPct: 65, offHoursMaxSafeLtvPct: 58 }],
    vaultMaxLtvBps: 6_800,
    cappedCr: 0.90,
    liveEstimatedCr: 0.90,
    spotApyPriceUsdc: 1.20,
    oraclePriceUsdc: 1.32,
    morphoAvailableUsdc: 3_000,
    morphoLiquidityBufferPct: 85,
  };
  const smallPool = previewFlashLoopLeverage(smallPoolInput);
  assert.equal(smallPool.valid, true);
  assert.equal(smallPool.cappedBy, 'morpho_liquidity');
  assert.equal(smallPool.estFlashUsdc, 2_550);
  const dryMorpho = previewFlashLoopLeverage({ ...smallPoolInput, morphoAvailableUsdc: 0 });
  assert.equal(dryMorpho.cappedBy, 'morpho_liquidity');
  assert.equal(dryMorpho.estFlashUsdc, 0);

  // 折价未到首档时按首档预览（与手动开仓一致），命中档位为空
  const belowFirst = previewFlashLoopLeverage({
    ...smallPoolInput,
    morphoAvailableUsdc: 1_000_000,
    currentDiscountPct: 5,
  });
  assert.equal(belowFirst.activeLadderRungIndex, null);
  assert.equal(belowFirst.targetOracleLtvCapBps, 6_500);
  assert.match(belowFirst.note, /未达首档 8%/);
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
      [0, 1, 1, 10, 2],
      [0, 1, 1, 10, 2],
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

  const validEscCloseData = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [
      [0, 1, 1, 10, 2],
      [0, 1, 1, 10, 2],
    ],
    amountIn: 100n * 10n ** 18n,
    minDy: 110n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  const qEsc = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: validEscCloseData,
    deadlineBlock: '25000200',
    currentBorrowShares: '0',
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
  // Morpho 借款利率与可借流动性不再作为启动门禁（由求解器按交易后利率与可借额决定规模）
  assert.equal(
    flashLoopLiveStartBlocker(makeReadyState({
      morpho: { ...ready.morpho, borrowApy: 0.45, availableUsdc: 1_000 },
    }), null),
    null,
  );
  // 本金只要不低于单笔下限即可启动，不足单笔本金时由引擎按余额缩量
  const lowBal = makeReadyState();
  lowBal.wallet.onchain!.positionState!.loanBalance = '150000000';
  assert.equal(flashLoopLiveStartBlocker(lowBal, null), null);
  assert.equal(flashLoopReadyChecklist(lowBal).steps[1]!.done, true);
  lowBal.wallet.onchain!.positionState!.loanBalance = '99999999';
  assert.match(flashLoopLiveStartBlocker(lowBal, null) ?? '', /低于单笔自有本金下限 100 USDC/);
  assert.equal(flashLoopReadyChecklist(lowBal).steps[1]!.done, false);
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

  // 严格 CSP 与零泄露静态门禁：所有循环贷前端文件（含 web/src/apyx-loop/** 子模块）零内联 style=、零 <script、零 <img、零旧合约名
  const apyxLoopPanelFiles = [
    'web/src/ApyxLoopVaultPanel.tsx',
    ...globSync('web/src/apyx-loop/*.{ts,tsx}', { cwd: process.cwd() }).map(f => f.replaceAll('\\', '/')).sort(),
  ];
  assert.ok(apyxLoopPanelFiles.length >= 8, 'ApyxLoopVaultPanel 拆分后须覆盖入口与全部 web/src/apyx-loop 子模块');
  for (const rel of [
    'web/src/ApyxFlashLoopTab.tsx',
    ...apyxLoopPanelFiles,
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

  // DomainTradeRecovery 经 shared/pending-trade-labels.ts 登记全部 10 项 fl-* 编号写操作（含 fl-live-test-open 与 fl-reset-reverts，已移除 fl-vault-deploy）
  const labelsRaw = readFileSync(join(process.cwd(), 'web/src/shared/pending-trade-labels.ts'), 'utf8');
  const recoveryRaw = readFileSync(join(process.cwd(), 'web/src/DomainTradeRecovery.tsx'), 'utf8');
  for (const op of [
    'fl-config', 'fl-start', 'fl-pause', 'fl-stop', 'fl-trigger',
    'fl-live-test-open', 'fl-deloop', 'fl-emergency-pause', 'fl-dismiss', 'fl-reset-reverts',
  ]) {
    assert.ok(labelsRaw.includes(`'${op}'`), `pending-trade-labels 应登记 ${op}`);
  }
  assert.equal(labelsRaw.includes("'fl-vault-deploy'"), false);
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

  // 1) P0-1 & P1-19: ParaSwap V6.2 / Pendle V4 / Curve Router NG / PoolSwapAdapter 白名单收敛与收款人/零分账强校验
  const psIface = new Interface([
    'function swapExactAmountIn(address executor, (address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
    'function swapExactAmountInOnCurveV2((uint256 curveData, uint256 i, uint256 j, address poolAddress, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV2Data, uint256 partnerAndFee, bytes permit)',
  ]);
  const psUnknownExec = psIface.encodeFunctionData('swapExactAmountIn', [
    '0x1234567890123456789012345678901234567890',
    [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 100n * 10n ** 6n, 101n * 10n ** 6n, '0x' + '00'.repeat(32), VAULT_ADDR],
    0n,
    '0x',
    '0x1234',
  ]);
  const psUnknownRes = inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.paraswapV62, routerData: psUnknownExec, vaultAddress: VAULT_ADDR });
  assert.equal(psUnknownRes.ok, false, 'P1-19：ParaSwap swapExactAmountIn 未知 executor 必须默认 fail-closed 拒签');
  if (!psUnknownRes.ok) assert.match(psUnknownRes.error, /不在主网白名单|executor/);

  const psGood = psIface.encodeFunctionData('swapExactAmountInOnCurveV2', [
    [0n, 0n, 1n, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, 100n * 10n ** 18n, 100n * 10n ** 18n, 101n * 10n ** 18n, '0x' + '00'.repeat(32), VAULT_ADDR],
    0n,
    '0x',
  ]);
  const psOk = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.paraswapV62,
    routerData: psGood,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.apxUsd,
    expectedAmountInRaw: 100n * 10n ** 18n,
    expectedMinOutRaw: 100n * 10n ** 18n,
  });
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
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  const curveSteal = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    receiver: ATTACKER,
  });
  assert.equal(inspectOwnerDeLoopRouterData({ router: CURVE_ROUTER_NG_ADDRESS, routerData: curveGood, vaultAddress: VAULT_ADDR }).ok, true);
  assert.equal(inspectOwnerDeLoopRouterData({ router: CURVE_ROUTER_NG_ADDRESS, routerData: curveSteal, vaultAddress: VAULT_ADDR }).ok, false);

  const adapterSwap = encodePoolSwapAdapterSwapCall({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 100n * 10n ** 18n,
    minAmountOut: 120n * 10n ** 6n,
    steps: [
      { kind: 1, pool: APYX_CONTRACTS.curveApyApx, tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.apxUsd, i: 0, j: 1, minOut: 0n },
      { kind: 1, pool: APYX_CONTRACTS.curveApxUsdc, tokenIn: APYX_CONTRACTS.apxUsd, tokenOut: APYX_CONTRACTS.usdc, i: 0, j: 1, minOut: 0n },
    ],
  });
  const adapterSplit = encodePoolSwapAdapterSplitCall({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 100n * 10n ** 18n,
    minAmountOut: 120n * 10n ** 6n,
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
    discountLadder: [{ minDiscountPct: 3.5, maxDebtSharePct: 100, targetSafeLtvPct: 60, offHoursMaxSafeLtvPct: 58 }],
    vaultMaxLtvBps: 6800,
    cappedCr: 1.0,
    liveEstimatedCr: 1.0,
    spotApyPriceUsdc: 1.0,
    oraclePriceUsdc: 1.05,
    morphoAvailableUsdc: 200_000,
    morphoLiquidityBufferPct: 20,
    currentDebtUsdc: rawLoanToNumber(10_000n * 10n ** 18n, 18),
    maxTotalDebtUsdc: 50_000,
  });
  assert.equal(apxLevPrev.valid, true);
  assert.ok(apxLevPrev.estFlashUsdc > 0, '18d 市场 10,000 apxUSD 负债不得被误按 1e6 放大导致 estFlashUsdc 钳制为 0');

  // R2 P3 & P1-19：Pendle V4 swapTokenToTokenViaSy 非白名单 SY 默认拒签，白名单 SY 解码摘要展示 SY 地址
  const pdViaSyIface = new Interface([
    'function swapTokenToTokenViaSy(address receiver, address SY, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  ]);
  const UNKNOWN_SY_ADDR = '0x5555555555555555555555555555555555555555';
  const pdViaUnknownSy = pdViaSyIface.encodeFunctionData('swapTokenToTokenViaSy', [
    VAULT_ADDR,
    UNKNOWN_SY_ADDR,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 100n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  assert.equal(
    inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdViaUnknownSy, vaultAddress: VAULT_ADDR }).ok,
    false,
  );
  const pdViaSy = pdViaSyIface.encodeFunctionData('swapTokenToTokenViaSy', [
    VAULT_ADDR,
    APYX_CONTRACTS.apyUsd,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 100n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  const pdViaSyRes = inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdViaSy, vaultAddress: VAULT_ADDR });
  assert.equal(pdViaSyRes.ok, true);
  if (pdViaSyRes.ok) {
    assert.ok(pdViaSyRes.decoded.summary.includes(`SY=${APYX_CONTRACTS.apyUsd.toLowerCase().slice(0, 6)}…${APYX_CONTRACTS.apyUsd.toLowerCase().slice(-4)}`));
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

  // P1-19：ParaSwap V6.2 swapExactAmountIn（未白名单 executor）、CurveV1 与 UniswapV3 一律默认 fail-closed 拒签
  const psOpaqueIface = new Interface([
    'function swapExactAmountIn(address executor, (address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
    'function swapExactAmountInOnCurveV1((uint256 curveData, uint256 curveAssets, address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) curveV1Data, uint256 partnerAndFee, bytes permit)',
    'function swapExactAmountInOnUniswapV3((address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary, bytes pools) uniData, uint256 partnerAndFee, bytes permit)',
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
  assert.equal(psOpaqueRes.ok, false, '未知 executor 须默认拒签');
  const psCurveV1 = psOpaqueIface.encodeFunctionData('swapExactAmountInOnCurveV1', [
    [0n, 0n, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 120n * 10n ** 6n, 125n * 10n ** 6n, '0x' + '00'.repeat(32), VAULT_ADDR],
    0n,
    '0x',
  ]);
  assert.equal(
    inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.paraswapV62, routerData: psCurveV1, vaultAddress: VAULT_ADDR }).ok,
    false,
    'CurveV1 未解码目标池须默认拒签',
  );
  const psUniV3 = psOpaqueIface.encodeFunctionData('swapExactAmountInOnUniswapV3', [
    [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 120n * 10n ** 6n, 125n * 10n ** 6n, '0x' + '00'.repeat(32), VAULT_ADDR, '0x1234'],
    0n,
    '0x',
  ]);
  assert.equal(
    inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.paraswapV62, routerData: psUniV3, vaultAddress: VAULT_ADDR }).ok,
    false,
    'UniswapV3 未核验目标池白名单须默认拒签',
  );

  // Pendle V4 swapTokenToTokenViaSy：未白名单 SY 默认拒签；白名单 SY 且 tokenMintSy/tokenRedeemSy 合规放行并诚实标明已证/未证
  const pdViaSyIface = new Interface([
    'function swapTokenToTokenViaSy(address receiver, address SY, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  ]);
  const OFFICIAL_PENDLE_SWAP = [...PENDLE_OFFICIAL_SWAP_ADDRESSES][0]!;
  const pdUnknownSy = pdViaSyIface.encodeFunctionData('swapTokenToTokenViaSy', [
    VAULT_ADDR,
    SY_ADDR,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 120n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  assert.equal(
    inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdUnknownSy, vaultAddress: VAULT_ADDR }).ok,
    false,
    '未白名单 SY 必须默认拒签',
  );
  const pdBadMintSy = pdViaSyIface.encodeFunctionData('swapTokenToTokenViaSy', [
    VAULT_ADDR,
    APYX_CONTRACTS.apyUsd,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apxUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 120n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  assert.equal(
    inspectOwnerDeLoopRouterData({ router: FLASH_LOOP_CONTRACTS.pendleV4, routerData: pdBadMintSy, vaultAddress: VAULT_ADDR }).ok,
    false,
    'tokenMintSy !== tokenIn 必须拦截',
  );
  const pdViaKnownSy = pdViaSyIface.encodeFunctionData('swapTokenToTokenViaSy', [
    VAULT_ADDR,
    APYX_CONTRACTS.apyUsd,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 120n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  const pdRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: pdViaKnownSy,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
    expectedAmountInRaw: 100n * 10n ** 18n,
    expectedMinOutRaw: 120n * 10n ** 6n,
  });
  assert.equal(pdRes.ok, true);
  if (pdRes.ok) {
    assert.equal(pdRes.decoded.intermediateHopsVerified, false);
    assert.equal(pdRes.decoded.zeroFeeSplitProven, false);
    assert.deepEqual(pdRes.decoded.unknownPools, []);
    assert.equal(pdRes.decoded.summary.includes('分账/费率=0'), false, 'Pendle V4 未证明内部路由与费率，绝不能显示「分账/费率=0」');
    assert.match(pdRes.decoded.summary, /已证：/);
    assert.match(pdRes.decoded.summary, /未证：/);
  }
  const encodedPendleDeLoop = encodeFlashLoopVaultIntent({
    action: 'ownerDeLoop',
    vaultAddress: VAULT_ADDR,
    repayShares: '100000',
    withdrawCollateral: (100n * 10n ** 18n).toString(),
    minLoanOut: (120n * 10n ** 6n).toString(),
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: pdViaKnownSy,
    deadlineBlock: '25000200',
  });
  assert.ok(encodedPendleDeLoop.warnings.some(w => /尚未证明全部中间跳/.test(w)));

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
  for (const badBuy of ['102000000', '102', '9500', '10.2', '5.01', '0.09', '0.01', '0.00000001']) {
    const res = validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: badBuy, allowOperatorDeLoop: false });
    assert.equal(res.ok, false, `maxBuyPrice=${badBuy} 须因单位/范围非法被拦截`);
    if (!res.ok) assert.match(res.error, /合理单价|小数单价/);
  }
  for (const badSell of ['105000000', '105', '10.5', '0.09', '0.0001']) {
    const res = validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, minSellPrice: badSell, allowOperatorDeLoop: false });
    assert.equal(res.ok, false, `minSellPrice=${badSell} 须因单位/范围非法被拦截`);
  }
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, maxBuyPrice: '0.19', minSellPrice: '0.20', emergencyMinSellPrice: '0.15', allowOperatorDeLoop: false }).ok,
    true,
    '$0.19 常规买价下限已放宽至 $0.10，应放行',
  );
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

  // 静态核对 ApyxLoopVaultPanel 及其 web/src/apyx-loop/** 子模块：两处「带入全仓」、快照变更、金库/绑定/action/vaultAddress 切换与 exportPreview 均不存在隐式绕过
  const panelFiles = [
    'web/src/ApyxLoopVaultPanel.tsx',
    ...globSync('web/src/apyx-loop/*.{ts,tsx}', { cwd: process.cwd() }).map(f => f.replaceAll('\\', '/')).sort(),
  ];
  const panelSrc = panelFiles.map(rel => readFileSync(join(process.cwd(), rel), 'utf8')).join('\n');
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

  // ---- 4) P1-19：Pendle V4 redeemSyToToken 已移出白名单一律拒签；swapTokenToToken 省略参考代币时不虚报「起止代币一致」 ----
  const pdRedeemIface = new Interface([
    'function redeemSyToToken(address receiver, address SY, uint256 netSyIn, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
    'function swapTokenToToken(address receiver, uint256 minTokenOut, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  ]);
  const OFFICIAL_PENDLE_SWAP = [...PENDLE_OFFICIAL_SWAP_ADDRESSES][0]!;
  const redeemSyCall = pdRedeemIface.encodeFunctionData('redeemSyToToken', [
    VAULT_ADDR,
    APYX_CONTRACTS.apyUsd,
    100n * 10n ** 18n,
    [APYX_CONTRACTS.usdc, 120n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  const redeemRejected = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: redeemSyCall,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(redeemRejected.ok, false, 'P1-19：redeemSyToToken 已被移出 PENDLE_V4_IFACE，必须一律拒签');
  if (!redeemRejected.ok) assert.match(redeemRejected.error, /非白名单选择器|redeemSyToToken/);

  const pdDirectSwap = pdRedeemIface.encodeFunctionData('swapTokenToToken', [
    VAULT_ADDR,
    120n * 10n ** 6n,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 120n * 10n ** 6n, APYX_CONTRACTS.usdc, OFFICIAL_PENDLE_SWAP, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  const matchedDirectRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: pdDirectSwap,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
  });
  assert.equal(matchedDirectRes.ok, true);
  if (matchedDirectRes.ok) {
    assert.equal(matchedDirectRes.decoded.tokenIn, APYX_CONTRACTS.apyUsd.toLowerCase());
    assert.equal(matchedDirectRes.decoded.tokenOut, APYX_CONTRACTS.usdc.toLowerCase());
    assert.ok(matchedDirectRes.decoded.provenChecks.includes('起止代币一致'));
    assert.match(matchedDirectRes.decoded.summary, /起止代币/);
  }
  const omittedTokensRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: pdDirectSwap,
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

test('轨道 D 审查回归（P1-18/19/20 + P2-1/2/3/4 + P3）：循环贷应急冲突模式、路由金额/CurveNG校验、快照水印、CAS 与表单精度对齐', async () => {
  const sampleCode = '0x600560005260206000f3';
  const MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId;
  const pin: FlashLoopVaultBinding = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: computeRuntimeCodeHash(sampleCode),
    marketId: MARKET_ID,
  };

  // ---- 1) P1-18：flBackendConflictReason 与 offlineEmergency 严格隔离正向操作 ----
  const ready = makeReadyState();
  const alignedWallet: FlashLoopStateView['wallet'] = {
    ...ready.wallet,
    expectedCodeHash: pin.expectedCodeHash,
    onchain: {
      ...ready.wallet.onchain!,
      expectedCodeHash: pin.expectedCodeHash,
    },
  };
  assert.equal(flBackendConflictReason(alignedWallet, pin), null);
  assert.ok(flBackendConflictReason({ ...alignedWallet, configured: false }, pin));
  assert.ok(flBackendConflictReason({ ...alignedWallet, vaultAddress: NEW_OWNER_ADDR }, pin));
  assert.ok(flBackendConflictReason({ ...alignedWallet, onchain: { ...alignedWallet.onchain!, codeVerified: false } }, pin));
  assert.ok(flBackendConflictReason({ ...alignedWallet, onchain: { ...alignedWallet.onchain!, marketMatches: false } }, pin));
  assert.ok(flBackendConflictReason({ ...alignedWallet, onchain: { ...alignedWallet.onchain!, stateReadUnauthorized: true } }, pin));

  const tamperedWallet: FlashLoopStateView['wallet'] = {
    ...alignedWallet,
    vaultAddress: NEW_OWNER_ADDR,
    onchain: { ...alignedWallet.onchain!, codeVerified: false, marketMatches: false },
  };
  assert.equal(flVaultIntentBlocker(tamperedWallet, pin, { action: 'pause', vaultAddress: VAULT_ADDR }, null, { offlineEmergency: true }), null);
  assert.equal(flVaultIntentBlocker(tamperedWallet, pin, { action: 'acceptOwnership', vaultAddress: VAULT_ADDR }, null, { offlineEmergency: true }), null);
  assert.equal(
    flVaultIntentBlocker(tamperedWallet, pin, { action: 'setRouter', vaultAddress: VAULT_ADDR, router: CURVE_ROUTER_NG_ADDRESS, allowed: false }, null, { offlineEmergency: true }),
    null,
  );
  assert.equal(
    flVaultIntentBlocker(tamperedWallet, pin, { action: 'setRemainingEquityBudget', vaultAddress: VAULT_ADDR, expectedBudget: '0', newBudget: '0' }, null, { offlineEmergency: true }),
    null,
  );
  assert.ok(
    flVaultIntentBlocker(alignedWallet, pin, { action: 'depositUsdc', vaultAddress: VAULT_ADDR, amount: '100' }, null, { offlineEmergency: true }),
    '纯本机应急恢复模式严禁开放正向入金',
  );
  assert.ok(
    flVaultIntentBlocker(alignedWallet, pin, { action: 'setRouter', vaultAddress: VAULT_ADDR, router: CURVE_ROUTER_NG_ADDRESS, allowed: true }, null, { offlineEmergency: true }),
    '纯本机应急恢复模式严禁开放正向启用路由',
  );

  // ---- 2) P1-19：金额/滑点强校 + Curve NG _swap_params 逐跳语义校验 + _pools 全零 ----
  const curveValid = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  // 输入量不匹配拒签
  const badAmtIn = inspectOwnerDeLoopRouterData({
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveValid,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
    expectedAmountInRaw: 99n * 10n ** 18n,
    expectedMinOutRaw: 120n * 10n ** 6n,
  });
  assert.equal(badAmtIn.ok, false);
  if (!badAmtIn.ok) assert.match(badAmtIn.error, /输入量/);
  // 路由器 minDy 低于 minLoanOut 拒签
  const badMinOut = inspectOwnerDeLoopRouterData({
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveValid,
    vaultAddress: VAULT_ADDR,
    collateralToken: APYX_CONTRACTS.apyUsd,
    loanToken: APYX_CONTRACTS.usdc,
    expectedAmountInRaw: 100n * 10n ** 18n,
    expectedMinOutRaw: 121n * 10n ** 6n,
  });
  assert.equal(badMinOut.ok, false);
  if (!badMinOut.ok) assert.match(badMinOut.error, /最低产出/);
  // Curve NG 畸形 _swap_params（错误 poolType / 错误 i,j / 空跳残留 / 非零白名单 _pools）全部拒签
  const curveBadPoolType = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[0, 1, 1, 1, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  assert.equal(inspectOwnerDeLoopRouterData({ router: CURVE_ROUTER_NG_ADDRESS, routerData: curveBadPoolType, vaultAddress: VAULT_ADDR }).ok, false);
  const curveBadDir = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[1, 0, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  assert.equal(inspectOwnerDeLoopRouterData({ router: CURVE_ROUTER_NG_ADDRESS, routerData: curveBadDir, vaultAddress: VAULT_ADDR }).ok, false);
  const curveNonZeroBasePool = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    pools: [APYX_CONTRACTS.curveApyApx, ZERO_ETH_ADDRESS, ZERO_ETH_ADDRESS, ZERO_ETH_ADDRESS, ZERO_ETH_ADDRESS],
    receiver: VAULT_ADDR,
  });
  assert.equal(inspectOwnerDeLoopRouterData({ router: CURVE_ROUTER_NG_ADDRESS, routerData: curveNonZeroBasePool, vaultAddress: VAULT_ADDR }).ok, false, '_pools 非零一律拒签');
  const curveErc4626Good = encodeCurveRouterNgExchangeCall({
    route: [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.apxUsd, APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc],
    swapParams: [[1, 0, 9, 0, 0], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 120n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  assert.equal(
    inspectOwnerDeLoopRouterData({
      router: CURVE_ROUTER_NG_ADDRESS,
      routerData: curveErc4626Good,
      vaultAddress: VAULT_ADDR,
      collateralToken: APYX_CONTRACTS.apyUsd,
      loanToken: APYX_CONTRACTS.usdc,
      expectedAmountInRaw: 100n * 10n ** 18n,
      expectedMinOutRaw: 120n * 10n ** 6n,
    }).ok,
    true,
  );

  // ---- 3) P1-20：独立快照刷新失败清 snapshot:null & noteConfirmedBlock 递增 epoch 作废在途读取 + 提交前校验 blockNumber ----
  const sCtrl = createIndependentSnapshotController<{ blockNumber: number; tag: string }>();
  const s1 = await sCtrl.refresh(async () => ({ blockNumber: 1000, tag: 'ok' }));
  assert.equal(s1.applied, true);
  assert.equal(sCtrl.getState().snapshot?.blockNumber, 1000);
  // 刷新失败时 snapshot 必须清空为 null 且 stale=true，绝不伪装绿色已核验
  const sFail = await sCtrl.refresh(async () => { throw new Error('rpc down'); });
  assert.equal(sFail.applied, false);
  assert.equal(sCtrl.getState().snapshot, null);
  assert.equal(sCtrl.getState().stale, true);
  // noteConfirmedBlock 推进水位须递增 epoch 作废在途低水位读取、同步复位 loading=false 并清理落后快照
  let resolveStaleInflight!: (v: { blockNumber: number; tag: string }) => void;
  const inflight = sCtrl.refresh(() => new Promise(r => { resolveStaleInflight = r; }));
  assert.equal(sCtrl.getState().loading, true);
  const epochBefore = sCtrl.getState().epoch;
  sCtrl.noteConfirmedBlock(2000);
  assert.equal(sCtrl.getState().epoch, epochBefore + 1);
  assert.equal(sCtrl.getState().minBlockNumber, 2000);
  assert.equal(sCtrl.getState().loading, false, 'noteConfirmedBlock 推进水位须同步复位 loading: false 防止被 superseded 请求卡死');
  assert.equal(sCtrl.getState().snapshot, null);
  resolveStaleInflight({ blockNumber: 1500, tag: 'stale-inflight' });
  const inflightRes = await inflight;
  assert.equal(inflightRes.applied, false);
  assert.equal(inflightRes.superseded, true);
  assert.equal(sCtrl.getState().loading, false);
  // 提交前若返回 blockNumber < minBlockNumber 须拦截
  const lowBlockRes = await sCtrl.refresh(async () => ({ blockNumber: 1999, tag: 'too-old' }));
  assert.equal(lowBlockRes.applied, false);
  assert.equal(sCtrl.getState().snapshot, null);
  assert.equal(sCtrl.getState().stale, true);
  assert.match(sCtrl.getState().lastError ?? '', /落后于已确认交易区块 #2000/);

  // 已持有快照时，noteConfirmedBlock 推进至更高水位须立即清空落后快照并标 stale=true
  const sOk2 = await sCtrl.refresh(async () => ({ blockNumber: 2010, tag: 'at-2010' }));
  assert.equal(sOk2.applied, true);
  assert.equal(sCtrl.getState().snapshot?.blockNumber, 2010);
  sCtrl.noteConfirmedBlock(2020);
  assert.equal(sCtrl.getState().loading, false);
  assert.equal(sCtrl.getState().snapshot, null, '落后于新确认水位的旧快照必须立即清空');
  assert.equal(sCtrl.getState().stale, true);
  assert.equal(sCtrl.getState().staleReason, '链上交易已确认，请从独立节点刷新最新状态');

  // 快照缺失 blockNumber 时 noteConfirmedBlock 也必须清理旧快照；高于新水位时保留快照并复位 loading=false
  const noBlockCtrl = createIndependentSnapshotController<{ blockNumber?: number; tag: string }>();
  await noBlockCtrl.refresh(async () => ({ tag: 'missing-block' }));
  assert.ok(noBlockCtrl.getState().snapshot);
  noBlockCtrl.noteConfirmedBlock(3000);
  assert.equal(noBlockCtrl.getState().snapshot, null);
  assert.equal(noBlockCtrl.getState().stale, true);
  assert.equal(noBlockCtrl.getState().loading, false);
  await noBlockCtrl.refresh(async () => ({ blockNumber: 3050, tag: 'ahead' }));
  noBlockCtrl.noteConfirmedBlock(3010);
  assert.equal(noBlockCtrl.getState().snapshot?.blockNumber, 3050);
  assert.equal(noBlockCtrl.getState().loading, false);

  // ---- 4) P2-1：verifyFlashLoopWalletVault 强校 setRemainingEquityBudget 链上 CAS ----
  const flAbi = new Interface([
    'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,uint256,bool)',
  ]);
  const casRpc: Eip1193Provider = {
    async request({ method }) {
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') return { number: '0x100', timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` };
      if (method === 'eth_getCode') return sampleCode;
      if (method === 'eth_call') {
        return flAbi.encodeFunctionResult('getState', [
          OWNER_ADDR, ZERO_ETH_ADDRESS, OP_ADDR, false, APYX_CONTRACTS.morphoBlue, MARKET_ID,
          APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, MORPHO_APY_USDC_LLTV_18,
          102_000_000n, 105_000_000n, 80_000_000n, 6800, 7500, 50_000_000_000n, 25_000_000_000n,
          20_000_000_000n, 2_000_000_000n, 15_000_000_000n, 0n, true,
        ]);
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  await assert.rejects(
    verifyFlashLoopWalletVault(casRpc, pin, { action: 'setRemainingEquityBudget', vaultAddress: VAULT_ADDR, expectedBudget: '14000000000', newBudget: '20000000000' }, null),
    /CAS 预期值/,
  );
  const casOk = await verifyFlashLoopWalletVault(
    casRpc,
    pin,
    { action: 'setRemainingEquityBudget', vaultAddress: VAULT_ADDR, expectedBudget: '15000000000', newBudget: '20000000000' },
    null,
  );
  assert.equal(casOk.onchainRemainingEquityBudget, 15_000_000_000n);
  // 清零停开仓跳过 CAS
  await verifyFlashLoopWalletVault(casRpc, pin, { action: 'setRemainingEquityBudget', vaultAddress: VAULT_ADDR, expectedBudget: '0', newBudget: '0' }, null);

  // ---- 5) P2-3：4 处前后端精度与上界对齐 ----
  // 5a) maxBribeEth 舍入对齐后端 6 位小数
  const bribeCfg = validateFlashLoopConfigDraft({ ...flashLoopConfigToDraft(DEFAULT_FLASH_LOOP_CONFIG), maxBribeEth: '0.000123' });
  assert.equal(bribeCfg.ok, true);
  if (bribeCfg.ok) {
    assert.equal(bribeCfg.config.maxBribeEth, 0.000123);
    assert.equal(validateFlashLoopConfig(bribeCfg.config).maxBribeEth, 0.000123);
  }
  // 5b) guardDraftFromFlashLoopSerialized 保留 loanDecimals 与 18 位 maxBribeEth 完整精度
  const preciseGuard = guardDraftFromFlashLoopSerialized({
    ...serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG),
    maxTotalDebt: '12345000000000000000001', // 12345.000000000000000001 (18d)
    maxBribeWei: '12345678901234567', // 0.012345678901234567 ETH (18d)
  }, 18);
  assert.equal(preciseGuard.maxTotalDebt, '12345.000000000000000001');
  assert.equal(preciseGuard.maxBribeEth, '0.012345678901234567');
  // 5c) setMarket 校验 loanToken !== collateralToken 且 lltv < 1e18；setRemainingEquityBudget/addEquityBudget 上界 uint128.max 拒绝 max
  const sameTokenMarketDraft: FlashLoopOwnerCalldataDraft = {
    action: 'setMarket',
    vaultAddress: VAULT_ADDR,
    newOperator: '',
    newOwner: '',
    depositUsdcAmount: '100',
    routerAddress: CURVE_ROUTER_NG_ADDRESS,
    routerAllowed: true,
    repayAssetsUsdc: '100',
    repayShares: '100',
    repayBy: 'assets',
    withdrawCollateralApy: '100',
    minUsdcOut: '100',
    routerData: curveValid,
    deadlineBlock: '25000200',
    tokenAddress: APYX_CONTRACTS.usdc,
    to: OWNER_ADDR,
    amountRaw: '100',
    amountWei: '100',
    marketLoanToken: APYX_CONTRACTS.apyUsd,
    marketCollateralToken: APYX_CONTRACTS.apyUsd,
    marketOracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle,
    marketIrm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm,
    marketLltv: MORPHO_APY_USDC_LLTV_18.toString(),
    guard: DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  };
  assert.equal(buildFlashLoopOwnerCalldataRequest(sameTokenMarketDraft).ok, false);
  assert.equal(
    buildFlashLoopOwnerCalldataRequest({ ...sameTokenMarketDraft, marketLoanToken: APYX_CONTRACTS.usdc, marketLltv: (10n ** 18n).toString() }).ok,
    false,
  );
  assert.throws(
    () => encodeFlashLoopVaultIntent({
      action: 'setMarket',
      vaultAddress: VAULT_ADDR,
      marketParams: {
        loanToken: APYX_CONTRACTS.apyUsd,
        collateralToken: APYX_CONTRACTS.apyUsd,
        oracle: FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle,
        irm: FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm,
        lltv: MORPHO_APY_USDC_LLTV_18.toString(),
      },
      guardConfig: serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG),
    }),
    /不能相同/,
  );
  assert.throws(
    () => encodeFlashLoopVaultIntent({ action: 'setRemainingEquityBudget', vaultAddress: VAULT_ADDR, expectedBudget: '0', newBudget: 'max' }),
    /拒绝 max|uint128/,
  );
  assert.throws(
    () => encodeFlashLoopVaultIntent({ action: 'addEquityBudget', vaultAddress: VAULT_ADDR, delta: (1n << 128n).toString() }),
    /uint128/,
  );
  // 5d) buildFlOwnerDeLoopRequest 对 undefined currentBorrowShares 严守 fail-closed + uint256.max 上界
  const undefDebtRes = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveValid,
    deadlineBlock: '25000200',
  });
  assert.equal(undefDebtRes.ok, false, 'currentBorrowShares 为 undefined 时零还债必须 fail-closed 拦截');
  const overU256 = (1n << 256n).toString();
  assert.equal(buildFlashLoopOwnerCalldataRequest({ ...sameTokenMarketDraft, action: 'withdrawToken', amountRaw: overU256 }).ok, false);
  assert.equal(buildFlashLoopOwnerCalldataRequest({ ...sameTokenMarketDraft, action: 'withdrawETH', amountWei: overU256 }).ok, false);
  assert.equal(buildFlashLoopOwnerCalldataRequest({ ...sameTokenMarketDraft, action: 'ownerRepay', repayBy: 'shares', repayShares: overU256 }).ok, false);

  // ---- 6) P3：profile.json 敏感键过滤 + 页面静态防线（P1-19/20, P2-2/4, P3） ----
  for (const badProfile of [
    `{"__proto__":{"polluted":true},"schemaVersion":1,"contractType":"MorphoLoopVault","chainId":1,"vaultAddress":"${VAULT_ADDR}","expectedCodeHash":"${pin.expectedCodeHash}","marketId":"${MARKET_ID}"}`,
    JSON.stringify({ schemaVersion: 1, contractType: 'MorphoLoopVault', chainId: 1, vaultAddress: VAULT_ADDR, expectedCodeHash: pin.expectedCodeHash, marketId: MARKET_ID, constructor: {} }),
    JSON.stringify({ schemaVersion: 1, contractType: 'MorphoLoopVault', chainId: 1, vaultAddress: VAULT_ADDR, expectedCodeHash: pin.expectedCodeHash, marketId: MARKET_ID, 'private-key': '0x12' }),
    JSON.stringify({ schemaVersion: 1, contractType: 'MorphoLoopVault', chainId: 1, vaultAddress: VAULT_ADDR, expectedCodeHash: pin.expectedCodeHash, marketId: MARKET_ID, 'seed-phrase': 'a b c' }),
  ]) {
    assert.equal(parseFlashLoopProfileJson(badProfile).ok, false);
  }

  const loopPanelSrc = [
    'web/src/ApyxLoopVaultPanel.tsx',
    ...globSync('web/src/apyx-loop/*.{ts,tsx}', { cwd: process.cwd() }).map(f => f.replaceAll('\\', '/')).sort(),
  ].map(rel => readFileSync(join(process.cwd(), rel), 'utf8')).join('\n');
  const loopTabSrc = readFileSync(join(process.cwd(), 'web/src/ApyxFlashLoopTab.tsx'), 'utf8');
  assert.equal(loopPanelSrc.includes('25_000_000'), false, 'P2-2：禁止硬编码 25_000_000 默认 deadlineBlock');
  assert.match(loopPanelSrc, /!indepState\.stale \? indepState\.snapshot : null/);
  assert.equal(loopPanelSrc.includes('indepState.stale && !independentSnap'), false, 'P1-20：状态胶囊须直接判 indepState.stale');
  assert.match(loopPanelSrc, /fl-bind-adapter/);
  assert.match(loopPanelSrc, /清除 Adapter/);
  assert.match(loopPanelSrc, /advDecodeState/);
  assert.match(loopPanelSrc, /expectedAmountInRaw/);
  assert.match(loopPanelSrc, /expectedMinOutRaw/);
  assert.match(loopPanelSrc, /切换至纯本机应急恢复模式/);
  assert.match(loopPanelSrc, /以纯本机应急恢复模式保存绑定/);
  assert.match(loopTabSrc, /trackLoadingRef/);
});

test('R3 前端与冷钱包防盲签第 3 组回归（循环贷金库）：提升应急态、rejectList 隔离、归一化钱包态、acceptOwnership 独立权威与 minOut<=0/UINT256_MAX 强校', async () => {
  const sampleCode = '0x600560005260206000f3';
  const adapterCode = '0x600160005260206000f3';
  const ADAPTER_ADDR = '0x7777777777777777777777777777777777777777';
  const FAKE_ADDR = '0xdddddddddddddddddddddddddddddddddddddddd';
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
  const recoveryOnlyPin: FlashLoopVaultBinding = { ...pin, operator: '' };
  const ready = makeReadyState();
  const alignedWallet: FlashLoopStateView['wallet'] = {
    ...ready.wallet,
    expectedCodeHash: pin.expectedCodeHash,
    onchain: {
      ...ready.wallet.onchain!,
      expectedCodeHash: pin.expectedCodeHash,
    },
  };

  // 1) 仅恢复绑定（pin.operator === ''）时，后端 operatorAddress 与 pin.owner 或 pin.vaultAddress 重合立即报冲突
  assert.equal(flBackendConflictReason(alignedWallet, recoveryOnlyPin), null);
  assert.match(
    flBackendConflictReason({ ...alignedWallet, operatorAddress: OWNER_ADDR }, recoveryOnlyPin) ?? '',
    /冷热分权冲突/,
  );
  assert.match(
    flBackendConflictReason({ ...alignedWallet, operatorAddress: VAULT_ADDR }, recoveryOnlyPin) ?? '',
    /冷热分权冲突/,
  );
  assert.match(
    flBackendConflictReason({
      ...alignedWallet,
      onchain: {
        ...alignedWallet.onchain!,
        vaultState: { ...alignedWallet.onchain!.vaultState!, operator: OWNER_ADDR },
      },
    }, recoveryOnlyPin) ?? '',
    /冷热分权冲突/,
  );

  // 2) buildFlashLoopRejectAddresses：应急态 / liveError / 后端冲突严禁纳入后端 operatorAddress，仅用 pin.operator 与 onchainOperator
  const spoofedWallet = { ...alignedWallet, operatorAddress: OWNER_ADDR };
  const rejOffline = buildFlashLoopRejectAddresses({
    wallet: spoofedWallet,
    pin: recoveryOnlyPin,
    liveError: null,
    offlineEmergency: true,
    onchainOperator: OP_ADDR,
  });
  assert.equal(rejOffline.some(a => a.toLowerCase() === OWNER_ADDR.toLowerCase()), false);
  assert.deepEqual(rejOffline, [OP_ADDR]);

  const rejLiveErr = buildFlashLoopRejectAddresses({
    wallet: { ...alignedWallet, operatorAddress: FAKE_ADDR },
    pin,
    liveError: '503 Service Unavailable',
    offlineEmergency: false,
    onchainOperator: OP_ADDR,
  });
  assert.equal(rejLiveErr.includes(FAKE_ADDR), false);
  assert.deepEqual(rejLiveErr, [OP_ADDR]);

  const rejConflict = buildFlashLoopRejectAddresses({
    wallet: spoofedWallet,
    pin: recoveryOnlyPin,
    liveError: null,
    offlineEmergency: false,
    onchainOperator: OP_ADDR,
  });
  assert.equal(rejConflict.some(a => a.toLowerCase() === OWNER_ADDR.toLowerCase()), false);
  assert.deepEqual(rejConflict, [OP_ADDR]);

  // 3) normalizeOfflineFlashState：无论 configured=true/false 均归一化为本机 binding 并清空 onchain: null
  const normFromConfigured = normalizeOfflineFlashState({ ...ready, wallet: spoofedWallet }, recoveryOnlyPin);
  assert.equal(normFromConfigured.wallet.configured, true);
  assert.equal(normFromConfigured.wallet.vaultAddress, VAULT_ADDR);
  assert.equal(normFromConfigured.wallet.operatorAddress, null);
  assert.equal(normFromConfigured.wallet.expectedOwner, OWNER_ADDR);
  assert.equal(normFromConfigured.wallet.onchain, null);

  // 4) acceptOwnership 属于恢复操作：有独立节点时后端 pendingOwner=0x0 或伪造地址不得阻断，且差异须标出冲突
  assert.ok(flVaultIntentBlocker(alignedWallet, pin, { action: 'acceptOwnership', vaultAddress: VAULT_ADDR }, null));
  assert.equal(
    flVaultIntentBlocker(alignedWallet, pin, { action: 'acceptOwnership', vaultAddress: VAULT_ADDR }, null, { hasIndependentProvider: true }),
    null,
    '已连接浏览器钱包或独立只读 RPC 时，后端 pendingOwner=0x0 不得阻断 acceptOwnership',
  );
  assert.match(
    flPendingOwnerConflictReason(alignedWallet, NEW_OWNER_ADDR) ?? '',
    /后端状态冲突/,
  );
  assert.match(
    flPendingOwnerConflictReason({
      ...alignedWallet,
      onchain: {
        ...alignedWallet.onchain!,
        vaultState: { ...alignedWallet.onchain!.vaultState!, pendingOwner: FAKE_ADDR },
      },
    }, NEW_OWNER_ADDR) ?? '',
    /后端状态冲突/,
  );
  assert.equal(flPendingOwnerConflictReason(alignedWallet, ZERO_ETH_ADDRESS), null);

  // 5) P3：verifyRouterAmountAndMinOut 无条件拒收 minOut <= 0n（即使未传 expectedMinOutRaw）
  const curveZeroMin = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 100n * 10n ** 18n,
    minDy: 0n,
    receiver: VAULT_ADDR,
  });
  const curveZeroRes = inspectOwnerDeLoopRouterData({
    router: CURVE_ROUTER_NG_ADDRESS,
    routerData: curveZeroMin,
    vaultAddress: VAULT_ADDR,
  });
  assert.equal(curveZeroRes.ok, false, '未传 expectedMinOutRaw 时 minDy=0 也必须被无条件拦截');
  if (!curveZeroRes.ok) assert.match(curveZeroRes.error, /最低产出须严格大于 0/);

  const adapterZeroMin = encodePoolSwapAdapterSwapCall({
    tokenIn: APYX_CONTRACTS.apyUsd,
    tokenOut: APYX_CONTRACTS.usdc,
    amountIn: 100n * 10n ** 18n,
    minAmountOut: 0n,
    steps: [
      { kind: 1, pool: APYX_CONTRACTS.curveApyApx, tokenIn: APYX_CONTRACTS.apyUsd, tokenOut: APYX_CONTRACTS.apxUsd, i: 0, j: 1, minOut: 0n },
      { kind: 1, pool: APYX_CONTRACTS.curveApxUsdc, tokenIn: APYX_CONTRACTS.apxUsd, tokenOut: APYX_CONTRACTS.usdc, i: 0, j: 1, minOut: 0n },
    ],
  });
  const adapterZeroRes = inspectOwnerDeLoopRouterData({
    router: ADAPTER_ADDR,
    routerData: adapterZeroMin,
    vaultAddress: VAULT_ADDR,
    adapterAddress: ADAPTER_ADDR,
  });
  assert.equal(adapterZeroRes.ok, false, 'PoolSwapAdapter minAmountOut=0 须无条件拦截');
  if (!adapterZeroRes.ok) assert.match(adapterZeroRes.error, /最低产出须严格大于 0/);

  const psIface = new Interface([
    'function swapExactAmountIn(address executor, (address srcToken, address destToken, uint256 fromAmount, uint256 toAmount, uint256 quotedAmount, bytes32 metadata, address beneficiary) swapData, uint256 partnerAndFee, bytes permit, bytes executorData)',
  ]);
  const psZeroMin = psIface.encodeFunctionData('swapExactAmountIn', [
    '0x0000000000000000000000000000000000001234',
    [APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.usdc, 100n * 10n ** 18n, 0n, 120n * 10n ** 6n, '0x' + '00'.repeat(32), VAULT_ADDR],
    0n,
    '0x',
    '0x',
  ]);
  const psZeroRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.paraswapV62,
    routerData: psZeroMin,
    vaultAddress: VAULT_ADDR,
  });
  assert.equal(psZeroRes.ok, false, 'ParaSwap V6.2 toAmount=0 须无条件拦截');
  if (!psZeroRes.ok) assert.match(psZeroRes.error, /最低产出须严格大于 0/);

  const pdIface = new Interface([
    'function swapTokenToToken(address receiver, uint256 minTokenOut, (address tokenIn, uint256 netTokenIn, address tokenMintSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) input, (address tokenOut, uint256 minTokenOut, address tokenRedeemSy, address pendleSwap, (uint8 swapType, address extRouter, bytes extCalldata, bool needScale) swapData) output)',
  ]);
  const pdZeroMin = pdIface.encodeFunctionData('swapTokenToToken', [
    VAULT_ADDR,
    0n,
    [APYX_CONTRACTS.apyUsd, 100n * 10n ** 18n, APYX_CONTRACTS.apyUsd, ZERO_ETH_ADDRESS, [0, ZERO_ETH_ADDRESS, '0x', false]],
    [APYX_CONTRACTS.usdc, 0n, APYX_CONTRACTS.usdc, [...PENDLE_OFFICIAL_SWAP_ADDRESSES][0]!, [0, ZERO_ETH_ADDRESS, '0x', false]],
  ]);
  const pdZeroRes = inspectOwnerDeLoopRouterData({
    router: FLASH_LOOP_CONTRACTS.pendleV4,
    routerData: pdZeroMin,
    vaultAddress: VAULT_ADDR,
  });
  assert.equal(pdZeroRes.ok, false, 'Pendle V4 minTokenOut=0 须无条件拦截');
  if (!pdZeroRes.ok) assert.match(pdZeroRes.error, /最低产出须严格大于 0/);

  // 6) readFlashLoopIndependentSnapshot 返回 onchainPendingOwner，且 verifyFlashLoopWalletVault 对 UINT256_MAX 强校 routerAmountInRaw 非空且等于全仓抵押
  const flAbi = new Interface([
    'function getState() view returns (address,address,address,bool,address,bytes32,address,address,uint8,uint8,uint256,uint256,uint256,uint256,uint16,uint16,uint256,uint256,uint256,uint256,uint256,uint256,bool)',
    'function getPositionState() view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)',
    'function isRouterAllowed(address) view returns (bool)',
    'function ownerDeLoop(uint256,uint256,uint256,address,bytes,uint256) returns (uint256,uint256)',
  ]);
  const fullCollateral = 100n * 10n ** 18n;
  const mockProv: Eip1193Provider = {
    async request({ method, params = [] }) {
      const p = params as unknown[];
      if (method === 'eth_chainId') return '0x1';
      if (method === 'eth_getBlockByNumber') {
        return { number: '0x1500000', timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` };
      }
      if (method === 'eth_getCode') {
        const addr = String(p[0]).toLowerCase();
        if (addr === ADAPTER_ADDR.toLowerCase()) return adapterCode;
        return sampleCode;
      }
      if (method === 'eth_call') {
        const callObj = p[0] as { data?: string };
        const data = (callObj.data ?? '').toLowerCase();
        if (data.startsWith(flAbi.getFunction('getState')!.selector.toLowerCase())) {
          return flAbi.encodeFunctionResult('getState', [
            OWNER_ADDR, NEW_OWNER_ADDR, OP_ADDR, false, APYX_CONTRACTS.morphoBlue, MARKET_ID,
            APYX_CONTRACTS.usdc, APYX_CONTRACTS.apyUsd, 6, 18, MORPHO_APY_USDC_LLTV_18,
            102_000_000n, 105_000_000n, 80_000_000n, 6800, 7500, 50_000_000_000n, 25_000_000_000n,
            20_000_000_000n, 2_000_000_000n, 15_000_000_000n, 0n, true,
          ]);
        }
        if (data.startsWith(flAbi.getFunction('getPositionState')!.selector.toLowerCase())) {
          return flAbi.encodeFunctionResult('getPositionState', [
            fullCollateral, 50n * 10n ** 12n, 50n * 10n ** 6n, 12n * 10n ** 23n, 4166n, 20640n, 0n, 0n, 1_000_000n * 10n ** 6n,
          ]);
        }
        if (data.startsWith(flAbi.getFunction('isRouterAllowed')!.selector.toLowerCase())) {
          return flAbi.encodeFunctionResult('isRouterAllowed', [true]);
        }
        if (data.startsWith(flAbi.getFunction('ownerDeLoop')!.selector.toLowerCase())) {
          return flAbi.encodeFunctionResult('ownerDeLoop', [50n * 10n ** 6n, 118n * 10n ** 6n]);
        }
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const indepSnap = await readFlashLoopIndependentSnapshot(mockProv, pin, [CURVE_ROUTER_NG_ADDRESS]);
  assert.equal(indepSnap.onchainPendingOwner, NEW_OWNER_ADDR.toLowerCase());

  const curveMismatchFull = encodeCurveRouterNgExchangeCall({
    route: [
      APYX_CONTRACTS.apyUsd, APYX_CONTRACTS.curveApyApx, APYX_CONTRACTS.apxUsd,
      APYX_CONTRACTS.curveApxUsdc, APYX_CONTRACTS.usdc,
    ],
    swapParams: [[0, 1, 1, 10, 2], [0, 1, 1, 10, 2]],
    amountIn: 99n * 10n ** 18n,
    minDy: 115n * 10n ** 6n,
    receiver: VAULT_ADDR,
  });
  await assert.rejects(
    verifyFlashLoopWalletVault(mockProv, pin, {
      action: 'ownerDeLoop',
      vaultAddress: VAULT_ADDR,
      repayShares: 'max',
      withdrawCollateral: MORPHO_LOOP_UINT256_MAX.toString(),
      minLoanOut: (115n * 10n ** 6n).toString(),
      router: CURVE_ROUTER_NG_ADDRESS,
      routerData: curveMismatchFull,
      deadlineBlock: String(0x1500000 + 20),
    }, null),
    /routerData 编码输入量.*与独立节点实测全仓抵押.*不一致/,
  );

  // 7) 静态防线核对：ApyxFlashLoopTab、ApyxLoopVaultPanel（含 web/src/apyx-loop/**）与 apyx-flash-loop-intent.ts
  const loopTabSrc = readFileSync(join(process.cwd(), 'web/src/ApyxFlashLoopTab.tsx'), 'utf8');
  const loopPanelSrc = [
    'web/src/ApyxLoopVaultPanel.tsx',
    ...globSync('web/src/apyx-loop/*.{ts,tsx}', { cwd: process.cwd() }).map(f => f.replaceAll('\\', '/')).sort(),
  ].map(rel => readFileSync(join(process.cwd(), rel), 'utf8')).join('\n');
  const loopIntentSrc = readFileSync(join(process.cwd(), 'web/src/apyx-flash-loop-intent.ts'), 'utf8');
  assert.match(loopTabSrc, /const \[forceOfflineConsole, setForceOfflineConsole\] = useState\(false\)/);
  assert.match(loopTabSrc, /options\?: \{ offlineEmergency\?: boolean \}/);
  assert.match(loopTabSrc, /offlineEmergency=\{Boolean\(binding && forceOfflineConsole\)\}/);
  assert.match(loopTabSrc, /onOfflineEmergencyChange=\{setForceOfflineConsole\}/);
  assert.equal(loopPanelSrc.includes('const [forceOfflineConsole, setForceOfflineConsole]'), false, '应急恢复态必须提升至 ApyxFlashLoopTab，严禁留在 key 之下');
  assert.equal(loopPanelSrc.includes('const [forceOfflineRecovery, setForceOfflineRecovery]'), false, '应急恢复态必须提升至 ApyxFlashLoopTab，严禁留在 FlashLoopOwnerConsole 内');
  assert.match(loopPanelSrc, /\{\s*offlineEmergency:\s*true\s*\}/);
  assert.match(loopPanelSrc, /normalizeOfflineFlashState\(/);
  assert.match(loopPanelSrc, /buildFlashLoopRejectAddresses\(/);
  assert.match(loopPanelSrc, /flPendingOwnerConflictReason\(/);
  assert.match(loopPanelSrc, /hasIndependentProvider:\s*Boolean\(providerRef\.current\)/);
  assert.match(loopPanelSrc, /markFlSuggestOffline\(/);
  assert.match(loopPanelSrc, /FlashLoopIntentMismatchError/);
  assert.match(loopPanelSrc, /canToggleOffline\s*\?/);
  assert.match(loopPanelSrc, /vaultAddress:\s*bindingRef\.current\?\.vaultAddress\s*\?\?\s*undefined/);
  assert.equal(loopPanelSrc.includes('vaultAddress: snapId.vaultAddress'), false, 'savePendingBrowserTx 不得再读后端 snapId.vaultAddress');
  assert.equal(loopPanelSrc.includes('let ethWei = oc?.vaultEthWei'), false, 'withdrawETH 全额不得回退到后端 oc.vaultEthWei');
  assert.equal(loopPanelSrc.includes('trustPending ? cleanPending : null'), false, 'verifyFlashLoopWalletVault 不得传入不可信后端 pendingSnap');
  assert.match(loopIntentSrc, /!inspected\.decoded\.routerAmountInRaw \|\| BigInt\(inspected\.decoded\.routerAmountInRaw\) !== effectiveWithdrawCollateral/);
});

test('R3 Round-2 前端与冷钱包安全复审回归（循环贷金库）：ownerSeparationOk/pendingOwner 冲突、独立 onchainOperator 屏蔽后端、离线态清零、TimeoutError 降级、indepPendingOwner 同步与 requireCurrentHead', () => {
  const sampleCode = '0x600560005260206000f3';
  const MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId;
  const pin: FlashLoopVaultBinding = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: computeRuntimeCodeHash(sampleCode),
    marketId: MARKET_ID,
  };
  const recoveryOnlyPin: FlashLoopVaultBinding = { ...pin, operator: '' };
  const ready = makeReadyState();
  const alignedWallet: FlashLoopStateView['wallet'] = {
    ...ready.wallet,
    expectedCodeHash: pin.expectedCodeHash,
    onchain: {
      ...ready.wallet.onchain!,
      expectedCodeHash: pin.expectedCodeHash,
    },
  };

  // 1) P2：flBackendConflictReason 须拦截 ownerSeparationOk===false 及 operator 与非零 pendingOwner 重合
  assert.equal(flBackendConflictReason(alignedWallet, recoveryOnlyPin), null);
  assert.match(
    flBackendConflictReason(
      { ...alignedWallet, onchain: { ...alignedWallet.onchain!, ownerSeparationOk: false } },
      recoveryOnlyPin,
    ) ?? '',
    /冷热分权冲突/,
    'oc.ownerSeparationOk === false 须判冲突',
  );
  assert.match(
    flBackendConflictReason(
      {
        ...alignedWallet,
        operatorAddress: NEW_OWNER_ADDR,
        onchain: {
          ...alignedWallet.onchain!,
          vaultState: { ...alignedWallet.onchain!.vaultState!, pendingOwner: NEW_OWNER_ADDR },
        },
      },
      recoveryOnlyPin,
    ) ?? '',
    /冷热分权冲突/,
    'wallet.operatorAddress 与非零 vs.pendingOwner 重合须判冲突',
  );
  assert.match(
    flBackendConflictReason(
      {
        ...alignedWallet,
        onchain: {
          ...alignedWallet.onchain!,
          vaultState: {
            ...alignedWallet.onchain!.vaultState!,
            pendingOwner: NEW_OWNER_ADDR,
            operator: NEW_OWNER_ADDR,
          },
        },
      },
      recoveryOnlyPin,
    ) ?? '',
    /冷热分权冲突/,
    'vs.operator 与非零 vs.pendingOwner 重合须判冲突',
  );

  // 2) P2：buildFlashLoopRejectAddresses 只要独立节点已核实 onchainOperator（含 0x0），即严禁纳入不可信后端 wallet.operatorAddress
  const spoofedPendingWallet: FlashLoopStateView['wallet'] = {
    ...alignedWallet,
    operatorAddress: NEW_OWNER_ADDR,
    onchain: {
      ...alignedWallet.onchain!,
      vaultState: { ...alignedWallet.onchain!.vaultState!, pendingOwner: ZERO_ETH_ADDRESS },
    },
  };
  assert.equal(flBackendConflictReason(spoofedPendingWallet, recoveryOnlyPin), null);
  assert.deepEqual(
    buildFlashLoopRejectAddresses({
      wallet: spoofedPendingWallet,
      pin: recoveryOnlyPin,
      liveError: null,
      offlineEmergency: false,
      onchainOperator: OP_ADDR,
    }),
    [OP_ADDR],
    '已传入独立核实的非零 onchainOperator 时必须屏蔽后端伪造的 wallet.operatorAddress',
  );
  assert.deepEqual(
    buildFlashLoopRejectAddresses({
      wallet: spoofedPendingWallet,
      pin: recoveryOnlyPin,
      liveError: null,
      offlineEmergency: false,
      onchainOperator: ZERO_ETH_ADDRESS,
    }),
    [],
    '已传入独立核实的零地址 onchainOperator 时同样必须屏蔽后端伪造的 wallet.operatorAddress',
  );
  assert.deepEqual(
    buildFlashLoopRejectAddresses({
      wallet: alignedWallet,
      pin: recoveryOnlyPin,
      liveError: null,
      offlineEmergency: false,
      onchainOperator: null,
    }),
    [OP_ADDR],
    '未传 onchainOperator 且后端无冲突时保留 wallet.operatorAddress 兜底',
  );

  // 3) P2：normalizeOfflineFlashState 必须清空 lastBlockNumber / latestQuote / morpho / anchor / watcher 等不可信后端字段
  const pollutedState: FlashLoopStateView = {
    ...ready,
    lastBlockNumber: 22_123_456,
    lastTickAt: Date.now(),
    latestQuote: {
      direction: 'close',
      inputAmountRaw: '100000000000000000000',
      fetchedAt: Date.now(),
      selected: {
        provider: 'paraswap',
        ok: true,
        outputAmountRaw: '110000000',
        routerAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
        calldata: '0x12345678',
      },
      candidates: [],
    } as unknown as FlashLoopStateView['latestQuote'],
    morpho: {
      marketKey: 'apyusd-usdc',
      loanSymbol: 'USDC',
      requiresStrcHedge: true,
      availableUsdc: 500_000,
      utilization: 0.88,
      borrowApy: 0.09,
      oraclePrice: 1.07,
      vaultRate: 1.04,
    },
    anchor: {
      ...ready.anchor,
      cappedCr: 1.45,
      effectiveAnchorCr: 1.45,
      apxSpotPrice: 0.99,
      apySpotPrice: 1.06,
      realAnchorLtvCapBps: 7200,
    },
    watcher: {
      ...ready.watcher,
      lastBlockNumber: 22_123_456,
      lastBlockAt: Date.now(),
      lastSource: 'ws',
    },
    wallet: spoofedPendingWallet,
  };
  const normOffline = normalizeOfflineFlashState(pollutedState, recoveryOnlyPin);
  assert.equal(normOffline.lastBlockNumber, null);
  assert.equal(normOffline.lastTickAt, null);
  assert.equal(normOffline.latestQuote, null);
  assert.equal(normOffline.watcher.lastBlockNumber, null);
  assert.equal(normOffline.watcher.lastBlockAt, null);
  assert.equal(normOffline.morpho.availableUsdc, null);
  assert.equal(normOffline.morpho.utilization, null);
  assert.equal(normOffline.morpho.borrowApy, null);
  assert.equal(normOffline.morpho.oraclePrice, null);
  assert.equal(normOffline.morpho.vaultRate, null);
  assert.equal(normOffline.morpho.marketKey, undefined);
  assert.equal(normOffline.anchor.cappedCr, null);
  assert.equal(normOffline.anchor.effectiveAnchorCr, null);
  assert.equal(normOffline.anchor.apxSpotPrice, null);
  assert.equal(normOffline.anchor.apySpotPrice, null);
  assert.equal(normOffline.anchor.realAnchorLtvCapBps, null);
  assert.deepEqual(normOffline.activePositions, []);
  assert.deepEqual(normOffline.recentTxs, []);
  assert.deepEqual(normOffline.unlocks, []);
  assert.equal(normOffline.wallet.onchain, null);
  assert.equal(normOffline.wallet.operatorAddress, null);
  assert.equal(normOffline.wallet.pendingFinalityTxCount, 0);

  // 4) P1 / P2 / P3 静态防线核对：ApyxLoopVaultPanel（含 web/src/apyx-loop/** 子模块）
  const loopPanelSrc = [
    'web/src/ApyxLoopVaultPanel.tsx',
    ...globSync('web/src/apyx-loop/*.{ts,tsx}', { cwd: process.cwd() }).map(f => f.replaceAll('\\', '/')).sort(),
  ].map(rel => readFileSync(join(process.cwd(), rel), 'utf8')).join('\n');
  // P2：离线态屏蔽 latestQuote 传参 + 切入离线态清空后端伪造 deadlineBlock
  assert.match(loopPanelSrc, /latestQuote=\{effectiveOffline \? null : latestQuote\}/);
  assert.match(loopPanelSrc, /if \(effectiveOffline\) \{[\s\S]*?setEscapeDeadlineBlock\(cleanDeadline\);[\s\S]*?deadlineBlock: cleanDeadline/);
  // P2：TimeoutError 恢复通道降级
  assert.match(loopPanelSrc, /name === 'TimeoutError'/);
  assert.match(loopPanelSrc, /isRecovery && \(err instanceof TypeError \|\| isTimeoutErr \|\| \(err instanceof ApiError && err\.status >= 500\)\)/);
  // F16：fetchCalldata 预览与弹窗确认后复核对所有冷钱包操作无条件传入 requireCurrentHead: true
  assert.match(
    loopPanelSrc,
    /verifyFlashLoopWalletVault\(readProvider,\s*pin,\s*body,\s*null,\s*\{\s*\.\.\.verifyOpts,\s*requireCurrentHead:\s*true,/,
  );
  assert.match(
    loopPanelSrc,
    /const verifiedPost = await verifyFlashLoopWalletVault\([\s\S]*?requireCurrentHead:\s*true,\s*adapterAddress:/,
  );
  assert.equal(loopPanelSrc.includes("body.action === 'acceptOwnership' ? { requireCurrentHead: true }"), false);
  assert.equal(loopPanelSrc.includes('opts.requirePendingOwner ? { requireCurrentHead: true }'), false);
  // P1：fetchCalldata 中 setIndepPendingOwner 位于 provider 与 binding 校验之后
  const fetchStart = loopPanelSrc.indexOf('const fetchCalldata = async');
  const fetchEnd = loopPanelSrc.indexOf('const exportPreview = async', fetchStart);
  assert.ok(fetchStart > 0 && fetchEnd > fetchStart);
  const fetchBody = loopPanelSrc.slice(fetchStart, fetchEnd);
  const providerGuardIdx = fetchBody.indexOf('providerRef.current !== readProvider');
  const bindingGuardIdx = fetchBody.indexOf('bindingFingerprintRef.current !== startBindingFp');
  const setPendingIdx = fetchBody.indexOf('setIndepPendingOwner(');
  assert.ok(providerGuardIdx > 0 && bindingGuardIdx > 0 && setPendingIdx > 0);
  assert.ok(setPendingIdx > providerGuardIdx && setPendingIdx > bindingGuardIdx, 'fetchCalldata 须在 provider 与 binding 复核之后再写 indepPendingOwner');
  // P1：indepCtrl 订阅与 refreshIndependentAfterTx 同步更新 indepPendingOwner，且所有写/失效边界均清空
  assert.match(loopPanelSrc, /indepCtrl\.subscribe\(next => \{[\s\S]*?setIndepPendingOwner\(null\)[\s\S]*?setIndepPendingOwner\(next\.snapshot\.onchainPendingOwner\)/);
  const afterTxStart = loopPanelSrc.indexOf('const refreshIndependentAfterTx = async');
  const afterTxEnd = loopPanelSrc.indexOf('const handleVerifyReadOnlyRpc = async', afterTxStart);
  assert.ok(afterTxStart > 0 && afterTxEnd > afterTxStart);
  const afterTxBody = loopPanelSrc.slice(afterTxStart, afterTxEnd);
  assert.match(afterTxBody, /setIndepPendingOwner\(null\)/);
  assert.match(afterTxBody, /setIndepPendingOwner\(res\.snapshot\.onchainPendingOwner\)/);
  const clearCount = (loopPanelSrc.match(/setIndepPendingOwner\(null\)/g) ?? []).length;
  assert.ok(clearCount >= 12, `ApyxLoopVaultPanel 应在全部写/失效边界调用 setIndepPendingOwner(null)，实得 ${clearCount} 处`);

  // 5) 审计 P3：循环贷金库地址/Owner/Operator/指纹优先展示本机核对值，Etherscan 外链严禁使用服务端回报地址，不匹配与未核对清晰提示
  assert.match(loopPanelSrc, /const vaultAddr = binding\?\.vaultAddress \?\? ''/);
  assert.match(loopPanelSrc, /const displayVaultAddr = binding\?\.vaultAddress \?\? w\.vaultAddress \?\? ''/);
  assert.match(loopPanelSrc, /const vaultAddrMismatch = Boolean\(binding && w\.vaultAddress && !sameFlAddress\(binding\.vaultAddress, w\.vaultAddress\)\)/);
  assert.match(loopPanelSrc, /hasPinnedBinding && vaultAddr \? \(\s*<a href=\{etherscanAddressUrl\(vaultAddr\)\}/);
  assert.doesNotMatch(loopPanelSrc, /etherscanAddressUrl\(\s*(?:w\.vaultAddress|serverVaultAddr|displayVaultAddr)/);
  assert.match(loopPanelSrc, /vaultAddrMismatch \? <span className="apyx-pill err">服务端不匹配<\/span> : !hasPinnedBinding \? <span className="apyx-pill warn">未核对<\/span> : null/);
  assert.match(loopPanelSrc, /服务端回报：\{shortHex\(w\.vaultAddress, 10, 8\)\}（已拦截，以本机核对为准）/);
  const kvStart = loopPanelSrc.indexOf('<dl className="apyx-kv-grid">');
  const kvEnd = loopPanelSrc.indexOf('</dl>', kvStart);
  assert.ok(kvStart > 0 && kvEnd > kvStart);
  assert.doesNotMatch(loopPanelSrc.slice(kvStart, kvEnd), /style=\{\{/, '金库身份网格不得使用内联 style');
});

test('动态折价阶梯入场前端 1:1 校验、推荐预设、杠杆预演、护栏推荐联动与防内联样式门禁', () => {
  const baseDraft = flashLoopConfigToDraft(DEFAULT_FLASH_LOOP_CONFIG);
  assert.deepEqual(baseDraft.discountLadder, [{ minDiscountPct: '8', maxDebtSharePct: '100', targetSafeLtvPct: '65', offHoursMaxSafeLtvPct: '58' }]);

  // 1) 一键填入推荐 3 档与市场切换联动（含 1:1 后端镜像校验）
  const usdcPresetDraft = applyFlashLoopDiscountLadderPresetToDraft(baseDraft, 'apyusd-usdc');
  assert.equal(usdcPresetDraft.discountLadder.length, 3);
  const usdcValid = validateFlashLoopConfigDraft(usdcPresetDraft);
  assert.equal(usdcValid.ok, true);
  if (usdcValid.ok) {
    assert.deepEqual(validateFlashLoopConfig(usdcValid.config), usdcValid.config);
    assert.deepEqual(usdcValid.config.discountLadder, [...FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc']]);
  }

  // 未自定义时切换至 apyusd-apxusd 自动联动推荐阶梯，并下探支持 3.5%
  const switchedToApx = applyFlashLoopMarketSwitchToDraft(usdcPresetDraft, 'apyusd-apxusd');
  assert.equal(switchedToApx.discountLadder[0]?.minDiscountPct, '3.5');
  assert.equal(validateFlashLoopConfigDraft(switchedToApx).ok, true);

  // 新增档位 helper + 超过 5 档与递增/非递减/emergencyDeLoop 约束 1:1 拦截
  const nextRung = createNextLadderRungDraft(usdcPresetDraft);
  assert.equal(nextRung.minDiscountPct, '14');
  assert.equal(validateFlashLoopConfigDraft({ ...baseDraft, discountLadder: [] }).ok, false);
  assert.equal(
    validateFlashLoopConfigDraft({
      ...usdcPresetDraft,
      discountLadder: [...usdcPresetDraft.discountLadder, nextRung, { ...nextRung, minDiscountPct: '16' }, { ...nextRung, minDiscountPct: '18' }],
    }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopConfigDraft({
      ...usdcPresetDraft,
      emergencyDeLoopLtvPct: '77.9',
    }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopConfigDraft({
      ...usdcPresetDraft,
      discountLadder: [
        ...usdcPresetDraft.discountLadder.slice(0, 2),
        { minDiscountPct: '12', maxDebtSharePct: '100', targetSafeLtvPct: '75', offHoursMaxSafeLtvPct: '76' },
      ],
    }).ok,
    false,
  );

  // 2) previewFlashLoopLeverage 命中高档且受金库 maxLtvBps=6800 钳制时显式标出 vaultMaxLtvClamped
  const clampedPrev = previewFlashLoopLeverage({
    equityUsdc: 2_000,
    vaultMaxLtvBps: 6_800,
    cappedCr: 0.90,
    liveEstimatedCr: 0.90,
    spotApyPriceUsdc: 1.15,
    oraclePriceUsdc: 1.32,
    morphoAvailableUsdc: 500_000,
    morphoLiquidityBufferPct: 85,
    currentDebtUsdc: 0,
    maxTotalDebtUsdc: 50_000,
    discountLadder: FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc'],
    currentDiscountPct: 12.5,
    offHours: false,
  });
  assert.equal(clampedPrev.valid, true);
  assert.equal(clampedPrev.activeLadderRungIndex, 2);
  assert.equal(clampedPrev.activeMaxDebtSharePct, 100);
  assert.equal(clampedPrev.vaultMaxLtvClamped, true);
  assert.equal(clampedPrev.targetOracleLtvCapBps, 6_800);
  assert.equal(clampedPrev.cappedBy, 'vault_ltv');

  // 2b) P2-2 回归：无链上 vaultState（观察模式）按 LLTV-400 (8200) 口径预演且不误报 vaultMaxLtvClamped
  const observePrev = previewFlashLoopLeverage({
    equityUsdc: 2_000,
    vaultMaxLtvBps: 8_200,
    hasOnchainVaultState: false,
    cappedCr: 0.90,
    liveEstimatedCr: 0.90,
    spotApyPriceUsdc: 1.15,
    oraclePriceUsdc: 1.32,
    morphoAvailableUsdc: 500_000,
    morphoLiquidityBufferPct: 85,
    currentDebtUsdc: 0,
    maxTotalDebtUsdc: 50_000,
    discountLadder: FLASH_LOOP_DISCOUNT_LADDER_PRESETS['apyusd-usdc'],
    currentDiscountPct: 12.5,
    offHours: false,
  });
  assert.equal(observePrev.valid, true);
  assert.equal(observePrev.vaultMaxLtvClamped, false);
  assert.equal(observePrev.cappedBy, 'none');
  assert.equal(observePrev.targetOracleLtvCapBps, 7_500);

  // 3) recommendFlashLoopGuardDraft 联动最高目标 LTV（含开启/关闭紧急低卖价保护）
  if (usdcValid.ok) {
    const recWithFloor = recommendFlashLoopGuardDraft(1.3407, 'apyusd-usdc', DEFAULT_FLASH_LOOP_GUARD_DRAFT, usdcValid.config);
    assert.equal(recWithFloor.maxLtvBps, '7600');
    assert.equal(recWithFloor.emergencyLtvBps, '7800');
    assert.equal(validateFlashLoopGuardDraft(recWithFloor, MORPHO_APY_USDC_LLTV_18, 6, { referencePrice: 1.3407 }).ok, true);

    const disabledFloorBase = { ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, emergencyMinSellPrice: '1.28', emergencyLtvBps: '0' };
    const recNoFloor = recommendFlashLoopGuardDraft(1.3407, 'apyusd-usdc', disabledFloorBase, usdcValid.config);
    assert.equal(recNoFloor.maxLtvBps, '7600');
    assert.equal(recNoFloor.emergencyLtvBps, '0');
    assert.equal(recNoFloor.emergencyMinSellPrice, recNoFloor.minSellPrice);
    assert.equal(validateFlashLoopGuardDraft(recNoFloor, MORPHO_APY_USDC_LLTV_18, 6, { referencePrice: 1.3407 }).ok, true);
  }

  // 4) flashLoopLiveStartConfirmText 与 normalizeOfflineFlashState
  const ready = makeReadyState();
  if (usdcValid.ok) {
    const confirmText = flashLoopLiveStartConfirmText({
      ...ready,
      config: usdcValid.config,
      anchor: { ...ready.anchor, vaultMaxLtvClamped: true },
    });
    assert.match(confirmText, /折价阶梯（3 档）/);
    assert.match(confirmText, /金库 maxLtvBps 钳制告警/);
  }
  const normOffline = normalizeOfflineFlashState(
    { ...ready, anchor: { ...ready.anchor, vaultMaxLtvClamped: true, activeLadderRungIndex: 2 } },
    { vaultAddress: VAULT_ADDR, owner: OWNER_ADDR, operator: OP_ADDR, expectedCodeHash: MOCK_CODE_HASH, marketId: MARKET_ID },
  );
  assert.equal(normOffline.anchor.vaultMaxLtvClamped, false);
  assert.equal(normOffline.anchor.activeLadderRungIndex, null);

  // 5) 静态防线：ApyxFlashLoopTab 与 ApyxLoopVaultPanel（含 web/src/apyx-loop/**）透传 strategyConfig、显示告警且零内联 style=
  const flTabSrc = readFileSync(join(process.cwd(), 'web/src/ApyxFlashLoopTab.tsx'), 'utf8');
  const flPanelSrc = [
    'web/src/ApyxLoopVaultPanel.tsx',
    ...globSync('web/src/apyx-loop/*.{ts,tsx}', { cwd: process.cwd() }).map(f => f.replaceAll('\\', '/')).sort(),
  ].map(rel => readFileSync(join(process.cwd(), rel), 'utf8')).join('\n');
  assert.match(flTabSrc, /applyFlashLoopDiscountLadderPresetToDraft/);
  assert.match(flTabSrc, /state\.anchor\.vaultMaxLtvClamped/);
  assert.doesNotMatch(flTabSrc, /style=\{\{/, 'ApyxFlashLoopTab 不得使用内联 style');
  assert.match(flTabSrc, /hasOnchainVaultState:\s*Boolean\(vs\)/);
  assert.match(flTabSrc, /draftState\.dirty/);
  assert.match(flPanelSrc, /recommendFlashLoopGuardDraft\(refForTarget,\s*targetMarketKey,\s*prev\.guard,\s*state\.config\)/);
  assert.match(flPanelSrc, /state\.anchor\.vaultMaxLtvClamped/);

  // 6) R3 审查回归 [B-P2-5]：前端离线 encodeFlashLoopVaultIntent 同步拒绝 ownerDeLoop withdrawCollateral='max'/UINT256_MAX
  for (const badWithdraw of ['max', 'MAX', ((1n << 256n) - 1n).toString()]) {
    assert.throws(
      () => encodeFlashLoopVaultIntent({
        action: 'ownerDeLoop',
        vaultAddress: VAULT_ADDR,
        repayShares: '1000',
        withdrawCollateral: badWithdraw,
        minLoanOut: '1000000',
        router: CURVE_ROUTER_NG_ADDRESS,
        routerData: '0x11223344',
        deadlineBlock: '26000000',
      }),
      /不支持 withdrawCollateral='max'/,
    );
  }
});

test('主网实盘开平仓试单表单门禁、小额格式化与确认文案（stopped+observe / 小额余额 / 18d apxUSD / 平仓模式）', () => {
  assert.equal(FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.min, 5);
  assert.equal(FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.max, 1_000);

  // 1) formatFlashLoopSmallAmount：小额保留 2 位小数，大额和 0 保持整位，非法值返回 —
  assert.equal(formatFlashLoopSmallAmount(0), '0');
  assert.equal(formatFlashLoopSmallAmount(5), '5.00');
  assert.equal(formatFlashLoopSmallAmount(25.5), '25.50');
  assert.equal(formatFlashLoopSmallAmount(99.99), '99.99');
  assert.equal(formatFlashLoopSmallAmount(100), '100');
  assert.equal(formatFlashLoopSmallAmount(2_000), '2000');
  assert.equal(formatFlashLoopSmallAmount(-12.3), '-12.30');
  assert.equal(formatFlashLoopSmallAmount(null), '—');
  assert.equal(formatFlashLoopSmallAmount(Number.NaN), '—');

  // 2) flashLoopLiveTestOpenBlocker：冷启动 stopped + observe，金库仅 20 USDC（< 100 但 >= 5）亦允许 20 USDC 试单
  const smallBalBase = makeReadyState();
  const smallBalState: FlashLoopStateView = {
    ...smallBalBase,
    status: 'stopped',
    mode: 'observe',
    sessionId: null,
    wallet: {
      ...smallBalBase.wallet,
      onchain: {
        ...smallBalBase.wallet.onchain!,
        vaultState: {
          ...smallBalBase.wallet.onchain!.vaultState!,
          maxEquityPerTx: '50000000', // 50 USDC
          remainingEquityBudget: '20000000', // 20 USDC
        },
        positionState: {
          ...smallBalBase.wallet.onchain!.positionState!,
          loanBalance: '20000000', // 20 USDC (< 100 正式阈值，但 >= 5 试单下限)
        },
      },
    },
  };
  assert.equal(flashLoopLiveTestOpenBlocker(smallBalState, null, 20, 'auto'), null);

  // 金额超界拦截
  assert.match(flashLoopLiveTestOpenBlocker(smallBalState, null, 4.99, 'auto') ?? '', /5 与 1000/);
  assert.match(flashLoopLiveTestOpenBlocker(smallBalState, null, 1_001, 'auto') ?? '', /5 与 1000/);
  assert.match(flashLoopLiveTestOpenBlocker(smallBalState, '网络断开', 25, 'auto') ?? '', /状态刷新失败/);

  // 运行态边界：running + observe / halted / autoResume 非 idle 均阻断；paused + live 与 running + live 放行
  assert.match(
    flashLoopLiveTestOpenBlocker({ ...smallBalState, status: 'running', mode: 'observe' }, null, 20, 'auto') ?? '',
    /观察模式自动运行/,
  );
  assert.match(
    flashLoopLiveTestOpenBlocker({ ...smallBalState, status: 'halted', haltReason: '连续回滚' }, null, 20, 'auto') ?? '',
    /熔断停机态/,
  );
  assert.match(
    flashLoopLiveTestOpenBlocker({
      ...smallBalState,
      autoResume: {
        state: 'pending',
        targetStatus: 'running',
        targetMode: 'live',
        message: '等待自动恢复',
        at: 1_800_005_000,
        attempts: 1,
        lastError: null,
      },
    }, null, 20, 'auto') ?? '',
    /等待重启自动恢复/,
  );
  assert.equal(flashLoopLiveTestOpenBlocker({ ...smallBalState, status: 'paused', mode: 'live' }, null, 20, 'auto'), null);
  assert.equal(flashLoopLiveTestOpenBlocker({ ...smallBalState, status: 'running', mode: 'live' }, null, 20, 'auto'), null);

  // 链上护栏与对冲门禁：paused / maxEquityPerTx < 5 / 未配 Binance（USDC 市场拦截，18d apxUSD 市场无须 Binance 放行）
  assert.match(
    flashLoopLiveTestOpenBlocker({
      ...smallBalState,
      wallet: {
        ...smallBalState.wallet,
        onchain: {
          ...smallBalState.wallet.onchain!,
          vaultState: { ...smallBalState.wallet.onchain!.vaultState!, paused: true },
        },
      },
    }, null, 20, 'auto') ?? '',
    /paused = true/,
  );
  assert.match(
    flashLoopLiveTestOpenBlocker({
      ...smallBalState,
      wallet: {
        ...smallBalState.wallet,
        onchain: {
          ...smallBalState.wallet.onchain!,
          vaultState: { ...smallBalState.wallet.onchain!.vaultState!, maxEquityPerTx: '4000000' },
        },
      },
    }, null, 20, 'auto') ?? '',
    /maxEquityPerTx/,
  );
  assert.match(
    flashLoopLiveTestOpenBlocker({
      ...smallBalState,
      binance: { ...smallBalState.binance, configured: false, account: null },
    }, null, 20, 'auto') ?? '',
    /未配置 Binance/,
  );
  const apxMarketState: FlashLoopStateView = {
    ...smallBalState,
    config: { ...smallBalState.config, marketKey: 'apyusd-apxusd', enableBinanceHedge: false },
    binance: { ...smallBalState.binance, configured: false, account: null },
    morpho: { ...smallBalState.morpho, marketKey: 'apyusd-apxusd', loanSymbol: 'apxUSD', requiresStrcHedge: false },
    wallet: {
      ...smallBalState.wallet,
      marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase(),
      onchain: {
        ...smallBalState.wallet.onchain!,
        vaultState: {
          ...smallBalState.wallet.onchain!.vaultState!,
          marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId.toLowerCase(),
          loanToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
          loanDecimals: 18,
          maxEquityPerTx: (100n * 10n ** 18n).toString(),
          remainingEquityBudget: (50n * 10n ** 18n).toString(),
        },
        positionState: {
          ...smallBalState.wallet.onchain!.positionState!,
          loanBalance: (20n * 10n ** 18n).toString(),
        },
      },
    },
  };
  assert.equal(flashLoopLiveTestOpenBlocker(apxMarketState, null, 5, 'auto'), null);

  // 3) flashLoopLiveTestCloseBlocker：覆盖全平 / 比例 / 单仓 / 自定义 / 仅平空单及异常拦截
  const pos1: FlashLoopStateView['activePositions'][number] = {
    id: 'pos-live-1',
    mode: 'live',
    status: 'hedged',
    vaultAddress: VAULT_ADDR,
    equityUsdc: 25,
    debtUsdc: 75,
    collateralApy: 80,
    equityUsdcRaw: '25000000',
    debtUsdcRaw: '75000000',
    collateralApyRaw: (80n * 10n ** 18n).toString(),
    borrowSharesRaw: '75000000000000',
    closedCollateralApyRaw: '0',
    repaidDebtUsdcRaw: '0',
    entryPriceUsdc: 1.25,
    entryAnchorCr: 0.875,
    entryVaultRate: 1.4696,
    entryVaultRate18: '1469600000000000000',
    routerUsed: 'paraswap',
    openTxHash: '0x' + 'aa'.repeat(32),
    closeTxHash: null,
    hedgeSymbol: 'STRCUSDT',
    hedgeRatio: 0.8,
    targetHedgeQty: '0.25',
    hedgeQty: '0.25',
    unwoundHedgeQty: '0',
    hedgeAvgPrice: '100',
    unwindAvgPrice: null,
    hedgeFeeUsdc: 0.05,
    realizedPnlUsdc: null,
    attentionReason: null,
    binanceAccountKey: 'binance:mainnet:bn-main-1:standard',
    marketKey: 'apyusd-usdc',
    marketId: MARKET_ID,
    createdAt: 1_800_000_000_000,
    updatedAt: 1_800_000_000_000,
    closedAt: null,
  };
  const closeState: FlashLoopStateView = {
    ...smallBalState,
    wallet: {
      ...smallBalState.wallet,
      onchain: {
        ...smallBalState.wallet.onchain!,
        positionState: {
          ...smallBalState.wallet.onchain!.positionState!,
          collateral: (80n * 10n ** 18n).toString(),
          borrowShares: '75000000000000',
          debt: '75000000',
        },
      },
    },
    activePositions: [pos1],
  };
  assert.equal(flashLoopLiveTestCloseBlocker(closeState, null, { closeMode: 'all', routerPreference: 'auto' }), null);
  assert.equal(flashLoopLiveTestCloseBlocker(closeState, null, { closeMode: 'ratio_25', routerPreference: 'pendle' }), null);
  assert.equal(flashLoopLiveTestCloseBlocker(closeState, null, { closeMode: 'ratio_50', routerPreference: 'paraswap' }), null);
  assert.equal(flashLoopLiveTestCloseBlocker(closeState, null, { closeMode: 'position', positionId: 'pos-live-1', routerPreference: 'auto' }), null);
  assert.equal(flashLoopLiveTestCloseBlocker(closeState, null, {
    closeMode: 'custom',
    customWithdrawApy: '40',
    customRepayShares: '37500000000000',
    routerPreference: 'auto',
  }), null);
  assert.equal(flashLoopLiveTestCloseBlocker(closeState, null, { closeMode: 'short_only', positionId: 'pos-live-1' }), null);

  // 平仓异常门禁
  assert.match(
    flashLoopLiveTestCloseBlocker({
      ...closeState,
      wallet: {
        ...closeState.wallet,
        onchain: {
          ...closeState.wallet.onchain!,
          vaultState: { ...closeState.wallet.onchain!.vaultState!, allowOperatorDeLoop: false },
        },
      },
    }, null, { closeMode: 'all' }) ?? '',
    /allowOperatorDeLoop/,
  );
  assert.match(
    flashLoopLiveTestCloseBlocker({
      ...closeState,
      activePositions: [{ ...pos1, status: 'hedging' }],
    }, null, { closeMode: 'all' }) ?? '',
    /正在执行 STRC 开空对冲/,
  );
  assert.match(
    flashLoopLiveTestCloseBlocker(closeState, null, {
      closeMode: 'custom',
      customWithdrawApy: '90',
      customRepayShares: '1000',
    }) ?? '',
    /超过金库当前链上 apyUSD 抵押总量/,
  );
  assert.match(
    flashLoopLiveTestCloseBlocker(closeState, null, {
      closeMode: 'custom',
      customWithdrawApy: '10',
      customRepayShares: '99999999999999',
    }) ?? '',
    /超过金库当前链上 borrowShares 总量/,
  );
  assert.match(
    flashLoopLiveTestCloseBlocker({
      ...closeState,
      activePositions: [{ ...pos1, hedgeQty: '0.25', unwoundHedgeQty: '0.25' }],
    }, null, { closeMode: 'short_only', positionId: 'pos-live-1' }) ?? '',
    /无剩余 STRC 净空单/,
  );

  // 4) 确认文案包含金库、停止态 Keeper 提示、护栏与空单联动关键信息
  const openPreviewMock: FlashLoopLiveTestPreview = {
    ok: true,
    direction: 'open',
    marketKey: 'apyusd-usdc',
    loanSymbol: 'USDC',
    loanDecimals: 6,
    routerPreference: 'auto',
    vaultAddress: VAULT_ADDR,
    vaultLoanBalanceRaw: '20000000',
    remainingEquityBudgetRaw: '20000000',
    maxEquityPerTxRaw: '50000000',
    vaultCollateralRaw: '0',
    vaultDebtRaw: '0',
    vaultBorrowSharesRaw: '0',
    allowOperatorDeLoop: true,
    vaultPaused: false,
    equityUsdc: 25,
    effectiveEquityRaw: '25000000',
    sizing: {
      ok: true,
      reason: null,
      equityUsdc6: '25000000',
      flashAmountUsdc6: '75000000',
      totalUsdc6: '100000000',
      estimatedApyOut18: (80n * 10n ** 18n).toString(),
      effectiveOracleLtvBps: 7500,
      targetOracleLtvCapBps: 7500,
      projectedDebtUsdc6: '75000000',
      projectedHf: 1.147,
      cappedBy: 'none',
    },
    guardCheck: {
      ok: true,
      worstPrice1e8: '125000000',
      expectedPrice1e8: '124500000',
      limitPrice1e8: '126000000',
      limitKind: 'maxBuyPrice',
      code: null,
      message: '最坏买价 1.250000 <= 金库 maxBuyPrice 1.260000',
    },
    hedgeCheck: {
      enabled: true,
      configured: true,
      accountId: 'bn-main-1',
      ok: true,
      expectedQty: '0.25',
      expectedNotionalUsd: 25,
      minQty: '0.01',
      minNotionalUsd: 6.25,
      minRequiredEquityUsdc: 10,
      marginOk: true,
      marginReason: null,
      l205Ok: true,
      l205Reason: null,
      reason: null,
    },
    quote: null,
    blockers: [],
    warnings: [],
    quotedAt: 1_800_000_000_000,
  };
  const openTxt = flashLoopLiveTestOpenConfirmText(smallBalState, 25, 'auto', openPreviewMock);
  assert.match(openTxt, new RegExp(VAULT_ADDR));
  assert.match(openTxt, /25\.00 USDC/);
  assert.match(openTxt, /停止态下健康因子 Keeper 仅发送告警不自动平仓/);
  assert.match(openTxt, /maxBuyPrice/);
  assert.match(openTxt, /预计开空 0\.25/);

  const closePreviewMock: FlashLoopLiveTestPreview = {
    ok: true,
    direction: 'close',
    marketKey: 'apyusd-usdc',
    loanSymbol: 'USDC',
    loanDecimals: 6,
    routerPreference: 'pendle',
    vaultAddress: VAULT_ADDR,
    vaultLoanBalanceRaw: '20000000',
    remainingEquityBudgetRaw: '20000000',
    maxEquityPerTxRaw: '50000000',
    vaultCollateralRaw: (80n * 10n ** 18n).toString(),
    vaultDebtRaw: '75000000',
    vaultBorrowSharesRaw: '75000000000000',
    allowOperatorDeLoop: true,
    vaultPaused: false,
    closeAll: false,
    positionId: 'pos-live-1',
    closeRatioPct: 50,
    closeSnapshot: 'f'.repeat(64),
    forceCloseShortOnly: false,
    targetPositionIds: ['pos-live-1'],
    resolvedWithdrawApyRaw: (40n * 10n ** 18n).toString(),
    resolvedRepayShares: '37500000000000',
    guardCheck: {
      ok: true,
      worstPrice1e8: '129000000',
      expectedPrice1e8: '129500000',
      limitPrice1e8: '128000000',
      limitKind: 'minSellPrice',
      code: null,
      message: '最坏卖价 1.290000 >= 金库 minSellPrice 1.280000',
    },
    ltvCheck: {
      ok: true,
      isPartialClose: true,
      beforeLtvBps: 7500,
      afterLtvBps: 7200,
      vaultMaxLtvBps: 7600,
      strictlyReduced: true,
      code: null,
      message: '平仓后预计 LTV 72.00%（上限 76.00%）',
    },
    topUpCheck: {
      ok: true,
      estimatedRepayAssetsRaw: '37500000',
      expectedSwapOutRaw: '51800000',
      minSwapOutRaw: '51600000',
      topUpNeededAtExpectedRaw: '0',
      topUpNeededAtMinRaw: '0',
      topUpBudgetRaw: '20000000',
      code: null,
      message: '卖出所得足以覆盖全部还债，无需额外补足',
    },
    unwindCheck: {
      applicable: true,
      forceCloseShortOnly: false,
      binanceConfigured: true,
      accountId: 'bn-main-1',
      accountIssue: null,
      currentNetShort: '0.25',
      estimatedUnwindQty: '0.12',
      remainingShortAfterClose: '0.13',
      partialRemainderBelowMinQty: false,
      warning: null,
    },
    quote: null,
    blockers: [],
    warnings: [],
    quotedAt: 1_800_000_000_000,
  };
  // #247：预检与确认都使用原始整数。指定仓应先扣已撤押量，再受整库余额限制。
  const intent: ClosePreviewIntent = {
    closeMode: 'ratio_50', positionId: pos1.id, routerPreference: 'pendle', customWithdrawApy: '', customRepayShares: '',
  };
  const key = buildClosePreviewKey(closeState, intent);
  for (const delta of [
    { revision: closeState.revision + 1 }, { sessionId: 'new-session' },
    { mode: closeState.mode === 'live' ? 'observe' as const : 'live' as const },
    { wallet: { ...closeState.wallet, operatorAddress: 'other' } },
    { binance: { ...closeState.binance, account: 'other' } },
    { activePositions: [{ ...pos1, borrowSharesRaw: '75000000000001' }] },
    { activePositions: [{ ...pos1, binanceAccountKey: 'new-account' }] },
    { activePositions: [{ ...pos1, closedCollateralApyRaw: '1' }] },
  ]) assert.notEqual(buildClosePreviewKey({ ...closeState, ...delta }, intent), key);
  assert.equal(buildClosePreviewKey({ ...closeState, updatedAt: closeState.updatedAt + 1 }, intent), key);
  assert.equal(matchesClosePreview(closeState, intent, closePreviewMock), true);
  for (const delta of [
    { vaultCollateralRaw: '160000000000000000000' }, { vaultBorrowSharesRaw: '75000000000001' },
    { vaultAddress: 'other' }, { positionId: null }, { closeRatioPct: 25 },
    { closeSnapshot: undefined }, { closeSnapshot: 'invalid' },
    { resolvedWithdrawApyRaw: '40000000000000000001' }, { resolvedRepayShares: '75000000000001' },
    { resolvedRepayShares: '-1' }, { resolvedRepayShares: null },
  ]) assert.equal(matchesClosePreview(closeState, intent, { ...closePreviewMock, ...delta }), false);
  for (const ratio of [25, 50] as const) {
    for (const [positionId, remaining, expectedBase] of [
      [null, 40n, 80n], [pos1.id, 110n, 80n], [pos1.id, 57n, 57n], [pos1.id, 1n, 1n],
    ] as const) {
      const vault = 80n * 10n ** 18n + 7n;
      const rem = remaining === 1n ? 1n : remaining * 10n ** 18n + 7n;
      const partial = structuredClone(closeState);
      partial.wallet.onchain!.positionState!.collateral = vault.toString();
      partial.activePositions[0]!.collateralApyRaw = (rem + 100n).toString();
      partial.activePositions[0]!.closedCollateralApyRaw = '100';
      const base = expectedBase === 80n ? vault : rem;
      const desired = base * BigInt(ratio) / 100n || 1n;
      const request = { ...intent, closeMode: `ratio_${ratio}` as const, positionId };
      const preview = { ...closePreviewMock, positionId, closeRatioPct: ratio, vaultCollateralRaw: vault.toString(), resolvedWithdrawApyRaw: desired.toString() };
      assert.equal(matchesClosePreview(partial, request, preview), true);
      assert.equal(matchesClosePreview(partial, request, { ...preview, resolvedWithdrawApyRaw: (desired + 1n).toString() }), false);
    }
  }
  const closeTxt = flashLoopLiveTestCloseConfirmText(closeState, {
    closeMode: 'ratio_50',
    positionId: 'pos-live-1',
    routerPreference: 'pendle',
    preview: closePreviewMock,
  });
  assert.match(closeTxt, /50% 撤押/);
  assert.match(closeTxt, /minSellPrice/);
  assert.match(closeTxt, /预计平空 0\.12/);
  const shortOnlyTxt = flashLoopLiveTestCloseConfirmText(closeState, {
    closeMode: 'short_only',
    positionId: 'pos-live-1',
    routerPreference: 'auto',
    preview: closePreviewMock,
  });
  assert.match(shortOnlyTxt, /仅平清 Binance STRCUSDT 空单/);
  assert.match(shortOnlyTxt, /不会归还链上 Morpho 借款/);

  // 5) R3 审查回归：L216 浏览器 5 元组绑定、余额/预算/ETH/路由门禁、比例平仓 positionId 校验、链上 0 抵押拦截与静态源码护栏
  assert.match(
    flBrowserLiveStartBlocker(smallBalState.wallet, null, flashLoopLiveTestOpenBlocker(smallBalState, null, 20, 'auto')) ?? '',
    /5 元组身份|核对/,
  );
  const badHashBinding: FlashLoopVaultBinding = {
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    expectedCodeHash: '0x' + 'ff'.repeat(32),
    marketId: MARKET_ID,
  };
  assert.match(
    flBrowserLiveStartBlocker(smallBalState.wallet, badHashBinding, flashLoopLiveTestOpenBlocker(smallBalState, null, 20, 'auto')) ?? '',
    /代码指纹|不一致|绑定/,
  );
  assert.match(
    flashLoopLiveTestOpenBlocker({
      ...smallBalState,
      wallet: {
        ...smallBalState.wallet,
        onchain: {
          ...smallBalState.wallet.onchain!,
          vaultState: { ...smallBalState.wallet.onchain!.vaultState!, remainingEquityBudget: '4000000' },
        },
      },
    }, null, 20, 'auto') ?? '',
    /剩余本金预算/,
  );
  assert.match(
    flashLoopLiveTestOpenBlocker({
      ...smallBalState,
      wallet: {
        ...smallBalState.wallet,
        onchain: {
          ...smallBalState.wallet.onchain!,
          positionState: { ...smallBalState.wallet.onchain!.positionState!, loanBalance: '4000000' },
        },
      },
    }, null, 20, 'auto') ?? '',
    /余额.*低于试单本金下限/,
  );
  assert.match(
    flashLoopLiveTestOpenBlocker({
      ...smallBalState,
      wallet: {
        ...smallBalState.wallet,
        onchain: {
          ...smallBalState.wallet.onchain!,
          operatorEthWei: '1000000000000000', // 0.001 ETH < minEthGas
        },
      },
    }, null, 20, 'auto') ?? '',
    /ETH 余额低于警戒下限/,
  );
  assert.match(
    flashLoopLiveTestOpenBlocker({
      ...smallBalState,
      wallet: {
        ...smallBalState.wallet,
        onchain: {
          ...smallBalState.wallet.onchain!,
          curveNgAllowed: false,
        },
      },
    }, null, 20, 'curve_ng') ?? '',
    /白名单|路由/,
  );

  // 平仓门禁：paused、链上 0 抵押（即使 activePositions 非空）、ratio_25/ratio_50 失效或 hedging positionId
  assert.match(
    flashLoopLiveTestCloseBlocker({
      ...closeState,
      wallet: {
        ...closeState.wallet,
        onchain: {
          ...closeState.wallet.onchain!,
          vaultState: { ...closeState.wallet.onchain!.vaultState!, paused: true },
        },
      },
    }, null, { closeMode: 'all' }) ?? '',
    /paused = true/,
  );
  assert.match(
    flashLoopLiveTestCloseBlocker({
      ...closeState,
      wallet: {
        ...closeState.wallet,
        onchain: {
          ...closeState.wallet.onchain!,
          positionState: { ...closeState.wallet.onchain!.positionState!, collateral: '0' },
        },
      },
    }, null, { closeMode: 'custom', customWithdrawApy: '10', customRepayShares: '1000' }) ?? '',
    /仅平清空单/,
  );
  assert.match(
    flashLoopLiveTestCloseBlocker(closeState, null, { closeMode: 'ratio_25', positionId: 'pos-missing' }) ?? '',
    /不存在或已结清/,
  );
  assert.match(
    flashLoopLiveTestCloseBlocker({
      ...closeState,
      activePositions: [{ ...pos1, status: 'hedging' }],
    }, null, { closeMode: 'ratio_50', positionId: 'pos-live-1' }) ?? '',
    /正在执行 STRC 开空对冲/,
  );

  // 静态源码护栏：ApyxFlashLoopTab.tsx 试单闭环保持 L216、应急只读隔离、危险确认框、18d 全精度与并发防重入锁
  const flTabSrc = readFileSync(join(process.cwd(), 'web', 'src', 'ApyxFlashLoopTab.tsx'), 'utf8');
  assert.match(flTabSrc, /flBrowserLiveStartBlocker\([\s\S]*?flashLoopLiveTestOpenBlocker/);
  assert.match(flTabSrc, /forceOfflineConsoleRef\.current/);
  assert.match(flTabSrc, /tone:\s*'danger'/);
  assert.match(flTabSrc, /formatRawToken\(rawToString\(ps\.collateral\),\s*18,\s*18\)/);
  assert.match(flTabSrc, /liveTestActionLockRef/);
  assert.match(flTabSrc, /matchesClosePreview\(syncedState, closeIntent, res\)/);
  assert.match(flTabSrc, /matchesClosePreview\(cur, closeIntent, preview\)/);
  assert.match(flTabSrc, /unmountAbortRef/);
  assert.match(flTabSrc, /buildOpenPreviewKey\(beforeState,/);
  assert.match(flTabSrc, /buildClosePreviewKey\(\s*beforeState,/);
  const openHandlerIdx = flTabSrc.indexOf('const handleLiveTestOpen = async () => {');
  const closeHandlerIdx = flTabSrc.indexOf('const handleLiveTestClose = async () => {');
  assert.ok(openHandlerIdx > 0 && closeHandlerIdx > openHandlerIdx);
  const openHandlerBody = flTabSrc.slice(openHandlerIdx, closeHandlerIdx);
  const closeHandlerEndIdx = flTabSrc.indexOf('\n  const ', closeHandlerIdx + 40);
  const closeHandlerBody = flTabSrc.slice(closeHandlerIdx, closeHandlerEndIdx > closeHandlerIdx ? closeHandlerEndIdx : closeHandlerIdx + 8000);
  assert.match(openHandlerBody, /liveTestOpenPreview\.key === beforeOpenKey/);
  assert.doesNotMatch(openHandlerBody, /liveTestOpenPreview\.key === liveTestOpenKey/);
  assert.match(closeHandlerBody, /liveTestClosePreview\.key === beforeCloseKey/);
  assert.doesNotMatch(closeHandlerBody, /liveTestClosePreview\.key === liveTestCloseKey/);
});
