import { randomUUID } from 'node:crypto';
import { ContractError } from '../contracts.ts';
import Decimal from '../vendor/decimal.mjs';
import { clearIncidentRecoveryMeta, disarmAdl } from './adl-outcome.ts';
export { disarmAdl } from './adl-outcome.ts';
import { autoResumeJob } from './auto-resume.ts';
import type { Runtime } from './execution.ts';
import { isFlat, matchedPairPositions, requireOwned, requireTradingPair } from './guards.ts';
import { conflict, recordJoblessExecution, type Ledger } from './ledger.ts';
import type { Market, MarketFeed } from './market.ts';
import {
  accountLevFor, accountPosFor, activeOwnedSymbols, closeOrderSide, fxRateForCoin, isLegacyVenue, koreaPair, legacyKoruSymbol, ownedQtyFor, ownedSymbolMap,
  pairKey, quoteCoinOf, resolvePair, setOwnedSymbol,
} from './pair.ts';
import { emptyRebalanceState, hasRebalanceEvidence, resolvePendingRebalance, watchRebalanceEvidence } from './rebalance.ts';
import { AccountDataError, AdlPeerBusy, adlPositions, adlTerminalSnapshot, completeOpenOrderList, makerBase, OrderEvidence, OrderRejected, parseAdlOrder, ReadFailure, TerminalOpenOrdersError } from './client.ts';
import { classifyOpenOrders, STALE_SETTLED_OPEN_WINDOW_MS, type SettledOrder } from './rpi.ts';
import {
  checkAdlStep, hasAdlShares, observePortfolioAdl, outstandingAdlTime, portfolioAdlHistory, reportPortfolioAdl, sameAdlOrder as sameOrder,
  type AdlObservation,
} from './portfolio-adl.ts';
import { inwardPrice, limitOrderIssue } from './limit-orders.ts';
import { isMarketOrder, isTradingVenue, type Account, type AdlOrder, type AdlPhase, type AdlRank, type AdlSnapshot, type AdlView, type Intent, type Job, type Order, type PairConfig, type Venue } from './types.ts';

// Use integer step counts. Never round a quotient up through the neutral point.
const D = Decimal.clone({ precision: 320, rounding: Decimal.ROUND_DOWN });
const DAY = 86_400_000;
const RANK_LOG_INTERVAL = 1_800_000;

export const ADL_CLOCK_SKEW_MS = 1000;
export const ADL_START_WINDOW_MS = 90_000;
export const ADL_MAX_TOTAL_MS = 300_000;
export const ADL_MAX_ABS_MS = 360_000;
export const ADL_MERGE_HARD_ABS_MS = 600_000;
export const ADL_MAX_BATCHES = 100;
export const ADL_MAX_SPREAD_BPS = '100';
export const ADL_MAX_MARK_DEVIATION_BPS = '100';
export const ADL_TIERS = {
  1: { tier: 1 as const, maxImpactBps: '12', maxBatchNotionalUsd: '10000', bufferBps: '5', maxLimitFromBestBps: '20' },
  2: { tier: 2 as const, maxImpactBps: '25', maxBatchNotionalUsd: '20000', bufferBps: '8', maxLimitFromBestBps: '35' },
  3: { tier: 3 as const, maxImpactBps: '50', maxBatchNotionalUsd: '30000', bufferBps: '15', maxLimitFromBestBps: '65' },
} as const;
export type AdlTier = keyof typeof ADL_TIERS;
export const ADL_MAX_BATCH_NOTIONAL_USD = ADL_TIERS[3].maxBatchNotionalUsd;
export const ADL_MAX_IMPACT_BPS = ADL_TIERS[3].maxImpactBps;
export const ADL_DEPTH_TAKE_RATIO = '0.85';
export const ADL_MIN_DOUBLE_READ_GAP_MS = 150;
export const ADL_MAX_MERGED_EVENTS = 50;
export const ADL_SEEN_CAP = 500;
export const ADL_RESTART_MAX_GAP_MS = 30_000;
export const ADL_MAX_RESTART_RESUMES = 2;
export const ADL_MAX_TRANSIENT_RETRIES = 30;
export const ADL_MAX_LAG_RETRIES = 20;
export const ADL_MAX_ZERO_FILLS = 12;
export const ADL_MAX_PARTIAL_FILLS = 30;
export const ADL_MAX_STALE_OPEN_RETRIES = 8;
export const ADL_MAX_RECOVERIES_PER_PROGRESS = 30;
export const ADL_MAX_TOTAL_RECOVERIES = 150;
export const ADL_MAX_PENDING_RECOVERIES = 30;

export const ADL_TRANSIENT_BACKOFF_MS = [100, 200, 350, 500, 800, 1200, 2000, 3000] as const;
export const ADL_LAG_BACKOFF_MS = [100, 200, 350, 500, 800, 1200, 2000, 3000] as const;
export const ADL_ZERO_FILL_BACKOFF_MS = [80, 150, 250, 400, 700, 1200, 2000] as const;
export const ADL_PENDING_BACKOFF_MS = [100, 200, 350, 600, 1000, 1500, 2500, 4000] as const;
export const ADL_STALE_OPEN_BACKOFF_MS = [100, 200, 350, 500, 800, 1200] as const;
export const ADL_PARTIAL_BACKOFF_MS = 50;

const DECIMAL_RE = /^\d{1,30}(?:\.\d{1,36})?$/;

export type AdlStopReason =
  | 'unsupported' | 'rejected' | 'spread' | 'mark-dev' | 'depth'
  | 'dust' | 'notional-cap' | 'max-batches' | 'timeout' | 'partial'
  | 'cap' | 'zero-gap' | 'book' | 'stale-mark' | 'conflict' | 'manual-reconcile'
  | 'zero-fill' | 'double-adl' | 'lag-timeout' | 'transient-exhausted'
  | 'restart-limit';

export type AdlRetryKind = 'transient' | 'lag' | 'merge' | 'stale-open';

export type AdlArmPositions = Record<string, { identity: string; updated: number; closed?: true }>;

class AdlStopError extends Error {
  readonly stopReason: AdlStopReason;
  constructor(stopReason: AdlStopReason, message: string) {
    super(message);
    this.stopReason = stopReason;
  }
}

class AdlRetryError extends Error {
  readonly reason: AdlStopReason;
  readonly kind: AdlRetryKind;
  readonly phase: AdlPhase;
  readonly minDelayMs?: number;
  constructor(reason: AdlStopReason, message: string, phase: AdlPhase = 'waiting-book', kind: AdlRetryKind = 'transient', minDelayMs?: number) {
    super(message);
    this.reason = reason;
    this.kind = kind;
    this.phase = phase;
    this.minDelayMs = minDelayMs;
  }
}

const positiveDec = (raw: string | null | undefined): Decimal | null => {
  if (typeof raw !== 'string' || !DECIMAL_RE.test(raw)) return null;
  try {
    const val = new D(raw);
    return val.isFinite() && val.gt(0) ? val : null;
  } catch { return null; }
};

const isTransientReadError = (err: unknown): err is ReadFailure =>
  err instanceof ReadFailure && err.transient && !err.auth;

const NETWORK_ERR_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE',
  'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);
const errCodeOf = (err: unknown): string | undefined =>
  typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
const isTransientNetworkError = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  const code = errCodeOf(err) ?? errCodeOf(err.cause);
  if (code && NETWORK_ERR_CODES.has(code)) return true;
  return err instanceof TypeError && /fetch|network/i.test(err.message);
};

const ladderDelay = (ladder: readonly number[], attempt: number) =>
  ladder[Math.min(ladder.length - 1, Math.max(0, attempt - 1))]!;

type Incident = NonNullable<AdlView['incident']>;

export interface AdlRecoveryState {
  phase: AdlPhase;
  totalRecoveries: number;
  progressRecoveries?: number;
  transientStreak: number;
  lagStreak: number;
  staleOpenStreak?: number;
  zeroFillStreak: number;
  partialStreak: number;
  currentTier?: AdlTier;
  restarts: number;
  lastHeartbeatAt: number;
  nextRetryAt?: number;
  lastReason?: string;
  postCheckRequired?: boolean;
  lastOrderAt?: number;
  lastFilledAt?: number;
  lastBatchBaseOwned?: string;
  lastBatchTargetSymbol?: string;
  lastBatchOutcome?: 'full' | 'partial' | 'zero';
  lastBatchFilled?: string;
  ordinaryFill?: { symbol: string; at: number };
  restartPendingVerify?: boolean;
}

export interface AdlState {
  arm?: {
    since: number; job: string; pair: string; positions: AdlArmPositions; index: boolean;
    /** 仅用户在开仓停止并核清后重新确认时写入，旧授权不能越过停止。 */
    afterStop?: true;
    /** 仅新版开启确认允许空闲保护在重启后重核。旧授权没有此项。 */
    idle?: { uid: string; binding: string; checkedAt: number; restoredAt?: number };
  };
  restartNote?: string;
  seen: AdlOrder[];
  event?: AdlOrder;
  mergedEvents?: AdlOrder[];
  appliedEventIds?: string[];
  queuedEvents?: AdlOrder[];
  incident?: Incident;
  attempts?: number;
  fillAt?: number;
  batchStartedAt?: number;
  initialHitPrior?: string;
  initialTargetHeld?: string;
  reducedTotal?: string;
  batchesDone?: number;
  recovery?: AdlRecoveryState;
  slippage?: { reference: string; cost: string } | null;
}

export function ensureAdlRecovery(adl: AdlState, now: number): AdlRecoveryState {
  return adl.recovery ??= {
    phase: 'verifying',
    totalRecoveries: 0,
    progressRecoveries: 0,
    transientStreak: 0,
    lagStreak: 0,
    staleOpenStreak: 0,
    zeroFillStreak: 0,
    partialStreak: 0,
    restarts: 0,
    lastHeartbeatAt: now,
  };
}

function recordAdlExecutions(draft: Ledger, events: readonly (AdlOrder & { sourceFilled?: string })[], venue: Venue) {
  for (const ev of events) {
    recordJoblessExecution(draft, {
      id: ev.id,
      text: 'cx-adl-' + randomUUID(),
      venue,
      symbol: ev.symbol,
      side: ev.side,
      qty: ev.filled,
      filled: ev.filled,
      price: '',
      average: null,
      reduceOnly: true,
      orderType: 'MARKET',
      status: 'FILLED',
      terminal: true,
      at: ev.at,
    }, { scopeSuffixId: ev.sourceFilled !== undefined });
  }
}

// Keep the original event ID bound to pending intents, but never extend time
// budgets when REST discovers an earlier fill after the first WS report.
function earliestAdlAt(adl: AdlState): number {
  let at = adl.event?.at ?? 0;
  for (const ev of adl.mergedEvents ?? []) at = Math.min(at, ev.at);
  for (const ev of adl.queuedEvents ?? []) at = Math.min(at, ev.at);
  return at;
}

export function adlAbsDeadline(adl: AdlState): number {
  const baseAt = earliestAdlAt(adl);
  const mergedCount = (adl.mergedEvents?.length ?? (adl.event ? 1 : 0)) + (adl.queuedEvents?.length ?? 0);
  return baseAt + (mergedCount > 1 ? ADL_MERGE_HARD_ABS_MS : ADL_MAX_ABS_MS);
}

export function adlHardDeadline(adl: AdlState): number {
  const abs = adlAbsDeadline(adl);
  if (adl.batchStartedAt !== undefined) {
    return Math.min(abs, adl.batchStartedAt + ADL_MAX_TOTAL_MS);
  }
  return abs;
}

export function adlFirstDeadline(adl: AdlState): number {
  return Math.min(adlHardDeadline(adl), earliestAdlAt(adl) + ADL_START_WINDOW_MS);
}

function activeMergedEvents(adl: AdlState): AdlOrder[] {
  if (adl.mergedEvents?.length) return adl.mergedEvents;
  return adl.event ? [adl.event] : [];
}

function syncIncidentRecovery(adl: AdlState, rec: AdlRecoveryState) {
  if (!adl.incident) return;
  adl.incident.phase = rec.phase;
  adl.incident.retryCount = rec.totalRecoveries;
  adl.incident.maxRetries = ADL_MAX_TOTAL_RECOVERIES;
  if (rec.nextRetryAt !== undefined) adl.incident.nextRetryAt = rec.nextRetryAt;
  else delete adl.incident.nextRetryAt;
  if (rec.lastReason) adl.incident.lastRetryReason = rec.lastReason;
  else delete adl.incident.lastRetryReason;
  const mergedCount = activeMergedEvents(adl).length + (adl.queuedEvents?.length ?? 0);
  if (mergedCount > 1) adl.incident.mergedEvents = mergedCount;
  else delete adl.incident.mergedEvents;
  adl.incident.notionalCapUsd = ADL_MAX_BATCH_NOTIONAL_USD;
}

function stoppedOpen(job: Job) {
  // 停止时末批恰好达标，postMatchedStatus 会优先归为 completed。
  return job.plan.action === 'open' && (job.status === 'stopped' || (job.status === 'completed' && job.stopRequested === true));
}

function canProtectJob(job: Job, arm: NonNullable<AdlState['arm']>) {
  if (arm.afterStop === true) return stoppedOpen(job);
  // 通用批次被 ADL 自己打断时也可能落为 stopped。人工停止会另置 stopRequested 并撤权。
  return !job.stopRequested && (job.status === 'paused' || job.status === 'completed' || job.status === 'stopped');
}

function validPendingAdlIntent(intent: Intent) {
  return intent.reduceOnly === true && intent.tif === 'IOC'
    && (isMarketOrder(intent) || (intent.orderType ?? 'LIMIT') === 'LIMIT');
}

export function evaluateAdlRestart(s: Ledger, now: number, autoResume: boolean): { action: 'none' | 'resume' | 'disarm'; message?: string; stopReason?: AdlStopReason } {
  const adl = s.adl;
  if (!adl?.arm) return { action: 'none' };
  const status = adl.incident?.status;
  if (status !== 'checking' && status !== 'pending') {
    return { action: 'disarm', message: '服务已重启，请核查 ADL 和对侧持仓' };
  }
  if (!autoResume) {
    return { action: 'disarm', message: '服务重启已禁用自动续接，请核查 ADL 和对侧持仓', stopReason: 'restart-limit' };
  }
  const event = adl.event, arm = adl.arm, j = s.job, p = s.activePair;
  if (!event || !j || !p || !s.binding || pairKey(p) !== arm.pair || pairKey(resolvePair(j.plan)) !== arm.pair ||
      arm.job !== j.id || (koreaPair(p) && !!s.rebalance?.config.indexTarget !== arm.index)) {
    return { action: 'disarm', message: '重启后账户或组合授权变化，已停批请人工核对', stopReason: 'conflict' };
  }
  if (!canProtectJob(j, arm) || s.rebalance?.config.enabled ||
      j.pending || j.ioc || j.pendingHedge || j.hedgeCheck ||
      s.pendingConflict || s.pendingIdentityConflict || s.iocEvidence?.pendingConflict || s.iocEvidence?.pendingIdentityConflict ||
      s.leverage || s.dividendPosition || j.plan.dividendMandate) {
    return { action: 'disarm', message: '重启后存在任务冲突或未决委托，已停批请人工核对', stopReason: 'conflict' };
  }
  const pending = s.rebalance?.pending;
  if (pending && (pending.adlOrderId !== event.id || pending.conflict || !validPendingAdlIntent(pending.intent))) {
    return { action: 'disarm', message: '重启后保护单存在冲突或归属不符，已停批请人工核对', stopReason: 'conflict' };
  }
  const lastBeat = adl.recovery?.lastHeartbeatAt ?? adl.batchStartedAt ?? earliestAdlAt(adl);
  if (!Number.isSafeInteger(lastBeat) || now < lastBeat || now - lastBeat > ADL_RESTART_MAX_GAP_MS) {
    return { action: 'disarm', message: '服务重启间隔超过 ' + (ADL_RESTART_MAX_GAP_MS / 1000) + ' 秒自动续接窗口，已停批请人工核对', stopReason: 'restart-limit' };
  }
  if ((adl.recovery?.restarts ?? 0) >= ADL_MAX_RESTART_RESUMES) {
    return { action: 'disarm', message: '本轮已达最大重启自动续接次数（' + ADL_MAX_RESTART_RESUMES + ' 次），已停批请人工核对', stopReason: 'restart-limit' };
  }
  const firstBatch = (adl.batchesDone ?? 0) === 0 && !pending;
  if (firstBatch && now - earliestAdlAt(adl) >= ADL_START_WINDOW_MS) {
    return { action: 'disarm', message: '重启后已超出 ADL 首单准入窗口，已停批请人工核对', stopReason: 'timeout' };
  }
  if (now >= adlHardDeadline(adl)) {
    return { action: 'disarm', message: '重启后已超出 ADL 安全硬超时窗口，已停批请人工核对', stopReason: 'timeout' };
  }
  return { action: 'resume' };
}

export function applyAdlRestart(s: Ledger, now: number, autoResume: boolean) {
  const decision = evaluateAdlRestart(s, now, autoResume);
  if (decision.action === 'none') return;
  if (decision.action === 'disarm') {
    const previous = s.adl;
    if (previous?.arm && !previous.arm.idle && (!previous.incident || previous.incident.status === 'done')) {
      previous.restartNote = '旧授权未包含空闲重启恢复，请重新确认开启自动只减';
    } else if (previous?.arm?.idle && previous.incident?.status === 'review') {
      previous.restartNote = '上次 ADL 仍需人工核对，重启后未恢复自动只减';
    }
    disarmAdl(s, decision.message ?? '服务已重启，请核查 ADL 和对侧持仓', decision.stopReason);
    return;
  }
  const adl = s.adl!;
  const rec = ensureAdlRecovery(adl, now);
  rec.restarts += 1;
  rec.totalRecoveries += 1;
  rec.progressRecoveries = (rec.progressRecoveries ?? 0) + 1;
  rec.restartPendingVerify = true;
  rec.lastHeartbeatAt = now;
  rec.nextRetryAt = now;
  rec.phase = s.rebalance?.pending ? 'reconciling-pending' : 'restarting';
  rec.lastReason = s.rebalance?.pending
    ? '短时重启已恢复，正在先按原号核清在途保护单'
    : '短时重启已恢复，正在重核 ADL 历史与双腿实仓';
  syncIncidentRecovery(adl, rec);
  if (adl.incident) {
    adl.incident.message = rec.lastReason;
    delete adl.incident.stopReason;
  }
}

function ready(s: Ledger, continuingAdl = false, allowFlat = false) {
  if (s.leverage) throw conflict('请先核清原单和两腿归属持仓');
  return reviewPair(s, continuingAdl, allowFlat);
}

function reviewPair(s: Ledger, continuingAdl: boolean, allowFlat: boolean) {
  const j = s.job, p = s.activePair;
  if (!j || !p || !s.binding || s.inBatch || j.pending || j.ioc || j.pendingHedge || j.hedgeCheck ||
      s.pendingConflict || s.pendingIdentityConflict || s.iocEvidence?.pendingConflict || s.iocEvidence?.pendingIdentityConflict || s.rebalance?.pending ||
      s.dividendPosition || j.plan.dividendMandate || pairKey(resolvePair(j.plan)) !== pairKey(p)) {
    throw conflict('请先核清原单和两腿归属持仓');
  }
  const owned = ownedSymbolMap(s.owned, s.ownedBySymbol);
  if (!continuingAdl) {
    if (!matchedPairPositions(owned, p) || isFlat(s.owned, s.ownedBySymbol)) {
      throw conflict('请先核清原单和两腿归属持仓');
    }
  } else {
    for (const [sym, raw] of Object.entries(owned)) {
      if (sym !== p.legA.symbol && sym !== p.legB.symbol && !new D(raw).isZero()) {
        throw conflict('请先核清原单和两腿归属持仓');
      }
    }
    const legA = new D(owned[p.legA.symbol] ?? '0'), legB = new D(owned[p.legB.symbol] ?? '0');
    const okSign = (leg: typeof p.legA, qty: Decimal) => leg.side === 'LONG' ? qty.gte(0) : qty.lte(0);
    if (!okSign(p.legA, legA) || !okSign(p.legB, legB) || (!allowFlat && legA.isZero() && legB.isZero())) {
      throw conflict('请先核清原单和两腿归属持仓');
    }
  }
  requireTradingPair(p);
  return p;
}

function requireArmable(s: Ledger, account: Account, now: number) {
  const pair = ready(s);
  const job = s.job!;
  const allowed = stoppedOpen(job) || (!job.stopRequested && (job.status === 'running' || job.status === 'completed' ||
    (job.status === 'paused' && job.plan.action === 'open' && !autoResumeJob(s))));
  if ((job.plan.exit && job.status === 'running') || !allowed || s.adl?.incident?.status === 'checking' || s.adl?.incident?.status === 'pending') {
    throw conflict('请先核清原单和两腿归属持仓');
  }
  requireOwned(s, account, now);
  return pair;
}

export function armAdl(s: Ledger, snapshot: AdlSnapshot, now: number, idleHistoryAt?: number) {
  const pair = requireArmable(s, snapshot.account, now);
  const job = s.job!;
  const positions: AdlArmPositions = {};
  for (const { symbol } of [pair.legA, pair.legB]) {
    const pos = snapshot.positions[symbol];
    if (!pos?.identity || !Number.isSafeInteger(pos.updated) || pos.updated > now + ADL_CLOCK_SKEW_MS) {
      throw conflict('持仓身份或时间不完整，无法开启 ADL 保护');
    }
    positions[symbol] = { ...pos };
  }
  if (job.status !== 'running') delete job.autoResume;
  (s.adl ??= { seen: [] }).arm = { since: now, job: job.id, pair: pairKey(pair), positions,
    ...(stoppedOpen(job) ? { afterStop: true } : {}),
    ...(idleHistoryAt !== undefined ? { idle: { uid: s.binding!.uid, binding: s.bindingVersion, checkedAt: idleHistoryAt } } : {}),
    index: koreaPair(pair) && !!s.rebalance?.config.indexTarget };
  delete s.adl.restartNote;
}

export function selectAdlTier(opts?: {
  zeroFillStreak?: number;
  partialStreak?: number;
  batchesDone?: number;
  elapsedFraction?: number;
  floorTier?: AdlTier;
}): AdlTier {
  const z = opts?.zeroFillStreak ?? 0;
  const p = opts?.partialStreak ?? 0;
  const remBatches = ADL_MAX_BATCHES - (opts?.batchesDone ?? 0);
  const frac = opts?.elapsedFraction ?? 0;
  let tier: AdlTier = 1;
  if (z >= 3 || p >= 4 || frac >= 0.65 || remBatches <= 15) tier = 3;
  else if (z >= 1 || p >= 2 || frac >= 0.35) tier = 2;
  const floor = opts?.floorTier ?? 1;
  if (floor === 3 || tier === 3) return 3;
  if (floor === 2 || tier === 2) return 2;
  return 1;
}

function adlQuote(target: PairConfig['legA'], q: Market['gate'], account: Account, feed: MarketFeed, now: number) {
  const rule = q.rule;
  const fresh = (at: number, age: number) => Number.isSafeInteger(at) && at > 0 && now >= at - ADL_CLOCK_SKEW_MS && now < at + age;
  if (rule?.supportCross === false) {
    throw new AdlStopError('unsupported', '对侧合约不支持全仓模式，已停批转人工');
  }
  if (q.halted || q.error || q.bookUnavailable || !rule ||
      !fresh(q.at, 3000) || !fresh(q.ruleAt, 30_000) || feed.isBookCurrent?.(q) === false) {
    throw new AdlRetryError('book', '对侧盘口或规则短暂不可用，等待短时恢复', 'waiting-book');
  }
  if (!isTradingVenue(target.venue)) {
    throw new AdlStopError('unsupported', '对侧场所不支持实盘保护限价只减，已停批转人工');
  }
  const step = positiveDec(rule.step), minQty = positiveDec(rule.min), tick = positiveDec(rule.tick);
  const maxLimit = positiveDec(rule.maxLimit);
  if (!step || !minQty || !tick || !maxLimit) {
    throw new AdlStopError('unsupported', '对侧合约不支持限价只减或缺少有效单笔上限，已停批转人工');
  }
  const targetMark = positiveDec(q.mark);
  const targetFx = positiveDec(fxRateForCoin(quoteCoinOf(target.symbol), account.assetPrices));
  if (!targetMark || !targetFx || !fresh(q.markAt, 12_000) || feed.isMarkCurrent?.(q) === false) {
    throw new AdlRetryError('stale-mark', '对侧标记价或计价币汇率短暂缺失或过期，等待短时恢复', 'waiting-book');
  }
  return { target, q, step, minQty, maxLimit, tick, targetMark, targetFx };
}

function adlRatio(pair: PairConfig, quotes: Market, account: Account, feed: MarketFeed, now: number, index: boolean) {
  const fresh = (at: number, age: number) => Number.isSafeInteger(at) && at > 0 && now >= at - ADL_CLOCK_SKEW_MS && now < at + age;
  // k = numerator / denominator units of B per unit of A.
  let numerator = new D(pair.navQtyRatio ?? pair.indexQtyRatio ?? pair.ratio), denominator = new D(1);
  if (index || (pair.ratioMode === 'notional' && !pair.navQtyRatio && !pair.indexQtyRatio)) {
    const price = (leg: typeof pair.legA, quote: Market['gate']) => {
      const fx = index ? '1' : fxRateForCoin(quoteCoinOf(leg.symbol), account.assetPrices);
      const value = index ? quote.indexPrice : quote.mark;
      if (!fx || !value || !new D(value).gt(0) || !fresh(quote.markAt, 12_000) ||
          feed.isMarkCurrent?.(quote) === false) {
        throw new AdlRetryError('stale-mark', '配比估值短暂过期，等待短时恢复', 'waiting-book');
      }
      return new D(value).mul(fx);
    };
    if (Math.abs(quotes.gate.markAt - quotes.short.markAt) > 2000) {
      throw new AdlRetryError('stale-mark', '两腿估值短暂不同步，等待短时恢复', 'waiting-book');
    }
    numerator = numerator.mul(price(pair.legA, quotes.gate));
    denominator = price(pair.legB, quotes.short);
  }
  return { numerator, denominator };
}

function adlBatchSize(
  input: ReturnType<typeof adlQuote>,
  totalStep: Decimal,
  opts?: { maxBatchNotionalUsd?: string; startTier?: AdlTier; fixedTier?: boolean },
) {
  const { target, q, step, minQty, maxLimit, tick, targetMark, targetFx } = input;
  const side = closeOrderSide(target.side), buy = side === 'BUY';
  const levels = buy ? q.asks : q.bids;
  const bestRaw = buy ? q.ask : q.bid;
  if (!bestRaw || !levels[0] || !q.bid || !q.ask) {
    throw new AdlRetryError('book', '盘口短暂真空或不可用，等待短时恢复', 'waiting-book');
  }
  const bid = positiveDec(q.bid), ask = positiveDec(q.ask), best = positiveDec(bestRaw);
  if (!bid || !ask || !best || bid.gte(ask) || !best.eq(levels[0][0])) {
    throw new AdlRetryError('book', '盘口短暂真空或异常，等待短时恢复', 'waiting-book');
  }
  const mid = bid.plus(ask).div(2);
  if (ask.minus(bid).div(mid).gt(new D(ADL_MAX_SPREAD_BPS).div(10_000))) {
    throw new AdlRetryError('spread', '盘口点差短暂超过 ' + ADL_MAX_SPREAD_BPS + ' bp 护栏，等待回落', 'waiting-book');
  }
  const maxMarkDev = new D(ADL_MAX_MARK_DEVIATION_BPS).div(10_000);
  if (best.minus(targetMark).abs().div(targetMark).gt(maxMarkDev)) {
    throw new AdlRetryError('mark-dev', '盘口最优价短暂偏离标记价超过 ' + ADL_MAX_MARK_DEVIATION_BPS + ' bp 护栏，等待回落', 'waiting-book');
  }
  const maxLimitQty = maxLimit.div(step).floor().mul(step);
  if (!maxLimitQty.gt(0)) {
    throw new AdlStopError('unsupported', '对侧合约限价单上限小于最小步长，已停批转人工');
  }
  const minOrder = minQty.div(step).ceil().mul(step);
  if (maxLimitQty.lt(minOrder)) {
    throw new AdlStopError('unsupported', '对侧合约限价单上限低于最小下单量，已停批转人工');
  }
  if (totalStep.lt(minOrder)) {
    throw new AdlStopError('dust', '剩余可减数量低于合约最小下单量，已停批请人工处理');
  }
  const startTier: AdlTier = opts?.startTier ?? 1;
  const maxTier: AdlTier = opts?.fixedTier ? startTier : 3;
  for (let t = startTier; t <= maxTier; t++) {
    const cfg = ADL_TIERS[t as AdlTier];
    const notionalCap = new D(opts?.maxBatchNotionalUsd ?? cfg.maxBatchNotionalUsd);
    const worstBest = buy ? best.mul(new D(1).plus(new D(cfg.maxLimitFromBestBps).div(10_000))) : best;
    const maxNotionalQty = notionalCap.div(D.max(worstBest, targetMark).mul(targetFx)).div(step).floor().mul(step);
    if (!maxNotionalQty.gt(0)) {
      if (t < maxTier) continue;
      throw new AdlStopError('notional-cap', '单步长名义额超过单批 ' + notionalCap.toFixed() + ' USD 护栏上限，已停批转人工');
    }
    // Lighter 的原生单笔上限按 USDC 而非 USD 计。买入按保护价上界，卖出按买一封顶。
    const limits = q.venue === 'LIGHTER' ? q.bookSpec?.lighter : undefined;
    const nativeQty = limits ? new D(limits.maxQuote).divToInt(worstBest.mul(step)).mul(step) : maxLimitQty;
    const maxSingle = D.min(totalStep, maxLimitQty, maxNotionalQty, nativeQty);
    if (maxSingle.lt(minOrder)) {
      if (t < maxTier) continue;
      throw new AdlStopError('notional-cap', '受单笔限价或名义上限约束，单批数量低于合约最小下单量，已停批转人工');
    }
    let qty = maxSingle;
    // Shrink the penultimate batch so the remainder stays at or above the exchange minimum.
    if (totalStep.gt(maxSingle)) {
      const rem = totalStep.minus(maxSingle);
      if (rem.gt(0) && rem.lt(minOrder)) {
        const shrunk = totalStep.minus(minOrder).div(step).floor().mul(step);
        if (shrunk.gte(minOrder)) qty = shrunk;
      }
    }
    const maxImpact = new D(cfg.maxImpactBps).div(10_000);
    let depth = new D(0), worst = best;
    const levelWalk: { depth: Decimal; worst: Decimal }[] = [];
    for (const [px, size] of levels) {
      const price = positiveDec(px), qtyAt = positiveDec(size);
      if (!price || !qtyAt || !price.mod(tick).isZero()) break;
      const impact = (buy ? price.minus(best) : best.minus(price)).div(best);
      const markDev = price.minus(targetMark).abs().div(targetMark);
      if ((buy ? price.lt(worst) : price.gt(worst)) || impact.gt(maxImpact) || markDev.gt(maxMarkDev)) break;
      depth = depth.plus(qtyAt);
      worst = price;
      levelWalk.push({ depth, worst });
      if (depth.gte(qty)) break;
    }
    const rawSafeDepth = depth.div(step).floor().mul(step);
    let depthShrunk = false;
    if (rawSafeDepth.lt(qty)) {
      if (rawSafeDepth.lt(minOrder)) {
        if (t < maxTier) continue;
        throw new AdlRetryError('depth', '护栏内可见盘口深度不足最小下单量（冲击限 ' + cfg.maxImpactBps + ' bp），等待回补', 'waiting-book');
      }
      const safe85 = depth.mul(ADL_DEPTH_TAKE_RATIO).div(step).floor().mul(step);
      qty = safe85.gte(minOrder) ? D.min(qty, safe85) : rawSafeDepth;
      depthShrunk = true;
      const remAfterDepth = totalStep.minus(qty);
      if (remAfterDepth.gt(0) && remAfterDepth.lt(minOrder)) {
        const shrunk = totalStep.minus(minOrder).div(step).floor().mul(step);
        if (shrunk.gte(minOrder) && shrunk.lte(rawSafeDepth)) {
          qty = shrunk;
        } else if (t < maxTier) {
          continue;
        } else {
          throw new AdlRetryError('depth', '当前安全深度缩批后会留碎余量，等待深度回补', 'waiting-book');
        }
      }
      const matched = levelWalk.find(l => l.depth.gte(qty));
      worst = matched ? matched.worst : best;
    }
    const buf = new D(cfg.bufferBps).div(10_000);
    const bestCap = buy
      ? best.mul(new D(1).plus(new D(cfg.maxLimitFromBestBps).div(10_000)))
      : best.mul(new D(1).minus(new D(cfg.maxLimitFromBestBps).div(10_000)));
    const markCap = buy
      ? targetMark.mul(new D(1).plus(maxMarkDev))
      : targetMark.mul(new D(1).minus(maxMarkDev));
    let limitPrice: Decimal;
    if (buy) {
      const buffered = D.max(worst.mul(new D(1).plus(buf)), worst.plus(tick));
      limitPrice = D.min(buffered, bestCap, markCap).div(tick).floor().mul(tick);
      if (limitPrice.lt(worst)) limitPrice = worst;
    } else {
      const rawMin = worst.mul(new D(1).minus(buf));
      const tickMin = worst.minus(tick);
      const buffered = D.min(rawMin, tickMin.gt(0) ? tickMin : rawMin);
      limitPrice = D.max(buffered, bestCap, markCap).div(tick).ceil().mul(tick);
      if (limitPrice.gt(worst)) limitPrice = worst;
    }
    limitPrice = inwardPrice(q, limitPrice, side === 'BUY');
    if (!limitPrice.gt(0) || !limitPrice.mod(tick).isZero() || (side === 'BUY' ? limitPrice.lt(worst) : limitPrice.gt(worst))) {
      throw new AdlRetryError('book', '保护限价计算无效，等待盘口刷新', 'waiting-book');
    }
    const issue = limitOrderIssue(q, qty.toFixed(), limitPrice.toFixed(), true, side);
    if (issue) throw new AdlStopError('unsupported', issue);
    return { side, qty, worst, best, limitPrice, tier: cfg.tier, depthShrunk, minOrder };
  }
  throw new AdlRetryError('depth', '护栏内可见盘口深度不足，等待回补', 'waiting-book');
}

export function adlReduction(pair: PairConfig, before: Ledger, after: Ledger, event: AdlOrder,
  account: Account, quotes: Market, feed: MarketFeed, now: number, index: boolean,
  opts?: {
    cumulativeReduced?: string; initialHitPrior?: string; initialTargetHeld?: string;
    maxBatchNotionalUsd?: string; totalAdlFilled?: string; startTier?: AdlTier; fixedTier?: boolean;
  }) {
  const aHit = event.symbol === pair.legA.symbol;
  const hit = aHit ? pair.legA : pair.legB;
  const target = aHit ? pair.legB : pair.legA;
  const q = aHit ? quotes.short : quotes.gate;
  if (hit.symbol !== event.symbol || closeOrderSide(hit.side) !== event.side ||
      quotes.gate.symbol !== pair.legA.symbol || quotes.short.symbol !== pair.legB.symbol ||
      q.venue !== target.venue) {
    throw new AdlStopError('conflict', '对侧合约或方向与授权不符，已停批请人工核对');
  }
  const input = adlQuote(target, q, account, feed, now);
  const { step, minQty, maxLimit } = input;
  const { numerator, denominator } = adlRatio(pair, quotes, account, feed, now, index);
  const mul = aHit ? numerator : denominator, div = aHit ? denominator : numerator;
  const held = new D(ownedQtyFor(after, target.symbol)).abs();
  const remaining = new D(ownedQtyFor(after, hit.symbol)).abs();
  const initialHitPrior = new D(opts?.initialHitPrior ?? ownedQtyFor(before, hit.symbol)).abs();
  const initialTargetHeld = new D(opts?.initialTargetHeld ?? ownedQtyFor(after, target.symbol)).abs();
  const cumulativeReduced = new D(opts?.cumulativeReduced ?? '0');
  const totalAdlFilled = new D(opts?.totalAdlFilled ?? event.filled);
  if (!initialHitPrior.gt(0) || cumulativeReduced.lt(0) || !totalAdlFilled.gt(0)) {
    throw new AdlStopError('conflict', 'ADL 拆批基准无效，已停批请人工核对');
  }
  const gap = held.mul(div).minus(remaining.mul(mul));
  const eventRem = D.max(0, totalAdlFilled.mul(mul).minus(cumulativeReduced.mul(div)));
  const propRem = D.max(0, initialTargetHeld.mul(totalAdlFilled).minus(cumulativeReduced.mul(initialHitPrior)));
  const cap = D.min(gap, eventRem, held.mul(div));
  if (!cap.gt(0) || !propRem.gt(0)) {
    throw new AdlStopError('zero-gap', cumulativeReduced.gt(0) ? '剩余需减敞口已归零，已停批请核对两腿实仓' : '可减数量不足');
  }
  const totalCount = D.min(cap.divToInt(step.mul(div)), propRem.divToInt(step.mul(initialHitPrior)));
  const totalStep = totalCount.mul(step);
  if (!totalStep.gt(0) || totalStep.gt(held) || totalStep.mul(div).gt(cap) || totalStep.mul(initialHitPrior).gt(propRem)) {
    throw new AdlStopError('dust', '剩余可减数量不足最小步长，已停批请人工处理');
  }
  const { side, qty, worst, best, limitPrice, tier, depthShrunk } = adlBatchSize(input, totalStep, {
    maxBatchNotionalUsd: opts?.maxBatchNotionalUsd,
    startTier: opts?.startTier,
    fixedTier: opts?.fixedTier,
  });
  if (!qty.gt(0) || qty.lt(minQty) || qty.gt(maxLimit) || qty.gt(held) ||
      qty.mul(div).gt(cap) || qty.mul(initialHitPrior).gt(propRem)) {
    throw new AdlStopError('dust', '可减数量不符合合约规则或护栏上限，已停批请人工处理');
  }
  return { target, side, qty: qty.toFixed(), price: limitPrice.toFixed(), tier, worst: worst.toFixed(), best: best.toFixed(),
    exact: qty.mul(div).eq(gap), moreBatches: totalStep.gt(qty), remainingAfter: totalStep.minus(qty).toFixed(),
    depthShrunk };
}

// Display only. Never turn a position difference or a depth estimate into an order.
function adlEstimates(s: Ledger, account: Account, quotes: Market, feed: MarketFeed, now: number):
    Pick<AdlView, 'capacity' | 'exposure'> {
  const pair = s.activePair, adl = s.adl;
  if (!pair || s.inBatch || s.rebalance?.pending || s.job?.pending || s.job?.pendingHedge || s.job?.ioc ||
      quotes.gate.symbol !== pair.legA.symbol || quotes.short.symbol !== pair.legB.symbol ||
      quotes.gate.venue !== pair.legA.venue || quotes.short.venue !== pair.legB.venue) return {};
  // A fresh HTTP request may still contain the pre-event account. Manual
  // review provides no evidence that the old owned amounts are still valid.
  if (adl?.incident?.status === 'review' && !adl.arm) return {};
  let basis = s;
  if (adl?.incident?.status === 'checking' && adl.event) {
    const all = [...activeMergedEvents(adl), ...(adl.queuedEvents ?? [])];
    if (account.at < Math.max(maxEventAtOf(all), adl.fillAt ?? 0)) return {};
    const applied = new Set(adl.appliedEventIds ?? ((adl.batchesDone ?? 0) ? [adl.event.id] : []));
    const delta = new D(totalFilledOf(all.filter(ev => !applied.has(ev.id))));
    if (delta.gt(0)) {
      basis = structuredClone(s);
      const held = new D(ownedQtyFor(s, adl.event.symbol));
      if (held.abs().lt(delta) || adl.event.side !== (held.gt(0) ? 'SELL' : 'BUY')) return {};
      setOwnedSymbol(basis, adl.event.symbol, held.plus(held.gt(0) ? delta.neg() : delta).toFixed());
    }
  }
  if (adl?.arm && makerBase(account)) {
    const positions = adlPositions(account, s.binding?.uid, [pair.legA.symbol, pair.legB.symbol]);
    const checks: { symbol: string; at: number }[] = [];
    if (adl.incident?.status === 'checking' && adl.event) {
      checks.push({ symbol: adl.event.symbol, at: maxEventAtOf([...activeMergedEvents(adl), ...(adl.queuedEvents ?? [])]) });
      if (adl.fillAt && adl.incident.target) checks.push({ symbol: adl.incident.target, at: adl.fillAt });
    }
    validatePositions(adl.arm, { account, positions }, basis, checks, now);
  } else {
    requireOwned(basis, account, now);
  }
  const capacity: NonNullable<AdlView['capacity']> = [];
  const legs = [pair.legA, pair.legB] as const;
  const amounts = legs.map(leg => new D(ownedQtyFor(basis, leg.symbol)));
  if (legs.some((leg, i) => leg.side === 'LONG' ? amounts[i]!.lt(0) : amounts[i]!.gt(0))) return {};
  for (const [i, leg] of legs.entries()) {
    const q = i ? quotes.short : quotes.gate;
    const held = amounts[i]!.abs();
    if (held.isZero()) continue;
    try {
      const input = adlQuote(leg, q, account, feed, now);
      const total = held.divToInt(input.step).mul(input.step);
      const { qty, minOrder } = adlBatchSize(input, total, { startTier: 1 });
      const count = total.div(qty).ceil();
      const batches = total.eq(held) && minOrder.mul(count).lte(total) ? count.toFixed() : undefined;
      capacity.push({ symbol: leg.symbol, qty: qty.toFixed(), batches,
        validUntil: Math.min(account.at + 6000, q.at + 3000, q.ruleAt + 30_000, q.markAt + 12_000) });
    } catch { /* A stale or blocked book provides no capacity estimate. */ }
  }
  const index = adl?.arm?.index ?? (koreaPair(pair) && !!s.rebalance?.config.indexTarget);
  const { numerator, denominator } = adlRatio(pair, quotes, account, feed, now, index);
  const diff = amounts[0]!.abs().mul(numerator).minus(amounts[1]!.abs().mul(denominator));
  const leg = diff.gt(0) ? pair.legA : pair.legB;
  const q = diff.gt(0) ? quotes.gate : quotes.short;
  const qty = diff.abs().div(diff.gt(0) ? numerator : denominator);
  const mark = positiveDec(q.mark), fx = positiveDec(fxRateForCoin(quoteCoinOf(leg.symbol), account.assetPrices));
  const markOk = mark && fx && !q.error && !q.halted && now >= q.markAt - 1000 && now < q.markAt + 12_000 &&
    feed.isMarkCurrent?.(q) !== false;
  const usd = markOk ? qty.mul(mark).mul(fx).toFixed() : undefined;
  const priced = index || (pair.ratioMode === 'notional' && !pair.navQtyRatio && !pair.indexQtyRatio);
  const validUntil = Math.min(account.at + 6000, markOk ? q.markAt + 12_000 : Infinity,
    priced ? Math.min(quotes.gate.markAt, quotes.short.markAt) + 12_000 : Infinity);
  return { capacity, exposure: { symbol: leg.symbol, qty: qty.toFixed(), usd, validUntil } };
}

class PositionLag extends Error {
  readonly positions: AdlSnapshot['positions'];
  readonly detail: string;
  constructor(positions: AdlSnapshot['positions'], detail = '仓位快照尚未反映成交') {
    super(detail);
    this.positions = positions;
    this.detail = detail;
  }
}

function mergePriorPositions(prior: AdlArmPositions, observed: AdlSnapshot['positions']): AdlArmPositions {
  const merged: AdlArmPositions = {};
  for (const [key, prev] of Object.entries(prior)) {
    const pos = observed[key];
    merged[key] = pos ? { ...pos } : { ...prev, closed: true };
  }
  return merged;
}

function advanceArmPositions(target: AdlArmPositions, observed: AdlSnapshot['positions']) {
  for (const key of Object.keys(target)) {
    const pos = observed[key];
    target[key] = pos ? { ...pos } : { ...target[key]!, closed: true };
  }
}

function hasNewlyAbsentLeg(prior: AdlArmPositions, observed: AdlSnapshot['positions']): boolean {
  return Object.entries(prior).some(([key, prev]) => !prev.closed && !observed[key]);
}

function validatePositions(arm: NonNullable<AdlState['arm']>, snapshot: AdlSnapshot, expected: Ledger,
  checks: readonly { symbol: string; at: number }[], now: number, lagFallback?: Ledger) {
  for (const [key, previous] of Object.entries(arm.positions)) {
    const pos = snapshot.positions[key];
    const expectedZero = new D(ownedQtyFor(expected, key)).isZero();
    const observedZero = new D(accountPosFor(snapshot.account, key)).isZero();
    if (!pos) {
      if (!expectedZero || !observedZero) throw conflict('仓位身份或成交时间待核');
      continue;
    }
    if (previous.closed) {
      if (!expectedZero || !observedZero || pos.identity !== previous.identity ||
          !Number.isSafeInteger(pos.updated) || pos.updated < previous.updated ||
          pos.updated > now + ADL_CLOCK_SKEW_MS) {
        throw conflict('仓位身份或成交时间待核');
      }
      continue;
    }
    if (pos.identity !== previous.identity || !Number.isSafeInteger(pos.updated) ||
        pos.updated < previous.updated || pos.updated > now + ADL_CLOCK_SKEW_MS) {
      throw conflict('仓位身份或成交时间待核');
    }
  }
  for (const { symbol, at } of checks) {
    const changed = snapshot.positions[symbol];
    if (!changed) {
      const expectedZero = new D(ownedQtyFor(expected, symbol)).isZero();
      const observedZero = new D(accountPosFor(snapshot.account, symbol)).isZero();
      if (!expectedZero || !observedZero) throw conflict('仓位身份或成交时间待核');
      if (snapshot.account.at < at - ADL_CLOCK_SKEW_MS) {
        if (lagFallback) {
          requireOwned(lagFallback, snapshot.account, now);
          throw new PositionLag(snapshot.positions, '仓位快照尚未反映成交');
        }
        throw conflict('仓位尚未反映成交');
      }
      continue;
    }
    if (changed.updated < at) {
      if (lagFallback) {
        requireOwned(lagFallback, snapshot.account, now);
        throw new PositionLag(snapshot.positions, '仓位快照尚未反映成交');
      }
      throw conflict('仓位尚未反映成交');
    }
  }
  requireOwned(expected, snapshot.account, now);
}

type AdlArm = NonNullable<AdlState['arm']>;

export class IdleAdlHistoryError extends Error {
  constructor(missing: boolean) {
    super(missing ? '重启复核发现 ADL 原号缺失或不符，未恢复自动只减，请人工核对原号和双腿持仓'
      : '停机期间发现新的 ADL 成交，未恢复自动只减，请人工核对原号和双腿持仓');
  }
}

// Called before markRestart can turn a running job into a paused one.
// The returned value is only a candidate. applyAdlRestart removes the live
// grant from the ledger before the UID lock or any network reads are awaited.
export function idleAdlCandidate(s: Ledger, autoResume: boolean) {
  const adl = s.adl, arm = adl?.arm;
  if (!autoResume || !arm?.idle || !s.job || s.job.status === 'running' || s.rebalance?.pending ||
      s.inBatch || (adl?.incident && adl.incident.status !== 'done')) return;
  return arm;
}

function coversKnownAdl(adl: AdlState, symbols: string[], createdAt: number, orders: AdlOrder[], from: number, to: number) {
  const start = Math.max(from, createdAt);
  return [...adl.seen, ...activeMergedEvents(adl)].every(old =>
    old.created < start || old.created > to || !symbols.includes(old.symbol) || orders.some(o => sameOrder(o, old)));
}

/** Revalidate an idle grant without consuming or resetting an incident's restart budget. */
export async function verifyIdleAdl(rt: Runtime, arm: AdlArm, guard: () => void,
  checkClose: (pair: PairConfig) => void): Promise<AdlArm> {
  const { book, now } = rt;
  const s = book.state, job = s.job, idle = arm.idle!;
  const pair = ready(s);
  const symbols = [pair.legA.symbol, pair.legB.symbol];
  const started = now();
  if (!job || !s.adl || s.adl.arm || s.adl.queuedEvents?.length || s.adl.recovery?.postCheckRequired ||
      s.adl.recovery?.restartPendingVerify || s.rebalance?.config.enabled || autoResumeJob(s) ||
      !canProtectJob(job, arm) || stoppedOpen(job) !== !!arm.afterStop ||
      (job.status === 'paused' && job.plan.action !== 'open') ||
      idle.uid !== s.binding!.uid || idle.binding !== s.bindingVersion || arm.job !== job.id ||
      arm.pair !== pairKey(pair) || arm.index !== (koreaPair(pair) && !!s.rebalance?.config.indexTarget) ||
      !Number.isSafeInteger(arm.since) || arm.since <= 0 || !Number.isSafeInteger(idle.checkedAt) ||
      idle.checkedAt <= 0 || arm.since - idle.checkedAt >= 10_000 || Math.max(arm.since, idle.checkedAt) > started ||
      (s.adl.incident?.completedAt ?? 0) > started || !Number.isSafeInteger(job.createdAt) || job.createdAt > arm.since ||
      Object.keys(arm.positions).length !== 2 || symbols.some(sym => {
        const p = arm.positions[sym];
        return !p?.identity || p.closed || !Number.isSafeInteger(p.updated) || p.updated <= 0 || p.updated > started + ADL_CLOCK_SKEW_MS;
      })) throw conflict('ADL 空闲授权与当前账户、任务或持仓不符');
  guard();
  checkClose(pair);
  const api = rt.client();
  let last = started;
  const current = () => {
    guard();
    const t = now();
    if (t < last) throw conflict('ADL 重启复核时间回退');
    last = t;
    return t;
  };
  const relevant = (o: AdlOrder) => symbols.includes(o.symbol) && o.created >= job.createdAt;
  const seen = s.adl.seen.filter(relevant);
  const history = async (from: number, to: number) => {
    const rows = await api.adlOrders!(from, to, symbols);
    current();
    const orders = portfolioAdlHistory(book, rows);
    if (!coversKnownAdl(s.adl!, symbols, job.createdAt, orders, from, to)) {
      throw new IdleAdlHistoryError(true);
    }
    if (orders.some(o => relevant(o) && !seen.some(old => sameOrder(o, old)))) {
      throw new IdleAdlHistoryError(false);
    }
  };
  // The signed endpoint accepts at most one day per request. Overlap the
  // boundary so an order created exactly at the cutoff cannot be missed, and
  // tolerate up to ADL_CLOCK_SKEW_MS exchange clock lead without advancing idle.checkedAt past local time.
  const firstTo = started + ADL_CLOCK_SKEW_MS;
  const firstFrom = firstTo - DAY;
  let cursor = idle.checkedAt;
  while (cursor < firstFrom) {
    const end = Math.min(cursor + DAY, firstFrom);
    await history(cursor, end);
    cursor = end;
  }
  await history(firstFrom, firstTo);
  const firstRead = last;
  const first = await api.adlAccount!();
  validatePositions(arm, first, s, [], current());
  await rt.pause(300);
  const checked = current();
  const secondTo = checked + ADL_CLOCK_SKEW_MS;
  const secondFrom = secondTo - DAY;
  await history(secondFrom, secondTo);
  const secondRead = last;
  const second = await api.adlAccount!();
  const verified = current();
  validatePositions({ ...arm, positions: first.positions }, second, s, [], verified);
  if (first.account.at < firstRead || second.account.at < secondRead || checked - started > DAY ||
      second.account.at - first.account.at < 250 || verified - checked >= 10_000 ||
      !first.account.positionVersion || first.account.positionVersion !== second.account.positionVersion) {
    throw conflict('ADL 重启复核缺少新鲜的双读持仓');
  }
  checkClose(pair);
  const positions: AdlArmPositions = {};
  for (const sym of symbols) positions[sym] = { ...second.positions[sym]! };
  // The account response cannot advance history coverage. Keep that gap
  // queryable even if we restart again before the next normal scan.
  return { ...arm, positions, since: verified, idle: { ...idle, checkedAt: checked, restoredAt: verified } };
}

function applyRetryBudget(s: Ledger, err: AdlRetryError, now: number, readBackoffMs = 0):
  { exhausted: false; delayMs: number } | { exhausted: true; stopReason: AdlStopReason; message: string } {
  const adl = s.adl!;
  const rec = ensureAdlRecovery(adl, now);
  rec.lastHeartbeatAt = now;
  const absDeadline = adlAbsDeadline(adl);
  if (adl.batchStartedAt !== undefined && now - adl.batchStartedAt >= ADL_MAX_TOTAL_MS) {
    return { exhausted: true, stopReason: 'timeout', message: '拆批保护限价只减超出总耗时上限（' + (ADL_MAX_TOTAL_MS / 1000) + ' 秒），已停批请人工处理' };
  }
  if (now >= absDeadline) {
    return { exhausted: true, stopReason: 'timeout', message: '拆批保护限价只减超出事件绝对窗口，已停批请人工处理' };
  }
  if ((adl.batchesDone ?? 0) === 0 && adl.event && now - earliestAdlAt(adl) >= ADL_START_WINDOW_MS) {
    return { exhausted: true, stopReason: 'timeout', message: 'ADL 事件已超出 ' + (ADL_START_WINDOW_MS / 1000) + ' 秒首单准入窗口，未发保护单，请人工处理' };
  }
  const progressRecoveries = rec.progressRecoveries ?? 0;
  if (progressRecoveries >= ADL_MAX_RECOVERIES_PER_PROGRESS) {
    return { exhausted: true, stopReason: err.kind === 'lag' || err.kind === 'stale-open' ? 'lag-timeout' : 'transient-exhausted',
      message: '无新成交下自动恢复次数已达上限（' + ADL_MAX_RECOVERIES_PER_PROGRESS + ' 次），已停批请人工核对' };
  }
  if (rec.totalRecoveries >= ADL_MAX_TOTAL_RECOVERIES) {
    return { exhausted: true, stopReason: err.kind === 'lag' || err.kind === 'stale-open' ? 'lag-timeout' : 'transient-exhausted',
      message: '本轮自动恢复总次数已达上限（' + ADL_MAX_TOTAL_RECOVERIES + ' 次），已停批请人工核对' };
  }
  rec.totalRecoveries += 1;
  rec.progressRecoveries = progressRecoveries + 1;
  rec.phase = err.phase;
  rec.lastReason = err.message;
  let delayMs = 200;
  if (err.kind === 'lag') {
    rec.lagStreak += 1;
    if (rec.lagStreak >= ADL_MAX_LAG_RETRIES) {
      return { exhausted: true, stopReason: 'lag-timeout',
        message: 'L054 持仓快照连续滞后达上限（' + ADL_MAX_LAG_RETRIES + ' 次），已停批请人工核对' };
    }
    delayMs = ladderDelay(ADL_LAG_BACKOFF_MS, rec.lagStreak);
  } else if (err.kind === 'stale-open') {
    rec.staleOpenStreak = (rec.staleOpenStreak ?? 0) + 1;
    if (rec.staleOpenStreak >= ADL_MAX_STALE_OPEN_RETRIES) {
      return { exhausted: true, stopReason: 'lag-timeout',
        message: '已结清保护单滞留挂单列表达上限（' + ADL_MAX_STALE_OPEN_RETRIES + ' 次），已停批请人工核对' };
    }
    delayMs = ladderDelay(ADL_STALE_OPEN_BACKOFF_MS, rec.staleOpenStreak);
  } else if (err.kind === 'merge') {
    delayMs = 0;
  } else {
    rec.transientStreak += 1;
    if (rec.transientStreak >= ADL_MAX_TRANSIENT_RETRIES) {
      const stopReason = err.reason === 'conflict' ? 'transient-exhausted' : err.reason;
      return { exhausted: true, stopReason,
        message: err.message + '（已连续重试 ' + ADL_MAX_TRANSIENT_RETRIES + ' 次），已停批请人工核对' };
    }
    delayMs = ladderDelay(ADL_TRANSIENT_BACKOFF_MS, rec.transientStreak);
  }
  if (err.minDelayMs !== undefined) delayMs = Math.max(delayMs, err.minDelayMs);
  if (readBackoffMs > 0) delayMs = Math.max(delayMs, readBackoffMs);
  rec.nextRetryAt = now + delayMs;
  syncIncidentRecovery(adl, rec);
  if (adl.incident) {
    delete adl.incident.stopReason;
    delete adl.incident.currentBatchQty;
    adl.incident.status = 'checking';
    adl.incident.message = err.message + (delayMs > 0 ? '（' + (delayMs / 1000).toFixed(2).replace(/\.?0+$/, '') + 's 后自动复核）' : '');
  }
  return { exhausted: false, delayMs };
}

function totalFilledOf(events: readonly AdlOrder[]): string {
  let sum = new D(0);
  for (const ev of events) sum = sum.plus(ev.filled);
  return sum.toFixed();
}

function maxEventAtOf(events: readonly AdlOrder[]): number {
  let max = 0;
  for (const ev of events) if (ev.at > max) max = ev.at;
  return max;
}

function mergeSeen(existing: AdlOrder[], incoming: AdlOrder[], keepIds: Set<string>, cutoff: number): AdlOrder[] {
  const fresh = [...existing.filter(o => o.created >= cutoff || keepIds.has(o.id)), ...incoming];
  const dedup: AdlOrder[] = [];
  const used = new Set<string>();
  for (let i = fresh.length - 1; i >= 0; i--) {
    const o = fresh[i]!;
    const k = o.id + '|' + o.symbol + '|' + o.side + '|' + o.at + '|' + o.created + '|' + new D(o.filled).toFixed();
    if (used.has(k)) continue;
    used.add(k);
    dedup.push(o);
  }
  dedup.reverse();
  if (dedup.length <= ADL_SEEN_CAP) return dedup;
  const pinned = dedup.filter(o => keepIds.has(o.id));
  const others = dedup.filter(o => !keepIds.has(o.id));
  const keepOthers = Math.max(0, ADL_SEEN_CAP - pinned.length);
  return [...(keepOthers > 0 ? others.slice(-keepOthers) : []), ...pinned];
}

type ConfirmLeverage = (pending: NonNullable<Ledger['leverage']>, account: Account) => void;

export async function protectAdl(
  rt: Runtime,
  checkClose: (pair: PairConfig) => void,
  opts?: {
    settledOrders?: Map<string, SettledOrder>;
    onSettled?: (order: Order, at: number) => void;
    onHistory?: (list: AdlOrder[]) => void;
    confirmLeverage?: ConfirmLeverage;
  },
): Promise<boolean> {
  const { book, now } = rt;
  const api = rt.client();
  const readBackoffMs = () => {
    try { return Math.max(0, api.readBackoff?.() ?? 0); }
    catch { return 0; }
  };
  const buildSettledMap = (tNow: number): Map<string, SettledOrder> => {
    const map = new Map<string, SettledOrder>();
    if (opts?.settledOrders) {
      for (const [orderId, record] of opts.settledOrders) {
        if (tNow >= record.settledAt && tNow - record.settledAt <= STALE_SETTLED_OPEN_WINDOW_MS) {
          map.set(orderId, record);
        } else if (tNow - record.settledAt > STALE_SETTLED_OPEN_WINDOW_MS) {
          opts.settledOrders.delete(orderId);
        }
      }
    }
    const lastOrders = book.state.job?.lastOrders;
    if (lastOrders?.length) {
      for (const o of lastOrders) {
        if (!o.terminal || !o.id || !o.text) continue;
        if (tNow + ADL_CLOCK_SKEW_MS < o.at || tNow - o.at > STALE_SETTLED_OPEN_WINDOW_MS) continue;
        if (!map.has(o.id)) map.set(o.id, { order: o, settledAt: Math.min(tNow, o.at) });
      }
    }
    return map;
  };
  const verifyStalePositions = (snap: AdlSnapshot, priorArm: NonNullable<AdlState['arm']>, pair: PairConfig) => {
    const tNow = now();
    if (snap.account.uid !== book.state.binding?.uid || snap.account.at > tNow + ADL_CLOCK_SKEW_MS) {
      throw new AdlStopError('conflict', '挂单滞留同轮账户身份或时间异常，已停批请人工核对');
    }
    const trackedSet = new Set([pair.legA.symbol, pair.legB.symbol]);
    for (const [sym, rawQty] of Object.entries(snap.account.positionsBySymbol ?? {})) {
      if (!trackedSet.has(sym) && !new D(rawQty).isZero()) {
        throw new AdlStopError('conflict', '挂单滞留同轮检测到外部持仓，已停批请人工核对');
      }
    }
    for (const sym of [pair.legA.symbol, pair.legB.symbol]) {
      const prior = priorArm.positions[sym];
      if (!prior) continue;
      const live = snap.positions[sym];
      const liveQty = new D(accountPosFor(snap.account, sym));
      if (prior.closed) {
        if (!liveQty.isZero() || (live && (live.identity !== prior.identity ||
            !Number.isSafeInteger(live.updated) || live.updated < prior.updated || live.updated > tNow + ADL_CLOCK_SKEW_MS))) {
          throw new AdlStopError('conflict', '挂单滞留同轮检测到已平仓腿重开或身份变化，已停批请人工核对');
        }
        continue;
      }
      if (live) {
        if (live.identity !== prior.identity || !Number.isSafeInteger(live.updated) ||
            live.updated < prior.updated || live.updated > tNow + ADL_CLOCK_SKEW_MS) {
          throw new AdlStopError('conflict', '挂单滞留同轮检测到持仓换号或时间异常，已停批请人工核对');
        }
      } else if (!liveQty.isZero()) {
        throw new AdlStopError('conflict', '挂单滞留同轮检测到非零持仓缺行，已停批请人工核对');
      }
    }
  };
  async function readAdlAccount(transientMsg: string, priorArm: NonNullable<AdlState['arm']>, pair: PairConfig): Promise<AdlSnapshot> {
    const settled = buildSettledMap(now());
    try {
      const snap = await api.adlAccount!({ skipLeverage: !book.state.leverage, allowStaleOpen: settled.size > 0 });
      if (snap.account.openOrders.length > 0) {
        if (completeOpenOrderList(snap.account.openOrders)) {
          const cls = classifyOpenOrders(snap.account.openOrders, null, null, settled, now());
          if (cls === 'stale-settled') {
            verifyStalePositions(snap, priorArm, pair);
            throw new AdlRetryError('conflict', '已结清保护单仍短暂滞留在挂单列表，正在短退避重读', 'waiting-lag', 'stale-open');
          }
        }
        throw new AdlStopError('conflict', '检测到活动挂单，已停批请人工核对');
      }
      return snap;
    } catch (err) {
      if (err instanceof AdlRetryError || err instanceof AdlStopError) throw err;
      if (err instanceof TerminalOpenOrdersError) {
        const staleSnap = adlTerminalSnapshot(err);
        if (err.uid === book.state.binding?.uid && err.openOrders.length > 0 &&
            completeOpenOrderList(err.openOrders) && staleSnap) {
          const cls = classifyOpenOrders(err.openOrders, null, null, buildSettledMap(now()), now());
          if (cls === 'stale-settled') {
            verifyStalePositions(staleSnap, priorArm, pair);
            throw new AdlRetryError('conflict', '已结清保护单仍短暂滞留在挂单列表，正在短退避重读', 'waiting-lag', 'stale-open');
          }
        }
        throw new AdlStopError('conflict', '检测到活动挂单或挂单终态矛盾，已停批请人工核对');
      }
      if (isTransientReadError(err)) {
        throw new AdlRetryError('book', transientMsg, 'waiting-lag', 'lag');
      }
      throw err;
    }
  }
  const needBothMarksFor = (pair: PairConfig, index: boolean) =>
    index || (pair.ratioMode === 'notional' && !pair.navQtyRatio && !pair.indexQtyRatio);
  async function readAdlQuotes(pair: PairConfig, targetLeg: 'legA' | 'legB', needBothMarks: boolean): Promise<Market> {
    try {
      return rt.market.readAdlPair
        ? await rt.market.readAdlPair(pair, targetLeg, needBothMarks)
        : await rt.market.readPair!(pair, true);
    } catch (err) {
      if (err instanceof AdlStopError || err instanceof AdlRetryError || err instanceof AccountDataError || err instanceof ContractError) {
        throw err;
      }
      if (err instanceof ReadFailure) {
        if (err.transient && !err.auth) {
          throw new AdlRetryError('book', '盘口行情读取短暂异常，正在短退避重读', 'waiting-book', 'transient');
        }
        throw err;
      }
      if (isTransientNetworkError(err)) {
        throw new AdlRetryError('book', '盘口行情读取短暂异常，正在短退避重读', 'waiting-book', 'transient');
      }
      throw err;
    }
  }
  let steadyBatch = false;
  while (true) {
    let before = book.state, revision = book.revision;
    const fence = rt.killFence?.();
    const adl = before.adl, arm = adl?.arm, event = adl?.event;
    if (!arm || !event || adl.incident?.status !== 'checking') return true;
    const batchesDone = adl.batchesDone ?? 0;
    const cumulativeReduced = adl.reducedTotal ?? '0';
    const batchStartedAt = adl.batchStartedAt ?? now();
    const firstBatch = batchesDone === 0;
    const rec = adl.recovery;
    const postCheckRequired = Boolean(rec?.postCheckRequired);
    // Consume partial/zero batch outcome once for both inline and background pending recovery.
    if (rec?.lastBatchOutcome === 'zero' || rec?.lastBatchOutcome === 'partial') {
      steadyBatch = false;
      const isZero = rec.lastBatchOutcome === 'zero';
      const batchFilledText = rec.lastBatchFilled ?? '0';
      let stopped = false;
      let delayMs = 0;
      const backoffFloor = readBackoffMs();
      book.update(s => {
        const cur = s.adl!;
        const r = ensureAdlRecovery(cur, now());
        delete r.lastBatchOutcome;
        delete r.lastBatchFilled;
        r.lastHeartbeatAt = now();
        if (isZero) {
          r.zeroFillStreak += 1;
          r.totalRecoveries += 1;
          r.progressRecoveries = (r.progressRecoveries ?? 0) + 1;
          if (r.zeroFillStreak >= ADL_MAX_ZERO_FILLS) {
            stopped = true;
            clearIncidentRecoveryMeta(cur.incident!);
            Object.assign(cur.incident!, { status: 'review', stopReason: 'zero-fill',
              message: '保护限价单连续零成交达上限（' + ADL_MAX_ZERO_FILLS + ' 次），已停批请人工核对' });
            delete cur.arm;
            return;
          }
          delayMs = Math.max(ladderDelay(ADL_ZERO_FILL_BACKOFF_MS, r.zeroFillStreak), backoffFloor);
          r.lastReason = '本批 IOC 零成交，准备升档等待盘口续减';
        } else {
          r.zeroFillStreak = 0;
          r.transientStreak = 0;
          r.staleOpenStreak = 0;
          r.progressRecoveries = 0;
          r.partialStreak += 1;
          r.totalRecoveries += 1;
          if (r.partialStreak >= ADL_MAX_PARTIAL_FILLS) {
            stopped = true;
            clearIncidentRecoveryMeta(cur.incident!);
            Object.assign(cur.incident!, { status: 'review', stopReason: 'partial',
              message: '保护限价单连续部分成交达上限（' + ADL_MAX_PARTIAL_FILLS + ' 次），已停批请人工核对' });
            delete cur.arm;
            return;
          }
          delayMs = Math.max(ADL_PARTIAL_BACKOFF_MS, backoffFloor);
          r.lastReason = '本批 IOC 部分成交（已核减 ' + batchFilledText + '），核仓后续减余量';
        }
        if ((r.progressRecoveries ?? 0) >= ADL_MAX_RECOVERIES_PER_PROGRESS) {
          stopped = true;
          clearIncidentRecoveryMeta(cur.incident!);
          Object.assign(cur.incident!, { status: 'review', stopReason: isZero ? 'zero-fill' : 'partial',
            message: '无新成交下自动恢复次数已达上限（' + ADL_MAX_RECOVERIES_PER_PROGRESS + ' 次），已停批请人工核对' });
          delete cur.arm;
          return;
        }
        if (r.totalRecoveries >= ADL_MAX_TOTAL_RECOVERIES) {
          stopped = true;
          clearIncidentRecoveryMeta(cur.incident!);
          Object.assign(cur.incident!, { status: 'review', stopReason: isZero ? 'zero-fill' : 'partial',
            message: '本轮自动恢复总次数已达上限（' + ADL_MAX_TOTAL_RECOVERIES + ' 次），已停批请人工核对' });
          delete cur.arm;
          return;
        }
        if (now() - batchStartedAt >= ADL_MAX_TOTAL_MS || now() >= adlAbsDeadline(cur)) {
          stopped = true;
          clearIncidentRecoveryMeta(cur.incident!);
          Object.assign(cur.incident!, { status: 'review', stopReason: 'timeout',
            message: '拆批保护限价只减超出总耗时上限，已停批请人工处理' });
          delete cur.arm;
          return;
        }
        r.phase = 'waiting-lag';
        r.nextRetryAt = now() + delayMs;
        syncIncidentRecovery(cur, r);
        cur.incident!.message = r.lastReason + '（' + (delayMs / 1000).toFixed(2).replace(/\.?0+$/, '') + 's 后自动续减）';
      });
      if (stopped) return true;
      return false;
    }
    const queued = [...(adl.queuedEvents ?? [])];
    const priorMerged = activeMergedEvents(adl);
    const allEvents = [...priorMerged, ...queued];
    const appliedSet = new Set(adl.appliedEventIds ?? (firstBatch ? [] : [event.id]));
    const absDeadline = adlAbsDeadline(adl);
    const totalAdlFilled = totalFilledOf(allEvents);
    const latestEventAt = Math.max(maxEventAtOf(allEvents), outstandingAdlTime(book, event.symbol));

    const guard = () => {
      if (rt.stopping() || rt.killFence?.() !== fence || book.blocked ||
          latestEventAt > now() + ADL_CLOCK_SKEW_MS || event.created <= arm.since || book.state.adl?.arm?.since !== arm.since ||
          book.state.adl.event?.id !== event.id ||
          !book.state.activePair || pairKey(book.state.activePair) !== arm.pair ||
          (koreaPair(book.state.activePair) && !!book.state.rebalance?.config.indexTarget !== arm.index) ||
          before.bindingVersion !== book.state.bindingVersion) throw conflict('ADL 授权已变化');
      if ((book.state.adl.batchesDone ?? 0) === 0 && !book.state.adl.recovery?.postCheckRequired &&
          now() - earliestAdlAt(book.state.adl) >= ADL_START_WINDOW_MS) {
        throw new AdlStopError('timeout', 'ADL 事件已超出 ' + (ADL_START_WINDOW_MS / 1000) + ' 秒首单准入窗口，未发保护单，请人工处理');
      }
      if (now() - batchStartedAt >= ADL_MAX_TOTAL_MS || now() >= Math.min(absDeadline, adlAbsDeadline(book.state.adl))) {
        throw new AdlStopError('timeout', '拆批保护限价只减超出总耗时上限，已停批请人工处理');
      }
    };
    guard();
    const continuing = !firstBatch || (adl.appliedEventIds?.length ?? 0) > 0;
    // ADL 已改变实仓时，按事前持仓核实杠杆会永久拒绝。先借用首批的原号、历史和双读核实
    // ADL 后的归属，只允许结清原杠杆，再从头走 ready。此轮不记 ADL 成交，也不发单。
    const pendingLeverage = before.leverage;
    const pair = pendingLeverage ? reviewPair(before, false, false) : ready(before, continuing, postCheckRequired && queued.length === 0);
    if (pendingLeverage) {
      const decision = book.decision(pendingLeverage.requestId);
      if (!opts?.confirmLeverage || continuing || postCheckRequired || !decision?.receipt || decision.rejection ||
          decision.operation !== 'leverage' || !Number.isSafeInteger(pendingLeverage.requestedAt) ||
          pendingLeverage.requestedAt < arm.since || pendingLeverage.requestedAt > now() || decision.at > pendingLeverage.requestedAt) {
        throw new AdlStopError('conflict', '杠杆原请求或 ADL 授权不符，已停批请人工核对');
      }
    }
    if (arm.job !== before.job!.id || arm.pair !== pairKey(pair) || !canProtectJob(before.job!, arm) ||
        before.rebalance?.config.enabled) throw conflict('任务状态已变化');
    const targetSymbol = event.symbol === pair.legA.symbol ? pair.legB.symbol : pair.legA.symbol;
    const targetLegKey: 'legA' | 'legB' = targetSymbol === pair.legA.symbol ? 'legA' : 'legB';
    const needBothMarks = needBothMarksFor(pair, arm.index) || hasAdlShares(allEvents);

    const hitLeg = event.symbol === pair.legA.symbol ? pair.legA : pair.legB;
    const targetLeg = targetSymbol === pair.legA.symbol ? pair.legA : pair.legB;
    if (hitLeg.symbol !== event.symbol || closeOrderSide(hitLeg.side) !== event.side) {
      throw new AdlStopError('conflict', 'ADL 方向与授权腿不符，已停批请人工核对');
    }

    let after: Ledger;
    let lagFallback: Ledger | undefined;
    let initialHitPrior: string;
    let initialTargetHeld: string;
    const unapplied = allEvents.filter(ev => !appliedSet.has(ev.id));
    let unappliedDelta = new D(0);
    for (const ev of unapplied) {
      if (ev.symbol !== event.symbol || ev.side !== event.side || !new D(ev.filled).gt(0)) {
        throw new AdlStopError('conflict', 'ADL 合并事件方向或数量异常，已停批请人工核对');
      }
      unappliedDelta = unappliedDelta.plus(ev.filled);
    }

    const hasBaseline = Boolean(adl.initialHitPrior && adl.initialTargetHeld && adl.batchStartedAt !== undefined);
    if (!hasBaseline) {
      after = structuredClone(before);
      const base = new D(ownedQtyFor(before, event.symbol));
      if (base.isZero() || (base.gt(0) ? 'SELL' : 'BUY') !== event.side || !unappliedDelta.gt(0) ||
          base.abs().lt(unappliedDelta)) {
        throw new AdlStopError('conflict', 'ADL 与本地归属不符，已停批请人工核对');
      }
      setOwnedSymbol(after, event.symbol, base.plus(base.gt(0) ? unappliedDelta.neg() : unappliedDelta).toFixed());
      initialHitPrior = base.abs().toFixed();
      initialTargetHeld = new D(ownedQtyFor(after, targetSymbol)).abs().toFixed();
      lagFallback = structuredClone(before);
    } else {
      after = structuredClone(before);
      initialHitPrior = adl.initialHitPrior!;
      initialTargetHeld = adl.initialTargetHeld!;
      if (unappliedDelta.gt(0)) {
        const curHit = new D(ownedQtyFor(before, event.symbol));
        if (curHit.isZero() || (curHit.gt(0) ? 'SELL' : 'BUY') !== event.side || curHit.abs().lt(unappliedDelta) ||
            new D(initialHitPrior).lt(totalAdlFilled)) {
          throw new AdlStopError('conflict', '连续同侧 ADL 与本地归属不符，已停批请人工核对');
        }
        setOwnedSymbol(after, event.symbol, curHit.plus(curHit.gt(0) ? unappliedDelta.neg() : unappliedDelta).toFixed());
      }
      const targetQty = new D(ownedQtyFor(after, targetSymbol));
      if ((targetQty.isZero() && !(postCheckRequired && queued.length === 0)) ||
          (targetLeg.side === 'LONG' ? targetQty.lt(0) : targetQty.gt(0))) {
        throw new AdlStopError('conflict', '对侧剩余归属异常或已归零，已停批请人工核对');
      }
      if (postCheckRequired && rec?.lastBatchBaseOwned !== undefined && rec.lastBatchTargetSymbol === targetSymbol) {
        lagFallback = structuredClone(before);
        setOwnedSymbol(lagFallback, targetSymbol, rec.lastBatchBaseOwned);
      } else if (unappliedDelta.gt(0)) {
        lagFallback = structuredClone(before);
      }
    }

    const posChecks: { symbol: string; at: number }[] = [{ symbol: event.symbol, at: latestEventAt }];
    if (rec?.ordinaryFill) posChecks.push(rec.ordinaryFill);
    const fillCheckAt = rec?.lastFilledAt ?? adl.fillAt;
    if (!firstBatch && fillCheckAt) {
      posChecks.push({ symbol: targetSymbol, at: fillCheckAt });
    }

    // A same-side push can race any of the reads. Accept only the exact
    // previous or newly reported amounts as a reason to start verification over.
    // Never book the new fills or send from this interrupted snapshot.
    const retryIfQueued = (observed: AdlSnapshot, lower: typeof arm, expected: Ledger,
      checks: typeof posChecks, fallback?: Ledger) => {
      const added = book.state.adl?.queuedEvents?.slice(queued.length);
      if (!added?.length) return;
      guard();
      const held = new D(ownedQtyFor(expected, event.symbol));
      const extra = new D(totalFilledOf(added));
      if (held.abs().lt(extra) || added.some(o => o.symbol !== event.symbol || o.side !== event.side)) {
        throw new AdlStopError('conflict', '同侧新增 ADL 与归属不符，请人工核对');
      }
      // Each leg can lag independently. Only its exact pre-fill amount with
      // an older update may wait. The other leg must still pass every check.
      const next = structuredClone(expected);
      const lagging = new Set<string>();
      if (fallback) for (const { symbol, at } of checks) {
        const pos = observed.positions[symbol];
        const prior = ownedQtyFor(fallback, symbol);
        if (pos && pos.updated < at && !new D(prior).eq(ownedQtyFor(expected, symbol))) {
          setOwnedSymbol(next, symbol, prior);
          lagging.add(symbol);
        }
      }
      const required = checks.filter(c => !lagging.has(c.symbol));
      if (!lagging.has(event.symbol) && !held.eq(accountPosFor(observed.account, event.symbol))) {
        setOwnedSymbol(next, event.symbol, held.plus(held.gt(0) ? extra.neg() : extra).toFixed());
        required.push({ symbol: event.symbol, at: maxEventAtOf(added) });
      }
      validatePositions(lower, observed, next, required, now());
      if (lagging.size) throw new PositionLag(observed.positions);
      book.update(s => {
        advanceArmPositions(s.adl!.arm!.positions, observed.positions);
      });
      throw new AdlRetryError('conflict', '检测到新的同侧 ADL，先合并核实', 'merging', 'merge');
    };

    const reconcileHistory = (rows: AdlOrder[]): 'ok' | 'stopped' => {
      if (hasAdlShares(allEvents)) opts?.onHistory?.(rows);
      outstandingAdlTime(book, event.symbol, rows);
      let history = portfolioAdlHistory(book, rows);
      if (allEvents.some(ev => !history.some(o => sameOrder(o, ev)))) {
        throw new AdlStopError('conflict', 'ADL 历史发生变化，已停批请人工核对');
      }
      const seenNow = book.state.adl?.seen ?? adl.seen;
      const hasUnseen = history.some(o => !seenNow.some(prior => sameOrder(prior, o)));
      if (!hasUnseen) return 'ok';
      if (!opts?.onHistory) {
        throw new AdlStopError('conflict', 'ADL 历史发生变化，已停批请人工核对');
      }
      opts.onHistory(rows);
      history = portfolioAdlHistory(book, rows);
      const liveAdl = book.state.adl;
      if (!liveAdl?.arm || liveAdl.arm.since !== arm.since || liveAdl.event?.id !== event.id ||
          liveAdl.incident?.status !== 'checking') {
        return 'stopped';
      }
      if (history.some(o => !liveAdl.seen.some(prior => sameOrder(prior, o)))) {
        throw new AdlStopError('conflict', 'ADL 历史发生变化，已停批请人工核对');
      }
      return 'ok';
    };

    const useFastPathB = steadyBatch && !firstBatch && queued.length === 0 && !rec?.restartPendingVerify && postCheckRequired;
    let snapshot: AdlSnapshot;
    let quotes: Market | undefined;
    let priorLegForCheck: typeof arm;
    let activeRec = rec;

    if (useFastPathB) {
      // Path B (steady continuation): strictly adlOrders BEFORE adlAccount (L091), then parallel adlAccount + targeted quotes.
      const to = now();
      const qTo = to + ADL_CLOCK_SKEW_MS;
      let history: AdlOrder[];
      try { history = await api.adlOrders!(Math.max(arm.since, qTo - DAY), qTo, [pair.legA.symbol, pair.legB.symbol]); }
      catch (err) {
        if (isTransientReadError(err)) throw new AdlRetryError('book', 'ADL 历史复核短暂异常，正在短退避重读', 'waiting-lag', 'lag');
        throw err;
      }
      if (reconcileHistory(history) === 'stopped') return true;
      if ((book.state.adl?.queuedEvents?.length ?? 0) > queued.length) {
        steadyBatch = false;
        continue;
      }
      const res = await Promise.all([
        readAdlAccount('连续批次核仓读取短暂异常，正在短退避重读', arm, pair),
        readAdlQuotes(pair, targetLegKey, needBothMarks),
      ]);
      snapshot = res[0];
      quotes = res[1];
      guard();
      retryIfQueued(snapshot, arm, after, posChecks, lagFallback);
      validatePositions(arm, snapshot, after, posChecks, now(), lagFallback);
      priorLegForCheck = arm;
    } else {
      // Path A (first batch / queued merge / restart / recovery / post-check):
      // Parallelize adlDetail (concurrency 5) with first adlAccount while keeping conflict-over-transient precedence.
      const needDetail = firstBatch || queued.length > 0 || rec?.restartPendingVerify;
      const verifyDetails = async () => {
        if (!needDetail) return;
        const details = firstBatch || rec?.restartPendingVerify ? allEvents : queued;
        let retry = false;
        for (let i = 0; i < details.length; i += 5) {
          guard();
          const group = details.slice(i, i + 5);
          const results = await Promise.allSettled(group.map(async ev => api.adlDetail!(ev.id)));
          for (const [index, result] of results.entries()) {
            if (result.status === 'rejected') {
              if (!isTransientReadError(result.reason)) throw result.reason;
              retry = true;
            } else {
              const expected = group[index]!;
              if (hasAdlShares([expected]) && result.value.symbol === expected.symbol && result.value.id === expected.id) {
                opts?.onHistory?.([result.value]);
              }
              if (!portfolioAdlHistory(book, [result.value]).some(o => sameOrder(o, expected))) {
                throw new AdlStopError('conflict', 'ADL 原号不符，已停批请人工核对');
              }
            }
          }
        }
        if (retry) throw new AdlRetryError('book', 'ADL 原单详情读取短暂异常，正在短退避重读', 'waiting-lag', 'lag');
      };

      let first: AdlSnapshot;
      if (needDetail) {
        const [detailRes, firstRes] = await Promise.allSettled([
          verifyDetails(),
          readAdlAccount('实仓快照读取短暂异常，正在短退避重读', arm, pair),
        ]);
        if (detailRes.status === 'rejected' && !(detailRes.reason instanceof AdlRetryError)) throw detailRes.reason;
        if (firstRes.status === 'rejected' && !(firstRes.reason instanceof AdlRetryError)) throw firstRes.reason;
        if (detailRes.status === 'rejected') throw detailRes.reason;
        if (firstRes.status === 'rejected') throw firstRes.reason;
        first = firstRes.value;
      } else {
        first = await readAdlAccount('实仓快照读取短暂异常，正在短退避重读', arm, pair);
      }

      retryIfQueued(first, arm, after, posChecks, lagFallback);
      try {
        validatePositions(arm, first, after, posChecks, now(), lagFallback);
      } catch (err) {
        // During post-check with queued same-side ADL, allow hit leg to still reflect pre-queued qty while target reflects batch fill.
        if (err instanceof PositionLag) throw err;
        if (postCheckRequired && queued.length > 0 && unappliedDelta.gt(0)) {
          if (first.positions[event.symbol]?.updated !== undefined && first.positions[event.symbol]!.updated < latestEventAt) {
            const hitLagOk = structuredClone(before);
            validatePositions(arm, first, hitLagOk, posChecks.filter(c => c.symbol !== event.symbol), now(), lagFallback);
            throw new PositionLag(first.positions, '仓位快照尚未反映最新同侧 ADL');
          }
          if (fillCheckAt && rec?.lastBatchBaseOwned !== undefined && rec.lastBatchTargetSymbol === targetSymbol &&
              first.positions[targetSymbol]?.updated !== undefined && first.positions[targetSymbol]!.updated < fillCheckAt) {
            const targetLagOk = structuredClone(after);
            setOwnedSymbol(targetLagOk, targetSymbol, rec.lastBatchBaseOwned);
            validatePositions(arm, first, targetLagOk, posChecks.filter(c => c.symbol !== targetSymbol), now());
            throw new PositionLag(first.positions, '仓位快照尚未反映本批成交');
          }
        }
        throw err;
      }

      const elapsedSinceFirst = Math.max(0, now() - first.account.at);
      const waitGap = Math.max(0, ADL_MIN_DOUBLE_READ_GAP_MS + 10 - elapsedSinceFirst);
      if (waitGap > 0) await rt.pause(waitGap);
      guard();
      const to = now();
      const qTo = to + ADL_CLOCK_SKEW_MS;
      let history: AdlOrder[];
      try { history = await api.adlOrders!(Math.max(arm.since, qTo - DAY), qTo, [pair.legA.symbol, pair.legB.symbol]); }
      catch (err) {
        if (isTransientReadError(err)) throw new AdlRetryError('book', 'ADL 历史复核短暂异常，正在短退避重读', 'waiting-lag', 'lag');
        throw err;
      }
      if (reconcileHistory(history) === 'stopped') return true;
      // Check if observe() queued another same-side event during the pause/history check.
      retryIfQueued(first, arm, after, posChecks);

      // If postCheckRequired was set after a settled order (or merged event), verify second L054 read before proceeding.
      priorLegForCheck = { ...arm, positions: mergePriorPositions(arm.positions, first.positions) };
      const isFlatNow = postCheckRequired && queued.length === 0 &&
        new D(ownedQtyFor(after, pair.legA.symbol)).isZero() && new D(ownedQtyFor(after, pair.legB.symbol)).isZero();
      if (isFlatNow) {
        snapshot = await readAdlAccount('双读核仓读取短暂异常，正在短退避重读', priorLegForCheck, pair);
      } else {
        const res = await Promise.all([
          readAdlAccount('双读核仓读取短暂异常，正在短退避重读', priorLegForCheck, pair),
          readAdlQuotes(pair, targetLegKey, needBothMarks),
        ]);
        snapshot = res[0];
        quotes = res[1];
      }

      guard();
      retryIfQueued(snapshot, priorLegForCheck, after, posChecks);
      validatePositions(priorLegForCheck, snapshot, after, posChecks, now());
      if (snapshot.account.at - first.account.at < ADL_MIN_DOUBLE_READ_GAP_MS) {
        throw new AdlRetryError('book', '双读间隔不足 ' + ADL_MIN_DOUBLE_READ_GAP_MS + 'ms，短暂等待后重读', 'waiting-lag', 'lag',
          Math.max(30, ADL_MIN_DOUBLE_READ_GAP_MS + 10 - Math.max(0, snapshot.account.at - first.account.at)));
      }
      if (hasAdlShares(unapplied)) {
        const hit = targetLegKey === 'legA' ? quotes?.short : quotes?.gate;
        if (hit?.symbol !== event.symbol || hit.venue !== hitLeg.venue || !Number.isSafeInteger(hit.ruleAt) ||
            hit.ruleAt > now() + ADL_CLOCK_SKEW_MS || now() - hit.ruleAt >= 30_000 ||
            !checkAdlStep(unapplied, hit.rule?.step)) {
          throw new AdlStopError('conflict', '共享 ADL 原单或分摊量与合约步长不符，已停批请人工核对');
        }
      }

      if (pendingLeverage) {
        const { venue, requestId, requestedAt, target } = pendingLeverage;
        const symbol = pendingLeverage.symbol ?? (isLegacyVenue(venue) ? legacyKoruSymbol(venue) : undefined);
        if (!symbol || ![pair.legA, pair.legB].some(leg => leg.venue === venue && leg.symbol === symbol) ||
            book.revision !== revision || book.state.leverage?.requestId !== requestId ||
            !/^[1-9]\d{0,2}$/.test(target) || !first.positions[symbol] || !snapshot.positions[symbol]) {
          throw new AdlStopError('conflict', '杠杆目标或持仓身份已变化，已停批请人工核对');
        }
        if ([first.account, snapshot.account].some(account => account.at < requestedAt || accountLevFor(account, symbol) !== target)) {
          throw new AdlRetryError('conflict', '正在复核原杠杆请求与 ADL 后持仓', 'reconciling-pending', 'transient');
        }
        opts!.confirmLeverage!(pendingLeverage, snapshot.account);
        if (book.state.leverage) throw conflict('杠杆原请求尚未核实');
        steadyBatch = false;
        continue;
      }

      // Commit verified queued same-side merges, L054 post-check completion, and arm position lower bounds atomically.
      const mustCommitMergeOrPost = postCheckRequired || queued.length > 0 || rec?.restartPendingVerify;
      if (mustCommitMergeOrPost) {
        if (book.revision !== revision) {
          const cur = book.state;
          if (!cur.adl?.arm || cur.adl.arm.since !== arm.since || cur.rebalance?.pending || cur.inBatch) {
            throw conflict('账本已变化');
          }
          throw new AdlRetryError('conflict', '账本状态刚更新，重新读取核对', 'verifying', 'merge');
        }
        book.update(s => {
          const cur = s.adl!;
          if (unappliedDelta.gt(0)) {
            setOwnedSymbol(s, event.symbol, ownedQtyFor(after, event.symbol));
            recordAdlExecutions(s, unapplied, hitLeg.venue);
            if (cur.incident) delete cur.incident.requested;
          }
          if (!cur.initialHitPrior || !cur.initialTargetHeld || cur.batchStartedAt === undefined) {
            cur.batchStartedAt = batchStartedAt;
            cur.initialHitPrior = initialHitPrior;
            cur.initialTargetHeld = initialTargetHeld;
            cur.reducedTotal = cur.reducedTotal ?? '0';
            cur.batchesDone = cur.batchesDone ?? 0;
          }
          cur.mergedEvents = allEvents.map(ev => ({ ...ev }));
          cur.appliedEventIds = [...new Set([...appliedSet, ...allEvents.map(ev => ev.id)])];
          delete cur.queuedEvents;
          const r = ensureAdlRecovery(cur, now());
          r.lagStreak = 0;
          r.staleOpenStreak = 0;
          r.postCheckRequired = false;
          r.restartPendingVerify = false;
          r.lastHeartbeatAt = now();
          delete r.lastBatchBaseOwned;
          delete r.lastBatchTargetSymbol;
          delete r.nextRetryAt;
          r.phase = 'verifying';
          if (cur.arm) advanceArmPositions(cur.arm.positions, snapshot.positions);
          if (cur.incident) {
            cur.incident.qty = totalAdlFilled;
            if (allEvents.length > 1) cur.incident.mergedEvents = allEvents.length;
          }
          syncIncidentRecovery(cur, r);
        });
        if (isFlatNow) {
          book.update(s => {
            const cur = s.adl!;
            if (cur.incident) {
              delete cur.incident.stopReason;
              delete cur.incident.currentBatchQty;
              clearIncidentRecoveryMeta(cur.incident);
              Object.assign(cur.incident, { status: 'done',
                message: '已核实对侧 ' + batchesDone + ' 批保护限价只减和两腿全平实仓' });
            }
            if (cur.recovery) delete cur.recovery.currentTier;
            if (s.rebalance?.lastResult) {
              s.rebalance.lastResult.status = 'aligned';
              s.rebalance.lastResult.message = cur.incident?.message ?? '已核实全平';
            }
            delete cur.arm;
          });
          return true;
        }
        if (!book.state.adl?.arm || book.state.adl.arm.since !== arm.since ||
            book.state.adl.incident?.status !== 'checking' || (book.state.adl.queuedEvents?.length ?? 0) > 0) {
          steadyBatch = false;
          continue;
        }
        // Reuse the freshly verified double-read snapshot and quotes without a redundant Path A cycle.
        before = book.state;
        revision = book.revision;
        after = structuredClone(before);
        unappliedDelta = new D(0);
        priorLegForCheck = { ...before.adl!.arm! };
        activeRec = before.adl!.recovery;
      }
    }

    // Re-check L205 & reduction math using committed state and latest quotes.
    const elapsedFraction = Math.min(1, Math.max(0, now() - batchStartedAt) / ADL_MAX_TOTAL_MS);
    const startTier = selectAdlTier({
      zeroFillStreak: activeRec?.zeroFillStreak ?? 0,
      partialStreak: activeRec?.partialStreak ?? 0,
      batchesDone,
      elapsedFraction,
      floorTier: activeRec?.currentTier,
    });
    const check = () => {
      guard();
      if ((book.state.adl?.queuedEvents?.length ?? 0) > 0) {
        throw new AdlRetryError('conflict', '检测到新的同侧 ADL，撤销本次未发意图先合并', 'merging', 'merge');
      }
      validatePositions(priorLegForCheck, snapshot, after, posChecks, now());
      checkClose(pair);
      return adlReduction(pair, before, after, event, snapshot.account, quotes!, rt.market, now(), arm.index,
        { cumulativeReduced, initialHitPrior, initialTargetHeld, totalAdlFilled, startTier });
    };

    let plan: ReturnType<typeof adlReduction>;
    try {
      plan = check();
    } catch (err) {
      if (err instanceof AdlStopError && err.stopReason === 'zero-gap' && cumulativeReduced !== '0') {
        const { numerator, denominator } = adlRatio(pair, quotes!, snapshot.account, rt.market, now(), arm.index);
        const a = new D(ownedQtyFor(after, pair.legA.symbol)).abs();
        const b = new D(ownedQtyFor(after, pair.legB.symbol)).abs();
        if (a.mul(numerator).eq(b.mul(denominator))) {
          if (useFastPathB && hasNewlyAbsentLeg(arm.positions, snapshot.positions)) {
            const waitGap = Math.max(0, ADL_MIN_DOUBLE_READ_GAP_MS + 10 - Math.max(0, now() - snapshot.account.at));
            if (waitGap > 0) await rt.pause(waitGap);
            guard();
            const confirmPrior = { ...arm, positions: mergePriorPositions(arm.positions, snapshot.positions) };
            const confirm = await readAdlAccount('全平实仓二次复核读取短暂异常，正在短退避重读', confirmPrior, pair);
            retryIfQueued(confirm, confirmPrior, after, posChecks);
            validatePositions(confirmPrior, confirm, after, posChecks, now());
            if (confirm.account.at - snapshot.account.at < ADL_MIN_DOUBLE_READ_GAP_MS) {
              throw new AdlRetryError('book', '全平二次复核间隔不足 ' + ADL_MIN_DOUBLE_READ_GAP_MS + 'ms，短暂等待后重读', 'waiting-lag', 'lag',
                Math.max(30, ADL_MIN_DOUBLE_READ_GAP_MS + 10 - Math.max(0, confirm.account.at - snapshot.account.at)));
            }
            snapshot = confirm;
          }
          book.update(s => {
            const cur = s.adl!;
            if (cur.incident) {
              delete cur.incident.stopReason;
              delete cur.incident.currentBatchQty;
              clearIncidentRecoveryMeta(cur.incident);
              Object.assign(cur.incident, { status: 'done',
                message: '已核实对侧 ' + batchesDone + ' 批保护限价只减且剩余缺口已归零配平' });
            }
            if (cur.recovery) {
              cur.recovery.postCheckRequired = false;
              cur.recovery.restartPendingVerify = false;
              cur.recovery.staleOpenStreak = 0;
              cur.recovery.lagStreak = 0;
              delete cur.recovery.currentTier;
              delete cur.recovery.lastBatchBaseOwned;
              delete cur.recovery.lastBatchTargetSymbol;
              delete cur.recovery.nextRetryAt;
            }
            if (s.rebalance?.lastResult) {
              s.rebalance.lastResult.status = 'aligned';
              s.rebalance.lastResult.message = cur.incident?.message ?? '已配平';
            }
            if (isFlat(s.owned, s.ownedBySymbol)) delete cur.arm;
            else if (cur.arm) advanceArmPositions(cur.arm.positions, snapshot.positions);
          });
          return true;
        }
      }
      throw err;
    }

    if (book.revision !== revision) {
      const cur = book.state;
      if (!cur.adl?.arm || cur.adl.arm.since !== arm.since || cur.rebalance?.pending || cur.inBatch) {
        throw conflict('账本已变化');
      }
      throw new AdlRetryError('conflict', '账本状态刚更新，重新读取核对', 'verifying', 'merge');
    }

    if (batchesDone >= ADL_MAX_BATCHES) {
      throw new AdlStopError('max-batches', '已达最大拆批次数（' + ADL_MAX_BATCHES + ' 批），仍有剩余敞口，请人工处理');
    }
    const { target, qty, side, price: limitPrice, tier } = plan;
    const batchIndex = batchesDone + 1;
    const intent: Intent = { venue: target.venue, symbol: target.symbol, side, qty, price: limitPrice, reduceOnly: true,
      fillTick: (targetLegKey === 'legA' ? quotes?.gate : quotes?.short)?.rule?.tick,
      orderType: 'LIMIT', tif: 'IOC', text: 'cx-reb-adl-' + randomUUID() };
    let preSendStop: AdlStopError | undefined;
    let preSendRetry: AdlRetryError | undefined;
    let dispatchedAt: number | undefined;
    const place = rt.client(() => {
      const p = book.state.rebalance?.pending;
      if (p?.intent.text !== intent.text || p.adlOrderId !== event.id || p.conflict || p.evidenceSeen ||
          book.state.adl?.incident?.status !== 'pending' || book.state.rebalance?.config.enabled) throw conflict('保护单已变化');
      try { check(); dispatchedAt = now(); }
      catch (err) {
        if (err instanceof AdlStopError) preSendStop = err;
        else if (err instanceof AdlRetryError) preSendRetry = err;
        throw err;
      }
    });
    const totalRequested = new D(cumulativeReduced).plus(qty).plus(plan.remainingAfter).toFixed();
    const keepRequested = firstBatch || queued.length > 0 ? totalRequested : (adl.incident?.requested ?? totalRequested);
    book.update(s => {
      const cur = s.adl!;
      if (unappliedDelta.gt(0)) {
        setOwnedSymbol(s, event.symbol, ownedQtyFor(after, event.symbol));
        recordAdlExecutions(s, unapplied, hitLeg.venue);
      }
      if (!cur.initialHitPrior || !cur.initialTargetHeld || cur.batchStartedAt === undefined) {
        cur.batchStartedAt = batchStartedAt;
        cur.initialHitPrior = initialHitPrior;
        cur.initialTargetHeld = initialTargetHeld;
        cur.reducedTotal = cur.reducedTotal ?? '0';
        cur.batchesDone = cur.batchesDone ?? 0;
      }
      cur.mergedEvents = allEvents.map(ev => ({ ...ev }));
      cur.appliedEventIds = [...new Set([...appliedSet, ...allEvents.map(ev => ev.id)])];
      delete cur.queuedEvents;
      const r = ensureAdlRecovery(cur, now());
      r.lagStreak = 0;
      r.staleOpenStreak = 0;
      if (useFastPathB) {
        r.postCheckRequired = false;
        r.restartPendingVerify = false;
        delete r.lastBatchBaseOwned;
        delete r.lastBatchTargetSymbol;
      }
      if (cur.arm) advanceArmPositions(cur.arm.positions, snapshot.positions);
      r.phase = 'reconciling-pending';
      r.lastHeartbeatAt = now();
      delete r.nextRetryAt;
      if (plan.depthShrunk) r.lastReason = '已按可见安全深度自适应缩批发送';
      else delete r.lastReason;
      const reb = s.rebalance ??= emptyRebalanceState();
      reb.pending = { intent, pair, targetLeg: targetLegKey,
        reason: 'ADL 保护限价只减', action: 'reduce', baseOwned: ownedQtyFor(s, target.symbol),
        sentAt: now(), updatedAt: now(), orderId: null, filled: '0', positive: false, conflict: false,
        reads: 0, adlOrderId: event.id,
        adlBatch: { index: batchIndex, priorReduced: cumulativeReduced, priorBatches: batchesDone, best: plan.best, tier, limitPrice } };
      s.inBatch = true;
      delete cur.incident!.stopReason;
      cur.incident!.qty = totalAdlFilled;
      Object.assign(cur.incident!, { status: 'pending', target: target.symbol, requested: keepRequested,
        reduced: cumulativeReduced, orderType: 'LIMIT' as const, tier, limitPrice, batches: batchesDone,
        maxBatches: ADL_MAX_BATCHES, currentBatchQty: qty,
        message: '第 ' + batchIndex + ' 批 ' + tier + ' 档保护限价只减待按原号核对' + (plan.depthShrunk ? '（已按安全深度缩批）' : '') });
      syncIncidentRecovery(cur, r);
    });
    try {
      preSendStop = undefined;
      preSendRetry = undefined;
      const watch = watchRebalanceEvidence(book)!;
      const orderId = await place.place(intent, watch);
      watch.record([{ orderId }]);
      book.update(s => {
        if (s.adl) {
          if (firstBatch && s.adl.incident && dispatchedAt !== undefined) s.adl.incident.firstSentAt = dispatchedAt;
          if (!s.adl.arm) return;
          const r = ensureAdlRecovery(s.adl, now());
          r.lastHeartbeatAt = now();
          syncIncidentRecovery(s.adl, r);
        }
      });
    } catch (err) {
      steadyBatch = false;
      let retried = false;
      let retryExhausted = false;
      const backoffFloor = readBackoffMs();
      const recordFailure = () => book.update(s => {
        const p = s.rebalance!.pending!;
        const cur = s.adl!;
        if (firstBatch && dispatchedAt !== undefined) cur.incident!.firstSentAt = dispatchedAt;
        if (err instanceof OrderRejected && !hasRebalanceEvidence(p)) {
          delete cur.incident!.currentBatchQty;
          s.rebalance!.pending = null;
          s.inBatch = false;
          if (err instanceof AdlPeerBusy && dispatchedAt === undefined && !rt.stopping() &&
              cur.arm?.since === arm.since && cur.event?.id === event.id && rt.killFence?.() === fence) {
            // 等待仍消耗原恢复预算。为持续占用留出首单窗口，不消耗 IOC 零成次数或提升档位。
            const wait = ladderDelay([500, 1000, 2000, 4000], (cur.recovery?.transientStreak ?? 0) + 1);
            preSendRetry = new AdlRetryError('conflict', err.message, 'verifying', 'transient', wait);
          }
          if (preSendRetry && !preSendStop && cur.arm) {
            const outcome = applyRetryBudget(s, preSendRetry, now(), backoffFloor);
            if (!outcome.exhausted) {
              retried = true;
              return;
            }
            retryExhausted = true;
            clearIncidentRecoveryMeta(cur.incident!);
            Object.assign(cur.incident!, { status: 'review', stopReason: outcome.stopReason, message: outcome.message });
            delete cur.arm;
            return;
          }
          if (!preSendStop && !err.fatal && err.code !== 'RISK_CHECK_MARKET_FORBIDDEN' && cur.arm) {
            const r = ensureAdlRecovery(cur, now());
            r.lastHeartbeatAt = now();
            r.zeroFillStreak += 1;
            r.currentTier = tier;
            r.totalRecoveries += 1;
            r.progressRecoveries = (r.progressRecoveries ?? 0) + 1;
            const overBudget = r.zeroFillStreak >= ADL_MAX_ZERO_FILLS
              || r.progressRecoveries >= ADL_MAX_RECOVERIES_PER_PROGRESS
              || r.totalRecoveries >= ADL_MAX_TOTAL_RECOVERIES;
            const startTimedOut = (cur.batchesDone ?? 0) === 0 && now() - earliestAdlAt(cur) >= ADL_START_WINDOW_MS;
            const timedOut = startTimedOut || now() - batchStartedAt >= ADL_MAX_TOTAL_MS || now() >= adlAbsDeadline(cur);
            if (!overBudget && !timedOut) {
              const delayMs = Math.max(ladderDelay(ADL_ZERO_FILL_BACKOFF_MS, r.zeroFillStreak), backoffFloor);
              r.phase = 'waiting-book';
              r.nextRetryAt = now() + delayMs;
              r.lastReason = '保护限价 IOC 流动性不足未成交，短退避升档续减';
              syncIncidentRecovery(cur, r);
              delete cur.incident!.stopReason;
              cur.incident!.status = 'checking';
              cur.incident!.message = r.lastReason + '（' + (delayMs / 1000).toFixed(2).replace(/\.?0+$/, '') + 's 后自动续减）';
              retried = true;
              return;
            }
            retryExhausted = true;
            clearIncidentRecoveryMeta(cur.incident!);
            Object.assign(cur.incident!, { status: 'review',
              stopReason: timedOut ? 'timeout' : 'zero-fill',
              message: startTimedOut
                ? 'ADL 事件已超出 ' + (ADL_START_WINDOW_MS / 1000) + ' 秒首单准入窗口，未发保护单，请人工处理'
                : timedOut
                  ? '拆批保护限价只减超出总耗时上限，已停批请人工处理'
                  : '保护限价 IOC 连续未成交或恢复次数达上限，已停批请人工核对' });
            delete cur.arm;
            return;
          }
          const unsupported = err.code === 'RISK_CHECK_MARKET_FORBIDDEN';
          const stop = preSendStop;
          clearIncidentRecoveryMeta(cur.incident!);
          Object.assign(cur.incident!, { status: 'review',
            stopReason: stop ? stop.stopReason : unsupported ? 'unsupported' : 'rejected',
            message: stop
              ? stop.message
              : unsupported
                ? '当前合约或账户禁止该只减委托，已停批请人工核对'
                : '第 ' + batchIndex + ' 批保护限价单未发出或被拒绝，已停批请人工核对' });
          delete cur.arm;
        } else if (err instanceof OrderEvidence && !err.unrelated) {
          p.conflict = true;
          clearIncidentRecoveryMeta(cur.incident!);
          cur.incident!.stopReason = 'conflict';
          cur.incident!.message = '保护单回执存在冲突证据，已停批撤权，请按原号核对或满 120 秒全平交接';
          delete cur.arm;
        } else {
          if (!cur.arm || p.conflict) return;
          // Unknown timeout / 5xx: preserve arm for fast background reconciliation by original ID (never resend).
          const r = ensureAdlRecovery(cur, now());
          r.phase = 'reconciling-pending';
          r.lastHeartbeatAt = now();
          r.lastReason = '保护单回执待确认，正在按原号快查核清';
          syncIncidentRecovery(cur, r);
          cur.incident!.message = '第 ' + batchIndex + ' 批保护限价单回执待确认，正在按原号快查核清（绝不重发）';
        }
      });
      if (err instanceof OrderRejected) await rt.reads.settle(intent.text, recordFailure);
      else recordFailure();
      if (retried) return false;
      if (retryExhausted) return true;
      return true;
    }
    await resolvePendingRebalance(rt, { keepArmForAdl: true, onSettled: opts?.onSettled });
    const settled = book.state.adl!;
    if (settled.incident?.status !== 'checking' || !settled.arm) return true;
    if (settled.batchesDone !== batchIndex) return true;
    if (settled.recovery?.lastBatchOutcome === 'zero' || settled.recovery?.lastBatchOutcome === 'partial') {
      steadyBatch = false;
      continue;
    }
    const batchFilled = new D(settled.reducedTotal ?? '0').minus(cumulativeReduced);
    if (!batchFilled.eq(qty)) {
      steadyBatch = false;
      continue;
    }
    const postFillAt = settled.recovery?.lastFilledAt ?? settled.fillAt;
    if (!postFillAt) return true;
    const hasQueuedNow = (settled.queuedEvents?.length ?? 0) > 0;
    // Steady pipelining (Path B): when more batches remain and no queued ADL or cap/timeout hit,
    // keep postCheckRequired=true on disk for crash safety and let the next batch verify L054 + quote in one step.
    const canPipeline = plan.moreBatches && !plan.exact && !hasQueuedNow &&
      batchIndex < ADL_MAX_BATCHES && now() - batchStartedAt < ADL_MAX_TOTAL_MS && now() < absDeadline;
    if (canPipeline) {
      book.update(s => {
        const cur = s.adl;
        if (!cur?.arm || cur.arm.since !== arm.since || cur.event?.id !== event.id ||
            s.rebalance?.pending || s.inBatch) throw conflict('ADL 授权已变化');
        const r = ensureAdlRecovery(cur, now());
        delete r.lastBatchOutcome;
        delete r.lastBatchFilled;
        r.zeroFillStreak = 0;
        r.partialStreak = 0;
        r.transientStreak = 0;
        r.lagStreak = 0;
        r.staleOpenStreak = 0;
        r.progressRecoveries = 0;
        r.phase = 'verifying';
        r.lastHeartbeatAt = now();
        delete r.nextRetryAt;
        delete cur.incident!.currentBatchQty;
        Object.assign(cur.incident!, { status: 'checking',
          message: '第 ' + batchIndex + ' 批保护限价只减已核清，正在准备第 ' + (batchIndex + 1) + ' 批' });
        syncIncidentRecovery(cur, r);
      });
      steadyBatch = true;
      continue;
    }

    steadyBatch = false;
    book.update(s => {
      if (s.adl?.recovery) {
        delete s.adl.recovery.lastBatchOutcome;
        delete s.adl.recovery.lastBatchFilled;
      }
    });
    // If a same-side ADL arrived while this batch was settling, run the full merge + L054 post-check loop.
    if (hasQueuedNow) continue;

    // Final batch or boundary stop: verify post L054 snapshot immediately (with 2nd read if a leg newly disappeared).
    const postChecks: { symbol: string; at: number }[] = [
      { symbol: event.symbol, at: latestEventAt },
      { symbol: target.symbol, at: postFillAt },
    ];
    const prior = { ...arm, positions: mergePriorPositions(arm.positions, snapshot.positions) };
    const post = await readAdlAccount('成交后实仓复核读取短暂异常，正在短退避重读', prior, pair);
    const postFallback = settled.recovery?.lastBatchBaseOwned !== undefined && settled.recovery.lastBatchTargetSymbol === target.symbol
      ? (() => { const copy = structuredClone(book.state); setOwnedSymbol(copy, target.symbol, settled.recovery.lastBatchBaseOwned); return copy; })()
      : undefined;
    retryIfQueued(post, prior, book.state, postChecks, postFallback);
    validatePositions(prior, post, book.state, postChecks, now(), postFallback);
    guard();
    const curAfterPost = book.state.adl!;
    if (curAfterPost.event?.id !== event.id || curAfterPost.incident?.status !== 'checking') return true;
    const hasQueued = (curAfterPost.queuedEvents?.length ?? 0) > 0;
    if (plan.exact && !hasQueued) {
      let finalPost = post;
      if (hasNewlyAbsentLeg(prior.positions, post.positions)) {
        const waitGap = Math.max(0, ADL_MIN_DOUBLE_READ_GAP_MS + 10 - Math.max(0, now() - post.account.at));
        if (waitGap > 0) await rt.pause(waitGap);
        guard();
        const prior2 = { ...arm, positions: mergePriorPositions(prior.positions, post.positions) };
        const post2 = await readAdlAccount('全平实仓二次复核读取短暂异常，正在短退避重读', prior2, pair);
        retryIfQueued(post2, prior2, book.state, postChecks);
        validatePositions(prior2, post2, book.state, postChecks, now());
        if (post2.account.at - post.account.at < ADL_MIN_DOUBLE_READ_GAP_MS) {
          throw new AdlRetryError('book', '全平二次复核间隔不足 ' + ADL_MIN_DOUBLE_READ_GAP_MS + 'ms，短暂等待后重读', 'waiting-lag', 'lag',
            Math.max(30, ADL_MIN_DOUBLE_READ_GAP_MS + 10 - Math.max(0, post2.account.at - post.account.at)));
        }
        if ((book.state.adl?.queuedEvents?.length ?? 0) > 0) continue;
        finalPost = post2;
      }
      book.update(s => {
        const cur = s.adl!;
        if (cur.incident) {
          delete cur.incident.stopReason;
          delete cur.incident.currentBatchQty;
          clearIncidentRecoveryMeta(cur.incident);
          Object.assign(cur.incident, { status: 'done',
            message: '已核实对侧 ' + batchIndex + ' 批保护限价只减和两腿实仓' });
        }
        if (cur.recovery) {
          cur.recovery.postCheckRequired = false;
          cur.recovery.restartPendingVerify = false;
          cur.recovery.zeroFillStreak = 0;
          cur.recovery.partialStreak = 0;
          cur.recovery.transientStreak = 0;
          cur.recovery.lagStreak = 0;
          cur.recovery.staleOpenStreak = 0;
          cur.recovery.progressRecoveries = 0;
          delete cur.recovery.currentTier;
          delete cur.recovery.lastBatchBaseOwned;
          delete cur.recovery.lastBatchTargetSymbol;
          delete cur.recovery.nextRetryAt;
        }
        if (s.rebalance?.lastResult) {
          s.rebalance.lastResult.status = 'aligned';
          s.rebalance.lastResult.message = cur.incident?.message ?? '已核实';
        }
        if (isFlat(s.owned, s.ownedBySymbol)) delete cur.arm;
        else if (cur.arm) advanceArmPositions(cur.arm.positions, finalPost.positions);
      });
      return true;
    }
    if (!plan.moreBatches && !hasQueued) {
      book.update(s => {
        delete s.adl!.incident!.currentBatchQty;
        clearIncidentRecoveryMeta(s.adl!.incident!);
        Object.assign(s.adl!.incident!, { status: 'review', stopReason: 'cap',
          message: '已按本次事件上限完成 ' + batchIndex + ' 批保护限价只减，仍有既有偏差敞口，请人工核对' });
        delete s.adl!.arm;
      });
      return true;
    }
    if (batchIndex >= ADL_MAX_BATCHES) {
      book.update(s => {
        delete s.adl!.incident!.currentBatchQty;
        clearIncidentRecoveryMeta(s.adl!.incident!);
        Object.assign(s.adl!.incident!, { status: 'review', stopReason: 'max-batches',
          message: '已达最大拆批次数（' + ADL_MAX_BATCHES + ' 批），仍有剩余敞口，请人工处理' });
        delete s.adl!.arm;
      });
      return true;
    }
    if (now() - batchStartedAt >= ADL_MAX_TOTAL_MS || now() >= absDeadline) {
      book.update(s => {
        delete s.adl!.incident!.currentBatchQty;
        clearIncidentRecoveryMeta(s.adl!.incident!);
        Object.assign(s.adl!.incident!, { status: 'review', stopReason: 'timeout',
          message: '拆批保护限价只减超出总耗时上限，已停批请人工处理' });
        delete s.adl!.arm;
      });
      return true;
    }
    book.update(s => {
      if (!s.adl?.arm || s.adl.arm.since !== arm.since || s.adl.event?.id !== event.id ||
          s.rebalance?.pending || s.inBatch) throw conflict('ADL 授权已变化');
      advanceArmPositions(s.adl.arm.positions, post.positions);
      const r = ensureAdlRecovery(s.adl, now());
      r.postCheckRequired = false;
      r.restartPendingVerify = false;
      r.zeroFillStreak = 0;
      r.partialStreak = 0;
      r.transientStreak = 0;
      r.lagStreak = 0;
      r.staleOpenStreak = 0;
      r.progressRecoveries = 0;
      r.phase = hasQueued ? 'merging' : 'verifying';
      r.lastHeartbeatAt = now();
      delete r.lastBatchBaseOwned;
      delete r.lastBatchTargetSymbol;
      delete r.nextRetryAt;
      delete s.adl.incident!.currentBatchQty;
      Object.assign(s.adl.incident!, { status: 'checking',
        message: hasQueued
          ? '第 ' + batchIndex + ' 批保护限价只减已核清，正在合并排队同侧 ADL'
          : '第 ' + batchIndex + ' 批保护限价只减已核清，正在准备第 ' + (batchIndex + 1) + ' 批' });
      syncIncidentRecovery(s.adl, r);
    });
  }
}

export function createAdlMonitor(rt: Runtime, interrupt: () => void, storageFailure: () => void,
  checkClose: (pair: PairConfig) => void, notify?: (key: string, text: string) => void, log?: (line: string) => void,
  softInterrupt: () => void = interrupt, confirmLeverage?: ConfirmLeverage) {
  const { book, now } = rt;
  let scope = '', checkedAt: number | null = null, rankAt: number | null = null;
  let ranks: AdlRank[] = [];
  let rankErrors: AdlView['rankErrors'] = [];
  const rankLogged = new Map<string, number>();
  const rankFailing = new Set<string>();
  const settledOrders = new Map<string, SettledOrder>();
  let flight: Promise<void> | undefined, rankFlight: Promise<void> | undefined;
  let nextAttempt = 0;
  function recordSettled(order: Order, settledAt: number) {
    if (!order.terminal || !order.id || !order.text) return;
    const tNow = now();
    for (const [orderId, rec] of settledOrders) {
      if (tNow - rec.settledAt > STALE_SETTLED_OPEN_WINDOW_MS) settledOrders.delete(orderId);
    }
    const at = Number.isSafeInteger(settledAt) ? settledAt : tNow;
    settledOrders.set(order.id, { order, settledAt: Math.min(tNow, at) });
  }
  const readBackoffMs = () => {
    try { return Math.max(0, rt.client().readBackoff?.() ?? 0); }
    catch { return 0; }
  };
  const key = () => book.state.bindingVersion + ':' + book.state.job?.id;
  const symbols = () => activeOwnedSymbols(book.state);
  // A fill and the ADL that follows it may reach us in reverse order.
  const monitored = (s = book.state) => {
    const owned = activeOwnedSymbols(s);
    if (!s.job || (!s.inBatch && s.job.status !== 'running')) return owned;
    const p = resolvePair(s.job.plan);
    return [...new Set([...owned, p.legA.symbol, p.legB.symbol])];
  };
  function alert(id: string, message: string) {
    try { notify?.('cx-adl-' + book.state.bindingVersion + '-' + id, '【CrossEx ADL】' + message); }
    catch { /* 页面和账本仍保留处置结果 */ }
  }
  function logRank(line: string) {
    try { log?.('CrossEx ADL 排名' + line); }
    catch { /* 日志故障不影响成交监测 */ }
  }
  function recordRanks(targets: string[], data: PromiseSettledResult<AdlRank | null>[], at: number) {
    ranks = [];
    rankErrors = [];
    for (const [i, result] of data.entries()) {
      const symbol = targets[i]!;
      if (result.status === 'fulfilled') {
        if (result.value) ranks.push(result.value);
        if (rankFailing.delete(symbol)) logRank('读取恢复：' + symbol);
        continue;
      }
      const error: unknown = result.reason;
      // Only the client's fixed texts are safe to show. Other errors may quote the reply.
      const message = error instanceof ReadFailure || error instanceof AccountDataError ? error.message : '读取异常';
      rankErrors.push({ symbol, message });
      const id = symbol + message, last = rankLogged.get(id);
      if (last !== undefined && at >= last && at - last < RANK_LOG_INTERVAL) continue;
      rankLogged.set(id, at);
      rankFailing.add(symbol);
      logRank('查询失败：' + symbol + '，' + message);
    }
  }
  function stopAdding(draft: Ledger, message: string) {
    if (draft.rebalance) draft.rebalance.config.enabled = false;
    if (draft.job) delete draft.job.autoResume;
    if (draft.job?.status === 'running') {
      draft.job.status = 'paused';
      draft.job.nextAt = null;
      draft.job.updatedAt = now();
      draft.job.message = message;
    }
  }
  function suspend(message: string) {
    if (book.state.job?.status === 'running' || book.state.job?.autoResume || book.state.rebalance?.config.enabled || book.state.adl?.arm) {
      book.update(s => {
        stopAdding(s, message);
        s.adl ??= { seen: [] };
        disarmAdl(s, message, 'conflict');
        s.notice = message;
      });
    }
    interrupt();
  }
  function stageObservation(s: Ledger, list: AdlOrder[]): AdlObservation | undefined {
    const prior = s.adl, job = s.job;
    const owned = monitored(s);
    const relevant = list.filter(o => owned.includes(o.symbol) && o.created >= (job?.createdAt ?? 0));
    const unseen = relevant.filter(o => !prior?.seen.some(old => sameOrder(old, o)));
    if (!unseen.length) return;
    const tNow = now();
    const sorted = [...unseen].sort((x, y) => x.at - y.at || x.id.localeCompare(y.id));
    const event = sorted[0]!;
    const activeStatus = prior?.incident?.status === 'checking' || prior?.incident?.status === 'pending';
    const baseEvent = prior?.event;
    const seenIds = new Set((prior?.seen ?? []).map(o => o.id));
    const unseenIds = new Set(unseen.map(o => o.id));
    const sameIdConflict = unseen.some(o => seenIds.has(o.id)) || unseenIds.size !== unseen.length;
    const isDoubleSide = Boolean(
      (baseEvent && activeStatus && unseen.some(o => o.symbol !== baseEvent.symbol || o.side !== baseEvent.side)) ||
      (unseen.length > 1 && unseen.some(o => o.symbol !== event.symbol || o.side !== event.side)),
    );
    const currentCount = baseEvent && activeStatus
      ? activeMergedEvents(prior!).length + (prior?.queuedEvents?.length ?? 0)
      : 0;
    const withinMergeBudget = Boolean(
      baseEvent && activeStatus &&
      currentCount + unseen.length <= ADL_MAX_MERGED_EVENTS &&
      tNow < earliestAdlAt(prior!) + ADL_MERGE_HARD_ABS_MS &&
      (prior!.batchStartedAt === undefined || tNow - prior!.batchStartedAt < ADL_MAX_TOTAL_MS) &&
      ((prior!.batchesDone ?? 0) > 0 || prior!.incident?.status === 'pending' || tNow - earliestAdlAt(prior!) < ADL_START_WINDOW_MS),
    );
    const allFreshAfterArm = Boolean(
      prior?.arm && unseen.every(o => o.created > prior.arm!.since && o.at <= tNow + ADL_CLOCK_SKEW_MS && tNow - o.at < ADL_START_WINDOW_MS),
    );

    const canMergeSameSide = Boolean(
      activeStatus && baseEvent && prior?.arm && !sameIdConflict && !isDoubleSide && allFreshAfterArm && withinMergeBudget,
    );
    if (canMergeSameSide) {
      const mergeMsg = prior!.incident!.status === 'pending'
        ? '保护单核对中，已排队同侧新增 ADL（待核清原单与实仓后合并）'
        : '收到同侧新增 ADL，将在核实原单与实仓后合并续减';
      const change = (draft: Ledger) => {
        const adl = draft.adl ??= { seen: [] };
        const keepIds = new Set([
          ...activeMergedEvents(adl).map(o => o.id),
          ...(adl.queuedEvents ?? []).map(o => o.id),
          ...unseen.map(o => o.id),
        ]);
        adl.seen = mergeSeen(adl.seen, unseen, keepIds, tNow - DAY);
        const queued = [...(adl.queuedEvents ?? []), ...unseen];
        adl.queuedEvents = queued;
        adl.incident!.at = earliestAdlAt(adl);
        adl.incident!.qty = totalFilledOf([...activeMergedEvents(adl), ...queued]);
        stopAdding(draft, mergeMsg);
        const r = ensureAdlRecovery(adl, tNow);
        r.lastHeartbeatAt = tNow;
        if (adl.incident!.status === 'checking') {
          r.phase = 'merging';
          r.nextRetryAt = tNow;
        }
        r.lastReason = mergeMsg;
        syncIncidentRecovery(adl, r);
        adl.incident!.message = mergeMsg;
      };
      return { change, soft: true, id: event.id, message: event.symbol + ' 同侧追加减仓 ' + totalFilledOf(unseen) + '，' + mergeMsg };
    }

    // Anchor the entire incident to the oldest fill, independent of REST page order.
    const collision = unseen.length > ADL_MAX_MERGED_EVENTS || sameIdConflict || isDoubleSide || activeStatus;
    const automatic = !collision && Boolean(prior?.arm) && allFreshAfterArm;
    const initial = automatic ? sorted : [event];
    // Reporting multiple verified rows does not itself authorize merging or trading.
    const summable = !sameIdConflict && !isDoubleSide;
    const initialQty = summable ? totalFilledOf(sorted) : event.filled;
    const summary = sorted.length === 1 ? '' : summable ? '同侧共 ' + sorted.length + ' 笔，'
      : '仅展示首笔，另有 ' + (sorted.length - 1) + ' 笔待核，';
    const stopReason: AdlStopReason | undefined = automatic ? undefined
      : isDoubleSide ? 'double-adl'
        : collision ? 'conflict' : undefined;
    const message = summary + (automatic ? '已停止追加，正在核实 ADL 原单和两腿实仓'
      : isDoubleSide ? '双侧同时发生 ADL 或方向冲突，已停批请人工核对原单与两腿实仓'
        : collision ? '多笔或冲突 ADL，请核对原单与两腿实仓'
          : '未获本次自动只减授权，请核对原单和两腿敞口');
    const change = (draft: Ledger) => {
      const adl = draft.adl ??= { seen: [] };
      const keepIds = new Set([
        ...(adl.event ? [adl.event.id] : []),
        ...unseen.map(o => o.id),
      ]);
      adl.seen = mergeSeen(adl.seen, unseen, keepIds, tNow - DAY);
      stopAdding(draft, message);
      if (!automatic) delete adl.arm;
      if (adl.incident?.status === 'pending') {
        adl.incident.stopReason = isDoubleSide ? 'double-adl' : 'conflict';
        clearIncidentRecoveryMeta(adl.incident);
        adl.incident.message = isDoubleSide
          ? '保护单尚未结清，又发现双侧 ADL 冲突，请按原号核对'
          : '保护单尚未结清，又发现 ADL，请按原号核对';
        return;
      }
      adl.event = event;
      delete adl.slippage;
      adl.mergedEvents = initial;
      delete adl.appliedEventIds;
      delete adl.queuedEvents;
      adl.attempts = 0;
      delete adl.fillAt;
      delete adl.batchStartedAt;
      delete adl.initialHitPrior;
      delete adl.initialTargetHeld;
      delete adl.reducedTotal;
      delete adl.batchesDone;
      adl.recovery = {
        phase: 'verifying',
        totalRecoveries: 0,
        progressRecoveries: 0,
        transientStreak: 0,
        lagStreak: 0,
        staleOpenStreak: 0,
        zeroFillStreak: 0,
        partialStreak: 0,
        restarts: 0,
        lastHeartbeatAt: tNow,
      };
      adl.incident = { symbol: event.symbol, qty: initialQty, at: event.at, discoveredAt: tNow,
        status: automatic ? 'checking' : 'review', message, orderType: 'LIMIT', maxBatches: ADL_MAX_BATCHES,
        notionalCapUsd: ADL_MAX_BATCH_NOTIONAL_USD,
        ...(stopReason ? { stopReason } : {}) };
      if (automatic) syncIncidentRecovery(adl, adl.recovery);
    };
    return { change, id: event.id, message: event.symbol + ' 减仓 ' + initialQty + '，' + message };
  }
  function report(action: AdlObservation) {
    nextAttempt = 0;
    if (action.soft) softInterrupt();
    else interrupt();
    alert(action.id, action.message);
  }
  reportPortfolioAdl(book, report);
  function observe(list: AdlOrder[]) {
    const owned = monitored();
    const relevant = list.filter(o => owned.includes(o.symbol) && o.created >= (book.state.job?.createdAt ?? 0));
    if (observePortfolioAdl(book, relevant, now(), stageObservation)) return;
    const action = stageObservation(book.state, relevant);
    if (!action) return;
    book.update(action.change);
    report(action);
  }
  async function scan() {
    const start = now(), source = key(), targets = symbols();
    if (rt.stopping() || book.blocked || !book.state.binding || !monitored().length) return;
    const current = () => !rt.stopping() && !book.blocked && key() === source;
    if (scope !== source) { checkedAt = rankAt = null; ranks = []; rankErrors = []; settledOrders.clear(); scope = source; }
    async function readOrders() {
      let list: AdlOrder[];
      const qTo = start + ADL_CLOCK_SKEW_MS;
      const qFrom = qTo - DAY;
      try { list = await rt.client().adlOrders!(qFrom, qTo, monitored()); }
      catch (error) {
        if (current()) {
          checkedAt = null;
          if (error instanceof AccountDataError) suspend('ADL 委托证据不完整，已停止自动处理，请核查原号');
          alert('history-' + Math.floor(start / 300000), '成交监测中断，请检查专户和历史委托');
        }
        return;
      }
      if (!current()) return;
      checkedAt = start;
      try {
        observe(list);
        // Bound catch-up work on long-lived positions without writing the
        // ledger every poll. Never skip an interval the read did not cover.
        const { adl, job } = book.state, idle = adl?.arm?.idle;
        if (adl && idle && job && !book.state.inBatch && job.status !== 'running' && !book.state.rebalance?.pending &&
            (!adl.incident || adl.incident.status === 'done') &&
            start - idle.checkedAt >= DAY / 2 && qFrom <= idle.checkedAt &&
            coversKnownAdl(adl, targets, job.createdAt, portfolioAdlHistory(book, list), qFrom, start)) {
          book.update(s => { s.adl!.arm!.idle!.checkedAt = start; });
        }
      }
      catch { storageFailure(); }
    }
    async function readRanks() {
      const interval = ranks.some(r => r.highest) ? 6000 : 15_000;
      if (rankAt && start >= rankAt && start - rankAt < interval) return;
      const data = await Promise.allSettled(targets.map(async sym => rt.client().adlRank!(sym)));
      if (!current()) return;
      rankAt = start;
      recordRanks(targets, data, start);
      for (const rank of ranks) {
        if (rank.highest) alert(rank.symbol + '-' + Math.floor(start / 1_800_000),
          rank.symbol + ' 上游排在最高档，CrossEx 内部 ' + rank.internal + '/5，尚不能据此判定成交');
      }
    }
    // A slow rank endpoint must not suppress the next 3-second history check.
    flight ??= readOrders().finally(() => { flight = undefined; });
    rankFlight ??= readRanks().finally(() => { rankFlight = undefined; });
    await Promise.all([flight, rankFlight]);
  }
  function view(account?: Account | null, stream?: AdlView['stream'], quotes?: Market, restoring = false): AdlView | undefined {
    const s = book.state, current = key() === scope, owned = symbols();
    if (!s.binding || (!owned.length && !s.adl?.incident)) return;
    let canArm = false;
    if (!restoring && account?.positionVersion && !s.adl?.arm && !book.blocked) {
      try { requireArmable(s, account, now()); canArm = true; }
      catch { /* 页面只预判，确认时仍须重读原账户并逐腿核实身份。 */ }
    }
    let estimates: Pick<AdlView, 'capacity' | 'exposure'> = {};
    if (current && account && quotes && !book.blocked && checkedAt && now() >= checkedAt && now() - checkedAt < 10_000) {
      try { estimates = adlEstimates(s, account, quotes, rt.market, now()); }
      catch { /* Missing ownership or valuation evidence must not break the account view. */ }
    }
    const restartNote = restoring ? '重启后正在核对历史和双腿持仓，尚未授权'
      : s.adl?.arm?.idle && s.adl.incident?.status === 'review' ? '上次 ADL 仍需人工核对，本次授权不跨重启'
      : s.adl?.arm?.idle?.restoredAt ? '重启复核通过，已恢复自动只减' : s.adl?.restartNote;
    return { enabled: !!s.adl?.arm, canArm, stream, ...estimates, symbols: owned, checkedAt: current ? checkedAt : null,
      ...(restoring ? { restoring } : {}), ...(restartNote ? { restartNote } : {}),
      rankAt: current ? rankAt : null, ranks: current ? ranks.filter(r => owned.includes(r.symbol)) : [],
      rankErrors: current ? rankErrors.filter(r => owned.includes(r.symbol)) : [],
      incident: s.adl?.incident };
  }
  function delay() {
    const adl = book.state.adl;
    if (adl?.incident?.status !== 'checking') return Infinity;
    const due = Math.max(nextAttempt, adl.recovery?.nextRetryAt ?? 0);
    return Math.max(0, due - now());
  }
  async function execute() {
    const event = book.state.adl!.event!;
    book.update(s => {
      s.adl!.attempts = (s.adl!.attempts ?? 0) + 1;
      const r = ensureAdlRecovery(s.adl!, now());
      r.lastHeartbeatAt = now();
      delete r.nextRetryAt;
      syncIncidentRecovery(s.adl!, r);
    });
    try {
      const done = await protectAdl(rt, checkClose, { settledOrders, onSettled: recordSettled, onHistory: observe, confirmLeverage });
      if (!done) {
        const scheduled = book.state.adl?.recovery?.nextRetryAt;
        nextAttempt = scheduled ?? now();
        return;
      }
    } catch (error) {
      const adl = book.state.adl!;
      const backoffFloor = readBackoffMs();
      if (adl.incident?.status === 'checking') {
        if (error instanceof PositionLag && adl.arm && !rt.stopping()) {
          let stopped = false;
          book.update(s => {
            const cur = s.adl!;
            if (cur.arm) {
              const tNow = now();
              for (const symbol of Object.keys(cur.arm.positions)) {
                const nextUpd = error.positions[symbol]?.updated;
                const prevUpd = cur.arm.positions[symbol]!.updated;
                if (nextUpd !== undefined && nextUpd > prevUpd && nextUpd <= tNow + ADL_CLOCK_SKEW_MS) {
                  cur.arm.positions[symbol]!.updated = nextUpd;
                }
              }
            }
            const outcome = applyRetryBudget(s, new AdlRetryError('lag-timeout', error.detail, 'waiting-lag', 'lag'), now(), backoffFloor);
            if (outcome.exhausted) {
              stopped = true;
              disarmAdl(s, outcome.message, outcome.stopReason);
            }
          });
          if (!stopped) {
            nextAttempt = book.state.adl?.recovery?.nextRetryAt ?? (now() + 200);
            return;
          }
        } else if (error instanceof AdlRetryError && adl.arm && !rt.stopping()) {
          let stopped = false;
          book.update(s => {
            const outcome = applyRetryBudget(s, error, now(), backoffFloor);
            if (outcome.exhausted) {
              stopped = true;
              disarmAdl(s, outcome.message, outcome.stopReason);
            }
          });
          if (!stopped) {
            nextAttempt = book.state.adl?.recovery?.nextRetryAt ?? (now() + 200);
            return;
          }
        } else if (error instanceof AdlStopError) {
          book.update(s => {
            if (s.adl?.incident?.status === 'checking') {
              s.adl.incident.stopReason = error.stopReason;
              delete s.adl.incident.currentBatchQty;
              clearIncidentRecoveryMeta(s.adl.incident);
            }
            disarmAdl(s, error.message, error.stopReason);
          });
        } else {
          book.update(s => {
            if (s.adl?.incident?.status === 'checking') {
              delete s.adl.incident.currentBatchQty;
              clearIncidentRecoveryMeta(s.adl.incident);
            }
            disarmAdl(s, (adl.batchesDone ?? 0) > 0
              ? '第 ' + ((adl.batchesDone ?? 0) + 1) + ' 批前原单、归属、实仓或盘口未核清，已停批请人工核对'
              : '原单、归属、实仓或盘口未核清，未发保护单，请人工核对', 'conflict');
          });
        }
      } else if (adl.incident?.status === 'review' && !adl.incident.stopReason) {
        book.update(s => {
          delete s.adl!.arm;
          delete s.adl!.incident!.currentBatchQty;
          clearIncidentRecoveryMeta(s.adl!.incident!);
          if (error instanceof AdlStopError) {
            Object.assign(s.adl!.incident!, { stopReason: error.stopReason, message: error.message });
          } else {
            const hasConcurrentAdl = s.adl!.incident!.message.includes('又发现 ADL');
            Object.assign(s.adl!.incident!, {
              stopReason: 'conflict',
              ...(hasConcurrentAdl ? {} : {
                message: '第 ' + (s.adl!.batchesDone ?? 1) + ' 批成交后授权、原单或实仓复核未通过，已停批请人工核对',
              }),
            });
          }
        });
      }
    }
    const incident = book.state.adl?.incident;
    if (incident) {
      // Preserve arm while a clean ADL order is pending background reconciliation.
      if (incident.status === 'review' && book.state.adl?.arm) {
        book.update(s => { delete s.adl!.arm; });
      }
      if (incident.status !== 'pending' || !book.state.adl?.arm) return;
      const batchNote = incident.batches !== undefined && incident.maxBatches !== undefined
        ? '（' + incident.batches + '/' + incident.maxBatches + ' 批）' : '';
      alert(event.id + '-pending-' + (incident.batches ?? 0), incident.message + (incident.target ? ' · ' + incident.target + ' 已核减 ' +
        (incident.reduced ?? '待核') + ' / ' + incident.requested + batchNote : ''));
    }
  }
  return { poll: scan, view, delay, execute, drain: () => Promise.allSettled([flight, rankFlight]),
    hasHighestRank: () => ranks.some(r => r.highest),
    recordSettled,
    pushed(row: Record<string, unknown>) {
      if (typeof row.symbol !== 'string' || !monitored().includes(row.symbol)) return;
      try {
        let event: AdlOrder;
        try { event = parseAdlOrder(row, book.state.binding!.uid); }
        catch {
          suspend('收到未核实的 ADL 推送，已停止自动处理，请核查原号');
          alert('push-' + Math.floor(now() / 300000), 'ADL 推送字段不完整，请核实原单与敞口');
          return;
        }
        observe([event]);
      }
      catch { storageFailure(); }
      void scan().catch(storageFailure);
    },
  };
}
