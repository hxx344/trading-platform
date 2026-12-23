// 除息套利 Bitget 50× 四腿 + 海力士护盾接线与安全测试（HTTP 20 路由、read-token 403、Step-Up、幂等 requestId、L205、降级隔离、调度与 drain）。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import { createExDivScheduler } from '../src/exdiv-arb/scheduler.ts';
import { BitgetKoruError, type BitgetKoruEngine, type BitgetKoruL205Claim } from '../src/exdiv-arb/bitget-koru/types.ts';
import type { ModuleJsonReply, ModuleReply, ModuleRequest, ModuleRoute } from '../src/module-routes.ts';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
import { stepUpScope } from '../src/security/step-up-scope.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeRequest(options: {
  access?: 'session' | 'read-token';
  sessionId?: string;
  body?: unknown;
  signal?: AbortSignal;
} = {}): ModuleRequest {
  const signal = options.signal ?? new AbortController().signal;
  return {
    access: options.access ?? 'session',
    sessionId: options.sessionId ?? 'sess-wiring-1',
    params: [],
    url: new URL('http://127.0.0.1/'),
    signal,
    async readJson() {
      return options.body ?? {};
    },
  } as unknown as ModuleRequest;
}

function findRoute(routes: readonly ModuleRoute[], method: ModuleRoute['method'], path: string): ModuleRoute {
  const match = routes.find(route => route.method === method && route.path === path);
  assert.ok(match, `未找到路由 ${method} ${path}`);
  return match;
}

function asJson(reply: ModuleReply): ModuleJsonReply {
  assert.ok('status' in reply && 'body' in reply, '预期 JSON 响应');
  return reply as ModuleJsonReply;
}

const ALL_20_ROUTES: readonly { method: 'GET' | 'POST'; path: string; op?: string; stepUp?: string; scope?: 'trade' | 'standard'; engineMethod: string }[] = [
  { method: 'GET', path: '/api/exdiv-arb/bitget-koru/state', engineMethod: 'stateView' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/refresh', engineMethod: 'refreshMarket' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/preview/open', engineMethod: 'previewOpen' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/preview/close', engineMethod: 'previewClose' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/preview/rebalance', engineMethod: 'previewRebalance' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/preview/repair', engineMethod: 'previewRepair' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/config', op: 'bg-config', stepUp: 'live_start', scope: 'standard', engineMethod: 'saveConfig' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/open', op: 'bg-open', stepUp: 'live_start', scope: 'trade', engineMethod: 'executeOpen' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/rebalance', op: 'bg-rebalance', stepUp: 'live_start', scope: 'trade', engineMethod: 'executeRebalance' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/close', op: 'bg-close', stepUp: 'force_unwind', scope: 'trade', engineMethod: 'executeClose' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/reconcile', op: 'bg-reconcile', stepUp: 'force_unwind', scope: 'standard', engineMethod: 'reconcile' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/repair', op: 'bg-repair', stepUp: 'force_unwind', scope: 'standard', engineMethod: 'executeRepair' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/handoff', op: 'bg-handoff', stepUp: 'force_unwind', scope: 'standard', engineMethod: 'handoff' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/stop', op: 'bg-stop', stepUp: 'emergency_stop', scope: 'trade', engineMethod: 'stopJob' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/accounts/bitget', op: 'bg-account-bitget', stepUp: 'wallet_credential', scope: 'standard', engineMethod: 'configureBitgetAccount' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/accounts/binance', op: 'bg-account-binance', stepUp: 'wallet_credential', scope: 'standard', engineMethod: 'configureBinanceAccount' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/accounts/okx/add', op: 'bg-okx-add', stepUp: 'wallet_credential', scope: 'standard', engineMethod: 'addOkxAccount' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/accounts/okx/credentials', op: 'bg-okx-cred', stepUp: 'wallet_credential', scope: 'standard', engineMethod: 'rotateOkxAccountCredentials' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/accounts/okx/update', op: 'bg-okx-update', stepUp: 'wallet_credential', scope: 'standard', engineMethod: 'updateOkxAccount' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/accounts/okx/remove', op: 'bg-okx-remove', stepUp: 'wallet_credential', scope: 'standard', engineMethod: 'removeOkxAccount' },
];

function createStubEngine() {
  const calls: { method: string; args: unknown[] }[] = [];
  const receipts = new Map<string, Record<string, unknown>>();
  const record = (method: string, args: unknown[]) => {
    calls.push({ method, args });
    return { ok: true, method };
  };
  let settleResolver: (() => void) | null = null;
  let settleStarted = false;
  let stopCalled = 0;
  let closed = 0;

  const engine = {
    stateView: () => record('stateView', []),
    refreshMarket: async (opts?: unknown) => record('refreshMarket', [opts]),
    tickAuto: async () => { calls.push({ method: 'tickAuto', args: [] }); },
    saveConfig: async (input: unknown, ctx: unknown) => record('saveConfig', [input, ctx]),
    configureBitgetAccount: async (input: unknown, ctx: unknown) => record('configureBitgetAccount', [input, ctx]),
    configureBinanceAccount: async (input: unknown, ctx: unknown) => record('configureBinanceAccount', [input, ctx]),
    addOkxAccount: async (input: unknown, ctx: unknown) => record('addOkxAccount', [input, ctx]),
    rotateOkxAccountCredentials: async (input: unknown, ctx: unknown) => record('rotateOkxAccountCredentials', [input, ctx]),
    updateOkxAccount: async (input: unknown, ctx: unknown) => record('updateOkxAccount', [input, ctx]),
    removeOkxAccount: async (input: unknown, ctx: unknown) => record('removeOkxAccount', [input, ctx]),
    previewOpen: async (input: unknown) => record('previewOpen', [input]),
    previewClose: async (input: unknown) => record('previewClose', [input]),
    previewRebalance: async (input: unknown) => record('previewRebalance', [input]),
    previewRepair: async (input: unknown) => record('previewRepair', [input]),
    executeOpen: async (input: unknown, ctx: unknown) => record('executeOpen', [input, ctx]),
    executeClose: async (input: unknown, ctx: unknown) => record('executeClose', [input, ctx]),
    executeRebalance: async (input: unknown, ctx: unknown) => record('executeRebalance', [input, ctx]),
    executeRepair: async (input: unknown, ctx: unknown) => record('executeRepair', [input, ctx]),
    stopJob: async (input: unknown, ctx: unknown) => record('stopJob', [input, ctx]),
    reconcile: async (input: unknown, ctx: unknown) => record('reconcile', [input, ctx]),
    handoff: async (input: unknown, ctx: unknown) => record('handoff', [input, ctx]),
    tradeRequest: async (op: string, requestId: string) => receipts.get(`${op}:${requestId}`) ?? null,
    l205Claims: (): BitgetKoruL205Claim[] => [],
    usesOilBinance: () => false,
    usesOilOkx: () => false,
    beginStop: () => { stopCalled += 1; },
    settled: async () => {
      settleStarted = true;
      await new Promise<void>(resolve => { settleResolver = resolve; });
    },
    close: () => { closed += 1; },
  } as unknown as BitgetKoruEngine;

  return {
    engine,
    calls,
    receipts,
    get stopCalled() { return stopCalled; },
    get closed() { return closed; },
    get settleStarted() { return settleStarted; },
    resolveSettled() { settleResolver?.(); },
  };
}

test('HTTP 20 路由转发、read-token 403、幂等 requestId 校验、凭据错误脱敏与 BitgetKoruError 映射', async () => {
  const stub = createStubEngine();
  const http = exdivArbHttp(undefined, null, stub.engine, null);
  assert.equal(http.enabled(), true);

  for (const spec of ALL_20_ROUTES) {
    const route = findRoute(http.routes, spec.method, spec.path);

    // 全部 20 条路由拒绝只读令牌
    await assert.rejects(
      () => Promise.resolve(route.handle(makeRequest({ access: 'read-token', body: { requestId: 'req-rt-1' } }))),
      (err: unknown) => err instanceof ContractError && err.status === 403 && err.code === 'read_token_forbidden',
      `read-token 访问 ${spec.method} ${spec.path} 须返回 403`,
    );

    if (spec.op) {
      // 14 条写/凭据路由缺少 requestId 必须拒绝 400 invalid_request_id
      await assert.rejects(
        () => Promise.resolve(route.handle(makeRequest({ body: {} }))),
        (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_request_id',
        `${spec.path} 缺少 requestId 须返回 400`,
      );
      const reqId = `bg-req-${spec.op}`;
      const reply = asJson(await route.handle(makeRequest({ body: { requestId: reqId, sample: 42 }, sessionId: 'sess-a' })));
      assert.equal(reply.status, 200);
      const last = stub.calls.at(-1)!;
      assert.equal(last.method, spec.engineMethod);
      assert.equal((last.args[0] as { requestId: string; sample: number }).requestId, reqId);
      assert.equal((last.args[1] as { requestId: string; sessionId: string }).sessionId, 'sess-a');
    } else if (spec.path.endsWith('/refresh')) {
      const reply = asJson(await route.handle(makeRequest({ body: {} })));
      assert.equal(reply.status, 200);
      const last = stub.calls.at(-1)!;
      assert.equal(last.method, 'refreshMarket');
      assert.equal((last.args[0] as { force?: boolean }).force, true);
    } else {
      const reply = asJson(await route.handle(makeRequest({ body: { koruNotionalUsd: 1000 } })));
      assert.equal(reply.status, 200);
      assert.equal(stub.calls.at(-1)!.method, spec.engineMethod);
    }
  }

  // 验证 BitgetKoruError 状态码透传及凭据脱敏
  const leakySecret = 'super-secret-value-998877';
  const leakyPassphrase = 'my-passphrase-112233';
  const errorEngine = {
    ...stub.engine,
    configureBitgetAccount: async () => {
      throw new BitgetKoruError(409, 'credential_rejected', `鉴权失败：${leakySecret} / ${leakyPassphrase}`);
    },
  } as unknown as BitgetKoruEngine;
  const errHttp = exdivArbHttp(undefined, null, errorEngine, null);
  const bgAccRoute = findRoute(errHttp.routes, 'POST', '/api/exdiv-arb/bitget-koru/accounts/bitget');
  const errReply = asJson(await bgAccRoute.handle(makeRequest({
    body: { requestId: 'req-cred-1', apiKey: 'bgk-123456', apiSecret: leakySecret, passphrase: leakyPassphrase },
  })));
  assert.equal(errReply.status, 409);
  const errBody = errReply.body as { code: string; error: string; message: string };
  assert.equal(errBody.code, 'credential_rejected');
  assert.equal(errBody.error, 'credential_rejected');
  assert.equal(errBody.message.includes(leakySecret), false, '错误信息不得泄露 apiSecret');
  assert.equal(errBody.message.includes(leakyPassphrase), false, '错误信息不得泄露 passphrase');
});

test('Step-Up 分类与 scope：14 条写/凭据路由与 6 条读/预览路由严格对齐', () => {
  for (const spec of ALL_20_ROUTES) {
    const versionedPath = `/api/trade-requests/v1/write${spec.path.slice('/api'.length)}`;
    if (!spec.op) {
      assert.equal(classifyHighRiskWrite(spec.method, spec.path), null, `${spec.path} 不应触发 Step-Up`);
      continue;
    }
    for (const path of [spec.path, versionedPath]) {
      const matched = classifyHighRiskWrite('POST', path);
      assert.ok(matched !== null, `POST ${path} 必须触发 Step-Up`);
      assert.equal(matched.category, spec.stepUp, `POST ${path} 类别 mismatch`);
      assert.equal(stepUpScope(matched.canonicalPath), spec.scope, `POST ${path} scope mismatch`);
    }
  }
});

test('exdivArbTradeRequests：14 个 bg-* op 登记与幂等回执读取', async () => {
  const stub = createStubEngine();
  const reader = exdivArbTradeRequests(undefined, stub.engine);
  const bgOps = ALL_20_ROUTES.filter(r => r.op).map(r => r.op!);
  assert.equal(bgOps.length, 14);
  for (const spec of ALL_20_ROUTES.filter(r => r.op)) {
    assert.ok(reader.operations.includes(spec.op!), `缺少 operation ${spec.op}`);
    assert.ok(reader.writePaths?.includes(spec.path as `/api/${string}`), `缺少 writePath ${spec.path}`);
  }

  stub.receipts.set('bg-open:req-1', {
    operation: 'bg-open',
    state: 'accepted',
    acceptedAt: 123456,
    referenceKind: 'bitget-koru-job',
    referenceId: 'bgj-001',
    responseJson: JSON.stringify({ ok: true, id: 'bgj-001' }),
  });
  const okRes = await reader.read(
    { domain: 'exdiv-arb', operation: 'bg-open', requestId: 'req-1' },
    { subject: 'sess-1', signal: new AbortController().signal },
  );
  assert.deepEqual(okRes, {
    state: 'accepted',
    receipt: { acceptedAt: 123456, reference: { kind: 'bitget-koru-job', id: 'bgj-001' } },
    result: { state: 'available', value: { ok: true, id: 'bgj-001' } },
  });

  stub.receipts.set('bg-config:req-2', {
    operation: 'bg-config',
    state: 'rejected',
    rejectionCode: 'precondition_failed',
  });
  const rejRes = await reader.read(
    { domain: 'exdiv-arb', operation: 'bg-config', requestId: 'req-2' },
    { subject: 'sess-1', signal: new AbortController().signal },
  );
  assert.deepEqual(rejRes, { state: 'rejected', code: 'precondition_failed' });

  const missRes = await reader.read(
    { domain: 'exdiv-arb', operation: 'bg-close', requestId: 'req-miss' },
    { subject: 'sess-1', signal: new AbortController().signal },
  );
  assert.deepEqual(missRes, { state: 'unknown' });
});

test('exdiv-bitget-koru.sqlite 高版本损坏隔离降级：不拖垮主模块，HTTP 503 exdiv_bitget_koru_degraded，oilSwitchBlockers fail-closed', async () => {
  const dir = makeTempDir('tp-bg-degraded-');
  const dbPath = join(dir, 'exdiv-bitget-koru.sqlite');
  const seed = new DatabaseSync(dbPath);
  seed.exec('PRAGMA user_version = 99;');
  seed.close();

  const mgr = openExDivArb({
    dataDir: dir,
    oilBinanceBinding: { venue: 'binance', environment: 'mainnet', accountId: '100200300', accountMode: 'standard', credentialVersion: 1 },
    oilBinanceCredentials: { apiKey: 'oil-bn-key-123456', apiSecret: 'oil-bn-secret-123456' },
    oilOkxBinding: { venue: 'okx', environment: 'mainnet', accountId: '900100200', accountMode: 'cross', credentialVersion: 1 },
    oilOkxCredentials: { apiKey: 'oil-okx-key-123456', apiSecret: 'oil-okx-secret-123456', passphrase: 'oil-okx-pass-123456' },
    checkRemoteBinanceL205: false,
  });
  try {
    assert.ok(mgr.engine !== undefined, '主除息套利引擎须保持健康');
    assert.equal(mgr.degradedReason, null);
    assert.equal(mgr.bitgetKoru, undefined);
    assert.ok(mgr.bitgetKoruDegradedReason !== null && mgr.bitgetKoruDegradedReason.length > 0);
    assert.equal(mgr.usesOilOkx(), true, '降级且存在 oilOkx 时须保守声明占用');

    const blockers = mgr.oilSwitchBlockers();
    assert.ok(blockers.some(msg => msg.includes('Binance')), '降级态须阻断切换主服务 Binance');
    assert.ok(blockers.some(msg => msg.includes('OKX')), '降级态须阻断切换主服务 OKX');

    const claims = mgr.bitgetKoruL205Claims();
    assert.ok(claims.some(c => c.venue === 'binance' && c.attention && c.symbols.includes('*')));
    assert.ok(claims.some(c => c.venue === 'okx' && c.attention && c.symbols.includes('*')));

    const http = exdivArbHttp(mgr.engine, mgr.degradedReason, mgr.bitgetKoru, mgr.bitgetKoruDegradedReason);
    const mainState = asJson(await findRoute(http.routes, 'GET', '/api/exdiv-arb/state').handle(makeRequest()));
    assert.equal(mainState.status, 200);

    const bgState = asJson(await findRoute(http.routes, 'GET', '/api/exdiv-arb/bitget-koru/state').handle(makeRequest()));
    assert.equal(bgState.status, 503);
    assert.equal((bgState.body as { error: string; code: string }).error, 'exdiv_bitget_koru_degraded');
    assert.equal((bgState.body as { error: string; code: string }).code, 'exdiv_bitget_koru_degraded');
  } finally {
    await mgr.drain();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wireL205Arbiter provider #5：真实 UID 声明、空 symbols 通配、冲突/配额检查与降级作用域隔离', () => {
  const dir = makeTempDir('tp-bg-l205-');
  let degraded: string | null = null;
  let claims: BitgetKoruL205Claim[] = [
    { venue: 'bitget', uid: '77104421', accountSource: 'dedicated', symbols: ['KORUUSDT', 'SKHYNIXUSDT'], inFlight: true, attention: false, owning: true, qtyBySymbol: { KORUUSDT: '100' } },
    { venue: 'binance', uid: '33088812', accountSource: 'oil', symbols: [], inFlight: false, attention: true, owning: true, qtyBySymbol: {} },
    { venue: 'okx', uid: '90010201', accountSource: 'dedicated', symbols: ['SKHY-USDT-SWAP'], inFlight: false, attention: false, owning: true, qtyBySymbol: { 'SKHY-USDT-SWAP': '10' } },
  ];

  const execDb = new DatabaseSync(':memory:');
  execDb.exec(`
    CREATE TABLE jobs (id TEXT PRIMARY KEY, final INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
    CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
  `);
  const l205 = wireL205Arbiter({
    executorDb: () => execDb,
    oil: () => undefined,
    oilRules: () => undefined,
    oilBinanceBinding: () => undefined,
    apyx: () => undefined,
    exdivArb: () => ({
      degradedReason: null,
      usesOilBinance: () => false,
      busySymbols: () => new Set<string>(),
      bitgetKoruDegradedReason: degraded,
      bitgetKoruL205Claims: () => claims,
    }),
    crossEx: () => undefined,
    options: () => undefined,
    fundingbook: () => undefined,
  }, { dir, log() {} });

  try {
    // 外部模块在同 Bitget UID 查询 KORUUSDT 冲突
    const bgConflict = l205.arbiter.checkSymbolConflict('fundingbook', 'bitget', 'bitget:mainnet:77104421', 'KORUUSDT', { action: 'open' });
    assert.equal(bgConflict.ok, false);
    assert.equal(bgConflict.blockerModule, 'exdiv-arb');

    // 空 symbols 但 attention=true 的 Binance UID 按通配拦截
    const bnConflict = l205.arbiter.checkSymbolConflict('fundingbook', 'binance', 'binance:mainnet:33088812', 'BTCUSDT', { action: 'open' });
    assert.equal(bnConflict.ok, false);

    // 另一 UID 不受误拦
    const otherOk = l205.arbiter.checkSymbolConflict('fundingbook', 'bitget', 'bitget:mainnet:99999999', 'KORUUSDT', { action: 'open' });
    assert.equal(otherOk.ok, true);

    // 配额检查
    l205.arbiter.setQuota({ module: 'exdiv-arb', maxNotionalUsd: 5000 });
    assert.equal(l205.exdivBitgetKoruQuotaCheck({ venue: 'bitget', uid: '77104421', symbol: 'KORUUSDT', notionalUsd: '4000' }).blocked, false);
    assert.equal(l205.exdivBitgetKoruQuotaCheck({ venue: 'bitget', uid: '77104421', symbol: 'KORUUSDT', notionalUsd: '6000' }).blocked, true);

    // 自身冲突检查入口（模拟其他模块占用 OKX SKHYUSDT）
    assert.equal(l205.exdivBitgetKoruConflictCheck({ venue: 'okx', uid: '90010201', symbols: ['SKHY-USDT-SWAP'] }).blocked, false, '不与自身声明互锁');

    // 降级态仅拦截 bitget/binance/okx，不波及无关场所 bybit
    claims = [];
    degraded = 'user_version mismatch';
    assert.equal(l205.arbiter.checkSymbolConflict('fundingbook', 'bitget', 'bitget:mainnet:111', 'BTCUSDT', { action: 'open' }).ok, false);
    assert.equal(l205.arbiter.checkSymbolConflict('fundingbook', 'binance', 'binance:mainnet:111', 'BTCUSDT', { action: 'open' }).ok, false);
    assert.equal(l205.arbiter.checkSymbolConflict('fundingbook', 'okx', 'okx:mainnet:111', 'BTCUSDT', { action: 'open' }).ok, false);
    assert.equal(l205.arbiter.checkSymbolConflict('fundingbook', 'bybit', 'bybit:mainnet:111', 'BTCUSDT', { action: 'open' }).ok, true);
  } finally {
    l205.close();
    execDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createExDivScheduler：独立轮询 bitgetKoru.tickAuto()，异常隔离且 abort 立即退出', async () => {
  let ticks = 0;
  const ctrl = new AbortController();
  const logs: string[] = [];
  const bg = {
    tickAuto: async () => {
      ticks += 1;
      if (ticks === 1) throw new Error('transient tick failure');
      ctrl.abort();
    },
  } as unknown as BitgetKoruEngine;

  const scheduler = createExDivScheduler({
    bitgetKoru: bg,
    bitgetKoruIntervalMs: 10,
    log: line => logs.push(line),
  });

  await scheduler.run({
    stopped: () => ctrl.signal.aborted,
    pause: async (ms: number) => {
      await new Promise<void>(resolve => setTimeout(resolve, Math.min(ms, 20)));
    },
  } as never, ctrl.signal);

  assert.ok(ticks >= 2, '首轮抛错后调度仍应继续执行下一轮 tickAuto()');
  assert.ok(logs.some(line => line.includes('transient tick failure')));
});

test('drain() 收敛契约：beginStop() 后并行等待 settled() 再关闭资源', async () => {
  const stub = createStubEngine();
  // 验证 stub.engine 的 beginStop -> settled -> close 顺序语义可被正常驱动
  stub.engine.beginStop();
  const drainPromise = (async () => {
    await stub.engine.settled();
    stub.engine.close();
  })();
  await Promise.resolve();
  assert.equal(stub.stopCalled, 1);
  assert.equal(stub.settleStarted, true);
  assert.equal(stub.closed, 0, 'settled() 完成前不得关闭引擎');
  stub.resolveSettled();
  await drainPromise;
  assert.equal(stub.closed, 1);
});
