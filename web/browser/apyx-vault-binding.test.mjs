// Apyx 金库地址本机固定优先展示与防伪造告警（ApyxLoopVaultPanel + ApyxWalletTab）真实无头 Chrome 浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { keccak256 } from 'ethers/crypto';
import { AbiCoder, computeAddress, TypedDataEncoder } from 'ethers';
import { APYX_CONTRACTS, COW_CONTRACTS, COW_MAINNET_DOMAIN_SEPARATOR_HEX } from '../../src/apyx/contracts.ts';
import { defaultFlashLoopMockChain, encodeFlashLoopVaultStateReturn } from '../../test/helpers/apyx-fixtures.ts';
import { DEFAULT_APYX_EXEC_CONFIG } from '../../src/apyx/exec-types.ts';
import { apyxHttp, apyxTradeRequests } from '../../src/apyx/http.ts';
import { computeRuntimeCodeHash } from '../../src/apyx/flash-loop-codec.ts';
import {
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_CONTRACTS,
  MORPHO_APY_USDC_LLTV_18,
} from '../../src/apyx/flash-loop-types.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { FLASH_LOOP_BINDING_STORAGE_KEY } from '../src/apyx-flash-loop-binding.ts';
import { VAULT_BINDING_STORAGE_KEY } from '../src/apyx-vault-binding.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

const PINNED_VAULT = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const PINNED_OWNER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const PINNED_OPERATOR = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
const SPOOFED_VAULT = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const SPOOFED_OWNER = '0x9999999999999999999999999999999999999999';
const ZERO_ADDR = '0x0000000000000000000000000000000000000000';
const FL_CODE_HASH = computeRuntimeCodeHash('0x600560005260206000f3');
const COW_CODE_HASH = keccak256('0x600160005260206000f3').toLowerCase();
const MARKET_ID = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase();

function makeMinimalSnapshot(now) {
  return {
    generatedAt: now,
    protocol: {
      cappedCr: 0.99,
      cappedCrAt: now,
      apyVaultRate: 1.4696,
      apxSupply: 25_000_000,
      apySupply: 15_000_000,
    },
    ratios: {
      apxToCr: 0.985,
      apyToVault: 0.98,
      apyToNav: 0.965,
      zone: 'normal',
    },
    curves: {
      apxUsdc: {
        pool: APYX_CONTRACTS.curveApxUsdc,
        buyPrice: 0.98,
        sellPrice: 0.975,
        usdcBalance: 2_000_000,
        apxBalance: 2_000_000,
      },
      apyApx: {
        pool: APYX_CONTRACTS.curveApyApx,
        buyPrice: 1.46,
        sellPrice: 1.45,
        apxBalance: 1_500_000,
        apyBalance: 1_000_000,
      },
    },
    morpho: { markets: [] },
    strc: {
      markPrice: 100,
      oracleUsd: 100,
      liveEstimatedCr: 0.99,
      offHours: false,
      updatedAt: now,
    },
    sources: {
      rpc: { ok: true, at: now, error: null },
      morpho: { ok: true, at: now, error: null },
      strc: { ok: true, at: now, error: null },
    },
    storage: {
      persisted: true,
      degraded: false,
      error: null,
      oracleRounds: 1,
      sampleCount: 1,
      backfillState: 'done',
      oldestOracleAt: now,
      latestOracleAt: now,
      oldestSampleAt: now,
      latestSampleAt: now,
    },
  };
}

function makeFlashState(serverVault, serverOwner, now) {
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
      state: 'ws_connected',
      wsConfigured: true,
      wsConnected: true,
      fallbackPolling: false,
      lastBlockNumber: 25_000_100,
      lastBlockAt: now,
      lastSource: 'ws',
      reconnectAttempts: 0,
      lastError: null,
    },
    wallet: {
      configured: true,
      vaultAddress: serverVault,
      operatorAddress: PINNED_OPERATOR,
      expectedOwner: serverOwner,
      expectedCodeHash: FL_CODE_HASH,
      marketId: MARKET_ID,
      rpcHost: 'eth.example.com',
      wsRpcHost: 'ws.example.com',
      flashbotsIdentityAddress: '0xdddddddddddddddddddddddddddddddddddddddd',
      onchain: {
        chainId: 1,
        blockNumber: 25_000_100,
        blockTimestamp: now,
        baseFeePerGasWei: '15000000000',
        operatorAddress: PINNED_OPERATOR,
        operatorNonce: 5,
        operatorEthWei: '250000000000000000',
        vaultAddress: serverVault,
        expectedCodeHash: FL_CODE_HASH,
        codeHashActual: FL_CODE_HASH,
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
          owner: serverOwner,
          pendingOwner: ZERO_ADDR,
          operator: PINNED_OPERATOR,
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
        checkedAt: now,
        error: null,
      },
      lastError: null,
    },
    binance: { configured: true, account: 'bn-main-1', symbol: 'STRCUSDT', externalConflict: null },
    morpho: { availableUsdc: 250_000, utilization: 0.88, borrowApy: 0.145, oraclePrice: 1.3056, vaultRate: 1.4696 },
    anchor: {
      cappedCr: 0.99,
      liveEstimatedCr: 0.985,
      effectiveAnchorCr: 0.985,
      offHours: false,
      apxSpotPrice: 0.98,
      apySpotPrice: 1.42,
      discountPct: 1.5,
      realAnchorLtvCapBps: 6800,
    },
    latestQuote: null,
    activePositions: [],
    recentTxs: [],
    unlocks: [],
    stats: { totalOpens: 0, totalDeLoops: 0, consecutiveReverts: 0, totalRealizedPnlUsdc: 0 },
    blockers: [],
  };
}

function makeExecState(serverVault, serverOwner, now) {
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
      ok: true,
      anchorCr: 0.99,
      cappedCr: 0.99,
      liveEstimatedCr: 0.99,
      strcAdjusted: false,
      reason: null,
      strcRefPrice: 100,
      strcSource: 'binance_connector',
      strcDrop1mPct: 0,
      strcDrop5mPct: 0,
      curveApxSpotSell: 0.98,
    },
    tierPreviews: [],
    wallet: {
      configured: true,
      mode: 'vault',
      address: serverVault,
      tradingAddress: serverVault,
      operatorAddress: PINNED_OPERATOR,
      vaultAddress: serverVault,
      expectedCodeHash: COW_CODE_HASH,
      domainName: 'VaultCore',
      domainVersion: '1',
      expectedOwner: serverOwner,
      approveSupported: false,
      rpcHost: 'eth.example.com',
      customRpc: true,
      error: null,
      onchain: {
        address: serverVault,
        chainId: 1,
        blockNumber: 25_000_000,
        blockTimestamp: now,
        nonce: 2,
        ethWei: '0',
        usdcBalanceRaw: '2000000000',
        apxBalanceRaw: '0',
        usdcAllowanceRaw: '2000000000',
        apxAllowanceRaw: '0',
        checkedAt: now,
      },
      vault: {
        vaultAddress: serverVault,
        expectedCodeHash: COW_CODE_HASH,
        codeHashActual: COW_CODE_HASH,
        codeVerified: true,
        codeHashMismatch: false,
        codeMissing: false,
        stateReadUnauthorized: false,
        owner: serverOwner,
        pendingOwner: ZERO_ADDR,
        operator: PINNED_OPERATOR,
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
        minSellPriceRaw: '95000000',
        maxOrderDuration: 600,
        allowSellOrders: true,
        vaultEthWei: '0',
        checkedAt: now,
        error: null,
      },
      onchainError: null,
      pendingApproves: [],
      recentApproves: [],
      pendingVaultTxs: [],
      recentVaultTxs: [],
    },
    binance: {
      configured: true,
      accountId: 'bn-1',
      accountMode: 'standard',
      symbol: 'STRCUSDT',
      rules: null,
      book: null,
      l205BlockedReason: null,
    },
    summary: {
      activeOrderCount: 0,
      activeBuyNotionalUsdc: 0,
      grossBuyNotionalUsdc: 0,
      rolloverOrderCount: 0,
      openPositionCount: 0,
      attentionPositionCount: 0,
      heldApxUsd: 0,
      heldCostUsdc: 0,
      netShortStrcQty: '0',
      todayRealizedPnlUsd: 0,
      remainingBudgetUsdc: 3000,
    },
    liveReady: true,
    liveBlockers: [],
    activeOrders: [],
    recentOrders: [],
    activePositions: [],
    recentHedges: [],
    updatedAt: now,
  };
}

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

async function checkApyxLayout(page, label) {
  const metrics = await page.evaluate(() => {
    const overflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const styled = document.querySelectorAll('[style]').length;
    return { overflow, styled };
  });
  assert.equal(metrics.styled, 0, `${label}: 严禁在 Apyx 页面出现内联 style=`);
  assert.equal(metrics.overflow, 0, `${label}: 出现横向溢出 ${metrics.overflow}px`);
}

describe('apyx-vault-binding', { concurrency: 2 }, () => {
  test('STRC 冻结原单在两页均可按原仓复核，缺证继续显示，核清后只刷新状态', async t => {
    const now = Date.now();
    for (const size of [viewport, mobile]) {
      const engine = (name, state) => {
        const calls = [], lookups = [];
        const row = { clientOrderId: 'original-' + name, positionId: 'position-' + name, role: 'unwind', qty: '4',
          remoteId: '12345', filledQty: '0', floor: '2', expectedEvidence: 'a'.repeat(64), issue: null };
        return {
          calls, lookups, row,
          command(requestId, session) {
            assert.ok(session);
            lookups.push(requestId);
            return null; // 首次写入在到达引擎前断开，真实状态接口应答 unknown。
          },
          stateView: () => ({ ...state, frozenStrc: calls.length === 2 ? [] : [row] }),
          historyView: () => ({ items: [], txs: [], nextCursor: null }),
          async reviewStrc(input, session) {
            assert.ok(session);
            calls.push(input);
            return { ...input, settled: calls.length === 2, message: calls.length === 2 ? '仅补记本仓三股' : '原账户仍有挂单，继续冻结' };
          },
        };
      };
      const exec = engine('exec', makeExecState(PINNED_VAULT, PINNED_OWNER, now));
      const flashLoop = engine('loop', makeFlashState(PINNED_VAULT, PINNED_OWNER, now));
      const site = await serve(t, () => ({
        shell: () => ({ modules: { apyx: true }, monitor: null }),
        moduleHttp: registerModuleHttp([apyxHttp({ view: () => makeMinimalSnapshot(now), exec, flashLoop })]),
        tradeRequests: { apyx: apyxTradeRequests(exec, flashLoop) },
      }));
      const page = await openPage(t, browser, site, size);
      for (const [name, owner] of [['trade', exec], ['flash-loop', flashLoop]]) {
        await page.goto(site.origin + '/#/apyx/' + name);
        const region = page.getByRole('region', { name: 'STRC 冻结原单' });
        const review = region.getByRole('button', { name: '复核 STRC 原单' });
        await review.waitFor();
        await checkApyxLayout(page, name + '-strc-' + size.width);
        const dialog = page.getByRole('dialog');
        await review.click();
        assert.match(await dialog.innerText(), new RegExp(owner.row.clientOrderId));
        await dialog.getByRole('button', { name: '取消', exact: true }).click();
        assert.equal(owner.calls.length, 0);
        const attempts = [];
        const op = name === 'trade' ? 'review-strc' : 'fl-review-strc';
        const app = name === 'trade' ? 'exec' : 'flash-loop';
        await page.route(`**/api/trade-requests/v1/write/apyx/${app}/review-strc`, route => {
          attempts.push(route.request().postDataJSON());
          return attempts.length === 1 ? route.abort('connectionreset') : route.continue();
        });
        await review.click();
        const status = page.waitForResponse(res => {
          const url = new URL(res.url());
          return url.pathname === '/api/trade-requests/v1/status' && url.searchParams.get('operation') === op;
        });
        await dialog.getByRole('button', { name: '确认复核' }).click();
        const reply = await status;
        assert.equal(reply.status(), 200);
        const original = attempts[0].requestId;
        assert.deepEqual(await reply.json(), { domain: 'apyx', operation: op, requestId: original, version: 1, state: 'unknown' });
        await page.getByText('仍在核对原请求 ' + original).first().waitFor();
        assert.equal(owner.calls.length, 0, '断网后没有自动重发');
        assert.equal(attempts.length, 1);
        for (const message of ['原账户仍有挂单，继续冻结', '仅补记本仓三股']) {
          await review.click();
          await dialog.getByRole('button', { name: '确认复核' }).click();
          await page.getByText(message).waitFor();
        }
        await region.waitFor({ state: 'hidden' });
        assert.equal(owner.calls.length, 2);
        assert.equal(attempts.length, 3);
        assert.deepEqual(attempts[1], attempts[0], '明确再次确认后，按原号复核同一仓位、委托与冻结证据');
        assert.deepEqual(owner.calls, attempts.slice(1));
        assert.ok(owner.lookups.filter(id => id === original).length >= 2, '掉答及明确重试前均按原号查回执');
        assert.notEqual(owner.calls[0].requestId, owner.calls[1].requestId);
        for (const body of owner.calls) {
          const { clientOrderId, positionId, expectedEvidence } = owner.row;
          assert.deepEqual(body, { requestId: body.requestId, clientOrderId, positionId, expectedEvidence });
        }
      }
      await page.close();
    }
  });

  test('STRC 两页中断或异主后可单独确认人工接管，刷新保留冻结且不重复登记', async t => {
    for (const size of [viewport, mobile]) {
      const now = Date.now();
      const engine = (id, state, issue) => {
        const row = { positionId: id, clientOrderId: 'client-' + id, remoteId: '12345', qty: '4', role: 'unwind',
          floor: null, filledQty: '0', expectedEvidence: 'b'.repeat(64), issue };
        const calls = [];
        return {
          row, calls,
          stateView: () => ({ ...state, frozenStrc: [calls.length ? { ...row, handedOffAt: now } : row] }),
          historyView: () => ({ items: [], txs: [], nextCursor: null }),
          async reviewStrc(input, session) {
            assert.ok(session);
            calls.push(input);
            return { ...input, settled: false, message: '接管已留存' };
          },
        };
      };
      const exec = engine('cow', makeExecState(PINNED_VAULT, PINNED_OWNER, now), '读取中断，不能按旧下限结清');
      const flashLoop = engine('loop', makeFlashState(PINNED_VAULT, PINNED_OWNER, now), '已记录客户号归属冲突');
      const site = await serve(t, () => ({
        shell: () => ({ modules: { apyx: true }, monitor: null }),
        moduleHttp: registerModuleHttp([apyxHttp({ view: () => makeMinimalSnapshot(now), exec, flashLoop })]),
        tradeRequests: { apyx: apyxTradeRequests(exec, flashLoop) },
      }));
      const page = await openPage(t, browser, site, size);
      for (const [tab, owner] of [['trade', exec], ['flash-loop', flashLoop]]) {
        await page.goto(site.origin + '/#/apyx/' + tab);
        const region = page.getByRole('region', { name: 'STRC 冻结原单' });
        const handoff = region.getByRole('button', { name: '登记人工接管' });
        const dialog = page.getByRole('dialog', { name: '登记 STRC 人工接管' });
        await handoff.click();
        await dialog.getByText(/不查询交易所/).waitFor();
        assert.ok((await dialog.innerText()).includes(owner.row.clientOrderId));
        await dialog.getByRole('button', { name: '取消', exact: true }).click();
        assert.equal(owner.calls.length, 0);
        await handoff.click();
        await dialog.getByRole('button', { name: '确认接管' }).click();
        await region.getByText(/已登记人工接管/).waitFor();
        await page.reload();
        await region.getByText(/原单仍冻结/).waitFor();
        await region.getByText(owner.row.issue).waitFor();
        await checkApyxLayout(page, tab + '-handoff-' + size.width);
        assert.equal(await handoff.count(), 0);
        assert.equal(owner.calls.length, 1);
        const { clientOrderId, positionId, expectedEvidence } = owner.row;
        assert.deepEqual(owner.calls[0], { clientOrderId, positionId, expectedEvidence, requestId: owner.calls[0].requestId, handoff: true });
      }
      await page.close();
    }
  });

  test('两类历史独立恢复，切换后首页失败不沿用旧记录和游标，重试从首页读取', async t => {
    const now = Date.now();
    const site = await serve(t, () => ({
      shell: () => ({ modules: { apyx: true }, monitor: null }),
      moduleHttp: registerModuleHttp([{
        key: 'apyx', enabled: () => true, fallbacks: [],
        routes: [
          { method: 'GET', path: '/api/apyx', handle: () => ({ status: 200, body: makeMinimalSnapshot(now) }) },
          { method: 'GET', path: '/api/apyx/exec/state', handle: () => ({ status: 200, body: makeExecState(PINNED_VAULT, PINNED_OWNER, now) }) },
          { method: 'GET', path: '/api/apyx/flash-loop/state', handle: () => ({ status: 200, body: makeFlashState(PINNED_VAULT, PINNED_OWNER, now) }) },
        ],
      }]),
    }));
    for (const size of [viewport, mobile]) {
      const page = await openPage(t, browser, site, size);
      for (const flash of [false, true]) {
        const app = flash ? 'flash-loop' : 'exec';
        const calls = [];
        let fail = false;
        await page.route(`**/api/apyx/${app}/history?*`, route => {
          const query = new URL(route.request().url()).searchParams;
          const mode = query.get('mode') ?? 'all';
          calls.push([mode, query.get('before')]);
          if (fail) return route.fulfill({ status: 500, json: { message: '模拟历史查询失败' } });
          const item = flash
            ? { id: 'fl-1', mode, createdAt: now - 1000, closedAt: now, status: 'closed', equityUsdc: 100, debtUsdc: 20,
                collateralApy: 0.2, routerUsed: 'kyber', realizedPnlUsdc: 1 }
            : { id: 'cow-1', mode, closedAt: now, apxQtyRaw: '1', hedges: [], entryAvgPriceUsd: 1, exitAvgPriceUsd: 1,
                realizedPnlUsd: 0, hedgedStrcQty: '0' };
          const nextCursor = flash ? 'old-cursor' : { at: now, id: item.id };
          return route.fulfill({ json: { items: [item], txs: [], nextCursor: mode === 'live' ? null : nextCursor } });
        });
        const openHistory = async () => {
          if (flash) await page.locator('#fl-history summary').click();
          await page.getByRole('tablist', { name: '历史模式筛选' }).waitFor();
        };
        const panel = flash ? page.locator('#fl-history') : page.getByRole('region', { name: '已结清成交与对冲历史' });
        const more = panel.getByRole('button', { name: flash ? '加载更早记录' : '加载更多' });
        await page.goto(site.origin + '/#/apyx/' + (flash ? 'flash-loop' : 'history'));
        await openHistory();
        await more.waitFor();
        assert.deepEqual(calls[0], ['all', null]);
        await panel.getByRole('tab', { name: '观察' }).click();
        await panel.locator('tbody').getByText('观察', { exact: true }).waitFor();
        await page.reload();
        await openHistory();
        await more.waitFor();
        assert.deepEqual(calls.at(-1), ['observe', null]);
        fail = true;
        await panel.getByRole('tab', { name: '实盘' }).click();
        await panel.getByText('模拟历史查询失败').waitFor();
        assert.equal(await more.count(), 0);
        assert.equal(await panel.getByText(/暂无循环贷历史记录|暂无已平仓记录/).count(), 0);
        assert.equal(await panel.locator('tbody').getByText('观察', { exact: true }).count(), 0);
        fail = false;
        await panel.getByRole('button', { name: flash ? '刷新历史' : '重试' }).click();
        await panel.locator('tbody').getByText('实盘', { exact: true }).waitFor();
        assert.deepEqual(calls.slice(-2), [['live', null], ['live', null]]);
      }
    }
  });

  test('同库 Operator 换钥核对角色与回执，丢回包或本机保存失败后可只读恢复绑定', async t => {
    const key = '0x' + '92'.repeat(32);
    const operator = computeAddress(key).toLowerCase();
    const otherKey = '0x' + '84'.repeat(32);
    for (const [name, pageName, storageKey] of [
      ['exec', 'wallet', VAULT_BINDING_STORAGE_KEY], ['flash-loop', 'flash-loop', FLASH_LOOP_BINDING_STORAGE_KEY],
    ]) {
      const cow = name === 'exec';
      const pin = { vaultAddress: PINNED_VAULT, owner: PINNED_OWNER, operator: PINNED_OPERATOR,
        ...(cow ? { expectedCodeHash: COW_CODE_HASH, domainName: 'VaultCore', domainVersion: '1', vaultVersion: 2 }
          : { expectedCodeHash: FL_CODE_HASH, marketId: MARKET_ID, adapterAddress: computeAddress(otherKey).toLowerCase(), adapterCodeHash: keccak256('0x6000') }) };
      const stateHex = cow ? AbiCoder.defaultAbiCoder().encode(
        ['address', 'address', 'address', 'bool', 'uint256', 'address', 'address', 'address', 'address', 'uint8', 'uint8',
          'uint256', 'uint256', 'uint16', 'bool', 'bytes32', 'bytes32'],
        [PINNED_OWNER, ZERO_ADDR, operator, false, 2, COW_CONTRACTS.settlement, COW_CONTRACTS.vaultRelayer,
          APYX_CONTRACTS.usdc, APYX_CONTRACTS.apxUsd, 6, 18, 92_000_000, 95_000_000, 600, true,
          TypedDataEncoder.hashDomain({ name: 'VaultCore', version: '1', chainId: 1, verifyingContract: PINNED_VAULT }), COW_MAINNET_DOMAIN_SEPARATOR_HEX],
      ) : encodeFlashLoopVaultStateReturn(defaultFlashLoopMockChain({ vaultAddress: PINNED_VAULT, vaultOwner: PINNED_OWNER, vaultOperator: operator }));
      for (const size of [viewport, mobile]) {
        let serverOperator = PINNED_OPERATOR;
        let posts = 0;
        const now = Date.now();
        function view(engine, spoof = false) {
          const owner = spoof ? SPOOFED_OWNER : PINNED_OWNER;
          const state = engine === 'exec' ? makeExecState(PINNED_VAULT, owner, now) : makeFlashState(PINNED_VAULT, owner, now);
          state.wallet.operatorAddress = serverOperator;
          const chain = engine === 'exec' ? state.wallet.vault : state.wallet.onchain;
          chain.stateReadUnauthorized = serverOperator === PINNED_OPERATOR;
          chain.operatorMatches = !chain.stateReadUnauthorized;
          if (engine === 'exec') chain.operator = serverOperator;
          else chain.vaultState.operator = serverOperator;
          return state;
        }
        const site = await serve(t, () => ({
          moduleHttp: registerModuleHttp([{ key: 'apyx', enabled: () => true, routes: [
            { method: 'GET', path: '/api/apyx', handle: () => ({ status: 200, body: makeMinimalSnapshot(now) }) },
            ...['exec', 'flash-loop'].map(engine => ({ method: 'GET', path: `/api/apyx/${engine}/state`, handle: () => ({ status: 200, body: view(engine) }) })),
            { method: 'POST', path: `/api/apyx/${name}/wallet/rotate-operator`, async handle(request) {
              const body = await request.readJson();
              assert.equal(request.access, 'session');
              assert.equal(body.operatorPrivateKey === key, true);
              assert.equal(body.confirmVault, PINNED_VAULT);
              assert.equal(body.previousOperator, PINNED_OPERATOR);
              posts++;
              serverOperator = operator;
              return { status: 200, body: view(name, size === mobile) };
            } },
          ] }]),
          shell: () => ({ modules: { apyx: true }, monitor: null }),
        }));
        const page = await openPage(t, browser, site, size);
        await page.route(/^https:\/\//, route => route.abort());
        await page.addInitScript(({ pin, storageKey, stateHex, code, blockWrite, throwOnWrite }) => {
          localStorage.setItem(storageKey, JSON.stringify(pin));
          window.blockRotationPinWrite = blockWrite;
          const setItem = Storage.prototype.setItem;
          Storage.prototype.setItem = function (name, value) {
            if (name === storageKey && window.blockRotationPinWrite) {
              if (throwOnWrite) throw new DOMException('Storage is disabled', 'SecurityError');
              return;
            }
            return setItem.call(this, name, value);
          };
          window.accountSubscriptions = 0;
          window.ethereum = { isMetaMask: true,
            on(event) { if (event === 'accountsChanged') window.accountSubscriptions++; },
            removeListener() {},
            async request({ method, params }) {
            if (method === 'eth_accounts') return [];
            if (method === 'eth_chainId') return '0x1';
            if (method === 'eth_getBlockByNumber') return { number: '0x1817990', timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) };
            if (method === 'eth_getCode' && params[0] === pin.vaultAddress) return code;
            if (method === 'eth_call' && params[0].to === pin.vaultAddress && params[0].from === pin.owner) return stateHex;
            throw new Error('unexpected fixture method');
          } };
        }, { pin, storageKey, stateHex, code: cow ? '0x600160005260206000f3' : '0x600560005260206000f3', blockWrite: size === viewport, throwOnWrite: cow });
        await page.goto(`${site.origin}/#/apyx/${pageName}`);
        await page.getByText('更换已任命的 Operator', { exact: true }).click();
        const field = page.getByLabel('新 Operator 私钥');
        await page.waitForFunction(() => window.accountSubscriptions > 0);
        const subscriptions = await page.evaluate(() => {
          const count = window.accountSubscriptions;
          window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: {
            provider: window.ethereum, info: { name: 'LateWallet', uuid: 'late-wallet', rdns: 'com.fixture' },
          } }));
          return count;
        });
        await page.waitForFunction(() => document.body.textContent.includes('LateWallet'));
        await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
        assert.equal(await page.evaluate(() => window.accountSubscriptions), subscriptions);
        const submit = async () => {
          await page.getByRole('button', { name: '核验并更换 Operator' }).click();
          await page.getByRole('dialog').getByRole('button', { name: '核验并更换', exact: true }).click();
        };
        const getPin = () => page.evaluate(k => JSON.parse(localStorage.getItem(k)), storageKey);
        await field.fill(otherKey);
        await submit();
        await page.getByText(cow ? '独立节点未确认新 Operator，或金库仍在移交所有权。' : '新 Operator 与本机固定的 PoolSwapAdapter 地址相同。').waitFor();
        assert.equal(posts, 0);
        await field.fill(key);
        await submit();
        if (size === mobile) {
          await page.getByText('服务端回报未通过新 Operator 和原金库身份核验。').waitFor();
          assert.deepEqual(await getPin(), pin);
          await submit();
        } else {
          await page.getByText('服务器已更换 Operator，本机绑定未保存。请恢复浏览器存储后重试。').waitFor();
          assert.equal(serverOperator, operator);
          assert.equal(posts, 1);
          assert.deepEqual(await getPin(), pin);
          assert.equal(await field.inputValue(), '');
          assert.equal(await field.isDisabled(), true);
          assert.equal(await page.getByText('新 Operator 已核验，服务器与本机绑定已同步。').count(), 0);
          const retry = page.getByRole('button', { name: '重试保存本机绑定' });
          await page.evaluate(() => { window.blockRotationPinWrite = false; });
          serverOperator = PINNED_OPERATOR;
          await retry.click();
          await page.getByText('服务端回报未通过新 Operator 和原金库身份核验。').waitFor();
          assert.deepEqual(await getPin(), pin);
          assert.equal(posts, 1);
          serverOperator = operator;
          await retry.click();
        }
        await page.getByText('新 Operator 已核验，服务器与本机绑定已同步。').waitFor();
        assert.deepEqual(await getPin(), { ...pin, operator });
        assert.equal(posts, 1);
        assert.equal(await field.inputValue(), '');
        assert.equal(await page.evaluate(k => JSON.stringify(localStorage).includes(k), key), false);
        await checkApyxLayout(page, `${name}/rotation/${size.width}`);
      }
    }
  });

  test('ApyxLoopVaultPanel 与 ApyxWalletTab：本机固定地址优先展示、服务端篡改告警与未核对隐藏外链（1280/390 零溢出零 CSP）', async t => {
    const now = Date.now();
    let serverVault = PINNED_VAULT;
    let serverOwner = PINNED_OWNER;

    const apyxStubHttp = {
      key: 'apyx',
      enabled: () => true,
      routes: [
        { method: 'GET', path: '/api/apyx', handle: () => ({ status: 200, body: makeMinimalSnapshot(now) }) },
        { method: 'GET', path: '/api/apyx/exec/state', handle: () => ({ status: 200, body: makeExecState(serverVault, serverOwner, now) }) },
        { method: 'GET', path: '/api/apyx/flash-loop/state', handle: () => ({ status: 200, body: makeFlashState(serverVault, serverOwner, now) }) },
      ],
      fallbacks: [],
    };
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([apyxStubHttp]),
      shell: () => ({ modules: { apyx: true }, monitor: null }),
    }));

    const flPin = {
      vaultAddress: PINNED_VAULT,
      owner: PINNED_OWNER,
      operator: PINNED_OPERATOR,
      expectedCodeHash: FL_CODE_HASH,
      marketId: MARKET_ID,
    };
    const cowPin = {
      vaultAddress: PINNED_VAULT,
      owner: PINNED_OWNER,
      operator: PINNED_OPERATOR,
      expectedCodeHash: COW_CODE_HASH,
      domainName: 'VaultCore',
      domainVersion: '1',
    };

    for (const scenario of ['matched', 'mismatch', 'unbound']) {
      serverVault = scenario === 'mismatch' ? SPOOFED_VAULT : PINNED_VAULT;
      serverOwner = scenario === 'mismatch' ? SPOOFED_OWNER : PINNED_OWNER;

      for (const [label, size] of [['desktop-1280', viewport], ['mobile-390', mobile]]) {
        const page = await openPage(t, browser, site, size);
        await page.addInitScript(({ flKey, cowKey, flVal, cowVal }) => {
          localStorage.removeItem(flKey);
          localStorage.removeItem(cowKey);
          if (flVal) localStorage.setItem(flKey, JSON.stringify(flVal));
          if (cowVal) localStorage.setItem(cowKey, JSON.stringify(cowVal));
        }, {
          flKey: FLASH_LOOP_BINDING_STORAGE_KEY,
          cowKey: VAULT_BINDING_STORAGE_KEY,
          flVal: scenario === 'unbound' ? null : flPin,
          cowVal: scenario === 'unbound' ? null : cowPin,
        });

        // 1) 循环贷金库面板（#/apyx/flash-loop）
        await page.goto(`${site.origin}/#/apyx/flash-loop`);
        const flSummary = page.locator('summary', { hasText: '冷钱包 Owner 操作台' }).first();
        await flSummary.waitFor();
        const flDetails = flSummary.locator('..');
        if (!(await flDetails.evaluate(el => el.open))) {
          await flSummary.click();
        }
        await page.locator('dt', { hasText: '金库地址' }).first().waitFor();

        const flLinks = await page.locator('a[aria-label="在 Etherscan 查看金库"]').evaluateAll(els => els.map(el => el.getAttribute('href')));
        const flBodyText = await flDetails.innerText();
        if (scenario === 'matched') {
          assert.equal(flLinks.length, 1, `${label}/${scenario} 循环贷应展示 1 个指向本机固定金库的 Etherscan 外链`);
          assert.equal(flLinks[0], `https://etherscan.io/address/${PINNED_VAULT}`);
          assert.ok(flBodyText.includes('0xaaaaaaaa…aaaaaaaa'), `${label}/${scenario} 循环贷应展示本机固定金库地址`);
          assert.equal(flBodyText.includes('服务端不匹配'), false, `${label}/${scenario} 匹配态不得显示服务端不匹配`);
          assert.equal(flBodyText.includes('未核对'), false, `${label}/${scenario} 匹配态不得显示未核对`);
        } else if (scenario === 'mismatch') {
          assert.equal(flLinks.length, 1, `${label}/${scenario} 循环贷伪造态外链仍必须只指向本机固定金库`);
          assert.equal(flLinks[0], `https://etherscan.io/address/${PINNED_VAULT}`);
          assert.equal(flLinks.some(href => href?.toLowerCase().includes('eeeeeeee')), false, '严禁生成指向服务端伪造地址的 Etherscan 外链');
          assert.ok(flBodyText.includes('0xaaaaaaaa…aaaaaaaa'), `${label}/${scenario} 主展示必须坚持本机固定地址`);
          assert.ok(flBodyText.includes('服务端不匹配'), `${label}/${scenario} 必须显示「服务端不匹配」红标`);
          assert.ok(flBodyText.includes('服务端回报：0xeeeeeeee…eeeeeeee'), `${label}/${scenario} 必须附带服务端伪造回报警示`);
        } else {
          assert.equal(flLinks.length, 0, `${label}/${scenario} 未核对态必须隐藏 Etherscan 外链`);
          assert.ok(flBodyText.includes('未核对'), `${label}/${scenario} 未核对态必须显示「未核对」警示标`);
        }
        await checkApyxLayout(page, `${label}:flash-loop:${scenario}`);

        // 2) CoW 金库面板（#/apyx/wallet）
        await page.goto(`${site.origin}/#/apyx/wallet`);
        await page.locator('dt', { hasText: '金库地址' }).first().waitFor();
        const cowLinks = await page.locator('a[aria-label="在 Etherscan 查看金库"]').evaluateAll(els => els.map(el => el.getAttribute('href')));
        const cowText = await page.locator('main').innerText();
        if (scenario === 'matched') {
          assert.equal(cowLinks.length, 1, `${label}/${scenario} CoW 页应展示 1 个指向本机固定金库的 Etherscan 外链`);
          assert.equal(cowLinks[0], `https://etherscan.io/address/${PINNED_VAULT}`);
          assert.ok(cowText.includes('0xaaaaaaaa…aaaaaaaa'), `${label}/${scenario} CoW 页应展示本机固定金库地址`);
          assert.equal(cowText.includes('服务端不匹配'), false);
        } else if (scenario === 'mismatch') {
          assert.equal(cowLinks.length, 1, `${label}/${scenario} CoW 页伪造态外链仍必须只指向本机固定金库`);
          assert.equal(cowLinks[0], `https://etherscan.io/address/${PINNED_VAULT}`);
          assert.equal(cowLinks.some(href => href?.toLowerCase().includes('eeeeeeee')), false);
          assert.ok(cowText.includes('0xaaaaaaaa…aaaaaaaa'));
          assert.ok(cowText.includes('服务端不匹配'));
          assert.ok(cowText.includes('服务端回报：0xeeeeeeee…eeeeeeee'));
        } else {
          assert.equal(cowLinks.length, 0, `${label}/${scenario} CoW 页未核对态必须隐藏 Etherscan 外链`);
          assert.ok(cowText.includes('未核对'));
        }
        await checkApyxLayout(page, `${label}:wallet:${scenario}`);
      }
    }
  });

  test('#85 P1-1：ApyxPage 4 页签 LazyBoundary key={tab} 隔离与离线分包不可达时静态最小冷钱包应急恢复入口', async t => {
    const now = Date.now();
    const apyxStubHttp = {
      key: 'apyx',
      enabled: () => true,
      routes: [
        { method: 'GET', path: '/api/apyx', handle: () => ({ status: 200, body: makeMinimalSnapshot(now) }) },
        { method: 'GET', path: '/api/apyx/history', handle: () => ({ status: 200, body: { range: '7d', points: [] } }) },
        { method: 'GET', path: '/api/apyx/exec/state', handle: () => ({ status: 200, body: makeExecState(PINNED_VAULT, PINNED_OWNER, now) }) },
        { method: 'GET', path: '/api/apyx/flash-loop/state', handle: () => ({ status: 200, body: makeFlashState(PINNED_VAULT, PINNED_OWNER, now) }) },
        { method: 'GET', path: '/api/apyx/exec/history', handle: () => ({ status: 200, body: { items: [], nextCursor: null } }) },
      ],
      fallbacks: [],
    };
    const site = await serve(t, () => ({
      moduleHttp: registerModuleHttp([apyxStubHttp]),
      shell: () => ({ modules: { apyx: true }, monitor: null }),
    }));

    const cowPin = {
      vaultAddress: PINNED_VAULT,
      owner: PINNED_OWNER,
      operator: PINNED_OPERATOR,
      expectedCodeHash: COW_CODE_HASH,
      domainName: 'VaultCore',
      domainVersion: '1',
    };

    // 场景 A：ApyxTradeTab 分包加载失败后，LazyBoundary key={tab} 仅隔离 trade 页签，切往 history 页签立即恢复，不卸载 ApyxPage
    {
      const page = await openPage(t, browser, site, viewport);
      await page.route('**/assets/ApyxTradeTab-*.js', route => route.abort('failed'));
      await page.goto(`${site.origin}/#/apyx/trade`);
      await page.locator('[data-apyx]').waitFor();
      await page.getByText(/Apyx CoW 执行页签加载失败/).waitFor();
      await page.evaluate(() => { window.__apyxRoot = document.querySelector('[data-apyx]'); });

      await page.locator('nav[aria-label="Apyx 功能页签"] a', { hasText: '成交记录' }).click();
      await page.getByText(/成交记录|暂无/).first().waitFor();
      assert.equal(await page.getByText(/Apyx CoW 执行页签加载失败/).count(), 0, '切页签后旧页签错误边界不得串染');
      assert.equal(
        await page.evaluate(() => document.querySelector('[data-apyx]') === window.__apyxRoot),
        true,
        '切页签与懒包失败不得卸载 ApyxPage 主组件',
      );
      await checkApyxLayout(page, 'desktop-1280:tab-isolation');
    }

    // 场景 B：后端 502 + 应急台懒分包不可达时，静态 ApyxOfflineEmergencyFallback 保底展示本机固定金库身份与 pause() calldata
    {
      const page = await openPage(t, browser, site, viewport);
      await page.addInitScript(({ cowKey, cowVal }) => {
        localStorage.setItem(cowKey, JSON.stringify(cowVal));
      }, { cowKey: VAULT_BINDING_STORAGE_KEY, cowVal: cowPin });
      await page.route('**/api/apyx/exec/state', route => route.fulfill({
        status: 502,
        json: { message: '后端服务离线' },
      }));
      await page.route('**/assets/ApyxVaultOwnerPanel-*.js', route => route.abort('failed'));

      await page.goto(`${site.origin}/#/apyx/wallet`);
      await page.locator('[data-apyx]').waitFor();
      const fallback = page.locator('[data-apyx-offline-fallback="cow"]');
      await fallback.waitFor();
      const text = await fallback.innerText();
      assert.ok(text.includes(PINNED_VAULT), '静态保底入口必须展示本机固定金库地址');
      assert.ok(text.includes(PINNED_OWNER), '静态保底入口必须展示本机固定 Owner 地址');
      assert.ok(text.includes('0x8456cb59'), '静态保底入口必须提供 pause() 标准 calldata 0x8456cb59');
      await fallback.getByRole('button', { name: /导出 Safe 紧急暂停 JSON/ }).waitFor();
      await checkApyxLayout(page, 'desktop-1280:offline-fallback');
    }
  });
});
