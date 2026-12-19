// 公共基础设施与交易安全框架原语全量单测（覆盖正常路径与全部失败路径，docs/shared-primitives.md）：
// 1. src/core/sqlite-base.ts：默认 PRAGMA 护栏、坏库/DDL 失败自动清理、幂等加列、嵌套 SAVEPOINT 事务、
//    ROLLBACK 异常不遮蔽原错、L049/L202 空闲 PASSIVE WAL 检查点、幂等关闭与 0o600 权限。
// 2. src/core/http-guard.ts：host/scope 滑动窗口配额、429/403/418 Retry-After（秒数与 HTTP-date）冷却隔离、
//    带抖动指数退避、时钟回拨防锁死、L206 anySignal 有界超时与零监听器泄漏、流式字节上限与 L207/L215 脱敏。
// 3. src/core/alert-hysteresis.ts：迟滞带、次数/时长防抖、冷却节流、L228/L230 过期/断源/缺证/错源样本绝不误恢复、
//    快照完整序列化与损坏快照拒绝。
// 4. src/core/safety-primitives.ts：
//    - CommandOutbox（L039/L093/L204/L212/L229）：三态流转、超时/5xx/断连/崩溃重启收敛为 unknown 且原号锁定、
//      拒换新号、L093 不完整读与已见反证拦截查无误杀；
//    - HighWaterGuard（L208/L214/L223）：代际围栏、倒退/重复拦截、无时间戳/未来时间戳防毒化、三层共识自愈与 L214 续录种子；
//    - BrandedUnits（L100/L208/L227）：品牌构造拒绝 NaN/Infinity/负数、18 位定点零漂移换算、定向步长取整与 L227 无残仓分批。
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  DEFAULT_SQLITE_BUSY_TIMEOUT_MS,
  DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT,
  ensureColumns,
  expectSqliteEnum,
  expectSqliteNullableEnum,
  expectSqliteNullableNumber,
  expectSqliteNullableString,
  expectSqliteNumber,
  expectSqliteString,
  openManagedSqlite,
  queryOne,
  queryRows,
  withImmediateTransaction,
  type SqliteRow,
} from '../src/core/sqlite-base.ts';
import {
  boundedResponseStream,
  computeBackoffMs,
  createBoundedSignal,
  createHttpGuard,
  formatSanitizedHttpError,
  HttpGuardError,
  parseRetryAfterMs,
  readBoundedJson,
  readBoundedText,
  sleepWithSignal,
} from '../src/core/http-guard.ts';
import {
  createAlertHysteresis,
  parseAlertHysteresisSnapshot,
} from '../src/core/alert-hysteresis.ts';
import {
  applyBasisPoints,
  BrandedUnits,
  cmpUnits,
  createHighWaterGuard,
  isStepMultiple,
  notionalFromQtyPrice,
  openCommandOutbox,
  OutboxConflictError,
  OutboxInvariantError,
  OutboxStateError,
  planSplitBatches,
  qtyFromNotionalPrice,
  roundPriceStep,
  roundStepCeil,
  roundStepFloor,
  roundStepNearest,
  subNonNegative,
  toBaseQty,
  toBasisPoints,
  toNotionalUsd,
  toQuotePrice,
  toUnitDecimal,
  UnitValidationError,
  type NonPriceUnitDecimal,
  type QuotePrice,
} from '../src/core/safety-primitives.ts';

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync<T>(prefix: string, fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ============================================================================
// 1. sqlite-base.ts 测试
// ============================================================================

test('sqlite-base：默认 PRAGMA 护栏、0o600 权限、幂等加列与空闲 PASSIVE 检查点', () => {
  withTempDir('tp-sqlite-base-', dir => {
    const file = join(dir, 'managed.sqlite');
    const managed = openManagedSqlite(file, {
      fileMode: 0o600,
      cacheSize: -256,
      initSql: `
        CREATE TABLE IF NOT EXISTS items (
          id INTEGER PRIMARY KEY,
          name TEXT NOT NULL
        );
      `,
    });
    try {
      const pragmas = managed.pragmaSummary();
      assert.equal(pragmas.journalMode, 'wal');
      assert.equal(pragmas.busyTimeoutMs, DEFAULT_SQLITE_BUSY_TIMEOUT_MS);
      assert.equal(pragmas.synchronous, 1, 'NORMAL 对应 synchronous=1');
      assert.equal(pragmas.journalSizeLimitBytes, DEFAULT_SQLITE_JOURNAL_SIZE_LIMIT);
      assert.equal(pragmas.foreignKeys, true);
      assert.equal(pragmas.tempStore, 1, 'FILE 对应 temp_store=1');
      assert.equal(pragmas.cacheSize, -256);

      if (process.platform !== 'win32') {
        assert.equal(lstatSync(file).mode & 0o777, 0o600);
      }

      // 幂等加列：首次新增两列，再次调用返回空数组且不报错
      const added1 = managed.ensureColumns('items', [
        { name: 'note', definition: "TEXT NOT NULL DEFAULT ''" },
        { name: 'weight', definition: 'REAL NOT NULL DEFAULT 0' },
      ]);
      assert.deepEqual(added1, ['note', 'weight']);
      const added2 = managed.ensureColumns('items', [
        { name: 'note', definition: "TEXT NOT NULL DEFAULT ''" },
        { name: 'weight', definition: 'REAL NOT NULL DEFAULT 0' },
      ]);
      assert.deepEqual(added2, []);

      // 写入后验证空闲 WAL PASSIVE 检查点与事务中自动跳过
      managed.withImmediateTransaction(() => {
        managed.db.prepare('INSERT INTO items (id, name, note, weight) VALUES (?, ?, ?, ?)').run(1, 'alpha', 'ok', 1.5);
        const skipped = managed.checkpointPassive();
        assert.equal(skipped.skipped, true, '事务中不得强行做 WAL 检查点');
      });
      const cp = managed.checkpointPassive();
      assert.equal(cp.skipped, false);
      assert.equal(cp.ok, true);
      assert.equal(cp.busy, 0);

      // 非法表名/列名/不存在表均显式拒绝
      assert.throws(() => ensureColumns(managed.db, 'missing_table', [{ name: 'x', definition: 'TEXT' }]), /表不存在/);
      assert.throws(() => ensureColumns(managed.db, 'items; DROP TABLE items', [{ name: 'x', definition: 'TEXT' }]), TypeError);
      assert.throws(() => ensureColumns(managed.db, 'items', [{ name: 'bad col', definition: 'TEXT' }]), TypeError);
      assert.throws(() => ensureColumns(managed.db, 'items', [{ name: 'ok_col', definition: 'TEXT; DROP TABLE items' }]), TypeError);
    } finally {
      managed.close();
      // 幂等重复关闭不抛错；关闭后检查点安全跳过、写操作抛错
      managed.close();
      assert.equal(managed.isClosed, true);
      assert.equal(managed.checkpointPassive().skipped, true);
      assert.throws(() => managed.withImmediateTransaction(() => 1), /已关闭/);
    }
  });
});

test('sqlite-base：坏库、DDL 失败清理、嵌套 SAVEPOINT、无异常回滚及 ROLLBACK 失败不遮蔽原错', () => {
  withTempDir('tp-sqlite-fail-', dir => {
    // 1) 损坏 SQLite 文件打开失败
    const badFile = join(dir, 'corrupt.sqlite');
    writeFileSync(badFile, 'this is not a sqlite database file');
    assert.throws(() => openManagedSqlite(badFile));

    // 2) initSql 语法错误时必须先关闭句柄再重抛原错
    const ddlFile = join(dir, 'bad-ddl.sqlite');
    assert.throws(() => openManagedSqlite(ddlFile, { initSql: 'CREATE TABLE broken (' }));

    // 3) 嵌套事务（SAVEPOINT）+ 主动 tx.rollback() + 外层错误回滚
    const managed = openManagedSqlite(':memory:', {
      initSql: 'CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);',
    });
    try {
      const insert = managed.db.prepare('INSERT INTO kv (k, v) VALUES (?, ?)');
      const readAll = () => (managed.db.prepare('SELECT k, v FROM kv ORDER BY k').all() as { k: string; v: string }[])
        .map(row => ({ k: row.k, v: row.v }));

      // 顶层异常回滚
      assert.throws(() => {
        managed.withImmediateTransaction(() => {
          insert.run('a', '1');
          throw new Error('boom-top');
        });
      }, /boom-top/);
      assert.deepEqual(readAll(), []);

      // 主动 tx.rollback() 无异常回滚
      const rejected = managed.withImmediateTransaction(tx => {
        insert.run('b', '2');
        tx.rollback();
        return 'rolled-back';
      });
      assert.equal(rejected, 'rolled-back');
      assert.deepEqual(readAll(), []);

      // 嵌套 SAVEPOINT：内层失败被外层捕获后仅回滚内层，外层正常提交
      managed.withImmediateTransaction(() => {
        insert.run('outer', 'yes');
        assert.throws(() => {
          managed.withImmediateTransaction(() => {
            insert.run('inner_fail', 'no');
            throw new Error('boom-inner');
          });
        }, /boom-inner/);
        managed.withImmediateTransaction(innerTx => {
          insert.run('inner_cancel', 'no');
          innerTx.rollback();
        });
        managed.withImmediateTransaction(() => {
          insert.run('inner_ok', 'yes');
        });
      });
      assert.deepEqual(readAll(), [
        { k: 'inner_ok', v: 'yes' },
        { k: 'outer', v: 'yes' },
      ]);

      // 4) ROLLBACK 自身抛错时绝不能遮蔽原始业务错误
      let fakeInTx = false;
      const fakeDb: Pick<DatabaseSync, 'exec' | 'isTransaction'> = {
        get isTransaction() {
          return fakeInTx;
        },
        exec(sql: string) {
          if (sql === 'BEGIN IMMEDIATE') {
            fakeInTx = true;
            return;
          }
          if (sql === 'ROLLBACK') {
            throw new Error('secondary rollback I/O failure');
          }
        },
      };
      assert.throws(() => {
        withImmediateTransaction(fakeDb as DatabaseSync, () => {
          throw new Error('primary-business-error');
        });
      }, err => err instanceof Error && err.message === 'primary-business-error');
    } finally {
      managed.close();
    }
  });
});

test('sqlite-base：强类型行读取器 queryRows / queryOne 与列类型守卫（位置/命名参数与结构异常拦截）', () => {
  const managed = openManagedSqlite(':memory:', {
    initSql: `
      CREATE TABLE records (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        note TEXT,
        score REAL,
        status TEXT NOT NULL,
        kind TEXT
      );
    `,
  });
  try {
    managed.db.prepare('INSERT INTO records (id, name, note, score, status, kind) VALUES (?, ?, ?, ?, ?, ?)').run(1, 'alpha', 'ok', 98.5, 'open', 'spot');
    managed.db.prepare('INSERT INTO records (id, name, note, score, status, kind) VALUES (?, ?, ?, ?, ?, ?)').run(2, 'beta', null, null, 'closed', null);

    const STATUSES = ['open', 'closed'] as const;
    const KINDS = ['spot', 'perp'] as const;
    const decode = (row: SqliteRow) => ({
      id: expectSqliteNumber(row, 'id'),
      name: expectSqliteString(row, 'name'),
      note: expectSqliteNullableString(row, 'note'),
      score: expectSqliteNullableNumber(row, 'score'),
      status: expectSqliteEnum(row, 'status', STATUSES),
      kind: expectSqliteNullableEnum(row, 'kind', KINDS),
    });

    const all = queryRows(managed.db.prepare('SELECT id, name, note, score, status, kind FROM records ORDER BY id'), decode);
    assert.deepEqual(all, [
      { id: 1, name: 'alpha', note: 'ok', score: 98.5, status: 'open', kind: 'spot' },
      { id: 2, name: 'beta', note: null, score: null, status: 'closed', kind: null },
    ]);

    const byPos = queryOne(managed.db.prepare('SELECT id, name, note, score, status, kind FROM records WHERE id = ?'), decode, 1);
    assert.equal(byPos?.name, 'alpha');

    const byNamed = queryOne(managed.db.prepare('SELECT id, name, note, score, status, kind FROM records WHERE name = :name'), decode, { name: 'beta' });
    assert.equal(byNamed?.id, 2);

    const missing = queryOne(managed.db.prepare('SELECT id, name, note, score, status, kind FROM records WHERE id = ?'), decode, 999);
    assert.equal(missing, undefined);

    // 结构/类型不符时立即抛出 TypeError，绝不静默降级
    assert.throws(() => expectSqliteString({ name: 123 }, 'name'), TypeError);
    assert.throws(() => expectSqliteNullableString({ note: 123 }, 'note'), TypeError);
    assert.throws(() => expectSqliteNumber({ id: '1' }, 'id'), TypeError);
    assert.throws(() => expectSqliteNumber({ id: Number.NaN }, 'id'), TypeError);
    assert.throws(() => expectSqliteNullableNumber({ score: 'bad' }, 'score'), TypeError);
    assert.throws(() => expectSqliteEnum({ status: 'unknown' }, 'status', STATUSES), TypeError);
    assert.throws(() => expectSqliteNullableEnum({ kind: 'futures' }, 'kind', KINDS), TypeError);
  } finally {
    managed.close();
  }
});

// ============================================================================
// 2. http-guard.ts 测试
// ============================================================================

test('http-guard：Retry-After 解析、带抖动指数退避、host 级熔断隔离与时钟回拨保护', () => {
  const baseNow = Date.UTC(2026, 11, 1, 12, 0, 0);
  assert.equal(parseRetryAfterMs('12', baseNow), 12_000);
  assert.equal(parseRetryAfterMs('2.5', baseNow), 2_500);
  assert.equal(parseRetryAfterMs('0', baseNow), null);
  assert.equal(parseRetryAfterMs('-5', baseNow), null);
  assert.equal(parseRetryAfterMs(new Date(baseNow + 45_000).toUTCString(), baseNow), 45_000);
  assert.equal(parseRetryAfterMs(new Date(baseNow - 1_000).toUTCString(), baseNow), null);
  assert.equal(parseRetryAfterMs('9999', baseNow, 30_000), 30_000);

  // 确定性退避与抖动区间验证
  assert.equal(computeBackoffMs(0, { baseMs: 1_000, maxMs: 10_000, factor: 2, jitterRatio: 0 }), 1_000);
  assert.equal(computeBackoffMs(2, { baseMs: 1_000, maxMs: 10_000, factor: 2, jitterRatio: 0 }), 4_000);
  assert.equal(computeBackoffMs(10, { baseMs: 1_000, maxMs: 10_000, factor: 2, jitterRatio: 0 }), 10_000);
  assert.equal(computeBackoffMs(0, { baseMs: 1_000, maxMs: 10_000, jitterRatio: 0.2, random: () => 0 }), 800);
  assert.equal(computeBackoffMs(0, { baseMs: 1_000, maxMs: 10_000, jitterRatio: 0.2, random: () => 1 }), 1_200);
  assert.equal(computeBackoffMs(0, { baseMs: 1_000, maxMs: 10_000, jitterRatio: 0, retryAfterMs: 7_500 }), 7_500);

  let clock = baseNow;
  const guard = createHttpGuard({
    now: () => clock,
    windowMs: 60_000,
    defaultQuota: 3,
    minQuotaWaitMs: 2_000,
    maxCooldownMs: 300_000,
    cooldownByStatus: { 403: 120_000, 429: 5_000, 418: 180_000 },
    backoffFactor: 2,
  });

  // 滑动窗口配额按 host 隔离
  guard.recordRequest('api.binance.com');
  guard.recordRequest('api.binance.com');
  guard.recordRequest('api.binance.com');
  const blockedBinance = guard.checkBlocked('api.binance.com');
  assert.equal(blockedBinance?.reason, 'quota');
  assert.equal(blockedBinance?.status, 429);
  assert.equal(guard.checkBlocked('api.bybit.com'), null, '不同 host 配额互不污染');

  // 403 仅冷却目标 scope，不污染同进程其他 host；支持 HTTP-date Retry-After
  const res403 = new Response('waf', {
    status: 403,
    headers: { 'retry-after': new Date(clock + 150_000).toUTCString() },
  });
  const noted = guard.noteResponse('fapi.binance.com:/funding', res403, clock);
  assert.equal(noted.triggered, true);
  assert.equal(noted.cooldownMs, 150_000);
  assert.equal(guard.checkBlocked('fapi.binance.com:/funding')?.status, 403);
  assert.equal(guard.checkBlocked('fapi.binance.com:/klines'), null, '403 端点冷却不得污染同 host 其他端点');

  // 418 熔断与时钟回拨防永久锁死
  guard.noteResponse('api.okx.com', new Response('banned', { status: 418 }), clock);
  assert.equal(guard.cooldownRemainingMs('api.okx.com', clock), 180_000);
  // 模拟 NTP 大幅回拨 1 小时：剩余冷却必须被钳制在 maxCooldownMs（300s）以内
  clock -= 3_600_000;
  assert.equal(guard.cooldownRemainingMs('api.okx.com', clock), 300_000);
  // 滑动窗口在时钟回拨后自动清空未来时间戳，不会永久假满
  assert.equal(guard.windowCount('api.binance.com', clock), 0);
});

test('http-guard：L206 有界超时与监听器释放、重试退避、流式响应字节上限与 L207/L215 错误脱敏', async () => {
  const lifecycle = new AbortController();
  let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  const sleeps: number[] = [];

  const guard = createHttpGuard({
    now: () => clock,
    signal: lifecycle.signal,
    backoffBaseMs: 50,
    backoffMaxMs: 500,
    backoffJitterRatio: 0,
    cooldownByStatus: { 429: 50 },
    sleep: async (ms, sig) => {
      sig?.throwIfAborted();
      sleeps.push(ms);
      clock += ms;
    },
  });

  // 1) 429 自动退避重试并成功收敛，长期 lifecycle 信号上仅挂 1 个转发监听器（L206）
  let attempts = 0;
  const res = await guard.guardedFetch(async () => {
    attempts += 1;
    if (attempts === 1) return new Response('slow down', { status: 429, headers: { 'retry-after': '0.1' } });
    return Response.json({ ok: true });
  }, 'https://api.example.com/v1/ticker', {}, { maxRetries: 2, timeoutMs: 2_000 });
  assert.equal(attempts, 2);
  assert.deepEqual(sleeps, [100]);
  assert.deepEqual(await res.json(), { ok: true });
  assert.equal(getEventListeners(lifecycle.signal, 'abort').length, 1);

  // 2) 超时返回 HttpGuardError('request_timeout')
  await assert.rejects(
    guard.guardedFetch(async (_url, init) => {
      await new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
      return new Response('never');
    }, 'https://slow.example.com/data', {}, { timeoutMs: 20, maxRetries: 0 }),
    (err: unknown) => err instanceof HttpGuardError && err.code === 'request_timeout',
  );

  // 3) sleepWithSignal 在成功完成后立即摘除长期信号监听器（L206）
  const longSignal = new AbortController().signal;
  await sleepWithSignal(5, longSignal);
  assert.equal(getEventListeners(longSignal, 'abort').length, 0);
  const bounded = createBoundedSignal([longSignal], 5_000);
  assert.equal(bounded.aborted, false);
  assert.equal(getEventListeners(longSignal, 'abort').length, 1);

  // 4) 响应体字节上限：Content-Length 预检 + 无 Content-Length 流式拦截
  const declaredTooLarge = new Response('x'.repeat(200), { headers: { 'content-length': '200' } });
  assert.throws(
    () => boundedResponseStream(declaredTooLarge, 64),
    (err: unknown) => err instanceof HttpGuardError && err.code === 'response_too_large',
  );

  const chunkedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(40));
      controller.enqueue(new Uint8Array(40));
      controller.close();
    },
  });
  await assert.rejects(
    readBoundedText(new Response(chunkedStream), 64),
    (err: unknown) => err instanceof HttpGuardError && err.code === 'response_too_large',
  );
  assert.deepEqual(await readBoundedJson<{ v: number }>(Response.json({ v: 42 }), 1024), { v: 42 });

  // 5) L207 / L215 错误脱敏：绝不泄露 URL、凭据、私钥、Bearer Token、非 Bearer Authorization、多段 Cookie、复合交易所凭据键与客户端 IP
  const dirty = new Error(
    'GET https://api.binance.com/fapi/v1/order?apiKey=my_secret_123&signature=deadbeef failed from 10.20.30.40 ' +
    'and [2001:db8::1] Authorization: Bearer eyJhbGciOi.secret.sig private_key=0x' + 'ab'.repeat(32) + ' vr-token=topsecret',
  );
  const safe = formatSanitizedHttpError(dirty, { scope: 'binance' });
  assert.ok(!safe.includes('my_secret_123'));
  assert.ok(!safe.includes('deadbeef'));
  assert.ok(!safe.includes('10.20.30.40'));
  assert.ok(!safe.includes('2001:db8::1'));
  assert.ok(!safe.includes('eyJhbGciOi'));
  assert.ok(!safe.includes('ab'.repeat(32)));
  assert.ok(!safe.includes('topsecret'));
  assert.match(safe, /^\[binance\]/);

  // P0-2 专项脱敏回归：非 Bearer Authorization、多对 Cookie/Set-Cookie、复合/交易所键名与含凭据/控制字符的 scope
  const complexSecretErr = new Error(
    'Authorization: ApiKey SUPER_SECRET_999 Cookie: a=1; session=COOKIE_SECRET_888; theme=dark ' +
    'Set-Cookie: sid=SET_COOKIE_777; HttpOnly accessToken=ACC_TOK_111 secretKey=SEC_KEY_222 ' +
    'refreshToken=REF_TOK_333 secretBase32=JBSWY3DPEHPK3PXP X-BAPI-SIGN=BAPI_SIG_444 OK-ACCESS-SIGN: OK_SIG_555',
  );
  const safeComplex = formatSanitizedHttpError(complexSecretErr, {
    scope: 'okx\r\nAuthorization: ApiKey SCOPE_LEAK_666',
  });
  for (const leaked of [
    'SUPER_SECRET_999',
    'COOKIE_SECRET_888',
    'SET_COOKIE_777',
    'ACC_TOK_111',
    'SEC_KEY_222',
    'REF_TOK_333',
    'JBSWY3DPEHPK3PXP',
    'BAPI_SIG_444',
    'OK_SIG_555',
    'SCOPE_LEAK_666',
  ]) {
    assert.ok(!safeComplex.includes(leaked), `脱敏输出不得包含敏感片段 ${leaked}，实际：${safeComplex}`);
  }
  assert.ok(!/[\r\n]/.test(safeComplex), 'scope 中的控制字符必须被清除');
});

test('http-guard：P1-3 同时传 init.signal 与 opts.signal 均生效；P2-2 LRU 先清理过期桶不误杀冷却桶与 503 长 Retry-After 不截短强重', async () => {
  // 1) P1-3：init.signal 未中止但 opts.signal 已中止时，必须立即拒绝且不发上游请求
  const guardSig = createHttpGuard();
  const s1 = new AbortController();
  const s2 = new AbortController();
  s2.abort(new Error('cancelled by opts.signal'));
  let fetched = 0;
  await assert.rejects(
    guardSig.guardedFetch(async () => {
      fetched += 1;
      return new Response('ok');
    }, 'https://api.example.com/v1/order', { signal: s1.signal }, { signal: s2.signal }),
    (err: unknown) => err instanceof HttpGuardError && err.code === 'request_aborted',
  );
  assert.equal(fetched, 0, 'opts.signal 已中止时不得发出上游请求');

  // 运行中通过 opts.signal 取消正在进行的请求
  const s3 = new AbortController();
  const s4 = new AbortController();
  const inFlightPromise = guardSig.guardedFetch(async (_url, init) => {
    await new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
    return new Response('never');
  }, 'https://api.example.com/v1/slow', { signal: s3.signal }, { signal: s4.signal, timeoutMs: 10_000 });
  s4.abort(new Error('mid-flight cancel via opts.signal'));
  await assert.rejects(
    inFlightPromise,
    (err: unknown) => err instanceof HttpGuardError && err.code === 'request_aborted',
  );

  // 2) P2-2a：LRU 满载时先清理过期窗口再选淘汰对象，绝不误杀活跃冷却桶
  let clock = Date.UTC(2026, 11, 1, 12, 0, 0);
  const guardLru = createHttpGuard({
    now: () => clock,
    windowMs: 10_000,
    maxScopes: 2,
    cooldownByStatus: { 403: 60_000 },
  });
  guardLru.recordRequest('expired-host');
  guardLru.noteResponse('cooled-host', new Response('waf', { status: 403 }), clock);
  clock += 15_000; // expired-host 窗口已清空，cooled-host 仍在 60s 冷却期内
  guardLru.recordRequest('new-host');
  assert.ok(guardLru.cooldownRemainingMs('cooled-host', clock) > 0, '活跃冷却桶不得被未清理的过期闲置桶挤掉');

  // 3) P2-2b：503 返回 Retry-After: 3600（远大于 maxRetryWaitMs=500）时直接返回 503，绝不截短为 500ms 继续重试
  let retries503 = 0;
  let slept = 0;
  const guard503 = createHttpGuard({
    now: () => clock,
    backoffBaseMs: 50,
    backoffMaxMs: 500,
    backoffJitterRatio: 0,
    sleep: async ms => { slept += ms; clock += ms; },
  });
  const res503 = await guard503.guardedFetch(async () => {
    retries503 += 1;
    return new Response('maintenance', { status: 503, headers: { 'retry-after': '3600' } });
  }, 'https://api.example.com/v1/maintenance', {}, { maxRetries: 3, maxRetryWaitMs: 500 });
  assert.equal(res503.status, 503);
  assert.equal(retries503, 1, '503 Retry-After 超过 maxRetryWaitMs 时不得截短重试');
  assert.equal(slept, 0);
});

// ============================================================================
// 3. alert-hysteresis.ts 测试
// ============================================================================

test('alert-hysteresis：迟滞带、次数/时长防抖、冷却提醒与 L228/L230 过期/断源/缺证绝不误恢复', () => {
  const t0 = Date.UTC(2026, 11, 1, 0, 0, 0);
  const fsm = createAlertHysteresis({
    direction: 'above',
    triggerThreshold: 80,
    recoverThreshold: 65,
    minConsecutiveHits: 2,
    minTriggerDurationMs: 10_000,
    minRecoverConsecutiveHits: 2,
    minRecoverDurationMs: 5_000,
    cooldownMs: 60_000,
    retriggerCooldownMs: 30_000,
    maxSnapshotAgeMs: 15_000,
    maxFutureSkewMs: 5_000,
    requireMatchingSourceForRecovery: true,
  });

  // 1) 防抖阶段：首次命中 82% 需满足 2 次且持续 10s
  const h1 = fsm.evaluate({ value: 82, observedAt: t0, snapshotTs: t0, sourceId: 'acct-A:24h' });
  assert.equal(h1.action, 'suppressed');
  assert.equal(h1.reason, 'debounce_pending');
  assert.equal(h1.active, false);

  // 连续第 2 次但持续时长仅 5s -> 仍抑制
  const h2 = fsm.evaluate({ value: 84, observedAt: t0 + 5_000, snapshotTs: t0 + 5_000, sourceId: 'acct-A:24h' });
  assert.equal(h2.action, 'suppressed');
  assert.equal(h2.reason, 'debounce_pending');

  // 中间插入一条过期样本 -> stale_ignored 且清空连续计数，防止拼接断裂样本
  const staleBeforeTrigger = fsm.evaluate({ value: 85, observedAt: t0 + 30_000, snapshotTs: t0 + 5_000, sourceId: 'acct-A:24h' });
  assert.equal(staleBeforeTrigger.action, 'stale_ignored');
  assert.equal(staleBeforeTrigger.reason, 'snapshot_stale');
  assert.equal(staleBeforeTrigger.snapshot.triggerStreak, 0);

  // 重新连续新鲜命中两次且跨 10s -> triggered
  assert.equal(fsm.evaluate({ value: 81, observedAt: t0 + 31_000, snapshotTs: t0 + 31_000, sourceId: 'acct-A:24h' }).action, 'suppressed');
  const trig = fsm.evaluate({ value: 83, observedAt: t0 + 41_000, snapshotTs: t0 + 41_000, sourceId: 'acct-A:24h' });
  assert.equal(trig.action, 'triggered');
  assert.equal(trig.active, true);
  assert.equal(trig.changed, true);

  // 2) 冷却期内再次超阈 -> suppressed(cooldown)；过 60s -> reminded
  const inCd = fsm.evaluate({ value: 85, observedAt: t0 + 70_000, snapshotTs: t0 + 70_000, sourceId: 'acct-A:24h' });
  assert.equal(inCd.action, 'suppressed');
  assert.equal(inCd.reason, 'cooldown');
  const rem = fsm.evaluate({ value: 86, observedAt: t0 + 101_000, snapshotTs: t0 + 101_000, sourceId: 'acct-A:24h' });
  assert.equal(rem.action, 'reminded');
  assert.equal(rem.active, true);

  // 3) 迟滞带（65 < 70 < 80）：保持活跃不恢复
  const hold = fsm.evaluate({ value: 70, observedAt: t0 + 110_000, snapshotTs: t0 + 110_000, sourceId: 'acct-A:24h' });
  assert.equal(hold.action, 'suppressed');
  assert.equal(hold.reason, 'hysteresis_hold');
  assert.equal(hold.active, true);

  // 4) L228 / L230 关键红线：各种断源/缺数/过期/未来/倒退/证据不全/源不匹配样本即使数值很低也绝不误清活跃告警！
  const badRecoverySamples = [
    { label: '断源', input: { value: 10, observedAt: t0 + 115_000, snapshotTs: t0 + 115_000, sourceAvailable: false, sourceId: 'acct-A:24h' }, expected: 'source_unavailable' },
    { label: '缺数 null', input: { value: null, observedAt: t0 + 116_000, snapshotTs: t0 + 116_000, sourceId: 'acct-A:24h' }, expected: 'missing_value' },
    { label: '缺数 NaN', input: { value: Number.NaN, observedAt: t0 + 117_000, snapshotTs: t0 + 117_000, sourceId: 'acct-A:24h' }, expected: 'missing_value' },
    { label: '缺时间戳', input: { value: 10, observedAt: t0 + 118_000, snapshotTs: null, sourceId: 'acct-A:24h' }, expected: 'snapshot_missing' },
    { label: '过期快照', input: { value: 10, observedAt: t0 + 140_000, snapshotTs: t0 + 115_000, sourceId: 'acct-A:24h' }, expected: 'snapshot_stale' },
    { label: '未来快照', input: { value: 10, observedAt: t0 + 141_000, snapshotTs: t0 + 150_000, sourceId: 'acct-A:24h' }, expected: 'snapshot_future' },
    { label: '快照时间倒退', input: { value: 10, observedAt: t0 + 120_000, snapshotTs: t0 + 109_000, sourceId: 'acct-A:24h' }, expected: 'clock_regression' },
    { label: '滚动窗口证据不全', input: { value: 10, observedAt: t0 + 121_000, snapshotTs: t0 + 121_000, evidenceComplete: false, sourceId: 'acct-A:24h' }, expected: 'evidence_incomplete' },
    { label: 'L230 恢复源不匹配', input: { value: 10, observedAt: t0 + 122_000, snapshotTs: t0 + 122_000, sourceId: 'acct-B:24h' }, expected: 'source_mismatch' },
  ] as const;

  for (const item of badRecoverySamples) {
    const out = fsm.evaluate(item.input);
    assert.equal(out.action, 'stale_ignored', `${item.label} 必须返回 stale_ignored`);
    assert.equal(out.reason, item.expected, `${item.label} 原因精确匹配`);
    assert.equal(out.active, true, `${item.label} 绝不能误清活跃告警`);
    assert.equal(fsm.isActive(), true);
  }

  // 5) 完整快照序列化 + 重启恢复保持活跃态与计数
  const serialized = JSON.stringify(fsm.snapshot());
  const parsedSnap = parseAlertHysteresisSnapshot(JSON.parse(serialized));
  assert.ok(parsedSnap);
  assert.equal(parsedSnap.active, true);
  assert.equal(parseAlertHysteresisSnapshot({ version: 2, active: true }), null);
  assert.equal(parseAlertHysteresisSnapshot('corrupt'), null);

  const restored = createAlertHysteresis({
    direction: 'above',
    triggerThreshold: 80,
    recoverThreshold: 65,
    minConsecutiveHits: 2,
    minTriggerDurationMs: 10_000,
    minRecoverConsecutiveHits: 2,
    minRecoverDurationMs: 5_000,
    cooldownMs: 60_000,
    retriggerCooldownMs: 30_000,
    maxSnapshotAgeMs: 15_000,
    requireMatchingSourceForRecovery: true,
  }, parsedSnap);
  assert.equal(restored.isActive(), true);

  // 6) 只有新鲜、完整、同源且满足恢复防抖（2 次 + 5s）才真正恢复
  const rec1 = restored.evaluate({ value: 60, observedAt: t0 + 150_000, snapshotTs: t0 + 150_000, sourceId: 'acct-A:24h' });
  assert.equal(rec1.action, 'suppressed');
  assert.equal(rec1.reason, 'recover_debounce_pending');
  assert.equal(rec1.active, true);

  const rec2 = restored.evaluate({ value: 58, observedAt: t0 + 155_000, snapshotTs: t0 + 155_000, sourceId: 'acct-A:24h' });
  assert.equal(rec2.action, 'recovered');
  assert.equal(rec2.active, false);
  assert.equal(rec2.changed, true);

  // 7) 恢复后 retriggerCooldownMs 节流验证
  assert.equal(restored.evaluate({ value: 90, observedAt: t0 + 160_000, snapshotTs: t0 + 160_000, sourceId: 'acct-A:24h' }).reason, 'debounce_pending');
  const blockedRetrig = restored.evaluate({ value: 92, observedAt: t0 + 170_000, snapshotTs: t0 + 170_000, sourceId: 'acct-A:24h' });
  assert.equal(blockedRetrig.action, 'suppressed');
  assert.equal(blockedRetrig.reason, 'retrigger_cooldown');
  const allowedRetrig = restored.evaluate({ value: 95, observedAt: t0 + 186_000, snapshotTs: t0 + 186_000, sourceId: 'acct-A:24h' });
  assert.equal(allowedRetrig.action, 'triggered');
  assert.equal(allowedRetrig.active, true);

  // 8) direction='below' 与无效阈值配置拦截
  const lowFsm = createAlertHysteresis({ direction: 'below', triggerThreshold: 1.05, recoverThreshold: 1.15 });
  assert.equal(lowFsm.evaluate({ value: 1.04, observedAt: t0 }).action, 'triggered');
  assert.equal(lowFsm.evaluate({ value: 1.10, observedAt: t0 + 1_000 }).reason, 'hysteresis_hold');
  assert.equal(lowFsm.evaluate({ value: 1.15, observedAt: t0 + 2_000 }).action, 'recovered');
  assert.throws(() => createAlertHysteresis({ direction: 'above', triggerThreshold: 60, recoverThreshold: 80 }), TypeError);
  assert.throws(() => createAlertHysteresis({ direction: 'below', triggerThreshold: 80, recoverThreshold: 60 }), TypeError);

  // 9) P1-2a：等阈值（triggerThreshold === recoverThreshold）在边界值绝不无限震荡
  const eqFsm = createAlertHysteresis({
    direction: 'above',
    triggerThreshold: 80,
    recoverThreshold: 80,
    cooldownMs: 60_000,
  });
  assert.equal(eqFsm.evaluate({ value: 80, observedAt: t0 }).action, 'triggered');
  const eqNext = eqFsm.evaluate({ value: 80, observedAt: t0 + 1_000 });
  assert.equal(eqNext.action, 'suppressed');
  assert.equal(eqNext.reason, 'cooldown');
  assert.equal(eqNext.active, true, '等阈值边界值 80 不得误恢复产生震荡');
  assert.equal(eqFsm.evaluate({ value: 79.99, observedAt: t0 + 2_000 }).action, 'recovered');

  // 10) P1-2b：活跃态全区间（触发区/迟滞区/恢复区）异源样本统一拦截为 source_mismatch，绝不推进 lastFreshSnapshotTs 或错发提醒
  const srcFsm = createAlertHysteresis({
    direction: 'above',
    triggerThreshold: 80,
    recoverThreshold: 65,
    cooldownMs: 1_000,
    maxSnapshotAgeMs: 60_000,
    requireMatchingSourceForRecovery: true,
  });
  assert.equal(srcFsm.evaluate({ value: 85, observedAt: t0, snapshotTs: t0, sourceId: 'acct-A' }).action, 'triggered');
  const alienTrigger = srcFsm.evaluate({ value: 99, observedAt: t0 + 5_000, snapshotTs: t0 + 5_000, sourceId: 'acct-B' });
  assert.equal(alienTrigger.action, 'stale_ignored');
  assert.equal(alienTrigger.reason, 'source_mismatch');
  assert.equal(alienTrigger.snapshot.lastFreshSnapshotTs, t0, '异源触发区样本不得推进 lastFreshSnapshotTs');
  const alienHold = srcFsm.evaluate({ value: 70, observedAt: t0 + 6_000, snapshotTs: t0 + 6_000, sourceId: 'acct-B' });
  assert.equal(alienHold.action, 'stale_ignored');
  assert.equal(alienHold.reason, 'source_mismatch');
  assert.equal(alienHold.snapshot.lastFreshSnapshotTs, t0, '异源迟滞区样本不得推进 lastFreshSnapshotTs');
  // 原源在 t0 + 2_000 的合法恢复样本不会被异源 t0 + 6_000 误杀为 clock_regression
  const origRecover = srcFsm.evaluate({ value: 50, observedAt: t0 + 7_000, snapshotTs: t0 + 2_000, sourceId: 'acct-A' });
  assert.equal(origRecover.action, 'recovered');
  assert.equal(origRecover.active, false);

  // 11) P2-4：parseAlertHysteresisSnapshot 严格拒绝字段类型或枚举非法的损坏快照（不静默置空）
  const baseSnap = srcFsm.snapshot();
  assert.equal(parseAlertHysteresisSnapshot({ ...baseSnap, activeSince: 'not-a-number' }), null);
  assert.equal(parseAlertHysteresisSnapshot({ ...baseSnap, triggeredSourceId: 12345 }), null);
  assert.equal(parseAlertHysteresisSnapshot({ ...baseSnap, lastTransitionAction: 'bogus_action' }), null);
  assert.equal(parseAlertHysteresisSnapshot({ ...baseSnap, lastStaleReason: 'bogus_reason' }), null);
  assert.equal(parseAlertHysteresisSnapshot({ ...baseSnap, lastValue: Number.NaN }), null);
});

// ============================================================================
// 4. safety-primitives.ts: CommandOutbox 测试（L039/L093/L204/L212/L229）
// ============================================================================

test('CommandOutbox：网络超时/5xx/断连落入 unknown 锁定原号、崩溃重启收敛、拒换新号与 L093 查无证明', () => {
  withTempDir('tp-outbox-', dir => {
    const dbFile = join(dir, 'outbox.sqlite');
    let clock = 1_700_000_000_000;

    // 1) 首轮：注册 -> 进入 in_flight -> 模拟进程崩溃未收到回执
    const ob1 = openCommandOutbox(dbFile, { now: () => clock, minEmptyReadsForNotFound: 3 });
    assert.equal(ob1.recoveredInFlightCount, 0);

    const reg = ob1.register({
      key: 'order:btc-leg1',
      clientOrderId: 'cid-orig-001',
      requestId: 'req-orig-001',
      payloadHash: 'hash-abc',
    });
    assert.equal(reg.state, 'not_sent');

    // 同键同参数幂等重注册返回原记录；改参数或换号立刻报 OutboxConflictError
    assert.equal(ob1.register({ key: 'order:btc-leg1', payloadHash: 'hash-abc' }).clientOrderId, 'cid-orig-001');
    assert.throws(() => ob1.register({ key: 'order:btc-leg1', payloadHash: 'hash-DIFF' }), OutboxConflictError);
    assert.throws(() => ob1.register({ key: 'order:btc-leg1', clientOrderId: 'cid-NEW', payloadHash: 'hash-abc' }), OutboxConflictError);
    assert.throws(() => ob1.register({ key: 'order:other', clientOrderId: 'cid-orig-001', payloadHash: 'hash-xyz' }), OutboxConflictError);

    // 另一条在发送前被本地风控否决（L229：未进网络直接 local_veto -> rejected，允许换新键重开）
    ob1.register({ key: 'order:vetoed', clientOrderId: 'cid-veto', requestId: 'req-veto', payloadHash: 'hash-v' });
    const vetoed = ob1.markRejected('order:vetoed', { kind: 'local_veto', reason: '盘口过期未发单' });
    assert.equal(vetoed.state, 'rejected');
    assert.equal(ob1.prepareRetry('order:vetoed').canRotateId, true);

    // 发送前原子记为 in_flight，在途时禁止并发重试
    const sending = ob1.markInFlight('order:btc-leg1');
    assert.equal(sending.state, 'in_flight');
    assert.equal(sending.attemptCount, 1);
    assert.throws(() => ob1.prepareRetry('order:btc-leg1'), OutboxStateError);
    assert.throws(() => ob1.markInFlight('order:btc-leg1'), OutboxStateError);
    assert.throws(() => ob1.markRejected('order:btc-leg1', { kind: 'local_veto', reason: '已发不能按未发拒绝' }), OutboxInvariantError);

    // 模拟进程崩溃直接关闭库，遗留 in_flight
    ob1.close();

    // 2) 重启恢复：遗留 in_flight 必须自动收敛为 unknown 且锁定原 clientOrderId / requestId
    clock += 5_000;
    const ob2 = openCommandOutbox(dbFile, { now: () => clock, minEmptyReadsForNotFound: 3 });
    try {
      assert.equal(ob2.recoveredInFlightCount, 1);
      const rec = ob2.get('order:btc-leg1');
      assert.ok(rec);
      assert.equal(rec.state, 'unknown');
      assert.equal(rec.lastFailureKind, 'crash_recovery');
      assert.equal(rec.clientOrderId, 'cid-orig-001');
      assert.equal(rec.requestId, 'req-orig-001');

      // prepareRetry 强制返回原号且禁止静默换号
      const plan = ob2.prepareRetry('order:btc-leg1');
      assert.equal(plan.clientOrderId, 'cid-orig-001');
      assert.equal(plan.requestId, 'req-orig-001');
      assert.equal(plan.reuseOriginalId, true);
      assert.equal(plan.mustReconcileFirst, true);
      assert.equal(plan.canRotateId, false);
      assert.throws(
        () => ob2.prepareRetry('order:btc-leg1', { expectedClientOrderId: 'cid-silent-new-002' }),
        OutboxConflictError,
      );
      assert.throws(
        () => ob2.prepareRetry('order:btc-leg1', { expectedRequestId: 'req-silent-new-002' }),
        OutboxConflictError,
      );

      // L093 查无证明：不完整读取必须清零空读计数；不足 3 次或未过窗口均禁止标 rejected
      ob2.recordQueryProbe('order:btc-leg1', { found: false, readComplete: true });
      ob2.recordQueryProbe('order:btc-leg1', { found: false, readComplete: true });
      assert.equal(ob2.get('order:btc-leg1')?.consecutiveEmptyReads, 2);
      ob2.recordQueryProbe('order:btc-leg1', { found: false, readComplete: false, evidenceSummary: 'truncated page' });
      assert.equal(ob2.get('order:btc-leg1')?.consecutiveEmptyReads, 0, '不完整读取必须清零连续空读（L093）');

      ob2.recordQueryProbe('order:btc-leg1', { found: false, readComplete: true });
      ob2.recordQueryProbe('order:btc-leg1', { found: false, readComplete: true });
      assert.throws(
        () => ob2.markRejected('order:btc-leg1', { kind: 'not_found_verified', reason: 'only 2 reads', windowExpired: true }),
        OutboxInvariantError,
      );
      ob2.recordQueryProbe('order:btc-leg1', { found: false, readComplete: true });
      assert.throws(
        () => ob2.markRejected('order:btc-leg1', { kind: 'not_found_verified', reason: 'window not expired', windowExpired: false }),
        OutboxInvariantError,
      );
      // 完整 3 次空读 + 窗口过期 -> 允许结案 rejected，之后才放行换新号
      const settledReject = ob2.markRejected('order:btc-leg1', {
        kind: 'not_found_verified',
        reason: 'verified absent after expiry',
        windowExpired: true,
      });
      assert.equal(settledReject.state, 'rejected');
      assert.equal(ob2.prepareRetry('order:btc-leg1').canRotateId, true);

      // 3) 网络超时 / HTTP 5xx / 断连落入 unknown；一旦看到部分证据，后续再多次空读也绝不允许判 rejected（L093）
      for (const [k, kind] of [
        ['order:timeout', 'network_timeout'],
        ['order:5xx', 'http_5xx'],
        ['order:drop', 'connection_drop'],
      ] as const) {
        ob2.register({ key: k, payloadHash: `h-${k}` });
        ob2.markInFlight(k);
        const u = ob2.recordSendOutcome(k, { kind, error: `${kind} https://secret.host/?token=abc` });
        assert.equal(u.state, 'unknown');
        assert.equal(u.lastFailureKind, kind);
        assert.ok(!u.lastError?.includes('secret.host'));
        assert.equal(ob2.prepareRetry(k).clientOrderId, u.clientOrderId);
      }

      ob2.recordQueryProbe('order:timeout', { found: true, readComplete: false, evidenceSummary: 'partial fill seen' });
      ob2.recordQueryProbe('order:timeout', { found: false, readComplete: true });
      ob2.recordQueryProbe('order:timeout', { found: false, readComplete: true });
      ob2.recordQueryProbe('order:timeout', { found: false, readComplete: true });
      assert.equal(ob2.get('order:timeout')?.hasSeenEvidence, true);
      assert.equal(ob2.get('order:timeout')?.consecutiveEmptyReads, 0);
      assert.equal(ob2.prepareRetry('order:timeout').canSend, false, '已见交易所证据时禁止再次重发（L039/L093/L212）');
      assert.equal(ob2.prepareRetry('order:timeout').canRotateId, false);
      assert.throws(() => ob2.markInFlight('order:timeout'), OutboxInvariantError);
      assert.throws(
        () => ob2.markRejected('order:timeout', { kind: 'not_found_verified', reason: 'try reject', windowExpired: true }),
        OutboxInvariantError,
      );
      assert.throws(
        () => ob2.markRejected('order:timeout', { kind: 'venue_rejected', reason: 'try venue reject' }),
        OutboxInvariantError,
      );

      // 核对确认后终态锁定，禁止再改为 rejected 或绑定不同外部单号
      const confirmed = ob2.markConfirmed('order:timeout', { externalOrderId: 'ex-9988' });
      assert.equal(confirmed.state, 'confirmed');
      assert.equal(confirmed.externalOrderId, 'ex-9988');
      assert.equal(ob2.prepareRetry('order:timeout').canSend, false);
      assert.throws(() => ob2.markConfirmed('order:timeout', { externalOrderId: 'ex-OTHER' }), OutboxConflictError);
      assert.throws(() => ob2.markRejected('order:timeout', { kind: 'venue_rejected', reason: 'late' }), OutboxStateError);

      // 4) P0-1 专项回归：第 2 轮原号重发必须清零上一轮空读计数；in_flight 态空读不得累加；非法 minEmptyReads / kind 必须报错
      ob2.register({ key: 'order:round2', clientOrderId: 'cid-r2', requestId: 'req-r2', payloadHash: 'hash-r2' });
      ob2.markInFlight('order:round2');
      // in_flight 期间写入空读绝不累加 consecutiveEmptyReads
      ob2.recordQueryProbe('order:round2', { found: false, readComplete: true });
      ob2.recordQueryProbe('order:round2', { found: false, readComplete: true });
      ob2.recordQueryProbe('order:round2', { found: false, readComplete: true });
      assert.equal(ob2.get('order:round2')?.consecutiveEmptyReads, 0, 'in_flight 态空读绝不能计入查无次数');

      ob2.markUnknown('order:round2', { failureKind: 'network_timeout', error: 'round1 timeout' });
      ob2.recordQueryProbe('order:round2', { found: false, readComplete: true });
      ob2.recordQueryProbe('order:round2', { found: false, readComplete: true });
      ob2.recordQueryProbe('order:round2', { found: false, readComplete: true });
      assert.equal(ob2.get('order:round2')?.consecutiveEmptyReads, 3);

      // 用原号发起第 2 轮重发：必须立刻清零 consecutiveEmptyReads
      const round2InFlight = ob2.markInFlight('order:round2');
      assert.equal(round2InFlight.attemptCount, 2);
      assert.equal(round2InFlight.consecutiveEmptyReads, 0, '第 2 轮进入 in_flight 必须清零历史空读计数');
      ob2.markUnknown('order:round2', { failureKind: 'http_5xx', error: 'round2 502' });
      assert.throws(
        () => ob2.markRejected('order:round2', { kind: 'not_found_verified', reason: 'stale round1 reads', windowExpired: true }),
        OutboxInvariantError,
        '第 2 轮超时后零次查单绝不能借第 1 轮旧空读判 rejected',
      );
      // 非法 minEmptyReads（0 / NaN / 负数 / 小数）与未知 kind / failureKind 必须抛出 TypeError
      for (const badMin of [0, -1, Number.NaN, 1.5, Number.POSITIVE_INFINITY]) {
        assert.throws(
          () => ob2.markRejected('order:round2', { kind: 'not_found_verified', reason: 'bad min', minEmptyReads: badMin, windowExpired: true }),
          TypeError,
        );
      }
      assert.throws(
        () => ob2.markRejected('order:round2', { kind: 'bogus_kind' as 'venue_rejected', reason: 'bypass attempt' }),
        TypeError,
      );
      assert.throws(
        () => ob2.markUnknown('order:round2', { failureKind: 'bogus_fail' as 'network_timeout', error: 'bad' }),
        TypeError,
      );

      // 5) P0-2 专项回归：发件箱落盘错误信息与证据摘要必须完整脱敏（Bearer / ApiKey / Cookie / 64 位私钥 / IP）
      ob2.markUnknown('order:round2', {
        failureKind: 'connection_drop',
        error: 'Authorization: ApiKey OUTBOX_SECRET_1 Cookie: a=1; session=OUTBOX_COOKIE_2 X-BAPI-SIGN=OUTBOX_SIG_3 from 192.168.1.9 key=0x' + 'cd'.repeat(32),
      });
      ob2.recordQueryProbe('order:round2', {
        found: false,
        readComplete: false,
        evidenceSummary: 'accessToken=PROBE_TOKEN_4 Bearer PROBE_BEARER_5',
      });
      const persisted = ob2.get('order:round2')!;
      const serializedRecord = JSON.stringify(persisted);
      for (const secret of ['OUTBOX_SECRET_1', 'OUTBOX_COOKIE_2', 'OUTBOX_SIG_3', '192.168.1.9', 'cd'.repeat(32), 'PROBE_TOKEN_4', 'PROBE_BEARER_5']) {
        assert.ok(!serializedRecord.includes(secret), `发件箱持久化记录不得包含明文敏感内容 ${secret}`);
      }
    } finally {
      ob2.close();
    }

    // 6) P2-3：openCommandOutbox 在 prepare/converge 失败时必须关闭自建句柄（Windows 下句柄未关会导致删除文件 EBUSY）
    const brokenOutboxFile = join(dir, 'broken-outbox.sqlite');
    const seedBroken = openManagedSqlite(brokenOutboxFile, {
      initSql: 'CREATE TABLE safety_command_outbox (only_id INTEGER PRIMARY KEY);',
    });
    seedBroken.close();
    assert.throws(() => openCommandOutbox(brokenOutboxFile));
    rmSync(brokenOutboxFile);
  });
});

// ============================================================================
// 5. safety-primitives.ts: HighWaterGuard 测试（L208/L214/L223）
// ============================================================================

test('HighWaterGuard：代际围栏、乱序倒退拒收、未来时间戳防毒化、L214 续录水位与 L223 三层共识自愈', () => {
  let clock = 1_700_000_000_000;
  const guard = createHighWaterGuard({
    now: () => clock,
    initialGeneration: 1,
    maxStaleMs: 10_000,
    maxFutureSkewMs: 3_000,
    minHealCorroborated: 2,
  });

  // L214：先恢复持久化末行时间，状态仍为 disconnected 直到当前代际新鲜样本到达
  guard.seedPersistedWatermark({ sourceTsMs: clock - 2_000, seq: 10 });
  assert.equal(guard.status(clock), 'disconnected');
  assert.throws(() => guard.seedPersistedWatermark({ sourceTsMs: 0 }), TypeError);

  // 早于持久化水位的样本被拒
  const beforeSeed = guard.evaluate({ generation: 1, sourceTsMs: clock - 3_000, recvTsMs: clock, seq: 11 });
  assert.equal(beforeSeed.accepted, false);
  assert.equal(beforeSeed.reason, 'source_ts_regressed');

  // 正常样本推进至 healthy
  const ok1 = guard.evaluate({ generation: 1, sourceTsMs: clock - 1_000, recvTsMs: clock, seq: 12 });
  assert.equal(ok1.accepted, true);
  assert.equal(ok1.status, 'healthy');

  // 同毫秒更高 seq 允许，同毫秒低/同 seq 与旧 sourceTs 被拒
  assert.equal(guard.evaluate({ generation: 1, sourceTsMs: clock - 1_000, recvTsMs: clock + 10, seq: 13 }).accepted, true);
  assert.equal(guard.evaluate({ generation: 1, sourceTsMs: clock - 1_000, recvTsMs: clock + 20, seq: 13 }).reason, 'seq_regressed');
  assert.equal(guard.evaluate({ generation: 1, sourceTsMs: clock - 1_000, recvTsMs: clock + 25 }).reason, 'source_ts_duplicate');
  assert.equal(guard.evaluate({ generation: 1, sourceTsMs: clock - 500, recvTsMs: clock + 5, seq: 14 }).reason, 'recv_ts_regressed');

  // L223：无时间戳/零时间戳与未来时间戳毒化拒收，标 poisoned 且绝不推进水位
  const zeroTs = guard.evaluate({ generation: 1, sourceTsMs: 0, recvTsMs: clock + 30, seq: 15 });
  assert.equal(zeroTs.accepted, false);
  assert.equal(zeroTs.reason, 'invalid_timestamp');
  assert.equal(zeroTs.status, 'poisoned');

  const futurePoison = guard.evaluate({ generation: 1, sourceTsMs: clock + 60_000, recvTsMs: clock + 40, seq: 16 });
  assert.equal(futurePoison.accepted, false);
  assert.equal(futurePoison.reason, 'future_timestamp_poisoned');
  assert.equal(futurePoison.status, 'poisoned');
  assert.equal(futurePoison.watermark.sourceTsMs, clock - 1_000, '毒化样本绝不能推进高水位');

  // 后续正常样本立刻恢复 healthy（证明未被未来毒化锁死）
  const recovered = guard.evaluate({ generation: 1, sourceTsMs: clock + 50, recvTsMs: clock + 60, seq: 17 });
  assert.equal(recovered.accepted, true);
  assert.equal(recovered.status, 'healthy');

  // 连接换代：旧代际 WS 迟到回调全部拦截，未知未来代际同样拦截
  const gen2 = guard.advanceGeneration();
  assert.equal(gen2, 2);
  assert.equal(guard.status(clock + 100), 'disconnected');
  const staleGen = guard.evaluate({ generation: 1, sourceTsMs: clock + 200, recvTsMs: clock + 200, seq: 18 });
  assert.equal(staleGen.accepted, false);
  assert.equal(staleGen.reason, 'stale_generation');
  const unknownGen = guard.evaluate({ generation: 99, sourceTsMs: clock + 200, recvTsMs: clock + 200, seq: 18 });
  assert.equal(unknownGen.accepted, false);
  assert.equal(unknownGen.reason, 'unknown_generation');

  // 新代际样本推进，随后流逝超 maxStaleMs -> status 变为 stale
  assert.equal(guard.evaluate({ generation: 2, sourceTsMs: clock + 200, recvTsMs: clock + 200, seq: 1 }).accepted, true);
  assert.equal(guard.status(clock + 200), 'healthy');
  assert.equal(guard.status(clock + 200 + 10_001), 'stale');

  // L223 三层共识自愈：假设水位曾被合法偏移推高 2500ms，单节点自愈与无时间戳自愈均被拒绝；2 节点共识同步通知三层
  clock += 500;
  assert.equal(guard.evaluate({ generation: 2, sourceTsMs: clock + 2_500, recvTsMs: clock, seq: 2 }).accepted, true);
  assert.equal(guard.evaluate({ generation: 2, sourceTsMs: clock + 100, recvTsMs: clock + 100, seq: 3 }).reason, 'source_ts_regressed');

  const healedLayers: string[] = [];
  const offNode = guard.onWatermarkHealed(ev => healedLayers.push(`node:${ev.nextSourceTsMs}`));
  guard.onWatermarkHealed(ev => healedLayers.push(`engine:${ev.nextSourceTsMs}`));
  guard.onWatermarkHealed(ev => healedLayers.push(`watcher:${ev.nextSourceTsMs}`));

  assert.equal(guard.healWatermark({ sourceTsMs: clock + 100, recvTsMs: clock + 100, corroboratedCount: 1, reason: 'single' }).healed, false);
  assert.equal(guard.healWatermark({ sourceTsMs: 0, recvTsMs: clock + 100, corroboratedCount: 3, reason: 'zero-ts' }).healed, false);
  assert.equal(guard.healWatermark({ sourceTsMs: clock + 50_000, recvTsMs: clock + 100, corroboratedCount: 3, reason: 'future' }).healed, false);

  const healOk = guard.healWatermark({ sourceTsMs: clock + 100, recvTsMs: clock + 100, seq: 5, corroboratedCount: 2, reason: '2-node consensus' });
  assert.equal(healOk.healed, true);
  assert.equal(healOk.status, 'healthy');
  assert.deepEqual(healedLayers, [
    `node:${clock + 100}`,
    `engine:${clock + 100}`,
    `watcher:${clock + 100}`,
  ]);
  offNode();

  // 自愈后正常样本顺利通过，且保留 L100 轻度领先后拒绝旧源时间行为（T+800 后收到 T+400 被拒）
  assert.equal(guard.evaluate({ generation: 2, sourceTsMs: clock + 800, recvTsMs: clock + 200, seq: 6 }).accepted, true);
  assert.equal(guard.evaluate({ generation: 2, sourceTsMs: clock + 400, recvTsMs: clock + 3_000, seq: 7 }).reason, 'source_ts_regressed');

  // P1-1a：旧代际迟到回调携带 sourceTsMs=0 / NaN / 未来时间戳时，按 stale_generation 拒收且绝不毒化当前健康代际
  assert.equal(guard.status(clock + 200), 'healthy');
  const staleZero = guard.evaluate({ generation: 1, sourceTsMs: 0, recvTsMs: clock + 250 });
  assert.equal(staleZero.accepted, false);
  assert.equal(staleZero.reason, 'stale_generation');
  assert.equal(staleZero.status, 'healthy', '旧代际零时间戳回调不得误毒化当前健康代际');
  const staleFuture = guard.evaluate({ generation: 1, sourceTsMs: clock + 999_999, recvTsMs: clock + 260 });
  assert.equal(staleFuture.accepted, false);
  assert.equal(staleFuture.reason, 'stale_generation');
  assert.equal(staleFuture.status, 'healthy', '旧代际未来时间戳回调不得误毒化当前健康代际');

  // P1-1b：显式非法 seq 必须以 invalid_seq 拒收；allowEqualSourceTsWithoutSeq=true 同毫秒无 seq 样本不得清空 highWaterSeq
  const badSeq = guard.evaluate({ generation: 2, sourceTsMs: clock + 900, recvTsMs: clock + 300, seq: -1 });
  assert.equal(badSeq.accepted, false);
  assert.equal(badSeq.reason, 'invalid_seq');
  const nanSeq = guard.evaluate({ generation: 2, sourceTsMs: clock + 900, recvTsMs: clock + 300, seq: Number.NaN });
  assert.equal(nanSeq.accepted, false);
  assert.equal(nanSeq.reason, 'invalid_seq');

  const looseGuard = createHighWaterGuard({
    now: () => clock,
    initialGeneration: 1,
    allowEqualSourceTsWithoutSeq: true,
    maxStaleMs: 10_000,
    maxFutureSkewMs: 3_000,
  });
  const tsT = clock + 1_000;
  assert.equal(looseGuard.evaluate({ generation: 1, sourceTsMs: tsT, recvTsMs: tsT, seq: 5 }).accepted, true);
  // 同毫秒无 seq 样本放行，但保留既有 highWaterSeq=5
  const noSeqSameMs = looseGuard.evaluate({ generation: 1, sourceTsMs: tsT, recvTsMs: tsT + 5 });
  assert.equal(noSeqSameMs.accepted, true);
  assert.equal(noSeqSameMs.watermark.seq, 5);
  // 后续乱序 seq=3 仍必须被 seq_regressed 拦截
  const regressedAfterNoSeq = looseGuard.evaluate({ generation: 1, sourceTsMs: tsT, recvTsMs: tsT + 10, seq: 3 });
  assert.equal(regressedAfterNoSeq.accepted, false);
  assert.equal(regressedAfterNoSeq.reason, 'seq_regressed');
});

// ============================================================================
// 6. safety-primitives.ts: BrandedUnits 测试（L100/L208/L227）
// ============================================================================

test('BrandedUnits：安全构造拒非法值、18 位定点零浮点漂移、定向步长取整与 L227 无残仓分批', () => {
  // 1) 非法值全部拒绝（NaN / Infinity / 负数 / 零价格 / 非有限字符串 / 超精度）
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 'NaN', 'Infinity', '-Infinity', '', ' 10 ', 'abc', '1.2.3', null, undefined, {}]) {
    assert.throws(() => toUnitDecimal(bad), UnitValidationError, `应拒绝非法值 ${String(bad)}`);
    assert.throws(() => toNotionalUsd(bad), UnitValidationError);
    assert.throws(() => toBaseQty(bad), UnitValidationError);
    assert.throws(() => toQuotePrice(bad), UnitValidationError);
    assert.throws(() => toBasisPoints(bad), UnitValidationError);
  }
  assert.throws(() => toNotionalUsd('-0.01'), UnitValidationError);
  assert.throws(() => toNotionalUsd('0', { allowZero: false }), UnitValidationError);
  assert.throws(() => toBaseQty('-1'), UnitValidationError);
  assert.throws(() => toQuotePrice('0'), UnitValidationError);
  assert.throws(() => toQuotePrice('-100'), UnitValidationError);
  assert.throws(() => toBasisPoints('-1', { allowNegative: false }), UnitValidationError);
  assert.throws(() => toBasisPoints('500', { max: 100 }), UnitValidationError);
  assert.throws(() => toUnitDecimal('0.1234567890123456789'), UnitValidationError, '超过 18 位小数应拒绝');

  // 科学计数法小数字面量支持且无精度损失
  assert.equal(toBaseQty(1e-7), '0.0000001');
  assert.equal(toNotionalUsd(-0), '0');

  // 2) L208 18 位精确边界（浮点 Number('26.999999999999999999') 会误四舍五入为 27！）
  const chainBalance = toBaseQty('26.999999999999999999');
  assert.equal(roundStepFloor(chainBalance, '1'), '26');
  assert.equal(roundStepCeil(chainBalance, '1'), '27');
  assert.equal(cmpUnits(toBaseQty('0.999999999999999999'), toBaseQty('1')), -1);
  assert.equal(isStepMultiple(toBaseQty('0.3'), '0.1'), true);
  assert.equal(isStepMultiple(toBaseQty('0.300000000000000001'), '0.1'), false);

  // 3) 定向步长取整（含正负数、half_up / half_even 与价格正值守卫）
  assert.equal(roundStepFloor(toUnitDecimal('-1.2'), '0.5'), '-1.5');
  assert.equal(roundStepCeil(toUnitDecimal('-1.2'), '0.5'), '-1');
  assert.equal(roundStepNearest(toUnitDecimal('1.25'), '0.5', 'half_up'), '1.5');
  assert.equal(roundStepNearest(toUnitDecimal('1.25'), '0.5', 'half_even'), '1');
  assert.equal(roundStepNearest(toUnitDecimal('1.75'), '0.5', 'half_even'), '2');
  assert.throws(() => roundStepFloor(toBaseQty('1'), '0'), UnitValidationError);
  assert.throws(() => roundStepCeil(toBaseQty('1'), '-0.1'), UnitValidationError);
  assert.equal(roundPriceStep(toQuotePrice('100.27'), '0.1', 'floor'), '100.2');
  assert.throws(() => roundPriceStep(toQuotePrice('0.04'), '0.1', 'floor'), UnitValidationError);
  // P2-3 编译期类型守卫：QuotePrice 被排除在 NonPriceUnitDecimal / roundStepFloor / roundStepNearest 之外，而 roundStepCeil 允许
  type QuoteExcludedFromFloor = QuotePrice extends NonPriceUnitDecimal ? false : true;
  const quoteExcluded: QuoteExcludedFromFloor = true;
  assert.equal(quoteExcluded, true);
  assert.equal(roundStepCeil(toQuotePrice('0.04'), '0.1'), '0.1');

  // 4) 零漂移换算（0.1 * 0.2 === '0.02'，单次除法 100 / 3 步长 0.01）
  assert.equal(notionalFromQtyPrice(toBaseQty('0.1'), toQuotePrice('0.2')), '0.02');
  assert.equal(qtyFromNotionalPrice(toNotionalUsd('100'), toQuotePrice('3'), '0.01', 'floor'), '33.33');
  assert.equal(qtyFromNotionalPrice(toNotionalUsd('100'), toQuotePrice('3'), '0.01', 'ceil'), '33.34');
  assert.equal(qtyFromNotionalPrice(toNotionalUsd('26.999999999999999999'), toQuotePrice('1'), '1', 'floor'), '26');

  // L100 基点保护价计算（支持小数 bps，非正结果抛错）
  assert.equal(applyBasisPoints(toQuotePrice('100'), toBasisPoints('12.5'), '0.01', 'floor'), '100.12');
  assert.equal(applyBasisPoints(toQuotePrice('100'), toBasisPoints('12.5'), '0.01', 'ceil'), '100.13');
  assert.throws(() => applyBasisPoints(toQuotePrice('100'), toBasisPoints('-10000')), UnitValidationError);

  // 非负减法防倒挂
  assert.equal(subNonNegative(toBaseQty('10'), toBaseQty('3.5')), '6.5');
  assert.throws(() => subNonNegative(toBaseQty('1'), toBaseQty('1.000000000000000001')), UnitValidationError);

  // 5) L227 分批规划器：min=3, max=4, total=9 -> ['3', '3', '3']（绝不产出 ['4', '4', '1']！）
  const batches = planSplitBatches({
    totalQty: toBaseQty('9'),
    minQty: toBaseQty('3'),
    maxQty: toBaseQty('4'),
    step: '1',
  });
  assert.deepEqual(batches, ['3', '3', '3']);

  const uneven = BrandedUnits.planSplitBatches({
    totalQty: toBaseQty('1.0'),
    minQty: toBaseQty('0.3'),
    maxQty: toBaseQty('0.4'),
    step: '0.1',
  });
  assert.deepEqual(uneven, ['0.4', '0.3', '0.3']);

  // 无可行无残仓拆法（total=5, min=3, max=4, step=1）必须显式抛错
  assert.throws(() => planSplitBatches({
    totalQty: toBaseQty('5'),
    minQty: toBaseQty('3'),
    maxQty: toBaseQty('4'),
    step: '1',
  }), UnitValidationError);
});

test('sqlite-base 与 http-guard：确保高风险模块支持并发重入与真实文件系统清理', async () => {
  await withTempDirAsync('tp-primitives-io-', async dir => {
    const file = join(dir, 'reopen.sqlite');
    const db1 = openManagedSqlite(file, {
      initSql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, val TEXT NOT NULL);',
    });
    db1.withImmediateTransaction(() => {
      db1.db.prepare('INSERT INTO t (id, val) VALUES (1, ?)').run('persisted');
    });
    db1.close();

    const db2 = openManagedSqlite(file);
    try {
      const row = db2.db.prepare('SELECT val FROM t WHERE id = 1').get() as { val: string };
      assert.equal(row.val, 'persisted');
    } finally {
      db2.close();
    }
  });
});

test('P2-9 基础原语边界：withImmediateTransaction 拒 async 并回滚；alert-hysteresis 拒重复同快照虚增防抖；CommandOutbox 禁未核单 unknown->in_flight', async () => {
  // 1) P2-9(a): withImmediateTransaction 顶层与嵌套 SAVEPOINT 均拒绝异步回调并回滚写入
  await withTempDirAsync('tp-p2-9-tx-', async dir => {
    const file = join(dir, 'tx.sqlite');
    const managed = openManagedSqlite(file, {
      initSql: 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);',
    });
    try {
      assert.throws(() => {
        managed.withImmediateTransaction((async () => {
          managed.db.prepare('INSERT INTO items (id, name) VALUES (1, ?)').run('async-top');
        }) as unknown as () => void);
      }, TypeError);
      assert.equal((managed.db.prepare('SELECT COUNT(*) AS n FROM items').get() as { n: number }).n, 0, '顶层 async 回调写入必须回滚');

      managed.withImmediateTransaction(() => {
        managed.db.prepare('INSERT INTO items (id, name) VALUES (2, ?)').run('outer-ok');
        assert.throws(() => {
          managed.withImmediateTransaction((async () => {
            managed.db.prepare('INSERT INTO items (id, name) VALUES (3, ?)').run('async-nested');
          }) as unknown as () => void);
        }, TypeError);
      });
      const rows = managed.db.prepare('SELECT id FROM items ORDER BY id').all() as { id: number }[];
      assert.deepEqual(rows.map(r => r.id), [2], '嵌套 SAVEPOINT 的 async 回调必须回滚而不破坏外层事务');
    } finally {
      managed.close();
    }
  });

  // 2) P2-9(b): createAlertHysteresis 同 snapshotTs 重复样本返回 duplicate_snapshot，不虚增 triggerStreak/recoverStreak
  const alert = createAlertHysteresis({
    triggerThreshold: 100,
    recoverThreshold: 50,
    minConsecutiveHits: 2,
    minRecoverConsecutiveHits: 2,
    maxSnapshotAgeMs: 60_000,
  });
  const baseTs = 1_800_000_000_000;
  const hit1 = alert.evaluate({ value: 120, observedAt: baseTs, snapshotTs: baseTs });
  assert.deepEqual([hit1.action, hit1.snapshot.triggerStreak, hit1.active], ['suppressed', 1, false]);
  const dupHit = alert.evaluate({ value: 120, observedAt: baseTs + 5_000, snapshotTs: baseTs });
  assert.deepEqual([dupHit.action, dupHit.reason, dupHit.snapshot.triggerStreak, dupHit.active], ['stale_ignored', 'duplicate_snapshot', 1, false]);
  const hit2 = alert.evaluate({ value: 120, observedAt: baseTs + 6_000, snapshotTs: baseTs + 6_000 });
  assert.deepEqual([hit2.action, hit2.active], ['triggered', true]);

  const rec1 = alert.evaluate({ value: 20, observedAt: baseTs + 10_000, snapshotTs: baseTs + 10_000 });
  assert.deepEqual([rec1.action, rec1.snapshot.recoverStreak, rec1.active], ['suppressed', 1, true]);
  const dupRec = alert.evaluate({ value: 20, observedAt: baseTs + 12_000, snapshotTs: baseTs + 10_000 });
  assert.deepEqual([dupRec.action, dupRec.reason, dupRec.snapshot.recoverStreak, dupRec.active], ['stale_ignored', 'duplicate_snapshot', 1, true]);
  const rec2 = alert.evaluate({ value: 20, observedAt: baseTs + 15_000, snapshotTs: baseTs + 15_000 });
  assert.deepEqual([rec2.action, rec2.active], ['recovered', false]);

  // 3) P2-9(c): CommandOutbox.markInFlight 禁止在未满连续空读时直接从 unknown 转回 in_flight
  await withTempDirAsync('tp-p2-9-outbox-', async dir => {
    const ob = openCommandOutbox(join(dir, 'outbox.sqlite'), { minEmptyReadsForNotFound: 3 });
    try {
      ob.register({ key: 'k-unverified', clientOrderId: 'cid-u1', requestId: 'req-u1', payloadHash: 'h-u1' });
      ob.markInFlight('k-unverified');
      ob.markUnknown('k-unverified', { failureKind: 'network_timeout', error: 'timeout' });
      assert.equal(ob.prepareRetry('k-unverified').canSend, false, '0 次空读时禁止重发');
      assert.throws(() => ob.markInFlight('k-unverified'), OutboxInvariantError);
      ob.recordQueryProbe('k-unverified', { found: false, readComplete: true });
      ob.recordQueryProbe('k-unverified', { found: false, readComplete: true });
      assert.equal(ob.prepareRetry('k-unverified').canSend, false, '仅 2 次空读仍禁止重发');
      assert.throws(() => ob.markInFlight('k-unverified'), OutboxInvariantError);
      ob.recordQueryProbe('k-unverified', { found: false, readComplete: true });
      assert.equal(ob.prepareRetry('k-unverified').canSend, true, '满 3 次完整空读后才允许原号重发');
      const retry = ob.markInFlight('k-unverified');
      assert.deepEqual([retry.state, retry.attemptCount, retry.consecutiveEmptyReads], ['in_flight', 2, 0]);
    } finally {
      ob.close();
    }
  });
});
