import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { createOptionsClient } from '../../src/options/client.ts';
import { createOptionsEngine } from '../../src/options/engine.ts';
import { optionsTradeRequests } from '../../src/options/module-http.ts';
import { createOptionMarket } from '../../src/options/market.ts';
import { openOptionsStore } from '../../src/options/store.ts';
import { DEFAULT_ESTIMATES } from '../../src/options/strategy.ts';
import { createOptionsAiService } from '../../src/options/ai-service.ts';
import { OPTIONS_AI_DATABASE, openOptionsAiStore } from '../../src/options/ai-store.ts';
import { optionsAiHooks, optionsViews } from '../../src/service/options.ts';
import { FRIDAY, FakeOptions, UID, symbolOf } from '../../test/options-fake.ts';
import { freeze, hidden, json, lateReply, launchBrowser, mobile, nextRequest, openPage, serve, viewport, visibleText } from './fixture.mjs';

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

async function setupMultiGroupSite(t, proposalKind = 'open', { submitToFake = false, pendingHolding = false } = {}) {
  const at = FRIDAY;
  let elapsed = 0;
  const now = () => at + elapsed;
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
    } else if (proposalKind === 'wait') {
      aiStore.saveProposal({
        id: '5555555555555555', runId: 'run5555555555555', createdAt: at, expiresAt: at + 86_400_000,
        trigger: 'manual', status: 'active', fingerprint: 'fp-wait',
        output: {
          action: 'wait', closeGroupId: null, title: '波动率中性，暂且观望', strategyLabel: '空仓观望',
          direction: 'neutral', confidence: 'medium', marketAssessment: 'IV 与 RV 差值收窄至 1%，曲面缺乏明显错价。',
          thesis: '当前赔率不足，等待宏观事件后波差拉开再出手。',
          takeProfitCondition: '不适用', invalidationCondition: 'IV-RV 扩至 +6% 或放量突破 105k 再评估', riskNotes: '无额外风险',
          legs: [],
        },
        snapshotIndex: 100_000, snapshotAt: at, riskType: null, crossExpiry: false,
        validationErrors: [], taskId: null, ignoredAt: null, executedAt: null,
      }, { supersedeOthers: true });
    } else if (proposalKind === 'hold_legacy') {
      const longThesis = '现有两组合约均处于健康时间衰减区间且净 Greeks 保持中性。'
        + '从跨期隐含波动率期限结构与近月 Gamma 暴露综合来看，当前提前调仓将产生不必要的双边点差损耗，'
        + '因此继续持有原有组合等待止盈条件触发，并在每日美盘时段核对关键价位变化。';
      aiStore.saveProposal({
        id: '6666666666666666', runId: 'run6666666666666', createdAt: at, expiresAt: at + 86_400_000,
        trigger: 'manual', status: 'active', fingerprint: 'fp-hold-legacy',
        output: {
          action: 'hold', closeGroupId: null, title: '两组合约健康，继续持有', strategyLabel: '继续持有',
          direction: 'neutral', confidence: 'high', marketAssessment: '近月 IV 回落 2 个点，25D 偏度平稳。',
          thesis: longThesis,
          takeProfitCondition: '组合浮盈达 40% 平仓', invalidationCondition: '现货跌破 95k 止损', riskNotes: '无额外风险',
          legs: [],
        },
        snapshotIndex: 100_000, snapshotAt: at, riskType: null, crossExpiry: false,
        validationErrors: [], taskId: null, ignoredAt: null, executedAt: null,
      }, { supersedeOthers: true });
    } else if (proposalKind === 'invalid') {
      aiStore.saveProposal({
        id: '7777777777777777', runId: 'run7777777777777', createdAt: at, expiresAt: at + 86_400_000,
        trigger: 'manual', status: 'invalid', fingerprint: 'fp-invalid',
        output: {
          action: 'open', closeGroupId: null, title: '失效合约拦截示例', strategyLabel: '单腿买 Call',
          direction: 'bullish', confidence: 'low', marketAssessment: '测试拦截场景', thesis: '合约不在链上应拦截',
          takeProfitCondition: '不适用', invalidationCondition: '不适用', riskNotes: '无额外风险',
          legs: [{ symbol: 'BTC-29DEC29-999000-C', side: 'Buy', qty: '0.1', rationale: '不存在合约' }],
        },
        snapshotIndex: 100_000, snapshotAt: at, riskType: null, crossExpiry: false,
        validationErrors: ['合约 BTC-29DEC29-999000-C 不在当前 Bybit 期权链中'], taskId: null, ignoredAt: null, executedAt: null,
      }, { supersedeOthers: true });
    } else if (proposalKind === 'expired') {
      aiStore.saveProposal({
        id: '8888888888888888', runId: 'run8888888888888', createdAt: at - 12 * 3_600_000, expiresAt: at - 60_000,
        trigger: 'manual', status: 'active', fingerprint: 'fp-expired',
        output: {
          action: 'open', closeGroupId: null, title: '已过期看涨提案', strategyLabel: '单腿买 Call',
          direction: 'bullish', confidence: 'medium', marketAssessment: '历史曲面偏便宜', thesis: '已超过有效期',
          takeProfitCondition: '翻倍止盈', invalidationCondition: '跌破 92k', riskNotes: '无额外风险',
          legs: [{ symbol: G3_CALL, side: 'Buy', qty: '0.1', rationale: '买远月看涨' }],
        },
        snapshotIndex: 100_000, snapshotAt: at - 12 * 3_600_000, riskType: 'defined', crossExpiry: false,
        validationErrors: [], taskId: null, ignoredAt: null, executedAt: null,
      }, { supersedeOthers: true });
    } else {
      aiStore.saveProposal({
        id: '4444444444444444', runId: 'run4444444444444', createdAt: at, expiresAt: at + 86_400_000,
        trigger: 'manual', status: 'active', fingerprint: 'fp-close-all',
        output: {
          action: 'close', closeGroupId: proposalKind === 'close_one' ? group1Id : 'all', title: '事件前平仓', strategyLabel: '止盈平仓',
          direction: 'neutral', confidence: 'high', marketAssessment: '临近宏观事件波动剧烈', thesis: '先落袋为安',
          takeProfitCondition: '已满足', invalidationCondition: '无', riskNotes: '逐组确认平仓',
          legs: [],
        },
        snapshotIndex: 100_000, snapshotAt: at, riskType: null, crossExpiry: false,
        validationErrors: [], taskId: null, ignoredAt: null, executedAt: null,
      }, { supersedeOthers: true });
    }

    if (pendingHolding) {
      // Two real fixture tasks and their full ledger, with one journal entry still being checked.
      const state = engine.state();
      state.journal[state.tasks[group2Id].links[0]].terminal = false;
      state.executions = [];
    }
    const options = optionsViews(engine, ai);
    if (submitToFake) return { views: { options }, tradeRequests: { options: optionsTradeRequests(options) } };
    return { views: { options: { ...options, start: () => assert.fail('unexpected submission to fixture') } } };
  });
  return { site, at, group1Id, group2Id, advance: ms => { elapsed += ms; } };
}

async function expectNotice(page, shown) {
  for (const selector of ['[data-nav-dot="options"]', '[data-options-ai-nav]', '.subnav a[href="#/options/ai"] .count']) {
    await page.locator(selector).waitFor({ state: shown ? 'attached' : 'detached' });
  }
}

describe('options AI multi-group UI', { concurrency: 2 }, () => {
  test('#220 持仓显示待核对组，执行卡片不依赖最近成交列表', async t => {
    const { site, group2Id } = await setupMultiGroupSite(t, 'open', { pendingHolding: true });
    const page = await openPage(t, browser, site, viewport);
    await page.goto(site.origin + '/#/options/performance');
    const summary = page.locator('[aria-label="当前持仓"]');
    await visibleText(summary, /1 组待核对/);
    assert.deepEqual(await summary.locator('strong').allTextContents(), ['--', '2', '--', '--']);
    const note = page.locator('.pp-note');
    for (const size of [mobile, viewport]) {
      await page.setViewportSize(size);
      assert.match(await note.innerText(), /不核对交易所实仓.*整组持有至到期/);
      const scope = note.locator('summary');
      await scope.click();
      await note.getByText(/提前平仓或减仓的整组/).waitFor();
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await scope.click();
    }
    const group = page.locator('details.performance-group').filter({ hasText: group2Id });
    await group.locator('summary').click();
    await visibleText(group.locator('.pp-warning'), /开仓成交仍待确认/);
    const refreshed = page.waitForResponse(r => r.url().endsWith('/api/options/performance'));
    await page.locator('.options-desk .ph-actions').getByRole('button', { name: '立即刷新' }).click();
    await refreshed;
    await page.goto(site.origin + '/#/options/orders');
    await page.locator('details.execution-history > summary').click();
    const card = page.locator('.execution-card').filter({ hasText: G1_NEAR });
    await visibleText(card.locator('.execution-progress'), /完成 2 \/ 2 腿/);
    await visibleText(card.locator('.execution-amounts'), /USDC/);
    assert.doesNotMatch(await card.locator('.execution-amounts').innerText(), /待核对/);
  });

  for (const kind of ['open', 'close_one', 'close_all']) test(`#225 替身受理 ${kind} 后自动切页，旧提醒迟到不能复现`, async t => {
    const { site, at, group1Id } = await setupMultiGroupSite(t, kind, { submitToFake: true });
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());
    const path = '/api/options/ai/notice';
    await page.goto(site.origin + '/#/options/ai');
    await expectNotice(page, true);
    const opening = kind === 'open';
    const bring = page.getByRole('button', { name: opening ? '带入确认框新增开仓' : `带入确认框平仓 #${group1Id}` });
    await bring.waitFor();
    const held = await nextRequest(page, '**' + path);
    await page.clock.fastForward(30_100);
    const route = await held.taken;
    const old = await (await route.fetch()).json();
    assert.ok(old.pending);
    await bring.click();
    const dialog = page.getByRole('dialog', { name: opening ? '核对开仓方案' : '核对平仓方案' });
    await dialog.getByRole('checkbox', { name: /我确认/ }).check();
    const refreshed = page.waitForResponse(res => res.url().endsWith(path));
    await dialog.getByRole('button', { name: opening ? '确认并开仓' : '确认并平仓' }).click();
    await page.waitForURL('**/#/options/orders');
    const stillPending = kind === 'close_all';
    assert.deepEqual(await (await refreshed).json(), stillPending ? old : { pending: null });
    await expectNotice(page, stillPending);
    await lateReply(route, old);
    await page.clock.fastForward(100);
    await expectNotice(page, stillPending);
  });

  for (const busyOnly of [true, false]) test(`生成方案期间轮询读到同一提案账户正忙，${busyOnly ? '预览仍可带入' : '同时出现其他拦截时丢弃预览'}`, async t => {
    const { site, at } = await setupMultiGroupSite(t, 'open');
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());
    await page.goto(site.origin + '/#/options/ai');
    const delayedPlan = await nextRequest(page, '**/api/options/plans');
    await page.getByRole('button', { name: '带入确认框新增开仓' }).click();
    const route = await delayedPlan.taken;
    const plan = await (await route.fetch()).json();
    // Keep the poll handler installed until the page closes. Removing the last route
    // would let Playwright forward the held plan before the test releases it.
    await page.route('**/api/options/ai', async poll => {
      const view = await (await poll.fetch()).json();
      view.account.busy = true;
      view.latest.live.executable = false;
      view.latest.live.blockers = busyOnly ? ['正在生成计划'] : ['正在生成计划', '行情已过期'];
      await json(poll, view);
    });
    await page.clock.fastForward(10_100);
    await visibleText(page.locator('.ai-banner'), /正在生成计划/);
    if (!busyOnly) {
      await until(() => route.request().failure());
      assert.match(route.request().failure().errorText, /ABORTED/);
      await lateReply(route, plan);
      const bring = page.getByRole('button', { name: '带入确认框新增开仓' });
      await bring.waitFor();
      assert.ok(await bring.isDisabled());
      assert.equal(await page.getByRole('dialog').count(), 0);
      return;
    }
    await page.getByRole('button', { name: '生成方案中…' }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0);
    await json(route, plan);
    await page.getByRole('dialog', { name: '核对开仓方案' }).waitFor();
  });

  test('#226 提案和提醒在请求途中到期，晚到的有效快照不能恢复带入', async t => {
    const { site, at, advance } = await setupMultiGroupSite(t, 'open');
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());
    await page.goto(site.origin + '/#/options/ai');
    const bring = page.getByRole('button', { name: '带入确认框新增开仓' });
    await bring.waitFor();
    await expectNotice(page, true);
    // Let React commit the lazy AI pane before pausing timers, without advancing a full polling interval.
    const pause = async () => page.clock.pauseAt(new Date(await page.evaluate(() => Date.now() + 250)));
    try {
      await pause();
    } catch (error) {
      // A busy runner can miss the target between reading the browser clock and sending pauseAt.
      if (!String(error).includes('Cannot fast-forward to the past')) throw error;
      await pause();
    }
    const ai = await nextRequest(page, '**/api/options/ai');
    const reminder = await nextRequest(page, '**/api/options/ai/notice');
    await page.locator('.options-desk .ph-actions').getByRole('button', { name: '立即刷新' }).click();
    const [planRoute, noticeRoute] = await Promise.all([ai.taken, reminder.taken]);
    const view = await (await planRoute.fetch()).json();
    const notice = await (await noticeRoute.fetch()).json();
    view.latest.proposal.expiresAt = view.now + 500;
    notice.pending.expiresAt = notice.pending.now + 500;
    advance(86_401_000);
    await page.clock.fastForward(2_000);
    await json(noticeRoute, notice);
    await json(planRoute, view);
    await visibleText(page.locator('.ai-verdict-row'), /已过期/);
    assert.ok(await bring.isDisabled());
    await expectNotice(page, false);
  });

  test('#226 离线和后台暂停不沿用提醒，旧 AI 读取遇 503 不可带入，页头刷新当前页签', async t => {
    const { site, at, advance } = await setupMultiGroupSite(t, 'open');
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());
    await page.goto(site.origin + '/#/options/ai');
    const bring = page.getByRole('button', { name: '带入确认框新增开仓' });
    const refresh = page.locator('.options-desk .ph-actions').getByRole('button', { name: '立即刷新' });
    await bring.waitFor();
    await expectNotice(page, true);
    const delayedPlan = await nextRequest(page, '**/api/options/plans');
    await bring.click();
    const route = await delayedPlan.taken;
    const plan = await (await route.fetch()).json();
    await page.route('**/api/options/ai', r => json(r, { message: '模拟读取失败' }, 503), { times: 1 });
    await refresh.click();
    await visibleText(page.locator('.ai-banner'), /模拟读取失败/);
    await visibleText(page.locator('.ai-toolbar-panel'), /数据陈旧/);
    await lateReply(route, plan);
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.ok(await bring.isDisabled());
    assert.ok(await page.locator('.tracked-group-close').first().isDisabled());
    await refresh.click();
    await visibleText(page.locator('.ai-toolbar-panel'), /就绪/);
    assert.ok(await bring.isEnabled());
    await hidden(page, true);
    await visibleText(page.locator('.ai-toolbar-panel'), /暂停同步/);
    await expectNotice(page, false);
    assert.ok(await bring.isDisabled());
    const recheck = await nextRequest(page, '**/api/options/ai');
    await hidden(page, false);
    const held = await recheck.taken;
    await visibleText(page.locator('.ai-toolbar-panel'), /上次快照/);
    assert.ok(await bring.isDisabled());
    assert.equal(await page.getByText(/正在重新核对/).count(), 0);
    await held.fallback();
    await visibleText(page.locator('.ai-toolbar-panel'), /就绪/);
    await expectNotice(page, true);
    await page.context().setOffline(true);
    await visibleText(page.locator('.ai-toolbar-panel'), /网络离线/);
    advance(86_401_000);
    await page.clock.fastForward(86_401_000);
    await visibleText(page.locator('.ai-verdict-row'), /已过期/);
    await expectNotice(page, false);
    assert.ok(await bring.isDisabled());
    const resumed = await nextRequest(page, '**/api/options/ai/notice');
    await page.context().setOffline(false);
    const next = await resumed.taken;
    await expectNotice(page, false);
    await next.continue();
    await visibleText(page.locator('.ai-toolbar-panel'), /就绪/);
    await visibleText(page.locator('.ai-verdict-row'), /已过期/);
    await expectNotice(page, false);
  });

  test('桌面 1280px：多组跟踪展示、并发新增开仓确认、持仓页按组平仓与执行台组合选择器', async t => {
    const { site, at, group1Id, group2Id } = await setupMultiGroupSite(t, 'open');
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());

    // 1) #/options/ai shows decision-first open card (4 KPIs, 5-col legs, rules strip, collapsed details) + 2 tracked groups
    await page.goto(site.origin + '/#/options/ai');
    await visibleText(page.locator('.ai-status-bar'), /跟踪 2 组（4 腿）/);
    await visibleText(page.locator('.ai-takeaway'), /独立看涨波段/);
    assert.equal(await page.locator('.ai-kpi').count(), 4);
    assert.equal(await page.locator('.ai-legs-table thead th').count(), 5);
    await visibleText(page.locator('.ai-rules-strip'), /翻倍止盈/);
    const subfold = page.locator('details.ai-subfold');
    await subfold.waitFor();
    assert.equal(await subfold.evaluate(el => el.hasAttribute('open')), false, '市场研判默认折叠');
    await subfold.locator('summary').click();
    await visibleText(subfold, /远月偏便宜/);
    await visibleText(page.getByRole('region', { name: '当前跟踪持仓组' }), new RegExp(`#${group1Id}`));
    await visibleText(page.getByRole('region', { name: '当前跟踪持仓组' }), /第一组看涨对角/);
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(desktopOverflow <= 1, `open 页在 1280px 下不应横向溢出（overflow=${desktopOverflow}）`);
    const toolbarPad = await page.locator('.ai-toolbar-panel').evaluate(el => getComputedStyle(el).padding);
    assert.equal(toolbarPad, '14px 18px', '控制栏样式优先级应高于懒加载 options.css 的 .panel');

    const openBtn = page.getByRole('button', { name: '带入确认框新增开仓' });
    await openBtn.click();
    const openDialog = page.getByRole('dialog', { name: '核对开仓方案' });
    await openDialog.waitFor();
    await visibleText(openDialog.locator('.plan-environment'), /新增并发持仓（当前已有 2 组）/);
    await openDialog.getByRole('button', { name: '关闭' }).click();
    await expectNotice(page, true);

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
    // Desktop 1280px check
    const desktopPage = await openPage(t, browser, site, viewport);
    await freeze(desktopPage, new Date(at).toISOString());
    await desktopPage.goto(site.origin + '/#/options/ai');
    await visibleText(desktopPage.locator('.ai-close-target'), /全部剩余跟踪组合/);
    await desktopPage.getByRole('button', { name: `带入确认框平仓 #${group1Id}` }).waitFor();
    await desktopPage.getByRole('button', { name: `带入确认框平仓 #${group2Id}` }).waitFor();
    const desktopOverflow = await desktopPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(desktopOverflow <= 1, `close=all 在 1280px 下不应横向溢出（overflow=${desktopOverflow}）`);

    // Mobile 390px check across all options routes
    const page = await openPage(t, browser, site, mobile);
    await freeze(page, new Date(at).toISOString());

    for (const route of ['/#/options/ai', '/#/options/positions', '/#/options']) {
      await page.goto(site.origin + route);
      if (route === '/#/options/ai') {
        await visibleText(page.locator('.ai-close-target'), /全部剩余跟踪组合/);
        const mobilePad = await page.locator('.ai-toolbar-panel').evaluate(el => getComputedStyle(el).padding);
        assert.equal(mobilePad, '12px 14px', '窄屏控制栏留白应优先于 options.css');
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

  test('精简视图分态展示：wait 隐藏占位与空表、hold 历史长文折叠展开且 1280/390 无溢出', async t => {
    // 1) wait: hides KPIs, legs table, placeholder TP/risk, shows single watch condition
    const waitEnv = await setupMultiGroupSite(t, 'wait');
    const waitPage = await openPage(t, browser, waitEnv.site, mobile);
    await freeze(waitPage, new Date(waitEnv.at).toISOString());
    await waitPage.goto(waitEnv.site.origin + '/#/options/ai');
    await visibleText(waitPage.locator('.ai-verdict-badge'), /暂且观望/);
    await visibleText(waitPage.locator('.ai-rules-strip'), /观察条件/);
    await visibleText(waitPage.locator('.ai-rules-strip'), /IV-RV 扩至 \+6%/);
    assert.equal(await waitPage.locator('.ai-kpi').count(), 0);
    assert.equal(await waitPage.locator('.ai-legs-table').count(), 0);
    assert.equal(await waitPage.locator('.ai-rules-strip').filter({ hasText: '不适用' }).count(), 0);
    const waitOverflow = await waitPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(waitOverflow <= 1, `wait 页在 390px 下不应横向溢出（overflow=${waitOverflow}）`);

    // 2) hold with legacy long thesis: truncated preview by default, full text revealed in subfold
    const holdEnv = await setupMultiGroupSite(t, 'hold_legacy');
    const holdPage = await openPage(t, browser, holdEnv.site, viewport);
    await freeze(holdPage, new Date(holdEnv.at).toISOString());
    await holdPage.goto(holdEnv.site.origin + '/#/options/ai');
    await visibleText(holdPage.locator('.ai-verdict-badge'), /继续持有/);
    await visibleText(holdPage.locator('.ai-takeaway'), /现有两组合约均处于健康时间衰减区间/);
    assert.equal(await holdPage.locator('.ai-takeaway').filter({ hasText: '核对关键价位变化' }).count(), 0, '旧长文默认仅展示精简摘要');
    const fold = holdPage.locator('details.ai-subfold');
    await visibleText(fold.locator('summary'), /展开完整分析与市场研判/);
    assert.equal(await fold.evaluate(el => el.hasAttribute('open')), false);
    await fold.locator('summary').click();
    await visibleText(fold, /核对关键价位变化/);
    await visibleText(fold, /近月 IV 回落 2 个点/);
    const holdOverflow = await holdPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(holdOverflow <= 1, `hold 页在 1280px 下不应横向溢出（overflow=${holdOverflow}）`);

    // 3) invalid proposal: shows risk banner, 风控拦截 badge, and disabled primary CTA
    const invEnv = await setupMultiGroupSite(t, 'invalid');
    const invPage = await openPage(t, browser, invEnv.site, viewport);
    await freeze(invPage, new Date(invEnv.at).toISOString());
    await invPage.goto(invEnv.site.origin + '/#/options/ai');
    await visibleText(invPage.locator('.ai-hero-panel'), /风控拦截/);
    await visibleText(invPage.locator('.ai-banner.error'), /不在当前 Bybit 期权链中/);
    assert.equal(await invPage.getByRole('button', { name: '带入确认框新增开仓' }).isDisabled(), true, '拦截提案禁止点击开仓');

    // 4) expired proposal: effective status flips to 已过期 and disables primary CTA
    const expEnv = await setupMultiGroupSite(t, 'expired');
    const expPage = await openPage(t, browser, expEnv.site, viewport);
    await freeze(expPage, new Date(expEnv.at).toISOString());
    await expPage.goto(expEnv.site.origin + '/#/options/ai');
    await visibleText(expPage.locator('.ai-verdict-row'), /已过期/);
    assert.equal(await expPage.getByRole('button', { name: '带入确认框新增开仓' }).isDisabled(), true, '过期提案禁止点击开仓');
  });

  test('#154 近期提案表只读展开完整详情：保留原文、拦截原因、运行清理标记与 close-all 提示，零写入且 1280/390 无溢出无 CSP 违例', async t => {
    const { site, at, group1Id } = await setupMultiGroupSite(t, 'close_all');
    const page = await openPage(t, browser, site, viewport);
    await freeze(page, new Date(at).toISOString());
    const cspViolations = [];
    page.on('console', msg => { if (/Content Security Policy/i.test(msg.text())) cspViolations.push(msg.text()); });
    await page.evaluate(() => {
      window.__cspViolations = [];
      document.addEventListener('securitypolicyviolation', event => { window.__cspViolations.push(event.violatedDirective); });
    });

    const writeRequests = [];
    page.on('request', req => {
      if (req.method() !== 'GET' && req.method() !== 'HEAD') writeRequests.push(`${req.method()} ${req.url()}`);
    });

    // Augment GET /api/options/ai with rich historical proposals (executed + retained run, ignored + pruned run, invalid + validationErrors, close-all executed).
    await page.route('**/api/options/ai', async route => {
      const response = await route.fetch();
      const view = await response.json();
      view.runs = [
        {
          id: 'run1111111111111', trigger: 'manual', startedAt: at - 65_000, finishedAt: at - 60_000,
          status: 'succeeded', durationMs: 5_000, provider: 'fake-agy', model: 'gemini-2.5-pro',
          proposalId: '1111111111111111', error: null, newsCount: 4, chainExpiries: 6,
        },
      ];
      view.proposals = [
        ...view.proposals,
        {
          id: '9999999999999999', runId: 'run-pruned-00001', createdAt: at - 120_000, expiresAt: at - 10_000,
          trigger: 'scheduled', status: 'ignored', fingerprint: 'fp-ignored-hist',
          output: {
            action: 'open', closeGroupId: null, title: '被忽略的历史铁鹰提案', strategyLabel: '卖近买远日历',
            direction: 'neutral', confidence: 'medium',
            marketAssessment: '历史快照下近月 IV 偏高 4.2%，远月流动性良好。',
            thesis: '完整历史核心逻辑：利用近月到期前加速衰减获取时间价值，同时用远月买腿封顶风险。',
            takeProfitCondition: '组合净浮盈达到权利金 45% 时分批止盈',
            invalidationCondition: 'BTC 现货有效突破 108,500 USD 或跌破 91,500 USD 立即认错',
            riskNotes: '近月到期后若继续持有远月存在二次波动路径风险',
            legs: [
              { symbol: G1_NEAR, side: 'Sell', qty: '0.1', rationale: '卖出近月高 IV 合约收取时间价值' },
              { symbol: G1_FAR, side: 'Buy', qty: '0.1', rationale: '买入远月同向合约提供期限保护' },
            ],
          },
          snapshotIndex: 99_420.5, snapshotAt: at - 120_000, riskType: 'calendar_covered', crossExpiry: true,
          validationErrors: [], taskId: null, ignoredAt: at - 90_000, executedAt: null,
        },
        {
          id: 'aaaaaaaaaaaaaaaa', runId: 'run-pruned-00002', createdAt: at - 180_000, expiresAt: at - 60_000,
          trigger: 'manual', status: 'invalid', fingerprint: 'fp-invalid-hist',
          output: {
            action: 'open', closeGroupId: null, title: '风控拦截的历史提案', strategyLabel: '裸卖宽跨',
            direction: 'volatility', confidence: 'low',
            marketAssessment: '历史隐波飙升。', thesis: '尝试双卖收高权利金。',
            takeProfitCondition: '回落 30% 平仓', invalidationCondition: '单边涨跌超 5%', riskNotes: '上方亏损无上限',
            legs: [{ symbol: G3_CALL, side: 'Sell', qty: '1', rationale: '高波卖 Call' }],
          },
          snapshotIndex: null, snapshotAt: null, riskType: 'naked_short', crossExpiry: false,
          validationErrors: ['AI 提案设置当前禁止包含未对冲卖出腿的组合', '预留保证金超过账户上限'],
          taskId: null, ignoredAt: null, executedAt: null,
        },
        {
          id: 'bbbbbbbbbbbbbbbb', runId: 'run-pruned-00003', createdAt: at - 240_000, expiresAt: at - 120_000,
          trigger: 'manual', status: 'executed', fingerprint: 'fp-closeall-hist',
          output: {
            action: 'close', closeGroupId: 'all', title: '历史全平提案', strategyLabel: '全部止盈',
            direction: 'neutral', confidence: 'high',
            marketAssessment: '事件前降敞口。', thesis: '分批平掉全部持仓。',
            takeProfitCondition: '已达目标', invalidationCondition: '无', riskNotes: '逐组确认',
            legs: [],
          },
          snapshotIndex: 100_800, snapshotAt: at - 240_000, riskType: null, crossExpiry: false,
          validationErrors: [], taskId: group1Id, ignoredAt: null, executedAt: at - 200_000,
        },
      ];
      await route.fulfill({ response, json: view });
    });

    await page.goto(site.origin + '/#/options/ai');
    const historyDetails = page.locator('details.ai-details').filter({ hasText: '运行状态、记忆与历史记录' });
    await historyDetails.locator('> summary').click();
    const proposalsTable = historyDetails.locator('table.ai-proposals-table');
    await proposalsTable.waitFor();

    // 1) Expand executed proposal with retained run (1111111111111111)
    const toggle1 = proposalsTable.getByRole('button', { name: '展开提案 #1111111111111111 详情' });
    await toggle1.click();
    const detail1 = proposalsTable.locator('#ai-proposal-detail-1111111111111111');
    await detail1.waitFor();
    await visibleText(detail1, /近月偏高/);
    await visibleText(detail1, /卖近买远/);
    await visibleText(detail1, /浮盈 40%/);
    await visibleText(detail1, /跌破 95k/);
    await visibleText(detail1, /run1111111111111/);
    await visibleText(detail1, /gemini-2\.5-pro/);
    await visibleText(detail1, new RegExp(group1Id));
    assert.equal(await detail1.getByText('运行记录已清理').count(), 0);

    // 2) Expand ignored proposal with pruned run (9999999999999999)
    await proposalsTable.getByRole('button', { name: '展开提案 #9999999999999999 详情' }).click();
    const detailIgnored = proposalsTable.locator('#ai-proposal-detail-9999999999999999');
    await detailIgnored.waitFor();
    await visibleText(detailIgnored, /历史快照下近月 IV 偏高 4\.2%/);
    await visibleText(detailIgnored, /利用近月到期前加速衰减获取时间价值/);
    await visibleText(detailIgnored, /BTC 现货有效突破 108,500 USD/);
    await visibleText(detailIgnored, /卖出近月高 IV 合约收取时间价值/);
    await visibleText(detailIgnored, /BTC 99,420\.50/);
    await visibleText(detailIgnored, /run-pruned-00001/);
    await visibleText(detailIgnored, /运行记录已清理/);
    await visibleText(detailIgnored, /零成交失败\/停止后已恢复/);

    // 3) Expand invalid proposal (aaaaaaaaaaaaaaaa) -> validationErrors & missing snapshot
    await proposalsTable.getByRole('button', { name: '展开提案 #aaaaaaaaaaaaaaaa 详情' }).click();
    const detailInvalid = proposalsTable.locator('#ai-proposal-detail-aaaaaaaaaaaaaaaa');
    await detailInvalid.waitFor();
    await visibleText(detailInvalid, /生成时风控拦截原因/);
    await visibleText(detailInvalid, /禁止包含未对冲卖出腿/);
    await visibleText(detailInvalid, /未记录/);
    await visibleText(detailInvalid, /运行记录已清理/);

    // 4) Expand close-all executed proposal (bbbbbbbbbbbbbbbb) -> close-all caveat
    await proposalsTable.getByRole('button', { name: '展开提案 #bbbbbbbbbbbbbbbb 详情' }).click();
    const detailCloseAll = proposalsTable.locator('#ai-proposal-detail-bbbbbbbbbbbbbbbb');
    await detailCloseAll.waitFor();
    await visibleText(detailCloseAll, /close-all 分次平仓仅记录最后一次提交的任务编号/);

    // 5) Background poll preserves expanded state without collapsing or triggering any write
    await page.clock.fastForward(10_500);
    await detailIgnored.waitFor({ state: 'visible' });
    await detailInvalid.waitFor({ state: 'visible' });
    assert.deepEqual(writeRequests, [], '只读展开与轮询不得触发任何写入请求');

    // 6) Verify 1280px & 390px viewports have zero page-level horizontal overflow and zero CSP violations
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      assert.ok(overflow <= 1, `${width}px 下展开历史提案详情不应整页横向溢出（overflow=${overflow}）`);
    }

    // 7) Collapse cleanly restores button state
    await proposalsTable.getByRole('button', { name: '收起提案 #9999999999999999 详情' }).click();
    await detailIgnored.waitFor({ state: 'detached' });
    assert.deepEqual(writeRequests, []);
    const runtimeViolations = await page.evaluate(() => window.__cspViolations ?? []);
    assert.deepEqual([...cspViolations, ...runtimeViolations], [], '零 CSP 违例');
  });
});
