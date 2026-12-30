import { CrossTabContext, RestoreCrossInputs } from '../arbitrage/cross-tab.ts';
import { readAccessDenied } from '../live-resource.ts';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { BalancePreview, PairConfig, PortfolioRow, Preview, RebalancePreview, ShortVenue,
} from '../../../src/crossex/types.ts';
import { isMakerMode } from '../../../src/crossex/types.ts';
import { computePairPricing } from '../../../src/crossex/pair-pricing.ts';
import { canUseGenericMarketHedge, isLegacyKoruPair, hasLimitOnlyLeg, ownedSymbolMap, pairKey, READ_ONLY_MARKET,
  resolveMakerLeg, samePair } from '../../../src/crossex/pair.ts';
import { computePricing, evaluatePricing } from '../../../src/crossex/pricing.ts';
import Decimal from '../../../src/vendor/decimal.mjs';
import { validSessionScope } from '../domain-trade-requests.ts';
import { activePairOfDraft, additionDraft, closeQuickAmounts, closeFingerprint, rowCloseDraft,
  availableToCloseForPair, canAddToPair, DEFAULT_DRAFT, entryDraft, type Draft, type RebalanceDraftEnvelope,
  matchedBase, matchesAddition, ownershipError, type PausedDraft, toPlan } from './crossex-form.ts';
import type { CalloutTone } from '../StateViews.tsx';
import { currentTaskAccount } from './crossex-display.ts';
import type { useCrossExRead } from './use-crossex-read.ts';

type Banner = { tone: CalloutTone; text: string; untilRevisionChanges?: number; scope?: string };
export const errorText = (e: unknown) => e instanceof Error ? e.message : '请求失败，请核对服务状态';

export function useCrossExInputs(initialPair?: PairConfig) {
  const [draft, updateDraft] = useState(() => entryDraft(initialPair));
  // 只在本页、同一绑定和会话内保留输入值，绝不缓存预览或批准结果。
  const drafts = useRef(new Map<string, Draft>());
  const [banner, setBanner] = useState<Banner | null>(null);
  const [writing, setWriting] = useState(false);
  const [halting, setHalting] = useState(false);
  const busy = writing || halting;
  const lock = useRef(false);
  const stopLock = useRef(false);
  const revision = useRef(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [balancePreview, setBalancePreview] = useState<BalancePreview | null>(null);
  const [rebalancePreview, setRebalancePreview] = useState<RebalancePreview | null>(null);
  return {
    draft, updateDraft, drafts, banner, setBanner, busy, halting, setWriting, setHalting, lock, stopLock, revision,
    preview, setPreview, balancePreview, setBalancePreview, rebalancePreview, setRebalancePreview,
  };
}

export function useCrossExDrafts(inputs: ReturnType<typeof useCrossExInputs>, read: ReturnType<typeof useCrossExRead>) {
  const {
    draft, updateDraft, drafts, setBanner, revision, lock, stopLock, busy,
    preview, setPreview, balancePreview, setBalancePreview, rebalancePreview, setRebalancePreview,
  } = inputs;
  const {
    activePair, activeKey, isLegacyPair, isLegacyExec, resource, now, stale, state, switchingPair, marketOnly, account, job,
    accountId, busyJob, switchingShort, loadingHistory, sessionScope, unavailable, retired,
  } = read;
  const rebalanceDrafts = useMemo(() => new Map<string, RebalanceDraftEnvelope>(), [sessionScope, state?.bindingVersion]);
  const pausedDrafts = useMemo(() => new Map<string, { key: string; values: PausedDraft }>(), [sessionScope, state?.bindingVersion]);
  const tab = useContext(CrossTabContext);
  const restore = useContext(RestoreCrossInputs);
  const source = useRef(location.hash === '#/crossex/detail' ? '#/crossex' : location.hash);
  const previousScope = useRef(sessionScope);
  const previousBinding = useRef(state?.bindingVersion);
  const previousAccount = useRef(accountId);
  const firstRead = useRef(true);
  const denied = readAccessDenied(resource.error);
  const accountScope = state && validSessionScope(sessionScope) && state.bindingVersion && accountId
    ? JSON.stringify([sessionScope, state.bindingVersion, accountId]) : '';
  // An import always starts with a clean ticket. A returning tab may restore plain
  // opening fields only after the selected account, session and both legs match.
  const discard = useCallback(() => {
    firstRead.current = false;
    drafts.current.clear();
    updateDraft(current => entryDraft(activePairOfDraft(current)));
    revision.current++;
    setPreview(null);
    setBalancePreview(null);
    setRebalancePreview(null);
  }, [drafts, updateDraft, revision, setPreview, setBalancePreview, setRebalancePreview]);
  useLayoutEffect(() => {
    if (!tab) return;
    tab.discardActive = discard;
    return () => { tab.discardActive = null; };
  }, [tab, discard]);
  useLayoutEffect(() => { if (denied || retired) discard(); }, [denied, retired, discard]);
  const renderedRevision = revision.current;
  useLayoutEffect(() => {
    // A child catalog panel can revoke this draft in the same layout pass.
    if (renderedRevision !== revision.current || !tab || denied || retired || !state || switchingShort || resource.status !== 'ready') return;
    if (tab.scope && (tab.scope !== accountScope && (accountScope || !state.configured)
      || previousScope.current && previousScope.current !== sessionScope
      || previousBinding.current && previousBinding.current !== state.bindingVersion)) tab.clear();
    if (!accountScope || unavailable) return;
    if (firstRead.current) {
      firstRead.current = false;
      const saved = restore && revision.current === 0 && tab.scope === accountScope && tab.inputs.get(activeKey);
      if (saved && samePair(activePairOfDraft(saved), activePair)) {
        updateDraft({ ...saved, pair: activePair });
        return;
      }
    }
    tab.scope = accountScope;
    tab.lastPair = activePair;
    tab.lastHref = source.current;
    if (busy) return;
    if (draft.action === 'open' && !draft.addition && !draft.closeBasis) {
      tab.inputs.set(activeKey, draft);
    } else tab.inputs.delete(activeKey);
  }, [tab, restore, denied, retired, state, switchingShort, resource.status, accountScope, unavailable, busy, activeKey, draft]);
  useLayoutEffect(() => {
    const accountChanged = previousAccount.current && accountId && previousAccount.current !== accountId;
    if (accountId) previousAccount.current = accountId;
    if (!sessionScope || (!accountChanged && sessionScope === previousScope.current && state?.bindingVersion === previousBinding.current)) return;
    // 账户或会话已切换时，仅保留所选双腿。单组快照也不能沿用旧账户的输入。
    if (previousScope.current) {
      drafts.current.clear();
      updateDraft(entryDraft(activePair));
    }
    previousBinding.current = state?.bindingVersion;
    const sessionChanged = previousScope.current !== sessionScope;
    previousScope.current = sessionScope;
    setBanner(null);
    // 同一会话内换绑时保留原确认的失效提示。预览与旧账户输入仍立即清除。
    if (sessionChanged) revision.current++;
    setPreview(null);
    setBalancePreview(null);
    setRebalancePreview(null);
  }, [sessionScope, state?.bindingVersion, accountId]);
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
    && balancePreview?.account.positionVersion === account?.positionVersion
    && (!balancePreview?.pair || samePair(balancePreview.pair, activePair))
    ? balancePreview : null;
  useLayoutEffect(() => {
    if (balancePreview && !liveBalancePreview) setBalancePreview(null);
  }, [balancePreview, liveBalancePreview]);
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

  return {
    rebalanceDrafts, pausedDrafts, reviewing, edit, selectPair, activeRow, additionRow, additionDisabled, fillAddition,
    fillClose, livePreview, liveBalancePreview, liveRebalancePreview, estimate, existingQty, deny,
  };
}
