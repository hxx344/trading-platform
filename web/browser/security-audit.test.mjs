// 安全加固（2FA 设置、高危二次校验、密钥轮换提醒）与不可篡改操作审计页双视口浏览器验收（1280 & 390）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { hashPassword, parsePasswordHash } from '../../src/login-password.ts';
import { createSecurityRuntime } from '../../src/service/security-wiring.ts';
import { generateTotp } from '../../src/security/totp.ts';
import { launchBrowser, mobile, openPage, serve, viewport } from './fixture.mjs';

const PASSWORD = 'browser-sec-audit-pass-99';
const PASSWORD_HASH = parsePasswordHash(await hashPassword(PASSWORD));

let browser;
before(async () => { browser = await launchBrowser(); });
after(() => browser?.close());

for (const size of [viewport, mobile]) {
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

    // Issue step-up token with login password so high-risk countdown displays.
    await secPanel.locator('#sec-stepup-mode').selectOption('password');
    await secPanel.locator('[data-stepup-input]').fill(PASSWORD);
    await secPanel.locator('[data-stepup-submit]').click();
    await secPanel.getByText(/本会话二次校验有效/).waitFor();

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
    await auditPage.getByText('step_up_required').waitFor();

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
}
