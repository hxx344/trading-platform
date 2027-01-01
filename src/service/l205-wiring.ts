// 平台级 L205 仲裁器 7 域装配层（docs/l205-arbiter.md）。
// 将 oil/hynix/goldoil、native-spread、apyx、exdiv-arb、crossex、options、fundingbook
// 统一接入 L205Arbiter，保持 main.ts 极简接线并 100% 保留原有细粒度 L205 语义与错误码兼容。
import { nativeAdlClaims } from '../legs/native-adl-claims.ts';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { APYX_HEDGE_SYMBOL } from '../apyx/contracts.ts';
import type { ApyxL205QuotaCheckInput, ApyxL205QuotaCheckResult } from '../apyx/l205-coordinator.ts';
import { accountKey, ContractError, HYNIX_SYMBOLS, MARKET_SYMBOLS, OIL_SYMBOLS, VENUES, type AccountBinding, type Action, type Venue } from '../contracts.ts';
import type { CrossExL205CheckInput, CrossExService } from '../crossex/service.ts';
import type { ExDivL205QuotaCheck } from '../exdiv-arb/executor.ts';
import type { FundingBookL205OrderCheck } from '../fundingbook/engine.ts';
import { lockResources } from '../legs/acceptance.ts';
import { jobNotional, type ExternalConflictCheck, type Job } from '../legs/executor.ts';
import { legacyPairRecords } from '../legs/legacy-pair-records.ts';
import type { OptionsL205OrderCheck } from '../options/engine.ts';
import type { ApyxManager } from './apyx.ts';
import type { ExDivArbManager } from './exdiv-arb.ts';
import type { FundingBookManager } from './fundingbook.ts';
import {
  createL205Arbiter,
  L205Arbiter,
  normalizeL205AccountKey,
  normalizeL205Symbol,
  normalizeL205Venue,
  type L205AffectedAccount,
  type L205ArbiterOptions,
  type L205Claim,
  type L205ExecutorQuota,
  type L205ModuleKey,
  type L205ProviderReading,
} from './l205-arbiter.ts';
import type { OpenGate } from './loss-breaker.ts';
import type { OilRulesRuntime, OilRuntime } from './oil.ts';
import type { OptionsSupervisor } from './options.ts';

export type L205ExDivSource = Pick<
  ExDivArbManager,
  'degradedReason' | 'usesOilBinance' | 'busySymbols'
> & Partial<Pick<ExDivArbManager, 'engineUsesOilBinance' | 'bitgetKoruDegradedReason' | 'bitgetKoruL205Claims' | 'usesOilOkx'>>;

export interface L205WiringSources {
  readonly executorDb: () => DatabaseSync | undefined;
  readonly oil: () => OilRuntime | undefined;
  readonly configuredOilAccounts?: () => readonly AccountBinding[] | undefined;
  readonly oilRules: () => OilRulesRuntime | undefined;
  readonly oilBinanceBinding: () => AccountBinding | undefined;
  readonly platformOkxAccountKey?: () => string | null | undefined;
  readonly platformBitgetAccountKey?: () => string | undefined;
  readonly platformGateAccountKey?: () => string | undefined;
  readonly apyx: () => ApyxManager | undefined;
  readonly exdivArb: () => L205ExDivSource | undefined;
  readonly crossEx: () => CrossExService | undefined;
  readonly options: () => OptionsSupervisor | undefined;
  readonly fundingbook: () => FundingBookManager | undefined;
  /** 可选映射：将 fundingbook 账户名映射至真实交易所 accountKey（未映射时保留 <venue>:mainnet:<id>）。 */
  readonly resolveFundingBookAccountKey?: (accountId: string, venue: string) => string | undefined;
}

export interface L205Wiring {
  readonly arbiter: L205Arbiter;
  readonly httpViews: {
    snapshot(): unknown;
    updateQuota(body: unknown): unknown;
  };
  readonly checkExternalNativeConflict: (symbol: string, venues: readonly Venue[], action?: Action) => void;
  readonly checkExternalExecutorConflict: (request: ExternalConflictCheck) => (() => void) | void;
  readonly apyxPlatformConflictCheck: (accKey: string, symbol: string) => string | null;
  readonly apyxPlatformQuotaCheck: (input: ApyxL205QuotaCheckInput) => ApyxL205QuotaCheckResult;
  readonly apyxPeerBusySymbols: () => ReadonlySet<string>;
  readonly exdivExternalOilConflicts: (symbols: readonly string[], action?: 'open' | 'close') => string[];
  readonly exdivQuotaCheck: (input: ExDivL205QuotaCheck) => (() => void) | void;
  readonly exdivBitgetKoruConflictCheck: (params: {
    venue: 'bitget' | 'binance' | 'okx';
    uid: string;
    symbols: string[];
    environment?: string;
  }) => { blocked: boolean; reason?: string };
  readonly exdivBitgetKoruQuotaCheck: (params: {
    venue: 'bitget' | 'binance' | 'okx';
    uid: string;
    symbol: string;
    notionalUsd: string;
    environment?: string;
    purpose?: 'new-risk' | 'hedge';
  }) => { blocked: boolean; reason?: string };
  readonly exdivBitgetKoruReserveQuota: (params: {
    venue: 'bitget' | 'binance' | 'okx';
    uid: string;
    symbol: string;
    notionalUsd: string;
    key: string;
    environment?: string;
    purpose?: 'new-risk' | 'hedge';
  }) => { blocked: boolean; reason?: string };
  readonly exdivBitgetKoruReserveQuotaGroup: (params: {
    key: string;
    purpose?: 'new-risk' | 'hedge';
    moduleNotionalUsd: string;
    legs: { venue: 'bitget' | 'binance' | 'okx'; uid: string; symbol: string; notionalUsd: string; environment?: string }[];
  }) => { blocked: boolean; reason?: string };
  readonly exdivBitgetKoruRenewQuota: (params: { key: string }) => boolean;
  readonly exdivBitgetKoruReleaseQuota: (params: { key: string }) => void;
  readonly crossExCheck: (input: CrossExL205CheckInput) => (() => void) | void;
  readonly optionsCheck: (input: OptionsL205OrderCheck) => (() => void) | void;
  readonly fundingBookCheck: (orders: readonly FundingBookL205OrderCheck[]) => (() => void) | void;
  close(): void;
}

interface LockJobRow {
  resource: string;
  jobJson: string | null;
}

interface ParsedLockResource {
  venue: string;
  accountKey: string;
  symbol: string;
}

/**
 * 严格按前 3 个冒号拆分合约锁 `${venue}:${environment}:${accountId}:${symbol}`，
 * 完整保留含冒号的 HIP-3 标的（如 `hl-xyz:mainnet:0x...:XYZ:NVDA`）。
 */
function parseLockResource(resource: string): ParsedLockResource | null {
  const match = /^([^:]+):([^:]+):([^:]+):(.+)$/.exec(resource.trim());
  if (!match) return null;
  const rawVenue = match[1]!.trim();
  const rawEnv = match[2]!.trim().toLowerCase();
  const rawAccountId = match[3]!.trim();
  const rawSymbol = match[4]!.trim();
  if (!rawVenue || !rawEnv || !rawAccountId || !rawSymbol) return null;
  const venue = normalizeL205Venue(rawVenue);
  const symbol = normalizeL205Symbol(rawSymbol, venue);
  if (!symbol) return null;
  return {
    venue,
    accountKey: normalizeL205AccountKey(venue, `${rawVenue}:${rawEnv}:${rawAccountId}`),
    symbol,
  };
}

function parseJobMarket(jobJson: string | null): 'oil' | 'hynix' | 'goldoil' | 'native' | null {
  if (!jobJson) return null;
  const parsed = JSON.parse(jobJson) as { market?: unknown };
  if (parsed.market === 'oil' || parsed.market === 'hynix' || parsed.market === 'goldoil' || parsed.market === 'native') {
    return parsed.market;
  }
  return null;
}

function readPendingNativeHandoffs(db: DatabaseSync): { venue: string; accountKey: string; symbol: string }[] {
  if (!hasTable(db, 'jobs') || !hasTable(db, 'operations')) return [];
  const cache = stmtCacheFor(db);
  if (cache.pendingNativeHandoffs === undefined) {
    const jobCols = new Set((db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name?: unknown }>).map(col => String(col.name)));
    const opCols = new Set((db.prepare('PRAGMA table_info(operations)').all() as Array<{ name?: unknown }>).map(col => String(col.name)));
    cache.pendingNativeHandoffs = jobCols.has('id') && jobCols.has('status') && jobCols.has('json')
      && opCols.has('job_id') && opCols.has('leg') && opCols.has('settled') && opCols.has('json')
      ? db.prepare(`SELECT o.leg AS leg, o.settled AS settled, o.json AS opJson, j.json AS jobJson
          FROM operations o JOIN jobs j ON j.id = o.job_id
          WHERE j.status = 'attention'`)
      : false;
  }
  if (cache.pendingNativeHandoffs === false) return [];
  const rows = cache.pendingNativeHandoffs.all() as Array<{ leg?: unknown; settled?: unknown; opJson?: unknown; jobJson?: unknown }>;
  const out: { venue: string; accountKey: string; symbol: string }[] = [];
  for (const row of rows) {
    if (typeof row.jobJson !== 'string' || typeof row.opJson !== 'string' || typeof row.leg !== 'number' || !Number.isSafeInteger(row.leg)) {
      throw new Error('原生跨所 attention 任务记录字段异常（L205 fail-closed）');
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
      throw new Error('原生跨所人工接管后待核实委托缺少账户或合约归属（L205 fail-closed）');
    }
    const venue = normalizeL205Venue(leg.venue);
    const accountKeyVal = normalizeL205AccountKey(venue, leg.accountKey);
    const symbol = normalizeL205Symbol(leg.symbol, venue);
    if (!venue || !accountKeyVal || !symbol) {
      throw new Error('原生跨所人工接管后待核实委托归属无法归一化（L205 fail-closed）');
    }
    out.push({ venue, accountKey: accountKeyVal, symbol });
  }
  return out;
}

interface DbStmtCache {
  knownTables: Set<string>;
  hasTable: StatementSync;
  locksWithJobs?: StatementSync;
  locksOnly?: StatementSync;
  activeJobs?: StatementSync;
  accounts?: StatementSync;
  nativeRules?: StatementSync;
  pendingNativeHandoffs?: StatementSync | false;
}

const dbStmtCaches = new WeakMap<DatabaseSync, DbStmtCache>();

function stmtCacheFor(db: DatabaseSync): DbStmtCache {
  let cache = dbStmtCaches.get(db);
  if (!cache) {
    cache = {
      knownTables: new Set<string>(),
      hasTable: db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name=?"),
    };
    dbStmtCaches.set(db, cache);
  }
  return cache;
}

function hasTable(db: DatabaseSync, tableName: string): boolean {
  const cache = stmtCacheFor(db);
  if (cache.knownTables.has(tableName)) return true;
  const row = cache.hasTable.get(tableName) as { ok?: number } | undefined;
  if (row?.ok) {
    cache.knownTables.add(tableName);
    return true;
  }
  return false;
}

function readLockRows(db: DatabaseSync): LockJobRow[] {
  if (!hasTable(db, 'locks')) return [];
  const cache = stmtCacheFor(db);
  const withJobs = hasTable(db, 'jobs');
  let stmt: StatementSync;
  if (withJobs) {
    cache.locksWithJobs ??= db.prepare('SELECT l.resource AS resource, j.json AS jobJson FROM locks l LEFT JOIN jobs j ON j.id = l.job_id');
    stmt = cache.locksWithJobs;
  } else {
    cache.locksOnly ??= db.prepare('SELECT resource AS resource, NULL AS jobJson FROM locks');
    stmt = cache.locksOnly;
  }
  const rows = stmt.all() as Record<string, unknown>[];
  return rows.map(row => ({
    resource: typeof row.resource === 'string' ? row.resource : '',
    jobJson: typeof row.jobJson === 'string' ? row.jobJson : null,
  }));
}

// 只缓存语句。四腿确认的第二次检查必须读到同一事务刚写入的第一组。
function readExecutorQuotas(db: DatabaseSync | undefined): L205ExecutorQuota[] {
  const unavailable = () => new ContractError(503, 'l205_store_unavailable', 'L205 无法核实执行器在途开仓额度，暂停新增风险');
  if (!db) throw unavailable();
  try {
    const cache = stmtCacheFor(db);
    cache.activeJobs ??= db.prepare(`
      SELECT active.id, j.json,
        (SELECT json_group_array(resource) FROM locks WHERE job_id = active.id) AS resources
      FROM (
        SELECT id FROM jobs WHERE final = 0
        UNION SELECT job_id FROM locks
      ) AS active LEFT JOIN jobs j ON j.id = active.id
    `);
    const quotas: L205ExecutorQuota[] = [];
    for (const row of cache.activeJobs.all()) {
      if (typeof row.json !== 'string') throw unavailable();
      const job = JSON.parse(row.json) as Job;
      if (job.id !== row.id) throw unavailable();
      if (job.action === 'close') continue;
      if (job.action !== 'open' || !Array.isArray(job.legs) || job.legs.length !== (job.rebalance ? 1 : 2)) throw unavailable();
      const market = legacyPairRecords.marketOfJob(job);
      if (job.market !== undefined && job.market !== market) throw unavailable();
      const locked = JSON.parse(String(row.resources)) as string[];
      const expected = lockResources(job);
      if (new Set(expected).size !== expected.length || (locked.length && (locked.length !== expected.length
        || expected.some(key => !locked.includes(key))))) throw unavailable();
      const accounts = new Set<string>();
      let notionalUsd = 0;
      for (const leg of job.legs) {
        const amount = Number(jobNotional([leg]));
        if (!Number.isFinite(amount) || amount <= 0) throw unavailable();
        notionalUsd = Math.max(notionalUsd, amount);
        if (!VENUES.includes(leg.venue) || !leg.symbol || (market !== 'native' && !MARKET_SYMBOLS[market].includes(leg.symbol))
          || !leg.accountId || !(['mainnet', 'simulated'] as const).some(environment =>
            leg.accountKey === accountKey({ venue: leg.venue, environment, accountId: leg.accountId }))) throw unavailable();
        const key = normalizeL205AccountKey(leg.venue, leg.accountKey);
        if (key === '*') throw unavailable();
        accounts.add(key);
      }
      quotas.push({ module: market === 'native' ? 'native-spread' : market, notionalUsd, accounts });
    }
    return quotas;
  } catch {
    // SQLite / JSON / 十进制解析错误可能含任务原文，禁止透传到风险快照。
    throw unavailable();
  }
}

function readAccountKeys(db: DatabaseSync): Map<string, string> {
  const map = new Map<string, string>();
  if (!hasTable(db, 'accounts')) return map;
  const cache = stmtCacheFor(db);
  cache.accounts ??= db.prepare("SELECT venue, account_key FROM accounts ORDER BY CASE WHEN environment = 'mainnet' THEN 0 ELSE 1 END");
  const rows = cache.accounts.all() as Record<string, unknown>[];
  for (const row of rows) {
    if (typeof row.venue === 'string' && typeof row.account_key === 'string') {
      const venue = normalizeL205Venue(row.venue);
      if (!map.has(venue)) map.set(venue, row.account_key);
    }
  }
  return map;
}

interface ParsedNativeRule {
  symbol: string;
  venues: readonly string[] | 'all';
  accountKeysByVenue: ReadonlyMap<string, ReadonlySet<string>>;
  principalAccounts: readonly L205AffectedAccount[];
}

function parseNativeRuleRow(json: string): ParsedNativeRule {
  const parsed = JSON.parse(json) as {
    ticket?: { symbol?: unknown; longVenue?: unknown; shortVenue?: unknown };
    pair?: { symbol?: unknown; longVenue?: unknown; shortVenue?: unknown };
    principals?: readonly { accountKey?: unknown }[];
    symbol?: unknown;
  };
  const source = parsed.ticket ?? parsed.pair;
  const venues: readonly string[] | 'all' = source
    ? [source.longVenue, source.shortVenue].filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(normalizeL205Venue)
    : 'all';
  const accountKeysByVenue = new Map<string, Set<string>>();
  const principalAccounts: L205AffectedAccount[] = [];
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
      if (!bucket.has(normAcc)) {
        bucket.add(normAcc);
        principalAccounts.push({ venue: pVenue, accountKey: normAcc });
      }
    }
  }
  const rawSym = typeof source?.symbol === 'string'
    ? source.symbol.trim().toUpperCase()
    : typeof parsed.symbol === 'string'
      ? parsed.symbol.trim().toUpperCase()
      : '';
  if (!rawSym) {
    throw new Error('native_spread_rules 存在缺少 symbol 的活动规则（L205 fail-closed）');
  }
  return { symbol: normalizeL205Symbol(rawSym), venues, accountKeysByVenue, principalAccounts };
}

interface OilRulesViewShape {
  available?: boolean;
  error?: string;
  rules?: readonly {
    id?: string;
    problem?: string | null;
    config?: { market?: string; venue?: string };
    live?: { enabled?: boolean; phase?: string; held?: unknown; pending?: unknown; job?: unknown } | null;
  }[];
}

export function wireL205Arbiter(
  sources: L205WiringSources,
  { openGate, ...options }: L205ArbiterOptions & { openGate?: OpenGate } = {},
): L205Wiring {
  const arbiter = createL205Arbiter({ ...options, readExecutorQuotas: () => {
    const entries = readExecutorQuotas(sources.executorDb());
    for (const q of sources.crossEx()?.pendingQuotas?.() ?? []) {
      if (!Number.isFinite(q.notionalUsd) || q.notionalUsd <= 0) throw new Error('CrossEx 未决批次额度无效');
      entries.push({ module: 'crossex', notionalUsd: q.notionalUsd, reservationId: q.reservationId,
        accounts: new Set(['gate', 'gate-crossex'].map(v => normalizeL205AccountKey(v, q.uid))) });
    }
    return entries;
  } });
  const bitgetKoruQuotaReservations = new Map<string, string>();
  const bitgetKoruAccountKey = (venue: string, uid: string, environment?: string): string => {
    const trimmed = uid.trim();
    if (!trimmed || trimmed === '*') return '*';
    if (trimmed.includes(':')) return normalizeL205AccountKey(venue, trimmed);
    const env = environment?.trim().toLowerCase() || 'mainnet';
    return normalizeL205AccountKey(venue, `${venue}:${env}:${trimmed}`);
  };

  const allOilAccounts = (): readonly AccountBinding[] =>
    sources.oil()?.config.accounts ?? sources.configuredOilAccounts?.() ?? [];

  const oilAccountKeyForVenue = (venue: string): string => {
    const normVenue = normalizeL205Venue(venue);
    const oilBinding = allOilAccounts().find(a => normalizeL205Venue(a.venue) === normVenue);
    if (oilBinding) return accountKey(oilBinding);
    if (normVenue === 'binance') {
      const bn = sources.oilBinanceBinding();
      if (bn) return accountKey(bn);
    }
    const db = sources.executorDb();
    if (db) {
      const mapped = readAccountKeys(db).get(normVenue);
      if (mapped) return mapped;
    }
    return '*';
  };

  const resolveVenueAccountKey = (venue: string): string => {
    const normVenue = normalizeL205Venue(venue);
    const db = sources.executorDb();
    if (db) {
      const mapped = readAccountKeys(db).get(normVenue);
      if (mapped) return mapped;
    }
    const oilAcc = oilAccountKeyForVenue(normVenue);
    if (oilAcc !== '*') return oilAcc;
    if (normVenue === 'okx') {
      const platOkx = sources.platformOkxAccountKey?.();
      if (platOkx) return normalizeL205AccountKey('okx', platOkx);
    }
    if (normVenue === 'bitget') {
      const platBg = sources.platformBitgetAccountKey?.();
      if (platBg) return platBg;
    }
    if (normVenue === 'gate') {
      const platGate = sources.platformGateAccountKey?.();
      if (platGate) return platGate;
    }
    return '*';
  };

  const resolveFundingAccountKey = (accountId: string, venue: string): string => {
    const custom = sources.resolveFundingBookAccountKey?.(accountId, venue);
    if (custom) return normalizeL205AccountKey(venue, custom);
    return normalizeL205AccountKey(venue, accountId);
  };

  // 1. oil / hynix / goldoil 执行域提供方
  arbiter.registerProvider({
    module: 'oil',
    coversModules: ['oil', 'hynix', 'goldoil'],
    scopedAccounts(): L205AffectedAccount[] {
      const out: L205AffectedAccount[] = [];
      for (const acc of allOilAccounts()) {
        out.push({ venue: acc.venue, accountKey: accountKey(acc) });
      }
      const oilBin = sources.oilBinanceBinding();
      if (oilBin && !out.some(a => a.venue === 'binance')) {
        out.push({ venue: 'binance', accountKey: accountKey(oilBin) });
      }
      return out;
    },
    read(): L205ProviderReading {
      const claims: L205Claim[] = [];
      let malformedLockReason: string | null = null;
      const db = sources.executorDb();
      if (db) {
        for (const row of readLockRows(db)) {
          const market = parseJobMarket(row.jobJson);
          if (market === 'native') continue;
          const subModule: L205ModuleKey = market ?? 'oil';
          const parsed = parseLockResource(row.resource);
          if (!parsed) {
            malformedLockReason = '执行器 locks 表存在无法解析的畸形合约锁（L205 fail-closed）';
            claims.push({
              module: subModule,
              venue: '*',
              accountKey: '*',
              symbol: '*',
              kind: 'degraded',
              reason: malformedLockReason,
            });
            continue;
          }
          claims.push({
            module: subModule,
            venue: parsed.venue,
            accountKey: parsed.accountKey,
            symbol: parsed.symbol,
            kind: 'lock',
            reason: '执行器合约锁占用（含原油/海力士/金油在途或待人工处理任务）',
          });
        }
      }
      const oilRules = sources.oilRules();
      if (oilRules) {
        let view = (oilRules.overviewView ? oilRules.overviewView() : oilRules.view()) as OilRulesViewShape;
        if (view.available === false) {
          const affected: L205AffectedAccount[] = (sources.oil()?.config.accounts ?? []).map(acc => ({
            venue: acc.venue,
            accountKey: accountKey(acc),
          }));
          return {
            status: 'degraded',
            error: malformedLockReason ?? view.error ?? '原油/海力士自动规则库不可用（L205 fail-closed）',
            affectedAccounts: malformedLockReason ? [] : affected,
            claims,
          };
        }
        const isLiveActive = (live: NonNullable<OilRulesViewShape['rules']>[number]['live']): boolean =>
          Boolean(live && (live.enabled || live.held || live.pending || live.job || live.phase === 'review'));
        // If overviewView() omits `problem`, fall back to view() only when an active live rule exists
        // so corrupted oil-rules configs (whose placeholderConfig defaults to binance/oil) still trigger wildcard protection.
        if (
          oilRules.overviewView
          && typeof oilRules.view === 'function'
          && (view.rules ?? []).some(rule => isLiveActive(rule.live) && !Object.hasOwn(rule, 'problem'))
        ) {
          const fullView = oilRules.view() as OilRulesViewShape;
          if (fullView.available === false) {
            const affected: L205AffectedAccount[] = (sources.oil()?.config.accounts ?? []).map(acc => ({
              venue: acc.venue,
              accountKey: accountKey(acc),
            }));
            return {
              status: 'degraded',
              error: malformedLockReason ?? fullView.error ?? '原油/海力士自动规则库不可用（L205 fail-closed）',
              affectedAccounts: malformedLockReason ? [] : affected,
              claims,
            };
          }
          view = fullView;
        }
        for (const rule of view.rules ?? []) {
          if (!isLiveActive(rule.live)) continue;
          if (typeof rule.problem === 'string' && rule.problem.trim().length > 0) {
            claims.push({
              module: 'oil',
              venue: '*',
              accountKey: '*',
              symbol: '*',
              kind: 'rule',
              reason: `原油/海力士实盘自动规则参数损坏（${rule.problem.trim()}），按通配符保护防止跨模块冲突（L205 fail-closed）`,
            });
            continue;
          }
          const venue = rule.config?.venue ? normalizeL205Venue(rule.config.venue) : '*';
          const accKey = venue === '*' ? '*' : oilAccountKeyForVenue(venue);
          const subModule: L205ModuleKey = rule.config?.market === 'hynix' ? 'hynix' : 'oil';
          const symbols = subModule === 'hynix' ? HYNIX_SYMBOLS : OIL_SYMBOLS;
          for (const sym of symbols) {
            claims.push({
              module: subModule,
              venue,
              accountKey: accKey,
              symbol: sym,
              kind: 'rule',
              reason: `${subModule === 'hynix' ? '海力士' : '原油'}实盘自动规则启用或持有未结仓位/待核对任务（L205 隔离）`,
            });
          }
        }
      }
      if (malformedLockReason) {
        return { status: 'degraded', error: malformedLockReason, claims };
      }
      return { status: 'ok', claims };
    },
  });

  // 2. native-spread 执行域提供方
  arbiter.registerProvider({
    module: 'native-spread',
    scopedAccounts(): L205AffectedAccount[] {
      const db = sources.executorDb();
      if (!db) return [];
      const out: L205AffectedAccount[] = [];
      const seen = new Set<string>();
      const push = (venue: string, accKey: string): void => {
        const k = `${venue}|${accKey}`;
        if (seen.has(k)) return;
        seen.add(k);
        out.push({ venue, accountKey: accKey });
      };
      for (const [venue, accKey] of readAccountKeys(db)) {
        push(venue, accKey);
      }
      try {
        for (const claim of nativeAdlClaims(db)) push(claim.venue, claim.accountKey);
      } catch { /* read() 统一报告损坏的 ADL 记录 */ }
      try {
        for (const claim of readPendingNativeHandoffs(db)) push(claim.venue, claim.accountKey);
      } catch { /* read() 统一按 fail-closed 上报损坏记录 */ }
      if (hasTable(db, 'native_spread_rules')) {
        try {
          const cache = stmtCacheFor(db);
          cache.nativeRules ??= db.prepare('SELECT json FROM native_spread_rules WHERE ended = 0');
          for (const row of cache.nativeRules.all() as Record<string, unknown>[]) {
            if (typeof row.json !== 'string') continue;
            const parsed = parseNativeRuleRow(row.json);
            for (const acc of parsed.principalAccounts) push(acc.venue, acc.accountKey);
          }
        } catch {
          // read() 阶段将按 fail-closed 上报损坏记录
        }
      }
      return out;
    },
    read(): L205ProviderReading {
      const claims: L205Claim[] = [];
      let malformedLockReason: string | null = null;
      const db = sources.executorDb();
      if (!db) return { status: 'ok', claims };
      const accountsByVenue = readAccountKeys(db);
      for (const row of readLockRows(db)) {
        const market = parseJobMarket(row.jobJson);
        if (market !== 'native') continue;
        const parsed = parseLockResource(row.resource);
        if (!parsed) {
          malformedLockReason = '原生跨所 locks 表存在无法解析的畸形合约锁（L205 fail-closed）';
          claims.push({
            venue: '*',
            accountKey: '*',
            symbol: '*',
            kind: 'degraded',
            reason: malformedLockReason,
          });
          continue;
        }
        claims.push({
          venue: parsed.venue,
          accountKey: parsed.accountKey,
          symbol: parsed.symbol,
          kind: 'lock',
          reason: '原生跨所执行任务合约锁占用（L205 隔离）',
        });
      }
      for (const claim of nativeAdlClaims(db)) {
        claims.push({ ...claim, symbol: normalizeL205Symbol(claim.symbol, claim.venue), kind: 'lock',
          reason: '原生跨所 ADL 未结清，双腿合约占用（L205 隔离）' });
      }
      for (const claim of readPendingNativeHandoffs(db)) {
        claims.push({
          venue: claim.venue,
          accountKey: claim.accountKey,
          symbol: claim.symbol,
          kind: 'lock',
          reason: '原生跨所人工接管后原委托或持仓仍待核实（L205 隔离）',
        });
      }
      if (hasTable(db, 'native_spread_rules')) {
        const cache = stmtCacheFor(db);
        cache.nativeRules ??= db.prepare('SELECT json FROM native_spread_rules WHERE ended = 0');
        const rows = cache.nativeRules.all() as Record<string, unknown>[];
        for (const row of rows) {
          if (typeof row.json !== 'string') {
            throw new Error('native_spread_rules 含非字符串记录（L205 fail-closed）');
          }
          const rule = parseNativeRuleRow(row.json);
          const venues = rule.venues === 'all'
            ? ['*']
            : [...new Set([...rule.venues, ...rule.accountKeysByVenue.keys()])];
          for (const venue of venues) {
            const principalKeys = venue === '*' ? undefined : rule.accountKeysByVenue.get(venue);
            const accKeys = venue === '*'
              ? ['*']
              : (principalKeys && principalKeys.size > 0
                  ? [...principalKeys]
                  : [accountsByVenue.get(venue) ?? oilAccountKeyForVenue(venue)]);
            for (const accKey of accKeys) {
              claims.push({
                venue,
                accountKey: accKey,
                symbol: rule.symbol,
                kind: 'rule',
                reason: `原生跨所套利活动规则占用（同 ${venue} 账户 L205 隔离）`,
              });
            }
          }
        }
      }
      if (malformedLockReason) {
        return { status: 'degraded', error: malformedLockReason, claims };
      }
      return { status: 'ok', claims };
    },
  });

  // 3. apyx（STRC / Morpho）执行域提供方
  arbiter.registerProvider({
    module: 'apyx',
    scopedAccounts(): L205AffectedAccount[] {
      const apyx = sources.apyx();
      if (!apyx) return [];
      const oilBin = sources.oilBinanceBinding();
      try {
        const keys = apyx.l205Status().accountKeys;
        if (keys.length > 0) return keys.map(k => ({ venue: 'binance', accountKey: k }));
      } catch { /* fallback to oilBinanceBinding */ }
      return oilBin ? [{ venue: 'binance', accountKey: accountKey(oilBin) }] : [];
    },
    read(): L205ProviderReading {
      const apyx = sources.apyx();
      if (!apyx) return { status: 'ok', claims: [] };
      const status = apyx.l205Status();
      const oilBin = sources.oilBinanceBinding();
      const boundKeys = status.accountKeys.length > 0
        ? status.accountKeys
        : (oilBin ? [accountKey(oilBin)] : []);
      const claims: L205Claim[] = [];
      for (const sym of status.busySymbols) {
        if (boundKeys.length === 0) {
          claims.push({
            venue: 'binance',
            accountKey: '*',
            symbol: sym,
            kind: 'position',
            reason: `${normalizeL205Symbol(sym, 'binance')} 正在「Apyx 脱锚执行」中使用 Binance 账户对冲或挂单（L205 隔离）`,
          });
        } else {
          for (const accKey of boundKeys) {
            claims.push({
              venue: 'binance',
              accountKey: accKey,
              symbol: sym,
              kind: 'position',
              reason: `${normalizeL205Symbol(sym, 'binance')} 正在「Apyx 脱锚执行」中使用同一 Binance 账户对冲或挂单（L205 隔离）`,
            });
          }
        }
      }
      if (status.degradedReason) {
        const affected: L205AffectedAccount[] = boundKeys.length > 0
          ? boundKeys.map(k => ({ venue: 'binance', accountKey: k }))
          : [{ venue: 'binance', accountKey: '*' }];
        return {
          status: 'degraded',
          error: status.degradedReason,
          affectedAccounts: affected,
          claims,
        };
      }
      return { status: 'ok', claims };
    },
  });

  // 5. exdiv-arb 执行域提供方（含 Binance/HL 与 Bitget 50× 四腿 + 海力士护盾）
  arbiter.registerProvider({
    module: 'exdiv-arb',
    scopedAccounts(): L205AffectedAccount[] {
      const exdiv = sources.exdivArb();
      if (!exdiv) return [];
      const out: L205AffectedAccount[] = [];
      const seen = new Set<string>();
      const pushUnique = (venue: string, accKey: string): void => {
        const dedup = `${venue}|${accKey}`;
        if (seen.has(dedup)) return;
        seen.add(dedup);
        out.push({ venue, accountKey: accKey });
      };
      const oilBin = sources.oilBinanceBinding();
      if (exdiv.usesOilBinance() && oilBin) {
        pushUnique('binance', accountKey(oilBin));
      }
      if (exdiv.bitgetKoruDegradedReason) {
        pushUnique('bitget', '*');
        pushUnique('binance', '*');
        pushUnique('okx', '*');
      } else {
        for (const claim of exdiv.bitgetKoruL205Claims?.() ?? []) {
          const uid = claim.uid.trim();
          if (!uid) continue;
          pushUnique(claim.venue, bitgetKoruAccountKey(claim.venue, uid, claim.environment ?? 'mainnet'));
        }
      }
      return out;
    },
    read(): L205ProviderReading {
      const exdiv = sources.exdivArb();
      if (!exdiv) return { status: 'ok', claims: [] };
      const oilBin = sources.oilBinanceBinding();
      const oilBinKey = oilBin ? accountKey(oilBin) : '*';
      const mainUsesOilBinance = exdiv.engineUsesOilBinance ? exdiv.engineUsesOilBinance() : exdiv.usesOilBinance();
      const claims: L205Claim[] = [];
      const degradedErrors: string[] = [];
      const affectedAccounts: L205AffectedAccount[] = [];
      const subStatuses: NonNullable<L205ProviderReading['subStatuses']>[number][] = [];
      const seenAffected = new Set<string>();
      const pushAffected = (venue: string, accKey: string): void => {
        const dedup = `${venue}|${accKey}`;
        if (seenAffected.has(dedup)) return;
        seenAffected.add(dedup);
        affectedAccounts.push({ venue, accountKey: accKey });
      };

      if (exdiv.degradedReason !== null) {
        const mainErr = `除息套利状态库不可用（fail-closed）：${exdiv.degradedReason}`;
        degradedErrors.push(mainErr);
        const mainAffected: L205AffectedAccount[] = mainUsesOilBinance
          ? [{ venue: 'binance', accountKey: oilBinKey }]
          : [{ venue: 'hl-xyz', accountKey: '*' }];
        for (const item of mainAffected) pushAffected(item.venue, item.accountKey);
        subStatuses.push({
          subOwner: 'exdiv-arb',
          status: 'degraded',
          error: mainErr,
          affectedAccounts: mainAffected,
        });
      } else {
        subStatuses.push({ subOwner: 'exdiv-arb', status: 'ok', affectedAccounts: [] });
        if (mainUsesOilBinance) {
          for (const sym of exdiv.busySymbols()) {
            claims.push({
              subOwner: 'exdiv-arb',
              venue: 'binance',
              accountKey: oilBinKey,
              symbol: sym,
              kind: 'position',
              reason: `${normalizeL205Symbol(sym, 'binance')} 正在「除息套利」中使用同一 Binance 账户持仓或待核对异常（L205 隔离）`,
            });
          }
        }
      }

      if (exdiv.bitgetKoruDegradedReason) {
        const bkErr = `除息套利 Bitget 50× 四腿状态库不可用（fail-closed）：${exdiv.bitgetKoruDegradedReason}`;
        degradedErrors.push(bkErr);
        // 状态库不可读时无法确认原配置来源，按 bitget/binance/okx 通配保护共享账户且不波及其他场所
        const bkAffected: L205AffectedAccount[] = [
          { venue: 'bitget', accountKey: '*' },
          { venue: 'binance', accountKey: '*' },
          { venue: 'okx', accountKey: '*' },
        ];
        for (const item of bkAffected) pushAffected(item.venue, item.accountKey);
        subStatuses.push({
          subOwner: 'exdiv-bitget-koru',
          status: 'degraded',
          error: bkErr,
          affectedAccounts: bkAffected,
        });
      } else {
        subStatuses.push({ subOwner: 'exdiv-bitget-koru', status: 'ok', affectedAccounts: [] });
      }
      const seenClaimKeys = new Set<string>();
      for (const claim of exdiv.bitgetKoruL205Claims?.() ?? []) {
        const uid = claim.uid.trim();
        if (!uid) continue;
        const accKey = bitgetKoruAccountKey(claim.venue, uid, claim.environment ?? 'mainnet');
        const syms = claim.symbols.length > 0
          ? claim.symbols
          : (claim.inFlight || claim.attention || claim.owning ? ['*'] : []);
        for (const sym of syms) {
          const normSym = normalizeL205Symbol(sym, claim.venue);
          const dedupKey = `exdiv-bitget-koru|${claim.venue}|${accKey}|${normSym}`;
          if (seenClaimKeys.has(dedupKey)) continue;
          seenClaimKeys.add(dedupKey);
          claims.push({
            subOwner: 'exdiv-bitget-koru',
            venue: claim.venue,
            accountKey: accKey,
            symbol: sym,
            kind: claim.inFlight ? 'inflight' : 'position',
            reason: claim.legacyOkxBlocker ?? `${normSym} 正在「除息套利（Bitget 50× 四腿）」中使用同一 ${claim.venue} 账户持仓或未决任务（L205 隔离）`,
          });
        }
      }

      if (degradedErrors.length > 0) {
        return {
          status: 'degraded',
          error: degradedErrors.join('；'),
          affectedAccounts,
          subStatuses,
          claims,
        };
      }
      return { status: 'ok', subStatuses, claims };
    },
  });

  // 6. crossex（Gate / CrossEx 同 UID & KORU 标的占用）提供方
  arbiter.registerProvider({
    module: 'crossex',
    scopedAccounts(): L205AffectedAccount[] {
      const crossEx = sources.crossEx();
      if (!crossEx) return [];
      try {
        const snap = crossEx.l205Claims();
        if (!snap.configured || !snap.uid) return [];
        return [
          { venue: 'gate', accountKey: normalizeL205AccountKey('gate', snap.uid) },
          { venue: 'gate-crossex', accountKey: normalizeL205AccountKey('gate-crossex', snap.uid) },
        ];
      } catch {
        return [];
      }
    },
    read(): L205ProviderReading {
      const crossEx = sources.crossEx();
      if (!crossEx) return { status: 'ok', claims: [] };
      const snap = crossEx.l205Claims();
      if (!snap.configured || !snap.uid) return { status: 'ok', claims: [] };
      const gateKey = normalizeL205AccountKey('gate', snap.uid);
      const crossExKey = normalizeL205AccountKey('gate-crossex', snap.uid);
      if (snap.blocked || snap.lockMissing) {
        return {
          status: snap.blocked ? 'degraded' : 'unknown',
          error: snap.reason ?? 'CrossEx 账本或账户锁状态异常（L205 fail-closed）',
          affectedAccounts: [
            { venue: 'gate', accountKey: gateKey },
            { venue: 'gate-crossex', accountKey: crossExKey },
          ],
          claims: [],
        };
      }
      if (!snap.busy) return { status: 'ok', claims: [] };
      const reason = snap.reason ?? 'CrossEx 持有仓位或进行中任务（L205 隔离）';
      const syms = snap.symbols && snap.symbols.length ? snap.symbols : [snap.symbol];
      const claims: L205Claim[] = [];
      for (const sym of syms) {
        claims.push(
          { venue: 'gate', accountKey: gateKey, symbol: sym, kind: 'position', reason },
          { venue: 'gate-crossex', accountKey: crossExKey, symbol: sym, kind: 'position', reason },
        );
      }
      return { status: 'ok', claims };
    },
  });

  // 7. options（Bybit 永续对冲 & 活跃期权占用）提供方
  arbiter.registerProvider({
    module: 'options',
    scopedAccounts(): L205AffectedAccount[] {
      const supervisor = sources.options();
      if (!supervisor) return [];
      return [{ venue: 'bybit', accountKey: normalizeL205AccountKey('bybit', supervisor.accountId) }];
    },
    read(): L205ProviderReading {
      const supervisor = sources.options();
      if (!supervisor) return { status: 'ok', claims: [] };
      const bybitAcc = normalizeL205AccountKey('bybit', supervisor.accountId);
      const running = supervisor.running();
      if (!running) {
        return {
          status: 'unknown',
          error: '期权模块尚未启动成功，无法核实 Bybit 永续对冲占用（L205 fail-closed）',
          affectedAccounts: [{ venue: 'bybit', accountKey: bybitAcc }],
          claims: [],
        };
      }
      const snap = running.engine.l205Claims();
      const accKey = normalizeL205AccountKey('bybit', snap.uid);
      const claims: L205Claim[] = snap.claims.map(item => ({
        venue: item.venue,
        accountKey: accKey,
        symbol: item.symbol,
        kind: item.kind,
        reason: item.reason,
      }));
      if (snap.degraded) {
        return {
          status: 'degraded',
          error: snap.degradedReason ?? '期权对账异常且存在未决永续对冲（L205 fail-closed）',
          affectedAccounts: [{ venue: 'bybit', accountKey: accKey }],
          claims,
        };
      }
      return { status: 'ok', claims };
    },
  });

  // 8. fundingbook（多所多账户活跃仓位/在途占用）提供方
  arbiter.registerProvider({
    module: 'fundingbook',
    scopedAccounts(): L205AffectedAccount[] {
      const fb = sources.fundingbook();
      if (!fb) return [];
      try {
        const snap = fb.l205Claims();
        return snap.accounts.map(account => ({
          venue: account.venue,
          accountKey: resolveFundingAccountKey(account.id, account.venue),
        }));
      } catch {
        return [];
      }
    },
    read(): L205ProviderReading {
      const fb = sources.fundingbook();
      if (!fb) return { status: 'ok', claims: [] };
      const snap = fb.l205Claims();
      if (snap.degraded) {
        const affected: L205AffectedAccount[] = snap.accounts.map(account => ({
          venue: account.venue,
          accountKey: resolveFundingAccountKey(account.id, account.venue),
        }));
        return {
          status: 'degraded',
          error: snap.degradedReason ?? '资金费组合账本异常（L205 fail-closed）',
          affectedAccounts: affected,
          claims: [],
        };
      }
      const claims: L205Claim[] = snap.claims.map(item => ({
        venue: item.venue,
        accountKey: resolveFundingAccountKey(item.accountId, item.venue),
        symbol: item.symbol,
        kind: item.kind,
        reason: item.reason,
      }));
      return { status: 'ok', claims };
    },
  });

  // ---- 对外冲突检查与配额仲裁钩子 ----

  // 熔断闸门只用于新增敞口。补腿、恢复与减险误经此处会留下裸露仓位。
  const requireOpenAllowed = (): void => {
    const block = openGate?.();
    if (block) throw new ContractError(409, block.code, block.message);
  };
  const newRiskBlock = (purpose: 'new-risk' | 'hedge' | undefined): { blocked: true; reason: string } | null => {
    const block = purpose === 'hedge' ? null : openGate?.();
    return block ? { blocked: true, reason: block.message } : null;
  };

  const checkExternalNativeConflict = (symbol: string, venues: readonly Venue[], action: Action = 'open'): void => {
    if (action === 'open') requireOpenAllowed();
    const normalized = normalizeL205Symbol(symbol);
    for (const venue of venues) {
      const accKey = resolveVenueAccountKey(venue);
      const check = arbiter.checkSymbolConflict('native-spread', venue, accKey, normalized, { action });
      if (check.ok) continue;
      if (check.blockerModule === 'apyx') {
        throw new ContractError(409, 'apyx_busy', check.reason ?? `${normalized} 正在被 Apyx 占用（L205 隔离）`);
      }
      if (check.blockerModule === 'exdiv-arb') {
        throw new ContractError(409, 'exdiv_arb_busy', check.reason ?? `${normalized} 正在被除息套利占用（L205 隔离）`);
      }
      throw new ContractError(409, 'l205_conflict', check.reason ?? `${normalized} 存在跨策略 L205 冲突`);
    }
  };

  const checkExternalExecutorConflict = (request: ExternalConflictCheck): (() => void) | void => {
    const requesterModule: L205ModuleKey = request.market === 'native' ? 'native-spread' : request.market;
    // native 路径的标的冲突已由 checkExternalNativeConflict 保留专属错误码；oil/hynix/goldoil 在此统一拦截。
    if (request.market !== 'native') {
      for (const leg of request.legs) {
        const check = arbiter.checkSymbolConflict(requesterModule, leg.venue, leg.accountKey, leg.symbol, { action: request.action });
        if (!check.ok) {
          throw new ContractError(409, 'l205_conflict', check.reason ?? `${leg.symbol} 存在跨策略 L205 冲突`);
        }
      }
    }
    // 仅开仓检查名义配额（L084：减险平仓绝不受开仓配额阻断）
    if (request.action !== 'open') return;
    requireOpenAllowed();
    if (request.stage === 'preview' && request.notionalUsd === null) return; // 首轮只核对标的冲突
    if (request.notionalUsd === null || !Number.isFinite(request.notionalUsd) || request.notionalUsd <= 0) {
      throw new ContractError(409, 'invalid_input', '无法核实开仓名义金额');
    }
    // 按 (venue, accountKey) 去重，单笔套利策略级 module:<module> 只计一次单边名义额，避免跨所双腿 2× 重复累加
    const uniqueLegs: { venue: Venue; accountKey: string; symbol: string; notionalUsd: number }[] = [];
    const seenIdx = new Map<string, number>();
    for (const leg of request.legs) {
      const k = `${leg.venue}|${leg.accountKey}`;
      const legUsd = leg.notionalUsd !== undefined && Number.isFinite(leg.notionalUsd) && leg.notionalUsd > 0
        ? leg.notionalUsd
        : request.notionalUsd;
      const existing = seenIdx.get(k);
      if (existing !== undefined) continue;
      seenIdx.set(k, uniqueLegs.length);
      uniqueLegs.push({ venue: leg.venue, accountKey: leg.accountKey, symbol: leg.symbol, notionalUsd: legUsd });
    }
    // 只有独立调用（无执行器任务）使用短时预留。insertJob 同步检查后立即落库，事务回滚一起撤销。
    if (request.stage === 'confirm' && !request.jobId) {
      const r = arbiter.reserveOrderQuota({
        module: requesterModule,
        moduleNotionalUsd: request.notionalUsd,
        legs: uniqueLegs,
        reason: `${requesterModule} standalone`,
      });
      if (!r.ok) {
        throw new ContractError(r.code === 'l205_store_unavailable' ? 503 : 409, r.code, r.reason);
      }
      return () => { arbiter.releaseQuota(r.reservationId); };
    }
    if (request.stage === 'confirm' && !sources.executorDb()?.isTransaction) {
      throw new ContractError(503, 'l205_store_unavailable', 'L205 未接入执行器受理事务');
    }
    const check = arbiter.checkOrderQuota({
      module: requesterModule,
      moduleNotionalUsd: request.notionalUsd,
      legs: uniqueLegs,
    });
    if (!check.ok) {
      throw new ContractError(check.code === 'l205_store_unavailable' ? 503 : 409, check.code, check.reason);
    }
  };

  const apyxPlatformConflictCheck = (accKey: string, symbol: string): string | null => {
    const check = arbiter.checkSymbolConflict('apyx', 'binance', accKey, symbol);
    return check.ok ? null : (check.reason ?? `L205 冲突：${symbol} 被其他模块占用`);
  };

  const apyxPlatformQuotaCheck = (input: ApyxL205QuotaCheckInput): ApyxL205QuotaCheckResult => {
    if (input.notionalUsd === null || !Number.isFinite(input.notionalUsd) || input.notionalUsd <= 0) {
      const health = arbiter.checkStoreHealth();
      return health.ok ? { ok: true } : { ok: false, reason: health.reason };
    }
    if (input.reserve) {
      // 会话启动和自动恢复也做 reserve=false 核对，在那里拦会让已有持仓失去自动退出，因此只拦发单前的预留。
      const block = openGate?.();
      if (block) return { ok: false, reason: block.message };
      const res = arbiter.reserveQuota({
        module: 'apyx',
        venue: 'binance',
        accountKey: input.accountKey,
        symbol: input.symbol,
        notionalUsd: input.notionalUsd,
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
        reason: input.reason ?? 'Apyx 实盘开仓',
      });
      if (!res.ok) return { ok: false, reason: res.reason };
      return { ok: true, release: () => { arbiter.releaseQuota(res.reservationId); } };
    }
    const check = arbiter.checkQuotaAvailable({
      module: 'apyx',
      venue: 'binance',
      accountKey: input.accountKey,
      notionalUsd: input.notionalUsd,
    });
    return check.ok ? { ok: true } : { ok: false, reason: check.reason };
  };

  const apyxPeerBusySymbols = (): ReadonlySet<string> => {
    const oilBin = sources.oilBinanceBinding();
    const binKey = oilBin ? accountKey(oilBin) : '*';
    const res = arbiter.listBusySymbols('apyx', 'binance', binKey);
    const busy = new Set<string>(res.symbols.keys());
    if (res.failClosed) busy.add(APYX_HEDGE_SYMBOL);
    return busy;
  };

  const exdivExternalOilConflicts = (symbols: readonly string[], action: 'open' | 'close' = 'open'): string[] => {
    const oilBin = sources.oilBinanceBinding();
    const binKey = oilBin ? accountKey(oilBin) : '*';
    const conflicts: string[] = [];
    for (const sym of symbols) {
      const check = arbiter.checkSymbolConflict('exdiv-arb', 'binance', binKey, sym, { action, subOwner: 'exdiv-arb' });
      if (!check.ok && check.reason) {
        conflicts.push(check.reason);
      }
    }
    return [...new Set(conflicts)];
  };

  const exdivQuotaCheck = (input: ExDivL205QuotaCheck): (() => void) | void => {
    if (input.action === 'open') requireOpenAllowed();
    if (input.action !== 'open' || !Number.isFinite(input.moduleNotionalUsd) || input.moduleNotionalUsd <= 0) {
      return;
    }
    const validLegs = input.legs.filter(l => Number.isFinite(l.notionalUsd) && l.notionalUsd > 0);
    if (input.stage === 'confirm') {
      const res = arbiter.reserveOrderQuota({
        module: 'exdiv-arb',
        moduleNotionalUsd: input.moduleNotionalUsd,
        legs: validLegs,
        reason: '除息套利实盘开仓',
      });
      if (!res.ok) {
        throw new ContractError(res.code === 'l205_store_unavailable' ? 503 : 409, res.code, res.reason);
      }
      return () => { arbiter.releaseQuota(res.reservationId); };
    }
    const check = arbiter.checkOrderQuota({
      module: 'exdiv-arb',
      moduleNotionalUsd: input.moduleNotionalUsd,
      legs: validLegs,
    });
    if (!check.ok) {
      throw new ContractError(check.code === 'l205_store_unavailable' ? 503 : 409, check.code, check.reason);
    }
  };

  const exdivBitgetKoruConflictCheck = (params: {
    venue: 'bitget' | 'binance' | 'okx';
    uid: string;
    symbols: string[];
    environment?: string;
  }): { blocked: boolean; reason?: string } => {
    const acc = bitgetKoruAccountKey(params.venue, params.uid || '*', params.environment);
    const conflicts: string[] = [];
    for (const sym of params.symbols) {
      const check = arbiter.checkSymbolConflict('exdiv-arb', params.venue, acc, sym, { action: 'open', subOwner: 'exdiv-bitget-koru' });
      if (!check.ok && check.reason) {
        conflicts.push(check.reason);
      }
    }
    const unique = [...new Set(conflicts)];
    return unique.length > 0 ? { blocked: true, reason: unique.join('；') } : { blocked: false };
  };

  const exdivBitgetKoruQuotaCheck = (params: {
    venue: 'bitget' | 'binance' | 'okx';
    uid: string;
    symbol: string;
    notionalUsd: string;
    environment?: string;
    purpose?: 'new-risk' | 'hedge';
  }): { blocked: boolean; reason?: string } => {
    const block = newRiskBlock(params.purpose);
    if (block) return block;
    const notional = Number(params.notionalUsd);
    if (!Number.isFinite(notional) || notional <= 0) {
      const health = arbiter.checkStoreHealth();
      return health.ok ? { blocked: false } : { blocked: true, reason: health.reason };
    }
    const acc = bitgetKoruAccountKey(params.venue, params.uid || '*', params.environment);
    const check = arbiter.checkQuotaAvailable({
      module: 'exdiv-arb',
      venue: params.venue,
      accountKey: acc,
      notionalUsd: notional,
    });
    return check.ok ? { blocked: false } : { blocked: true, reason: check.reason };
  };

  const exdivBitgetKoruReserveQuota = (params: {
    venue: 'bitget' | 'binance' | 'okx';
    uid: string;
    symbol: string;
    notionalUsd: string;
    key: string;
    environment?: string;
    purpose?: 'new-risk' | 'hedge';
  }): { blocked: boolean; reason?: string } => {
    const block = newRiskBlock(params.purpose);
    if (block) return block;
    const key = params.key.trim();
    if (!key) {
      return { blocked: true, reason: 'L205 配额预留缺少 key' };
    }
    const notional = Number(params.notionalUsd);
    if (!Number.isFinite(notional) || notional < 0) {
      return { blocked: true, reason: 'L205 配额预留名义金额非法' };
    }
    if (notional === 0) {
      const health = arbiter.checkStoreHealth();
      return health.ok ? { blocked: false } : { blocked: true, reason: health.reason };
    }
    const acc = bitgetKoruAccountKey(params.venue, params.uid || '*', params.environment);
    const prevId = bitgetKoruQuotaReservations.get(key);
    const res = arbiter.reserveOrderQuota({
      module: 'exdiv-arb',
      moduleNotionalUsd: notional,
      legs: [{
        venue: params.venue,
        accountKey: acc,
        symbol: params.symbol,
        notionalUsd: notional,
      }],
      ...(prevId ? { replaceReservationId: prevId } : {}),
      reason: '除息套利（Bitget 50× 四腿）实盘开仓',
    });
    if (!res.ok) return { blocked: true, reason: res.reason };
    bitgetKoruQuotaReservations.set(key, res.reservationId);
    return { blocked: false };
  };

  const exdivBitgetKoruReserveQuotaGroup = (params: {
    key: string;
    purpose?: 'new-risk' | 'hedge';
    moduleNotionalUsd: string;
    legs: { venue: 'bitget' | 'binance' | 'okx'; uid: string; symbol: string; notionalUsd: string; environment?: string }[];
  }): { blocked: boolean; reason?: string } => {
    const block = newRiskBlock(params.purpose);
    if (block) return block;
    const key = params.key.trim();
    if (!key) {
      return { blocked: true, reason: 'L205 配额预留缺少 key' };
    }
    const moduleNotional = Number(params.moduleNotionalUsd);
    if (!Number.isFinite(moduleNotional) || moduleNotional < 0) {
      return { blocked: true, reason: 'L205 配额预留单边名义金额非法' };
    }
    const legs = params.legs.map(leg => {
      const n = Number(leg.notionalUsd);
      if (!Number.isFinite(n) || n < 0) {
        throw new Error('invalid_leg_notional');
      }
      return {
        venue: leg.venue,
        accountKey: bitgetKoruAccountKey(leg.venue, leg.uid || '*', leg.environment),
        symbol: leg.symbol,
        notionalUsd: n,
      };
    });
    if (moduleNotional === 0 || legs.every(l => l.notionalUsd === 0)) {
      const health = arbiter.checkStoreHealth();
      return health.ok ? { blocked: false } : { blocked: true, reason: health.reason };
    }
    const prevId = bitgetKoruQuotaReservations.get(key);
    const res = arbiter.reserveOrderQuota({
      module: 'exdiv-arb',
      moduleNotionalUsd: moduleNotional,
      legs,
      ...(prevId ? { replaceReservationId: prevId } : {}),
      reason: '除息套利（Bitget 50× 四腿）实盘开仓',
    });
    if (!res.ok) return { blocked: true, reason: res.reason };
    bitgetKoruQuotaReservations.set(key, res.reservationId);
    return { blocked: false };
  };

  const exdivBitgetKoruRenewQuota = ({ key }: { key: string }): boolean => {
    const id = bitgetKoruQuotaReservations.get(key.trim());
    // 仅延长仍有效的原预留，过期、已释放或仲裁库异常均禁止以续租名义重抢配额。
    return id !== undefined && arbiter.extendQuota(id);
  };

  const exdivBitgetKoruReleaseQuota = (params: { key: string }): void => {
    const key = params.key.trim();
    if (!key) return;
    const reservationId = bitgetKoruQuotaReservations.get(key);
    if (!reservationId) return;
    bitgetKoruQuotaReservations.delete(key);
    arbiter.releaseQuota(reservationId);
  };

  const crossExCheck = (input: CrossExL205CheckInput): (() => void) | void => {
    const gateAcc = normalizeL205AccountKey('gate', input.uid || '*');
    const crossAcc = normalizeL205AccountKey('gate-crossex', input.uid || '*');
    const syms = input.symbols && input.symbols.length ? input.symbols : [input.symbol];
    for (const sym of syms) {
      for (const [venue, acc] of [['gate', gateAcc], ['gate-crossex', crossAcc]] as const) {
        const check = arbiter.checkSymbolConflict('crossex', venue, acc, sym, { action: input.action });
        if (!check.ok) {
          throw new ContractError(409, 'l205_conflict', check.reason ?? `CrossEx ${sym} 存在跨策略 L205 冲突`);
        }
      }
    }
    // 恢复执行和改参不带名义额，也属于继续新开仓。
    if (input.action === 'open' && input.purpose !== 'hedge') requireOpenAllowed();
    if (input.action !== 'open' || input.notionalUsd === null || !Number.isFinite(input.notionalUsd) || input.notionalUsd <= 0) {
      return;
    }
    const legShares = input.notionalUsd / syms.length;
    const legs = syms.flatMap(sym => [
      { venue: 'gate', accountKey: gateAcc, symbol: sym, notionalUsd: legShares },
      { venue: 'gate-crossex', accountKey: crossAcc, symbol: sym, notionalUsd: legShares },
    ]);
    if (input.reserve) {
      const r = arbiter.reserveOrderQuota({
        module: 'crossex',
        moduleNotionalUsd: input.notionalUsd,
        legs,
        reason: 'CrossEx 开仓批次',
      });
      if (!r.ok) throw new ContractError(r.code === 'l205_store_unavailable' ? 503 : 409, r.code, r.reason);
      return Object.assign(() => { arbiter.releaseQuota(r.reservationId); },
        { renew: () => arbiter.extendQuota(r.reservationId), reservationId: r.reservationId });
    }
    const q = arbiter.checkOrderQuota({
      module: 'crossex',
      moduleNotionalUsd: input.notionalUsd,
      legs,
    });
    if (!q.ok) throw new ContractError(q.code === 'l205_store_unavailable' ? 503 : 409, q.code, q.reason);
  };

  const optionsCheck = (input: OptionsL205OrderCheck): (() => void) | void => {
    const bybitAcc = normalizeL205AccountKey('bybit', input.accountId || '*');
    const check = arbiter.checkSymbolConflict('options', 'bybit', bybitAcc, input.symbol, { action: input.action });
    if (!check.ok) {
      throw new ContractError(409, 'l205_conflict', check.reason ?? `期权 ${input.symbol} 存在跨策略 L205 冲突`);
    }
    if (input.action !== 'open' || input.notionalUsd === null || !Number.isFinite(input.notionalUsd) || input.notionalUsd <= 0) {
      return;
    }
    if (input.reserve) {
      const r = arbiter.reserveQuota({
        module: 'options',
        venue: 'bybit',
        accountKey: bybitAcc,
        symbol: input.symbol,
        notionalUsd: input.notionalUsd,
        ...(input.ttlMs !== undefined ? { ttlMs: input.ttlMs } : {}),
        reason: '期权永续对冲',
      });
      if (!r.ok) throw new ContractError(r.code === 'l205_store_unavailable' ? 503 : 409, r.code, r.reason);
      return () => { arbiter.releaseQuota(r.reservationId); };
    }
    const q = arbiter.checkQuotaAvailable({
      module: 'options',
      venue: 'bybit',
      accountKey: bybitAcc,
      notionalUsd: input.notionalUsd,
    });
    if (!q.ok) throw new ContractError(q.code === 'l205_store_unavailable' ? 503 : 409, q.code, q.reason);
  };

  const fundingBookCheck = (orders: readonly FundingBookL205OrderCheck[]): (() => void) | void => {
    for (const order of orders) {
      const acc = resolveFundingAccountKey(order.accountId, order.venue);
      const check = arbiter.checkSymbolConflict('fundingbook', order.venue, acc, order.symbol, { action: order.action });
      if (!check.ok) {
        throw new ContractError(409, 'l205_conflict', check.reason ?? `资金费组合 ${order.symbol} 存在跨策略 L205 冲突`);
      }
    }
    const openOrders = orders.filter(o => o.action === 'open' && Number.isFinite(o.notionalUsd) && o.notionalUsd > 0);
    if (openOrders.length === 0) return;
    const res = arbiter.reserveOrderQuota({
      module: 'fundingbook',
      legs: openOrders.map(order => ({
        venue: order.venue,
        accountKey: resolveFundingAccountKey(order.accountId, order.venue),
        symbol: order.symbol,
        notionalUsd: order.notionalUsd,
      })),
      reason: '资金费组合调仓',
    });
    if (!res.ok) throw new ContractError(res.code === 'l205_store_unavailable' ? 503 : 409, res.code, res.reason);
    return () => { arbiter.releaseQuota(res.reservationId); };
  };

  return {
    arbiter,
    httpViews: {
      snapshot: () => arbiter.snapshot(),
      updateQuota: body => arbiter.updateQuotaFromHttp(body),
    },
    checkExternalNativeConflict,
    checkExternalExecutorConflict,
    apyxPlatformConflictCheck,
    apyxPlatformQuotaCheck,
    apyxPeerBusySymbols,
    exdivExternalOilConflicts,
    exdivQuotaCheck,
    exdivBitgetKoruConflictCheck,
    exdivBitgetKoruQuotaCheck,
    exdivBitgetKoruReserveQuota,
    exdivBitgetKoruReserveQuotaGroup,
    exdivBitgetKoruRenewQuota,
    exdivBitgetKoruReleaseQuota,
    crossExCheck,
    optionsCheck,
    fundingBookCheck,
    close: () => {
      bitgetKoruQuotaReservations.clear();
      arbiter.close();
    },
  };
}
