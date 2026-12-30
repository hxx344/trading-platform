import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { NativeLegDetail, NativeSpreadDetails } from '../src/native-spread/details.ts';
import { bookIssue, completeOpenDepth, nativeBookNow, nativeQuoteStale } from '../web/src/native-spread/native-book.ts';
import { nativeSample } from '../web/src/native-spread/native-spread-series.ts';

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

test('P1-D3 原生双簿、目标量价差与实时曲线按服务时间同步过期，不受浏览器快慢影响', () => {
  const data = pair();
  for (const skew of [-6000, -4000, 9000]) {
    for (const age of [0, 30_000, 30_001, 31_000]) {
      // The service collected this response before the quote expired. The body may still arrive late.
      data.fetchedAt = now + Math.min(age, 29_000);
      const at = now + age;
      const current = nativeBookNow(at, data.fetchedAt, at + skew, at + skew);
      assert.equal(current, at);
      const old = age > 30_000;
      for (const leg of [data.long, data.short]) {
        assert.equal(nativeQuoteStale(leg, current), old);
        assert.equal(bookIssue(leg, current), old ? '盘口已过期' : '');
      }
      assert.equal(completeOpenDepth(data, '3', current), !old);
      assert.equal(nativeSample(data, current) === null, old);
    }
  }
});

test('原生无持仓时钟时按详情接收后的经过时长推进，公开分档和认证询价分别判龄', () => {
  const data = pair();
  const receivedAt = now - 6000;
  assert.equal(nativeBookNow(undefined, now, receivedAt, receivedAt), now);
  const at = nativeBookNow(undefined, now, receivedAt, receivedAt + 30_001);
  assert.equal(bookIssue(data.long, at), '盘口已过期');
  assert.equal(completeOpenDepth(data, '3', at), false);
  assert.equal(nativeBookNow(now, now, receivedAt, receivedAt + 30_001), at);
  assert.equal(nativeBookNow(now, now + 5001, receivedAt, receivedAt), now);
  assert.ok(Number.isNaN(nativeBookNow(undefined, now, null, receivedAt)));
  const leg = { ...data.short, depthKind: 'olp_tiers' as const, venue: 'variational' as const };
  assert.equal(nativeQuoteStale(leg, now + 600_000), false);
  assert.equal(nativeQuoteStale(leg, now + 600_001), true);
  leg.indicative = { receivedAt: now - 1000 } as NativeLegDetail['indicative'];
  assert.equal(nativeQuoteStale(leg, now + 29_000), false);
  assert.equal(nativeQuoteStale(leg, now + 29_001), true);
});
