import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { ladderMetricsView, ladderView, shadowView, snapshotView } from '../../src/service/xyz-lab.ts';
import { hidden, json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const symbols = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS'];
const now = Date.UTC(2026, 11, 12, 12, 18);
const replay = {
  kind: 'replay', from: now - 245_000, to: now - 5_000, version: 4,
  pairs: symbols.map(symbol => ({ symbol, samples: 13, gaps: 45, signals: 0, entries: 0, netUsd: null, drawdownUsd: null })),
};
const performance = { kind: 'performance', from: now - 2_000_000, to: now - 680_000, version: 3,
  samples: 511, beforeMs: 119, afterMs: 19.4 };
const iteration = { revision: 5, at: now - 3000, published: 4, stage: 'done', rounds: [replay, performance] };
const snapshot = {
  schema: 1, version: 4, startedAt: now - 245_000, segments: 45, bytes: 193442, lastSealMs: 3.2,
  stream: { from: now - 16_000, to: now - 1000, cpuPercent: 0.411, rssBytes: 101_050_000,
    pairs: symbols.map(symbol => ({ symbol, xyz: 1, io: 1, advances: 2, samples: 1, stale: 13 })) }, iteration,
};

for (const size of [viewport, mobile]) test('研究室迭代状态、时效、历史和恢复 ' + size.width, async t => {
  let view = { now, state: 'waiting', snapshot: { ...snapshot, startedAt: now - 5000, stream: null, iteration: null } };
  let reads = 0;
  const site = await serve(t, () => ({ views: { xyzLab: async () => { reads++; return view; } } }));
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/xyz-lab');
  const panel = page.locator('[data-xyz-lab]');
  const refresh = panel.getByRole('button', { name: '刷新', exact: true });
  await panel.getByText(/等待首个 15 秒窗口/).waitFor();
  if (size === viewport) {
    await page.locator('.open-pages a[href="#/xyz-lab"]').waitFor();
    await page.locator('.workspace-rail button.rail-item.active[aria-label="研究室"]').waitFor();
  }
  view = { now, state: 'ok', snapshot };
  await refresh.click();
  await panel.getByText('已完成', { exact: true }).waitFor();
  await panel.getByText(/当前原型仅提供采集和验证摘要/).waitFor();
  const replayTable = panel.getByRole('table', { name: '按标的统计模拟回放' });
  assert.equal(await replayTable.locator('tbody tr').count(), 7);
  assert.equal(await replayTable.getByText('—', { exact: true }).count(), 14);
  assert.equal(await panel.getByRole('table', { name: '按标的统计盘口采集' }).locator('tbody tr').count(), 7);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (process.env.TP_LAB_SHOTS) {
    await page.screenshot({ path: join(process.env.TP_LAB_SHOTS, 'lab-' + size.width + '.png'), fullPage: true, animations: 'disabled' });
  }
  await panel.getByText(/所有标的均有数据缺口/).waitFor();
  const perf = panel.locator('.xyz-round').last();
  await perf.locator('summary').click();
  await perf.getByText(/119 ms.*19.4 ms/).waitFor();
  const inserted = { ...performance, from: now - 600_000, to: now - 300_000, beforeMs: 100, afterMs: 10 };
  const more = { ...snapshot, iteration: { ...iteration, revision: 6, rounds: [inserted, replay, performance] } };
  for (const state of ['quiet', 'unpaired']) {
    view = { now, state, snapshot: { ...more, stream: { ...more.stream,
      pairs: symbols.map(symbol => ({ symbol, xyz: state === 'quiet' ? 0 : 1, io: 0, advances: 0, samples: 0, stale: 14 })) } } };
    await refresh.click();
    await panel.getByText(state === 'quiet' ? /未收到盘口帧/ : /没有合格的双腿样本/).waitFor();
    assert.ok(await perf.getByText(/119 ms.*19.4 ms/).isVisible(), '新轮次插入后已展开记录不关闭');
  }
  view = { now: now + 46_000, state: 'stale', snapshot: more };
  await refresh.click();
  await panel.getByText(/采集已过期/).first().waitFor();
  assert.ok(await perf.getByText(/119 ms.*19.4 ms/).isVisible());
  view = { now, state: 'offline', snapshot: null };
  await refresh.click();
  await panel.getByText(/采集离线.*保留上次快照/).waitFor();
  assert.equal(await replayTable.locator('tbody tr').count(), 7);
  const result = { ...replay, pairs: replay.pairs.map((row, i) => i ? row :
    { ...row, entries: 1, signals: 1, gaps: 0, netUsd: -1.75, drawdownUsd: 2.5 }) };
  view = { now, state: 'ok', snapshot: { ...snapshot, iteration: { ...iteration, revision: 6, rounds: [result] } } };
  await refresh.click();
  await replayTable.getByText('-1.75', { exact: true }).waitFor();
  assert.equal(await panel.getByText(/保留上次快照/).count(), 0);
  await panel.getByText(/模拟盈利 0 个.*亏损 1 个/).waitFor();
  await panel.getByText('本机约每 15 分钟检查一次').waitFor();
  for (const minutes of [29, 31]) {
    const at = now + minutes * 60_000;
    view = { now: at, state: 'ok', snapshot: { ...snapshot, stream: { ...snapshot.stream, from: at - 15_000, to: at } } };
    await refresh.click();
    await panel.getByText('平台查询 2026-12-12 20:' + (18 + minutes) + ':00').waitFor();
    assert.equal(await panel.getByText(/研究验证进度超过 30 分钟未更新.*不影响上方实盘执行器与实时行情采集/).count(), minutes > 30 ? 1 : 0);
    assert.equal(await panel.getByText(/采集已过期/).count(), 0);
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (size === viewport) {
    await page.clock.install();
    await hidden(page, true);
    const n = reads;
    await page.clock.fastForward(12_000);
    assert.equal(reads, n);
    view = { now, state: 'ok', snapshot: { ...snapshot, iteration: { ...iteration, stage: 'review' } } };
    await hidden(page, false);
    await panel.getByText('复核中', { exact: true }).waitFor();
  }
});

const source = JSON.parse(readFileSync(new URL('../../test/fixtures/xyz-lab-v1.json', import.meta.url), 'utf8'));
const sample = JSON.parse(readFileSync(new URL('../../test/fixtures/xyz-lab-research.json', import.meta.url), 'utf8'));
const progress = {
  ...sample, completed: 6,
  rows: [
    ...sample.rows.map(r => ({ ...r, round: r.round + 4 })),
    ...['复核七个标的的缺口', '检查时间戳推进', '统计双腿信号', '校验首个窗口'].map((topic, i) => ({
      ...sample.rows[1], round: 4 - i, topic, finding: null,
      from: sample.rows[1].from - (i + 1) * 60_000, to: sample.rows[1].to - (i + 1) * 60_000,
    })),
  ],
};

for (const size of [viewport, mobile]) test('研究室课题、交接、证据窗口与单次测时 ' + size.width, async t => {
  const { at, rows } = progress;
  let view = snapshotView({ ...source, research: progress }, at);
  const site = await serve(t, () => ({ views: { xyzLab: async () => view } }));
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/xyz-lab');
  const panel = page.locator('[data-xyz-lab]');
  const research = panel.getByRole('region', { name: '研究进度' });
  const bar = research.getByRole('progressbar', { name: '本任有效轮次' });
  const refresh = panel.getByRole('button', { name: '刷新' });
  const latest = research.locator('article').first();
  await research.getByText(progress.focus).waitFor();
  assert.equal(await bar.getAttribute('value'), '6');
  assert.equal(await bar.getAttribute('max'), '12');
  for (const text of [rows[0].topic, rows[0].finding, rows[0].next, '双腿样本 14', '配对信号 3', '模拟入场 3', '缺口行 1']) {
    await latest.getByText(text, { exact: true }).waitFor();
  }
  await research.getByText('工具已发布，待服务器回执').waitFor();
  await research.getByText('测时记录 2026-12-12 08:59:30').waitFor();
  assert.equal(await research.getByText(/未下单|未成交/).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  if (process.env.TP_LAB_SHOTS) {
    await page.screenshot({ path: join(process.env.TP_LAB_SHOTS, 'research-' + size.width + '.png'), fullPage: true, animations: 'disabled' });
  }
  const past = research.getByText('回看此前 5 轮研究');
  await past.focus();
  await page.keyboard.press('Enter');
  await research.getByText(rows[1].finding).waitFor();
  assert.equal(await research.getByRole('article').count(), 6);
  assert.equal(await research.getByText('暂无与本轮对应的模拟回放').count(), 5);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  const nextAt = at + 360_000;
  const handover = { ...progress, at: nextAt, completed: 12, phase: 'handover', focus: null,
    rows: rows.map(row => ({ ...row, round: row.round + 6, from: row.from + 360_001, to: row.to + 360_000 })),
    trial: { at: nextAt, state: 'review' } };
  view = snapshotView({ ...source, research: handover }, nextAt + 46_000, view.snapshot);
  await page.waitForResponse(r => r.url().endsWith('/api/xyz-lab'), { timeout: 5_000 });
  await research.getByText('等待下一任指挥接手').waitFor();
  await panel.getByText(/采集已过期/).waitFor();
  await research.getByText('交接中', { exact: true }).waitFor();
  await research.getByText('需要人工核账').waitFor();
  assert.equal(await bar.getAttribute('value'), '12');
  await latest.getByText('暂无与本轮对应的模拟回放').waitFor();
  await latest.getByText(/09:05:45\.001/).waitFor();
  assert.equal(await latest.getByText(/配对信号|模拟入场|缺口行/).count(), 0);
  assert.ok(await research.getByText(rows[1].finding).isVisible(), '刷新后保留展开状态');
  const later = nextAt + 31 * 60_000;
  const idle = { ...handover, at: nextAt + 47_000, generation: 2, completed: 0, phase: 'idle', trial: null };
  view = snapshotView({ ...source, stream: { ...source.stream, from: later - 15_000, to: later }, research: idle }, later, view.snapshot);
  await refresh.click();
  await panel.getByText(/研究进度超过 30 分钟未更新.*不影响上方实盘执行器与实时行情采集/).waitFor();
  await research.getByText('上次阶段 · 空闲').waitFor();
  await research.getByText(/第 2 任指挥/).waitFor();
  await latest.getByText(/最近完成 · 第 1 任 · 第 12 轮/).waitFor();
  await research.getByText('NVDA 单次测时 · 未回传').waitFor();
  assert.equal(await bar.getAttribute('value'), '0');
  assert.equal(await panel.getByText(/采集已过期/).count(), 0);
  view = { now: later, state: 'error', snapshot: null };
  await refresh.click();
  await panel.getByText(/摘要异常.*保留上次快照/).waitFor();
  await latest.getByText(rows[0].finding).waitFor();
  view = snapshotView({ ...source, research: null }, at);
  await refresh.click();
  await panel.getByText(/研究进度尚未回传或未通过校验/).waitFor();
  assert.equal(await research.count(), 0);
  assert.equal(await panel.getByRole('table', { name: '按标的统计模拟回放' }).locator('tbody tr').count(), 7);
  view = snapshotView({ ...source, research: { ...idle, at, generation: 1, rows: [] } }, at);
  await refresh.click();
  await research.getByText('尚无已核实的研究轮次').waitFor();
  assert.equal(await research.locator('article').count(), 0);
});

const carryV2Ladder = {
  schema: 1, at: now - 500, symbol: 'DRAM', state: 'holding', reason: 'ready', checkedAt: now - 1000,
  rolling: {
    policy: 'carry-v2', samples: 3820, sourceAt: now - 400, book: 'l2', sellXyz: 14.25, buyXyz: -3.1,
    since: now - 7_200_000, peakSell: 21.5, peakBuy: 11.4, reached: 12, cost: 3, moved: 4, submitted: 2,
    fairBasisBp: 1.5, sigmaBp: 5.8, carryBph: 0.42, minsToSettle: 16.5, settleCushionBp: 0.9,
    holdingForFunding: false, confirmCount: 3, cbUntil: now + 60_000, liqDistPct: 38.5, prepMs: { last: 13.4, p50: 10.2 },
  },
  side: 'sellXyz', layers: 2, bands: { open: [10, 15, 20, 25, 30], close: [-5, 0, 5, 10, 15] },
  cycles: 9, xyzQty: -15.25, ioQty: 15.25, cashUsdc: 64.12, feeUsdc: -4.15, fundingUsdc: 2.34,
  expectedRebateUsdc: 0.654321, selfUsdc: 0.54321, referralUsdc: 0.111111, receivedUsdc: null,
  lastAction: 'open', lastAt: now - 20_000,
};

const percentileV1Ladder = {
  schema: 1, at: now - 400, symbol: 'NVDA', state: 'watching', reason: 'ready', checkedAt: now - 900,
  rolling: {
    policy: 'percentile-v1', samples: 950, sourceAt: now - 300, book: 'l2Book', sellXyz: 6.2, buyXyz: 1.8,
    since: now - 3_600_000, peakSell: 13.1, peakBuy: 8.4, reached: 6, cost: 1, moved: 2, submitted: 1,
  },
  side: null, layers: 0, bands: { open: [12, 18, 24], close: [2, 5, 8] },
  cycles: 4, xyzQty: 0, ioQty: 0, cashUsdc: 18.4, feeUsdc: -1.6, fundingUsdc: 0.5,
  expectedRebateUsdc: 0.25, selfUsdc: 0.2, referralUsdc: 0.05, receivedUsdc: null,
  lastAction: 'close', lastAt: now - 45_000,
};

for (const size of [viewport, mobile]) test('研究室实盘执行器三代展示、双路隔离、降级与 401 清空 ' + size.width, async t => {
  // 18744 采集离线时，18745 实盘执行器仍正常展示与刷新
  let view = { now, state: 'offline', snapshot: null, ladder: ladderView(carryV2Ladder, now) };
  const site = await serve(t, () => ({ views: { xyzLab: async () => view } }));
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/xyz-lab');
  const panel = page.locator('[data-xyz-lab]');
  const ladder = panel.getByRole('region', { name: '实盘执行器' });
  const refresh = panel.getByRole('button', { name: '刷新', exact: true });

  await ladder.getByText('DRAM 实盘执行器').waitFor();
  await ladder.getByText('carry-v2 自适应', { exact: true }).waitFor();
  await ladder.getByText('空 XYZ / 多 IO · 2 / 5 档', { exact: true }).waitFor();
  await ladder.getByText(/卖 XYZ 14\.25 \/ 买 XYZ -3\.1 bp/).waitFor();
  await ladder.getByText(/实收返还：暂未回传/).waitFor();
  await ladder.getByText(/公允基差 1\.5 bp/).waitFor();
  await ladder.getByText(/逐仓强平距离 38\.5%/).waitFor();
  await ladder.getByText(/准备耗时 13\.4 \/ P50 10\.2 ms/).waitFor();
  await panel.getByText('采集离线', { exact: true }).waitFor();
  assert.equal(await ladder.getByRole('button').count(), 0, '实盘面板纯只读，无任何操作按钮');
  assert.equal(await panel.locator('[style]').count(), 0, '零内联样式');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);

  // 18744 继续离线，18745 实盘档数变化可正常刷新
  const nextNow = now + 2_000;
  view = {
    now: nextNow, state: 'offline', snapshot: null,
    ladder: ladderView({ ...carryV2Ladder, at: nextNow - 300, layers: 3, rolling: { ...carryV2Ladder.rolling, sourceAt: nextNow - 200 } }, nextNow),
  };
  await refresh.click();
  await ladder.getByText('空 XYZ / 多 IO · 3 / 5 档', { exact: true }).waitFor();

  // percentile-v1 正常空仓与报价超过 2 秒过期
  view = { now, state: 'ok', snapshot, ladder: ladderView(percentileV1Ladder, now) };
  await refresh.click();
  await ladder.getByText('NVDA 实盘执行器').waitFor();
  await ladder.getByText('动态分位', { exact: true }).waitFor();
  await ladder.getByText('空仓 · 0 / 3 档', { exact: true }).waitFor();
  await ladder.getByText(/卖 XYZ 6\.2 \/ 买 XYZ 1\.8 bp/).waitFor();

  view = {
    now, state: 'ok', snapshot,
    ladder: ladderView({ ...percentileV1Ladder, rolling: { ...percentileV1Ladder.rolling, sourceAt: now - 3_000 } }, now),
  };
  await refresh.click();
  await ladder.getByText('等待执行器有效报价', { exact: true }).waitFor();
  await ladder.getByText(/报价过期/).waitFor();
  assert.equal(await ladder.getByText(/卖 XYZ 6\.2/).count(), 0);

  // r11 旧版无 rolling，且 checking / attention 不得推定为空仓
  const { rolling: _r, ...legacyBase } = percentileV1Ladder;
  view = {
    now, state: 'ok', snapshot,
    ladder: ladderView({ ...legacyBase, state: 'attention', reason: 'external', layers: 0, xyzQty: 0, ioQty: 0 }, now),
  };
  await refresh.click();
  await ladder.getByText('旧版固定加点', { exact: true }).waitFor();
  await ladder.getByText('待核实', { exact: true }).waitFor();
  await ladder.getByText(/实盘执行器需要人工核查/).waitFor();
  assert.equal(await ladder.getByText(/空仓 ·/).count(), 0);

  view = {
    now, state: 'ok', snapshot,
    ladder: ladderView({ ...legacyBase, state: 'halted', reason: 'paused', layers: 0, xyzQty: 0, ioQty: 0 }, now),
  };
  await refresh.click();
  await ladder.getByText(/实盘执行器已停新（手动停新）/).waitFor();

  // 18745 过期与断开降级：保留上次快照并隐藏实时价差，不影响下方采集面板
  view = { now: now + 6_000, state: 'ok', snapshot, ladder: ladderView(carryV2Ladder, now + 6_000) };
  await refresh.click();
  await ladder.getByText(/执行器回报已过期，保留上次快照/).waitFor();
  await ladder.getByText(/上次状态 · 持仓中/).waitFor();
  await ladder.getByText(/连接或回报异常，已隐藏实时价差/).waitFor();
  assert.equal(await ladder.getByText(/卖 XYZ 14\.25/).count(), 0);

  view = { now: now + 8_000, state: 'ok', snapshot, ladder: { state: 'offline', snapshot: null } };
  await refresh.click();
  await ladder.getByText(/执行器未连接，保留上次快照/).waitFor();
  await ladder.getByText(/上次 空 XYZ \/ 多 IO · 2 \/ 5 档/).waitFor();
  assert.equal(await panel.getByRole('table', { name: '按标的统计盘口采集' }).locator('tbody tr').count(), 7);

  view = { now: now + 10_000, state: 'ok', snapshot, ladder: { state: 'error', snapshot: null } };
  await refresh.click();
  await ladder.getByText(/执行器回报异常，保留上次快照/).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);

  // 401 会话失效后，双路保留快照一并清空，恢复后不残留旧仓位
  view = { now: now + 12_000, state: 'offline', snapshot: null, ladder: { state: 'offline', snapshot: null } };
  await page.route('**/api/xyz-lab', route => json(route, { message: '替身会话已失效' }, 401), { times: 1 });
  await refresh.click();
  await page.getByText(/会话已失效，请刷新页面重新登录/).waitFor();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await ladder.getByText(/127\.0\.0\.1:18745\/v1\/ladder 无响应/).waitFor();
  assert.equal(await ladder.getByText(/DRAM 实盘执行器/).count(), 0, '401 清空后不得残留旧实盘快照');
  assert.equal(await panel.getByText(/保留上次快照/).count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
});

for (const size of [viewport, mobile]) test('研究室异常诊断提示、未核实防误判与 DEX 待机引导 ' + size.width, async t => {
  let varlighterRequests = 0;
  let view = { now, state: 'ok', snapshot, ladder: ladderView(carryV2Ladder, now) };
  const site = await serve(t, () => ({ views: { xyzLab: async () => view } }));
  const page = await openPage(t, browser, site, size);
  await page.route('**/api/varlighter/**', async route => {
    varlighterRequests++;
    await route.abort();
  });
  await page.goto(site.origin + '/#/xyz-lab');
  const panel = page.locator('[data-xyz-lab]');
  const ladder = panel.getByRole('region', { name: '实盘执行器' });
  const refresh = panel.getByRole('button', { name: '刷新', exact: true });

  // 1) halted + paused 且 sourceAt === null：不显示「等待双腿报价 · 待接入」
  view = {
    now, state: 'ok', snapshot,
    ladder: ladderView({
      ...carryV2Ladder,
      state: 'halted', reason: 'paused', side: null, layers: 0, xyzQty: 0, ioQty: 0,
      rolling: { ...carryV2Ladder.rolling, samples: 0, sourceAt: null, book: null, sellXyz: null, buyXyz: null },
    }, now),
  };
  await refresh.click();
  await ladder.getByText('已停新 · 手动停新', { exact: true }).waitFor();
  await ladder.getByText('因停新暂未订阅双腿报价 · 0 组', { exact: true }).waitFor();
  assert.equal(await ladder.getByText(/等待双腿报价|待接入/).count(), 0);

  // 2) halted + uncertain 且 0 档：触发 LADDER_UNCERTAIN_REASONS 未核实保护，不显示 0 / 5 档
  view = {
    now, state: 'ok', snapshot,
    ladder: ladderView({
      ...carryV2Ladder,
      state: 'halted', reason: 'uncertain', side: null, layers: 0, xyzQty: 0, ioQty: 0,
      rolling: { ...carryV2Ladder.rolling, samples: 0, sourceAt: null, book: null, sellXyz: null, buyXyz: null },
    }, now),
  };
  await refresh.click();
  await ladder.getByText('待核实', { exact: true }).waitFor();
  await ladder.getByText(/排查指引（uncertain）/).waitFor();
  assert.equal(await ladder.getByText(/0 \/ 5 档/).count(), 0);

  // 3) halted + partial 有非零档位时标注回传档数并附带排查指引
  view = {
    now, state: 'ok', snapshot,
    ladder: ladderView({ ...carryV2Ladder, state: 'halted', reason: 'partial', side: 'sellXyz', layers: 2 }, now),
  };
  await refresh.click();
  await ladder.getByText('待核实（回传 空 XYZ / 多 IO · 2 / 5 档）', { exact: true }).waitFor();
  await ladder.getByText(/排查指引（partial）/).waitFor();

  // 4) attention + blocked 且 sourceAt === null
  view = {
    now, state: 'ok', snapshot,
    ladder: ladderView({
      ...carryV2Ladder,
      state: 'attention', reason: 'blocked', side: null, layers: 0, xyzQty: 0, ioQty: 0,
      rolling: { ...carryV2Ladder.rolling, samples: 0, sourceAt: null, book: null, sellXyz: null, buyXyz: null },
    }, now),
  };
  await refresh.click();
  await ladder.getByText('受异常状态阻塞，未启用盘口订阅 · 0 组', { exact: true }).waitFor();
  await ladder.getByText(/排查指引（blocked）/).waitFor();

  // 5) state === 'waiting' 下的 authorization 与 network 异常 reason 均有排查指引 Callout
  for (const [reason, needle] of [['authorization', /排查指引（authorization）/], ['network', /排查指引（network）/]]) {
    view = {
      now, state: 'ok', snapshot,
      ladder: ladderView({
        ...carryV2Ladder,
        state: 'waiting', reason, side: null, layers: 0, xyzQty: 0, ioQty: 0,
        rolling: { ...carryV2Ladder.rolling, samples: 0, sourceAt: null, book: null, sellXyz: null, buyXyz: null },
      }, now),
    };
    await refresh.click();
    await ladder.getByText(needle).waitFor();
    await ladder.getByText('受异常状态阻塞，未启用盘口订阅 · 0 组', { exact: true }).waitFor();
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  assert.equal(await panel.locator('[style]').count(), 0);

  // 6) DEX 未启用时访问 #/varlighter 与子页签（含冷启动直达）均不发轮询请求，引导前往 #/xyz-lab
  await page.evaluate(() => { location.hash = '#/varlighter'; });
  const vlPage = page.locator('[data-varlighter]');
  await vlPage.getByText('DEX 价差服务未开启或已由外部原型接管').waitFor();
  assert.equal(varlighterRequests, 0, 'DEX 未启用时不得轮询 /api/varlighter/*');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  await vlPage.getByRole('link', { name: /前往 XYZ–IO 迭代/ }).click();
  await panel.waitFor();
  assert.equal(await page.evaluate(() => location.hash), '#/xyz-lab');

  // 冷启动直接打开 #/varlighter/arb（在 /api/shell 返回前即拦截子页签轮询）
  const coldPage = await openPage(t, browser, site, size);
  let coldVarRequests = 0;
  await coldPage.route('**/api/varlighter/**', async route => {
    coldVarRequests++;
    await route.abort();
  });
  await coldPage.goto(site.origin + '/#/varlighter/arb');
  await coldPage.locator('[data-varlighter]').getByText('DEX 价差服务未开启或已由外部原型接管').waitFor();
  assert.equal(coldVarRequests, 0, '冷启动直达 #/varlighter/arb 在 /api/shell 就绪前亦不得发 /api/varlighter/* 请求');
});

const allLadderSymbols = ['NVDA', 'DRAM', 'SNDK', 'EWY', 'MU', 'SOXL', 'NBIS', 'SKHX', 'GOOGL', 'META', 'AAPL'];

const r23Metrics = {
  schema: 1, at: now - 500, version: 23, algoVersion: 'carry-v3.5',
  modeFlags: { paused: false, flatten: false, upgrading: false },
  events: { bootId: 'a1b2c3d4e5f6', seq: 42, writtenBytes: 25_088, rotated: false, lastEventAt: now - 1_000, dropped: 0 },
  session: { startedAt: now - 3_600_000, fills: 6, zeroMisses: 2, partials: 1, rescues: 1, rejectsByCode: { ioc_cancel: 2, oracle: 1 } },
  lifetime: { cycles: 14, cashUsdc: 120.5, feeUsdc: -12.3, fundingUsdc: 4.2, expectedRebateUsdc: 1.85 },
  adverseSlipBp: { last: 1.8, max: 4.5, recent3: [1.2, 2.4, 1.8] },
  prepMs: { last: 12.5, p50: 10.1, p95: 19.8, lastDecision: 1.2, lastSign: 8.4, lastWal: 2.9 },
  httpRttMs: { last: 85.2, p50: 78.4, p95: 142.6 },
  unrealizedUsd: 3.45,
  periodCashUsdc: -18.2,
  topGateBlocks: [{ reason: 'baRt_guard', count: 19 }, { reason: 'depth_below_min', count: 7 }],
  walBytes: 0,
};

const makeShadowLedger = (name, delayMs, mtmWithRebateUsd) => ({
  name, feeBps: 0.864, delayMs, equityUsd: 2000,
  entries: 12, naturalCloses: 10, forcedCloses: 1, legAborts: 1,
  openLayers: 2, inventoryUsd: 600, turnoverUsd: 14_400,
  grossUsd: 18.5, feesUsd: 1.24, fundingUsd: 0.42, cashNetUsd: 17.68,
  expectedRebateUsd: 0.72, selfRebateUsd: 0.56, referralRebateUsd: 0.16,
  netWithRebateUsd: 18.4, unrealizedUsd: 1.15,
  mtmNoRebateUsd: mtmWithRebateUsd - 0.72, mtmWithRebateUsd, maxDrawdownWithRebateUsd: 4.2,
});

const r23Shadow = {
  schema: 1, policy: 'carry-v2', algoVersion: 'carry-v3.5',
  at: now - 1_000, startedAt: now - 86_400_000, restarts: 1, gapMs: 1200, ticks: 84_210,
  contextAt: now - 5_000, minsToSettle: 18.5,
  conservative: makeShadowLedger('conservative', 150, 19.55),
  ideal: makeShadowLedger('ideal', 0, 24.8),
  symbols: allLadderSymbols.map((symbol, i) => ({
    symbol, warmed: i < 9, samples: 1200 + i * 10, sourceAt: i === 10 ? null : now - 800,
    book: i === 10 ? null : i % 2 === 0 ? 'l2' : 'l2Book',
    basisBp: i === 10 ? null : 4.25 - i * 0.4, fairBasisBp: i === 10 ? null : 1.1,
    sigmaBp: 5.5 + i * 0.2, carryBuyBph: 0.35 - i * 0.05, settleCushionBp: 0.6,
    holdingForFunding: false, aIsolated: i === 10 ? null : true, bIsolated: i === 10 ? null : false,
    side: i === 0 ? 'sellXyz' : i === 1 ? 'buyXyz' : null,
    layers: i < 2 ? 1 : 0, inventoryUsd: i < 2 ? 300 : 0, holdHours: i < 2 ? 1.25 : 0,
    entries: i < 4 ? 3 : 0, naturalCloses: i < 4 ? 2 : 0, legAborts: i === 0 ? 1 : 0,
    cashNetUsd: i === 0 ? 6.4 : i === 1 ? -1.2 : 0, expectedRebateUsd: i < 4 ? 0.18 : 0,
    netWithRebateUsd: i === 0 ? 6.58 : i === 1 ? -1.02 : 0, mtmWithRebateUsd: i === 0 ? 7.15 : i === 1 ? -0.45 : 0,
  })),
};

for (const size of [viewport, mobile]) test('研究室 r23 指标、落盘健康、安全平仓/升级冻结与影子模拟面板 ' + size.width, async t => {
  let view = {
    now, state: 'ok', snapshot,
    ladder: ladderView(carryV2Ladder, now),
    ladderMetrics: ladderMetricsView(r23Metrics, now),
    shadow: shadowView(r23Shadow, now),
  };
  const site = await serve(t, () => ({ views: { xyzLab: async () => view } }));
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/xyz-lab');
  const panel = page.locator('[data-xyz-lab]');
  const ladder = panel.getByRole('region', { name: '实盘执行器' });
  const shadowRegion = panel.getByRole('region', { name: '影子策略对照' });
  const refresh = panel.getByRole('button', { name: '刷新', exact: true });

  // 1) r23 carry-v3.5 全量指标、去重死字段与影子模拟 11 标的表
  await ladder.getByText('carry-v3.5 · r23', { exact: true }).waitFor();
  await ladder.getByText('落盘正常 · 42 条', { exact: true }).waitFor();
  await ladder.getByText(/未实现 MTM：.*3\.45 USDC/).waitFor();
  await ladder.getByText(/初始基准（随持仓衰减）/).waitFor();
  await ladder.getByText(/当期止损净现金：.*-18\.20/).waitFor();
  await ladder.getByText(/本次执行：成交 6 · 零成交 2 · 部分 1 · 追平 1/).waitFor();
  await ladder.getByText(/逆向滑点：1\.8 \/ 最大 4\.5 \/ 近 3 笔均 1\.8 bp/).waitFor();
  await ladder.getByText(/准备耗时 P50 10\.1 \/ P95 19\.8 ms（决策 1\.2 · 签名 8\.4 · WAL 2\.9）/).waitFor();
  await ladder.getByText(/交易所往返 P50 78\.4 \/ P95 142\.6 ms/).waitFor();
  await ladder.getByText(/事件账本 42 条 · 24\.5 KiB/).waitFor();
  await ladder.getByText(/近 5 分钟主要门控拦截：往返点差过宽 19 · 顶档深度不足 7/).waitFor();
  await ladder.getByText(/交易所拒单：IOC 未成撤销 2 · 预言机偏离拒单 1/).waitFor();
  assert.equal(await ladder.getByText(/资费垫|收息暂留/).count(), 0, 'carry-v3.5 隐藏失效的 carry-v2 资费垫/收息暂留字段');
  assert.equal(await ladder.getByText(/准备耗时 13\.4/).count(), 0, '接入 /v1/metrics 后不重复展示 rolling.prepMs');

  await shadowRegion.getByText('模拟 · 非实盘', { exact: true }).waitFor();
  await shadowRegion.getByText(/保守 0\.864 bp \/ 150 ms 对照理想 0\.864 bp \/ 0 ms（不代表实盘成交与收益）/).waitFor();
  const shadowTable = shadowRegion.getByRole('table', { name: '按标的统计影子模拟' });
  assert.equal(await shadowTable.locator('tbody tr').count(), 11);
  const totals = shadowRegion.locator('.xyz-ladder-grid');
  const historyFlags = totals.getByText('（历史估值）', { exact: true });
  const nvdaRow = shadowTable.getByRole('row', { name: /NVDA/ });
  const dramRow = shadowTable.getByRole('row', { name: /DRAM/ });
  await shadowTable.getByRole('row', { name: /AAPL/ }).getByText('时间未知').waitFor();
  assert.equal(await historyFlags.count(), 0, '仅空仓标的缺少盘口不影响已有持仓估值');
  assert.equal(await ladder.getByRole('button').count(), 0, '实盘面板纯只读');
  assert.equal(await shadowRegion.getByRole('button').count(), 0, '影子面板纯只读');
  assert.equal(await panel.locator('[style]').count(), 0, '零内联样式');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);

  // 2) 落盘丢弃 + WAL 待提交告警
  view = {
    ...view,
    ladderMetrics: ladderMetricsView({
      ...r23Metrics,
      events: { ...r23Metrics.events, dropped: 3 },
      walBytes: 256,
    }, now),
  };
  await refresh.click();
  await ladder.getByText('落盘丢弃 3 条', { exact: true }).waitFor();
  await ladder.getByText('WAL 待提交 256 B', { exact: true }).waitFor();
  await ladder.getByText(/事件账本出现 3 条落盘丢弃.*当前 intent\.wal 有 256 B 待提交/).waitFor();

  // 3) 预热态 bands === null 时 carry-v3.5 正确按 3 档展示而非 5 档
  view = {
    ...view,
    ladder: ladderView({
      ...carryV2Ladder,
      state: 'waiting', reason: 'warming', side: null, layers: 0, bands: null, xyzQty: 0, ioQty: 0,
    }, now),
    ladderMetrics: ladderMetricsView(r23Metrics, now),
  };
  await refresh.click();
  await ladder.getByText('空仓 · 0 / 3 档', { exact: true }).waitFor();
  assert.equal(await ladder.getByText(/0 \/ 5 档/).count(), 0);

  // 4) flatten 模式：持仓 / 未知 / 0 层残留净数量均不得误报已归零；仅 flatVerified 时标安全平仓已归零
  view = {
    ...view,
    ladder: ladderView({ ...carryV2Ladder, state: 'halted', reason: 'paused', layers: 2 }, now),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, modeFlags: { paused: true, flatten: true, upgrading: false } }, now),
  };
  await refresh.click();
  await ladder.getByText('安全平仓中', { exact: true }).waitFor();
  await ladder.getByText(/管理员安全平仓开关已开启/).waitFor();
  assert.equal(await ladder.getByText(/手动停新/).count(), 0);

  // layers/qty 未知时标「安全平仓（待核实）」，绝不误报已归零
  view = {
    ...view,
    ladder: ladderView({ ...carryV2Ladder, state: 'halted', reason: 'paused', side: null, layers: null, xyzQty: null, ioQty: null }, now),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, modeFlags: { paused: true, flatten: true, upgrading: false } }, now),
  };
  await refresh.click();
  await ladder.getByText('安全平仓（待核实）', { exact: true }).waitFor();
  assert.equal(await ladder.getByText('安全平仓已归零', { exact: true }).count(), 0);

  // layers === 0 但仍存在净仓残留（xyzQty/ioQty 非零）时继续标「安全平仓中」，绝不误报已归零
  view = {
    ...view,
    ladder: ladderView({ ...carryV2Ladder, state: 'halted', reason: 'paused', side: 'sellXyz', layers: 0, xyzQty: -0.5, ioQty: 0.5 }, now),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, modeFlags: { paused: true, flatten: true, upgrading: false } }, now),
  };
  await refresh.click();
  await ladder.getByText('安全平仓中', { exact: true }).waitFor();
  assert.equal(await ladder.getByText('安全平仓已归零', { exact: true }).count(), 0);

  // 严格归零（flatVerified）后才标「安全平仓已归零」
  view = {
    ...view,
    ladder: ladderView({ ...carryV2Ladder, state: 'halted', reason: 'paused', side: null, layers: 0, xyzQty: 0, ioQty: 0 }, now),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, modeFlags: { paused: true, flatten: true, upgrading: false } }, now),
  };
  await refresh.click();
  await ladder.getByText('安全平仓已归零', { exact: true }).waitFor();

  view = {
    ...view,
    ladder: ladderView({ ...carryV2Ladder, state: 'halted', reason: 'paused' }, now),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, modeFlags: { paused: true, flatten: false, upgrading: true } }, now),
  };
  await refresh.click();
  await ladder.getByText('升级核账中（只读冻结）', { exact: true }).waitFor();
  await ladder.getByText(/自动升级只读核账中/).waitFor();

  // upgrading 模式不掩盖 authorization 排查指引
  view = {
    ...view,
    ladder: ladderView({ ...carryV2Ladder, state: 'waiting', reason: 'authorization' }, now),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, modeFlags: { paused: true, flatten: false, upgrading: true } }, now),
  };
  await refresh.click();
  await ladder.getByText('升级核账中（只读冻结）', { exact: true }).waitFor();
  await ladder.getByText(/排查指引（authorization）/).waitFor();

  // 危急态（attention + partial）不得被 upgrading/flatten 掩盖
  view = {
    ...view,
    ladder: ladderView({ ...carryV2Ladder, state: 'attention', reason: 'partial' }, now),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, modeFlags: { paused: true, flatten: true, upgrading: true } }, now),
  };
  await refresh.click();
  await ladder.getByText('需核查 · 部分成交或持仓异常', { exact: true }).waitFor();
  assert.equal(await ladder.getByText('升级核账中（只读冻结）', { exact: true }).count(), 0);

  // 4.5) 原型键名（如 toString）安全回退原字符串，不得命中 Object.prototype
  view = {
    ...view,
    ladder: ladderView(carryV2Ladder, now),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, topGateBlocks: [{ reason: 'toString', count: 4 }] }, now),
  };
  await refresh.click();
  await ladder.getByText(/近 5 分钟主要门控拦截：toString 4/).waitFor();
  assert.equal(await ladder.getByText(/native code|function/).count(), 0);

  // 4.6) /v1/ladder 故障保留旧快照或 /v1/metrics 自身过期（>5s）时，不得将新旧快照混显
  view = {
    ...view,
    ladder: { state: 'error', snapshot: null },
    ladderMetrics: ladderMetricsView(r23Metrics, now),
  };
  await refresh.click();
  await ladder.getByText(/执行器回报异常，保留上次快照/).waitFor();
  assert.equal(await ladder.getByText(/未实现 MTM：/).count(), 0);
  assert.equal(await ladder.getByText(/本次执行：成交/).count(), 0);

  const metricsStaleNow = now + 6_000;
  view = {
    now: metricsStaleNow, state: 'ok',
    snapshot: { ...snapshot, stream: { ...snapshot.stream, from: metricsStaleNow - 15_000, to: metricsStaleNow } },
    ladder: ladderView({ ...carryV2Ladder, at: metricsStaleNow - 300, rolling: { ...carryV2Ladder.rolling, sourceAt: metricsStaleNow - 200 } }, metricsStaleNow),
    ladderMetrics: ladderMetricsView(r23Metrics, metricsStaleNow),
    shadow: shadowView({ ...r23Shadow, at: metricsStaleNow - 200, symbols: r23Shadow.symbols.map(s => ({ ...s, sourceAt: s.sourceAt ? metricsStaleNow - 200 : null })) }, metricsStaleNow),
  };
  await refresh.click();
  await ladder.getByText('carry-v2 自适应', { exact: true }).waitFor();
  assert.equal(await ladder.getByText(/未实现 MTM：/).count(), 0);
  assert.equal(await ladder.getByText(/本次执行：成交/).count(), 0);

  // 5) circuit / liqguard / loss 排查指引与新 circuit 文案
  for (const [state, reason, needle] of [
    ['watching', 'circuit', /排查指引（circuit）/],
    ['watching', 'liqguard', /排查指引（liqguard）/],
    ['halted', 'loss', /排查指引（loss）/],
  ]) {
    view = {
      now, state: 'ok', snapshot,
      ladder: ladderView({ ...carryV2Ladder, state, reason }, now),
      ladderMetrics: ladderMetricsView(r23Metrics, now),
      shadow: shadowView(r23Shadow, now),
    };
    await refresh.click();
    await ladder.getByText(needle).waitFor();
    if (reason === 'circuit') {
      await ladder.getByText('等待开仓 · 单腿/预言机/逆向滑点熔断冷却', { exact: true }).waitFor();
    }
  }

  // 6) 影子模拟的回报和各标的盘口分别按 45 秒判过期
  const later = now + 46_000;
  const freshBase = {
    now: later, state: 'ok', snapshot: { ...snapshot, stream: { ...snapshot.stream, from: later - 15_000, to: later } },
    ladder: ladderView({ ...carryV2Ladder, at: later - 300, rolling: { ...carryV2Ladder.rolling, sourceAt: later - 200 } }, later),
    ladderMetrics: ladderMetricsView({ ...r23Metrics, at: later - 300 }, later),
  };
  const [nvda, dram] = r23Shadow.symbols;
  const freshDram = { ...dram, sourceAt: later - 200 };
  const updateQuotes = async (symbols) => {
    view = { ...freshBase, shadow: shadowView({ ...r23Shadow, at: later - 200, symbols }, later) };
    await refresh.click();
  };
  // 6a) 只有回报推进，两份盘口都已过期
  await updateQuotes([nvda, dram]);
  await shadowRegion.getByText(/影子模拟盘口源超过 45 秒未更新/).waitFor();
  assert.equal(await shadowTable.getByText(/已过期/).count(), 2);
  assert.equal(await historyFlags.count(), 2);

  // 6b) 只有 DRAM 更新。过期的 NVDA 仍在仓，两个账本均保留原合计并标明历史估值
  await updateQuotes([nvda, freshDram]);
  await dramRow.getByText(/正常/).waitFor();
  await nvdaRow.getByText(/已过期/).waitFor();
  await shadowRegion.getByText(/NVDA 的盘口.*合计 MTM/).waitFor();
  assert.match(await nvdaRow.innerText(), /4\.25 .*7\.15（历史）/s);
  assert.match(await dramRow.innerText(), /-0\.45/);
  assert.doesNotMatch(await dramRow.innerText(), /历史/);
  assert.equal(await historyFlags.count(), 2);
  assert.equal(await totals.getByText(/上次未实现/).count(), 2);
  assert.match(await totals.innerText(), /19\.55（历史估值）.*24\.80（历史估值）/s);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);

  // 6c) 同一持仓缺少源时间也不恢复，直到 NVDA 自身有新盘口
  await updateQuotes([{ ...nvda, sourceAt: null }, freshDram]);
  await nvdaRow.getByText('时间未知').waitFor();
  assert.equal(await historyFlags.count(), 2);
  assert.match(await nvdaRow.innerText(), /7\.15（历史）/);
  await updateQuotes([{ ...nvda, sourceAt: later - 500 }, freshDram]);
  await nvdaRow.getByText(/正常/).waitFor();
  assert.equal(await shadowTable.getByText(/正常/).count(), 2);
  assert.equal(await historyFlags.count(), 0);
  assert.doesNotMatch(await shadowRegion.innerText(), /上次未实现|历史|过期/);

  // 盘口仍新鲜时刷新失败，保留原值并标记为历史，重新读到完整摘要后恢复。
  const unavailable = route => json(route, { message: '替身摘要暂不可用' }, 503);
  await page.route('**/api/xyz-lab', unavailable);
  await refresh.click();
  await nvdaRow.getByText(/上次快照/).waitFor();
  assert.equal(await historyFlags.count(), 2);
  assert.match(await nvdaRow.innerText(), /7\.15（历史）/);
  await page.unroute('**/api/xyz-lab', unavailable);
  await refresh.click();
  await nvdaRow.getByText(/正常/).waitFor();
  assert.equal(await historyFlags.count(), 0);

  // 6d) shadow.at 新鲜但全部 symbols[].sourceAt === null 且启动超 45 秒
  view = {
    ...freshBase,
    shadow: shadowView({
      ...r23Shadow, at: later - 200,
      symbols: r23Shadow.symbols.map(s => ({ ...s, sourceAt: null, book: null, basisBp: null, fairBasisBp: null })),
    }, later),
  };
  await refresh.click();
  await shadowRegion.getByText(/影子模拟启动已超过 45 秒且尚未收到双腿盘口帧/).waitFor();
  assert.equal(await shadowTable.getByText('时间未知').count(), 11);
  assert.equal(await historyFlags.count(), 2);
  // 6e) shadow.at 本身超过 45 秒未更新
  view = { ...freshBase, shadow: shadowView(r23Shadow, later) };
  await refresh.click();
  await shadowRegion.getByText(/影子模拟回报超过 45 秒未更新/).waitFor();
  assert.equal(await historyFlags.count(), 2);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);

  // 7) 401 会话失效清空实盘、指标与影子模拟面板
  view = { now: later + 2_000, state: 'offline', snapshot: null, ladder: { state: 'offline', snapshot: null }, ladderMetrics: null, shadow: null };
  await page.route('**/api/xyz-lab', route => json(route, { message: '替身会话已失效' }, 401), { times: 1 });
  await refresh.click();
  await page.getByText(/会话已失效，请刷新页面重新登录/).waitFor();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await ladder.getByText(/127\.0\.0\.1:18745\/v1\/ladder 无响应/).waitFor();
  assert.equal(await shadowRegion.count(), 0, '401 清空后不得残留旧影子模拟面板');
  assert.equal(await panel.locator('[style]').count(), 0);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
});

for (const size of [viewport, mobile]) test('研究室平仓待结清告警、持仓态徽章守卫与冻结遥测识别 ' + size.width, async t => {
  // 2026-12-14 23:59:50 CST = 2026-12-14 15:59:50 UTC（距整点约 0.17 分钟）
  const stuckNow = Date.UTC(2026, 11, 14, 15, 59, 50);
  const stuckLadder = {
    schema: 1, at: stuckNow - 100, symbol: 'NVDA', state: 'holding', reason: 'settlement', checkedAt: stuckNow - 100,
    rolling: {
      policy: 'carry-v2', samples: 17_905, sourceAt: stuckNow - 100, book: 'l2', sellXyz: -6.25, buyXyz: 3.18,
      since: stuckNow - 6 * 3_600_000, peakSell: 13.61, peakBuy: 12.58, reached: 1, cost: 0, moved: 0, submitted: 1,
      fairBasisBp: 1.77, sigmaBp: 1.44, carryBph: -0.13, minsToSettle: 56.4, settleCushionBp: 0,
      holdingForFunding: false, confirmCount: 0, cbUntil: null, liqDistPct: null, prepMs: { last: 9.7, p50: 9.7 },
    },
    side: 'buyXyz', layers: 0, bands: { open: [3.18, 4.18, 5.18], close: [4.8, 4.6, 4.4] },
    cycles: 2, xyzQty: 0, ioQty: 0, cashUsdc: null, feeUsdc: null, fundingUsdc: null,
    expectedRebateUsdc: null, selfUsdc: null, referralUsdc: null, receivedUsdc: null,
    lastAction: 'close', lastAt: Date.UTC(2026, 11, 14, 11, 3, 37),
  };
  const stuckMetrics = {
    ...r23Metrics,
    at: stuckNow - 100,
    events: { ...r23Metrics.events, seq: 543, writtenBytes: 120_320, lastEventAt: stuckNow - 42 * 60_000, dropped: 0 },
    unrealizedUsd: null,
    periodCashUsdc: null,
    topGateBlocks: [{ reason: 'below_threshold', count: 624 }, { reason: 'pre_hour_no_open', count: 82 }],
    session: { ...r23Metrics.session, fills: 2, zeroMisses: 0, partials: 0, rescues: 0, rejectsByCode: {} },
  };
  let view = {
    now: stuckNow, state: 'ok', snapshot: { ...snapshot, stream: { ...snapshot.stream, from: stuckNow - 15_000, to: stuckNow - 1_000 } },
    ladder: ladderView(stuckLadder, stuckNow),
    ladderMetrics: ladderMetricsView(stuckMetrics, stuckNow),
  };
  const site = await serve(t, () => ({ views: { xyzLab: async () => view } }));
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/xyz-lab');
  const panel = page.locator('[data-xyz-lab]');
  const ladder = panel.getByRole('region', { name: '实盘执行器' });
  const refresh = panel.getByRole('button', { name: '刷新', exact: true });
  const statusBadge = ladder.getByRole('status');

  // 1) 复现线上截图：holding + settlement + 0 档 + 0/0 净数量 -> 告警徽章 + 排查 Callout + 冻结遥测标注
  await statusBadge.getByText('平仓待结清 · 损益待核', { exact: true }).waitFor();
  assert.match(await statusBadge.getAttribute('class') ?? '', /\bxyz-badge-warn\b/, '损益待核不得显示绿色正常徽章');
  assert.doesNotMatch(await statusBadge.getAttribute('class') ?? '', /\bxyz-badge-ok\b/);
  await ladder.getByText(/平仓待结清（settlement）.*SETTLEMENT_PENDING/).waitFor();
  await ladder.getByText('待核实（回传已归零 · 损益待结清）', { exact: true }).waitFor();
  assert.equal(await ladder.getByText(/空仓 ·/).count(), 0, '损益待结清不得推定为空仓');
  await ladder.getByText(/上轮 多 XYZ \/ 空 IO（待结清）/).waitFor();
  await ladder.getByText(/已完成往返：2 次 · 核账 .*（损益未结清）/).waitFor();
  await ladder.getByText(/上次活跃门控拦截（决策未更新）：未达开仓线 624 · 整点前静默 82/).waitFor();
  assert.equal(await ladder.getByText(/近 5 分钟主要门控拦截/).count(), 0);
  await ladder.getByText('上次决策距整点 56.4 分钟（决策未更新）', { exact: true }).waitFor();
  assert.equal(await ladder.getByRole('button').count(), 0, '实盘面板保持纯只读');
  assert.equal(await panel.locator('[style]').count(), 0, '零内联样式');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);

  // 2) 非归零 holding + settlement（仍有 1 档，实时时间对齐）：保持告警徽章与通用 settlement 指引，不误标已归零、不误标决策未更新
  view = {
    ...view,
    ladder: ladderView({
      ...stuckLadder,
      layers: 1, xyzQty: 0.06, ioQty: -0.06,
      rolling: { ...stuckLadder.rolling, minsToSettle: 0.2 },
    }, stuckNow),
    ladderMetrics: ladderMetricsView({
      ...stuckMetrics,
      events: { ...stuckMetrics.events, lastEventAt: stuckNow - 10_000 },
    }, stuckNow),
  };
  await refresh.click();
  await statusBadge.getByText('持仓中 · 损益待核', { exact: true }).waitFor();
  assert.match(await statusBadge.getAttribute('class') ?? '', /\bxyz-badge-warn\b/);
  await ladder.getByText(/排查指引（settlement）.*SETTLEMENT_PENDING/).waitFor();
  await ladder.getByText('待核实（回传 多 XYZ / 空 IO · 1 / 3 档）', { exact: true }).waitFor();
  await ladder.getByText(/近 5 分钟主要门控拦截：未达开仓线 624/).waitFor();
  await ladder.getByText('距整点 0.2 分钟', { exact: true }).waitFor();

  // 3) layers === 0 但有残留净数量（0.01 / -0.01）时，绝不标「回传已归零」
  view = {
    ...view,
    ladder: ladderView({
      ...stuckLadder,
      layers: 0, xyzQty: 0.01, ioQty: -0.01,
      rolling: { ...stuckLadder.rolling, minsToSettle: 0.2 },
    }, stuckNow),
  };
  await refresh.click();
  await statusBadge.getByText('持仓中 · 损益待核', { exact: true }).waitFor();
  await ladder.getByText('待核实', { exact: true }).waitFor();
  assert.equal(await ladder.getByText(/回传已归零/).count(), 0);

  // 4) holding 徽章守卫：仅 ready / holding_for_funding 给绿标；checking 中性；unknown / external 给告警标与指引
  for (const [reason, expectText, expectClass, guideRe] of [
    ['ready', '持仓中', /\bxyz-badge-ok\b/, null],
    ['holding_for_funding', '持仓中 · 临近正资费整点暂留收息', /\bxyz-badge-ok\b/, null],
    ['checking', '持仓中 · 核账中', /^xyz-badge$/, null],
    ['unknown', '持仓中 · 成交待核', /\bxyz-badge-warn\b/, /排查指引（unknown）/],
    ['external', '持仓中 · 其他仓单占用，停止加仓', /\bxyz-badge-warn\b/, /排查指引（external）/],
  ]) {
    view = {
      ...view,
      ladder: ladderView({
        ...stuckLadder,
        state: 'holding', reason, layers: 1, xyzQty: 0.06, ioQty: -0.06,
        rolling: { ...stuckLadder.rolling, minsToSettle: 0.2 },
      }, stuckNow),
      ladderMetrics: ladderMetricsView({
        ...stuckMetrics,
        events: { ...stuckMetrics.events, lastEventAt: stuckNow - 10_000 },
      }, stuckNow),
    };
    await refresh.click();
    await statusBadge.getByText(expectText, { exact: true }).waitFor();
    const cls = await statusBadge.getAttribute('class') ?? '';
    assert.match(cls, expectClass, 'holding + ' + reason + ' 徽章级别应匹配');
    if (reason === 'checking') assert.doesNotMatch(cls, /\bxyz-badge-ok\b/);
    if (guideRe) await ladder.getByText(guideRe).waitFor();
  }

  // 5) 非结算态冻结遥测：halted + paused 且事件超 6 分钟未更新 -> 标注决策未更新；waiting + warming 占位 60 分钟不误报
  view = {
    ...view,
    ladder: ladderView({
      ...stuckLadder,
      state: 'halted', reason: 'paused', side: null, layers: 0, xyzQty: 0, ioQty: 0,
      rolling: { ...stuckLadder.rolling, minsToSettle: 48.5 },
    }, stuckNow),
    ladderMetrics: ladderMetricsView({
      ...stuckMetrics,
      events: { ...stuckMetrics.events, lastEventAt: stuckNow - 7 * 60_000 },
    }, stuckNow),
  };
  await refresh.click();
  await ladder.getByText(/上次活跃门控拦截（决策未更新）/).waitFor();
  await ladder.getByText('上次决策距整点 48.5 分钟（决策未更新）', { exact: true }).waitFor();

  const halfHour = Date.UTC(2026, 11, 14, 15, 30, 0);
  view = {
    ...view,
    now: halfHour,
    ladder: ladderView({
      ...stuckLadder,
      at: halfHour - 100, checkedAt: halfHour - 100,
      state: 'waiting', reason: 'warming', side: null, layers: 0, xyzQty: 0, ioQty: 0,
      rolling: { ...stuckLadder.rolling, sourceAt: halfHour - 100, minsToSettle: 60 },
    }, halfHour),
    ladderMetrics: ladderMetricsView({
      ...stuckMetrics,
      at: halfHour - 100,
      events: { ...stuckMetrics.events, lastEventAt: halfHour - 15_000 },
    }, halfHour),
  };
  await refresh.click();
  await ladder.getByText('距整点 60 分钟', { exact: true }).waitFor();
  assert.equal(await ladder.getByText(/上次决策距整点/).count(), 0, 'hold() 占位 60 分钟不得误判为决策未更新');

  // 5b) 无 /v1/metrics 时：整点跨界（hh:00:05 对应 minsToSettle=0.1）不误报，仅 minsToSettleDiverged 可独立触发冻结标注
  const pastHour = Date.UTC(2026, 11, 14, 16, 0, 5);
  view = {
    ...view,
    now: pastHour,
    ladder: ladderView({
      ...stuckLadder,
      at: pastHour - 100, checkedAt: pastHour - 100,
      state: 'watching', reason: 'ready', side: null, layers: 0, xyzQty: 0, ioQty: 0,
      rolling: { ...stuckLadder.rolling, sourceAt: pastHour - 100, minsToSettle: 0.1 },
    }, pastHour),
    ladderMetrics: null,
  };
  await refresh.click();
  await ladder.getByText('距整点 0.1 分钟', { exact: true }).waitFor();
  assert.equal(await ladder.getByText(/上次决策距整点/).count(), 0, '整点跨界圆周距离在 2 分钟内不得误报');

  view = {
    ...view,
    now: halfHour,
    ladder: ladderView({
      ...stuckLadder,
      at: halfHour - 100, checkedAt: halfHour - 100,
      state: 'watching', reason: 'ready', side: null, layers: 0, xyzQty: 0, ioQty: 0,
      rolling: { ...stuckLadder.rolling, sourceAt: halfHour - 100, minsToSettle: 10.5 },
    }, halfHour),
    ladderMetrics: null,
  };
  await refresh.click();
  await ladder.getByText('上次决策距整点 10.5 分钟（决策未更新）', { exact: true }).waitFor();

  // 6) 降级过期保留 flatPendingSettlement 快照时，保持上次状态文案且不重复叠加实时 settlement Callout
  const degradedNow = stuckNow + 8_000;
  view = {
    ...view,
    now: degradedNow,
    ladder: ladderView(stuckLadder, degradedNow),
    ladderMetrics: null,
  };
  await refresh.click();
  await statusBadge.getByText('上次状态 · 平仓待结清 · 损益待核', { exact: true }).waitFor();
  await ladder.getByText(/执行器回报已过期，保留上次快照/).waitFor();
  assert.equal(await ladder.getByText(/平仓待结清（settlement）/).count(), 0);
  await ladder.getByText('待核实（回传已归零 · 损益待结清）', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
  assert.equal(await panel.locator('[style]').count(), 0);
});
