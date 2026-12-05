import assert from 'node:assert/strict';
import test from 'node:test';
import { parseIvAlertConfig } from '../src/options/iv-store.ts';
import {
  configToDraft, DEFAULT_CANDIDATE_FILTER, draftDirty, draftToConfig,
  filterCandidates, historyPlotRows, ivPath, termPlotRows,
} from '../web/src/options-iv-form.ts';
import type { IvAlertConfig, IvCandidate, IvTermPoint } from '../web/src/options-iv-types.ts';

test('ivPath 生成正确的查询参数，historyPlotRows 与 termPlotRows 正确映射图表行', () => {
  assert.equal(ivPath('BTC', '90d'), '/api/options/iv?currency=BTC&window=90d');
  assert.equal(ivPath('ETH', '365d'), '/api/options/iv?currency=ETH&window=365d');

  const hist = historyPlotRows([
    { time: 1000, dvol: 45, high: 48, low: 43, rv: 40 },
    { time: 2000, dvol: 62, high: 65, low: 50, rv: null },
  ]);
  assert.equal(hist.rows.length, 2);
  assert.equal(hist.hasRv, true);
  assert.ok(hist.min < 40 && hist.max > 62);

  const term = termPlotRows([
    { expiry: 10, expiryLabel: '2026-12-15', dte: 10, forward: 100_000, atmStrike: 100_000, atmIv: 44, call25Iv: 46, put25Iv: 49, rr25: -3, bf25: 3.5, openInterest: 100, volumeUsd: 10_000, contractCount: 20 },
    { expiry: 20, expiryLabel: '2027-04-04', dte: 120, forward: 102_000, atmStrike: 102_000, atmIv: 51, call25Iv: 53, put25Iv: 56, rr25: -3, bf25: 3.5, openInterest: 300, volumeUsd: 50_000, contractCount: 40 },
  ] satisfies IvTermPoint[]);
  assert.equal(term.rows.length, 2);
  assert.equal(term.rows[1]!.time, 120);
  assert.equal(term.hasSkew, true);
});

test('filterCandidates 按方向、档位、双边报价与排序规则筛选候选合约', () => {
  const mk = (overrides: Partial<IvCandidate>): IvCandidate => ({
    instrumentName: 'BTC-4APR27-100000-C',
    optionType: 'call',
    bucket: 'atm',
    expiry: 1,
    expiryLabel: '2027-04-04',
    dte: 120,
    strike: 100_000,
    forward: 100_000,
    moneynessPct: 0,
    estDelta: 0.52,
    markIv: 50,
    ivVsDvol: 2,
    ivVsAtm: 0,
    bidCoin: 0.09,
    askCoin: 0.095,
    markCoin: 0.092,
    bidUsd: 9000,
    askUsd: 9500,
    markUsd: 9200,
    spreadPct: 5.4,
    openInterest: 200,
    volumeUsd: 30_000,
    ...overrides,
  });
  const list: IvCandidate[] = [
    mk({ instrumentName: 'C1', optionType: 'call', bucket: 'otm25', markIv: 48, spreadPct: 8, openInterest: 100 }),
    mk({ instrumentName: 'P1', optionType: 'put', bucket: 'otm25', markIv: 52, spreadPct: 4, openInterest: 500 }),
    mk({ instrumentName: 'C2', optionType: 'call', bucket: 'tail', markIv: 46, bidCoin: null, bidUsd: null, spreadPct: null, openInterest: 30 }),
  ];

  assert.deepEqual(filterCandidates(list, DEFAULT_CANDIDATE_FILTER).map(c => c.instrumentName), ['C1', 'P1']);
  assert.deepEqual(filterCandidates(list, { ...DEFAULT_CANDIDATE_FILTER, quotedOnly: false }).map(c => c.instrumentName), ['C2', 'C1', 'P1']);
  assert.deepEqual(filterCandidates(list, { ...DEFAULT_CANDIDATE_FILTER, side: 'put' }).map(c => c.instrumentName), ['P1']);
  assert.deepEqual(filterCandidates(list, { ...DEFAULT_CANDIDATE_FILTER, sortBy: 'spread' }).map(c => c.instrumentName), ['P1', 'C1']);
  assert.deepEqual(filterCandidates(list, { ...DEFAULT_CANDIDATE_FILTER, sortBy: 'oi' }).map(c => c.instrumentName), ['P1', 'C1']);
});

test('告警表单与服务端 parseIvAlertConfig 契约一致，拦截非法值并正确跟踪脏状态', () => {
  const saved: IvAlertConfig = {
    enabled: false,
    currencies: ['BTC', 'ETH'],
    lowPercentile365d: 20,
    lowDvolMax: null,
    highPercentile365d: 85,
    spike24hPts: 8,
    backwardationSlopePts: -5,
    cooldownMinutes: 240,
    hysteresisPts: 3,
  };
  const draft = configToDraft(saved);
  assert.equal(draftDirty(draft, saved), false);
  const edited = { ...draft, enabled: true, lowDvolMax: '45.5' };
  assert.equal(draftDirty(edited, saved), true);

  const parsed = draftToConfig(edited);
  assert.ok('config' in parsed);
  // Backend parser must accept the exact frontend payload (D6).
  assert.deepEqual(parseIvAlertConfig(parsed.config), parsed.config);

  assert.ok('error' in draftToConfig({ ...draft, btc: false, eth: false }));
  assert.ok('error' in draftToConfig({ ...draft, lowPercentile365d: '50', highPercentile365d: '50' }));
  assert.ok('error' in draftToConfig({ ...draft, cooldownMinutes: '2' }));
  assert.ok('error' in draftToConfig({ ...draft, backwardationSlopePts: '5' }));
  assert.ok('error' in draftToConfig({ ...draft, hysteresisPts: 'abc' }));
});
