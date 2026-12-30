import { EXIT_DAY } from '../../../src/crossex/exit-conditions.ts';
import { currentAsterQuote, hasAsterLeg } from '../../../src/crossex/aster-rules.ts';
import { mainHyperliquidQuote } from '../../../src/crossex/limit-orders.ts';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BalancePreview, BalanceStrategy, Control, Credentials, Job, PairConfig, PortfolioRow, Preview, RebalanceConfig, RebalancePreview, Receipt, ShortVenue, State, Venue } from '../../../src/crossex/types.ts';
import { isMakerMode, isMarketOrder, MAKER_MODES, usesMarketHedge } from '../../../src/crossex/types.ts';
import { computePairPricing, D } from '../../../src/crossex/pair-pricing.ts';
import {
  accountLevFor, accountPosFor, baseCoinOf, canAutoResume, canRepriceContinuously, canRestoreClose, canUseGenericMarketHedge, formatLegShort, formatPairLabel, isLegacyExecution, isLegacyKoruPair, isLegacyVenue,
  hasLimitOnlyLeg, koreaPair, isTradingPair, legacyKoruSymbol, ownedSymbolMap, pairKey, READ_ONLY_MARKET, resolveMakerLeg, resolvePair, resolveRoleSpecs, samePair, usesAnyMarketHedge, usesGenericMarketHedge,
} from '../../../src/crossex/pair.ts';
import { computePricing, evaluatePricing } from '../../../src/crossex/pricing.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import {
  acknowledgeTradeRequest, confirmedDomainTrade, sessionPending, validSessionScope,
  scopedStopQuestion, submitDomainTrade, type ScopedTradeStop,
} from '../domain-trade-requests.ts';
import { readAccessDenied } from '../live-resource.ts';
import { startCoarseClock, useLiveResource } from '../use-live-resource.ts';
import {
  activePairOfDraft, additionDraft, closeQuickAmounts, closeFingerprint, rowCloseDraft, availableToCloseForPair, balanceBarrier, canAddToPair, canArchiveMissing, canHandoffConflict, canSettleLeverage,
  confirmedRefusal, confirmMode, conflictResolveBarrier, DEFAULT_DRAFT, entryDraft, type ConflictSlot, type Draft, type RebalanceDraftEnvelope,
  leverageDraft, matchedBase, matchesAddition, num, ownershipError, pairLeverageDraft, previewLimits, refusalHint, resolveConflictTarget,
  editScope, pausedChanges, type PausedDraft, resumeHedgeScope, resumeScope, sizeLabel, STATE_PATH, summary, toPlan, VENUE,
} from './crossex-form.ts';
import {
  confirmedStepUpRefusal, createWriteReadFence, handleCrossExSendError,
  type StepUpFailure,
} from './crossex-write.ts';
import type { CalloutTone } from '../StateViews.tsx';
import { currentTaskAccount } from './crossex-display.ts';
import { handoffReady, handoffVersion, heldRows, matchesPortfolio, portfolioOccupied, sameHandoff, showAccountHandoff, type PortfolioChange } from './portfolio-form.ts';

type Operation = 'setup' | 'leverage' | 'settle-leverage' | 'start' | 'control' | 'balance' | 'rebalance' | 'rebalance-config' | 'portfolio';
type Banner = { tone: CalloutTone; text: string; untilRevisionChanges?: number };
const errorText = (e: unknown) => e instanceof Error ? e.message : '请求失败，请核对服务状态';
const active = (job: Job | null | undefined) => !!job && (['running', 'paused', 'review'].includes(job.status) || !!job.pending || !!job.ioc);

export function useCrossEx(onExpired: () => void, retired: boolean, showHistory = false, initialPair?: PairConfig) {
  const [draft, updateDraft] = useState(() => entryDraft(initialPair));
  // 两处平仓估算沿用盘口组件的订阅，逐档推送不引起整个工作区重绘。
  const [boardExitHost, setBoardExitHost] = useState<HTMLDivElement | null>(null);
  const [earningsExitHost, setEarningsExitHost] = useState<HTMLDivElement | null>(null);
  // 只在本页、同一绑定和会话内保留输入值，绝不缓存预览或批准结果。
  const drafts = useRef(new Map<string, Draft>());
  const [banner, setBanner] = useState<Banner | null>(null);
  const [writing, setWriting] = useState(false);
  const [halting, setHalting] = useState(false);
  const busy = writing || halting;
  const lock = useRef(false);
  const stopLock = useRef(false);
  const revision = useRef(0);
  const dialog = useDialogGuard();
  const retained = useRef<{ data: State; receivedAt: number | null } | null>(null);
  const [lastBusyOrReview, setLastBusyOrReview] = useState(false);
  const wantHistory = showHistory || lastBusyOrReview;
  const activePair = activePairOfDraft(draft);
  const activeKey = pairKey(activePair);
  const entryMain = initialPair && [initialPair.legA, initialPair.legB].find(leg => leg.venue === 'HYPERLIQUID');
  const mainLeg = [activePair.legA, activePair.legB].find(leg => leg.venue === 'HYPERLIQUID');
  const [conflictKey, setConflictKey] = useState<string | null>(null);
  const onMainConflict = useCallback((blocked: boolean) => setConflictKey(blocked ? activeKey : null), [activeKey]);
  const isLegacyPair = isLegacyKoruPair(activePair);
  const isLegacyExec = isLegacyExecution({ pair: activePair, short: draft.short, mode: draft.mode, makerLeg: draft.makerLeg });
  const path = STATE_PATH(draft.short, wantHistory, activePair, true);
  const readFence = useRef(createWriteReadFence());
  const readState = useCallback((signal: AbortSignal) =>
    readFence.current.read(async s => {
      const snapshot = await api<State>(path, { signal: s, timeoutMs: 15000 });
      if (!matchesPortfolio(snapshot, activeKey)) throw new Error('返回的组合或任务与所选双腿不符，请重新读取');
      return snapshot;
    }, signal), [path, activeKey]);
  const resource = useLiveResource<State>(path, { onExpired, intervalMs: 2000, timeoutMs: 15000, clearOnError: readAccessDenied, read: readState });
  const { refresh, status } = resource;
  const accessDenied = readAccessDenied(resource.error);
  // 首次取历史或切腿途中切到后台，保持已有工作区挂载。旧快照只供切换期间展示。
  const awaitingRead = status === 'loading' || (status === 'paused' && !resource.error);
  const clearCache = retired || accessDenied || status === 'offline' || (!resource.data && !awaitingRead);
  if (clearCache) retained.current = null;
  else if (resource.data) retained.current = { data: resource.data, receivedAt: resource.receivedAt };
  const fallback = !clearCache && !resource.data && awaitingRead ? retained.current : null;
  const [preview, setPreview] = useState<Preview | null>(null);
  const [balancePreview, setBalancePreview] = useState<BalancePreview | null>(null);
  const [rebalancePreview, setRebalancePreview] = useState<RebalancePreview | null>(null);
  const state = accessDenied ? null : (resource.data ?? fallback?.data ?? null);
  const receivedAt = accessDenied ? null : (resource.data ? resource.receivedAt : (fallback?.receivedAt ?? null));
  const receivedAtRef = useRef<number | null>(receivedAt);
  receivedAtRef.current = receivedAt;
  const needSecondClock = Boolean(preview || balancePreview || rebalancePreview || active(state?.job));
  const [rawClock, setRawClock] = useState(() => Date.now());
  useEffect(() => startCoarseClock(needSecondClock ? 1000 : 2000, tickNow => {
    if (needSecondClock || tickNow - (receivedAtRef.current ?? 0) >= 2200) {
      setRawClock(tickNow);
    }
  }), [needSecondClock]);
  const clock = Math.max(rawClock, receivedAt ?? 0);
  const serverNow = (at = Date.now()) => state && receivedAt ? state.now + Math.max(0, at - receivedAt) : at;
  const now = serverNow(clock);
  const stale = !receivedAt || clock - receivedAt > 12000;
  const switchingPair = !!state && !matchesPortfolio(state, activeKey);
  const portfolioFull = !switchingPair && !!state?.portfolio?.full &&
    !state.portfolio.pairs.some(row => row.key === activeKey && row.revision > 0);
  const hyperliquidUnavailable = [activePair.legA, activePair.legB].some((leg, index) => {
    if (leg.venue !== 'HYPERLIQUID') return false;
    const quote = index ? state?.market.short : state?.market.gate;
    return !quote || quote.symbol !== leg.symbol || !mainHyperliquidQuote(quote);
  });
  const mainSymbol = mainLeg && (!hyperliquidUnavailable || entryMain?.symbol === mainLeg.symbol) ? mainLeg.symbol : undefined;
  const asterSelected = isTradingPair(activePair) && hasAsterLeg(activePair);
  const asterUnavailable = asterSelected && (conflictKey === activeKey || [activePair.legA, activePair.legB].some((leg, i) =>
    leg.venue === 'ASTER' && !currentAsterQuote(i ? state?.market.short : state?.market.gate, leg.symbol, now)));
  const mainBlocked = asterUnavailable || hyperliquidUnavailable || (!!mainSymbol && conflictKey === activeKey);
  const canDisarmAdl = asterUnavailable && !!state?.ownedPair && samePair(state.ownedPair, activePair)
    && !!(state.adl?.enabled || state.adl?.restoring);
  const marketOnly = !isTradingPair(activePair) || mainBlocked || portfolioFull;
  // 身份冲突同时取消待确认写入和在途预览。停止与未决核对不依赖该盘口。
  const mainSymbolKey = mainLeg?.symbol ?? (asterSelected ? activeKey : undefined);
  const tradeScope = useMemo(() => mainSymbolKey && !mainBlocked ? { activeKey } : undefined,
    [activeKey, mainBlocked, mainSymbolKey]);
  const tradeDialog = useDialogGuard(tradeScope?.activeKey);
  useLayoutEffect(() => {
    if (!mainBlocked) return;
    revision.current++;
    setPreview(null);
    setRebalancePreview(null);
  }, [mainBlocked]);
  const pairScope = state?.portfolio ? { portfolioKey: activeKey } : {};
  const account = state?.account ?? null;
  const job = switchingPair ? null : state?.job;
  const accountId = account?.uid;
  const busyJob = active(job);
  const anyRunning = job?.status === 'running' || !!state?.portfolio?.pairs.some(row => row.job?.status === 'running');
  const anyOccupied = busyJob || !!state?.portfolio?.pairs.some(portfolioOccupied);
  const needBusyHistory = busyJob && state?.historyLoaded === false && !state.historyError;
  useEffect(() => {
    setLastBusyOrReview(current => (!busyJob ? false : current || needBusyHistory));
  }, [busyJob, needBusyHistory]);
  const switchingShort = switchingPair || Boolean(state && (isLegacyPair
    ? state.market.short.venue !== draft.short ||
      (state.market.gate.symbol && state.market.gate.symbol !== legacyKoruSymbol('GATE')) ||
      (state.market.short.symbol && state.market.short.symbol !== legacyKoruSymbol(draft.short))
    : (state.market.gate.symbol !== activePair.legA.symbol || state.market.short.symbol !== activePair.legB.symbol)));
  const loadingHistory = Boolean(!resource.data && fallback && !switchingShort);
  const switching = switchingShort || loadingHistory;
  const sessionScope = state?.sessionScope;
  const rebalanceDrafts = useMemo(() => new Map<string, RebalanceDraftEnvelope>(), [sessionScope, state?.bindingVersion]);
  const pausedDrafts = useMemo(() => new Map<string, { key: string; values: PausedDraft }>(), [sessionScope, state?.bindingVersion]);
  const unavailable = retired || switchingPair || status !== 'ready' || stale || !validSessionScope(sessionScope);
  const previousScope = useRef(sessionScope);
  const previousBinding = useRef(state?.bindingVersion);
  useLayoutEffect(() => {
    if (!sessionScope || (sessionScope === previousScope.current && state?.bindingVersion === previousBinding.current)) return;
    // 账户或会话已切换时，仅保留所选双腿。单组快照也不能沿用旧账户的输入。
    if (previousScope.current) {
      drafts.current.clear();
      updateDraft(entryDraft(activePair));
    }
    previousBinding.current = state?.bindingVersion;
    const sessionChanged = sessionScope !== previousScope.current;
    previousScope.current = sessionScope;
    if (!sessionChanged) return;
    revision.current++;
    setBanner(null);
    setPreview(null);
    setBalancePreview(null);
    setRebalancePreview(null);
  }, [sessionScope, state?.bindingVersion]);
  useEffect(() => {
    setPreview(null);
    setBalancePreview(null);
    setRebalancePreview(null);
  }, [accountId, state?.bindingVersion, state?.pendingLeverage?.requestId, job?.id, state?.revision]);
  // 同一份快照短暂暂停只保留预览面板。确认始终受 unavailable、最新状态与原过期时间约束。
  const reviewing = !!resource.resuming && !retired && !stale && validSessionScope(sessionScope);
  useEffect(() => {
    if (unavailable && !reviewing && (!loadingHistory || stale)) {
      setPreview(null);
      setBalancePreview(null);
      setRebalancePreview(null);
    }
  }, [unavailable, reviewing, loadingHistory, stale]);

  useLayoutEffect(() => {
    const base = draft.closeBasis;
    if (!base || !state || switchingPair || unavailable) return;
    if (draft.action === 'close' && base.fingerprint === closeFingerprint(state, activePair) &&
        closeQuickAmounts(state, activePair, now)?.[base.pct] === draft.qty) {
      const positionVersion = state.account?.positionVersion ?? null;
      if (base.positionVersion === undefined) {
        // The previously selected group's projection does not identify this position.
        updateDraft(current => current.closeBasis === base ? { ...current, closeBasis: { ...base, positionVersion } } : current);
        return;
      }
      if (base.positionVersion === positionVersion) return;
    }
    setPreview(null);
    updateDraft(current => current.closeBasis === base ? { ...current, closeBasis: undefined, qty: '' } : current);
    setBanner({ tone: 'info', text: '持仓归属或规格已更新，请重新选择平仓比例或手填数量。' });
  }, [draft, state, activePair, now, unavailable, switchingPair]);

  function edit(patch: Partial<Draft>, pct?: 25 | 50 | 100) {
    if (lock.current || stopLock.current) return;
    setPreview(null);
    revision.current++;
    if (pct && state) {
      const qty = !unavailable && closeQuickAmounts(state, activePair, now)?.[pct];
      patch = { ...patch, qty: qty || '', closeBasis: qty ? { pct, fingerprint: closeFingerprint(state, activePair), positionVersion: state.account?.positionVersion ?? null } : undefined };
    } else if ('qty' in patch || patch.action || patch.pair || patch.short) {
      patch = { ...patch, closeBasis: undefined };
    }
    updateDraft(current => {
      const next: Draft = {
        ...current,
        ...((patch.action && patch.action !== current.action) || patch.pair ? { conditions: undefined, exit: undefined, addition: undefined } : {}),
        ...patch,
      };
      if (next.hedgeOrderType === 'market' && !canUseGenericMarketHedge(activePairOfDraft(next), next.mode, next.makerLeg)) {
        next.hedgeOrderType = undefined;
      }
      return next;
    });
  }

  function selectPair(nextPair: PairConfig, replacement?: Draft) {
    if (lock.current || stopLock.current) return;
    if (!replacement && state?.portfolio && samePair(nextPair, activePair)) return;
    revision.current++;
    setBanner(null);
    setPreview(null);
    setBalancePreview(null);
    setRebalancePreview(null);
    if (state?.portfolio) {
      if (!samePair(nextPair, activePair)) drafts.current.set(activeKey, draft);
      if (replacement) return updateDraft(replacement);
      const saved = drafts.current.get(pairKey(nextPair));
      const next = saved ?? entryDraft(nextPair);
      // 没有操作过的初始试算保留既有默认值。手填金额、数量和条件只属于原组合。
      if (!saved && !hasLimitOnlyLeg(nextPair) && draft === DEFAULT_DRAFT && !state.portfolio.pairs.length) next.amount = DEFAULT_DRAFT.amount;
      if (!saved && isLegacyPair && isLegacyKoruPair(nextPair)) next.mode = draft.mode;
      updateDraft(next);
      return;
    }
    updateDraft(current => {
      if (isLegacyKoruPair(nextPair)) {
        const short = nextPair.legB.venue as ShortVenue;
        return {
          ...current,
          pair: nextPair,
          short,
          makerLeg: 'A',
          hedgeOrderType: undefined,
          shortLeverage: short === 'BINANCE' ? '20' : '12',
          gateLeverage: '25',
          ...(current.action === 'close' && state ? { qty: availableToCloseForPair(state, nextPair) } : {}),
        };
      }
      return {
        ...current,
        pair: nextPair, conditions: undefined, exit: undefined,
        short: nextPair.legB.venue === 'OKX' ? 'OKX' : 'BINANCE',
        makerLeg: 'A',
        hedgeOrderType: undefined,
        mode: hasLimitOnlyLeg(nextPair) ? 'maker' : current.mode === 'rpi' ? 'fok' : current.mode,
        ...(current.action === 'close' && state ? { qty: availableToCloseForPair(state, nextPair) } : {}),
      };
    });
  }

  const activeRow = state?.portfolio?.pairs.find(row => row.key === activeKey);
  const additionRow = activeRow && !marketOnly && canAddToPair(activeRow) ? activeRow : undefined;
  const freshAccount = state && currentTaskAccount(state, now);
  const additionDisabled = busy || unavailable || !freshAccount || !!freshAccount.openBlocked || !!state?.pendingLeverage;
  function fillAddition(row: PortfolioRow | undefined = additionRow) {
    if (!row || additionDisabled || !freshAccount || !state?.portfolio?.pairs.includes(row)) return;
    const next = additionDraft(row, freshAccount.uid, row.key === activeKey ? freshAccount.positionVersion ?? null : undefined);
    if (next) selectPair(row.pair, next);
  }
  function fillClose(row: PortfolioRow) {
    if (!state || !freshAccount || unavailable || busy) return;
    const next = rowCloseDraft(state, row);
    if (next) selectPair(row.pair, next);
  }
  const addition = draft.addition;
  const awaitingPosition = !!addition && addition.positionVersion === undefined;
  const additionChanged = !!addition && !switchingPair && !awaitingPosition &&
    (!state || !account || !matchesAddition(draft, state, account));
  useLayoutEffect(() => {
    if (!addition || addition.invalidated || switchingPair || !state) return;
    // 同一 UID 的不同组合会剔除不同的共享腿，不能用切组前的持仓标识。
    if (awaitingPosition && freshAccount && !unavailable) {
      updateDraft(current => current.addition === addition ? {
        ...current, addition: { ...addition, positionVersion: freshAccount.positionVersion ?? null },
      } : current);
    } else if (additionChanged) {
      setPreview(null);
      updateDraft(current => current.addition === addition ? {
        ...current, addition: { ...addition, invalidated: true },
      } : current);
    }
  }, [addition, awaitingPosition, additionChanged, freshAccount, state, switchingPair, unavailable]);

  // A changing mark must not resize a plan that is already waiting for confirmation.
  const livePreview = !marketOnly && !additionChanged && preview && preview.account.uid === accountId &&
    (draft.action !== 'close' || preview.account.positionVersion === account?.positionVersion) &&
    samePair(preview.plan.pair ?? activePairOfDraft({ short: preview.plan.short }), activePair) &&
    preview.plan.action === draft.action &&
    (preview.plan.mode ?? 'fok') === draft.mode &&
    resolveMakerLeg(preview.plan) === (isMakerMode(draft.mode) ? draft.makerLeg : 'A') &&
    (preview.plan.hedgeOrderType ?? 'ioc') === (draft.hedgeOrderType === 'market' && canUseGenericMarketHedge(activePair, draft.mode, draft.makerLeg) ? 'market' : 'ioc') ? preview : null;
  const liveBalancePreview = balancePreview?.account.uid === accountId && balancePreview?.revision === state?.revision
    && (!balancePreview?.pair || samePair(balancePreview.pair, activePair))
    ? balancePreview : null;
  const liveRebalancePreview = !marketOnly && rebalancePreview && rebalancePreview.revision === state?.revision &&
    samePair(rebalancePreview.metrics.pair, activePair) ? rebalancePreview : null;
  const ownedMap = useMemo(() => state ? ownedSymbolMap(state.owned, state.ownedBySymbol) : {}, [state]);
  const draftBase = !account || switchingPair || draft.action !== 'open' ? '0'
    : !isLegacyExec ? (ownedMap[activePair.legA.symbol] ?? '0')
      : livePreview ? livePreview.account.positions.GATE
        : (matchedBase(state!.owned, draft.short) ?? '0');
  const existingQty = !new Decimal(draftBase).isZero() ? new Decimal(draftBase).abs().toFixed() : null;
  const baseEstimate = useMemo(() => {
    if (!state || marketOnly || switchingPair) return null;
    try {
      const plan = livePreview?.plan ?? toPlan(draft, state.market, account, !!state.portfolio);
      if (!isLegacyExec) {
        return { plan, base: null, error: ownershipError(state, plan) };
      }
      const base = computePricing(state.market, plan, account, '0', draftBase);
      return { plan, base, error: ownershipError(state, plan) };
    } catch (error) { return { plan: null, base: null, error: errorText(error) }; }
  }, [draft, state, account, livePreview, draftBase, isLegacyExec, marketOnly, switchingPair]);
  const estimate = useMemo(() => {
    if (!baseEstimate || !state) return null;
    if (!baseEstimate.plan) return { plan: null, pricing: null, error: baseEstimate.error };
    if (!isLegacyExec) {
      return {
        plan: baseEstimate.plan,
        pricing: computePairPricing(state.market, baseEstimate.plan, account, ownedMap, now),
        error: baseEstimate.error,
      };
    }
    if (!baseEstimate.base) return { plan: null, pricing: null, error: baseEstimate.error };
    return {
      plan: baseEstimate.plan,
      pricing: evaluatePricing(baseEstimate.base, state.market, account, now),
      error: baseEstimate.error,
    };
  }, [baseEstimate, state, account, now, isLegacyExec, ownedMap]);

  const deny = retired ? '等待服务刷新'
    : marketOnly ? READ_ONLY_MARKET
    : switchingShort ? '正在切换空腿盘口'
      : loadingHistory ? '正在读取账户记录'
        : unavailable ? '等待服务刷新'
          : !state?.configured ? '连接专用账户后可预览实盘'
            : !account || state.accountError ? '等待有效的账户快照'
              : draft.closeBasis && (draft.closeBasis.positionVersion === undefined || draft.closeBasis.positionVersion !== (account.positionVersion ?? null))
                ? '等待核对本组平仓持仓身份'
              : busyJob ? '已有任务，请在「任务」中查看进度'
                : draft.exit && activeRow?.adl ? '条件退出与 ADL 保护冲突，请先核实并手动处理 ADL'
                : draft.exit && activeRow?.rebalance ? '条件退出前请先停用本组自动调仓'
                : draft.exit && !account.positionVersion ? '等待核实条件退出的双腿持仓身份'
                : additionChanged ? '加仓前的持仓或任务已变化，请核对后重新填入'
                : draft.addition && (awaitingPosition || !freshAccount) ? '等待最新账户快照'
                : draft.action === 'open' && state.pendingLeverage ? '未核实杠杆，请先处理上次调整'
                  : draft.action === 'open' && account.openBlocked ? account.openBlocked
                    : estimate?.error ?? (estimate?.pricing?.waitForSpread ? null : estimate?.pricing?.errors[0]) ?? null;
  const currentView = { state, closeBasis: draft.closeBasis, activeKey, mainBlocked, tradeScope, deny, preview: livePreview, balancePreview: liveBalancePreview, rebalancePreview: liveRebalancePreview, unavailable, serverNow, path, refresh };
  const latest = useRef(currentView);
  latest.current = currentView;
  // 冲突后恢复到同一合约也须重新确认，旧闭包不能复用恢复后的盘口。
  const tradeInvalid = () => mainBlocked || latest.current.mainBlocked || latest.current.tradeScope !== tradeScope;

  // A delayed start/resume response must not block a known job's pause/stop or repaint its newer receipt.
  async function perform(work: () => Promise<void>, stopping = false) {
    if (stopLock.current || (!stopping && lock.current) || retired) return;
    const token = ++revision.current;
    const gate = stopping ? stopLock : lock;
    const setBusy = stopping ? setHalting : setWriting;
    gate.current = true;
    setBusy(true);
    setBanner(null);
    try { await work(); }
    catch (e) {
      if (e instanceof ApiError && e.status === 401) onExpired();
      if (token === revision.current) setBanner({ tone: 'error', text: errorText(e) });
    } finally {
      gate.current = false;
      setBusy(false);
    }
  }

  async function write(operation: Operation, body: Record<string, unknown>, stop?: ScopedTradeStop, pauseRow?: PortfolioRow) {
    if (!dialog.isAlive()) return;
    if (!sessionScope || latest.current.state?.sessionScope !== sessionScope) throw new Error('登录会话已变化，请重新确认');
    const scoped = !!state?.portfolio && operation !== 'setup' && operation !== 'portfolio';
    const authorizationEpoch = operation === 'rebalance-config' ? state?.portfolio?.authorizationEpoch : undefined;
    const checkScope = () => {
      const { state: current, activeKey: selected } = latest.current;
      if (pauseRow && (!scoped || operation !== 'control' || body.action !== 'pause' || body.jobId !== pauseRow.job?.id ||
          !current?.portfolio?.pairs.some(r => sameRunningRow(r, pauseRow)))) throw new Error('暂停目标已变化，请重新核对组合和任务');
      if (operation === 'rebalance-config' && current?.portfolio?.authorizationEpoch !== authorizationEpoch) {
        throw new Error('自动保护授权已变化，请刷新后重新确认');
      }
      if (scoped && (!current?.portfolio || selected !== activeKey || current.bindingVersion !== state?.bindingVersion ||
          !matchesPortfolio(current, activeKey))) throw new Error('组合或账户已变化，请重新确认');
    };
    checkScope();
    const token = revision.current;
    setPreview(null);
    setBalancePreview(null);
    setRebalancePreview(null);
    let sent = '', hint: string | undefined, stepUp: StepUpFailure | undefined;
    const send = async (requestId: string) => {
      if (latest.current.state?.sessionScope !== sessionScope) throw new Error('登录会话已变化，请重新确认');
      checkScope();
      sent = requestId;
      readFence.current.bump();
      try {
        return await writeTradeRequest<Receipt>(`/api/crossex/${operation}`, {
          ...body, ...(pauseRow ? { portfolioKey: pauseRow.key } : scoped ? pairScope : {}), ...(authorizationEpoch !== undefined && { authorizationEpoch }),
          requestId, sessionScope, confirm: true,
        }, { timeoutMs: 30000 });
      } catch (error) {
        return await handleCrossExSendError({
          error,
          operation,
          requestId,
          sessionScope,
          isCurrentSession: () => latest.current.state?.sessionScope === sessionScope,
          onExpired,
          onStepUp: failure => { stepUp = failure; },
          onRefusalHint: apiErr => { hint = refusalHint(apiErr.status, apiErr.code, apiErr.message); },
        });
      }
    };
    try {
      const result = await submitDomainTrade<Receipt>('crossex', operation, send,
        { accepts: value => typeof value?.message === 'string' && !!value.message, stop, sessionScope });
      if (token === revision.current && result.state !== 'cancelled') {
        if (operation === 'start' && draft.addition && result.state === 'submitted') {
          updateDraft(entryDraft(activePair));
        }
        // A newer ledger notice or maker task state supersedes even a delayed acceptance receipt.
        const makerChange = operation === 'start' ? isMakerMode(body.mode)
          : operation === 'control' && isMakerMode(job?.plan.mode) &&
            body.action !== 'reconcile' && body.action !== 'resolve-conflict' && body.action !== 'handoff-conflict';
        setBanner({ tone: 'info', text: result.state === 'submitted' ? result.value.message : confirmedDomainTrade(result.requestId),
          untilRevisionChanges: operation === 'leverage' || operation === 'settle-leverage' || makerChange ||
            operation === 'rebalance-config' ? state?.revision : undefined });
      }
    } catch (error) {
      const stepUpRefusal = confirmedStepUpRefusal(sent, stepUp, error);
      if (stepUpRefusal) throw new Error(stepUpRefusal);
      const refusal = confirmedRefusal(sent, hint, error);
      if (refusal) throw new Error(refusal);
      throw error;
    } finally {
      readFence.current.bump();
      if (token === revision.current) await latest.current.refresh();
    }
  }

  const getPreview = () => perform(async () => {
    if (deny || !estimate?.plan || !account) return;
    const token = revision.current;
    const response = await api<Preview>('/api/crossex/preview', { body: { plan: estimate.plan }, timeoutMs: 25000 });
    if (token !== revision.current || latest.current.unavailable || draft.closeBasis !== latest.current.closeBasis) return;
    if (!response?.previewId || response.account.uid !== latest.current.state?.account?.uid ||
        latest.current.state?.bindingVersion !== state?.bindingVersion ||
        latest.current.state?.revision !== state?.revision || latest.current.activeKey !== activeKey ||
        !samePair(response.plan.pair ?? activePairOfDraft({ short: response.plan.short }), activePair) ||
        response.plan.action !== draft.action ||
        JSON.stringify(response.plan.exit) !== JSON.stringify(estimate.plan.exit) ||
        (response.plan.exit && (!Number.isSafeInteger(response.exitUntil) ||
          response.exitUntil !== response.expiresAt - 30_000 + response.plan.exit.days * EXIT_DAY ||
          !response.account.positionVersion || !new D(response.plan.feeBps).eq(estimate.plan.feeBps) ||
          !new D(response.plan.qty).eq(estimate.plan.qty) || !new D(response.plan.slice).eq(estimate.plan.slice))) ||
        (response.plan.mode ?? 'fok') !== draft.mode ||
        resolveMakerLeg(response.plan) !== (isMakerMode(draft.mode) ? draft.makerLeg : 'A') ||
        (response.plan.hedgeOrderType ?? 'ioc') !== (estimate.plan.hedgeOrderType ?? 'ioc') ||
        !Number.isFinite(response.expiresAt)) {
      throw new Error('预览与当前账户、组合、挂单腿、对冲方式或执行模式不一致，请重新预览');
    }
    if (draft.action === 'close' && (response.account.positionVersion !== latest.current.state?.account?.positionVersion ||
        (draft.closeBasis && (draft.closeBasis.positionVersion !== (response.account.positionVersion ?? null) ||
          !new D(response.plan.qty).eq(draft.qty))))) throw new Error('平仓预览与当前持仓或数量不一致，请重新核对');
    if (draft.addition && (!latest.current.state || latest.current.deny ||
        !matchesAddition(draft, latest.current.state, response.account) || !new Decimal(response.plan.qty).eq(estimate.plan.qty))) {
      throw new Error('加仓预览与当前持仓或本次增量不一致，请重新核对');
    }
    if (response.pricing.errors.length && !response.pricing.waitForSpread) throw new Error(response.pricing.errors.join(' · '));
    setPreview(response);
  });

  const executionGrants = (plan: Job['plan']) => ({
    ...(canRestoreClose(plan) && { restoreClose: true }),
    ...(state?.portfolio && canRepriceContinuously(plan) && { continuousReprice: true }),
  });

  const start = () => perform(async () => {
    if (!livePreview || deny) return;
    const { previewId, plan, expiresAt } = livePreview;
    const planPair = plan.pair ?? activePairOfDraft({ short: plan.short });
    const base = plan.action === 'open'
      ? new D(isLegacyKoruPair(planPair) ? livePreview.account.positions.GATE : accountPosFor(livePreview.account, planPair.legA.symbol)).abs()
      : new D(0);
    const unit = sizeLabel(baseCoinOf(planPair.legA.symbol) ?? '标的单位');
    const message = [
      `CrossEx 账户 ${livePreview.account.uid} · ${isLegacyKoruPair(planPair) ? 'KORU/USDT' : formatPairLabel(planPair)}`,
      summary(plan, false, { portfolio: state?.portfolio, exitUntil: livePreview.exitUntil }),
      ...(draft.addition ? ['本次加仓 ' + plan.qty + ' ' + unit + '。' + (activeRow?.adl ? '启动后本组 ADL 保护会解除，需重新核对开启。' : '')] : []),
      ...(base.gt(0) ? ['当前持仓 ' + base.toFixed() + ' ' + unit + (isLegacyKoruPair(planPair) ? '，完成后每腿合计 ' : '，完成后主腿合计 ') + base.plus(plan.qty).toFixed() + ' ' + unit + '。'] : []),
      previewLimits(livePreview),
      isMakerMode(plan.mode)
        ? (isLegacyExecution(plan)
          ? (usesMarketHedge(plan)
            ? '盘口变化时批内自动撤单核实并追价重挂，单批可能多次挂单并对冲。Gate 成交后 Binance 立即发送市价对冲（无保护限价），成交价随盘口波动；未足额成交、深度不足或零头不足起订时，可能留下单腿敞口。'
            : '盘口变化时批内自动撤单核实并追价重挂，单批可能多次挂单和对冲。IOC 未足额成交或零头不足起订时，可能留下单腿敞口。')
          : koreaPair(planPair) ? '部分成交后撤余单，按原号核清后限价 IOC 对冲，未足额可能留下残腿。'
          : usesGenericMarketHedge(plan)
            ? '单笔挂单最长 45 秒，超时或停止时撤余核单。首腿成交后对冲腿立即发送市价单（无保护限价），成交价随盘口波动；未足额成交、深度不足或零头不足起订时，可能留下单腿敞口。'
            : '单笔挂单最长 45 秒，超时或停止时撤余核单。IOC 未足额成交或零头不足起订时，可能留下单腿敞口。')
        : '两腿依次发送，可能只成交一腿。',
      plan.exit ? '关闭页面不会停止条件退出。到期不发新批次。' : '每批按最新盘口定价。确认后 24 小时内有效，超时暂停。关闭页面不会停止任务。',
    ].join('\n');
    if (!await tradeDialog.confirm(message, { title: '确认实盘' + (draft.addition ? '加仓' : plan.action === 'open' ? '开仓' : '平仓'), confirmLabel: '确认发送实盘委托', tone: 'danger' })) return;
    const current = latest.current;
    if (tradeInvalid() || current.preview?.previewId !== previewId || current.deny || expiresAt <= current.serverNow()) {
      setPreview(null);
      throw new Error('预览已失效或行情条件变化，请重新核对');
    }
    await write('start', { previewId, ...confirmMode(plan), ...executionGrants(plan), ...(plan.exit && { exitUntil: livePreview.exitUntil }) });
  });

  const getBalancePreview = (strategy: BalanceStrategy, slippageBps: string) => perform(async () => {
    if (!state || !account || unavailable) return;
    const isLegacy = isLegacyKoruPair(activePair);
    const barrier = balanceBarrier(state, serverNow(), strategy, draft.short, isLegacy ? undefined : activePair);
    if (barrier) throw new Error(barrier);
    const trimmed = slippageBps.trim();
    if (!/^\d{1,4}(?:\.\d{1,8})?$/.test(trimmed) || new Decimal(trimmed).lt(0) || new Decimal(trimmed).gt(500)) {
      throw new Error('平衡滑点上限须为 0 至 500 bp 的有效数值');
    }
    const normalizedSlippage = new Decimal(trimmed).toFixed();
    const token = revision.current;
    const body = isLegacy
      ? { strategy, slippageBps: normalizedSlippage, short: state.job?.plan.short ?? draft.short, ...pairScope }
      : { strategy, slippageBps: normalizedSlippage, pair: activePair, ...pairScope };
    const response = await api<BalancePreview>('/api/crossex/balance-preview', {
      body,
      timeoutMs: 25000,
    });
    if (token !== revision.current || latest.current.unavailable) return;
    const currentState = latest.current.state;
    if (!response?.previewId || currentState?.bindingVersion !== state.bindingVersion ||
        response.account.uid !== currentState?.account?.uid ||
        response.revision !== currentState?.revision || !Number.isFinite(response.expiresAt) ||
        response.strategy !== strategy || response.reduceOnly !== (strategy === 'reduce') ||
        (!isLegacy && (!response.pair || !samePair(response.pair, activePair) || !response.symbol)) ||
        !new Decimal(response.slippageBps).eq(normalizedSlippage)) {
      throw new Error('一键平衡预览与当前账户、任务版本或策略不一致，请重新预览');
    }
    setBalancePreview(response);
  });

  const executeBalance = () => perform(async () => {
    const bp = liveBalancePreview;
    if (!bp || !state || !account || unavailable) return;
    const targetPair = bp.pair ?? activePair;
    const isLegacy = !bp.pair || isLegacyKoruPair(bp.pair);
    const barrier = balanceBarrier(state, serverNow(), bp.strategy, bp.shortVenue, isLegacy ? undefined : targetPair);
    if (barrier) {
      setBalancePreview(null);
      throw new Error(barrier);
    }
    const quoteCoin = bp.quoteCoin ?? 'USDT';
    const marginCoin = isLegacy ? 'USDT' : 'USD';
    const unit = isLegacy ? '股' : (baseCoinOf(bp.symbol ?? targetPair.legA.symbol) ?? '份');
    const excessUnit = isLegacy ? '股' : (baseCoinOf(bp.residualSymbol ?? targetPair.legA.symbol) ?? '份');
    const modeText = bp.strategy === 'reduce'
      ? '只减平掉多余腿（推荐，不占开仓保证金）'
      : '补齐缺失腿（新开仓，受保证金与风险档位约束）';
    const pairLabel = isLegacy ? 'KORU/USDT' : formatPairLabel(targetPair);
    const residualText = isLegacy
      ? (bp.residualSide === 'long' ? 'Gate 多头多余 ' : VENUE[bp.shortVenue] + ' 空头多余 ') + bp.residualQty + ' ' + excessUnit
      : VENUE[bp.residualVenue] + (bp.residualSide === 'long' ? ' 多头多余 ' : ' 空头多余 ') + bp.residualQty + ' ' + excessUnit;
    const tifNote = bp.tif === 'IOC'
      ? 'IOC 允许在保护限价内部分成交，未成交余量自动撤单；若仍有残腿可继续一键平衡。'
      : 'FOK 未全额成交会自动撤单，不留部分成交零头。';
    const message = [
      'CrossEx 账户 ' + bp.account.uid + ' · ' + pairLabel + ' 双腿一键平衡',
      '平衡方式：' + modeText,
      '残腿：' + residualText,
      '本次委托：' + VENUE[bp.venue] + ' ' + (bp.side === 'BUY' ? '买入' : '卖出') + ' ' + bp.qty + ' ' + unit + (bp.reduceOnly ? '（只减）' : '（开仓）') + ' · 限价 ' + bp.tif,
      '保护限价 ' + bp.limitPrice + ' ' + quoteCoin + '（盘口最差价 ' + bp.worstPrice + ' ' + quoteCoin + '，滑点上限 ' + bp.slippageBps + ' bp）',
      ...(bp.requiredMargin && bp.requiredMargin !== '0'
        ? ['预计所需保证金 ' + num(bp.requiredMargin, 2) + ' ' + marginCoin + '（可用 ' + num(bp.account.available, 2) + ' ' + marginCoin + '）'] : []),
      tifNote + '请核实后确认发送实盘平衡委托。',
    ].join('\n');
    if (!await dialog.confirm(message, { title: '确认双腿一键平衡', confirmLabel: '确认发送一键平衡委托', tone: 'danger' })) return;
    const current = latest.current;
    if (current.unavailable || !current.state || current.state.bindingVersion !== state.bindingVersion ||
        current.balancePreview?.previewId !== bp.previewId ||
        bp.expiresAt <= current.serverNow() || current.state.revision !== bp.revision) {
      setBalancePreview(null);
      throw new Error('一键平衡预览已失效或状态已变化，请重新预览');
    }
    const freshBarrier = balanceBarrier(current.state, current.serverNow(), bp.strategy, bp.shortVenue, isLegacy ? undefined : targetPair);
    if (freshBarrier) {
      setBalancePreview(null);
      throw new Error(freshBarrier);
    }
    await write('balance', { previewId: bp.previewId });
  });

  const setup = (credentials: Credentials | null, bindingVersion: string) => perform(async () => {
    if (!state || unavailable || anyRunning || ((anyOccupied || state.pendingLeverage) && !credentials)) return;
    if (!bindingVersion || bindingVersion !== state.bindingVersion) throw new Error('连接已变化，请重新填写并确认');
    const save = !!credentials;
    const rotating = save && state.configured;
    const question = save
      ? (rotating ? '只允许同一 UID 重新验证，原任务和归属不变。' : '') +
        '将专用 API Key 和 Secret 保存到此服务的执行目录，用于读取账户及执行后续确认的实盘委托。请确保没有其他终端操作该专户。'
      : '移除此服务保存的 CrossEx 连接。不会撤销交易所 API Key，也不会平仓。';
    if (!await dialog.confirm(question, { title: rotating ? '更换 CrossEx 密钥' : save ? '连接 Gate CrossEx' : '移除 CrossEx 连接', confirmLabel: rotating ? '确认更换' : save ? '确认连接' : '确认移除', tone: 'danger' })) return;
    const current = latest.current.state;
    if (latest.current.unavailable || current?.bindingVersion !== bindingVersion || current.configured !== state.configured ||
        current.account?.uid !== accountId || current.portfolio?.pairs.some(row => row.job?.status === 'running') ||
        (!credentials && (current.pendingLeverage || current.portfolio?.pairs.some(portfolioOccupied)))) throw new Error('账户状态已变化，请重新核对');
    await write('setup', { credentials, bindingVersion });
  });

  const changePortfolio = (change: PortfolioChange) => perform(async () => {
    const portfolio = state?.portfolio;
    if (!state?.configured || !portfolio || !validSessionScope(sessionScope)) return;
    const { action } = change;
    const { bindingVersion } = state;
    const { version } = portfolio;
    const identity = 'CrossEx 专户' + (accountId ? ' ' + accountId : '');
    const same = (current: State | null) => dialog.isAlive() && current?.configured === true &&
      current.sessionScope === sessionScope && current.bindingVersion === bindingVersion &&
      current.portfolio?.version === version;
    const body = { ...change, version: action === 'handoff-flat' ? handoffVersion(state) : version, bindingVersion };
    if (action === 'pause-opens' || action === 'halt') {
      const halt = action === 'halt';
      const label = halt ? '全部急停' : '暂停全部开仓';
      const what = halt
        ? '停止全部组合的开仓与平仓计划，关闭自动调仓和 ADL 自动只减。'
        : '暂停全部组合当前的开仓任务。平仓计划和自动调仓设置不变。';
      const question = [identity, what, '服务将停止追加相应批次并尝试撤销余单。已成交部分仍可能触发对冲，未决委托保留原号待核。已有持仓不会自动平仓。'].join('\n');
      await write('portfolio', body, {
        target: action + '/' + bindingVersion, confirmFirst: true,
        visible: () => same(latest.current.state),
        current: async () => same(await api<State>(latest.current.path)),
        confirm: original => dialog.confirm(scopedStopQuestion(original, question), {
          title: 'CrossEx · ' + label, confirmLabel: '确认' + label, tone: 'danger',
        }),
      });
      return;
    }
    if (unavailable) return;
    if (change.action === 'handoff-flat') {
      if (!showAccountHandoff(state)) return;
      const question = [identity + ' · 整户交接',
        ...heldRows(state).map(r => formatPairLabel(r.pair) + ' · 本组 A / B ' + r.ownedA + ' / ' + r.ownedB),
        '仅在已人工平掉整户所有仓位、撤清所有挂单且任务停稳满 10 秒后确认。若只平了其中一组，请在该组任务中交接。',
        '服务将间隔 3 秒核对两次全户实仓。全户均为空仓后才会清除所有持仓归属并终止对应计划。不会下单。',
      ].join('\n');
      if (!await dialog.confirm(question, { title: '整户外部全平交接', confirmLabel: '确认整户全平并交接', tone: 'danger' })) return;
      const current = latest.current.state;
      if (!current || !sameHandoff(state, current) || !showAccountHandoff(current)) throw new Error('组合或账户已变化，请重新核对');
    } else if (change.action === 'limits') {
      const { limits } = change;
      const amount = (v: string) => new Decimal(v).isZero() ? '未另设' : v + ' USD';
      const question = [
        identity + ' · 所有组合',
        '同时发单组数 ' + portfolio.limits.concurrency + ' → ' + limits.concurrency,
        '全户名义限额 ' + amount(portfolio.limits.maxTotalUsd) + ' → ' + amount(limits.maxTotalUsd),
        '单组名义限额 ' + amount(portfolio.limits.maxPairUsd) + ' → ' + amount(limits.maxPairUsd),
        '名义按两腿绝对值之和计算。修改限额不会自动平仓。',
      ].join('\n');
      if (!await dialog.confirm(question, { title: '确认修改组合限额', confirmLabel: '确认保存限额', tone: 'danger' })) return;
    } else if (change.action === 'remove') {
      const row = portfolio.pairs.find(r => r.key === pairKey(change.pair));
      if (!row || portfolioOccupied(row)) throw new Error('请先核清任务与持仓，关闭自动调仓和 ADL 保护');
      if (!await dialog.confirm([identity, formatPairLabel(change.pair), '只移除空仓且空闲的组合，不会下单或平仓。'].join('\n'),
        { title: '移除组合', confirmLabel: '确认移除组合' })) return;
    } else if (change.action !== 'save' || marketOnly || !samePair(change.pair, activePair)) return;
    if (!same(latest.current.state) || latest.current.unavailable || latest.current.activeKey !== activeKey) {
      throw new Error('组合或账户已变化，请重新核对');
    }
    await write('portfolio', body);
  }, change.action === 'pause-opens' || change.action === 'halt');

  const getRebalancePreview = (pair: PairConfig, repair?: 'reduce' | 'hedge') => perform(async () => {
    if (!state || !account || unavailable || tradeInvalid() || !isTradingPair(pair)) return;
    setRebalancePreview(null);
    const token = revision.current;
    const res = await api<RebalancePreview>('/api/crossex/rebalance-preview', {
      body: { pair, repair, ...pairScope },
      timeoutMs: 25_000,
    });
    if (token !== revision.current || latest.current.unavailable) return;
    if (!res?.previewId || res.revision !== latest.current.state?.revision || !Number.isFinite(res.expiresAt) ||
        latest.current.state?.bindingVersion !== state.bindingVersion || latest.current.state?.account?.uid !== account.uid ||
        !res.metrics || !samePair(res.metrics.pair, pair) || res.metrics.repair !== repair ||
        (repair && res.metrics.reduceOnly !== (repair === 'reduce'))) {
      throw new Error('调仓预览已过期或状态变化，请重新预览');
    }
    setRebalancePreview(res);
  });

  const executeRebalance = () => perform(async () => {
    const rp = liveRebalancePreview;
    if (!rp || !state || !account || unavailable || !rp.metrics.orderQty || !rp.metrics.targetSymbol) return;
    const text = [
      `CrossEx 账户 ${account.uid} · 一键调仓对齐`,
      `组合：${formatPairLabel(rp.metrics.pair)}`,
      `委托：${rp.metrics.targetSymbol} ${rp.metrics.orderSide === 'BUY' ? '买入' : '卖出'} ${rp.metrics.orderQty} ${sizeLabel(baseCoinOf(rp.metrics.targetSymbol) ?? '标的单位')}${rp.metrics.reduceOnly ? '（只减）' : '（开仓）'} · 限价 IOC ${rp.metrics.limitPrice}`,
      `预计名义 $${num(rp.metrics.estimatedNotionalUsd, 0)}，当前偏离 ${num(rp.metrics.driftPct, 2)}%`,
    ].join('\n');
    if (!await tradeDialog.confirm(text, { title: '确认一键调仓对齐', confirmLabel: '确认发送调仓委托', tone: 'danger' })) return;
    const current = latest.current;
    if (tradeInvalid() || current.unavailable || current.rebalancePreview?.previewId !== rp.previewId ||
        current.state?.bindingVersion !== state.bindingVersion || current.state?.sessionScope !== state.sessionScope ||
        current.state?.account?.uid !== account.uid || current.state?.revision !== rp.revision || rp.expiresAt <= current.serverNow()) {
      setRebalancePreview(null);
      throw new Error('调仓预览已失效，请重新预览');
    }
    setRebalancePreview(null);
    await write('rebalance', { previewId: rp.previewId });
  });

  const saveRebalanceConfig = async (config: RebalanceConfig, pair: PairConfig): Promise<boolean> => {
    let saved = false;
    await perform(async () => {
      if (!state || !account || unavailable || !isTradingPair(pair) || (config.enabled && tradeInvalid())) return;
      await write('rebalance-config', { bindingVersion: state.bindingVersion, revision: state.revision, config: { ...config,
        maxEwyUsd: config.maxEwyUsd ?? null, maxDailyAddUsd: config.maxDailyAddUsd ?? null,
        minAvailableUsd: config.minAvailableUsd ?? null, maxCarryBps: config.maxCarryBps ?? null },
        ...(config.enabled || !state.rebalance?.config.enabled ? { activePair: pair } : {}) });
      saved = true;
    });
    return saved;
  };

  const toggleAdl = () => perform(async () => {
    const pair = state?.ownedPair;
    if (!state?.adl || !pair || unavailable || (marketOnly && !canDisarmAdl)) return;
    const enable = !state.adl.enabled && !state.adl.restoring;
    const positionVersion = account?.positionVersion;
    const message = [
      formatPairLabel(pair),
      enable && state.job?.plan.action === 'open' && (state.job.status === 'paused' || state.job.status === 'stopped')
        ? `开仓任务保持${state.job.status === 'paused' ? '暂停' : '停止'}，开启保护不会自动恢复开仓。` : '',
      enable && pair.ratioMode === 'notional' ? (koreaPair(pair) && state.rebalance?.config.indexTarget
        ? '按指数价计算目标数量。变更计价方式需重新授权。' : '按两腿标记价折算名义敞口。变更计价方式需重新授权。') : '',
      enable ? '逐笔核实授权后的 ADL 原单和双腿实仓，同侧最多合并 50 笔，按三档护栏拆批对多余一腿发送保护限价只减单（LIMIT/IOC），以限价封顶替代无保护市价扫穿。'
        : '停用后仍监测 ADL。在途保护单仍须按原号核对。',
      state.portfolio ? '授权仅对本组生效。共享合约的 ADL 按各组当前任务创建时间从早到晚分摊。原号不明或分摊涉及的任一组未授权，相关组合转人工核对。' : '',
      enable ? '护栏：首单 90 秒内准入，1/2/3 档单批上限 10,000 / 20,000 / 30,000 USD（扫单冲击限 12 / 25 / 50 bp，保护缓冲 5 / 8 / 15 bp，且不超合约 maxLimit 与安全深度 85%），最多 100 批，执行窗 300 秒（单事件 360 秒，同侧合并上限 50 笔 / 600 秒）；盘口点差与最优价偏离标记价限 100 bp。' : '',
      enable ? '空闲保护重启超过 30 秒也会复核。账户、历史委托和双腿持仓一致后自动恢复授权。停机期间发现新 ADL 转人工。正在处理的 ADL 仅在重启间隔 ≤30 秒、续接 ≤2 次且核实无冲突时继续。' : '',
      enable ? '深度不足或 IOC 未成交时自动升档或缩批，满成后回落 1 档控制滑点。订单 WS 断线重连，短暂的行情滞后、挂单滞留或部分成交将按原号核清后续跑。双侧 ADL、冲突证据、外部挂单、致命拒单、急停或超恢复预算时停下转人工。不会补仓或重启原任务。' : '',
    ].filter(Boolean).join('\n');
    if (!await (enable ? tradeDialog : dialog).confirm(message, { title: enable ? '确认开启 ADL 自动只减' : '停用 ADL 自动只减',
      confirmLabel: enable ? '确认开启实盘保护' : '确认停用', tone: 'danger' })) return;
    const current = latest.current;
    if ((enable && tradeInvalid()) || current.unavailable || current.state?.bindingVersion !== state.bindingVersion ||
        current.state.revision !== state.revision || (enable && (!current.state.adl?.canArm || !positionVersion ||
        current.state.account?.positionVersion !== positionVersion))) throw new Error('持仓或任务已变化，请重新确认');
    await write('rebalance-config', { bindingVersion: state.bindingVersion, revision: state.revision,
      config: { adl: enable, pair: pairKey(pair), ...(enable ? { positionVersion, restoreIdle: true } : {}) } });
  });
  const reconcileRebalance = () => perform(async () => {
    if (!state || unavailable || !state.rebalance?.pending) return;
    await write('control', { action: 'reconcile-rebalance', jobId: 'rebalance' });
  });

  const leverage = async (venue: Venue, value: string, symbol?: string): Promise<boolean> => {
    let submitted = false;
    await perform(async () => {
      if (!state || !account || unavailable || tradeInvalid()) return;
      const { request, error, detail } = leverageDraft(state, venue, value, serverNow(), symbol);
      if (!request) throw new Error(error ?? '请核对最新账户和杠杆');
      const displaySym = symbol ?? (isLegacyVenue(venue) ? legacyKoruSymbol(venue) : venue);
      const isLegacyLev = isLegacyVenue(venue) && displaySym === legacyKoruSymbol(venue);
      const question = [
        'CrossEx 账户 ' + request.uid + ' · ' + VENUE[venue] + ' ' + displaySym,
        '实仓 ' + request.expectedPosition + ' ' + (sizeLabel(baseCoinOf(displaySym) ?? '标的单位')) + '，杠杆从 ' + (request.expectedLeverage || '—') + '× 调至 ' + value + '×。',
        detail, '当前可用保证金 ' + num(account.available, 4) + (isLegacyLev ? ' USDT。' : ' USD。'),
        '只修改该合约的交易所杠杆，不改变持仓数量。实际保证金以交易所回读为准。',
      ].filter(Boolean).join('\n');
      if (!await tradeDialog.confirm(question, { title: '修改实盘杠杆', confirmLabel: '确认修改杠杆', tone: 'danger' })) return;
      const current = latest.current;
      const fresh = current.state && leverageDraft(current.state, venue, value, current.serverNow(), symbol);
      if (tradeInvalid() || current.unavailable || current.state?.bindingVersion !== state.bindingVersion ||
          fresh?.request?.uid !== request.uid || fresh.request.revision !== request.revision ||
          fresh.request.positionVersion !== request.positionVersion ||
          fresh.request.expectedPosition !== request.expectedPosition || fresh.request.expectedLeverage !== request.expectedLeverage) {
        throw new Error(fresh?.error ?? '账户、任务、持仓或杠杆已变化，请重新确认');
      }
      await write('leverage', request);
      submitted = true;
    });
    return submitted;
  };

  const maxLeverage = () => perform(async () => {
    if (!state || marketOnly || unavailable || switchingShort || tradeInvalid()) return;
    const { request, error, rows } = pairLeverageDraft(state, activePair, serverNow());
    if (!request) throw new Error(error ?? '请核对两腿杠杆');
    const details = rows.map(({ leg, limit }) => {
      const { approval: a, unit, qty, base } = limit!;
      const change = a.expectedLeverage === a.leverage ? a.leverage + '× 已达标，跳过'
        : a.expectedLeverage + '× → ' + a.leverage + '×';
      return [VENUE[leg.venue] + ' · ' + a.symbol + ' · ' + (leg.side === 'LONG' ? '多' : '空'),
        '实仓 ' + a.expectedPosition + '，' + change,
        '最大总持仓约 ' + qty + ' ' + base + '，名义上限 ' + a.maxNotional + ' ' + unit].join('\n');
    });
    const question = ['CrossEx 账户 ' + request.uid, ...details,
      '按当前标记价估算数量。只调整杠杆，持仓数量不变。逐腿核实后再继续，失败时已生效的调整会保留。'].join('\n\n');
    if (!await tradeDialog.confirm(question, { title: '两腿调至上限杠杆', confirmLabel: '确认调整两腿杠杆', tone: 'danger' })) return;
    const current = latest.current;
    const fresh = current.state && pairLeverageDraft(current.state, activePair, current.serverNow());
    if (tradeInvalid() || current.unavailable || current.activeKey !== activeKey ||
        JSON.stringify(fresh?.request) !== JSON.stringify(request)) {
      throw new Error(fresh?.error || '账户、配对、持仓或上限已变化，请重新确认');
    }
    await write('leverage', request);
  });

  const settleLeverage = () => perform(async () => {
    const pending = state?.pendingLeverage;
    if (unavailable || !pending || !account || !canSettleLeverage(state, serverNow())) return;
    const { venue, target, requestId, symbol: pendingSym } = pending;
    const sym = pendingSym ?? (isLegacyVenue(venue) ? legacyKoruSymbol(venue) : '');
    const observed = sym ? (accountLevFor(account, sym) ?? '') : '';
    const pos = sym ? accountPosFor(account, sym) : '0';
    const prompt = '账户 ' + account.uid + ' 的 ' + (sym || VENUE[venue]) + ' 实仓 ' + pos + ' 股，目标 ' + target + '×，当前读数 ' +
      observed + '×。\n仅在已到 CrossEx 核实最终杠杆，确认原请求不再执行后继续。将按现场结果结清原号，不再修改杠杆。\n原号 ' + requestId;
    if (!await dialog.confirm(prompt, { title: '核实未决杠杆', confirmLabel: '确认按现场杠杆结清', tone: 'danger' })) return;
    const current = latest.current;
    const curAcc = current.state?.account;
    if (current.unavailable || current.state?.bindingVersion !== state.bindingVersion || current.state.revision !== state.revision ||
        current.state.pendingLeverage?.requestId !== requestId || curAcc?.uid !== account.uid ||
        curAcc.positionVersion !== account.positionVersion || (sym && accountPosFor(curAcc, sym) !== pos) ||
        (sym && accountLevFor(curAcc, sym) !== observed) || !canSettleLeverage(current.state, current.serverNow())) {
      throw new Error('账户、任务、持仓或实际杠杆已变化，请重新核对');
    }
    await write('settle-leverage', { pendingRequestId: requestId, uid: account.uid, observed,
      revision: state.revision, positionVersion: account.positionVersion });
  });

  const seal = (operation: string, requestId: string) => perform(async () => {
    const outstanding = () => {
      if (latest.current.state?.sessionScope !== sessionScope) return false;
      const matching = sessionPending('crossex', sessionScope).filter(item => item.requestId === requestId);
      return matching.length === 1 && matching[0].operation === operation;
    };
    if (unavailable || !outstanding()) return;
    const text = 'CrossEx · ' + operation + '\n原号 ' + requestId +
      '\n仅封存未到达服务的原号，封存后该编号的迟到请求将被拒绝。已受理的请求仍会执行。此操作不会停止任务、撤单或平仓。';
    if (!await dialog.confirm(text, { title: '封存未到达的原号', confirmLabel: '确认核查并封存', tone: 'danger' })) return;
    if (!dialog.isAlive() || latest.current.unavailable || !outstanding()) return;
    const token = revision.current;
    readFence.current.bump();
    try {
      const result = await api<{state: string}>('/api/crossex/seal', { body: { requestId, operation, sessionScope, confirm: true } })
        .catch(error => {
          if (error instanceof ApiError && error.status === 401) onExpired();
          throw new Error('无法核实原请求或请求仍在处理中，已保留原号');
        });
      if (result?.state !== 'accepted' && result?.state !== 'rejected') throw new Error('无法确认封存结果，已保留原号');
      if (outstanding() && !acknowledgeTradeRequest('crossex', requestId, sessionScope)) throw new Error('原号已核实，本地回执未能清除，请重新核对');
      if (token !== revision.current) return;
      setBanner({ tone: 'info', text: result.state === 'accepted' ? confirmedDomainTrade(requestId) : '原请求未受理，已封存原号 ' + requestId });
    } finally {
      readFence.current.bump();
      if (token === revision.current) await latest.current.refresh();
    }
  });

  const savePlan = (draft: PausedDraft) => perform(async () => {
    const scope = state && editScope(state, serverNow());
    if (unavailable || !job || !state || !scope) throw new Error('请先核对暂停任务和最新账户');
    const { fields, remaining } = pausedChanges(job, draft);
    const text = [
      '账户 ' + scope.uid + ' · 任务 ' + job.id,
      '已完成 ' + job.done + '，剩余 ' + scope.remaining + ' → ' + remaining,
      '原计划\n' + summary(job.plan, job.exitTriggered, { portfolio: state.portfolio, recovery: 'none', job }),
      '修改后\n' + summary({ ...job.plan, ...fields }, job.exitTriggered, { portfolio: state.portfolio, recovery: 'none' }),
      '保存后保持暂停，继续实盘需另行确认。',
    ].join('\n\n');
    if (!await dialog.confirm(text, { title: 'CrossEx · 核对任务参数', confirmLabel: '确认保存', tone: 'danger' })) return;
    const current = latest.current;
    const fresh = current.state && editScope(current.state, current.serverNow());
    if (!dialog.isAlive() || current.unavailable || !fresh || fresh.jobId !== scope.jobId ||
        fresh.bindingVersion !== scope.bindingVersion || fresh.uid !== scope.uid || fresh.revision !== scope.revision ||
        fresh.remaining !== scope.remaining || current.state?.sessionScope !== state.sessionScope) {
      throw new Error('暂停后账户或任务已变化，请重新核对');
    }
    await write('control', { action: 'edit-plan', ...scope, ...fields });
  });

  const sameRunningRow = (row: PortfolioRow, target: PortfolioRow) => row.key === target.key && samePair(row.pair, target.pair) &&
    row.job?.status === 'running' && row.job.id === target.job?.id && samePair(resolvePair(row.job.plan), target.pair);
  const control = (action: Exclude<Control, 'edit-plan' | 'resolve-conflict' | 'handoff-conflict'>, pauseRow?: PortfolioRow) => perform(async () => {
    if (pauseRow && (action !== 'pause' || !state?.portfolio?.pairs.includes(pauseRow) || !sameRunningRow(pauseRow, pauseRow))) return;
    const job = pauseRow ? pauseRow.job : switchingPair ? null : state?.job;
    if (!job) return;
    if (action === 'archive-missing') {
      if (unavailable || !state || !job.pending || !canArchiveMissing(state, serverNow())) return;
      const pendingText = job.pending.text;
      const text = '任务 ' + job.id + '\n原号 ' + pendingText +
        '\n仅在已到 CrossEx 确认该委托从未创建、三个 KORU 合约均已空仓且没有挂单后继续。服务会复核并记录人工归档，不会补发委托。';
      if (!await dialog.confirm(text, { title: '归档查无委托', confirmLabel: '确认从未创建并归档', tone: 'danger' })) return;
      const current = latest.current;
      if (current.unavailable || current.state?.job?.id !== job.id || current.state.job.pending?.text !== pendingText ||
          current.state.bindingVersion !== state.bindingVersion || !canArchiveMissing(current.state, current.serverNow())) {
        throw new Error('未决委托或账户现场已变化，请重新核对');
      }
      await write('control', { action, jobId: job.id, pendingText });
      return;
    }
    if (action === 'resume' && tradeInvalid()) return;
    const resume = action === 'resume' && state ? resumeScope(state, serverNow()) : null;
    if (action === 'resume' && !resume) throw new Error('请重新核实账户和剩余数量');
    const resumeHedge = action === 'resume-hedge' && state ? resumeHedgeScope(state, serverNow()) : null;
    if (action === 'resume-hedge' && !resumeHedge) throw new Error('请重新核实账户、残腿股数与杠杆状态');
    const groupHandoff = action === 'handoff' && state?.portfolio && heldRows(state).length > 1;
    const reviewClose = job.status === 'review' && job.plan.action === 'close' && job.plan.mode === 'maker' &&
      !isLegacyExecution(job.plan) && (action === 'handoff' || action === 'stop');
    if (groupHandoff && !handoffReady(state!, activeKey)) throw new Error('请先停止全部任务，关闭自动保护并核清原单、杠杆和在途委托');
    const body = groupHandoff
      ? { action, jobId: job.id, version: handoffVersion(state!), bindingVersion: state!.bindingVersion, revision: state!.revision }
      : resume
      ? { action, jobId: job.id, ...resume, ...executionGrants(job.plan) }
      : resumeHedge
        ? { action, jobId: job.id, uid: resumeHedge.uid, residualQty: resumeHedge.residualQty, revision: resumeHedge.revision, mode: resumeHedge.mode }
        : { action, jobId: job.id, ...(reviewClose && { revision: state!.revision }) };
    const label = {
      pause: '暂停', resume: '继续实盘', 'resume-hedge': '继续等价差补对冲',
      stop: reviewClose ? '核实归属并停止' : '停止任务', reconcile: '核对订单与持仓', handoff: '确认外部全平',
    }[action];
    const maker = isMakerMode(job.plan.mode) && MAKER_MODES[job.plan.mode].label;
    const jobPair = resolvePair(job.plan);
    const { makerSpec: jobMakerSpec } = resolveRoleSpecs(jobPair, resolveMakerLeg(job.plan));
    const jobMakerLabel = isLegacyExecution(job.plan) ? 'Gate' : formatLegShort(jobMakerSpec);
    const what = job.autoResume && action === 'pause' && job.status !== 'running' ? '停止自动恢复。未决委托和单腿须人工核对，核清后可继续。'
      : reviewClose && action === 'stop' ? job.message + '\n请先按原号核对成交和两腿实仓。确认后系统将核实本组持仓归属并停止任务，保留现有仓位。'
      : resume ? '账户 ' + resume.uid + (isLegacyExecution(job.plan) ? ' · 每腿剩余 ' : ' · 主腿剩余 ') + resume.remaining + ' ' + sizeLabel(baseCoinOf(jobPair.legA.symbol) ?? '标的单位') + '。继续执行原计划，有效期重新计为 24 小时，仍有单腿成交风险。\n' + summary(job.plan, job.exitTriggered, { portfolio: state?.portfolio })
      : resumeHedge ? '账户 ' + resumeHedge.uid + ' · 未对冲残腿 ' + resumeHedge.residualQty + ' 股（参考 Gate 成交均价 ' + resumeHedge.gateAvgPrice + ' USDT）。\n恢复后将按每 2 秒自动巡检 ' + VENUE[job.plan.short] + ' 盘口，待价差与深度达标后用 FOK 自动补对冲，有效期重新计为 24 小时。' + (canAutoResume(job.plan) ? '补齐并核清后自动继续剩余批次。' : maker ? maker + ' 任务补齐残腿后会自动暂停，不会自动挂出下一笔 ' + maker + ' 委托。' : '在残腿完全配平前不会开启新批次。')
        : groupHandoff ? formatPairLabel(jobPair) + '\n仅在已人工平掉本组份额、全部任务停稳满 10 秒且没有挂单后确认。共享合约请保留其他组的持仓。服务将间隔 3 秒核对两次全户实仓，仅清除本组归属并终止本组计划。不会下单。'
        : action === 'handoff' ? '仅在已人工平掉全部归属合约仓位，且任务最后更新已满 10 秒后确认。服务将间隔 3 秒复查空仓，核实后清除本模块持仓并终止原计划。此操作不会下单。'
          : action === 'reconcile' ? (maker ? '如本任务仍有 ' + jobMakerLabel + ' ' + maker + ' 挂单，将尝试撤销余单。' : '') + '按原编号查询委托并与实际持仓核对。此操作不会补单、平仓或清除本地持仓。'
            : '停止追加新批次。' + (maker ? '将尝试撤销 ' + jobMakerLabel + ' ' + maker + ' 余单，撤单期间仍可能成交并触发' + (usesAnyMarketHedge(job.plan) ? '市价' : ' IOC ') + '对冲。' : '当前批次可能继续发出对冲腿。') +
              '已有仓位不会自动平仓。' + (job.plan.exit ? '条件退出授权结束，须重新预览。' : action === 'pause' ? '核实后可继续。' : '此任务不能恢复。');
    const confirm = (original?: string) => (resume ? tradeDialog : dialog).confirm(scopedStopQuestion(original, (pauseRow ? formatPairLabel(pauseRow.pair) + '\n' : '') + '任务 ' + job.id + '\n' + what), {
      title: 'CrossEx · ' + (groupHandoff ? '本组外部平仓交接' : label),
      confirmLabel: groupHandoff ? '确认仅交接本组' : action === 'handoff' ? '确认已全平并交接' : '确认' + label,
      tone: action === 'resume' || action === 'resume-hedge' || action === 'stop' || action === 'handoff' ? 'danger' : 'default',
    });
    // 自动恢复会在确认期间切换任务状态。暂停和停止对这几种状态的含义相同，由服务端复核。
    const same = (current: State | null) => pauseRow
      ? dialog.isAlive() && current?.sessionScope === sessionScope && current?.bindingVersion === state?.bindingVersion &&
        !!current?.portfolio?.pairs.some(r => sameRunningRow(r, pauseRow))
      : dialog.isAlive() && current?.job?.id === job.id &&
      current.bindingVersion === state?.bindingVersion && current.sessionScope === sessionScope && matchesPortfolio(current, activeKey) &&
      (!reviewClose || current.revision === state?.revision) &&
      (current.job.status === job.status || (Boolean(job.autoResume) && (action === 'pause' || action === 'stop') &&
        ['running', 'paused', 'review'].includes(current.job.status)));
    if (action === 'stop' || action === 'pause') {
      await write('control', body, {
        target: action + '/' + job.id + (reviewClose ? '/review/' + state!.revision : ''), confirmFirst: true, checkFirst: !!pauseRow, confirm,
        visible: () => same(latest.current.state), current: async () => same(await api<State>(latest.current.path)),
      }, pauseRow);
    } else if (await confirm()) {
      const current = latest.current;
      if (current.unavailable || !current.state || !same(current.state)) throw new Error('任务状态已变化，请重新核对');
      if (action === 'handoff' && (!state || !sameHandoff(state, current.state) ||
        (groupHandoff && !handoffReady(current.state, activeKey)))) throw new Error('组合或账户已变化，请重新核对');
      if (resume) {
        const fresh = resumeScope(current.state, current.serverNow());
        if (tradeInvalid() || current.state.bindingVersion !== state?.bindingVersion || resume.uid !== fresh?.uid ||
            resume.remaining !== fresh.remaining || resume.revision !== fresh.revision ||
            resume.mode !== fresh.mode || resume.makerLeg !== fresh.makerLeg ||
            resume.hedgeOrderType !== fresh.hedgeOrderType) {
          throw new Error('账户、任务或剩余股数已变化，请重新核对');
        }
      }
      if (resumeHedge) {
        const fresh = resumeHedgeScope(current.state, current.serverNow());
        if (current.state.bindingVersion !== state?.bindingVersion || resumeHedge.uid !== fresh?.uid ||
            resumeHedge.residualQty !== fresh?.residualQty || resumeHedge.revision !== fresh?.revision ||
            resumeHedge.mode !== fresh?.mode) {
          throw new Error('账户、任务或残腿股数已变化，请重新核对');
        }
      }
      await write('control', body);
    }
  }, action === 'pause' || action === 'stop');

  const resolveConflict = (slot: ConflictSlot) => perform(async () => {
    if (unavailable || !state || !job) return;
    const target = resolveConflictTarget(state, serverNow(), slot);
    if (!target) throw new Error(conflictResolveBarrier(state, serverNow(), slot) ?? '请刷新最新账户快照后再核实');
    const label = slot === 'ioc'
      ? VENUE[target.intent.venue] + (isMarketOrder(target.intent) ? ' 市价对冲' : ' IOC 对冲')
      : VENUE[target.intent.venue] + ' 委托';
    const text = [
      'CrossEx 账户 ' + target.uid + ' · 任务 ' + job.id,
      '冲突委托：' + label + ' ' + (target.intent.side === 'BUY' ? '买' : '卖') + ' ' + target.intent.qty + ' 股',
      '原号 ' + target.intent.text + ' · 订单号 ' + (target.orderId ?? '待核实'),
      '当前实仓：Gate ' + target.expectedGate + ' / Binance ' + target.expectedBinance + ' / OKX ' + target.expectedOkx + ' 股（无挂单）。',
      '服务将按原号核查交易所终态，并间隔 3 秒做两次独立实仓复核；仅当终态回报完整且实仓与结清后预期持仓精确一致时才入账并解除冲突。不会撤单、补单或平仓。',
    ].join('\n');
    if (!await dialog.confirm(text, { title: '核实并结清冲突委托', confirmLabel: '确认核实并结清', tone: 'danger' })) return;
    const current = latest.current;
    const fresh = current.state ? resolveConflictTarget(current.state, current.serverNow(), slot) : null;
    if (current.unavailable || current.state?.bindingVersion !== state.bindingVersion ||
        current.state.job?.id !== job.id || !fresh ||
        fresh.uid !== target.uid || fresh.revision !== target.revision ||
        fresh.intent.text !== target.intent.text || fresh.positionVersion !== target.positionVersion ||
        fresh.expectedGate !== target.expectedGate || fresh.expectedBinance !== target.expectedBinance ||
        fresh.expectedOkx !== target.expectedOkx) {
      throw new Error('账户、任务或实仓已变化，请重新核对');
    }
    await write('control', {
      action: 'resolve-conflict', jobId: job.id, slot, pendingText: target.intent.text,
      uid: target.uid, revision: target.revision,
      expectedGate: target.expectedGate, expectedBinance: target.expectedBinance, expectedOkx: target.expectedOkx,
      ...(target.positionVersion !== undefined ? { positionVersion: target.positionVersion } : {}),
    });
  });

  const handoffConflict = (rebalance = false) => perform(async () => {
    if (unavailable || !state || !canHandoffConflict(state, serverNow(), rebalance)) return;
    const pendingText = rebalance ? state.rebalance?.pending?.clientOrderId : job?.pending?.text;
    const iocText = rebalance ? undefined : job?.ioc?.text;
    const jobId = rebalance ? 'rebalance' : job?.id;
    const uid = account ? account.uid : state.conflictUid;
    if (!uid || !jobId || (!pendingText && !iocText)) return;
    const rev = state.revision;
    const texts = [pendingText, iocText].filter(Boolean).join(' / ');
    const unknown = state.unknownIocHandoffAfter != null;
    const text = [
      'CrossEx 账户 ' + uid + (rebalance ? ' · 调仓委托' : ' · 任务 ' + jobId),
      (unknown ? '对冲原号 ' : '冲突原号：') + texts,
      ...(!account ? ['账户分仓读数不可用。请先在 CrossEx 核实本组平仓结果及其他组合应保留的份额。'] : []),
      unknown ? '请确认已在 CrossEx 核对原号，撤清全部挂单，手动平掉本组全部仓位并保留其他组份额。'
        : state.conflictUid || heldRows(state).length > 1
        ? '仅在原委托无法按终态结清、已撤清挂单且本组份额已平至 0 股并满 120 秒观察期后继续。共享合约须保留其他组合份额。'
        : '仅在确认原委托无法按终态结清、已在 CrossEx 撤清全部挂单并将全部归属合约平至 0 股且满 120 秒观察期后继续。',
      unknown ? '服务将按原号查询三次，核查委托与成交历史，并间隔至少 3 秒复核两次实仓。通过后永久停止原计划，撤销本组自动授权，不补发。成交结果仍未知，不记为零成交。'
        : '服务将间隔 3 秒做两次空仓复核，通过后清空本组持仓归属与冲突记录并永久停止原计划。此操作不会下单，也不会伪造委托成交记录。',
    ].join('\n');
    if (!await dialog.confirm(text, { title: unknown ? '对冲结果未知，确认外部全平交接' : '冲突已在外部全平交接',
      confirmLabel: unknown ? '确认全平并永久停止' : '确认已全平并交接', tone: 'danger' })) return;
    const current = latest.current;
    const fresh = current.state;
    if (current.unavailable || !fresh || !sameHandoff(state, fresh) || fresh.job?.id !== job?.id ||
        fresh.conflictHandoffAfter !== state.conflictHandoffAfter || fresh.conflictUid !== state.conflictUid ||
        fresh.unknownIocHandoffAfter !== state.unknownIocHandoffAfter ||
        fresh.account?.uid !== account?.uid ||
        (rebalance ? fresh.rebalance?.pending?.clientOrderId !== pendingText :
          fresh.job?.pending?.text !== pendingText || fresh.job?.ioc?.text !== iocText) ||
        !canHandoffConflict(fresh, current.serverNow(), rebalance)) {
      throw new Error('账户、任务或冲突状态已变化，请重新核对');
    }
    await write('control', {
      action: 'handoff-conflict', jobId, uid, revision: rev,
      ...(unknown && { unknownIoc: true, bindingVersion: state.bindingVersion }),
      ...(state.portfolio && { version: handoffVersion(state) }),
      ...(pendingText !== undefined ? { pendingText } : {}),
      ...(iocText !== undefined ? { iocText } : {}),
    });
  });

  return {
    boardExitHost, setBoardExitHost, earningsExitHost, setEarningsExitHost,
    additionRow, additionDisabled, fillAddition, fillClose, cancelAddition: () => selectPair(activePair, entryDraft(activePair)),
    activeKey, switchingPair, portfolioFull, anyRunning, anyOccupied, rebalanceDrafts, pausedDrafts, changePortfolio,
    toggleAdl, reviewing, draft, activePair, marketOnly, hyperliquidUnavailable, asterUnavailable, canDisarmAdl, mainSymbol, onMainConflict, mainBlocked, tradeScope, isLegacyPair, isLegacyExec, selectPair, edit, estimate, existingQty, preview: livePreview, clearPreview: () => setPreview(null), getPreview, start,
    balancePreview: liveBalancePreview, clearBalancePreview: () => setBalancePreview(null), getBalancePreview, executeBalance,
    rebalancePreview: liveRebalancePreview, clearRebalancePreview: () => setRebalancePreview(null), getRebalancePreview, executeRebalance, saveRebalanceConfig, reconcileRebalance,
    state, resource, busy, stopBusy: halting || retired, busyJob, unavailable, switching, switchingShort, loadingHistory, stale, now, deny, setup, leverage, maxLeverage, settleLeverage, control, savePlan, resolveConflict, handoffConflict, seal,
    banner: banner?.untilRevisionChanges === undefined || banner.untilRevisionChanges === state?.revision ? banner : null,
  };
}

export type CrossExVM = ReturnType<typeof useCrossEx>;
