// 安全加固（2FA 设置、高危二次校验、全局 Step-Up 弹窗桥接、密钥轮换提醒）与不可篡改操作审计页双视口浏览器验收（1280 & 390）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { hashPassword, parsePasswordHash } from '../../src/login-password.ts';
import { registerModuleHttp } from '../../src/module-routes.ts';
import { cockpitHttp } from '../../src/service/cockpit-http.ts';
import { createKillSwitchController } from '../../src/service/kill-switch.ts';
import { createSecurityRuntime } from '../../src/service/security-wiring.ts';
import { generateTotp } from '../../src/security/totp.ts';
import { TOTP_FILE } from '../../src/security/types.ts';
import { cxDismiss, cxTask, cxView, tradingSite } from './crossex-fixture.mjs';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

const PASSWORD = 'browser-sec-audit-pass-99';
const PASSWORD_HASH = parsePasswordHash(await hashPassword(PASSWORD));

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

for (const size of [viewport, mobile]) {
  test(`CrossEx 从调杠杆到交易、暂停和修改策略只验证一次，支持刷新延续与顶栏锁定 ${size.width}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-trading-setup-'));
    const runtime = createSecurityRuntime({ dir, password: PASSWORD_HASH, log() {} });
    t.after(() => {
      runtime.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    runtime.stepUp.setRequireWithout2fa(true);
    const { site, service, changes, orders } = await tradingSite(t, undefined, runtime.bridge);
    await service.command('setup', {
      confirm: true, requestId: 'setup', bindingVersion: (await service.state('BINANCE')).bindingVersion,
      credentials: { key: 'fixture-key', secret: 'fixture-secret' },
    }, 'fixture');
    const page = await openPage(t, browser, site, size);
    const click = name => page.getByRole('button', { name, exact: true }).click();
    const modal = page.locator('[data-stepup-modal]');
    const mode = modal.locator('[data-trading-mode]');
    const topbarActive = page.locator('[data-topbar-trading-mode="active"]');
    const topbarLock = page.locator('[data-topbar-trading-lock]');
    const writes = [];
    let verifications = 0;
    page.on('request', request => {
      const path = new URL(request.url()).pathname;
      if (path === '/api/security/step-up') verifications++;
      if (path.startsWith('/api/trade-requests/v1/write/crossex/')) {
        const body = request.postDataJSON();
        writes.push({ op: body.action ?? path.split('/').at(-1), id: body.requestId, token: request.headers()['x-pa-stepup-token'] });
      }
    });
    await page.goto(site.origin + '/#/crossex');
    await click('设置');
    await page.getByText('Gate CrossEx · UID 31415').waitFor();
    await page.getByLabel('调整实盘杠杆').selectOption('GATE');
    await page.getByLabel('目标倍数').fill('21');
    await click('修改杠杆');
    await click('确认修改杠杆');
    await modal.waitFor();
    assert.equal(await modal.locator('[data-trading-setup]').count(), 0, '旧组合复选框已合并移除');
    assert.equal(await mode.isChecked(), true, '支持交易模式的操作应默认勾选 24 小时交易模式');
    await modal.getByText(/覆盖日常交易、调杠杆和改策略参数/).waitFor();
    assert.equal(await modal.evaluate(el => el.scrollWidth > el.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth), false);
    if (process.env.TP_STEPUP_SHOT_DIR) {
      await page.screenshot({ path: join(process.env.TP_STEPUP_SHOT_DIR, 'setup-' + size.width + '.png') });
    }
    assert.deepEqual(changes, []);
    await modal.locator('[data-stepup-modal-input]').fill(PASSWORD);
    await click('验证并继续');
    await topbarActive.waitFor();
    assert.equal(await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      inlineStyles: document.querySelectorAll('[data-topbar-trading-mode] [style], [data-topbar-trading-mode][style]').length,
    })).then(r => r.overflow === 0 && r.inlineStyles === 0), true, `顶栏交易模式胶囊 ${size.width} 不应溢出或含内联样式`);
    await click('设置');
    await page.getByText(/Gate · 21×/).waitFor();
    assert.deepEqual(changes, [['GATE', '21']]);
    await cxDismiss(page);
    await cxView(page, '委托');
    await click('预览实盘开仓');
    await click('确认实盘计划');
    await click('确认发送实盘委托');
    await cxTask(page);
    await click('暂停');
    await click('确认暂停');
    await page.locator('.cx-progress').getByRole('button', { name: '修改参数' }).click();
    const editor = page.getByRole('form', { name: '修改暂停任务' });
    await editor.getByLabel('批次间隔').fill('8');
    await click('保存参数');
    await click('确认保存');
    await page.locator('.cx-progress').getByText(/任务参数已保存/).first().waitFor();
    assert.equal(service.readonlyState().job.status, 'paused');
    assert.equal(orders.length, 0);
    assert.equal(verifications, 1);
    assert.equal(await modal.count(), 0);
    assert.deepEqual(writes.map(w => w.op), ['leverage', 'leverage', 'start', 'pause', 'edit-plan']);
    assert.ok(writes[0].id && writes[0].id === writes[1].id);
    assert.ok(writes.every(w => w.token === undefined), '交易模式通过 HttpOnly Cookie 授权，不附带内存令牌');
    assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, document.cookie]).includes('tps_')), false);

    // 刷新页面后交易模式依然生效：顶栏保持开启，改策略无需重复弹窗
    await page.reload();
    await topbarActive.waitFor();
    await cxTask(page);
    await page.locator('.cx-progress').getByRole('button', { name: '修改参数' }).click();
    await editor.getByLabel('批次间隔').fill('9');
    await click('保存参数');
    await click('确认保存');
    await page.locator('.cx-progress').getByText(/任务参数已保存/).first().waitFor();
    assert.equal(verifications, 1);
    assert.equal(service.readonlyState().job.plan.intervalSec, 9);

    // 顶栏一键锁定遇服务端 500 故障时弹出明确告警（绝不静默吞错），重试后正常清除 Cookie 与交易模式
    await page.route('**/api/security/trading-mode/exit', route => route.fulfill({
      status: 500,
      json: { code: 'exit_failed', message: '模拟锁定接口故障，请重试' },
    }), { times: 1 });
    await topbarLock.click();
    const lockAlert = page.getByRole('dialog', { name: '锁定交易模式失败' });
    await lockAlert.waitFor();
    await lockAlert.getByText('模拟锁定接口故障，请重试').waitFor();
    await lockAlert.getByRole('button', { name: '知道了', exact: true }).click();
    await lockAlert.waitFor({ state: 'hidden' });
    await topbarActive.waitFor();

    await topbarLock.click();
    await topbarActive.waitFor({ state: 'hidden' });
    assert.equal((await page.context().cookies()).some(c => c.name.endsWith('_trade')), false);
    await page.locator('.cx-progress').getByRole('button', { name: '修改参数' }).click();
    await editor.getByLabel('批次间隔').fill('11');
    await click('保存参数');
    await click('确认保存');
    await modal.getByText('修改策略参数', { exact: true }).waitFor();
    assert.equal(await mode.isChecked(), true);
    await modal.locator('[data-stepup-modal-cancel]').click();
    await modal.waitFor({ state: 'hidden' });
    assert.equal(verifications, 1);
    assert.equal(service.readonlyState().job.plan.intervalSec, 9);
  });

  test(`系统更新单独验证、取消、刷新后复用与到期 ${size.width}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-update-auth-'));
    let at = Date.now();
    const runtime = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => at, log() {} });
    t.after(() => {
      runtime.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    runtime.stepUp.setRequireWithout2fa(true);
    const applied = [];
    const status = () => ({
      current: { version: 'v1.0.0', packaged: true }, enabled: true, checking: false, available: true,
      latest: { version: 'v1.1.0' }, job: null, pending: null,
    });
    const site = await serve(t, () => ({
      password: PASSWORD_HASH, security: runtime.bridge,
      views: { update: { status, check: async () => status(), apply(body) { applied.push(body); return status(); } } },
    }));
    const page = await openPage(t, browser, site, size);
    await page.goto(site.origin + '/#/settings');
    const dialog = page.locator('.update-dialog');
    const modal = page.locator('[data-stepup-modal]');
    const confirm = dialog.getByRole('button', { name: '确认更新到 v1.1.0' });
    const review = async () => {
      if (size === mobile) await page.locator('.mobile-menu').click();
      await page.locator('.update-nav').click();
      await dialog.getByRole('button', { name: '查看更新' }).click();
      await dialog.getByRole('heading', { name: '系统版本更新与服务重启' }).waitFor();
    };
    await review();
    await confirm.click();
    await modal.getByText('系统版本更新与服务重启', { exact: true }).waitFor();
    await modal.getByText(/有效 24 小时/).waitFor();
    assert.doesNotMatch(await modal.innerText(), /钱包|5 分钟|交易模式/);
    assert.equal(await modal.evaluate(el => el.scrollWidth > el.clientWidth + 1 || document.documentElement.scrollWidth > innerWidth), false);
    if (process.env.TP_STEPUP_SHOT_DIR) {
      await page.screenshot({ path: join(process.env.TP_STEPUP_SHOT_DIR, 'update-' + size.width + '.png') });
    }
    await modal.locator('[data-stepup-modal-cancel]').click();
    await dialog.getByText(/已取消高危操作二次校验/).waitFor();
    assert.deepEqual(applied, []);
    await confirm.click();
    await modal.locator('[data-stepup-modal-input]').fill(PASSWORD);
    await modal.locator('[data-stepup-modal-submit]').click();
    await dialog.getByRole('button', { name: '查看更新' }).waitFor();
    assert.deepEqual(applied, [{ from: 'v1.0.0', version: 'v1.1.0' }]);
    at += 86_400_000 - 1;
    await page.reload();
    await review();
    await confirm.click();
    await dialog.getByRole('button', { name: '查看更新' }).waitFor();
    assert.deepEqual(applied, [{ from: 'v1.0.0', version: 'v1.1.0' }, { from: 'v1.0.0', version: 'v1.1.0' }]);
    at++;
    await dialog.getByRole('button', { name: '查看更新' }).click();
    await confirm.click();
    await modal.waitFor();
    assert.equal(applied.length, 2);
  });

  test(`安全加固 2FA 设置、密钥轮换与操作审计流水双视口验收 ${size.width}`, async t => {
    const now = Date.now();
    const DAY = 86_400_000;
    const secDir = mkdtempSync(join(tmpdir(), 'tp-sec-browser-'));
    const runtime = createSecurityRuntime({
      dir: secDir,
      password: PASSWORD_HASH,
      now: () => Date.now(),
      extraDiscoveredKeys: () => [
        { id: 'demo:binance', kind: 'api_key', label: '双腿/原油 BINANCE API Key（尾号 9a7b）', source: 'secrets.json', createdAt: now - 102 * DAY },
        { id: 'demo:apyx-wallet', kind: 'hot_wallet', label: 'Apyx CoW 执行热钱包', source: 'apyx-wallet.json', createdAt: now - 45 * DAY },
        { id: 'demo:bybit-options', kind: 'api_key', label: '期权 Bybit API Key（尾号 3e1c）', source: 'secrets.json', createdAt: now - 82 * DAY },
      ],
      log() {},
    });
    t.after(() => {
      runtime.close();
      rmSync(secDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    // Seed realistic audit trail entries for desktop & mobile visual verification.
    runtime.audit.append({
      ts: now - 180_000,
      sessionId: 'seed-session-1',
      ip: '100.64.0.12',
      method: 'POST',
      path: '/login',
      action: 'auth.login_success',
      target: 'login',
      summary: '页面密码 + TOTP 登录成功',
      outcome: 'ok',
      statusCode: 303,
    });
    runtime.audit.append({
      ts: now - 90_000,
      sessionId: 'seed-session-1',
      ip: '100.64.0.12',
      method: 'POST',
      path: '/api/feishu-alerts/fallback',
      action: 'alert.fallback_save',
      target: 'feishu-alerts/fallback',
      summary: 'POST /api/feishu-alerts/fallback (403 step_up_required)',
      outcome: 'denied',
      statusCode: 403,
    });
    const site = await serve(t, () => ({ password: PASSWORD_HASH, security: runtime.bridge }));

    const page = await openPage(t, browser, site, size);

    // 1. Settings page: SecuritySettingsPanel (2FA setup + recovery codes + step-up + key rotation).
    await page.goto(site.origin + '/#/settings');
    const secPanel = page.locator('[data-security-panel]');
    await secPanel.waitFor();
    await secPanel.locator('[data-totp-badge]').getByText('未开启').waitFor();
    await secPanel.locator('[data-rotation-overdue]').waitFor();

    // Check zero inline style= and zero horizontal page overflow on settings page.
    const settingsLayout = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      inlineStyles: document.querySelectorAll('[data-security-panel] [style]').length,
    }));
    assert.equal(settingsLayout.overflow, 0, `设置页 ${size.width} 不应横向溢出`);
    assert.equal(settingsLayout.inlineStyles, 0, '安全加固面板不允许内联 style=');

    // Start 2FA enrollment, read Base32 secret, compute real TOTP code, and confirm.
    await secPanel.locator('[data-totp-start]').click();
    await secPanel.locator('[data-totp-setup]').waitFor();
    const secretBase32 = (await secPanel.locator('[data-totp-secret]').textContent())?.trim() ?? '';
    assert.ok(secretBase32.length >= 16);
    const totpCode = generateTotp(secretBase32, Date.now());
    await secPanel.locator('[data-totp-confirm-input]').fill(totpCode);
    await secPanel.locator('[data-totp-confirm-submit]').click();
    await secPanel.locator('[data-recovery-codes]').waitFor();
    await secPanel.locator('[data-totp-badge]').getByText('已开启').waitFor();
    assert.equal(await secPanel.locator('[data-recovery-codes] .sec-recovery-item').count(), 8);

    // Issue step-up token with login password so high-risk countdown displays and password preference is remembered.
    await secPanel.locator('#sec-stepup-mode').selectOption('password');
    await secPanel.locator('[data-stepup-input]').fill(PASSWORD);
    await secPanel.locator('[data-stepup-submit]').click();
    await secPanel.getByText(/本会话二次校验有效/).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('tp:stepup-method:v1')), 'password');

    // 设置页须显式勾选开启 24 小时交易模式，Cookie 携带 Max-Age=86400 且不泄露证明原文；顶栏与设置页双向同步。
    const optIn = secPanel.locator('[data-trading-mode]');
    assert.equal(await optIn.isChecked(), false);
    await optIn.check();
    await secPanel.locator('[data-stepup-input]').fill('wrong-password');
    await secPanel.locator('[data-stepup-submit]').click();
    await secPanel.getByText(/登录密码错误/).waitFor();
    assert.equal(await secPanel.locator('[data-stepup-input]').inputValue(), '');
    assert.equal(await page.getByText(/会话已失效，请刷新页面重新登录/).count(), 0);
    await secPanel.locator('[data-stepup-input]').fill(PASSWORD);
    await secPanel.locator('[data-stepup-submit]').click();
    await secPanel.locator('[data-trading-active]').waitFor();
    await page.locator('[data-topbar-trading-mode="active"]').waitFor();
    const proof = (await page.context().cookies()).find(cookie => cookie.name.endsWith('_trade'));
    assert.equal(proof?.httpOnly, true);
    assert.equal(proof?.sameSite, 'Strict');
    assert.equal(proof?.path, '/api/');
    assert.ok(typeof proof?.expires === 'number' && proof.expires > Date.now() / 1000 + 80_000, '_trade Cookie 应携带约 24 小时 Max-Age');
    await page.reload();
    await secPanel.locator('[data-trading-active]').waitFor();
    await page.locator('[data-topbar-trading-mode="active"]').waitFor();
    assert.equal(await secPanel.locator('#sec-stepup-mode').inputValue(), 'password', '刷新后记住上次选择的密码方式');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.equal(await page.evaluate(value =>
      [document.cookie, ...Object.values(localStorage), ...Object.values(sessionStorage)].some(v => v.includes(value)), proof.value), false);

    // 限制为 TOTP 专属的关闭 2FA 弹窗：必须强制落到 TOTP 输入框、不展示交易模式勾选且不覆盖已保存的密码偏好。
    await secPanel.locator('[data-totp-disable]').click();
    await page.getByRole('dialog').getByRole('button', { name: '确认关闭', exact: true }).click();
    const disableModal = page.locator('[data-stepup-modal]');
    await disableModal.waitFor();
    assert.equal(await disableModal.getAttribute('data-stepup-modal-mode'), 'totp');
    assert.equal(await disableModal.locator('[data-trading-mode]').count(), 0, '非交易操作绝不展示交易模式勾选');
    await disableModal.locator('[data-stepup-modal-cancel]').click();
    await disableModal.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => localStorage.getItem('tp:stepup-method:v1')), 'password', '单因子弹窗不得覆盖密码偏好');

    // 跨标签同步：收到 tp:trading-mode-sync:v1 storage 事件后立即向服务端复核状态
    const remoteStatus = page.waitForResponse(res => res.url().endsWith('/api/security/status') && res.ok());
    await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'tp:trading-mode-sync:v1', newValue: 'other-tab-nonce' })));
    await remoteStatus;

    // 从设置页退出交易模式：顶栏与 Cookie 同步清除
    await secPanel.locator('[data-trading-exit]').click();
    await optIn.waitFor();
    await page.locator('[data-topbar-trading-mode="active"]').waitFor({ state: 'hidden' });
    assert.equal((await page.context().cookies()).some(cookie => cookie.name.endsWith('_trade')), false);

    // Optional screenshot of settings security panel (when TP_SECURITY_SHOT_DIR is set).
    if (size.width === viewport.width && process.env.TP_SECURITY_SHOT_DIR) {
      await secPanel.scrollIntoViewIfNeeded();
      await page.screenshot({ path: join(process.env.TP_SECURITY_SHOT_DIR, 'security-settings-1280.png'), fullPage: false });
    }

    // Mark overdue key rotated.
    await secPanel.locator('[data-mark-rotated="demo:binance"]').click();
    await page.getByRole('dialog').getByRole('button', { name: '标记已轮换', exact: true }).click();
    await secPanel.getByText('无超期凭据').waitFor();

    // 2. Audit log page (#/audit): integrity banner, filtering, export, and tamper detection!
    await page.goto(site.origin + '/#/audit');
    const auditPage = page.locator('[data-audit-page]');
    await auditPage.waitFor();
    await auditPage.locator('[data-audit-chain-status]').getByText(/哈希链完整性校验通过/).waitFor();
    assert.ok((await auditPage.locator('[data-audit-table] tbody tr').count()) >= 4);

    // Check zero inline style= and zero horizontal overflow on audit page.
    const auditLayout = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      inlineStyles: document.querySelectorAll('[data-audit-page] [style]').length,
    }));
    assert.equal(auditLayout.overflow, 0, `操作审计页 ${size.width} 不应横向溢出`);
    assert.equal(auditLayout.inlineStyles, 0, '操作审计页不允许内联 style=');

    if (size.width === viewport.width && process.env.TP_SECURITY_SHOT_DIR) {
      await page.screenshot({ path: join(process.env.TP_SECURITY_SHOT_DIR, 'security-audit-1280.png'), fullPage: false });
    }

    // Filter by outcome=denied and verify matching row.
    await auditPage.locator('[data-audit-outcome]').selectOption('denied');
    await auditPage.locator('[data-audit-search-btn]').click();
    await auditPage.getByText('/api/feishu-alerts/fallback (403 step_up_required)').waitFor();

    // 已经生效的结果条件要恢复，未提交的输入不应进入查询或导出。
    await auditPage.locator('[data-audit-q]').fill('unsubmitted');
    const auditPath = '**/api/security/audit?*';
    await page.route(auditPath, async route => {
      const response = await route.fetch();
      const paging = new URL(route.request().url()).searchParams.has('before');
      const result = await response.json();
      await route.fulfill({ json: paging
        ? { ...result, items: [], nextBefore: null, totalMatched: 0 }
        : { ...result, nextBefore: 7 } });
    }, { times: 3 });
    await page.reload();
    await auditPage.getByText('/api/feishu-alerts/fallback (403 step_up_required)').waitFor();
    assert.equal(await auditPage.locator('[data-audit-outcome]').inputValue(), 'denied');
    assert.equal(await auditPage.locator('[data-audit-q]').inputValue(), '');
    const older = auditPage.getByRole('button', { name: '加载更早记录' });
    // 时间窗滚动后，全量命中数可能已经归零，此时不能在空态下保留旧页。
    await older.click();
    await auditPage.getByText('暂无匹配的审计记录').waitFor();
    assert.equal(await auditPage.locator('[data-audit-table]').count(), 0);
    assert.equal(await older.count(), 0);
    await auditPage.getByRole('button', { name: '刷新', exact: true }).click();
    await older.waitFor();
    await page.route(auditPath, route => route.fulfill({ status: 500, json: { message: '模拟新查询失败' } }), { times: 1 });
    await auditPage.locator('[data-audit-outcome]').selectOption('ok');
    await auditPage.getByText(/模拟新查询失败/).waitFor();
    assert.equal(await older.count(), 0);
    assert.equal(await auditPage.locator('[data-audit-table]').count(), 0);
    const matches = auditPage.locator('.audit-kpi', { hasText: '筛选命中条数' }).locator('strong');
    assert.equal(await matches.innerText(), '—');
    assert.doesNotMatch(await auditPage.locator('.audit-pager').innerText(), /共 0 条匹配/);
    await auditPage.locator('[data-audit-verify]').click();
    await auditPage.getByText(/共复验/).waitFor();
    assert.equal(await auditPage.getByText(/模拟新查询失败/).count(), 1);
    assert.equal(await auditPage.getByText('暂无匹配的审计记录').count(), 0);
    const firstPage = page.waitForRequest(req => req.url().includes('/api/security/audit?'));
    await auditPage.getByRole('button', { name: '刷新', exact: true }).click();
    const retried = new URL((await firstPage).url()).searchParams;
    assert.equal(retried.get('outcome'), 'ok');
    assert.equal(retried.has('before'), false);
    await auditPage.locator('[data-audit-table] tbody tr').first().waitFor();
    assert.ok(Number(await matches.innerText()) > 0);
    assert.equal(await auditPage.getByText(/模拟新查询失败/).count(), 0);
    await auditPage.locator('[data-audit-q]').fill('missing-row-filter-test');
    await auditPage.locator('[data-audit-search-btn]').click();
    await auditPage.getByText('暂无匹配的审计记录').waitFor();
    assert.equal(await matches.innerText(), '0');
    await auditPage.locator('[data-audit-q]').clear();
    await auditPage.locator('[data-audit-outcome]').selectOption('denied');
    await auditPage.getByText('/api/feishu-alerts/fallback (403 step_up_required)').waitFor();

    // Trigger JSON & CSV export calls and confirm HTTP 200 responses.
    const csvRespPromise = page.waitForResponse(res => res.url().includes('/api/security/audit/export?format=csv') && res.status() === 200);
    await auditPage.locator('[data-audit-export-csv]').click();
    await csvRespPromise;
    await auditPage.getByText(/已导出.*脱敏审计记录/).waitFor();

    const jsonRespPromise = page.waitForResponse(res => res.url().includes('/api/security/audit/export?format=json') && res.status() === 200);
    await auditPage.locator('[data-audit-export-json]').click();
    await jsonRespPromise;

    // Tamper one audit row directly in SQLite and verify the UI flags integrity failure!
    runtime.database.db.prepare("UPDATE audit_log SET summary_redacted = 'tampered-by-test' WHERE seq = 1").run();
    await auditPage.locator('[data-audit-verify]').click();
    await auditPage.locator('[data-audit-chain-status]').getByText(/哈希链完整性异常：序号 #1/).waitFor();
  });

  test(`全局 Step-Up 弹窗桥接（急停 2FA 原号重放、取消保留 requestId 与 totp_file_invalid fail-closed） ${size.width}`, async t => {
    // 刻意让服务端时钟落后浏览器 10 分钟，顺带验证客户端按相对 ttlMs 折算本地缓存过期时间不受时钟偏差影响。
    let clockMs = Date.now() - 10 * 60_000;
    const secDir = mkdtempSync(join(tmpdir(), 'tp-stepup-browser-'));
    const runtime = createSecurityRuntime({
      dir: secDir,
      password: PASSWORD_HASH,
      now: () => clockMs,
      log() {},
    });
    t.after(() => {
      runtime.close();
      rmSync(secDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });

    // Enable 2FA ahead of time with deterministic TOTP secret.
    const pendingSetup = runtime.totp.beginSetup('browser-seed');
    const secretBase32 = pendingSetup.secretBase32;
    await runtime.totp.confirmSetup('browser-seed', generateTotp(secretBase32, clockMs));
    clockMs += 30_000;

    const overviewPayload = ksSnapshot => ({
      generatedAt: clockMs,
      overallLevel: 'warn',
      asset: {
        available: true, imported: true, dataKind: 'personal',
        totalUsd: 385_400, adjustedUsd: 385_400,
        dailyChangeUsd: 2_150, dailyChangePct: 0.56, dailyChangeDate: '2026-12-18',
        stale: false, missingValues: 0, partial: false,
        lastSyncAt: new Date(clockMs - 15_000).toISOString(), staleReason: null, error: null,
      },
      strategySummary: { totalEnabled: 2, running: 2, paused: 0, stopped: 0, error: 0, attention: 0, idle: 0, attentionTotal: 0, pendingTotal: 0 },
      strategies: [
        { key: 'native-spread', label: '原生跨所套利', href: '#/native-spread', enabled: true, state: 'running', level: 'normal', activeCount: 2, attentionCount: 0, pendingCount: 0, summary: '活跃规则 2，持仓正常', canKillSwitch: true },
        { key: 'crossex', label: 'CrossEx 跨所', href: '#/crossex', enabled: true, state: 'running', level: 'warn', activeCount: 3, attentionCount: 0, pendingCount: 0, summary: 'Gate CrossEx 策略运行中', canKillSwitch: true },
      ],
      risk: {
        level: 'normal', totalGrossNotionalUsd: 80_000, totalNetDeltaUsd: 0,
        symbolExposures: [{ symbol: 'BTC', longNotionalUsd: 40_000, shortNotionalUsd: 40_000, netDeltaUsd: 0, grossNotionalUsd: 80_000, hedgeRatioPct: 100, sources: ['native-spread'], level: 'normal' }],
        venueMargins: [{ venue: 'binance', source: 'native-spread', equityUsd: 100_000, availableUsd: 72_000, initialMarginUsd: 28_000, maintMarginUsd: 12_000, marginUsagePct: 28, maintMarginRatePct: 12, marginGuarded: false, level: 'normal', stale: false, error: null }],
        defiHealth: [],
        dataQuality: { partial: false, missingSources: [], note: null },
      },
      alerts: { available: true, unackedCounts: { total: 0, p0: 0, p1: 0 }, recentUnacked: [], quietActive: false, quietUntil: null },
      l205: { available: false, updatedAt: null, failClosed: false, degradedProviderCount: 0, providerCount: 0, claimCount: 0, conflictCount: 0, quotaCount: 0, activeReservationCount: 0, conflicts: [] },
      killSwitch: ksSnapshot,
    });

    const ksBackendCalls = [];
    const site = await serve(t, h => {
      const ks = createKillSwitchController({
        dir: h.dir,
        now: () => clockMs,
        targets: [
          {
            module: 'native-spread',
            label: '原生跨所套利',
            enabled: () => true,
            execute: async () => ({ status: 'paused', pausedCount: 2, message: '已暂停 2 条跨所自动规则' }),
          },
          {
            module: 'crossex',
            label: 'CrossEx 跨所',
            enabled: () => true,
            execute: async () => ({ status: 'cancelled', pausedCount: 1, cancelledCount: 3, message: '已撤销 3 笔跨所挂单' }),
          },
        ],
        alert: { notify: () => 1 },
        log() {},
      });
      t.after(() => ks.close());
      return {
        password: PASSWORD_HASH,
        security: runtime.bridge,
        moduleHttp: registerModuleHttp([cockpitHttp({
          overview: async () => overviewPayload(ks.snapshot(10)),
          killSwitch: async (input, sessionId) => {
            ksBackendCalls.push(input);
            return ks.trigger(input, sessionId);
          },
          killSwitchHistory: limit => ks.history(limit),
        })]),
      };
    });

    const page = await openPage(t, browser, site, size);
    const ksNetworkLog = [];
    page.on('response', async res => {
      if (new URL(res.url()).pathname !== '/api/risk/kill-switch') return;
      const req = res.request();
      const body = req.postDataJSON();
      ksNetworkLog.push({
        method: req.method(),
        requestId: body?.requestId ?? null,
        stepUpHeader: req.headers()['x-pa-stepup-token'] ?? null,
        status: res.status(),
      });
    });

    await page.goto(site.origin + '/#/overview');
    await page.locator('[data-overview-cockpit]').waitFor();

    const triggerSel = size.width <= 760
      ? '[data-kill-switch-trigger="mobile"]'
      : '[data-kill-switch-trigger="topbar"]';
    await page.locator(triggerSel).click();
    const ksDialog = page.locator('[data-kill-switch-dialog]');
    await ksDialog.waitFor({ state: 'visible' });
    await ksDialog.locator('[data-ks-confirm-input]').fill('EMERGENCY-STOP');

    // 1. Submit kill-switch without step-up token -> 403 step_up_required -> StepUpModal pops up over KillSwitchDialog.
    await ksDialog.locator('[data-ks-submit]').click();
    const stepUpModal = page.locator('[data-stepup-modal]');
    await stepUpModal.waitFor({ state: 'visible' });
    await stepUpModal.getByText('急停 / 紧急撤单 / 紧急暂停').first().waitFor();

    const modalLayout = await page.evaluate(() => ({
      overflowX: document.documentElement.scrollWidth - window.innerWidth,
      inlineStyles: document.querySelectorAll('[style]').length,
    }));
    assert.equal(modalLayout.overflowX, 0, `StepUpModal ${size.width} 不应横向溢出`);
    assert.equal(modalLayout.inlineStyles, 0, `StepUpModal ${size.width} 不允许内联 style=`);

    if (process.env.TP_STEPUP_SHOT_DIR) {
      await page.screenshot({ path: join(process.env.TP_STEPUP_SHOT_DIR, 'stepup-modal-' + size.width + '.png'), fullPage: false });
    }

    // 2. Click Cancel on StepUpModal -> clean abort, NO second kill-switch request, original requestId retained.
    await stepUpModal.locator('[data-stepup-modal-cancel]').click();
    await stepUpModal.waitFor({ state: 'hidden' });
    await ksDialog.getByText(/已取消高危操作二次校验/).waitFor();
    await page.waitForTimeout(150);
    assert.equal(ksNetworkLog.length, 1, '取消二次校验后不得发出第二次急停请求');
    assert.equal(ksNetworkLog[0].status, 403);
    assert.equal(ksNetworkLog[0].stepUpHeader, null);
    assert.equal(ksBackendCalls.length, 0);
    const originalRequestId = ksNetworkLog[0].requestId;
    assert.ok(typeof originalRequestId === 'string' && originalRequestId.length >= 16);

    // 3. Re-submit kill-switch -> MUST reuse the EXACT SAME requestId -> opens StepUpModal again.
    await ksDialog.locator('[data-ks-submit]').click();
    await stepUpModal.waitFor({ state: 'visible' });

    // Wrong TOTP code returns 401 step_up_failed: shows inline modal error and MUST NOT falsely expire session.
    const validTotp = generateTotp(secretBase32, clockMs);
    const wrongCode = validTotp === '000000' ? '111111' : '000000';
    await stepUpModal.locator('[data-stepup-modal-input]').fill(wrongCode);
    await stepUpModal.locator('[data-stepup-modal-submit]').click();
    await stepUpModal.locator('[data-stepup-modal-error]').getByText(/无效/).waitFor();
    assert.equal(await page.getByText(/会话已失效，请刷新页面重新登录/).count(), 0, 'TOTP 输入错误不应误判会话失效');

    // Esc closes StepUpModal cleanly without firing a second kill-switch request, still preserving requestId.
    await page.keyboard.press('Escape');
    await stepUpModal.waitFor({ state: 'hidden' });
    assert.equal(ksNetworkLog.length, 2);

    // Re-submit once more (same originalRequestId!), uncheck default trading mode to test 5-min memory token replay!
    await ksDialog.locator('[data-ks-submit]').click();
    await stepUpModal.waitFor({ state: 'visible' });
    assert.equal(await stepUpModal.locator('[data-trading-mode]').isChecked(), true, '急停属于 trade 范围，默认勾选交易模式');
    await stepUpModal.locator('[data-trading-mode]').uncheck();
    await stepUpModal.locator('[data-stepup-modal-input]').fill(validTotp);
    await stepUpModal.locator('[data-stepup-modal-submit]').click();
    await stepUpModal.waitFor({ state: 'hidden' });
    await ksDialog.getByText(/全部目标模块已确认停止或处于空闲/).waitFor();

    assert.equal(ksNetworkLog.length, 4, '应依次发生：首次 403、取消后重试 403、Esc 后重试 403、验证通过自动重放 200');
    assert.equal(ksNetworkLog[1].requestId, originalRequestId, '取消后再次提交必须保留原 requestId');
    assert.equal(ksNetworkLog[1].status, 403);
    assert.equal(ksNetworkLog[2].requestId, originalRequestId, 'Esc 关闭后再次提交必须保留原 requestId');
    assert.equal(ksNetworkLog[2].status, 403);
    assert.equal(ksNetworkLog[3].requestId, originalRequestId, 'Step-Up 自动重放必须严格保留完全相同的 requestId');
    assert.equal(ksNetworkLog[3].method, 'POST');
    assert.ok(typeof ksNetworkLog[3].stepUpHeader === 'string' && ksNetworkLog[3].stepUpHeader.startsWith('tps_'), '取消交易模式时自动重放必须携带有效 x-pa-stepup-token');
    assert.equal(ksNetworkLog[3].status, 200);
    assert.equal(ksBackendCalls.length, 1);
    assert.equal(ksBackendCalls[0].requestId, originalRequestId);

    // Token MUST stay strictly in JS memory (never written to localStorage, sessionStorage, or cookies).
    const storageLeak = await page.evaluate(() => {
      const localVals = Object.values({ ...localStorage }).join(' ');
      const sessionVals = Object.values({ ...sessionStorage }).join(' ');
      return localVals.includes('tps_') || sessionVals.includes('tps_') || document.cookie.includes('tps_');
    });
    assert.equal(storageLeak, false, 'x-pa-stepup-token 严禁写入 localStorage / sessionStorage / cookie');

    // Even with server clock 10m behind browser clock, relative ttlMs keeps token valid in memory:
    // a subsequent kill-switch reuses the cached token directly (200) without popping up StepUpModal again.
    await ksDialog.locator('[data-ks-submit]').click();
    await page.waitForFunction(() => true);
    await ksDialog.getByText(/全部目标模块已确认停止或处于空闲/).waitFor();
    // Wait until the 5th request finishes and verify it reused the cached token without opening StepUpModal.
    await page.waitForTimeout(100);
    assert.equal(await stepUpModal.count(), 0, '有效内存令牌未过期时不应重复弹窗（含跨时钟偏差 ttlMs 折算）');
    assert.equal(ksNetworkLog.length, 5);
    assert.equal(ksNetworkLog[4].status, 200);
    assert.equal(ksNetworkLog[4].stepUpHeader, ksNetworkLog[3].stepUpHeader);
    assert.equal(ksBackendCalls.length, 2);

    // 5 分钟到期，保留默认勾选开启 24 小时交易模式：无活动心跳请求，12 小时无操作且刷新后仍免校验，满 24 小时到期。
    clockMs += 6 * 60_000;
    await ksDialog.locator('[data-ks-submit]').click();
    await stepUpModal.waitFor();
    assert.equal(await stepUpModal.locator('[data-trading-mode]').isChecked(), true);
    await stepUpModal.locator('[data-stepup-modal-input]').fill(generateTotp(secretBase32, clockMs));
    const replayed = page.waitForResponse(res => res.url().endsWith('/api/risk/kill-switch') && res.ok());
    await stepUpModal.locator('[data-stepup-modal-submit]').click();
    await replayed;
    assert.equal(ksBackendCalls.length, 3);
    assert.equal(ksNetworkLog.at(-1).stepUpHeader, null);
    assert.equal(ksNetworkLog.at(-1).requestId, ksNetworkLog.at(-2).requestId);
    let legacyActivityRequests = 0;
    page.on('request', req => { if (req.url().endsWith('/trading-mode/activity')) legacyActivityRequests++; });
    clockMs += 12 * 3_600_000;
    await page.reload();
    await page.locator('[data-overview-cockpit]').waitFor();
    await page.locator('[data-topbar-trading-mode="active"]').waitFor();
    await page.locator(triggerSel).click();
    await ksDialog.locator('[data-ks-confirm-input]').fill('EMERGENCY-STOP');
    const resumed = page.waitForResponse(res => res.url().endsWith('/api/risk/kill-switch'));
    await ksDialog.locator('[data-ks-submit]').click();
    assert.equal((await resumed).status(), 200, '取消空闲锁定后 12 小时无操作并刷新仍免重复校验');
    assert.equal(await stepUpModal.count(), 0);
    assert.equal(ksBackendCalls.length, 4);
    assert.equal(legacyActivityRequests, 0, '已移除旧交易模式活动心跳请求');
    clockMs += 12 * 3_600_000 + 1_000;
    await ksDialog.locator('[data-ks-submit]').click();
    await stepUpModal.waitFor();
    await stepUpModal.locator('[data-stepup-modal-cancel]').click();
    await stepUpModal.waitFor({ state: 'hidden' });
    assert.equal(ksBackendCalls.length, 4);

    // 4. Corrupt totp.json on disk & test fail-closed: both real empty-methods 403 AND explicit totp_file_invalid MUST NOT loop StepUpModal!
    writeFileSync(join(secDir, TOTP_FILE), '{corrupted_totp_json', { mode: 0o600 });
    const countBeforeCorrupt = ksNetworkLog.length;
    await ksDialog.locator('[data-ks-submit]').click();
    await ksDialog.getByText(/totp\.json 状态异常/).waitFor();
    await page.waitForTimeout(150);
    assert.equal(await stepUpModal.count(), 0, 'totp.json 异常（空 methods fail-closed）不得弹出 StepUpModal');
    assert.equal(ksNetworkLog.length, countBeforeCorrupt + 1, 'fail-closed 不得循环重放');

    // Explicit code: 'totp_file_invalid' response -> direct fail-closed error, zero modal popup.
    await page.route('**/api/risk/kill-switch', route => route.fulfill({
      status: 500,
      json: { code: 'totp_file_invalid', message: 'totp.json 状态异常（权限过宽，需 0600）' },
    }), { times: 1 });
    await ksDialog.locator('[data-ks-submit]').click();
    await ksDialog.getByText(/权限过宽，需 0600/).waitFor();
    await page.waitForTimeout(150);
    assert.equal(await stepUpModal.count(), 0, '收到 totp_file_invalid 绝不弹出或循环弹窗');
    assert.equal(ksNetworkLog.length, countBeforeCorrupt + 2);
  });

  test(`P1-F1: 无登录密码仅开启 2FA 时，即使本地偏好为 password，设置页仍强制用 TOTP 且不覆盖偏好 ${size.width}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'tp-sec-nopass-'));
    let clockMs = Date.now() - 60_000;
    const runtime = createSecurityRuntime({ dir, password: null, now: () => clockMs, log() {} });
    const setup = runtime.totp.beginSetup('seed');
    await runtime.totp.confirmSetup('seed', generateTotp(setup.secretBase32, clockMs));
    clockMs += 30_000;
    t.after(() => {
      runtime.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const site = await serve(t, () => ({ security: runtime.bridge }));
    const page = await openPage(t, browser, site, size);
    await page.addInitScript(() => { localStorage.setItem('tp:stepup-method:v1', 'password'); });
    await page.goto(site.origin + '/#/settings');
    const secPanel = page.locator('[data-security-panel]');
    await secPanel.waitFor();
    await secPanel.locator('[data-totp-badge]').getByText('已开启').waitFor();
    assert.equal(await secPanel.locator('#sec-stepup-mode').count(), 0, '无登录密码时不展示方式切换器');
    const input = secPanel.locator('[data-stepup-input]');
    assert.equal(await input.getAttribute('type'), 'text', '无登录密码仅 2FA 时输入框必须为 TOTP 文本而非密码框');
    await input.fill(generateTotp(setup.secretBase32, clockMs));
    await secPanel.locator('[data-stepup-submit]').click();
    await secPanel.getByText(/本会话二次校验有效/).waitFor();
    assert.equal(await page.evaluate(() => localStorage.getItem('tp:stepup-method:v1')), 'password', '单因子校验不得覆盖既有密码偏好');
  });
}

test('#85 P1-4 回归：StepUpModal 静态随急停打包，首屏后全部 /assets/* 404 时零分块请求秒开、取消保留 requestId 并可验证完成', async t => {
  let clockMs = Date.now();
  const secDir = mkdtempSync(join(tmpdir(), 'tp-stepup-static-'));
  const runtime = createSecurityRuntime({
    dir: secDir,
    password: PASSWORD_HASH,
    now: () => clockMs,
    log() {},
  });
  t.after(() => {
    runtime.close();
    rmSync(secDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const pendingSetup = runtime.totp.beginSetup('chunk-seed');
  const secretBase32 = pendingSetup.secretBase32;
  await runtime.totp.confirmSetup('chunk-seed', generateTotp(secretBase32, clockMs));
  clockMs += 30_000;

  const site = await serve(t, h => {
    const ks = createKillSwitchController({
      dir: h.dir,
      now: () => clockMs,
      targets: [
        {
          module: 'native-spread',
          label: '原生跨所套利',
          enabled: () => true,
          execute: async () => ({ status: 'paused', pausedCount: 1, message: '已暂停 1 条规则' }),
        },
      ],
      alert: { notify: () => 1 },
      log() {},
    });
    t.after(() => ks.close());
    return {
      password: PASSWORD_HASH,
      security: runtime.bridge,
      moduleHttp: registerModuleHttp([cockpitHttp({
        overview: async () => ({
          generatedAt: clockMs,
          overallLevel: 'normal',
          asset: { available: false, imported: false, dataKind: null, totalUsd: null, adjustedUsd: null, dailyChangeUsd: null, dailyChangePct: null, dailyChangeDate: null, stale: false, missingValues: 0, partial: false, lastSyncAt: null, staleReason: null, error: null },
          strategySummary: { totalEnabled: 1, running: 1, paused: 0, stopped: 0, error: 0, attention: 0, idle: 0, attentionTotal: 0, pendingTotal: 0 },
          strategies: [{ key: 'native-spread', label: '原生跨所套利', href: '#/native-spread', enabled: true, state: 'running', level: 'normal', activeCount: 1, attentionCount: 0, pendingCount: 0, summary: '正常', canKillSwitch: true }],
          risk: { level: 'normal', totalGrossNotionalUsd: 0, totalNetDeltaUsd: 0, symbolExposures: [], venueMargins: [], defiHealth: [], dataQuality: { partial: false, missingSources: [], note: null } },
          alerts: { available: true, unackedCounts: { total: 0, p0: 0, p1: 0 }, recentUnacked: [], quietActive: false, quietUntil: null },
          l205: { available: false, updatedAt: null, failClosed: false, degradedProviderCount: 0, providerCount: 0, claimCount: 0, conflictCount: 0, quotaCount: 0, activeReservationCount: 0, conflicts: [] },
          killSwitch: ks.snapshot(5),
        }),
        killSwitch: (input, sessionId) => ks.trigger(input, sessionId),
        killSwitchHistory: limit => ks.history(limit),
      })]),
    };
  });

  const page = await openPage(t, browser, site, viewport);
  const ksLog = [];
  page.on('response', res => {
    if (new URL(res.url()).pathname !== '/api/risk/kill-switch') return;
    const body = res.request().postDataJSON();
    ksLog.push({ requestId: body?.requestId ?? null, status: res.status() });
  });

  await page.goto(site.origin + '/#/overview');
  await page.locator('[data-overview-cockpit]').waitFor();

  // 首屏加载完成后模拟服务升级换哈希 / 断网导致全部 /assets/* 返回 404
  const postLoadAssetRequests = [];
  await page.route('**/assets/*', route => {
    postLoadAssetRequests.push(route.request().url());
    return route.fulfill({ status: 404, body: 'missing chunk' });
  });

  await page.locator('[data-kill-switch-trigger="topbar"]').click();
  const ksDialog = page.locator('[data-kill-switch-dialog]');
  await ksDialog.waitFor({ state: 'visible' });
  await ksDialog.locator('[data-ks-confirm-input]').fill('EMERGENCY-STOP');

  // 第 1 次点击：即使 /assets/* 全 404，StepUpModal 随主包静态打入仍零请求秒开；取消后不锁死且保留原 requestId
  const submitBtn = ksDialog.locator('[data-ks-submit]');
  const stepUpModal = page.locator('[data-stepup-modal]');
  await submitBtn.click();
  await stepUpModal.waitFor({ state: 'visible' });
  assert.deepEqual(postLoadAssetRequests, [], 'StepUpModal 静态打包后不得再请求任何 /assets/* 分块');
  await stepUpModal.locator('[data-stepup-modal-cancel]').click();
  await stepUpModal.waitFor({ state: 'hidden' });
  await ksDialog.getByText(/已取消高危操作二次校验/).waitFor();
  assert.equal(await submitBtn.isDisabled(), false, '取消二次校验后急停弹窗不得锁死');
  assert.equal(ksLog.length, 1);
  const keptRequestId = ksLog[0].requestId;
  assert.ok(typeof keptRequestId === 'string' && keptRequestId.length >= 16);

  // 第 2 次点击：仍在 /assets/* 全 404 条件下直接完成 TOTP 校验并以同一 requestId 放行急停
  await submitBtn.click();
  await stepUpModal.waitFor({ state: 'visible' });
  await stepUpModal.locator('[data-stepup-modal-input]').fill(generateTotp(secretBase32, clockMs));
  await stepUpModal.locator('[data-stepup-modal-submit]').click();
  await stepUpModal.waitFor({ state: 'hidden' });
  await ksDialog.getByText(/全部目标模块已确认停止或处于空闲/).waitFor();

  assert.deepEqual(postLoadAssetRequests, [], '全流程不得发出任何额外 /assets/* 请求');
  assert.equal(ksLog.length, 3);
  assert.equal(ksLog[1].requestId, keptRequestId);
  assert.equal(ksLog[2].requestId, keptRequestId, '二次校验通过后自动重放必须仍使用最初的 requestId');
  assert.equal(ksLog[2].status, 200);
});
