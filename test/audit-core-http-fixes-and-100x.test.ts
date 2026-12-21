// Shard 1 (Core Runtime, HTTP/Auth/Security, Store, Decimal & Read Views)
// Regression & failure-path tests for 20 concrete defects + hot-path micro-benchmarks.
import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer as createHttpServer } from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { setImmediate as nextImmediate, setTimeout as delay } from 'node:timers/promises';
import { gzipSync } from 'node:zlib';

import { candleKnown, mergeCandleBlocks, type CandleBlockCache } from '../src/candle-blocks.ts';
import { encodeCandleBlocks } from '../src/candle-blocks-server.ts';
import { VenueError } from '../src/connector.ts';
import { ContractError } from '../src/contracts.ts';
import { FundingSeries } from '../src/core/compact-history.ts';
import { createHttpGuard } from '../src/core/http-guard.ts';
import { formatLogsCsv } from '../src/core/log-ring.ts';
import { openManagedSqlite, withImmediateTransaction } from '../src/core/sqlite-base.ts';
import {
  DecimalError,
  add,
  bandEdge,
  cmp,
  decimal,
  floorToStep,
  fromUnits,
  isMultiple,
  min,
  mul,
  sub,
  units,
} from '../src/decimal.ts';
import { createExecutorServer as createRawHttpServer } from '../src/http.ts';
import { openModuleSse, readBody } from '../src/http-public.ts';
import { exchange } from '../src/live/http.ts';
import { createLowLatencyWs, type LowLatencyWsCloseEvent } from '../src/live/low-latency-ws.ts';
import { untilAborted } from '../src/live/values.ts';
import { throttleAddress } from '../src/login-password.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { IDENTIFIER_FIELDS, createRedactor } from '../src/read-redact.ts';
import {
  READ_TOKEN_FILE,
  READ_TOKEN_START_PENDING,
  createReadTokens,
  readTokenScope,
} from '../src/read-token.ts';
import { READ_BASE, READ_CACHE, READ_VERSION, ReadViewCache, readVersion, restoreView } from '../src/read-view.ts';
import { markImmutableView, readViewReply } from '../src/read-view-server.ts';
import { redactClientAddresses, redactDiagnostic } from '../src/redact-diagnostic.ts';
import { createAuditLogStore, redactAuditText } from '../src/security/audit-log.ts';
import { openSecurityDatabase } from '../src/security/db.ts';
import { generateTotp, openTotpManager } from '../src/security/totp.ts';
import { domainRequest, domainRequestOwner, openDomainRequestJournal, preflightRefusal } from '../src/service/domain-request-journal.ts';
import { createNotifier } from '../src/service/feishu.ts';
import { createHealthWatch } from '../src/service/health-watch.ts';
import { mevStopReceipts } from '../src/service/mev-stop-receipts.ts';
import { createServiceLog } from '../src/service/service-log.ts';
import { createSummary } from '../src/service/summary.ts';
import { openSessionStore } from '../src/sessions.ts';
import { StoreError, openStore } from '../src/store.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

// ---------------------------------------------------------------------------
// Issue #1: L207 read-token external deletion / .read-token-start-pending
// revocation across self/admit/record/redactor/replyRedactor/commit & HTTP lateRefusal
// ---------------------------------------------------------------------------
test('Issue #1 [P0] read-token + http：L207 外部删档/待清理标记立即吊销全部入口，且异步 gzip lateRefusal 不提交别名', async () => {
  const dir = makeTempDir('tp-audit-rt-');
  const h = createHarness();
  bindAccounts(h.ex);
  try {
    let clock = 1_700_000_000_000;
    const tokens = createReadTokens({ dir, now: () => clock, log: () => {} });
    const issued = tokens.generate({ name: 'audit-bot', scopes: ['public', 'system', 'portfolio'] });
    assert.equal(tokens.self(issued.id)?.id, issued.id);
    assert.ok(tokens.redactor() !== null);

    // Hold a replyRedactor before external file deletion.
    const heldReplyRedactor = tokens.replyRedactor(issued.id, '/api/state');
    assert.ok(heldReplyRedactor !== null);
    const stagedBeforeDelete = heldReplyRedactor({ accountId: 'UID_BEFORE_DELETE_99999' });

    // Externally delete read-token.json: every read/write entry point must fail closed immediately.
    rmSync(join(dir, READ_TOKEN_FILE), { force: true });
    assert.equal(tokens.self(issued.id), null, '删档后 self() 须立即返回 null');
    assert.equal(tokens.admit(issued.id), null, '删档后 admit() 须立即拒绝');
    assert.equal(tokens.redactor(), null, '删档后 redactor() 须返回 null');
    assert.equal(tokens.replyRedactor(issued.id, '/api/state'), null, '删档后 replyRedactor() 须返回 null');

    // Failure path: late commit() or record() after deletion must NOT resurrect read-token.json or aliases.
    stagedBeforeDelete.commit();
    tokens.record(issued.id);
    clock += 120_000;
    tokens.flush();
    assert.equal(existsSync(join(dir, READ_TOKEN_FILE)), false, '删档后迟到 commit/record 不得重建令牌文件');
    const maskedVal = (stagedBeforeDelete.value as { accountId: string }).accountId;
    assert.equal(tokens.lookup(maskedVal), null, '已吊销令牌的暂存别名不得写入查询表');

    // Re-generate a token, then place .read-token-start-pending witness file.
    const issued2 = tokens.generate({ name: 'audit-bot-2', scopes: ['portfolio'] });
    const held2 = tokens.replyRedactor(issued2.id, '/api/state')!;
    const staged2 = held2({ accountId: 'UID_WITNESS_88888' });
    writeFileSync(join(dir, READ_TOKEN_START_PENDING), 'pending\n');
    assert.equal(tokens.self(issued2.id), null, 'witness 存在时 self() 须立即吊销');
    assert.equal(tokens.admit(issued2.id), null, 'witness 存在时 admit() 须立即拒绝');
    assert.equal(tokens.redactor(), null, 'witness 存在时 redactor() 须返回 null');
    staged2.commit();
    rmSync(join(dir, READ_TOKEN_START_PENDING), { force: true });
    assert.equal(tokens.lookup((staged2.value as { accountId: string }).accountId), null);

    // HTTP async gzip lateRefusal test: guardReply rejects during gzip -> staged alias must NOT commit.
    const freshTokens = createReadTokens({ dir, now: () => clock, log: () => {} });
    const issued3 = freshTokens.generate({ name: 'http-gzip-bot', scopes: ['public'] });
    let shouldRefuse = false;
    const moduleHttp = registerModuleHttp([{
      key: 'news',
      enabled: () => true,
      routes: [{
        method: 'GET',
        path: '/api/news',
        handle: ctx => {
          shouldRefuse = false;
          ctx.guardReply(() => shouldRefuse ? { status: 503, body: { code: 'stale', message: '快照已失效' } } : undefined);
          // Trigger refusal right after synchronous checkReply passes so async gzip hits lateRefusal.
          queueMicrotask(() => { shouldRefuse = true; });
          return {
            kind: 'json',
            status: 200,
            body: {
              accountId: 'LATE_REFUSAL_SECRET_UID_77777',
              padding: 'x'.repeat(6_000),
            },
          };
        },
      }],
    }]);
    const server = createRawHttpServer({
      executor: h.ex,
      accessToken: 'tok-access-0001',
      readTokens: freshTokens,
      moduleHttp,
      log: () => {},
    });
    const { base } = await listenServer(server);
    try {
      const res = await fetch(`${base}/api/news`, {
        headers: {
          authorization: `Bearer ${issued3.token}`,
          'accept-encoding': 'gzip',
        },
      });
      assert.equal(res.status, 503);
      // Verify no alias for LATE_REFUSAL_SECRET_UID_77777 was committed to freshTokens.
      const probe = freshTokens.redactor()!({ accountId: 'NEVER_COMMIT_PROBE' }) as { accountId: string };
      assert.ok(probe.accountId.startsWith('acct-'));
      // Directly compute what alias LATE_REFUSAL_SECRET_UID_77777 would have received without committing it:
      const checkStage = freshTokens.replyRedactor(issued3.id, '/api/news')!({ accountId: 'LATE_REFUSAL_SECRET_UID_77777' });
      const candidateAlias = (checkStage.value as { accountId: string }).accountId;
      assert.equal(freshTokens.lookup(candidateAlias), null, '异步 gzip 阶段被 lateRefusal 拒绝的应答不得提交别名');
    } finally {
      await closeServer(server);
    }

    // Verify O(1) readTokenScope exact & regex matching + invalid query param refusal.
    assert.equal(readTokenScope(new URL('http://localhost/api/varlighter/samples?symbol=BTC&limit=10')), 'portfolio');
    assert.equal(readTokenScope(new URL('http://localhost/api/varlighter/samples?evil=1')), null);
    assert.equal(readTokenScope(new URL('http://localhost/api/monitor/oil/candles?days=7')), 'public');
  } finally {
    h.dispose();
    removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Issue #2: domain-request-journal digest(undefined), nested recoverAcceptance,
// and null/refused rows in values() / revise()
// ---------------------------------------------------------------------------
test('Issue #2 [P0] domain-request-journal：intent=undefined 摘要安全、嵌套事务 recoverAcceptance 与拒绝/未决行安全过滤', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const journal = openDomainRequestJournal(db);
    const reqUndef = domainRequest('11111111-1111-4111-8111-111111111111', 'acct-1')!;
    const out = await journal.run(reqUndef, 'stop', undefined, editor => {
      editor?.record({ kind: 'task', id: 'ref-1' }, { stopped: true }, 1_000);
      return { stopped: true };
    });
    assert.deepEqual(out, { stopped: true });
    assert.equal(journal.lookupReceipt(reqUndef, 'stop', undefined)?.reference.id, 'ref-1');
    // Different intent (`null` vs `undefined`) with same requestId must conflict with 409!
    assert.throws(
      () => journal.lookupReceipt(reqUndef, 'stop', null),
      (err: unknown) => err instanceof ContractError && err.status === 409,
    );

    // Nested transaction recoverAcceptance (SAVEPOINT re-entrancy + rollback safety).
    const owner = domainRequestOwner('acct-1');
    withImmediateTransaction(db, () => {
      journal.recoverAcceptance(
        '22222222-2222-4222-8222-222222222222',
        'stop',
        owner,
        undefined,
        { reference: { kind: 'task', id: 'ref-1' }, acceptedAt: 2_000 },
        { stopped: true, step: 1 },
      );
    });
    assert.deepEqual(journal.acceptedValue('stop', '22222222-2222-4222-8222-222222222222'), { stopped: true, step: 1 });

    // Failure path: rollback of outer transaction must also roll back inner recoverAcceptance.
    assert.throws(() => {
      withImmediateTransaction(db, () => {
        journal.recoverAcceptance(
          '33333333-3333-4333-8333-333333333333',
          'stop',
          owner,
          undefined,
          { reference: { kind: 'task', id: 'ref-1' }, acceptedAt: 3_000 },
          { stopped: true },
        );
        throw new Error('outer_abort');
      });
    }, /outer_abort/);
    assert.equal(journal.has('33333333-3333-4333-8333-333333333333'), false);

    // Insert a refused request and a NULL-accepted row sharing reference_id = 'ref-1'.
    const reqRefused = domainRequest('44444444-4444-4444-8444-444444444444', 'acct-1')!;
    await assert.rejects(
      journal.run(reqRefused, 'open', { qty: '0' }, () => {
        throw new ContractError(400, 'bad_qty', '数量无效');
      }, {
        refusal: cause => cause instanceof ContractError ? preflightRefusal(cause.status, cause.code, cause.message) : undefined,
      }),
    );
    db.prepare('INSERT INTO domain_trade_requests (id, operation, owner, fingerprint, reference_id, accepted) VALUES (?, ?, ?, ?, ?, NULL)')
      .run('55555555-5555-4555-8555-555555555555', 'stop', owner, 'fp', 'ref-1');
    db.prepare('UPDATE domain_trade_requests SET reference_id = ? WHERE id = ?')
      .run('ref-1', '44444444-4444-4444-8444-444444444444');

    // values('ref-1') and revise('ref-1', ...) must skip NULL and refusal rows cleanly without throwing.
    const vals = journal.values('ref-1');
    assert.equal(vals.length, 2);
    journal.revise('ref-1', (_op, val) => ({ ...(val as Record<string, unknown>), revised: true }));
    const revisedVals = journal.values('ref-1') as Array<{ revised?: boolean }>;
    assert.equal(revisedVals.every(v => v.revised === true), true);
  } finally {
    db.close();
  }
});

// ---------------------------------------------------------------------------
// Issue #3: audit-log redactAuditText newline/tab injection & standalone token/Basic redaction
// + prepared statement caching, plus sessions.ts 1e309 Infinity session guard & log-ring CSV Date overflow
// ---------------------------------------------------------------------------
test('Issue #3 & #21 [P1] security/audit-log + sessions + core/log-ring：审计换行/token/Basic 脱敏、会话 1e309 永生绕过拦截与 CSV 超界时间防崩溃', () => {
  const dir = makeTempDir('tp-audit-sec-');
  try {
    const now = 1_700_000_000_000;
    const secDb = openSecurityDatabase(dir);
    const audit = createAuditLogStore(secDb.db, { now: () => now });

    const appended = audit.append({
      sessionId: 's1',
      ip: '127.0.0.1',
      method: 'GET',
      path: '/login?token=SHOULD_STRIP',
      summary: 'GET /login?token=RAW_QUERY_TOKEN_111\r\n\tAuthorization: Basic YWRtaW46cGFzc3dvcmQ= token=KV_TOKEN_222',
      statusCode: 401,
    });
    assert.ok(!/[\r\n\t]/.test(appended.summaryRedacted), '审计文本不得保留换行或制表符防止多行伪造');
    assert.ok(!appended.summaryRedacted.includes('RAW_QUERY_TOKEN_111'));
    assert.ok(!appended.summaryRedacted.includes('YWRtaW46cGFzc3dvcmQ='));
    assert.ok(!appended.summaryRedacted.includes('KV_TOKEN_222'));

    // Repeated query() and exportEntries() reuse cached prepared statements cleanly:
    assert.equal(audit.query({ outcome: 'denied' }).totalMatched, 1);
    assert.equal(audit.query({ outcome: 'denied' }).items.length, 1);
    assert.equal(audit.exportEntries({ outcome: 'denied' }, 'json').count, 1);
    secDb.close();

    // Issue #21a: sessions.ts rejects JSON `1e309` (parsed as Infinity, typeof === 'number') immortal sessions!
    const sessionFile = join(dir, 'http-session');
    const created = openSessionStore({ file: sessionFile, epoch: 'ep1', now: () => now, log: () => {} });
    const validCookie = created.create();
    assert.ok(created.check(validCookie) !== null);

    // Inject a forged Infinity timestamp (`1e309`) entry into http-session JSON:
    writeFileSync(
      sessionFile,
      '{"version":1,"epoch":"ep1","sessions":[{"key":"badkey","executorId":"exec1","createdAt":1e309,"seenAt":1e309}]}\n',
    );
    const reloaded = openSessionStore({ file: sessionFile, epoch: 'ep1', now: () => now + 999_999_999_999, log: () => {} });
    assert.equal(reloaded.count(), 0, 'JSON 1e309 (Infinity) 非安全整数时间戳会话必须被丢弃，禁止产生永不过期会话');

    // Issue #21b: formatLogsCsv handles finite timestamps > 8.64e15 (e.g. Number.MAX_SAFE_INTEGER) without RangeError!
    const csvOut = formatLogsCsv([
      { id: '1', at: Number.MAX_SAFE_INTEGER, level: 'info', text: 'huge timestamp row' },
      { id: '2', at: -Number.MAX_SAFE_INTEGER, level: 'problem', text: 'negative huge timestamp' },
      { id: '3', at: now, level: 'info', text: 'normal timestamp' },
    ]);
    assert.equal(csvOut.count, 3);
    assert.equal(csvOut.truncated, false);
    assert.ok(csvOut.csv.includes('huge timestamp row'));
  } finally {
    removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Issue #4: security/totp concurrent async scrypt serialization
// ---------------------------------------------------------------------------
test('Issue #4 [P1] security/totp：并发 verify() 严格串行化，一次性恢复码与同周期 TOTP 绝不被并发重放核销两次', async () => {
  const dir = makeTempDir('tp-audit-totp-');
  try {
    let now = 1_700_000_000_000;
    const mgr = openTotpManager({ dir, now: () => now, log: () => {} });
    const setup = mgr.beginSetup('sess-a');
    const confirmed = await mgr.confirmSetup('sess-a', generateTotp(setup.secretBase32, now));

    // Fire 3 concurrent recovery-code verifications with the SAME one-time recovery code.
    const rec = confirmed.recoveryCodes[0]!;
    const recResults = await Promise.all([mgr.verify(rec), mgr.verify(rec), mgr.verify(rec)]);
    const recSuccesses = recResults.filter(r => r.ok);
    assert.equal(recSuccesses.length, 1, '同一枚一次性恢复码并发校验只能成功 1 次');
    assert.equal(mgr.status().recoveryRemaining, 7);

    // Fire 3 concurrent TOTP step verifications with the SAME 6-digit TOTP code.
    now += 30_000;
    const stepCode = generateTotp(setup.secretBase32, now);
    const stepResults = await Promise.all([mgr.verify(stepCode), mgr.verify(stepCode), mgr.verify(stepCode)]);
    assert.equal(stepResults.filter(r => r.ok).length, 1, '同一周期 TOTP 验证码并发校验只能成功 1 次');
    assert.equal(stepResults.filter(r => !r.ok && r.reason === 'replayed').length, 2);
  } finally {
    removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Issue #5 & #6: redact-diagnostic scoped IPv6 & throttleAddress safety
// ---------------------------------------------------------------------------
test('Issue #5 & #6 [P1] redact-diagnostic + login-password：带 %zone 的 IPv6 脱敏、括号保留及 throttleAddress 异常输入零崩溃', () => {
  // Issue #5: link-local IPv6 with scope IDs (%eth0, %en0.1, [fe80::1%lo0], label:fe80::2%eth1.)
  const addrLog = redactClientAddresses(
    'peer fe80::1%eth0, socket [fe80::abcd:1234%en0.1], tag from:fe80::2%lo0. at 12:34:56 from 10.0.0.8',
  );
  assert.ok(!addrLog.includes('fe80'), `带 scope 的 IPv6 必须全部脱敏：${addrLog}`);
  assert.ok(!addrLog.includes('10.0.0.8'));
  assert.ok(addrLog.includes('12:34:56'), '普通时间戳不得误判为 IPv6');
  assert.ok(addrLog.includes('from:[IP].'));

  const diag = redactDiagnostic(
    'upstream (https://api.example.com/v1?apiKey=SECRET_A) [wss://ws.example.com/s] /login?token=SECRET_B Authorization: Basic U0VDUkVUX0M=',
  );
  assert.ok(diag.includes('([URL])'), `应保留闭合括号：${diag}`);
  assert.ok(diag.includes('[[URL]]'), `应保留闭合方括号：${diag}`);
  assert.ok(!diag.includes('SECRET_A'));
  assert.ok(!diag.includes('SECRET_B'));
  assert.ok(!diag.includes('U0VDUkVUX0M='));

  // Issue #6: throttleAddress never throws ERR_INVALID_URL on bracketed IPv6, IPv4:port, or arbitrary colon strings.
  assert.equal(throttleAddress('[2001:db8:11:22::99]:8443'), '2001:db8:11:22::/64');
  assert.equal(throttleAddress('[fe80::1%eth0]'), 'fe80:0:0:0::/64');
  assert.equal(throttleAddress('::ffff:192.0.2.44'), '192.0.2.44');
  assert.equal(throttleAddress('[::ffff:192.0.2.44]:1234'), '192.0.2.44');
  assert.equal(throttleAddress('198.51.100.9:54321'), '198.51.100.9');
  assert.equal(throttleAddress('[::1'), '[::1');
  assert.equal(throttleAddress('session:fallback:key'), 'session:fallback:key');
  assert.equal(throttleAddress('not:an:ip:at:all'), 'not:an:ip:at:all');
});

// ---------------------------------------------------------------------------
// Issue #7 & #8: http.ts malformed/protocol-relative URL 400 + logout readViews clear,
// and http-public.ts openModuleSse pendingBytes + readBody Content-Length guard
// ---------------------------------------------------------------------------
test('Issue #7 & #8 [P1] http + http-public：畸形/协议相对 URL 返回 400、登出清空只读缓存、SSE pendingBytes 不翻倍及 readBody 严格长度校验', async () => {
  const h = createHarness();
  bindAccounts(h.ex);
  let quoteValue = 100;
  const moduleHttp = registerModuleHttp([{
    key: 'news',
    enabled: () => true,
    routes: [{
      method: 'GET',
      path: '/api/news',
      handle: () => ({ kind: 'json', status: 200, body: { items: [{ id: 1, quoteValue, pad: 'a'.repeat(400) }] } }),
    }],
  }]);
  const server = createRawHttpServer({
    executor: h.ex,
    accessToken: 'url-test-token-001',
    ready: () => true,
    moduleHttp,
    log: () => {},
  });
  const { port, base } = await listenServer(server);
  try {
    const sendRawRequest = (requestLine: string): Promise<string> => new Promise((resolve, reject) => {
      const sock = net.connect(port, '127.0.0.1', () => {
        sock.write(`${requestLine}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      });
      let raw = '';
      sock.setEncoding('utf8');
      sock.on('data', chunk => { raw += chunk; });
      sock.on('end', () => resolve(raw));
      sock.on('error', reject);
    });

    // Protocol-relative and malformed URLs must return 400 (never 200 bypass or 500 uncaught URL error).
    for (const badLine of [
      'GET //evil.example/api/ready HTTP/1.1',
      'GET //[::1 HTTP/1.1',
      'GET /api/\\ready HTTP/1.1',
    ]) {
      const resp = await sendRawRequest(badLine);
      assert.match(resp, /^HTTP\/1\.1 400 /, `畸形请求行必须返回 400：${badLine} -> ${resp.split('\r\n')[0]}`);
    }

    // Login, prime ReadViewCache, logout-all -> cache cleared.
    const cookie = await loginCookie(base, 'url-test-token-001', true);
    const r1 = await fetch(`${base}/api/news`, { headers: { cookie, [READ_CACHE]: '1' } });
    assert.equal(r1.status, 200);
    const v1 = r1.headers.get(READ_VERSION)!;
    assert.ok(v1);

    const r2 = await fetch(`${base}/api/news`, { headers: { cookie, [READ_CACHE]: v1 } });
    assert.equal(r2.status, 204);

    const logoutRes = await fetch(`${base}/api/session/logout-all`, {
      method: 'POST',
      headers: { cookie, 'x-pa-executor': '1', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(logoutRes.status, 200);

    // After logout-all and value update, re-login with old v1 must receive full 200 (no READ_BASE delta from pre-logout cache!).
    quoteValue = 200;
    const cookie2 = await loginCookie(base, 'url-test-token-001', true);
    const r3 = await fetch(`${base}/api/news`, { headers: { cookie: cookie2, [READ_CACHE]: v1 } });
    assert.equal(r3.status, 200);
    assert.equal(r3.headers.get(READ_BASE), null, '全部会话登出后不得残留旧会话的增量基准视图');
  } finally {
    await closeServer(server);
    h.dispose();
  }

  // Issue #8a: openModuleSse uncompressed pendingBytes must equal response.writableLength (not 2x).
  let capturedPending = -1;
  let capturedWritable = -1;
  const sseServer = createHttpServer((req, res) => {
    const ctrl = new AbortController();
    const sse = openModuleSse(req, res, ctrl.signal);
    res.cork();
    sse.write('data: hello-stream\n\n');
    capturedWritable = res.writableLength;
    capturedPending = sse.pendingBytes;
    res.uncork();
    sse.end();
  });
  const sseListen = await listenServer(sseServer);
  try {
    const res = await fetch(sseListen.base, { headers: { 'accept-encoding': 'identity' } });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'data: hello-stream\n\n');
    assert.ok(capturedWritable > 0);
    assert.equal(capturedPending, capturedWritable, '未压缩 SSE 流 pendingBytes 不得双倍累加');
  } finally {
    await closeServer(sseServer);
  }

  // Issue #8b: readBody Content-Length validation & listener cleanup.
  const makeFakeReq = (headers: Record<string, string>) => {
    const stream = new PassThrough();
    Object.assign(stream, { headers, complete: false });
    return stream as PassThrough & IncomingMessage;
  };

  // Malformed Content-Length -> 400
  await assert.rejects(
    readBody(makeFakeReq({ 'content-length': '-5' }), 1024),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_content_length',
  );
  await assert.rejects(
    readBody(makeFakeReq({ 'content-length': '12abc' }), 1024),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_content_length',
  );

  // Truncated / mismatched Content-Length on end -> 400
  const mismatchReq = makeFakeReq({ 'content-length': '10' });
  const mismatchPromise = readBody(mismatchReq, 1024);
  mismatchReq.write(Buffer.from('12345'));
  Object.assign(mismatchReq, { complete: true });
  mismatchReq.end();
  await assert.rejects(
    mismatchPromise,
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'body_incomplete',
  );

  // Oversize stream (> maxBytes without Content-Length) -> 413 AND 0 leftover listeners!
  const oversizeReq = makeFakeReq({});
  const oversizePromise = readBody(oversizeReq, 8);
  oversizeReq.write(Buffer.from('0123456789abcdef'));
  await assert.rejects(
    oversizePromise,
    (err: unknown) => err instanceof ContractError && err.status === 413 && err.code === 'body_too_large',
  );
  for (const ev of ['data', 'end', 'error', 'close'] as const) {
    assert.equal(oversizeReq.listenerCount(ev), 0, `413 拒绝后不得泄漏 ${ev} 监听器`);
  }
});

// ---------------------------------------------------------------------------
// Issue #9: ReadViewCache multi-tab concurrent delta-patching without thrashing
// ---------------------------------------------------------------------------
test('Issue #9 [P1] read-view + read-view-server：多标签页交错轮询保留上一基准版本，消除增量补丁抖动失效', () => {
  const cache = new ReadViewCache();
  const makeSnapshot = (seq: number) => ({
    seq,
    rows: Array.from({ length: 40 }, (_, idx) => ({ id: idx, symbol: `SYM${idx}`, mark: `100.${idx}` })),
  });

  const snap0 = makeSnapshot(0);
  const tabA0 = readViewReply(cache, 'route:/api/rows', '1', snap0);
  const v0 = tabA0.headers[READ_VERSION]!;
  const text0 = tabA0.text;

  // Data advances to snap1; Tab A polls first and updates cache to v1 (retaining v0 as previous!).
  const snap1 = makeSnapshot(1);
  const tabA1 = readViewReply(cache, 'route:/api/rows', v0, snap1);
  const v1 = tabA1.headers[READ_VERSION]!;
  assert.equal(tabA1.headers[READ_BASE], v0);
  const text1 = restoreView(text0, JSON.parse(tabA1.text), JSON.stringify(snap1).length);
  assert.equal(text1, JSON.stringify(snap1));

  // Tab B lags behind with known = v0 and polls while current is already v1:
  // Previously this missed and sent full text; now it hits retained previous=v0 and returns a delta patch!
  const tabB1 = readViewReply(cache, 'route:/api/rows', v0, snap1);
  assert.equal(tabB1.headers[READ_BASE], v0, '滞后标签页 Tab B 应命中保留的上一基准版本返回增量补丁');
  assert.equal(restoreView(text0, JSON.parse(tabB1.text), text1.length), text1);
});

// ---------------------------------------------------------------------------
// Issue #10: candle-blocks-server out-of-order / duplicate / non-integer times & malformed known
// ---------------------------------------------------------------------------
test('Issue #10 [P1] candle-blocks-server：乱序/重复时间戳自动归一且可被客户端无错合并，非法时间抛错且畸形 known 安全忽略', () => {
  const spanMs = 4 * 3_600_000;
  const t0 = Date.UTC(2026, 11, 1, 0, 0, 0);
  const unsorted = [
    { time: t0 + 2 * 3_600_000, close: 102 },
    { time: t0, close: 99 },
    { time: t0 + 3_600_000, close: 101 },
    { time: t0, close: 100 }, // duplicate timestamp -> latest entry wins
  ];
  const encoded = encodeCandleBlocks(unsorted, spanMs, '');
  let clientCache: CandleBlockCache<{ time: number; close: number }> = [];
  clientCache = mergeCandleBlocks(clientCache, encoded, spanMs);
  assert.deepEqual(
    clientCache.flatMap(b => b.rows),
    [
      { time: t0, close: 100 },
      { time: t0 + 3_600_000, close: 101 },
      { time: t0 + 2 * 3_600_000, close: 102 },
    ],
  );

  // Failure path: non-integer or NaN timestamp throws deterministic error.
  assert.throws(() => encodeCandleBlocks([{ time: Number.NaN }], spanMs, ''), /历史 K 线时间无效/);
  assert.throws(() => encodeCandleBlocks([{ time: t0 + 0.5 }], spanMs, ''), /历史 K 线时间无效/);

  // Malformed known tokens (overflow 11-char base36, unaligned start, partial base36 offsets) are ignored safely.
  const validKnown = candleKnown(clientCache);
  const forgedKnown = `zzzzzzzzzzz:${'a'.repeat(22)}:0:0.1:${'b'.repeat(22)}:0:10xyz.${validKnown}`;
  const incremental = encodeCandleBlocks(unsorted, spanMs, forgedKnown);
  assert.equal(incremental.blocks.length, 1);
  assert.equal(incremental.blocks[0]?.rows, undefined, '合法 known 段仍应命中增量省流');
});

// ---------------------------------------------------------------------------
// Issue #11: decimal.ts isMultiple invalid value validation when step <= 0 + full precision parity
// ---------------------------------------------------------------------------
test('Issue #11 [P1] decimal：step <= 0 时 isMultiple 仍校验 value 合法性，且快速路径与 60 位/18 位边界完全精确', () => {
  // Failure paths on invalid value when step is '0' or negative:
  assert.throws(() => isMultiple('not_a_decimal', '0'), DecimalError);
  assert.throws(() => isMultiple('1.1234567890123456789', '-0.01'), DecimalError);
  assert.equal(isMultiple('12.5', '0'), false);
  assert.equal(isMultiple('12.5', '-0.5'), false);
  assert.equal(isMultiple('12.5', '0.25'), true);

  // Edge cases: -0, leading/trailing zeros, 60 integer digits, 61 integer digits, 18 fractional digits.
  assert.equal(decimal('-0'), '0');
  assert.equal(decimal('-0.000000000000000000'), '0');
  assert.equal(decimal('00042.125000'), '42.125');
  assert.equal(decimal('-000.000000000000000001'), '-0.000000000000000001');
  const max60 = '9'.repeat(60) + '.' + '9'.repeat(18);
  assert.equal(decimal(max60), max60);
  assert.equal(fromUnits(units(max60)), max60);
  assert.throws(() => units('1' + '0'.repeat(60)), /超出支持范围/);
  assert.throws(() => units('1'.repeat(61) + '.bad'), /不是有效的十进制数值/);
  assert.equal(add('0.1', '0.2', '-0.3'), '0');
  assert.equal(sub('1000.0005', '0.0005'), '1000');
  assert.equal(mul('1.5', '0.25'), '0.375');
  assert.equal(min('002.50', '2.5'), '2.5');
  assert.equal(cmp('-1.01', '-1.02'), 1);
  assert.equal(bandEdge('100', 50, 'up', '0.01'), '100.5');
  assert.equal(floorToStep('12.349', '0.01'), '12.34');
});

// ---------------------------------------------------------------------------
// Issue #12 & #13: store.ts async_transaction unhandledRejection guard & sqlite-base WAL check
// ---------------------------------------------------------------------------
test('Issue #12 & #13 [P1] store + sqlite-base：异步事务回调拒绝不触发 unhandledRejection，且文件库强制核验 WAL 模式', async () => {
  const dir = makeTempDir('tp-audit-store-');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const store = openStore(join(dir, 'executor.sqlite'));
    try {
      assert.equal(store.schemaVersion() >= 4, true);
      assert.throws(
        () => store.tx(() => Promise.reject(new Error('accidental_async_reject'))),
        (err: unknown) => err instanceof StoreError && err.code === 'async_transaction',
      );
      await nextImmediate();
      await delay(10);
      assert.equal(unhandled.length, 0, '被拒绝的异步事务返回值不得泄漏 unhandledRejection');
      assert.equal(store.db.isTransaction, false, '异步事务报错后连接必须已回滚');
    } finally {
      store.close();
      // Idempotent close() and safe maintainWal() after close():
      store.close();
      assert.deepEqual(store.maintainWal(), { action: 'idle', walBytes: 0, ms: 0 });
    }

    // Issue #13: openManagedSqlite verifies WAL mode on file DBs, and fails closed if locked exclusively.
    const walFile = join(dir, 'managed.sqlite');
    const managed = openManagedSqlite(walFile);
    assert.equal(managed.pragmaSummary().journalMode, 'wal');
    managed.close();

    const lockedFile = join(dir, 'locked.sqlite');
    const locker = new DatabaseSync(lockedFile);
    try {
      locker.exec('PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE; CREATE TABLE t (x INT);');
      assert.throws(() => openManagedSqlite(lockedFile, { busyTimeoutMs: 10 }));
    } finally {
      try { locker.exec('ROLLBACK'); } catch { /* ignore */ }
      locker.close();
    }
  } finally {
    process.off('unhandledRejection', onUnhandled);
    removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Issue #14 & #15: http-guard sub-window clock skew & compact-history bounds check
// ---------------------------------------------------------------------------
test('Issue #14 & #15 [P1] http-guard + compact-history：亚窗口乱序时间戳不清空限流配额，FundingSeries 越界读取抛 RangeError', () => {
  // Issue #14: 5ms out-of-order timestamp must NOT reset quota count to 0.
  let clock = 1_000_000;
  const guard = createHttpGuard({ now: () => clock, windowMs: 60_000, defaultQuota: 3, minQuotaWaitMs: 1_000 });
  guard.recordRequest('venue-a', clock);
  guard.recordRequest('venue-a', clock + 10);
  guard.recordRequest('venue-a', clock + 20);
  assert.equal(guard.checkBlocked('venue-a', { at: clock + 20 })?.status, 429);

  // 5ms out-of-order check at clock + 15 (< clock + 20): must STILL be 3 and blocked!
  assert.equal(guard.windowCount('venue-a', clock + 15), 3);
  assert.equal(guard.checkBlocked('venue-a', { at: clock + 15 })?.status, 429);
  // Expires cleanly after windowMs from clamped time:
  assert.equal(guard.windowCount('venue-a', clock + 15 + 60_000), 0);
  // Large rollback (>= windowMs) still clears to prevent lockup:
  guard.recordRequest('venue-a', clock + 100_000);
  assert.equal(guard.windowCount('venue-a', clock), 0);

  // Issue #15: FundingSeries out-of-bounds & post-dropPrefix stale buffer access throws RangeError.
  class TestSeries extends FundingSeries {
    constructor() { super(2, 900_000, 3_600_000, 900_000); }
    push(at: number, rate: number): void { this.append(at, rate); }
  }
  const series = new TestSeries();
  series.push(900_000, 0.0001);
  series.push(1_800_000, 0.0002);
  series.push(2_700_000, 0.0003);
  series.dropPrefix(2);
  assert.equal(series.length, 1);
  assert.equal(series.at(0), 2_700_000);
  assert.equal(series.rate(0, 1), 0.0003);
  assert.throws(() => series.at(1), RangeError, 'dropPrefix 后的残留槽位不得被越界读取');
  assert.throws(() => series.at(-1), RangeError);
  assert.throws(() => series.rate(1, 1), RangeError);
  assert.throws(() => series.rate(0, 2), RangeError, '宽度为 2 的序列访问列 2 必须抛 RangeError');
});

// ---------------------------------------------------------------------------
// Issue #16: live/values untilAborted unhandledRejection & live/http timeoutMs validation/clamping
// ---------------------------------------------------------------------------
test('Issue #16 [P1] live/values + live/http：已中止 signal 不泄漏 unhandledRejection，且非法/超界 timeoutMs 不误发或 1ms 误杀写请求', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const abortedCtrl = new AbortController();
    abortedCtrl.abort();
    const lateRejectFlight = delay(15).then(() => {
      throw new Error('upstream_read_failed_later');
    });
    await assert.rejects(
      untilAborted(lateRejectFlight, abortedCtrl.signal),
      (err: unknown) => err instanceof VenueError && err.kind === 'read-failed',
    );
    await delay(30);
    await nextImmediate();
    assert.equal(unhandled.length, 0, '已提前中止的 untilAborted 不得在共享单飞后续拒绝时触发 unhandledRejection');

    // exchange(): invalid timeoutMs (NaN / 0 / -10) rejects as 'not-sent' BEFORE beforeSend or fetch runs!
    let beforeSendCalls = 0;
    let fetchCalls = 0;
    const liveCtrl = new AbortController();
    for (const badTimeout of [Number.NaN, 0, -50, Number.POSITIVE_INFINITY]) {
      await assert.rejects(
        exchange(
          async () => { fetchCalls++; return Response.json({ ok: true }); },
          badTimeout,
          { url: 'https://venue.example/order', method: 'POST', body: '{}' },
          { signal: liveCtrl.signal, beforeSend: () => { beforeSendCalls++; } },
        ),
        (err: unknown) => err instanceof VenueError && err.kind === 'not-sent',
      );
    }
    assert.equal(beforeSendCalls, 0, '超时参数无效时不得执行 beforeSend 落盘');
    assert.equal(fetchCalls, 0, '超时参数无效时不得发出网络请求');

    // exchange(): timeoutMs > 2^31 - 1 must clamp to MAX_TIMER_MS instead of overflowing Node setTimeout to 1ms!
    const overflowReply = await exchange(
      async () => {
        await delay(15);
        return Response.json({ orderId: 12345 });
      },
      5_000_000_000,
      { url: 'https://venue.example/order', method: 'POST', body: '{}' },
      { signal: liveCtrl.signal, beforeSend: () => { beforeSendCalls++; } },
    );
    assert.equal(beforeSendCalls, 1);
    assert.equal(overflowReply.status, 200);
    assert.deepEqual(overflowReply.data, { orderId: '12345' });
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// ---------------------------------------------------------------------------
// Issue #17: live/low-latency-ws Close code/reason & RFC 6455 illegal close frame rejection
// ---------------------------------------------------------------------------
test('Issue #17 [P1] live/low-latency-ws：解析透传服务端 Close 状态码与原因，拒绝 1 字节及非法状态码 Close 控制帧', async () => {
  const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
  const runCloseScenario = async (closeFrame: Buffer): Promise<{ closeEvent: LowLatencyWsCloseEvent; errorMsg: string | null }> => {
    const server = net.createServer(socket => {
      let reqBuf = '';
      socket.on('data', chunk => {
        if (reqBuf.includes('\r\n\r\n')) return;
        reqBuf += chunk.toString('latin1');
        const idx = reqBuf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const keyMatch = /Sec-WebSocket-Key:\s*([^\r\n]+)/i.exec(reqBuf);
        const accept = createHash('sha1').update(`${keyMatch![1]!.trim()}${WS_GUID}`).digest('base64');
        socket.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
        );
        socket.write(closeFrame);
      });
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    try {
      return await new Promise((resolve, reject) => {
        let errorMsg: string | null = null;
        const ws = createLowLatencyWs(`ws://127.0.0.1:${port}/ws`, { connectTimeoutMs: 2_000 });
        const failTimer = setTimeout(() => reject(new Error('WS close test timed out')), 3_000);
        ws.addEventListener('error', ev => { errorMsg = ev.message ?? 'error'; });
        ws.addEventListener('close', ev => {
          clearTimeout(failTimer);
          resolve({ closeEvent: ev, errorMsg });
        });
      });
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  };

  // 1) Valid close frame (code 1001, reason 'server-restarting')
  const reasonBytes = Buffer.from('server-restarting', 'utf8');
  const validClose = Buffer.alloc(2 + 2 + reasonBytes.length);
  validClose[0] = 0x88;
  validClose[1] = 2 + reasonBytes.length;
  validClose.writeUInt16BE(1001, 2);
  reasonBytes.copy(validClose, 4);
  const cleanRes = await runCloseScenario(validClose);
  assert.equal(cleanRes.errorMsg, null);
  assert.equal(cleanRes.closeEvent.code, 1001);
  assert.equal(cleanRes.closeEvent.reason, 'server-restarting');
  assert.equal(cleanRes.closeEvent.wasClean, true);

  // 2) Failure path: RFC 6455 illegal 1-byte close frame -> protocol error + abnormal close (1006, wasClean: false)
  const oneByteRes = await runCloseScenario(Buffer.from([0x88, 0x01, 0x00]));
  assert.match(oneByteRes.errorMsg ?? '', /负载长度非法/);
  assert.equal(oneByteRes.closeEvent.code, 1006);
  assert.equal(oneByteRes.closeEvent.wasClean, false);

  // 3) Failure path: RFC 6455 illegal wire close code 1006 -> protocol error + abnormal close
  const badCodeRes = await runCloseScenario(Buffer.from([0x88, 0x02, 0x03, 0xee]));
  assert.match(badCodeRes.errorMsg ?? '', /状态码非法/);
  assert.equal(badCodeRes.closeEvent.code, 1006);
  assert.equal(badCodeRes.closeEvent.wasClean, false);
});

// ---------------------------------------------------------------------------
// Issue #18, #19 & #20: service-log, feishu/summary/mev-stop-receipts lifecycle & health-watch redaction
// ---------------------------------------------------------------------------
test('Issue #18, #19 & #20 [P1] service-log / feishu / summary / mev-stop-receipts / health-watch：句柄防泄漏、幂等关闭与探针错误脱敏', async () => {
  const dir = makeTempDir('tp-audit-svc-');
  try {
    // Issue #18: service-log idempotent close() + post-close append/take must NOT resurrect timer or crash
    const svcLog = createServiceLog({ file: join(dir, 'logs.sqlite') });
    svcLog.append('normal startup log');
    svcLog.close();
    svcLog.close(); // second close() must be a no-op
    svcLog.append('late log after close');
    svcLog.take('late partial chunk\n');
    await delay(300); // > FLUSH_MS (250ms): timer must not have fired on closed DB

    // Issue #19a: createSummary double close() is idempotent
    const summary = createSummary({
      file: join(dir, 'summary.sqlite'),
      intervalMinutes: 60,
      robot: null,
      collect: () => ({ intervalMinutes: 60, modules: [] }),
      log: () => {},
    });
    assert.equal(summary.status().enabled, false);
    summary.close();
    summary.close();

    // Issue #19b: createNotifier closes SQLite handle if init throws (so file is not leaked/locked on Windows!)
    const failedNotifyFile = join(dir, 'notify-fail.sqlite');
    assert.throws(() => createNotifier({
      file: failedNotifyFile,
      events: () => [],
      latestSeq: () => { throw new Error('cursor_init_boom'); },
      job: () => null,
      feishu: null,
      alertEnabled: () => false,
      log: () => {},
    }), /cursor_init_boom/);
    // On Windows NTFS, rmSync throws EBUSY if `db` handle leaked open!
    rmSync(failedNotifyFile, { force: true });

    // Issue #19c: mevStopReceipts idempotent close() + post-close stop() rejects 503 without reopening SQLite
    const mevFile = join(dir, 'mev.sqlite');
    const receipts = mevStopReceipts(mevFile, Date.now, () => {});
    receipts.close();
    receipts.close();
    await assert.rejects(
      receipts.stop(
        { requestId: '66666666-6666-4666-8666-666666666666', subject: 'op-1' },
        'sess-1',
        () => ({ mode: 'observe' }),
        () => undefined,
      ),
      (err: unknown) => err instanceof ContractError && err.status === 503,
    );
    assert.equal(existsSync(mevFile), false, '关闭后的 mevStopReceipts 不得重新打开或创建数据库文件');

    // Issue #20: health-watch redacts URLs, query tokens, Bearer & Basic credentials in probe/feed errors
    let clock = 1_700_000_000_000;
    const notifications: string[] = [];
    const watch = createHealthWatch({
      marketSocketPath: '/tmp/fake-market.sock',
      now: () => clock,
      log: () => {},
      notify: text => { notifications.push(text); },
      probeMarket: async () => {
        throw new Error('RPC failed https://rpc.internal.example/v1?apiKey=MKT_RPC_SECRET_111', {
          cause: new Error('Authorization: Bearer MKT_BEARER_SECRET_222 /login?token=MKT_QUERY_TOK_333'),
        });
      },
      perpetual: () => ({
        running: true,
        quotes: 0,
        clients: 0,
        connections: 0,
        venues: [{
          id: 'binance',
          status: 'error',
          marketCount: 0,
          lastMessageAt: clock - 200_000,
          reconnects: 3,
          error: 'ws error (wss://fstream.binance.com/ws?token=FEED_WS_SECRET_444) Basic RkVFRF9CQVNJQ181NTU=',
          lastProtocolError: null,
        }],
      }),
    });
    await watch.tick();
    clock += 180_000;
    await watch.tick();

    const serialized = JSON.stringify({
      view: watch.view(),
      connections: watch.connections(null),
      notifications,
    });
    for (const secret of [
      'MKT_RPC_SECRET_111',
      'MKT_BEARER_SECRET_222',
      'MKT_QUERY_TOK_333',
      'FEED_WS_SECRET_444',
      'RkVFRF9CQVNJQ181NTU=',
      'https://rpc.internal.example',
      'wss://fstream.binance.com',
    ]) {
      assert.ok(!serialized.includes(secret), `health-watch 状态或告警不得泄露敏感凭据/URL：${secret}`);
    }
  } finally {
    removeTempDir(dir);
  }
});

// ---------------------------------------------------------------------------
// Hot-Path Capability, Throughput & Latency Micro-Benchmarks
// ---------------------------------------------------------------------------
test('Benchmark 核心热路径（decimal 定点运算 / readView 不可变预序列化与 Gzip 缓存 / candle-blocks 新数据源 窗口 / read-redact HMAC 记忆化）结果与缓存复用', t => {
  // 1) decimal.ts hot-path benchmark (realistic repeating orderbook prices, quantities & step sizes)
  const baselinePattern = /^-?\d+(?:\.\d{1,18})?$/;
  const scale = 10n ** 18n;
  const baselineUnits = (v: string): bigint => {
    if (!baselinePattern.test(v)) throw new Error('invalid');
    const neg = v.startsWith('-');
    const [iPart, fPart = ''] = (neg ? v.slice(1) : v).split('.');
    const mag = BigInt(iPart!) * scale + BigInt(fPart.padEnd(18, '0'));
    return neg ? -mag : mag;
  };
  const baselineFromUnits = (v: bigint): string => {
    const neg = v < 0n, mag = neg ? -v : v;
    const iPart = String(mag / scale);
    const fPart = String(mag % scale).padStart(18, '0').replace(/0+$/, '');
    return (neg && mag !== 0n ? '-' : '') + iPart + (fPart ? '.' + fPart : '');
  };
  const baselineFloorToStep = (v: string, step: string): string => {
    const u = baselineUnits(step), s = baselineUnits(v);
    return baselineFromUnits(s - (s % u));
  };

  const prices = Array.from({ length: 64 }, (_, i) => `${95000 + i}.${String((i * 25) % 100).padStart(2, '0')}00`);
  const qtys = Array.from({ length: 64 }, (_, i) => `0.${String(1000 + i * 7).padStart(4, '0')}`);
  const tickStep = '0.01';
  const qtyStep = '0.001';

  // Warmup both baseline and optimized decimal paths (V8 TurboFan tier-up) & verify 100% output equivalence
  for (let i = 0; i < 64; i++) {
    assert.equal(floorToStep(qtys[i]!, qtyStep), baselineFloorToStep(qtys[i]!, qtyStep));
    assert.equal(decimal(prices[i]!, 'positive'), baselineFromUnits(baselineUnits(prices[i]!)));
  }
  for (let w = 0; w < 3_000; w++) {
    const idx = w & 63;
    baselineFloorToStep(qtys[idx]!, qtyStep);
    decimal(prices[idx]!, 'positive');
    floorToStep(qtys[idx]!, qtyStep);
    isMultiple(prices[idx]!, tickStep);
  }

  const decimalRounds = 25_000;
  const tDecBase0 = performance.now();
  let sinkBase = '';
  for (let r = 0; r < decimalRounds; r++) {
    const idx = r & 63;
    sinkBase = baselineFromUnits(baselineUnits(prices[idx]!));
    sinkBase = baselineFloorToStep(qtys[idx]!, qtyStep);
    if ((baselineUnits(prices[idx]!) % baselineUnits(tickStep)) !== 0n) sinkBase = '';
  }
  const decBaselineMs = performance.now() - tDecBase0;

  const tDecOpt0 = performance.now();
  let sinkOpt = '';
  for (let r = 0; r < decimalRounds; r++) {
    const idx = r & 63;
    sinkOpt = decimal(prices[idx]!, 'positive');
    sinkOpt = floorToStep(qtys[idx]!, qtyStep);
    if (!isMultiple(prices[idx]!, tickStep)) sinkOpt = '';
  }
  const decOptMs = Math.max(0.01, performance.now() - tDecOpt0);
  assert.equal(sinkOpt, sinkBase);
  const decSpeedup = decBaselineMs / decOptMs;

  // 2) readViewReply + markImmutableView + cached gzip Buffer benchmark (120 KB dashboard snapshot burst reads)
  const snapshotRows = Array.from({ length: 600 }, (_, i) => ({
    symbol: `TOKEN${i}USDT`,
    venueLong: 'binance',
    venueShort: 'bybit',
    markPrice: `${100 + (i % 97)}.${String(i % 1000).padStart(3, '0')}`,
    spreadBps: (i % 45) - 10,
    annualizedPct: `${12 + (i % 30)}.45`,
    openInterestUsd: `${1_500_000 + i * 1_000}`,
    updatedAt: 1_700_000_000_000 + i * 100,
  }));
  const immutableSnapshot = markImmutableView({ generatedAt: 1_700_000_000_000, total: snapshotRows.length, rows: snapshotRows });
  const readCache = new ReadViewCache();
  // Prime first read + pre-compressed gzip buffer (exact server behavior on first gzipped response):
  const primeReply = readViewReply(readCache, 'GET:/api/var-screener/screen', '1', immutableSnapshot);
  const primeZipped = gzipSync(primeReply.text, { level: 4 });
  primeReply.rememberGzip?.(primeZipped);

  const viewBurstReads = 120;
  const tViewBase0 = performance.now();
  let viewBaseBytes = 0;
  for (let i = 0; i < viewBurstReads; i++) {
    const text = JSON.stringify(immutableSnapshot);
    const ver = readVersion(createHash('sha256').update(text).digest('hex'), text.length);
    const gz = gzipSync(text, { level: 4 });
    viewBaseBytes += gz.length + ver.length;
  }
  const viewBaselineMs = performance.now() - tViewBase0;

  const tViewOpt0 = performance.now();
  let viewOptBytes = 0;
  for (let i = 0; i < viewBurstReads; i++) {
    const rep = readViewReply(readCache, 'GET:/api/var-screener/screen', '1', immutableSnapshot);
    const gz = rep.gzip!;
    viewOptBytes += gz.length + rep.headers[READ_VERSION]!.length;
  }
  const viewOptMs = Math.max(0.01, performance.now() - tViewOpt0);
  assert.equal(viewOptBytes, viewBaseBytes);
  const viewSpeedup = viewBaselineMs / viewOptMs;

  // 3) candle-blocks 新数据源 windowed encodeCandleBlocks benchmark (15,000 hourly bars, tail window)
  const spanMs = 24 * 3_600_000;
  const tStart = Date.UTC(2024, 0, 1, 0, 0, 0);
  const candles = Array.from({ length: 15_000 }, (_, i) => ({
    time: tStart + i * 3_600_000,
    open: 90_000 + (i % 500),
    high: 90_150 + (i % 500),
    low: 89_900 + (i % 500),
    close: 90_050 + (i % 500),
    volume: 123.45 + (i % 50),
  }));
  const tailFromAt = candles[candles.length - 1]!.time - 2 * spanMs;

  const baselineEncodeTail = (rows: typeof candles) => {
    const blocks: Array<{ at: number; tag: string; rows: typeof candles }> = [];
    for (let begin = 0; begin < rows.length;) {
      const at = Math.floor(rows[begin]!.time / spanMs) * spanMs;
      let end = begin + 1;
      while (end < rows.length && rows[end]!.time < at + spanMs) end++;
      const slice = rows.slice(begin, end);
      const tag = createHash('sha256').update(JSON.stringify(slice)).digest('base64url').slice(0, 22);
      blocks.push({ at, tag, rows: slice });
      begin = end;
    }
    return { blocks: blocks.filter(b => b.at + spanMs > tailFromAt) };
  };

  // Verify exact structural equivalence on tail window before timing:
  assert.deepEqual(encodeCandleBlocks([...candles], spanMs, '', tailFromAt), baselineEncodeTail(candles));

  const candleRounds = 40;
  // Independent rows prevent both source-level and block-level identity reuse.
  const freshArraysBase = Array.from({ length: candleRounds }, () => candles.map(row => ({ ...row })));
  const freshArraysOpt = Array.from({ length: candleRounds }, () => candles.map(row => ({ ...row })));

  const tCandleBase0 = performance.now();
  let candleBaseCount = 0;
  for (let i = 0; i < candleRounds; i++) {
    candleBaseCount += baselineEncodeTail(freshArraysBase[i]!).blocks.length;
  }
  const candleBaselineMs = performance.now() - tCandleBase0;

  const tCandleOpt0 = performance.now();
  let candleOptCount = 0;
  for (let i = 0; i < candleRounds; i++) {
    candleOptCount += encodeCandleBlocks(freshArraysOpt[i]!, spanMs, '', tailFromAt).blocks.length;
  }
  const candleOptMs = Math.max(0.01, performance.now() - tCandleOpt0);
  assert.equal(candleOptCount, candleBaseCount);
  const candleSpeedup = candleBaselineMs / candleOptMs;

  // 4) read-redact memoized HMAC + field-meta + immutable snapshot redaction benchmark (400-row portfolio positions response)
  const redactKey = Buffer.alloc(32, 0x5a);
  const portfolioPayload = markImmutableView({
    generatedAt: 1_700_000_000_000,
    positions: Array.from({ length: 400 }, (_, i) => ({
      accountId: `binance:subacct-${i & 7}`,
      walletAddress: `0x${String((i & 7) + 1).padStart(40, 'a')}`,
      symbol: `ASSET${i & 31}USDT`,
      side: i % 2 === 0 ? 'long' : 'short',
      quantity: '12.500',
      entryPrice: '1024.50',
      markPrice: '1030.75',
      unrealizedPnl: '78.125',
      marginMode: 'cross',
    })),
  });
  const baselineRedact = (payload: typeof portfolioPayload) => {
    const fk = (n: string) => n.toLowerCase().replace(/[_-]/g, '');
    const alias = (kind: 'acct' | 'addr', orig: string) => {
      const val = kind === 'acct' ? orig : orig.toLowerCase();
      return `${kind}-${createHmac('sha256', redactKey).update(`${kind}:${val}`).digest('hex').slice(0, 8)}`;
    };
    const walkVal = (v: unknown): unknown => {
      if (typeof v === 'string') {
        return v
          .replace(/0x[0-9a-f]{40,}/gi, r => alias('addr', r))
          .replace(/\*{3}[0-9A-Za-z]{1,8}\b/g, id => alias('acct', id));
      }
      if (Array.isArray(v)) return v.map(walkVal);
      if (v && typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, field] of Object.entries(v)) {
          const cleanK = walkVal(k) as string;
          if (IDENTIFIER_FIELDS.has(fk(k)) && typeof field === 'string') {
            out[cleanK] = /^0x[0-9a-f]{40,}$/i.test(field) ? alias('addr', field) : alias('acct', field);
          } else {
            out[cleanK] = walkVal(field);
          }
        }
        return out;
      }
      return v;
    };
    return walkVal(payload);
  };

  const seenCold = new Map<string, string>();
  const seenWarm = new Map<string, string>();
  const fastRedactor = createRedactor(redactKey, (a, o) => { seenCold.set(a, o); });
  const warmRedactor = createRedactor(redactKey, (a, o) => { seenWarm.set(a, o); });
  assert.deepEqual(fastRedactor(portfolioPayload, '/api/asset/positions'), baselineRedact(portfolioPayload));
  assert.deepEqual(warmRedactor(portfolioPayload, '/api/asset/positions'), baselineRedact(portfolioPayload));
  assert.deepEqual([...seenWarm.entries()], [...seenCold.entries()], '不可变快照命中缓存时仍须按原序回放全部别名映射');

  const redactRounds = 30;
  const tRedactBase0 = performance.now();
  for (let i = 0; i < redactRounds; i++) baselineRedact(portfolioPayload);
  const redactBaselineMs = performance.now() - tRedactBase0;

  const tRedactOpt0 = performance.now();
  for (let i = 0; i < redactRounds; i++) fastRedactor(portfolioPayload, '/api/asset/positions');
  const redactOptMs = Math.max(0.01, performance.now() - tRedactOpt0);
  const redactSpeedup = redactBaselineMs / redactOptMs;

  // Timing is diagnostic. Guard the actual work saved independently of host load.
  const cached = readViewReply(readCache, 'GET:/api/var-screener/screen', '1', immutableSnapshot);
  assert.strictEqual(cached.gzip, primeZipped);
  assert.equal(cached.text, JSON.stringify(immutableSnapshot));
  let timeReads = 0;
  const tracked = candles.map(row => ({ ...row, get time() { timeReads++; return row.time; } }));
  const first = encodeCandleBlocks(tracked, spanMs, '', tailFromAt);
  assert.ok(timeReads >= tracked.length);
  timeReads = 0;
  const warm = encodeCandleBlocks(tracked, spanMs, '', tailFromAt);
  assert.ok(timeReads < 200, 'a repeated tail read must not rescan the entire prefix');
  assert.deepEqual(warm, first);
  t.diagnostic(
    `Reference algorithms vs cached paths: decimal=${decSpeedup.toFixed(1)}x, view+gzip=${viewSpeedup.toFixed(1)}x, ` +
    `new candle source=${candleSpeedup.toFixed(1)}x, immutable redaction=${redactSpeedup.toFixed(1)}x`,
  );
});

test('首次尾窗也校验完整前缀，隐藏的乱序值不可污染全量缓存', () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ time: i * 1000 }));
  rows[1] = { time: 297_500 };
  rows[280] = { time: 1000 };
  const sorted = [...rows].sort((a, b) => a.time - b.time);
  for (const from of [290_000, -Infinity, 290_000]) {
    const decoded = mergeCandleBlocks([], encodeCandleBlocks(rows, 10_000, '', from), 10_000);
    assert.deepEqual(decoded.flatMap(b => b.rows), sorted.filter(row => row.time >= from));
  }
  assert.throws(() => encodeCandleBlocks([rows[0]!, { time: NaN }, ...rows.slice(2)], 10000, '', 290_000), /历史 K 线时间无效/);
});
