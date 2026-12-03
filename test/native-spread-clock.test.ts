import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Quote } from '../src/contracts.ts';
import { createExecutor, DEFAULT_BUDGETS } from '../src/executor.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { bindAccounts, createHarness, SESSION } from './harness.ts';

const symbol = 'BTCUSDT';
const ticket = {
  symbol, longVenue: 'binance', shortVenue: 'bybit', action: 'open', quantity: '0.01', slippageBps: 10,
  automation: { openStrategy: 'sustained-30s', openPercent: '1', closePercent: '0.2', maxLegUsdt: '1100', rounds: 1 },
};

function fixture() {
  const h = createHarness();
  let elapsed = 0;
  const wallOrigin = h.clock.now;
  const controls = {
    quote: (book: Quote): Quote => book,
    afterPreview: () => {},
    afterBookCheck: () => {},
  };
  h.ex.close();
  h.ex = createExecutor({
    store: h.store, connectors: [h.binance, h.bybit], now: () => h.clock.now,
    nativeRules: (db, hooks) => createNativeRules(db, {
      ...hooks,
      monotonicNow: () => elapsed,
      checkBooks(books) {
        const value = hooks.checkBooks!(books);
        controls.afterBookCheck();
        return value;
      },
      async preview(...args) {
        const plan = await hooks.preview(...args);
        controls.afterPreview();
        return plan;
      },
    }),
  });
  assert.equal(h.ex.acquire(), true);
  bindAccounts(h.ex);
  h.binance.setBook(symbol, { bid: '98999', ask: '99000' });
  h.bybit.setBook(symbol, { bid: '99990', ask: '99991' });
  for (const venue of [h.binance, h.bybit]) {
    const quote = venue.quote.bind(venue);
    venue.quote = async (...args) => controls.quote({ ...await quote(...args), sequence: null });
  }
  function advance(ms: number) { elapsed += ms; h.advance(ms); }
  async function sample(ms: number) { advance(ms); await h.ex.tickNative(); }
  async function sampleThrough(elapsedMs: number) {
    while (elapsed < elapsedMs) await sample(Math.min(5_000, elapsedMs - elapsed));
  }
  return {
    h, controls, wallOrigin, advance, sample, sampleThrough,
    get elapsed() { return elapsed; },
    advanceClocks(wallMs: number, monotonicMs: number) { h.clock.now += wallMs; elapsed += monotonicMs; },
    writes: () => ['jobs', 'commands', 'locks'].map(table => h.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n),
    async start() {
      const preview = await h.ex.nativePreview(ticket, SESSION);
      h.ex.startNative({ previewId: preview.id, requestId: randomUUID(), confirmLive: true }, SESSION);
      await sample(0);
    },
    close() { h.ex.close(); h.dispose(); },
  };
}

test('轮询间墙钟回拨后，单腿重传不会延期至实际 30.5 秒', async t => {
  const f = fixture();
  t.after(f.close);
  await f.start();
  await f.sampleThrough(20_000);
  f.h.clock.now -= 4_500;
  f.controls.quote = book => f.elapsed === 25_000 && book.venue === 'binance' ? { ...book, sourceTime: f.wallOrigin + 20_000 } : book;
  await f.sample(5_000);
  assert.equal(f.h.clock.now - f.wallOrigin, 20_500);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  await f.sample(5_500);
  assert.equal(f.h.clock.now - f.wallOrigin, 26_000);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  assert.equal(f.h.ex.nativeState().rules[0]!.phase, 'waiting');
});

test('墙钟回拨不增加两腿新来源的剩余时效，恢复后可重新累计', async t => {
  const f = fixture();
  t.after(f.close);
  await f.start();
  await f.sampleThrough(20_000);
  f.h.clock.now -= 4_500;
  await f.sample(5_000);
  assert.equal(f.h.clock.now - f.wallOrigin, 20_500);
  await f.sample(6_000);
  assert.deepEqual(f.writes(), [0, 0, 0]);

  f.h.clock.now += 4_500;
  await f.sample(0);
  await f.sampleThrough(60_999);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  await f.sample(1);
  assert.deepEqual(f.writes(), [1, 1, 2]);
});

test('二次预览的来源推进而收包倒退时，不登记任务、受理回执或锁', async t => {
  const f = fixture();
  t.after(f.close);
  await f.start();
  await f.sampleThrough(25_000);
  const observed: number[][] = [];
  f.controls.quote = book => {
    if (observed.length === 2) { f.h.clock.now -= 500; f.advance(100); }
    const receivedAt = f.h.clock.now;
    observed.push([f.elapsed, receivedAt - f.wallOrigin]);
    return { ...book, receivedAt, sourceTime: f.wallOrigin + f.elapsed };
  };
  f.controls.afterPreview = () => f.advance(401);
  await f.sample(5_000);
  assert.deepEqual(observed, [[30_000, 30_000], [30_000, 30_000], [30_100, 29_600], [30_100, 29_600]]);
  assert.equal(f.h.clock.now - f.wallOrigin, 30_001);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  assert.match(f.h.ex.nativeState().rules[0]!.note, /预览期间已失效/);
});

test('二次预览读腿时发生后拨，即使确认前复原且收包未倒序也拒绝受理', async t => {
  const f = fixture();
  t.after(f.close);
  await f.start();
  await f.sampleThrough(25_000);
  const received: number[] = [];
  f.controls.quote = book => {
    if (received.length === 2) { f.advance(5_000); f.h.clock.now -= 4_500; }
    const receivedAt = f.h.clock.now;
    received.push(receivedAt - f.wallOrigin);
    return { ...book, sourceTime: receivedAt, receivedAt };
  };
  f.controls.afterPreview = () => { f.h.clock.now += 4_500; };
  await f.sample(5_000);
  assert.deepEqual(received, [30_000, 30_000, 30_500, 30_500]);
  assert.equal(f.h.clock.now - f.wallOrigin, f.elapsed);
  assert.equal(f.elapsed, 35_000);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  assert.match(f.h.ex.nativeState().rules[0]!.note, /预览期间已失效/);
});

test('重复不刷新有效期，其较新的收包时刻仍用于拒绝下一条倒退收包', async t => {
  const f = fixture();
  t.after(f.close);
  await f.start();
  await f.sampleThrough(25_000);
  f.controls.quote = book => ({ ...book, sourceTime: f.wallOrigin + 25_000 });
  await f.sample(2_500);
  f.controls.quote = book => ({ ...book, receivedAt: f.wallOrigin + 26_000 });
  await f.sample(2_500);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  assert.match(f.h.ex.nativeState().rules[0]!.note, /收包时间倒退/);
});

for (const beyondLimit of [0, 1]) {
  test(`原生受理在原报价最后有效毫秒后 ${beyondLimit} 毫秒的边界`, async t => {
    const f = fixture();
    t.after(f.close);
    await f.start();
    await f.sampleThrough(25_000);
    f.controls.afterPreview = () => f.advance(DEFAULT_BUDGETS.sendQuoteMaxAgeMs + beyondLimit);
    await f.sample(5_000);
    assert.deepEqual(f.writes(), beyondLimit === 0 ? [1, 1, 2] : [0, 0, 0]);
  });
}

test('原生规则在确认事务最后一次报价校验跨过有效期时仍拒绝受理', async t => {
  const f = fixture();
  t.after(f.close);
  await f.start();
  await f.sampleThrough(25_000);
  let checks = 0;
  f.controls.afterPreview = () => {
    f.advance(DEFAULT_BUDGETS.sendQuoteMaxAgeMs);
    f.controls.afterBookCheck = () => { if (++checks === 2) f.advance(1); };
  };
  await f.sample(5_000);
  assert.equal(checks, 2);
  assert.deepEqual(f.writes(), [0, 0, 0]);
});

for (const [wallMs, monotonicMs] of [[0, 0], [1, 1], [500, 500], [1, 0], [0, 1]] as const) {
  test(`原生规则首笔写入前墙钟前进 ${wallMs} 毫秒、单调钟前进 ${monotonicMs} 毫秒`, async t => {
    const f = fixture();
    t.after(f.close);
    await f.start();
    await f.sampleThrough(25_000);

    const db = f.h.store.db;
    const prepare = db.prepare.bind(db);
    let reachedInsert = false;
    f.controls.afterPreview = () => {
      f.advance(DEFAULT_BUDGETS.sendQuoteMaxAgeMs);
      t.mock.method(db, 'prepare', (sql: string) => {
        const statement = prepare(sql);
        if (!reachedInsert && sql.startsWith('INSERT INTO jobs(')) {
          assert.equal(db.isTransaction, true);
          reachedInsert = true;
          f.advanceClocks(wallMs, monotonicMs);
        }
        return statement;
      });
    };
    await f.sample(5_000);

    assert.equal(reachedInsert, true);
    assert.deepEqual([f.h.clock.now - f.wallOrigin, f.elapsed], [40_000 + wallMs, 40_000 + monotonicMs]);
    const accepted = wallMs === 0 && monotonicMs === 0;
    assert.deepEqual(f.writes(), accepted ? [1, 1, 2] : [0, 0, 0]);
    assert.equal(f.h.ex.nativeState().rules[0]!.phase, accepted ? 'working' : 'waiting');
    if (accepted) {
      assert.equal(db.prepare('SELECT created_at FROM jobs').get()!.created_at, f.wallOrigin + 40_000);
      assert.equal(db.prepare('SELECT accepted_at FROM commands').get()!.accepted_at, f.wallOrigin + 40_000);
    }
  });
}

test('正常连接换代沿用原入口，从新代次观察满 30 秒才受理', async t => {
  const f = fixture();
  t.after(f.close);
  await f.start();
  await f.sampleThrough(25_000);
  f.h.binance.connectionGeneration++;
  await f.sample(5_000);
  await f.sampleThrough(59_999);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  await f.sample(1);
  assert.deepEqual(f.writes(), [1, 1, 2]);
});

for (const reconnect of [false, true]) {
  test(`墙钟回校准后${reconnect ? '行情换代' : '保持同代'}，6 秒采样可重新累计`, async t => {
    const f = fixture();
    t.after(f.close);
    f.h.clock.now += 4_500;
    f.controls.quote = book => ({ ...book, sourceTime: f.wallOrigin + f.elapsed });
    await f.start();
    await f.sample(6_000);
    await f.sample(6_000);
    f.h.clock.now -= 4_500;
    if (reconnect) f.h.binance.connectionGeneration++;
    await f.sample(0);
    for (let frame = 0; frame < 5; frame++) {
      await f.sample(6_000);
      assert.deepEqual(f.writes(), [0, 0, 0]);
    }
    await f.sample(5_999);
    assert.deepEqual(f.writes(), [0, 0, 0]);
    await f.sample(1);
    assert.deepEqual(f.writes(), [1, 1, 2]);
  });
}

test('校准后换代也不会把断点前未见过的报价作为新窗口起点', async t => {
  const f = fixture();
  t.after(f.close);
  const quote = (book: Quote) => ({ ...book, sourceTime: f.wallOrigin + f.elapsed });
  f.controls.quote = quote;
  f.h.clock.now += 4_500;
  await f.start();
  await f.sample(6_000);
  f.advance(6_000);
  f.h.clock.now -= 4_500;
  await f.sample(0);
  f.h.binance.connectionGeneration++;
  f.h.bybit.connectionGeneration++;
  f.controls.quote = book => ({ ...book, sourceTime: f.wallOrigin + 11_000, receivedAt: f.wallOrigin + 15_500 });
  await f.sample(6_000);
  assert.match(f.h.ex.nativeState().rules[0]!.note, /校准后的两腿新盘口/);
  f.controls.quote = quote;
  for (let frame = 0; frame < 5; frame++) await f.sample(6_000);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  await f.sample(6_000);
  assert.deepEqual(f.writes(), [1, 1, 2]);
});

test('连续采样含小幅双钟误差，30 秒门槛沿用实际经过时间', async t => {
  const f = fixture();
  t.after(f.close);
  f.controls.quote = book => ({ ...book, sourceTime: f.wallOrigin + f.elapsed });
  await f.start();
  for (const adjustment of [-5, 3, -7, -3]) {
    f.h.clock.now += adjustment;
    await f.sample(6_000);
  }
  await f.sample(5_999);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  await f.sample(1);
  assert.deepEqual(f.writes(), [1, 1, 2]);
});

test('200 毫秒校准恢复慢轮询，换代重放不能给新窗口起算', async t => {
  const f = fixture();
  t.after(f.close);
  const fresh = (book: Quote) => ({ ...book, sourceTime: f.wallOrigin + f.elapsed });
  f.controls.quote = fresh;
  f.h.clock.now += 200;
  await f.start();
  f.h.clock.now -= 200;
  await f.sample(9_841);
  await f.sample(9_841);
  assert.match(f.h.ex.nativeState().rules[0]!.note, /校准后的两腿新盘口/);

  f.h.binance.connectionGeneration++;
  f.controls.quote = book => book.venue === 'binance' ? { ...book, sourceTime: f.wallOrigin + 20_000 } : fresh(book);
  await f.sample(1_318);
  assert.match(f.h.ex.nativeState().rules[0]!.note, /校准后的两腿新盘口/);
  assert.deepEqual(f.writes(), [0, 0, 0]);

  f.controls.quote = fresh;
  await f.sample(1);
  for (let frame = 0; frame < 3; frame++) await f.sample(9_841);
  await f.sample(476);
  assert.deepEqual(f.writes(), [0, 0, 0]);
  await f.sample(1);
  assert.deepEqual(f.writes(), [1, 1, 2]);
});
