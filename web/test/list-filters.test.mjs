import assert from 'node:assert/strict';
import test from 'node:test';
import { parseListFilters } from '../src/shared/use-list-filters.ts';
import { opportunityLink, withoutMonitorLink, withoutOpportunityLink } from '../src/monitor/monitor-link.ts';

test('列表筛选只恢复声明的值，保留 false 和空输入，逐项拒绝损坏值', () => {
  const fields = { query: '', active: true, mode: ['selected', 'all'] };
  const defaults = { query: '', active: true, mode: 'selected' };
  for (const raw of [null, 1, 'all', [], { query: 'x'.repeat(257), active: 1, mode: 'old' }]) {
    assert.deepEqual(parseListFilters(fields, raw), defaults);
  }
  assert.deepEqual(parseListFilters(fields, { query: 'ETH', active: 'false', mode: 'all', order: {} }),
    { query: 'ETH', active: true, mode: 'all' });
  assert.deepEqual(parseListFilters(fields, { query: '', active: false }), { ...defaults, active: false });
});

test('合约价差跳转仅接受无歧义的标的与方向，退出指向时保留无关参数', () => {
  const url = 'https://tp.local/?lang=zh&monitor=perpetual&symbol=ETH&longExchange=bybit&shortExchange=binance#/monitor';
  assert.deepEqual(opportunityLink(new URL(url).searchParams), { symbol: 'ETH', longExchange: 'bybit', shortExchange: 'binance' });
  for (const params of ['symbol=ETH&symbol=BTC', 'symbol=ETH&longExchange=bad/venue', 'shortExchange=']) {
    assert.deepEqual(opportunityLink(new URLSearchParams(params)), {});
  }
  assert.equal(withoutOpportunityLink(url), 'https://tp.local/?lang=zh&monitor=perpetual#/monitor');
  assert.equal(withoutMonitorLink(url), 'https://tp.local/?lang=zh#/monitor');
});
