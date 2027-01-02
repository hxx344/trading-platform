import { createPortfolio, type EngineHooks } from './portfolio.ts';
import { executePairLeverage } from './pair-leverage-command.ts';
import { otherLegResult } from './pair-leverage.ts';
import { applyPortfolioStop } from './portfolio-ledger.ts';
import { portfolioErrors } from './portfolio-policy.ts';
import { conflictAccount } from './portfolio-handoff.ts';
import { applyAdlRestart, armAdl, createAdlMonitor, disarmAdl, idleAdlCandidate, IdleAdlHistoryError, verifyIdleAdl } from './adl.ts';
import { adlStream } from './adl-stream.ts';
import { autoResumeAt, autoResumeJob, checkLateClosePush, checkLateMakerClosePush, runAutoResume } from './auto-resume.ts';
import { canCheckMakerConflict, fullMakerConflict } from './auto-conflict.ts';
import { needsRejectCheck, rejectPause, REJECT_REVIEW } from './entry-rejects.ts';
import { exactSecretKeys } from '../contracts.ts';
import type { RunContext } from '../executor-module.ts';
import { holdAccountLocks } from '../live/setup.ts';
import { validTradeRequestId } from '../trade-request.ts';
import { createClient, makerBase } from './client.ts';
import { createCatalog, type CatalogQuery } from './catalog.ts';
import { readCredentials, validateCredentials } from './credentials.ts';
import {
  executeBatch, executeHedgeTick, markRestart, reconcile, transition,
  verifyHandoff, verifyHandoffConflict, verifyMissing, verifyLeverage, verifyReconcile,
  verifyResolveConflict, type Runtime,
} from './execution.ts';
import { accountWithKoruVeto, capturePush, checkLateRouterEvidence, disputedFirstMessage, privateReads, rememberEvidence, watchEvidence } from './evidence.ts';
import { reconcileGenericPending } from './generic-exec.ts';
import { disputedClose } from './batch-rules.ts';
import { verifyPepeStop } from './pepe-review.ts';
import { applyGenericTerminal } from './batch-terminal.ts';
import { StopTrace } from './stop-trace.ts';
import { hasAsterLeg } from './aster-rules.ts';
import { active, D, isFlat, matched, requireCurrent, requireLeverageReady, requirePlan } from './guards.ts';
import { executionReason } from './open-retry.ts';
import { requireExitOwnership } from './conditional-exit.ts';
import { positionEpoch, positionSeen, positionSegment, positionStateEpoch } from './portfolio-risk.ts';
import { conflict, digest, markDisputedHedge, openLedger, recordReviewStop, type Command, type Ledger } from './ledger.ts';
import { createMarket, executionRead, type Market, type MarketFeed } from './market.ts';
import {
  accountLevFor, continuousRepriceScope, closeOrderSide, collectRequiredSymbols, defaultPair, intentSymbol,
  isLegacyExecution, closeRestoreGrant, isLegacyVenue, legacyKoruPair, legacyKoruSymbol, openOrderSide, ownedSymbolMap,
  resolveMakerLeg, resolvePair, splitKoruOpen, resolveRoleSpecs,
} from './pair.ts';
import { observeClosePositions, resolvePendingRebalance, verifyHandoffRebalanceConflict, verifyMissingRebalance } from './rebalance.ts';
import { matchesMaker, recoverMaker } from './rpi.ts';
import { connectMaker, MAX_MAKER_RECONNECTS, recheckMakerGroup } from './maker-state.ts';
import { canReconnect, privateFailureMessage } from './private-stream.ts';
import {
  isGenericChildOrder, isGenericFirstText, isMakerMode, isMakerTif, makerBatch, MAKER_MODES, usesKoruOpenRecovery,
  type Account, type Intent, type Job, type PairConfig, type ReadBatch, type Receipt, type ShortVenue, type State, type Venue,
} from './types.ts';
import { fingerprint, sessionScope, normL205Sym } from './service-access.ts';
import { createServiceHistory } from './service-history.ts';
import { createServiceViews } from './service-views.ts';
import { createBatchSchedule } from './service-scheduler.ts';
import { prepareAutoRebalance } from './service-auto-rebalance.ts';
import {
  isOperation, normalizeCommand, checkInFlight, executionConfirmation, commandJournal, type Operation,
  validateCommandMarkets,
} from './service-command.ts';
import { prepareLeverage } from './service-leverage.ts';
import { createBindingCommands, prepareRotation } from './service-setup.ts';
import { prepareBalance } from './service-balance.ts';
import { automationRules, prepareRebalanceConfig, prepareAdl, prepareManualRebalance } from './service-rebalance.ts';
import { prepareStart, resumePolicy } from './service-start.ts';
import { revokeJobResume } from './koru-basis.ts';
import { editPausedPlan, pauseRecovery, prepareJobTransition, resumeHedge, closeReviewGuard } from './service-control.ts';
import { createServicePreviews } from './service-previews.ts';

export { sessionScope } from './service-access.ts';

export type { Operation } from './service-command.ts';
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
  readonly stopReview?: ReturnType<typeof import('./pepe-review.ts').stopReviewSnapshot>;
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

function openEngine({ dividendDesk, dir, assertWriter, now = Date.now, market = createMarket(), clientFactory = createClient, holdLocks = holdAccountLocks, pause, checkL205, notifyOnce, log, autoResume = true }: ServiceOptions, hooks: EngineHooks) {
  const allowAutoResume = resumePolicy(autoResume);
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
  let nextCheck = 0;

  let idleGrant = idleAdlCandidate(book.state, autoResume);
  try {
    if (book.state.adl?.arm) book.update(s => {
      applyAdlRestart(s, now(), autoResume);
      if (idleGrant) s.adl!.restartNote = '重启后未恢复自动只减，请核对账户、委托、ADL 历史和双腿持仓';
    });
    markRestart(book, now(), autoResume && (!fullMakerConflict(book.state) || canCheckMakerConflict(book.state)));
  } catch (error) { book.close(); throw error; }
  automaticCheck = Boolean(book.state.inBatch && book.state.job?.status === 'review' && !book.state.job.autoResume &&
    !(book.state.job.plan.mode === 'maker' && disputedClose(book.state)?.intent.orderType === 'MARKET') &&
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
  function client(guard?: () => void, extraSymbols?: readonly string[], viewPair?: PairConfig) {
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
    }, book.state.binding!.uid, undefined, tracked), book, viewPair);
  }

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
    positionEpoch: symbol => positionEpoch(hooks.store, symbol),
    positionSeen: symbol => positionSeen(hooks.store, symbol),
    positionStateEpoch: symbol => positionStateEpoch(hooks.store, symbol),
    positionSegment: symbol => positionSegment(hooks.store, symbol),
    latestAccount: hooks.latest,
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

  const serviceReads = { book, dir, ready, now, client, connected, blocked, currentActivePair, reads };
  const { state, readonlyState, readonlyLocalHistory, localHistoryInput, latestAccount,
    readCredentialsForReuse, l205Claims, clearAccount } = createServiceViews({
    ...serviceReads, hooks, market, clientFactory, dividendPosition,
    adlView: (account, quotes) => adl.view(account, orderStream.status(), quotes, Boolean(idleGrant)),
    get stopping() { return stopping; },
    get working() { return working; },
    get commanding() { return Boolean(commanding); },
    get held() { return held; },
  });
  const { history, fundingHistory, openingHistory, clearHistoryCache } = createServiceHistory({
    ...serviceReads, hooks, assertActive, latestAccount, stopped: () => stopping || Boolean(context?.stopped()),
  });

  const { preview, balancePreview, rebalancePreview, previews, balancePreviews, rebalancePreviews,
    clearPreviews, clearOpenPreviews, hasPreview, previewFor } = createServicePreviews({
    ready, runtime, hooks, client, guardL205Open, currentActivePair, dividendPosition, checkDividend, blocked,
    get busy() { return Boolean(commanding || working); },
    get killFence() { return killFence; },
    get openPauseFence() { return openPauseFence; },
  });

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
    if (typeof operation !== 'string' || !isOperation(operation) || !validTradeRequestId(requestId)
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

  const { bind, unbind } = createBindingCommands({ book, now, dir, acquire, release, assertActive, clearHistoryCache, clearAccount });

  // 重放和同号在途不占用命令位。只有本次新认领的命令进入受理、拒绝和释放流程。
  function claimCommand(
    operation: Operation, raw: unknown, subject: string, portfolioRefusal: string | undefined,
    { entryFence, entryOpenPause, conflictVersion }: { entryFence: number; entryOpenPause: number; conflictVersion: number },
  ) {
    const { body, action, maxPair, cmd } = normalizeCommand(operation, raw, subject);
    checkInFlight(commanding, cmd);
    const prior = book.replay(cmd);
    if (prior) return { prior };
    const confirmation = executionConfirmation(body);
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
    const journal = commandJournal(runtime, cmd, () => {
      assertActive();
      assertNotPreempted();
      if (action === 'handoff-conflict' && (body.version !== undefined || hooks.store.rows.size > 1) &&
          conflictVersion !== hooks.store.sequence) {
        throw conflict('账户或任务状态已变化，请刷新后重新确认');
      }
    }, wake);
    function authorize() {
      const s = book.state;
      const { protectedNav, nextConfig, authorizesAutomation } = automationRules(operation, body, s, adlConfig, dividendPosition);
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
        validateCommandMarkets(runtime, pair, markets, adlConfig);
      };
      return { s, protectedNav, nextConfig, authorizesAutomation, isRiskWrite, confirmAsterRules };
    }
    return { prior: undefined, body, maxPair, cmd, confirmation, adlConfig, assertNotPreempted, journal, authorize };
  }

  // 保留每种操作原有的等待点，尤其同步拒绝和同步受理不能等到下一微任务才释放命令位。
  async function command(operation: Operation, raw: unknown, subject: string, portfolioRefusal?: string): Promise<Receipt> {
    const entryFence = killFence;
    const entryOpenPause = openPauseFence;
    const conflictVersion = hooks.store.sequence;
    await ready;
    const claim = claimCommand(operation, raw, subject, portfolioRefusal, { entryFence, entryOpenPause, conflictVersion });
    if (claim.prior) return claim.prior;
    const { body, maxPair, cmd, confirmation, adlConfig, assertNotPreempted, journal } = claim;
    const { accept } = journal;
    let stopTrace: StopTrace | undefined;
    try {
      const { s, protectedNav, nextConfig, authorizesAutomation, isRiskWrite, confirmAsterRules } = claim.authorize();
      if (adlConfig) {
        const grant = prepareAdl(runtime, s, adlConfig, body, () => adl.view()?.checkedAt, () => Boolean(working || idleGrant));
        if (!grant) {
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
        const { pair, aster, requireMonitoring, positionVersion, restoreIdle } = grant;
        const quotes = aster ? await market.readPair?.(pair, true) : undefined;
        const snapshot = await client().adlAccount!();
        const checkedAt = requireMonitoring();
        if (aster) {
          confirmAsterRules(pair, body.revision, quotes);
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
          const beforeRevision = book.revision;
          await acquireRecoveryLock();
          try {
            const msg = await resolvePendingRebalance(runtime, { onSettled: adl.recordSettled });
            return journal.recordRebalance(msg);
          } catch (error) {
            if (!book.blocked && !book.state.rebalance?.pending && book.revision > beforeRevision) {
              return journal.recordRebalance(executionReason(error, '调仓委托已入账，实仓待复核'));
            }
            throw error;
          }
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
        const requireCloseReview = closeReviewGuard(book, s, body, jobId);
        const control = {
          book, now, job, s, body, confirmation, assertNotPreempted, guardL205Open, accept,
          get working() { return working; },
        };
        if (action === 'edit-plan') {
          const edit = editPausedPlan(control, { market, client, connected });
          const [quotes, account] = await edit.read();
          return edit.save(quotes, account);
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
            revokeJobResume(draft);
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
          const resume = resumeHedge(control, allowAutoResume, schedule.resetHedge);
          const receipt = resume(await accountWithKoruVeto(book, client()));
          automaticCheck = false;
          return receipt;
        }
        if (action === 'pause' && job.autoResume && ['paused', 'review'].includes(job.status)) {
          return pauseRecovery(control);
        }
        if (action === 'stop' && body.bindingVersion !== undefined) {
          const checkScope = () => {
            connected();
            hooks.validate(operation, body, false);
            if (working || blocked() || killFence !== entryFence || hooks.store.sequence !== conflictVersion ||
                hooks.routerPeers().some(peer => peer.blocked || peer.state.job?.pending || peer.state.job?.ioc ||
                  peer.state.rebalance?.pending || peer.state.leverage)) {
              throw conflict('账户或任务状态已变化，请刷新后重新确认');
            }
          };
          await acquireRecoveryLock();
          const message = (job.pending ? '已补记原只减对冲，' : '') + '两腿原单、逐笔成交与实仓已复核，任务已停止，保留归属持仓和原争议记录。本组 ADL 自动只减和自动调仓已关闭，请自行管理剩余仓位';
          stopTrace = new StopTrace();
          const receipt = await verifyPepeStop(runtime, body, checkScope, (orders, verified, execution, segment) => accept({ message, jobId: job.id }, (draft, at) => {
            recordReviewStop(draft, at, orders, verified, segment);
            if (execution) {
              markDisputedHedge(draft, execution);
              applyGenericTerminal(draft, execution, at);
            }
            disarmAdl(draft, '任务已停止，请人工核查 ADL');
            if (draft.rebalance) {
              draft.rebalance.config.enabled = false;
              delete draft.rebalance.authorization;
            }
            draft.inBatch = false;
            delete draft.job!.genericRepair;
            draft.job!.stopRequested = true;
            transition(draft, 'stopped', message, at);
            revokeJobResume(draft);
          }, execution), stopTrace);
          automaticCheck = false;
          runtime.stopMaker?.();
          return receipt;
        }
        const next = prepareJobTransition(control, action, requireCloseReview, allowAutoResume);
        if (next.genericReviewStop) {
          next.checkStopRead();
          next.verifyStop(await client().account());
        }
        if (next.resume) {
          const { pair, aster } = next.prepareResume();
          const quotes = aster ? await market.readPair?.(pair, true, false,
            job.conditionalExit ? undefined : executionRead(job.plan)) : undefined;
          const account = await client().account();
          next.verifyResume(account, () => { if (aster) confirmAsterRules(pair, body.revision, quotes); });
        }
        const receipt = next.apply();
        if (next.genericReviewStop) automaticCheck = false;
        if (!next.resume) runtime.stopMaker?.();
        return receipt;
      }
      if (working) throw conflict('请先等待当前批次完成');
      if (operation === 'setup' && body.bindingVersion !== s.bindingVersion) throw conflict('账户连接版本已变化，请刷新后重新确认');
      if (operation === 'setup' && body.credentials !== null && s.binding) {
        const { credentials, trackedRotate } = prepareRotation(runtime, s, body, currentActivePair);
        let account: Account;
        if (s.job?.pending || s.job?.ioc || s.rebalance?.pending || s.koruRefusals?.length ||
            hooks.routerPeers().some(peer => peer.state.binding?.uid === s.binding?.uid && peer.state.koruRefusals?.length)) {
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
        return await bind(account.uid, credentials, accept);
      }
      if (operation === 'balance') {
        const balance = prepareBalance({ runtime, balancePreviews, connected, guardL205Open, assertNotPreempted, cmd, journal },
          s, body, subject);
        const [quote, account] = await Promise.all([balance.readTarget(),
          accountWithKoruVeto(book, client(), undefined, balance.requireComplete ? { requireComplete: true } : undefined)]);
        const pending = balance.price(quote, account);
        try {
          const outcome = await pending.dispatch();
          if (outcome.status === 'rejected') throw conflict(outcome.message);
          if (outcome.status === 'done' && outcome.matched) automaticCheck = false;
          return { message: outcome.message, jobId: pending.jobId };
        } finally { pending.release(); }
      }
      if (nextConfig) {
        const { chosen, apply } = prepareRebalanceConfig({ book, hooks, currentActivePair }, s, body, nextConfig, protectedNav);
        if (nextConfig.enabled && hasAsterLeg(chosen)) {
          confirmAsterRules(chosen, body.revision, await market.readPair?.(chosen, true));
        }
        return apply(accept);
      }
      if (operation === 'rebalance') {
        const manual = prepareManualRebalance({
          runtime, client, connected, dividendPosition, rebalancePreviews, guardL205Open, assertNotPreempted,
        }, s, body, subject);
        try {
          const msg = await manual.dispatch();
          return journal.recordRebalance(msg);
        } catch (error) {
          if (manual.pending()) {
            return journal.recordRebalance(executionReason(error, '调仓委托待核对，未重发'));
          }
          throw error;
        }
      }
      if (active(s)) throw conflict('请先处理当前任务');
      if (operation === 'settle-leverage') {
        const settledMargin = s.leverage?.additionalMargin ?? '0';
        await acquireRecoveryLock();
        const message = await verifyLeverage(runtime, body);
        const receipt = accept({ message }, draft => { draft.leverage = null; draft.notice = message; });
        hooks.settledMargin(settledMargin);
        return receipt;
      }
      if (operation === 'start') {
        const start = prepareStart({
          runtime, previews, dividendPosition, checkDividend, connected, guardL205Open, allowAutoResume,
        }, s, body, subject, confirmation);
        const { item, pair, aster, exit } = start;
        let legIdentities: ReturnType<typeof requireExitOwnership> | undefined;
        const quotes = aster ? await market.readPair?.(pair, true, false, executionRead(item.view.plan)) : undefined;
        // 同量换仓不改变账本版本。确认时重读本组投影，不能以相同的数量代替原持仓身份。
        if (start.needsPositionRead()) {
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
        start.checkOpening();
        if (aster) {
          try {
            if (item.view.expiresAt <= now()) throw conflict('预览失效，请重新核对账户和计划');
            confirmAsterRules(pair, item.revision, item.asterMarket, quotes);
          } finally {
            previews.delete(item.view.previewId);
          }
        }
        return start.commit(accept, legIdentities);
      }
      if (s.leverage) throw conflict('上次杠杆变更结果待核实，暂不能解绑或再次调整');
      if (operation === 'setup') {
        if (!isFlat(s.owned, s.ownedBySymbol)) throw conflict('仍有归属持仓，不能移除连接或变更账户');
        if (body.credentials === null) return unbind(accept);
        if (s.binding) throw conflict('请先移除原连接');
        const credentials = validateCredentials(body.credentials);
        const account = await clientFactory(credentials, undefined, undefined, undefined, undefined, () => ['*']).account();
        requireCurrent(account, now());
        if (!isFlat(account.positions, account.positionsBySymbol)) throw conflict('专用账户须无未平 CrossEx 持仓');
        return await bind(account.uid, credentials, accept);
      }
      if (maxPair) {
        return await executePairLeverage({
          book, hooks, market, now, client, accept,
          checkActive() { assertActive(); assertNotPreempted(); },
          progress: journal.progress,
          reject(message, notice) {
            book.rejectAccepted(cmd.requestId, message, draft => { draft.leverage = null; draft.notice = notice; });
            journal.rejected();
            throw conflict(message);
          },
        }, body, cmd.requestId);
      }
      const change = prepareLeverage({ book, hooks, market, now, client, assertNotPreempted }, s, body, cmd, journal);
      const check = change.withQuote(await change.targetQuote);
      const leverage = check.confirm(await check.accountRead);
      if (!leverage.send) return leverage.receipt;
      try { await leverage.send(); }
      catch (error) { return leverage.failed(error); }
      await refreshLeverage();
      return leverage.result();
    } catch (error) {
      return journal.failed(error, release, stopTrace);
    } finally { commanding = undefined; retireIdleLink(); commandDone?.(); wake(); }
  }

  const schedule = createBatchSchedule({
    runtime, adl, hooks, blocked, notifyOnce, warn,
    get busy() { return Boolean(commanding || working); },
    get held() { return held; },
  });
  const { recovery } = schedule;
  const { needsLegacyRecovery, needsGenericPendingRecovery, hasGenericPendingForDrain,
    needsRebalanceRecovery, needsRecovery, recordRecoveryFailure } = recovery;

  function recoverLedger() {
    // Never automatically return to the running state, even if storage starts working again.
    book.recover(s => {
      disarmAdl(s, '账本恢复后请人工核查 ADL');
      revokeJobResume(s);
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
  }

  // 所有 await 仍留在同一轮内，避免在同步结束、撤权或释放执行名额前多让出一次。
  async function tick() {
    await adlReady;
    if (stopping || commanding || working) return;
    if (!hooks.enter(book.state)) return;
    const { job, leverage } = book.state;
    batchAdlFence = adlFence;
    working = true;
    try {
      if (blocked()) {
        recoverLedger();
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
      } else if (needsRebalanceRecovery() && now() >= recovery.recoveryDueAt(nextCheck)) {
        const attempt = recovery.beginRebalanceRecovery();
        let lockReady = false;
        try {
          await acquireRecoveryLock();
          lockReady = true;
        } catch { /* Lock wait must not exhaust recovery budget */ }
        if (lockReady && recovery.takeRebalanceAttempt(attempt.maxAttempts)) {
          try {
            await resolvePendingRebalance(runtime, attempt.isAdlArmed
              ? { keepArmForAdl: true, onSettled: adl.recordSettled }
              : undefined);
            recovery.settledRebalance();
          } catch { /* Keep pending rebalance order for manual reconcile; bounded retry below. */ }
        }
        if (book.state.adl?.arm && !book.state.rebalance?.pending && book.state.adl.incident?.status === 'checking' && !stopping && !blocked()) {
          if (adl.delay() === 0) await adl.execute();
          nextCheck = now();
        } else {
          nextCheck = recovery.afterRebalanceRecovery(attempt, nextCheck);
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
        recovery.beginGenericRecovery();
        let lockReady = false;
        try {
          await acquireRecoveryLock();
          lockReady = true;
        } catch { /* Lock wait must not exhaust recovery budget (P2-24) */ }
        if (lockReady && recovery.takeGenericAttempt()) {
          try {
            await reconcileGenericPending(runtime);
            recovery.settledGeneric();
          } catch (error) { recordRecoveryFailure('双腿原号恢复核对', error); }
        }
        nextCheck = recovery.nextGenericCheck();
      } else if (adl.delay() === 0) {
        await adl.execute();
      } else if (leverage && !active(book.state) && book.state.adl?.incident?.status !== 'checking' && now() >= nextCheck) {
        try { await acquireRecoveryLock(); await refreshLeverage(); } catch { /* Only a matching read-back clears the hold. */ }
        nextCheck = now() + (held ? 30_000 : 3000);
      } else if (schedule.canAutoRebalance() && now() >= nextCheck) {
        const auto = prepareAutoRebalance(currentActivePair(), { runtime, client, dividendDesk, latestAccount, warn, guardL205Open });
        try {
          const plan = auto.plan();
          if (plan === 'revoked') return;
          if (plan) {
            const acc = plan.cachedAcc ?? await plan.autoRuntime.client().account();
            // 缓存只保留展示字段，原始账户在写入缓存前已核对持仓身份。
            if (!plan.cachedAcc) observeClosePositions(book, acc);
            const mkt = await plan.readMarket();
            const dispatch = plan.dispatch(acc, mkt);
            if (dispatch) {
              await dispatch;
              plan.checkResult();
            }
          }
        } catch (error) { auto.failed(error); }
        nextCheck = now() + 30_000;
      } else if (job?.status === 'running' && job.pendingHedge && !job.pending && !job.ioc) {
        if (schedule.hedgeDue(job)) {
          const outcome = await executeHedgeTick(runtime);
          schedule.afterHedge(outcome);
        }
      } else if (job?.status === 'running' && !job.pendingHedge && job.nextAt !== null && job.nextAt <= now()) {
        const outcome = await executeBatch(runtime);
        schedule.afterBatch(outcome);
      }
    } catch {
      // The scheduler must outlive a transient SQLite failure. Fence dispatch in memory
      // until the protective transition itself has committed successfully.
      halted = true;
    } finally { working = false; hooks.leave(); retireIdleLink(); }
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

  function preemptInFlight() {
    killFence += 1;
    clearPreviews();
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
            revokeJobResume(s);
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
    handoffAccount: async (requireComplete = false, watch?: ReadBatch) => {
      await ready;
      assertActive();
      const key = connected();
      return clientFactory(key, undefined, undefined, book.state.binding!.uid, undefined, () => ['*'])
        .account(watch, undefined, requireComplete ? { requireComplete } : undefined);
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
    hasPreview,
    interruptOpen() {
      // 暂停只撤销开仓确认与首腿，不触碰平仓、已成量对冲和 ADL 的急停代际。
      openPauseFence++;
      clearOpenPreviews();
      if (book.state.job?.plan.action === 'open') {
        runtime.stopMaker?.();
        wake();
      }
    },
    lockReady: (uid: string) => held?.uid === uid,
    previewFor,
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
          const delay = schedule.nextDelay(automaticCheck, nextCheck);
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
          await resolvePendingRebalance(drainRuntime, { ...(keepArm ? { keepArmForAdl: true } : {}), onSettled: adl.recordSettled });
        } catch { /* Original IDs survive into the next lease. */ }
      }
    },
    beginStop() { stopping = true; killFence += 1; clearHistoryCache(); runtime.stopMaker?.(); retireIdleLink(); wake(); },
    close() { stopping = true; wakeAdlMonitor = undefined; orderStream.close(); clearHistoryCache(); wake(); release(); book.close(); },
  };
}
export type Engine = ReturnType<typeof openEngine>;
export type CrossExService = ReturnType<typeof openCrossEx>;
