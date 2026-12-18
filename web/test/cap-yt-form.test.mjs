import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildCapYtPlotData,
  capYtDecayRow,
  capYtDisplayAt,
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
  parseManualHedgeDraft,
} from '../src/cap-yt/cap-yt-form.ts';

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
    generatedAt: 89_000, staleAfterMs: 180_000, sources: { positions: { ok: true, at: 1000 } },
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
    hedge: { positions: [{ source: 'manual', unrealizedPnlUsd: 20 }, { source: 'asset', unrealizedPnlUsd: 10 }] },
  };
  assert.equal(capYtDisplayAt(snap, 181_000).position.netPnlUsd, 17);
  const expired = capYtDisplayAt(snap, 181_001);
  assert.equal(expired.market.capPriceUsd, null);
  for (const key of ['dailyAccrualUsdNow', 'netPnlUsd', 'roiPct']) assert.equal(expired.position[key], null);
  for (const key of ['expectedCapValueUsd', 'netPnlUsd', 'roiPct', 'hedgedNetPnlUsd']) assert.equal(expired.scenarios[0][key], null);
  assert.equal(expired.position.breakevenCapPriceUsd, 0.06);
  assert.deepEqual(expired.hedge.positions.map(row => row.unrealizedPnlUsd), [null, 10]);
  assert.equal(snap.hedge.positions[0].unrealizedPnlUsd, 20);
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
  const sample = { at, ytTotal: 18_760_000, holders: 65, cumulativeCapAllocated: null, ytPriceUsd: 0.03067, capPriceUsd: 0.10027, myEffectiveYt: null, myAccruedCap: null };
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

  const expanded = capYtDecayRow({ ...sample, ytTotal: 65_000_000 });
  assert.ok(Math.abs(expanded.rewardUsdPerDay - 25_000_000 / 111.625 * 0.10027) < 1e-6);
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
