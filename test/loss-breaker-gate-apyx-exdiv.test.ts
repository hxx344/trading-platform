// 熔断闸门在除息与 Apyx 真实执行入口的行为：新开仓不留单、不发送，首腿成交后的对冲与恢复照常。
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { AbiCoder, Wallet } from 'ethers';
import { APYX_CONTRACTS, FLASH_LOOP_CONTRACTS, KYBER_DSLO_CONTRACTS, KYBER_DSLO_DEFAULT_FEE_UNITS } from '../src/apyx/contracts.ts';
import { ApyxExecEngine } from '../src/apyx/exec-engine.ts';
import { DEFAULT_APYX_EXEC_CONFIG } from '../src/apyx/exec-types.ts';
import { computeRuntimeCodeHash, DEFAULT_FLASH_LOOP_GUARD_CONFIG, MORPHO_LOOP_POSITION_ADJUSTED_TOPIC } from '../src/apyx/flash-loop-codec.ts';
import { ApyxFlashLoopEngine } from '../src/apyx/flash-loop-engine.ts';
import type { KyberClient } from '../src/apyx/kyber-client.ts';
import {
  computeKyberOrderDigest, encodeKyberLinearGetters, encodeKyberStandardPredicate, packKyberFeeConfig, type KyberDsloOrder,
} from '../src/apyx/kyber-eip712.ts';
import { createApyxL205Coordinator } from '../src/apyx/l205-coordinator.ts';
import { ContractError } from '../src/contracts.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx } from '../src/crossex/service.ts';
import type { CatalogItem, Intent, LegSpec, Order, Venue } from '../src/crossex/types.ts';
import { createExDivAccounts } from '../src/exdiv-arb/accounts.ts';
import { autoEntryTerms, buildSeedEvents } from '../src/exdiv-arb/calendar.ts';
import { matchRoutes, requiredNavDay } from '../src/exdiv-arb/cross-pricing.ts';
import { createExDivEngine, createExDivReplay, type ExDivBinanceAdapter, type LegFillOutcome } from '../src/exdiv-arb/executor.ts';
import type { HlXyzClient } from '../src/exdiv-arb/hl-xyz-client.ts';
import type { ExDivMarketFeed } from '../src/exdiv-arb/market-feed.ts';
import { defaultExDivSettings, openExDivStore } from '../src/exdiv-arb/store.ts';
import type { ExDivEvent, ExDivEventQuote, ExDivJob, ExDivLegQuote, ExDivPosition } from '../src/exdiv-arb/types.ts';
import { eventTopic } from '../src/mev/codec.ts';
import { wireL205Arbiter } from '../src/service/l205-wiring.ts';
import type { OpenGate } from '../src/service/loss-breaker.ts';
import {
  BINANCE_BINDING, createVmVaultWorld, fillCowReport, makeFakeBinance, makeFakeRpc, TEST_ADDR, TEST_PK, ZERO_ADDR,
} from './helpers/apyx-exec-fixtures.ts';
import {
  createFlashLoopMockRpc, defaultFlashLoopMockChain, encodeTestParaswapSwapData, makeExecSnapshot, makeFakeCow,
  makeFlashLoopFakeBinance, makeFlashLoopSnapshot, padTopicAddr, tradeLog, type FakeFlashLoopBinanceState,
} from './helpers/apyx-fixtures.ts';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const OPEN = { code: 'loss_breaker_open', message: '当日亏损熔断已触发，已暂停新开仓' } as const;
const signal = new AbortController().signal;
const refusedAs = (code: string) => (error: unknown) =>
  error instanceof ContractError && error.status === 409 && error.code === code && error.message === OPEN.message;

/** Windows 不能删除仍被 SQLite 占用的目录，而 t.after 按登记顺序执行，所以统一倒序关闭后再删。 */
function workspace(t: TestContext, prefix: string) {
  const dir = makeTempDir(prefix), closers: Array<() => void> = [];
  t.after(() => { for (const close of closers.reverse()) close(); removeTempDir(dir); });
  return { dir, defer: (close: () => void) => { closers.push(close); } };
}
type Workspace = ReturnType<typeof workspace>;

/** 真实 L205 接线加可切换的闸门。refusals 记录闸门实际拒绝的次数，用来证明走到了闸门而非被别的校验先拦下。 */
function breaker({ dir, defer }: Workspace, now: () => number) {
  const gate = { block: null as ReturnType<OpenGate>, refusals: 0 };
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE accounts (account_key TEXT PRIMARY KEY, venue TEXT NOT NULL, environment TEXT NOT NULL, account_id TEXT NOT NULL);
    CREATE TABLE locks (resource TEXT PRIMARY KEY, job_id TEXT NOT NULL);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, final INTEGER NOT NULL DEFAULT 0, json TEXT NOT NULL);
    CREATE TABLE native_spread_rules (id TEXT PRIMARY KEY, json TEXT NOT NULL, ended INTEGER NOT NULL DEFAULT 0);
  `);
  const l205 = wireL205Arbiter({
    executorDb: () => db, oil: () => undefined, oilRules: () => undefined, oilBinanceBinding: () => undefined, apyx: () => undefined,
    exdivArb: () => undefined, crossEx: () => undefined, options: () => undefined, fundingbook: () => undefined,
  }, { dir, now, log() {}, openGate: () => { if (gate.block) gate.refusals++; return gate.block; } });
  defer(() => { l205.close(); db.close(); });
  return {
    gate, l205,
    trip() { gate.block = OPEN; },
    reset() { gate.block = null; gate.refusals = 0; },
    coordinator: () => createApyxL205Coordinator({
      platformConflictCheck: l205.apyxPlatformConflictCheck, platformQuotaCheck: l205.apyxPlatformQuotaCheck,
    }),
  };
}

const rows = (db: DatabaseSync, table: string): number => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

// ---- 除息：原生双腿状态机 ----

type Ioc = Parameters<ExDivBinanceAdapter['placeIoc']>[0];
const event = {
  id: 'breaker-xx', path: 'B', name: '组合', exDate: '2026-12-29',
  leg1Symbol: 'AAAUSDT', leg2Symbol: 'BBBUSDT', leg1DividendUsd: 2, hedgeRatio: 1,
};

function dividendFeed(now: () => number): ExDivMarketFeed {
  const quotes = new Map<string, ExDivEventQuote>();
  const leg = (symbol: string): ExDivLegQuote => ({
    venue: 'binance', symbol, bid: 24.995, ask: 25.005, mid: 25, markPrice: 25, fundingRate: 0, fundingIntervalHours: 8,
    nextFundingTimeMs: null, volume24hUsd: 80_000_000, openInterestUsd: 10_000_000,
    bids: [{ price: 24.995, size: 4000 }], asks: [{ price: 25.005, size: 4000 }],
    stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5, szDecimals: null, hlAssetId: null, receivedAt: now(),
  });
  const read = (e: ExDivEvent): ExDivEventQuote => {
    const quote = { eventId: e.id, leg1: leg(e.leg1.symbol), leg2: leg(e.leg2.symbol), fetchedAt: now(), stale: false, error: null };
    quotes.set(e.id, quote);
    return quote;
  };
  return {
    async refreshEvents(events) { return new Map(events.filter(e => e.enabled).map(e => [e.id, read(e)])); },
    async fetchEventQuote(e) { return read(e); },
    getCachedQuote: id => quotes.get(id) ?? null,
    async resolveHlXyzAsset() { assert.fail('不应读取 Hyperliquid'); },
    async resolveBinanceRule() { return { stepSize: '0.01', tickSize: '0.01', minQty: '0.01', minNotional: 5 }; },
  };
}

function dividendFixture(t: TestContext) {
  const ws = workspace(t, 'tp-breaker-exdiv-'), { dir } = ws;
  const now = () => Date.UTC(2026, 11, 28, 23);
  const b = breaker(ws, now);
  let store = openExDivStore(dir, now);
  ws.defer(() => { store.close(); });
  const unused = async () => assert.fail('不应访问 Hyperliquid');
  const hlClient: HlXyzClient = {
    info: unused, placeIocOrder: unused, reconcileOrder: unused, cancelByCloid: unused, readClearinghouse: unused,
  };
  const accounts = createExDivAccounts({
    dataDir: dir, hlClient, oilBinanceBinding: { ...BINANCE_BINDING, accountId: '1001' },
    oilBinanceCredentials: { apiKey: 'fixture-binance-key', apiSecret: 'fixture-binance-secret' },
  });
  const placed: Ioc[] = [];
  const filled = (p: { clientOrderId: string; quantity: string }): LegFillOutcome =>
    ({ status: 'filled', filledQty: p.quantity, avgPrice: '25', remoteOrderId: 'r-' + p.clientOrderId, error: null });
  const api = {
    fill: async (p: Ioc): Promise<LegFillOutcome> => filled(p),
    query: async (p: { clientOrderId: string; quantity: string }): Promise<LegFillOutcome> => filled(p),
  };
  const start = () => createExDivReplay({
    store, accounts, hlClient, now, feed: dividendFeed(now), checkL205Quota: b.l205.exdivQuotaCheck,
    externalOilConflicts: b.l205.exdivExternalOilConflicts, remoteOilConflicts: async () => [],
    binanceAdapter: { async placeIoc(p) { placed.push(p); return api.fill(p); }, queryOrder: p => api.query(p) },
  });
  let engine = start();
  engine.saveSettings({ expectedRevision: 1, settings: { mode: 'live' } }, 'live', 's1');
  engine.upsertEvent(event);
  const preview = () => engine.previewOpen({ eventId: event.id, notionalLeg1Usd: 250 }, signal);
  const confirm = (previewId: string, requestId: string) => engine.executeOpen(
    { requestId, previewId, confirmUnverifiedExemption: true }, requestId, 's1', signal) as Promise<{ job: ExDivJob; position: ExDivPosition }>;
  return {
    ...b, placed, api, filled, preview, confirm,
    get engine() { return engine; }, get store() { return store; },
    restart() { store.close(); store = openExDivStore(dir, now); engine = start(); },
  };
}

test('除息原生：预览后触发熔断，确认被拒且不留任务、不发单', async t => {
  const f = dividendFixture(t);
  const [{ previewId }, spare] = [await f.preview(), await f.preview()];
  f.trip();
  await assert.rejects(f.confirm(previewId, 'open-1'), refusedAs(OPEN.code));
  assert.equal(f.gate.refusals, 1, '由确认事务内的闸门拒绝');
  assert.deepEqual([f.store.listJobs().length, f.store.listInFlightJobs().length, f.store.listActivePositions().length, f.placed.length], [0, 0, 0, 0]);
  await assert.rejects(f.preview(), refusedAs(OPEN.code));

  f.reset();
  const { job } = await f.confirm(spare.previewId, 'open-2');
  assert.equal(job.status, 'completed', '同时生成的另一份预览解除后可成交，说明上面只因熔断被拒');
  assert.equal(f.placed.length, 2);
});

test('除息原生：首腿成交后触发熔断，第二腿照常完成；平仓照常', async t => {
  const f = dividendFixture(t);
  f.api.fill = async p => { if (p.symbol === event.leg1Symbol) f.trip(); return f.filled(p); };
  const { job, position } = await f.confirm((await f.preview()).previewId, 'open');
  assert.equal(f.gate.block, OPEN);
  assert.equal(job.status, 'completed', job.message ?? '');
  assert.deepEqual(f.placed.map(p => [p.symbol, p.reduceOnly]), [[event.leg1Symbol, false], [event.leg2Symbol, false]]);
  assert.equal(position.status, 'open');

  const { previewId } = await f.engine.previewClose({ positionId: position.id }, signal);
  const closed = await f.engine.executeClose({ requestId: 'close', previewId }, 'close', 's1', signal) as { position: ExDivPosition };
  assert.equal(closed.position.status, 'closed');
  assert.ok(f.placed.slice(2).every(p => p.reduceOnly));
  assert.equal(f.gate.refusals, 0, '首腿成交后的路径没有询问闸门');
});

test('除息原生：首腿成交后触发熔断并在第二腿在途时重启，按原单核对恢复双腿持仓且不重发', async t => {
  const f = dividendFixture(t);
  let sent!: () => void, drop!: (error: Error) => void;
  const second = new Promise<void>(resolve => { sent = resolve; });
  f.api.fill = async p => {
    if (p.symbol === event.leg1Symbol) { f.trip(); return f.filled(p); }
    return new Promise<LegFillOutcome>((_, reject) => { drop = reject; sent(); });
  };
  const interrupted = f.confirm((await f.preview()).previewId, 'open').then(() => null, (error: unknown) => error);
  await second;
  const [running] = f.store.listInFlightJobs();
  assert.deepEqual(running!.legs.map(l => l.status), ['filled', 'submitted'], '崩溃前已落盘首腿成交与第二腿意图');

  f.restart();
  const job = f.store.getJob(running!.id)!;
  assert.equal(job.status, 'attention');
  const restored = await f.engine.reconcilePosition(job.positionId!, 'reconcile', 's1', signal);
  assert.equal(restored.status, 'open', restored.attentionReason ?? '');
  assert.deepEqual([restored.leg1Qty, restored.leg2Qty], running!.legs.map(l => l.requestedQty));
  assert.equal(f.placed.length, 2, '恢复只核原单，不重发');
  assert.equal(f.gate.refusals, 0);
  drop(new Error('进程已退出'));
  await interrupted;
});

// ---- 除息：正式实盘入口（CrossEx） ----

const CROSS_START = Date.parse('2026-12-22T23:01Z');
const crossEvent = { ...buildSeedEvents(CROSS_START).find(x => x.leg1.symbol === 'SQQQUSDT')!,
  enabled: true, crossTerms: { confirmed: true, bybitExempt: false, gateS: 0.47 } };
const crossItem = (base: string): CatalogItem => ({
  venue: 'BINANCE', base, quote: 'USDT', symbol: `BINANCE_FUTURE_${base}_USDT`, step: '0.01', tick: '0.01', min: '0.01', minNotional: '5',
  maxLimit: '10000', maxMarket: '5000', defaultLeverage: '5', supportRpi: false, supportCross: true,
});
const crossCatalog = [crossItem('SQQQ'), crossItem('TQQQ')];
const crossRoute = matchRoutes(crossEvent, crossCatalog).find(r => r.kind === 'dual')!;

function crossQuote(leg: LegSpec, at: number): Quote {
  const mark = leg.symbol.includes('SQQQ') ? 40 : 54, bid = String(mark - 0.01), ask = String(mark + 0.01);
  return {
    venue: leg.venue, symbol: leg.symbol, at, mark: String(mark), markAt: at, indexPrice: String(mark), bid, ask,
    bids: [[bid, '5000']], asks: [[ask, '5000']], nextFunding: at + 3_600_000, funding: '0', intervalHours: 4, fundingAt: at,
    capacity: null, capacityAt: at, capacityError: null, ruleAt: at, error: null, quoteCoin: 'USDT',
    rule: { step: '0.01', tick: '0.01', min: '0.01', minNotional: '5', maxLimit: '10000', maxMarket: '5000', defaultLeverage: '5', supportCross: true,
      tiers: [{ min: '0', max: '100000', leverage: '20', maintenance: '0.02', deduction: '0' }] },
  };
}

async function crossFixture(t: TestContext, options: { gateRules?: boolean } = {}) {
  const ws = workspace(t, 'tp-breaker-exdiv-cx-'), { dir } = ws;
  const clock = { now: CROSS_START }, now = () => clock.now;
  const b = breaker(ws, now);
  const store = openExDivStore(dir, now);
  for (const seed of store.listEvents()) if (seed.id !== crossEvent.id) store.upsertEvent({ ...seed, enabled: false });
  store.upsertEvent(crossEvent);
  const settings = { ...defaultExDivSettings(now()), mode: 'live' as const, defaultNotionalUsd: 1000 };
  store.saveSettings(settings);
  const sent: Intent[] = [], orders: Order[] = [], positions: Record<string, string> = {};
  const hooks = { onSent: (_: Intent) => {}, visible: true };
  const read = async () => ({ gate: crossQuote(crossRoute.pair.legA, now()), short: crossQuote(crossRoute.pair.legB, now()) });
  let engine!: ReturnType<typeof createExDivEngine>;
  const open = () => {
    const service = openCrossEx({
      dir, now, assertWriter() {}, dividendDesk: () => engine.cross, checkL205: b.l205.crossExCheck,
      pause: async ms => { clock.now += ms; }, holdLocks: async () => ({ release() {} }),
      market: { read, readPair: read, async readQuoteBySymbol(symbol, side) { return crossQuote({ venue: symbol.split('_')[0] as Venue, symbol, side }, now()); } },
      clientFactory: (_credentials, _fetch, guard) => ({
        async account() {
          return { uid: '1001', at: now(), equity: '500000', initialMargin: '0', maintenanceMargin: '0', available: '400000',
            leverage: { GATE: '5', BINANCE: '5', OKX: '5' }, positions: { GATE: '0', BINANCE: '0', OKX: '0' }, positionsBySymbol: { ...positions },
            leverageBySymbol: Object.fromEntries(crossCatalog.map(c => [c.symbol, '5'])), assetPrices: { USDT: '1' }, assetCoins: ['USDT'],
            openOrders: [], risks: {}, openBlocked: null, positionVersion: 'pv' };
        },
        async history() { return { orders: [], trades: [] }; },
        async place(intent) {
          guard?.();
          sent.push(intent);
          const symbol = intent.symbol!, id = String(sent.length);
          positions[symbol] = (Number(positions[symbol] ?? 0) + (intent.side === 'BUY' ? 1 : -1) * Number(intent.qty)).toFixed(2);
          orders.push({ ...intent, id, status: 'FILLED', filled: intent.qty, average: symbol.includes('SQQQ') ? '40' : '54', terminal: true, at: now() });
          hooks.onSent(intent);
          return id;
        },
        async lookup(intent) { return hooks.visible ? orders.find(o => o.text === intent.text) ?? null : null; },
        async cancel() { assert.fail('不应撤单'); }, async proveMissing() { assert.fail('不应归档'); },
        async setLeverage() { assert.fail('不应调杠杆'); },
      }),
    });
    service.catalog = async () => ({ items: crossCatalog, updatedAt: now(), stale: false, error: null, totalMatches: 2, totalCrossPerps: 2 });
    return service;
  };
  let cx = open();
  const unused = async () => assert.fail('不应访问 Hyperliquid');
  const hlClient: HlXyzClient = { info: unused, placeIocOrder: unused, reconcileOrder: unused, cancelByCloid: unused, readClearinghouse: unused };
  engine = createExDivEngine({
    store, crossEx: () => cx, now, hlClient, accounts: createExDivAccounts({ dataDir: dir, hlClient }), feed: dividendFeed(now),
    checkL205Quota: b.l205.exdivQuotaCheck,
    ...(options.gateRules ? { openGate: () => b.gate.block } : {}),
    fetchImpl: async url => {
      const ticker = String(url).includes('SQQQ') ? 'SQQQ' : 'TQQQ';
      return new Response(`Date,ProShares Name,Ticker,NAV,Prior NAV\n12/${requiredNavDay(now()).slice(-2)}/2026,Test,${ticker},${ticker === 'SQQQ' ? 40 : 54},40`);
    },
  });
  ws.defer(() => { cx.close(); store.close(); });
  await cx.command('setup', { requestId: 'setup', confirm: true, bindingVersion: cx.readonlyState().bindingVersion,
    credentials: { key: 'fake-0123456789', secret: 'fake-0123456789' } }, 'session');
  const desk = engine.cross!;
  await desk.refresh(signal);
  const body = { binding: cx.readonlyState().bindingVersion, revision: settings.revision, route: crossRoute.key, balance: true,
    eventId: crossEvent.id, terms: autoEntryTerms(crossEvent) };
  return {
    ...b, clock, store, desk, sent, positions, hooks, get cx() { return cx; }, job: () => cx.readonlyState().job,
    preview: () => desk.preview(body, 'session'),
    start: (previewId: string, requestId: string) => cx.command('start', { previewId, requestId, mode: 'fok', confirm: true }, 'session'),
    rule: () => store.getAutoRuleByEvent(crossEvent.id)!,
    commands() {
      const db = new DatabaseSync(join(dir, 'crossex-koru.sqlite'), { readOnly: true });
      try { return rows(db, 'commands'); } finally { db.close(); }
    },
    armRule(maxTotalNotionalUsd = 1000) {
      store.upsertAutoRule({ eventId: crossEvent.id, id: 'r', enabled: true, mode: 'live', entryTerms: autoEntryTerms(crossEvent),
        entryLeadMinutes: 4320, entryStopBeforeMinutes: 5, minNetYieldBp: 1, maxNegFundingBp: 50, sliceNotionalUsd: 1000,
        maxTotalNotionalUsd, exitAfterCutoffMinutes: 15, confirmUnverifiedExemption: false, lastAction: null, lastError: null,
        lastEvaluatedAt: null, updatedAt: now(), crossAuthorization: desk.authorize(crossEvent, { ...body, token: '' }) });
    },
    restart() { cx.close(); cx = open(); },
  };
}

test('除息正式入口：预览后触发熔断，手动确认与自动规则都不建任务、不发单，解除后自动恢复', async t => {
  const f = await crossFixture(t);
  const { previewId } = await f.preview();
  f.trip();
  await assert.rejects(f.start(previewId, 'open-1'), (error: unknown) => error instanceof ContractError && error.status === 409 && error.message === OPEN.message);
  assert.ok(f.gate.refusals > 0);
  assert.deepEqual([f.job(), f.sent.length], [null, 0]);

  const refusals = f.gate.refusals;
  f.armRule();
  await f.desk.refresh(signal);
  await f.cx.tick();
  assert.ok(f.gate.refusals > refusals, f.store.getAutoRuleByEvent(crossEvent.id)?.lastError ?? '自动规则没有走到闸门');
  assert.deepEqual([f.job(), f.sent.length], [null, 0]);
  assert.match(f.store.getAutoRuleByEvent(crossEvent.id)!.lastError!, /当日亏损熔断/);

  f.reset();
  await f.desk.refresh(signal);
  await f.cx.tick();
  assert.equal(f.job()?.status, 'completed', JSON.stringify({ job: f.job(), rule: f.store.getAutoRuleByEvent(crossEvent.id), meta: f.store.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'cross-owner/%'").all() }));
  assert.equal(f.sent.length, 2);
  assert.equal(f.store.getAutoRuleByEvent(crossEvent.id)?.lastError, null);
});

test('除息自动规则：熔断拒绝后错误被其他原因覆盖，解除后仍能开仓', async t => {
  const f = await crossFixture(t);
  f.armRule();
  f.trip();
  await f.desk.refresh(signal);
  assert.ok(f.gate.refusals > 0, '拒绝须发生在 CrossEx 受理处');
  f.store.upsertAutoRule({ ...f.rule(), lastError: '预计净收益未达到规则要求' });
  f.reset();
  await f.desk.refresh(signal);
  await f.cx.tick();
  assert.equal(f.job()?.status, 'completed', f.rule().lastError ?? '');
  assert.equal(f.sent.length, 2);
});

test('除息自动规则：持有首批时第二批被熔断拒绝，到期仍自动退出', async t => {
  const f = await crossFixture(t);
  f.armRule(2000);
  await f.desk.refresh(signal);
  await f.cx.tick();
  assert.equal(f.sent.length, 2, f.rule().lastError ?? '');
  f.trip();
  await f.desk.refresh(signal);
  await f.cx.tick();
  assert.ok(f.gate.refusals > 0);
  assert.equal(f.sent.length, 2);
  f.store.upsertAutoRule({ ...f.rule(), lastError: '预计净收益未达到规则要求' });
  // 错误被覆盖后再试一次，占用标记不能因编号冲突留下。
  await f.desk.refresh(signal);
  f.clock.now = crossEvent.cutoffUtcMs + 16 * 60_000;
  await f.desk.refresh(signal);
  await f.cx.tick();
  assert.equal(f.sent.length, 4, f.rule().lastError ?? f.job()?.message);
  assert.ok(f.sent.slice(2).every(i => i.reduceOnly));
});

test('除息自动规则：熔断持续时在生成预览前拦下，不逐轮留下拒绝记录，解除后自动开仓', async t => {
  const f = await crossFixture(t, { gateRules: true });
  f.armRule();
  f.trip();
  const before = f.commands();
  for (let i = 0; i < 5; i++) { f.clock.now += 3_000; await f.desk.refresh(signal); await f.cx.tick(); }
  assert.match(f.rule().lastError!, /当日亏损熔断/);
  assert.deepEqual([f.commands(), f.gate.refusals, f.job(), f.sent.length], [before, 0, null, 0]);
  f.reset();
  await f.desk.refresh(signal);
  await f.cx.tick();
  assert.equal(f.job()?.status, 'completed', f.rule().lastError ?? '');
  assert.equal(f.sent.length, 2);
});

test('除息正式入口：首腿成交后触发熔断，第二腿照常完成', async t => {
  const f = await crossFixture(t);
  await f.start((await f.preview()).previewId, 'open');
  f.hooks.onSent = () => { f.trip(); };
  await f.cx.tick();
  assert.equal(f.gate.block, OPEN);
  assert.equal(f.job()?.status, 'completed', f.job()?.message);
  assert.deepEqual(f.sent.map(i => [i.symbol, i.reduceOnly ?? false]), [[crossRoute.pair.legA.symbol, false], [crossRoute.pair.legB.symbol, false]]);
  assert.equal(f.gate.refusals, 0, '首腿成交后的路径没有询问闸门');
});

test('除息正式入口：首腿成交后触发熔断，第二腿回执丢失并重启，按原单核对完成且不重发', async t => {
  const f = await crossFixture(t);
  await f.start((await f.preview()).previewId, 'open');
  f.hooks.onSent = intent => {
    f.trip();
    if (intent.symbol === crossRoute.pair.legB.symbol) { f.hooks.visible = false; throw new Error('连接中断'); }
  };
  await f.cx.tick();
  assert.equal(f.sent.length, 2);
  assert.notEqual(f.job()?.status, 'completed', '回执丢失时保留待核');

  f.restart();
  f.hooks.visible = true;
  for (let i = 0; i < 120 && f.job()?.status !== 'completed'; i++) { f.clock.now += 1000; await f.cx.tick(); }
  assert.equal(f.job()?.status, 'completed', f.job()?.message);
  assert.equal(f.sent.length, 2, '恢复只核原单，不重发');
  assert.ok(f.cx.readonlyState().dividendPosition);
});

// ---- Apyx CoW 与 Kyber ----

const ETHER = 10n ** 18n;

test('Apyx CoW：熔断期间不落 prepared、不提交；解除后挂单，链上成交后触发熔断仍完成 Binance 对冲', async t => {
  const ws = workspace(t, 'tp-breaker-cow-'), { dir } = ws;
  let now = 1_800_000_000_000;
  let snap = makeExecSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
  const b = breaker(ws, () => now);
  const rpc = { trades: [] as ReturnType<typeof tradeLog>[], filledAmounts: new Map<string, bigint>(), blockTime: () => Math.floor(now / 1000),
    usdcBal: 10_000_000_000n, usdcAllow: 10_000_000_000n, apxBal: 0n, apxAllow: 10_000n * ETHER, receiptStatus: '0x1' as const };
  const cow = makeFakeCow();
  const binance = makeFakeBinance({ now: () => now, bid: '99.90', ask: '100.10', shortQty: '0' });
  const engine = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => snap, binance: binance.connector, binanceBinding: BINANCE_BINDING, cowClient: cow.client,
    createRpcClient: () => makeFakeRpc(rpc), now: () => now, sleep: async () => {}, log() {}, cancelGraceMs: 30_000, l205Coordinator: b.coordinator(),
  });
  try {
    await engine.setupWallet({ privateKey: TEST_PK });
    b.trip();
    await engine.start({ requestId: 'start', mode: 'live', expectedRevision: 1, confirmWallet: TEST_ADDR,
      confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    await engine.tick();
    assert.ok(b.gate.refusals > 0, '应走到发单前的配额预留');
    assert.equal(engine.stateView().blockReason, OPEN.message);
    assert.deepEqual([rows(engine.store.db, 'apyx_cow_orders'), cow.postCalls, binance.placed.length], [0, 0, 0]);

    b.reset();
    now += 15_000;
    snap = makeExecSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
    await engine.tick();
    assert.equal(cow.postCalls, 3, '解除后同一会话照常挂出三档，说明上面只因熔断被拦');

    const order = engine.stateView().activeOrders.find(o => o.tierIndex === 0)!;
    const remote = cow.orders.get(order.orderUid)!;
    fillCowReport(remote, (600n * ETHER).toString());
    rpc.filledAmounts.set(order.orderUid, BigInt(remote.sellAmount));
    rpc.trades.push(tradeLog(remote, '0x17d7840', '0x' + 'aa'.repeat(32)));
    b.trip();
    now += 15_000;
    snap = makeExecSnapshot({ now, cappedCr: 0.99, curveSell: 0.96, curveBuy: 0.962 });
    await engine.tick();
    const [position] = engine.store.listActivePositions('live');
    assert.equal(position?.status, 'hedged');
    assert.deepEqual(binance.placed.map(o => [o.symbol, o.side, o.reduceOnly]), [['STRCUSDT', 'sell', false]]);
  } finally { await engine.drain(); }
});

function fakeKyber() {
  const state = { requested: 0, posted: 0, onRequest: () => {} };
  const client: KyberClient = {
    async requestSignMessage(req) {
      state.requested++;
      state.onRequest();
      const making = BigInt(req.makingAmount), taking = BigInt(req.takingAmount), maker = req.maker.toLowerCase();
      const order: KyberDsloOrder = {
        salt: 5000n + BigInt(state.requested), makerAsset: req.makerAsset.toLowerCase(), takerAsset: req.takerAsset.toLowerCase(),
        maker, receiver: maker, allowedSender: ZERO_ADDR, makingAmount: making, takingAmount: taking,
        feeConfig: packKyberFeeConfig(KYBER_DSLO_CONTRACTS.feeRecipient, KYBER_DSLO_DEFAULT_FEE_UNITS, false),
        makerAssetData: '0x', takerAssetData: '0x', ...encodeKyberLinearGetters(making, taking),
        predicate: encodeKyberStandardPredicate(maker, 0n, req.expiredAt), interaction: '0x',
      };
      return { order, orderHash: computeKyberOrderDigest(order), rawMessage: {} };
    },
    async postOrder(_req, orderHash) { state.posted++; return { id: 'kyb-' + state.posted, orderHash }; },
    async listAccountOrders() { return []; },
  };
  return { client, state };
}

test('Apyx Kyber：签名后、落盘前触发熔断，不落 prepared、不提交；解除后正常挂单', async t => {
  const ws = workspace(t, 'tp-breaker-kyber-'), { dir } = ws;
  const operatorPrivateKey = '0x' + '91'.repeat(32);
  let now = 1_806_000_000_000;
  const world = await createVmVaultWorld({ ownerAddr: new Wallet('0x' + '92'.repeat(32)).address.toLowerCase(),
    operatorAddr: new Wallet(operatorPrivateKey).address.toLowerCase(), nowSec: now / 1000, vaultVersion: 3 });
  const b = breaker(ws, () => now);
  const cow = makeFakeCow(), kyber = fakeKyber(), binance = makeFakeBinance({ now: () => now, shortQty: '0' });
  const engine = new ApyxExecEngine({
    dataDir: dir, getMonitorSnapshot: () => makeExecSnapshot({ now, cappedCr: 0.99, strcMark: 100, strcOracleUsd: 100, curveSell: 0.985, curveBuy: 0.99 }),
    binance: binance.connector, binanceBinding: BINANCE_BINDING, cowClient: cow.client, kyberClient: kyber.client,
    createRpcClient: () => world.rpc, now: () => now, sleep: async () => {}, log() {}, l205Coordinator: b.coordinator(),
  });
  try {
    await engine.setupWallet({ ...world.binding, operatorPrivateKey });
    await engine.recoverOnBoot(signal);
    await engine.saveConfig({ requestId: 'config', expectedRevision: 1, config: {
      ...DEFAULT_APYX_EXEC_CONFIG, kyberEnabled: true, kyberSharePct: 50, maxTotalUsdc: 10_000,
      tiers: [{ discountPct: 10, amountUsdc: 2000, enabled: true }],
    } }, 's1');
    await engine.start({ requestId: 'start', mode: 'live', expectedRevision: 2, confirmWallet: world.vaultAddress,
      confirmBinanceAccount: BINANCE_BINDING.accountId }, 's1');
    // 同一拍先挂 CoW 档。只在 Kyber 返回待签消息时触发熔断，才能走到 Kyber 自己的预留点。
    kyber.state.onRequest = b.trip;
    await engine.tick();
    assert.equal(kyber.state.requested, 1, '已进入 Kyber 实盘挂单分支');
    assert.equal(b.gate.refusals, 1, '由 Kyber 落盘前的配额预留拒绝');
    assert.deepEqual([rows(engine.store.db, 'apyx_kyber_orders'), kyber.state.posted], [0, 0]);
    assert.equal(engine.stateView().blockReason, OPEN.message);

    await engine.tick();
    assert.deepEqual([rows(engine.store.db, 'apyx_kyber_orders'), kyber.state.posted], [0, 0], '熔断持续时后续各拍同样不提交');

    b.reset();
    kyber.state.onRequest = () => {};
    now += 1000;
    await engine.tick();
    assert.equal(kyber.state.posted, 1);
    assert.equal(engine.store.listActiveKyberOrders('live')[0]?.status, 'open');
  } finally { await engine.drain(); }
});

// ---- Apyx 循环贷 ----

const FL_VAULT = '0x4444444444444444444444444444444444444444', FL_OWNER = '0x3333333333333333333333333333333333333333';
const FL_CODE = '0x600760005260206000f3';
const FL_MARKET = FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId.toLowerCase();
const USDC = 10n ** 6n;
const coder = AbiCoder.defaultAbiCoder();
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

/** 只提供 ParaSwap 报价；其余非报价请求视为向 Builder 广播。 */
function loopFetch(broadcasts: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('https://api.paraswap.io/prices')) {
      const amount = BigInt(new URL(url).searchParams.get('amount')!);
      const destAmount = amount * 10n ** 20n / 120_000_000n;
      return json({ priceRoute: { destAmount: destAmount.toString(), contractAddress: FLASH_LOOP_CONTRACTS.paraswapV62,
        tokenTransferProxy: FLASH_LOOP_CONTRACTS.paraswapV62, gasCost: '650000',
        bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: 'CurveV1StableNG' }] }] }] } });
    }
    if (url.startsWith('https://api.paraswap.io/transactions/1')) {
      const tx = JSON.parse(String(init?.body)) as { srcToken: string; destToken: string; srcAmount: string; priceRoute: { destAmount: string } };
      return json({ to: FLASH_LOOP_CONTRACTS.paraswapV62, value: '0', gas: '650000', data: encodeTestParaswapSwapData({
        srcToken: tx.srcToken, destToken: tx.destToken, fromAmount: BigInt(tx.srcAmount), toAmount: BigInt(tx.priceRoute.destAmount),
        beneficiary: FL_VAULT, executor: '0x000000000000000000000000000000000000dead', executorData: '0xdeadbeef' }) });
    }
    if (url.startsWith('https://api-v2.pendle.finance/')) return new Response('{}', { status: 503 });
    broadcasts.push(url);
    return json({ jsonrpc: '2.0', id: 1, result: { bundleHash: '0x' + 'dd'.repeat(32) } });
  }) as typeof fetch;
}

test('Apyx 循环贷：熔断期间不落 inflight、不广播；解除后开仓，链上成交后触发熔断仍完成 Binance 对冲', async t => {
  const ws = workspace(t, 'tp-breaker-loop-'), { dir } = ws;
  const operatorPrivateKey = TEST_PK, operator = TEST_ADDR, now = 1_800_000_000_000, block = 26_900_000;
  const b = breaker(ws, () => now);
  const chain = defaultFlashLoopMockChain({ vaultAddress: FL_VAULT, vaultOwner: FL_OWNER, vaultOperator: operator, runtimeCode: FL_CODE }, {
    blockNumber: block, finalizedBlockNumber: block, operatorNonce: 10, usdcBalance: 40n * USDC, remainingEquityBudget: 40n * USDC,
    guardConfig: { ...DEFAULT_FLASH_LOOP_GUARD_CONFIG, maxBuyPrice: 126_000_000n, minSellPrice: 128_000_000n, emergencyMinSellPrice: 110_000_000n,
      maxLtvBps: 7_600, emergencyLtvBps: 8_000, maxTotalDebt: 50_000n * USDC, maxDebtIncreasePerTx: 50_000n * USDC,
      maxEquityPerTx: 50n * USDC, maxEquityTopUpPerTx: 10n * USDC },
  });
  const binance: FakeFlashLoopBinanceState = { bid: '99.90', ask: '100.10', now: () => now, shortQty: '0', longQty: '0', openOrders: [], placed: [],
    accountBalance: { equity: '10000', available: '8000', maintMargin: '100' } };
  const broadcasts: string[] = [];
  const engine = new ApyxFlashLoopEngine({
    dataDir: dir, binance: makeFlashLoopFakeBinance(binance, BINANCE_BINDING.accountId), binanceBinding: BINANCE_BINDING,
    getMonitorSnapshot: () => makeFlashLoopSnapshot({ now, blockNumber: block, cappedCr: 0.99, apxBuy: 0.96, apxSell: 0.96, strcMark: 100, morphoLiquidityUsdc: 500_000 }),
    createRpcClient: () => createFlashLoopMockRpc(chain, { defaultRuntimeCode: FL_CODE, strictRouterAuthOnlyKnown: true }),
    fetchImpl: loopFetch(broadcasts), now: () => now, sleep: async () => {}, log() {}, l205Coordinator: b.coordinator(),
  });
  const open = (requestId: string) => engine.liveTestOpen({ requestId, expectedRevision: engine.stateView().revision, confirmWallet: FL_VAULT,
    confirmBinanceAccount: BINANCE_BINDING.accountId, equityUsdc: 25, routerPreference: 'paraswap' }, 's1');
  try {
    await engine.setupWallet({ operatorPrivateKey, vaultAddress: FL_VAULT, expectedOwner: FL_OWNER,
      expectedCodeHash: computeRuntimeCodeHash(FL_CODE), marketId: FL_MARKET });
    const preview = await engine.liveTestPreview({ direction: 'open', equityUsdc: 25, routerPreference: 'paraswap' });
    assert.equal(preview.ok, true, preview.blockers.join(' | '));

    b.trip();
    await assert.rejects(open('open-1'), refusedAs('l205_quota_exceeded'));
    assert.equal(b.gate.refusals, 1, '由落盘前的配额预留拒绝');
    assert.deepEqual([rows(engine.store.db, 'fl_txs'), broadcasts.length, chain.sendRawTxCalls, binance.placed.length], [0, 0, 0, 0]);

    b.reset();
    await open('open-2');
    const [tx] = engine.store.listPendingExecTxs('live');
    assert.equal(tx?.kind, 'open', '解除后同样的请求可受理，说明上面只因熔断被拒');
    assert.ok(broadcasts.length > 0);

    const collateral = BigInt(preview.sizing!.estimatedApyOut18), debt = BigInt(preview.sizing!.flashAmountUsdc6), shares = debt * USDC;
    const vault = padTopicAddr(FL_VAULT), mined = block + 1, blockHash = '0x' + '11'.repeat(32), morpho = APYX_CONTRACTS.morphoBlue.toLowerCase();
    Object.assign(chain, { blockNumber: mined, finalizedBlockNumber: mined, operatorNonce: 11, collateralApy: collateral, borrowShares: shares,
      debtUsdc: debt, usdcBalance: 15n * USDC, remainingEquityBudget: 15n * USDC, ltvBps: 7_000n, healthFactor1e4: 12_285n });
    chain.blockHashes.set(mined, blockHash);
    chain.receipts.set(tx!.txHash.toLowerCase(), {
      transactionHash: tx!.txHash, status: '0x1', blockNumber: '0x' + mined.toString(16), blockHash, effectiveGasPrice: '0x2540be400', gasUsed: '0x90000',
      logs: [
        { address: morpho, topics: [eventTopic('Borrow(bytes32,address,address,address,uint256,uint256)'), FL_MARKET, vault, vault],
          data: coder.encode(['address', 'uint256', 'uint256'], [FL_VAULT, debt, shares]) },
        { address: morpho, topics: [eventTopic('SupplyCollateral(bytes32,address,address,uint256)'), FL_MARKET, vault, vault],
          data: coder.encode(['uint256'], [collateral]) },
        { address: FL_VAULT, topics: [eventTopic('EquityBudgetUpdated(uint256,uint256)')],
          data: coder.encode(['uint256', 'uint256'], [25n * USDC + 10n, 10n]) },
        { address: FL_VAULT, topics: [MORPHO_LOOP_POSITION_ADJUSTED_TOPIC, padTopicAddr(operator), '0x' + '1'.padStart(64, '0'), padTopicAddr(FLASH_LOOP_CONTRACTS.paraswapV62)],
          data: coder.encode(['uint256', 'uint256'], [collateral, debt]) },
      ],
    });
    b.trip();
    await (engine as unknown as { reconcilePendingTxs(s: AbortSignal): Promise<void> }).reconcilePendingTxs(signal);
    const position = () => engine.store.listActivePositions('live')[0];
    for (let i = 0; i < 200 && position()?.status !== 'hedged'; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(position()?.status, 'hedged', JSON.stringify(position()));
    assert.ok(Number(position()!.hedgeQty) > 0);
    assert.deepEqual(binance.placed.map(o => [o.symbol, o.side, o.reduceOnly ?? false]), [['STRCUSDT', 'sell', false]]);
    assert.equal(b.gate.refusals, 0, '对冲没有询问闸门');
  } finally { await engine.drain(); }
});
