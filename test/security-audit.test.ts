// 安全加固与不可篡改审计全量单测与集成测试（docs/security-audit.md）：
// - RFC 6238 TOTP 标准向量（SHA-1/SHA-256/SHA-512）、±1 窗口、单调步长防重放、8 恢复码 scrypt 一次性核销、L207 删档/符号链接/权限校验；
// - 持久化防爆破跨重启保持锁定、IPv6 /64 归并、access-url 解除锁定；
// - 2FA 两步登录（totp_required HTML + JSON）、高危写接口（含版本化路径）403 step_up_required 与会话绑定 5 分钟令牌；
// - 只追加 SHA-256 哈希链防篡改 verifyChain()、多维筛选、CSV 公式注入中和、密钥/密码/私钥/Webhook 零泄露；
// - 密钥与热钱包轮换元数据发现、超期按周期去重飞书提醒、只读令牌全 403 与前端纯逻辑单测。
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { crossExTradeRequests } from '../src/crossex/module.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { FREE_FAILURES, hashPassword, parsePasswordHash } from '../src/login-password.ts';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { createSecurityRuntime } from '../src/service/security-wiring.ts';
import {
  buildOtpauthUri,
  decodeBase32,
  encodeBase32,
  generateTotp,
  openTotpManager,
  verifyTotpWindow,
} from '../src/security/totp.ts';
import { openSecurityDatabase } from '../src/security/db.ts';
import { createPersistentLoginThrottle } from '../src/security/login-throttle.ts';
import { sanitizeCsvCell } from '../src/core/log-ring.ts';
import { createAuditLogStore, redactAuditText } from '../src/security/audit-log.ts';
import { classifyHighRiskWrite, createStepUpManager } from '../src/security/step-up.ts';
import { createKeyRotationTracker } from '../src/security/key-rotation.ts';
import { STEP_UP_HEADER, TOTP_FILE } from '../src/security/types.ts';
import {
  buildAuditExportUrl,
  buildAuditQueryUrl,
  clearCachedStepUp,
  DEFAULT_AUDIT_FILTERS,
  getCachedStepUp,
  rotationStatus,
  setCachedStepUp,
  shortHash,
  validateCycleDaysInput,
} from '../web/src/settings/security-audit-form.ts';
import {
  createStepUpClient,
  methodSatisfies,
  parseStepUpChallenge,
  parseStepUpLockSeconds,
  resolveStepUpExpiresAt,
  StepUpCancelledError,
} from '../web/src/shared/step-up-client.ts';
import { RequestIds } from '../web/src/shared/request-ids.ts';

const PASSWORD = 'correct-horse-battery-99';
const ACCESS_TOKEN = 'sec-audit-access-token-0001';
const PASSWORD_HASH = parsePasswordHash(await hashPassword(PASSWORD));

function makeDir(prefix = 'tp-sec-audit-'): string {
  return makeTempDir(prefix);
}

test('RFC 6238 TOTP 标准测试向量（SHA-1 / SHA-256 / SHA-512）、Base32 往返与 otpauth URI', () => {
  // RFC 6238 Appendix B test secrets (ASCII).
  const secretSha1 = Buffer.from('12345678901234567890', 'ascii');
  const secretSha256 = Buffer.from('12345678901234567890123456789012', 'ascii');
  const secretSha512 = Buffer.from('1234567890123456789012345678901234567890123456789012345678901234', 'ascii');

  const vectors: readonly [number, string, string, string][] = [
    [59, '94287082', '46119246', '90693936'],
    [1111111109, '07081804', '68084774', '25091201'],
    [1111111111, '14050471', '67062674', '99943326'],
    [1234567890, '89005924', '91819424', '93441116'],
    [2000000000, '69279037', '90698825', '38618901'],
    [20000000000, '65353130', '77737706', '47863826'],
  ];
  for (const [sec, exp1, exp256, exp512] of vectors) {
    assert.equal(generateTotp(secretSha1, sec * 1000, { digits: 8, algorithm: 'sha1' }), exp1, `SHA1 @ ${sec}`);
    assert.equal(generateTotp(secretSha256, sec * 1000, { digits: 8, algorithm: 'sha256' }), exp256, `SHA256 @ ${sec}`);
    assert.equal(generateTotp(secretSha512, sec * 1000, { digits: 8, algorithm: 'sha512' }), exp512, `SHA512 @ ${sec}`);
    assert.equal(generateTotp(secretSha1, sec * 1000, { digits: 6, algorithm: 'sha1' }), exp1.slice(-6), `SHA1 6-digit @ ${sec}`);
  }

  const encoded = encodeBase32(secretSha1);
  assert.equal(encoded, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
  assert.deepEqual(decodeBase32(encoded.toLowerCase() + '===='), secretSha1);
  assert.throws(() => decodeBase32('INVALID!0189'), /无效字符/);

  const uri = buildOtpauthUri({ secretBase32: encoded, issuer: 'TradingPlatform', accountName: 'op' });
  assert.equal(uri, 'otpauth://totp/TradingPlatform:op?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=TradingPlatform&algorithm=SHA1&digits=6&period=30');

  // ±1 step tolerance check.
  const t0 = 1_700_000_010_000;
  const codePrev = generateTotp(encoded, t0 - 30_000);
  const codeNow = generateTotp(encoded, t0);
  const codeNext = generateTotp(encoded, t0 + 30_000);
  const codeTooOld = generateTotp(encoded, t0 - 60_000);
  assert.equal(verifyTotpWindow(encoded, codePrev, t0).ok, true);
  assert.equal(verifyTotpWindow(encoded, codeNow, t0).ok, true);
  assert.equal(verifyTotpWindow(encoded, codeNext, t0).ok, true);
  assert.equal(verifyTotpWindow(encoded, codeTooOld, t0).ok, false);
});

test('TOTP 管理器：防同码重放（含重启持久）、8 恢复码 scrypt 一次性核销与 L207 外部删档/异常核验', async () => {
  const dir = makeDir();
  try {
    let now = 1_700_000_000_000;
    const mgr = openTotpManager({ dir, now: () => now, log() {} });
    assert.equal(mgr.isEnabled(), false);

    const setup = mgr.beginSetup('sess-1');
    assert.match(setup.otpauthUri, /^otpauth:\/\/totp\//);
    const firstCode = generateTotp(setup.secretBase32, now);
    const confirmed = await mgr.confirmSetup('sess-1', firstCode);
    assert.equal(confirmed.enabled, true);
    assert.equal(confirmed.recoveryCodes.length, 8);
    assert.equal(mgr.isEnabled(), true);

    // totp.json must NOT store plaintext recovery codes.
    const rawFile = readFileSync(join(dir, TOTP_FILE), 'utf8');
    for (const code of confirmed.recoveryCodes) {
      assert.ok(!rawFile.includes(code), 'totp.json 不得包含恢复码原文');
      assert.ok(!rawFile.includes(code.replace('-', '')), 'totp.json 不得包含去横杠恢复码原文');
    }

    // Replaying the confirmation step code must be rejected.
    const replaySame = await mgr.verify(firstCode);
    assert.deepEqual(replaySame, { ok: false, reason: 'replayed' });

    // Advance one step (+30s): code succeeds once, replay rejected immediately and after restart.
    now += 30_000;
    const step2Code = generateTotp(setup.secretBase32, now);
    assert.deepEqual(await mgr.verify(step2Code), { ok: true, method: 'totp' });
    assert.deepEqual(await mgr.verify(step2Code), { ok: false, reason: 'replayed' });

    const restarted = openTotpManager({ dir, now: () => now, log() {} });
    assert.deepEqual(await restarted.verify(step2Code), { ok: false, reason: 'replayed' });

    // Recovery code: valid once, rejected on second use.
    const rec0 = confirmed.recoveryCodes[0]!;
    assert.deepEqual(await restarted.verify(rec0), { ok: true, method: 'recovery' });
    assert.equal(restarted.status().recoveryRemaining, 7);
    assert.deepEqual(await restarted.verify(rec0), { ok: false, reason: 'invalid' });

    // L207: external deletion immediately disables 2FA in existing in-memory instance.
    rmSync(join(dir, TOTP_FILE), { force: true });
    assert.equal(restarted.isEnabled(), false);
    assert.equal(restarted.status().enabled, false);
    assert.equal(existsSync(join(dir, TOTP_FILE)), false, '删档后不得写回旧密钥');

    // L207: corrupted JSON or symlink fails closed with loadError.
    writeFileSync(join(dir, TOTP_FILE), '{corrupt json', { mode: 0o600 });
    assert.equal(restarted.isEnabled(), false);
    assert.ok(restarted.loadError() !== null);

    if (process.platform !== 'win32') {
      rmSync(join(dir, TOTP_FILE), { force: true });
      const target = join(dir, 'other.json');
      writeFileSync(target, rawFile, { mode: 0o600 });
      symlinkSync(target, join(dir, TOTP_FILE));
      assert.equal(restarted.isEnabled(), false);
      assert.match(restarted.loadError() ?? '', /符号链接/);
      rmSync(join(dir, TOTP_FILE), { force: true });
      writeFileSync(join(dir, TOTP_FILE), rawFile, { mode: 0o644 });
      chmodSync(join(dir, TOTP_FILE), 0o644);
      assert.equal(restarted.isEnabled(), false);
      assert.match(restarted.loadError() ?? '', /0600/);
    }
  } finally {
    removeTempDir(dir);
  }
});

test('持久化防爆破：重启后锁定状态保持，access-url 解除锁定', () => {
  const dir = makeDir();
  try {
    let now = 1_700_000_000_000;
    const db1 = openSecurityDatabase(dir);
    const t1 = createPersistentLoginThrottle(db1.db, { now: () => now });
    for (let i = 0; i < FREE_FAILURES; i++) t1.failed('192.0.2.10');
    assert.equal(t1.waitMs('192.0.2.10'), 30_000);
    assert.equal(t1.waitMs('192.0.2.11'), 0, '未失败的来源不受锁');
    db1.close();

    // Simulate process restart: reopen SQLite on same dir.
    now += 10_000;
    const db2 = openSecurityDatabase(dir);
    const t2 = createPersistentLoginThrottle(db2.db, { now: () => now });
    assert.equal(t2.waitMs('192.0.2.10'), 20_000, '服务重启后锁定剩余时间保持');

    // Step-up failure also persists across restart.
    for (let i = 0; i < FREE_FAILURES; i++) t2.stepUpFailed('2001:db8:1:2::/64');
    assert.equal(t2.stepUpWaitMs('2001:db8:1:2::/64'), 30_000);

    // access-url clears all lockouts.
    t2.clearAll();
    assert.equal(t2.waitMs('192.0.2.10'), 0);
    assert.equal(t2.stepUpWaitMs('2001:db8:1:2::/64'), 0);
    db2.close();
  } finally {
    removeTempDir(dir);
  }
});

test('不可篡改操作审计：SHA-256 哈希链验证、任意行篡改/删行检出、筛选与 CSV 公式中和与零泄露', () => {
  const dir = makeDir();
  try {
    let now = 1_700_000_000_000;
    const secDb = openSecurityDatabase(dir);
    const audit = createAuditLogStore(secDb.db, { now: () => now });

    const secretApiKey = 'sk_live_SUPER_SECRET_KEY_99887766';
    const secretPrivKey = `0x${'ab'.repeat(32)}`;
    const secretBotToken = '123456789:AAH_secret_telegram_token_1234567890';
    const secretWebhook = 'https://open.feishu.cn/open-apis/bot/v2/hook/secret-hook-xyz987654';
    const secretOtpauth = 'otpauth://totp/TP:op?secret=JBSWY3DPEHPK3PXP&issuer=TP';
    const secretReadTok = `tpr_${'Z'.repeat(43)}`;

    const e1 = audit.append({
      sessionId: 'raw-session-secret-001',
      ip: '127.0.0.1',
      method: 'POST',
      path: '/api/feishu-alerts/fallback?token=should-be-stripped',
      summary: `apiKey=${secretApiKey} privateKey=${secretPrivKey} bot${secretBotToken} webhook=${secretWebhook} ${secretOtpauth} ${secretReadTok}`,
      statusCode: 200,
    });
    now += 1_000;
    const e2 = audit.append({
      sessionId: 'raw-session-secret-001',
      ip: '127.0.0.1',
      method: 'POST',
      path: '/api/confirm',
      summary: '=HYPERLINK("http://evil.example","click") step_up_required',
      outcome: 'denied',
      statusCode: 403,
    });
    now += 1_000;
    const e3 = audit.append({
      sessionId: null,
      ip: '198.51.100.7',
      method: 'POST',
      path: '/login',
      summary: '密码错误',
      outcome: 'denied',
      statusCode: 401,
    });

    assert.equal(e1.seq, 1);
    assert.equal(e2.prevHash, e1.entryHash);
    assert.equal(e3.prevHash, e2.entryHash);
    assert.equal(e1.path, '/api/feishu-alerts/fallback', '查询串必须剥离');
    assert.notEqual(e1.sessionIdHash, 'raw-session-secret-001');
    for (const forbidden of [secretApiKey, secretPrivKey, secretBotToken, secretWebhook, secretOtpauth, secretReadTok, 'should-be-stripped']) {
      assert.ok(!e1.summaryRedacted.includes(forbidden), `审计摘要泄露了敏感值：${forbidden}`);
    }

    const okCheck = audit.verifyChain();
    assert.equal(okCheck.ok, true);
    assert.equal(okCheck.checkedCount, 3);
    assert.equal(okCheck.headHash, e3.entryHash);

    // Multi-dim query filters.
    const deniedOnly = audit.query({ outcome: 'denied' });
    assert.equal(deniedOnly.totalMatched, 2);
    assert.deepEqual(deniedOnly.items.map(i => i.seq), [3, 2]);
    const qHit = audit.query({ q: 'step_up_required' });
    assert.deepEqual(qHit.items.map(i => i.seq), [2]);
    const paged = audit.query({ before: 3, limit: 1 });
    assert.deepEqual(paged.items.map(i => i.seq), [2]);
    assert.equal(paged.nextBefore, 2);

    // Export CSV neutralizes leading '=' formula injection.
    const csv = audit.exportEntries({}, 'csv');
    assert.equal(csv.count, 3);
    assert.ok(csv.content.includes("'=HYPERLINK("), 'CSV 须对公式字符中和');
    for (const forbidden of [secretApiKey, secretPrivKey, secretBotToken, secretWebhook, secretOtpauth, secretReadTok]) {
      assert.ok(!csv.content.includes(forbidden), `CSV 导出不得含敏感原值：${forbidden}`);
    }
    const jsonExp = audit.exportEntries({ outcome: 'denied' }, 'json');
    assert.equal(jsonExp.count, 2);
    assert.equal(JSON.parse(jsonExp.content).chain.ok, true);

    // Tamper row #2 summary -> verifyChain MUST detect brokenAtSeq = 2.
    secDb.db.prepare("UPDATE audit_log SET summary_redacted = 'forged' WHERE seq = 2").run();
    const tampered = audit.verifyChain();
    assert.equal(tampered.ok, false);
    assert.equal(tampered.brokenAtSeq, 2);
    assert.match(tampered.reason ?? '', /篡改|校验失败/);

    // Restore row #2 then delete row #2 -> gap detection catches brokenAtSeq = 3.
    secDb.db.prepare('DELETE FROM audit_log WHERE seq = 2').run();
    const gapped = audit.verifyChain();
    assert.equal(gapped.ok, false);
    assert.equal(gapped.brokenAtSeq, 3);
    assert.match(gapped.reason ?? '', /序号不连续/);

    secDb.close();
  } finally {
    removeTempDir(dir);
  }
});

test('高危写接口分类器：覆盖全部 8 类高危路径与版本化写入口', () => {
  const highRiskPaths = [
    '/api/confirm',
    '/api/trade-requests/v1/write/confirm',
    '/api/four-leg/confirm',
    '/api/crossex/leverage',
    '/api/trade-requests/v1/write/crossex/leverage',
    '/api/crossex/balance',
    '/api/trade-requests/v1/write/crossex/balance',
    '/api/apyx/exec/wallet/setup',
    '/api/apyx/exec/wallet/approve',
    '/api/apyx/flash-loop/vault/emergency-pause',
    '/api/apyx/flash-loop/live-test/open',
    '/api/trade-requests/v1/write/apyx/flash-loop/live-test/open',
    '/api/mev/live/start',
    '/api/trade-requests/v1/write/mev/live/start',
    '/api/mev/setup/deploy',
    '/api/security/totp/disable',
    '/api/feishu-alerts/fallback',
    '/api/feishu-alerts/fallback/remove',
    '/api/native-spread/okx-account',
    '/api/risk/kill-switch',
    '/api/risk/l205/quotas',
    '/api/trade-requests/v1/write/risk/l205/quotas',
    '/api/credential-reuse',
  ];
  for (const path of highRiskPaths) {
    assert.ok(classifyHighRiskWrite('POST', path) !== null, `应当识别为高危写接口：${path}`);
  }
  assert.equal(classifyHighRiskWrite('POST', '/api/credential-reuse')?.category, 'wallet_credential');
  assert.equal(classifyHighRiskWrite('GET', '/api/credential-reuse'), null, 'GET 读取复用配置不触发高危二次校验');
  assert.equal(classifyHighRiskWrite('POST', '/api/risk/l205/quotas')?.category, 'risk_quota');
  assert.equal(classifyHighRiskWrite('POST', '/api/crossex/balance')?.category, 'force_unwind');
  assert.equal(classifyHighRiskWrite('POST', '/api/crossex/balance-preview'), null, '一键平衡只读预览不触发高危二次校验');
  assert.equal(classifyHighRiskWrite('POST', '/api/apyx/flash-loop/live-test/open')?.category, 'live_start');
  assert.equal(classifyHighRiskWrite('POST', '/api/apyx/flash-loop/live-test/preview'), null, '循环贷主网实盘试单只读预检不触发高危二次校验');
  assert.equal(classifyHighRiskWrite('GET', '/api/risk/l205/quotas'), null, 'GET 读取 L205 配额不触发高危二次校验');
  assert.equal(classifyHighRiskWrite('GET', '/api/confirm'), null, 'GET 不触发高危二次校验');
  assert.equal(classifyHighRiskWrite('POST', '/api/preview'), null, '只读预览不触发高危二次校验');
  assert.equal(classifyHighRiskWrite('POST', '/api/security/step-up'), null, '签发接口自身不被 step-up 拦截');
});

test('HTTP 全链路集成：2FA 登录、高危写 403 step_up_required、会话绑定、只读令牌全 403、持久化防爆破与审计零泄露', async () => {
  const dir = makeDir();
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_000_000_000;
  let fallbackSaved = 0;

  const makeServer = () => {
    const security = createSecurityRuntime({
      dir,
      password: PASSWORD_HASH,
      now: () => now,
      log() {},
      secrets: {
        exchanges: new Map([['binance', { apiKey: 'NEVER_LEAK_BINANCE_KEY', apiSecret: 'NEVER_LEAK_BINANCE_SECRET' }]]),
      },
    });
    const readTokens = createReadTokens({ dir, now: () => now, log() {} });
    const server = createExecutorServer({
      executor: h.ex,
      accessToken: ACCESS_TOKEN,
      password: PASSWORD_HASH,
      readTokens,
      security: security.bridge,
      views: {
        feishuAlerts: {
          view: () => ({ groups: [] }),
          save: () => ({ ok: true }),
          fallbackView: () => ({ available: true }),
          saveFallback: () => { fallbackSaved += 1; return { saved: true }; },
        },
      },
      log() {},
    });
    return { security, readTokens, server };
  };

  let ctx = makeServer();
  let { base } = await listenServer(ctx.server);

  const postForm = (body: Record<string, string>, headers: Record<string, string> = {}) =>
    fetch(`${base}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      body: new URLSearchParams(body).toString(),
    });

  const postJson = (path: string, cookie: string, body: unknown = {}, extraHeaders: Record<string, string> = {}) =>
    fetch(`${base}${path}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', ...extraHeaders },
      body: JSON.stringify(body),
    });

  try {
    // 1. Before 2FA enabled: single password login works smoothly & high-risk route works smoothly.
    const plainLogin = await postForm({ password: PASSWORD });
    assert.equal(plainLogin.status, 303);
    const cookieA = (plainLogin.headers.get('set-cookie') ?? '').split(';')[0]!;
    assert.equal((await postJson('/api/feishu-alerts/fallback', cookieA, { triggerOnP0: true })).status, 200);
    assert.equal(fallbackSaved, 1);

    // 2. Generate full-scope read-only token and verify ALL /api/security/* endpoints return 403!
    const genRes = await postJson('/api/read-token/generate', cookieA, { name: 'mcp-test', scopes: [...READ_SCOPES] });
    assert.equal(genRes.status, 200);
    const readToken = ((await genRes.json()) as { token: string }).token;
    const securityGetPaths = ['/api/security/status', '/api/security/key-rotation', '/api/security/audit', '/api/security/audit/export?format=json'];
    for (const p of securityGetPaths) {
      const r = await fetch(`${base}${p}`, { headers: { authorization: `Bearer ${readToken}` } });
      assert.equal(r.status, 403, `只读令牌访问 GET ${p} 须为 403`);
    }
    for (const p of ['/api/security/totp/setup', '/api/security/step-up', '/api/security/audit/verify', '/api/security/totp/disable',
      '/api/security/trading-mode/activity', '/api/security/trading-mode/exit']) {
      const r = await fetch(`${base}${p}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${readToken}`, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: '{}',
      });
      assert.equal(r.status, 403, `只读令牌访问 POST ${p} 须为 403`);
    }

    // Missing x-pa-executor header on security POST -> 403 csrf.
    const noCsrf = await fetch(`${base}/api/security/totp/setup`, {
      method: 'POST',
      headers: { cookie: cookieA, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(noCsrf.status, 403);

    // 3. Enroll & confirm 2FA via HTTP API.
    const setupRes = await postJson('/api/security/totp/setup', cookieA, {});
    assert.equal(setupRes.status, 200);
    const setupBody = await setupRes.json() as { secretBase32: string; otpauthUri: string };
    const initCode = generateTotp(setupBody.secretBase32, now);
    const confirmRes = await postJson('/api/security/totp/confirm', cookieA, { code: initCode });
    assert.equal(confirmRes.status, 200);
    const confirmBody = await confirmRes.json() as { enabled: true; recoveryCodes: string[] };
    assert.equal(confirmBody.recoveryCodes.length, 8);

    // 4. With 2FA enabled: high-risk write WITHOUT step-up token -> 403 step_up_required!
    const blockedFallback = await postJson('/api/feishu-alerts/fallback', cookieA, { triggerOnP0: true });
    assert.equal(blockedFallback.status, 403);
    assert.equal(((await blockedFallback.json()) as { code: string }).code, 'step_up_required');

    // Versioned write path also blocked!
    const blockedVersioned = await postJson('/api/trade-requests/v1/write/confirm', cookieA, { requestId: '11111111-1111-4111-8111-111111111111' });
    assert.equal(blockedVersioned.status, 403);
    assert.equal(((await blockedVersioned.json()) as { code: string }).code, 'step_up_required');

    // 5. Issue step-up token bound to session A (via TOTP in next 30s step).
    now += 30_000;
    const stepUpCode = generateTotp(setupBody.secretBase32, now);
    const stepUpRes = await postJson('/api/security/step-up', cookieA, { code: stepUpCode });
    assert.equal(stepUpRes.status, 200);
    const stepUpData = await stepUpRes.json() as { token: string; expiresAt: number; method: string };
    assert.equal(stepUpData.method, 'totp');

    // Replay same TOTP code on step-up must fail (401).
    assert.equal((await postJson('/api/security/step-up', cookieA, { code: stepUpCode })).status, 401);

    // High-risk write WITH session A's step-up token succeeds!
    const allowedFallback = await postJson('/api/feishu-alerts/fallback', cookieA, { triggerOnP0: true }, { [STEP_UP_HEADER]: stepUpData.token });
    assert.equal(allowedFallback.status, 200);
    assert.equal(fallbackSaved, 2);

    // Session B cannot reuse Session A's step-up token!
    const cookieB = await loginCookie(base, ACCESS_TOKEN);
    const crossSession = await postJson('/api/feishu-alerts/fallback', cookieB, { triggerOnP0: true }, { [STEP_UP_HEADER]: stepUpData.token });
    assert.equal(crossSession.status, 403);
    assert.equal(((await crossSession.json()) as { code: string }).code, 'step_up_required');

    // Password-issued step-up token cannot disable 2FA (requires TOTP/recovery)!
    const passStepUp = await postJson('/api/security/step-up', cookieB, { password: PASSWORD });
    assert.equal(passStepUp.status, 200);
    const passToken = ((await passStepUp.json()) as { token: string }).token;
    const disableWithPass = await postJson('/api/security/totp/disable', cookieB, {}, { [STEP_UP_HEADER]: passToken });
    assert.equal(disableWithPass.status, 403);
    assert.equal(((await disableWithPass.json()) as { code: string }).code, 'step_up_required');

    // 6. 2FA Login flow (HTML form + JSON accept).
    const step1Html = await postForm({ password: PASSWORD });
    assert.equal(step1Html.status, 401);
    assert.equal(step1Html.headers.get('x-pa-auth-code'), 'totp_required');
    const html = await step1Html.text();
    assert.match(html, /data-auth-code="totp_required"/);
    assert.match(html, /name="totp"/);
    const challengeMatch = /name="challenge" value="([^"]+)"/.exec(html);
    assert.ok(challengeMatch?.[1], 'HTML 表单应包含 challenge');

    now += 30_000;
    const loginTotp = generateTotp(setupBody.secretBase32, now);
    const step2Ok = await postForm({ challenge: challengeMatch[1], totp: loginTotp });
    assert.equal(step2Ok.status, 303);
    assert.ok(step2Ok.headers.get('set-cookie'));

    // JSON totp_required + one-time recovery code login.
    const step1Json = await postForm({ password: PASSWORD }, { accept: 'application/json' });
    assert.equal(step1Json.status, 401);
    const chJson = await step1Json.json() as { code: string; challenge: string };
    assert.equal(chJson.code, 'totp_required');
    const recLogin = await postForm({ challenge: chJson.challenge, totp: confirmBody.recoveryCodes[0]! });
    assert.equal(recLogin.status, 303);

    // 7. Trigger persistent lockout, restart server, verify lockout STILL enforced, then unlock via access-url!
    for (let i = 0; i < FREE_FAILURES; i++) {
      assert.equal((await postForm({ password: `wrong-pass-${i}` })).status, 401);
    }
    assert.equal((await postForm({ password: PASSWORD })).status, 429);

    await closeServer(ctx.server);
    ctx.security.close();
    ctx = makeServer();
    ({ base } = await listenServer(ctx.server));

    assert.equal((await postForm({ password: PASSWORD })).status, 429, '重启后防爆破锁定仍然生效');
    const unlock = await fetch(`${base}/login?token=${ACCESS_TOKEN}`, { redirect: 'manual' });
    assert.equal(unlock.status, 303);
    const cookieC = (unlock.headers.get('set-cookie') ?? '').split(';')[0]!;
    assert.equal((await postForm({ password: PASSWORD }, { accept: 'application/json' })).status, 401, 'access-url 已解除 429 锁定');

    // 8. Verify audit log integrity & ZERO leakage of secrets across all recorded HTTP actions!
    const auditRes = await fetch(`${base}/api/security/audit?limit=100`, { headers: { cookie: cookieC } });
    assert.equal(auditRes.status, 200);
    const auditJson = await auditRes.json() as { items: unknown[]; chain: { ok: boolean; checkedCount: number } };
    assert.equal(auditJson.chain.ok, true);
    assert.ok(auditJson.chain.checkedCount >= 10);
    const serialized = JSON.stringify(auditJson);
    for (const secret of [
      PASSWORD,
      ACCESS_TOKEN,
      setupBody.secretBase32,
      stepUpData.token,
      passToken,
      readToken,
      confirmBody.recoveryCodes[0]!,
      'NEVER_LEAK_BINANCE_KEY',
      'NEVER_LEAK_BINANCE_SECRET',
    ]) {
      assert.ok(!serialized.includes(secret), `审计流水响应不得包含敏感值：${secret}`);
    }

    // 9. Issue a fresh step-up token on cookieC, advance clock > 5 min to verify expiry -> 403 step_up_required,
    //    then issue a new TOTP step-up token to disable 2FA -> 200!
    now += 30_000;
    const expireTestCode = generateTotp(setupBody.secretBase32, now);
    const expireStepUpRes = await postJson('/api/security/step-up', cookieC, { code: expireTestCode });
    assert.equal(expireStepUpRes.status, 200);
    const expiringToken = ((await expireStepUpRes.json()) as { token: string }).token;
    now += 6 * 60_000;
    const expiredWrite = await postJson('/api/feishu-alerts/fallback', cookieC, { triggerOnP0: true }, { [STEP_UP_HEADER]: expiringToken });
    assert.equal(expiredWrite.status, 403);
    assert.equal(((await expiredWrite.json()) as { code: string }).code, 'step_up_required');

    const disableTotpCode = generateTotp(setupBody.secretBase32, now);
    const freshStepUp = await postJson('/api/security/step-up', cookieC, { code: disableTotpCode, scope: 'disable' });
    assert.equal(freshStepUp.status, 200);
    const freshToken = ((await freshStepUp.json()) as { token: string }).token;
    const disabled = await postJson('/api/security/totp/disable', cookieC, {}, { [STEP_UP_HEADER]: freshToken });
    assert.equal(disabled.status, 200);
    assert.equal(existsSync(join(dir, TOTP_FILE)), false);
  } finally {
    await closeServer(ctx.server);
    ctx.security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('密钥与热钱包轮换追踪：元数据自动发现、超期按周期去重飞书提醒、标记已轮换与敏感文本拒收', () => {
  const dir = makeDir();
  let runtime: ReturnType<typeof createSecurityRuntime> | undefined;
  try {
    let now = Date.UTC(2026, 0, 1);
    const DAY = 86_400_000;

    // Seed fake non-secret asset.sqlite connections table + apyx-wallet.json file.
    const assetDb = new DatabaseSync(join(dir, 'asset.sqlite'));
    assetDb.exec('CREATE TABLE connections (exchange TEXT PRIMARY KEY NOT NULL, encrypted TEXT NOT NULL, updated_at TEXT NOT NULL);');
    assetDb.prepare('INSERT INTO connections VALUES (?, ?, ?)').run('binance', 'CIPHER_MUST_NEVER_BE_READ', new Date(now - 95 * DAY).toISOString());
    assetDb.close();
    writeFileSync(join(dir, 'apyx-wallet.json'), '{"mode":"vault"}', { mode: 0o600 });

    runtime = createSecurityRuntime({
      dir,
      now: () => now,
      secrets: {
        exchanges: new Map([['okx', { apiKey: 'SECRET_OKX_API_KEY', apiSecret: 'SECRET_OKX_API_SECRET' }]]),
        mev: { rpcUrl: 'https://eth.example', privateKey: `0x${'11'.repeat(32)}` },
      },
      log() {},
    });

    // Pre-seed retired cex-wick rotation rows: must stay untouched on disk for lossless rollback,
    // while remaining hidden from view() and producing zero dueReminders().
    runtime.database.db.prepare(`
      INSERT INTO key_rotation_records (
        id, kind, label, source, created_at, last_rotated_at, cycle_days,
        last_reminded_at, last_reminded_cycle, note, updated_at
      ) VALUES (?, 'api_key', '已下线接针 Gate Key', 'secrets.json', ?, ?, 90, NULL, NULL, NULL, ?)
    `).run('secrets:cex-wick:gate', now - 200 * DAY, now - 200 * DAY, now - 200 * DAY);

    const view1 = runtime.keyRotation.view();
    assert.equal(view1.items.some(i => i.id === 'secrets:cex-wick:gate'), false, '已下线模块历史轮换行须在视图中静默隐藏');
    const persistedLegacy = runtime.database.db.prepare("SELECT count(*) AS cnt FROM key_rotation_records WHERE id = 'secrets:cex-wick:gate'").get() as { cnt: number };
    assert.equal(persistedLegacy.cnt, 1, '已下线模块历史轮换行须保留在库内支持无损回滚');
    assert.ok(view1.items.some(i => i.id === 'asset:conn:binance' && i.overdue), '超过 90 天的资产账本连接应标记超期');
    assert.ok(view1.items.some(i => i.id === 'wallet:apyx:cow' && i.kind === 'hot_wallet'));
    assert.ok(view1.items.some(i => i.id === 'wallet:mev:local' && i.kind === 'hot_wallet'));
    assert.ok(view1.items.some(i => i.id === 'secrets:oil:okx' && i.kind === 'api_key'));
    const viewStr = JSON.stringify(view1);
    assert.ok(!viewStr.includes('SECRET_OKX_API_KEY') && !viewStr.includes('CIPHER_MUST_NEVER_BE_READ') && !viewStr.includes('11'.repeat(32)));

    // Failed send must NOT consume reminder dedup state!
    assert.throws(() => runtime!.keyRotation.dueReminders(() => { throw new Error('feishu down'); }), /feishu down/);
    const sent: string[] = [];
    const firstBatch = runtime.keyRotation.dueReminders(text => sent.push(text));
    assert.equal(firstBatch.length, 1);
    assert.match(firstBatch[0]!, /密钥轮换提醒/);
    assert.equal(runtime.keyRotation.dueReminders(text => sent.push(text)).length, 0, '同周期不重复推送');

    // Mark rotated clears overdue & resets dedup state.
    const afterRotate = runtime.keyRotation.markRotated({ id: 'asset:conn:binance' });
    const binanceItem = afterRotate.items.find(i => i.id === 'asset:conn:binance')!;
    assert.equal(binanceItem.overdue, false);
    assert.equal(binanceItem.ageDays, 0);

    // Advance 91 days -> both rotated binance API key and okx API key (90d cycle) become overdue once!
    now += 91 * DAY;
    assert.equal(runtime.keyRotation.dueReminders(text => sent.push(text)).length, 2);
    assert.equal(runtime.keyRotation.dueReminders(text => sent.push(text)).length, 0);

    // Reject raw private key in manual label/note.
    assert.throws(
      () => runtime!.keyRotation.registerManual({ label: `wallet 0x${'ff'.repeat(32)}`, kind: 'hot_wallet' }),
      /禁止录入私钥/,
    );
    const added = runtime.keyRotation.registerManual({ label: 'Gate 备用子账户（尾号 4f2a）', kind: 'api_key', cycleDays: 180 });
    const manualItem = added.items.find(i => i.manual)!;
    assert.equal(manualItem.cycleDays, 180);
    runtime.keyRotation.removeManual(manualItem.id);
    assert.equal(runtime.keyRotation.view().items.some(i => i.id === manualItem.id), false);
  } finally {
    runtime?.close();
    removeTempDir(dir);
  }
});

test('脱敏函数与前端纯逻辑辅助函数：redactAuditText、筛选 URL、周期校验与内存 Step-Up 缓存', () => {
  const cleaned = redactAuditText('Bearer abc12345 password=mySecret123 https://user:pass@example.com/secret?x=1');
  assert.ok(!cleaned.includes('abc12345') && !cleaned.includes('mySecret123') && !cleaned.includes('example.com'));

  const url = buildAuditQueryUrl({ ...DEFAULT_AUDIT_FILTERS, q: 'step_up', action: 'security', outcome: 'denied', window: '24h' }, { nowMs: 100_000_000, before: 42, limit: 25 });
  assert.match(url, /q=step_up/);
  assert.match(url, /action=security/);
  assert.match(url, /outcome=denied/);
  assert.match(url, /before=42/);
  assert.match(url, /limit=25/);

  assert.match(buildAuditExportUrl(DEFAULT_AUDIT_FILTERS, 'csv'), /\/api\/security\/audit\/export\?format=csv/);
  assert.equal(shortHash('abcdef1234567890', 8), 'abcdef12…');
  assert.equal(shortHash(null), '—');
  assert.equal(rotationStatus({ overdue: true, warnSoon: false, daysUntilDue: -3 }).label, '已超期 3 天');
  assert.equal(rotationStatus({ overdue: false, warnSoon: true, daysUntilDue: 5 }).label, '剩余 5 天');
  assert.deepEqual(validateCycleDaysInput('90', '周期'), { value: 90 });
  assert.ok('error' in validateCycleDaysInput('3', '周期'));
  assert.ok('error' in validateCycleDaysInput('999', '周期'));

  clearCachedStepUp();
  setCachedStepUp('tps_test', 2000, 'totp');
  assert.equal(getCachedStepUp(1500)?.token, 'tps_test');
  assert.equal(getCachedStepUp(2000), null);
});

test('未开启 2FA 时开启密码二次校验开关：无密码环境防自锁拒绝 400，有密码环境生效并要求密码 step-up', async () => {
  const dirNoPass = makeDir('tp-sec-nopass-');
  const h1 = createHarness();
  bindAccounts(h1.ex);
  const rtNoPass = createSecurityRuntime({ dir: dirNoPass, password: null, log() {} });
  const srv1 = createExecutorServer({ executor: h1.ex, accessToken: 'tok-nopass', security: rtNoPass.bridge, log() {} });
  const { base: base1 } = await listenServer(srv1);
  try {
    const cookie1 = await loginCookie(base1, 'tok-nopass');
    const badToggle = await fetch(`${base1}/api/security/settings`, {
      method: 'POST',
      headers: { cookie: cookie1, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ requireStepUpWithout2fa: true }),
    });
    assert.equal(badToggle.status, 400);
    assert.equal(((await badToggle.json()) as { code: string }).code, 'step_up_no_factor');
  } finally {
    await closeServer(srv1);
    rtNoPass.close();
    h1.dispose();
    removeTempDir(dirNoPass);
  }

  const dirPass = makeDir('tp-sec-passonly-');
  const h2 = createHarness();
  bindAccounts(h2.ex);
  const rtPass = createSecurityRuntime({ dir: dirPass, password: PASSWORD_HASH, log() {} });
  const srv2 = createExecutorServer({
    executor: h2.ex,
    accessToken: 'tok-pass',
    password: PASSWORD_HASH,
    security: rtPass.bridge,
    views: { feishuAlerts: { view: () => ({}), save: () => ({}), saveFallback: () => ({ ok: true }) } },
    log() {},
  });
  const { base: base2 } = await listenServer(srv2);
  try {
    const cookie2 = await loginCookie(base2, 'tok-pass');
    const enableRes = await fetch(`${base2}/api/security/settings`, {
      method: 'POST',
      headers: { cookie: cookie2, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ requireStepUpWithout2fa: true }),
    });
    assert.equal(enableRes.status, 200);

    // High-risk write without step-up -> 403 step_up_required
    const blocked = await fetch(`${base2}/api/feishu-alerts/fallback`, {
      method: 'POST',
      headers: { cookie: cookie2, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: '{}',
    });
    assert.equal(blocked.status, 403);
    assert.equal(((await blocked.json()) as { code: string }).code, 'step_up_required');

    // Step-up with login password -> 200, then high-risk write succeeds
    const stepUpRes = await fetch(`${base2}/api/security/step-up`, {
      method: 'POST',
      headers: { cookie: cookie2, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ password: PASSWORD }),
    });
    assert.equal(stepUpRes.status, 200);
    const { token } = await stepUpRes.json() as { token: string };
    const allowed = await fetch(`${base2}/api/feishu-alerts/fallback`, {
      method: 'POST',
      headers: { cookie: cookie2, 'content-type': 'application/json', 'x-pa-executor': '1', [STEP_UP_HEADER]: token },
      body: '{}',
    });
    assert.equal(allowed.status, 200);
  } finally {
    await closeServer(srv2);
    rtPass.close();
    h2.dispose();
    removeTempDir(dirPass);
  }
});

test('standalone createKeyRotationTracker 与 standalone createAuditLogStore 兼容独立使用', () => {
  const dir = makeDir();
  try {
    const db = openSecurityDatabase(dir);
    const tracker = createKeyRotationTracker(db.db);
    tracker.syncDiscovered([{ id: 'custom:1', kind: 'api_key', label: '测试 Key', source: 'test', createdAt: Date.now() }]);
    assert.equal(tracker.view().summary.total, 1);
    db.close();
  } finally {
    removeTempDir(dir);
  }
});

test('P0-1: TOTP 异步 scrypt 窗口 L207 并发与外部删档保护（绝不复活 totp.json 或写坏文件）', async () => {
  const dir = makeDir('tp-sec-p01-');
  try {
    let now = 1_700_100_000_000;
    const mgr = openTotpManager({ dir, now: () => now, log() {} });
    const totpPath = join(dir, TOTP_FILE);

    // 1. regenerateRecoveryCodes 异步窗口内外部删档 -> 409 拒写，且绝不把 totp.json 写回磁盘。
    const s1 = mgr.beginSetup('sess-a');
    await mgr.confirmSetup('sess-a', generateTotp(s1.secretBase32, now));
    assert.equal(existsSync(totpPath), true);
    const regenWhileDeleted = mgr.regenerateRecoveryCodes();
    rmSync(totpPath, { force: true });
    await assert.rejects(regenWhileDeleted, (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /已关闭|已被移除/);
      return true;
    });
    assert.equal(existsSync(totpPath), false, '异步窗口删档后不得复活 totp.json');

    // 2. regenerateRecoveryCodes 与并发 disable() 竞态 -> 409 拒写且磁盘保持已删除状态。
    now += 30_000;
    const s2 = mgr.beginSetup('sess-b');
    const c2 = await mgr.confirmSetup('sess-b', generateTotp(s2.secretBase32, now));
    const regenWhileDisabled = mgr.regenerateRecoveryCodes();
    mgr.disable();
    await assert.rejects(regenWhileDisabled, /已关闭|已被移除/);
    assert.equal(existsSync(totpPath), false, '并发关闭后不得写回无字段半成品 JSON');

    // 3. regenerateRecoveryCodes 异步窗口内密钥被并发轮换 -> 409 totp_changed。
    now += 30_000;
    const s3 = mgr.beginSetup('sess-c');
    await mgr.confirmSetup('sess-c', generateTotp(s3.secretBase32, now));
    const parsed3 = JSON.parse(readFileSync(totpPath, 'utf8')) as Record<string, unknown>;
    const regenWhileRotated = mgr.regenerateRecoveryCodes();
    const otherSecret = encodeBase32(Buffer.from('98765432109876543210', 'ascii'));
    writeFileSync(totpPath, JSON.stringify({ ...parsed3, secretBase32: otherSecret }), { mode: 0o600 });
    await assert.rejects(regenWhileRotated, /发生变更/);

    // 4. verify(recoveryCode) 异步 scrypt 窗口内并发 disable() -> 返回 disabled 且不复活 totp.json。
    mgr.disable();
    now += 30_000;
    const s4 = mgr.beginSetup('sess-d');
    const c4 = await mgr.confirmSetup('sess-d', generateTotp(s4.secretBase32, now));
    const verifyWhileDisabled = mgr.verify(c4.recoveryCodes[0]!);
    mgr.disable();
    assert.deepEqual(await verifyWhileDisabled, { ok: false, reason: 'disabled' });
    assert.equal(existsSync(totpPath), false);
    assert.equal(c2.recoveryCodes.length, 8);

    // 5. confirmSetup 异步 scrypt 窗口内待绑定会话被旋转 -> 409 拒写且不落盘。
    now += 30_000;
    const s5 = mgr.beginSetup('sess-e');
    const confirmWhileRotated = mgr.confirmSetup('sess-e', generateTotp(s5.secretBase32, now));
    mgr.beginSetup('sess-e');
    await assert.rejects(confirmWhileRotated, /已变更|已过期/);
    assert.equal(existsSync(totpPath), false);

    // 6. confirmSetup 异步 scrypt 窗口内外部写入损坏 totp.json -> 500 拒写且不覆盖磁盘文件。
    now += 30_000;
    const s6 = mgr.beginSetup('sess-f');
    const confirmWhileCorrupted = mgr.confirmSetup('sess-f', generateTotp(s6.secretBase32, now));
    writeFileSync(totpPath, '{corrupt', { mode: 0o600 });
    await assert.rejects(confirmWhileCorrupted, /totp\.json 异常/);
    assert.equal(readFileSync(totpPath, 'utf8'), '{corrupt');
  } finally {
    removeTempDir(dir);
  }
});

test('P0-2: totp.json 异常时已登录会话高危写、关闭 2FA 与 step-up 签发全量 fail-closed', async () => {
  const dir = makeDir('tp-sec-p02-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_200_000_000;
  let fallbackSaved = 0;
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    views: {
      feishuAlerts: {
        view: () => ({ groups: [] }),
        save: () => ({ ok: true }),
        saveFallback: () => { fallbackSaved += 1; return { saved: true }; },
      },
    },
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, ACCESS_TOKEN);
    const postJson = (path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', ...extra },
        body: JSON.stringify(body),
      });

    // Enable 2FA and mint a valid TOTP step-up token first.
    const setupRes = await postJson('/api/security/totp/setup');
    const { secretBase32 } = await setupRes.json() as { secretBase32: string };
    assert.equal((await postJson('/api/security/totp/confirm', { code: generateTotp(secretBase32, now) })).status, 200);
    now += 30_000;
    const stepUpRes = await postJson('/api/security/step-up', { code: generateTotp(secretBase32, now) });
    assert.equal(stepUpRes.status, 200);
    const { token: validToken } = await stepUpRes.json() as { token: string };

    // Corrupt totp.json on disk while session + step-up token are already alive.
    const totpPath = join(dir, TOTP_FILE);
    writeFileSync(totpPath, '{corrupted_json', { mode: 0o600 });

    // Status exposes loadError and keeps stepUp.active = true (fail-closed).
    const statusRes = await fetch(`${base}/api/security/status`, { headers: { cookie } });
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json() as { totp: { enabled: boolean; loadError: string | null }; stepUp: { active: boolean } };
    assert.equal(statusBody.totp.enabled, false);
    assert.ok(statusBody.totp.loadError !== null);
    assert.equal(statusBody.stepUp.active, true);

    // High-risk writes MUST be rejected even with a previously valid step-up token.
    const blockedFallback = await postJson('/api/feishu-alerts/fallback', { triggerOnP0: true }, { [STEP_UP_HEADER]: validToken });
    assert.equal(blockedFallback.status, 403);
    const fallbackErr = await blockedFallback.json() as { code: string; message: string };
    assert.equal(fallbackErr.code, 'step_up_required');
    assert.match(fallbackErr.message, /totp\.json/);
    assert.equal(fallbackSaved, 0);

    const blockedDisable = await postJson('/api/security/totp/disable', {}, { [STEP_UP_HEADER]: validToken });
    assert.equal(blockedDisable.status, 403);
    assert.equal(((await blockedDisable.json()) as { code: string }).code, 'step_up_required');

    const blockedSettings = await postJson('/api/security/settings', { requireStepUpWithout2fa: false }, { [STEP_UP_HEADER]: validToken });
    assert.equal(blockedSettings.status, 403);
    assert.equal(((await blockedSettings.json()) as { code: string }).code, 'step_up_required');

    // Step-up issuance MUST also fail-closed with 500 totp_file_invalid (both password & TOTP).
    const issueWithPass = await postJson('/api/security/step-up', { password: PASSWORD });
    assert.equal(issueWithPass.status, 500);
    assert.equal(((await issueWithPass.json()) as { code: string }).code, 'totp_file_invalid');

    // Operator removes corrupt totp.json -> fail-closed lifts cleanly.
    rmSync(totpPath, { force: true });
    const recoveredStatus = await (await fetch(`${base}/api/security/status`, { headers: { cookie } })).json() as {
      totp: { loadError: string | null };
      stepUp: { active: boolean };
    };
    assert.equal(recoveredStatus.totp.loadError, null);
    assert.equal(recoveredStatus.stepUp.active, false);
    assert.equal((await postJson('/api/feishu-alerts/fallback', { triggerOnP0: true })).status, 200);
    assert.equal(fallbackSaved, 1);
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('P0-3: 高危写接口精确匹配资产账本、Var/Lighter commands/v1/* 与原油规则真实路径', () => {
  const realHighRiskPaths = [
    // Asset real paths (src/asset/http.ts)
    '/api/asset/connections',
    '/api/asset/connections/delete',
    '/api/asset/aster-accounts/add',
    '/api/asset/aster-accounts/edit',
    '/api/asset/aster-accounts/delete',
    '/api/asset/evm-wallets/key',
    '/api/asset/evm-wallets/key/delete',
    '/api/asset/evm-wallets/add',
    '/api/asset/evm-wallets/edit',
    '/api/asset/evm-wallets/delete',
    // Var/Lighter DEX real command & legacy paths (src/dex/trade-commands.ts)
    '/api/varlighter/commands/v1/live-settings',
    '/api/varlighter/live/settings',
    '/api/varlighter/commands/v1/live-close',
    '/api/varlighter/live/close',
    '/api/varlighter/commands/v1/live-resume',
    '/api/varlighter/commands/v1/scalp-config',
    '/api/varlighter/commands/v1/scalp-close',
    '/api/varlighter/commands/v1/scalp-resume',
    '/api/varlighter/commands/v1/maker-config',
    '/api/varlighter/commands/v1/maker-stop',
    '/api/varlighter/maker/stop',
    '/api/varlighter/commands/v1/arb-config',
    '/api/varlighter/commands/v1/pair-mode',
    '/api/varlighter/commands/v1/order-bench-start',
    '/api/varlighter/commands/v1/order-bench-stop',
    // Oil rules real paths (src/oil/module-http.ts) + versioned write wrapper
    '/api/oil/rules/11111111-1111-4111-8111-111111111111/live',
    '/api/oil/rules/11111111-1111-4111-8111-111111111111/start',
    '/api/oil/rules/11111111-1111-4111-8111-111111111111/enable',
    '/api/trade-requests/v1/write/oil/rules/11111111-1111-4111-8111-111111111111/live',
    '/api/trade-requests/v1/write/varlighter/commands/v1/live-close',
  ];
  for (const path of realHighRiskPaths) {
    assert.ok(classifyHighRiskWrite('POST', path) !== null, `应当识别真实高危路径：${path}`);
  }
  // Removed bogus paths & non-high-risk routes must NOT match.
  for (const nonMatch of [
    '/api/asset/disconnect',
    '/api/asset/evm-key',
    '/api/asset/aster-account',
    '/api/asset/sync',
    '/api/asset/evm-wallets/refresh',
    '/api/oil/rules/11111111-1111-4111-8111-111111111111/observe',
  ]) {
    assert.equal(classifyHighRiskWrite('POST', nonMatch), null, `不应误匹配路径：${nonMatch}`);
  }
});

test('P1-1: 审计链 outcome 非法值篡改检出与 JSON 引号形态/secretBase32 全量脱敏', () => {
  const dir = makeDir('tp-sec-p11-');
  try {
    const secDb = openSecurityDatabase(dir);
    const audit = createAuditLogStore(secDb.db);
    const errRow = audit.append({
      sessionId: 'sess-p11',
      ip: '127.0.0.1',
      method: 'POST',
      path: '/api/confirm',
      summary: '上游返回错误',
      outcome: 'error',
      statusCode: 500,
    });
    assert.equal(audit.verifyChain().ok, true);

    // Tamper outcome from 'error' -> 'forged': verifyChain MUST NOT normalize it back to 'error'!
    secDb.db.prepare("UPDATE audit_log SET outcome = 'forged' WHERE seq = ?").run(errRow.seq);
    const tampered = audit.verifyChain();
    assert.equal(tampered.ok, false);
    assert.equal(tampered.brokenAtSeq, errRow.seq);
    assert.match(tampered.reason ?? '', /outcome|非法|篡改/);

    // Redact JSON quoted keys, arrays, secretBase32, step_up_token.
    const rawJson = JSON.stringify({
      password: 'json-pass-999',
      apiKey: 'json-apikey-888',
      apiSecret: 'json-apisecret-777',
      secretBase32: 'JBSWY3DPEHPK3PXP',
      totpSecret: 'MZXW6YTBOI222222',
      recoveryCodes: ['ABCD-EFGH', 'JKLM-NPQR'],
    });
    const scrubbed = redactAuditText(`${rawJson} secretBase32=NBSWY3DPFQQHO33SNRSCC step_up_token=raw-step-val-555`, 600);
    for (const secret of [
      'json-pass-999',
      'json-apikey-888',
      'json-apisecret-777',
      'JBSWY3DPEHPK3PXP',
      'MZXW6YTBOI222222',
      'ABCD-EFGH',
      'JKLM-NPQR',
      'NBSWY3DPFQQHO33SNRSCC',
      'raw-step-val-555',
    ]) {
      assert.ok(!scrubbed.includes(secret), `JSON/键值对脱敏泄露敏感原值：${secret} -> ${scrubbed}`);
    }
    secDb.close();
  } finally {
    removeTempDir(dir);
  }
});

test('P2-1 & P2-2: 审计链短缓存定时过期（不被高频写入无限延后）与错 access-url 限速防审计洪泛', async () => {
  const dir = makeDir('tp-sec-p2-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_300_000_000;
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    // P2-1: cachedChainStatus stays fast within 30s, but continuous appends MUST NOT delay 30s full re-verify.
    security.audit.append({ sessionId: null, ip: '127.0.0.1', method: 'POST', path: '/api/ping', summary: 'e1', statusCode: 200 });
    const initial = security.audit.cachedChainStatus(30_000);
    assert.equal(initial.ok, true);
    assert.equal(initial.verifiedAt, now);

    // Out-of-band SQLite tamper on row #1, then append new rows within 30s window.
    now += 10_000;
    const rawDb = new DatabaseSync(join(dir, 'security-audit.sqlite'));
    try {
      rawDb.prepare("UPDATE audit_log SET summary_redacted = 'silent-tamper' WHERE seq = 1").run();
    } finally {
      rawDb.close();
    }
    security.audit.append({ sessionId: null, ip: '127.0.0.1', method: 'POST', path: '/api/ping', summary: 'e2', statusCode: 200 });
    const cachedWithinTtl = security.audit.cachedChainStatus(30_000);
    assert.equal(cachedWithinTtl.ok, true, '30s 缓存窗口内状态查询不重复全表扫描');
    assert.equal(cachedWithinTtl.verifiedAt, 1_700_300_000_000, '增量追加不得刷新最近全量核验时间');

    // Advance past 30s from original verifyChain -> cachedChainStatus MUST expire and detect tampering!
    now += 25_000;
    const expiredCheck = security.audit.cachedChainStatus(30_000);
    assert.equal(expiredCheck.ok, false);
    assert.equal(expiredCheck.brokenAtSeq, 1);

    // P2-2: Repeated wrong GET /login?token= hits 429 and stops appending audit entries while locked.
    for (let i = 0; i < FREE_FAILURES; i++) {
      const r = await fetch(`${base}/login?token=wrong-${i}`, { redirect: 'manual' });
      assert.equal(r.status, 401);
    }
    const countBeforeLock = security.audit.head().totalEntries;
    for (let i = 0; i < 4; i++) {
      const r = await fetch(`${base}/login?token=flood-${i}`, { redirect: 'manual' });
      assert.equal(r.status, 429, '连续错误 access-url 应触发 429 退避锁定');
    }
    assert.equal(security.audit.head().totalEntries, countBeforeLock, '429 锁定期间不得被错链接洪泛审计表');

    // Valid access-url still unlocks immediately and restores normal 401 on subsequent bad tokens.
    const unlock = await fetch(`${base}/login?token=${ACCESS_TOKEN}`, { redirect: 'manual' });
    assert.equal(unlock.status, 303);
    const afterUnlock = await fetch(`${base}/login?token=still-wrong`, { redirect: 'manual' });
    assert.equal(afterUnlock.status, 401);
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('L205 配额写入口 POST /api/risk/l205/quotas 纳管高危二次校验（拦截与放行）', async () => {
  const dir = makeDir('tp-sec-l205-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_400_000_000;
  let quotaWrites = 0;
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    views: {
      l205: {
        snapshot: () => ({ quotas: [] }),
        updateQuota: payload => {
          quotaWrites += 1;
          return { ok: true, saved: payload };
        },
      },
    },
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, ACCESS_TOKEN);
    const postJson = (path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', ...extra },
        body: JSON.stringify(body),
      });

    // Enable 2FA first.
    const setupRes = await postJson('/api/security/totp/setup');
    const { secretBase32 } = await setupRes.json() as { secretBase32: string };
    assert.equal((await postJson('/api/security/totp/confirm', { code: generateTotp(secretBase32, now) })).status, 200);

    // GET /api/risk/l205 remains unblocked.
    assert.equal((await fetch(`${base}/api/risk/l205`, { headers: { cookie } })).status, 200);

    // POST /api/risk/l205/quotas without x-pa-stepup-token MUST be blocked with 403 step_up_required (risk_quota).
    const blocked = await postJson('/api/risk/l205/quotas', { venue: 'binance', maxMarginPct: 60 });
    assert.equal(blocked.status, 403);
    const blockedBody = await blocked.json() as { code: string; category: string; methods: string[] };
    assert.equal(blockedBody.code, 'step_up_required');
    assert.equal(blockedBody.category, 'risk_quota');
    assert.ok(blockedBody.methods.includes('totp'));
    assert.equal(quotaWrites, 0, '未通过二次校验前不得执行配额写入处理器');

    // Issue TOTP step-up token and replay POST /api/risk/l205/quotas -> 200 allowed.
    now += 30_000;
    const stepUpRes = await postJson('/api/security/step-up', { code: generateTotp(secretBase32, now), scope: 'risk' });
    assert.equal(stepUpRes.status, 200);
    const { token } = await stepUpRes.json() as { token: string };
    const allowed = await postJson('/api/risk/l205/quotas', { venue: 'binance', maxMarginPct: 60 }, { [STEP_UP_HEADER]: token });
    assert.equal(allowed.status, 200);
    assert.equal(quotaWrites, 1);
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('前端 step-up-client 单飞协调、方法收窄、取消保留 requestId 与 fail-closed 挑战解析', async () => {
  let now = 1_000;
  const client = createStepUpClient({ now: () => now, hasDocument: () => true });
  const prompts: Array<ReturnType<typeof Object> | null> = [];
  let latestPrompt: { id: number; labels: readonly string[]; methods: readonly ('totp' | 'password')[]; pendingCount: number } | null = null;
  const detach = client.attachStepUpHost(prompt => {
    prompts.push(prompt);
    latestPrompt = prompt;
  });

  // 1. Fail-closed empty methods -> unrecoverable (prevents modal loop on totp.json corruption).
  assert.deepEqual(
    parseStepUpChallenge({ code: 'step_up_required', methods: [], message: 'totp.json 状态异常' }, 'fallback'),
    { kind: 'unrecoverable' },
  );
  const parsedOk = parseStepUpChallenge(
    { code: 'step_up_required', category: 'emergency_stop', label: '急停', methods: ['totp', 'password'], message: '请校验' },
    'fallback',
  );
  assert.equal(parsedOk.kind, 'challenge');
  assert.deepEqual(parsedOk.challenge.methods, ['totp', 'password']);
  assert.equal(parseStepUpLockSeconds('二次校验失败次数过多，请 45 秒后再试', 429), 45);
  assert.equal(parseStepUpLockSeconds('验证码无效，已锁定 30 秒', 401), 30);
  assert.equal(parseStepUpLockSeconds('其他错误', 429), 30);
  assert.equal(methodSatisfies('recovery', ['totp']), true);
  assert.equal(methodSatisfies('password', ['totp']), false);

  // 2. Concurrent high-risk writes share ONE modal flight, merge labels, and narrow methods to ['totp'].
  const p1 = client.requestStepUp({ category: 'emergency_stop', label: '急停', methods: ['totp', 'password'], message: '急停需验证' });
  const firstId = latestPrompt!.id;
  const p2 = client.requestStepUp({ category: 'security_policy', label: '关闭 2FA', methods: ['totp'], message: '关闭 2FA 需 TOTP' });
  assert.equal(latestPrompt!.id, firstId, '并发请求必须复用同一单飞弹窗');
  assert.equal(latestPrompt!.pendingCount, 2);
  assert.deepEqual(latestPrompt!.labels, ['急停', '关闭 2FA']);
  assert.deepEqual(latestPrompt!.methods, ['totp']);

  client.completeStepUp({ token: 'tps_single_flight_ok', expiresAt: 5_000, method: 'totp' });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.token, 'tps_single_flight_ok');
  assert.equal(r2.token, 'tps_single_flight_ok');
  assert.equal(latestPrompt, null);
  assert.equal(client.getStepUpToken(4_999)?.token, 'tps_single_flight_ok');
  assert.equal(client.getStepUpToken(5_000), null, '到期后自动清空内存令牌');

  // 3. User cancel throws StepUpCancelledError (no numeric status) -> RequestIds keeps original requestId (L229).
  const ids = new RequestIds(() => 'req-fixed-id-1');
  const seenIds: string[] = [];
  const cancelledRun = ids.run('ks', 'fp', async requestId => {
    seenIds.push(requestId);
    const pending = client.requestStepUp({ category: 'emergency_stop', label: '急停', methods: ['totp'] });
    client.cancelStepUp();
    return pending;
  });
  await assert.rejects(cancelledRun, (err: unknown) => err instanceof StepUpCancelledError && err.code === 'step_up_cancelled');
  assert.equal(ids.idFor('ks', 'fp'), 'req-fixed-id-1', '取消二次校验后必须保留原 requestId');
  assert.deepEqual(seenIds, ['req-fixed-id-1']);

  // 4. Per-waiter AbortSignal cancels only that waiter and closes modal when last waiter aborts.
  const ac1 = new AbortController();
  const ac2 = new AbortController();
  const w1 = client.requestStepUp({ methods: ['totp'] }, ac1.signal);
  const w2 = client.requestStepUp({ methods: ['totp'] }, ac2.signal);
  assert.equal(latestPrompt!.pendingCount, 2);
  ac1.abort(new Error('caller1-aborted'));
  await assert.rejects(w1, /caller1-aborted/);
  assert.equal(latestPrompt!.pendingCount, 1);
  ac2.abort(new Error('caller2-aborted'));
  await assert.rejects(w2, /caller2-aborted/);
  assert.equal(latestPrompt, null);

  // 5. Session invalidation clears cached token and rejects any open flight; stale flightId completions MUST be ignored.
  client.setStepUpToken('tps_live', 10_000, 'password');
  const w3 = client.requestStepUp({ methods: ['totp'] });
  const invalidatedId = latestPrompt!.id;
  client.invalidateStepUpSession(new Error('session-expired'));
  await assert.rejects(w3, /session-expired/);
  assert.equal(client.getStepUpToken(1_500), null);
  assert.equal(latestPrompt, null);
  assert.equal(
    client.completeStepUp({ token: 'tps_stale_late', expiresAt: 99_999, method: 'totp' }, invalidatedId),
    false,
    '会话失效后的迟到 completeStepUp(flightId) 不得复活令牌',
  );
  assert.equal(client.getStepUpToken(1_500), null);

  // Stale flightId cancel/fail MUST NOT disturb a newer flight.
  const w4 = client.requestStepUp({ methods: ['totp'] });
  const freshId = latestPrompt!.id;
  client.cancelStepUp('stale', invalidatedId);
  client.failStepUp(new Error('stale'), invalidatedId);
  assert.equal(latestPrompt!.id, freshId);
  assert.equal(client.completeStepUp({ token: 'tps_fresh_ok', expiresAt: 20_000, method: 'totp' }, freshId), true);
  assert.equal((await w4).token, 'tps_fresh_ok');

  // 6. Clock skew resilience: resolveStepUpExpiresAt prefers relative ttlMs over server absolute expiresAt.
  const skewedBrowserNow = 2_000_000_000;
  assert.equal(
    resolveStepUpExpiresAt({ expiresAt: skewedBrowserNow - 60_000, ttlMs: 300_000 }, skewedBrowserNow),
    skewedBrowserNow + 300_000,
  );
  assert.equal(
    resolveStepUpExpiresAt({ expiresAt: skewedBrowserNow + 123_000 }, skewedBrowserNow),
    skewedBrowserNow + 123_000,
  );

  assert.ok(prompts.length > 0);
  detach();
});

test('R3-P0-1: requireStepUpWithout2fa=true 时无 Step-Up 拦截 /totp/setup 与 /totp/confirm，绑定成功后吊销旧密码令牌', async () => {
  const dir = makeDir('tp-sec-totp-bypass-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_500_000_000;
  let fallbackSaved = 0;
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    views: {
      feishuAlerts: {
        view: () => ({ groups: [] }),
        save: () => ({ ok: true }),
        saveFallback: () => { fallbackSaved += 1; return { saved: true }; },
      },
    },
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, ACCESS_TOKEN);
    const postJson = (path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', ...extra },
        body: JSON.stringify(body),
      });

    // 1. 开启 requireStepUpWithout2fa（未开 2FA）
    assert.equal((await postJson('/api/security/settings', { requireStepUpWithout2fa: true })).status, 200);

    // 2. 无 Step-Up 调 /totp/setup 与 /totp/confirm 必须全部被 403 step_up_required 拦截
    const blockedSetup = await postJson('/api/security/totp/setup', {});
    assert.equal(blockedSetup.status, 403);
    const setupErr = await blockedSetup.json() as { code: string; category: string; methods: string[] };
    assert.equal(setupErr.code, 'step_up_required');
    assert.equal(setupErr.category, 'security_policy');
    assert.deepEqual(setupErr.methods, ['password']);

    const blockedConfirm = await postJson('/api/security/totp/confirm', { code: '123456' });
    assert.equal(blockedConfirm.status, 403);
    assert.equal(((await blockedConfirm.json()) as { code: string }).code, 'step_up_required');
    assert.equal(existsSync(join(dir, TOTP_FILE)), false);

    // 3. 凭正确登录密码签发 Step-Up 令牌 -> 允许绑定 2FA
    const passStepRes = await postJson('/api/security/step-up', { password: PASSWORD });
    assert.equal(passStepRes.status, 200);
    const { token: passToken } = await passStepRes.json() as { token: string };

    const okSetup = await postJson('/api/security/totp/setup', {}, { [STEP_UP_HEADER]: passToken });
    assert.equal(okSetup.status, 200);
    const { secretBase32 } = await okSetup.json() as { secretBase32: string };

    const okConfirm = await postJson(
      '/api/security/totp/confirm',
      { code: generateTotp(secretBase32, now) },
      { [STEP_UP_HEADER]: passToken },
    );
    assert.equal(okConfirm.status, 200);
    assert.equal(existsSync(join(dir, TOTP_FILE)), true);

    // 4. 2FA 绑定成功后旧的密码 Step-Up 令牌必须立即吊销，复用访问高危接口返回 403
    const replayOldPassToken = await postJson('/api/feishu-alerts/fallback', { triggerOnP0: true }, { [STEP_UP_HEADER]: passToken });
    assert.equal(replayOldPassToken.status, 403);
    assert.equal(((await replayOldPassToken.json()) as { code: string }).code, 'step_up_required');
    assert.equal(fallbackSaved, 0);

    // 5. 签发新的 TOTP Step-Up 令牌后正常放行
    now += 30_000;
    const totpStepRes = await postJson('/api/security/step-up', { code: generateTotp(secretBase32, now) });
    assert.equal(totpStepRes.status, 200);
    const { token: totpToken } = await totpStepRes.json() as { token: string };
    assert.equal((await postJson('/api/feishu-alerts/fallback', { triggerOnP0: true }, { [STEP_UP_HEADER]: totpToken })).status, 200);
    assert.equal(fallbackSaved, 1);
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('R3-P1-1 & P2-1: 补齐 7 个高危写接口 Step-Up 白名单与密钥轮换自动发现真实凭据路径', () => {
  const walletCredPaths = [
    '/api/varlighter/live/keys',
    '/api/varlighter/live/keys/remove',
    '/api/apyx/flash-loop/wallet/rpc',
    '/api/apyx/exec/wallet/rpc',
    '/api/mev/setup/rpc',
  ];
  for (const path of walletCredPaths) {
    const rule = classifyHighRiskWrite('POST', path);
    assert.equal(rule?.category, 'wallet_credential', `应将 ${path} 归类为 wallet_credential`);
  }

  const liveStartPaths = [
    '/api/exdiv-arb/auto-rules',
    '/api/exdiv-arb/koru-rebalance/config',
    '/api/trade-requests/v1/write/exdiv-arb/auto-rules',
    '/api/trade-requests/v1/write/exdiv-arb/koru-rebalance/config',
  ];
  for (const path of liveStartPaths) {
    const rule = classifyHighRiskWrite('POST', path);
    assert.equal(rule?.category, 'live_start', `应将 ${path} 归类为 live_start`);
  }

  for (const path of ['/api/security/totp/setup', '/api/security/totp/confirm']) {
    const rule = classifyHighRiskWrite('POST', path);
    assert.equal(rule?.category, 'security_policy');
    assert.equal(rule?.requireTotpWhen2fa, false, `${path} 不得要求 TOTP，避免首次绑定死锁`);
  }

  // P2-1: 自动发现 crossex-koru-credentials.json、mev-wallet.json、exdiv-binance-account.json、exdiv-hl-account.json
  const dir = makeDir('tp-sec-discover-');
  let runtime: ReturnType<typeof createSecurityRuntime> | undefined;
  try {
    writeFileSync(join(dir, 'crossex-koru-credentials.json'), '{"encrypted":"x"}', { mode: 0o600 });
    writeFileSync(join(dir, 'mev-wallet.json'), '{"encrypted":"x"}', { mode: 0o600 });
    writeFileSync(join(dir, 'exdiv-binance-account.json'), '{"encrypted":"x"}', { mode: 0o600 });
    writeFileSync(join(dir, 'exdiv-hl-account.json'), '{"encrypted":"x"}', { mode: 0o600 });
    writeFileSync(join(dir, 'exdiv-arb-accounts.json'), '{"legacy":"ignored"}', { mode: 0o600 });

    runtime = createSecurityRuntime({
      dir,
      secrets: { mev: { rpcUrl: 'https://eth.example', privateKey: `0x${'22'.repeat(32)}` } },
      log() {},
    });
    const items = runtime.keyRotation.view().items;
    assert.ok(items.some(i => i.id === 'file:crossex-koru-credentials.json' && i.kind === 'api_key'), '应自动发现 CrossEx 专用 Gate API');
    assert.ok(items.some(i => i.id === 'wallet:mev:page' && i.kind === 'hot_wallet'), '应自动发现 MEV 页面热钱包');
    assert.ok(items.some(i => i.id === 'wallet:mev:local' && i.kind === 'hot_wallet'), 'MEV 本地 secrets 钱包与页面热钱包并存');
    assert.ok(items.some(i => i.id === 'file:exdiv-binance-account.json' && i.kind === 'api_key'), '应自动发现除息套利 Binance API');
    assert.ok(items.some(i => i.id === 'file:exdiv-hl-account.json' && i.kind === 'hot_wallet'), '应自动发现除息套利 Hyperliquid 热钱包');
    assert.equal(items.some(i => i.id === 'file:exdiv-arb-accounts.json'), false, '不应匹配不存在的旧 exdiv-arb-accounts.json');
  } finally {
    runtime?.close();
    removeTempDir(dir);
  }
});

test('交易模式按会话、浏览器和用途隔离，30 分钟空闲、6 小时绝对到期与在途撤销', async t => {
  const dir = makeDir();
  let at = 1_700_000_000_000;
  let steady = 0;
  const now = () => at;
  const db = openSecurityDatabase(dir);
  t.after(() => { db.close(); removeTempDir(dir); });
  const totp = openTotpManager({ dir, now, log() {} });
  const step = createStepUpManager({
    db: db.db, totp, throttle: createPersistentLoginThrottle(db.db, { now }), now, monotonicNow: () => steady,
    verifyLoginPassword: async input => input === PASSWORD,
  });
  step.setRequireWithout2fa(true);
  const browser = {
    userAgent: 'fixture-A', proof: '', isCurrent: () => true,
    setProof(value: string) { this.proof = value; },
  };
  const auth = { sessionId: 'a', ipKey: 'client', password: PASSWORD, browser };
  const mode = () => step.issue({ ...auth, scope: 'trade', tradingMode: true });
  const allowed = (path: string, token?: string, device = browser, sessionId = 'a') =>
    step.checkWrite({ method: 'POST', path, sessionId, token, ...device }).ok;
  const trade = '/api/crossex/start';
  const risk = '/api/crossex/leverage';
  const vault = '/api/apyx/exec/vault/emergency-pause';
  const min = 60_000;
  assert.equal(allowed(trade), false);
  const brief = await step.issue({ ...auth, scope: 'trade' });
  assert.equal(allowed(trade, brief.token), true);
  assert.equal(allowed(vault, brief.token), false);
  at += 5 * min;
  assert.equal(allowed(trade, brief.token), false);
  const started = await mode();
  assert.equal(started.token, '');
  assert.equal(started.ttlMs, 360 * min);
  assert.equal(allowed(trade, undefined, browser, 'b'), false);
  for (const path of [trade, '/api/crossex/balance', '/api/risk/kill-switch', '/api/exdiv-arb/close',
    '/api/trade-requests/v1/write/crossex/start']) {
    assert.ok(classifyHighRiskWrite('POST', path), path);
    assert.equal(allowed(path), true, path);
  }
  for (const path of [risk, '/api/risk/l205/quotas', vault, '/api/credential-reuse', '/api/update/apply',
    '/api/security/settings', '/api/apyx/exec/wallet/approve', '/api/asset/evm-wallets/key']) assert.equal(allowed(path), false, path);
  const short = await step.issue(auth);
  const quota = await step.issue({ ...auth, scope: 'risk' });
  assert.equal(allowed(vault, short.token), true);
  assert.equal(allowed(risk, short.token), false);
  assert.equal(allowed(vault, quota.token), false);
  assert.equal(allowed('/api/risk/l205/quotas', quota.token), true);
  at += 5 * min;
  assert.equal(allowed(vault, short.token), false);
  at += 25 * min - 1;
  assert.equal(allowed(risk, quota.token), true);
  assert.equal(step.status('a', browser).tradingMode?.idleRemainingMs, 1);
  assert.equal(allowed(trade), true);
  at++;
  assert.equal(allowed(risk, quota.token), false);
  assert.equal(step.recordActivity('a', browser), false, '轮询不续期，超时后迟到活动不能恢复');
  assert.equal(allowed(trade), false);
  await mode();
  for (let i = 0; i < 17; i++) {
    at += 20 * min;
    assert.equal(step.recordActivity('a', browser), true);
  }
  at += 20 * min - 1;
  assert.equal(allowed(trade), true);
  at++;
  assert.equal(allowed(trade), false);
  await mode();
  assert.equal(allowed(trade, undefined, { ...browser, proof: '' }), false);
  assert.equal(allowed(trade), false);
  await mode();
  assert.equal(allowed(trade, undefined, { ...browser, userAgent: 'fixture-B' }), false);
  assert.equal(allowed(trade), false);
  await mode();
  step.setRequireWithout2fa(true);
  assert.equal(allowed(trade), false);
  for (const revoke of [() => step.revokeSession('a'), () => step.revokeAll()]) {
    const issuing = mode();
    revoke();
    await assert.rejects(issuing, { code: 'step_up_revoked' });
    assert.equal(allowed(trade), false);
  }
  await assert.rejects(step.issue({ ...auth, scope: 'risk', tradingMode: true }), { code: 'trading_mode_unavailable' });
  await mode();
  const beforeRollback = await step.issue({ ...auth, scope: 'risk' });
  at += 21 * min;
  steady += 31 * min;
  assert.equal(step.recordActivity('a', browser), false, '墙钟回拨不能延长 30 分钟空闲期');
  assert.equal(allowed(risk, beforeRollback.token), false);
  await mode();
  for (let i = 0; i < 14; i++) {
    steady += 25 * min;
    at += 24 * min;
    assert.equal(step.recordActivity('a', browser), true);
  }
  steady += 10 * min;
  assert.equal(allowed(trade), false, '实际已满 6 小时，墙钟仍在有效期也须重验');
  const setup = totp.beginSetup('a');
  await totp.confirmSetup('a', generateTotp(setup.secretBase32, at));
  await mode();
  assert.equal(allowed(trade), true);
  rmSync(join(dir, TOTP_FILE));
  assert.equal(allowed(trade), false, '外部移除 2FA 后不能沿用旧授权，即使仍有密码校验策略');
});

test('系统更新授权跨正常重启、固定 24 小时、绑定会话和验证因子', async t => {
  const dir = makeDir();
  let at = 1_704_000_000_000;
  const open = () => createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => at, log() {} });
  let rt = open();
  t.after(() => { rt.close(); removeTempDir(dir); });
  const restart = () => { rt.close(); rt = open(); };
  const browser = {
    userAgent: 'fixture-A', updateProof: '', isCurrent: () => true,
    setProof() { assert.fail('不能签发交易模式'); },
    setUpdateProof(value: string) { this.updateProof = value; },
  };
  const issue = () => rt.stepUp.issue({ sessionId: 'a', ipKey: 'client', password: PASSWORD, scope: 'update', browser });
  const allowed = (sessionId = 'a', updateProof = browser.updateProof, path = '/api/update/apply') =>
    rt.stepUp.checkWrite({ method: 'POST', path, sessionId, token: undefined, userAgent: browser.userAgent, updateProof }).ok;
  rt.stepUp.setRequireWithout2fa(true);
  const setup = rt.totp.beginSetup('a');
  await rt.totp.confirmSetup('a', generateTotp(setup.secretBase32, at));
  const first = await issue();
  assert.equal(first.expiresAt, at + 86_400_000);
  assert.equal(rt.stepUp.status('a').sessionStepUpExpiresAt, null);
  assert.equal(allowed(), true);
  assert.equal(allowed('b'), false);
  assert.equal(allowed('a', ''), false);
  for (const path of ['/api/import', '/api/confirm', '/api/risk/l205/quotas', '/api/security/settings']) {
    assert.equal(allowed('a', browser.updateProof, path), false, path);
  }
  const record = rt.database.db.prepare('SELECT * FROM update_grants').get()!;
  assert.equal(JSON.stringify(record).includes(browser.updateProof), false);
  at += 3_600_000;
  assert.ok((await rt.totp.verify(generateTotp(setup.secretBase32, at))).ok);
  restart();
  assert.equal(allowed(), true, '正常使用动态码和重启不应撤销更新验证');
  at = first.expiresAt - 1;
  assert.equal(allowed(), true);
  at++;
  assert.equal(allowed(), false);
  await issue();
  rt.stepUp.revokeSession('a');
  restart();
  assert.equal(allowed(), false);
  await issue();
  rt.stepUp.setRequireWithout2fa(true);
  restart();
  assert.equal(allowed(), false);
  await issue();
  rt.database.db.exec("CREATE TRIGGER deny_delete BEFORE DELETE ON update_grants BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await rt.totp.regenerateRecoveryCodes();
  restart();
  assert.equal(allowed(), false, '重启时也必须识别恢复码组变化');
  await issue();
  rmSync(join(dir, TOTP_FILE));
  restart();
  assert.equal(allowed(), false, '恢复时因子缺失，不能在密码校验下继承更新授权');
  await issue();
  rt.stepUp.setRequireWithout2fa(true);
  assert.equal(allowed(), false);
  restart();
  assert.equal(allowed(), false, '旧记录无法清理时，重启也只能恢复当前策略的授权');
  await issue();
  const again = rt.totp.beginSetup('a');
  await rt.totp.confirmSetup('a', generateTotp(again.secretBase32, at));
  rt.database.db.exec("CREATE TRIGGER deny_epoch BEFORE UPDATE ON security_settings BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  assert.throws(() => rt.totp.disable(), { code: 'update_epoch_failed' });
  assert.equal(rt.totp.isEnabled(), true, '无法持久撤销时不得提前删除因子文件');
  rt.database.db.exec('DROP TRIGGER deny_epoch');
  rt.totp.disable();
  assert.equal(rt.database.db.prepare('SELECT COUNT(*) AS n FROM update_grants').get()!.n, 1);
  restart();
  assert.equal(allowed(), false, '先开启再关闭 2FA，重启后不能复活旧密码授权');
  await issue();
  rt.bridge.stepUp!.revokeSession('a');
  assert.equal(allowed(), false, '撤销落盘失败也须停止使用已有授权');
});

test('系统更新验证不会因校时、在途撤销或存储失败继续放行', async t => {
  const dir = makeDir();
  let at = 1_700_000_000_000, steady = 0;
  const now = () => at;
  const db = openSecurityDatabase(dir);
  t.after(() => { db.close(); removeTempDir(dir); });
  const step = createStepUpManager({
    db: db.db, totp: openTotpManager({ dir, now, log() {} }),
    throttle: createPersistentLoginThrottle(db.db, { now }), now, monotonicNow: () => steady,
    verifyLoginPassword: async input => input === PASSWORD,
  });
  step.setRequireWithout2fa(true);
  let updateProof = '';
  const browser = {
    userAgent: 'fixture', isCurrent: () => true, setProof() { assert.fail(); },
    setUpdateProof(value: string) { updateProof = value; },
  };
  const auth = { sessionId: 'a', ipKey: 'client', scope: 'update' as const, password: PASSWORD, browser };
  const allowed = () => step.checkWrite({
    method: 'POST', path: '/api/update/apply', token: undefined, sessionId: 'a', userAgent: browser.userAgent, updateProof,
  }).ok;
  await assert.rejects(step.issue({ ...auth, tradingMode: true }), { code: 'trading_mode_unavailable' });
  for (const revoke of [() => step.revokeSession('a'), () => step.revokeAll()]) {
    const issuing = step.issue(auth);
    revoke();
    await assert.rejects(issuing, { code: 'step_up_revoked' });
    assert.equal(updateProof, '');
  }
  await step.issue(auth);
  assert.equal(allowed(), true);
  steady += 86_400_000;
  at += 86_399_000;
  assert.equal(allowed(), false);
  await step.issue(auth);
  at--;
  assert.equal(allowed(), false);
  at++;
  assert.equal(allowed(), false);
  updateProof = '';
  db.db.exec("CREATE TRIGGER reject_grant BEFORE INSERT ON update_grants BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await assert.rejects(step.issue(auth), { code: 'update_grant_failed' });
  assert.equal(updateProof, '');
  assert.equal(allowed(), false);
});

test('开始读取验证表单后退出模式或全局撤销，迟到的请求不能重新授权', async t => {
  const dir = makeDir();
  const rt = createSecurityRuntime({ dir, password: PASSWORD_HASH, log() {} });
  t.after(() => { rt.close(); removeTempDir(dir); });
  rt.stepUp.setRequireWithout2fa(true);
  const route = rt.bridge.routes!.match('POST', '/api/security/step-up')!;
  for (const revoke of [() => rt.stepUp.revokeSession('a'), () => rt.stepUp.setRequireWithout2fa(true)]) {
    let resolve!: (value: unknown) => void;
    const body = new Promise<unknown>(done => { resolve = done; });
    const result = Promise.resolve(route.handle({
      url: new URL('http://localhost/api/security/step-up'), method: 'POST', access: 'session', sessionId: 'a',
      signal: new AbortController().signal, params: [], guardReply() {}, readJson: () => body,
      stepUpBrowser: { userAgent: 'fixture', isCurrent: () => true, setProof() { assert.fail('撤销后不应写入 Cookie'); } },
    }));
    revoke();
    resolve({ scope: 'trade', tradingMode: true, password: PASSWORD });
    await assert.rejects(result, { code: 'step_up_revoked' });
  }
});

test('CrossEx 任务控制按动作分级，人工结清不沿用交易模式，编号与正文只解析一次', async t => {
  const dir = makeDir(), h = createHarness();
  const rt = createSecurityRuntime({ dir, password: PASSWORD_HASH, log() {} });
  rt.stepUp.setRequireWithout2fa(true);
  const control = '/api/crossex/control', numbered = '/api/trade-requests/v1/write/crossex/control';
  const commands: unknown[] = [];
  const server = createExecutorServer({
    executor: h.ex, accessToken: ACCESS_TOKEN, security: rt.bridge, log() {},
    tradeRequests: { crossex: crossExTradeRequests() },
    moduleHttp: registerModuleHttp([{ key: 'fixture', enabled: () => true, routes: [{
      method: 'POST', path: control, async handle(request) {
        if (!request.numberedTradeWrite) return { status: 400, body: { code: 'request_id' } };
        const body = await request.readJson();
        assert.equal(await request.readJson(), body);
        commands.push(body);
        return { status: 200, body: { accepted: true } };
      },
    }] }]),
  });
  const { base } = await listenServer(server);
  t.after(async () => { await closeServer(server); h.dispose(); rt.close(); removeTempDir(dir); });
  let cookie = await loginCookie(base, ACCESS_TOKEN);
  const post = (path: string, body: unknown, token?: string) => fetch(base + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', ...(token ? { [STEP_UP_HEADER]: token } : {}) },
  });
  const stepPath = '/api/security/step-up';
  const mode = await post(stepPath, { password: PASSWORD, scope: 'trade', tradingMode: true });
  assert.equal(mode.status, 200);
  cookie += '; ' + mode.headers.get('set-cookie')!.split(';')[0];
  for (const action of ['stop', 'pause', 'resume', 'resume-hedge']) {
    const body = { requestId: 'sample-' + action, action, jobId: 'test' };
    assert.equal((await post(control, body)).status, 400);
    assert.equal((await post(numbered, body)).status, 200);
    assert.deepEqual(commands.at(-1), body);
  }
  for (const action of ['archive-missing', 'handoff', 'resolve-conflict', 'handoff-conflict', 'edit-plan', 'reconcile', 'reconcile-rebalance', 'unknown', null]) {
    for (const path of [control, numbered]) {
      const result = await post(path, { requestId: 'review', action });
      assert.equal(result.status, 403);
      assert.equal((await result.json() as { scope: string }).scope, 'standard');
    }
  }
  assert.equal((await post(numbered, { action: 'stop' })).status, 400);
  assert.equal(commands.length, 4);
  const short = await (await post(stepPath, { password: PASSWORD })).json() as { token: string };
  assert.equal((await post(numbered, { requestId: 'review', action: 'handoff' }, short.token)).status, 200);
  assert.equal(commands.length, 5);
});

test('关闭 2FA 与重置恢复码逐次验证、限定用途、同步消费且不能合并弹窗', async t => {
  const dir = makeDir();
  let at = 1_700_000_000_000;
  const rt = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => at, log() {} });
  t.after(() => { rt.close(); removeTempDir(dir); });
  const { secretBase32 } = rt.totp.beginSetup('s');
  await rt.totp.confirmSetup('s', generateTotp(secretBase32, at));
  const sessionId = 's', ipKey = 'client';
  const issue = (scope: 'standard' | 'disable' | 'regenerate') =>
    rt.stepUp.issue({ sessionId, ipKey, scope, code: generateTotp(secretBase32, at += 30_000) });
  const check = (token: string, action = 'disable') =>
    rt.stepUp.checkWrite({ sessionId, method: 'POST', path: '/api/security/totp/' + action, token }).ok;
  await assert.rejects(rt.stepUp.issue({ sessionId, ipKey, scope: 'disable', password: PASSWORD }), { code: 'step_up_totp_required' });
  assert.equal(check((await issue('standard')).token), false);
  const once = await issue('disable');
  assert.equal(check(once.token, 'regenerate-recovery'), false);
  assert.equal(check(once.token), true);
  assert.equal(check(once.token), false);
  const expired = await issue('regenerate');
  at += 60_000;
  assert.equal(check(expired.token, 'regenerate-recovery'), false);
  const client = createStepUpClient({ hasDocument: () => true });
  const challenge = { scope: 'disable', methods: ['totp'] } as const;
  const first = client.requestStepUp(challenge);
  await assert.rejects(client.requestStepUp(challenge), { code: 'step_up_unavailable' });
  await assert.rejects(client.requestStepUp({ ...challenge, scope: 'trade' }), { code: 'step_up_unavailable' });
  client.completeStepUp(once);
  assert.equal((await first).token, once.token);
  assert.equal(client.getStepUpToken(at - 60_000, 'disable'), null);
});

test('Step-Up 并发防爆破互斥与审计 CSV 前导空白/换行注入中和', async () => {
  const dir = makeDir('tp-sec-concurrency-');
  const secDb = openSecurityDatabase(dir);
  try {
    const audit = createAuditLogStore(secDb.db);
    audit.append({
      sessionId: 'sess-1',
      ip: '127.0.0.1',
      method: 'POST',
      path: '/api/ping',
      summary: '  =CMD|\' /C calc\'!A0\r\ninjected-row',
      statusCode: 400,
    });
    const csv = audit.exportEntries({}, 'csv');
    const lines = csv.content.trimEnd().split('\n');
    assert.equal(lines.length, 2, '审计 CSV 导出须折叠内嵌换行防止伪造新行');
    assert.ok(csv.content.includes(`"'=CMD|`), '审计 CSV 导出须对公式字符加单引号中和');
    assert.equal(sanitizeCsvCell("  =CMD|' /C calc'!A0\r\ninjected-row"), `"'  =CMD|' /C calc'!A0 injected-row"`, 'sanitizeCsvCell 须拦截前导空格后的公式字符并折叠换行');
    assert.equal(sanitizeCsvCell('  \tfoo'), `"'  \tfoo"`, 'sanitizeCsvCell 须拦截前导空格后的制表符');
    assert.equal(sanitizeCsvCell('\u00a0=SUM(1,2)'), `"'${'\u00a0'}=SUM(1,2)"`, 'sanitizeCsvCell 须拦截不换行空格等 Unicode 空白后的公式字符');
    assert.equal(sanitizeCsvCell('\f+1'), `"'\f+1"`, 'sanitizeCsvCell 须拦截换页符后的公式字符');

    const throttle = createPersistentLoginThrottle(secDb.db, { now: () => 1_700_000_000_000 });
    const totp = openTotpManager({ dir, now: () => 1_700_000_000_000, log() {} });
    let releaseVerify!: () => void;
    const gate = new Promise<void>(resolve => { releaseVerify = resolve; });
    const stepUp = createStepUpManager({
      db: secDb.db,
      totp,
      throttle,
      hasLoginPassword: () => true,
      verifyLoginPassword: async () => {
        await gate;
        return false;
      },
    });
    const first = stepUp.issue({ sessionId: 's1', ipKey: '10.0.0.1', password: 'wrong-1' });
    await assert.rejects(
      stepUp.issue({ sessionId: 's1', ipKey: '10.0.0.1', password: 'wrong-2' }),
      (err: unknown) => err instanceof ContractError && err.status === 429 && err.code === 'step_up_locked',
      '同一 ipKey 在途异步校验期间并发猜测必须立即 429 拒绝',
    );
    releaseVerify();
    await assert.rejects(
      first,
      (err: unknown) => err instanceof ContractError && err.status === 401 && err.code === 'step_up_failed',
    );
  } finally {
    secDb.close();
    removeTempDir(dir);
  }
});

test('写请求未响应前客户端提前断连仍记录单条 aborted 错误审计日志', async () => {
  const dir = makeDir('tp-sec-aborted-write-');
  const h = createHarness();
  bindAccounts(h.ex);
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, ACCESS_TOKEN);
    const port = Number(new URL(base).port);
    const before = security.audit.head().totalEntries;

    await new Promise<void>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port }, () => {
        socket.write(
          `POST /api/preview HTTP/1.1\r\n`
          + `Host: 127.0.0.1:${port}\r\n`
          + `Cookie: ${cookie}\r\n`
          + `Content-Type: application/json\r\n`
          + `x-pa-executor: 1\r\n`
          + `Content-Length: 120\r\n\r\n`
          + `{"partial":`,
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 40);
      });
      socket.on('error', reject);
    });

    // 等待服务端 socket close 事件落盘审计
    const deadline = Date.now() + 2_000;
    while (security.audit.head().totalEntries <= before && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const entries = security.audit.query({ q: '/api/preview', limit: 10 }).items.filter(e => e.path === '/api/preview');
    assert.equal(entries.length, 1, '客户端提前断连必须记录且仅记录一条审计日志');
    assert.equal(entries[0]!.statusCode, 0);
    assert.equal(entries[0]!.outcome, 'error');
    assert.match(entries[0]!.summaryRedacted, /\(aborted/);
    assert.equal(security.audit.verifyChain().ok, true);
  } finally {
    await closeServer(server);
    security.close();
    removeTempDir(dir);
  }
});

test('P1-A1 & P1-A2: 新增 Variational 会话/刷新、在线更新、实盘配置与任务接管/解策略写入口全量纳入 Step-Up 2FA', async () => {
  const jobId = '11111111-2222-4333-8444-555555555555';
  const requiredCases: readonly [string, string][] = [
    ['/api/monitor/oil/exchanges/variational/session', 'wallet_credential'],
    ['/api/monitor/oil/exchanges/variational/session/refresh', 'wallet_credential'],
    ['/api/native-spread/var-session/refresh', 'wallet_credential'],
    ['/api/asset/variational/session/refresh', 'wallet_credential'],
    ['/api/update/apply', 'system_update'],
    ['/api/apyx/flash-loop/config', 'live_start'],
    ['/api/apyx/exec/config', 'live_start'],
    ['/api/trade-requests/v1/write/apyx/exec/config', 'live_start'],
    ['/api/mev/settings', 'live_start'],
    ['/api/mev/tokens', 'live_start'],
    ['/api/varlighter/settings', 'live_start'],
    ['/api/varlighter/commands/v1/settings', 'live_start'],
    ['/api/exdiv-arb/settings', 'live_start'],
    ['/api/trade-requests/v1/write/exdiv-arb/settings', 'live_start'],
    [`/api/jobs/${jobId}/adopt-strategy`, 'live_start'],
    [`/api/jobs/${jobId}/ADOPT-STRATEGY`, 'live_start'],
    [`/api/trade-requests/v1/write/jobs/${jobId}/adopt-strategy`, 'live_start'],
    [`/api/jobs/${jobId}/release-strategy`, 'force_unwind'],
    [`/api/jobs/${jobId}/confirm-not-created`, 'force_unwind'],
  ];
  for (const [path, expectedCategory] of requiredCases) {
    const matched = classifyHighRiskWrite('POST', path);
    assert.ok(matched !== null, `POST ${path} 须受 Step-Up 2FA 保护`);
    assert.equal(matched.category, expectedCategory, `POST ${path} 分类应为 ${expectedCategory}`);
    assert.equal(classifyHighRiskWrite('GET', path), null, `GET ${path} 不应触发 Step-Up`);
  }

  // Real HTTP gate verification with 2FA enabled.
  const dir = makeDir('tp-sec-p1a12-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_300_000_000;
  let updateApplied = 0;
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    views: {
      update: {
        status: () => ({ current: 'v0.330.0' }),
        check: async () => ({ current: 'v0.330.0' }),
        apply: () => { updateApplied += 1; return { ok: true }; },
      },
    },
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, ACCESS_TOKEN);
    const postJson = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', ...headers },
        body: JSON.stringify(body),
      });

    // Enable 2FA.
    const setup = await (await postJson('/api/security/totp/setup', {})).json() as { secretBase32: string };
    assert.equal((await postJson('/api/security/totp/confirm', { code: generateTotp(setup.secretBase32, now) })).status, 200);

    // Without x-pa-stepup-token, every newly guarded write route MUST return 403 step_up_required before reaching handlers.
    const httpBlockedPaths = [
      '/api/monitor/oil/exchanges/variational/session',
      '/api/monitor/oil/exchanges/variational/session/refresh',
      '/api/native-spread/var-session/refresh',
      '/api/asset/variational/session/refresh',
      '/api/update/apply',
      '/api/apyx/flash-loop/config',
      '/api/apyx/exec/config',
      '/api/mev/settings',
      '/api/mev/tokens',
      '/api/varlighter/settings',
      '/api/varlighter/commands/v1/settings',
      '/api/exdiv-arb/settings',
      '/api/trade-requests/v1/write/exdiv-arb/settings',
      `/api/jobs/${jobId}/adopt-strategy`,
      `/api/jobs/${jobId}/release-strategy`,
      `/api/jobs/${jobId}/confirm-not-created`,
    ];
    for (const path of httpBlockedPaths) {
      const r = await postJson(path, {});
      assert.equal(r.status, 403, `开启 2FA 后无 Step-Up 令牌调用 POST ${path} 须返回 403`);
      const body = await r.json() as { code: string };
      assert.equal(body.code, 'step_up_required', `POST ${path} 须返回 step_up_required`);
    }
    assert.equal(updateApplied, 0, '未通过 Step-Up 时不得执行 update.apply');

    // 普通凭据授权不能应用更新。更新授权只通过专属 Cookie 回送，不能用于凭据写入。
    now += 30_000;
    const stepUpRes = await postJson('/api/security/step-up', { code: generateTotp(setup.secretBase32, now) });
    assert.equal(stepUpRes.status, 200);
    const { token } = await stepUpRes.json() as { token: string };
    const challenge = await postJson('/api/update/apply', {}, { [STEP_UP_HEADER]: token });
    assert.equal(challenge.status, 403);
    const body = await challenge.json() as { scope: string; category: string; label: string };
    assert.equal(body.scope, 'update');
    assert.equal(body.category, 'system_update');
    assert.equal(body.label, '系统版本更新与服务重启');
    assert.equal((await postJson('/api/update/check')).status, 200);
    now += 30_000;
    const verified = await postJson('/api/security/step-up', { scope: 'update', code: generateTotp(setup.secretBase32, now) });
    assert.equal(verified.status, 200);
    const reply = await verified.json() as { token: string; ttlMs: number };
    assert.equal(reply.token, '');
    assert.equal(reply.ttlMs, 86_400_000);
    const proof = verified.headers.get('set-cookie')!;
    assert.match(proof, /_update=[\w-]{43}; Path=\/api\/update\/apply; HttpOnly; SameSite=Strict; Max-Age=86400$/);
    const headers = { cookie: cookie + '; ' + proof.split(';')[0] };
    assert.equal((await postJson('/api/import', {}, headers)).status, 403);
    assert.equal((await postJson('/api/update/apply', {}, { ...headers, 'user-agent': 'another' })).status, 403);
    assert.equal(updateApplied, 0);
    const applied = await postJson('/api/update/apply', { version: 'v0.330.0' }, headers);
    assert.equal(applied.status, 200);
    assert.equal(updateApplied, 1);
    assert.equal((await postJson('/api/session/logout')).status, 200);
    assert.equal((await postJson('/api/update/apply', {}, headers)).status, 401);
    assert.equal(security.database.db.prepare('SELECT COUNT(*) AS n FROM update_grants').get()!.n, 0);
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('P2-2: POST /api/security/totp/regenerate-recovery 立即吊销既有 Step-Up 令牌（含泄露恢复码签发的令牌）', async () => {
  const dir = makeDir('tp-sec-p22-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_400_000_000;
  let saved = 0;
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    views: {
      feishuAlerts: {
        view: () => ({}),
        save: () => ({}),
        saveFallback: () => { saved += 1; return { ok: true }; },
      },
    },
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    const cookieA = await loginCookie(base, ACCESS_TOKEN);
    const cookieB = await loginCookie(base, ACCESS_TOKEN);
    const postJson = (path: string, cookie: string, body: unknown = {}, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1', ...headers },
        body: JSON.stringify(body),
      });

    const setup = await (await postJson('/api/security/totp/setup', cookieA, {})).json() as { secretBase32: string };
    const confirmed = await (await postJson('/api/security/totp/confirm', cookieA, {
      code: generateTotp(setup.secretBase32, now),
    })).json() as { recoveryCodes: string[] };

    // Session B obtains a Step-Up token using a (leaked) recovery code.
    const leakedStepUp = await postJson('/api/security/step-up', cookieB, { code: confirmed.recoveryCodes[0]! });
    assert.equal(leakedStepUp.status, 200);
    const leakedToken = ((await leakedStepUp.json()) as { token: string }).token;

    // 恢复码写入后，旧更新授权物理删除失败仍须交付一次性新码。
    const update = await postJson('/api/security/step-up', cookieA, { scope: 'update', password: PASSWORD });
    assert.equal(update.status, 200);
    const updateCookie = cookieA + '; ' + update.headers.getSetCookie()[0]!.split(';')[0];
    security.database.db.exec("CREATE TRIGGER deny_cleanup BEFORE DELETE ON update_grants BEGIN SELECT RAISE(ABORT, 'fixture'); END");

    // Session A rotates recovery codes with a fresh TOTP Step-Up token.
    now += 30_000;
    const ownerStepUp = await postJson('/api/security/step-up', cookieA, { code: generateTotp(setup.secretBase32, now), scope: 'regenerate' });
    assert.equal(ownerStepUp.status, 200);
    const ownerToken = ((await ownerStepUp.json()) as { token: string }).token;
    const regen = await postJson('/api/security/totp/regenerate-recovery', cookieA, {}, { [STEP_UP_HEADER]: ownerToken });
    assert.equal(regen.status, 200);
    const regenBody = await regen.json() as { recoveryCodes: string[]; status: { stepUp: { sessionStepUpExpiresAt: number | null } } };
    assert.equal(regenBody.recoveryCodes.length, 8);
    assert.notDeepEqual(regenBody.recoveryCodes, confirmed.recoveryCodes);
    assert.equal(security.database.db.prepare('SELECT COUNT(*) AS n FROM update_grants').get()!.n, 1);
    assert.equal((await postJson('/api/update/apply', updateCookie)).status, 403);
    assert.equal((await fetch(base + '/api/security/status', { headers: { cookie: cookieA } })).status, 200);
    assert.equal((await security.totp.verify(regenBody.recoveryCodes[0]!)).ok, true);
    assert.equal(regenBody.status.stepUp.sessionStepUpExpiresAt, null, '重置恢复码响应中的活跃 Step-Up 状态须立即清空');

    // Both the leaked recovery-code token AND the owner's previous token MUST be revoked immediately.
    const replayLeaked = await postJson('/api/feishu-alerts/fallback', cookieB, {}, { [STEP_UP_HEADER]: leakedToken });
    assert.equal(replayLeaked.status, 403);
    assert.equal(((await replayLeaked.json()) as { code: string }).code, 'step_up_required');

    const replayOwner = await postJson('/api/feishu-alerts/fallback', cookieA, {}, { [STEP_UP_HEADER]: ownerToken });
    assert.equal(replayOwner.status, 403);
    assert.equal(((await replayOwner.json()) as { code: string }).code, 'step_up_required');
    assert.equal(saved, 0);
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('P2-4: POST /login 携带正确密码 + 错误 TOTP 复用单挑战尝试计数，连续 3 次触发 totp_challenge_expired 不得绕过上限', async () => {
  const dir = makeDir('tp-sec-p24-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_500_000_000;
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, ACCESS_TOKEN);
    const setup = await (await fetch(`${base}/api/security/totp/setup`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: '{}',
    })).json() as { secretBase32: string };
    assert.equal((await fetch(`${base}/api/security/totp/confirm`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ code: generateTotp(setup.secretBase32, now) }),
    })).status, 200);

    const postLogin = (body: Record<string, string>) =>
      fetch(`${base}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(body).toString(),
      });

    // Attempt 1: password + wrong totp -> creates challenge with attempts=1.
    const r1 = await postLogin({ password: PASSWORD, totp: '000000' });
    assert.equal(r1.status, 401);
    const b1 = await r1.json() as { code: string; challenge: string };
    assert.equal(b1.code, 'totp_required');
    assert.ok(b1.challenge);

    // Attempt 2: password + wrong totp (without challenge param) -> MUST reuse the SAME challenge (attempts=2).
    const r2 = await postLogin({ password: PASSWORD, totp: '111111' });
    assert.equal(r2.status, 401);
    const b2 = await r2.json() as { code: string; challenge: string };
    assert.equal(b2.code, 'totp_required');
    assert.equal(b2.challenge, b1.challenge, '同来源连续密码+错 TOTP 须复用原挑战并累计尝试次数');

    // Attempt 3: password + wrong totp -> hits 3-attempt cap -> totp_challenge_expired!
    const r3 = await postLogin({ password: PASSWORD, totp: '222222' });
    assert.equal(r3.status, 401);
    const b3 = await r3.json() as { code: string };
    assert.equal(b3.code, 'totp_challenge_expired', '第 3 次错误 TOTP 须耗尽挑战上限返回 totp_challenge_expired');

    // Old challenge is now deleted and cannot be used even with a valid TOTP.
    now += 30_000;
    const validCode = generateTotp(setup.secretBase32, now);
    const replayOldChallenge = await postLogin({ challenge: b1.challenge, totp: validCode });
    assert.equal(replayOldChallenge.status, 401);
    assert.equal(((await replayOldChallenge.json()) as { code: string }).code, 'totp_challenge_expired');

    // Fresh login with valid password + valid TOTP succeeds cleanly.
    const okLogin = await postLogin({ password: PASSWORD, totp: validCode });
    assert.equal(okLogin.status, 303);
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('除息套利 Bitget 50× 四腿：14 条写与凭据池路由（含版本化路径）Step-Up 分类与 file:exdiv-bitget-koru-accounts.json 凭据轮换发现', () => {
  const bitgetKoruStepUpCases: readonly [string, string][] = [
    ['/api/exdiv-arb/bitget-koru/config', 'live_start'],
    ['/api/exdiv-arb/bitget-koru/open', 'live_start'],
    ['/api/exdiv-arb/bitget-koru/rebalance', 'live_start'],
    ['/api/exdiv-arb/bitget-koru/close', 'force_unwind'],
    ['/api/exdiv-arb/bitget-koru/reconcile', 'force_unwind'],
    ['/api/exdiv-arb/bitget-koru/repair', 'force_unwind'],
    ['/api/exdiv-arb/bitget-koru/handoff', 'force_unwind'],
    ['/api/exdiv-arb/bitget-koru/stop', 'emergency_stop'],
    ['/api/exdiv-arb/bitget-koru/accounts/bitget', 'wallet_credential'],
    ['/api/exdiv-arb/bitget-koru/accounts/binance', 'wallet_credential'],
    ['/api/exdiv-arb/bitget-koru/accounts/okx/add', 'wallet_credential'],
    ['/api/exdiv-arb/bitget-koru/accounts/okx/credentials', 'wallet_credential'],
    ['/api/exdiv-arb/bitget-koru/accounts/okx/update', 'wallet_credential'],
    ['/api/exdiv-arb/bitget-koru/accounts/okx/remove', 'wallet_credential'],
  ];

  for (const [directPath, expectedCategory] of bitgetKoruStepUpCases) {
    const versionedPath = `/api/trade-requests/v1/write${directPath.slice('/api'.length)}`;
    for (const path of [directPath, versionedPath]) {
      const rule = classifyHighRiskWrite('POST', path);
      assert.ok(rule !== null, `POST ${path} 须受 Step-Up 保护`);
      assert.equal(rule.category, expectedCategory, `POST ${path} 分类应为 ${expectedCategory}`);
      assert.equal(classifyHighRiskWrite('GET', path), null, `GET ${path} 不应触发 Step-Up`);
    }
  }

  // 只读与预览路径不得误触发 Step-Up
  for (const readonlyPath of [
    '/api/exdiv-arb/bitget-koru/state',
    '/api/exdiv-arb/bitget-koru/refresh',
    '/api/exdiv-arb/bitget-koru/preview/plan',
    '/api/exdiv-arb/bitget-koru/preview/open',
    '/api/exdiv-arb/bitget-koru/preview/close',
    '/api/exdiv-arb/bitget-koru/preview/rebalance',
    '/api/exdiv-arb/bitget-koru/preview/repair',
  ]) {
    assert.equal(classifyHighRiskWrite('POST', readonlyPath), null, `只读/预览路径 POST ${readonlyPath} 不应触发 Step-Up`);
    assert.equal(classifyHighRiskWrite('GET', readonlyPath), null, `GET ${readonlyPath} 不应触发 Step-Up`);
  }

  // 动态凭据自动发现须包含 file:exdiv-bitget-koru-accounts.json
  const dir = makeDir('tp-sec-bitget-koru-');
  let runtime: ReturnType<typeof createSecurityRuntime> | undefined;
  try {
    writeFileSync(join(dir, 'exdiv-bitget-koru-accounts.json'), '{"encrypted":"x"}', { mode: 0o600 });
    runtime = createSecurityRuntime({ dir, log() {} });
    const items = runtime.keyRotation.view().items;
    assert.ok(
      items.some(i => i.id === 'file:exdiv-bitget-koru-accounts.json' && i.kind === 'api_key'),
      '应自动发现除息套利 Bitget 50× 四腿凭据池 file:exdiv-bitget-koru-accounts.json',
    );
  } finally {
    runtime?.close();
    removeTempDir(dir);
  }
});
