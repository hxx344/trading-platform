import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { accountHashOf, createLiveKeysStore } from '../src/varlighter/livekeys.ts';
import { SCALP_LIVE_ACTIVE_KEY } from '../src/varlighter/scalp-live.ts';
import { Socket } from './dex-bench-market.ts';
import { scalpKey } from './dex-bench-workers.mjs';

// 只在专项临时目录生成固定假账户，正式持仓恢复、三路去重、trail 平仓与遥测照常工作。
export function heldScalp(dir, store, at, clock, { longerHold = false, settleAtReversal = false } = {}) {
  const keys = createLiveKeysStore(dir), address = '0x' + 'ab'.repeat(20);
  keys.set('entropy_scalp', { address, privateKey: '0x' + '11'.repeat(32) });
  const market = { venue: 'entropy', symbol: 'NVDA', coin: 'io:NVDA', id: 0, name: 'NVDA', sizeDecimals: 2, priceDecimals: 2,
    minBase: .01, minQuote: 10, takerFeeBps: .2, growthMode: 'enabled', deployerFeeScale: 1, mark: 100, index: 100, fundingHourly: 0 };
  const hash = accountHashOf('entropy_scalp', keys.read().keys);
  store.setState(SCALP_LIVE_ACTIVE_KEY, [{ id: 'offline-trail', pairKey: scalpKey, symbol: 'NVDA', leadVenue: 'binance', leadSymbol: 'NVDAUSDT',
    leadMarketId: null, entropySymbol: market.coin, entropyCode: 'NVDA', entropyMarketId: 0, market, accountHash: hash,
    side: 'buy', state: 'open', openedAt: at, updatedAt: at, qty: 2, entryQuote: 200, exitQty: 0, exitQuote: 0, feesUsd: 0, estimated: false,
    plan: { notionalUsd: 200, limitBps: 2, maxHoldSec: 1_800, exit: 'trail', trailBps: 5, exitBps: 8, followShare: .5,
      windowMs: 1000, feeBps: .2, closeSlippageBps: 30, cooldownSec: 0, presetId: 'custom' },
    pending: null, tries: 0, retryAt: 0, closeReason: null, closeSignalAt: null, note: '', orders: [],
  }], at);
  const feeds = [], dex = [], sends = [];
  let duplicates = 0, binanceFrames = 0, dexFrames = 0, peak, disconnected = false;
  const place = async req => {
    assert.equal(req.reduceOnly, true); assert.equal(req.side, 'sell'); assert.equal(req.qty, 2);
    sends.push(req.clientId); assert.equal(sends.length, 1);
    await delay(110);
    return { kind: 'done', filledQty: req.qty, avgPrice: 100, note: '已成交', ackAt: clock(), confirmAt: clock(), confirmSource: 'sync' };
  };
  return {
    keys,
    connector(venue, liveKeys) {
      assert.equal(venue, 'entropy'); assert.equal(liveKeys.entropy_scalp?.address, address);
      return { place, resolve: async () => { throw Error('已确认的只减仓单被重新查询'); } };
    },
    connect(url) {
      if (!url.includes('fstream.binance.com') && !url.includes('hyperliquid.xyz')) return;
      const s = new Socket();
      (url.includes('fstream') ? feeds : dex).push(s); queueMicrotask(() => s.open()); return s;
    },
    http(url, init) {
      if (url.includes('exchangeInfo')) return Response.json({ symbols: [{ symbol: 'NVDAUSDT', status: 'TRADING',
        contractType: 'TRADIFI_PERPETUAL', underlyingType: 'EQUITY', baseAsset: 'NVDA', quoteAsset: 'USDT', marginAsset: 'USDT' }] });
      if (url.includes('fapi/v1/time')) return Response.json({ serverTime: clock() });
      if (!url.includes('hyperliquid.xyz')) return;
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      if (body.type === 'metaAndAssetCtxs') {
        if (body.dex === 'xyz') return Response.json([{ universe: [] }, []]);
        return Response.json([{ universe: [{ name: market.coin, szDecimals: 2, maxLeverage: 10, deployerFeeScale: '1', growthMode: 'enabled' }], collateralToken: 0 },
          [{ markPx: '100', oraclePx: '100', funding: '0' }]]);
      }
      if (body.type === 'clearinghouseState') return Response.json({ marginSummary: { accountValue: '5000', totalMarginUsed: '0', totalRawUsd: '5000' },
        withdrawable: '5000', assetPositions: sends.length ? [] : [{ position: { coin: market.coin, szi: '2', entryPx: '100', positionValue: '200', unrealizedPnl: '0' } }] });
      return Response.json({});
    },
    pulse(engine, i) {
      const up = longerHold ? 73 : 29;
      const t = clock(), mid = i >= up && i < up + 4 ? 100.20 : 100;
      for (const s of dex) if (s.readyState === 1) {
        s.push(JSON.stringify({ channel: 'bbo', data: { coin: market.coin, time: t, bbo: [{ px: '99.99', sz: '10' }, { px: '100.01', sz: '10' }] } }));
        dexFrames++;
      }
      const event = JSON.stringify({ e: 'bookTicker', s: 'NVDAUSDT', u: 1000 + i, T: t - 12, E: t - 5, b: String(mid - .01), a: String(mid + .01), B: String(i % 2 ? 5 : 10), A: '5' });
      const open = feeds.filter(s => s.readyState === 1);
      for (const s of open) s.push(event);
      binanceFrames += open.length;
      duplicates += Math.max(0, open.length - 1);
      if (i === up + 1) peak = engine.scalp().active()[0]?.bestLeadMid;
      if (i === (longerHold ? 3 : 27)) {
        assert.equal(open.length, 3);
        open[0].close(); open[0].onclose?.({}); disconnected = true;
      }
      // 成对测量让同一回撤网格等待真实状态机完成 110ms 的替身确认，固定退订前的行情帧数。
      if (settleAtReversal && i === up + 4) return engine.scalp().idle().then(() => {
        assert.equal(sends.length, 1);
        assert.equal(engine.scalp().active().length, 0);
      });
    },
    async verify(engine) {
      await engine.scalp().idle();
      assert.deepEqual(engine.scalp().active(), []);
      assert.equal(sends.length, 1); assert.equal(peak, 100.2);
      if (longerHold) assert.ok(feeds.length > 3, '原断开槽在持仓仍开放时重连');
      const view = engine.views.scalpTelemetry('168', '5');
      assert.equal(view.ordersTotal, 1);
      assert.equal(view.orders[0].clientId, sends[0]); assert.equal(view.orders[0].filledQty, 2);
      assert.equal(view.orders[0].role, 'close');
      const hist = store.scalpLinkHistRange(60, at, clock()).filter(r => r.metric === 'feed_raw');
      assert.ok(hist.length && view.link.feedRawMs.n > 1);
      return { heldPeak: peak, quantity: 2, sends: sends.length, telemetryOrders: view.ordersTotal, duplicateFrames: duplicates, disconnected,
        connections: feeds.length, binanceFrames, dexFrames, storedFeedFrames: hist.reduce((n, row) => n + row.n, 0), liveFeedFrames: view.link.feedRawMs.n };
    },
  };
}
