// 总览页「当日亏损熔断」与「L205 额度」双视口（1280×800 / 390×844）浏览器验收。
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { after, before, describe, test } from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeCockpitHttp, homeViews, lossBreakerView } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const now = Date.UTC(2026, 10, 13, 8, 15);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const shotDir = process.env.TP_LOSS_BREAKER_SHOT_DIR;
if (shotDir) mkdirSync(shotDir, { recursive: true });

const sources = [
  { module: 'native-spread', label: '原生跨所套利', coverage: 'complete', netUsd: -420.5, note: null, stale: false, asOf: now - 20_000 },
  { module: 'crossex', label: 'CrossEx', coverage: 'complete', netUsd: -110, note: null, stale: false, asOf: now - 20_000 },
  { module: 'options', label: '期权', coverage: 'missing', netUsd: null, note: '成交记录读取失败', stale: false, asOf: null },
  { module: 'mev', label: 'MEV', coverage: 'uncovered', netUsd: null, note: '缺 ETH 价格', stale: false, asOf: null },
];

const monitoring = (revision, limitUsd, extra = {}) => lossBreakerView({
  status: 'monitoring', revision, limitUsd, lossUsd: 530.5, thresholdUsd: limitUsd, evaluatedAt: now - 10_000,
  covered: 2, total: 3, sources, events: [{ id: 'ev-1', at: now - 60_000, kind: 'enabled', detail: `启用，上限 ${limitUsd}` }], ...extra,
});
const tripped = revision => lossBreakerView({
  status: 'tripped', revision, limitUsd: 500, lossUsd: 530.5, thresholdUsd: 500, evaluatedAt: now - 5_000,
  covered: 2, total: 3, sources, trip: { id: 'trip-1', at: now - 30_000, lossUsd: 530.5, thresholdUsd: 500 },
  events: [
    { id: 'ev-2', at: now - 30_000, kind: 'tripped', detail: '已知亏损 530.5 达到触发线 500' },
    { id: 'ev-1', at: now - 600_000, kind: 'enabled', detail: '启用，上限 500' },
  ],
});

const quota = (scopeId, scopeKind, module, max, used, extra = {}) => ({
  scopeId, scopeKind, module, venue: null, accountMasked: null, accountRef: null,
  maxNotionalUsd: max, usedNotionalUsd: used, remainingNotionalUsd: max - used, activeReservations: 1, updatedAt: now - 60_000, ...extra,
});
const l205Snapshot = quotas => ({
  updatedAt: now, failClosed: false, storeAvailable: true, storeError: null, providers: [], claims: [], conflicts: [], quotas, activeReservationCount: 1,
});

async function assertCleanLayout(page, label) {
  const metrics = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    inlineStyles: document.querySelectorAll('[style]').length,
  }));
  assert.equal(metrics.overflowX, 0, `${label} 不应出现横向溢出（overflowX=${metrics.overflowX}）`);
  assert.equal(metrics.inlineStyles, 0, `${label} 不应包含内联 style= 属性（inlineStyles=${metrics.inlineStyles}）`);
}

function startSite(t) {
  return serve(t, () => {
    const statusViews = homeViews('nonempty', now);
    return {
      views: { status: statusViews.status, dependencyHistory: statusViews.dependencyHistory, metricsHistory: statusViews.metricsHistory },
      moduleHttp: registerModuleHttp([homeCockpitHttp('nonempty', now)]),
    };
  });
}

/** 有状态的熔断接口替身：GET 返回 state.view，写接口记录请求体后由 handler 决定答复。 */
async function routeLossBreaker(page, state) {
  await page.route('**/api/risk/loss-breaker', route => json(route, state.view));
  for (const kind of ['config', 'release']) {
    await page.route(`**/api/risk/loss-breaker/${kind}`, route => {
      const body = route.request().postDataJSON();
      state.posts.push({ kind, body });
      return state.reply(route, kind, body);
    });
  }
}

/** 外壳的主机、只读令牌和更新接口在这个替身服务里没有挂载，固定答复以免 404 干扰报错断言。 */
async function routeShell(page) {
  await page.route('**/api/host', route => json(route, {
    generatedAt: now, cpu: { usagePercent: 18, cores: 8, loadAverage: [] },
    memory: { totalBytes: 16 * 2 ** 30, availableBytes: 10 * 2 ** 30, usedBytes: 6 * 2 ** 30, usedPercent: 37.5, swap: null },
    disks: [], uptimeSeconds: 1000, process: { rssBytes: 100, heapUsedBytes: 50, uptimeSeconds: 100, loopDelayMs: 1 }, connections: [],
  }));
  await page.route('**/api/read-token', route => json(route, { tokens: [], max: 5, error: null }));
  await page.route('**/api/update', route => json(route, { enabled: false }));
}

function watchErrors(page, expected) {
  const errors = [];
  page.on('response', res => {
    if (res.status() >= 400 && !expected.some(pattern => pattern.test(`status of ${res.status()}`))) errors.push(`HTTP ${res.status()} ${new URL(res.url()).pathname}`);
  });
  page.on('console', msg => {
    if (msg.type() !== 'error') return;
    if (expected.some(pattern => pattern.test(msg.text()))) return;
    errors.push(msg.text());
  });
  return errors;
}

describe('overview loss breaker and L205 quotas', { concurrency: 1 }, () => {
  test('desktop-1280：启用、409 冲突保留输入、熔断后解除（含结果未知重试沿用原编号）、额度设置与清除', async t => {
    const site = await startSite(t);
    const page = await openPage(t, browser, site, viewport);
    const errors = watchErrors(page, [/status of (409|504)/]);
    const state = { view: lossBreakerView(), posts: [], reply: null };
    await routeShell(page);
    await routeLossBreaker(page, state);

    await page.goto(site.origin + '/#/overview');
    const panel = page.locator('[data-loss-breaker-panel]');
    await panel.waitFor();
    await page.locator('[data-loss-breaker-status="disabled"]').waitFor();
    await panel.getByText('不含浮亏；DEX 与 MEV 按各自推送租约受控；未覆盖策略自身亏损不会触发熔断。').waitFor();
    assert.equal(await page.locator('[data-overview-loss-breaker-alert]').count(), 0, '未启用时顶部不出现熔断告警');

    // 启用
    state.reply = (route, kind, body) => {
      state.view = monitoring(1, body.limitUsd, { receivers: { dex: 'controlled', mev: 'uncontrolled' } });
      return json(route, state.view);
    };
    await panel.locator('[data-loss-breaker-limit]').fill('500');
    await panel.locator('[data-loss-breaker-enable]').click();
    await page.locator('[data-loss-breaker-status="monitoring"]').waitFor();
    await panel.locator('[data-loss-breaker-notice]').getByText('已保存：当日亏损上限').waitFor();
    assert.equal(state.posts.length, 1);
    assert.equal(state.posts[0].kind, 'config');
    const enableBody = state.posts[0].body;
    assert.deepEqual(Object.keys(enableBody).sort(), ['enabled', 'limitUsd', 'requestId', 'revision']);
    assert.equal(enableBody.enabled, true);
    assert.equal(enableBody.limitUsd, 500);
    assert.equal(enableBody.revision, 0);
    assert.match(enableBody.requestId, UUID);
    assert.equal(await panel.locator('[data-loss-breaker-pill]').textContent(), '监控中');
    assert.equal(await panel.locator('[data-loss-breaker-dex-gate]').textContent(), '受控');
    assert.equal(await panel.locator('[data-loss-breaker-mev-gate]').textContent(), '未受控');
    // 缺失来源不显示 0，正数净额写明亏损口径
    const missingRow = panel.locator('[data-loss-breaker-source="options"]');
    await missingRow.locator('.ov-pill').getByText('缺失').waitFor();
    assert.doesNotMatch(await missingRow.textContent(), /\$0(\.00)?\b/);
    await panel.locator('[data-loss-breaker-source="mev"] .ov-pill').getByText('未覆盖').waitFor();
    await panel.locator('[data-loss-breaker-coverage]').getByText('2/3').waitFor();

    // 409 config_changed：别处已把上限改为 600、版本 2；保留输入的 800 并按新版本重提
    state.reply = (route, kind, body) => {
      if (body.revision === 1) {
        state.view = monitoring(2, 600);
        return json(route, { code: 'config_changed', message: '熔断配置已变化' }, 409);
      }
      state.view = monitoring(3, body.limitUsd);
      return json(route, state.view);
    };
    await panel.locator('[data-loss-breaker-limit]').fill('800');
    await panel.locator('[data-loss-breaker-save]').click();
    await panel.locator('[data-loss-breaker-notice]').getByText(/已在别处变化，已载入最新状态；你输入的上限已保留/).waitFor();
    assert.equal(await panel.locator('[data-loss-breaker-limit]').inputValue(), '800', '409 后保留用户输入');
    await panel.locator('dd').getByText('$600', { exact: true }).first().waitFor();
    await page.waitForFunction(() => !document.querySelector('[data-loss-breaker-save]')?.disabled);
    await panel.locator('[data-loss-breaker-save]').click();
    await panel.locator('[data-loss-breaker-notice]').getByText('已保存：当日亏损上限').waitFor();
    assert.equal(state.posts.length, 3);
    assert.equal(state.posts[2].body.revision, 2, '重提按最新版本号');
    assert.equal(state.posts[2].body.limitUsd, 800);
    assert.notEqual(state.posts[2].body.requestId, state.posts[1].body.requestId, '内容变化后换新请求编号');

    // 熔断：总览整体等级变为 danger，顶部告警可见，关闭不可用
    state.view = tripped(4);
    await page.getByRole('button', { name: '立即刷新' }).click();
    await page.locator('[data-loss-breaker-status="tripped"]').waitFor();
    await page.locator('[data-overview-level="danger"]').waitFor();
    await page.locator('[data-overview-loss-breaker-alert]').getByText(/当日亏损熔断已触发/).waitFor();
    assert.ok(await page.locator('[data-overview-loss-breaker-alert]').isVisible());
    assert.ok(await panel.locator('[data-loss-breaker-disable]').isDisabled(), '熔断期间不能关闭');
    await panel.getByText('熔断期间不能关闭，须先解除。解除后同日再亏一个上限才会再次触发。').waitFor();
    await panel.locator('[data-loss-breaker-events]').getByText('已知亏损 530.5 达到触发线 500').waitFor();
    await assertCleanLayout(page, 'desktop-1280:tripped');
    if (shotDir) {
      await page.screenshot({ caret: 'initial', path: shotDir + '/overview-tripped-1280.png' });
      await panel.evaluate(node => node.scrollIntoView({ block: 'start' }));
      await page.screenshot({ caret: 'initial', path: shotDir + '/loss-breaker-tripped-1280.png' });
    }

    // 解除：第一次 504（结果未知），重试沿用同一编号
    let releaseCalls = 0;
    state.reply = (route, kind, body) => {
      releaseCalls += 1;
      if (releaseCalls === 1) return json(route, { code: 'gateway_timeout', message: '上游超时' }, 504);
      state.view = monitoring(5, 500, { lossUsd: 530.5, thresholdUsd: 1030.5, baselineUsd: 530.5 });
      return json(route, state.view);
    };
    await panel.locator('[data-loss-breaker-release]').click();
    const dialog = page.locator('dialog.tp-dialog[open]');
    await dialog.waitFor();
    await dialog.getByText(/同一天内须再亏一个上限（\$500），即累计已知亏损达到 \$1,030\.5 才会再次触发/).waitFor();
    await dialog.getByRole('button', { name: '确认解除' }).click();
    await panel.locator('[data-loss-breaker-notice]').getByText(/请求结果未知/).waitFor();
    await panel.getByRole('button', { name: '重试（沿用原编号）' }).click();
    await page.locator('[data-loss-breaker-status="monitoring"]').waitFor();
    await panel.locator('[data-loss-breaker-notice]').getByText('已解除熔断').waitFor();
    const releases = state.posts.filter(post => post.kind === 'release');
    assert.equal(releases.length, 2);
    assert.deepEqual(releases[0].body, { tripId: 'trip-1', revision: 4, requestId: releases[0].body.requestId, confirm: true });
    assert.match(releases[0].body.requestId, UUID);
    assert.equal(releases[1].body.requestId, releases[0].body.requestId, '结果未知重试必须沿用同一 requestId');
    await panel.getByText(/触发线已上移/).waitFor();
    assert.equal(await page.locator('[data-overview-loss-breaker-alert]').count(), 0, '解除后顶部告警消失');

    // L205 额度：默认折叠不读取，展开后读取；按策略设置并清除（二次确认）
    let quotas = [quota('module:native-spread', 'module', 'native-spread', 100_000, 42_000)];
    let l205Reads = 0;
    const quotaPosts = [];
    await page.route('**/api/risk/l205', route => { l205Reads += 1; return json(route, l205Snapshot(quotas)); });
    await page.route('**/api/risk/l205/quotas', route => {
      const body = route.request().postDataJSON();
      quotaPosts.push(body);
      if (body.module) quotas = [...quotas, quota(`module:${body.module}`, 'module', body.module, body.maxNotionalUsd, 0)];
      else if (body.maxNotionalUsd === null) quotas = quotas.filter(row => row.scopeId !== body.scopeId);
      return json(route, { updatedAt: now, cleared: body.maxNotionalUsd === null, quota: null, quotas });
    });
    assert.equal(l205Reads, 0, '折叠时不读取 L205 额度');
    const quotaPanel = page.locator('[data-l205-quota-panel]');
    await quotaPanel.locator('summary').click();
    await quotaPanel.locator('[data-l205-quota-row="module:native-spread"]').waitFor();
    await quotaPanel.locator('[data-l205-account-note]').waitFor();
    await quotaPanel.locator('[data-l205-quota-module]').selectOption('crossex');
    await quotaPanel.locator('[data-l205-quota-limit]').fill('50000');
    await quotaPanel.locator('[data-l205-quota-submit]').click();
    await quotaPanel.locator('[data-l205-quota-row="module:crossex"]').waitFor();
    await quotaPanel.locator('[data-l205-quota-notice]').getByText(/已设置「.+」策略上限 \$50,000。/).waitFor();
    assert.deepEqual(quotaPosts[0], { module: 'crossex', maxNotionalUsd: 50_000 });

    await quotaPanel.locator('[data-l205-quota-clear="module:native-spread"]').click();
    await dialog.waitFor();
    await dialog.getByText('清除后该范围不再限额，其他范围已设置的上限仍然生效。').waitFor();
    await dialog.getByRole('button', { name: '确认清除' }).click();
    await quotaPanel.locator('[data-l205-quota-notice]').getByText(/该范围不再限额/).waitFor();
    assert.equal(await quotaPanel.locator('[data-l205-quota-row="module:native-spread"]').count(), 0);
    assert.deepEqual(quotaPosts[1], { scopeId: 'module:native-spread', maxNotionalUsd: null });
    await assertCleanLayout(page, 'desktop-1280:quota');
    if (shotDir) {
      await quotaPanel.evaluate(node => node.scrollIntoView({ block: 'start' }));
      await page.screenshot({ caret: 'initial', path: shotDir + '/l205-quota-1280.png' });
    }

    assert.deepEqual(errors, [], '不得出现预期外的 console.error');
  });

  test('desktop-1280：取消二次验证不算结果未知，关闭冲突不保留旧上限', async t => {
    const site = await startSite(t);
    const page = await openPage(t, browser, site, viewport);
    const errors = watchErrors(page, [/status of (403|409)/, /HTTP (403|409)/]);
    const state = { view: monitoring(1, 500), posts: [], reply: null };
    await routeShell(page);
    await routeLossBreaker(page, state);
    await page.goto(site.origin + '/#/overview');
    const panel = page.locator('[data-loss-breaker-panel]');
    await page.locator('[data-loss-breaker-status="monitoring"]').waitFor();

    // 未编辑上限时直接关闭，409 后只能采用服务端的新上限，不能把旧值伪装成用户草稿。
    state.reply = route => {
      state.view = monitoring(2, 700);
      return json(route, { code: 'config_changed', message: '熔断配置已变化' }, 409);
    };
    await panel.locator('[data-loss-breaker-disable]').click();
    const dialog = page.locator('dialog.tp-dialog[open]');
    await dialog.getByRole('button', { name: '确认关闭' }).click();
    await panel.locator('[data-loss-breaker-notice]').getByText(/已载入最新状态，请核对后重新提交/).waitFor();
    await page.waitForFunction(() => document.querySelector('[data-loss-breaker-limit]')?.value === '700');
    assert.equal(await panel.locator('[data-loss-breaker-save]').isDisabled(), true);
    assert.doesNotMatch(await panel.locator('[data-loss-breaker-notice]').textContent(), /你输入的上限|请求结果未知/);

    // 真实 Step-Up 弹窗取消：业务请求被 403 前置拦截，明确未执行，但编号保留供用户主动重试。
    state.reply = route => json(route, {
      code: 'step_up_required', message: '风险设置需要二次校验', category: 'risk_quota', scope: 'risk', methods: ['password'],
    }, 403);
    await panel.locator('[data-loss-breaker-limit]').fill('600');
    const modal = page.locator('[data-stepup-modal]');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await panel.locator('[data-loss-breaker-save]').click();
      await modal.waitFor({ state: 'visible' });
      await modal.locator('[data-stepup-modal-cancel]').click();
      await modal.waitFor({ state: 'hidden' });
      await panel.locator('[data-loss-breaker-notice]').getByText(/已取消高危操作二次校验/).waitFor();
      assert.doesNotMatch(await panel.locator('[data-loss-breaker-notice]').textContent(), /请求结果未知/);
      assert.equal(await panel.getByRole('button', { name: '重试（沿用原编号）' }).count(), 0);
    }
    assert.equal(state.posts.length, 3);
    assert.equal(state.posts[2].body.requestId, state.posts[1].body.requestId, '取消后用户主动重试仍沿用未执行请求的编号');

    // L205 额度写入口同样区分取消与网络结果未知。
    const quotas = [quota('module:native-spread', 'module', 'native-spread', 100_000, 42_000)];
    const quotaPosts = [];
    await page.route('**/api/risk/l205', route => json(route, l205Snapshot(quotas)));
    await page.route('**/api/risk/l205/quotas', route => {
      quotaPosts.push(route.request().postDataJSON());
      return json(route, { code: 'step_up_required', message: '风险设置需要二次校验', category: 'risk_quota', scope: 'risk', methods: ['password'] }, 403);
    });
    const quotaPanel = page.locator('[data-l205-quota-panel]');
    await quotaPanel.locator('summary').click();
    await quotaPanel.locator('[data-l205-quota-row="module:native-spread"]').waitFor();
    await quotaPanel.locator('[data-l205-quota-module]').selectOption('crossex');
    await quotaPanel.locator('[data-l205-quota-limit]').fill('50000');
    await quotaPanel.locator('[data-l205-quota-submit]').click();
    await modal.waitFor({ state: 'visible' });
    await modal.locator('[data-stepup-modal-cancel]').click();
    await quotaPanel.locator('[data-l205-quota-notice]').getByText(/已取消高危操作二次校验/).waitFor();
    assert.doesNotMatch(await quotaPanel.locator('[data-l205-quota-notice]').textContent(), /结果未知/);
    assert.equal(quotaPosts.length, 1);
    assert.deepEqual(errors, [], '不得出现预期外的 console.error');
  });
  test('mobile-390：已熔断状态布局、覆盖不全不显示为正常、L205 额度 404 单块降级', async t => {
    const site = await startSite(t);
    const page = await openPage(t, browser, site, mobile);
    const errors = watchErrors(page, [/status of 404/]);
    const state = { view: tripped(4), posts: [], reply: route => route.abort() };
    await routeShell(page);
    await routeLossBreaker(page, state);
    await page.route('**/api/risk/l205', route => json(route, { code: 'not_found', message: 'not mounted' }, 404));

    await page.goto(site.origin + '/#/overview');
    await page.locator('[data-loss-breaker-status="tripped"]').waitFor();
    await page.locator('[data-overview-level="danger"]').waitFor();
    await page.locator('[data-overview-loss-breaker-alert]').waitFor();
    await assertCleanLayout(page, 'mobile-390:tripped');
    if (shotDir) {
      await page.screenshot({ caret: 'initial', path: shotDir + '/overview-tripped-390.png' });
      await page.locator('[data-loss-breaker-panel]').evaluate(node => node.scrollIntoView({ block: 'start' }));
      await page.screenshot({ caret: 'initial', path: shotDir + '/loss-breaker-tripped-390.png' });
    }

    // 覆盖不全：徽章不是绿色正常样式，整体等级至少为 warn
    state.view = monitoring(5, 500, { status: 'partial', covered: 2, total: 3 });
    await page.getByRole('button', { name: '立即刷新' }).click();
    await page.locator('[data-loss-breaker-status="partial"]').waitFor();
    const pill = page.locator('[data-loss-breaker-pill]');
    assert.equal(await pill.textContent(), '覆盖不全');
    assert.doesNotMatch(await pill.getAttribute('class'), /\b(normal|ok)\b/);
    assert.equal(await page.locator('[data-overview-loss-breaker-alert]').count(), 0);

    const quotaPanel = page.locator('[data-l205-quota-panel]');
    await quotaPanel.locator('summary').click();
    await quotaPanel.locator('[data-l205-quota-unavailable]').waitFor();
    await assertCleanLayout(page, 'mobile-390:partial');
    assert.deepEqual(state.posts, [], '只读场景不发写请求');
    assert.deepEqual(errors, [], '不得出现预期外的 console.error');
  });
});
