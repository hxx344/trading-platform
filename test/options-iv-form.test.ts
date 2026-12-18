import assert from 'node:assert/strict';
import test from 'node:test';
import { parseIvAlertConfig } from '../src/options/iv-store.ts';
import { createResourceStore } from '../web/src/live-resource.ts';
import {
  configToDraft, DEFAULT_CANDIDATE_FILTER, draftDirty, draftToConfig,
  filterCandidates, historyPlotRows, ivPath, optionsIvRetention, termPlotRows,
} from '../web/src/options/options-iv-form.ts';
import type { IvAlertConfig, IvCandidate, IvCurrency, IvMonitorView, IvTermPoint, IvWindow } from '../web/src/options/options-iv-types.ts';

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

test('optionsIvRetention：币种与窗口独立保留、时钟保护、错误与超期边界', async () => {
  const T0 = Date.UTC(2026, 11, 5, 12, 0, 0);
  const makeIvView = (currency: IvCurrency, window: IvWindow, overrides: Partial<IvMonitorView['detail']> = {}): IvMonitorView => ({
    venue: 'Deribit',
    pollSeconds: 30,
    staleSeconds: 180,
    selectedCurrency: currency,
    window,
    overview: {} as IvMonitorView['overview'],
    detail: {
      currency,
      spot: currency === 'BTC' ? 96_000 : 3_200,
      dvol: 44,
      dvolChange24h: -1,
      dvolChange7d: -2,
      rv: 40,
      ivMinusRv: 4,
      ivRvRatio: 1.1,
      stats: {} as IvMonitorView['detail']['stats'],
      termSummary: {} as IvMonitorView['detail']['termSummary'],
      termStructure: [],
      straddles: [],
      candidates: [],
      regime: { regime: 'neutral', label: '中性', reasons: [] },
      history: [],
      sourceAt: T0,
      receivedAt: T0,
      stale: false,
      errors: [],
      dailyComplete: true,
      ...overrides,
    },
    alertsSummary: { enabled: false, robotAvailable: false, robotName: null, recentCount: 0 },
  });

  const btc = makeIvView('BTC', '90d');
  assert.equal(optionsIvRetention.history, true);
  assert.equal(optionsIvRetention.fresh(btc, T0 + 10_000), true);
  assert.equal(optionsIvRetention.fresh(btc, T0 + 180_000), false, '超过 staleSeconds 即过期');
  assert.equal(optionsIvRetention.fresh(btc, T0 - 1), false, '本机时钟落后时不免检复用');
  assert.equal(optionsIvRetention.fresh(makeIvView('BTC', '90d', { stale: true }), T0 + 1_000), false);
  assert.equal(optionsIvRetention.fresh(makeIvView('BTC', '90d', { errors: ['deribit 503'] }), T0 + 1_000), false);
  assert.equal(optionsIvRetention.fresh(makeIvView('BTC', '90d', { receivedAt: null }), T0 + 1_000), false);

  let now = T0;
  let reads = 0;
  const store = createResourceStore({
    now: () => now,
    hidden: () => false,
    online: () => true,
    setTimer: cb => setTimeout(cb, 1_000_000),
    clearTimer: id => clearTimeout(id as ReturnType<typeof setTimeout>),
    listen: () => () => {},
  });
  const sourceOf = (currency: IvCurrency, window: IvWindow) => ({
    intervalMs: 30_000,
    retain: optionsIvRetention,
    read: async () => { reads++; return makeIvView(currency, window, { receivedAt: now }); },
  });

  let snap: { data: IvMonitorView | null; status: string; cached?: boolean } | null = null;
  const leaveBtc = store.subscribe(ivPath('BTC', '90d'), sourceOf('BTC', '90d'), s => { snap = s; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(reads, 1);
  leaveBtc();

  // 切 ETH 后再切回 BTC（30s 内）秒开免请求
  now += 5_000;
  const leaveEth = store.subscribe(ivPath('ETH', '90d'), sourceOf('ETH', '90d'), s => { snap = s; });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(reads, 2);
  assert.equal(snap!.data?.selectedCurrency, 'ETH');
  leaveEth();

  now += 2_000;
  const leaveBtc2 = store.subscribe(ivPath('BTC', '90d'), sourceOf('BTC', '90d'), s => { snap = s; });
  assert.equal(reads, 2, '30s 有效期内切回 BTC 不重读');
  assert.equal(snap!.cached, true);
  assert.equal(snap!.data?.selectedCurrency, 'BTC');
  leaveBtc2();

  // 过期后切回 ETH：立现缓存同时后台刷新
  now += 40_000;
  const ethUpdates: { status: string; cached?: boolean; receivedAt: number | null }[] = [];
  const leaveEth2 = store.subscribe(ivPath('ETH', '90d'), sourceOf('ETH', '90d'), s => {
    ethUpdates.push({ status: s.status, cached: s.cached, receivedAt: s.data?.detail.receivedAt ?? null });
  });
  assert.equal(ethUpdates[0]?.cached, true);
  assert.equal(ethUpdates[0]?.status, 'loading');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(reads, 3);
  assert.equal(ethUpdates.at(-1)?.status, 'ready');
  assert.equal(ethUpdates.at(-1)?.receivedAt, now);
  leaveEth2();

  // 停用仅清理 /api/options/iv*（与 isOptionsIvKey 同谓词）
  const matchOptionsIv = (k: string) => k === '/api/options/iv' || k.startsWith('/api/options/iv?');
  store.invalidate(matchOptionsIv, new Error('已关闭'));
  const leaveBtc3 = store.subscribe(ivPath('BTC', '90d'), sourceOf('BTC', '90d'), s => { snap = s; });
  assert.equal(snap!.data, null);
  leaveBtc3();
});
