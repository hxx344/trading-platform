import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ContractError } from '../../src/contracts.ts';
import { openAlertFallback } from '../../src/service/alert-fallback.ts';
import { openAlertPolicy } from '../../src/service/alert-policy.ts';
import { ALERT_GROUPS, openAlertSettings } from '../../src/service/feishu-alerts.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

const PUBLIC_DNS = async () => [{ address: '149.154.167.220', family: 4 }];
const SAMPLE_TG_TOKEN = '123456789:AABBCCDDEEFFGGHHIIJJKKLLMMNNOOPP987';
const SAMPLE_TG_CHAT = '-1001987654321';
const SAMPLE_WH_URL = 'https://hooks.slack.com/services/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8';

for (const size of [viewport, mobile]) test('飞书告警与值班治理页：1280/390 无溢出无内联样式，走通静默窗、Ack、备用通道与新模块开关 ' + size.width, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-browser-feishu-alerts-'));
  const file = join(dir, 'notify.sqlite');
  const allGroups = new Set(Object.keys(ALERT_GROUPS));
  const settings = openAlertSettings(file, { robot: true, groups: () => allGroups, log: () => {} });
  const policy = openAlertPolicy(file, { log: () => {} });
  const fallback = openAlertFallback(dir, {
    lookupHost: PUBLIC_DNS,
    log: () => {},
    fetchImpl: async () => Response.json({ ok: true }),
  });
  const now = Date.UTC(2026, 11, 18, 10, 0, 0);
  policy.recordAlert({
    at: now - 120_000,
    severity: 'P0',
    category: 'apyx-fault',
    title: 'Apyx 脱锚执行自动恢复已阻止',
    text: '【Apyx 脱锚执行自动恢复已阻止】热钱包指纹不一致，请人工核对后再启动',
    status: 'queued',
    fallbackDelivered: true,
    ackRequired: true,
  });
  policy.recordAlert({
    at: now - 60_000,
    severity: 'P1',
    category: 'funding-arb-fault',
    title: '自选资费提醒 · ETH',
    text: '【自选资费提醒 · ETH】Binance/Bybit 资金费率反转，请评估换腿或平仓',
    status: 'queued',
    ackRequired: true,
  });

  t.after(() => {
    fallback.close();
    policy.close();
    settings.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let failConsole = false;
  const site = await serve(t, () => ({
    views: {
      feishuAlerts: {
        view: () => settings.view(),
        save: body => settings.save(body),
        console: () => {
          if (failConsole) throw new ContractError(503, 'console_unavailable', '模拟值班控制台暂不可用');
          const u = policy.listUnacked({ limit: 50 });
          return {
            policy: policy.view(),
            unacked: u.items,
            unackedCounts: u.counts,
            recentHistory: policy.listRecentHistory(30),
            fallback: fallback.view(),
          };
        },
        policyView: () => policy.view(),
        savePolicy: body => policy.save(body),
        unacked: q => policy.listUnacked(q),
        ack: (body, sid) => policy.ack(body, sid),
        fallbackView: () => fallback.view(),
        saveFallback: body => fallback.save(body),
        testFallback: (body, signal) => fallback.test(body, signal),
        removeFallback: body => fallback.remove(body),
      },
    },
  }));

  const page = await openPage(t, browser, site, size);
  const consoleErrors = [];
  const alertApiFailures = [];
  page.on('console', msg => {
    if (msg.type() === 'error' && !msg.text().includes('status of 404')) consoleErrors.push(msg.text());
  });
  page.on('response', res => {
    if (new URL(res.url()).pathname.startsWith('/api/feishu-alerts') && res.status() >= 400) {
      alertApiFailures.push(`${res.status()} ${res.url()}`);
    }
  });

  await page.goto(site.origin + '/#/feishu-alerts');
  const root = page.locator('[data-feishu-alerts]');
  await root.locator('[data-feishu-unacked]').waitFor();

  // 1) 验证新补齐的 6 个模块分组均渲染
  for (const groupId of ['crossex', 'cap-yt', 'funding-arb', 'token-regime', 'fundingbook', 'crowdsec']) {
    await root.locator(`[data-feishu-alert-group="${groupId}"]`).waitFor();
  }

  // 2) 配置备用通道（Telegram + Webhook）：保存后输入清空、仅显示脱敏指纹、DOM 中绝不出现原密钥
  await root.locator('#fallback-tg-token').fill(SAMPLE_TG_TOKEN);
  await root.locator('#fallback-tg-chat').fill(SAMPLE_TG_CHAT);
  await root.locator('[data-fallback-tg-save]').click();
  await root.locator('[data-feishu-fallback-message]').getByText(/已保存 Telegram/).waitFor();
  assert.equal(await root.locator('#fallback-tg-token').inputValue(), '');
  await root.locator('[data-fallback-telegram]').getByText('****P987').waitFor();

  await root.locator('#fallback-wh-url').fill(SAMPLE_WH_URL);
  await root.locator('[data-fallback-wh-save]').click();
  await root.locator('[data-feishu-fallback-message]').getByText(/已保存 HTTPS Webhook/).waitFor();
  assert.equal(await root.locator('#fallback-wh-url').inputValue(), '');
  await root.locator('[data-fallback-webhook]').getByText('https://hooks.slack.com/…').waitFor();

  const domText = await root.innerText();
  assert.ok(!domText.includes(SAMPLE_TG_TOKEN), '页面不得回显 Telegram Bot Token');
  assert.ok(!domText.includes('SecretBrowserPathToken888'), '页面不得回显 Webhook 完整路径密钥');

  // 3) 开启临时静默 30 分钟（可在截图里清晰呈现静默横幅 + 待确认告警 + 脱敏备用通道）
  await root.locator('[data-quiet-preset="30"]').click();
  await root.locator('[data-feishu-policy-message]').getByText(/已开启临时维护静默 30 分钟/).waitFor();
  await root.getByText(/维护静默窗生效中/).waitFor();

  // 4) 1280 宽度与 390 宽度零横向溢出 & 零内联 style= 属性
  const layoutCheck = await page.evaluate(() => ({
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    inlineStyles: document.querySelectorAll('[data-feishu-alerts] [style]').length,
  }));
  assert.equal(layoutCheck.overflow, 0, `${size.width} 宽度存在横向溢出: ${layoutCheck.overflow}`);
  assert.equal(layoutCheck.inlineStyles, 0, `${size.width} 宽度不允许内联 style=`);

  if (size.width === 1280 && process.env.TP_FEISHU_ALERTS_SHOT) {
    // 调整为 1280x1180 视口以便在单张全窗截图中完整呈现顶部状态栏、静默横幅、待确认 Ack 列表、策略区与脱敏备用通道（无 fixed 顶底栏错位）
    await page.setViewportSize({ width: 1280, height: 1180 });
    await page.evaluate(() => {
      const scroller = document.querySelector('.terminal-main, main') ?? document.scrollingElement;
      if (scroller) scroller.scrollTop = 0;
    });
    await page.screenshot({ path: process.env.TP_FEISHU_ALERTS_SHOT, fullPage: false });
    await page.setViewportSize(size);
  }

  // 5) 确认（Ack）第一条待确认告警并核对计数递减
  await root.locator('#feishu-ack-note').fill('已核对钱包状态');
  await root.locator('[data-ack-btn]').first().click();
  await root.locator('[data-feishu-alert-message]').getByText('已确认 1 条告警').waitFor();
  await root.locator('[data-feishu-unacked]').getByText('未确认 1 条').waitFor();

  // 6) 解除临时静默
  await root.locator('[data-quiet-preset="0"]').click();
  await root.locator('[data-feishu-policy-message]').getByText(/已立即解除临时维护静默窗/).waitFor();

  // 7) 开关一个非关键新模块类别（crossex-progress）
  await root.locator('#feishu-alert-crossex-progress').click();
  await root.locator('[data-feishu-alert-message]').getByText(/已关闭「CrossEx 跨所全仓 · CrossEx 建仓与平仓进度」/).waitFor();

  // 8) 发送备用通道测试
  await root.locator('[data-fallback-tg-test]').click();
  await root.locator('[data-feishu-fallback-message]').getByText(/Telegram 测试消息发送成功/).waitFor();

  assert.deepEqual(alertApiFailures, [], '飞书告警相关接口零失败');
  assert.deepEqual(consoleErrors, [], '零控制台报错');

  // 9) P2-4 回归：控制台刷新失败（503，而开关 /api/feishu-alerts 仍正常）后显示 stale 提示，并禁用所有策略/Ack/备用通道写按钮
  failConsole = true;
  // 紧跟步骤 8 的 10 秒冷却触发 429 并带动 consoleRes.refresh() 立刻重读 /api/feishu-alerts/console -> 503
  await root.locator('[data-fallback-tg-test]').click();
  await root.locator('[data-feishu-console-stale]').waitFor();
  assert.equal(await root.locator('[data-quiet-preset="30"]').isDisabled(), true, 'consoleStale 时静默预设按钮须禁用');
  assert.equal(await root.locator('[data-fallback-tg-save]').isDisabled(), true, 'consoleStale 时备用通道保存按钮须禁用');
  assert.equal(await root.locator('[data-ack-btn]').first().isDisabled(), true, 'consoleStale 时 Ack 按钮须禁用');
});
