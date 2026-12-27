// Bitget 批量盘口快照的资金费结算时间：tickers 不带 nextFundingTime，由 current-fund-rate 的批量应答补上。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchBookSnapshots } from '../../src/vendor/perpetual-exchanges.mjs';
import { mergePerpetualQuote } from '../../src/vendor/perpetual-stream.mjs';
import { normalizedFunding8h } from '../../src/vendor/perpetual-spreads.ts';

const T0 = 1_796_658_000_000, HOUR = 3_600_000;
const json = body => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
const market = (symbol, fundingIntervalHours) => ({ id: `bitget:${symbol}`, exchange: 'bitget', symbol, base: symbol.slice(0, -4), quoteCurrency: 'USDT', productType: 'USDT-FUTURES', multiplier: 1, fundingIntervalHours });
const ticker = (symbol, fundingRate) => ({ symbol, bidPr: '92.27', bidSz: '3', askPr: '92.3', askSz: '3', markPrice: '92.25', lastPr: '92.27', fundingRate, ts: String(T0) });

function venue(state) {
  const calls = { tickers: 0, funding: 0 };
  const fetchImpl = async url => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/tickers')) { calls.tickers++; return json({ code: '00000', requestTime: T0, data: state.tickers }); }
    if (u.pathname.endsWith('/current-fund-rate')) {
      calls.funding++;
      assert.equal(u.searchParams.get('symbol'), null);
      if (state.fundingDown) return new Response('busy', { status: 503 });
      return json({ code: '00000', requestTime: state.scheduleTime, data: state.funding });
    }
    throw Error(`unexpected ${u.pathname}`);
  };
  return { fetchImpl, calls };
}

test('批量快照从 current-fund-rate 取下次结算时间与周期', async () => {
  const state = {
    tickers: [ticker('STRCUSDT', '-0.00012'), ticker('ALTUSDT', '0.0001')],
    funding: [
      { symbol: 'STRCUSDT', fundingRate: '-0.00012', fundingRateInterval: '8', nextUpdate: String(T0 + 20 * 60_000) },
      { symbol: 'ALTUSDT', fundingRate: '0.0001', fundingRateInterval: '4', nextUpdate: String(T0 + 20 * 60_000) },
    ],
  };
  const { fetchImpl, calls } = venue(state);
  const markets = [market('STRCUSDT', 8), market('ALTUSDT', 8)];
  const updates = await fetchBookSnapshots('bitget', markets, { fetchImpl, now: T0 });
  const strc = updates.find(item => item.symbol === 'STRCUSDT'), alt = updates.find(item => item.symbol === 'ALTUSDT');
  assert.deepEqual([strc.fundingRate, strc.fundingIntervalHours, strc.nextFundingAt, strc.transport], [-0.00012, 8, T0 + 20 * 60_000, 'rest']);
  // 合约目录里的周期过期时，以资金费接口的为准。
  assert.deepEqual([alt.fundingIntervalHours, alt.nextFundingAt], [4, T0 + 20 * 60_000]);

  // 一分钟内复用结算时间表，不重复下载。
  await fetchBookSnapshots('bitget', markets, { fetchImpl, now: T0 + 5_000 });
  assert.deepEqual(calls, { tickers: 2, funding: 1 });

  // 结算时间已过：不把过去的时间当作下次结算，并立即重读。
  state.funding = state.funding.map(row => ({ ...row, nextUpdate: String(T0 + 20 * 60_000 + 8 * HOUR) }));
  state.fundingDown = true;
  const settled = await fetchBookSnapshots('bitget', markets, { fetchImpl, now: T0 + 21 * 60_000 });
  assert.equal(calls.funding, 2);
  assert.equal(settled.find(item => item.symbol === 'STRCUSDT').nextFundingAt, undefined);
  assert.equal(settled.find(item => item.symbol === 'STRCUSDT').fundingRate, -0.00012);
  state.fundingDown = false;
  const next = await fetchBookSnapshots('bitget', markets, { fetchImpl, now: T0 + 21 * 60_000 + 5_000 });
  assert.equal(next.find(item => item.symbol === 'STRCUSDT').nextFundingAt, T0 + 20 * 60_000 + 8 * HOUR);
});

test('Bitget 结算表已更新时批量盘口中的旧资金费不能跨期，缓存表与下一期零费率保持各自时间', async () => {
  const due = T0 + 1_000;
  const state = {
    tickers: [ticker('ALTUSDT', '0.001')],
    scheduleTime: due,
    funding: [{ symbol: 'ALTUSDT', fundingRateInterval: '1', nextUpdate: String(due + HOUR) }],
  };
  const { fetchImpl, calls } = venue(state);
  const read = async (prev, now) => {
    const [update] = await fetchBookSnapshots('bitget', [market('ALTUSDT', 1)], { fetchImpl, now });
    return mergePerpetualQuote(prev, update, now);
  };
  const stale = await read(null, due + 1);
  assert.equal(normalizedFunding8h(stale, due + 1), null);
  assert.deepEqual([stale.fundingAt, stale.nextFundingAtUpdatedAt, stale.bidAt], [T0, due, T0]);
  state.tickers = [{ ...ticker('ALTUSDT', '0'), ts: String(due + 100) }];
  const fresh = await read(stale, due + 100);
  assert.equal(normalizedFunding8h(fresh, due + 100), 0);
  assert.deepEqual([fresh.fundingAt, fresh.nextFundingAtUpdatedAt], [due + 100, due]);
  assert.deepEqual(calls, { tickers: 2, funding: 1 });
});

test('资金费接口失败时盘口快照照常返回，周期退回合约目录', async () => {
  const { fetchImpl } = venue({ tickers: [ticker('STRCUSDT', '-0.00012')], fundingDown: true });
  const [quote] = await fetchBookSnapshots('bitget', [market('STRCUSDT', 8)], { fetchImpl, now: T0 });
  assert.deepEqual([quote.bid, quote.ask, quote.fundingRate, quote.fundingIntervalHours, quote.nextFundingAt], [92.27, 92.3, -0.00012, 8, undefined]);
});
