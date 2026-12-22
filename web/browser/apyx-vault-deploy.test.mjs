// Apyx 一键部署金库（CoW + 循环贷）自动生成热钱包与部署后自动绑定真实无头 Chrome 验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { Interface } from 'ethers/abi';
import { getCreateAddress } from 'ethers/address';
import { keccak256 } from 'ethers/crypto';
import { computeAddress } from 'ethers/transaction';
import { APYX_CONTRACTS, COW_CONTRACTS } from '../../src/apyx/contracts.ts';
import { DEFAULT_APYX_EXEC_CONFIG } from '../../src/apyx/exec-types.ts';
import { DEFAULT_FLASH_LOOP_CONFIG, FLASH_LOOP_CONTRACTS, MORPHO_APY_USDC_LLTV_18 } from '../../src/apyx/flash-loop-types.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { makeAlertsSnapshot } from '../../test/helpers/apyx-fixtures.ts';
import { FLASH_LOOP_BINDING_STORAGE_KEY } from '../src/apyx-flash-loop-binding.ts';
import { VAULT_BINDING_STORAGE_KEY } from '../src/apyx-vault-binding.ts';
import { VAULT_DEPLOY_CONSTRUCTOR_TYPES } from '../src/apyx-vault-deploy.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

const COLD_OWNER = '0x1111111111111111111111111111111111111111';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const RUNTIME = '0x600160005260206000f3';
const RUNTIME_HASH = keccak256(RUNTIME).toLowerCase();

function makeArtifactJson(kind) {
  const iface = new Interface([`constructor(${VAULT_DEPLOY_CONSTRUCTOR_TYPES[kind]})`, 'function ping() view returns (uint256)']);
  return JSON.stringify({
    name: kind === 'cow' ? 'CowSignerVault' : 'MorphoLoopVault',
    abi: JSON.parse(iface.formatJson()),
    creation: `0x60aa60bb${RUNTIME.slice(2)}`,
    runtime: RUNTIME,
    runtimeCodeHash: RUNTIME_HASH,
    immutables: [],
  });
}

function makeSnapshot(now) {
  return makeAlertsSnapshot({ at: now });
}

function makeExecState(bound, now) {
  const configured = Boolean(bound);
  return {
    available: true,
    mode: 'observe',
    status: 'stopped',
    sessionId: null,
    bootRecovered: true,
    bootRecoveryError: null,
    haltReason: null,
    cooldownUntil: null,
    cooldownReason: null,
    blockReason: null,
    config: { ...DEFAULT_APYX_EXEC_CONFIG, minEthGas: 0 },
    configRevision: 3,
    configUpdatedAt: now,
    anchor: {
      ok: true, anchorCr: 0.99, cappedCr: 0.99, liveEstimatedCr: 0.99, strcAdjusted: false, reason: null,
      strcRefPrice: 100, strcSource: 'binance_connector', strcDrop1mPct: 0, strcDrop5mPct: 0, curveApxSpotSell: 0.98,
    },
    tierPreviews: [],
    wallet: configured ? {
      configured: true,
      mode: 'vault',
      address: bound.vaultAddress,
      tradingAddress: bound.vaultAddress,
      operatorAddress: bound.operator,
      vaultAddress: bound.vaultAddress,
      expectedCodeHash: bound.expectedCodeHash,
      domainName: bound.domainName,
      domainVersion: bound.domainVersion,
      expectedOwner: bound.expectedOwner,
      approveSupported: false,
      rpcHost: 'eth.example.com',
      customRpc: false,
      error: null,
      onchain: {
        address: bound.vaultAddress,
        chainId: 1,
        blockNumber: 25_000_000,
        blockTimestamp: now,
        nonce: 0,
        ethWei: '0',
        usdcBalanceRaw: '0',
        apxBalanceRaw: '0',
        usdcAllowanceRaw: '0',
        apxAllowanceRaw: '0',
        checkedAt: now,
      },
      vault: {
        vaultAddress: bound.vaultAddress,
        expectedCodeHash: bound.expectedCodeHash,
        codeHashActual: bound.expectedCodeHash,
        codeVerified: true,
        codeHashMismatch: false,
        codeMissing: false,
        stateReadUnauthorized: false,
        owner: bound.expectedOwner,
        pendingOwner: ZERO_ADDR,
        operator: bound.operator,
        operatorMatches: true,
        ownerSeparationOk: true,
        paused: false,
        orderEpoch: '1',
        settlement: COW_CONTRACTS.settlement.toLowerCase(),
        vaultRelayer: COW_CONTRACTS.vaultRelayer.toLowerCase(),
        quoteToken: APYX_CONTRACTS.usdc.toLowerCase(),
        baseToken: APYX_CONTRACTS.apxUsd.toLowerCase(),
        protocolMatches: true,
        pairMatches: true,
        domainMatches: true,
        maxBuyPriceRaw: '92000000',
        minSellPriceRaw: '94000000',
        maxOrderDuration: 600,
        allowSellOrders: false,
        vaultEthWei: '0',
        checkedAt: now,
        error: null,
      },
      onchainError: null,
      pendingApproves: [],
      recentApproves: [],
      pendingVaultTxs: [],
      recentVaultTxs: [],
    } : {
      configured: false,
      mode: 'vault',
      address: null,
      tradingAddress: null,
      operatorAddress: null,
      vaultAddress: null,
      expectedCodeHash: null,
      domainName: null,
      domainVersion: null,
      expectedOwner: null,
      approveSupported: false,
      rpcHost: null,
      customRpc: false,
      error: null,
      onchain: null,
      vault: null,
      onchainError: null,
      pendingApproves: [],
      recentApproves: [],
      pendingVaultTxs: [],
      recentVaultTxs: [],
    },
    binance: { configured: false, accountId: null, accountMode: null, symbol: 'STRCUSDT', rules: null, book: null, l205BlockedReason: null },
    summary: {
      activeOrderCount: 0, activeBuyNotionalUsdc: 0, grossBuyNotionalUsdc: 0, rolloverOrderCount: 0,
      openPositionCount: 0, attentionPositionCount: 0, heldApxUsd: 0, heldCostUsdc: 0,
      netShortStrcQty: '0', todayRealizedPnlUsd: 0, remainingBudgetUsdc: 3000,
    },
    liveReady: false,
    liveBlockers: [],
    activeOrders: [],
    recentOrders: [],
    activePositions: [],
    recentHedges: [],
    updatedAt: now,
  };
}

function makeFlashState(bound, now) {
  const configured = Boolean(bound);
  return {
    status: 'stopped',
    mode: 'observe',
    sessionId: '11111111-1111-4111-8111-111111111111',
    revision: 4,
    haltReason: null,
    lastError: null,
    lastBlockNumber: 25_000_100,
    lastTickAt: now,
    updatedAt: now,
    config: { ...DEFAULT_FLASH_LOOP_CONFIG },
    watcher: {
      state: 'idle', wsConfigured: false, wsConnected: false, fallbackPolling: false,
      lastBlockNumber: 25_000_100, lastBlockAt: now, lastSource: 'http', reconnectAttempts: 0, lastError: null,
    },
    wallet: configured ? {
      configured: true,
      vaultAddress: bound.vaultAddress,
      operatorAddress: bound.operator,
      expectedOwner: bound.expectedOwner,
      expectedCodeHash: bound.expectedCodeHash,
      marketId: bound.marketId,
      rpcHost: 'eth.example.com',
      wsRpcHost: null,
      flashbotsIdentityAddress: '0xdddddddddddddddddddddddddddddddddddddddd',
      onchain: {
        chainId: 1,
        blockNumber: 25_000_100,
        blockTimestamp: now,
        baseFeePerGasWei: '15000000000',
        operatorAddress: bound.operator,
        operatorNonce: 0,
        operatorEthWei: '0',
        vaultAddress: bound.vaultAddress,
        expectedCodeHash: bound.expectedCodeHash,
        codeHashActual: bound.expectedCodeHash,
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
        cappedCr1e8: '99000000',
        cappedCrUpdatedAtMs: now,
        vaultState: {
          owner: bound.expectedOwner,
          pendingOwner: ZERO_ADDR,
          operator: bound.operator,
          paused: false,
          morpho: APYX_CONTRACTS.morphoBlue.toLowerCase(),
          marketId: bound.marketId,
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
          collateral: '0', borrowShares: '0', debt: '0', oraclePrice: '1305600000000000000000000',
          ltvBps: 0, healthFactor1e4: '0', loanBalance: '0', collateralBalance: '0', morphoAvailableLoan: '250000000000',
        },
        checkedAt: now,
        error: null,
      },
      lastError: null,
    } : {
      configured: false,
      vaultAddress: null,
      operatorAddress: null,
      expectedOwner: null,
      expectedCodeHash: null,
      marketId: null,
      rpcHost: null,
      wsRpcHost: null,
      flashbotsIdentityAddress: null,
      onchain: null,
      lastError: null,
    },
    binance: { configured: false, account: null, symbol: 'STRCUSDT', externalConflict: null },
    morpho: { availableUsdc: 250_000, utilization: 0.88, borrowApy: 0.145, oraclePrice: 1.3056, vaultRate: 1.4696 },
    anchor: {
      cappedCr: 0.99, liveEstimatedCr: 0.985, effectiveAnchorCr: 0.985, offHours: false,
      apxSpotPrice: 0.98, apySpotPrice: 1.42, discountPct: 1.5, realAnchorLtvCapBps: 6800,
    },
    latestQuote: null,
    activePositions: [],
    recentTxs: [],
    unlocks: [],
    stats: { totalOpens: 0, totalDeLoops: 0, consecutiveReverts: 0, totalRealizedPnlUsdc: 0 },
    blockers: [],
  };
}

function makeStubModule(handlers) {
  const now = Date.now();
  return {
    key: 'apyx',
    enabled: () => true,
    routes: [
      { method: 'GET', path: '/api/apyx', handle: async () => (handlers.onSnapshot ? handlers.onSnapshot(now) : { status: 200, body: makeSnapshot(now) }) },
      {
        method: 'GET',
        path: '/api/apyx/history',
        handle: () => {
          const snap = makeSnapshot(now);
          return {
            status: 200,
            body: {
              range: '7d',
              from: now - 7 * 86_400_000,
              to: now,
              generatedAt: now,
              storage: snap.storage,
              reference: snap.reference,
              samples: [],
              oracleRounds: [],
            },
          };
        },
      },
      { method: 'GET', path: '/api/apyx/exec/state', handle: () => (handlers.onCowState ? handlers.onCowState(now) : { status: 200, body: makeExecState(handlers.getCowBound(), now) }) },
      { method: 'GET', path: '/api/apyx/exec/events', handle: () => ({ status: 200, body: { events: [] } }) },
      { method: 'GET', path: '/api/apyx/flash-loop/state', handle: () => (handlers.onFlashState ? handlers.onFlashState(now) : { status: 200, body: makeFlashState(handlers.getLoopBound(), now) }) },
      { method: 'GET', path: '/api/apyx/flash-loop/events', handle: () => ({ status: 200, body: { events: [] } }) },
      { method: 'POST', path: '/api/apyx/exec/wallet/setup', handle: async ctx => handlers.onCowSetup(await ctx.readJson()) },
      { method: 'POST', path: '/api/apyx/flash-loop/wallet/setup', handle: async ctx => handlers.onLoopSetup(await ctx.readJson()) },
      ...(handlers.onFlashConfig ? [{ method: 'POST', path: '/api/apyx/flash-loop/config', handle: async ctx => handlers.onFlashConfig(await ctx.readJson()) }] : []),
      ...(handlers.extraRoutes ?? []),
    ],
    fallbacks: [],
  };
}

async function checkApyxLayout(page, label) {
  const metrics = await page.evaluate(() => ({
    overflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    styled: document.querySelectorAll('[style]').length,
  }));
  assert.equal(metrics.styled, 0, `${label}: 严禁在 Apyx 页面出现内联 style=`);
  assert.equal(metrics.overflow, 0, `${label}: 出现横向溢出 ${metrics.overflow}px`);
}

async function injectMockColdWallet(page, { account, nonce, txHash, deployedAddress, runtimeCode, preconnected = false }) {
  await page.addInitScript(({ account, nonce, txHash, deployedAddress, runtimeCode, preconnected }) => {
    let connected = preconnected;
    let sent = false;
    const provider = {
      async request({ method }) {
        if (method === 'eth_chainId') return '0x1';
        if (method === 'eth_requestAccounts') { connected = true; return [account]; }
        if (method === 'eth_accounts') return connected ? [account] : [];
        if (method === 'eth_getTransactionCount') return '0x' + nonce.toString(16);
        if (method === 'eth_sendTransaction') {
          sent = true;
          return txHash;
        }
        if (method === 'eth_getTransactionByHash') {
          return { from: account, nonce: '0x' + nonce.toString(16) };
        }
        if (method === 'eth_getTransactionReceipt') {
          return sent || deployedAddress
            ? { status: '0x1', contractAddress: deployedAddress }
            : null;
        }
        if (method === 'eth_getCode') {
          return sent || deployedAddress ? runtimeCode : '0x';
        }
        throw new Error('mock unsupported rpc: ' + method);
      },
      on() {},
      removeListener() {},
    };
    const announce = () => {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
        detail: {
          info: { uuid: 'mock-cold-wallet', name: 'MockColdWallet', icon: '', rdns: 'io.mock.cold' },
          provider,
        },
      }));
    };
    window.addEventListener('eip6963:requestProvider', announce);
    announce();
  }, { account, nonce, txHash, deployedAddress, runtimeCode, preconnected });
}

describe('Apyx 一键部署与自动生成热钱包浏览器验收', { concurrency: 2 }, () => {
  let browser;
  before(async () => { browser = await launchBrowser(); });
  after(async () => { await browser?.close(); });

  for (const size of [viewport, mobile]) {
    test(`#247 循环贷比例平仓丢弃异代预检，同源整数仅提交一次（${size.width}）`, async t => {
      const bound = {
        vaultAddress: '0x4444444444444444444444444444444444444444',
        operator: '0x5555555555555555555555555555555555555555',
        expectedOwner: COLD_OWNER, expectedCodeHash: RUNTIME_HASH,
        marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
      };
      const state = makeFlashState(bound, Date.now());
      const ps = state.wallet.onchain.positionState;
      ps.collateral = '100000000000000000007';
      ps.borrowShares = '75000000000000000003';
      state.activePositions.push({
        id: 'pos-247', mode: 'live', status: 'hedged', createdAt: Date.now(), vaultAddress: bound.vaultAddress,
        marketId: bound.marketId, marketKey: 'apyusd-usdc', equityUsdc: 25, debtUsdc: 75, collateralApy: 80,
        collateralApyRaw: '80000000000000000007', closedCollateralApyRaw: '10000000000000000000',
        borrowSharesRaw: ps.borrowShares, hedgeQty: '0', unwoundHedgeQty: '0', routerUsed: 'pendle',
      });
      const requests = [];
      const writes = [];
      let afterPreview;
      let syncFailures = 0;
      let failedReads = 0;
      const stub = makeStubModule({
        getCowBound: () => null,
        onFlashState: () => {
          if (syncFailures > 0) {
            syncFailures--;
            failedReads++;
            return { status: 503, body: { error: 'sync_failed', message: '模拟同步失败' } };
          }
          return { status: 200, body: state };
        },
        extraRoutes: [
          { method: 'POST', path: '/api/apyx/flash-loop/live-test/preview', handle: async ctx => {
            const input = await ctx.readJson();
            requests.push(input);
            const base = input.positionId ? 70000000000000000007n : BigInt(ps.collateral);
            const preview = {
              ...input, direction: 'close', ok: true, marketKey: 'apyusd-usdc', loanSymbol: 'USDC', loanDecimals: 6,
              vaultAddress: bound.vaultAddress, vaultCollateralRaw: ps.collateral, vaultBorrowSharesRaw: ps.borrowShares,
              closeAll: false, forceCloseShortOnly: false, positionId: input.positionId ?? null,
              closeSnapshot: 'a'.repeat(64),
              resolvedWithdrawApyRaw: (base * BigInt(input.closeRatioPct) / 100n).toString(),
              resolvedRepayShares: '25400000000000000001', quotedAt: Date.now(), blockers: [], warnings: [],
            };
            await afterPreview?.();
            return { status: 200, body: preview };
          } },
          { method: 'POST', path: '/api/apyx/flash-loop/deloop', handle: async ctx => {
            writes.push(await ctx.readJson());
            state.stats.totalDeLoops++;
            return { status: 200, body: state };
          } },
        ],
      });
      const site = await serve(t, () => ({
        moduleHttp: registerModuleHttp([stub]),
        tradeRequests: {
          apyx: {
            domain: 'apyx', operations: ['fl-deloop'], writePaths: ['/api/apyx/flash-loop/deloop'],
            async read() { return { state: 'unknown' }; },
          },
        },
        shell: () => ({ modules: { apyx: true }, monitor: null }),
      }));
      const page = await openPage(t, browser, site, size);
      await page.goto(`${site.origin}/#/apyx/flash-loop`);
      await page.getByRole('tab', { name: /平仓试单/ }).click();
      const mode = page.locator('#fl-live-test-close-mode');
      const execute = page.getByRole('button', { name: '执行实盘平仓试单' });
      const preflight = page.getByRole('button', { name: '只读平仓预检' });
      const confirm = page.locator('dialog.tp-dialog').getByRole('button', { name: '确认主网实盘平仓' });
      const rejected = page.getByText(/预检与当前金库、会话、账户或持仓不一致/);
      await mode.selectOption('ratio_25');
      afterPreview = () => { ps.collateral = '200000000000000000007'; };
      await execute.click();
      await rejected.waitFor();
      assert.equal(await confirm.count(), 0);
      assert.equal(writes.length, 0);
      await checkApyxLayout(page, `#247-${size.width}`);
      await mode.selectOption('ratio_50');
      await page.locator('#fl-live-test-close-pos').selectOption('pos-247');
      afterPreview = () => { syncFailures = 1; ps.borrowShares = '75000000000000000004'; };
      await execute.click();
      await rejected.waitFor();
      assert.equal(failedReads, 1);
      assert.equal(await confirm.count(), 0);
      assert.equal(writes.length, 0);

      // 缓存分支在弹窗后重新核对，若配置版本变化则不提交。
      afterPreview = undefined;
      await preflight.click();
      await page.getByText('平仓预检通过，可执行').waitFor();
      await execute.click();
      await confirm.waitFor();
      assert.equal(requests.length, 3);
      state.revision++;
      await confirm.click();
      await page.getByText(/确认期间金库护栏/).waitFor();
      assert.equal(writes.length, 0);

      // 同源预检只提交一次，并保持超过 Number 安全整数的末位。
      if (size === viewport) {
        await mode.selectOption('ratio_25');
        await page.locator('#fl-live-test-close-pos').selectOption('');
      }
      await execute.click();
      await confirm.click();
      await page.getByText(/主网实盘平仓试单已受理/).waitFor();
      assert.equal(writes.length, 1);
      assert.equal(writes[0].withdrawApyRaw, size === viewport ? '50000000000000000001' : '35000000000000000003');
      assert.equal(writes[0].repayShares, '25400000000000000001');
      assert.equal(writes[0].expectedCloseSnapshot, 'a'.repeat(64));
      assert.equal(writes[0].closeRatioPct, size === viewport ? 25 : 50);
      assert.equal(writes[0].positionId, size === viewport ? undefined : 'pos-247');
      assert.equal(writes[0].confirmWallet, bound.vaultAddress);
      assert.equal(writes[0].expectedSessionId, state.sessionId);
    });

    test(`#264 Morpho 独立标注新鲜 RPC 估值，失效时撤下美元值（${size.width}）`, async t => {
      const stub = makeStubModule({
        getCowBound: () => null, getLoopBound: () => null,
        onSnapshot: now => {
          const snap = makeSnapshot(now);
          const row = { ...snap.morpho.markets[1], source: 'rest', label: '测试池', rpcPriceAt: now - 1_000 };
          snap.morpho.markets = [
            row, { ...row, label: '过期池', marketId: '0x' + 'ab'.repeat(32), rpcPriceAt: now - snap.staleAfterMs - 1 },
            { ...row, label: '独立价池', marketId: '0x' + 'cd'.repeat(32), rpcPriceAt: undefined },
          ];
          return { status: 200, body: snap };
        },
      });
      const site = await serve(t, () => ({
        moduleHttp: registerModuleHttp([stub]),
        shell: () => ({ modules: { apyx: true }, monitor: null }),
      }));
      const page = await openPage(t, browser, site, size);
      await page.goto(`${site.origin}/#/apyx`);
      const pool = name => page.locator('tr').filter({ hasText: name });
      await pool('测试池').getByText(/美元估值用 RPC 报价/).waitFor();
      assert.match(await pool('测试池').innerText(), /\$2\.80M/);
      assert.match(await pool('过期池').innerText(), /3\.00M apxUSD/);
      assert.doesNotMatch(await pool('过期池').innerText(), /\$|RPC 报价/);
      assert.match(await pool('独立价池').innerText(), /\$2\.80M/);
      assert.doesNotMatch(await pool('独立价池').innerText(), /RPC 报价/);
      await checkApyxLayout(page, `#264-${size.width}`);
    });
  }

  test('1280×800 与 390×844 默认 3 步一键部署、自动生成热钱包零落盘，CoW 瞬态 RPC 重试后自动绑定并展示 profile.json 下载', async t => {
    let cowBound = null;
    const cowCalls = [];
    const nonce = 7;
    const predictedVault = getCreateAddress({ from: COLD_OWNER, nonce }).toLowerCase();
    const txHash = `0x${'ab'.repeat(32)}`;

    const stub = makeStubModule({
      getCowBound: () => cowBound,
      getLoopBound: () => null,
      onCowSetup: body => {
        cowCalls.push(body);
        if (cowCalls.length === 1) {
          return { status: 409, body: { code: 'vault_code_missing', error: '节点尚未同步到新部署的金库代码' } };
        }
        const operator = computeAddress(body.operatorPrivateKey).toLowerCase();
        cowBound = {
          vaultAddress: body.vaultAddress.toLowerCase(),
          expectedOwner: body.expectedOwner.toLowerCase(),
          expectedCodeHash: body.expectedCodeHash.toLowerCase(),
          domainName: body.domainName,
          domainVersion: body.domainVersion,
          operator,
        };
        return { status: 200, body: makeExecState(cowBound, Date.now()) };
      },
      onLoopSetup: () => ({ status: 500, body: { error: 'unexpected' } }),
    });
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([stub]),
      shell: () => ({ modules: { apyx: true }, monitor: null }),
    }));

    // 1) 桌面端 1280×800
    const page = await openPage(t, browser, site, viewport);
    await page.clock.install();
    await injectMockColdWallet(page, { account: COLD_OWNER, nonce, txHash, deployedAddress: predictedVault, runtimeCode: RUNTIME });
    await page.goto(`${site.origin}/#/apyx/wallet`);
    await page.getByRole('tab', { name: '一键部署新金库' }).waitFor();
    await page.getByRole('heading', { name: '1. 选择编译产物' }).waitFor();
    await page.getByRole('heading', { name: /2\. 冷钱包/ }).waitFor();
    await page.getByRole('heading', { name: /3\. 确认并部署/ }).waitFor();

    await checkApyxLayout(page, 'cow-deploy-1280');
    const advancedOpen = await page.locator('details:has-text("高级参数（自定义 Owner")').evaluate(el => el.hasAttribute('open'));
    assert.equal(advancedOpen, false, '高级参数默认应折叠');

    // 自动生成的热钱包地址可见且未写入 localStorage / sessionStorage
    const addrPill = page.locator('.apyx-pill.apyx-mono[title^="0x"]').first();
    const firstOperator = (await addrPill.getAttribute('title'))?.trim().toLowerCase() ?? '';
    assert.match(firstOperator, /^0x[0-9a-f]{40}$/);
    const storageBefore = await page.evaluate(() => ({
      local: JSON.stringify(localStorage),
      session: JSON.stringify(sessionStorage),
    }));
    assert.equal(storageBefore.local.includes(firstOperator.slice(2)), false);
    assert.equal(storageBefore.session.includes(firstOperator.slice(2)), false);

    // 点「换一把」更新地址，点「备份私钥」可查看并隐藏
    await page.getByRole('button', { name: '换一把' }).click();
    const secondOperator = (await addrPill.getAttribute('title'))?.trim().toLowerCase() ?? '';
    assert.match(secondOperator, /^0x[0-9a-f]{40}$/);
    assert.notEqual(secondOperator, firstOperator);

    await page.getByRole('button', { name: '备份私钥' }).click();
    const revealedKey = (await page.locator('pre.apyx-code-block').textContent())?.trim() ?? '';
    assert.match(revealedKey, /^0x[0-9a-f]{64}$/);
    assert.equal(computeAddress(revealedKey).toLowerCase(), secondOperator);
    await page.getByRole('button', { name: '隐藏私钥' }).click();
    assert.equal(await page.locator('pre.apyx-code-block').count(), 0);

    // 切到「绑定已有金库」再切回，确认传统路径完整保留
    await page.getByRole('tab', { name: '绑定已有金库' }).click();
    await page.getByText('导入 profile.json').waitFor();
    await page.getByRole('tab', { name: '一键部署新金库' }).click();

    // 第 1 步上传合成编译产物，第 2 步连接冷钱包，第 3 步部署并自动绑定（第 1 次 409 滞后，自动重试第 2 次成功）
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'CowSignerVault.json',
      mimeType: 'application/json',
      buffer: Buffer.from(makeArtifactJson('cow'), 'utf8'),
    });
    await page.getByRole('button', { name: /连接 MockColdWallet/ }).click();
    await page.getByRole('button', { name: '用冷钱包部署并自动绑定' }).click();
    await page.getByRole('button', { name: '部署并自动绑定', exact: true }).click();

    await Promise.all([
      page.getByText(/新部署的 CoW 金库.*已自动绑定/).waitFor({ timeout: 10_000 }),
      (async () => {
        await page.getByText(/服务端节点尚未同步到新部署的区块/).waitFor();
        assert.equal(cowCalls.length, 1);
        await page.clock.fastForward(2_500);
      })(),
    ]);
    await page.getByRole('button', { name: '下载 profile.json' }).waitFor();
    assert.equal(cowCalls.length, 2, '应在第一次 vault_code_missing 后自动重试一次并成功');
    assert.equal(cowCalls[1].vaultAddress.toLowerCase(), predictedVault);
    assert.equal(cowCalls[1].expectedOwner.toLowerCase(), COLD_OWNER);
    assert.equal(computeAddress(cowCalls[1].operatorPrivateKey).toLowerCase(), secondOperator);
    await checkApyxLayout(page, 'cow-bound-1280');

    const storageAfter = await page.evaluate(key => ({
      pin: localStorage.getItem(key),
      all: JSON.stringify(localStorage) + JSON.stringify(sessionStorage),
    }), VAULT_BINDING_STORAGE_KEY);
    assert.ok(storageAfter.pin && storageAfter.pin.includes(predictedVault));
    assert.equal(storageAfter.all.includes(revealedKey.slice(2)), false, '热私钥绝不得写入浏览器存储');

    // 2) 移动端 390×844：检查循环贷部署页零溢出与零内联样式
    const mPage = await openPage(t, browser, site, mobile);
    await mPage.goto(`${site.origin}/#/apyx/flash-loop`);
    await mPage.getByRole('tab', { name: '一键部署新金库' }).waitFor();
    await mPage.getByRole('heading', { name: '1. 选择编译产物' }).waitFor();
    await checkApyxLayout(mPage, 'loop-deploy-390');
  });

  test('循环贷绑定失败保护内存热私钥并支持重试绑定；刷新丢失私钥后只填公参不误绑', async t => {
    let loopBound = null;
    let loopFailOnce = true;
    const loopCalls = [];
    const cowCalls = [];
    const nonce = 11;
    const predictedLoopVault = getCreateAddress({ from: COLD_OWNER, nonce }).toLowerCase();
    const txHash = `0x${'cd'.repeat(32)}`;

    const stub = makeStubModule({
      getCowBound: () => null,
      getLoopBound: () => loopBound,
      onCowSetup: body => {
        cowCalls.push(body);
        return { status: 200, body: { ok: true } };
      },
      onLoopSetup: body => {
        loopCalls.push(body);
        if (loopFailOnce) {
          loopFailOnce = false;
          return { status: 400, body: { code: 'bad_rpc', error: '自定义 RPC 无法连通' } };
        }
        const operator = computeAddress(body.operatorPrivateKey).toLowerCase();
        loopBound = {
          vaultAddress: body.vaultAddress.toLowerCase(),
          expectedOwner: body.expectedOwner.toLowerCase(),
          expectedCodeHash: body.expectedCodeHash.toLowerCase(),
          marketId: body.marketId.toLowerCase(),
          operator,
        };
        return { status: 200, body: makeFlashState(loopBound, Date.now()) };
      },
    });
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([stub]),
      shell: () => ({ modules: { apyx: true }, monitor: null }),
    }));

    // 1) 循环贷部署上链后首次绑定遇到非瞬态 400：保留内存私钥、禁用「换一把」与重复部署，点击「重试绑定」成功进入就绪态且保留「下载 profile.json」
    const page = await openPage(t, browser, site, viewport);
    await injectMockColdWallet(page, { account: COLD_OWNER, nonce, txHash, deployedAddress: predictedLoopVault, runtimeCode: RUNTIME });
    await page.goto(`${site.origin}/#/apyx/flash-loop`);
    await page.getByRole('tab', { name: '一键部署新金库' }).waitFor();
    const generatedOp = (await page.locator('.apyx-pill.apyx-mono[title^="0x"]').first().getAttribute('title'))?.trim().toLowerCase() ?? '';
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'MorphoLoopVault.json',
      mimeType: 'application/json',
      buffer: Buffer.from(makeArtifactJson('loop'), 'utf8'),
    });
    await page.getByRole('button', { name: /连接 MockColdWallet/ }).click();
    await page.getByRole('button', { name: '用冷钱包部署并自动绑定' }).click();
    await page.getByRole('button', { name: '部署并自动绑定', exact: true }).click();

    await page.getByRole('button', { name: '重试绑定' }).waitFor({ timeout: 8_000 });
    assert.equal(loopCalls.length, 1);
    assert.equal(await page.getByRole('button', { name: '换一把' }).isDisabled(), true, '待补绑时应锁定热钱包不可换一把');
    assert.equal(await page.getByRole('button', { name: '用冷钱包部署并自动绑定' }).isDisabled(), true, '待补绑时应禁止误点重复部署');

    await page.getByRole('button', { name: '重试绑定' }).click();
    await page.getByText(/新部署的循环贷金库.*已自动绑定/).waitFor({ timeout: 8_000 });
    await page.getByRole('button', { name: '下载 profile.json' }).waitFor();
    assert.equal(loopCalls.length, 2);
    assert.equal(loopCalls[1].vaultAddress.toLowerCase(), predictedLoopVault);
    assert.equal(computeAddress(loopCalls[1].operatorPrivateKey).toLowerCase(), generatedOp);
    await checkApyxLayout(page, 'loop-bound-1280');

    // 2) 刷新页面后内存热私钥已丢失（在途记录的 Operator 与新生成的不同）：核对通过后绝不自动发绑定请求，改为引导前往手动补填私钥
    const oldOp = '0x2222222222222222222222222222222222222222';
    const pendingVault = getCreateAddress({ from: COLD_OWNER, nonce: 12 }).toLowerCase();
    const page2 = await openPage(t, browser, site, viewport);
    await injectMockColdWallet(page2, { account: COLD_OWNER, nonce: 12, txHash: `0x${'ef'.repeat(32)}`, deployedAddress: pendingVault, runtimeCode: RUNTIME });
    await page2.addInitScript(({ pendingVault, oldOp, runtimeHash, coldOwner }) => {
      localStorage.setItem('tp:apyx:vault-deploy:v1:cow', JSON.stringify({
        kind: 'cow',
        txHash: '0x' + 'ef'.repeat(32),
        from: coldOwner,
        nonce: 12,
        predictedAddress: pendingVault,
        expectedCodeHash: runtimeHash,
        startedAt: Date.now() - 5_000,
        plan: {
          kind: 'cow',
          owner: coldOwner,
          operator: oldOp,
          domainName: 'Vault',
          domainVersion: '1',
          secondaryBaseToken: null,
          limitOrderProtocol: null,
          protocolFeeRecipient: null,
        },
      }));
    }, { pendingVault, oldOp, runtimeHash: RUNTIME_HASH, coldOwner: COLD_OWNER });

    await page2.goto(`${site.origin}/#/apyx/wallet`);
    await page2.getByText('与这笔部署的 Operator').waitFor();
    await page2.getByRole('button', { name: '核对部署结果' }).click();
    await page2.getByRole('button', { name: '前往填入私钥完成绑定' }).waitFor({ timeout: 8_000 });
    assert.equal(cowCalls.length, 0, '内存私钥与链上 Operator 不一致时绝不得自动发送绑定请求');

    await page2.getByRole('button', { name: '前往填入私钥完成绑定' }).click();
    const filledVault = await page2.locator('#apyx-vault-addr').inputValue();
    const filledKey = await page2.locator('#apyx-op-pk').inputValue();
    assert.equal(filledVault.toLowerCase(), pendingVault);
    assert.equal(filledKey, '', '不匹配的随机新私钥不得被拷入手动绑定表单');
  });

  test('R3 审查回归：401 会话过期不卡死且释放私钥备份/下载，跨标签页 storage 不销毁循环贷热私钥，跨模块互斥与非法自定义 RPC 前置拦截', async t => {
    const cowOpKey = `0x${'00'.repeat(31)}09`;
    const cowOpAddr = computeAddress(cowOpKey).toLowerCase();
    const cowBoundFixed = {
      vaultAddress: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      expectedOwner: COLD_OWNER,
      expectedCodeHash: RUNTIME_HASH,
      domainName: 'Vault',
      domainVersion: '1',
      operator: cowOpAddr,
    };
    let loopBound = null;
    let loopAuthStatus = 401;
    const loopCalls = [];
    const nonce = 15;
    const predictedLoopVault = getCreateAddress({ from: COLD_OWNER, nonce }).toLowerCase();

    const stub = makeStubModule({
      getCowBound: () => cowBoundFixed,
      getLoopBound: () => loopBound,
      onCowSetup: () => ({ status: 200, body: makeExecState(cowBoundFixed, Date.now()) }),
      onLoopSetup: body => {
        loopCalls.push(body);
        if (loopAuthStatus === 401) {
          return { status: 401, body: { code: 'unauthorized', error: '会话已失效' } };
        }
        const operator = computeAddress(body.operatorPrivateKey).toLowerCase();
        loopBound = {
          vaultAddress: body.vaultAddress.toLowerCase(),
          expectedOwner: body.expectedOwner.toLowerCase(),
          expectedCodeHash: body.expectedCodeHash.toLowerCase(),
          marketId: body.marketId.toLowerCase(),
          operator,
        };
        return { status: 200, body: makeFlashState(loopBound, Date.now()) };
      },
    });
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([stub]),
      shell: () => ({ modules: { apyx: true }, monitor: null }),
    }));

    const page = await openPage(t, browser, site, viewport);
    await injectMockColdWallet(page, { account: COLD_OWNER, nonce, txHash: `0x${'99'.repeat(32)}`, deployedAddress: predictedLoopVault, runtimeCode: RUNTIME });
    await page.goto(`${site.origin}/#/apyx/flash-loop`);
    await page.getByRole('tab', { name: '一键部署新金库' }).waitFor();

    const autoOp = (await page.locator('.apyx-pill.apyx-mono[title^="0x"]').first().getAttribute('title'))?.trim().toLowerCase() ?? '';
    assert.match(autoOp, /^0x[0-9a-f]{40}$/);
    assert.notEqual(autoOp, cowOpAddr, '自动生成的循环贷热钱包须避开 CoW 已用 Operator');

    // 1) 切到「改用已有私钥」并填入 CoW 的 Operator，再切到「绑定已有金库」后切回，确认手动模式状态与私钥均由父组件保留、不误标为「已自动生成」
    await page.getByRole('button', { name: '改用已有私钥' }).click();
    await page.locator('input[type="password"]').first().fill(cowOpKey);
    await page.getByRole('tab', { name: '绑定已有金库' }).click();
    await page.getByRole('tab', { name: '一键部署新金库' }).click();
    assert.equal(await page.locator('input[type="password"]').first().inputValue(), cowOpKey);

    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'MorphoLoopVault.json',
      mimeType: 'application/json',
      buffer: Buffer.from(makeArtifactJson('loop'), 'utf8'),
    });
    await page.getByRole('button', { name: /连接 MockColdWallet/ }).click();

    // 跨模块互斥：填入 CoW 的 Operator 在部署前即被拦截，绝不发链上交易
    await page.getByRole('button', { name: '用冷钱包部署并自动绑定' }).click();
    await page.getByText(/两个金库必须使用不同的 Operator/).waitFor();

    // 切回自动生成模式并测非法自定义 RPC 在部署前拦截
    await page.getByRole('button', { name: '改回自动生成' }).click();
    const freshOp = (await page.locator('.apyx-pill.apyx-mono[title^="0x"]').first().getAttribute('title'))?.trim().toLowerCase() ?? '';
    await page.locator('details:has-text("高级参数（自定义 Owner") summary').click();
    await page.locator('#vd-loop-rpc').fill('ftp://bad-rpc.invalid');
    await page.getByRole('button', { name: '用冷钱包部署并自动绑定' }).click();
    await page.getByText(/HTTP RPC 须为/).waitFor();
    await page.locator('#vd-loop-rpc').fill('');

    // 2) 正常部署上链但后端返回 401：虽然 READ_SESSION_EXPIRED 会清掉服务端状态，但 ApyxPage 提升的本地内存备份卡立即展示，允许备份私钥、下载 profile.json 并重连续期
    await page.getByRole('button', { name: '用冷钱包部署并自动绑定' }).click();
    await page.getByRole('button', { name: '部署并自动绑定', exact: true }).click();
    await page.getByText(/本页内存备份与续期恢复/).waitFor({ timeout: 8_000 });
    await page.getByRole('button', { name: '下载 profile.json' }).waitFor();
    await page.getByRole('button', { name: '备份私钥' }).click();
    const keyAfter401 = (await page.locator('pre.apyx-code-block').textContent())?.trim() ?? '';
    assert.equal(computeAddress(keyAfter401).toLowerCase(), freshOp, '401 清空服务端视图后内存热私钥仍完好可供备份');

    // 模拟在新标签页重新登录后点击「重新连接并继续绑定」，恢复到部署页且保留热私钥与「重试绑定」按钮
    loopAuthStatus = 200;
    await page.getByRole('button', { name: '重新连接并继续绑定' }).click();
    await page.getByRole('button', { name: '重试绑定' }).waitFor({ timeout: 8_000 });
    await page.getByRole('button', { name: '备份私钥' }).click();
    assert.equal((await page.locator('pre.apyx-code-block').textContent())?.trim(), keyAfter401);

    // 3) 模拟跨标签页修改 flash-loop binding storage 事件：不得重挂载卸载 FlashLoopBindSection 或销毁内存热私钥（P1-2）
    await page.evaluate(storageKey => {
      const dummy = JSON.stringify({
        vaultAddress: '0x1234567890123456789012345678901234567890',
        owner: '0x1111111111111111111111111111111111111111',
        operator: '0x3333333333333333333333333333333333333333',
        expectedCodeHash: '0x' + '11'.repeat(32),
        marketId: '0x' + '22'.repeat(32),
      });
      localStorage.setItem(storageKey, dummy);
      window.dispatchEvent(new StorageEvent('storage', { key: storageKey, newValue: dummy }));
      localStorage.removeItem(storageKey);
      window.dispatchEvent(new StorageEvent('storage', { key: storageKey, newValue: null }));
    }, FLASH_LOOP_BINDING_STORAGE_KEY);

    // 跨标签页事件后，内存热私钥、重试按钮与下载按钮均完好，点击重试绑定直接成功
    assert.equal((await page.locator('pre.apyx-code-block').textContent())?.trim(), keyAfter401);
    await page.getByRole('button', { name: '重试绑定' }).click();
    await page.getByText(/新部署的循环贷金库.*已自动绑定/).waitFor({ timeout: 8_000 });
    assert.equal(loopCalls.length, 2);
    assert.equal(computeAddress(loopCalls[1].operatorPrivateKey).toLowerCase(), freshOp);
  });

  test('R3 二轮回归：监控页 loading→ready 无 Hooks 崩溃、绑定退避切页不卡死、外部绑完后清零内存会话', async t => {
    const firstSnapshot = Promise.withResolvers();
    let cowBound = null;
    let cowStateStatus = 200;
    let loopBound = null;
    let loopTransientOnce = true;
    const loopCalls = [];
    const nonce = 21;
    const predictedLoopVault = getCreateAddress({ from: COLD_OWNER, nonce }).toLowerCase();

    const stub = makeStubModule({
      getCowBound: () => cowBound,
      getLoopBound: () => loopBound,
      onSnapshot: async now => {
        await firstSnapshot.promise;
        return { status: 200, body: makeSnapshot(now) };
      },
      onCowState: now => {
        if (cowStateStatus === 401) return { status: 401, body: { code: 'unauthorized', error: '会话已失效' } };
        return { status: 200, body: makeExecState(cowBound, now) };
      },
      onCowSetup: () => ({ status: 409, body: { code: 'vault_code_missing', error: '节点尚未同步' } }),
      onLoopSetup: body => {
        loopCalls.push(body);
        if (loopTransientOnce) {
          loopTransientOnce = false;
          return { status: 409, body: { code: 'vault_code_missing', error: '节点尚未同步到部署区块' } };
        }
        const operator = computeAddress(body.operatorPrivateKey).toLowerCase();
        loopBound = {
          vaultAddress: body.vaultAddress.toLowerCase(),
          expectedOwner: body.expectedOwner.toLowerCase(),
          expectedCodeHash: body.expectedCodeHash.toLowerCase(),
          marketId: body.marketId.toLowerCase(),
          operator,
        };
        return { status: 200, body: makeFlashState(loopBound, Date.now()) };
      },
    });
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([stub]),
      shell: () => ({ modules: { apyx: true }, monitor: null }),
    }));

    // 1) P0-1 回归：默认进入 #/apyx 命中 loading 早返回再过渡到 ready 视图，不得触发 React Hooks 顺序崩溃
    const page = await openPage(t, browser, site, viewport);
    await page.clock.install();
    await injectMockColdWallet(page, { account: COLD_OWNER, nonce, txHash: `0x${'77'.repeat(32)}`, deployedAddress: predictedLoopVault, runtimeCode: RUNTIME });
    try {
      await page.goto(`${site.origin}/#/apyx`);
      await page.getByText('正在读取 Apyx 链上与 Morpho 状态…').waitFor({ timeout: 5_000 });
    } finally {
      firstSnapshot.resolve();
    }
    await page.getByRole('heading', { name: 'Curve 池深与滑点' }).waitFor({ timeout: 8_000 });
    await checkApyxLayout(page, 'monitor-ready-1280');

    // 2) P1-1 回归：切到循环贷部署并上链，首轮 409 进入 2.5s 重试退避期间切回监控页卸载 FlashLoopBindSection 再切回，不得永久卡死在 binding 态
    await page.goto(`${site.origin}/#/apyx/flash-loop`);
    await page.getByRole('tab', { name: '一键部署新金库' }).waitFor();
    const generatedOp = (await page.locator('.apyx-pill.apyx-mono[title^="0x"]').first().getAttribute('title'))?.trim().toLowerCase() ?? '';
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'MorphoLoopVault.json',
      mimeType: 'application/json',
      buffer: Buffer.from(makeArtifactJson('loop'), 'utf8'),
    });
    await page.getByRole('button', { name: /连接 MockColdWallet/ }).click();
    await page.getByRole('button', { name: '用冷钱包部署并自动绑定' }).click();
    await page.getByRole('button', { name: '部署并自动绑定', exact: true }).click();
    await page.getByText(/服务端节点尚未同步到新部署的区块/).waitFor({ timeout: 8_000 });

    // 退避睡眠期间真正切去监控页（确认监控页独有标题渲染、循环贷子面板已卸载），再切回循环贷
    await page.goto(`${site.origin}/#/apyx`);
    await page.getByRole('heading', { name: 'Curve 池深与滑点' }).waitFor({ timeout: 5_000 });
    await page.goto(`${site.origin}/#/apyx/flash-loop`);
    await page.getByRole('button', { name: '重试绑定' }).waitFor({ timeout: 8_000 });
    assert.equal(loopCalls.length, 1, '卸载期间应已取消退避重试定时器，不重复发请求');

    // 点击「重试绑定」直接成功进入就绪态
    await page.getByRole('button', { name: '重试绑定' }).click();
    await page.getByText(/新部署的循环贷金库.*已自动绑定/).waitFor({ timeout: 8_000 });
    assert.equal(loopCalls.length, 2);
    assert.equal(computeAddress(loopCalls[1].operatorPrivateKey).toLowerCase(), generatedOp);

    // 3) P2-1 回归：CoW 部署上链后退避期间切去监控页，期间模拟外部/另一标签页在服务端完成绑定；随后即便发生 401，ApyxPage 托管内存会话已被清零，绝不误弹本页内存备份恢复卡
    const cowVault = getCreateAddress({ from: COLD_OWNER, nonce }).toLowerCase();
    await page.goto(`${site.origin}/#/apyx/wallet`);
    await page.getByRole('tab', { name: '一键部署新金库' }).waitFor();
    const cowAutoOp = (await page.locator('.apyx-pill.apyx-mono[title^="0x"]').first().getAttribute('title'))?.trim().toLowerCase() ?? '';
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'CowSignerVault.json',
      mimeType: 'application/json',
      buffer: Buffer.from(makeArtifactJson('cow'), 'utf8'),
    });
    const connectCowBtn = page.getByRole('button', { name: /连接 MockColdWallet/ });
    if (await connectCowBtn.isVisible().catch(() => false)) {
      await connectCowBtn.click();
    }
    await page.getByRole('button', { name: '用冷钱包部署并自动绑定' }).click();
    await page.getByRole('button', { name: '部署并自动绑定', exact: true }).click();
    await page.getByText(/服务端节点尚未同步到新部署的区块/).waitFor({ timeout: 8_000 });

    // 切去监控页，并模拟服务端已由另一标签页绑定完成
    await page.goto(`${site.origin}/#/apyx`);
    await page.getByRole('heading', { name: 'Curve 池深与滑点' }).waitFor({ timeout: 5_000 });
    cowBound = {
      vaultAddress: cowVault,
      expectedOwner: COLD_OWNER,
      expectedCodeHash: RUNTIME_HASH,
      domainName: 'Vault',
      domainVersion: '1',
      operator: cowAutoOp,
    };
    await page.goto(`${site.origin}/#/apyx/wallet`);
    // 外部绑定成功且当前浏览器没有固定身份。等待该状态专有的核对入口，避免未绑定表单误命中。
    await page.clock.fastForward(4_000);
    await page.getByRole('heading', { name: '核对本机金库身份', exact: true }).waitFor({ timeout: 10_000 });

    // 紧接着触发 /api/apyx/exec/state 401，确认绝不误弹本页内存备份恢复卡
    cowStateStatus = 401;
    await page.clock.fastForward(4_000);
    await page.getByText('无法读取 Apyx 热钱包状态').waitFor({ timeout: 10_000 });
    assert.equal(await page.getByText(/本页内存备份与续期恢复/).count(), 0, '外部完成绑定后发生 401 不得误弹未绑定恢复卡');
  });

  test('1280×800 与 390×844 apyUSD 闪电循环贷动态折价阶梯：3 档填入、增删校验、保存重载、6800 钳制警示、推荐护栏及确认弹窗', async t => {
    const bound = {
      vaultAddress: '0x4444444444444444444444444444444444444444',
      operator: '0x5555555555555555555555555555555555555555',
      expectedOwner: COLD_OWNER,
      expectedCodeHash: RUNTIME_HASH,
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase(),
    };
    let savedConfig = {
      ...DEFAULT_FLASH_LOOP_CONFIG,
      discountLadder: DEFAULT_FLASH_LOOP_CONFIG.discountLadder.map(r => ({ ...r })),
      builderEndpoints: [...DEFAULT_FLASH_LOOP_CONFIG.builderEndpoints],
      rpcUrls: [...DEFAULT_FLASH_LOOP_CONFIG.rpcUrls],
    };
    let revision = 4;
    const savedPayloads = [];
    const submittedConfigs = new Map();

    const buildLoopState = now => {
      const base = makeFlashState(bound, now);
      const maxLtvPct = Math.max(...savedConfig.discountLadder.map(r => r.targetSafeLtvPct));
      const multiRung = savedConfig.discountLadder.length > 1;
      const clamped = 6800 < Math.round(maxLtvPct * 100);
      return {
        ...base,
        revision,
        config: savedConfig,
        wallet: {
          ...base.wallet,
          onchain: {
            ...base.wallet.onchain,
            operatorEthWei: '500000000000000000',
            positionState: {
              ...base.wallet.onchain.positionState,
              loanBalance: '20000000000',
            },
          },
        },
        binance: { configured: true, account: 'fl-test-acc', symbol: 'STRCUSDT', externalConflict: null },
        anchor: {
          ...base.anchor,
          discountPct: 10.5,
          vaultMaxLtvClamped: clamped,
          activeLadderRungIndex: multiRung ? 1 : 0,
          activeLadderMinDiscountPct: multiRung ? 10 : 8,
          activeLadderMaxDebtSharePct: multiRung ? 80 : 100,
          activeLadderTargetSafeLtvPct: multiRung ? 70 : 65,
          offHoursHoldMaxSafeLtvPct: multiRung ? 68 : 58,
        },
      };
    };

    const stub = makeStubModule({
      getCowBound: () => null,
      getLoopBound: () => bound,
      onCowSetup: () => ({ status: 500, body: { error: 'unexpected' } }),
      onLoopSetup: () => ({ status: 500, body: { error: 'unexpected' } }),
      onFlashState: now => ({ status: 200, body: buildLoopState(now) }),
      onFlashConfig: body => {
        savedPayloads.push(body);
        savedConfig = body.config;
        revision += 1;
        const reply = buildLoopState(Date.now());
        if (typeof body.requestId === 'string') submittedConfigs.set(body.requestId, reply);
        return { status: 200, body: reply };
      },
      extraRoutes: [
        { method: 'GET', path: '/api/apyx/alerts', handle: () => ({ status: 200, body: { enabled: false, alerts: [] } }) },
        { method: 'GET', path: '/api/apyx/flash-loop/history', handle: () => ({ status: 200, body: { positions: [], txs: [], hasMore: false, nextBefore: null } }) },
        { method: 'GET', path: '/api/apyx/exec/history', handle: () => ({ status: 200, body: { positions: [], orders: [] } }) },
      ],
    });

    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([stub]),
      tradeRequests: {
        apyx: {
          domain: 'apyx',
          operations: ['fl-config'],
          writePaths: ['/api/apyx/flash-loop/config'],
          async read(key) {
            const found = submittedConfigs.get(key.requestId);
            if (found) {
              return {
                state: 'accepted',
                receipt: { acceptedAt: Date.now(), reference: { kind: 'apyx-fl-config', id: key.requestId } },
                result: { state: 'available', value: found },
              };
            }
            return { state: 'unknown' };
          },
        },
      },
      shell: () => ({ modules: { apyx: true }, monitor: null }),
    }));

    const consoleErrors = [];
    const failedResponses = [];
    const attachChecks = async pg => {
      pg.on('console', msg => {
        const txt = msg.text();
        if (msg.type() === 'error' && !txt.includes('status of 404 (Not Found)')) {
          consoleErrors.push(txt);
        }
      });
      pg.on('response', res => {
        if (res.status() >= 400 && !/\/api\/(update|read-token|host)\b/.test(res.url())) {
          failedResponses.push(`${res.status()} ${res.url()}`);
        }
      });
      await pg.route(/^https:\/\//, async route => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x0' }),
        });
      });
    };

    // 1) 桌面端 1280×800：预置本机 binding 以启用「启动实盘」确认弹窗测试
    const page = await openPage(t, browser, site, viewport);
    await attachChecks(page);
    await page.addInitScript(({ key, binding }) => {
      try { localStorage.setItem(key, JSON.stringify(binding)); } catch {}
    }, {
      key: FLASH_LOOP_BINDING_STORAGE_KEY,
      binding: {
        vaultAddress: bound.vaultAddress,
        owner: bound.expectedOwner,
        operator: bound.operator,
        expectedCodeHash: bound.expectedCodeHash,
        marketId: bound.marketId,
      },
    });
    await page.goto(`${site.origin}/#/apyx/flash-loop`);
    await page.getByText(/折价阶梯入场（按折价深度分档/).waitFor({ timeout: 8_000 });
    await checkApyxLayout(page, 'flash-loop-single-rung-1280');

    // 默认单档始终显示且最后一档不可删；基础三项、阶梯开关、自动开仓开关与两项门禁输入框已移除，高级参数默认折叠
    assert.equal(await page.getByLabel('第 1 档最低折价(%)').inputValue(), '8');
    assert.equal(await page.getByRole('button', { name: '移除第 1 档' }).isDisabled(), true);
    assert.equal(await page.getByText('允许自动开仓').count(), 0);
    assert.equal(await page.getByText(/Morpho 最低可用流动|Morpho 开仓借款 APY 上限/).count(), 0);
    assert.equal(await page.locator('details', { hasText: '高级参数（CR 熔断' }).getAttribute('open'), null);

    // 2) 点击「一键填入推荐 3 档」
    await page.getByRole('button', { name: '一键填入推荐 3 档' }).click();
    await page.getByLabel('第 1 档最低折价(%)').waitFor();
    assert.equal(await page.getByLabel('第 3 档目标 LTV(%)').inputValue(), '75');
    // 6800 < 7500 -> 战略区与实时预览立即展示硬钳制提示，且未保存前明确提示先保存再点 Owner 推荐（P2-3）
    await page.getByText(/金库链上 maxLtvBps（68\.00%）低于策略最高目标 LTV（75\.00%）/).first().waitFor();
    await page.getByText(/请先点击「保存参数」落盘后/).waitFor();

    // 3) 测试「+ 新增档位」到 4 档、填错递增触发 Callout 错误、再「移除」回 3 档
    await page.getByRole('button', { name: '+ 新增档位' }).click();
    await page.getByLabel('第 4 档目标 LTV(%)').waitFor();
    await page.getByLabel('第 1 档最低折价(%)').fill('11');
    await page.getByText(/第 2 档最低折价（10%）须严格高于上一档（11%）/).waitFor();
    await page.getByRole('button', { name: '移除第 4 档' }).click();
    assert.equal(await page.getByLabel('第 4 档目标 LTV(%)').count(), 0);
    await page.getByRole('button', { name: '一键填入推荐 3 档' }).click();

    // 4) 保存参数并 reload 验证持久化回显
    await page.getByText(/阶梯配置合法（共 3 档/).waitFor();
    const [saveRes] = await Promise.all([
      page.waitForResponse(r => r.url().includes('/apyx/flash-loop/config') && r.request().method() === 'POST'),
      page.getByRole('button', { name: '保存参数' }).click(),
    ]);
    assert.equal(saveRes.status(), 200);
    await page.getByText(/如需释放高档 LTV，请到上方冷钱包 Owner 操作台/).waitFor();
    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].config.discountLadderEnabled, true);
    assert.equal(savedPayloads[0].config.discountLadder.length, 3);
    assert.equal(savedPayloads[0].config.minDiscountPct, savedPayloads[0].config.discountLadder[0].minDiscountPct);
    assert.equal(savedPayloads[0].config.enabled, DEFAULT_FLASH_LOOP_CONFIG.enabled);
    assert.equal(savedPayloads[0].config.minMorphoAvailableUsdc, DEFAULT_FLASH_LOOP_CONFIG.minMorphoAvailableUsdc);
    assert.equal(savedPayloads[0].config.maxMorphoBorrowApyPct, DEFAULT_FLASH_LOOP_CONFIG.maxMorphoBorrowApyPct);

    await page.reload();
    await page.getByLabel('第 3 档目标 LTV(%)').waitFor({ timeout: 8_000 });
    assert.equal(await page.getByLabel('第 3 档目标 LTV(%)').inputValue(), '75');

    // 5) 点击「启动实盘」核对确认弹窗同时包含阶梯概要与 68.00% 钳制警告，然后取消
    await page.getByRole('button', { name: '启动实盘' }).click();
    await page.getByText(/折价阶梯（3 档）：R1 ≥8%→债50%\/LTV 65%/).waitFor({ timeout: 5_000 });
    await page.getByText(/金库 maxLtvBps 钳制告警：金库链上 maxLtvBps=68\.00% 低于策略最高目标 LTV 75\.00%/).waitFor();
    await page.getByRole('button', { name: '取消' }).click();

    // 6) 展开冷钱包 Owner 操作台 → 高级 Owner 工具 → setGuardConfig → 「按当前净值推荐护栏」
    await page.locator('summary', { hasText: '冷钱包 Owner 操作台' }).click();
    await page.getByText(/已超过策略当前最高目标 LTV（75\.00%）|当前策略最高目标 LTV.*75\.00%/).first().waitFor();
    const advDetails = page.locator('details.apyx-details', { hasText: '高级 Owner 工具（20 项）' }).last();
    await advDetails.locator('> summary').click();
    const actionSelect = advDetails.locator('.apyx-field', { hasText: '选择操作' }).locator('select');
    await actionSelect.selectOption('setGuardConfig');
    const maxLtvInput = advDetails.locator('.apyx-subcard .apyx-field', { hasText: 'LTV 上限（bps' }).locator('input');
    const emergLtvInput = advDetails.locator('.apyx-subcard .apyx-field', { hasText: '紧急降杠杆触发 LTV（bps' }).locator('input');
    const minSellInput = advDetails.locator('.apyx-subcard .apyx-field', { hasText: '静态最低卖价' }).locator('input');
    const emergMinSellInput = advDetails.locator('.apyx-subcard .apyx-field', { hasText: '紧急降杠杆最低卖价' }).locator('input');
    await page.getByRole('button', { name: '按当前净值推荐护栏' }).click();
    assert.equal(await maxLtvInput.inputValue(), '7600', '阶梯最高 75% 应将推荐 maxLtvBps 同步推高至 7600');
    assert.equal(await emergLtvInput.inputValue(), '7800');

    // 关闭紧急低卖价保护（emergencyLtvBps = 0）后再推荐护栏：不得重开 emergencyLtvBps 且保持 emergencyMinSellPrice === minSellPrice
    await emergLtvInput.fill('0');
    await page.getByRole('button', { name: '按当前净值推荐护栏' }).click();
    assert.equal(await emergLtvInput.inputValue(), '0');
    assert.equal(await emergMinSellInput.inputValue(), await minSellInput.inputValue());
    await checkApyxLayout(page, 'flash-loop-ready-1280');

    // 7) 移动端 390×844：验证阶梯与 Owner 面板零溢出、零内联 style=、零控制台错
    const mPage = await openPage(t, browser, site, mobile);
    await attachChecks(mPage);
    await mPage.goto(`${site.origin}/#/apyx/flash-loop`);
    await mPage.getByLabel('第 3 档目标 LTV(%)').waitFor({ timeout: 8_000 });
    await mPage.locator('summary', { hasText: '冷钱包 Owner 操作台' }).click();
    await checkApyxLayout(mPage, 'flash-loop-mobile-390');
    assert.deepEqual(failedResponses, [], `不应产生 HTTP >=400 响应：${failedResponses.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `不应产生 console error：${consoleErrors.join('; ')}`);
  });
});
