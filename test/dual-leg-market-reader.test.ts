import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMarketReader, type MarketReadConnector, type MarketReadOptions } from '../src/dual-leg/market-reader.ts';
import type { PushedBook } from '../src/dual-leg/pushed-books.ts';
import { SIM_BINDINGS, createSimulatedVenues } from '../src/simulation.ts';

const symbol = 'CLUSDT', start = 1_800_000_000_000;
const binding = SIM_BINDINGS[0];

function fixture(options: Omit<MarketReadOptions, 'connectors' | 'accounts' | 'now'> = {}) {
  const clock = { now: start };
  const now = () => clock.now;
  const { binance } = createSimulatedVenues(now);
  const connector: MarketReadConnector = { venue: 'binance', quote: binance.quote.bind(binance), account: binance.account.bind(binance) };
  const reader = createMarketReader({ connectors: [connector], accounts: [binding], symbols: [symbol], now, ...options });
  return { clock, binance, connector, reader, book: () => reader.book('binance', symbol) };
}

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

test('直连及独立行情服务的 REST 使用原始来源时间，接收较晚的旧价不能覆盖好价', async () => {
  for (const options of [{}, { marketEpoch: () => 'a/1' }]) {
    const { clock, connector, reader, book } = fixture(options);
    const quote = connector.quote;
    let sourceTime = start - 200;
    connector.quote = async (...args) => ({ ...await quote(...args), sourceTime });
    await reader.refreshQuotes();
    assert.deepEqual([book().bid, book().receivedAt, book().sourceAt], ['70', start, sourceTime]);
    clock.now += 500;
    sourceTime--;
    connector.quote = async (...args) => ({ ...await quote(...args), bid: '60', sourceTime });
    await reader.refreshQuotes();
    assert.deepEqual([book().bid, book().receivedAt, book().sourceAt, book().failedAt], ['70', start, start - 200, clock.now]);
    assert.match(book().error ?? '', /更早的盘口/);
  }
});

test('交易所时钟略快时，后到的推送和 REST 仍按原始来源时间排序', async () => {
  for (const options of [{}, { marketEpoch: () => 'a/1' }]) {
    let push: PushedBook | null = null;
    const { clock, connector, reader, book } = fixture({ ...options, pushed: () => push });
    const quote = connector.quote;
    let sourceTime = start + 800, reads = 0;
    connector.quote = async (...args) => { reads++; return { ...await quote(...args), sourceTime }; };
    await reader.refreshQuotes();
    assert.equal(book().sourceAt, start, '有效采样时间仍以较早的接收时间为准');
    clock.now += 3_000;
    sourceTime = start + 400;
    push = { bid: '60', ask: '61', at: sourceTime };
    await reader.refreshQuotes();
    assert.equal(reads, 2, '推送比之前的交易所时间早，本腿回退 REST');
    assert.deepEqual([book().bid, book().receivedAt, book().sourceAt], ['70', start, start]);
    assert.match(book().error ?? '', /更早的盘口/);
    sourceTime = start + 900;
    await reader.refreshQuotes();
    assert.deepEqual([book().sourceAt, book().error], [sourceTime, null]);
  }
});

test('上一轮迟到的 REST 与持仓应答（含失败）不能覆盖新一轮的推送与持仓', async () => {
  for (const fail of [false, true]) {
    let push: PushedBook | null = null;
    const { clock, binance, connector, reader, book } = fixture({ pushed: () => push });
    const slow = gate();
    const account = connector.account, quote = connector.quote;
    connector.quote = async (...args) => {
      const result = await quote(...args);
      await slow.wait;
      if (fail) throw new Error('旧盘口读取失败');
      return result;
    };
    connector.account = async (...args) => {
      const result = await account(...args);
      await slow.wait;
      if (fail) throw new Error('旧持仓读取失败');
      return result;
    };
    const previous = Promise.all([reader.refreshQuotes(), reader.refreshPositions()]);
    clock.now += 100;
    push = { bid: '80', ask: '81', at: clock.now };
    binance.setPosition(binding.accountId, symbol, 'long', '3');
    connector.account = account;
    await Promise.all([reader.refreshQuotes(), reader.refreshPositions()]);
    const fresh = book(), positions = reader.positionsView();
    assert.deepEqual([fresh.bid, fresh.source, positions.accounts[0].long?.[symbol]], ['80', 'pushed', '3']);
    clock.now += 50;
    slow.release();
    await previous;
    assert.deepEqual(book(), fresh);
    assert.equal(reader.header().readAt, push.at);
    assert.deepEqual(reader.positionsView(), positions);
  }
});

test('REST 在读取期间换代时不能把旧应答归给新连接，下一次新读取可恢复', async () => {
  let epoch: string | null = 'a/1';
  const { connector, reader, book } = fixture({ marketEpoch: () => epoch });
  const quote = connector.quote, slow = gate();
  connector.quote = async (...args) => { const result = await quote(...args); await slow.wait; return result; };
  const previous = reader.refreshQuotes();
  epoch = 'a/2';
  slow.release();
  await previous;
  assert.equal(book().bid, null);
  assert.match(book().error ?? '', /连接已切换/);
  connector.quote = quote;
  await reader.refreshQuotes();
  assert.deepEqual([book().bid, book().error], ['70', null]);
  // The IPC client may obtain its first connection while a read is waiting.
  epoch = null;
  connector.quoteCurrent = () => true;
  const connecting = reader.refreshQuotes();
  epoch = 'a/3';
  await connecting;
  assert.equal(book().error, null);
  connector.quoteCurrent = () => false;
  await reader.refreshQuotes();
  assert.match(book().error ?? '', /连接已切换/);
});

test('连接器忽略中止时，盘口与持仓各自按时结束并保留最后的好值', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { clock, connector, reader, book } = fixture({ quoteTimeoutMs: 10, positionsTimeoutMs: 20 });
  await Promise.all([reader.refreshQuotes(), reader.refreshPositions()]);
  const good = book(), position = reader.positionsView().accounts[0];
  const quote = connector.quote, account = connector.account, slow = gate();
  let quoteSignal!: AbortSignal, accountSignal!: AbortSignal;
  connector.quote = async (...args) => { quoteSignal = args[1].signal; await slow.wait; return quote(...args); };
  connector.account = async (...args) => { accountSignal = args[2].signal; await slow.wait; return account(...args); };
  clock.now += 100;
  const started = clock.now, quotes = reader.refreshQuotes(), positions = reader.refreshPositions();
  clock.now += 10;
  t.mock.timers.tick(10);
  await quotes;
  assert.deepEqual([quoteSignal.aborted, accountSignal.aborted], [true, false]);
  assert.deepEqual(book(), { ...good, failedAt: started, error: '读取超过 10 毫秒' });
  clock.now += 10;
  t.mock.timers.tick(10);
  await positions;
  assert.equal(accountSignal.aborted, true);
  assert.deepEqual(reader.positionsView().accounts[0], { ...position, failedAt: clock.now, error: '读取超过 20 毫秒' });
  slow.release();
});

test('P1-19 单进程无 marketEpoch 时，推送流失效或撤销后 slot() 立即标错不返回过期推送盘口', async () => {
  let push: PushedBook | null = { bid: '70.50', ask: '70.55', at: start };
  let isLive = true;
  const pushed = Object.assign(() => push, { live: () => isLive });
  const { reader, book } = fixture({ pushed });
  await reader.refreshQuotes();
  assert.deepEqual([book().bid, book().source, book().error], ['70.50', 'pushed', null]);
  isLive = false;
  assert.match(book().error ?? '', /原盘口来源已失效/);
});

test('P2-8 oldest 计入 sourceAt 防止过期源盘误判新鲜；crossExchange 任一槽位出错时不得继续产出价差与时间戳', async () => {
  const clock = { now: start };
  const now = () => clock.now;
  const { binance, bybit } = createSimulatedVenues(now);
  let bnSourceTime = start - 4_000;
  let byFail = false;
  const connectors: MarketReadConnector[] = [
    { venue: 'binance', quote: async (...args) => ({ ...(await binance.quote(...args)), sourceTime: bnSourceTime }), account: binance.account.bind(binance) },
    { venue: 'bybit', quote: async (...args) => { if (byFail) throw new Error('bybit down'); return { ...(await bybit.quote(...args)), sourceTime: clock.now }; }, account: bybit.account.bind(bybit) },
  ];
  const reader = createMarketReader({ connectors, accounts: [SIM_BINDINGS[0], SIM_BINDINGS[1]], symbols: [symbol], now });
  await reader.refreshQuotes();
  assert.equal(reader.oldest(reader.slot('binance', symbol), reader.slot('bybit', symbol)), start - 4_000, 'oldest 须取 sourceAt 与 receivedAt 较早值');
  const goodCross = reader.crossExchange();
  assert.equal(goodCross.length, 1);
  assert.equal(goodCross[0]!.receivedAt, start - 4_000);
  assert.notEqual(goodCross[0]!.firstOverSecond, null);

  // 任一腿出现错误后，crossExchange 必须立即置空价差与 receivedAt，不复用旧槽位产出过时价差
  clock.now += 500;
  bnSourceTime = clock.now - 100;
  byFail = true;
  await reader.refreshQuotes();
  const erroredCross = reader.crossExchange();
  assert.deepEqual([erroredCross[0]!.firstOverSecond, erroredCross[0]!.secondOverFirst, erroredCross[0]!.receivedAt], [null, null, null]);
});
