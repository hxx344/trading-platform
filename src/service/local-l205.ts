// Shared local executor SQLite L205 exclusion reader (contract locks + active native_spread_rules).
// Fail-closed on corrupt/malformed lock or rule rows so shared accounts never bypass L205 isolation.
import { nativeAdlClaims } from '../legs/native-adl-claims.ts';
import { normalizeL205AccountKey, normalizeL205Symbol, normalizeL205Venue } from './l205-arbiter.ts';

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
  pendingHandoffs?: ReturnType<LocalL205Db['prepare']> | false;
}

interface ParsedRuleMeta {
  rawSymbol: string;
  venues: Set<string> | 'all';
  accountKeysByVenue: Map<string, Set<string>>;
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

function parseLocalLock(resource: unknown): { venue: string; accountKey: string; symbol: string } {
  if (typeof resource !== 'string') {
    throw new Error('locks 表存在非字符串合约锁，按 L205 fail-closed 拒绝放行');
  }
  const match = /^([^:]+):([^:]+):([^:]+):(.+)$/.exec(resource.trim());
  if (!match) {
    throw new Error('locks 表存在无法解析的畸形合约锁，按 L205 fail-closed 拒绝放行');
  }
  const rawVenue = match[1]!.trim();
  const rawEnv = match[2]!.trim().toLowerCase();
  const rawAccountId = match[3]!.trim();
  const rawSymbol = match[4]!.trim();
  if (!rawVenue || !rawEnv || !rawAccountId || !rawSymbol) {
    throw new Error('locks 表存在字段缺失的畸形合约锁，按 L205 fail-closed 拒绝放行');
  }
  const venue = normalizeL205Venue(rawVenue);
  const symbol = normalizeL205Symbol(rawSymbol, venue);
  if (!symbol) {
    throw new Error('locks 表存在无法归一化标的的合约锁，按 L205 fail-closed 拒绝放行');
  }
  return {
    venue,
    accountKey: normalizeL205AccountKey(venue, `${venue}:${rawEnv}:${rawAccountId}`),
    symbol,
  };
}

function parseRuleMeta(json: string): ParsedRuleMeta {
  const cached = l205RuleCache.get(json);
  if (cached) return cached;
  const parsed = JSON.parse(json) as {
    ticket?: { symbol?: unknown; longVenue?: unknown; shortVenue?: unknown };
    pair?: { symbol?: unknown; longVenue?: unknown; shortVenue?: unknown };
    principals?: readonly { accountKey?: unknown }[];
    symbol?: unknown;
  };
  const source = parsed.ticket ?? parsed.pair;
  const venues: Set<string> | 'all' = source
    ? new Set([source.longVenue, source.shortVenue].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(normalizeL205Venue))
    : 'all';
  const accountKeysByVenue = new Map<string, Set<string>>();
  if (Array.isArray(parsed.principals)) {
    for (const p of parsed.principals) {
      if (typeof p?.accountKey !== 'string' || !p.accountKey.trim()) continue;
      const head = p.accountKey.split(':')[0]?.trim() ?? '';
      const pVenue = normalizeL205Venue(head);
      if (!pVenue || pVenue === '*') continue;
      const normAcc = normalizeL205AccountKey(pVenue, p.accountKey);
      let bucket = accountKeysByVenue.get(pVenue);
      if (!bucket) {
        bucket = new Set<string>();
        accountKeysByVenue.set(pVenue, bucket);
      }
      bucket.add(normAcc);
    }
  }
  const rawSym = typeof source?.symbol === 'string'
    ? source.symbol.trim().toUpperCase()
    : typeof parsed.symbol === 'string'
      ? parsed.symbol.trim().toUpperCase()
      : '';
  if (!rawSym && (venues === 'all' || venues.has('binance') || venues.has('bitget') || venues.has('gate')
    || accountKeysByVenue.has('binance') || accountKeysByVenue.has('bitget') || accountKeysByVenue.has('gate'))) {
    throw new Error('native_spread_rules 存在缺少 symbol 的活动规则，按 L205 fail-closed 拒绝放行');
  }
  const entry: ParsedRuleMeta = { rawSymbol: rawSym, venues, accountKeysByVenue };
  if (l205RuleCache.size >= L205_RULE_CACHE_MAX) {
    const oldest = l205RuleCache.keys().next().value;
    if (oldest !== undefined) l205RuleCache.delete(oldest);
  }
  l205RuleCache.set(json, entry);
  return entry;
}

/**
 * Synchronously read local executor SQLite L205 exclusions (contract `locks` + active `native_spread_rules`)
 * for a given venue (`binance`, `bitget`, or `gate`) and `accountKey`. Fail-closed on corrupt/malformed DB rows.
 */
export function readLocalVenueL205(
  db: LocalL205Db,
  accountKey: string,
  venue: LocalL205Venue,
): Map<string, string> {
  const blocked = new Map<string, string>();
  const targetKey = normalizeL205AccountKey(venue, accountKey);
  const stmts = getL205Stmts(db);
  const lockRows = stmts.locks.all() as { resource?: unknown }[];
  for (const row of lockRows) {
    const parsed = parseLocalLock(row?.resource);
    if (parsed.venue !== venue) continue;
    if (targetKey !== '*' && parsed.accountKey !== '*' && parsed.accountKey !== targetKey) continue;
    blocked.set(parsed.symbol, '执行器合约锁占用（含在途或待人工处理任务）');
  }
  for (const claim of nativeAdlClaims(db)) {
    if (claim.venue !== venue || (targetKey !== '*' && normalizeL205AccountKey(venue, claim.accountKey) !== targetKey)) continue;
    blocked.set(normalizeL205Symbol(claim.symbol, venue), '原生跨所 ADL 未结清，双腿合约占用');
  }
  if (stmts.pendingHandoffs === undefined) {
    const jobCols = new Set((db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: unknown }>).map(col => String(col.name)));
    const opCols = new Set((db.prepare('PRAGMA table_info(operations)').all() as Array<{ name?: unknown }>).map(col => String(col.name)));
    stmts.pendingHandoffs = jobCols.has('id') && jobCols.has('status') && jobCols.has('json')
      && opCols.has('job_id') && opCols.has('leg') && opCols.has('settled') && opCols.has('json')
      ? db.prepare(`SELECT o.leg AS leg, o.settled AS settled, o.json AS opJson, j.json AS jobJson
          FROM operations o JOIN jobs j ON j.id = o.job_id
          WHERE j.status = 'attention'`)
      : false;
  }
  if (stmts.pendingHandoffs !== false) {
    const rows = stmts.pendingHandoffs.all() as Array<{ leg?: unknown; settled?: unknown; opJson?: unknown; jobJson?: unknown }>;
    for (const row of rows) {
      if (typeof row?.jobJson !== 'string' || typeof row?.opJson !== 'string' || typeof row?.leg !== 'number' || !Number.isSafeInteger(row.leg)) {
        throw new Error('attention 任务记录字段异常，按 L205 fail-closed 拒绝放行');
      }
      const job = JSON.parse(row.jobJson) as {
        market?: unknown;
        acknowledgedAt?: unknown;
        legs?: readonly { index?: unknown; venue?: unknown; accountKey?: unknown; symbol?: unknown }[];
      };
      if (job.market !== 'native' || job.acknowledgedAt == null) continue;
      const op = JSON.parse(row.opJson) as { nativeManualAt?: unknown; nativePositionPending?: unknown };
      if (op.nativeManualAt != null) continue;
      if (Number(row.settled) !== 0 && op.nativePositionPending !== true && op.nativePositionPending !== 1) continue;
      const legs = Array.isArray(job.legs) ? job.legs : null;
      const leg = legs?.find(item => item?.index === row.leg) ?? legs?.[row.leg];
      if (!leg || typeof leg.venue !== 'string' || typeof leg.accountKey !== 'string' || typeof leg.symbol !== 'string') {
        throw new Error('原生跨所人工接管后待核实委托缺少账户或合约归属，按 L205 fail-closed 拒绝放行');
      }
      const legVenue = normalizeL205Venue(leg.venue);
      if (legVenue !== venue) continue;
      const legAccKey = normalizeL205AccountKey(venue, leg.accountKey);
      if (targetKey !== '*' && legAccKey !== '*' && legAccKey !== targetKey) continue;
      const normSym = normalizeL205Symbol(leg.symbol, venue);
      if (!normSym) {
        throw new Error('原生跨所人工接管后待核实委托标的无法解析，按 L205 fail-closed 拒绝放行');
      }
      blocked.set(normSym, '原生跨所人工接管后原委托或持仓仍待核实');
    }
  }
  const hasNativeTable = stmts.nativeTableKnownTrue || Boolean(stmts.hasNative.get());
  if (hasNativeTable) {
    stmts.nativeTableKnownTrue = true;
    stmts.rules ??= db.prepare('SELECT json FROM native_spread_rules WHERE ended = 0');
    const ruleRows = stmts.rules.all() as { json?: unknown }[];
    const label = venue === 'binance' ? 'Binance' : venue === 'bitget' ? 'Bitget' : 'Gate';
    for (const row of ruleRows) {
      if (typeof row?.json !== 'string') {
        throw new Error(`native_spread_rules 含非字符串记录，按 L205 fail-closed 拒绝放行`);
      }
      const meta = parseRuleMeta(row.json);
      const venuePrincipals = meta.accountKeysByVenue.get(venue);
      if (meta.venues !== 'all' && !meta.venues.has(venue) && !venuePrincipals) continue;
      if (!meta.rawSymbol) {
        throw new Error(`native_spread_rules 存在缺少 symbol 的 ${label} 活动规则，按 L205 fail-closed 拒绝放行`);
      }
      if (venuePrincipals && venuePrincipals.size > 0 && targetKey !== '*' && !venuePrincipals.has('*') && !venuePrincipals.has(targetKey)) {
        continue;
      }
      const normalized = normalizeL205Symbol(meta.rawSymbol, venue);
      if (!normalized) {
        throw new Error(`native_spread_rules 存在无法解析 symbol 的 ${label} 活动规则，按 L205 fail-closed 拒绝放行`);
      }
      blocked.set(normalized, `原生跨所套利规则占用（同 ${label} 账户 L205 隔离）`);
    }
  }
  return blocked;
}

export function readLocalBinanceL205(db: LocalL205Db, binanceAccountKey: string): Map<string, string> {
  return readLocalVenueL205(db, binanceAccountKey, 'binance');
}
