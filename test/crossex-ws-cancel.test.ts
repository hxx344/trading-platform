import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { D } from '../src/crossex/guards.ts';
import { type Ledger } from '../src/crossex/ledger.ts';
import { symbol, result, exchange, bookTicker } from './crossex-ws-fixture.ts';

for (const leg of ['GATE', 'BINANCE'] as const) {
  for (const kind of ['network', 'auth', 'kill', 'interrupted', 'persistent', 'fallback-risk'] as const) {
    if (kind === 'fallback-risk' && leg !== 'GATE') continue;
    test('KORU 原号读取复查 ' + leg + ' ' + kind, { timeout: 8000 }, async t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
      const gate = leg === 'GATE', targetIndex = gate ? 0 : 1;
      await f.start({ qty: '20' });
      const events: string[] = [];
      let bound: string | null | undefined;
      let attempts = 0;
      // Gate accepts the first maker without sending an OPEN. For the other
      // leg only a trade arrives, never an IOC terminal acknowledgement.
      if (gate) f.flags.onMaker = row => {
        if (row !== f.orders[0]) { events.push('repost'); f.fill(row, row.qty); }
      };
      else f.flags.skipPush = 'IOC';
      f.flags.onCancel = row => { events.push('cancel'); f.cancel(row); };
      f.hooks.onLookup = row => {
        const state = f.ledger();
        if (!state.job?.pending && !state.job?.ioc) {
          events.push('check-' + row.exchange_type);
          if (row !== f.orders[targetIndex]) return;
          if (kind === 'kill') f.service.preemptInFlight();
          if (kind === 'interrupted') throw new Error('private-test-data');
          return;
        }
        if (row !== f.orders[targetIndex]) return;
        attempts++;
        events.push(row.state);
        if (attempts === 1) bound = gate ? state.pendingId : state.iocEvidence?.pendingId;
        if (kind === 'fallback-risk' && attempts === 2) {
          f.hooks.restAssets = row => {
            events.push('debt');
            f.hooks.restAssets = r => [r];
            return [{ ...row, liability: '0.123456789' }];
          };
        } else if (attempts > 1 && kind !== 'persistent') return;
        if (kind === 'auth') {
          f.hooks.detailResponse = () => {
            f.hooks.detailResponse = undefined;
            return Response.json({ message: 'private-test-data' }, { status: gate ? 401 : 403 });
          };
          return;
        }
        throw new Error('private-test-data');
      };
      f.hooks.beforeAccount = async () => { if (attempts) events.push('account'); };
      f.hooks.beforePositions = async () => { if (attempts) events.push('positions'); };
      f.hooks.openOrders = active => { if (attempts) events.push('orders'); return active; };
      await f.service.tick();
      const { job, owned } = f.ledger();
      assert.ok(job);
      const note = job.message + ' ' + events.join(' ');
      const target = f.orders[targetIndex];
      assert.equal(bound, target.order_id, note);
      assert.equal(events[0], gate ? 'OPEN' : 'FILLED', note);
      assert.ok(attempts > 0 && attempts <= (gate ? 6 : 3), note);
      assert.ok(job.pushChecks?.length, note);
      const { reason, result } = job.pushChecks[0];
      assert.match(reason, gate ? /Gate 挂单跟踪/ : /对冲单核对/);
      assert.match(reason, kind === 'auth' ? /鉴权/ : /超时|连接/);
      assert.doesNotMatch(JSON.stringify([job.message, job.pushChecks]), /private-test-data|isolated-key|fictional-secret|0\.123456789/);
      if (kind === 'network') {
        assert.equal(job.status, 'running', note);
        assert.equal(job.done, '10', note);
        assert.equal(job.pending, null);
        assert.equal(job.ioc, null);
        assert.match(result, /复查通过/);
        assert.ok(attempts >= 2, note);
        assert.equal(f.flags.cancels, gate ? 1 : 0);
        assert.deepEqual(owned, f.qty);
        assert.deepEqual(f.orders.map(o => [o.type, o.qty, o.state]), [
          ...(gate ? [['LIMIT', '10', 'CANCELLED']] : []), ['LIMIT', '10', 'FILLED'], ['MARKET', '10', 'FILLED'],
        ]);
        const checked = events.indexOf('check-' + leg), terminal = events.indexOf(gate ? 'CANCELLED' : 'FILLED', 1);
        assert.ok(terminal > 0 && checked > terminal, note);
        if (gate) assert.ok(events.indexOf('CANCELLED') > events.indexOf('cancel'), note);
        else assert.ok(events.includes('check-GATE'), note);
        const end = gate ? events.indexOf('repost') : events.length;
        for (const key of ['account', 'positions', 'orders']) {
          const read = events.indexOf(key, checked);
          assert.ok(read > checked && read < end, note);
        }
      } else {
        assert.match(job.status, kind === 'kill' ? /^(review|stopped)$/ : /^(review|paused)$/, note);
        assert.doesNotMatch(result, /复查通过/);
        if (kind === 'persistent') {
          assert.equal(attempts, gate ? 6 : 3, note);
          assert.equal(job.status, 'review', note);
          assert.equal((gate ? job.pending : job.ioc)?.text, target.text);
        }
        if (kind === 'fallback-risk') {
          assert.ok(events.includes('debt'), note);
          assert.equal(f.flags.cancels, 1, note);
          assert.match(result, /liability/);
        }
        if (kind === 'kill' || kind === 'interrupted') assert.ok(events.includes('check-' + leg), note);
        t.mock.timers.tick(2000);
        await f.service.tick();
        assert.equal(f.orders.length, gate ? 1 : 2, note);
      }
    });
  }
}

for (const kind of ['network', 'not-found', '503', 'filled', 'auth', 'wrong-id', 'persistent', 'post-check-error', 'kill',
  'earlier-open', 'same-open', 'newer-open', 'during-read', 'log-failed'] as const) {
  test('KORU 撤单原号自动复查 ' + kind, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
    await f.start({ qty: '1000', slice: '1000' });
    await f.service.tick();
    await f.start({ qty: '9000', slice: '200', slippageBps: '10', spreadBps: '0', intervalSec: 5 });
    if (kind === 'network') {
      for (let i = 0; i < 10; i++) {
        await f.service.tick();
        t.mock.timers.tick(5000);
        f.publish('GATE'); f.publish('BINANCE');
      }
      assert.equal(f.ledger().job?.done, '2000');
      assert.equal(f.qty.GATE, '3000');
    }
    const before = f.orders.length;
    let reads = 0, rechecked = false;
    if (kind === 'log-failed') f.rejectCheckLog();
    f.flags.onMaker = o => {
      if (f.orders.length > before + 1) { f.fill(o, o.qty); return; }
      if (kind === 'log-failed') {
        f.hooks.detailResponse = () => {
          if (++reads === 1) throw new Error('offline');
          return undefined;
        };
        f.tickers.at(-1)!.push(bookTicker('9.97', '10.02'));
        return;
      }
      f.push('order', o);
      setImmediate(() => {
        t.mock.timers.tick(15);
        f.tickers.at(-1)!.push(bookTicker('9.97', '10.02'));
      });
    };
    f.flags.onCancel = row => {
      if (kind === 'log-failed' || f.flags.cancels > 1) { f.cancel(row); return; }
      if (kind === 'filled') f.fill(row, row.qty);
      else f.cancel(row);
      t.mock.timers.tick(1); f.publish('BINANCE');
      f.hooks.detailResponse = () => {
        reads++;
        if (reads === 2 && kind.endsWith('-open')) {
          const shift = kind === 'same-open' ? 0 : kind === 'earlier-open' ? -1 : 1;
          return Response.json({ ...row, state: 'OPEN', update_time: String(Number(row.update_time) + shift) });
        }
        if (reads === 2 && kind === 'during-read') f.push('position', { ...f.position('GATE'), position_id: 'private-test-data' });
        if (reads > 1 && kind !== 'persistent') return;
        if (kind === 'auth') return Response.json({ message: 'private-test-data' }, { status: 403 });
        if (kind === '503') return Response.json({}, { status: 503 });
        if (kind === 'not-found') return Response.json({ label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, { status: 404 });
        if (kind === 'wrong-id') return Response.json({ ...row, order_id: '123456' });
        throw new Error('private-test-data');
      };
      f.hooks.onLookup = o => {
        if (o !== row || f.ledger().job?.pending) return;
        rechecked = true;
        if (kind === 'post-check-error') f.hooks.lookupReply = r => ({ ...r, error: 'private-test-data' });
        if (kind === 'kill') f.service.preemptInFlight();
      };
    };
    await f.service.tick();
    const s = f.ledger(), job = s.job!;
    assert.ok(reads > 0 && reads <= 12, String(reads));
    assert.doesNotMatch(JSON.stringify(job), /private-test-data/);
    if (kind === 'log-failed') {
      assert.equal(f.flags.cancels, 1);
      assert.equal(f.orders.length - before, 1);
      assert.equal(f.orders.at(-1)?.state, 'CANCELLED');
      assert.match(job.status, /^(review|paused)$/);
      assert.ok(reads >= 2);
      return;
    }
    assert.ok(job.pushChecks?.length, job.message);
    if (['network', 'not-found', '503', 'filled', 'earlier-open', 'same-open'].includes(kind)) {
      assert.equal(job.status, 'running', job.message);
      assert.ok(rechecked);
      assert.match(job.pushChecks[0].reason, kind === 'not-found' ? /原号暂未查到/ : /原单查询超时或连接异常/);
      assert.match(job.pushChecks[0].result, /复查通过/);
      assert.equal(job.done, kind === 'network' ? '2200' : '200');
      assert.deepEqual(s.owned, f.qty);
      assert.deepEqual(f.orders.slice(before).map(o => o.state), kind === 'filled'
        ? ['FILLED', 'FILLED'] : ['CANCELLED', 'FILLED', 'FILLED']);
      assert.equal(f.flags.cancels, 1);
    } else {
      assert.match(job.status, kind === 'kill' ? /^(review|stopped)$/ : /^(review|paused)$/);
      assert.equal(f.orders.length - before, 1);
      assert.doesNotMatch(job.pushChecks[0].result, /复查通过/);
      if (kind === 'persistent') assert.ok(job.pending);
      if (kind === 'auth') assert.match(job.pushChecks[0].reason, /鉴权失败/);
      if (kind === 'during-read') {
        assert.match(job.pushChecks[0].reason, /持仓编号格式无效/);
        assert.match(job.pushChecks[1].reason, /原单查询超时/);
      }
      if (kind === 'kill' || kind === 'post-check-error') assert.ok(rechecked);
    }
  });
}

for (const kind of ['cancel', 'position', 'open', 'older-position', 'invalid-id', 'old-id', 'old-limit',
  'no-time', 'risk', 'budget', 'foreign', 'changed', 'missing', 'contrary', 'timeout', 'pause',
  'again', 'repeated', 'single', 'ahead', 'expired', 'partial', 'early-terminal', 'early-push',
  'lag-clean', 'lag-identity', 'lag-terminal', 'lag-qty', 'lag-risk', 'lag-budget', 'lag-limit',
  'mixed-read', 'partial-ahead', 'dual', 'label', 'error', 'future', 'ws-error', 'pagination',
  'early-ws', 'early-get', 'late-error', 'lag-mode', 'lag-error', 'lag-label',
  'partial-list', 'partial-risk', 'partial-page', 'missing-asset'] as const) {
  test('KORU 私有推送复查 ' + kind, { timeout: 8000 }, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
    const full = kind === 'cancel';
    await f.start({ qty: '1000', slice: '1000' });
    assert.equal((await f.tick()).job?.status, 'completed');
    const jobId = await f.start({ qty: kind === 'single' ? '200' : '9000', slice: '200', slippageBps: '10' });
    if (full) for (let i = 0; i < 9; i++) {
      await f.service.tick();
      t.mock.timers.tick(1000);
      f.publish('GATE'); f.publish('BINANCE');
    }
    const before = f.orders.length, events: string[] = [];
    const oldDone = full ? '1800' : '0';
    assert.equal(f.ledger().job?.done, oldDone);
    let pause: Promise<unknown> | undefined;
    let duringCheck: Ledger | undefined;
    let seq = 0;
    f.flags.onMaker = o => {
      if (f.orders.length > before + 1 && kind !== 'repeated') {
        events.push('repost'); f.fill(o, o.qty); return;
      }
      f.push('order', o);
      const open = { ...o };
      setImmediate(() => {
        t.mock.timers.tick(20);
        const pos = f.position('GATE');
        if (kind === 'early-terminal' || kind === 'early-ws' || kind === 'early-get') {
          o.state = 'CANCELLED';
          o.update_time = String(Date.now());
          t.mock.timers.tick(1800);
          f.publish('GATE'); f.publish('BINANCE');
          f.push('position', { ...pos, update_time: String(Date.now() - 3100) });
        } else if (kind === 'early-push') {
          f.cancel(o);
          f.push('order', open);
        } else if (kind === 'invalid-id') f.push('position', { ...pos, position_id: 'private-test-data' });
        else if (kind === 'open') f.push('order', { ...open, update_time: String(Number(open.update_time) - 1) });
        else if (kind === 'older-position') {
          f.push('position', pos);
          f.push('position', { ...pos, update_time: String(Date.now() - 1) });
        } else if (['position', 'no-time', 'old-id', 'old-limit', 'partial'].includes(kind) || kind.startsWith('partial-')) {
          f.push('position', { ...pos, update_time: String(Date.now() - 1200),
            position_id: kind === 'old-id' ? '987' : pos.position_id,
            max_leverage: kind === 'old-limit' ? '5' : '25' });
        } else f.tickers.at(-1)!.push(bookTicker(o.price, '10.02', ++seq));
      });
      f.flags.onCancel = row => {
        if (kind === 'early-terminal' || kind === 'early-push') return;
        if (kind === 'early-ws' || kind === 'early-get') {
          const early = { ...row };
          if (kind === 'early-ws') f.push('order', early);
          else f.hooks.lookupReply = () => { f.hooks.lookupReply = r => r; return early; };
          row.update_time = String(Date.now());
          return;
        }
        if (kind.startsWith('partial-')) {
          let reads = 0;
          f.hooks.lookupReply = current => {
            if (current === row && ++reads === 2) {
              f.fill(row, '40'); f.cancel(row);
              t.mock.timers.tick(1); f.publish('BINANCE');
              if (kind === 'partial-list' || kind === 'partial-risk') {
                f.hooks.openOrders = () => {
                  f.hooks.openOrders = rows => rows;
                  return kind === 'partial-list' ? [{ ...open, symbol: 'GATE_FUTURE_BTC_USDT' }] : [open];
                };
                if (kind === 'partial-risk') f.hooks.restPosition = p => {
                  if (p.symbol !== symbol('GATE')) return p;
                  f.hooks.restPosition = r => r;
                  return { ...p, position_id: '777' };
                };
              }
              if (kind === 'partial-page') f.hooks.openHeaders = { 'x-pagination-total': '1' };
            }
            return current;
          };
          f.flags.onIoc = hedge => {
            if (kind === 'partial-ahead' && !f.ledger().job?.pending) {
              events.push('post-settlement');
              f.push('position', { ...f.position('GATE'), position_qty: '1111', position_value: '11110' });
            }
            f.hooks.openHeaders = undefined;
            f.fill(hedge, hedge.qty);
          };
          return;
        }
        if (kind === 'partial') f.fill(row, '40');
        f.cancel(row);
        if (!['open', 'position', 'older-position', 'invalid-id', 'old-id', 'old-limit', 'no-time', 'partial'].includes(kind)) {
          const offset = kind === 'ahead' ? 1 : kind === 'expired' ? -1200 : -1;
          f.push('order', { ...open, update_time: String(Date.now() + offset),
            ...(kind === 'ws-error' ? { error: 'private-test-data' } : {}) });
        }
        if (kind === 'budget') f.push('asset', { ...f.asset(), available_balance: '0' });
        t.mock.timers.tick(1);
        f.publish('BINANCE');
        f.hooks.onLookup = current => {
          if (current !== row || f.ledger().job?.pending) return;
          duringCheck = f.ledger();
          events.push('recheck');
          let accounts = 0, snapshots = 0;
          f.hooks.beforePositions = async () => { snapshots++; events.push('positions'); };
          let lag = kind.startsWith('lag-');
          f.hooks.beforeAccount = async () => {
            if (++accounts === 1 && kind === 'mixed-read') throw new Error('offline');
            if (kind === 'missing-asset') f.flags.trackRisk = accounts === 1 ? 'missing-asset' : '';
            if (kind === 'lag-risk') f.flags.trackRisk = accounts === 1 ? 'blocked' : '';
            if (kind === 'lag-budget') f.flags.margin = accounts === 1 ? '2' : '100000';
          };
          f.hooks.restPosition = p => {
            if (snapshots !== 1 || p.symbol !== symbol('GATE')) return p;
            if (kind === 'lag-identity' || kind === 'lag-terminal' || kind === 'mixed-read') return { ...p, position_id: '777' };
            if (kind === 'lag-qty') return { ...p, position_qty: '2345' };
            if (kind === 'lag-limit') return { ...p, max_leverage: '1' };
            return p;
          };
          f.hooks.openOrders = active => {
            events.push('orders');
            if (lag) {
              lag = false;
              if (kind === 'lag-mode') return [{ ...open, position_mode: 'DUAL' }];
              if (kind === 'lag-error') return [{ ...open, error: 'private-test-data' }];
              if (kind === 'lag-label') return [{ ...row, label: 'TRADE_ORDER_NOT_FOUND_ERROR' }];
              return [kind === 'lag-terminal' ? row : open];
            }
            return kind === 'foreign' ? [{ ...open, symbol: 'GATE_FUTURE_BTC_USDT' }] : active;
          };
          if (kind === 'changed') f.ids.GATE = '987';
          if (kind === 'no-time') f.hooks.restPosition = p => ({ ...p, update_time: '' });
          if (kind === 'risk') f.flags.trackRisk = 'blocked';
          if (kind === 'pause') pause = f.pause(jobId);
          if (kind === 'again') f.push('position', { ...f.position('GATE'), position_id: 'private-test-data' });
          if (kind === 'contrary') f.hooks.lookupReply = r => ({ ...r, state: 'FILLED', executed_qty: r.qty, executed_avg_price: r.price });
          if (kind === 'dual') f.hooks.lookupReply = r => ({ ...r, position_mode: 'DUAL' });
          if (kind === 'label') f.hooks.lookupReply = r => ({ ...r, label: 'TRADE_ORDER_NOT_FOUND_ERROR' });
          if (kind === 'error') f.hooks.lookupReply = r => ({ ...r, error: 'private-test-data' });
          if (kind === 'future') f.hooks.lookupReply = r => ({ ...r, update_time: String(Date.now() + 60000) });
          if (kind === 'pagination') f.hooks.openHeaders = { 'x-pagination-total': '1', 'x-pagination-offset': '1' };
          if (kind === 'late-error') f.push('order', { ...row, error: 'private-test-data' });
          if (kind === 'missing') f.hooks.lookupReply = () => { throw new Error('private-test-data'); };
        };
      };
    };
    if (kind === 'timeout') f.hooks.cancelReply = () => ({ result: { code: '100004' }, payload: '' });
    await f.service.tick();
    await pause;
    const { job, owned } = f.ledger();
    assert.ok(job);
    const checks = job.pushChecks;
    assert.ok(checks?.length, job.message);
    assert.doesNotMatch(JSON.stringify([checks, job.message]), /private-test-data|fictional-secret|isolated-key/);
    assert.deepEqual(owned, f.qty);
    if (['cancel', 'position', 'older-position', 'open', 'partial', 'lag-clean'].includes(kind)) {
      assert.equal(job.status, 'running', job.message);
      assert.equal(job.done, full ? '2000' : '200');
      assert.equal(f.flags.cancels, 1);
      assert.equal(job.pending, null);
      assert.equal(job.ioc, null);
      assert.equal(checks.length, 1);
      assert.match(checks[0].reason, full || kind === 'lag-clean' ? /比撤单回报早 1 毫秒/ : kind === 'open' ? /比挂单回报早 1 毫秒/ : /同量持仓推送晚到/);
      assert.match(checks[0].result, /复查通过/);
      assert.equal(events[0], 'recheck');
      for (const key of ['positions', 'orders']) assert.ok(events.indexOf(key) > 0 && events.indexOf(key) < events.indexOf('repost'));
      assert.deepEqual(f.orders.slice(before).map(o => [o.type, o.qty]), kind === 'partial'
        ? [['LIMIT', '200'], ['MARKET', '40'], ['LIMIT', '160'], ['MARKET', '160']]
        : [['LIMIT', '200'], ['LIMIT', '200'], ['MARKET', '200']]);
      if (full) {
        t.mock.timers.tick(1000);
        f.publish('GATE'); f.publish('BINANCE');
        await f.service.tick();
        assert.equal(f.ledger().job?.done, '2200');
        f.restart();
        assert.deepEqual(f.ledger().job?.pushChecks, checks);
      }
    } else {
      assert.match(job.status, /^(paused|review)$/, kind + ' ' + job.message);
      if (kind.startsWith('partial-')) {
        assert.equal(f.orders.slice(before).filter(o => o.type === 'LIMIT').length, 1);
        assert.ok(job.done === '40' || (job.done === '0' && job.pendingHedge));
      } else {
        assert.equal(job.done, oldDone);
        assert.equal(f.orders.length - before, kind === 'repeated' ? 3 : 1);
      }
      if (kind === 'partial-ahead') assert.ok(events.includes('post-settlement'));
      assert.doesNotMatch(checks[0].result, /复查通过/);
      if (kind === 'repeated') {
        assert.deepEqual(checks.map(c => c.count), [3]);
        assert.match(checks[0].result, /上限/);
      }
      if (kind === 'invalid-id' || kind === 'again') assert.match(checks[0].reason, /持仓编号格式无效/);
      if (kind === 'again') {
        assert.match(checks[1]?.reason ?? '', /比撤单回报早 1 毫秒/);
        assert.match(checks[1].result, /中止/);
        assert.ok(duringCheck);
        f.mutateLedger(s => Object.assign(s, duringCheck));
        f.restart();
        const restarted = f.ledger().job!;
        assert.equal(restarted.status, 'review');
        assert.match(restarted.pushChecks?.[0]?.reason ?? '', /比撤单回报早 1 毫秒/);
        assert.match(restarted.pushChecks![0].result, /未完成/);
      }
      if (kind === 'early-push') assert.equal(f.flags.cancels, 0);
      if (kind === 'early-terminal') assert.match(checks[0].result, /早于/);
      if (kind === 'no-time') assert.match(checks[0].result, /交易所时间/);
      if (kind === 'missing-asset') {
        assert.ok(events.includes('recheck'));
        assert.match(checks[0].reason, /比撤单回报早 1 毫秒/);
        assert.match(checks[0].result, /accounts\.assets/);
      }
      if (kind === 'pause') assert.ok(pause);
      if (kind === 'timeout') assert.match(job.message, /超时/);
      if (['no-time', 'risk', 'foreign', 'changed', 'missing', 'contrary', 'pause', 'again'].includes(kind)) {
        assert.ok(events.includes('recheck'), kind + ' ' + job.message);
      }
    }
  });
}

test('KORU 分批撤单查无与第九批满成并发，原号核实后按间隔继续', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = await exchange(t);
  await f.start({ qty: '1000', slice: '1000' });
  assert.equal((await f.tick()).job?.status, 'completed');
  await f.start({ qty: '9000', slice: '200', slippageBps: '10' });
  for (let i = 0; i < 8; i++) {
    await f.service.tick();
    t.mock.timers.tick(1000);
    f.publish('GATE'); f.publish('BINANCE');
  }
  assert.equal(f.ledger().job?.done, '1600');
  const offset = f.orders.length, events: string[] = [];
  f.flags.onMaker = o => {
    f.push('order', o);
    setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
  };
  f.flags.onCancel = o => f.fill(o, o.qty);
  f.hooks.cancelReply = () => {
    events.push('reply');
    return { result: { code: '100001', label: 'TRADE_ORDER_NOT_FOUND_ERROR' }, payload: '' };
  };
  f.hooks.onLookup = o => { if (o === f.orders[offset]) events.push('detail'); };
  f.hooks.openOrders = active => { if (events.length) events.push('orders'); return active; };
  f.hooks.beforePositions = async () => { if (events.length) events.push('positions'); };
  await f.service.tick();
  const s = f.ledger();
  assert.equal(s.job?.done, '1800');
  assert.equal(s.job.startOwned, '1000');
  assert.deepEqual(s.owned, { GATE: '2800', BINANCE: '-2800', OKX: '0' });
  assert.deepEqual(s.owned, f.qty);
  assert.equal(s.job.pending, null);
  assert.equal(s.job.ioc, null);
  assert.equal(f.flags.cancels, 1);
  assert.deepEqual(events.slice(0, 2), ['reply', 'detail']);
  assert.ok(events.includes('orders') && events.includes('positions'));
  assert.equal(s.job.status, 'running', s.job.message);
  assert.match(s.job.message, /撤单.*全部成交/);
  f.flags.onMaker = o => f.fill(o, o.qty);
  t.mock.timers.tick(999);
  await f.service.tick();
  assert.deepEqual(f.orders.slice(offset).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
  t.mock.timers.tick(1);
  f.publish('GATE'); f.publish('BINANCE');
  await f.service.tick();
  assert.equal(f.ledger().job?.done, '2000');
  assert.deepEqual(f.orders.slice(offset + 2).map(o => [o.type, o.qty]), [['LIMIT', '200'], ['MARKET', '200']]);
});

for (const first of ['FILLED', 'CANCELLED'] as const) {
  test('KORU 分批撤单查无须复核本批上一张挂单的对冲 ' + first, { timeout: 8000 }, async t => {
    const f = await exchange(t);
    Object.assign(f.flags, { gateAsk: '10.10', shortBid: '10.05', shortAsk: '10.06' });
    f.flags.onMaker = o => {
      if (o.qty === '10') { f.fill(o, '4'); return; }
      f.push('order', o);
      setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.06')));
    };
    f.flags.onIoc = o => {
      if (o.qty === '4' && first === 'CANCELLED') {
        f.flags.skipPush = 'IOC';
        f.fill(o, o.qty);
        f.cancel(o);
        f.flags.skipPush = '';
      } else f.fill(o, o.qty);
      if (o.qty === '4') setImmediate(() => { f.flags.shortBid = '10.01'; f.publish('BINANCE'); });
    };
    f.flags.onCancel = o => {
      if (o.qty === '10') { f.cancel(o); return; }
      f.fill(o, o.qty);
      f.hooks.cancelReply = () => ({ result: { code: '100005', label: 'TRADE_ORDER_NOT_FOUND_ERROR' } });
    };
    await f.start({ qty: '20', slice: '10' });
    await f.service.tick();
    const s = f.ledger();
    assert.deepEqual(f.orders.map(o => [o.type, o.qty, o.state]), [
      ['LIMIT', '10', 'CANCELLED'], ['MARKET', '4', first], ['LIMIT', '6', 'FILLED'], ['MARKET', '6', 'FILLED'],
    ]);
    assert.equal(s.job?.done, '10');
    assert.deepEqual(s.owned, f.qty);
    assert.equal(s.job.status, first === 'FILLED' ? 'running' : 'paused', s.job.message);
    if (first === 'CANCELLED') assert.match(s.job.message, /对冲明细/);
  });
}

function lateCancel(f: Awaited<ReturnType<typeof exchange>>, first: 'cancelled' | 'average' | 'consistent' | 'conflict') {
  let deliver: (() => void) | undefined;
  const events: string[] = [];
  f.flags.onMaker = o => {
    f.push('order', o);
    setImmediate(() => f.tickers.at(-1)!.push(bookTicker(o.price, '10.02')));
  };
  f.flags.onCancel = () => {};
  f.hooks.cancelReply = () => ({ result: { code: '100005', label: 'TRADE_ORDER_NOT_FOUND_ERROR' } });
  f.hooks.deliverCancelReply = send => { deliver = send; };
  f.hooks.lookupReply = o => {
    if (o.type !== 'LIMIT' || !deliver) return o;
    events.push('detail');
    if (events.length === 1) {
      const before = { ...o, state: 'CANCELLED' };
      f.qty.GATE = o.qty;
      Object.assign(o, { state: 'FILLED', executed_qty: o.qty, executed_avg_price: o.price });
      setImmediate(() => { events.push('reply'); deliver!(); });
      if (first === 'cancelled') return before;
      // 较细均价能舍入为第二次查单的值，可核实成交，但两次终态原值仍有差异。
      if (first === 'average') return { ...o, executed_avg_price: new D(o.price).minus('0.000000001').toFixed() };
      if (first === 'conflict') return { ...o, executed_avg_price: '9.99' };
    }
    return o;
  };
  return events;
}

for (const first of ['cancelled', 'average', 'consistent'] as const) {
  test('KORU 分批撤单查无回执晚于首次 REST 终态 ' + first, { timeout: 8000 }, async t => {
    const f = await exchange(t);
    const events = lateCancel(f, first);
    await f.start({ qty: '20', slice: '10' });
    await f.service.tick();
    const s = f.ledger();
    assert.deepEqual(events, ['detail', 'reply', 'detail']);
    assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '10']]);
    assert.deepEqual(s.owned, f.qty);
    assert.equal(s.job?.done, '10');
    assert.equal(s.job.status, first === 'consistent' ? 'running' : 'paused', s.job.message);
    if (first !== 'consistent') assert.match(s.job.message, /原单终态.*不符/);
  });
}

test('CX-AMOUNT-AVG 撤单查无后才发现同量均价冲突，保留原号且重启不再发单', async t => {
  const f = await exchange(t);
  const events = lateCancel(f, 'conflict');
  const ioc = f.flags.onIoc;
  f.flags.onIoc = o => {
    events.push('ioc');
    return ioc(o);
  };
  await f.start({ qty: '20', slice: '10' });
  await f.service.tick();
  // 首次查单报 9.99，IOC 已成交后才收到撤单查无及 9.999 的反证。
  assert.deepEqual(events.slice(0, 4), ['detail', 'ioc', 'reply', 'detail']);
  assert.equal(f.orders[0].executed_avg_price, '9.999');
  function checkConflict() {
    const s = f.ledger();
    assert.equal(s.job?.status, 'review', s.job?.message);
    assert.equal(s.pendingConflict, true);
    assert.equal(s.pendingId, f.orders[0].order_id);
    assert.equal(s.job.pending?.text, f.orders[0].text);
    assert.equal(s.pendingAverages?.['10'], '9.99');
    assert.equal(s.job.done, '10');
    assert.deepEqual(s.owned, f.qty);
    assert.deepEqual(f.orders.map(o => [o.type, o.qty]), [['LIMIT', '10'], ['MARKET', '10']]);
    assert.equal(f.dispatched.length, 2);
  }
  checkConflict();
  f.restart();
  await f.service.tick();
  checkConflict();
});

for (const kind of [
  'rest', 'split', 'zero', 'partial', 'contrary', 'timeout', 'network', 'auth', 'unknown', 'missing', 'lookup-error',
  'wrong-id', 'position', 'open-order', 'disconnect', 'pause', 'kill', 'short-fill', 'risk', 'hedge-cancel',
  'hedge-contrary', 'early-hedge-contrary', 'reuse-id', 'zero-budget', 'low-budget', 'thin-low-budget', 'foreign-symbol', 'mixed-list',
] as const) {
  test('KORU 分批撤单查无的续批边界 ' + kind, { timeout: 8000 }, async t => {
    const f = await exchange(t, undefined, { pause: async () => { await new Promise<void>(r => setImmediate(r)); } });
    const jobId = await f.start({ qty: '20', slice: '10' });
    let pause: Promise<unknown> | undefined;
    const label = 'TRADE_ORDER_NOT_FOUND_ERROR', message = 'private-test-data';
    const code = kind === 'timeout' ? '100004' : kind === 'network' ? '100007' : kind === 'auth' ? '100002'
      : kind === 'unknown' ? '999999' : '100005';
    f.hooks.cancelReply = () => ({ result: { code, label, message }, payload: '' });
    const limited = kind === 'zero-budget' || kind === 'low-budget' || kind === 'thin-low-budget';
    if (limited) f.flags.onIoc = o => {
      f.fill(o, o.qty);
      if (kind === 'thin-low-budget') { f.flags.depth = '0.1'; f.publish('BINANCE'); }
      f.push('asset', { ...f.asset(), available_balance: kind === 'zero-budget' ? '0' : '15' });
    };
    const sentHedges: string[] = [];
    if (kind === 'reuse-id') f.flags.onIoc = o => {
      sentHedges.push(o.qty);
      f.fill(o, o.qty);
      // The fixture allocates IDs by array length. Force both IOC orders to share one ID.
      if (sentHedges.length === 1) f.orders.pop();
    };
    const hedgeConflict = kind === 'hedge-contrary' || kind === 'early-hedge-contrary';
    if (hedgeConflict) f.flags.onIoc = o => {
      f.cancel(o);
      f.flags.skipPush = 'IOC';
      f.fill(o, o.qty);
      f.flags.skipPush = '';
      f.flags.onIoc = next => f.fill(next, next.qty);
    };
    f.flags.onMaker = o => {
      if (f.orders.length > 1) { f.fill(o, o.qty); return; }
      f.push('order', o);
      if (kind === 'split' || kind === 'early-hedge-contrary' || kind === 'reuse-id') f.fill(o, '4');
      setImmediate(() => {
        if (kind === 'rest') {
          f.ws.bufferedAmount = 1;
          f.hooks.restCancelReply = Response.json({ label, message }, { status: 404 });
        }
        f.tickers.at(-1)!.push(bookTicker(o.price, '10.02'));
      });
    };
    f.flags.onCancel = row => {
      f.ws.bufferedAmount = 0;
      if (kind === 'zero') { f.cancel(row); return; }
      if (kind === 'partial') { f.fill(row, '4'); f.cancel(row); return; }
      if (kind === 'contrary') { f.cancel(row); f.flags.skipPush = 'POC'; }
      if (kind === 'short-fill') f.flags.onIoc = o => { f.fill(o, '4'); f.cancel(o); };
      if (kind === 'hedge-cancel') f.flags.onIoc = o => {
        f.flags.skipPush = 'IOC';
        f.fill(o, o.qty);
        f.cancel(o);
      };
      if (kind === 'risk') f.flags.onIoc = o => { f.fill(o, o.qty); f.flags.trackRisk = 'blocked'; };
      f.fill(row, row.qty);
      if (kind === 'missing') f.flags.missing = 'POC';
      if (kind === 'open-order') f.hooks.openOrders = () => [{ ...row, order_id: '8888', text: 'foreign', state: 'OPEN', executed_qty: '0', executed_avg_price: '0' }];
      if (kind === 'foreign-symbol' || kind === 'mixed-list') f.hooks.openOrders = () => {
        f.hooks.openOrders = active => active;
        const other = { ...row, symbol: 'GATE_FUTURE_BTC_USDT', order_id: '8888', text: 'foreign',
          state: 'OPEN', executed_qty: '0', executed_avg_price: '0' };
        return kind === 'mixed-list' ? [row, other] : [other];
      };
      let first = true;
      f.hooks.onLookup = o => {
        if (o !== row || !first) return;
        first = false;
        if (kind === 'lookup-error') throw new Error(message);
        if (kind === 'position') f.qty.GATE = '11';
        if (kind === 'pause') pause = f.pause(jobId);
        if (kind === 'kill') f.service.preemptInFlight();
        if (kind === 'disconnect') f.ws.close(1006);
      };
      if (kind === 'wrong-id') f.hooks.lookupReply = o => ({ ...o, order_id: '9999' });
    };
    await f.service.tick();
    await pause;
    const s = f.ledger(), job = s.job!;
    assert.doesNotMatch(job.message, /private-test-data/);
    assert.equal(f.orders.filter(o => o.type === 'LIMIT').length, 1);
    assert.equal(f.flags.login, 1);
    assert.equal(f.flags.cancels, kind === 'rest' ? 0 : 1);
    assert.equal(f.rest.filter(p => p.startsWith('DELETE ')).length, kind === 'rest' ? 1 : 0);
    const hedges = f.orders.filter(o => o.type === 'MARKET');
    if (kind === 'rest' || kind === 'split') {
      assert.equal(job.status, 'running', job.message);
      assert.equal(job.done, '10');
      assert.deepEqual(hedges.map(o => o.qty), kind === 'rest' ? ['10'] : ['4', '6']);
      assert.deepEqual(s.owned, f.qty);
      return;
    }
    if (hedgeConflict) {
      assert.deepEqual(hedges.map(o => o.qty), kind === 'hedge-contrary' ? ['10'] : ['4', '6']);
      assert.equal(job.done, '10');
      assert.deepEqual(s.owned, f.qty);
      assert.equal(job.status, 'paused', job.message);
      assert.match(job.message, /对冲.*终态回报不符/);
      return;
    }
    assert.ok(hedges.length <= 1);
    if (['missing', 'wrong-id', 'position', 'open-order', 'foreign-symbol', 'mixed-list', 'short-fill'].includes(kind)) {
      assert.equal(job.status, 'review', job.message);
      if (kind === 'foreign-symbol' || kind === 'mixed-list') assert.match(job.message, /挂单列表含其他合约/);
      if (kind === 'missing' || kind === 'wrong-id') assert.equal(job.pending?.text, f.orders[0].text);
      if (kind === 'short-fill') assert.equal(job.done, '4');
      return;
    }
    assert.equal(job.status, kind === 'kill' ? 'stopped' : 'paused', job.message);
    if (kind === 'partial' || kind === 'zero') {
      assert.match(job.message, /未找到原单/);
      assert.deepEqual(hedges.map(o => o.qty), kind === 'zero' ? [] : ['4']);
    }
    if (kind === 'contrary') assert.match(job.message, /原单终态回报不符/);
    if (kind === 'lookup-error') assert.match(job.message, /撤单复查/);
    if (kind === 'timeout') assert.match(job.message, /交易所超时/);
    if (kind === 'network') assert.match(job.message, /网络错误/);
    if (kind === 'auth') assert.match(job.message, /鉴权失败/);
    if (kind === 'unknown') assert.match(job.message, /未确认撤单/);
    if (kind === 'risk') assert.match(job.message, /保证金|风险/);
    if (kind === 'hedge-cancel') assert.match(job.message, /本批不再自动继续/);
    if (limited) assert.match(job.message, kind === 'zero-budget' ? /asset\.available_balance 可用余额不足/ : /可用保证金不足/);
    if (kind === 'reuse-id') {
      assert.deepEqual(sentHedges, ['4', '6']);
      assert.match(job.message, /对冲明细/);
    }
  });
}
