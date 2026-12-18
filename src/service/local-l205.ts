// Shared local executor SQLite L205 exclusion reader (contract locks + active native_spread_rules).
// Fail-closed on corrupt/malformed rule rows so shared accounts never bypass L205 isolation.

export type LocalL205Venue = 'binance' | 'bitget' | 'gate';

export interface LocalL205Db {
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
  };
}

interface CachedL205Stmts {
  locks: ReturnType<LocalL205Db['prepare']>;
  hasNative: ReturnType<LocalL205Db['prepare']>;
  nativeTableKnownTrue?: boolean;
  rules?: ReturnType<LocalL205Db['prepare']>;
}

interface ParsedRuleMeta {
  symbol: string | null;
  venues: Set<string> | 'all';
}

const l205StmtCache = new WeakMap<LocalL205Db, CachedL205Stmts>();
const L205_RULE_CACHE_MAX = 512;
const l205RuleCache = new Map<string, ParsedRuleMeta>();

function getL205Stmts(db: LocalL205Db): CachedL205Stmts {
  let stmts = l205StmtCache.get(db);
  if (!stmts) {
    stmts = {
      locks: db.prepare('SELECT resource FROM locks'),
      hasNative: db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_spread_rules'"),
    };
    l205StmtCache.set(db, stmts);
  }
  return stmts;
}

function parseRuleMeta(json: string): ParsedRuleMeta {
  const cached = l205RuleCache.get(json);
  if (cached) return cached;
  const parsed = JSON.parse(json) as {
    ticket?: { symbol?: string; longVenue?: string; shortVenue?: string };
    pair?: { symbol?: string; longVenue?: string; shortVenue?: string };
    symbol?: string;
  };
  const source = parsed.ticket ?? parsed.pair;
  const venues: Set<string> | 'all' = source
    ? new Set([source.longVenue, source.shortVenue].filter((v): v is string => typeof v === 'string'))
    : 'all';
  const rawSym = (source?.symbol ?? parsed.symbol ?? '').trim().toUpperCase();
  if (!rawSym && (venues === 'all' || venues.has('binance') || venues.has('bitget') || venues.has('gate'))) {
    throw new Error('native_spread_rules 存在缺少 symbol 的活动规则，按 L205 fail-closed 拒绝放行');
  }
  const normalized = rawSym ? (rawSym.endsWith('USDT') ? rawSym : `${rawSym}USDT`) : null;
  const entry: ParsedRuleMeta = { symbol: normalized, venues };
  if (l205RuleCache.size >= L205_RULE_CACHE_MAX) {
    const oldest = l205RuleCache.keys().next().value;
    if (oldest !== undefined) l205RuleCache.delete(oldest);
  }
  l205RuleCache.set(json, entry);
  return entry;
}

/**
 * Synchronously read local executor SQLite L205 exclusions (contract `locks` + active `native_spread_rules`)
 * for a given venue (`binance`, `bitget`, or `gate`). Fail-closed on corrupt/malformed DB rows.
 */
export function readLocalVenueL205(
  db: LocalL205Db,
  accountKey: string,
  venue: LocalL205Venue,
): Map<string, string> {
  const blocked = new Map<string, string>();
  const prefix = `${accountKey}:`;
  const stmts = getL205Stmts(db);
  const lockRows = stmts.locks.all() as { resource: string }[];
  for (const row of lockRows) {
    if (typeof row.resource !== 'string') continue;
    if (row.resource.startsWith(prefix) || row.resource.startsWith(`${venue}:`)) {
      const idx = row.resource.lastIndexOf(':');
      const raw = (idx >= 0 ? row.resource.slice(idx + 1) : '').trim().toUpperCase();
      if (raw) {
        blocked.set(raw.endsWith('USDT') ? raw : `${raw}USDT`, '执行器合约锁占用（含在途或待人工处理任务）');
      }
    }
  }
  const hasNativeTable = stmts.nativeTableKnownTrue || Boolean(stmts.hasNative.get());
  if (hasNativeTable) {
    stmts.nativeTableKnownTrue = true;
    stmts.rules ??= db.prepare('SELECT json FROM native_spread_rules WHERE ended = 0');
    const ruleRows = stmts.rules.all() as { json: string }[];
    const label = venue === 'binance' ? 'Binance' : venue === 'bitget' ? 'Bitget' : 'Gate';
    for (const row of ruleRows) {
      const meta = parseRuleMeta(row.json);
      if (meta.venues !== 'all' && !meta.venues.has(venue)) continue;
      if (!meta.symbol) {
        throw new Error(`native_spread_rules 存在缺少 symbol 的 ${label} 活动规则，按 L205 fail-closed 拒绝放行`);
      }
      blocked.set(meta.symbol, `原生跨所套利规则占用（同 ${label} 账户 L205 隔离）`);
    }
  }
  return blocked;
}

export function readLocalBinanceL205(db: LocalL205Db, binanceAccountKey: string): Map<string, string> {
  return readLocalVenueL205(db, binanceAccountKey, 'binance');
}
