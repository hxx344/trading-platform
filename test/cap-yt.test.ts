import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ASSET_DB_FILE } from '../src/asset/db.ts';
import { CREDENTIAL_KEY_FILE } from '../src/asset/credentials.ts';
import { importLedger } from '../src/asset/import.ts';
import { createAssetStore } from '../src/asset/store.ts';
import type { HubPositions } from '../src/asset/positions-types.ts';
import {
  CAP_YT_CAMPAIGN,
  CAP_YT_CONTRACTS,
  CAP_YT_URLS,
  isCapPerpSymbol,
  sanitizeCapYtError,
} from '../src/cap-yt/contracts.ts';
import {
  buildCapYtSnapshot,
  CAP_YT_OI_MAX_AGE_MS,
  CAP_YT_PRICE_MAX_AGE_MS,
  capYtSourcesAt,
  capYtVenueAt,
  computeYtExpectedCashYieldUsd,
  extractCapShortHedgesFromAsset,
  type CapYtCampaignInput,
  type CapYtFundingVenueView,
  type CapYtMarketInput,
  type CapYtMorphoMarketInput,
} from '../src/cap-yt/model.ts';
import { CAP_YT_MAX_MANUAL_HEDGES, createCapYtStore } from '../src/cap-yt/store.ts';
import { capYtExitWindow } from '../src/cap-yt/exit.ts';
import { CAP_YT_IDLE_POLL_MS, CAP_YT_STALE_AFTER_MS, createCapYtFeed } from '../src/cap-yt/feed.ts';
import { createCapYtClients, type CapPerpetualQuoteInput, type CapYtClients } from '../src/cap-yt/clients.ts';
import { capYtHttp } from '../src/cap-yt/http.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens, READ_SCOPES, readTokenAllows } from '../src/read-token.ts';
import { READ_VERSION, ReadViewCache } from '../src/read-view.ts';
import { readViewReply } from '../src/read-view-server.ts';
import { OWNER, writeWorkbenchLedger } from './asset-fixture.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { withTempDir } from './helpers/temp-dir.ts';
import { openCapYt } from '../src/service/cap-yt.ts';

const W1_ID = '11111111-1111-4111-8111-111111111111';
const W2_ID = '22222222-2222-4222-8222-222222222222';
const W1_ADDR = '0x1111111111111111111111111111111111111a2b';
const W2_ADDR = '0x2222222222222222222222222222222222223c4d';
const ETH_ADDR_RE = /0x[0-9a-fA-F]{40}/;

test('isCapPerpSymbol 精确匹配 CAP 永续并拒绝误匹配标的', () => {
  for (const ok of ['CAP', 'CAPUSDT', 'CAP_USDT', 'CAP-USD', 'CAP-USDT-SWAP', 'CAP-PERP', 'cap/usdt']) {
    assert.equal(isCapPerpSymbol(ok), true, ok);
  }
  for (const bad of ['', 'CAPTAIN', 'CAPTAINUSDT', 'ICAP', 'ICAPUSDT', '1000CAP', '1000CAPUSDT', 'WCAP', 'MARKETCAP', 'CAPXUSDT']) {
    assert.equal(isCapPerpSymbol(bad), false, bad);
  }
});

test('sanitizeCapYtError 剥离 42 位以太坊地址与 URL', () => {
  const err = new Error(`读取 https://api.cap.app/v1/pendle-campaign/1/accounts/${W1_ADDR}?k=1 失败，地址 ${W2_ADDR.toUpperCase()}`);
  const clean = sanitizeCapYtError(err, 'fallback');
  assert.equal(ETH_ADDR_RE.test(clean), false, clean);
  assert.equal(clean.includes('https://'), false, clean);
});

test('computeYtExpectedCashYieldUsd 与 buildCapYtSnapshot 计算现金收益、扩容情景与对冲覆盖', () => {
  const now = Date.UTC(2026, 11, 18, 0, 0, 0); // 活动期内
  const daysLeft = (CAP_YT_CAMPAIGN.maturityMs - now) / 86_400_000;
  const yieldUsd = computeYtExpectedCashYieldUsd(1_000_000, 0.08, daysLeft);
  assert.ok(yieldUsd !== null);
  const expectedYield = 1_000_000 * (Math.pow(1.08, daysLeft / 365) - 1) * 0.95;
  assert.ok(Math.abs(yieldUsd! - expectedYield) < 0.01);

  const campaign: CapYtCampaignInput = {
    asOf: new Date(now).toISOString(),
    startMs: CAP_YT_CAMPAIGN.startMs,
    maturityMs: CAP_YT_CAMPAIGN.maturityMs,
    capTotal: 15_000_000,
    ytTotal: 20_000_000,
    holders: 450,
    cumulativeCapAllocated: 2_000_000,
  };
  const market: CapYtMarketInput = {
    ytPriceUsd: 0.045,
    ptPriceUsd: 0.955,
    syPriceUsd: 1.0,
    impliedApy: 0.125,
    underlyingApy: 0.08,
    liquidityUsd: 4_000_000,
    volume24hUsd: 500_000,
    totalTvlUsd: 20_000_000,
    capPriceUsd: 0.05,
    capPriceSource: 'Gate',
  };

  const snap = buildCapYtSnapshot({
    now,
    staleAfterMs: 180_000,
    assetEnabled: true,
    assetImported: true,
    positionsStatus: 'ok',
    positionsError: null,
    campaign,
    market,
    onchainTotalSupply: 21_000_000,
    funding: [],
    wallets: [
      {
        walletId: W1_ID,
        name: '主力',
        label: '1a2b',
        unreadable: false,
        onchainYt: 1_000_000,
        eligibleYt: 1_000_000,
        accruedCap: 100_000,
        allocatedShare: 1_000_000 / 20_000_000,
        asOf: new Date(now).toISOString(),
        costUsd: 40_000,
        error: null,
      },
      {
        walletId: W2_ID,
        name: '新仓',
        label: '3c4d',
        unreadable: false,
        onchainYt: 200_000,
        eligibleYt: 0,
        accruedCap: 0,
        allocatedShare: 0,
        asOf: new Date(now).toISOString(),
        costUsd: null,
        error: null,
      },
    ],
    autoHedges: [{
      id: 'auto:g1:CAP_USDT',
      source: 'asset',
      venue: 'Gate',
      accountName: 'Gate 主户',
      symbol: 'CAP_USDT',
      qty: 300_000,
      entryPriceUsd: 0.06,
      markPriceUsd: 0.05,
      notionalUsd: 15_000,
      unrealizedPnlUsd: 3_000,
      note: '',
      updatedAt: now,
    }],
    manualHedges: [{
      id: 'm1',
      venue: 'Lighter',
      qty: 100_000,
      entryPriceUsd: 0.04,
      note: '手动补仓',
      updatedAt: now,
    }],
    sources: {
      rpc: { ok: true, at: now, error: null, detail: 'mock' },
      cap: { ok: true, at: now, error: null },
      pendle: { ok: true, at: now, error: null },
      price: { ok: true, at: now, error: null, detail: 'Gate' },
      positions: { ok: true, at: now, error: null },
      asset: { ok: true, at: now, error: null },
    },
    storage: { degraded: false, error: null },
  });

  // W2 has onchainYt > 0 & eligibleYt === 0 -> pendingEligibility = true, effectiveYt = 200_000
  assert.equal(snap.wallets[1]!.pendingEligibility, true);
  assert.equal(snap.position.totalEffectiveYt, 1_200_000);
  assert.equal(snap.position.totalOnchainYt, 1_200_000);
  assert.equal(snap.position.totalEligibleYt, 1_000_000);
  // P1-1: W1 录入 $40,000，W2 未录入回退现值 200k * 0.045 = $9,000 -> mixed 基准 $49,000（不按 $0 计）
  assert.equal(snap.position.basisMode, 'mixed');
  assert.equal(snap.position.totalCostUsd, 40_000);
  assert.equal(snap.position.basisUsd, 49_000);
  assert.equal(snap.campaign.remainingCapPool, 13_000_000);
  assert.equal(snap.scenarios[0]!.targetYtTotal, 20_200_000, '整组替换资格，新仓同时进入分子和分母');
  assert.equal(snap.scenarios[0]!.expectedRemainingCap, snap.position.expectedRemainingCap);

  // Total hedged = 400_000, weighted entry = (300k*0.06 + 100k*0.04) / 400k = 0.055
  assert.equal(snap.hedge.autoShortCap, 300_000);
  assert.equal(snap.hedge.manualShortCap, 100_000);
  assert.equal(snap.hedge.totalHedgedCap, 400_000);
  assert.equal(snap.hedge.hedgedUnrealizedPnlUsd, 2_000); // 自动 +3000 与手动 (0.04 - 0.05) × 100000
  assert.equal(snap.hedge.hedgedNotionalUsd, 20_000);
  assert.ok(Math.abs((snap.hedge.weightedEntryPriceUsd ?? 0) - 0.055) < 1e-6);
  // Locked value = 300k*0.06 + 100k*0.04 = $22,000
  assert.ok(Math.abs((snap.hedge.lockedCapValueUsd ?? 0) - 22_000) < 1e-4);

  // P1-1 缺现价边界 + P2-7 混合有/无均价空单：无均价按 capPriceUsd 计，不套用有均价那笔的均价
  const mixedHedgeSnap = buildCapYtSnapshot({
    now,
    staleAfterMs: 180_000,
    assetEnabled: true,
    assetImported: true,
    positionsStatus: 'ok',
    positionsError: null,
    campaign,
    market: { ...market, ytPriceUsd: null },
    onchainTotalSupply: 21_000_000,
    funding: [],
    wallets: [
      { walletId: W1_ID, name: '主力', label: '1a2b', unreadable: false, onchainYt: 1_000_000, eligibleYt: 1_000_000, accruedCap: 100_000, allocatedShare: 0.05, asOf: new Date(now).toISOString(), costUsd: 40_000, error: null },
      { walletId: W2_ID, name: '新仓', label: '3c4d', unreadable: false, onchainYt: 200_000, eligibleYt: 200_000, accruedCap: 0, allocatedShare: 0.01, asOf: new Date(now).toISOString(), costUsd: null, error: null },
    ],
    autoHedges: [{ id: 'a1', source: 'asset', venue: 'Gate', accountName: 'G1', symbol: 'CAP_USDT', qty: 300_000, entryPriceUsd: 0.06, markPriceUsd: 0.05, notionalUsd: 15_000, unrealizedPnlUsd: 3_000, note: '', updatedAt: now }],
    manualHedges: [{ id: 'm-noprice', venue: 'Lighter', qty: 100_000, entryPriceUsd: null, note: '无均价', updatedAt: now }],
    sources: {
      rpc: { ok: true, at: now, error: null },
      cap: { ok: true, at: now, error: null },
      pendle: { ok: false, at: null, error: 'offline' },
      price: { ok: true, at: now, error: null },
      positions: { ok: true, at: now, error: null },
      asset: { ok: true, at: now, error: null },
    },
    storage: { degraded: false, error: null },
  });
  assert.equal(mixedHedgeSnap.position.basisMode, 'none', 'W2 既无成本又无现价时不可返回半边基准');
  assert.equal(mixedHedgeSnap.position.basisUsd, null);
  // 300k * 0.06 + 100k * 0.05 = 18,000 + 5,000 = 23,000（绝非 400k * 0.06 = 24,000）
  assert.equal(mixedHedgeSnap.hedge.lockedCapValueUsd, 23_000);
  assert.equal(mixedHedgeSnap.hedge.weightedEntryPriceUsd, null, '缺一笔开仓价时不可把其余空单均价当成整仓均价');
  assert.equal(mixedHedgeSnap.hedge.hedgedUnrealizedPnlUsd, null, '缺一笔浮盈时不可只报自动空单的 3000 美元');
  assert.equal(mixedHedgeSnap.hedge.hedgedNotionalUsd, 20_000, '市值独立可核');

  // Scenarios include current + 65M -> 25M expansion milestone
  const expanded = snap.scenarios.find(s => s.poolCap === 25_000_000);
  assert.ok(expanded, '包含 65M -> 25M 扩容情景');
  assert.equal(expanded.targetYtTotal, 65_000_000);
  assert.ok((expanded.expectedTotalCap ?? 0) > snap.position.accruedCap);
});

test('Cap YT 已累计 $CAP 按整点快照时持有 YT 外推到当前，与官网 ticking 口径一致', () => {
  const asOfMs = CAP_YT_CAMPAIGN.startMs + 14 * 86_400_000;
  const now = asOfMs + 30 * 60_000;
  const perMs = 15_000_000 / (CAP_YT_CAMPAIGN.maturityMs - CAP_YT_CAMPAIGN.startMs);
  const asOf = new Date(asOfMs).toISOString();
  const input: Parameters<typeof buildCapYtSnapshot>[0] = {
    now,
    staleAfterMs: 180_000,
    assetEnabled: true,
    assetImported: true,
    positionsStatus: 'ok',
    positionsError: null,
    campaign: { asOf, startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 20_000_000, holders: 60, cumulativeCapAllocated: 2_000_000 },
    market: { ytPriceUsd: 0.03, ptPriceUsd: 0.97, syPriceUsd: 1.09, impliedApy: 0.12, underlyingApy: 0.05, liquidityUsd: 1, volume24hUsd: 1, totalTvlUsd: 1, capPriceUsd: 0.1, capPriceSource: 'test' },
    onchainTotalSupply: 20_000_000,
    funding: [],
    wallets: [
      // eligibleYt 是快照时持有量；链上已加仓的部分不计入外推
      { walletId: W1_ID, name: '主力', label: '1a2b', unreadable: false, onchainYt: 2_000_000, eligibleYt: 1_000_000, accruedCap: 200, allocatedShare: 0.0001, asOf, costUsd: null, error: null },
      { walletId: W2_ID, name: '新仓', label: '3c4d', unreadable: false, onchainYt: 500_000, eligibleYt: 0, accruedCap: 0, allocatedShare: 0, asOf, costUsd: null, error: null },
    ],
    autoHedges: [],
    manualHedges: [],
    sources: {
      rpc: { ok: true, at: now, error: null },
      cap: { ok: true, at: now, error: null },
      pendle: { ok: true, at: now, error: null },
      price: { ok: true, at: now, error: null },
      asset: { ok: true, at: now, error: null },
    },
    storage: { degraded: false, error: null },
  };
  const snap = buildCapYtSnapshot(input);
  const elapsed = 30 * 60_000;
  const w1 = 200 + (1_000_000 / 20_000_000) * perMs * elapsed;
  assert.ok(Math.abs((snap.wallets[0]!.accruedCap ?? 0) - w1) < 1e-3);
  assert.equal(snap.wallets[1]!.accruedCap, 0);
  assert.ok(Math.abs(snap.position.accruedCap - w1) < 0.01);
  const cumulative = 2_000_000 + perMs * elapsed;
  assert.ok(Math.abs((snap.campaign.cumulativeCapAllocated ?? 0) - cumulative) < 0.01);
  assert.ok(Math.abs((snap.campaign.remainingCapPool ?? 0) - (15_000_000 - cumulative)) < 0.01);

  // 整点后一刻钟才触发，旧段只按 15M 发，新段按扣清旧账的余池除以到期前的时长。
  const change = asOfMs + elapsed / 2;
  const atChange = 2e6 + perMs * elapsed / 2;
  const newRate = (25e6 - atChange) / (CAP_YT_CAMPAIGN.maturityMs - change);
  const atNow = atChange + newRate * elapsed / 2;
  const crossed = buildCapYtSnapshot({ ...input, expandedAt: change, onchainTotalSupply: 24e6 });
  assert.equal(crossed.campaign.currentPoolCap, 25e6);
  assert.ok(Math.abs(crossed.campaign.dailyEmissionCap! - newRate * 86_400_000) < 1e-6);
  assert.ok(Math.abs(crossed.campaign.remainingCapPool! - (25e6 - atNow)) < .01);
  assert.ok(Math.abs(crossed.position.accruedCap - (200 + .05 * (atNow - 2e6))) < .01);
  assert.ok(Math.abs(crossed.position.expectedRemainingCap! - (25e6 - atNow) * 2.5 / 21.5) < .01);
  assert.ok(Math.abs(crossed.position.liveAccrualCapPerDay - .05 * newRate * 86_400_000) < .01);
  assert.equal(crossed.wallets[1]!.accruedCap, 0);
  assert.equal(crossed.settlement!.confirmedCap, 200);
  assert.equal(crossed.settlement!.hold!.totalCap.toFixed(2), crossed.position.expectedTotalCap!.toFixed(2));
  const changedPool = buildCapYtSnapshot({ ...input, expandedAt: change, onchainTotalSupply: 24e6,
    campaign: { ...input.campaign, capTotal: 25e6 } });
  assert.equal(changedPool.campaign.cumulativeCapAllocated, crossed.campaign.cumulativeCapAllocated);
  assert.equal(changedPool.position.accruedCap, crossed.position.accruedCap);
  const expired = buildCapYtSnapshot({ ...input, market: { ...input.market, totalTvlUsd: 65e6, totalTvlAt: now - 180001 } });
  assert.equal(expired.campaign.currentPoolCap, 15e6);
  assert.equal(expired.campaign.progressToExpansionPct, null);
  const missing = buildCapYtSnapshot({ ...input, expandedAt: change, campaign: { ...input.campaign, cumulativeCapAllocated: null } });
  assert.equal(missing.campaign.dailyEmissionCap, null);
  assert.equal(missing.campaign.remainingCapPool, null);
  assert.equal(missing.position.expectedTotalCap, null);
  assert.equal(missing.settlement!.hold, null);

  // asOf 缺失时不外推
  const noAsOf = buildCapYtSnapshot({ ...input, campaign: { ...input.campaign, asOf: null }, wallets: input.wallets.map(w => ({ ...w, asOf: null })) });
  assert.equal(noAsOf.wallets[0]!.accruedCap, 200);
  assert.equal(noAsOf.campaign.cumulativeCapAllocated, 2_000_000);
  // 到期后停止外推，全网累计不超过奖励池
  const after = CAP_YT_CAMPAIGN.maturityMs + 86_400_000;
  const afterMaturity = buildCapYtSnapshot({ ...input, now: after, sources: { ...input.sources, cap: { ok: true, at: after, error: null } } });
  assert.ok(Math.abs((afterMaturity.wallets[0]!.accruedCap ?? 0) - (200 + 0.05 * (15_000_000 - 2_000_000))) < 1e-3);
  assert.equal(afterMaturity.campaign.cumulativeCapAllocated, 15_000_000);

  // A group transfer changes the recipient, never the group's total future entitlement.
  const expanding = {
    ...input, onchainTotalSupply: 66_000_000, campaign: { ...input.campaign, ytTotal: 64_900_000 },
    wallets: [{ ...input.wallets[1]!, eligibleYt: 0, onchainYt: 200_000 }],
  };
  const projected = buildCapYtSnapshot(expanding);
  assert.equal(projected.campaign.currentPoolCap, 15_000_000);
  assert.equal(projected.scenarios[0]!.targetYtTotal, 65_100_000);
  assert.equal(projected.scenarios[0]!.poolCap, 15_000_000);
  const forecast = (15_000_000 - projected.campaign.cumulativeCapAllocated!) * 200_000 / 65_100_000;
  assert.ok(Math.abs(projected.position.expectedRemainingCap! - forecast) < 0.01);
  assert.equal(projected.position.expectedRemainingCap, projected.wallets[0]!.expectedRemainingCap);
  assert.equal(projected.position.expectedRemainingCap, projected.scenarios[0]!.expectedRemainingCap);
  for (const at of [CAP_YT_CAMPAIGN.maturityMs, after]) {
    const ended = buildCapYtSnapshot({ ...expanding, now: at, sources: {
      ...input.sources, rpc: { ok: true, at, error: null }, cap: { ok: true, at, error: null }, asset: { ok: true, at, error: null },
    } });
    assert.equal(ended.campaign.cumulativeCapAllocated, 15_000_000);
    assert.equal(ended.campaign.dailyEmissionCap, 0);
    assert.equal(ended.scenarios[0]!.poolCap, 15_000_000);
    assert.equal(ended.position.expectedRemainingCap, 0);
    assert.equal(ended.position.dailyAccrualCapNow, 0);
    assert.equal(ended.wallets[0]!.expectedRemainingCap, 0);
    assert.ok(ended.scenarios.every(row => row.remainingPoolCap === 0 && row.expectedRemainingCap === 0));
  }
  const alreadyExpanded = buildCapYtSnapshot({ ...expanding, campaign: { ...expanding.campaign, capTotal: 25_000_000 },
    wallets: [{ ...input.wallets[0]!, eligibleYt: 100_000, onchainYt: 50_000 }] });
  assert.ok(alreadyExpanded.scenarios.every(row => row.poolCap >= 25_000_000));
  const below = buildCapYtSnapshot({ ...expanding, wallets: [{ ...expanding.wallets[0]!, onchainYt: 10_000 }] });
  assert.ok(below.scenarios.some(row => row.targetYtTotal === 65_000_000 && row.poolCap === 25_000_000));
  const transfer = (toSecond: number, size = 100) => ({
    ...input, campaign: { ...input.campaign, ytTotal: size }, onchainTotalSupply: size,
    wallets: [
      { ...input.wallets[0]!, eligibleYt: size, onchainYt: size - toSecond },
      { ...input.wallets[1]!, eligibleYt: 0, onchainYt: toSecond },
    ],
  });
  const exitAfterTransfer = (moved: number, allocated: number | null = 2_000_000) => {
    const group = transfer(moved);
    return capYtExitWindow(buildCapYtSnapshot({
      ...group, campaign: { ...group.campaign, cumulativeCapAllocated: allocated },
      sources: { ...group.sources, positions: { ok: true, at: now, error: null } },
    }));
  };
  const beforeTransfer = exitAfterTransfer(0);
  assert.notEqual(typeof beforeTransfer, 'string');
  assert.match(String(exitAfterTransfer(0, null)), /剩余奖励池/, '缺失全网累计时不按时间猜测剩余池');
  for (const moved of [0, 25, 100]) {
    assert.deepEqual(exitAfterTransfer(moved), beforeTransfer, '组内转账不能改变退出 K');
    const current = buildCapYtSnapshot(transfer(moved));
    assert.equal(current.position.totalEffectiveYt, 100);
    assert.equal(current.scenarios[0]!.mySharePct, 100);
    assert.ok(Math.abs(current.position.expectedRemainingCap! - current.campaign.remainingCapPool!) < 0.005);
    assert.equal(current.scenarios[0]!.expectedRemainingCap, current.position.expectedRemainingCap);
    assert.ok(Math.abs(current.wallets.reduce((sum, w) => sum + w.expectedRemainingCap!, 0) - current.position.expectedRemainingCap!) < 0.011);
    assert.ok(current.scenarios.every(s => s.mySharePct! <= 100 && s.remainingPoolCap !== null && s.expectedRemainingCap! <= s.remainingPoolCap));
  }
  const infeasible = buildCapYtSnapshot(transfer(0, 30_000_000)).scenarios.find(s => s.id === '25m')!;
  assert.equal(infeasible.mySharePct, null);
  assert.equal(infeasible.netPnlUsd, null);
  assert.equal(infeasible.expectedRemainingCap, null);
  for (const invalid of [{ onchainYt: null }, { eligibleYt: null }, { asOf: new Date(now).toISOString() }, { error: '上游超时' }]) {
    const changed = transfer(100);
    Object.assign(changed.wallets[0]!, invalid);
    const partial = buildCapYtSnapshot(changed);
    assert.equal(partial.position.expectedRemainingCap, null);
    assert.equal(partial.hedge.coverageExpectedPct, null);
    assert.ok(partial.scenarios.every(s => s.expectedTotalCap === null && s.roiPct === null));
  }
});

test('extractCapShortHedgesFromAsset 正确处理币本位、OKX 线性张数与反向 USD 合约，跳过缺乘数/缺价/多单与离线账户', () => {
  const iso = new Date().toISOString();
  const positions: HubPositions = {
    schemaVersion: 1,
    generatedAt: iso,
    exchanges: [
      {
        id: 'gate',
        name: 'Gate',
        accounts: [{
          id: 'gate-1',
          name: 'Gate A',
          configured: true,
          revision: '1',
          scopes: [{
            id: 'futures',
            label: '合约',
            status: 'live',
            refreshing: false,
            fetchedAt: iso,
            error: null,
            positions: [
              { id: 'p1', symbol: 'CAP_USDT', instrumentId: 'CAP_USDT', side: 'short', quantity: '5000', quantityUnit: '张', contractSize: '10', entryPrice: '0.042', markPrice: '0.04', notional: '2000', unrealizedPnl: '100', leverage: '2', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
              { id: 'p2', symbol: 'CAP_USDT', instrumentId: 'CAP_USDT', side: 'long', quantity: '10000', quantityUnit: 'CAP', contractSize: '1', entryPrice: '0.04', markPrice: '0.04', notional: '400', unrealizedPnl: '0', leverage: '2', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
              { id: 'p3', symbol: 'CAPTAIN_USDT', instrumentId: 'CAPTAIN_USDT', side: 'short', quantity: '999', quantityUnit: 'CAPTAIN', contractSize: '1', entryPrice: '1', markPrice: '1', notional: '999', unrealizedPnl: '0', leverage: '1', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
            ],
          }],
        }],
      },
      {
        id: 'okx',
        name: 'OKX',
        accounts: [{
          id: 'okx-1',
          name: 'OKX 主户',
          configured: true,
          revision: '1',
          scopes: [{
            id: 'swap',
            label: '永续',
            status: 'live',
            refreshing: false,
            fetchedAt: iso,
            error: null,
            positions: [
              // 真实 OKX 线性合约格式：'张（CAP/张）' 必须乘 contractSize=100 -> 20,000 CAP
              { id: 'ok1', symbol: 'CAP-USDT-SWAP', instrumentId: 'CAP-USDT-SWAP', side: 'short', quantity: '200', quantityUnit: '张（CAP/张）', contractSize: '100', entryPrice: '0.045', markPrice: '0.04', notional: '800', unrealizedPnl: '100', leverage: '2', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
              // 缺失 contractSize 的张数必须跳过（不得误当 500 CAP）
              { id: 'ok2', symbol: 'CAP-USDT-SWAP', instrumentId: 'CAP-USDT-SWAP', side: 'short', quantity: '500', quantityUnit: '张（CAP/张）', contractSize: null, entryPrice: '0.045', markPrice: '0.04', notional: null, unrealizedPnl: null, leverage: '2', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
              // 反向 USD 面值合约：100 张 × $10 / $0.04 = 25,000 CAP
              { id: 'ok3', symbol: 'CAP-USD-SWAP', instrumentId: 'CAP-USD-SWAP', side: 'short', quantity: '100', quantityUnit: '张（USD/张）', contractSize: '10', entryPrice: '0.045', markPrice: '0.04', notional: '1000', unrealizedPnl: '50', leverage: '2', liquidationPrice: null, priceCurrency: 'USD', notionalCurrency: 'USD', pnlCurrency: 'CAP', marginMode: 'cross', sourceUpdatedAt: iso },
              // 反向 USD 合约缺价必须跳过
              { id: 'ok4', symbol: 'CAP-USD-SWAP', instrumentId: 'CAP-USD-SWAP', side: 'short', quantity: '100', quantityUnit: '张（USD/张）', contractSize: '10', entryPrice: null, markPrice: null, notional: null, unrealizedPnl: null, leverage: '2', liquidationPrice: null, priceCurrency: 'USD', notionalCurrency: 'USD', pnlCurrency: 'CAP', marginMode: 'cross', sourceUpdatedAt: iso },
            ],
          }],
        }, {
          id: 'okx-err',
          name: 'OKX 离线',
          configured: true,
          revision: '1',
          scopes: [{
            id: 'swap',
            label: '永续',
            status: 'error',
            refreshing: false,
            fetchedAt: iso,
            error: 'auth failed',
            positions: [
              { id: 'p4', symbol: 'CAP-USDT-SWAP', instrumentId: 'CAP-USDT-SWAP', side: 'short', quantity: '999999', quantityUnit: 'CAP', contractSize: '1', entryPrice: '0.04', markPrice: '0.04', notional: '40000', unrealizedPnl: '0', leverage: '2', liquidationPrice: null, priceCurrency: 'USDT', notionalCurrency: 'USDT', pnlCurrency: 'USDT', marginMode: 'cross', sourceUpdatedAt: iso },
            ],
          }],
        }],
      },
    ],
  };
  const hedges = extractCapShortHedgesFromAsset(positions);
  assert.equal(hedges.length, 3);
  assert.equal(hedges[0]!.qty, 50_000);
  assert.equal(hedges[1]!.qty, 20_000);
  assert.equal(hedges[2]!.qty, 25_000);
  assert.equal(hedges[2]!.notionalUsd, 1_000);
  assert.equal(hedges[2]!.unrealizedPnlUsd, 2, 'OKX 币本位浮盈 50 CAP × 0.04 USD/CAP');
  const scope = positions.exchanges[1]!.accounts[0]!.scopes[0]!;
  const inverse = scope.positions[2]!;
  scope.positions = [{
    ...inverse, quantity: '1000', quantityUnit: 'USD', contractSize: '1',
    notional: '25000', notionalCurrency: 'CAP', unrealizedPnl: '-50',
  }];
  const bybit = extractCapShortHedgesFromAsset(positions).at(-1)!;
  assert.equal(bybit.notionalUsd, 1_000, '按币返回的合约价值 25000 CAP × 0.04');
  assert.equal(bybit.unrealizedPnlUsd, -2);
  scope.positions[0]!.markPrice = null;
  assert.equal(extractCapShortHedgesFromAsset(positions).at(-1)!.unrealizedPnlUsd, null, '缺标记价不能用入场价折算盈亏');
  scope.positions[0]!.markPrice = '0.04';
  scope.positions[0]!.pnlCurrency = 'ETH';
  assert.equal(extractCapShortHedgesFromAsset(positions).at(-1)!.unrealizedPnlUsd, null, '不能混入其他币种金额');
});

test('AssetStore.evmWalletAddresses 端到端解封真实 EVM 地址并隔离损坏密文', async () => {
  await withTempDir('tp-cap-yt-asset-', async dir => {
    const dataDir = join(dir, 'asset');
    const unimported = createAssetStore(join(dataDir, ASSET_DB_FILE));
    try {
      const empty = await unimported.evmWalletAddresses();
      assert.deepEqual(empty, { imported: false, wallets: [] });
    } finally {
      unimported.close();
    }

    const from = join(dir, 'workbench.sqlite');
    writeWorkbenchLedger(from);
    importLedger({ from, owner: OWNER, dataDir });
    if (process.platform === 'win32') {
      writeFileSync(join(dataDir, CREDENTIAL_KEY_FILE), '1'.repeat(64) + '\n', { mode: 0o600, flag: 'wx' });
    }

    const store = createAssetStore(join(dataDir, ASSET_DB_FILE), {
      sources: {
        verifyZerionKey: async () => {},
        readZerionPositions: async () => ({ total: 0, updatedAt: new Date().toISOString(), details: [] }),
      },
    });
    try {
      await store.saveEvmKey({ apiKey: 'zk_test_1234567890' });
      await store.addEvmWallet({ id: W1_ID, name: '主力钱包', walletAddress: '0x' + W1_ADDR.slice(2).toUpperCase() });
      await store.addEvmWallet({ id: W2_ID, name: '损坏测试', walletAddress: W2_ADDR });
      const okRes = await store.evmWalletAddresses();
      assert.equal(okRes.imported, true);
      assert.equal(okRes.wallets.length, 2);
      assert.equal(okRes.wallets[0]!.address, W1_ADDR.toLowerCase());
      assert.equal(okRes.wallets[0]!.unreadable, false);
      assert.equal(okRes.wallets[0]!.label.toLowerCase(), '1a2b');

      // 破坏第二条钱包的密文，验证不抛异常、标记 unreadable=true 且不泄露密文
      const badId = okRes.wallets[1]!.id;
      const rawDb = new DatabaseSync(join(dataDir, ASSET_DB_FILE));
      try {
        rawDb.prepare('UPDATE connections SET encrypted = ? WHERE exchange = ?').run('corrupted-cipher-blob', `evm-wallet:${badId}`);
      } finally {
        rawDb.close();
      }
      const partial = await store.evmWalletAddresses();
      assert.equal(partial.wallets.length, 2);
      assert.equal(partial.wallets[0]!.address, W1_ADDR.toLowerCase());
      assert.equal(partial.wallets[1]!.address, null);
      assert.equal(partial.wallets[1]!.unreadable, true);
    } finally {
      store.close();
    }
  });
});

test('createCapYtStore 持久化、30 条上限、5 分钟分桶与损坏路径优雅降级', async () => {
  await withTempDir('tp-cap-yt-store-', dir => {
    const store = createCapYtStore({ dir });
    try {
      assert.equal(store.status().degraded, false);
      store.saveCostBasis(W1_ID, 38_000, 1_000);
      assert.equal(store.listCostBasis()?.get(W1_ID)?.costUsd, 38_000);
      store.saveCostBasis(W1_ID, null, 2_000);
      assert.equal(store.listCostBasis()?.has(W1_ID), false);
      store.saveCostBasis(W1_ID, 32_000, 3_000, 100);
      store.saveCostBasis(W1_ID, 35_000, 4_000);
      assert.deepEqual(store.listCostBasis()?.get(W1_ID), { costUsd: 35_000, claimedYieldOverrideUsd: 100 });
      store.saveCostBasis(W1_ID, undefined, 5_000, 0);
      store.saveCostBasis(W2_ID, null, 5_000, 200);
      const second = createCapYtStore({ dir });
      try {
        assert.deepEqual(second.listCostBasis()?.get(W1_ID), { costUsd: 35_000, claimedYieldOverrideUsd: 0 });
        assert.deepEqual(second.listCostBasis()?.get(W2_ID), { costUsd: null, claimedYieldOverrideUsd: 200 });
      } finally { second.close(); }
      const db = new DatabaseSync(join(dir, 'cap-yt.sqlite'));
      try {
        db.exec(`CREATE TRIGGER fail_claim BEFORE INSERT ON cap_yt_claim_overrides BEGIN SELECT RAISE(ABORT, 'mock'); END`);
        assert.throws(() => store.saveCostBasis(W1_ID, 99, 6_000, 888), /mock/);
        assert.equal(store.listCostBasis()?.get(W1_ID)?.costUsd, 35_000, '补录失败整笔回滚');
        db.exec('DROP TRIGGER fail_claim');
      } finally { db.close(); }

      const ids: string[] = [];
      for (let i = 0; i < CAP_YT_MAX_MANUAL_HEDGES; i++) {
        const rec = store.saveManualHedge({ venue: 'Gate', qty: 100 + i, entryPriceUsd: 0.04, note: `n${i}` }, 10_000 + i);
        ids.push(rec.id);
      }
      assert.throws(() => {
        store.saveManualHedge({ venue: 'Gate', qty: 999, entryPriceUsd: 0.04, note: 'overflow' }, 50_000);
      }, /最多保存/);

      // 更新已有记录不受 30 条新增上限限制
      const updated = store.saveManualHedge({ id: ids[0], venue: 'Lighter', qty: 250, entryPriceUsd: 0.05, note: 'edited' }, 60_000);
      assert.equal(updated.qty, 250);
      assert.equal(store.deleteManualHedge(ids[0]!), true);
      assert.equal(store.listManualHedges()?.length, CAP_YT_MAX_MANUAL_HEDGES - 1);

      // 同一 5 分钟桶覆盖写入
      const base = Math.floor(Date.now() / 300_000) * 300_000;
      store.recordSample({ at: base + 10_000, ytTotal: 10_000_000, holders: 100, cumulativeCapAllocated: 500_000, ytPriceUsd: 0.04, capPriceUsd: 0.03, myEffectiveYt: 1_000, myAccruedCap: 10 });
      store.recordSample({ at: base + 90_000, ytTotal: 11_000_000, holders: 110, cumulativeCapAllocated: 550_000, ytPriceUsd: 0.041, capPriceUsd: 0.031, myEffectiveYt: 1_200, myAccruedCap: 12 });
      const samples = store.querySamples(base - 60_000, base + 300_000);
      assert.equal(samples.length, 1);
      assert.equal(samples[0]!.ytTotal, 11_000_000);
      const day = 86_400_000;
      assert.equal(store.saleReference(base + 2 * day), null, '普通行情自带的旧规模、同桶拼接的价量都不能作卖出参考');
      assert.deepEqual(store.queryExitSamples(base, base + 300_000), [], '旧行情不回填套保历史');
      const exit = { at: base + 80_000, capPriceUsd: .09, ytTotal: 12e6, fullK: 2, existingShare: 0.4 };
      store.recordExitSample(exit);
      store.recordExitSample({ ...exit, at: base + 20_000, existingShare: 1 });
      assert.equal(store.saleReference(exit.at + day - 1), null, '按采样时刻而非桶起点判断是否够一天');
      assert.deepEqual(store.saleReference(exit.at + day), { at: exit.at, capPriceUsd: .09, ytTotal: 12e6 });
      assert.equal(store.saleReference(exit.at + 7 * day + 1), null);
      assert.deepEqual({ ...store.queryExitSamples(base, base + 300_000)[0] }, exit);
      const next = { ...exit, at: base + 90_000, fullK: null, existingShare: 0 };
      store.recordExitSample(next);
      assert.deepEqual({ ...store.queryExitSamples(base, base + 300_000)[0] }, next);
      store.recordExitSample({ ...exit, at: base + 8 * 86_400_000 });
      assert.equal(store.queryExitSamples(base, base + 300_000).length, 0);
    } finally {
      store.close();
    }

    // 传入不存在的嵌套目录模拟 SQLite 打开失败 -> 降级只读但不崩溃
    const degraded = createCapYtStore({ dir: join(dir, 'nonexistent', 'nested', 'missing') });
    assert.equal(degraded.listManualHedges(), null);
    try {
      assert.equal(degraded.status().degraded, true);
      assert.throws(() => degraded.saveCostBasis(W1_ID, 100, 1_000));
    } finally {
      degraded.close();
    }
  });
});

test('只读指定链、市场和 YT 的 Pendle Total TVL，拒绝混入其他市场或流动性', async () => {
  const market = { chainId: 1, address: CAP_YT_CONTRACTS.market, yt: '1-' + CAP_YT_CONTRACTS.yt,
    details: { totalTvl: 65e6, liquidity: { usd: 5e6 } } };
  const read = (results: unknown[]) => createCapYtClients({ fetchImpl: async url => {
    assert.equal(String(url), CAP_YT_URLS.pendleTvlUrl);
    return Response.json({ results });
  } }).fetchPendleTvl!();
  assert.equal(await read([market]), 65e6);
  for (const bad of [[], [market, market], [{ ...market, chainId: 10 }], [{ ...market, address: market.yt }],
    [{ ...market, yt: '1-' + market.address }], ...[undefined, null, -1, 'Infinity'].map(totalTvl =>
      [{ ...market, details: { totalTvl, liquidity: { usd: 90e6 } } }])]) {
    assert.equal(await read(bad), null);
  }
});

test('TVL 独立采集，等于 $65M 时扩容，回落、断流和重启保持原分段速率，官方新快照重新校准', async () => {
  await withTempDir('tp-cap-yt-tvl-', async dir => {
    const day = 86_400_000, { startMs, maturityMs } = CAP_YT_CAMPAIGN;
    let epoch = startMs + 14 * day, clock = epoch + 600_000;
    let tvl: number | null = null, allocated = 2e6, capTotal = 15e6;
    const clients: CapYtClients = {
      async fetchOnchainYt(addresses) {
        return { endpointLabel: 'mock', totalSupply: 22e6, blockTimestamp: clock,
          balances: new Map(addresses.map(a => [a, 1e6])) };
      },
      async fetchCapCampaign() {
        return { startMs, maturityMs, asOf: new Date(epoch).toISOString(), capTotal,
          ytTotal: 20e6, holders: 100, cumulativeCapAllocated: allocated };
      },
      async fetchCapAccount() {
        return { asOf: new Date(epoch).toISOString(), ytBalance: 1e6, ytTotal: 20e6, allocatedShare: .05, cumulativeCapAllocated: 100e3 };
      },
      async fetchCapTimeseries() { return []; },
      async fetchPendleMarket() {
        return { ytPriceUsd: .04, ptPriceUsd: .96, syPriceUsd: 1, impliedApy: .12, underlyingApy: .04,
          liquidityUsd: 75e6, volume24hUsd: 1e6, totalTvlUsd: null };
      },
      async fetchPendleTvl() { if (tvl === null) throw new Error('unavailable'); return tvl; },
      async fetchCapPriceAndFunding() { return { capPriceUsd: .1, capPriceAt: clock, capPriceSource: 'mock', funding: [], errors: [] }; },
    };
    const open = (store = createCapYtStore({ dir })) => createCapYtFeed({ dir, store, clients, now: () => clock,
      readEvmWallets: async () => ({ imported: true, wallets: [{ id: W1_ID, name: 'A', label: '1a2b', address: W1_ADDR, unreadable: false }] }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(clock).toISOString(), exchanges: [] }) });
    let feed = open();
    try {
      const down = await feed.pollOnce();
      assert.equal(down.market.ytPriceUsd, .04);
      assert.equal(down.campaign.progressToExpansionPct, null);
      assert.equal(down.campaign.currentPoolCap, 15e6);
      tvl = 65e6 - .001;
      clock += 300_000;
      const before = await feed.pollOnce();
      assert.equal(before.campaign.currentPoolCap, 15e6);
      tvl = 65e6;
      clock += 300_000;
      // 首次写入失败，随后 TVL 已回落且时钟短暂回拨，恢复后仍应落盘原始观测。
      const fault = new DatabaseSync(join(dir, 'cap-yt.sqlite'));
      let expanded;
      try {
        fault.exec("CREATE TRIGGER reject_expansion BEFORE INSERT ON cap_yt_expansion BEGIN SELECT RAISE(ABORT, 'offline'); END");
        expanded = await feed.pollOnce();
        assert.match(expanded.storage.error ?? '', /扩容时间保存失败/);
        fault.exec('DROP TRIGGER reject_expansion');
        tvl = 20e6;
        clock = epoch + 9 * 60_000;
        assert.equal((await feed.pollOnce()).campaign.currentPoolCap, null);
        assert.equal(fault.prepare('SELECT * FROM cap_yt_expansion').get(), undefined);
        clock = expanded.generatedAt;
      } finally { fault.close(); }
      const prior = allocated + 15e6 * (clock - epoch) / (maturityMs - startMs);
      const rate = (25e6 - prior) * day / (maturityMs - clock);
      assert.equal(expanded.campaign.progressToExpansionPct, 100);
      assert.equal(expanded.campaign.currentPoolCap, 25e6);
      assert.ok(Math.abs(expanded.campaign.cumulativeCapAllocated! - prior) < .01);
      assert.ok(Math.abs(expanded.campaign.dailyEmissionCap! - rate) < .0001);
      clock += 300_000;
      const later = await feed.pollOnce();
      assert.equal(later.storage.error, null);
      assert.equal(later.campaign.dailyEmissionCap, expanded.campaign.dailyEmissionCap);
      assert.ok(Math.abs(later.position.accruedCap - expanded.position.accruedCap - .05 * rate * 300_000 / day) < .01);
      // 官方只更新总池，整点快照没变。+20 分钟才观测到的达标时间不能回写到整点。
      capTotal = 25e6;
      const confirmed = await feed.pollOnce();
      assert.equal(confirmed.campaign.dailyEmissionCap, later.campaign.dailyEmissionCap);
      assert.equal(confirmed.campaign.cumulativeCapAllocated, later.campaign.cumulativeCapAllocated);
      assert.equal(confirmed.position.accruedCap, later.position.accruedCap);
      feed.close();
      const reopened = createCapYtStore({ dir });
      const db = new DatabaseSync(join(dir, 'cap-yt.sqlite'));
      try {
        // 模拟重启后扩容记录暂不可读。其他表写入成功也不能把读取失败当作尚未扩容。
        db.exec('ALTER TABLE cap_yt_expansion RENAME TO unavailable_expansion');
        feed = open(reopened);
        capTotal = 15e6;
        tvl = 20e6;
        for (let i = 0; i < 2; i++) {
          clock += 300_000;
          const waiting = await feed.pollOnce();
          assert.equal(waiting.campaign.currentPoolCap, null);
          assert.equal(waiting.campaign.remainingCapPool, null);
          assert.equal(waiting.campaign.dailyEmissionCap, null);
          assert.equal(waiting.position.expectedRemainingCap, null);
          assert.equal(waiting.settlement?.confirmedCap, 100e3);
          assert.equal(waiting.settlement?.hold, null);
          assert.equal(waiting.scenarios.length, 0);
          assert.match(waiting.storage.error ?? '', /扩容/);
        }
        db.exec('ALTER TABLE unavailable_expansion RENAME TO cap_yt_expansion');
        const changeTime = db.prepare('UPDATE cap_yt_expansion SET observed_at = ? WHERE start_at = ?');
        for (const invalid of [clock + 60_000, maturityMs]) {
          changeTime.run(invalid, startMs);
          const invalidTime = await feed.pollOnce();
          assert.equal(invalidTime.campaign.currentPoolCap, null, '未来或到期后的扩容记录不能让池额静默退回 15M');
          assert.equal(invalidTime.position.expectedTotalCap, null);
          assert.match(invalidTime.storage.error ?? '', /扩容/);
        }
        changeTime.run(expanded.generatedAt, startMs);
      } finally { db.close(); }
      tvl = null;
      clock += 300_000;
      const restored = await feed.pollOnce();
      assert.equal(restored.storage.error, null);
      assert.equal(restored.campaign.currentPoolCap, 25e6);
      assert.equal(restored.campaign.dailyEmissionCap, expanded.campaign.dailyEmissionCap);
      const checkedAt = clock;
      clock = epoch + 9 * 60_000; // 使用独立采样桶，保留门槛前后的速率证据。
      assert.equal((await feed.pollOnce()).campaign.currentPoolCap, null, '系统校时后暂缓使用未来观测');
      clock = checkedAt;
      assert.equal((await feed.pollOnce()).campaign.dailyEmissionCap, expanded.campaign.dailyEmissionCap);
      const samples = (await feed.history('7d')).localSamples;
      assert.equal(samples.find(row => row.at === before.generatedAt)?.dailyEmissionCap, before.campaign.dailyEmissionCap);
      assert.equal(samples.find(row => row.at === expanded.generatedAt)?.dailyEmissionCap, expanded.campaign.dailyEmissionCap);
      allocated = 2.3e6;
      epoch += 3_600_000;
      clock = epoch;
      const next = await feed.pollOnce();
      assert.ok(Math.abs(next.campaign.dailyEmissionCap! - (25e6 - allocated) * day / (maturityMs - epoch)) < .0001);
      assert.equal(next.position.accruedCap, 100e3);
    } finally { feed.close(); }
  });
});

test('createCapYtFeed：L089 并发写不被在途轮询覆盖、10 秒刷新冷却与零地址泄露', async () => {
  await withTempDir('tp-cap-yt-feed-', async dir => {
    let clock = Date.UTC(2026, 10, 20, 0, 0, 0);
    let releaseRpc: (() => void) | null = null;
    let resolveRpcStarted!: () => void;
    const rpcStarted = new Promise<void>(resolve => { resolveRpcStarted = resolve; });
    let rpcCalls = 0;

    const clients: CapYtClients = {
      async fetchOnchainYt(addresses) {
        rpcCalls++;
        if (rpcCalls === 1) {
          resolveRpcStarted();
          await new Promise<void>(resolve => { releaseRpc = resolve; });
        }
        return {
          endpointLabel: 'mock-rpc',
          totalSupply: 18_000_000,
          blockTimestamp: rpcCalls === 2 ? clock - 1_200_000 : clock,
          balances: new Map(addresses.map(a => [a, 500_000])),
        };
      },
      async fetchCapCampaign() {
        return { asOf: new Date(clock).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 16_000_000, holders: 300, cumulativeCapAllocated: 1_500_000 };
      },
      async fetchCapAccount() {
        return { asOf: new Date(clock).toISOString(), ytBalance: 500_000, ytTotal: 16_000_000, allocatedShare: 0.03125, cumulativeCapAllocated: 60_000 };
      },
      async fetchCapTimeseries() {
        return [{ at: clock - 3_600_000, ytTotal: 15_500_000, holders: 290, cumulativeCapAllocated: 1_450_000, ytPriceUsd: null, capPriceUsd: null, myEffectiveYt: null, myAccruedCap: null }];
      },
      async fetchPendleMarket() {
        return { ytPriceUsd: 0.044, ptPriceUsd: 0.956, syPriceUsd: 1, impliedApy: 0.125, underlyingApy: 0.07, liquidityUsd: 3_000_000, volume24hUsd: 400_000, totalTvlUsd: 16_000_000 };
      },
      async fetchCapPriceAndFunding() {
        return { capPriceUsd: 0.04, capPriceSource: 'Gate', capPriceAt: clock, funding: [], errors: [] };
      },
    };

    const feed = createCapYtFeed({
      dir,
      clients,
      now: () => clock,
      staleAfterMs: 660_000, // keep the ten-minute interpolation check inside this feed's freshness window
      readEvmWallets: async () => ({
        imported: true,
        wallets: [{ id: W1_ID, name: '主力钱包', label: '1a2b', address: W1_ADDR, unreadable: false }],
      }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(clock).toISOString(), exchanges: [] }),
    });
    try {
      // 发起在途刷新
      const pending = feed.refreshNow();
      await rpcStarted;

      // 在途期间提交成本与手动对冲（L089）
      feed.saveCostBasis(W1_ID, 21_000);
      const afterHedge = feed.saveManualHedge({ venue: 'Gate', qty: 88_000, entryPriceUsd: 0.045, note: '并发写' });
      assert.equal(afterHedge.hedge.manualShortCap, 88_000);

      // 放行在途旧轮询，验证绝不覆写已提交的投入成本与手动对冲
      releaseRpc!();
      const first = await pending;
      assert.equal(first.refreshed, true);
      assert.equal(first.snapshot.position.totalCostUsd, 21_000);
      assert.equal(first.snapshot.hedge.manualShortCap, 88_000);
      assert.equal(first.snapshot.position.totalOnchainYt, 500_000);

      // 10 秒冷却内再次刷新返回 refreshed=false
      clock += 3_000;
      const cooled = await feed.refreshNow();
      assert.equal(cooled.refreshed, false);
      assert.ok(cooled.cooldownRemainingMs > 0);
      assert.equal(rpcCalls, 1);

      // 超过 10 秒冷却后允许再次刷新
      clock += 8_000;
      const second = await feed.refreshNow();
      assert.equal(second.refreshed, true);
      assert.equal(rpcCalls, 2);
      assert.equal(feed.view().position.expectedRemainingCap, null, '旧区块余额不得参与较新的资格预测');
      assert.match(feed.view().sources.rpc.error ?? '', /区块/);

      // 两次采集之间读取：已累计 $CAP 与全网累计已发按当前时刻外推，不冻结在上次采集时刻
      clock = CAP_YT_CAMPAIGN.startMs + 86_400_000;
      await feed.refreshNow();
      const atPoll = feed.view();
      clock += 600_000;
      const later = feed.view();
      assert.equal(rpcCalls, 3);
      assert.equal(later.generatedAt, clock);
      assert.ok(later.position.accruedCap! > atPoll.position.accruedCap!);
      // 页面逐秒外推速率与后端 accruedCap 外推同口径，避免下次快照到达时回跳
      const expectedDelta = atPoll.position.liveAccrualCapPerDay * 600_000 / 86_400_000;
      assert.ok(Math.abs(later.position.accruedCap! - atPoll.position.accruedCap! - expectedDelta) < 0.01);
      assert.ok(later.campaign.cumulativeCapAllocated! > atPoll.campaign.cumulativeCapAllocated!);
      // 历史曲线末尾补当前点，累计已发与快照外推值一致
      const liveHist = await feed.history('7d');
      assert.equal(liveHist.exitSamples?.length, 1);
      assert.equal(liveHist.exitSamples[0]?.existingShare, 1, '手动空单进入同轮采样');
      assert.equal(liveHist.exitSamples[0]?.at, atPoll.generatedAt);
      assert.equal((await feed.history('7d', undefined, { noFetch: true })).exitSamples, undefined);
      const tail = liveHist.campaignPoints[liveHist.campaignPoints.length - 1]!;
      assert.equal(tail.at, clock);
      assert.equal(tail.cumulativeCapAllocated, later.campaign.cumulativeCapAllocated);
      assert.equal(liveHist.to, clock);

      // 序列化视图与历史绝不包含任何 42 位以太坊地址（排除 contracts 字段中的公开合约地址）
      const viewWithoutContracts = { ...feed.view(), contracts: null };
      assert.equal(ETH_ADDR_RE.test(JSON.stringify(viewWithoutContracts)), false, '快照中不能泄露用户 EVM 地址');
      const hist = await feed.history('7d');
      assert.equal(ETH_ADDR_RE.test(JSON.stringify(hist)), false);
    } finally {
      feed.close();
    }
  });
});

test('整点切换仅复查错期钱包，零仓也须核清，不能在持续错期、总量冲突或复查失败时拼接预测', async () => {
  await withTempDir('tp-cap-yt-hour-', async dir => {
    let clock = CAP_YT_CAMPAIGN.startMs + 3_660_000;
    const epoch = clock - 60_000;
    let asOf = new Date(epoch).toISOString();
    const previous = new Date(epoch - 3_600_000).toISOString();
    let mode = 'recover';
    const reads: string[] = [];
    const api = createCapYtClients({ fetchImpl: async url => {
      const { pathname, search } = new URL(url);
      const main = pathname.endsWith(W1_ADDR);
      reads.push((main ? 'main' : 'other') + search);
      if (mode === 'ahead' && !main) return Response.json({
        asOf: search ? previous : asOf, ytTotal: '16000000', ytBalance: search ? '1000000' : '0',
        allocatedShare: search ? '0.0625' : '0', cumulativeCapAllocated: search ? '100' : '350',
      });
      if (main) return Response.json({ asOf, ytTotal: '16000000', ytBalance: '1310000', allocatedShare: '0.081875', cumulativeCapAllocated: '107714.2' });
      if (search && mode === 'fail') return new Response('', { status: 503 });
      return Response.json({
        asOf: mode === 'total' || (search && mode !== 'old') ? asOf : previous,
        ytTotal: mode === 'total' ? '15000000' : search && mode === 'missing' ? null : '16000000',
        ytBalance: '0', allocatedShare: '0', cumulativeCapAllocated: search && mode === 'sold' ? '200' : '0',
      });
    } });
    const feed = createCapYtFeed({
      dir, now: () => clock,
      clients: {
        async fetchOnchainYt() {
          return { endpointLabel: 'mock', totalSupply: 18_000_000, blockNumber: 1200, blockTimestamp: clock,
            blockHash: mode === 'unanchored' ? null : '0x' + 'a'.repeat(64), balances: new Map([[W1_ADDR, 1_310_000], [W2_ADDR, 0]]) };
        },
        async fetchInterest(addresses, head, at) {
          assert.deepEqual(addresses, [W1_ADDR, W2_ADDR]);
          if (mode === 'error') throw new Error(W1_ADDR);
          return { head, through: 1140, finalizedBlock: 1140, finalizedAt: at - 720_000, amounts: new Map([[W1_ADDR, 300], [W2_ADDR, 0]]) };
        },
        async fetchCapCampaign() {
          return { ...CAP_YT_CAMPAIGN, asOf: mode === 'ahead' ? previous : asOf, capTotal: 15_000_000, ytTotal: 16_000_000, holders: 300, cumulativeCapAllocated: 1_500_000 };
        },
        fetchCapAccount: api.fetchCapAccount,
        async fetchCapTimeseries() { return []; },
        async fetchPendleMarket() { return { ytPriceUsd: 0.044, ptPriceUsd: 0.956, syPriceUsd: 1, impliedApy: 0.125, underlyingApy: 0.07, liquidityUsd: 3_000_000, volume24hUsd: 400_000, totalTvlUsd: 16_000_000 }; },
        async fetchCapPriceAndFunding() { return { capPriceUsd: 0.04, capPriceSource: 'Gate', capPriceAt: clock, funding: [], errors: [] }; },
      },
      readEvmWallets: async () => ({ imported: true, wallets: [
        { id: W1_ID, name: '主力钱包', label: '1a2b', address: W1_ADDR, unreadable: false },
        { id: W2_ID, name: '空钱包', label: '3c4d', address: W2_ADDR, unreadable: false },
      ] }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(clock).toISOString(), exchanges: [] }),
    });
    try {
      feed.saveCostBasis(W1_ID, 40_000);
      const first = await feed.pollOnce();
      assert.deepEqual(reads, ['main', 'other', 'other?snapshot=' + epoch]);
      assert.equal(first.wallets[1]!.error, null);
      assert.equal(first.wallets[1]!.expectedTotalCap, 0);
      assert.ok(first.wallets[0]!.expectedTotalCap! > 107_714);
      assert.equal(first.wallets[0]!.expectedTotalCap, first.position.expectedTotalCap);
      assert.equal(first.settlement?.netCostUsd, 39_700);
      for (mode of ['old', 'total', 'missing', 'fail']) {
        reads.length = 0;
        const blocked = await feed.pollOnce();
        assert.equal(reads.length, 3);
        assert.match(blocked.wallets[1]!.error!, /资格快照不一致/);
        assert.equal(blocked.position.expectedTotalCap, null);
        assert.equal(blocked.settlement, null);
      }
      mode = 'sold';
      assert.equal((await feed.pollOnce()).wallets[1]!.expectedTotalCap, 200);
      mode = 'ahead';
      reads.length = 0;
      const newer = await feed.pollOnce();
      assert.equal(newer.wallets[1]!.accruedCap, 350, '全网落后时不能用旧资格覆盖较新的账户累计');
      assert.equal(newer.wallets[1]!.eligibleYt, 0);
      assert.match(newer.wallets[1]!.error!, /资格快照不一致/);
      assert.equal(newer.position.expectedTotalCap, null);
      assert.equal(newer.settlement, null);
      assert.deepEqual(reads, ['main', 'other']);
      for (mode of ['unanchored', 'error']) {
        const pending = await feed.pollOnce();
        assert.equal(pending.wallets[0]!.interestIssue, mode === 'error' ? '回溯节点不可用' : '余额区块待核');
        assert.equal(pending.wallets[0]!.claimedYieldUsd, null);
        assert.equal(pending.settlement?.netCostUsd, null);
        assert.equal(JSON.stringify(pending).includes(W1_ADDR), false);
      }
      // 全网与账户同一整点，但迟了 26 分钟。保留测算，不污染退出历史和未来的变幅参考。
      mode = 'recover';
      const history = async () => (await feed.history('7d')).exitSamples?.map(p => p.at);
      const original = await history();
      assert.deepEqual(original, [clock]);
      clock = epoch + 86 * 60_000;
      const delayed = await feed.pollOnce();
      assert.notEqual(typeof capYtExitWindow(delayed), 'string');
      assert.equal(delayed.settlement?.confirmedCap, first.settlement?.confirmedCap);
      assert.ok(delayed.position.accruedCap > first.position.accruedCap);
      assert.deepEqual(await history(), original);
      mode = 'old';
      assert.equal((await feed.pollOnce()).settlement, null, '延迟时仍拒绝零仓钱包错期');
      mode = 'recover';
      asOf = new Date(epoch + 3_600_000).toISOString();
      await feed.pollOnce();
      assert.deepEqual(await history(), [first.generatedAt, clock]);
    } finally { feed.close(); }
  });
});

test('历史累计按本轮钱包合计资格入桶，冲突不沿用同桶旧值，RPC 失败可单独保留完整官方奖励', async () => {
  await withTempDir('tp-cap-yt-accrual-', async dir => {
    const { startMs, maturityMs } = CAP_YT_CAMPAIGN;
    let clock = startMs + 3_600_000;
    const asOf = new Date(startMs).toISOString();
    let amount = 10e6, rpcDown = false, empty = false;
    const clients: CapYtClients = {
      async fetchOnchainYt(addresses) {
        if (rpcDown) throw new Error('offline');
        return { endpointLabel: 'mock', totalSupply: 22e6, blockTimestamp: clock, balances: new Map(addresses.map(a => [a, 1e6])) };
      },
      async fetchCapCampaign() {
        return { startMs, maturityMs, asOf, capTotal: 15e6, ytTotal: 20e6, holders: 100, cumulativeCapAllocated: 2e6 };
      },
      async fetchCapAccount() {
        return { asOf, ytBalance: amount, ytTotal: 20e6, allocatedShare: amount / 20e6, cumulativeCapAllocated: 100_000 };
      },
      async fetchCapTimeseries() { return []; },
      async fetchPendleMarket() {
        return { ytPriceUsd: .04, ptPriceUsd: .96, syPriceUsd: 1, impliedApy: .12, underlyingApy: .04,
          liquidityUsd: 75e6, volume24hUsd: 1e6, totalTvlUsd: null };
      },
      async fetchCapPriceAndFunding() { return { capPriceUsd: .1, capPriceAt: clock, capPriceSource: 'mock', funding: [], errors: [] }; },
    };
    const feed = createCapYtFeed({ dir, clients, now: () => clock,
      readEvmWallets: async () => ({ imported: true, wallets: empty ? [] : [
        { id: W1_ID, name: 'A', label: '1a2b', address: W1_ADDR, unreadable: false },
        { id: W2_ID, name: 'B', label: '3c4d', address: W2_ADDR, unreadable: false },
      ] }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(clock).toISOString(), exchanges: [] }) });
    const latest = async () => (await feed.history('7d', undefined, { noFetch: true })).localSamples.at(-1)!;
    try {
      const valid = await feed.pollOnce();
      const first = await latest();
      assert.ok(first.myAccruedCap !== null && first.myAccruedCap > 200_000);
      assert.equal(first.myAccruedCap, valid.position.accruedCap);
      clock += 10_000; amount = 12e6;
      await feed.pollOnce();
      const conflict = await latest();
      assert.equal(conflict.at, first.at);
      assert.equal(conflict.myAccruedCap, null);
      assert.equal(conflict.myEffectiveYt, 2e6);
      clock += 300_000; amount = 10e6; rpcDown = true;
      const restored = await feed.pollOnce();
      const official = await latest();
      assert.equal(official.myEffectiveYt, null);
      assert.equal(restored.position.accruedCapComplete, true);
      assert.equal(official.myAccruedCap, restored.position.accruedCap);
      clock += 300_000; empty = true;
      await feed.pollOnce();
      assert.equal((await latest()).myAccruedCap, null, '空钱包列表没有可核累计');
    } finally { feed.close(); }
  });
});

test('openCapYt.capRewards：给资产账本的累计 $CAP 仅在最近一次 Cap 官方接口成功时提供，失败后不再外推', async () => {
  await withTempDir('tp-cap-yt-rewards-', async dir => {
    let clock = CAP_YT_CAMPAIGN.startMs + 86_400_000;
    let capDown = false;
    let accountDown = false;
    const clients: CapYtClients = {
      async fetchOnchainYt(addresses) { return { endpointLabel: 'mock-rpc', totalSupply: 18_000_000, balances: new Map(addresses.map(a => [a, 500_000])) }; },
      async fetchCapCampaign() {
        if (capDown) throw new Error('Cap API 503');
        return { asOf: new Date(clock).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 16_000_000, holders: 300, cumulativeCapAllocated: 1_500_000 };
      },
      async fetchCapAccount(addr) {
        if (accountDown && addr === W1_ADDR) throw new Error('账户暂不可用');
        return { asOf: new Date(clock).toISOString(), ytBalance: 500_000, ytTotal: 16_000_000, allocatedShare: 0.03125, cumulativeCapAllocated: 60_000 };
      },
      async fetchCapTimeseries() { return []; },
      async fetchPendleMarket() { return { ytPriceUsd: 0.044, ptPriceUsd: 0.956, syPriceUsd: 1, impliedApy: 0.125, underlyingApy: 0.07, liquidityUsd: 3_000_000, volume24hUsd: 400_000, totalTvlUsd: 16_000_000 }; },
      async fetchCapPriceAndFunding() { return { capPriceUsd: 0.04, capPriceSource: 'Gate', capPriceAt: clock, funding: [], errors: [] }; },
    };
    const manager = openCapYt(dir, {
      clients, now: () => clock, refreshCooldownMs: 0,
      readEvmWallets: async () => ({ imported: true, wallets: [
        { id: W1_ID, name: '主力钱包', label: '1a2b', address: W1_ADDR, unreadable: false },
        { id: W2_ID, name: '另一钱包', label: '3c4d', address: W2_ADDR, unreadable: false },
      ] }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(clock).toISOString(), exchanges: [] }),
    }, { log: () => {} });
    try {
      assert.equal(manager.capRewards(), null, '尚未读到 Cap 时不提供');
      await manager.views.refresh();
      clock += 60_000;
      const ok = manager.capRewards()!;
      assert.equal(ok.priceUsd, 0.04);
      assert.equal(ok.at, clock);
      assert.equal(ok.wallets[0]!.id, W1_ID);
      assert.ok(ok.wallets[0]!.accruedCap! > 60_000, '按当前时刻外推');
      accountDown = true;
      await manager.views.refresh();
      const partial = manager.views.view();
      assert.ok(partial.wallets[0]!.error);
      assert.equal(partial.wallets[0]!.accruedCap, 60_000);
      clock += 60_000;
      const later = manager.views.view();
      assert.equal(later.wallets[0]!.accruedCap, partial.wallets[0]!.accruedCap);
      assert.ok(later.wallets[1]!.accruedCap! > 60_000);
      assert.deepEqual(manager.capRewards()!.wallets.map(w => w.id), [W2_ID]);
      assert.equal(later.position.expectedTotalCap, null);
      clock += 180_000;
      assert.equal(manager.capRewards(), null);
      assert.equal(manager.views.view().position.liveAccrualCapPerDay, 0);
      accountDown = false;
      await manager.views.refresh();
      assert.deepEqual(manager.capRewards()!.wallets.map(w => w.id), [W1_ID, W2_ID]);
      assert.equal(manager.views.view().wallets[0]!.accruedCap, 60_000);
      capDown = true;
      clock += 60_000;
      await manager.views.refresh();
      assert.equal(manager.capRewards(), null, 'Cap 接口失败后不再把冻结持仓外推写入资产');
    } finally {
      manager.close();
    }
  });
});

test('capYtHttp 安全边界：GET 仅 portfolio 令牌脱敏可读（0 外网、无地址与原名泄露），告警与写入一律 403', async () => {
  assert.equal(readTokenAllows(new URL('http://127.0.0.1/api/cap-yt')), true);
  assert.equal(readTokenAllows(new URL('http://127.0.0.1/api/cap-yt/history?range=7d')), true);
  assert.equal(readTokenAllows(new URL('http://127.0.0.1/api/cap-yt/alerts')), false);

  await withTempDir('tp-cap-yt-http-', async dir => {
    const h = createHarness();
    bindAccounts(h.ex);
    const now = Date.UTC(2026, 10, 21, 0, 0, 0);
    let externalFetchCalls = 0;
    const feed = createCapYtFeed({
      dir,
      now: () => now,
      clients: {
        async fetchOnchainYt() { externalFetchCalls += 1; return { endpointLabel: 'mock', totalSupply: 15_000_000, balances: new Map([[W1_ADDR, 100_000]]) }; },
        async fetchCapCampaign() { externalFetchCalls += 1; return { asOf: new Date(now).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 200, cumulativeCapAllocated: 1_000_000 }; },
        async fetchCapAccount() { externalFetchCalls += 1; return { asOf: new Date(now).toISOString(), ytBalance: 100_000, ytTotal: 15_000_000, allocatedShare: 100_000 / 15_000_000, cumulativeCapAllocated: 12_000 }; },
        async fetchCapTimeseries() { externalFetchCalls += 1; return []; },
        async fetchPendleMarket() { externalFetchCalls += 1; return { ytPriceUsd: 0.044, ptPriceUsd: 0.956, syPriceUsd: 1, impliedApy: 0.12, underlyingApy: 0.07, liquidityUsd: 2_000_000, volume24hUsd: 200_000, totalTvlUsd: 15_000_000 }; },
        async fetchCapPriceAndFunding() { externalFetchCalls += 1; return { capPriceUsd: 0.04, capPriceSource: 'Gate', capPriceAt: now, funding: [], errors: [] }; },
      },
      readEvmWallets: async () => ({
        imported: true,
        wallets: [{ id: W1_ID, name: '钱包A', label: '1a2b', address: W1_ADDR, unreadable: false }],
      }),
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(now).toISOString(), exchanges: [] }),
    });
    await feed.refreshNow();

    const tokens = createReadTokens({ dir, now: () => now, log: () => {} });
    const server = createExecutorServer({
      executor: h.ex,
      accessToken: 'cap-yt-test-token',
      session: 'cap-yt-session-secret',
      readTokens: tokens,
      moduleHttp: registerModuleHttp([capYtHttp({
        view: opts => feed.view(opts),
        history: (range, sig, opts) => feed.history(range, sig, opts),
        refresh: sig => feed.refreshNow(sig),
        saveCostBasis: feed.saveCostBasis,
        saveManualHedge: input => feed.saveManualHedge(input),
        deleteManualHedge: id => feed.deleteManualHedge(id),
        alertsView: () => feed.alertsView(),
        saveAlerts: body => feed.saveAlerts(body),
        testAlert: () => feed.testAlert(),
      })]),
    });
    const { base } = await listenServer(server);
    try {
      const cookie = await loginCookie(base, 'cap-yt-test-token');
      const headers = { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' };

      // 未登录一律 401
      assert.equal((await fetch(base + '/api/cap-yt')).status, 401);

      // 仅 public 范围的只读令牌访问 GET /api/cap-yt* 拒绝 403 token_scope
      const pubGen = await fetch(base + '/api/read-token/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'pub-only', scopes: ['public'] }),
      });
      const { token: pubTok } = await pubGen.json() as { token: string };
      for (const path of ['/api/cap-yt', '/api/cap-yt/history?range=7d']) {
        const res = await fetch(base + path, { headers: { authorization: `Bearer ${pubTok}` } });
        assert.equal(res.status, 403, `public 令牌访问 ${path} 须 403`);
      }

      // portfolio 令牌访问 GET /api/cap-yt 与 history 返回脱敏投影 200（无 42 位地址、无钱包自定义名/原 UUID），告警与写路由仍 403
      const genRes = await fetch(base + '/api/read-token/generate', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'mcp', scopes: [...READ_SCOPES] }),
      });
      assert.equal(genRes.status, 200);
      const { token: readTok } = await genRes.json() as { token: string };
      const callsBeforeReadToken = externalFetchCalls;
      const roSnapRes = await fetch(base + '/api/cap-yt', { headers: { authorization: `Bearer ${readTok}` } });
      assert.equal(roSnapRes.status, 200);
      const roSnapText = await roSnapRes.text();
      assert.equal(ETH_ADDR_RE.test(roSnapText), false, '只读令牌响应不得包含 42 位地址');
      assert.equal(roSnapText.includes('钱包A'), false, '只读令牌响应不得包含钱包自定义名');
      assert.equal(roSnapText.includes(W1_ID), false, '只读令牌响应不得包含原始 walletId');
      assert.match(roSnapText, /acct-[0-9a-f]{8}/);
      // 冷缓存下调 GET /api/cap-yt/history（campaignTimeseries 从未拉取）也必须严格 noFetch=true（0 外网请求）
      const roHistRes = await fetch(base + '/api/cap-yt/history?range=30d', { headers: { authorization: `Bearer ${readTok}` } });
      assert.equal(roHistRes.status, 200);
      const roExit = await fetch(base + '/api/cap-yt/history?range=7d', { headers: { authorization: `Bearer ${readTok}` } });
      assert.equal(roExit.status, 200);
      assert.equal('exitSamples' in (await roExit.json() as object), false);
      assert.equal(externalFetchCalls, callsBeforeReadToken, '只读令牌访问 /api/cap-yt 与冷缓存 /api/cap-yt/history 须严格 0 外网请求');
      for (const [method, path, body] of [
        ['POST', '/api/cap-yt/refresh', {}],
        ['POST', '/api/cap-yt/cost-basis', { walletId: W1_ID, costUsd: 100 }],
        ['POST', '/api/cap-yt/hedges/save', { venue: 'Gate', qty: 10, entryPriceUsd: null, note: '' }],
        ['POST', '/api/cap-yt/hedges/delete', { id: 'x' }],
        ['GET', '/api/cap-yt/alerts', undefined],
        ['POST', '/api/cap-yt/alerts/config', { expectedRevision: 0, config: {} }],
        ['POST', '/api/cap-yt/alerts/test', {}],
      ] as const) {
        const res = await fetch(base + path, {
          method,
          headers: { authorization: `Bearer ${readTok}`, ...(body ? { 'content-type': 'application/json', 'x-pa-executor': '1' } : {}) },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        assert.equal(res.status, 403, `${method} ${path} 应拒绝只读令牌`);
      }

      // 网页会话正常读写
      const snapRes = await fetch(base + '/api/cap-yt', { headers: { cookie } });
      assert.equal(snapRes.status, 200);
      const snap = await snapRes.json() as { wallets: Array<{ walletId: string }>; contracts: unknown };
      assert.equal(snap.wallets[0]!.walletId, W1_ID);
      assert.equal(ETH_ADDR_RE.test(JSON.stringify({ ...snap, contracts: null })), false);

      // 非法/重复 range 被拒
      assert.equal((await fetch(base + '/api/cap-yt/history?range=99d', { headers: { cookie } })).status, 400);
      assert.equal((await fetch(base + '/api/cap-yt/history?range=7d&range=30d', { headers: { cookie } })).status, 400);
      assert.equal((await fetch(base + '/api/cap-yt/history?range=30d', { headers: { cookie } })).status, 200);

      // 成本保存与额外字段拦截
      assert.equal((await fetch(base + '/api/cap-yt/cost-basis', { method: 'POST', headers, body: JSON.stringify({ walletId: 'bad-id', costUsd: 100 }) })).status, 400);
      assert.equal((await fetch(base + '/api/cap-yt/cost-basis', { method: 'POST', headers, body: JSON.stringify({ walletId: W1_ID, costUsd: 100, extra: 1 }) })).status, 400);
      const costOk = await fetch(base + '/api/cap-yt/cost-basis', { method: 'POST', headers, body: JSON.stringify({ walletId: W1_ID, costUsd: 4_500 }) });
      assert.equal(costOk.status, 200);
      assert.equal((await costOk.json() as { position: { totalCostUsd: number } }).position.totalCostUsd, 4_500);
      const saveBasis = (body: object) => fetch(base + '/api/cap-yt/cost-basis', {
        method: 'POST', headers, body: JSON.stringify({ walletId: W1_ID, ...body }),
      });
      for (const value of [-1, '5', {}, 1e9 + 1]) assert.equal((await saveBasis({ claimedYieldOverrideUsd: value })).status, 400);
      assert.equal((await saveBasis({})).status, 400);
      assert.equal((await saveBasis({ claimedYieldOverrideUsd: 500 })).status, 200);
      const saved = await (await saveBasis({ costUsd: 4_800 })).json() as ReturnType<typeof feed.view>;
      assert.equal(saved.wallets[0]!.claimedYieldUsd, 500);
      assert.equal(saved.settlement?.netCostUsd, 4_300);
      const cleared = await (await saveBasis({ claimedYieldOverrideUsd: null })).json() as ReturnType<typeof feed.view>;
      assert.equal(cleared.wallets[0]!.claimedYieldUsd, null);
      assert.equal(cleared.settlement?.netCostUsd, null);

      // 手动对冲含 42 位地址或四舍五入后归零的极小正数均被拒（P2-6）
      const badHedge = await fetch(base + '/api/cap-yt/hedges/save', {
        method: 'POST',
        headers,
        body: JSON.stringify({ venue: 'Gate', qty: 1000, entryPriceUsd: 0.04, note: `钱包 ${W1_ADDR}` }),
      });
      assert.equal(badHedge.status, 400);
      assert.equal((await fetch(base + '/api/cap-yt/hedges/save', {
        method: 'POST',
        headers,
        body: JSON.stringify({ venue: 'Gate', qty: 0.00001, entryPriceUsd: 0.04, note: 'tiny qty' }),
      })).status, 400);
      assert.equal((await fetch(base + '/api/cap-yt/hedges/save', {
        method: 'POST',
        headers,
        body: JSON.stringify({ venue: 'Gate', qty: 100, entryPriceUsd: 0.0000001, note: 'tiny price' }),
      })).status, 400);

      // 正常增删手动对冲
      const saveHedge = await fetch(base + '/api/cap-yt/hedges/save', {
        method: 'POST',
        headers,
        body: JSON.stringify({ venue: 'Gate', qty: 10_000, entryPriceUsd: 0.042, note: '主对冲' }),
      });
      assert.equal(saveHedge.status, 200);
      const savedSnap = await saveHedge.json() as { hedge: { positions: Array<{ id: string }> } };
      const hid = savedSnap.hedge.positions[0]!.id;
      const delHedge = await fetch(base + '/api/cap-yt/hedges/delete', {
        method: 'POST',
        headers,
        body: JSON.stringify({ id: hid }),
      });
      assert.equal(delHedge.status, 200);
      assert.equal((await delHedge.json() as { hedge: { manualShortCap: number } }).hedge.manualShortCap, 0);
    } finally {
      await closeServer(server);
      feed.close();
      h.dispose();
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  });
});

test('P1-3 / P2-5：单客户端中止不毒化共享轮询、并发 history 失败均降级、资产库瞬时失败保留旧钱包', async () => {
  await withTempDir('tp-cap-yt-resilience-', async dir => {
    let clock = Date.UTC(2026, 10, 22, 0, 0, 0);
    let failWallets = false;
    let releaseSlowRpc: (() => void) | null = null;
    let resolveSlowStarted!: () => void;
    const slowStarted = new Promise<void>(r => { resolveSlowStarted = r; });
    let pollCount = 0;

    let failTs = false;
    let releaseTs: (() => void) | null = null;
    let resolveTsStarted!: () => void;
    const tsStarted = new Promise<void>(r => { resolveTsStarted = r; });

    const feed = createCapYtFeed({
      dir,
      now: () => clock,
      clients: {
        async fetchOnchainYt(addresses) {
          pollCount++;
          if (pollCount === 2) {
            resolveSlowStarted();
            await new Promise<void>(r => { releaseSlowRpc = r; });
          }
          return { endpointLabel: 'mock', totalSupply: 18_000_000, balances: new Map(addresses.map(a => [a, 300_000])) };
        },
        async fetchCapCampaign() {
          return { asOf: new Date(clock).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 16_000_000, holders: 300, cumulativeCapAllocated: 1_500_000 };
        },
        async fetchCapAccount() {
          return { asOf: new Date(clock).toISOString(), ytBalance: 300_000, ytTotal: 16_000_000, allocatedShare: 0.01875, cumulativeCapAllocated: 45_000 };
        },
        async fetchCapTimeseries() {
          if (failTs) {
            resolveTsStarted();
            await new Promise<void>(r => { releaseTs = r; });
            throw new Error('upstream 503');
          }
          return [];
        },
        async fetchPendleMarket() {
          return { ytPriceUsd: 0.044, ptPriceUsd: 0.956, syPriceUsd: 1, impliedApy: 0.125, underlyingApy: 0.07, liquidityUsd: 3_000_000, volume24hUsd: 400_000, totalTvlUsd: 16_000_000 };
        },
        async fetchCapPriceAndFunding() {
          return { capPriceUsd: 0.04, capPriceSource: 'Gate', capPriceAt: clock, funding: [], errors: [] };
        },
      },
      readEvmWallets: async () => {
        if (failWallets) throw new Error('SQLITE_BUSY');
        return { imported: true, wallets: [{ id: W1_ID, name: '主力钱包', label: '1a2b', address: W1_ADDR, unreadable: false }] };
      },
      readAssetPositions: async () => ({ schemaVersion: 1, generatedAt: new Date(clock).toISOString(), exchanges: [] }),
    });
    try {
      // 第 1 次正常轮询建立基线
      await feed.pollOnce();
      assert.equal(feed.view().assetStatus.imported, true);
      assert.equal(feed.view().wallets.length, 1);

      // P1-3：第 2 次手动刷新被单客户端中止，不得毒化共享轮询，也不得把源标红或锁死冷却
      const clientAbort = new AbortController();
      const abortedRefresh = feed.refreshNow(clientAbort.signal);
      await slowStarted;
      clientAbort.abort();
      await assert.rejects(abortedRefresh);
      // 放行后台共享轮询，校验健康态仍全绿且 10s 冷却未被提前写死
      releaseSlowRpc!();
      await new Promise(r => setTimeout(r, 20));
      assert.equal(feed.view().sources.rpc.ok, true);
      assert.equal(feed.view().sources.cap.ok, true);

      // P1-3：并发两个 history('all') 请求在共享拉取失败时均降级返回空序列而不抛出 500
      failTs = true;
      const h1 = feed.history('all');
      const h2 = feed.history('all');
      await tsStarted;
      releaseTs!();
      const [res1, res2] = await Promise.all([h1, h2]);
      assert.deepEqual(res1.campaignPoints, []);
      assert.deepEqual(res2.campaignPoints, []);

      // P2-5：readEvmWallets() 瞬时 SQLITE_BUSY 保留上轮 assetImported 与 wallets
      failWallets = true;
      clock += 20_000;
      const degradedSnap = await feed.pollOnce();
      assert.equal(degradedSnap.sources.asset.ok, false);
      assert.equal(degradedSnap.assetStatus.imported, true);
      assert.equal(degradedSnap.wallets.length, 1);
      assert.equal(degradedSnap.position.totalEffectiveYt, 300_000);
    } finally {
      feed.close();
    }
  });
});

test('P1-4：平台永续行情陈旧/缺费率周期/股票类时回退公开接口且不猜测 8h 周期', async () => {
  const now = Date.UTC(2026, 10, 23, 0, 0, 0);
  const fetchedUrls: string[] = [];
  const clients = createCapYtClients({
    now: () => now,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('llama.fi')) return new Response(JSON.stringify({ coins: {} }), { status: 200 });
      if (url.includes('gateio.ws') && url.includes('tickers')) {
        return new Response(JSON.stringify([{ mark_price: '0.0395', funding_rate: '-0.0001', total_size: '1000' }]), { status: 200 });
      }
      if (url.includes('gateio.ws') && url.includes('contracts')) {
        return new Response(JSON.stringify({ funding_interval: 14400, quanto_multiplier: '10' }), { status: 200 });
      }
      if (url.includes('zklighter') && url.includes('funding-rates')) {
        return new Response(JSON.stringify({ funding_rates: [{ exchange: 'lighter', symbol: 'CAP', rate: -0.0002 }] }), { status: 200 });
      }
      if (url.includes('zklighter') && url.includes('orderBookDetails')) {
        return new Response(JSON.stringify({ order_book_details: [{ symbol: 'CAP', last_trade_price: '0.0394', open_interest: '10000' }] }), { status: 200 });
      }
      if (url.includes('variational.io')) {
        return new Response(JSON.stringify({ listings: [{ ticker: 'CAP', mark_price: '0.0393', funding_rate: '0.05', funding_interval_s: 28800 }] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
  });

  const res = await clients.fetchCapPriceAndFunding([
    // 陈旧 10 分钟的 Gate 平台报价应被丢弃，触发公开 Gate 回退
    { exchange: 'gate', symbol: 'CAP_USDT', base: 'CAP', bid: 0.09, ask: 0.09, mark: 0.09, last: 0.09, markAt: now - 600_000, fundingAt: now - 600_000, fundingRate: 0.01, fundingIntervalHours: 4, receivedAt: now - 600_000 },
    // 股票类 CAP 应被忽略
    { exchange: 'binance', symbol: 'CAP', base: 'CAP', assetClass: 'equity', bid: 99, ask: 99, mark: 99, last: 99, fundingRate: 0, fundingIntervalHours: 8, receivedAt: now },
    // 缺 fundingIntervalHours 的新鲜平台报价：不得猜 8h，年化应为 null
    { exchange: 'hyperliquid', symbol: 'CAP', base: 'CAP', bid: 0.0396, ask: 0.0396, mark: 0.0396, last: 0.0396, markAt: now - 5_000, fundingAt: now - 5_000, fundingRate: 0.0001, fundingIntervalHours: null, receivedAt: now - 5_000 },
  ]);

  // 陈旧 Gate 被丢弃并成功回退公开 Gate（0.0395，4h 周期）
  const gate = res.funding.find(f => f.venue === 'Gate');
  assert.ok(gate);
  assert.equal(gate.markPriceUsd, 0.0395);
  assert.equal(gate.intervalHours, 4);
  assert.equal(gate.source, 'public');

  // 股票类 Binance 未入选
  assert.equal(res.funding.some(f => f.venue === 'Binance'), false);

  // 缺周期 Hyperliquid 保留新鲜价，但 intervalHours 与 fundingAnnualizedPct 保持 null（绝不猜 8h）
  const hl = res.funding.find(f => f.venue === 'Hyperliquid');
  assert.ok(hl);
  assert.equal(hl.markPriceUsd, 0.0396);
  assert.equal(hl.intervalHours, null);
  assert.equal(hl.fundingAnnualizedPct, null);
  assert.ok(fetchedUrls.some(u => u.includes('gateio.ws')));
});

test('多所平台行情齐全时并发补拉 8 家单边未平仓量、缓存 Gate 合约规格且不覆盖平台价格费率', async () => {
  let clock = Date.UTC(2026, 11, 16, 2, 0, 0);
  const fetchedUrls: string[] = [];
  const clients = createCapYtClients({
    now: () => clock,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('llama.fi')) return new Response(JSON.stringify({ coins: {} }), { status: 200 });
      if (url.includes('fapi.binance.com/fapi/v1/openInterest')) {
        return new Response(JSON.stringify({ symbol: 'CAPUSDT', openInterest: '280000000' }), { status: 200 });
      }
      if (url.includes('api.bybit.com/v5/market/tickers')) {
        return new Response(JSON.stringify({
          retCode: 0,
          result: {
            list: [{
              symbol: 'CAPUSDT',
              markPrice: '0.12691',
              openInterest: '87068020',
              openInterestValue: '11249188.18',
              singleOpenInterest: '43534010',
              singleOpenInterestValue: '5624594.09',
            }],
          },
        }), { status: 200 });
      }
      if (url.includes('okx.com/api/v5/public/open-interest')) {
        return new Response(JSON.stringify({
          code: '0',
          data: [{ instId: 'CAP-USDT-SWAP', oiCcy: '47736200', oiUsd: '6176586.92' }],
        }), { status: 200 });
      }
      if (url.includes('api.bitget.com/api/v2/mix/market/open-interest')) {
        return new Response(JSON.stringify({
          code: '00000',
          data: { openInterestList: [{ symbol: 'CAPUSDT', size: '22000000' }] },
        }), { status: 200 });
      }
      if (url.includes('fapi.asterdex.com/fapi/v1/openInterest')) {
        return new Response(JSON.stringify({ symbol: 'CAPUSDT', openInterest: '870000' }), { status: 200 });
      }
      if (url.includes('gateio.ws') && url.includes('tickers')) {
        return new Response(JSON.stringify([{ contract: 'CAP_USDT', mark_price: '0.12000', total_size: '200000' }]), { status: 200 });
      }
      if (url.includes('gateio.ws') && url.includes('contracts')) {
        return new Response(JSON.stringify({ funding_interval: 14400, quanto_multiplier: '10' }), { status: 200 });
      }
      if (url.includes('zklighter') && url.includes('orderBookDetails')) {
        return new Response(JSON.stringify({
          order_book_details: [
            { symbol: 'CAP', market_type: 'spot', last_trade_price: '0.12659', open_interest: '999999999' },
            { symbol: 'CAP', market_type: 'perp', last_trade_price: '0.12659', open_interest: '5000000' },
          ],
        }), { status: 200 });
      }
      if (url.includes('variational.io')) {
        return new Response(JSON.stringify({
          listings: [{
            ticker: 'CAP',
            mark_price: '0.12748',
            funding_rate: '0.1095',
            funding_interval_s: 14400,
            open_interest: { long_open_interest: '45000', short_open_interest: '49100' },
          }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
  });

  const makeQuotes = (at: number) => [
    { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', bid: 0.12689, ask: 0.12691, mark: 0.1269, last: 0.1269, markAt: at, fundingAt: at, fundingRate: 0.000359, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', bid: 0.1269, ask: 0.12692, mark: 0.12691, last: 0.12691, markAt: at, fundingAt: at, fundingRate: 0.00005, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'okx', symbol: 'CAP-USDT-SWAP', base: 'CAP', bid: 0.12688, ask: 0.1269, mark: 0.12689, last: 0.12689, markAt: at, fundingAt: at, fundingRate: 0.000314, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'gate', symbol: 'CAP_USDT', base: 'CAP', bid: 0.12686, ask: 0.12688, mark: 0.12687, last: 0.12687, markAt: at, fundingAt: at, fundingRate: 0.000116, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'lighter', symbol: 'CAP', base: 'CAP', bid: 0.12658, ask: 0.1266, mark: 0.12659, last: 0.12659, markAt: at, fundingAt: at, fundingRate: 0.000012, fundingIntervalHours: 1, receivedAt: at },
    { exchange: 'variational', symbol: 'CAP', base: 'CAP', bid: 0.12747, ask: 0.12749, mark: 0.12748, last: 0.12748, markAt: at, fundingAt: at, fundingRate: 0.00005, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'bitget', symbol: 'CAPUSDT', base: 'CAP', bid: 0.12679, ask: 0.12681, mark: 0.1268, last: 0.1268, markAt: at, fundingAt: at, fundingRate: 0.000076, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'aster', symbol: 'CAPUSDT', base: 'CAP', bid: 0.12704, ask: 0.12706, mark: 0.12705, last: 0.12705, markAt: at, fundingAt: at, fundingRate: 0.000361, fundingIntervalHours: 4, receivedAt: at },
  ];

  const res = await clients.fetchCapPriceAndFunding(makeQuotes(clock - 1_000));
  assert.deepEqual(res.errors, []);
  const byVenue = new Map(res.funding.map(v => [v.venue, v]));
  assert.equal(byVenue.size, 8);
  assert.equal(byVenue.get('Binance')?.openInterestUsd, 35_532_000);
  assert.equal(byVenue.get('Bybit')?.openInterestUsd, 5_624_594.09);
  assert.equal(byVenue.get('OKX')?.openInterestUsd, 6_176_586.92);
  assert.equal(byVenue.get('Gate')?.openInterestUsd, 253_740);
  assert.equal(byVenue.get('Gate')?.markPriceUsd, 0.12687);
  assert.equal(byVenue.get('Lighter')?.openInterestUsd, 632_950);
  assert.equal(byVenue.get('Lighter')?.intervalHours, 1);
  assert.equal(byVenue.get('Variational')?.openInterestUsd, 94_100);
  assert.equal(byVenue.get('Bitget')?.openInterestUsd, 2_789_600);
  assert.equal(byVenue.get('Aster')?.openInterestUsd, 110_533.5);
  for (const row of byVenue.values()) {
    assert.equal(row.source, 'platform');
  }
  // 平台 Lighter 完整时只补拉 orderBookDetails，不额外请求 funding-rates
  assert.equal(fetchedUrls.some(u => u.includes('zklighter') && u.includes('funding-rates')), false);
  assert.equal(fetchedUrls.filter(u => u.includes('gateio.ws') && u.includes('contracts')).length, 1);

  // 30 秒后再轮询：复用 Gate 合约规格缓存，不再请求 contracts/CAP_USDT
  clock += 30_000;
  const res2 = await clients.fetchCapPriceAndFunding(makeQuotes(clock - 1_000));
  assert.equal(res2.funding.find(v => v.venue === 'Gate')?.openInterestUsd, 253_740);
  assert.equal(fetchedUrls.filter(u => u.includes('gateio.ws') && u.includes('contracts')).length, 1);
});

test('OI 口径回退与边界：Bybit 双边折半、OKX oiCcy 回退、Gate 缺乘数不猜 1、非目标合约跳过', async () => {
  const clock = Date.UTC(2026, 11, 16, 3, 0, 0);
  const fetchedUrls: string[] = [];
  const clients = createCapYtClients({
    now: () => clock,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.includes('llama.fi')) return new Response(JSON.stringify({ coins: {} }), { status: 200 });
      if (url.includes('api.bybit.com/v5/market/tickers')) {
        return new Response(JSON.stringify({
          retCode: 0,
          result: { list: [{ symbol: 'CAPUSDT', openInterestValue: '10000000' }] },
        }), { status: 200 });
      }
      if (url.includes('okx.com/api/v5/public/open-interest')) {
        return new Response(JSON.stringify({
          code: '0',
          data: [{ instId: 'CAP-USDT-SWAP', oiCcy: '10000000' }],
        }), { status: 200 });
      }
      if (url.includes('gateio.ws') && url.includes('tickers')) {
        return new Response(JSON.stringify([{ contract: 'CAP_USDT', mark_price: '0.125', total_size: '200000' }]), { status: 200 });
      }
      if (url.includes('gateio.ws') && url.includes('contracts')) {
        return new Response('err', { status: 500 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
  });

  const res = await clients.fetchCapPriceAndFunding([
    { exchange: 'binance', symbol: 'CAP', base: 'CAP', assetClass: 'equity', bid: 99, ask: 99, mark: 99, last: 99, markAt: clock, fundingAt: clock, fundingRate: 0, fundingIntervalHours: 8, receivedAt: clock },
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', bid: 0.125, ask: 0.125, mark: 0.125, last: 0.125, markAt: clock, fundingAt: clock, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: clock },
    { exchange: 'okx', symbol: 'CAP-USDT-SWAP', base: 'CAP', bid: 0.125, ask: 0.125, mark: 0.125, last: 0.125, markAt: clock, fundingAt: clock, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: clock },
    { exchange: 'gate', symbol: 'CAP_USDT', base: 'CAP', bid: 0.125, ask: 0.125, mark: 0.125, last: 0.125, markAt: clock, fundingAt: clock, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: clock },
    // 非 USDT/USDC 计价（CAP-USD）与标记价陈旧（仅费率新鲜）均应跳过 OI 请求
    { exchange: 'bitget', symbol: 'CAP-USD', base: 'CAP', bid: 0.125, ask: 0.125, mark: 0.125, last: 0.125, markAt: clock, fundingAt: clock, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: clock },
    { exchange: 'aster', symbol: 'CAPUSDT', base: 'CAP', bid: 0.125, ask: 0.125, mark: 0.125, last: 0.125, markAt: clock - 300_000, fundingAt: clock, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: clock },
  ]);

  const byVenue = new Map(res.funding.map(v => [v.venue, v]));
  assert.equal(byVenue.has('Binance'), false);
  assert.equal(byVenue.get('Bybit')?.openInterestUsd, 5_000_000);
  assert.equal(byVenue.get('OKX')?.openInterestUsd, 1_250_000);
  assert.equal(byVenue.get('Gate')?.openInterestUsd, null);
  assert.equal(byVenue.get('Bitget')?.openInterestUsd, null);
  assert.equal(byVenue.get('Aster')?.openInterestUsd, null);
  assert.equal(fetchedUrls.some(u => u.includes('fapi.binance.com')), false);
  assert.equal(fetchedUrls.some(u => u.includes('api.bitget.com')), false);
  assert.equal(fetchedUrls.some(u => u.includes('fapi.asterdex.com')), false);
});

test('OI 单所故障隔离、按状态码冷却（451/429/50011/500）且父信号取消不误冷却', async () => {
  let clock = Date.UTC(2026, 11, 16, 4, 0, 0);
  const calls = { binance: 0, bybit: 0, okx: 0, bitget: 0, aster: 0 };
  let recover = false;
  const clients = createCapYtClients({
    now: () => clock,
    fetchImpl: (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('llama.fi')) return new Response(JSON.stringify({ coins: {} }), { status: 200 });
      if (url.includes('fapi.binance.com')) {
        calls.binance += 1;
        return recover
          ? new Response(JSON.stringify({ symbol: 'CAPUSDT', openInterest: '1000000' }), { status: 200 })
          : new Response('geo blocked', { status: 451 });
      }
      if (url.includes('api.bybit.com')) {
        calls.bybit += 1;
        return recover
          ? new Response(JSON.stringify({ retCode: 0, result: { list: [{ symbol: 'CAPUSDT', singleOpenInterestValue: '500000' }] } }), { status: 200 })
          : new Response('rate limit', { status: 429, headers: { 'retry-after': '90' } });
      }
      if (url.includes('okx.com')) {
        calls.okx += 1;
        return recover
          ? new Response(JSON.stringify({ code: '0', data: [{ instId: 'CAP-USDT-SWAP', oiUsd: '600000' }] }), { status: 200 })
          : new Response(JSON.stringify({ code: '50011', data: [] }), { status: 200 });
      }
      if (url.includes('api.bitget.com')) {
        calls.bitget += 1;
        return recover
          ? new Response(JSON.stringify({ code: '00000', data: { openInterestList: [{ symbol: 'CAPUSDT', size: '2000000' }] } }), { status: 200 })
          : new Response('upstream error', { status: 500 });
      }
      if (url.includes('fapi.asterdex.com')) {
        calls.aster += 1;
        if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        return new Response(JSON.stringify({ symbol: 'CAPUSDT', openInterest: '100000' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
  });

  const makeQuotes = (at: number) => [
    { exchange: 'binance', symbol: 'CAPUSDT', base: 'CAP', bid: 0.1, ask: 0.1, mark: 0.1, last: 0.1, markAt: at, fundingAt: at, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'bybit', symbol: 'CAPUSDT', base: 'CAP', bid: 0.1, ask: 0.1, mark: 0.1, last: 0.1, markAt: at, fundingAt: at, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'okx', symbol: 'CAP-USDT-SWAP', base: 'CAP', bid: 0.1, ask: 0.1, mark: 0.1, last: 0.1, markAt: at, fundingAt: at, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'bitget', symbol: 'CAPUSDT', base: 'CAP', bid: 0.1, ask: 0.1, mark: 0.1, last: 0.1, markAt: at, fundingAt: at, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'aster', symbol: 'CAPUSDT', base: 'CAP', bid: 0.1, ask: 0.1, mark: 0.1, last: 0.1, markAt: at, fundingAt: at, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'gate', symbol: 'CAP_USDT', base: 'CAP', bid: 0.1, ask: 0.1, mark: 0.1, last: 0.1, markAt: at, fundingAt: at, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: at },
    { exchange: 'lighter', symbol: 'CAP', base: 'CAP', bid: 0.1, ask: 0.1, mark: 0.1, last: 0.1, markAt: at, fundingAt: at, fundingRate: 0.0001, fundingIntervalHours: 1, receivedAt: at },
    { exchange: 'variational', symbol: 'CAP', base: 'CAP', bid: 0.1, ask: 0.1, mark: 0.1, last: 0.1, markAt: at, fundingAt: at, fundingRate: 0.0001, fundingIntervalHours: 4, receivedAt: at },
  ];

  // 第 1 轮：4 家失败 + Aster 正常；价格仍健康且不污染 errors
  const r1 = await clients.fetchCapPriceAndFunding(makeQuotes(clock));
  assert.equal(r1.capPriceUsd, 0.1);
  assert.deepEqual(r1.errors, []);
  assert.equal(r1.funding.find(v => v.venue === 'Binance')?.openInterestUsd, null);
  assert.equal(r1.funding.find(v => v.venue === 'Bybit')?.openInterestUsd, null);
  assert.equal(r1.funding.find(v => v.venue === 'OKX')?.openInterestUsd, null);
  assert.equal(r1.funding.find(v => v.venue === 'Bitget')?.openInterestUsd, null);
  assert.equal(r1.funding.find(v => v.venue === 'Aster')?.openInterestUsd, 10_000);
  assert.deepEqual(calls, { binance: 1, bybit: 1, okx: 1, bitget: 1, aster: 1 });

  // 父信号提前取消时触发的 AbortError 不得把 Aster 拉进冷却
  const aborted = new AbortController();
  aborted.abort();
  await clients.fetchCapPriceAndFunding(makeQuotes(clock), aborted.signal);

  // +31s：Bitget (30s 冷却) 与未被误冷却的 Aster 都应重新请求；OKX(60s)/Bybit(90s)/Binance(15m) 仍在冷却
  recover = true;
  clock += 31_000;
  const r2 = await clients.fetchCapPriceAndFunding(makeQuotes(clock));
  assert.equal(r2.funding.find(v => v.venue === 'Bitget')?.openInterestUsd, 200_000);
  assert.equal(r2.funding.find(v => v.venue === 'Aster')?.openInterestUsd, 10_000);
  assert.equal(r2.funding.find(v => v.venue === 'OKX')?.openInterestUsd, null);
  assert.equal(r2.funding.find(v => v.venue === 'Bybit')?.openInterestUsd, null);
  assert.equal(r2.funding.find(v => v.venue === 'Binance')?.openInterestUsd, null);
  assert.equal(calls.okx, 1);
  assert.equal(calls.bybit, 1);
  assert.equal(calls.binance, 1);

  // +61s（累计 +92s）：OKX 与 Bybit 过冷却恢复，Binance 仍在 15 分钟冷却
  clock += 61_000;
  const r3 = await clients.fetchCapPriceAndFunding(makeQuotes(clock));
  assert.equal(r3.funding.find(v => v.venue === 'OKX')?.openInterestUsd, 600_000);
  assert.equal(r3.funding.find(v => v.venue === 'Bybit')?.openInterestUsd, 500_000);
  assert.equal(r3.funding.find(v => v.venue === 'Binance')?.openInterestUsd, null);
  assert.equal(calls.binance, 1);

  // 累计超过 15 分钟：Binance 过冷却恢复
  clock += 14 * 60_000;
  const r4 = await clients.fetchCapPriceAndFunding(makeQuotes(clock));
  assert.equal(r4.funding.find(v => v.venue === 'Binance')?.openInterestUsd, 100_000);
  assert.equal(calls.binance, 2);
});

test('慢 OI 应答后按原时间选取有效的 CAP 价格，保留同轮新鲜费率', async () => {
  const at = CAP_YT_CAMPAIGN.startMs;
  let clock = at;
  const clients = createCapYtClients({
    now: () => clock,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('binance.com/fapi/v1/openInterest')) {
        clock += 5000;
        return Response.json({ symbol: 'CAPUSDT', openInterest: '1000' });
      }
      if (url.includes('llama.fi')) return Response.json({ coins: {
        'ethereum:0x99991c6aabba5a096f24f250b73580f5179b9999': { price: 0.25, timestamp: at / 1000 - 178 },
      } });
      return Response.json({});
    }) as typeof fetch,
  });
  const first = {
    exchange: 'binance', base: 'CAP', symbol: 'CAPUSDT', mark: 0.1, markAt: at - 178_000,
    bid: null, ask: null, last: null, fundingAt: at, fundingRate: 0.0003, fundingIntervalHours: 4, receivedAt: at,
  };
  const result = await clients.fetchCapPriceAndFunding([first, { ...first, exchange: 'bybit', mark: 0.11, markAt: at }]);
  assert.equal(clock, at + 5000);
  assert.equal(result.capPriceUsd, 0.11);
  assert.equal(result.capPriceAt, at);
  assert.match(result.capPriceSource ?? '', /Bybit/);
  const binance = result.funding.find(row => row.venue === 'Binance');
  assert.equal(binance?.markPriceUsd, null);
  assert.equal(binance?.fundingRatePeriod, 0.0003);
  assert.equal(binance?.openInterestUsd, null, '缺少本所报价不能使用 Bybit 的价格');
  clock = at;
  const expired = await clients.fetchCapPriceAndFunding([first]);
  assert.equal(expired.capPriceUsd, null);
  assert.equal(expired.capPriceAt, null);
});

test('慢 OI 返回后同所可回退到新鲜盘口、最新成交或已读到的公开字段', async () => {
  const at = CAP_YT_CAMPAIGN.startMs;
  const platform = {
    exchange: 'binance', base: 'CAP', symbol: 'CAPUSDT', mark: 0.10, markAt: at - 178_000,
    bid: null, ask: null, last: null, fundingAt: at, fundingRate: 0.0003, fundingIntervalHours: 4, receivedAt: at,
  };
  const load = async (quote: CapPerpetualQuoteInput) => {
    let clock = at;
    return createCapYtClients({
      now: () => clock,
      fetchImpl: (async (input: string | URL) => {
        const url = String(input);
        if (url.includes('openInterest') || url.includes('tickers')) clock = at + 5000;
        if (url.includes('binance.com/fapi/v1/openInterest')) return Response.json({ symbol: 'CAPUSDT', openInterest: '1000' });
        if (quote.exchange === 'gate' && url.includes('tickers')) return Response.json([{ mark_price: '0.12', funding_rate: '0.0004' }]);
        return Response.json({});
      }) as typeof fetch,
    }).fetchCapPriceAndFunding([quote]);
  };
  const book = await load({ ...platform, bid: 0.108, ask: 0.112, bidAskAt: at });
  assert.equal(book.capPriceUsd, 0.11);
  assert.equal(book.capPriceAt, at);
  assert.equal(book.funding[0]?.openInterestUsd, 110);
  const last = await load({ ...platform, last: 0.115, lastAt: at });
  assert.equal(last.capPriceUsd, 0.115);
  assert.equal(last.funding[0]?.openInterestUsd, 115);
  const gate = { ...platform, exchange: 'gate', symbol: 'CAP_USDT' };
  const price = await load({ ...gate, fundingRate: null });
  assert.equal(price.capPriceUsd, 0.12);
  assert.equal(price.funding[0]?.source, 'public');
  const rate = await load({ ...gate, mark: null, fundingAt: at - 298_000 });
  assert.equal(rate.funding[0]?.fundingRatePeriod, 0.0004);
  assert.equal(rate.funding[0]?.fundingAt, at);
});

test('CAP 单边 OI 使用同合约最后选定的报价，保留直接美元值、零值和公开回退口径', async () => {
  const at = CAP_YT_CAMPAIGN.startMs;
  let clock = at, single: string | undefined;
  const clients = createCapYtClients({
    now: () => clock,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('binance.com/fapi/v1/openInterest')) {
        clock = at + 5000;
        return Response.json({ symbol: 'CAPUSDT', openInterest: '1000' });
      }
      if (url.includes('okx.com/')) return Response.json({ code: '0', data: [{ instId: 'CAP-USDT-SWAP', oiCcy: '30', oiUsd: '600000' }] });
      if (url.includes('bybit.com/')) return Response.json({ retCode: 0, result: { list: [{
        symbol: 'CAPUSDT', openInterest: '2000', singleOpenInterestValue: single,
      }] } });
      if (url.includes('gateio.ws') && url.includes('tickers')) return Response.json([{ mark_price: '0.2', total_size: '100', funding_rate: '0.0004' }]);
      if (url.includes('contracts')) return Response.json({ quanto_multiplier: '10' });
      if (url.includes('orderBookDetails')) return Response.json({ order_book_details: [{ symbol: 'CAP', market_type: 'perp', mark_price: '0.2', open_interest: '1000' }] });
      return Response.json({});
    }) as typeof fetch,
  });
  const quote = {
    base: 'CAP', symbol: 'CAPUSDT', mark: 0.10, markAt: at - 178_000,
    bid: 0.108, ask: 0.112, bidAskAt: at, last: null, fundingAt: at, fundingRate: 0.0003, fundingIntervalHours: 4, receivedAt: at,
  };
  const response = await clients.fetchCapPriceAndFunding([
    { ...quote, exchange: 'binance' }, { ...quote, exchange: 'bybit' },
    { ...quote, exchange: 'okx', symbol: 'CAP-USDT-SWAP', bid: null, ask: null },
    { ...quote, exchange: 'gate', symbol: 'CAP_USDT', fundingRate: null },
    { ...quote, exchange: 'lighter', symbol: 'CAP', fundingRate: null },
  ]);
  const rows = new Map(response.funding.map(v => [v.venue, v]));
  for (const name of ['Binance', 'Gate', 'Lighter', 'Bybit']) {
    assert.equal(rows.get(name)?.markPriceUsd, 0.11, name);
    assert.equal(rows.get(name)?.openInterestUsd, 110, name);
  }
  assert.equal(rows.get('OKX')?.markPriceUsd, null);
  assert.equal(rows.get('OKX')?.openInterestUsd, 600_000);
  single = '0';
  const other = await clients.fetchCapPriceAndFunding([
    { ...quote, exchange: 'gate', symbol: 'CAP_USDC', fundingRate: null },
    { ...quote, exchange: 'bybit' },
  ]);
  assert.equal(other.funding.find(v => v.venue === 'Gate')?.openInterestUsd, null);
  assert.equal(other.funding.find(v => v.venue === 'Bybit')?.openInterestUsd, 0);
});

test('CAP 价格和资金费按各自字段时间回退，行情接收与另一字段更新不能续期', async () => {
  const now = CAP_YT_CAMPAIGN.startMs;
  let gate: Record<string, string> = {};
  let llamaAt = now / 1000 - 600;
  const clients = createCapYtClients({
    now: () => now,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('tickers')) return Response.json([gate]);
      if (url.includes('llama.fi')) return Response.json({ coins: {
        'ethereum:0x99991c6aabba5a096f24f250b73580f5179b9999': { price: 0.25, timestamp: llamaAt },
      } });
      return Response.json({});
    }) as typeof fetch,
  });
  const quote = {
    exchange: 'gate', base: 'CAP', symbol: 'CAP_USDT', mark: 0.11, bid: null, ask: null, last: null,
    fundingAt: now - 2000, fundingRate: 0, fundingIntervalHours: 4, receivedAt: now,
  };
  for (const markAt of [undefined, null, now - 180_001, now + 1]) {
    const partial = await clients.fetchCapPriceAndFunding([{ ...quote, markAt }]);
    assert.equal(partial.capPriceUsd, null);
    assert.equal(partial.capPriceAt, null);
    assert.equal(partial.funding[0]?.fundingAt, now - 2000);
  }
  gate = { mark_price: '0.12' };
  const publicPrice = await clients.fetchCapPriceAndFunding([quote]);
  assert.equal(publicPrice.capPriceUsd, 0.12);
  assert.equal(publicPrice.capPriceAt, now);
  assert.equal(publicPrice.funding[0]?.fundingAt, now - 2000);
  gate = { funding_rate: '0.0001' };
  const publicRate = await clients.fetchCapPriceAndFunding([{ ...quote, markAt: now - 30_000, fundingAt: now + 1 }]);
  assert.equal(publicRate.capPriceUsd, 0.11);
  assert.equal(publicRate.capPriceAt, now - 30_000);
  assert.equal(publicRate.funding[0]?.fundingAt, now);
  llamaAt = now / 1000 - 20;
  const llama = await clients.fetchCapPriceAndFunding([]);
  assert.equal(llama.capPriceUsd, 0.25);
  assert.equal(llama.capPriceAt, now - 20_000);
});

test('Lighter 资金费失败不丢弃同轮独立返回的 CAP 报价', async () => {
  const now = CAP_YT_CAMPAIGN.startMs;
  const clients = createCapYtClients({
    now: () => now,
    fetchImpl: (async (input: string | URL) => {
      if (String(input).includes('orderBookDetails')) {
        return Response.json({ order_book_details: [{ symbol: 'CAP', mark_price: '0.115' }] });
      }
      return new Response('', { status: 503 });
    }) as typeof fetch,
  });
  const priceOnly = await clients.fetchCapPriceAndFunding([]);
  assert.equal(priceOnly.capPriceUsd, 0.115);
  assert.equal(priceOnly.capPriceAt, now);
  assert.equal(priceOnly.funding[0]?.fundingRatePeriod, null);
  assert.equal(priceOnly.funding[0]?.fundingAt, null);
});

test('PT 链头滞后或不可用时跨实例保留触发状态，补扫新买入并按区块时间恢复', async () => {
  await withTempDir('tp-cap-yt-pt-head-', async dir => {
    const t = CAP_YT_CAMPAIGN.startMs;
    let clock = t - 12_000;
    let height = 100;
    let headAt: number | null = clock;
    let scanDelay = 0;
    let failRpc = false;
    const scans: number[][] = [];
    const buys = [101, 126].map((blockNumber, i) => ({
      blockNumber, blockTimestamp: t + i * 300_000, logIndex: 0, txHash: '0x' + String(i + 1).repeat(64),
      from: '0x' + '0'.repeat(40), to: W1_ADDR, amountPt: 600_000, amountPtRaw: 600_000n * 10n ** 18n,
    }));
    const clients: CapYtClients = {
      async fetchOnchainYt() {
        if (failRpc) throw new Error('RPC unavailable');
        return { endpointLabel: 'mock', totalSupply: 1, balances: new Map(), blockNumber: height, blockTimestamp: headAt };
      },
      async fetchPtTransfers(from, to) {
        scans.push([from, to]);
        clock += scanDelay;
        return {
          events: buys.filter(buy => buy.blockNumber >= from && buy.blockNumber <= to),
          scannedFromBlock: from, scannedToBlock: to, truncated: false, droppedBlocks: 0, endpointLabel: 'mock',
        };
      },
      async fetchCapCampaign() {
        return {
          asOf: new Date(clock).toISOString(), startMs: t, maturityMs: CAP_YT_CAMPAIGN.maturityMs,
          capTotal: 15_000_000, ytTotal: 1, holders: 1, cumulativeCapAllocated: 0,
        };
      },
      async fetchCapAccount() { throw new Error('no wallet'); },
      async fetchCapTimeseries() { return []; },
      async fetchPendleMarket() { throw new Error('offline'); },
      async fetchCapPriceAndFunding() { return { capPriceUsd: null, capPriceSource: null, funding: [], errors: [] }; },
    };
    let store = createCapYtStore({ dir });
    const open = () => createCapYtFeed({ store, clients, now: () => clock, alertRobotName: 'mock', alertNotify: () => true });
    let feed = open();
    const enable = (enabled: boolean) => {
      const { config, revision } = feed.alertsView();
      feed.saveAlerts({ expectedRevision: revision, config: {
        ...config, enabled, morphoNewMarketEnabled: false, ptBuyTxMinPt: null, cooldownMinutes: 1,
      } });
    };
    const armed = () => store.getAlertStates()?.get('pt_buy_window')?.armed;
    const history = () => feed.alertsView().history.filter(row => row.kind === 'pt_buy_window').map(row => row.severity);
    try {
      enable(true);
      await feed.pollOnce();
      clock = headAt = t;
      height = 101;
      await feed.pollOnce();
      assert.equal(armed(), false);
      feed.close();
      clock = t + 310_000;
      store = createCapYtStore({ dir });
      feed = open();
      height = 102;
      headAt = t + 12_000;
      await feed.pollOnce();
      assert.equal(feed.alertsView().scan.ptOk, false);
      assert.equal(feed.alertsView().scan.ptLastScannedBlock, 101);
      assert.deepEqual(scans, [[101, 101]]);
      assert.equal(armed(), false);
      assert.deepEqual(history(), ['warning']);

      // 新鲜区块略早于 Cap 整点资格，仍能用于 PT 补扫。
      height = 126;
      headAt = t + 300_000;
      assert.equal((await feed.pollOnce()).sources.rpc.ok, false);
      assert.equal(feed.alertsView().scan.ptOk, true);
      assert.equal(feed.alertsView().scan.window5mBoughtPt, 600_000);
      assert.deepEqual(scans.at(-1), [101, 126]);
      assert.deepEqual(history(), ['warning']);

      height = 125;
      headAt = clock;
      await feed.pollOnce();
      assert.equal(feed.alertsView().scan.ptOk, false);
      assert.equal(feed.alertsView().scan.ptLastScannedBlock, 126);
      assert.equal(armed(), false);

      clock = t + 601_000;
      height = 151;
      failRpc = true;
      await feed.pollOnce();
      assert.equal(feed.alertsView().scan.ptOk, false);
      assert.equal(feed.alertsView().scan.window5mBoughtPt, 0);
      failRpc = false;
      for (headAt of [null, clock + 1, Number.NaN]) {
        await feed.pollOnce();
        assert.equal(feed.alertsView().scan.ptOk, false);
      }
      assert.equal(scans.length, 2);
      headAt = clock - 179_999;
      scanDelay = 2;
      await feed.pollOnce();
      assert.equal(feed.alertsView().scan.ptOk, false);
      assert.equal(feed.alertsView().scan.ptLastScannedBlock, 126);
      assert.equal(armed(), false);
      assert.deepEqual(history(), ['warning']);
      headAt = clock;
      await feed.pollOnce();
      assert.deepEqual(scans.slice(-2), [[125, 151], [125, 151]]);
      assert.equal(feed.alertsView().scan.ptOk, true);
      assert.equal(armed(), true);
      assert.deepEqual(history(), ['recovery', 'warning']);

      clients.fetchOnchainYt = async () => {
        enable(false);
        enable(true);
        throw new Error('old RPC failure');
      };
      await feed.pollOnce();
      assert.equal(feed.alertsView().scan.ptError, null, '开关重设后丢弃旧一轮链头失败');
    } finally {
      feed.close();
    }
  });
});

test('CAP 未平仓量独立时效与单调恢复（#235）：价格/费率刷新不为旧 OI 续期，保留合法 0，超 300s 清除且失败后拒绝重放旧 OI', async () => {
  const baseAt = CAP_YT_CAMPAIGN.startMs;

  // 1) capYtVenueAt 纯模型不变量
  const directUsdRow: CapYtFundingVenueView = {
    venue: 'OKX',
    symbol: 'CAP-USDT-SWAP',
    markPriceUsd: 0.04,
    fundingRatePeriod: 0.0002,
    intervalHours: 8,
    fundingAnnualizedPct: 21.9,
    openInterestUsd: 600_000,
    source: 'platform',
    updatedAt: baseAt,
    fundingAt: baseAt,
    openInterestAt: baseAt,
  };
  // 180s 后价格过期但 300s 内直接 USD OI 仍有效
  const afterPriceExpiry = capYtVenueAt(directUsdRow, baseAt + CAP_YT_PRICE_MAX_AGE_MS + 1, CAP_YT_PRICE_MAX_AGE_MS);
  assert.equal(afterPriceExpiry.markPriceUsd, null);
  assert.equal(afterPriceExpiry.openInterestUsd, 600_000);
  // 恰好 300s 仍有效，超 300s 立即清除
  assert.equal(capYtVenueAt(directUsdRow, baseAt + CAP_YT_OI_MAX_AGE_MS, CAP_YT_PRICE_MAX_AGE_MS).openInterestUsd, 600_000);
  assert.equal(capYtVenueAt(directUsdRow, baseAt + CAP_YT_OI_MAX_AGE_MS + 1, CAP_YT_PRICE_MAX_AGE_MS).openInterestUsd, null);
  // 合法 0 值在 300s 内保留，超 300s 清除
  const zeroOiRow: CapYtFundingVenueView = { ...directUsdRow, openInterestUsd: 0 };
  assert.equal(capYtVenueAt(zeroOiRow, baseAt + 120_000, CAP_YT_PRICE_MAX_AGE_MS).openInterestUsd, 0);
  assert.equal(capYtVenueAt(zeroOiRow, baseAt + CAP_YT_OI_MAX_AGE_MS + 1, CAP_YT_PRICE_MAX_AGE_MS).openInterestUsd, null);
  // 价格与费率刷新（updatedAt/fundingAt 更新）绝不为旧 openInterestAt 续期
  const refreshedPriceOldOi = capYtVenueAt({
    ...directUsdRow,
    updatedAt: baseAt + CAP_YT_OI_MAX_AGE_MS + 5_000,
    fundingAt: baseAt + CAP_YT_OI_MAX_AGE_MS + 5_000,
    openInterestAt: baseAt,
  }, baseAt + CAP_YT_OI_MAX_AGE_MS + 5_000, CAP_YT_PRICE_MAX_AGE_MS);
  assert.equal(refreshedPriceOldOi.markPriceUsd, 0.04);
  assert.equal(refreshedPriceOldOi.openInterestUsd, null, '价格/费率刷新绝不可延长旧 OI 有效期');
  // 缺失 openInterestAt 时即便 updatedAt 新鲜也不得回退 updatedAt
  assert.equal(capYtVenueAt({ ...directUsdRow, openInterestAt: null }, baseAt + 1000, CAP_YT_PRICE_MAX_AGE_MS).openInterestUsd, null);
  assert.equal(capYtVenueAt({ ...directUsdRow, openInterestAt: undefined }, baseAt + 1000, CAP_YT_PRICE_MAX_AGE_MS).openInterestUsd, null);

  // 2) clients.fetchCapPriceAndFunding：数量换算 OI 取 min(oiAt, markAt)，直接 USD OI 取 oiAt
  const clients = createCapYtClients({
    now: () => baseAt,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('binance.com/fapi/v1/openInterest')) return Response.json({ symbol: 'CAPUSDT', openInterest: '10000' });
      if (url.includes('okx.com/')) return Response.json({ code: '0', data: [{ instId: 'CAP-USDT-SWAP', oiUsd: '450000' }] });
      if (url.includes('variational.io')) {
        return Response.json({
          listings: [{ ticker: 'CAP', mark_price: '0.05', funding_rate: '0.1', funding_interval_s: 28800, open_interest: { long_open_interest: '1000', short_open_interest: '2000' } }],
        });
      }
      return Response.json({});
    }) as typeof fetch,
  });
  const res = await clients.fetchCapPriceAndFunding([
    {
      exchange: 'binance', base: 'CAP', symbol: 'CAPUSDT',
      mark: 0.05, markAt: baseAt - 60_000, bid: null, ask: null, last: null,
      fundingAt: baseAt, fundingRate: 0.0002, fundingIntervalHours: 4, receivedAt: baseAt,
    },
    {
      exchange: 'okx', base: 'CAP', symbol: 'CAP-USDT-SWAP',
      mark: 0.05, markAt: baseAt - 60_000, bid: null, ask: null, last: null,
      fundingAt: baseAt, fundingRate: 0.0001, fundingIntervalHours: 8, receivedAt: baseAt,
    },
  ]);
  const binanceRow = res.funding.find(r => r.venue === 'Binance');
  const okxRow = res.funding.find(r => r.venue === 'OKX');
  const varRow = res.funding.find(r => r.venue === 'Variational');
  assert.equal(binanceRow?.openInterestUsd, 500);
  assert.equal(binanceRow?.openInterestAt, baseAt - 60_000, '数量换算 OI 须受较早的价格时间戳约束');
  assert.equal(okxRow?.openInterestUsd, 450_000);
  assert.equal(okxRow?.openInterestAt, baseAt, '直接 USD OI 须记录 OI 请求时间');
  assert.equal(varRow?.openInterestUsd, 3_000);
  assert.equal(varRow?.openInterestAt, baseAt);

  // 3) feed 失败/过期后单调恢复：重放旧 openInterestAt 不得复活旧 OI，严格更新的 openInterestAt 才能恢复；view() 超 300s 自动清除
  await withTempDir('tp-capyt-oi-feed-', async dir => {
    let feedClock = baseAt;
    let nextFunding: CapYtFundingVenueView[] = [
      { ...directUsdRow, openInterestUsd: 600_000, openInterestAt: baseAt, updatedAt: baseAt, fundingAt: baseAt },
    ];
    const feed = createCapYtFeed({
      dir,
      now: () => feedClock,
      clients: {
        fetchOnchainYt: async () => ({ endpointLabel: 'mock', totalSupply: 18_000_000, balances: new Map(), blockNumber: 1, blockTimestamp: feedClock }),
        fetchCapCampaign: async () => ({ asOf: new Date(feedClock).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 100, cumulativeCapAllocated: 1_000_000 }),
        fetchCapAccount: async () => ({ asOf: new Date(feedClock).toISOString(), ytBalance: 0, ytTotal: 15_000_000, allocatedShare: 0, cumulativeCapAllocated: 0 }),
        fetchCapTimeseries: async () => [],
        fetchPendleMarket: async () => ({ ytPriceUsd: 0.04, ptPriceUsd: 0.96, syPriceUsd: 1, impliedApy: 0.1, underlyingApy: 0.05, liquidityUsd: 1e6, volume24hUsd: 1e5, totalTvlUsd: 2e6 }),
        fetchCapPriceAndFunding: async () => ({ capPriceUsd: 0.04, capPriceSource: 'OKX', capPriceAt: feedClock, funding: nextFunding, errors: [] }),
      },
    });
    try {
      const s1 = await feed.pollOnce();
      assert.equal(s1.funding[0]?.openInterestUsd, 600_000);

      // 下一轮 OI 失败（返回 null）
      feedClock = baseAt + 30_000;
      nextFunding = [{ ...directUsdRow, openInterestUsd: null, openInterestAt: null, updatedAt: feedClock, fundingAt: feedClock }];
      const sFail = await feed.pollOnce();
      assert.equal(sFail.funding[0]?.openInterestUsd, null);

      // 重放旧 openInterestAt = baseAt（虽仍在 300s 内但未晚于失败前时间戳）-> 拒绝复活！
      feedClock = baseAt + 60_000;
      nextFunding = [{ ...directUsdRow, openInterestUsd: 600_000, openInterestAt: baseAt, updatedAt: feedClock, fundingAt: feedClock }];
      const sReplay = await feed.pollOnce();
      assert.equal(sReplay.funding[0]?.openInterestUsd, null, '失败后重放旧 openInterestAt 绝不得复活旧 OI');

      // 严格更晚的 openInterestAt -> 恢复有效！
      feedClock = baseAt + 90_000;
      nextFunding = [{ ...directUsdRow, openInterestUsd: 720_000, openInterestAt: feedClock, updatedAt: feedClock, fundingAt: feedClock }];
      const sRecovered = await feed.pollOnce();
      assert.equal(sRecovered.funding[0]?.openInterestUsd, 720_000);

      // 不再轮询、时钟推进超过 300s -> view() 立即清除过期 OI
      feedClock = baseAt + 90_000 + CAP_YT_OI_MAX_AGE_MS + 1;
      const sExpiredView = feed.view();
      assert.equal(sExpiredView.funding[0]?.openInterestUsd, null, 'view() 超过 300s 后必须立即清除旧 OI');
    } finally {
      feed.close();
    }
  });
});

test('Cap YT 二批 P1 回归：空闲轮询<=150s、Morpho 降级留错与双失败/badBlock 保护、采样 COALESCE 与 Pendle 失效清空、Gate/Lighter 周期口径', async () => {
  const baseAt = Date.UTC(2026, 11, 18, 8, 0, 0);

  // 1) P1-13: 空闲轮询周期 <= 150s 且严格小于 180s 陈旧阈值，loop() 扣除本轮耗时后不会触发周期性过期
  assert.ok(CAP_YT_IDLE_POLL_MS <= 150_000 && CAP_YT_IDLE_POLL_MS < CAP_YT_STALE_AFTER_MS);
  await withTempDir('tp-capyt-idle-loop-', async dir => {
    let clock = baseAt;
    const paused: number[] = [];
    const feed = createCapYtFeed({
      dir,
      now: () => clock,
      clients: {
        fetchOnchainYt: async () => {
          clock += 12_000; // 模拟本轮耗时 12s
          return { endpointLabel: 'mock', totalSupply: 18_000_000, balances: new Map(), blockNumber: 100, blockTimestamp: clock };
        },
        fetchCapCampaign: async () => ({ asOf: new Date(clock).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 100, cumulativeCapAllocated: 1_000_000 }),
        fetchCapAccount: async () => ({ asOf: new Date(clock).toISOString(), ytBalance: 0, ytTotal: 15_000_000, allocatedShare: 0, cumulativeCapAllocated: 0 }),
        fetchCapTimeseries: async () => [],
        fetchPendleMarket: async () => ({ ytPriceUsd: 0.04, ptPriceUsd: 0.96, syPriceUsd: 1, impliedApy: 0.1, underlyingApy: 0.05, liquidityUsd: 1e6, volume24hUsd: 1e5, totalTvlUsd: 2e6 }),
        fetchCapPriceAndFunding: async () => ({ capPriceUsd: 0.05, capPriceSource: 'Gate', capPriceAt: clock, funding: [], errors: [] }),
      },
    });
    let stopped = false;
    try {
      await feed.loop({
        stopped: () => stopped,
        async pause(ms) {
          paused.push(ms);
          clock += ms;
          // 到达下轮开始前，快照仍未过期
          assert.equal(feed.view({ touch: false }).stale, false, '空闲周期结束前快照绝不可过期');
          stopped = true;
        },
      });
      assert.equal(paused.length, 1);
      assert.equal(paused[0], CAP_YT_IDLE_POLL_MS - 12_000, '空闲休眠须扣除本轮耗时');
    } finally {
      feed.close();
    }
  });

  // 2) P1-14 + P1-15: capYtSourcesAt 补齐 pendle/morpho 过期校验；badBlock 拒收 onchainMorphoCore；Morpho API 降级留错且不覆盖多池；双失败不标 ok:true；
  //    cap_yt_samples 同桶失败传 null 并 COALESCE 保留有效价，pendle 失败清空旧 ytPriceUsd / underlyingApy
  const expiredSources = capYtSourcesAt({
    rpc: { ok: true, at: baseAt, error: null },
    cap: { ok: true, at: baseAt, error: null },
    pendle: { ok: true, at: baseAt, error: null },
    price: { ok: true, at: baseAt, error: null },
    asset: { ok: true, at: baseAt, error: null },
    morpho: { ok: true, at: baseAt, error: null },
  }, baseAt + 180_001, 180_000);
  assert.equal(expiredSources.pendle.ok, false, 'capYtSourcesAt 必须使过期的 pendle 失效');
  assert.equal(expiredSources.morpho.ok, false, 'capYtSourcesAt 必须使过期的 morpho 失效');

  await withTempDir('tp-capyt-morpho-samples-', async dir => {
    const coreId = '0x' + '11'.repeat(32);
    const secondId = '0x' + '22'.repeat(32);
    const makePool = (marketId: string, isCore: boolean, supplyUsd: number, source: CapYtMorphoMarketInput['source']): CapYtMorphoMarketInput => ({
      marketId,
      label: isCore ? 'PT-stcUSD / USDC' : 'PT-stcUSD / USDT',
      isCore,
      listed: true,
      source,
      collateralSymbol: 'PT-stcUSD',
      loanSymbol: isCore ? 'USDC' : 'USDT',
      lltv: 0.915,
      supplyAssets: supplyUsd,
      borrowAssets: 0,
      liquidityAssets: supplyUsd,
      supplyUsd,
      borrowUsd: 0,
      liquidityUsd: supplyUsd,
      utilization: 0,
      borrowApy: 0.05,
      supplyApy: 0.02,
      oracle: null,
    });
    let clock = baseAt;
    let rpcMode: 'ok' | 'badBlock' | 'fail' = 'ok';
    let morphoMode: 'ok' | 'degraded' | 'throw' = 'ok';
    let pendleOk = true;
    let priceOk = true;
    const feed = createCapYtFeed({
      dir,
      now: () => clock,
      morphoMinIntervalMs: 1_000,
      clients: {
        fetchOnchainYt: async () => {
          if (rpcMode === 'fail') throw new Error('rpc down');
          return {
            endpointLabel: 'mock-rpc',
            totalSupply: 18_000_000,
            balances: new Map(),
            blockNumber: 100,
            blockTimestamp: rpcMode === 'badBlock' ? clock - 999_999 : clock,
            morphoCore: makePool(coreId, true, rpcMode === 'badBlock' ? 9_999_999 : 300_000, 'onchain'),
          };
        },
        fetchCapCampaign: async () => ({ asOf: new Date(clock - 1_000).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 100, cumulativeCapAllocated: 1_000_000 }),
        fetchCapAccount: async () => ({ asOf: new Date(clock - 1_000).toISOString(), ytBalance: 0, ytTotal: 15_000_000, allocatedShare: 0, cumulativeCapAllocated: 0 }),
        fetchCapTimeseries: async () => [],
        fetchPendleMarket: async () => {
          if (!pendleOk) throw new Error('pendle offline');
          return { ytPriceUsd: 0.042, ptPriceUsd: 0.958, syPriceUsd: 1, impliedApy: 0.12, underlyingApy: 0.06, liquidityUsd: 1e6, volume24hUsd: 1e5, totalTvlUsd: 2e6 };
        },
        fetchCapPriceAndFunding: async () => ({
          capPriceUsd: priceOk ? 0.055 : null,
          capPriceSource: priceOk ? 'Gate' : null,
          capPriceAt: priceOk ? clock : null,
          funding: [],
          errors: [],
        }),
        fetchMorphoMarkets: async onchainCore => {
          if (morphoMode === 'throw') throw new Error('morpho rest exploded');
          if (morphoMode === 'degraded') {
            return {
              ok: Boolean(onchainCore),
              discoveryComplete: false,
              markets: onchainCore ? [onchainCore] : [],
              detail: onchainCore ? '链上核心池 1 池（Morpho API 降级）' : 'Morpho REST 500',
              error: 'Morpho REST HTTP 500',
            };
          }
          return {
            ok: true,
            discoveryComplete: true,
            markets: [
              makePool(coreId, true, onchainCore?.supplyUsd ?? 250_000, 'onchain_rest'),
              makePool(secondId, false, 120_000, 'rest'),
            ],
            detail: '链上 + Morpho API 2 池',
            error: null,
          };
        },
      },
    });
    try {
      // Poll 1: 全正常 -> 2 个 Morpho 池入缓存，同桶采样含 ytPriceUsd=0.042, capPriceUsd=0.055
      const s1 = await feed.pollOnce();
      assert.equal(s1.morpho.markets.length, 2);
      assert.equal(s1.sources.morpho.ok, true);
      assert.equal(s1.sources.morpho.error, null);
      assert.equal(s1.market.ytPriceUsd, 0.042);
      assert.equal(s1.market.underlyingApyPct, 6);

      // Poll 2（同 5 分钟桶内）：price 瞬断 + Morpho API 降级（RPC 正常）
      // -> 同桶 cap_price_usd 经 COALESCE 保留 0.055 不被 NULL 擦空；Morpho 仍保留 2 池且留存降级错误
      clock = baseAt + 30_000;
      priceOk = false;
      morphoMode = 'degraded';
      const s2 = await feed.pollOnce();
      assert.equal(s2.morpho.markets.length, 2, 'Morpho API 降级不得以单池覆盖既有 2 池');
      assert.equal(s2.sources.morpho.ok, true);
      assert.match(s2.sources.morpho.error ?? '', /Morpho REST HTTP 500/, 'Morpho API 降级必须保留错误文本');
      const histSameBucket = await feed.history('7d', undefined, { noFetch: true });
      assert.equal(histSameBucket.localSamples.length, 1);
      assert.equal(histSameBucket.localSamples[0]?.capPriceUsd, 0.055, '同桶价格瞬断不得把已有 cap_price_usd 擦为 null');

      // Poll 3（跨到下一个 5 分钟桶）：badBlock=true + Morpho REST throw + Pendle 失败
      // -> badBlock 拒收 9_999_999 核心池，双失败下 morpho.ok=false 且 at 不推进；
      //    pendle 失败后 snapshot.market.ytPriceUsd / underlyingApyPct 同步清空，且新桶 ytPriceUsd=null
      const atBeforeDualFail = s2.sources.morpho.at;
      clock = baseAt + 6 * 60_000;
      rpcMode = 'badBlock';
      morphoMode = 'throw';
      pendleOk = false;
      const s3 = await feed.pollOnce();
      assert.equal(s3.sources.rpc.ok, false);
      assert.equal(s3.sources.morpho.ok, false, 'Morpho 双失败绝不得把旧缓存标为 ok:true');
      assert.equal(s3.sources.morpho.at, atBeforeDualFail, 'Morpho 双失败不得推进 at 时间戳');
      assert.equal(s3.morpho.markets.find(m => m.isCore)?.supplyUsd, 300_000, 'badBlock 的异常链上核心池数据不得混入');
      assert.equal(s3.sources.pendle.ok, false);
      assert.equal(s3.market.ytPriceUsd, null, 'Pendle 失败必须清空旧 ytPriceUsd');
      assert.equal(s3.market.underlyingApyPct, null, 'Pendle 失败必须清空旧 underlyingApyPct');
      const histNewBucket = await feed.history('7d', undefined, { noFetch: true });
      assert.equal(histNewBucket.localSamples.length, 2);
      assert.equal(histNewBucket.localSamples[1]?.ytPriceUsd, null, '新桶中失败的 Pendle 不得写入旧 ytPriceUsd');
      assert.equal(histNewBucket.localSamples[1]?.capPriceUsd, null, '新桶中失败的价格不得写入旧 capPriceUsd');
    } finally {
      feed.close();
    }
  });

  // 3) P1-16: Gate 合约规格接口失败时 intervalHours 必须为 null（不猜 4h）；
  //    Lighter 平台有 1h 费率但缺周期、公开接口给 8h 费率时，mergePublicVenue 必须同源原子择优（禁止 0.0001 × 8h 错算 8×）
  const clients = createCapYtClients({
    now: () => baseAt,
    fetchImpl: (async (input: string | URL) => {
      const url = String(input);
      if (url.includes('llama.fi')) return new Response(JSON.stringify({ coins: {} }), { status: 200 });
      if (url.includes('gateio.ws') && url.includes('tickers')) {
        return new Response(JSON.stringify([{ contract: 'CAP_USDT', mark_price: '0.04', funding_rate: '0.0002', total_size: '100' }]), { status: 200 });
      }
      if (url.includes('gateio.ws') && url.includes('contracts')) {
        return new Response('server error', { status: 500 });
      }
      if (url.includes('zklighter') && url.includes('funding-rates')) {
        return new Response(JSON.stringify({ funding_rates: [{ exchange: 'lighter', symbol: 'CAP', rate: 0.0008 }] }), { status: 200 });
      }
      if (url.includes('zklighter') && url.includes('orderBookDetails')) {
        return new Response(JSON.stringify({ order_book_details: [{ symbol: 'CAP', last_trade_price: '0.041', open_interest: '50000' }] }), { status: 200 });
      }
      if (url.includes('variational.io')) return new Response(JSON.stringify({ listings: [] }), { status: 200 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
  });
  const merged = await clients.fetchCapPriceAndFunding([
    {
      exchange: 'lighter', base: 'CAP', symbol: 'CAP',
      mark: 0.04, markAt: baseAt, bid: null, ask: null, last: null,
      fundingAt: baseAt, fundingRate: 0.0001, fundingIntervalHours: null, receivedAt: baseAt,
    },
  ]);
  const gate = merged.funding.find(r => r.venue === 'Gate');
  assert.ok(gate);
  assert.equal(gate.fundingRatePeriod, 0.0002);
  assert.equal(gate.intervalHours, null, 'Gate 合约接口失败时不得硬猜 4h 周期');
  assert.equal(gate.fundingAnnualizedPct, null, 'Gate 缺周期时年化必须为 null');

  const lighter = merged.funding.find(r => r.venue === 'Lighter');
  assert.ok(lighter);
  assert.equal(lighter.markPriceUsd, 0.04, '平台有效标记价保持不变');
  assert.equal(lighter.fundingRatePeriod, 0.0008, '同源原子择优采用公开 8h 完整费率，而非把平台 1h 费率 0.0001 与公开 8h 周期混拼');
  assert.equal(lighter.intervalHours, 8);
  assert.equal(lighter.fundingAnnualizedPct, 87.6, '0.0008 * (8760/8) * 100 = 87.6%，绝非错算 8× 的 10.95%');
});

test('cap-yt 循环：pause(ms, signal) 接收中止信号，页面唤醒或停机时立即中止等待（P2-5）', async () => {
  await withTempDir('tp-cap-yt-pause-', async dir => {
    const now = Date.UTC(2026, 4, 10, 12, 0, 0);
    const store = createCapYtStore({ dir, log: () => {} });
    const pauseSignals: Array<AbortSignal | undefined> = [];
    const stubClients: CapYtClients = {
      fetchOnchainYt: async () => ({ endpointLabel: 'mock-rpc', totalSupply: 18_000_000, balances: new Map(), blockNumber: 100, blockTimestamp: now, morphoCore: null }),
      fetchCapCampaign: async () => ({ asOf: new Date(now - 1_000).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 100, cumulativeCapAllocated: 1_000_000 }),
      fetchCapAccount: async () => ({ asOf: new Date(now - 1_000).toISOString(), ytBalance: 0, ytTotal: 15_000_000, allocatedShare: 0, cumulativeCapAllocated: 0 }),
      fetchCapTimeseries: async () => [],
      fetchPendleMarket: async () => ({ ytPriceUsd: 0.042, ptPriceUsd: 0.958, syPriceUsd: 1, impliedApy: 0.12, underlyingApy: 0.06, liquidityUsd: 1e6, volume24hUsd: 1e5, totalTvlUsd: 2e6 }),
      fetchCapPriceAndFunding: async () => ({ capPriceUsd: 0.055, capPriceSource: 'Gate', capPriceAt: now, funding: [], errors: [] }),
      fetchMorphoMarkets: async () => ({ ok: true, discoveryComplete: true, markets: [], detail: 'ok', error: null }),
    };
    const feed = createCapYtFeed({ store, clients: stubClients, now: () => now, log: () => {} });
    let stopped = false;
    const loopPromise = feed.loop({
      stopped: () => stopped,
      pause: (_ms, signal) => new Promise<void>(resolve => {
        pauseSignals.push(signal);
        if (!signal || signal.aborted) { resolve(); return; }
        signal.addEventListener('abort', () => resolve(), { once: true });
      }),
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.ok(pauseSignals.length >= 1);
      const first = pauseSignals[0];
      assert.ok(first, 'cap-yt context.pause 必须传入 AbortSignal（P2-5）');
      assert.equal(first.aborted, false);
      // 触发活跃访客唤醒应立即 abort 当前 pause signal 并推进下一轮
      feed.view({ touch: true });
      await new Promise(resolve => setTimeout(resolve, 25));
      assert.equal(first.aborted, true, '活跃访客唤醒必须中止旧的 pause signal');
      stopped = true;
      feed.shutdown();
      await loopPromise;
    } finally {
      feed.close();
      store.close();
    }
  });
});

test('cap-yt 非外推状态下复用不可变缓存命中 204，写入或陈旧边界立即失效', async () => {
  await withTempDir('tp-cap-yt-204-', async dir => {
    // 活动已到期后不再逐秒外推 accruedCap，连续未变更读取应稳定复用不可变缓存并命中 204
    let clock = CAP_YT_CAMPAIGN.maturityMs + 60_000;
    const store = createCapYtStore({ dir, log: () => {} });
    const stubClients: CapYtClients = {
      fetchOnchainYt: async () => ({ endpointLabel: 'mock-rpc', totalSupply: 18_000_000, balances: new Map(), blockNumber: 100, blockTimestamp: clock, morphoCore: null }),
      fetchCapCampaign: async () => ({ asOf: new Date(clock - 1_000).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 100, cumulativeCapAllocated: 15_000_000 }),
      fetchCapAccount: async () => ({ asOf: new Date(clock - 1_000).toISOString(), ytBalance: 0, ytTotal: 15_000_000, allocatedShare: 0, cumulativeCapAllocated: 0 }),
      fetchCapTimeseries: async () => [],
      fetchPendleMarket: async () => ({ ytPriceUsd: 0.01, ptPriceUsd: 0.99, syPriceUsd: 1, impliedApy: 0.02, underlyingApy: 0.01, liquidityUsd: 1e6, volume24hUsd: 1e5, totalTvlUsd: 2e6 }),
      fetchCapPriceAndFunding: async () => ({ capPriceUsd: 0.055, capPriceSource: 'Gate', capPriceAt: clock, funding: [], errors: [] }),
      fetchMorphoMarkets: async () => ({ ok: true, discoveryComplete: true, markets: [], detail: 'ok', error: null }),
    };
    const feed = createCapYtFeed({ store, clients: stubClients, now: () => clock, log: () => {} });
    try {
      await feed.refreshNow();
      const cache = new ReadViewCache();
      const v1 = feed.view();
      const r1 = readViewReply(cache, 'cap-yt', '1', v1);
      assert.equal(r1.status, 200);
      const ver1 = r1.headers[READ_VERSION]!;

      clock += 5_000;
      const v2 = feed.view();
      assert.equal(v2, v1, '未变更且未跨时效边界时应复用不可变缓存对象');
      assert.equal(readViewReply(cache, 'cap-yt', ver1, v2).status, 204);

      // 修改成本配置立即失效
      feed.saveCostBasis('w-test', 1234);
      const v3 = feed.view();
      assert.notEqual(v3, v1);
      const r3 = readViewReply(cache, 'cap-yt', ver1, v3);
      assert.equal(r3.status, 200);
      const ver3 = r3.headers[READ_VERSION]!;

      // 跨越陈旧边界后自动失效并更新 stale 标志
      clock += CAP_YT_STALE_AFTER_MS + 10_000;
      const v4 = feed.view();
      assert.notEqual(v4, v3);
      assert.equal(v4.stale, true);
      assert.equal(readViewReply(cache, 'cap-yt', ver3, v4).status, 200);
    } finally {
      feed.close();
      store.close();
    }
  });
});

test('#90 P2-4：cap-yt snapshotStaticValidUntil 正确覆盖超前未来时间戳追平与 campaign.startMs 启动边界', async () => {
  // 1) 超前 >5s 的时间戳（如轮询于 t0 写入后发生 20s 墙钟回拨，使 src.at > at + 5_000）：
  //    时钟追平至 <=5s 及追平至 t0 时必须失效静态缓存，不得冻结至 src.at + maxAge
  await withTempDir('tp-cap-yt-p24-future-', async dir => {
    const t0 = CAP_YT_CAMPAIGN.maturityMs + 60_000;
    let clock = t0;
    const store = createCapYtStore({ dir, log: () => {} });
    const stubClients: CapYtClients = {
      fetchOnchainYt: async () => ({ endpointLabel: 'mock-rpc', totalSupply: 18_000_000, balances: new Map(), blockNumber: 100, blockTimestamp: clock, morphoCore: null }),
      fetchCapCampaign: async () => ({ asOf: new Date(clock - 1_000).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 100, cumulativeCapAllocated: 15_000_000 }),
      fetchCapAccount: async () => ({ asOf: new Date(clock - 1_000).toISOString(), ytBalance: 0, ytTotal: 15_000_000, allocatedShare: 0, cumulativeCapAllocated: 0 }),
      fetchCapTimeseries: async () => [],
      fetchPendleMarket: async () => ({ ytPriceUsd: 0.01, ptPriceUsd: 0.99, syPriceUsd: 1, impliedApy: 0.02, underlyingApy: 0.01, liquidityUsd: 1e6, volume24hUsd: 1e5, totalTvlUsd: 2e6 }),
      fetchCapPriceAndFunding: async () => ({ capPriceUsd: 0.055, capPriceSource: 'Gate', capPriceAt: clock, funding: [], errors: [] }),
      fetchMorphoMarkets: async () => ({ ok: true, discoveryComplete: true, markets: [], detail: 'ok', error: null }),
    };
    const feed = createCapYtFeed({ store, clients: stubClients, now: () => clock, log: () => {} });
    try {
      await feed.refreshNow();
      // 模拟时钟回拨 20s（此时所有 src.at === t0 > clock + 5_000）
      clock = t0 - 20_000;
      const vRollback = feed.view();
      assert.equal(vRollback.sources.price.ok, false, '超前 >5s 时 CAP 价格源应标不可用');
      assert.equal(vRollback.stale, true);

      // 推进 16s（现为 t0 - 4s，越过 src.at - 5_001 边界）：静态缓存必须失效
      clock = t0 - 4_000;
      const vCaught5s = feed.view();
      assert.notEqual(vCaught5s, vRollback, '未来时间戳追平进 <=5s 窗口后必须失效静态缓存');

      // 推进至 t0（at === src.at）：capYtFreshAt 恢复新鲜，price/cap 恢复 ok=true、stale=false
      clock = t0;
      const vRecovered = feed.view();
      assert.notEqual(vRecovered, vCaught5s, '追平至未来时间戳本身时必须失效静态缓存并恢复新鲜');
      assert.equal(vRecovered.sources.price.ok, true);
      assert.equal(vRecovered.stale, false);
    } finally {
      feed.close();
      store.close();
    }
  });

  // 2) 活动开始前（at < campaign.startMs）：跨越 campaign.startMs 时必须失效静态缓存并切入活动外推态
  await withTempDir('tp-cap-yt-p24-start-', async dir => {
    let clock = CAP_YT_CAMPAIGN.startMs - 5_000;
    const store = createCapYtStore({ dir, log: () => {} });
    const stubClients: CapYtClients = {
      fetchOnchainYt: async () => ({ endpointLabel: 'mock-rpc', totalSupply: 18_000_000, balances: new Map(), blockNumber: 100, blockTimestamp: clock, morphoCore: null }),
      fetchCapCampaign: async () => ({ asOf: new Date(clock - 1_000).toISOString(), startMs: CAP_YT_CAMPAIGN.startMs, maturityMs: CAP_YT_CAMPAIGN.maturityMs, capTotal: 15_000_000, ytTotal: 15_000_000, holders: 100, cumulativeCapAllocated: 0 }),
      fetchCapAccount: async () => ({ asOf: new Date(clock - 1_000).toISOString(), ytBalance: 0, ytTotal: 15_000_000, allocatedShare: 0, cumulativeCapAllocated: 0 }),
      fetchCapTimeseries: async () => [],
      fetchPendleMarket: async () => ({ ytPriceUsd: 0.04, ptPriceUsd: 0.96, syPriceUsd: 1, impliedApy: 0.12, underlyingApy: 0.07, liquidityUsd: 1e6, volume24hUsd: 1e5, totalTvlUsd: 2e6 }),
      fetchCapPriceAndFunding: async () => ({ capPriceUsd: 0.055, capPriceSource: 'Gate', capPriceAt: clock, funding: [], errors: [] }),
      fetchMorphoMarkets: async () => ({ ok: true, discoveryComplete: true, markets: [], detail: 'ok', error: null }),
    };
    const feed = createCapYtFeed({ store, clients: stubClients, now: () => clock, log: () => {} });
    try {
      await feed.refreshNow();
      const vBefore = feed.view();
      clock += 2_000; // 仍在 startMs 之前（startMs - 3s）：命中静态缓存
      assert.equal(feed.view(), vBefore);

      clock = CAP_YT_CAMPAIGN.startMs + 2_000; // 跨越 campaign.startMs
      const vAfter = feed.view();
      assert.notEqual(vAfter, vBefore, '跨越 campaign.startMs 后必须失效静态缓存');
      assert.equal(vAfter.generatedAt, clock);
    } finally {
      feed.close();
      store.close();
    }
  });
});
