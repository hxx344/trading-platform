// 外部套利反赌狗校准与跨所结算池闭环单测及 R3/L093 失败路径验收（策略 5D）：
// - 全部使用本地确定性合成地址与匿名内存/临时目录替身，严禁包含真实钱包地址或访问外部真实 RPC。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { anySignal } from '../src/any-signal.mjs';
import { buildExternalArbReport } from '../src/service/analytics/external-arb/attribution.ts';
import {
  classifyHlMartingaleRisk,
  normalizeHlUnderlying,
  syncHyperliquidAddress,
} from '../src/service/analytics/external-arb/hyperliquid-sync.ts';
import {
  ZERO_EVM_ADDRESS,
  computeLighterPnlSeriesMetrics,
  syncLighterAddress,
} from '../src/service/analytics/external-arb/lighter-sync.ts';
import { ExternalArbStore, addressHash } from '../src/service/analytics/external-arb/store.ts';
import { createExternalArbCoordinator } from '../src/service/analytics/external-arb/sync.ts';
import {
  EXTERNAL_ARB_DB_FILE,
  maskEvmAddress,
  type ExternalArbDedupKeys,
} from '../src/service/analytics/external-arb/types.ts';
import {
  ARBITRUM_PUBLIC_RPC_URL,
  ARBITRUM_USDC_ADDRESS,
  ERC20_TRANSFER_TOPIC0,
  VARIATIONAL_CORE_OLP_VAULT,
  VARIATIONAL_DISTRIBUTOR,
  VARIATIONAL_FACTORY_ADDRESS,
  VARIATIONAL_POOL_CREATED_TOPIC0,
  decodeStrictAbiEvmAddress,
  decodeVariationalPoolCreatedLog,
  padEvmAddressTopic,
  syncVariationalSettlementPool,
} from '../src/service/analytics/external-arb/variational-pool-sync.ts';
import {
  COMPLETENESS_LABELS,
  MARTINGALE_RISK_LABELS,
  classifyMartingaleRisk,
  formatLeverageMultiple,
  summarizeCalibrationCounts,
} from '../web/src/analytics/analytics-model.ts';

const DAY_MS = 86_400_000;
const NOW_MS = Date.parse('2026-12-25T12:00:00Z');

const SYNTH_TRADER_A = '0x111122223333444455556666777788889999aaaa';
const SYNTH_TRADER_B = '0xbbbbccccddddeeeeffff00001111222233334444';
const SYNTH_POOL_A = '0xf38e90b5aa7ed798a92803c5ff4cef5ca0ddd16b';
const SYNTH_POOL_B = '0xa5a1952bc945c9b6de767573209aa10ba57c48dc';

const EMPTY_DEDUP: ExternalArbDedupKeys = {
  walletAddresses: new Set(),
  txHashes: new Set(),
  binanceOrderIds: new Set(),
};

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeTmpStore(t: test.TestContext): ExternalArbStore {
  const dir = mkdtempSync(join(tmpdir(), 'tp-ext-calib-'));
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

function subAddrOf(idx: number): string {
  return `0x55550000000000000000000000000000${idx.toString(16).padStart(8, '0')}`;
}

function usdcHex(amountUsd: number): string {
  const units = BigInt(Math.round(amountUsd * 1_000_000));
  return `0x${units.toString(16).padStart(64, '0')}`;
}

test('HL 期现合并净利校准：识别 UBTC/UETH/HYPE Spot-Perp 单腿 MTM 幻觉，合并 HIP-3 (xyz/io/para) 持仓且零地址脱敏', async t => {
  const store = makeTmpStore(t);
  const subSpotVault = subAddrOf(1);

  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      type?: string;
      user?: string;
      dex?: string;
    };
    const user = body.user?.toLowerCase();

    if (body.type === 'userFillsByTime' || body.type === 'userTwapSliceFills' || body.type === 'userFunding') {
      return jsonResp([]);
    }
    if (body.type === 'portfolio') {
      if (user === SYNTH_TRADER_A) {
        return jsonResp([
          ['day', { accountValueHistory: [[NOW_MS, '3100000.0']] }],
          ['allTime', { pnlHistory: [[NOW_MS - DAY_MS, '110000.0'], [NOW_MS, '128344.25']] }],
          ['perpAllTime', { pnlHistory: [[NOW_MS - DAY_MS, '3900000.0'], [NOW_MS, '4116732.00']] }],
        ]);
      }
      if (user === subSpotVault) {
        return jsonResp([
          ['allTime', { pnlHistory: [[NOW_MS, '30000.00']] }],
          ['perpAllTime', { pnlHistory: [[NOW_MS, '0.00']] }],
        ]);
      }
      return jsonResp([]);
    }
    if (body.type === 'subAccounts') {
      return jsonResp([
        {
          name: 'spot-carry-vault',
          subAccountUser: subSpotVault,
          clearinghouseState: { marginSummary: { accountValue: '0' }, assetPositions: [] },
          spotClearinghouseState: {
            balances: [
              { coin: 'UBTC', total: '49.1328' },
              { coin: 'UETH', total: '200.0' },
              { coin: 'USDC', total: '125000.0' },
            ],
          },
        },
      ]);
    }
    if (body.type === 'clearinghouseState') {
      if (user === SYNTH_TRADER_A && !body.dex) {
        return jsonResp({
          marginSummary: { accountValue: '620000.0' },
          assetPositions: [
            { position: { coin: 'BTC', szi: '-49.1328', positionValue: '2456640.0', entryPx: '80000' } },
            { position: { coin: 'ETH', szi: '-200.0', positionValue: '400000.0', entryPx: '2500' } },
            { position: { coin: 'HYPE', szi: '-10000.0', positionValue: '250000.0', entryPx: '32' } },
          ],
        });
      }
      if (user === SYNTH_TRADER_A && body.dex === 'xyz') {
        return jsonResp({
          marginSummary: { accountValue: '80000.0' },
          assetPositions: [
            { position: { coin: 'xyz:NVDA', szi: '100', positionValue: '14000.0' } },
          ],
        });
      }
      if (user === SYNTH_TRADER_A && body.dex === 'io') {
        return jsonResp({
          marginSummary: { accountValue: '25000.0' },
          assetPositions: [
            { position: { coin: 'io:NVDA', szi: '-100', positionValue: '14000.0' } },
          ],
        });
      }
      if (user === SYNTH_TRADER_A && body.dex === 'para') {
        return jsonResp({
          marginSummary: { accountValue: '15000.0' },
          assetPositions: [
            { position: { coin: 'para:10Y', szi: '50', positionValue: '5000.0' } },
          ],
        });
      }
      return jsonResp({ marginSummary: { accountValue: '0' }, assetPositions: [] });
    }
    if (body.type === 'spotClearinghouseState') {
      if (user === SYNTH_TRADER_A) {
        return jsonResp({
          balances: [
            { coin: 'HYPE', total: '10000.0' },
            { coin: 'USDC', total: '75000.0' },
          ],
        });
      }
      return jsonResp({ balances: [] });
    }
    assert.notEqual(body.type, 'openOrders', '严禁调用不含 reduceOnly 的旧 openOrders 接口');
    if (body.type === 'frontendOpenOrders') {
      return jsonResp([]);
    }
    if (body.type === 'spotMetaAndAssetCtxs') {
      return jsonResp([
        {
          tokens: [
            { index: 0, name: 'USDC' },
            { index: 1, name: 'UBTC' },
            { index: 2, name: 'UETH' },
            { index: 3, name: 'HYPE' },
          ],
          universe: [
            { tokens: [1, 0] },
            { tokens: [2, 0] },
            { tokens: [3, 0] },
          ],
        },
        [
          { midPx: '50000.0' },
          { midPx: '2000.0' },
          { midPx: '25.0' },
        ],
      ]);
    }
    if (body.type === 'allMids') {
      return jsonResp({ BTC: '50000.0', ETH: '2000.0', HYPE: '25.0' });
    }
    return jsonResp([]);
  };

  assert.equal(normalizeHlUnderlying('UBTC'), 'BTC');
  assert.equal(normalizeHlUnderlying('UETH'), 'ETH');
  assert.equal(normalizeHlUnderlying('xyz:NVDA'), 'NVDA');
  assert.equal(normalizeHlUnderlying('UNITREE'), 'UNITREE');

  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
  });

  const { report } = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  });

  assert.equal(report.calibration.hyperliquid.length, 1);
  const cal = report.calibration.hyperliquid[0]!;
  assert.equal(cal.completeness, 'complete');
  assert.equal(cal.subaccountCount, 1);
  assert.equal(cal.mergedAccountCount, 2);
  assert.equal(cal.failedSubaccountCount, 0);

  // 真实合并净利 = 128344.25 + 30000 = 158344.25，彻底消除单边 perpAllTime +$4,116,732 的虚高盈亏幻觉
  assert.equal(cal.combinedAllTimePnlUsd, 158_344.25);
  assert.equal(cal.calibratedNetPnlUsd, 158_344.25);
  assert.equal(cal.perpAllTimePnlUsd, 4_116_732);
  assert.equal(cal.mtmIllusionDeltaUsd, 3_958_387.75);
  assert.equal(cal.spotPerpIllusion, true);
  assert.equal(cal.matchedSpotPerpPairs.length, 3);
  assert.deepEqual(
    cal.matchedSpotPerpPairs.map(p => `${p.spotCoin}->${p.perpCoin}`),
    ['UBTC->BTC', 'UETH->ETH', 'HYPE->HYPE'],
  );
  assert.equal(cal.hip3EquityUsd, 120_000);
  assert.equal(cal.spotStableUsd, 200_000);
  assert.equal(cal.spotNonStableUsd, 49.1328 * 50_000 + 200 * 2_000 + 10_000 * 25);
  assert.ok(report.warnings.some(w => w.includes('期现单腿 MTM 幻觉')));
  assert.ok(!JSON.stringify(report).includes(SYNTH_TRADER_A), '报表序列化严禁泄漏完整 0x 地址');
  assert.ok(!JSON.stringify(report).includes(subSpotVault), '报表序列化严禁泄漏子账户完整 0x 地址');
});

test('HL 80 子号全树合并与部分失败 L093 保护：部分子接口 503 显式标 incomplete，绝不把残缺子树静默当完整净值', async t => {
  const store = makeTmpStore(t);
  const subAddrs = Array.from({ length: 80 }, (_, idx) => subAddrOf(idx + 1));
  let failShards = true;

  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; user?: string; dex?: string };
    const user = body.user?.toLowerCase() ?? '';

    if (body.type === 'userFillsByTime' || body.type === 'userTwapSliceFills' || body.type === 'userFunding') {
      return jsonResp([]);
    }
    if (body.type === 'subAccounts') {
      return jsonResp(subAddrs.map((addr, idx) => ({
        name: `shard-${idx + 1}`,
        subAccountUser: addr,
        clearinghouseState: { marginSummary: { accountValue: '10000.0' }, assetPositions: [] },
        hip3ClearinghouseStates: {
          xyz: { marginSummary: { accountValue: '0' }, assetPositions: [] },
          io: { marginSummary: { accountValue: '0' }, assetPositions: [] },
          para: { marginSummary: { accountValue: '0' }, assetPositions: [] },
        },
        spotClearinghouseState: { balances: [] },
      })));
    }
    if (body.type === 'portfolio') {
      if (failShards && user === subAddrs[41]) {
        return new Response('Upstream Timeout', { status: 503 });
      }
      return jsonResp([
        ['allTime', { pnlHistory: [[NOW_MS, '1000.0']] }],
        ['perpAllTime', { pnlHistory: [[NOW_MS, '1000.0']] }],
      ]);
    }
    assert.notEqual(body.type, 'openOrders', '严禁调用不含 reduceOnly 的旧 openOrders 接口');
    if (body.type === 'frontendOpenOrders') {
      if (failShards && user === subAddrs[73] && body.dex === 'io') {
        return new Response('Gateway Error', { status: 502 });
      }
      return jsonResp([]);
    }
    return jsonResp({ marginSummary: { accountValue: '50000.0' }, assetPositions: [], balances: [] });
  };

  // 第 1 轮：80 个子号中 #42 与 #74 失败 -> 必须标记 incomplete / partial，严禁伪称完整
  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
  });

  const partialReport = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  }).report;

  const partialCal = partialReport.calibration.hyperliquid[0]!;
  assert.equal(partialCal.subaccountCount, 80);
  assert.equal(partialCal.failedSubaccountCount, 2);
  assert.equal(partialCal.mergedAccountCount, 79); // 主号 + 78 个成功子号（共 81 户中缺 2 户）
  assert.equal(partialCal.completeness, 'incomplete');
  assert.equal(partialReport.calibration.hasIncompleteTrees, true);
  const calCursor = store.getCursor(`hl:calibration:${addressHash(SYNTH_TRADER_A)}`);
  assert.equal(calCursor?.status, 'partial');
  assert.equal(calCursor?.truncated, true);
  assert.ok(partialReport.warnings.some(w => w.includes('L093') && w.includes('79/81')));

  // 第 2 轮：故障恢复 -> 81 户（主号 + 80 子号）完整合并为 complete
  failShards = false;
  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS + 60_000,
    fetcher,
    spacingMs: 0,
  });
  const gated = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS + 60_000,
    inProgress: false,
    lastRunAt: NOW_MS + 60_000,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  }).report;
  assert.equal(gated.calibration.hyperliquid[0]!.completeness, 'incomplete', '30 分钟刷新门槛内不重算全树，仍保留 incomplete');

  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS + 60_000,
    fetcher,
    spacingMs: 0,
    includeCalibration: true,
  });

  const fullReport = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: NOW_MS + 60_000,
    inProgress: false,
    lastRunAt: NOW_MS + 60_000,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  }).report;

  const fullCal = fullReport.calibration.hyperliquid[0]!;
  assert.equal(fullCal.completeness, 'complete');
  assert.equal(fullCal.subaccountCount, 80);
  assert.equal(fullCal.mergedAccountCount, 81);
  assert.equal(fullCal.failedSubaccountCount, 0);
  assert.equal(fullCal.combinedAllTimePnlUsd, 81_000);
  // 主号主盘 50k + xyz 50k + io 50k + para 50k = 200k；80 个子号各 10k = 800k -> 合计 1,000,000
  assert.equal(fullCal.equityUsd, 1_000_000);
  assert.equal(fullReport.calibration.hasIncompleteTrees, false);
});

test('HL openOrders 马丁格尔挂单炸弹告警：覆盖 35.4x (OpenClaw) 与 98.9x (Bunny) 极端梯队、观察档 (>1.25x)、reduceOnly 豁免与坏行 L093', async t => {
  const store = makeTmpStore(t);

  assert.equal(classifyHlMartingaleRisk(1.12, 50_000, 50_000), 'none');
  assert.equal(classifyHlMartingaleRisk(1.85, 120_000, 100_000), 'watch');
  assert.equal(classifyHlMartingaleRisk(35.44, 1_365_187, 38_523), 'critical');
  assert.equal(classifyHlMartingaleRisk(98.93, 6_703_989, 67_767), 'critical');
  assert.equal(classifyHlMartingaleRisk(null, 50_000, 0), 'critical');

  let scenario: 'bunny_99x' | 'openclaw_35x' | 'watch_reduce_only' | 'corrupt_order' = 'bunny_99x';

  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; dex?: string };
    if (body.type === 'userFillsByTime' || body.type === 'userTwapSliceFills' || body.type === 'userFunding') {
      return jsonResp([]);
    }
    if (body.type === 'portfolio') {
      return jsonResp([['allTime', { pnlHistory: [[NOW_MS, '5200.0']] }]]);
    }
    if (body.type === 'subAccounts') return jsonResp(null);
    if (body.type === 'spotClearinghouseState') return jsonResp({ balances: [] });
    if (body.type === 'clearinghouseState') {
      if (body.dex) return jsonResp({ marginSummary: { accountValue: '0' }, assetPositions: [] });
      if (scenario === 'bunny_99x') {
        return jsonResp({ marginSummary: { accountValue: '67767.0' }, assetPositions: [] });
      }
      if (scenario === 'openclaw_35x') {
        return jsonResp({
          marginSummary: { accountValue: '38523.0' },
          assetPositions: [{ position: { coin: 'BTC', szi: '0.1', positionValue: '8000.0' } }],
        });
      }
      return jsonResp({
        marginSummary: { accountValue: '100000.0' },
        assetPositions: [{ position: { coin: 'ETH', szi: '30', positionValue: '65000.0' } }],
      });
    }
    assert.notEqual(body.type, 'openOrders', '严禁调用不含 reduceOnly 的旧 openOrders 接口');
    if (body.type === 'frontendOpenOrders') {
      if (body.dex) return jsonResp([]);
      if (scenario === 'bunny_99x') {
        // 80 张接刀限价买单，每张 $83,799.8625 -> 总计 $6,703,989（98.927x TVL！）
        return jsonResp(Array.from({ length: 80 }, (_, idx) => ({
          oid: 1000 + idx,
          coin: 'BTC',
          side: 'B',
          limitPx: '83799.8625',
          sz: '1.0',
          reduceOnly: false,
        })));
      }
      if (scenario === 'openclaw_35x') {
        // 20 张接刀限价买单，每张 $68,259.35 -> 总计 $1,365,187（35.438x TVL！）
        return jsonResp(Array.from({ length: 20 }, (_, idx) => ({
          oid: 2000 + idx,
          coin: 'BTC',
          side: 'B',
          limitPx: '68259.35',
          sz: '1.0',
          reduceOnly: false,
        })));
      }
      if (scenario === 'watch_reduce_only') {
        // $120k 新增风险买单 + $500k reduceOnly 止盈减仓单（reduceOnly 不计入马丁加仓杠杆）
        return jsonResp([
          { oid: 3001, coin: 'ETH', side: 'B', limitPx: '2000', sz: '60', reduceOnly: false },
          { oid: 3002, coin: 'ETH', side: 'A', limitPx: '2500', sz: '200', reduceOnly: true },
        ]);
      }
      // corrupt_order：无法解析价格的损坏挂单行 -> L093 必须标为 incomplete
      return jsonResp([
        { oid: 4001, coin: 'BTC', side: 'B', limitPx: 'NOT_A_NUMBER', sz: '1.0' },
      ]);
    }
    return jsonResp([]);
  };

  const runAndRead = async (at: number) => {
    await syncHyperliquidAddress({
      store,
      address: SYNTH_TRADER_B,
      lookbackStartMs: NOW_MS - 30 * DAY_MS,
      now: () => at,
      fetcher,
      spacingMs: 0,
      includeCalibration: true,
    });
    return buildExternalArbReport({
      store,
      storeError: null,
      range: '30d',
      nowMs: at,
      inProgress: false,
      lastRunAt: at,
      globalCooldownUntil: 0,
      discoveredSources: [],
      dedupKeys: EMPTY_DEDUP,
    }).report;
  };

  const rep99 = await runAndRead(NOW_MS);
  const cal99 = rep99.calibration.hyperliquid[0]!;
  assert.equal(cal99.openOrderCount, 80);
  assert.equal(cal99.restingOpenOrdersUsd, 6_703_989);
  assert.ok(cal99.restingOrderMultiple !== null && cal99.restingOrderMultiple > 98.9);
  assert.ok(cal99.potentialLeverage !== null && cal99.potentialLeverage > 98.9);
  assert.equal(cal99.martingaleRisk, 'critical');
  assert.equal(rep99.calibration.hasMartingaleCritical, true);
  assert.ok(rep99.warnings.some(w => w.includes('高危马丁格尔挂单炸弹') && w.includes('80 张')));

  scenario = 'openclaw_35x';
  const rep35 = await runAndRead(NOW_MS + 10_000);
  const cal35 = rep35.calibration.hyperliquid[0]!;
  assert.equal(cal35.openOrderCount, 20);
  assert.equal(cal35.restingOpenOrdersUsd, 1_365_187);
  assert.ok(cal35.restingOrderMultiple !== null && cal35.restingOrderMultiple > 35.4 && cal35.restingOrderMultiple < 35.5);
  assert.ok(cal35.potentialLeverage !== null && cal35.potentialLeverage > 35.6);
  assert.equal(cal35.martingaleRisk, 'critical');

  scenario = 'watch_reduce_only';
  const repWatch = await runAndRead(NOW_MS + 20_000);
  const calWatch = repWatch.calibration.hyperliquid[0]!;
  assert.equal(calWatch.openOrderCount, 1);
  assert.equal(calWatch.restingOpenOrdersUsd, 120_000);
  assert.equal(calWatch.potentialLeverage, 1.85); // (65k + 120k) / 100k
  assert.equal(calWatch.martingaleRisk, 'watch');
  assert.equal(repWatch.calibration.hasMartingaleWatch, true);

  scenario = 'corrupt_order';
  const repCorrupt = await runAndRead(NOW_MS + 30_000);
  assert.equal(repCorrupt.calibration.hyperliquid[0]!.completeness, 'incomplete');
});

test('Lighter 2^48-k 全子账户树合并：拦截子号藏巨亏、剥离 trade_pnl 与 staking_pnl、还原公开池 (type=2/3) 真实净利并硬编码剔除零地址', async t => {
  const store = makeTmpStore(t);

  // 1. 纯函数验证公开池 (trade_pnl + trade_spot_pnl) - (inflow - outflow) 还原 vs 普通账户质押剥离
  const poolCalc = computeLighterPnlSeriesMetrics([
    { timestamp: NOW_MS - DAY_MS, trade_pnl: '480000', trade_spot_pnl: '0', inflow: '400000', outflow: '150000' },
    { timestamp: NOW_MS, trade_pnl: '523096', trade_spot_pnl: '1000', inflow: '407031', outflow: '200000' },
  ], 'public_pool');
  assert.deepEqual(poolCalc, {
    ok: true,
    role: 'public_pool',
    // (523096 + 1000) - (407031 - 200000) = 524096 - 207031 = 317065（绝不把 524096 日末 TVL 误当利润！）
    restoredNetPnlUsd: 317_065,
    rawEndTvlUsd: 524_096,
  });

  const mmCalc = computeLighterPnlSeriesMetrics([
    { timestamp: NOW_MS, trade_pnl: '502078.40', staking_pnl: '-323369.15' },
  ], 'main');
  assert.deepEqual(mmCalc, {
    ok: true,
    role: 'main',
    tradePnlUsd: 502_078.4,
    stakingPnlUsd: -323_369.15,
  });

  // 2. 直接传入零地址 0x000...000 必须零外网调用直接拦截
  let zeroFetchCount = 0;
  await syncLighterAddress({
    store,
    address: ZERO_EVM_ADDRESS,
    now: () => NOW_MS,
    fetcher: async () => {
      zeroFetchCount += 1;
      return jsonResp({});
    },
  });
  assert.equal(zeroFetchCount, 0);

  // 3. 全子账户树端到端：主号 #252055 刷连胜 (+$260k) + 8 个 2^48-k 子号藏巨亏 (-$1.80M) + 公开池 (type=3) + 混入零地址系统池 LLP 污染行
  const subBase = 2 ** 48 - 70_000;
  const subIndices = Array.from({ length: 8 }, (_, idx) => subBase + idx);
  let failOneSubPnl = false;

  const lighterFetcher: typeof fetch = async url => {
    const u = new URL(String(url));
    const path = u.pathname.split('/').at(-1);
    if (path === 'account') {
      assert.equal(u.searchParams.get('by'), 'l1_address');
      assert.equal(u.searchParams.get('active_only'), 'false');
      const cursor = u.searchParams.get('cursor');
      if (!cursor) {
        return jsonResp({
          code: 200,
          total: 12, // 1 主号 + 8 子号 + 2 公开池(type=2,3) + 1 零地址系统池 LLP
          next_cursor: 'page-2',
          accounts: [
            {
              account_index: 252055,
              account_type: 0,
              l1_address: SYNTH_TRADER_A,
              total_asset_value: '280000.00',
              positions: [{ market_id: 1, symbol: 'BTC', sign: 1, position: '1.0', position_value: '80000' }],
            },
            // 零地址系统池 LLP #281474976710654 污染行：必须硬编码剔除，严禁并入用户净值或池 TVL
            {
              account_index: 281_474_976_710_654,
              account_type: 3,
              l1_address: ZERO_EVM_ADDRESS,
              total_asset_value: '114500000.00',
              positions: [],
            },
            ...subIndices.slice(0, 4).map(idx => ({
              account_index: idx,
              account_type: 1,
              l1_address: SYNTH_TRADER_A,
              total_asset_value: '5000.00',
              positions: [{ market_id: 2, symbol: 'ETH', sign: -1, position: '10.0', position_value: '20000' }],
            })),
          ],
        });
      }
      return jsonResp({
        code: 200,
        total: 12,
        accounts: [
          ...subIndices.slice(4).map(idx => ({
            account_index: idx,
            account_type: 1,
            l1_address: SYNTH_TRADER_A,
            total_asset_value: '5000.00',
            positions: [],
          })),
          {
            account_index: 281_474_976_688_087,
            account_type: 3,
            l1_address: SYNTH_TRADER_A,
            total_asset_value: '523096.00',
            positions: [],
          },
          {
            account_index: 281_474_976_552_443,
            account_type: 2,
            l1_address: SYNTH_TRADER_A,
            total_asset_value: '70749.00',
            positions: [],
          },
        ],
      });
    }

    if (path === 'pnl') {
      const idx = Number(u.searchParams.get('value'));
      if (failOneSubPnl && idx === subIndices[5]) {
        return new Response('Internal Error', { status: 500 });
      }
      if (idx === 252055) {
        return jsonResp({
          code: 200,
          pnl: [{ timestamp: NOW_MS, trade_pnl: '260000.00', staking_pnl: '-120000.00' }],
        });
      }
      if (subIndices.includes(idx)) {
        // 每个子号实亏 -$225,000 -> 8 个子号共亏 -$1,800,000！
        return jsonResp({
          code: 200,
          pnl: [{ timestamp: NOW_MS, trade_pnl: '-225000.00', staking_pnl: '-5000.00' }],
        });
      }
      if (idx === 281_474_976_688_087) {
        return jsonResp({
          code: 200,
          pnl: [{ timestamp: NOW_MS, trade_pnl: '523096.00', trade_spot_pnl: '0', inflow: '406031.00', outflow: '200000.00' }],
        });
      }
      if (idx === 281_474_976_552_443) {
        return jsonResp({
          code: 200,
          pnl: [{ timestamp: NOW_MS, trade_pnl: '70749.00', trade_spot_pnl: '0', inflow: '61769.00', outflow: '10000.00' }],
        });
      }
    }
    return jsonResp({ code: 404 }, 404);
  };

  await syncLighterAddress({
    store,
    address: SYNTH_TRADER_A,
    venues: ['lighter'],
    lookbackStartMs: NOW_MS - 120 * DAY_MS,
    now: () => NOW_MS,
    fetcher: lighterFetcher,
    spacingMs: 0,
  });

  const rep = buildExternalArbReport({
    store,
    storeError: null,
    range: '90d',
    nowMs: NOW_MS,
    inProgress: false,
    lastRunAt: NOW_MS,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  }).report;

  assert.equal(rep.calibration.lighter.length, 1);
  const lt = rep.calibration.lighter[0]!;
  assert.equal(lt.completeness, 'complete');
  assert.equal(lt.mainAccountCount, 1);
  assert.equal(lt.subaccountCount, 8);
  assert.equal(lt.publicPoolCount, 2);
  assert.equal(lt.excludedZeroAddressCount, 1);
  // 个人全树净值 = 280,000 + 8 * 5,000 = 320,000（不含零地址 $114.5M 系统池，也不混淆公开池储户 TVL）
  assert.equal(lt.totalEquityUsd, 320_000);
  assert.equal(lt.publicPoolTvlUsd, 593_845);
  assert.equal(lt.mainTradePnlUsd, 260_000);
  assert.equal(lt.subaccountTradePnlUsd, -1_800_000);
  assert.equal(lt.mergedTradePnlUsd, -1_540_000);
  assert.equal(lt.mergedStakingPnlUsd, -160_000); // -120k + 8 * (-5k)
  // 公开池还原净利 = ((523096 - 206031) = 317065) + ((70749 - 51769) = 18980) = 336045
  assert.equal(lt.restoredPublicPoolNetPnlUsd, 336_045);
  assert.equal(lt.rawPublicPoolEndTvlUsd, 593_845);
  assert.equal(lt.subaccountLossConcealment, true);
  assert.equal(rep.calibration.hasSubaccountConcealment, true);
  assert.ok(rep.warnings.some(w => w.includes('子账户分片藏亏陷阱')));

  // 4. L093 失败路径：其中 1 个 2^48-k 子号 /pnl 500 报错 -> 必须标记 incomplete / partial
  failOneSubPnl = true;
  await syncLighterAddress({
    store,
    address: SYNTH_TRADER_A,
    venues: ['lighter'],
    lookbackStartMs: NOW_MS - 120 * DAY_MS,
    now: () => NOW_MS + 70_000,
    fetcher: lighterFetcher,
    spacingMs: 0,
    includeCalibration: true,
  });
  const partialLt = buildExternalArbReport({
    store,
    storeError: null,
    range: '90d',
    nowMs: NOW_MS + 70_000,
    inProgress: false,
    lastRunAt: NOW_MS + 70_000,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  }).report.calibration.lighter[0]!;
  assert.equal(partialLt.completeness, 'incomplete');
  assert.equal(partialLt.failedPnlAccountCount, 1);

  // 5. 账户树本轮限流：不得保留旧的 complete 校准，须降为 incomplete
  failOneSubPnl = false;
  await syncLighterAddress({
    store, address: SYNTH_TRADER_A, venues: ['lighter'], lookbackStartMs: NOW_MS - 120 * DAY_MS,
    now: () => NOW_MS + 140_000, fetcher: lighterFetcher, spacingMs: 0, includeCalibration: true,
  });
  assert.equal(store.listLighterCalibrations()[0]!.completeness, 'complete');
  await syncLighterAddress({
    store, address: SYNTH_TRADER_A, venues: ['lighter'], lookbackStartMs: NOW_MS - 120 * DAY_MS,
    now: () => NOW_MS + 400_000, spacingMs: 0, includeCalibration: true,
    fetcher: async () => jsonResp({ code: 23000, message: 'Too Many Requests' }, 429),
  });
  const staleLt = store.listLighterCalibrations()[0]!;
  assert.equal(staleLt.completeness, 'incomplete');
  assert.match(staleLt.incompleteReason ?? '', /上次快照/);
});

test('HL 校准限流与口径隔离：子树中途 429 写入 incomplete 并进入冷却，开头即限流时旧 complete 降级，校准缺口不降级 ANT 归因', async t => {
  const store = makeTmpStore(t);
  const subs = Array.from({ length: 6 }, (_, idx) => subAddrOf(100 + idx));
  let mode: 'ok' | 'mid429' | 'start429' = 'ok';
  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; user?: string };
    const user = body.user?.toLowerCase() ?? '';
    if (body.type === 'userFillsByTime') {
      return jsonResp([{
        tid: 7001, oid: 8001, coin: 'io:ANTH', side: 'A', px: '1600', sz: '1', closedPnl: '40',
        fee: '1', feeToken: 'USDC', time: NOW_MS - DAY_MS, hash: '0xhl_ant',
      }]);
    }
    if (body.type === 'userTwapSliceFills' || body.type === 'userFunding') return jsonResp([]);
    if (body.type === 'subAccounts') {
      if (mode === 'start429') return new Response('', { status: 429 });
      return jsonResp(subs.map(addr => ({
        subAccountUser: addr,
        clearinghouseState: { marginSummary: { accountValue: '100' }, assetPositions: [] },
        spotClearinghouseState: { balances: [] },
      })));
    }
    if (body.type === 'portfolio') {
      if (mode === 'mid429' && user === subs[3]) return new Response('', { status: 429 });
      return jsonResp([['allTime', { pnlHistory: [[NOW_MS, '10']] }]]);
    }
    assert.notEqual(body.type, 'openOrders', '严禁调用不含 reduceOnly 的旧 openOrders 接口');
    if (body.type === 'frontendOpenOrders') return jsonResp([]);
    return jsonResp({ marginSummary: { accountValue: '0' }, assetPositions: [], balances: [] });
  };
  const sync = (at: number) => syncHyperliquidAddress({
    store, address: SYNTH_TRADER_B, lookbackStartMs: NOW_MS - 30 * DAY_MS, now: () => at, fetcher, spacingMs: 0,
    includeCalibration: true,
  });
  const report = (at: number) => buildExternalArbReport({
    store, storeError: null, range: '30d', nowMs: at, inProgress: false, lastRunAt: at,
    globalCooldownUntil: 0, discoveredSources: [], dedupKeys: EMPTY_DEDUP,
  });
  const calKey = `hl:calibration:${addressHash(SYNTH_TRADER_B)}`;

  await sync(NOW_MS);
  assert.equal(store.listHlCalibrations()[0]!.completeness, 'complete');

  mode = 'mid429';
  await sync(NOW_MS + 120_000);
  const mid = store.listHlCalibrations()[0]!;
  assert.equal(mid.completeness, 'incomplete');
  assert.equal(mid.mergedAccountCount, 4, '主号 + 限流前 3 个子号');
  assert.equal(mid.failedSubaccountCount, 3, '限流子号及其后未读子号均计失败');
  assert.equal(store.getCursor(calKey)?.status, 'rate_limited');
  assert.ok((store.getCursor(calKey)?.cooldownUntil ?? 0) > NOW_MS + 120_000);

  // 校准流限流不得把 ANT 已实现归因降级为 partial，也不得在 ANT 提示中重复报「同步失败」
  const isolated = report(NOW_MS + 120_000);
  assert.equal(isolated.antRow.dataQuality, 'complete');
  assert.ok(!isolated.report.warningsByStrategy['ant-arb'].some(w => w.includes('上次同步')));
  assert.equal(isolated.report.calibration.hasIncompleteTrees, true);

  mode = 'ok';
  await sync(NOW_MS + 300_000);
  assert.equal(store.listHlCalibrations()[0]!.completeness, 'complete');
  mode = 'start429';
  await sync(NOW_MS + 600_000);
  const stale = store.listHlCalibrations()[0]!;
  assert.equal(stale.completeness, 'incomplete', 'subAccounts 即限流时旧 complete 快照必须降级');
  assert.match(stale.incompleteReason ?? '', /上次快照/);
});

test('Variational EIP-1167 PoolCreated 解码、零地址与脏字节剔除、区块窗口有界分页 L093 及 HL/Lighter<->Variational 跨所闭环归因', async t => {
  // 1. 严格校验 20 字节非零 ABI 地址解码：剔除零地址、高 12 字节非零脏数、截断串
  assert.equal(decodeStrictAbiEvmAddress(padEvmAddressTopic(SYNTH_POOL_A)), SYNTH_POOL_A);
  assert.equal(decodeStrictAbiEvmAddress(`0x${'0'.repeat(64)}`), null, '零地址必须剔除');
  assert.equal(
    decodeStrictAbiEvmAddress(`0x000000000000000000000001${SYNTH_POOL_A.slice(2)}`),
    null,
    '高 12 字节含非零脏位必须拒绝（非合法 20 字节 EVM 地址）',
  );
  assert.equal(decodeStrictAbiEvmAddress('0x1234'), null);

  const wordZero = '0'.repeat(64);
  const wordPoolA = padEvmAddressTopic(SYNTH_POOL_A).slice(2);
  const wordPoolB = padEvmAddressTopic(SYNTH_POOL_B).slice(2);
  const wordTraderA = padEvmAddressTopic(SYNTH_TRADER_A).slice(2);
  const wordOlp = padEvmAddressTopic(VARIATIONAL_CORE_OLP_VAULT).slice(2);
  const wordUsdc = padEvmAddressTopic(ARBITRUM_USDC_ADDRESS).slice(2);

  // 布局 A：Arbitrum 真实 5-word 非索引 PoolCreated (word1=pool, word4=trader)
  const canonicalLog = {
    address: VARIATIONAL_FACTORY_ADDRESS,
    topics: [VARIATIONAL_POOL_CREATED_TOPIC0],
    data: `0x${wordZero}${wordPoolA}${wordUsdc}${wordOlp}${wordTraderA}`,
    blockNumber: '0x11e1a300', // 300,000,000
    transactionHash: `0x${'a1'.repeat(32)}`,
  };
  const decodedCanonical = decodeVariationalPoolCreatedLog(canonicalLog, SYNTH_TRADER_A);
  assert.deepEqual(decodedCanonical, {
    poolAddress: SYNTH_POOL_A,
    traderAddress: SYNTH_TRADER_A,
    blockNumber: 300_000_000,
    txHash: `0x${'a1'.repeat(32)}`,
  });
  assert.equal(decodeVariationalPoolCreatedLog(canonicalLog, SYNTH_TRADER_B), null, '不同交易员不得串池');

  // 布局 B：索引 topic + data 工厂变体 PoolCreated(address indexed trader, address pool)
  const indexedLog = {
    address: VARIATIONAL_FACTORY_ADDRESS,
    topics: [VARIATIONAL_POOL_CREATED_TOPIC0, `0x${wordTraderA}`],
    data: `0x${wordPoolB}`,
    blockNumber: 300_000_123,
    transactionHash: `0x${'b2'.repeat(32)}`,
  };
  assert.equal(decodeVariationalPoolCreatedLog(indexedLog, SYNTH_TRADER_A)?.poolAddress, SYNTH_POOL_B);

  // 拒绝零地址池、非工厂地址、reorg removed 日志与自身回环
  assert.equal(decodeVariationalPoolCreatedLog({
    ...canonicalLog,
    data: `0x${wordZero}${wordZero}${wordUsdc}${wordOlp}${wordTraderA}`,
  }, SYNTH_TRADER_A), null, '零地址池必须拒绝');
  assert.equal(decodeVariationalPoolCreatedLog({
    ...canonicalLog,
    address: SYNTH_TRADER_B,
  }, SYNTH_TRADER_A), null, '非 Variational 工厂合约发出的伪造事件必须拒绝');
  assert.equal(decodeVariationalPoolCreatedLog({
    ...canonicalLog,
    removed: true,
  }, SYNTH_TRADER_A), null, '重组移除的日志必须拒绝');

  // 2. 有界区块窗口分页 L093 + RPC 超时恢复 + Core OLP Vault 跨所闭环对账
  const dir = mkdtempSync(join(tmpdir(), 'tp-var-coord-'));
  const store = new ExternalArbStore(join(dir, EXTERNAL_ARB_DB_FILE));
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const poolTopicA = padEvmAddressTopic(SYNTH_POOL_A);
  const traderTopicA = padEvmAddressTopic(SYNTH_TRADER_A);
  const olpTopic = padEvmAddressTopic(VARIATIONAL_CORE_OLP_VAULT);
  const distTopic = padEvmAddressTopic(VARIATIONAL_DISTRIBUTOR);
  const zeroTopic = `0x${'0'.repeat(64)}`;

  let simulateRpcTimeout = false;
  const arbHeadBlock = 2_500;

  const arbFetcher: typeof fetch = async (url, init) => {
    assert.equal(String(url), ARBITRUM_PUBLIC_RPC_URL);
    if (simulateRpcTimeout) {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('TimeoutError')), { once: true });
      });
    }
    const req = JSON.parse(String(init?.body ?? '{}')) as {
      method: string;
      params?: Array<Record<string, unknown>>;
    };
    if (req.method === 'eth_blockNumber') {
      return jsonResp({ jsonrpc: '2.0', id: 1, result: `0x${arbHeadBlock.toString(16)}` });
    }
    if (req.method === 'eth_getLogs') {
      const flt = req.params?.[0] ?? {};
      const fromB = Number.parseInt(String(flt.fromBlock).slice(2), 16);
      const toB = Number.parseInt(String(flt.toBlock).slice(2), 16);
      const addr = String(flt.address ?? '').toLowerCase();
      const topics = (flt.topics as Array<string | null> | undefined) ?? [];

      if (addr === VARIATIONAL_FACTORY_ADDRESS) {
        if (fromB <= 1_200 && 1_200 <= toB) {
          return jsonResp({
            jsonrpc: '2.0',
            id: 1,
            result: [{
              address: VARIATIONAL_FACTORY_ADDRESS,
              topics: [VARIATIONAL_POOL_CREATED_TOPIC0],
              data: `0x${wordZero}${wordPoolA}${wordUsdc}${wordOlp}${wordTraderA}`,
              blockNumber: `0x${(1_200).toString(16)}`,
              transactionHash: `0x${'c1'.repeat(32)}`,
            }],
          });
        }
        return jsonResp({ jsonrpc: '2.0', id: 1, result: [] });
      }

      if (addr === ARBITRUM_USDC_ADDRESS) {
        const isInflow = topics[2] === poolTopicA;
        const isOutflow = topics[1] === poolTopicA;
        const logs: unknown[] = [];

        if (isInflow && fromB <= 1_300 && 1_300 <= toB) {
          // 用户充值 $709,000 USDC
          logs.push({
            address: ARBITRUM_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC0, traderTopicA, poolTopicA],
            data: usdcHex(709_000),
            blockNumber: `0x${(1_300).toString(16)}`,
            logIndex: '0x0',
            transactionHash: `0x${'d1'.repeat(32)}`,
          });
          // 零地址伪造 Mint 污染流：必须被硬编码剔除
          logs.push({
            address: ARBITRUM_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC0, zeroTopic, poolTopicA],
            data: usdcHex(9_999_999),
            blockNumber: `0x${(1_301).toString(16)}`,
            logIndex: '0x1',
            transactionHash: `0x${'d2'.repeat(32)}`,
          });
        }
        if (isInflow && fromB <= 1_800 && 1_800 <= toB) {
          // Core OLP Vault 盈利结算转入 $350,000.05 + Distributor 结算 $38,130.00 = $388,130.05
          logs.push({
            address: ARBITRUM_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC0, olpTopic, poolTopicA],
            data: usdcHex(350_000.05),
            blockNumber: `0x${(1_800).toString(16)}`,
            logIndex: '0x2',
            transactionHash: `0x${'d3'.repeat(32)}`,
          });
          logs.push({
            address: ARBITRUM_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC0, distTopic, poolTopicA],
            data: usdcHex(38_130.00),
            blockNumber: `0x${(1_850).toString(16)}`,
            logIndex: '0x3',
            transactionHash: `0x${'d4'.repeat(32)}`,
          });
        }
        if (isOutflow && fromB <= 2_300 && 2_300 <= toB) {
          // 向 Core OLP Vault 支付对冲亏损结算 $100,000 -> OLP 净结算 = +$288,130.05
          logs.push({
            address: ARBITRUM_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC0, poolTopicA, olpTopic],
            data: usdcHex(100_000),
            blockNumber: `0x${(2_300).toString(16)}`,
            logIndex: '0x4',
            transactionHash: `0x${'d5'.repeat(32)}`,
          });
          // 用户提现 $990,000 -> 池内留存保证金 = (709,000 - 990,000) + 288,130.05 = $7,130.05
          logs.push({
            address: ARBITRUM_USDC_ADDRESS,
            topics: [ERC20_TRANSFER_TOPIC0, poolTopicA, traderTopicA],
            data: usdcHex(990_000),
            blockNumber: `0x${(2_350).toString(16)}`,
            logIndex: '0x5',
            transactionHash: `0x${'d6'.repeat(32)}`,
          });
        }
        return jsonResp({ jsonrpc: '2.0', id: 1, result: logs });
      }
    }
    return jsonResp({ jsonrpc: '2.0', id: 1, result: [] });
  };

  // 第 1 轮：窗口大小 500 块，每轮最多 2 个窗口（扫描 [1000..1999] 未到 head 2500 -> L093 必须标 incomplete / partial）
  await syncVariationalSettlementPool({
    store,
    address: SYNTH_TRADER_A,
    startBlock: 1_000,
    blockWindowSize: 500,
    maxWindowsPerRun: 2,
    spacingMs: 0,
    now: () => NOW_MS,
    fetcher: arbFetcher,
  });

  const partialPools = store.listVariationalPools(addressHash(SYNTH_TRADER_A));
  assert.equal(partialPools.length, 1);
  assert.equal(partialPools[0]!.poolAddress, SYNTH_POOL_A);
  assert.equal(partialPools[0]!.completeness, 'incomplete');
  assert.equal(store.getCursor(`variational:arb:${addressHash(SYNTH_TRADER_A)}`)?.status, 'partial');

  // 第 2 轮：模拟 RPC 超时（50ms）-> 保留已发现结算池并维持 incomplete / error，绝不崩溃或谎称完整
  simulateRpcTimeout = true;
  await syncVariationalSettlementPool({
    store,
    address: SYNTH_TRADER_A,
    startBlock: 1_000,
    blockWindowSize: 500,
    maxWindowsPerRun: 2,
    requestTimeoutMs: 60,
    spacingMs: 0,
    now: () => NOW_MS + 10_000,
    fetcher: arbFetcher,
  });
  assert.equal(store.getCursor(`variational:arb:${addressHash(SYNTH_TRADER_A)}`)?.status, 'error');
  assert.equal(store.listVariationalPools(addressHash(SYNTH_TRADER_A))[0]!.completeness, 'incomplete');

  // 第 3 轮：RPC 恢复，续读 [2000..2500] 闭合区块窗口，同时配合同 0x 地址 HL 与 Lighter 校准数据完成跨所闭环归因
  simulateRpcTimeout = false;
  await syncVariationalSettlementPool({
    store,
    address: SYNTH_TRADER_A,
    startBlock: 1_000,
    blockWindowSize: 500,
    maxWindowsPerRun: 2,
    spacingMs: 0,
    now: () => NOW_MS + 20_000,
    fetcher: arbFetcher,
  });

  const wHash = addressHash(SYNTH_TRADER_A);
  store.upsertHlCalibration({
    walletHash: wHash,
    accountRef: maskEvmAddress(SYNTH_TRADER_A),
    completeness: 'complete',
    incompleteReason: null,
    subaccountCount: 2,
    mergedAccountCount: 3,
    failedSubaccountCount: 0,
    combinedAllTimePnlUsd: -180_000, // HL 空头对冲腿单边账面亏损 -$180,000
    perpAllTimePnlUsd: -180_000,
    calibratedNetPnlUsd: -180_000,
    mtmIllusionDeltaUsd: 0,
    spotPerpIllusion: false,
    matchedSpotPerpPairs: [],
    equityUsd: 950_000,
    spotStableUsd: 0,
    spotNonStableUsd: 0,
    mainPerpEquityUsd: 950_000,
    hip3EquityUsd: 0,
    liveLongUsd: 0,
    liveShortUsd: 500_000,
    liveGrossPositionUsd: 500_000,
    openOrderCount: 4,
    restingOpenOrdersUsd: 80_000,
    restingOrderMultiple: 0.0842,
    potentialLeverage: 0.6105,
    martingaleRisk: 'none',
    observedAt: NOW_MS + 20_000,
  });
  store.upsertLighterCalibration({
    walletHash: wHash,
    accountRef: maskEvmAddress(SYNTH_TRADER_A),
    completeness: 'complete',
    incompleteReason: null,
    mainAccountCount: 1,
    subaccountCount: 2,
    publicPoolCount: 0,
    excludedZeroAddressCount: 0,
    failedPnlAccountCount: 0,
    totalEquityUsd: 400_000,
    publicPoolTvlUsd: 0,
    liveLongUsd: 0,
    liveShortUsd: 200_000,
    liveGrossPositionUsd: 200_000,
    mainTradePnlUsd: 41_869.95,
    subaccountTradePnlUsd: 0,
    mergedTradePnlUsd: 41_869.95,
    mergedStakingPnlUsd: -12_000,
    restoredPublicPoolNetPnlUsd: null,
    rawPublicPoolEndTvlUsd: null,
    subaccountLossConcealment: false,
    observedAt: NOW_MS + 20_000,
  });

  const closedLoopReport = buildExternalArbReport({
    store,
    storeError: null,
    range: '90d',
    nowMs: NOW_MS + 20_000,
    inProgress: false,
    lastRunAt: NOW_MS + 20_000,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  }).report;

  assert.equal(closedLoopReport.calibration.variationalPools.length, 1);
  const vp = closedLoopReport.calibration.variationalPools[0]!;
  assert.equal(vp.maskedPoolAddress, maskEvmAddress(SYNTH_POOL_A));
  assert.equal(vp.completeness, 'complete');
  assert.equal(vp.txCount, 5); // 零地址伪造 Mint 已剔除，且重叠窗口去重零双计
  assert.equal(vp.userDepositUsdc, 709_000);
  assert.equal(vp.userWithdrawUsdc, 990_000);
  assert.equal(vp.olpSettleInUsdc, 388_130.05);
  assert.equal(vp.olpSettleOutUsdc, 100_000);
  assert.equal(vp.olpNetSettlementUsdc, 288_130.05);
  assert.equal(vp.estimatedPoolBalanceUsdc, 7_130.05);
  // 跨所闭环净收益 = HL (-180,000) + Lighter 纯交易 (+41,869.95) + Variational OLP 结算 (+288,130.05) = +$150,000.00！
  assert.equal(vp.crossVenueClosedLoopNetUsd, 150_000);
  assert.equal(vp.crossVenueCompleteness, 'complete');
  assert.ok(!JSON.stringify(closedLoopReport).includes(SYNTH_POOL_A), '对外报表仅暴露脱敏结算池地址');

  // 3. 验证前端纯模型辅助函数（analytics-model.ts）与观察地址删除级联清理
  const summaryCounts = summarizeCalibrationCounts(closedLoopReport.calibration);
  assert.deepEqual(summaryCounts, {
    totalItems: 3,
    hlCount: 1,
    lighterCount: 1,
    variationalPoolCount: 1,
    riskAlertCount: 0,
  });
  assert.equal(classifyMartingaleRisk(98.93), 'critical');
  assert.equal(classifyMartingaleRisk(2.1), 'watch');
  assert.equal(classifyMartingaleRisk(1.1), 'none');
  assert.equal(formatLeverageMultiple(98.927), '98.93x');
  assert.equal(MARTINGALE_RISK_LABELS.critical, '高危马丁警告 (>3.0x)');
  assert.equal(COMPLETENESS_LABELS.incomplete, '部分残缺 (L093)');

  const coord = createExternalArbCoordinator({
    dbPath: join(dir, EXTERNAL_ARB_DB_FILE),
    now: () => NOW_MS + 30_000,
    fetcher: async () => jsonResp([]),
  });
  try {
    const w = coord.addWatchWallet({
      address: SYNTH_TRADER_A,
      label: '跨所套利观察号',
      scopes: ['evm', 'hyperliquid', 'lighter'],
    });
    await coord.deleteWatchWallet({ id: w.id });
    const afterDelete = (await coord.readReport('30d')).report;
    assert.equal(afterDelete.calibration.hyperliquid.length, 0);
    assert.equal(afterDelete.calibration.lighter.length, 0);
    assert.equal(afterDelete.calibration.variationalPools.length, 0);
  } finally {
    await coord.drainClose();
  }
});

test('R3 [P1-3a] HL frontendOpenOrders 全子盘扫描：精准剔除主盘/HIP-3 reduceOnly 止损单、汇总 xyz/io/para 马丁网格挂单，且任一子盘失败按 L093 标 incomplete', async t => {
  const store = makeTmpStore(t);
  const queriedOpenOrderDexes: string[] = [];
  let failParaOpenOrders = false;

  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; user?: string; dex?: string };
    assert.notEqual(body.type, 'openOrders', '必须全量使用含 reduceOnly 字段的 frontendOpenOrders');
    if (body.type === 'userFillsByTime' || body.type === 'userTwapSliceFills' || body.type === 'userFunding') {
      return jsonResp([]);
    }
    if (body.type === 'portfolio') {
      return jsonResp([['allTime', { pnlHistory: [[NOW_MS, '8500.0']] }]]);
    }
    if (body.type === 'subAccounts') return jsonResp(null);
    if (body.type === 'spotClearinghouseState') return jsonResp({ balances: [] });
    if (body.type === 'clearinghouseState') {
      if (!body.dex) {
        return jsonResp({ marginSummary: { accountValue: '60000.0' }, assetPositions: [] });
      }
      if (body.dex === 'xyz') {
        return jsonResp({ marginSummary: { accountValue: '40000.0' }, assetPositions: [] });
      }
      return jsonResp({ marginSummary: { accountValue: '0' }, assetPositions: [] });
    }
    if (body.type === 'frontendOpenOrders') {
      queriedOpenOrderDexes.push(body.dex ?? 'main');
      if (!body.dex) {
        // 主盘：$20k 新增限价买单 + $800k reduceOnly 止损/止盈单（严禁误计入马丁加仓敞口）
        return jsonResp([
          { oid: 9001, coin: 'BTC', side: 'B', limitPx: '80000', sz: '0.25', reduceOnly: false },
          { oid: 9002, coin: 'BTC', side: 'A', limitPx: '100000', sz: '8.0', reduceOnly: true, isPositionTpsl: true },
        ]);
      }
      if (body.dex === 'xyz') {
        // HIP-3 xyz 子盘：$320k 马丁网格接刀单 + $150k reduceOnly 平仓单
        return jsonResp([
          { oid: 9101, coin: 'xyz:NVDA', side: 'B', limitPx: '160', sz: '2000', reduceOnly: false },
          { oid: 9102, coin: 'xyz:NVDA', side: 'A', limitPx: '200', sz: '750', reduceOnly: true },
        ]);
      }
      if (body.dex === 'io') {
        // HIP-3 io 子盘：$80k 新增限价买单
        return jsonResp([
          { oid: 9201, coin: 'io:ANTH', side: 'B', limitPx: '1600', sz: '50', reduceOnly: false },
        ]);
      }
      if (body.dex === 'para') {
        if (failParaOpenOrders) {
          return new Response('Bad Gateway', { status: 502 });
        }
        return jsonResp([]);
      }
    }
    return jsonResp([]);
  };

  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher,
    spacingMs: 0,
    includeCalibration: true,
  });

  assert.deepEqual(queriedOpenOrderDexes, ['main', 'xyz', 'io', 'para']);
  const cal = store.listHlCalibrations()[0]!;
  assert.equal(cal.completeness, 'complete');
  assert.equal(cal.equityUsd, 100_000);
  // 仅计入 3 张非 reduceOnly 新增挂单：$20k (main) + $320k (xyz) + $80k (io) = $420,000（剔除 $950k reduceOnly 单）
  assert.equal(cal.openOrderCount, 3);
  assert.equal(cal.restingOpenOrdersUsd, 420_000);
  assert.equal(cal.potentialLeverage, 4.2);
  assert.equal(cal.martingaleRisk, 'critical');

  // 失败路径：HIP-3 para 子盘 frontendOpenOrders 502 -> 必须置 acctOk=false 并降级为 incomplete（L093）
  failParaOpenOrders = true;
  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS + 60_000,
    fetcher,
    spacingMs: 0,
    includeCalibration: true,
  });
  const degraded = store.listHlCalibrations()[0]!;
  assert.equal(degraded.completeness, 'incomplete');
  assert.match(degraded.incompleteReason ?? '', /挂单子接口读取不完整/);
});

test('R3 [P1-3b] 后续校准轮次 429 / TimeoutError 早退 L093 降级：HL 前置流限流或超时、Lighter /pnl 循环超时中断均须降级旧 complete 快照', async t => {
  const store = makeTmpStore(t);

  // 1. Hyperliquid：首轮完整校准为 complete -> 超过 30 分钟后常规自动轮次（不传 includeCalibration）在 fills 遇 429 早退，或遇总预算 TimeoutError 早退
  let hlMode: 'ok' | 'fills429' | 'twapTimeout' = 'ok';
  const hlFetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
    if (body.type === 'userFillsByTime') {
      if (hlMode === 'fills429') return new Response('Too Many Requests', { status: 429 });
      return jsonResp([]);
    }
    if (body.type === 'userTwapSliceFills') {
      if (hlMode === 'twapTimeout') {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('TimeoutError')), { once: true });
        });
      }
      return jsonResp([]);
    }
    if (body.type === 'userFunding' || body.type === 'frontendOpenOrders') return jsonResp([]);
    if (body.type === 'portfolio') {
      return jsonResp([['allTime', { pnlHistory: [[NOW_MS, '12500.0']] }]]);
    }
    if (body.type === 'subAccounts') return jsonResp(null);
    return jsonResp({ marginSummary: { accountValue: '80000.0' }, assetPositions: [], balances: [] });
  };

  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: NOW_MS - 30 * DAY_MS,
    now: () => NOW_MS,
    fetcher: hlFetcher,
    spacingMs: 0,
  });
  assert.equal(store.listHlCalibrations()[0]!.completeness, 'complete');

  // 31 分钟后（!calibrationFresh，且不传 includeCalibration 模拟自动后台轮次）：hl:fills 直接 429 早退 -> 必须把旧 complete 降为 incomplete
  const t1 = NOW_MS + 31 * 60_000;
  hlMode = 'fills429';
  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: t1 - 30 * DAY_MS,
    now: () => t1,
    fetcher: hlFetcher,
    spacingMs: 0,
  });
  const hlAfter429 = store.listHlCalibrations()[0]!;
  assert.equal(hlAfter429.completeness, 'incomplete');
  assert.match(hlAfter429.incompleteReason ?? '', /429|限流/);
  assert.equal(hlAfter429.calibratedNetPnlUsd, 12_500, '保留上次快照数值但严禁伪称 complete');

  // 恢复 complete 后，再次过 31 分钟在 twap 阶段命中外层 SYNC_DEADLINE_MS TimeoutError 早退 -> 必须把旧 complete 降为 incomplete
  const t2 = t1 + 31 * 60_000;
  hlMode = 'ok';
  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: t2 - 30 * DAY_MS,
    now: () => t2,
    fetcher: hlFetcher,
    spacingMs: 0,
  });
  assert.equal(store.listHlCalibrations()[0]!.completeness, 'complete');

  const t3 = t2 + 31 * 60_000;
  hlMode = 'twapTimeout';
  const hlDeadlineSignal = anySignal([], 25);
  await syncHyperliquidAddress({
    store,
    address: SYNTH_TRADER_A,
    lookbackStartMs: t3 - 30 * DAY_MS,
    now: () => t3,
    fetcher: hlFetcher,
    spacingMs: 0,
    signal: hlDeadlineSignal,
  });
  const hlAfterTimeout = store.listHlCalibrations()[0]!;
  assert.equal(hlAfterTimeout.completeness, 'incomplete');
  assert.match(hlAfterTimeout.incompleteReason ?? '', /超时/);

  // 2. Lighter：首轮主号 + 2^48-k 子号完整校准为 complete -> 超过 30 分钟后在 /pnl 循环第 2 户命中 SYNC_DEADLINE_MS TimeoutError 中断
  const subIdx = 2 ** 48 - 1234;
  let lighterTimeoutOnSubPnl = false;
  const lighterFetcher: typeof fetch = async (url, init) => {
    const u = new URL(String(url));
    const path = u.pathname.split('/').at(-1);
    if (path === 'account') {
      return jsonResp({
        code: 200,
        total: 2,
        accounts: [
          {
            account_index: 1001,
            account_type: 0,
            l1_address: SYNTH_TRADER_B,
            total_asset_value: '50000.00',
            positions: [],
          },
          {
            account_index: subIdx,
            account_type: 1,
            l1_address: SYNTH_TRADER_B,
            total_asset_value: '10000.00',
            positions: [],
          },
        ],
      });
    }
    if (path === 'pnl') {
      const idx = Number(u.searchParams.get('value'));
      if (idx === 1001) {
        return jsonResp({
          code: 200,
          pnl: [{ timestamp: NOW_MS, trade_pnl: '60000.00', staking_pnl: '0' }],
        });
      }
      if (idx === subIdx) {
        if (lighterTimeoutOnSubPnl) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('TimeoutError')), { once: true });
          });
        }
        return jsonResp({
          code: 200,
          pnl: [{ timestamp: NOW_MS, trade_pnl: '-250000.00', staking_pnl: '0' }],
        });
      }
    }
    return jsonResp({ code: 404 }, 404);
  };

  await syncLighterAddress({
    store,
    address: SYNTH_TRADER_B,
    venues: ['lighter'],
    lookbackStartMs: NOW_MS - 90 * DAY_MS,
    now: () => NOW_MS,
    fetcher: lighterFetcher,
    spacingMs: 0,
  });
  const ltInitial = store.listLighterCalibrations()[0]!;
  assert.equal(ltInitial.completeness, 'complete');
  assert.equal(ltInitial.mergedTradePnlUsd, -190_000);
  assert.equal(ltInitial.subaccountLossConcealment, true);

  // 31 分钟后（!pnlFresh，不传 includeCalibration）：主号 #1001 /pnl 读完后，在子号 /pnl 遇外层 SYNC_DEADLINE_MS TimeoutError
  const ltNextAt = NOW_MS + 31 * 60_000;
  lighterTimeoutOnSubPnl = true;
  const ltDeadlineSignal = anySignal([], 25);
  await syncLighterAddress({
    store,
    address: SYNTH_TRADER_B,
    venues: ['lighter'],
    lookbackStartMs: ltNextAt - 90 * DAY_MS,
    now: () => ltNextAt,
    fetcher: lighterFetcher,
    spacingMs: 0,
    signal: ltDeadlineSignal,
  });

  const ltAfterTimeout = store.listLighterCalibrations()[0]!;
  assert.equal(ltAfterTimeout.completeness, 'incomplete', '超时中断严禁保留旧 complete 状态');
  assert.match(ltAfterTimeout.incompleteReason ?? '', /超时/);
  // 且必须保留上次完整快照已识别出的子号藏亏 (-$190,000 / true)，不得被超时前半截主号 (+$60,000) 覆盖洗白！
  assert.equal(ltAfterTimeout.mergedTradePnlUsd, -190_000);
  assert.equal(ltAfterTimeout.subaccountLossConcealment, true);
  assert.equal(store.getCursor(`lighter:pnl:${addressHash(SYNTH_TRADER_B)}`)?.status, 'error');

  const finalReport = buildExternalArbReport({
    store,
    storeError: null,
    range: '30d',
    nowMs: ltNextAt,
    inProgress: false,
    lastRunAt: ltNextAt,
    globalCooldownUntil: 0,
    discoveredSources: [],
    dedupKeys: EMPTY_DEDUP,
  }).report;
  assert.equal(finalReport.calibration.hasIncompleteTrees, true);
});
