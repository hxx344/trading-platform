// 安全加固与不可篡改审计全量单测与集成测试（docs/security-audit.md）：
// - RFC 6238 TOTP 标准向量（SHA-1/SHA-256/SHA-512）、±1 窗口、单调步长防重放、8 恢复码 scrypt 一次性核销、L207 删档/符号链接/权限校验；
// - 持久化防爆破跨重启保持锁定、IPv6 /64 归并、access-url 解除锁定；
// - 2FA 两步登录（totp_required HTML + JSON）、高危写接口（含版本化路径）403 step_up_required 与会话绑定 5 分钟令牌；
// - 只追加 SHA-256 哈希链防篡改 verifyChain()、多维筛选、CSV 公式注入中和、密钥/密码/私钥/Webhook 零泄露；
// - 密钥与热钱包轮换元数据发现、超期按周期去重飞书提醒、只读令牌全 403 与前端纯逻辑单测。
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { request as httpRequest } from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { assetModule } from '../src/asset/module.ts';
import { ContractError } from '../src/contracts.ts';
import { DEX_PAGE_WRITE_PATHS, routePage, type VarLighterViews } from '../src/dex/host.ts';
import { DEX_COMMANDS, DEX_OPERATIONS } from '../src/dex/trade-commands.ts';
import { executionHttp } from '../src/http-execution.ts';
import { operationsHttp } from '../src/http-operations.ts';
import { MONITOR_WRITE_ROUTES, monitorHttp, type MonitorHttpViews } from '../src/monitor/http.ts';
import { createOilRules } from '../src/oil/rules.ts';
import { replayHttp } from '../src/replay/http.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { registerModuleHttp, type ModuleHttp, type ModuleRequest } from '../src/module-routes.ts';
import { crossExTradeRequests } from '../src/crossex/module.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { FREE_FAILURES, GLOBAL_LOGIN_LIMITS, hashPassword, parsePasswordHash } from '../src/login-password.ts';
import { createReadTokens, READ_SCOPES } from '../src/read-token.ts';
import { analyticsHttp } from '../src/service/analytics/http.ts';
import { cockpitHttp } from '../src/service/cockpit-http.ts';
import { nativeSpreadExecution, verifyNativeSpreadExecution } from '../src/service/executor-capabilities.ts';
import { assembleExecutorModules, SERVICE_MODULE_KEYS } from '../src/service/executor-modules.ts';
import { independentTradeRequestReaders } from '../src/service/independent-trade-requests.ts';
import { buildServiceModuleManifest, type ModuleManifestInput } from '../src/service/module-registry.ts';
import { prepareObserverModules } from '../src/service/observer-modules.ts';
import { createControl } from '../src/control/main.ts';
import { isNonAuditedWriteRoute } from '../src/http.ts';
import { isDisplayRead } from '../src/read-view.ts';
import { KEY_ROTATION_CHECK_MS } from '../src/service/runtime-assembly.ts';
import { createSecurityRuntime, discoverRuntimeKeyMetadata } from '../src/service/security-wiring.ts';
import { tradeRequestStatusHttp, tradeRequestWriteDomain } from '../src/trade-request-http.ts';
import { tradeRequestWritePath, type TradeRequestStatusReaders } from '../src/trade-request.ts';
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
import { securityHttp } from '../src/security/http.ts';
import { stepUpScope } from '../src/security/step-up-scope.ts';
import { classifyHighRiskWrite, createStepUpManager, HIGH_RISK_POLICY_ENTRIES, normalizeWritePath } from '../src/security/step-up.ts';
import {
  auditWriteRoutePolicy,
  EXEMPT_WRITE_ROUTES,
  matchExemptWriteRoutes,
  type AuditedWriteRoute,
  type WriteRouteMethod,
} from '../src/security/write-route-policy.ts';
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
    '/api/risk/loss-breaker/config',
    '/api/risk/loss-breaker/release',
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
      '/api/security/trading-mode/exit']) {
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

test('24 小时持久交易模式覆盖日常交易、调杠杆与策略参数，重启保留、改密码/2FA/校时/设备变更即失效，取消勾选退回 5 分钟单页令牌', async t => {
  const dir = makeDir();
  let at = 1_700_000_000_000;
  let steady = 0;
  const now = () => at;
  const ALT_PASSWORD_HASH = parsePasswordHash(await hashPassword('another-strong-password-456'));
  const open = (pwd = PASSWORD_HASH) => createSecurityRuntime({ dir, password: pwd, now, log() {} });
  let rt = open();
  t.after(() => { rt.close(); removeTempDir(dir); });
  const restart = (pwd = PASSWORD_HASH) => { rt.close(); rt = open(pwd); };

  const browser = {
    userAgent: 'fixture-A',
    proof: '',
    proofMaxAge: undefined as number | undefined,
    updateProof: '',
    isCurrent: () => true,
    setProof(value: string, maxAgeSeconds?: number) { this.proof = value; this.proofMaxAge = maxAgeSeconds; },
    setUpdateProof(value: string) { this.updateProof = value; },
  };
  const sid = 'session-persist-9f2c8d1a4b6e';
  const auth = () => ({ sessionId: sid, ipKey: 'client', password: PASSWORD, browser });
  const mode = () => rt.stepUp.issue({ ...auth(), scope: 'trade', tradingMode: true });
  const allowed = (path: string, opts: { token?: string; controlAction?: unknown; device?: typeof browser; sessionId?: string } = {}) =>
    rt.stepUp.checkWrite({
      method: 'POST',
      path,
      sessionId: opts.sessionId ?? sid,
      token: opts.token,
      controlAction: opts.controlAction,
      userAgent: (opts.device ?? browser).userAgent,
      proof: (opts.device ?? browser).proof,
      updateProof: (opts.device ?? browser).updateProof,
    }).ok;

  // 未启用 2FA 且未开启 requireWithout2fa 时拒绝签发交易模式
  await assert.rejects(mode(), { code: 'trading_mode_unavailable' });

  rt.stepUp.setRequireWithout2fa(true);
  const setup = rt.totp.beginSetup(sid);
  await rt.totp.confirmSetup(sid, generateTotp(setup.secretBase32, at));

  // 非 trade 范围绝不允许开启交易模式
  for (const scope of ['risk', 'standard', 'disable', 'regenerate', 'update'] as const) {
    await assert.rejects(rt.stepUp.issue({ ...auth(), scope, tradingMode: true }), { code: 'trading_mode_unavailable' });
  }

  const ruleId = randomUUID();
  const includedPaths: readonly [string, unknown?][] = [
    ['/api/crossex/start'],
    ['/api/crossex/balance'],
    ['/api/crossex/rebalance'],
    ['/api/crossex/leverage'],
    ['/api/crossex/rebalance-config'],
    ['/api/crossex/control', 'pause'],
    ['/api/crossex/control', 'stop'],
    ['/api/crossex/control', 'resume'],
    ['/api/crossex/control', 'resume-hedge'],
    ['/api/crossex/control', 'edit-plan'],
    ['/api/native-spread/start'],
    ['/api/native-spread/pause'],
    ['/api/native-spread/rule-preview'],
    ['/api/native-spread/rule-control'],
    [`/api/oil/rules/${ruleId}/update`],
    ['/api/exdiv-arb/settings'],
    ['/api/exdiv-arb/auto-rules'],
    ['/api/exdiv-arb/koru-rebalance/config'],
    ['/api/exdiv-arb/bitget-koru/config'],
    ['/api/apyx/exec/config'],
    ['/api/options/auto-open'],
    ['/api/varlighter/settings'],
    ['/api/varlighter/commands/v1/settings'],
    ['/api/varlighter/live/settings'],
    ['/api/varlighter/commands/v1/live-settings'],
    ['/api/varlighter/scalp/config'],
    ['/api/varlighter/commands/v1/scalp-config'],
    ['/api/varlighter/maker/config'],
    ['/api/varlighter/commands/v1/maker-config'],
    ['/api/varlighter/double-maker/config'],
    ['/api/varlighter/commands/v1/double-maker-config'],
    ['/api/varlighter/arb/config'],
    ['/api/varlighter/commands/v1/arb-config'],
    ['/api/varlighter/pair-mode'],
    ['/api/varlighter/commands/v1/pair-mode'],
    ['/api/risk/kill-switch'],
    ['/api/exdiv-arb/close'],
  ];

  const excludedPaths: readonly [string, unknown?][] = [
    ['/api/crossex/control', 'reconcile'],
    ['/api/crossex/control', 'reconcile-rebalance'],
    ['/api/crossex/control', 'handoff'],
    ['/api/crossex/control', 'archive-missing'],
    ['/api/crossex/control', 'resolve-conflict'],
    ['/api/crossex/control', 'handoff-conflict'],
    ['/api/crossex/control', 'unknown'],
    ['/api/crossex/control', null],
    ['/api/crossex/settle-leverage'],
    ['/api/crossex/portfolio'],
    ['/api/risk/l205/quotas'],
    ['/api/risk/loss-breaker/config'],
    ['/api/risk/loss-breaker/release'],
    ['/api/apyx/flash-loop/config'],
    ['/api/mev/settings'],
    ['/api/mev/tokens'],
    ['/api/apyx/reset-vault-rate-peak'],
    ['/api/apyx/exec/reset-supply-baseline'],
    ['/api/apyx/flash-loop/reset-reverts'],
    ['/api/apyx/exec/vault/emergency-pause'],
    ['/api/apyx/exec/wallet/approve'],
    ['/api/crossex/setup'],
    ['/api/varlighter/live/keys'],
    ['/api/asset/evm-wallets/key'],
    ['/api/read-token/generate'],
    ['/api/credential-reuse'],
    ['/api/exdiv-arb/events'],
    ['/api/exdiv-arb/events/ev-1/delete'],
    ['/api/exdiv-arb/auto-rules/r-1/delete'],
    [`/api/oil/rules/${ruleId}/delete`],
    [`/api/oil/rules/${ruleId}/reset`],
    ['/api/feishu-alerts/fallback'],
    ['/api/daily-report/robot'],
    ['/api/security/settings'],
    ['/api/security/totp/disable'],
    ['/api/security/totp/regenerate-recovery'],
    ['/api/update/apply'],
  ];

  // 1. 取消勾选交易模式：签发 5 分钟本页内存 trade 令牌，覆盖同一组交易/调杠杆/改策略，不产生 standard 授权，重启失效
  const brief = await rt.stepUp.issue({ ...auth(), scope: 'trade' });
  assert.ok(brief.token.startsWith('tps_'));
  assert.equal(brief.ttlMs, 300_000);
  assert.equal(rt.stepUp.status(sid, browser).tradingMode, null);
  assert.equal(rt.stepUp.status(sid, browser).sessionStepUpExpiresAt, null);
  for (const [path, action] of includedPaths) {
    for (const candidate of [path, tradeRequestWritePath(path as `/api/${string}`)]) {
      assert.equal(allowed(candidate, { token: brief.token, controlAction: action }), true, `短时 trade 应放行 ${candidate} ${String(action ?? '')}`);
      assert.equal(allowed(candidate, { token: brief.token, controlAction: action, sessionId: 'other' }), false);
    }
  }
  for (const [path, action] of excludedPaths) {
    for (const candidate of [path, tradeRequestWritePath(path as `/api/${string}`)]) {
      assert.equal(allowed(candidate, { token: brief.token, controlAction: action }), false, `短时 trade 绝不可放行 ${candidate} ${String(action ?? '')}`);
    }
  }
  at += 300_000;
  assert.equal(allowed('/api/crossex/start', { token: brief.token }), false);

  // 2. 开启 24 小时持久交易模式：签发 Cookie(Max-Age=86400) 与 trading_grants 摘要，无 30 分钟空闲锁，重启保留
  const started = await mode();
  assert.equal(started.token, '');
  assert.equal(started.tradingMode, true);
  assert.equal(started.ttlMs, 86_400_000);
  assert.equal(started.expiresAt, at + 86_400_000);
  assert.equal(browser.proofMaxAge, 86_400);
  const initialLeft = rt.stepUp.status(sid, browser).tradingMode?.remainingMs ?? 0;
  assert.ok(initialLeft <= 86_400_000 && initialLeft > 86_395_000);
  assert.equal(rt.stepUp.status(sid, browser).sessionStepUpExpiresAt, null);

  const persistedRow = rt.database.db.prepare('SELECT * FROM trading_grants').get()!;
  assert.equal(JSON.stringify(persistedRow).includes(browser.proof), false, 'trading_grants 绝不可明文落盘 proof');
  assert.equal(JSON.stringify(persistedRow).includes(sid), false, 'trading_grants 绝不可明文落盘 sessionId');

  for (const [path, action] of includedPaths) {
    for (const candidate of [path, tradeRequestWritePath(path as `/api/${string}`)]) {
      assert.ok(classifyHighRiskWrite('POST', candidate), candidate);
      assert.equal(allowed(candidate, { controlAction: action }), true, `交易模式应放行 ${candidate} ${String(action ?? '')}`);
      assert.equal(allowed(candidate, { controlAction: action, sessionId: 'other' }), false);
    }
  }
  for (const [path, action] of excludedPaths) {
    for (const candidate of [path, tradeRequestWritePath(path as `/api/${string}`)]) {
      assert.equal(allowed(candidate, { controlAction: action }), false, `交易模式绝不可放行 ${candidate} ${String(action ?? '')}`);
    }
  }
  // 校验标签语义：策略参数 -> 修改策略参数，调杠杆 -> 调整杠杆，CrossEx 日常控制 -> CrossEx 任务控制
  assert.equal(rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/rebalance-config', sessionId: 'other', token: undefined }).ok, false);
  const stratDenied = rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/rebalance-config', sessionId: 'other', token: undefined });
  assert.equal(stratDenied.ok, false);
  if (!stratDenied.ok) assert.equal(stratDenied.label, '修改策略参数');

  // 独立验证 update 授权与 trading_grants 互不干扰
  await rt.stepUp.issue({ ...auth(), scope: 'update' });
  assert.equal(allowed('/api/update/apply'), true);

  // 12 小时完全无操作 + 正常重启 -> 仍然有效，剩余正好 12 小时
  at += 12 * 3_600_000;
  restart();
  assert.equal(allowed('/api/crossex/start'), true, '无空闲锁且重启后 12 小时仍有效');
  assert.equal(allowed('/api/crossex/leverage'), true);
  assert.equal(allowed('/api/crossex/control', { controlAction: 'edit-plan' }), true);
  const midLeft = rt.stepUp.status(sid, browser).tradingMode?.remainingMs ?? 0;
  assert.ok(midLeft <= 12 * 3_600_000 && midLeft > 12 * 3_600_000 - 5_000);

  // 24h - 1ms 有效，满 24h 精确失效
  at = started.expiresAt - 1;
  assert.equal(allowed('/api/crossex/start'), true);
  at++;
  assert.equal(allowed('/api/crossex/start'), false);
  assert.equal(rt.stepUp.status(sid, browser).tradingMode, null);

  // 3. 缺少 Cookie 或更换 User-Agent 立即撤销交易授权，但绝不影响同会话独立的系统更新证明
  await mode();
  await rt.stepUp.issue({ ...auth(), scope: 'update' });
  assert.equal(allowed('/api/crossex/start', { device: { ...browser, proof: '' } }), false);
  assert.equal(allowed('/api/crossex/start'), false);
  assert.equal(allowed('/api/update/apply'), true, '交易模式 Cookie 缺失不得误伤独立系统更新证明');
  await mode();
  assert.equal(allowed('/api/crossex/start', { device: { ...browser, userAgent: 'fixture-B' } }), false);
  assert.equal(allowed('/api/crossex/start'), false);

  // 4. 修改登录密码后重启 -> 旧交易模式与系统更新授权全部失效
  await mode();
  await rt.stepUp.issue({ ...auth(), scope: 'update' });
  restart(ALT_PASSWORD_HASH);
  assert.equal(allowed('/api/crossex/start'), false, '修改登录密码后旧交易模式必须失效');
  assert.equal(allowed('/api/update/apply'), false, '修改登录密码后旧更新授权必须失效');
  restart(PASSWORD_HASH);

  // 5. 2FA 恢复码重置、外部删 totp.json 与策略变更（含 BEFORE DELETE 拒删触发器）：本进程与重启后均 fail-closed
  await mode();
  rt.database.db.exec("CREATE TRIGGER deny_trade_delete BEFORE DELETE ON trading_grants BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await rt.totp.regenerateRecoveryCodes();
  assert.equal(allowed('/api/crossex/start'), false, '恢复码重置即使无法删表行也须立刻拒绝');
  restart();
  assert.equal(allowed('/api/crossex/start'), false, '恢复码重置重启后不能复活旧交易模式');

  await mode();
  rmSync(join(dir, TOTP_FILE));
  assert.equal(allowed('/api/crossex/start'), false, '外部移除 2FA 后不能沿用旧交易模式，即使仍有密码校验策略');
  restart();
  assert.equal(allowed('/api/crossex/start'), false);

  // 6. 在途撤销、系统校时回拨与写库失败 fail-closed
  const db = openSecurityDatabase(makeDir());
  const clockDir = makeDir();
  t.after(() => { db.close(); removeTempDir(clockDir); });
  const clockStep = createStepUpManager({
    db: db.db,
    totp: openTotpManager({ dir: clockDir, now, log() {} }),
    throttle: createPersistentLoginThrottle(db.db, { now }),
    now,
    monotonicNow: () => steady,
    verifyLoginPassword: async input => input === PASSWORD,
  });
  clockStep.setRequireWithout2fa(true);
  const cBrowser = { userAgent: 'clock-A', proof: '', isCurrent: () => true, setProof(v: string) { this.proof = v; } };
  const cAuth = { sessionId: 'c', ipKey: 'client', password: PASSWORD, scope: 'trade' as const, tradingMode: true, browser: cBrowser };
  const cOk = () => clockStep.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'c', token: undefined, ...cBrowser }).ok;

  for (const revoke of [() => clockStep.revokeSession('c'), () => clockStep.revokeAll()]) {
    const issuing = clockStep.issue(cAuth);
    revoke();
    await assert.rejects(issuing, { code: 'step_up_revoked' });
    assert.equal(cOk(), false);
  }
  await clockStep.issue(cAuth);
  assert.equal(cOk(), true);
  steady += 86_400_000;
  at += 86_399_000;
  assert.equal(cOk(), false, '单调时钟已满 24 小时，墙钟回拨不可延期');
  await clockStep.issue(cAuth);
  at--;
  assert.equal(cOk(), false, '墙钟倒退低于签发时间须立即撤权');
  at++;
  assert.equal(cOk(), false);
  cBrowser.proof = '';
  db.db.exec("CREATE TRIGGER reject_trade_insert BEFORE INSERT ON trading_grants BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  await assert.rejects(clockStep.issue(cAuth), { code: 'trading_grant_failed' });
  assert.equal(cBrowser.proof, '', '写库失败绝不可下发 _trade Cookie');
  assert.equal(cOk(), false);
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
  assert.equal((await post(stepPath, { password: PASSWORD, scope: 'trade', tradingSetup: true })).status, 400);
  assert.equal((await post(stepPath, { password: PASSWORD, scope: 'trade', scopes: ['standard'] })).status, 400);
  const mode = await post(stepPath, { password: PASSWORD, scope: 'trade', tradingMode: true });
  assert.equal(mode.status, 200);
  const setCookie = mode.headers.get('set-cookie')!;
  assert.match(setCookie, /_trade=[A-Za-z0-9_-]{43}; Path=\/api\/; HttpOnly; SameSite=Strict; Max-Age=86400$/);
  const issuedMode = await mode.json() as import('../src/security/types.ts').StepUpIssueReply;
  assert.equal(issuedMode.token, '', '交易模式不返回可复用的交易令牌');
  assert.equal(issuedMode.tradingMode, true);
  assert.equal(issuedMode.ttlMs, 86_400_000);
  const tradeProof = setCookie.split(';')[0]!.split('=')[1]!;
  cookie += '; ' + setCookie.split(';')[0];
  for (const action of ['stop', 'pause', 'resume', 'resume-hedge', 'edit-plan']) {
    const body = { requestId: 'sample-' + action, action, jobId: 'test' };
    assert.equal((await post(control, body)).status, 400);
    assert.equal((await post(numbered, body)).status, 200);
    assert.deepEqual(commands.at(-1), body);
  }
  for (const action of ['archive-missing', 'handoff', 'resolve-conflict', 'handoff-conflict', 'reconcile', 'reconcile-rebalance', 'edit-plan ', 'unknown', null]) {
    for (const path of [control, numbered]) {
      const result = await post(path, { requestId: 'review', action });
      assert.equal(result.status, 403);
      assert.equal((await result.json() as { scope: string }).scope, 'standard');
    }
  }
  assert.equal((await post(numbered, { action: 'stop' })).status, 400);
  assert.equal(commands.length, 5);
  const short = await (await post(stepPath, { password: PASSWORD })).json() as { token: string };
  assert.equal((await post(numbered, { requestId: 'review', action: 'handoff' }, short.token)).status, 200);
  assert.equal(commands.length, 6);
  const audit = JSON.stringify(rt.audit.query({ limit: 100 }));
  assert.ok(!audit.includes(tradeProof) && !audit.includes(short.token));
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
          `POST /api/confirm HTTP/1.1\r\n`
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
    const entries = security.audit.query({ q: '/api/confirm', limit: 10 }).items.filter(e => e.path === '/api/confirm');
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

// ---- Issue #268：生产写路由与高危二次校验策略可执行全覆盖门禁 ----

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const SAMPLE_UUID = '11111111-2222-4333-8444-555555555555';
const SAMPLE_HEX16 = '0123456789abcdef';
const SAMPLE_EXDIV_POS = 'exp-12345678';
const SAMPLE_SLUG = 'evt-sample-1';
const SAMPLE_REPORT_ID = 'rpt_20261225_01';

const REGEX_ID_PLACEHOLDERS: readonly [string, string][] = [
  ['([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', SAMPLE_UUID],
  ['[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', SAMPLE_UUID],
  ['([0-9a-f-]{36})', SAMPLE_UUID],
  ['[0-9a-f-]{36}', SAMPLE_UUID],
  ['([0-9A-Fa-f-]{36})', SAMPLE_UUID],
  ['[0-9A-Fa-f-]{36}', SAMPLE_UUID],
  ['([0-9a-f]{16})', SAMPLE_HEX16],
  ['[0-9a-f]{16}', SAMPLE_HEX16],
  ['(exp-[0-9a-f-]{6,36})', SAMPLE_EXDIV_POS],
  ['exp-[0-9a-f-]{6,36}', SAMPLE_EXDIV_POS],
  ['([a-z0-9][a-z0-9_-]{1,63})', SAMPLE_SLUG],
  ['([0-9A-Za-z_-]{8,64})', SAMPLE_REPORT_ID],
];

/**
 * 动态展开模块 RegExp 路由的全部字面分支为具体样本路径。
 * 任何未知正则结构立即抛错，防止新增动态写路由绕过全覆盖检查。
 */
function expandRegexRouteSamples(pattern: RegExp): `/api/${string}`[] {
  let body = pattern.source;
  assert.ok(body.startsWith('^') && body.endsWith('$'), `模块写路由正则须全路径锚定：/${pattern.source}/${pattern.flags}`);
  body = body.slice(1, -1).replaceAll('\\/', '/');
  for (const [token, sample] of REGEX_ID_PLACEHOLDERS) {
    body = body.replaceAll(token, sample);
  }
  const altRegex = /\((?:(?:\?:)?)([a-zA-Z0-9_-]+(?:\|[a-zA-Z0-9_-]+)+)\)/g;
  let expanded: string[] = [body];
  let match: RegExpExecArray | null;
  while ((match = altRegex.exec(body)) !== null) {
    const full = match[0]!;
    const branches = match[1]!.split('|');
    expanded = expanded.flatMap(tpl => branches.map(branch => tpl.replace(full, branch)));
  }
  const out: `/api/${string}`[] = [];
  for (const candidate of expanded) {
    assert.ok(
      /^\/api\/[a-zA-Z0-9/_-]+$/.test(candidate),
      `存在未识别的动态写路由正则结构，请审查并登记展开规则：/${pattern.source}/${pattern.flags} -> ${candidate}`,
    );
    assert.ok(
      pattern.test(candidate),
      `展开样本未命中原正则：${candidate} !~ /${pattern.source}/${pattern.flags}`,
    );
    out.push(candidate as `/api/${string}`);
  }
  return out;
}

/** 扫描 TypeScript AST 中全部以 `/api/` 开头的字符串字面量与正则字面量，防止底层手写分支漂移。 */
function collectApiLiteralsAndRegexes(relativeFile: string): { strings: Set<string>; regexes: Set<string> } {
  const full = join(REPO_ROOT, relativeFile);
  const sf = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
  const strings = new Set<string>();
  const regexes = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text.startsWith('/api/')) strings.add(node.text);
    } else if (ts.isRegularExpressionLiteral(node) && node.text.includes('\\/api\\/')) {
      regexes.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { strings, regexes };
}

function collectApiStringLiterals(relativeFile: string): Set<string> {
  return collectApiLiteralsAndRegexes(relativeFile).strings;
}

/**
 * 扫描 src/dex/host.ts 中 routePage() 的全部 ASCII 字符串字面量、正则与非 GET 方法分支，
 * 防止未来以联合条件、正则、switch 或映射表新增未登记写路由时逃过覆盖审计（#268 P2-2）。
 */
function inspectDexRoutePageAst(): { asciiStrings: Set<string>; regexes: Set<string>; unexpectedMethods: Set<string> } {
  const full = join(REPO_ROOT, 'src/dex/host.ts');
  const sf = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
  const fn = sf.statements.find(
    (st): st is ts.FunctionDeclaration => ts.isFunctionDeclaration(st) && st.name?.text === 'routePage',
  );
  assert.ok(fn, 'src/dex/host.ts 中必须存在 routePage 函数');
  const asciiStrings = new Set<string>();
  const regexes = new Set<string>();
  const unexpectedMethods = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (node.text === 'PUT' || node.text === 'DELETE' || node.text === 'PATCH') {
        unexpectedMethods.add(node.text);
      } else if (/^[a-zA-Z0-9_/-]+$/.test(node.text)) {
        asciiStrings.add(node.text);
      }
    } else if (ts.isRegularExpressionLiteral(node)) {
      regexes.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(fn);
  return { asciiStrings, regexes, unexpectedMethods };
}

/**
 * 静态源码核对：除动态回退模块（monitor、varlighter）外，全部带 fallback 的模块文件
 * 其 fallback 处理器仅做鉴权与 404 返回，绝不调用 readJson、不含非 GET 写分支、不返回非 404 状态码（#268 P2-2）。
 */
const STATIC_404_FALLBACK_FILES: Readonly<Record<string, string>> = {
  apyx: 'src/apyx/http.ts',
  asset: 'src/asset/http.ts',
  capYt: 'src/cap-yt/http.ts',
  dailyReport: 'src/daily-report/http.ts',
  fundingArb: 'src/funding-arb/http.ts',
  fundingbook: 'src/fundingbook/http.ts',
  mev: 'src/mev/http.ts',
  oil: 'src/oil/module-http.ts',
  options: 'src/options/module-http.ts',
  optionsIv: 'src/options/iv-http.ts',
  security: 'src/security/http.ts',
  tokenRegime: 'src/token-regime/http.ts',
  onchainDiscount: 'src/onchain-discount/http.ts',
};

function assertStatic404FallbackSource(moduleKey: string, relativeFile: string): void {
  const full = join(REPO_ROOT, relativeFile);
  const sf = ts.createSourceFile(full, readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true);
  const fallbackArrays: ts.ArrayLiteralExpression[] = [];
  const collectFallbacks = (node: ts.Node): void => {
    if (
      ts.isPropertyAssignment(node)
      && ts.isIdentifier(node.name)
      && node.name.text === 'fallbacks'
      && ts.isArrayLiteralExpression(node.initializer)
    ) {
      fallbackArrays.push(node.initializer);
    }
    ts.forEachChild(node, collectFallbacks);
  };
  collectFallbacks(sf);
  assert.ok(fallbackArrays.length > 0, `${moduleKey} (${relativeFile}) 未找到 fallbacks 声明`);

  // 仅收集落于 fallback 词法作用域链（顶层语句 + 所在工厂函数块）的 helper 绑定，避免误命中同级 route 处理器的局部 `const body`。
  const collectLexicalHelpers = (origin: ts.Node): Map<string, ts.Node> => {
    const scopeNodes: (readonly ts.Statement[])[] = [];
    const blocks: ts.Node[] = [];
    for (let cur: ts.Node | undefined = origin; cur; cur = cur.parent) {
      if (ts.isBlock(cur) || ts.isSourceFile(cur)) blocks.push(cur);
    }
    blocks.reverse(); // 外层优先，内层覆盖同名绑定
    const helpers = new Map<string, ts.Node>();
    for (const scope of blocks) {
      const stmts = ts.isSourceFile(scope) ? scope.statements : (scope as ts.Block).statements;
      scopeNodes.push(stmts);
    }
    for (const stmts of scopeNodes) {
      for (const stmt of stmts) {
        if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
          helpers.set(stmt.name.text, stmt.body);
        } else if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.initializer) {
              helpers.set(decl.name.text, decl.initializer);
            }
          }
        }
      }
    }
    return helpers;
  };

  const isValueReferenceIdentifier = (id: ts.Identifier): boolean => {
    const parent = id.parent;
    if (!parent) return false;
    if (ts.isPropertyAssignment(parent) && parent.name === id) return false;
    if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false;
    if (ts.isParameter(parent) && parent.name === id) return false;
    if (ts.isBindingElement(parent) && parent.name === id) return false;
    if (ts.isMethodDeclaration(parent) && parent.name === id) return false;
    if (ts.isVariableDeclaration(parent) && parent.name === id) return false;
    if (ts.isFunctionDeclaration(parent) && parent.name === id) return false;
    return true;
  };

  for (const arr of fallbackArrays) {
    const helpers = collectLexicalHelpers(arr);
    const visited = new Set<ts.Node>();
    const inspectHandlerNode = (node: ts.Node): void => {
      if (visited.has(node)) return;
      visited.add(node);
      if (ts.isIdentifier(node) && node.text === 'readJson') {
        assert.fail(`${moduleKey} (${relativeFile}) fallback 不得调用 readJson 处理写请求`);
      }
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node))
        && (node.text === 'POST' || node.text === 'PUT' || node.text === 'DELETE' || node.text === 'PATCH')) {
        assert.fail(`${moduleKey} (${relativeFile}) fallback 不得包含写方法分支：${node.text}`);
      }
      if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'status' && ts.isNumericLiteral(node.initializer)) {
        assert.equal(node.initializer.text, '404', `${moduleKey} (${relativeFile}) fallback 仅允许返回 404 状态码`);
      }
      if (ts.isRegularExpressionLiteral(node)) {
        assert.fail(`${moduleKey} (${relativeFile}) fallback 不得包含正则路径分发：${node.text}`);
      }
      // 跟随词法作用域内的值引用 helper（如 missing / fallback / notConfigured / noOil / notFound / unavailable / requireSession）
      if (ts.isIdentifier(node) && isValueReferenceIdentifier(node)) {
        const helperBody = helpers.get(node.text);
        if (helperBody) inspectHandlerNode(helperBody);
      }
      ts.forEachChild(node, inspectHandlerNode);
    };

    for (const el of arr.elements) {
      assert.ok(ts.isObjectLiteralExpression(el), `${moduleKey} (${relativeFile}) fallback 项须为对象字面量`);
      const handleProp = el.properties.find(
        p => (ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p))
          && ts.isIdentifier(p.name)
          && p.name.text === 'handle',
      );
      assert.ok(handleProp, `${moduleKey} (${relativeFile}) fallback 项缺少 handle`);
      inspectHandlerNode(ts.isPropertyAssignment(handleProp) ? handleProp.initializer : handleProp);
    }
  }
}

/** 离线构建真实生产模块清单 + 公共与安全 HTTP 模块 + 核心/DEX/Monitor 写路由与版本化映射。 */
function collectProductionWriteRoutes(): {
  routes: AuditedWriteRoute[];
  modules: ModuleHttp[];
  tradeReaders: TradeRequestStatusReaders;
  cleanup: () => void;
} {
  const dir = makeDir('tp-sec-route-policy-');
  const memDb = new DatabaseSync(':memory:');
  const harness = createHarness();
  const oilRules = createOilRules({ file: join(dir, 'oil-rules.sqlite'), venues: ['binance'], books: () => [] });
  const secRuntime = createSecurityRuntime({ dir, password: PASSWORD_HASH, log() {} });

  const stubAccount = { view: () => ({}), update: async () => ({}), remove: async () => ({}) };
  const stubVenues = {
    variationalSession: {
      tradingView: () => ({}),
      update: async () => ({}),
      refreshNow: async () => ({}),
      remove: async () => ({}),
      loop: async () => {},
    },
    hyperliquidAccount: stubAccount,
    okxAccountHandler: stubAccount,
    asterAccount: stubAccount,
    bitgetAccount: stubAccount,
    gateAccount: stubAccount,
    lighterAccount: stubAccount,
    rhLighterAccount: stubAccount,
    hlXyzAccount: stubAccount,
    cexAccountsView: () => ({}),
    nativeDetails: async () => ({}),
    nativeFunding: async () => ({}),
    stopAllAccounts() {},
  } as unknown as ModuleManifestInput['venues'];

  const noopAsync = async () => ({});
  const stubDailyReport = {
    view: () => ({ available: true, storeError: null, running: null, settings: { enabled: false } }),
    getReport: () => ({}),
    refresh: () => ({}),
    cancel: () => ({}),
    saveSettings: () => ({}),
    saveRobot: noopAsync,
    removeRobot: noopAsync,
    testRobot: noopAsync,
    resendReport: noopAsync,
    tick: noopAsync,
    abort() {},
    close: noopAsync,
  } as unknown as NonNullable<ModuleManifestInput['domains']['dailyReport']>;

  const stubDomains = {
    mev: { views: { state: () => ({}), settings: () => ({}), start: () => ({}), stop: () => ({}), tokens: () => ({}), setup: () => ({}), deploy: () => ({}), reset: () => ({}), rpc: () => ({}), failure: () => ({ status: 500, body: { code: 'internal', message: 'stub' }, internal: false }) }, loop: async () => {}, shutdown: () => {} },
    fundingbook: { views: { state: () => ({}), round: () => ({}), settings: () => ({}), plan: () => ({}), reset: () => ({}), failure: () => ({ status: 500, body: { code: 'internal', message: 'stub' }, internal: false }) }, loop: async () => {}, shutdown: () => {} },
    dailyReport: stubDailyReport,
    cockpit: { module: { http: cockpitHttp(undefined), run: async () => {}, beginStop() {} } },
    replaySim: { module: { http: replayHttp(undefined) } },
    analytics: { module: { http: analyticsHttp(undefined), run: async () => {}, beginStop() {} }, busy: () => [] },
  } as unknown as ModuleManifestInput['domains'];

  const observation = prepareObserverModules({ config: { news: false, varScreener: false }, dir, externalFunding: () => null });
  const manifest = buildServiceModuleManifest({
    config: {} as ModuleManifestInput['config'],
    db: memDb,
    executor: harness.ex,
    observation,
    venues: stubVenues,
    domains: stubDomains,
    notifier: { notify: () => null, notifyOnce: () => false },
    log() {},
    nativeSpreadExecution,
    verifyNativeSpreadExecution,
    assetModule,
  });

  // 经真实 assembleExecutorModules 校验 25 个服务模块与全部 ModuleHttpContract 契约一致。
  assembleExecutorModules(manifest, SERVICE_MODULE_KEYS);

  const tradeReaders: TradeRequestStatusReaders = {
    ...harness.ex.tradeRequestReaders,
    ...independentTradeRequestReaders({}),
    'oil-rules': oilRules.tradeRequests,
  };

  const modules: ModuleHttp[] = [
    executionHttp(harness.ex),
    operationsHttp(undefined),
    tradeRequestStatusHttp(tradeReaders),
    securityHttp({
      totp: secRuntime.totp,
      throttle: secRuntime.throttle,
      audit: secRuntime.audit,
      stepUp: secRuntime.stepUp,
      keyRotation: secRuntime.keyRotation,
    }),
    ...Object.values(manifest).flatMap(entry => (entry.bindings?.http ? [entry.bindings.http] : [])),
  ];

  const byKey = new Map<string, AuditedWriteRoute>();
  const addRoute = (source: string, method: WriteRouteMethod, path: `/api/${string}`) => {
    const key = `${method} ${path}`;
    if (byKey.has(key)) return;
    const versioned = method === 'POST' && tradeRequestWriteDomain(path, tradeReaders) !== undefined
      ? tradeRequestWritePath(path) as `/api/${string}`
      : undefined;
    byKey.set(key, { source, method, path, ...(versioned ? { versionedPath: versioned } : {}) });
  };

  // 1. 从全部注册 ModuleHttp 提取非 GET/HEAD/OPTIONS 声明路由。
  for (const mod of modules) {
    for (const route of mod.routes) {
      const upper = route.method.toUpperCase();
      if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') continue;
      const method = upper as WriteRouteMethod;
      const samples = typeof route.path === 'string' ? [route.path] : expandRegexRouteSamples(route.path);
      for (const sample of samples) addRoute(`module:${mod.key}`, method, sample);
    }
  }

  // 2. 核心 HTTP 直连写路由（src/http.ts 与 src/http-settings.ts，下方有 AST 交叉核验防止漂移）。
  for (const path of [
    '/api/session/logout',
    '/api/session/logout-all',
    '/api/read-token/generate',
    '/api/read-token/revoke',
    '/api/read-token/lookup',
    '/api/import',
    '/api/update/check',
    '/api/update/apply',
  ] as const) {
    addRoute('http:core', 'POST', path);
  }

  // 3. DEX 回退写路由（src/dex/host.ts 导出表，下方有 AST 与运行时可达性交叉核验）。
  for (const rel of DEX_PAGE_WRITE_PATHS) {
    addRoute('dex:host', 'POST', `/api/varlighter/${rel}`);
  }

  // 4. 行情监控回退写路由（src/monitor/http.ts 导出表，下方有运行时可达性交叉核验）。
  for (const item of MONITOR_WRITE_ROUTES) {
    addRoute('monitor:http', item.method, item.path);
  }

  return {
    routes: [...byKey.values()],
    modules,
    tradeReaders,
    cleanup() {
      secRuntime.close();
      oilRules.close();
      harness.dispose();
      memDb.close();
      removeTempDir(dir);
    },
  };
}

test('Issue #268: 生产写路由与高危二次校验全覆盖门禁（真实装配、AST 核对、可达性、版本化一致性与无死条目）', async () => {
  const { routes, modules, tradeReaders, cleanup } = collectProductionWriteRoutes();
  try {
    // 1. AST 核对 src/http.ts 与 src/http-settings.ts 不存在未登记的 /api/* 写路径。
    const coreApiLiterals = new Set([
      ...collectApiStringLiterals('src/http.ts'),
      ...collectApiStringLiterals('src/http-settings.ts'),
    ]);
    const knownCoreLiterals = new Set([
      // 写路径（8 条）
      '/api/session/logout', '/api/session/logout-all',
      '/api/read-token/generate', '/api/read-token/revoke', '/api/read-token/lookup',
      '/api/import', '/api/update/check', '/api/update/apply',
      // 只读路径或路由前缀/辅助常量（非写路由）
      '/api/', '/api/ready', '/api/session', '/api/read-token', '/api/read-token/', '/api/read-token/self',
      '/api/shell', '/api/state', '/api/host', '/api/status', '/api/update', '/api/security/', '/api/crossex/control',
      '/api/var-screener/watch',
    ]);
    const unexpectedCore = [...coreApiLiterals].filter(p => !knownCoreLiterals.has(p));
    assert.deepEqual(
      unexpectedCore,
      [],
      `src/http.ts 或 src/http-settings.ts 出现未审查的 /api/* 字面量（若为新写路由请补入核心清单与安全策略）：${unexpectedCore.join(', ')}`,
    );

    // 2. AST 全量核对 src/dex/host.ts 的 routePage() 全部路径字面量、正则与写方法（防止联合条件/正则/表驱动漏检）。
    const dexAst = inspectDexRoutePageAst();
    assert.deepEqual([...dexAst.unexpectedMethods], [], `src/dex/host.ts routePage 出现未登记写方法：${[...dexAst.unexpectedMethods].join(', ')}`);
    assert.deepEqual([...dexAst.regexes], [], `src/dex/host.ts routePage 出现未审查正则路由：${[...dexAst.regexes].join(', ')}`);
    const knownDexGetAndMetaLiterals = new Set<string>([
      'GET', 'POST',
      // GET 路径
      'state', 'report-summary', 'overview-summary', 'symbol', 'samples', 'ticks', 'signals',
      'readiness', 'accounts', 'live', 'scalp', 'scalp/telemetry', 'scalp/profit',
      'maker', 'maker/telemetry', 'double-maker', 'arb', 'arb/history', 'entropy-cost',
      'rebate-ledger', 'rebate-ledger/', 'lead', 'lead/analyze',
      'order-bench', 'order-bench/request-status',
      // 查询参数名与错误码
      'hours', 'points', 'after', 'limit', 'leg', 'account', 'hash', 'from', 'to', 'before',
      'requestId', 'forbidden', 'not_found', 'invalid_query',
      // 全部已导出写路径
      ...DEX_PAGE_WRITE_PATHS,
    ]);
    const unexpectedDexLiterals = [...dexAst.asciiStrings].filter(s => !knownDexGetAndMetaLiterals.has(s));
    assert.deepEqual(
      unexpectedDexLiterals,
      [],
      `src/dex/host.ts routePage 出现未审查路径字面量（若为新写路由请补入 DEX_PAGE_WRITE_PATHS 与安全策略）：${unexpectedDexLiterals.join(', ')}`,
    );
    for (const rel of DEX_PAGE_WRITE_PATHS) {
      assert.ok(dexAst.asciiStrings.has(rel), `DEX_PAGE_WRITE_PATHS 中的路径未在 routePage 中出现：${rel}`);
    }

    // 3. 运行时可达性核验：DEX_PAGE_WRITE_PATHS 每条路径在 routePage 中真实命中（非 404 not_found）。
    const stubDexViews = new Proxy({}, {
      get: (_target, prop) => {
        if (prop === 'failure') {
          return () => ({ status: 500, body: { code: 'internal', message: 'stub' }, internal: false });
        }
        return () => ({ ok: true });
      },
    }) as unknown as VarLighterViews;
    for (const rel of DEX_PAGE_WRITE_PATHS) {
      const reply = await routePage(stubDexViews, { method: 'POST', path: rel, query: [], body: {} }, () => {});
      assert.notEqual(reply.status, 404, `DEX_PAGE_WRITE_PATHS 包含不可达路径：${rel}`);
    }

    // 4. 运行时可达性核验：MONITOR_WRITE_ROUTES 每条路由在 monitorHttp 中真实命中（非 404/405），并核对 src/monitor/http.ts 全部写路径正则。
    const okAsync = async () => ({ ok: true });
    const stubMonitor: MonitorHttpViews = {
      state: () => ({ markets: ['anthropic', 'oil', 'goldoil', 'hynix', 'perpetual'] }),
      quote: () => ({}),
      candles: () => ({}),
      setControl: () => ({ enabled: true, revision: 1 }),
      chainArbBackground: { view: () => ({}), update: () => ({ ok: true }), enabled: () => false },
      variationalSession: () => ({ view: () => ({}), update: okAsync, refreshNow: okAsync }),
      alerts: () => ({ view: () => ({}), update: () => ({ ok: true }), test: okAsync }),
      perpetual: () => ({
        snapshot: () => ({}),
        summary: () => ({}),
        screenMeta: () => ({}),
        depth: okAsync,
        exit: okAsync,
        fx: okAsync,
        marketMetrics: okAsync,
        fundingHistory: okAsync,
        scannerData: okAsync,
        priceHistory: okAsync,
        quality: okAsync,
        depthVerify: okAsync,
        diagnostics: () => ({}),
        alerts: () => ({}),
        alertsUpdate: okAsync,
        alertsReview: okAsync,
        paperView: () => ({}),
        paperUpdate: okAsync,
      }),
    };
    const monitorFallback = monitorHttp(stubMonitor).fallbacks![0]!;
    for (const item of MONITOR_WRITE_ROUTES) {
      const req: ModuleRequest = {
        url: new URL(`http://localhost${item.path}`),
        method: item.method,
        access: 'session',
        sessionId: 'audit-sess',
        params: [],
        signal: new AbortController().signal,
        readJson: async () => ({}),
        guardReply() {},
      };
      const reply = await monitorFallback.handle(req);
      assert.ok('status' in reply && reply.status === 200, `MONITOR_WRITE_ROUTES 路径不可达：${item.method} ${item.path}`);
    }
    // AST 核对 src/monitor/http.ts 中全部 `/api/monitor/*` 路径字面量与正则，防止新增未登记回退写路由。
    const monitorAst = collectApiLiteralsAndRegexes('src/monitor/http.ts');
    const knownMonitorStrings = new Set<string>([
      '/api/monitor/',
      '/api/monitor/state',
      '/api/monitor/anthropic/quote', '/api/monitor/anthropic/candles',
      '/api/monitor/oil/quote', '/api/monitor/oil/candles',
      '/api/monitor/goldoil/quote', '/api/monitor/goldoil/candles',
      '/api/monitor/hynix/quote', '/api/monitor/hynix/candles',
      '/api/monitor/perpetual/chain-arb', '/api/monitor/perpetual/chain-arb-scan',
      ...MONITOR_WRITE_ROUTES.map(r => r.path),
    ]);
    const unexpectedMonitorStrings = [...monitorAst.strings].filter(p => !knownMonitorStrings.has(p));
    assert.deepEqual(
      unexpectedMonitorStrings,
      [],
      `src/monitor/http.ts 出现未审查的 /api/monitor/* 路径字面量：${unexpectedMonitorStrings.join(', ')}`,
    );
    const knownMonitorRegexes = new Set<string>([
      '/^\\/api\\/monitor\\/(anthropic|oil|goldoil|hynix|perpetual)\\/control$/',
      '/^\\/api\\/monitor\\/(anthropic|oil|goldoil|hynix|perpetual)\\//',
      '/^\\/api\\/monitor\\/perpetual\\/(quote|summary|stream|screen-meta)$/',
      '/^\\/api\\/monitor\\/perpetual\\/(depth|exit|fx|metrics|funding-history|scanner-data|price-history|quality|depth-verify)$/',
      '/^\\/api\\/monitor\\/perpetual\\/(diagnostics|alerts(?:\\/reviews)?)$/',
      '/^\\/api\\/monitor\\/(oil|goldoil|hynix)\\/alerts(\\/test)?$/',
      '/^\\/api\\/monitor\\/(oil|hynix)\\/exchanges\\/([a-z]{1,20})$/',
      '/^\\/api\\/monitor\\/(oil|hynix)\\/exchanges\\/([a-z]{1,20})\\/funding-history$/',
      '/^\\/api\\/monitor\\/(oil|hynix)\\/funding$/',
    ]);
    const unexpectedMonitorRegexes = [...monitorAst.regexes].filter(re => !knownMonitorRegexes.has(re));
    assert.deepEqual(
      unexpectedMonitorRegexes,
      [],
      `src/monitor/http.ts 出现未审查的 /api/monitor/* 路由正则：${unexpectedMonitorRegexes.join(', ')}`,
    );

    // 5. 核对除 /api/monitor/ 与 /api/varlighter/ 外，所有模块 fallback 均静态源码核实为纯 404 且运行时返回 404（绝不暗藏未声明写路由）。
    const auditedDynamicFallbacks = new Set(['/api/monitor/', '/api/varlighter/']);
    const checkedFallbackModules = new Set<string>();
    for (const mod of modules) {
      for (const fb of mod.fallbacks ?? []) {
        if (auditedDynamicFallbacks.has(fb.prefix)) continue;
        const sourceFile = STATIC_404_FALLBACK_FILES[mod.key];
        assert.ok(
          sourceFile !== undefined,
          `模块 ${mod.key} 新增了未登记的 fallback ${fb.prefix}，请静态核实仅返回 404 或导出只读写路径表`,
        );
        if (!checkedFallbackModules.has(mod.key)) {
          assertStatic404FallbackSource(mod.key, sourceFile);
          checkedFallbackModules.add(mod.key);
        }
        const probeReq: ModuleRequest = {
          url: new URL(`http://localhost${fb.prefix}__security_policy_probe__`),
          method: 'POST',
          access: 'session',
          sessionId: 'audit-sess',
          params: [],
          signal: new AbortController().signal,
          readJson: async () => ({}),
          guardReply() {},
        };
        const reply = await fb.handle(probeReq);
        assert.ok(
          'status' in reply && reply.status === 404,
          `模块 ${mod.key} 的 fallback ${fb.prefix} 对未知 POST 须返回 404（若承载写路由请显式声明或导出只读路径表）`,
        );
      }
    }
    assert.deepEqual(
      [...checkedFallbackModules].sort(),
      Object.keys(STATIC_404_FALLBACK_FILES).sort(),
      'STATIC_404_FALLBACK_FILES 须与实际带静态 404 fallback 的模块集合一一对应',
    );

    // 6. 核对所有 tradeRequestReaders[*].writePaths 均映射到已纳管高危写路由，且原路径与版本化路径一致。
    const matchedReaderPaths = new Set<string>();
    for (const [domain, reader] of Object.entries(tradeReaders)) {
      for (const wp of reader?.writePaths ?? []) {
        const samples = typeof wp === 'string' ? [wp] : expandRegexRouteSamples(wp);
        for (const sample of samples) {
          const versioned = tradeRequestWritePath(sample);
          const directMatch = classifyHighRiskWrite('POST', sample);
          const versionedMatch = classifyHighRiskWrite('POST', versioned);
          assert.ok(directMatch !== null, `交易写域 ${domain} 的路径 POST ${sample} 必须受 Step-Up 保护`);
          assert.deepEqual(versionedMatch, directMatch, `交易写域 ${domain} 版本化路径 ${versioned} 与原路径 ${sample} 分类必须一致`);
          assert.ok(
            routes.some(r => r.method === 'POST' && r.path === sample),
            `交易写域 ${domain} 注册的 writePath ${sample} 未在服务端写路由集中出现`,
          );
          matchedReaderPaths.add(sample);
        }
      }
    }
    assert.ok(matchedReaderPaths.size >= 40, `预期覆盖至少 40 条版本化交易写路径，实际 ${matchedReaderPaths.size}`);

    // 7. 核对全部 18 个 DEX_COMMANDS 的 commands/v1/* 与直连兼容路径策略及 scope 完全一致。
    for (const op of DEX_OPERATIONS) {
      const cmdPath = `/api/varlighter/commands/v1/${op}` as const;
      const directPath = `/api/varlighter/${DEX_COMMANDS[op].path}` as const;
      const cmdHr = classifyHighRiskWrite('POST', cmdPath);
      const directHr = classifyHighRiskWrite('POST', directPath);
      assert.equal(cmdHr?.category ?? null, directHr?.category ?? null, `DEX ${op}: ${cmdPath} 与 ${directPath} 分类不一致`);
      if (cmdHr && directHr) {
        assert.equal(stepUpScope(cmdHr.canonicalPath), stepUpScope(directHr.canonicalPath), `DEX ${op}: ${cmdPath} 与 ${directPath} scope 不一致`);
      }
    }

    // 8. 核对全部豁免条目均带清晰中文理由。
    for (const rule of EXEMPT_WRITE_ROUTES) {
      assert.ok(rule.rationale.trim().length >= 6, `豁免规则 ${rule.id} 缺少充分理由说明`);
    }

    // 9. 运行可执行全覆盖审计门禁：0 未分类、0 冲突、0 重复、0 版本不一致、0 豁免死条目、0 高危死条目！
    const report = auditWriteRoutePolicy(routes);
    assert.deepEqual(report.unclassified, [], `发现未分类的生产写路由：${JSON.stringify(report.unclassified)}`);
    assert.deepEqual(report.overlapping, [], `发现同时命中高危与豁免的冲突路由：${JSON.stringify(report.overlapping)}`);
    assert.deepEqual(report.duplicateExemptMatches, [], `发现命中多条豁免规则的重复路由：${JSON.stringify(report.duplicateExemptMatches)}`);
    assert.deepEqual(report.duplicateExemptIds, [], `EXEMPT_WRITE_ROUTES 存在重复 id：${JSON.stringify(report.duplicateExemptIds)}`);
    assert.deepEqual(report.versionMismatch, [], `原路径与版本化路径策略不一致：${JSON.stringify(report.versionMismatch)}`);
    assert.deepEqual(report.deadExemptRules, [], `EXEMPT_WRITE_ROUTES 存在未命中任何真实路由的死条目：${JSON.stringify(report.deadExemptRules)}`);
    assert.deepEqual(report.deadHighRiskEntries, [], `HIGH_RISK_POLICY_ENTRIES 存在未命中任何真实路由的死条目：${JSON.stringify(report.deadHighRiskEntries)}`);
    assert.equal(report.ok, true);
    assert.ok(report.totalRoutes >= 180, `生产写路由总数异常偏低：${report.totalRoutes}`);
    assert.ok(report.highRiskCount >= 90 && report.exemptCount >= 90, `高危(${report.highRiskCount})与豁免(${report.exemptCount})计数应与实装一致`);
  } finally {
    cleanup();
  }
});

test('Issue #268: 独立期望分类矩阵、方法/规范化路径一致性与未分类/死条目/冲突反例检出', () => {
  // 独立手写期望矩阵（不从 HIGH_RISK_RULES 自动推导），逐条审查补齐的高危写入口及其分级 scope。
  const expectedNewHighRisk: readonly { path: `/api/${string}`; category: string; scope: string; versioned?: boolean }[] = [
    // 日常交易控制（trade scope，可复用交易模式）
    { path: '/api/native-spread/stop', category: 'emergency_stop', scope: 'trade', versioned: true },
    { path: `/api/oil/rules/${SAMPLE_UUID}/disable`, category: 'emergency_stop', scope: 'trade', versioned: true },
    { path: `/api/options/tasks/${SAMPLE_HEX16}/stop`, category: 'emergency_stop', scope: 'trade', versioned: true },
    { path: '/api/options/rfq', category: 'live_start', scope: 'trade', versioned: true },
    { path: '/api/options/rfq/cancel', category: 'emergency_stop', scope: 'trade', versioned: true },
    { path: '/api/apyx/exec/pause', category: 'emergency_stop', scope: 'trade', versioned: true },
    { path: '/api/apyx/exec/stop', category: 'emergency_stop', scope: 'trade', versioned: true },
    { path: '/api/apyx/flash-loop/pause', category: 'emergency_stop', scope: 'trade', versioned: true },
    { path: '/api/apyx/flash-loop/stop', category: 'emergency_stop', scope: 'trade', versioned: true },
    // 人工核清 / 强放 / 规则与事件变更 / 熔断基线重置 / 告警策略与日报机器人凭据（standard scope，须短时校验，不放宽到交易模式）
    { path: `/api/jobs/${SAMPLE_UUID}/acknowledge`, category: 'force_unwind', scope: 'standard', versioned: true },
    { path: '/api/native-spread/manual-position', category: 'force_unwind', scope: 'standard' },
    { path: '/api/native-spread/adl/acknowledge', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/maker/close', category: 'force_unwind', scope: 'trade' },
    { path: '/api/varlighter/commands/v1/maker-close', category: 'force_unwind', scope: 'trade' },
    { path: '/api/varlighter/maker/clear-attention', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/commands/v1/maker-clear-attention', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/double-maker/config', category: 'live_start', scope: 'trade' },
    { path: '/api/varlighter/commands/v1/double-maker-config', category: 'live_start', scope: 'trade' },
    { path: '/api/varlighter/double-maker/acknowledge', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/commands/v1/double-maker-acknowledge', category: 'force_unwind', scope: 'standard' },
    { path: `/api/oil/rules/${SAMPLE_UUID}/update`, category: 'live_start', scope: 'trade' },
    { path: `/api/oil/rules/${SAMPLE_UUID}/reset`, category: 'force_unwind', scope: 'standard', versioned: true },
    { path: `/api/oil/rules/${SAMPLE_UUID}/delete`, category: 'live_start', scope: 'standard', versioned: true },
    { path: '/api/exdiv-arb/events', category: 'live_start', scope: 'standard' },
    { path: `/api/exdiv-arb/events/${SAMPLE_SLUG}/delete`, category: 'live_start', scope: 'standard' },
    { path: `/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/reconcile`, category: 'force_unwind', scope: 'standard', versioned: true },
    { path: `/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/dismiss`, category: 'force_unwind', scope: 'standard', versioned: true },
    { path: `/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/sync-remote`, category: 'force_unwind', scope: 'standard', versioned: true },
    { path: `/api/exdiv-arb/auto-rules/${SAMPLE_SLUG}/delete`, category: 'live_start', scope: 'standard' },
    { path: `/api/apyx/exec/positions/${SAMPLE_UUID}/dismiss`, category: 'force_unwind', scope: 'standard', versioned: true },
    { path: `/api/apyx/flash-loop/positions/${SAMPLE_UUID}/dismiss`, category: 'force_unwind', scope: 'standard', versioned: true },
    { path: '/api/apyx/flash-loop/reset-reverts', category: 'live_start', scope: 'standard', versioned: true },
    { path: '/api/apyx/reset-vault-rate-peak', category: 'live_start', scope: 'standard' },
    { path: '/api/apyx/exec/reset-supply-baseline', category: 'live_start', scope: 'standard' },
    { path: '/api/varlighter/live/dismiss', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/commands/v1/live-dismiss', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/scalp/dismiss', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/commands/v1/scalp-dismiss', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/order-bench/reconcile', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/commands/v1/order-bench-reconcile', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/order-bench/settle', category: 'force_unwind', scope: 'standard' },
    { path: '/api/varlighter/commands/v1/order-bench-settle', category: 'force_unwind', scope: 'standard' },
    { path: '/api/feishu-alerts', category: 'alert_fallback', scope: 'standard' },
    { path: '/api/feishu-alerts/policy', category: 'alert_fallback', scope: 'standard' },
    { path: '/api/daily-report/robot', category: 'alert_fallback', scope: 'standard' },
    { path: '/api/daily-report/robot/remove', category: 'alert_fallback', scope: 'standard' },
  ];

  for (const item of expectedNewHighRisk) {
    const candidates: string[] = [item.path, `${item.path}?foo=1#frag`];
    if (item.versioned) candidates.push(tradeRequestWritePath(item.path));
    for (const candidate of candidates) {
      // GET/HEAD/OPTIONS 绝不误阻
      for (const safeMethod of ['GET', 'HEAD', 'OPTIONS', 'get', 'head', 'options']) {
        assert.equal(classifyHighRiskWrite(safeMethod, candidate), null, `${safeMethod} ${candidate} 不得触发 Step-Up`);
      }
      // POST/PUT/DELETE/PATCH 与小写方法保持同一策略
      for (const writeMethod of ['POST', 'PUT', 'DELETE', 'PATCH', 'post']) {
        const matched = classifyHighRiskWrite(writeMethod, candidate);
        assert.ok(matched !== null, `${writeMethod} ${candidate} 必须识别为高危写入口`);
        assert.equal(matched.category, item.category, `${writeMethod} ${candidate} 类别应为 ${item.category}`);
        assert.equal(matched.canonicalPath, item.path, `${writeMethod} ${candidate} 规范路径应为 ${item.path}`);
        assert.equal(stepUpScope(matched.canonicalPath), item.scope, `${writeMethod} ${candidate} scope 应为 ${item.scope}`);
      }
    }
  }

  // 路径点段规范化与大小写一致性（防 `..` 与大写动作绕过）
  assert.equal(normalizeWritePath('/api/preview/../confirm?x=1'), '/api/confirm');
  assert.equal(normalizeWritePath('/api/trade-requests/v1/write/preview/../confirm#h'), '/api/confirm');
  assert.equal(classifyHighRiskWrite('POST', '/api/preview/../confirm')?.category, 'live_start');
  assert.equal(classifyHighRiskWrite('POST', '/api/trade-requests/v1/write/preview/../native-spread/stop')?.category, 'emergency_stop');
  assert.equal(classifyHighRiskWrite('POST', `/api/jobs/${SAMPLE_UUID}/ACKNOWLEDGE`)?.category, 'force_unwind');
  assert.equal(classifyHighRiskWrite('POST', `/api/oil/rules/${SAMPLE_UUID}/DISABLE`)?.category, 'emergency_stop');
  assert.equal(classifyHighRiskWrite('POST', `/api/oil/rules/${SAMPLE_UUID}/UPDATE`)?.category, 'live_start');
  assert.equal(stepUpScope(`/api/oil/rules/${SAMPLE_UUID}/DISABLE`), 'trade');
  assert.equal(stepUpScope(`/api/oil/rules/${SAMPLE_UUID}/UPDATE`), 'trade');

  // 独立期望豁免样本：明确只读预览/查询/刷新、纯观察/模拟盘、安全刹车与降权操作不被误阻
  const expectedExemptSamples: readonly { method: WriteRouteMethod; path: `/api/${string}`; expectedReason: string }[] = [
    { method: 'POST', path: '/api/preview', expectedReason: 'readonly_preview' },
    { method: 'POST', path: '/api/session/logout', expectedReason: 'session_lifecycle' },
    { method: 'POST', path: '/api/session/logout-all', expectedReason: 'session_lifecycle' },
    { method: 'POST', path: '/api/read-token/revoke', expectedReason: 'session_lifecycle' },
    { method: 'POST', path: '/api/feishu-alerts/ack', expectedReason: 'alert_preference' },
    { method: 'POST', path: '/api/crossex/seal', expectedReason: 'safety_brake_only' },
    { method: 'POST', path: '/api/apyx/exec/cancel-auto-resume', expectedReason: 'safety_brake_only' },
    { method: 'POST', path: '/api/apyx/flash-loop/cancel-auto-resume', expectedReason: 'safety_brake_only' },
    { method: 'POST', path: '/api/oil/rules', expectedReason: 'observe_or_paper' },
    { method: 'POST', path: `/api/oil/rules/${SAMPLE_UUID}/stop`, expectedReason: 'observe_or_paper' },
    { method: 'POST', path: `/api/oil/rules/${SAMPLE_UUID}/observe`, expectedReason: 'observe_or_paper' },
    { method: 'POST', path: '/api/varlighter/maker/reset-paper', expectedReason: 'observe_or_paper' },
    { method: 'POST', path: '/api/varlighter/commands/v1/maker-reset-paper', expectedReason: 'observe_or_paper' },
    { method: 'POST', path: '/api/monitor/perpetual/metrics', expectedReason: 'readonly_query' },
    { method: 'PUT', path: '/api/ticker-tape/config', expectedReason: 'ui_preference' },
    { method: 'POST', path: '/api/replay/run', expectedReason: 'observe_or_paper' },
  ];
  for (const sample of expectedExemptSamples) {
    assert.equal(classifyHighRiskWrite(sample.method, sample.path), null, `${sample.method} ${sample.path} 不应误触高危二次校验`);
    const hits = matchExemptWriteRoutes(sample.method, sample.path);
    assert.equal(hits.length, 1, `${sample.method} ${sample.path} 须命中唯一豁免条目`);
    assert.equal(hits[0]!.reason, sample.expectedReason, `${sample.method} ${sample.path} 豁免原因分类不符`);
  }

  // 反例检验 1：新增一条未声明的实际写路由 -> 覆盖门禁立即失败；补入豁免或高危分类后恢复通过！
  const { routes: realRoutes, cleanup } = collectProductionWriteRoutes();
  try {
    const syntheticRoute: AuditedWriteRoute = { source: 'synthetic', method: 'POST', path: '/api/synthetic/new-write' };
    const failedNew = auditWriteRoutePolicy([...realRoutes, syntheticRoute]);
    assert.equal(failedNew.ok, false);
    assert.deepEqual(failedNew.unclassified, [{ source: 'synthetic', method: 'POST', path: '/api/synthetic/new-write' }]);

    const recoveredByExempt = auditWriteRoutePolicy([...realRoutes, syntheticRoute], {
      exemptRoutes: [
        ...EXEMPT_WRITE_ROUTES,
        { id: 'synthetic:exempt', method: 'POST', path: '/api/synthetic/new-write', reason: 'readonly_query', rationale: '反例测试新增只读豁免' },
      ],
    });
    assert.equal(recoveredByExempt.ok, true, '将新增写路由登记至豁免清单后门禁应恢复通过');

    const recoveredByHighRisk = auditWriteRoutePolicy([...realRoutes, syntheticRoute], {
      classify: (method, path) => {
        if (normalizeWritePath(path) === '/api/synthetic/new-write') {
          return { category: 'live_start', label: '测试高危', canonicalPath: '/api/synthetic/new-write', requireTotpWhen2fa: false };
        }
        return classifyHighRiskWrite(method, path);
      },
      highRiskEntries: [
        ...HIGH_RISK_POLICY_ENTRIES,
        { id: 'exact:live_start:/api/synthetic/new-write', category: 'live_start', path: '/api/synthetic/new-write' },
      ],
    });
    assert.equal(recoveredByHighRisk.ok, true, '将新增写路由纳入高危分类后门禁应恢复通过');

    // 反例检验 2：删除一条已登记豁免路由 -> deadExemptRules 检出死条目。
    const withoutPreview = realRoutes.filter(r => !(r.method === 'POST' && r.path === '/api/preview'));
    const deadExempt = auditWriteRoutePolicy(withoutPreview);
    assert.equal(deadExempt.ok, false);
    assert.ok(deadExempt.deadExemptRules.includes('exec:preview'), '移除 /api/preview 须检出死豁免条目 exec:preview');

    // 反例检验 3：删除一条高危精确路径与一条高危正则分支 -> deadHighRiskEntries 均检出死条目。
    const withoutHighRisk = realRoutes.filter(
      r => r.path !== '/api/mev/live/stop' && r.path !== `/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/sync-remote`,
    );
    const deadHr = auditWriteRoutePolicy(withoutHighRisk);
    assert.equal(deadHr.ok, false);
    assert.ok(deadHr.deadHighRiskEntries.includes('exact:emergency_stop:/api/mev/live/stop'), '移除精确高危路由须检出死规则');
    assert.ok(deadHr.deadHighRiskEntries.includes('pattern:exdiv_position_sync_remote'), '移除正则高危路由须检出死规则');

    // 反例检验 4：豁免清单误录入已纳管高危路径 -> overlapping 检出冲突。
    const overlapReport = auditWriteRoutePolicy(realRoutes, {
      exemptRoutes: [
        ...EXEMPT_WRITE_ROUTES,
        { id: 'bad:overlap_confirm', method: 'POST', path: '/api/confirm', reason: 'readonly_preview', rationale: '错误冲突测试' },
      ],
    });
    assert.equal(overlapReport.ok, false);
    assert.ok(overlapReport.overlapping.some(item => item.path === '/api/confirm' && item.exemptId === 'bad:overlap_confirm'));

    // 反例检验 5：原路径与版本化路径策略分歧 -> versionMismatch 检出。
    const mismatchReport = auditWriteRoutePolicy(realRoutes, {
      classify: (method, path) => (path.startsWith('/api/trade-requests/v1/write/') ? null : classifyHighRiskWrite(method, path)),
    });
    assert.equal(mismatchReport.ok, false);
    assert.ok(mismatchReport.versionMismatch.length > 0, '版本化写路径遗漏高危分类须触发 versionMismatch');
  } finally {
    cleanup();
  }
});

test('Issue #268: 真实 HTTP 门禁验证（补齐高危路由无令牌/错会话/过期/错 scope 拒绝且业务为 0，有效令牌/交易模式与豁免放行，无/有 2FA 与审计零泄露）', async t => {
  const dir = makeDir('tp-sec-268-http-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_800_000_000;

  const calls = new Map<string, number>();
  const bump = (path: string) => { calls.set(path, (calls.get(path) ?? 0) + 1); return { status: 200, body: { ok: true, path } }; };
  const totalCalls = () => [...calls.values()].reduce((sum, n) => sum + n, 0);

  const guardedTradePaths: readonly { path: `/api/${string}`; versioned?: `/api/${string}`; category: string }[] = [
    { path: '/api/native-spread/stop', versioned: tradeRequestWritePath('/api/native-spread/stop') as `/api/${string}`, category: 'emergency_stop' },
    { path: `/api/oil/rules/${SAMPLE_UUID}/disable`, versioned: tradeRequestWritePath(`/api/oil/rules/${SAMPLE_UUID}/disable`) as `/api/${string}`, category: 'emergency_stop' },
    { path: `/api/options/tasks/${SAMPLE_HEX16}/stop`, versioned: tradeRequestWritePath(`/api/options/tasks/${SAMPLE_HEX16}/stop`) as `/api/${string}`, category: 'emergency_stop' },
    { path: '/api/options/rfq', versioned: tradeRequestWritePath('/api/options/rfq') as `/api/${string}`, category: 'live_start' },
    { path: '/api/options/rfq/cancel', versioned: tradeRequestWritePath('/api/options/rfq/cancel') as `/api/${string}`, category: 'emergency_stop' },
    { path: '/api/apyx/exec/pause', versioned: tradeRequestWritePath('/api/apyx/exec/pause') as `/api/${string}`, category: 'emergency_stop' },
    { path: '/api/apyx/flash-loop/stop', versioned: tradeRequestWritePath('/api/apyx/flash-loop/stop') as `/api/${string}`, category: 'emergency_stop' },
    { path: `/api/oil/rules/${SAMPLE_UUID}/update`, category: 'live_start' },
  ];

  const guardedStandardPaths: readonly { path: `/api/${string}`; versioned?: `/api/${string}`; category: string }[] = [
    { path: `/api/jobs/${SAMPLE_UUID}/acknowledge`, versioned: tradeRequestWritePath(`/api/jobs/${SAMPLE_UUID}/acknowledge`) as `/api/${string}`, category: 'force_unwind' },
    { path: '/api/native-spread/manual-position', category: 'force_unwind' },
    { path: `/api/oil/rules/${SAMPLE_UUID}/reset`, versioned: tradeRequestWritePath(`/api/oil/rules/${SAMPLE_UUID}/reset`) as `/api/${string}`, category: 'force_unwind' },
    { path: `/api/oil/rules/${SAMPLE_UUID}/delete`, versioned: tradeRequestWritePath(`/api/oil/rules/${SAMPLE_UUID}/delete`) as `/api/${string}`, category: 'live_start' },
    { path: '/api/exdiv-arb/events', category: 'live_start' },
    { path: `/api/exdiv-arb/events/${SAMPLE_SLUG}/delete`, category: 'live_start' },
    { path: `/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/reconcile`, versioned: tradeRequestWritePath(`/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/reconcile`) as `/api/${string}`, category: 'force_unwind' },
    { path: `/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/dismiss`, versioned: tradeRequestWritePath(`/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/dismiss`) as `/api/${string}`, category: 'force_unwind' },
    { path: `/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/sync-remote`, versioned: tradeRequestWritePath(`/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/sync-remote`) as `/api/${string}`, category: 'force_unwind' },
    { path: `/api/exdiv-arb/auto-rules/${SAMPLE_SLUG}/delete`, category: 'live_start' },
    { path: `/api/apyx/exec/positions/${SAMPLE_UUID}/dismiss`, versioned: tradeRequestWritePath(`/api/apyx/exec/positions/${SAMPLE_UUID}/dismiss`) as `/api/${string}`, category: 'force_unwind' },
    { path: `/api/apyx/flash-loop/positions/${SAMPLE_UUID}/dismiss`, versioned: tradeRequestWritePath(`/api/apyx/flash-loop/positions/${SAMPLE_UUID}/dismiss`) as `/api/${string}`, category: 'force_unwind' },
    { path: '/api/apyx/flash-loop/reset-reverts', versioned: tradeRequestWritePath('/api/apyx/flash-loop/reset-reverts') as `/api/${string}`, category: 'live_start' },
    { path: '/api/apyx/reset-vault-rate-peak', category: 'live_start' },
    { path: '/api/apyx/exec/reset-supply-baseline', category: 'live_start' },
    { path: '/api/varlighter/live/dismiss', category: 'force_unwind' },
    { path: '/api/varlighter/commands/v1/live-dismiss', category: 'force_unwind' },
    { path: '/api/varlighter/scalp/dismiss', category: 'force_unwind' },
    { path: '/api/varlighter/commands/v1/scalp-dismiss', category: 'force_unwind' },
    { path: '/api/varlighter/order-bench/reconcile', category: 'force_unwind' },
    { path: '/api/varlighter/commands/v1/order-bench-reconcile', category: 'force_unwind' },
    { path: '/api/varlighter/order-bench/settle', category: 'force_unwind' },
    { path: '/api/varlighter/commands/v1/order-bench-settle', category: 'force_unwind' },
    { path: '/api/feishu-alerts', category: 'alert_fallback' },
    { path: '/api/feishu-alerts/policy', category: 'alert_fallback' },
    { path: '/api/daily-report/robot', category: 'alert_fallback' },
    { path: '/api/daily-report/robot/remove', category: 'alert_fallback' },
  ];

  const exemptPaths: readonly { method: 'POST' | 'PUT'; path: `/api/${string}` }[] = [
    { method: 'POST', path: '/api/crossex/seal' },
    { method: 'POST', path: '/api/apyx/exec/cancel-auto-resume' },
    { method: 'POST', path: '/api/oil/rules' },
    { method: 'POST', path: `/api/oil/rules/${SAMPLE_UUID}/observe` },
    { method: 'POST', path: '/api/varlighter/commands/v1/maker-reset-paper' },
  ];

  const isCommonRoutePath = (p: string) => p.startsWith('/api/jobs/') || p === '/api/feishu-alerts' || p === '/api/feishu-alerts/policy';
  const stubRoutes = [
    ...guardedTradePaths.filter(item => !isCommonRoutePath(item.path)).map(item => ({ method: 'POST' as const, path: item.path, handle: () => bump(item.path) })),
    ...guardedStandardPaths.filter(item => !isCommonRoutePath(item.path)).map(item => ({ method: 'POST' as const, path: item.path, handle: () => bump(item.path) })),
    ...exemptPaths.map(item => ({ method: item.method, path: item.path, handle: () => bump(item.path) })),
  ];

  const oilRules = createOilRules({ file: join(dir, 'oil-rules.sqlite'), venues: ['binance'], books: () => [] });
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    moduleHttp: registerModuleHttp([{ key: 'policy-fixture', enabled: () => true, routes: stubRoutes }]),
    tradeRequests: { ...independentTradeRequestReaders({}), 'oil-rules': oilRules.tradeRequests },
    views: {
      feishuAlerts: {
        view: () => ({ groups: [] }),
        save: () => { bump('/api/feishu-alerts'); return { ok: true }; },
        savePolicy: () => { bump('/api/feishu-alerts/policy'); return { ok: true }; },
        ack: () => { bump('/api/feishu-alerts/ack'); return { ok: true }; },
      },
      tickerTapeConfig: {
        view: () => ({
          schemaVersion: 1,
          config: { schemaVersion: 1, sections: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false, optionsIv: false }, symbols: [], autoImportPositions: false, pinPositionsFirst: false, markPositions: false, speed: 'normal', revision: 1, updatedAt: null },
          defaults: { schemaVersion: 1, sections: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false, optionsIv: false }, symbols: [], autoImportPositions: false, pinPositionsFirst: false, markPositions: false, speed: 'normal' },
          sectionsAvailable: { perpetual: false, oil: false, goldoil: false, hynix: false, anthropic: false, optionsIv: false },
          detectedPositions: { symbols: [], unmappedCount: 0, sourcesReady: false },
          availableSymbols: [],
          storageError: null,
        }),
        save: () => {
          bump('/api/ticker-tape/config');
          return {
            conflict: false,
            view: {
              schemaVersion: 1,
              config: { schemaVersion: 1, sections: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false, optionsIv: false }, symbols: [], autoImportPositions: false, pinPositionsFirst: false, markPositions: false, speed: 'normal', revision: 2, updatedAt: now },
              defaults: { schemaVersion: 1, sections: { perpetual: true, oil: false, goldoil: false, hynix: false, anthropic: false, optionsIv: false }, symbols: [], autoImportPositions: false, pinPositionsFirst: false, markPositions: false, speed: 'normal' },
              sectionsAvailable: { perpetual: false, oil: false, goldoil: false, hynix: false, anthropic: false, optionsIv: false },
              detectedPositions: { symbols: [], unmappedCount: 0, sourcesReady: false },
              availableSymbols: [],
              storageError: null,
            },
          };
        },
      },
    },
    log() {},
  });
  const { base } = await listenServer(server);
  t.after(async () => {
    await closeServer(server);
    security.close();
    oilRules.close();
    h.dispose();
    removeTempDir(dir);
  });

  const cookieA = await loginCookie(base, ACCESS_TOKEN);
  const cookieB = await loginCookie(base, ACCESS_TOKEN);
  const sendReq = (
    path: string,
    cookie: string,
    { method = 'POST', body = { requestId: `exec-v1-${SAMPLE_UUID}` }, token, userAgent = 'policy-http-ua' }: { method?: 'POST' | 'PUT'; body?: unknown; token?: string; userAgent?: string } = {},
  ) => fetch(`${base}${path}`, {
    method,
    headers: {
      cookie,
      'user-agent': userAgent,
      'content-type': 'application/json',
      'x-pa-executor': '1',
      ...(token ? { [STEP_UP_HEADER]: token } : {}),
    },
    body: JSON.stringify(body),
  });

  // 1. 未开启 2FA 且未开启密码二次校验：所有新纳管路由与豁免路由均平滑放行。
  assert.equal((await sendReq('/api/native-spread/stop', cookieA)).status, 200);
  assert.equal((await sendReq('/api/daily-report/robot', cookieA)).status, 200);
  assert.equal((await sendReq('/api/crossex/seal', cookieA)).status, 200);
  assert.equal((await sendReq('/api/ticker-tape/config', cookieA, { method: 'PUT' })).status, 200);
  calls.clear();

  // 2. 无 2FA 但开启「未开 2FA 要求密码二次校验」：无令牌拒绝且业务为 0，密码令牌放行，豁免路由照常 200。
  assert.equal((await sendReq('/api/security/settings', cookieA, { body: { requireStepUpWithout2fa: true } })).status, 200);
  const passBlocked = await sendReq(`/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/dismiss`, cookieA);
  assert.equal(passBlocked.status, 403);
  const passBlockedBody = await passBlocked.json() as { code: string; methods: string[]; category: string; scope: string };
  assert.equal(passBlockedBody.code, 'step_up_required');
  assert.deepEqual(passBlockedBody.methods, ['password']);
  assert.equal(passBlockedBody.category, 'force_unwind');
  assert.equal(passBlockedBody.scope, 'standard');
  assert.equal(totalCalls(), 0, '无密码 Step-Up 时不得触达业务处理器');
  assert.equal((await sendReq('/api/apyx/exec/cancel-auto-resume', cookieA)).status, 200, '豁免路由不受密码二次校验阻塞');
  const passStepUp = await sendReq('/api/security/step-up', cookieA, { body: { password: PASSWORD, scope: 'standard' } });
  assert.equal(passStepUp.status, 200);
  const passToken = ((await passStepUp.json()) as { token: string }).token;
  assert.equal((await sendReq(`/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/dismiss`, cookieA, { token: passToken })).status, 200);
  assert.equal(calls.get(`/api/exdiv-arb/positions/${SAMPLE_EXDIV_POS}/dismiss`), 1);
  calls.clear();

  // 3. 开启 2FA：绑定后旧密码令牌立即作废。
  const setupRes = await sendReq('/api/security/totp/setup', cookieA, { body: {}, token: passToken });
  assert.equal(setupRes.status, 200);
  const { secretBase32 } = await setupRes.json() as { secretBase32: string };
  const confirmTotp = generateTotp(secretBase32, now);
  assert.equal((await sendReq('/api/security/totp/confirm', cookieA, { body: { code: confirmTotp }, token: passToken })).status, 200);

  // 3a. 无令牌调用全部新纳管路由（含原路径与版本化路径）-> 全部 403 step_up_required，业务处理器调用为 0！
  for (const item of [...guardedTradePaths, ...guardedStandardPaths]) {
    const expectedScope = guardedTradePaths.includes(item) ? 'trade' : 'standard';
    for (const target of item.versioned ? [item.path, item.versioned] : [item.path]) {
      const res = await sendReq(target, cookieA);
      assert.equal(res.status, 403, `开启 2FA 后无令牌调用 POST ${target} 须返回 403`);
      const errBody = await res.json() as { code: string; category: string; scope: string };
      assert.equal(errBody.code, 'step_up_required', `POST ${target} 须返回 step_up_required`);
      assert.equal(errBody.category, item.category, `POST ${target} 类别不符`);
      assert.equal(errBody.scope, expectedScope, `POST ${target} scope 不符`);
    }
  }
  assert.equal(totalCalls(), 0, '全部被拒高危写请求的业务执行次数必须严格为 0');

  // 3b. 豁免写路由在开启 2FA 后仍可无 Step-Up 放行。
  for (const ex of exemptPaths) {
    assert.equal((await sendReq(ex.path, cookieA, { method: ex.method })).status, 200, `豁免路由 ${ex.method} ${ex.path} 不应被 2FA 误阻`);
  }
  assert.equal((await sendReq('/api/feishu-alerts/ack', cookieA)).status, 200, '豁免路由 POST /api/feishu-alerts/ack 不应被 2FA 误阻');
  assert.equal((await sendReq('/api/ticker-tape/config', cookieA, { method: 'PUT' })).status, 200);
  calls.clear();

  // 3c. 开启交易模式（trade scope）：仅放行日常交易控制路由，严格拦截所有人工核清/熔断基线/日报机器人等 standard 路由！
  now += 30_000;
  const tradeModeTotp = generateTotp(secretBase32, now);
  const modeRes = await sendReq('/api/security/step-up', cookieA, { body: { code: tradeModeTotp, scope: 'trade', tradingMode: true } });
  assert.equal(modeRes.status, 200);
  const cookieATrade = `${cookieA}; ${modeRes.headers.get('set-cookie')!.split(';', 1)[0]!}`;

  for (const item of guardedTradePaths) {
    for (const target of item.versioned ? [item.path, item.versioned] : [item.path]) {
      const res = await sendReq(target, cookieATrade);
      assert.equal(res.status, 200, `交易模式应放行日常交易控制 POST ${target}`);
    }
  }
  assert.equal(totalCalls(), guardedTradePaths.reduce((n, item) => n + (item.versioned ? 2 : 1), 0));
  calls.clear();

  for (const item of guardedStandardPaths) {
    for (const target of item.versioned ? [item.path, item.versioned] : [item.path]) {
      const res = await sendReq(target, cookieATrade);
      assert.equal(res.status, 403, `交易模式不得放行短时人工核清/凭据路由 POST ${target}`);
      const errBody = await res.json() as { code: string; scope: string };
      assert.equal(errBody.code, 'step_up_required');
      assert.equal(errBody.scope, 'standard');
    }
  }
  assert.equal(totalCalls(), 0, '交易模式越权访问 standard 路由的业务调用必须为 0');

  // 3d. 签发 standard 令牌（同浏览器携带交易模式 Cookie）：错会话拒绝（0 调用）、本会话放行全部 standard 路由、过期后拒绝（0 调用）。
  now += 30_000;
  const stdTotp = generateTotp(secretBase32, now);
  const stdRes = await sendReq('/api/security/step-up', cookieATrade, { body: { code: stdTotp, scope: 'standard' } });
  assert.equal(stdRes.status, 200);
  const stdToken = ((await stdRes.json()) as { token: string }).token;

  const wrongSession = await sendReq('/api/daily-report/robot', cookieB, { token: stdToken });
  assert.equal(wrongSession.status, 403);
  assert.equal(((await wrongSession.json()) as { code: string }).code, 'step_up_required');
  assert.equal(totalCalls(), 0, '跨会话复用的 Step-Up 令牌必须被拒绝且业务为 0');

  for (const item of guardedStandardPaths.filter(x => !x.path.startsWith('/api/jobs/'))) {
    for (const target of item.versioned ? [item.path, item.versioned] : [item.path]) {
      const res = await sendReq(target, cookieATrade, { token: stdToken });
      assert.equal(res.status, 200, `有效 standard 令牌应放行 POST ${target}`);
    }
  }
  // /api/jobs/:id/acknowledge 经真实 executionHttp 路由，无该 job 时透传业务 404（已通过 Step-Up，不再 403）
  const ackPassedGate = await sendReq(`/api/jobs/${SAMPLE_UUID}/acknowledge`, cookieATrade, { token: stdToken });
  assert.notEqual(ackPassedGate.status, 403, '有效 standard 令牌应通过 /api/jobs/:id/acknowledge 的 Step-Up 门禁');
  calls.clear();

  // 超过 5 分钟有效期 -> 立即 403 且业务为 0
  now += 6 * 60_000;
  const expiredRes = await sendReq('/api/daily-report/robot', cookieATrade, { token: stdToken });
  assert.equal(expiredRes.status, 403);
  assert.equal(((await expiredRes.json()) as { code: string }).code, 'step_up_required');
  assert.equal(totalCalls(), 0, '过期 Step-Up 令牌必须被拒绝且业务为 0');

  // 4. 审计日志哈希链完整且绝不记录密码、TOTP 码或 Step-Up 令牌原文。
  const auditView = security.audit.query({ limit: 500 });
  assert.equal(auditView.chain.ok, true);
  const dump = JSON.stringify(auditView);
  for (const secret of [PASSWORD, secretBase32, confirmTotp, tradeModeTotp, stdTotp, passToken, stdToken]) {
    assert.equal(dump.includes(secret), false, `审计日志不得泄露敏感凭据/令牌：${secret}`);
  }
});

test('P1-1: isNonAuditedWriteRoute 与 EXEMPT_WRITE_ROUTES 严格同步，只读轮询与未变更 watch 不刷审计链', async () => {
  // 1. 契约一致性：每条 EXEMPT_WRITE_ROUTES 静态路径的免审计判定必须与 readonly_query / readonly_preview / isDisplayRead 完全等价。
  for (const rule of EXEMPT_WRITE_ROUTES) {
    const samplePath = typeof rule.path === 'string'
      ? rule.path
      : rule.id.startsWith('oil:rules_')
        ? `/api/oil/rules/${SAMPLE_UUID}/${rule.id.endsWith('_observe') ? 'observe' : 'stop'}`
        : rule.id === 'options:ai_proposal_ignore'
          ? '/api/options/ai/proposals/0123456789abcdef/ignore'
          : '/api/daily-report/reports/2026-12-27-auto/resend';
    const shouldSkip = isDisplayRead(rule.method, samplePath)
      || rule.reason === 'readonly_query'
      || rule.reason === 'readonly_preview';
    assert.equal(
      isNonAuditedWriteRoute(rule.method, samplePath),
      shouldSkip,
      `豁免路由 ${rule.id} (${rule.method} ${samplePath}, reason=${rule.reason}) 免审计判定不一致`,
    );
  }
  // 高危写路由绝不可被误标为免审计
  for (const entry of HIGH_RISK_POLICY_ENTRIES) {
    if (typeof entry.path === 'string') {
      assert.equal(isNonAuditedWriteRoute('POST', entry.path), false, `高危写路由 ${entry.id} (${entry.path}) 绝不可跳过审计`);
    }
  }

  // 2. 真实 HTTP 集成验证：scanner-data、preview 与未变更 var-screener/watch 不落盘审计；变更与真实写操作正常入链。
  const dir = makeDir('tp-sec-p1-1-');
  const h = createHarness();
  bindAccounts(h.ex);
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, log() {} });
  let watched: string[] = [];
  const stubModules = registerModuleHttp([
    {
      key: 'p1-1-stubs',
      enabled: () => true,
      routes: [
        {
          method: 'POST',
          path: '/api/monitor/perpetual/scanner-data',
          async handle(req: ModuleRequest) {
            await req.readJson();
            return { status: 200, body: { rows: [] } };
          },
        },
        {
          method: 'POST',
          path: '/api/var-screener/watch',
          async handle(req: ModuleRequest) {
            const body = await req.readJson() as { symbols?: unknown };
            if (!Array.isArray(body?.symbols)) throw new ContractError(400, 'invalid_symbols', 'symbols 须为数组');
            watched = body.symbols.map(String);
            return { status: 200, body: { watching: watched, limit: 20 } };
          },
        },
      ],
    } satisfies ModuleHttp,
  ]);
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    moduleHttp: stubModules,
    log() {},
  });
  const { base } = await listenServer(server);
  try {
    const cookie = await loginCookie(base, ACCESS_TOKEN);
    const postJson = (path: string, body: unknown = {}) =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
        body: JSON.stringify(body),
      });

    const afterLogin = security.audit.head().totalEntries;
    assert.equal(afterLogin, 1, 'access-url 登录本身应正常写入 1 条审计记录');

    // 高频只读 displayPost / readonly_preview / 手动 verify：全部不写审计库
    assert.equal((await postJson('/api/monitor/perpetual/scanner-data', { tier: '20k' })).status, 200);
    assert.equal((await postJson('/api/security/audit/verify', {})).status, 200);
    await postJson('/api/preview', {});
    await postJson(tradeRequestWritePath('/api/preview'), {});
    assert.equal(security.audit.head().totalEntries, afterLogin, '只读查询/预览与续期心跳不得增长 audit_log');

    // var-screener/watch：首次关注入链（+1），相同关注列表周期续期（含大小写/-PERP 归一化等价）跳过（+0），变更关注列表入链（+1），400 错误入链（+1）
    assert.equal((await postJson('/api/var-screener/watch', { symbols: ['BTC', 'ETH'] })).status, 200);
    assert.equal(security.audit.head().totalEntries, afterLogin + 1, '首次设置关注标的应写入审计');
    assert.equal((await postJson('/api/var-screener/watch', { symbols: ['btc-perp', 'ETH'] })).status, 200);
    assert.equal((await postJson('/api/var-screener/watch', { symbols: ['BTC', 'ETH'] })).status, 200);
    assert.equal(security.audit.head().totalEntries, afterLogin + 1, '未变更的 var-screener/watch 周期续期不得重复写入审计');

    assert.equal((await postJson('/api/var-screener/watch', { symbols: ['BTC', 'SOL'] })).status, 200);
    assert.equal(security.audit.head().totalEntries, afterLogin + 2, '关注列表实际变更应写入审计');

    assert.equal((await postJson('/api/var-screener/watch', { symbols: 'invalid' })).status, 400);
    assert.equal(security.audit.head().totalEntries, afterLogin + 3, '失败的 var-screener/watch 请求仍应写入错误审计');

    // 真实安全配置写操作照常入链
    assert.equal((await postJson('/api/security/key-rotation/defaults', { apiKeyCycleDays: 60, walletCycleDays: 120 })).status, 200);
    assert.equal(security.audit.head().totalEntries, afterLogin + 4, '真实配置修改必须正常入链');
    assert.equal(security.audit.verifyChain().ok, true);
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('P1-1: audit-log 锚点水位增量校验、大表有界分段巡检与 verify/export 全量校验', () => {
  let now = 1_700_500_000_000;
  const memDb = new DatabaseSync(':memory:');
  try {
    const audit = createAuditLogStore(memDb, { now: () => now });
    // 写入 2,400 条记录（超过单次分段上限 AUDIT_VERIFY_SLICE_LIMIT = 2,000）
    for (let i = 0; i < 2_400; i++) {
      audit.append({ sessionId: 'sid-bench', ip: '127.0.0.1', method: 'POST', path: '/api/confirm', summary: `entry-${i}`, statusCode: 200 });
    }
    const baseCheck = audit.cachedChainStatus(30_000);
    assert.equal(baseCheck.ok, true);
    assert.equal(baseCheck.checkedCount, 2_400);

    // 模拟库外新增合法记录或增量查询：query() 与 cachedChainStatus() 均走锚点增量追赶，不重扫前 2,400 行
    memDb.prepare("UPDATE audit_log SET summary_redacted = 'tamper-at-2200' WHERE seq = 2200").run();
    now += 5_000;
    audit.append({ sessionId: 'sid-bench', ip: '127.0.0.1', method: 'POST', path: '/api/confirm', summary: 'entry-2400', statusCode: 200 });
    const withinTtlQuery = audit.query({ limit: 5 });
    assert.equal(withinTtlQuery.chain.ok, true, 'TTL 窗口内列表查询走锚点水位增量校验，不阻塞重扫全表');
    assert.equal(withinTtlQuery.chain.checkedCount, 2_401);

    // 但手动全量校验 verifyChain() 与导出 exportEntries() 必须立即从 #1 全量检出 #2200 篡改！
    const manualVerify = audit.verifyChain();
    assert.equal(manualVerify.ok, false);
    assert.equal(manualVerify.brokenAtSeq, 2_200);
    const exported = audit.exportEntries({ limit: 5 }, 'json');
    assert.equal(exported.chain.ok, false);
    assert.equal(exported.chain.brokenAtSeq, 2_200);

    // 恢复 #2200 原值并重建锚点，验证超过 2,000 行时的两轮滚动分段巡检可定位第 2 段 (#2001..#2401) 篡改
    const row2200 = memDb.prepare('SELECT * FROM audit_log WHERE seq = 2200').get()!;
    assert.ok(row2200);
    memDb.prepare("UPDATE audit_log SET summary_redacted = 'entry-2199' WHERE seq = 2200").run();
    assert.equal(audit.verifyChain().ok, true);

    memDb.prepare("UPDATE audit_log SET summary_redacted = 'tamper-second-slice' WHERE seq = 2200").run();
    now += 35_000;
    // 第 1 轮到期巡检覆盖 #1..#2000（耗时有界），游标推进至 #2001
    const slice1 = audit.cachedChainStatus(30_000);
    assert.equal(slice1.ok, true);
    now += 35_000;
    // 第 2 轮到期巡检覆盖 #2001..#2401，立即捕获 #2200 篡改！
    const slice2 = audit.cachedChainStatus(30_000);
    assert.equal(slice2.ok, false);
    assert.equal(slice2.brokenAtSeq, 2_200);
  } finally {
    memDb.close();
  }
});

test('Exec P2-3: Step-Up 二次校验纳入会话摘要桶与全局退避桶，同会话跨 IP 轮换第 5 次失败即锁 429 且不落盘明文会话 ID', async () => {
  const dir = makeDir('tp-sec-stepup-sid-');
  const h = createHarness();
  bindAccounts(h.ex);
  let now = 1_700_600_000_000;
  const security = createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => now, log() {} });
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    log() {},
  });
  // 同时启用模拟控制面转发来源 IP（通过 privateSocket 模式核验真实跨 IP 轮换，以及直接验证 stepUp.issue / HTTP）
  const { base } = await listenServer(server);
  try {
    const cookieStolen = await loginCookie(base, ACCESS_TOKEN);
    const rawSessionSecret = cookieStolen.split('=')[1]!;
    assert.ok(rawSessionSecret.length >= 16);

    // 1. 经真实 HTTP 入口携带同一被窃取会话 Cookie，从 5 个不同客户端源 IP（127.0.0.2..127.0.0.6）连续猜错密码
    const postStepUpFromIp = (localIp: string, pwd: string) => new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const u = new URL(`${base}/api/security/step-up`);
      const payload = JSON.stringify({ password: pwd });
      const req = httpRequest({
        host: u.hostname,
        port: u.port,
        path: u.pathname,
        method: 'POST',
        localAddress: localIp,
        headers: {
          cookie: cookieStolen,
          'content-type': 'application/json',
          'x-pa-executor': '1',
          'content-length': Buffer.byteLength(payload),
        },
      }, res => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(text || '{}') as Record<string, unknown> }));
      });
      req.on('error', reject);
      req.end(payload);
    });

    for (let i = 1; i <= FREE_FAILURES; i++) {
      const failedRes = await postStepUpFromIp(`127.0.0.${i + 1}`, `wrong-${i}`);
      assert.equal(failedRes.status, 401);
      assert.equal(failedRes.body.code, 'step_up_failed');
    }
    // 第 6 次即便切换到全新的第 6 个客户端 IP（127.0.0.10）且提供正确密码，仍因 stepup-sid 会话桶锁定返回 429！
    const httpBlocked = await postStepUpFromIp('127.0.0.10', PASSWORD);
    assert.equal(httpBlocked.status, 429);
    assert.equal(httpBlocked.body.code, 'step_up_locked');

    // 直接调用 SecurityRuntime.stepUp.issue 同样在同 sessionId 跨 5 个不同 ipKey 后第 6 次锁定 429
    for (let i = 1; i <= FREE_FAILURES; i++) {
      await assert.rejects(
        security.stepUp.issue({ sessionId: 'direct-stolen-sid', ipKey: `198.51.100.${i}`, password: `wrong-${i}` }),
        (err: unknown) => err instanceof ContractError && err.status === 401 && err.code === 'step_up_failed',
      );
    }
    await assert.rejects(
      security.stepUp.issue({ sessionId: 'direct-stolen-sid', ipKey: '198.51.100.99', password: PASSWORD }),
      (err: unknown) => err instanceof ContractError && err.status === 429 && err.code === 'step_up_locked',
    );

    // SQLite login_throttle 表绝不存储原始 sessionId 或 Cookie 明文
    const buckets = security.database.db.prepare('SELECT bucket FROM login_throttle').all().map(r => String(r.bucket));
    assert.ok(buckets.some(b => b.startsWith('stepup-sid:')), '应写入 stepup-sid 会话摘要桶');
    assert.ok(buckets.includes('__stepup_global__'), '应写入 __stepup_global__ 全局退避桶');
    assert.equal(buckets.some(b => b.includes(rawSessionSecret) || b.includes('direct-stolen-sid')), false, 'login_throttle 绝不可保存会话标识原文');

    // 2. 全局退避桶：跨 GLOBAL_LOGIN_LIMITS.freeFailures 个不同会话 + 不同 IP 累计失败后，全新会话与全新 IP 也被全局退避锁定 429
    security.throttle.clearAll();
    for (let i = 1; i <= GLOBAL_LOGIN_LIMITS.freeFailures; i++) {
      security.throttle.stepUpFailed(`203.0.113.${i}`, `distinct-sid-${i}`);
    }
    await assert.rejects(
      security.stepUp.issue({ sessionId: 'clean-sid-fresh', ipKey: '198.18.0.250', password: PASSWORD }),
      (err: unknown) => err instanceof ContractError && err.status === 429 && err.code === 'step_up_locked',
    );
  } finally {
    await closeServer(server);
    security.close();
    h.dispose();
    removeTempDir(dir);
  }
});

test('P2-1: key-rotation dueReminders 复用发现 TTL、巡检间隔 60s，且 asset.sqlite 元数据按 mtimeMs:size 缓存', () => {
  assert.equal(KEY_ROTATION_CHECK_MS, 60_000, '后台密钥轮换巡检周期应降频至 60s');
  const dir = makeDir('tp-sec-kr-cache-');
  let now = 1_700_700_000_000;
  const secDb = openSecurityDatabase(dir);
  try {
    // 1. dueReminders() 调用 refreshDiscovery(false)，10s TTL 内连续调用不重复执行 discover()
    let discoverCalls = 0;
    const tracker = createKeyRotationTracker(secDb.db, {
      now: () => now,
      discover: () => {
        discoverCalls += 1;
        return [{ id: 'secrets:oil:binance', kind: 'api_key', label: 'Binance Key', source: 'secrets.json', createdAt: now - 100 * 86_400_000 }];
      },
    });
    assert.equal(tracker.dueReminders().length, 1);
    assert.equal(discoverCalls, 1);
    now += 2_000;
    assert.equal(tracker.dueReminders().length, 0);
    assert.equal(discoverCalls, 1, '10s 缓存期内 dueReminders 不得强制重扫发现');
    now += 10_000;
    tracker.dueReminders();
    assert.equal(discoverCalls, 2, '超过 10s TTL 后正常刷新发现');

    // 2. discoverRuntimeKeyMetadata 对未变化的 asset.sqlite 复用指纹缓存，文件更新后立即识别新连接
    const assetPath = join(dir, 'asset.sqlite');
    const assetDb = new DatabaseSync(assetPath);
    try {
      assetDb.exec(`
        CREATE TABLE connections (exchange TEXT PRIMARY KEY, encrypted TEXT, updated_at TEXT);
        INSERT INTO connections (exchange, encrypted, updated_at) VALUES ('binance', 'enc1', '2026-10-01T00:00:00.000Z');
      `);
    } finally {
      assetDb.close();
    }
    const first = discoverRuntimeKeyMetadata({ dir, now: () => now });
    assert.deepEqual(first.map(x => x.id), ['asset:conn:binance']);
    const second = discoverRuntimeKeyMetadata({ dir, now: () => now + 1_000 });
    assert.deepEqual(second.map(x => x.id), ['asset:conn:binance']);

    // 新增连接并推进 mtime -> 立即刷新缓存
    const assetDb2 = new DatabaseSync(assetPath);
    try {
      assetDb2.exec("INSERT INTO connections (exchange, encrypted, updated_at) VALUES ('okx', 'enc2', '2026-10-02T00:00:00.000Z')");
    } finally {
      assetDb2.close();
    }
    const bumped = new Date(Date.now() + 5_000);
    utimesSync(assetPath, bumped, bumped);
    const third = discoverRuntimeKeyMetadata({ dir, now: () => now + 2_000 });
    assert.deepEqual(third.map(x => x.id), ['asset:conn:binance', 'asset:conn:okx']);
  } finally {
    secDb.close();
    removeTempDir(dir);
  }
});

test('P2-8: 无 Sec-Fetch-Site 时同源 https Origin 登录放行，拆分部署 update/apply 204 预检记为 system.update_authorize', async () => {
  const h = createHarness();
  bindAccounts(h.ex);
  const root = join(h.dir, 'releases', 'installed');
  const handoff = join(h.dir, 'handoff');
  mkdirSync(join(root, 'web', 'dist'), { recursive: true });
  mkdirSync(handoff);
  writeFileSync(join(root, 'web', 'dist', 'index.html'), '<title>控制面</title>');
  writeFileSync(join(root, 'VERSION'), 'v0.64.0 0123456789ab\n');
  writeFileSync(join(h.dir, '.update-helper'), 'enabled\n');
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\tp-p28-${randomUUID()}` : join(h.dir, 'execution.sock');
  const control = createControl({
    current: root,
    socketPath,
    importDir: handoff,
    updateFetch: async () => Response.json({ tag_name: 'v0.65.0', name: '更新' }),
  });
  control.server.listen(0, '127.0.0.1');
  await once(control.server, 'listening');
  const port = (control.server.address() as net.AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const hostHeader = `127.0.0.1:${port}`;
  const security = createSecurityRuntime({ dir: h.dir, password: PASSWORD_HASH, log() {} });
  const engine = createExecutorServer({
    executor: h.ex,
    browserPort: port,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: security.bridge,
    log() {},
  });
  engine.listen(socketPath);
  await once(engine, 'listening');
  try {
    // 1. 不带 Sec-Fetch-Site 时，Origin: https://<host> 应按同源放行（303），跨源 https://evil.example 仍拒绝（403）
    const rawLogin = (origin: string) => new Promise<{ status: number; setCookie: string }>((resolve, reject) => {
      const body = new URLSearchParams({ password: PASSWORD }).toString();
      const req = net.connect({ host: '127.0.0.1', port }, () => {
        req.write(
          `POST /login HTTP/1.1\r\n`
          + `Host: ${hostHeader}\r\n`
          + `Origin: ${origin}\r\n`
          + `Content-Type: application/x-www-form-urlencoded\r\n`
          + `Content-Length: ${Buffer.byteLength(body)}\r\n`
          + `Connection: close\r\n\r\n`
          + body,
        );
      });
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        const statusMatch = /^HTTP\/1\.1 (\d{3})/.exec(raw);
        const cookieMatch = /\r\nset-cookie:\s*([^\r\n;]+)/i.exec(raw);
        resolve({ status: Number(statusMatch?.[1] ?? 0), setCookie: cookieMatch?.[1] ?? '' });
      });
      req.on('error', reject);
    });

    const evilRes = await rawLogin('https://evil.example');
    assert.equal(evilRes.status, 403, '跨源 HTTPS Origin 必须 403 拒绝');
    const httpsSameOrigin = await rawLogin(`https://${hostHeader}`);
    assert.equal(httpsSameOrigin.status, 303, '无 Sec-Fetch-Site 的同源 HTTPS Origin 登录应 303 放行');
    assert.ok(httpsSameOrigin.setCookie.includes('='), '同源 HTTPS 登录应签发会话 Cookie');

    // 2. 拆分部署下 POST /api/update/apply：control 因未先 check 版本返回 409，executor 审计必须记为 system.update_authorize 而非 system.update_apply: ok
    const applyRejected = await fetch(`${base}/api/update/apply`, {
      method: 'POST',
      headers: {
        cookie: httpsSameOrigin.setCookie,
        'content-type': 'application/json',
        'x-pa-executor': '1',
      },
      body: JSON.stringify({ version: 'v0.65.0' }),
    });
    assert.equal(applyRejected.status, 409);
    const updateAudits = security.audit.query({ limit: 20 }).items.filter(e => e.path === '/api/update/apply');
    assert.equal(updateAudits.length, 1);
    assert.equal(updateAudits[0]!.action, 'system.update_authorize', '控制面 204 预检不得伪造 system.update_apply 成功记录');
    assert.equal(updateAudits[0]!.statusCode, 204);
    assert.match(updateAudits[0]!.summaryRedacted, /control_handoff/);
  } finally {
    control.close();
    await Promise.all([control.server, engine].map(srv => new Promise<void>(resolve => srv.close(() => resolve()))));
    security.close();
    h.dispose();
  }
});

test('P1-B1: 交易模式退出遇安全库删除失败仍先清 _trade Cookie 并显式报错，登出与重登同步清持久 Cookie', async t => {
  const dir = makeDir('tp-sec-p1-b1-');
  const h = createHarness();
  let rt = createSecurityRuntime({ dir, password: PASSWORD_HASH, log() {} });
  rt.stepUp.setRequireWithout2fa(true);
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: ACCESS_TOKEN,
    password: PASSWORD_HASH,
    security: rt.bridge,
    log() {},
  });
  const { base } = await listenServer(server);
  t.after(async () => {
    await closeServer(server);
    rt.close();
    h.dispose();
    removeTempDir(dir);
  });

  const post = (path: string, cookie: string, body: unknown = {}) => fetch(base + path, {
    method: 'POST',
    headers: { cookie, 'user-agent': 'exit-ua', 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify(body),
  });

  // 1. 正常退出：清除 _trade Cookie 并删表，重启后不再复活
  let sessionCookie = await loginCookie(base, ACCESS_TOKEN);
  const issued1 = await post('/api/security/step-up', sessionCookie, { password: PASSWORD, scope: 'trade', tradingMode: true });
  assert.equal(issued1.status, 200);
  const tradeCookie1 = issued1.headers.get('set-cookie')!.split(';')[0]!;
  const exitOk = await post('/api/security/trading-mode/exit', `${sessionCookie}; ${tradeCookie1}`);
  assert.equal(exitOk.status, 200);
  assert.match(exitOk.headers.get('set-cookie') ?? '', /_trade=; Path=\/api\/; HttpOnly; SameSite=Strict; Max-Age=0$/);
  assert.equal(rt.database.db.prepare('SELECT COUNT(*) AS n FROM trading_grants').get()!.n, 0);

  // 已删除的 /api/security/trading-mode/activity 返回 404
  assert.equal((await post('/api/security/trading-mode/activity', sessionCookie)).status, 404);

  // 2. BEFORE DELETE 失败路径：必须先发 Max-Age=0 清 _trade Cookie，且返回显式 500 trading_mode_exit_not_persisted，本进程立即可拒
  const issued2 = await post('/api/security/step-up', sessionCookie, { password: PASSWORD, scope: 'trade', tradingMode: true });
  assert.equal(issued2.status, 200);
  const tradeCookie2 = issued2.headers.get('set-cookie')!.split(';')[0]!;
  rt.database.db.exec("CREATE TRIGGER deny_exit_delete BEFORE DELETE ON trading_grants BEGIN SELECT RAISE(ABORT, 'disk readonly'); END");
  const exitFail = await post('/api/security/trading-mode/exit', `${sessionCookie}; ${tradeCookie2}`);
  assert.equal(exitFail.status, 500);
  const failBody = await exitFail.json() as { code: string; message: string };
  assert.equal(failBody.code, 'trading_mode_exit_not_persisted');
  assert.match(exitFail.headers.get('set-cookie') ?? '', /_trade=; Path=\/api\/; HttpOnly; SameSite=Strict; Max-Age=0$/, '安全库删行失败时仍必须立即清除浏览器 _trade Cookie');
  const statusAfterFail = await (await fetch(base + '/api/security/status', {
    headers: { cookie: `${sessionCookie}; ${tradeCookie2}`, 'user-agent': 'exit-ua' },
  })).json() as { stepUp: { tradingMode: unknown } };
  assert.equal(statusAfterFail.stepUp.tradingMode, null, '本进程必须立即撤销交易模式');
  assert.equal((await post('/api/crossex/start', `${sessionCookie}; ${tradeCookie2}`)).status, 403);
  rt.database.db.exec('DROP TRIGGER deny_exit_delete');

  // 3. 登出与重登同步清除持久 _trade 与 _update Cookie
  const issued3 = await post('/api/security/step-up', sessionCookie, { password: PASSWORD, scope: 'trade', tradingMode: true });
  const tradeCookie3 = issued3.headers.get('set-cookie')!.split(';')[0]!;
  const relogin = await fetch(`${base}/login?token=${ACCESS_TOKEN}`, {
    redirect: 'manual',
    headers: { cookie: `${sessionCookie}; ${tradeCookie3}` },
  });
  assert.equal(relogin.status, 303);
  const reloginCookies = relogin.headers.getSetCookie();
  assert.ok(reloginCookies.some(c => /_trade=; Path=\/api\/; HttpOnly; SameSite=Strict; Max-Age=0$/.test(c)), '重登换会话应清除旧 _trade Cookie');
  assert.ok(reloginCookies.some(c => /_update=; Path=\/api\/update\/apply; HttpOnly; SameSite=Strict; Max-Age=0$/.test(c)), '重登换会话应清除旧 _update Cookie');

  sessionCookie = reloginCookies[0]!.split(';')[0]!;
  const logoutRes = await post('/api/session/logout', `${sessionCookie}; ${tradeCookie3}`);
  assert.equal(logoutRes.status, 200);
  const logoutCookies = logoutRes.headers.getSetCookie();
  assert.ok(logoutCookies.some(c => /_trade=; Path=\/api\/; HttpOnly; SameSite=Strict; Max-Age=0$/.test(c)), '登出应清除 _trade Cookie');
  assert.ok(logoutCookies.some(c => /_update=; Path=\/api\/update\/apply; HttpOnly; SameSite=Strict; Max-Age=0$/.test(c)), '登出应清除 _update Cookie');
});

test('P1-B2: 交易模式 24 小时自然到期不误杀同会话 risk/standard 令牌与在途异步校验', async t => {
  const dir = makeDir('tp-sec-p1-b2-');
  let at = 1_705_000_000_000;
  let steady = 0;
  const now = () => at;
  const db = openSecurityDatabase(dir);
  t.after(() => { db.close(); removeTempDir(dir); });
  let releaseVerify: (() => void) | null = null;
  const verifyGate = new Promise<void>(resolve => { releaseVerify = resolve; });
  let blockNextVerify = false;
  const step = createStepUpManager({
    db: db.db,
    totp: openTotpManager({ dir, now, log() {} }),
    throttle: createPersistentLoginThrottle(db.db, { now }),
    now,
    monotonicNow: () => steady,
    verifyLoginPassword: async input => {
      if (blockNextVerify) {
        blockNextVerify = false;
        await verifyGate;
      }
      return input === PASSWORD;
    },
  });
  step.setRequireWithout2fa(true);
  const sid = 'session-expiry-isolation-123456';
  const browser = { userAgent: 'expiry-ua', proof: '', isCurrent: () => true, setProof(v: string) { this.proof = v; } };
  await step.issue({ sessionId: sid, ipKey: 'client', password: PASSWORD, scope: 'trade', tradingMode: true, browser });

  // 在 24h 到期前 1 分钟签发 30m risk 与 5m standard 令牌
  at += 24 * 3_600_000 - 60_000;
  steady += 24 * 3_600_000 - 60_000;
  const riskTok = await step.issue({ sessionId: sid, ipKey: 'client', password: PASSWORD, scope: 'risk', browser });
  const stdTok = await step.issue({ sessionId: sid, ipKey: 'client', password: PASSWORD, scope: 'standard', browser });

  // 推进至交易模式精确到期，同时发起在途异步 step-up 校验并触发 status()/checkWrite()
  at += 60_000;
  steady += 60_000;
  blockNextVerify = true;
  const inFlight = step.issue({ sessionId: sid, ipKey: 'client', password: PASSWORD, scope: 'standard', browser });
  assert.equal(step.status(sid, browser).tradingMode, null, '24 小时到期后交易模式应结束');
  assert.equal(step.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: sid, token: undefined, ...browser }).ok, false);
  // 同会话未到期的 risk 与 standard 令牌均须继续有效
  assert.equal(step.checkWrite({ method: 'POST', path: '/api/risk/l205/quotas', sessionId: sid, token: riskTok.token, ...browser }).ok, true, '自然到期不得误杀同会话未到期 risk 令牌');
  assert.equal(step.checkWrite({ method: 'POST', path: '/api/crossex/setup', sessionId: sid, token: stdTok.token, ...browser }).ok, true, '自然到期不得误杀同会话未到期 standard 令牌');
  releaseVerify!();
  const completed = await inFlight;
  assert.ok(completed.token.startsWith('tps_'), '自然到期不得误杀同会话在途异步校验');

  // 对照：Cookie 失配（潜在劫持）仍须立即清空同会话短时令牌
  await step.issue({ sessionId: sid, ipKey: 'client', password: PASSWORD, scope: 'trade', tradingMode: true, browser });
  assert.equal(step.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: sid, token: undefined, userAgent: browser.userAgent, proof: '' }).ok, false);
  assert.equal(step.checkWrite({ method: 'POST', path: '/api/risk/l205/quotas', sessionId: sid, token: riskTok.token, ...browser }).ok, false, '证明失配须清空同会话短时令牌');
});

test('P2-B2: /api/shell security 门控、trading_grants 128 上限 LRU、totp 损坏与策略切换拒删 fail-closed', async t => {
  const dir = makeDir('tp-sec-p2-b2-');
  const h = createHarness();
  let at = 1_706_000_000_000;
  const open = () => createSecurityRuntime({ dir, password: PASSWORD_HASH, now: () => at, log() {} });
  let rt = open();
  const readTokens = createReadTokens({ dir, log() {} });
  const ro = readTokens.generate({ name: 'ro-shell', scopes: [...READ_SCOPES] });
  const withSec = createExecutorServer({ executor: h.ex, accessToken: ACCESS_TOKEN, security: rt.bridge, readTokens, log() {} });
  const withoutSec = createExecutorServer({ executor: h.ex, accessToken: ACCESS_TOKEN, log() {} });
  const [{ base: baseSec }, { base: baseBare }] = await Promise.all([listenServer(withSec), listenServer(withoutSec)]);
  t.after(async () => {
    await Promise.all([closeServer(withSec), closeServer(withoutSec)]);
    rt.close();
    h.dispose();
    removeTempDir(dir);
  });

  // 1. /api/shell security 门控：有桥接的会话返回 security: true，只读令牌和无桥接均隐藏
  const cookieSec = await loginCookie(baseSec, ACCESS_TOKEN);
  const cookieBare = await loginCookie(baseBare, ACCESS_TOKEN);
  const shellSec = await (await fetch(`${baseSec}/api/shell`, { headers: { cookie: cookieSec } })).json() as { security?: boolean };
  const shellRo = await (await fetch(`${baseSec}/api/shell`, { headers: { authorization: `Bearer ${ro.token}` } })).json() as { security?: boolean };
  const shellBare = await (await fetch(`${baseBare}/api/shell`, { headers: { cookie: cookieBare } })).json() as { security?: boolean };
  assert.equal(shellSec.security, true);
  assert.equal(shellRo.security, undefined, '只读令牌不得暴露 security 门控标记');
  assert.equal(shellBare.security, undefined, '未挂载安全桥接时不返回 security 标记');

  // 2. trading_grants 128 上限 LRU 驱逐（含重启后核对）
  rt.stepUp.setRequireWithout2fa(true);
  const proofs: string[] = [];
  for (let i = 0; i < 129; i++) {
    let p = '';
    await rt.stepUp.issue({
      sessionId: `lru-session-${i}`,
      ipKey: `ip-${i}`,
      password: PASSWORD,
      scope: 'trade',
      tradingMode: true,
      browser: { userAgent: 'lru-ua', isCurrent: () => true, setProof(v: string) { p = v; } },
    });
    proofs.push(p);
  }
  assert.equal(rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'lru-session-0', token: undefined, userAgent: 'lru-ua', proof: proofs[0] }).ok, false, '第 1 条应被 LRU 驱逐');
  assert.equal(rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'lru-session-1', token: undefined, userAgent: 'lru-ua', proof: proofs[1] }).ok, true);
  assert.equal(rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'lru-session-128', token: undefined, userAgent: 'lru-ua', proof: proofs[128] }).ok, true);
  rt.close();
  rt = open();
  assert.equal(rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'lru-session-0', token: undefined, userAgent: 'lru-ua', proof: proofs[0] }).ok, false);
  assert.equal(rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'lru-session-128', token: undefined, userAgent: 'lru-ua', proof: proofs[128] }).ok, true);

  // 3. setRequireWithout2fa 切换叠加 BEFORE DELETE 拒删触发器：本进程与重启后均 fail-closed
  rt.database.db.exec("CREATE TRIGGER deny_policy_trade_del BEFORE DELETE ON trading_grants BEGIN SELECT RAISE(ABORT, 'fixture'); END");
  rt.stepUp.setRequireWithout2fa(true);
  assert.equal(rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'lru-session-128', token: undefined, userAgent: 'lru-ua', proof: proofs[128] }).ok, false);
  rt.close();
  rt = open();
  assert.equal(rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'lru-session-128', token: undefined, userAgent: 'lru-ua', proof: proofs[128] }).ok, false, '策略变更即使删表失败，重启后也不能复活旧交易模式');
  rt.database.db.exec('DROP TRIGGER deny_policy_trade_del');

  // 4. totp.json 外部损坏：持久化 trading_grants 立即 fail-closed（methods 为空）
  let validProof = '';
  await rt.stepUp.issue({
    sessionId: 'corrupt-test-sid',
    ipKey: 'corrupt-ip',
    password: PASSWORD,
    scope: 'trade',
    tradingMode: true,
    browser: { userAgent: 'corrupt-ua', isCurrent: () => true, setProof(v: string) { validProof = v; } },
  });
  writeFileSync(join(dir, TOTP_FILE), '{broken-json', { mode: 0o600 });
  const denied = rt.stepUp.checkWrite({ method: 'POST', path: '/api/crossex/start', sessionId: 'corrupt-test-sid', token: undefined, userAgent: 'corrupt-ua', proof: validProof });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.deepEqual(denied.methods, []);
});
