import { currentAsterQuote, hasAsterLeg } from '../../../src/crossex/aster-rules.ts';
import { mainHyperliquidQuote } from '../../../src/crossex/limit-orders.ts';
import { CrossTabContext } from '../arbitrage/cross-tab.ts';
import { useCallback, useContext, useEffect, useLayoutEffect, useReducer, useRef, useState, useSyncExternalStore } from 'react';
import type { Job, PairConfig, State } from '../../../src/crossex/types.ts';
import { isLegacyExecution, isLegacyKoruPair, isTradingPair, legacyKoruSymbol, pairKey, samePair,
} from '../../../src/crossex/pair.ts';
import { api } from '../api.ts';
import { validSessionScope } from '../domain-trade-requests.ts';
import { readAccessDenied } from '../live-resource.ts';
import { startCoarseClock, useLiveResource } from '../use-live-resource.ts';
import { activePairOfDraft, type Draft, STATE_PATH } from './crossex-form.ts';
import { createWriteReadFence } from './crossex-write.ts';
import { matchesPortfolio, portfolioOccupied } from './portfolio-form.ts';
import { accountWindow, crossReadClock as clock } from './crossex-display.ts';

// TimedRead is shared by URL. A channel remount or a second read-only subscriber must
// observe the same write generation and monotonic clock as the original subscriber.
const crossReadFence = createWriteReadFence();
type TimedRead = { state: State; startedAt: number; receivedAt: number; key: string };
const active = (job: Job | null | undefined) => !!job && (['running', 'paused', 'review'].includes(job.status) || !!job.pending || !!job.ioc);

export function useCrossExRead(
  draft: Draft, hasPreview: boolean, onExpired: () => void, retired: boolean, showHistory: boolean, initialPair?: PairConfig,
) {
  const retained = useRef<TimedRead | null>(null);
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
  const readFence = useRef(crossReadFence);
  const readState = useCallback((signal: AbortSignal) =>
    readFence.current.read(async s => {
      // 写入代次变化会重新请求。只有获采纳的响应及其请求起点会一起进入页面。
      const startedAt = clock();
      const snapshot = await api<State>(path, { signal: s, timeoutMs: 15000 });
      if (!matchesPortfolio(snapshot, activeKey)) throw new Error('返回的组合或任务与所选双腿不符，请重新读取');
      return { state: snapshot, startedAt, receivedAt: clock(), key: activeKey };
    }, signal), [path, activeKey]);
  const [retryPath, setRetryPath] = useState<string | null>(null);
  const source = useLiveResource<TimedRead>(path, {
    onExpired, intervalMs: retryPath === path ? 500 : 2000, timeoutMs: 15000, clearOnError: readAccessDenied, read: readState,
  });
  // React can defer the resource's pause render until after a rapid hide/show.
  // Revoke that exact snapshot synchronously, including while the resume read is in flight.
  const paused = useRef(new WeakSet<TimedRead>());
  const onPause = useCallback((notify: () => void) => {
    const suspend = () => {
      if (!document.hidden || !retained.current) return;
      paused.current.add(retained.current);
      notify();
    };
    document.addEventListener('visibilitychange', suspend);
    return () => document.removeEventListener('visibilitychange', suspend);
  }, []);
  const restoring = useSyncExternalStore(onPause, () => !!source.data && paused.current.has(source.data), () => false);
  const resource = restoring && source.status === 'ready'
    ? { ...source, status: 'paused' as const, resuming: true } : source;
  const { refresh, status } = resource;
  const accessDenied = readAccessDenied(resource.error);
  const tab = useContext(CrossTabContext);
  useLayoutEffect(() => {
    if (accessDenied || retired) tab?.clear();
  }, [accessDenied, retired, tab]);
  // 首次取历史或切腿途中切到后台，保持已有工作区挂载。旧快照只供切换期间展示。
  const awaitingRead = status === 'loading' || (status === 'paused' && !resource.error);
  const clearCache = retired || accessDenied || status === 'offline' || (!resource.data && !awaitingRead);
  if (clearCache) retained.current = null;
  else if (resource.data) retained.current = resource.data;
  const fallback = !clearCache && !resource.data && awaitingRead ? retained.current : null;
  const snapshot = accessDenied ? null : resource.data ?? fallback;
  const state = snapshot?.state ?? null;
  const needSecondClock = Boolean(hasPreview || active(state?.job));
  const [, tick] = useReducer(n => n + 1, 0);
  const previous = useRef<ReturnType<typeof accountWindow> | null>(null);
  const timing = snapshot && snapshot.key === activeKey
    ? accountWindow(previous.current, snapshot.state, snapshot.key, snapshot.startedAt) : null;
  const deadline = timing?.until;
  useLayoutEffect(() => {
    if (!resource.data || retired || resource.error) {
      // 切历史时读错也保留原截止时间，不保留账户。失权时连计时依据一起清除。
      if (retired || accessDenied) previous.current = null;
      setRetryPath(null);
      return;
    }
    // 立即采用缺账户的快照。仅首轮竞争提前一次同订阅轮询，继续沿用隐藏暂停、取消和写入代次。
    const last = previous.current;
    const { state, key, startedAt } = resource.data;
    const next = accountWindow(last, state, key, startedAt);
    previous.current = next;
    setRetryPath(next.changing && next.until > clock() && (!last?.changing || next.scope !== last.scope) ? path : null);
  }, [resource.data, resource.error, path, clock, retired, accessDenied]);
  const localNow = clock();
  const expired = deadline !== undefined && localNow >= deadline;
  useEffect(() => {
    if (deadline === undefined || expired || retired) return;
    // 轮询悬挂时普通快照也须准时失效。浏览器提前触发定时器时再等剩余时间。
    let timer: ReturnType<typeof setTimeout>;
    const check = () => {
      const left = deadline - clock();
      if (left > 0) timer = setTimeout(check, left);
      else tick();
    };
    check();
    return () => clearTimeout(timer);
  }, [deadline, expired, clock, retired]);
  const accountUpdating = !!timing?.changing && !expired && !retired && !resource.error &&
    status !== 'offline' && validSessionScope(state?.sessionScope);
  useEffect(() => startCoarseClock(needSecondClock ? 1000 : 2000, () => {
    if (needSecondClock || clock() - (retained.current?.startedAt ?? 0) >= 2200) tick();
  }), [needSecondClock, clock]);
  const serverNow = (at = clock()) => snapshot ? snapshot.state.now + Math.max(0, at - snapshot.startedAt) : Date.now();
  const now = serverNow(localNow);
  const bookTiming = snapshot && {
    serverAt: snapshot.state.now, startedAt: snapshot.startedAt, receivedAt: snapshot.receivedAt,
  };
  const stateExpired = !snapshot || localNow - snapshot.startedAt > 12000;
  const stale = stateExpired || (!!state?.account && expired);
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
  const marketOnly = !isTradingPair(activePair) || mainBlocked || portfolioFull;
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
  const scopeUnavailable = retired || switchingPair || status !== 'ready' || stateExpired || !!timing?.changing ||
    !validSessionScope(sessionScope);
  const serverExpired = state?.accountError === '账户现场已过期，请刷新';
  const unavailable = scopeUnavailable || stale || serverExpired;
  // 只撤本组已有授权。账户到期后服务也可能直接撤下读数，仍须有有效的绑定与组合投影。
  const canRevoke = !scopeUnavailable && !switching && !resource.error && !!state?.configured && !!state.bindingVersion &&
    (!marketOnly || asterUnavailable) && (account ? !!account.uid && !state.accountError &&
      Number.isSafeInteger(account.at) && account.at <= state.now : serverExpired);
  const canDisarmAdl = canRevoke && !!state.ownedPair && samePair(state.ownedPair, activePair) &&
    !!(state.adl?.enabled || state.adl?.restoring);
  const canDisableRebalance = canRevoke && !!state.rebalance?.config.enabled && state.rebalance.authorizedPair === activeKey;
  return {
    activePair, activeKey, isLegacyPair, isLegacyExec, resource, path, refresh, readFence, now, serverNow, bookTiming, stale, state,
    switchingPair, portfolioFull, hyperliquidUnavailable, asterUnavailable, mainSymbol, mainBlocked, mainLeg, asterSelected,
    canDisarmAdl, canDisableRebalance, marketOnly, onMainConflict, pairScope, account, job, accountId, busyJob, anyRunning, anyOccupied,
    switchingShort, loadingHistory, switching, sessionScope, unavailable, retired, accountUpdating,
    historyChanging: !!timing?.changing && !!state?.historyError,
  };
}
