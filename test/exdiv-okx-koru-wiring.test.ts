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
import { assembleNativeVenues } from '../src/service/native-accounts-assembly.ts';
import { openStore } from '../src/store.ts';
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
  const executorStore = openStore(join(l205Dir, 'executor.sqlite'));
  const l205 = wireL205Arbiter({
    executorDb: () => executorStore.db,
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
  t.after(() => { l205.close(); executorStore.close(); removeTempDir(l205Dir); });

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

test('F-P1-1：通过 /api/trade-requests/v1/write 提交触发 409 拒绝的 OKX 请求，status 查询返回 state=rejected 且可换新号重提', async t => {
  const dir = makeTempDir('tp-okx-wire-fp11-');
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 23, 20, 40, 0));
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const mgr = openExDivArb({
    dataDir: dir,
    okxFetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    log() {},
  });
  t.after(async () => { await mgr.drain(); removeTempDir(dir); });

  const h = createHarness();
  bindAccounts(h.ex);
  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'tok-fp11-wire',
    moduleHttp: registerModuleHttp([
      exdivArbHttp(mgr.engine, mgr.degradedReason, mgr.okxKoru, mgr.okxKoruDegradedReason),
    ]),
    tradeRequests: { 'exdiv-arb': exdivArbTradeRequests(mgr.engine, mgr.okxKoru) },
    log() {},
  });
  const { base } = await listenServer(server);
  t.after(async () => {
    await closeServer(server);
    h.dispose();
  });

  const cookie = await loginCookie(base, 'tok-fp11-wire');
  const getJson = (path: string) => fetch(`${base}${path}`, { headers: { cookie } });
  const postJson = (path: string, body: unknown = {}) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify(body),
  });

  assert.equal((await postJson('/api/exdiv-arb/okx-koru/account/dedicated', FAKE_OKX_CREDENTIALS)).status, 200);
  assert.equal((await postJson('/api/exdiv-arb/okx-koru/refresh')).status, 200);

  // 1. 经版本化写入路径提交过期 previewId 触发 409 preview_expired
  const rejOpenId = '22222222-2222-4222-8222-222222222201';
  const rOpenRej = await postJson('/api/trade-requests/v1/write/exdiv-arb/okx-koru/open', {
    requestId: rejOpenId,
    previewId: 'okp-open-does-not-exist',
  });
  assert.equal(rOpenRej.status, 409);

  const openStatusRes = await getJson(`/api/trade-requests/v1/status?domain=exdiv-arb&operation=okx-open&requestId=${rejOpenId}`);
  assert.equal(openStatusRes.status, 200);
  const openStatusBody = await openStatusRes.json() as { state: string; code?: string };
  assert.equal(openStatusBody.state, 'rejected', '409 preview_expired 须在 trade-requests/v1/status 返回 state=rejected');
  assert.ok(typeof openStatusBody.code === 'string' && openStatusBody.code.length > 0);

  // 2. 经版本化写入路径提交过期 expectedRevision 触发 409 config_revision_conflict -> status 返回 rejected -> 换新号重提成功
  const rejCfgId = '22222222-2222-4222-8222-222222222202';
  const rCfgRej = await postJson('/api/trade-requests/v1/write/exdiv-arb/okx-koru/config', {
    requestId: rejCfgId,
    expectedRevision: 999,
    config: { slippageBp: 42 },
  });
  assert.equal(rCfgRej.status, 409);

  const cfgRejStatus = await (await getJson(`/api/trade-requests/v1/status?domain=exdiv-arb&operation=okx-config&requestId=${rejCfgId}`)).json() as { state: string };
  assert.equal(cfgRejStatus.state, 'rejected', '409 config_revision_conflict 须返回 state=rejected');

  const st0 = await (await getJson('/api/exdiv-arb/okx-koru/state')).json() as { config: { revision: number } };
  const okCfgId = '22222222-2222-4222-8222-222222222203';
  const rCfgOk = await postJson('/api/trade-requests/v1/write/exdiv-arb/okx-koru/config', {
    requestId: okCfgId,
    expectedRevision: st0.config.revision,
    config: { slippageBp: 42 },
  });
  assert.equal(rCfgOk.status, 200);
  const cfgOkStatus = await (await getJson(`/api/trade-requests/v1/status?domain=exdiv-arb&operation=okx-config&requestId=${okCfgId}`)).json() as { state: string };
  assert.equal(cfgOkStatus.state, 'accepted');
});

test('B-P2-6：覆盖 native-accounts-assembly 真实 beforeChange 反向护盾（含活跃持仓与 okxKoruDegradedReason 降级态拒改）', async t => {
  const fake = new FakeOkxKoru(Date.UTC(2026, 11, 22, 16, 0, 0));
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '1000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '1000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  // 1. 活跃 native 持仓占用期间，经 assembleNativeVenues 真实 okxAccount.beforeChange 拦截修改与移除
  const dir1 = makeTempDir('tp-okx-wire-na-act-');
  const h1 = createHarness();
  t.after(() => h1.dispose());

  const mgrActive = openExDivArb({
    dataDir: dir1,
    okxFetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    nativeOkxAccount: () => ({
      credentials: { ...FAKE_OKX_CREDENTIALS },
      uid: FAKE_OKX_UID,
      accountMode: 'cross',
      savedAt: new Date(fake.clock).toISOString(),
    }),
    log() {},
  });
  t.after(async () => { await mgrActive.drain(); removeTempDir(dir1); });

  const cfg0 = mgrActive.okxKoru!.stateView().config;
  mgrActive.okxKoru!.saveConfig({ expectedRevision: cfg0.revision, config: { accountSource: 'native' } }, 'req-na-src', 'sess-1');
  await mgrActive.okxKoru!.refreshMarket(signal());
  const prev = await mgrActive.okxKoru!.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await mgrActive.okxKoru!.executeOpen({ previewId: prev.previewId }, 'req-na-open', 'sess-1', signal());

  const venuesActive = assembleNativeVenues({
    config: { port: 0, host: null, budget: { limitPerMinute: 1200 }, secretsFile: join(dir1, 'secrets.json') },
    secrets: { accounts: new Map(), feishu: null },
    dir: dir1,
    db: h1.store.db,
    okxFetch: (url, init) => fake.fetch(url, init),
    getExecutor: () => h1.ex,
    getExdivArb: () => mgrActive,
    getPerpetual: () => null,
    notifyJobFault: () => {},
    log: () => {},
  });
  t.after(() => venuesActive.stopAllAccounts());

  assert.ok(venuesActive.okxAccount !== null);
  await assert.rejects(
    () => venuesActive.okxAccount!.update({ ...FAKE_OKX_CREDENTIALS, accountMode: 'cross' }),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    '真实 native-accounts-assembly 护盾在 OKX 原生持仓占用期间必须拒改 okx-account.json',
  );
  await assert.rejects(
    () => venuesActive.okxAccount!.remove({}),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    '真实 native-accounts-assembly 护盾在 OKX 原生持仓占用期间必须拒绝移除 okx-account.json',
  );

  // 2. OKX 子库高版本损坏导致 okxKoruDegradedReason !== null 时，真实 beforeChange 必须 fail-closed 拒改与拒删 okx-account.json
  const dir2 = makeTempDir('tp-okx-wire-na-deg-');
  const h2 = createHarness();
  t.after(() => h2.dispose());

  const badDb = new DatabaseSync(join(dir2, OKX_KORU_DB_FILE));
  badDb.exec('PRAGMA user_version = 99;');
  badDb.close();

  const mgrDegraded = openExDivArb({
    dataDir: dir2,
    okxFetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    nativeOkxAccount: () => ({
      credentials: { ...FAKE_OKX_CREDENTIALS },
      uid: FAKE_OKX_UID,
      accountMode: 'cross',
      savedAt: new Date(fake.clock).toISOString(),
    }),
    log() {},
  });
  t.after(async () => { await mgrDegraded.drain(); removeTempDir(dir2); });

  assert.ok(mgrDegraded.okxKoruDegradedReason !== null, '前置条件：子引擎须处于降级态');
  assert.equal(mgrDegraded.okxL205Claims().usesNativeOkxAccount, true);

  const venuesDegraded = assembleNativeVenues({
    config: { port: 0, host: null, budget: { limitPerMinute: 1200 }, secretsFile: join(dir2, 'secrets.json') },
    secrets: { accounts: new Map(), feishu: null },
    dir: dir2,
    db: h2.store.db,
    okxFetch: (url, init) => fake.fetch(url, init),
    getExecutor: () => h2.ex,
    getExdivArb: () => mgrDegraded,
    getPerpetual: () => null,
    notifyJobFault: () => {},
    log: () => {},
  });
  t.after(() => venuesDegraded.stopAllAccounts());

  await assert.rejects(
    () => venuesDegraded.okxAccount!.update({ ...FAKE_OKX_CREDENTIALS, accountMode: 'cross' }),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy' && /降级/.test(err.message),
    'okxKoruDegradedReason !== null 降级态下真实 beforeChange 必须拒改 okx-account.json',
  );
  await assert.rejects(
    () => venuesDegraded.okxAccount!.remove({}),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy' && /降级/.test(err.message),
    'okxKoruDegradedReason !== null 降级态下真实 beforeChange 必须拒绝移除 okx-account.json',
  );
});

test('B-P1-6：openExDivArb 正常装配下 okxKoru 接通主引擎贴水兑现进度来源并阻断高贴水加多', async t => {
  const dir = makeTempDir('tp-okx-wire-bp16-');
  const nowMs = Date.UTC(2026, 11, 23, 20, 40, 0); // 15:40 ET，美股常规收盘调仓窗口内
  const fake = new FakeOkxKoru(nowMs);
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const sampleKoruCsv = [
    '\uFEFFAccount,KORU',
    'Fund Name,"Direxion Daily South Korea Bull 3X Shares"',
    'Shares Outstanding:111,298,482',
    '',
    'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,Price,MarketValue,Cusip,HoldingsPercent',
    '12/23/2026,KORU,EWY,"ISHARES MSCI SOUTH KOREA ETF","2,832,553",100.00,"$283,255,300.00",464286772,55.00%',
    '12/23/2026,KORU,CASH,US DOLLAR,231754336,1.00,231754336.00,,45.00',
  ].join('\r\n');

  // 离线主引擎行情替身：KORU 指数 40.00、盘口中间价 39.84（贴水 -40bp，保守估值 ~42.32bp -> 兑现进度 ~94.5% >= 80%）
  const mainFetch = async (url: string): Promise<Response> => {
    const u = new URL(url);
    if (u.hostname === 'www.direxion.com' && u.pathname === '/holdings/KORU.csv') {
      return new Response(sampleKoruCsv, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
    }
    if (u.hostname === 'fapi.binance.com') {
      if (u.pathname === '/fapi/v1/exchangeInfo') {
        const makeSym = (symbol: string) => ({
          symbol,
          filters: [
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        });
        return Response.json({ symbols: [makeSym('KORUUSDT'), makeSym('EWYUSDT')] });
      }
      if (u.pathname === '/fapi/v1/fundingInfo') {
        return Response.json([
          { symbol: 'KORUUSDT', fundingIntervalHours: 8 },
          { symbol: 'EWYUSDT', fundingIntervalHours: 8 },
        ]);
      }
      if (u.pathname === '/fapi/v1/depth') {
        const sym = u.searchParams.get('symbol');
        if (sym === 'KORUUSDT') {
          return Response.json({ E: fake.clock - 100, bids: [['39.83', '1000']], asks: [['39.85', '1000']] });
        }
        if (sym === 'EWYUSDT') {
          return Response.json({ E: fake.clock - 100, bids: [['99.99', '1000']], asks: [['100.01', '1000']] });
        }
      }
      if (u.pathname === '/fapi/v1/premiumIndex') {
        const sym = u.searchParams.get('symbol');
        if (sym === 'KORUUSDT') {
          return Response.json({
            symbol: 'KORUUSDT',
            markPrice: '39.84',
            indexPrice: '40.00',
            lastFundingRate: '0.0001',
            nextFundingTime: fake.clock + 3_600_000,
            time: fake.clock - 100,
          });
        }
        if (sym === 'EWYUSDT') {
          return Response.json({
            symbol: 'EWYUSDT',
            markPrice: '100.00',
            indexPrice: '100.00',
            lastFundingRate: '0.0001',
            nextFundingTime: fake.clock + 3_600_000,
            time: fake.clock - 100,
          });
        }
      }
      if (u.pathname === '/fapi/v1/ticker/24hr') {
        return Response.json({ quoteVolume: '50000000' });
      }
    }
    return new Response(JSON.stringify({ code: -1, msg: 'not mocked' }), { status: 404 });
  };

  const mgr = openExDivArb({
    dataDir: dir,
    fetchImpl: mainFetch,
    okxFetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    log() {},
  });
  t.after(async () => { await mgr.drain(); removeTempDir(dir); });

  assert.ok(mgr.engine && mgr.okxKoru);
  await mgr.engine.refreshKoruHoldings(signal(), { force: true });
  await mgr.engine.refreshQuotes(signal());
  const discountPct = mgr.engine.stateView({ readonly: true }).koruMonitor?.market.discountRealizedPct ?? null;
  assert.ok(discountPct !== null && discountPct >= 85, `主引擎 KORU 贴水兑现进度应 >= 85%，实得 ${String(discountPct)}`);

  // OKX 子引擎建仓并开启自动调仓 -> 触发 add_long_ewy 时被主引擎传来的贴水兑现进度阻断（blocked_discount）
  const okx = mgr.okxKoru;
  await okx.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  await okx.refreshMarket(signal());
  const openPrev = await okx.previewOpen({
    totalNotionalUsd: 16_000,
    sliceEwyNotionalUsd: 12_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await okx.executeOpen({ previewId: openPrev.previewId }, 'req-wire-bp16-open', 'sess-1', signal());

  const cfg0 = okx.stateView().config;
  okx.saveConfig({ expectedRevision: cfg0.revision, config: { autoRebalanceEnabled: true } }, 'req-wire-bp16-cfg', 'sess-1');

  fake.indexes[OKX_KORU_ULY] = { idxPx: '58.000', tsOffsetMs: -100 };
  const ordersBefore = fake.count('POST /api/v5/trade/order');
  await okx.refreshMarket(signal());
  await okx.evaluateAutoRebalance(signal());

  assert.equal(fake.count('POST /api/v5/trade/order'), ordersBefore, '接通主引擎贴水兑现进度后，加多调仓必须零发单');
  assert.equal(okx.stateView().rebalanceState.lastOutcome, 'blocked_discount');
});

test('RB2-P1-1：主引擎 koruMonitor 行情过期或持仓陈旧时 getDiscountRealizedPct 返回 null，不误阻断加多调仓', async t => {
  const sampleKoruCsv = [
    '\uFEFFAccount,KORU',
    'Fund Name,"Direxion Daily South Korea Bull 3X Shares"',
    'Shares Outstanding:111,298,482',
    '',
    'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,Price,MarketValue,Cusip,HoldingsPercent',
    '12/21/2026,KORU,EWY,"ISHARES MSCI SOUTH KOREA ETF","2,832,553",100.00,"$283,255,300.00",464286772,55.00%',
    '12/21/2026,KORU,CASH,US DOLLAR,231754336,1.00,231754336.00,,45.00',
  ].join('\r\n');

  const createMainFetch = (getClock: () => number) => async (url: string): Promise<Response> => {
    const u = new URL(url);
    if (u.hostname === 'www.direxion.com' && u.pathname === '/holdings/KORU.csv') {
      return new Response(sampleKoruCsv, { status: 200, headers: { 'content-type': 'text/csv; charset=utf-8' } });
    }
    if (u.hostname === 'fapi.binance.com') {
      if (u.pathname === '/fapi/v1/exchangeInfo') {
        const makeSym = (symbol: string) => ({
          symbol,
          filters: [
            { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
            { filterType: 'PRICE_FILTER', tickSize: '0.01' },
            { filterType: 'MIN_NOTIONAL', notional: '5' },
          ],
        });
        return Response.json({ symbols: [makeSym('KORUUSDT'), makeSym('EWYUSDT')] });
      }
      if (u.pathname === '/fapi/v1/fundingInfo') {
        return Response.json([
          { symbol: 'KORUUSDT', fundingIntervalHours: 8 },
          { symbol: 'EWYUSDT', fundingIntervalHours: 8 },
        ]);
      }
      if (u.pathname === '/fapi/v1/depth') {
        const sym = u.searchParams.get('symbol');
        if (sym === 'KORUUSDT') return Response.json({ E: getClock() - 100, bids: [['39.83', '1000']], asks: [['39.85', '1000']] });
        if (sym === 'EWYUSDT') return Response.json({ E: getClock() - 100, bids: [['99.99', '1000']], asks: [['100.01', '1000']] });
      }
      if (u.pathname === '/fapi/v1/premiumIndex') {
        const sym = u.searchParams.get('symbol');
        if (sym === 'KORUUSDT') {
          return Response.json({
            symbol: 'KORUUSDT',
            markPrice: '39.84',
            indexPrice: '40.00',
            lastFundingRate: '0.0001',
            nextFundingTime: getClock() + 3_600_000,
            time: getClock() - 100,
          });
        }
        if (sym === 'EWYUSDT') {
          return Response.json({
            symbol: 'EWYUSDT',
            markPrice: '100.00',
            indexPrice: '100.00',
            lastFundingRate: '0.0001',
            nextFundingTime: getClock() + 3_600_000,
            time: getClock() - 100,
          });
        }
      }
      if (u.pathname === '/fapi/v1/ticker/24hr') return Response.json({ quoteVolume: '50000000' });
    }
    return new Response(JSON.stringify({ code: -1, msg: 'not mocked' }), { status: 404 });
  };

  // 1. 主引擎盘口过期（quoteFresh=false）-> 不应误判 blocked_discount
  const dir1 = makeTempDir('tp-okx-wire-rb2p11-q-');
  const fake1 = new FakeOkxKoru(Date.UTC(2026, 11, 21, 20, 35, 0)); // 12/21 15:35 ET
  fake1.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake1.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake1.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake1.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const mgr1 = openExDivArb({
    dataDir: dir1,
    fetchImpl: createMainFetch(() => fake1.clock),
    okxFetchImpl: (url, init) => fake1.fetch(url, init),
    now: () => fake1.clock,
    log() {},
  });
  t.after(async () => { await mgr1.drain(); removeTempDir(dir1); });

  await mgr1.engine!.refreshKoruHoldings(signal(), { force: true });
  await mgr1.engine!.refreshQuotes(signal());
  const okx1 = mgr1.okxKoru!;
  await okx1.saveDedicatedAccount(FAKE_OKX_CREDENTIALS, signal());
  await okx1.refreshMarket(signal());
  const prev1 = await okx1.previewOpen({
    totalNotionalUsd: 16_000,
    sliceEwyNotionalUsd: 12_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 1,
  }, signal());
  await okx1.executeOpen({ previewId: prev1.previewId }, 'req-rb2p11-open1', 'sess-1', signal());
  const cfg1 = okx1.stateView().config;
  okx1.saveConfig({ expectedRevision: cfg1.revision, config: { autoRebalanceEnabled: true } }, 'req-rb2p11-cfg1', 'sess-1');

  // 时钟推进 5 分钟（仍在 15:40 ET 窗口内），主引擎行情不再刷新 -> quoteFresh=false，仅刷新 OKX 行情
  fake1.clock += 5 * 60_000;
  fake1.indexes[OKX_KORU_ULY] = { idxPx: '58.000', tsOffsetMs: -100 };
  assert.equal(mgr1.engine!.stateView({ readonly: true }).koruMonitor?.market.quoteFresh, false);
  const ordersBefore1 = fake1.count('POST /api/v5/trade/order');
  await okx1.refreshMarket(signal());
  await okx1.evaluateAutoRebalance(signal());
  assert.notEqual(okx1.stateView().rebalanceState.lastOutcome, 'blocked_discount', '主引擎盘口陈旧时不得误触发 blocked_discount');
  assert.ok(fake1.count('POST /api/v5/trade/order') > ordersBefore1, '主引擎盘口陈旧时应继续执行加多调仓');

  // 2. 主引擎持仓陈旧（holdingsStale=true，推进 48 小时至 12/23 15:40 ET 后仅刷新主引擎盘口）-> 不应误判 blocked_discount
  fake1.clock = Date.UTC(2026, 11, 23, 20, 40, 0); // 48h 后，超过 STALE_AFTER_MS (36h)
  await mgr1.engine!.refreshQuotes(signal());
  const mon2 = mgr1.engine!.stateView({ readonly: true }).koruMonitor;
  assert.equal(mon2?.market.quoteFresh, true, '前置条件：主引擎盘口已刷新为新鲜');
  assert.equal(mon2?.holdingsStale, true, '前置条件：主引擎持仓超过 36h 须为 holdingsStale=true');

  fake1.indexes[OKX_KORU_ULY] = { idxPx: '64.000', tsOffsetMs: -100 };
  const ordersBefore2 = fake1.count('POST /api/v5/trade/order');
  await okx1.refreshMarket(signal());
  await okx1.evaluateAutoRebalance(signal());
  assert.notEqual(okx1.stateView().rebalanceState.lastOutcome, 'blocked_discount', '主引擎 holdingsStale=true 时不得误触发 blocked_discount');
  assert.ok(fake1.count('POST /api/v5/trade/order') > ordersBefore2, 'holdingsStale=true 时应放行加多调仓');
});

test('二期多账户池 L205 逐 UID 申报与 native-accounts-assembly 精准反向护盾（专户持仓不误拦、native attention 必拦）', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);
  const pidTag = String(process.pid % 10_000).padStart(4, '0');
  const uidDedA = `89${pidTag}0101`;
  const uidDedB = `89${pidTag}0102`;
  const uidNative = `89${pidTag}0103`;
  const uidOther = `89${pidTag}0199`;
  const credsA = { apiKey: `wire-pool-a-${pidTag}`, apiSecret: `wire-sec-a-${pidTag}`, passphrase: `PassA-${pidTag}-123` };
  const credsB = { apiKey: `wire-pool-b-${pidTag}`, apiSecret: `wire-sec-b-${pidTag}`, passphrase: `PassB-${pidTag}-123` };
  const credsNative = { apiKey: `wire-pool-nat-${pidTag}`, apiSecret: `wire-sec-nat-${pidTag}`, passphrase: `PassNat-${pidTag}-123` };

  const dir = makeTempDir('tp-okx-wire-pool-l205-');
  const l205Dir = makeTempDir('tp-okx-wire-pool-arb-');
  const fake = new FakeOkxKoru(nowMs, {
    extraAccounts: [
      { uid: uidDedA, ...credsA, posMode: 'net_mode' },
      { uid: uidDedB, ...credsB, posMode: 'long_short_mode' },
      { uid: uidNative, ...credsNative, posMode: 'net_mode' },
    ],
  });
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  let mgrRef: ReturnType<typeof openExDivArb> | undefined;
  const executorStore = openStore(join(l205Dir, 'executor.sqlite'));
  const l205 = wireL205Arbiter({
    executorDb: () => executorStore.db,
    oil: () => undefined,
    oilRules: () => undefined,
    oilBinanceBinding: () => undefined,
    platformOkxAccountKey: () => `okx:mainnet:${uidNative}`,
    apyx: () => undefined,
    exdivArb: () => mgrRef,
    crossEx: () => undefined,
    options: () => undefined,
    fundingbook: () => undefined,
  }, { dir: l205Dir, now: () => fake.clock });
  t.after(() => { l205.close(); executorStore.close(); removeTempDir(l205Dir); });

  const mgr = openExDivArb({
    dataDir: dir,
    okxFetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    nativeOkxAccount: () => ({
      credentials: { ...credsNative },
      uid: uidNative,
      accountMode: 'cross',
      savedAt: new Date(fake.clock).toISOString(),
    }),
    checkOkxL205Conflict: l205.exdivOkxConflictCheck,
    checkOkxL205Quota: l205.exdivOkxQuotaCheck,
    log() {},
  });
  mgrRef = mgr;
  t.after(async () => { await mgr.drain(); removeTempDir(dir); });

  const okx = mgr.okxKoru!;
  await okx.addPoolAccount({ kind: 'dedicated', label: 'Wire-Ded-A', ...credsA }, signal());
  await okx.addPoolAccount({ kind: 'dedicated', label: 'Wire-Ded-B', ...credsB }, signal());
  await okx.refreshMarket(signal());

  // 1. 仅两个专户开仓：L205 必须为每个 UID 独立申报占仓
  const prevDed = await okx.previewOpen({
    totalNotionalUsd: 16_000, // 120 EWY -> A 60 + B 60
    sliceEwyNotionalUsd: 6_000,
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  await okx.executeOpen({ previewId: prevDed.previewId }, 'req-wire-pool-open-ded', 'sess-1', signal());

  const claims1 = mgr.okxL205Claims();
  assert.equal(claims1.accountClaims?.length, 2);
  const snap1 = l205.arbiter.snapshot();
  const okxExdivClaims = snap1.claims.filter(c => c.module === 'exdiv-arb' && c.venue === 'okx');
  const distinctRefs = new Set(okxExdivClaims.map(c => c.accountRef));
  assert.equal(distinctRefs.size, 2, 'L205 快照须为 2 个专户 UID 分别产出独立脱敏 accountRef 声明');
  assert.equal(okxExdivClaims.filter(c => c.symbol === OKX_EWY_SYMBOL).length, 2, '2 个专户均须独立申报 EWYUSDT 占仓');
  assert.equal(okxExdivClaims.filter(c => c.symbol === OKX_KORU_SYMBOL).length, 2, '2 个专户均须独立申报 KORUUSDT 占仓');
  assert.equal(JSON.stringify(snap1).includes(uidDedA), false, 'L205 对外快照严禁透出明文 UID A');
  assert.equal(JSON.stringify(snap1).includes(uidDedB), false, 'L205 对外快照严禁透出明文 UID B');
  for (const uid of [uidDedA, uidDedB]) {
    const conflictEwy = l205.arbiter.checkSymbolConflict('native-spread', 'okx', `okx:${uid}`, OKX_EWY_SYMBOL, { action: 'open' });
    assert.equal(conflictEwy.ok, false, `同 UID ${uid} 跨模块开仓 EWYUSDT 须被 L205 仲裁拦截`);
    const conflictKoru = l205.arbiter.checkSymbolConflict('native-spread', 'okx', `okx:${uid}`, OKX_KORU_SYMBOL, { action: 'open' });
    assert.equal(conflictKoru.ok, false, `同 UID ${uid} 跨模块开仓 KORUUSDT 须被 L205 仲裁拦截`);
  }
  const unrelatedCheck = l205.arbiter.checkSymbolConflict('native-spread', 'okx', `okx:${uidOther}`, OKX_EWY_SYMBOL, { action: 'open' });
  assert.equal(unrelatedCheck.ok, true, '未占用 UID 不得被误拦截');

  // 2. 仅专户持仓、native 尚未接入池时：native-accounts-assembly 不得误拦 native 账户修改
  const h = createHarness();
  t.after(() => h.dispose());
  const nativeDir = makeTempDir('tp-okx-wire-pool-nat-');
  t.after(() => removeTempDir(nativeDir));
  const venues = assembleNativeVenues({
    config: { port: 0, host: null, budget: { limitPerMinute: 1200 }, secretsFile: join(nativeDir, 'secrets.json') },
    secrets: { accounts: new Map(), feishu: null },
    dir: nativeDir,
    db: h.store.db,
    okxFetch: async (url, init) => {
      // verifyOkxAccount 内部用真实墙钟 Date.now() 校验服务器时差，临时对齐 fake.clock 并在返回后恢复
      const prevClock = fake.clock;
      fake.clock = Date.now();
      try {
        return await fake.fetch(url, init);
      } finally {
        fake.clock = prevClock;
      }
    },
    getExecutor: () => h.ex,
    getExdivArb: () => mgr,
    getPerpetual: () => null,
    notifyJobFault: () => {},
    log: () => {},
  });
  t.after(() => venues.stopAllAccounts());

  await venues.okxAccount!.update({ ...credsNative, accountMode: 'cross' });
  assert.equal(venues.okxAccount!.view().configured, true, '仅专户持仓时不得误拦未接入的 native 账户修改');

  // 3. 将 native 接入池并使 native 槽位进入 attention（KORU IOC 失败）-> native-accounts-assembly 必须拦截 409 account_busy
  const addedNat = await okx.addPoolAccount({ kind: 'native', label: 'Wire-Native-Slot' }, signal());
  assert.equal(addedNat.account.accountId, 'slot-native');
  fake.getAccount(uidNative)!.failNextKoruIoc = 5;
  await okx.refreshMarket(signal());
  const prevNat = await okx.previewOpen({
    totalNotionalUsd: 8_000,
    sliceEwyNotionalUsd: 6_000,
    accountIds: ['slot-native'],
    slippageBp: 35,
    maxChaseTicks: 5,
    maxRepostsPerSlice: 5,
    sliceIntervalSec: 0,
  }, signal());
  await okx.executeOpen({ previewId: prevNat.previewId }, 'req-wire-pool-nat-attn', 'sess-1', signal());
  const natClaim = mgr.okxL205Claims().accountClaims?.find(c => c.accountSource === 'native');
  assert.equal(natClaim?.attention, true, '前置条件：native 槽位须处于 attention');

  // 重新装配同目录实例避开单实例保存限频冷却，直接验证 native-accounts-assembly 的 beforeChange 反向护盾
  const venuesAfterAttn = assembleNativeVenues({
    config: { port: 0, host: null, budget: { limitPerMinute: 1200 }, secretsFile: join(nativeDir, 'secrets.json') },
    secrets: { accounts: new Map(), feishu: null },
    dir: nativeDir,
    db: h.store.db,
    okxFetch: async (url, init) => {
      const prevClock = fake.clock;
      fake.clock = Date.now();
      try {
        return await fake.fetch(url, init);
      } finally {
        fake.clock = prevClock;
      }
    },
    getExecutor: () => h.ex,
    getExdivArb: () => mgr,
    getPerpetual: () => null,
    notifyJobFault: () => {},
    log: () => {},
  });
  t.after(() => venuesAfterAttn.stopAllAccounts());

  await assert.rejects(
    () => venuesAfterAttn.okxAccount!.update({ ...credsNative, accountMode: 'cross' }),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    'native 槽位处于 attention 时 native-accounts-assembly 必须拦截修改（409 account_busy）',
  );
  await assert.rejects(
    () => venues.okxAccount!.remove({}),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
    'native 槽位处于 attention 时 native-accounts-assembly 必须拦截移除（409 account_busy）',
  );
});

test('二期 HTTP 池路由端到端（/accounts/add、/credentials、/update、/remove、/reconcile 带 accountId 及凭据报错脱敏）', async t => {
  const nowMs = Date.UTC(2026, 11, 22, 16, 0, 0);
  const pidTag = String(process.pid % 10_000).padStart(4, '0');
  const uidA = `89${pidTag}0201`;
  const uidB = `89${pidTag}0202`;
  const credsA1 = { apiKey: `http-pool-key-a1-${pidTag}`, apiSecret: `HTTP_SECRET_A1_${pidTag}_SUPER`, passphrase: `HttpPassA1_${pidTag}` };
  const credsA2 = { apiKey: `http-pool-key-a2-${pidTag}`, apiSecret: `HTTP_SECRET_A2_${pidTag}_ROTATED`, passphrase: `HttpPassA2_${pidTag}` };
  const credsB = { apiKey: `http-pool-key-b1-${pidTag}`, apiSecret: `HTTP_SECRET_B1_${pidTag}_SUPER`, passphrase: `HttpPassB1_${pidTag}` };

  const dir = makeTempDir('tp-okx-wire-pool-http-');
  const fake = new FakeOkxKoru(nowMs, {
    extraAccounts: [
      { uid: uidA, ...credsA1, posMode: 'net_mode' },
      { uid: uidA, ...credsA2, posMode: 'net_mode' },
      { uid: uidB, ...credsB, posMode: 'long_short_mode' },
    ],
  });
  fake.books[OKX_EWY_INST_ID] = { bid: '100.00', ask: '100.02', tickSz: '0.01', depthSize: '2000', tsOffsetMs: -100 };
  fake.books[OKX_KORU_INST_ID] = { bid: '50.000', ask: '50.020', tickSz: '0.001', depthSize: '2000', tsOffsetMs: -100 };
  fake.indexes[OKX_EWY_ULY] = { idxPx: '100.00', tsOffsetMs: -100 };
  fake.indexes[OKX_KORU_ULY] = { idxPx: '50.000', tsOffsetMs: -100 };

  const mgr = openExDivArb({
    dataDir: dir,
    okxFetchImpl: (url, init) => fake.fetch(url, init),
    now: () => fake.clock,
    log() {},
  });
  t.after(async () => { await mgr.drain(); removeTempDir(dir); });

  const h = createHarness();
  bindAccounts(h.ex);
  const reader = exdivArbTradeRequests(mgr.engine, mgr.okxKoru);
  for (const op of ['okx-account-update', 'okx-account-remove']) {
    assert.ok(reader.operations.includes(op), `exdivArbTradeRequests 须注册操作 ${op}`);
  }

  const server = createExecutorServer({
    executor: h.ex,
    accessToken: 'tok-pool-http',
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

  const cookie = await loginCookie(base, 'tok-pool-http');
  const getJson = (path: string) => fetch(`${base}${path}`, { headers: { cookie } });
  const postJson = (path: string, body: unknown = {}) => fetch(`${base}${path}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
    body: JSON.stringify(body),
  });

  // 1. POST /accounts/add（专户 A 与 B）
  const rAddA = await postJson('/api/exdiv-arb/okx-koru/accounts/add', { kind: 'dedicated', label: 'HTTP-A', ...credsA1 });
  assert.equal(rAddA.status, 200);
  const addABody = await rAddA.json() as { account: { accountId: string }; pool: { summary: { poolRevision: number } } };
  const idA = addABody.account.accountId;
  assert.equal(JSON.stringify(addABody).includes(uidA), false);
  assert.equal(JSON.stringify(addABody).includes(credsA1.apiSecret), false);

  const rAddB = await postJson('/api/exdiv-arb/okx-koru/accounts/add', { kind: 'dedicated', label: 'HTTP-B', ...credsB });
  assert.equal(rAddB.status, 200);
  const addBBody = await rAddB.json() as { account: { accountId: string }; pool: { summary: { poolRevision: number } } };
  const idB = addBBody.account.accountId;

  // 2. POST /accounts/credentials（同 UID 轮换成功；换不同 UID 拒接 409 okx_account_changed 且零密钥泄露）
  const rRotBad = await postJson('/api/exdiv-arb/okx-koru/accounts/credentials', { accountId: idA, ...credsB });
  assert.equal(rRotBad.status, 409);
  const rotBadText = await rRotBad.text();
  assert.equal((JSON.parse(rotBadText) as { code: string }).code, 'okx_account_changed');
  assert.equal(rotBadText.includes(credsB.apiSecret), false);
  assert.equal(rotBadText.includes(credsB.passphrase), false);

  const rRotOk = await postJson('/api/exdiv-arb/okx-koru/accounts/credentials', { accountId: idA, ...credsA2 });
  assert.equal(rRotOk.status, 200);

  // 3. POST /accounts/update（经版本化写入路径 + okx-account-update 幂等重放与冲突校验）
  const updReqId = '33333333-3333-4333-8333-333333333301';
  const updPayload = { requestId: updReqId, accountId: idB, label: 'HTTP-B-Renamed', maxEwySharesOverride: 880, enabled: false };
  const rUpd1 = await postJson('/api/trade-requests/v1/write/exdiv-arb/okx-koru/accounts/update', updPayload);
  assert.equal(rUpd1.status, 200);
  const updBody1 = await rUpd1.json() as { account: { label: string; maxEwySharesOverride: number; enabled: boolean } };
  assert.equal(updBody1.account.label, 'HTTP-B-Renamed');
  assert.equal(updBody1.account.maxEwySharesOverride, 880);
  assert.equal(updBody1.account.enabled, false);

  // 同 requestId 同载荷幂等重放 -> 200
  const rUpdReplay = await postJson('/api/trade-requests/v1/write/exdiv-arb/okx-koru/accounts/update', updPayload);
  assert.equal(rUpdReplay.status, 200);
  // 同 requestId 换载荷 -> 409 request_id_conflict
  const rUpdConflict = await postJson('/api/trade-requests/v1/write/exdiv-arb/okx-koru/accounts/update', {
    ...updPayload,
    maxEwySharesOverride: 700,
  });
  assert.equal(rUpdConflict.status, 409);
  assert.equal(((await rUpdConflict.json()) as { code: string }).code, 'request_id_conflict');

  const updStatus = await getJson(`/api/trade-requests/v1/status?domain=exdiv-arb&operation=okx-account-update&requestId=${updReqId}`);
  assert.equal(updStatus.status, 200);
  assert.equal(((await updStatus.json()) as { state: string }).state, 'accepted');

  // 4. POST /reconcile 带 accountId 与不带 accountId 的多号歧义校验
  const rRecAmbig = await postJson('/api/exdiv-arb/okx-koru/reconcile', {
    requestId: '33333333-3333-4333-8333-333333333302',
  });
  assert.equal(rRecAmbig.status, 400);
  assert.equal(((await rRecAmbig.json()) as { code: string }).code, 'account_id_required');

  const rRecWithId = await postJson('/api/exdiv-arb/okx-koru/reconcile', {
    requestId: '33333333-3333-4333-8333-333333333303',
    accountId: idA,
  });
  assert.equal(rRecWithId.status, 200);
  const recWithIdBody = await rRecWithId.json() as { accountId: string; resolved: boolean };
  assert.equal(recWithIdBody.accountId, idA);
  assert.equal(recWithIdBody.resolved, true);

  // 5. POST /accounts/remove（经版本化写入路径 + okx-account-remove 幂等重放）
  const remReqId = '33333333-3333-4333-8333-333333333304';
  const remPayload = { requestId: remReqId, accountId: idB };
  const rRem1 = await postJson('/api/trade-requests/v1/write/exdiv-arb/okx-koru/accounts/remove', remPayload);
  assert.equal(rRem1.status, 200);
  assert.equal(((await rRem1.json()) as { removedAccountId: string }).removedAccountId, idB);

  const rRemReplay = await postJson('/api/trade-requests/v1/write/exdiv-arb/okx-koru/accounts/remove', remPayload);
  assert.equal(rRemReplay.status, 200);

  const remStatus = await getJson(`/api/trade-requests/v1/status?domain=exdiv-arb&operation=okx-account-remove&requestId=${remReqId}`);
  assert.equal(remStatus.status, 200);
  assert.equal(((await remStatus.json()) as { state: string }).state, 'accepted');

  // 6. 凭据路由报错脱敏（redactCredentialError）：即便引擎异常文案意外回显了 apiKey/apiSecret/passphrase，HTTP 响应须彻底脱敏
  const leakySecret = 'LEAKY_SECRET_VAL_998877';
  const leakyPass = 'LEAKY_PASS_VAL_665544';
  const leakyKey = 'LEAKY_KEY_VAL_332211';
  const hRedact = createHarness();
  bindAccounts(hRedact.ex);
  const leakyOkx = {
    ...mgr.okxKoru!,
    async saveDedicatedAccount() {
      throw new ContractError(400, 'okx_denied', `dedicated echo ${leakyKey} / ${leakySecret} / ${leakyPass}`);
    },
    async addPoolAccount() {
      throw new ContractError(400, 'okx_denied', `upstream echo ${leakyKey} / ${leakySecret} / ${leakyPass}`);
    },
    async rotatePoolAccountCredentials() {
      throw new ContractError(400, 'okx_denied', `rotate echo ${leakyKey} / ${leakySecret} / ${leakyPass}`);
    },
  };
  const redactServer = createExecutorServer({
    executor: hRedact.ex,
    accessToken: 'tok-pool-redact',
    moduleHttp: registerModuleHttp([
      exdivArbHttp(mgr.engine, mgr.degradedReason, leakyOkx, null),
    ]),
    log() {},
  });
  const { base: redactBase } = await listenServer(redactServer);
  t.after(async () => {
    await closeServer(redactServer);
    hRedact.dispose();
  });

  const redactCookie = await loginCookie(redactBase, 'tok-pool-redact');
  for (const path of [
    '/api/exdiv-arb/okx-koru/account/dedicated',
    '/api/exdiv-arb/okx-koru/accounts/add',
    '/api/exdiv-arb/okx-koru/accounts/credentials',
  ]) {
    const r = await fetch(`${redactBase}${path}`, {
      method: 'POST',
      headers: { cookie: redactCookie, 'content-type': 'application/json', 'x-pa-executor': '1' },
      body: JSON.stringify({ accountId: idA, kind: 'dedicated', label: 'Redact', apiKey: leakyKey, apiSecret: leakySecret, passphrase: leakyPass }),
    });
    assert.equal(r.status, 400);
    const bodyText = await r.text();
    assert.equal(bodyText.includes(leakyKey), false, `${path} 报错不得泄露 apiKey`);
    assert.equal(bodyText.includes(leakySecret), false, `${path} 报错不得泄露 apiSecret`);
    assert.equal(bodyText.includes(leakyPass), false, `${path} 报错不得泄露 passphrase`);
    assert.ok(bodyText.includes('[redacted]'), `${path} 脱敏后应替换为 [redacted]`);
  }

  // 7. BE-P2-3：HTTP 入口向池管理接口传入未知字段必须返回 400 invalid_body
  const rUnkAdd = await postJson('/api/exdiv-arb/okx-koru/accounts/add', {
    kind: 'dedicated',
    label: 'Unk-HTTP',
    ...credsB,
    unknownExtra: 123,
  });
  assert.equal(rUnkAdd.status, 400);
  assert.equal(((await rUnkAdd.json()) as { code: string }).code, 'invalid_body');
});
