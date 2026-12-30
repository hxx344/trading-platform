import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createClient, makerBase, OrderRejected } from '../src/crossex/client.ts';
import { flat, openLedger } from '../src/crossex/ledger.ts';
import { legacyKoruPair } from '../src/crossex/pair.ts';
import type { Quote } from '../src/crossex/market.ts';
import { openCrossEx, type ServiceOptions } from '../src/crossex/service.ts';
import type { Account, BalanceStrategy, CrossExClient, LegacyVenue, Order, Venue } from '../src/crossex/types.ts';
import { withPositionEvidence } from './crossex-positions-fixture.ts';

const subject = 'balance-session';
const before = { GATE: '5', BINANCE: '-3', OKX: '0' };

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tp-cx-balance-'));
  const orders: Order[] = [];
  const positions = flat();
  const identities: Record<string, [string, string]> = {
    GATE_FUTURE_KORU_USDT: ['1', '1700000000000'], BINANCE_FUTURE_KORU_USDT: ['2', '1700000000000'],
  };
  const flags = {
    at: Date.now(), uid: '42', reserved: 0, last: undefined as Account | undefined, clone: false,
    change: (_: Account) => {}, beforeGuard: async () => {}, beforeMarket: async () => {},
    post: undefined as CrossExClient['account'] | undefined,
  };
  const quote = (venue: Venue): Quote => ({
    venue, at: flags.at, bid: '10', ask: '10.01', bids: [['10', '100']], asks: [['10.01', '100']],
    mark: '10', markAt: flags.at, capacity: null, capacityAt: flags.at, capacityError: null, error: null,
    funding: '0', nextFunding: flags.at + 90000, ruleAt: flags.at,
    rule: { min: '0.1', minNotional: '5', step: '0.1', maxLimit: '50000', maxMarket: '1000', tick: '0.001',
      defaultLeverage: '5', tiers: [{ min: '0', max: '999999', leverage: '25', maintenance: '0.01', deduction: '0' }] },
  });
  const opts: ServiceOptions = {
    dir, assertWriter() {}, now: () => flags.at, holdLocks: async () => ({ release() {} }),
    async pause(ms) { flags.at += ms; },
    checkL205(input) {
      if (!input.reserve) return;
      flags.reserved++;
      return () => { flags.reserved--; };
    },
    market: { async read(short) {
      await flags.beforeMarket();
      return { gate: quote('GATE'), short: quote(short) };
    } },
    clientFactory: (_credentials, _fetch, guard) => ({
      async account(watch, expected, options) {
        if (orders.length && flags.post) return flags.post(watch, expected, options);
        const account = await withPositionEvidence({
          uid: flags.uid, at: flags.at, positions: { ...positions }, openOrders: [], risks: {}, openBlocked: null,
          leverage: { GATE: '25', BINANCE: '20', OKX: '12' }, equity: '10000', available: '9000', initialMargin: '1000',
        }, identities);
        flags.change(account);
        flags.last = account;
        return flags.clone ? structuredClone(account) : account;
      },
      async history() { return { orders, trades: [] }; },
      async place(intent) {
        await flags.beforeGuard();
        try { guard!(); } catch { throw new OrderRejected('CrossEx 发送前检查未通过，请求未发出'); }
        const order = { ...intent, id: String(orders.length + 1), at: flags.at, terminal: true,
          status: 'FILLED', filled: intent.qty, average: intent.price };
        orders.push(order);
        const venue = intent.venue as LegacyVenue;
        positions[venue] = String(Number(positions[venue]) + (intent.side === 'BUY' ? 1 : -1) * Number(intent.qty));
        return order.id;
      },
      async lookup(intent) { return orders.find(o => o.text === intent.text) ?? null; },
      async proveMissing() { assert.fail(); }, async setLeverage() { assert.fail(); },
    }),
  };
  let service = openCrossEx(opts);
  t.after(() => { service.close(); rmSync(dir, { recursive: true, force: true }); });
  const connect = () => service.command('setup', { confirm: true, requestId: 'connect-' + flags.at,
    bindingVersion: service.readonlyState().bindingVersion, credentials: { key: 'test-key', secret: 'test-secret' } }, subject);
  await connect();
  service.close();
  Object.assign(positions, before);
  const book = openLedger(dir, () => {});
  try {
    book.update(s => {
      s.activePair = legacyKoruPair('BINANCE');
      s.owned = { ...before };
      s.inBatch = true;
      s.job = {
        id: 'residual', status: 'review', done: '3', startOwned: '0', batches: 1, pending: null, nextAt: null,
        message: '核对残腿', createdAt: flags.at, updatedAt: flags.at, validUntil: flags.at + 86_400_000, lastOrders: [],
        plan: { action: 'open', short: 'BINANCE', qty: '5', slice: '5', intervalSec: 15, spreadBps: '-50',
          slippageBps: '10', capital: '10000', gateLeverage: '25', shortLeverage: '20', feeBps: '5', dividend: '0' },
      };
    });
  } finally { book.close(); }
  service = openCrossEx(opts);
  const preview = (strategy: BalanceStrategy) => service.balancePreview({ strategy, slippageBps: '10' }, subject);
  const send = (previewId: string, requestId = 'balance') => service.command('balance', { requestId, confirm: true, previewId }, subject);
  const rejected = () => {
    const state = service.readonlyState();
    assert.equal(orders.length, 0);
    assert.equal(flags.reserved, 0);
    assert.deepEqual(state.owned, before);
    assert.equal(state.job!.pending, null);
    assert.equal(state.job!.done, '3');
    assert.equal(service.status('balance', 'balance', subject).state, 'rejected');
  };
  return { flags, get service() { return service; }, restart() { service.close(); service = openCrossEx(opts); },
    identities, orders, connect, preview, send, rejected };
}

test('CX-POS-BALANCE 旧式一键平衡只减与补齐均拒绝预览后或临发前同量换仓', async t => {
  for (const strategy of ['reduce', 'hedge'] as const) {
    for (const phase of ['确认换号', '确认换创建时间', '临发新快照', '临发版本变化', '临发丢失身份'] as const) {
      await t.test(strategy + phase, async t => {
        const f = await fixture(t);
        const view = await f.preview(strategy);
        if (phase === '确认换号') {
          f.identities.GATE_FUTURE_KORU_USDT = ['99', '1700000000000'];
          // 修改返回给调用方的副本不能重写服务端保存的预览。
          view.account.positionVersion = (await f.service.state('BINANCE')).account!.positionVersion;
        } else if (phase === '确认换创建时间') {
          f.identities.BINANCE_FUTURE_KORU_USDT = ['2', '1700000000001'];
        } else if (phase === '临发新快照') {
          f.flags.beforeGuard = async () => {
            f.flags.at++;
            f.identities.GATE_FUTURE_KORU_USDT = ['99', '1700000000000'];
            await f.service.state('BINANCE');
          };
        } else if (phase === '临发版本变化') {
          f.flags.beforeGuard = async () => {
            f.flags.change = account => { account.positionVersion = 'a'.repeat(64); };
            await f.service.state('BINANCE');
          };
        } else {
          f.flags.beforeGuard = async () => { delete makerBase(f.flags.last!)!.positionsBySymbol.BINANCE_FUTURE_KORU_USDT; };
        }
        await assert.rejects(f.send(view.previewId), /持仓身份|请求未发出/);
        f.rejected();
      });
    }
  }
});

test('旧式一键平衡缺失或不可信的任一非零腿身份不能用于预览或确认', async t => {
  const f = await fixture(t);
  for (const [id, at] of [['', ''], ['0', '1700000000000'], ['2', ''], ['2', String(f.flags.at + 10_000)]]) {
    f.identities.BINANCE_FUTURE_KORU_USDT = [id, at];
    await assert.rejects(f.preview('hedge'), /持仓身份/);
  }
  delete f.identities.BINANCE_FUTURE_KORU_USDT;
  f.flags.clone = true;
  await assert.rejects(f.preview('reduce'), /持仓身份/);
  f.flags.clone = false;
  const view = await f.preview('reduce');
  f.flags.change = account => { delete account.positionVersion; };
  await assert.rejects(f.send(view.previewId), /持仓身份/);
  f.flags.change = () => {};
  await assert.rejects(f.send(view.previewId, 'retry'), /预览失效/);
  f.rejected();
});

test('旧式一键平衡拒绝异户与同 UID 换绑定后的旧预览', async t => {
  for (const rebind of [false, true]) {
    const f = await fixture(t);
    const view = await f.preview('hedge');
    f.flags.at++;
    if (rebind) await f.connect();
    else f.flags.uid = '43';
    await assert.rejects(f.send(view.previewId), /账户|预览失效|持仓身份/);
    f.rejected();
  }
});

test('CX-BALANCE-STALE 其他会话已观察换仓，回读原持仓号不能恢复只减或补齐授权', async t => {
  await t.test('预览已读到账户但仍在等行情', async t => {
    const f = await fixture(t);
    f.flags.last = undefined;
    f.flags.beforeMarket = async () => {
      f.flags.beforeMarket = async () => {};
      await new Promise(resolve => setImmediate(resolve));
      assert.ok(f.flags.last?.positionVersion);
      f.identities.GATE_FUTURE_KORU_USDT = ['99', '1700000000000'];
      await f.service.state('BINANCE', 'another-session');
      f.identities.GATE_FUTURE_KORU_USDT = ['1', '1700000000000'];
      await f.service.state('BINANCE', 'another-session');
    };
    await assert.rejects(f.preview('hedge'), /持仓身份/);
    assert.equal(f.orders.length, 0);
    assert.deepEqual(f.service.readonlyState().owned, before);
  });
  for (const strategy of ['reduce', 'hedge'] as const) {
    for (const phase of ['确认前', '临发前'] as const) {
      await t.test(strategy + phase, async t => {
        const f = await fixture(t);
        const view = await f.preview(strategy);
        const observe = async () => {
          f.flags.at++;
          f.identities.GATE_FUTURE_KORU_USDT = ['99', '1700000000000'];
          const changed = await f.service.state('BINANCE', 'another-session');
          assert.ok(changed.account?.positionVersion);
          assert.notEqual(changed.account.positionVersion, view.account.positionVersion);
          f.identities.GATE_FUTURE_KORU_USDT = ['1', '1700000000000'];
          if (phase === '临发前') {
            // 即使两条回报落在同一毫秒，新仓反证也不能被最后到达的旧仓快照覆盖。
            const stale = await f.service.state('BINANCE', 'another-session');
            assert.equal(stale.account?.positionVersion, view.account.positionVersion);
          }
        };
        if (phase === '确认前') await observe();
        else f.flags.beforeGuard = observe;
        await assert.rejects(f.send(view.previewId), /持仓身份|请求未发出/);
        f.rejected();
        // 操作者重新预览后，同一持仓的正常刷新不撤销新授权。
        const fresh = await f.preview(strategy);
        f.flags.beforeGuard = async () => {
          f.flags.at++;
          await f.service.state('BINANCE', 'another-session');
        };
        await f.send(fresh.previewId, 'confirmed-again');
        assert.deepEqual(f.orders.map(o => [o.venue, o.reduceOnly, o.qty]),
          [[strategy === 'reduce' ? 'GATE' : 'BINANCE', strategy === 'reduce', '2']]);
        assert.equal(f.service.readonlyState().inBatch, false);
      });
    }
  }
});

test('CX-PREVIEW-ORDER 同会话旧平衡预览晚返回不能顶掉新预览，其他会话互不覆盖', async t => {
  const f = await fixture(t);
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  f.flags.beforeMarket = async () => {
    f.flags.beforeMarket = async () => {};
    enter();
    await wait;
  };
  const old = f.preview('hedge');
  await entered;
  const latest = await f.preview('reduce');
  release();
  await assert.rejects(old, /一键平衡预览失效/);
  const other = await f.service.balancePreview({ strategy: 'hedge', slippageBps: '10' }, 'other-session');
  await assert.rejects(f.send(other.previewId, 'borrow'), /一键平衡预览失效/);
  assert.equal(f.orders.length, 0);
  await f.send(latest.previewId);
  await f.send(latest.previewId);
  assert.deepEqual(f.orders.map(o => [o.venue, o.reduceOnly, o.qty]), [['GATE', true, '2']]);
  assert.equal(f.service.readonlyState().inBatch, false);
});

test('CX-PREVIEW-GUARD 平衡临发按新挂单、目标杠杆和可用保证金复核，缺保证金仍可只减', async t => {
  for (const scenario of ['新增挂单', '杠杆下降', '保证金归零', '只减遇挂单', '只减无保证金'] as const) {
    await t.test(scenario, async t => {
      const f = await fixture(t);
      const reduce = scenario.startsWith('只减');
      const view = await f.preview(reduce ? 'reduce' : 'hedge');
      f.flags.beforeGuard = async () => {
        f.flags.at++;
        f.flags.change = account => {
          if (scenario.endsWith('挂单')) {
            account.openOrders.push({ venue: view.venue, id: '22', side: 'SELL', qty: '2', price: '10',
              reduceOnly: false, status: 'OPEN', terminal: false, filled: '0', average: null, at: account.at, text: 'external' });
          } else if (scenario === '杠杆下降') account.leverage.BINANCE = '5';
          else account.available = '0';
        };
        const changed = await f.service.state('BINANCE', 'another-session');
        assert.ok(changed.account);
        f.flags.change = () => {};
      };
      if (scenario === '只减无保证金') {
        await f.send(view.previewId);
        assert.deepEqual(f.orders.map(o => [o.venue, o.reduceOnly, o.qty]), [['GATE', true, '2']]);
        assert.equal(f.service.readonlyState().inBatch, false);
      } else {
        await assert.rejects(f.send(view.previewId), /请求未发出/);
        f.rejected();
      }
    });
  }
});

test('CX-BALANCE-COMPLETE 一键平衡成交后首次、延迟、人工和重启核仓均拒绝截断的持仓或挂单', async t => {
  for (const list of ['positions', 'open_orders']) {
    for (const phase of ['首次', '延迟', '人工', '重启']) {
      await t.test(phase + list, async t => {
        const f = await fixture(t);
        const reduce = list === 'positions';
        const after = reduce ? { ...before, GATE: '3' } : { ...before, BINANCE: '-5' };
        const view = await f.preview(reduce ? 'reduce' : 'hedge');
        let reads = 0, truncated = true;
        const api = createClient({ key: 'test', secret: 'test' }, async url => {
          const path = new URL(String(url)).pathname.split('crossex/')[1];
          const delayed = phase === '延迟' && reads === 1;
          if (path === 'accounts') return Response.json({ user_id: '42', account_mode: 'CROSS_EXCHANGE',
            position_mode: 'SINGLE', exchange_type: 'CROSSEX', initial_margin: '0', maintenance_margin: '0',
            maintenance_margin_rate: '0', initial_margin_rate: '0', available_margin: '9000', margin_balance: '10000' });
          if (path === 'positions/leverage') return Response.json({
            GATE_FUTURE_KORU_USDT: '25', BINANCE_FUTURE_KORU_USDT: '20', OKX_FUTURE_KORU_USDT: '12',
          });
          assert.ok(path === 'positions' || path === 'open_orders');
          const rows = path === 'open_orders' ? [] : (['GATE', 'BINANCE'] as const).map(venue => {
            const symbol = venue + '_FUTURE_KORU_USDT';
            const [position_id, create_time] = f.identities[symbol];
            return { symbol, position_qty: (delayed ? before : after)[venue], user_id: '42', position_side: 'NONE',
              margin_mode: 'CROSS', position_id, create_time, update_time: String(f.flags.at) };
          });
          const total = rows.length + Number(truncated && !delayed && path === list);
          return Response.json(rows, { headers: { 'x-pagination-total': String(total) } });
        }, undefined, '42');
        f.flags.post = async (...args) => {
          reads++;
          if (reads === 1 && (phase === '人工' || phase === '重启')) throw new Error('模拟成交后断线');
          const account = await api.account(...args);
          account.at = f.flags.at;
          return account;
        };
        const reconcile = (requestId: string) => f.service.command('control',
          { confirm: true, requestId, action: 'reconcile', jobId: 'residual' }, subject);
        const pending = () => {
          const s = f.service.readonlyState();
          assert.equal(s.inBatch, true);
          assert.equal(s.job?.status, 'review');
          assert.equal(s.job?.pending, null);
          assert.deepEqual(s.owned, after);
          assert.equal(f.orders.length, 1);
          assert.equal(s.job.lastOrders[0].text, f.orders[0].text);
        };
        const receipt = await f.send(view.previewId);
        assert.match(receipt.message, /成交后持仓暂未能核实/);
        assert.equal(reads, phase === '延迟' ? 2 : 1);
        pending();
        if (phase === '重启') {
          f.restart();
          await f.service.tick();
          assert.equal(reads, 2);
          pending();
        }
        await assert.rejects(reconcile('incomplete'), /CrossEx 返回数据缺失或异常，无法确认结果/);
        pending();
        truncated = false;
        await reconcile('complete');
        const s = f.service.readonlyState();
        assert.equal(s.inBatch, false);
        assert.deepEqual(s.owned, after);
        assert.equal(s.job!.done, reduce ? '3' : '5');
        assert.equal(s.job!.lastOrders[0].text, f.orders[0].text);
        assert.equal(f.orders.length, 1);
      });
    }
  }
});

test('旧式一键平衡在原持仓上按已确认方向只发一次并核实账本', async t => {
  for (const strategy of ['reduce', 'hedge'] as const) {
    const f = await fixture(t);
    const view = await f.preview(strategy);
    const reduce = strategy === 'reduce';
    view.strategy = reduce ? 'hedge' : 'reduce';
    view.reduceOnly = !reduce;
    assert.match((await f.send(view.previewId)).message, /一键平衡并核实持仓/);
    await f.send(view.previewId);
    assert.deepEqual(f.orders.map(o => [o.venue, o.side, o.qty, o.reduceOnly]),
      [[reduce ? 'GATE' : 'BINANCE', 'SELL', '2', reduce]]);
    const state = f.service.readonlyState();
    assert.deepEqual(state.owned, reduce ? { ...before, GATE: '3' } : { ...before, BINANCE: '-5' });
    assert.equal(state.job!.done, reduce ? '3' : '5');
    assert.equal(state.job!.pending, null);
    assert.equal(f.flags.reserved, 0);
  }
});
