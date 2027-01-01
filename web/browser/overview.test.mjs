// 全平台总览驾驶舱与一键全局急停双视口（1280×800 / 390×844）浏览器验收。
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { cockpitHttp } from '../../src/service/cockpit-http.ts';
import { createKillSwitchController, KillSwitchUnknownError } from '../../src/service/kill-switch.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';
import { homeViews, lossBreakerFixture } from './loading-fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

function buildCockpitOverview(now, ksSnapshot, { embeddedL205 = true } = {}) {
  return {
    generatedAt: now,
    overallLevel: 'danger',
    asset: {
      available: true,
      imported: true,
      dataKind: 'personal',
      totalUsd: 412_850,
      adjustedUsd: 410_200,
      dailyChangeUsd: 4_280.5,
      dailyChangePct: 1.05,
      dailyChangeDate: '2026-12-17',
      stale: false,
      missingValues: 0,
      partial: false,
      lastSyncAt: new Date(now - 45_000).toISOString(),
      staleReason: null,
      error: null,
    },
    strategySummary: {
      totalEnabled: 5,
      running: 3,
      paused: 1,
      stopped: 0,
      error: 0,
      attention: 1,
      idle: 0,
      attentionTotal: 1,
      pendingTotal: 2,
      simulated: 1,
    },
    strategies: [
      {
        key: 'native-spread',
        label: '原生跨所套利',
        href: '#/native-spread',
        enabled: true,
        state: 'running',
        level: 'normal',
        activeCount: 3,
        attentionCount: 0,
        pendingCount: 1,
        summary: '活跃规则 2，配对持仓 1，未决任务 1',
        canKillSwitch: true,
      },
      {
        key: 'crossex',
        label: 'CrossEx 跨所',
        href: '#/crossex',
        enabled: true,
        state: 'attention',
        level: 'danger',
        activeCount: 4,
        attentionCount: 1,
        pendingCount: 0,
        summary: 'Gate CrossEx 运行中，1 笔待人工核查残腿',
        canKillSwitch: true,
      },
      {
        key: 'apyx',
        label: 'Apyx 循环贷',
        href: '#/apyx/flash-loop',
        enabled: true,
        state: 'running',
        level: 'danger',
        activeCount: 1,
        attentionCount: 0,
        pendingCount: 0,
        summary: 'Morpho LTV 85.2% · 健康因子 1.09',
        canKillSwitch: true,
      },
      {
        key: 'oil',
        label: '原油双腿',
        href: '#/oil',
        enabled: true,
        state: 'paused',
        level: 'warn',
        activeCount: 0,
        attentionCount: 0,
        pendingCount: 1,
        summary: '自动规则已暂停，待收口任务 1',
        canKillSwitch: true,
      },
      {
        key: 'varlighter',
        label: 'DEX 价差',
        href: '#/varlighter',
        enabled: true,
        state: 'running',
        level: 'normal',
        activeCount: 2,
        attentionCount: 0,
        pendingCount: 0,
        summary: 'Var / Lighter 价差监听正常',
        canKillSwitch: true,
      },
      {
        key: 'mev',
        label: 'MEV 套利',
        href: '#/mev',
        enabled: true,
        state: 'idle',
        level: 'warn',
        activeCount: 0,
        attentionCount: 0,
        pendingCount: 0,
        summary: '观察模式',
        canKillSwitch: true,
        simulated: true,
      },
    ],
    risk: {
      level: 'danger',
      totalGrossNotionalUsd: 162_000,
      totalNetDeltaUsd: 52_000,
      symbolExposures: [
        {
          symbol: 'ETH',
          longNotionalUsd: 52_000,
          shortNotionalUsd: 0,
          netDeltaUsd: 52_000,
          grossNotionalUsd: 52_000,
          hedgeRatioPct: 0,
          sources: ['asset'],
          level: 'danger',
        },
        {
          symbol: 'BTC',
          longNotionalUsd: 45_000,
          shortNotionalUsd: 45_000,
          netDeltaUsd: 0,
          grossNotionalUsd: 90_000,
          hedgeRatioPct: 100,
          sources: ['native-spread', 'crossex'],
          level: 'normal',
          manualNetUsd: -44_500,
        },
        {
          symbol: 'STRC',
          longNotionalUsd: 10_000,
          shortNotionalUsd: 10_000,
          netDeltaUsd: 0,
          grossNotionalUsd: 20_000,
          hedgeRatioPct: 100,
          sources: ['apyx'],
          level: 'normal',
        },
      ],
      venueMargins: [
        {
          venue: 'binance',
          source: 'native-spread',
          equityUsd: 120_000,
          availableUsd: 28_000,
          initialMarginUsd: 92_000,
          maintMarginUsd: 75_000,
          marginUsagePct: 76.67,
          maintMarginRatePct: 62.5,
          marginGuarded: true,
          level: 'danger',
          stale: false,
          error: null,
        },
        {
          venue: 'okx',
          source: 'native-spread',
          equityUsd: 88_000,
          availableUsd: 71_800,
          initialMarginUsd: 16_200,
          maintMarginUsd: 6_400,
          marginUsagePct: 18.4,
          maintMarginRatePct: 7.27,
          marginGuarded: false,
          level: 'normal',
          stale: false,
          error: null,
        },
      ],
      defiHealth: [
        {
          protocol: 'Apyx Morpho',
          market: 'apyUSD / USDC',
          collateralUsd: 210_000,
          debtUsd: 178_920,
          currentLtvPct: 85.2,
          projectedLtvPct: 86.1,
          lltvPct: 91.5,
          healthFactor: 1.09,
          oracleSkew: false,
          level: 'danger',
          stale: false,
          note: '接近预警降杠杆线，请留意净值波动',
        },
      ],
      dataQuality: { partial: false, missingSources: [], note: null },
    },
    alerts: {
      available: true,
      unackedCounts: { total: 2, p0: 1, p1: 1 },
      recentUnacked: [
        {
          id: 901,
          createdAt: now - 12_000,
          severity: 'P0',
          category: 'margin',
          title: 'Binance 保证金守卫已触发',
          text: '维持保证金率达到 62.5%，已限制新增开仓',
        },
        {
          id: 902,
          createdAt: now - 180_000,
          severity: 'P1',
          category: 'crossex',
          title: 'CrossEx 存在 1 笔待人工残腿',
          text: 'WIFUSDT 对冲腿部分未成交，请尽快核对',
        },
      ],
      quietActive: false,
      quietUntil: null,
    },
    l205: embeddedL205
      ? {
          available: true,
          updatedAt: now - 5_000,
          failClosed: false,
          degradedProviderCount: 0,
          providerCount: 3,
          claimCount: 4,
          conflictCount: 1,
          quotaCount: 2,
          activeReservationCount: 1,
          conflicts: [{
            kind: 'overlap',
            venue: 'binance',
            accountMasked: 'bn***01',
            symbol: 'BTCUSDT',
            modules: ['native-spread', 'crossex'],
            reason: '同账户同标的占用重叠',
          }],
        }
      : {
          available: false,
          updatedAt: null,
          failClosed: false,
          degradedProviderCount: 0,
          providerCount: 0,
          claimCount: 0,
          conflictCount: 0,
          quotaCount: 0,
          activeReservationCount: 0,
          conflicts: [],
        },
    killSwitch: ksSnapshot,
  };
}

async function assertCleanLayout(page, label) {
  const metrics = await page.evaluate(() => ({
    overflowX: document.documentElement.scrollWidth - window.innerWidth,
    inlineStyles: document.querySelectorAll('[style]').length,
  }));
  assert.equal(metrics.overflowX, 0, `${label} 不应出现横向溢出（overflowX=${metrics.overflowX}）`);
  assert.equal(metrics.inlineStyles, 0, `${label} 不应包含内联 style= 属性（inlineStyles=${metrics.inlineStyles}）`);
}

describe('overview cockpit and global kill-switch', { concurrency: 1 }, () => {
  for (const [label, size] of [['desktop-1280', viewport], ['mobile-390', mobile]]) {
    test(`${label}：默认首页总览驾驶舱、一键全局急停部分失败与重试闭环、运行状态页 intact`, async t => {
      const now = Date.UTC(2026, 11, 17, 14, 30, 0);
      let failCrossExOnce = true;
      let unknownDexOnce = true;
      const ksRequests = [];

      const site = await serve(t, h => {
        const ks = createKillSwitchController({
          dir: h.dir,
          now: () => now,
          targets: [
            {
              module: 'oil-rules',
              label: '原油/海力士自动规则',
              enabled: () => true,
              execute: async () => ({ status: 'paused', pausedCount: 2, message: '已暂停 2 条自动规则' }),
            },
            {
              module: 'native-spread',
              label: '原生跨所套利',
              enabled: () => true,
              execute: async () => ({ status: 'cancelled', pausedCount: 2, cancelledCount: 1, message: '已暂停规则并中止 1 个任务' }),
            },
            {
              module: 'crossex',
              label: 'CrossEx 跨所',
              enabled: () => true,
              execute: async () => {
                if (failCrossExOnce) {
                  failCrossExOnce = false;
                  throw new Error('Gate 撤单接口返回 503');
                }
                return { status: 'cancelled', pausedCount: 1, cancelledCount: 3, message: '重试已暂停并撤销 3 笔跨所挂单' };
              },
            },
            {
              module: 'dex',
              label: 'DEX 价差',
              enabled: () => true,
              execute: async () => {
                if (unknownDexOnce) {
                  unknownDexOnce = false;
                  throw new KillSwitchUnknownError('DEX 进程应答超时，停止状态未知');
                }
                return { status: 'paused', pausedCount: 1, message: '重试已确认暂停 DEX 策略' };
              },
            },
            {
              module: 'mev',
              label: 'MEV 套利',
              enabled: () => false,
              execute: async () => ({ status: 'idle', message: '模块未启用' }),
            },
          ],
          alert: { notify: () => 1 },
          log() {},
        });
        t.after(() => ks.close());

        const statusViews = homeViews('nonempty', now);
        return {
          views: { status: statusViews.status, dependencyHistory: statusViews.dependencyHistory, metricsHistory: statusViews.metricsHistory },
          shell: () => ({ modules: { asset: true, oil: true, crossExKoru: true, nativeSpread: true, apyx: true, varlighter: true }, monitor: { perpetual: { enabled: true, revision: 1 } } }),
          moduleHttp: registerModuleHttp([cockpitHttp({
          lossBreaker: lossBreakerFixture(),
            overview: async () => {
              const snapshot = buildCockpitOverview(now, ks.snapshot(10), { embeddedL205: true });
              snapshot.risk.dataQuality = { partial: true, missingSources: ['CrossEx 持仓参考价'],
                note: '仅计入已估价金额，缺价合约为 BINANCE_FUTURE_ETH_USDT（无有效报价）' };
              Object.assign(snapshot.risk.symbolExposures[0], { partial: true, hedgeRatioPct: null, sources: ['crossex:gate'], level: 'warn' });
              return snapshot;
            },
            killSwitch: async (input, sessionId) => {
              ksRequests.push(input);
              return ks.trigger(input, sessionId);
            },
            killSwitchHistory: limit => ks.history(limit),
          })]),
        };
      });

      const page = await openPage(t, browser, site, size);
      await page.route('**/api/host', route => route.fulfill({
        status: 200,
        json: {
          generatedAt: now,
          cpu: { usagePercent: 24, cores: 8, loadAverage: [] },
          memory: { totalBytes: 16 * 2 ** 30, availableBytes: 10 * 2 ** 30, usedBytes: 6 * 2 ** 30, usedPercent: 37.5, swap: null },
          disks: [{ id: 'data', label: '数据盘', usedPercent: 42 }],
          uptimeSeconds: 86_400,
          process: { rssBytes: 120 * 2 ** 20, heapUsedBytes: 64 * 2 ** 20, uptimeSeconds: 7200, loopDelayMs: 1.2 },
          connections: [{ id: 'market', label: '行情服务', state: 'ok', detail: '已连接' }],
        },
      }));
      await page.route('**/api/read-token', route => route.fulfill({ status: 200, json: { tokens: [], max: 5, error: null } }));
      await page.route('**/api/update', route => route.fulfill({
        status: 200,
        json: { available: false, attention: false, checkedAt: new Date(now).toISOString(), current: { version: '0.308.0' }, latest: { version: '0.308.0' }, job: null },
      }));
      const consoleErrors = [];
      page.on('console', msg => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });

      // 1. 默认首页直接落到 #/overview 总览驾驶舱
      await page.goto(site.origin + '/');
      const cockpit = page.locator('[data-overview-cockpit]');
      await cockpit.waitFor();
      await cockpit.getByText('$412,850').waitFor();
      await cockpit.getByText(/缺价合约为 BINANCE_FUTURE_ETH_USDT/).waitFor();
      await cockpit.getByText('缺价，净额待核').waitFor();
      await cockpit.getByText('Binance 保证金守卫已触发').waitFor();
      await cockpit.getByText('Apyx Morpho').waitFor();
      await cockpit.getByText('bn***01').waitFor();
      await cockpit.getByText('模拟/观察 1（不计入）').waitFor();
      const abnormal = cockpit.getByRole('button', { name: /仅看异常/ });
      await abnormal.click();
      await page.reload();
      assert.equal(await abnormal.getAttribute('aria-pressed'), 'true');
      await abnormal.click();
      await cockpit.locator('[data-strategy-card="mev"].simulated').getByText('不计入').waitFor();
      await cockpit.getByText(/含手动 .*44,500/).waitFor();
      await assertCleanLayout(page, `${label}:overview`);

      if (process.env.TP_RISK_SCREENSHOT_DIR) {
        await page.screenshot({ caret: 'initial', path: process.env.TP_RISK_SCREENSHOT_DIR + '/overview-' + size.width + '.png' });
      }
      // 保存 1280 全窗总览驾驶舱截图
      if (label === 'desktop-1280' && process.env.TP_OVERVIEW_SHOT) {
        await page.screenshot({ path: process.env.TP_OVERVIEW_SHOT, fullPage: false });
      }

      // 2. 点击对应视口的一键急停入口（桌面顶栏 / 手机底部 mobile-quick）
      const triggerSel = size.width <= 760
        ? '[data-kill-switch-trigger="mobile"]'
        : '[data-kill-switch-trigger="topbar"]';
      const trigger = page.locator(triggerSel);
      await trigger.waitFor({ state: 'visible' });
      await trigger.click();

      const dialog = page.locator('[data-kill-switch-dialog]');
      await dialog.waitFor({ state: 'visible' });
      assert.match(await dialog.innerText(), /Bitget 四腿续批/);
      let reviews = 0;
      await page.route('**/api/jobs/handoffs?*', route => route.fulfill({ json: {
        items: reviews ? [] : [{ jobId: 'job-a', venue: 'binance', symbol: 'CL', clientOrderId: 'orig-7',
          at: Date.now(), filled: '1', review: 'a'.repeat(64), message: '缺少原单终态' }], next: null,
      } }));
      await page.route('**/api/jobs/review-handoff', route => {
        assert.equal(route.request().postDataJSON().jobId, 'job-a');
        assert.ok(route.request().headers()['x-pa-trade-session']);
        reviews++;
        return route.fulfill({ json: { message: '原委托已结清，累计成交 1' } });
      });
      await dialog.getByText('查看双腿历史待核').click();
      await dialog.getByText(/客户号 orig-7/).waitFor();
      await dialog.getByText('只读复核原单').click();
      await dialog.getByText(/原委托已结清/).waitFor();
      await dialog.getByText(/暂无人工接管/).waitFor();
      assert.equal(reviews, 1);
      const submitBtn = dialog.locator('[data-ks-submit]');
      const confirmInput = dialog.locator('[data-ks-confirm-input]');

      // 未输入或输入小写时必须禁用提交
      assert.equal(await submitBtn.isDisabled(), true, '未输入确认短语时提交按钮必须禁用');
      await confirmInput.fill('emergency-stop');
      assert.equal(await submitBtn.isDisabled(), true, '小写确认短语不得激活提交');

      // 输入准确短语 EMERGENCY-STOP 并提交
      await dialog.locator('#ks-reason').fill('演练盘口剧烈波动急停');
      await confirmInput.fill('EMERGENCY-STOP');
      assert.equal(await submitBtn.isDisabled(), false, '输入 EMERGENCY-STOP 后提交按钮应激活');
      await submitBtn.click();

      // 3. 首轮部分失败 + 未知结果：严禁谎报成功，必须标红并展示定点重试按钮
      await dialog.locator('[data-ks-result]').waitFor();
      await dialog.getByText('存在未确认停止的模块！').waitFor();
      await dialog.locator('[data-ks-module-row="crossex"][data-ks-module-status="failed"]').waitFor();
      await dialog.locator('[data-ks-module-row="dex"][data-ks-module-status="unknown"]').waitFor();
      await dialog.locator('[data-ks-module-row="oil-rules"][data-ks-module-status="paused"]').waitFor();
      await assertCleanLayout(page, `${label}:kill-switch-partial`);

      // 保存 1280 一键全局急停弹窗截图（展示 EMERGENCY-STOP 与逐模块失败/未知/重试状态）
      if (label === 'desktop-1280' && process.env.TP_KILL_SWITCH_SHOT) {
        await page.screenshot({ path: process.env.TP_KILL_SWITCH_SHOT, fullPage: false });
      }

      // 4. 点击“重试失败/未知模块（2）” -> 定点重试成功后变为绿色确认
      const retryBtn = dialog.locator('[data-ks-retry-failed]');
      await retryBtn.waitFor({ state: 'visible' });
      await retryBtn.click();
      await dialog.getByText(/全部目标模块已确认停止或处于空闲/).waitFor();
      assert.equal(ksRequests.length, 2);
      assert.deepEqual(ksRequests[1].modules, ['crossex', 'dex']);
      assert.notEqual(ksRequests[0].requestId, ksRequests[1].requestId);

      // 关闭弹窗并确认总览历史刷新出本次急停记录
      await dialog.getByRole('button', { name: '关闭', exact: true }).click();
      await dialog.waitFor({ state: 'hidden' });
      await cockpit.getByText('演练盘口剧烈波动急停').first().waitFor();
      await assertCleanLayout(page, `${label}:after-close`);

      // 5. 原有 #/status 运行状态页保持完整可用
      await page.goto(site.origin + '/#/status');
      await page.locator('[data-status-health]').waitFor();

      assert.deepEqual(consoleErrors, [], `${label} 不应出现任何 console.error：${consoleErrors.join('; ')}`);
    });
  }

  test('L205 外部接口平滑降级（404 仅探测一次不刷屏）与独立 /api/risk/l205 兼容展示', async t => {
    const now = Date.UTC(2026, 11, 17, 14, 30, 0);
    const site = await serve(t, () => {
      const statusViews = homeViews('nonempty', now);
      return {
        views: { status: statusViews.status, dependencyHistory: statusViews.dependencyHistory, metricsHistory: statusViews.metricsHistory },
        moduleHttp: registerModuleHttp([cockpitHttp({
          lossBreaker: lossBreakerFixture(),
          overview: async () => buildCockpitOverview(now, {
            available: true, inProgress: false, lastEvent: null, recentEvents: [], storeError: null,
          }, { embeddedL205: false }),
          killSwitch: async () => { throw new Error('unused'); },
          killSwitchHistory: () => ({ items: [], storeError: null }),
        })]),
      };
    });

    // 场景 A：/api/risk/l205 缺席（404）-> 平滑降级且不重复请求
    {
      const page = await openPage(t, browser, site, viewport);
      let l205Probes = 0;
      await page.route('**/api/risk/l205', route => {
        l205Probes += 1;
        return route.fulfill({ status: 404, json: { code: 'not_found', message: 'not mounted' } });
      });
      await page.goto(site.origin + '/#/overview');
      const cockpit = page.locator('[data-overview-cockpit]');
      await cockpit.waitFor();
      await cockpit.locator('[data-overview-l205]').getByText(/L205 仲裁未接入/).waitFor();
      // 点击手动刷新不应重复探测已确认缺席的 /api/risk/l205
      await cockpit.getByRole('button', { name: '立即刷新' }).click();
      await page.waitForTimeout(150);
      assert.equal(l205Probes, 1, 'L205 缺席 404 后不得反复轮询刷屏');
    }

    // 场景 B：/api/risk/l205 外部独立可用（对齐 #43 契约）-> 自动合并展示冲突
    {
      const page = await openPage(t, browser, site, viewport);
      await page.route('**/api/host', route => route.fulfill({
        status: 200,
        json: { generatedAt: now, cpu: { usagePercent: 18, cores: 8, loadAverage: [] }, memory: { totalBytes: 16 * 2 ** 30, availableBytes: 10 * 2 ** 30, usedBytes: 6 * 2 ** 30, usedPercent: 37.5, swap: null }, disks: [], uptimeSeconds: 1000, process: { rssBytes: 100, heapUsedBytes: 50, uptimeSeconds: 100, loopDelayMs: 1 }, connections: [] },
      }));
      await page.route('**/api/read-token', route => route.fulfill({ status: 200, json: { tokens: [], max: 5, error: null } }));
      await page.route('**/api/update', route => route.fulfill({ status: 200, json: { available: false, attention: false, checkedAt: new Date(now).toISOString(), current: { version: '0.308.0' }, latest: { version: '0.308.0' }, job: null } }));
      const consoleErrors = [];
      page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });
      await page.route('**/api/risk/l205', route => route.fulfill({
        status: 200,
        json: {
          updatedAt: now,
          failClosed: true,
          storeAvailable: true,
          storeError: null,
          providers: [{ module: 'crossex', status: 'ok', claimCount: 2 }],
          claims: [{ module: 'crossex', venue: 'binance', accountMasked: 'bn***77', symbol: 'ETHUSDT', kind: 'position', reason: 'hedge' }],
          conflicts: [{ kind: 'quota_exceeded', venue: 'binance', accountMasked: 'bn***77', symbol: 'ETHUSDT', modules: ['crossex', 'native-spread'], reason: '共享账号保证金配额超限' }],
          quotas: [{ venue: 'binance' }],
          activeReservationCount: 2,
        },
      }));
      await page.goto(site.origin + '/#/overview');
      const cockpit = page.locator('[data-overview-cockpit]');
      await cockpit.waitFor();
      await cockpit.getByText('共享账号保证金配额超限').waitFor();
      await cockpit.getByText('bn***77').waitFor();
      await cockpit.getByText('Fail-Closed').waitFor();
      assert.deepEqual(consoleErrors, [], '外部 L205 可用时 0 控制台报错');
    }

    // 场景 C：急停遭遇 504 网关超时时保留原 requestId 幂等续查（L204 / L229）
    {
      const page = await openPage(t, browser, site, viewport);
      await page.route('**/api/host', route => route.fulfill({
        status: 200,
        json: { generatedAt: now, cpu: { usagePercent: 18, cores: 8, loadAverage: [] }, memory: { totalBytes: 16 * 2 ** 30, availableBytes: 10 * 2 ** 30, usedBytes: 6 * 2 ** 30, usedPercent: 37.5, swap: null }, disks: [], uptimeSeconds: 1000, process: { rssBytes: 100, heapUsedBytes: 50, uptimeSeconds: 100, loopDelayMs: 1 }, connections: [] },
      }));
      await page.route('**/api/read-token', route => route.fulfill({ status: 200, json: { tokens: [], max: 5, error: null } }));
      await page.route('**/api/update', route => route.fulfill({ status: 200, json: { available: false, attention: false, checkedAt: new Date(now).toISOString(), current: { version: '0.308.0' }, latest: { version: '0.308.0' }, job: null } }));
      await page.route('**/api/risk/l205', route => route.fulfill({ status: 404, json: { code: 'not_found' } }));

      const seenRequestIds = [];
      let failOnce504 = true;
      await page.route('**/api/risk/kill-switch', async route => {
        const body = route.request().postDataJSON();
        seenRequestIds.push(body.requestId);
        if (failOnce504) {
          failOnce504 = false;
          return route.fulfill({ status: 504, json: { code: 'gateway_timeout', message: '上游超时' } });
        }
        return route.fulfill({
          status: 200,
          json: {
            id: 'ks-504-retry',
            requestId: body.requestId,
            sessionHash: 's',
            reason: body.reason ?? '',
            targetModules: null,
            status: 'completed',
            allConfirmedStopped: true,
            startedAt: now,
            finishedAt: now + 50,
            summary: { total: 1, paused: 1, cancelled: 0, idle: 0, failed: 0, unknown: 0 },
            modules: [{ module: 'oil-rules', label: '原油规则', enabled: true, status: 'paused', pausedCount: 1, cancelledCount: 0, durationMs: 20, message: '已暂停', error: null }],
            alertSent: true,
            persisted: true,
            persistError: null,
            replayed: true,
          },
        });
      });

      await page.goto(site.origin + '/#/overview');
      await page.locator('[data-overview-cockpit]').waitFor();
      await page.locator('[data-kill-switch-trigger="topbar"]').click();
      const dialog = page.locator('[data-kill-switch-dialog]');
      await dialog.locator('[data-ks-confirm-input]').fill('EMERGENCY-STOP');
      await dialog.locator('[data-ks-submit]').click();
      await dialog.getByText(/已保留原请求编号/).waitFor();
      await dialog.locator('[data-ks-submit]').click();
      await dialog.getByText(/全部目标模块已确认停止或处于空闲/).waitFor();
      assert.equal(seenRequestIds.length, 2);
      assert.equal(seenRequestIds[0], seenRequestIds[1], '504 超时重试必须沿用同一 requestId 实现幂等续查');
    }
  });

  test('总览驾驶舱切页返回零白屏：保留上一帧快照立刻渲染并后台刷新最新数据', async t => {
    const now = Date.UTC(2026, 11, 18, 15, 0, 0);
    let callCount = 0;
    const site = await serve(t, () => {
      const statusViews = homeViews('nonempty', now);
      return {
        views: { status: statusViews.status, dependencyHistory: statusViews.dependencyHistory, metricsHistory: statusViews.metricsHistory },
        moduleHttp: registerModuleHttp([cockpitHttp({
          lossBreaker: lossBreakerFixture(),
          overview: async () => {
            callCount += 1;
            const snap = buildCockpitOverview(now + callCount * 1000, {
              available: true, inProgress: false, lastEvent: null, recentEvents: [], storeError: null,
            });
            if (callCount >= 2) {
              // 人为延迟 350ms，验证切回 #/overview 时首帧先渲染保留缓存（$412,850）零白屏，随后无缝刷新为 $623,000
              await new Promise(resolve => setTimeout(resolve, 350));
              snap.asset.totalUsd = 623_000;
            }
            return snap;
          },
          killSwitch: async () => { throw new Error('unused'); },
          killSwitchHistory: () => ({ items: [], storeError: null }),
        })]),
      };
    });

    const page = await openPage(t, browser, site, viewport);
    await page.route('**/api/host', route => route.fulfill({
      status: 200,
      json: { generatedAt: now, cpu: { usagePercent: 18, cores: 8, loadAverage: [] }, memory: { totalBytes: 16 * 2 ** 30, availableBytes: 10 * 2 ** 30, usedBytes: 6 * 2 ** 30, usedPercent: 37.5, swap: null }, disks: [], uptimeSeconds: 1000, process: { rssBytes: 100, heapUsedBytes: 50, uptimeSeconds: 100, loopDelayMs: 1 }, connections: [] },
    }));
    await page.route('**/api/read-token', route => route.fulfill({ status: 200, json: { tokens: [], max: 5, error: null } }));
    await page.route('**/api/update', route => route.fulfill({ status: 200, json: { available: false, attention: false, checkedAt: new Date(now).toISOString(), current: { version: '0.319.1' }, latest: { version: '0.319.1' }, job: null } }));
    const consoleErrors = [];
    page.on('console', msg => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

    // 1. 首次进入 #/overview 完成渲染
    await page.goto(site.origin + '/#/overview');
    const cockpit = page.locator('[data-overview-cockpit]');
    await cockpit.waitFor();
    await cockpit.getByText('$412,850').waitFor();

    // 2. 切去 #/status，再立即切回 #/overview（使用 hash 切换模拟单页内导航）
    await page.evaluate(() => { window.location.hash = '#/status'; });
    await page.locator('[data-status-health]').waitFor();

    const returnStarted = Date.now();
    await page.evaluate(() => { window.location.hash = '#/overview'; });
    await cockpit.waitFor();
    const visibleMs = Date.now() - returnStarted;

    // 必须远早于 350ms 延迟响应到达前即展示保留缓存，无白屏与“正在加载总览驾驶舱”阻塞
    assert.ok(visibleMs < 250, `切回 #/overview 应首帧瞬时呈现缓存快照，实测 ${visibleMs}ms`);
    await cockpit.getByText('$412,850').waitFor();
    await cockpit.getByText(/正在同步最新快照/).waitFor();

    // 3. 后台刷新到达后无缝更新为最新总资产 $623,000
    await cockpit.getByText('$623,000').waitFor();
    await assertCleanLayout(page, 'desktop-1280:overview-instant-return');
    assert.deepEqual(consoleErrors, [], `零控制台报错：${consoleErrors.join('; ')}`);
  });

  test('断网/懒包失败下 KillSwitchDialog + StepUpModal 秒开与重试；CommandPalette 输入框内不劫持 Ctrl+K（#85 P1-4 / P2-4）', async t => {
    const now = Date.UTC(2026, 11, 19, 10, 0, 0);
    const site = await serve(t, () => {
      const statusViews = homeViews('nonempty', now);
      return {
        views: { status: statusViews.status, dependencyHistory: statusViews.dependencyHistory, metricsHistory: statusViews.metricsHistory },
        moduleHttp: registerModuleHttp([cockpitHttp({
          lossBreaker: lossBreakerFixture(),
          overview: async () => buildCockpitOverview(now, {
            available: true, inProgress: false, lastEvent: null, recentEvents: [], storeError: null,
          }),
          killSwitch: async () => { throw new Error('intercepted in test'); },
          killSwitchHistory: () => ({ items: [], storeError: null }),
        })]),
      };
    });

    const page = await openPage(t, browser, site, viewport);
    await page.route('**/api/host', route => route.fulfill({
      status: 200,
      json: { generatedAt: now, cpu: { usagePercent: 10, cores: 4, loadAverage: [] }, memory: { totalBytes: 8 * 2 ** 30, availableBytes: 4 * 2 ** 30, usedBytes: 4 * 2 ** 30, usedPercent: 50, swap: null }, disks: [], uptimeSeconds: 100, process: { rssBytes: 80, heapUsedBytes: 40, uptimeSeconds: 100, loopDelayMs: 1 }, connections: [] },
    }));
    await page.route('**/api/read-token', route => route.fulfill({ status: 200, json: { tokens: [], max: 5, error: null } }));
    await page.route('**/api/update', route => route.fulfill({ status: 200, json: { available: false, attention: false, checkedAt: new Date(now).toISOString(), current: { version: '0.319.1' }, latest: { version: '0.319.1' }, job: null } }));

    let ksAttempts = 0;
    let stepUpAccepted = false;
    await page.route('**/api/security/step-up', route => {
      stepUpAccepted = true;
      return route.fulfill({
        status: 200,
        json: { token: 'stepup-offline-ok', expiresAt: now + 300_000, ttlMs: 300_000, method: 'totp' },
      });
    });
    await page.route('**/api/risk/kill-switch', route => {
      ksAttempts += 1;
      const headers = route.request().headers();
      if (!headers['x-pa-stepup-token']) {
        return route.fulfill({
          status: 403,
          json: {
            code: 'step_up_required',
            message: '高危急停操作需要二次校验',
            category: 'kill_switch',
            methods: ['totp'],
          },
        });
      }
      const body = route.request().postDataJSON();
      return route.fulfill({
        status: 200,
        json: {
          id: 'ks-stepup-ok',
          requestId: body.requestId,
          sessionHash: 's',
          reason: body.reason ?? '',
          targetModules: null,
          status: 'completed',
          allConfirmedStopped: true,
          startedAt: now,
          finishedAt: now + 20,
          summary: { total: 1, paused: 1, cancelled: 0, idle: 0, failed: 0, unknown: 0 },
          modules: [{ module: 'oil-rules', label: '原油规则', enabled: true, status: 'paused', pausedCount: 1, cancelledCount: 0, durationMs: 10, message: '已暂停', error: null }],
          alertSent: true,
          persisted: true,
          persistError: null,
          replayed: false,
        },
      });
    });

    await page.goto(site.origin + '/#/overview');
    await page.locator('[data-overview-cockpit]').waitFor();

    // 1. 首屏完成后立即切断全部 /assets/* 分包请求，验证 KillSwitchDialog 与 StepUpModal 零懒加载依赖秒开
    const blockedAssets = [];
    await page.route('**/assets/*', route => {
      blockedAssets.push(route.request().url());
      return route.abort('failed');
    });

    // 2. CommandPalette（#85 P2-4）：打开 KillSwitchDialog 聚焦输入框时 Ctrl+K 不劫持
    await page.locator('[data-kill-switch-trigger="topbar"]').click();
    const ksDialog = page.locator('[data-kill-switch-dialog]');
    await ksDialog.waitFor();
    const ksInput = ksDialog.locator('[data-ks-confirm-input]');
    await ksInput.focus();
    await page.keyboard.press('Control+k');
    assert.equal(await page.locator('[data-command-palette]').evaluate(el => el.open), false, '聚焦输入框时关闭态 CommandPalette 不得劫持 Ctrl+K');

    // 3. 触发急停 -> 命中 403 step_up_required -> 静态打入主包的 StepUpModal 秒开，零 /assets/* 请求
    await ksInput.fill('EMERGENCY-STOP');
    await ksDialog.locator('[data-ks-submit]').click();
    const stepUpModal = page.locator('[data-stepup-modal]');
    await stepUpModal.waitFor({ state: 'visible' });
    assert.deepEqual(blockedAssets, [], `急停与 StepUpModal 须随主包静态加载，不得触发额外分包请求：${blockedAssets.join(', ')}`);

    // 4. 取消 2FA 不自锁，仍可再次发起并完成校验
    await stepUpModal.locator('[data-stepup-modal-cancel]').click();
    await stepUpModal.waitFor({ state: 'hidden' });
    await ksDialog.getByText(/已取消高危操作二次校验/).waitFor();
    assert.equal(await ksDialog.locator('[data-ks-submit]').isDisabled(), false, '取消二次校验后急停按钮须保持可重试');

    await ksDialog.locator('[data-ks-submit]').click();
    await stepUpModal.waitFor({ state: 'visible' });
    await stepUpModal.locator('[data-stepup-modal-input]').fill('123456');
    await stepUpModal.locator('[data-stepup-modal-submit]').click();
    await stepUpModal.waitFor({ state: 'hidden' });
    await ksDialog.getByText(/全部目标模块已确认停止或处于空闲/).waitFor();
    assert.equal(stepUpAccepted, true);
    assert.equal(ksAttempts, 3, '1 次 403+取消、1 次 403+校验、1 次携带令牌重放');
    assert.deepEqual(blockedAssets, [], '整个急停+二次校验闭环不得请求任何懒分包');
    await ksDialog.getByRole('button', { name: '关闭' }).first().click();

    // 5. 非编辑态 Ctrl+K 正常打开 CommandPalette 且补齐 ARIA combobox 属性，打开态再次 Ctrl+K 可关闭
    await page.locator('body').click({ position: { x: 10, y: 10 } });
    await page.keyboard.press('Control+k');
    const palette = page.locator('[data-command-palette]');
    assert.equal(await palette.evaluate(el => el.open), true, '非编辑态 Ctrl+K 应正常打开命令面板');
    const combo = palette.locator('input.cmd-input');
    assert.equal(await combo.getAttribute('role'), 'combobox');
    assert.equal(await combo.getAttribute('aria-expanded'), 'true');
    assert.equal(await combo.getAttribute('aria-autocomplete'), 'list');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Control+k');
    assert.equal(await palette.evaluate(el => el.open), false, '打开态即使聚焦搜索框，再次 Ctrl+K 仍可关闭');
    await assertCleanLayout(page, 'desktop-1280:offline-stepup-and-cmd-palette');
  });
});

for (const size of [viewport, mobile]) test(`换登录后只登记旧请求交接，不读取前次登录回执 · ${size.width}`, async t => {
  const site = await serve(t, () => ({ views: homeViews('nonempty', Date.now()) }));
  const page = await openPage(t, browser, site, size);
  await page.goto(site.origin + '/#/status');
  const key = 'tp:pending-trade:v1:/:options';
  const record = await page.evaluate(async key => {
    const login = (await fetch('/api/shell')).headers.get('x-pa-trade-session');
    const row = { sessionScope: login, operation: 'task-start', requestId: crypto.randomUUID() };
    sessionStorage.setItem(key, JSON.stringify([row]));
    return row;
  }, key);
  assert.match(record.sessionScope, /^[a-f0-9]{64}$/);
  await site.login(page.context());
  const writes = [], lookups = [];
  page.on('request', req => {
    if (req.url().includes('/api/trade-requests/v1/status?')) lookups.push(req.url());
    if (req.method() === 'POST') writes.push(new URL(req.url()).pathname);
  });
  await page.reload();
  const btn = page.getByRole('button', { name: '核对旧请求' });
  await btn.waitFor();
  assert.ok(!(await page.locator('body').innerText()).includes(record.requestId));
  await btn.click();
  await page.getByRole('button', { name: '已核实，登记交接' }).click();
  await btn.waitFor({ state: 'hidden' });
  assert.deepEqual(lookups, []);
  assert.deepEqual(writes.filter(path => path.includes('/jobs/') || path.includes('/trade-requests/')), ['/api/jobs/review-login']);
  assert.deepEqual(await page.evaluate(k => JSON.parse(sessionStorage.getItem(k)), key), [record]);
});

test('旧回执首项不可用时仍可选择其他项，错号登记不移除原记录', async t => {
  const site = await serve(t, () => ({
    views: homeViews('nonempty', Date.now()),
    tradeRequests: { options: { operations: ['task-start'], writePaths: [], read: () => ({ state: 'unknown' }) } },
  }));
  const page = await openPage(t, browser, site, mobile);
  await page.goto(site.origin + '/#/status');
  const original = await page.evaluate(() => {
    const save = (domain, operation) => {
      const requestId = crypto.randomUUID();
      sessionStorage.setItem('tp:pending-trade:v1:/:' + domain, JSON.stringify([{ requestId, operation }]));
      return requestId;
    };
    save('apyx', 'start');
    sessionStorage.setItem('trading-platform:dex-commands:v1', JSON.stringify([{ requestId: crypto.randomUUID(), operation: {} }]));
    sessionStorage.setItem('tp:pending-trade:v1:/:mev', '{');
    save('exdiv-arb', 'open');
    return save('options', 'task-start');
  });
  await page.reload();
  const btn = page.getByRole('button', { name: '核对旧请求' });
  await btn.click();
  await page.getByText(/原回执暂不可读/).waitFor();
  const chooser = page.getByRole('combobox', { name: '选择旧请求' });
  assert.equal(await chooser.locator('option').count(), 3);
  await chooser.selectOption('1');
  const ids = [];
  await page.route('**/api/jobs/review-login', route => {
    const body = route.request().postDataJSON();
    assert.equal(body.original, original);
    ids.push(body.requestId);
    return ids.length === 1 ? route.fulfill({ json: { recorded: true, requestId: 'wrong' } }) : route.continue();
  });
  for (const attempt of [1, 2]) {
    await btn.click();
    await page.getByText(new RegExp(original)).waitFor();
    await page.getByRole('button', { name: '已核实，登记交接' }).click();
    if (attempt === 1) await page.getByText(/交接登记未核实/).waitFor();
  }
  await page.getByText(/共 2 条/).waitFor();
  assert.equal(ids.length, 2);
  assert.equal(ids[1], ids[0]);
  assert.equal(await page.evaluate(() => sessionStorage.getItem('tp:pending-trade:v1:/:mev')), '{');
  await assertCleanLayout(page, 'mobile:legacy-trade-selection');
});

test('二次验证弹窗开启后换登录，旧页面不能为新登录签发交易模式', async t => {
  const site = await serve(t, () => ({ views: homeViews('nonempty', Date.now()) }));
  const page = await openPage(t, browser, site, viewport);
  await page.goto(site.origin + '/#/status');
  await page.evaluate(() => {
    sessionStorage.setItem('tp:pending-trade:v1:/:options',
      JSON.stringify([{ requestId: crypto.randomUUID(), operation: 'task-start', sessionScope: 'f'.repeat(64) }]));
  });
  // 弹窗提交前固定首屏登录，避免后台 shell 轮询先发现新登录并刷新页面。
  const shell = await page.context().request.get(site.origin + '/api/shell');
  const scope = shell.headers()['x-pa-trade-session'];
  assert.match(scope, /^[a-f0-9]{64}$/);
  const challenges = [];
  await page.route('**/api/shell', route => challenges.length ? route.continue() : route.fulfill({ response: shell }));
  let attempts = 0;
  await page.route('**/api/jobs/review-login', route => {
    attempts++;
    return route.fulfill({ status: 403, json: { code: 'step_up_required', scope: 'trade', methods: ['totp'] } });
  });
  await page.reload();
  await page.getByRole('button', { name: '核对旧请求' }).click();
  await page.getByRole('button', { name: '已核实，登记交接' }).click();
  const dialog = page.locator('[data-stepup-modal]');
  await dialog.locator('[data-stepup-modal-input]').fill('123456');
  assert.equal(await dialog.getByRole('checkbox').isChecked(), true);
  await site.login(page.context());
  // trade_session_changed 会立即刷新旧页面。在 HTTP 替身记录实际响应，避免依赖旧文档的 response 事件。
  site.server.on('request', (req, res) => {
    if (req.url !== '/api/security/step-up') return;
    res.once('finish', () => challenges.push({ method: req.method, scope: req.headers['x-pa-trade-session'], status: res.statusCode }));
  });
  await Promise.all([
    page.waitForEvent('framenavigated', frame => frame === page.mainFrame()),
    dialog.locator('[data-stepup-modal-submit]').click(),
  ]);
  await page.getByRole('button', { name: '核对旧请求' }).waitFor();
  await dialog.waitFor({ state: 'hidden' });
  assert.deepEqual(challenges, [{ method: 'POST', scope, status: 403 }]);
  assert.equal(attempts, 1);
});
