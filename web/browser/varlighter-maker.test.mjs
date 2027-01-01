// 预测型 Entropy ALO 挂单页（#/varlighter/maker & #/varlighter?tab=maker）真实无头 Chrome 浏览器验收（1280×800 与 390×844）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { localDexForward, openVarLighter, varLighterViews } from '../../src/dex/host.ts';
import { DEFAULT_MAKER_PAIR } from '../../src/varlighter/maker-types.ts';
import { json, launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(async () => { await browser?.close(); });

async function checkMakerLayout(page, label) {
  const metrics = await page.evaluate(() => {
    const overflow = Math.max(0, document.documentElement.scrollWidth - window.innerWidth);
    const root = document.querySelector('[aria-label="预测挂单全局控制与模拟盘参数"]');
    const styled = document.querySelectorAll('[style]').length;
    const imgs = document.querySelectorAll('img').length;
    return { overflow, hasRoot: Boolean(root), styled, imgs };
  });
  assert.equal(metrics.hasRoot, true, `${label}: 缺少预测挂单参数面板`);
  assert.equal(metrics.styled, 0, `${label}: 严禁在页面出现内联 style=`);
  assert.equal(metrics.imgs, 0, `${label}: 不应渲染 img 标签`);
  assert.equal(metrics.overflow, 0, `${label}: 出现横向溢出 ${metrics.overflow}px`);
}

describe('varlighter-maker', () => {
test('预测挂单 M1 页签：1280/390 零溢出零 CSP、双路由可达、M2 实盘锁定与 L202 会话停机交互', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-web-maker-'));
  const clock = 1_733_650_000_000;
  const holder = openVarLighter(
    dir,
    {
      fetchImpl: async url => {
        const u = String(url);
        if (u.includes('orderBookDetails')) {
          return Response.json({
            code: 200,
            order_book_details: [{
              symbol: 'NVDA', market_id: 110, market_type: 'perp', status: 'active',
              size_decimals: 1, price_decimals: 2, min_base_amount: '0.1', min_quote_amount: '10',
              taker_fee: '0.0000', maker_fee: '0.0000', mark_price: '182',
            }],
          });
        }
        if (u.includes('exchangeInfo')) {
          return Response.json({
            serverTime: clock,
            symbols: [{
              symbol: 'NVDAUSDT', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT',
              status: 'TRADING', contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY',
            }],
          });
        }
        if (u.includes('info')) {
          return Response.json([
            { universe: [{ name: 'io:NVDA', szDecimals: 2, maxLeverage: 10, growthMode: 'enabled' }], collateralToken: 0 },
            [{ markPx: '182', midPx: '182', oraclePx: '182', funding: '0', openInterest: '1000', dayNtlVlm: '10000' }],
          ]);
        }
        return Response.json({});
      },
      connect: () => { throw new Error('浏览器验收不连真实行情 WS'); },
    },
    () => {},
  );
  t.after(() => {
    holder.engine?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.ok(holder.engine, 'engine 须初始化成功');
  await holder.engine.refreshCatalog(new AbortController().signal, 'lighter');
  await holder.engine.refreshCatalog(new AbortController().signal, 'entropy');
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r));
  holder.engine.views.makerConfig({
    on: true,
    pairs: { 'lighter:NVDA|entropy:NVDA': { ...DEFAULT_MAKER_PAIR, enabled: true, notionalUsd: 300 } },
  });

  const forward = localDexForward(varLighterViews(holder), () => {});
  const site = await serve(t, () => ({ views: { varlighter: forward } }));

  for (const [label, size] of [['desktop-1280', viewport], ['mobile-390', mobile]]) {
    const page = await openPage(t, browser, site, size);
    await page.route('**/*', route => new URL(route.request().url()).origin === site.origin ? route.continue() : route.abort());

    // 1. #/varlighter?tab=maker 路由与核心模块渲染
    await page.goto(`${site.origin}/#/varlighter?tab=maker`);
    await page.getByText('路线 B · M1 观察模式模拟盘').first().waitFor();
    await page.getByText('全局策略、模式门禁与高保真模拟盘参数').first().waitFor();
    const liveBtn = page.getByRole('button', { name: '实盘模式（M2 开放）' });
    assert.equal(await liveBtn.isDisabled(), true, `${label}: M1 阶段实盘模式按钮须禁用`);
    await checkMakerLayout(page, `${label}:tab-query`);
    const search = page.getByLabel('过滤配对候选');
    const venue = page.getByLabel('按慢腿场所筛选');
    await venue.selectOption({ index: 1 });
    const selected = await venue.inputValue();
    await search.fill('NVDA');
    await page.reload();
    assert.equal(await search.inputValue(), 'NVDA');
    assert.equal(await venue.inputValue(), selected);
    if (process.env.TP_FILTER_SHOTS) await page.screenshot({ path: process.env.TP_FILTER_SHOTS + '/maker-' + size.width + '.png', caret: 'initial' });
    await venue.selectOption('');
    await search.clear();

    // 2. #/varlighter/maker 路径别名同样直达同一页签并支持桌面端遥测窗口切换与参数保存
    await page.goto(`${site.origin}/#/varlighter/maker`);
    await page.getByText('挂单寿命、毒流逃逸、Markout 遥测与模拟盘成交流水').first().waitFor();
    await page.getByRole('heading', { name: /近期挂单审计/ }).waitFor();
    await checkMakerLayout(page, `${label}:route-alias`);

    const archived = 'lighter:NVDA|entropy:NVDA', legacy = 'rh:NVDA|entropy:NVDA';
    const reviews = [];
    await page.route('**/api/varlighter/maker', route => json(route, {
      ...holder.engine.views.maker({ touch: false }),
      liveStatus: { available: false, privateStreamsConnected: 0, slowVenuesReady: [], hedgeVenuesReady: [],
        pendingReconcilePairs: [], adlIncidents: [], attentionPairs: reviews.length ? [legacy] : [archived, legacy],
        archiveHandoffs: [{ pairKey: legacy, reason: '旧归档缺双腿原账户和分片证明', at: reviews.length > 1 ? clock : null }] },
    }));
    await page.route('**/api/varlighter/commands/v1/maker-clear-attention', route => {
      const { requestId, input } = route.request().postDataJSON();
      reviews.push(input);
      return json(route, { version: 1, domain: 'dex', operation: 'maker-clear-attention', requestId,
        state: 'accepted', receipt: { reference: { kind: 'maker-runtime', id: requestId }, acceptedAt: clock },
        result: { state: 'available', value: { ok: true } } });
    });
    await page.reload();
    await page.getByRole('button', { name: `核对后解除 ${archived} 锁定` }).click();
    await page.getByRole('button', { name: '已核对，解除锁定' }).click();
    await page.getByText(`已解除 ${archived} 实盘人工确认锁定`).first().waitFor();
    assert.equal(await page.getByRole('button', { name: /核对后解除/ }).count(), 0);
    await page.getByRole('button', { name: '登记人工接管' }).click();
    await page.getByRole('button', { name: '登记接管', exact: true }).click();
    await page.getByText('已登记人工接管，继续隔离').waitFor();
    assert.deepEqual(reviews, [{ pairKey: archived }, { handoffPairKey: legacy, confirm: true }]);
    await checkMakerLayout(page, `${label}:handoff`);
    await page.unroute('**/api/varlighter/maker');
    await page.unroute('**/api/varlighter/commands/v1/maker-clear-attention');
    await page.reload();
    await page.getByRole('heading', { name: /近期挂单审计/ }).waitFor();

    const telemetry = page.getByRole('region', { name: '预测挂单全链路遥测与平仓流水' });
    const pair = 'lighter:NVDA|entropy:NVDA';
    await telemetry.getByRole('tab', { name: '1 小时' }).click();
    await telemetry.getByLabel('按配对筛选遥测').selectOption(pair);
    await telemetry.getByRole('heading', { name: /近期挂单审计/ }).waitFor();
    const source = '**/api/varlighter/maker/telemetry?*';
    let request;
    await page.route(source, route => {
      request = new URL(route.request().url()).searchParams;
      return route.fulfill({ status: 500, json: { message: '模拟遥测超时' } });
    });
    await page.reload();
    await telemetry.getByText(/模拟遥测超时/).waitFor();
    assert.equal(request.get('symbol'), pair);
    assert.equal(request.get('hours'), '1');
    assert.equal(await telemetry.locator('table').count(), 0, '不能用主视图的全量订单或成交代替指定配对');
    const metrics = page.getByRole('region', { name: '预测挂单核心指标' }).locator('.vl-metric > strong');
    assert.deepEqual((await metrics.allTextContents()).slice(-3), ['—', '—', '—']);
    await checkMakerLayout(page, `${label}:telemetry-failure`);
    await page.unroute(source);
    await page.route(source, async route => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.fulfill({ json: { ...await response.json(), symbol: null } });
    }, { times: 1 });
    await telemetry.getByRole('button', { name: '重试遥测' }).click();
    await telemetry.getByText(/时间窗与当前选择不符/).waitFor();
    assert.equal(await telemetry.locator('table').count(), 0);
    await telemetry.getByRole('button', { name: '重试遥测' }).click();
    await telemetry.getByRole('heading', { name: /近期挂单审计/ }).waitFor();

    if (label === 'desktop-1280') {
      const saveAllBtn = page.getByRole('button', { name: '保存全部配置' });
      assert.equal(await saveAllBtn.isDisabled(), true);
      assert.equal(await saveAllBtn.getAttribute('title'), '当前配置尚无未保存的修改');
      const makerTableCheck = await page.evaluate(() => {
        const tables = [...document.querySelectorAll('.vl-table table')];
        return {
          tableCount: tables.length,
          tablesMissingNum: tables.filter(tbl => tbl.querySelectorAll('th.num').length === 0).length,
          nonRightNumTh: [...document.querySelectorAll('.vl-table th.num')].filter(th => getComputedStyle(th).textAlign !== 'right').length,
        };
      });
      assert.equal(makerTableCheck.tableCount, 5, '预测挂单页 5 张表均应存在');
      assert.equal(makerTableCheck.tablesMissingNum, 0, '预测挂单页全部 5 张表均须包含 .num 数值列');
      assert.equal(makerTableCheck.nonRightNumTh, 0, '预测挂单页全部 th.num 须右对齐');

      assert.equal(await page.getByLabel('按配对筛选遥测').inputValue(), 'lighter:NVDA|entropy:NVDA');

      // 切换严格度为 optimistic 并开启 NVDA 自适应参数，点击「保存全部配置」-> 校验后端生效且页面零溢出
      await page.getByLabel('模拟盘严格度').selectOption('optimistic');
      await page.getByLabel('lighter:NVDA|entropy:NVDA 自适应参数').check();
      await page.getByLabel('自适应参数实时诊断').waitFor();
      await page.getByRole('button', { name: '保存全部配置' }).click();
      await page.getByText('已保存预测挂单配置').first().waitFor();
      assert.equal(holder.engine.views.maker({ touch: false }).config.paper.strictness, 'optimistic');
      assert.equal(holder.engine.views.maker({ touch: false }).config.pairs['lighter:NVDA|entropy:NVDA']?.adaptive, true);
      await checkMakerLayout(page, `${label}:adaptive-saved`);

      // P1-3 / L202 验证：打开停机确认弹框期间若后端 sessionId 已轮转，点击确认后客户端拦截且不关停新会话
      const oldSession = holder.engine.views.maker({ touch: false }).sessionId;
      await page.getByRole('button', { name: '立即停机撤单' }).click();
      await page.getByText(`将核对当前会话 ${oldSession}`).first().waitFor();

      // 模拟另一标签页先停旧启新（刷新 sessionId）
      holder.engine.views.makerStop({ sessionId: oldSession, mode: 'observe' });
      holder.engine.views.makerConfig({ on: true });
      const newSession = holder.engine.views.maker({ touch: false }).sessionId;
      assert.notEqual(newSession, oldSession);

      // 等待一次后台 2s 轮询刷新到新 sessionId，再点击旧弹框的「确认停机撤单」，校验警告且新会话仍保持开启
      await page.getByText(newSession).first().waitFor();
      await page.getByRole('button', { name: '确认停机撤单' }).click();
      await page.getByText('当前运行会话或模式在确认期间已变更').first().waitFor();
      assert.equal(holder.engine.views.maker({ touch: false }).config.on, true, '新会话绝不能被过期停机弹框关停');
      await page.getByRole('button', { name: '关闭对话框' }).click();

      // #89 P1-1 验证：表单取消勾选「启用策略总开关」并点「保存全部配置」时，自动携带当前 sessionId 走二次确认停机而不被 409 拒绝
      const masterSwitch = page.getByLabel('启用策略总开关');
      assert.equal(await masterSwitch.isChecked(), true);
      await masterSwitch.uncheck();
      const saveReqPromise = page.waitForRequest(r => r.url().includes('maker-config') && r.method() === 'POST');
      await page.getByRole('button', { name: '保存全部配置' }).click();
      await page.getByText(`将核对当前会话 ${newSession}`).first().waitFor();
      await page.getByRole('button', { name: '确认保存并停机' }).click();
      const saveReq = await saveReqPromise;
      const saveBody = JSON.parse(saveReq.postData() ?? '{}');
      assert.equal(saveBody.input?.on, false);
      assert.equal(saveBody.input?.sessionId, newSession, '表单停机必须附带当前 sessionId 与后端 assertConfigStopSession 对齐');
      await page.getByText('已验证会话停机并保存预测挂单配置').first().waitFor();
      assert.equal(holder.engine.views.maker({ touch: false }).config.on, false, '表单停机后后端总开关应为 false');
      const stopBtn = page.getByRole('button', { name: '立即停机撤单' });
      assert.equal(await stopBtn.isDisabled(), true);
      assert.equal(await stopBtn.getAttribute('title'), '策略总开关当前已关闭，无需停机撤单');
      await checkMakerLayout(page, `${label}:form-stop-ok`);

      // 验证 #/varlighter/settings 低频录制白名单默认折叠与禁用保存按钮 title
      await page.goto(`${site.origin}/#/varlighter/settings`);
      await page.getByRole('heading', { name: '基线与成本参数' }).waitFor();
      const globalSaveBtn = page.getByRole('region', { name: '基线与成本参数' }).getByRole('button', { name: '保存' });
      assert.equal(await globalSaveBtn.isDisabled(), true);
      assert.equal(await globalSaveBtn.getAttribute('title'), '基线与成本参数尚无未保存的修改');
      const recordWhitelistDetails = page.locator('details.vl-help').filter({ hasText: '录制币种白名单明细' });
      if (await recordWhitelistDetails.count() > 0) {
        assert.equal(await recordWhitelistDetails.evaluate(el => el.open), false, '录制币种白名单明细默认收起');
      }
    }
  }
});
});
