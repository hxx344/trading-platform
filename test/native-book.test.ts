import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NativeLegDetail, NativeSpreadDetails } from '../src/native-spread/details.ts';
import { bookIssue, completeOpenDepth } from '../web/src/native-spread/native-book.ts';

const now = 100_000;
function pair() {
  const leg = (side: 'long' | 'short') => ({
    side, venue: side === 'long' ? 'binance' : 'bybit',
    depthKind: 'clob', bid: '100', ask: '101', quoteTime: now, quoteStale: false,
    topBids: [{ price: '100', quantity: '2' }, { price: '99', quantity: '3' }],
    topAsks: [{ price: '101', quantity: '1' }, { price: '102', quantity: '2' }],
    impacts: [{ label: '目标数量', targetQuantity: '3', buySufficient: true, sellSufficient: true }],
  } as NativeLegDetail);
  return { fetchedAt: now, long: leg('long'), short: leg('short'), quantity: '3', pair: { execOpenSpreadPct: '-1.2' } } as NativeSpreadDetails;
}

test('原生订单簿只展示有双侧深度、档位有效且与同一时点一档吻合的报价', () => {
  const { long } = pair();
  assert.equal(bookIssue(long, now), '');
  assert.equal(bookIssue({ ...long, depthKind: 'olp_tiers' }, now), '询价合约');
  assert.equal(bookIssue({ ...long, topBids: [] }, now), '缺少双侧深度');
  assert.equal(bookIssue({ ...long, bid: '99' }, now), '盘口与报价不符');
  assert.equal(bookIssue({ ...long, quoteStale: true }, now), '盘口已过期');
  assert.equal(bookIssue(long, now + 30_001), '盘口已过期');
  long.topAsks[1].price = '101';
  assert.equal(bookIssue(long, now), '盘口档位失序');
  long.topAsks[1].price = '102';
  long.topBids[0].quantity = '0';
  assert.equal(bookIssue(long, now), '盘口数据无效');
});

test('原生目标量价差不复用过期、错量、部分深度和同名异物', () => {
  const data = pair();
  assert.equal(completeOpenDepth(data, '3.0', now), true);
  assert.equal(completeOpenDepth(data, '4', now), false);
  assert.equal(completeOpenDepth(data, '3', now + 30_001), false);
  data.short.impacts[0].sellSufficient = false;
  assert.equal(completeOpenDepth(data, '3', now), false);
  data.short.impacts[0].sellSufficient = true;
  data.long.impacts[0].buySufficient = false;
  assert.equal(completeOpenDepth(data, '3', now), false);
  data.long.impacts[0].buySufficient = true;
  data.short.quoteTime = now - 5_001;
  assert.equal(completeOpenDepth(data, '3', now), false);
  data.short.quoteTime = now;
  data.long.assetClass = 'equity';
  data.short.assetClass = 'crypto';
  assert.equal(completeOpenDepth(data, '3', now), false);
});
