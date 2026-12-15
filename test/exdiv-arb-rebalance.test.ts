// 除息套利「单次调仓」计划（docs/exdiv-arb.md《KORU 12/29 事件与单次调仓计划》）：
// 阶段与目标数量的纯函数、带计划事件的开仓配比、调仓任务的受理与核单、自动调仓、种子升级。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { AccountBinding } from '../src/contracts.ts';
import { createExDivAccounts } from '../src/exdiv-arb/accounts.ts';
import { autoEntryTerms, buildSeedEvents, KORU_PLAN_EVENT_ID } from '../src/exdiv-arb/calendar.ts';
import { createExDivEngine, type ExDivBinanceAdapter, type LegFillOutcome } from '../src/exdiv-arb/executor.ts';
import type { HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import { exdivArbTradeRequests } from '../src/exdiv-arb/http.ts';
import type { ExDivFundingHistory, ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { openBlockReason } from '../src/exdiv-arb/pricing.ts';
import {
  hedgeTargetQty, normalizePlanPrice, planBelowFloor, planCrossCheck, planDelta, planEntryBase, planOpenBlock,
  planPhase, planTheoPrice, rebalancedTargetQty,
} from '../src/exdiv-arb/rebalance.ts';
import { openExDivStore } from '../src/exdiv-arb/store.ts';
import type {
  ExDivEvent, ExDivEventQuote, ExDivJob, ExDivLegQuote, ExDivPosition, ExDivRebalancePlan, ExDivRebalancePreview,
} from '../src/exdiv-arb/types.ts';

const KORU = KORU_PLAN_EVENT_ID;
// 12/24 纽交所 13:00 提前收盘、12/28 16:00 收盘，冬令时美东 = UTC−5。
const ANCHOR_CLOSE = Date.UTC(2026, 11, 24, 18, 0);
const REBAL_CLOSE = Date.UTC(2026, 11, 28, 21, 0);
const CUTOFF = Date.UTC(2026, 11, 29, 1, 0);
const MIN = 60_000;
const ENTRY_AT = ANCHOR_CLOSE + 60 * MIN;
const WINDOW_AT = REBAL_CLOSE + 5 * MIN;
const signal = new AbortController().signal;

const plan = (patch: Partial<ExDivRebalancePlan> = {}): ExDivRebalancePlan => ({
  leverage: 3, anchorCloseUtcMs: ANCHOR_CLOSE, rebalanceCloseUtcMs: REBAL_CLOSE, autoRebalance: false, ...patch,
});
const prices = (leg1: string, leg2: string) => ({ leg1, leg2, source: 'index' as const, capturedAt: 1 });
const hasCode = (...codes: string[]) => (err: unknown) => codes.includes((err as { code?: string }).code ?? '');

test('内置 KORU 事件带推算金额与调仓计划，两个收盘时刻按纽交所提前收盘与冬令时换算', () => {
  const koru = buildSeedEvents(1_000_000).find(e => e.id === KORU)!;
  assert.equal(koru.path, 'A');
  assert.deepEqual([koru.leg1.symbol, koru.leg1.openSide, koru.leg2.symbol, koru.leg2.openSide], ['KORUUSDT', 'short', 'EWYUSDT', 'long']);
  assert.equal(koru.leg1.dividendUsd, 0.15);
  assert.equal(koru.dividendHighUsd, 0.41);
  assert.equal(koru.leg2.notionalRatio, 3);
  assert.equal(koru.cutoffUtcMs, CUTOFF);
  assert.deepEqual(koru.rebalancePlan, plan());

  // 采集到的收盘价不计入自动规则的事件条件，倍数与收盘时刻计入。
  const terms = autoEntryTerms(koru);
  assert.equal(autoEntryTerms({ ...koru, rebalancePlan: plan({ anchor: prices('150', '144'), rebalance: prices('159', '146.88') }) }), terms);
  assert.notEqual(autoEntryTerms({ ...koru, rebalancePlan: plan({ leverage: 2 }) }), terms);
  assert.notEqual(autoEntryTerms({ ...koru, rebalancePlan: plan({ rebalanceCloseUtcMs: REBAL_CLOSE + MIN }) }), terms);
  assert.notEqual(autoEntryTerms({ ...koru, dividendHighUsd: 0.3 }), terms);
});

test('阶段判定：锚定前、建仓期、冻结、调仓窗口与调仓后的边界', () => {
  const at = (ms: number) => planPhase(plan(), ms);
  assert.deepEqual(at(ANCHOR_CLOSE - 1), { phase: 'pre_anchor', settling: false, nextPhaseAt: ANCHOR_CLOSE + 2 * MIN });
  assert.deepEqual(at(ANCHOR_CLOSE), { phase: 'pre_anchor', settling: true, nextPhaseAt: ANCHOR_CLOSE + 2 * MIN });
  assert.equal(at(ANCHOR_CLOSE + 2 * MIN - 1).phase, 'pre_anchor');
  assert.deepEqual(at(ANCHOR_CLOSE + 2 * MIN), { phase: 'entry', settling: false, nextPhaseAt: REBAL_CLOSE - 10 * MIN });
  assert.equal(at(REBAL_CLOSE - 10 * MIN - 1).phase, 'entry');
  assert.deepEqual(at(REBAL_CLOSE - 10 * MIN), { phase: 'frozen', settling: false, nextPhaseAt: REBAL_CLOSE + 2 * MIN });
  assert.deepEqual(at(REBAL_CLOSE), { phase: 'frozen', settling: true, nextPhaseAt: REBAL_CLOSE + 2 * MIN });
  assert.deepEqual(at(REBAL_CLOSE + 2 * MIN), { phase: 'rebalance', settling: false, nextPhaseAt: REBAL_CLOSE + 30 * MIN });
  assert.equal(at(REBAL_CLOSE + 30 * MIN - 1).phase, 'rebalance');
  assert.deepEqual(at(REBAL_CLOSE + 30 * MIN), { phase: 'post', settling: false, nextPhaseAt: null });

  const full = plan({ anchor: prices('150', '144'), rebalance: prices('159', '146.88') });
  assert.match(planOpenBlock(full, ANCHOR_CLOSE - 1)!, /尚未到锚定收盘/);
  assert.match(planOpenBlock(full, ANCHOR_CLOSE + MIN)!, /落定中/);
  assert.equal(planOpenBlock(full, ENTRY_AT), null);
  assert.match(planOpenBlock(plan(), ENTRY_AT)!, /缺少锚定收盘价/);
  assert.match(planOpenBlock(full, REBAL_CLOSE - MIN)!, /暂停新开仓/);
  assert.equal(planOpenBlock(full, WINDOW_AT), null);
  assert.match(planOpenBlock(plan({ anchor: prices('150', '144') }), WINDOW_AT)!, /缺少调仓收盘价/);
  assert.equal(planEntryBase(full, ANCHOR_CLOSE - 1), null);
  assert.equal(planEntryBase(full, REBAL_CLOSE - MIN), null);
  assert.deepEqual(planEntryBase(full, ENTRY_AT), { leverage: 3, leg1: '150', leg2: '144', source: 'index', anchoredOn: 'anchor' });
  assert.deepEqual(planEntryBase(full, REBAL_CLOSE + 40 * MIN), { leverage: 3, leg1: '159', leg2: '146.88', source: 'index', anchoredOn: 'rebalance' });

  const koru = { ...buildSeedEvents(1_000_000).find(e => e.id === KORU)!, rebalancePlan: full };
  assert.match(openBlockReason(koru, ANCHOR_CLOSE - 1)!, /尚未到锚定收盘/);
  assert.equal(openBlockReason(koru, ENTRY_AT), null);
});

test('目标数量、调仓差额取整、反向倍数、交叉校验与归零保护', () => {
  const base = { leverage: 3, leg1: '150', leg2: '144' };
  assert.equal(Number(hedgeTargetQty('2', base)), 6.25);
  assert.equal(Number(hedgeTargetQty('2', { ...base, leverage: -3 })), 6.25);
  assert.throws(() => hedgeTargetQty('2', { ...base, leverage: 0 }), hasCode('invalid_plan'));
  assert.throws(() => hedgeTargetQty('2', { ...base, leg2: '0' }), hasCode('invalid_plan'));

  // 新目标 = 旧目标 ×（1 + L·r）÷（1 + r）。
  const up = rebalancedTargetQty('6.25', 3, '144', '146.88');
  assert.ok(Math.abs(Number(up) - 6.25 * 1.06 / 1.02) < 1e-9, up);
  const down = rebalancedTargetQty('6.25', 3, '144', '141.12');
  assert.ok(Math.abs(Number(down) - 6.25 * 0.94 / 0.98) < 1e-9, down);
  const inverse = rebalancedTargetQty('6.25', -3, '144', '146.88');
  assert.ok(Math.abs(Number(inverse) - 6.25 * 0.94 / 1.02) < 1e-9, inverse);
  assert.equal(rebalancedTargetQty('6.25', 3, '144', '96'), '0');
  assert.equal(rebalancedTargetQty('6.25', 3, '144', '90'), '0');

  // 差额按步长向零取整：加仓不多买，减仓不多卖。
  const inc = planDelta('6.25', up, '0.01');
  assert.deepEqual([inc.direction, Number(inc.quantity), Number(inc.signed)], ['increase', 0.24, 0.24]);
  const dec = planDelta('6.25', down, '0.01');
  assert.deepEqual([dec.direction, Number(dec.quantity), Number(dec.signed)], ['decrease', 0.25, -0.25]);
  assert.equal(Number(planDelta('6.25', '6.2599', '0.01').quantity), 0);
  const tiny = planDelta('6.25', '6.2401', '0.01');
  assert.deepEqual([tiny.direction, Number(tiny.quantity), tiny.signed], ['decrease', 0, '0']);
  assert.equal(Number(planDelta('6.25', up, '0.1').quantity), 0.2);

  const ok = planCrossCheck(3, { leg1: '150', leg2: '144' }, { leg1: '159', leg2: '146.88' });
  assert.ok(Math.abs(ok.factor - 1.06) < 1e-9 && Math.abs(ok.leg2ChangeBp - 200) < 1e-6 && Math.abs(ok.deviationBp) < 1e-6);
  assert.deepEqual([ok.exceeded, ok.nearZero], [false, false]);
  // 159 × 1.015 = 161.385：刚过 150 bp 上限。
  assert.equal(planCrossCheck(3, { leg1: '150', leg2: '144' }, { leg1: '161.3', leg2: '146.88' }).exceeded, false);
  assert.equal(planCrossCheck(3, { leg1: '150', leg2: '144' }, { leg1: '161.5', leg2: '146.88' }).exceeded, true);
  assert.equal(planCrossCheck(3, { leg1: '150', leg2: '144' }, { leg1: '156.5', leg2: '146.88' }).exceeded, true);
  // 1 + L·r ≤ 0.05 一律拒绝：0.05 本身算在内。
  assert.equal(planCrossCheck(3, { leg1: '150', leg2: '144' }, { leg1: '7.5', leg2: '98.4' }).nearZero, true);
  assert.equal(planCrossCheck(3, { leg1: '150', leg2: '144' }, { leg1: '7.6', leg2: '98.45' }).nearZero, false);
  assert.equal(planCrossCheck(3, { leg1: '150', leg2: '144' }, { leg1: '1', leg2: '90' }).nearZero, true);
  assert.equal(planCrossCheck(-3, { leg1: '150', leg2: '144' }, { leg1: '6', leg2: '190.08' }).nearZero, true);
  assert.equal(planCrossCheck(-3, { leg1: '150', leg2: '144' }, { leg1: '141', leg2: '146.88' }).exceeded, false);

  // 下限 = max(最小下单额, 对冲腿名义 × 0.2%)。
  assert.deepEqual(planBelowFloor({ quantity: '0.24', price: 147, currentQty: '6.25', minNotional: 5, minQty: '0.01' }),
    { below: false, floorUsd: 5, notionalUsd: 0.24 * 147 });
  assert.equal(planBelowFloor({ quantity: '0.01', price: 147, currentQty: '6.25', minNotional: 5, minQty: '0.01' }).below, true);
  assert.equal(planBelowFloor({ quantity: '0', price: 147, currentQty: '6.25', minNotional: 5, minQty: '0.01' }).below, true);
  const large = planBelowFloor({ quantity: '1', price: 147, currentQty: '1000', minNotional: 5, minQty: '0.01' });
  assert.deepEqual([large.below, large.floorUsd], [true, 294]);
  assert.equal(planBelowFloor({ quantity: '2.5', price: 147, currentQty: '1000', minNotional: 5, minQty: '0.01' }).below, false);
  assert.equal(planBelowFloor({ quantity: '0.05', price: 147, currentQty: '6.25', minNotional: 5, minQty: '0.1' }).below, true);

  assert.ok(Math.abs(planTheoPrice(base, 145)! - 153.125) < 1e-9);
  assert.equal(planTheoPrice(base, 90), null);
  assert.equal(Number(normalizePlanPrice(' 150.50 ', '价格')), 150.5);
  for (const bad of ['0', '-1', 'abc', '1.123456789', '12345678', '', 150]) {
    assert.throws(() => normalizePlanPrice(bad, '价格'), hasCode('invalid_plan_price'), String(bad));
  }
});

const OIL_BINDING: AccountBinding = {
  venue: 'binance', environment: 'mainnet', accountId: 'oil-bn-1', accountMode: 'standard', credentialVersion: 1,
};

function fakeHlClient(): HlXyzClient {
  return {
    async info(body) { return body.type === 'userRole' ? { role: 'user' } : {}; },
    async placeIocOrder(params) {
      return { outcome: 'filled', filledQty: String(params.size), avgPrice: String(params.price), remoteOrderId: 'hl-1', error: null };
    },
    async reconcileOrder(params) {
      return { outcome: 'filled', filledQty: params.requestedQty, avgPrice: '48', remoteOrderId: 'hl-1', error: null };
    },
    async cancelByCloid() { return true; },
    async readClearinghouse() { return { accountValueUsd: 5000, withdrawableUsd: 4000, positions: [] }; },
  };
}

type Ioc = Parameters<ExDivBinanceAdapter['placeIoc']>[0];
type Outcome = { job: ExDivJob; position: ExDivPosition };

function planHarness(t: TestContext, mode: 'live' | 'shadow' = 'live') {
  const dataDir = mkdtempSync(join(tmpdir(), 'tp-exdiv-plan-'));
  let clock = ENTRY_AT;
  const now = () => clock;
  let store = openExDivStore(dataDir, now);
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });

  const mids: Record<string, number> = { KORUUSDT: 150, EWYUSDT: 145 };
  const closes = new Map<string, string>();
  const quotes = new Map<string, ExDivEventQuote>();
  const funding = new Map<string, ExDivFundingHistory>();
  const legQuote = (venue: ExDivLegQuote['venue'], symbol: string): ExDivLegQuote => {
    const mid = mids[symbol] ?? 25;
    return {
      venue, symbol, bid: mid * 0.9998, ask: mid * 1.0002, mid, markPrice: mid, indexPrice: mid,
      fundingRate: 0, fundingIntervalHours: venue === 'binance' ? 8 : 1, nextFundingTimeMs: null,
      volume24hUsd: 80_000_000, openInterestUsd: 10_000_000,
      bids: [{ price: mid * 0.9998, size: 100_000 / mid }], asks: [{ price: mid * 1.0002, size: 100_000 / mid }],
      stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5,
      szDecimals: venue === 'hyperliquid-xyz' ? 2 : null, hlAssetId: venue === 'hyperliquid-xyz' ? 110_001 : null,
      receivedAt: now(),
    };
  };
  const build = (event: ExDivEvent): ExDivEventQuote => {
    const quote: ExDivEventQuote = {
      eventId: event.id, leg1: legQuote(event.leg1.venue, event.leg1.symbol), leg2: legQuote(event.leg2.venue, event.leg2.symbol),
      fetchedAt: now(), stale: false, error: null,
    };
    quotes.set(event.id, quote);
    return quote;
  };
  const feed: ExDivMarketFeed = {
    async refreshEvents(events) {
      const out = new Map<string, ExDivEventQuote>();
      for (const event of events.filter(e => e.enabled)) out.set(event.id, build(event));
      return out;
    },
    async fetchEventQuote(event) { return build(event); },
    getCachedQuote: id => quotes.get(id) ?? null,
    async resolveHlXyzAsset() { return { assetId: 110_001, szDecimals: 2 }; },
    async resolveBinanceRule() { return { stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5 }; },
    async fetchIndexClose(symbol, closeUtcMs) {
      const value = closes.get(`${symbol}@${closeUtcMs}`);
      if (!value) throw new Error(`替身没有 ${symbol} 的指数价`);
      return value;
    },
    async refreshFundingHistory(symbol, since) {
      const history = { symbol, since, points: [], complete: true, fetchedAt: now() };
      funding.set(symbol, history);
      return history;
    },
    getCachedFundingHistory: symbol => funding.get(symbol) ?? null,
  };

  const hlClient = fakeHlClient();
  const credentials = { apiKey: 'fixture-binance-key', apiSecret: 'fixture-binance-secret' };
  const accounts = createExDivAccounts({ dataDir, oilBinanceBinding: OIL_BINDING, oilBinanceCredentials: credentials, hlClient });
  const placed: Ioc[] = [];
  const missing: LegFillOutcome = { status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '查无' };
  const filled = (p: { quantity: string; limitPrice: string | null; clientOrderId: string }, quantity = p.quantity): LegFillOutcome => ({
    status: quantity === p.quantity ? 'filled' : 'partial', filledQty: quantity, avgPrice: p.limitPrice,
    remoteOrderId: 'remote-' + p.clientOrderId, error: null,
  });
  const api = {
    fill: async (p: Ioc): Promise<LegFillOutcome> => filled(p),
    query: async (_p: Parameters<ExDivBinanceAdapter['queryOrder']>[0]): Promise<LegFillOutcome> => missing,
  };
  const binanceAdapter: ExDivBinanceAdapter = {
    async placeIoc(p) { placed.push(p); return await api.fill(p); },
    queryOrder: p => api.query(p),
  };
  const checks = { conflicts: [] as string[] };
  const alerts: { category: string; text: string }[] = [];
  const start = () => createExDivEngine({
    store, feed, accounts, hlClient, now, binanceAdapter,
    externalOilConflicts: () => checks.conflicts,
    async remoteOilConflicts() { return []; },
    notify: (category, text) => alerts.push({ category, text }),
  });
  let engine = start();
  engine.saveSettings({ expectedRevision: 1, settings: { mode } }, 'mode', 's1');

  let seq = 0;
  const setCloses = (which: 'anchor' | 'rebalance', koru: string, ewy: string) => {
    const at = which === 'anchor' ? ANCHOR_CLOSE : REBAL_CLOSE;
    closes.set(`KORUUSDT@${at}`, koru);
    closes.set(`EWYUSDT@${at}`, ewy);
  };
  /** 一轮调度：刷新行情，再评估调仓计划（采价、判定、自动调仓）。 */
  const tick = async () => {
    await engine.refreshQuotes(signal);
    await engine.evaluateRebalancePlans(signal);
  };
  return {
    get engine() { return engine; }, get store() { return store; },
    placed, api, missing, filled, checks, alerts, mids, setCloses, tick,
    setClock(ms: number) { clock = ms; },
    restart() { store.close(); store = openExDivStore(dataDir, now); engine = start(); },
    plan: () => store.getEvent(KORU)!.rebalancePlan!,
    view: () => engine.stateView().plans.find(p => p.eventId === KORU)!,
    faults: (pattern: RegExp) => alerts.filter(a => a.category === 'exdiv-arb-fault' && pattern.test(a.text)).length,
    notes: (pattern: RegExp) => alerts.filter(a => a.category === 'exdiv-arb-progress' && pattern.test(a.text)).length,
    /** 建仓期采到锚定价 150 / 144。 */
    async anchor() {
      setCloses('anchor', '150.00', '144.00');
      await tick();
    },
    async open(notionalLeg1Usd = 300) {
      const preview = await engine.previewOpen({ eventId: KORU, notionalLeg1Usd, mode }, signal);
      const requestId = 'open-' + ++seq;
      const res = await engine.executeOpen({ requestId, previewId: preview.previewId, confirmEstimatedDividend: true }, requestId, 's1', signal);
      return (res as Outcome).position;
    },
    /** 进入调仓窗口，调仓收盘价与盘中价一并就位。 */
    async toWindow(koru: string, ewy: string) {
      clock = WINDOW_AT;
      setCloses('rebalance', koru, ewy);
      mids.KORUUSDT = Number(koru);
      mids.EWYUSDT = Number(ewy);
      await tick();
    },
    previewRebalance: (positionId: string) => engine.previewRebalance({ positionId }, signal) as Promise<ExDivRebalancePreview>,
    async executeRebalance(previewId: string, requestId = 'reb-' + ++seq, extra: Record<string, unknown> = {}) {
      return await engine.executeRebalance({ requestId, previewId, ...extra }, requestId, 's1', signal) as Outcome;
    },
    async rebalance(positionId: string) {
      const preview = await engine.previewRebalance({ positionId }, signal) as ExDivRebalancePreview;
      const requestId = 'reb-' + ++seq;
      const res = await engine.executeRebalance({ requestId, previewId: preview.previewId }, requestId, 's1', signal) as Outcome;
      return { preview, requestId, ...res };
    },
    async untilPlaced(count: number) {
      while (placed.length < count) await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test('带计划事件只在建仓期开仓，对冲腿按锚定收盘价配比，实盘须确认金额为推算', async t => {
  const h = planHarness(t);
  const preview = (ms: number) => { h.setClock(ms); return h.engine.previewOpen({ eventId: KORU, notionalLeg1Usd: 300, mode: 'live' }, signal); };
  await assert.rejects(preview(ANCHOR_CLOSE - 60 * MIN), /尚未到锚定收盘/);
  await assert.rejects(preview(ANCHOR_CLOSE + MIN), /落定中/);
  // 建仓期但指数价读不到：拒绝开仓并只告警一次，不用估算价下单。
  h.setClock(ENTRY_AT);
  await h.tick();
  await h.tick();
  assert.equal(h.plan().anchor, undefined);
  assert.equal(h.faults(/价格采集失败/), 1);
  await assert.rejects(preview(ENTRY_AT), /缺少锚定收盘价/);

  await h.anchor();
  assert.deepEqual([Number(h.plan().anchor!.leg1), Number(h.plan().anchor!.leg2), h.plan().anchor!.source], [150, 144, 'index']);
  assert.equal(h.notes(/锚定收盘价已采集/), 1);

  const prv = await preview(ENTRY_AT);
  assert.equal(prv.requiresEstimatedConfirm, true);
  assert.match(prv.estimatedDividendWarning ?? '', /推算/);
  assert.equal(prv.requiresUnverifiedConfirm, false);
  assert.deepEqual([prv.hedgeBase?.anchoredOn, prv.hedgeBase?.leverage], ['anchor', 3]);
  // 现价 EWY 145：按现价 3 倍配比是 6.20，按锚定价配比是 3 × 2 × 150 ÷ 144 = 6.25。
  assert.deepEqual([Number(prv.leg1.quantity), Number(prv.leg2.quantity)], [2, 6.25]);
  await assert.rejects(
    h.engine.executeOpen({ requestId: 'no-confirm', previewId: prv.previewId }, 'no-confirm', 's1', signal),
    hasCode('estimated_dividend_confirm_required'),
  );
  assert.equal(h.placed.length, 0);

  const pos = await h.open();
  assert.deepEqual(h.placed.map(p => [p.symbol, p.side, Number(p.quantity), p.reduceOnly]),
    [['KORUUSDT', 'short', 2, false], ['EWYUSDT', 'long', 6.25, false]]);
  assert.deepEqual([Number(pos.leg1Qty), Number(pos.leg2Qty), pos.status], [2, 6.25, 'open']);
  const hp = pos.hedgePlan!;
  assert.deepEqual([hp.status, hp.anchoredOn, hp.leverage, Number(hp.leg1), Number(hp.leg2), Number(hp.targetQty), hp.jobs, hp.autoAttempts],
    ['pending', 'anchor', 3, 150, 144, 6.25, 0, 0]);

  // 调仓价落定前不能调仓；冻结期不接受新开仓。
  await assert.rejects(h.previewRebalance(pos.id), hasCode('rebalance_not_ready'));
  await assert.rejects(preview(REBAL_CLOSE - 5 * MIN), /暂停新开仓/);
  await assert.rejects(preview(REBAL_CLOSE + MIN), /暂停新开仓/);
});

test('调仓加仓：只发对冲腿一条 IOC，加权更新均价，同请求重放不重发，完成后不再接受调仓', async t => {
  const h = planHarness(t);
  await h.anchor();
  const opened = await h.open();
  await h.toWindow('159.00', '146.88');
  assert.deepEqual([Number(h.plan().rebalance!.leg1), Number(h.plan().rebalance!.leg2)], [159, 146.88]);
  assert.equal(h.notes(/调仓收盘价已采集/), 1);
  assert.equal(h.placed.length, 2, '未开启自动调仓时调度轮不发单');

  const preview = await h.previewRebalance(opened.id);
  assert.deepEqual(
    [preview.leg.symbol, preview.leg.side, Number(preview.leg.quantity), preview.leg.reduceOnly, Number(preview.deltaQty)],
    ['EWYUSDT', 'long', 0.24, false, 0.24],
  );
  assert.deepEqual([Number(preview.currentQty), Number(preview.oldTargetQty)], [6.25, 6.25]);
  assert.ok(Math.abs(Number(preview.newTargetQty) - 6.25 * 1.06 / 1.02) < 1e-9);
  assert.deepEqual([preview.requiresCrossCheckConfirm, preview.floorUsd], [false, 5]);
  assert.ok(Math.abs(preview.factor - 1.06) < 1e-9 && Math.abs(preview.crossCheckBp) < 0.01);

  const body = { requestId: 'reb-a', previewId: preview.previewId };
  const { job, position } = await h.engine.executeRebalance(body, 'reb-a', 's1', signal) as Outcome;
  assert.deepEqual([job.action, job.status, job.source, job.legs.length, job.legs[0]!.legIndex, job.positionId],
    ['rebalance', 'completed', 'manual', 1, 2, opened.id]);
  assert.deepEqual(job.rebalance && [Number(job.rebalance.startLeg2Qty), job.rebalance.direction], [6.25, 'increase']);
  assert.equal(h.placed.length, 3);
  const order = h.placed[2]!;
  assert.deepEqual([order.symbol, order.side, Number(order.quantity), order.reduceOnly], ['EWYUSDT', 'long', 0.24, false]);
  assert.deepEqual([Number(position.leg1Qty), Number(position.leg2Qty), position.status], [2, 6.49, 'open']);
  const expectedEntry = (6.25 * opened.leg2EntryPrice + 0.24 * Number(order.limitPrice)) / 6.49;
  assert.ok(Math.abs(position.leg2EntryPrice - expectedEntry) < 1e-9);
  assert.deepEqual([position.hedgePlan!.status, position.hedgePlan!.jobs, Number(position.hedgePlan!.rebalance!.leg2)], ['done', 1, 146.88]);
  assert.equal(h.notes(/调仓完成/), 1);

  // 同请求重放返回原结果，不再发单；回执可按操作名读到。
  const again = await h.engine.executeRebalance(body, 'reb-a', 's1', signal) as Outcome;
  assert.equal(again.job.id, job.id);
  assert.equal(h.placed.length, 3);
  await assert.rejects(h.engine.executeRebalance({ ...body, confirmCrossCheck: true }, 'reb-a', 's1', signal), hasCode('request_reused'));
  const reader = exdivArbTradeRequests(h.engine);
  assert.ok(reader.operations.includes('rebalance') && reader.operations.includes('rebalance-plan'));
  const writePaths = reader.writePaths ?? [];
  assert.ok(writePaths.includes('/api/exdiv-arb/rebalance'));
  assert.ok(writePaths.some(path => path instanceof RegExp && path.test(`/api/exdiv-arb/events/${KORU}/rebalance-plan`)));
  const receipt = await reader.read({ domain: 'exdiv-arb', operation: 'rebalance', requestId: 'reb-a' }, { subject: 's1', signal });
  assert.equal(receipt.state, 'accepted');

  await assert.rejects(h.previewRebalance(opened.id), hasCode('rebalance_done'));
  await h.tick();
  assert.equal(h.placed.length, 3);

  // 调仓窗口内新开的仓直接按调仓收盘价配比，记为无需调仓：3 × 2 × 159 ÷ 146.88 = 6.495…，取整 6.49。
  h.mids.KORUUSDT = 160;
  const late = await h.open();
  assert.deepEqual([Number(late.leg1Qty), Number(late.leg2Qty), late.hedgePlan!.status, late.hedgePlan!.anchoredOn], [1.87, 6.07, 'not_needed', 'rebalance']);
  await assert.rejects(h.previewRebalance(late.id), hasCode('rebalance_not_needed'));
});

test('调仓减仓走 reduceOnly，已实现盈亏累计到持仓并在整仓平完时并入结算（模拟盘不发单）', async t => {
  const h = planHarness(t, 'shadow');
  await h.anchor();
  const opened = await h.open();
  assert.equal(opened.mode, 'shadow');
  await h.toWindow('141.00', '141.12');
  const { preview, job, position } = await h.rebalance(opened.id);
  assert.deepEqual([preview.leg.side, Number(preview.leg.quantity), preview.leg.reduceOnly, Number(preview.deltaQty)], ['short', 0.25, true, -0.25]);
  assert.ok(Math.abs(Number(preview.newTargetQty) - 6.25 * 0.94 / 0.98) < 1e-9);
  assert.deepEqual([job.mode, job.status, job.legs[0]!.reduceOnly, job.legs[0]!.side], ['shadow', 'completed', true, 'short']);
  assert.deepEqual([Number(position.leg2Qty), position.hedgePlan!.status], [6, 'done']);
  assert.equal(position.leg2EntryPrice, opened.leg2EntryPrice, '减仓保留开仓均价');
  const realized = Math.round((preview.leg.referencePrice - opened.leg2EntryPrice) * 0.25 * 100) / 100;
  assert.ok(realized < 0);
  assert.equal(position.rebalanceRealizedUsd, realized);
  assert.equal(h.placed.length, 0);

  const closePreview = await h.engine.previewClose({ positionId: opened.id }, signal);
  assert.deepEqual([Number(closePreview.leg1.quantity), Number(closePreview.leg2.quantity)], [2, 6]);
  const closed = (await h.engine.executeClose({ requestId: 'close-1', previewId: closePreview.previewId }, 'close-1', 's1', signal) as Outcome).position;
  assert.equal(closed.status, 'closed');
  const trading = (opened.leg1EntryPrice - closed.leg1ClosePrice!) * 2 + (closed.leg2ClosePrice! - opened.leg2EntryPrice) * 6;
  assert.ok(Math.abs(closed.realizedPnlUsd! - (trading + realized)) < 0.011, `${closed.realizedPnlUsd} vs ${trading + realized}`);
});

test('偏差低于下限不下单，调度轮记为完成并提示无需调仓', async t => {
  const h = planHarness(t);
  await h.anchor();
  const opened = await h.open();
  await h.toWindow('150.44', '144.14');
  const pos = h.store.getPosition(opened.id)!;
  assert.deepEqual([pos.hedgePlan!.status, Number(pos.leg2Qty), pos.hedgePlan!.jobs], ['done', 6.25, 0]);
  assert.match(pos.hedgePlan!.doneNote ?? '', /偏差低于下限/);
  assert.equal(h.notes(/无需调仓/), 1);
  assert.equal(h.placed.length, 2);
  await assert.rejects(h.previewRebalance(opened.id), hasCode('rebalance_done'));

  // 人工改写调仓价后，尚未执行过调仓的持仓按新价重新判定。
  h.engine.saveRebalancePlan(KORU, { rebalance: { leg1: '159', leg2: '146.88' } }, 'fix-price', 's1');
  assert.equal(h.store.getPosition(opened.id)!.hedgePlan!.status, 'pending');
  assert.equal(Number((await h.previewRebalance(opened.id)).leg.quantity), 0.24);
});

test('部分成交按实际成交入账并保持待调仓，余量可再次预览执行', async t => {
  const h = planHarness(t);
  await h.anchor();
  const opened = await h.open();
  await h.toWindow('159.00', '146.88');
  h.api.fill = async p => h.filled(p, '0.1');
  const first = await h.rebalance(opened.id);
  assert.deepEqual([first.job.status, first.job.legs[0]!.status, Number(first.position.leg2Qty), first.position.hedgePlan!.status],
    ['completed', 'partial', 6.35, 'pending']);
  assert.match(first.job.message ?? '', /部分成交/);
  h.api.fill = async p => h.filled(p);
  const second = await h.rebalance(opened.id);
  assert.equal(Number(second.preview.leg.quantity), 0.14);
  assert.deepEqual([Number(second.position.leg2Qty), second.position.hedgePlan!.status, second.position.hedgePlan!.jobs], [6.49, 'done', 2]);
  assert.equal(h.placed.length, 4);

  // 零成交：持仓数量不变，任务记失败，可重新预览。
  const other = planHarness(t);
  await other.anchor();
  const pos = await other.open();
  await other.toWindow('159.00', '146.88');
  other.api.fill = async () => ({ status: 'canceled', filledQty: '0', avgPrice: null, remoteOrderId: 'r-0', error: 'IOC 未成交' });
  const failed = await other.rebalance(pos.id);
  assert.deepEqual([failed.job.status, Number(failed.position.leg2Qty), failed.position.status, failed.position.hedgePlan!.status],
    ['failed', 6.25, 'open', 'pending']);
  assert.equal(other.faults(/调仓失败/), 1);
  assert.equal(Number((await other.previewRebalance(pos.id)).leg.quantity), 0.24);
});

test('调仓结果未知不重发，持仓转待核对并拦住平仓，核单后按实际成交入账', async t => {
  const h = planHarness(t);
  await h.anchor();
  const opened = await h.open();
  await h.toWindow('159.00', '146.88');
  const closePreview = await h.engine.previewClose({ positionId: opened.id }, signal);
  h.api.fill = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '请求超时' });
  let queries = 0;
  h.api.query = async () => { queries++; return h.missing; };
  const { job, position, requestId, preview } = await h.rebalance(opened.id);
  assert.deepEqual([job.status, position.status, Number(position.leg2Qty), queries], ['attention', 'attention', 6.25, 1]);
  assert.match(position.attentionReason ?? '', /核清前不能平仓/);
  assert.equal(h.faults(/调仓结果未知/), 1);
  assert.equal(h.placed.length, 3);

  // 重放、再次预览、平仓都不会再发单。
  await h.executeRebalance(preview.previewId, requestId);
  await assert.rejects(h.previewRebalance(opened.id), hasCode('position_not_open'));
  await assert.rejects(h.engine.executeClose({ requestId: 'close-1', previewId: closePreview.previewId }, 'close-1', 's1', signal));
  await h.tick();
  assert.equal(h.placed.length, 3);

  // 仍查无：继续待核对；查到成交后按原订单号入账。
  const still = await h.engine.reconcilePosition(opened.id, 'rec-1', 's1', signal);
  assert.equal(still.status, 'attention');
  h.api.query = async p => ({ status: 'filled', filledQty: p.quantity, avgPrice: '147.1', remoteOrderId: 'remote-late', error: null });
  const cleared = await h.engine.reconcilePosition(opened.id, 'rec-2', 's1', signal);
  assert.deepEqual([cleared.status, Number(cleared.leg2Qty), cleared.attentionReason], ['open', 6.49, null]);
  assert.equal(h.store.getJob(job.id)!.status, 'completed');
  assert.equal(h.placed.length, 3);
  // 核清后余量低于下限，下一轮调度记为完成。
  await h.tick();
  assert.equal(h.store.getPosition(opened.id)!.hedgePlan!.status, 'done');
});

test('调仓途中重启：在途任务转待核对，已发出的按查单入账，未发出的按零成交核清', async t => {
  for (const sent of [true, false]) {
    const h = planHarness(t);
    await h.anchor();
    const opened = await h.open();
    await h.toWindow('159.00', '146.88');
    const id = `exj-crash-${sent ? 'sent' : 'unsent'}`;
    h.store.upsertJob({
      id, requestId: `req-${id}`, eventId: KORU, positionId: opened.id, action: 'rebalance', mode: 'live', source: 'manual',
      status: 'running', notionalLeg1Usd: opened.notionalLeg1Usd, message: null, createdAt: WINDOW_AT, updatedAt: WINDOW_AT, legs: [],
      rebalance: { startLeg2Qty: '6.25', direction: 'increase', newTargetQty: '6.495098039215686274' },
    });
    h.store.upsertJobLeg({
      id: `${id}-2`, jobId: id, legIndex: 2, venue: 'binance', symbol: 'EWYUSDT', side: 'long', reduceOnly: false,
      clientOrderId: `xd-${id}`, remoteOrderId: null, requestedQty: '0.24', filledQty: '0', limitPrice: '147.5', avgPrice: null,
      feeUsd: null, status: sent ? 'submitted' : 'pending', error: null, updatedAt: WINDOW_AT,
    });
    h.restart();
    const stuck = h.store.getPosition(opened.id)!;
    assert.deepEqual([stuck.status, Number(stuck.leg2Qty), h.store.getJob(id)!.status], ['attention', 6.25, 'attention']);
    assert.match(stuck.attentionReason ?? '', /调仓任务中断/);
    assert.equal(h.faults(/重启恢复/), 1);
    await assert.rejects(h.previewRebalance(opened.id), hasCode('position_not_open'));

    if (sent) h.api.query = async p => ({ status: 'filled', filledQty: p.quantity, avgPrice: '147.2', remoteOrderId: 'remote-x', error: null });
    const cleared = await h.engine.reconcilePosition(opened.id, 'rec-1', 's1', signal);
    assert.deepEqual([cleared.status, Number(cleared.leg2Qty)], ['open', sent ? 6.49 : 6.25]);
    const job = h.store.getJob(id)!;
    assert.equal(job.status, sent ? 'completed' : 'failed');
    if (!sent) assert.match(job.message ?? '', /发出前中断/);
    assert.equal(h.placed.length, 2, '恢复与核单都不发单');
    assert.equal(Number(cleared.leg1Qty), 2);
  }
});

test('旧预览、在途任务与同账户外部占用都会拦住调仓，且不落任务、不发单', async t => {
  const h = planHarness(t);
  await h.anchor();
  const opened = await h.open();
  await h.toWindow('159.00', '146.88');

  // 同账户其他模块占用对冲合约。
  const blocked = await h.previewRebalance(opened.id);
  h.checks.conflicts = ['EWYUSDT 被原生跨所占用'];
  await assert.rejects(h.executeRebalance(blocked.previewId), hasCode('l205_conflict'));
  h.checks.conflicts = [];
  assert.equal(h.placed.length, 2);
  assert.equal(h.store.listInFlightJobs().length, 0);
  assert.equal(h.store.getPosition(opened.id)!.hedgePlan!.jobs, 0);

  // 调仓在途时平仓被拦住；持仓版本变了，旧的调仓预览也作废。
  const stale = await h.previewRebalance(opened.id);
  const closePreview = await h.engine.previewClose({ positionId: opened.id }, signal);
  const live = await h.previewRebalance(opened.id);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  h.api.fill = async p => { await gate; return h.filled(p, '0.1'); };
  const running = h.executeRebalance(live.previewId);
  await h.untilPlaced(3);
  await assert.rejects(
    h.engine.executeClose({ requestId: 'close-1', previewId: closePreview.previewId }, 'close-1', 's1', signal),
    hasCode('position_changed', 'event_busy'),
  );
  await assert.rejects(h.executeRebalance(stale.previewId), hasCode('position_changed', 'event_busy'));
  await assert.rejects(h.engine.previewClose({ positionId: opened.id }, signal).then(
    p => h.engine.executeClose({ requestId: 'close-2', previewId: p.previewId }, 'close-2', 's1', signal)), hasCode('event_busy'));
  release();
  const done = await running;
  assert.deepEqual([done.job.status, Number(done.position.leg2Qty)], ['completed', 6.35]);
  assert.equal(h.placed.length, 3);

  // 平仓在途时调仓被拦住。
  const next = await h.previewRebalance(opened.id);
  const closing = await h.engine.previewClose({ positionId: opened.id }, signal);
  let releaseClose!: () => void;
  const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
  h.api.fill = async p => { await closeGate; return h.filled(p); };
  const closeRun = h.engine.executeClose({ requestId: 'close-3', previewId: closing.previewId }, 'close-3', 's1', signal) as Promise<Outcome>;
  await h.untilPlaced(4);
  await assert.rejects(h.executeRebalance(next.previewId), hasCode('position_not_open', 'position_changed', 'event_busy'));
  releaseClose();
  assert.equal((await closeRun).position.status, 'closed');
  assert.equal(h.placed.filter(p => !p.reduceOnly).length, 3, '除两条开仓与一条加仓外没有别的非只减仓委托');
});

test('交叉校验超限须额外确认，过期预览与归零保护一律拒绝', async t => {
  const h = planHarness(t);
  await h.anchor();
  const opened = await h.open();
  // KORU 实际 +10%，理论 +6%：偏差约 377 bp。
  await h.toWindow('165.00', '146.88');
  assert.equal(h.view().crossCheck?.exceeded, true);
  const first = await h.previewRebalance(opened.id);
  assert.equal(first.requiresCrossCheckConfirm, true);
  assert.ok(first.crossCheckBp > 150);
  await assert.rejects(h.executeRebalance(first.previewId, 'cross-1'), hasCode('cross_check_confirm_required'));
  assert.equal(h.placed.length, 2);
  const expired = await h.previewRebalance(opened.id);
  h.setClock(WINDOW_AT + 60_000);
  await assert.rejects(h.executeRebalance(expired.previewId, 'cross-2', { confirmCrossCheck: true }), hasCode('preview_expired'));
  const second = await h.previewRebalance(opened.id);
  const ok = await h.executeRebalance(second.previewId, 'cross-3', { confirmCrossCheck: true });
  assert.deepEqual([ok.job.status, Number(ok.position.leg2Qty)], ['completed', 6.49]);
  h.engine.evaluateOpportunityAlerts();
  assert.equal(h.faults(/交叉校验超限/), 0, '已完成调仓后不再提示');

  const zero = planHarness(t);
  await zero.anchor();
  const pos = await zero.open();
  await zero.toWindow('6.00', '97.92');
  assert.equal(zero.view().crossCheck?.nearZero, true);
  await assert.rejects(zero.previewRebalance(pos.id), hasCode('plan_near_zero'));
  zero.engine.evaluateOpportunityAlerts();
  zero.engine.evaluateOpportunityAlerts();
  assert.equal(zero.faults(/调仓已拒绝/), 1);
  assert.equal(zero.placed.length, 2);
});

test('自动调仓默认关闭；开启后窗口内只执行一次，连续失败 3 次停止并告警，窗口外与校验超限不执行', async t => {
  const once = planHarness(t);
  await once.anchor();
  const opened = await once.open();
  const saved = once.engine.saveRebalancePlan(KORU, { autoRebalance: true }, 'auto-on', 's1');
  assert.equal(saved.rebalancePlan!.autoRebalance, true);
  await once.toWindow('159.00', '146.88');
  const pos = once.store.getPosition(opened.id)!;
  assert.deepEqual([Number(pos.leg2Qty), pos.hedgePlan!.status, pos.hedgePlan!.autoAttempts], [6.49, 'done', 1]);
  assert.equal(once.placed.length, 3);
  const auto = once.store.listJobs(10).find(j => j.action === 'rebalance')!;
  assert.deepEqual([auto.source, auto.status], ['auto', 'completed']);
  await once.tick();
  await once.tick();
  assert.equal(once.placed.length, 3);

  const failing = planHarness(t);
  await failing.anchor();
  const stuck = await failing.open();
  failing.engine.saveRebalancePlan(KORU, { autoRebalance: true }, 'auto-on', 's1');
  failing.api.fill = async () => ({ status: 'rejected', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '保证金不足' });
  await failing.toWindow('159.00', '146.88');
  for (let i = 0; i < 4; i++) await failing.tick();
  const after = failing.store.getPosition(stuck.id)!;
  assert.deepEqual([Number(after.leg2Qty), after.status, after.hedgePlan!.status, after.hedgePlan!.autoAttempts], [6.25, 'open', 'pending', 3]);
  assert.equal(failing.placed.length, 5);
  assert.equal(failing.faults(/自动调仓已停止/), 1);
  // 手动入口仍可用。
  failing.api.fill = async p => failing.filled(p);
  assert.equal((await failing.rebalance(stuck.id)).position.hedgePlan!.status, 'done');

  // 结果未知不重试。
  const unknown = planHarness(t);
  await unknown.anchor();
  const lost = await unknown.open();
  unknown.engine.saveRebalancePlan(KORU, { autoRebalance: true }, 'auto-on', 's1');
  unknown.api.fill = async () => ({ status: 'uncertain', filledQty: '0', avgPrice: null, remoteOrderId: null, error: '请求超时' });
  await unknown.toWindow('159.00', '146.88');
  await unknown.tick();
  await unknown.tick();
  assert.deepEqual([unknown.placed.length, unknown.store.getPosition(lost.id)!.status], [3, 'attention']);

  // 交叉校验超限：自动不执行。窗口过后仍未完成：只提醒，手动入口保留。
  const late = planHarness(t);
  await late.anchor();
  const waiting = await late.open();
  late.engine.saveRebalancePlan(KORU, { autoRebalance: true }, 'auto-on', 's1');
  await late.toWindow('165.00', '146.88');
  await late.tick();
  assert.equal(late.placed.length, 2);
  late.engine.evaluateOpportunityAlerts();
  late.engine.evaluateOpportunityAlerts();
  assert.equal(late.faults(/交叉校验超限/), 1);
  late.engine.saveRebalancePlan(KORU, { rebalance: { leg1: '159', leg2: '146.88' } }, 'fix', 's1');
  late.setClock(REBAL_CLOSE + 31 * MIN);
  await late.tick();
  assert.equal(late.placed.length, 2, '自动窗口已过');
  assert.equal(late.view().phase, 'post');
  late.engine.evaluateOpportunityAlerts();
  late.engine.evaluateOpportunityAlerts();
  assert.equal(late.faults(/调仓窗口内未完成/), 1);
  assert.equal((await late.rebalance(waiting.id)).position.hedgePlan!.status, 'done');
});

test('人工录入收盘价：收盘前拒绝、格式校验、同请求重放；持仓抄录的价格不随事件改动', async t => {
  const h = planHarness(t);
  h.setClock(ANCHOR_CLOSE - MIN);
  assert.throws(() => h.engine.saveRebalancePlan(KORU, { anchor: { leg1: '150', leg2: '144' } }, 'early', 's1'), hasCode('plan_price_early'));
  h.setClock(ENTRY_AT);
  assert.throws(() => h.engine.saveRebalancePlan(KORU, { rebalance: { leg1: '159', leg2: '146.88' } }, 'early-2', 's1'), hasCode('plan_price_early'));
  assert.throws(() => h.engine.saveRebalancePlan(KORU, { anchor: { leg1: '0', leg2: '144' } }, 'bad-1', 's1'), hasCode('invalid_plan_price'));
  assert.throws(() => h.engine.saveRebalancePlan(KORU, { anchor: { leg1: 150, leg2: '144' } }, 'bad-2', 's1'), hasCode('invalid_plan_price'));
  assert.throws(() => h.engine.saveRebalancePlan(KORU, { autoRebalance: 'yes' }, 'bad-3', 's1'), hasCode('invalid_plan'));
  assert.throws(() => h.engine.saveRebalancePlan(KORU, {}, 'bad-4', 's1'), hasCode('invalid_plan'));
  assert.throws(() => h.engine.saveRebalancePlan(KORU, { leverage: 2 }, 'bad-5', 's1'));
  assert.throws(() => h.engine.saveRebalancePlan('seed-b-soxs-soxl-2026-12-29', { autoRebalance: true }, 'bad-6', 's1'), hasCode('no_rebalance_plan'));

  const terms = autoEntryTerms(h.store.getEvent(KORU)!);
  const saved = h.engine.saveRebalancePlan(KORU, { anchor: { leg1: '150', leg2: '144' } }, 'manual-1', 's1');
  assert.deepEqual([Number(saved.rebalancePlan!.anchor!.leg1), saved.rebalancePlan!.anchor!.source], [150, 'manual']);
  assert.equal(autoEntryTerms(saved), terms);
  const replayed = h.engine.saveRebalancePlan(KORU, { anchor: { leg1: '150', leg2: '144' } }, 'manual-1', 's1');
  assert.equal(JSON.stringify(replayed), JSON.stringify(saved));
  assert.throws(() => h.engine.saveRebalancePlan(KORU, { anchor: { leg1: '151', leg2: '144' } }, 'manual-1', 's1'), hasCode('request_reused'));
  // 人工价不会被下一轮自动采集覆盖。
  h.setCloses('anchor', '149.00', '143.00');
  await h.tick();
  assert.equal(h.plan().anchor!.source, 'manual');

  // 带计划的事件不能在页面改交易条件，金额与备注可以改。
  const event = h.store.getEvent(KORU)!;
  const input = {
    id: KORU, path: 'A', name: event.name, issuer: event.issuer, exDate: event.exDate, leg1Symbol: 'KORUUSDT',
    leg1DividendUsd: 0.2, leg2Symbol: 'EWYUSDT', leg2OpenSide: 'long', leg2DividendUsd: 0, hedgeRatio: 3, notes: '公告后改写', enabled: true,
  };
  assert.throws(() => h.engine.upsertEvent({ ...input, hedgeRatio: 2 }), hasCode('plan_event_locked'));
  assert.throws(() => h.engine.upsertEvent({ ...input, leg2Symbol: 'EWJUSDT' }), hasCode('plan_event_locked'));

  const opened = await h.open();
  h.engine.saveRebalancePlan(KORU, { anchor: { leg1: '153', leg2: '144' } }, 'manual-2', 's1');
  assert.equal(Number(h.store.getPosition(opened.id)!.hedgePlan!.leg1), 150);
  // 有持仓时改交易条件先被持仓保护拦住，只改金额不受影响。
  assert.throws(() => h.engine.upsertEvent({ ...input, hedgeRatio: 2 }), hasCode('event_has_positions'));
  const announced = h.engine.upsertEvent(input);
  assert.deepEqual([announced.leg1.dividendUsd, announced.dividendHighUsd, Number(announced.rebalancePlan!.anchor!.leg1)], [0.2, undefined, 153]);
  assert.equal((await h.engine.previewOpen({ eventId: KORU, notionalLeg1Usd: 300, mode: 'live' }, signal)).requiresEstimatedConfirm, false);

  // 调仓受理后锁定所用的调仓价，之后改事件上的价格不影响这笔持仓。
  h.setClock(WINDOW_AT);
  h.mids.KORUUSDT = 159;
  h.mids.EWYUSDT = 146.88;
  h.engine.saveRebalancePlan(KORU, { rebalance: { leg1: '159', leg2: '146.88' } }, 'manual-3', 's1');
  const done = await h.rebalance(opened.id);
  assert.deepEqual([Number(done.position.leg2Qty), done.position.hedgePlan!.rebalance!.source], [6.49, 'manual']);
  h.engine.saveRebalancePlan(KORU, { rebalance: { leg1: '170', leg2: '150' } }, 'manual-4', 's1');
  const kept = h.store.getPosition(opened.id)!.hedgePlan!;
  assert.deepEqual([kept.status, Number(kept.rebalance!.leg2)], ['done', 146.88]);
  // 清空人工价后由下一轮重新采集指数价。
  h.setCloses('rebalance', '159.00', '146.88');
  h.engine.saveRebalancePlan(KORU, { rebalance: null }, 'manual-5', 's1');
  assert.equal(h.plan().rebalance, undefined);
  await h.tick();
  assert.equal(h.plan().rebalance!.source, 'index');
});

test('自动规则：带计划事件提前量放宽到 7 天、实盘须确认推算金额，且只在建仓期自动开仓', async t => {
  const h = planHarness(t);
  await h.anchor();
  const rule = {
    eventId: KORU, enabled: true, mode: 'live', expectedEntryTerms: autoEntryTerms(h.store.getEvent(KORU)!),
    entryLeadMinutes: 10_080, sliceNotionalUsd: 300, maxTotalNotionalUsd: 300, minNetYieldBp: -500,
  };
  assert.throws(() => h.engine.saveAutoRule(rule, 'rule-1', 's1'), hasCode('estimated_dividend_confirm_required'));
  assert.throws(() => h.engine.saveAutoRule({ ...rule, entryLeadMinutes: 10_081, confirmEstimatedDividend: true }, 'rule-2', 's1'));
  const soxs = 'seed-b-soxs-soxl-2026-12-29';
  assert.throws(() => h.engine.saveAutoRule({
    eventId: soxs, enabled: false, mode: 'shadow', expectedEntryTerms: autoEntryTerms(h.store.getEvent(soxs)!), entryLeadMinutes: 4321,
  }, 'rule-3', 's1'));
  const saved = h.engine.saveAutoRule({ ...rule, confirmEstimatedDividend: true }, 'rule-4', 's1');
  assert.deepEqual([saved.entryLeadMinutes, saved.confirmEstimatedDividend], [10_080, true]);

  await h.engine.refreshQuotes(signal);
  await h.engine.evaluateAutoRules(signal);
  const state = h.store.getAutoRuleByEvent(KORU)!;
  const active = h.store.listActivePositions();
  assert.equal(active.length, 1, state.lastError ?? state.lastAction ?? '未开仓');
  assert.deepEqual([Number(active[0]!.leg1Qty), Number(active[0]!.leg2Qty), active[0]!.hedgePlan!.status], [2, 6.25, 'pending']);
  assert.equal(h.placed.length, 2);

  // 调仓收盘后的新开仓只留给手动。
  const late = planHarness(t);
  await late.anchor();
  late.engine.saveAutoRule({ ...rule, expectedEntryTerms: autoEntryTerms(late.store.getEvent(KORU)!), confirmEstimatedDividend: true }, 'rule-5', 's1');
  await late.toWindow('159.00', '146.88');
  await late.engine.evaluateAutoRules(signal);
  assert.equal(late.store.listActivePositions().length, 0);
  assert.equal(late.placed.length, 0);
});

test('状态接口给出阶段、市场指标、持仓差额、收益两档与贴水提醒（限频）', async t => {
  const h = planHarness(t);
  h.setClock(ANCHOR_CLOSE - 60 * MIN);
  await h.engine.refreshQuotes(signal);
  let view = h.view();
  assert.deepEqual([view.phase, view.settling, view.nextPhaseAt, view.anchor, view.rebalance, view.autoRebalance],
    ['pre_anchor', false, ANCHOR_CLOSE + 2 * MIN, null, null, false]);
  assert.match(view.openBlock ?? '', /尚未到锚定收盘/);
  assert.deepEqual([view.market.leg2ChangeBp, view.market.leg1TheoPrice, view.estimateBasis, view.positions.length], [null, null, 'reference', 0]);
  assert.deepEqual(view.estimates.map(row => row.label), ['保守', '高情景']);
  assert.equal(view.estimateNotionalUsd, 500);
  assert.ok(view.estimates[1]!.netUsd > view.estimates[0]!.netUsd);
  const row = h.engine.stateView().events.find(r => r.event.id === KORU)!;
  assert.ok(row.pricing.netYieldHighBp! > row.pricing.netYieldLeg1Bp);

  h.setClock(ENTRY_AT);
  await h.anchor();
  const opened = await h.open();
  // 再跑一轮调度，读到持仓期的资金费结算记录。
  await h.tick();
  view = h.view();
  assert.deepEqual([view.phase, view.openBlock, view.estimateBasis], ['entry', null, 'live']);
  // EWY 145 对锚定 144：+69.44 bp；KORU 理论价 150 ×（1 + 3 × 1/144）= 153.125，合约 150 贴水约 204 bp。
  assert.equal(view.market.leg2ChangeBp, 69.44);
  assert.ok(Math.abs(view.market.leg1TheoPrice! - 153.125) < 1e-9);
  assert.equal(view.market.leg1DiscountBp, -204.08);
  assert.equal(view.market.leg1PremiumBp, 0);
  const pos = view.positions[0]!;
  assert.deepEqual([pos.positionId, pos.hedgeStatus, Number(pos.targetQty), Number(pos.deltaQty), pos.belowFloor],
    [opened.id, 'pending', 6.25, 0, true]);
  // 若现在收盘：6.25 × 147 ÷ 145 = 6.336…，需加 0.08。
  assert.equal(Number(pos.ifCloseNowQty), 0.08);
  assert.equal(pos.fundingUsd, 0);
  assert.deepEqual(view.estimates.map(r => [r.label, r.grossUsd]), [['保守', 0.3], ['高情景', 0.82]]);
  assert.ok(view.estimates[0]!.entryDiscountUsd > 0);

  h.engine.evaluateOpportunityAlerts();
  h.engine.evaluateOpportunityAlerts();
  assert.equal(h.notes(/合约贴水/), 1);

  await h.toWindow('159.00', '146.88');
  view = h.view();
  assert.deepEqual([view.phase, view.crossCheck?.exceeded, view.crossCheck?.nearZero], ['rebalance', false, false]);
  assert.deepEqual([Number(view.positions[0]!.deltaQty), view.positions[0]!.belowFloor, view.positions[0]!.ifCloseNowQty], [0.24, false, null]);
  assert.ok(Math.abs(Number(view.positions[0]!.targetQty) - 6.25 * 1.06 / 1.02) < 1e-9);
});

test('seeded_v4 只补入 KORU 一条：不刷新已有事件，同身份不重复，删除后不复活', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tp-exdiv-seed-v4-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const soxsId = 'seed-b-soxs-soxl-2026-12-29';
  const reopen = (prepare: (store: ReturnType<typeof openExDivStore>) => void) => {
    const before = openExDivStore(dataDir, () => 1_000);
    prepare(before);
    before.close();
    const after = openExDivStore(dataDir, () => 2_000);
    t.after(() => { try { after.close(); } catch { /* 已关闭 */ } });
    return after;
  };

  // 1. 模拟 v0.285.0 的库：没有 KORU 与 seeded_v4，另有一条未编辑过但内容与当前种子不同的内置事件。
  const upgraded = reopen(store => {
    assert.ok(store.getEvent(KORU)?.rebalancePlan);
    store.deleteEvent(KORU);
    store.upsertEvent({ ...store.getEvent(soxsId)!, notes: '旧版文案' });
    store.db.prepare('DELETE FROM meta WHERE key = ?').run('seeded_v4');
  });
  const koru = upgraded.getEvent(KORU)!;
  assert.deepEqual([koru.builtin, koru.dividendHighUsd, koru.rebalancePlan?.leverage, koru.createdAt], [true, 0.41, 3, 2_000]);
  assert.equal(upgraded.getEvent(soxsId)!.notes, '旧版文案');
  const count = upgraded.listEvents().length;
  upgraded.close();

  // 2. 已有同路径、同除息日、同双腿的自定义事件：不重复插入。
  const custom = reopen(store => {
    const seed = store.getEvent(KORU)!;
    store.deleteEvent(KORU);
    const { rebalancePlan: _plan, ...rest } = seed;
    store.upsertEvent({ ...rest, id: 'custom-koru-ewy', builtin: false, name: '自定义 KORU' });
    store.db.prepare('DELETE FROM meta WHERE key = ?').run('seeded_v4');
  });
  assert.equal(custom.getEvent(KORU), null);
  assert.equal(custom.getEvent('custom-koru-ewy')!.rebalancePlan, undefined);
  assert.equal(custom.listEvents().length, count);
  custom.close();

  // 3. 标记已写入后，用户删掉的事件不会在重启时复活。
  const kept = reopen(store => { store.deleteEvent('custom-koru-ewy'); });
  assert.equal(kept.getEvent(KORU), null);
  assert.equal(kept.listEvents().length, count - 1);
  kept.close();
});
