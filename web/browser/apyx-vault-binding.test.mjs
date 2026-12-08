// Apyx 金库地址本机固定优先展示与防伪造告警（ApyxLoopVaultPanel + ApyxWalletTab）真实无头 Chrome 浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { keccak256 } from 'ethers/crypto';
import { APYX_CONTRACTS, COW_CONTRACTS } from '../../src/apyx/contracts.ts';
import { DEFAULT_APYX_EXEC_CONFIG } from '../../src/apyx/exec-types.ts';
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

describe('apyx-vault-binding', () => {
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
});
