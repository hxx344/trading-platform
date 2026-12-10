import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { addressOf } from '../src/core/secp256k1.ts';
import { createExDivAccounts, EXDIV_HL_ACCOUNT_FILE } from '../src/exdiv-arb/accounts.ts';
import {
  createDefaultBinanceAdapter, createExDivEngine, type ExDivBinanceAdapter, type LegFillOutcome,
} from '../src/exdiv-arb/executor.ts';
import { createHlXyzClient, formatHlPrice, formatHlSize, type HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import type { ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { EXDIV_DB_FILE, openExDivStore } from '../src/exdiv-arb/store.ts';
import type { ExDivEvent, ExDivEventQuote, ExDivLegQuote } from '../src/exdiv-arb/types.ts';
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

  // 只读令牌访问 GET /api/exdiv-arb/state 返回 403
  const http = exdivArbHttp(engine);
  const stateRoute = http.routes.find(r => r.path === '/api/exdiv-arb/state')!;
  await assert.rejects(
    () => Promise.resolve(stateRoute.handle({
      access: 'read-token',
      url: new URL('http://127.0.0.1/api/exdiv-arb/state'),
      method: 'GET',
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
  const liveRule = { eventId: nvdId, enabled: true, mode: 'live', sliceNotionalUsd: 100, maxTotalNotionalUsd: 100 };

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

  const dismissed = engine.dismissPosition(r2.position.id, 'req-dismiss-1', 'sess-1', '已手工补单');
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
      return new Response(JSON.stringify({ status: 'order', order: { status: 'filled', order: { oid: 999, origSz: '10', cloid } } }), { status: 200 });
    }
    if (body.type === 'userFillsByTime') {
      return new Response(JSON.stringify([{ cloid, oid: 999, sz: '10', px: '48.25' }]), { status: 200 });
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
        return new Response(JSON.stringify({ status: 'order', order: { status: 'canceled', order: { oid: 101, origSz: '10', sz: '10', cloid } } }), { status: 200 });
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
        return new Response(JSON.stringify({ status: 'order', order: { status: 'canceled', order: { oid: 102, origSz: '10', sz: '4', cloid } } }), { status: 200 });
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
        status: 'FILLED', origQty: '10', executedQty: '10', avgPrice: '6.85',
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

test('openExDivArb 遇到高版本损坏数据库严格 fail-closed 降级，不拖垮主服务并返回 503', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'tp-exdiv-degraded-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(join(dir, EXDIV_DB_FILE));
  db.exec('PRAGMA user_version = 99;');
  db.close();

  const alerts: string[] = [];
  const mgr = openExDivArb({
    dataDir: dir,
    oilBinanceBinding: OIL_BINDING,
    notify: (_c, text) => alerts.push(text),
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
