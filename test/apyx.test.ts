import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { AbiCoder } from 'ethers';
import { rollbackApyxConfigForTarget, rollbackApyxConfigToV0205, writeJsonAtomic0600 } from '../scripts/apyx-rollback-config.ts';
import {
  APYX_ALERT_V0206_ONLY_KEYS,
  DEFAULT_APYX_ALERT_CONFIG,
} from '../src/apyx/alerts.ts';
import { ContractError } from '../src/contracts.ts';
import { APYX_CONTRACTS, APYX_EXEC_DB_FILE, APYX_WALLET_FILE, MORPHO_CORE_MARKETS, resolveEthRpcUrls } from '../src/apyx/contracts.ts';
import { evaluateStrcFundingGate } from '../src/apyx/exec-types.ts';
import { buildPreviousOracleRoundIds, createApyxFeed } from '../src/apyx/feed.ts';
import { apyxHttp } from '../src/apyx/http.ts';
import {
  DEFAULT_FLASH_LOOP_CONFIG,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_DB_FILE,
  FLASH_LOOP_V0205_MAX_BUILDERS,
  FLASH_LOOP_V0206_ONLY_KEYS,
  FLASH_LOOP_WALLET_FILE,
  parsePersistedFlashLoopConfig,
  validateFlashLoopConfig,
} from '../src/apyx/flash-loop-types.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import { classifyRatioZone, computeApyxRatios, computeOffHoursAnchor } from '../src/apyx/model.ts';
import { createApyxMorphoClient } from '../src/apyx/morpho.ts';
import { createApyxRpcClient } from '../src/apyx/rpc.ts';
import { APYX_DB_FILE, createApyxStore, downsampleMinMax, isTransientSqliteError, type ApyxStorageErrorEvent } from '../src/apyx/store.ts';
import { createApyxStrcClient } from '../src/apyx/strc.ts';
import { openApyx } from '../src/service/apyx.ts';
import { runIsolatedShutdownSteps } from '../src/service/main.ts';
import type { PerpetualQuote } from '../src/vendor/perpetual-types.ts';
import { jsonResponse, MULTICALL3_IFACE as mc3Iface } from './helpers/apyx-fixtures.ts';

const coder = AbiCoder.defaultAbiCoder();

const u256 = (v: bigint): string => coder.encode(['uint256'], [v]);
const addr = (a: string): string => coder.encode(['address'], [a]);
const roundData = (roundId: bigint, answer: bigint, updatedAt: bigint): string =>
  coder.encode(['uint80', 'int256', 'uint256', 'uint256', 'uint80'], [roundId, answer, updatedAt - 10n, updatedAt, roundId]);

test('历史 Multicall 中错位的 roundId 不能用于证明另一轮完整', async () => {
  const ids = [11n, 12n, 13n];
  const result = mc3Iface.encodeFunctionResult('aggregate3', [[12n, 11n, 13n].map(id => [true, roundData(id, 90_000_000n, 1_000n)])]);
  const client = createApyxRpcClient({ urls: ['https://fixture.invalid'], fetchImpl: async () => Response.json({ jsonrpc: '2.0', id: 1, result }) });
  assert.deepEqual((await client.fetchOracleRoundsBatch(ids)).map(row => row.roundId), ['13']);
});
const morphoMarket = (supply: bigint, borrow: bigint, updatedAt: bigint): string =>
  coder.encode(['uint128', 'uint128', 'uint128', 'uint128', 'uint128', 'uint128'], [supply, supply, borrow, borrow, updatedAt, 0n]);

function buildMockSnapshotReturn(opts: {
  revert500k?: boolean;
  wrongCoins?: boolean;
  crRoundId?: bigint;
  crAnswer?: bigint;
  crUpdatedSec?: bigint;
  strcUpdatedSec?: bigint;
  blockNumber?: bigint;
  blockTimestampSec?: bigint;
  apxSupplyWhole?: bigint;
  apyVaultRate18?: bigint;
} = {}): string {
  const nowSec = opts.crUpdatedSec ?? 1_775_375_531n;
  const blockTsSec = opts.blockTimestampSec ?? (nowSec + 60n);
  const strcUpdatedSec = opts.strcUpdatedSec ?? (nowSec - 3600n);
  const blockNum = opts.blockNumber ?? 24_811_595n;
  const roundId = opts.crRoundId ?? ((1n << 64n) | 791n);
  const crAnswer = opts.crAnswer ?? 88_841_400n;
  const apxSupply = (opts.apxSupplyWhole ?? 70_000_000n) * 10n ** 18n;
  const vaultRate18 = opts.apyVaultRate18 ?? 1_469_600_000_000_000_000n;
  const results: { success: boolean; returnData: string }[] = [
    { success: true, returnData: u256(blockNum) }, // blockNumber
    { success: true, returnData: u256(blockTsSec) }, // blockTimestamp
    { success: true, returnData: u256(apxSupply) }, // apxTotalSupply
    { success: true, returnData: u256(40_000_000n * 10n ** 18n) }, // apyTotalSupply
    { success: true, returnData: u256(58_784_000n * 10n ** 18n) }, // apyTotalAssets
    { success: true, returnData: u256(vaultRate18) }, // convertToAssets(1e18) = 1.4696
    { success: true, returnData: roundData(roundId, crAnswer, nowSec) }, // crOracle
    { success: true, returnData: roundData((1n << 64n) | 50n, 8_710_040_000n, strcUpdatedSec) }, // strcOracle 87.1004
    { success: true, returnData: u256(27_800_000n * 10n ** 18n) }, // morpho apyUSD
    { success: true, returnData: u256(1_810_000n * 10n ** 18n) }, // morpho apxUSD
    { success: true, returnData: u256(176_500_000n * 10n ** 6n) }, // morpho USDC
    // Curve 1: apxUSD/USDC (15 calls: coins*2, balances*2, spot*2, tiers*6, A, fee, offpeg)
    { success: true, returnData: addr(opts.wrongCoins ? APYX_CONTRACTS.usdc : APYX_CONTRACTS.apxUsd) },
    { success: true, returnData: addr(opts.wrongCoins ? APYX_CONTRACTS.apxUsd : APYX_CONTRACTS.usdc) },
    { success: true, returnData: u256(2_200_000n * 10n ** 18n) }, // apxUSD bal
    { success: true, returnData: u256(1_800_000n * 10n ** 6n) }, // USDC bal
    { success: true, returnData: u256(1_176_470_588_235_294_117_647n) }, // buy 1000 USDC -> 1176.47 apx (0.85)
    { success: true, returnData: u256(849_000_000n) }, // sell 1000 apx -> 849 USDC (0.849)
    // tiers 10k / 100k / 500k
    { success: true, returnData: u256(11_750_000_000_000_000_000_000n) },
    { success: true, returnData: u256(8_480_000_000n) },
    { success: true, returnData: u256(116_000_000_000_000_000_000_000n) },
    { success: true, returnData: u256(84_000_000_000n) },
    { success: !opts.revert500k, returnData: opts.revert500k ? '0x' : u256(550_000_000_000_000_000_000_000n) },
    { success: !opts.revert500k, returnData: opts.revert500k ? '0x' : u256(400_000_000_000n) },
    { success: true, returnData: u256(100n) }, // A()
    { success: true, returnData: u256(20_000_000n) }, // fee()
    { success: true, returnData: u256(100_000_000_000n) }, // offpeg_fee_multiplier()
    // Curve 2: apyUSD/apxUSD (15 calls)
    { success: true, returnData: addr(APYX_CONTRACTS.apyUsd) },
    { success: true, returnData: addr(APYX_CONTRACTS.apxUsd) },
    { success: true, returnData: u256(1_000_000n * 10n ** 18n) },
    { success: true, returnData: u256(1_200_000n * 10n ** 18n) },
    { success: true, returnData: u256(689_655_172_413_793_103_448n) }, // buy 1000 apx -> 689.655 apy (1.45)
    { success: true, returnData: u256(1_448_000_000_000_000_000_000n) }, // sell 1000 apy -> 1448 apx (1.448)
    { success: true, returnData: u256(6_890_000_000_000_000_000_000n) },
    { success: true, returnData: u256(14_460_000_000_000_000_000_000n) },
    { success: true, returnData: u256(68_000_000_000_000_000_000_000n) },
    { success: true, returnData: u256(143_500_000_000_000_000_000_000n) },
    { success: true, returnData: u256(330_000_000_000_000_000_000_000n) },
    { success: true, returnData: u256(700_000_000_000_000_000_000_000n) },
    { success: true, returnData: u256(5n) }, // A()
    { success: true, returnData: u256(20_000_000n) }, // fee()
    { success: true, returnData: u256(25_000_000_000n) }, // offpeg_fee_multiplier()
    // Morpho core markets (2 * 3 calls: market, rateAtTarget, oracle.price)
    { success: true, returnData: morphoMarket(25_000_000_000_000n, 24_750_000_000_000n, nowSec) }, // 25M USDC, 99% util
    { success: true, returnData: coder.encode(['int256'], [2_678_897_465n]) }, // rateAtTarget
    { success: true, returnData: u256(1_364_560_650_574_605_380_202_541n) }, // oracle.price (~1.364561)
    { success: true, returnData: morphoMarket(3_000_000n * 10n ** 18n, 2_400_000n * 10n ** 18n, nowSec) }, // 3M apxUSD, 80% util
    { success: true, returnData: coder.encode(['int256'], [2_298_834_625n]) }, // rateAtTarget
    { success: true, returnData: u256(1_470_614_701_234_895_291_000_000_000_000_000_000n) }, // oracle.price (~1.470615)
  ];
  return mc3Iface.encodeFunctionResult('aggregate3', [results]);
}

function buildMockIrmViewReturn(rates: readonly bigint[]): string {
  return mc3Iface.encodeFunctionResult('aggregate3', [
    rates.map(r => ({ success: true, returnData: u256(r) })),
  ]);
}

function isIrmBorrowRateViewBatch(init: RequestInit): boolean {
  try {
    const body = JSON.parse(String(init.body)) as { params?: [{ data?: string }] };
    const data = body.params?.[0]?.data;
    if (typeof data !== 'string') return false;
    const decoded = mc3Iface.decodeFunctionData('aggregate3', data)[0] as readonly { callData: string }[];
    return decoded.length > 0 && decoded.every(c => c.callData.toLowerCase().startsWith('0x8c00bf6b'));
  } catch {
    return false;
  }
}

test('resolveEthRpcUrls 仅接受 https 覆盖并对自定义节点脱敏', () => {
  const rejected = resolveEthRpcUrls('http://127.0.0.1:8545');
  assert.equal(rejected.customUrl, null);
  const ok = resolveEthRpcUrls('https://eth-mainnet.example.invalid/v2/secret-key-123');
  assert.equal(ok.customUrl, 'https://eth-mainnet.example.invalid/v2/secret-key-123');
  assert.equal(ok.urls[0], ok.customUrl);
});

test('RPC Multicall3 正常解码、$500k 局部回退、币种校验、Curve 数学参数、链上 IRM 与 429 故障切换脱敏', async () => {
  const secretUrl = 'https://secret.example.invalid/v2/MY_SECRET_KEY';
  const backupUrl = 'https://backup.example.invalid';
  const mainCalls: string[] = [];
  let irmCalls = 0;
  let t = 1_775_375_600_000; // 距 blockTimestamp(1_775_375_591_000) 仅 9 秒，满足新鲜度校验

  const client = createApyxRpcClient({
    urls: [secretUrl, backupUrl],
    customUrl: secretUrl,
    now: () => t,
    fetchImpl: async (url, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        irmCalls++;
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
      }
      mainCalls.push(url);
      if (url === secretUrl) {
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '30' } });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ revert500k: true }) });
    },
  });

  const snap = await client.fetchOnchainSnapshot();
  assert.deepEqual(mainCalls, [secretUrl, backupUrl]);
  assert.equal(irmCalls, 1);
  assert.equal(snap.endpointLabel, 'backup.example.invalid');
  assert.equal(snap.blockNumber, 24_811_595);
  assert.equal(snap.cappedCr, 0.888414);
  assert.equal(snap.apyVaultRate, 1.4696);
  assert.equal(snap.curves.apxUsdc.coinsVerified, true);
  assert.equal(snap.curves.apxUsdc.math?.amp, '100');
  assert.equal(snap.curves.apxUsdc.math?.feeRaw, '20000000');
  assert.equal(snap.curves.apxUsdc.math?.offpegFeeMultiplierRaw, '100000000000');
  assert.equal(snap.curves.apxUsdc.math?.baseBalanceRaw, (2_200_000n * 10n ** 18n).toString());
  assert.equal(snap.curves.apyApx.math?.amp, '5');
  assert.equal(snap.curves.apxUsdc.tiers[0]!.buyAvailable, true);
  assert.equal(snap.curves.apxUsdc.tiers[2]!.buyAvailable, false);
  assert.equal(snap.curves.apxUsdc.tiers[2]!.sellAvailable, false);
  assert.ok(snap.curves.apxUsdc.tiers[2]!.buyReason?.includes('流动性不足'));
  assert.equal(snap.morphoCoreMarkets.size, 2);
  const usdcDetail = snap.morphoCoreDetails?.get(MORPHO_CORE_MARKETS[0].marketId.toLowerCase());
  assert.equal(usdcDetail?.borrowRateSource, 'irm_view');
  assert.ok(usdcDetail?.borrowApy !== null && usdcDetail !== undefined && Math.abs(usdcDetail.borrowApy - 0.315702) < 1e-4);
  assert.equal(usdcDetail?.oraclePriceRaw, 1_364_560_650_574_605_380_202_541n);

  // 冷却期间优先跳过 429 的 secretUrl
  mainCalls.length = 0;
  t += 10_000;
  await client.fetchOnchainSnapshot();
  assert.deepEqual(mainCalls, [backupUrl]);

  // 两个节点都失败时，报错不包含自定义 RPC 的密钥路径
  const failClient = createApyxRpcClient({
    urls: [secretUrl],
    customUrl: secretUrl,
    now: () => t,
    fetchImpl: async () => new Response('err', { status: 500 }),
  });
  await assert.rejects(
    () => failClient.fetchOnchainSnapshot(),
    (err: Error) => {
      assert.ok(err.message.includes('custom-rpc'));
      assert.ok(!err.message.includes('MY_SECRET_KEY'));
      return true;
    },
  );

  // coins(0)/coins(1) 不匹配时拒绝返回伪造价格
  const badCoinsClient = createApyxRpcClient({
    urls: [backupUrl],
    now: () => t,
    fetchImpl: async (_u, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ wrongCoins: true }) });
    },
  });
  const badSnap = await badCoinsClient.fetchOnchainSnapshot();
  assert.equal(badSnap.curves.apxUsdc.coinsVerified, false);
  assert.equal(badSnap.curves.apxUsdc.spotMidPrice, null);
  assert.equal(badSnap.curves.apxUsdc.math, null);
});

function restMarketRow(index: number, overrides: Partial<{
  market_id: string;
  collateral_token: string;
  loan_token: string;
  lltv_wad: string;
  irm_address: string;
  oracle_address: string;
}> = {}) {
  return {
    chain_id: 1,
    market_id: overrides.market_id ?? ('0x' + index.toString(16).padStart(64, '0')),
    collateral_token: overrides.collateral_token ?? APYX_CONTRACTS.apyUsd,
    loan_token: overrides.loan_token ?? APYX_CONTRACTS.apxUsd,
    oracle_address: overrides.oracle_address ?? APYX_CONTRACTS.morphoApyApxOracle,
    irm_address: overrides.irm_address ?? APYX_CONTRACTS.adaptiveCurveIrm,
    lltv_wad: overrides.lltv_wad ?? '860000000000000000',
  };
}

function restStatePayload(marketId: string, overrides: Partial<{
  total_supply_assets: string;
  total_borrow_assets: string;
  rate_at_target_per_second_wad: string;
  last_accrual_timestamp: number;
  fee_wad: string;
}> = {}) {
  const sup = overrides.total_supply_assets ?? '1000000000000000000000';
  const bor = overrides.total_borrow_assets ?? '500000000000000000000';
  return {
    data: {
      chain_id: 1,
      market_id: marketId.toLowerCase(),
      last_accrual_timestamp: overrides.last_accrual_timestamp ?? 1_775_375_600,
      total_supply_assets: sup,
      total_supply_shares: sup,
      total_borrow_assets: bor,
      total_borrow_shares: bor,
      fee_wad: overrides.fee_wad ?? '0',
      rate_at_target_per_second_wad: overrides.rate_at_target_per_second_wad ?? '2500000000',
    },
  };
}

test('Morpho REST 解析与故障时自动切回链上核心市场兜底', async () => {
  const coreId = MORPHO_CORE_MARKETS[0].marketId.toLowerCase();
  const onchainCore = new Map([
    [coreId, {
      totalSupplyAssets: 25_000_000_000_000n,
      totalSupplyShares: 25_000_000_000_000n,
      totalBorrowAssets: 24_750_000_000_000n,
      totalBorrowShares: 24_750_000_000_000n,
      lastUpdate: 1_775_375_600n,
      fee: 0n,
    }],
  ]);
  const spots = { apxSpotMid: 0.85, apyInApxMid: 1.45, apyImpliedUsd: 1.2325 };
  const coreRow = restMarketRow(1, {
    market_id: coreId,
    collateral_token: APYX_CONTRACTS.apyUsd,
    loan_token: APYX_CONTRACTS.usdc,
  });

  const restClient = createApyxMorphoClient({
    now: () => 1_775_375_600_000,
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.has('collateral_tokens') || u.searchParams.has('collateral_token')) {
          return jsonResponse({ data: [coreRow], cursor: null });
        }
        return jsonResponse({ data: [], cursor: null });
      }
      if (u.pathname === `/v0/blue/markets/1:${coreId}/state`) {
        return jsonResponse(restStatePayload(coreId, {
          total_supply_assets: '25000000000000',
          total_borrow_assets: '24750000000000',
          rate_at_target_per_second_wad: '2678897465',
        }));
      }
      if (u.pathname.endsWith('/price')) {
        return jsonResponse({ data: { price: 1 } });
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  const okRes = await restClient.fetchMarkets(onchainCore, spots);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.discoveryComplete, true);
  assert.equal(okRes.markets.length, 1);
  assert.equal(okRes.markets[0]!.source, 'rest');
  assert.equal(okRes.markets[0]!.borrowApySource, 'rest');
  assert.equal(okRes.markets[0]!.lltv, 0.86);
  assert.equal(okRes.markets[0]!.supplyUsd, 25_000_000);
  assert.equal(okRes.markets[0]!.utilization, 0.99);
  assert.ok((okRes.markets[0]!.borrowApy ?? 0) > 0.2);
  assert.equal(okRes.markets[0]!.oraclePrice, null);
  assert.equal(okRes.markets[0]!.oracleVsSpotPct, null);

  const failClient = createApyxMorphoClient({
    fetchImpl: async () => new Response('down', { status: 503 }),
  });
  const fbRes = await failClient.fetchMarkets(onchainCore, spots);
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.discoveryComplete, false);
  assert.equal(fbRes.markets.length, 1);
  assert.equal(fbRes.markets[0]!.source, 'onchain_fallback');
  assert.equal(fbRes.markets[0]!.utilization, 0.99);
  assert.equal(fbRes.markets[0]!.borrowApy, null);
  assert.ok(fbRes.error?.includes('链上核心市场'));
});

test('Morpho 市场发现只把有效完整列表与状态视作完整结果，保留异常响应中的有效市场', async () => {
  const spots = { apxSpotMid: 0.95, apyInApxMid: 1.45, apyImpliedUsd: 1.38 };
  const row1 = restMarketRow(1);
  const cases: Array<{
    name: string;
    handler: (u: URL) => Response;
    complete: boolean;
    count: number;
    expectedListed?: boolean | null;
  }> = [
    {
      name: '两个方向有效空列表',
      handler: () => jsonResponse({ data: [], cursor: null }),
      complete: true,
      count: 0,
    },
    {
      name: '空对象响应',
      handler: () => jsonResponse({}),
      complete: false,
      count: 0,
    },
    {
      name: 'data 为 null',
      handler: () => jsonResponse({ data: null }),
      complete: false,
      count: 0,
    },
    {
      name: 'loan 方向缺失列表，保留 collateral 有效市场',
      handler: u => {
        if (u.pathname === '/v0/blue/markets') {
          if (u.searchParams.has('loan_token')) return jsonResponse({ data: null });
          return jsonResponse({ data: [row1], cursor: null });
        }
        if (u.pathname.endsWith('/state')) return jsonResponse(restStatePayload(row1.market_id));
        if (u.pathname.endsWith('/price')) return jsonResponse({ data: { price: 0.95 } });
        throw new Error(u.href);
      },
      complete: false,
      count: 1,
    },
    {
      name: 'listed=true 流失败时不得把未知市场判为 unlisted',
      handler: u => {
        if (u.pathname === '/v0/blue/markets') {
          if (u.searchParams.get('listed') === 'true') return new Response('boom', { status: 500 });
          if (u.searchParams.has('loan_token')) return jsonResponse({ data: [], cursor: null });
          return jsonResponse({ data: [row1], cursor: null });
        }
        if (u.pathname.endsWith('/state')) return jsonResponse(restStatePayload(row1.market_id));
        if (u.pathname.endsWith('/price')) return jsonResponse({ data: { price: 0.95 } });
        throw new Error(u.href);
      },
      complete: false,
      count: 1,
      expectedListed: null,
    },
  ];
  for (const c of cases) {
    const client = createApyxMorphoClient({ fetchImpl: async url => c.handler(new URL(url)) });
    const result = await client.fetchMarkets(new Map(), spots);
    assert.equal(result.discoveryComplete, c.complete, c.name);
    assert.equal(result.discoveryError === null, c.complete, c.name);
    assert.equal(result.ok, c.complete || c.count > 0, c.name);
    assert.deepEqual(result.markets.map(m => m.marketId), c.count ? [row1.market_id] : [], c.name);
    if (c.expectedListed !== undefined) assert.equal(result.markets[0]!.listed, c.expectedListed, c.name);
    if (!c.complete) assert.match(result.detail, /市场发现不完整/, c.name);
  }
});

test('Morpho 双向游标分页合并重复市场；后页中断和达到上限时保留已读市场并标明覆盖不完整', async () => {
  const spots = { apxSpotMid: 0.95, apyInApxMid: 1.45, apyImpliedUsd: 1.38 };
  const markets = Array.from({ length: 205 }, (_, index) => restMarketRow(index + 1));
  async function discover(total: number, failAfterFirst = false) {
    const cursors: Array<string | null> = [];
    const signals = new Set<AbortSignal | null | undefined>();
    const client = createApyxMorphoClient({
      pageSize: 50,
      maxPages: 4,
      concurrency: 8,
      fetchImpl: async (url, init) => {
        signals.add(init.signal);
        const u = new URL(url);
        if (u.pathname === '/v0/blue/markets') {
          if (u.searchParams.get('listed') === 'true') {
            return jsonResponse({ data: [], cursor: null });
          }
          if (u.searchParams.has('collateral_tokens') || u.searchParams.has('collateral_token')) {
            return jsonResponse({ data: markets.slice(0, 2), cursor: null });
          }
          const cursor = u.searchParams.get('cursor');
          cursors.push(cursor);
          const skip = cursor ? Number(cursor) : 0;
          if (skip > 0 && failAfterFirst) return new Response(null, { status: 503 });
          const slice = markets.slice(skip, Math.min(skip + 50, total));
          const nextSkip = skip + slice.length;
          return jsonResponse({ data: slice, cursor: nextSkip < total ? String(nextSkip) : null });
        }
        if (u.pathname.endsWith('/state')) {
          const id = u.pathname.split('/')[4]!.slice(2);
          return jsonResponse(restStatePayload(id));
        }
        if (u.pathname.endsWith('/price')) {
          return jsonResponse({ data: { price: 0.95 } });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    const result = await client.fetchMarkets(new Map(), spots);
    assert.equal(signals.size, 1, '全部请求共享本轮超时信号');
    return { result, cursors };
  }

  const complete = await discover(52);
  assert.deepEqual(complete.cursors, [null, '50']);
  assert.equal(complete.result.discoveryComplete, true);
  assert.equal(complete.result.markets.length, 52);

  const interrupted = await discover(52, true);
  assert.equal(interrupted.result.ok, true);
  assert.equal(interrupted.result.discoveryComplete, false);
  assert.match(interrupted.result.detail, /市场发现不完整.*503/);
  assert.equal(interrupted.result.markets.length, 50);

  const limited = await discover(markets.length);
  assert.deepEqual(limited.cursors, [null, '50', '100', '150']);
  assert.equal(limited.result.discoveryComplete, false);
  assert.match(limited.result.detail, /市场发现不完整.*上限/);
  assert.equal(limited.result.markets.length, 200);
});

test('Morpho 同一方向跨页游标停滞或重复时保留有效记录并标出缺口', async () => {
  const spots = { apxSpotMid: 0.95, apyInApxMid: 1.45, apyImpliedUsd: 1.38 };
  const first = Array.from({ length: 50 }, (_, i) => restMarketRow(i + 1));
  for (const mode of ['repeatCursor', 'noNewRows'] as const) {
    const client = createApyxMorphoClient({
      pageSize: 50,
      maxPages: 4,
      fetchImpl: async url => {
        const u = new URL(url);
        if (u.pathname === '/v0/blue/markets') {
          if (u.searchParams.get('listed') === 'true') return jsonResponse({ data: [], cursor: null });
          if (u.searchParams.has('collateral_tokens') || u.searchParams.has('collateral_token')) {
            return jsonResponse({ data: [restMarketRow(1)], cursor: null });
          }
          const cursor = u.searchParams.get('cursor');
          if (!cursor) return jsonResponse({ data: first, cursor: 'c1' });
          if (mode === 'repeatCursor') return jsonResponse({ data: [restMarketRow(51)], cursor: 'c1' });
          return jsonResponse({ data: [restMarketRow(50)], cursor: 'c2' });
        }
        if (u.pathname.endsWith('/state')) {
          const id = u.pathname.split('/')[4]!.slice(2);
          return jsonResponse(restStatePayload(id));
        }
        if (u.pathname.endsWith('/price')) return jsonResponse({ data: { price: 0.95 } });
        throw new Error(`unexpected: ${url}`);
      },
    });
    const result = await client.fetchMarkets(new Map(), spots);
    assert.equal(result.ok, true);
    assert.equal(result.discoveryComplete, false);
    assert.ok(result.markets.length >= 50);
    assert.match(result.detail, /市场发现不完整.*(游标|未前进)/);
  }
});

test('STRC 行情优先复用监控、降级 Binance 公开接口、拒绝臆测周期并处理 451', async () => {
  const t = 1_775_376_000_000;
  const live: PerpetualQuote[] = [
    {
      exchange: 'hyperliquid', symbol: 'xyz:STRC', base: 'STRC', quoteCurrency: 'USDC',
      bid: 86.9, ask: 87.1, mark: 87.0, last: 87.0,
      fundingRate: -0.0001, fundingIntervalHours: 1, nextFundingAt: t + 3600_000,
      sourceTime: t, receivedAt: t - 5_000, transport: 'ws', markAt: t - 5_000, fundingAt: t - 10_000,
    },
    {
      exchange: 'binance', symbol: 'STRCUSDT', base: 'STRC', quoteCurrency: 'USDT',
      bid: 87.05, ask: 87.15, mark: 87.10, last: 87.10,
      fundingRate: -0.0002, fundingIntervalHours: 4, nextFundingAt: t + 3600_000,
      sourceTime: t, receivedAt: t - 2_000, transport: 'ws', markAt: t - 2_000, fundingAt: t - 5_000,
    },
  ];
  const reuseClient = createApyxStrcClient({ perpetualQuotes: () => live, now: () => t });
  const r1 = await reuseClient.fetchComparison(87.0);
  assert.equal(r1.ok, true);
  assert.equal(r1.comparison.source, 'monitor');
  assert.equal(r1.comparison.primaryVenue, 'binance');
  assert.equal(r1.comparison.venues.length, 2);
  assert.ok((r1.comparison.fundingAnnualized ?? 0) < 0);

  // 降级 Binance，且缺少 STRCUSDT 的 fundingInfo 时不臆测 8h 周期
  const noInfoClient = createApyxStrcClient({
    now: () => t,
    fetchImpl: async url => {
      if (url.includes('premiumIndex')) {
        return jsonResponse({ symbol: 'STRCUSDT', markPrice: '86.50', lastFundingRate: '-0.0003', time: t });
      }
      return jsonResponse([{ symbol: 'BTCUSDT', fundingIntervalHours: 8 }]);
    },
  });
  const r2 = await noInfoClient.fetchComparison(87.1);
  assert.equal(r2.ok, true);
  assert.equal(r2.comparison.source, 'binance_public');
  assert.equal(r2.comparison.markPrice, 86.5);
  assert.equal(r2.comparison.fundingAnnualized, null);

  // HTTP 451 地区限制优雅降级
  const geoClient = createApyxStrcClient({
    now: () => t,
    fetchImpl: async () => new Response('restricted', { status: 451 }),
  });
  const r3 = await geoClient.fetchComparison(87.1);
  assert.equal(r3.ok, false);
  assert.ok(r3.error?.includes('451'));
});

test('SQLite 持久化、L214 重启单调防覆写、降级内存与保峰保谷抽样', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-store-'));
  try {
    const s1 = createApyxStore({ dir, log: () => {} });
    const baseT = 1_775_376_000_000;
    assert.equal(s1.recordSample({
      cappedCr: 0.8884, apxUsd: 0.85, apyInApx: 1.45, apyVaultRate: 1.4696, apyImpliedUsd: 1.2325,
      strcUsd: 87.1, apxToCr: 0.9568, apyToVault: 0.9867, apyToNav: 0.944,
      curveUsdcBal: 1_800_000, morphoUsdcUtil: 0.99, morphoUsdcBorrowApy: 0.34, morphoApxUtil: 0.8, morphoApxBorrowApy: 0.12,
    }, baseT), true);
    assert.equal(s1.upsertOracleRounds([
      { roundId: '18446744073709552406', at: baseT - 3600_000, cr: 0.8890 },
      { roundId: '18446744073709552407', at: baseT, cr: 0.8884 },
    ]), 2);
    // 同一进程时钟倒退被拒
    assert.equal(s1.recordSample({
      cappedCr: 0.99, apxUsd: 0.99, apyInApx: 1.45, apyVaultRate: 1.4696, apyImpliedUsd: 1.43,
      strcUsd: 87.1, apxToCr: 1.0, apyToVault: 0.99, apyToNav: 0.99,
      curveUsdcBal: 1_800_000, morphoUsdcUtil: 0.9, morphoUsdcBorrowApy: 0.2, morphoApxUtil: 0.8, morphoApxBorrowApy: 0.1,
    }, baseT - 600_000), false);
    s1.close();

    // 重启后加载 bootMaxBucketAt，绝不覆写 baseT 旧桶，但允许写入下一个 5m 桶
    const s2 = createApyxStore({ dir, log: () => {} });
    assert.equal(s2.hasOracleRound('18446744073709552407'), true);
    assert.equal(s2.recordSample({
      cappedCr: 0.5, apxUsd: 0.5, apyInApx: 1.0, apyVaultRate: 1.4, apyImpliedUsd: 0.5,
      strcUsd: 50, apxToCr: 0.5, apyToVault: 0.5, apyToNav: 0.5,
      curveUsdcBal: 0, morphoUsdcUtil: 0, morphoUsdcBorrowApy: 0, morphoApxUtil: 0, morphoApxBorrowApy: 0,
    }, baseT), false);
    assert.equal(s2.recordSample({
      cappedCr: 0.8884, apxUsd: 0.83, apyInApx: 1.44, apyVaultRate: 1.4696, apyImpliedUsd: 1.1952,
      strcUsd: 86.5, apxToCr: 0.9343, apyToVault: 0.9799, apyToNav: 0.9154,
      curveUsdcBal: 1_600_000, morphoUsdcUtil: 0.995, morphoUsdcBorrowApy: 0.42, morphoApxUtil: 0.82, morphoApxBorrowApy: 0.15,
    }, baseT + 300_000), true);
    const hist = s2.history('24h', baseT + 600_000);
    assert.equal(hist.samples.length, 2);
    assert.equal(hist.samples[0]!.apxToCr, 0.9568);
    assert.equal(hist.samples[1]!.apxToCr, 0.9343);
    assert.equal(hist.oracleRounds.length, 2);
    s2.close();

    // 坏文件触发降级至内存缓存且不崩溃
    const corruptDir = mkdtempSync(join(tmpdir(), 'apyx-corrupt-'));
    try {
      writeFileSync(join(corruptDir, 'apyx.sqlite'), 'not-a-sqlite-file', 'utf8');
      const s3 = createApyxStore({ dir: corruptDir, log: () => {} });
      assert.equal(s3.status().degraded, true);
      assert.ok(s3.status().error?.includes('降级为内存缓存'));
      assert.equal(s3.recordSample({
        cappedCr: 0.88, apxUsd: 0.85, apyInApx: 1.45, apyVaultRate: 1.47, apyImpliedUsd: 1.23,
        strcUsd: 87, apxToCr: 0.96, apyToVault: 0.98, apyToNav: 0.94,
        curveUsdcBal: 1e6, morphoUsdcUtil: 0.9, morphoUsdcBorrowApy: 0.2, morphoApxUtil: 0.8, morphoApxBorrowApy: 0.1,
      }, baseT), true);
      assert.equal(s3.history('24h', baseT + 60_000).samples.length, 1);
      s3.close();
    } finally {
      rmSync(corruptDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 保峰保谷抽样保留砸盘极端低点 0.8851
  const dense = Array.from({ length: 1_500 }, (_, i) => ({
    at: i * 60_000,
    v: i === 777 ? 0.8851 : 0.985 + ((i % 5) * 0.001),
  }));
  const sampled = downsampleMinMax(dense, 720, p => p.v);
  assert.ok(sampled.length <= 720);
  assert.ok(sampled.some(p => p.v === 0.8851));
});

test('Feed 休市参考锚分离、Chainlink phase 边界回填与手动刷新 10s 冷却', async () => {
  // phase 边界计算不跨 phase 且不下溢
  const roundAt3 = (2n << 64n) | 3n;
  assert.deepEqual(buildPreviousOracleRoundIds(roundAt3, 50), [(2n << 64n) | 2n, (2n << 64n) | 1n]);
  assert.deepEqual(buildPreviousOracleRoundIds((2n << 64n) | 1n, 50), []);

  // 全天候实时理论 CR（β=0.80）：盘中与休市均可算且上限封顶 1.0，不覆盖官方链上 CR
  assert.equal(computeOffHoursAnchor(0.8884, 87.1, 87.1, false), 0.8884);
  const estDown = computeOffHoursAnchor(0.8884, 87.1, 82.745, true, 0.8); // STRC -5% -> CR -4%
  assert.ok(estDown !== null && estDown < 0.8884 && estDown > 0.84);
  assert.equal(computeOffHoursAnchor(0.99, 87.1, 100, true, 0.8), 1.0);
  assert.equal(classifyRatioZone(0.915), 'extreme_dip');
  assert.equal(classifyRatioZone(0.935), 'dip_watch');
  assert.equal(classifyRatioZone(0.96), 'stress');
  assert.equal(classifyRatioZone(0.985), 'normal');
  assert.equal(classifyRatioZone(1.005), 'premium');
  const ratios = computeApyxRatios({
    apxSpotMid: 0.8495, apyInApxMid: 1.449, cappedCr: 0.888414, estimatedLiveCr: estDown, apyVaultRate: 1.4696, strcPerpUsd: 87.1,
  });
  assert.ok(ratios.apxToCr !== null && ratios.apxToCr < 0.96);

  let t = 1_775_386_000_000; // 比 crUpdatedSec 晚超 2 小时 -> offHours = true
  let rpcCalls = 0;
  let backfillBatches = 0;
  const feed = createApyxFeed({
    now: () => t,
    log: () => {},
    backfillPauseMs: 0,
    rpc: {
      async fetchOnchainSnapshot() {
        rpcCalls++;
        return {
          endpointLabel: 'mock-rpc',
          blockNumber: 24_811_595,
          blockTimestamp: t,
          apxTotalSupply: 70_000_000,
          apyTotalSupply: 40_000_000,
          apyTotalAssetsInApx: 58_784_000,
          apyVaultRate: 1.4696,
          stakedSharePct: 83.98,
          cappedCr: 0.888414,
          cappedCrRoundId: ((1n << 64n) | 4n).toString(),
          cappedCrUpdatedAt: t - 3 * 3_600_000,
          strcOracleUsd: 87.1,
          strcOracleUpdatedAt: t - 3 * 3_600_000,
          flashLoanCaps: { apyUsd: 27_800_000, apxUsd: 1_810_000, usdc: 176_500_000 },
          curves: {
            apxUsdc: {
              id: 'apx_usdc', name: 'Curve apxUSD / USDC', address: APYX_CONTRACTS.curveApxUsdc,
              baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
              baseBalance: 2_200_000, quoteBalance: 1_800_000, quoteSharePct: 49.05, tvlUsd: 3_670_000,
              spotBuyPrice: 0.8505, spotSellPrice: 0.8485, spotMidPrice: 0.8495, spotSpreadBps: 23.5, tiers: [],
            },
            apyApx: {
              id: 'apy_apx', name: 'Curve apyUSD / apxUSD', address: APYX_CONTRACTS.curveApyApx,
              baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
              baseBalance: 1_000_000, quoteBalance: 1_200_000, quoteSharePct: 45.3, tvlUsd: 2_250_000,
              spotBuyPrice: 1.45, spotSellPrice: 1.448, spotMidPrice: 1.449, spotSpreadBps: 13.8, tiers: [],
            },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch(ids) {
        backfillBatches++;
        return ids.map((id, i) => ({ roundId: id.toString(), at: t - (4 + i) * 3_600_000, cr: 0.89 + i * 0.001 }));
      },
    },
    morpho: {
      async fetchMarkets() {
        return { ok: true, markets: [], error: null, detail: 'mock' };
      },
    },
    strc: {
      async fetchComparison(oraclePrice) {
        return {
          ok: true,
          comparison: {
            source: 'monitor', primaryVenue: 'binance', markPrice: 82.745,
            fundingAnnualized: -0.15, oraclePrice, perpVsOraclePct: -5, venues: [],
          },
          error: null,
          detail: 'mock',
        };
      },
    },
  });

  // 手动刷新 + 10s 冷却拦截
  const first = await feed.refreshNow();
  assert.equal(first.refreshed, true);
  assert.equal(rpcCalls, 1);
  assert.equal(first.snapshot.protocol.cappedCrOffHours, true);
  assert.ok(first.snapshot.protocol.estimatedLiveCr !== null && first.snapshot.protocol.estimatedLiveCr < 0.888414);

  t += 3_000;
  const second = await feed.refreshNow();
  assert.equal(second.refreshed, false);
  assert.equal(second.cooldownRemainingMs, 7_000);
  assert.equal(rpcCalls, 1);

  // loop 跑一轮后立即停机，校验回填跑完 phase 边界 (4 -> 3,2,1)
  let stopped = false;
  const ctx = {
    stopped: () => stopped,
    async pause() { stopped = true; },
  };
  t += 15_000;
  const loopDone = feed.loop(ctx);
  setTimeout(() => { stopped = true; feed.shutdown(); }, 50);
  await loopDone;
  assert.equal(backfillBatches, 1);
  const hist = feed.history('all');
  assert.equal(hist.oracleRounds.length, 4);
  assert.equal(hist.storage.backfillState, 'done');
  feed.close();
});

for (const absent of ['404', 'null'] as const) {
  test(`#264 RPC 失效后 Morpho 新状态与 ${absent} 无价、负缓存、独立价格分别处理`, async t => {
    let now = 1_775_375_600_000;
    let failRpc = false;
    let supply = 500_000n;
    let priceRequests = 0;
    let independentPrice: number | null = null;
    let stateLatency = 0;
    const apx = restMarketRow(264);
    const apy = restMarketRow(265, { collateral_token: APYX_CONTRACTS.apxUsd, loan_token: APYX_CONTRACTS.apyUsd });
    const feed = createApyxFeed({
      now: () => now, activePollMs: 30_000, idlePollMs: 30_000, enableBackfill: false, log: () => {},
      rpc: {
        async fetchOnchainSnapshot() {
          if (failRpc) throw new Error('RPC unavailable');
          const result = refOnchain({ at: now, cappedCr: 0.9, roundAgg: 1n, cappedCrUpdatedAt: now, strcOracleUsd: 90, strcOracleUpdatedAt: now });
          result.curves.apxUsdc.spotMidPrice = 0.85;
          result.curves.apyApx.spotMidPrice = 1.4;
          return result;
        },
        async fetchOracleRoundsBatch() { return []; },
      },
      strc: {
        async fetchComparison(oraclePrice) {
          return { ok: true, error: null, detail: 'mock', comparison: {
            source: 'monitor', primaryVenue: 'binance', markPrice: 90, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 0, venues: [],
          } };
        },
      },
      fetchImpl: async url => {
        const u = new URL(url);
        if (u.pathname === '/v0/blue/markets') return jsonResponse({ data: [apx, apy], cursor: null });
        if (u.pathname.endsWith('/state')) {
          const id = u.pathname.includes(apx.market_id) ? apx.market_id : apy.market_id;
          if (id === apx.market_id) now += stateLatency;
          return jsonResponse(restStatePayload(id, {
            total_supply_assets: (supply * 10n ** 18n).toString(),
            total_borrow_assets: (200_000n * 10n ** 18n).toString(),
          }));
        }
        if (u.pathname.endsWith('/price')) {
          priceRequests++;
          if (independentPrice === null && absent === '404') return jsonResponse({}, 404);
          return jsonResponse({ data: { price: independentPrice } });
        }
        throw new Error(`unexpected: ${url}`);
      },
    });
    t.after(() => feed.close());
    const first = await feed.pollOnce();
    assert.equal(priceRequests, 2);
    assert.equal(first.morpho.markets.find(m => m.marketId === apx.market_id)?.supplyUsd, 425_000);
    assert.equal(first.morpho.markets.find(m => m.marketId === apy.market_id)?.supplyUsd, 595_000);
    for (const m of first.morpho.markets) assert.equal(m.rpcPriceAt, now);
    now += first.staleAfterMs + 1;
    failRpc = true;
    supply = 1_000_000n;
    const missing = await feed.pollOnce();
    assert.equal(priceRequests, 2, '命中无价负缓存');
    assert.equal(missing.sources.rpc.error, 'RPC unavailable');
    assert.equal(missing.stale, true);
    assert.equal(missing.sources.morpho.ok, true);
    assert.equal(missing.sources.morpho.at, now);
    const verifyNoPrice = (markets: typeof first.morpho.markets) => {
      assert.equal(markets.length, 2);
      for (const m of markets) {
        assert.equal(m.source, 'rest');
        assert.equal(m.supplyAssets, 1_000_000);
        assert.equal(m.borrowAssets, 200_000);
        assert.equal(m.liquidityAssets, 800_000);
        assert.ok(m.borrowApy !== null);
        assert.equal(m.rpcPriceAt, undefined);
        assert.deepEqual([m.supplyUsd, m.borrowUsd, m.liquidityUsd], [null, null, null]);
      }
    };
    verifyNoPrice(missing.morpho.markets);
    now += 300_001;
    verifyNoPrice((await feed.pollOnce()).morpho.markets);
    assert.equal(priceRequests, 4, '负缓存过期后重新请求价格');
    now += 300_001;
    independentPrice = 0.92;
    const independent = await feed.pollOnce();
    assert.equal(independent.sources.rpc.ok, false);
    for (const m of independent.morpho.markets) {
      assert.equal(m.rpcPriceAt, undefined);
      assert.deepEqual([m.supplyUsd, m.borrowUsd, m.liquidityUsd], [920_000, 184_000, 736_000]);
    }
    // 本轮 RPC 成功，但 REST 返回时它已过期，不能把美元价格时间改成 REST 完成时间。
    failRpc = false;
    independentPrice = null;
    now += 60_001;
    stateLatency = first.staleAfterMs + 1;
    const slow = await feed.pollOnce();
    assert.equal(slow.sources.rpc.ok, true);
    assert.equal(slow.sources.morpho.at, now);
    verifyNoPrice(slow.morpho.markets);
  });
}

test('P1-1：STRC 与 Morpho 采集失败过期后不复用旧价且绝不污染历史样本', async () => {
  let t = 1_775_386_000_000;
  let strcFail = false;
  let morphoFail = false;
  const feed = createApyxFeed({
    now: () => t,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock-rpc',
          blockNumber: 24_811_600,
          blockTimestamp: t,
          apxTotalSupply: 70_000_000,
          apyTotalSupply: 40_000_000,
          apyTotalAssetsInApx: 58_784_000,
          apyVaultRate: 1.4696,
          stakedSharePct: 83.98,
          cappedCr: 0.888414,
          cappedCrRoundId: ((1n << 64n) | 10n).toString(),
          cappedCrUpdatedAt: t - 4 * 3_600_000, // 休市
          strcOracleUsd: 87.1,
          strcOracleUpdatedAt: t - 4 * 3_600_000,
          flashLoanCaps: { apyUsd: 27_800_000, apxUsd: 1_810_000, usdc: 176_500_000 },
          curves: {
            apxUsdc: {
              id: 'apx_usdc', name: 'Curve apxUSD / USDC', address: APYX_CONTRACTS.curveApxUsdc,
              baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
              baseBalance: 2_200_000, quoteBalance: 1_800_000, quoteSharePct: 49, tvlUsd: 3_670_000,
              spotBuyPrice: 0.85, spotSellPrice: 0.848, spotMidPrice: 0.849, spotSpreadBps: 23.5, tiers: [],
            },
            apyApx: {
              id: 'apy_apx', name: 'Curve apyUSD / apxUSD', address: APYX_CONTRACTS.curveApyApx,
              baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
              baseBalance: 1_000_000, quoteBalance: 1_200_000, quoteSharePct: 45, tvlUsd: 2_250_000,
              spotBuyPrice: 1.45, spotSellPrice: 1.448, spotMidPrice: 1.449, spotSpreadBps: 13.8, tiers: [],
            },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: {
      async fetchMarkets() {
        if (morphoFail) return { ok: false, markets: [], error: 'Morpho API 故障', detail: '故障' };
        return {
          ok: true,
          markets: [{
            marketId: MORPHO_CORE_MARKETS[0].marketId.toLowerCase(),
            label: 'apyUSD / USDC', source: 'rest', listed: true,
            collateralSymbol: 'apyUSD', collateralAddress: APYX_CONTRACTS.apyUsd,
            loanSymbol: 'USDC', loanAddress: APYX_CONTRACTS.usdc, lltv: 0.86,
            oraclePrice: 1.3, oracleVsSpotPct: 5,
            supplyAssets: 25_000_000, borrowAssets: 24_750_000, liquidityAssets: 250_000,
            supplyUsd: 25_000_000, borrowUsd: 24_750_000, liquidityUsd: 250_000,
            utilization: 0.99, borrowApy: 0.35, supplyApy: 0.32,
          }],
          error: null,
          detail: 'Morpho API 1 池',
        };
      },
    },
    strc: {
      async fetchComparison(oraclePrice) {
        if (strcFail) {
          return {
            ok: false,
            comparison: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice, perpVsOraclePct: null, venues: [] },
            error: 'HTTP 451',
            detail: 'HTTP 451',
          };
        }
        return {
          ok: true,
          comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 84.0, fundingAnnualized: -0.2, oraclePrice, perpVsOraclePct: -3.56, venues: [] },
          error: null,
          detail: '复用监控',
        };
      },
    },
  });

  // 第 1 轮全部成功，休市估算锚与历史样本均存在
  const s1 = await feed.pollOnce();
  assert.ok(s1.protocol.estimatedLiveCr !== null);
  assert.equal(s1.strc.markPrice, 84.0);
  assert.equal(s1.morpho.markets.length, 1);

  // 10 分钟后 STRC 与 Morpho 同时故障，RPC 仍正常：新样本桶不得写入过期 STRC / Morpho，快照退回 null/空数组
  t += 10 * 60_000;
  strcFail = true;
  morphoFail = true;
  const s2 = await feed.pollOnce();
  assert.equal(s2.sources.rpc.ok, true);
  assert.equal(s2.sources.strc.ok, false);
  assert.equal(s2.strc.markPrice, null);
  assert.equal(s2.protocol.estimatedLiveCr, null);
  assert.equal(s2.ratios.apxToEstimatedCr, null);
  assert.equal(s2.ratios.apxToStrc100, null);
  assert.equal(s2.morpho.markets.length, 0);

  const hist = feed.history('24h');
  assert.equal(hist.samples.length, 2);
  assert.equal(hist.samples[0]!.strcUsd, 84.0);
  assert.equal(hist.samples[0]!.morphoUsdcUtil, 0.99);
  assert.equal(hist.samples[1]!.strcUsd, null, '失败轮次不得落盘过期 STRC');
  assert.equal(hist.samples[1]!.morphoUsdcUtil, null, '失败轮次不得落盘过期 Morpho');
  feed.close();
});

test('历史 RPC 挂起时定时采集仍可更新快照；停机中止后没有迟到的轮次入库', { timeout: 5_000 }, async () => {
  let head = (1n << 64n) + 4n;
  let polls = 0, announceHistory!: () => void, announcePoll!: () => void;
  const historyStarted = new Promise<void>(resolve => { announceHistory = resolve; });
  const nextPoll = new Promise<void>(resolve => { announcePoll = resolve; });
  const client = createApyxRpcClient({ urls: ['https://fixture.invalid'], fetchImpl: async (_u, init) => {
    if (isIrmBorrowRateViewBatch(init)) {
      return Response.json({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
    }
    const freshSec = BigInt(Math.floor(Date.now() / 1_000)) - 5n;
    return Response.json({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ crRoundId: head, blockTimestampSec: freshSec }) });
  } });
  const feed = createApyxFeed({
    activePollMs: 0, idlePollMs: 0,
    rpc: {
      async fetchOnchainSnapshot(signal) {
        const snapshot = await client.fetchOnchainSnapshot(signal);
        if (++polls === 2) announcePoll();
        return snapshot;
      },
      async fetchOracleRoundsBatch(ids, signal) {
        announceHistory();
        await new Promise<void>(resolve => signal!.addEventListener('abort', () => resolve(), { once: true }));
        return ids.map(id => ({ roundId: String(id), at: 1_000, cr: 0.98 }));
      },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], detail: 'fixture', error: null }; } },
    strc: { async fetchComparison() { return { ok: true, comparison: empty.strc, detail: 'fixture', error: null }; } },
  });
  const empty = feed.view({ touch: false });
  const loop = feed.loop({ stopped: () => false, async pause() {} });
  try {
    await historyStarted; head++; feed.wake(); await nextPoll;
    const snapshot = await feed.pollOnce();
    assert.equal(snapshot.protocol.cappedCrRoundId, String(head));
    assert.equal(snapshot.storage.backfillState, 'running');
  } finally { feed.shutdown(); await loop; }
  const final = feed.view({ touch: false }).storage;
  assert.equal(final.oracleRounds, 2);
  assert.equal(final.backfillState, 'partial');
  feed.close();
});

test('一轮采集跨扫描分段时只查一次长期空洞，另一批 RPC 继续补更早历史', async () => {
  const base = 1n << 64n;
  const store = createApyxStore();
  const point = (id: bigint) => ({ roundId: String(id), at: 1_000, cr: 1 });
  store.upsertOracleRounds(Array.from({ length: 60 }, (_, i) => BigInt(i + 1))
    .filter(n => n !== 58n && n !== 3n).map(n => point(base + n)));
  const client = createApyxRpcClient({ urls: ['https://fixture.invalid'], fetchImpl: async (_u, init) => {
    if (isIrmBorrowRateViewBatch(init)) {
      return Response.json({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
    }
    const freshSec = BigInt(Math.floor(Date.now() / 1_000)) - 5n;
    return Response.json({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ crRoundId: base + 60n, blockTimestampSec: freshSec }) });
  } });
  const reads: bigint[] = [];
  let recovered = false;
  const feed = createApyxFeed({
    store, activePollMs: 0, backfillScanBudget: 4, maxBackfillBatches: 2, backfillBatchSize: 1, backfillPauseMs: 0,
    rpc: { fetchOnchainSnapshot: client.fetchOnchainSnapshot, async fetchOracleRoundsBatch(ids) {
      reads.push(...ids.map(id => id - base));
      return ids.filter(id => recovered || id !== base + 58n).map(point);
    } },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], detail: 'fixture', error: null }; } },
    strc: { async fetchComparison() { return { ok: true, comparison: empty.strc, detail: 'fixture', error: null }; } },
  });
  const empty = feed.view({ touch: false });
  const loop = feed.loop({ stopped: () => false, async pause() {} });
  async function waitFor(state: 'partial' | 'done') {
    const start = performance.now();
    while (feed.view({ touch: false }).storage.backfillState !== state) {
      assert.ok(performance.now() - start < 5_000, `等待 ${state} 超时`);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  try {
    await waitFor('partial');
    assert.deepEqual(reads, [58n, 3n]);
    assert.equal(store.status().oracleRounds, 59);
    recovered = true; feed.wake();
    await waitFor('done');
    assert.deepEqual(reads, [58n, 3n, 58n]);
    assert.equal(store.status().oracleRounds, 60);
  } finally { feed.shutdown(); await loop; feed.close(); store.close(); }
});

test('P1-2：Chainlink 回填超批、中断与空批不误标 done，续做完整补齐到 aggRoundId=1', async () => {
  const t = 1_775_386_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'apyx-backfill-'));
  try {
    const s1 = createApyxStore({ dir, log: () => {} });
    s1.upsertOracleRounds([10n, 9n, 8n, 7n].map(n => ({
      roundId: ((1n << 64n) | n).toString(),
      at: t - Number(10n - n) * 3_600_000,
      cr: 0.9,
    })));
    s1.close();

    // 第 1 次重启：单批空返回 -> 必须保持 partial
    let emptyMode = true;
    const fetchedAggs: bigint[] = [];
    const mkFeed = () => createApyxFeed({
      dir,
      now: () => t,
      log: () => {},
      backfillBatchSize: 3,
      maxBackfillBatches: 1,
      backfillPauseMs: 0,
      rpc: {
        async fetchOnchainSnapshot() {
          return {
            endpointLabel: 'mock', blockNumber: 1, blockTimestamp: t,
            apxTotalSupply: null, apyTotalSupply: null, apyTotalAssetsInApx: null, apyVaultRate: null, stakedSharePct: null,
            cappedCr: 0.8884, cappedCrRoundId: ((1n << 64n) | 10n).toString(), cappedCrUpdatedAt: t,
            strcOracleUsd: null, strcOracleUpdatedAt: null,
            flashLoanCaps: { apyUsd: null, apxUsd: null, usdc: null },
            curves: {
              apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.85, spotSellPrice: 0.85, spotMidPrice: 0.85, spotSpreadBps: 0, tiers: [] },
              apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.45, spotSellPrice: 1.45, spotMidPrice: 1.45, spotSpreadBps: 0, tiers: [] },
            },
            morphoCoreMarkets: new Map(),
          };
        },
        async fetchOracleRoundsBatch(ids) {
          if (emptyMode) return [];
          for (const id of ids) fetchedAggs.push(id & ((1n << 64n) - 1n));
          return ids.map(id => ({
            roundId: id.toString(),
            at: t - Number(10n - (id & ((1n << 64n) - 1n))) * 3_600_000,
            cr: 0.9,
          }));
        },
      },
      morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
      strc: { async fetchComparison() { return { ok: false, comparison: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice: null, perpVsOraclePct: null, venues: [] }, error: null, detail: 'none' }; } },
    });

    const f1 = mkFeed();
    let stop1 = false;
    const p1 = f1.loop({ stopped: () => stop1, async pause() {} });
    await new Promise(r => setTimeout(r, 30));
    stop1 = true;
    f1.shutdown();
    await p1;
    assert.equal(f1.view({ touch: false }).storage.backfillState, 'partial', '空批不得标 done');
    f1.close();

    // 第 2 次重启：恢复 RPC，maxBackfillBatches=1 -> 先补 6,5,4 停在 partial
    emptyMode = false;
    const f2 = mkFeed();
    let stop2 = false;
    const p2 = f2.loop({ stopped: () => stop2, async pause() {} });
    await new Promise(r => setTimeout(r, 30));
    stop2 = true;
    f2.shutdown();
    await p2;
    assert.deepEqual(fetchedAggs, [6n, 5n, 4n]);
    assert.equal(f2.view({ touch: false }).storage.backfillState, 'partial');
    f2.close();

    // 第 3 次重启：从 minAgg=4 继续补齐 3,2,1 并正式标 done
    const f3 = mkFeed();
    let stop3 = false;
    const p3 = f3.loop({ stopped: () => stop3, async pause() {} });
    await new Promise(r => setTimeout(r, 30));
    stop3 = true;
    f3.shutdown();
    await p3;
    assert.deepEqual(fetchedAggs, [6n, 5n, 4n, 3n, 2n, 1n]);
    assert.equal(f3.view({ touch: false }).storage.backfillState, 'done');
    assert.equal(f3.history('all').oracleRounds.length, 10);
    f3.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // Round 2 P1 回归：库中已有 aggRoundId=1..4（常态），离线后 head=10，命中批上限、部分返回与重启留洞 {6,5} 时绝不误标 done 并完整补齐
  const holeDir = mkdtempSync(join(tmpdir(), 'apyx-backfill-hole-'));
  try {
    const seed = createApyxStore({ dir: holeDir, log: () => {} });
    seed.upsertOracleRounds([1n, 2n, 3n, 4n].map(n => ({
      roundId: ((1n << 64n) | n).toString(),
      at: t - Number(10n - n) * 3_600_000,
      cr: 0.92,
    })));
    seed.close();

    let dropFiveOnce = true;
    const reqLog: bigint[][] = [];
    const mkHoleFeed = () => createApyxFeed({
      dir: holeDir,
      now: () => t,
      log: () => {},
      backfillBatchSize: 3,
      maxBackfillBatches: 1,
      backfillPauseMs: 0,
      rpc: {
        async fetchOnchainSnapshot() {
          return {
            endpointLabel: 'mock', blockNumber: 1, blockTimestamp: t,
            apxTotalSupply: null, apyTotalSupply: null, apyTotalAssetsInApx: null, apyVaultRate: null, stakedSharePct: null,
            cappedCr: 0.8884, cappedCrRoundId: ((1n << 64n) | 10n).toString(), cappedCrUpdatedAt: t,
            strcOracleUsd: null, strcOracleUpdatedAt: null,
            flashLoanCaps: { apyUsd: null, apxUsd: null, usdc: null },
            curves: {
              apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.85, spotSellPrice: 0.85, spotMidPrice: 0.85, spotSpreadBps: 0, tiers: [] },
              apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.45, spotSellPrice: 1.45, spotMidPrice: 1.45, spotSpreadBps: 0, tiers: [] },
            },
            morphoCoreMarkets: new Map(),
          };
        },
        async fetchOracleRoundsBatch(ids) {
          const aggs = ids.map(id => id & ((1n << 64n) - 1n));
          reqLog.push(aggs);
          // 模拟 6,5 同批请求时仅返回 6（5 临时回退）
          const keep = dropFiveOnce && aggs.includes(5n) ? ids.filter(id => (id & ((1n << 64n) - 1n)) !== 5n) : ids;
          if (dropFiveOnce && aggs.includes(5n)) dropFiveOnce = false;
          return keep.map(id => ({
            roundId: id.toString(),
            at: t - Number(10n - (id & ((1n << 64n) - 1n))) * 3_600_000,
            cr: 0.9,
          }));
        },
      },
      morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
      strc: { async fetchComparison() { return { ok: false, comparison: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice: null, perpVsOraclePct: null, venues: [] }, error: null, detail: 'none' }; } },
    });

    const runPass = async () => {
      const f = mkHoleFeed();
      let stop = false;
      const done = f.loop({ stopped: () => stop, async pause() {} });
      await new Promise(r => setTimeout(r, 30));
      stop = true;
      f.shutdown();
      await done;
      const state = f.view({ touch: false }).storage.backfillState;
      const count = f.history('all').oracleRounds.length;
      f.close();
      return { state, count };
    };

    // Pass 1：抓 [9,8,7] 命中批上限 -> 即使库中已有 agg=1，也必须保持 partial（留洞 6,5）
    const p1 = await runPass();
    assert.equal(p1.state, 'partial');
    assert.equal(p1.count, 8);

    // Pass 2：抓 [6,5] 仅返回 [6]（5 丢失）-> 必须保持 partial
    const p2 = await runPass();
    assert.equal(p2.state, 'partial');
    assert.equal(p2.count, 9);

    // Pass 3：仅重抓缺失的 [5] -> 全量 1..10 补齐并标 done
    const p3 = await runPass();
    assert.equal(p3.state, 'done');
    assert.equal(p3.count, 10);
    assert.deepEqual(reqLog, [[9n, 8n, 7n], [6n, 5n], [5n]]);
  } finally {
    rmSync(holeDir, { recursive: true, force: true });
  }
});

test('P1-3 & P2-1：空闲 5m 第 4 分钟冷打开不误闪过期，且 0–30s 打开由 rescheduleWaiter 自动到期唤醒', async () => {
  // 1) P2-1：idlePollMs=300_000，第 4 分钟（240s > 180s 活跃过期阈值）首次打开页面不误报 stale
  let t1 = 1_775_386_000_000;
  const coldFeed = createApyxFeed({
    now: () => t1,
    log: () => {},
    enableBackfill: false,
    activePollMs: 30_000,
    idlePollMs: 300_000,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock', blockNumber: 1, blockTimestamp: t1,
          apxTotalSupply: null, apyTotalSupply: null, apyTotalAssetsInApx: null, apyVaultRate: null, stakedSharePct: null,
          cappedCr: 0.8884, cappedCrRoundId: ((1n << 64n) | 1n).toString(), cappedCrUpdatedAt: t1,
          strcOracleUsd: null, strcOracleUpdatedAt: null,
          flashLoanCaps: { apyUsd: null, apxUsd: null, usdc: null },
          curves: {
            apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.85, spotSellPrice: 0.85, spotMidPrice: 0.85, spotSpreadBps: 0, tiers: [] },
            apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.45, spotSellPrice: 1.45, spotMidPrice: 1.45, spotSpreadBps: 0, tiers: [] },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison() { return { ok: false, comparison: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice: null, perpVsOraclePct: null, venues: [] }, error: null, detail: 'none' }; } },
  });
  await coldFeed.pollOnce();
  t1 += 240_000; // 空闲第 4 分钟（> 180s 活跃下限，仍在 5m 周期内）
  const coldSnap = coldFeed.view({ touch: true });
  assert.equal(coldSnap.staleAfterMs, 660_000);
  assert.equal(coldSnap.stale, false, '空闲第 4 分钟冷打开不得误闪过期');
  coldFeed.close();

  // 2) P1-3：0–activePollMs 内单次 touch，通过 rescheduleWaiter 自主缩短 60s 长休眠到期唤醒（不靠第二次 touch）
  let t2 = 1_775_386_000_000;
  let polls = 0;
  const wakeFeed = createApyxFeed({
    now: () => t2,
    log: () => {},
    enableBackfill: false,
    activePollMs: 80,
    idlePollMs: 60_000,
    activeViewerTtlMs: 5_000,
    rpc: {
      async fetchOnchainSnapshot() {
        polls++;
        return {
          endpointLabel: 'mock', blockNumber: polls, blockTimestamp: t2,
          apxTotalSupply: null, apyTotalSupply: null, apyTotalAssetsInApx: null, apyVaultRate: null, stakedSharePct: null,
          cappedCr: 0.8884, cappedCrRoundId: ((1n << 64n) | 1n).toString(), cappedCrUpdatedAt: t2,
          strcOracleUsd: null, strcOracleUpdatedAt: null,
          flashLoanCaps: { apyUsd: null, apxUsd: null, usdc: null },
          curves: {
            apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.85, spotSellPrice: 0.85, spotMidPrice: 0.85, spotSpreadBps: 0, tiers: [] },
            apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.45, spotSellPrice: 1.45, spotMidPrice: 1.45, spotSpreadBps: 0, tiers: [] },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison() { return { ok: false, comparison: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice: null, perpVsOraclePct: null, venues: [] }, error: null, detail: 'none' }; } },
  });

  let stopped = false;
  const loopDone = wakeFeed.loop({ stopped: () => stopped, async pause() {} });
  await new Promise(r => setTimeout(r, 25));
  assert.equal(polls, 1);

  // t2 仅推进 20ms (< activePollMs=80ms)，仅调用一次 touch：rescheduleWaiter 应把 60s 缩短至 ~60ms 并自动到期唤醒
  t2 += 20;
  wakeFeed.view({ touch: true });
  await new Promise(r => setTimeout(r, 140));
  assert.ok(polls >= 2, `rescheduleWaiter 应自主缩短长休眠到期唤醒，实际 polls=${polls}`);

  stopped = true;
  wakeFeed.shutdown();
  await loopDone;
  wakeFeed.close();
});

test('RPC 响应超 2 MiB 限制与总预算耗尽保护，以及 STRC 缺 mark 时保留新鲜 bid/ask', async () => {
  const hugeClient = createApyxRpcClient({
    urls: ['https://huge.example.invalid'],
    fetchImpl: async () => new Response('x'.repeat(2 * 1024 * 1024 + 64), { status: 200, headers: { 'content-type': 'application/json' } }),
  });
  await assert.rejects(() => hugeClient.fetchOnchainSnapshot(), /大小限制|均失败/);

  const t = 1_775_386_000_000;
  const strcClient = createApyxStrcClient({
    now: () => t,
    fetchImpl: async () => new Response('offline', { status: 503 }),
    perpetualQuotes: () => [{
      exchange: 'lighter', symbol: 'STRC-USD', base: 'STRC',
      bid: 86.9, ask: 87.1, mark: null, last: null,
      fundingRate: -0.0001, fundingIntervalHours: 1,
      receivedAt: t - 5_000, markAt: t - 900_000, bidAskAt: t - 3_000, fundingAt: t - 5_000,
    }],
  });
  const res = await strcClient.fetchComparison(87.0);
  assert.equal(res.ok, true);
  assert.equal(res.comparison.markPrice, 87.0);
});

test('Apyx 存储缓存与 feed.history 时间戳锚定：稳定命中且写入/回填态变化立即失效', async () => {
  let t = 1_775_386_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'apyx-cache-'));
  try {
    const store = createApyxStore({ dir, log: () => {} });
    const feed = createApyxFeed({
      store,
      now: () => t,
      log: () => {},
      enableBackfill: false,
      rpc: {
        async fetchOnchainSnapshot() {
          return {
            endpointLabel: 'mock', blockNumber: 100, blockTimestamp: t,
            apxTotalSupply: null, apyTotalSupply: null, apyTotalAssetsInApx: null, apyVaultRate: 1.47, stakedSharePct: null,
            cappedCr: 0.9, cappedCrRoundId: ((1n << 64n) | 1n).toString(), cappedCrUpdatedAt: t,
            strcOracleUsd: null, strcOracleUpdatedAt: null,
            flashLoanCaps: { apyUsd: null, apxUsd: null, usdc: null },
            curves: {
              apxUsdc: { id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc, baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 0.85, spotSellPrice: 0.85, spotMidPrice: 0.85, spotSpreadBps: 0, tiers: [] },
              apyApx: { id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx, baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true, baseBalance: 1, quoteBalance: 1, quoteSharePct: 50, tvlUsd: 2, spotBuyPrice: 1.45, spotSellPrice: 1.45, spotMidPrice: 1.45, spotSpreadBps: 0, tiers: [] },
            },
            morphoCoreMarkets: new Map(),
          };
        },
        async fetchOracleRoundsBatch() { return []; },
      },
      morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
      strc: { async fetchComparison() { return { ok: false, comparison: { source: 'none', primaryVenue: null, markPrice: null, fundingAnnualized: null, oraclePrice: null, perpVsOraclePct: null, venues: [] }, error: null, detail: 'none' }; } },
    });

    // 1) 首次轮询前（空库冷启）：推进时钟不应改变 history 的 from/to/generatedAt
    const cold1 = feed.history('7d');
    t += 12_000;
    const cold2 = feed.history('7d');
    assert.deepEqual(cold2, cold1);

    // 2) 首次轮询后：锚定到 lastPollAt，两次轮询之间时钟推进仍字节级一致
    await feed.pollOnce();
    const poll1At = t;
    const h1 = feed.history('7d');
    assert.equal(h1.to, poll1At);
    assert.equal(h1.generatedAt, poll1At);
    assert.equal(h1.samples.length, 1);

    t += 15_000;
    const h2 = feed.history('7d');
    assert.equal(JSON.stringify(h2), JSON.stringify(h1), '轮询间隙推进时钟不得引起 history 字节变化');

    // 3) 写入新 5m 桶样本（或预言机轮次）后缓存立即失效且更新视图
    t += 300_000;
    await feed.pollOnce();
    const h3 = feed.history('7d');
    assert.equal(h3.to, t);
    assert.equal(h3.samples.length, 2);

    // 4) backfillState 切换时读取同一时间戳的 store.history 必须立即体现新状态
    const idleView = store.history('24h', t, 'idle');
    const doneView = store.history('24h', t, 'done');
    assert.equal(idleView.storage.backfillState, 'idle');
    assert.equal(doneView.storage.backfillState, 'done');

    assert.equal(store.upsertOracleRounds([{ roundId: '99', at: t + 1_000, cr: 0.91 }]), 1);
    const afterRound = store.history('24h', t + 1_000, 'done');
    assert.equal(afterRound.oracleRounds.length, 2);

    // 4b) 无新写入时时钟前进命中前向缓存（复用降采样数组引用，但更新 from/to/generatedAt）；左边界滑出最早点时必须失效重查
    const fwd1 = store.history('24h', t + 5_000, 'done');
    const fwd2 = store.history('24h', t + 15_000, 'done');
    assert.equal(fwd2.samples, fwd1.samples, '窗口内无新写入且未滑出最早样本时应复用缓存样本数组');
    assert.equal(fwd2.oracleRounds, fwd1.oracleRounds);
    assert.equal(fwd2.to, t + 15_000);
    assert.equal(fwd2.from, t + 15_000 - 24 * 3_600_000);
    const oldestSampleAt = fwd1.samples[0]!.at;
    const slid = store.history('24h', oldestSampleAt + 24 * 3_600_000 + 60_000, 'done');
    assert.ok(slid.samples.length < fwd1.samples.length, '左边界越过最早样本时必须失效缓存并淘汰旧点');

    // 5) range='all' 途中触发 DB 异常降级时，from 必须同步回退到降级后内存态起点而非旧 DB 起点
    const degradeDir = mkdtempSync(join(tmpdir(), 'apyx-degrade-from-'));
    try {
      const sDeg = createApyxStore({ dir: degradeDir, log: () => {} });
      sDeg.upsertOracleRounds([{ roundId: '1', at: t - 30 * 86_400_000, cr: 0.85 }]);
      sDeg.recordSample({
        cappedCr: 0.9, apxUsd: 0.85, apyInApx: 1.45, apyVaultRate: 1.47, apyImpliedUsd: 1.23,
        strcUsd: 87, apxToCr: 0.95, apyToVault: 0.98, apyToNav: 0.94,
        curveUsdcBal: 1e6, morphoUsdcUtil: 0.9, morphoUsdcBorrowApy: 0.2, morphoApxUtil: 0.8, morphoApxBorrowApy: 0.1,
      }, t - 30 * 86_400_000);
      // 先通过 DatabaseSync 删除表，随后在 history('all') 时触发 SQL 错误并降级内存态（此时 mem 为空）
      const rawConn = new (await import('node:sqlite')).DatabaseSync(join(degradeDir, 'apyx.sqlite'));
      rawConn.exec('DROP TABLE apyx_samples');
      rawConn.close();
      const degAll = sDeg.history('all', t, 'idle');
      assert.equal(degAll.storage.degraded, true);
      assert.equal(degAll.from, t - 90 * 86_400_000, 'all 降级为空内存态后 from 不应保留降级前旧库起点');
      sDeg.close();
    } finally {
      rmSync(degradeDir, { recursive: true, force: true });
    }

    feed.close();
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1-12：陈旧区块时间/超前时间/高度大幅回退触发 RPC 故障转移，且 borrowRateView 失败时无缝回落同块 rateAtTarget', async () => {
  const staleUrl = 'https://stale-node.example.invalid';
  const freshUrl = 'https://fresh-node.example.invalid';
  let t = 1_775_376_000_000;
  const nowSec = BigInt(Math.floor(t / 1_000));
  const seen: string[] = [];

  // 1) staleUrl 滞后 180 秒 -> 拒绝并自动故障转移到 freshUrl；且 freshUrl 拒绝 borrowRateView blockTag 时无缝回落 irm_formula
  const rpc1 = createApyxRpcClient({
    urls: [staleUrl, freshUrl],
    now: () => t,
    fetchImpl: async (url, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        return jsonResponse({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'missing trie node' } });
      }
      seen.push(url);
      if (url === staleUrl) {
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_811_590n, blockTimestampSec: nowSec - 180n }) });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_811_620n, blockTimestampSec: nowSec - 6n, crUpdatedSec: nowSec - 60n }) });
    },
  });

  const s1 = await rpc1.fetchOnchainSnapshot();
  assert.deepEqual(seen, [staleUrl, freshUrl]);
  assert.equal(s1.endpointLabel, 'fresh-node.example.invalid');
  assert.equal(s1.blockNumber, 24_811_620);
  const usdcDet = s1.morphoCoreDetails?.get(MORPHO_CORE_MARKETS[0].marketId.toLowerCase());
  assert.equal(usdcDet?.borrowRateSource, 'irm_formula');
  assert.ok(usdcDet?.borrowApy !== null && usdcDet !== undefined && usdcDet.borrowApy > 0.25 && usdcDet.borrowApy < 0.6);

  // 2) 区块高度相对已见最高块回退 >10 块 -> 拒绝并切节点；轻微重组 <=10 块放行
  t += 40_000; // 冷却结束，staleUrl 重回首位
  const nowSec2 = BigInt(Math.floor(t / 1_000));
  seen.length = 0;
  const rpc2 = createApyxRpcClient({
    urls: [staleUrl, freshUrl],
    now: () => t,
    fetchImpl: async (url, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
      }
      seen.push(url);
      // 第 1 次建立高水位 24_811_700；第 2 次 staleUrl 回退 25 块（24_811_675）被拒，切到 freshUrl（24_811_702）
      if (seen.length === 1) {
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_811_700n, blockTimestampSec: nowSec2 - 4n }) });
      }
      if (url === staleUrl) {
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_811_675n, blockTimestampSec: nowSec2 - 4n }) });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_811_702n, blockTimestampSec: nowSec2 - 4n }) });
    },
  });
  await rpc2.fetchOnchainSnapshot();
  const s2 = await rpc2.fetchOnchainSnapshot();
  assert.equal(s2.endpointLabel, 'fresh-node.example.invalid');
  assert.equal(s2.blockNumber, 24_811_702);

  // 3) 所有节点区块时间超前 >30s -> 全失败抛错
  const futureRpc = createApyxRpcClient({
    urls: [staleUrl],
    now: () => t,
    fetchImpl: async () => jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockTimestampSec: nowSec2 + 60n }) }),
  });
  await assert.rejects(() => futureRpc.fetchOnchainSnapshot(), /超前/);
});

test('P1-12：Morpho REST 宕机/超时/下线时无缝以链上 Multicall3+IRM 供数且绝不标异常；REST 正常时仅作新池与元数据增强', async () => {
  const nowSec = 1_775_375_600n;
  const usdcId = MORPHO_CORE_MARKETS[0].marketId.toLowerCase();
  const apxId = MORPHO_CORE_MARKETS[1].marketId.toLowerCase();
  const m0 = {
    totalSupplyAssets: 25_000_000_000_000n,
    totalSupplyShares: 25_000_000_000_000n,
    totalBorrowAssets: 24_370_000_000_000n,
    totalBorrowShares: 24_370_000_000_000n,
    lastUpdate: nowSec,
    fee: 0n,
  };
  const m1 = {
    totalSupplyAssets: 3_000_000n * 10n ** 18n,
    totalSupplyShares: 3_000_000n * 10n ** 18n,
    totalBorrowAssets: 2_668_500n * 10n ** 18n,
    totalBorrowShares: 2_668_500n * 10n ** 18n,
    lastUpdate: nowSec,
    fee: 0n,
  };
  const onchainCore = new Map([[usdcId, m0], [apxId, m1]]);
  const onchainDetails = new Map([
    [usdcId, {
      market: m0,
      oraclePriceRaw: 1_364_560_650_574_605_380_202_541n,
      rateAtTargetRaw: 2_678_897_465n,
      borrowRatePerSecondRaw: 8_700_238_041n,
      borrowApy: 0.315702,
      supplyApy: 0.307746,
      borrowRateSource: 'irm_view' as const,
    }],
    [apxId, {
      market: m1,
      oraclePriceRaw: 1_470_614_701_234_895_291_000_000_000_000_000_000n,
      rateAtTargetRaw: 2_298_834_625n,
      borrowRatePerSecondRaw: 2_278_676_499n,
      borrowApy: 0.074505,
      supplyApy: 0.066272,
      borrowRateSource: 'irm_view' as const,
    }],
  ]);
  const spots = { apxSpotMid: 0.85, apyInApxMid: 1.45, apyImpliedUsd: 1.2325 };

  // Morpho REST 完全宕机 (HTTP 503) -> ok=true, error=null, discoveryComplete=false, 两核心池均有精确链上 borrowApy 与 oraclePrice
  const downClient = createApyxMorphoClient({
    fetchImpl: async () => new Response('offline', { status: 503 }),
  });
  const resDown = await downClient.fetchMarkets(onchainCore, spots, undefined, onchainDetails);
  assert.equal(resDown.ok, true);
  assert.equal(resDown.error, null);
  assert.equal(resDown.discoveryComplete, false);
  assert.equal(resDown.markets.length, 2);
  assert.equal(resDown.markets[0]!.source, 'onchain_irm');
  assert.equal(resDown.markets[0]!.borrowApySource, 'onchain_irm');
  assert.equal(resDown.markets[0]!.borrowApy, 0.3157);
  assert.equal(resDown.markets[0]!.oraclePrice, 1.364561);
  assert.ok((resDown.markets[0]!.oracleVsSpotPct ?? 0) > 10);
  assert.equal(resDown.markets[1]!.source, 'onchain_irm');
  assert.equal(resDown.markets[1]!.borrowApy, 0.07451);

  const oneIrm = new Map(onchainDetails);
  oneIrm.delete(MORPHO_CORE_MARKETS[1].marketId);
  const mixed = await downClient.fetchMarkets(onchainCore, spots, undefined, oneIrm);
  assert.match(mixed.detail, /^链上核心池 2 池/);
  assert.deepEqual(mixed.markets.map(m => m.source), ['onchain_irm', 'onchain_fallback']);

  // Morpho REST 正常且返回核心池 + 1 个新发现的高 TVL 池：已具备 onchain_irm 的核心池跳过 /state 并采信链上 IRM，同时保留新池
  const extraId = '0x' + '99'.repeat(32);
  const stateQueried: string[] = [];
  const coreRow = restMarketRow(1, {
    market_id: usdcId,
    collateral_token: APYX_CONTRACTS.apyUsd,
    loan_token: APYX_CONTRACTS.usdc,
  });
  const extraRow = restMarketRow(2, {
    market_id: extraId,
    collateral_token: APYX_CONTRACTS.apxUsd,
    loan_token: APYX_CONTRACTS.usdc,
  });
  const upClient = createApyxMorphoClient({
    now: () => Number(nowSec) * 1_000,
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.has('collateral_tokens') || u.searchParams.has('collateral_token')) {
          return jsonResponse({ data: [coreRow, extraRow], cursor: null });
        }
        return jsonResponse({ data: [], cursor: null });
      }
      if (u.pathname.endsWith('/state')) {
        const id = u.pathname.split('/')[4]!.slice(2);
        stateQueried.push(id);
        return jsonResponse(restStatePayload(extraId, {
          total_supply_assets: '2000000000000',
          total_borrow_assets: '1500000000000',
          rate_at_target_per_second_wad: '3500000000',
        }));
      }
      if (u.pathname.endsWith('/price')) {
        return jsonResponse({ data: { price: 1 } });
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  const resUp = await upClient.fetchMarkets(onchainCore, spots, undefined, onchainDetails);
  assert.equal(resUp.ok, true);
  assert.equal(resUp.discoveryComplete, true);
  assert.deepEqual(stateQueried, [extraId], '已有完整 onchain_irm 的核心池须跳过 REST /state');
  assert.equal(resUp.markets.length, 3);
  assert.equal(resUp.markets[0]!.borrowApy, 0.3157);
  assert.equal(resUp.markets[0]!.borrowApySource, 'onchain_irm');
  assert.equal(resUp.markets[2]!.marketId, extraId);
  assert.equal(resUp.markets[2]!.source, 'rest');
  assert.equal(resUp.markets[2]!.borrowApySource, 'rest');
  assert.equal(resUp.markets[2]!.supplyUsd, 2_000_000);
  assert.ok((resUp.markets[2]!.borrowApy ?? 0) > 0);

  const partialRow = restMarketRow(1);
  const partialClient = createApyxMorphoClient({
    now: () => Number(nowSec) * 1_000,
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.has('loan_token')) return jsonResponse({ data: null });
        return jsonResponse({ data: [partialRow], cursor: null });
      }
      if (u.pathname.endsWith('/state')) return jsonResponse(restStatePayload(partialRow.market_id));
      if (u.pathname.endsWith('/price')) return jsonResponse({ data: { price: 0.85 } });
      throw new Error(`unexpected: ${url}`);
    },
  });
  const partial = await partialClient.fetchMarkets(onchainCore, spots, undefined, onchainDetails);
  assert.equal(partial.ok, true);
  assert.equal(partial.error, null);
  assert.equal(partial.discoveryComplete, false);
  assert.match(partial.detail, /市场发现不完整/);
  assert.deepEqual(partial.markets.map(m => m.source), ['onchain_irm', 'onchain_irm', 'rest']);
});

test('P0-5：feed 快照暴露 apyVaultRate 历史峰值/回撤（跨重启恢复）、apxTotalSupply 增发变化率与预言机时差', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-p05-baseline-'));
  let t = 1_775_400_000_000;
  let vaultRate = 1.48;
  let apxSupply = 70_000_000;
  let strcUpdatedOffsetMs = 600_000; // STRC 晚于 CR 600 秒更新

  const makeFeed = () => createApyxFeed({
    dir,
    now: () => t,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          endpointLabel: 'mock-rpc',
          blockNumber: 24_811_800,
          blockTimestamp: t - 5_000,
          apxTotalSupply: apxSupply,
          apyTotalSupply: 40_000_000,
          apyTotalAssetsInApx: 59_000_000,
          apyVaultRate: vaultRate,
          stakedSharePct: 84,
          cappedCr: 0.96,
          cappedCrRoundId: '900',
          cappedCrUpdatedAt: t - 900_000,
          strcOracleUsd: 95,
          strcOracleUpdatedAt: t - 900_000 + strcUpdatedOffsetMs,
          flashLoanCaps: { apyUsd: 10_000_000, apxUsd: 1_000_000, usdc: 100_000_000 },
          curves: {
            apxUsdc: {
              id: 'apx_usdc', name: 'a', address: APYX_CONTRACTS.curveApxUsdc,
              baseSymbol: 'apxUSD', quoteSymbol: 'USDC', coinsVerified: true,
              baseBalance: 2_000_000, quoteBalance: 2_000_000, quoteSharePct: 50, tvlUsd: 4_000_000,
              spotBuyPrice: 0.95, spotSellPrice: 0.948, spotMidPrice: 0.949, spotSpreadBps: 21, tiers: [],
              math: { amp: '100', feeRaw: '20000000', offpegFeeMultiplierRaw: '100000000000', baseBalanceRaw: '2000000000000000000000000', quoteBalanceRaw: '2000000000000', baseDecimals: 18, quoteDecimals: 6 },
            },
            apyApx: {
              id: 'apy_apx', name: 'b', address: APYX_CONTRACTS.curveApyApx,
              baseSymbol: 'apyUSD', quoteSymbol: 'apxUSD', coinsVerified: true,
              baseBalance: 1_000_000, quoteBalance: 1_480_000, quoteSharePct: 50, tvlUsd: 2_800_000,
              spotBuyPrice: 1.48, spotSellPrice: 1.478, spotMidPrice: 1.479, spotSpreadBps: 13.5, tiers: [],
              math: { amp: '5', feeRaw: '20000000', offpegFeeMultiplierRaw: '25000000000', baseBalanceRaw: '1000000000000000000000000', quoteBalanceRaw: '1480000000000000000000000', baseDecimals: 18, quoteDecimals: 18 },
            },
          },
          morphoCoreMarkets: new Map(),
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison(oraclePrice) { return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 95, fundingAnnualized: -0.1, oraclePrice, perpVsOraclePct: 0, venues: [] }, error: null, detail: 'ok' }; } },
  });

  try {
    const f1 = makeFeed();
    const s1 = await f1.pollOnce();
    assert.equal(s1.protocol.apyVaultRatePeak, 1.48);
    assert.equal(s1.protocol.apyVaultRateDrawdownBps, 0);
    assert.equal(s1.protocol.apxSupplyBaseline, 70_000_000);
    assert.equal(s1.protocol.apxSupplyChangePct, 0);
    assert.equal(s1.protocol.oracleTimeSkewSec, 600);
    assert.equal(s1.protocol.cappedCrAgeMs, 900_000);
    f1.close();

    // 模拟重启后金库净值回撤 25 bps 且 apxUSD 异常增发 +15%
    t += 300_000;
    vaultRate = 1.4763; // (1.48 - 1.4763) / 1.48 = 25 bps
    apxSupply = 80_500_000; // +15%
    const f2 = makeFeed();
    const s2 = await f2.pollOnce();
    assert.equal(s2.protocol.apyVaultRatePeak, 1.48, '重启后须从 apyx.sqlite 保留历史峰值基线');
    assert.equal(s2.protocol.apyVaultRateDrawdownBps, 25);
    assert.equal(s2.protocol.apyVaultRateDrawdownPct, 0.25);
    assert.equal(s2.protocol.apxSupplyBaseline, 70_000_000);
    assert.equal(s2.protocol.apxSupplyChangePct, 15);
    f2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function refOnchain(over: { cappedCr: number; roundAgg: bigint; cappedCrUpdatedAt: number; strcOracleUsd: number; strcOracleUpdatedAt: number; at: number }) {
  const pool = (id: 'apx_usdc' | 'apy_apx', mid: number) => ({
    id, name: id, address: id === 'apx_usdc' ? APYX_CONTRACTS.curveApxUsdc : APYX_CONTRACTS.curveApyApx,
    baseSymbol: id === 'apx_usdc' ? 'apxUSD' : 'apyUSD', quoteSymbol: id === 'apx_usdc' ? 'USDC' : 'apxUSD', coinsVerified: true,
    baseBalance: 2_000_000, quoteBalance: 2_000_000, quoteSharePct: 50, tvlUsd: 4_000_000,
    spotBuyPrice: mid + 0.001, spotSellPrice: mid - 0.001, spotMidPrice: mid, spotSpreadBps: 20, tiers: [],
  });
  return {
    endpointLabel: 'mock-rpc', blockNumber: 24_900_000, blockTimestamp: over.at,
    apxTotalSupply: 70_000_000, apyTotalSupply: 40_000_000, apyTotalAssetsInApx: 58_784_000, apyVaultRate: 1.4696, stakedSharePct: 83.98,
    cappedCr: over.cappedCr, cappedCrRoundId: ((1n << 64n) | over.roundAgg).toString(), cappedCrUpdatedAt: over.cappedCrUpdatedAt,
    strcOracleUsd: over.strcOracleUsd, strcOracleUpdatedAt: over.strcOracleUpdatedAt,
    flashLoanCaps: { apyUsd: 1, apxUsd: 1, usdc: 1 },
    curves: { apxUsdc: pool('apx_usdc', 0.9032), apyApx: pool('apy_apx', 1.449) },
    morphoCoreMarkets: new Map(),
  };
}

test('实时理论 CR 的 STRC 基准取 CR 轮次更新时刻的价格，不把 CR 已反映的涨幅再算一遍', async () => {
  // 2026-12-07 实况：CR 在盘前已更新到 0.927728，Chainlink STRC/USD 仍停在上周五收盘 87.10，永续 91.66
  let t = Date.parse('2026-12-07T08:22:50Z');
  let crAt = Date.parse('2026-12-07T06:50:47Z');
  let cr = 0.927728;
  let roundAgg = 805n;
  let klineOk = true;
  const klineCalls: number[] = [];
  const feed = createApyxFeed({
    now: () => t,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return refOnchain({ cappedCr: cr, roundAgg, cappedCrUpdatedAt: crAt, strcOracleUsd: 87.1004, strcOracleUpdatedAt: Date.parse('2026-12-04T21:00:35Z'), at: t });
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: {
      async fetchComparison(oraclePrice) {
        return {
          ok: true,
          comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 91.66, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 5.24, venues: [] },
          error: null, detail: 'mock',
        };
      },
      async fetchPriceAt(atMs, preferVenue) {
        klineCalls.push(atMs);
        assert.equal(preferVenue === null || preferVenue === 'binance', true);
        return klineOk ? { price: 91.5, at: atMs, source: 'binance_kline' } : null;
      },
    },
  });

  const s1 = await feed.pollOnce();
  assert.deepEqual(klineCalls, [crAt]);
  assert.equal(s1.protocol.strcRefUsd, 91.5);
  assert.equal(s1.protocol.strcRefAt, crAt);
  assert.equal(s1.protocol.strcRefSource, 'binance_kline');
  assert.equal(s1.protocol.strcVsRefPct, 0.17);
  assert.equal(s1.strc.perpVsOraclePct, 5.23);
  // 旧算法给出 0.927728 × (1 + 0.8 × 5.24%) ≈ 0.9666；同一时间基准下应贴近官方 CR
  assert.equal(s1.protocol.estimatedLiveCr, 0.929026);
  assert.ok(Math.abs(s1.ratios.apxToEstimatedCrDiscountPct! - s1.ratios.apxToCrDiscountPct!) < 0.2);

  // 同一轮次不重复取基准价
  t += 30_000;
  await feed.pollOnce();
  assert.equal(klineCalls.length, 1);

  // 新轮次取不到 K 线、Chainlink 又不是同一时刻：不沿用上一轮基准，实时理论 CR 置空
  t += 30_000;
  roundAgg = 806n; cr = 0.9301; crAt = t - 20_000; klineOk = false;
  const s3 = await feed.pollOnce();
  assert.equal(klineCalls.length, 2);
  assert.equal(s3.protocol.strcRefUsd, null);
  assert.equal(s3.protocol.strcVsRefPct, null);
  assert.equal(s3.protocol.estimatedLiveCr, null);
  assert.equal(s3.ratios.apxToEstimatedCr, null);

  // 失败后 60 秒内不重试，之后补取成功
  t += 30_000;
  await feed.pollOnce();
  assert.equal(klineCalls.length, 2);
  t += 31_000;
  klineOk = true;
  const s5 = await feed.pollOnce();
  assert.equal(klineCalls.length, 3);
  assert.equal(s5.protocol.strcRefUsd, 91.5);
  assert.ok(s5.protocol.estimatedLiveCr !== null && Math.abs(s5.protocol.estimatedLiveCr - 0.9301) < 0.003);
  feed.close();
});

test('未提供历史 K 线时，只有 Chainlink STRC 与 CR 同一时刻更新才用作基准', async () => {
  const t = 1_775_386_000_000;
  let oracleLagMs = 4 * 60_000;
  const feed = createApyxFeed({
    now: () => t,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return refOnchain({ cappedCr: 0.95, roundAgg: 9n, cappedCrUpdatedAt: t - 3_600_000, strcOracleUsd: 90, strcOracleUpdatedAt: t - 3_600_000 - oracleLagMs, at: t });
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: {
      async fetchComparison(oraclePrice) {
        return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 85.5, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: -5, venues: [] }, error: null, detail: 'mock' };
      },
    },
  });
  const aligned = await feed.pollOnce();
  assert.equal(aligned.protocol.strcRefSource, 'chainlink');
  assert.equal(aligned.protocol.strcRefUsd, 90);
  assert.equal(aligned.protocol.estimatedLiveCr, 0.912); // 0.95 × (1 − 0.8 × 5%)

  oracleLagMs = 6 * 60_000;
  const lagged = await feed.pollOnce();
  assert.equal(lagged.protocol.strcRefUsd, null);
  assert.equal(lagged.protocol.estimatedLiveCr, null);
  feed.close();
});

test('STRC 历史时刻价格：Binance 1 分钟标记价 K 线、开收盘取近端、错位拒收与 Hyperliquid 兜底', async () => {
  const now = Date.parse('2026-12-07T08:00:00Z');
  const minute = Date.parse('2026-12-07T06:50:00Z');
  const urls: string[] = [];
  const binance = createApyxStrcClient({
    now: () => now,
    fetchImpl: async url => {
      urls.push(String(url));
      return jsonResponse([[minute, '91.40', '91.70', '91.30', '91.60', '0', minute + 59_999]]);
    },
  });
  const early = await binance.fetchPriceAt!(minute + 10_000, 'binance');
  assert.deepEqual(early, { price: 91.4, at: minute + 10_000, source: 'binance_kline' });
  assert.ok(urls[0].includes(`/fapi/v1/markPriceKlines?symbol=STRCUSDT&interval=1m&startTime=${minute}&limit=1`));
  const late = await binance.fetchPriceAt!(minute + 47_000, 'binance');
  assert.equal(late?.price, 91.6);
  assert.equal(await binance.fetchPriceAt!(now + 3_600_000, 'binance'), null);

  // Binance 返回了别的分钟（该分钟没有 K 线）：拒收并回落 Hyperliquid
  const bodies: string[] = [];
  const fallback = createApyxStrcClient({
    now: () => now,
    fetchImpl: async (url, init) => {
      if (String(url).includes('markPriceKlines')) return jsonResponse([[minute + 60_000, '92', '92', '92', '92']]);
      bodies.push(String(init?.body));
      return jsonResponse([{ t: minute, T: minute + 59_999, s: 'xyz:STRC', i: '1m', o: '91.45', c: '91.55' }]);
    },
  });
  const hl = await fallback.fetchPriceAt!(minute + 47_000, 'binance');
  assert.deepEqual(hl, { price: 91.55, at: minute + 47_000, source: 'hyperliquid_kline' });
  assert.deepEqual(JSON.parse(bodies[0]), { type: 'candleSnapshot', req: { coin: 'xyz:STRC', interval: '1m', startTime: minute, endTime: minute + 59_999 } });

  // 两处都取不到：返回 null，由调用方按缺基准处理
  const none = createApyxStrcClient({ now: () => now, fetchImpl: async () => new Response('restricted', { status: 451 }) });
  assert.equal(await none.fetchPriceAt!(minute, 'hyperliquid'), null);
});

test('STRC 历史价读取顺序跟随主参考场所，外部中止会向上抛出', async () => {
  const now = Date.parse('2026-12-07T08:00:00Z');
  const minute = Date.parse('2026-12-07T06:50:00Z');
  const order: string[] = [];
  const client = createApyxStrcClient({
    now: () => now,
    fetchImpl: async url => {
      const binance = String(url).includes('markPriceKlines');
      order.push(binance ? 'binance' : 'hyperliquid');
      return binance
        ? jsonResponse([[minute, '91.40', '91.70', '91.30', '91.60']])
        : jsonResponse([{ t: minute, o: '91.45', c: '91.55' }]);
    },
  });
  assert.equal((await client.fetchPriceAt!(minute, 'hyperliquid'))?.source, 'hyperliquid_kline');
  assert.equal((await client.fetchPriceAt!(minute, null))?.source, 'binance_kline');
  assert.deepEqual(order, ['hyperliquid', 'binance']);

  const ctl = new AbortController();
  const aborting = createApyxStrcClient({
    now: () => now,
    fetchImpl: async (_url, init) => {
      ctl.abort(new DOMException('stop', 'AbortError'));
      init?.signal?.throwIfAborted();
      return jsonResponse([]);
    },
  });
  await assert.rejects(() => aborting.fetchPriceAt!(minute, 'binance', ctl.signal), /stop/);
});

test('基准价读取的耗时不放宽采集时间戳，取不到时写一次日志', async () => {
  let t = 1_775_386_000_000;
  const crUpdatedAt = t - 600_000;
  const logs: string[] = [];
  const feed = createApyxFeed({
    now: () => t,
    log: line => { logs.push(line); },
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return refOnchain({ cappedCr: 0.95, roundAgg: 21n, cappedCrUpdatedAt: crUpdatedAt, strcOracleUsd: 90, strcOracleUpdatedAt: crUpdatedAt - 86_400_000, at: t });
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: {
      async fetchComparison(oraclePrice) {
        return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 89, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: -1.11, venues: [] }, error: null, detail: 'mock' };
      },
      async fetchPriceAt() {
        t += 4_000; // 历史价接口慢
        return null;
      },
    },
  });
  const started = t;
  const s1 = await feed.pollOnce();
  assert.equal(s1.sources.rpc.at, started);
  assert.equal(s1.sources.strc.at, started);
  assert.equal(s1.protocol.estimatedLiveCr, null);
  assert.equal(logs.filter(l => l.includes('STRC 基准价')).length, 1);
  // 同一轮次再次失败不重复写日志
  t += 61_000;
  await feed.pollOnce();
  assert.equal(logs.filter(l => l.includes('STRC 基准价')).length, 1);
  feed.close();
});

test('已缓存 Hyperliquid 基准时按冷却间隔继续尝试换成 Binance 基准', async () => {
  let t = 1_775_386_000_000;
  const crUpdatedAt = t - 600_000;
  const calls: Array<string | null> = [];
  const logs: string[] = [];
  let binanceUp = false;
  const feed = createApyxFeed({
    now: () => t,
    log: line => { logs.push(line); },
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return refOnchain({ cappedCr: 0.95, roundAgg: 22n, cappedCrUpdatedAt: crUpdatedAt, strcOracleUsd: 90, strcOracleUpdatedAt: crUpdatedAt - 86_400_000, at: t });
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'mock' }; } },
    strc: {
      async fetchComparison(oraclePrice) {
        return { ok: true, comparison: { source: 'monitor', primaryVenue: 'hyperliquid', markPrice: 91, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 1.11, venues: [] }, error: null, detail: 'mock' };
      },
      async fetchPriceAt(at, preferVenue) {
        calls.push(preferVenue);
        return binanceUp
          ? { price: 92.1, at, source: 'binance_kline' as const }
          : { price: 92, at, source: 'hyperliquid_kline' as const };
      },
    },
  });
  const s1 = await feed.pollOnce();
  assert.equal(s1.protocol.strcRefSource, 'hyperliquid_kline');
  assert.equal(s1.protocol.strcRefUsd, 92);
  assert.deepEqual(calls, ['binance']);

  // 冷却期内不重复请求
  t += 30_000;
  await feed.pollOnce();
  assert.equal(calls.length, 1);

  // 冷却后 Binance 仍取不到：保留 Hyperliquid 基准
  t += 31_000;
  const s2 = await feed.pollOnce();
  assert.equal(calls.length, 2);
  assert.equal(s2.protocol.strcRefSource, 'hyperliquid_kline');

  // Binance 恢复后覆盖，之后不再请求
  binanceUp = true;
  t += 61_000;
  const s3 = await feed.pollOnce();
  assert.equal(calls.length, 3);
  assert.equal(s3.protocol.strcRefSource, 'binance_kline');
  assert.equal(s3.protocol.strcRefUsd, 92.1);
  t += 61_000;
  await feed.pollOnce();
  assert.equal(calls.length, 3);
  assert.equal(logs.filter(l => l.includes('STRC 基准价')).length, 0);
  feed.close();
});

test('P0 #2：RPC 离线或快照陈旧超过 2 小时不得误判为美股休市，仅在 RPC 新鲜健康且链上 CR >2h 未更新时才判休市', async () => {
  let t = 1_775_600_000_000;
  let rpcFail = false;
  let crUpdatedAt = t - 10 * 60_000; // 盘中活跃：10 分钟前更新
  const feed = createApyxFeed({
    now: () => t,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        if (rpcFail) throw new Error('RPC 连接超时');
        return refOnchain({
          cappedCr: 0.96,
          roundAgg: 50n,
          cappedCrUpdatedAt: crUpdatedAt,
          strcOracleUsd: 95,
          strcOracleUpdatedAt: crUpdatedAt,
          at: t,
        });
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison(oraclePrice) { return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 95, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 0, venues: [] }, error: null, detail: 'ok' }; } },
  });

  // 1) 盘中健康采样：active，非休市
  const t0 = t;
  const sActive = await feed.pollOnce();
  assert.equal(sActive.stale, false);
  assert.equal(sActive.sources.rpc.ok, true);
  assert.equal(sActive.protocol.cappedCrOffHours, false);
  assert.equal(sActive.protocol.cappedCrSampleFresh, true);
  assert.equal(sActive.protocol.cappedCrSampleAt, t0);
  assert.equal(sActive.protocol.cappedCrState, 'active');
  assert.equal(sActive.protocol.cappedCrAgeMs, 10 * 60_000);

  // 2) 未再轮询但本地时钟推进 2.5 小时（快照过期）：绝不误判为休市
  t = t0 + 150 * 60_000;
  const sIdleStale = feed.view({ touch: false });
  assert.equal(sIdleStale.stale, true);
  assert.equal(sIdleStale.protocol.cappedCrOffHours, false);
  assert.equal(sIdleStale.protocol.cappedCrSampleFresh, false);
  assert.equal(sIdleStale.protocol.cappedCrState, 'stale_feed');
  assert.equal(sIdleStale.protocol.cappedCrAgeMs, null);

  // 3) RPC 持续离线 2.5 小时后 pollOnce 失败：cappedCrOffHours 必须为 false，cappedCrSampleAt 不得前移
  rpcFail = true;
  const sOffline = await feed.pollOnce();
  assert.equal(sOffline.sources.rpc.ok, false);
  assert.equal(sOffline.stale, true);
  assert.equal(sOffline.protocol.cappedCrOffHours, false);
  assert.equal(sOffline.protocol.cappedCrSampleFresh, false);
  assert.equal(sOffline.protocol.cappedCrSampleAt, t0);
  assert.equal(sOffline.protocol.cappedCrState, 'stale_feed');
  assert.equal(sOffline.protocol.cappedCrAgeMs, null);

  // 4) RPC 恢复健康，且链上 CR 确实已超 3 小时未更新（真实周末/休市）：必须判 off_hours
  rpcFail = false;
  t += 60 * 60_000;
  crUpdatedAt = t - 3 * 3_600_000;
  const sOffHours = await feed.pollOnce();
  assert.equal(sOffHours.sources.rpc.ok, true);
  assert.equal(sOffHours.stale, false);
  assert.equal(sOffHours.protocol.cappedCrOffHours, true);
  assert.equal(sOffHours.protocol.cappedCrSampleFresh, true);
  assert.equal(sOffHours.protocol.cappedCrSampleAt, t);
  assert.equal(sOffHours.protocol.cappedCrState, 'off_hours');
  assert.equal(sOffHours.protocol.cappedCrAgeMs, 3 * 3_600_000);

  feed.close();
});

test('P2 feed.ts:470：apyVaultRate 峰值防单次异常跳变污染 + 连续确认 + 手动重置跨重启持久生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-vault-peak-guard-'));
  let t = 1_775_700_000_000;
  let rate = 1.48;
  const makeFeed = () => createApyxFeed({
    dir,
    now: () => t,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return {
          ...refOnchain({ cappedCr: 0.96, roundAgg: 60n, cappedCrUpdatedAt: t - 60_000, strcOracleUsd: 95, strcOracleUpdatedAt: t - 60_000, at: t }),
          apyVaultRate: rate,
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison(oraclePrice) { return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 95, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 0, venues: [] }, error: null, detail: 'ok' }; } },
  });

  let f1: ReturnType<typeof makeFeed> | null = null;
  let f2: ReturnType<typeof makeFeed> | null = null;
  try {
    f1 = makeFeed();
    // 1) 冷启动建立基线 1.48
    const s1 = await f1.pollOnce();
    assert.equal(s1.protocol.apyVaultRatePeak, 1.48);
    assert.equal(s1.protocol.apyVaultRateDrawdownBps, 0);

    // 2) 单次异常读数 1.95（即使也写进采样表）不得抬高峰值，下一轮恢复 1.48 后回撤恒为 0
    t += 300_000;
    rate = 1.95;
    const sOutlier = await f1.pollOnce();
    assert.equal(sOutlier.protocol.apyVaultRatePeak, 1.48, '单次异常高读数不得立即外泄为峰值');
    assert.equal(sOutlier.protocol.apyVaultRateDrawdownBps, 0);

    t += 300_000;
    rate = 1.48;
    const sRecovered = await f1.pollOnce();
    assert.equal(sRecovered.protocol.apyVaultRatePeak, 1.48);
    assert.equal(sRecovered.protocol.apyVaultRateDrawdownBps, 0);

    // 3) 极端越界读数（>100）连续多轮也被完全忽略
    for (let i = 0; i < 3; i++) {
      t += 300_000;
      rate = 500;
      const sAbsurd = await f1.pollOnce();
      assert.equal(sAbsurd.protocol.apyVaultRatePeak, 1.48);
    }

    // 4) 正常连续 2 轮增长（1.482 -> 1.485）按保守下界 1.482 确认抬高
    t += 300_000;
    rate = 1.482;
    const sGrow1 = await f1.pollOnce();
    assert.equal(sGrow1.protocol.apyVaultRatePeak, 1.48);
    t += 300_000;
    rate = 1.485;
    const sGrow2 = await f1.pollOnce();
    assert.equal(sGrow2.protocol.apyVaultRatePeak, 1.482);

    // 5) >5% 大跳变需连续 3 轮确认（第 1 轮 1.60 仅先确认上一候选 1.485，第 2 轮仍不抬至 1.60，第 3 轮才确认 1.60）
    rate = 1.60;
    t += 300_000;
    assert.equal((await f1.pollOnce()).protocol.apyVaultRatePeak, 1.485);
    t += 300_000;
    assert.equal((await f1.pollOnce()).protocol.apyVaultRatePeak, 1.485);
    t += 300_000;
    assert.equal((await f1.pollOnce()).protocol.apyVaultRatePeak, 1.60);

    // 6) 回落至 1.48 时触发大幅回撤，人工调用 resetVaultShareRatePeak() 重置为当前净值并跨重启生效
    t += 300_000;
    rate = 1.48;
    const sDrop = await f1.pollOnce();
    assert.ok((sDrop.protocol.apyVaultRateDrawdownBps ?? 0) > 700);
    const resetRes = f1.resetVaultShareRatePeak();
    assert.equal(resetRes.previousPeak, 1.60);
    assert.equal(resetRes.peak, 1.48);
    assert.equal(resetRes.snapshot.protocol.apyVaultRatePeak, 1.48);
    assert.equal(resetRes.snapshot.protocol.apyVaultRateDrawdownBps, 0);
    f1.close();
    f1 = null;

    // 重启新实例：即使 apyx_samples 中历史留有 1.95 / 500 / 1.60，重启后峰值仍为 1.48 不复活旧脏峰值
    f2 = makeFeed();
    t += 300_000;
    const sAfterRestart = await f2.pollOnce();
    assert.equal(sAfterRestart.protocol.apyVaultRatePeak, 1.48);
    assert.equal(sAfterRestart.protocol.apyVaultRateDrawdownBps, 0);
    f2.close();
    f2 = null;
  } finally {
    f1?.close();
    f2?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #5：持久化配置忽略未知键、API 严格拒收未知键，且 scripts/apyx-rollback-config.ts 幂等备份剥离并保飞书告警完整', () => {
  // 1) flash-loop-types：持久化读取忽略未知字段并回调，API 严格模式抛 400
  const unknownSeen: string[] = [];
  const persisted = parsePersistedFlashLoopConfig(
    {
      ...DEFAULT_FLASH_LOOP_CONFIG,
      enabled: true,
      discountLadder: [{ ...DEFAULT_FLASH_LOOP_CONFIG.discountLadder[0]!, minDiscountPct: 12.5 }],
      futureV207Flag: 'ok',
      extraNum: 99,
    },
    keys => unknownSeen.push(...keys),
  );
  assert.equal(persisted.enabled, true);
  assert.equal(persisted.minDiscountPct, 12.5);
  assert.deepEqual(unknownSeen, ['futureV207Flag', 'extraNum']);
  assert.throws(
    () => validateFlashLoopConfig({ ...DEFAULT_FLASH_LOOP_CONFIG, futureV207Flag: 'ok' }),
    /未知配置字段/,
  );

  // 兼容旧版（v0.224.x）忽略未知字段读取阶梯配置；缺少阶梯键的旧配置按基础三项合成一档阶梯
  const upgradedFromV224: Record<string, unknown> = { ...DEFAULT_FLASH_LOOP_CONFIG };
  delete upgradedFromV224.discountLadderEnabled;
  delete upgradedFromV224.discountLadder;
  const parsedOld = parsePersistedFlashLoopConfig(upgradedFromV224);
  assert.equal(parsedOld.discountLadderEnabled, true);
  assert.deepEqual(parsedOld.discountLadder, [{
    minDiscountPct: DEFAULT_FLASH_LOOP_CONFIG.minDiscountPct,
    maxDebtSharePct: 100,
    targetSafeLtvPct: DEFAULT_FLASH_LOOP_CONFIG.targetSafeLtvPct,
    offHoursMaxSafeLtvPct: DEFAULT_FLASH_LOOP_CONFIG.offHoursMaxSafeLtvPct,
  }]);

  // 2) 构造真实 v0.206.0 SQLite 库，验证 dry-run、剥离、备份、幂等与 L063 安全检查
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rollback-cli-'));
  const backupDir = join(dir, 'backups');
  try {
    const flPath = join(dir, 'apyx-flash-loop.sqlite');
    const flDb = new DatabaseSync(flPath);
    flDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE fl_config (id INTEGER PRIMARY KEY CHECK (id = 1), config_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL);');
    const v206FlConfig: Record<string, unknown> = {
      ...DEFAULT_FLASH_LOOP_CONFIG,
      exitMaxBorrowApyPct: 45,
      enabled: true,
      minDiscountPct: 3.5,
      routerPreference: 'curve_ng',
      marketKey: 'apyusd-apxusd',
      builderEndpoints: Array.from({ length: 10 }, (_, i) => `https://builder-${i + 1}.example.com`),
    };
    assert.equal(FLASH_LOOP_V0206_ONLY_KEYS.length, 10);
    const expectedV0205Stripped = [...FLASH_LOOP_V0206_ONLY_KEYS, 'discountLadderEnabled', 'discountLadder'];
    flDb.prepare('INSERT INTO fl_config (id, config_json, revision, updated_at) VALUES (1, ?, 3, ?)').run(JSON.stringify(v206FlConfig), 1_775_700_000_000);
    flDb.close();

    const alertStore = createApyxStore({ dir, log: () => {} });
    alertStore.saveAlertConfig({
      ...DEFAULT_APYX_ALERT_CONFIG,
      enabled: true,
      liveCrDiscountPct: 3.5,
      dumpTxApxUsd: 150_000,
    }, 0, 1_775_700_000_000);
    alertStore.close();

    // dry-run 不改库、不生成备份，准确报告待剥离与待归一化项
    const dry = rollbackApyxConfigToV0205({ dataDir: dir, backupDir, dryRun: true, now: () => 1_775_700_001_000 });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.backupDir, null);
    assert.equal(dry.flashLoop.changed, true);
    assert.deepEqual([...dry.flashLoop.strippedKeys].sort(), [...expectedV0205Stripped].sort());
    assert.ok(dry.flashLoop.normalizedFields.includes('minDiscountPct:3.5->4'));
    assert.ok(dry.flashLoop.normalizedFields.includes('routerPreference:curve_ng->auto'));
    assert.ok(dry.flashLoop.normalizedFields.includes(`builderEndpoints:10->${FLASH_LOOP_V0205_MAX_BUILDERS}`));
    assert.equal(dry.alerts.changed, true);
    assert.deepEqual([...dry.alerts.strippedKeys].sort(), [...APYX_ALERT_V0206_ONLY_KEYS].sort());
    assert.equal(existsSync(backupDir), false);

    // 真实通过 CLI 执行回滚剥离
    const stdout = execFileSync(
      process.execPath,
      ['scripts/apyx-rollback-config.ts', '--data-dir', dir, '--backup-dir', backupDir],
      { encoding: 'utf8' },
    );
    assert.match(stdout, /apyx-flash-loop\.sqlite: 剥离字段 12 项/);
    assert.match(stdout, /apyx\.sqlite: 剥离字段 6 项/);
    assert.equal(existsSync(backupDir), true);

    // 核验剥离后的 fl_config 精确匹配 v0.205.0 24 键与约束，且保留用户配置
    const flCheck = new DatabaseSync(flPath);
    const flRow = flCheck.prepare('SELECT config_json FROM fl_config WHERE id = 1').get() as { config_json: string };
    flCheck.close();
    const flObj = JSON.parse(flRow.config_json) as Record<string, unknown>;
    for (const k of expectedV0205Stripped) assert.equal(k in flObj, false, `v0.206+ 键 ${k} 应已剥离`);
    assert.equal(Object.keys(flObj).length, 24);
    assert.equal(flObj.enabled, true);
    assert.equal(flObj.minDiscountPct, 4);
    assert.equal(flObj.routerPreference, 'auto');
    assert.equal((flObj.builderEndpoints as string[]).length, FLASH_LOOP_V0205_MAX_BUILDERS);

    // 核验剥离后的 apyx_alert_config 精确匹配 v0.205.0 15 键，飞书告警完整保留
    const alertCheck = new DatabaseSync(join(dir, APYX_DB_FILE));
    const alertRow = alertCheck.prepare('SELECT json FROM apyx_alert_config WHERE id = 1').get() as { json: string };
    alertCheck.close();
    const alertObj = JSON.parse(alertRow.json) as Record<string, unknown>;
    for (const k of APYX_ALERT_V0206_ONLY_KEYS) assert.equal(k in alertObj, false, `v0.206 告警键 ${k} 应已剥离`);
    assert.equal(Object.keys(alertObj).length, 15);
    assert.equal(alertObj.enabled, true);
    assert.equal(alertObj.liveCrDiscountPct, 3.5);
    assert.equal(alertObj.dumpTxApxUsd, 150_000);

    // 第二次执行完全幂等（无改动、无多余备份）
    const second = rollbackApyxConfigToV0205({ dataDir: dir, backupDir, now: () => 1_775_700_002_000 });
    assert.equal(second.flashLoop.changed, false);
    assert.equal(second.alerts.changed, false);
    assert.equal(second.backupDir, null);

    // L063：存在 -journal 时拒绝修改
    writeFileSync(`${flPath}-journal`, 'pending-journal', 'utf8');
    assert.throws(
      () => rollbackApyxConfigToV0205({ dataDir: dir, backupDir }),
      /回滚日志/,
    );
    rmSync(`${flPath}-journal`, { force: true });

    // L063：默认拒绝存在 -shm（疑似服务仍在运行），显式 --allow-active-shm 可放行
    writeFileSync(`${flPath}-shm`, '', 'utf8');
    assert.throws(
      () => rollbackApyxConfigToV0205({ dataDir: dir, backupDir }),
      /服务可能仍在运行/,
    );
    const forced = rollbackApyxConfigToV0205({ dataDir: dir, backupDir, allowActiveShm: true });
    assert.equal(forced.flashLoop.changed, false);
    rmSync(`${flPath}-shm`, { force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 store.ts:280：单次 SQLITE_BUSY 瞬时锁冲突不永久降级、发出通知并立即恢复；连续故障临时降级后可自动恢复', () => {
  assert.equal(isTransientSqliteError(new Error('SQLITE_BUSY: database is locked')), true);
  assert.equal(isTransientSqliteError(new Error('no such table: apyx_samples')), false);
  assert.equal(isTransientSqliteError(new Error('file is not a database')), false);

  const dir = mkdtempSync(join(tmpdir(), 'apyx-store-transient-'));
  let clock = 1_775_800_000_000;
  const errors: ApyxStorageErrorEvent[] = [];
  const recoveries: string[] = [];
  const logs: string[] = [];
  const store = createApyxStore({
    dir,
    now: () => clock,
    log: line => logs.push(line),
    busyTimeoutMs: 25,
    transientDegradeThreshold: 3,
    recoveryRetryMs: 5_000,
    onStorageError: ev => errors.push(ev),
    onStorageRecover: msg => recoveries.push(msg),
  });

  const sample = {
    cappedCr: 0.96, apxUsd: 0.95, apyInApx: 1.47, apyVaultRate: 1.48, apyImpliedUsd: 1.39,
    strcUsd: 95, apxToCr: 0.99, apyToVault: 0.99, apyToNav: 0.98,
    curveUsdcBal: 2e6, morphoUsdcUtil: 0.85, morphoUsdcBorrowApy: 0.15, morphoApxUtil: 0.7, morphoApxBorrowApy: 0.1,
  };
  let locker: DatabaseSync | null = null;
  try {
    // 1) 先正常落盘建立数据库
    assert.equal(store.recordSample(sample, clock), true);
    assert.equal(store.status().degraded, false);
    assert.equal(store.status().persisted, true);

    // 2) 用第二连接持有 EXCLUSIVE 写锁制造真实 SQLITE_BUSY（单次瞬时失败）
    locker = new DatabaseSync(join(dir, APYX_DB_FILE));
    locker.exec('BEGIN EXCLUSIVE');
    clock += 300_000;
    assert.equal(store.recordSample(sample, clock), true);
    assert.equal(store.status().degraded, false, '单次 SQLITE_BUSY 不得永久降级');
    assert.equal(store.alertStorageAvailable(), true);
    assert.equal(errors.length, 1);
    assert.equal(errors[0]!.transient, true);
    assert.equal(errors[0]!.degraded, false);
    assert.ok(logs.some(l => l.includes('瞬时错误')));

    // 3) 释放写锁后，下一轮写入直接在原 SQLite 连接上成功落盘并通知恢复
    locker.exec('ROLLBACK');
    clock += 300_000;
    assert.equal(store.recordSample(sample, clock), true);
    assert.equal(store.status().degraded, false);
    assert.equal(store.status().sampleCount, 2);
    assert.equal(recoveries.length, 1);

    // 4) 连续 3 次 SQLITE_BUSY 触发临时降级并发告警，但释放锁且过退避窗口后可自动重连恢复（无需重启）
    locker.exec('BEGIN EXCLUSIVE');
    clock += 300_000;
    store.recordSample(sample, clock);
    clock += 300_000;
    store.recordSample(sample, clock);
    clock += 300_000;
    store.recordSample(sample, clock);
    assert.equal(store.status().degraded, true);
    assert.equal(store.alertStorageAvailable(), false);
    assert.ok(errors.some(e => e.degraded === true));

    locker.exec('ROLLBACK');
    locker.close();
    locker = null;
    // 退避期未到仍处于临时降级，过退避窗口后自动恢复 SQLite 持久化
    assert.equal(store.alertStorageAvailable(), false);
    clock += 6_000;
    assert.equal(store.alertStorageAvailable(), true);
    assert.equal(store.status().degraded, false);
    assert.equal(store.status().persisted, true);
    assert.ok(recoveries.length >= 2);
    clock += 300_000;
    assert.equal(store.recordSample(sample, clock), true);
    assert.equal(store.status().sampleCount, 3);
  } finally {
    try { locker?.close(); } catch { /* ignore */ }
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2 main.ts:1109：Apyx 停机排空抛错不会跳过后续模块清理，且 openApyx 内部 shutdown/drain 隔离异常', async () => {
  const ran: string[] = [];
  const logged: string[] = [];
  const errs = await runIsolatedShutdownSteps([
    { label: 'apyx.drain', run: async () => { ran.push('apyx.drain'); throw new Error('apyx drain boom'); } },
    { label: 'notifier.flush', run: () => { ran.push('notifier.flush'); } },
    { label: 'cexWick.drain', run: () => { ran.push('cexWick.drain'); throw new Error('sync boom'); } },
    { label: 'locks.release', run: () => { ran.push('locks.release'); } },
    { label: 'closeLogs', run: () => { ran.push('closeLogs'); } },
  ], line => logged.push(line));

  assert.deepEqual(ran, ['apyx.drain', 'notifier.flush', 'cexWick.drain', 'locks.release', 'closeLogs']);
  assert.equal(errs.length, 2);
  assert.equal(errs[0]!.label, 'apyx.drain');
  assert.equal(errs[1]!.label, 'cexWick.drain');
  assert.ok(logged.some(l => l.includes('apyx.drain') && l.includes('apyx drain boom')));

  // openApyx.drain() 与 shutdown()/close() 在关闭时即便重复调用或无执行引擎也不抛出
  const dir = mkdtempSync(join(tmpdir(), 'apyx-shutdown-iso-'));
  try {
    const mgr = openApyx(dir, { enableExec: false, enableFlashLoop: false, enableBackfill: false }, { log: () => {} });
    await mgr.drain();
    mgr.shutdown();
    mgr.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P1 #3 http.ts：POST /api/apyx/reset-vault-rate-peak 将 feedRes.peak（含陈旧/毛刺时的 null）显式透传给双引擎', async () => {
  let t = 1_775_950_000_000;
  let rate = 1.48;
  let rpcFail = false;
  const feed = createApyxFeed({
    now: () => t,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        if (rpcFail) throw new Error('RPC offline');
        return {
          ...refOnchain({
            cappedCr: 0.96,
            roundAgg: 80n,
            cappedCrUpdatedAt: t - 60_000,
            strcOracleUsd: 95,
            strcOracleUpdatedAt: t - 60_000,
            at: t,
          }),
          apyVaultRate: rate,
        };
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: { async fetchComparison(oraclePrice) { return { ok: true, comparison: { source: 'monitor', primaryVenue: 'binance', markPrice: 95, fundingAnnualized: 0, oraclePrice, perpVsOraclePct: 0, venues: [] }, error: null, detail: 'ok' }; } },
  });

  const execReceived: Array<{ argc: number; arg: number | null | undefined }> = [];
  const flReceived: Array<{ argc: number; arg: number | null | undefined }> = [];
  const mockExec = {
    async resetVaultRatePeak(overridePeak?: number | null) {
      execReceived.push({ argc: arguments.length, arg: overridePeak });
      return { previousPeak: 1.9, peak: overridePeak ?? null, state: {} };
    },
  };
  const mockFl = {
    resetVaultRatePeak(overridePeak?: number | null) {
      flReceived.push({ argc: arguments.length, arg: overridePeak });
      return { previousPeak: 1.9, peak: overridePeak ?? null };
    },
  };

  const http = apyxHttp({
    view: opts => feed.view(opts),
    history: r => feed.history(r),
    refresh: s => feed.refreshNow(s),
    resetVaultShareRatePeak: () => feed.resetVaultShareRatePeak(),
    exec: mockExec as never,
    flashLoop: mockFl as never,
  });
  const route = http.routes.find(r => r.method === 'POST' && r.path === '/api/apyx/reset-vault-rate-peak');
  assert.ok(route, 'reset-vault-rate-peak 路由应存在');

  const invokeReset = async (): Promise<{ status: number; body: unknown }> => {
    const reply = await route!.handle({
      access: 'session',
      sessionId: 'sess-1',
      url: new URL('http://127.0.0.1/api/apyx/reset-vault-rate-peak'),
      signal: new AbortController().signal,
      readJson: async () => ({}),
    } as never);
    assert.ok('status' in reply && 'body' in reply, '期望返回 JSON 响应');
    return reply;
  };

  try {
    // 1) 新鲜健康采样（rate=1.48）：将 1.48 显式透传给 CoW 与 Flash-Loop
    await feed.pollOnce();
    const resFresh = await invokeReset();
    assert.equal(resFresh.status, 200);
    assert.equal((resFresh.body as { peak: number | null }).peak, 1.48);
    assert.deepEqual(execReceived.at(-1), { argc: 1, arg: 1.48 });
    assert.deepEqual(flReceived.at(-1), { argc: 1, arg: 1.48 });

    // 2) 新鲜采样但返回越界异常毛刺（rate=500 > 100）：feedRes.peak 为 null，必须显式透传 null 而非省略参数
    t += 30_000;
    rate = 500;
    await feed.pollOnce();
    const resOutlier = await invokeReset();
    assert.equal(resOutlier.status, 200);
    assert.equal((resOutlier.body as { peak: number | null }).peak, null);
    assert.deepEqual(execReceived.at(-1), { argc: 1, arg: null });
    assert.deepEqual(flReceived.at(-1), { argc: 1, arg: null });

    // 3) RPC 离线导致快照陈旧：feedRes.peak 为 null，必须显式透传 null 给双引擎
    t += 30_000;
    rate = 1.49;
    await feed.pollOnce();
    t += 30_000;
    rpcFail = true;
    await feed.pollOnce();
    const resStale = await invokeReset();
    assert.equal(resStale.status, 200);
    assert.equal((resStale.body as { peak: number | null }).peak, null);
    assert.deepEqual(execReceived.at(-1), { argc: 1, arg: null });
    assert.deepEqual(flReceived.at(-1), { argc: 1, arg: null });
  } finally {
    feed.close();
  }
});

test('P1-16 + P2-7 scripts/apyx-rollback-config.ts：钱包清理、apyusd-apxusd 预检拒降级防半回滚与 0600 独占冷备', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rollback-wallets-'));
  const backupDir = join(dir, 'backups');
  try {
    const flPath = join(dir, 'apyx-flash-loop.sqlite');
    const flDb = new DatabaseSync(flPath);
    flDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE fl_config (id INTEGER PRIMARY KEY CHECK (id = 1), config_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL);');
    flDb.prepare('INSERT INTO fl_config (id, config_json, revision, updated_at) VALUES (1, ?, 1, ?)').run(
      JSON.stringify({ ...DEFAULT_FLASH_LOOP_CONFIG, routerPreference: 'adapter' }),
      1_776_200_000_000,
    );
    flDb.close();

    const execWalletPath = join(dir, APYX_WALLET_FILE);
    const flWalletPath = join(dir, FLASH_LOOP_WALLET_FILE);
    writeFileSync(execWalletPath, JSON.stringify({
      mode: 'vault',
      operatorPrivateKey: '0x' + '11'.repeat(32),
      vaultAddress: '0x2222222222222222222222222222222222222222',
      expectedCodeHash: '0x' + 'aa'.repeat(32),
      domainName: 'Vault',
      domainVersion: '1',
      rpcUrls: ['https://rpc-primary.example', 'https://rpc-backup.example'],
    }), 'utf8');

    // 1) apyusd-apxusd 市场绑定必须在预检阶段即拒绝，且绝不半回滚已存在的 fl_config 或生成任何备份
    writeFileSync(flWalletPath, JSON.stringify({
      operatorPrivateKey: '0x' + '22'.repeat(32),
      vaultAddress: '0x3333333333333333333333333333333333333333',
      expectedOwner: '0x4444444444444444444444444444444444444444',
      expectedCodeHash: '0x' + 'bb'.repeat(32),
      marketId: FLASH_LOOP_CONTRACTS.morphoApyApxMarketId,
      rpcUrls: ['https://fl-rpc-1.example'],
      adapterAddress: '0x5555555555555555555555555555555555555555',
    }), 'utf8');
    assert.throws(
      () => rollbackApyxConfigToV0205({ dataDir: dir, backupDir, now: () => 1_776_200_001_000 }),
      /apyusd-apxusd.*拒绝静默降级/,
    );
    assert.equal(existsSync(backupDir), false, '预检失败不得创建备份目录或冷备文件');
    const flUnchanged = new DatabaseSync(flPath);
    const unchangedJson = (flUnchanged.prepare('SELECT config_json FROM fl_config WHERE id = 1').get() as { config_json: string }).config_json;
    flUnchanged.close();
    assert.equal((JSON.parse(unchangedJson) as { routerPreference: string }).routerPreference, 'adapter', '预检失败不得半回滚 SQLite');

    // 2) 合法 apyusd-usdc 市场：先 dry-run 只读预览钱包清理，再真实执行清理 + 独占冷备 + 幂等验证
    writeFileSync(flWalletPath, JSON.stringify({
      operatorPrivateKey: '0x' + '22'.repeat(32),
      vaultAddress: '0x3333333333333333333333333333333333333333',
      expectedOwner: '0x4444444444444444444444444444444444444444',
      expectedCodeHash: '0x' + 'bb'.repeat(32),
      marketId: FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId,
      rpcUrls: ['https://fl-rpc-1.example', 'https://fl-rpc-2.example'],
      adapterAddress: '0x5555555555555555555555555555555555555555',
    }), 'utf8');

    const dry = rollbackApyxConfigToV0205({ dataDir: dir, backupDir, dryRun: true, now: () => 1_776_200_002_000 });
    assert.equal(dry.backupDir, null);
    assert.equal(dry.execWallet.changed, true);
    assert.deepEqual(dry.execWallet.strippedKeys, ['rpcUrls']);
    assert.deepEqual(dry.execWallet.normalizedFields, ['rpcUrl<-rpcUrls[0]']);
    assert.equal(dry.flashLoopWallet.changed, true);
    assert.deepEqual(dry.flashLoopWallet.strippedKeys, ['rpcUrls', 'adapterAddress']);
    assert.deepEqual(dry.flashLoopWallet.normalizedFields, ['rpcUrl<-rpcUrls[0]']);
    assert.equal(existsSync(backupDir), false);
    assert.equal('rpcUrls' in (JSON.parse(readFileSync(execWalletPath, 'utf8')) as Record<string, unknown>), true);

    // 3) 预检防半回滚：若目标备份路径已存在同名占位文件，openSync('wx', 0o600) 必须拒绝覆盖
    const fixedStampMs = 1_776_200_003_000;
    const collisionStamp = new Date(fixedStampMs).toISOString().replace(/[:.]/g, '-');
    mkdirSync(backupDir, { recursive: true });
    const occupiedBak = join(backupDir, `apyx-flash-loop.sqlite.${collisionStamp}.bak`);
    writeFileSync(occupiedBak, 'sentinel', 'utf8');
    assert.throws(
      () => rollbackApyxConfigToV0205({ dataDir: dir, backupDir, now: () => fixedStampMs }),
      (err: unknown) => err instanceof Error && ((err as NodeJS.ErrnoException).code === 'EEXIST' || /EEXIST/.test(err.message)),
      '备份目标已存在时 wx 标志必须拒绝覆盖',
    );
    assert.equal(readFileSync(occupiedBak, 'utf8'), 'sentinel');
    rmSync(backupDir, { recursive: true, force: true });

    // 4) 真实执行：剥离 rpcUrls / adapterAddress，补回 rpcUrl，冷备且幂等
    const applied = rollbackApyxConfigToV0205({ dataDir: dir, backupDir, now: () => 1_776_200_004_000 });
    assert.equal(applied.backupDir, backupDir);
    assert.equal(applied.execWallet.backupFiles.length, 1);
    assert.equal(applied.flashLoopWallet.backupFiles.length, 1);
    if (process.platform !== 'win32') {
      assert.equal(statSync(backupDir).mode & 0o777, 0o700);
      assert.equal(statSync(applied.execWallet.backupFiles[0]!).mode & 0o777, 0o600);
      assert.equal(statSync(execWalletPath).mode & 0o777, 0o600);
    }
    const cleanedExecWallet = JSON.parse(readFileSync(execWalletPath, 'utf8')) as Record<string, unknown>;
    assert.equal(cleanedExecWallet.rpcUrl, 'https://rpc-primary.example');
    assert.equal('rpcUrls' in cleanedExecWallet, false);
    const cleanedFlWallet = JSON.parse(readFileSync(flWalletPath, 'utf8')) as Record<string, unknown>;
    assert.equal(cleanedFlWallet.rpcUrl, 'https://fl-rpc-1.example');
    assert.equal('rpcUrls' in cleanedFlWallet, false);
    assert.equal('adapterAddress' in cleanedFlWallet, false);

    // 二次运行完全幂等
    const again = rollbackApyxConfigToV0205({ dataDir: dir, backupDir, now: () => 1_776_200_005_000 });
    assert.equal(again.execWallet.changed, false);
    assert.equal(again.flashLoopWallet.changed, false);
    assert.equal(again.flashLoop.changed, false);
    assert.equal(again.backupDir, null);

    // 5) P2-8：root（uid=0）防误跑保护与 writeJsonAtomic0600 属主保留 + 符号链接拒绝
    assert.throws(
      () => rollbackApyxConfigToV0205({ dataDir: dir, backupDir, currentUid: 0 }),
      /禁止以 root/,
      'root 身份非 dry-run 执行必须被拒绝',
    );
    assert.doesNotThrow(
      () => rollbackApyxConfigToV0205({ dataDir: dir, backupDir, dryRun: true, currentUid: 0 }),
      'dry-run 只读预检仍可运行',
    );
    const chowned: Array<[number, number]> = [];
    writeJsonAtomic0600(execWalletPath, { mode: 'eoa', rpcUrl: 'https://rpc-keep-owner.example' }, {
      lstat: (() => ({ isSymbolicLink: () => false, uid: 1001, gid: 1002 })) as never,
      fchown: ((_fd: number, uid: number, gid: number) => { chowned.push([uid, gid]); }) as never,
      currentUid: 0,
    });
    assert.deepEqual(chowned, [[1001, 1002]], '原子写回须保留既有文件属主 (uid, gid)');
    assert.throws(
      () => writeJsonAtomic0600(execWalletPath, { mode: 'eoa' }, {
        lstat: (() => ({ isSymbolicLink: () => true, uid: 1001, gid: 1002 })) as never,
      }),
      /拒绝覆盖符号链接/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P2-1 morpho.ts：异常/越界 decimals 与无效市场记录被隔离不阻断其他池且不猜测 18 位精度', async () => {
  const logs: string[] = [];
  const badTokenA = '0x1111111111111111111111111111111111111111';
  const badTokenB = '0x2222222222222222222222222222222222222222';
  const validId = '0x' + '33'.repeat(32);
  const badDecId = '0x' + '44'.repeat(32);
  const client = createApyxMorphoClient({
    log: line => logs.push(line),
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.has('loan_token')) return jsonResponse({ data: [], cursor: null });
        const rows = [
          { chain_id: 1, market_id: 'not-a-hash', collateral_token: APYX_CONTRACTS.apyUsd, loan_token: APYX_CONTRACTS.usdc, lltv_wad: '860000000000000000' },
          restMarketRow(4, { market_id: badDecId, collateral_token: badTokenA, loan_token: badTokenB }),
          restMarketRow(3, { market_id: validId, collateral_token: APYX_CONTRACTS.apyUsd, loan_token: APYX_CONTRACTS.usdc }),
        ];
        return jsonResponse({ data: rows, cursor: null });
      }
      if (u.pathname === `/v0/blue/markets/1:${validId}/state`) {
        return jsonResponse(restStatePayload(validId, { total_supply_assets: '2000000000000', total_borrow_assets: '1000000000000' }));
      }
      if (u.pathname === `/v0/blue/markets/1:${badDecId}/state`) {
        return jsonResponse(restStatePayload(badDecId, { total_supply_assets: '1000000', total_borrow_assets: '500000' }));
      }
      if (u.pathname === `/v0/tokens/1:${badTokenA}`) {
        return jsonResponse({ data: { chain_id: 1, address: badTokenA, symbol: 'BADA', decimals: 99 } });
      }
      if (u.pathname === `/v0/tokens/1:${badTokenB}`) {
        return jsonResponse({ data: { chain_id: 1, address: badTokenB, symbol: 'BADB', decimals: -1 } });
      }
      if (u.pathname.endsWith('/price')) {
        return jsonResponse({ data: { price: 1 } });
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  const outcome = await client.fetchMarkets(new Map(), { apxSpotMid: 0.95, apyInApxMid: 1.48, apyImpliedUsd: 1.4 });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.discoveryComplete, false);
  assert.match(outcome.detail, /无效市场记录/);
  const validMarket = outcome.markets.find(m => m.marketId === validId);
  const badDecMarket = outcome.markets.find(m => m.marketId === badDecId);
  assert.ok(validMarket);
  assert.equal(validMarket!.supplyUsd, 2_000_000);
  assert.ok(badDecMarket);
  assert.equal(badDecMarket!.supplyAssets, null, 'decimals 越界绝不得猜测 18 位精度');
  assert.equal(logs.length, 0);
});

test('P2-4 strc.ts：Binance 公开兜底陈旧或超前 data.time 判失败进入冷却并回落 Hyperliquid', async () => {
  const t = 1_776_300_000_000;
  const hlPayload = [
    { universe: [{ name: 'xyz:STRC' }] },
    [{ markPx: '94.25', midPx: '94.20', funding: '-0.0001' }],
  ];

  // 1) 陈旧时间戳（滞后 120s > 60s）-> 回落 Hyperliquid 并进入 Binance 冷却
  let binanceCalls = 0;
  const staleClient = createApyxStrcClient({
    now: () => t,
    fetchImpl: async url => {
      if (url.includes('premiumIndex')) {
        binanceCalls++;
        return new Response(JSON.stringify({ symbol: 'STRCUSDT', markPrice: '95.0', lastFundingRate: '-0.0001', time: t - 120_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(hlPayload), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const r1 = await staleClient.fetchComparison(95);
  assert.equal(r1.ok, true);
  assert.equal(r1.comparison.source, 'hyperliquid_public');
  assert.equal(binanceCalls, 1);
  // 冷却期内二次拉取不再打 Binance
  const r2 = await staleClient.fetchComparison(95);
  assert.equal(r2.ok, true);
  assert.equal(r2.comparison.source, 'hyperliquid_public');
  assert.equal(binanceCalls, 1);

  // 2) 超前时间戳（超前 60s > 30s）-> 回落 Hyperliquid 并进入冷却
  let futureBinanceCalls = 0;
  const futureClient = createApyxStrcClient({
    now: () => t,
    fetchImpl: async url => {
      if (url.includes('premiumIndex')) {
        futureBinanceCalls++;
        return new Response(JSON.stringify({ symbol: 'STRCUSDT', markPrice: '95.0', lastFundingRate: '-0.0001', time: t + 60_000 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(hlPayload), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const r3 = await futureClient.fetchComparison(95);
  assert.equal(r3.ok, true);
  assert.equal(r3.comparison.source, 'hyperliquid_public');
  assert.equal(futureBinanceCalls, 1);
  await futureClient.fetchComparison(95);
  assert.equal(futureBinanceCalls, 1);
});

test('#270 任一执行库启动降级或运行中读取失败都标记 STRC 归属缺证，保留可读取的订单号', async () => {
  for (const unavailable of [APYX_EXEC_DB_FILE, FLASH_LOOP_DB_FILE, null]) {
    const dir = mkdtempSync(join(tmpdir(), 'apyx-dedup-'));
    if (unavailable) mkdirSync(join(dir, unavailable));
    const mgr = openApyx(dir, { enableBackfill: false }, { log: () => {} });
    try {
      assert.equal(Boolean(mgr.views.execError), unavailable === APYX_EXEC_DB_FILE);
      assert.equal(Boolean(mgr.views.flashLoopError), unavailable === FLASH_LOOP_DB_FILE);
      if (mgr.exec) mgr.exec.automatedDedupKeys = () => ({ txHashes: [], binanceOrderIds: ['cow'] });
      if (mgr.flashLoop) mgr.flashLoop.automatedDedupKeys = () => ({ txHashes: [], binanceOrderIds: ['loop'] });
      const keys = mgr.automatedArbDedupKeys!();
      assert.equal(keys.missingOrderEvidence, Boolean(unavailable));
      assert.equal(keys.binanceOrderIds.has('cow'), Boolean(mgr.exec));
      assert.equal(keys.binanceOrderIds.has('loop'), Boolean(mgr.flashLoop));
      if (!unavailable) {
        mgr.exec!.automatedDedupKeys = () => { throw new Error('read failed'); };
        const degraded = mgr.automatedArbDedupKeys!();
        assert.equal(degraded.missingOrderEvidence, true);
        assert.deepEqual([...degraded.binanceOrderIds], ['loop']);
      }
    } finally {
      await mgr.drain();
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('P2-8 service/apyx.ts：openApyx.busy() 纳入 coordinator.hasPendingActivation()', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-busy-pending-'));
  let pending = true;
  const coord = createApyxL205Coordinator();
  (coord as unknown as { hasPendingActivation: () => boolean }).hasPendingActivation = () => pending;
  const mgr = openApyx(dir, {
    enableExec: false,
    enableFlashLoop: false,
    enableBackfill: false,
    l205Coordinator: coord,
  }, { log: () => {} });
  try {
    assert.ok(mgr.busy().some(r => r.includes('L205')), '存在在途启动占号时 busy() 必须非空');
    pending = false;
    assert.deepEqual(mgr.busy(), []);
  } finally {
    mgr.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('P3-3 rpc.ts：预言机 updatedAt 超过 blockTimestamp + 60s 时拒绝采信', async () => {
  const blockTsSec = 1_776_400_000n;
  const futureResult = buildMockSnapshotReturn({
    blockTimestampSec: blockTsSec,
    crUpdatedSec: blockTsSec + 61n,
    strcUpdatedSec: blockTsSec + 120n,
  });
  const boundaryResult = buildMockSnapshotReturn({
    blockTimestampSec: blockTsSec,
    crUpdatedSec: blockTsSec + 60n,
    strcUpdatedSec: blockTsSec + 60n,
  });

  const makeClient = (result: string) => createApyxRpcClient({
    urls: ['https://rpc-oracle-bound.example'],
    now: () => Number(blockTsSec) * 1_000 + 5_000,
    fetchImpl: async () => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  });

  const snapFuture = await makeClient(futureResult).fetchOnchainSnapshot();
  assert.equal(snapFuture.cappedCr, null);
  assert.equal(snapFuture.cappedCrUpdatedAt, null);
  assert.equal(snapFuture.strcOracleUsd, null);
  assert.equal(snapFuture.strcOracleUpdatedAt, null);

  const snapBoundary = await makeClient(boundaryResult).fetchOnchainSnapshot();
  assert.ok(snapBoundary.cappedCr !== null && snapBoundary.cappedCr > 0);
  assert.ok(snapBoundary.strcOracleUsd !== null && snapBoundary.strcOracleUsd > 0);
});

test('R3 P2 scripts/apyx-rollback-config.ts：writeJsonAtomic0600 在 chmod/rename 任意失败时彻底清理明文私钥 .tmp 残留', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rollback-tmp-clean-'));
  try {
    const target = join(dir, 'apyx-wallet.json');
    const secretPayload = { privateKey: '0x' + '11'.repeat(32), rpcUrl: 'https://eth.example' };
    const listTmps = () => readdirSync(dir).filter(f => f.endsWith('.tmp'));

    // 1) chmodSync 失败必须删除 tmpPath 并重抛
    assert.throws(
      () => writeJsonAtomic0600(target, secretPayload, {
        chmod: () => { throw new Error('EPERM: simulated chmod failure'); },
      }),
      /simulated chmod failure/,
    );
    assert.deepEqual(listTmps(), [], 'chmod 失败后绝不可残留 .tmp 明文文件');
    assert.equal(existsSync(target), false);

    // 2) renameSync 注入失败必须删除 tmpPath 并重抛
    assert.throws(
      () => writeJsonAtomic0600(target, secretPayload, {
        rename: () => { throw new Error('EACCES: simulated rename failure'); },
      }),
      /simulated rename failure/,
    );
    assert.deepEqual(listTmps(), [], 'rename 失败后绝不可残留 .tmp 明文文件');
    assert.equal(existsSync(target), false);

    // 3) 真实文件系统 renameSync 失败（目标路径是非空目录）同样删除 tmpPath 并重抛
    const occupiedDir = join(dir, 'occupied-wallet.json');
    mkdirSync(occupiedDir);
    writeFileSync(join(occupiedDir, 'keep'), 'x', 'utf8');
    assert.throws(() => writeJsonAtomic0600(occupiedDir, secretPayload));
    assert.deepEqual(listTmps(), [], '真实 rename 失败后绝不可残留 .tmp 明文文件');

    // 4) 正常写入成功且无 .tmp 残留
    writeJsonAtomic0600(target, secretPayload);
    assert.deepEqual(listTmps(), []);
    assert.deepEqual(JSON.parse(readFileSync(target, 'utf8')), secretPayload);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('STRC 双所并行采集与单所退化：Binance + Hyperliquid xyz:STRC 合并报价与 1h 费率传递', async () => {
  const t = 1_800_000_000_000;
  // 1) 行情监控仅有 Binance 时，并发补采 Hyperliquid xyz:STRC，保留 Binance 主报价并合并双所 venues
  const monitorBinanceOnly: PerpetualQuote[] = [{
    exchange: 'binance', symbol: 'STRCUSDT', base: 'STRC', quoteCurrency: 'USDT',
    bid: 99.9, ask: 100.1, mark: 100.0, last: 100.0,
    fundingRate: -0.0028, fundingIntervalHours: 4, nextFundingAt: t + 3600_000,
    sourceTime: t, receivedAt: t - 2_000, transport: 'ws', markAt: t - 2_000, fundingAt: t - 2_000,
  }];
  const dualClient = createApyxStrcClient({
    now: () => t,
    perpetualQuotes: () => monitorBinanceOnly,
    fetchImpl: async url => {
      if (url.includes('api.hyperliquid.xyz/info')) {
        return jsonResponse([
          { universe: [{ name: 'xyz:STRC' }] },
          [{ markPx: '100.20', funding: '-0.00003' }],
        ]);
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const res1 = await dualClient.fetchComparison(100);
  assert.equal(res1.ok, true);
  assert.equal(res1.comparison.source, 'monitor');
  assert.equal(res1.comparison.primaryVenue, 'binance');
  assert.equal(res1.comparison.venues.length, 2);
  const hl1 = res1.comparison.venues.find(v => v.venue === 'hyperliquid');
  assert.ok(hl1 && Math.abs((hl1.fundingAnnualized ?? 0) - (-0.2628)) < 1e-4);

  // 2) 无监控报价时，并发采集 Binance public + Hyperliquid public，Carry 仍以 Binance 为 primaryVenue
  const pubDual = createApyxStrcClient({
    now: () => t,
    fetchImpl: async url => {
      if (url.includes('premiumIndex')) {
        return jsonResponse({ symbol: 'STRCUSDT', markPrice: '98.5', lastFundingRate: '-0.0012', time: t });
      }
      if (url.includes('fundingInfo')) {
        return jsonResponse([{ symbol: 'STRCUSDT', fundingIntervalHours: 4 }]);
      }
      if (url.includes('api.hyperliquid.xyz/info')) {
        return jsonResponse([
          { universe: [{ name: 'xyz:STRC' }] },
          [{ markPx: '98.7', funding: '-0.00002' }],
        ]);
      }
      throw new Error(`unexpected ${url}`);
    },
  });
  const res2 = await pubDual.fetchComparison(99);
  assert.equal(res2.ok, true);
  assert.equal(res2.comparison.source, 'binance_public');
  assert.equal(res2.comparison.primaryVenue, 'binance');
  assert.equal(res2.comparison.venues.length, 2);
  assert.equal(res2.comparison.venues[0]?.venue, 'binance');
  assert.equal(res2.comparison.venues[1]?.venue, 'hyperliquid');
  assert.ok((res2.comparison.venues[0]?.fundingAnnualized ?? 0) < -2.0);
  assert.ok(Math.abs((res2.comparison.venues[1]?.fundingAnnualized ?? 0) - (-0.1752)) < 1e-4);

  // 3) 监控 Binance 缺资费周期时，公共 fundingInfo 补全 fundingAnnualized 同时保留监控 BBO
  const monitorNoFund: PerpetualQuote[] = [{
    exchange: 'binance', symbol: 'STRCUSDT', base: 'STRC', quoteCurrency: 'USDT',
    bid: 99.8, ask: 100.2, mark: 100.0, last: 100.0,
    fundingRate: -0.0001, fundingIntervalHours: null, nextFundingAt: t + 3600_000,
    sourceTime: t, receivedAt: t - 1_000, transport: 'ws', markAt: t - 1_000, fundingAt: t - 1_000,
  }];
  const patchClient = createApyxStrcClient({
    now: () => t,
    perpetualQuotes: () => monitorNoFund,
    fetchImpl: async url => {
      if (url.includes('premiumIndex')) {
        return jsonResponse({ symbol: 'STRCUSDT', markPrice: '99.9', lastFundingRate: '-0.0001', time: t });
      }
      if (url.includes('fundingInfo')) {
        return jsonResponse([{ symbol: 'STRCUSDT', fundingIntervalHours: 4 }]);
      }
      return new Response('unavailable', { status: 503 });
    },
  });
  const res3 = await patchClient.fetchComparison(100);
  assert.equal(res3.ok, true);
  assert.equal(res3.comparison.venues[0]?.bid, 99.8);
  assert.ok(Math.abs((res3.comparison.fundingAnnualized ?? 0) - (-0.219)) < 1e-4);
});

test('STRC 补采以同一来源的费率、周期和时间判定有效期，监控盘口独立保留', async () => {
  const t = 1_800_000_000_000;
  const client = createApyxStrcClient({
    now: () => t,
    perpetualQuotes: () => ['binance', 'hyperliquid'].map(exchange => ({
      exchange, symbol: exchange === 'binance' ? 'STRCUSDT' : 'xyz:STRC', base: 'STRC',
      bid: 90, ask: 92, mark: 91, last: 91, receivedAt: t - 1000, fundingAt: t - 299_000,
      fundingRate: null, fundingIntervalHours: 8,
    })),
    fetchImpl: async url => {
      if (url.includes('premiumIndex')) return jsonResponse({
        symbol: 'STRCUSDT', markPrice: '90.8', lastFundingRate: '-0.0001', time: t - 10_000,
      });
      if (url.includes('fundingInfo')) return jsonResponse([{ symbol: 'STRCUSDT', fundingIntervalHours: 4 }]);
      return jsonResponse([{ universe: [{ name: 'xyz:STRC' }] }, [{ markPx: '90.9', funding: '0.00002' }]]);
    },
  });
  const { comparison: { venues } } = await client.fetchComparison(91);
  assert.deepEqual(venues.map(v => [v.venue, v.markPrice, v.bid, v.updatedAt, v.fundingAnnualized, v.fundingIntervalHours, v.fundingUpdatedAt]), [
    ['binance', 91, 90, t - 1000, -0.219, 4, t - 10_000],
    ['hyperliquid', 91, 90, t - 1000, 0.1752, 1, t],
  ]);
  assert.deepEqual(evaluateStrcFundingGate({ venues, nowMs: t + 2000 }).usedVenues, ['binance', 'hyperliquid']);
  assert.deepEqual(evaluateStrcFundingGate({ venues, nowMs: t + 290_001 }).usedVenues, ['hyperliquid']);
  assert.equal(evaluateStrcFundingGate({ venues, nowMs: t + 300_001 }).ok, false);
});

test('P2 #3 evaluateStrcFundingGate venues 分支在提供 nowMs 且缺时间戳时必须 fail-closed', () => {
  const nowMs = 1_800_000_000_000;
  // 1) venues 条目同时缺 fundingUpdatedAt 与 updatedAt（且 fundingAtMs 为空），有 nowMs 时必须按缺失时间戳拒收
  const missingBothTs = evaluateStrcFundingGate({
    venues: [
      { venue: 'binance', fundingAnnualized: -0.20, fundingUpdatedAt: null, updatedAt: null },
      { venue: 'hyperliquid', fundingAnnualized: -0.15, fundingUpdatedAt: null, updatedAt: null },
    ],
    nowMs,
  });
  assert.equal(missingBothTs.ok, false);
  assert.equal(missingBothTs.fundingAnnualized, null);

  // 2) 单所缺时间戳、另一所有有效新鲜时间戳时，自动退化仅认有效时间戳所在交易所
  const oneWithTs = evaluateStrcFundingGate({
    venues: [
      { venue: 'binance', fundingAnnualized: -0.10, fundingUpdatedAt: null, updatedAt: null },
      { venue: 'hyperliquid', fundingAnnualized: -1.50, fundingUpdatedAt: nowMs - 5_000, updatedAt: nowMs - 5_000 },
    ],
    nowMs,
  });
  assert.equal(oneWithTs.ok, true);
  assert.equal(oneWithTs.selectedVenue, 'hyperliquid');
  assert.equal(oneWithTs.fundingAnnualized, -1.50);

  // 3) 兼容旧版纯标量无 fundingAtMs 单测调用（无 venues）
  const scalarCompat = evaluateStrcFundingGate({ fundingAnnualized: -0.25, nowMs });
  assert.equal(scalarCompat.ok, true);
  assert.equal(scalarCompat.fundingAnnualized, -0.25);
});

test('P0 #2 scripts/apyx-rollback-config.ts --target v0.231.0 离线夹回越界 CR/点差并保留 Kyber 与 apyusd-apxusd 状态', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apyx-rollback-v0231-'));
  const backupDir = join(dir, 'backups');
  try {
    const execDbPath = join(dir, APYX_EXEC_DB_FILE);
    const execDb = new DatabaseSync(execDbPath);
    execDb.exec(
      'PRAGMA journal_mode=WAL;'
      + 'CREATE TABLE apyx_exec_config (id INTEGER PRIMARY KEY CHECK (id = 1), config_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL);'
      + "CREATE TABLE apyx_positions (id TEXT PRIMARY KEY, status TEXT NOT NULL, venue TEXT, base_asset TEXT);"
      + "CREATE TABLE apyx_exec_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);"
      + "INSERT INTO apyx_positions VALUES ('pos-kyb-1', 'hedged', 'kyber', 'apyUSD');"
      + "INSERT INTO apyx_exec_meta VALUES ('kyber_fill_scan_cursor', '26000000');",
    );
    execDb.prepare('INSERT INTO apyx_exec_config (id, config_json, revision, updated_at) VALUES (1, ?, 5, ?)').run(
      JSON.stringify({ minCappedCr: 0.2, kyberEnabled: true, apyUsdEnabled: true, hedgeMaxSpreadBps: 250 }),
      1_800_000_000_000,
    );
    execDb.close();

    const flDbPath = join(dir, 'apyx-flash-loop.sqlite');
    const flDb = new DatabaseSync(flDbPath);
    flDb.exec('PRAGMA journal_mode=WAL; CREATE TABLE fl_config (id INTEGER PRIMARY KEY CHECK (id = 1), config_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL);');
    flDb.prepare('INSERT INTO fl_config (id, config_json, revision, updated_at) VALUES (1, ?, 4, ?)').run(
      JSON.stringify({ ...DEFAULT_FLASH_LOOP_CONFIG, minCappedCr: 0.2, hedgeMaxSpreadBps: 450, marketKey: 'apyusd-apxusd' }),
      1_800_000_000_000,
    );
    flDb.close();

    // 存在 apyusd-apxusd 钱包也必须被 --target v0.231.0 放行并原样保留
    writeFileSync(join(dir, FLASH_LOOP_WALLET_FILE), JSON.stringify({ marketId: 'apyusd-apxusd', adapterAddress: '0x1111111111111111111111111111111111111111' }));

    // 1) dry-run 零写盘、零备份
    const dry = rollbackApyxConfigForTarget({ dataDir: dir, target: 'v0.231.0', backupDir, dryRun: true, now: () => 1_800_000_001_000 });
    assert.equal(dry.target, 'v0.231.0');
    assert.equal(dry.backupDir, null);
    assert.deepEqual(dry.exec?.normalizedFields, ['minCappedCr:0.2->0.5']);
    assert.deepEqual(dry.flashLoop.normalizedFields, ['minCappedCr:0.2->0.5', 'hedgeMaxSpreadBps:450->300']);
    assert.equal(existsSync(backupDir), false);

    // 2) CLI 执行收敛并备份
    const stdout = execFileSync(
      process.execPath,
      ['scripts/apyx-rollback-config.ts', '--data-dir', dir, '--target', 'v0.231.0', '--backup-dir', backupDir],
      { encoding: 'utf8' },
    );
    assert.match(stdout, /minCappedCr:0\.2->0\.5/);
    assert.match(stdout, /hedgeMaxSpreadBps:450->300/);
    assert.equal(existsSync(backupDir), true);

    const execVerify = new DatabaseSync(execDbPath);
    const execCfg = JSON.parse((execVerify.prepare('SELECT config_json FROM apyx_exec_config WHERE id = 1').get() as { config_json: string }).config_json) as Record<string, unknown>;
    const metaCursor = execVerify.prepare("SELECT value FROM apyx_exec_meta WHERE key = 'kyber_fill_scan_cursor'").get() as { value: string } | undefined;
    execVerify.close();
    assert.equal(execCfg.minCappedCr, 0.5);
    assert.equal(execCfg.kyberEnabled, true);
    assert.equal(metaCursor?.value, '26000000', '--target v0.231.0 必须保留 Kyber 游标');

    const flVerify = new DatabaseSync(flDbPath);
    const flCfg = JSON.parse((flVerify.prepare('SELECT config_json FROM fl_config WHERE id = 1').get() as { config_json: string }).config_json) as Record<string, unknown>;
    flVerify.close();
    assert.equal(flCfg.minCappedCr, 0.5);
    assert.equal(flCfg.hedgeMaxSpreadBps, 300);
    assert.equal(flCfg.marketKey, 'apyusd-apxusd');
    assert.equal(flCfg.crDropStepPct, 10);

    // 3) 幂等重跑不再改动或备份
    const again = rollbackApyxConfigForTarget({ dataDir: dir, target: 'v0.231.0', backupDir, now: () => 1_800_000_002_000 });
    assert.equal(again.exec?.changed, false);
    assert.equal(again.flashLoop.changed, false);
    assert.equal(again.backupDir, null);

    // 4) 非法 target 必须报错退出
    assert.throws(() => execFileSync(process.execPath, ['scripts/apyx-rollback-config.ts', '--data-dir', dir, '--target', 'v0.199.0'], { stdio: 'pipe' }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('F07 rpc.ts：拒绝错链空字节码响应、拦截异常块高暴跳，并在 >=2 独立主网节点一致时自动自愈高水位', async () => {
  let t = 1_776_000_000_000;
  const nowSec = () => BigInt(Math.floor(t / 1_000));
  const wrongChainUrl = 'https://wrong-l2.example.invalid';
  const jumpUrl = 'https://poison-jump.example.invalid';
  const mainA = 'https://mainnet-a.example.invalid';
  const mainB = 'https://mainnet-b.example.invalid';

  // 构造错链响应：Multicall3 的 blockNumber/timestamp 正常返回高块号 42_000_000，其余以太坊主网合约地址均返回 0x
  const buildWrongChainReturn = (): string => {
    const emptyCells = Array.from({ length: 45 }, () => ({ success: true, returnData: '0x' }));
    return mc3Iface.encodeFunctionResult('aggregate3', [[
      { success: true, returnData: u256(42_000_000n) },
      { success: true, returnData: u256(nowSec() - 2n) },
      ...emptyCells,
    ]]);
  };

  // 1) 冷启动遇到错链高块号节点：必须因核心主网合约校验失败被拒，故障转移到 mainA 且高水位不被毒化为 42_000_000
  const rpcWrong = createApyxRpcClient({
    urls: [wrongChainUrl, mainA],
    now: () => t,
    fetchImpl: async (url, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
      }
      if (url === wrongChainUrl) {
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildWrongChainReturn() });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_820_000n, blockTimestampSec: nowSec() - 3n, crUpdatedSec: nowSec() - 30n }) });
    },
  });
  const s1 = await rpcWrong.fetchOnchainSnapshot();
  assert.equal(s1.blockNumber, 24_820_000);
  assert.equal(s1.endpointLabel, 'mainnet-a.example.invalid');

  // 2) 建立高水位后单节点在 12 秒内暴跳 +5000 块被跳变上限拦截，随后当高水位曾偏高时 >=2 独立主网节点一致回落自愈
  let phase: 'init_normal' | 'jump_attempt' | 'init_high' | 'heal_consensus' = 'init_normal';
  const rpcJump = createApyxRpcClient({
    urls: [jumpUrl, mainA, mainB],
    now: () => t,
    fetchImpl: async (url, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
      }
      if (phase === 'init_normal') {
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_820_100n, blockTimestampSec: nowSec() - 2n, crUpdatedSec: nowSec() - 30n }) });
      }
      if (phase === 'jump_attempt') {
        if (url === jumpUrl) {
          return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_825_100n, blockTimestampSec: nowSec() - 2n, crUpdatedSec: nowSec() - 30n }) });
        }
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_820_101n, blockTimestampSec: nowSec() - 2n, crUpdatedSec: nowSec() - 30n }) });
      }
      throw new Error('unexpected phase');
    },
  });
  await rpcJump.fetchOnchainSnapshot();
  t += 12_000;
  phase = 'jump_attempt';
  const s2 = await rpcJump.fetchOnchainSnapshot();
  assert.equal(s2.blockNumber, 24_820_101, '暴跳 +5000 块的节点应被跳变上限拒绝并切至正常主网节点');

  // 3) 若冷启动首轮高水位偏高（24_900_000），下一轮 mainA(24_820_200) 与 mainB(24_820_201) 两独立节点达成共识即自动自愈回落
  let round = 0;
  const rpcHeal = createApyxRpcClient({
    urls: [jumpUrl, mainA, mainB],
    now: () => t,
    fetchImpl: async (url, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
      }
      if (round === 0) {
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_900_000n, blockTimestampSec: nowSec() - 2n, crUpdatedSec: nowSec() - 30n }) });
      }
      if (url === jumpUrl) {
        return new Response('offline', { status: 503 });
      }
      const bn = url === mainA ? 24_820_200n : 24_820_201n;
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: bn, blockTimestampSec: nowSec() - 2n, crUpdatedSec: nowSec() - 30n }) });
    },
  });
  const highSnap = await rpcHeal.fetchOnchainSnapshot();
  assert.equal(highSnap.blockNumber, 24_900_000);
  round = 1;
  t += 12_000;
  const healedSnap = await rpcHeal.fetchOnchainSnapshot();
  assert.equal(healedSnap.blockNumber, 24_820_201, '两独立主网节点高度一致时应在同一轮自动回落自愈高水位');

  // 4) R3 审查回归 [A-P2-4]：无时间推移下连续 +50 块渐进棘轮在越过初始锚点 +64 后立即被拦截，且滞后冷启动在 >=2 节点正向共识下自动前移自愈
  let ratchetCalls = 0;
  const rpcRatchet = createApyxRpcClient({
    urls: [jumpUrl, mainA],
    now: () => t,
    fetchImpl: async (url, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
      }
      if (url === jumpUrl) {
        const step = ratchetCalls++;
        const bn = 24_830_000n + BigInt(step * 50);
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: bn, blockTimestampSec: nowSec() - 2n, crUpdatedSec: nowSec() - 30n }) });
      }
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_830_051n, blockTimestampSec: nowSec() - 2n, crUpdatedSec: nowSec() - 30n }) });
    },
  });
  assert.equal((await rpcRatchet.fetchOnchainSnapshot()).blockNumber, 24_830_000);
  assert.equal((await rpcRatchet.fetchOnchainSnapshot()).blockNumber, 24_830_050);
  // 第 3 次无时间推进尝试推高至 +100（> 初始锚点 24_830_000 + 64）-> 必须拒绝棘轮虚抬并切至 mainA(24_830_051)
  assert.equal((await rpcRatchet.fetchOnchainSnapshot()).blockNumber, 24_830_051);

  let forwardRound = 0;
  const rpcForwardHeal = createApyxRpcClient({
    urls: [jumpUrl, mainA, mainB],
    now: () => t,
    maxBlockAgeMs: Number.POSITIVE_INFINITY,
    fetchImpl: async (url, init) => {
      if (isIrmBorrowRateViewBatch(init)) {
        return jsonResponse({ jsonrpc: '2.0', id: 2, result: buildMockIrmViewReturn([8_700_238_041n, 2_278_676_499n]) });
      }
      if (forwardRound === 0) {
        return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: 24_800_000n, blockTimestampSec: nowSec() - 1_000n, crUpdatedSec: nowSec() - 30n }) });
      }
      if (url === jumpUrl) return new Response('offline', { status: 503 });
      const bn = url === mainA ? 24_810_000n : 24_810_001n;
      return jsonResponse({ jsonrpc: '2.0', id: 1, result: buildMockSnapshotReturn({ blockNumber: bn, blockTimestampSec: nowSec() - 2n, crUpdatedSec: nowSec() - 30n }) });
    },
  });
  assert.equal((await rpcForwardHeal.fetchOnchainSnapshot()).blockNumber, 24_800_000);
  forwardRound = 1;
  assert.equal((await rpcForwardHeal.fetchOnchainSnapshot()).blockNumber, 24_810_001, '滞后冷启动后 >=2 节点正向共识应自动前移自愈锚点');
});

test('F17 & F18：监控视图隔离跨场所 STRC K 线基准混算，且峰值/供应基线重置 HTTP 错误严格脱敏', async () => {
  let t = 1_776_100_000_000;
  const crUpdatedAt = t - 600_000;
  let includeBinanceVenueQuote = false;
  const feed = createApyxFeed({
    now: () => t,
    log: () => {},
    enableBackfill: false,
    rpc: {
      async fetchOnchainSnapshot() {
        return refOnchain({ cappedCr: 0.95, roundAgg: 55n, cappedCrUpdatedAt: crUpdatedAt, strcOracleUsd: 90, strcOracleUpdatedAt: crUpdatedAt - 86_400_000, at: t });
      },
      async fetchOracleRoundsBatch() { return []; },
    },
    morpho: { async fetchMarkets() { return { ok: true, markets: [], error: null, detail: 'ok' }; } },
    strc: {
      async fetchComparison(oraclePrice) {
        return {
          ok: true,
          comparison: {
            source: 'monitor',
            primaryVenue: 'hyperliquid',
            markPrice: 88,
            fundingAnnualized: 0,
            oraclePrice,
            perpVsOraclePct: -2.22,
            venues: includeBinanceVenueQuote
              ? [{ venue: 'binance', symbol: 'STRCUSDT', markPrice: 92, bid: 92, ask: 92, spreadBps: 0, fundingAnnualized: 0, fundingIntervalHours: 8, updatedAt: t }]
              : [],
          },
          error: null,
          detail: 'ok',
        };
      },
      async fetchPriceAt(at) {
        return { price: 92, at, source: 'binance_kline' as const };
      },
    },
  });

  const sMismatch = await feed.pollOnce();
  assert.equal(sMismatch.protocol.strcRefSource, 'binance_kline');
  assert.equal(sMismatch.protocol.strcRefUsd, 92);
  assert.equal(sMismatch.protocol.strcVsRefPct, null, '主场所为 hyperliquid 且无新鲜 binance 现价时不得与 binance_kline 跨所混算');
  assert.equal(sMismatch.protocol.estimatedLiveCr, null);

  includeBinanceVenueQuote = true;
  t += 30_000;
  const sMatched = await feed.pollOnce();
  assert.equal(sMatched.protocol.strcVsRefPct, 0);
  assert.equal(sMatched.protocol.estimatedLiveCr, 0.95);

  // HTTP 脱敏核验
  const leakedRpcErr = 'RPC failure at https://eth-mainnet.g.alchemy.com/v2/SUPER_SECRET_API_KEY_99999 with key 0x' + 'ab'.repeat(32);
  const http = apyxHttp({
    view: opts => feed.view(opts),
    history: r => feed.history(r),
    refresh: s => feed.refreshNow(s),
    resetVaultShareRatePeak: () => feed.resetVaultShareRatePeak(),
    resetApxSupplyBaseline: () => ({ previousSupply: 70_000_000, previousAt: t - 30_000, baselineSupply: 70_000_000, baselineAt: t }),
    exec: {
      async resetVaultRatePeak() { throw new Error(leakedRpcErr); },
      async resetSupplyBaseline() { throw new Error(leakedRpcErr); },
    } as never,
    flashLoop: {
      async resetVaultRatePeak() { throw new Error(leakedRpcErr); },
      async resetSupplyBaseline() { throw new Error(leakedRpcErr); },
    } as never,
  });

  const peakRoute = http.routes.find(r => r.method === 'POST' && r.path === '/api/apyx/reset-vault-rate-peak')!;
  const peakRes = await peakRoute.handle({
    access: 'session',
    sessionId: 'sess-sec',
    url: new URL('http://127.0.0.1/api/apyx/reset-vault-rate-peak'),
    signal: new AbortController().signal,
    readJson: async () => ({}),
  } as never) as { status: number; body: { execError?: string; flashLoopError?: string } };
  assert.equal(peakRes.status, 200);
  assert.doesNotMatch(peakRes.body.execError ?? '', /SUPER_SECRET_API_KEY_99999|abababab/i);
  assert.doesNotMatch(peakRes.body.flashLoopError ?? '', /SUPER_SECRET_API_KEY_99999|abababab/i);

  const supplyRoute = http.routes.find(r => r.method === 'POST' && r.path === '/api/apyx/exec/reset-supply-baseline')!;
  await assert.rejects(
    () => Promise.resolve(supplyRoute.handle({
      access: 'session',
      sessionId: 'sess-sec',
      url: new URL('http://127.0.0.1/api/apyx/exec/reset-supply-baseline'),
      signal: new AbortController().signal,
      readJson: async () => ({}),
    } as never)),
    (err: unknown) => {
      assert.ok(err instanceof ContractError);
      assert.doesNotMatch(err.message, /SUPER_SECRET_API_KEY_99999|abababab/i);
      return true;
    },
  );
  feed.close();
});

test('P1-2 & P1-3 morpho.ts：onchain_fallback 遇 REST /state 失败不以 null 覆写链上余额，且高单价未收录小额池不被误滤', async () => {
  const coreId = MORPHO_CORE_MARKETS[0].marketId.toLowerCase();
  const wbtcMarketId = `0x${'c'.repeat(64)}`;
  const WBTC_ADDR = '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599';
  const onchainCore = new Map([
    [coreId, {
      totalSupplyAssets: 25_000_000_000_000n,
      totalSupplyShares: 25_000_000_000_000n,
      totalBorrowAssets: 24_750_000_000_000n,
      totalBorrowShares: 24_750_000_000_000n,
      lastUpdate: 1_775_375_600n,
      fee: 0n,
    }],
  ]);
  const spots = { apxSpotMid: 0.85, apyInApxMid: 1.45, apyImpliedUsd: 1.2325 };
  const coreRow = restMarketRow(1, {
    market_id: coreId,
    collateral_token: APYX_CONTRACTS.apyUsd,
    loan_token: APYX_CONTRACTS.usdc,
  });
  const wbtcRow = restMarketRow(2, {
    market_id: wbtcMarketId,
    collateral_token: APYX_CONTRACTS.apyUsd,
    loan_token: WBTC_ADDR,
  });

  // 1) onchain_fallback + REST /blue/markets 成功但 /state 500：保留链上余额/利用率与 onchain_fallback 标记
  const partialStateClient = createApyxMorphoClient({
    now: () => 1_775_375_600_000,
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.has('collateral_tokens') || u.searchParams.has('collateral_token')) {
          return jsonResponse({ data: [coreRow], cursor: null });
        }
        return jsonResponse({ data: [], cursor: null });
      }
      if (u.pathname === `/v0/blue/markets/1:${coreId}/state`) {
        return new Response('server error', { status: 500 });
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  const fbRes = await partialStateClient.fetchMarkets(onchainCore, spots);
  assert.equal(fbRes.ok, true);
  assert.equal(fbRes.discoveryComplete, false);
  assert.equal(fbRes.markets.length, 1);
  assert.equal(fbRes.markets[0]!.source, 'onchain_fallback');
  assert.equal(fbRes.markets[0]!.supplyAssets, 25_000_000);
  assert.equal(fbRes.markets[0]!.supplyUsd, 25_000_000);
  assert.equal(fbRes.markets[0]!.utilization, 0.99);
  assert.match(fbRes.error ?? '', /已降级为链上核心市场/);

  // 2) 未收录 WBTC 小额池（0.0049 WBTC = $490）不被当成空池过滤
  const wbtcClient = createApyxMorphoClient({
    now: () => 1_775_375_600_000,
    fetchImpl: async url => {
      const u = new URL(url);
      if (u.pathname === '/v0/blue/markets') {
        if (u.searchParams.has('listed')) return jsonResponse({ data: [], cursor: null });
        if (u.searchParams.has('collateral_tokens') || u.searchParams.has('collateral_token')) {
          return jsonResponse({ data: [wbtcRow], cursor: null });
        }
        return jsonResponse({ data: [], cursor: null });
      }
      if (u.pathname === `/v0/blue/markets/1:${wbtcMarketId}/state`) {
        return jsonResponse(restStatePayload(wbtcMarketId, {
          total_supply_assets: '490000',
          total_borrow_assets: '0',
        }));
      }
      if (u.pathname === `/v0/tokens/1:${WBTC_ADDR}`) {
        return jsonResponse({ data: { symbol: 'WBTC', decimals: 8 } });
      }
      if (u.pathname === `/v0/tokens/1:${WBTC_ADDR}/price`) {
        return jsonResponse({ data: { price: 100_000 } });
      }
      throw new Error(`unexpected: ${url}`);
    },
  });
  const wbtcRes = await wbtcClient.fetchMarkets(new Map(), spots);
  assert.equal(wbtcRes.ok, true);
  assert.equal(wbtcRes.discoveryComplete, true);
  const wbtcPool = wbtcRes.markets.find(m => m.marketId === wbtcMarketId);
  assert.ok(wbtcPool, '0.0049 WBTC ($490) 未收录池不得被误判为空池过滤');
  assert.equal(wbtcPool.listed, false);
  assert.equal(wbtcPool.supplyAssets, 0.0049);
  assert.equal(wbtcPool.supplyUsd, 490);
});
