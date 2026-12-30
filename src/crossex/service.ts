import { randomUUID } from 'node:crypto';
import { canonical, createPortfolio, type EngineHooks } from './portfolio.ts';
import { executePairLeverage } from './pair-leverage-command.ts';
import { otherLegResult } from './pair-leverage.ts';
import { applyPortfolioStop } from './portfolio-ledger.ts';
import { portfolioErrors } from './portfolio-policy.ts';
import { conflictAccount } from './portfolio-handoff.ts';
import {
  ADL_MAX_PENDING_RECOVERIES, ADL_PENDING_BACKOFF_MS, adlFirstDeadline, adlHardDeadline, applyAdlRestart, armAdl,
  createAdlMonitor, disarmAdl, ensureAdlRecovery, idleAdlCandidate, IdleAdlHistoryError, verifyIdleAdl,
} from './adl.ts';
import { adlStream } from './adl-stream.ts';
import { autoResumeAt, autoResumeJob, checkLateClosePush, checkLateMakerClosePush, grantAutoResume, HEDGE_WAIT_MS, runAutoResume } from './auto-resume.ts';
import { canCheckMakerConflict, fullMakerConflict } from './auto-conflict.ts';
import { needsRejectCheck, rejectPause, REJECT_REVIEW } from './entry-rejects.ts';
import { ContractError, exactSecretKeys } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { holdAccountLocks } from '../live/setup.ts';
import { nyseMarketCloseInfo } from '../market/nyse-calendar.ts';
import { validTradeRequestId } from '../trade-request.ts';
import { AccountDataError, createClient, makerBase, OrderRejected, ReadFailure } from './client.ts';
import { createCatalog, type CatalogQuery } from './catalog.ts';
import { readCredentials, saveCredentials, validateCredentials } from './credentials.ts';
import { absentAfter, conflictHandoffAfter, executeAcceptedBalance, executeBatch, executeHedgeTick, inferPendingHedge, markRestart, reconcile, transition, unknownIocHandoffAfter, verifyHandoff, verifyHandoffConflict, verifyMissing, verifyLeverage, verifyReconcile, verifyResolveConflict, type Runtime } from './execution.ts';
import { capturePush, checkLateRouterEvidence, disputedFirstMessage, privateReads, rememberEvidence, watchEvidence } from './evidence.ts';
import { computePairPricing, estimatePairBatchUsd, executeAcceptedGenericBalance, isPairCleanlyMatched, pickTierForNotional, reconcileGenericPending } from './generic-exec.ts';
import { pricePairBalance } from './pair-pricing.ts';
import { currentAsterQuote, hasAsterLeg } from './aster-rules.ts';
import { mainHyperliquidQuote } from './limit-orders.ts';
import { active, D, isFlat, matched, matchedPairPositions, parseBalanceStrategy, parsePlan, parseShort, parseSlippageBps, requireBalanceDirection, requireBalanceReady, requireCurrent, requireLeverageReady, requireOwned, requirePairBalanceReady, requirePlan, requireTradingPair, residualInfo } from './guards.ts';
import { analyzeCrossExHistory, buildCrossExLocalHistory, historyRowKey, type CrossExLocalHistoryQuery, type CrossExLocalHistorySnapshot, type HistoryAnalysis } from './history.ts';
import { historyRepairBatches } from './history-repairs.ts';
import { hedgeQuality } from './hedge-quality.ts';
import { executionReason, logCheck } from './open-retry.ts';
import { createOpeningScan, OPENING_ORDER_LIMIT } from './opening-history.ts';
import { EXIT_DAY } from './exit-conditions.ts';
import { requireExitBalance, requireExitOwnership } from './conditional-exit.ts';
import { readFundingHistory } from './funding-history.ts';
import { currentPair, unsettled } from './portfolio-risk.ts';
import { conflict, digest, emptyEvidence, makerCloseReview, openLedger, venues, type Command, type ExecutionRecord, type Ledger } from './ledger.ts';
import { createMarket, executionRead, type Market, type MarketFeed } from './market.ts';
import {
  accountLevFor,
  accountMaxLevFor,
  accountPosFor,
  accountRisksFor,
  activeOwnedSymbols,
  baseCoinOf,
  canReadOpeningHistory,
  continuousRepriceScope,
  closeOrderSide,
  collectRequiredSymbols,
  collectTrackedSymbols,
  defaultPair,
  fxRateForCoin,
  hasNonLegacyOwned,
  intentSymbol,
  koreaPair,
  isLegacyExecution,
  canRestoreClose,
  closeRestoreGrant,
  isLegacyKoruPair,
  isLegacyVenue,
  isVenue,
  legacyKoruPair,
  legacyKoruSymbol,
  limitOnlyVenue,
  openOrderSide,
  ownedQtyFor,
  ownedSymbolMap,
  pairKey,
  parsePairConfig,
  isTradingPair,
  isTradingSymbol,
  READ_ONLY_MARKET,
  parseSymbolInfo,
  quoteCoinOf,
  residualInfoForPair,
  resolveMakerLeg,
  resolvePair,
  splitKoruOpen,
  supportsMinSpread,
  resolveRoleSpecs,
} from './pair.ts';
import { leverageCheck, priceBalance, pricePlan } from './pricing.ts';
import { calibratePositionPnl } from './pnl-calibration.ts';
import {
  assertRebalancePreviewReady,
  buildRebalanceView,
  computeRebalanceMetrics,
  closeWindow, emptyRebalanceState, hasCloseRemainder, observeClosePositions,
  executeRebalance,
  isDueAutoRebalance,
  MAX_CONSECUTIVE_ZERO_FILLS,
  parseRebalanceConfig,
  resolvePendingRebalance,
  rebalancePositionVersion,
  verifyHandoffRebalanceConflict,
  verifyMissingRebalance,
} from './rebalance.ts';
import { matchesMaker, recoverMaker } from './rpi.ts';
import { connectMaker, MAX_MAKER_RECONNECTS, recheckMakerGroup } from './maker-state.ts';
import { canReconnect, privateFailureMessage } from './private-stream.ts';
import { ALL_VENUES, isTradingVenue, isFokMode, isGenericChildOrder, isGenericFirstText, isMakerMode, isMakerTif, makerBatch, MAKER_MODES, usesKoruOpenRecovery } from './types.ts';
import type { Account, BalancePreview, Credentials, CrossExHistoryPage, HistoryKind, HistoryQuery, HistoryStreamStatus, HistoryTruncatedReason, HistoryVenueFilter, HistoryView, Intent, Job, LegacyVenue, Order, PairConfig, Preview, RebalancePreview, Receipt, ShortVenue, State, Trade, Venue } from './types.ts';

const HISTORY_PAGE_SIZE = 100;
const HISTORY_BATCH_PAGES = 5;
const HISTORY_BATCH_DEADLINE_MS = 12_000;
const HISTORY_MAX_CONCURRENCY = 3;
const HISTORY_MAX_PAGES_PER_STREAM = 50;
const HISTORY_MAX_ROWS_PER_KIND = 10_000;
const HISTORY_STALE_MS = 60_000;
const HISTORY_EVICT_MS = 10 * 60_000;
const ACCOUNT_OPEN_ORDERS_MAX_AGE_MS = 6_000;
const HISTORY_VIEWS = new Set<HistoryView>(['trades', 'pairs', 'unmatched']);
const HISTORY_VENUE_FILTERS = new Set<HistoryVenueFilter>(['ALL', ...ALL_VENUES]);
const HISTORY_PAGE_SIZES = new Set<number>([20, 50, 100]);

function pendingLeverageView(pending: Ledger['leverage']): State['pendingLeverage'] {
  if (!pending) return null;
  const { venue, symbol, target, requestedAt, requestId } = pending;
  return { venue, ...(symbol && { symbol }), target, requestedAt, requestId };
}

interface HistoryStreamCache<T extends Order | Trade> {
  venue: Venue;
  symbol: string;
  kind: HistoryKind;
  rows: Map<string, T>;
  loadedPages: number;
  nextPage: number;
  complete: boolean;
  hasMore: boolean;
  truncatedReason: HistoryTruncatedReason | null;
  error: string | null;
  overlapDetected: boolean;
  reportedTotal: number | null;
}

interface HistoryCache {
  bindingVersion: string;
  uid: string;
  bindingFingerprint: string;
  symbolsKey: string;
  loadedAt: number;
  lastAccessAt: number;
  orderStreams: Map<string, HistoryStreamCache<Order>>;
  tradeStreams: Map<string, HistoryStreamCache<Trade>>;
  mergedOrders: Order[];
  mergedTrades: Trade[];
  openOrdersIncluded: boolean;
  analysis: HistoryAnalysis;
}

function emptyStream<T extends Order | Trade>(venue: Venue, symbol: string, kind: HistoryKind): HistoryStreamCache<T> {
  return {
    venue, symbol, kind, rows: new Map<string, T>(), loadedPages: 0, nextPage: 1,
    complete: false, hasMore: true, truncatedReason: null, error: null,
    overlapDetected: false, reportedTotal: null,
  };
}

function cloneStream<T extends Order | Trade>(source: HistoryStreamCache<T>): HistoryStreamCache<T> {
  return { ...source, rows: new Map(source.rows) };
}

function toStreamStatus<T extends Order | Trade>(stream: HistoryStreamCache<T>): HistoryStreamStatus {
  return {
    venue: stream.venue,
    kind: stream.kind,
    loadedPages: stream.loadedPages,
    loadedRows: stream.rows.size,
    complete: stream.complete,
    hasMore: stream.hasMore,
    truncatedReason: stream.truncatedReason,
    error: stream.error,
    overlapDetected: stream.overlapDetected,
    reportedTotal: stream.reportedTotal,
  };
}

function compareDesc<T extends { at: number; id: string; venue: Venue }>(a: T, b: T) {
  return b.at - a.at || b.id.localeCompare(a.id) || a.venue.localeCompare(b.venue);
}

const fingerprint = ({ key, secret }: Credentials) => digest(JSON.stringify([key, secret]));
export const sessionScope = (subject: string) => digest('crossex:page:' + subject);
const reason = (error: unknown) => error instanceof Error && /^(CrossEx|请先在 CrossEx|同一 CrossEx|持仓与实时杠杆)/.test(error.message)
  ? error.message : 'CrossEx 请求失败，请核对账户、权限与网络';
const options = {
  portfolio: ['bindingVersion', 'version', 'action'],
  setup: ['credentials', 'bindingVersion'], leverage: ['venue', 'leverage', 'uid', 'expectedLeverage'],
  'settle-leverage': ['pendingRequestId', 'uid', 'observed'], start: ['previewId'], control: ['jobId', 'action'],
  balance: ['previewId'], rebalance: ['previewId'], 'rebalance-config': ['config'],
};
export type Operation = keyof typeof options;
/** new-risk 为新开仓，hedge 为已成交腿的对冲、补腿与残腿恢复，不受开仓熔断限制。 */
export type CrossExL205Purpose = 'new-risk' | 'hedge';
export interface CrossExL205CheckInput {
  readonly action: 'open' | 'close';
  /** 缺省按新开仓处理。 */
  readonly purpose?: CrossExL205Purpose;
  readonly uid: string;
  readonly venues: readonly Venue[];
  readonly symbol: string;
  readonly symbols?: readonly string[];
  readonly notionalUsd: number | null;
  readonly reserve: boolean;
}
export interface CrossExL205Snapshot {
  readonly configured: boolean;
  readonly uid: string | null;
  readonly blocked: boolean;
  readonly lockMissing: boolean;
  readonly busy: boolean;
  readonly venues: readonly Venue[];
  readonly symbol: string;
  readonly symbols?: readonly string[];
  readonly reason: string | null;
}
export interface ServiceOptions {
  dividendDesk?: () => {
    check(plan: Job['plan'], quotes?: import('./market.ts').Market, account?: Account): void;
    reset(plan: Job['plan']): string;
  } | undefined;
  notifyOnce?: import('./task-alerts.ts').CrossExNotify;
  log?: (line: string) => void;
  dir: string;
  assertWriter: () => void;
  market?: MarketFeed;
  now?: () => number;
  clientFactory?: typeof createClient;
  holdLocks?: typeof holdAccountLocks;
  pause?: Runtime['pause'];
  /** 可选平台级 L205 发单前仲裁检查钩子（只读冲突核对 + 可选配额预留）。 */
  checkL205?: (input: CrossExL205CheckInput) => (() => void) | void;
  /** 设为 false 时，分批任务停下后不自动续跑，保留原现场供人工处理。 */
  autoResume?: boolean;
}
export interface CrossExLocalSnapshot {
  readonly portfolio?: import('./types.ts').PortfolioView;
  readonly now: number;
  readonly revision: number;
  readonly configured: boolean;
  readonly bindingVersion: string;
  readonly accountUid: string | null;
  readonly ledgerBlocked: boolean;
  readonly working: boolean;
  readonly commanding: boolean;
  readonly inBatch: boolean;
  readonly leverageBlocked: string | null;
  readonly pendingLeverage: State['pendingLeverage'];
  readonly absentAfter: number | null;
  readonly conflictHandoffAfter?: number | null;
  readonly unknownIocHandoffAfter?: number | null;
  readonly pendingId: string | null;
  readonly pendingFill: string;
  readonly pendingPositive: boolean;
  readonly pendingConflict: boolean;
  readonly pendingTrades: readonly string[];
  readonly iocId?: string | null;
  readonly iocFill?: string | null;
  readonly iocPositive?: boolean;
  readonly iocConflict?: boolean;
  readonly owned: State['owned'];
  readonly ownedBySymbol?: Record<string, string>;
  readonly activePair?: PairConfig;
  readonly residualOwned?: boolean;
  readonly quoteRates?: { at: number; assetPrices: Record<string, string> };
  readonly dividendPosition?: Job['plan'];
  readonly rebalance?: State['rebalance'];
  readonly job: State['job'];
  readonly notice: string | null;
}

export {
  buildCrossExLocalHistory,
  CROSSEX_LOCAL_HISTORY_STATUSES,
  CROSSEX_LOCAL_HISTORY_VIEWS,
  type CrossExLocalHistoryQuery,
  type CrossExLocalHistorySnapshot,
  type CrossExLocalHistoryStatus,
  type CrossExLocalHistoryViewMode,
} from './history.ts';

export function openCrossEx(options: ServiceOptions) {
  return createPortfolio(options, openEngine);
}

// 连续部分平仓只保留同一组的普通开仓参数，不复制执行授权、账户读数或历史任务链。
function previousOpening(job: Job | null, pair: PairConfig): Job['previousOpen'] {
  if (!job || job.plan.dividendMandate || pairKey(resolvePair(job.plan)) !== pairKey(pair)) return;
  if (job.plan.action === 'close') return job.previousOpen;
  const { mode, makerLeg, hedgeOrderType, qty, slice, intervalSec, spreadBps, slippageBps, feeBps, dividend, korea } = job.plan;
  return { qty, slice, intervalSec, spreadBps, slippageBps, feeBps, dividend,
    ...(mode && { mode }), ...(makerLeg && { makerLeg }), ...(hedgeOrderType === 'market' && { hedgeOrderType }), ...(korea && { korea }) };
}

function openEngine({ dividendDesk, dir, assertWriter, now = Date.now, market = createMarket(), clientFactory = createClient, holdLocks = holdAccountLocks, pause, checkL205, notifyOnce, log, autoResume = true }: ServiceOptions, hooks: EngineHooks) {
  const allowAutoResume = (draft: Ledger, { restoreClose, continuousReprice }: Record<string, unknown> = {}) => {
    const job = draft.job!;
    delete job.singleCloseRepriceUntil;
    grantAutoResume(job, autoResume);
    if (continuousReprice !== undefined) {
      const scope = continuousReprice === true && autoResume && continuousRepriceScope(job.plan);
      if (scope === 'singleClose' && !job.autoResume) job.singleCloseRepriceUntil = job.validUntil;
      else if (scope === 'split' && job.autoResume?.generic) job.autoResume.continuousRepriceUntil = job.validUntil;
      else throw conflict('请重新确认持续追价条件');
    }
    if (restoreClose === undefined) return;
    if (restoreClose !== true || !canRestoreClose(job.plan) || !matched(draft.owned, job.plan.short) ||
        !draft.binding || draft.dividendPosition || job.pending || job.ioc || job.pendingHedge) {
      throw conflict('请重新确认执行模式');
    }
    if (job.autoResume) job.autoResume.restoreClose = {
      binding: draft.bindingVersion, until: job.validUntil,
      base: new D(draft.owned.GATE).plus(job.done).toFixed(), done: job.done, sent: 0,
    };
  };
  const alerts = new Map<string, number>();
  const warn = (key: string, detail: string) => {
    if (!notifyOnce || (alerts.get(key) ?? 0) > now()) return;
    try {
      notifyOnce('cx-ewy-' + key + '-' + Math.floor(now() / 300000), '【CrossEx KORU/EWY 风险】' + detail);
      alerts.set(key, now() + 300000);
    } catch { /* 通知故障不影响账本 */ }
  };
  let wakeup: (() => void) | undefined;
  function wake() {
    wakeup?.();
    wakeup = undefined;
  }
  const book = openLedger(dir, assertWriter, wake, now, notifyOnce, hooks.store, hooks.id, hooks.pair);
  hooks.register(book);
  let stopping = false, working = false, commanding: Command | undefined, context: RunContext | undefined;
  let killFence = 0;
  let openPauseFence = 0;
  let commandDone: (() => void) | undefined;
  const previews = new Map<string, { subject: string; revision: number; view: Preview; asterMarket?: Market }>();
  const balancePreviews = new Map<string, { subject: string; revision: number; view: BalancePreview }>();
  const rebalancePreviews = new Map<string, { subject: string; revision: number; view: RebalancePreview; positionVersion?: string }>();
  const rebalanceReads = new Map<string, symbol>();
  const catalogSvc = createCatalog(undefined, { log });
  const dividendPosition = (s = book.state) => isFlat(s.owned, s.ownedBySymbol) ? undefined : s.dividendPosition;
  const currentActivePair = (override?: PairConfig): PairConfig => {
    if (override) return override;
    if (book.state.job?.plan && (active(book.state) || ['running', 'paused', 'review'].includes(book.state.job.status))) {
      return resolvePair(book.state.job.plan);
    }
    return book.state.activePair ?? defaultPair();
  };
  let automaticCheck = false, halted = false, stopPending = false;
  const blocked = () => halted || book.blocked;
  let nextCheck = 0, nextHedgeAt = 0, consecutiveQuoteErrors = 0;
  type StateSnapshot = {
    quotes: State['market'];
    account: State['account'];
    accountError: string | null;
    historyError: string | null;
    historyLoaded: boolean;
    orders: State['orders'];
    trades: State['trades'];
    ordersTruncated: boolean;
    tradesTruncated: boolean;
  };
  const inflightStates = new Map<string, Promise<StateSnapshot>>();
  let latestAccountCache: { account: Account; bindingFingerprint: string; updatedAt: number } | null = null;
  function readRecentExecutions() { return book.recentExecutions(10_000); }
  // 账户记录覆盖全部组合，按各自的结算顺序核对补单。单组持仓校准只取本组 rows。
  function repairs(groups: Map<string, ExecutionRecord[]>, orders: readonly Order[]) {
    const links: Record<string, string> = {};
    for (const rows of groups.values()) Object.assign(links, historyRepairBatches(rows, orders));
    return links;
  }
  let historyEpoch = 0;
  let openingCache: {
    revision: number; lastAccess: number; scan: ReturnType<typeof createOpeningScan>;
    flight?: Promise<void>;
  } | null = null;
  let historyCache: HistoryCache | null = null;
  let historyInflight: { bindingVersion: string; epoch: number; symbolsKey: string; mode: 'initial' | 'refresh' | 'loadMore'; promise: Promise<HistoryCache> } | null = null;
  function clearAccountHistory() {
    historyEpoch++;
    historyCache = null;
    historyInflight = null;
  }
  function clearHistoryCache() {
    openingCache = null;
    clearAccountHistory();
  }
  let idleGrant = idleAdlCandidate(book.state, autoResume);
  try {
    if (book.state.adl?.arm) book.update(s => {
      applyAdlRestart(s, now(), autoResume);
      if (idleGrant) s.adl!.restartNote = '重启后未恢复自动只减，请核对账户、委托、ADL 历史和双腿持仓';
    });
    markRestart(book, now(), autoResume && (!fullMakerConflict(book.state) || canCheckMakerConflict(book.state)));
  } catch (error) { book.close(); throw error; }
  automaticCheck = Boolean(book.state.inBatch && book.state.job?.status === 'review' && !book.state.job.autoResume &&
    !book.state.closeReview && !book.state.rebalance?.pending && !fullMakerConflict(book.state));

  let held: { uid: string; release(): void } | undefined;
  function release() {
    runtime.link?.close();
    runtime.link = undefined;
    held?.release();
    held = undefined;
  }
  async function acquire(uid: string, allowStopping = false) {
    if (held?.uid === uid) return;
    if (held) throw conflict('已有其他 CrossEx 账户占用');
    let lock: Awaited<ReturnType<typeof holdLocks>>;
    try { lock = await holdLocks([{ venue: 'gate-crossex', accountId: uid }]); }
    catch { throw conflict('无法取得本机 CrossEx 账户锁，请检查 Linux 环境及同一 UID 的其他服务'); }
    try {
      if (allowStopping) assertWriter();
      else assertActive();
    }
    catch (error) { lock.release(); throw error; }
    held = { uid, release: () => lock.release() };
  }
  // Lock the persisted UID before recovery. A conflict disables CrossEx writes only.
  const ready = book.state.binding ? acquire(book.state.binding.uid).catch(() => {}) : Promise.resolve();

  function assertActive() {
    assertWriter();
    if (stopping || context?.stopped()) throw conflict('服务正在停止，禁止追加委托');
  }
  function connected() {
    if (!held || held.uid !== book.state.binding?.uid) throw conflict('未取得本机 CrossEx 账户锁，请核查同 UID 服务后重新验证连接');
    const creds = readCredentials(dir);
    if (!creds || fingerprint(creds) !== book.state.binding?.fingerprint) throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
    return creds;
  }
  function client(guard?: () => void, extraSymbols?: readonly string[]) {
    const credentials = connected();
    // The hedge may construct its client after ADL interrupted the first leg.
    // Keep this whole tick on the original generation, including late IOC clients.
    const generation = working ? batchAdlFence : adlFence;
    const tracked = () => {
      const rebPending = book.state.rebalance?.pending;
      const extras = [
        ...(book.state.leverage?.symbol ? [book.state.leverage.symbol] : []),
        ...(book.state.leverage?.pairProgress ? [book.state.leverage.pairProgress.symbol] : []),
        ...(rebPending ? [rebPending.pair.legA.symbol, rebPending.pair.legB.symbol, intentSymbol(rebPending.intent)] : []),
        ...(book.state.job?.pending ? [intentSymbol(book.state.job.pending)] : []),
        ...(book.state.job?.ioc ? [intentSymbol(book.state.job.ioc)] : []),
        ...(extraSymbols ?? []),
      ];
      return collectRequiredSymbols(currentActivePair(), book.state.owned, book.state.ownedBySymbol, [...extras, ...hooks.tracked()]);
    };
    return hooks.wrap(clientFactory(credentials, undefined, () => {
      assertActive();
      if (blocked() || !guard || generation !== adlFence || fingerprint(connected()) !== fingerprint(credentials)) throw conflict('连接或执行授权已变化');
      guard();
    }, book.state.binding!.uid, undefined, tracked), book);
  }
  const normL205Sym = (sym: string) => {
    const p = parseSymbolInfo(sym);
    return p ? `${p.base}${p.quote}` : 'KORUUSDT';
  };
  const guardL205Open = (short: ShortVenue, notionalUsd: number | null, reserve: boolean, pair?: PairConfig, singleMargin?: string, purpose: CrossExL205Purpose = 'new-risk'): (() => void) | void => {
    if (reserve && (notionalUsd === null || !Number.isFinite(notionalUsd) || notionalUsd <= 0)) {
      throw conflict('L205 配额预留名义金额须为正有限数');
    }
    const uid = book.state.binding?.uid ?? held?.uid ?? '';
    const activeP = pair ?? legacyKoruPair(short);
    const syms = [...new Set([normL205Sym(activeP.legA.symbol), normL205Sym(activeP.legB.symbol)])];
    const vs = [...new Set<Venue>([activeP.legA.venue, activeP.legB.venue])];
    return hooks.reserve(activeP, notionalUsd, reserve, () =>
      checkL205?.({ action: 'open', purpose, uid, venues: vs, symbol: syms[0] ?? 'KORUUSDT', symbols: syms, notionalUsd, reserve }), singleMargin);
  };
  const realPause = (ms: number) => (ms > 0 ? new Promise<void>(resolve => setTimeout(resolve, ms)) : Promise.resolve());
  function holdRouterReview() {
    halted = stopPending = true;
    book.holdPortfolioStop();
    runtime.stopMaker?.();
  }
  const reads = privateReads(book, now, holdRouterReview, hooks.routerPeers);
  function checkDividend(plan: Job['plan'], quotes?: import('./market.ts').Market, account?: Account) {
    if (!plan.dividendMandate) return;
    const desk = dividendDesk?.();
    if (!desk) throw conflict('除息服务不可用');
    desk.check(plan, quotes, account);
  }
  const runtime: Runtime = {
    checkDividend,
    book, market, client, now, reads,
    async conflictAccount(watch, requireComplete) {
      const options = requireComplete ? { requireComplete } : undefined;
      if (hooks.store.rows.size === 1) return client().account(watch, undefined, options);
      assertActive();
      const raw = await clientFactory(connected(), undefined, undefined, book.state.binding!.uid, undefined, () => ['*']).account(watch, undefined, options);
      if (requireComplete) {
        // 版本可能只覆盖部分仓位。扣除别组之前逐腿确认原始编号和创建时间均参与了版本计算。
        const identities = makerBase(raw)?.positionsBySymbol;
        for (const [symbol, qty] of Object.entries(ownedSymbolMap(raw.positions, raw.positionsBySymbol))) {
          if (qty === '0') continue;
          const identity = identities?.[symbol];
          if (!raw.positionVersion || !identity || !/^[1-9]\d{0,39}$/.test(identity[0]) ||
              !/^[1-9]\d{12}$/.test(identity[1]) || Number(identity[1]) > raw.at + 1000) {
            throw conflict('持仓身份已变化，请刷新后重新核实');
          }
        }
      }
      const states = new Map([...hooks.store.rows].map(([id, r]) => [id, r.state]));
      return conflictAccount(raw, states, hooks.id, now());
    },
    async prepareMaker() {
      const { job, bindingVersion, binding } = book.state;
      const current = runtime.link;
      if (current?.ws.alive && current.job === job!.id && current.binding === bindingVersion) return;
      const sameBindingLink = current && current.job === job!.id && current.binding === bindingVersion ? current : undefined;
      const prior = sameBindingLink && usesKoruOpenRecovery(job!.plan) ? sameBindingLink : undefined;
      const fence = killFence;
      const cancelled = () => killFence !== fence || runtime.stopping() || book.state.job?.status !== 'running';
      const checkReconnect = () => {
        assertActive();
        const s = book.state;
        if (killFence !== fence || blocked() || s.bindingVersion !== bindingVersion || s.binding?.uid !== binding?.uid ||
            s.job?.id !== job!.id || s.job?.status !== 'running' || s.job.stopRequested || s.job.pending ||
            s.job.ioc || s.job.pendingHedge || s.pendingConflict || s.pendingIdentityConflict || s.pendingReads ||
            s.rebalance?.pending || !matched(s.owned, job!.plan.short)) {
          throw conflict('私有连接重建期间任务、账户或委托状态已变化');
        }
        connected();
      };
      if (prior) {
        checkReconnect();
        // Between batches there is no active evidence consumer. An update on
        // the retired stream may contradict a still-lagging REST snapshot.
        if (prior.version !== (prior.verified?.version ?? 0)) {
          throw conflict(privateFailureMessage(prior.ws) + '，断线前有未核实的专户推送，请核对后继续');
        }
        if (prior.reconnects >= MAX_MAKER_RECONNECTS) throw conflict(privateFailureMessage(prior.ws) + '，已达重连上限');
        if (!canReconnect(prior.ws) || prior.ws.uid !== binding?.uid ||
            prior.lastGroup.some(o => !o.terminal || !['CANCELLED', 'FILLED'].includes(o.status))) {
          throw conflict(privateFailureMessage(prior.ws) + '，不满足自动重连条件，请核对后继续');
        }
      }
      current?.close();
      runtime.link = undefined;
      const api = client();
      if (!api.openMaker) {
        if (prior) throw conflict('当前连接无法重建私有通道');
        return;
      }
      const restore = !!closeRestoreGrant(job!, bindingVersion);
      const makerClose = job!.plan.action === 'close' && (continuousRepriceScope(job!.plan) ||
        (job!.plan.exit && isMakerMode(job!.plan.mode)));
      const auditUid = restore || (usesKoruOpenRecovery(job!.plan) && splitKoruOpen(job!.plan)) ? binding?.uid : undefined;
      const open = api.openMaker;
      const next = await connectMaker((notify, lost) => open((channel, row, at) => {
        if ((channel === 'order' || channel === 'usertrades') && book.state.bindingVersion === bindingVersion) {
          try { reads.routerVeto(row, channel === 'usertrades'); }
          catch { /* 接收反证的组合已独立停发，仍须检查当前组合。 */ }
        }
        if ((channel === 'order' || channel === 'usertrades') && book.state.bindingVersion === bindingVersion &&
            book.state.job?.id === job!.id && (book.state.job.genericRepair || book.state.inBatch)) {
          try {
            const trade = channel === 'usertrades';
            checkLateRouterEvidence(book, row, trade, now());
            // 未安装专属监听时，空闲等待中的本批首腿、补差和只减回退仍须采集反证。
            const pending = book.state.job.pending?.text;
            if (!runtime.link?.notify && pending && (isGenericFirstText(pending) || isGenericChildOrder(pending))) {
              capturePush(book, row, trade);
            }
          } catch { holdRouterReview(); }
        }
        if (makerClose && (channel === 'order' || channel === 'usertrades') &&
            book.state.bindingVersion === bindingVersion && book.state.job?.id === job!.id) {
          try {
            if (checkLateMakerClosePush(book, row, channel === 'usertrades', now())) runtime.stopMaker?.();
          } catch { halted = true; book.holdCloseReview(); runtime.stopMaker?.(); }
        }
        if (restore && (channel === 'order' || channel === 'usertrades') && book.state.bindingVersion === bindingVersion &&
            book.state.job?.id === job!.id) {
          const trade = channel === 'usertrades';
          try {
            if (checkLateClosePush(book, row, trade, at, now())) return;
            const pending = book.state.job?.pending;
            if (pending?.tif === 'FOK' && /^koru-b[rh]-/.test(pending.text)) capturePush(book, row, trade);
          } catch { halted = true; }
        }
        if (channel === 'order' && row.attribute === 'ADL' && row.user_id === binding?.uid &&
            book.state.bindingVersion === bindingVersion && book.state.job?.id === job!.id) {
          adl.pushed(row);
        } else if (row.attribute === 'ADL' && row.user_id === binding?.uid && book.state.job?.id === job!.id &&
            (book.state.job.autoResume || book.state.job.singleCloseRepriceUntil !== undefined ||
              (book.state.job.plan.exit && book.state.job.status === 'running'))) {
          // 逐笔或持仓先带 ADL 标记时，减仓委托可能尚未推送，不能续跑。
          try {
            book.update(s => {
              delete s.job!.autoResume;
              delete s.job!.singleCloseRepriceUntil;
              if (s.job!.plan.exit) transition(s, 'paused', '发现 ADL 推送，条件退出授权结束，请核对两腿持仓', now());
            });
            if (job!.plan.exit) runtime.stopMaker?.();
          } catch { halted = true; }
        }
        notify(channel, row, at);
      }, lost), job!.id, bindingVersion, auditUid, prior, now, restore);
      try {
        if (prior && cancelled()) { next.close(); return; }
        assertActive();
        if (prior) {
          checkReconnect();
          if (next.ws.uid !== binding?.uid || !next.ws.alive) throw conflict('重连后私有通道或账户不符');
          await recheckMakerGroup(api, prior.lastGroup);
          if (cancelled()) { next.close(); return; }
          checkReconnect();
          if (next.version || !next.ws.alive) throw conflict('重连核对期间私有推送已变化，请核对原单');
          next.lastGroup = prior.lastGroup;
          next.reconnects = prior.reconnects + 1;
          if (prior.verified) next.verified = { ...prior.verified, version: next.version };
        }
        if (sameBindingLink?.idleAvailable) {
          const prev = next.idleAvailable;
          next.idleAvailable = prev
            ? { at: Math.max(prev.at, sameBindingLink.idleAvailable.at), value: D.min(prev.value, sameBindingLink.idleAvailable.value).toFixed() }
            : { ...sameBindingLink.idleAvailable };
        }
        runtime.link = next;
      } catch (error) {
        next.close();
        if (next.idleAssetIssue) throw conflict(executionReason(error, '重连核对失败') + '，' +
          new Date(next.idleAssetIssue.at).toISOString() + ' ' + next.idleAssetIssue.reason);
        throw error;
      }
    },
    pause: pause ?? (ms => (context && !stopping && !context.stopped()) ? context.pause(ms) : realPause(ms)),
    stopping: () => stopping || Boolean(context?.stopped()),
    killFence: () => killFence,
    portfolioScope: hooks.id,
    priceRisk: hooks.priceRisk,
    checkL205BeforeOpen: (plan, notionalUsd, reserve = true, singleMargin, purpose) =>
      guardL205Open(plan.short, notionalUsd, reserve, resolvePair(plan), singleMargin, purpose),
    // During drain only this exact cancellation is authorized. The writer and account lock
    // are still required, even after a disk failure or the stop signal.
    async cancelMaker(intent, orderId) {
      const credentials = connected(), uid = held!.uid;
      const matchesGenericMaker = (job: Job, target: Intent) => {
        if (!isMakerMode(job.plan.mode) || !isMakerTif(target.tif)) return false;
        if (target.tif !== MAKER_MODES[job.plan.mode].tif) return false;
        const batch = makerBatch(target.text, target.tif);
        if (!batch || batch.mode !== job.plan.mode || batch.prefix !== 'cx') return false;
        const pair = resolvePair(job.plan);
        const { makerSpec } = resolveRoleSpecs(pair, resolveMakerLeg(job.plan));
        const closing = job.plan.action === 'close';
        const expectedSide = closing ? closeOrderSide(makerSpec.side) : openOrderSide(makerSpec.side);
        return target.venue === makerSpec.venue
          && intentSymbol(target) === makerSpec.symbol
          && target.side === expectedSide
          && target.reduceOnly === closing
          && (target.orderType === undefined || target.orderType === 'LIMIT');
      };
      const guard = () => {
        assertWriter();
        const job = book.state.job;
        const legacy = Boolean(job && isLegacyExecution(job.plan));
        const matchedIntent = Boolean(job?.pending && (legacy
          ? matchesMaker(job, intent) && matchesMaker(job, job.pending)
          : matchesGenericMaker(job, intent) && matchesGenericMaker(job, job.pending)));
        if (!job?.pending || !matchedIntent ||
            job.pending.venue !== intent.venue || intentSymbol(job.pending) !== intentSymbol(intent) ||
            job.pending.text !== intent.text || job.pending.price !== intent.price || job.pending.qty !== intent.qty ||
            book.evidence.pendingId !== orderId || book.evidence.pendingIdentityConflict ||
            fingerprint(connected()) !== fingerprint(credentials) || held?.uid !== uid) {
          throw conflict(legacy ? 'Gate 挂单身份已变化，不能撤单' : '挂单身份已变化，不能撤单');
        }
      };
      guard();
      const api = clientFactory(credentials, undefined, guard, uid);
      if (!api.cancel) throw conflict('当前连接无法撤销挂单');
      const ws = runtime.link?.job === book.state.job?.id && runtime.link?.binding === book.state.bindingVersion
        ? runtime.link?.ws : undefined;
      const watch = watchEvidence(book);
      const audit = ws && runtime.link?.assetFeed && runtime.link.checkTerminal;
      if (audit && watch) watch.observeCancel = order => audit('pending', order);
      await api.cancel(intent, orderId, watch, ws);
    },
  };

  let adlFence = 0, batchAdlFence = 0;
  function interruptAdl() {
    adlFence++;
    killFence++;
    runtime.stopMaker?.();
    wake();
  }
  function softInterruptAdl() {
    runtime.stopMaker?.();
    wake();
  }
  function checkAdlClose(pair: PairConfig) {
    const symbols = [normL205Sym(pair.legA.symbol), normL205Sym(pair.legB.symbol)];
    checkL205?.({ action: 'close', uid: book.state.binding!.uid, venues: [pair.legA.venue, pair.legB.venue],
      symbol: symbols[0]!, symbols, notionalUsd: null, reserve: false });
  }
  const adl = createAdlMonitor(runtime, interruptAdl, () => { halted = true; interruptAdl(); }, checkAdlClose, notifyOnce, log, softInterruptAdl, confirmLeverage);
  let wakeAdlMonitor: (() => void) | undefined;
  const orderStream = adlStream(runtime, adl.pushed, () => wakeAdlMonitor?.());
  runtime.adlOrderPush = orderStream.orderPush;
  async function restoreIdleAdl() {
    const grant = idleGrant, revision = book.revision, fence = killFence;
    if (!grant) return;
    const guard = () => {
      assertActive();
      if (idleGrant !== grant || blocked() || book.revision !== revision || killFence !== fence) throw conflict('连接或执行授权已变化');
      connected();
    };
    try {
      await ready;
      guard();
      const verified = await verifyIdleAdl(runtime, grant, guard, checkAdlClose);
      guard();
      book.update(s => {
        s.adl!.arm = verified;
        delete s.adl!.restartNote;
      });
    } catch (error) {
      if (idleGrant === grant && !runtime.stopping() && killFence === fence) {
        const message = error instanceof IdleAdlHistoryError ? error.message
          : '重启后未恢复自动只减，请核对账户、委托、ADL 历史和双腿持仓';
        if (error instanceof IdleAdlHistoryError && book.revision === revision) {
          try { book.update(s => { s.adl!.restartNote = message; }); }
          catch { halted = true; }
        }
        try { notifyOnce?.('cx-adl-restore-' + book.state.bindingVersion + '-' + grant.since,
          '【CrossEx ADL】' + message); }
        catch { /* The disabled state and reason were persisted before verification. */ }
      }
    } finally {
      idleGrant = undefined;
    }
  }
  const adlReady = idleGrant ? restoreIdleAdl() : ready;
  async function pollAdl() {
    if (idleGrant) await adlReady;
    if (runtime.stopping()) return;
    orderStream.sync();
    return adl.poll().finally(orderStream.sync);
  }
  function retireIdleLink() {
    orderStream.sync();
    const { job, bindingVersion } = book.state, link = runtime.link;
    if (!link || working) return;
    // Keep the same asset stream and its unverified updates across the
    // transition from a failed batch to an authorised single-leg repair.
    const recovering = job && autoResumeJob(book.state) && !matched(book.state.owned, job.plan.short) &&
      ((link.assetFeed && usesKoruOpenRecovery(job.plan) && splitKoruOpen(job.plan)) ||
        (link.closeFeed && closeRestoreGrant(job, bindingVersion)));
    // Generic split Maker jobs keep a healthy WS across transient auto-resume
    // checks so recovery can reuse live terminal pushes without cold reconnects.
    const genericRecovering = Boolean(
      job && !isLegacyExecution(job.plan) && autoResumeJob(book.state) &&
      link.ws.alive && !job.pendingHedge,
    );
    if (stopping || !job || job.id !== link.job || bindingVersion !== link.binding || blocked() ||
        (!recovering && !genericRecovering && (job.status !== 'running' || job.pendingHedge || (!link.ws.alive && !usesKoruOpenRecovery(job.plan))))) {
      link.close();
      runtime.link = undefined;
    }
  }

  async function state(short: ShortVenue, subject = '', opts: { history?: boolean; pair?: PairConfig } = {}, retry = true): Promise<State> {
    await ready;
    const revision = book.revision;
    const { binding, bindingVersion } = book.state;
    const storedPair = book.state.activePair;
    const viewPair = opts.pair ?? (
      storedPair && (!isLegacyKoruPair(storedPair) || storedPair.legB.venue === short)
        ? storedPair
        : legacyKoruPair(short)
    );
    const useGenericMarket = !isLegacyKoruPair(viewPair) && Boolean(market.readPair);
    const hasPendingOrder = Boolean(book.state.job?.pending || book.state.job?.ioc || book.state.rebalance?.pending);
    const mustHistory = Boolean(hasPendingOrder || book.state.job?.status === 'review');
    const loadHistory = (opts.history ?? true) || mustHistory;
    const coalesce = !hasPendingOrder;
    async function fetchSnapshot(): Promise<StateSnapshot> {
      let accountError: string | null = null, historyError: string | null = null, historyLoaded = false;
      let orders: State['orders'] = [], trades: State['trades'] = [];
      let ordersTruncated = false, tradesTruncated = false;
      async function privateView(): Promise<State['account']> {
        try {
          if (!binding && !readCredentials(dir)) return null;
          const symbols = [viewPair.legA, viewPair.legB].filter(l => isTradingVenue(l.venue)).map(l => l.symbol);
          if (loadHistory) symbols.push(...hooks.historySymbols());
          const api = client(undefined, symbols), read = reads.begin(), watch = read?.watch;
          const readBindingVersion = book.state.bindingVersion;
          try {
            const accountTask = api.account(watch).then(value => {
              if (value.uid === binding?.uid) {
                rememberEvidence(watch, value.openOrders);
                if (
                  binding?.fingerprint
                  && book.state.bindingVersion === readBindingVersion
                  && book.state.binding?.fingerprint === binding.fingerprint
                  && (!latestAccountCache || latestAccountCache.bindingFingerprint !== binding.fingerprint || value.at >= latestAccountCache.updatedAt)
                ) {
                  observeClosePositions(book, value);
                  latestAccountCache = { account: structuredClone(value), bindingFingerprint: binding.fingerprint, updatedAt: value.at };
                }
              }
              return value;
            }).finally(watch?.openOrdersDone);
            if (!loadHistory) {
              read?.historyDone();
              try { return await accountTask; }
              catch (error) {
                accountError = reason(error);
                return null;
              }
            }
            const [balance, history] = await Promise.allSettled([
              accountTask,
              api.history(watch).then(value => {
                rememberEvidence(watch, value.orders, value.trades);
                return value;
              }).finally(read?.historyDone),
            ]);
            if (balance.status === 'rejected') accountError = reason(balance.reason);
            if (history.status === 'fulfilled') {
              ({ orders, trades } = history.value);
              ordersTruncated = Boolean(history.value.ordersTruncated);
              tradesTruncated = Boolean(history.value.tradesTruncated);
              historyLoaded = true;
            } else historyError = reason(history.reason);
            return balance.status === 'fulfilled' ? balance.value : null;
          } finally { read?.finish(); }
        } catch (error) {
          accountError = error instanceof ContractError ? error.message : reason(error);
          if (loadHistory) {
            historyError = accountError;
            historyLoaded = false;
            ordersTruncated = false;
            tradesTruncated = false;
          }
          return null;
        }
      }
      const [quotes, account] = await Promise.all([
        useGenericMarket ? market.readPair!(viewPair, false) : market.read(short, false),
        privateView(),
      ]);
      return { quotes, account, accountError, historyError, historyLoaded, orders, trades, ordersTruncated, tradesTruncated };
    }
    let result: StateSnapshot;
    if (coalesce) {
      const key = `${useGenericMarket ? pairKey(viewPair) : short}:${loadHistory ? 1 : 0}:${revision}`;
      let inflight = inflightStates.get(key);
      if (!inflight) {
        inflight = fetchSnapshot().finally(() => {
          if (inflightStates.get(key) === inflight) inflightStates.delete(key);
        });
        inflightStates.set(key, inflight);
      }
      result = await inflight;
    } else {
      result = await fetchSnapshot();
    }
    const { quotes } = result;
    let { account, accountError, historyError, historyLoaded, orders, trades, ordersTruncated, tradesTruncated } = result;
    if (revision !== book.revision) {
      if (retry) return state(short, subject, opts, false);
      account = null;
      orders = [];
      trades = [];
      ordersTruncated = false;
      tradesTruncated = false;
      historyLoaded = false;
      accountError = historyError = '任务或账户正在变化，等待最新现场';
    } else if (account && (account.at > now() || now() - account.at >= 6000)) {
      account = null;
      accountError = '账户现场已过期，请刷新';
    }
    const s = book.state, evidence = book.evidence;
    if (bindingVersion !== s.bindingVersion) throw conflict('连接已变化，请刷新');
    let leverageBlocked = blocked() ? '执行账本暂不可写' : accountError;
    if (account && !leverageBlocked) {
      try { requireLeverageReady(s, account, now()); }
      catch (error) { leverageBlocked = error instanceof ContractError ? error.message : '无法核实持仓归属'; }
    }
    const ownedMap = ownedSymbolMap(s.owned, s.ownedBySymbol);
    const recentExecs = account && binding && account.uid === binding.uid ? readRecentExecutions() : null;
    const pnlCalibrations = recentExecs ? calibratePositionPnl({
      account,
      owned: s.owned,
      ownedBySymbol: ownedMap,
      activePair: s.activePair,
      job: s.job,
      rebalance: s.rebalance,
      adl: s.adl,
      blocked: blocked(),
      evidence,
      iocEvidence: book.iocEvidence,
      positionIdentitiesBySymbol: makerBase(account!)?.positionsBySymbol,
      executions: recentExecs.rows,
      executionsTruncated: recentExecs.truncated,
    }) : undefined;
    const rebState = { ...(s.rebalance ?? emptyRebalanceState()), daily: book.rebalanceDaily(viewPair) };
    const rebMetrics = s.binding && isTradingPair(viewPair) ? computeRebalanceMetrics({
      pair: viewPair,
      owned: s.owned,
      ownedBySymbol: ownedMap,
      account,
      market: quotes,
      config: rebState.config, daily: rebState.daily,
      now: now(),
    }) : null;
    // 仅登录页面可预热。核对当前绑定与磁盘凭据，后台读取不加入账户/交易调度，不进入本地只读快照。
    let accountFees: State['accountFees'];
    if (subject && !stopping && !blocked() && binding && account?.uid === binding.uid && !accountError) {
      try {
        const credentials = connected();
        accountFees = hooks.fees.view(binding.uid, bindingVersion, viewPair, async () => {
          const api = clientFactory(credentials, undefined, undefined, binding.uid);
          if ((api.readBackoff?.() ?? 0) > 0) return;
          const rates = await api.accountFees?.();
          if (stopping || book.state.bindingVersion !== bindingVersion) return;
          connected();
          return rates;
        });
      } catch { hooks.fees.invalidate(binding.uid, bindingVersion); }
    } else if (subject && binding && (accountError || account?.uid !== binding.uid)) {
      hooks.fees.invalidate(binding.uid, bindingVersion);
    }
    return {
      ...(accountFees && { accountFees }),
      sessionScope: sessionScope(subject), revision: book.revision,
      bindingVersion, leverageBlocked, pendingLeverage: pendingLeverageView(s.leverage), absentAfter: blocked() ? null : absentAfter(s),
      conflictHandoffAfter: blocked() ? null : conflictHandoffAfter(s),
      unknownIocHandoffAfter: blocked() ? null : unknownIocHandoffAfter(s),
      pendingId: evidence.pendingId, pendingFill: evidence.pendingFill,
      pendingPositive: evidence.pendingPositive, pendingConflict: evidence.pendingConflict,
      iocId: book.iocEvidence?.pendingId, iocFill: book.iocEvidence?.pendingFill,
      iocConflict: book.iocEvidence?.pendingConflict, iocPositive: book.iocEvidence?.pendingPositive,
      now: now(), configured: Boolean(binding), market: quotes, account, accountError,
      historyError, historyLoaded, orders, trades, ordersTruncated, tradesTruncated,
      ...(recentExecs && historyLoaded && !blocked()
        ? { historyRepairBatches: repairs(recentExecs.groups, orders),
            hedgeQuality: hedgeQuality(recentExecs, bindingVersion, s.bindingExecFloor) } : {}),
      owned: s.owned, ownedBySymbol: ownedMap,
      ...(pnlCalibrations ? { pnlCalibrations } : {}),
      activePair: viewPair, ownedPair: s.activePair,
      adl: adl.view(account, orderStream.status(), quotes, Boolean(idleGrant)),
      rebalance: buildRebalanceView(rebState, rebMetrics),
      job: s.job, autoRecovering: !blocked() && Boolean(autoResumeJob(s)),
      ...(makerCloseReview(s.closeReview) && { balanceCloseReview: true }),
      notice: blocked() ? '执行账本暂不可写，已拦截所有新委托，恢复后须人工核对' : s.notice,
    };
  }

  async function preview(raw: unknown, subject: string, mandate?: Job['plan']['dividendMandate']): Promise<Preview> {
    const fence = killFence;
    const pauseFence = openPauseFence;
    await ready;
    if (blocked() || active(book.state) || commanding || working) throw conflict('请先停止或核对当前任务');
    const revision = book.revision, plan = parsePlan(raw, mandate);
    const pair = resolvePair(plan);
    if (mandate) {
      plan.dividendMandate = mandate;
      if (mandate.navQtyRatio) pair.navQtyRatio = mandate.navQtyRatio;
      if (mandate.indexQtyRatio) pair.indexQtyRatio = mandate.indexQtyRatio;
      pair.id = 'exdiv';
    }
    const isLegacyPair = isLegacyKoruPair(pair);
    const isLegacy = isLegacyExecution(plan);
    const [quotes, account] = await Promise.all([
      !isLegacyPair && market.readPair ? market.readPair(pair, true) : market.read(plan.short, true),
      client(undefined, [pair.legA.symbol, pair.legB.symbol]).account(),
    ]);
    if (book.revision !== revision || commanding || working) throw conflict('账户或任务有变更，请重新预览');
    if (mandate) {
      plan.legALeverage = accountLevFor(account, pair.legA.symbol) ?? '1';
      plan.legBLeverage = accountLevFor(account, pair.legB.symbol) ?? '1';
      checkDividend(plan, quotes, account);
    }
    requirePlan(book.state, account, plan, now());
    if (plan.exit) requireExitOwnership(book, hooks.id, pair, account);
    plan.capital = account.available;
    if (plan.action === 'close') {
      if (isLegacyPair) {
        plan.gateLeverage = account.leverage.GATE;
        plan.shortLeverage = account.leverage[plan.short];
      } else {
        plan.legALeverage = accountLevFor(account, pair.legA.symbol) ?? plan.legALeverage ?? plan.gateLeverage;
        plan.legBLeverage = accountLevFor(account, pair.legB.symbol) ?? plan.legBLeverage ?? plan.shortLeverage;
      }
    }
    const ownedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
    const base = plan.action === 'open' ? (isLegacy ? book.state.owned.GATE : ownedQtyFor(book.state, pair.legA.symbol)) : '0';
    const pricing = isLegacy
      ? pricePlan(quotes, plan, now(), account, '0', base)
      : computePairPricing(quotes, plan, account, ownedMap, now(), '0');
    if (pricing.errors.length && (mandate || !pricing.waitForSpread)) throw conflict(pricing.errors.join('；'));
    if (mandate && !mandate.token && plan.action === 'open') {
      if (!pricing.gateLimit || !pricing.shortLimit || !pricing.nextB) throw conflict('预览失效，请重新核对账户和计划');
      mandate.confirmed = { limitA: pricing.gateLimit, limitB: pricing.shortLimit, qtyB: pricing.nextB };
    }
    if (fence !== killFence || ((plan.action === 'open' || canRestoreClose(plan)) && pauseFence !== openPauseFence)) {
      throw conflict('账户或任务有变更，请重新预览');
    }
    const previewAt = now();
    const view: Preview = { plan, pricing, account, previewId: randomUUID(), expiresAt: previewAt + 30_000,
      ...(plan.exit && { exitUntil: previewAt + plan.exit.days * EXIT_DAY }) };
    for (const [id, item] of previews) if (item.subject === subject || item.view.expiresAt <= now()) previews.delete(id);
    if (previews.size >= 32) throw conflict('预览较多，请稍后重试');
    // 规则版本按原对象核对，只保存在服务内，预览返回值不携带该引用。
    previews.set(view.previewId, { subject, revision, view: structuredClone(view), asterMarket: hasAsterLeg(pair) ? quotes : undefined });
    return view;
  }

  async function rebalancePreview(raw: unknown, subject: string): Promise<RebalancePreview> {
    await ready;
    if (blocked() || active(book.state) || commanding || working) throw conflict('存在在途任务或待核委托，暂不能预览调仓');
    if (dividendPosition()?.dividendMandate?.navQtyRatio) throw conflict('净值配平仅能由除息计划授权');
    const generation = Symbol();
    rebalanceReads.set(subject, generation);
    try { return await loadRebalancePreview(raw, subject, generation); }
    finally { if (rebalanceReads.get(subject) === generation) rebalanceReads.delete(subject); }
  }

  async function loadRebalancePreview(raw: unknown, subject: string, generation: symbol): Promise<RebalancePreview> {
    for (const [id, item] of rebalancePreviews) {
      if (item.subject === subject || item.view.expiresAt <= now()) rebalancePreviews.delete(id);
    }
    const body = exactSecretKeys(raw ?? {}, [], ['pair', 'repair']);
    const pair = body.pair !== undefined ? parsePairConfig(body.pair) : currentActivePair();
    const repair = body.repair;
    if (!isFlat(book.state.owned, book.state.ownedBySymbol) && book.state.activePair &&
        pairKey(pair) !== pairKey(book.state.activePair)) throw conflict('仅允许修复原组合归属');
    if (repair !== undefined && ((repair !== 'reduce' && repair !== 'hedge') || !koreaPair(pair)
      || !book.state.activePair || pairKey(pair) !== pairKey(book.state.activePair))) throw conflict('仅允许修复原组合归属');
    const revision = book.revision;
    requireTradingPair(pair);
    const readPairMarket = () => !isLegacyKoruPair(pair) && market.readPair
      ? market.readPair(pair, true)
      : market.read(pair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true);
    const [quotes, account] = await Promise.all([
      readPairMarket(),
      client(undefined, [pair.legA.symbol, pair.legB.symbol]).account(),
    ]);
    if (book.revision !== revision || commanding || working) throw conflict('账户或持仓已变更，请重新预览');
    requireOwned(book.state, account, now());
    const rebState = { ...(book.state.rebalance ?? emptyRebalanceState()), daily: book.rebalanceDaily(pair) };
    const metrics = computeRebalanceMetrics({
      pair,
      owned: book.state.owned,
      ownedBySymbol: book.state.ownedBySymbol,
      account,
      market: quotes,
      config: rebState.config, daily: rebState.daily, repair,
      now: now(),
    });
    assertRebalancePreviewReady(metrics, Boolean(book.state.leverage));
    const view: RebalancePreview = {
      previewId: randomUUID(),
      expiresAt: now() + 30_000,
      revision,
      metrics,
    };
    if (generation !== rebalanceReads.get(subject)) throw conflict('调仓预览已失效，请重新预览');
    if (rebalancePreviews.size >= 32) throw conflict('预览较多，请稍后重试');
    rebalancePreviews.set(view.previewId, { subject, revision, view: structuredClone(view), positionVersion: rebalancePositionVersion(account, pair) });
    return view;
  }

  async function balancePreview(raw: unknown, subject: string): Promise<BalancePreview> {
    const fence = killFence;
    await ready;
    if (blocked() || commanding || working) throw conflict('请先等待当前操作或恢复账本');
    const body = exactSecretKeys(raw, ['strategy', 'slippageBps'], ['short', 'pair']);
    const strategy = parseBalanceStrategy(body.strategy);
    const slippageBps = parseSlippageBps(body.slippageBps);
    const fallbackShort = body.short !== undefined ? parseShort(body.short) : undefined;
    const requestedPair = body.pair !== undefined ? parsePairConfig(body.pair) : undefined;
    const revision = book.revision, s = book.state;
    if (!s.job) throw conflict('未找到对应任务记录，请刷新核对');
    requireBalanceDirection(s, strategy === 'reduce');
    const jobPair = resolvePair(s.job.plan);
    if (requestedPair && pairKey(requestedPair) !== pairKey(jobPair)) {
      throw conflict('当前组合与任务组合不一致，请刷新核对');
    }
    const isLegacy = isLegacyKoruPair(jobPair) && !hasNonLegacyOwned(s);
    if (!isLegacy) {
      if (!isTradingPair(jobPair)) throw conflict('当前组合仅限查看，不支持一键平衡');
      if (jobPair.ratioMode !== 'qty') throw conflict('名义配比组合请使用调仓卡片对齐');
      if (dividendPosition(s)) throw conflict('除息持仓请走除息流程处理');
      if (s.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
      if (s.job.status === 'running') throw conflict('任务正在运行中，请先暂停或停止后再一键平衡');
      if (s.job.pending || s.job.ioc) throw conflict('存在未决委托，请先核对订单与持仓');
      if (strategy === 'hedge' && s.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓补齐');
      const localInfo = residualInfoForPair(ownedSymbolMap(s.owned, s.ownedBySymbol), jobPair);
      if (localInfo.kind === 'abnormal') throw conflict(localInfo.reason);
      if (localInfo.kind === 'matched') throw conflict('两腿持仓已平衡，无需操作');
      const orderSpec = strategy === 'reduce' ? localInfo.reduceOrder : localInfo.hedgeOrder;
      const targetLeg = strategy === 'reduce' ? localInfo.excessLeg : localInfo.missingLeg;
      const tif: 'FOK' | 'IOC' = limitOnlyVenue(targetLeg.venue) ? 'IOC' : 'FOK';
      const readTarget = async () => {
        if (market.readQuoteBySymbol) {
          return await market.readQuoteBySymbol(targetLeg.symbol, targetLeg.side, { fresh: true, capacity: !orderSpec.reduceOnly, funding: false });
        }
        const snap = market.readPair ? await market.readPair(jobPair, true) : await market.read(jobPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true);
        return targetLeg.symbol === jobPair.legA.symbol ? snap.gate : snap.short;
      };
      const [targetQuote, account] = await Promise.all([readTarget(), client().account()]);
      if (book.revision !== revision || commanding || working) throw conflict('账户或任务有变更，请重新预览');
      const info = requirePairBalanceReady(book.state, account, now(), strategy, jobPair);
      requireExitBalance(book.state, jobPair, account);
      const spec = strategy === 'reduce' ? info.reduceOrder : info.hedgeOrder;
      if (spec.symbol !== orderSpec.symbol || spec.venue !== orderSpec.venue || spec.side !== orderSpec.side) {
        throw conflict('残腿方向已变化，请重新预览');
      }
      const bp = pricePairBalance(targetQuote, {
        leg: strategy === 'reduce' ? info.excessLeg : info.missingLeg,
        strategy, side: spec.side, reduceOnly: spec.reduceOnly, qty: spec.qty,
        slippageBps, feeBps: book.state.job!.plan.feeBps, tif,
      }, now(), account);
      if (bp.errors.length || !bp.qty || !bp.limitPrice || !bp.worstPrice || !bp.estimatedNotional) {
        throw conflict(bp.errors.join('；') || '无法生成一键平衡报价');
      }
      const quoteCoin = quoteCoinOf(spec.symbol) ?? 'USDT';
      const fx = fxRateForCoin(quoteCoin, account.assetPrices) ?? '1';
      if (strategy === 'hedge') {
        const est = Number(new D(bp.estimatedNotional).times(fx).toFixed(2));
        guardL205Open(jobPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', Number.isFinite(est) && est > 0 ? est : null, false, jobPair, undefined, 'hedge');
      }
      const view: BalancePreview = {
        previewId: randomUUID(),
        expiresAt: now() + 30_000,
        revision,
        strategy,
        venue: spec.venue,
        symbol: spec.symbol,
        side: spec.side,
        qty: bp.qty,
        reduceOnly: spec.reduceOnly,
        tif,
        limitPrice: bp.limitPrice,
        worstPrice: bp.worstPrice,
        slippageBps,
        estimatedNotional: bp.estimatedNotional,
        quoteCoin,
        requiredMargin: bp.requiredMargin,
        residualSide: info.residualSide,
        residualVenue: info.excessLeg.venue,
        residualSymbol: info.excessLeg.symbol,
        shortVenue: jobPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
        pair: jobPair,
        residualQty: info.residualQty,
        account,
      };
      for (const [id, item] of balancePreviews) if (item.subject === subject || item.view.expiresAt <= now()) balancePreviews.delete(id);
      if (balancePreviews.size >= 32) throw conflict('预览较多，请稍后重试');
      if (fence !== killFence) throw conflict('账户或任务有变更，请重新预览');
      balancePreviews.set(view.previewId, { subject, revision, view: structuredClone(view) });
      return view;
    }
    if (s.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
    if (s.job.status === 'running') throw conflict('任务正在运行中，请先暂停或停止后再一键平衡');
    if (s.job.pending || s.job.ioc) throw conflict('存在未决委托，请先核对订单与持仓');
    if (strategy === 'hedge' && s.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓补齐');
    const localInfo = residualInfo(s.owned, s.job.plan.short ?? fallbackShort);
    if (localInfo.kind === 'abnormal') throw conflict(localInfo.reason);
    if (localInfo.kind === 'matched') throw conflict('两腿持仓已平衡，无需操作');
    const orderSpec = strategy === 'reduce' ? localInfo.reduceOrder : localInfo.hedgeOrder;
    const readTarget = async () => {
      if (market.readQuote) {
        return await market.readQuote(orderSpec.venue, { fresh: true, capacity: !orderSpec.reduceOnly, funding: false });
      }
      const snap = await market.read(localInfo.shortVenue, true);
      return orderSpec.venue === 'GATE' ? snap.gate : snap.short;
    };
    const [targetQuote, account] = await Promise.all([readTarget(), client().account()]);
    if (book.revision !== revision || commanding || working) throw conflict('账户或任务有变更，请重新预览');
    const info = requireBalanceReady(book.state, account, now(), strategy, fallbackShort);
    const spec = strategy === 'reduce' ? info.reduceOrder : info.hedgeOrder;
    if (spec.venue !== orderSpec.venue) throw conflict('残腿方向已变化，请重新预览');
    const bp = priceBalance(targetQuote, {
      strategy, side: spec.side, reduceOnly: spec.reduceOnly, qty: info.residualQty,
      slippageBps, feeBps: book.state.job!.plan.feeBps,
    }, now(), account);
    if (bp.errors.length || !bp.qty || !bp.limitPrice || !bp.worstPrice || !bp.estimatedNotional) {
      throw conflict(bp.errors.join('；') || '无法生成一键平衡报价');
    }
    if (strategy === 'hedge') {
      const est = Number(new D(bp.estimatedNotional).toFixed(2));
      guardL205Open(info.shortVenue, Number.isFinite(est) && est > 0 ? est : null, false, undefined, undefined, 'hedge');
    }
    const view: BalancePreview = {
      previewId: randomUUID(),
      expiresAt: now() + 30_000,
      revision,
      strategy,
      venue: spec.venue,
      side: spec.side,
      qty: bp.qty,
      reduceOnly: spec.reduceOnly,
      tif: 'FOK',
      limitPrice: bp.limitPrice,
      worstPrice: bp.worstPrice,
      slippageBps,
      estimatedNotional: bp.estimatedNotional,
      requiredMargin: bp.requiredMargin,
      residualSide: info.residualSide,
      residualVenue: info.excessVenue,
      shortVenue: info.shortVenue,
      residualQty: info.residualQty,
      account,
    };
    for (const [id, item] of balancePreviews) if (item.subject === subject || item.view.expiresAt <= now()) balancePreviews.delete(id);
    if (balancePreviews.size >= 32) throw conflict('预览较多，请稍后重试');
    if (fence !== killFence) throw conflict('账户或任务有变更，请重新预览');
    balancePreviews.set(view.previewId, { subject, revision, view: structuredClone(view) });
    return view;
  }

  async function refreshLeverage() {
    const pending = book.state.leverage;
    if (!pending) return;
    const account = await client().account(undefined, undefined, pending.pairProgress ? { requireComplete: true } : undefined);
    requireLeverageReady(book.state, account, now());
    // ADL 接管期间必须按事件和双读实仓共同核验，不能用并发的事件前快照结清。
    if (book.state.adl?.incident?.status === 'checking') return;
    confirmLeverage(pending, account);
  }

  function confirmLeverage(pending: NonNullable<Ledger['leverage']>, account: Account) {
    const targetSym = pending.symbol ?? (isLegacyVenue(pending.venue) ? legacyKoruSymbol(pending.venue) : undefined);
    const liveLev = targetSym ? accountLevFor(account, targetSym) : (isLegacyVenue(pending.venue) ? account.leverage[pending.venue] : undefined);
    if (book.state.leverage?.requestId === pending.requestId && account.at >= pending.requestedAt &&
        liveLev !== undefined && new D(liveLev).eq(pending.target)) {
      const levLabel = !pending.symbol && isLegacyVenue(pending.venue) ? pending.venue : (targetSym ?? pending.venue);
      if (pending.pairProgress) {
        book.progressLeverage(pending.requestId,
          levLabel + ' ' + pending.target + '× 已核实，' + otherLegResult(pending.pairProgress, account), null);
        return;
      }
      book.update(s => {
        s.leverage = null;
        s.notice = levLabel + ' 杠杆已核实为 ' + pending.target + ' 倍，其他合约未调整';
      });
      hooks.settledMargin(pending.additionalMargin ?? '0');
    }
  }

  function status(operation: string, requestId: string, subject: string) {
    if (commanding?.requestId === requestId) return { state: 'unknown' } as const;
    try { return book.status(operation, requestId, subject); }
    catch { return { state: 'unavailable' } as const; }
  }

  // A lost request may still arrive at the executor after the browser times out. Occupy its ID
  // before acknowledging absence. An existing decision (or an in-flight write) always wins.
  function seal(raw: unknown, subject: string) {
    const { operation, requestId, confirm, sessionScope: scope } = exactSecretKeys(raw, ['operation', 'requestId', 'confirm'], ['sessionScope']);
    if (scope !== undefined && scope !== sessionScope(subject)) throw conflict('登录会话已变化，请重新确认');
    if (typeof operation !== 'string' || !Object.hasOwn(options, operation) || !validTradeRequestId(requestId)
      || !subject || confirm !== true) throw conflict('须确认封存的原请求操作及编号');
    assertActive();
    if (commanding?.requestId === requestId) {
      if (commanding.subject !== digest(subject) || commanding.operation !== operation) throw conflict('不可核对其他会话或操作');
      throw conflict('原请求仍在处理中，暂不能封存');
    }
    const record = book.decision(requestId);
    if (record) {
      if (record.subject !== digest(subject) || record.operation !== operation) throw conflict('不可核对其他会话或操作');
      return { state: record.rejection ? 'rejected' : 'accepted' } as const;
    }
    book.refuse({ requestId, subject: digest(subject), operation, hash: 'sealed' }, '原请求已封存，不得派发', now());
    return { state: 'rejected' } as const;
  }

  async function command(operation: Operation, raw: unknown, subject: string, portfolioRefusal?: string): Promise<Receipt> {
    const entryFence = killFence;
    const entryOpenPause = openPauseFence;
    const conflictVersion = hooks.store.sequence;
    await ready;
    const action = operation === 'control' && (raw as { action?: unknown } | null)?.action;
    const extra = action === 'edit-plan'
      ? ['uid', 'bindingVersion', 'revision', 'remaining', 'qty', 'slice', 'intervalSec', 'spreadBps', 'slippageBps']
      : action === 'archive-missing' ? ['pendingText']
      : action === 'resume' ? ['uid', 'remaining', 'revision']
        : action === 'resume-hedge' ? ['uid', 'residualQty', 'revision']
          : action === 'resolve-conflict' ? ['slot', 'pendingText', 'uid', 'revision', 'expectedGate', 'expectedBinance', 'expectedOkx']
            : action === 'handoff-conflict' ? ['uid', 'revision'] : [];
    // Keep old, flat-only commands replayable with their original digest.
    const scope = operation === 'leverage' ? ['revision', 'expectedPosition', 'positionVersion', 'symbol']
      : action === 'handoff' || action === 'stop' ? ['revision']
      : operation === 'settle-leverage' ? ['revision', 'positionVersion']
        : operation === 'rebalance-config' ? ['activePair', 'bindingVersion', 'revision', 'authorizationEpoch']
          : action === 'resolve-conflict' ? ['positionVersion']
            : action === 'handoff-conflict' ? ['pendingText', 'iocText', 'version', 'unknownIoc', 'bindingVersion'] : [];
    const mode = operation === 'start' || action === 'edit-plan' || action === 'resume' || action === 'resume-hedge' ? ['mode', 'makerLeg', 'hedgeOrderType'] : [];
    const grants = operation === 'start' ? ['restoreClose', 'continuousReprice', 'exitUntil'] :
      action === 'resume' ? ['restoreClose', 'continuousReprice'] : [];
    const maxPair = operation === 'leverage' && !!raw && typeof raw === 'object' && Object.hasOwn(raw, 'maxPair');
    const body = maxPair
      ? exactSecretKeys(raw, ['requestId', 'confirm', 'uid', 'portfolioKey', 'bindingVersion', 'revision', 'maxPair'], ['sessionScope', 'positionVersion'])
      : exactSecretKeys(raw, ['requestId', 'confirm', ...options[operation], ...extra], ['sessionScope', 'portfolioKey', ...scope, ...mode, ...grants]);
    if (body.sessionScope !== undefined && body.sessionScope !== sessionScope(subject)) throw conflict('登录会话已变化，请重新确认');
    if (!validTradeRequestId(body.requestId) || !subject || body.confirm !== true) throw conflict('须携带请求编号并明确确认操作');
    const fields = [...Object.keys(body), 'key', 'secret'].sort();
    // 调仓确认包含嵌套的限额与两条腿，顶层键白名单会把这些字段排除在幂等校验外。
    const payload = operation === 'rebalance-config' || maxPair ? canonical(body) : JSON.stringify(body, fields);
    const cmd: Command = { requestId: body.requestId, subject: digest(subject), hash: digest(payload), operation };
    if (commanding?.requestId === cmd.requestId) {
      if (commanding.operation !== cmd.operation || commanding.subject !== cmd.subject || commanding.hash !== cmd.hash) {
        throw new ContractError(409, 'request_reused', '请求编号已被其他操作使用');
      }
      throw new ContractError(503, 'busy', '原请求仍在处理中，请稍候核对');
    }
    const prior = book.replay(cmd);
    if (prior) return prior;
    const confirmMode = (expected: Preview['plan']['mode']) => {
      if (isFokMode(expected) ? !isFokMode(body.mode) : !isMakerMode(expected) || body.mode !== expected) {
        throw conflict('请重新确认执行模式');
      }
    };
    const confirmMakerLeg = (plan: Preview['plan']) => {
      const expected = resolveMakerLeg(plan);
      if (expected === 'B' ? body.makerLeg !== 'B' : (body.makerLeg !== undefined && body.makerLeg !== 'A')) {
        throw conflict('请重新确认挂单腿');
      }
    };
    const confirmHedgeOrderType = (plan: Preview['plan']) => {
      const expected = plan.hedgeOrderType === 'market' ? 'market' : 'ioc';
      if (expected === 'market' ? body.hedgeOrderType !== 'market' : (body.hedgeOrderType !== undefined && body.hedgeOrderType !== 'ioc')) {
        throw conflict('请重新确认对冲方式');
      }
    };
    assertActive();
    if (commanding || portfolioRefusal !== undefined) {
      const refusal = portfolioRefusal ?? portfolioErrors.busyUndispatched;
      book.refuse(cmd, refusal, now());
      throw conflict(refusal);
    }
    commanding = cmd;
    const adlConfig = operation === 'rebalance-config' && body.config && typeof body.config === 'object' &&
      Object.hasOwn(body.config, 'adl') ? body.config as Record<string, unknown> : undefined;
    let isRiskWrite =
      operation === 'start' ||
      operation === 'balance' ||
      operation === 'rebalance' ||
      operation === 'leverage' ||
      (operation === 'control' && (action === 'edit-plan' || action === 'resume' || action === 'resume-hedge'));
    const affectsOpening = body.restoreClose === true || (operation === 'start' ? previews.get(String(body.previewId))?.view.plan.action === 'open'
      : operation === 'control' && book.state.job?.plan.action === 'open');
    const assertNotPreempted = () => {
      if (isRiskWrite && (killFence !== entryFence || (affectsOpening && entryOpenPause !== openPauseFence))) {
        throw conflict('服务正在停止，禁止追加委托');
      }
    };
    let accepted: Receipt | undefined;
    let alreadyRecorded = false;
    const accept = (receipt: Receipt, change: (s: Ledger, at: number) => void, order?: Order) => {
      assertActive();
      assertNotPreempted();
      if (action === 'handoff-conflict' && (body.version !== undefined || hooks.store.rows.size > 1) &&
          conflictVersion !== hooks.store.sequence) {
        throw conflict('账户或任务状态已变化，请刷新后重新确认');
      }
      const at = now();
      book.update(draft => change(draft, at), { ...cmd, at, receipt, rejection: null }, order);
      accepted = receipt;
      wake();
      return receipt;
    };
    // 解绑不重置当日预算，其他 UID 的计数仅留在私有账本。
    function switchRebalanceOwner(draft: Ledger, uid?: string) {
      const reb = draft.rebalance;
      if (!reb) return;
      if (uid && uid === draft.binding?.uid) {
        // 同 UID 换凭据仍需保留原单证据和所有冷却计数。
        reb.config.enabled = false;
        delete reb.authorization;
        return;
      }
      if (reb.pending) throw conflict('存在待核调仓委托，请先核对调仓');
      const date = nyseMarketCloseInfo(now()).nyDate;
      const days = Object.fromEntries(Object.entries(reb.dailyByUid ?? {}).filter(([, d]) => d.date === date));
      if (draft.binding && reb.daily?.date === date) days[draft.binding.uid] = reb.daily;
      draft.rebalance = { ...emptyRebalanceState(), config: { ...reb.config, enabled: false },
        dailyByUid: days, daily: uid ? days[uid] : undefined };
    }
    // Commit intent, generation and receipt together before changing the credential file.
    // A crash in the gap leaves a fingerprint mismatch, never an active unrecorded key.
    const bind = async (uid: string, credentials: Credentials) => {
      await acquire(uid);
      clearHistoryCache();
      latestAccountCache = null;
      const receipt = accept({ message: '已核实账户并受理连接变更，请以最新账户读数为准' }, draft => {
        draft.bindingVersion = randomUUID();
        if (draft.job) delete draft.job.autoResume;
        disarmAdl(draft, '连接已变化，请人工核查 ADL');
        switchRebalanceOwner(draft, uid);
        draft.binding = { uid, fingerprint: fingerprint(credentials) };
        if (!draft.leverage) draft.notice = null;
      });
      try {
        assertActive();
        saveCredentials(dir, credentials);
      } catch {
        const message = '凭据写入未确认，请核对账户并使用同一 UID 重新验证连接';
        try { book.update(draft => { draft.notice = message; }); } catch { /* ignore */ }
        return { message };
      }
      return receipt;
    };
    try {
      const s = book.state;
      // 只解析一次。省略 enabled 的局部更新也可能保留增仓授权。
      const rules = operation === 'rebalance-config' && !adlConfig;
      const protectedNav = rules && (dividendPosition(s)?.dividendMandate?.navQtyRatio ||
        (active(s) && s.job?.plan.dividendMandate?.navQtyRatio));
      const nextConfig = !rules ? undefined : protectedNav && (body.config as { enabled?: unknown })?.enabled === false
        ? { ...emptyRebalanceState().config, enabled: false }
        : parseRebalanceConfig(body.config, s.rebalance?.config);
      const authorizesAutomation = adlConfig?.adl === true || nextConfig?.enabled === true;
      isRiskWrite ||= authorizesAutomation;
      assertNotPreempted();
      hooks.validate(operation, body, authorizesAutomation);
      if (blocked()) throw conflict('账本故障尚未恢复，不能启动或变更任务');
      // 新授权必须等到当前合约规格核实。停用、核单不依赖行情。
      const confirmAsterRules = (pair: PairConfig, revision: unknown, ...markets: (Market | undefined)[]) => {
        assertActive();
        assertNotPreempted();
        hooks.validate(operation, body, authorizesAutomation);
        if (blocked() || working || revision !== book.revision || s.bindingVersion !== book.state.bindingVersion ||
            (authorizesAutomation && body.bindingVersion !== book.state.bindingVersion)) {
          throw conflict('账户或任务状态已变化，请刷新后重新确认');
        }
        for (const quotes of markets) {
          for (const [leg, q] of [[pair.legA, quotes?.gate], [pair.legB, quotes?.short]] as const) {
            if (leg.venue === 'ASTER') {
              if (!currentAsterQuote(q, leg.symbol, now()) || q.error || market.isBookCurrent?.(q) === false) {
                throw conflict('Aster 交易规格或行情不可用，请刷新后重新确认');
              }
            } else if (adlConfig?.adl === true && (!q?.rule || q.symbol !== leg.symbol || q.venue !== leg.venue ||
                q.halted || q.error || !(q.ruleAt <= now() + 1000 && now() - q.ruleAt < 30_000) || market.isBookCurrent?.(q) === false)) {
              throw conflict('合约规则或风险档位缺失或过期');
            }
          }
        }
      };
      if (adlConfig) {
        const { adl: enable, pair, positionVersion, restoreIdle } = adlConfig;
        if (!s.binding || !s.activePair || body.activePair !== undefined || body.bindingVersion !== s.bindingVersion ||
            body.revision !== book.revision || typeof enable !== 'boolean' || pair !== pairKey(s.activePair) ||
            (Object.hasOwn(adlConfig, 'restoreIdle') && (!enable || restoreIdle !== true)) ||
            Object.keys(adlConfig).some(k => !['adl', 'pair', 'positionVersion', 'restoreIdle'].includes(k))) {
          throw conflict('调仓账户或状态已变化，请重新确认组合与规则');
        }
        if (!enable) {
          idleGrant = undefined;
          try {
            return accept({ message: '已停用 ADL 自动只减，仍监测成交' }, draft => {
              disarmAdl(draft, '已取消自动只减，请人工核查 ADL');
              if (draft.adl) delete draft.adl.restartNote;
            });
          } catch (error) {
            if (s.adl?.arm?.idle) { halted = true; book.holdAdlRestart(); }
            throw error;
          }
        }
        if (s.job?.plan?.exit && (s.job.status !== 'completed' || s.job.stopRequested)) {
          throw conflict('条件退出任务运行、暂停、停止或待核时，均不能开启 ADL 自动只减');
        }
        if (working || idleGrant || s.adl?.arm) throw conflict('请先等待当前批次完成');
        const requireMonitoring = () => {
          const checked = adl.view()?.checkedAt;
          if (!checked || now() < checked || now() - checked >= 10_000) throw conflict('ADL 成交监测尚未就绪');
          return checked;
        };
        requireMonitoring();
        const aster = hasAsterLeg(s.activePair);
        const quotes = aster ? await market.readPair?.(s.activePair, true) : undefined;
        const snapshot = await client().adlAccount!();
        const checkedAt = requireMonitoring();
        if (aster) {
          confirmAsterRules(s.activePair, body.revision, quotes);
          if (quotes?.gate.rule?.supportCross !== true || quotes.short.rule?.supportCross !== true) {
            throw conflict('开启 ADL 自动只减需要两腿均支持全仓');
          }
        } else hooks.validate(operation, body, authorizesAutomation);
        if (!positionVersion || positionVersion !== snapshot.account.positionVersion || body.revision !== book.revision) {
          throw conflict('调仓账户或状态已变化，请重新确认组合与规则');
        }
        return accept({ message: '已开启当前持仓的 ADL 自动只减' }, draft =>
          armAdl(draft, snapshot, now(), restoreIdle === true ? checkedAt : undefined));
      }
      if (idleGrant && isRiskWrite) throw conflict('请先等待当前批次完成');
      if (s.adl?.incident?.status === 'checking' && (isRiskWrite || operation === 'rebalance-config')) {
        throw conflict('请先核清原单和两腿归属持仓');
      }
      if (operation === 'control') {
        const { action, jobId } = body, job = s.job;
        if (action === 'reconcile-rebalance') {
          if (working) throw conflict('等待当前批次完成');
          if (!s.rebalance?.pending) return accept({ message: '当前无待核调仓委托' }, () => {});
          await acquireRecoveryLock();
          const msg = await resolvePendingRebalance(runtime);
          const receipt: Receipt = { message: msg };
          book.update(() => {}, { ...cmd, at: now(), receipt, rejection: null });
          accepted = receipt;
          alreadyRecorded = true;
          wake();
          return receipt;
        }
        if (action === 'archive-missing' && jobId === 'rebalance') {
          if (working) throw conflict('等待当前批次完成');
          await acquireRecoveryLock();
          const { change, message } = await verifyMissingRebalance(runtime, body.pendingText);
          return await reads.settle(s.rebalance!.pending!.intent.text, () => accept({ message }, change));
        }
        if (action === 'handoff-conflict' && jobId === 'rebalance') {
          if (body.unknownIoc !== undefined || body.bindingVersion !== undefined) throw conflict('调仓交接参数不符');
          if (working || job?.status === 'running') throw conflict('请先暂停，等待当前批次完成');
          await acquireRecoveryLock();
          const { change, message } = await verifyHandoffRebalanceConflict(runtime, body);
          return await reads.settle(s.rebalance!.pending!.intent.text, () => accept({ message }, change));
        }
        if (!job || job.id !== jobId) throw conflict('任务已变化，请刷新');
        if ((job.plan.exit || job.conditionalExit) && (action === 'edit-plan' || action === 'resume' || action === 'resume-hedge')) {
          throw conflict('条件退出不可修改或续期，请停止后重新预览');
        }
        // An earlier request can arrive after a late fill has already revoked the job.
        // Only the revision seen while reviewing that conflict may discharge it.
        const requireCloseReview = () => {
          if ((makerCloseReview(s.closeReview) || makerCloseReview(book.state.closeReview)) &&
              (body.revision !== book.revision || book.state.job?.id !== jobId || s.closeReview !== book.state.closeReview)) {
            throw conflict('账户或任务状态已变化，请刷新后重新确认');
          }
        };
        if (action === 'edit-plan') {
          const requirePaused = () => {
            const cur = book.state;
            if (working || cur.inBatch || cur.job?.id !== jobId || cur.job?.status !== 'paused' ||
                cur.job.stopRequested || cur.job.pending || cur.job.ioc || cur.job.pendingHedge || cur.job.hedgeCheck ||
                cur.pendingConflict || cur.iocEvidence?.pendingConflict || cur.rebalance?.pending || cur.leverage) {
              throw conflict('仅可修改已暂停且委托、持仓均已核清的任务');
            }
            if (body.revision !== book.revision || body.bindingVersion !== cur.bindingVersion ||
                body.uid !== cur.binding?.uid || body.remaining !== new D(cur.job.plan.qty).minus(cur.job.done).toFixed()) {
              throw conflict('暂停后账户或任务已变化，请重新核对');
            }
          };
          requirePaused();
          confirmMode(job.plan.mode);
          confirmMakerLeg(job.plan);
          confirmHedgeOrderType(job.plan);
          const { qty, slice, intervalSec, spreadBps, slippageBps } = body;
          // 本金来自账户回报，可能超出表单精度。只采纳本次允许编辑的五个字段。
          const parsed = parsePlan({ ...job.plan, capital: '0', qty, slice, intervalSec, spreadBps, slippageBps });
          const plan = { ...job.plan, qty: parsed.qty, slice: parsed.slice, intervalSec: parsed.intervalSec,
            spreadBps: parsed.spreadBps, slippageBps: parsed.slippageBps };
          if (!new D(plan.qty).gt(job.done)) throw conflict('新总量须大于已完成数量，如需结束请停止任务');
          const pair = resolvePair(plan);
          if (!supportsMinSpread(pair) && !new D(plan.spreadBps).eq(job.plan.spreadBps)) {
            throw conflict('名义额或同向组合不支持修改最低价差');
          }
          const [quotes, account] = await Promise.all([
            !isLegacyKoruPair(pair) && market.readPair ? market.readPair(pair, true) : market.read(plan.short, true),
            client(undefined, [pair.legA.symbol, pair.legB.symbol]).account(),
          ]);
          assertNotPreempted();
          requirePaused();
          connected();
          const at = now(), base = job.startOwned ?? '0';
          requirePlan(book.state, account, plan, at, job.done, base);
          const pricing = isLegacyExecution(plan)
            ? pricePlan(quotes, plan, at, account, job.done, base)
            : computePairPricing(quotes, plan, account, ownedSymbolMap(s.owned, s.ownedBySymbol), at, job.done);
          if (pricing.errors.length && !pricing.waitForSpread) throw conflict(pricing.errors.join('；'));
          if (plan.action === 'open') {
            const amount = estimatePairBatchUsd(pair, pricing.next, pricing.gateLimit ?? pricing.shortEstimate,
              pricing.shortLimit ?? pricing.shortEstimate, fxRateForCoin(quoteCoinOf(pair.legA.symbol), account.assetPrices),
              fxRateForCoin(quoteCoinOf(pair.legB.symbol), account.assetPrices));
            guardL205Open(plan.short, amount, false, pair);
          }
          const message = '任务参数已保存，仍处于暂停状态。请核对剩余数量后确认继续。';
          return accept({ message, jobId: job.id }, draft => {
            draft.job!.plan = plan;
            delete draft.job!.autoResume;
            draft.job!.updatedAt = at;
            draft.job!.message = message;
          });
        }
        if (action === 'archive-missing') {
          if (working) throw conflict('等待当前批次完成');
          await acquireRecoveryLock();
          const { change, message } = await verifyMissing(runtime, body.pendingText);
          return await reads.settle(job.pending!.text, () => accept({ message, jobId: job.id }, change));
        }
        if (action === 'handoff') {
          if (working) throw conflict('等待当前批次完成');
          requireCloseReview();
          await acquireRecoveryLock();
          requireCloseReview();
          const change = await verifyHandoff(runtime);
          requireCloseReview();
          return accept({ message: '已记录人工交接并停止原计划', jobId: job.id }, change);
        }
        if (action === 'reconcile') {
          if (working || job.status === 'running') throw conflict('请先暂停，等待当前批次完成');
          await acquireRecoveryLock();
          const change = await verifyReconcile(runtime);
          const receipt = accept({ message: '已核对持仓与委托', jobId: job.id }, change);
          automaticCheck = false;
          return receipt;
        }
        if (action === 'resolve-conflict') {
          if (working || job.status === 'running') throw conflict('请先暂停，等待当前批次完成');
          await acquireRecoveryLock();
          const { change, message, order } = await verifyResolveConflict(runtime, body);
          const receipt = await reads.settle(order.text, () => accept({ message, jobId: job.id }, draft => {
            delete draft.job!.autoResume;
            change(draft);
          }, order));
          automaticCheck = false;
          return receipt;
        }
        if (action === 'handoff-conflict') {
          if (working || job.status === 'running') throw conflict('请先暂停，等待当前批次完成');
          const historyFailures = body.unknownIoc === true ? book.historyPages.failures : undefined;
          await acquireRecoveryLock();
          const { change, message } = await verifyHandoffConflict(runtime, body);
          const receipt = await reads.settleJob(job.id, () => {
            if (body.unknownIoc) connected();
            return accept({ message, jobId: job.id }, change);
          }, historyFailures);
          automaticCheck = false;
          return receipt;
        }
        if (action === 'resume-hedge') {
          if (working || job.pending || job.ioc || job.stopRequested || !['paused', 'review'].includes(job.status)) {
            throw conflict('当前状态不能继续等价差补对冲');
          }
          if (!isLegacyExecution(job.plan)) {
            throw conflict('当前执行模式不支持自动等价差补对冲，请使用一键平衡或核对后处理');
          }
          confirmMode(job.plan.mode);
          confirmHedgeOrderType(job.plan);
          const account = await client().account();
          assertNotPreempted();
          requireOwned(s, account, now());
          const inferred = inferPendingHedge(s, now());
          if (!inferred) throw conflict('未找到可续补对冲的残腿或首腿均价记录，请使用一键平衡处理');
          const unhedged = new D(inferred.gateFilled).minus(inferred.hedgedQty).toFixed();
          if (body.uid !== account.uid || body.residualQty !== unhedged) {
            throw conflict('账户或未对冲残腿股数已变化，请重新核对');
          }
          if (body.revision !== book.revision) throw conflict('任务状态已变化，请重新确认继续补对冲');
          if (job.plan.action === 'open') {
            if (s.leverage) throw conflict('杠杆变更结果待核对');
            if (account.openBlocked) throw conflict(account.openBlocked);
            if (!new D(job.plan.shortLeverage).eq(account.leverage[job.plan.short])) {
              throw conflict('空腿实际杠杆已变化，请先核对杠杆或改用一键平衡');
            }
            if (isFokMode(job.plan.mode) && new D(job.done).plus(unhedged).lt(job.plan.qty) &&
                !new D(job.plan.gateLeverage).eq(account.leverage.GATE)) {
              throw conflict('Gate 实际杠杆已变化，请先核对杠杆或改用一键平衡');
            }
            guardL205Open(job.plan.short, null, false, undefined, undefined, 'hedge');
          }
          const at = now();
          const msg = '已恢复自动等待价差补对冲（待补 ' + unhedged + ' 股，Gate 均价 ' + inferred.gateAvgPrice + '）';
          nextHedgeAt = 0;
          consecutiveQuoteErrors = 0;
          const receipt = accept({ message: msg, jobId: job.id }, draft => {
            draft.inBatch = true;
            draft.job!.pendingHedge = { ...inferred, consecutiveRejects: 0, manual: true };
            draft.job!.status = 'running';
            draft.job!.message = msg;
            draft.job!.nextAt = at;
            draft.job!.validUntil = at + 86_400_000;
            draft.job!.updatedAt = at;
            allowAutoResume(draft);
          });
          automaticCheck = false;
          return receipt;
        }
        if (action === 'pause' && job.autoResume && ['paused', 'review'].includes(job.status)) {
          const message = '已停止自动恢复，请核对委托和两腿后继续';
          return accept({ message, jobId: job.id }, draft => {
            disarmAdl(draft, '任务已暂停或停止，请人工核查 ADL');
            delete draft.job!.autoResume;
            draft.job!.message = message;
            draft.job!.updatedAt = now();
          });
        }
        const resume = action === 'resume';
        const genericReviewStop = action === 'stop' && job.status === 'review' && !isLegacyExecution(job.plan);
        if (resume ? (working || s.inBatch || job.status !== 'paused' || job.stopRequested)
          : action === 'pause' ? job.status !== 'running'
            : action !== 'stop' || (!['running', 'paused'].includes(job.status) && !genericReviewStop)) throw conflict('当前状态不能执行此操作');
        if (genericReviewStop) {
          requireCloseReview();
          if (working || s.inBatch || job.pending || job.ioc || s.rebalance?.pending) {
            throw conflict('请先核清在途批次、未决委托和残腿');
          }
          const account = await client().account();
          assertNotPreempted();
          requireCloseReview();
          const cur = book.state;
          if (cur.job?.id !== job.id || cur.job.status !== 'review' || cur.inBatch || cur.job.pending || cur.job.ioc || cur.rebalance?.pending) {
            throw conflict('任务已变化，请刷新');
          }
          requireOwned(cur, account, now());
        }
        if (resume) {
          confirmMode(job.plan.mode);
          confirmMakerLeg(job.plan);
          confirmHedgeOrderType(job.plan);
          const pair = resolvePair(job.plan);
          const aster = hasAsterLeg(pair);
          const quotes = aster ? await market.readPair?.(pair, true, false,
            job.conditionalExit ? undefined : executionRead(job.plan)) : undefined;
          const account = await client().account();
          assertNotPreempted();
          if (body.uid !== account.uid || body.remaining !== new D(job.plan.qty).minus(job.done).toFixed()) {
            throw conflict('账户或剩余股数已变化，请重新核对');
          }
          if (body.revision !== book.revision) throw conflict('暂停后任务已变化，请重新确认继续执行');
          if (aster) confirmAsterRules(pair, body.revision, quotes);
          requirePlan(s, account, job.plan, now(), job.done, job.startOwned ?? '0');
          if (job.plan.action === 'open') guardL205Open(job.plan.short, null, false, resolvePair(job.plan));
        }
        const waitingHedge = Boolean(job.pendingHedge);
        const stopWhilePendingHedge = action === 'stop' && waitingHedge;
        const status = resume ? 'running' : action === 'pause' ? 'paused' : stopWhilePendingHedge ? 'review' : 'stopped';
        const message = resume
          ? '已恢复，将重新检查两腿'
          : action === 'pause'
            ? (waitingHedge && !job.pending && !job.ioc ? '已暂停自动补对冲，仍有残腿，可继续等价差补对冲或使用一键平衡' : '已暂停，在途批次仍须核对')
            : (stopWhilePendingHedge
              ? '已停止自动补对冲，仍有残腿，请使用一键平衡或核对后处理'
              : genericReviewStop
                ? '已核实持仓并停止待核任务，保留已核准归属持仓，可继续调仓、平仓或外部全平交接'
                : '已停止，在途批次仍须核对');
        const receipt = accept({ message, jobId: job.id }, draft => {
          if (!resume) disarmAdl(draft, '任务已暂停或停止，请人工核查 ADL');
          if (action === 'stop') {
            if (genericReviewStop && status === 'stopped') delete draft.closeReview;
            draft.job!.stopRequested = true;
            if (draft.rebalance?.config.enabled) draft.rebalance.config.enabled = false;
          }
          transition(draft, status, message, now());
          delete draft.job!.autoResume;
          if (resume) {
            delete draft.job!.openRetry;
            draft.job!.nextAt = now();
            draft.job!.validUntil = now() + 86_400_000;
            allowAutoResume(draft, body);
          }
        });
        if (genericReviewStop) automaticCheck = false;
        if (!resume) runtime.stopMaker?.();
        return receipt;
      }
      if (working) throw conflict('请先等待当前批次完成');
      if (operation === 'setup' && body.bindingVersion !== s.bindingVersion) throw conflict('账户连接版本已变化，请刷新后重新确认');
      if (operation === 'setup' && body.credentials !== null && s.binding) {
        if (s.job?.status === 'running') throw conflict('请先暂停计划');
        const credentials = validateCredentials(body.credentials);
        const trackedRotate = () => collectRequiredSymbols(currentActivePair(), book.state.owned, book.state.ownedBySymbol, [
          ...(book.state.leverage?.symbol ? [book.state.leverage.symbol] : []),
          ...(book.state.rebalance?.pending ? [book.state.rebalance.pending.pair.legA.symbol, book.state.rebalance.pending.pair.legB.symbol] : []),
        ]);
        let account: Account;
        if (s.job?.pending || s.job?.ioc || s.rebalance?.pending) {
          const read = reads.begin();
          try {
            account = await clientFactory(credentials, undefined, undefined, undefined, undefined, trackedRotate).account(read?.watch);
            if (account.uid !== s.binding.uid) throw conflict('仅可更换同一 UID 的凭据');
            rememberEvidence(read?.watch, account.openOrders);
          } finally {
            read?.historyDone();
            read?.finish();
          }
        } else {
          account = await clientFactory(credentials, undefined, undefined, undefined, undefined, trackedRotate).account();
          if (account.uid !== s.binding.uid) throw conflict('仅可更换同一 UID 的凭据');
        }
        return await bind(account.uid, credentials);
      }
      if (operation === 'balance') {
        const item = typeof body.previewId === 'string' && balancePreviews.get(body.previewId);
        if (!item || item.subject !== subject || item.revision !== book.revision || item.view.expiresAt <= now()) {
          throw conflict('一键平衡预览失效，请重新预览');
        }
        const view = item.view;
        if (!s.job) throw conflict('未找到对应任务记录，请刷新核对');
        const jobPair = resolvePair(s.job.plan);
        const isGeneric = Boolean(view.pair) || !isLegacyKoruPair(jobPair) || hasNonLegacyOwned(s);
        if (isGeneric) {
          if (!view.pair || pairKey(view.pair) !== pairKey(jobPair) || !view.symbol) {
            throw conflict('一键平衡预览与当前组合不匹配，请重新预览');
          }
          if (s.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
          connected();
          const targetLeg = view.symbol === view.pair.legA.symbol ? view.pair.legA : view.pair.legB;
          const readTarget = async () => {
            if (market.readQuoteBySymbol) {
              return await market.readQuoteBySymbol(view.symbol!, targetLeg.side, { fresh: true, capacity: !view.reduceOnly, funding: false });
            }
            const snap = market.readPair ? await market.readPair(view.pair!, true) : await market.read(view.shortVenue, true);
            return view.symbol === view.pair!.legA.symbol ? snap.gate : snap.short;
          };
          const [targetQuote, account] = await Promise.all([readTarget(), client().account()]);
          assertNotPreempted();
          if (book.revision !== item.revision) throw conflict('账户或任务已变化，请重新预览');
          if (view.account.positionVersion !== account.positionVersion) {
            throw conflict('持仓身份已变化，请重新预览一键平衡');
          }
          const info = requirePairBalanceReady(book.state, account, now(), view.strategy, view.pair);
          requireExitBalance(book.state, view.pair, account);
          const spec = view.strategy === 'reduce' ? info.reduceOrder : info.hedgeOrder;
          if (spec.symbol !== view.symbol || spec.venue !== view.venue || spec.side !== view.side
            || spec.reduceOnly !== view.reduceOnly || info.residualQty !== view.residualQty) {
            throw conflict('残腿持仓已变化，请重新预览一键平衡');
          }
          if (!view.reduceOnly && !new D(accountLevFor(account, view.symbol) ?? '0').eq(accountLevFor(view.account, view.symbol) ?? '-1')) {
            throw conflict('目标腿杠杆已变化，请重新预览一键平衡');
          }
          const feeBps = book.state.job!.plan.feeBps;
          const priceNow = () => pricePairBalance(targetQuote, {
            leg: targetLeg, strategy: view.strategy, side: view.side, reduceOnly: view.reduceOnly,
            qty: spec.qty, slippageBps: view.slippageBps, feeBps, tif: view.tif,
          }, now(), account);
          const freshPricing = priceNow();
          if (freshPricing.errors.length || freshPricing.qty !== view.qty || !freshPricing.worstPrice || !freshPricing.limitPrice) {
            throw conflict(freshPricing.errors.join('；') || '盘口条件已变化，请重新预览一键平衡');
          }
          const actualLimit = view.side === 'BUY'
            ? D.min(view.limitPrice, freshPricing.limitPrice).toFixed()
            : D.max(view.limitPrice, freshPricing.limitPrice).toFixed();
          const priceExceeded = view.side === 'BUY'
            ? new D(freshPricing.worstPrice).gt(actualLimit)
            : new D(freshPricing.worstPrice).lt(actualLimit);
          if (view.tif === 'FOK' && priceExceeded) throw conflict('最新盘口已超出预览保护价，请重新预览一键平衡');
          if (view.tif === 'IOC' && targetQuote.rule) {
            const buying = view.side === 'BUY';
            const levels = buying ? targetQuote.asks : targetQuote.bids;
            const limDec = new D(actualLimit);
            let fillable = new D(0);
            for (const [px, sz] of levels) {
              if (buying ? new D(px).gt(limDec) : new D(px).lt(limDec)) break;
              fillable = fillable.plus(sz);
            }
            const usable = fillable.div(targetQuote.rule.step).floor().times(targetQuote.rule.step);
            const minRaw = !view.reduceOnly && targetQuote.rule.minNotional !== null && targetQuote.ask
              ? D.max(targetQuote.rule.min, new D(targetQuote.rule.minNotional).div(buying ? D.min(limDec, targetQuote.ask) : limDec))
              : new D(targetQuote.rule.min);
            const minOrder = minRaw.div(targetQuote.rule.step).ceil().times(targetQuote.rule.step);
            if (!usable.gt(0) || usable.lt(D.min(view.qty, minOrder))) {
              throw conflict('最新盘口已超出预览保护价，请重新预览一键平衡');
            }
          }
          let releaseL205Quota: (() => void) | undefined;
          if (!view.reduceOnly) {
            const fx = fxRateForCoin(quoteCoinOf(view.symbol) ?? 'USDT', account.assetPrices);
            if (!fx) throw conflict('缺少计价币折 USD 汇率，请重新预览');
            const est = Number(new D(view.qty).times(D.max(actualLimit, targetQuote.mark ?? 0, targetQuote.bid ?? 0)).times(fx).toFixed(2, D.ROUND_UP));
            const releaseFn = guardL205Open(view.shortVenue, Number.isFinite(est) && est > 0 ? est : null, true,
              view.pair, freshPricing.requiredMargin ?? String(est), 'hedge');
            if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
          }
          const jobId = book.state.job!.id;
          const at = now();
          const intent: Intent = {
            orderType: 'LIMIT',
            tif: view.tif,
            venue: view.venue,
            symbol: view.symbol,
            side: view.side,
            qty: view.qty,
            price: actualLimit,
            reduceOnly: view.reduceOnly,
            text: (view.strategy === 'reduce' ? 'cx-br-' : 'cx-bh-') + randomUUID(),
          };
          const beforeOwnedMap = ownedSymbolMap(book.state.owned, book.state.ownedBySymbol);
          balancePreviews.delete(view.previewId);
          const pendingReceipt: Receipt = { message: '一键平衡委托已受理，结果待核对', jobId };
          let acceptedBalance = false;
          try {
            accept(pendingReceipt, draft => {
              draft.inBatch = true;
              draft.job!.pending = intent;
              draft.pendingAt = at;
              Object.assign(draft, emptyEvidence());
              draft.job!.message = '核对一键平衡 ' + intent.venue + ' 委托';
              draft.job!.updatedAt = at;
            });
            acceptedBalance = true;
            const guardDispatch = () => {
              assertNotPreempted();
              const cur = book.state.job;
              if (!cur || cur.id !== jobId || cur.pending?.text !== intent.text || book.revision !== item.revision + 1) {
                throw conflict('一键平衡状态已变化，拒绝重复发单');
              }
              requireBalanceDirection(book.state, intent.reduceOnly === true);
              requireExitBalance(book.state, view.pair!, account);
              requireOwned(book.state, account, now());
              const current = priceNow();
              if (market.isBookCurrent?.(targetQuote) === false || current.errors.length
                || current.qty !== freshPricing.qty || current.limitPrice !== freshPricing.limitPrice) {
                throw conflict('盘口条件已变化，请重新预览一键平衡');
              }
            };
            const outcome = await executeAcceptedGenericBalance(runtime, view, intent, beforeOwnedMap, guardDispatch, msg => {
              book.rejectAccepted(cmd.requestId, msg, draft => {
                draft.inBatch = false;
                draft.job!.pending = null;
                draft.pendingAt = null;
                Object.assign(draft, emptyEvidence());
                draft.job!.message = msg;
                draft.job!.updatedAt = now();
              });
              accepted = undefined;
              alreadyRecorded = true;
            });
            if (outcome.status === 'rejected') throw conflict(outcome.message);
            if (outcome.status === 'done' && outcome.matched) automaticCheck = false;
            return { message: outcome.message, jobId };
          } finally {
            if (releaseL205Quota && (!acceptedBalance || (!book.state.job?.pending && !book.state.job?.ioc) || alreadyRecorded)) {
              try { releaseL205Quota(); } catch { /* best effort */ }
            }
          }
        }
        if (s.rebalance?.pending) throw conflict('存在待核调仓委托，请先核对调仓');
        connected();
        const readTarget = async () => {
          if (market.readQuote) {
            return await market.readQuote(view.venue, { fresh: true, capacity: !view.reduceOnly, funding: false });
          }
          const snap = await market.read(view.shortVenue, true);
          return view.venue === 'GATE' ? snap.gate : snap.short;
        };
        const [targetQuote, account] = await Promise.all([readTarget(), client().account()]);
        assertNotPreempted();
        if (book.revision !== item.revision) throw conflict('账户或任务已变化，请重新预览');
        const info = requireBalanceReady(book.state, account, now(), view.strategy, view.shortVenue);
        const spec = view.strategy === 'reduce' ? info.reduceOrder : info.hedgeOrder;
        if (spec.venue !== view.venue || spec.side !== view.side || spec.reduceOnly !== view.reduceOnly || info.residualQty !== view.residualQty) {
          throw conflict('残腿持仓已变化，请重新预览一键平衡');
        }
        if (!view.reduceOnly && !new D(account.leverage[view.venue]).eq(view.account.leverage[view.venue])) {
          throw conflict('目标腿杠杆已变化，请重新预览一键平衡');
        }
        const feeBps = book.state.job!.plan.feeBps;
        const priceNow = () => priceBalance(targetQuote, {
          strategy: view.strategy, side: view.side, reduceOnly: view.reduceOnly, qty: view.residualQty,
          slippageBps: view.slippageBps, feeBps,
        }, now(), account);
        const freshPricing = priceNow();
        if (freshPricing.errors.length || freshPricing.qty !== view.qty || !freshPricing.worstPrice || !freshPricing.limitPrice) {
          throw conflict(freshPricing.errors.join('；') || '盘口条件已变化，请重新预览一键平衡');
        }
        const actualLimit = view.side === 'BUY'
          ? D.min(view.limitPrice, freshPricing.limitPrice).toFixed()
          : D.max(view.limitPrice, freshPricing.limitPrice).toFixed();
        const priceExceeded = view.side === 'BUY'
          ? new D(freshPricing.worstPrice).gt(actualLimit)
          : new D(freshPricing.worstPrice).lt(actualLimit);
        if (priceExceeded) throw conflict('最新盘口已超出预览保护价，请重新预览一键平衡');
        let releaseL205Quota: (() => void) | undefined;
        if (!view.reduceOnly) {
          const est = Number(new D(view.qty).times(D.max(actualLimit, targetQuote.mark ?? 0, targetQuote.bid ?? 0)).toFixed(2, D.ROUND_UP));
          const releaseFn = guardL205Open(view.shortVenue, Number.isFinite(est) && est > 0 ? est : null, true,
            undefined, freshPricing.requiredMargin ?? String(est), 'hedge');
          if (typeof releaseFn === 'function') releaseL205Quota = releaseFn;
        }
        const jobId = book.state.job!.id;
        const at = now();
        const intent: Intent = {
          tif: 'FOK',
          venue: view.venue,
          side: view.side,
          qty: view.qty,
          price: actualLimit,
          reduceOnly: view.reduceOnly,
          text: (view.strategy === 'reduce' ? 'koru-br-' : 'koru-bh-') + randomUUID(),
        };
        const beforeBalance = { ...book.state.owned };
        balancePreviews.delete(view.previewId);
        const pendingReceipt: Receipt = { message: '一键平衡委托已受理，结果待核对', jobId };
        let acceptedBalance = false;
        try {
          accept(pendingReceipt, draft => {
            draft.inBatch = true;
            draft.job!.pending = intent;
            draft.pendingAt = at;
            Object.assign(draft, emptyEvidence());
            draft.job!.message = '核对一键平衡 ' + intent.venue + ' 委托';
            draft.job!.updatedAt = at;
          });
          acceptedBalance = true;
          const guardDispatch = () => {
            assertNotPreempted();
            const cur = book.state.job;
            if (!cur || cur.id !== jobId || cur.pending?.text !== intent.text || book.revision !== item.revision + 1) {
              throw conflict('一键平衡状态已变化，拒绝重复发单');
            }
            requireOwned(book.state, account, now());
            // 落盘和网络排队可能跨过盘口、规则、标记价或增仓容量的截止时间，按读取时的原始时戳再验一次。
            const current = priceNow();
            if (market.isBookCurrent?.(targetQuote) === false || current.errors.length
              || current.qty !== freshPricing.qty || current.limitPrice !== freshPricing.limitPrice) {
              throw conflict('盘口条件已变化，请重新预览一键平衡');
            }
          };
          const outcome = await executeAcceptedBalance(runtime, view, intent, beforeBalance, guardDispatch, msg => {
            book.rejectAccepted(cmd.requestId, msg, draft => {
              draft.job!.pending = null;
              draft.pendingAt = null;
              Object.assign(draft, emptyEvidence());
              draft.job!.message = msg;
              draft.job!.updatedAt = now();
            });
            accepted = undefined;
            alreadyRecorded = true;
          });
          if (outcome.status === 'rejected') {
            throw conflict(outcome.message);
          }
          if (outcome.status === 'done' && outcome.matched) {
            automaticCheck = false;
          }
          return { message: outcome.message, jobId };
        } finally {
          if (releaseL205Quota && (!acceptedBalance || (!book.state.job?.pending && !book.state.job?.ioc) || alreadyRecorded)) {
            try { releaseL205Quota(); } catch { /* best effort */ }
          }
        }
      }
      if (nextConfig) {
        let nextPair: PairConfig | undefined;
        if (body.activePair !== undefined) {
          try { nextPair = parsePairConfig(body.activePair); }
          catch (err) { throw conflict((err as Error).message); }
          if (active(s) || (!isFlat(s.owned, s.ownedBySymbol) && (!s.activePair || pairKey(nextPair) !== pairKey(s.activePair)))) {
            throw conflict('运行中或持仓非空时不能切换默认调仓组合');
          }
        }
        if (protectedNav) {
          if (nextConfig.enabled || nextPair && pairKey(nextPair) !== pairKey(currentActivePair())) throw conflict('净值配平仅能由除息计划授权');
          nextPair = undefined;
        }
        const chosen = nextPair ?? currentActivePair();
        if (nextPair || nextConfig.enabled) requireTradingPair(chosen);
        const versioned = hasAsterLeg(chosen) || hooks.id !== 'primary' || body.portfolioKey !== undefined || !!s.portfolioStopEpoch ||
          body.revision !== undefined || body.bindingVersion !== undefined;
        if (nextConfig.enabled && (versioned || s.adl || koreaPair(nextPair ?? currentActivePair())) &&
            (!s.binding || !nextPair || s.rebalance?.pending || body.bindingVersion !== s.bindingVersion || body.revision !== book.revision)) {
          throw conflict('调仓账户或状态已变化，请重新确认组合与规则');
        }
        if (nextConfig.enabled && hasAsterLeg(chosen)) {
          confirmAsterRules(chosen, body.revision, await market.readPair?.(chosen, true));
        }
        const indexChanged = !!s.adl?.arm && koreaPair(currentActivePair()) && s.adl.arm.index !== !!nextConfig.indexTarget;
        const msg = (nextConfig.enabled
          ? `已开启自动调仓（${nextConfig.mode === 'close' ? '美股收盘前窗口' : `每 ${nextConfig.intervalMin} 分钟`}，超档保护：${nextConfig.tierGuard === 'trim_anchor' ? '减锚腿对齐' : '安全封顶'}）`
          : '已关闭自动调仓') + (indexChanged ? '，计价方式已变化，请重新开启 ADL 自动只减' : '');
        return accept({ message: msg }, draft => {
          if (indexChanged) disarmAdl(draft, '计价方式已变化，暂停 ADL 自动只减');
          const reb = draft.rebalance ?? emptyRebalanceState();
          const key = pairKey(nextPair ?? currentActivePair());
          if (reb.authorization !== key) { reb.lastAutoNyDate = null; reb.lastAutoAt = null; }
          reb.authorization = nextConfig.enabled ? key : undefined;
          reb.config = nextConfig;
          reb.consecutiveZeroFills = 0;
          reb.cooldownUntil = null;
          draft.rebalance = reb;
          if (nextPair) draft.activePair = nextPair;
        });
      }
      if (operation === 'rebalance') {
        if (dividendPosition(s)?.dividendMandate?.navQtyRatio) throw conflict('净值配平仅能由除息计划授权');
        const item = typeof body.previewId === 'string' && rebalancePreviews.get(body.previewId);
        if (!item || item.subject !== subject || item.revision !== book.revision || item.view.expiresAt <= now()) {
          throw conflict('调仓预览已失效，请重新预览');
        }
        if (active(s)) throw conflict('存在在途任务或未决委托，暂不执行调仓');
        if (!item.view.metrics.reduceOnly && s.leverage) throw conflict('杠杆变更结果待核对，暂不能开仓');
        connected();
        rebalancePreviews.delete(item.view.previewId);
        let dispatched = false;
        try {
          const rebPair = item.view.metrics.pair;
          if (s.activePair && pairKey(rebPair) !== pairKey(s.activePair)) throw conflict('仅允许修复原组合归属');
          const rebRuntime: Runtime = {
            ...runtime,
            client: guard => client(guard, [rebPair.legA.symbol, rebPair.legB.symbol]),
          };
          const msg = await executeRebalance(rebRuntime, rebPair, {
            auto: false,
            preview: item.view.metrics,
            positionVersion: item.positionVersion,
            onDispatched: () => { dispatched = true; },
            assertCanSend: assertNotPreempted,
            checkL205: (n, reserve, p) => guardL205Open(p.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', n, reserve, p, String(n),
              item.view.metrics.repair === 'hedge' ? 'hedge' : 'new-risk'),
          });
          const receipt: Receipt = { message: msg };
          book.update(() => {}, { ...cmd, at: now(), receipt, rejection: null });
          accepted = receipt;
          alreadyRecorded = true;
          wake();
          return receipt;
        } catch (error) {
          if (dispatched || book.state.rebalance?.pending) {
            const receipt: Receipt = { message: error instanceof Error ? error.message : '调仓委托待核对，未重发' };
            book.update(() => {}, { ...cmd, at: now(), receipt, rejection: null });
            accepted = receipt;
            alreadyRecorded = true;
            wake();
            return receipt;
          }
          throw error;
        }
      }
      if (active(s)) throw conflict('请先处理当前任务');
      if (operation === 'settle-leverage') {
        await acquireRecoveryLock();
        const message = await verifyLeverage(runtime, body);
        return accept({ message }, draft => { draft.leverage = null; draft.notice = message; });
      }
      if (operation === 'start') {
        const item = typeof body.previewId === 'string' && previews.get(body.previewId);
        if (!item || item.subject !== subject || item.revision !== book.revision || item.view.expiresAt <= now()) {
          throw conflict('预览失效，请重新核对账户和计划');
        }
        if (s.leverage && item.view.plan.action !== 'close') throw conflict('杠杆变更结果待核对，暂不能开仓');
        const { exitUntil } = item.view;
        const exit = item.view.plan.exit;
        let legIdentities: ReturnType<typeof requireExitOwnership> | undefined;
        if (exitUntil !== body.exitUntil || (exit && (!exitUntil || exitUntil <= now() || !item.view.account.positionVersion ||
            body.restoreClose !== undefined || body.continuousReprice !== undefined))) {
          throw conflict('请重新确认条件退出期限及只减授权');
        }
        const mandate = item.view.plan.dividendMandate;
        const owner = dividendPosition(s)?.dividendMandate;
        if (owner && item.view.plan.action === 'open' && (!mandate?.token || owner.token !== mandate.token))
          throw conflict('除息实仓不能与普通任务混合开仓');
        if (mandate && (s.job?.id ?? null) !== mandate.parentId) throw conflict('除息任务归属已变化');
        checkDividend(item.view.plan);
        confirmMode(item.view.plan.mode);
        confirmMakerLeg(item.view.plan);
        confirmHedgeOrderType(item.view.plan);
        connected();
        const pair = resolvePair(item.view.plan);
        requireTradingPair(pair);
        const isLegacy = isLegacyExecution(item.view.plan);
        const aster = hasAsterLeg(pair);
        const quotes = aster ? await market.readPair?.(pair, true, false, executionRead(item.view.plan)) : undefined;
        // 同量换仓不改变账本版本。确认时重读本组投影，不能以相同的数量代替原持仓身份。
        if (!mandate && item.view.account.positionVersion && !new D(ownedQtyFor(s, pair.legA.symbol)).isZero()) {
          try {
            const current = await client(undefined, [pair.legA.symbol, pair.legB.symbol]).account();
            assertNotPreempted();
            if (blocked() || working || book.revision !== item.revision || item.view.expiresAt <= now()) {
              throw conflict('预览失效，请重新核对账户和计划');
            }
            if (current.positionVersion !== item.view.account.positionVersion) throw conflict('持仓状态已变化，请重新预览');
            hooks.validate(operation, body, false);
            requirePlan(book.state, current, item.view.plan, now());
            if (exit) legIdentities = requireExitOwnership(book, hooks.id, pair, current);
          } finally {
            previews.delete(item.view.previewId);
          }
        }
        if (item.view.plan.action === 'open') {
          if (isLegacy) {
            if (hasNonLegacyOwned(s) || !matched(s.owned, item.view.plan.short) || !new D(s.owned.GATE).eq(item.view.account.positions.GATE)) {
              throw conflict('持仓状态已变化，请重新预览');
            }
          } else {
            const ownedMap = ownedSymbolMap(s.owned, s.ownedBySymbol);
            if (!matchedPairPositions(ownedMap, pair) ||
                !new D(ownedQtyFor(s, pair.legA.symbol)).eq(accountPosFor(item.view.account, pair.legA.symbol))) {
              throw conflict('持仓状态已变化，请重新预览');
            }
          }
          const fxA = fxRateForCoin(quoteCoinOf(pair.legA.symbol), item.view.account.assetPrices);
          const fxB = fxRateForCoin(quoteCoinOf(pair.legB.symbol), item.view.account.assetPrices);
          const est = isLegacy
            ? (item.view.pricing.gateLimit && fxA
              ? Number(new D(item.view.plan.slice).times(item.view.pricing.gateLimit).times(fxA).toFixed(2))
              : null)
            : estimatePairBatchUsd(pair, item.view.plan.slice,
              item.view.pricing.gateLimit ?? item.view.pricing.shortEstimate,
              item.view.pricing.shortLimit ?? item.view.pricing.shortEstimate, fxA, fxB);
          guardL205Open(item.view.plan.short, est !== null && Number.isFinite(est) && est > 0 ? est : null, false, pair);
        }
        if (aster) {
          try {
            if (item.view.expiresAt <= now()) throw conflict('预览失效，请重新核对账户和计划');
            confirmAsterRules(pair, item.revision, item.asterMarket, quotes);
          } finally {
            previews.delete(item.view.previewId);
          }
        }
        const jobId = randomUUID(), at = now();
        return accept({ message: '已受理，将在每批发送前重新核对', jobId }, draft => {
          if (draft.rebalance?.config.enabled && draft.rebalance.authorization !== pairKey(pair)) {
            draft.rebalance.config.enabled = false;
            draft.notice = '已切换组合，自动调仓需重新确认';
          }
          if (item.view.plan.action === 'open') {
            if (mandate) draft.dividendPosition = structuredClone(item.view.plan);
            else delete draft.dividendPosition;
          }
          if (mandate || draft.job?.plan.dividendMandate || owner) {
            const reb = draft.rebalance ?? emptyRebalanceState();
            const continuing = mandate?.token && mandate.token === draft.job?.plan.dividendMandate?.token;
            if (!continuing || item.view.plan.action === 'close') {
              const enable = !!mandate?.balance && !!pair.navQtyRatio && item.view.plan.action === 'open';
              reb.config = { ...emptyRebalanceState().config, enabled: enable, minDriftPct: 0.5,
                minDeltaUsd: 10, slippageBps: Number(item.view.plan.slippageBps) };
              reb.authorization = enable ? pairKey(pair) : undefined;
              if (enable) reb.lastAutoNyDate = null;
              draft.rebalance = reb;
            }
          }
          draft.activePair = pair;
          if (!exit) disarmAdl(draft, '任务已更换，请人工核查 ADL');
          const baseOwned = isLegacy ? draft.owned.GATE : new D(ownedQtyFor(draft, pair.legA.symbol)).abs().toFixed();
          const startOwned = item.view.plan.action === 'open' && !new D(baseOwned).isZero()
            ? baseOwned : undefined;
          const previousOpen = item.view.plan.action === 'close' && !owner && !mandate && previousOpening(draft.job, pair);
          draft.job = {
            ...(previousOpen && { previousOpen }),
            id: jobId, plan: item.view.plan, status: 'running', message: '等待首批检查',
            done: '0', ...(startOwned ? { startOwned } : {}), batches: 0, nextAt: at, createdAt: at, validUntil: at + 86_400_000, updatedAt: at, pending: null, lastOrders: [],
          };
          if (exit && exitUntil) {
            if (!legIdentities) throw conflict('条件退出需要当前组合独占、身份完整且已核实的双腿持仓');
            draft.job.validUntil = exitUntil;
            draft.job.conditionalExit = { binding: draft.bindingVersion, pair: pairKey(pair), until: exitUntil,
              positionVersion: item.view.account.positionVersion!, legIdentities, baseA: baseOwned,
              baseB: new D(ownedQtyFor(draft, pair.legB.symbol)).abs().toFixed() };
            draft.job.message = '等待条件退出，未授权开仓或回补';
          } else allowAutoResume(draft, body);
        });
      }
      if (s.leverage) throw conflict('上次杠杆变更结果待核实，暂不能解绑或再次调整');
      if (operation === 'setup') {
        if (!isFlat(s.owned, s.ownedBySymbol)) throw conflict('仍有归属持仓，不能移除连接或变更账户');
        if (body.credentials === null) {
          latestAccountCache = null;
          clearHistoryCache();
          const receipt = accept({ message: '已停用专用连接' }, draft => {
            draft.bindingVersion = randomUUID();
            delete draft.adl;
            switchRebalanceOwner(draft);
            draft.binding = null; draft.job = null; draft.notice = null;
          });
          release();
          try {
            assertActive();
            saveCredentials(dir, null);
          } catch {
            const message = '连接已停用，未能确认原凭据文件已删除，请核查';
            try { book.update(draft => { draft.notice = message; }); } catch { /* ignore */ }
            return { message };
          }
          return receipt;
        }
        if (s.binding) throw conflict('请先移除原连接');
        const credentials = validateCredentials(body.credentials);
        const account = await clientFactory(credentials, undefined, undefined, undefined, undefined, () => ['*']).account();
        requireCurrent(account, now());
        if (!isFlat(account.positions, account.positionsBySymbol)) throw conflict('专用账户须无未平 CrossEx 持仓');
        return await bind(account.uid, credentials);
      }
      if (maxPair) {
        return await executePairLeverage({
          book, hooks, market, now, client, accept,
          checkActive() { assertActive(); assertNotPreempted(); },
          progress(receipt) { accepted = receipt; },
          reject(message, notice) {
            book.rejectAccepted(cmd.requestId, message, draft => { draft.leverage = null; draft.notice = notice; });
            accepted = undefined;
            alreadyRecorded = true;
            throw conflict(message);
          },
        }, body, cmd.requestId);
      }
      const venue = isVenue(body.venue) ? body.venue : undefined;
      if (venue && !isTradingVenue(venue)) throw conflict(READ_ONLY_MARKET);
      const target = body.leverage;
      const requestedSymbol = body.symbol === undefined && venue && isLegacyVenue(venue)
        ? legacyKoruSymbol(venue) : typeof body.symbol === 'string' ? body.symbol : undefined;
      if (!venue || !requestedSymbol || !isTradingSymbol(venue, requestedSymbol) ||
          typeof target !== 'string' || !/^[1-9]\d{0,2}$/.test(target) || !s.binding || body.uid !== s.binding.uid) {
        throw conflict('杠杆参数、合约或账户身份无效');
      }
      const isLegacyLev = isLegacyVenue(venue) && requestedSymbol === legacyKoruSymbol(venue);
      const revision = book.revision;
      const legacyFlat = body.revision === undefined && body.expectedPosition === undefined && isFlat(s.owned, s.ownedBySymbol);
      const targetQuote = !isLegacyLev && market.readQuoteBySymbol
        ? await market.readQuoteBySymbol(requestedSymbol, 'LONG', { fresh: true, capacity: false, funding: false })
        : market.readQuote
          ? await market.readQuote(venue, { fresh: true, capacity: false, funding: false })
          : await market.read(venue === 'OKX' ? 'OKX' : 'BINANCE', true);
      const guardMargin = hooks.guardLeverageMargin(requestedSymbol);
      const account = await client(undefined, [requestedSymbol]).account();
      const liveLev = accountLevFor(account, requestedSymbol) ?? '';
      const livePos = accountPosFor(account, requestedSymbol);
      const checkLeverage = (dispatch: boolean) => {
        assertNotPreempted();
        hooks.validate('leverage', body, false);
        const at = now();
        requireLeverageReady(book.state, account, at);
        if ((!legacyFlat && (body.revision !== revision || body.expectedPosition !== livePos)) ||
            body.positionVersion !== account.positionVersion || book.revision !== revision + Number(dispatch) ||
            (dispatch && book.state.leverage?.requestId !== cmd.requestId)) {
          throw conflict('账户、任务或持仓已变化，请重新确认杠杆');
        }
        if (!liveLev || !/^[1-9]\d{0,2}$/.test(liveLev)) throw conflict('当前杠杆无效，请重新核对');
        if (body.expectedLeverage !== liveLev) throw conflict('当前杠杆已变化，请重新核对');
        let additionalMargin = '0';
        if (isLegacyLev) {
          const { error, additionalIM } = leverageCheck(targetQuote, account, venue, target, at);
          if (error && additionalIM) guardMargin(new D(additionalIM).minus(account.available));
          if (error) throw conflict(error);
          additionalMargin = additionalIM ?? '0';
        } else {
          const q = 'short' in targetQuote ? (venue === 'GATE' ? targetQuote.gate : targetQuote.short) : targetQuote;
          if (account.at > at || at >= account.at + 6000) throw conflict('账户现场已过期，请重新核对');
          if (!q.rule || q.ruleAt > at + 1000 || at >= q.ruleAt + 30_000 ||
              (venue === 'HYPERLIQUID' && (q.symbol !== requestedSymbol || !mainHyperliquidQuote(q) || market.isBookCurrent?.(q) === false)) ||
              (venue === 'ASTER' && (!currentAsterQuote(q, requestedSymbol, at) || market.isBookCurrent?.(q) === false)) ||
              (venue === 'LIGHTER' && (q.symbol !== requestedSymbol || q.venue !== venue || !q.bookSpec?.lighter ||
                market.isBookCurrent?.(q) === false))) throw conflict('合约规则或风险档位缺失或过期');
          const shares = new D(livePos).abs();
          let notionalUsd = new D(0);
          if (!shares.isZero()) {
            if (account.openBlocked) throw conflict('账户保证金率不足，暂不能带仓调整杠杆');
            if (!q.mark || !new D(q.mark).gt(0) || q.markAt > at + 1000 || at >= q.markAt + 12_000) {
              throw conflict('标记价缺失或过期，暂不能带仓调整杠杆');
            }
            const fx = fxRateForCoin(quoteCoinOf(requestedSymbol), account.assetPrices);
            if (!fx) throw conflict('缺少计价币折 USD 汇率，暂不能带仓调整杠杆');
            notionalUsd = shares.times(q.mark).times(fx);
          }
          const tiers = accountRisksFor(account, requestedSymbol) ?? q.rule.tiers;
          const picked = pickTierForNotional(tiers, notionalUsd);
          if (!picked) throw conflict('实际持仓超出风险档位');
          const posMax = shares.isZero() ? undefined : accountMaxLevFor(account, requestedSymbol);
          if (posMax === null) throw conflict('持仓杠杆上限无效，请刷新后核对');
          const maxLev = posMax ? D.min(picked.maxLeverage, posMax) : new D(picked.maxLeverage);
          if (new D(target).gt(maxLev)) throw conflict(`目标杠杆 ${target}× 超过当前档位上限 ${maxLev.toFixed()}×`);
          if (!shares.isZero() && liveLev && new D(target).lt(liveLev)) {
            const addIM = notionalUsd.times(new D(1).div(target).minus(new D(1).div(liveLev)));
            additionalMargin = addIM.toFixed();
            if (new D(account.available).lt(addIM)) {
              guardMargin(addIM.minus(account.available));
              throw conflict(`可用保证金不足以降低杠杆：需补约 ${addIM.toFixed(2)}，当前 ${new D(account.available).toFixed(2)}`);
            }
          }
        }
        if (new D(additionalMargin).gt(0)) guardMargin();
        return additionalMargin;
      };
      const additionalMargin = checkLeverage(false);
      if (liveLev && new D(liveLev).eq(target)) {
        return accept({ message: '已核实当前杠杆，无需调整' }, draft => { draft.leverage = null; draft.notice = null; });
      }
      const levLabel = isLegacyLev ? venue : requestedSymbol;
      const notice = levLabel + ' 调整至 ' + target + ' 倍已受理，结果待核对。未调整其他合约';
      const receipt = accept({ message: notice }, (draft, at) => {
        if (!draft.activePair && !draft.job && body.portfolioKey !== undefined) draft.activePair = hooks.selection();
        draft.leverage = { venue, ...(isLegacyLev ? {} : { symbol: requestedSymbol }), target, additionalMargin,
          requestedAt: at, requestId: cmd.requestId };
        draft.notice = notice;
      });
      try { await client(() => checkLeverage(true)).setLeverage(venue, target, requestedSymbol); }
      catch (error) {
        if (error instanceof OrderRejected) {
          const msg = levLabel + ' 杠杆未调整，' + error.message;
          book.rejectAccepted(cmd.requestId, msg, draft => { draft.leverage = null; draft.notice = msg; });
          accepted = undefined;
          alreadyRecorded = true;
          throw conflict(msg);
        }
        return receipt;
      }
      await refreshLeverage();
      return { ...receipt, message: book.state.notice ?? notice };
    } catch (error) {
      if (accepted) return accepted;
      if (!book.state.binding) release();
      const message = error instanceof ContractError ? error.message : reason(error);
      if (!alreadyRecorded) book.refuse(cmd, message, now());
      throw conflict(message);
    } finally { commanding = undefined; retireIdleLink(); commandDone?.(); wake(); }
  }

  async function tick() {
    await adlReady;
    if (stopping || commanding || working) return;
    if (!hooks.enter(book.state)) return;
    const { job, leverage } = book.state;
    batchAdlFence = adlFence;
    working = true;
    try {
      if (blocked()) {
        // Never automatically return to the running state, even if storage starts working again.
        book.recover(s => {
          disarmAdl(s, '账本恢复后请人工核查 ADL');
          if (s.job) delete s.job.autoResume;
          const jobInFlight = Boolean(s.job && (
            s.job.status === 'running' || s.job.pending || s.job.ioc || s.job.pendingHedge || (s.inBatch && !s.rebalance?.pending)
          ));
          if (jobInFlight) {
            transition(s, s.inBatch ? 'review' : 'paused', '执行账本已恢复，请核对现场后再操作', now());
          } else if (s.rebalance?.pending) {
            s.notice = '执行账本已恢复，存在待核调仓委托，请核对后再操作';
          }
          if (stopPending) applyPortfolioStop(s, now(), hooks.id === 'primary');
        });
        if (stopPending) { book.clearPortfolioStop(); stopPending = false; }
        automaticCheck = false;
        halted = false;
      } else if (job?.status === 'running' && job.plan.exit && !job.pending && !job.ioc && !book.state.inBatch && now() >= job.validUntil) {
        book.update(s => transition(s, 'stopped', '条件退出已到期，授权结束，请重新预览', now()));
      } else if (automaticCheck && job?.status === 'review') {
        automaticCheck = false;
        nextCheck = now() + 5000;
        try { await acquireRecoveryLock(); await reconcile(runtime); }
        catch (error) {
          const current = book.state.job;
          const rejected = current && rejectPause(current);
          recordRecoveryFailure(rejected ? '连续拒单后核对' : '重启后核对', error);
          const message = disputedFirstMessage(book) ?? (rejected ? REJECT_REVIEW : '重启后未能结清，请核对委托和残腿');
          book.update(s => transition(s, 'review', message, now()));
        }
      } else if ((autoResumeAt(book.state) ?? Infinity) <= now()) {
        const autoFence = killFence;
        await runAutoResume({ runtime, lock: acquireRecoveryLock, guardL205: guardL205Open, notify: notifyOnce,
          checkLock() {
            assertActive();
            connected();
            if (blocked() || batchAdlFence !== adlFence || killFence !== autoFence) throw conflict('连接或执行授权已变化');
          },
        });
        nextCheck = now() + 3000;
      } else if (needsRebalanceRecovery() && now() >= recoveryDueAt()) {
        const curPending = book.state.rebalance?.pending;
        const pendingText = curPending?.intent.text ?? '';
        const isAdlArmed = Boolean(curPending?.adlOrderId && book.state.adl?.arm && !curPending.conflict);
        const waitingForOrdinary = waitingForOrdinaryRebalance();
        const maxAttempts = isAdlArmed ? ADL_MAX_PENDING_RECOVERIES : MAX_REBALANCE_RECOVERY_ATTEMPTS;
        if (rebalanceRecoveryText !== pendingText) {
          rebalanceRecoveryText = pendingText;
          rebalanceRecoveryAttempts = 0;
        }
        let lockReady = false;
        try {
          await acquireRecoveryLock();
          lockReady = true;
        } catch { /* Lock wait must not exhaust recovery budget */ }
        if (lockReady && rebalanceRecoveryAttempts < maxAttempts) {
          rebalanceRecoveryAttempts++;
          try {
            await resolvePendingRebalance(runtime, isAdlArmed
              ? { keepArmForAdl: true, onSettled: adl.recordSettled }
              : undefined);
            rebalanceRecoveryText = '';
            rebalanceRecoveryAttempts = 0;
          } catch { /* Keep pending rebalance order for manual reconcile; bounded retry below. */ }
        }
        if (book.state.adl?.arm && !book.state.rebalance?.pending && book.state.adl.incident?.status === 'checking' && !stopping && !blocked()) {
          if (adl.delay() === 0) await adl.execute();
          nextCheck = now();
        } else if ((isAdlArmed || waitingForOrdinary) && book.state.rebalance?.pending && book.state.adl?.arm) {
          const p = book.state.rebalance.pending;
          const adlState = book.state.adl;
          const label = isAdlArmed ? '保护单' : '调仓单';
          const deadline = isAdlArmed ? adlHardDeadline(adlState) : adlFirstDeadline(adlState);
          if (p.conflict || p.intent.text !== pendingText) {
            book.update(s => disarmAdl(s, label + '核对出现冲突证据，已停批撤权，请按原号核对或满 120 秒全平交接', 'conflict'));
            nextCheck = now() + (held ? 30_000 : 3000);
          } else if (now() >= deadline) {
            book.update(s => disarmAdl(s, label + '待核超出安全硬超时窗口，已撤权请按原号人工核对', 'timeout'));
            nextCheck = now() + (held ? 30_000 : 3000);
          } else if (rebalanceRecoveryAttempts >= maxAttempts) {
            book.update(s => disarmAdl(s, label + '原号快查已达上限（' + maxAttempts + ' 次），已撤权请按原号人工核对', 'transient-exhausted'));
            nextCheck = now() + (held ? 30_000 : 3000);
          } else {
            let clientBackoff = 0;
            try { clientBackoff = client().readBackoff?.() ?? 0; } catch { /* ignore */ }
            const baseDelay = ADL_PENDING_BACKOFF_MS[Math.min(ADL_PENDING_BACKOFF_MS.length - 1, Math.max(0, rebalanceRecoveryAttempts - 1))]!;
            const delayMs = Math.max(baseDelay, clientBackoff);
            const nextAdlCheck = Math.min(now() + delayMs, deadline);
            if (adlState?.arm) {
              book.update(s => {
                if (!s.adl?.arm) return;
                const r = ensureAdlRecovery(s.adl, now());
                r.phase = 'reconciling-pending';
                r.lastHeartbeatAt = now();
                r.nextRetryAt = nextAdlCheck;
                r.lastReason = label + '回执待核清，已发起第 ' + rebalanceRecoveryAttempts + '/' + maxAttempts + ' 次快查';
                if (s.adl.incident) {
                  s.adl.incident.phase = r.phase;
                  s.adl.incident.retryCount = rebalanceRecoveryAttempts;
                  s.adl.incident.maxRetries = maxAttempts;
                  s.adl.incident.nextRetryAt = nextAdlCheck;
                  s.adl.incident.lastRetryReason = r.lastReason;
                  s.adl.incident.message = r.lastReason;
                }
              });
            }
          }
        } else {
          const backoff = Math.min(30_000, 3000 * (2 ** Math.min(4, Math.max(0, rebalanceRecoveryAttempts - 1))));
          nextCheck = now() + (held ? Math.max(backoff, 30_000) : 3000);
        }
      } else if (needsLegacyRecovery() && now() >= nextCheck) {
        try {
          await acquireRecoveryLock();
          await recoverMaker(runtime);
          if (needsRejectCheck(book.state, job)) {
            // One ordinary account check under the UID lock. No dispatch authorization.
            automaticCheck = true;
          }
        }
        catch (error) { recordRecoveryFailure('挂单或对冲原号恢复核对', error); }
        nextCheck = now() + (held ? 30_000 : 3000);
      } else if (needsGenericPendingRecovery() && now() >= nextCheck) {
        const pendingText = book.state.job?.pending?.text ?? '';
        if (genericRecoveryText !== pendingText) {
          genericRecoveryText = pendingText;
          genericRecoveryAttempts = 0;
        }
        let lockReady = false;
        try {
          await acquireRecoveryLock();
          lockReady = true;
        } catch { /* Lock wait must not exhaust recovery budget (P2-24) */ }
        if (lockReady && genericRecoveryAttempts < MAX_GENERIC_RECOVERY_ATTEMPTS) {
          genericRecoveryAttempts++;
          try {
            await reconcileGenericPending(runtime);
            genericRecoveryText = '';
            genericRecoveryAttempts = 0;
          } catch (error) { recordRecoveryFailure('双腿原号恢复核对', error); }
        }
        let clientBackoff = 0;
        try { clientBackoff = client().readBackoff?.() ?? 0; } catch { /* ignore */ }
        const backoff = Math.min(30_000, 1000 * (2 ** Math.min(5, Math.max(0, genericRecoveryAttempts - 1))));
        nextCheck = now() + Math.max(backoff, clientBackoff);
      } else if (adl.delay() === 0) {
        await adl.execute();
      } else if (leverage && !active(book.state) && book.state.adl?.incident?.status !== 'checking' && now() >= nextCheck) {
        try { await acquireRecoveryLock(); await refreshLeverage(); } catch { /* Only a matching read-back clears the hold. */ }
        nextCheck = now() + (held ? 30_000 : 3000);
      } else if (!active(book.state) && book.state.rebalance?.config.enabled && book.state.binding && held?.uid === book.state.binding.uid && !book.state.leverage && now() >= nextCheck) {
        let autoPair = currentActivePair();
        try {
          requireTradingPair(autoPair);
          const reb = book.state.rebalance;
          if (koreaPair(autoPair) && reb.authorization !== pairKey(autoPair)) {
            book.update(s => { s.rebalance!.config.enabled = false; s.notice = '请重新确认 KORU/EWY 自动调仓授权'; });
            return;
          }
          const tNow = now();
          const cooled = !reb.cooldownUntil || tNow >= reb.cooldownUntil;
          const closeInfo = nyseMarketCloseInfo(tNow);
          const inCloseWindow = closeWindow(autoPair, reb.config, tNow);
          const resetTarget = () => {
            const job = book.state.job;
            if (!job || job.status !== 'completed' || job.plan.action !== 'open' || !job.plan.dividendMandate?.balance ||
                !job.plan.pair || pairKey(job.plan.pair) !== pairKey(autoPair) || reb.authorization !== pairKey(autoPair) ||
                !closeWindow(autoPair, reb.config, now())) throw conflict('收盘配平授权或时段失效');
            const target = dividendDesk?.()?.reset(job.plan);
            if (!target) throw conflict('等待收盘净值');
            return target;
          };
          const underZeroFillLimit = (reb.consecutiveZeroFills ?? 0) < MAX_CONSECUTIVE_ZERO_FILLS;
          const windowDue = cooled && underZeroFillLimit && (
            reb.config.mode === 'close'
              ? inCloseWindow && (reb.lastAutoNyDate !== closeInfo.nyDate || hasCloseRemainder(book, autoPair, closeInfo.nyDate, tNow))
              : (reb.lastAutoAt === null || tNow - reb.lastAutoAt >= reb.config.intervalMin * 60_000)
          );
          if (windowDue) {
            if (autoPair.navQtyRatio) autoPair = { ...autoPair, navQtyRatio: resetTarget() };
            const autoRuntime: Runtime = {
              ...runtime,
              client: guard => client(guard, [autoPair.legA.symbol, autoPair.legB.symbol]),
            };
            const validCache = latestAccount();
            const cachedAcc = validCache
              && validCache.account.uid === book.state.binding.uid
              && validCache.account.openOrders.length === 0
              && validCache.account.at <= tNow
              && tNow - validCache.account.at < 6000
              ? validCache.account
              : null;
            const acc = cachedAcc ?? await autoRuntime.client().account();
            // 缓存只保留展示字段，原始账户在写入缓存前已核对持仓身份。
            if (!cachedAcc) observeClosePositions(book, acc);
            const mkt = !isLegacyKoruPair(autoPair) && market.readPair
              ? await market.readPair(autoPair, true)
              : await market.read(autoPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', true);
            const metrics = computeRebalanceMetrics({
              pair: autoPair,
              owned: book.state.owned,
              ownedBySymbol: book.state.ownedBySymbol,
              account: acc,
              market: mkt,
              config: reb.config, daily: reb.daily,
              now: now(),
            });
            if (koreaPair(autoPair) && (metrics.cappedByRisk || (metrics.blockedReason && (!new D(metrics.legAQty).isZero() || !new D(metrics.legBQty).isZero())))) {
              warn('blocked', metrics.blockedReason ?? metrics.cappedReason ?? '调仓受限');
            }
            if (isDueAutoRebalance(reb, metrics, now(), book)) {
              const autoFence = killFence;
              await executeRebalance(autoRuntime, autoPair, {
                auto: true,
                assertCanSend: () => {
                  if (autoPair.navQtyRatio && resetTarget() !== autoPair.navQtyRatio) throw conflict('收盘净值已变化');
                  if (killFence !== autoFence || !book.state.rebalance?.config.enabled ||
                      (koreaPair(autoPair) && book.state.rebalance.authorization !== pairKey(autoPair))) {
                    throw conflict('自动调仓已停用或服务正在停止，拒绝发单');
                  }
                },
                checkL205: (n, reserve, p) => guardL205Open(p.legB.venue === 'OKX' ? 'OKX' : 'BINANCE', n, reserve, p, String(n)),
              });
              const result = book.state.rebalance?.lastResult;
              if (koreaPair(autoPair) && result && result.status !== 'aligned') warn('drift', '调仓后仍有偏离或未获成交，请检查持仓、当日限额与流动性');
            }
          }
        } catch (error) {
          if (error instanceof ContractError && (error.code === 'loss_breaker_open' || error.code === 'loss_breaker_unknown')) {
            const message = error.message + '，自动调仓等待解除，未生成调仓委托';
            if (book.state.rebalance?.lastResult?.message !== message) {
              book.update(s => {
                if (!s.rebalance || s.rebalance.pending) return;
                s.rebalance.lastResult = { at: now(), status: 'skipped', message, symbol: autoPair.legA.symbol, auto: true };
              });
            }
          } else if (koreaPair(autoPair)) {
            warn('error', '调仓失败或待核对，请检查原单及持仓');
          }
        }
        nextCheck = now() + 30_000;
      } else if (job?.status === 'running' && job.pendingHedge && !job.pending && !job.ioc) {
        const due = Math.max(job.nextAt ?? 0, nextHedgeAt);
        if (due <= now() && job.autoResume && !job.pendingHedge.manual && now() - job.pendingHedge.startedAt >= HEDGE_WAIT_MS) {
          nextHedgeAt = 0;
          consecutiveQuoteErrors = 0;
          book.update(s => transition(s, 'review', '等价差补对冲已满 60 秒，改按任务滑点上限自动补齐', now()));
        } else if (due <= now()) {
          const outcome = await executeHedgeTick(runtime);
          if (outcome.transientQuoteError) {
            consecutiveQuoteErrors++;
            if (consecutiveQuoteErrors >= 10) {
              consecutiveQuoteErrors = 0;
              nextHedgeAt = 0;
              book.update(s => {
                if (s.job?.pendingHedge) {
                  s.job.pendingHedge.lastKind = 'local-veto';
                  s.job.pendingHedge.lastReason = outcome.transientQuoteError;
                }
                transition(s, 'review', '等待补对冲期间连续多次盘口不可用（' + outcome.transientQuoteError + '），已转入待核对，请恢复后继续或一键平衡', now());
              });
            } else {
              nextHedgeAt = now() + (outcome.retryAfterMs ?? 2000);
            }
          } else {
            consecutiveQuoteErrors = 0;
            nextHedgeAt = outcome.retryAfterMs ? now() + outcome.retryAfterMs : 0;
          }
        }
      } else if (job?.status === 'running' && !job.pendingHedge && job.nextAt !== null && job.nextAt <= now()) {
        const outcome = await executeBatch(runtime);
        const current = book.state.job;
        if (current?.plan.dividendMandate && ['review', 'paused', 'stopped'].includes(current.status)) {
          try { notifyOnce?.('cx-exdiv-' + current.id, '【CrossEx 除息任务暂停】请按原号核对两腿并接管剩余持仓，未核清前自动退出暂停。'); }
          catch { /* 通知故障不得影响账本 */ }
        }
        if (current && koreaPair(resolvePair(current.plan)) && ['review', 'paused'].includes(current.status)) {
          warn('execution', '交易已暂停，请核对两腿持仓、盘口和委托原号');
        }
        consecutiveQuoteErrors = 0;
        nextHedgeAt = outcome.retryAfterMs ? now() + outcome.retryAfterMs : 0;
      }
    } catch {
      // The scheduler must outlive a transient SQLite failure. Fence dispatch in memory
      // until the protective transition itself has committed successfully.
      halted = true;
    } finally { working = false; hooks.leave(); retireIdleLink(); }
  }
  let genericRecoveryText = '';
  let genericRecoveryAttempts = 0;
  const MAX_GENERIC_RECOVERY_ATTEMPTS = 10;
  let rebalanceRecoveryText = '';
  let rebalanceRecoveryAttempts = 0;
  const MAX_REBALANCE_RECOVERY_ATTEMPTS = 10;
  function recordRecoveryFailure(stage: string, error: unknown) {
    const job = book.state.job;
    if (!job || job.status !== 'review' || book.blocked) return;
    const detail = executionReason(error, '未能核实账户锁、原单或成交');
    const prior = job.pushChecks?.[0];
    const result = '保留待核状态，未恢复计划';
    const cause = stage + '时，' + detail;
    if (prior?.reason === cause && prior.result === result) return;
    book.update(s => logCheck(s.job!, now(), cause, result));
  }
  function needsLegacyRecovery() {
    const job = book.state.job;
    return job?.status === 'review' && isLegacyExecution(job.plan) && isMakerMode(job.plan.mode) &&
      (isMakerTif(job.pending?.tif) || Boolean(job.ioc)) && !fullMakerConflict(book.state);
  }
  function hasGenericRecoveryBudget() {
    const pendingText = book.state.job?.pending?.text ?? '';
    return genericRecoveryText !== pendingText || genericRecoveryAttempts < MAX_GENERIC_RECOVERY_ATTEMPTS;
  }
  function hasGenericPendingForDrain() {
    const job = book.state.job;
    const e = book.evidence;
    return Boolean(
      job?.status === 'review' && !isLegacyExecution(job.plan) &&
      job.pending &&
      !e.pendingConflict && !e.pendingIdentityConflict &&
      hasGenericRecoveryBudget(),
    );
  }
  function needsGenericPendingRecovery() {
    // 持有有效自动续跑授权的通用任务统一交由 runAutoResume 在同轮核清并续跑，
    // 避免此处提前核零后置 paused 丢弃已核实账户并切入慢退避。
    return hasGenericPendingForDrain() && !autoResumeJob(book.state);
  }
  function hasRebalanceRecoveryBudget() {
    const p = book.state.rebalance?.pending;
    const pendingText = p?.intent.text ?? '';
    const maxAttempts = p?.adlOrderId && book.state.adl?.arm ? ADL_MAX_PENDING_RECOVERIES : MAX_REBALANCE_RECOVERY_ATTEMPTS;
    return rebalanceRecoveryText !== pendingText || rebalanceRecoveryAttempts < maxAttempts;
  }
  function waitingForOrdinaryRebalance() {
    const { adl, rebalance } = book.state;
    return !!(adl?.arm && adl.incident?.status === 'checking' && rebalance?.pending && !rebalance.pending.adlOrderId);
  }
  function recoveryDueAt() {
    const { adl, rebalance } = book.state;
    if (adl && waitingForOrdinaryRebalance()) return Math.min(adl.recovery?.nextRetryAt ?? 0, adlFirstDeadline(adl));
    if (!adl?.arm || !rebalance?.pending?.adlOrderId) return nextCheck;
    // A new intent has no retry time. Its first lookup is due immediately.
    return Math.min(adl.recovery?.nextRetryAt ?? 0, adlHardDeadline(adl));
  }
  function needsRebalanceRecovery() {
    const p = book.state.rebalance?.pending;
    return Boolean(p && !p.conflict && hasRebalanceRecoveryBudget());
  }
  function needsRecovery() {
    return needsLegacyRecovery() || hasGenericPendingForDrain() || needsRebalanceRecovery();
  }
  // A retired writer may still be draining when this instance acquires its lease.
  // Only reacquire the persisted UID for recovery, never switch accounts or resume.
  async function acquireRecoveryLock(allowStopping = false) {
    const uid = book.state.binding?.uid;
    if (!uid || held?.uid === uid) return;
    if (allowStopping) assertWriter();
    else assertActive();
    await acquire(uid, allowStopping);
    if (book.state.binding?.uid !== uid) {
      release();
      throw conflict('接管时账户已变化，停止核对');
    }
  }
  function nextDelay() {
    if (hooks.waiting()) return 150;
    if (blocked()) return 3000;
    if (commanding || working) return 500;
    const { job, leverage } = book.state;
    if (automaticCheck && job?.status === 'review') return 0;
    let delay = Math.min(60_000, adl.delay());
    if (job?.status === 'running') {
      if (job.plan.exit) delay = Math.min(delay, Math.max(0, job.validUntil - now()));
      if (job.pendingHedge && !job.pending && !job.ioc) {
        const due = Math.max(job.nextAt ?? 0, nextHedgeAt);
        delay = Math.min(delay, Math.max(0, due - now()));
      } else if (job.nextAt !== null) {
        delay = Math.min(delay, Math.max(0, job.nextAt - now()));
      }
    }
    const resumeAt = autoResumeAt(book.state);
    if (resumeAt !== null) delay = Math.min(delay, Math.max(0, resumeAt - now()));
    if (needsRebalanceRecovery()) delay = Math.min(delay, Math.max(0, recoveryDueAt() - now()));
    if ((leverage && !active(book.state) && book.state.adl?.incident?.status !== 'checking') || needsLegacyRecovery() || needsGenericPendingRecovery() ||
        (book.state.rebalance?.config.enabled && held?.uid === book.state.binding?.uid && !active(book.state))) {
      delay = Math.min(delay, Math.max(0, nextCheck - now()));
    }
    return delay;
  }
  /** Pure synchronous local state snapshot for read-only tokens and daily reports (0 external HTTP calls). */
  function readonlyState(): CrossExLocalSnapshot {
    const s = book.state, evidence = book.evidence;
    const activePair = !s.activePair && !active(s) && !new D(s.owned.OKX).isZero() ? legacyKoruPair('OKX') : currentActivePair();
    const ownedBySymbol = ownedSymbolMap(s.owned, s.ownedBySymbol);
    const quotes = new Set(Object.keys(ownedBySymbol).filter(sym => !new D(ownedBySymbol[sym]!).isZero()).map(quoteCoinOf));
    const prices = latestAccountCache?.account.assetPrices;
    const needsRates = prices && [...quotes].some(coin => coin && prices[coin] !== undefined && (coin !== 'USDT' || prices[coin] !== '1'));
    const cached = needsRates ? latestAccount()?.account : null;
    const quoteRates = cached?.assetPrices ? {
      at: cached.at,
      assetPrices: Object.fromEntries(Object.entries(cached.assetPrices).filter(([coin]) => quotes.has(coin))),
    } : undefined;
    const isBlocked = blocked();
    const lockMissing = Boolean(s.binding) && (!held || held.uid !== s.binding!.uid);
    const leverageBlocked = isBlocked
      ? '执行账本暂不可写'
      : lockMissing
        ? '未取得本机 CrossEx 账户锁'
        : s.leverage
          ? `存在待核实杠杆变更（${s.leverage.venue} -> ${s.leverage.target}x）`
          : null;
    return {
      now: now(),
      revision: book.revision,
      configured: Boolean(s.binding),
      bindingVersion: s.bindingVersion,
      accountUid: s.binding?.uid ?? null,
      ledgerBlocked: isBlocked,
      working,
      commanding: Boolean(commanding),
      inBatch: s.inBatch,
      leverageBlocked,
      pendingLeverage: pendingLeverageView(s.leverage),
      absentAfter: isBlocked ? null : absentAfter(s),
      conflictHandoffAfter: isBlocked ? null : conflictHandoffAfter(s),
      unknownIocHandoffAfter: isBlocked ? null : unknownIocHandoffAfter(s),
      pendingId: evidence.pendingId,
      pendingFill: evidence.pendingFill,
      pendingPositive: evidence.pendingPositive,
      pendingConflict: evidence.pendingConflict,
      pendingTrades: Object.keys(evidence.pendingTrades),
      iocId: book.iocEvidence?.pendingId ?? null,
      iocFill: book.iocEvidence?.pendingFill ?? null,
      iocPositive: Boolean(book.iocEvidence?.pendingPositive),
      iocConflict: Boolean(book.iocEvidence?.pendingConflict),
      owned: s.owned,
      ownedBySymbol,
      activePair,
      residualOwned: !isPairCleanlyMatched(s, activePair),
      quoteRates,
      ...(dividendPosition(s) ? { dividendPosition: dividendPosition(s) } : {}),
      rebalance: buildRebalanceView(s.rebalance, null),
      job: s.job,
      notice: isBlocked ? '执行账本暂不可写，已拦截所有新委托，恢复后须人工核对' : s.notice,
    };
  }
  function localHistoryInput() {
    if (blocked()) return { rows: [] as ExecutionRecord[], lastOrders: book.state.job?.lastOrders ?? [], truncated: true };
    const { rows, truncated } = book.recentExecutions(5000);
    return { rows, lastOrders: book.state.job?.lastOrders ?? [], truncated };
  }
  function readonlyLocalHistory(query: CrossExLocalHistoryQuery): CrossExLocalHistorySnapshot {
    const pair = currentActivePair();
    return buildCrossExLocalHistory([localHistoryInput()], query, now(), pair ? pairKey(pair) : null);
  }
  /** 纯本地同步只读 L205 占用声明（供平台级 L205 仲裁器查询，0 外网请求）。 */
  function l205Claims(): CrossExL205Snapshot {
    const s = book.state;
    const isBlocked = blocked();
    const uid = s.binding?.uid ?? null;
    const lockMissing = Boolean(uid) && (!held || held.uid !== uid);
    const hasBusy = isBlocked || working || Boolean(commanding) || active(s) || Boolean(s.leverage) || !isFlat(s.owned, s.ownedBySymbol);
    const activeVenues = new Set<Venue>();
    const activeSyms = new Set<string>();
    if (hasBusy && uid) {
      for (const venue of venues) {
        if (!new D(s.owned[venue]).isZero()) {
          activeVenues.add(venue);
          activeSyms.add('KORUUSDT');
        }
      }
      for (const sym of activeOwnedSymbols(s)) {
        const info = parseSymbolInfo(sym);
        if (info) {
          activeVenues.add(info.venue);
          activeSyms.add(`${info.base}${info.quote}`);
        }
      }
      if (s.job?.plan) {
        const p = resolvePair(s.job.plan);
        activeVenues.add(p.legA.venue);
        activeVenues.add(p.legB.venue);
        activeSyms.add(normL205Sym(p.legA.symbol));
        activeSyms.add(normL205Sym(p.legB.symbol));
      }
      if (s.rebalance?.pending?.intent.symbol) {
        activeVenues.add(s.rebalance.pending.intent.venue);
        activeSyms.add(normL205Sym(s.rebalance.pending.intent.symbol));
      }
      if (s.leverage?.venue) {
        activeVenues.add(s.leverage.venue);
        activeSyms.add(s.leverage.symbol ? normL205Sym(s.leverage.symbol) : 'KORUUSDT');
      }
      if (activeVenues.size === 0) activeVenues.add('GATE');
      if (activeSyms.size === 0) activeSyms.add('KORUUSDT');
    }
    const symsList = [...activeSyms].sort();
    const reasonText = isBlocked
      ? 'CrossEx 执行账本不可写，无法确认持仓与在途委托（fail-closed）'
      : lockMissing
        ? 'CrossEx 未取得本机同 UID 账户锁，状态未核实（fail-closed）'
        : hasBusy
          ? `CrossEx 持有 ${symsList.join('/')} 仓位、进行中任务或待核实操作（L205 隔离）`
          : null;
    return {
      configured: Boolean(uid),
      uid,
      blocked: isBlocked,
      lockMissing,
      busy: hasBusy,
      venues: [...activeVenues],
      symbol: symsList[0] ?? 'KORUUSDT',
      symbols: symsList,
      reason: reasonText,
    };
  }
  /** 纯只读返回最近一次匹配当前绑定指纹的 CrossEx 内存账户快照（供总览保证金复用，0 外网请求，遵守 L207）。 */
  function latestAccount(): { account: Account; bindingFingerprint: string; updatedAt: number } | null {
    const binding = book.state.binding;
    if (!binding || !latestAccountCache || latestAccountCache.bindingFingerprint !== binding.fingerprint) {
      latestAccountCache = null;
      return null;
    }
    let creds: ReturnType<typeof readCredentials>;
    try { creds = readCredentials(dir); } catch {
      latestAccountCache = null;
      return null;
    }
    if (!creds || fingerprint(creds) !== binding.fingerprint) {
      latestAccountCache = null;
      return null;
    }
    return latestAccountCache;
  }
  /** 仅限进程内受白名单管控的跨模块只读复用调用：每次实时复检磁盘凭据与绑定指纹（遵守 L207）。 */
  function readCredentialsForReuse(): { apiKey: string; apiSecret: string; uid: string; revision: string } | null {
    const binding = book.state.binding;
    if (!binding) return null;
    let creds: ReturnType<typeof readCredentials>;
    try { creds = readCredentials(dir); } catch {
      latestAccountCache = null;
      return null;
    }
    if (!creds || fingerprint(creds) !== binding.fingerprint) {
      latestAccountCache = null;
      return null;
    }
    return { apiKey: creds.key, apiSecret: creds.secret, uid: binding.uid, revision: binding.fingerprint };
  }
  let fundingBusy = false;
  async function fundingHistory(key: string, bindingVersion: string, days: number, before?: number) {
    await ready;
    const ledger = book.state, pair = currentPair(ledger), sequence = hooks.store.sequence;
    const start = now(), to = before ?? start, from = to - days * 86400000 + 1;
    const epoch = historyEpoch;
    if (!pair || !isTradingPair(pair) || key !== pairKey(pair) || !ledger.binding ||
        ![7, 30, 90].includes(days) || !Number.isSafeInteger(to) || to > start || from <= 0) {
      throw new ContractError(409, 'funding_scope_changed', '配对或查询范围已变化，请刷新');
    }
    function check() {
      assertActive();
      if (book.blocked || ledger.bindingVersion !== bindingVersion || epoch !== historyEpoch ||
          hooks.store.sequence !== sequence || unsettled(ledger) || ledger.job?.status === 'review' || now() - start > 17000) {
        throw new ContractError(409, 'funding_read_changed', '配对正在核对或账户已变化，请稍后刷新资金费');
      }
      connected();
    }
    check();
    if (fundingBusy) throw new ContractError(409, 'funding_busy', '正在核对配对资金费，请稍后再试');
    fundingBusy = true;
    try {
      const snapshot = hooks.latest();
      const account = snapshot?.uid === ledger.binding.uid && snapshot.at <= start && start - snapshot.at < 6000 ? snapshot : null;
      const result = await readFundingHistory({ api: client(), pair, ledger, scope: hooks.id, account,
        executions: readRecentExecutions().groups, from, to, observedAt: start, check }, 'display');
      check();
      return result;
    } catch (error) {
      if (error instanceof ReadFailure && error.auth) {
        if (book.state.bindingVersion === bindingVersion) clearHistoryCache();
        throw new ContractError(502, 'crossex_auth_failed', 'CrossEx 鉴权失败，请核对连接');
      }
      if (error instanceof ContractError) throw error;
      if (error instanceof ReadFailure && error.transient) {
        throw new ContractError(502, 'funding_history_unavailable', '交易所资金费账单暂时不可用，请稍后刷新账单');
      }
      if (error instanceof ReadFailure && error.reason === 'http') {
        throw new ContractError(502, 'funding_history_rejected', '交易所拒绝资金费查询，请核对查询区间与账户权限');
      }
      if (error instanceof AccountDataError || error instanceof ReadFailure) {
        throw new ContractError(502, 'funding_history_invalid', '资金费流水或历史持仓的账户、响应格式无法核对');
      }
      throw new ContractError(502, 'funding_history_failed', '资金费账单核对失败，请稍后刷新账单');
    } finally {
      fundingBusy = false;
    }
  }

  async function openingHistory(jobId: string, bindingVersion: string, page: number, refresh: boolean) {
    await ready;
    assertActive();
    const { binding, job } = book.state;
    if (!binding || !job || job.id !== jobId || book.state.bindingVersion !== bindingVersion ||
        book.state.inBatch || !canReadOpeningHistory(job)) throw conflict('开仓任务或账户已变化，请刷新');
    if (!Number.isInteger(page) || page < 1 || page > 200) throw conflict('成交页码无效');
    // Recheck the locked UID and on-disk fingerprint even when serving a finished scan.
    try { connected(); } catch (error) { openingCache = null; throw error; }
    if (!openingCache || openingCache.revision !== book.revision ||
        (!openingCache.flight && (refresh || now() - openingCache.lastAccess >= HISTORY_EVICT_MS))) {
      openingCache = {
        revision: book.revision, lastAccess: now(),
        scan: createOpeningScan(job, book.currentExecutions(OPENING_ORDER_LIMIT + 1)),
      };
    }
    const entry = openingCache;
    const current = () => {
      if (entry !== openingCache || entry.revision !== book.revision || stopping || context?.stopped()) return false;
      connected();
      return true;
    };
    try {
      if (!entry.flight) {
        entry.flight = entry.scan.advance(client(), current, now).finally(() => { entry.flight = undefined; });
      }
      await entry.flight;
      assertActive();
      if (!current()) throw conflict('开仓任务或账户已变化，请刷新');
      entry.lastAccess = now();
      return entry.scan.result(bindingVersion, page);
    } catch (error) {
      if (openingCache === entry) openingCache = null;
      if (error instanceof ReadFailure && error.auth) {
        if (book.state.bindingVersion === bindingVersion) clearHistoryCache();
        throw new ContractError(502, 'crossex_auth_failed', 'CrossEx 鉴权失败，请核对连接');
      }
      if (error instanceof ContractError) throw error;
      throw new ContractError(502, 'opening_history_failed', '本次开仓成交补查失败，请稍后重试');
    }
  }

  function historyTargetSymbols(): string[] {
    const syms = new Set<string>(venues.map(legacyKoruSymbol));
    for (const symbol of hooks.historySymbols()) syms.add(symbol);
    const activeP = currentActivePair();
    syms.add(activeP.legA.symbol);
    syms.add(activeP.legB.symbol);
    for (const sym of activeOwnedSymbols(book.state)) syms.add(sym);
    if (book.state.job?.plan) {
      const jp = resolvePair(book.state.job.plan);
      syms.add(jp.legA.symbol);
      syms.add(jp.legB.symbol);
    }
    if (book.state.rebalance?.pending) {
      syms.add(book.state.rebalance.pending.pair.legA.symbol);
      syms.add(book.state.rebalance.pending.pair.legB.symbol);
      syms.add(intentSymbol(book.state.rebalance.pending.intent));
    }
    return [...syms];
  }
  function readValidHistoryCache(binding: NonNullable<Ledger['binding']>, currentBindingVersion: string, symbolsKey: string): HistoryCache | null {
    if (!historyCache) return null;
    const at = now();
    if (historyCache.bindingVersion !== currentBindingVersion
      || historyCache.uid !== binding.uid
      || historyCache.bindingFingerprint !== binding.fingerprint) {
      clearHistoryCache();
      return null;
    }
    if (historyCache.symbolsKey !== symbolsKey || at - historyCache.lastAccessAt >= HISTORY_EVICT_MS) {
      clearAccountHistory();
      return null;
    }
    let creds: ReturnType<typeof readCredentials>;
    try { creds = readCredentials(dir); } catch {
      clearHistoryCache();
      throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
    }
    if (!creds || fingerprint(creds) !== binding.fingerprint) {
      clearHistoryCache();
      throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
    }
    return historyCache;
  }

  function sliceHistoryCache(
    cache: HistoryCache,
    view: HistoryView,
    venue: HistoryVenueFilter,
    page: number,
    pageSize: 20 | 50 | 100,
    resetFromStart: boolean,
  ): CrossExHistoryPage {
    const filteredTrades = venue === 'ALL' ? cache.mergedTrades : cache.mergedTrades.filter(t => t.venue === venue);
    const filteredPairs = venue === 'ALL'
      ? cache.analysis.pairs
      : cache.analysis.pairs.filter(p => p.gate.venue === venue || p.short.venue === venue || p.shortVenue === venue);
    const filteredUnmatched = venue === 'ALL'
      ? cache.analysis.unmatched
      : cache.analysis.unmatched.filter(u => u.venue === venue);
    const counts = {
      trades: filteredTrades.length,
      pairs: filteredPairs.length,
      unmatched: filteredUnmatched.length,
    };
    const totalItems = counts[view];
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const safePage = Math.min(Math.max(1, page), totalPages);
    const start = (safePage - 1) * pageSize;
    const end = start + pageSize;
    const streams = [
      ...[...cache.orderStreams.values()].map(s => toStreamStatus(s)),
      ...[...cache.tradeStreams.values()].map(s => toStreamStatus(s)),
    ];
    return {
      bindingVersion: cache.bindingVersion,
      loadedAt: cache.loadedAt,
      stale: now() - cache.loadedAt >= HISTORY_STALE_MS,
      resetFromStart,
      openOrdersIncluded: cache.openOrdersIncluded,
      view,
      venue,
      page: safePage,
      pageSize,
      totalItems,
      totalPages,
      counts,
      summary: cache.analysis.summary,
      streams,
      complete: streams.every(s => s.complete),
      canLoadMore: streams.some(s => s.hasMore),
      overlapDetected: streams.some(s => s.overlapDetected),
      trades: view === 'trades' ? filteredTrades.slice(start, end) : [],
      pairs: view === 'pairs' ? filteredPairs.slice(start, end) : [],
      unmatched: view === 'unmatched' ? filteredUnmatched.slice(start, end) : [],
    };
  }

  async function history(rawQuery: HistoryQuery = {}, _subject = ''): Promise<CrossExHistoryPage> {
    await ready;
    const view = rawQuery.view ?? 'trades';
    const venue = rawQuery.venue ?? 'ALL';
    const page = rawQuery.page ?? 1;
    const pageSize = rawQuery.pageSize ?? 50;
    const refresh = Boolean(rawQuery.refresh);
    const loadMore = Boolean(rawQuery.loadMore);
    if (!HISTORY_VIEWS.has(view)) throw new ContractError(400, 'invalid_param', 'view 仅支持 trades、pairs 或 unmatched');
    if (!HISTORY_VENUE_FILTERS.has(venue)) throw new ContractError(400, 'invalid_param', 'venue 参数无效');
    if (!Number.isInteger(page) || page < 1 || page > 10_000) throw new ContractError(400, 'invalid_param', 'page 须为 1 至 10000 的整数');
    if (!HISTORY_PAGE_SIZES.has(pageSize)) throw new ContractError(400, 'invalid_param', 'pageSize 仅支持 20、50 或 100');
    if (refresh && loadMore) throw new ContractError(400, 'invalid_param', 'refresh 与 loadMore 不能同时开启');
    const binding = book.state.binding;
    const currentBindingVersion = book.state.bindingVersion;
    if (rawQuery.bindingVersion !== undefined && rawQuery.bindingVersion !== currentBindingVersion) {
      throw conflict('账户连接已变化，请刷新后重试');
    }
    if (!binding) throw conflict('尚未连接专用 Gate CrossEx 账户');
    const targetSyms = historyTargetSymbols();
    const symbolsKey = [...targetSyms].sort().join(',');
    if (historyInflight && historyInflight.symbolsKey !== symbolsKey) clearAccountHistory();
    const historySourceChanged = (expectedEpoch: number) => stopping || Boolean(context?.stopped()) ||
      expectedEpoch !== historyEpoch || book.state.bindingVersion !== currentBindingVersion;
    const assertHistoryScope = (expectedEpoch: number) => {
      if (historySourceChanged(expectedEpoch) || historyTargetSymbols().sort().join(',') !== symbolsKey) {
        throw conflict('账户连接或服务状态已变化，请重试');
      }
    };
    const reqMode: 'initial' | 'refresh' | 'loadMore' = refresh ? 'refresh' : loadMore ? 'loadMore' : 'initial';
    // Wait out an in-flight batch of a different mode so refresh never reuses loadMore and loadMore never inherits refresh's 502.
    while (historyInflight && historyInflight.bindingVersion === currentBindingVersion && historyInflight.epoch === historyEpoch && historyInflight.mode !== reqMode) {
      const priorFlight = historyInflight;
      await priorFlight.promise.catch(() => {});
      assertHistoryScope(priorFlight.epoch);
    }
    const cached = readValidHistoryCache(binding, currentBindingVersion, symbolsKey);
    if (cached && !refresh && !loadMore) {
      cached.lastAccessAt = now();
      return sliceHistoryCache(cached, view, venue, page, pageSize, false);
    }
    const resetFromStart = loadMore && !cached;
    if (loadMore && cached) {
      const hasAnyMore = [...cached.orderStreams.values(), ...cached.tradeStreams.values()].some(s => s.hasMore);
      if (!hasAnyMore) {
        cached.lastAccessAt = now();
        return sliceHistoryCache(cached, view, venue, page, pageSize, false);
      }
    }
    const epoch = historyEpoch;
    let activeFlight = historyInflight;
    if (!activeFlight || activeFlight.bindingVersion !== currentBindingVersion || activeFlight.epoch !== epoch ||
        activeFlight.symbolsKey !== symbolsKey || activeFlight.mode !== reqMode) {
      const baseCache = refresh ? null : cached;
      const promise = (async (): Promise<HistoryCache> => {
        assertActive();
        const api = client();
        if (!api.historyPage) throw conflict('当前连接不支持分页查询历史记录');
        const orderStreams = new Map<string, HistoryStreamCache<Order>>();
        const tradeStreams = new Map<string, HistoryStreamCache<Trade>>();
        for (const sym of targetSyms) {
          const info = parseSymbolInfo(sym);
          if (!info) continue;
          orderStreams.set(
            sym,
            baseCache?.orderStreams.get(sym)
              ? cloneStream(baseCache.orderStreams.get(sym)!)
              : emptyStream<Order>(info.venue, sym, 'orders'),
          );
          tradeStreams.set(
            sym,
            baseCache?.tradeStreams.get(sym)
              ? cloneStream(baseCache.tradeStreams.get(sym)!)
              : emptyStream<Trade>(info.venue, sym, 'trades'),
          );
        }
        const countKindRows = (kind: HistoryKind) => {
          const map = kind === 'orders' ? orderStreams : tradeStreams;
          let sum = 0;
          for (const st of map.values()) sum += st.rows.size;
          return sum;
        };
        // Prioritize trades before orders so slow order endpoints cannot starve the primary trades view.
        const tasks: Array<HistoryStreamCache<Order> | HistoryStreamCache<Trade>> = [
          ...[...tradeStreams.values()],
          ...[...orderStreams.values()],
        ].filter(s => s.hasMore);
        const deadline = now() + HISTORY_BATCH_DEADLINE_MS;
        let abortAll = false;
        let authError: ReadFailure | null = null;
        let totalSuccessPages = 0;
        let firstNonAuthError: string | null = null;
        const staleRun = () => abortAll || historySourceChanged(epoch);
        let cursor = 0;
        const runStream = async (stream: HistoryStreamCache<Order> | HistoryStreamCache<Trade>) => {
          for (let step = 0; step < HISTORY_BATCH_PAGES; step++) {
            if (staleRun()) return;
            if (countKindRows(stream.kind) >= HISTORY_MAX_ROWS_PER_KIND) {
              stream.complete = false;
              stream.hasMore = false;
              stream.truncatedReason = 'memory-cap';
              return;
            }
            if (stream.loadedPages >= HISTORY_MAX_PAGES_PER_STREAM) {
              stream.complete = false;
              stream.hasMore = false;
              stream.truncatedReason = 'page-limit';
              return;
            }
            if (now() >= deadline) {
              stream.complete = false;
              stream.hasMore = true;
              stream.truncatedReason = 'time-budget';
              return;
            }
            const pageNum = stream.nextPage;
            let reply;
            const pages = book.historyPages;
            let finish!: () => void;
            const wait = new Promise<void>(resolve => { finish = resolve; });
            pages.pending.add(wait);
            let captured = false;
            try {
              reply = await api.historyPage!(stream.kind, stream.venue, pageNum, stream.symbol, raw => {
                if (book.state.bindingVersion !== currentBindingVersion || book.state.binding?.uid !== binding.uid) return;
                reads.routerVeto(raw, stream.kind === 'trades', true);
                captured = true;
              });
            } catch (error) {
              if (staleRun()) return;
              if (error instanceof ReadFailure && error.auth) {
                authError = error;
                abortAll = true;
                return;
              }
              const msg = reason(error);
              if (!firstNonAuthError) firstNonAuthError = msg;
              stream.complete = false;
              stream.hasMore = true;
              stream.truncatedReason = 'error';
              stream.error = msg;
              return;
            } finally {
              // 分页早于第二轮核仓结束也不能漏掉失败，页面自身仍按原有规则展示已取回的部分。
              if (!reply || !captured) pages.failures++;
              pages.pending.delete(wait);
              finish();
            }
            if (staleRun()) return;
            totalSuccessPages++;
            stream.error = null;
            const { rawCount, foreignVenueCount, nonKoruCount, headers } = reply;
            const rowsMap = stream.rows as Map<string, Order | Trade>;
            const insertUpToCap = (items: readonly (Order | Trade)[]) => {
              let hitCap = false;
              for (const item of items) {
                const key = historyRowKey(item);
                if (rowsMap.has(key)) continue;
                if (countKindRows(stream.kind) >= HISTORY_MAX_ROWS_PER_KIND) {
                  hitCap = true;
                  break;
                }
                rowsMap.set(key, item);
              }
              return hitCap;
            };
            // L093: strict stop/completeness order for page >= 1.
            if (foreignVenueCount > 0 || nonKoruCount > 0) {
              insertUpToCap(reply.rows);
              stream.loadedPages = Math.max(stream.loadedPages, pageNum);
              stream.nextPage = pageNum + 1;
              stream.complete = false;
              stream.hasMore = false;
              stream.truncatedReason = 'filter-mismatch';
              return;
            }
            const expectedOffset = (pageNum - 1) * HISTORY_PAGE_SIZE;
            const badOffset = headers.offset !== null && headers.offset !== expectedOffset;
            const badLimit = headers.limit !== null && (headers.limit < rawCount || (rawCount < HISTORY_PAGE_SIZE && headers.limit <= rawCount));
            const totalTooSmall = headers.total !== null && headers.total < expectedOffset + rawCount;
            if (headers.headerInvalid || headers.hasContentRange || badOffset || badLimit || totalTooSmall) {
              insertUpToCap(reply.rows);
              stream.loadedPages = Math.max(stream.loadedPages, pageNum);
              stream.nextPage = pageNum + 1;
              stream.complete = false;
              stream.hasMore = false;
              stream.truncatedReason = 'pagination-mismatch';
              return;
            }
            if (headers.total !== null) stream.reportedTotal = headers.total;
            if (rawCount === 0) {
              stream.loadedPages = Math.max(stream.loadedPages, pageNum);
              stream.nextPage = pageNum + 1;
              if (headers.total === null || headers.total <= expectedOffset) {
                stream.complete = true;
                stream.hasMore = false;
                stream.truncatedReason = null;
              } else {
                stream.complete = false;
                stream.hasMore = false;
                stream.truncatedReason = 'pagination-mismatch';
              }
              return;
            }
            const newItems: (Order | Trade)[] = [];
            let overlapped = 0;
            for (const item of reply.rows) {
              if (rowsMap.has(historyRowKey(item))) overlapped++;
              else newItems.push(item);
            }
            if (newItems.length === 0) {
              stream.overlapDetected = true;
              stream.loadedPages = Math.max(stream.loadedPages, pageNum);
              stream.nextPage = pageNum + 1;
              stream.complete = false;
              stream.hasMore = false;
              stream.truncatedReason = 'no-progress';
              return;
            }
            if (overlapped > 0) stream.overlapDetected = true;
            if (countKindRows(stream.kind) + newItems.length > HISTORY_MAX_ROWS_PER_KIND) {
              stream.complete = false;
              stream.hasMore = false;
              stream.truncatedReason = 'memory-cap';
              return;
            }
            for (const item of newItems) {
              rowsMap.set(historyRowKey(item), item);
            }
            stream.loadedPages = Math.max(stream.loadedPages, pageNum);
            stream.nextPage = pageNum + 1;
            if (rawCount < HISTORY_PAGE_SIZE) {
              if (headers.total === null || headers.total <= expectedOffset + rawCount) {
                stream.complete = true;
                stream.hasMore = false;
                stream.truncatedReason = null;
              } else {
                stream.complete = false;
                stream.hasMore = false;
                stream.truncatedReason = 'pagination-mismatch';
              }
              return;
            }
            if (stream.loadedPages >= HISTORY_MAX_PAGES_PER_STREAM) {
              stream.complete = false;
              stream.hasMore = false;
              stream.truncatedReason = 'page-limit';
              return;
            }
            if (now() >= deadline) {
              stream.complete = false;
              stream.hasMore = true;
              stream.truncatedReason = 'time-budget';
              return;
            }
            if (step === HISTORY_BATCH_PAGES - 1) {
              stream.complete = false;
              stream.hasMore = true;
              stream.truncatedReason = 'page-limit';
              return;
            }
          }
        };
        const worker = async () => {
          while (!abortAll && !staleRun()) {
            const idx = cursor++;
            if (idx >= tasks.length) return;
            await runStream(tasks[idx]);
          }
        };
        await Promise.all(Array.from({ length: Math.min(HISTORY_MAX_CONCURRENCY, tasks.length) }, worker));
        // 鉴权依据是当前绑定和代次。合约集合变更不能让鉴权失败的缓存重新生效。
        if (authError && !historySourceChanged(epoch)) {
          clearHistoryCache();
          throw new ContractError(502, 'crossex_auth_failed', (authError as ReadFailure).message);
        }
        assertHistoryScope(epoch);
        let creds: ReturnType<typeof readCredentials>;
        try { creds = readCredentials(dir); } catch {
          clearHistoryCache();
          throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
        }
        if (!creds || fingerprint(creds) !== binding.fingerprint) {
          clearHistoryCache();
          throw conflict('请重新核对 CrossEx 专用凭据，连接已失效');
        }
        if (refresh && totalSuccessPages === 0 && cached) {
          throw new ContractError(502, 'history_refresh_failed', firstNonAuthError ?? 'CrossEx 历史记录刷新失败，已保留旧快照');
        }
        if (loadMore && baseCache && totalSuccessPages === 0 && tasks.length > 0 && (firstNonAuthError !== null || tasks.every(s => s.hasMore))) {
          throw new ContractError(502, 'history_load_more_failed', firstNonAuthError ?? 'CrossEx 继续加载失败，已保留原记录');
        }
        if (!baseCache && totalSuccessPages === 0 && tasks.length > 0) {
          throw new ContractError(502, 'history_load_failed', firstNonAuthError ?? 'CrossEx 历史记录读取失败，请稍后重试');
        }
        const dedupMerge = <T extends Order | Trade>(streamsMap: Map<string, HistoryStreamCache<T>>): T[] => {
          const seen = new Map<string, T>();
          for (const st of streamsMap.values()) {
            for (const item of st.rows.values()) {
              const k = historyRowKey(item);
              if (!seen.has(k)) seen.set(k, item);
            }
          }
          return [...seen.values()].sort(compareDesc);
        };
        const mergedOrders = dedupMerge(orderStreams);
        const mergedTrades = dedupMerge(tradeStreams);
        const ordersTruncated = [...orderStreams.values()].some(st => !st.complete);
        const tradesTruncated = [...tradeStreams.values()].some(st => !st.complete);
        const truncatedTailByVenue: Partial<Record<Venue, number>> = {};
        const truncatedTailBySymbol: Record<string, number> = {};
        for (const [sym, st] of tradeStreams) {
          if (!st.complete && st.rows.size > 0) {
            let streamMinAt = Infinity;
            for (const trade of st.rows.values()) {
              if (trade.at < streamMinAt) streamMinAt = trade.at;
            }
            if (Number.isFinite(streamMinAt)) {
              truncatedTailBySymbol[sym] = streamMinAt;
              const prev = truncatedTailByVenue[st.venue];
              truncatedTailByVenue[st.venue] = prev === undefined ? streamMinAt : Math.max(prev, streamMinAt);
            }
          }
        }
        const live = hooks.latest();
        const acct = live && live.uid === binding.uid ? { account: live, updatedAt: live.at } : latestAccount();
        const checkedAt = now();
        // Only cold start and refresh advance loadedAt; loadMore preserves the original snapshot timestamp (L049).
        const loadedAt = baseCache ? baseCache.loadedAt : checkedAt;
        const openOrdersIncluded = Boolean(acct && acct.updatedAt <= checkedAt && checkedAt - acct.updatedAt < ACCOUNT_OPEN_ORDERS_MAX_AGE_MS);
        const openOrders = openOrdersIncluded && acct ? acct.account.openOrders : [];
        const analysis = analyzeCrossExHistory(mergedOrders, mergedTrades, {
          repairBatches: blocked() ? undefined : repairs(readRecentExecutions().groups, mergedOrders),
          ordersTruncated,
          tradesTruncated,
          truncatedTailByVenue,
          truncatedTailBySymbol,
          openOrders,
          makerJob: [...hooks.store.rows.values()].some(r => isMakerMode(r.state.job?.plan.mode)),
        });
        const nextCache: HistoryCache = {
          bindingVersion: currentBindingVersion,
          uid: binding.uid,
          bindingFingerprint: binding.fingerprint,
          symbolsKey,
          loadedAt,
          lastAccessAt: checkedAt,
          orderStreams,
          tradeStreams,
          mergedOrders,
          mergedTrades,
          openOrdersIncluded,
          analysis,
        };
        assertHistoryScope(epoch);
        historyCache = nextCache;
        return nextCache;
      })().finally(() => {
        if (historyInflight?.promise === promise) historyInflight = null;
      });
      activeFlight = { bindingVersion: currentBindingVersion, epoch, symbolsKey, mode: reqMode, promise };
      historyInflight = activeFlight;
    }
    await activeFlight.promise;
    assertHistoryScope(epoch);
    const activeCache = readValidHistoryCache(binding, currentBindingVersion, symbolsKey);
    if (!activeCache) throw conflict('账户连接或服务状态已变化，请重试');
    if (activeCache === historyCache) activeCache.lastAccessAt = now();
    return sliceHistoryCache(activeCache, view, venue, resetFromStart ? 1 : page, pageSize, resetFromStart);
  }

  function preemptInFlight() {
    killFence += 1;
    previews.clear();
    rebalanceReads.clear();
    rebalancePreviews.clear();
    balancePreviews.clear();
    idleGrant = undefined;
    const cur = book.state;
    const hadAdlArm = Boolean(cur.adl?.arm);
    const hadActiveJob = Boolean(cur.job && (cur.job.status === 'running' || cur.job.status === 'paused'));
    const hadRebalance = Boolean(cur.rebalance?.config.enabled || cur.rebalance?.authorization);
    if (hadAdlArm) orderStream.close();
    if (hadAdlArm || hadActiveJob || cur.job?.autoResume || hadRebalance) {
      try {
        book.update(s => {
          if (s.adl?.arm) disarmAdl(s, '急停已生效，请人工核查 ADL');
          if (s.rebalance) {
            if (s.rebalance.config.enabled) s.rebalance.config.enabled = false;
            delete s.rebalance.authorization;
          }
          if (s.job) {
            delete s.job.autoResume;
            if (s.job.status === 'running' || s.job.status === 'paused') {
              s.job.stopRequested = true;
              delete s.job.openRetry;
              if (!working && !s.inBatch && !s.job.pending && !s.job.ioc) {
                transition(s, s.job.pendingHedge ? 'review' : 'stopped',
                  s.job.pendingHedge ? '急停已生效，已停止自动补对冲，仍有残腿待核对' : '急停已生效，已停止执行计划', now());
              }
            }
          }
        });
      } catch {
        halted = true;
        if (hadAdlArm) book.holdAdlRestart();
        if (hadActiveJob || cur.job?.autoResume || hadRebalance) {
          stopPending = true;
          book.holdPortfolioStop();
        }
      }
    }
    runtime.stopMaker?.();
    wake();
    return {
      preempted: Boolean(commanding || working || hadActiveJob),
      commanding: Boolean(commanding),
      working,
    };
  }

  return {
    book, ready, wake, acquireRecoveryLock, dispatchBlocked: blocked, dispatchFence: () => killFence,
    forceStop() {
      stopPending = halted = true;
      book.holdPortfolioStop();
      try {
        book.update(s => applyPortfolioStop(s, now(), hooks.id === 'primary'));
        book.clearPortfolioStop();
        stopPending = halted = false;
      } catch { /* 未落盘证据恢复时再原子停用，重启由停止标记接管。 */ }
      wake();
    },
    riskBinding: () => book.state.binding ? book.state.bindingVersion : null,
    async marginSnapshot(version: string) {
      await ready;
      assertActive();
      const binding = book.state.binding;
      if (!binding || book.state.bindingVersion !== version) return null;
      const api = clientFactory(connected(), undefined, undefined, binding.uid);
      if ((api.readBackoff?.() ?? 0) > 0) return null;
      const snapshot = await api.marginSnapshot?.();
      assertActive();
      if (!snapshot || book.state.bindingVersion !== version || book.state.binding?.uid !== binding.uid) return null;
      connected();
      return snapshot;
    },
    handoffAccount: async () => {
      await ready;
      assertActive();
      const key = connected();
      return clientFactory(key, undefined, undefined, book.state.binding!.uid, undefined, () => ['*']).account();
    },
    interruptQuota() {
      if (book.state.job?.status === 'running' && book.state.job.plan.action === 'open') {
        runtime.stopMaker?.();
        try { book.update(s => {
          delete s.job!.autoResume;
          transition(s, 'paused', '配额续期失败，已暂停开仓，仍须核清在途委托', now());
        }); } catch { halted = true; }
        wake();
      }
    },
    hasPreview: () => [previews, balancePreviews, rebalancePreviews].some(cache =>
      [...cache.values()].some(item => item.revision === book.revision && item.view.expiresAt > now())),
    interruptOpen() {
      // 暂停只撤销开仓确认与首腿，不触碰平仓、已成量对冲和 ADL 的急停代际。
      openPauseFence++;
      for (const [id, p] of previews) if (p.view.plan.action === 'open' || canRestoreClose(p.view.plan)) previews.delete(id);
      if (book.state.job?.plan.action === 'open') {
        runtime.stopMaker?.();
        wake();
      }
    },
    lockReady: (uid: string) => held?.uid === uid,
    previewFor: (id: string) => previews.get(id)?.view ?? balancePreviews.get(id)?.view ?? rebalancePreviews.get(id)?.view,
    currentCommand: () => commanding,
    state, history, openingHistory, fundingHistory, readonlyState, readonlyLocalHistory, localHistoryInput, latestAccount, readCredentialsForReuse, l205Claims,
    performanceOrders() {
      const account = latestAccount()?.account;
      return { ...book.performanceOrders(), account: account?.uid === book.state.binding?.uid ? account : undefined };
    },
    catalog: (q: CatalogQuery, signal?: AbortSignal) => catalogSvc.search(q, signal),
    peekCatalog: () => catalogSvc.peek(),
    async dividendFx() {
      const binding = book.state.binding;
      if (!binding || stopping || blocked()) return null;
      const cached = latestAccount()?.account;
      let acc = cached;
      if (!acc || now() - acc.at >= 3000) {
        if (working || commanding || active(book.state)) return null;
        const read = reads.begin();
        try {
          acc = await client().account(read?.watch);
          if (acc.uid === binding.uid) rememberEvidence(read?.watch, acc.openOrders);
        } finally {
          read?.watch.openOrdersDone?.();
          read?.historyDone();
          read?.finish();
        }
      }
      if (book.state.binding?.fingerprint !== binding.fingerprint || acc.uid !== binding.uid || !acc.assetPrices ||
        acc.at > now() || now() - acc.at >= 6000) return null;
      return { at: acc.at, assetPrices: acc.assetPrices, binding: book.state.bindingVersion };
    },
    dividendQuote: (leg: PairConfig['legA']) => market.readQuoteBySymbol?.(leg.symbol, leg.side, { dividend: true }),
    previewDividend: preview,
    preview: (raw: unknown, subject: string) => preview(raw, subject),
    balancePreview, rebalancePreview, command, status, seal, tick, preemptInFlight, pollAdl,
    busy: () => blocked() || working || commanding || active(book.state) || book.state.leverage || !isFlat(book.state.owned, book.state.ownedBySymbol)
      ? ['CrossEx 有计划、未核实操作或持仓'] : [],
    async run(ctx: RunContext) {
      context = ctx;
      await ready;
      let monitorTimer: ReturnType<typeof setTimeout> | undefined;
      let monitorActive = true;
      let polling = false;
      let wakePending = false;
      const adlPollDelays = () => {
        const st = orderStream.status();
        const inc = book.state.adl?.incident;
        const hot = st === 'fallback'
          || (Boolean(book.state.adl?.arm) && (inc?.status === 'checking' || inc?.status === 'pending'))
          || adl.hasHighestRank();
        const base = hot ? 500 : st === 'connecting' ? 1000 : 3000;
        let backoff = 0;
        if (book.state.binding && held?.uid === book.state.binding.uid) {
          try { backoff = client().readBackoff?.() ?? 0; } catch { /* ignore */ }
        }
        return { base, backoff };
      };
      const runMonitorCycle = () => {
        if (!monitorActive || ctx.stopped() || stopping || polling) return;
        polling = true;
        wakePending = false;
        const cycleStart = now();
        void pollAdl()
          .catch(() => { halted = true; wake(); })
          .finally(() => {
            polling = false;
            const elapsed = Math.max(0, now() - cycleStart);
            const { base, backoff } = adlPollDelays();
            const delay = wakePending ? backoff : Math.max(100, Math.max(base - elapsed, backoff));
            wakePending = false;
            scheduleMonitor(delay);
          });
      };
      const scheduleMonitor = (delayOverride?: number) => {
        if (!monitorActive || ctx.stopped() || stopping) return;
        if (monitorTimer) { clearTimeout(monitorTimer); monitorTimer = undefined; }
        const fallbackWait = () => {
          const { base, backoff } = adlPollDelays();
          return Math.max(base, backoff);
        };
        const wait = delayOverride !== undefined ? Math.max(0, delayOverride) : fallbackWait();
        monitorTimer = setTimeout(() => {
          monitorTimer = undefined;
          runMonitorCycle();
        }, wait);
        monitorTimer.unref?.();
      };
      wakeAdlMonitor = () => {
        if (polling) { wakePending = true; return; }
        let backoff = 0;
        if (book.state.binding && held?.uid === book.state.binding.uid) {
          try { backoff = client().readBackoff?.() ?? 0; } catch { /* ignore */ }
        }
        scheduleMonitor(backoff);
      };
      runMonitorCycle();
      try {
        while (!ctx.stopped() && !stopping) {
          await tick();
          if (ctx.stopped() || stopping) break;
          const delay = nextDelay();
          if (delay > 0) {
            try {
              await Promise.race([
                ctx.pause(delay),
                new Promise<void>(resolve => { wakeup = resolve; }),
              ]);
            } finally {
              wakeup = undefined;
            }
          }
        }
      } finally {
        monitorActive = false;
        wakeAdlMonitor = undefined;
        if (monitorTimer) { clearTimeout(monitorTimer); monitorTimer = undefined; }
        orderStream.close();
        await adl.drain();
      }
      // HTTP reconciliation may own the pending order when SIGTERM wakes the scheduler.
      // Keep the writer alive for that command inside the executor's 20 s drain budget.
      if (needsRecovery() && commanding) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await new Promise<void>(resolve => {
            commandDone = resolve;
            timer = setTimeout(resolve, 15_000);
          });
        } finally { commandDone = undefined; clearTimeout(timer); }
      }
      const drainRuntime: Runtime = pause ? runtime : { ...runtime, pause: realPause };
      if (needsLegacyRecovery() && !commanding && !working) {
        try { await acquireRecoveryLock(true); await recoverMaker(drainRuntime); } catch { /* Original IDs survive into the next lease. */ }
      } else if (hasGenericPendingForDrain() && !commanding && !working) {
        try { await acquireRecoveryLock(true); await reconcileGenericPending(drainRuntime); } catch { /* Original IDs survive into the next lease. */ }
      } else if (needsRebalanceRecovery() && !commanding && !working) {
        try {
          await acquireRecoveryLock(true);
          const keepArm = Boolean(book.state.rebalance?.pending?.adlOrderId && book.state.adl?.arm && !book.state.rebalance?.pending?.conflict);
          await resolvePendingRebalance(drainRuntime, keepArm ? { keepArmForAdl: true, onSettled: adl.recordSettled } : undefined);
        } catch { /* Original IDs survive into the next lease. */ }
      }
    },
    beginStop() { stopping = true; killFence += 1; clearHistoryCache(); runtime.stopMaker?.(); retireIdleLink(); wake(); },
    close() { stopping = true; wakeAdlMonitor = undefined; orderStream.close(); clearHistoryCache(); wake(); release(); book.close(); },
  };
}
export type Engine = ReturnType<typeof openEngine>;
export type CrossExService = ReturnType<typeof openCrossEx>;
