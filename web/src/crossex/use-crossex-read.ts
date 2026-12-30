import { currentAsterQuote, hasAsterLeg } from '../../../src/crossex/aster-rules.ts';
import { mainHyperliquidQuote } from '../../../src/crossex/limit-orders.ts';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import { accountWindow } from './crossex-display.ts';

const active = (job: Job | null | undefined) => !!job && (['running', 'paused', 'review'].includes(job.status) || !!job.pending || !!job.ioc);

export function useCrossExRead(
  draft: Draft, hasPreview: boolean, onExpired: () => void, retired: boolean, showHistory: boolean, initialPair?: PairConfig,
) {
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
  const [retryPath, setRetryPath] = useState<string | null>(null);
  const resource = useLiveResource<State>(path, {
    onExpired, intervalMs: retryPath === path ? 500 : 2000, timeoutMs: 15000, clearOnError: readAccessDenied, read: readState,
  });
  const { refresh, status } = resource;
  const accessDenied = readAccessDenied(resource.error);
  // 首次取历史或切腿途中切到后台，保持已有工作区挂载。旧快照只供切换期间展示。
  const awaitingRead = status === 'loading' || (status === 'paused' && !resource.error);
  const clearCache = retired || accessDenied || status === 'offline' || (!resource.data && !awaitingRead);
  if (clearCache) retained.current = null;
  else if (resource.data) retained.current = { data: resource.data, receivedAt: resource.receivedAt };
  const fallback = !clearCache && !resource.data && awaitingRead ? retained.current : null;
  const state = accessDenied ? null : (resource.data ?? fallback?.data ?? null);
  const receivedAt = accessDenied ? null : (resource.data ? resource.receivedAt : (fallback?.receivedAt ?? null));
  const receivedAtRef = useRef<number | null>(receivedAt);
  receivedAtRef.current = receivedAt;
  const needSecondClock = Boolean(hasPreview || active(state?.job));
  const [rawClock, setRawClock] = useState(() => Date.now());
  const previous = useRef<ReturnType<typeof accountWindow> | null>(null);
  const timing = state && receivedAt ? accountWindow(previous.current, state, activeKey, receivedAt) : null;
  const deadline = timing?.changing ? timing.until : null;
  useLayoutEffect(() => {
    if (!resource.data || !receivedAt || retired || resource.error) {
      if (clearCache) previous.current = null;
      setRetryPath(null);
      return;
    }
    // 立即采用缺账户的快照。仅首轮竞争提前一次同订阅轮询，继续沿用隐藏暂停、取消和写入代次。
    const last = previous.current;
    const next = accountWindow(last, resource.data, activeKey, receivedAt);
    previous.current = next;
    setRetryPath(next.changing && next.until > Date.now() && (!last?.changing || next.scope !== last.scope) ? path : null);
  }, [resource.data, receivedAt, resource.error, path, activeKey, retired, clearCache]);
  useEffect(() => {
    if (deadline === null || retired) return;
    // 即使下一次请求悬挂，也要按原快照剩余时效恢复警示。
    const timer = setTimeout(() => setRawClock(Date.now()), Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline, retired]);
  const accountUpdating = deadline !== null && Date.now() < deadline && !retired && !resource.error &&
    status !== 'offline' && validSessionScope(state?.sessionScope);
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
  const unavailable = retired || switchingPair || status !== 'ready' || stale || !validSessionScope(sessionScope);
  return {
    activePair, activeKey, isLegacyPair, isLegacyExec, resource, path, refresh, readFence, now, serverNow, stale, state,
    switchingPair, portfolioFull, hyperliquidUnavailable, asterUnavailable, mainSymbol, mainBlocked, mainLeg, asterSelected,
    canDisarmAdl, marketOnly, onMainConflict, pairScope, account, job, accountId, busyJob, anyRunning, anyOccupied,
    switchingShort, loadingHistory, switching, sessionScope, unavailable, retired, accountUpdating,
    historyChanging: !!timing?.changing && !!state?.historyError,
  };
}
