import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { addressOf } from '../src/core/secp256k1.ts';
import { autoEntryTerms } from '../src/exdiv-arb/calendar.ts';
import { createExDivAccounts, EXDIV_HL_ACCOUNT_FILE } from '../src/exdiv-arb/accounts.ts';
import {
  createDefaultBinanceAdapter, createExDivReplay as createExDivEngine, floorStep, roundTick, type ExDivBinanceAdapter, type LegFillOutcome,
} from '../src/exdiv-arb/executor.ts';
import { createHlXyzClient, formatHlPrice, formatHlSize, type HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import { createExDivMarketFeed, type ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { EXDIV_DB_FILE, openExDivStore } from '../src/exdiv-arb/store.ts';
import type { ExDivEvent, ExDivEventQuote, ExDivJob, ExDivLegQuote, ExDivPosition } from '../src/exdiv-arb/types.ts';
import { openExDivArb } from '../src/service/exdiv-arb.ts';

const TEST_AGENT_KEY = '0x' + '11'.repeat(32);
const TEST_AGENT_ADDR = addressOf(TEST_AGENT_KEY).toLowerCase();
const TEST_USER_ADDR = '0x' + '22'.repeat(20);

const OIL_BINDING: AccountBinding = {
  venue: 'binance',
  environment: 'mainnet',
  accountId: 'oil-bn-1',
  accountMode: 'standard',
  credentialVersion: 1,
};

function makeFakeFeed(nowFn: () => number): ExDivMarketFeed {
  const quotes = new Map<string, ExDivEventQuote>();
  const legQuote = (venue: 'binance' | 'hyperliquid-xyz', symbol: string, mid: number): ExDivLegQuote => ({
    venue,
    symbol,
    bid: mid * 0.9998,
    ask: mid * 1.0002,
    mid,
    markPrice: mid,
    fundingRate: 0,
    fundingIntervalHours: venue === 'binance' ? 8 : 1,
    nextFundingTimeMs: null,
    volume24hUsd: 80_000_000,
    openInterestUsd: 10_000_000,
    bids: [{ price: mid * 0.9998, size: 100_000 / mid }],
    asks: [{ price: mid * 1.0002, size: 100_000 / mid }],
    stepSize: '0.01',
    tickSize: '0.01',
    minQty: '0.01',
    minNotional: 5,
    szDecimals: venue === 'hyperliquid-xyz' ? 2 : null,
    hlAssetId: venue === 'hyperliquid-xyz' ? 110_001 : null,
    receivedAt: nowFn(),
  });
  const priceOf = (sym: string) => {
    if (sym === 'SOXSUSDT') return 6.85;
    if (sym === 'SOXLUSDT') return 34.2;
    if (sym === 'NVDUSDT') return 7.4;
    if (sym === 'NVDLUSDT') return 62.5;
    if (sym === 'xyz:URNM' || sym === 'URNMUSDT') return 48.0;
    return 25;
  };
  const build = (event: ExDivEvent): ExDivEventQuote => {
    const q: ExDivEventQuote = {
      eventId: event.id,
      leg1: legQuote(event.leg1.venue, event.leg1.symbol, priceOf(event.leg1.symbol)),
      leg2: legQuote(event.leg2.venue, event.leg2.symbol, priceOf(event.leg2.symbol)),
      fetchedAt: nowFn(),
      stale: false,
      error: null,
    };
    quotes.set(event.id, q);
    return q;
  };
  return {
    async refreshEvents(events) {
      const m = new Map<string, ExDivEventQuote>();
      for (const e of events.filter(x => x.enabled)) m.set(e.id, build(e));
      return m;
    },
    async fetchEventQuote(event) { return build(event); },
    getCachedQuote: id => quotes.get(id) ?? null,
    async resolveHlXyzAsset() { return { assetId: 110_001, szDecimals: 2 }; },
    async resolveBinanceRule() { return { stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5 }; },
  };
}

function makeFakeHlClient(overrides?: Partial<HlXyzClient>): HlXyzClient {
  return {
    async info(body) {
      if (body.type === 'userRole') {
        if (String(body.user).toLowerCase() === TEST_AGENT_ADDR) return { role: 'agent', data: { user: TEST_USER_ADDR } };
        return { role: 'user' };
      }
      if (body.type === 'extraAgents') {
        return [{ address: TEST_AGENT_ADDR, validUntil: Date.now() + 86_400_000 * 30 }];
      }
      return {};
    },
    async placeIocOrder(params) {
      return { outcome: 'filled', filledQty: String(params.size), avgPrice: String(params.price), remoteOrderId: 'hl-1', error: null };
    },
    async reconcileOrder(params) {
      return { outcome: 'filled', filledQty: params.requestedQty, avgPrice: '48', remoteOrderId: 'hl-1', error: null };
    },
    async cancelByCloid() { return true; },
    async readClearinghouse() { return { accountValueUsd: 5000, withdrawableUsd: 4000, positions: [] }; },
    ...overrides,
  };
}

test('SQLite 高版本 fail-closed 拒绝打开以防损坏数据', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-ver-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, EXDIV_DB_FILE));
  db.exec('PRAGMA user_version = 99;');
  db.close();
  assert.throws(() => openExDivStore(dir), /版本 99 高于当前程序支持的版本/);
});

test('Hyperliquid 价格与数量格式化符合 5 有效数字与 6 - szDecimals 约束', () => {
  assert.equal(formatHlPrice(48.123456, 2, 'short'), '48.123');
  assert.equal(formatHlPrice(48.123456, 2, 'long'), '48.124');
  assert.equal(formatHlPrice(0.1234567, 2, 'short'), '0.1234'); // maxDecimals = 6 - 2 = 4
  assert.equal(formatHlSize(12.349, 2), '12.34');
});

test('L207 凭据磁盘删除立即失效，且跨模块 HL signer 撞车返回 409', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-acct-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hlClient = makeFakeHlClient();

  // signer 冲突被拦截
  const conflictMgr = createExDivAccounts({
    dataDir: dir,
    hlClient,
    otherWallets: () => [TEST_AGENT_ADDR],
  });
  await assert.rejects(
    () => conflictMgr.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'hl_signer_conflict',
  );

  // 正常保存后删除文件，内存缓存必须立即清空（L207）
  const mgr = createExDivAccounts({ dataDir: dir, hlClient });
  const saved = await mgr.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, new AbortController().signal);
  assert.equal(saved.status, 'ready');
  assert.ok(mgr.resolveHl());
  unlinkSync(join(dir, EXDIV_HL_ACCOUNT_FILE));
  assert.equal(mgr.resolveHl(), null);
  assert.equal(mgr.view('oil').hyperliquidXyz.configured, false);
});

test('Shadow 模拟盘开仓、平仓与幂等重放，以及只读令牌 403 边界', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-shadow-'));
  const nowMs = Date.UTC(2026, 11, 28, 22, 0, 0);
  const store = openExDivStore(dir, () => nowMs);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const feed = makeFakeFeed(() => nowMs);
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({ dataDir: dir, hlClient });
  const engine = createExDivEngine({ store, feed, accounts, hlClient, now: () => nowMs });

  const prv = await engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'shadow' }, new AbortController().signal);
  const reqId = '11111111-1111-4111-8111-111111111111';
  const res1 = await engine.executeOpen({ requestId: reqId, previewId: prv.previewId }, reqId, 'sess-1', new AbortController().signal) as { job: { id: string; status: string }; position: { id: string; status: string } };
  assert.equal(res1.job.status, 'completed');
  assert.equal(res1.position.status, 'open');

  // 同一 requestId + 相同参数幂等重放不重复下单；修改参数复用同一 requestId 返回 409 request_reused
  const resReplay = await engine.executeOpen({ requestId: reqId, previewId: prv.previewId }, reqId, 'sess-1', new AbortController().signal) as { job: { id: string } };
  assert.equal(resReplay.job.id, res1.job.id);
  await assert.rejects(
    () => engine.executeOpen({ requestId: reqId, previewId: 'different-preview' }, reqId, 'sess-1', new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
  );

  // TradeRequestStatusReader 返回 accepted
  const reader = exdivArbTradeRequests(engine);
  const statusRes = await reader.read({ domain: 'exdiv-arb', operation: 'open', requestId: reqId }, { subject: 'sess-1', signal: new AbortController().signal });
  assert.equal(statusRes.state, 'accepted');

  // 只读令牌访问 GET /api/exdiv-arb/state 返回脱敏投影 200，访问 POST 返回 403
  const http = exdivArbHttp(engine);
  const stateRoute = http.routes.find(r => r.path === '/api/exdiv-arb/state')!;
  const roState = await stateRoute.handle({
    access: 'read-token',
    url: new URL('http://127.0.0.1/api/exdiv-arb/state'),
    method: 'GET',
    params: [],
    signal: new AbortController().signal,
    readJson: async () => ({}),
    guardReply: () => {},
  });
  assert.ok('status' in roState && roState.status === 200);
  const roText = JSON.stringify('body' in roState ? roState.body : {});
  assert.equal(roText.includes('oilBinanceLabel'), false);
  const openRoute = http.routes.find(r => r.path === '/api/exdiv-arb/open')!;
  await assert.rejects(
    () => Promise.resolve(openRoute.handle({
      access: 'read-token',
      url: new URL('http://127.0.0.1/api/exdiv-arb/open'),
      method: 'POST',
      params: [],
      signal: new AbortController().signal,
      readJson: async () => ({}),
      guardReply: () => {},
    })),
    (err: unknown) => err instanceof ContractError && err.status === 403,
  );

  // 平仓完成
  const closePrv = await engine.previewClose({ positionId: res1.position.id }, new AbortController().signal);
  const closeRes = await engine.executeClose({ requestId: '22222222-2222-4222-8222-222222222222', previewId: closePrv.previewId }, '22222222-2222-4222-8222-222222222222', 'sess-1', new AbortController().signal) as { position: { status: string } };
  assert.equal(closeRes.position.status, 'closed');
});

test('豁免名单可在设置中增删，已有事件与实盘自动规则门禁立即按新名单判定', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-exempt-'));
  const nowMs = Date.UTC(2026, 11, 28, 22, 0, 0);
  const store = openExDivStore(dir, () => nowMs);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const feed = makeFakeFeed(() => nowMs);
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({ dataDir: dir, hlClient });
  const engine = createExDivEngine({ store, feed, accounts, hlClient, now: () => nowMs });
  const nvdId = 'seed-b-nvd-nvdl-2026-12-29';
  const liveRule = { eventId: nvdId, expectedEntryTerms: autoEntryTerms(store.getEvent(nvdId)!), enabled: true, mode: 'live', sliceNotionalUsd: 100, maxTotalNotionalUsd: 100 };

  assert.equal(store.getSettings().exemptSymbols.length, 11);
  assert.equal(store.getEvent(nvdId)?.exemptionStatus, 'unverified');
  assert.throws(() => engine.saveAutoRule(liveRule, 'req-rule-1', 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.code === 'unverified_exemption_required');

  // 非法合约拒绝且不改版本
  assert.throws(() => engine.saveSettings({ expectedRevision: 1, settings: { exemptSymbols: ['xyz:NVDA'] } }, 'req-ex-bad', 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.status === 400);
  const saved = engine.saveSettings({
    expectedRevision: 1,
    settings: { exemptSymbols: [...store.getSettings().exemptSymbols, 'nvd', 'NVDLUSDT', 'NVDUSDT'] },
  }, 'req-ex-1', 'sess-1');
  assert.equal(saved.exemptSymbols.length, 13);
  assert.equal(store.getEvent(nvdId)?.exemptionStatus, 'verified');
  assert.equal(engine.stateView().events.find(r => r.event.id === nvdId)?.event.exemptionStatus, 'verified');
  engine.saveAutoRule(liveRule, 'req-rule-2', 'sess-1');

  // 移出名单后立即恢复未核实，且不影响路径 C
  engine.saveSettings({ expectedRevision: saved.revision, settings: { exemptSymbols: 'SOXSUSDT, SOXLUSDT' } }, 'req-ex-2', 'sess-1');
  assert.equal(store.getEvent(nvdId)?.exemptionStatus, 'unverified');
  assert.equal(store.getEvent('seed-b-sqqq-tqqq-2026-12-23')?.exemptionStatus, 'unverified');
  assert.equal(store.getEvent('seed-b-soxs-soxl-2026-12-29')?.exemptionStatus, 'verified');
  assert.equal(store.getEvent('seed-c-ewy-2026-12-15')?.exemptionStatus, 'not_applicable');
});

test('实盘双腿编排：豁免未核实门禁、L205 外部冲突、Leg1 部分成交按比例对冲、Leg2 失败转人工保锁与人工解除', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-live-'));
  const nowMs = Date.UTC(2026, 11, 22, 22, 0, 0);
  const store = openExDivStore(dir, () => nowMs);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const feed = makeFakeFeed(() => nowMs);
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({
    dataDir: dir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: 'oil-key-12345678901234', apiSecret: 'oil-sec-12345678901234' },
    hlClient,
  });

  const alerts: { category: string; text: string }[] = [];
  const placed: { symbol: string; quantity: string; clientOrderId: string }[] = [];
  let externalConflicts: string[] = [];
  let binanceBehavior: (symbol: string, qty: string, attemptClientId: string) => LegFillOutcome = (_s, qty) => ({
    status: 'filled', filledQty: qty, avgPrice: '10', remoteOrderId: 'bn-1', error: null,
  });

  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(params) {
      placed.push({ symbol: params.symbol, quantity: params.quantity, clientOrderId: params.clientOrderId });
      return binanceBehavior(params.symbol, params.quantity, params.clientOrderId);
    },
    async queryOrder() {
      return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
    },
  };

  const engine = createExDivEngine({
    store,
    feed,
    accounts,
    hlClient,
    binanceAdapter,
    now: () => nowMs,
    externalOilConflicts: () => externalConflicts,
    notify: (category, text) => alerts.push({ category, text }),
  });

  // 切换到 live 模式
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'req-set-live', 'sess-1');

  // 1. 外部 L205 冲突拦截预览
  externalConflicts = ['SOXSUSDT 正在被原生跨所占用'];
  await assert.rejects(
    () => engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.code === 'l205_conflict',
  );
  externalConflicts = [];

  // 2. 豁免未核实标的（NVD/NVDL）未勾选 confirmUnverifiedExemption 拒绝执行
  const nvdPrv = await engine.previewOpen({ eventId: 'seed-b-nvd-nvdl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal);
  assert.equal(nvdPrv.requiresUnverifiedConfirm, true);
  await assert.rejects(
    () => engine.executeOpen({ requestId: 'req-nvd-no-confirm', previewId: nvdPrv.previewId, confirmUnverifiedExemption: false }, 'req-nvd-no-confirm', 'sess-1', new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.code === 'unverified_exemption_required',
  );

  // 2b. 预览时已核实，执行前名单被缩小 → 旧预览不得绕过人工确认
  const sqqqPrv = await engine.previewOpen({ eventId: 'seed-b-sqqq-tqqq-2026-12-23', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal);
  assert.equal(sqqqPrv.requiresUnverifiedConfirm, false);
  const fullList = store.getSettings().exemptSymbols;
  const shrunk = engine.saveSettings({ expectedRevision: 2, settings: { exemptSymbols: fullList.filter(s => s !== 'SQQQUSDT') } }, 'req-shrink', 'sess-1');
  const placedBefore = placed.length;
  await assert.rejects(
    () => engine.executeOpen({ requestId: 'req-sqqq-stale', previewId: sqqqPrv.previewId }, 'req-sqqq-stale', 'sess-1', new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.code === 'unverified_exemption_required',
  );
  assert.equal(placed.length, placedBefore);
  engine.saveSettings({ expectedRevision: shrunk.revision, settings: { exemptSymbols: fullList } }, 'req-restore', 'sess-1');

  // 3. Leg 1 部分成交（50%）→ Leg 2 按 50% 实际成交名义对冲，并且 L205 busySymbols 与 oilSwitchBlockers 生效
  binanceBehavior = (symbol, qty) => {
    if (symbol === 'SOXSUSDT') {
      const half = (Number(qty) * 0.5).toFixed(2);
      return { status: 'partial', filledQty: half, avgPrice: '6.85', remoteOrderId: 'bn-l1', error: null };
    }
    return { status: 'filled', filledQty: qty, avgPrice: '34.2', remoteOrderId: 'bn-l2', error: null };
  };
  const prv1 = await engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 685, mode: 'live' }, new AbortController().signal);
  // 预计 Leg 1 = 100 股，成交 50 股（$342.5）→ Leg 2 应为 ~10 股（约原预览 20 股的一半）
  const r1 = await engine.executeOpen({ requestId: 'req-partial-1', previewId: prv1.previewId }, 'req-partial-1', 'sess-1', new AbortController().signal) as { job: { status: string; legs: { filledQty: string; requestedQty: string }[] }; position: { status: string } };
  assert.equal(r1.job.status, 'completed');
  assert.equal(r1.position.status, 'open');
  assert.ok(Number(r1.job.legs[1]!.requestedQty) < Number(prv1.leg2.quantity) * 0.6);
  assert.ok(engine.busyBinanceSymbols().has('SOXSUSDT'));
  assert.ok(engine.busyBinanceSymbols().has('SOXLUSDT'));
  assert.ok(engine.oilSwitchBlockers().length > 0);

  // 4. Leg 2 连续拒绝 → 转 attention + 发送 critical 告警 + 保留 L205 锁 → 人工解除后释锁
  placed.length = 0;
  binanceBehavior = (symbol, qty) => {
    if (symbol === 'SOXSUSDT') return { status: 'filled', filledQty: qty, avgPrice: '6.85', remoteOrderId: 'bn-ok', error: null };
    return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'insufficient margin' };
  };
  const prv2 = await engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal);
  const r2 = await engine.executeOpen({ requestId: 'req-hedge-fail', previewId: prv2.previewId }, 'req-hedge-fail', 'sess-1', new AbortController().signal) as { job: { status: string }; position: { id: string; status: string } };
  assert.equal(r2.job.status, 'attention');
  assert.equal(r2.position.status, 'attention');
  // Leg 2 尝试了 2 次且更换了不同的 clientOrderId
  const leg2Calls = placed.filter(p => p.symbol === 'SOXLUSDT');
  assert.equal(leg2Calls.length, 2);
  assert.notEqual(leg2Calls[0]!.clientOrderId, leg2Calls[1]!.clientOrderId);
  assert.ok(alerts.some(a => a.category === 'exdiv-arb-fault'));

  const dismissed = await engine.dismissPosition(r2.position.id, 'req-dismiss-1', 'sess-1', '已手工补单');
  assert.equal(dismissed.status, 'closed');
});

test('自动规则：切价前窗口内自动建仓，除息切价后延迟自动平仓', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-auto-'));
  let clock = Date.UTC(2026, 11, 28, 23, 0, 0); // 距 2026-12-29 01:00 UTC 切价 2 小时（120 分钟）
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const feed = makeFakeFeed(() => clock);
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({ dataDir: dir, hlClient });
  const engine = createExDivEngine({ store, feed, accounts, hlClient, now: () => clock });

  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'shadow' } }, 'req-s1', 'sess-1');
  engine.saveAutoRule({
    eventId: 'seed-b-soxs-soxl-2026-12-29',
    expectedEntryTerms: autoEntryTerms(store.getEvent('seed-b-soxs-soxl-2026-12-29')!),
    enabled: true,
    mode: 'shadow',
    entryLeadMinutes: 180,
    entryStopBeforeMinutes: 5,
    minNetYieldBp: 40,
    maxNegFundingBp: 50,
    sliceNotionalUsd: 500,
    maxTotalNotionalUsd: 500,
    exitAfterCutoffMinutes: 15,
  }, 'req-r1', 'sess-1');

  await engine.refreshQuotes(new AbortController().signal);
  await engine.evaluateAutoRules(new AbortController().signal);
  assert.equal(store.listActivePositions().length, 1);

  // 时间推进到除息切价后 20 分钟 → 自动平仓
  clock = Date.UTC(2026, 11, 29, 1, 20, 0);
  await engine.refreshQuotes(new AbortController().signal);
  await engine.evaluateAutoRules(new AbortController().signal);
  assert.equal(store.listActivePositions().length, 0);
  assert.equal(store.listPositions()[0]!.status, 'closed');
});

test('HlXyzClient 核单按 cloid 匹配成交记录并正确签名', async () => {
  const cloid = '0x' + 'ab'.repeat(16);
  const fakeFetch: typeof fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
    if (body.type === 'orderStatus') {
      return new Response(JSON.stringify({ status: 'order', order: { status: 'filled', order: { coin: 'xyz:URNM', oid: 999, origSz: '10', cloid } } }), { status: 200 });
    }
    if (body.type === 'userFillsByTime') {
      return new Response(JSON.stringify([{ coin: 'xyz:URNM', cloid, oid: 999, sz: '10', px: '48.25' }]), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }) as typeof fetch;

  const client = createHlXyzClient({ fetchImpl: fakeFetch });
  const res = await client.reconcileOrder({
    key: { address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY, agent: TEST_AGENT_ADDR, validUntil: Date.now() + 60_000 },
    coin: 'xyz:URNM',
    cloid,
    sinceMs: Date.now() - 5_000,
    requestedQty: '10',
    signal: new AbortController().signal,
  });
  assert.equal(res.outcome, 'filled');
  assert.equal(res.filledQty, '10');
  assert.equal(res.avgPrice, '48.25');
});

test('Hyperliquid IOC 的 9.99/10 是部分成交，未终结、截断或数量冲突均不可当作全成', async () => {
  const cloid = '0x' + 'ef'.repeat(16);
  const key = { address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY, agent: TEST_AGENT_ADDR, validUntil: Date.now() + 60_000 };
  let st = 'canceled', truncated = false, last = '0.09', remaining = '0.01';
  let receipt: Record<string, unknown> = {};
  const client = createHlXyzClient({ fetchImpl: async (_url, init) => {
    const body = JSON.parse(String(init?.body));
    if (body.type === 'orderStatus') {
      return Response.json({ status: 'order', order: { status: st, order: { coin: 'xyz:URNM', oid: 42, origSz: '10', sz: remaining, cloid } } });
    }
    if (body.type === 'userFillsByTime') {
      const fills = ['9.9', last].map(sz => ({ coin: 'xyz:URNM', cloid, oid: 42, sz, px: '25' }));
      return Response.json(truncated ? [...fills, ...Array(1998).fill({ oid: 77 })] : fills);
    }
    return Response.json({ status: 'ok', response: { data: { statuses: [{ filled: { totalSz: '9.99', avgPx: '25', oid: 42, ...receipt } }] } } });
  } });
  const args = { key, cloid, coin: 'xyz:URNM', signal: new AbortController().signal };
  const place = () => client.placeIocOrder({ ...args, side: 'short', price: 25, size: 10, reduceOnly: false, assetId: 110001, szDecimals: 2 });
  const placed = await place();
  assert.deepEqual([placed.outcome, placed.filledQty], ['partial', '9.99']);
  for (receipt of [{ coin: 'xyz:SOXS' }, { cloid: '0x' + 'ab'.repeat(16) }]) {
    assert.equal((await place()).outcome, 'uncertain');
  }
  const query = () => client.reconcileOrder({ ...args, requestedQty: '10', sinceMs: Date.now() - 5_000 });
  const checked = await query();
  assert.deepEqual([checked.outcome, checked.filledQty], ['partial', '9.99']);
  st = 'open';
  assert.equal((await query()).outcome, 'uncertain');
  st = 'canceled';
  truncated = true;
  assert.equal((await query()).outcome, 'uncertain');
  truncated = false;
  last = '0.11';
  assert.equal((await query()).outcome, 'uncertain');
  last = '0.08';
  assert.equal((await query()).outcome, 'uncertain');
  last = '0.1';
  remaining = '0';
  st = 'filled';
  assert.equal((await query()).outcome, 'filled');
  remaining = '0.01';
  assert.equal((await query()).outcome, 'uncertain');
});

test('路径 C 核单逐笔绑定原单和合约，矛盾明细不计入可对冲成交，撤单也须证明原单零成交', async () => {
  const coin = 'xyz:URNM', cloid = '0x' + 'ef'.repeat(16), other = '0x' + 'ab'.repeat(16);
  const key = { address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY, agent: TEST_AGENT_ADDR, validUntil: Date.now() + 60_000 };
  const query = async (order: Record<string, unknown>, fills: Record<string, unknown>[]) => {
    const client = createHlXyzClient({ fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      if (body.type === 'orderStatus') {
        assert.equal(body.oid, cloid);
        return Response.json({ status: 'order', order: { status: 'canceled', order } });
      }
      assert.equal(body.type, 'userFillsByTime');
      return Response.json(fills);
    } });
    return client.reconcileOrder({ key, coin, cloid, requestedQty: '10', sinceMs: Date.now() - 5_000, signal });
  };
  const original = { coin, oid: 42, cloid, origSz: '10', sz: '0.01' };
  const f1 = { coin, cloid, oid: 42, sz: '9.9', px: '25' };
  const f2 = { coin, oid: '42', sz: '0.09', px: '25' };
  const unrelated = { ...f1, cloid: other, oid: 43 };
  const valid = await query(original, [unrelated, f1, f2]);
  assert.deepEqual([valid.outcome, valid.filledQty, valid.remoteOrderId], ['partial', '9.99', '42']);
  for (const conflict of [{ oid: 43 }, { cloid: other }, { coin: 'xyz:SOXS' }, { coin: undefined }]) {
    const result = await query(original, [f1, { ...f2, cloid, ...conflict }]);
    assert.deepEqual([result.outcome, result.filledQty], ['uncertain', '0'], JSON.stringify(conflict));
    const extra = await query(original, [f1, f2, { ...f1, ...conflict }]);
    assert.equal(extra.outcome, 'uncertain', '累计数已对上时也不能忽略矛盾明细');
  }
  const canceled = { ...original, sz: '10.000' };
  assert.equal((await query(canceled, [unrelated])).outcome, 'canceled');
  for (const conflict of [{ cloid: other }, { cloid: null }, { coin: 'xyz:SOXS' }, { coin: undefined }, { origSz: '11' }]) {
    assert.equal((await query({ ...original, ...conflict }, [f1, f2])).outcome, 'uncertain');
    assert.equal((await query({ ...canceled, ...conflict }, [])).outcome, 'uncertain');
  }
  for (const wrong of [{ sz: '10.01' }, { origSz: '9', sz: '9' }, { sz: '9.9999999999999' }]) {
    assert.equal((await query({ ...canceled, ...wrong }, [])).outcome, 'uncertain');
  }
});

test('#280 Hyperliquid 满页先采证，父子窗只计一次，坏页、缺号与同 tid 冲突不作查无或终态', async () => {
  const coin = 'xyz:URNM', cloid = '0x' + 'ab'.repeat(16);
  const key = { address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY, agent: TEST_AGENT_ADDR, validUntil: Date.now() + 60_000 };
  const fill = { tid: 1, cloid, oid: 777, coin, sz: '3.5', px: '48.2' };
  const other = { ...fill, coin: 'xyz:OTHER', oid: 778, cloid: '0x' + 'cd'.repeat(16) };
  const full = (...first: unknown[]) => [...first, ...Array.from({ length: 2000 - first.length }, (_, i) => ({ ...other, tid: i + 10 }))];
  const check = async (pages: unknown[], known = false) => {
    let reads = 0;
    const client = createHlXyzClient({ fetchImpl: async (_url, init) => {
      const { type } = JSON.parse(String(init?.body));
      if (type === 'orderStatus') return Response.json(known
        ? { status: 'order', order: { status: 'canceled', order: { coin, cloid, oid: 777, origSz: '10', sz: '6.5' } } }
        : { status: 'unknownOid' });
      if (type === 'frontendOpenOrders') return Response.json([]);
      assert.equal(type, 'userFillsByTime');
      const page = pages[reads++];
      if (page instanceof Error) throw page;
      return Response.json(page);
    } });
    const result = await client.reconcileOrder({ key, coin, cloid, sinceMs: Date.now() - 5000, requestedQty: '10', signal });
    assert.ok(reads <= 12);
    return result;
  };
  const bad = { tid: 2, oid: 333, sz: '1', px: '25' };
  assert.equal((await check([[]])).notFound, true);
  assert.equal((await check([full(bad), [], []])).notFound, undefined);
  const anonymous = { ...fill, tid: undefined };
  const larger = { ...fill, tid: '1', sz: '6' };
  for (const pages of [
    [full(fill, bad), [], []], [full(fill, null), [], []], [full(fill), {}, []],
    [full(fill), [fill], new Error('subwindow timeout')], [full(anonymous), [anonymous], [fill]],
    [[fill, other]], [[other, fill]], [[fill, { ...fill, px: 'broken' }]], [[anonymous, anonymous]],
    [[fill, larger]], [[larger, fill]], [[fill, anonymous]],
  ]) {
    for (const known of [false, true]) {
      const result = await check(pages, known);
      assert.deepEqual([result.outcome, result.notFound, result.filledQty, result.remoteOrderId],
        ['uncertain', undefined, '3.5', '777'], result.error ?? '');
    }
  }
  for (const known of [false, true]) {
    for (const [pages, lowerBound] of [
      [[full(fill), [fill, { ...anonymous, sz: '0.5' }], []], '4'],
      [[[fill, larger, { ...anonymous, sz: '6' }]], '3.5'],
      [[[larger, { ...anonymous, sz: '6' }, fill]], '3.5'],
      [[full(larger), [fill, { ...anonymous, sz: '6' }], []], '3.5'],
      [[full(fill, larger), [{ ...anonymous, sz: '6' }], []], '3.5'],
      [[full(fill), [larger], [{ ...anonymous, sz: '6' }]], '3.5'],
      [[full(fill), [{ ...anonymous, sz: '6' }], [larger]], '3.5'],
    ] as [unknown[], string][]) {
      const result = await check(pages, known);
      assert.deepEqual([result.outcome, result.notFound, result.filledQty, result.remoteOrderId],
        ['uncertain', undefined, lowerBound, '777'], result.error ?? '');
    }
  }
  const rows = full(fill);
  const distinct = await check([[fill, { ...fill, tid: 20 }]]);
  assert.deepEqual([distinct.outcome, distinct.filledQty], ['uncertain', '7']);
  const missing = await check([rows, rows, [fill], rows.slice(1), []], true);
  assert.deepEqual([missing.outcome, missing.filledQty, missing.notFound], ['uncertain', '3.5', undefined]);
  const nested = await check([rows, rows, [], rows.slice(0, 1000), rows.slice(1000)], true);
  assert.deepEqual([nested.outcome, nested.filledQty], ['partial', '3.5']);
  const repeated = await check([rows, rows.slice(0, 1000), [{ ...fill, oid: '777', sz: '3.50' }, ...rows.slice(1000)]], true);
  assert.deepEqual([repeated.outcome, repeated.filledQty], ['partial', '3.5']);
});

test('HlXyzClient 核单严格遵守 L093：unknownOid、2000 截断成交与 origSz>sz 零成交均保持 uncertain', async () => {
  const cloid = '0x' + 'cd'.repeat(16);
  const baseKey = { address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY, agent: TEST_AGENT_ADDR, validUntil: Date.now() + 60_000 };

  // 1. unknownOid → uncertain
  const unknownClient = createHlXyzClient({
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (body.type === 'orderStatus') return new Response(JSON.stringify({ status: 'unknownOid' }), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch,
  });
  const rUnknown = await unknownClient.reconcileOrder({
    key: baseKey, coin: 'xyz:URNM', cloid, sinceMs: Date.now() - 5_000, requestedQty: '10', signal: new AbortController().signal,
  });
  assert.equal(rUnknown.outcome, 'uncertain');

  // 2. fills 达 2000 截断上限 → uncertain
  const truncClient = createHlXyzClient({
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (body.type === 'orderStatus') {
        return new Response(JSON.stringify({ status: 'order', order: { status: 'canceled', order: { coin: 'xyz:URNM', oid: 101, origSz: '10', sz: '10', cloid } } }), { status: 200 });
      }
      return new Response(JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ cloid: '0x0', oid: 5000 + i, sz: '1', px: '1' }))), { status: 200 });
    }) as typeof fetch,
  });
  const rTrunc = await truncClient.reconcileOrder({
    key: baseKey, coin: 'xyz:URNM', cloid, sinceMs: Date.now() - 5_000, requestedQty: '10', signal: new AbortController().signal,
  });
  assert.equal(rTrunc.outcome, 'uncertain');

  // 3. canceled 但 origSz > sz 且 fills 为空 → uncertain（不误判为未成交撤单）
  const partialLeakClient = createHlXyzClient({
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (body.type === 'orderStatus') {
        return new Response(JSON.stringify({ status: 'order', order: { status: 'canceled', order: { coin: 'xyz:URNM', oid: 102, origSz: '10', sz: '4', cloid } } }), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch,
  });
  const rLeak = await partialLeakClient.reconcileOrder({
    key: baseKey, coin: 'xyz:URNM', cloid, sinceMs: Date.now() - 5_000, requestedQty: '10', signal: new AbortController().signal,
  });
  assert.equal(rLeak.outcome, 'uncertain');
});

test('createDefaultBinanceAdapter 并发双账户凭据零串扰，queryOrder 正确传递 limitPrice 且 -2013 返回 uncertain', async () => {
  const seenKeys: Record<string, string> = {};
  const fakeFetch: typeof fetch = (async (input, init) => {
    const url = String(input);
    const headers = init?.headers as Record<string, string> | undefined;
    const apiKey = headers?.['X-MBX-APIKEY'] ?? headers?.['x-mbx-apikey'] ?? '';
    if (url.includes('/fapi/v1/exchangeInfo')) {
      return new Response(JSON.stringify({
        symbols: [
          {
            symbol: 'SOXSUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT',
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: '0.01' },
              { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          },
        ],
      }), { status: 200 });
    }
    if (url.includes('/fapi/v1/order') && init?.method === 'GET') {
      const origCid = new URL(url).searchParams.get('origClientOrderId') ?? '';
      seenKeys[origCid] = apiKey;
      if (origCid === 'exdMissingOid01') {
        return new Response(JSON.stringify({ code: -2013, msg: 'Order does not exist.' }), { status: 400 });
      }
      return new Response(JSON.stringify({
        orderId: 888, clientOrderId: origCid,
        symbol: 'SOXSUSDT', side: 'SELL', type: 'LIMIT', timeInForce: 'IOC',
        price: '6.80', positionSide: 'BOTH', reduceOnly: false,
        status: origCid === 'exdWorking' ? 'PARTIALLY_FILLED' : 'FILLED',
        origQty: '10', executedQty: origCid === 'exdWorking' ? '4' : '10', avgPrice: '6.85',
        updateTime: 1_700_000_000_000,
      }), { status: 200 });
    }
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const adapter = createDefaultBinanceAdapter(fakeFetch, () => 1_700_000_000_000);
  const bindingA: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: 'acct-a', accountMode: 'standard', credentialVersion: 1 };
  const bindingB: AccountBinding = { venue: 'binance', environment: 'mainnet', accountId: 'acct-b', accountMode: 'standard', credentialVersion: 2 };

  const [resA, resB, resMissing] = await Promise.all([
    adapter.queryOrder({
      binding: bindingA, credentials: { apiKey: 'key-AAA', apiSecret: 'sec-AAA' },
      symbol: 'SOXSUSDT', side: 'short', reduceOnly: false, quantity: '10', limitPrice: '6.80',
      clientOrderId: 'exdCidAccountA1', remoteOrderId: null, signal: new AbortController().signal,
    }),
    adapter.queryOrder({
      binding: bindingB, credentials: { apiKey: 'key-BBB', apiSecret: 'sec-BBB' },
      symbol: 'SOXSUSDT', side: 'short', reduceOnly: false, quantity: '10', limitPrice: '6.80',
      clientOrderId: 'exdCidAccountB1', remoteOrderId: null, signal: new AbortController().signal,
    }),
    adapter.queryOrder({
      binding: bindingA, credentials: { apiKey: 'key-AAA', apiSecret: 'sec-AAA' },
      symbol: 'SOXSUSDT', side: 'short', reduceOnly: false, quantity: '10', limitPrice: '6.80',
      clientOrderId: 'exdMissingOid01', remoteOrderId: null, signal: new AbortController().signal,
    }),
  ]);
  assert.equal(resA.status, 'filled');
  assert.equal(resB.status, 'filled');
  assert.equal(seenKeys['exdCidAccountA1'], 'key-AAA');
  assert.equal(seenKeys['exdCidAccountB1'], 'key-BBB');
  assert.equal(resMissing.status, 'uncertain');
  const working = await adapter.queryOrder({
    binding: bindingA, credentials: { apiKey: 'key-AAA', apiSecret: 'sec-AAA' },
    symbol: 'SOXSUSDT', side: 'short', reduceOnly: false, quantity: '10', limitPrice: '6.80',
    clientOrderId: 'exdWorking', remoteOrderId: null, signal: new AbortController().signal,
  });
  assert.equal(working.status, 'uncertain');
  assert.equal(working.filledQty, '4');
});

test('部分平仓保留 open 状态与 L205 锁、启动崩溃恢复与确定性 4xx 落盘 rejected 避免前端死锁', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-edge-'));
  const nowMs = Date.UTC(2026, 11, 28, 22, 0, 0);
  const store = openExDivStore(dir, () => nowMs);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const feed = makeFakeFeed(() => nowMs);
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({
    dataDir: dir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: 'oil-key-12345678901234', apiSecret: 'oil-sec-12345678901234' },
    hlClient,
    activeLiveGuard: () => '存在活跃实盘持仓',
  });

  // 活跃实盘期间拒绝修改/重置凭据（409 account_busy）
  await assert.rejects(
    () => accounts.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
  );
  assert.throws(
    () => accounts.resetDedicatedBinance(),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
  );

  let modeClosePartial = false;
  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(params) {
      if (modeClosePartial && params.reduceOnly && params.symbol === 'SOXSUSDT') {
        // Leg 1 仅平掉 50%，引擎按比例把 Leg 2 平仓委托缩为 50%，随后 Leg 2 完整成交这 50%
        const half = (Number(params.quantity) * 0.5).toFixed(2);
        return { status: 'partial', filledQty: half, avgPrice: '6.70', remoteOrderId: 'bn-close-p1', error: null };
      }
      if (modeClosePartial && params.reduceOnly) {
        return { status: 'filled', filledQty: params.quantity, avgPrice: '34.30', remoteOrderId: 'bn-close-p2', error: null };
      }
      return { status: 'filled', filledQty: params.quantity, avgPrice: params.symbol === 'SOXSUSDT' ? '6.85' : '34.20', remoteOrderId: 'bn-open-1', error: null };
    },
    async queryOrder(params) {
      return { status: 'filled', filledQty: params.quantity, avgPrice: '6.85', remoteOrderId: 'bn-rec-1', error: null };
    },
  };

  const alerts: string[] = [];
  const engine = createExDivEngine({
    store, feed, accounts, hlClient, binanceAdapter, now: () => nowMs,
    notify: (_c, text) => alerts.push(text),
  });

  // 1. null 数值字段被 strictFiniteNumber 拒绝，并持久化 rejected 回执（FP0-1 / FP0-3）
  const badReqId = '33333333-3333-4333-8333-333333333333';
  assert.throws(
    () => engine.saveSettings({ expectedRevision: 1, settings: { defaultNotionalUsd: null as unknown as number } }, badReqId, 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'invalid_setting_value',
  );
  const reader = exdivArbTradeRequests(engine);
  const rejStatus = await reader.read({ domain: 'exdiv-arb', operation: 'settings', requestId: badReqId }, { subject: 'sess-1', signal: new AbortController().signal });
  assert.equal(rejStatus.state, 'rejected');

  // 正常切换为 live，再以相同 requestId + 不同 payload 重用时返回 409 request_reused
  const liveReqId = '44444444-4444-4444-8444-444444444444';
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, liveReqId, 'sess-1');
  assert.throws(
    () => engine.saveSettings({ expectedRevision: 2, settings: { mode: 'shadow' } }, liveReqId, 'sess-1'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'request_reused',
  );

  // 2. 实盘开仓后执行 50% 部分平仓 → 仓位保留 open，剩余数量减半，L205 锁保持不释放（BP0-5）
  const openPrv = await engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 685, mode: 'live' }, new AbortController().signal);
  const opened = await engine.executeOpen({ requestId: '55555555-5555-4555-8555-555555555555', previewId: openPrv.previewId }, '55555555-5555-4555-8555-555555555555', 'sess-1', new AbortController().signal) as { position: { id: string; leg1Qty: string; leg2Qty: string } };
  modeClosePartial = true;
  const closePrv = await engine.previewClose({ positionId: opened.position.id }, new AbortController().signal);
  const closedPart = await engine.executeClose({ requestId: '66666666-6666-4666-8666-666666666666', previewId: closePrv.previewId }, '66666666-6666-4666-8666-666666666666', 'sess-1', new AbortController().signal) as { position: { status: string; leg1Qty: string; leg2Qty: string } };
  assert.equal(closedPart.position.status, 'open');
  assert.ok(Number(closedPart.position.leg1Qty) > 0 && Number(closedPart.position.leg1Qty) < Number(opened.position.leg1Qty));
  assert.ok(engine.busyBinanceSymbols().has('SOXSUSDT'));
  assert.ok(engine.oilSwitchBlockers().length > 0);

  // 3. 模拟崩溃遗留一条 running 实盘开仓任务（尚未落仓位），重启初始化引擎必须自动转为 attention + 告警（BP0-6）
  store.upsertJob({
    id: 'exj-crash-1', requestId: 'req-crash', eventId: 'seed-b-soxs-soxl-2026-12-29', positionId: null,
    action: 'open', mode: 'live', source: 'manual', status: 'running', notionalLeg1Usd: 342.5,
    message: 'crashed mid-flight', createdAt: nowMs, updatedAt: nowMs, legs: [],
  });
  store.upsertJobLeg({
    id: 'exj-crash-1-1', jobId: 'exj-crash-1', legIndex: 1, venue: 'binance', symbol: 'SOXSUSDT', side: 'short',
    reduceOnly: false, clientOrderId: 'xd-crash-1', remoteOrderId: 'bn-c1', requestedQty: '50', filledQty: '50',
    limitPrice: '6.8', avgPrice: '6.85', feeUsd: null, status: 'filled', error: null, updatedAt: nowMs,
  });
  const alerts2: string[] = [];
  const engine2 = createExDivEngine({
    store, feed, accounts, hlClient, binanceAdapter, now: () => nowMs + 1000,
    notify: (_c, text) => alerts2.push(text),
  });
  const recoveredJob = store.getJob('exj-crash-1');
  assert.equal(recoveredJob?.status, 'attention');
  assert.ok(recoveredJob?.positionId);
  assert.equal(store.getPosition(recoveredJob!.positionId!)?.status, 'attention');
  assert.ok(alerts2.some(a => a.includes('除息套利重启恢复')));
  assert.ok(engine2.oilSwitchBlockers().length > 0);
});

const liveEvent = {
  id: 'test-xx', path: 'B', name: '组合 1', exDate: '2026-12-29',
  leg1Symbol: 'AAAUSDT', leg2Symbol: 'BBBUSDT', leg1DividendUsd: 2, hedgeRatio: 1,
};
const peerEvent = { ...liveEvent, id: 'test-yy', name: '组合 2', leg1Symbol: 'CCCUSDT', leg2Symbol: 'DDDUSDT' };
const signal = new AbortController().signal;
type Ioc = Parameters<ExDivBinanceAdapter['placeIoc']>[0];

function liveHarness(t: TestContext, fetchImpl?: Parameters<typeof createDefaultBinanceAdapter>[0]) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tp-exdiv-owned-'));
  let clock = Date.UTC(2026, 11, 28, 23);
  const now = () => clock;
  let store = openExDivStore(dataDir, now);
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const feed = makeFakeFeed(now);
  const hlClient = makeFakeHlClient();
  const credentials = { apiKey: 'fixture-binance-key', apiSecret: 'fixture-binance-secret' };
  const accounts = createExDivAccounts({ dataDir, oilBinanceBinding: OIL_BINDING, oilBinanceCredentials: credentials, hlClient });
  const placed: Ioc[] = [];
  const remote = new Map<string, number>();
  const missing: LegFillOutcome = { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '查无' };
  const api = {
    fill: async (p: Ioc): Promise<LegFillOutcome> => ({
      status: 'filled', filledQty: p.quantity, avgPrice: '24.995', remoteOrderId: 'remote-' + p.clientOrderId, error: null,
    }),
    query: async (_id: string): Promise<LegFillOutcome> => missing,
  };
  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(p) {
      placed.push(p);
      const res = await api.fill(p);
      // 替身仅按账户净仓执行 reduceOnly，不认识模块内 P1、P2 的归属。
      const before = remote.get(p.symbol) ?? 0;
      const delta = Number(res.filledQty) * (p.side === 'short' ? 1 : -1);
      remote.set(p.symbol, p.reduceOnly ? Math.max(0, before + delta) : before + delta);
      return res;
    },
    queryOrder: p => api.query(p.clientOrderId),
  };
  const checks = { conflicts: [] as string[], onRead: () => {} };
  const start = () => createExDivEngine({
    store, feed, accounts, hlClient, now, binanceAdapter: fetchImpl ? createDefaultBinanceAdapter(fetchImpl, now) : binanceAdapter,
    externalOilConflicts: () => checks.conflicts,
    async remoteOilConflicts() { checks.onRead(); return []; },
  });
  let engine = start();
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'live', 's1');
  engine.upsertEvent(liveEvent);
  engine.upsertEvent(peerEvent);
  let seq = 0;
  const open = async (eventId = liveEvent.id) => {
    const { previewId } = await engine.previewOpen({ eventId, notionalLeg1Usd: 250 }, signal);
    const requestId = 'open-' + ++seq;
    const res = await engine.executeOpen({ requestId, previewId, confirmUnverifiedExemption: true }, requestId, 's1', signal);
    return (res as { position: ExDivPosition }).position;
  };
  const close = async (previewId: string, requestId: string, subject = 's1') =>
    await engine.executeClose({ requestId, previewId }, requestId, subject, signal) as { position: ExDivPosition; job: ExDivJob };
  return {
    get engine() { return engine; }, get store() { return store; },
    remote, placed, api, missing, open, close, credentials, checks, feed, accounts, hlClient,
    setClock(ms: number) { clock = ms; },
    restart() { store.close(); store = openExDivStore(dataDir, now); engine = start(); },
    arm() {
      engine.saveAutoRule({
        eventId: liveEvent.id, enabled: true, mode: 'live', confirmUnverifiedExemption: true,
        expectedEntryTerms: autoEntryTerms(store.getEvent(liveEvent.id)!),
        sliceNotionalUsd: 250, maxTotalNotionalUsd: 250, minNetYieldBp: 0,
      }, 'rule', 's1');
    },
    exitWindow() { clock = Date.UTC(2026, 11, 29, 1, 20); },
  };
}

function filledBinanceOrder(p: URLSearchParams, orderId: number, updateTime: number) {
  return Response.json({
    symbol: p.get('symbol'), side: p.get('side'), type: p.get('type'), timeInForce: p.get('timeInForce'),
    price: p.get('price'), positionSide: p.get('positionSide'), reduceOnly: p.get('reduceOnly') === 'true',
    clientOrderId: p.get('newClientOrderId'), orderId, status: 'FILLED',
    origQty: p.get('quantity'), executedQty: p.get('quantity'), avgPrice: '25', updateTime,
  });
}

for (const step of ['读取持仓模式', '校时'] as const) {
  for (const change of ['规则停用', '设置修订', '降低分红', '越过建仓截止', '盘口过期', '手动预览到期', '账户更换', '密钥更换', '取消', '首腿回报丢失', '首腿成交后过期'] as const) {
    test(`Binance 默认连接器${step}后复核首腿授权，${change}`, async t => {
      const retry = step === '校时';
      const event = { ...liveEvent, path: retry ? 'B' : 'A' };
      const posts: string[] = [];
      const queries: string[] = [];
      let pause!: () => void;
      let resume!: () => void;
      const paused = new Promise<void>(resolve => { pause = resolve; });
      const released = new Promise<void>(resolve => { resume = resolve; });
      let clock = 0;
      const h = liveHarness(t, async (raw, init) => {
        const { pathname, searchParams: p } = new URL(raw);
        if (pathname.endsWith(retry ? '/time' : '/accountConfig')) {
          pause();
          await released;
        }
        if (pathname.endsWith('/accountConfig')) return Response.json({ dualSidePosition: false });
        if (pathname.endsWith('/time')) return Response.json({ serverTime: clock });
        if (pathname !== '/fapi/v1/order') throw new Error('意外请求');
        if (init.method === 'GET') {
          queries.push(p.get('origClientOrderId')!);
          return Response.json({ code: -2013, msg: 'Order does not exist.' }, { status: 400 });
        }
        posts.push(p.get('newClientOrderId')!);
        if (retry && posts.length === 1) return Response.json({ code: -1021, msg: 'timestamp' }, { status: 400 });
        if (p.get('symbol') === event.leg1Symbol) {
          h.exitWindow();
          if (change === '首腿回报丢失') throw new Error('断线');
        }
        return filledBinanceOrder(p, posts.length, clock);
      });
      const saved = h.engine.upsertEvent(event);
      clock = saved.cutoffUtcMs - (change === '越过建仓截止' ? 5 * 60_000 + 1 : 3_600_000);
      h.setClock(clock);
      if (change === '盘口过期') h.engine.saveSettings({ expectedRevision: 2, settings: { maxQuoteAgeMs: 3_000 } }, 'age', 's1');
      h.arm();
      await h.engine.refreshQuotes(signal);
      const controller = new AbortController();
      const preview = change === '手动预览到期' ? await h.engine.previewOpen({ eventId: event.id }, signal) : null;
      if (preview) {
        clock = preview.expiresAt - 1;
        h.setClock(clock);
      }
      const run = preview
        ? h.engine.executeOpen({ requestId: 'manual', previewId: preview.previewId, confirmUnverifiedExemption: true }, 'manual', 's1', controller.signal)
        : h.engine.evaluateAutoRules(controller.signal);
      assert.ok(await Promise.race([paused.then(() => true), run.then(() => false)]), '没有到达等待点');
      if (change === '规则停用') h.engine.saveAutoRule({ eventId: event.id, enabled: false }, 'stop', 's2');
      if (change === '设置修订') h.engine.saveSettings({ expectedRevision: 2, settings: { maxSingleNotionalUsd: 100 } }, 'cap', 's2');
      if (change === '降低分红') h.engine.upsertEvent({ ...event, leg1DividendUsd: 0.01 });
      if (change === '越过建仓截止' || change === '手动预览到期' || change === '盘口过期') {
        // 跨过准入时限，但始终保持校时请求在 5s 内。另一次行情刷新不能延长原报价寿命。
        clock += change === '盘口过期' ? 3_001 : 2;
        h.setClock(clock);
        if (change === '盘口过期') await h.engine.refreshQuotes(signal);
      }
      if (change === '账户更换') h.credentials.apiKey = 'changed-fixture-key';
      if (change === '密钥更换') h.credentials.apiSecret = 'changed-fixture-secret';
      if (change === '取消') controller.abort();
      resume();
      await run;
      const job = h.store.listJobs()[0]!;
      const id = job.legs[0]!.clientOrderId;
      const refused = retry ? [id] : [];
      if (change === '首腿回报丢失') {
        assert.deepEqual(posts, [...refused, id]);
        assert.deepEqual(queries, [id]);
        assert.equal(job.status, 'attention');
        assert.equal(job.legs[0]!.status, 'uncertain');
        assert.equal(h.store.listActivePositions()[0]!.status, 'attention');
      } else if (change === '首腿成交后过期') {
        assert.deepEqual(posts, [...refused, id, job.legs[1]!.clientOrderId]);
        assert.equal(job.status, 'completed', job.message ?? '');
      } else {
        assert.deepEqual(posts, refused);
        assert.deepEqual(queries, []);
        assert.equal(job.status, 'failed');
        assert.match(job.message ?? '', change === '取消' ? /持仓模式读取失败|时钟同步失败/ : /发送前守卫拒绝/);
        if (change === '盘口过期') assert.match(job.message ?? '', /盘口行情已过期/);
        if (change === '手动预览到期') assert.match(job.message ?? '', /预览已过期/);
        assert.equal(h.store.listActivePositions().length, 0);
      }
    });
  }
}

for (const stage of ['平仓首腿读取持仓模式', '对冲腿校时']) {
  test(`Binance ${stage}期间删除独立凭据文件，原连接器不再发单`, async t => {
    let closing = false, revoked = false;
    const posts: string[] = [];
    const clock = Date.UTC(2026, 11, 28, 23);
    const h = liveHarness(t, async (raw, init) => {
      const { pathname, searchParams: p } = new URL(raw);
      if (pathname.endsWith('/time') || closing && pathname.endsWith('/accountConfig')) {
        h.accounts.resetDedicatedBinance();
        revoked = true;
      }
      if (pathname.endsWith('/accountConfig')) return Response.json({ dualSidePosition: false });
      if (pathname.endsWith('/time')) return Response.json({ serverTime: clock });
      if (pathname !== '/fapi/v1/order' || init.method !== 'POST') throw new Error('意外请求');
      posts.push(p.get('symbol')!);
      if (stage === '对冲腿校时' && posts.length === 2) return Response.json({ code: -1021, msg: 'timestamp' }, { status: 400 });
      return filledBinanceOrder(p, posts.length, clock);
    });
    await h.accounts.saveDedicatedBinance({ apiKey: 'dedicated-fixture-key', apiSecret: 'dedicated-fixture-secret' }, signal);
    h.engine.saveSettings({ expectedRevision: 2, settings: { binanceSource: 'dedicated' } }, 'dedicated', 's1');
    const pos = await h.open();
    if (stage === '平仓首腿读取持仓模式') {
      assert.equal(pos.status, 'open');
      h.restart(); // 使用冷连接器，平仓首腿重新读取持仓模式。
      closing = true;
      const preview = await h.engine.previewClose({ positionId: pos.id }, signal);
      const result = await h.close(preview.previewId, 'close');
      assert.equal(result.job.status, 'failed');
      assert.equal(result.position.status, 'open');
    } else {
      assert.equal(pos.status, 'attention');
      assert.equal(h.store.listJobs()[0]!.legs[0]!.status, 'filled');
    }
    assert.equal(revoked, true);
    assert.equal(h.accounts.resolveBinance('dedicated'), null);
    assert.deepEqual(posts, [liveEvent.leg1Symbol, liveEvent.leg2Symbol]);
  });
}

test('等待远端核仓期间其他模块占用同一合约，写入意图前须再次拦截', async t => {
  const h = liveHarness(t);
  const { previewId } = await h.engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250 }, signal);
  h.checks.onRead = () => { h.checks.conflicts = ['AAAUSDT 在远端核仓期间被原生跨所占用']; };
  const body = { requestId: 'race', previewId, confirmUnverifiedExemption: true };
  await assert.rejects(h.engine.executeOpen(body, body.requestId, 's1', signal), { code: 'l205_conflict' });
  assert.equal(h.placed.length, 0);
  assert.equal(h.store.listInFlightJobs().length, 0);
  h.checks.conflicts = [];
  h.checks.onRead = () => {};
  assert.ok(await h.open(peerEvent.id));
});

test('等待远端核仓期间下调单笔上限，旧开仓确认返回 settings_changed 且不落任务、不发单', async t => {
  const h = liveHarness(t);
  const { previewId } = await h.engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250 }, signal);
  h.checks.onRead = () => {
    h.engine.saveSettings({ expectedRevision: h.store.getSettings().revision, settings: { maxSingleNotionalUsd: 100 } }, 'lower-cap', 's2');
  };
  const body = { requestId: 'old-cap', previewId, confirmUnverifiedExemption: true };
  await assert.rejects(h.engine.executeOpen(body, body.requestId, 's1', signal), { code: 'settings_changed' });
  assert.equal(h.store.getSettings().maxSingleNotionalUsd, 100);
  assert.deepEqual(h.placed, []);
  assert.deepEqual(h.store.listJobs(), []);
  assert.equal(h.store.getTradeRequestAnySubject(body.requestId)?.state, 'rejected');
});

for (const change of ['规则停用', '手动单占满额度']) {
  test('自动规则等待行情时发生' + change + '，不再额外发送', async t => {
    const h = liveHarness(t);
    h.arm();
    await h.engine.refreshQuotes(signal);
    const fetchQuote = h.feed.fetchEventQuote;
    h.feed.fetchEventQuote = async (...args) => {
      h.feed.fetchEventQuote = fetchQuote;
      if (change === '规则停用') {
        h.engine.saveAutoRule({ eventId: liveEvent.id, enabled: false, mode: 'live', confirmUnverifiedExemption: true }, 'off', 's1');
      } else {
        await h.open();
      }
      return fetchQuote(...args);
    };
    await h.engine.evaluateAutoRules(signal);
    const stopped = change === '规则停用';
    assert.equal(h.placed.length, stopped ? 0 : 2);
    assert.equal(h.store.listActivePositions().length, stopped ? 0 : 1);
    const rule = h.store.getAutoRuleByEvent(liveEvent.id)!;
    assert.equal(rule.enabled, !stopped);
    assert.match(rule.lastError ?? '', stopped ? /规则已变更或停用/ : /剩余额度不足/);
  });
}

for (const change of ['负资金费', '净收益', '开仓窗口']) {
  test('自动开仓按预览行情和受理时刻重新核对' + change, async t => {
    const h = liveHarness(t);
    h.arm();
    const stop = h.store.getEvent(liveEvent.id)!.cutoffUtcMs - 5 * 60_000;
    h.setClock(stop - 1_000);
    await h.engine.refreshQuotes(signal);
    const fetchQuote = h.feed.fetchEventQuote;
    h.feed.fetchEventQuote = async (...args) => {
      const q = await fetchQuote(...args);
      if (change === '负资金费') q.leg1!.fundingRate = -0.01;
      if (change === '净收益') q.leg1!.bids = [{ price: 20, size: 1000 }];
      return q;
    };
    let reads = 0;
    h.checks.onRead = () => {
      if (++reads === 2 && change === '开仓窗口') h.setClock(stop + 1);
    };
    await h.engine.evaluateAutoRules(signal);
    assert.equal(reads, 2);
    assert.equal(h.placed.length, 0);
    assert.equal(h.store.listActivePositions().length, 0);
    assert.match(h.store.getAutoRuleByEvent(liveEvent.id)!.lastError ?? '', new RegExp(change));
  });
}

for (const failure of ['首腿回报', '最终持仓', '最终任务']) {
  test('自动开仓写入失败保留原单，连续调度与重启不叠加 — ' + failure, async t => {
    const h = liveHarness(t);
    h.arm();
    const { store, engine } = h;
    const cross = engine.upsertEvent({ ...peerEvent, leg2Symbol: liveEvent.leg1Symbol });
    await engine.refreshQuotes(signal);
    const stale = await engine.previewOpen({ eventId: cross.id }, signal);
    let failed = false;
    const failOnce = () => {
      if (!failed) { failed = true; throw new Error('injected SQLite failure'); }
    };
    const original = { ...store };
    store.upsertJobLeg = l => {
      if (failure === '首腿回报' && l.legIndex === 1 && l.status === 'filled') failOnce();
      original.upsertJobLeg(l);
    };
    store.upsertPosition = p => {
      original.upsertPosition(p);
      if (failure === '最终持仓' && p.status === 'open') failOnce();
    };
    store.upsertJob = j => {
      original.upsertJob(j);
      if (failure === '最终任务' && j.status === 'completed') failOnce();
    };
    await engine.evaluateAutoRules(signal);
    assert.ok(failed);
    const count = failure === '首腿回报' ? 1 : 2;
    assert.equal(h.placed.length, count);
    await assert.rejects(engine.executeOpen({
      requestId: 'stale', previewId: stale.previewId, confirmUnverifiedExemption: true,
    }, 'stale', 's1', signal), { code: 'event_busy' });
    for (let run = 0; run < 2; run++) {
      await h.engine.evaluateAutoRules(signal);
      await h.engine.evaluateAutoRules(signal);
      await assert.rejects(h.engine.previewOpen({ eventId: cross.id }, signal), { code: 'event_busy' });
      assert.equal(h.store.listJobs().length, 1);
      const [job] = h.store.listInFlightJobs();
      assert.equal(job.status, 'attention');
      assert.equal(job.legs[0].clientOrderId, h.placed[0].clientOrderId);
      assert.equal(job.legs[0].remoteOrderId, 'remote-' + h.placed[0].clientOrderId);
      assert.equal(job.legs[0].filledQty, '10');
      assert.equal(h.store.getPosition(job.positionId!)?.status, 'attention');
      assert.equal(h.engine.tradeRequest(job.requestId, 'auto-scheduler')?.referenceId, job.id);
      assert.deepEqual(h.engine.busyBinanceSymbols(), new Set(['AAAUSDT', 'BBBUSDT']));
      assert.equal(h.placed.length, count);
      if (!run) h.restart();
    }
    const [job] = h.store.listInFlightJobs();
    const after = await h.engine.reconcilePosition(job.positionId!, 'check', 's2', signal);
    assert.equal(after.status, count === 1 ? 'attention' : 'open');
    assert.equal(after.leg1Qty, '10');
    await h.engine.evaluateAutoRules(signal);
    assert.equal(h.placed.length, count);
  });
}

test('持续写故障后以原号核对，查无不当零，后续查单不得抹掉已知成交', async t => {
  const h = liveHarness(t);
  h.arm();
  await h.engine.refreshQuotes(signal);
  const original = { ...h.store };
  h.store.upsertJobLeg = leg => {
    if (leg.status === 'filled') throw new Error('offline');
    original.upsertJobLeg(leg);
  };
  h.store.upsertPosition = () => { throw new Error('offline'); };
  await h.engine.evaluateAutoRules(signal);
  const [job] = h.store.listInFlightJobs();
  assert.equal(job.status, 'running');
  assert.equal(job.legs[0].status, 'submitted');
  assert.equal(h.placed.length, 1);

  // 只读令牌访问 GET /api/exdiv-arb/state 时：即使存在 interrupted 未决任务，也不触发 recoverInFlight 写库且 0 外网请求
  h.store.upsertJobLeg = original.upsertJobLeg;
  h.store.upsertPosition = original.upsertPosition;
  let roDbWrites = 0;
  const origUpsertJob = h.store.upsertJob.bind(h.store);
  const origUpsertPos = h.store.upsertPosition.bind(h.store);
  h.store.upsertJob = j => { roDbWrites += 1; origUpsertJob(j); };
  h.store.upsertPosition = p => { roDbWrites += 1; origUpsertPos(p); };
  const placedBeforeRo = h.placed.length;
  const http = exdivArbHttp(h.engine);
  const stateRoute = http.routes.find(r => r.path === '/api/exdiv-arb/state')!;
  const roReply = await stateRoute.handle({
    access: 'read-token',
    url: new URL('http://127.0.0.1/api/exdiv-arb/state'),
    method: 'GET',
    params: [],
    signal,
    readJson: async () => ({}),
    guardReply: () => {},
  });
  assert.ok('status' in roReply && roReply.status === 200);
  assert.equal(roDbWrites, 0, '只读令牌访问 /api/exdiv-arb/state 须跳过 recoverInFlight（0 库写入）');
  assert.equal(h.placed.length, placedBeforeRo, '只读令牌访问不得触发外部交易请求');
  assert.equal(h.store.getJob(job.id)?.status, 'running', '只读访问不得改写库中未决任务状态');
  h.store.upsertJob = origUpsertJob;
  h.store.upsertPosition = origUpsertPos;

  h.restart();
  const posId = h.store.getJob(job.id)!.positionId!;
  const queries: string[] = [];
  h.api.query = async id => {
    queries.push(id);
    return queries.length === 2
      ? { ...h.missing, filledQty: '3', remoteOrderId: 'partial-receipt' } : h.missing;
  };
  for (const i of [1, 2, 3]) {
    const pos = await h.engine.reconcilePosition(posId, 'r-' + i, 's2', signal);
    assert.equal(pos.status, 'attention');
    if (i >= 2) assert.equal(pos.leg1Qty, '3');
    await h.engine.evaluateAutoRules(signal);
  }
  assert.deepEqual(queries, Array(3).fill(h.placed[0].clientOrderId));
  assert.equal(h.store.getJob(job.id)?.legs[0].remoteOrderId, 'partial-receipt');
  assert.equal(h.placed.length, 1);
  assert.ok(h.engine.busyBinanceSymbols().has('AAAUSDT'));
});

test('持仓和在途任务禁止换腿、换方向、换路径、删除和切换账户，旧库错配事件仍按原仓退出', async t => {
  const h = liveHarness(t);
  const original = h.api.fill;
  let started!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.api.fill = async p => { started(); await gate; return original(p); };
  const open = h.open();
  await entered;
  const editing = () => {
    for (const patch of [{ leg1Symbol: 'CCCUSDT' }, { path: 'A', leg2OpenSide: 'long' }, { path: 'C', leg1Symbol: 'xyz:CCC', leg2Symbol: 'CCCUSDT' }]) {
      assert.throws(() => h.engine.upsertEvent({ ...liveEvent, ...patch }), { code: 'event_has_positions' });
    }
    assert.throws(() => h.engine.deleteEvent(liveEvent.id), { code: 'event_has_positions' });
    assert.throws(() => h.engine.saveSettings({
      expectedRevision: 2, settings: { binanceSource: 'dedicated' },
    }, 'switch-' + h.placed.length, 's2'), { code: 'live_busy' });
    h.engine.upsertEvent({ ...liveEvent, notes: '更新非交易信息' });
  };
  editing();
  release();
  const p1 = await open;
  const p2 = await h.open(peerEvent.id);
  editing();
  const pair = h.store.getEvent(peerEvent.id)!;
  // 旧版本允许已有持仓的事件换到另一条路径，且预览完成后还能再次换腿。
  h.store.upsertEvent({ ...h.store.getEvent('seed-c-urnm-2026-12-17')!, id: liveEvent.id });
  const prv = await h.engine.previewClose({ positionId: p1.id }, signal);
  assert.equal(prv.leg1.symbol, 'AAAUSDT');
  assert.equal(prv.leg2.side, 'long');
  h.store.upsertEvent({ ...pair, id: liveEvent.id, path: 'A', leg2: { ...pair.leg2, openSide: 'long' } });
  const done = await h.close(prv.previewId, 'close');
  assert.equal(done.position.status, 'closed');
  assert.deepEqual(h.placed.slice(-2).map(l => [l.symbol, l.side, l.quantity, l.reduceOnly]), [
    ['AAAUSDT', 'long', '10', true], ['BBBUSDT', 'long', '10', true],
  ]);
  assert.deepEqual([...h.remote], [['AAAUSDT', 0], ['BBBUSDT', 0], ['CCCUSDT', 10], ['DDDUSDT', 10]]);
  assert.deepEqual(h.store.getPosition(p2.id), p2);
  assert.deepEqual(h.engine.busyBinanceSymbols(), new Set(['CCCUSDT', 'DDDUSDT']));
});

test('开仓预览后换事件或换账户不能发单，活跃实盘跨重启仍只认原账户', async t => {
  const h = liveHarness(t);
  const old = await h.engine.previewOpen({ eventId: liveEvent.id }, signal);
  h.engine.upsertEvent({ ...liveEvent, path: 'A', leg2OpenSide: 'long' });
  await assert.rejects(h.engine.executeOpen({ previewId: old.previewId, requestId: 'edited' }, 'edited', 's1', signal),
    { code: 'event_changed' });
  const original = h.credentials.apiKey;
  const open = await h.engine.previewOpen({ eventId: liveEvent.id }, signal);
  h.credentials.apiKey = 'different';
  await assert.rejects(h.engine.executeOpen({ previewId: open.previewId, requestId: 'swapped',
    confirmUnverifiedExemption: true }, 'swapped', 's1', signal), { code: 'account_changed' });
  assert.equal(h.placed.length, 0);
  h.credentials.apiKey = original;
  h.engine.upsertEvent(liveEvent);
  const p = await h.open();
  const close = await h.engine.previewClose({ positionId: p.id }, signal);
  h.credentials.apiKey = 'different';
  await assert.rejects(h.close(close.previewId, 'wrong'), { code: 'account_changed' });
  h.restart();
  await assert.rejects(h.engine.previewClose({ positionId: p.id }, signal), { code: 'account_changed' });
  assert.equal(h.placed.length, 2);
  h.credentials.apiKey = original;
  const restored = await h.engine.previewClose({ positionId: p.id }, signal);
  assert.equal((await h.close(restored.previewId, 'restored')).position.status, 'closed');
});

for (const mode of ['两次手动确认', '自动平仓后手动确认', '第二腿失败', '首腿零成交']) {
  test('同账户同合约两仓独立归属及旧预览失效 — ' + mode, async t => {
    const h = liveHarness(t);
    h.engine.upsertEvent({ ...liveEvent, id: peerEvent.id });
    const p1 = await h.open();
    const p2 = await h.open(peerEvent.id);
    const auto = mode === '自动平仓后手动确认';
    if (auto) { h.arm(); h.exitWindow(); }
    const older = await h.engine.previewClose({ positionId: p1.id }, signal);
    const original = h.api.fill;
    h.api.fill = async p => {
      if (mode === '首腿零成交' || (mode === '第二腿失败' && p.symbol === 'BBBUSDT')) {
        return { ...h.missing, status: 'rejected', error: 'rejected' };
      }
      return p.symbol === 'AAAUSDT' ? { ...await original(p), status: 'partial', filledQty: '5' } : original(p);
    };
    if (auto) {
      await h.engine.evaluateAutoRules(signal);
    } else {
      const first = await h.engine.previewClose({ positionId: p1.id }, signal);
      const [a, b] = await Promise.all([h.close(first.previewId, 'r1'), h.close(first.previewId, 'r1')]);
      assert.equal(a.job.id, b.job.id);
      assert.equal((await h.close(first.previewId, 'r1')).job.id, a.job.id);
    }
    const failure = mode === '第二腿失败';
    const noFill = mode === '首腿零成交';
    const remaining = noFill ? [10, 10] : failure ? [5, 10] : [5, 5];
    const pos = h.store.getPosition(p1.id)!;
    assert.equal(pos.status, failure ? 'attention' : 'open');
    assert.deepEqual([Number(pos.leg1Qty), Number(pos.leg2Qty)], remaining);
    const expected = noFill ? ['10'] : failure ? ['10', '5', '5'] : ['10', '5'];
    await assert.rejects(h.close(older.previewId, 'r2', 's2'), { code: failure ? 'event_busy' : 'position_changed' });
    assert.equal(h.engine.tradeRequest('r2', 's2')?.state, 'rejected');
    assert.deepEqual(h.placed.slice(4).map(l => l.quantity), expected);
    if (failure) {
      const rechecked = await h.engine.reconcilePosition(p1.id, 'check', 's1', signal);
      assert.deepEqual([rechecked.leg1Qty, rechecked.leg2Qty], ['5', '10']);
    }
    assert.deepEqual([...h.remote.values()], remaining.map(q => q + 10));
    if (!failure) {
      h.api.fill = original;
      const fresh = await h.engine.previewClose({ positionId: p1.id }, signal);
      await h.close(fresh.previewId, 'r3', 's2');
      assert.deepEqual(h.placed.slice(-2).map(p => Number(p.quantity)), remaining);
      assert.deepEqual([...h.remote.values()], [10, 10]);
    }
    assert.deepEqual(h.store.getPosition(p2.id), p2);
    assert.ok(h.engine.busyBinanceSymbols().has('AAAUSDT'));
  });
}

test('旧库原账户接续平仓，部分平仓结算写失败重启核单仅扣一次', async t => {
  const h = liveHarness(t);
  const p = await h.open();
  h.store.db.exec("DELETE FROM meta WHERE key LIKE 'active-account:%'");
  h.restart();
  const first = await h.engine.previewClose({ positionId: p.id }, signal);
  const original = h.api.fill;
  h.api.fill = async req => req.symbol === 'AAAUSDT'
    ? { ...await original(req), status: 'partial', filledQty: '5' } : original(req);
  const write = h.store.upsertJob;
  h.store.upsertJob = job => {
    write(job);
    if (job.status === 'completed') throw new Error('commit failed');
  };
  await assert.rejects(h.close(first.previewId, 'failed'), /commit failed/);
  h.restart();
  const replay = await h.close(first.previewId, 'failed');
  assert.equal(replay.job.status, 'attention');
  assert.deepEqual([replay.position.leg1Qty, replay.position.leg2Qty], ['5', '5']);
  const pos = await h.engine.reconcilePosition(p.id, 'recheck', 's1', signal);
  assert.equal(pos.status, 'open');
  assert.deepEqual([pos.leg1Qty, pos.leg2Qty], ['5', '5']);
  assert.deepEqual([...h.remote.values()], [5, 5]);
  assert.equal(h.placed.length, 4);
});

test('openExDivArb 遇到高版本损坏数据库严格 fail-closed 降级，不拖垮主服务并返回 503', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-degraded-'));
  const db = new DatabaseSync(join(dir, EXDIV_DB_FILE));
  db.exec('PRAGMA user_version = 99;');
  db.close();

  const alerts: string[] = [];
  const mgr = openExDivArb({
    dataDir: dir,
    oilBinanceBinding: OIL_BINDING,
    notify: (_c, text) => alerts.push(text),
  });
  t.after(async () => {
    await mgr.drain();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(mgr.engine, undefined);
  assert.ok(mgr.degradedReason?.includes('版本 99'));
  assert.ok(mgr.oilSwitchBlockers().length > 0);
  assert.ok(alerts.some(a => a.includes('除息套利降级')));

  const http = exdivArbHttp(mgr.engine, mgr.degradedReason);
  assert.equal(http.enabled?.(), true);
  const stateRoute = http.routes.find(r => r.path === '/api/exdiv-arb/state')!;
  const reply = await stateRoute.handle({
    access: 'session',
    sessionId: 'sess-1',
    url: new URL('http://127.0.0.1/api/exdiv-arb/state'),
    method: 'GET',
    params: [],
    signal: new AbortController().signal,
    readJson: async () => ({}),
    guardReply: () => {},
  });
  assert.ok('status' in reply);
  assert.equal(reply.status, 503);
  assert.equal((reply.body as { code?: string }).code, 'exdiv_degraded');
});

test('seeded_v2 升级校准仅刷新未手动编辑过的内置种子，保留用户已修改与已删除的种子', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-seed-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t0 = Date.UTC(2026, 11, 10, 12, 0, 0);
  // 1. 构造模拟的 v0.257.0 旧库（只有 seeded_v1，NVD 为旧 $1.15/$0.10 且 enabled=true）
  const s1 = openExDivStore(dir, () => t0);
  const oldNvd = s1.getEvent('seed-b-nvd-nvdl-2026-12-29')!;
  s1.upsertEvent({
    ...oldNvd,
    enabled: true,
    leg1: { ...oldNvd.leg1, dividendUsd: 1.15 },
    leg2: { ...oldNvd.leg2, dividendUsd: 0.1 },
    createdAt: t0,
    updatedAt: t0, // 未被用户手动改过
  });
  // 用户手动编辑过 SOXS（updatedAt > createdAt）
  const oldSoxs = s1.getEvent('seed-b-soxs-soxl-2026-12-29')!;
  s1.upsertEvent({
    ...oldSoxs,
    leg1: { ...oldSoxs.leg1, dividendUsd: 0.999 },
    createdAt: t0,
    updatedAt: t0 + 60_000,
  });
  // 用户删除了 TBT
  s1.deleteEvent('seed-b-tbt-tmf-tbt-2026-12-23');
  // 移除 seeded_v2 标记模拟旧版升级重启
  s1.db.prepare('DELETE FROM meta WHERE key = ?').run('seeded_v2');
  s1.close();

  // 2. 重新打开触发 seeded_v2 校准
  const s2 = openExDivStore(dir, () => t0 + 120_000);
  try {
    const nvdAfter = s2.getEvent('seed-b-nvd-nvdl-2026-12-29')!;
    assert.equal(nvdAfter.leg1.dividendUsd, 0.25);
    assert.equal(nvdAfter.leg2.dividendUsd, 0);
    assert.equal(nvdAfter.enabled, false);

    // 用户手动编辑的 SOXS 保留原值，不被覆盖
    const soxsAfter = s2.getEvent('seed-b-soxs-soxl-2026-12-29')!;
    assert.equal(soxsAfter.leg1.dividendUsd, 0.999);

    // 用户删除的 TBT 不被复活
    assert.equal(s2.getEvent('seed-b-tbt-tmf-tbt-2026-12-23'), null);
  } finally {
    s2.close();
  }
});

const crossEvent = {
  id: 'seed-c-ewy-2026-12-15', name: 'EWY', path: 'C', exDate: '2026-12-15',
  leg1Symbol: 'xyz:EWY', leg2Symbol: 'EWYUSDT', leg1DividendUsd: 9.08, hedgeRatio: 1,
};

test('路径 C 待核估算不发提醒、不接受新开，重录币安金额后旧规则暂停新开但按原公告为已有模拟仓结算退出', async t => {
  const h = liveHarness(t);
  const eventId = crossEvent.id;
  const cutoff = h.store.getEvent(eventId)!.cutoffUtcMs;
  h.setClock(cutoff - 3_600_000);
  const rule = { eventId, expectedEntryTerms: autoEntryTerms(h.store.getEvent(eventId)!), enabled: true, mode: 'shadow', sliceNotionalUsd: 250, maxTotalNotionalUsd: 500, exitAfterCutoffMinutes: 5 };
  const alertKey = 'opp:' + eventId + ':' + crossEvent.exDate;
  await h.engine.refreshQuotes(signal);
  h.engine.evaluateOpportunityAlerts();
  assert.equal(h.store.wasAlertSentRecently(alertKey, 7_200_000, cutoff), false);
  await assert.rejects(h.engine.previewOpen({ eventId, mode: 'shadow' }, signal), /币安公告金额待核/);
  assert.throws(() => h.engine.saveAutoRule(rule, 'watch', 's1'), /币安公告金额待核/);
  rule.expectedEntryTerms = autoEntryTerms(h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 1.5 }));
  h.engine.evaluateOpportunityAlerts();
  assert.equal(h.store.wasAlertSentRecently(alertKey, 7_200_000, cutoff), true);
  assert.throws(() => h.engine.saveAutoRule({ ...rule, entryLeadMinutes: 30 }, 'short', 's1'), /只减仓/);
  h.engine.saveAutoRule(rule, 'active', 's1');
  await h.engine.evaluateAutoRules(signal);
  const p = h.store.listActivePositions()[0]!;
  assert.equal(p.shadowDividend?.usd, 1.5);
  assert.throws(() => h.engine.saveAutoRule({ ...rule, mode: 'live', entryLeadMinutes: 30 }, 'other-mode', 's1'), /只减仓/);
  h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 2 });
  await h.engine.evaluateAutoRules(signal);
  assert.equal(h.store.listActivePositions().length, 1);
  assert.match(h.store.getAutoRuleByEvent(eventId)!.lastAction!, /重新保存/);
  h.setClock(cutoff + 5 * 60_000);
  await h.engine.evaluateAutoRules(signal);
  const closed = h.store.getPosition(p.id)!;
  assert.equal(closed.status, 'closed');
  const trading = (p.leg1EntryPrice - closed.leg1ClosePrice!) * Number(p.leg1Qty)
    + (closed.leg2ClosePrice! - p.leg2EntryPrice) * Number(p.leg2Qty);
  assert.equal(closed.realizedPnlUsd, Math.round((trading + 1.5 * Number(p.leg2Qty)) * 100) / 100);
});

for (const phase of ['受理前', '首腿解析后', '首腿成交后']) {
  test('路径 C ' + phase + '跨过只减仓缓冲边界，未成交阻断，已成交继续对冲', async t => {
    const h = liveHarness(t);
    const e = h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 2 });
    const deadline = e.cutoffUtcMs - 1_820_000;
    h.setClock(deadline - 1_000);
    await h.accounts.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, signal);
    const preview = await h.engine.previewOpen({ eventId: e.id, mode: 'live', notionalLeg1Usd: 250 }, signal);
    let first = 0;
    const fill = h.hlClient.placeIocOrder;
    h.hlClient.placeIocOrder = async p => {
      first++;
      assert.equal(p.entryDeadline, deadline);
      const result = await fill(p);
      if (phase === '首腿成交后') h.setClock(deadline + 1);
      return result;
    };
    if (phase === '受理前') h.checks.onRead = () => h.setClock(deadline);
    if (phase === '首腿解析后') h.feed.resolveHlXyzAsset = async () => {
      h.setClock(deadline);
      return { assetId: 110_001, szDecimals: 2 };
    };
    const result = h.engine.executeOpen({ requestId: 'open-c', previewId: preview.previewId }, 'open-c', 's1', signal);
    if (phase === '受理前') {
      await assert.rejects(result, /只减仓/);
      assert.equal(h.store.listJobs().length, 0);
    } else {
      const { job } = await result as { job: ExDivJob };
      assert.equal(job.status, phase === '首腿成交后' ? 'completed' : 'failed');
      if (phase === '首腿解析后') assert.match(job.message ?? '', /只减仓/);
    }
    assert.equal(first, phase === '首腿成交后' ? 1 : 0);
    assert.equal(h.placed.length, first);
    assert.equal(h.store.listActivePositions().length, first);
  });
}

test('seeded_v3 只补新观察项并保留编辑、删除、自定义时间、未平持仓与旧规则依据，重启不复活删除项', async t => {
  const h = liveHarness(t);
  const oldCutoff = Date.UTC(2026, 11, 19, 1);
  const xle = h.store.getEvent('seed-c-xle-2026-12-21')!;
  const ewy = h.store.getEvent(crossEvent.id)!;
  h.store.upsertEvent({ ...xle, cutoffUtcMs: oldCutoff, notes: '编辑保留', updatedAt: xle.updatedAt + 1 });
  h.store.upsertEvent({ ...ewy, leg1: { ...ewy.leg1, dividendUsd: 2.04 }, capitalGainHighUsd: undefined });
  h.store.deleteEvent('seed-c-ewt-2026-12-15');
  h.store.deleteEvent('seed-a-tsll-tsla-2026-12-29');
  h.store.deleteEvent('seed-a-bito-btc-2026-12-23');
  h.engine.upsertEvent({ ...liveEvent, id: 'custom', exDate: xle.exDate, cutoffUtcMs: oldCutoff + 5000 });
  h.engine.upsertEvent({ ...liveEvent, id: 'watch', path: 'A', exDate: '2026-12-23', leg1Symbol: 'BITO', leg2Symbol: 'BTC' });
  h.engine.saveAutoRule({ eventId: xle.id, enabled: false }, 'old-rule', 's1');
  const tzaId = 'seed-a-tza-iwm-2026-12-29';
  h.engine.saveAutoRule({ eventId: tzaId, enabled: false }, 'unchanged', 's1');
  h.store.db.exec("UPDATE auto_rules SET enabled = 1, json = json_remove(json_set(json, '$.enabled', json('true')), '$.entryTerms')");
  const open = await h.open();
  h.store.upsertEvent({ ...h.store.getEvent(liveEvent.id)!, exDate: xle.exDate, cutoffUtcMs: oldCutoff });
  h.store.db.exec("DELETE FROM meta WHERE key = 'seeded_v3'");
  h.restart();
  assert.equal(h.store.getEvent(xle.id)!.cutoffUtcMs, Date.UTC(2026, 11, 21, 1));
  assert.equal(h.store.getEvent(xle.id)!.notes, '编辑保留');
  assert.equal(h.store.getEvent(ewy.id)!.capitalGainHighUsd, 11.1);
  assert.equal(h.store.getEvent('seed-c-ewt-2026-12-15'), null);
  assert.equal(h.store.getEvent('custom')!.cutoffUtcMs, oldCutoff + 5000);
  assert.equal(h.store.getEvent(liveEvent.id)!.cutoffUtcMs, oldCutoff);
  assert.equal(h.store.getPosition(open.id)!.status, 'open');
  assert.equal(h.engine.stateView().events.find(r => r.event.id === xle.id)!.autoEntryNeedsReview, true);
  assert.equal(h.engine.stateView().events.find(r => r.event.id === tzaId)!.autoEntryNeedsReview, false);
  assert.equal(h.store.listEvents().filter(e => e.leg1.symbol === 'BITOUSDT').length, 1);
  assert.equal(h.store.getEvent('seed-a-tsll-tsla-2026-12-29')!.leg1.dividendUsd, 0);
  h.store.deleteEvent('seed-a-tsll-tsla-2026-12-29');
  h.restart();
  assert.equal(h.store.getEvent('seed-a-tsll-tsla-2026-12-29'), null);
});

test('旧页面重存不能授权已换标的的新条件，停用仍可进行', t => {
  const h = liveHarness(t);
  const initial = h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 1.5 });
  h.setClock(initial.cutoffUtcMs - 3_600_000);
  const row = () => h.engine.stateView().events.find(r => r.event.id === initial.id)!;
  const rule = { eventId: initial.id, mode: 'live', enabled: true, expectedEntryTerms: row().entryTerms };
  const saved = h.engine.saveAutoRule(rule, 'save', 's1');
  h.engine.upsertEvent({ ...crossEvent, leg1Symbol: 'EWT', leg2Symbol: 'EWT', binanceDividendUsd: 2 });
  assert.throws(() => h.engine.saveAutoRule(rule, 'stale', 's1'), { code: 'event_changed' });
  assert.throws(() => h.engine.saveAutoRule({ ...rule, expectedEntryTerms: undefined }, 'missing', 's1'), { code: 'event_changed' });
  assert.equal(row().autoEntryNeedsReview, true);
  assert.equal(row().autoRule?.updatedAt, saved.updatedAt);
  h.engine.saveAutoRule({ ...rule, enabled: false }, 'disable', 's1');
  assert.equal(row().autoRule?.enabled, false);
  h.engine.saveAutoRule({ ...rule, expectedEntryTerms: row().entryTerms }, 'verified', 's1');
  assert.equal(row().autoEntryNeedsReview, false);
});

for (const change of ['清空公告', '降低金额', '新增豁免', '撤销规则']) {
  test('解析首腿合约期间' + change + '，停止新开且不发送任何委托', async t => {
    const h = liveHarness(t);
    const e = h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 1.5 });
    h.setClock(e.cutoffUtcMs - 3_600_000);
    await h.accounts.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, signal);
    const rule = { eventId: e.id, mode: 'live', enabled: true, expectedEntryTerms: autoEntryTerms(e) };
    h.engine.saveAutoRule(rule, 'original', 's1');
    await h.engine.refreshQuotes(signal);
    let calls = 0;
    h.hlClient.placeIocOrder = async () => { calls++; throw new Error('不应下单'); };
    h.feed.resolveHlXyzAsset = async () => {
      if (change === '新增豁免') {
        h.engine.saveSettings({ expectedRevision: 2, settings: { exemptSymbols: ['EWYUSDT'] } }, 'exempt', 's1');
      } else if (change === '撤销规则') {
        h.engine.saveAutoRule({ ...rule, enabled: false }, 'off', 's1');
      } else {
        h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: change === '清空公告' ? undefined : 0.01 });
      }
      return { assetId: 110_001, szDecimals: 2 };
    };
    await h.engine.evaluateAutoRules(signal);
    const job = h.store.listJobs()[0]!;
    assert.equal(job.status, 'failed');
    assert.match(job.message ?? '', /首腿发送前/);
    assert.equal(calls, 0);
    assert.equal(h.placed.length, 0);
    assert.equal(h.store.listActivePositions().length, 0);
  });
}

test('跨所开仓首腿委托的有效期不越过截止，超时不提交，减仓仍按正常期限执行', async () => {
  let clock = Date.UTC(2026, 11, 15);
  const expires: number[] = [];
  const hl = createHlXyzClient({ now: () => clock, fetchImpl: async (_url, init) => {
    expires.push(JSON.parse(String(init?.body)).expiresAfter);
    return Response.json({ status: 'err', response: 'fixture' });
  } });
  const args = {
    key: { address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY, agent: TEST_AGENT_ADDR, validUntil: clock + 60_000 },
    coin: 'xyz:EWY', side: 'short' as const, price: 25, size: 10, assetId: 110001, szDecimals: 2,
    reduceOnly: false, cloid: '0x' + 'ab'.repeat(16), signal, entryDeadline: clock + 5_000,
  };
  await hl.placeIocOrder(args);
  assert.deepEqual(expires, [args.entryDeadline - 1]);
  clock = args.entryDeadline;
  assert.match((await hl.placeIocOrder(args)).error ?? '', /开仓截止/);
  assert.equal(expires.length, 1);
  await hl.placeIocOrder({ ...args, entryDeadline: undefined, reduceOnly: true });
  assert.equal(expires.length, 2);
  assert.ok(expires[1]! >= clock + 30_000);
});

test('自定义切价按规则的退出延迟校验结算，手动预览独立，计划过晚不能报机会', async t => {
  const h = liveHarness(t);
  const settlement = h.store.getEvent(crossEvent.id)!.cutoffUtcMs;
  const now = settlement - 2 * 3_600_000;
  h.setClock(now);
  const custom = { ...crossEvent, binanceDividendUsd: 1, cutoffUtcMs: settlement + 4 * 3_600_000 };
  const early = h.engine.upsertEvent(custom);
  const eventId = early.id;
  await h.engine.refreshQuotes(signal);
  const row = () => h.engine.stateView().events.find(r => r.event.id === eventId)!;
  assert.equal(row().pricing.executable, false);
  assert.equal(row().pricing.grossDividendLeg1Bp, 0);
  assert.match(row().pricing.blockReasons.join(), /计划建仓/);
  h.engine.evaluateOpportunityAlerts();
  assert.equal(h.store.wasAlertSentRecently('opp:' + eventId + ':' + early.exDate, 10_000, now), false);
  const manual = await h.engine.previewOpen({ eventId, mode: 'shadow' }, signal);
  assert.ok(manual.pricing.grossDividendLeg1Bp > 0);
  h.engine.upsertEvent({ ...custom, cutoffUtcMs: settlement - 3_600_000 });
  await assert.rejects(h.engine.previewOpen({ eventId, mode: 'shadow' }, signal), /计划平仓早于/);
  const rule = { eventId, enabled: true, mode: 'shadow', expectedEntryTerms: row().entryTerms };
  h.engine.saveAutoRule({ ...rule, exitAfterCutoffMinutes: 45 }, 'too-early', 's1');
  await h.engine.evaluateAutoRules(signal);
  assert.equal(h.store.listJobs().length, 0);
  h.engine.saveAutoRule({ ...rule, exitAfterCutoffMinutes: 65 }, 'ok', 's1');
  await h.engine.evaluateAutoRules(signal);
  assert.equal(h.store.listActivePositions().length, 1);
  assert.deepEqual(row().activeModes, ['shadow']);
  h.setClock(settlement + 60_000);
  const exitOnly = h.engine.saveAutoRule({ ...rule, entryLeadMinutes: 10, exitAfterCutoffMinutes: 65 }, 'exit-only', 's1');
  assert.equal(exitOnly.enabled, true);
});

test('换标的后旧页面可以停用，但旧豁免勾选不可授权新标的重新启用', t => {
  const h = liveHarness(t);
  const eventId = liveEvent.id;
  const old = { eventId, enabled: true, mode: 'live', confirmUnverifiedExemption: true,
    expectedEntryTerms: autoEntryTerms(h.store.getEvent(eventId)!) };
  assert.equal(h.engine.saveAutoRule(old, 'first', 's1').confirmUnverifiedExemption, true);
  const changed = h.engine.upsertEvent({ ...liveEvent, leg1Symbol: 'CCCUSDT' });
  const stopped = h.engine.saveAutoRule({ ...old, enabled: false }, 'stop', 's1');
  assert.equal(stopped.confirmUnverifiedExemption, false);
  const restart = { ...stopped, enabled: true, expectedEntryTerms: autoEntryTerms(changed) };
  assert.throws(() => h.engine.saveAutoRule(restart, 'unchecked', 's1'), { code: 'unverified_exemption_required' });
  assert.throws(() => h.engine.saveAutoRule({ ...restart, confirmUnverifiedExemption: 'false' }, 'string', 's1'), /人工核实/);
  assert.equal(h.store.getAutoRuleByEvent(eventId)!.enabled, false);
  assert.equal(h.engine.saveAutoRule({ ...restart, confirmUnverifiedExemption: true }, 'rechecked', 's1').enabled, true);
});

test('实盘双腿：首腿发出后调用方取消（关页、停机）不影响核单与对冲腿，停机可等执行收敛', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-detach-'));
  const nowMs = Date.UTC(2026, 11, 22, 22, 0, 0);
  const store = openExDivStore(dir, () => nowMs);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({
    dataDir: dir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: 'oil-key-12345678901234', apiSecret: 'oil-sec-12345678901234' },
    hlClient,
  });
  let caller = new AbortController();
  let leg1Outcome: 'filled' | 'uncertain' = 'filled';
  const seen: { call: string; symbol: string; aborted: boolean }[] = [];
  const leg2Gate: { release: (() => void) | null } = { release: null };
  let holdLeg2 = false;
  // 与真实连接器一致：信号已取消时不发送，回报为未成交。
  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(params) {
      seen.push({ call: 'place', symbol: params.symbol, aborted: params.signal.aborted });
      if (params.signal.aborted) return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '请求已取消，未发送' };
      if (params.symbol === 'SOXSUSDT') {
        caller.abort();
        return leg1Outcome === 'filled'
          ? { status: 'filled', filledQty: params.quantity, avgPrice: '6.85', remoteOrderId: 'bn-l1', error: null }
          : { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'aborted in flight' };
      }
      if (holdLeg2) await new Promise<void>(resolve => { leg2Gate.release = resolve; });
      return { status: 'filled', filledQty: params.quantity, avgPrice: '34.2', remoteOrderId: 'bn-l2', error: null };
    },
    async queryOrder(params) {
      seen.push({ call: 'query', symbol: params.symbol, aborted: params.signal.aborted });
      if (params.signal.aborted) return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'aborted' };
      return { status: 'filled', filledQty: params.quantity, avgPrice: '6.85', remoteOrderId: 'bn-l1', error: null };
    },
  };
  const engine = createExDivEngine({ store, feed: makeFakeFeed(() => nowMs), accounts, hlClient, binanceAdapter, now: () => nowMs });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'req-set-live', 'sess-1');
  const open = async (requestId: string) => {
    const preview = await engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal);
    caller = new AbortController();
    return engine.executeOpen({ requestId, previewId: preview.previewId }, requestId, 'sess-1', caller.signal) as Promise<{ job: ExDivJob; position: ExDivPosition | null }>;
  };

  // 1. 首腿成交的同时页面断开：对冲腿仍然发出并成交。
  const first = await open('req-detach-1');
  assert.equal(caller.signal.aborted, true);
  assert.equal(first.job.status, 'completed');
  assert.equal(first.position?.status, 'open');
  assert.deepEqual(seen.filter(item => item.symbol === 'SOXLUSDT'), [{ call: 'place', symbol: 'SOXLUSDT', aborted: false }]);

  // 2. 首腿在途时被取消、结果不确定：核单不跟随已取消的信号，查到成交后继续对冲。
  seen.length = 0;
  leg1Outcome = 'uncertain';
  const store2Dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-detach2-'));
  const store2 = openExDivStore(store2Dir, () => nowMs);
  t.after(() => { store2.close(); rmSync(store2Dir, { recursive: true, force: true }); });
  const accounts2 = createExDivAccounts({
    dataDir: store2Dir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: 'oil-key-12345678901234', apiSecret: 'oil-sec-12345678901234' },
    hlClient,
  });
  const engine2 = createExDivEngine({ store: store2, feed: makeFakeFeed(() => nowMs), accounts: accounts2, hlClient, binanceAdapter, now: () => nowMs });
  engine2.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'req-set-live', 'sess-1');
  const preview2 = await engine2.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal);
  caller = new AbortController();
  const second = await engine2.executeOpen({ requestId: 'req-detach-2', previewId: preview2.previewId }, 'req-detach-2', 'sess-1', caller.signal) as { job: ExDivJob; position: ExDivPosition | null };
  assert.equal(second.job.status, 'completed');
  assert.deepEqual(seen.map(item => `${item.call}:${item.symbol}:${item.aborted}`), ['place:SOXSUSDT:false', 'query:SOXSUSDT:false', 'place:SOXLUSDT:false']);

  // 3. 首腿发送前就已取消：干净的未发送，不发对冲腿。
  seen.length = 0;
  leg1Outcome = 'filled';
  const store3Dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-detach3-'));
  const store3 = openExDivStore(store3Dir, () => nowMs);
  t.after(() => { rmSync(store3Dir, { recursive: true, force: true }); });
  const accounts3 = createExDivAccounts({
    dataDir: store3Dir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: 'oil-key-12345678901234', apiSecret: 'oil-sec-12345678901234' },
    hlClient,
  });
  const engine3 = createExDivEngine({ store: store3, feed: makeFakeFeed(() => nowMs), accounts: accounts3, hlClient, binanceAdapter, now: () => nowMs });
  engine3.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'req-set-live', 'sess-1');
  const preview3 = await engine3.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal);
  const cancelled = new AbortController();
  cancelled.abort();
  const third = await engine3.executeOpen({ requestId: 'req-detach-3', previewId: preview3.previewId }, 'req-detach-3', 'sess-1', cancelled.signal).then(
    value => value as { job: ExDivJob },
    () => null,
  );
  assert.equal(seen.some(item => item.symbol === 'SOXLUSDT'), false, '首腿未发送时不得发对冲腿');
  if (third) assert.equal(third.job.status, 'failed');

  // 4. settled() 等到进行中的执行收敛后才返回（停机时先等它再关库）。
  const preview4 = await engine3.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal);
  holdLeg2 = true;
  caller = new AbortController();
  const running = engine3.executeOpen({ requestId: 'req-detach-4', previewId: preview4.previewId }, 'req-detach-4', 'sess-1', caller.signal) as Promise<{ job: ExDivJob }>;
  let drained = false;
  const waiting = engine3.settled().then(() => { drained = true; });
  while (!leg2Gate.release) await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(drained, false, '对冲腿在途时 settled() 不得返回');
  leg2Gate.release();
  assert.equal((await running).job.status, 'completed');
  await waiting;
  assert.equal(drained, true);
  store3.close();
});

test('实盘双腿：首腿下单与核单耗时不占对冲腿的时限，首腿变慢时对冲腿照常发出', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-slow-'));
  const nowMs = Date.UTC(2026, 11, 22, 22, 0, 0);
  const store = openExDivStore(dir, () => nowMs);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({
    dataDir: dir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: 'oil-key-12345678901234', apiSecret: 'oil-sec-12345678901234' },
    hlClient,
  });
  const settleTimeoutMs = 200;
  const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  const seen: string[] = [];
  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(params) {
      if (params.symbol === 'SOXSUSDT') {
        // 首腿下单比整个阶段时限还慢，且结果不确定。
        await wait(settleTimeoutMs + 100);
        seen.push('place:leg1');
        return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
      }
      seen.push(`place:leg2:${params.signal.aborted}`);
      if (params.signal.aborted) return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '请求已取消，未发送' };
      return { status: 'filled', filledQty: params.quantity, avgPrice: '34.2', remoteOrderId: 'bn-l2', error: null };
    },
    async queryOrder(params) {
      await wait(settleTimeoutMs / 2);
      seen.push(`query:leg1:${params.signal.aborted}`);
      if (params.signal.aborted) return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'aborted' };
      return { status: 'filled', filledQty: params.quantity, avgPrice: '6.85', remoteOrderId: 'bn-l1', error: null };
    },
  };
  const engine = createExDivEngine({ store, feed: makeFakeFeed(() => nowMs), accounts, hlClient, binanceAdapter, now: () => nowMs, settleTimeoutMs });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'req-set-live', 'sess-1');
  const preview = await engine.previewOpen({ eventId: 'seed-b-soxs-soxl-2026-12-29', notionalLeg1Usd: 500, mode: 'live' }, new AbortController().signal);
  const result = await engine.executeOpen({ requestId: 'req-slow-1', previewId: preview.previewId }, 'req-slow-1', 'sess-1', new AbortController().signal) as { job: ExDivJob; position: ExDivPosition | null };
  assert.deepEqual(seen, ['place:leg1', 'query:leg1:false', 'place:leg2:false']);
  assert.equal(result.job.status, 'completed');
  assert.equal(result.position?.status, 'open');
});

test('seeded_v4 只补入 KORU 观察事件且不触碰既有事件，删除后重启不复活', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-seed-v4-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0);
  const s1 = openExDivStore(dir, () => t0);
  // 模拟 v0.292.0（已有 seeded_v1/v2/v3，无 seeded_v4 且无 KORU 种子），且一条内置事件保持未改时间戳但被修改了备注
  const soxs = s1.getEvent('seed-b-soxs-soxl-2026-12-29')!;
  s1.upsertEvent({ ...soxs, notes: 'v3 既有事件不可被 v4 覆盖' });
  s1.deleteEvent('seed-a-koru-ewy-2026-12-29');
  s1.db.prepare('DELETE FROM meta WHERE key = ?').run('seeded_v4');
  s1.close();

  // 1. v3 -> v4 升级：补入 KORU 观察事件，绝不覆写既有事件
  const s2 = openExDivStore(dir, () => t0 + 60_000);
  const koru = s2.getEvent('seed-a-koru-ewy-2026-12-29');
  assert.ok(koru);
  assert.equal(koru.leg1.symbol, 'KORUUSDT');
  assert.equal(koru.leg2.symbol, 'EWYUSDT');
  assert.equal(koru.leg1.dividendUsd, 0);
  assert.equal(koru.exemptionStatus, 'verified');
  assert.equal(s2.getEvent('seed-b-soxs-soxl-2026-12-29')?.notes, 'v3 既有事件不可被 v4 覆盖');

  // 2. 用户删除 KORU 后重启：不得复活
  s2.deleteEvent('seed-a-koru-ewy-2026-12-29');
  s2.close();

  const s3 = openExDivStore(dir, () => t0 + 120_000);
  try {
    assert.equal(s3.getEvent('seed-a-koru-ewy-2026-12-29'), null);
  } finally {
    s3.close();
  }
});

test('KORU 实物穿透监控抓取 CSV 后绝不改写 leg1.dividendUsd，previewOpen 仍按仅观察拒绝，且持久化缓存重启生效', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-koru-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const nowMs = Date.UTC(2026, 11, 16, 18, 0, 0);
  const store = openExDivStore(dir, () => nowMs);
  const hlClient = makeFakeHlClient();
  const accounts = createExDivAccounts({ dataDir: dir, hlClient });
  const csvBody = [
    'Shares Outstanding:119148482',
    'TradeDate,AccountTicker,StockTicker,SecurityDescription,Shares,Price,MarketValue,Cusip,HoldingsPercent',
    '12/16/2026,KORU,EWY,EWY SWAP ASSET LEG,5000000,120.80,604000000,,88.0',
    '12/16/2026,KORU,EWY,ISHARES MSCI SOUTH KOREA ETF,3122750,120.80,377228200,464286772,55.12',
  ].join('\n');

  const baseFeed = makeFakeFeed(() => nowMs);
  const binanceCache = new Map<string, ExDivLegQuote>();
  const feed: ExDivMarketFeed = {
    ...baseFeed,
    async refreshEvents(events, signal, extra) {
      const m = await baseFeed.refreshEvents(events, signal, extra);
      binanceCache.set('KORUUSDT', {
        ...m.get('seed-a-koru-ewy-2026-12-29')!.leg1!,
        symbol: 'KORUUSDT', mid: 5.80, bid: 5.79, ask: 5.81, markPrice: 5.80, indexPrice: 5.84, fundingRate: 0.00003, receivedAt: nowMs,
      });
      binanceCache.set('EWYUSDT', {
        ...m.get('seed-a-koru-ewy-2026-12-29')!.leg2!,
        symbol: 'EWYUSDT', mid: 120.80, bid: 120.78, ask: 120.82, markPrice: 120.80, indexPrice: 120.78, fundingRate: 0, receivedAt: nowMs,
      });
      return m;
    },
    getCachedBinanceQuote: sym => binanceCache.get(sym) ?? null,
  };

  let koruFetchCalls = 0;
  const engine = createExDivEngine({
    store,
    feed,
    accounts,
    hlClient,
    now: () => nowMs,
    fetchImpl: async url => {
      if (url.includes('direxion.com/holdings/KORU.csv')) {
        koruFetchCalls++;
        return new Response(csvBody, { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  // refreshQuotes 绝不串行拉取 Direxion CSV
  await engine.refreshQuotes(new AbortController().signal);
  assert.equal(koruFetchCalls, 0);

  // 独立刷新 KORU.csv
  await engine.refreshKoruHoldings(new AbortController().signal);
  assert.equal(koruFetchCalls, 1);

  const view = engine.stateView();
  assert.ok(view.koruMonitor);
  assert.equal(view.koruMonitor.holdings?.tradeDate, '2026-12-16');
  assert.equal(view.koruMonitor.holdings?.sharesOutstanding, 119_148_482);
  assert.equal(view.koruMonitor.valuation?.dilutionPct, 7.05);
  assert.equal(view.koruMonitor.market.koruBasisBp, -68.49);

  // 严守：绝不改写 events.leg1.dividendUsd，且 previewOpen 必须按“仅观察”拒绝
  const koruEvt = store.getEvent('seed-a-koru-ewy-2026-12-29')!;
  assert.equal(koruEvt.leg1.dividendUsd, 0);
  await assert.rejects(
    () => engine.previewOpen({ eventId: 'seed-a-koru-ewy-2026-12-29', notionalLeg1Usd: 500, mode: 'shadow' }, new AbortController().signal),
    (err: unknown) => err instanceof ContractError && err.code === 'entry_blocked' && /仅观察/.test(err.message),
  );
  store.close();

  // 重启后从 meta 恢复缓存快照；且损坏的 JSON 静默忽略不崩启动
  const store2 = openExDivStore(dir, () => nowMs + 60_000);
  try {
    const engine2 = createExDivEngine({ store: store2, feed, accounts, hlClient, now: () => nowMs + 60_000 });
    assert.equal(engine2.stateView().koruMonitor?.holdings?.sharesOutstanding, 119_148_482);

    store2.setMeta('koru_holdings_cache', '{broken-json');
    const engine3 = createExDivEngine({ store: store2, feed, accounts, hlClient, now: () => nowMs + 60_000 });
    assert.equal(engine3.stateView().koruMonitor?.holdings, null);
  } finally {
    store2.close();
  }
});

test('路径 A 开仓按双腿指数价配比计算预览与实盘二腿对冲量，缺 indexPrice 回退 mid 口径', async t => {
  const h = liveHarness(t);
  const pathAEvent = h.engine.upsertEvent({
    id: 'test-path-a-idx',
    path: 'A',
    name: '路径A指数配比',
    exDate: '2026-12-29',
    leg1Symbol: 'KORUUSDT',
    leg1DividendUsd: 0.6,
    leg2Symbol: 'EWYUSDT',
    leg2OpenSide: 'long',
    hedgeRatio: 3,
  });

  let useIndex = true;
  const origFetch = h.feed.fetchEventQuote.bind(h.feed);
  h.feed.fetchEventQuote = async (event, sig) => {
    const q = await origFetch(event, sig);
    if (event.id !== pathAEvent.id) return q;
    return {
      ...q,
      leg1: {
        ...q.leg1!,
        bid: 5.0, ask: 5.01, mid: 5.0, markPrice: 5.0,
        ...(useIndex ? { indexPrice: 6.0 } : {}),
        bids: [{ price: 5.0, size: 10_000 }], asks: [{ price: 5.01, size: 10_000 }],
      },
      leg2: {
        ...q.leg2!,
        bid: 119.98, ask: 120.0, mid: 120.0, markPrice: 120.0,
        ...(useIndex ? { indexPrice: 120.0 } : {}),
        bids: [{ price: 119.98, size: 5_000 }], asks: [{ price: 120.0, size: 5_000 }],
      },
    };
  };

  // 1. 双腿均有 indexPrice：leg1Qty = 500 / 5 = 100，按指数价配比 leg2Qty = (100 * 6 * 3) / 120 = 15（若按 mid 为 12.5）
  const prvIdx = await h.engine.previewOpen({ eventId: pathAEvent.id, notionalLeg1Usd: 500, mode: 'live' }, signal);
  assert.equal(prvIdx.leg1.quantity, '100');
  assert.equal(prvIdx.leg2.quantity, '15');

  // 2. 实盘首腿部分成交 60 股：二腿对冲量按 (60 * 6 * 3) / 120 = 9 股（而非按 mid 的 7.5 股）
  const origFill = h.api.fill;
  h.api.fill = async p => {
    if (p.symbol === 'KORUUSDT') {
      return { status: 'partial', filledQty: '60', avgPrice: '5.0', remoteOrderId: 'r-koru-1', error: null };
    }
    return { status: 'filled', filledQty: p.quantity, avgPrice: '120.0', remoteOrderId: 'r-ewy-1', error: null };
  };
  const opened = await h.engine.executeOpen(
    { requestId: 'req-idx-open-1', previewId: prvIdx.previewId, confirmUnverifiedExemption: true },
    'req-idx-open-1', 's1', signal,
  ) as { position: ExDivPosition; job: ExDivJob };
  assert.equal(opened.job.status, 'completed');
  assert.equal(opened.position.leg1Qty, '60');
  assert.equal(opened.position.leg2Qty, '9');
  assert.equal(opened.position.initialLeg2NotionalUsd, 1080); // 9 * 120
  h.api.fill = origFill;

  // 3. 缺少 indexPrice 回退 mid 配比：leg2Qty = (100 * 5 * 3) / 120 = 12.5
  useIndex = false;
  const prvFallback = await h.engine.previewOpen({ eventId: pathAEvent.id, notionalLeg1Usd: 500, mode: 'live' }, signal);
  assert.equal(prvFallback.leg1.quantity, '100');
  assert.equal(prvFallback.leg2.quantity, '12.5');
});

test('自动规则分批冷却（sliceCooldownSeconds）双重生效，且全零成交失败不触发冷却', async t => {
  const h = liveHarness(t);
  const t0 = Date.UTC(2026, 11, 28, 23, 0, 0);
  h.setClock(t0);
  h.engine.saveAutoRule({
    eventId: liveEvent.id,
    enabled: true,
    mode: 'live',
    confirmUnverifiedExemption: true,
    expectedEntryTerms: autoEntryTerms(h.store.getEvent(liveEvent.id)!),
    sliceNotionalUsd: 250,
    maxTotalNotionalUsd: 750,
    sliceCooldownSeconds: 300,
    minNetYieldBp: 0,
  }, 'rule-cooldown', 's1');
  await h.engine.refreshQuotes(signal);

  // 第 1 拍：首腿被拒零成交（failed）→ 不应计入冷却
  const origFill = h.api.fill;
  let rejectLeg1 = true;
  h.api.fill = async p => {
    if (rejectLeg1 && p.symbol === 'AAAUSDT') {
      return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'ioc zero fill' };
    }
    return origFill(p);
  };
  await h.engine.evaluateAutoRules(signal);
  assert.equal(h.store.listJobs().length, 1);
  assert.equal(h.store.listJobs()[0]!.status, 'failed');
  assert.equal(h.store.listActivePositions().length, 0);

  // 第 2 拍（仅过 10 秒 < 300 秒冷却）：零成交不计冷却，立即允许再次发单并成功建仓
  rejectLeg1 = false;
  h.setClock(t0 + 10_000);
  await h.engine.refreshQuotes(signal);
  await h.engine.evaluateAutoRules(signal);
  assert.equal(h.store.listActivePositions().length, 1);
  assert.equal(h.store.listActivePositions()[0]!.leg1Qty, '10');
  const placedAfterFirst = h.placed.length;

  // 第 3 拍（过 120 秒 < 300 秒冷却）：严格拦截，不发新单
  h.setClock(t0 + 130_000);
  await h.engine.refreshQuotes(signal);
  await h.engine.evaluateAutoRules(signal);
  assert.equal(h.placed.length, placedAfterFirst);
  assert.match(h.store.getAutoRuleByEvent(liveEvent.id)!.lastAction ?? '', /冷却/);

  // 第 4 拍（过 310 秒 >= 300 秒冷却）：冷却结束，发第 2 批并合入主仓
  h.setClock(t0 + 320_000);
  await h.engine.refreshQuotes(signal);
  await h.engine.evaluateAutoRules(signal);
  assert.equal(h.placed.length, placedAfterFirst + 2);
  assert.equal(h.store.listActivePositions().length, 1);
  assert.equal(h.store.listActivePositions()[0]!.leg1Qty, '20');
  assert.equal(h.store.listActivePositions()[0]!.mergedSlices, 2);
});

test('同事件成功开仓原子合仓（递增 revision 作废旧平仓预览）、对冲失败独立隔离及旧库多仓兼容', async t => {
  const h = liveHarness(t);
  let fillPrices = { l1: '25', l2: '25' };
  let failLeg2 = false;
  h.api.fill = async p => {
    if (failLeg2 && p.symbol === 'BBBUSDT') {
      return { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'hedge rejected' };
    }
    return {
      status: 'filled',
      filledQty: p.quantity,
      avgPrice: p.symbol === 'AAAUSDT' ? fillPrices.l1 : fillPrices.l2,
      remoteOrderId: 'r-' + p.clientOrderId,
      error: null,
    };
  };

  // 第 1 批开仓：10 @ 25 / 10 @ 25
  const p1 = await h.open();
  assert.equal(p1.leg1Qty, '10');
  assert.equal(p1.leg2Qty, '10');
  assert.equal(p1.mergedSlices, 1);
  assert.equal(p1.initialLeg2NotionalUsd, 250);
  const revBefore = p1.revision ?? 0;

  // 生成平仓预览（基于合仓前 revision）
  const staleClose = await h.engine.previewClose({ positionId: p1.id }, signal);

  // 第 2 批开仓：leg1 10 @ 20（名义 $200）→ leg2 按实际成交名义额对冲 200/25 = 8 股 @ 30
  // 合入 p1：数量 20 / 18，加权均价 22.5 / (10*25 + 8*30)/18 = 27.222222，initialLeg2NotionalUsd = 490，revision 递增
  fillPrices = { l1: '20', l2: '30' };
  const pMerged = await h.open();
  assert.equal(pMerged.id, p1.id);
  assert.equal(pMerged.leg1Qty, '20');
  assert.equal(pMerged.leg2Qty, '18');
  assert.equal(pMerged.leg1EntryPrice, 22.5);
  assert.ok(Math.abs(pMerged.leg2EntryPrice - (10 * 25 + 8 * 30) / 18) < 1e-6);
  assert.equal(pMerged.mergedSlices, 2);
  assert.equal(pMerged.initialLeg2NotionalUsd, 490);
  assert.equal(pMerged.revision, revBefore + 1);
  assert.equal(h.store.listActivePositions().length, 1);

  // 合仓前生成的平仓预览必须因 position_changed 失效
  await assert.rejects(
    h.close(staleClose.previewId, 'close-stale-after-merge'),
    { code: 'position_changed' },
  );

  // 旧库多仓兼容：人工写入第 2 条同事件 open 持仓（openedAt 更晚），第 3 批开仓只合入最早的 p1，不动 legacyRow
  const legacyRow: ExDivPosition = {
    ...p1,
    id: 'exp-legacy-second',
    leg1Qty: '5',
    leg2Qty: '5',
    openedAt: p1.openedAt + 60_000,
    updatedAt: p1.openedAt + 60_000,
  };
  h.store.upsertPosition(legacyRow);
  fillPrices = { l1: '25', l2: '25' };
  const pAfterLegacy = await h.open();
  assert.equal(pAfterLegacy.id, p1.id);
  assert.equal(pAfterLegacy.leg1Qty, '30');
  assert.equal(pAfterLegacy.mergedSlices, 3);
  assert.equal(h.store.getPosition(legacyRow.id)?.leg1Qty, '5');

  // 对冲失败转 attention 绝不合入已有 open 主仓，必须独立落仓位隔离
  failLeg2 = true;
  const pAttn = await h.open();
  assert.notEqual(pAttn.id, p1.id);
  assert.equal(pAttn.status, 'attention');
  const mainStillOpen = h.store.getPosition(p1.id)!;
  assert.equal(mainStillOpen.status, 'open');
  assert.equal(mainStillOpen.leg1Qty, '30');
  assert.equal(mainStillOpen.mergedSlices, 3);
});

test('B-P1-1: reconcilePosition 核实第 2 批 open 异常单两腿成交后自动合仓并按 openLeg2IndexPrice 累加 initialLeg2NotionalUsd', async t => {
  const h = liveHarness(t);
  const pathAEvent = h.engine.upsertEvent({
    id: 'test-patha-merge-rec',
    path: 'A',
    name: 'PathA 合并核单',
    exDate: '2026-12-29',
    leg1Symbol: 'AAAUSDT',
    leg2Symbol: 'BBBUSDT',
    leg1DividendUsd: 2,
    hedgeRatio: 1,
  });

  // 给 leg1/leg2 注入显式 indexPrice（leg2 indexPrice=24，故意区别于成交价 26，以验证使用 openLeg2IndexPrice）
  const origFetch = h.feed.fetchEventQuote;
  h.feed.fetchEventQuote = async (event, sig) => {
    const q = await origFetch(event, sig);
    if (event.id === pathAEvent.id && q.leg1 && q.leg2) {
      q.leg1.indexPrice = 25;
      q.leg2.indexPrice = 24;
    }
    return q;
  };

  let uncertainLeg2 = false;
  h.api.fill = async p => {
    if (uncertainLeg2 && p.symbol === 'BBBUSDT') {
      return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
    }
    return {
      status: 'filled',
      filledQty: p.quantity,
      avgPrice: p.symbol === 'BBBUSDT' ? '26' : '25',
      remoteOrderId: 'r-' + p.clientOrderId,
      error: null,
    };
  };

  // 第 1 批正常开仓：建立主仓 p1
  const p1 = await h.open(pathAEvent.id);
  assert.equal(p1.status, 'open');
  assert.equal(p1.mergedSlices, 1);
  const expectedBatchInitial = Math.round(Number(p1.leg2Qty) * 24 * 100) / 100;
  assert.equal(p1.initialLeg2NotionalUsd, expectedBatchInitial);

  // 第 2 批开仓 leg2 变 uncertain → 生成独立临时 attention 仓 pTemp 及保存 openLeg2IndexPrice=24 的任务
  uncertainLeg2 = true;
  const pTemp = await h.open(pathAEvent.id);
  assert.notEqual(pTemp.id, p1.id);
  assert.equal(pTemp.status, 'attention');
  const batch2Job = h.store.listJobs().find(j => j.positionId === pTemp.id)!;
  assert.equal(batch2Job.openLeg2IndexPrice, 24);
  const batch2Leg2Req = batch2Job.legs.find(l => l.legIndex === 2)!.requestedQty;

  // 核单返回 leg2 完整成交（成交均价 26，但 initialLeg2NotionalUsd 必须按 openLeg2IndexPrice=24 累加）
  h.api.query = async () => ({
    status: 'filled',
    filledQty: batch2Leg2Req,
    avgPrice: '26',
    remoteOrderId: 'r-rec-l2',
    error: null,
  });
  const merged = await h.engine.reconcilePosition(pTemp.id, 'rec-open-merge-1', 's1', signal);
  assert.equal(merged.id, p1.id);
  assert.equal(merged.status, 'open');
  assert.equal(merged.mergedSlices, 2);
  assert.equal(Number(merged.leg1Qty), Number(p1.leg1Qty) * 2);
  assert.equal(Number(merged.leg2Qty), Math.round((Number(p1.leg2Qty) + Number(batch2Leg2Req)) * 100) / 100);
  const expectedMergedInitial = Math.round((expectedBatchInitial + Number(batch2Leg2Req) * 24) * 100) / 100;
  assert.equal(merged.initialLeg2NotionalUsd, expectedMergedInitial);

  // 临时仓已关闭清零，关联任务指向主仓，活跃仓位仅剩 1 条
  const closedTemp = h.store.getPosition(pTemp.id)!;
  assert.equal(closedTemp.status, 'closed');
  assert.equal(closedTemp.leg1Qty, '0');
  assert.equal(closedTemp.leg2Qty, '0');
  assert.equal(closedTemp.notionalLeg1Usd, 0);
  assert.equal(closedTemp.attentionReason, null);
  assert.equal(h.store.getJob(batch2Job.id)?.positionId, p1.id);
  assert.equal(h.store.getJob(batch2Job.id)?.status, 'completed');
  assert.equal(h.store.listActivePositions().length, 1);

  // 无已有主仓时：单批 open 异常单核单完成后应补全 initialLeg2NotionalUsd 与 mergedSlices=1
  const hSingle = liveHarness(t);
  const singleEv = hSingle.engine.upsertEvent({
    id: 'test-patha-single-rec',
    path: 'A',
    name: 'PathA 单批核单',
    exDate: '2026-12-29',
    leg1Symbol: 'AAAUSDT',
    leg2Symbol: 'BBBUSDT',
    leg1DividendUsd: 2,
    hedgeRatio: 1,
  });
  const origSingleFetch = hSingle.feed.fetchEventQuote;
  hSingle.feed.fetchEventQuote = async (ev, sig) => {
    const q = await origSingleFetch(ev, sig);
    if (ev.id === singleEv.id && q.leg1 && q.leg2) {
      q.leg1.indexPrice = 25;
      q.leg2.indexPrice = 24;
    }
    return q;
  };
  hSingle.api.fill = async p => p.symbol === 'BBBUSDT'
    ? { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' }
    : { status: 'filled', filledQty: p.quantity, avgPrice: '25', remoteOrderId: 'r-' + p.clientOrderId, error: null };
  const pSingleAttn = await hSingle.open(singleEv.id);
  const singleJob = hSingle.store.listJobs().find(j => j.positionId === pSingleAttn.id)!;
  const singleL2Qty = singleJob.legs.find(l => l.legIndex === 2)!.requestedQty;
  hSingle.api.query = async () => ({ status: 'filled', filledQty: singleL2Qty, avgPrice: '26', remoteOrderId: 'r-single-l2', error: null });
  const pSingleOpen = await hSingle.engine.reconcilePosition(pSingleAttn.id, 'rec-single-open', 's1', signal);
  assert.equal(pSingleOpen.id, pSingleAttn.id);
  assert.equal(pSingleOpen.status, 'open');
  assert.equal(pSingleOpen.mergedSlices, 1);
  assert.equal(pSingleOpen.initialLeg2NotionalUsd, Math.round(Number(singleL2Qty) * 24 * 100) / 100);
});

test('B-P2-1: 实盘直接部分平仓与 reconcilePosition 部分平仓均等比缩放 initialLeg2NotionalUsd', async t => {
  const h = liveHarness(t);
  const origFill = h.api.fill;
  h.api.fill = async p => ({ ...await origFill(p), avgPrice: '25' });

  // 开仓：leg1=10, leg2=10, initialLeg2NotionalUsd=250
  const p1 = await h.open();
  assert.equal(p1.leg1Qty, '10');
  assert.equal(p1.initialLeg2NotionalUsd, 250);

  // 1. 直接部分平仓 50%（leg1 成交 5 / leg2 成交 5）→ initialLeg2NotionalUsd 等比缩为 125
  const prvClose1 = await h.engine.previewClose({ positionId: p1.id }, signal);
  h.api.fill = async p => p.symbol === 'AAAUSDT'
    ? { status: 'partial', filledQty: '5', avgPrice: '25', remoteOrderId: 'r-c1', error: null }
    : { status: 'filled', filledQty: p.quantity, avgPrice: '25', remoteOrderId: 'r-c2', error: null };
  const afterDirectPartial = await h.close(prvClose1.previewId, 'close-partial-direct');
  assert.equal(afterDirectPartial.position.status, 'open');
  assert.equal(afterDirectPartial.position.leg1Qty, '5');
  assert.equal(afterDirectPartial.position.initialLeg2NotionalUsd, 125);

  // 2. reconcilePosition 部分平仓：再平 2 股（leg1 partial 2，leg2 uncertain → 核单确认 2 股）→ initialLeg2NotionalUsd = 125 * (3/5) = 75
  const prvClose2 = await h.engine.previewClose({ positionId: p1.id }, signal);
  h.api.fill = async p => p.symbol === 'AAAUSDT'
    ? { status: 'partial', filledQty: '2', avgPrice: '25', remoteOrderId: 'r-c3', error: null }
    : { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
  const attnPartial = await h.close(prvClose2.previewId, 'close-partial-uncertain');
  assert.equal(attnPartial.position.status, 'attention');
  h.api.query = async () => ({ status: 'filled', filledQty: '2', avgPrice: '25', remoteOrderId: 'r-c4', error: null });
  const afterRecPartial = await h.engine.reconcilePosition(p1.id, 'rec-partial-close', 's1', signal);
  assert.equal(afterRecPartial.status, 'open');
  assert.equal(afterRecPartial.leg1Qty, '3');
  assert.equal(afterRecPartial.initialLeg2NotionalUsd, 75);
});

test('B-P2-5 & F-P2-1: shadow 模式不同 shadowDividend 不合仓，且 stateView().recentJobs 超过 40 条历史任务仍保留在途/异常任务', async t => {
  const h = liveHarness(t);

  // 1. 路径 C shadow 模式不同 shadowDividend（1.0 vs 2.0）不得合并为同一仓位
  const e1 = h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 1.0 });
  h.setClock(e1.cutoffUtcMs - 3_600_000);
  const prv1 = await h.engine.previewOpen({ eventId: e1.id, mode: 'shadow', notionalLeg1Usd: 250 }, signal);
  const res1 = await h.engine.executeOpen({ requestId: 'sh-div-1', previewId: prv1.previewId }, 'sh-div-1', 's1', signal) as { position: ExDivPosition };
  assert.equal(res1.position.shadowDividend?.usd, 1.0);

  h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 2.0 });
  const prv2 = await h.engine.previewOpen({ eventId: e1.id, mode: 'shadow', notionalLeg1Usd: 250 }, signal);
  const res2 = await h.engine.executeOpen({ requestId: 'sh-div-2', previewId: prv2.previewId }, 'sh-div-2', 's1', signal) as { position: ExDivPosition };
  assert.equal(res2.position.shadowDividend?.usd, 2.0);
  assert.notEqual(res1.position.id, res2.position.id);
  assert.equal(h.store.listActivePositions().filter(p => p.eventId === e1.id).length, 2);

  // 2. 超过 40 条更新的 completed 历史任务后，更早的 attention / running 任务仍保留在 stateView().recentJobs 中
  const tBase = e1.cutoffUtcMs - 3_600_000;
  const oldAttnJob: ExDivJob = {
    id: 'exj-old-attn',
    requestId: 'req-old-attn',
    eventId: liveEvent.id,
    positionId: 'exp-old-attn',
    action: 'open',
    mode: 'live',
    source: 'manual',
    status: 'attention',
    notionalLeg1Usd: 250,
    message: 'older attention',
    createdAt: tBase - 200_000,
    updatedAt: tBase - 200_000,
    legs: [],
  };
  const oldRunJob: ExDivJob = {
    ...oldAttnJob,
    id: 'exj-old-run',
    requestId: 'req-old-run',
    status: 'running',
    message: 'older running',
    createdAt: tBase - 190_000,
    updatedAt: tBase - 190_000,
  };
  h.store.upsertJob(oldAttnJob);
  h.store.upsertJob(oldRunJob);
  for (let i = 0; i < 45; i++) {
    h.store.upsertJob({
      ...oldAttnJob,
      id: `exj-hist-${i}`,
      requestId: `req-hist-${i}`,
      status: 'completed',
      message: `hist ${i}`,
      createdAt: tBase - 100_000 + i * 1000,
      updatedAt: tBase - 100_000 + i * 1000,
    });
  }
  const recent = h.engine.stateView().recentJobs;
  const recentIds = recent.map(j => j.id);
  assert.ok(recentIds.includes('exj-old-attn'), 'recentJobs must keep older attention job beyond 40 history rows');
  assert.ok(recentIds.includes('exj-old-run'), 'recentJobs must keep older running job beyond 40 history rows');
  assert.equal(new Set(recentIds).size, recentIds.length, 'recentJobs must not contain duplicates');
  for (let i = 1; i < recent.length; i++) {
    assert.ok(recent[i - 1]!.updatedAt >= recent[i]!.updatedAt, 'recentJobs must be sorted by updatedAt desc');
  }
});

test('P0-4 & P0-5: floorStep/roundTick 支持科学计数法且缺规则 fail-closed，Binance mapReport 缺失/非法成交量转 uncertain', async t => {
  // 1. P0-4 科学计数法与精确十进制取整（无浮点头尾漂移、绝不向上误舍入）
  assert.equal(floorStep(0.000037, '1e-5', 'TESTUSDT'), '0.00003');
  assert.equal(floorStep(0.00074, '2.5e-4', 'TESTUSDT'), '0.0005');
  assert.equal(floorStep(0.6, '0.1', 'TESTUSDT'), '0.6');
  assert.equal(roundTick(0.000031, '1e-5', 'long', 'TESTUSDT'), '0.00004');
  assert.equal(roundTick(0.000039, '1e-5', 'short', 'TESTUSDT'), '0.00003');
  assert.equal(roundTick(0.000001, '1e-5', 'short', 'TESTUSDT'), '0.00001');

  // 缺失或非法 stepSize/tickSize 必须 fail-closed 抛 503 missing_symbol_rule
  for (const bad of [null, '', '0', '-0.01', 'abc']) {
    assert.throws(() => floorStep(10, bad, 'BADUSDT'), (err: unknown) => err instanceof ContractError && err.code === 'missing_symbol_rule');
    assert.throws(() => roundTick(10, bad, 'long', 'BADUSDT'), (err: unknown) => err instanceof ContractError && err.code === 'missing_symbol_rule');
  }

  // 预览阶段缺 Binance stepSize/tickSize 也必须 fail-closed 拦截
  const h = liveHarness(t);
  const origFetch = h.feed.fetchEventQuote.bind(h.feed);
  h.feed.fetchEventQuote = async (ev, sig) => {
    const q = await origFetch(ev, sig);
    return { ...q, leg1: q.leg1 ? { ...q.leg1, stepSize: null } : null };
  };
  await assert.rejects(
    h.engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250 }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 503 && err.code === 'missing_symbol_rule',
  );
  h.feed.fetchEventQuote = origFetch;

  // 2. P0-5 Binance mapReport 遇到空串/NaN/负值 executedQty 的 CANCELED/EXPIRED 必须返 uncertain，绝不伪造零成交撤单
  for (const badQty of ['', 'NaN', '-1', 'abc']) {
    const fakeFetch: typeof fetch = (async (input, init) => {
      const url = String(input);
      if (url.includes('/fapi/v1/exchangeInfo')) {
        return new Response(JSON.stringify({
          symbols: [{
            symbol: 'SOXSUSDT', status: 'TRADING', contractType: 'PERPETUAL', quoteAsset: 'USDT',
            filters: [
              { filterType: 'PRICE_FILTER', tickSize: '0.01' },
              { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          }],
        }), { status: 200 });
      }
      if (url.includes('/fapi/v1/order') && init?.method === 'GET') {
        return new Response(JSON.stringify({
          orderId: 901, clientOrderId: 'exdBadQty01',
          symbol: 'SOXSUSDT', side: 'SELL', type: 'LIMIT', timeInForce: 'IOC',
          price: '6.80', positionSide: 'BOTH', reduceOnly: false,
          status: 'EXPIRED', origQty: '10', executedQty: badQty, avgPrice: '0',
          updateTime: 1_700_000_000_000,
        }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    const adapter = createDefaultBinanceAdapter(fakeFetch, () => 1_700_000_000_000);
    const res = await adapter.queryOrder({
      binding: OIL_BINDING, credentials: { apiKey: 'k-p05-1', apiSecret: 's-p05-1' },
      symbol: 'SOXSUSDT', side: 'short', reduceOnly: false, quantity: '10', limitPrice: '6.80',
      clientOrderId: 'exdBadQty01', remoteOrderId: null, signal,
    });
    assert.equal(res.status, 'uncertain', `bad executedQty=${JSON.stringify(badQty)} must be uncertain`);
  }
});

test('P1-4 & P1-18: 下调 maxSingleNotionalUsd 后仍允许停用高额自动规则，且 4 项同步写操作与回执原子提交', async t => {
  const h = liveHarness(t);
  const terms = autoEntryTerms(h.store.getEvent(liveEvent.id)!);
  // 先在 maxSingleNotionalUsd=2000 下启用 slice=1500 的规则
  const armed = h.engine.saveAutoRule({
    eventId: liveEvent.id, enabled: true, mode: 'live', confirmUnverifiedExemption: true,
    expectedEntryTerms: terms, sliceNotionalUsd: 1500, maxTotalNotionalUsd: 3000,
  }, 'rule-high-1', 's1');
  assert.equal(armed.enabled, true);

  // 下调单次上限到 500
  h.engine.saveSettings({
    expectedRevision: h.store.getSettings().revision,
    settings: { maxSingleNotionalUsd: 500 },
  }, 'lower-cap-1', 's1');

  // 启用仍按新上限拦截
  assert.throws(() => h.engine.saveAutoRule({
    ...armed, enabled: true, expectedEntryTerms: terms,
  }, 'rule-enable-blocked', 's1'), (err: unknown) => err instanceof ContractError && err.code === 'invalid_rule_value');

  // 停用（enabled: false）必须放行，不阻塞急停！
  const stopped = h.engine.saveAutoRule({
    ...armed, enabled: false, expectedEntryTerms: terms,
  }, 'rule-disable-ok', 's1');
  assert.equal(stopped.enabled, false);
  assert.equal(h.store.getAutoRuleByEvent(liveEvent.id)?.enabled, false);

  // P1-18: 注入 saveTradeRequest 失败时，saveSettings / saveKoruRebalanceConfig / saveAutoRule / dismissPosition 业务表与回执表整事务回滚
  const origSaveReq = h.store.saveTradeRequest.bind(h.store);
  let failAcceptedOnce = false;
  h.store.saveTradeRequest = rec => {
    if (failAcceptedOnce && rec.state === 'accepted') {
      failAcceptedOnce = false;
      throw new Error('injected_trade_request_fail');
    }
    origSaveReq(rec);
  };

  const revBeforeSettings = h.store.getSettings().revision;
  failAcceptedOnce = true;
  assert.throws(() => h.engine.saveSettings({
    expectedRevision: revBeforeSettings, settings: { defaultNotionalUsd: 333 },
  }, 'tx-fail-settings', 's1'), /injected_trade_request_fail/);
  assert.equal(h.store.getSettings().revision, revBeforeSettings);
  assert.equal(h.store.getTradeRequest('tx-fail-settings', 's1'), null);

  const revBeforeCfg = h.store.getKoruRebalanceConfig().revision;
  failAcceptedOnce = true;
  assert.throws(() => h.engine.saveKoruRebalanceConfig({
    expectedRevision: revBeforeCfg, config: { minDriftPct: 5 },
  }, 'tx-fail-cfg', 's1'), /injected_trade_request_fail/);
  assert.equal(h.store.getKoruRebalanceConfig().revision, revBeforeCfg);
  assert.equal(h.store.getTradeRequest('tx-fail-cfg', 's1'), null);

  const ruleUpdatedBefore = h.store.getAutoRuleByEvent(liveEvent.id)!.updatedAt;
  failAcceptedOnce = true;
  assert.throws(() => h.engine.saveAutoRule({
    ...stopped, sliceNotionalUsd: 200, maxTotalNotionalUsd: 400, enabled: false,
  }, 'tx-fail-rule', 's1'), /injected_trade_request_fail/);
  assert.equal(h.store.getAutoRuleByEvent(liveEvent.id)!.updatedAt, ruleUpdatedBefore);
  assert.equal(h.store.getTradeRequest('tx-fail-rule', 's1'), null);

  const posAttn: ExDivPosition = {
    id: 'exp-tx-dismiss-1', eventId: liveEvent.id, eventName: liveEvent.name, path: 'B', mode: 'live',
    status: 'attention', leg1Venue: 'binance', leg1Symbol: 'AAAUSDT', leg1Side: 'short', leg1Qty: '10',
    leg1EntryPrice: 25, leg1ClosePrice: null, leg2Venue: 'binance', leg2Symbol: 'BBBUSDT', leg2Side: 'short',
    leg2Qty: '10', leg2EntryPrice: 25, leg2ClosePrice: null, notionalLeg1Usd: 250, estimatedPnlUsd: 0,
    realizedPnlUsd: null, attentionReason: 'test', openedAt: 1000, closedAt: null, updatedAt: 1000,
  };
  h.store.upsertPosition(posAttn);
  failAcceptedOnce = true;
  assert.throws(() => h.engine.dismissPosition(posAttn.id, 'tx-fail-dismiss', 's1'), /injected_trade_request_fail/);
  assert.equal(h.store.getPosition(posAttn.id)?.status, 'attention');
  assert.equal(h.store.getTradeRequest('tx-fail-dismiss', 's1'), null);
  h.store.saveTradeRequest = origSaveReq;
});

test('P1-10 & P1-11: HlXyzClient 回执冲突/缺均价/预取消、unknownOid 捞回成交、超 2000 分页去重与多终态部分成交，以及发单前失败不误落 attention', async t => {
  const cloid = '0x' + 'ef'.repeat(16);
  let clock = 1_700_000_000_000;
  const baseKey = { address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY, agent: TEST_AGENT_ADDR, validUntil: clock + 600_000 };

  // 1. placeIocOrder: 预取消信号零网络发单直接 rejected；error+filled 冲突与 avgPx 缺失/零均返回 uncertain
  let fetchCalls = 0;
  let mockResponse: unknown = { status: 'ok', response: { data: { statuses: [{ error: 'err', filled: { totalSz: '5', avgPx: '48', oid: 1 } }] } } };
  const hlCli = createHlXyzClient({
    now: () => clock,
    fetchImpl: (async () => {
      fetchCalls++;
      return new Response(JSON.stringify(mockResponse), { status: 200 });
    }) as typeof fetch,
  });
  const abortedAc = new AbortController();
  abortedAc.abort();
  const rAbort = await hlCli.placeIocOrder({
    key: baseKey, assetId: 110000, szDecimals: 2, coin: 'xyz:URNM', side: 'short',
    price: 48, size: 10, reduceOnly: false, cloid, signal: abortedAc.signal,
  });
  assert.equal(rAbort.outcome, 'rejected');
  assert.equal(fetchCalls, 0);

  const rConflict = await hlCli.placeIocOrder({
    key: baseKey, assetId: 110000, szDecimals: 2, coin: 'xyz:URNM', side: 'short',
    price: 48, size: 10, reduceOnly: false, cloid, signal,
  });
  assert.equal(rConflict.outcome, 'uncertain');

  mockResponse = { status: 'ok', response: { data: { statuses: [{ filled: { totalSz: '4', avgPx: '0', oid: 2, cloid, coin: 'xyz:URNM' } }] } } };
  const rZeroPx = await hlCli.placeIocOrder({
    key: baseKey, assetId: 110000, szDecimals: 2, coin: 'xyz:URNM', side: 'short',
    price: 48, size: 10, reduceOnly: false, cloid, signal,
  });
  assert.equal(rZeroPx.outcome, 'uncertain');
  assert.equal(rZeroPx.filledQty, '4', '缺失有效均价时仍须保留已回报成交下界');

  // 2. reconcileOrder: unknownOid 仍捞回 userFillsByTime 成交下界（不丢弃为 0）
  const unknownWithFillCli = createHlXyzClient({
    now: () => clock,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (body.type === 'orderStatus') return new Response(JSON.stringify({ status: 'unknownOid' }), { status: 200 });
      return new Response(JSON.stringify([{ tid: 1, cloid, oid: 777, coin: 'xyz:URNM', sz: '3.5', px: '48.2' }]), { status: 200 });
    }) as typeof fetch,
  });
  const rUnkFill = await unknownWithFillCli.reconcileOrder({
    key: baseKey, coin: 'xyz:URNM', cloid, sinceMs: clock - 5_000, requestedQty: '10', signal,
  });
  assert.equal(rUnkFill.outcome, 'uncertain');
  assert.equal(rUnkFill.filledQty, '3.5');
  assert.equal(rUnkFill.notFound, undefined);

  // 3. reconcileOrder: 活跃账户单页 >= 2000 条经二分时间窗口分页去重收敛 + iocCancelRejected 部分成交收敛为 partial
  const fillTime1 = clock - 30_000;
  const fillTime2 = clock - 10_000;
  const allFills = [
    ...Array.from({ length: 1200 }, (_, i) => ({ tid: 10000 + i, cloid: '0x0', oid: 10000 + i, coin: 'xyz:OTHER', sz: '1', px: '1', time: fillTime1 })),
    { tid: 99999, cloid, oid: 505, coin: 'xyz:URNM', sz: '6', px: '48.5', time: fillTime1 + 100 },
    ...Array.from({ length: 1200 }, (_, i) => ({ tid: 20000 + i, cloid: '0x0', oid: 20000 + i, coin: 'xyz:OTHER', sz: '1', px: '1', time: fillTime2 })),
  ];
  let fillsQueries = 0;
  const pagedCli = createHlXyzClient({
    now: () => clock,
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string; startTime?: number; endTime?: number };
      if (body.type === 'orderStatus') {
        return new Response(JSON.stringify({
          status: 'order',
          order: { status: 'iocCancelRejected', order: { coin: 'xyz:URNM', oid: 505, origSz: '10', sz: '4', cloid } },
        }), { status: 200 });
      }
      fillsQueries++;
      const s = body.startTime ?? 0;
      const e = body.endTime ?? Number.MAX_SAFE_INTEGER;
      const matched = allFills.filter(f => f.time >= s && f.time <= e).slice(0, 2000);
      return new Response(JSON.stringify(matched), { status: 200 });
    }) as typeof fetch,
  });
  const rPaged = await pagedCli.reconcileOrder({
    key: baseKey, coin: 'xyz:URNM', cloid, sinceMs: clock - 40_000, requestedQty: '10', signal,
  });
  assert.equal(rPaged.outcome, 'partial');
  assert.equal(rPaged.filledQty, '6');
  assert.ok(fillsQueries >= 3, '2401 条成交应触发时间窗口二分分页');

  // 4. P1-11: resolveHlXyzAsset 失败在写 submitted 之前直接 rejected（任务 failed，不误标 attention）
  const h = liveHarness(t);
  const cEvent = h.engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 1.5 });
  h.setClock(cEvent.cutoffUtcMs - 3 * 3_600_000);
  await h.accounts.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, signal);
  const prvC = await h.engine.previewOpen({ eventId: cEvent.id, mode: 'live', notionalLeg1Usd: 250 }, signal);
  const origResolve = h.feed.resolveHlXyzAsset.bind(h.feed);
  h.feed.resolveHlXyzAsset = async () => { throw new Error('hl meta 503'); };
  const failedRes = await h.engine.executeOpen(
    { requestId: 'hl-pre-fail', previewId: prvC.previewId, confirmUnverifiedExemption: true },
    'hl-pre-fail', 's1', signal,
  ) as { job: ExDivJob; position: ExDivPosition | null };
  assert.equal(failedRes.job.status, 'failed');
  assert.equal(failedRes.position, null);
  assert.equal(failedRes.job.legs[0]?.status, 'rejected');
  h.feed.resolveHlXyzAsset = origResolve;
});

test('P1-12: HL API 钱包过期后仍允许 /info 查单核对，且活跃实盘期间允许同账户轮换 API 钱包（异账户仍 409）', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-hl-rotate-'));
  let clock = 1_700_000_000_000;
  const key1 = '0x' + '33'.repeat(32);
  const agent1 = addressOf(key1).toLowerCase();
  const key2 = '0x' + '44'.repeat(32);
  const agent2 = addressOf(key2).toLowerCase();
  const userAddr = '0x' + '55'.repeat(20);
  const otherAddr = '0x' + '66'.repeat(20);
  let activeBusy: string | null = null;
  let validUntil1 = clock + 10_000;
  let validUntil2 = clock + 86_400_000;
  let reconcileCalls = 0;

  const hlClient: HlXyzClient = {
    async info(body) {
      if (body.type === 'userRole') {
        const u = String(body.user ?? '').toLowerCase();
        if (u === agent1 || u === agent2) return { role: 'agent', data: { user: userAddr } };
        return { role: 'user' };
      }
      if (body.type === 'extraAgents') {
        return [
          { address: agent1, name: 'exdiv-1', validUntil: validUntil1 },
          { address: agent2, name: 'exdiv-2', validUntil: validUntil2 },
        ];
      }
      return {};
    },
    async placeIocOrder() {
      return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
    },
    async reconcileOrder() {
      reconcileCalls++;
      if (reconcileCalls === 1) {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'pending-index' };
      }
      return { outcome: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: '9001', error: 'canceled' };
    },
    async cancelByCloid() { return true; },
    async readClearinghouse() { return { accountValueUsd: 1000, withdrawableUsd: 1000, positions: [] }; },
  };
  const accounts = createExDivAccounts({
    dataDir: dir,
    oilBinanceBinding: OIL_BINDING,
    oilBinanceCredentials: { apiKey: 'k-hl-rot', apiSecret: 's-hl-rot' },
    hlClient,
    activeLiveGuard: target => (target === 'hl-xyz' ? activeBusy : null),
    now: () => clock,
  });

  await accounts.saveHyperliquidXyz({ address: userAddr, privateKey: key1 }, signal);
  assert.ok(accounts.resolveHl());

  // 启动引擎并让 HL API 钱包过期，同时持仓处于活跃实盘 attention
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const feed = makeFakeFeed(() => clock);
  const engine = createExDivEngine({ store, feed, accounts, hlClient, now: () => clock });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'set-live', 's1');
  const cEvent = engine.upsertEvent({ ...crossEvent, binanceDividendUsd: 1.5 });
  clock = cEvent.cutoffUtcMs - 3 * 3_600_000;
  validUntil1 = clock + 2 * 3_600_000;
  validUntil2 = clock + 24 * 3_600_000;
  await accounts.saveHyperliquidXyz({ address: userAddr, privateKey: key1 }, signal);
  const prv = await engine.previewOpen({ eventId: cEvent.id, mode: 'live', notionalLeg1Usd: 250 }, signal);
  const openAttn = await engine.executeOpen(
    { requestId: 'open-hl-exp', previewId: prv.previewId, confirmUnverifiedExemption: true },
    'open-hl-exp', 's1', signal,
  ) as { position: ExDivPosition };
  assert.equal(openAttn.position.status, 'attention');
  activeBusy = '存在使用 Hyperliquid xyz 的活跃实盘持仓';

  // 推进时钟令 API 钱包过期：resolveHl() 返回 null，但 resolveHlForRead() 仍可用且 reconcilePosition 正常完成 /info 查单
  clock += 3 * 3_600_000;
  assert.equal(accounts.resolveHl(), null);
  assert.ok(accounts.resolveHlForRead?.());
  const rec = await engine.reconcilePosition(openAttn.position.id, 'rec-after-exp', 's1', signal);
  assert.ok(reconcileCalls >= 1);
  assert.equal(rec.status, 'closed');

  // 活跃持仓期间尝试切换不同 trading address 必须 409 account_busy
  await assert.rejects(
    accounts.saveHyperliquidXyz({ address: otherAddr, privateKey: key2 }, signal),
    (err: unknown) => err instanceof ContractError && err.code === 'account_busy',
  );
  // 同一交易账户（相同 address + master）轮换新 API 钱包必须成功并恢复 resolveHl()
  const rotated = await accounts.saveHyperliquidXyz({ address: userAddr, privateKey: key2 }, signal);
  assert.equal(rotated.status, 'ready');
  assert.equal(accounts.resolveHl()?.agent, agent2);
});

test('P1-9: Binance -2013 有界收敛与 syncPositionFromRemote 允许收口已终结/有界查无的 attention 任务', async t => {
  const h = liveHarness(t);
  let remoteA = 10;
  let remoteB = 10;
  let remoteOrders: { symbol: string; clientOrderId: string | null; remoteId: string }[] = [];
  // 为 harness 挂载 readAccountSnapshot
  const store2 = h.store;
  const binance2: ExDivBinanceAdapter = {
    placeIoc: async p => {
      h.placed.push(p);
      return await h.api.fill(p);
    },
    queryOrder: async p => await h.api.query(p.clientOrderId),
    readAccountSnapshot: async () => ({
      venue: 'binance',
      accountId: OIL_BINDING.accountId,
      positionModes: { AAAUSDT: 'one-way', BBBUSDT: 'one-way' },
      positions: [
        ...(remoteA > 0 ? [{ symbol: 'AAAUSDT', side: 'short' as const, quantity: String(remoteA) }] : []),
        ...(remoteB > 0 ? [{ symbol: 'BBBUSDT', side: 'short' as const, quantity: String(remoteB) }] : []),
      ],
      openOrders: remoteOrders,
      receivedAt: Date.now(),
    }),
  };
  let clock = Date.UTC(2026, 11, 28, 22, 0, 0);
  const engine2 = createExDivEngine({
    store: store2, feed: h.feed, accounts: h.accounts, hlClient: h.hlClient,
    binanceAdapter: binance2, now: () => clock,
  });
  h.setClock(clock);

  // 1. 开仓正常形成 10/10 持仓，随后平仓时首腿超时 + 查单返回 -2013（notFound: true）
  const pOpenPrv = await engine2.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250 }, signal);
  const opened = await engine2.executeOpen(
    { requestId: 'p19-open', previewId: pOpenPrv.previewId, confirmUnverifiedExemption: true },
    'p19-open', 's1', signal,
  ) as { position: ExDivPosition };
  assert.equal(opened.position.status, 'open');

  const pClosePrv = await engine2.previewClose({ positionId: opened.position.id }, signal);
  h.api.fill = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' });
  h.api.query = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, notFound: true, error: '-2013' });
  const attnClose = await engine2.executeClose({ requestId: 'p19-close', previewId: pClosePrv.previewId }, 'p19-close', 's1', signal) as { position: ExDivPosition };
  assert.equal(attnClose.position.status, 'attention'); // sendLeg 内已计第 1 次 notFoundChecks

  // 第 2 次核单且未过 120s：仍保持 attention，syncPositionFromRemote 仍拒绝 409 unsettled_job
  clock += 30_000;
  h.setClock(clock);
  const r2 = await engine2.reconcilePosition(opened.position.id, 'p19-rec-2', 's1', signal);
  assert.equal(r2.status, 'attention');
  await assert.rejects(
    engine2.syncPositionFromRemote(opened.position.id, 'p19-sync-early', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.code === 'unsettled_job',
  );

  // 过 120s 后远端仍有活动挂单时，第 3 次查无仍不能收敛（fail-closed）
  clock += 100_000;
  h.setClock(clock);
  remoteOrders = [{ symbol: 'AAAUSDT', clientOrderId: null, remoteId: 'ord-open' }];
  const r3OpenOrd = await engine2.reconcilePosition(opened.position.id, 'p19-rec-3-ord', 's1', signal);
  assert.equal(r3OpenOrd.status, 'attention');

  // 清除挂单且远端实仓仍为 10/10：核单有界收敛为未成交并恢复 open
  remoteOrders = [];
  const r4Converged = await engine2.reconcilePosition(opened.position.id, 'p19-rec-4-ok', 's1', signal);
  assert.equal(r4Converged.status, 'open');
  assert.equal(r4Converged.leg1Qty, '10');
  assert.equal(r4Converged.leg2Qty, '10');

  // 2. Leg1 成交、Leg2 rejected 转 attention（无 uncertain 腿）：人工在币安补仓后调用 syncPositionFromRemote 可直接恢复 open 并收口原 attention 任务
  const pClosePrv2 = await engine2.previewClose({ positionId: opened.position.id }, signal);
  h.api.fill = async req => req.symbol === 'AAAUSDT'
    ? { status: 'partial', filledQty: '4', avgPrice: '25', remoteOrderId: 'c-l1', error: null }
    : { status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'rejected' };
  const attnLeg2Fail = await engine2.executeClose({ requestId: 'p19-close-2', previewId: pClosePrv2.previewId }, 'p19-close-2', 's1', signal) as { position: ExDivPosition; job: ExDivJob };
  assert.equal(attnLeg2Fail.position.status, 'attention');
  assert.equal(attnLeg2Fail.job.status, 'attention');
  remoteA = 6;
  remoteB = 6; // 人工已在币安补齐对冲
  const synced = await engine2.syncPositionFromRemote(opened.position.id, 'p19-sync-ok', 's1', signal);
  assert.equal(synced.status, 'open');
  assert.equal(synced.leg1Qty, '6');
  assert.equal(synced.leg2Qty, '6');
  assert.equal(store2.getJob(attnLeg2Fail.job.id)?.status, 'failed');
});

test('P1-13, P1-14 & P1-15: 路径 B/C 按首腿取整名义算二腿、Leg2 部分成交补单汇总、分批自动平仓与 stateView 超 100 仓不丢活跃/attention', async t => {
  const h = liveHarness(t);

  // 1. P1-14: 路径 B 粗步长（stepSize='1'），$260 @ $25 -> leg1=10 股（实际名义 $250），二腿必须按 $250 算为 10 股（而非 260/25=10.4 -> 若 leg2 价格 10 则 25 vs 26）
  const origFetch = h.feed.fetchEventQuote.bind(h.feed);
  h.feed.fetchEventQuote = async (ev, sig) => {
    const q = await origFetch(ev, sig);
    return {
      ...q,
      leg1: q.leg1 ? { ...q.leg1, bid: 25, ask: 25, mid: 25, stepSize: '1', tickSize: '0.01' } : null,
      leg2: q.leg2 ? { ...q.leg2, bid: 10, ask: 10, mid: 10, stepSize: '1', tickSize: '0.01' } : null,
    };
  };
  const prvSkew = await h.engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 265 }, signal);
  assert.equal(prvSkew.leg1.quantity, '10'); // floor(265/25, 1) = 10 -> 实际名义 $250
  assert.equal(prvSkew.leg2.quantity, '25'); // $250 / $10 = 25（若误用 265/10 会错成 26）
  h.feed.fetchEventQuote = origFetch;

  // 2. P1-13(a): 实盘开仓 Leg2 第 1 笔 partial 6/10 -> 自动发第 2 笔补单 4/4 -> 两笔合计 10 股直接完成 open
  const prvPartial = await h.engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250 }, signal);
  let leg2Calls = 0;
  const origFill = h.api.fill;
  h.api.fill = async req => {
    if (req.symbol === 'BBBUSDT') {
      leg2Calls++;
      if (leg2Calls === 1) return { status: 'partial', filledQty: '6', avgPrice: '25', remoteOrderId: 'l2-a1', error: null };
      assert.equal(req.quantity, '4');
      return { status: 'filled', filledQty: '4', avgPrice: '26', remoteOrderId: 'l2-a2', error: null };
    }
    return await origFill(req);
  };
  const openRes = await h.engine.executeOpen(
    { requestId: 'p13-open-1', previewId: prvPartial.previewId, confirmUnverifiedExemption: true },
    'p13-open-1', 's1', signal,
  ) as { job: ExDivJob; position: ExDivPosition };
  assert.equal(openRes.job.status, 'completed');
  assert.equal(openRes.position.status, 'open');
  assert.equal(openRes.position.leg2Qty, '10');
  assert.equal(Number(openRes.position.leg2EntryPrice.toFixed(2)), 25.4); // (6*25 + 4*26)/10
  h.api.fill = origFill;

  // 3. P1-13(b): 合并多批形成大仓（40 股 = $1000），自动规则 sliceNotionalUsd=250 触发分批平仓（每轮 10 股），不单笔甩出 40 股
  for (let i = 0; i < 3; i++) await h.open();
  const bigPos = h.store.listActivePositions().find(p => p.eventId === liveEvent.id)!;
  assert.equal(bigPos.leg1Qty, '40');
  h.arm(); // sliceNotionalUsd = 250
  h.exitWindow();
  await h.engine.evaluateAutoRules(signal);
  const afterSliceClose = h.store.getPosition(bigPos.id)!;
  assert.equal(afterSliceClose.status, 'open');
  // ask = 25 * 1.0002 = 25.005 -> floorStep(250/25.005, 0.01) = 9.99 股 -> 剩余 30.01 股（绝非整仓 40 股一次平出）
  assert.equal(afterSliceClose.leg1Qty, '30.01');
  assert.equal(afterSliceClose.leg2Qty, '30.01');

  // 4. P1-15: 插入 110 条更新的 closed 历史仓位后，stateView().positions 仍保留较早的 open/attention 仓位且 attentionCount 准确
  const oldAttn: ExDivPosition = {
    ...afterSliceClose,
    id: 'exp-old-attn-115',
    status: 'attention',
    attentionReason: 'older attention',
    openedAt: 1_000,
    updatedAt: 1_000,
  };
  h.store.upsertPosition(oldAttn);
  const baseT = Date.now() + 1_000_000;
  for (let i = 0; i < 110; i++) {
    h.store.upsertPosition({
      ...afterSliceClose,
      id: `exp-closed-hist-${i}`,
      status: 'closed',
      closedAt: baseT + i,
      openedAt: baseT + i,
      updatedAt: baseT + i,
    });
  }
  const view = h.engine.stateView();
  assert.equal(view.attentionCount, 1);
  assert.ok(view.positions.some(p => p.id === 'exp-old-attn-115'), 'stateView().positions 必须包含超过 100 条截断线的活跃/异常仓位');
  assert.ok(view.positions.some(p => p.id === bigPos.id), 'stateView().positions 必须包含较早的 open 仓位');
});

test('P1-17: MarketFeed 空目录不缓存、fundingInfo 失败保旧并重试、缺资金费率 fail-closed、fetchEventQuote 不污染全局缓存', async () => {
  let clock = 1_700_000_000_000;
  let emptyExchangeInfo = true;
  let fundingInfoFail = true;
  let fundingInfoCalls = 0;
  let omitFundingRate = false;
  let failDepth = false;

  const feed = createExDivMarketFeed({
    now: () => clock,
    fetchImpl: (async (input) => {
      const url = String(input);
      if (url.includes('/fapi/v1/exchangeInfo')) {
        return new Response(JSON.stringify({
          symbols: emptyExchangeInfo ? [] : [{
            symbol: 'AAAUSDT',
            filters: [
              { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
              { filterType: 'PRICE_FILTER', tickSize: '0.01' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          }, {
            symbol: 'BBBUSDT',
            filters: [
              { filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' },
              { filterType: 'PRICE_FILTER', tickSize: '0.01' },
              { filterType: 'MIN_NOTIONAL', notional: '5' },
            ],
          }],
        }), { status: 200 });
      }
      if (url.includes('/fapi/v1/fundingInfo')) {
        fundingInfoCalls++;
        if (fundingInfoFail) return new Response('err', { status: 503 });
        return new Response(JSON.stringify([{ symbol: 'AAAUSDT', fundingIntervalHours: 4 }]), { status: 200 });
      }
      if (url.includes('/fapi/v1/depth')) {
        if (failDepth) return new Response('err', { status: 503 });
        return new Response(JSON.stringify({ bids: [['25', '100']], asks: [['25.02', '100']], E: clock }), { status: 200 });
      }
      if (url.includes('/fapi/v1/premiumIndex')) {
        return new Response(JSON.stringify({
          markPrice: '25.01',
          indexPrice: '25.00',
          ...(omitFundingRate ? {} : { lastFundingRate: '-0.0002' }),
          nextFundingTime: clock + 3_600_000,
          time: clock,
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ quoteVolume: '1000000' }), { status: 200 });
    }) as typeof fetch,
  });

  // 1. 空 exchangeInfo 拒绝且绝不缓存 10 分钟
  await assert.rejects(feed.fetchBinanceQuote!('AAAUSDT', signal), /合约目录为空/);
  emptyExchangeInfo = false;

  // 2. fundingInfo 首次失败不缓存空表 10 分钟；恢复后下轮立即重试拿到 4h 周期
  const beforeQ1Calls = fundingInfoCalls;
  const q1 = await feed.fetchBinanceQuote!('AAAUSDT', signal);
  assert.equal(q1.fundingIntervalHours, null);
  assert.equal(fundingInfoCalls, beforeQ1Calls + 1);
  fundingInfoFail = false;
  clock += 1_000;
  const q2 = await feed.fetchBinanceQuote!('AAAUSDT', signal);
  assert.equal(q2.fundingIntervalHours, 4);
  assert.equal(fundingInfoCalls, beforeQ1Calls + 2);

  // 3. 缺失 lastFundingRate 必须 fail-closed 报错，不静默填 0
  omitFundingRate = true;
  await assert.rejects(feed.fetchBinanceQuote!('AAAUSDT', signal), /资金费率缺失或无效/);
  omitFundingRate = false;

  // 4. refreshEvents 成功后，fetchEventQuote(合成 exitEvent) 与刷新失败均不破坏缓存中的有效双腿盘口
  const baseEvt: ExDivEvent = {
    id: 'ev-feed-p17', path: 'B', name: 'Feed Test', issuer: 'test', exDate: '2026-12-29',
    cutoffUtcMs: clock + 86_400_000,
    leg1: { venue: 'binance', symbol: 'AAAUSDT', openSide: 'short', dividendUsd: 1, notionalRatio: 1 },
    leg2: { venue: 'binance', symbol: 'BBBUSDT', openSide: 'short', dividendUsd: 0, notionalRatio: 1 },
    exemptionStatus: 'verified', notes: '', builtin: false, enabled: true, createdAt: clock, updatedAt: clock,
  };
  await feed.refreshEvents([baseEvt], signal);
  const cachedOk = feed.getCachedQuote(baseEvt.id)!;
  assert.equal(cachedOk.leg1?.symbol, 'AAAUSDT');
  assert.equal(cachedOk.stale, false);

  // 按需 fetchEventQuote 使用不同腿（模拟 exitEvent）或取消信号不得污染全局 quoteCache
  const altExitEvt: ExDivEvent = { ...baseEvt, leg1: { ...baseEvt.leg1, symbol: 'BBBUSDT' } };
  await feed.fetchEventQuote(altExitEvt, signal);
  assert.equal(feed.getCachedQuote(baseEvt.id)?.leg1?.symbol, 'AAAUSDT');

  // 后续 refreshEvents 失败时保留原有效双腿并标记 stale: true（不清空为 null）
  failDepth = true;
  clock += 5_000;
  await feed.refreshEvents([baseEvt], signal);
  const cachedStale = feed.getCachedQuote(baseEvt.id)!;
  assert.equal(cachedStale.stale, true);
  assert.equal(cachedStale.leg1?.symbol, 'AAAUSDT');
  assert.equal(cachedStale.leg2?.symbol, 'BBBUSDT');
  assert.ok(cachedStale.error);
});

test('#48 P0-1: reconcilePosition 查无收敛严格按 <= step/2 绝对容差、单腿 lastSentAt 与 >=5s 间隔计数，绝不抹除小额真成交', async t => {
  const h = liveHarness(t);
  let clock = Date.UTC(2026, 11, 28, 22, 0, 0);
  h.setClock(clock);
  h.engine.saveSettings({ expectedRevision: 2, settings: { maxSingleNotionalUsd: 50_000 } }, 'p01-cap', 's1');

  let remoteA = 1000.2;
  let remoteB = 1000.2;
  const binance2: ExDivBinanceAdapter = {
    placeIoc: async p => {
      h.placed.push(p);
      return await h.api.fill(p);
    },
    queryOrder: async p => await h.api.query(p.clientOrderId),
    readAccountSnapshot: async () => ({
      venue: 'binance',
      accountId: OIL_BINDING.accountId,
      positionModes: { AAAUSDT: 'one-way', BBBUSDT: 'one-way' },
      positions: [
        ...(remoteA > 0 ? [{ symbol: 'AAAUSDT', side: 'short' as const, quantity: String(remoteA) }] : []),
        ...(remoteB > 0 ? [{ symbol: 'BBBUSDT', side: 'short' as const, quantity: String(remoteB) }] : []),
      ],
      openOrders: [],
      receivedAt: clock,
    }),
  };
  const engine2 = createExDivEngine({
    store: h.store, feed: h.feed, accounts: h.accounts, hlClient: h.hlClient,
    binanceAdapter: binance2, now: () => clock,
  });

  // 1. 开大底仓 1000.2/1000.2 股（$25,000 / bid 24.995）
  const pOpenPrv = await engine2.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 25_000 }, signal);
  const opened = await engine2.executeOpen(
    { requestId: 'p01-open', previewId: pOpenPrv.previewId, confirmUnverifiedExemption: true },
    'p01-open', 's1', signal,
  ) as { position: ExDivPosition };
  assert.equal(opened.position.leg1Qty, '1000.2');

  // 2. 分批平仓 10 股（占底仓 ~1%，远小于 2% positionMismatchTolerancePct）；首腿超时查无，但交易所实际已成交 10 股（remoteA=990.2）
  const pClosePrv = await engine2.previewClose({ positionId: opened.position.id, notionalLeg1Usd: 250 }, signal);
  h.api.fill = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' });
  h.api.query = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, notFound: true, error: '-2013' });
  const attnClose = await engine2.executeClose({ requestId: 'p01-close', previewId: pClosePrv.previewId }, 'p01-close', 's1', signal) as { position: ExDivPosition; job: ExDivJob };
  assert.equal(attnClose.position.status, 'attention');
  assert.equal(attnClose.job.legs[0]?.lastSentAt, clock);

  remoteA = 990.2; // ~1% 真实成交，落在旧 2% 百分比容差内，但超出 step/2 = 0.005
  // 2a. 125s 后连续 3 次在 1s 内连点核单（间隔 < 5s）：notFoundChecks 不得刷满 3
  clock += 125_000;
  h.setClock(clock);
  await engine2.reconcilePosition(opened.position.id, 'p01-burst-1', 's1', signal);
  clock += 1_000;
  await engine2.reconcilePosition(opened.position.id, 'p01-burst-2', 's1', signal);
  clock += 1_000;
  const afterBurst = await engine2.reconcilePosition(opened.position.id, 'p01-burst-3', 's1', signal);
  assert.equal(afterBurst.status, 'attention');
  assert.equal(h.store.getJob(attnClose.job.id)?.legs[0]?.notFoundChecks, 2);

  // 2b. 满足 >= 5s 间隔刷满第 3 次查无且超过 120s，但因 remoteA=990.2 != 1000.2（差 10 > step/2=0.005），严禁误收敛为 canceled
  clock += 6_000;
  h.setClock(clock);
  const blockedRealFill = await engine2.reconcilePosition(opened.position.id, 'p01-real-fill', 's1', signal);
  assert.equal(blockedRealFill.status, 'attention');
  assert.equal(h.store.getJob(attnClose.job.id)?.legs[0]?.status, 'uncertain');

  // 2c. 若远端实仓严格等于 1000.2/1000.2（差 0 <= step/2），才允许有界收敛恢复 open
  remoteA = 1000.2;
  clock += 6_000;
  h.setClock(clock);
  const exactOk = await engine2.reconcilePosition(opened.position.id, 'p01-exact-ok', 's1', signal);
  assert.equal(exactOk.status, 'open');
  assert.equal(exactOk.leg1Qty, '1000.2');

  // 3. 验证单腿 lastSentAt 计时：Leg 1 已成，Leg 2 晚于 job.createdAt 100s 才发出，在 createdAt+130s（leg2 发出仅 30s）时禁止收敛
  const pClose2 = await engine2.previewClose({ positionId: opened.position.id, notionalLeg1Usd: 250 }, signal);
  h.api.fill = async req => {
    if (req.symbol === 'AAAUSDT') {
      clock += 100_000;
      h.setClock(clock);
      return { status: 'filled', filledQty: req.quantity, avgPrice: '25', remoteOrderId: 'bn-l1', error: null };
    }
    return { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
  };
  h.api.query = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, notFound: true, error: '-2013' });
  const attnLeg2 = await engine2.executeClose({ requestId: 'p01-close-l2', previewId: pClose2.previewId }, 'p01-close-l2', 's1', signal) as { position: ExDivPosition; job: ExDivJob };
  assert.equal(attnLeg2.position.status, 'attention');
  remoteA = Number((1000.2 - Number(pClose2.leg1.quantity)).toFixed(2));
  remoteB = 1000.2;
  // 此时距 job.createdAt 已过 100s，再推进 30s（距 job.createdAt=130s，但距 leg2.lastSentAt 仅 30s < 120s）并间隔查无 2 次
  clock += 15_000;
  await engine2.reconcilePosition(opened.position.id, 'p01-l2-rec-1', 's1', signal);
  clock += 15_000;
  const stillEarly = await engine2.reconcilePosition(opened.position.id, 'p01-l2-rec-2', 's1', signal);
  assert.equal(stillEarly.status, 'attention');
  const leg2AfterEarly = h.store.getJob(attnLeg2.job.id)?.legs.find(l => l.legIndex === 2);
  assert.equal(leg2AfterEarly?.status, 'uncertain');
  assert.equal(leg2AfterEarly?.notFoundChecks, 3);
});

test('#48 P0-2: HlXyzClient 畸形体/非数组 clearinghouse 必抛错，reconcileOrder 拒跳过无 cloid 成交并核查 openOrders，Path C 精度与实仓严格核对', async t => {
  const key = { address: TEST_USER_ADDR, agent: TEST_AGENT_ADDR, privateKey: TEST_AGENT_KEY, validUntil: Date.now() + 86_400_000 };

  // 1. 非 JSON HTTP 200（网关 HTML 错误页）直接抛错，严禁返 { status: 200, data: { raw } }
  const htmlCli = createHlXyzClient({
    fetchImpl: (async () => new Response('<html>502 Bad Gateway</html>', { status: 200 })) as typeof fetch,
  });
  await assert.rejects(htmlCli.info({ type: 'clearinghouseState', user: TEST_USER_ADDR, dex: 'xyz' }, signal), /非有效 JSON/);

  // 2. readClearinghouse 缺 assetPositions 数组或字段异常时必抛错，严禁空仓回退
  const badChCli = createHlXyzClient({
    fetchImpl: (async () => new Response(JSON.stringify({ marginSummary: { accountValue: '100' } }), { status: 200 })) as typeof fetch,
  });
  await assert.rejects(badChCli.readClearinghouse(TEST_USER_ADDR, signal), /assetPositions/);

  // 3. reconcileOrder: unknownOid 遇同标的缺 cloid 成交 -> uncertain 且不设 notFound
  const cloid = '0x' + 'aa'.repeat(16);
  const noCloidFillCli = createHlXyzClient({
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (body.type === 'orderStatus') return new Response(JSON.stringify({ status: 'unknownOid' }), { status: 200 });
      if (body.type === 'userFillsByTime') {
        return new Response(JSON.stringify([{ coin: 'xyz:URNM', sz: '2', px: '48', oid: 99, time: Date.now() }]), { status: 200 });
      }
      if (body.type === 'frontendOpenOrders') return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch,
  });
  const rNoCloid = await noCloidFillCli.reconcileOrder({
    key, coin: 'xyz:URNM', cloid, sinceMs: Date.now() - 5_000, requestedQty: '2', signal,
  });
  assert.equal(rNoCloid.outcome, 'uncertain');
  assert.equal(rNoCloid.notFound, undefined);

  // 4. reconcileOrder: unknownOid + 零成交，但 frontendOpenOrders 存在同标的挂单 -> 不得设 notFound: true
  let openOrdersResp: unknown = [{ coin: 'xyz:URNM', cloid: '0xother', oid: 88 }];
  const openOrdCli = createHlXyzClient({
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
      if (body.type === 'orderStatus') return new Response(JSON.stringify({ status: 'unknownOid' }), { status: 200 });
      if (body.type === 'userFillsByTime') return new Response(JSON.stringify([]), { status: 200 });
      if (body.type === 'frontendOpenOrders') return new Response(JSON.stringify(openOrdersResp), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    }) as typeof fetch,
  });
  const rWithOpen = await openOrdCli.reconcileOrder({
    key, coin: 'xyz:URNM', cloid, sinceMs: Date.now() - 5_000, requestedQty: '2', signal,
  });
  assert.equal(rWithOpen.outcome, 'uncertain');
  assert.equal(rWithOpen.notFound, undefined);
  openOrdersResp = [];
  const rClean = await openOrdCli.reconcileOrder({
    key, coin: 'xyz:URNM', cloid, sinceMs: Date.now() - 5_000, requestedQty: '2', signal,
  });
  assert.equal(rClean.outcome, 'uncertain');
  assert.equal(rClean.notFound, true);

  // 5. Path C reconcilePosition: 1000 股大底仓平仓 0.5 股（0.05% < 旧 0.1% 容差）真实成交或仍有 frontendOpenOrders，严禁误收敛
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-p02-'));
  let clock = Date.UTC(2026, 11, 16, 22, 0, 0);
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  let hlRemoteSize = '1000';
  let hlOpenOrders: unknown = [];
  let hlPlaceMode: 'fill' | 'timeout' = 'fill';
  let hlSends = 0;
  const hlClient = makeFakeHlClient({
    async info(body) {
      if (body.type === 'userRole') {
        if (String(body.user).toLowerCase() === TEST_AGENT_ADDR) return { role: 'agent', data: { user: TEST_USER_ADDR } };
        return { role: 'user' };
      }
      if (body.type === 'extraAgents') return [{ address: TEST_AGENT_ADDR, validUntil: clock + 86_400_000 * 30 }];
      if (body.type === 'frontendOpenOrders') return hlOpenOrders;
      return {};
    },
    async placeIocOrder(params) {
      hlSends++;
      if (hlPlaceMode === 'timeout') {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
      }
      return { outcome: 'filled', filledQty: String(params.size), avgPrice: '48', remoteOrderId: 'hl-open-1', error: null };
    },
    async reconcileOrder() {
      return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, notFound: true, error: 'unknownOid' };
    },
    async readClearinghouse() {
      return {
        accountValueUsd: 100_000, withdrawableUsd: 80_000,
        positions: [{ coin: 'xyz:URNM', side: 'short', size: hlRemoteSize, entryPrice: 48, unrealizedPnl: 0 }],
      };
    },
  });
  const accounts = createExDivAccounts({
    dataDir: dir, hlClient, now: () => clock,
    oilBinanceBinding: OIL_BINDING, oilBinanceCredentials: { apiKey: 'k-p02', apiSecret: 's-p02' },
  });
  await accounts.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, signal);
  const feed = makeFakeFeed(() => clock);
  const binance: ExDivBinanceAdapter = {
    placeIoc: async p => ({ status: 'filled', filledQty: p.quantity, avgPrice: '48', remoteOrderId: 'bn-1', error: null }),
    queryOrder: async p => ({ status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: p.remoteOrderId, error: null }),
  };
  const engine = createExDivEngine({ store, feed, accounts, hlClient, binanceAdapter: binance, now: () => clock });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live', maxSingleNotionalUsd: 100_000 } }, 'p02-set', 's1');
  const urnmEvt = store.getEvent('seed-c-urnm-2026-12-17')!;
  store.upsertEvent({ ...urnmEvt, binanceDividendUsd: 2.0 });
  const originalResolve = feed.resolveHlXyzAsset;
  const changedOpen = await engine.previewOpen({ eventId: urnmEvt.id, notionalLeg1Usd: 48_000 }, signal);
  feed.resolveHlXyzAsset = async () => ({ assetId: 110_001, szDecimals: 6 });
  const rejectedOpen = await engine.executeOpen({ requestId: 'p02-change-open', previewId: changedOpen.previewId }, 'p02-change-open', 's1', signal) as { job: ExDivJob };
  assert.equal(rejectedOpen.job.status, 'failed');
  assert.match(rejectedOpen.job.message ?? '', /数量精度已变化/);
  assert.equal(hlSends, 0);
  feed.resolveHlXyzAsset = originalResolve;
  const openPrv = await engine.previewOpen({ eventId: urnmEvt.id, notionalLeg1Usd: 48_012 }, signal);
  const opened = await engine.executeOpen({ requestId: 'p02-open', previewId: openPrv.previewId }, 'p02-open', 's1', signal) as { position: ExDivPosition };
  const origQty = Number(opened.position.leg1Qty);
  assert.ok(origQty >= 999 && !Number.isInteger(origQty));

  // 即使当前预览和目录的精度一致，旧仓全平也不能被按新步长截断。
  const fetchQuote = feed.fetchEventQuote;
  feed.fetchEventQuote = async (...args) => {
    const quote = await fetchQuote(...args);
    return { ...quote, leg1: { ...quote.leg1!, szDecimals: 0, stepSize: '1' } };
  };
  feed.resolveHlXyzAsset = async () => ({ assetId: 110_001, szDecimals: 0 });
  const fullClose = await engine.previewClose({ positionId: opened.position.id }, signal);
  assert.equal(fullClose.leg1.quantity, opened.position.leg1Qty);
  const refused = await engine.executeClose({ requestId: 'p02-full', previewId: fullClose.previewId }, 'p02-full', 's1', signal) as { position: ExDivPosition; job: ExDivJob };
  assert.equal(refused.position.status, 'open');
  assert.match(refused.job.message ?? '', /精度已变化/);
  assert.equal(hlSends, 1);
  feed.fetchEventQuote = fetchQuote;
  feed.resolveHlXyzAsset = originalResolve;

  // 平仓 0.5 股（$24），HL 查无，实际远端减少 0.5 股（仅 ~0.05% 差，远小于旧 0.1% 容差）
  const changedClose = await engine.previewClose({ positionId: opened.position.id, notionalLeg1Usd: 24 }, signal);
  feed.resolveHlXyzAsset = async () => ({ assetId: 110_001, szDecimals: 0 });
  const rejectedClose = await engine.executeClose({ requestId: 'p02-change-close', previewId: changedClose.previewId }, 'p02-change-close', 's1', signal) as { job: ExDivJob; position: ExDivPosition };
  assert.equal(rejectedClose.position.status, 'open');
  assert.match(rejectedClose.job.message ?? '', /数量精度已变化/);
  assert.equal(hlSends, 1);
  feed.resolveHlXyzAsset = originalResolve;
  hlPlaceMode = 'timeout';
  const closePrv = await engine.previewClose({ positionId: opened.position.id, notionalLeg1Usd: 24 }, signal);
  const closeQty = Number(closePrv.leg1.quantity);
  assert.ok(closeQty > 0 && closeQty < 1);
  const attn = await engine.executeClose({ requestId: 'p02-close', previewId: closePrv.previewId }, 'p02-close', 's1', signal) as { position: ExDivPosition; job: ExDivJob };
  assert.equal(attn.position.status, 'attention');
  hlRemoteSize = (origQty - closeQty).toFixed(2);
  clock += 30_000;
  await engine.reconcilePosition(opened.position.id, 'p02-rec-2', 's1', signal);
  clock += 100_000;
  const blockedDiff = await engine.reconcilePosition(opened.position.id, 'p02-rec-3-diff', 's1', signal);
  assert.equal(blockedDiff.status, 'attention', 'HL 0.05% 真成交超出 step/2(0.005)，严禁误收敛');

  // A cached two-decimal quote must not legitimize a partial close when current metadata is invalid.
  feed.resolveHlXyzAsset = async () => ({ assetId: 110_001, szDecimals: 0 });
  clock += 6_000;
  const coarse = await engine.reconcilePosition(opened.position.id, 'p02-coarse', 's1', signal);
  assert.equal(coarse.status, 'attention', '最新步长调粗也不能抹掉原单半股差异');
  const badMeta = createExDivMarketFeed({
    now: () => clock,
    fetchImpl: async (_url, init) => Response.json(JSON.parse(String(init?.body)).type === 'perpDexs'
      ? [null, { name: 'xyz' }]
      : [{ universe: [{ name: 'xyz:URNM', szDecimals: -3 }] }, [{}]]),
  });
  feed.resolveHlXyzAsset = badMeta.resolveHlXyzAsset;
  hlRemoteSize = opened.position.leg1Qty;
  clock += 6_000;
  const partial = await engine.reconcilePosition(opened.position.id, 'p02-bad-meta', 's1', signal);
  assert.equal(partial.status, 'attention');
  assert.equal(store.getJob(attn.job.id)?.legs[0]?.status, 'uncertain');
  feed.resolveHlXyzAsset = async (...args) => {
    await new Promise<void>(resolve => setImmediate(resolve));
    hlRemoteSize = (origQty - 0.004).toFixed(3);
    return originalResolve(...args);
  };
  clock += 6_000;
  const late = await engine.reconcilePosition(opened.position.id, 'p02-slow-meta', 's1', signal);
  assert.equal(late.status, 'attention', '目录查询期间的持仓变化即使小于半步也不能核销');
  assert.equal(store.getJob(attn.job.id)?.legs[0]?.status, 'uncertain');
  feed.resolveHlXyzAsset = originalResolve;

  // 即使数量完全等于 origQty，若 frontendOpenOrders 仍有活动挂单，亦不得收敛
  hlRemoteSize = opened.position.leg1Qty;
  hlOpenOrders = [{ coin: 'xyz:URNM', cloid: '0x1234', oid: 77 }];
  clock += 6_000;
  const blockedOrd = await engine.reconcilePosition(opened.position.id, 'p02-rec-4-ord', 's1', signal);
  assert.equal(blockedOrd.status, 'attention', 'HL 存在同标的挂单时严禁误收敛');

  // 清空挂单且数量严格等于 1000 才收敛
  hlOpenOrders = [];
  clock += 6_000;
  const ok = await engine.reconcilePosition(opened.position.id, 'p02-rec-5-ok', 's1', signal);
  assert.equal(ok.status, 'open');
});

test('#274 开仓原号连续查无时仍按 open 拦截无关模块故障，不能仅凭零仓收敛', async t => {
  const h = liveHarness(t);
  h.api.fill = async () => h.missing;
  h.api.query = async () => ({ ...h.missing, notFound: true });
  const pos = await h.open();
  assert.equal(pos.status, 'attention');
  let clock = pos.updatedAt + 30_000;
  const actions: (string | undefined)[] = [];
  let snapshots = 0;
  const engine = createExDivEngine({
    store: h.store, feed: h.feed, accounts: h.accounts, hlClient: h.hlClient, now: () => clock,
    binanceAdapter: {
      async placeIoc() { assert.fail('核单不重发'); },
      queryOrder: p => h.api.query(p.clientOrderId),
      async readAccountSnapshot() {
        snapshots++;
        return { venue: 'binance', accountId: OIL_BINDING.accountId, positions: [], openOrders: [], positionModes: {}, receivedAt: clock };
      },
    },
    externalOilConflicts: (_, action) => {
      actions.push(action);
      return action === 'open' ? ['unrelated provider error'] : [];
    },
  });
  await engine.reconcilePosition(pos.id, 'open-missing-2', 's1', signal);
  clock += 100_000;
  const held = await engine.reconcilePosition(pos.id, 'open-missing-3', 's1', signal);
  assert.equal(held.status, 'attention');
  assert.deepEqual(actions, ['open']);
  assert.equal(snapshots, 0);
  assert.equal(h.store.findLatestJobForPosition(pos.id)?.legs[0]?.status, 'uncertain');
});

test('#274 / #48 P0-3: 平仓核单豁免无关故障，L205 同户冲突、持仓或凭据变更仍阻断事务', async t => {
  const h = liveHarness(t);
  let clock = Date.UTC(2026, 11, 28, 22, 0, 0);
  h.setClock(clock);
  let externalConflict: string[] = [];
  let onSnapshotRead: (() => void) | null = null;
  let unrelatedError = false;
  const gates: (string | undefined)[] = [];
  let snapshots = 0;
  let liveQty = '10';
  const binance2: ExDivBinanceAdapter = {
    placeIoc: async p => {
      h.placed.push(p);
      return await h.api.fill(p);
    },
    queryOrder: async p => await h.api.query(p.clientOrderId),
    readAccountSnapshot: async () => {
      snapshots++;
      onSnapshotRead?.();
      return {
        venue: 'binance',
        accountId: OIL_BINDING.accountId,
        positionModes: { AAAUSDT: 'one-way', BBBUSDT: 'one-way' },
        positions: [
          { symbol: 'AAAUSDT', side: 'short', quantity: liveQty },
          { symbol: 'BBBUSDT', side: 'short', quantity: '10' },
        ],
        openOrders: [],
        receivedAt: clock,
      };
    },
  };
  const engine2 = createExDivEngine({
    store: h.store, feed: h.feed, accounts: h.accounts, hlClient: h.hlClient,
    binanceAdapter: binance2, now: () => clock,
    externalOilConflicts: (_, action) => {
      gates.push(action);
      return unrelatedError && action !== 'close' ? ['unrelated provider error'] : externalConflict;
    },
  });

  const pOpen = await engine2.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250 }, signal);
  const opened = await engine2.executeOpen(
    { requestId: 'p03-open', previewId: pOpen.previewId, confirmUnverifiedExemption: true },
    'p03-open', 's1', signal,
  ) as { position: ExDivPosition };
  const pClose = await engine2.previewClose({ positionId: opened.position.id }, signal);
  h.api.fill = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' });
  h.api.query = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, notFound: true, error: '-2013' });
  const attn = await engine2.executeClose({ requestId: 'p03-close', previewId: pClose.previewId }, 'p03-close', 's1', signal) as { position: ExDivPosition; job: ExDivJob };
  clock += 30_000;
  h.setClock(clock);
  await engine2.reconcilePosition(opened.position.id, 'p03-rec-2', 's1', signal);
  clock += 100_000;
  h.setClock(clock);
  unrelatedError = true;
  externalConflict = ['oil 占用 AAAUSDT'];
  gates.length = 0;
  snapshots = 0;
  const alreadyBusy = await engine2.reconcilePosition(opened.position.id, 'p03-rec-busy', 's1', signal);
  assert.equal(alreadyBusy.status, 'attention');
  assert.deepEqual(gates, ['close']);
  assert.equal(snapshots, 0);
  externalConflict = [];
  gates.length = 0;
  clock += 6_000;

  // L091 冷缓存补目录期间发生部分成交，不得用等待前的快照确认未成交。
  const resolveRule = h.feed.resolveBinanceRule;
  h.feed.resolveBinanceRule = async (...args) => {
    const rule = await resolveRule(...args);
    liveQty = '9';
    return rule;
  };
  const changedDuringRules = await engine2.reconcilePosition(opened.position.id, 'p03-rec-cold', 's1', signal);
  assert.equal(changedDuringRules.status, 'attention');
  assert.equal(liveQty, '9');
  assert.equal(h.store.getJob(attn.job.id)?.legs[0]?.status, 'uncertain');
  h.feed.resolveBinanceRule = resolveRule;
  liveQty = '10';
  snapshots = 0;
  gates.length = 0;
  clock += 6_000;

  // Case 1: 异步查仓返回前其他模块通过 L205 占用同合约 -> 提交事务清空 boundedNotFoundVerifiedIds，保持 attention
  onSnapshotRead = () => { externalConflict = ['oil 占用 AAAUSDT']; };
  const blockedL205 = await engine2.reconcilePosition(opened.position.id, 'p03-rec-l205', 's1', signal);
  assert.equal(blockedL205.status, 'attention');
  assert.equal(snapshots, 1);
  assert.deepEqual(gates, ['close', 'close']);
  assert.equal(h.store.getJob(attn.job.id)?.legs[0]?.status, 'uncertain');
  externalConflict = [];

  // Case 2: 异步查仓期间持仓版本被并发修改 -> 抛 409 position_changed 且绝不把腿改为 canceled
  onSnapshotRead = () => {
    const cur = h.store.getPosition(opened.position.id)!;
    h.store.upsertPosition({ ...cur, revision: (cur.revision ?? 0) + 1, attentionReason: 'concurrent-edit' });
  };
  clock += 6_000;
  await assert.rejects(
    engine2.reconcilePosition(opened.position.id, 'p03-rec-poschg', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'position_changed',
  );
  assert.equal(h.store.getJob(attn.job.id)?.legs[0]?.status, 'uncertain');

  // Case 3: 异步查仓期间凭据被替换 -> 抛 409 account_changed 且绝不收敛
  const origKey = h.credentials.apiKey;
  onSnapshotRead = () => { h.credentials.apiKey = 'rotated-during-reconcile'; };
  clock += 6_000;
  await assert.rejects(
    engine2.reconcilePosition(opened.position.id, 'p03-rec-acct', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_changed',
  );
  h.credentials.apiKey = origKey;
  onSnapshotRead = null;
  assert.equal(h.store.getJob(attn.job.id)?.legs[0]?.status, 'uncertain');
  clock += 6_000;
  gates.length = 0;
  const restored = await engine2.reconcilePosition(opened.position.id, 'p03-rec-ok', 's1', signal);
  assert.equal(restored.status, 'open');
  assert.deepEqual(gates, ['close', 'close']);
  assert.equal(h.store.getJob(attn.job.id)?.legs[0]?.status, 'canceled');
  assert.equal(h.placed.length, 3);
});

test('#48 P1-6: 正式服务在远端异常或无冲突时均禁止原生实盘，不触发远端请求', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'exdiv-cross-only-'));
  const clock = Date.parse('2026-12-21T00:00:00Z');
  const signal = new AbortController().signal;
  let reads = 0;
  const fetchImpl = async () => { reads++; throw Error('不应访问原生交易所'); };
  const svc = openExDivArb({
    dataDir: dir,
    oilBinanceBinding: { ...OIL_BINDING, accountId: '123456' },
    oilBinanceCredentials: { apiKey: 'k-p16', apiSecret: 's-p16' },
    binanceAdapter: {
      placeIoc: async p => ({ status: 'filled', filledQty: p.quantity, avgPrice: '25', remoteOrderId: `bn-${p.symbol}`, error: null }),
      queryOrder: async p => ({ status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: p.remoteOrderId, error: null }),
    },
    fetchImpl,
    now: () => clock,
    checkRemoteBinanceL205: true,
    intervalMs: 600_000,
  });
  t.after(async () => { svc.beginStop(); await svc.drain(); rmSync(dir, { recursive: true, force: true }); });
  const eng = svc.engine!;
  eng.saveSettings({ expectedRevision: 1, settings: { mode: 'live', binanceSource: 'oil' } }, 'p16-set', 's1');
  eng.upsertEvent({
    id: 'ev-p16', path: 'B', name: 'P16 Pair', exDate: '2026-12-29',
    leg1Symbol: 'AAAUSDT', leg1DividendUsd: 1, leg2Symbol: 'BBBUSDT', leg2DividendUsd: 0, hedgeRatio: 1,
  });

  await assert.rejects(eng.previewOpen({ eventId: 'ev-p16', notionalLeg1Usd: 250 }, signal),
    (err: unknown) => err instanceof ContractError && err.code === 'crossex_only');
  await assert.rejects(eng.previewRebalance({}, signal), (err: unknown) => err instanceof ContractError && err.code === 'crossex_only');
  assert.equal(reads, 0);
});

test('#48 P1-7: 校验 LOT_SIZE.minQty、做空按保护限价校验 minNotional、分批平仓 floorStep===0 拒单不放大全平', async t => {
  const h = liveHarness(t);
  let customLeg1: Partial<ExDivLegQuote> = {};
  let customLeg2: Partial<ExDivLegQuote> = {};
  const origFetch = h.feed.fetchEventQuote.bind(h.feed);
  h.feed.fetchEventQuote = async (ev, sig) => {
    const q = await origFetch(ev, sig);
    return {
      ...q,
      leg1: q.leg1 ? { ...q.leg1, ...customLeg1 } : null,
      leg2: q.leg2 ? { ...q.leg2, ...customLeg2 } : null,
    };
  };

  // 1. 开仓数量低于 LOT_SIZE.minQty（stepSize=1, minQty=5, 4 股 @ $25 = $100）-> 400 qty_too_small
  customLeg1 = { bid: 25, ask: 25, mid: 25, stepSize: '1', minQty: '5', minNotional: 5 };
  await assert.rejects(
    h.engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 100 }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'qty_too_small',
  );

  // 2. 做空保护限价低于 bid：bid=100, qty=1, minNotional=100, maxSlippageBp=50 -> limit=99.50 -> 99.50 < 100 必拒
  customLeg1 = { bid: 100, ask: 100.02, mid: 100.01, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 100 };
  customLeg2 = { bid: 100, ask: 100.02, mid: 100.01, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 5 };
  await assert.rejects(
    h.engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 100 }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'below_min_notional',
  );

  // 3. 分批平仓 floorStep === 0 时返回 400 qty_too_small，严禁静默放大为 100% 全平
  customLeg1 = { bid: 25, ask: 25, mid: 25, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 5 };
  customLeg2 = { bid: 25, ask: 25, mid: 25, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 5 };
  h.engine.saveSettings({ expectedRevision: 2, settings: { maxSingleNotionalUsd: 10_000 } }, 'p17-cap', 's1');
  const openPrv = await h.engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 2500 }, signal);
  const opened = await h.engine.executeOpen(
    { requestId: 'p17-open', previewId: openPrv.previewId, confirmUnverifiedExemption: true },
    'p17-open', 's1', signal,
  ) as { position: ExDivPosition };
  assert.equal(opened.position.leg1Qty, '100');

  // 3a. 请求分批平仓 $15，按 stepSize=1 @ $25 -> floorStep(15/25, 1) === '0' -> 必拒 400（而非放大为 100 股全平）
  await assert.rejects(
    h.engine.previewClose({ positionId: opened.position.id, notionalLeg1Usd: 15 }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'qty_too_small',
  );

  // 3b. Leg 1 合法（1 股）但 Leg 2 步长粗（stepSize=10 -> candidateLeg2=0）-> 亦必拒 400 而非放大为 100 股全平
  customLeg2 = { bid: 25, ask: 25, mid: 25, stepSize: '10', tickSize: '0.01', minQty: '10', minNotional: 5 };
  await assert.rejects(
    h.engine.previewClose({ positionId: opened.position.id, notionalLeg1Usd: 25 }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'qty_too_small',
  );
});

test('#48 P1-8: 活跃 Path C 持仓期删除 exdiv-hl-account.json 后重录同 (address, master) 允许恢复，换户仍报 409', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-p18-'));
  const clock = Date.UTC(2026, 11, 16, 22, 0, 0);
  const key2 = '0x' + '33'.repeat(32);
  const agent2 = addressOf(key2).toLowerCase();
  const otherUser = '0x' + '99'.repeat(20);
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const hlClient = makeFakeHlClient({
    async info(body) {
      if (body.type === 'userRole') {
        const u = String(body.user).toLowerCase();
        if (u === TEST_AGENT_ADDR || u === agent2) return { role: 'agent', data: { user: TEST_USER_ADDR } };
        return { role: 'user' };
      }
      if (body.type === 'extraAgents') {
        return [
          { address: TEST_AGENT_ADDR, validUntil: clock + 86_400_000 * 30 },
          { address: agent2, validUntil: clock + 86_400_000 * 30 },
        ];
      }
      return {};
    },
  });
  let engineRef: ReturnType<typeof createExDivEngine> | null = null;
  const accounts = createExDivAccounts({
    dataDir: dir, hlClient, now: () => clock,
    oilBinanceBinding: OIL_BINDING, oilBinanceCredentials: { apiKey: 'k-p18', apiSecret: 's-p18' },
    activeLiveGuard: target => engineRef?.activeLiveAccountGuard(target) ?? null,
    matchesActiveHlAccount: candidate => engineRef?.matchesActiveHlAccount(candidate) ?? false,
  });
  await accounts.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, signal);
  const feed = makeFakeFeed(() => clock);
  const binance: ExDivBinanceAdapter = {
    placeIoc: async p => ({ status: 'filled', filledQty: p.quantity, avgPrice: '48', remoteOrderId: 'bn-1', error: null }),
    queryOrder: async p => ({ status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: p.remoteOrderId, error: null }),
  };
  const engine = createExDivEngine({ store, feed, accounts, hlClient, binanceAdapter: binance, now: () => clock });
  engineRef = engine;
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'p18-set', 's1');
  const urnmEvt = store.getEvent('seed-c-urnm-2026-12-17')!;
  store.upsertEvent({ ...urnmEvt, binanceDividendUsd: 2.0 });
  const openPrv = await engine.previewOpen({ eventId: urnmEvt.id, notionalLeg1Usd: 240 }, signal);
  const opened = await engine.executeOpen({ requestId: 'p18-open', previewId: openPrv.previewId }, 'p18-open', 's1', signal) as { position: ExDivPosition };
  assert.equal(opened.position.status, 'open');

  // 删除盘上 HL 凭据文件（模拟损坏/误删）
  unlinkSync(join(dir, EXDIV_HL_ACCOUNT_FILE));
  assert.equal(accounts.resolveHl(), null);

  // 录入不同交易账户地址仍被 409 account_busy 拦截
  await assert.rejects(
    accounts.saveHyperliquidXyz({ address: otherUser, privateKey: key2 }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'account_busy',
  );

  // 重录原同一 (address, master) 允许恢复凭据并继续平仓
  const restored = await accounts.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: key2 }, signal);
  assert.equal(restored.status, 'ready');
  assert.equal(accounts.resolveHl()?.agent, agent2);
  const closePrv = await engine.previewClose({ positionId: opened.position.id }, signal);
  const closed = await engine.executeClose({ requestId: 'p18-close', previewId: closePrv.previewId }, 'p18-close', 's1', signal) as { position: ExDivPosition };
  assert.equal(closed.position.status, 'closed');
});

test('#48 P1-9: recoverInFlight 汇总多笔 Leg 2 累计成交，且 notify 抛错不阻断启动恢复或将已成交请求转 500', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-p19-'));
  const clock = Date.UTC(2026, 11, 28, 22, 0, 0);
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.upsertEvent({
    id: liveEvent.id, path: 'B', name: liveEvent.name, issuer: 'test', exDate: liveEvent.exDate,
    cutoffUtcMs: clock + 3 * 3_600_000,
    leg1: { venue: 'binance', symbol: 'AAAUSDT', openSide: 'short', dividendUsd: 1, notionalRatio: 1 },
    leg2: { venue: 'binance', symbol: 'BBBUSDT', openSide: 'short', dividendUsd: 0, notionalRatio: 1 },
    exemptionStatus: 'verified', notes: '', builtin: false, enabled: true, createdAt: clock, updatedAt: clock,
  });

  // 写入一个含两笔 Leg 2 的在途 running 开仓任务（Leg 2 #1 部分成交 4 @ 24，Leg 2 #2 仍 submitted 0）
  const interruptedJob: ExDivJob = {
    id: 'exj-p19-crash', requestId: 'req-p19-crash', eventId: liveEvent.id, positionId: null,
    action: 'open', mode: 'live', source: 'manual', status: 'running', notionalLeg1Usd: 250, message: null,
    createdAt: clock - 10_000, updatedAt: clock - 5_000,
    legs: [
      {
        id: 'exj-p19-crash-1', jobId: 'exj-p19-crash', legIndex: 1, venue: 'binance', symbol: 'AAAUSDT', side: 'short',
        reduceOnly: false, clientOrderId: 'cl-l1', remoteOrderId: 'rm-l1', requestedQty: '10', filledQty: '10',
        limitPrice: '24.8', avgPrice: '25', feeUsd: null, status: 'filled', error: null, updatedAt: clock - 9_000,
      },
      {
        id: 'exj-p19-crash-2', jobId: 'exj-p19-crash', legIndex: 2, venue: 'binance', symbol: 'BBBUSDT', side: 'short',
        reduceOnly: false, clientOrderId: 'cl-l2-1', remoteOrderId: 'rm-l2-1', requestedQty: '10', filledQty: '4',
        limitPrice: '24.8', avgPrice: '24', feeUsd: null, status: 'partial', error: null, updatedAt: clock - 8_000,
      },
      {
        id: 'exj-p19-crash-2-a2', jobId: 'exj-p19-crash', legIndex: 2, venue: 'binance', symbol: 'BBBUSDT', side: 'short',
        reduceOnly: false, clientOrderId: 'cl-l2-2', remoteOrderId: null, requestedQty: '6', filledQty: '0',
        limitPrice: '24.6', avgPrice: null, feeUsd: null, status: 'submitted', error: null, updatedAt: clock - 6_000,
      },
    ],
  };
  store.upsertJob(interruptedJob);

  const logs: string[] = [];
  const accounts = createExDivAccounts({
    dataDir: dir, hlClient: makeFakeHlClient(), now: () => clock,
    oilBinanceBinding: OIL_BINDING, oilBinanceCredentials: { apiKey: 'k-p19', apiSecret: 's-p19' },
  });
  const feed = makeFakeFeed(() => clock);
  const binance: ExDivBinanceAdapter = {
    placeIoc: async p => ({ status: 'filled', filledQty: p.quantity, avgPrice: '25', remoteOrderId: `bn-${p.symbol}`, error: null }),
    queryOrder: async p => ({ status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: p.remoteOrderId, error: null }),
  };

  // notify 同步抛错：启动 recoverInFlight(true) 绝不崩溃，且恢复出的 attention 持仓正确累计 leg2Qty='4' / leg2EntryPrice=24
  const engine = createExDivEngine({
    store, feed, accounts, hlClient: makeFakeHlClient(), binanceAdapter: binance, now: () => clock,
    notify: () => { throw new Error('feishu webhook down'); },
    log: line => logs.push(line),
  });
  const recoveredJob = store.getJob('exj-p19-crash')!;
  assert.equal(recoveredJob.status, 'attention');
  const recoveredPos = store.getPosition(recoveredJob.positionId!)!;
  assert.equal(recoveredPos.status, 'attention');
  assert.equal(recoveredPos.leg1Qty, '10');
  assert.equal(recoveredPos.leg2Qty, '4', 'recoverInFlight 必须通过 summarizeLeg2 累计前序 Leg 2 成交');
  assert.equal(recoveredPos.leg2EntryPrice, 24);
  assert.ok(logs.some(l => l.includes('告警发送异常')));

  // 未核清 submitted 腿前解除异常必须被 409 unsettled_job 拦截；先核单收口后再解除异常并正常开仓（notify 抛错不转 500）
  assert.throws(
    () => engine.dismissPosition(recoveredPos.id, 'p19-dismiss-blocked', 's1', 'premature'),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'unsettled_job',
  );
  await engine.reconcilePosition(recoveredPos.id, 'p19-reconcile', 's1', signal);
  await engine.dismissPosition(recoveredPos.id, 'p19-dismiss', 's1', 'resolved');
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'p19-set', 's1');
  const prv = await engine.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250 }, signal);
  const ok = await engine.executeOpen(
    { requestId: 'p19-ok', previewId: prv.previewId, confirmUnverifiedExemption: true },
    'p19-ok', 's1', signal,
  ) as { job: ExDivJob; position: ExDivPosition };
  assert.equal(ok.job.status, 'completed');
  assert.equal(ok.position.status, 'open');
});

test('#48 P1-10: runPreview 统一核验 quoteValidUntil（maxQuoteAgeMs < 20s 时 Shadow 与 Live 均拒 409 quote_stale 且不落任务）', async t => {
  const h = liveHarness(t);
  let clock = Date.UTC(2026, 11, 28, 22, 0, 0);
  h.setClock(clock);
  const engine2 = createExDivEngine({
    store: h.store, feed: h.feed, accounts: h.accounts, hlClient: h.hlClient,
    binanceAdapter: {
      placeIoc: async p => { h.placed.push(p); return await h.api.fill(p); },
      queryOrder: async p => await h.api.query(p.clientOrderId),
    },
    now: () => clock,
  });
  engine2.saveSettings({ expectedRevision: 2, settings: { maxQuoteAgeMs: 5_000 } }, 'p110-age', 's1');

  const prvShadow = await engine2.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250, mode: 'shadow' }, signal);
  const prvLive = await engine2.previewOpen({ eventId: liveEvent.id, notionalLeg1Usd: 250, mode: 'live' }, signal);

  // 推进 8s：仍在 20s preview TTL 内，但已超过 5s quoteValidUntil
  clock += 8_000;
  h.setClock(clock);
  await assert.rejects(
    engine2.executeOpen({ requestId: 'p110-sh', previewId: prvShadow.previewId }, 'p110-sh', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'quote_stale',
  );
  await assert.rejects(
    engine2.executeOpen({ requestId: 'p110-lv', previewId: prvLive.previewId, confirmUnverifiedExemption: true }, 'p110-lv', 's1', signal),
    (err: unknown) => err instanceof ContractError && err.status === 409 && err.code === 'quote_stale',
  );
  assert.equal(h.store.listJobs().length, 0, '过期预览拒绝时不得落无效任务');
  assert.equal(h.placed.length, 0);
});

test('#48 P1-11 & P2-8: evaluateAutoRules 按 maxSingleNotionalUsd 钳制 slice、逐规则刷新 now() 并限频重复日志与状态写盘', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-p111-'));
  let clock = Date.UTC(2026, 11, 28, 23, 30, 0); // 距 20:00 ET (01:00 UTC) 90 分钟
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const evt1: ExDivEvent = {
    id: 'ev-p111-1', path: 'B', name: 'Rule1', issuer: 'test', exDate: '2026-12-29',
    cutoffUtcMs: Date.UTC(2026, 11, 29, 1, 0, 0),
    leg1: { venue: 'binance', symbol: 'AAAUSDT', openSide: 'short', dividendUsd: 2.0, notionalRatio: 1 },
    leg2: { venue: 'binance', symbol: 'BBBUSDT', openSide: 'short', dividendUsd: 0, notionalRatio: 1 },
    exemptionStatus: 'verified', notes: '', builtin: false, enabled: true, createdAt: clock, updatedAt: clock,
  };
  const evt2: ExDivEvent = {
    ...evt1, id: 'ev-p111-2', name: 'Rule2',
    leg1: { ...evt1.leg1, symbol: 'CCCUSDT' },
    leg2: { ...evt1.leg2, symbol: 'DDDUSDT' },
  };
  store.upsertEvent(evt1);
  store.upsertEvent(evt2);

  let statusWrites = 0;
  const origUpdateStatus = store.updateAutoRuleStatus.bind(store);
  store.updateAutoRuleStatus = (eventId, st) => {
    statusWrites++;
    return origUpdateStatus(eventId, st);
  };

  let advanceOnFirstFetch = false;
  let forceFetchError = false;
  const baseFeed = makeFakeFeed(() => clock);
  const feed: ExDivMarketFeed = {
    ...baseFeed,
    async fetchEventQuote(ev, sig) {
      if (forceFetchError) throw new Error('temporary network glitch');
      if (advanceOnFirstFetch && ev.id === evt1.id) {
        // 模拟规则 1 拉盘/执行耗时 40s 后拿到当前新鲜盘口，导致后续规则 2 在循环中读取最新 now() 时发现缓存已过期
        clock += 40_000;
      }
      return await baseFeed.fetchEventQuote(ev, sig);
    },
  };
  const logs: string[] = [];
  const engine = createExDivEngine({
    store, feed,
    accounts: createExDivAccounts({ dataDir: dir, hlClient: makeFakeHlClient(), now: () => clock }),
    hlClient: makeFakeHlClient(),
    now: () => clock,
    log: line => logs.push(line),
  });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'shadow', maxSingleNotionalUsd: 500, maxQuoteAgeMs: 15_000 } }, 'p111-s1', 's1');
  // 先保存 evt2 再保存 evt1（updatedAt 更大），确保 listAutoRules() ORDER BY updated_at DESC 时 evt1 排在第一位执行
  engine.saveAutoRule({
    eventId: evt2.id, enabled: true, mode: 'shadow', expectedEntryTerms: autoEntryTerms(evt2),
    sliceNotionalUsd: 400, maxTotalNotionalUsd: 800, minNetYieldBp: 10, entryLeadMinutes: 180,
  }, 'p111-r2', 's1');
  clock += 1_000;
  engine.saveAutoRule({
    eventId: evt1.id, enabled: true, mode: 'shadow', expectedEntryTerms: autoEntryTerms(evt1),
    sliceNotionalUsd: 400, maxTotalNotionalUsd: 800, minNetYieldBp: 10, entryLeadMinutes: 180,
  }, 'p111-r1', 's1');

  // 1. 调低全局 maxSingleNotionalUsd 至 200（低于既有规则 sliceNotionalUsd=400），且规则 1 执行耗时推进时钟 40s
  engine.saveSettings({ expectedRevision: 2, settings: { maxSingleNotionalUsd: 200 } }, 'p111-s2', 's1');
  await engine.refreshQuotes(signal);
  advanceOnFirstFetch = true;
  await engine.evaluateAutoRules(signal);
  advanceOnFirstFetch = false;

  // 规则 1 必须按 200 钳制成功建仓（而非 400 invalid_notional 卡死）
  const p1 = store.listActivePositions().find(p => p.eventId === evt1.id);
  assert.ok(p1, '调低 maxSingleNotionalUsd 后自动规则必须钳制 slice 并成功建仓');
  assert.ok(p1.notionalLeg1Usd <= 200.01);
  // 规则 2 在规则 1 耗时 40s 后使用最新 now() 评估，缓存行情已过期 40s > 15s，因此不会用陈旧行情开仓
  assert.equal(store.listActivePositions().some(p => p.eventId === evt2.id), false);
  assert.match(store.getAutoRuleByEvent(evt2.id)?.lastAction ?? '', /过期/);

  // 2. P2-8: 相同受阻/异常在 30s/60s 内连续多轮调度 -> 日志 60s 内仅记 1 次、状态写盘 30s 内节流
  engine.saveAutoRule({ eventId: evt1.id, enabled: false }, 'p111-off1', 's1');
  await engine.refreshQuotes(signal);
  forceFetchError = true;
  logs.length = 0;
  statusWrites = 0;
  await engine.evaluateAutoRules(signal);
  const logsAfterFirst = logs.length;
  const writesAfterFirst = statusWrites;
  assert.equal(logsAfterFirst, 1);
  assert.equal(writesAfterFirst, 1);

  clock += 5_000;
  await engine.refreshQuotes(signal);
  await engine.evaluateAutoRules(signal);
  clock += 5_000;
  await engine.refreshQuotes(signal);
  await engine.evaluateAutoRules(signal);
  assert.equal(logs.length, 1, '相同异常日志 60s 内不得重复刷屏');
  assert.equal(statusWrites, 1, '相同受阻状态 30s 内不得重复写 SQLite');

  clock += 31_000;
  await engine.refreshQuotes(signal);
  await engine.evaluateAutoRules(signal);
  assert.equal(statusWrites, 2, '超过 30s 后应允许刷新状态心跳');
  assert.equal(logs.length, 1, '未满 60s 日志仍受限频');

  clock += 30_000;
  await engine.refreshQuotes(signal);
  await engine.evaluateAutoRules(signal);
  assert.equal(logs.length, 2, '超过 60s 后应再次记录持续异常日志');
});

test('#48 P2-6, P2-7 & P2-9: Shadow L2 滑点/部分成交、HL 429 指数退避（写接口不重试）与 MarketFeed 未来时钟跳变回拨恢复', async t => {
  // 1. P2-6: Shadow L2 多档 VWAP 滑点、薄盘部分成交按比例对冲及无深度拒单
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-p26-'));
  let clock = Date.UTC(2026, 11, 28, 22, 0, 0);
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  store.upsertEvent({
    id: 'ev-p26', path: 'B', name: 'Shadow L2', issuer: 'test', exDate: '2026-12-29',
    cutoffUtcMs: clock + 3 * 3_600_000,
    leg1: { venue: 'binance', symbol: 'AAAUSDT', openSide: 'short', dividendUsd: 2.0, notionalRatio: 1 },
    leg2: { venue: 'binance', symbol: 'BBBUSDT', openSide: 'short', dividendUsd: 0, notionalRatio: 1 },
    exemptionStatus: 'verified', notes: '', builtin: false, enabled: true, createdAt: clock, updatedAt: clock,
  });
  let leg1Bids = [{ price: 25.00, size: 4 }, { price: 24.95, size: 6 }];
  const leg2Bids = [{ price: 25.00, size: 100 }];
  const baseFeed = makeFakeFeed(() => clock);
  const feed: ExDivMarketFeed = {
    ...baseFeed,
    async fetchEventQuote(ev, sig) {
      const q = await baseFeed.fetchEventQuote(ev, sig);
      return {
        ...q,
        leg1: { ...q.leg1!, bid: 25.00, ask: 25.02, mid: 25.01, bids: leg1Bids, asks: [{ price: 25.02, size: 100 }] },
        leg2: { ...q.leg2!, bid: 25.00, ask: 25.02, mid: 25.01, bids: leg2Bids, asks: [{ price: 25.02, size: 100 }] },
      };
    },
  };
  const engine = createExDivEngine({
    store, feed,
    accounts: createExDivAccounts({ dataDir: dir, hlClient: makeFakeHlClient(), now: () => clock }),
    hlClient: makeFakeHlClient(),
    now: () => clock,
  });

  // 1a. 多档 VWAP：卖 10 股，4@25.00 + 6@24.95 -> 均价 24.97
  const prvVwap = await engine.previewOpen({ eventId: 'ev-p26', notionalLeg1Usd: 250, mode: 'shadow' }, signal);
  const resVwap = await engine.executeOpen({ requestId: 'p26-vwap', previewId: prvVwap.previewId }, 'p26-vwap', 's1', signal) as { position: ExDivPosition };
  assert.equal(resVwap.position.leg1Qty, '10');
  assert.ok(Math.abs(resVwap.position.leg1EntryPrice - 24.97) < 1e-6);

  // 1b. 薄盘部分成交：保护价内仅 4 股，后档跌出保护限价 -> Leg1 部分成交 4 股，Leg2 按比例对冲
  leg1Bids = [{ price: 25.00, size: 4 }, { price: 20.00, size: 100 }];
  const prvPart = await engine.previewOpen({ eventId: 'ev-p26', notionalLeg1Usd: 250, mode: 'shadow' }, signal);
  const resPart = await engine.executeOpen({ requestId: 'p26-part', previewId: prvPart.previewId }, 'p26-part', 's1', signal) as { job: ExDivJob };
  assert.equal(resPart.job.status, 'completed');
  assert.equal(resPart.job.legs[0]?.status, 'partial');
  assert.equal(resPart.job.legs[0]?.filledQty, '4');
  assert.equal(resPart.job.legs[1]?.filledQty, '4');

  // 2. P2-7: HL 只读 info() 遇 429 指数退避重试成功；写接口 placeIocOrder 遇 429 绝不重试
  let infoAttempts = 0;
  let writeAttempts = 0;
  const delays: number[] = [];
  const cli429 = createHlXyzClient({
    now: () => clock,
    sleep: async ms => { delays.push(ms); },
    fetchImpl: (async (urlRaw: string | URL) => {
      const url = String(urlRaw);
      if (url.includes('/info')) {
        infoAttempts++;
        if (infoAttempts <= 2) return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      writeAttempts++;
      return new Response('rate limited', { status: 429 });
    }) as typeof fetch,
  });
  const infoRes = await cli429.info({ type: 'perpDexs' }, signal);
  assert.deepEqual(infoRes, { ok: true });
  assert.equal(infoAttempts, 3);
  assert.equal(delays.length, 2);
  const key = { address: TEST_USER_ADDR, agent: TEST_AGENT_ADDR, privateKey: TEST_AGENT_KEY, validUntil: clock + 86_400_000 };
  const writeRes = await cli429.placeIocOrder({
    key, assetId: 110_001, szDecimals: 2, coin: 'xyz:URNM', side: 'short', price: 48, size: 1, reduceOnly: false,
    cloid: '0x' + 'bb'.repeat(16), signal,
  });
  assert.equal(writeAttempts, 1, '下单写接口遇 429 绝不可自动重试');
  assert.equal(writeRes.outcome, 'uncertain');

  // 3. P2-9: MarketFeed 遭遇墙钟前跳 +60s 后再回拨 -60s：缓存立即标 stale / 清出，下次刷新立即覆写恢复新鲜
  let feedClock = Date.UTC(2026, 11, 28, 22, 0, 0) + 60_000;
  const realFeed = createExDivMarketFeed({
    now: () => feedClock,
    fetchImpl: (async (urlRaw: string | URL) => {
      const url = String(urlRaw);
      if (url.includes('/fapi/v1/exchangeInfo')) {
        return new Response(JSON.stringify({
          symbols: [
            { symbol: 'AAAUSDT', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' }, { filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] },
            { symbol: 'BBBUSDT', filters: [{ filterType: 'LOT_SIZE', stepSize: '0.01', minQty: '0.01' }, { filterType: 'PRICE_FILTER', tickSize: '0.01' }, { filterType: 'MIN_NOTIONAL', notional: '5' }] },
          ],
        }), { status: 200 });
      }
      if (url.includes('/fapi/v1/fundingInfo')) return new Response(JSON.stringify([]), { status: 200 });
      if (url.includes('/fapi/v1/depth')) return new Response(JSON.stringify({ bids: [['25', '100']], asks: [['25.02', '100']], E: feedClock }), { status: 200 });
      if (url.includes('/fapi/v1/premiumIndex')) {
        return new Response(JSON.stringify({ markPrice: '25.01', indexPrice: '25', lastFundingRate: '0', nextFundingTime: feedClock + 3_600_000, time: feedClock }), { status: 200 });
      }
      return new Response(JSON.stringify({ quoteVolume: '1000000' }), { status: 200 });
    }) as typeof fetch,
  });
  const evtP29: ExDivEvent = {
    id: 'ev-p29', path: 'B', name: 'Clock Jump', issuer: 'test', exDate: '2026-12-29',
    cutoffUtcMs: feedClock + 86_400_000,
    leg1: { venue: 'binance', symbol: 'AAAUSDT', openSide: 'short', dividendUsd: 1, notionalRatio: 1 },
    leg2: { venue: 'binance', symbol: 'BBBUSDT', openSide: 'short', dividendUsd: 0, notionalRatio: 1 },
    exemptionStatus: 'verified', notes: '', builtin: false, enabled: true, createdAt: feedClock, updatedAt: feedClock,
  };
  await realFeed.refreshEvents([evtP29], signal);
  assert.equal(realFeed.getCachedQuote(evtP29.id)?.stale, false);

  // NTP 墙钟回拨 60s：缓存中未来时间戳报价不得继续被当作新鲜报价
  feedClock -= 60_000;
  assert.equal(realFeed.getCachedQuote(evtP29.id)?.stale, true);
  assert.equal(realFeed.getCachedBinanceQuote?.('AAAUSDT'), null);

  // 下一轮刷新必须立即覆写旧未来缓存并恢复 stale: false
  await realFeed.refreshEvents([evtP29], signal);
  assert.equal(realFeed.getCachedQuote(evtP29.id)?.stale, false);
  assert.equal(realFeed.getCachedQuote(evtP29.id)?.fetchedAt, feedClock);
  assert.ok(realFeed.getCachedBinanceQuote?.('AAAUSDT') !== null);
});

test('#89 P1-2: 除息后自动平仓不受 maxSingleNotionalUsd 压低，且分批遇 qty_too_small 自动退回最小可平量或全平，手动 previewClose 仍严格 400', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-r3-p12-'));
  let clock = Date.UTC(2026, 11, 28, 22, 0, 0);
  const cutoffUtcMs = Date.UTC(2026, 11, 29, 1, 0, 0);
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

  const evt: ExDivEvent = {
    id: 'ev-r3-p12', path: 'B', name: 'AutoCloseFallback', issuer: 'test', exDate: '2026-12-29',
    cutoffUtcMs,
    leg1: { venue: 'binance', symbol: 'AAAUSDT', openSide: 'short', dividendUsd: 2.0, notionalRatio: 1 },
    leg2: { venue: 'binance', symbol: 'BBBUSDT', openSide: 'short', dividendUsd: 0, notionalRatio: 1 },
    exemptionStatus: 'verified', notes: '', builtin: false, enabled: true, createdAt: clock, updatedAt: clock,
  };
  store.upsertEvent(evt);

  let customLeg1: Partial<ExDivLegQuote> = { bid: 90, ask: 90.02, mid: 90.01, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 5 };
  let customLeg2: Partial<ExDivLegQuote> = { bid: 90, ask: 90.02, mid: 90.01, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 5 };
  const baseFeed = makeFakeFeed(() => clock);
  const feed: ExDivMarketFeed = {
    ...baseFeed,
    async fetchEventQuote(e, sig) {
      const q = await baseFeed.fetchEventQuote(e, sig);
      return {
        ...q,
        leg1: q.leg1 ? { ...q.leg1, ...customLeg1, bids: [{ price: customLeg1.bid ?? 90, size: 100 }], asks: [{ price: customLeg1.ask ?? 90.02, size: 100 }] } : null,
        leg2: q.leg2 ? { ...q.leg2, ...customLeg2, bids: [{ price: customLeg2.bid ?? 90, size: 100 }], asks: [{ price: customLeg2.ask ?? 90.02, size: 100 }] } : null,
      };
    },
  };
  const engine = createExDivEngine({
    store, feed,
    accounts: createExDivAccounts({ dataDir: dir, hlClient: makeFakeHlClient(), now: () => clock }),
    hlClient: makeFakeHlClient(),
    now: () => clock,
  });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'shadow', maxSingleNotionalUsd: 1_000 } }, 'r3-p12-s1', 's1');

  // 1. 建仓 2 股（$180），规则 sliceNotionalUsd = 500；随后用户将全局开仓上限 maxSingleNotionalUsd 压低到 $10
  const open1Prv = await engine.previewOpen({ eventId: evt.id, notionalLeg1Usd: 180, mode: 'shadow' }, signal);
  const open1 = await engine.executeOpen({ requestId: 'r3-p12-open1', previewId: open1Prv.previewId }, 'r3-p12-open1', 's1', signal) as { position: ExDivPosition };
  assert.equal(open1.position.leg1Qty, '2');
  engine.saveAutoRule({
    eventId: evt.id, enabled: true, mode: 'shadow', expectedEntryTerms: autoEntryTerms(evt),
    sliceNotionalUsd: 500, maxTotalNotionalUsd: 1_000, minNetYieldBp: 10, entryLeadMinutes: 180, exitAfterCutoffMinutes: 10,
  }, 'r3-p12-rule1', 's1');
  engine.saveSettings({ expectedRevision: 2, settings: { maxSingleNotionalUsd: 10 } }, 'r3-p12-s2', 's1');

  // 除息后自动平仓不得受全局开仓上限 $10 压低，直接完成全平
  clock = cutoffUtcMs + 15 * 60_000;
  await engine.refreshQuotes(signal);
  await engine.evaluateAutoRules(signal);
  assert.equal(store.getPosition(open1.position.id)?.status, 'closed', '调低全局开仓上限后自动平仓须不受压低并完成平仓');

  // 2. 涨价使 rule.sliceNotionalUsd ($100) < 1 股 ($110)，以及防尘缩批无法拆分：
  //    手动 previewClose 仍严格返回 400 qty_too_small，而除息后自动平仓退回最小可平量/全平不死锁
  clock = Date.UTC(2026, 11, 28, 22, 10, 0);
  engine.saveSettings({ expectedRevision: 3, settings: { maxSingleNotionalUsd: 1_000 } }, 'r3-p12-s3', 's1');
  engine.saveAutoRule({
    eventId: evt.id, enabled: true, mode: 'shadow', expectedEntryTerms: autoEntryTerms(evt),
    sliceNotionalUsd: 100, maxTotalNotionalUsd: 1_000, minNetYieldBp: 10, entryLeadMinutes: 180, exitAfterCutoffMinutes: 10,
  }, 'r3-p12-rule2', 's1');
  const open2Prv = await engine.previewOpen({ eventId: evt.id, notionalLeg1Usd: 270, mode: 'shadow' }, signal);
  const open2 = await engine.executeOpen({ requestId: 'r3-p12-open2', previewId: open2Prv.previewId }, 'r3-p12-open2', 's1', signal) as { position: ExDivPosition };
  assert.equal(open2.position.leg1Qty, '3');

  // 涨价至 $110 且把 maxSingleNotionalUsd 收紧至 $10
  customLeg1 = { bid: 110, ask: 110.02, mid: 110.01, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 5 };
  customLeg2 = { bid: 110, ask: 110.02, mid: 110.01, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 5 };
  engine.saveSettings({ expectedRevision: 4, settings: { maxSingleNotionalUsd: 10 } }, 'r3-p12-s4', 's1');

  // 手动分批平仓 $100 @ $110 -> floorStep === '0'，必须保持严格 400 qty_too_small
  await assert.rejects(
    engine.previewClose({ positionId: open2.position.id, notionalLeg1Usd: 100 }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'qty_too_small',
  );

  // 自动平仓第 1 轮：3 股 @ $110 遇 slice=$100 < 1 step -> 退回最小可平量 1 股，余 2 股
  clock = cutoffUtcMs + 15 * 60_000;
  await engine.refreshQuotes(signal);
  await engine.evaluateAutoRules(signal);
  const afterStep1 = store.getPosition(open2.position.id);
  assert.equal(afterStep1?.status, 'open');
  assert.equal(afterStep1?.leg1Qty, '2', '3 股自动平仓应先退回最小可平量 1 股');

  // 抬高 minNotional=150 令余下 2 股（$220）在防尘缩批分支无法再拆（1 股 $110 < 150）
  customLeg1 = { bid: 110, ask: 110.02, mid: 110.01, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 150 };
  customLeg2 = { bid: 110, ask: 110.02, mid: 110.01, stepSize: '1', tickSize: '0.01', minQty: '1', minNotional: 150 };
  // 手动分批平仓 $110（1 股，残余 1 股 < minNotional 且全仓 $220 > 1.5*110，缩批归零）必须严格 400 qty_too_small
  await assert.rejects(
    engine.previewClose({ positionId: open2.position.id, notionalLeg1Usd: 110 }, signal),
    (err: unknown) => err instanceof ContractError && err.status === 400 && err.code === 'qty_too_small',
  );

  // 自动平仓第 2 轮：遇防尘缩批失败必须退回全平（2 股），不得永久死锁
  clock += 60_000;
  await engine.refreshQuotes(signal);
  await engine.evaluateAutoRules(signal);
  assert.equal(store.getPosition(open2.position.id)?.status, 'closed', '自动平仓遇防尘缩批失败须自动退回全平完成减险');
});

test('#89 P2-3: HlXyzClient 严格校验 clearinghouse szi，且对缺合法 coin 的成交与挂单条目一律 fail-closed', async t => {
  const key = { address: TEST_USER_ADDR, agent: TEST_AGENT_ADDR, privateKey: TEST_AGENT_KEY, validUntil: Date.now() + 86_400_000 };
  const cloid = '0x' + 'cc'.repeat(16);

  // 1. readClearinghouse: szi 为 null / "" / "   " / false 或 coin 为空白串均必须抛错，严禁静默当作零仓
  for (const badPos of [
    { coin: 'xyz:URNM', szi: null },
    { coin: 'xyz:URNM', szi: '' },
    { coin: 'xyz:URNM', szi: '   ' },
    { coin: 'xyz:URNM', szi: false },
    { coin: '   ', szi: '0' },
  ]) {
    const cli = createHlXyzClient({
      fetchImpl: (async () => new Response(JSON.stringify({
        marginSummary: { accountValue: '100' },
        withdrawable: '100',
        assetPositions: [{ position: badPos }],
      }), { status: 200 })) as typeof fetch,
    });
    await assert.rejects(cli.readClearinghouse(TEST_USER_ADDR, signal), /持仓合约或数量无效/);
  }

  // 2. reconcileOrder: unknownOid 遇缺/非字符串/空白 coin 的成交行（且无 cloid）必须 fail-closed（不得设 notFound: true）
  for (const badFill of [
    null, 17, 'invalid', [],
    { sz: '1', px: '48', oid: 101, time: Date.now() },
    { coin: 123, sz: '1', px: '48', oid: 102, time: Date.now() },
    { coin: '   ', sz: '1', px: '48', oid: 103, time: Date.now() },
  ]) {
    const cli = createHlXyzClient({
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
        if (body.type === 'orderStatus') return new Response(JSON.stringify({ status: 'unknownOid' }), { status: 200 });
        if (body.type === 'userFillsByTime') return new Response(JSON.stringify([badFill]), { status: 200 });
        if (body.type === 'frontendOpenOrders') return new Response(JSON.stringify([]), { status: 200 });
        return new Response(JSON.stringify([]), { status: 200 });
      }) as typeof fetch,
    });
    const res = await cli.reconcileOrder({ key, coin: 'xyz:URNM', cloid, sinceMs: Date.now() - 5_000, requestedQty: '1', signal });
    assert.equal(res.outcome, 'uncertain');
    assert.equal(res.notFound, undefined);
  }

  // 3. reconcileOrder: unknownOid 遇 frontendOpenOrders 条目缺合法 coin 必须 fail-closed（不得设 notFound: true）
  for (const badOrder of [
    { cloid: '0xother', oid: 88 },
    { coin: '   ', cloid: '0xother', oid: 89 },
    { coin: null, cloid: '0xother', oid: 90 },
  ]) {
    const cli = createHlXyzClient({
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { type?: string };
        if (body.type === 'orderStatus') return new Response(JSON.stringify({ status: 'unknownOid' }), { status: 200 });
        if (body.type === 'userFillsByTime') return new Response(JSON.stringify([]), { status: 200 });
        if (body.type === 'frontendOpenOrders') return new Response(JSON.stringify([badOrder]), { status: 200 });
        return new Response(JSON.stringify([]), { status: 200 });
      }) as typeof fetch,
    });
    const res = await cli.reconcileOrder({ key, coin: 'xyz:URNM', cloid, sinceMs: Date.now() - 5_000, requestedQty: '1', signal });
    assert.equal(res.outcome, 'uncertain');
    assert.equal(res.notFound, undefined);
  }

  // 4. Path C reconcilePosition: frontendOpenOrders 含缺 coin 条目时必须 fail-closed（不得误收敛）
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-r3-p23-'));
  let clock = Date.UTC(2026, 11, 16, 22, 0, 0);
  const store = openExDivStore(dir, () => clock);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const fillPages: unknown[][] = [];
  const real = createHlXyzClient({
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { type: string };
      if (body.type === 'orderStatus') return Response.json({ status: 'unknownOid' });
      return Response.json(body.type === 'userFillsByTime' ? fillPages.shift() ?? [] : []);
    },
  });
  let hlOpenOrders: unknown = [{ cloid: '0xother', oid: 77 }];
  let hlPlaceMode: 'fill' | 'timeout' = 'fill';
  const hlClient = makeFakeHlClient({
    async info(body) {
      if (body.type === 'userRole') {
        if (String(body.user).toLowerCase() === TEST_AGENT_ADDR) return { role: 'agent', data: { user: TEST_USER_ADDR } };
        return { role: 'user' };
      }
      if (body.type === 'extraAgents') return [{ address: TEST_AGENT_ADDR, validUntil: clock + 86_400_000 * 30 }];
      if (body.type === 'frontendOpenOrders') return hlOpenOrders;
      return {};
    },
    async placeIocOrder(params) {
      if (hlPlaceMode === 'timeout') {
        return { outcome: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: 'timeout' };
      }
      return { outcome: 'filled', filledQty: String(params.size), avgPrice: '48', remoteOrderId: 'hl-open-p23', error: null };
    },
    reconcileOrder: real.reconcileOrder,
    async readClearinghouse() {
      return {
        accountValueUsd: 100_000, withdrawableUsd: 80_000,
        positions: [{ coin: 'xyz:URNM', side: 'short', size: '10', entryPrice: 48, unrealizedPnl: 0 }],
      };
    },
  });
  const accounts = createExDivAccounts({
    dataDir: dir, hlClient, now: () => clock,
    oilBinanceBinding: OIL_BINDING, oilBinanceCredentials: { apiKey: 'k-p23', apiSecret: 's-p23' },
  });
  await accounts.saveHyperliquidXyz({ address: TEST_USER_ADDR, privateKey: TEST_AGENT_KEY }, signal);
  const feed = makeFakeFeed(() => clock);
  const binance: ExDivBinanceAdapter = {
    placeIoc: async p => ({ status: 'filled', filledQty: p.quantity, avgPrice: '48', remoteOrderId: 'bn-p23', error: null }),
    queryOrder: async p => ({ status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: p.remoteOrderId, error: null }),
  };
  const engine = createExDivEngine({ store, feed, accounts, hlClient, binanceAdapter: binance, now: () => clock });
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live', maxSingleNotionalUsd: 10_000 } }, 'r3-p23-set', 's1');
  const urnmEvt = store.getEvent('seed-c-urnm-2026-12-17')!;
  store.upsertEvent({ ...urnmEvt, binanceDividendUsd: 2.0 });
  const openPrv = await engine.previewOpen({ eventId: urnmEvt.id, notionalLeg1Usd: 480 }, signal);
  const opened = await engine.executeOpen({ requestId: 'r3-p23-open', previewId: openPrv.previewId }, 'r3-p23-open', 's1', signal) as { position: ExDivPosition };
  hlPlaceMode = 'timeout';
  const closePrv = await engine.previewClose({ positionId: opened.position.id, notionalLeg1Usd: 96 }, signal);
  const closed = await engine.executeClose({ requestId: 'r3-p23-close', previewId: closePrv.previewId }, 'r3-p23-close', 's1', signal) as { job: { id: string } };
  const pending = () => store.getJob(closed.job.id)!.legs.find(l => l.status === 'uncertain')!;
  const original = pending().clientOrderId;
  fillPages.push([{ coin: 'xyz:OTHER', tid: 2 }, null]);
  clock += 10_000;
  const incomplete = await engine.reconcilePosition(opened.position.id, 'r3-p23-incomplete', 's1', signal);
  assert.equal(incomplete.status, 'attention');
  assert.equal(pending().clientOrderId, original);
  assert.equal(pending().notFoundChecks ?? 0, 0);
  clock += 10_000;
  await engine.reconcilePosition(opened.position.id, 'r3-p23-clean', 's1', signal);
  clock += 10_000;
  await engine.reconcilePosition(opened.position.id, 'r3-p23-rec1', 's1', signal);
  clock += 100_000;
  const blockedMalformed = await engine.reconcilePosition(opened.position.id, 'r3-p23-rec2', 's1', signal);
  assert.equal(blockedMalformed.status, 'attention', 'frontendOpenOrders 缺少有效 coin 字段时必须 fail-closed 禁止收敛');

  hlOpenOrders = [];
  clock += 6_000;
  const converged = await engine.reconcilePosition(opened.position.id, 'r3-p23-rec3', 's1', signal);
  assert.equal(converged.status, 'open');

  // #280 满页成交在拆窗后暂不可见，保留原号和已证实下界，后续空读也不能转查无。
  const retry = await engine.previewClose({ positionId: opened.position.id, notionalLeg1Usd: 96 }, signal);
  const next = await engine.executeClose({ requestId: 'r3-p23-next', previewId: retry.previewId }, 'r3-p23-next', 's1', signal) as { job: { id: string } };
  const nextPending = () => store.getJob(next.job.id)!.legs.find(l => l.status === 'uncertain')!;
  const nextCloid = nextPending().clientOrderId;
  fillPages.push([
    { tid: 1, coin: 'xyz:URNM', oid: 777, cloid: nextCloid, sz: '0.5', px: '48.2' },
    { tid: 2, oid: 778, sz: '1', px: '17' },
    ...Array.from({ length: 1998 }, (_, i) => ({ tid: i + 3, coin: 'xyz:OTHER', oid: 779, sz: '1', px: '17' })),
  ], [], []);
  for (const requestId of ['r3-p23-full', 'r3-p23-empty']) {
    clock += 10_000;
    const checked = await engine.reconcilePosition(opened.position.id, requestId, 's1', signal);
    assert.equal(checked.status, 'attention');
    const leg = nextPending();
    assert.deepEqual([leg.clientOrderId, leg.remoteOrderId, leg.filledQty, leg.notFoundChecks ?? 0], [nextCloid, '777', '0.5', 0]);
  }
});
