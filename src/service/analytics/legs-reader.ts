// 本地双腿执行主库（executor-live.sqlite）只读投影（docs/analytics.md）：
// - 仅做 SELECT 只读查询，严禁写入或修改任何表结构
// - 复用 src/contracts.ts 的 marketOfSymbols 归类 oil / hynix / goldoil / native-spread
import type { DatabaseSync } from 'node:sqlite';
import { marketOfSymbols } from '../../contracts.ts';
import { isObj, parseDecimalNum, strOrNull, type AnalyticsModuleKey } from './types.ts';

export type LegsMarketModule = Extract<AnalyticsModuleKey, 'oil' | 'hynix' | 'goldoil' | 'native-spread'>;

export interface LegJobSummary {
  id: string;
  module: LegsMarketModule;
  status: string;
  createdAt: number;
  legs: ReadonlyArray<{
    index: number;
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
}

export interface LegsWindowSnapshot {
  jobsByModule: Record<LegsMarketModule, LegJobSummary[]>;
  opsByModule: Record<LegsMarketModule, LegOperationSummary[]>;
  truncated: boolean;
}

const MAX_JOBS_SCAN = 5_000;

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

export function readLegsWindow(db: DatabaseSync, windowStartMs: number | null): LegsWindowSnapshot {
  const jobsByModule = emptyMap<LegJobSummary>();
  const opsByModule = emptyMap<LegOperationSummary>();
  const jobToModule = new Map<string, LegsMarketModule>();

  const rows = windowStartMs === null
    ? db.prepare('SELECT id, status, created_at, json FROM jobs ORDER BY created_at DESC LIMIT ?').all(MAX_JOBS_SCAN + 1)
    : db.prepare('SELECT id, status, created_at, json FROM jobs WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?').all(windowStartMs, MAX_JOBS_SCAN + 1);

  const truncated = rows.length > MAX_JOBS_SCAN;
  const keptRows = truncated ? rows.slice(0, MAX_JOBS_SCAN) : rows;
  const jobIds: string[] = [];

  for (const rawRow of keptRows) {
    if (!isObj(rawRow)) continue;
    const id = strOrNull(rawRow.id);
    const status = strOrNull(rawRow.status);
    const createdAt = typeof rawRow.created_at === 'number' && Number.isFinite(rawRow.created_at) ? rawRow.created_at : null;
    const jsonText = typeof rawRow.json === 'string' ? rawRow.json : null;
    if (!id || !status || createdAt === null || !jsonText) continue;

    let parsed: unknown;
    try { parsed = JSON.parse(jsonText); } catch { continue; }
    if (!isObj(parsed)) continue;

    const rawLegs = Array.isArray(parsed.legs) ? parsed.legs.filter(isObj) : [];
    const symbols = rawLegs
      .map(leg => strOrNull(leg.symbol))
      .filter((sym): sym is string => sym !== null);
    const mod = classifyJobModule(parsed, symbols);

    const legs = rawLegs.map((leg, idx) => {
      const quote = isObj(leg.quote) ? leg.quote : null;
      return {
        index: typeof leg.index === 'number' ? leg.index : idx,
        orderSide: strOrNull(leg.orderSide),
        quantity: parseDecimalNum(leg.quantity),
        bid: quote ? parseDecimalNum(quote.bid) : null,
        ask: quote ? parseDecimalNum(quote.ask) : null,
      };
    });

    jobsByModule[mod].push({ id, module: mod, status, createdAt, legs });
    jobToModule.set(id, mod);
    jobIds.push(id);
  }

  if (jobIds.length === 0) {
    return { jobsByModule, opsByModule, truncated };
  }

  const opRows = db.prepare(
    'SELECT id, job_id, leg, state, json FROM operations WHERE job_id IN (SELECT value FROM json_each(?))',
  ).all(JSON.stringify(jobIds));

  for (const rawOp of opRows) {
    if (!isObj(rawOp)) continue;
    const id = strOrNull(rawOp.id);
    const jobId = strOrNull(rawOp.job_id);
    const leg = typeof rawOp.leg === 'number' && Number.isFinite(rawOp.leg) ? rawOp.leg : null;
    const state = strOrNull(rawOp.state);
    const jsonText = typeof rawOp.json === 'string' ? rawOp.json : null;
    if (!id || !jobId || leg === null || !state || !jsonText) continue;

    const mod = jobToModule.get(jobId);
    if (!mod) continue;

    let parsed: unknown;
    try { parsed = JSON.parse(jsonText); } catch { continue; }
    if (!isObj(parsed)) continue;

    const request = isObj(parsed.request) ? parsed.request : null;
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
      requestedQty,
      filledQty,
      averagePrice,
      sentAt,
      lastCheckedAt,
    });
  }

  return { jobsByModule, opsByModule, truncated };
}
