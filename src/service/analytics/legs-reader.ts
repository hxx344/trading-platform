// 本地双腿执行主库（executor-live.sqlite）只读投影（docs/analytics.md）：
// - 仅做 SELECT 只读查询，严禁写入或修改任何表结构
// - 复用 src/contracts.ts 的 marketOfSymbols 归类 oil / hynix / goldoil / native-spread
// - 支持实例级预编译 SQL 语句与按 (PRAGMA data_version, total_changes()) 校验的 cachedFullLegs 内存窗口切片，消除同请求/跨请求重复 JSON.parse
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { units } from '../../decimal.ts';
import { marketOfSymbols } from '../../contracts.ts';
import { isObj, parseDecimalNum, strOrNull, type AnalyticsModuleKey } from './types.ts';

export type LegsMarketModule = Extract<AnalyticsModuleKey, 'oil' | 'hynix' | 'goldoil' | 'native-spread'>;

export interface LegJobSummary {
  id: string;
  module: LegsMarketModule;
  status: string;
  createdAt: number;
  action?: string | null;
  manual?: boolean;
  legs: ReadonlyArray<{
    index: number;
    account?: string | null;
    venue?: string | null;
    symbol?: string | null;
    side?: string | null;
    factor?: string | null;
    baseline?: string | null;
    settle?: string | null;
    orderSide: string | null;
    quantity: number | null;
    bid: number | null;
    ask: number | null;
  }>;
}

export interface LegOperationSummary {
  id: string;
  jobId: string;
  leg: number;
  state: string;
  requestedQty: number | null;
  filledQty: number;
  averagePrice: number | null;
  sentAt: number | null;
  lastCheckedAt: number | null;
  quantityText?: string | null;
  priceText?: string | null;
  uncertain?: boolean;
}

export interface LegsWindowSnapshot {
  jobsByModule: Record<LegsMarketModule, LegJobSummary[]>;
  opsByModule: Record<LegsMarketModule, LegOperationSummary[]>;
  truncated: boolean;
  malformed?: boolean;
}

interface FullLegsCacheRecord {
  versionKey: string;
  full: LegsWindowSnapshot;
  overflowCreatedAt: number | null;
}

interface PreparedLegsStatements {
  dataVersion: StatementSync;
  totalChanges: StatementSync;
  fullJobs: StatementSync;
  windowJobs: StatementSync;
  allOps: StatementSync;
  opsByJobs: StatementSync;
}

export interface LegsReader {
  readWindow(windowStartMs: number | null): LegsWindowSnapshot;
  readFull(): LegsWindowSnapshot;
  fingerprint(): string;
}

const MAX_JOBS_SCAN = 5_000;
const LEGS_MODULES: readonly LegsMarketModule[] = ['oil', 'hynix', 'goldoil', 'native-spread'];
const preparedByDb = new WeakMap<DatabaseSync, PreparedLegsStatements>();

function emptyMap<T>(): Record<LegsMarketModule, T[]> {
  return {
    oil: [],
    hynix: [],
    goldoil: [],
    'native-spread': [],
  };
}

function classifyJobModule(parsed: Record<string, unknown>, symbols: readonly string[]): LegsMarketModule {
  if (parsed.market === 'native') return 'native-spread';
  const market = marketOfSymbols(symbols);
  return market === 'native' ? 'native-spread' : market;
}

function getPrepared(db: DatabaseSync): PreparedLegsStatements {
  let stmts = preparedByDb.get(db);
  if (!stmts) {
    stmts = {
      dataVersion: db.prepare('PRAGMA data_version'),
      totalChanges: db.prepare('SELECT total_changes() AS tc'),
      fullJobs: db.prepare('SELECT id, status, created_at, json FROM jobs ORDER BY created_at DESC, rowid DESC LIMIT ?'),
      windowJobs: db.prepare('SELECT id, status, created_at, json FROM jobs WHERE created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT ?'),
      allOps: db.prepare('SELECT id, job_id, leg, venue, client_order_id, state, settled, json FROM operations ORDER BY rowid ASC'),
      opsByJobs: db.prepare('SELECT id, job_id, leg, venue, client_order_id, state, settled, json FROM operations WHERE job_id IN (SELECT value FROM json_each(?)) ORDER BY rowid ASC'),
    };
    preparedByDb.set(db, stmts);
  }
  return stmts;
}

function readDbFingerprint(db: DatabaseSync): string {
  try {
    if (!db.isOpen) return 'closed';
    const stmts = getPrepared(db);
    const dvRow = stmts.dataVersion.get() as { data_version?: number } | undefined;
    const tcRow = stmts.totalChanges.get() as { tc?: number } | undefined;
    return `${dvRow?.data_version ?? 0}:${tcRow?.tc ?? 0}:${db.isTransaction ? 1 : 0}`;
  } catch {
    return 'err';
  }
}

function parseLegsRows(
  rows: unknown[],
  fetchOps: (jobIds: readonly string[], truncated: boolean) => unknown[],
): { snapshot: LegsWindowSnapshot; overflowCreatedAt: number | null } {
  const jobsByModule = emptyMap<LegJobSummary>();
  const opsByModule = emptyMap<LegOperationSummary>();
  const jobToModule = new Map<string, LegsMarketModule>();
  const originals = new Map<string, Record<string, unknown>[]>();

  let malformed = false;
  const truncated = rows.length > MAX_JOBS_SCAN;
  const overflowRow = truncated ? rows[MAX_JOBS_SCAN] : null;
  const overflowCreatedAt = isObj(overflowRow) && typeof overflowRow.created_at === 'number' && Number.isFinite(overflowRow.created_at)
    ? overflowRow.created_at
    : null;
  const keptRows = truncated ? rows.slice(0, MAX_JOBS_SCAN) : rows;
  const jobIds: string[] = [];

  for (const rawRow of keptRows) {
    if (!isObj(rawRow)) continue;
    const id = strOrNull(rawRow.id);
    const status = strOrNull(rawRow.status);
    const createdAt = typeof rawRow.created_at === 'number' && Number.isFinite(rawRow.created_at) ? rawRow.created_at : null;
    const jsonText = typeof rawRow.json === 'string' ? rawRow.json : null;
    if (!id || !status || createdAt === null || !jsonText) { malformed = true; continue; }

    let parsed: unknown;
    try { parsed = JSON.parse(jsonText); } catch { malformed = true; continue; }
    if (!isObj(parsed)) { malformed = true; continue; }

    const rawLegs = Array.isArray(parsed.legs) ? parsed.legs.filter(isObj) : [];
    // 执行器的离线/模拟账户不进入实盘统计，旧的无身份行只供执行质量统计。
    if (rawLegs.some(l => typeof l.accountKey === 'string' && l.accountKey.split(':')[1] === 'simulated')) continue;
    const symbols = rawLegs
      .map(leg => strOrNull(leg.symbol))
      .filter((sym): sym is string => sym !== null);
    const mod = classifyJobModule(parsed, symbols);

    const legs = rawLegs.map((leg, idx) => {
      const instrument = isObj(leg.instrument) ? leg.instrument : null;
      const quote = isObj(leg.quote) ? leg.quote : null;
      return {
        index: typeof leg.index === 'number' ? leg.index : idx,
        account: strOrNull(leg.accountKey), venue: strOrNull(leg.venue),
        symbol: strOrNull(leg.symbol), side: strOrNull(leg.side),
        baseline: strOrNull(leg.baseline),
        factor: strOrNull(instrument?.contractSize), settle: strOrNull(instrument?.settleAsset),
        orderSide: strOrNull(leg.orderSide),
        quantity: parseDecimalNum(leg.quantity),
        bid: quote ? parseDecimalNum(quote.bid) : null,
        ask: quote ? parseDecimalNum(quote.ask) : null,
      };
    });

    jobsByModule[mod].push({
      id,
      module: mod,
      status,
      createdAt,
      legs,
      action: strOrNull(parsed.action),
      manual: status === 'attention' || parsed.acknowledgedAt != null || !!parsed.fourLegQuantityIssue,
    });
    if (parsed.id === id && parsed.status === status) originals.set(id, rawLegs);
    jobToModule.set(id, mod);
    jobIds.push(id);
  }

  if (jobIds.length === 0) {
    return {
      snapshot: { jobsByModule, opsByModule, truncated, ...(malformed ? { malformed } : {}) },
      overflowCreatedAt,
    };
  }

  const opRows = fetchOps(jobIds, truncated);

  for (const rawOp of opRows) {
    if (!isObj(rawOp)) continue;
    const jobId = strOrNull(rawOp.job_id);
    const mod = jobId ? jobToModule.get(jobId) : undefined;
    const id = strOrNull(rawOp.id);
    const leg = typeof rawOp.leg === 'number' && Number.isFinite(rawOp.leg) ? rawOp.leg : null;
    const state = strOrNull(rawOp.state);
    const jsonText = typeof rawOp.json === 'string' ? rawOp.json : null;
    if (!id || !jobId || leg === null || !state || !jsonText) {
      if (mod || !jobId) malformed = true;
      continue;
    }
    if (!mod) continue;

    let parsed: unknown;
    try { parsed = JSON.parse(jsonText); } catch { malformed = true; continue; }
    if (!isObj(parsed)) { malformed = true; continue; }

    const request = isObj(parsed.request) ? parsed.request : null;
    const original = originals.get(jobId)?.[leg];
    const attempt = parsed.attempt ?? 0;
    const expectedId = 'pa1-' + jobId.replace(/-/g, '').slice(0, 24) + '-' + leg + (attempt ? 'r' + String(attempt) : '');
    let verified = false;
    try {
      const qty = units(String(parsed.filledQuantity));
      const requested = units(String(request?.quantity));
      verified = !!original && original.index === leg && parsed.id === id && parsed.jobId === jobId && parsed.leg === leg &&
        rawOp.settled === 1 && Number.isSafeInteger(attempt) && Number(attempt) >= 0 &&
        parsed.venue === original.venue && rawOp.venue === original.venue &&
        parsed.clientOrderId === expectedId && rawOp.client_order_id === expectedId && request?.clientOrderId === expectedId &&
        request.symbol === original.symbol && request.side === original.orderSide && request.positionSide === original.side &&
        typeof request.reduceOnly === 'boolean' && request.reduceOnly === original.reduceOnly &&
        (parsed.kind === 'strategy') === (request.type === 'chase') &&
        requested > 0n && qty >= 0n && qty <= requested && (!qty || state === 'filled' || state === 'canceled');
    } catch { /* 原始十进制缺失，金额不能归属 */ }
    const requestedQty = request ? parseDecimalNum(request.quantity) : null;
    const filledQty = parseDecimalNum(parsed.filledQuantity) ?? 0;
    const averagePrice = parseDecimalNum(parsed.averagePrice);
    const sentAt = typeof parsed.sentAt === 'number' && Number.isFinite(parsed.sentAt) ? parsed.sentAt : null;
    const lastCheckedAt = typeof parsed.lastCheckedAt === 'number' && Number.isFinite(parsed.lastCheckedAt) ? parsed.lastCheckedAt : null;

    opsByModule[mod].push({
      id,
      jobId,
      leg,
      state,
      quantityText: strOrNull(parsed.filledQuantity),
      priceText: strOrNull(parsed.averagePrice),
      uncertain: !verified || parsed.releasedAt != null || !!parsed.varDisputedFill || parsed.state !== state ||
        !['filled', 'canceled', 'rejected', 'not-sent', 'not-created'].includes(state),
      requestedQty,
      filledQty,
      averagePrice,
      sentAt,
      lastCheckedAt,
    });
  }

  return {
    snapshot: { jobsByModule, opsByModule, truncated, ...(malformed ? { malformed } : {}) },
    overflowCreatedAt,
  };
}

export function sliceLegsWindow(
  full: LegsWindowSnapshot,
  windowStartMs: number | null,
  overflowCreatedAt: number | null = null,
): LegsWindowSnapshot {
  if (windowStartMs === null) return full;
  const jobsByModule = emptyMap<LegJobSummary>();
  const opsByModule = emptyMap<LegOperationSummary>();
  const keptIds = new Set<string>();

  for (const mod of LEGS_MODULES) {
    const srcJobs = full.jobsByModule[mod];
    const dstJobs = jobsByModule[mod];
    for (let i = 0; i < srcJobs.length; i++) {
      const job = srcJobs[i]!;
      // srcJobs 按 created_at DESC 排列，一旦低于 windowStartMs 即可提前终止该模块后续遍历
      if (job.createdAt < windowStartMs) break;
      dstJobs.push(job);
      keptIds.add(job.id);
    }
    if (dstJobs.length > 0) {
      const srcOps = full.opsByModule[mod];
      const dstOps = opsByModule[mod];
      for (let i = 0; i < srcOps.length; i++) {
        const op = srcOps[i]!;
        if (keptIds.has(op.jobId)) dstOps.push(op);
      }
    }
  }

  const truncated = full.truncated && overflowCreatedAt !== null && overflowCreatedAt >= windowStartMs;
  return {
    jobsByModule,
    opsByModule,
    truncated,
    ...(full.malformed ? { malformed: true } : {}),
  };
}

function queryWindowInternal(
  db: DatabaseSync,
  windowStartMs: number | null,
): { snapshot: LegsWindowSnapshot; overflowCreatedAt: number | null } {
  const stmts = getPrepared(db);
  const rows = windowStartMs === null
    ? stmts.fullJobs.all(MAX_JOBS_SCAN + 1)
    : stmts.windowJobs.all(windowStartMs, MAX_JOBS_SCAN + 1);
  return parseLegsRows(rows, (jobIds, truncated) => (
    windowStartMs === null && !truncated
      ? stmts.allOps.all()
      : stmts.opsByJobs.all(JSON.stringify(jobIds))
  ));
}

export function readLegsWindow(db: DatabaseSync, windowStartMs: number | null): LegsWindowSnapshot {
  return queryWindowInternal(db, windowStartMs).snapshot;
}

export function createLegsReader(db: DatabaseSync): LegsReader {
  let cached: FullLegsCacheRecord | null = null;

  const ensureFull = (): FullLegsCacheRecord => {
    const inTx = db.isTransaction;
    const versionKey = inTx ? '' : readDbFingerprint(db);
    if (!inTx && cached && cached.versionKey === versionKey) {
      return cached;
    }
    const { snapshot, overflowCreatedAt } = queryWindowInternal(db, null);
    const next: FullLegsCacheRecord = { versionKey, full: snapshot, overflowCreatedAt };
    if (!inTx && versionKey !== 'err' && versionKey !== 'closed') {
      cached = next;
    }
    return next;
  };

  return {
    fingerprint: () => readDbFingerprint(db),
    readFull: () => ensureFull().full,
    readWindow(windowStartMs: number | null): LegsWindowSnapshot {
      const rec = ensureFull();
      if (windowStartMs === null) return rec.full;
      // 仅当全表存在损坏行时回退精确按窗 SQL，保证窗口外坏行不误标当前窗口 malformed
      if (rec.full.malformed) return queryWindowInternal(db, windowStartMs).snapshot;
      return sliceLegsWindow(rec.full, windowStartMs, rec.overflowCreatedAt);
    },
  };
}
