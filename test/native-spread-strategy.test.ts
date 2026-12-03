import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { VenueConnector } from '../src/connector.ts';
import { checkQuoteFresh, reject, type Confirm, type Quote } from '../src/contracts.ts';
import { createExecutor, DEFAULT_BUDGETS } from '../src/executor.ts';
import type { NativeOpenStrategyId, NativeTicket } from '../src/native-contracts.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { bindAccounts, createHarness, SESSION, settle, type Harness } from './harness.ts';

const manual = { symbol: 'BTCUSDT', longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10 } as const;
const oldAutomation = { openPercent: '1', closePercent: '0.2', maxLegUsdt: '1100', rounds: 1 };
const confirm = (previewId: string): Confirm => ({ previewId, requestId: randomUUID(), confirmLive: true });

interface Controls {
  restart(): void;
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
  let rules: ReturnType<typeof createNativeRules>;
  const controls: Controls = {
    pause() { rules.resetOpenObservations(); },
    nextPollDelayMs: elapsedMs => rules.nextPollDelayMs(elapsedMs),
    monotonicAt: 0,
    receipt: 'known', submitted: [], lookedUp: [],
    restart() {
      h.ex.close();
      h.ex = createExecutor({ store: h.store, connectors: venues, now: () => h.clock.now, nativeRules(db, hooks) {
        rules = createNativeRules(db, {
          ...hooks,
          monotonicNow: () => controls.monotonicAt,
          async preview(...args) {
            readingPreview = true;
            try {
              const plan = await hooks.preview(...args);
              const long = quoteReads.get(args[0].longVenue), short = quoteReads.get(args[0].shortVenue);
              assert.ok(long && short);
              controls.afterPreview?.();
              return { ...plan, quoteEvidence: [long, short] };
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
          confirmInTransaction(command, session) {
            assert.equal(db.isTransaction, true);
            controls.submitted.push({ command, session });
            const answer = hooks.confirmInTransaction(command, session);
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
  } finally { h.ex.close(); h.dispose(); }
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
    assert.deepEqual(JSON.parse(String(ruleRow.json)).ticket.automation, strategy ? { ...oldAutomation, openStrategy: strategy } : oldAutomation);
    await sample(h);
    if (strategy) await hold(h);
    const jobs = h.ex.nativeState().jobs;
    assert.equal(jobs.length, 1);
    const opening = jobs[0]!;
    assert.deepEqual(opening.legs.map(leg => [leg.orderSide, leg.priceBound]), [['buy', '99000'], ['sell', '99990']]);
    assert.equal(controls.submitted.length, 1);
    const [{ command: submitted, session }] = controls.submitted;
    assert.equal(h.ex.confirmedJob(submitted.requestId, submitted.previewId, session), opening.id);
    assert.equal(h.ex.nativeState().rules[0]!.jobId, opening.id);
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
    await sample(h, 1);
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
