// Spread rules (docs/oil.md section 7; hynix docs/hynix.md 8.2). A rule watches one venue's same-venue executable spread on
// the books the oil and hynix pages already read every 3 s: BZ − CL in USDT per barrel, or the hynix ADR premium in percent. In observe mode (O2a) it only records when its open or close condition would have fired;
// in live mode (O2b, rule-live.ts) it opens and closes through the executor's own preview and confirm.
//
// The semantics follow the workbench's server/trading-auto.mjs (commit 31242e0): open and close are counted on their own,
// a hit needs a new book read, one record per continuous qualifying streak, and every start, stop, edit, book gap and
// restart clears the count and waits for the next fresh books. Counts live in memory only; the rules and their records
// live in oil-rules.sqlite beside the main database, which an older version never opens.
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CEX_VENUES, ContractError, MAX_BATCHES, MAX_BATCH_INTERVAL_MS, VENUE_NAMES, exactKeys, integer, isExecutionRequestId, oneOf, reject, type Venue } from '../contracts.ts';
import { cmp, decimal, sub } from '../decimal.ts';
import { commandDigest, rethrowCommandWrite } from '../legs/command-receipts.ts';
import { TRADE_REQUEST_CONFLICT_CODE, type TradeRequestStatusReader } from '../trade-request.ts';
import { QUOTE_FUTURE_MS, QUOTE_MAX_AGE_MS } from '../dual-leg/read-timing.ts';
import { comparePremium, premiumPercent } from '../hynix/sizing.ts';
import {
  BASE_LEG, BLOCKED_NOTIFY_MS, FAILURE_LIMIT, JOB_TIMEOUT_MS, LEG_LABELS, MARKET_LABELS, MAX_RULE_JOB_MS, PHASE_NAMES, PREMIUM_LEG, RETRY_MS, RULE_LEGS, RULE_MARKETS, actionName, beijingDay, blockedGapMs, idleLive, isFinal, liveOf, opensOn, planLegs, planRows, ruleIntent, ruleSession, sameAccount, settleJob, thresholdBounds,
  type LiveState, type RuleExecutor, type RuleMarket, type Tracked,
} from './rule-live.ts';

export const OIL_RULES_DATABASE = 'oil-rules.sqlite';
export const OIL_RULE_TRADE_OPERATIONS = ['live', 'enable', 'disable', 'reset', 'delete'] as const;
/** 2: live mode (state JSON gains `live`); v0.18.0–v0.20.0 refuse a version-2 store rather than read live rules as observe ones. */
export const RULES_SCHEMA_VERSION = 2;
export const MAX_RULES = 12;
export const MAX_EVENTS = 30;
const THRESHOLD_LIMIT = '1000', BARRELS_LIMIT = '10000', NOTIONAL_LIMIT = '1000000';
/** Hynix premiums cannot fall below −100 %; the workbench allows −99. */
const THRESHOLD_LOW: Record<RuleMarket, string> = { oil: `-${THRESHOLD_LIMIT}`, hynix: '-99' };

export type Direction = 'short' | 'long';
export type RuleAction = 'open' | 'close';
export interface RuleConfig {
  /** Stored only for hynix: a rule written before hynix rules (or an oil rule) has none and is oil. */
  market: RuleMarket;
  name: string;
  venue: Venue;
  direction: Direction;
  /** Oil: USDT per barrel; hynix: percent. Decimal strings. */
  openThreshold: string;
  closeThreshold: string;
  /** Oil, per leg; used by the live mode only. */
  barrels?: string;
  /** Hynix, USDT per leg; used by the live mode only. */
  notional?: string;
  confirmSamples: number;
  /** Beijing calendar day; used by the live mode only. */
  maxOpensPerDay: number;
  /** Each job split into this many market batches; absent is one batch (stored only when more than one). */
  batches?: { count: number; intervalMs: number };
}
export interface RuleEvent {
  at: number;
  kind: 'signal' | 'reset' | 'note';
  message: string;
  action?: RuleAction;
  /** The executable spread that met the threshold: USDT per barrel (oil) or percent (hynix). */
  value?: string;
  threshold?: string;
  hits?: number;
  /** Book times of the premium leg (BZ, the hynix ADR) and the base leg (CL, the ordinary share); named for oil. */
  bzAt?: number;
  clAt?: number;
  revision?: number;
}
/** A blocked-rule notice generated but not yet taken by the notifier's outbox; `key` names the rule and the wait's start. */
interface PendingNotice { key: string; text: string }
/**
 * unsent: notices generated and not yet handed over, kept apart from `live.blocked` so a wait that ends (preview passes,
 * another refusal, review, a new wait, a mode change or reset) before the notifier takes its notice does not lose it.
 * Only noticeSent removes one. Older versions ignore the field (and drop it on their next write).
 */
interface RuleState { mode: 'observe' | 'live'; observing: boolean; live: LiveState; events: RuleEvent[]; observations: RuleEvent[]; unsent: PendingNotice[] }
interface Rule { id: string; revision: number; createdAt: number; config: RuleConfig; state: RuleState; rawState: string }

/** The slice of the oil and hynix market views a rule reads: one row per venue and contract. */
export interface BookRow { venue: Venue; symbol: string; bid: string | null; ask: string | null; receivedAt: number | null; sourceAt?: number; error: string | null }
export interface Reading { value: string; met: boolean; side: 'sell' | 'buy'; sample: string; at: number; bzAt: number; clAt: number }
interface Counted extends Reading { hits: number; signaled: boolean }
interface Observed { open?: Counted; close?: Counted; note: string | null }

const CONFIG_KEYS = ['name', 'venue', 'direction', 'openThreshold', 'closeThreshold', 'confirmSamples', 'maxOpensPerDay'] as const;
const OPTIONAL_KEYS = ['market', 'barrels', 'notional', 'batches'] as const;
/** At most this many unsent notices per rule (one per wait of 30 minutes or more: ten hours of a failing outbox); the oldest go first. */
export const MAX_UNSENT = 20;
const NOTICE_KEY = /^oil-rule-blocked:[^:]{1,80}:\d{1,16}$/;
/** The notifier's key of one wait's notice: the rule and the wait's start, so a new wait gets a new key. */
export const noticeKey = (id: string, since: number): string => `oil-rule-blocked:${id}:${since}`;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function bounded(value: unknown, name: string, low: string, high: string, sign: 'any' | 'positive'): string {
  let result: string;
  try {
    if (typeof value !== 'string' || value.length > 24) throw new Error();
    result = decimal(value, sign);
  } catch { return reject('invalid_decimal', `${name}须为${sign === 'positive' ? '正的' : ''}十进制数值`); }
  if (cmp(result, low) < 0 || cmp(result, high) > 0) reject('invalid_value', `${name}须在 ${low} 至 ${high} 之间`);
  return result;
}

/**
 * Checks a rule's settings; `venues` are the configured execution venues (a rule elsewhere could never be judged). Oil sizes
 * by barrels, hynix by USDT notional, each refusing the other's field; batches of one are dropped so the rule reads as before.
 */
export function parseRuleConfig(value: unknown, venues: readonly Venue[]): RuleConfig {
  const raw = exactKeys(value, [...CONFIG_KEYS], [...OPTIONAL_KEYS]);
  const market = raw.market === undefined ? 'oil' : oneOf(raw.market, RULE_MARKETS, '品种'), hynix = market === 'hynix';
  const name = raw.name;
  if (typeof name !== 'string' || name.trim().length > 40 || CONTROL.test(name)) reject('invalid_value', '规则名称最多 40 个字符');
  const venue = oneOf(raw.venue, CEX_VENUES, '交易所');
  if (!venues.includes(venue)) reject('venue_not_configured', `没有配置 ${VENUE_NAMES[venue]} 执行账户`);
  const direction = oneOf(raw.direction, ['short', 'long'] as const, '开仓方向');
  const openThreshold = bounded(raw.openThreshold, '开仓阈值', THRESHOLD_LOW[market], THRESHOLD_LIMIT, 'any');
  const closeThreshold = bounded(raw.closeThreshold, '平仓阈值', THRESHOLD_LOW[market], THRESHOLD_LIMIT, 'any');
  const order = cmp(closeThreshold, openThreshold), spread = hynix ? '溢价' : '价差';
  if (direction === 'short' ? order >= 0 : order <= 0) reject('threshold_order', direction === 'short' ? `做空${spread}时，平仓阈值须低于开仓阈值` : `做多${spread}时，平仓阈值须高于开仓阈值`);
  const [sizeKey, otherKey] = hynix ? ['notional', 'barrels'] as const : ['barrels', 'notional'] as const;
  if (raw[otherKey] !== undefined) reject('unknown_field', `未知字段：${otherKey}`);
  if (raw[sizeKey] === undefined) reject('missing_field', `缺少字段：${sizeKey}`);
  const size = hynix ? { notional: bounded(raw.notional, '每腿名义金额', '0', NOTIONAL_LIMIT, 'positive') } : { barrels: bounded(raw.barrels, '每腿桶数', '0', BARRELS_LIMIT, 'positive') };
  const confirmSamples = integer(raw.confirmSamples, 1, 30, '连续满足次数'), maxOpensPerDay = integer(raw.maxOpensPerDay, 1, 50, '每日最多开仓次数');
  let batches: RuleConfig['batches'];
  if (raw.batches !== undefined && raw.batches !== null) {
    const batch = exactKeys(raw.batches, ['count', 'intervalMs']);
    batches = { count: integer(batch.count, 1, MAX_BATCHES, '批次数'), intervalMs: integer(batch.intervalMs, 0, MAX_BATCH_INTERVAL_MS, '批次间隔毫秒数') };
    // The job's deadline grows with the intervals and the executor takes an hour at most.
    if (JOB_TIMEOUT_MS + (batches.count - 1) * batches.intervalMs > MAX_RULE_JOB_MS) reject('batch_timeout', `${batches.count} 批、每批间隔 ${batches.intervalMs / 1000} 秒，加上 ${JOB_TIMEOUT_MS / 1000} 秒执行时间超过 ${MAX_RULE_JOB_MS / 1000} 秒`);
    if (batches.count === 1) batches = undefined;
  }
  // Key order is the stored order: an oil rule without batches is written exactly as before hynix rules (docs/hynix.md 8.3).
  return { market, name: (name as string).trim(), venue, direction, openThreshold, closeThreshold, ...size, confirmSamples, maxOpensPerDay, ...(batches ? { batches } : {}) };
}
/** The settings as stored: oil leaves out its market, so a store without hynix or batched rules reads in older versions. */
export const storedConfig = ({ market, ...rest }: RuleConfig): string => JSON.stringify(market === 'oil' ? rest : { market, ...rest });

/** A complete stand-in for stored settings that no longer parse: each field kept only when it has the right type. */
function placeholderConfig(text: string): RuleConfig {
  let raw: Record<string, unknown> = {};
  try { const value: unknown = JSON.parse(text); if (value && typeof value === 'object' && !Array.isArray(value)) raw = value as Record<string, unknown>; } catch { /* nothing to keep */ }
  const text24 = (value: unknown) => typeof value === 'string' && value.length <= 24 ? value : '';
  const whole = (value: unknown) => Number.isSafeInteger(value) ? value as number : 0;
  const market: RuleMarket = raw.market === 'hynix' ? 'hynix' : 'oil';
  return {
    market,
    name: typeof raw.name === 'string' && raw.name.length <= 40 && !CONTROL.test(raw.name) ? raw.name : '',
    venue: (CEX_VENUES as readonly unknown[]).includes(raw.venue) ? raw.venue as Venue : 'binance',
    direction: raw.direction === 'long' ? 'long' : 'short',
    openThreshold: text24(raw.openThreshold), closeThreshold: text24(raw.closeThreshold), ...(market === 'hynix' ? { notional: text24(raw.notional) } : { barrels: text24(raw.barrels) }),
    confirmSamples: whole(raw.confirmSamples), maxOpensPerDay: whole(raw.maxOpensPerDay),
  };
}

/** Stored state read defensively: anything that is not the expected shape becomes a stopped rule with the records it can keep. */
function stateOf(text: string, market: RuleMarket): RuleState {
  let raw: Record<string, unknown> | null = null;
  try { const value: unknown = JSON.parse(text); if (value && typeof value === 'object' && !Array.isArray(value)) raw = value as Record<string, unknown>; } catch { /* nothing to keep */ }
  const valid = (item: unknown): item is RuleEvent => {
    if (!item || typeof item !== 'object') return false;
    const record = item as Record<string, unknown>;
    if (!Number.isFinite(record.at) || typeof record.message !== 'string' || !['signal', 'reset', 'note'].includes(record.kind as string)) return false;
    // A signal is shown with its value, threshold, count and both book times.
    return record.kind !== 'signal' || (typeof record.value === 'string' && typeof record.threshold === 'string' && ['hits', 'bzAt', 'clAt'].every(key => Number.isFinite(record[key])));
  };
  const records = (value: unknown): RuleEvent[] => Array.isArray(value) ? value.filter(valid).slice(-MAX_EVENTS) : [];
  const unsent = (value: unknown): PendingNotice[] => Array.isArray(value)
    ? value.flatMap((item: unknown) => {
      const record = item && typeof item === 'object' ? item as Record<string, unknown> : null;
      return record && typeof record.key === 'string' && NOTICE_KEY.test(record.key) && typeof record.text === 'string' ? [{ key: record.key, text: record.text.slice(0, 600) }] : [];
    }).slice(-MAX_UNSENT)
    : [];
  // A legacy observer has no live position. Conflicting mode and position data must survive the next observation tick.
  const saved = raw?.live && typeof raw.live === 'object' ? raw.live as Record<string, unknown> : null;
  const positionOrJob = saved && (saved.held != null || saved.pending != null || saved.job != null || (saved.phase != null && saved.phase !== 'idle'));
  if (!raw || (raw.mode !== undefined && raw.mode !== 'observe' && raw.mode !== 'live') || (raw.mode !== 'live' && positionOrJob)) {
    const live = liveOf(saved, market);
    return { mode: 'live', observing: false, live: { ...live, enabled: false, phase: 'review', reason: '规则状态无法读取；请在执行进度与交易所核对后重置' }, events: records(raw?.events), observations: [], unsent: unsent(raw?.unsent) };
  }
  const mode = raw.mode === 'live' ? 'live' : 'observe';
  // An observe rule keeps the day's opens it made while live, so switching modes does not clear the daily limit.
  const live = mode === 'live' ? liveOf(raw.live, market) : { ...idleLive(), opens: liveOf(raw.live, market).opens };
  return { mode, observing: mode === 'observe' && raw.observing === true, live, events: records(raw.events), observations: records(raw.observations), unsent: unsent(raw.unsent) };
}

export const ruleTitle = (config: RuleConfig): string => config.name || `${VENUE_NAMES[config.venue]} ${MARKET_LABELS[config.market]}${config.direction === 'short' ? '做空' : '做多'}${config.market === 'hynix' ? '溢价' : '价差'}`;

/** An executor job releases its symbol locks before the rule consumes the result. Its pending/tracked accounts cover
 * that handoff; held covers partial closes and disabled rules. Rotating credentials does not move the position. */
function checkHynixRebalance(db: DatabaseSync, venue: Venue, accountKey: string): void {
  let rows: { config: string; state: string }[];
  try { rows = db.prepare('SELECT config, state FROM rules').all() as typeof rows; }
  catch { throw new ContractError(503, 'rules_unavailable', '无法读取海力士规则持仓，暂不能手动调平'); }
  for (const row of rows) {
    let config: RuleConfig | null = null;
    try { config = parseRuleConfig(JSON.parse(row.config), CEX_VENUES); } catch { /* Unknown market or venue may own a position. */ }
    if (config?.market === 'oil') continue;
    const { mode, live } = stateOf(row.state, 'hynix');
    if (mode !== 'live' || live.phase === 'idle') continue;
    const accounts = [...(live.held ?? []), ...(live.job?.accounts ?? []), ...(live.pending?.accounts ?? [])];
    const owned = accounts.some(owner => owner.accountKey === accountKey);
    const unknownOwner = accounts.length === 0 && (!config || config.venue === venue);
    if (owned || unknownOwner) {
      const name = config ? `「${ruleTitle(config)}」` : '（参数待核对）';
      throw new ContractError(409, 'rebalance_rule_conflict', `海力士实盘规则${name}仍有持仓或待核对的任务，不能在该账户手动调平；请先核对规则与持仓`);
    }
  }
}

/** The value for records: oil as before (USDT per barrel, no unit), hynix in percent cut to four places. */
export const spreadText = (market: RuleMarket, value: string): string => market === 'hynix' ? `${value.replace(/(\.\d{4})\d+$/, '$1')}%` : value;

/**
 * The executable spread for one condition and whether it meets its threshold, or why it cannot be judged. Selling the
 * spread (short open, long close) gets the premium leg's bid against the base leg's ask and must reach the threshold;
 * buying it (short close, long open) pays the premium ask against the base bid and must not exceed it. Oil: BZ − CL in
 * USDT per barrel. Hynix: ADR × 10 ÷ ordinary − 1 in percent, compared exactly as the workbench's compareSpread.
 */
/** The threshold bounds of each leg on these books (thresholdBounds), or null when they do not meet the threshold. */
export function ruleBounds(config: RuleConfig, action: RuleAction, books: readonly BookRow[]): Record<string, string> | null {
  const row = (symbol: string) => books.find(item => item.venue === config.venue && item.symbol === symbol);
  const premium = row(PREMIUM_LEG[config.market]), base = row(BASE_LEG[config.market]);
  if (!premium?.bid || !premium.ask || !base?.bid || !base.ask) return null;
  const sell = (config.direction === 'short') === (action === 'open');
  return thresholdBounds(config.market, sell, action === 'open' ? config.openThreshold : config.closeThreshold, { bid: premium.bid, ask: premium.ask }, { bid: base.bid, ask: base.ask });
}

export function evaluateRule(config: RuleConfig, action: RuleAction, books: readonly BookRow[], now: number): Reading | { error: string } {
  const read = (symbol: string): { bid: string; ask: string; at: number } | { error: string } => {
    const row = books.find(item => item.venue === config.venue && item.symbol === symbol);
    if (!row || row.bid === null || row.ask === null || row.receivedAt === null) return { error: `${symbol} 未取得盘口` };
    if (row.error) return { error: `${symbol} 盘口读取失败` };
    const sourceAt = row.sourceAt ?? row.receivedAt;
    if (Math.max(sourceAt, row.receivedAt) - now > QUOTE_FUTURE_MS) return { error: `${symbol} 盘口时间超前，请检查时钟` };
    const at = Math.min(sourceAt, row.receivedAt);
    if (now - at > QUOTE_MAX_AGE_MS) return { error: `${symbol} 盘口已过期` };
    return { bid: row.bid, ask: row.ask, at };
  };
  const premium = read(PREMIUM_LEG[config.market]), base = read(BASE_LEG[config.market]);
  if ('error' in premium) return premium;
  if ('error' in base) return base;
  const sell = (config.direction === 'short') === (action === 'open');
  const premiumPrice = sell ? premium.bid : premium.ask, basePrice = sell ? base.ask : base.bid;
  const threshold = action === 'open' ? config.openThreshold : config.closeThreshold;
  let value: string, sign: -1 | 0 | 1;
  if (config.market === 'hynix') {
    const percent = premiumPercent(premiumPrice, basePrice);
    if (percent === null) return { error: `${BASE_LEG.hynix} 盘口价格无效` };
    value = percent; sign = comparePremium(premiumPrice, basePrice, threshold);
  } else { value = sub(premiumPrice, basePrice); sign = cmp(value, threshold); }
  return { value, met: sell ? sign >= 0 : sign <= 0, side: sell ? 'sell' : 'buy', sample: `${premium.at}|${base.at}`, at: Math.min(premium.at, base.at), bzAt: premium.at, clAt: base.at };
}

function openDatabase(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    const mode = (db.prepare('PRAGMA journal_mode=WAL').get() as { journal_mode: string }).journal_mode;
    if (mode !== 'wal') throw new Error(`未能进入 WAL 模式：${mode}`);
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
    if (version > RULES_SCHEMA_VERSION) throw new Error(`库版本 ${version} 比本版本能读的 ${RULES_SCHEMA_VERSION} 新`);
    db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA cache_size=-256; PRAGMA temp_store=FILE; CREATE TABLE IF NOT EXISTS rules (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, created_at INTEGER NOT NULL, config TEXT NOT NULL, state TEXT NOT NULL)');
    // A table left by something else is refused before the version is stamped on it.
    const columns = (db.prepare('PRAGMA table_info(rules)').all() as { name: string }[]).map(column => column.name).join(',');
    if (columns !== 'id,revision,created_at,config,state') throw new Error(`rules 表结构不符：${columns}`);
    db.exec(`PRAGMA user_version=${RULES_SCHEMA_VERSION};
      CREATE TABLE IF NOT EXISTS rule_trade_identities (request_id TEXT PRIMARY KEY, action TEXT NOT NULL,
        digest TEXT NOT NULL, session TEXT NOT NULL, rule_id TEXT NOT NULL, accepted_at INTEGER NOT NULL)`);
  } catch (error) { db.close(); throw error; }
  return db;
}

export interface OilRulesOptions {
  file: string;
  /** Configured execution venues (oil's accounts; hynix trades on the same ones). */
  venues: readonly Venue[];
  /** The current oil and hynix books (OilMarket.view().books and HynixMarket.view().books together). */
  books: () => readonly BookRow[];
  now?: () => number;
  /** The executor live rules order through; without it rules can only observe. */
  executor?: RuleExecutor;
  assertWriter?: () => void;
}

/**
 * Opens the rules store. Observing and enabled live rules get a restart record and wait for fresh books: hits are never
 * carried over a restart. A live rule's pending confirm or running job is followed on from the next round. A rule whose
 * stored settings no longer parse is kept and shown, but not judged, until it is edited or deleted.
 */
export function createOilRules({ file, venues, books, now = Date.now, executor, assertWriter }: OilRulesOptions) {
  const db = openDatabase(file);
  try { return rulesOn(db, venues, books, now, executor, assertWriter); } catch (error) { db.close(); throw error; }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, 200);
/** Codes a preview or confirm answers that mean the books moved or the plan aged: count again, no failure. */
const RECOUNT = new Set(['quote_stale', 'quote_incomplete', 'quote_future', 'quote_window', 'preview_invalid', 'preview_generation', 'price_moved']);
const LOSS_BREAKER = new Set(['loss_breaker_open', 'loss_breaker_unknown']);

function rulesOn(db: DatabaseSync, venues: readonly Venue[], books: () => readonly BookRow[], now: () => number, executor: RuleExecutor | undefined, assertWriter?: () => void) {
  const selectAll = db.prepare('SELECT id, revision, created_at AS createdAt, config, state FROM rules ORDER BY created_at, rowid');
  const selectOne = db.prepare('SELECT id, revision, created_at AS createdAt, config, state FROM rules WHERE id = ?');
  const insert = db.prepare('INSERT INTO rules (id, revision, created_at, config, state) VALUES (?, ?, ?, ?, ?)');
  const write = db.prepare('UPDATE rules SET revision = ?, config = ?, state = ? WHERE id = ? AND revision = ? AND state = ?');
  // Rounds write state only onto the exact revision and prior state they read (CAS), preventing split-brain overwrites.
  const writeState = db.prepare('UPDATE rules SET state = ? WHERE id = ? AND revision = ? AND state = ?');
  // Page actions leave the stored settings as they are (a rule whose settings no longer parse keeps the original text).
  const writeRevision = db.prepare('UPDATE rules SET revision = ?, state = ? WHERE id = ? AND revision = ? AND state = ?');
  const remove = db.prepare('DELETE FROM rules WHERE id = ? AND revision = ? AND state = ?');
  const count = db.prepare('SELECT COUNT(*) AS n FROM rules');
  const readDataVersion = db.prepare('PRAGMA data_version');
  let localWriteSeq = 0;
  let overviewCache: {
    version: number;
    writeSeq: number;
    value: {
      available: true;
      rules: {
        id: string;
        mode: RuleState['mode'];
        config: { market: RuleConfig['market']; venue: RuleConfig['venue'] };
        live: {
          enabled: boolean;
          phase: LiveState['phase'];
          held: boolean | null;
          pending: boolean | null;
          job: boolean | null;
          blocked: { since: number; lastAt: number; notified: boolean } | null;
        } | null;
      }[];
    };
  } | null = null;
  const bumpWrite = () => { localWriteSeq += 1; overviewCache = null; };
  const isWriterLost = (error: unknown): boolean => error instanceof ContractError && error.code === 'writer_lost';
  function withWriterTx<T>(fn: () => T): T {
    if (db.isTransaction) {
      assertWriter?.();
      const result = fn();
      assertWriter?.();
      return result;
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      assertWriter?.();
      const result = fn();
      assertWriter?.();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  function selectReceipt(requestId: string, scope: { action: string; session: string }, expected?: { digest: string; rule_id: string }) {
    const prior = db.prepare('SELECT action,digest,session,rule_id,accepted_at FROM rule_trade_identities WHERE request_id=?').get(requestId);
    if (!prior) return;
    const differentScope = prior.session !== scope.session || prior.action !== scope.action;
    if (differentScope && !expected) return;
    if (expected && (differentScope || prior.rule_id !== expected.rule_id || prior.digest !== expected.digest)) {
      reject(TRADE_REQUEST_CONFLICT_CODE, '请求编号已用于其他内容', 409);
    }
    if (typeof prior.session !== 'string' || typeof prior.action !== 'string' || typeof prior.rule_id !== 'string' ||
      typeof prior.digest !== 'string' || typeof prior.accepted_at !== 'number') {
      return reject('trade_request_unavailable', '原请求编号的归属暂不可核对', 503);
    }
    return prior;
  }
  const observed = new Map<string, Observed>();
  /** Books read at or before this time do not count for the rule (set at start, edit, reset, restart and after each try). */
  const freshAfter = new Map<string, number>();
  const invalid = new Map<string, string>();

  type Row = { id: string; revision: number; createdAt: number; config: string; state: string };
  const parse = (row: Row | undefined): Rule | null => {
    if (!row) return null;
    let config: RuleConfig;
    try { config = parseRuleConfig(JSON.parse(row.config), CEX_VENUES); invalid.delete(row.id); }
    catch (error) {
      invalid.set(row.id, `规则参数无法读取：${error instanceof Error ? error.message.slice(0, 120) : String(error)}；请修改或删除`);
      config = placeholderConfig(row.config);
    }
    // The held legs are read against the rule's market, so a record of other contracts is held for review.
    const state = stateOf(row.state, config.market);
    // A store written before `unsent` keeps a generated, not handed-over notice only on the wait itself: it moves over.
    const blocked = state.live.blocked;
    if (blocked?.notice && !blocked.notified) {
      const key = noticeKey(row.id, blocked.since);
      if (!state.unsent.some(item => item.key === key)) state.unsent = [...state.unsent, { key, text: blocked.notice }].slice(-MAX_UNSENT);
    }
    return { id: row.id, revision: Number(row.revision), createdAt: Number(row.createdAt), config, state, rawState: row.state };
  };
  const rows = (): Rule[] => (selectAll.all() as Row[]).map(row => parse(row)!);
  const find = (id: string): Rule | null => parse(selectOne.get(id) as Row | undefined);
  const ruleFor = (id: string): Rule => {
    const rule = find(id);
    if (!rule) throw new ContractError(404, 'not_found', '自动规则不存在');
    return rule;
  };
  const push = (list: RuleEvent[], event: Omit<RuleEvent, 'at'>): RuleEvent[] => [...list, { at: now(), ...event }].slice(-MAX_EVENTS);
  const event = (state: RuleState, message: string) => { state.events = push(state.events, { kind: 'note', message }); };
  const observation = (state: RuleState, message: string, fields: Partial<RuleEvent> = {}) => { state.observations = push(state.observations, { kind: 'reset', message, ...fields }); };
  const save = (rule: Rule) => {
    const nextState = JSON.stringify(rule.state);
    withWriterTx(() => {
      if (Number(writeState.run(nextState, rule.id, rule.revision, rule.rawState).changes) === 0) {
        throw new Error('规则已被页面或其他实例修改或删除，本轮结果没有写入');
      }
    });
    rule.rawState = nextState;
    bumpWrite();
  };
  const checkRevision = (rule: Rule, revision: unknown) => { if (!Number.isSafeInteger(revision) || rule.revision !== revision) throw new ContractError(409, 'stale_revision', '规则已被更新，请刷新后重试'); };
  const restart = (id: string) => { observed.delete(id); freshAfter.set(id, now()); };
  /** A live rule that judges books: enabled, waiting to open or holding, nothing pending or running. */
  const judging = (rule: Rule) => rule.state.mode === 'live' && rule.state.live.enabled && (rule.state.live.phase === 'idle' || rule.state.live.phase === 'holding') && !rule.state.live.pending && !rule.state.live.job;
  const busy = (live: LiveState) => live.phase === 'opening' || live.phase === 'closing';

  for (const rule of rows()) {
    freshAfter.set(rule.id, now());
    if (rule.state.observing || judging(rule)) { observation(rule.state, '服务重启，连续次数已清零，等待新盘口'); save(rule); }
    else if (busy(rule.state.live) && rule.state.live.pending) { event(rule.state, '服务重启：有待确认的下单，将用同一请求编号向执行器核对'); save(rule); }
  }

  /** Clears the counts with a reason; the same reason in a row is recorded once. */
  function resetObservation(rule: Rule, message: string): void {
    const recorded = observed.get(rule.id)?.note === message;
    // The counts are cleared first, whatever the write does; the reason only counts as recorded once it is saved, so a
    // failed write tries it again next round.
    observed.set(rule.id, { note: null });
    freshAfter.set(rule.id, now());
    if (!recorded) { observation(rule.state, `${message}；连续次数清零`); save(rule); }
    observed.set(rule.id, { note: message });
  }
  /** A wait that clears the counts without a record (shown on the page only). */
  const hold = (rule: Rule, note: string) => { observed.set(rule.id, { note }); freshAfter.set(rule.id, now()); };

  /**
   * Counts the given conditions on the books just read. Observe mode records one signal per qualifying streak; live mode
   * leaves the record to the order that follows. Returns the counts, or null when the books cannot be judged.
   */
  function countOn(rule: Rule, current: readonly BookRow[], actions: readonly RuleAction[]): Observed | null {
    if (invalid.has(rule.id)) { observed.set(rule.id, { note: invalid.get(rule.id)! }); return null; }
    if (!venues.includes(rule.config.venue)) { resetObservation(rule, `配置里没有 ${VENUE_NAMES[rule.config.venue]} 执行账户`); return null; }
    const time = now();
    const readings: Partial<Record<RuleAction, Reading>> = {};
    for (const action of actions) {
      const reading = evaluateRule(rule.config, action, current, time);
      if ('error' in reading) { resetObservation(rule, reading.error); return null; }
      readings[action] = reading;
    }
    const first = readings[actions[0]!]!;
    if (first.at <= (freshAfter.get(rule.id) ?? -Infinity)) { observed.set(rule.id, { note: '等待开始或清零后的两腿新盘口' }); return null; }
    const previous = observed.get(rule.id), last = previous?.open ?? previous?.close;
    if (last && time - last.at > QUOTE_MAX_AGE_MS) { resetObservation(rule, '盘口更新间隔超过 10 秒'); return null; }
    const next: Observed = { note: null };
    let recorded = false;
    for (const action of actions) {
      const reading = readings[action]!, old = previous?.[action];
      // One count per distinct book read: the same sample read again keeps the count.
      const hits = !reading.met ? 0 : old?.sample === reading.sample ? old.hits : (old?.met ? old.hits : 0) + 1;
      // One record per continuous qualifying streak, not an invented trading cycle.
      const signaled = reading.met && (old?.signaled === true || hits >= rule.config.confirmSamples);
      next[action] = { ...reading, hits, signaled };
      if (rule.state.mode === 'observe' && signaled && !old?.signaled) {
        rule.state.observations = push(rule.state.observations, { kind: 'signal', message: `${actionName(action)}条件本会触发；仅记录信号，未下单`, action, value: reading.value, threshold: action === 'open' ? rule.config.openThreshold : rule.config.closeThreshold, hits, bzAt: reading.bzAt, clAt: reading.clAt, revision: rule.revision });
        recorded = true;
      }
    }
    if (recorded) save(rule);
    observed.set(rule.id, next);
    return next;
  }

  // ---- live mode -----------------------------------------------------------------------------------------------------
  /** Rule state as it stands after an await: the same revision, still live and judging, or null (this try is dropped). */
  function unchanged(id: string, revision: number, phase: LiveState['phase']): Rule | null {
    const rule = find(id);
    return rule && rule.revision === revision && judging(rule) && rule.state.live.phase === phase && !invalid.has(id) ? rule : null;
  }
  /** After a rejection: a locked contract or another position on it waits, moved books count again, anything else is a failure (three disable). */
  function rejected(rule: Rule, action: RuleAction, step: string, error: unknown): void {
    const live = rule.state.live, code = error instanceof ContractError ? error.code : '';
    // A deposed writer must never mutate or overwrite oil-rules.sqlite (e.g. clearing live.blocked or writing retryAt).
    if (code === 'writer_lost') throw error;
    const text = `${actionName(action)}${step}未通过：${message(error)}`;
    // Refused for anything else: whatever blocked the rule before is not what stops it now.
    if (code !== 'implicit_reduce') live.blocked = null;
    // A locked contract says nothing about the rule: wait.
    if (code === 'symbol_locked') { live.retryAt = now() + RETRY_MS; event(rule.state, `${text}；等待 ${RETRY_MS / 1000} 秒，不计失败`); }
    // The platform's daily-loss breaker lasts until a person releases it: wait like a lock, with one record for the whole wait.
    else if (LOSS_BREAKER.has(code)) {
      live.retryAt = now() + RETRY_MS;
      const note = `${actionName(action)}未受理：${message(error)}；每 ${RETRY_MS / 1000} 秒重试，不计失败`;
      if (rule.state.events.at(-1)?.message !== note) event(rule.state, note);
    }
    // A one-way account holding the other side of this contract, e.g. the oil leg of a gold-oil job (docs/goldoil.md 2):
    // not the rule's failure, and it may last as long as that position does, so it waits without disabling (L110); the
    // note is written once while the reason stays the same, so a long wait does not push the rule's other events out.
    // Waiting BLOCKED_NOTIFY_MS in a row (refusals no more than blockedGapMs(confirmSamples) apart) writes one notice
    // for a person, handed to the service's notifier (notices()).
    else if (code === 'implicit_reduce') {
      const time = now();
      if (live.blocked && time - live.blocked.lastAt > blockedGapMs(rule.config.confirmSamples)) live.blocked = null;
      const fresh = !live.blocked, blocked = live.blocked ??= { since: time, lastAt: time, notice: null, notified: false };
      blocked.lastAt = time;
      live.retryAt = time + RETRY_MS;
      const other = rule.config.market === 'oil' ? '同合约有其他仓位（可能是金油任务）' : '同合约有其他仓位';
      const note = `${text}；${other}，等待 ${RETRY_MS / 1000} 秒，不计失败`;
      if (fresh || rule.state.events.at(-1)?.message !== note) event(rule.state, note);
      if (blocked.notice === null && time - blocked.since >= BLOCKED_NOTIFY_MS) {
        const minutes = Math.floor((time - blocked.since) / 60_000);
        const notice = `【${MARKET_LABELS[rule.config.market]}自动规则受阻】${ruleTitle(rule.config)}：${actionName(action)}已连续 ${minutes} 分钟被同合约反向仓位阻塞（${other}）；规则不停用，每 ${RETRY_MS / 1000} 秒重试，请核对该账户在交易所的仓位。最近一次：${message(error)}`;
        blocked.notice = notice;
        // Kept apart from the wait, so it is handed over even when the wait ends first (only noticeSent removes it).
        const key = noticeKey(rule.id, blocked.since);
        if (!rule.state.unsent.some(item => item.key === key)) rule.state.unsent = [...rule.state.unsent, { key, text: notice }].slice(-MAX_UNSENT);
        event(rule.state, `已连续 ${minutes} 分钟被同合约反向仓位阻塞，已生成通知交给通知队列；规则继续等待，不停用`);
      }
    }
    else if (RECOUNT.has(code)) event(rule.state, `${text}；重新计数，不计失败`);
    else {
      live.failures += 1;
      live.retryAt = now() + RETRY_MS;
      if (live.failures >= FAILURE_LIMIT) {
        live.enabled = false;
        live.reason = `连续 ${live.failures} 次失败，规则已停用：${message(error)}`;
        event(rule.state, `${text}；连续 ${live.failures} 次失败，规则已停用`);
      } else event(rule.state, `${text}；第 ${live.failures} 次失败，${RETRY_MS / 1000} 秒后再判断`);
    }
    save(rule);
  }
  /** Stops the rule and keeps what it holds for a person to check on the venue. */
  function toReview(rule: Rule, text: string): void {
    const live = rule.state.live;
    live.phase = 'review'; live.enabled = false; live.reason = text; live.blocked = null;
    event(rule.state, text);
    save(rule);
  }
  /** Gives back an open that never reached the venue (same Beijing day only). */
  const giveBack = (live: LiveState, day: string) => { if (live.opens.day === day && live.opens.count > 0) live.opens = { day, count: live.opens.count - 1 }; };

  /**
   * Calls the executor's confirm for the pending record. It is idempotent on the request id: a replay after a restart or an
   * unknown answer returns the job already created. A rejection before the job is written means none was created; any other
   * error leaves the pending record for the next round.
   */
  function submit(rule: Rule): void {
    const live = rule.state.live, pending = live.pending!;
    let result: ReturnType<RuleExecutor['confirm']>;
    try { result = executor!.confirm({ previewId: pending.previewId, requestId: pending.requestId, confirmLive: true }, ruleSession(rule.id)); }
    catch (error) {
      if (isWriterLost(error)) throw error;
      if (error instanceof ContractError && error.status < 500 && error.code !== 'request_reused') {
        live.phase = pending.action === 'open' ? 'idle' : 'holding';
        live.pending = null;
        if (pending.action === 'open') giveBack(live, pending.day);
        rejected(rule, pending.action, '确认', error);
        return;
      }
      if (error instanceof ContractError && error.code === 'request_reused') { toReview(rule, `${actionName(pending.action)}确认的请求编号被占用（${message(error)}）；规则已停用，请在执行进度核对后重置`); return; }
      // The same unknown answer every round is recorded once.
      const text = `${actionName(pending.action)}确认结果未知：${message(error)}；下一轮用同一请求编号核对，不会另发任务`;
      if (rule.state.events.at(-1)?.message !== text) { event(rule.state, text); save(rule); }
      throw error;
    }
    track(rule, result.job.id, `${result.duplicate ? '核对到' : '已确认'}${actionName(pending.action)}任务 ${result.job.id}，执行器正在执行`);
  }
  /** Moves the pending record to the job it created. */
  function track(rule: Rule, jobId: string, text: string): void {
    const live = rule.state.live, pending = live.pending!;
    live.job = { id: jobId, action: pending.action, at: pending.at, day: pending.day, accounts: pending.accounts } satisfies Tracked;
    live.pending = null; live.retryAt = null;
    event(rule.state, text);
    save(rule);
  }
  /**
   * A rule disabled with a pending record does not confirm again: it only looks up whether the executor already created the
   * job. Found, the job is followed to its end; not found, the order is dropped and nothing is sent.
   */
  function withdraw(rule: Rule): void {
    const live = rule.state.live, pending = live.pending!;
    let jobId: string | null;
    try { jobId = executor!.confirmedJob(pending.requestId, pending.previewId, ruleSession(rule.id)); }
    catch (error) {
      if (isWriterLost(error)) throw error;
      if (error instanceof ContractError && error.code === 'request_reused') { toReview(rule, `${actionName(pending.action)}确认的请求编号被占用（${message(error)}）；规则已停用，请在执行进度核对后重置`); return; }
      throw error;
    }
    if (jobId) { track(rule, jobId, `规则已停用；核对到停用前已建的${actionName(pending.action)}任务 ${jobId}，跟踪到结束`); return; }
    live.phase = pending.action === 'open' ? 'idle' : 'holding';
    live.pending = null;
    if (pending.action === 'open') giveBack(live, pending.day);
    event(rule.state, `规则已停用；待确认的${actionName(pending.action)}在执行器里没有任务，已放弃，不再下单`);
    save(rule);
  }

  /** Preview, recheck and confirm one open or close; the counts start again whatever happens. */
  async function trigger(rule: Rule, action: RuleAction, reading: Counted, booksNow: readonly BookRow[], stopped: () => boolean): Promise<void> {
    const id = rule.id, revision = rule.revision, phase = rule.state.live.phase;
    // Each leg's bound keeps the spread on the threshold for every batch of the job, not just the first (docs/hynix.md 8.2).
    const bounds = ruleBounds(rule.config, action, booksNow);
    if (!bounds) { hold(rule, `${actionName(action)}价格界限算不出（盘口不满足阈值），重新计数`); return; }
    hold(rule, `${actionName(action)}条件已满足，正在预览`);
    rule.state.observations = push(rule.state.observations, { kind: 'signal', message: `${actionName(action)}条件连续满足，预览下单`, action, value: reading.value, threshold: action === 'open' ? rule.config.openThreshold : rule.config.closeThreshold, hits: reading.hits, bzAt: reading.bzAt, clAt: reading.clAt, revision });
    save(rule);
    let plan: Awaited<ReturnType<RuleExecutor['preview']>>;
    try { plan = await executor!.preview(ruleIntent(rule.config, action, rule.state.live.held, bounds), ruleSession(id)); }
    catch (error) {
      if (isWriterLost(error)) throw error;
      const current = unchanged(id, revision, phase);
      if (current) rejected(current, action, '预览', error);
      if (find(id)) hold(rule, `${actionName(action)}预览未通过`);
      else { observed.delete(id); freshAfter.delete(id); }
      return;
    }
    // The page may have edited, disabled or deleted the rule while the preview read the venue: then this try is dropped
    // and the preview simply expires.
    const current = unchanged(id, revision, phase);
    if (!current || stopped()) {
      if (find(id)) hold(rule, `${actionName(action)}已处理，等待新盘口`);
      else { observed.delete(id); freshAfter.delete(id); }
      return;
    }
    hold(current, `${actionName(action)}已处理，等待新盘口`);
    const live = current.state.live, legs = planLegs(plan, current.config.market);
    // A preview that passes ends a wait on another position: one record, written with whatever this try saves next.
    if (live.blocked) {
      event(current.state, `同合约反向仓位阻塞已解除（持续约 ${Math.max(1, Math.round((now() - live.blocked.since) / 60_000))} 分钟），${actionName(action)}预览已通过，恢复正常判断`);
      live.blocked = null;
    }
    if (!legs) { rejected(current, action, '预览', new Error(`预览的两腿不是 ${RULE_LEGS[current.config.market].join('、')}`)); return; }
    const time = now(), day = beijingDay(time);
    // Recheck on the books the plan was priced on: the executor protects the price, this protects the threshold.
    const again = evaluateRule(current.config, action, planRows(current.config.venue, legs), time);
    if ('error' in again || !again.met) {
      event(current.state, `下单前复核未通过（${'error' in again ? again.error : `预览盘口${current.config.market === 'hynix' ? '溢价' : '价差'} ${spreadText(current.config.market, again.value)}，阈值 ${action === 'open' ? current.config.openThreshold : current.config.closeThreshold}`}），不下单，重新计数`);
      save(current);
      return;
    }
    if (action === 'close' && !current.state.live.held!.every((leg, index) => sameAccount(leg, legs[index]!))) {
      toReview(current, '平仓预览的执行账户或凭据版本与开仓时不同，没有向新账户平仓；规则已停用，请在交易所核对后重置');
      return;
    }
    if (action === 'open' && opensOn(live, day) >= current.config.maxOpensPerDay) { event(current.state, `今日已开仓 ${opensOn(live, day)} 次，达到上限，不下单`); save(current); return; }
    live.phase = action === 'open' ? 'opening' : 'closing';
    live.pending = { action, requestId: randomUUID(), previewId: plan.id, at: time, day, accounts: legs.map(leg => ({ accountKey: leg.accountKey, credentialVersion: leg.credentialVersion })) };
    if (action === 'open') live.opens = { day, count: opensOn(live, day) + 1 };
    const sizes = legs.map(leg => `${LEG_LABELS[leg.symbol] ?? leg.symbol} ${leg.quantity}`).join('、');
    event(current.state, `${actionName(action)}预览通过：${current.config.market === 'hynix' ? '溢价' : '价差'} ${spreadText(current.config.market, again.value)}，${sizes}${plan.barrels ? `（每腿 ${plan.barrels} 桶）` : ''}${plan.batches && plan.batches.length > 1 ? `，分 ${plan.batches.length} 批` : ''}${plan.notional ? `，两腿合计名义 ${plan.notional} USDT` : ''}；确认下单`);
    // Written before the confirm, so a restart in between replays the same request instead of sending another.
    save(current);
    submit(current);
  }

  /** Follows the rule's job to its end and moves the rule on from what it filled. */
  function follow(rule: Rule): void {
    assertWriter?.();
    const live = rule.state.live, tracked = live.job!;
    let job: ReturnType<RuleExecutor['jobView']>;
    try { job = executor!.jobView(tracked.id); }
    catch (error) {
      if (error instanceof ContractError && error.status === 404) { toReview(rule, `${actionName(tracked.action)}任务 ${tracked.id} 记录读不到；规则已停用，请在交易所核对后重置`); return; }
      throw error;
    }
    if (!isFinal(job.status)) { observed.set(rule.id, { note: `${actionName(tracked.action)}任务执行中` }); return; }
    const outcome = settleJob(job, tracked, live.held, rule.config);
    if (outcome.kind === 'review') { toReview(rule, outcome.message); return; }
    live.job = null;
    let text = outcome.message;
    if (outcome.kind === 'hold') { live.phase = 'holding'; live.held = outcome.held; live.failures = 0; }
    else if (outcome.kind === 'flat') { live.phase = 'idle'; live.held = null; live.failures = 0; }
    else {
      live.phase = tracked.action === 'open' ? 'idle' : 'holding';
      if (tracked.action === 'open') giveBack(live, tracked.day);
      // A job that ended on the threshold bound counts the samples again, like a preview refused for it: no wait, no failure.
      if (outcome.recount) { event(rule.state, text); save(rule); restart(rule.id); return; }
      live.retryAt = now() + RETRY_MS;
      // A job stopped from the page is a person stepping in: the rule stops too. A job the venue refused counts as a failure,
      // so a venue that keeps refusing disables the rule instead of being tried every minute.
      if (job.status === 'stopped') { live.enabled = false; live.reason = '任务被手动停止，规则已停用'; text += '；任务是手动停止的，规则已停用'; }
      else if (++live.failures >= FAILURE_LIMIT) { live.enabled = false; live.reason = `连续 ${live.failures} 次失败，规则已停用：${outcome.message.slice(0, 200)}`; text += `；连续 ${live.failures} 次失败，规则已停用`; }
      else text += `（第 ${live.failures} 次失败）`;
    }
    event(rule.state, text);
    save(rule);
    restart(rule.id);
  }

  async function liveStep(rule: Rule, current: readonly BookRow[], stopped: () => boolean): Promise<void> {
    const live = rule.state.live;
    // In review, stored order identities are evidence for the operator and account guard. They are never replayed.
    if (live.phase === 'review') { observed.delete(rule.id); return; }
    if ((live.pending || live.job || judging(rule)) && !executor) { hold(rule, '本服务没有接入执行器，实盘规则不能执行'); return; }
    if (live.pending) { if (live.enabled) submit(rule); else withdraw(rule); return; }
    if (live.job) { follow(rule); return; }
    if (!judging(rule)) { observed.delete(rule.id); return; }
    const time = now();
    if (live.retryAt !== null && time < live.retryAt) { hold(rule, `等待重试，${new Date(live.retryAt).toISOString().slice(11, 19)} UTC 后再判断`); return; }
    const action: RuleAction = live.phase === 'idle' ? 'open' : 'close';
    if (action === 'open' && opensOn(live, beijingDay(time)) >= rule.config.maxOpensPerDay) { hold(rule, `今日已开仓 ${opensOn(live, beijingDay(time))} 次，达到每日上限`); return; }
    const counts = countOn(rule, current, [action]);
    const reading = counts?.[action];
    if (reading && reading.hits >= rule.config.confirmSamples) await trigger(rule, action, reading, current, stopped);
  }

  let running: Promise<void> | null = null;
  async function round(stopped: () => boolean): Promise<void> {
    try { assertWriter?.(); }
    catch (error) { if (isWriterLost(error)) return; throw error; }
    const current = books(), active = new Set<string>();
    let cut = false;
    // One rule's failure (say a write) does not stop the others; the failures are thrown together for the loop's log.
    const failed: string[] = [];
    // Each rule is read again at its turn: an earlier rule's preview awaits, and the page may act on later ones meanwhile.
    for (const id of rows().map(rule => rule.id)) {
      // Stopping: abort after an in-flight preview (no confirm) and stop before starting later rules.
      if (stopped()) { cut = true; break; }
      const rule = find(id);
      if (!rule) continue;
      if (rule.state.observing || rule.state.mode === 'live') active.add(id);
      try {
        if (rule.state.mode === 'live') await liveStep(rule, current, stopped);
        else if (rule.state.observing) countOn(rule, current, ['open', 'close']);
      } catch (error) {
        if (isWriterLost(error)) { cut = true; break; }
        failed.push(`${ruleTitle(rule.config)}（${rule.id}）：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!cut) for (const id of observed.keys()) if (!active.has(id)) observed.delete(id);
    if (failed.length) throw new Error(failed.join('；'));
  }
  /**
   * Judges every active rule on the books just read; called after each market round. Rounds never overlap. `stopped` is
   * checked between rules and before confirm after awaiting a preview, so shutdown waits for one preview at most without sending.
   */
  function tick(stopped: () => boolean = () => false): Promise<void> {
    if (!running) running = round(stopped).finally(() => { running = null; });
    return running;
  }

  function readingView(reading: Counted | undefined, time: number) {
    if (!reading) return null;
    const stale = time - reading.at > QUOTE_MAX_AGE_MS;
    return { value: reading.value, met: reading.met && !stale, side: reading.side, hits: stale ? 0 : reading.hits, signaled: reading.signaled && !stale, at: reading.at, stale };
  }
  function liveView(live: LiveState, time: number) {
    const reviewing = live.phase === 'review';
    const references = reviewing ? [live.job && `任务 ${live.job.id}`, live.pending && `确认请求 ${live.pending.requestId}`].filter(Boolean).join('，') : '';
    return {
      enabled: live.enabled, phase: live.phase, phaseName: PHASE_NAMES[live.phase],
      held: live.held?.map(({ symbol, side, quantity, barrels }) => ({ symbol, side, quantity, barrels })) ?? null,
      pending: !reviewing && live.pending ? { action: live.pending.action, at: live.pending.at } : null,
      job: !reviewing && live.job ? { id: live.job.id, action: live.job.action, at: live.job.at } : null,
      opensToday: opensOn(live, beijingDay(time)), failures: live.failures, retryAt: live.retryAt !== null && live.retryAt > time ? live.retryAt : null,
      blocked: live.enabled && !reviewing && live.blocked ? { since: live.blocked.since, lastAt: live.blocked.lastAt, notified: live.blocked.notified } : null,
      reason: references ? `${live.reason ?? '规则待核对'}（${references}）` : live.reason,
    };
  }
  function ruleView(rule: Rule, time: number) {
    const seen = observed.get(rule.id), live = rule.state.mode === 'live';
    return {
      id: rule.id, revision: rule.revision, createdAt: rule.createdAt, title: ruleTitle(rule.config), mode: rule.state.mode, observing: rule.state.observing, config: rule.config,
      problem: invalid.get(rule.id) ?? null,
      observation: rule.state.observing || (live && (judging(rule) || busy(rule.state.live))) ? { open: readingView(seen?.open, time), close: readingView(seen?.close, time), note: seen ? seen.note : '等待读取盘口' } : null,
      live: live ? liveView(rule.state.live, time) : null,
      observations: rule.state.observations, events: rule.state.events,
    };
  }
  function view() {
    const time = now();
    return { available: true as const, liveAvailable: executor !== undefined, now: time, maxRules: MAX_RULES, quoteMaxAgeMs: QUOTE_MAX_AGE_MS, failureLimit: FAILURE_LIMIT, venues, rules: rows().map(rule => ruleView(rule, time)) };
  }
  function overviewView() {
    const version = Number((readDataVersion.get() as { data_version?: number } | undefined)?.data_version ?? -1);
    if (overviewCache && overviewCache.version === version && overviewCache.writeSeq === localWriteSeq) {
      return overviewCache.value;
    }
    const value = {
      available: true as const,
      rules: rows().map(rule => {
        const live = rule.state.mode === 'live' ? rule.state.live : null;
        const reviewing = live?.phase === 'review';
        return {
          id: rule.id,
          mode: rule.state.mode,
          config: { market: rule.config.market, venue: rule.config.venue },
          live: live ? {
            enabled: live.enabled,
            phase: live.phase,
            held: live.held !== null ? true : null,
            pending: !reviewing && live.pending ? true : null,
            job: !reviewing && live.job ? true : null,
            blocked: live.enabled && !reviewing && live.blocked
              ? { since: live.blocked.since, lastAt: live.blocked.lastAt, notified: live.blocked.notified }
              : null,
          } : null,
        };
      }),
    };
    overviewCache = { version, writeSeq: localWriteSeq, value };
    return value;
  }

  function create(body: unknown) {
    const raw = exactKeys(body, ['config'], ['observing']);
    const config = parseRuleConfig(raw.config, venues);
    if (raw.observing !== undefined && typeof raw.observing !== 'boolean') reject('invalid_value', '观察状态无效');
    const observing = raw.observing === true, id = randomUUID();
    // Only observe rules are created: live is entered with its own confirmation and a revision, so a resent create can never
    // add a live rule.
    const state: RuleState = { mode: 'observe', observing, live: idleLive(), events: [], observations: [], unsent: [] };
    event(state, '规则已创建（观察模式，不下单）');
    observation(state, observing ? '开始只观察，等待新盘口' : '观察规则已保存，尚未开始');
    withWriterTx(() => {
      if ((count.get() as { n: number }).n >= MAX_RULES) throw new ContractError(409, 'too_many_rules', `最多保存 ${MAX_RULES} 条自动规则`);
      insert.run(id, 0, now(), storedConfig(config), JSON.stringify(state));
    });
    bumpWrite();
    restart(id);
    return view();
  }
  function update(id: string, body: unknown) {
    const raw = exactKeys(body, ['revision', 'config']);
    const config = parseRuleConfig(raw.config, venues);
    withWriterTx(() => {
      const rule = ruleFor(id);
      checkRevision(rule, raw.revision);
      const live = rule.state.live;
      // Contracts, units and the held record all follow the market: a rule keeps the market it was created with.
      if (config.market !== rule.config.market) throw new ContractError(409, 'rule_market', '规则品种不能修改；请新建另一品种的规则');
      if (rule.state.mode === 'live') {
        if (busy(live)) throw new ContractError(409, 'rule_busy', '规则正在开仓或平仓，结束后再修改');
        // Size, thresholds and limits were confirmed when the rule was enabled: changing them takes a disable and a new enable.
        if (live.enabled) throw new ContractError(409, 'rule_enabled', '启用中的实盘规则请先停用再修改，改完重新启用确认');
        if (live.phase !== 'idle' && (config.venue !== rule.config.venue || config.direction !== rule.config.direction)) throw new ContractError(409, 'rule_holding', '规则持仓或待核对时不能修改交易所与方向');
      }
      event(rule.state, '规则参数已修改');
      if (rule.state.observing || judging(rule)) observation(rule.state, '规则参数已修改，连续次数已清零，等待新盘口');
      if (Number(write.run(rule.revision + 1, storedConfig(config), JSON.stringify(rule.state), id, rule.revision, rule.rawState).changes) === 0) {
        throw new ContractError(409, 'stale_revision', '规则已被更新，请刷新后重试');
      }
    });
    bumpWrite();
    invalid.delete(id);
    restart(id);
    return view();
  }
  function applyAction(id: string, action: string, raw: Record<string, unknown>, confirming: boolean) {
    const rule = ruleFor(id);
    checkRevision(rule, raw.revision);
    const state = rule.state, live = state.live, isLive = state.mode === 'live';
    const refuse = (code: string, text: string): never => { throw new ContractError(409, code, text); };
    if (confirming) {
      if (raw.confirmLive !== true) reject('confirm_required', '实盘规则须明确确认（confirmLive: true）');
      if (!executor) throw new ContractError(503, 'live_unavailable', '本服务没有接入执行器，不能启用实盘规则');
      if (invalid.has(id)) refuse('invalid_rule', invalid.get(id)!);
      if (!venues.includes(rule.config.venue)) refuse('venue_not_configured', `配置里没有 ${VENUE_NAMES[rule.config.venue]} 执行账户`);
    }
    if (action === 'delete') {
      if (isLive && (busy(live) || live.phase !== 'idle' || live.held)) refuse('rule_holding', '只有等待开仓且没有持仓的规则能删除');
      // Unsent blocked notices go with the rule: deleting it is a person acting on that very rule (only an idle one without a
      // position can be deleted), and a notice asking to check a rule that no longer exists has nothing left to act on.
      if (Number(remove.run(id, rule.revision, rule.rawState).changes) === 0) refuse('stale_revision', '规则已被更新，请刷新后重试');
      bumpWrite();
      return () => { observed.delete(id); freshAfter.delete(id); invalid.delete(id); };
    }
    if (action === 'start' || action === 'stop') {
      if (isLive) refuse('live_rule', '实盘规则请用启用或停用');
      if (action === 'start') {
        if (state.observing) refuse('already_observing', '规则已在观察中');
        if (invalid.has(id)) refuse('invalid_rule', invalid.get(id)!);
        state.observing = true;
        event(state, '开始只观察');
        observation(state, '开始只观察，连续次数已清零，等待新盘口');
      } else {
        if (!state.observing) refuse('not_observing', '规则没有在观察');
        state.observing = false;
        event(state, '已停止观察');
        observation(state, '观察已停止，连续次数已清零');
      }
    } else if (action === 'live') {
      if (isLive) refuse('already_live', '规则已是实盘模式');
      state.mode = 'live'; state.observing = false;
      // The day's opens survive a trip back to observe, so the daily limit cannot be cleared by switching modes.
      state.live = { ...idleLive(), enabled: true, opens: live.opens };
      event(state, '已转为实盘模式并启用：条件满足后会通过执行器下单');
      observation(state, '实盘启用，连续次数已清零，等待新盘口');
    } else if (action === 'enable') {
      if (!isLive) refuse('not_live', '观察规则请先转为实盘');
      if (live.enabled) refuse('already_enabled', '规则已启用');
      if (live.phase === 'review') refuse('rule_review', '规则待核对，请先在交易所核对后重置');
      live.enabled = true; live.failures = 0; live.retryAt = null; live.reason = null;
      event(state, '实盘规则已启用');
      if (judging(rule)) observation(state, '实盘启用，连续次数已清零，等待新盘口');
    } else if (action === 'disable') {
      if (!isLive) refuse('not_live', '观察规则请用停止观察');
      if (!live.enabled) refuse('not_enabled', '规则没有启用');
      live.enabled = false;
      event(state, busy(live) ? '实盘规则已停用；执行中的任务继续，结束后照常记录结果' : '实盘规则已停用');
    } else if (action === 'observe') {
      if (!isLive) refuse('not_live', '规则已是观察模式');
      if (live.enabled || busy(live) || live.phase !== 'idle' || live.held) refuse('rule_holding', '只有已停用、等待开仓且没有持仓的实盘规则能改回观察');
      state.mode = 'observe'; state.observing = false; state.live = { ...idleLive(), opens: live.opens };
      event(state, '已改回观察模式（未开始观察）');
    } else if (action === 'reset') {
      if (!isLive || (live.phase !== 'review' && live.phase !== 'holding') || busy(live)) refuse('not_resettable', '只有待核对或持仓中的实盘规则能重置');
      const was = PHASE_NAMES[live.phase];
      state.live = { ...idleLive(), opens: live.opens };
      event(state, `已从${was}重置为等待开仓（未启用）：规则不再记录之前的持仓，交易所上的仓位须已人工处理`);
    } else throw new ContractError(404, 'not_found', '自动规则操作不存在');
    if (Number(writeRevision.run(rule.revision + 1, JSON.stringify(state), id, rule.revision, rule.rawState).changes) === 0) {
      refuse('stale_revision', '规则已被更新，请刷新后重试');
    }
    bumpWrite();
    return () => restart(id);
  }

  function act(id: string, action: string, body: unknown, session?: string) {
    const confirming = action === 'live' || action === 'enable';
    const numbered = OIL_RULE_TRADE_OPERATIONS.some(operation => operation === action);
    const raw = exactKeys(body, ['revision'], [...(confirming ? ['confirmLive'] : []), ...(numbered ? ['requestId'] : [])]);
    if (raw.requestId === undefined) {
      const applied = withWriterTx(() => applyAction(id, action, raw, confirming));
      applied?.();
      return view();
    }
    const requestId = raw.requestId;
    if (!isExecutionRequestId(requestId)) return reject('request_id', '请求编号无效');
    if (!session) return reject('session', '需要登录', 401);
    if (confirming && raw.confirmLive !== true) reject('confirm_required', '实盘规则须明确确认（confirmLive: true）');
    if (!Number.isSafeInteger(raw.revision)) return reject('stale_revision', '规则版本无效，请刷新后重试', 409);
    const digest = commandDigest({ action, id, revision: raw.revision });
    let applied: (() => void) | undefined;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!selectReceipt(requestId, { action, session }, { digest, rule_id: id })) {
        assertWriter?.();
        db.prepare('INSERT INTO rule_trade_identities(request_id,action,digest,session,rule_id,accepted_at) VALUES (?,?,?,?,?,?)')
          .run(requestId, action, digest, session, id, now());
        applied = applyAction(id, action, raw, confirming);
        assertWriter?.();
      }
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      rethrowCommandWrite(error);
    }
    applied?.();
    return view();
  }

  const tradeRequests: TradeRequestStatusReader = {
    writePaths: [/^\/api\/oil\/rules\/[0-9a-f-]{36}\/(live|enable|disable|reset|delete)$/],
    operations: OIL_RULE_TRADE_OPERATIONS,
    read({ operation, requestId }, { subject }) {
      const prior = selectReceipt(requestId, { action: operation, session: subject });
      if (!prior) return { state: 'unknown' };
      const id = String(prior.rule_id), receipt = { acceptedAt: Number(prior.accepted_at), reference: { kind: 'spread-rule', id } };
      try {
        const current = find(id);
        const value = current ? ruleView(current, now()) : operation === 'delete' ? { id, deleted: true } : null;
        if (value) return { state: 'accepted', receipt, result: { state: 'available', value } };
      } catch { /* Keep the receipt when settings or business state have become unreadable. */ }
      return { state: 'accepted', receipt, result: { state: 'unavailable' } };
    },
  };

  /**
   * Blocked-rule notices not yet handed to the notifier, each keyed once per wait (the notifier sends a key once). Read from
   * each rule's unsent list, not its current wait, so a notice generated before the wait ended is still offered.
   */
  function notices(): { key: string; text: string }[] {
    return rows().flatMap(rule => rule.state.unsent.map(({ key, text }) => ({ key, text })));
  }
  /**
   * Marks a notice as taken by the notifier, once it is in the notifier's outbox: it leaves the unsent list, and the current
   * wait shows it handed over when it is that wait's notice. A write that loses to a page action keeps it unsent; the next
   * hand-over is dropped by the notifier's key.
   */
  function noticeSent(key: string): void {
    for (const rule of rows()) {
      const blocked = rule.state.live.blocked;
      const current = blocked !== null && blocked.notice !== null && !blocked.notified && noticeKey(rule.id, blocked.since) === key;
      if (!current && !rule.state.unsent.some(item => item.key === key)) continue;
      rule.state.unsent = rule.state.unsent.filter(item => item.key !== key);
      if (current) blocked.notified = true;
      const nextState = JSON.stringify(rule.state);
      withWriterTx(() => {
        writeState.run(nextState, rule.id, rule.revision, rule.rawState);
      });
      bumpWrite();
    }
  }
  return { view, overviewView, tick, create, update, act, tradeRequests, notices, noticeSent, checkHynixRebalance: (venue: Venue, key: string) => checkHynixRebalance(db, venue, key), close: () => db.close() };
}
export type OilRules = ReturnType<typeof createOilRules>;
