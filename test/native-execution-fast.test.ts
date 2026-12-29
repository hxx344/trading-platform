import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { createNativeDepth, depthFrame, consumeLevels } from '../src/native-spread/execution-depth.ts';
import { bindAccounts, createHarness, SESSION, settle, START } from './harness.ts';
import { createNativeRules } from '../src/native-spread/rules.ts';
import { ContractError } from '../src/contracts.ts';
import { SIM_ACCOUNTS } from '../src/simulation.ts';
import { mailbox } from '../src/native-spread/wakeup.ts';

const symbol = 'BTCUSDT';
const ticket = { symbol, longVenue: 'binance', shortVenue: 'bybit', quantity: '0.01', action: 'open', slippageBps: 50 } as const;
const timed = { ...ticket, quantity: '0', automation: { timed: {
  totalQuantity: '0.01', maxQuantity: '0.01', intervalSec: 1, spreadPercent: '0.5', maxLegUsdt: '1500',
} } };
const command = (previewId: string) => ({ previewId, requestId: randomUUID(), confirmLive: true as const });
const bn = (u = 10, at = START) => ({ e: 'depthUpdate', E: at, s: symbol, u, b: [['99000','1']], a: [['99001','0.005'],['99002','1']] });
const by = (u = 20, at = START) => ({ topic: 'orderbook.50.' + symbol, ts: at, type: 'snapshot',
  data: { s: symbol, u, seq: u + 1, b: [['99992','0.005'],['99991','1']], a: [['99993','1']] } });
class Socket extends EventTarget {
  close() { this.dispatchEvent(new Event('close')); }
  send() {}
  push(data: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) })); }
}

function feed() {
  const sockets: Socket[] = [];
  const counts = { reads: 0, now: START, bn: 10, by: 20 };
  const depth = createNativeDepth({
    now: () => counts.now,
    socket: () => { const ws = new Socket(); sockets.push(ws); return ws as unknown as WebSocket; },
    fetchImpl: async url => {
      counts.reads++;
      const b = bn(counts.bn);
      return Response.json(url.includes('binance.com') ? { bids: b.b, asks: b.a, lastUpdateId: b.u, E: counts.now }
        : { retCode: 0, result: { ...by(counts.by).data, ts: counts.now } });
    },
  });
  return { sockets, counts, depth, warm() { sockets[0]!.push(bn()); sockets[1]!.push(by()); } };
}

test('整批最差档和成交均价分开计算，缺档、交叉、重放和断档均不参与执行', () => {
  assert.deepEqual(consumeLevels([['100','1'],['101','2']], '2'), { worst: '101', vwap: '100.5' });
  assert.throws(() => consumeLevels([['100','1']], '1.001'), { code: 'price_moved' });
  const frame = depthFrame('bybit', symbol, by(), true)!;
  for (const u of [20,22]) assert.throws(() => depthFrame('bybit', symbol, { ...by(u), type: 'delta' }, true, frame));
  const delta = by(21); delta.type = 'delta'; delta.data.b = [['99992','0']]; delta.data.a = [];
  assert.equal(depthFrame('bybit', symbol, delta, true, frame)!.bids[0]![0], '99991');
  assert.throws(() => depthFrame('bybit', symbol, delta, true));
  for (const defective of [{ ...bn(), s: 'ETHUSDT' }, { ...bn(), a: [] }, { ...bn(), b: [['99005','1']] },
    { ...bn(), a: [['99001','1'],['99001','2']] }]) {
    assert.throws(() => depthFrame('binance', symbol, defective, true));
  }
});

test('执行深度冷热切换、断线撤盘、旧连接迟到和 REST 快照过期', async () => {
  const { sockets, counts, depth, warm } = feed();
  try {
    const pair = () => Promise.all((['binance','bybit'] as const).map(v => depth.read(v, symbol, new AbortController().signal)));
    const cold = await pair(); assert.equal(counts.reads, 2);
    warm();
    const hot = await pair(); assert.equal(counts.reads, 2);
    assert.ok(depth.hot(symbol));
    assert.equal(depth.sweep(hot[0]!, 'buy', '0.01')!.vwap, '99001.5');
    sockets[1]!.push({ ...by(23), type: 'delta' });
    assert.throws(() => depth.verify(hot[1]!));
    sockets[1]!.push(by(24));
    assert.equal(depth.hot(symbol), false);
    await assert.rejects(pair(), { code: 'quote_incomplete' });
    counts.by = 24;
    await pair(); assert.equal(counts.reads, 4);
    counts.now += 1001;
    assert.throws(() => depth.verify(cold[0]!), { code: 'quote_stale' });
    await pair(); assert.equal(counts.reads, 6);
  } finally { depth.close(); }
});

test('分时开仓按两边真实深度取严，预览后回落仍可成交，落盘限价与原请求一致', async () => {
  const { depth, warm, sockets } = feed();
  const h = createHarness({ nativeSpread: true, nativeDepth: depth });
  try {
    bindAccounts(h.ex);
    const plan = await h.ex.nativePreview(timed, SESSION); warm();
    h.ex.startNative(command(plan.id), SESSION); await h.ex.tickNative();
    const job = h.ex.nativeState().jobs[0]!;
    const lower = by(21); lower.data.b = [['99800','0.005'],['99700','1']]; sockets[1]!.push(lower);
    h.binance.inject({ operation: 'place', mode: 'lost-response' });
    const result = await settle(h, job.id);
    assert.equal(result.status, 'completed', result.reason ?? '');
    assert.equal(result.legs[0]!.operation?.limitPrice, '99203.98');
    const event = result.events.find(e => e.type === 'operation-prepared');
    assert.equal(event.limit, result.legs[0]!.operation?.limitPrice);
    assert.equal(event.executionPrices[1].sweep.vwap, '99750');
    assert.equal(event.executionPrices[1].sweep.source, 'ws');
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1,1]);
  } finally { h.ex.close(); h.dispose(); }
});

test('Bybit 签名期间 Binance 卖一突破持仓上限，买一仍符合保护价也拦住首腿', async () => {
  const { depth, sockets, warm } = feed();
  const h = createHarness({ nativeSpread: true, nativeDepth: depth });
  try {
    bindAccounts(h.ex);
    Object.assign(h.binance, { binanceLeverage: {
      async read() { return { leverage: 50, maxNotional: '1005', isolated: false, markPrice: '100000' }; },
      async tiers() { throw Error('额度最初足够'); },
      async lower() { throw Error('不得调整'); },
    } });
    await depth.read('binance', symbol, new AbortController().signal);
    const plan = await h.ex.nativePreview({ ...ticket, longVenue: 'bybit', shortVenue: 'binance' }, SESSION);
    warm();
    const id = h.ex.confirm(command(plan.id), SESSION).job.id;
    const place = h.bybit.place.bind(h.bybit);
    h.bybit.place = (...args) => {
      sockets[0]!.push({ ...bn(11), a: [['101000','1']] });
      return place(...args);
    };
    const result = await settle(h, id);
    assert.equal(result.endCode, 'price_moved', result.reason ?? '');
    assert.match(result.legs[0]!.operation?.note ?? '', /持仓额度/);
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0, 0]);
  } finally { h.ex.close(); h.dispose(); }
});

for (const stage of ['thin', 'spread', 'signed', 'repost'] as const) {
  test('普通分时挂单的两腿主动深度须覆盖整批，' + stage, async () => {
    const { depth, sockets, warm, counts } = feed();
    const h = createHarness({ nativeSpread: true, nativeDepth: depth });
    try {
      bindAccounts(h.ex);
      h.binance.setBook(symbol, { bid: '99000', ask: '99001' });
      const plan = await h.ex.nativePreview({ ...timed,
        automation: { timed: { ...timed.automation.timed, spreadPercent: '0.99' } },
        firstLegMaker: true, makerLeadSide: 'long' }, SESSION);
      warm();
      h.ex.startNative(command(plan.id), SESSION);
      await h.ex.tickNative();
      const id = h.ex.nativeState().jobs[0]!.id;
      const thin = () => sockets[0]!.push({ ...bn(11), a: [['99001', '0.005']] });
      if (stage === 'signed') {
        const place = h.binance.place.bind(h.binance);
        h.binance.place = (...args) => { thin(); return place(...args); };
      } else if (stage === 'repost') {
        await h.ex.tickJobs();
        assert.equal(h.binance.arrived.place, 1);
        h.advance(2100);
        counts.now += 2100;
        h.binance.setBook(symbol, { bid: '98999', ask: '99001' });
        sockets[0]!.push({ ...bn(11, counts.now), b: [['98999', '1']], a: [['99001', '0.005']] });
        sockets[1]!.push(by(21, counts.now));
      } else if (stage === 'spread') {
        sockets[0]!.push({ ...bn(11), a: [['99001', '0.005'], ['99040', '1']] });
      } else thin();
      for (let i = 0; i < 4; i++) await h.ex.tickJobs();
      if (stage === 'repost') assert.equal(h.binance.arrived.cancel, 1);
      assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [stage === 'repost' ? 1 : 0, 0]);
      assert.equal(h.ex.jobView(id).legs[0]!.filledQuantity, '0');
    } finally { h.ex.close(); h.dispose(); }
  });
}

for (const moved of [false, true]) {
  test('空腿挂单加仓签名期间更新深度，' + (moved ? '卖一变化拦住原价' : '同价刷新仍可挂单'), async () => {
    const { depth, sockets, warm } = feed();
    const h = createHarness({ nativeSpread: true, nativeDepth: depth });
    try {
      bindAccounts(h.ex);
      h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'short', '0.03');
      h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'long', '0.03');
      h.binance.setBook(symbol, { bid: '99000', ask: '99001' });
      const pair = (await h.ex.refreshNativePortfolio()).portfolio.pairs[0]!;
      await depth.read('binance', symbol, new AbortController().signal);
      const plan = await h.ex.nativePreview({ ...timed, longVenue: 'bybit', shortVenue: 'binance',
        automation: { timed: { ...timed.automation.timed, spreadPercent: '-2' } },
        firstLegMaker: true, makerLeadSide: 'short', increase: { baselineId: pair.increaseBaselineId!, held: '0.03' } }, SESSION);
      warm();
      h.ex.startNative(command(plan.id), SESSION);
      await h.ex.tickNative();
      const id = h.ex.nativeState().jobs[0]!.id;
      const place = h.binance.place.bind(h.binance);
      h.binance.place = (...args) => {
        sockets[0]!.push({ ...bn(11), a: [[moved ? '99002' : '99001','1']] });
        return place(...args);
      };
      await h.ex.tickJobs();
      assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [moved ? 0 : 1, 0]);
      if (moved) {
        assert.match(h.ex.jobView(id).legs[0]!.operation?.note ?? '', /签名期间可成交价格已变化/);
        assert.equal(h.ex.nativeState().rules[0]!.held, '0');
      } else {
        const lead = [...h.binance.orders.values()][0]!.request;
        assert.deepEqual([lead.side, lead.timeInForce, lead.limitPrice], ['sell', 'gtx', '99001']);
        h.binance.fillResting(lead.clientOrderId, '0.01');
        assert.equal((await settle(h, id)).status, 'completed');
      }
    } finally { h.ex.close(); h.dispose(); }
  });
}

for (const issue of ['thin', 'lost', 'moved', 'account', 'tick'] as const) {
  test('临发撤盘保护 ' + issue + ' 不发送任一腿，零成交不推进分时数量', async () => {
    const { depth, warm, sockets } = feed();
    const h = createHarness({ nativeSpread: true, nativeDepth: depth });
    try {
      bindAccounts(h.ex);
      const plan = await h.ex.nativePreview(timed, SESSION); warm();
      h.ex.startNative(command(plan.id), SESSION); await h.ex.tickNative();
      const job = h.ex.nativeState().jobs[0]!;
      if (issue === 'tick') {
        h.binance.instruments.get(symbol)!.tickSize = '0.1';
      } else if (issue === 'thin') {
        const thin = by(22); thin.data.b = [['99990','0.001']]; sockets[1]!.push(thin);
      } else {
        const place = h.binance.place.bind(h.binance);
        h.binance.place = (...args) => {
          if (issue === 'lost') sockets[1]!.close();
          if (issue === 'moved') { const next = by(21); next.data.b = [['99700','1']]; sockets[1]!.push(next); }
          if (issue === 'account') h.advance(10_001);
          return place(...args);
        };
      }
      const result = await settle(h, job.id);
      assert.equal(result.status, 'failed', result.reason ?? '');
      assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0,0]);
      await h.ex.tickNative();
      const state = h.ex.nativeState();
      assert.equal(state.rules[0]!.held, '0');
      assert.equal(state.rules[0]!.phase, issue === 'tick' ? 'review' : 'waiting');
      if (issue === 'thin') {
        assert.ok('ruleWaiting' in state.jobs[0]!);
        h.ex.stopNative(state.rules[0]!.id);
        assert.equal('ruleWaiting' in h.ex.nativeState().jobs[0]!, false);
      }
    } finally { h.ex.close(); h.dispose(); }
  });
}

test('数量步长不相容时仅允许 FOK，未完全成交不留零头；目录丧失能力时拒发', async () => {
  const h = createHarness({ nativeSpread: true });
  try {
    bindAccounts(h.ex);
    h.bybit.instruments.get(symbol)!.quantityStep = '0.01';
    const plan = await h.ex.nativePreview(ticket, SESSION);
    assert.equal(plan.legs[0]!.nativeLead?.tif, 'fok');
    h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.009' });
    const result = await settle(h, h.ex.confirm(command(plan.id), SESSION).job.id);
    assert.equal(result.endCode, 'lead_unfilled');
    assert.equal(result.legs[0]!.filledQuantity, '0');
    assert.equal(h.bybit.arrived.place, 0);
    const next = await h.ex.nativePreview(ticket, SESSION);
    const id = h.ex.confirm(command(next.id), SESSION).job.id;
    delete h.binance.instruments.get(symbol)!.supportsFok;
    assert.match((await settle(h, id)).reason!, /FOK/);
    assert.equal(h.binance.arrived.place, 1);
    await assert.rejects(h.ex.nativePreview(ticket, SESSION), { code: 'native_fok' });
  } finally { h.ex.close(); h.dispose(); }
});

test('唤醒请求合并，提交后启动，受理、首腿和对冲不等待下一轮；停止后没有后台写入', async () => {
  const queue = mailbox();
  queue.push('a'); queue.push('a'); queue.push('b');
  assert.deepEqual([...queue.drain()], ['a','b']);
  const h = createHarness({ nativeSpread: true });
  const stop = new AbortController();
  const loop = h.ex.nativeLoop({
    stopped: () => stop.signal.aborted,
    async pause(_ms, signal) {
      const combined = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
      if (!combined.aborted) await new Promise<void>(resolve => combined.addEventListener('abort', () => resolve(), { once: true }));
    },
  });
  try {
    bindAccounts(h.ex);
    const cmd = command((await h.ex.nativePreview(timed, SESSION)).id);
    h.ex.startNative(cmd, SESSION); h.ex.startNative(cmd, SESSION);
    for (let i=0; i<200 && h.ex.nativeState().rules[0]!.phase !== 'ended'; i++) await wait(5);
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'ended');
    assert.equal(h.ex.nativeState().jobs.length, 1);
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1,1]);
  } finally { stop.abort(); await loop; h.ex.close(); h.dispose(); }
});

test('首腿发送标记落盘失败时整笔回滚，重启只核对已提交的原号，不重复发送 FOK', async () => {
  const h = createHarness({ nativeSpread: true });
  try {
    bindAccounts(h.ex);
    h.bybit.instruments.get(symbol)!.quantityStep = '0.01';
    const id = h.ex.confirm(command((await h.ex.nativePreview(ticket, SESSION)).id), SESSION).job.id;
    h.store.db.exec("CREATE TRIGGER stop_send BEFORE UPDATE OF state ON operations WHEN NEW.state='sending' BEGIN SELECT RAISE(ABORT, 'disk error'); END;");
    await h.ex.tickJobs();
    assert.match(h.ex.jobView(id).reason!, /disk error/);
    assert.equal(h.binance.calls.place, 0);
    assert.equal(h.store.db.prepare('SELECT 1 FROM operations').get(), undefined);
    assert.equal(h.store.db.prepare("SELECT 1 FROM events WHERE type='operation-prepared'").get(), undefined);
    h.store.db.exec('DROP TRIGGER stop_send');
    h.binance.inject({ operation: 'place', mode: 'lost-response' });
    const place = h.binance.place.bind(h.binance);
    let committed = false;
    h.binance.place = (...args) => {
      const row = h.store.db.prepare("SELECT json FROM operations WHERE state='sending'").get();
      committed = !h.store.db.isTransaction && JSON.parse(String(row?.json)).request.timeInForce === 'fok';
      return place(...args);
    };
    await h.ex.tickJobs();
    assert.ok(committed);
    const operation = h.ex.jobView(id).legs[0]!.operation!;
    assert.equal(operation.state, 'unknown');
    h.clock.now += 60_000;
    assert.ok(h.restart().acquire());
    const result = await settle(h, id);
    assert.equal(result.status, 'completed', result.reason ?? '');
    assert.equal(result.legs[0]!.operation!.clientOrderId, operation.clientOrderId);
    assert.deepEqual([h.binance.calls.place, h.bybit.calls.place], [1,1]);
  } finally { h.ex.close(); h.dispose(); }
});

test('WebSocket 断开时丢弃在途的 REST 响应，独立重读可以恢复', async () => {
  const { depth, sockets, counts } = feed();
  try {
    const read = () => depth.read('binance', symbol, new AbortController().signal);
    const waiting = read();
    sockets[0]!.close();
    await assert.rejects(waiting, { code: 'quote_incomplete' });
    assert.equal((await read()).ask, '99001');
    assert.equal(counts.reads, 2);
  } finally { depth.close(); }
});

test('分时平仓按整批空腿买价反算首腿卖价并向上取整，保持两侧只减仓', async () => {
  const { depth, warm } = feed();
  const h = createHarness({ nativeSpread: true, nativeDepth: depth });
  try {
    bindAccounts(h.ex);
    h.binance.setPosition(SIM_ACCOUNTS.binance, symbol, 'long', '0.01');
    h.bybit.setPosition(SIM_ACCOUNTS.bybit, symbol, 'short', '0.01');
    const plan = await h.ex.nativePreview({ ...ticket, action: 'close', quantity: '0', automation: { timed: {
      totalQuantity: '0.01', maxQuantity: '0.01', intervalSec: 1, spreadPercent: '1.1',
    } } }, SESSION);
    warm();
    h.ex.startNative(command(plan.id), SESSION);
    await h.ex.tickNative();
    const result = await settle(h, h.ex.nativeState().jobs[0]!.id);
    assert.equal(result.status, 'completed', result.reason ?? '');
    assert.equal(result.legs[0]!.operation!.limitPrice, '98905.05');
    assert.equal(h.binance.position(SIM_ACCOUNTS.binance, symbol, 'long'), '0');
    assert.equal(h.bybit.position(SIM_ACCOUNTS.bybit, symbol, 'short'), '0');
  } finally { h.ex.close(); h.dispose(); }
});

test('只有订阅推送唤醒时也能从价差不足推进到成交，重复推送不重复发单', async () => {
  const { depth, warm, sockets } = feed();
  const h = createHarness({ nativeSpread: true, nativeDepth: depth });
  const stop = new AbortController();
  const loop = h.ex.nativeLoop({
    stopped: () => stop.signal.aborted,
    async pause(_ms, signal) {
      const combined = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
      if (!combined.aborted) await new Promise<void>(resolve => combined.addEventListener('abort', () => resolve(), { once: true }));
    },
  });
  try {
    bindAccounts(h.ex);
    const plan = await h.ex.nativePreview(timed, SESSION);
    warm();
    const small = by(21); small.data.b = [['99002','1']]; sockets[1]!.push(small);
    h.ex.startNative(command(plan.id), SESSION);
    for (let i=0; i<200 && !h.ex.nativeState().rules[0]!.observation; i++) await wait(5);
    assert.ok(h.ex.nativeState().rules[0]!.observation);
    assert.equal(h.ex.nativeState().jobs.length, 0);
    await wait(105);
    sockets[1]!.push(by(22)); sockets[1]!.push(by(23));
    for (let i=0; i<200 && h.ex.nativeState().rules[0]!.phase !== 'ended'; i++) await wait(5);
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'ended');
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1,1]);
  } finally { stop.abort(); await loop; h.ex.close(); h.dispose(); }
});

for (const venue of ['binance', 'bybit'] as const) {
  test(venue + ' 空侧撤盘后旧 REST、同序快照不得复活委托，更新完整快照可恢复', async () => {
    const { depth, sockets, counts, warm } = feed();
    const h = createHarness({ nativeSpread: true, nativeDepth: depth });
    try {
      bindAccounts(h.ex);
      const plan = await h.ex.nativePreview(ticket, SESSION);
      warm();
      const id = h.ex.confirm(command(plan.id), SESSION).job.id;
      const read = () => depth.read(venue, symbol, new AbortController().signal);
      if (venue === 'binance') sockets[0]!.push({ ...bn(11, START - 1), a: [] });
      else sockets[1]!.push({ ...by(21, START - 1), data: { ...by(21).data, b: [] } });
      await assert.rejects(read(), { code: 'quote_incomplete' });
      counts.bn++; counts.by++; counts.now++;
      await assert.rejects(read(), { code: 'quote_incomplete' });
      await h.ex.tickJobs();
      assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [0,0]);
      assert.notEqual(h.ex.jobView(id).status, 'completed');
      counts.bn++; counts.by++;
      assert.ok(depth.sweep(await read(), 'buy', '0.01'));
    } finally { h.ex.close(); h.dispose(); }
  });
}

test('同序号冲突、本地连接数达到上限后的 REST 快照倒退都不能覆盖有效盘口', async () => {
  const { depth, sockets, counts } = feed();
  try {
    const read = (s: string) => depth.read('binance', s, new AbortController().signal);
    const request = read(symbol);
    // WS stamp is 1 ms later, but a different book with the same sequence is still a conflict.
    sockets[0]!.push({ ...bn(10, START + 1), a: [['99200', '1']] });
    await assert.rejects(request, { code: 'quote_incomplete' });
    for (let i=0; i<32; i++) await read('COIN' + i + 'USDT');
    const full = await read('OVERUSDT');
    assert.equal(sockets.length, 33);
    counts.bn--;
    assert.equal(await read('OVERUSDT'), full);
  } finally { depth.close(); }
});

test('单边增量不刷新另一侧，账户返回后先取仍有效连接上的最新双边盘口', async () => {
  const { depth, sockets, counts } = feed();
  const h = createHarness({ nativeSpread: true, nativeDepth: depth });
  try {
    bindAccounts(h.ex);
    const delta = by(21, START + 800); delta.type = 'delta'; delta.data.a = [];
    assert.equal(depthFrame('bybit', symbol, delta, true, depthFrame('bybit', symbol, by(), true)!)!.askAt, START);
    const account = h.bybit.account.bind(h.bybit);
    let i = 0;
    h.bybit.account = async (...args) => {
      const value = await account(...args);
      counts.now += 1100;
      h.advance(1100);
      i++;
      sockets[0]!.push(bn(10+i, counts.now)); sockets[1]!.push(by(20+i, counts.now));
      return value;
    };
    const plan = await h.ex.nativePreview(ticket, SESSION);
    assert.equal(plan.legs[0]!.quote.receivedAt, counts.now);
    const result = await settle(h, h.ex.confirm(command(plan.id), SESSION).job.id);
    assert.equal(result.status, 'completed', result.reason ?? '');
    assert.equal(result.events.find(e => e.type === 'operation-prepared').executionPrices[0].sweep.source, 'ws');
  } finally { h.ex.close(); h.dispose(); }
});

const fixed = { ...ticket, automation: { openPercent: '0.5', closePercent: '0.2', rounds: 1, maxLegUsdt: '2500' } };
for (const field of ['minQuantity','minNotional'] as const) {
  test('步长整除仍须覆盖 ' + field + '，门槛在预览后上调也不能留下零头', async () => {
    const h = createHarness({ nativeSpread: true });
    try {
      bindAccounts(h.ex);
      const id = h.ex.confirm(command((await h.ex.nativePreview(ticket, SESSION)).id), SESSION).job.id;
      h.bybit.instruments.get(symbol)![field] = field === 'minQuantity' ? '0.002' : '100';
      assert.equal((await settle(h, id)).status, 'failed');
      assert.equal(h.binance.arrived.place, 0);
      const plan = await h.ex.nativePreview(ticket, SESSION);
      assert.equal(plan.legs[0]!.nativeLead?.tif, 'fok');
      h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.001' });
      const result = await settle(h, h.ex.confirm(command(plan.id), SESSION).job.id);
      assert.equal(result.endCode, 'lead_unfilled');
      assert.equal(h.bybit.arrived.place, 0);
    } finally { h.ex.close(); h.dispose(); }
  });
}

test('普通规则确认后不放宽 FOK，数量步长变化停在复核，不生成任务', async () => {
  const h = createHarness({ nativeSpread: true });
  try {
    bindAccounts(h.ex);
    const hedge = h.bybit.instruments.get(symbol)!;
    hedge.quantityStep = '0.01';
    const plan = await h.ex.nativePreview(fixed, SESSION);
    assert.equal(plan.legs[0]!.nativeLead?.tif, 'fok');
    h.ex.startNative(command(plan.id), SESSION);
    hedge.quantityStep = '0.001';
    await h.ex.tickNative();
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'review');
    assert.equal(h.ex.nativeState().jobs.length, 0);
  } finally { h.ex.close(); h.dispose(); }
});

test('异常 FOK 只成交一半，即使净敞口为零也保留锁并转人工，不再推进规则', async () => {
  const h = createHarness({ nativeSpread: true });
  try {
    bindAccounts(h.ex);
    h.bybit.instruments.get(symbol)!.minQuantity = '0.01';
    const plan = await h.ex.nativePreview({ ...fixed, quantity: '0.02' }, SESSION);
    h.ex.startNative(command(plan.id), SESSION);
    h.bybit.instruments.get(symbol)!.minQuantity = '0.001';
    await h.ex.tickNative();
    const place = h.binance.place.bind(h.binance);
    h.binance.place = (binding, order, opts) => {
      assert.equal(order.timeInForce, 'fok');
      return place(binding, { ...order, timeInForce: 'ioc' }, opts);
    };
    h.binance.inject({ operation: 'place', mode: 'partial', filled: '0.01' });
    const result = await settle(h, h.ex.nativeState().jobs[0]!.id);
    assert.deepEqual(result.legs.map(leg => leg.filledQuantity), ['0.01','0.01']);
    assert.equal(result.status, 'attention'); assert.ok(result.locked);
    await h.ex.tickNative(); await h.ex.tickNative();
    assert.equal(h.ex.nativeState().rules[0]!.phase, 'review');
    assert.deepEqual([h.binance.arrived.place, h.bybit.arrived.place], [1,1]);
  } finally { h.ex.close(); h.dispose(); }
});

test('推送与常规轮询共用节流时间，失败后不紧接着重复拉取账户', async () => {
  let rules!: ReturnType<typeof createNativeRules>, ms = 4990;
  const previews: number[] = [];
  const h = createHarness({ nativeSpread: (db, hooks) => rules = createNativeRules(db, {
    ...hooks, monotonicNow: () => ms, async preview() { previews.push(ms); throw new ContractError(409,'price_moved','changed'); },
  }) });
  try {
    bindAccounts(h.ex);
    const id = h.ex.startNative(command((await h.ex.nativePreview(fixed, SESSION)).id), SESSION).rule.id;
    await rules.tick(new Set([id]));
    ms = 4995; await rules.tick(new Set([id]));
    ms = 5000; await rules.tick();
    ms = 5990; await rules.tick();
    assert.deepEqual(previews, [4990,5990]);
  } finally { h.ex.close(); h.dispose(); }
});

test('更高序号的空侧 REST 即使时间倒退仍撤销已借出盘口，同序补包不能复活', async () => {
  let id = 10, at = START, empty = false;
  const depth = createNativeDepth({ now: () => START, socket: () => { throw Error('REST only'); },
    fetchImpl: async () => Response.json({ lastUpdateId: id, E: at, bids: bn().b, asks: empty ? [] : bn().a }) });
  const read = () => depth.read('binance', symbol, new AbortController().signal);
  try {
    const first = await read();
    id++; at--; empty = true;
    await assert.rejects(read(), { code: 'quote_incomplete' });
    assert.throws(() => depth.latest(first), { code: 'quote_incomplete' });
    assert.throws(() => depth.sweep(first, 'buy', '0.01'), { code: 'quote_incomplete' });
    empty = false; at = START + 1;
    await assert.rejects(read(), { code: 'quote_incomplete' });
    id++;
    assert.equal((await read()).sequence, id);
  } finally { depth.close(); }
});

test('订阅启动帧落后于 REST 时只保留内部基线，直到推送追上且更新', async () => {
  const { depth, sockets } = feed();
  try {
    const rest = await depth.read('bybit', symbol, new AbortController().signal);
    sockets[0]!.push(by(19, START-1));
    assert.equal(depth.latest(rest), rest);
    sockets[0]!.push({ ...by(20), type: 'delta' });
    sockets[0]!.push({ ...by(21), type: 'delta' });
    const current = depth.latest(rest);
    assert.equal(current.sequence, 22);
    assert.equal(depth.sweep(current, 'sell', '0.01')!.source, 'ws');
  } finally { depth.close(); }
});
