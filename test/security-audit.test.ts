// 安全加固与不可篡改审计全量单测与集成测试（docs/security-audit.md）：
// - RFC 6238 TOTP 标准向量（SHA-1/SHA-256/SHA-512）、±1 窗口、单调步长防重放、8 恢复码 scrypt 一次性核销、L207 删档/符号链接/权限校验；
// - 持久化防爆破跨重启保持锁定、IPv6 /64 归并、access-url 解除锁定；
// - 2FA 两步登录（totp_required HTML + JSON）、高危写接口（含版本化路径）403 step_up_required 与会话绑定 5 分钟令牌；
// - 只追加 SHA-256 哈希链防篡改 verifyChain()、多维筛选、CSV 公式注入中和、密钥/密码/私钥/Webhook 零泄露；
// - 密钥与热钱包轮换元数据发现、超期按周期去重飞书提醒、只读令牌全 403 与前端纯逻辑单测。
import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createExecutorServer } from './executor-http-fixture.ts';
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
import { createAuditLogStore, redactAuditText } from '../src/security/audit-log.ts';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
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
} from '../web/src/security-audit-form.ts';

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
    '/api/cex-wick/emergency-cancel',
    '/api/trade-requests/v1/write/cex-wick/emergency-cancel',
    '/api/cex-wick/positions/pos-1/unwind',
    '/api/apyx/exec/wallet/setup',
    '/api/apyx/exec/wallet/approve',
    '/api/apyx/flash-loop/vault/emergency-pause',
    '/api/mev/live/start',
    '/api/trade-requests/v1/write/mev/live/start',
    '/api/mev/setup/deploy',
    '/api/security/totp/disable',
    '/api/feishu-alerts/fallback',
    '/api/feishu-alerts/fallback/remove',
    '/api/native-spread/okx-account',
  ];
  for (const path of highRiskPaths) {
    assert.ok(classifyHighRiskWrite('POST', path) !== null, `应当识别为高危写接口：${path}`);
  }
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
    for (const p of ['/api/security/totp/setup', '/api/security/step-up', '/api/security/audit/verify', '/api/security/totp/disable']) {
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
    const freshStepUp = await postJson('/api/security/step-up', cookieC, { code: disableTotpCode });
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

    const view1 = runtime.keyRotation.view();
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
