import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createOptionsClient } from '../../src/options/client.ts';
import { createOptionsEngine } from '../../src/options/engine.ts';
import { createOptionMarket } from '../../src/options/market.ts';
import { openOptionsStore } from '../../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../../src/options/strategy.ts';
import { createOptionsAiService } from '../../src/options/ai-service.ts';
import { OPTIONS_AI_DATABASE, openOptionsAiStore } from '../../src/options/ai-store.ts';
import { optionsAiHooks, optionsViews } from '../../src/service/options.ts';
import { FRIDAY, FakeOptions, UID, symbolOf } from '../../test/options-fake.ts';
import { freeze, launchBrowser, mobile, openPage, serve, viewport, visibleText } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const G1_NEAR = symbolOf(102_000, 'C', '15NOV26');
const G1_FAR = symbolOf(106_000, 'C', '22NOV26');
const G2_NEAR = symbolOf(96_000, 'P', '15NOV26');
const G2_FAR = symbolOf(92_000, 'P', '22NOV26');
const G3_CALL = symbolOf(104_000, 'C', '22NOV26');

async function until(check, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

async function setupMultiGroupSite(t, proposalKind = 'open') {
  const at = FRIDAY;
  const now = () => at;
  let group1Id = '';
  let group2Id = '';
  const site = await serve(t, async h => {
    const fake = new FakeOptions(now);
    const client = createOptionsClient({ credentials: { apiKey: 'fixture', apiSecret: 'fixture' }, fetchImpl: fake.fetch.bind(fake) });
    const market = createOptionMarket(client, { now });
    const store = openOptionsStore(join(h.dir, 'options.sqlite'));
    const aiStore = openOptionsAiStore(join(h.dir, OPTIONS_AI_DATABASE), { defaultQty: '0.1' });
    let ai = null;
    const engine = createOptionsEngine({
      client, market, store, uid: UID, now, log() {}, notify() {},
      sleep: () => new Promise(resolve => setTimeout(resolve, 2)),
      pollMs: 20, sampleMs: 40,
      ...optionsAiHooks(() => ai),
      settings: { maxRiskUsd: 50_000, maxMarginUsd: 50_000, legQty: '0.1', strategyMode: 'iron_condor', estimates: DEFAULT_ESTIMATES, orderTimeoutMs: 600 },
    });
    ai = createOptionsAiService({
      store: aiStore, market, client, engine, estimates: DEFAULT_ESTIMATES,
      hardLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000 }, orderTimeoutMs: 600, dir: h.dir,
      runner: { provider: 'fake-agy', bin: 'fake-agy', async run() { return { ok: false, kind: 'failed', message: 'unused', durationMs: 1 }; } },
      now,
    });
    t.after(async () => { await ai.close(); await engine.close(); store.close(); });
    await market.refresh();

    // Save active proposals first so recheckCustomProposal validates them identically to production
    aiStore.saveProposal({
      id: '1111111111111111', runId: 'run1111111111111', createdAt: at - 60_000, expiresAt: at + 86_400_000,
      trigger: 'manual', status: 'active', fingerprint: 'fp-origin-g1',
      output: {
        action: 'open', closeGroupId: null, title: '第一组看涨对角', strategyLabel: '跨期看涨对角',
        direction: 'bullish', confidence: 'high', marketAssessment: '近月偏高', thesis: '卖近买远',
        takeProfitCondition: '浮盈 40%', invalidationCondition: '跌破 95k', riskNotes: '控仓',
        legs: [{ symbol: G1_NEAR, side: 'Sell', qty: '0.1', rationale: '卖近' }, { symbol: G1_FAR, side: 'Buy', qty: '0.1', rationale: '买远' }],
      },
      snapshotIndex: 100_000, snapshotAt: at, riskType: 'calendar_covered', crossExpiry: true,
      validationErrors: [], taskId: null, ignoredAt: null, executedAt: null,
    });
    const p1 = await engine.createPlan({
      operation: 'open', mode: 'ai_custom', proposalId: '1111111111111111',
      customLegs: [{ symbol: G1_NEAR, side: 'Sell', qty: '0.1' }, { symbol: G1_FAR, side: 'Buy', qty: '0.1' }],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    const t1 = await engine.startTask({ planId: p1.planId, requestId: 'browser-open-g1', confirmLive: true });
    await until(() => engine.state().tasks[t1.taskId]?.status === 'completed');
    group1Id = t1.taskId;

    aiStore.saveProposal({
      id: '2222222222222222', runId: 'run2222222222222', createdAt: at - 30_000, expiresAt: at + 86_400_000,
      trigger: 'manual', status: 'active', fingerprint: 'fp-origin-g2',
      output: {
        action: 'open', closeGroupId: null, title: '第二组看跌对角', strategyLabel: '跨期看跌对角',
        direction: 'neutral', confidence: 'medium', marketAssessment: '下方偏度高', thesis: '卖近买远 Put',
        takeProfitCondition: '浮盈 40%', invalidationCondition: '跌破 90k', riskNotes: '控仓',
        legs: [{ symbol: G2_NEAR, side: 'Sell', qty: '0.1', rationale: '卖近' }, { symbol: G2_FAR, side: 'Buy', qty: '0.1', rationale: '买远' }],
      },
      snapshotIndex: 100_000, snapshotAt: at, riskType: 'calendar_covered', crossExpiry: true,
      validationErrors: [], taskId: null, ignoredAt: null, executedAt: null,
    });
    const p2 = await engine.createPlan({
      operation: 'open', mode: 'ai_custom', proposalId: '2222222222222222',
      customLegs: [{ symbol: G2_NEAR, side: 'Sell', qty: '0.1' }, { symbol: G2_FAR, side: 'Buy', qty: '0.1' }],
      customLimits: { maxRiskUsd: 5_000, maxMarginUsd: 10_000, allowNakedShort: false },
    });
    const t2 = await engine.startTask({ planId: p2.planId, requestId: 'browser-open-g2', confirmLive: true });
    await until(() => engine.state().tasks[t2.taskId]?.status === 'completed');
    group2Id = t2.taskId;

    if (proposalKind === 'open') {
      aiStore.saveProposal({
        id: '3333333333333333', runId: 'run3333333333333', createdAt: at, expiresAt: at + 86_400_000,
        trigger: 'manual', status: 'active', fingerprint: 'fp-open-g3',
        output: {
          action: 'open', closeGroupId: null, title: '第三组买入远月看涨', strategyLabel: '单腿买 Call',
          direction: 'bullish', confidence: 'medium', marketAssessment: '远月偏便宜', thesis: '独立看涨波段',
          takeProfitCondition: '翻倍止盈', invalidationCondition: '跌破 92k', riskNotes: '权利金全损为最大亏损',
          legs: [{ symbol: G3_CALL, side: 'Buy', qty: '0.1', rationale: '买远月看涨' }],
        },
        snapshotIndex: 100_000, snapshotAt: at, riskType: 'defined', crossExpiry: false,
        validationErrors: [], taskId: null, ignoredAt: null, executedAt: null,
      }, { supersedeOthers: true });
    } else {
      aiStore.saveProposal({
        id: '4444444444444444', runId: 'run4444444444444', createdAt: at, expiresAt: at + 86_400_000,
        trigger: 'manual', status: 'active', fingerprint: 'fp-close-all',
        output: {
          action: 'close', closeGroupId: 'all', title: '事件前清仓全部跟踪组合', strategyLabel: '全部平仓',
          direction: 'neutral', confidence: 'high', marketAssessment: '临近宏观事件波动剧烈', thesis: '先落袋为安',
          takeProfitCondition: '已满足', invalidationCondition: '无', riskNotes: '逐组确认平仓',
          legs: [],
        },
        snapshotIndex: 100_000, snapshotAt: at, riskType: null, crossExpiry: false,
        validationErrors: [], taskId: null, ignoredAt: null, executedAt: null,
      }, { supersedeOthers: true });
    }

    return { views: { options: { ...optionsViews(engine, ai), start: () => assert.fail('browser tests must not submit live trades') } } };
  });
  return { site, at, group1Id, group2Id };
}

describe('options AI multi-group UI', { concurrency: 2 }, () => {
  test('桌面 1280px：多组跟踪展示、并发新增开仓确认、持仓页按组平仓与执行台组合选择器', async t => {
    const { site, at, group1Id, group2Id } = await setupMultiGroupSite(t, 'open');
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());

    // 1) #/options/ai shows 2 tracked groups and allows opening a 3rd non-overlapping combo
    await page.goto(site.origin + '/#/options/ai');
    await visibleText(page.locator('.ai-status-bar'), /跟踪 2 组（4 腿）/);
    await visibleText(page.getByRole('region', { name: '当前跟踪持仓组' }), new RegExp(`#${group1Id}`));
    await visibleText(page.getByRole('region', { name: '当前跟踪持仓组' }), /第一组看涨对角/);

    const openBtn = page.getByRole('button', { name: '带入确认框新增开仓' });
    await openBtn.click();
    const openDialog = page.getByRole('dialog', { name: '核对开仓方案' });
    await openDialog.waitFor();
    await visibleText(openDialog.locator('.plan-environment'), /新增并发持仓（当前已有 2 组）/);
    await openDialog.getByRole('button', { name: '关闭' }).click();

    // 2) #/options/positions shows per-group cards & targeted close buttons
    await page.goto(site.origin + '/#/options/positions');
    const trackedPanel = page.locator('.tracked-panel');
    await visibleText(trackedPanel, /2 组 · 4 腿/);
    const cards = trackedPanel.locator('.tracked-group-card');
    assert.equal(await cards.count(), 2);
    const planReq = page.waitForRequest(req => req.url().endsWith('/api/options/plans') && req.method() === 'POST');
    await cards.filter({ hasText: `#${group2Id}` }).getByRole('button', { name: '平仓此组' }).click();
    assert.deepEqual((await planReq).postDataJSON(), { operation: 'close', groupId: group2Id });
    const closeDialog = page.getByRole('dialog', { name: '核对平仓方案' });
    await closeDialog.waitFor();
    await visibleText(closeDialog.locator('.plan-environment'), new RegExp(`平仓组合 #${group2Id}`));
    await closeDialog.getByRole('button', { name: '关闭' }).click();

    // 3) #/options desk shows close group selector and routes chosen groupId
    await page.goto(site.origin + '/#/options');
    const select = page.locator('#optionsCloseGroup');
    await select.waitFor();
    await select.selectOption(group2Id);
    const deskCloseReq = page.waitForRequest(req => req.url().endsWith('/api/options/plans') && req.method() === 'POST');
    await page.getByRole('button', { name: `实盘平仓组合 #${group2Id}` }).click();
    assert.deepEqual((await deskCloseReq).postDataJSON(), { operation: 'close', groupId: group2Id });
    await closeDialog.waitFor();
    await closeDialog.getByRole('button', { name: '关闭' }).click();
  });

  test('桌面 1280px 与移动 390px：close=all 逐组平仓按钮与窄屏无横向溢出', async t => {
    const { site, at, group1Id, group2Id } = await setupMultiGroupSite(t, 'close_all');
    const page = await openPage(t, browser, site, mobile);
    await freeze(page, new Date(at).toISOString());

    for (const route of ['/#/options/ai', '/#/options/positions', '/#/options']) {
      await page.goto(site.origin + route);
      if (route === '/#/options/ai') {
        await visibleText(page.locator('.ai-close-target'), /全部剩余跟踪组合/);
        const closeBtn1 = page.getByRole('button', { name: `带入确认框平仓 #${group1Id}` });
        const closeBtn2 = page.getByRole('button', { name: `带入确认框平仓 #${group2Id}` });
        await closeBtn1.waitFor();
        await closeBtn2.waitFor();
        const req = page.waitForRequest(r => r.url().endsWith('/api/options/plans') && r.method() === 'POST');
        await closeBtn1.click();
        assert.deepEqual((await req).postDataJSON(), { operation: 'close', groupId: group1Id });
        const dialog = page.getByRole('dialog', { name: '核对平仓方案' });
        await dialog.waitFor();
        await dialog.getByRole('button', { name: '关闭' }).click();
      } else if (route === '/#/options/positions') {
        await visibleText(page.locator('.tracked-panel'), /2 组 · 4 腿/);
      } else {
        await page.locator('#optionsCloseGroup').waitFor();
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `${route} 在 390px 下不应整页横向溢出（overflow=${overflow}）`);
    }
  });
});
