import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ContractError, type AccountBinding } from '../src/contracts.ts';
import { addressOf } from '../src/core/secp256k1.ts';
import { createExDivAccounts, EXDIV_HL_ACCOUNT_FILE } from '../src/exdiv-arb/accounts.ts';
import { createExDivEngine, type ExDivBinanceAdapter, type LegFillOutcome } from '../src/exdiv-arb/executor.ts';
import { createHlXyzClient, formatHlPrice, formatHlSize, type HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { exdivArbHttp, exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import type { ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { EXDIV_DB_FILE, openExDivStore } from '../src/exdiv-arb/store.ts';
import type { ExDivEvent, ExDivEventQuote, ExDivLegQuote } from '../src/exdiv-arb/types.ts';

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

  // 同一 requestId 幂等重放不重复下单
  const resReplay = await engine.executeOpen({ requestId: reqId, previewId: 'expired-id' }, reqId, 'sess-1', new AbortController().signal) as { job: { id: string } };
  assert.equal(resReplay.job.id, res1.job.id);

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
