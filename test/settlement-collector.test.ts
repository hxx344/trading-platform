import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { createSettlementCollector } from '../src/monitor/settlement-collector.ts';
import { fundingBackfill } from '../src/funding-arb/backfill.ts';
import { buildFundingArbSnapshot } from '../src/funding-arb/snapshot.ts';
import { blankCheckpoint, openSettlementStore, SETTLEMENT_FILE } from '../src/monitor/settlement-store.ts';
import type { FundingHistoryRange, SettledFundingRecord } from '../src/vendor/exchange-funding-history.mjs';
import type { PerpetualFundingReader } from '../src/vendor/perpetual-funding-reader.mjs';
import { perpetualPriceIdentity } from '../src/vendor/perpetual-price-history.ts';
import type { PerpetualMarket, PerpetualQuote } from '../src/vendor/perpetual-stream.mjs';
import { makeTempDir, removeTempDir } from './helpers/temp-dir.ts';

const NOW = Date.UTC(2026, 11, 15), HOUR = 3_600_000, DAY = 24 * HOUR;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(ready => { resolve = ready; });
  return { promise, resolve };
}

function market(exchange = 'binance', symbol = 'BTCUSDT', days = 40): PerpetualMarket {
  return { exchange, symbol, id: exchange + ':' + symbol, base: symbol.replace(/USDT$/, ''), quoteCurrency: 'USDT',
    fundingIntervalHours: 8, nextFundingAt: NOW + 8 * HOUR, listedAt: NOW - days * DAY };
}

function rows(range: FundingHistoryRange, rate = 0.0001): SettledFundingRecord[] {
  const period = 8 * HOUR, records = [];
  for (let time = Math.ceil(range.from / period) * period; time <= range.to; time += period) records.push({ time, rate });
  return records;
}

function fixture(t: TestContext, reader: PerpetualFundingReader) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const dir = makeTempDir('tp-settlements-'), file = join(dir, SETTLEMENT_FILE);
  const quotes = new Map<string, PerpetualQuote>();
  const markets = new Map<string, Map<string, PerpetualMarket>>();
  let now = NOW;
  const open = () => {
    const store = openSettlementStore(file);
    const service = createSettlementCollector({
      store, clock: () => now, reader, cacheLimit: 2, quotes,
      getMarket: (exchange, symbol) => markets.get(exchange)?.get(symbol),
    });
    service.start();
    for (const [exchange, group] of markets) service.catalog(exchange, group);
    return { service, store };
  };
  let active = open();
  async function close() {
    await active.service.stop();
    active.store.close();
  }
  t.after(async () => { await close(); removeTempDir(dir); });
  return {
    file, quotes,
    get service() { return active.service; },
    get store() { return active.store; },
    catalog(exchange: string, contracts: PerpetualMarket[]) {
      const group = new Map(contracts.map(m => [m.symbol, m]));
      markets.set(exchange, group);
      active.service.catalog(exchange, group);
    },
    async restored() {
      for (let i = 0; i < 1_000; i++) {
        if (![...active.service.progress()!.archive!.values()].some(row => row.state === 'pending')) return;
        await turn();
      }
      assert.fail('目录载入未完成');
    },
    async restart() { await close(); active = open(); await this.restored(); },
    advance(ms: number) { now += ms; },
    summary() {
      return fundingBackfill(buildFundingArbSnapshot({ now, monitorRunning: true, monitorQuotes: [] }),
        active.service.progress(), now).total!;
    },
    tick(ms = 1_000) { now += ms; return active.service.collect(); },
    progress(m: PerpetualMarket) { return active.service.progress()!.archive!.get(m.id); },
    saved(m: PerpetualMarket) { return active.store.load(perpetualPriceIdentity(m), m.listedAt ?? null); },
  };
}

for (const known of [true, false]) {
  test((known ? '已知' : '未知') + '上市日，连续空窗保持真实断点并在次日从原窗复查', async t => {
    const m = { ...market(), listedAt: known ? NOW - 12 * DAY : null };
    let limited = true;
    const requests: FundingHistoryRange[] = [];
    const f = fixture(t, async (_m, range) => {
      requests.push(range);
      return rows(range).filter(row => !limited || row.time >= NOW - 4 * DAY);
    });
    f.catalog(m.exchange, [m]);
    await f.tick(0);
    await f.tick();
    await f.tick(61_000);
    await f.restart();
    await f.tick();
    await f.tick();
    assert.partialDeepStrictEqual(f.progress(m)!, { records: 13, boundary: 'limit', covered30d: false });
    assert.equal(f.service.fundingIssues({ venue: 'all', filter: known ? 'new' : 'limit', page: 1 }).total, 1);
    assert.equal(f.service.fundingIssues({ venue: 'all', filter: 'limited', page: 1 }).total, 1);
    assert.equal(f.saved(m)?.state.from, NOW - 4 * DAY);
    limited = false;
    requests.length = 0;
    await f.tick(DAY);
    await f.tick();
    assert.ok(requests.some(range => range.from === NOW - 8 * DAY && range.to === NOW - 4 * DAY));
    assert.equal(f.saved(m)?.state.from, NOW - 8 * DAY);
    assert.equal(f.progress(m)?.boundary, null);
  });
}

test('已识别新代次但尚未轮到首请求，重启后缺失上市日也不重新启用旧档', async t => {
  const f = fixture(t, async (_m, range) => rows(range));
  const m = { ...market(), listedAt: null };
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  assert.equal(f.progress(m)?.records, 13);
  f.catalog(m.exchange, [market()]);
  f.catalog(m.exchange, []);
  await f.restart();
  f.catalog(m.exchange, [m]);
  await f.tick();
  assert.equal(f.progress(m)?.state, 'unavailable');
  assert.equal(f.service.fundingArchive(m.id), undefined);
  assert.equal(f.saved(m)?.state.count, 13);
});

test('长停机在首请求前、在途和失败时撤回完成标志，接回旧档前不重复估时或丢掉旧缺口', async t => {
  const hole = NOW - 10 * DAY;
  let retry = false, missing = true;
  const f = fixture(t, async (_m, range) => {
    if (retry) throw Error('offline');
    return rows(range).filter(row => !missing || row.time !== hole);
  });
  const m = market();
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  for (let i = 0; i < 9; i++) await f.tick();
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: 'listing', records: 120, gap: true });
  f.advance(40 * DAY);
  await f.restart();
  const check = (state: string) => assert.partialDeepStrictEqual(f.progress(m)!, {
    boundary: null, remaining: 32 * DAY, gap: true, records: 120, covered30d: false, state,
  });
  check('waiting');
  retry = true;
  const flight = f.tick();
  check('active');
  await flight;
  check('error');
  retry = false;
  await f.tick(61_000);
  for (let i = 0; i < 7; i++) await f.tick();
  assert.partialDeepStrictEqual(f.progress(m)!, { remaining: 0, boundary: null, deepRemaining: null, gap: true });
  for (let i = 0; i < 5; i++) await f.tick();
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: 'listing', gap: true });
  missing = false;
  await f.tick(DAY);
  await f.tick();
  assert.equal(f.progress(m)?.gap, false);
  assert.equal(f.store.records(f.saved(m)!.id, hole, hole).length, 1);
});

test('长停机后交易所已截短可查历史，旧档缺口保留且不阻塞近期缺口修复', async t => {
  const oldHole = NOW - DAY, newHole = NOW + 39 * DAY;
  let resumed = false, available = false;
  const f = fixture(t, async (_m, range) => rows(range).filter(row => resumed
    ? row.time >= NOW + 10 * DAY && (available || row.time !== newHole)
    : row.time !== oldHole));
  const m = market();
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  assert.ok(f.progress(m)?.gap);
  resumed = true;
  await f.tick(40 * DAY);
  for (let i = 0; i < 12; i++) await f.tick(61_000);
  assert.equal(f.progress(m)?.boundary, 'limit');
  await f.restart();
  const id = f.saved(m)!.id;
  const pendingGaps = f.service.fundingIssues({ venue: 'binance', filter: 'gaps', page: 1 }).items[0].gaps;
  assert.equal(pendingGaps[0].from, newHole);
  assert.equal(pendingGaps.at(-1)?.from, oldHole);
  assert.match(pendingGaps.at(-1)!.reason, /旧档待接回/);
  assert.equal(pendingGaps.at(-1)!.nextAt, null);
  assert.equal(f.store.records(id, newHole, newHole).length, 0);
  available = true;
  await f.tick(HOUR);
  assert.equal(f.store.records(id, newHole, newHole).length, 1);
  assert.equal(f.store.records(id, oldHole, oldHole).length, 0);
  assert.equal(f.progress(m)?.gap, true);
  assert.ok(f.store.repair(id)!.from <= oldHole && f.store.repair(id)!.to >= oldHole);
});

test('Bitget 停机时旧缺口仍在翻页，恢复后从首页修当前缺口', async t => {
  const m = market('bitget'), oldHole = NOW - 37 * DAY, newHole = NOW + 39 * DAY;
  let end = NOW, available = false;
  const pages: number[] = [];
  const reader: PerpetualFundingReader = async () => assert.fail('应当逐页读取');
  reader.bitgetPage = async (_m, _range, cursor) => {
    const page = cursor?.page ?? 1;
    pages.push(page);
    const records = rows({ from: m.listedAt!, to: end }).filter(r =>
      r.time !== oldHole && (available || r.time !== newHole)).reverse().slice((page - 1) * 100, page * 100).reverse();
    const next = records.length === 100 ? { page: page + 1, before: records[0].time } : null;
    return { records, next, coverage: null };
  };
  const f = fixture(t, reader);
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  await f.tick();
  await f.tick(HOUR);
  assert.equal(f.saved(m)?.state.repairPage?.page, 2);
  end += 40 * DAY;
  await f.restart();
  await f.tick(40 * DAY);
  available = true;
  await f.tick(HOUR);
  assert.equal(pages.at(-1), 1);
  assert.equal(f.store.records(f.saved(m)!.id, newHole, newHole).length, 1);
  assert.equal(f.progress(m)?.gap, true);
});

test('有明确条款的合约在上市后首结算宽限期内等待，不把空历史计为读取失败', async t => {
  const m = { ...market(), listedAt: NOW, nextFundingAt: NOW + 4 * HOUR };
  let calls = 0;
  const f = fixture(t, async () => { calls++; return [{ time: NOW + 4 * HOUR, rate: 0 }]; });
  f.catalog(m.exchange, [m]);
  await f.tick(4 * HOUR);
  assert.equal(calls, 0);
  assert.equal(f.progress(m)?.state, 'waiting');
  await f.tick(60_000);
  assert.equal(calls, 1);
  assert.partialDeepStrictEqual(f.progress(m)!, { records: 1, boundary: 'listing' });
});

test('无网页、无行情帧时，单所 510 个合约持续回补至上市，优先持仓并保留热缓存之外的历史', async t => {
  const calls: string[] = [];
  const f = fixture(t, async (m, range) => { calls.push(m.symbol); return rows(range); });
  const contracts = Array.from({ length: 510 }, (_, i) => market('binance', 'T' + i + 'USDT', 7));
  const [first, second, third] = contracts, held = contracts.at(-1)!;
  f.catalog('binance', contracts);
  await f.restored();
  f.service.fundingPriority(new Map([[held.id, 5], [third.id, 4]]));
  for (let i = 0; i < 1_050; i++) await f.tick();
  assert.equal(calls[0], held.symbol);
  assert.equal(new Set(calls).size, contracts.length);
  for (const m of contracts) {
    assert.partialDeepStrictEqual(f.progress(m)!, { boundary: 'listing', remaining: 0, covered30d: false, records: 22 });
  }
  const before = calls.length;
  for (const m of [first, second, third, held, first]) {
    assert.deepEqual(f.service.fundingArchive(m.id, true)?.records, rows({ from: m.listedAt!, to: NOW }));
  }
  assert.equal(calls.length, before, '读取冷合约无需重新请求');
  const added = market('binance', 'NEWUSDT', 1);
  f.catalog('binance', [...contracts, added]);
  await f.tick();
  assert.equal(f.progress(added)?.records, 4);
});

test('同所优先合约不断新增时，普通合约仍能补到上市日', async t => {
  const calls: string[] = [];
  const f = fixture(t, async (m, range) => { calls.push(m.symbol); return rows(range); });
  const solo = market('binance', 'SOLOUSDT', 7);
  for (let i = 0; i < 30; i++) {
    const star = market('binance', 'HOT' + i + 'USDT', 1);
    f.catalog('binance', [solo, star]);
    f.service.fundingPriority(new Map([[star.id, 4]]));
    await f.tick();
  }
  assert.equal(calls[0], 'HOT0USDT');
  assert.partialDeepStrictEqual(f.progress(solo)!, { boundary: 'listing', remaining: 0, records: 22 });
});

test('近月和深回补速度按各自成功提交的查询跨度测速，重启后不沿用旧速度', async t => {
  const f = fixture(t, async (_m, range) => rows(range));
  const m = market('binance', 'ETHUSDT', 80);
  f.catalog(m.exchange, [m]);
  const timing = () => f.service.progress()!.venues.get(m.exchange)!;
  await f.tick(0);
  assert.equal(timing().speed, null);
  await f.tick(10_000);
  await f.tick(10_000);
  assert.equal(timing().speed, 4 * DAY / 10_000);
  assert.equal(timing().deepSpeed, null);
  for (let i = 0; i < 5; i++) await f.tick(10_000);
  assert.equal(f.progress(m)?.remaining, 0);
  for (let i = 0; i < 3; i++) await f.tick(20_000);
  assert.equal(timing().deepSpeed, 4 * DAY / 20_000);
  await f.restart();
  assert.equal(timing().speed, null);
  assert.equal(timing().deepSpeed, null);
});

test('最多三路并行，同主机串行，Hyperliquid 与 Entropy 共享 429 冷却并跨进程重启保留', async t => {
  const gate = deferred<void>(), calls: string[] = [];
  let active = 0, peak = 0, blocked = true;
  const f = fixture(t, async (m, range) => {
    calls.push(m.exchange);
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    if (blocked && m.exchange === 'hyperliquid') throw Object.assign(Error(), { status: 429, retryAfterMs: 120_000 });
    return rows(range);
  });
  const all = [market('hyperliquid', 'BTC'), market('entropy', 'io:BTC'), market(), market('bybit'), market('okx'), market('aster')];
  for (const m of all) f.catalog(m.exchange, [m]);
  await f.restored();
  const pending = f.tick(0);
  await f.tick(1_000);
  assert.equal(calls.length, 3);
  assert.equal(peak, 3);
  assert.equal(calls.filter(id => ['hyperliquid', 'entropy'].includes(id)).length, 1);
  gate.resolve();
  await pending;
  assert.equal(f.progress(all[0])?.state, 'error');
  blocked = false;
  await f.restart();
  await f.tick(60_001);
  await f.tick(1_000);
  for (const m of all.slice(2)) assert.ok(calls.includes(m.exchange), m.exchange + ' 不应被其他场所的限流阻断');
  assert.equal(calls.filter(id => ['hyperliquid', 'entropy'].includes(id)).length, 1);
  await f.tick(60_000);
  await f.tick(1_000);
  await f.tick(1_000);
  assert.ok(f.progress(all[0])!.records > 0);
  assert.ok(f.progress(all[1])!.records > 0);
});

test('分段写入幂等，重启续补超过 32 天，结算时刻自动刷新，长停机先恢复近月再接回原档', async t => {
  const requests: FundingHistoryRange[] = [];
  const f = fixture(t, async (_m, range) => {
    requests.push(range);
    const result = rows(range, 0);
    if (result.length) result.push(result[0]);
    return result;
  });
  const m = market();
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  await f.restart();
  await f.tick();
  assert.equal(requests[1].to, requests[0].from);
  for (let i = 0; i < 8; i++) await f.tick();
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: 'listing', records: 121, covered30d: true });
  await f.tick(8 * HOUR - 9_000);
  assert.equal(requests.length, 10, '发布宽限期内不抢查');
  await f.tick(61_000);
  assert.equal(requests.at(-1)?.from, NOW);
  assert.equal(f.progress(m)?.records, 122);
  await f.restart();
  await f.tick(40 * DAY);
  assert.ok(requests.at(-1)!.from >= NOW + 36 * DAY);
  assert.equal(f.progress(m)?.covered30d, false);
  for (let i = 0; i < 11; i++) await f.tick();
  await f.restart();
  const saved = f.saved(m)!;
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: 'listing', records: 242, covered30d: true, gap: false });
  assert.deepEqual(f.store.records(saved.id, m.listedAt!, NOW + 41 * DAY), rows({ from: m.listedAt!, to: NOW + 40 * DAY + 8 * HOUR }, 0));
  assert.ok(f.service.fundingArchive(m.id, true)!.records[0].time > NOW, '常用窗口仅加载近月');
});

test('换代、上市日变化和下架不会串档，在途返回不得越过目录边界', async t => {
  const late = deferred<SettledFundingRecord[]>();
  let count = 0, signal: AbortSignal | undefined;
  const f = fixture(t, async (_m, range, options) => {
    if (++count === 2) { signal = options?.signal; return late.promise; }
    return rows(range, count / 100);
  });
  const m = market();
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  const pending = f.tick();
  const relisted = { ...m, listedAt: NOW - DAY };
  f.catalog(m.exchange, [relisted]);
  assert.equal(signal?.aborted, true);
  late.resolve(rows({ from: NOW - 8 * DAY, to: NOW - 4 * DAY }, 0.01));
  await pending;
  assert.equal(f.progress(relisted)?.records, 0);
  await f.tick();
  assert.equal(f.service.fundingArchive(m.id)?.records[0].rate, 0.03);
  const changed = { ...relisted, multiplier: 1000 };
  f.catalog(m.exchange, [changed]);
  await f.tick();
  assert.equal(f.service.fundingArchive(m.id)?.records[0].rate, 0.04);
  f.catalog(m.exchange, []);
  await f.tick(9 * HOUR);
  assert.equal(f.progress(m), undefined);
  assert.equal(f.service.fundingArchive(m.id), undefined);
  assert.equal(count, 4);
  assert.equal(f.saved(m)?.state.count, 13);
  assert.equal(f.saved(relisted)?.state.count, 4);
  assert.equal(f.saved(changed)?.state.count, 4);
});

test('归档写失败和重叠页费率冲突均回滚全部新行，原断点可继续重试', async t => {
  let conflict = false;
  const f = fixture(t, async (_m, range) => rows(range).map(row => conflict && row.time === NOW - 4 * DAY ? { ...row, rate: -0.01 } : row));
  const m = market();
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  const saved = f.saved(m)!;
  const db = new DatabaseSync(f.file);
  try {
    db.exec("CREATE TRIGGER fail_cursor BEFORE UPDATE ON settlement_contracts BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await f.tick();
    assert.ok(f.service.progress()?.storageError);
    assert.deepEqual(f.saved(m), saved);
    assert.deepEqual(f.store.records(saved.id, m.listedAt!, NOW), rows({ from: NOW - 4 * DAY, to: NOW }));
    db.exec('DROP TRIGGER fail_cursor');
  } finally { db.close(); }
  conflict = true;
  await f.tick(6_000);
  assert.equal(f.progress(m)?.state, 'error');
  assert.equal(f.saved(m)?.state.from, saved.state.from);
  assert.deepEqual(f.store.records(saved.id, m.listedAt!, NOW), rows({ from: NOW - 4 * DAY, to: NOW }));
  conflict = false;
  await f.restart();
  await f.tick(61_000);
  assert.deepEqual(f.store.records(saved.id, m.listedAt!, NOW), rows({ from: NOW - 8 * DAY, to: NOW }));
});

test('整月查询结束仍识别中间缺口，重启后只补缺失结算，空修复响应不恢复覆盖率', async t => {
  const hole = NOW - DAY, requests: FundingHistoryRange[] = [];
  let missing = true;
  const f = fixture(t, async (_m, range) => {
    requests.push(range);
    return rows(range).filter(row => !missing || row.time !== hole);
  });
  const m = market('binance', 'ZEROUSDT', 32);
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  for (let i = 0; i < 7; i++) await f.tick();
  assert.partialDeepStrictEqual(f.progress(m)!, { covered30d: false, gap: true, records: 96 });
  await f.restart();
  await f.tick(HOUR);
  assert.ok(requests.at(-1)!.from <= hole && requests.at(-1)!.to >= hole);
  assert.partialDeepStrictEqual(f.progress(m)!, { covered30d: false, gap: true, records: 96 });
  missing = false;
  await f.tick(DAY);
  await f.tick();
  assert.partialDeepStrictEqual(f.progress(m)!, { covered30d: true, gap: false, records: 100 });
  assert.ok(f.service.fundingArchive(m.id, true)!.records.some(row => row.time === hole));
});

test('跨页缺口位于前一页的最开头，读到更早的锚点后仍会自动修复', async t => {
  // 第一次从 NOW - 4 天 + 1 分开始，缺失的第一笔直到下一次请求才能获得左锚点。
  const hole = NOW - 4 * DAY + 8 * HOUR;
  let missing = true;
  const f = fixture(t, async (_m, range) => rows(range).filter(row => !missing || row.time !== hole));
  const m = market('binance', 'SEAMUSDT', 8);
  f.catalog(m.exchange, [m]);
  await f.tick(60_000);
  await f.tick();
  await f.tick();
  assert.partialDeepStrictEqual(f.progress(m)!, { gap: true, records: 24 });
  missing = false;
  await f.tick(2 * HOUR);
  assert.partialDeepStrictEqual(f.progress(m)!, { gap: false, records: 25 });
  assert.deepEqual(f.service.fundingArchive(m.id)?.records, rows({ from: m.listedAt!, to: NOW }));
});

const failures = { venue: 'all', filter: 'failed', page: 1 } as const;
const gaps = { venue: 'all', filter: 'gaps', page: 1 } as const;

test('单份重试只提升对应通道，遵守主机冷却、在途互斥、换代和停采，旧凭证不可重放', async t => {
  const m = market(), hold = deferred<void>(), calls: string[] = [];
  const f = fixture(t, async (contract, range) => {
    calls.push(contract.symbol);
    if (calls.length === 1) throw Object.assign(Error('secret/apiKey'), { status: 429, retryAfterMs: 120_000 });
    if (calls.length === 2) await hold.promise;
    return rows(range);
  });
  f.catalog('binance', [m]);
  await f.tick(0);
  const first = f.service.fundingIssues(failures);
  assert.doesNotMatch(JSON.stringify([first, f.saved(m)]), /secret|apiKey|historyIdentity/);
  const failure = first.items[0].failures[0];
  assert.partialDeepStrictEqual(failure, { count: 1, nextAt: NOW + 120_000 });
  assert.match(failure.reason, /限流.*429/);
  const input = { venue: 'binance', symbol: m.symbol, token: failure.token!, requestId: 'one' } as const;
  assert.deepEqual(f.service.retryFunding(input), { queued: true, nextAt: NOW + 120_000 });
  assert.equal(f.service.retryFunding(input).queued, true);
  assert.throws(() => f.service.retryFunding({ ...input, requestId: 'two' }), /变化/);
  assert.equal(f.service.fundingIssues(failures).items[0].failures[0].queued, true);
  const other = market('binance', 'OTHERUSDT');
  f.catalog('binance', [m, other]);
  f.service.fundingPriority(new Map([[other.id, 15]]));
  await f.tick(119_990);
  assert.equal(calls.length, 1);
  const active = f.tick(10);
  assert.deepEqual(calls, [m.symbol, m.symbol]);
  assert.partialDeepStrictEqual(f.summary(), { failed: 1, active: 1 });
  assert.equal(f.service.fundingIssues(failures).items[0].failures[0].token, null);
  assert.throws(() => f.service.retryFunding({ ...input, requestId: 'inflight' }), /变化/);
  await f.tick();
  assert.equal(calls.length, 2);
  hold.resolve();
  await active;
  assert.equal(f.service.fundingIssues(failures).total, 0);
  assert.throws(() => f.service.retryFunding(input), /变化/);
  f.catalog('binance', [{ ...m, listedAt: NOW - DAY }]);
  assert.throws(() => f.service.retryFunding(input), /变化/);
  await f.service.stop();
  assert.throws(() => f.service.retryFunding(input), /暂不可用/);
  assert.throws(() => f.service.fundingIssues(failures), /未运行/);
});

test('失败断点重启、旧档回退与白名单分类，连续次数不按退避上限截断', async t => {
  const m = market();
  const f = fixture(t, async () => { throw new DOMException('secret', 'TimeoutError'); });
  f.catalog('binance', [m]);
  for (let i = 0; i < 12; i++) await f.tick(300_000);
  await f.restart();
  const failure = () => f.service.fundingIssues(failures).items[0].failures[0];
  assert.equal(failure().count, 12);
  assert.match(failure().reason, /超时/);
  const original = failure().token!;
  const db = new DatabaseSync(f.file);
  try {
    db.exec(`UPDATE settlement_contracts SET checkpoint=json_remove(checkpoint,'$.head.reason');
      INSERT INTO settlement_holes VALUES(1,${NOW - DAY},${NOW - HOUR},${NOW});
      DELETE FROM settlement_holes;`);
  } finally { db.close(); }
  await f.restart();
  assert.match(failure().reason, /旧断点/);
  assert.throws(() => f.service.retryFunding({ venue: 'binance', symbol: m.symbol, token: original, requestId: 'a' }), /变化/);
  f.catalog('binance', [{ ...m, listedAt: NOW - DAY }]);
  await f.tick(300_000);
  assert.equal(failure().count, 1);
  assert.notEqual(failure().token, original);
});

test('失败合约按目录去重分页，按需取数不触发网络或把明细加入常规进度', async t => {
  let reads = 0;
  const f = fixture(t, async () => { reads++; throw Error('pagination did not advance'); });
  const batch = Array.from({ length: 12 }, (_, i) => market('binance', 'C' + i + 'USDT'));
  f.catalog('binance', batch.reverse());
  await f.restored();
  for (let i = 0; i < 12; i++) await f.tick();
  const a = f.service.fundingIssues(failures);
  const b = f.service.fundingIssues({ ...failures, page: 2, venue: 'binance' });
  assert.equal(f.summary().failed, a.total);
  assert.equal(a.items.length, 10);
  assert.equal(b.items.length, 2);
  assert.equal(new Set([...a.items, ...b.items].map(r => r.symbol)).size, 12);
  assert.match(a.items[0].failures[0].reason, /分页/);
  assert.equal(f.service.fundingIssues({ ...failures, venue: 'bybit' }).total, 0);
  assert.equal(reads, 12);
  assert.doesNotMatch(JSON.stringify(f.summary()), /USDT|token|分页/);
});

test('正常追溯空读和末笔迟发都不计失败，近期已查的短缺原因与明细一致', async t => {
  const m = market('binance', 'NEWUSDT', 5);
  let empty = false;
  const f = fixture(t, async (_market, range) => empty ? [] : rows(range, 0));
  f.catalog('binance', [m]);
  await f.tick(0);
  empty = true;
  await f.tick();
  assert.partialDeepStrictEqual(f.summary(), { failed: 0, recheck: 1 });
  assert.equal(f.service.fundingIssues({ ...failures, filter: 'recheck' }).total, 1);
  await f.restart();
  empty = false;
  await f.tick(61_000);
  assert.equal(f.summary().shortReasons?.new, 1);
  assert.equal(f.service.fundingIssues({ ...failures, filter: 'new' }).total, 1);
  empty = true;
  await f.tick(8 * HOUR);
  assert.partialDeepStrictEqual(f.summary(), { failed: 0, gaps: 1, recheck: 1 });
  const late = f.service.fundingIssues(gaps).items[0].gaps[0];
  assert.partialDeepStrictEqual(late, { from: NOW + 8 * HOUR, to: NOW + 8 * HOUR, count: 1 });
  assert.match(late.reason, /延迟/);
  empty = false;
  await f.tick(61_000);
  assert.partialDeepStrictEqual(f.summary(), { failed: 0, gaps: 0, recheck: 0 });
});

test('缺口只计缺失时刻，区分修复失败与多次查无，部分补齐后重算剩余笔数', async t => {
  const m = market('binance', 'BTCUSDT', 32), start = NOW - 2 * DAY;
  let mode = 'missing';
  const f = fixture(t, async (_market, range) => {
    if (mode === 'fail') throw Error('fetch failed at private-url');
    return rows(range, 0).filter(r => mode === 'fixed' || r.time < start || r.time > start + 16 * HOUR
      || (mode === 'partial' && r.time === start + 8 * HOUR));
  });
  f.catalog('binance', [m]);
  await f.tick(0);
  for (let i = 0; i < 7; i++) await f.tick();
  const item = () => f.service.fundingIssues(gaps).items[0];
  assert.equal(f.summary().shortReasons?.missing, 1);
  assert.partialDeepStrictEqual(item().gaps[0], { from: start, to: start + 16 * HOUR, interval: 8 * HOUR, count: 3, checks: 0 });
  mode = 'fail';
  await f.tick(HOUR);
  assert.match(item().gaps[0].reason, /读取失败/);
  assert.match(item().failures[0].reason, /网络/);
  mode = 'missing';
  await f.tick(61_000);
  assert.equal(item().gaps[0].checks, 1);
  await f.restart();
  await f.tick(DAY);
  await f.tick();
  assert.match(item().gaps[0].reason, /多次/);
  mode = 'partial';
  await f.tick(DAY);
  await f.tick();
  assert.deepEqual(item().gaps.map(g => [g.from, g.count]), [[start + 16 * HOUR, 1], [start, 1]]);
  mode = 'fixed';
  await f.tick(DAY);
  await f.tick();
  await f.tick();
  assert.equal(f.summary().gaps, 0);
  assert.equal(f.summary().covered30d, 1);
  f.advance(10 * HOUR);
  assert.equal(f.summary().shortReasons?.stale, 1);
  assert.equal(f.service.fundingIssues({ ...failures, filter: 'stale' }).total, 1);
});

test('旧库按缺口两侧真实节奏复原变周期缺笔，分段分页不把右侧查询余量计入', async t => {
  const m = market('binance', 'CHGUSDT', 4);
  const transition = NOW - 32 * HOUR;
  const f = fixture(t, async () => {
    const result = rows({ from: transition, to: NOW });
    for (let time = NOW - 4 * DAY; time < transition; time += HOUR) {
      if ((transition - time) % (9 * HOUR)) result.push({ time: time + 100, rate: 0 });
    }
    return result;
  });
  f.catalog('binance', [m]);
  await f.tick(0);
  const first = () => f.service.fundingIssues(gaps).items[0];
  const page = () => f.service.fundingIssues({ ...gaps, venue: 'binance', symbol: m.symbol, gapPage: 2 }).items[0];
  assert.equal(first().gaps.length, 5);
  assert.equal(first().gapTotal, 7);
  assert.equal(page().gaps.length, 2);
  const db = new DatabaseSync(f.file);
  try { db.exec('DELETE FROM settlement_gap_info'); } finally { db.close(); }
  await f.restart();
  assert.equal(first().gapPages, 2);
  for (const [index, gap] of [...first().gaps, ...page().gaps].entries()) {
    assert.equal(gap.interval, HOUR);
    assert.equal(gap.from, transition - (index + 1) * 9 * HOUR + 100);
    assert.equal(gap.to, gap.from);
    assert.equal(gap.count, 1);
    assert.equal(gap.checks, null);
  }
});

test('跨查询接缝从 8h 改为 1h，左侧真实锚点补齐后撤销首段误判的缺口', async t => {
  const m = { ...market('binance', 'CHANGEUSDT', 32), fundingIntervalHours: 1, nextFundingAt: NOW + HOUR };
  const change = NOW - 4 * DAY + 8 * HOUR;
  const f = fixture(t, async (_m, { from, to }) => {
    const result = [];
    for (let time = Math.ceil(from / HOUR) * HOUR; time <= to; time += HOUR) {
      if (time >= change || time % (8 * HOUR) === 0) result.push({ time, rate: 0 });
    }
    return result;
  });
  f.catalog('binance', [m]);
  await f.tick(0);
  for (let i = 0; i < 7; i++) await f.tick();
  assert.equal(f.progress(m)?.covered30d, true);
  assert.equal(f.service.fundingIssues(gaps).total, 0);
  await f.restart();
  assert.equal(f.progress(m)?.gap, false);
});

test('跨页变周期同时缺一笔，旧推断被准确窗口替换，重启、复查、修复不重复计数', async t => {
  const m = { ...market('binance', 'CHANGEUSDT', 8), fundingIntervalHours: 1, nextFundingAt: NOW + HOUR };
  const missing = NOW - 4 * DAY + 8 * HOUR;
  let fixed = false;
  const f = fixture(t, async (_m, { from, to }) => {
    const result = [];
    for (let time = Math.ceil(from / HOUR) * HOUR; time <= to; time += HOUR) {
      if (time >= missing + 8 * HOUR || (time % (8 * HOUR) === 0 && (time !== missing || fixed))) result.push({ time, rate: 0 });
    }
    return result;
  });
  const list = () => f.service.fundingIssues(gaps).items[0]?.gaps ?? [];
  f.catalog('binance', [m]);
  await f.tick(0);
  assert.equal(list()[0].count, 15);
  await f.tick();
  assert.deepEqual(list().map(g => [g.from, g.to, g.interval, g.count]), [[missing, missing, 8 * HOUR, 1]]);
  await f.restart();
  await f.tick(HOUR + 61_000);
  await f.tick();
  assert.deepEqual(list().map(g => [g.from, g.count, g.checks]), [[missing, 1, 1]]);
  fixed = true;
  await f.tick(DAY);
  await f.tick();
  assert.equal(list().length, 0);
  assert.equal(f.saved(m)!.state.count, f.progress(m)?.records);
});

test('从 1h 改为 8h 后保留条款核实的末段缺口，空复查和头部更新不扩大笔数', async t => {
  const m = market('binance', 'CHANGEUSDT', 4), missing = NOW - 8 * HOUR;
  let fixed = false;
  const f = fixture(t, async (_m, { from, to }) => {
    const result = [];
    for (let time = Math.ceil(from / HOUR) * HOUR; time <= to; time += HOUR) {
      if (time <= NOW - DAY || (time % (8 * HOUR) === 0 && (time !== missing || fixed))) result.push({ time, rate: 0 });
    }
    return result;
  });
  const list = () => f.service.fundingIssues(gaps).items[0]?.gaps.map(g => [g.from, g.to, g.interval, g.count, g.checks]) ?? [];
  f.catalog('binance', [m]);
  await f.tick(0);
  assert.deepEqual(list(), [[missing, missing, 8 * HOUR, 1, 0]]);
  await f.restart();
  await f.tick(HOUR);
  assert.deepEqual(list(), [[missing, missing, 8 * HOUR, 1, 1]]);
  await f.tick(7 * HOUR + 61_000);
  assert.deepEqual(list(), [[missing, missing, 8 * HOUR, 1, 1]]);
  await f.tick(DAY);
  await f.tick();
  assert.deepEqual(list(), [[missing, missing, 8 * HOUR, 1, 2]]);
  fixed = true;
  await f.tick(DAY);
  await f.tick();
  assert.deepEqual(list(), []);
  assert.deepEqual(f.store.records(f.saved(m)!.id, missing, missing), [{ time: missing, rate: 0 }]);
});

test('回翻只延长已知节奏时，远端新行不推翻紧邻四笔与当前条款确定的缺口', async t => {
  const m = market('binance', 'CHANGEUSDT', 8);
  const f = fixture(t, async (_m, { from, to }) => {
    const result = [];
    for (let time = Math.ceil(from / HOUR) * HOUR; time <= to; time += HOUR) {
      if (time <= NOW - 92 * HOUR || time === NOW) result.push({ time, rate: 0 });
    }
    return result;
  });
  const list = () => f.service.fundingIssues(gaps).items[0].gaps.map(g => [g.from, g.to, g.interval, g.count]);
  f.catalog('binance', [m]);
  await f.tick(0);
  assert.deepEqual(list(), [[NOW - 88 * HOUR, NOW - 8 * HOUR, 8 * HOUR, 11]]);
  await f.tick();
  assert.equal(f.progress(m)?.boundary, 'listing');
  assert.deepEqual(list(), [[NOW - 88 * HOUR, NOW - 8 * HOUR, 8 * HOUR, 11]]);
});

test('末段 8h 缺口补齐后仅有三笔，不按之前的 1h 重新报缺', async t => {
  const m = market('binance', 'CHANGEUSDT', 4), missing = NOW - 8 * HOUR;
  let fixed = false;
  const f = fixture(t, async (_m, { from, to }) => {
    const result = [];
    for (let time = Math.ceil(from / HOUR) * HOUR; time <= to; time += HOUR) {
      if (time <= NOW - 16 * HOUR || time === NOW || (fixed && time === missing)) result.push({ time, rate: 0 });
    }
    return result;
  });
  f.catalog('binance', [m]);
  await f.tick(0);
  assert.deepEqual(f.service.fundingIssues(gaps).items[0].gaps.map(g => [g.from, g.count]), [[missing, 1]]);
  fixed = true;
  await f.tick(HOUR);
  assert.deepEqual(f.store.records(f.saved(m)!.id, missing, missing), [{ time: missing, rate: 0 }]);
  assert.equal(f.service.fundingIssues(gaps).total, 0);
});

test('修复页确有连续的 1h 结算时，扣除原 8h 缺口后保留新周期内的真实缺笔', async t => {
  const m = market('binance', 'CHANGEUSDT', 4), start = NOW - 48 * HOUR;
  let repair = false;
  const f = fixture(t, async (_m, range) => {
    if (!repair) return rows(range).filter(r => r.time !== start);
    return Array.from({ length: 8 }, (_, i) => ({ time: start + i * HOUR, rate: 0 }))
      .filter((r, i) => i !== 4 && r.time >= range.from && r.time <= range.to);
  });
  f.catalog('binance', [m]);
  const list = () => f.service.fundingIssues(gaps).items[0]?.gaps.map(g => [g.from, g.interval, g.count]) ?? [];
  await f.tick(0);
  assert.deepEqual(list(), [[start, 8 * HOUR, 1]]);
  repair = true;
  await f.tick(HOUR);
  assert.deepEqual(list(), [[start + 4 * HOUR, HOUR, 1]]);
  await f.restart();
  assert.deepEqual(list(), [[start + 4 * HOUR, HOUR, 1]]);
});

test('修复页两次才补成连续小时，第二次只新增旧时点也能发现中间仍缺一笔', async t => {
  const m = market('binance', 'CHANGEUSDT', 4), start = NOW - 48 * HOUR;
  let pass = 0;
  const f = fixture(t, async (_m, range) => {
    if (range.from !== start) return rows(range).filter(r => r.time !== start && r.time !== start + 8 * HOUR);
    pass++;
    return [0, 1, 2, 3, 5, 6, 7, 8].filter(i => pass > 1 || i % 8 !== 0)
      .map(i => ({ time: start + i * HOUR, rate: 0 }));
  });
  f.catalog('binance', [m]);
  const list = () => f.service.fundingIssues(gaps).items[0]?.gaps.map(g => [g.from, g.interval, g.count]) ?? [];
  await f.tick(0);
  await f.tick(HOUR);
  assert.deepEqual(list(), [[start, 8 * HOUR, 2]]);
  await f.restart();
  await f.tick(DAY);
  await f.tick();
  assert.equal(pass, 2);
  assert.deepEqual(list(), [[start + 4 * HOUR, HOUR, 1]]);
});

test('相邻探测窗失败后手动和自动重试相同时间窗，空窗不清除连续失败', async t => {
  const m = market(), requests: number[] = [];
  const f = fixture(t, async (_m, range) => {
    requests.push(range.from);
    if (range.from < NOW - 8 * DAY) throw Error('offline');
    return rows(range).filter(row => row.time >= NOW - 4 * DAY);
  });
  f.catalog('binance', [m]);
  await f.tick(0);
  await f.tick();
  await f.tick(61_000);
  await f.tick();
  const failure = () => f.service.fundingIssues(failures).items[0].failures[0];
  assert.equal(f.summary().recheck, 0);
  f.service.retryFunding({ venue: 'binance', symbol: m.symbol, requestId: 'retry', token: failure().token! });
  await f.tick(61_000);
  assert.equal(failure().count, 2);
  await f.restart();
  await f.tick(61_000);
  assert.equal(failure().count, 2);
  await f.tick(60_000);
  assert.equal(failure().count, 3);
  assert.deepEqual(requests.slice(-3), Array(3).fill(NOW - 12 * DAY));
});

test('非空应答缺末笔时使用实际刷新时间，首笔未到的其他合约排除在估时之外', async t => {
  const m = market('binance', 'LATEUSDT', 3);
  const pending = { ...market('binance', 'NEWUSDT', 0), nextFundingAt: NOW + 4 * HOUR };
  const f = fixture(t, async (_m, range) => rows(range).filter(r => r.time < NOW));
  f.catalog('binance', [m, market('binance', 'B', 3), market('binance', 'C', 3), pending]);
  await f.restored();
  await f.tick(60_001);
  await f.tick(10_000);
  await f.tick(10_000);
  const late = f.service.fundingIssues(gaps).items.find(i => i.symbol === m.symbol)!;
  assert.equal(late.gaps[0].nextAt, NOW + 60_001 + 300_000);
  assert.equal(late.gaps[0].checks, null);
  assert.ok(f.service.progress()?.venues.get('binance')?.speed);
  assert.partialDeepStrictEqual(f.summary(), { scanned: 3, failed: 0, etaCount: 0, etaMs: null, recentBlocked: 1 });
  assert.equal(f.service.fundingIssues({ ...failures, filter: 'new' }).breakdown?.shortReasons?.new, 3);
});

test('行情重报价不重读归档，周期、上市身份与移除仍即时更新结算表', async t => {
  const f = fixture(t, async (_market, range) => rows(range));
  const m = market();
  f.catalog(m.exchange, [m]);
  await f.tick();
  const read = () => f.service.fundingArchive(m.id)!;
  const first = read();
  assert.equal(first.schedule?.interval, 8 * HOUR);
  const quote: PerpetualQuote = { ...m, historyIdentity: perpetualPriceIdentity(m), bid: 90, ask: 92, last: null, mark: null,
    fundingRate: 0, fundingIntervalHours: 8, nextFundingAt: NOW + 8 * HOUR, sourceTime: NOW, receivedAt: NOW, transport: 'ws' };
  f.quotes.set(m.id, quote);
  assert.equal(read(), first);
  f.quotes.set(m.id, { ...quote, bid: 91 });
  assert.equal(read(), first);
  f.quotes.set(m.id, { ...quote, fundingIntervalHours: 4 });
  assert.equal(read().schedule?.interval, 4 * HOUR);
  f.quotes.set(m.id, { ...quote, fundingIntervalHours: 4, listedAt: NOW - DAY });
  assert.equal(read().schedule?.interval, 8 * HOUR);
  f.quotes.set(m.id, { ...quote, fundingIntervalHours: 1 });
  assert.equal(read().schedule?.interval, HOUR);
  f.quotes.clear();
  assert.equal(read().schedule?.interval, 8 * HOUR);
});

test('近九天没有记录时仍沿用整月推断出的周期，连续读取不重新发布', async t => {
  const f = fixture(t, async () => []);
  const m = { ...market(), fundingIntervalHours: null, nextFundingAt: null };
  const from = NOW - 28 * DAY;
  f.store.commit({ id: 0, identity: perpetualPriceIdentity(m), listedAt: m.listedAt!, host: m.exchange },
    { ...blankCheckpoint(), from, to: NOW, fetched: NOW }, rows({ from, to: from + 2 * DAY }), NOW);
  f.catalog(m.exchange, [m]);
  await f.restart();
  const before = f.service.version();
  for (let i = 0; i < 10; i++) {
    const leg = f.service.fundingArchive(m.id)!;
    assert.equal(leg.records.length, 0);
    assert.equal(leg.schedule?.interval, 8 * HOUR);
  }
  assert.equal(f.service.version(), before);
});

test('read(clone:false) preserves immutable leg reference while default read clones, and verifiedRecords keeps fast path & conflict checks', async t => {
  const f = fixture(t, async (_market, range) => rows(range));
  const m1 = market('binance', 'BTCUSDT');
  const m2 = market('okx', 'BTCUSDT');
  const mkQuote = (m: PerpetualMarket): PerpetualQuote => ({
    ...m, historyIdentity: perpetualPriceIdentity(m), bid: 100, ask: 101, last: null, mark: null,
    fundingRate: 0, fundingIntervalHours: 8, nextFundingAt: NOW + 8 * HOUR, sourceTime: NOW, receivedAt: NOW, transport: 'ws',
  });
  f.quotes.set(m1.id, mkQuote(m1));
  f.quotes.set(m2.id, mkQuote(m2));
  f.catalog(m1.exchange, [m1]);
  f.catalog(m2.exchange, [m2]);
  await f.tick();
  const req = { pairs: [{ base: m1.base, longKey: m1.id, shortKey: m2.id }] };
  const rawA = f.service.read(req, { clone: false });
  const rawB = f.service.read(req, { clone: false });
  assert.equal(rawA.legs[m1.id], rawB.legs[m1.id]);
  const cloned = f.service.read(req);
  assert.notEqual(cloned.legs[m1.id], rawA.legs[m1.id]);
  assert.deepEqual(cloned.legs[m1.id].records, rawA.legs[m1.id].records);
  // Schedule/market updates copy-on-write so previously published leg references stay intact.
  const beforeLen = rawA.legs[m1.id].records.length;
  f.quotes.set(m1.id, { ...m1, historyIdentity: perpetualPriceIdentity(m1), bid: 100, ask: 101, last: null, mark: null,
    fundingRate: 0, fundingIntervalHours: 4, nextFundingAt: NOW + 4 * HOUR, sourceTime: NOW, receivedAt: NOW, transport: 'ws' });
  const after = f.service.read(req, { clone: false });
  assert.equal(rawA.legs[m1.id].records.length, beforeLen);
  assert.notEqual(after.legs[m1.id], rawA.legs[m1.id]);
});

test('整月首采一次提交 32 天，查询复用已校验记录，重启不重拉，缺口仍分段复核', async t => {
  const calls: FundingHistoryRange[] = [];
  const m = market('binance', 'BTCUSDT', 32);
  const missing = NOW - 9 * DAY;
  const reader: PerpetualFundingReader = async (_m, range) => {
    calls.push(range);
    return rows(range).filter(row => calls.length > 1 || row.time !== missing);
  };
  reader.wideHistory = true;
  const f = fixture(t, reader);
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  assert.deepEqual(calls, [{ from: NOW - 32 * DAY, to: NOW }]);
  assert.partialDeepStrictEqual(f.progress(m)!, { remaining: 0, gap: true, covered30d: false, records: 96 });
  const reads = t.mock.method(f.store, 'records');
  const before = f.service.fundingArchive(m.id, true)!;
  assert.equal(f.service.fundingArchive(m.id, true), before);
  assert.equal(reads.mock.callCount(), 0);
  await f.restart();
  await f.tick(1000);
  assert.equal(calls.length, 1);
  await f.tick(HOUR);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].from <= missing && calls[1].to >= missing && calls[1].to - calls[1].from < 4 * DAY);
  assert.partialDeepStrictEqual(f.progress(m)!, { covered30d: true, gap: false, records: 97 });
  assert.equal(before.records.length, 96);
  assert.equal(f.service.fundingArchive(m.id, true)!.records.length, 97);
});

test('扩窗响应左侧被截短时继续追溯，空页复查切回四天，不能直接认定已到上市日', async t => {
  const calls: FundingHistoryRange[] = [], m = market('bybit', 'BTCUSDT', 32);
  const reader: PerpetualFundingReader = async (_m, range) => {
    calls.push(range);
    if (calls.length === 1) return rows(range).filter(row => row.time >= NOW - 3 * DAY);
    return calls.length === 2 ? [] : rows(range);
  };
  reader.wideHistory = true;
  const f = fixture(t, reader);
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  assert.equal(f.saved(m)?.state.from, NOW - 3 * DAY);
  assert.equal(f.progress(m)?.boundary, null);
  await f.tick();
  assert.equal(f.saved(m)?.state.from, NOW - 3 * DAY);
  assert.equal(f.progress(m)?.covered30d, false);
  await f.tick(60_000);
  assert.deepEqual(calls[2], { from: NOW - 7 * DAY, to: NOW - 3 * DAY });
  await f.tick();
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: 'listing', covered30d: true, records: 97 });
});

test('多主机首采在下一秒前补入空位，同主机仍只发一次，短窗口按两段接回', async t => {
  const calls: string[] = [];
  const reader: PerpetualFundingReader = async (m, range) => {
    calls.push(m.exchange);
    return rows(range);
  };
  reader.wideHistory = true;
  const f = fixture(t, reader);
  // First dispatch advances the clock by 200ms. Keep the other listings
  // inside the first window so this test has no older archive work.
  const all = ['binance', 'bybit', 'okx', 'aster', 'lighter'].map(id => market(id, 'BTCUSDT', id === 'lighter' ? 40 : 31));
  all[4].marketId = 21;
  for (const m of all) f.catalog(m.exchange, [m]);
  await f.restored();
  f.advance(200); t.mock.timers.tick(200); await turn();
  assert.equal(calls.length, 3);
  f.advance(200); t.mock.timers.tick(200); await turn();
  assert.equal(new Set(calls).size, 5);
  // The first physical record follows the requested left edge by 8h - 400ms.
  assert.equal(f.progress(all[4])?.remaining, 16 * DAY + 8 * HOUR - 400);
  await f.tick(500);
  assert.equal(calls.length, 5);
  await f.tick(500);
  assert.equal(calls.length, 6);
  assert.ok(all.every(m => f.progress(m)?.covered30d));
});

test('上市后首两笔少于一天也不能跳过，重启从首笔实际记录向前补回 30 天左锚点', async t => {
  const listedAt = NOW - 30 * DAY - 8 * HOUR;
  const m = { ...market('bybit'), listedAt }, calls: FundingHistoryRange[] = [];
  const reader: PerpetualFundingReader = async (_m, range) => {
    calls.push(range);
    return rows(range).slice(calls.length === 1 ? 2 : 0);
  };
  reader.wideHistory = true;
  const f = fixture(t, reader);
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  assert.equal(f.saved(m)?.state.from, listedAt + 16 * HOUR);
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: null, covered30d: false, remaining: 16 * HOUR });
  await f.restart();
  await f.tick();
  assert.deepEqual(calls[1], { from: listedAt, to: listedAt + 16 * HOUR });
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: 'listing', covered30d: true, records: 92 });
});

test('首笔前周期由 4h 变为 8h，归档必须再次探查上市日至真实首笔间的短窗', async t => {
  const anchor = NOW - 30 * DAY, listedAt = anchor - HOUR;
  const m = { ...market('bybit'), listedAt, nextFundingAt: NOW + 4 * HOUR };
  const calls: FundingHistoryRange[] = [];
  const reader: PerpetualFundingReader = async (_m, range) => {
    calls.push(range);
    const data = [];
    if (calls.length > 1 && range.from <= anchor && range.to >= anchor) data.push({ time: anchor, rate: 0.0001 });
    for (let time = anchor + 4 * HOUR; time <= range.to; time += 8 * HOUR) {
      if (time >= range.from) data.push({ time, rate: 0.0001 });
    }
    return data;
  };
  reader.wideHistory = true;
  const f = fixture(t, reader);
  f.catalog(m.exchange, [m]);
  await f.tick(0);
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: null, remaining: 5 * HOUR, covered30d: false });
  await f.tick();
  assert.deepEqual(calls[1], { from: listedAt, to: anchor + 4 * HOUR });
  assert.partialDeepStrictEqual(f.progress(m)!, { boundary: 'listing', covered30d: true, records: 91 });
});
