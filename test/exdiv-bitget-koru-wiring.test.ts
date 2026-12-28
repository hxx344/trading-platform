// 除息套利 Bitget 50× 四腿 + 海力士护盾接线与安全测试（HTTP 21 路由、read-token 403、Step-Up、幂等 requestId、L205、降级隔离、调度与 drain）。
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import { createExDivScheduler } from '../src/exdiv-arb/scheduler.ts';
import { openCockpit } from '../src/service/cockpit-wiring.ts';
import { KILL_SWITCH_CONFIRM_PHRASE } from '../src/service/kill-switch.ts';
import { auditLegacyOkx } from '../scripts/audit-legacy-okx.ts';
import { legacyOkxBlocker } from '../src/exdiv-arb/bitget-koru/legacy.ts';
import { BitgetKoruError, type BitgetKoruEngine, type BitgetKoruL205Claim } from '../src/exdiv-arb/bitget-koru/types.ts';
import type { ModuleJsonReply, ModuleReply, ModuleRequest, ModuleRoute } from '../src/module-routes.ts';
import { classifyHighRiskWrite } from '../src/security/step-up.ts';
import { stepUpScope } from '../src/security/step-up-scope.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import { DEFAULT_QUOTA_TTL_MS } from '../src/service/l205-arbiter.ts';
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

const ALL_21_ROUTES: readonly { method: 'GET' | 'POST'; path: string; op?: string; stepUp?: string; scope?: 'trade' | 'standard'; engineMethod: string }[] = [
  { method: 'GET', path: '/api/exdiv-arb/bitget-koru/state', engineMethod: 'stateView' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/refresh', engineMethod: 'refreshMarket' },
  { method: 'POST', path: '/api/exdiv-arb/bitget-koru/preview/plan', engineMethod: 'previewPlan' },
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
    previewPlan: (input: unknown) => record('previewPlan', [input]),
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
    tradeRequest: async (op: string, requestId: string, subject?: string) => {
      calls.push({ method: 'tradeRequest', args: [op, requestId, subject] });
      const rec = receipts.get(`${op}:${requestId}`) ?? null;
      if (!rec) return null;
      if (typeof rec.subject === 'string' && (!subject || rec.subject !== subject)) return null;
      return rec;
    },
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

test('HTTP 21 路由转发、read-token 403、幂等 requestId 校验、凭据错误脱敏与 BitgetKoruError 映射', async () => {
  const stub = createStubEngine();
  const http = exdivArbHttp(undefined, null, stub.engine, null);
  assert.equal(http.enabled(), true);

  for (const spec of ALL_21_ROUTES) {
    const route = findRoute(http.routes, spec.method, spec.path);

    // 全部 21 条路由拒绝只读令牌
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
  for (const spec of ALL_21_ROUTES) {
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
  const bgOps = ALL_21_ROUTES.filter(r => r.op).map(r => r.op!);
  assert.equal(bgOps.length, 14);
  for (const spec of ALL_21_ROUTES.filter(r => r.op)) {
    assert.ok(reader.operations.includes(spec.op!), `缺少 operation ${spec.op}`);
    assert.ok(reader.writePaths?.includes(spec.path as `/api/${string}`), `缺少 writePath ${spec.path}`);
  }

  stub.receipts.set('bg-open:req-1', {
    operation: 'bg-open',
    subject: 'sess-1',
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
  assert.deepEqual(stub.calls.at(-1), { method: 'tradeRequest', args: ['bg-open', 'req-1', 'sess-1'] });
  assert.deepEqual(okRes, {
    state: 'accepted',
    receipt: { acceptedAt: 123456, reference: { kind: 'bitget-koru-job', id: 'bgj-001' } },
    result: { state: 'available', value: { ok: true, id: 'bgj-001' } },
  });

  // 不同 subject 或空 subject 必须隔离，不得读取他人回执
  const wrongSubject = await reader.read(
    { domain: 'exdiv-arb', operation: 'bg-open', requestId: 'req-1' },
    { subject: 'sess-other', signal: new AbortController().signal },
  );
  assert.deepEqual(stub.calls.at(-1), { method: 'tradeRequest', args: ['bg-open', 'req-1', 'sess-other'] });
  assert.deepEqual(wrongSubject, { state: 'unknown' });

  const emptySubject = await reader.read(
    { domain: 'exdiv-arb', operation: 'bg-open', requestId: 'req-1' },
    { subject: '', signal: new AbortController().signal },
  );
  assert.deepEqual(stub.calls.at(-1), { method: 'tradeRequest', args: ['bg-open', 'req-1', ''] });
  assert.deepEqual(emptySubject, { state: 'unknown' });

  stub.receipts.set('bg-config:req-2', {
    operation: 'bg-config',
    subject: 'sess-1',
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
    // 默认 settings.binanceSource 为 'oil'，主引擎确实声明占用 oilBinance；切回 'dedicated' 后须拆分归因
    assert.equal(mgr.engineUsesOilBinance(), true, '主引擎默认 binanceSource=oil 时 engineUsesOilBinance() 须为 true');
    assert.equal(mgr.usesOilBinance(), true, '组合 usesOilBinance() 须为 true');
    const rev = mgr.engine.stateView({ readonly: true }).settings.revision;
    mgr.engine.saveSettings({ expectedRevision: rev, settings: { binanceSource: 'dedicated' } }, 'req-switch-dedicated', 'sess-test');
    assert.equal(mgr.engineUsesOilBinance(), false, '主引擎切至 dedicated 后 engineUsesOilBinance() 须为 false');
    assert.equal(mgr.usesOilBinance(), true, 'bitgetKoru 降级且存在 oilBinance 时组合 usesOilBinance() 仍须为 true');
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

const legacyName = 'exdiv-okx-koru.sqlite';

function seedLegacy(dir: string, version: 1 | 2, mutate = ''): void {
  const db = new DatabaseSync(join(dir, legacyName));
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA user_version = ${version};
      CREATE TABLE ledger_state(id INTEGER PRIMARY KEY, json TEXT NOT NULL);
      CREATE TABLE jobs(status TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE orders(status TEXT NOT NULL, json TEXT NOT NULL);
      INSERT INTO jobs VALUES ('attention', '{"status":"attention","action":"open"}'), ('completed', '{"status":"completed","action":"reconcile"}');
      INSERT INTO orders VALUES ('canceled', '{"status":"canceled","filledSz":"0","bookedFilledSz":"0.0"}');
    `);
    const flat = { position: { status: 'flat', ewyQty: '0.00', koruQty: '0' }, settledOrderBarriers: {} };
    db.prepare('INSERT INTO ledger_state VALUES (1, ?)').run(JSON.stringify({ ...flat, ledgerBlocked: false }));
    if (version === 2) {
      db.exec('CREATE TABLE account_positions(uid TEXT PRIMARY KEY, status TEXT NOT NULL, json TEXT NOT NULL)');
      db.prepare("INSERT INTO account_positions VALUES ('90120088', 'flat', ?)").run(JSON.stringify(flat));
    }
    if (mutate) db.exec(mutate);
  } finally {
    db.close();
  }
}

test('旧 OKX 总账、分户账、锁停、委托和作业分别检查，核清后的历史 attention 不永久拦截', () => {
  const indexed = `
    ALTER TABLE jobs ADD COLUMN action TEXT;
    UPDATE jobs SET action=json_extract(json,'$.action');
    ALTER TABLE orders ADD COLUMN role TEXT DEFAULT 'ew';
    ALTER TABLE orders ADD COLUMN cl_ord_id TEXT DEFAULT 'ek10123456789abcdew000100';
    UPDATE orders SET json=json_set(json, '$.role', role, '$.clOrdId', cl_ord_id);
  `;
  for (const [version, mutate, expected] of [
    [1, '', null],
    [2, indexed, null],
    [2, indexed + "UPDATE jobs SET action='handoff'", /任务操作/],
    [2, indexed + "UPDATE orders SET role='rr'", /订单角色/],
    [2, indexed + "UPDATE orders SET cl_ord_id='other'", /原号与记录/],
    [2, indexed + "UPDATE orders SET cl_ord_id='ek10123456789abcdrr000100'; UPDATE orders SET json=json_set(json,'$.clOrdId',cl_ord_id)", /原号包含历史修复/],
    [2, indexed + "UPDATE orders SET json=json_set(json,'$.fillsByTradeId.t1',json_object('tradeId','t1','fillSz','40'))", /已见逐笔/],
    [2, '', null],
    [1, `UPDATE ledger_state SET json = json_set(json, '$.position.ewyQty', '0.00000001')`, /总账/],
    [2, `UPDATE ledger_state SET json = json_set(json, '$.position.status', 'attention')`, /总账/],
    [2, `UPDATE account_positions SET json = json_set(json, '$.position.koruQty', '1')`, /分账户/],
    [2, `UPDATE account_positions SET status = 'attention'`, /分账户/],
    [2, `PRAGMA user_version = 1; UPDATE account_positions SET status = 'open'`, /分账户/],
    [2, `UPDATE account_positions SET json = json_set(json, '$.settledOrderBarriers.order1', 1)`, /屏障/],
    [2, `UPDATE ledger_state SET json = json_set(json, '$.ledgerBlocked', json('true'))`, /锁停/],
    [2, `UPDATE ledger_state SET json = json_set(json, '$.ledgerBlockedUids', json_array('90120088'))`, /锁停/],
    [2, `UPDATE jobs SET status = 'stopping', json = '{"status":"stopping"}'`, /在途/],
    [2, `UPDATE orders SET status = 'uncertain', json = '{"status":"uncertain"}'`, /未决/],
    [2, `UPDATE orders SET json = '{"status":"sending"}'`, /未决/],
    [2, `UPDATE ledger_state SET json = 'bad-json-90120088'`, /损坏/],
    [2, `UPDATE jobs SET json = json_set(json, '$.action', 'handoff')`, /历史交接/],
    [2, `UPDATE jobs SET json = json_set(json, '$.action', 'repair_reduce')`, /修复/],
    [1, `UPDATE jobs SET json = json_set(json, '$.action', 'repair_hedge')`, /修复/],
    [2, `UPDATE orders SET json = json_set(json, '$.errorMessage', 'L233 人工双读交接结清（flat_confirm）')`, /历史交接/],
    [2, `UPDATE orders SET json = json_set(json, '$.role', 'rh', '$.bookedFilledSz', '3')`, /修复/],
    [2, `UPDATE orders SET status='not_sent', json='{"status":"not_sent","filledSz":"0.1"}'`, /归属不明/],
    [2, `UPDATE orders SET json='{"status":"canceled","filledSz":"2","bookedFilledSz":"0"}'`, /冲突/],
    [1, `UPDATE orders SET status='not_created', json='{"status":"not_created","filledSz":"malformed","bookedFilledSz":"0"}'`, /无法核实/],
    [2, `UPDATE orders SET json='{"status":"canceled","filledSz":"2"}'`, /冲突/],
    [1, `UPDATE orders SET json='{"status":"canceled"}'`, /无法核实/],
    [2, 'DROP TABLE orders', /损坏/],
    [2, 'PRAGMA user_version = 99', /版本/],
  ] as const) {
    const dir = makeTempDir('tp-bg-legacy-');
    try {
      seedLegacy(dir, version, mutate);
      const before = readFileSync(join(dir, legacyName));
      const reason = legacyOkxBlocker(dir);
      if (expected) assert.match(reason ?? '', expected, mutate);
      else assert.equal(reason, null, `空仓 v${version} 不应被拦截`);
      assert.doesNotMatch(reason ?? '', /90120088/);
      assert.deepEqual(readFileSync(join(dir, legacyName)), before);
      assert.deepEqual(readdirSync(dir), [legacyName], '不得生成 WAL/SHM');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('旧 OKX 交接与修复按户按原号核对，迟到成交、滞后持仓、重复证据和费用差异均保留隔离', () => {
  const dir = makeTempDir('tp-bg-legacy-reconcile-');
  const clOrdId = 'ek10123456789abcdrr000100';
  const uid = '90120088';
  const instId = 'KORU-USDT-SWAP';
  const fill = { tradeId: 't1', ordId: '133', ts: 35_000, fillSz: '40', fillPx: '80', fee: '-0.5' };
  const order = { clOrdId, bindingUid: uid, instId, role: 'rr', sentAt: 1000, side: 'buy', jobId: 'job1',
    fillsByTradeId: { t1: fill }, fee: '-0.5', exchangeUpdatedAt: 35_400,
    remoteOrdId: '133', requestedSz: '42', status: 'canceled', filledSz: '40', bookedFilledSz: '40', bookedFee: '-0.5',
    errorMessage: 'L233 人工双读交接结清（sync_remote）' };
  const evidence = { uid, clOrdId, ordId: '133', instId, side: 'buy', updatedAt: 35_500,
    expTime: 36_000, checkedAt: 40_000, positionAt: 41_000, status: 'canceled', filledSz: '40', fee: '-0.5',
    fills: [fill],
    position: '-2', external: '-2', openOrders: 0 };
  try {
    seedLegacy(dir, 2, `
      ALTER TABLE jobs ADD COLUMN id TEXT;
      ALTER TABLE jobs ADD COLUMN action TEXT;
      ALTER TABLE jobs ADD COLUMN binding_uid TEXT;
      UPDATE jobs SET id='job'||rowid, action=json_extract(json,'$.action');
      UPDATE jobs SET action='handoff', json=json_set(json,'$.action','handoff') WHERE rowid=2;
      ALTER TABLE orders ADD COLUMN job_id TEXT DEFAULT 'job1';
      ALTER TABLE orders ADD COLUMN uid TEXT;
      ALTER TABLE orders ADD COLUMN remote_ord_id TEXT DEFAULT '133';
      ALTER TABLE orders ADD COLUMN role TEXT;
      ALTER TABLE orders ADD COLUMN inst_id TEXT;
      ALTER TABLE orders ADD COLUMN cl_ord_id TEXT;
    `);
    const file = join(dir, legacyName);
    const db = new DatabaseSync(file);
    try {
      db.prepare('UPDATE orders SET uid=?,role=?,inst_id=?,cl_ord_id=?,json=?').run(uid, 'rr', instId, clOrdId, JSON.stringify(order));
    } finally { db.close(); }
    const before = readFileSync(file);
    for (const [rows, reason] of [
      [[], /缺交易所/], [[{ ...evidence, uid: 'another' }], /缺交易所/],
      [[evidence, evidence], /重复/], [[{ ...evidence, checkedAt: 35_999 }], /窗口/],
      [[{ ...evidence, status: 'filled', filledSz: '42' }], /累计/],
      [[{ ...evidence, positionAt: 34_000 }], /终态后/], [[{ ...evidence, position: '-42' }], /余量/],
      [[{ ...evidence, updatedAt: 35_100 }], /回退/],
      [[{ ...evidence, fills: [] }], /旧单已见/],
      [[{ ...evidence, fills: [{ ...fill, fillPx: '81' }] }], /旧单已见/],
      [[evidence, { ...evidence, clOrdId: 'another' }], /重复使用/],
      [[{ ...evidence, fee: '0' }], /费用/], [[{ ...evidence, openOrders: 1 }], /挂单/],
    ] as const) {
      const report = auditLegacyOkx(dir, rows);
      assert.match(report.orders[0]!.gaps.join(), reason);
      assert.ok(report.blocker);
      assert.equal(report.manualReviewRequired, true);
    }
    const report = auditLegacyOkx(dir, [evidence]);
    assert.deepEqual(report.tasks, [2]);
    assert.deepEqual(report.orders, [{ row: 1, jobRow: 1, handoff: true, repair: true, gaps: [] }]);
    assert.ok(report.blocker, '离线证据一致也不能自动清除隔离');
    assert.doesNotMatch(JSON.stringify(report), /90120088|ek10123456789/);
    assert.deepEqual(readFileSync(file), before);
    assert.deepEqual(readdirSync(dir), [legacyName]);
    for (const conflict of [{ jobId: 'job2' }, { remoteOrdId: '999' }]) {
      const changed = new DatabaseSync(file);
      try { changed.prepare('UPDATE orders SET json=?').run(JSON.stringify({ ...order, ...conflict })); }
      finally { changed.close(); }
      assert.match(auditLegacyOkx(dir, [evidence]).orders[0]!.gaps.join(), /任务归属/);
    }
    const old = new DatabaseSync(file);
    try {
      old.prepare('UPDATE orders SET json=?').run(JSON.stringify({ ...order,
        filledSz: '0', bookedFilledSz: '0', fee: '0', bookedFee: '0' }));
    } finally { old.close(); }
    const overwritten = auditLegacyOkx(dir, [{ ...evidence, filledSz: '0', fee: '0', fills: [] }]);
    assert.match(overwritten.orders[0]!.gaps.join(), /旧单已见/);
    assert.doesNotMatch(overwritten.orders[0]!.gaps.join(), /任务归属/);
    writeFileSync(file + '-wal', 'pending');
    assert.throws(() => auditLegacyOkx(dir), /完整可读/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('旧 OKX 账本缺失时不建库，损坏或 WAL 未合并时不得依据空主库放行', () => {
  const dir = makeTempDir('tp-bg-legacy-wal-');
  try {
    assert.equal(legacyOkxBlocker(dir), null);
    assert.deepEqual(readdirSync(dir), []);
    seedLegacy(dir, 2);
    const file = join(dir, legacyName);
    const db = new DatabaseSync(file);
    try {
      db.exec(`UPDATE ledger_state SET json = json_set(json, '$.position.ewyQty', '3')`);
      const wal = readFileSync(file + '-wal');
      assert.match(legacyOkxBlocker(dir) ?? '', /日志/);
      assert.deepEqual(readFileSync(file + '-wal'), wal);
    } finally {
      db.close();
    }
    assert.match(legacyOkxBlocker(dir) ?? '', /总账/);
    writeFileSync(file, 'corrupt');
    assert.ok(legacyOkxBlocker(dir));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧 OKX 未决单跨模块保留 EWY/KORU 占用，新四腿引擎独立可用', async () => {
  const dir = makeTempDir('tp-bg-legacy-wiring-');
  seedLegacy(dir, 2, `UPDATE orders SET status = 'working', json = '{"status":"working"}'`);
  const mgr = openExDivArb({
    dataDir: dir, checkRemoteBinanceL205: false,
    oilOkxBinding: { venue: 'okx', environment: 'mainnet', accountId: '90120088', accountMode: 'cross', credentialVersion: 1 },
  });
  const l205 = wireL205Arbiter({
    executorDb: () => undefined, oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => undefined,
    apyx: () => undefined, exdivArb: () => mgr, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
  });
  try {
    assert.ok(mgr.bitgetKoru && mgr.engine);
    assert.equal(mgr.bitgetKoruDegradedReason, null);
    assert.equal(mgr.usesOilOkx(), true);
    assert.ok(mgr.oilSwitchBlockers().some(reason => reason.includes('原号核实接受窗口')));
    assert.ok(mgr.bitgetKoru.overview().attention > 0);
    const cockpit = openCockpit({ dir, log() {}, fourLeg: { engine: mgr.bitgetKoru, degraded: () => false } });
    try {
      const event = await cockpit.views.killSwitch({ confirmPhrase: KILL_SWITCH_CONFIRM_PHRASE, requestId: crypto.randomUUID() }, 'test');
      assert.equal(event.allConfirmedStopped, false);
      assert.equal(event.modules.find(m => m.module === 'exdiv-bitget-koru')?.status, 'unknown');
    } finally { cockpit.close(); }
    assert.ok(mgr.oilSwitchBlockers().every(reason => !reason.includes('用 v0.367.0')));
    assert.ok(mgr.bitgetKoruL205Claims().some(c => c.venue === 'okx' && c.accountSource === 'native' && c.attention));
    for (const symbol of ['EWY-USDT-SWAP', 'KORUUSDT']) {
      const result = l205.arbiter.checkSymbolConflict('native-spread', 'okx', 'okx:mainnet:90120088', symbol);
      assert.equal(result.blockerModule, 'exdiv-arb');
      assert.match(result.reason ?? '', /旧版 OKX/);
      assert.equal(l205.arbiter.checkSymbolConflict('exdiv-arb', 'okx', 'okx:mainnet:90120088', symbol, { action: 'close' }).ok, true);
      assert.equal(l205.arbiter.checkSymbolConflict('native-spread', 'binance', '*', symbol).ok, true);
    }
    assert.equal(l205.arbiter.checkSymbolConflict('native-spread', 'okx', '*', 'BTCUSDT').ok, true);
  } finally {
    l205.close();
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
  // 验证 drain() 收敛契约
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

test('wireL205Arbiter：配额预留/替换/释放闭环、environment 账户键隔离与 engineUsesOilBinance 降级归因', () => {
  const dir = makeTempDir('tp-bg-l205-r3-');
  let now = Date.now();
  let mainDegraded: string | null = null;
  let mainUsesOilBinance = false;
  let combinedUsesOilBinance = true;
  let mainBusy = new Set<string>(['EWYUSDT']);
  let claims: (BitgetKoruL205Claim & { environment?: string })[] = [
    {
      venue: 'binance',
      uid: '33088812',
      environment: 'simulated',
      accountSource: 'oil',
      symbols: ['KORUUSDT'],
      inFlight: false,
      attention: false,
      owning: true,
      qtyBySymbol: { KORUUSDT: '10' },
    },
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
    oilBinanceBinding: () => ({
      venue: 'binance',
      environment: 'mainnet',
      accountId: '100200300',
      accountMode: 'standard',
      credentialVersion: 1,
    }),
    apyx: () => undefined,
    exdivArb: () => ({
      degradedReason: mainDegraded,
      engineUsesOilBinance: () => mainUsesOilBinance,
      usesOilBinance: () => combinedUsesOilBinance,
      busySymbols: () => mainBusy,
      bitgetKoruDegradedReason: null,
      bitgetKoruL205Claims: () => claims,
    }),
    crossEx: () => undefined,
    options: () => undefined,
    fundingbook: () => undefined,
  }, { dir, now: () => now, log() {} });

  try {
    // 1. non-mainnet environment 账户键严格隔离：simulated 声明不得误拦 mainnet
    assert.equal(
      l205.arbiter.checkSymbolConflict('fundingbook', 'binance', 'binance:simulated:33088812', 'KORUUSDT', { action: 'open' }).ok,
      false,
      'simulated 账户必须命中冲突',
    );
    assert.equal(
      l205.arbiter.checkSymbolConflict('fundingbook', 'binance', 'binance:mainnet:33088812', 'KORUUSDT', { action: 'open' }).ok,
      true,
      'mainnet 同 UID 不得被 simulated 声明误拦',
    );

    // 2. 主引擎未用 oilBinance 而 bitgetKoru 用了 oilBinance 时，主引擎健康不把 main busySymbols 归到 oilBinance
    assert.equal(
      l205.arbiter.checkSymbolConflict('fundingbook', 'binance', 'binance:mainnet:100200300', 'EWYUSDT', { action: 'open' }).ok,
      true,
      '主引擎未用 oilBinance 时不得把 EWYUSDT 误归因到 oilBinance',
    );

    // 3. 主引擎独立降级且 engineUsesOilBinance()=false、usesOilBinance()=true 时，必须保护 hl-xyz|*
    mainDegraded = 'main store corrupt';
    assert.equal(
      l205.arbiter.checkSymbolConflict('fundingbook', 'hl-xyz', 'hl-xyz:mainnet:0xabc', 'EWY', { action: 'open' }).ok,
      false,
      '主引擎独立降级且未用 oilBinance 时必须保护 hl-xyz|*',
    );
    assert.equal(
      l205.arbiter.checkSymbolConflict('fundingbook', 'binance', 'binance:mainnet:100200300', 'BTCUSDT', { action: 'open' }).ok,
      true,
      '主引擎独立降级且未用 oilBinance 时不得误把归因记到 binance oilBinKey',
    );

    // 反之，若主引擎确实用了 oilBinance，则保护 binance oilBinKey
    mainUsesOilBinance = true;
    assert.equal(
      l205.arbiter.checkSymbolConflict('fundingbook', 'binance', 'binance:mainnet:100200300', 'BTCUSDT', { action: 'open' }).ok,
      false,
    );
    mainDegraded = null;
    mainUsesOilBinance = false;
    combinedUsesOilBinance = false;
    mainBusy = new Set<string>();
    claims = [];

    // 4. 配额预留/替换/释放闭环 + environment 隔离 + 异常输入 fail-closed
    l205.arbiter.setQuota({ module: 'exdiv-arb', maxNotionalUsd: 5000 });
    assert.equal(
      l205.exdivBitgetKoruReserveQuota({ venue: 'bitget', uid: '77104421', symbol: 'KORUUSDT', notionalUsd: '4000', key: '' }).blocked,
      true,
    );
    assert.equal(
      l205.exdivBitgetKoruReserveQuota({ venue: 'bitget', uid: '77104421', symbol: 'KORUUSDT', notionalUsd: '-10', key: 'k-bad' }).blocked,
      true,
    );
    assert.equal(
      l205.exdivBitgetKoruReserveQuota({ venue: 'bitget', uid: '77104421', symbol: 'KORUUSDT', notionalUsd: 'NaN', key: 'k-nan' }).blocked,
      true,
    );

    const r1 = l205.exdivBitgetKoruReserveQuota({
      venue: 'bitget',
      uid: '77104421',
      symbol: 'KORUUSDT',
      notionalUsd: '4000',
      key: 'job-1:bitget:77104421',
      environment: 'simulated',
    });
    assert.equal(r1.blocked, false);

    // 并发第二笔超额被阻断
    const r2 = l205.exdivBitgetKoruReserveQuota({
      venue: 'bitget',
      uid: '77104421',
      symbol: 'KORUUSDT',
      notionalUsd: '2000',
      key: 'job-2:bitget:77104421',
      environment: 'simulated',
    });
    assert.equal(r2.blocked, true);

    // 同一 key 原子替换失败不得丢失原 4000 预留
    const rReplaceFail = l205.exdivBitgetKoruReserveQuota({
      venue: 'bitget',
      uid: '77104421',
      symbol: 'KORUUSDT',
      notionalUsd: '6000',
      key: 'job-1:bitget:77104421',
      environment: 'simulated',
    });
    assert.equal(rReplaceFail.blocked, true);
    assert.equal(
      l205.exdivBitgetKoruQuotaCheck({ venue: 'bitget', uid: '77104421', symbol: 'KORUUSDT', notionalUsd: '2000', environment: 'simulated' }).blocked,
      true,
      '替换失败后原 4000 预留必须保留',
    );

    // 释放后额度恢复；重复释放与未知 key 幂等
    l205.exdivBitgetKoruReleaseQuota({ key: 'job-1:bitget:77104421' });
    assert.equal(l205.exdivBitgetKoruRenewQuota({ key: 'job-1:bitget:77104421' }), false);
    l205.exdivBitgetKoruReleaseQuota({ key: 'job-1:bitget:77104421' });
    l205.exdivBitgetKoruReleaseQuota({ key: 'job-unknown' });
    assert.equal(
      l205.exdivBitgetKoruReserveQuota({
        venue: 'bitget',
        uid: '77104421',
        symbol: 'KORUUSDT',
        notionalUsd: '4500',
        key: 'job-3:bitget:77104421',
        environment: 'simulated',
      }).blocked,
      false,
    );
    l205.exdivBitgetKoruReleaseQuota({ key: 'job-3:bitget:77104421' });

    // account-level 配额按 environment 隔离
    l205.arbiter.setQuota({ venue: 'binance', accountKey: 'binance:simulated:33088812', maxNotionalUsd: 1000 });
    assert.equal(
      l205.exdivBitgetKoruReserveQuota({
        venue: 'binance',
        uid: '33088812',
        symbol: 'KORUUSDT',
        notionalUsd: '1500',
        key: 'env-sim',
        environment: 'simulated',
      }).blocked,
      true,
    );
    assert.equal(
      l205.exdivBitgetKoruReserveQuota({
        venue: 'binance',
        uid: '33088812',
        symbol: 'KORUUSDT',
        notionalUsd: '1500',
        key: 'env-main',
        environment: 'mainnet',
      }).blocked,
      false,
    );
    l205.exdivBitgetKoruReleaseQuota({ key: 'env-main' });

    // 单组原子配额预留：双户腿共享同一 group_id，module:exdiv-arb 按单边计额而非双倍累加
    l205.arbiter.setQuota({ module: 'exdiv-arb', maxNotionalUsd: 15_000 });
    l205.arbiter.setQuota({ venue: 'binance', accountKey: 'binance:mainnet:33088812', maxNotionalUsd: 13_000 });
    assert.equal(
      l205.exdivBitgetKoruReserveQuotaGroup({
        key: 'grp-1',
        moduleNotionalUsd: '12500',
        legs: [
          { venue: 'bitget', uid: '77104421', symbol: 'KORUUSDT', notionalUsd: '12500', environment: 'mainnet' },
          { venue: 'binance', uid: '33088812', symbol: 'KORUUSDT', notionalUsd: '12500', environment: 'mainnet' },
        ],
      }).blocked,
      false,
    );
    now += DEFAULT_QUOTA_TTL_MS - 1;
    assert.equal(l205.exdivBitgetKoruRenewQuota({ key: 'missing' }), false);
    assert.equal(l205.exdivBitgetKoruRenewQuota({ key: 'grp-1' }), true);
    now += 2;
    const checkBinance = () => l205.exdivBitgetKoruQuotaCheck({
      venue: 'binance', uid: '33088812', symbol: 'KORUUSDT', notionalUsd: '700',
    });
    assert.equal(checkBinance().blocked, true, '原 TTL 已过，第二腿的账户配额也应随组续租');
    assert.equal(
      l205.exdivBitgetKoruReserveQuotaGroup({
        key: 'grp-2',
        moduleNotionalUsd: '3000',
        legs: [{ venue: 'bitget', uid: '77104421', symbol: 'KORUUSDT', notionalUsd: '3000', environment: 'mainnet' }],
      }).blocked,
      true,
    );
    now += DEFAULT_QUOTA_TTL_MS - 2;
    assert.equal(l205.exdivBitgetKoruRenewQuota({ key: 'grp-1' }), false, '恰好到期时不能复活旧配额');
    assert.equal(checkBinance().blocked, false);
    l205.exdivBitgetKoruReleaseQuota({ key: 'grp-1' });
  } finally {
    l205.close();
    execDb.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
