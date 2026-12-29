import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createClient } from '../src/crossex/client.ts';
import { hedgeQuality } from '../src/crossex/hedge-quality.ts';
import type { ExecutionRecord, RecentExecutions } from '../src/crossex/ledger.ts';
import type { Order } from '../src/crossex/types.ts';

function record(rowid: number, kind: 'm' | 'r' | 'f' | 'h' | 'i' | 'br',
  changes: Partial<Order> & { hedgeReferencePx?: string } = {}, batch = 1): ExecutionRecord {
  const hedge = kind === 'h' || kind === 'i';
  const id = String(batch).padStart(8, '0') + '-1234-4321-9876-0123456789ab';
  return { binding: 'bound', jobId: 'job', rowid, order: {
    id: String(rowid), text: 'cx-' + kind + '-' + id + (hedge || kind === 'br' ? '-' + String(rowid).padStart(16, '0') : ''),
    tif: kind === 'r' ? 'RPI' : kind === 'm' ? 'POC' : kind === 'f' || kind === 'h' ? 'FOK' : 'IOC',
    venue: hedge ? 'BINANCE' : 'GATE', symbol: (hedge ? 'BINANCE' : 'GATE') + '_FUTURE_BTC_USDT',
    side: hedge || kind === 'br' ? 'SELL' : 'BUY', reduceOnly: kind === 'br', at: 1700000000000 + rowid,
    terminal: true, price: hedge ? '99' : '100', status: 'FILLED', qty: '0.1', filled: '0.1', average: '100',
    ...changes,
  } };
}

function recent(...rows: ExecutionRecord[]): RecentExecutions {
  return { groups: new Map([['primary', rows]]), contiguousFrom: 1, truncated: false };
}

const rejected = { status: 'FAIL', filled: '0', rejectionCode: 'NOT_BEST_ACCOUNT_ROUTER', average: null };

test('经原号查单落账的双 FOK 可省略 tif 与旧场所 KORU 合约，其他场所及冲突字段不能借用默认值', async () => {
  const first = record(1, 'f'), second = record(2, 'h');
  for (const row of [first, second]) {
    const o = row.order;
    const symbol = o.venue + '_FUTURE_KORU_USDT';
    const client = createClient({ key: 'fixture', secret: 'fixture' }, async () => Response.json({
      user_id: '19', order_id: o.id, text: o.text, symbol, type: 'LIMIT', time_in_force: 'FOK',
      reduce_only: 'false', position_side: 'NONE', side: o.side, qty: o.qty, price: o.price,
      executed_qty: o.filled, executed_avg_price: o.average, state: 'FILLED', update_time: String(o.at),
    }), undefined, '19');
    const result = await client.lookup({ ...o, symbol }, o.id);
    assert.ok(result);
    assert.equal(result.symbol, undefined);
    assert.equal(result.tif, undefined);
    row.order = result;
  }
  Object.assign(second.order, { hedgeReferencePx: '100' });
  const quality = hedgeQuality(recent(first, second), 'bound', 0)!;
  assert.equal(quality.firstFilled, 1);
  assert.equal(quality.meanBps, '0.0000');
  for (const patch of [{ tif: 'IOC' }, { symbol: 'GATE_FUTURE_KORU_USDT' }, { venue: 'BYBIT' },
    { venue: 'GATE' }] as Partial<Order>[]) {
    const bad = { ...second, order: { ...second.order, ...patch } };
    assert.equal(hedgeQuality(recent(first, bad), 'bound', 0)?.unverified, 1);
  }
  const maker = record(1, 'm', { symbol: undefined });
  assert.equal(hedgeQuality(recent(maker, record(2, 'i', { symbol: undefined })), 'bound', 0)?.filled, 1);
  assert.equal(hedgeQuality(recent(maker, record(2, 'i', { tif: undefined })), 'bound', 0)?.filled, 0);
});

test('通用对冲按原批统计，零成交后缩量全成不能提前算足，按各分片对手价加权后批间等权', () => {
  const rows = [record(1, 'm'), record(2, 'i', rejected),
    record(3, 'i', { qty: '0.05', filled: '0.05', hedgeReferencePx: '100', average: '99.9' })];
  assert.deepEqual(hedgeQuality(recent(...rows), 'bound', 0), { batches: 1, firstFilled: 0, filled: 0, priced: 1,
    meanBps: '10.0000', worstBps: '10.0000', rollback: 0, unverified: 0, limited: false });
  rows.push(record(4, 'i', { qty: '0.05', filled: '0.05', hedgeReferencePx: '200', average: '199.6' }),
    record(5, 'f', { side: 'SELL' }, 2),
    record(6, 'h', { side: 'BUY', price: '101', hedgeReferencePx: '100', average: '99.9' }, 2));
  const q = hedgeQuality(recent(...rows), 'bound', 0)!;
  assert.deepEqual(q, { batches: 2, firstFilled: 1, filled: 2, priced: 2,
    meanBps: '3.3333', worstBps: '16.6667', rollback: 0, unverified: 0, limited: false });
  assert.deepEqual(Object.keys(q).filter(k => /id|symbol|text|job|uid/i.test(k)), []);
});

test('回退不算补齐，部分成交缺参考价不混入滑点，旧单仍有成单率，零成交首腿不进入分母', () => {
  const q = hedgeQuality(recent(record(1, 'r'), record(2, 'i', { status: 'CANCELLED', filled: '0.03' }),
    record(3, 'i', { qty: '0.07', filled: '0.07', hedgeReferencePx: '100' }),
    record(4, 'm', {}, 2), record(5, 'i', rejected, 2), record(6, 'br', {}, 2),
    record(7, 'f', {}, 3), record(8, 'h', {}, 3), record(9, 'm', rejected, 4), record(10, 'm', {}, 5)), 'bound', 0);
  assert.deepEqual(q, { batches: 4, firstFilled: 1, filled: 2, rollback: 1, unverified: 1,
    priced: 0, meanBps: null, worstBps: null, limited: false });
});

test('账户、组合、任务与批号隔离，跳过裁剪断层前的保留行和无首腿片段', () => {
  const data = recent(record(1, 'm'), record(2, 'i'), record(5, 'i', {}, 2),
    record(6, 'm', {}, 3), { ...record(7, 'i', {}, 3), jobId: 'different' },
    record(8, 'm', {}, 4), { ...record(9, 'i', {}, 4), binding: 'old' },
    record(10, 'm', {}, 5), record(11, 'i', {}, 6));
  data.contiguousFrom = 5;
  data.groups.set('peer', [record(12, 'i', {}, 3)]);
  const q = hedgeQuality(data, 'bound', 0)!;
  assert.equal(q.batches, 3);
  assert.equal(q.unverified, 3);
  assert.equal(q.limited, true);
  assert.equal(hedgeQuality(data, 'bound', 0), q);
  assert.equal(hedgeQuality(data, 'other', 0)?.batches, 0);
  assert.equal(hedgeQuality(data, 'bound', 9)?.batches, 1);
  assert.equal(hedgeQuality(data, 'bound', undefined), undefined);
});

test('同号重复记账、同合约自配、非终态、方向矛盾或超量都不能提高成功率', () => {
  for (const change of [{ id: '2' }, { symbol: 'GATE_FUTURE_BTC_USDT', venue: 'GATE' }, { terminal: false },
    { side: 'BUY' }, { qty: '0.1', filled: '0.1' }] as Partial<Order>[]) {
    const q = hedgeQuality(recent(record(1, 'm'), record(2, 'i', { filled: '0.05', status: 'CANCELLED' }),
      record(3, 'i', { qty: '0.05', filled: '0.05', ...change })), 'bound', 0)!;
    assert.equal(q.unverified, 1);
    assert.equal(q.filled, 0);
  }
});

test('通用市价对冲只接受受支持场所的无委托价 IOC，滑点仍取本地下单前的对手价', () => {
  const market = { orderType: 'MARKET', price: '', hedgeReferencePx: '100', average: '99.98' } as const;
  const q = hedgeQuality(recent(record(1, 'm'), record(2, 'i', market)), 'bound', 0)!;
  assert.deepEqual([q.batches, q.firstFilled, q.filled, q.priced, q.meanBps], [1, 1, 1, 1, '2.0000']);
  for (const second of [
    record(2, 'h', market), record(2, 'i', { ...market, price: '100' }),
    record(2, 'i', { ...market, tif: undefined }),
    record(2, 'i', { ...market, venue: 'LIGHTER', symbol: 'LIGHTER_FUTURE_BTC_USDT' }),
  ]) {
    const invalid = hedgeQuality(recent(record(1, 'm'), second), 'bound', 0)!;
    assert.deepEqual([invalid.unverified, invalid.filled, invalid.priced], [1, 0, 0]);
  }
});

test('按入账顺序只取最新一百批，旧批的价格不影响最大滑点', () => {
  const rows = [record(1, 'm'), record(2, 'i', { hedgeReferencePx: '101' })];
  for (let i = 2; i <= 101; i++) rows.push(record(2*i - 1, 'r', {}, i), record(2*i, 'i', { hedgeReferencePx: '100' }, i));
  const q = hedgeQuality(recent(...rows), 'bound', 0)!;
  assert.equal(q.batches, 100);
  assert.equal(q.firstFilled, 100);
  assert.equal(q.priced, 100);
  assert.equal(q.worstBps, '0.0000');
  assert.equal(q.limited, true);
});
