// 币种阶段与见顶见底研判（tokenRegime）核心单元测试：
// 覆盖 6 阶段状态机 + 防抖 + 0 延迟高危派发例外、同集合按币 OI 防缺腿误报、CEX 内部归集剔除、
// L214 续录保护、Blockscout 401/429 冷却降级 RPC Multicall3、SQLite 损坏降级、会话鉴权与只读令牌读写边界。
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { encodeAddress, encodeCall, encodeUint256 } from '../src/apyx/abi.ts';
import { ContractError } from '../src/contracts.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { createReadTokens, READ_SCOPES, READ_TOKEN_FILE } from '../src/read-token.ts';
import { READ_VERSION, ReadViewCache } from '../src/read-view.ts';
import { readViewReply } from '../src/read-view-server.ts';
import { createTokenRegimeClients } from '../src/token-regime/clients.ts';
import { BUILTIN_CEX_SEEDS, TOKEN_REGIME_DB_FILE, validBlockscoutUrl } from '../src/token-regime/contracts.ts';
import { createTokenRegimeFeed } from '../src/token-regime/feed.ts';
import { tokenRegimeHttp } from '../src/token-regime/http.ts';
import { createTokenRegimeStore } from '../src/token-regime/store.ts';
import {
  applyRegimeDebounce,
  classifyTransferFlow,
  compareSameVenueOi,
  evaluateTokenRegime,
  type RegimeEvaluationInput,
} from '../src/token-regime/types.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { createHarness } from './harness.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { withTempDir } from './helpers/temp-dir.ts';

function baseEvalInput(overrides: Partial<RegimeEvaluationInput> = {}): RegimeEvaluationInput {
  return {
    symbol: 'TEST',
    now: Date.UTC(2026, 11, 11, 12, 0, 0),
    price: 1.0,
    pricePercentile14d: 50,
    drawdownFromHighPct: 10,
    gainFromLowPct: 30,
    change1hPct: 0.5,
    change24hPct: 1.0,
    change7dPct: 5.0,
    aboveShortMa: true,
    historyBarsCount: 48,
    oiSharedVenues: ['binance', 'okx'],
    oiChange1hPct: 1,
    oiChange4hPct: 2,
    oiChange24hPct: 4,
    fundingRate8h: 0.0001,
    fundingPrev4hAvg8h: 0.0001,
    fundingSpreadAnnPct: 10,
    fundingVenueCount: 3,
    hasOnchainBinding: true,
    flowCoverage: {
      from: Date.UTC(2026, 11, 10, 12), through: Date.UTC(2026, 11, 11, 12),
      complete1h: true, complete24h: true, detail: '完整',
    },
    cexInflow24hUsd: 20_000,
    cexNetInflow24hUsd: 5_000,
    cexInflow1hUsd: 0,
    mmOrTreasuryInflow24hUsd: 0,
    internalCexRebalanceCount24h: 0,
    top10HolderPct: 48,
    dexSellShareH1: 0.48,
    dexLiquidityChange24hPct: 1,
    tvlFdvRatio: 0.15,
    realUnlock7dTokens: 0,
    realUnlock7dPct: null,
    nominalUnlock7dTokens: 0,
    realUnlockRecipientOutflowUsd: 0,
    ...overrides,
  };
}

test('6 阶段状态机：精准识别全部 6 阶段 + 样本不足 + 假内部解锁不计外部抛压', () => {
  // 0. 样本不足
  const insuff = evaluateTokenRegime(baseEvalInput({ pricePercentile14d: null, historyBarsCount: 2 }));
  assert.equal(insuff.candidate, 'insufficient_data');

  // 1. 高位派发预警（大额充所 + 同集合 OI 骤降 => urgentDistribution=true）
  const dist = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 82,
    aboveShortMa: false,
    change24hPct: -1.2,
    oiChange4hPct: -16.5,
    cexNetInflow24hUsd: 320_000,
    mmOrTreasuryInflow24hUsd: 280_000,
    internalCexRebalanceCount24h: 3,
    nominalUnlock7dTokens: 5_000_000,
  }));
  assert.equal(dist.candidate, 'distribution_warning');
  assert.equal(dist.urgentDistribution, true);
  assert.ok(dist.evidences.some(e => e.summary.includes('已剔除 3 笔 CEX 内部归集')));
  assert.ok(dist.evidences.some(e => e.stance === 'neutral' && e.summary.includes('假内部解锁')));

  // 2. 高位洗盘（高位回撤但无充所、无坍塌）
  const wash = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 70,
    drawdownFromHighPct: 14,
    cexNetInflow24hUsd: -20_000,
    oiChange4hPct: -2,
    fundingRate8h: 0.00008,
  }));
  assert.equal(wash.candidate, 'high_washout');

  // 3. 控盘主升（突破上行 + 同集合 OI 抬升 + 无充所）
  const markup = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 78,
    drawdownFromHighPct: 2,
    change24hPct: 9.5,
    change7dPct: 28,
    aboveShortMa: true,
    oiChange24hPct: 18,
    cexNetInflow24hUsd: -110_000,
    fundingRate8h: 0.00012,
  }));
  assert.equal(markup.candidate, 'controlled_markup');

  // 4. 筑底/轧空温床（低位 + 深负费率 + OI 逆势上升）
  const squeeze = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 18,
    drawdownFromHighPct: 45,
    change24hPct: 0.8,
    fundingRate8h: -0.00065,
    oiChange24hPct: 19.4,
    cexNetInflow24hUsd: -95_000,
  }));
  assert.equal(squeeze.candidate, 'accumulation_squeeze');

  // 5. 脉冲反抽（低位急拉 + OI 明显下降 + 充所/卖压）
  const bounce = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 35,
    drawdownFromHighPct: 38,
    change24hPct: 12.4,
    oiChange4hPct: -8.5,
    dexSellShareH1: 0.64,
  }));
  assert.equal(bounce.candidate, 'dead_cat_bounce');

  // 6. 阴跌寻底（仅中低位弱势下行或无共振钝化）
  const down = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 12,
    drawdownFromHighPct: 60,
    change24hPct: -4.5,
    change7dPct: -22,
    aboveShortMa: false,
    oiChange24hPct: -4,
    fundingRate8h: -0.00005,
  }));
  assert.equal(down.candidate, 'downtrend_bottoming');
});

test('状态机高位与主升死区不变量：BTW/CAP 实盘案例绝不落入阴跌寻底且保留冲突警示', () => {
  // 1. 复现 BTW 实盘：14d 分位 100%、24h +81.8%、OI +4.4%（温和抬升）、负费率 -0.012%、CEX 净流出 -$23.6k
  const btw = evaluateTokenRegime(baseEvalInput({
    symbol: 'BTW',
    pricePercentile14d: 100,
    drawdownFromHighPct: 0,
    gainFromLowPct: 120,
    change24hPct: 81.8,
    aboveShortMa: true,
    oiChange24hPct: 4.4,
    oiChange4hPct: 2.1,
    fundingRate8h: -0.00012,
    cexNetInflow24hUsd: -23_600,
    dexSellShareH1: 0.464,
  }));
  assert.equal(btw.candidate, 'controlled_markup');
  assert.ok(btw.evidences.some(e => e.id === 'perp-markup-neg-funding'), '负费率拉升应提示轧空延续燃料');

  // 2. 复现 CAP 实盘：14d 分位 82%、24h +29.9%、OI +5.8%、单维度大额充所 +$127.4k（未凑满派发预警 2 条）
  const cap = evaluateTokenRegime(baseEvalInput({
    symbol: 'CAP',
    pricePercentile14d: 82,
    drawdownFromHighPct: 4,
    gainFromLowPct: 65,
    change24hPct: 29.9,
    aboveShortMa: true,
    oiChange24hPct: 5.8,
    fundingRate8h: 0.0004,
    cexNetInflow24hUsd: 127_400,
    cexInflow1hUsd: 127_400,
    dexSellShareH1: 0.453,
  }));
  assert.equal(cap.candidate, 'controlled_markup');
  assert.ok(
    cap.evidences.some(e => e.stance === 'conflicting' && e.summary.includes('谨防高位边拉边派发')),
    '拉升伴随单维度大额充所应保留冲突警示，而非误归阴跌寻底',
  );

  // 3. 高位强势横盘整理（分位 85%、回撤 3%、24h +1%）-> 控盘主升，绝不落入阴跌
  const highHold = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 85,
    drawdownFromHighPct: 3,
    change24hPct: 1.0,
    aboveShortMa: true,
    oiChange24hPct: 1.5,
  }));
  assert.equal(highHold.candidate, 'controlled_markup');

  // 4. 高位洗盘期间单维度充所（未达派发预警）-> 高位洗盘 + 冲突保留，绝不落入阴跌
  const washInflow = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 74,
    drawdownFromHighPct: 14,
    change24hPct: -3.2,
    cexNetInflow24hUsd: 180_000,
    oiChange4hPct: -2,
    dexSellShareH1: 0.48,
  }));
  assert.equal(washInflow.candidate, 'high_washout');
  assert.ok(washInflow.evidences.some(e => e.stance === 'conflicting' && e.id === 'onchain-washout-conflict-inflow'));

  // 5. 高位空头平仓主导的急拉（24h +22% 但 OI -8%）-> 脉冲反抽
  const hollowHigh = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 85,
    drawdownFromHighPct: 2,
    change24hPct: 22,
    oiChange4hPct: -8,
    oiChange24hPct: -7,
  }));
  assert.equal(hollowHigh.candidate, 'dead_cat_bounce');

  // 6. 无链上绑定的低位空心急拉（24h +14%、OI -7%）-> 脉冲反抽
  const hollowLowNoChain = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 35,
    drawdownFromHighPct: 40,
    change24hPct: 14,
    oiChange4hPct: -7,
    hasOnchainBinding: false,
    cexNetInflow24hUsd: null,
    cexInflow1hUsd: null,
    dexSellShareH1: null,
  }));
  assert.equal(hollowLowNoChain.candidate, 'dead_cat_bounce');

  // 7. 高位（>=65%）短线略破均线整固 -> 高位洗盘观察，绝不落入阴跌寻底
  const highDip = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 72,
    drawdownFromHighPct: 4,
    change24hPct: -3.5,
    aboveShortMa: false,
    oiChange24hPct: -2,
  }));
  assert.equal(highDip.candidate, 'high_washout');

  // 8. 历史跨度不足 13 天时，证据文案如实标注实际天数而非硬写 14d
  const shortSpan = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 90,
    priceSpanDays: 4,
    drawdownFromHighPct: 1,
    change24hPct: 25,
    oiChange24hPct: 8,
  }));
  assert.equal(shortSpan.candidate, 'controlled_markup');
  assert.ok(shortSpan.primaryEvidence.includes('近 4d 分位'));

  // 9. P1 回归：高位回撤 8%-25% 期间出现急拉伴随 OI 缩减 -> 脉冲反抽，不得被 high_washout 截胡
  const washoutNoHijackBounce = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 75,
    drawdownFromHighPct: 12,
    change24hPct: 20,
    oiChange4hPct: -8,
    oiChange24hPct: -7,
  }));
  assert.equal(washoutNoHijackBounce.candidate, 'dead_cat_bounce');

  // 10. P1 回归：高位回撤期间单维度 OI 骤降 -> 不得输出“OI 趋稳未见坍塌”的矛盾文案
  const washoutOiDrop = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 75,
    drawdownFromHighPct: 12,
    change24hPct: -4,
    oiChange4hPct: -14,
    cexNetInflow24hUsd: 0,
  }));
  assert.equal(washoutOiDrop.candidate, 'high_washout');
  assert.ok(washoutOiDrop.primaryEvidence.includes('骤降'), `应如实提示 OI 骤降，实际：${washoutOiDrop.primaryEvidence}`);
  assert.ok(!washoutOiDrop.primaryEvidence.includes('未见坍塌'));

  // 11. P1 回归：中位拉升 + OI 微幅回落（-5% < OI < 0%）-> 控盘主升 + 冲突保留，不落入阴跌寻底
  const midSoftOi = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 55,
    drawdownFromHighPct: 8,
    change24hPct: 10,
    aboveShortMa: true,
    oiChange24hPct: -2,
    oiChange4hPct: -1.5,
  }));
  assert.equal(midSoftOi.candidate, 'controlled_markup');
  assert.ok(midSoftOi.evidences.some(e => e.id === 'perp-markup-oi-soft' && e.stance === 'conflicting'));

  // 12. P2 回归：高位小幅阴跌伴大额充所与 OI 回落 -> 高位洗盘观察 + 冲突提示，不误标控盘主升
  const highDriftInflow = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 70,
    drawdownFromHighPct: 5,
    change24hPct: -3.9,
    aboveShortMa: true,
    oiChange24hPct: -4.5,
    cexNetInflow24hUsd: 400_000,
    dexSellShareH1: 0.45,
  }));
  assert.equal(highDriftInflow.candidate, 'high_washout');
  assert.ok(highDriftInflow.evidences.some(e => e.stance === 'conflicting'));
});

test('4h 14 天回补与节流：避免 1h 仅 4 天窗口失真，且单所无合约时第二轮不再绕过 4h 节流重复拉 100 根', async () => {
  await withTempDir('tp-tr-4h-window-', async dir => {
    let clock = Date.UTC(2026, 11, 12, 0, 0, 0);
    const store = createTokenRegimeStore({ dir });
    store.saveWatchedToken({ id: 'cap', symbol: 'CAP', chains: [] }, clock - 60_000);

    const calls: Array<{ interval: string; limit: number }> = [];
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => clock,
      clients: {
        fetchBulkPerpMarkets: async () => ({ rows: [], venueStatus: {} }),
        fetchBinanceOpenInterestBatch: async () => new Map(),
        fetchTokenPerpHistory: async (tokenId, _symbol, interval, limit) => {
          calls.push({ interval, limit });
          if (interval === '1h') {
            // 仅近 4 天：价格从 0.90 涨至 1.20（若只看 1h 会误判为 14d 分位 100%）
            const bars = Array.from({ length: 96 }, (_, idx) => {
              const bucketTs = clock - (95 - idx) * 3_600_000;
              const price = idx < 72 ? 0.9 + (idx / 72) * 0.1 : 1.0 + ((idx - 72) / 23) * 0.2;
              return { tokenId, exchange: 'binance', interval: '1h' as const, bucketTs, closePrice: price, oiCoin: 1_000_000, oiUsd: 1_000_000 * price, fundingRate8h: 0.0001, volumeUsd: 100_000 };
            });
            return [
              { exchange: 'binance', ok: true, bars, latestOiCoin: 1_000_000, latestFunding8h: 0.0001, error: null },
              { exchange: 'okx', ok: false, notListed: true, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无 OKX 合约数据' },
              { exchange: 'bybit', ok: false, notListed: true, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无 Bybit 合约数据' },
            ];
          }
          if (interval === '4h') {
            // 近 16 天：10 天前曾高见 2.00，当前 1.20 真实 14d 分位约 27%
            const bars = Array.from({ length: 96 }, (_, idx) => {
              const bucketTs = clock - (95 - idx) * 4 * 3_600_000;
              const price = idx < 40 ? 2.0 : idx < 80 ? 0.9 : 1.2;
              return { tokenId, exchange: 'binance', interval: '4h' as const, bucketTs, closePrice: price, oiCoin: 1_000_000, oiUsd: 1_000_000 * price, fundingRate8h: 0.0001, volumeUsd: 400_000 };
            });
            return [
              { exchange: 'binance', ok: true, bars, latestOiCoin: 1_000_000, latestFunding8h: 0.0001, error: null },
              { exchange: 'okx', ok: false, notListed: true, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无 OKX 合约数据' },
              { exchange: 'bybit', ok: false, notListed: true, bars: [], latestOiCoin: null, latestFunding8h: null, error: '无 Bybit 合约数据' },
            ];
          }
          return [];
        },
        scanErc20Transfers: async () => ({ ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }),
        fetchHolders: async () => ({ ok: true, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null }),
        fetchDexScreenerBatch: async () => ({ byAddress: new Map(), error: null }),
        fetchLlamaValuation: async () => ({ ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }),
        searchCandidates: async q => ({ query: q, contracts: [], protocols: [], errors: [] }),
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });
    try {
      const state = await feed.pollOnce();
      assert.deepEqual(calls, [{ interval: '1h', limit: 100 }, { interval: '4h', limit: 100 }]);
      assert.equal(state.watchlist.length, 1);
      const row = state.watchlist[0]!;
      // 14d 区间 [0.90, 2.00]，现价 1.20 -> 分位 ~27%（而非 100%），24h +20% 但 OI 0% -> 脉冲反抽（绝不落入阴跌寻底）
      assert.equal(row.regime, 'dead_cat_bounce');
      assert.ok(row.primaryEvidence.includes('14d 分位 27%'), `期望真实 14d 分位 27%，实际：${row.primaryEvidence}`);

      // 第二轮轮询（1 分钟后）：OKX/Bybit 已明确无合约，1h 应降为 limit=24，且 4h 应被 4 小时节流跳过
      clock += 60_000;
      await feed.pollOnce();
      assert.deepEqual(
        calls.slice(2),
        [{ interval: '1h', limit: 24 }],
        '未上线合约的交易所不得绕过 4h 节流或重复拉取 100 根历史',
      );
    } finally {
      feed.close();
    }
  });
});

test('控盘主升与高位洗盘不使用未覆盖窗口的零值或大额记录', () => {
  for (const drawdown of [1, 12]) {
    const input = baseEvalInput({
      drawdownFromHighPct: drawdown, pricePercentile14d: 80, change24hPct: 8, oiChange24hPct: 6,
      cexNetInflow24hUsd: 0, cexInflow1hUsd: 500_000, mmOrTreasuryInflow24hUsd: 200_000,
      flowCoverage: { from: null, through: null, complete1h: false, complete24h: false, detail: 'RPC 不可用' },
    });
    const result = evaluateTokenRegime(input);
    assert.equal(result.candidate, drawdown === 1 ? 'controlled_markup' : 'high_washout');
    assert.deepEqual(result.evidences.filter(e => e.dimension === 'onchain').map(e => e.stance), ['neutral']);
    const partial = evaluateTokenRegime({ ...input, flowCoverage: { ...input.flowCoverage, complete1h: true } });
    assert.ok(partial.evidences.some(e => e.summary.includes('1h CEX 充所')));
    assert.ok(!partial.evidences.some(e => /24h CEX 净流入|24h 做市商/.test(e.summary)));
  }
});

test('防抖状态机：常规切换需连续 2 轮，高危派发（充所+OI骤降）0 延迟立即迁移', () => {
  const t0 = 1_700_000_000_000;
  let state = { confirmed: 'controlled_markup' as const, confirmedSince: t0 - 3_600_000, pendingCandidate: null, pendingCount: 0 };

  const washEval = evaluateTokenRegime(baseEvalInput({ pricePercentile14d: 70, drawdownFromHighPct: 12, cexNetInflow24hUsd: 0 }));
  assert.equal(washEval.candidate, 'high_washout');

  // 第 1 轮命中高位洗盘：暂不切换，pendingCount = 1
  const r1 = applyRegimeDebounce(state, washEval, t0, 2);
  assert.equal(r1.switched, false);
  assert.equal(r1.next.confirmed, 'controlled_markup');
  assert.equal(r1.next.pendingCount, 1);

  // 第 2 轮连续命中：正式切换
  const r2 = applyRegimeDebounce(r1.next, washEval, t0 + 300_000, 2);
  assert.equal(r2.switched, true);
  assert.equal(r2.fromRegime, 'controlled_markup');
  assert.equal(r2.toRegime, 'high_washout');
  assert.equal(r2.next.confirmed, 'high_washout');

  // 高危例外：大额充所 + OI 骤降切入 distribution_warning -> 0 延迟立即确认
  const urgentEval = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 88,
    aboveShortMa: false,
    oiChange4hPct: -18,
    cexNetInflow24hUsd: 400_000,
    mmOrTreasuryInflow24hUsd: 350_000,
  }));
  assert.equal(urgentEval.urgentDistribution, true);
  const rUrgent = applyRegimeDebounce(r2.next, urgentEval, t0 + 600_000, 2);
  assert.equal(rUrgent.switched, true);
  assert.equal(rUrgent.toRegime, 'distribution_warning');
});

test('同集合按币 OI 比较：单所断源缺腿绝不误报 OI 骤降', () => {
  // 上一轮有 binance(100)+okx(100)+bybit(100)=300；本轮 bybit 超时缺失，binance(102)+okx(98)=200
  const cmp = compareSameVenueOi(
    { binance: 100, okx: 100, bybit: 100 },
    { binance: 102, okx: 98 },
  );
  assert.deepEqual(cmp.sharedVenues, ['binance', 'okx']);
  assert.equal(cmp.prevTotal, 200);
  assert.equal(cmp.currTotal, 200);
  assert.equal(cmp.changePct, 0);
});

test('CEX 内部归集剔除：cex_hot <-> cex_cold / cex_hot 归类为 internal_cex_rebalance', () => {
  assert.equal(classifyTransferFlow('cex_hot', 'cex_cold'), 'internal_cex_rebalance');
  assert.equal(classifyTransferFlow('cex_hot', 'cex_hot'), 'internal_cex_rebalance');
  assert.equal(classifyTransferFlow('market_maker', 'cex_hot'), 'cex_inflow');
  assert.equal(classifyTransferFlow(null, 'cex_hot'), 'cex_inflow');
  assert.equal(classifyTransferFlow('cex_hot', 'whale'), 'cex_outflow');
  assert.equal(classifyTransferFlow('whale', 'dex_pool'), 'peer_transfer');
});

test('SQLite L214 续录保护与损坏文件降级为只读内存态（写接口返回 503）', async () => {
  await withTempDir('tp-tr-store-', async dir => {
    const store = createTokenRegimeStore({ dir });
    store.saveWatchedToken({ id: 'cap', symbol: 'CAP', chains: [] }, 1000);
    // 写入 10000、20000 两个桶
    store.upsertPerpBars([
      { tokenId: 'cap', exchange: 'binance', interval: '1h', bucketTs: 10_000, closePrice: 0.04, oiCoin: 100, oiUsd: 4, fundingRate8h: 0, volumeUsd: 10 },
      { tokenId: 'cap', exchange: 'binance', interval: '1h', bucketTs: 20_000, closePrice: 0.05, oiCoin: 120, oiUsd: 6, fundingRate8h: 0, volumeUsd: 10 },
    ]);
    assert.equal(store.getMaxPerpBucketTs('cap', 'binance', '1h'), 20_000);

    // L214：尝试倒退覆写已闭合旧桶 10_000，应被拒绝保持原值 0.04
    const written = store.upsertPerpBars([
      { tokenId: 'cap', exchange: 'binance', interval: '1h', bucketTs: 10_000, closePrice: 999, oiCoin: 999, oiUsd: 999, fundingRate8h: 0, volumeUsd: 10 },
    ]);
    assert.equal(written, 0);
    const bars = store.queryPerpBars('cap', '1h', 0, 30_000);
    assert.equal(bars.find(b => b.bucketTs === 10_000)?.closePrice, 0.04);
    store.close();
  });

  // 损坏数据库文件：自动降级内存只读，不抛出启动异常，写操作抛 503 storage_unavailable
  await withTempDir('tp-tr-corrupt-', async dir => {
    writeFileSync(join(dir, TOKEN_REGIME_DB_FILE), 'NOT-A-VALID-SQLITE-DATABASE');
    const store = createTokenRegimeStore({ dir, log: () => {} });
    assert.equal(store.status().degraded, true);
    assert.deepEqual(store.listWatchedTokens(), []);
    assert.throws(
      () => store.saveWatchedToken({ symbol: 'ONDO', chains: [] }, Date.now()),
      err => err instanceof ContractError && err.status === 503 && err.code === 'storage_unavailable',
    );
    store.close();
  });
});

test('Blockscout 401/429 自动冷却并无条件降级至公共 EVM RPC Multicall3', async () => {
  let bsCalls = 0;
  let rpcCalls = 0;
  const holderAddr = '0x1111111111111111111111111111111111111111';
  const tokenAddr = '0x2222222222222222222222222222222222222222';

  // 构造最小合法 Multicall3 aggregate3 返回（2 条：totalSupply=1000e18, balanceOf=250e18）
  function buildAggregate3Reply(results: Array<{ success: boolean; dataHex: string }>): string {
    const tuples = results.map(r => {
      const clean = r.dataHex.replace(/^0x/, '');
      const byteLen = clean.length / 2;
      const pad = (64 - (clean.length % 64)) % 64;
      return encodeUint256(r.success ? 1n : 0n) + encodeUint256(64n) + encodeUint256(BigInt(byteLen)) + clean + '0'.repeat(pad);
    });
    let offset = results.length * 32;
    const offsets = tuples.map(t => {
      const o = encodeUint256(BigInt(offset));
      offset += t.length / 2;
      return o;
    });
    return `0x${encodeUint256(32n)}${encodeUint256(BigInt(results.length))}${offsets.join('')}${tuples.join('')}`;
  }

  const multicallHex = buildAggregate3Reply([
    { success: true, dataHex: encodeUint256(1000n * 10n ** 18n) },
    { success: true, dataHex: encodeUint256(250n * 10n ** 18n) },
  ]);

  const clients = createTokenRegimeClients({
    rpcUrls: { 1: ['https://mock-rpc.local'] },
    fetchImpl: async (url: string) => {
      if (url.includes('blockscout.com')) {
        bsCalls++;
        return new Response(JSON.stringify({ message: 'Unauthorized' }), { status: 401 });
      }
      if (url.includes('mock-rpc.local')) {
        rpcCalls++;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: multicallHex }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const first = await clients.fetchHolders({
    chainId: 1,
    tokenAddress: tokenAddr,
    decimals: 18,
    fallbackAddresses: [holderAddr],
  });
  assert.equal(first.ok, true);
  assert.equal(first.sourceMode, 'rpc_multicall3');
  assert.equal(first.totalSupply, 1000);
  assert.equal(first.holders[0]?.address, holderAddr);
  assert.equal(first.holders[0]?.sharePct, 25);
  assert.ok(first.blockscoutCooldownUntil !== null);
  assert.ok(bsCalls >= 1);
  assert.equal(rpcCalls, 1);

  // 第二次调用在冷却期内应直接跳过 Blockscout，直接走 Multicall3
  const prevBs = bsCalls;
  const second = await clients.fetchHolders({
    chainId: 1,
    tokenAddress: tokenAddr,
    decimals: 18,
    fallbackAddresses: [holderAddr],
  });
  assert.equal(second.sourceMode, 'rpc_multicall3');
  assert.equal(bsCalls, prevBs, '冷却期内不应再打 Blockscout');
  assert.equal(rpcCalls, 2);
  await clients.close();
});

test('HTTP 会话鉴权铁律：网页会话 200，只读令牌一律 403 read_only，且标签写入立即重算 CEX 净流入', async () => {
  await withTempDir('tp-tr-http-', async dir => {
    const now = Date.UTC(2026, 11, 11, 12, 0, 0);
    const store = createTokenRegimeStore({ dir });
    let externalCalls = 0;
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => now,
      clients: {
        fetchBulkPerpMarkets: async () => { externalCalls += 1; return { rows: [], venueStatus: {} }; },
        fetchBinanceOpenInterestBatch: async () => { externalCalls += 1; return new Map(); },
        fetchTokenPerpHistory: async () => { externalCalls += 1; return []; },
        scanErc20Transfers: async () => { externalCalls += 1; return { ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }; },
        fetchHolders: async () => { externalCalls += 1; return { ok: true, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null }; },
        fetchDexScreenerBatch: async () => { externalCalls += 1; return { byAddress: new Map(), error: null }; },
        fetchLlamaValuation: async () => { externalCalls += 1; return { ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }; },
        searchCandidates: async q => { externalCalls += 1; return { query: q, contracts: [], protocols: [], errors: [] }; },
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });

    const harness = createHarness();
    const readTokens = createReadTokens({ dir, now: () => now, log: () => {} });
    const server = createExecutorServer({
      executor: harness.ex,
      accessToken: 'tr-session-token',
      readTokens,
      moduleHttp: registerModuleHttp([tokenRegimeHttp({
        state: opts => feed.stateView(opts),
        detail: (id, r, iv, opts) => feed.detailView(id, r, iv, opts),
        search: (q, sig) => feed.searchCandidates(q, sig),
        refresh: (tid, sig) => feed.refreshNow(tid, sig),
        saveWatchedToken: inp => feed.saveWatchedToken(inp),
        deleteWatchedToken: id => feed.deleteWatchedToken(id),
        saveAddressTag: inp => feed.saveAddressTag(inp),
        deleteAddressTag: (cid, addr, tid) => feed.deleteAddressTag(cid, addr, tid),
        saveUnlockEvent: inp => feed.saveUnlockEvent(inp),
        deleteUnlockEvent: id => feed.deleteUnlockEvent(id),
        alertsView: () => feed.alertsView(),
        saveAlerts: body => feed.saveAlerts(body),
        testAlert: () => feed.testAlert(),
      })]),
    });

    const { base } = await listenServer(server);
    try {
      const cookie = await loginCookie(base, 'tr-session-token');

      // 网页会话访问 state => 200
      const okRes = await fetch(`${base}/api/token-regime/state`, { headers: { cookie } });
      assert.equal(okRes.status, 200);

      // 生成只读令牌：state/detail 返回 200 脱敏视图（0 外网），alerts 与联网 search 仍返回 403
      const genRes = await fetch(`${base}/api/read-token/generate`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify({ name: 'readonly-test', scopes: [...READ_SCOPES] }),
      });
      const { token: bearer } = await genRes.json() as { token: string };
      const roState = await fetch(`${base}/api/token-regime/state`, { headers: { authorization: `Bearer ${bearer}` } });
      assert.equal(roState.status, 200);
      for (const path of ['/api/token-regime/alerts', '/api/token-regime/search?q=CAP']) {
        const deny = await fetch(`${base}${path}`, { headers: { authorization: `Bearer ${bearer}` } });
        assert.equal(deny.status, 403, `只读令牌访问 ${path} 必须 403`);
      }

      // 通过会话新增观察币并插入一笔转账，再给发送方打 CEX 标签 -> 自动变成 internal_cex_rebalance
      const saveTokenRes = await fetch(`${base}/api/token-regime/watchlist/save`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify({
          id: 'cap',
          symbol: 'CAP',
          notes: 'PRIVATE-USER-NOTE-TOKEN-REGIME',
          chains: [{ chainId: 1, tokenAddress: '0x99991c6aabba5a096f24f250b73580f5179b9999', decimals: 18 }],
        }),
      });
      assert.equal(saveTokenRes.status, 200);

      const unknownSender = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      store.upsertOnchainCursor({
        chainId: 1, tokenId: 'cap', tokenAddress: '0x99991c6aabba5a096f24f250b73580f5179b9999',
        decimals: 18, firstBlock: 1, lastBlock: 101, lastBlockHash: `0x${'11'.repeat(32)}`, lastScanAt: now,
        lastError: null, coveredFrom: now - 86_400_000, coveredTo: now,
      });
      store.insertOnchainTransfers([{
        chainId: 1,
        tokenId: 'cap',
        tokenAddress: '0x99991c6aabba5a096f24f250b73580f5179b9999',
        txHash: `0x${'12'.repeat(32)}`,
        logIndex: 0,
        blockNumber: 100,
        timestamp: now - 60_000,
        fromAddress: unknownSender,
        toAddress: BUILTIN_CEX_SEEDS[0]!.address,
        amountTokens: 1_000_000,
        usdValue: 80_000,
        flowType: 'cex_inflow',
        fromTagType: null,
        fromLabel: null,
        toTagType: 'cex_hot',
        toLabel: BUILTIN_CEX_SEEDS[0]!.label,
        exchangeName: 'Binance',
      }]);
      readTokens.flush();
      const aliasesBefore = (JSON.parse(readFileSync(join(dir, READ_TOKEN_FILE), 'utf8')) as { aliases: unknown[] }).aliases.length;
      const callsBeforeRo = externalCalls;
      const roState2 = await fetch(`${base}/api/token-regime/state`, { headers: { authorization: `Bearer ${bearer}` } });
      assert.equal(roState2.status, 200);
      const roState2Text = await roState2.text();
      assert.doesNotMatch(roState2Text, /0x[0-9a-fA-F]{40,}/, 'state 公开地址须短格式不留 40+ 十六进制');
      assert.equal(roState2Text.includes('PRIVATE-USER-NOTE-TOKEN-REGIME'), false);

      const roDetail = await fetch(`${base}/api/token-regime/detail?id=cap&range=7d&interval=1h`, { headers: { authorization: `Bearer ${bearer}` } });
      assert.equal(roDetail.status, 200);
      const roDetailText = await roDetail.text();
      assert.doesNotMatch(roDetailText, /0x[0-9a-fA-F]{40,}/, 'detail 公开链上地址与哈希须短格式不留 40+ 十六进制');
      assert.equal(roDetailText.includes('PRIVATE-USER-NOTE-TOKEN-REGIME'), false);
      assert.equal(externalCalls, callsBeforeRo, '只读令牌 state/detail 须严格 0 外网请求');
      readTokens.flush();
      const aliasesAfter = (JSON.parse(readFileSync(join(dir, READ_TOKEN_FILE), 'utf8')) as { aliases: unknown[] }).aliases.length;
      assert.equal(aliasesAfter, aliasesBefore, '公开链上数据不得写入共享 read-token.json 别名表');
      let detail = await (await fetch(`${base}/api/token-regime/detail?id=cap`, { headers: { cookie } })).json() as { onchain: { cexNetInflow24hUsd: number; internalRebalanceCount24h: number } };
      assert.equal(detail.onchain.cexNetInflow24hUsd, 80_000);
      assert.equal(detail.onchain.internalRebalanceCount24h, 0);

      // 给发送方手动打上 cex_hot 标签 -> 重算后应剔除为 internal_cex_rebalance，净流入归 0
      const tagRes = await fetch(`${base}/api/token-regime/tags/save`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify({
          chainId: 1,
          address: unknownSender,
          tokenId: 'cap',
          tagType: 'cex_hot',
          label: 'Binance 归集地址',
          exchangeName: 'Binance',
        }),
      });
      assert.equal(tagRes.status, 200);
      detail = await (await fetch(`${base}/api/token-regime/detail?id=cap`, { headers: { cookie } })).json() as { onchain: { cexNetInflow24hUsd: number; internalRebalanceCount24h: number } };
      assert.equal(detail.onchain.cexNetInflow24hUsd, 0);
      assert.equal(detail.onchain.internalRebalanceCount24h, 1);
    } finally {
      await closeServer(server);
      feed.close();
      harness.dispose();
    }
  });
});

test('验收回归：读接口不推进防抖/不吞告警、同集合 OI 缺腿桶置 null、兜底跨所费率差与 Blockscout SSRF 防护', async () => {
  // 1. validBlockscoutUrl 拒绝回环与私有内网地址
  assert.equal(validBlockscoutUrl('https://eth.blockscout.com'), true);
  assert.equal(validBlockscoutUrl('https://127.0.0.1:8443'), false);
  assert.equal(validBlockscoutUrl('https://localhost/api'), false);
  assert.equal(validBlockscoutUrl('https://169.254.169.254/latest'), false);
  assert.equal(validBlockscoutUrl('https://10.0.0.5'), false);
  assert.equal(validBlockscoutUrl('https://192.168.1.1'), false);
  assert.equal(validBlockscoutUrl('https://[::1]'), false);
  assert.equal(validBlockscoutUrl('https://localhost.'), false);

  await withTempDir('tp-tr-accept-', async dir => {
    const t0 = Date.UTC(2026, 11, 11, 12, 0, 0);
    let nowVal = t0;
    const store = createTokenRegimeStore({ dir });
    store.saveWatchedToken({ id: 'strn', symbol: 'STRN', chains: [] }, t0 - 86_400_000);
    // 预置 binance + okx 历史，但倒数第 2 桶故意缺 okx（模拟单所断源）
    const hour = 3_600_000;
    const baseTs = Math.floor(t0 / hour) * hour;
    const bars = [];
    for (let i = 28; i >= 0; i--) {
      const ts = baseTs - i * hour;
      const price = 1 + (28 - i) * 0.02;
      bars.push({ tokenId: 'strn', exchange: 'binance', interval: '1h' as const, bucketTs: ts, closePrice: price, oiCoin: 100 + (28 - i) * 3, oiUsd: 150, fundingRate8h: 0.0001, volumeUsd: 1000 });
      if (i !== 1) {
        bars.push({ tokenId: 'strn', exchange: 'okx', interval: '1h' as const, bucketTs: ts, closePrice: price, oiCoin: 50 + (28 - i) * 1.5, oiUsd: 75, fundingRate8h: 0.0001, volumeUsd: 500 });
      }
    }
    store.upsertPerpBars(bars, { allowHistoricalBackfill: true });

    let mode: 'markup' | 'washout' = 'markup';
    const alertsSent: string[] = [];
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => nowVal,
      debounceRounds: 2,
      alertRobotName: '测试监控机器人',
      alertNotify: text => { alertsSent.push(text); return true; },
      clients: {
        fetchBulkPerpMarkets: async () => ({
          rows: [
            { exchange: 'bybit', symbol: 'STRNUSDT', base: 'STRN', price: mode === 'markup' ? 1.56 : 1.38, change24hPct: mode === 'markup' ? 12 : -5, fundingRate8h: 0.00072, fundingAnnualizedPct: 78.8, oiCoin: 40_000, oiUsd: 55_000, volume24hUsd: 200_000, updatedAt: nowVal },
            { exchange: 'gate', symbol: 'STRN_USDT', base: 'STRN', price: mode === 'markup' ? 1.56 : 1.38, change24hPct: mode === 'markup' ? 12 : -5, fundingRate8h: 0.00025, fundingAnnualizedPct: 27.4, oiCoin: 10_000, oiUsd: 13_000, volume24hUsd: 50_000, updatedAt: nowVal },
          ],
          venueStatus: { bybit: { ok: true, at: nowVal, cooldownUntil: null, error: null }, gate: { ok: true, at: nowVal, cooldownUntil: null, error: null } },
        }),
        fetchBinanceOpenInterestBatch: async () => new Map(),
        fetchTokenPerpHistory: async () => [],
        scanErc20Transfers: async () => ({ ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }),
        fetchHolders: async () => ({ ok: true, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null }),
        fetchDexScreenerBatch: async () => ({ byAddress: new Map(), error: null }),
        fetchLlamaValuation: async () => ({ ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }),
        searchCandidates: async q => ({ query: q, contracts: [], protocols: [], errors: [] }),
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });
    try {
      // 开启飞书阶段切换告警
      const curAlert = feed.alertsView();
      feed.saveAlerts({
        expectedRevision: curAlert.revision,
        config: { ...curAlert.config, enabled: true, watchRegimes: ['high_washout', 'controlled_markup', 'distribution_warning'] },
      });

      // 首轮 poll 建立 controlled_markup 稳态，且兜底模式雷达应识别 bybit vs gate 跨所费率差
      const st1 = await feed.pollOnce();
      const strnRadar = st1.radar.find(r => r.symbol === 'STRN');
      assert.ok(strnRadar, '雷达应包含 STRN');
      assert.equal(strnRadar!.fundingVenueCount, 2, '公开 REST 兜底模式应聚合全部有费率的批量交易所');
      assert.ok(strnRadar!.tags.includes('funding_spread'), '51.4% 年化跨所费差应命中 funding_spread 标签');
      assert.equal(st1.watchlist[0]?.regime, 'controlled_markup');

      // 同集合 OI 序列在缺 okx 的 i=1 桶（baseTs - hour）应为 null，绝不画半腿崖
      const det = feed.detailView('strn', '24h', '1h');
      const missingBucket = det.series.find(p => p.time === baseTs - hour);
      assert.ok(missingBucket);
      assert.equal(missingBucket!.oiCoinSameSet, null, '缺失任一同集合交易所的桶不应输出局部合计');

      // 切换行情特征到 high_washout（回撤 12%），连续调用 3 次只读 stateView / detailView 不应推进防抖或吞掉告警
      mode = 'washout';
      nowVal += 60_000;
      feed.stateView();
      feed.detailView('strn', '24h', '1h');
      const afterReads = feed.stateView();
      assert.equal(afterReads.watchlist[0]?.regime, 'controlled_markup', '只读查询绝不可推进防抖');
      assert.equal(afterReads.watchlist[0]?.pendingCount, 0);
      assert.equal(alertsSent.length, 0);

      // 第 1 轮 poll -> pendingCount=1；第 2 轮 poll -> 正式切换并触发飞书告警
      nowVal += 60_000;
      const p1 = await feed.pollOnce();
      assert.equal(p1.watchlist[0]?.regime, 'controlled_markup');
      assert.equal(p1.watchlist[0]?.pendingCount, 1);
      nowVal += 60_000;
      const p2 = await feed.pollOnce();
      assert.equal(p2.watchlist[0]?.regime, 'high_washout');
      assert.equal(alertsSent.length, 1, '两轮防抖确认切换后必须正常发出飞书阶段切换告警');
    } finally {
      feed.close();
    }
  });
});

test('R2 审查 P1/P2 回归：真实 JSON-RPC 十六进制 Transfer 日志解码、跨所费率坍塌防误报、删币竞态中止', async () => {
  // 1. P1 #1：真实 JSON-RPC eth_getLogs 返回 0x 64 位十六进制 data + removed:true 跳过 + 重组检出
  const tokenAddr = '0x2222222222222222222222222222222222222222';
  const fromAddr = '0x111111111111111111111111111111111111abcd';
  const toAddr = BUILTIN_CEX_SEEDS[0]!.address;
  const amountHex = `0x${encodeUint256(250_000n * 10n ** 18n)}`;
  const orphanHex = `0x${encodeUint256(999_999n * 10n ** 18n)}`;
  const padTopic = (addr: string) => `0x${'0'.repeat(24)}${addr.slice(2).toLowerCase()}`;

  const rpcClients = createTokenRegimeClients({
    now: () => (1_797_000_000 + 12 * 0x100) * 1_000,
    rpcUrls: { 1: ['https://mock-eth-rpc.local'] },
    fetchImpl: async (_url: string, init?: RequestInit) => {
      const req = JSON.parse(String(init?.body ?? '{}')) as { method?: string; params?: unknown[] };
      if (req.method === 'eth_blockNumber') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x100' }), { status: 200 });
      }
      if (req.method === 'eth_getBlockByNumber') {
        const blk = String(req.params?.[0] ?? '');
        const hash = blk === '0xf0' ? `0x${'22'.repeat(32)}` : `0x${'33'.repeat(32)}`;
        const timestamp = `0x${(1_797_000_000 + 12 * Number(blk)).toString(16)}`;
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { hash, number: blk, timestamp } }), { status: 200 });
      }
      if (req.method === 'eth_getLogs') {
        return new Response(JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: [
            {
              address: tokenAddr,
              topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', padTopic(fromAddr), padTopic(toAddr)],
              data: amountHex,
              blockNumber: '0xf8',
              transactionHash: `0x${'ab'.repeat(32)}`,
              logIndex: '0x2',
              removed: false,
            },
            {
              address: tokenAddr,
              topics: ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', padTopic(fromAddr), padTopic(toAddr)],
              data: orphanHex,
              blockNumber: '0xf9',
              transactionHash: `0x${'cd'.repeat(32)}`,
              logIndex: '0x3',
              removed: true,
            },
          ],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });
  try {
    const scan = await rpcClients.scanErc20Transfers({
      chainId: 1,
      tokenAddress: tokenAddr,
      decimals: 18,
      cursorBlock: 0xf0,
      cursorBlockHash: `0x${'11'.repeat(32)}`,
    });
    assert.equal(scan.ok, true);
    assert.equal(scan.reorgDetected, true, '区块哈希变化应检出轻量重组');
    assert.equal(scan.events.length, 1, '应解码真实 0x 十六进制 Transfer 并跳过 removed=true 孤块日志');
    assert.equal(scan.events[0]?.fromAddress, fromAddr);
    assert.equal(scan.events[0]?.toAddress, toAddr);
    assert.equal(scan.events[0]?.amountTokens, 250_000);
    assert.equal(scan.events[0]?.timestamp, (1_797_000_000 + 12 * 0xf8) * 1_000);
  } finally {
    await rpcClients.close();
  }

  // 2. P1 #2：单所高位未坍塌 + 另两所无历史低费率，绝不可跨所借用基线误报「资金费率坍塌」
  await withTempDir('tp-tr-r2-funding-', async dir => {
    const t0 = Date.UTC(2026, 11, 11, 12, 0, 0);
    const store = createTokenRegimeStore({ dir });
    store.saveWatchedToken({ id: 'ff', symbol: 'FF', chains: [] }, t0 - 86_400_000);
    const hour = 3_600_000;
    const baseTs = Math.floor(t0 / hour) * hour;
    const bars = [];
    for (let i = 6; i >= 1; i--) {
      bars.push({
        tokenId: 'ff',
        exchange: 'binance',
        interval: '1h' as const,
        bucketTs: baseTs - i * hour,
        closePrice: 2.0,
        oiCoin: 100_000,
        oiUsd: 200_000,
        fundingRate8h: 0.00065,
        volumeUsd: 500_000,
      });
    }
    store.upsertPerpBars(bars, { allowHistoricalBackfill: true });

    const sent: string[] = [];
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => t0,
      alertRobotName: '测试监控机器人',
      alertNotify: text => { sent.push(text); return true; },
      clients: {
        fetchBulkPerpMarkets: async () => ({
          rows: [
            { exchange: 'binance', symbol: 'FFUSDT', base: 'FF', price: 2.0, change24hPct: 2, fundingRate8h: 0.00062, fundingAnnualizedPct: 67.9, oiCoin: 100_000, oiUsd: 200_000, volume24hUsd: 1_000_000, updatedAt: t0 },
            { exchange: 'gate', symbol: 'FF_USDT', base: 'FF', price: 2.0, change24hPct: 2, fundingRate8h: 0.0, fundingAnnualizedPct: 0, oiCoin: 20_000, oiUsd: 40_000, volume24hUsd: 200_000, updatedAt: t0 },
            { exchange: 'hyperliquid', symbol: 'FF', base: 'FF', price: 2.0, change24hPct: 2, fundingRate8h: 0.0, fundingAnnualizedPct: 0, oiCoin: 15_000, oiUsd: 30_000, volume24hUsd: 150_000, updatedAt: t0 },
          ],
          venueStatus: { binance: { ok: true, at: t0, cooldownUntil: null, error: null }, gate: { ok: true, at: t0, cooldownUntil: null, error: null }, hyperliquid: { ok: true, at: t0, cooldownUntil: null, error: null } },
        }),
        fetchBinanceOpenInterestBatch: async () => new Map(),
        fetchTokenPerpHistory: async () => [],
        scanErc20Transfers: async () => ({ ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }),
        fetchHolders: async () => ({ ok: true, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null }),
        fetchDexScreenerBatch: async () => ({ byAddress: new Map(), error: null }),
        fetchLlamaValuation: async () => ({ ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }),
        searchCandidates: async q => ({ query: q, contracts: [], protocols: [], errors: [] }),
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });
    try {
      const a = feed.alertsView();
      feed.saveAlerts({
        expectedRevision: a.revision,
        config: { ...a.config, enabled: true, regimeSwitchEnabled: false, fundingCollapseEnabled: true },
      });
      await feed.pollOnce();
      assert.equal(sent.length, 0, '无历史基线的交易所不可借用他所高位均值误报费率坍塌');
    } finally {
      feed.close();
    }
  });

  // 3. P2 #1：pollOnce 在途期间删除观察币，writeEpoch 变化后立即中止过时写入、状态机推进与告警
  await withTempDir('tp-tr-r2-race-', async dir => {
    const t0 = Date.UTC(2026, 11, 11, 12, 0, 0);
    const store = createTokenRegimeStore({ dir });
    store.saveWatchedToken({ id: 'gone', symbol: 'GONE', chains: [] }, t0 - 86_400_000);
    const sent: string[] = [];
    let feedRef: ReturnType<typeof createTokenRegimeFeed> | null = null;
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => t0,
      alertRobotName: '测试监控机器人',
      alertNotify: text => { sent.push(text); return true; },
      clients: {
        fetchBulkPerpMarkets: async () => ({ rows: [], venueStatus: {} }),
        fetchBinanceOpenInterestBatch: async () => new Map(),
        fetchTokenPerpHistory: async tokenId => {
          // 模拟在途拉取历史时用户在页面删除了该观察币
          feedRef?.deleteWatchedToken(tokenId);
          return [{
            exchange: 'binance',
            ok: true,
            bars: [{ tokenId, exchange: 'binance', interval: '1h', bucketTs: t0 - 3_600_000, closePrice: 1, oiCoin: 100, oiUsd: 100, fundingRate8h: 0, volumeUsd: 100 }],
            latestOiCoin: 100,
            latestFunding8h: 0,
            error: null,
          }];
        },
        scanErc20Transfers: async () => ({ ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }),
        fetchHolders: async () => ({ ok: true, sourceMode: 'rpc_multicall3', totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null }),
        fetchDexScreenerBatch: async () => ({ byAddress: new Map(), error: null }),
        fetchLlamaValuation: async () => ({ ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }),
        searchCandidates: async q => ({ query: q, contracts: [], protocols: [], errors: [] }),
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });
    feedRef = feed;
    try {
      const st = await feed.pollOnce();
      assert.equal(st.watchlist.length, 0, '删币后观察池应为空');
      assert.equal(store.queryPerpBars('gone', '1h', 0, t0 + 3_600_000).length, 0, '在途轮询不得向已删币种回写衍生品桶');
      assert.equal(store.listRegimeHistory('gone', 10).length, 0, '在途轮询不得向已删币种写孤儿阶段迁移记录');
      assert.equal(sent.length, 0, '在途轮询不得为已删币种发告警');
    } finally {
      feed.close();
    }
  });
});

// 避免未使用 import 告警
void encodeAddress;
void encodeCall;

test('P1-18 防抖状态机遇 insufficient_data 保留有效确认态，恢复新阶段正常产出 switched=true', () => {
  const t0 = 1_700_000_000_000;
  const init = {
    confirmed: 'controlled_markup' as const,
    confirmedSince: t0 - 3_600_000,
    pendingCandidate: null,
    pendingCount: 0,
  };
  const insufficientEval = evaluateTokenRegime(baseEvalInput({
    price: null,
    pricePercentile14d: null,
    change24hPct: null,
    drawdownFromHighPct: null,
    oiChange4hPct: null,
    oiChange24hPct: null,
    fundingRate8h: null,
    aboveShortMa: null,
  }));
  assert.equal(insufficientEval.candidate, 'insufficient_data');

  const washEval = evaluateTokenRegime(baseEvalInput({
    pricePercentile14d: 70,
    drawdownFromHighPct: 12,
    cexNetInflow24hUsd: 0,
  }));
  assert.equal(washEval.candidate, 'high_washout');

  // 先产生 1 轮 pending，再遭遇连续 2 轮断源（insufficient_data）：保留确认态 controlled_markup 且清空 pending
  const p1 = applyRegimeDebounce(init, washEval, t0, 2);
  assert.equal(p1.next.pendingCount, 1);

  const d1 = applyRegimeDebounce(p1.next, insufficientEval, t0 + 60_000, 2);
  assert.equal(d1.switched, false);
  assert.equal(d1.next.confirmed, 'controlled_markup');
  assert.equal(d1.next.confirmedSince, init.confirmedSince);
  assert.equal(d1.next.pendingCandidate, null);
  assert.equal(d1.next.pendingCount, 0);

  const d2 = applyRegimeDebounce(d1.next, insufficientEval, t0 + 120_000, 2);
  assert.equal(d2.switched, false);
  assert.equal(d2.next.confirmed, 'controlled_markup');
  assert.equal(d2.next.confirmedSince, init.confirmedSince);

  // 数据恢复后连续 2 轮命中 high_washout -> 正确触发 controlled_markup -> high_washout 切换事件
  const r1 = applyRegimeDebounce(d2.next, washEval, t0 + 180_000, 2);
  assert.equal(r1.switched, false);
  assert.equal(r1.next.pendingCount, 1);
  const r2 = applyRegimeDebounce(r1.next, washEval, t0 + 240_000, 2);
  assert.equal(r2.switched, true);
  assert.equal(r2.fromRegime, 'controlled_markup');
  assert.equal(r2.toRegime, 'high_washout');
  assert.equal(r2.next.confirmed, 'high_washout');

  // 冷启动（confirmed === insufficient_data）遇到首个有效阶段仍立即确认
  const cold = applyRegimeDebounce(
    { confirmed: 'insufficient_data', confirmedSince: 0, pendingCandidate: null, pendingCount: 0 },
    washEval,
    t0 + 300_000,
    2,
  );
  assert.equal(cold.switched, false);
  assert.equal(cold.next.confirmed, 'high_washout');
});

test('P1-21 fetchJson 禁重定向防 302 SSRF，自定义 Blockscout 不泄内置 API Key 且冷却按目标隔离', async () => {
  const tokenAddr = `0x${'ab'.repeat(20)}`;
  const holderAddr = `0x${'cd'.repeat(20)}`;
  const nowTs = Date.UTC(2026, 11, 15, 12, 0, 0);
  const seenRequests: Array<{ url: string; redirect: string | undefined }> = [];
  let customCalls = 0;
  let defaultCalls = 0;

  const clients = createTokenRegimeClients({
    now: () => nowTs,
    blockscoutApiKey: 'super-secret-bs-key',
    rpcUrls: { 1: ['https://rpc.example.invalid'] },
    fetchImpl: async (url, init) => {
      seenRequests.push({ url, redirect: init?.redirect });
      if (url.startsWith('https://custom-bs.example.com/')) {
        customCalls += 1;
        return new Response('rate limit', { status: 429 });
      }
      if (url.startsWith('https://eth.blockscout.com/')) {
        defaultCalls += 1;
        if (url.includes('/holders')) {
          return new Response(JSON.stringify({
            items: [{ address: { hash: holderAddr }, value: '50000000000000000000' }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          total_supply: '100000000000000000000',
          decimals: '18',
        }), { status: 200 });
      }
      if (url === 'https://rpc.example.invalid') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { method?: string };
        if (body.method === 'eth_call') {
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: `0x${'0'.repeat(64)}` }), { status: 200 });
        }
      }
      return new Response('{}', { status: 404 });
    },
  });

  try {
    // 1. 自定义 Blockscout URL 遇 429：绝不附带内置 API Key，且只冷却自身目标键
    const customRes = await clients.fetchHolders({
      chainId: 1,
      tokenAddress: tokenAddr,
      decimals: 18,
      customBlockscoutUrl: 'https://custom-bs.example.com/',
      fallbackAddresses: [],
    });
    assert.ok(customCalls > 0);
    assert.ok(customRes.blockscoutCooldownUntil !== null);
    const customReqs = seenRequests.filter(r => r.url.startsWith('https://custom-bs.example.com/'));
    assert.ok(customReqs.length > 0);
    assert.ok(customReqs.every(r => !r.url.includes('apikey') && !r.url.includes('super-secret-bs-key')), '自定义 Blockscout 绝不可泄露服务端 API Key');
    assert.ok(seenRequests.every(r => r.redirect === 'error'), '所有外部请求必须设置 redirect=error 防 302 SSRF');

    const cd = clients.getCooldownSnapshot();
    assert.ok((cd['blockscout:1:https://custom-bs.example.com'] ?? 0) > nowTs, '自定义 Blockscout 应按独立目标键冷却');
    assert.equal(cd['blockscout:1'], undefined, '自定义 Blockscout 故障绝不可连坐同链默认 Blockscout');

    // 2. 同链默认 Blockscout 仍正常请求且携带内置 API Key
    const defaultRes = await clients.fetchHolders({
      chainId: 1,
      tokenAddress: tokenAddr,
      decimals: 18,
      customBlockscoutUrl: null,
      fallbackAddresses: [],
    });
    assert.equal(defaultRes.ok, true);
    assert.equal(defaultRes.sourceMode, 'blockscout_v2');
    assert.ok(defaultCalls >= 2);
    const defaultReqs = seenRequests.filter(r => r.url.startsWith('https://eth.blockscout.com/'));
    assert.ok(defaultReqs.every(r => r.url.includes('apikey=super-secret-bs-key')));

    // 3. 冷却期内再调自定义 Blockscout 直接跳过，不重复发请求
    const prevCustomCalls = customCalls;
    await clients.fetchHolders({
      chainId: 1,
      tokenAddress: tokenAddr,
      decimals: 18,
      customBlockscoutUrl: 'https://custom-bs.example.com',
      fallbackAddresses: [],
    });
    assert.equal(customCalls, prevCustomCalls);

    // 4. 非法内网自定义 URL 即使绕过 HTTP 校验也不发任何请求
    await clients.fetchHolders({
      chainId: 1,
      tokenAddress: tokenAddr,
      decimals: 18,
      customBlockscoutUrl: 'http://127.0.0.1:8545',
      fallbackAddresses: [],
    });
    assert.equal(seenRequests.some(r => r.url.includes('127.0.0.1')), false);
  } finally {
    await clients.close();
  }
});

test('P1-22 持仓快照绑定 token_address，旧空地址行隔离，换合约/删链立即清除旧快照并重置刷新节流', async () => {
  await withTempDir('tp-tr-holder-addr-', async dir => {
    const addrA = `0x${'11'.repeat(20)}`;
    const addrB = `0x${'22'.repeat(20)}`;
    const addrBase = `0x${'33'.repeat(20)}`;
    const holderA = `0x${'aa'.repeat(20)}`;
    const holderB = `0x${'bb'.repeat(20)}`;
    let clock = Date.UTC(2026, 11, 15, 12, 0, 0);

    // 模拟升级前缺少 token_address 列的旧库行
    const dbPath = join(dir, TOKEN_REGIME_DB_FILE);
    const pre = new DatabaseSync(dbPath);
    try {
      pre.exec(`CREATE TABLE onchain_holder_snapshots (
        token_id TEXT NOT NULL,
        chain_id INTEGER NOT NULL,
        captured_at INTEGER NOT NULL,
        source_mode TEXT NOT NULL,
        top10_pct REAL,
        top20_pct REAL,
        total_supply REAL,
        holders_json TEXT NOT NULL,
        PRIMARY KEY (token_id, chain_id, captured_at)
      )`);
      pre.prepare(
        "INSERT INTO onchain_holder_snapshots VALUES ('cap', 1, ?, 'blockscout_v2', 99, 99, 1000, '[]')",
      ).run(clock - 60_000);
    } finally {
      pre.close();
    }

    const store = createTokenRegimeStore({ dir });
    const holderCalls: Array<{ chainId: number; tokenAddress: string }> = [];
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => clock,
      clients: {
        fetchBulkPerpMarkets: async () => ({ rows: [], venueStatus: {} }),
        fetchBinanceOpenInterestBatch: async () => new Map(),
        fetchTokenPerpHistory: async () => [],
        scanErc20Transfers: async () => ({ ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }),
        fetchHolders: async params => {
          holderCalls.push({ chainId: params.chainId, tokenAddress: params.tokenAddress.toLowerCase() });
          const isB = params.tokenAddress.toLowerCase() === addrB;
          return {
            ok: true,
            sourceMode: 'blockscout_v2',
            totalSupply: 1000,
            holders: [{ address: isB ? holderB : holderA, balanceTokens: isB ? 250 : 800, sharePct: isB ? 25 : 80 }],
            error: null,
            blockscoutCooldownUntil: null,
          };
        },
        fetchDexScreenerBatch: async () => ({ byAddress: new Map(), error: null }),
        fetchLlamaValuation: async () => ({ ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }),
        searchCandidates: async q => ({ query: q, contracts: [], protocols: [], errors: [] }),
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });
    try {
      // 升级后旧的 token_address=NULL 行不得再被 getLatestHolderSnapshots 读取
      assert.deepEqual(store.getLatestHolderSnapshots('cap'), []);

      feed.saveWatchedToken({
        id: 'cap',
        symbol: 'CAP',
        chains: [
          { chainId: 1, tokenAddress: addrA, decimals: 18, blockscoutBaseUrl: null },
          { chainId: 8453, tokenAddress: addrBase, decimals: 18, blockscoutBaseUrl: null },
        ],
      });
      await feed.pollOnce();
      const firstSnaps = store.getLatestHolderSnapshots('cap');
      assert.equal(firstSnaps.length, 2);
      assert.deepEqual(
        firstSnaps.map(s => [s.chainId, s.tokenAddress, s.top10Pct]),
        [
          [1, addrA, 80],
          [8453, addrBase, 80],
        ],
      );

      // 更换 ETH 合约 addrA -> addrB 且删除 Base 链：旧快照立即清除
      clock += 1_000;
      feed.saveWatchedToken({
        id: 'cap',
        symbol: 'CAP',
        chains: [
          { chainId: 1, tokenAddress: addrB, decimals: 18, blockscoutBaseUrl: null },
        ],
      });
      assert.deepEqual(store.getLatestHolderSnapshots('cap'), [], '换合约与删链后旧持仓快照必须立即清除');
      assert.deepEqual(feed.detailView('cap', '24h', '1h').onchain.holders, [], '详情页不得再暴露已解绑合约的旧 Top50');

      // 仅过 1 秒（远小于 30 分钟持仓刷新节流）：因链绑定变化已重置 lastHolderAt，下一轮立即拉取新合约持仓
      clock += 1_000;
      await feed.pollOnce();
      assert.deepEqual(holderCalls.slice(2), [{ chainId: 1, tokenAddress: addrB }]);
      const refreshed = store.getLatestHolderSnapshots('cap');
      assert.equal(refreshed.length, 1);
      assert.deepEqual([refreshed[0]!.chainId, refreshed[0]!.tokenAddress, refreshed[0]!.top10Pct], [1, addrB, 25]);
    } finally {
      feed.close();
    }
  });
});

test('token-regime stateView 未变更时复用不可变缓存命中 204，写入与变更立即失效', async () => {
  await withTempDir('tp-token-regime-cache-', async dir => {
    let clock = Date.UTC(2026, 11, 20, 12, 0, 0);
    const store = createTokenRegimeStore({ dir });
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => clock,
      log: () => {},
      clients: {
        fetchBulkPerpMarkets: async () => ({ rows: [], venueStatus: {} }),
        fetchBinanceOpenInterestBatch: async () => new Map(),
        fetchTokenPerpHistory: async () => [],
        scanErc20Transfers: async () => ({ ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }),
        fetchHolders: async () => ({ ok: true, sourceMode: 'blockscout_v2', top10Pct: null, top20Pct: null, totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null }),
        fetchDexScreenerBatch: async () => ({ byAddress: new Map(), error: null }),
        fetchLlamaValuation: async () => ({ ok: true, tvlUsd: null, fdvUsd: null, mcapUsd: null, source: 'mock', error: null }),
        searchCandidates: async q => ({ query: q, contracts: [], protocols: [], errors: [] }),
        getCooldownSnapshot: () => ({}),
        close: async () => {},
      },
    });
    try {
      await feed.pollOnce();
      const cache = new ReadViewCache();
      const v1 = feed.stateView();
      const r1 = readViewReply(cache, 'token-regime-state', '1', v1);
      assert.equal(r1.status, 200);
      const ver1 = r1.headers[READ_VERSION]!;

      clock += 3_000;
      const v2 = feed.stateView();
      assert.equal(v2, v1, '未变更 stateView 应返回同一不可变缓存对象');
      assert.equal(readViewReply(cache, 'token-regime-state', ver1, v2).status, 204);

      feed.saveWatchedToken({ id: 'btc', symbol: 'BTC', chains: [] });
      const v3 = feed.stateView();
      assert.notEqual(v3, v1);
      assert.equal(readViewReply(cache, 'token-regime-state', ver1, v3).status, 200);
    } finally {
      feed.close();
    }
  });
});

test('#90 P2-5：token-regime 暂停采样或无 perpetualQuotes 时，cachedStateView 覆盖 DefiLlama 估值过期与冷却结束边界', async () => {
  await withTempDir('tp-token-regime-p25-', async dir => {
    let clock = Date.UTC(2026, 11, 20, 12, 5, 0); // 距下一整点 13:00 有 55 分钟
    let defillamaCooldown: number | null = null;
    const store = createTokenRegimeStore({ dir });
    store.saveWatchedToken({ id: 'aave', symbol: 'AAVE', llamaSlug: 'aave', chains: [] }, clock);
    const feed = createTokenRegimeFeed({
      dir,
      store,
      now: () => clock,
      log: () => {},
      clients: {
        fetchBulkPerpMarkets: async () => ({ rows: [], venueStatus: {} }),
        fetchBinanceOpenInterestBatch: async () => new Map(),
        fetchTokenPerpHistory: async () => [],
        scanErc20Transfers: async () => ({ ok: true, events: [], lastBlock: 1, lastBlockHash: null, reorgDetected: false, truncated: false, endpointLabel: 'mock', error: null }),
        fetchHolders: async () => ({ ok: true, sourceMode: 'blockscout_v2', top10Pct: null, top20Pct: null, totalSupply: null, holders: [], error: null, blockscoutCooldownUntil: null }),
        fetchDexScreenerBatch: async () => ({ byAddress: new Map(), error: null }),
        fetchLlamaValuation: async () => ({ ok: true, tvlUsd: 10_000_000, fdvUsd: 50_000_000, mcapUsd: 40_000_000, source: 'mock', error: null }),
        searchCandidates: async q => ({ query: q, contracts: [], protocols: [], errors: [] }),
        getCooldownSnapshot: (): Record<string, number> => (defillamaCooldown !== null ? { defillama: defillamaCooldown } : {}),
        close: async () => {},
      },
    });
    try {
      // 完成一次采样获得新鲜估值（lastValuationAt = 12:05:00），再暂停采样并进入 DefiLlama 冷却（无 perpetualQuotes）
      await feed.pollOnce();
      store.saveSampling({ samplingEnabled: false }, clock);
      defillamaCooldown = clock + 10_000;

      // 1) 冷却结束边界：12:05:00 时处于冷却期 -> 12:05:11 越过 cooldownUntil，须立即失效缓存并清除冷却错误
      const vCool = feed.stateView();
      const valCool = vCool.sources.find(s => s.key === 'defillama')!;
      assert.equal(valCool.ok, false);
      assert.match(valCool.error ?? '', /DefiLlama 冷却中/);

      clock += 11_000; // 12:05:11 > 12:05:10（仍在同一小时内）
      defillamaCooldown = null;
      const vAfterCool = feed.stateView();
      assert.notEqual(vAfterCool, vCool, '越过 DefiLlama 冷却结束边界时必须失效缓存');
      const valFresh = vAfterCool.sources.find(s => s.key === 'defillama')!;
      assert.equal(valFresh.ok, true);
      assert.equal(valFresh.error, null);

      // 2) 估值过期边界（VALUATION_FRESH_MS = 20m）：12:25:01 越过 12:05:00 + 20m（仍在 12:xx 同一小时内），须立即失效缓存并报估值已过期
      clock = Date.UTC(2026, 11, 20, 12, 25, 1);
      const vExpired = feed.stateView();
      assert.notEqual(vExpired, vAfterCool, '越过 DefiLlama 估值有效期时必须失效缓存');
      const valExpired = vExpired.sources.find(s => s.key === 'defillama')!;
      assert.equal(valExpired.ok, false);
      assert.match(valExpired.error ?? '', /估值已过期/);
    } finally {
      feed.close();
    }
  });
});
