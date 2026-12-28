import assert from 'node:assert/strict';
import test from 'node:test';
import { filterText, parseListFilters } from '../src/shared/use-list-filters.ts';
import { parseLocalDateTimeMs, savedLogRange } from '../src/operations/logs-query-model.ts';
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

test('有限数值和空选项按原类型恢复，禁止未知窗口、畸形标识和控制字符', () => {
  const fields = { days: [7, 30, null], pageSize: [50, 20, 100], q: filterText(4), key: filterText(5, /^[a-z:]+$/) };
  assert.deepEqual(parseListFilters(fields, { days: null, pageSize: 100, q: '行情', key: 'a:b', page: 9 }),
    { days: null, pageSize: 100, q: '行情', key: 'a:b' });
  assert.deepEqual(parseListFilters(fields, { days: '30', pageSize: 1e9, q: 'a\nb', key: 'a&b' }),
    { days: 7, pageSize: 50, q: '', key: '' });
  assert.equal(parseListFilters(fields, { q: '12345' }).q, '');
});

test('日志仅恢复有效的本地时间区间，允许单边时间，倒置或损坏时不套用半个区间', () => {
  const a = '2026-01-01T01:30', b = '2026-01-01T02:00';
  assert.deepEqual(savedLogRange(a, b), { fromMs: parseLocalDateTimeMs(a), toMs: parseLocalDateTimeMs(b) });
  assert.deepEqual(savedLogRange('', b), { fromMs: null, toMs: parseLocalDateTimeMs(b) });
  assert.deepEqual(savedLogRange(a, ''), { fromMs: parseLocalDateTimeMs(a), toMs: null });
  for (const [from, to] of [[b, a], ['broken', b], [a, 'bad'], ['', ''], [a, b + 'Z'],
    ['2026-02-30T08:00', ''], ['', '2026-01-01T24:00']]) {
    assert.equal(savedLogRange(from, to), null);
  }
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
