// Copied from project_aggregation modules/asset/tests/daily-changes.test.ts at 0014655; the expectations are unchanged.
// Changes: imports point at src/asset; no owner column (one user): the SQL and reader calls drop the owner, the other-owner and missing-owner checks are left out and the two-owner case uses two databases; batch() runs the statements in one transaction.
import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateDailyChanges, readDailyChanges, readLatestDailyChange, type ChangeSnapshot } from '../src/asset/daily-changes.ts';
import { comboOf, comparePositions, type GroupId, type PositionAnalysis, type PositionsCapture } from '../src/asset/daily-positions.ts';
import { openAssetDb, type AssetDb } from '../src/asset/db.ts';
import { readSnapshotHistory } from '../src/asset/snapshot-history.ts';
import { CASH_FLOW_KEY, type CashFlowRecord } from '../src/asset/cash-flows.ts';
import { snapshotValues } from '../src/asset/asset-values.ts';
import type { Asset, QuoteEvidence } from '../src/asset/types.ts';
import { randomUUID } from 'node:crypto';

const batch = (database: AssetDb, statements: { run(): number }[]) => database.replace(() => { for (const statement of statements) statement.run(); });

const row = (id: string, project: string, value: number | null, kind = '资产') => ({ id, project, kind, value });
const snap = (date: string, rows: ChangeSnapshot['rows'], extra: Partial<ChangeSnapshot> = {}): ChangeSnapshot => ({
  id: 'daily-' + date, date, total: rows.reduce((sum, item) => sum + (item.value ?? 0), 0), rows, ...extra,
});
const base = { withdrawals: [], baselineDate: '2026-01-01', today: '2026-10-23' };

test('attributes each change to asset rows, separates withdrawals and sorts by size', () => {
  const report = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [row('row-1', 'bybit', 1000), row('row-2', 'virtual', 200), row('row-3', '出金', 50)]),
    snap('2026-10-22', [row('row-1', 'bybit', 900), row('row-2', 'virtual', 230), row('row-3', '出金', 50)]),
  ], withdrawals: [{ date: '2026-10-22', amount: 100 }] });
  const [day] = report.days;
  assert.equal(report.days.length, 1);
  assert.deepEqual(day.sources.map(source => [source.project, source.change]), [['bybit', -100], ['virtual', 30]]);
  assert.equal(day.withdrawnChange, 100);
  assert.equal(day.heldChange, -70);
  assert.equal(day.change, 30);
  assert.equal(day.unattributed, 0);
  assert.equal(day.change, day.sources.reduce((sum, source) => sum + source.change, 0) + day.withdrawnChange + day.unattributed);
});

test('a pure annotated deposit remains asset growth while its full known contribution is cash flow, not investment return', () => {
  const [day] = calculateDailyChanges({ ...base, snapshots: [snap('2026-10-21', [row('bank', '银行', 100)]), snap('2026-10-22', [row('bank', '银行', 200)])],
    cashFlows: [{ id: randomUUID(), revision: 1, date: '2026-10-22', account: 'bank', currency: 'USD', amount: '100', kind: 'external', transferId: null,
      usdRate: null, rateAt: null, reference: 'deposit-1', reason: '入金凭证', void: false, recordedAt: '2026-10-22T01:00:00Z' }] }).days;
  assert.equal(day.change, 100); assert.equal(day.attribution.cashFlows.knownNetUsd, 100); assert.equal(day.attribution.knownPositionChange, null);
  assert.equal(day.attribution.unexplained, 0); assert.equal(day.attribution.cashFlows.complete, false, 'annotation coverage is never inferred from balances');
});

test('cash flows use ledger-wide revisions and transfer uniqueness before splitting snapshot gaps', () => {
  const flow = (day: number, amount: string, extra: Partial<CashFlowRecord> = {}): CashFlowRecord => ({
    id: randomUUID(), revision: 1, date: `2026-10-${day}`, account: 'bank', currency: 'USD', amount, kind: 'external',
    transferId: null, usdRate: null, rateAt: null, reference: 'statement', reason: '核对', void: false, recordedAt: '2026-10-24T01:00:00Z', ...extra,
  });
  const moved = flow(17, '90'), voided = flow(21, '80');
  const transfer = { kind: 'internal', transferId: 'duplicate' } as const;
  const { days } = calculateDailyChanges({ ...base, days: 3,
    snapshots: [10, 16, 21, 22, 23].map(day => snap(`2026-10-${day}`, [])),
    cashFlows: [
      moved, voided, flow(21, '12'), flow(17, '-5'), flow(18, '6', { currency: 'EUR' }),
      flow(21, '-8', transfer), flow(21, '8', { ...transfer, account: 'broker' }),
      flow(16, '-8', transfer), // Excluded base date, but prevents a false same-day pair.
      flow(23, '3'), flow(24, '70'),
      { ...moved, revision: 2, date: '2026-10-23', amount: '-3' },
      { ...voided, revision: 2, date: '2026-10-24', void: true },
    ],
  });
  assert.deepEqual(days.map(({ date, attribution: { cashFlows: f } }) =>
    [date, f.rows.map(row => row.amount), f.knownNetUsd, f.pending, f.missingRate]), [
    ['2026-10-23', ['-3', '3'], 0, 0, 0],
    ['2026-10-22', [], null, 0, 0],
    ['2026-10-21', ['12', '-5', '6', '-8', '8'], 7, 2, 1],
  ]);
});

test('compares observed days without interpolation and keeps the base before the window', () => {
  const report = calculateDailyChanges({ ...base, days: 3, snapshots: [
    snap('2026-10-10', [row('row-1', 'a', 100)]),
    snap('2026-10-15', [row('row-1', 'a', 110)]),
    snap('2026-10-21', [row('row-1', 'a', 130)], { partial: true }),
    snap('2026-10-23', [row('row-1', 'a', 125)]),
    snap('2026-10-24', [row('row-1', 'a', 999)]),
  ] });
  assert.equal(report.windowStart, '2026-10-21');
  assert.deepEqual(report.days.map(day => [day.date, day.previousDate, day.gapDays, day.change, day.partial]),
    [['2026-10-23', '2026-10-21', 2, -5, true], ['2026-10-21', '2026-10-15', 6, 20, true]]);
});

test('added, removed and missing rows remain visible; tiny float noise is not a source', () => {
  const [day] = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [row('row-1', 'old', 40), row('row-2', 'same', 0.1 + 0.2), row('row-3', 'gone', null)]),
    snap('2026-10-22', [row('row-2', 'same', 0.3), row('row-4', 'new', 15)]),
  ] }).days;
  assert.deepEqual(day.sources.map(source => [source.project, source.previous, source.current, source.change]),
    [['old', 40, null, -40], ['new', null, 15, 15]]);
});

test('daily snapshot overrides original columns; future, archived and invalid days are excluded', () => {
  const original = (id: string, date: string, total: number, rows: ReturnType<typeof row>[], extra: Partial<ChangeSnapshot> = {}) => ({ id, date, total, rows, ...extra });
  const report = calculateDailyChanges({ ...base, baselineDate: '2026-10-20', snapshots: [
    original('D1', '2026-10-20', 1010, [row('row-1', 'a', 1000)]),
    original('E1', '2026-10-21', 1, [row('row-1', 'a', 1)]),
    snap('2026-10-21', [row('row-1', 'a', 1100)]),
    original('F1', '2026-10-22', 5000, [row('row-1', 'a', 5000)], { future: true }),
    { ...snap('2026-10-22', [row('row-1', 'a', 7000)]), archived: true },
    snap('2026-13-01', [row('row-1', 'a', 7000)]),
  ] });
  assert.equal(report.days.length, 1);
  const [day] = report.days;
  assert.equal(day.previousDate, '2026-10-20');
  assert.equal(day.change, 90);
  assert.equal(day.sources[0].change, 100);
  assert.equal(day.unattributed, -10, 'workbook total above its row sum has no row source');
});

test('unknown existing asset values are not compared as zero or attributed as gains and losses', () => {
  const [day] = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [row('row-1', 'unknown-next', 100), row('row-2', 'known', 100)]),
    snap('2026-10-22', [row('row-1', 'unknown-next', null), row('row-2', 'known', 120)]),
  ] }).days;
  assert.equal(day.partial, true, 'legacy snapshots also derive completeness from their rows');
  assert.equal(day.change, -80, 'the displayed difference remains the difference of known subtotals');
  assert.deepEqual(day.sources.map(source => [source.project, source.change]), [['known', 20]]);
  assert.equal(day.unattributed, -100, 'a changed known-value range is not an asset loss');
  const [zero] = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [row('row-1', 'known', 100)]),
    snap('2026-10-22', [row('row-1', 'known', 0)]),
  ] }).days;
  assert.equal(zero.partial, false);
  assert.equal(zero.sources[0].change, -100, 'a genuine zero remains a known loss');
});

test('EVM 地址在代币明细和按链汇总之间切换时，只比较总额，不制造币种变动', () => {
  const item = (value: number, summary: boolean) => ({
    ...row('evm', 'EVM 钱包', value), mode: 'evm-wallet', evmSummaryOnly: summary,
    details: [{ coin: summary ? 'USD' : 'ETH', account: summary ? '链上净值' : '钱包', value, price: 1 }],
  });
  const { days } = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [item(100, false)]), snap('2026-10-22', [item(110, true)]), snap('2026-10-23', [item(110, false)]),
  ] });
  assert.deepEqual(days[0].sources, []);
  assert.equal(days[1].sources[0].change, 10);
  assert.deepEqual(days[1].sources[0].details, []);
});

test('a normal 30-minute EVM sample keeps daily changes complete; a sample older than 45 minutes is partial', () => {
  const observedAt = Date.parse('2026-10-23T04:00:00Z');
  const evmSnapshot = (date: string, ageMs: number, value: number) => {
    const row: Asset = {
      id: 'evm-summary', project: 'EVM 钱包', kind: '资产', quantity: value, price: 1, value,
      mode: 'evm-wallet', updatedAt: new Date(observedAt - ageMs).toISOString(), status: '只读同步 · 1 个地址', cell: 'E77',
    };
    return snap(date, [row], { partial: snapshotValues([row], { error: null }, observedAt).partial });
  };
  const input = { ...base, today: '2026-10-23', withdrawals: [] };
  const normal = calculateDailyChanges({ ...input, snapshots: [
    evmSnapshot('2026-10-22', 30 * 60_000, 100), evmSnapshot('2026-10-23', 30 * 60_000, 110),
  ] }).days[0];
  assert.equal(normal.partial, false);
  assert.equal(normal.change, 10);
  assert.deepEqual(normal.sources.map(source => [source.project, source.change]), [['EVM 钱包', 10]]);
  const stale = calculateDailyChanges({ ...input, snapshots: [
    evmSnapshot('2026-10-22', 30 * 60_000, 100), evmSnapshot('2026-10-23', 45 * 60_000 + 1, 110),
  ] }).days[0];
  assert.equal(stale.partial, true);
  assert.equal(stale.change, 10, '时效只影响完整性，不把已知估值改为零');
});

test('legacy market zeros moving to or from a known quantity stay unattributed; genuine zero remains comparable', () => {
  const market = (quantity: number | null, value: number) => ({ ...row('row-2', 'virtual', value), mode: 'market', quantity });
  for (const [previous, current, difference] of [
    [market(null, 0), market(20, 50), 50],
    [market(20, 50), market(null, 0), -50],
  ] as const) {
    const [day] = calculateDailyChanges({ ...base, snapshots: [
      snap('2026-10-21', [row('row-1', 'known', 100), previous], { partial: false }),
      snap('2026-10-22', [row('row-1', 'known', 100), current], { partial: false }),
    ] }).days;
    assert.equal(day.partial, true);
    assert.deepEqual(day.sources, []);
    assert.equal(day.withdrawnChange, 0);
    assert.equal(day.change, difference);
    assert.equal(day.unattributed, difference);
  }
  const [zero] = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [row('row-1', 'known', 100), market(0, 0)]),
    snap('2026-10-22', [row('row-1', 'known', 100), market(20, 50)]),
  ] }).days;
  assert.equal(zero.partial, false);
  assert.equal(zero.sources[0].change, 50);
  assert.equal(zero.unattributed, 0);
});

test('missing embedded withdrawals are not fabricated flows and real zero amounts remain comparable', () => {
  for (const [previous, current, expectedWithdrawn, expectedUnattributed, partial] of [
    [null, 100, 0, 100, true], [100, null, 0, -100, true],
    [100, 0, -100, 0, false], [0, 100, 100, 0, false],
  ] as const) {
    const [day] = calculateDailyChanges({ ...base, snapshots: [
      snap('2026-10-21', [row('row-1', 'known', 100), row('row-2', ' 出金 ', previous)], { withdrawn: previous ?? 0, partial: false }),
      snap('2026-10-22', [row('row-1', 'known', 100), row('row-2', '出金', current)], { withdrawn: current ?? 0, partial: false }),
    ] }).days;
    assert.equal(day.partial, partial);
    assert.deepEqual(day.sources, []);
    assert.equal(day.heldChange, 0);
    assert.equal(day.withdrawnChange, expectedWithdrawn);
    assert.equal(day.unattributed, expectedUnattributed);
    assert.equal(day.change, day.withdrawnChange + day.unattributed);
  }
});

test('known embedded withdrawal pairs and real recorded withdrawals remain attributable beside an unknown row', () => {
  const [day] = calculateDailyChanges({ ...base, withdrawals: [{ date: '2026-10-22', amount: 25 }], snapshots: [
    snap('2026-10-21', [row('row-1', 'known', 100), row('row-2', '出金', null), row('row-3', '出金', 20)]),
    snap('2026-10-22', [row('row-1', 'known', 90), row('row-2', '出金', 100), row('row-3', '出金', 30)]),
  ] }).days;
  assert.equal(day.partial, true);
  assert.equal(day.sources[0].change, -10);
  assert.equal(day.withdrawnChange, 35, 'only the known original pair (+10) and the actual record (+25) are flows');
  assert.equal(day.unattributed, 100);
  assert.equal(day.change, 125);
  assert.equal(day.change, day.sources.reduce((sum, source) => sum + source.change, 0) + day.withdrawnChange + day.unattributed);
});

test('unmatched cumulative workbook withdrawal rows are not treated as new recorded withdrawals', () => {
  for (const added of [true, false]) {
    const holding = row('row-1', 'known', 100), embedded = row('row-2', '出金', 100);
    const [day] = calculateDailyChanges({ ...base, snapshots: [
      snap('2026-10-21', added ? [holding] : [holding, embedded]),
      snap('2026-10-22', added ? [holding, embedded] : [holding]),
    ] }).days;
    assert.equal(day.partial, true);
    assert.equal(day.withdrawnChange, 0);
    assert.equal(day.unattributed, added ? 100 : -100);
  }
});

test('daily reader preserves legacy market unknown quantities and compares a genuine zero correctly', async t => {
  const database = openAssetDb(':memory:');
  t.after(() => database.close());
  const rows = [
    { date: '2026-10-20', quantity: null, value: 0 }, { date: '2026-10-21', quantity: 20, value: 50 },
    { date: '2026-10-22', quantity: 0, value: 0 }, { date: '2026-10-23', quantity: null, value: 0 },
  ].map(({ date, quantity, value }) => ({
    id: 'daily-' + date, date, total: 100 + value, partial: false, missingValues: 0,
    assets: [row('row-1', 'known', 100), { ...row('row-2', 'virtual', value), quantity, price: 2.5, mode: 'market' }],
  }));
  await batch(database, rows.map(snapshot => database.prepare('INSERT INTO snapshots VALUES(?,?)').bind(snapshot.date, JSON.stringify(snapshot))));
  const report = await readDailyChanges(database, Date.parse('2026-10-23T04:00:00Z'));
  assert.deepEqual(report.days.map(day => [day.change, day.partial, day.unattributed]), [[0, true, 0], [-50, false, 0], [50, true, 50]]);
  assert.deepEqual(report.days.map(day => day.sources.map(source => source.change)), [[], [-50], []]);
  const stored = await database.prepare('SELECT data FROM snapshots ORDER BY date').all<{ data: string }>();
  assert.deepEqual(stored.results.map(row => row.data), rows.map(row => JSON.stringify(row)));
});

test('reader detects missing original withdrawals in both workbook columns and daily snapshots', async t => {
  const source = openAssetDb(':memory:'), daily = openAssetDb(':memory:');
  t.after(() => { source.close(); daily.close(); });
  const columns = [
    // An uncached workbook formula is unknown; a fully blank cell is covered by the next test.
    { id: 'E1', date: '2026-10-21', total: 100, rows: [row('row-1', 'known', 100), { ...row('row-2', '出金', null), formula: '=SUM(X2)' }] },
    { id: 'F1', date: '2026-10-22', total: 200, rows: [row('row-1', 'known', 100), row('row-2', '出金', 100)] },
  ];
  await source.prepare('INSERT INTO settings VALUES(?,?)').bind('source-ledger', JSON.stringify({ baselineDate: '2026-10-21', periods: columns })).run();
  // Daily snapshots keep the plain null row: only workbook columns treat blank cells as zero.
  await batch(daily, columns.map(({ rows, ...period }) => daily.prepare('INSERT INTO snapshots VALUES(?,?)').bind(period.date, JSON.stringify({
    ...period, id: 'daily-' + period.date, partial: false, withdrawn: period.total - 100, assets: rows.map(({ id, project, kind, value }) => ({ id, project, kind, value })),
  }))));
  for (const database of [source, daily]) {
    const [day] = (await readDailyChanges(database, Date.parse('2026-10-23T04:00:00Z'))).days;
    assert.equal(day.partial, true);
    assert.equal(day.withdrawnChange, 0);
    assert.equal(day.unattributed, 100);
    assert.deepEqual(day.sources, []);
  }
});

test('a fully blank workbook cell is a known zero, so a later cumulative withdrawal is attributed', async t => {
  const database = openAssetDb(':memory:');
  t.after(() => database.close());
  const blank = { ...row('row-2', '出金', null), quantity: null, price: null, formula: null };
  const columns = [
    { id: 'E1', date: '2026-10-21', total: 100, rows: [row('row-1', 'known', 100), blank, { ...row('row-3', 'later', null), quantity: null, price: null, formula: null }] },
    { id: 'F1', date: '2026-10-22', total: 230, rows: [row('row-1', 'known', 100), row('row-2', '出金', 100), row('row-3', 'later', 30)] },
  ];
  await database.prepare('INSERT INTO settings VALUES(?,?)').bind('source-ledger', JSON.stringify({ baselineDate: '2026-10-22', periods: columns })).run();
  const [day] = (await readDailyChanges(database, Date.parse('2026-10-23T04:00:00Z'))).days;
  assert.equal(day.partial, false);
  assert.equal(day.withdrawnChange, 100);
  assert.equal(day.unattributed, 0);
  assert.deepEqual(day.sources.map(source => [source.project, source.previous, source.current, source.change]), [['later', 0, 30, 30]]);
});

test('recorded withdrawals before the workbook baseline are not counted twice on original columns', () => {
  const report = calculateDailyChanges({ ...base, baselineDate: '2026-10-21', withdrawals: [{ date: '2026-10-21', amount: 30 }], snapshots: [
    { id: 'E1', date: '2026-10-21', total: 100, rows: [row('row-1', 'a', 100)] },
    snap('2026-10-22', [row('row-1', 'a', 70)]),
  ] });
  assert.equal(report.days[0].withdrawnChange, 30);
  assert.equal(report.days[0].change, 0);
});

test('reader uses the latest earlier snapshot as base and ignores archives', async () => {
  const database = openAssetDb(':memory:');
  try {
    const now = Date.parse('2026-10-23T04:00:00Z');
    const insert = (key: string, data: unknown) => database.prepare('INSERT INTO snapshots VALUES(?,?)').bind(key, JSON.stringify(data)).run();
    const daily = (date: string, value: number) => ({ id: 'daily-' + date, date, total: value, withdrawn: 0, assets: [{ ...row('row-1', 'bybit', value), details: [{ privateMarker: 'not-returned' }] }] });
    await insert('2026-01-01', daily('2026-01-01', 10));
    await insert('2026-07-20', daily('2026-07-20', 100));
    for (const [date, value] of [['2026-07-26', 120], ['2026-10-22', 150], ['2026-10-23', 140]] as const) await insert(date, daily(date, value));
    await insert('archive-x', { ...daily('2026-10-22', 99999), id: 'archive-x', archived: true });
    await database.prepare('INSERT INTO settings VALUES(?,?)').bind('withdrawals', JSON.stringify([{ date: '2026-10-23', amount: 5 }])).run();
    const report = await readDailyChanges(database, now);
    assert.equal(report.today, '2026-10-23');
    assert.equal(report.windowStart, '2026-07-26');
    assert.deepEqual(report.days.map(day => [day.date, day.previousDate, day.change]),
      [['2026-10-23', '2026-10-22', -5], ['2026-10-22', '2026-07-26', 30], ['2026-07-26', '2026-07-20', 20]]);
    assert.equal(JSON.stringify(report).includes('privateMarker'), false);
  } finally { database.close(); }
});

const usdt = (value: number, price = 0.999) => ({ coin: 'USDT', account: 'USDⓈ-M 合约（折合 USDT）', value, price });
const leg = (symbol: string, side: 'long' | 'short', quantity: string, upnl: string, cycle: { since: string; net: string | null; updatedAt?: string } | null) => ({
  id: symbol + ':' + side, symbol, instrumentId: symbol, side, quantity, quantityUnit: symbol.replace('USDT', ''), unrealizedPnl: upnl, pnlCurrency: 'USDT',
  cycle: cycle && { status: 'complete' as const, since: cycle.since, realizedPnl: null, fees: null, funding: null, net: cycle.net, currency: 'USDT', updatedAt: cycle.updatedAt ?? null as string | null },
});
const capture = (at: string, positions: ReturnType<typeof leg>[], status: 'live' | 'stale' = 'live'): PositionsCapture => ({ capturedAt: at, scopeCoverage: 'configured', scopes: [
  { exchange: 'binance', account: 'default', accountName: '默认账号', generation: 'g1', scope: 'pm-um', status, fetchedAt: at,
    positions: positions.map(item => item.cycle ? { ...item, cycle: { ...item.cycle, updatedAt: item.cycle.updatedAt ?? at } } : item) },
] });
const binance = (value: number, details = [usdt(value)]) => ({ id: 'row-9', project: 'binance', kind: '资产', value, mode: 'binance', details });

test('real daily reader jointly replays deposit, missing fee, changed cycle and old FX evidence without filling missing dates', async t => {
  const database = openAssetDb(':memory:'); t.after(() => database.close());
  const before = capture('2026-10-21T00:00:00Z', [leg('CLUSDT', 'long', '1', '10', { since: '2026-10-20T00:00:00Z', net: '2' })]);
  const after = capture('2026-10-23T00:00:00Z', [leg('CLUSDT', 'long', '1', '15', { since: '2026-10-22T00:00:00Z', net: null })]);
  for (const [date, value, positions] of [['2026-10-21', 1000, before], ['2026-10-23', 1110, after]] as const) {
    await database.prepare('INSERT INTO snapshots VALUES(?,?)').bind(date, JSON.stringify({ id: 'daily-' + date, date, total: value, assets: [binance(value, [usdt(value, 1)])], positions })).run();
  }
  const audit = [{ id: randomUUID(), revision: 1, date: '2026-10-23', account: 'bank', currency: 'USD', amount: '100', kind: 'external', transferId: null,
    usdRate: null, rateAt: null, reference: 'deposit receipt', reason: '入金核对', void: false, recordedAt: '2026-10-23T01:00:00Z' },
  { id: randomUUID(), revision: 1, date: '2026-10-23', account: 'bank', currency: 'EUR', amount: '10', kind: 'external', transferId: null,
    usdRate: '1.1', rateAt: '2026-10-20T00:00:00Z', reference: 'old fx receipt', reason: '缺少同日汇率', void: false, recordedAt: '2026-10-23T01:00:00Z' }];
  await database.prepare('INSERT INTO settings VALUES(?,?)').bind(CASH_FLOW_KEY, JSON.stringify(audit)).run();
  const report = await readDailyChanges(database, Date.parse('2026-10-23T04:00:00Z'));
  assert.equal(report.days.length, 1); const day = report.days[0]; assert.equal(day.gapDays, 2); assert.equal(day.change, 110);
  assert.equal(day.attribution.cashFlows.knownNetUsd, 100); assert.equal(day.attribution.cashFlows.missingRate, 1);
  assert.equal(day.attribution.knownPositionChange, 5); assert.equal(day.positions!.groups[0].complete, false);
  assert.equal(day.attribution.unexplained, 5);
  assert.equal(day.change, day.withdrawnChange + day.attribution.cashFlows.knownNetUsd! + day.attribution.knownPositionChange! + day.attribution.unexplained);
  assert.match(day.attribution.note, /缺少独立时效元数据/);
  after.scopes[0].generation = 'replaced-account';
  await database.prepare('UPDATE snapshots SET data=? WHERE date=?').bind(JSON.stringify({ id: 'daily-2026-10-23', date: '2026-10-23', total: 1110, assets: [binance(1110)], positions: after }), '2026-10-23').run();
  const changed = (await readDailyChanges(database, Date.parse('2026-10-23T04:00:00Z'))).days[0];
  assert.equal(changed.attribution.knownPositionChange, null); assert.equal(changed.attribution.unexplained, 10);
});

test('exchange rows break down by account and coin; lines without both sides of details are not invented', () => {
  const [day] = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [binance(1000, [usdt(800), { coin: 'USDT', account: '资金账户（折合 USDT）', value: 200, price: 1 }]), row('row-1', 'bybit', 50)]),
    snap('2026-10-22', [binance(1030, [usdt(850), { coin: 'USDT', account: '资金账户（折合 USDT）', value: 180, price: 1 }]), { ...row('row-1', 'bybit', 60), details: [{ coin: 'BTC', account: '统一账户', value: 60, price: 60 }] }]),
  ] }).days;
  const source = day.sources.find(item => item.project === 'binance')!;
  assert.deepEqual(source.details.map(item => [item.label, item.change]), [['USDⓈ-M 合约（折合 USDT） · USDT', 50], ['资金账户（折合 USDT） · USDT', -20]]);
  assert.deepEqual(day.sources.find(item => item.project === 'bybit')!.details, []);
  assert.equal(day.positions, null, 'snapshots without holdings have no position analysis');
});

const group = (positions: PositionAnalysis, id: GroupId) => positions.groups.find(item => item.id === id)!;
const legs = (previous: ReturnType<typeof capture> | undefined, current: ReturnType<typeof capture>, rows = [binance(1010)]) => comparePositions({ previous, current, rows });

test('holdings split into crude-oil, SK hynix, ANT and other totals in USD at the snapshot stablecoin price', () => {
  const since = '2026-10-10T00:00:00.000Z';
  const previous = capture('2026-10-21T15:00:00.000Z', [
    leg('CLUSDT', 'long', '10', '10', { since, net: '1' }), leg('BZUSDT', 'short', '10', '-5', { since, net: '2' }),
    leg('SKHYUSDT', 'short', '3', '4', { since, net: '0.5' }), leg('CLOUDUSDT', 'long', '1', '0', { since, net: '0' }), leg('BTCUSDT', 'long', '1', '20', { since, net: '0' }),
  ]);
  const current = capture('2026-10-22T15:00:00.000Z', [
    leg('CLUSDT', 'long', '10', '15', { since, net: '1.5' }), leg('BZUSDT', 'short', '10', '-8', { since, net: '2' }),
    leg('SKHYNIXUSDT', 'long', '2', '2', { since: '2026-10-22T03:00:00.000Z', net: '-0.3' }), leg('CLOUDUSDT', 'long', '1', '1', { since, net: '0' }), leg('BTCUSDT', 'long', '1', '10', { since, net: '-1' }),
  ]);
  const [day] = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [binance(1000)], { positions: previous }), snap('2026-10-22', [binance(1010)], { positions: current }),
  ] }).days;
  const positions = day.positions!;
  assert.equal(positions.compared, true);
  assert.deepEqual(positions.groups.map(item => [item.id, item.label]), [
    ['oil', '原油套利'], ['hynix', '海力士套利'], ['anthropic', 'ANT 套利'], ['binance-options', '币安期权'], ['other', '其他持仓'],
  ]);
  const oil = group(positions, 'oil'), hynix = group(positions, 'hynix'), other = group(positions, 'other');
  assert.ok(Math.abs(oil.change! - 2.5 * 0.999) < 1e-9); assert.equal(oil.complete, true); assert.equal(oil.legs, 2);
  assert.ok(Math.abs(hynix.change! - 1.7 * 0.999) < 1e-9, 'opened after the previous capture counts its whole cycle; the closed leg is unknown');
  assert.equal(hynix.complete, false); assert.equal(hynix.legs, 2);
  assert.ok(Math.abs(other.change! - (1 - 11) * 0.999) < 1e-9, 'CLOUD is not crude oil and lands in other holdings');
  assert.equal(other.complete, true); assert.equal(other.legs, 2);
  const by = (symbol: string) => legs(previous, current).positions.find(item => item.symbol === symbol)!;
  assert.equal(by('SKHYUSDT').change, null); assert.equal(by('SKHYUSDT').note, '已平仓，平仓盈亏未单独统计');
  assert.equal(by('CLOUDUSDT').group, 'other');
});

test('Binance Options attributable coverage is independent of other holdings and missing samples stay unknown', () => {
  const beforeAt = '2026-10-21T15:00:00.000Z', afterAt = '2026-10-22T15:00:00.000Z';
  const option = leg('BTC-261225-70000-C', 'short', '1', '-10', null);
  const previous = capture(beforeAt, []), current = capture(afterAt, []);
  const oldScope = { ...previous.scopes[0], scope: 'options', positions: [option] };
  const nextScope = { ...current.scopes[0], scope: 'options', positions: [{ ...option, unrealizedPnl: '10' }] };
  const days = (before: PositionsCapture, after: PositionsCapture, override: Partial<ChangeSnapshot['rows'][number]> = {}) => calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [binance(1000)], { positions: before }),
    snap('2026-10-22', [{ ...binance(1050, [usdt(1050, 0.98)]), updatedAt: afterAt, ...override }], { positions: after }),
  ] }).days[0];
  const before = { ...previous, scopes: [...previous.scopes, oldScope] };
  const after = { ...current, scopes: [...current.scopes, nextScope] };
  const comparable = days(before, after);
  assert.deepEqual(group(comparable.positions!, 'binance-options'), { id: 'binance-options', label: '币安期权', change: 19.6, complete: false, legs: 1 });
  assert.equal(group(comparable.positions!, 'other').change, 0);
  assert.equal(comparable.change, 50);
  assert.equal(comparable.attribution.knownPositionChange, 19.6);
  assert.equal(comparable.attribution.unexplained, 30.4);

  const staleFutures = days(before, { ...after, scopes: [{ ...current.scopes[0], status: 'stale' }, nextScope] }).positions!;
  assert.equal(group(staleFutures, 'binance-options').change, 19.6);
  assert.equal(group(staleFutures, 'other').change, null);
  const invalidScopes: PositionsCapture['scopes'] = [
    { ...nextScope, status: 'stale' }, { ...nextScope, generation: 'replaced' }, { ...nextScope, fetchedAt: beforeAt }, { ...nextScope, positions: [] },
  ];
  const uncomparable = [days(previous, after), ...invalidScopes.map(scope => days(before, { ...current, scopes: [...current.scopes, scope] }))];
  for (const { positions } of uncomparable) {
    assert.equal(group(positions!, 'binance-options').change, null);
    assert.equal(group(positions!, 'other').complete, true);
  }
  const flat = days({ ...previous, scopes: [...previous.scopes, { ...oldScope, positions: [] }] },
    { ...current, scopes: [...current.scopes, { ...nextScope, positions: [] }] }).positions!;
  assert.deepEqual([group(flat, 'binance-options').change, group(flat, 'binance-options').complete], [0, true]);
  for (const row of [{ details: [] }, { error: '同步失败' }, { updatedAt: '2026-10-22T14:44:00.000Z' }, { mode: 'bybit' }]) {
    assert.equal(group(days(before, after, row).positions!, 'binance-options').change, null);
  }
});

test('stale scopes, first captures, new cycles and missing prices stay unknown or partial', () => {
  const since = '2026-10-10T00:00:00.000Z';
  const day = (previous: ReturnType<typeof capture> | undefined, current: ReturnType<typeof capture>) => calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [binance(1000)], previous ? { positions: previous } : {}), snap('2026-10-22', [binance(1010)], { positions: current }),
  ] }).days[0].positions!;
  const before = capture('2026-10-21T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '10', { since, net: '1' })]);
  const reopenedAt = capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '12', { since: '2026-10-22T01:00:00.000Z', net: '-3' })]);
  const reopened = legs(before, reopenedAt).positions[0];
  assert.equal(reopened.cashFlowChange, null); assert.equal(reopened.partial, true);
  assert.equal(group(day(before, reopenedAt), 'oil').complete, false);
  const stale = day(before, capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '12', { since, net: '1' })], 'stale'));
  assert.equal(group(stale, 'oil').change, null, 'an all-unknown group is unknown, not zero');
  assert.equal(group(stale, 'hynix').change, null, 'an empty group is not zero while a scope is unreadable');
  assert.equal(group(stale, 'other').complete, false);
  const first = day(undefined, capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '12', { since, net: '1' })]));
  assert.equal(first.compared, false); assert.equal(first.recorded, true); assert.deepEqual(first.groups, []);
  const noRate = legs(before, capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '12', { since, net: '1' })]), [binance(1010, [])]);
  assert.equal(noRate.positions[0].change, null, 'USDT is never assumed to equal USD');
});

test('reader returns validated holdings and history reads never load them', async () => {
  const database = openAssetDb(':memory:');
  try {
    const since = '2026-10-10T00:00:00.000Z';
    const insert = (date: string, data: unknown) => database.prepare('INSERT INTO snapshots VALUES(?,?)').bind(date, JSON.stringify(data)).run();
    const daily = (date: string, value: number, positions: unknown) => ({ id: 'daily-' + date, date, total: value, withdrawn: 0, assets: [binance(value)], positions });
    await insert('2026-10-21', daily('2026-10-21', 1000, capture('2026-10-21T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '10', { since, net: '1' })])));
    await insert('2026-10-22', daily('2026-10-22', 1010, capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '12', { since, net: '1' })])));
    await insert('2026-10-23', daily('2026-10-23', 1020, { capturedAt: '2026-10-23T01:00:00.000Z', scopes: [{ exchange: 'binance', positions: 'bad' }] }));
    const report = await readDailyChanges(database, Date.parse('2026-10-23T04:00:00Z'));
    assert.equal(report.days[0].positions, null, 'malformed stored holdings are dropped');
    const stored = report.days[1].positions!;
    assert.ok(Math.abs(group(stored, 'oil').change! - 2 * 0.999) < 1e-9); assert.equal(group(stored, 'oil').complete, true);
    assert.equal(group(stored, 'hynix').change, 0, 'a fully read capture without hynix legs is zero');
    const history = await readSnapshotHistory(database);
    assert.equal(history.some(period => 'positions' in period || 'assets' in period), false);
  } finally { database.close(); }
});

test('unknown holdings never become zero: cold caches and replaced credentials', () => {
  const since = '2026-10-10T00:00:00.000Z';
  const day = (previous: ReturnType<typeof capture>, current: ReturnType<typeof capture>) => calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [binance(1000)], { positions: previous }), snap('2026-10-22', [binance(1010)], { positions: current }),
  ] }).days[0].positions!;
  const emptyLive = day(capture('2026-10-21T15:00:00.000Z', []), capture('2026-10-22T15:00:00.000Z', []));
  assert.ok(emptyLive.groups.filter(item => item.id !== 'binance-options').every(item => item.change === 0 && item.complete), 'live scopes without holdings are zero');
  assert.equal(group(emptyLive, 'binance-options').change, null, 'a legacy futures-only capture provides no options coverage');
  const cold = day({ capturedAt: '2026-10-21T15:00:00.000Z', scopes: [] }, { capturedAt: '2026-10-22T15:00:00.000Z', scopes: [] });
  assert.ok(cold.groups.every(item => item.change === null && !item.complete), 'a cold cache proves nothing');
  assert.equal(cold.recorded, false);
  const replaced = capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '0', { since, net: '0' })]);
  replaced.scopes[0].generation = 'other-account';
  const previous = capture('2026-10-21T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '100', { since, net: '0' })]);
  const switched = legs(previous, replaced).positions;
  assert.ok(switched.every(item => item.change === null), 'a replaced credential is not compared with the old account');
  assert.equal(new Set(switched.map(item => item.key)).size, switched.length);
  assert.equal(group(day(previous, replaced), 'oil').change, null);
});

test('an exchange row with offsetting account moves stays visible', () => {
  const [day] = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [binance(100, [usdt(80), { coin: 'USDT', account: '现货（折合 USDT）', value: 20, price: 0.999 }])]),
    snap('2026-10-22', [binance(100, [usdt(60), { coin: 'USDT', account: '现货（折合 USDT）', value: 40, price: 0.999 }])]),
  ] }).days;
  assert.equal(day.sources.length, 1); assert.equal(day.sources[0].change, 0);
  assert.deepEqual(day.sources[0].details.map(item => item.change), [-20, 20]);
});

test('时钟回拨后每日归因不得纳入未来的周期现金流', () => {
  const since = '2026-10-10T00:00:00.000Z';
  const previous = capture('2026-10-21T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '100', { since, net: '1' })]);
  const current = capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '50', { since, net: '8', updatedAt: '2026-10-22T16:00:00.000Z' })]);
  const [held] = legs(previous, current).positions;
  assert.equal(held.cashFlowChange, null);
  assert.equal(held.partial, true);
});

test('a stalled cycle summary is not mixed with fresh unrealized PnL', () => {
  const since = '2026-10-10T00:00:00.000Z';
  const previous = capture('2026-10-21T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '100', { since, net: '0' })]);
  const current = capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '10', '50', { since, net: '0', updatedAt: '2026-10-22T14:30:00.000Z' })]);
  const [held] = legs(previous, current).positions;
  assert.equal(held.cashFlowChange, null); assert.equal(held.partial, true);
  const [day] = calculateDailyChanges({ ...base, snapshots: [snap('2026-10-21', [binance(1000)], { positions: previous }), snap('2026-10-22', [binance(1010)], { positions: current })] }).days;
  assert.equal(group(day.positions!, 'oil').complete, false);
});

test('ANT uses the Anthropic contract names (ANTHROPIC, and ANT on Binance only), never a loose prefix', () => {
  for (const symbol of ['ANTHROPICUSDT', 'ANTHROPIC-USDT-SWAP', 'ANTHROPIC', 'ANT', 'ANTUSDT', 'ANT-USDT-SWAP']) {
    assert.equal(comboOf({ symbol, instrumentId: symbol }, 'binance'), 'anthropic', symbol);
    if (symbol.startsWith('ANTHROPIC')) assert.equal(comboOf({ symbol: 'display-name', instrumentId: symbol }, 'rh-lighter'), 'anthropic', 'native instrument identity');
  }
  for (const symbol of ['ANT', 'ANTUSDT', 'ANT-USDT-SWAP']) for (const exchange of ['okx', 'bybit', 'rh-lighter']) assert.equal(comboOf({ symbol, instrumentId: symbol }, exchange), null, `${exchange} ${symbol} is not assumed to be Anthropic`);
  assert.equal(comboOf({ symbol: 'ANTHROPIC-USDT-SWAP', instrumentId: 'ANTHROPIC-USDT-SWAP' }, 'okx'), 'anthropic');
  for (const symbol of ['ANTH', 'ANTSUSDT', 'ANTHROPICXUSDT', 'XANTHROPICUSDT', 'xyz:ANT', 'io:ANTH']) {
    assert.equal(comboOf({ symbol, instrumentId: symbol }, 'binance'), null, symbol);
  }
  assert.equal(comboOf({ symbol: 'ANT', instrumentId: 'xyz:ANT' }, 'hyperliquid'), 'anthropic');
  assert.equal(comboOf({ symbol: 'other:ANT', instrumentId: 'ANT' }, 'hyperliquid'), null);
  assert.equal(comboOf({ symbol: 'BRENTOIL', instrumentId: '123' }, 'rh-lighter'), 'oil');
});

test('reused observations across two days cannot establish a zero change', () => {
  const previous = capture('2026-10-21T15:59:50.000Z', [leg('CLUSDT', 'long', '1', '12', null)]);
  const current = { ...previous, capturedAt: '2026-10-21T16:00:10.000Z' };
  const comparison = legs(previous, current);
  assert.equal(comparison.readable, false);
  assert.equal(comparison.positions[0].change, null);
});

test('a position with a changed settlement currency has no comparable change', () => {
  const position = leg('CLUSDT', 'long', '1', '12', null);
  const previous = capture('2026-10-21T15:00:00.000Z', [position]);
  const current = capture('2026-10-22T15:00:00.000Z', [{ ...position, pnlCurrency: 'USDC' }]);
  assert.equal(legs(previous, current).positions[0].change, null);
});

test('legacy captures keep observed legs but do not prove that an unrecorded group was empty', () => {
  const before = capture('2026-10-21T15:00:00.000Z', [leg('CLUSDT', 'long', '1', '10', null)]);
  const after = capture('2026-10-22T15:00:00.000Z', [leg('CLUSDT', 'long', '1', '12', null)]);
  const legacy = (snapshot: PositionsCapture) => ({ capturedAt: snapshot.capturedAt, scopes: snapshot.scopes });
  const [day] = calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [binance(1000)], { positions: legacy(before) }), snap('2026-10-22', [binance(1010)], { positions: legacy(after) }),
  ] }).days;
  assert.ok(Math.abs(group(day.positions!, 'oil').change! - 1.998) < 1e-9);
  assert.equal(group(day.positions!, 'anthropic').change, null);
  assert.equal(group(day.positions!, 'anthropic').complete, false);
});

test('stored ANT holdings move out of other and use each settlement currency price without changing daily asset totals', async () => {
  const database = openAssetDb(':memory:');
  const since = '2026-10-10T00:00:00.000Z';
  const holdings = (at: string, next: boolean): PositionsCapture => {
    const result: PositionsCapture = capture(at, [
      leg('ANTHROPICUSDT', 'long', '1', next ? '20' : '10', { since, net: next ? '3' : '2' }),
      leg('ANTSUSDT', 'long', '1', next ? '6' : '1', { since, net: '0' }),
    ]);
    result.scopes.push({ ...result.scopes[0], exchange: 'okx', scope: 'SWAP', positions: [
      leg('ANTHROPIC-USDT-SWAP', 'short', '10', next ? '3' : '0', { since, net: next ? '-1' : '0', updatedAt: at }),
    ] });
    result.scopes.push({ ...result.scopes[0], exchange: 'rh-lighter', scope: 'perpetual', positions: [
      { ...leg('ANTHROPIC', 'short', '1', next ? '-7' : '-5', null), pnlCurrency: 'USDG' },
    ] });
    return result;
  };
  try {
    for (const [date, next] of [['2026-10-21', false], ['2026-10-22', true]] as const) {
      await database.prepare('INSERT INTO snapshots VALUES(?,?)').bind(date, JSON.stringify({
        id: 'daily-' + date, date, total: next ? 1010 : 1000, withdrawn: 0,
        assets: [binance(next ? 1010 : 1000, [usdt(900, 0.99), { coin: 'USDG', account: 'RH', value: 100, price: 1.02 }])],
        positions: holdings(date + 'T15:00:00.000Z', next),
      })).run();
    }
    const [day] = (await readDailyChanges(database, Date.parse('2026-10-23T04:00:00Z'))).days;
    const ant = group(day.positions!, 'anthropic'), other = group(day.positions!, 'other');
    assert.equal(ant.legs, 3);
    assert.ok(Math.abs(ant.change! - ((10 + 1 + 3 - 1) * 0.99 - 2 * 1.02)) < 1e-9);
    assert.equal(ant.complete, false, 'RH has no comparable cycle; its known unrealized change is retained as partial');
    assert.equal(other.legs, 1, 'a look-alike symbol stays in other; Anthropic legs are not counted twice');
    assert.ok(Math.abs(other.change! - 5 * 0.99) < 1e-9);
    assert.equal(other.complete, true);
    assert.equal(day.change, 10, 'position attribution is not added to the asset total again');
    assert.equal(day.unattributed, 0);
  } finally { database.close(); }
});

test('ANT follows existing complete, partial and unknown rules for daily holdings', () => {
  const since = '2026-10-10T00:00:00.000Z';
  const previous = capture('2026-10-21T15:00:00.000Z', [leg('ANTHROPICUSDT', 'long', '1', '10', { since, net: '1' })]);
  const current = capture('2026-10-22T15:00:00.000Z', [leg('ANTHROPICUSDT', 'long', '1', '15', { since, net: '3' })]);
  const analyze = (before: PositionsCapture | undefined, after: PositionsCapture, rows = [binance(1010)]) => calculateDailyChanges({ ...base, snapshots: [
    snap('2026-10-21', [binance(1000)], { positions: before }), snap('2026-10-22', rows, { positions: after }),
  ] }).days[0].positions!;
  const complete = group(analyze(previous, current), 'anthropic');
  assert.ok(Math.abs(complete.change! - 7 * 0.999) < 1e-9); assert.equal(complete.complete, true);
  const stale = { ...current, scopes: current.scopes.map(scope => ({ ...scope, status: 'stale' as const })) };
  for (const result of [analyze(previous, stale), analyze(previous, current, [binance(1010, [])]),
    analyze(previous, capture(current.capturedAt, [])),
    analyze({ capturedAt: previous.capturedAt, scopes: [] }, { capturedAt: current.capturedAt, scopes: [] })]) {
    assert.equal(group(result, 'anthropic').change, null); assert.equal(group(result, 'anthropic').complete, false);
  }
  const empty = group(analyze(capture(previous.capturedAt, []), capture(current.capturedAt, [])), 'anthropic');
  assert.equal(empty.change, 0); assert.equal(empty.complete, true);
  assert.deepEqual(analyze(undefined, current).groups, [], 'the first capture does not invent previous holdings');
});

// Issue #63: Hyperliquid keeps the USDC/USD quote of its read with the row, so holdings can be valued when the balance
// details failed or hold no USDC. Evidence must be fresh at the holdings' observation time and belong to that snapshot.
const T0 = '2026-10-21T15:00:00.000Z', T1 = '2026-10-22T15:00:00.000Z';
const minutes = (at: string, delta: number) => new Date(Date.parse(at) + delta * 60_000).toISOString();
const evidence = (usd: number, at: string, receivedAt = at): QuoteEvidence => ({ coin: 'USDC', usd, source: 'CoinGecko / USD', at, receivedAt });
type HlRow = ChangeSnapshot['rows'][number];
const FAILED_DETAILS = [{ coin: '—', account: '部分明细读取失败；总额不受影响', value: 0, price: 0 }];
const hlRow = (value: number, quote?: unknown, details: { coin: string; account: string; value: number; price: number }[] = FAILED_DETAILS) =>
  ({ id: 'row-7', project: 'Hyperliquid', kind: '资产', value, mode: 'hyperliquid', details, ...(quote === undefined ? {} : { quote }) }) as HlRow;
const hlLeg = (upnl: string) => ({ id: 'xyz:CL', symbol: 'xyz:CL', instrumentId: 'xyz:CL', side: 'long' as const, quantity: '2', quantityUnit: '标的', unrealizedPnl: upnl, pnlCurrency: 'USDC', cycle: null });
const hlCapture = (at: string, upnl: string, generation = 'g1'): PositionsCapture => ({ capturedAt: at, scopeCoverage: 'configured', scopes: [
  { exchange: 'hyperliquid', account: 'hyperliquid', accountName: 'Hyperliquid', generation, scope: 'xyz', status: 'live', fetchedAt: at, positions: [hlLeg(upnl)] },
] });
const hlDay = (previousRow: HlRow, currentRow: HlRow, previous = hlCapture(T0, '10'), current = hlCapture(T1, '30')) =>
  calculateDailyChanges({ ...base, snapshots: [snap('2026-10-21', [previousRow], { positions: previous }), snap('2026-10-22', [currentRow], { positions: current })] }).days[0]!;
const oilOf = (day: ReturnType<typeof hlDay>) => group(day.positions!, 'oil');

test('#63 the row quote values Hyperliquid holdings when the balance details failed, at a non-1 rate, counted once', () => {
  // A stored row as a later read sees it (rowsOf re-validates the evidence).
  const day = hlDay(hlRow(1000), hlRow(1050, evidence(0.999, minutes(T1, -1), minutes(T1, -0.1))));
  const oil = oilOf(day);
  assert.ok(Math.abs(oil.change! - 20 * 0.999) < 1e-9, 'unrealized change in USDC at the snapshot quote');
  assert.equal(oil.complete, false, 'funding and fees are not in the change');
  assert.equal(day.change, 50, 'the total change is the balance change, never the position change added again');
  assert.ok(Math.abs(day.attribution.knownPositionChange! - 19.98) < 1e-9);
  assert.ok(Math.abs(day.attribution.unexplained - (50 - 19.98)) < 1e-9);
  // Each snapshot uses its own quote: the previous snapshot's 0.5 is never applied to the current holdings.
  const own = hlDay(hlRow(1000, evidence(0.5, minutes(T0, -1))), hlRow(1050, evidence(1.0004, minutes(T1, -2))));
  assert.ok(Math.abs(oilOf(own).change! - 20 * 1.0004) < 1e-9);
  const onlyPrevious = hlDay(hlRow(1000, evidence(0.999, minutes(T0, -1))), hlRow(1050));
  assert.equal(oilOf(onlyPrevious).change, null, 'a quote never carries over from the previous snapshot');
});

test('#63 a missing, stale, misplaced or malformed quote stays unknown, never zero; old snapshots read as before', () => {
  const unknown = (currentRow: HlRow, message: string) => {
    const day = hlDay(hlRow(1000), currentRow);
    assert.deepEqual([oilOf(day).change, oilOf(day).complete], [null, false], message);
    // Only the groups proven empty (read live at both captures, no legs) count, as zero; the unknown leg adds nothing.
    assert.equal(day.attribution.knownPositionChange, 0, message);
    assert.equal(day.attribution.unexplained, 50, message);
  };
  unknown(hlRow(1050), 'an old snapshot without evidence and without a USDC detail');
  unknown(hlRow(1050, evidence(0.999, minutes(T1, -16), minutes(T1, -16))), 'received more than 5 minutes before the holdings were observed');
  unknown(hlRow(1050, evidence(0.999, minutes(T1, 6), minutes(T1, 6))), 'received more than 5 minutes after them');
  unknown(hlRow(1050, evidence(0.999, minutes(T1, -20), minutes(T1, -1))), 'older than the source allows when it was received');
  unknown(hlRow(1050, evidence(0.999, minutes(T1, 3), minutes(T1, 1))), 'priced after it was received');
  unknown(hlRow(1050, { ...evidence(0.999, T1), usd: '0.999' }), 'a malformed price');
  unknown(hlRow(1050, { ...evidence(0.999, T1), usd: 0 }), 'a zero price');
  unknown(hlRow(1050, { ...evidence(0.999, T1), coin: 'USDT' }), 'a quote of another coin');
  unknown(hlRow(1050, { ...evidence(0.999, T1), receivedAt: 'yesterday' }), 'an unreadable time');
  unknown({ ...hlRow(1050, evidence(0.999, T1)), mode: 'manual' }, 'evidence on a row whose sync does not write it');
  // A stale quote also discredits the details its read priced with it.
  unknown(hlRow(1050, evidence(0.999, minutes(T1, -30)), [{ coin: 'USDC', account: '现货余额', value: 50, price: 0.999 }]), 'stale evidence with a USDC detail of the same read');
  const [leg] = comparePositions({ previous: hlCapture(T0, '10'), current: hlCapture(T1, '30'), rows: [hlRow(1050)] }).positions;
  assert.deepEqual([leg!.change, leg!.note], [null, '缺少 USDC 兑 USD 价格']);
  // A snapshot written before the evidence existed still uses its USDC detail.
  const old = hlDay(hlRow(1000), hlRow(1050, undefined, [{ coin: 'USDC', account: '现货余额', value: 50, price: 0.998 }]));
  assert.ok(Math.abs(oilOf(old).change! - 20 * 0.998) < 1e-9);
});

test('#63 a valid quote does not make replaced connections or repeated and reversed observations comparable', () => {
  assert.equal(oilOf(hlDay(hlRow(1000), hlRow(1050, evidence(0.999, T1)), hlCapture(T0, '10'), hlCapture(T1, '30', 'replaced'))).change, null, 'a new connection generation');
  assert.equal(oilOf(hlDay(hlRow(1000), hlRow(1050, evidence(0.999, T0)), hlCapture(T0, '10'), hlCapture(T0, '30'))).change, null, 'the same observation time twice');
  const earlier = minutes(T0, -60);
  assert.equal(oilOf(hlDay(hlRow(1000), hlRow(1050, evidence(0.999, earlier)), hlCapture(T0, '10'), hlCapture(earlier, '30'))).change, null, 'an observation older than the previous one');
});

test('#63 the quote evidence survives the stored snapshot round trip with its source and times; a broken one is dropped', async t => {
  const database = openAssetDb(':memory:'); t.after(() => database.close());
  const quote = evidence(0.9995, minutes(T1, -1), minutes(T1, -0.5));
  const insert = (date: string, row: HlRow, positions: PositionsCapture) => database.prepare('INSERT OR REPLACE INTO snapshots VALUES(?,?)')
    .bind(date, JSON.stringify({ id: 'daily-' + date, date, total: row.value, withdrawn: 0, assets: [row], positions })).run();
  insert('2026-10-21', hlRow(1000), hlCapture(T0, '10'));
  insert('2026-10-22', hlRow(1050, quote), hlCapture(T1, '30'));
  const stored = JSON.parse(database.prepare("SELECT data FROM snapshots WHERE date = '2026-10-22'").get<{ data: string }>()!.data);
  assert.deepEqual(stored.assets[0].quote, quote, 'price, source, source time and receipt time are kept');
  const read = async () => (await readDailyChanges(database, Date.parse('2026-10-23T04:00:00Z'))).days[0]!;
  assert.ok(Math.abs(oilOf(await read()).change! - 20 * 0.9995) < 1e-9);
  insert('2026-10-22', hlRow(1050, { ...quote, source: 42 }), hlCapture(T1, '30'));
  assert.equal(oilOf(await read()).change, null, 'a malformed stored quote is not trusted');
});

test('readLatestDailyChange 与 readDailyChanges().days[0] 数值口径严格一致（多日快照、缺口、原表期次、归档过滤与空窗口）', async t => {
  const database = openAssetDb(':memory:');
  t.after(() => database.close());
  const now = Date.parse('2026-10-23T04:00:00Z');
  const insert = (key: string, data: unknown) => database.prepare('INSERT OR REPLACE INTO snapshots VALUES(?,?)').bind(key, JSON.stringify(data)).run();
  const daily = (date: string, total: number, extra: Record<string, unknown> = {}) => ({
    id: 'daily-' + date,
    date,
    total,
    withdrawn: 0,
    assets: [row('row-1', 'bybit', total)],
    ...extra,
  });

  // 1. 空库 -> 空窗口
  const emptyFull = await readDailyChanges(database, now);
  const emptyFast = await readLatestDailyChange(database, now);
  assert.deepEqual(emptyFast, { today: emptyFull.today, windowStart: emptyFull.windowStart, days: [] });

  // 2. 窗口内仅 1 个快照 + 窗口外前置基准（大跨度 gapDays）+ 出金 + 原表期次
  await database.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').bind('source-ledger', JSON.stringify({
    baselineDate: '2026-07-01',
    periods: [
      { id: 'P1', date: '2026-07-01', total: 80, rows: [row('row-1', 'bybit', 80)] },
      { id: 'P2', date: '2026-10-23', total: 9999, rows: [row('row-1', 'bybit', 9999)] },
    ],
  })).run();
  await database.prepare('INSERT OR REPLACE INTO settings VALUES(?,?)').bind('withdrawals', JSON.stringify([
    { date: '2026-10-23', amount: 15 },
  ])).run();
  await insert('2026-07-20', daily('2026-07-20', 100));
  await insert('2026-10-23', daily('2026-10-23', 140));
  await insert('2026-10-24', daily('2026-10-24', 500, { future: true }));
  await insert('archive-x', { ...daily('2026-10-23', 8888), id: 'archive-x', archived: true });
  await insert('2026-10-22', { ...daily('2026-10-22', 7777), archived: true });

  const assertParity = async (label: string) => {
    const full = await readDailyChanges(database, now);
    const fast = await readLatestDailyChange(database, now);
    assert.equal(fast.today, full.today, `${label}: today`);
    assert.equal(fast.windowStart, full.windowStart, `${label}: windowStart`);
    if (full.days.length === 0) {
      assert.deepEqual(fast.days, [], `${label}: empty`);
      return;
    }
    assert.equal(fast.days.length, 1, `${label}: single latest day`);
    const expected = full.days[0]!;
    assert.deepEqual(fast.days[0], {
      date: expected.date,
      previousDate: expected.previousDate,
      gapDays: expected.gapDays,
      previousAdjusted: expected.previousAdjusted,
      adjusted: expected.adjusted,
      change: expected.change,
    }, `${label}: exact numeric parity`);
  };

  await assertParity('单日快照对照窗口外基准且 daily 覆盖原表同日');

  // 3. 多日连续快照（含嵌入式出金行，无 withdrawn 缓存字段）
  await insert('2026-10-20', { id: 'daily-2026-10-20', date: '2026-10-20', total: 120, assets: [row('row-1', 'bybit', 100), row('row-w', '出金', 20)] });
  await insert('2026-10-21', daily('2026-10-21', 135));
  await insert('2026-10-22', { id: 'daily-2026-10-22', date: '2026-10-22', total: 150, assets: [row('row-1', 'bybit', 125), row('row-w', '出金', 25)] });
  await assertParity('多日快照含嵌入式出金行');

  // 4. P3-3：窗口前存在归档或未来快照时，before 锚点查询必须过滤并选到更早的真实快照
  await insert('2026-07-24', { ...daily('2026-07-24', 99999), archived: true });
  await insert('2026-07-25', { ...daily('2026-07-25', 88888), future: true });
  await assertParity('窗前存在归档与未来快照时跳过并复用真实更早锚点');
  const fullWithDirtyBefore = await readDailyChanges(database, now);
  const earliestDay = fullWithDirtyBefore.days[fullWithDirtyBefore.days.length - 1]!;
  assert.equal(earliestDay.previousDate, '2026-07-20', '窗前锚点必须跳过归档/未来快照命中 2026-07-20');
});
