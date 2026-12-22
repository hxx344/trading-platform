// OKX 原生 1:3 服务装配、独立降级、L205 跨模块互斥/配额/反向护盾与 16 条 HTTP 路由 + TradeRequests 集成测试（全离线）。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError } from '../src/contracts.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import {
  OKX_EWY_INST_ID,
  OKX_EWY_SYMBOL,
  OKX_EWY_ULY,
  OKX_KORU_DB_FILE,
  OKX_KORU_INST_ID,
  OKX_KORU_SYMBOL,
  OKX_KORU_ULY,
} from '../src/exdiv-arb/okx-koru/types.ts';
import { createOkxAccount } from '../src/live/okx-account.ts';
import { registerModuleHttp } from '../src/module-routes.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';
import { createExecutorServer } from './executor-http-fixture.ts';
import { bindAccounts, createHarness } from './harness.ts';
import { FAKE_OKX_CREDENTIALS, FAKE_OKX_UID, FakeOkxKoru } from './helpers/fake-okx-koru.ts';
import { closeServer, listenServer, loginCookie } from './helpers/http-server.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const signal = () => new AbortController().signal;

test('openExDivArb 独立降级：exdiv-okx-koru.sqlite 高版本损坏仅降级 OKX 子引擎，不拖垮主 exdiv-arb', async t => {
  const dir = makeTempDir('tp-okx-wire-deg-');
  // 预先写入高版本损坏的 exdiv-okx-koru.sqlite
  const badDb = new DatabaseSync(join(dir, OKX_KORU_DB_FILE));
  badDb.exec('PRAGMA user_version = 99;');
  badDb.close();

  const faults: string[] = [];
  const mgr = openExDivArb({
    dataDir: dir,
    notify: (cat, text) => { if (cat === 'exdiv-arb-fault') faults.push(text); },
    log() {},
  });
  t.after(async () => { await mgr.drain(); removeTempDir(dir); });

  assert.ok(mgr.engine !== undefined, '主 exdiv-arb 引擎必须保持正常可用');
  assert.equal(mgr.degradedReason, null);
  assert.equal(mgr.okxKoru, undefined, 'OKX 子引擎须 fail-closed 降级为 undefined');
  assert.ok(mgr.okxKoruDegradedReason !== null && mgr.okxKoruDegradedReason.length > 0);
  assert.ok(mgr.okxL205Claims().degradedReason !== null, 'L205 快照须上报 OKX 子引擎降级原因');
  assert.ok(faults.length > 0, 'OKX 子库降级须发出 exdiv-arb-fault 告警');

  // HTTP 层：/api/exdiv-arb/state 正常 200，/api/exdiv-arb/okx-koru/state 返回 503 exdiv_okx_degraded
  const h = createHarness();
  bindAccounts(h.ex);
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'tok-deg-1',
    moduleHttp: registerModuleHttp([
      exdivArbHttp(mgr.engine, mgr.degradedReason, mgr.okxKoru, mgr.okxKoruDegradedReason),
    ]),
    log() {},
  });
  const { base } = await listenServer(server);
  t.after(async () => {
    await closeServer(server);
    h.dispose();
  });

  const cookie = await loginCookie(base, 'tok-deg-1');
  const mainRes = await fetch(`${base}/api/exdiv-arb/state`, { headers: { cookie } });
  assert.equal(mainRes.status, 200, '主除息套利 /api/exdiv-arb/state 不得受 OKX 子库降级拖垮');

  const okxRes = await fetch(`${base}/api/exdiv-arb/okx-koru/state`, { headers: { cookie } });
  assert.equal(okxRes.status, 503);
  assert.equal(((await okxRes.json()) as { code: string }).code, 'exdiv_okx_degraded');
});

test('native 账户 isolated 模式拒接；okx-account.json 占用期间反向护盾 409 account_busy 禁止修改或移除', async t => {
  const dir = makeTempDir('tp-okx-wire-shield-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '1000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  let nativeMode: 'cross' | 'isolated' = 'isolated';
  const mgr = openExDivArb({
    dataDir: dir,
    okxFetchImpl: fake.fetch,
    now: () => fake.clock,
    nativeOkxAccount: () => ({
      credentials: { ...FAKE_OKX_CREDENTIALS },
      uid: FAKE_OKX_UID,
      accountMode: nativeMode,
      savedAt: new Date(fake.clock).toISOString(),
    }),
    log() {},
  });
  t.after(async () => { await mgr.drain(); removeTempDir(dir); });
  const okx = mgr.okxKoru!;
  assert.ok(okx);

  // 1. 切至 native 来源但 native 为 isolated 模式 -> 明确拒接（crossOnlyOk=false, ready=false, previewOpen 报错）
  const cfg0 = okx.stateView().config;
  okx.saveConfig({ expectedRevision: cfg0.revision, config: { accountSource: 'native' } }, 'req-src-nat', 'sess-1');
  const isoView = okx.stateView();
  assert.equal(isoView.account.activeSource, 'native');
  assert.equal(isoView.account.sources.native.crossOnlyOk, false, 'isolated 逐仓 native 账户必须标为不满足全仓');
  assert.equal(isoView.account.ready, false);
  await okx.refreshMarket(signal());
  await assert.rejects(() => okx.previewOpen({ totalNotionalUsd: 8_000, sliceEwyNotionalUsd: 6_000 }, signal()), (err: unknown) => err instanceof ContractError);

  // 2. 切为 cross 全仓 -> 正常开仓 -> okxL205Claims 标明 usesNativeOkxAccount & hasActivePositionOrJob
  nativeMode = 'cross';
  await okx.refreshMarket(signal());
  const prev = await okx.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await okx.executeOpen({ previewId: prev.previewId }, 'req-nat-open', 'sess-1', signal());

  const claims = mgr.okxL205Claims();
  assert.equal(claims.usesNativeOkxAccount, true);
  assert.equal(claims.hasActivePositionOrJob, true);
  assert.equal(claims.uid, FAKE_OKX_UID);
  assert.ok(claims.busySymbols.includes(OKX_EWY_SYMBOL));
  assert.ok(claims.busySymbols.includes(OKX_KORU_SYMBOL));

  // 3. 反向护盾：okx-account.json 在被除息套利 OKX 原生持仓占用期间禁止替换或移除（409 account_busy）
  const acctDir = makeTempDir('tp-okx-acct-shield-', t);
  const okxAccount = createOkxAccount({
    dir: acctDir,
    now: () => fake.clock,
    verify: async () => ({ userId: FAKE_OKX_UID, warnings: [] }),
    onChange: () => {},
    beforeChange: () => {
      const c = mgr.okxL205Claims();
      if (c.usesNativeOkxAccount && c.hasActivePositionOrJob) {
        throw new ContractError(409, 'account_busy', '该 OKX 账户正被「除息套利（OKX 原生）」占用且存在持仓或未结束任务，请先平仓/核清后再更换或移除');
      }
    },
  });
  await assert.rejects(
    () => okxAccount.update({ ...FAKE_OKX_CREDENTIALS, accountMode: 'cross' }),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
  );
  await assert.rejects(
    () => okxAccount.remove({}),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
  );
});

test('L205 跨模块仲裁：与 native-spread/oil 同 UID 合约互斥、开仓配额拦截与平仓豁免', async t => {
  const dir = makeTempDir('tp-okx-wire-l205-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '1000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  let mgrRef: ReturnType<typeof openExDivArb> | undefined;
  const l205Dir = makeTempDir('tp-okx-l205-db-');
  const l205 = wireL205Arbiter({
    executorDb: () => undefined,
    oil: () => undefined,
    oilRules: () => undefined,
    oilBinanceBinding: () => undefined,
    platformOkxAccountKey: () => `okx:mainnet:${FAKE_OKX_UID}`,
    apyx: () => undefined,
    exdivArb: () => mgrRef,
    crossEx: () => undefined,
    options: () => undefined,
    fundingbook: () => undefined,
  }, { dir: l205Dir, now: () => fake.clock });
  t.after(() => { l205.close(); removeTempDir(l205Dir); });

  // 设置同账户配额上限 $5,000（低于开仓 $8,000，测试配额拦截；平仓须豁免）
  l205.arbiter.setQuota({
    venue: 'okx',
    accountKey: `okx:${FAKE_OKX_UID}`,
    maxNotionalUsd: 5_000,
  });

  // 1. 模拟另一模块已在同 UID 占用 EWYUSDT -> exdivOkxConflictCheck 拦截 open；
  //    并验证无关模块（Binance 域）降级时：open 被 fail-closed 拦截，而 L084 close 放行豁免！
  l205.arbiter.registerProvider({
    module: 'native-spread',
    read: () => ({
      status: 'ok',
      claims: [{
        module: 'native-spread',
        venue: 'okx',
        accountKey: `okx:${FAKE_OKX_UID}`,
        symbol: OKX_EWY_SYMBOL,
        kind: 'position',
        reason: 'native-spread 测试占仓',
      }],
    }),
  });

  const openConflicts = l205.exdivOkxConflictCheck(FAKE_OKX_UID, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'open');
  assert.ok(openConflicts.length > 0, '同 UID 同合约被 native-spread 占用时开仓必须报 L205 冲突');

  // 清除 native-spread 占用，改为不相关模块（apyx on binance）降级 -> open 仍受全局 fail-closed 拦截，close 豁免放行
  l205.arbiter.registerProvider({
    module: 'native-spread',
    read: () => ({ status: 'ok', claims: [] }),
  });
  l205.arbiter.registerProvider({
    module: 'apyx',
    scopedAccounts: () => [{ venue: 'binance', accountKey: 'binance:mainnet:other' }],
    read: () => ({
      status: 'degraded',
      claims: [],
      error: 'unrelated binance degraded',
      affectedAccounts: [{ venue: 'binance', accountKey: 'binance:mainnet:other' }],
    }),
  });
  const closeConflictsOnUnrelatedDegraded = l205.exdivOkxConflictCheck(FAKE_OKX_UID, [OKX_EWY_SYMBOL, OKX_KORU_SYMBOL], 'close');
  assert.equal(closeConflictsOnUnrelatedDegraded.length, 0, 'L084 平仓必须豁免无关域降级阻断');
  l205.arbiter.registerProvider({
    module: 'apyx',
    read: () => ({ status: 'ok', claims: [] }),
  });

  // 2. 开仓超 $5,000 配额被拦截
  assert.throws(
    () => l205.exdivOkxQuotaCheck({
      venue: 'okx',
      accountKey: `okx:${FAKE_OKX_UID}`,
      symbol: OKX_EWY_SYMBOL,
      action: 'open',
      additionalNotionalUsd: 8_000,
    }),
    (err: unknown) => err instanceof ContractError && err.status === 409,
    '超出 L205 账户名义配额必须拦截开仓',
  );

  // 3. 放宽配额后，接入 openExDivArb 开仓 -> L205 快照立即可见 exdiv-arb 的 EWYUSDT/KORUUSDT 声明
  l205.arbiter.setQuota({
    venue: 'okx',
    accountKey: `okx:${FAKE_OKX_UID}`,
    maxNotionalUsd: 500_000,
  });
  mgrRef = openExDivArb({
    dataDir: dir,
    okxFetchImpl: fake.fetch,
    now: () => fake.clock,
    checkOkxL205Conflict: l205.exdivOkxConflictCheck,
    checkOkxL205Quota: l205.exdivOkxQuotaCheck,
    log() {},
  });
  t.after(async () => { await mgrRef!.drain(); removeTempDir(dir); });

  await mgrRef.okxKoru!.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  await mgrRef.okxKoru!.refreshMarket(signal());
  const prev = await mgrRef.okxKoru!.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await mgrRef.okxKoru!.executeOpen({ previewId: prev.previewId }, 'req-l205-open', 'sess-1', signal());

  const snap = l205.arbiter.snapshot();
  assert.ok(
    snap.claims.some(c => c.module === 'exdiv-arb' && c.venue === 'okx' && c.symbol === OKX_EWY_SYMBOL),
    'L205 仲裁器快照须登记 exdiv-arb 的 OKX EWYUSDT 占仓声明',
  );
});

test('exdivArbHttp 全部 16 条路由与 exdivArbTradeRequests 编号交易回执端到端互通', async t => {
  const dir = makeTempDir('tp-okx-wire-http-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 23, 20, 40, 0));
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const mgr = openExDivArb({
    dataDir: dir,
    okxFetchImpl: fake.fetch,
    now: () => fake.clock,
    log() {},
  });
  t.after(async () => { await mgr.drain(); removeTempDir(dir); });

  const h = createHarness();
  bindAccounts(h.ex);
  const reader = exdivArbTradeRequests(mgr.engine, mgr.okxKoru);
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'tok-http-16',
    moduleHttp: registerModuleHttp([
      exdivArbHttp(mgr.engine, mgr.degradedReason, mgr.okxKoru, mgr.okxKoruDegradedReason),
    ]),
    tradeRequests: { 'exdiv-arb': reader },
    log() {},
  });
  const { base } = await listenServer(server);
  t.after(async () => {
    await closeServer(server);
    h.dispose();
  });

  // 校验 exdivArbTradeRequests 注册了全部 8 个 okx-* 操作与 writePaths
  for (const op of ['okx-config', 'okx-open', 'okx-close', 'okx-stop', 'okx-rebalance', 'okx-reconcile', 'okx-repair', 'okx-handoff']) {
    assert.ok(reader.operations.includes(op), `exdivArbTradeRequests 须注册操作 ${op}`);
  }

  const cookie = await loginCookie(base, 'tok-http-16');
  const getJson = (path: string) => fetch(`${base}${path}`, { headers: { cookie } });
  const postJson = (path: string, body: unknown = {}) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify(body),
  });

  // 1. GET /state
  const rState = await getJson('/api/exdiv-arb/okx-koru/state');
  assert.equal(rState.status, 200);
  const s0 = await rState.json() as { config: { revision: number } };

  // 2. POST /refresh
  assert.equal((await postJson('/api/exdiv-arb/okx-koru/refresh')).status, 200);

  // 3. POST /account/dedicated
  const rAcct = await postJson('/api/exdiv-arb/okx-koru/account/dedicated', FAKE_OKX_CREDENTIALS);
  assert.equal(rAcct.status, 200);

  // 4. POST /config
  const rCfg = await postJson('/api/exdiv-arb/okx-koru/config', {
    requestId: '11111111-1111-4111-8111-111111111101',
    expectedRevision: s0.config.revision,
    config: { slippageBp: 40, sliceIntervalSec: 1 },
  });
  assert.equal(rCfg.status, 200);

  // 5. POST /preview/open & 6. POST /open
  const rPrevOpen = await postJson('/api/exdiv-arb/okx-koru/preview/open', {
    totalNotionalUsd: 16_000,
    sliceEwyNotionalUsd: 12_000,
    slippageBp: 40,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  });
  assert.equal(rPrevOpen.status, 200);
  const openPreview = await rPrevOpen.json() as { previewId: string };

  const openReqId = '11111111-1111-4111-8111-111111111102';
  const rOpen = await postJson('/api/exdiv-arb/okx-koru/open', {
    requestId: openReqId,
    previewId: openPreview.previewId,
  });
  assert.equal(rOpen.status, 200);

  // 核对 trade-requests 回执查询接口（GET /api/trade-requests/v1/status）
  const statusRes = await getJson(`/api/trade-requests/v1/status?domain=exdiv-arb&operation=okx-open&requestId=${openReqId}`);
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json() as { state: string };
  assert.equal(statusBody.state, 'accepted', '已执行的 okx-open 请求须可通过 trade-requests/v1/status 查到 accepted 回执');

  // 跨主体读取返回 unknown
  const foreignRead = await reader.read(
    { domain: 'exdiv-arb', operation: 'okx-open', requestId: openReqId },
    { subject: 'other-session-subject', signal: signal() },
  );
  assert.equal(foreignRead.state, 'unknown');

  // 7. POST /preview/rebalance & 8. POST /rebalance
  fake.indexes[OKX_KORU_ULY] = { idxPx: '55.000', tsOffsetMs: -100 };
  await postJson('/api/exdiv-arb/okx-koru/refresh');
  const rPrevReb = await postJson('/api/exdiv-arb/okx-koru/preview/rebalance', {});
  assert.equal(rPrevReb.status, 200);
  const rebPreview = await rPrevReb.json() as { previewId: string };
  const rReb = await postJson('/api/exdiv-arb/okx-koru/rebalance', {
    requestId: '11111111-1111-4111-8111-111111111103',
    previewId: rebPreview.previewId,
  });
  assert.equal(rReb.status, 200);

  // 9. POST /preview/close & 10. POST /close
  const rPrevClose = await postJson('/api/exdiv-arb/okx-koru/preview/close', {
    fullClose: true,
    sliceEwyNotionalUsd: 15_000,
    slippageBp: 40,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  });
  assert.equal(rPrevClose.status, 200);
  const closePreview = await rPrevClose.json() as { previewId: string };
  const rClose = await postJson('/api/exdiv-arb/okx-koru/close', {
    requestId: '11111111-1111-4111-8111-111111111104',
    previewId: closePreview.previewId,
  });
  assert.equal(rClose.status, 200);

  // 11. POST /stop（无活跃任务时应合法路由并返回 409 或 200，绝非 404）
  const rStop = await postJson('/api/exdiv-arb/okx-koru/stop', {
    requestId: '11111111-1111-4111-8111-111111111105',
  });
  assert.notEqual(rStop.status, 404, 'POST /stop 路由必须存在');

  // 12. POST /reconcile
  const rRec = await postJson('/api/exdiv-arb/okx-koru/reconcile', {
    requestId: '11111111-1111-4111-8111-111111111106',
  });
  assert.equal(rRec.status, 200);

  // 13. POST /preview/repair & 14. POST /repair（制造残腿后验证完整修复路由）
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };
  fake.koruIocMode = 'zero';
  await postJson('/api/exdiv-arb/okx-koru/refresh');
  const rPrevOpen2 = await postJson('/api/exdiv-arb/okx-koru/preview/open', {
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 40,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  });
  const openPrev2 = await rPrevOpen2.json() as { previewId: string };
  await postJson('/api/exdiv-arb/okx-koru/open', {
    requestId: '11111111-1111-4111-8111-111111111107',
    previewId: openPrev2.previewId,
  });
  fake.koruIocMode = 'full';
  await postJson('/api/exdiv-arb/okx-koru/refresh');
  const rPrevRep = await postJson('/api/exdiv-arb/okx-koru/preview/repair', { mode: 'reduce_residual' });
  assert.equal(rPrevRep.status, 200);
  const repPreview = await rPrevRep.json() as { previewId: string };
  const rRep = await postJson('/api/exdiv-arb/okx-koru/repair', {
    requestId: '11111111-1111-4111-8111-111111111108',
    previewId: repPreview.previewId,
  });
  assert.equal(rRep.status, 200);

  // 15. POST /handoff（在 flat 且 0 挂单时验证路由，不返回 404）
  const rHandoff = await postJson('/api/exdiv-arb/okx-koru/handoff', {
    requestId: '11111111-1111-4111-8111-111111111109',
    mode: 'flat_confirm',
    confirmed: true,
  });
  assert.notEqual(rHandoff.status, 404, 'POST /handoff 路由必须存在');

  // 16. POST /account/dedicated/reset
  const rReset = await postJson('/api/exdiv-arb/okx-koru/account/dedicated/reset');
  assert.equal(rReset.status, 200);
});
