// The asset page's wording rules (web/src/asset-format.ts, taken from the workbench pages): stale badges, the fx state,
// the trend headline, the monthly hint, the order of the daily change lines and the wallet detail lines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  amountTick, assetComposition, assetRangeChange, badge, compositionScopeLabel, compositionTiles, compositionWarning,
  dailyBarWindow, dailyItems, dailyProfitBars, detailLine, detailNote, detailSubtitle, detailTitle, fxView, money,
  monthlyHint, periodDetail, periodSource, priceText, quantityText, selectedTrend, statusTone, trendPlotPoints,
  trendSummary, trendTickFormat, zhMoney, type AssetRange,
} from '../web/src/asset/asset-format.ts';
import type { Asset, Period } from '../src/asset/types.ts';
import type { DailyChange } from '../src/asset/daily-changes.ts';
import type { MonthlyPerformance } from '../src/asset/performance-metrics.ts';
import type { AssetHistoryView, TrendPoint } from '../src/asset/views.ts';

const NOW = Date.parse('2026-11-10T04:00:00Z');
const asset = (extra: Partial<Asset>): Asset => ({ id: 'row-1', project: 'bybit', kind: '交易所', quantity: null, price: null, value: 100, cell: 'D2', mode: 'bybit', updatedAt: new Date(NOW).toISOString(), status: '已同步', ...extra });

test('#210 相同期次与导入时间也不能显示另一代的行；未导入与已知空明细不同', () => {
  const reply = { imported: true, importedAt: new Date(NOW).toISOString(), generation: 'B', id: 'P1', rows: [asset({ project: '乙账本钱包' })] };
  assert.equal(periodDetail('A', 'P1', reply), 'changed');
  assert.equal(periodDetail('B', 'P2', reply), 'changed');
  assert.equal(periodDetail('B', 'P1', reply), reply.rows);
  assert.deepEqual(periodDetail('B', 'P1', { ...reply, rows: [] }), []);
  assert.equal(periodDetail('B', 'P1', { imported: false, importedAt: null, generation: null, id: 'P1', rows: [] }), 'unimported');
});

test('金额交替显示不同精度、负数、缺值与千位缩写时保持各自口径', () => {
  assert.deepEqual([money(1234.56789), money(0.000001, 6), money(1200, 0), money(7.1, 4), money(-1234.5)],
    ['1,234.57', '0.000001', '1,200', '7.1000', '-1,234.50']);
  assert.deepEqual([zhMoney(null), zhMoney(-1256), amountTick(-1234), amountTick(99)], ['—', '-1,256.00', '-1.2k', '99']);
});

test('资产走势纵轴保留窄区间的相邻刻度，整百刻度仍可缩写', () => {
  const narrow = [10000, 10050, 10100, 10150, 10200];
  assert.deepEqual(narrow.map(trendTickFormat(narrow)), ['10000', '10050', '10100', '10150', '10200']);
  const wide = [-2000, 0, 2000];
  assert.deepEqual(wide.map(trendTickFormat(wide)), ['-2k', '0', '2k']);
});

test('资产页文案：同步值超过 5 分钟、行情超过 15 分钟显示过期，手动估值与读取失败不改标签', () => {
  assert.equal(badge(asset({ updatedAt: new Date(NOW - 299_000).toISOString() }), NOW), '已同步');
  assert.equal(badge(asset({ updatedAt: new Date(NOW - 301_000).toISOString() }), NOW), '数据已过期 · 保留旧值');
  assert.equal(badge(asset({ updatedAt: new Date(NOW - 301_000).toISOString(), error: '超时' }), NOW), '已同步');
  assert.equal(badge(asset({ mode: 'market', status: '行情已更新', updatedAt: new Date(NOW - 901_000).toISOString() }), NOW), '行情已过期 · 保留旧值');
  assert.equal(badge(asset({ mode: 'manual', status: '手动估值', updatedAt: '2020-01-01T00:00:00Z' }), NOW), '手动估值');
  assert.equal(statusTone(asset({ mode: 'manual' }), '手动估值'), '');
  assert.equal(statusTone(asset({}), '数据已过期 · 保留旧值'), 'amber');
  assert.equal(statusTone(asset({}), '已同步'), 'live');
});

test('资产页文案：汇率超过 5 分钟或失败时标为待更新或保留旧值', () => {
  const fetchedAt = new Date(NOW - 60_000).toISOString();
  assert.deepEqual(fxView({ source: 'Coinbase', fetchedAt, rateDate: null, error: null }, NOW).state, '自动更新');
  assert.equal(fxView({ source: 'Coinbase', fetchedAt: new Date(NOW - 301_000).toISOString(), rateDate: null, error: null }, NOW).state, '待更新');
  assert.equal(fxView({ source: 'Coinbase', fetchedAt, rateDate: null, error: '超时' }, NOW).state, '更新失败 · 保留旧值');
  assert.deepEqual(fxView({ source: 'Frankfurter', fetchedAt, rateDate: '2026-11-09', error: null }, NOW), { stale: false, source: 'Frankfurter / ECB（日度参考）', state: '自动更新', when: '报价日期 2026-11-09' });
  assert.equal(fxView({ source: 'saved', fetchedAt: null, rateDate: null, error: null }, NOW).stale, true);
});

test('资产页文案：走势首末点有缺失估值时不给变化额并说明缺在哪', () => {
  const point = (date: string, adjusted: number, missingValues = 0) => ({ date, adjusted, missingValues }) as unknown as TrendPoint;
  assert.equal(trendSummary([point('2026-11-01', 100), point('2026-11-09', 160)]).change, 60);
  const gap = trendSummary([point('2026-11-01', 100, 2), point('2026-11-09', 160)]);
  assert.deepEqual([gap.change, gap.incomplete], [null, '起点 2026-11-01 有 2 项估值缺失']);
  assert.deepEqual(trendSummary([point('2026-11-01', 100, 1)]).incomplete, '起点 2026-11-01 有 1 项估值缺失', '只有一点时不重复说终点');
  assert.equal(trendSummary([]).change, null);
});

test('资产走势作图：跨度超过两个月每 3 天、超过半年每 7 天取一点，留首点、优先完整快照，不改数值', () => {
  const at = (date: string, adjusted: number, missingValues = 0) => ({ date, time: Date.parse(date + 'T00:00:00+08:00'), adjusted, missingValues }) as unknown as TrendPoint;
  const days = (from: string, count: number) => Array.from({ length: count }, (_, i) => at(new Date(Date.parse(from + 'T00:00:00Z') + i * 86_400_000).toISOString().slice(0, 10), 100 + i));
  const short = days('2026-09-01', 60);
  assert.equal(trendPlotPoints(short).length, 60, '两个月内保留每日');
  const year = days('2026-01-01', 300);
  const weekly = trendPlotPoints(year);
  assert.equal(weekly[0], year[0]);
  assert.equal(weekly.at(-1), year.at(-1));
  assert.deepEqual(weekly.slice(1).map(point => point.adjusted).slice(-3), [385, 392, 399], '桶以最新快照为终点，每 7 天一点');
  assert.equal(weekly.length, 44);
  const mid = trendPlotPoints(days('2026-06-01', 90));
  assert.deepEqual(mid.slice(-2).map(point => point.adjusted), [186, 189]);
  const partial = [...year.slice(0, -1), at('2026-10-27', 1, 3)];
  assert.equal(trendPlotPoints(partial).at(-1)!.adjusted, 398, '桶内最新快照估值不全时取较早的完整快照');
  assert.deepEqual(trendPlotPoints([]), []);
});

test('每日盈亏柱：只有相邻两天且估值完整才画柱，隔天的变化只留给提示，不摊到缺失日期', () => {
  const at = (date: string, adjusted: number, missingValues = 0) => ({ date, time: Date.parse(date + 'T00:00:00+08:00'), adjusted, missingValues }) as unknown as TrendPoint;
  const bars = dailyProfitBars([at('2026-11-01', 100), at('2026-11-02', 130), at('2026-11-03', 110), at('2026-11-06', 150), at('2026-11-07', 1, 2), at('2026-11-08', 160), at('2026-11-09', 160)]);
  assert.deepEqual(bars.map(bar => bar.date), ['2026-11-02', '2026-11-03', '2026-11-06', '2026-11-07', '2026-11-08', '2026-11-09'], '首份快照没有前值');
  assert.deepEqual(bars.map(bar => bar.bar), [30, -20, null, null, null, 0]);
  assert.deepEqual(bars.map(bar => bar.change), [30, -20, 40, null, null, 0], '隔天的变化保留，估值不完整的两侧都不算');
  assert.deepEqual([bars[2].gapDays, bars[2].previousDate], [3, '2026-11-03']);
  assert.deepEqual(dailyProfitBars([at('2026-11-01', 100)]), []);
  assert.deepEqual(dailyProfitBars([]), []);
});

test('每日变化横轴只裁掉两端不可比日，保留真实零值和区间内连续缺口', () => {
  const at = (date: string, adjusted: number, missingValues = 0) => ({ date, time: Date.parse(date + 'T00:00:00+08:00'), adjusted, missingValues }) as TrendPoint;
  const trend = [
    at('2025-06-01', 10), at('2025-12-29', 100), at('2025-12-30', 100),
    at('2026-01-02', 80), at('2026-01-03', 70), at('2026-01-04', 0, 1),
    at('2026-01-05', 90), at('2026-01-06', 115), at('2026-01-08', 180),
  ];
  const period = dailyBarWindow(dailyProfitBars(trend));
  assert.ok(period);
  assert.deepEqual([period.first.date, period.last.date], ['2025-12-30', '2026-01-06']);
  assert.deepEqual(period.rows.map(row => row.bar), [0, null, -10, null, null, 25]);
  assert.deepEqual([period.high.bar, period.low.bar, period.missing], [25, -10, 5]);
  assert.deepEqual(period.gaps, [
    { from: at('2025-12-31', 0).time, to: trend[4].time },
    { from: trend[5].time, to: trend[7].time },
  ]);
  const only = dailyBarWindow(dailyProfitBars(trend.slice(0, 4)));
  assert.ok(only && only.first === only.last && only.first.bar === 0 && !only.missing);
  assert.equal(dailyBarWindow(dailyProfitBars(trend.slice(0, 2))), null);
  assert.equal(dailyBarWindow([]), null);
});

test('资产页文案：当月表现的提示按快照数、间隔与收益率是否可算区分', () => {
  const month = (extra: Partial<MonthlyPerformance>) => ({ snapshotCount: 5, daysSpan: 28, returnRate: 0.0123, startDate: '2026-10-01', endDate: '2026-10-29', ...extra }) as MonthlyPerformance;
  assert.equal(monthlyHint(null), '本月还没有快照');
  assert.match(monthlyHint(month({ snapshotCount: 1 })), /需要两个不同日期，首末快照间隔至少 7 天/);
  assert.match(monthlyHint(month({ daysSpan: 6 })), /至少 7 天/);
  assert.match(monthlyHint(month({ returnRate: null })), /估值须完整/);
  assert.equal(monthlyHint(month({})), '当月 +1.23% · 2026-10-01 — 2026-10-29 · 28 天');
});

test('资产页文案：每日变化按金额绝对值排序，出金与未归因单列', () => {
  const day = {
    sources: [
      { id: 'row-1', project: 'bybit', kind: '交易所', previous: 100, current: 90, change: -10, details: [] },
      { id: 'row-2', project: '冷钱包', kind: '', previous: null, current: null, change: 0, details: [] },
    ],
    withdrawnChange: 50, unattributed: 3, partial: true,
  } as unknown as DailyChange;
  const items = dailyItems(day);
  assert.deepEqual(items.map(item => item.key), ['withdrawn', 'row:row-1', 'unattributed', 'row:row-2']);
  assert.equal(items.find(item => item.key === 'row:row-2')!.detail, '估值缺失');
  assert.equal(items.find(item => item.key === 'unattributed')!.label, '未归因变化');
  assert.equal(dailyItems({ ...day, partial: false }).find(item => item.key === 'unattributed')!.label, '原表合计差异');
});

test('资产页文案：钱包类明细的备注行不带币种，无报价的代币显示未估值', () => {
  assert.deepEqual(detailLine('hyperliquid', { coin: '—', account: '说明', quantity: 0, value: 0, price: 0 }), { coin: null, quantity: '—', value: '—' });
  assert.deepEqual(detailLine('hyperliquid', { coin: 'PURR', account: '现货', quantity: 2, value: 0, price: 0 }), { coin: 'PURR', quantity: '2.000000', value: '未估值' });
  assert.deepEqual(detailLine('bybit', { coin: 'USDT', account: '统一账户', quantity: 2, value: 0, price: 0 }), { coin: 'USDT', quantity: '2.000000', value: '0.00' });
});

test('资产页文案：历史记录的来源说明', () => {
  const period = (extra: Partial<Period>): Period => ({ id: 'P1', date: '2026-10-01', total: 1, fx: 7, cny: 7, future: false, difference: 0, ...extra });
  assert.equal(periodSource(period({})), '原表 P1');
  assert.equal(periodSource(period({ missingValues: 1 })), '原表 P1 · 部分估值');
  assert.equal(periodSource(period({ future: true })), '原表预填');
  assert.equal(periodSource(period({ archived: true })), '导入前示例记录');
  assert.equal(periodSource(period({ id: 'daily-2026-11-01' })), '当日最后更新');
  assert.equal(periodSource(period({ id: 'daily-2026-11-01', partial: true })), '当日快照 · 含旧值');
});

test('资产页文案：DEX 价差聚合行与明细口径', () => {
  const row = asset({ project: 'DEX 价差', kind: '资产', mode: 'dex-spread', value: 1200, status: '只读同步 · 2 个账号' });
  assert.equal(quantityText(row, true), '账户总值');
  assert.equal(priceText(row, true), '—');
  assert.equal(detailTitle('dex-spread'), '账户总值明细');
  assert.match(detailSubtitle(row), /^估值时间 .* · 账户总值 \/ USD$/);
  assert.deepEqual(detailLine('dex-spread', { coin: '—', account: '已去重（已在资产连接中计入）：Entropy（Hyperliquid）', quantity: 0, value: 0, price: 0 }), { coin: null, quantity: '—', value: '—' });
  assert.deepEqual(detailLine('dex-spread', { coin: 'USDG', account: 'Lighter RH / 账户总值（含未实现盈亏）', quantity: 500, value: 500, price: 1 }), { coin: 'USDG', quantity: '500.000000', value: '500.00' });
  assert.match(detailNote('dex-spread'), /DEX 价差/);
  assert.match(detailNote('dex-spread'), /去重/);
});

test('资产页文案：EVM 钱包汇总行按地址总值显示，45 分钟内不算过期', () => {
  const row = asset({ project: 'EVM 钱包', kind: '资产', mode: 'evm-wallet', value: 800, status: '只读同步 · 2 个地址', updatedAt: new Date(NOW - 40 * 60_000).toISOString() });
  assert.equal(badge(row, NOW), '只读同步 · 2 个地址');
  assert.equal(badge({ ...row, updatedAt: new Date(NOW - 46 * 60_000).toISOString() }, NOW), '数据已过期 · 保留旧值');
  assert.equal(quantityText(row, true), '地址总值');
  assert.equal(priceText(row, true), '—');
  assert.equal(detailTitle('evm-wallet'), '账户总值明细');
  assert.match(detailSubtitle(row), /^估值时间 .* · 账户总值 \/ USD$/);
  assert.deepEqual(detailLine('evm-wallet', { coin: 'NOPRICE', account: '主钱包 / BNB Chain · 钱包 · 余额', quantity: 50, value: 0, price: 0 }), { coin: 'NOPRICE', quantity: '50.000000', value: '未估值' });
  assert.match(detailNote('evm-wallet'), /Zerion/);
  assert.match(detailNote('evm-wallet'), /借款按负数/);
});

// ============================================================================
// #215 资产构成与区间切换的缺值、负值及日期边界不变量（独立账本事实，不复用被测函数算期望）
// ============================================================================

test('#215 持仓构成：混合正值、负值借款、零值、缺值、旧值、出金与交易所明细时不变量守恒', () => {
  const now = Date.UTC(2026, 11, 16, 4, 0, 0);
  const fresh = new Date(now - 60_000).toISOString();
  const staleSync = new Date(now - 301_000).toISOString();
  const staleMarket = new Date(now - 901_000).toISOString();
  const freshEvm = new Date(now - 40 * 60_000).toISOString();

  // 独立账本事实（显式手算期望值，不复用 assetComposition）
  const ledgerRows: Asset[] = [
    // 正值 1（交易所名归一化 bybit -> Bybit，附带 details 账户明细不得重复累加）
    asset({
      id: 'r-bybit', project: 'bybit', mode: 'bybit', value: 10_000, updatedAt: fresh, status: '已同步',
      details: [
        { coin: 'USDT', account: '统一账户', quantity: 6_000, price: 1, value: 6_000 },
        { coin: 'BTC', account: '资金账户', quantity: 0.04, price: 100_000, value: 4_000 },
      ],
    }),
    // 正值 2（旧值：超过 5 分钟同步窗口）
    asset({ id: 'r-binance', project: 'binance', mode: 'binance', value: 5_000, updatedAt: staleSync, status: '已同步' }),
    // 正值 3（EVM 钱包 40 分钟未超 45 分钟窗口，不算旧值）
    asset({ id: 'r-evm', project: 'EVM 钱包', mode: 'evm-wallet', value: 3_000, updatedAt: freshEvm, status: '只读同步 · 1 个地址' }),
    // 正值 4 & 5（进入「其他」：1_990 + 10 = 2_000；其中 r-dust 占 10 / 20_000 = 0.05% < 0.1%，且行情已过期）
    asset({ id: 'r-manual', project: '冷钱包', mode: 'manual', value: 1_990, updatedAt: '2020-01-01T00:00:00Z', status: '手动估值' }),
    asset({ id: 'r-dust', project: '零头币', mode: 'market', quantity: 10, price: 1, value: 10, updatedAt: staleMarket, status: '行情已更新' }),
    // 负值借款（计入实际持有与 negative 提示，不进构成正值分母；同时带同步报错计入旧值）
    asset({ id: 'r-borrow', project: 'DeFi 借款', mode: 'okx', value: -1_500, updatedAt: fresh, status: '已同步', error: '限流' }),
    // 零值（既不进正值分母也不算负值）
    asset({ id: 'r-zero', project: '空户', mode: 'manual', value: 0, updatedAt: fresh, status: '手动估值' }),
    // 缺值 1（value: null）
    asset({ id: 'r-null', project: '缺价钱包', mode: 'gate', value: null, updatedAt: fresh, status: '同步失败', error: '超时' }),
    // 缺值 2（market 行 quantity=null 且 value=0，knownAssetValue 判定为缺失而非 0）
    asset({ id: 'r-mkt-unknown', project: '未知数量代币', mode: 'market', quantity: null, price: 2, value: 0, updatedAt: fresh, status: '行情已更新' }),
    // 出金与带空格出金（必须完全排除，既不进构成也不计缺值/旧值）
    asset({ id: 'r-wd1', project: '出金', mode: 'manual', value: 4_000, updatedAt: fresh, status: '手动估值' }),
    asset({ id: 'r-wd2', project: ' 出金 ', mode: 'gate', value: null, updatedAt: staleSync, status: '同步失败', error: '超时' }),
  ];

  // 独立手算预期：
  // 正值分母 = 10_000 + 5_000 + 3_000 + 1_990 + 10 = 20_000（不含出金 4_000、不含负值 -1_500、不双计 details 10_000）
  // 实际持有总额 = 20_000 + (-1_500) + 0 = 18_500
  // 「其他」= 1_990 + 10 = 2_000（2 项）
  // 缺失项 = 2（r-null + r-mkt-unknown，不含 r-wd2）
  // 旧值项 = 3（r-binance 超 5m + r-dust 行情超 15m + r-borrow 有 error；r-evm 40m 新鲜、r-manual 手动不标旧、r-null 缺失已跳过）
  const comp = assetComposition(ledgerRows, now);
  assert.equal(comp.total, 20_000);
  assert.equal(comp.negative, -1_500);
  assert.equal(comp.total + comp.negative, 18_500, '实际持有必须包含负值借款');
  assert.equal(comp.missing, 2);
  assert.equal(comp.stale, 3);
  assert.deepEqual(
    comp.holdings.map(h => ({ name: h.name, value: h.value, count: h.count })),
    [
      { name: 'Bybit', value: 10_000, count: 1 },
      { name: 'Binance', value: 5_000, count: 1 },
      { name: 'EVM 钱包', value: 3_000, count: 1 },
      { name: '其他', value: 2_000, count: 2 },
    ],
  );
  assert.equal(comp.holdings.reduce((sum, h) => sum + h.value, 0), 20_000, '「其他」合并后构成总额必须守恒');
  assert.equal(compositionScopeLabel(comp.negative), '仅正估值');
  assert.equal(
    compositionWarning(comp),
    '部分估值，缺失 2 项 · 3 项沿用旧值 · 负值合计 $-1,500.00，已计入实际持有，未计入占比',
  );

  const tiles = compositionTiles(comp.holdings, comp.total);
  assert.equal(tiles.length, 4);
  assert.deepEqual(tiles.map(t => t.share), ['50%', '25%', '15%', '10%']);
  let area = 0;
  for (const tile of tiles) {
    assert.ok(Number.isFinite(tile.x) && tile.x >= 0);
    assert.ok(Number.isFinite(tile.y) && tile.y >= 0);
    assert.ok(Number.isFinite(tile.width) && tile.width > 0);
    assert.ok(Number.isFinite(tile.height) && tile.height > 0);
    area += tile.width * tile.height;
  }
  assert.ok(Math.abs(area - 360 * 180) < 1e-6, '构成矩形面积之和须等于画布 360×180');

  // 极小正值占比 (<0.1%) 显示 '<0.1%'，不生成 NaN/Infinity
  const tinyComp = assetComposition([
    asset({ id: 't1', project: '主仓', mode: 'manual', value: 100_000 }),
    asset({ id: 't2', project: '微仓', mode: 'manual', value: 50 }),
  ], now);
  const tinyTiles = compositionTiles(tinyComp.holdings, tinyComp.total);
  assert.deepEqual(tinyTiles.map(t => t.share), ['100%', '<0.1%']);
});

test('#215 持仓构成全空态（全零、全负、全缺值、仅出金、空表）：绝不产生 NaN/Infinity 或误导比例', () => {
  const now = Date.UTC(2026, 11, 16, 4, 0, 0);
  const fresh = new Date(now - 30_000).toISOString();
  const cases: {
    name: string;
    rows: Asset[];
    expected: { missing: number; stale: number; negative: number; scope: string; warning: string | null };
  }[] = [
    {
      name: '空数组',
      rows: [],
      expected: { missing: 0, stale: 0, negative: 0, scope: '实际持有', warning: null },
    },
    {
      name: '全零',
      rows: [
        asset({ id: 'z1', project: 'A', mode: 'manual', value: 0, updatedAt: fresh }),
        asset({ id: 'z2', project: 'B', mode: 'bybit', value: 0, updatedAt: fresh, status: '已同步' }),
      ],
      expected: { missing: 0, stale: 0, negative: 0, scope: '实际持有', warning: null },
    },
    {
      name: '全负（含旧值负资产）',
      rows: [
        asset({ id: 'n1', project: 'Aave 借款', mode: 'evm-wallet', value: -800, updatedAt: fresh, status: '已同步' }),
        asset({ id: 'n2', project: '空头负债', mode: 'okx', value: -200.5, updatedAt: fresh, status: '已同步', error: '超时' }),
      ],
      expected: {
        missing: 0,
        stale: 1,
        negative: -1000.5,
        scope: '仅正估值',
        warning: '1 项沿用旧值 · 负值合计 $-1,000.50，已计入实际持有，未计入占比',
      },
    },
    {
      name: '全缺值（含 null、NaN 与未知数量 market 零值）',
      rows: [
        asset({ id: 'm1', project: 'A', mode: 'binance', value: null, updatedAt: fresh }),
        asset({ id: 'm2', project: 'B', mode: 'manual', value: Number.NaN, updatedAt: fresh }),
        asset({ id: 'm3', project: 'C', mode: 'market', quantity: null, value: 0, updatedAt: fresh }),
      ],
      expected: { missing: 3, stale: 0, negative: 0, scope: '实际持有', warning: '部分估值，缺失 3 项' },
    },
    {
      name: '仅出金行',
      rows: [
        asset({ id: 'w1', project: '出金', mode: 'manual', value: 9_999, updatedAt: fresh }),
        asset({ id: 'w2', project: ' 出金 ', mode: 'manual', value: 500, updatedAt: fresh }),
      ],
      expected: { missing: 0, stale: 0, negative: 0, scope: '实际持有', warning: null },
    },
  ];

  for (const tc of cases) {
    const comp = assetComposition(tc.rows, now);
    const tiles = compositionTiles(comp.holdings, comp.total);
    assert.deepEqual(comp.holdings, [], `${tc.name} 应为空持仓`);
    assert.equal(comp.total, 0, `${tc.name} 正值分母应为 0`);
    assert.deepEqual(tiles, [], `${tc.name} 不得绘制任何分块`);
    assert.equal(comp.missing, tc.expected.missing, `${tc.name} missing`);
    assert.equal(comp.stale, tc.expected.stale, `${tc.name} stale`);
    assert.equal(comp.negative, tc.expected.negative, `${tc.name} negative`);
    assert.equal(compositionScopeLabel(comp.negative), tc.expected.scope, `${tc.name} scope`);
    assert.equal(compositionWarning(comp), tc.expected.warning, `${tc.name} warning`);
  }
});

test('#215 selectedTrend：7/30/90/all 北京 00:00+08:00 左界 -1/0/+1ms 精确切片且不改全历史年化', () => {
  // 2026-12-16 00:00:00+08:00 === 2026-12-15T16:00:00.000Z（纯 UTC 独立计算，不依赖宿主本地时区）
  const DAY = 86_400_000;
  const today = '2026-12-16';
  const todayMidnightBj = Date.UTC(2026, 11, 15, 16, 0, 0);
  const pt = (date: string, time: number, adjusted: number, missingValues = 0): TrendPoint => ({
    id: 'daily-' + date, date, time, total: adjusted, fx: 7.2, cny: adjusted * 7.2, future: false,
    difference: 0, held: adjusted, withdrawn: 0, adjusted, recorded: adjusted, missingValues, partial: false,
  });

  for (const range of [7, 30, 90] as const) {
    const boundary = todayMidnightBj - range * DAY;
    const before1ms = pt('before', boundary - 1, 100);
    const exact0ms = pt('exact', boundary, 200);
    const after1ms = pt('after', boundary + 1, 300);
    const endPt = pt(today, todayMidnightBj, 400);
    const annualized = {
      referenceMonth: '2026-12',
      monthlyPeriod: null,
      monthlyAnnualized: 0.12,
      overallAnnualized: 0.25,
      daysSpan: 120,
    };
    const history = {
      imported: true,
      today,
      trend: [before1ms, exact0ms, after1ms, endPt],
      annualized,
    } as unknown as AssetHistoryView;

    const sliced = selectedTrend(history, range);
    assert.deepEqual(
      sliced.map(p => p.time),
      [boundary, boundary + 1, todayMidnightBj],
      `range=${range} 须剔除左界 -1ms 并保留 0ms 与 +1ms`,
    );
    assert.equal(selectedTrend(history, 'all').length, 4, 'all 区间保留全部快照含左界前点');
    assert.deepEqual(history.annualized, annualized, '切换区间不得改动全历史年化字段');
  }

  // 近 7 天连续 8 日快照保留全部 8 个端点，恰构成 7 根每日变化柱
  const eightDays: TrendPoint[] = Array.from({ length: 8 }, (_, idx) => {
    const time = todayMidnightBj - (7 - idx) * DAY;
    const d = new Date(time + 8 * 3_600_000).toISOString().slice(0, 10);
    return pt(d, time, 1_000 + idx * 50);
  });
  const history7 = { imported: true, today, trend: [pt('2026-12-08', todayMidnightBj - 8 * DAY, 900), ...eightDays] } as unknown as AssetHistoryView;
  const sliced7 = selectedTrend(history7, 7);
  assert.equal(sliced7.length, 8);
  assert.equal(dailyProfitBars(sliced7).filter(b => b.bar !== null).length, 7);

  // 未导入与 null 历史返回空数组
  assert.deepEqual(selectedTrend(null, 7), []);
  assert.deepEqual(selectedTrend({ imported: false, today, trend: eightDays } as unknown as AssetHistoryView, 'all'), []);
});

test('#215 assetRangeChange：空序列、单端点、缺估值端点与非正起点均不生成虚假收益率或 NaN/Infinity', () => {
  const pt = (date: string, adjusted: number, missingValues = 0): TrendPoint => ({
    id: 'daily-' + date, date, time: Date.parse(date + 'T00:00:00+08:00'), total: adjusted, fx: 7.2, cny: adjusted * 7.2,
    future: false, difference: 0, held: adjusted, withdrawn: 0, adjusted, recorded: adjusted, missingValues, partial: false,
  });
  const table: {
    name: string;
    range: AssetRange;
    trend: TrendPoint[];
    expected: { label: string; valid: boolean; change: number | null; rate: number | null; rateText: string; subMatch: RegExp };
  }[] = [
    {
      name: '空序列',
      range: 7,
      trend: [],
      expected: { label: '近 7 天表内变化', valid: false, change: null, rate: null, rateText: '—', subMatch: /^需两日完整快照$/ },
    },
    {
      name: '单端点',
      range: 30,
      trend: [pt('2026-12-16', 1_000)],
      expected: { label: '近 30 天表内变化', valid: false, change: null, rate: null, rateText: '—', subMatch: /^需两日完整快照$/ },
    },
    {
      name: '起点估值缺失',
      range: 90,
      trend: [pt('2026-12-01', 1_000, 2), pt('2026-12-16', 1_200, 0)],
      expected: { label: '近 90 天表内变化', valid: false, change: null, rate: null, rateText: '—', subMatch: /起点 2026-12-01 有 2 项估值缺失/ },
    },
    {
      name: '终点估值缺失',
      range: 'all',
      trend: [pt('2026-12-01', 1_000, 0), pt('2026-12-16', 1_200, 1)],
      expected: { label: '全期间表内变化', valid: false, change: null, rate: null, rateText: '—', subMatch: /终点 2026-12-16 有 1 项估值缺失/ },
    },
    {
      name: '起点为零（禁止除以 0 产生 Infinity）',
      range: 7,
      trend: [pt('2026-12-09', 0), pt('2026-12-16', 500)],
      expected: { label: '近 7 天表内变化', valid: true, change: 500, rate: null, rateText: '—', subMatch: /^\$ \+500\.00 · 起始资产非正$/ },
    },
    {
      name: '起点为负（禁止生成符号反转虚假收益率）',
      range: 30,
      trend: [pt('2026-11-16', -200), pt('2026-12-16', 300)],
      expected: { label: '近 30 天表内变化', valid: true, change: 500, rate: null, rateText: '—', subMatch: /^\$ \+500\.00 · 起始资产非正$/ },
    },
    {
      name: '正常正起点盈利',
      range: 7,
      trend: [pt('2026-12-09', 2_000), pt('2026-12-16', 2_250)],
      expected: { label: '近 7 天表内变化', valid: true, change: 250, rate: 0.125, rateText: '+12.50%', subMatch: /^\$ \+250\.00$/ },
    },
    {
      name: '正常正起点亏损',
      range: 'all',
      trend: [pt('2026-01-01', 2_000), pt('2026-12-16', 1_800)],
      expected: { label: '全期间表内变化', valid: true, change: -200, rate: -0.1, rateText: '-10.00%', subMatch: /^\$ -200\.00$/ },
    },
  ];

  for (const tc of table) {
    const view = assetRangeChange(tc.trend, tc.range);
    assert.equal(view.label, tc.expected.label, `${tc.name} label`);
    assert.equal(view.valid, tc.expected.valid, `${tc.name} valid`);
    assert.equal(view.change, tc.expected.change, `${tc.name} change`);
    assert.equal(view.rate, tc.expected.rate, `${tc.name} rate`);
    if (view.rate !== null) assert.ok(Number.isFinite(view.rate), `${tc.name} rate 必须有限`);
    assert.equal(view.rateText, tc.expected.rateText, `${tc.name} rateText`);
    assert.match(view.subText, tc.expected.subMatch, `${tc.name} subText`);
    assert.equal(view.rateText.includes('NaN') || view.rateText.includes('Infinity'), false);
    assert.equal(view.subText.includes('NaN') || view.subText.includes('Infinity'), false);
  }
});

test('#215 受控变异检出：取消排除出金、负值混入正值分母、左界 >= 改 > 均会破坏不变量', () => {
  const now = Date.UTC(2026, 11, 16, 4, 0, 0);
  const rows: Asset[] = [
    asset({ id: 'p1', project: '主仓', mode: 'manual', value: 1_000, updatedAt: new Date(now).toISOString() }),
    asset({ id: 'n1', project: '借款', mode: 'manual', value: -200, updatedAt: new Date(now).toISOString() }),
    asset({ id: 'w1', project: '出金', mode: 'manual', value: 500, updatedAt: new Date(now).toISOString() }),
  ];
  const expectedPositiveOnlyTotal = 1_000;
  const prod = assetComposition(rows, now);
  assert.equal(prod.total, expectedPositiveOnlyTotal);

  // 变异 1：不排除「出金」
  const mutatedKeepWithdrawal = rows.reduce((s, r) => s + ((r.value ?? 0) > 0 ? r.value! : 0), 0);
  assert.notEqual(mutatedKeepWithdrawal, expectedPositiveOnlyTotal);
  // 变异 2：把负值混入正值分母
  const mutatedMixNegative = rows.filter(r => r.project.trim() !== '出金').reduce((s, r) => s + (r.value ?? 0), 0);
  assert.notEqual(mutatedMixNegative, expectedPositiveOnlyTotal);
  // 变异 3：左界 >= 改成严格 > 会漏掉精确左端点
  const start = Date.UTC(2026, 11, 15, 16, 0, 0) - 7 * 86_400_000;
  const points: TrendPoint[] = [
    { id: 'daily-2026-12-09', date: '2026-12-09', time: start, total: 1_000, fx: 7.2, cny: 7_200, future: false, difference: 0, held: 1_000, withdrawn: 0, adjusted: 1_000, recorded: 1_000, missingValues: 0, partial: false },
    { id: 'daily-2026-12-16', date: '2026-12-16', time: start + 7 * 86_400_000, total: 1_100, fx: 7.2, cny: 7_920, future: false, difference: 0, held: 1_100, withdrawn: 0, adjusted: 1_100, recorded: 1_100, missingValues: 0, partial: false },
  ];
  const history = { imported: true, today: '2026-12-16', trend: points } as unknown as AssetHistoryView;
  assert.equal(selectedTrend(history, 7).length, 2);
  const mutatedStrictGt = points.filter(p => p.time > start);
  assert.notEqual(mutatedStrictGt.length, 2, '把 >= 改为 > 会丢失左界端点');
});
