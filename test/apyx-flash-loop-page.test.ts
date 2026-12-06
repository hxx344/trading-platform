import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { APYX_CONTRACTS } from '../src/apyx/contracts.ts';
import {
  DEFAULT_FLASH_LOOP_GUARD_CONFIG,
  FLASH_LOOP_GUARD_BOUNDS,
} from '../src/apyx/flash-loop-deploy.ts';
import {
  computeRealAnchorLtvCapBps,
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_CONFIG_BOUNDS,
  validateFlashLoopConfig,
} from '../src/apyx/flash-loop-types.ts';
import { buildFlashLoopOwnerCalldata, serializeFlashLoopGuardConfig } from '../src/apyx/flash-loop-wallet.ts';
import { APYX_TABS, apyxHref } from '../web/src/apyx-exec-form.ts';
import {
  buildFlClaimUnlockRequest,
  buildFlOwnerDeLoopRequest,
  buildFlQuickDepositRequest,
  buildFlQuickWithdrawRequest,
  buildFlRouterToggleRequest,
  buildFlStartUnlockRequest,
  buildFlashLoopOwnerCalldataRequest,
  buildFlashLoopRpcPatch,
  buildFlashLoopSafeTxBuilderJson,
  computeRemainingShortQty,
  computeRouteSlippageBps,
  computeUnlockReceiptFeeInfo,
  DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  FLASH_LOOP_DEPLOY_REDEPLOY_AFTER_MS,
  FLASH_LOOP_GUARD_UI_BOUNDS,
  FLASH_LOOP_OWNER_ACTIONS,
  flashLoopConfigToDraft,
  flashLoopDeLoopBlocker,
  flashLoopDeLoopConfirmText,
  flashLoopDeployBlocker,
  flashLoopDeployConfirmText,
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
  parseBuilderSummaryBadge,
  parseOptionalFiniteNumber,
  previewFlashLoopLeverage,
  resolveFlashLoopDeLoopMode,
  validateFlashLoopBindDraft,
  validateFlashLoopConfigDraft,
  validateFlashLoopGuardDraft,
  validateFlashLoopStageDraft,
  ZERO_ETH_ADDRESS,
  type FlashLoopOwnerCalldataDraft,
  type FlashLoopSetupView,
  type FlashLoopStateView,
} from '../web/src/apyx-flash-loop-form.ts';
import {
  clearPendingBrowserTx,
  readPendingBrowserTx,
  savePendingBrowserTx,
} from '../web/src/eth-browser-wallet.ts';
import { parseRoute } from '../web/src/route-parse.ts';

const VAULT_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const OWNER_ADDR = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const OP_ADDR = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
const NEW_OWNER_ADDR = '0xcccccccccccccccccccccccccccccccccccccccc';
const DUMMY_PK = '22'.repeat(32);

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
        codeVerified: true,
        codeHashMismatch: false,
        operatorMatches: true,
        ownerSeparationOk: true,
        vaultEthWei: '0',
        vaultState: {
          owner: OWNER_ADDR,
          pendingOwner: ZERO_ETH_ADDRESS,
          operator: OP_ADDR,
          paused: false,
          minOracleCr: '70000000',
          maxOracleCr: '100000000',
          maxOracleStaleSec: 604800,
          ownerMaxBuyPrice: '92000000',
          minBuyDiscountBps: 800,
          ownerMaxLtvBps: 6800,
          ownerMaxTotalDebtUsdc: '50000000000',
          maxEquityPerTxUsdc: '20000000000',
          allowOperatorDeLoop: true,
          ownerMinSellPrice: '94000000',
          minSellCrRatioBps: 9400,
          maxEquityTopUpPerTxUsdc: '2000000000',
          allowParaswapRouter: true,
          allowPendleRouter: true,
          maxVaultRate: '3000000000000000000',
        },
        positionState: {
          collateralApy: '0',
          borrowShares: '0',
          debtUsdc: '0',
          oraclePrice: '1305600000000000000000000',
          vaultRate: '1469600000000000000',
          cr: '88841400',
          crValid: true,
          ltvBps: 0,
          healthFactor1e4: '0',
          usdcBalance: '5000000000',
          apyBalance: '0',
          apxBalance: '0',
          morphoAvailableUsdc: '250000000000',
        },
        checkedAt: 1_800_000_000_000,
        error: null,
      },
      setup: null,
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
  const nineBuilders = Array.from({ length: 9 }, (_, i) => `https://b${i}.example.com`).join('\n');
  assert.equal(validateFlashLoopConfigDraft({ ...defaultDraft, builderEndpointsText: nineBuilders }).ok, false);
  // 确认策略配置不包含 wsRpcUrl（仅存于 0o600 钱包/暂存文件）
  assert.equal('wsRpcUrl' in defaultDraft, false);
});

test('金库 GuardConfig 护栏常数与后端 FLASH_LOOP_GUARD_BOUNDS 逐项 1:1 同步且跨边隔离一致', () => {
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.minOracleCrMinRaw, FLASH_LOOP_GUARD_BOUNDS.minOracleCrMin);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.minOracleCrMaxRaw, FLASH_LOOP_GUARD_BOUNDS.minOracleCrMax);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxOracleStaleSecMin, FLASH_LOOP_GUARD_BOUNDS.maxOracleStaleSecMin);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxOracleStaleSecMax, FLASH_LOOP_GUARD_BOUNDS.maxOracleStaleSecMax);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.ownerMaxLtvBpsMin, FLASH_LOOP_GUARD_BOUNDS.ownerMaxLtvBpsMin);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.ownerMaxLtvBpsMax, FLASH_LOOP_GUARD_BOUNDS.ownerMaxLtvBpsMax);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.ownerMaxTotalDebtUsdcMaxRaw, FLASH_LOOP_GUARD_BOUNDS.ownerMaxTotalDebtUsdcMax);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxVaultRateMinRaw, FLASH_LOOP_GUARD_BOUNDS.maxVaultRateMin);
  assert.equal(FLASH_LOOP_GUARD_UI_BOUNDS.maxVaultRateMaxRaw, FLASH_LOOP_GUARD_BOUNDS.maxVaultRateMax);

  const defaultCheck = validateFlashLoopGuardDraft(DEFAULT_FLASH_LOOP_GUARD_DRAFT);
  assert.equal(defaultCheck.ok, true);
  if (defaultCheck.ok) {
    assert.deepEqual(defaultCheck.guardConfig, serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG));
    const roundTrip = guardDraftFromFlashLoopSerialized(defaultCheck.guardConfig);
    assert.equal(validateFlashLoopGuardDraft(roundTrip).ok, true);
  }

  // 开启 allowOperatorDeLoop 时强制跨边隔离
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, allowOperatorDeLoop: true, ownerMaxBuyPrice: '0.94', ownerMinSellPrice: '0.94' }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, allowOperatorDeLoop: true, minBuyDiscountBps: '800', minSellCrRatioBps: '9200' }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopGuardDraft({ ...DEFAULT_FLASH_LOOP_GUARD_DRAFT, allowOperatorDeLoop: false, ownerMaxBuyPrice: '0.95', ownerMinSellPrice: '0.94' }).ok,
    true,
  );
  assert.match(flashLoopGuardSummary(serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG)), /LTV ≤ 68%/);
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

test('一键部署暂存、绑定校验、部署阻断与全部 18 项冷钱包 Owner Calldata + Safe JSON 对齐后端', () => {
  const stageOk = validateFlashLoopStageDraft({
    expectedOwner: OWNER_ADDR,
    operatorPrivateKey: DUMMY_PK,
    rpcUrl: 'https://eth.example.com',
    wsRpcUrl: 'wss://eth.example.com/ws',
    guard: DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  });
  assert.equal(stageOk.ok, true);
  assert.equal(
    validateFlashLoopStageDraft({
      expectedOwner: ZERO_ETH_ADDRESS,
      operatorPrivateKey: DUMMY_PK,
      rpcUrl: '',
      wsRpcUrl: '',
      guard: DEFAULT_FLASH_LOOP_GUARD_DRAFT,
    }).ok,
    false,
  );

  const bindOk = validateFlashLoopBindDraft({
    vaultAddress: VAULT_ADDR,
    operatorPrivateKey: DUMMY_PK,
    expectedOwner: OWNER_ADDR,
    rpcUrl: '',
    wsRpcUrl: '',
  });
  assert.equal(bindOk.ok, true);
  assert.equal(
    validateFlashLoopBindDraft({
      vaultAddress: VAULT_ADDR,
      operatorPrivateKey: DUMMY_PK,
      expectedOwner: VAULT_ADDR,
      rpcUrl: '',
      wsRpcUrl: '',
    }).ok,
    false,
  );

  const setup: FlashLoopSetupView = {
    stage: 'staged',
    operatorAddress: OP_ADDR,
    expectedOwner: OWNER_ADDR,
    flashbotsIdentityAddress: '0xdddddddddddddddddddddddddddddddddddddddd',
    guardConfig: serializeFlashLoopGuardConfig(DEFAULT_FLASH_LOOP_GUARD_CONFIG),
    rpcHost: 'eth.example.com',
    wsRpcHost: 'ws.example.com',
    customRpc: true,
    checkedAt: 1_800_000_000_000,
    ethWei: '200000000000000000',
    nonce: 0,
    estDeployGas: '5500000',
    estDeployFeeWei: '120000000000000000',
    gasEstimated: true,
    rpcError: null,
    deploy: null,
    deployError: null,
  };
  assert.equal(flashLoopDeployBlocker(setup, 1_800_000_010_000, null), null);
  assert.match(flashLoopDeployConfirmText(setup), /ApyxFlashLoopVault/);
  assert.match(
    flashLoopDeployBlocker(
      {
        ...setup,
        stage: 'deploying',
        deploy: {
          nonce: 0,
          hash: `0x${'ab'.repeat(32)}`,
          expectedVaultAddress: VAULT_ADDR,
          gasLimit: '5500000',
          maxFeePerGas: '20000000000',
          maxPriorityFeePerGas: '2000000000',
          at: 1_800_000_000_000,
        },
      },
      1_800_000_060_000,
      null,
    ) ?? '',
    /等待主网确认/,
  );
  assert.equal(
    flashLoopDeployBlocker(
      {
        ...setup,
        stage: 'deploying',
        deploy: {
          nonce: 0,
          hash: `0x${'ab'.repeat(32)}`,
          expectedVaultAddress: VAULT_ADDR,
          gasLimit: '5500000',
          maxFeePerGas: '20000000000',
          maxPriorityFeePerGas: '2000000000',
          at: 1_800_000_000_000,
        },
      },
      1_800_000_000_000 + FLASH_LOOP_DEPLOY_REDEPLOY_AFTER_MS,
      null,
    ),
    null,
  );

  // 全部 18 项 Owner Calldata 经 buildFlashLoopOwnerCalldataRequest 直连后端 buildFlashLoopOwnerCalldata 验证
  const baseDraft: FlashLoopOwnerCalldataDraft = {
    action: 'setGuardConfig',
    vaultAddress: VAULT_ADDR,
    owner: OWNER_ADDR,
    operator: OP_ADDR,
    newOperator: ZERO_ETH_ADDRESS,
    newOwner: NEW_OWNER_ADDR,
    depositUsdcAmount: '2500',
    allowParaswap: true,
    allowPendle: false,
    repayAssetsUsdc: '1000',
    repayShares: '500000000000',
    repayBy: 'assets',
    withdrawCollateralApy: '500',
    minUsdcOut: '600',
    routerMode: 'direct',
    routerData: '0x',
    deadlineBlock: '25000120',
    unlockApyAmount: '200',
    unlockTokenId: '42',
    tokenAddress: APYX_CONTRACTS.usdc,
    to: OWNER_ADDR,
    amountRaw: '100000000',
    amountWei: '100000000000000000',
    guard: DEFAULT_FLASH_LOOP_GUARD_DRAFT,
  };
  assert.equal(FLASH_LOOP_OWNER_ACTIONS.length, 18);
  for (const item of FLASH_LOOP_OWNER_ACTIONS) {
    const req = buildFlashLoopOwnerCalldataRequest({ ...baseDraft, action: item.id });
    assert.equal(req.ok, true, `action=${item.id} 应通过前端校验`);
    if (req.ok) {
      const reply = buildFlashLoopOwnerCalldata(req.body, { vaultAddress: VAULT_ADDR, operatorAddress: OP_ADDR });
      assert.ok(reply.data.startsWith('0x') && reply.data.length >= 10);
      const rawJson = JSON.parse(formatFlashLoopCalldataJson(reply)) as { to: string | null; value: string; data: string };
      assert.equal(rawJson.value, '0');
      const safeRes = buildFlashLoopSafeTxBuilderJson(reply, { createdAt: 1_800_000_000_000 });
      if (item.id === 'deploy') {
        assert.equal(safeRes.ok, false);
      } else {
        assert.equal(safeRes.ok, true);
        if (safeRes.ok) {
          const parsedSafe = JSON.parse(safeRes.json) as { version: string; chainId: string; transactions: { to: string; data: string }[] };
          assert.equal(parsedSafe.version, '1.0');
          assert.equal(parsedSafe.chainId, '1');
          assert.equal(parsedSafe.transactions[0]!.to, reply.to);
          assert.equal(parsedSafe.transactions[0]!.data, reply.data);
        }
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

  const qRt = buildFlRouterToggleRequest(VAULT_ADDR, true, false);
  assert.equal(qRt.ok, true);
  if (qRt.ok) assert.equal(buildFlashLoopOwnerCalldata(qRt.body).method, 'setRouterEnabled(bool,bool)');

  const qEsc = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    routerMode: 'direct',
    deadlineBlock: '25000200',
  });
  assert.equal(qEsc.ok, true);
  if (qEsc.ok) assert.equal(buildFlashLoopOwnerCalldata(qEsc.body).method, 'ownerDeLoop(uint256,uint256,uint256,uint8,bytes,uint256)');

  const qStartUl = buildFlStartUnlockRequest(VAULT_ADDR, '150');
  assert.equal(qStartUl.ok, true);
  if (qStartUl.ok) assert.equal(buildFlashLoopOwnerCalldata(qStartUl.body).method, 'ownerStartUnlock(uint256)');

  const qClaimUl = buildFlClaimUnlockRequest(VAULT_ADDR, '42', OWNER_ADDR);
  assert.equal(qClaimUl.ok, true);
  if (qClaimUl.ok) assert.equal(buildFlashLoopOwnerCalldata(qClaimUl.body).method, 'ownerClaimUnlock(uint256,address)');
});

test('实盘启动预检、3 步清单、二次确认文案、UnlockReceipt 3–20 天费率与 CSP 静态门禁', () => {
  const ready = makeReadyState();
  assert.equal(flashLoopLiveStartBlocker(ready, null), null);
  assert.equal(flashLoopReadyChecklist(ready).allDone, true);

  assert.match(flashLoopLiveStartConfirmText(ready), /ApyxFlashLoopVault|循环贷金库/);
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

  // 严格 CSP 静态门禁：ApyxFlashLoopTab.tsx 零内联 style=、零 <script、零 <img
  const tsxRaw = readFileSync(join(process.cwd(), 'web/src/ApyxFlashLoopTab.tsx'), 'utf8');
  const tsxCode = tsxRaw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.equal(/\bstyle\s*=/.test(tsxCode), false, '禁止内联 style= 属性');
  assert.equal(/<script\b/i.test(tsxCode), false, '禁止内联 <script> 标签');
  assert.equal(/<img\b/i.test(tsxCode), false, '禁止 <img> 标签（严守 img-src self CSP）');

  // DomainTradeRecovery 登记全部 10 项 fl-* 编号写操作（含 fl-reset-reverts）
  const recoveryRaw = readFileSync(join(process.cwd(), 'web/src/DomainTradeRecovery.tsx'), 'utf8');
  for (const op of [
    'fl-config', 'fl-start', 'fl-pause', 'fl-stop', 'fl-trigger',
    'fl-deloop', 'fl-emergency-pause', 'fl-vault-deploy', 'fl-dismiss', 'fl-reset-reverts',
  ]) {
    assert.ok(recoveryRaw.includes(`'${op}'`), `DomainTradeRecovery 应登记 ${op}`);
  }
});

test('R3 审查回归：ownerDeLoop 零还债拦截、部分 RPC 更新、Builder 数组回执、命名空间隔离与工具函数', () => {
  // P0-1: 有负债时 repayShares = 0 必须硬拦截，显式 allowZeroRepay 或无债时放行
  const blockedZeroRepay = buildFlOwnerDeLoopRequest({
    vaultAddress: VAULT_ADDR,
    repayShares: '0',
    withdrawCollateralApy: '100',
    minUsdcOut: '110',
    routerMode: 'direct',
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
    routerMode: 'direct',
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
    routerMode: 'direct',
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
    routerMode: 'direct',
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
    routerMode: 'direct',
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
        positionState: { ...liveReady.wallet.onchain!.positionState!, collateralApy: '500000000000000000000' },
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
    validateFlashLoopStageDraft({
      expectedOwner: OWNER_ADDR,
      operatorPrivateKey: DUMMY_PK,
      rpcUrl: 'http://public-rpc.example.com',
      wsRpcUrl: '',
      guard: DEFAULT_FLASH_LOOP_GUARD_DRAFT,
    }).ok,
    false,
  );
  assert.equal(
    validateFlashLoopBindDraft({
      vaultAddress: VAULT_ADDR,
      operatorPrivateKey: DUMMY_PK,
      expectedOwner: OWNER_ADDR,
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
