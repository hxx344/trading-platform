// Copied from project_aggregation modules/asset/lib/daily-changes.ts at 0014655. The calculation is unchanged.
// Changes:
// - the database type is QueryDatabase (query.ts) instead of the workbench openDatabase wrapper;
// - no owner: this service has one user, so the owner parameter and the `owner = ?` conditions are gone.
// - compute cash flow evidence once per report.
import type { QueryDatabase } from './query.ts';
import type { Asset, QuoteEvidence, Withdrawal } from './types.ts';
import { assetMeasures, compareEmbeddedWithdrawals, embeddedWithdrawals } from './withdrawals.ts';
import { analyzePositions, positionsOf, quoteOf, type PositionAnalysis, type PositionsCapture } from './daily-positions.ts';
import { knownAssetValue, knownWorkbookValue, sumKnownValues } from './asset-values.ts';
import { CASH_FLOW_KEY, cashFlowsByInterval, readCashFlowAudit, type CashFlowRecord } from './cash-flows.ts';

/** Day-over-day changes of the adjusted asset measure, attributed to ledger rows. */
export const DAILY_CHANGE_DAYS = 90;
const DAY_MS = 86_400_000;
const CENT = 0.005;

type DetailRow = { coin: string; account: string; value: number; price: number };
type ChangeRow = Pick<Asset, 'id' | 'project' | 'kind' | 'value'> & Partial<Pick<Asset, 'updatedAt' | 'error'>> & { mode?: string; quantity?: number | null; evmSummaryOnly?: boolean; details?: DetailRow[]; quote?: QuoteEvidence };
export type ChangeSnapshot = { id: string; date: string; total: number; withdrawn?: number; partial?: boolean; future?: boolean; archived?: boolean; rows: ChangeRow[]; positions?: PositionsCapture | null };
/** Balance lines inside one exchange row, matched by account and coin. */
export type DetailChange = { label: string; previous: number | null; current: number | null; change: number };
export type SourceChange = { id: string; project: string; kind: string; previous: number | null; current: number | null; change: number; details: DetailChange[] };
export type DailyChange = {
  date: string; previousDate: string; gapDays: number;
  previousAdjusted: number; adjusted: number; change: number;
  heldChange: number; withdrawnChange: number; unattributed: number;
  sources: SourceChange[]; partial: boolean;
  /** Null before holdings were recorded with snapshots. */
  positions: PositionAnalysis | null;
  attribution: { cashFlows: ReturnType<typeof cashFlowsByInterval>[number]; knownPositionChange: number | null; unexplained: number; note: string };
};
export type DailyChangeReport = { today: string; windowStart: string; days: DailyChange[] };
export type LatestDailyChange = Pick<DailyChange, 'date' | 'previousDate' | 'gapDays' | 'previousAdjusted' | 'adjusted' | 'change'>;
export type LatestDailyChangeReport = { today: string; windowStart: string; days: LatestDailyChange[] };

const isWithdrawalRow = (row: Pick<Asset, 'project'>) => row.project.trim() === '出金';
const validDate = (date: unknown): date is string => {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const time = Date.parse(date + 'T00:00:00Z');
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date;
};
const cents = (value: number) => Math.abs(value) < CENT ? 0 : value;
export const shiftDay = (date: string, days: number) => new Date(Date.parse(date + 'T00:00:00Z') + days * DAY_MS).toISOString().slice(0, 10);

/** Same day selection as assetTrend(): last original column, overridden by a saved daily snapshot. */
function observedDays(snapshots: readonly ChangeSnapshot[], today: string, windowStart: string) {
  const days = new Map<string, ChangeSnapshot>();
  for (const snapshot of snapshots) {
    if (snapshot.future || snapshot.archived || !validDate(snapshot.date) || snapshot.date > today || !Number.isFinite(snapshot.total)) continue;
    const existing = days.get(snapshot.date);
    if (!existing?.id.startsWith('daily-') || snapshot.id.startsWith('daily-')) days.set(snapshot.date, snapshot);
  }
  const sorted = [...days.values()].sort((a, b) => a.date.localeCompare(b.date));
  const first = sorted.findIndex(day => day.date >= windowStart);
  // Retain the preceding observation as the base of the first interval.
  return first < 0 ? [] : sorted.slice(Math.max(0, first - 1));
}

function measures(snapshot: ChangeSnapshot, withdrawals: Pick<Withdrawal, 'date' | 'amount'>[], baselineDate: string) {
  const embedded = (typeof snapshot.withdrawn === 'number' && Number.isFinite(snapshot.withdrawn))
    ? snapshot.withdrawn
    : embeddedWithdrawals(snapshot.rows);
  return assetMeasures(snapshot.total, embedded, withdrawals, snapshot.date, snapshot.id.startsWith('daily-') || snapshot.date > baselineDate);
}

function detailChanges(previous: DetailRow[] | undefined, current: DetailRow[] | undefined): DetailChange[] {
  if (!previous || !current) return [];
  const sum = (rows: DetailRow[]) => {
    const map = new Map<string, { label: string; value: number }>();
    for (const row of rows) {
      const key = `${row.account.length}:${row.account}:${row.coin}`, item = map.get(key);
      if (item) item.value += row.value; else map.set(key, { label: row.account + ' · ' + row.coin, value: row.value });
    }
    return map;
  };
  const before = sum(previous), after = sum(current), changes: DetailChange[] = [];
  for (const key of new Set([...after.keys(), ...before.keys()])) {
    const old = before.get(key), next = after.get(key), change = cents((next?.value ?? 0) - (old?.value ?? 0));
    if (change) changes.push({ label: (next ?? old)!.label, previous: old?.value ?? null, current: next?.value ?? null, change });
  }
  return changes.sort((a, b) => Math.abs(b.change) - Math.abs(a.change));
}

function sourceChanges(previous: ChangeRow[], current: ChangeRow[]): SourceChange[] {
  const before = new Map(previous.filter(row => !isWithdrawalRow(row)).map(row => [row.id, row]));
  const after = new Map(current.filter(row => !isWithdrawalRow(row)).map(row => [row.id, row]));
  const changes: SourceChange[] = [];
  for (const id of new Set([...after.keys(), ...before.keys()])) {
    const old = before.get(id), next = after.get(id), label = next ?? old!;
    const previousValue = old ? knownAssetValue(old) : null, currentValue = next ? knownAssetValue(next) : null;
    if ((old && previousValue === null) || (next && currentValue === null)) continue;
    const change = cents((currentValue ?? 0) - (previousValue ?? 0));
    // A transfer between accounts of one exchange leaves the row total unchanged but is still a source of movement.
    // A switch between token balances and chain totals is not a sale and repurchase.
    const details = old?.evmSummaryOnly || next?.evmSummaryOnly ? [] : detailChanges(old?.details, next?.details);
    if (change || details.length) changes.push({ id, project: label.project, kind: label.kind, previous: previousValue, current: currentValue, change, details });
  }
  return changes.sort((a, b) => Math.abs(b.change) - Math.abs(a.change) || a.project.localeCompare(b.project));
}

/** Latest day first. Each change compares two observed days and never interpolates missing dates. */
export function calculateDailyChanges(input: { snapshots: readonly ChangeSnapshot[]; withdrawals: Pick<Withdrawal, 'date' | 'amount'>[]; cashFlows?: readonly CashFlowRecord[]; baselineDate: string; today: string; days?: number }): DailyChangeReport {
  const windowStart = shiftDay(input.today, -((input.days ?? DAILY_CHANGE_DAYS) - 1));
  const days = observedDays(input.snapshots, input.today, windowStart);
  const intervals = cashFlowsByInterval(input.cashFlows ?? [], days.map(day => day.date));
  const result: DailyChange[] = [];
  for (let index = 1; index < days.length; index++) {
    const previous = days[index - 1], current = days[index];
    const before = measures(previous, input.withdrawals, input.baselineDate), after = measures(current, input.withdrawals, input.baselineDate);
    const sources = sourceChanges(previous.rows, current.rows);
    const heldChange = after.held - before.held;
    const embedded = compareEmbeddedWithdrawals(previous.rows, current.rows);
    const withdrawnChange = cents(embedded.change + after.recorded - before.recorded);
    const positions = analyzePositions({ previous: previous.positions, current: current.positions, rows: current.rows });
    const cashFlows = intervals[index - 1];
    const knownGroups = positions?.groups.filter(group => group.change !== null) ?? [];
    const knownPositionChange = knownGroups.length ? knownGroups.reduce((sum, group) => sum + group.change!, 0) : null;
    // `change = after.adjusted - before.adjusted` 已通过 `+withdrawnChange` 中和出金台账变动，不能再二次扣减 `withdrawnChange`；
    // 若用户同时在 cashFlows 录入了外部负向流出，仅扣减超出当期正向 `withdrawnChange` 的未覆盖部分，避免双重加回或双重扣减。
    const knownExternalOutflowAbs = cashFlows.rows.reduce(
      (sum, row) => row.status === 'external' && row.usdValue !== null && row.usdValue < 0 ? sum - row.usdValue : sum,
      0,
    );
    const coveredOutflowUsd = withdrawnChange > 0 ? Math.min(withdrawnChange, knownExternalOutflowAbs) : 0;
    const uncoveredKnownCashFlowUsd = (cashFlows.knownNetUsd ?? 0) + coveredOutflowUsd;
    result.push({
      date: current.date, previousDate: previous.date,
      gapDays: Math.round((Date.parse(current.date) - Date.parse(previous.date)) / DAY_MS),
      previousAdjusted: before.adjusted, adjusted: after.adjusted, change: after.adjusted - before.adjusted,
      heldChange, withdrawnChange,
      // Missing-value range changes and workbook/row-sum differences have no comparable source.
      unattributed: cents(after.adjusted - before.adjusted - withdrawnChange - sources.reduce((sum, source) => sum + source.change, 0)),
      sources, partial: !!previous.partial || !!current.partial || embedded.partial || sumKnownValues(previous.rows).partial || sumKnownValues(current.rows).partial,
      positions,
      attribution: { cashFlows, knownPositionChange,
        unexplained: cents(after.adjusted - before.adjusted - uncoveredKnownCashFlowUsd - (knownPositionChange ?? 0)),
        note: '总变化（已加回出金台账变动）= 未被出金台账覆盖的已标注净资金流 + 已知持仓贡献 + 未解释差额。缺失分项未被认定为零；差额包含未登记资金流、估值和周期证据缺口，不命名为交易收益。快照内余额明细的兑 USD 价格缺少独立时效元数据，无法证明其当时新鲜；带独立报价证据的行（Hyperliquid 的 USDC/USD）按持仓采样时刻核对时效，不新鲜即为未知。币安期权只使用同步成功且时效可核对的币安折算价或独立报价。' },
    });
  }
  return { today: input.today, windowStart, days: result.reverse() };
}

type ChangeDatabase = QueryDatabase;
type StoredSnapshot = Omit<ChangeSnapshot, 'rows' | 'positions'> & { assets?: ChangeRow[]; positions?: unknown };
type StoredSource = { baselineDate?: string; periods?: (Omit<ChangeSnapshot, 'rows'> & { rows?: ChangeRow[] })[] };
const DAILY_KEY = "date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'";
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
const detailsOf = (details: unknown): DetailRow[] | undefined => Array.isArray(details) ? details.filter((row): row is DetailRow =>
  !!row && typeof row.coin === 'string' && typeof row.account === 'string' && finite(row.value)).map(row => ({
  coin: row.coin, account: row.account, value: row.value, price: finite(row.price) ? row.price : 0,
})) : undefined;
const withQuote = (value: unknown): { quote?: QuoteEvidence } => { const quote = quoteOf(value); return quote ? { quote } : {}; };
const rowsOf = (rows: unknown, workbook = false): ChangeRow[] => Array.isArray(rows) ? rows.filter((row): row is ChangeRow =>
  !!row && typeof row.id === 'string' && typeof row.project === 'string').map(row => ({
  id: row.id, project: row.project, kind: typeof row.kind === 'string' ? row.kind : '',
  value: workbook ? knownWorkbookValue(row) : knownAssetValue(row),
  ...(typeof row.mode === 'string' ? { mode: row.mode } : {}),
  ...(row.mode === 'evm-wallet' && row.evmSummaryOnly === true ? { evmSummaryOnly: true } : {}),
  ...(typeof row.updatedAt === 'string' ? { updatedAt: row.updatedAt } : {}),
  ...(typeof row.error === 'string' ? { error: row.error } : {}),
  ...(row.quantity === null || finite(row.quantity) ? { quantity: row.quantity } : {}),
  ...(Array.isArray(row.details) ? { details: detailsOf(row.details) } : {}),
  // The quote evidence a sync kept with the row (issue #63); a malformed one is dropped, a row without one reads as before.
  ...withQuote(row.quote),
})) : [];

export async function readDailyChanges(database: ChangeDatabase, now = Date.now(), days = DAILY_CHANGE_DAYS): Promise<DailyChangeReport> {
  const today = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
  const windowStart = shiftDay(today, -(days - 1));
  // The window needs the latest earlier valid daily snapshot as the first comparison base.
  const [source, inWindow, before, withdrawals, cashFlows] = await Promise.all([
    database.prepare("SELECT value FROM settings WHERE key = 'source-ledger'").first<{ value: string }>(),
    database.prepare(`SELECT data FROM snapshots WHERE ${DAILY_KEY} AND date >= ? AND date <= ? ORDER BY date`).bind(windowStart, today).all<{ data: string }>(),
    database.prepare(
      `SELECT data FROM snapshots
       WHERE ${DAILY_KEY} AND date < ?
         AND COALESCE(json_extract(data, '$.future'), 0) = 0
         AND COALESCE(json_extract(data, '$.archived'), 0) = 0
         AND json_type(data, '$.total') IN ('integer', 'real')
       ORDER BY date DESC, (CASE WHEN COALESCE(json_extract(data, '$.id'), '') GLOB 'daily-*' THEN 1 ELSE 0 END) DESC
       LIMIT 5`,
    ).bind(windowStart).all<{ data: string }>(),
    database.prepare("SELECT value FROM settings WHERE key = 'withdrawals'").first<{ value: string }>(),
    database.prepare('SELECT value FROM settings WHERE key = ?').bind(CASH_FLOW_KEY).first<{ value: string }>(),
  ]);
  const ledger: StoredSource = source ? JSON.parse(source.value) : {};
  const original = (ledger.periods ?? []).map(({ rows, ...period }) => ({ ...period, rows: rowsOf(rows, true) }));
  const daily = [...before.results.slice().reverse(), ...inWindow.results].map(row => {
    const { assets, positions, ...snapshot } = JSON.parse(row.data) as StoredSnapshot;
    return { ...snapshot, rows: rowsOf(assets), positions: positionsOf(positions) };
  });
  return calculateDailyChanges({ snapshots: [...original, ...daily], withdrawals: withdrawals ? JSON.parse(withdrawals.value) : [], cashFlows: readCashFlowAudit(cashFlows?.value), baselineDate: ledger.baselineDate ?? '', today, days });
}

/** 仅计算窗口内最新一条日变动（与 readDailyChanges().days[0] 数值一致），避免全量解析 90 天快照、明细与资金流。 */
export async function readLatestDailyChange(database: ChangeDatabase, now = Date.now(), days = DAILY_CHANGE_DAYS): Promise<LatestDailyChangeReport> {
  const today = new Date(now + 8 * 3_600_000).toISOString().slice(0, 10);
  const windowStart = shiftDay(today, -(days - 1));
  const [source, inWindow, before, withdrawals] = await Promise.all([
    database.prepare("SELECT value FROM settings WHERE key = 'source-ledger'").first<{ value: string }>(),
    database.prepare(
      `SELECT data FROM snapshots
       WHERE ${DAILY_KEY} AND date >= ? AND date <= ?
         AND COALESCE(json_extract(data, '$.future'), 0) = 0
         AND COALESCE(json_extract(data, '$.archived'), 0) = 0
         AND json_type(data, '$.total') IN ('integer', 'real')
       ORDER BY date DESC, (CASE WHEN COALESCE(json_extract(data, '$.id'), '') GLOB 'daily-*' THEN 1 ELSE 0 END) DESC
       LIMIT 30`,
    ).bind(windowStart, today).all<{ data: string }>(),
    database.prepare(
      `SELECT data FROM snapshots
       WHERE ${DAILY_KEY} AND date < ?
         AND COALESCE(json_extract(data, '$.future'), 0) = 0
         AND COALESCE(json_extract(data, '$.archived'), 0) = 0
         AND json_type(data, '$.total') IN ('integer', 'real')
       ORDER BY date DESC, (CASE WHEN COALESCE(json_extract(data, '$.id'), '') GLOB 'daily-*' THEN 1 ELSE 0 END) DESC
       LIMIT 5`,
    ).bind(windowStart).all<{ data: string }>(),
    database.prepare("SELECT value FROM settings WHERE key = 'withdrawals'").first<{ value: string }>(),
  ]);

  type Candidate = { id: string; date: string; total: number; withdrawn?: number; rawRows: unknown; workbook: boolean };
  const ledger: StoredSource = source ? JSON.parse(source.value) : {};
  const byDate = new Map<string, Candidate>();
  const consider = (raw: { id?: unknown; date?: unknown; total?: unknown; withdrawn?: unknown; future?: unknown; archived?: unknown }, rawRows: unknown, workbook: boolean) => {
    if (raw.future || raw.archived || !validDate(raw.date) || raw.date > today || typeof raw.total !== 'number' || !Number.isFinite(raw.total)) return;
    const id = typeof raw.id === 'string' ? raw.id : '';
    const existing = byDate.get(raw.date);
    if (!existing?.id.startsWith('daily-') || id.startsWith('daily-')) {
      byDate.set(raw.date, {
        id,
        date: raw.date,
        total: raw.total,
        ...(typeof raw.withdrawn === 'number' && Number.isFinite(raw.withdrawn) ? { withdrawn: raw.withdrawn } : {}),
        rawRows,
        workbook,
      });
    }
  };

  for (const period of ledger.periods ?? []) {
    consider(period, period.rows, true);
  }
  const dailyRows = [...before.results.slice().reverse(), ...inWindow.results.slice().reverse()];
  for (const row of dailyRows) {
    const parsed = JSON.parse(row.data) as StoredSnapshot;
    consider(parsed, parsed.assets, false);
  }

  let current: Candidate | null = null;
  let previous: Candidate | null = null;
  for (const item of byDate.values()) {
    if (!current || item.date > current.date) {
      previous = current;
      current = item;
    } else if (!previous || item.date > previous.date) {
      previous = item;
    }
  }
  if (!current || !previous || current.date < windowStart) {
    return { today, windowStart, days: [] };
  }

  const withdrawalList: Pick<Withdrawal, 'date' | 'amount'>[] = withdrawals ? JSON.parse(withdrawals.value) : [];
  const baselineDate = ledger.baselineDate ?? '';
  const measureCandidate = (candidate: Candidate) => {
    const embedded = candidate.withdrawn ?? embeddedWithdrawals(rowsOf(candidate.rawRows, candidate.workbook));
    return assetMeasures(candidate.total, embedded, withdrawalList, candidate.date, candidate.id.startsWith('daily-') || candidate.date > baselineDate);
  };
  const beforeM = measureCandidate(previous);
  const afterM = measureCandidate(current);
  return {
    today,
    windowStart,
    days: [{
      date: current.date,
      previousDate: previous.date,
      gapDays: Math.round((Date.parse(current.date) - Date.parse(previous.date)) / DAY_MS),
      previousAdjusted: beforeM.adjusted,
      adjusted: afterM.adjusted,
      change: afterM.adjusted - beforeM.adjusted,
    }],
  };
}
