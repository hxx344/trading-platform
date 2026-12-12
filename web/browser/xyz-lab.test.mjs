import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { join } from 'node:path';
import { hidden, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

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
  if (size === viewport) await page.locator('a[href="#/xyz-lab"]').first().waitFor();
  view = { now, state: 'ok', snapshot };
  await refresh.click();
  await panel.getByText('已完成', { exact: true }).waitFor();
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
    assert.equal(await panel.getByText(/进度超过 30 分钟未更新/).count(), minutes > 30 ? 1 : 0);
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
