import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { OrderRejected } from '../src/crossex/client.ts';
import { D } from '../src/crossex/guards.ts';
import { advanceKoruFok, applyKoruFill } from '../src/crossex/koru-settlement.ts';
import { flat, openLedger } from '../src/crossex/ledger.ts';
import type { Quote } from '../src/crossex/market.ts';
import { legacyKoruPair } from '../src/crossex/pair.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';
import type { BalanceStrategy, Intent, Trade, Venue } from '../src/crossex/types.ts';
import { koruPositionHistory, withPositionEvidence } from './crossex-positions-fixture.ts';

async function manual(t: TestContext, action: 'open' | 'close', strategy: BalanceStrategy, wait?: '同批成交' | '缺首腿原单') {
  const dir = mkdtempSync(join(tmpdir(), 'koru-manual-veto-'));
  let at = Date.now(), seq = 0;
  const subject = 'balance-session', sends: Intent[] = [], trades: Trade[] = [];
  const positions = flat();
  const positionHistory = wait && koruPositionHistory();
  const quote = (venue: Venue): Quote => ({
    venue, at, bid: '10', ask: '10.01', bids: [['10', '100']], asks: [['10.01', '100']],
    mark: '10', markAt: at, capacity: null, capacityAt: at, capacityError: null, error: null,
    funding: '0', nextFunding: at + 90000, ruleAt: at,
    rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
      defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
  });
  const hooks = { beforeReject: async () => {}, openOnRead: 0, page: async () => [] as unknown[], failedWrites: 0 };
  const options: ServiceOptions = {
    dir, assertWriter() {
      if (hooks.failedWrites > 0) { hooks.failedWrites--; throw new Error('模拟写入失败'); }
    }, now: () => at, holdLocks: async () => ({ release() {} }),
    async pause(ms) { at += ms; },
    market: { async read(short) { return { gate: quote('GATE'), short: quote(short) }; } },
    clientFactory: (_creds, _fetch, guard) => ({
      async account(watch) {
        if (hooks.openOnRead > 0 && --hooks.openOnRead === 0 && watch && 'capture' in watch) {
          const { text, venue, side, qty } = sends[0];
          watch.capture([{ user_id: '42', order_id: '22', text, side, symbol: venue + '_FUTURE_KORU_USDT',
            qty, state: 'OPEN', executed_qty: '0', update_time: String(at) }], false);
          watch.openOrdersDone();
        }
        return (positionHistory?.read ?? withPositionEvidence)({
          uid: '42', at, positions: { ...positions }, openOrders: [], risks: {}, openBlocked: null,
          leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, equity: '10000', available: '9000', initialMargin: '1000',
        });
      },
      async history() { return { orders: [], trades: [...trades] }; },
      async historyPage(kind, venue, _page, _symbol, capture) {
        const rows = kind === 'trades' && venue === 'BINANCE' ? await hooks.page() : [];
        capture?.(rows);
        return { rows: [], rawCount: rows.length, foreignVenueCount: 0, nonKoruCount: 0,
          headers: { total: null, offset: null, limit: null, headerInvalid: false, hasContentRange: false } };
      },
      async place(intent) {
        try { guard!(); } catch { throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出'); }
        sends.push(intent);
        await hooks.beforeReject();
        throw new OrderRejected('交易所拒绝');
      },
      async lookup() { return null; },
      async proveMissing() { assert.fail(); }, async setLeverage() { assert.fail(); },
    }),
  };
  let service = openCrossEx(options);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const connect = () => service.command('setup', { confirm: true, requestId: 'connect-' + ++seq,
    bindingVersion: service.readonlyState().bindingVersion, credentials: { key: 'test-key-' + seq, secret: 'test-secret' } }, subject);
  await connect();
  service.close();
  if (!wait) Object.assign(positions, action === 'open' ? { GATE: '5', BINANCE: '-3' } : { GATE: '3', BINANCE: '-5' });
  const book = openLedger(dir, () => {});
  try {
    book.update(s => {
      s.activePair = legacyKoruPair('BINANCE');
      s.owned = { ...positions };
      s.inBatch = true;
      s.job = {
        id: 'residual', status: 'review', done: wait ? '0' : '3', startOwned: '0', batches: wait ? 0 : 1, pending: null, nextAt: null,
        message: '核对残腿', createdAt: at, updatedAt: at, validUntil: at + 86_400_000, lastOrders: [],
        plan: { action, short: 'BINANCE', qty: '5', slice: '5', intervalSec: 15, spreadBps: '-50',
          slippageBps: '10', capital: '10000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0' },
      };
      if (positionHistory) {
        // 回放旧账本同一批次的两笔全成，空腿只发首片 3 股，剩余 2 股待补。
        const batch = randomUUID();
        for (const [venue, side, qty, text, id] of [
          ['GATE', 'BUY', '5', 'koru-f-' + batch, '11'],
          ['BINANCE', 'SELL', '3', 'koru-h-' + batch + '-0123456789abcdef', '12'],
        ] as const) {
          const order = { venue, side, qty, text, id, at, tif: 'FOK' as const, price: '10', reduceOnly: false,
            filled: qty, average: '10', terminal: true, status: 'FILLED' };
          const filled = new D(qty);
          const next = side === 'BUY' ? qty : '-' + qty;
          positionHistory.fill(venue, positions[venue], next, at);
          positions[venue] = next;
          applyKoruFill(s, venue, side, filled);
          advanceKoruFok(s.job, s.owned, order, filled, at);
          if (venue !== 'GATE' || wait !== '缺首腿原单') s.job.lastOrders.unshift(order);
        }
        assert.deepEqual(s.owned, positions);
      }
    });
  } finally { book.close(); }
  service = openCrossEx(options);
  const restart = () => { service.close(); service = openCrossEx(options); };
  async function attempt() {
    const { previewId } = await service.balancePreview({ strategy, slippageBps: '10' }, subject);
    return service.command('balance', { requestId: 'balance-' + ++seq, confirm: true, previewId }, subject);
  }
  async function report(early: boolean) {
    const { venue, side, text, price, qty } = sends[0];
    trades.push({ venue, side, text: early ? undefined : text, price, qty, at: ++at, orderId: '22', id: '333' });
    try { await service.state('BINANCE', subject, { history: true }); }
    finally { trades.length = 0; }
  }
  async function verify() {
    await assert.rejects(attempt(), /未决|待核|拒绝/);
    assert.equal(sends.length, 1);
    const state = service.readonlyState();
    assert.equal(state.job?.pending?.text, sends[0].text);
    assert.equal(state.job?.status, 'review');
    assert.equal(state.job.done, '3');
    assert.deepEqual(state.owned, positions);
    restart();
    assert.equal(service.readonlyState().job?.pending?.text, sends[0].text);
  }
  return { hooks, sends, attempt, connect, restart, report, verify, now: () => at,
    resume: () => service.command('control', { confirm: true, jobId: 'residual', requestId: 'resume-' + ++seq,
      action: 'resume-hedge', uid: '42', residualQty: '2', revision: service.readonlyState().revision }, subject),
    state: () => service.readonlyState(),
    history: () => service.history({ view: 'trades', refresh: true }, subject) };
}

test('CX-VETO-MANUAL 双写失败后重启，空读和旧仓不得放行手动续等或一键平衡', async t => {
  for (const strategy of ['hedge', 'reduce'] as const) await t.test(strategy, async t => {
    const f = await manual(t, 'open', strategy, '同批成交');
    await assert.rejects(f.attempt(), /交易所拒绝/);
    assert.equal(f.state().job?.pending, null);
    f.hooks.failedWrites = 2;
    await f.report(false).catch(error => assert.match(error.message, /模拟写入失败|落盘/));
    assert.equal(f.hooks.failedWrites, 0);
    f.restart();
    await assert.rejects(f.resume(), /当前状态不能继续等价差补对冲|待核|未决/);
    await f.verify();
  });
});

test('KORU 手动继续等价差确认时一次原号挂单须停发，无反证仍可续等', async t => {
  for (const hit of [true, false]) await t.test(hit ? '原号挂单' : '空页', async t => {
    const f = await manual(t, 'open', 'hedge', '同批成交');
    await assert.rejects(f.attempt(), /交易所拒绝/);
    if (hit) {
      f.hooks.openOnRead = 1;
      await assert.rejects(f.resume(), /变化|待核|未决/);
      await f.verify();
    } else {
      await f.resume();
      assert.equal(f.state().job?.status, 'running');
      assert.equal(f.sends.length, 1);
    }
  });
  await t.test('空页但缺首腿原单', async t => {
    const f = await manual(t, 'open', 'hedge', '缺首腿原单');
    await assert.rejects(f.attempt(), /交易所拒绝/);
    await assert.rejects(f.resume(), { status: 409, message: /首腿原单与本批补对冲记录不符/ });
    assert.equal(f.state().job?.status, 'review');
    assert.equal(f.state().job?.done, '3');
    assert.equal(f.sends.length, 1);
  });
});

test('CX-VETO-UID 同一 UID 换凭据并重启后仍能按旧拒单号否决重复卖出', async t => {
  const f = await manual(t, 'open', 'hedge');
  await assert.rejects(f.attempt(), /交易所拒绝/);
  await f.connect();
  f.restart();
  await f.report(false);
  await f.verify();
});

test('KORU 手动只减预览或确认阶段仅一次看到原号挂单，后续空读不能放行', async t => {
  for (const read of [1, 2]) await t.test(read === 1 ? '预览' : '确认', async t => {
    const f = await manual(t, 'open', 'reduce');
    await assert.rejects(f.attempt(), /交易所拒绝/);
    f.hooks.openOnRead = read;
    await assert.rejects(f.attempt(), /账户或任务.*请重新预览/);
    assert.equal(f.hooks.openOnRead, 0);
    await f.verify();
  });
});

test('KORU 换凭据前的在途历史分页只保留原任务同户拒单反证，旧页面仍然失效', async t => {
  for (const mode of ['同户原号', '异户原号', '同户异号', '在途空页']) await t.test(mode, async t => {
    const f = await manual(t, 'open', 'hedge');
    await assert.rejects(f.attempt(), /交易所拒绝/);
    let begin!: () => void, finish!: (rows: unknown[]) => void;
    const started = new Promise<void>(resolve => { begin = resolve; });
    f.hooks.page = () => new Promise(resolve => { finish = resolve; begin(); });
    const stale = assert.rejects(f.history(), /连接或服务状态已变化/);
    await started;
    await f.connect();
    if (mode === '在途空页') {
      await assert.rejects(f.attempt(), /停止补发|未发送|未发出/);
      assert.equal(f.sends.length, 1);
    }
    finish(mode === '在途空页' ? [] : [{
      user_id: mode === '异户原号' ? '99' : '42', text: mode === '同户异号' ? 'other' : f.sends[0].text,
      order_id: '22', side: 'SELL', qty: '2', price: f.sends[0].price, symbol: 'BINANCE_FUTURE_KORU_USDT',
      transaction_id: '333', create_time: String(f.now()),
    }]);
    await stale;
    f.restart();
    if (mode === '同户原号') await f.verify();
    else {
      await assert.rejects(f.attempt(), /交易所拒绝/);
      assert.equal(f.sends.length, 2);
    }
  });
});

test('CX-VETO-REDUCE 手动只减和平仓补齐均保留早到候选及拒后迟到原号', async t => {
  for (const [action, strategy] of [['open', 'reduce'], ['close', 'hedge'], ['close', 'reduce']] as const) {
    for (const early of [true, false]) await t.test(action + strategy + (early ? ' 早到' : ' 迟到'), async t => {
      const f = await manual(t, action, strategy);
      if (early) f.hooks.beforeReject = () => f.report(true);
      await f.attempt().catch(error => assert.match(error.message, /交易所拒绝|待核/));
      assert.equal(f.sends[0].qty, '2');
      assert.equal(f.sends[0].side, action === 'open' ? 'SELL' : 'BUY');
      assert.equal(f.sends[0].reduceOnly, strategy === 'reduce');
      if (!early) { f.restart(); await f.report(false); }
      await f.verify();
    });
  }
});

test('手动只减和补齐被拒且无反证时仍可在同户重启后重新预览', async t => {
  for (const strategy of ['reduce', 'hedge'] as const) {
    const f = await manual(t, 'close', strategy);
    await assert.rejects(f.attempt(), /交易所拒绝/);
    await f.connect();
    f.restart();
    await assert.rejects(f.attempt(), /交易所拒绝/);
    assert.equal(f.sends.length, 2);
    assert.notEqual(f.sends[0].text, f.sends[1].text);
  }
});
