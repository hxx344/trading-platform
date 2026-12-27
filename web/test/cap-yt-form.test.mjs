import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCapYtHealthItems,
  buildCapYtPlotData,
  CAP_YT_TABS,
  capYtDecayRow,
  capYtDisplayAt,
  capYtHref,
  computeCapYtMaturityProgress,
  createCapYtSnapshotReceiver,
  EMPTY_MANUAL_HEDGE_DRAFT,
  fmtCompactNum,
  fmtCompactUsd,
  fmtDays,
  fmtDurationLeft,
  fmtPct,
  fmtPriceUsd,
  fmtSignedPct,
  fmtSignedUsd,
  fmtUsd,
  fmtUtcDateShort,
  fmtWalletTag,
  parseCapYtHistory,
  parseCapYtSnapshot,
  parseCostBasisDraft,
  parseWalletCostDraft,
  parseManualHedgeDraft,
  summarizeCapYtFundingOi,
  summarizeCapYtHealth,
  summarizeCapYtHedgePositions,
} from '../src/cap-yt/cap-yt-form.ts';

test('钱包成本与底息独立更新，0 覆盖，空白清除', () => {
  assert.deepEqual(parseWalletCostDraft({ cost: '20' }), { ok: true, patch: { costUsd: 20 } });
  assert.deepEqual(parseWalletCostDraft({ claimed: '0' }), { ok: true, patch: { claimedYieldOverrideUsd: 0 } });
  assert.deepEqual(parseWalletCostDraft({ claimed: ' ' }), { ok: true, patch: { claimedYieldOverrideUsd: null } });
  assert.equal(parseWalletCostDraft({ claimed: '-1' }).ok, false);
  assert.equal(parseWalletCostDraft({ cost: 'NaN', claimed: '5' }).ok, false);
});

test('仅空单过期保留 CAP 成本，底息过期撤销收益与自动领取值，保留补录', () => {
  const live = { ok: true, at: 1_000 };
  const base = {
    staleAfterMs: 180_000, sources: { price: live, positions: live, rpc: live, cap: live, asset: live },
    settlement: { netCostUsd: 100, lockedPnlUsd: 10, costPerCapUsd: 0.1 },
    market: { capPriceUsd: 1 }, position: { netPnlUsd: 55 }, scenarios: [{ hedgedNetPnlUsd: 33 }], funding: [], hedge: { positions: [] },
    wallets: [{ claimedYieldUsd: 5 }, { claimedYieldUsd: 8, claimedYieldOverrideUsd: 8 }],
  };
  assert.equal(capYtDisplayAt(base, 90_999).settlement.lockedPnlUsd, 10);
  const expired = capYtDisplayAt(base, 91_000);
  assert.equal(expired.settlement.lockedPnlUsd, null);
  assert.equal(expired.settlement.costPerCapUsd, 0.1);
  const withCash = { ...base, settlement: { ...base.settlement, cash: { at: 1_000, netUsd: 8 } } };
  const expiredCash = capYtDisplayAt(withCash, 91_000);
  assert.equal(expiredCash.settlement.costPerCapUsd, null);
  assert.equal(expiredCash.settlement.cash, null);
  assert.equal(expiredCash.scenarios[0].hedgedNetPnlUsd, null);
  const rpc = capYtDisplayAt({ ...base, sources: { ...base.sources, rpc: { ok: false } } }, 2_000);
  assert.equal(rpc.settlement, null);
  assert.equal(rpc.position.netPnlUsd, null);
  assert.equal(rpc.scenarios[0].hedgedNetPnlUsd, null);
  assert.deepEqual(rpc.wallets.map(w => w.claimedYieldUsd), [null, 8]);
});

test('parseCapYtSnapshot 与 parseCapYtHistory 拒绝畸形输入并接受合法载荷', () => {
  assert.throws(() => parseCapYtSnapshot(null), /格式无效/);
  assert.throws(() => parseCapYtSnapshot({ generatedAt: 1 }), /缺少必要字段/);
  const okSnap = parseCapYtSnapshot({
    generatedAt: 1_770_000_000_000,
    campaign: {},
    market: {},
    position: {},
    hedge: {},
    sources: {},
  });
  assert.equal(okSnap.generatedAt, 1_770_000_000_000);

  assert.throws(() => parseCapYtHistory('bad'), /格式无效/);
  assert.throws(() => parseCapYtHistory({ from: 1, to: 2 }), /缺少序列字段/);
  const okHist = parseCapYtHistory({
    generatedAt: 1,
    range: '7d',
    from: 100,
    to: 200,
    campaignPoints: [],
    localSamples: [],
    storage: { degraded: false, error: null },
  });
  assert.equal(okHist.range, '7d');
});

test('保存与刷新乱序返回不能覆盖较新的来源失败或持仓，同毫秒重新读取', () => {
  const receiver = createCapYtSnapshotReceiver();
  const accepted = [];
  const target = { commit: item => accepted.push(item), refresh: async () => { accepted.push('refresh'); } };
  const live = { generatedAt: 1000, price: 0.1 };
  const failed = { generatedAt: 3000, price: null };
  receiver.observe(live);
  receiver.publish(failed, target);
  receiver.publish({ ...live, generatedAt: 2000 }, target);
  assert.deepEqual(accepted, [failed]);
  receiver.observe({ generatedAt: 5000, manualShortCap: 1000 });
  receiver.publish({ ...live, generatedAt: 4000 }, target);
  receiver.publish({ ...live, generatedAt: 5000 }, target);
  assert.deepEqual(accepted, [failed, 'refresh']);
  // GET 已解析但 React 尚未渲染，不能依赖渲染后的 observe 才知道 t7 已经到达。
  const poll = { generatedAt: 7000, campaign: {}, market: { capPriceUsd: null }, position: {}, hedge: {}, sources: {} };
  const parse = receiver.parse;
  assert.equal(parse(poll), poll);
  receiver.publish({ ...live, generatedAt: 6000 }, target);
  assert.deepEqual(accepted, [failed, 'refresh']);
});

test('迟到的较新写应答不让服务器时间回退，持仓过期后仍不可用', () => {
  let local = 5_000;
  const receiver = createCapYtSnapshotReceiver(() => local);
  const first = {
    generatedAt: 89_000, market: {}, staleAfterMs: 180_000, sources: { positions: { ok: true, at: 1000 } },
    funding: [], scenarios: [], hedge: { positions: [] },
  };
  receiver.observe(first);
  const current = snap => capYtDisplayAt(snap, receiver.serverNow(snap.generatedAt, local)).sources.positions.ok;
  assert.equal(current(first), true);
  local += 6000;
  assert.equal(current(first), false);
  let saved;
  receiver.publish({ ...first, generatedAt: 90_000 }, { commit: snap => { saved = snap; } });
  assert.equal(current(saved), false);
  assert.equal(receiver.serverNow(saved.generatedAt, local), 95_000);
});

test('下一轮读取前 CAP 价格到期时，依赖旧价的估值和手动浮盈亏同步撤下', () => {
  const snap = {
    staleAfterMs: 180_000, sources: { price: { ok: true, at: 1000 } }, funding: [],
    market: { capPriceUsd: 0.1 },
    position: { dailyAccrualUsdNow: 23, netPnlUsd: 17, roiPct: 3, breakevenCapPriceUsd: 0.06 },
    scenarios: [{ expectedCapValueUsd: 12, netPnlUsd: 1, roiPct: 3, hedgedNetPnlUsd: 7 }],
    hedge: {
      hedgedUnrealizedPnlUsd: 30,
      lockedCapValueUsd: 100,
      positions: [
        { source: 'manual', qty: 100, entryPriceUsd: 0.3, unrealizedPnlUsd: 20 },
        { source: 'asset', qty: 100, entryPriceUsd: 0.2, unrealizedPnlUsd: 10 },
      ],
    },
  };
  assert.equal(capYtDisplayAt(snap, 181_000).position.netPnlUsd, 17);
  assert.equal(capYtDisplayAt(snap, 181_000).hedge.hedgedUnrealizedPnlUsd, 30);
  const expired = capYtDisplayAt(snap, 181_001);
  assert.equal(expired.market.capPriceUsd, null);
  for (const key of ['dailyAccrualUsdNow', 'netPnlUsd', 'roiPct']) assert.equal(expired.position[key], null);
  for (const key of ['expectedCapValueUsd', 'netPnlUsd', 'roiPct', 'hedgedNetPnlUsd']) assert.equal(expired.scenarios[0][key], null);
  assert.equal(expired.position.breakevenCapPriceUsd, 0.06);
  assert.deepEqual(expired.hedge.positions.map(row => row.unrealizedPnlUsd), [null, 10]);
  assert.deepEqual(expired.hedge.positions.map(row => row.notionalUsd), [30, undefined]);
  assert.equal(expired.hedge.hedgedUnrealizedPnlUsd, null);
  assert.equal(expired.hedge.lockedCapValueUsd, 100);
  assert.equal(snap.hedge.positions[0].unrealizedPnlUsd, 20);
  // 手动单缺开仓均价时，价格过期后该单名义估值与汇总锁定价值均须清空
  const missingEntry = capYtDisplayAt({
    ...snap,
    hedge: {
      hedgedUnrealizedPnlUsd: 20,
      lockedCapValueUsd: 50,
      positions: [
        { source: 'manual', qty: 100, entryPriceUsd: null, notionalUsd: 10, unrealizedPnlUsd: 20 },
      ],
    },
  }, 181_001);
  assert.equal(missingEntry.hedge.positions[0].notionalUsd, null);
  assert.equal(missingEntry.hedge.positions[0].unrealizedPnlUsd, null);
  assert.equal(missingEntry.hedge.hedgedUnrealizedPnlUsd, null);
  assert.equal(missingEntry.hedge.lockedCapValueUsd, null);
  // 纯自动空单（不含手动单）的价格过期仍保留交易所自身浮盈亏
  const assetOnly = capYtDisplayAt({
    ...snap,
    hedge: {
      hedgedUnrealizedPnlUsd: 10,
      lockedCapValueUsd: 20,
      positions: [{ source: 'asset', qty: 100, entryPriceUsd: 0.2, unrealizedPnlUsd: 10 }],
    },
  }, 181_001);
  assert.equal(assetOnly.hedge.hedgedUnrealizedPnlUsd, 10);
  assert.equal(assetOnly.hedge.lockedCapValueUsd, 20);
});

test('buildCapYtPlotData 处理空序列与双页签百万缩放', () => {
  const empty = buildCapYtPlotData({
    generatedAt: 1,
    range: '7d',
    from: 1_000,
    to: 2_000,
    campaignPoints: [],
    localSamples: [],
    storage: { degraded: false, error: null },
  }, 'yt');
  assert.equal(empty.hasData, false);
  assert.equal(empty.rows.length, 0);

  const hist = {
    generatedAt: 10_000,
    range: '30d',
    from: 1_000,
    to: 9_000,
    campaignPoints: [
      { at: 1_000, ytTotal: 10_000_000, holders: 200, cumulativeCapAllocated: 500_000, ytPriceUsd: null, capPriceUsd: null, myEffectiveYt: null, myAccruedCap: null },
      { at: 5_000, ytTotal: 16_000_000, holders: 360, cumulativeCapAllocated: 1_800_000, ytPriceUsd: null, capPriceUsd: null, myEffectiveYt: null, myAccruedCap: null },
    ],
    localSamples: [],
    storage: { degraded: false, error: null },
  };
  const ytPlot = buildCapYtPlotData(hist, 'yt');
  assert.equal(ytPlot.hasData, true);
  assert.equal(ytPlot.rows[0].ytM, 10);
  assert.equal(ytPlot.rows[1].ytM, 16);
  assert.ok(ytPlot.yDomain[1] >= 16);

  const capPlot = buildCapYtPlotData(hist, 'cap');
  assert.equal(capPlot.hasData, true);
  assert.equal(capPlot.rows[0].capM, 0.5);
  assert.equal(capPlot.rows[1].capM, 1.8);
  assert.ok(capPlot.yDomain[1] >= 1.8);
});

test('buildCapYtPlotData decay 页签用本地采样计算 YT 日衰减占每日 CAP 奖励百分比', () => {
  const at = Date.parse('2026-12-11T00:00:00.000Z');
  const sample = { at, dailyEmissionCap: 15e6 / 111.625, ytTotal: 18_760_000, holders: 65, cumulativeCapAllocated: null, ytPriceUsd: 0.03067, capPriceUsd: 0.10027, myEffectiveYt: null, myAccruedCap: null };
  const plot = buildCapYtPlotData({
    generatedAt: at,
    range: '7d',
    from: at - 3_600_000,
    to: at + 300_000,
    campaignPoints: [{ ...sample, ytPriceUsd: null, capPriceUsd: null }],
    localSamples: [{ ...sample, at: at + 300_000, capPriceUsd: null }, sample],
    storage: { degraded: false, error: null },
  }, 'decay');
  assert.equal(plot.hasData, true);
  assert.equal(plot.rows.length, 2);
  const [row, noPrice] = plot.rows;
  assert.equal(row.time, at);
  // 剩 97 天；活动总时长 111.625 天，基础池 15M → 134,378.5 CAP/天
  const decay = 18_760_000 * 0.03067 / 97;
  const reward = 15_000_000 / 111.625 * 0.10027;
  assert.ok(Math.abs(row.decayUsdPerDay - decay) < 1e-6);
  assert.ok(Math.abs(row.rewardUsdPerDay - reward) < 1e-6);
  assert.ok(Math.abs(row.decayPct - 44.02) < 0.01);
  assert.equal(noPrice.decayPct, null);
  assert.ok(plot.yDomain[0] <= 44 && plot.yDomain[1] >= 44.1);

  assert.equal(capYtDecayRow({ ...sample, ytTotal: 65_000_000 }).rewardUsdPerDay, reward);
  const expanded = capYtDecayRow({ ...sample, dailyEmissionCap: (25e6 - 2e6) / 97 });
  assert.ok(Math.abs(expanded.rewardUsdPerDay - 23e6 / 97 * 0.10027) < 1e-6);
  assert.equal(capYtDecayRow({ ...sample, dailyEmissionCap: null }).decayPct, null);
});

test('parseCostBasisDraft 与 parseManualHedgeDraft 校验边界并拦截 42 位以太坊地址', () => {
  assert.deepEqual(parseCostBasisDraft(''), { ok: true, value: null });
  assert.deepEqual(parseCostBasisDraft(' 42500.556 '), { ok: true, value: 42500.56 });
  assert.equal(parseCostBasisDraft('-10').ok, false);
  assert.equal(parseCostBasisDraft('abc').ok, false);

  const valid = parseManualHedgeDraft({
    ...EMPTY_MANUAL_HEDGE_DRAFT,
    venue: 'Gate',
    qty: '125000.12345',
    entryPriceUsd: '0.04125',
    note: '空单套保',
  });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.body.venue, 'Gate');
    assert.equal(valid.body.qty, 125000.1235);
    assert.equal(valid.body.entryPriceUsd, 0.04125);
    assert.equal(valid.body.note, '空单套保');
  }

  const addr = '0x' + 'ab'.repeat(20);
  assert.equal(parseManualHedgeDraft({ venue: addr, qty: '100', entryPriceUsd: '', note: '' }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '100', entryPriceUsd: '', note: `钱包 ${addr}` }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '0', entryPriceUsd: '', note: '' }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '0.00001', entryPriceUsd: '', note: '' }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '100', entryPriceUsd: '-0.1', note: '' }).ok, false);
  assert.equal(parseManualHedgeDraft({ venue: 'Gate', qty: '100', entryPriceUsd: '0.0000001', note: '' }).ok, false);
});

test('格式化函数对 null/负值/标签输出一致', () => {
  assert.equal(fmtCompactNum(null), '—');
  assert.equal(fmtCompactNum(15_970_000, 2), '15.97M');
  assert.equal(fmtCompactNum(48_500), '48.5k');
  assert.equal(fmtUsd(1234.5), '$1,234.50');
  assert.equal(fmtSignedUsd(-12.3), '-$12.30');
  assert.equal(fmtSignedUsd(12.3), '+$12.30');
  assert.equal(fmtCompactUsd(2_500_000), '$2.50M');
  assert.equal(fmtPriceUsd(0.0392, 4), '$0.0392');
  assert.equal(fmtPct(12.52), '12.52%');
  assert.equal(fmtSignedPct(-4.5), '-4.50%');
  assert.equal(fmtDays(236.44), '236.4 天');
  assert.equal(fmtWalletTag('主力钱包', '1a2b'), '主力钱包 (…1a2b)');
});

test('computeCapYtMaturityProgress 与 fmtDurationLeft 正确覆盖未开始、进行中、临近到期、已到期与异常区间', () => {
  const startAt = Date.parse('2026-11-26T09:00:00.000Z');
  const maturityAt = Date.parse('2027-03-18T00:00:00.000Z');
  const campaign = { startAt, maturityAt, daysLeft: 90, totalDays: 111.625 };

  // 未开始：进度 0%，同时准确给出距到期与距开始时长
  const before = computeCapYtMaturityProgress(campaign, Date.parse('2026-11-21T08:00:00.000Z'));
  assert.equal(before.status, 'before_start');
  assert.equal(before.elapsedPct, 0);
  assert.equal(before.remainingPct, 100);
  assert.equal(before.elapsedDays, 0);
  assert.equal(fmtDurationLeft(before.remainingMs), '116 天 16 小时');
  assert.equal(fmtDurationLeft(before.untilStartMs), '5 天 1 小时');

  // 进行中：精确比例与剩余时长
  const active = computeCapYtMaturityProgress(campaign, Date.parse('2026-12-17T12:30:00.000Z'));
  assert.equal(active.status, 'active');
  assert.ok(Math.abs(active.elapsedDays - 21.1458333) < 1e-4);
  assert.ok(Math.abs(active.elapsedPct - (21.1458333 / 111.625) * 100) < 1e-3);
  assert.ok(Math.abs(active.elapsedPct + active.remainingPct - 100) < 1e-9);
  assert.equal(fmtDurationLeft(active.remainingMs), '90 天 11 小时');

  // 临近到期（< 24 小时、< 1 小时、< 1 分钟）
  assert.equal(fmtDurationLeft((14 * 60 + 25) * 60_000), '14 小时 25 分');
  assert.equal(fmtDurationLeft(3 * 3600_000), '3 小时');
  assert.equal(fmtDurationLeft(45 * 60_000), '45 分钟');
  assert.equal(fmtDurationLeft(25_000), '不足 1 分钟');
  assert.equal(fmtDurationLeft(0), '0 分钟');
  assert.equal(fmtDurationLeft(-5000), '0 分钟');
  assert.equal(fmtDurationLeft(Number.NaN), '0 分钟');

  // 恰好到期与过期后
  const exact = computeCapYtMaturityProgress(campaign, maturityAt);
  assert.equal(exact.status, 'matured');
  assert.equal(exact.elapsedPct, 100);
  assert.equal(exact.remainingPct, 0);
  assert.equal(exact.remainingMs, 0);
  assert.equal(exact.daysLeft, 0);

  const after = computeCapYtMaturityProgress(campaign, maturityAt + 5 * 86_400_000);
  assert.equal(after.status, 'matured');
  assert.equal(after.elapsedPct, 100);
  assert.equal(after.remainingMs, 0);

  // 非法或退化时间区间安全兜底
  const fallbackNow = computeCapYtMaturityProgress(campaign, Number.NaN);
  assert.equal(fallbackNow.status, 'active');
  assert.ok(Math.abs(fallbackNow.daysLeft - 90) < 1e-6);

  const degenerate = computeCapYtMaturityProgress({ startAt: maturityAt, maturityAt: startAt, daysLeft: 0, totalDays: 10 }, maturityAt);
  assert.equal(degenerate.status, 'matured');
  assert.equal(degenerate.elapsedPct, 100);

  assert.equal(fmtUtcDateShort(startAt), '2026-11-26 09:00 UTC');
  assert.equal(fmtUtcDateShort(maturityAt), '2027-03-18 00:00 UTC');
  assert.equal(fmtUtcDateShort(Number.NaN), '—');
});

test('Cap YT 分区页签链接、数据源健康汇总与空单合计行纯函数边界正确', () => {
  assert.deepEqual(CAP_YT_TABS.map(t => capYtHref(t.id)), ['#/cap-yt', '#/cap-yt/hedge', '#/cap-yt/market', '#/cap-yt/dump', '#/cap-yt/alerts']);

  const now = 1_770_000_060_000;
  const okSource = { ok: true, at: now - 5_000, error: null };
  const baseData = {
    assetStatus: { enabled: true, imported: true, evmWalletCount: 2, positionsStatus: 'ok', positionsError: null },
    market: { capPriceUsd: 0.04, capPriceSource: 'Gate' },
    sources: {
      asset: okSource,
      rpc: { ...okSource, detail: 'mock-rpc' },
      cap: okSource,
      pendle: okSource,
      price: okSource,
      funding: okSource,
      upbit: { ...okSource, detail: 'KRW-CAP · 30 档' },
      positions: okSource,
      morpho: { ...okSource, detail: '1 池' },
    },
    storage: { degraded: false, error: null },
    morpho: { marketCount: 1, activeMarketCount: 0, totalSupplyUsd: 10, totalBorrowUsd: 0, markets: [] },
    alertsSummary: { enabled: false, robotAvailable: true, activeRuleCount: 0, scanOk: true, lastAlertAt: null },
  };
  const okItems = buildCapYtHealthItems(baseData, now);
  assert.equal(okItems.length, 11);
  const okSum = summarizeCapYtHealth(okItems, false);
  assert.equal(okSum.tone, 'ok');
  assert.equal(okSum.okCount, 10);
  assert.equal(okSum.activeCount, 10);

  const errItems = buildCapYtHealthItems({
    ...baseData,
    sources: { ...baseData.sources, price: { ok: false, at: null, error: '价格源超时' } },
    storage: { degraded: true, error: 'sqlite readonly' },
  }, now);
  const errSum = summarizeCapYtHealth(errItems, false);
  assert.equal(errSum.tone, 'err');
  assert.equal(errSum.errorCount, 2);
  assert.match(errSum.label, /2 项异常/);

  // unconfigured 自动持仓：健康时归 muted，过期/异常时透出 err，首轮同步前透出 warn（与页面降级口径一致）
  const uncfgHealthy = buildCapYtHealthItems({
    ...baseData,
    assetStatus: { ...baseData.assetStatus, positionsStatus: 'unconfigured', positionsError: null },
    sources: { ...baseData.sources, positions: { ok: true, at: now - 10_000, error: null } },
  }, now);
  const uncfgHealthyPos = uncfgHealthy.find(item => item.id === 'positions');
  assert.equal(uncfgHealthyPos?.tone, 'muted');
  assert.equal(uncfgHealthyPos?.value, '未配置');

  const uncfgExpired = buildCapYtHealthItems({
    ...baseData,
    assetStatus: { ...baseData.assetStatus, positionsStatus: 'unconfigured', positionsError: null },
    sources: { ...baseData.sources, positions: { ok: false, at: now - 120_000, error: '自动持仓时间异常或已过期' } },
  }, now);
  const uncfgExpiredPos = uncfgExpired.find(item => item.id === 'positions');
  assert.equal(uncfgExpiredPos?.tone, 'err');
  assert.equal(uncfgExpiredPos?.value, '自动持仓时间异常或已过期');
  assert.equal(summarizeCapYtHealth(uncfgExpired, false).tone, 'err');

  const uncfgBooting = buildCapYtHealthItems({
    ...baseData,
    assetStatus: { ...baseData.assetStatus, positionsStatus: 'unconfigured', positionsError: null },
    sources: { ...baseData.sources, positions: { ok: false, at: null, error: null } },
  }, now);
  const uncfgBootingPos = uncfgBooting.find(item => item.id === 'positions');
  assert.equal(uncfgBootingPos?.tone, 'warn');
  assert.equal(uncfgBootingPos?.value, '等待同步');
  const warnSum = summarizeCapYtHealth(uncfgBooting, false);
  assert.equal(warnSum.tone, 'warn');
  assert.equal(warnSum.warnCount, 1);
  assert.match(warnSum.label, /同步中/);

  // 全源健康但快照刷新失败时，摘要必须透出「刷新异常」
  const snapFailedSum = summarizeCapYtHealth(okItems, true);
  assert.equal(snapFailedSum.tone, 'err');
  assert.equal(snapFailedSum.errorCount, 0);
  assert.match(snapFailedSum.label, /刷新异常/);

  // 持仓来源不可靠或为空时不返回合计行
  const hedge = {
    totalHedgedCap: 500_000,
    weightedEntryPriceUsd: 0.042,
    positions: [
      { id: 'a', source: 'asset', qty: 380_000, entryPriceUsd: 0.0428, unrealizedPnlUsd: 1368 },
      { id: 'm', source: 'manual', qty: 120_000, entryPriceUsd: 0.0395, unrealizedPnlUsd: 36 },
    ],
  };
  assert.equal(summarizeCapYtHedgePositions(hedge, false), null);
  assert.equal(summarizeCapYtHedgePositions({ ...hedge, positions: [] }, true), null);
  const full = summarizeCapYtHedgePositions(hedge, true);
  assert.deepEqual(full, {
    count: 2,
    totalQty: 500_000,
    weightedEntryPriceUsd: 0.042,
    totalUnrealizedPnlUsd: 1404,
    pnlComplete: true,
  });
  // 价格过期导致任一手动单浮盈亏为 null 时，总浮盈亏必须为 null，避免拼接半数合计
  const partial = summarizeCapYtHedgePositions({
    ...hedge,
    positions: [hedge.positions[0], { ...hedge.positions[1], unrealizedPnlUsd: null }],
  }, true);
  assert.equal(partial?.totalUnrealizedPnlUsd, null);
  assert.equal(partial?.pnlComplete, false);
});

test('capYtDisplayAt 与 summarizeCapYtFundingOi 按独立 openInterestAt 淘汰旧未平仓量、保留合法 0 并更新有效覆盖与合计（#235）', () => {
  const t0 = 1_770_000_000_000;
  const snap = {
    generatedAt: t0,
    staleAfterMs: 180_000,
    sources: {
      cap: { ok: true, at: t0, error: null },
      rpc: { ok: true, at: t0, error: null },
      asset: { ok: true, at: t0, error: null },
      pendle: { ok: true, at: t0, error: null },
      price: { ok: true, at: t0, error: null },
      funding: { ok: true, at: t0, error: null },
      positions: { ok: true, at: t0, error: null },
    },
    market: { capPriceUsd: 0.04, capPriceSource: 'Gate' },
    position: { dailyAccrualUsdNow: 10, netPnlUsd: 5, roiPct: 2, breakevenCapPriceUsd: 0.03 },
    scenarios: [],
    hedge: { hedgedUnrealizedPnlUsd: 0, lockedCapValueUsd: 0, positions: [] },
    funding: [
      { venue: 'Binance', symbol: 'CAPUSDT', markPriceUsd: 0.04, fundingRatePeriod: 0.0002, intervalHours: 4, fundingAnnualizedPct: 43.8, openInterestUsd: 10_000_000, source: 'platform', updatedAt: t0, fundingAt: t0, openInterestAt: t0 },
      { venue: 'Bybit', symbol: 'CAPUSDT', markPriceUsd: 0.04, fundingRatePeriod: 0.0001, intervalHours: 4, fundingAnnualizedPct: 21.9, openInterestUsd: 0, source: 'platform', updatedAt: t0, fundingAt: t0, openInterestAt: t0 },
      { venue: 'OKX', symbol: 'CAP-USDT-SWAP', markPriceUsd: 0.04, fundingRatePeriod: 0.0001, intervalHours: 8, fundingAnnualizedPct: 10.95, openInterestUsd: 2_500_000, source: 'platform', updatedAt: t0, fundingAt: t0, openInterestAt: t0 - 150_000 },
      { venue: 'Aster', symbol: 'CAPUSDT', markPriceUsd: 0.04, fundingRatePeriod: 0.0002, intervalHours: 4, fundingAnnualizedPct: 43.8, openInterestUsd: null, source: 'platform', updatedAt: t0, fundingAt: t0, openInterestAt: null },
    ],
  };

  // 1) 新鲜窗口内（+60s）：全部 3 个有 OI 的场所（含合法 0）计入有效覆盖 3/4 与合计 $12.5M
  const fresh = capYtDisplayAt(snap, t0 + 60_000);
  const freshOi = summarizeCapYtFundingOi(fresh.funding, snap.funding);
  assert.deepEqual(freshOi, { validCount: 3, totalCount: 4, expiredCount: 0, totalOpenInterestUsd: 12_500_000 });
  assert.equal(fresh.funding[1].openInterestUsd, 0, '合法 0 值在有效期内必须保留');

  // 2) 超过价格有效期（+200s > 180s）且 OKX OI 已超 300s（150s+200s=350s），但 Binance/Bybit 仍在 300s 内
  const mid = capYtDisplayAt(snap, t0 + 200_000);
  assert.equal(mid.funding[0].markPriceUsd, null, '超过 180s 后标记价清除');
  assert.equal(mid.funding[0].openInterestUsd, 10_000_000, '300s 内的直接 OI 不受 180s 价格过期误伤');
  assert.equal(mid.funding[1].openInterestUsd, 0);
  assert.equal(mid.funding[2].openInterestUsd, null, '较早采样的 OKX OI 超 300s 先行剔除');
  assert.deepEqual(summarizeCapYtFundingOi(mid.funding, snap.funding), {
    validCount: 2, totalCount: 4, expiredCount: 1, totalOpenInterestUsd: 10_000_000,
  });

  // 3) 超过 OI 有效期（+301s > 300s）：全部旧 OI 清除，有效覆盖归 0、不输出合计值、记录 expiredCount=3
  const expired = capYtDisplayAt(snap, t0 + 300_001);
  assert.deepEqual(expired.funding.map(r => r.openInterestUsd), [null, null, null, null]);
  assert.deepEqual(summarizeCapYtFundingOi(expired.funding, snap.funding), {
    validCount: 0, totalCount: 4, expiredCount: 3, totalOpenInterestUsd: null,
  });

  // 4) 缺失 openInterestAt 的旧结构载荷，即便 updatedAt 是新鲜的也不得把旧 OI 计入覆盖与合计
  const missingAtSnap = {
    ...snap,
    funding: [{ ...snap.funding[0], openInterestAt: undefined }],
  };
  const missingAtDisplay = capYtDisplayAt(missingAtSnap, t0 + 5_000);
  assert.equal(missingAtDisplay.funding[0].openInterestUsd, null);
  assert.deepEqual(summarizeCapYtFundingOi(missingAtDisplay.funding, missingAtSnap.funding), {
    validCount: 0, totalCount: 1, expiredCount: 1, totalOpenInterestUsd: null,
  });

  // 5) Pendle / Morpho 随浏览器时钟过期：sources.pendle/morpho 同步转 false，并清空旧 ytPriceUsd / underlyingApyPct / 估值
  const pendleSnap = {
    ...snap,
    sources: {
      ...snap.sources,
      morpho: { ok: true, at: t0, error: null },
    },
    market: { ...snap.market, ytPriceUsd: 0.042, ptPriceUsd: 0.958, impliedApyPct: 12, underlyingApyPct: 5.5 },
    position: { ...snap.position, basisMode: 'mark', basisUsd: 4200, currentValueUsd: 4200, expectedYieldUsd: 100, netBurnUsd: 4100 },
    wallets: [{ walletId: 'w1', currentValueUsd: 4200, expectedYieldUsd: 100 }],
  };
  const pendleExpired = capYtDisplayAt(pendleSnap, t0 + 180_001);
  assert.equal(pendleExpired.sources.pendle.ok, false);
  assert.equal(pendleExpired.sources.morpho.ok, false);
  assert.equal(pendleExpired.market.ytPriceUsd, null);
  assert.equal(pendleExpired.market.underlyingApyPct, null);
  assert.equal(pendleExpired.position.currentValueUsd, null);
  assert.equal(pendleExpired.position.expectedYieldUsd, null);
  assert.equal(pendleExpired.position.basisUsd, null);
  assert.equal(pendleExpired.wallets[0].currentValueUsd, null);

  // 6) Upbit 盘口与参考价随浏览器时钟过期：sources.upbit 转 false 且 dump.upbit / 估值同步清除
  const dumpSnap = {
    ...snap,
    sources: {
      ...snap.sources,
      upbit: { ok: true, at: t0, error: null, detail: 'KRW-CAP · 30 档' },
    },
    dump: {
      progress: {
        roundStartIso: '2026-12-18T12:00:00.000Z',
        anchorBlock: 26_680_988,
        anchorAtIso: '2026-12-21T19:55:50.000Z',
        depositedCap: 9_840_000,
        depositedUsd: 393_600,
        depositTxCount: 10,
        activeChannels: 1,
        knownChannels: 8,
        baselineDec17Cap: 65_150_000,
        baselineDec17Channels: 7,
        progressVsDec17Pct: 15.1,
        upbitHotExternalInCap: 10_490_000,
        upbitHotExternalOutCap: 37_670_000,
        upbitHotNetExternalCap: -27_180_000,
        ledgerComplete: true,
      },
      inventory: {
        corePendingCap: 69_360_000,
        corePendingUsd: 2_774_400,
        coreReadCount: 8,
        coreTotalCount: 8,
        safeCap: 62_600_000,
        stagedNewCap: 5_000_000,
        residualCap: 1_760_000,
        routerCap: 5_050_000,
        watchCap: 14_170_000,
        upbitHotCap: 95_000_000,
        bybitEstimate: {
          initialStagedCap: 49_500_000,
          trackedOutflowCap: 5_000_000,
          estimatedRemainingCap: 44_500_000,
          estimatedRemainingUsd: 1_780_000,
          isEstimate: true,
          note: '估算',
        },
        combinedOverhangEstimateCap: 113_860_000,
      },
      wallets: [{
        key: 'safe_6b00',
        group: 'core',
        role: 'multisig',
        roleLabel: '主力 Safe 多签',
        addrShort: '0x6b00…d596',
        capBalance: 62_600_000,
        capValueUsd: 2_504_000,
        ethBalance: 0.01,
        gasReady: true,
        note: '',
      }],
      upbit: {
        ok: true,
        fetchedAt: t0,
        exchangeTimestamp: t0,
        krwUsdt: 1475,
        priceKrw: 124,
        priceUsd: 0.08407,
        refPriceUsd: 0.04,
        refPriceSource: 'Bybit (平台行情)',
        premiumPct: 110.18,
        change24hPct: -1.5,
        volume24hCap: 10_000_000,
        volume24hUsd: 840_000,
        bestBidKrw: 123.9,
        bestAskKrw: 124.1,
        spreadBps: 16.1,
        levels: 30,
        bid2Cap: 1_500_000,
        bid2Usd: 125_000,
        bid2Complete: true,
        bid5Cap: 3_000_000,
        bid5Usd: 250_000,
        bid5Complete: true,
        ask2Cap: 1_200_000,
        ask2Usd: 100_000,
        ask2Complete: true,
        ask5Cap: 2_500_000,
        ask5Usd: 210_000,
        ask5Complete: true,
        fxBasisLabel: '按 Upbit KRW-USDT 折算',
      },
      recentEvents: [],
      historicalWaves: [],
      scan: {
        state: 'live',
        lastScannedBlock: 26_680_990,
        headBlock: 26_680_990,
        behindBlocks: 0,
        gapBlocks: 0,
        ledgerComplete: true,
        lastScanAt: t0,
        error: null,
        discoveredChannels: 0,
      },
    },
  };
  const separateClocks = (tickerAt, fxAt) => capYtDisplayAt({
    ...dumpSnap, dump: { ...dumpSnap.dump, upbit: { ...dumpSnap.dump.upbit, tickerAt, fxAt } },
  }, t0 + 1).dump.upbit;
  const quiet = separateClocks(t0 - 180_000, t0);
  assert.equal(quiet.ok, true);
  assert.equal(quiet.priceKrw, null);
  assert.equal(quiet.premiumPct, null);
  assert.equal(quiet.bid2Usd, 125_000);
  const noFx = separateClocks(t0, t0 - 180_000);
  assert.equal(noFx.priceKrw, 124);
  assert.equal(noFx.priceUsd, null);
  assert.equal(noFx.ask2Usd, null);
  assert.equal(noFx.premiumPct, null);
  assert.equal(noFx.bid2Cap, 1_500_000);
  const dumpExpired = capYtDisplayAt(dumpSnap, t0 + 180_001);
  assert.equal(dumpExpired.sources.upbit.ok, false);
  assert.equal(dumpExpired.sources.rpc.ok, false);
  assert.equal(dumpExpired.dump.upbit.ok, false);
  assert.equal(dumpExpired.dump.upbit.priceKrw, null);
  assert.equal(dumpExpired.dump.progress.depositedUsd, null);
  assert.equal(dumpExpired.dump.inventory.coreReadCount, 0);
  assert.equal(dumpExpired.dump.inventory.corePendingCap, null);
  assert.equal(dumpExpired.dump.inventory.combinedOverhangEstimateCap, null);
  assert.equal(dumpExpired.dump.inventory.bybitEstimate.estimatedRemainingCap, 44_500_000);
  assert.equal(dumpExpired.dump.wallets[0].capBalance, null);
  assert.equal(dumpExpired.dump.wallets[0].capValueUsd, null);
  assert.equal(dumpExpired.dump.wallets[0].ethBalance, null);
  assert.equal(dumpExpired.dump.wallets[0].gasReady, null);

  // P2-4：Upbit 原本离线时，Bybit 报价单独过期而 Gate 价格仍有效 -> dump 美元估值切换到有效 Gate 价
  const offlineUpbitSnap = {
    ...dumpSnap,
    sources: {
      ...dumpSnap.sources,
      upbit: { ok: false, at: null, error: '冷却中' },
      price: { ok: true, at: t0 + 100_000, error: null },
      rpc: { ok: true, at: t0 + 100_000, error: null },
    },
    market: { ...dumpSnap.market, capPriceUsd: 0.035, capPriceSource: 'Gate' },
    funding: [{ venue: 'Bybit', symbol: 'CAPUSDT', markPriceUsd: 0.04, fundingRatePeriod: 0, intervalHours: 4, fundingAnnualizedPct: 0, openInterestUsd: null, source: 'platform', updatedAt: t0, openInterestAt: null }],
    dump: { ...dumpSnap.dump, upbit: { ...dumpSnap.dump.upbit, ok: false, priceKrw: null, priceUsd: null, refPriceUsd: null, refPriceSource: null, premiumPct: null } },
  };
  for (const expired of ['tickerAt', 'fxAt']) {
    const recent = t0 + 100_000;
    const fallback = capYtDisplayAt({
      ...offlineUpbitSnap,
      sources: { ...offlineUpbitSnap.sources, upbit: { ok: true, at: recent, error: null } },
      dump: { ...dumpSnap.dump, upbit: {
        ...dumpSnap.dump.upbit, fetchedAt: recent, exchangeTimestamp: recent,
        tickerAt: recent, fxAt: recent, [expired]: t0,
      } },
    }, t0 + 185_000);
    assert.equal(fallback.dump.upbit.ok, true);
    assert.equal(fallback.dump.upbit.priceUsd, null);
    assert.equal(fallback.dump.upbit.premiumPct, null);
    assert.equal(fallback.dump.upbit.refPriceUsd, 0.035);
    assert.equal(fallback.dump.upbit.refPriceSource, 'Gate');
  }
  const switched = capYtDisplayAt(offlineUpbitSnap, t0 + 185_000);
  assert.equal(switched.sources.price.ok, true);
  assert.equal(switched.dump.progress.depositedUsd, Math.round(9_840_000 * 0.035 * 100) / 100);
});

test('capYtDisplayAt 在 positions 源超 120s 过期或不可用时清除自动空单行与依赖自动空单的覆盖率/hedgedNetPnlUsd', () => {
  const t0 = 1_000_000;
  const freshSource = { ok: true, at: t0, error: null };
  const snap = {
    staleAfterMs: 180_000,
    assetStatus: { enabled: true, imported: true, evmWalletCount: 1, positionsStatus: 'ok', positionsError: null },
    sources: {
      price: freshSource,
      positions: freshSource,
      rpc: freshSource,
      cap: freshSource,
      asset: freshSource,
      pendle: freshSource,
    },
    funding: [],
    market: { capPriceUsd: 0.1, capPriceSource: 'Gate', totalTvlUsd: 10_000_000 },
    campaign: { progressToExpansionPct: 15.38 },
    position: { basisMode: 'cost', dailyAccrualUsdNow: 20, expectedCapValueUsd: 500, netPnlUsd: 120, roiPct: 12, breakevenCapPriceUsd: 0.05 },
    scenarios: [{ id: 'current', expectedCapValueUsd: 500, expectedTotalReturnUsd: 520, netPnlUsd: 120, roiPct: 12, breakevenCapPriceUsd: 0.05, hedgedNetPnlUsd: 53050.37 }],
    hedge: {
      autoShortCap: 380000,
      manualShortCap: 50000,
      totalHedgedCap: 430000,
      weightedEntryPriceUsd: 0.045,
      hedgedNotionalUsd: 19350,
      hedgedUnrealizedPnlUsd: 1500,
      coverageAccruedPct: 86,
      coverageExpectedPct: 60.12,
      netUnhedgedCap: 285000,
      lockedCapValueUsd: 19350,
      positions: [
        { id: 'auto-1', source: 'asset', venue: 'Binance', accountName: '主户', symbol: 'CAPUSDT', qty: 380000, entryPriceUsd: 0.0428, markPriceUsd: 0.1, notionalUsd: 38000, unrealizedPnlUsd: 1368, note: '', updatedAt: t0 },
        { id: 'man-1', source: 'manual', venue: 'Gate', accountName: '手动记录', symbol: 'CAP-PERP', qty: 50000, entryPriceUsd: 0.06, markPriceUsd: 0.1, notionalUsd: 5000, unrealizedPnlUsd: 132, note: '手动套保', updatedAt: t0 },
      ],
    },
  };

  // 未过期时保留自动+手动空单与覆盖率、hedgedNetPnlUsd
  const active = capYtDisplayAt(snap, t0 + 30_000);
  assert.equal(active.hedge.positions.length, 2);
  assert.equal(active.hedge.coverageExpectedPct, 60.12);
  assert.equal(active.scenarios[0].hedgedNetPnlUsd, 53050.37);

  // 超 120s 过期后（价格/Pendle/RPC 仍新鲜 < 180s）：剔除 source==='asset'，保留 manual，依赖自动空单的覆盖率与 hedgedNetPnlUsd 全部置 null（格式化为“—”）
  const stale125s = capYtDisplayAt(snap, t0 + 125_000);
  assert.equal(stale125s.sources.positions.ok, false);
  assert.equal(stale125s.assetStatus.positionsStatus, 'unavailable');
  assert.deepEqual(stale125s.hedge.positions.map(r => r.id), ['man-1']);
  assert.equal(stale125s.hedge.autoShortCap, 0);
  assert.equal(stale125s.hedge.manualShortCap, 50000);
  assert.equal(stale125s.hedge.totalHedgedCap, 50000);
  assert.equal(stale125s.hedge.coverageAccruedPct, null);
  assert.equal(stale125s.hedge.coverageExpectedPct, null);
  assert.equal(stale125s.hedge.netUnhedgedCap, null);
  assert.equal(stale125s.hedge.lockedCapValueUsd, null);
  assert.equal(stale125s.hedge.hedgedUnrealizedPnlUsd, null);
  assert.equal(fmtPct(stale125s.hedge.coverageExpectedPct, 1), '—');
  assert.equal(stale125s.scenarios[0].hedgedNetPnlUsd, null);
  assert.equal(fmtSignedUsd(stale125s.scenarios[0].hedgedNetPnlUsd), '—');
  // 未对冲净盈亏不依赖自动空单，仍保留
  assert.equal(stale125s.scenarios[0].netPnlUsd, 120);

  // 冷启动 positionsStatus === 'unavailable' 时同样清空自动空单衍生指标
  const unavailable = capYtDisplayAt({
    ...snap,
    assetStatus: { ...snap.assetStatus, positionsStatus: 'unavailable', positionsError: '拉取失败' },
  }, t0 + 1_000);
  assert.deepEqual(unavailable.hedge.positions.map(r => r.id), ['man-1']);
  assert.equal(unavailable.hedge.coverageExpectedPct, null);
  assert.equal(unavailable.scenarios[0].hedgedNetPnlUsd, null);

  // positionsStatus === 'unconfigured' 且 sources.positions.ok 时（用户未配置自动持仓），保留手动覆盖率与 hedgedNetPnlUsd
  const unconfigured = capYtDisplayAt({
    ...snap,
    assetStatus: { ...snap.assetStatus, positionsStatus: 'unconfigured' },
    hedge: {
      ...snap.hedge,
      autoShortCap: 0,
      totalHedgedCap: 50000,
      coverageExpectedPct: 6.99,
      positions: [snap.hedge.positions[1]],
    },
  }, t0 + 1_000);
  assert.equal(unconfigured.hedge.coverageExpectedPct, 6.99);
  assert.equal(unconfigured.scenarios[0].hedgedNetPnlUsd, 53050.37);
});
