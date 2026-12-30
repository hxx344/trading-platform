import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { VenueConnector } from '../src/connector.ts';
import { checkQuoteFresh, reject, type Confirm, type Quote } from '../src/contracts.ts';
import { createExecutor, DEFAULT_BUDGETS } from '../src/executor.ts';
import type { NativeOpenStrategyId, NativeTicket } from '../src/native-contracts.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { decodeRule } from '../src/native-spread/records.ts';
import { fundingSignal } from '../src/native-spread/funding-guard.ts';
import type { PerpetualQuote } from '../src/vendor/perpetual-types.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import type { openStore, Store } from '../src/store.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';

const manual = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10 } as const;
const oldAutomation = { openPercent: '1', closePercent: '0.2', maxLegUsdt: '1100', rounds: 1 };
const confirm = (previewId: string): Confirm => ({ previewId, requestId: randomUUID(), confirmLive: true });

interface LegacyNative { createExecutor: typeof createExecutor; createNativeRules: typeof createNativeRules; openStore: typeof openStore }
interface Controls {
  funding?: { identity: string; gapPct: number } | null;
  restart(): void;
  rollback(legacy: LegacyNative): void;
  pause(): void;
  nextPollDelayMs(elapsedMs: number): number;
  monotonicAt: number;
  rewriteQuote?: (quote: Quote, preview: boolean) => Quote;
  afterPreview?: () => void;
  receipt: 'known' | 'recovered' | 'missing';
  submitted: { command: Confirm; session: string }[];
  lookedUp: [requestId: string, previewId: string, session: string][];
}

async function fixture(run: (h: Harness, controls: Controls) => Promise<void>) {
  const h = createHarness();
  const { sendQuoteMaxAgeMs, futureToleranceMs, pairQuoteWindowMs } = DEFAULT_BUDGETS;
  const venues = [h.binance, h.bybit];
  const quoteReads = new Map<string, Quote>();
  let readingPreview = false;
  let legacyStore: Store | undefined;
  let rules: ReturnType<typeof createNativeRules>;
  const controls: Controls = {
    pause() { rules.resetOpenObservations(); },
    nextPollDelayMs: elapsedMs => rules.nextPollDelayMs(elapsedMs),
    monotonicAt: 0,
    receipt: 'known', submitted: [], lookedUp: [],
    rollback(legacy) {
      h.ex.close();
      legacyStore ??= legacy.openStore(h.file);
      h.ex = legacy.createExecutor({ store: legacyStore, connectors: venues, now: () => h.clock.now, nativeRules: legacy.createNativeRules });
      assert.equal(h.ex.acquire(), true);
    },
    restart() {
      h.ex.close();
      h.ex = createExecutor({ store: h.store, connectors: venues, now: () => h.clock.now, nativeRules(db, hooks) {
        rules = createNativeRules(db, {
          ...hooks,
          monotonicNow: () => controls.monotonicAt,
          funding: () => controls.funding ?? null,
          async preview(...args) {
            readingPreview = true;
            try {
              const plan = await hooks.preview(...args);
              const long = quoteReads.get(args[0].longVenue), short = quoteReads.get(args[0].shortVenue);
              assert.ok(long && short);
              controls.afterPreview?.();
              return { ...plan, quoteEvidence: plan.legs[0].venue === short.venue ? [short, long] : [long, short] };
            } finally { readingPreview = false; }
          },
          checkBooks(books) {
            const at = h.clock.now;
            for (const book of books) {
              checkQuoteFresh(book, at, sendQuoteMaxAgeMs, futureToleranceMs);
              const venue = venues.find(venue => venue.venue === book.venue);
              if (venue?.connectionGeneration !== book.connectionGeneration) reject('quote_incomplete', '行情连接已切换', 409);
            }
            const [long, short] = books;
            if (Math.abs(long.receivedAt - short.receivedAt) > pairQuoteWindowMs ||
              Math.abs((long.sourceTime ?? long.receivedAt) - (short.sourceTime ?? short.receivedAt)) > pairQuoteWindowMs) {
              reject('quote_window', '两腿盘口不在同一时间窗', 409);
            }
            const oldest = Math.min(...books.map(book => Math.min(book.receivedAt, book.sourceTime ?? book.receivedAt)));
            return { at, validUntil: oldest + sendQuoteMaxAgeMs + 1 };
          },
          confirmInTransaction(command, session, sampleAcceptanceTime) {
            assert.equal(db.isTransaction, true);
            controls.submitted.push({ command, session });
            const answer = hooks.confirmInTransaction(command, session, sampleAcceptanceTime);
            return controls.receipt === 'known' ? answer : { accepted: 'unknown' };
          },
          confirmedJob(requestId, previewId, session) {
            assert.equal(db.isTransaction, true);
            controls.lookedUp.push([requestId, previewId, session]);
            return controls.receipt === 'missing' ? null : h.ex.confirmedJob(requestId, previewId, session);
          },
        });
        return rules;
      } });
      assert.equal(h.ex.acquire(), true);
    },
  };
  for (const venue of venues) {
    (venue as VenueConnector).quoteCurrent = book => book.connectionGeneration === venue.connectionGeneration;
    const quote = venue.quote.bind(venue);
    venue.quote = async (...args) => {
      const raw = await quote(...args);
      const book = controls.rewriteQuote?.(raw, readingPreview) ?? raw;
      quoteReads.set(venue.venue, book);
      return book;
    };
  }
  const advance = h.advance;
  h.advance = ms => { controls.monotonicAt += ms; advance(ms); };
  try {
    controls.restart();
    bindAccounts(h.ex);
    h.binance.setBook(manual.symbol, { bid: '98999', ask: '99000' });
    h.bybit.setBook(manual.symbol, { bid: '99990', ask: '99991' });
    await run(h, controls);
  } finally { h.ex.close(); legacyStore?.close(); h.dispose(); }
}

async function autoPreview(h: Harness, openStrategy?: NativeOpenStrategyId) {
  const ticket: NativeTicket = { ...manual, automation: { ...oldAutomation, ...(openStrategy ? { openStrategy } : {}) } };
  return h.ex.nativePreview(ticket, SESSION);
}

async function sample(h: Harness, ms = 0) {
  h.advance(ms);
  await h.ex.tickNative();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function hold(h: Harness) {
  for (let step = 0; step < 5; step++) await sample(h, 5_000);
  await sample(h, 4_999);
  assert.deepEqual(h.ex.nativeState().jobs, []);
  await sample(h, 1);
}

const sustainedLadder = { ...manual, quantity: '0', automation: { ...oldAutomation, openStrategy: 'sustained-30s', maxLegUsdt: '2000',
  ladder: { minOrderUsdt: '10', maxOrderUsdt: '400', repeat: false, levels: [
    { openPercent: '1', closePercent: '0.2', targetUsdt: '1000' }, { openPercent: '2', closePercent: '1', targetUsdt: '2000' },
  ] } } };

const funding = { openAnnPct: 30, closeAnnPct: 10, exitSpreadCapPercent: '1.1' };
const guarded = { ...manual, automation: { ...oldAutomation, funding } };

test('资金费开仓须同合约新鲜信号，预览期间回落不受理，重启和旧版降级保留保护', () => fixture(async (h, controls) => {
  const automation = (f: typeof funding) => ({ ...manual, automation: { ...oldAutomation, funding: f } });
  for (const f of [{ ...funding, closeAnnPct: 31 }, { ...funding, openAnnPct: NaN }, { ...funding, exitSpreadCapPercent: '0.1' }]) {
    await assert.rejects(h.ex.nativePreview(automation(f), SESSION), { code: 'native_funding' });
  }
  const unavailable = await h.ex.nativePreview(guarded, SESSION);
  const declined = confirm(unavailable.id);
  assert.throws(() => h.ex.startNative(declined, SESSION), { code: 'native_preview' });
  assert.equal(h.ex.nativeTradeRequestStatus('native-start', declined.requestId, SESSION).state, 'rejected');
  controls.funding = { identity: 'first', gapPct: 25 };
  assert.throws(() => h.ex.startNative(declined, SESSION), { code: 'native_preview' });
  assert.equal(h.ex.nativeState().rules.length, 0);
  const plan = await h.ex.nativePreview(guarded, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  const stored = JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules WHERE id=?').get(plan.id)!.json));
  assert.equal(stored.phase, 'review');
  assert.deepEqual(stored.ticket.automation, oldAutomation);
  assert.equal(decodeRule(JSON.stringify({ ...stored, fundingIdentity: undefined }), 0, 1).phase, 'review');
  controls.restart();
  await sample(h);
  assert.equal(controls.submitted.length, 0);
  controls.funding = { identity: 'first', gapPct: 32 };
  controls.afterPreview = () => { controls.funding = null; };
  await sample(h);
  assert.equal(controls.submitted.length, 0);
  controls.afterPreview = undefined;
  controls.funding = { identity: 'first', gapPct: 30 };
  await sample(h);
  assert.equal(controls.submitted.length, 1);
  const json = String(h.store.db.prepare('SELECT json FROM native_spread_rules WHERE id=?').get(plan.id)!.json);
  const working = JSON.parse(json);
  assert.equal(working.phase, 'working');
  assert.equal(working.stopping, true);
  assert.equal(working.pending.jobId, h.ex.nativeState().jobs[0]!.id);
  assert.equal(working.ticket.automation.funding, undefined);
  const generation = working.fundingGuard.continuing.generation;
  assert.equal(decodeRule(json, 0, generation + 1).stopping, false);
  assert.equal(decodeRule(json, 0, generation + 2).stopping, true);
  assert.equal(decodeRule(JSON.stringify({ ...working, fundingIdentity: undefined }), 0, generation).stopping, true);
  assert.equal((await settle(h, h.ex.nativeState().jobs[0]!.id)).status, 'completed');
  controls.restart();
  await sample(h);
  controls.funding = { identity: 'first', gapPct: 8 };
  h.bybit.setBook(manual.symbol, { bid: '100999', ask: '101000' });
  await sample(h);
  assert.equal(controls.submitted.length, 1);
  h.bybit.setBook(manual.symbol, { bid: '99990', ask: '99991' });
  controls.afterPreview = () => { controls.funding = { identity: 'first', gapPct: 42 }; };
  await sample(h);
  assert.equal(controls.submitted.length, 1);
  controls.afterPreview = undefined;
  controls.funding = { identity: 'first', gapPct: 8 };
  await sample(h);
  assert.equal(controls.submitted.length, 2);
  const close = h.ex.nativeState().jobs.find(j => j.action === 'close')!;
  assert.equal((await settle(h, close.id)).status, 'completed');
  await sample(h);
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'ended');
}));

test('同名股票永续不能启用资金费条件，拒绝请求留有回执', () => fixture(async (h, controls) => {
  controls.funding = { identity: 'first', gapPct: 42 };
  for (const connector of [h.binance, h.bybit]) {
    const contract = connector.instruments.get(manual.symbol)!;
    connector.instruments.set(manual.symbol, { ...contract, assetClass: 'equity' });
  }
  const preview = await h.ex.nativePreview(guarded, SESSION);
  const command = confirm(preview.id);
  assert.throws(() => h.ex.startNative(command, SESSION), { code: 'native_preview' });
  assert.equal(h.ex.nativeTradeRequestStatus('native-start', command.requestId, SESSION).state, 'rejected');
  assert.equal(controls.submitted.length, 0);
}));

test('资金费缺失仍能按常规价差平仓，合约换代不新开', () => fixture(async (h, controls) => {
  controls.funding = { identity: 'first', gapPct: 42 };
  const plan = await h.ex.nativePreview(guarded, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  await sample(h);
  await settle(h, h.ex.nativeState().jobs[0]!.id);
  await sample(h);
  controls.funding = null;
  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  await sample(h);
  await settle(h, h.ex.nativeState().jobs.find(j => j.action === 'close')!.id);
  await sample(h);
  h.bybit.setBook(manual.symbol, { bid: '99990', ask: '99991' });
  controls.funding = { identity: 'first', gapPct: 42 };
  const next = await h.ex.nativePreview(guarded, SESSION);
  h.ex.startNative(confirm(next.id), SESSION);
  controls.funding = { identity: 'other', gapPct: 80 };
  await sample(h);
  assert.equal(controls.submitted.length, 2);
  assert.equal(h.ex.nativeState().rules.find(r => r.id === next.id)!.phase, 'review');
}));

test('资金费信号按各腿周期计算，拒绝过期、错币、错约和已到期的结算时点', () => {
  const now = Date.now();
  const read = (exchange: string, symbol: string): PerpetualQuote => ({
    exchange, symbol, base: 'BTC', assetClass: 'crypto', historyIdentity: exchange, quoteCurrency: 'USDT',
    fundingAt: now, bidAskAt: now, receivedAt: now, sourceTime: now, transport: 'ws', nextFundingAt: now + 1_000,
    bid: 2, ask: 3, mark: 2, last: 2, fundingRate: 0.0001, fundingIntervalHours: exchange === 'binance' ? 8 : 1,
  });
  assert.ok(Math.abs(fundingSignal(manual, read, now)!.gapPct - 76.65) < 1e-8);
  const rollover = (e: string, s: string, age: number) => e === 'bybit'
    ? { ...read(e,s), fundingAt: now - age, nextFundingAt: now + 3_600_000 - 5_000 } : read(e,s);
  assert.equal(fundingSignal(manual, (e,s) => rollover(e,s,10_000), now), null);
  assert.ok(fundingSignal(manual, (e,s) => rollover(e,s,1_000), now));
  for (const patch of [{ fundingAt: now - 120_001 }, { nextFundingAt: now }, { quoteCurrency: 'USDC' }, { delisting: true }, { symbol: 'XBTUSDT' }, { multiplier: 10 }]) {
    assert.equal(fundingSignal(manual, (e, s) => ({ ...read(e, s), ...patch }), now), null);
  }
});

test('金额梯度切档重新累计 30 秒，持仓时再加仓也需持续达标，减仓不等开仓计时', () => fixture(async (h, controls) => {
  const plan = await h.ex.nativePreview(sustainedLadder, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  await sample(h);
  for (let i = 0; i < 5; i++) await sample(h, 5_000);
  h.binance.setBook(manual.symbol, { bid: '97999', ask: '98000' });
  await sample(h, 5_000);
  await hold(h);
  const opening = h.ex.nativeState().jobs[0]!;
  assert.equal((await settle(h, opening.id)).status, 'completed');
  await sample(h);
  assert.equal(controls.nextPollDelayMs(300), 4_700);
  await sample(h);
  for (let i = 0; i < 5; i++) await sample(h, 5_000);
  assert.equal(controls.submitted.length, 1);
  h.bybit.setBook(manual.symbol, { bid: '97996', ask: '97998' });
  await sample(h, 1);
  assert.equal(h.ex.nativeState().jobs.find(job => job.status === 'accepted')?.action, 'close');
}));

test('二次预览期间切为只平不开，旧加仓预览不能获准', () => fixture(async (h, controls) => {
  const plan = await h.ex.nativePreview({ ...sustainedLadder, automation: { ...sustainedLadder.automation, openStrategy: 'immediate' } }, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  await sample(h);
  await settle(h, h.ex.nativeState().jobs[0]!.id);
  await sample(h);
  controls.afterPreview = () => { h.ex.stopNative(plan.id, { session: SESSION, requestId: randomUUID(), closeOnly: true }); };
  await sample(h);
  assert.equal(h.ex.nativeState().rules[0]!.closeOnly, true);
  assert.equal(controls.submitted.length, 1);
}));

for (const strategy of [undefined, 'sustained-30s'] as const) {
  test(`${strategy ?? '旧即时'}规则使用同一原生受理入口、持仓归属与结果查询`, () => fixture(async (h, controls) => {
    const manualPreview = await h.ex.nativePreview(manual, SESSION);
    const contender = await h.ex.nativePreview({ ...manual, longVenue: manual.shortVenue, shortVenue: manual.longVenue, automation: oldAutomation }, SESSION);
    const plan = await autoPreview(h, strategy);
    const command = confirm(plan.id), query = { kind: 'auto', previewId: plan.id, requestId: command.requestId };
    const prior = h.ex.nativeRequestStatus(query, SESSION);
    assert.equal(prior.state, 'available');
    assert.ok('preview' in prior && 'native' in prior.preview.intent && 'native' in plan.intent);
    assert.deepEqual(prior.preview.intent.native?.automation, plan.intent.native?.automation);
    assert.equal(h.ex.startNative(command, SESSION).duplicate, false);
    assert.equal(h.ex.startNative(command, SESSION).duplicate, true);
    assert.throws(() => h.ex.startNative(confirm(contender.id), SESSION), { code: 'native_owned' });
    assert.throws(() => h.ex.confirm(confirm(manualPreview.id), SESSION), { code: 'native_owned' });
    assert.deepEqual(h.ex.nativeRequestStatus(query, SESSION), { state: 'accepted', id: plan.id });
    assert.deepEqual(h.ex.nativeRequestStatus(query, 'other-session'), { state: 'unknown' });

    const ruleRow = h.store.db.prepare('SELECT json FROM native_spread_rules WHERE id=?').get(plan.id)!;
    const stored = JSON.parse(String(ruleRow.json));
    assert.deepEqual(stored.ticket.automation, oldAutomation);
    assert.equal(stored.phase, strategy ? 'review' : 'waiting');
    assert.equal(stored.sustainedOpen?.resume.phase, strategy ? 'waiting' : undefined);
    await sample(h);
    if (strategy) await hold(h);
    const jobs = h.ex.nativeState().jobs;
    assert.equal(jobs.length, 1);
    const opening = jobs[0]!;
    assert.deepEqual(opening.legs.map(leg => [leg.orderSide, leg.priceBound]), [['buy', '99099'], ['sell', '99890.01']]);
    assert.equal(controls.submitted.length, 1);
    const [{ command: submitted, session }] = controls.submitted;
    assert.equal(h.ex.confirmedJob(submitted.requestId, submitted.previewId, session), opening.id);
    assert.equal(h.ex.nativeState().rules[0]!.jobId, opening.id);
    if (strategy) {
      const storedWorking = JSON.parse(String(h.store.db.prepare('SELECT json FROM native_spread_rules WHERE id=?').get(plan.id)!.json));
      assert.deepEqual([storedWorking.phase, storedWorking.stopping, storedWorking.sustainedOpen.continuing.jobId], ['working', true, opening.id]);
      assert.equal(h.ex.nativeState().rules[0]!.stopping, false);
    }
    h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.006' });
    assert.equal((await settle(h, opening.id)).status, 'completed');
    controls.restart();
    assert.equal(h.ex.startNative(command, SESSION).duplicate, true);
    await sample(h);
    assert.equal(h.ex.nativeState().rules[0]!.held, '0.006');
    await assert.rejects(h.ex.nativePreview(manual, SESSION), { code: 'native_owned' });

    h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
    await sample(h);
    const close = h.ex.nativeState().jobs.find(job => job.action === 'close')!;
    assert.deepEqual(close.legs.map(leg => leg.plannedQuantity), ['0.006', '0.006']);
    assert.equal((await settle(h, close.id)).status, 'completed');
    await sample(h);
    const ended = h.ex.nativeState().rules[0]!;
    assert.deepEqual([ended.phase, ended.held, ended.completed], ['ended', '0', 1]);
  }));
}

test('持续触发选空腿挂单按多空顺序核实预览，换代拒绝，重新达标仅受理一次', () => fixture(async (h, controls) => {
  h.binance.setBook(manual.symbol, { bid: '99990', ask: '99991' });
  h.bybit.setBook(manual.symbol, { bid: '98999', ask: '99000' });
  const plan = await h.ex.nativePreview({ ...manual, longVenue: 'bybit', shortVenue: 'binance',
    firstLegMaker: true, makerLeadSide: 'short', automation: { ...oldAutomation, openStrategy: 'sustained-30s' } }, SESSION);
  h.ex.startNative(confirm(plan.id), SESSION);
  await sample(h);
  controls.afterPreview = () => { h.binance.connectionGeneration++; };
  await hold(h);
  assert.equal(h.ex.nativeState().jobs.length, 0);
  controls.afterPreview = undefined;
  await sample(h, 5_000);
  await hold(h);
  const state = h.ex.nativeState();
  assert.equal(state.jobs.length, 1, state.rules[0]!.note);
  assert.deepEqual(state.jobs[0]!.legs.map(l => l.venue), ['binance', 'bybit']);
}));

for (const interruption of ['陈旧报价', '连接换代', '断档', '暂停', '重启'] as const) {
  test(`持续策略遇到${interruption}后从第一个有效样本重新计时`, () => fixture(async (h, controls) => {
    h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
    await sample(h);
    for (let step = 0; step < 5; step++) await sample(h, 5_000);
    if (interruption === '陈旧报价') {
      h.bybit.setBook(manual.symbol, { ageMs: DEFAULT_BUDGETS.sendQuoteMaxAgeMs + 1 });
      await sample(h, 1);
      assert.match(h.ex.nativeState().rules[0]!.note, /盘口已过期/);
      h.bybit.setBook(manual.symbol, { ageMs: 0 });
    }
    if (interruption === '连接换代') h.binance.connectionGeneration++;
    if (interruption === '暂停') controls.pause();
    if (interruption === '重启') controls.restart();
    await sample(h, interruption === '断档' ? DEFAULT_BUDGETS.sendQuoteMaxAgeMs + 1 : 1);
    await hold(h);
    assert.equal(controls.submitted.length, 1);
    assert.equal(h.ex.nativeState().jobs.length, 1);
  }));
}

for (const failure of ['连接换代', '报价过期', '墙钟未见的真实断档', '来源时间回退'] as const) {
  test(`持续策略在二次预览后发现${failure}时不接受任务`, () => fixture(async (h, controls) => {
    h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
    controls.afterPreview = () => {
      controls.afterPreview = undefined;
      if (failure === '连接换代') h.bybit.connectionGeneration++;
      if (failure === '报价过期') h.advance(DEFAULT_BUDGETS.sendQuoteMaxAgeMs + 1);
      if (failure === '墙钟未见的真实断档') controls.monotonicAt += DEFAULT_BUDGETS.sendQuoteMaxAgeMs + 1;
    };
    if (failure === '来源时间回退') controls.rewriteQuote = (quote, preview) => preview ? { ...quote, sourceTime: quote.receivedAt - 2_000 } : quote;
    await sample(h);
    await hold(h);
    assert.deepEqual(controls.submitted, []);
    assert.deepEqual(h.ex.nativeState().jobs, []);
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'waiting');
    controls.rewriteQuote = undefined;
    if (failure === '墙钟未见的真实断档') {
      h.clock.now += DEFAULT_BUDGETS.sendQuoteMaxAgeMs + 1;
      await sample(h);
    }
    await sample(h, failure === '墙钟未见的真实断档' ? 1_001 : 1);
    await hold(h);
    assert.equal(controls.submitted.length, 1);
  }));
}

for (const { stop, waitFor, quoteCall, rejectPreview } of [
  { stop: '停发', waitFor: '观测盘口', quoteCall: 1 },
  { stop: '停发', waitFor: '二次预览', quoteCall: 2 },
  { stop: '停发', waitFor: '二次预览', quoteCall: 2, rejectPreview: true },
  { stop: '失租', waitFor: '二次预览', quoteCall: 2 },
] as const) {
  test(`原生持续规则在${waitFor}期间${stop}，迟到${rejectPreview ? '拒绝' : '结果'}不进入受理`, () => fixture(async (h, controls) => {
    h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
    await sample(h);
    for (let i = 0; i < 5; i++) await sample(h, 5_000);
    const entered = deferred(), resume = deferred();
    const quote = h.binance.quote.bind(h.binance);
    let calls = 0;
    h.binance.quote = async (...args) => {
      if (++calls === quoteCall) { entered.resolve(); await resume.promise; }
      return quote(...args);
    };
    h.advance(5_000);
    const pending = h.ex.tickNative();
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('应停在交易所替身的读请求'))]);
      const before = h.ex.nativeState().rules;
      let previewRefused = false;
      if (rejectPreview) controls.afterPreview = () => {
        previewRefused = true;
        reject('shutting_down', '服务正在停止', 503);
      };
      if (stop === '停发') h.ex.stopSending();
      else {
        h.clock.now += h.ex.budgets.leaseTtlMs;
        assert.equal(h.ex.acquire(), false);
        assert.equal(h.ex.retired, true);
      }
      resume.resolve();
      await pending;
      await h.ex.tickNative();

      assert.equal(previewRefused, rejectPreview === true);
      assert.deepEqual(controls.submitted, []);
      assert.deepEqual(h.ex.nativeState().rules, before);
      for (const table of ['jobs', 'commands', 'locks']) assert.equal(h.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, 0);
      assert.equal(calls, quoteCall);
    } finally {
      resume.resolve();
      await pending;
    }
  }));
}

test('原生持仓规则停发后收到迟到的平仓观测，重启仍按已成交数量平仓', () => fixture(async (h, controls) => {
  h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
  await sample(h);
  await hold(h);
  const [opening] = h.ex.nativeState().jobs;
  assert.ok(opening);
  h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.006' });
  assert.equal((await settle(h, opening.id)).status, 'completed');
  await sample(h);
  const before = h.ex.nativeState().rules;
  assert.deepEqual([before[0]!.phase, before[0]!.held], ['holding', '0.006']);

  h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
  const entered = deferred(), resume = deferred();
  const quote = h.bybit.quote.bind(h.bybit);
  h.bybit.quote = async (...args) => {
    entered.resolve();
    await resume.promise;
    return quote(...args);
  };
  const pending = h.ex.tickNative();
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('应停在平仓盘口读取'))]);
    h.ex.stopSending();
    resume.resolve();
    await pending;
    assert.equal(controls.submitted.length, 1);
    assert.deepEqual(h.ex.nativeState().rules, before);
    assert.deepEqual(h.ex.nativeState().jobs.map(job => job.id), [opening.id]);
  } finally {
    resume.resolve();
    await pending;
    h.bybit.quote = quote;
  }

  controls.restart();
  assert.equal(h.ex.nativeState().rules[0]!.phase, 'holding');
  await sample(h);
  const closing = h.ex.nativeState().jobs.find(job => job.action === 'close');
  assert.ok(closing);
  assert.deepEqual(closing.legs.map(leg => leg.plannedQuantity), ['0.006', '0.006']);
  assert.equal((await settle(h, closing.id)).status, 'completed');
  await sample(h);
  assert.deepEqual(h.ex.nativeState().rules.map(rule => [rule.phase, rule.held, rule.completed]), [['ended', '0', 1]]);
}));

test('墙钟快进 3 秒时，实过 30 秒才在 SQLite 登记持续信号', () => fixture(async (h, controls) => {
  h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
  await sample(h);
  for (let step = 0; step < 4; step++) await sample(h, 5_500);
  h.clock.now += 3_000;
  await sample(h, 5_500);
  assert.equal(controls.monotonicAt, 27_500);
  assert.equal(controls.submitted.length, 0);
  await sample(h, 2_499);
  assert.deepEqual(h.ex.nativeState().jobs, []);
  await sample(h, 1);
  assert.equal(controls.monotonicAt, 30_000);
  const [{ command, session }] = controls.submitted;
  const [rule] = h.ex.nativeState().rules;
  assert.equal(controls.submitted.length, 1);
  assert.equal(rule!.jobId, h.ex.confirmedJob(command.requestId, command.previewId, session));
  assert.equal(rule!.jobId, h.ex.nativeState().jobs[0]!.id);
}));

for (const scenario of ['两腿乱序', '单腿乱序', '没有来源时刻'] as const) {
  test(`盘口${scenario}时清空持续累计，保留两腿来源水位`, () => fixture(async (h, controls) => {
    h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
    await sample(h);
    for (let step = 0; step < 5; step++) await sample(h, 5_000);
    const at25 = h.clock.now;
    controls.rewriteQuote = quote => ({ ...quote, sourceTime: scenario === '没有来源时刻' ? null :
      at25 + (scenario === '两腿乱序' ? -2_000 : quote.venue === 'binance' ? -500 : 100) });
    await sample(h, 2_500);
    assert.match(h.ex.nativeState().rules[0]!.note, scenario === '没有来源时刻' ? /等待两腿可信的交易所来源时间/ : /盘口来源倒序/);
    await sample(h, 100);
    assert.equal(h.ex.nativeState().rules[0]!.observation!.at, at25);
    controls.rewriteQuote = undefined;
    await sample(h, 2_400);
    assert.deepEqual(controls.submitted, []);
    await hold(h);
    assert.equal(controls.submitted.length, 1);
  }));
}

test('两腿重复收包不能完成计时，一腿正常更新且另一腿原报价仍同窗时可继续', () => fixture(async (h, controls) => {
  h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
  await sample(h);
  for (const gap of [5_000, 5_000, 5_000, 5_000, 5_000, 4_000]) await sample(h, gap);
  const lastSource = h.clock.now;
  controls.rewriteQuote = quote => ({ ...quote, sourceTime: lastSource });
  await sample(h, 1_000);
  assert.deepEqual(controls.submitted, []);
  controls.rewriteQuote = quote => quote.venue === 'bybit' ? { ...quote, sourceTime: lastSource } : quote;
  await sample(h, 1);
  assert.equal(controls.submitted.length, 1);
}));

test('持续开仓等待时，按轮询耗时补 5 秒间隔，长一轮仍保持真实报价时限', () => fixture(async (h, controls) => {
  assert.equal(controls.nextPollDelayMs(6_000), 5_000);
  h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
  assert.equal(controls.nextPollDelayMs(2_000), 3_000);
  const passTime = 12 * 500;
  const gap = passTime + controls.nextPollDelayMs(passTime);
  assert.ok(gap >= passTime && gap < DEFAULT_BUDGETS.sendQuoteMaxAgeMs);
  await sample(h);
  for (let step = 1; step <= 5; step++) {
    await sample(h, gap);
    assert.equal(controls.submitted.length, step === 5 ? 1 : 0);
  }
  assert.equal(controls.nextPollDelayMs(2_000), 5_000);
}));

for (const response of ['recovered', 'missing'] as const) {
  test(`受理应答未知时使用原编号核对，回执${response === 'recovered' ? '匹配时登记任务' : '查无时整体回滚'}`, () => fixture(async (h, controls) => {
    controls.receipt = response;
    const start = confirm((await autoPreview(h, 'sustained-30s')).id);
    h.ex.startNative(start, SESSION);
    await sample(h);
    await hold(h);
    const [{ command, session }] = controls.submitted;
    assert.equal(controls.submitted.length, 1);
    assert.deepEqual(controls.lookedUp, [[command.requestId, command.previewId, session]]);
    const view = h.ex.nativeState();
    if (response === 'recovered') {
      assert.equal(view.jobs.length, 1);
      assert.equal(view.rules[0]!.jobId, view.jobs[0]!.id);
      assert.equal(h.ex.confirmedJob(command.requestId, command.previewId, session), view.jobs[0]!.id);
    } else {
      assert.deepEqual(view.jobs, []);
      assert.equal(view.rules[0]!.phase, 'review');
      assert.ok(view.rules[0]!.note.includes(command.requestId));
      assert.equal(h.ex.confirmedJob(command.requestId, command.previewId, session), null);
      for (const table of ['locks', 'commands']) assert.equal(h.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, 0);
    }
    controls.restart();
    assert.equal(h.ex.startNative(start, SESSION).duplicate, true);
    await sample(h);
    assert.deepEqual(h.ex.nativeState().jobs.map(job => job.id), view.jobs.map(job => job.id));
    assert.equal(controls.submitted.length, 1);
  }));
}

test('持续策略登记失败时连同任务与执行回执回滚', () => fixture(async (h, controls) => {
  const plan = await autoPreview(h, 'sustained-30s');
  h.ex.startNative(confirm(plan.id), SESSION);
  h.store.db.exec(`CREATE TEMP TRIGGER reject_progress BEFORE UPDATE ON native_spread_rules
    WHEN json_extract(NEW.json,'$.phase')='working' BEGIN
      SELECT CASE WHEN EXISTS (SELECT 1 FROM commands WHERE job_id=json_extract(NEW.json,'$.pending.jobId'))
        THEN RAISE(ABORT,'模拟规则登记失败') ELSE RAISE(ABORT,'执行回执尚未写入') END;
    END;`);
  await sample(h);
  await hold(h);
  assert.equal(controls.submitted.length, 1);
  assert.deepEqual(h.ex.nativeState().jobs, []);
  const [rule] = h.ex.nativeState().rules;
  assert.deepEqual([rule!.phase, rule!.jobId], ['review', null]);
  assert.match(rule!.note, /模拟规则登记失败/);
  for (const table of ['locks', 'commands', 'jobs']) assert.equal(h.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n, 0);
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE type='job-accepted'").get()!.n, 0);
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM previews WHERE consumed_job IS NOT NULL').get()!.n, 0);
}));

test('两次同版接管都核对了同一在途任务时可继续管理该规则', () => fixture(async (h, controls) => {
  h.ex.startNative(confirm((await autoPreview(h, 'sustained-30s')).id), SESSION);
  await sample(h);
  await hold(h);
  const id = h.ex.nativeState().rules[0]!.jobId!;
  await h.ex.tickJobs();
  assert.equal(h.ex.jobView(id).status, 'running');
  for (let handoff = 0; handoff < 2; handoff++) {
    controls.restart();
    await sample(h);
    const [rule] = h.ex.nativeState().rules;
    assert.deepEqual([rule!.phase, rule!.stopping, rule!.jobId], ['working', false, id]);
  }
  assert.equal((await settle(h, id)).status, 'completed');
  await sample(h);
  assert.deepEqual([h.ex.nativeState().rules[0]!.phase, h.ex.nativeState().rules[0]!.held], ['holding', '0.01']);
}));

const rollback269Source = process.env.TP_NATIVE_ROLLBACK_269_SOURCE;
test('v0.269.2 接管梯度规则仅核对已受理任务，旧版停止后升级不重开', { skip: !rollback269Source && '未设置 TP_NATIVE_ROLLBACK_269_SOURCE' }, async t => {
  assert.ok(rollback269Source);
  assert.equal(JSON.parse(readFileSync(resolve(rollback269Source, 'package.json'), 'utf8')).version, '0.269.2');
  const [executor, rules, store] = await Promise.all(['executor.ts', 'native-spread/rules.ts', 'store.ts']
    .map(file => import(pathToFileURL(resolve(rollback269Source, 'src', file)).href)));
  const legacy: LegacyNative = { createExecutor: executor.createExecutor, createNativeRules: rules.createNativeRules, openStore: store.openStore };
  for (const phase of ['waiting', 'holding', 'working', 'adding']) await t.test(phase, () => fixture(async (h, controls) => {
    const { id } = await h.ex.nativePreview(sustainedLadder, SESSION);
    h.ex.startNative(confirm(id), SESSION);
    if (phase !== 'waiting') {
      await sample(h); await hold(h);
      const job = h.ex.nativeState().jobs[0]!;
      assert.equal((await settle(h, job.id)).status, 'completed');
      if (phase === 'holding') await sample(h);
      if (phase === 'adding') {
        await sample(h);
        assert.equal(h.ex.nativeState().rules[0]!.held, '0.004');
        for (let i = 0; i <= 6; i++) await sample(h, 5_000);
        const next = h.ex.nativeState().rules[0]!.jobId!;
        assert.notEqual(next, job.id);
        assert.equal((await settle(h, next)).status, 'completed');
      }
    }
    assert.equal(h.ex.nativeState().rules[0]!.phase, phase === 'adding' ? 'working' : phase);
    controls.rollback(legacy);
    await sample(h);
    const rule = h.ex.nativeState().rules[0]!;
    assert.equal(rule.phase, phase === 'working' || phase === 'adding' ? 'ended' : 'review');
    assert.equal(rule.positionVerified, false);
    h.ex.stopNative(id);
    controls.restart();
    await sample(h);
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'ended');
    assert.equal(h.ex.nativeState().jobs.length, phase === 'waiting' ? 0 : phase === 'adding' ? 2 : 1);
    if (phase === 'adding') assert.equal(h.ex.nativeState().rules[0]!.positionVerified, false);
  }));
});

const rollbackSource = process.env.TP_NATIVE_ROLLBACK_SOURCE;
test('从 v0.165.0 归档加载原规则和执行器，接管同一 SQLite 后再次升级', { skip: !rollbackSource && '未设置 TP_NATIVE_ROLLBACK_SOURCE' }, async t => {
  assert.ok(rollbackSource);
  assert.equal(JSON.parse(readFileSync(resolve(rollbackSource, 'package.json'), 'utf8')).version, '0.165.0');
  const [executor, rules, store] = await Promise.all(['executor.ts', 'native-spread/rules.ts', 'store.ts']
    .map(file => import(pathToFileURL(resolve(rollbackSource, 'src', file)).href)));
  const legacy: LegacyNative = { createExecutor: executor!.createExecutor, createNativeRules: rules!.createNativeRules, openStore: store!.openStore };
  const closeTicket = { ...manual, action: 'close' } as const;
  const start = async (h: Harness, openStrategy?: NativeOpenStrategyId) => {
    const command = confirm((await autoPreview(h, openStrategy)).id);
    assert.equal(h.ex.startNative(command, SESSION).duplicate, false);
    return command;
  };
  const positions = (h: Harness) => [h.binance.position(SIM_ACCOUNTS.binance, manual.symbol, 'long'), h.bybit.position(SIM_ACCOUNTS.bybit, manual.symbol, 'short')];
  const reduce = async (h: Harness) => {
    assert.deepEqual(positions(h), ['0.01', '0.01']);
    const sent: boolean[] = [];
    for (const venue of [h.binance, h.bybit]) {
      const place = venue.place.bind(venue);
      venue.place = (...args) => { sent.push(args[1].reduceOnly); return place(...args); };
    }
    const plan = await h.ex.nativePreview(closeTicket, SESSION);
    const reply = h.ex.confirm(confirm(plan.id), SESSION);
    const result = await settle(h, reply.job.id);
    assert.equal(result.status, 'completed');
    assert.deepEqual(sent, [true, true]);
    assert.deepEqual(positions(h), ['0', '0']);
  };
  const checkEnded = async (h: Harness, controls: Controls, command: Confirm, jobCount: number) => {
    controls.restart();
    const repeat = h.ex.startNative(command, SESSION);
    assert.equal(repeat.duplicate, true);
    assert.equal(repeat.rule.phase, 'ended');
    assert.deepEqual(h.ex.nativeRequestStatus({ kind: 'auto', previewId: command.previewId, requestId: command.requestId }, SESSION), { state: 'accepted', id: command.previewId });
    await sample(h);
    for (let step = 0; step < 7; step++) await sample(h, 5_000);
    assert.equal(h.ex.nativeState().jobs.length, jobCount);
  };

  await t.test('旧即时规则保留原编号、旧票据及自动执行能力', () => fixture(async (h, controls) => {
    const command = await start(h);
    controls.rollback(legacy);
    assert.equal(h.ex.startNative(command, SESSION).duplicate, true);
    await sample(h);
    const [job] = h.ex.nativeState().jobs;
    assert.equal((await settle(h, job!.id)).status, 'completed');
    await sample(h);
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'holding');
    assert.equal(h.ex.stopNative(command.previewId).phase, 'ended');
    await reduce(h);
    await checkEnded(h, controls, command, 2);
  }));

  for (const phase of ['waiting', 'holding'] as const) {
    await t.test(`${phase} 持续规则在旧版进入人工核对，可停止并接管`, () => fixture(async (h, controls) => {
      const command = await start(h, 'sustained-30s');
      if (phase === 'holding') {
        await sample(h);
        await hold(h);
        assert.equal((await settle(h, h.ex.nativeState().jobs[0]!.id)).status, 'completed');
        await sample(h);
      }
      assert.equal(h.ex.nativeState().rules[0]!.phase, phase);
      controls.rollback(legacy);
      const quoteCalls = h.binance.calls.quote;
      await sample(h);
      for (let step = 0; step < 7; step++) await sample(h, 5_000);
      assert.equal(h.binance.calls.quote, quoteCalls);
      const [review] = h.ex.nativeState().rules;
      assert.deepEqual([review!.phase, review!.held], ['review', phase === 'holding' ? '0.01' : '0']);
      assert.deepEqual(review!.ticket.automation, oldAutomation);
      await assert.rejects(h.ex.nativePreview(closeTicket, SESSION), { code: 'native_owned' });
      assert.equal(h.ex.stopNative(command.previewId).phase, 'ended');
      if (phase === 'holding') await reduce(h);
      await checkEnded(h, controls, command, phase === 'holding' ? 2 : 0);
    }));
  }

  await t.test('旧版核对已发送的开仓工作，结清后按原守卫只减仓', () => fixture(async (h, controls) => {
    const command = await start(h, 'sustained-30s');
    await sample(h);
    await hold(h);
    const id = h.ex.nativeState().jobs[0]!.id;
    await h.ex.tickJobs();
    assert.equal(h.binance.arrived.place, 1);
    assert.equal(h.bybit.arrived.place, 0);
    assert.equal(h.ex.jobView(id).status, 'running');
    controls.rollback(legacy);
    await sample(h);
    const [working] = h.ex.nativeState().rules;
    assert.deepEqual([working!.phase, working!.stopping, working!.jobId], ['working', true, id]);
    await assert.rejects(h.ex.nativePreview(closeTicket, SESSION), { code: 'native_owned' });
    assert.equal((await settle(h, id)).status, 'completed');
    assert.equal(h.binance.arrived.place, 1);
    await sample(h);
    const [ended] = h.ex.nativeState().rules;
    assert.deepEqual([ended!.phase, ended!.held, ended!.jobId], ['ended', '0.01', id]);
    await reduce(h);
    await checkEnded(h, controls, command, 2);
  }));

  await t.test('旧版接管对冲异常，真实人工核对和任务锁跨再次升级保留', () => fixture(async (h, controls) => {
    const command = await start(h, 'sustained-30s');
    await sample(h);
    await hold(h);
    const id = h.ex.nativeState().jobs[0]!.id;
    h.bybit.inject({ operation: 'place', mode: 'reject', times: 10 });
    assert.equal((await settle(h, id)).status, 'attention');
    controls.rollback(legacy);
    await sample(h);
    const [review] = h.ex.nativeState().rules;
    assert.deepEqual([review!.phase, review!.jobId], ['review', id]);
    assert.deepEqual(positions(h), ['0.01', '0']);
    controls.restart();
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'review');
    controls.rollback(legacy);
    assert.equal(h.ex.stopNative(command.previewId).phase, 'ended');
    await assert.rejects(h.ex.nativePreview(closeTicket, SESSION), { code: 'symbol_locked' });
    await checkEnded(h, controls, command, 1);
  }));

  await t.test('旧版对 working 请求停止后立即复升也只结清原任务', () => fixture(async (h, controls) => {
    const command = await start(h, 'sustained-30s');
    await sample(h);
    await hold(h);
    assert.equal((await settle(h, h.ex.nativeState().jobs[0]!.id)).status, 'completed');
    controls.rollback(legacy);
    assert.equal(h.ex.stopNative(command.previewId).stopping, true);
    controls.restart();
    assert.equal(h.ex.nativeState().rules[0]!.stopping, true);
    await sample(h);
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'ended');
    await reduce(h);
    await checkEnded(h, controls, command, 2);
  }));
});

const rollback166Source = process.env.TP_NATIVE_ROLLBACK_166_SOURCE;
test('v0.166.0 与当前执行器双向接管同一 SQLite 的持续规则与已发送任务', { skip: !rollback166Source && '未设置 TP_NATIVE_ROLLBACK_166_SOURCE' }, async t => {
  assert.ok(rollback166Source);
  assert.equal(JSON.parse(readFileSync(resolve(rollback166Source, 'package.json'), 'utf8')).version, '0.166.0');
  const [executor, rules, store] = await Promise.all(['executor.ts', 'native-spread/rules.ts', 'store.ts']
    .map(file => import(pathToFileURL(resolve(rollback166Source, 'src', file)).href)));
  const previous: LegacyNative = { createExecutor: executor!.createExecutor, createNativeRules: rules!.createNativeRules, openStore: store!.openStore };

  async function withVersions(run: (h: Harness, takeOver: (usePrevious: boolean) => void) => Promise<void>) {
    const h = createHarness();
    const previousStore = previous.openStore(h.file);
    let monotonic = 0;
    const advance = h.advance;
    h.advance = ms => { monotonic += ms; advance(ms); };
    function takeOver(usePrevious: boolean) {
      const generation = h.ex.generation;
      h.ex.close();
      const makeExecutor = usePrevious ? previous.createExecutor : createExecutor;
      const makeRules = usePrevious ? previous.createNativeRules : createNativeRules;
      h.ex = makeExecutor({ store: usePrevious ? previousStore : h.store, connectors: [h.binance, h.bybit],
        now: () => h.clock.now,
        nativeRules: (db, hooks) => makeRules(db, { ...hooks, monotonicNow: () => monotonic }),
      });
      assert.equal(h.ex.acquire(), true);
      assert.equal(h.ex.generation, generation + 1);
    }
    try {
      h.binance.setBook(manual.symbol, { bid: '98999', ask: '99000' });
      h.bybit.setBook(manual.symbol, { bid: '99990', ask: '99991' });
      await run(h, takeOver);
    } finally { h.ex.close(); previousStore.close(); h.dispose(); }
  }

  async function start(h: Harness) {
    bindAccounts(h.ex);
    const command = confirm((await autoPreview(h, 'sustained-30s')).id);
    assert.equal(h.ex.startNative(command, SESSION).duplicate, false);
    return command;
  }

  for (const sendOnPrevious of [true, false]) {
    await t.test(sendOnPrevious ? '正式版执行首腿，候选使用原回执接管部分成交' : '候选执行首腿，正式版使用原回执接管部分成交', () => withVersions(async (h, takeOver) => {
      takeOver(!sendOnPrevious);
      const command = await start(h);
      await sample(h);
      await sample(h, 5_000);
      takeOver(sendOnPrevious);
      assert.equal(h.ex.startNative(command, SESSION).duplicate, true);
      assert.deepEqual(h.ex.nativeState().rules.map(rule => [rule.phase, rule.ticket.automation?.openStrategy]), [['waiting', 'sustained-30s']]);
      await sample(h);
      await hold(h);
      const id = h.ex.nativeState().jobs[0]!.id;
      const receipt = h.store.db.prepare("SELECT json_extract(json, '$.requestId') AS requestId, json_extract(json, '$.previewId') AS previewId FROM jobs WHERE id=?").get(id)!;
      h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.006' });
      await h.ex.tickJobs();
      assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 0]);
      assert.deepEqual([h.ex.jobView(id).status, h.ex.jobView(id).locked, h.ex.jobView(id).legs[0]!.filledQuantity], ['running', true, '0.006']);

      takeOver(!sendOnPrevious);
      assert.equal(h.ex.confirmedJob(String(receipt.requestId), String(receipt.previewId), `native-rule:${command.previewId}`), id);
      assert.equal(h.ex.nativeState().rules[0]!.jobId, id);
      const hedged = await settle(h, id);
      assert.deepEqual([hedged.status, hedged.locked, hedged.legs[1]!.filledQuantity], ['completed', false, '0.006']);
      assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 1]);
      await sample(h);
      assert.deepEqual(h.ex.nativeState().rules.map(rule => [rule.phase, rule.held]), [['holding', '0.006']]);

      takeOver(sendOnPrevious);
      h.bybit.setBook(manual.symbol, { bid: '99010', ask: '99012' });
      await sample(h);
      const closing = h.ex.nativeState().jobs.find(job => job.action === 'close')!;
      assert.deepEqual(closing.legs.map(leg => leg.plannedQuantity), ['0.006', '0.006']);
      assert.equal((await settle(h, closing.id)).status, 'completed');
      await sample(h);
      assert.deepEqual(h.ex.nativeState().rules.map(rule => [rule.phase, rule.held]), [['ended', '0']]);
      assert.deepEqual([h.binance.position(SIM_ACCOUNTS.binance, manual.symbol, 'long'), h.bybit.position(SIM_ACCOUNTS.bybit, manual.symbol, 'short')], ['0', '0']);
    }));
  }

  await t.test('未达对冲步长的敞口往返保留原任务和两把合约锁', () => withVersions(async (h, takeOver) => {
    takeOver(true);
    h.bybit.instruments.get(manual.symbol)!.quantityStep = '0.01';
    const command = await start(h);
    await sample(h);
    await hold(h);
    const id = h.ex.nativeState().jobs[0]!.id;
    h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.001' });
    await h.ex.tickJobs();
    takeOver(false);
    assert.equal((await settle(h, id)).status, 'attention');
    await sample(h);
    assert.deepEqual(h.ex.nativeState().rules.map(rule => [rule.phase, rule.jobId]), [['review', id]]);
    takeOver(true);
    assert.equal(h.ex.jobView(id).locked, true);
    assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM locks WHERE job_id=?').get(id)!.n, 2);
    assert.equal(h.ex.stopNative(command.previewId).phase, 'ended');
    await assert.rejects(h.ex.nativePreview({ ...manual, action: 'close', quantity: '0.001' }, SESSION), { code: 'symbol_locked' });
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1, 0]);
  }));
});
