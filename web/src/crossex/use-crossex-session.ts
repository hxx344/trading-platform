import { CrossTabContext } from '../arbitrage/cross-tab.ts';
import { useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Job, PairConfig, PortfolioRow, Receipt } from '../../../src/crossex/types.ts';
import { isMakerMode } from '../../../src/crossex/types.ts';
import { canRepriceContinuously, canRestoreClose, resolvePair, samePair } from '../../../src/crossex/pair.ts';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { acknowledgeTradeRequest, confirmedDomainTrade, sessionPending, submitDomainTrade, type ScopedTradeStop,
} from '../domain-trade-requests.ts';
import { confirmedRefusal, entryDraft, refusalHint } from './crossex-form.ts';
import { confirmedStepUpRefusal, handleCrossExSendError, type StepUpFailure } from './crossex-write.ts';
import { matchesPortfolio } from './portfolio-form.ts';
import { useCrossExRead } from './use-crossex-read.ts';
import { useCrossExInputs, useCrossExDrafts, errorText } from './use-crossex-drafts.ts';
import { canDismissReceipt, currentPortfolioConflict, currentTaskAccount, pairLeverageReceipt, routineMaker, verifiedLeverageNotice } from './crossex-display.ts';

type Operation = 'setup' | 'leverage' | 'settle-leverage' | 'start' | 'control' | 'balance' | 'rebalance' | 'rebalance-config' | 'portfolio';
const ADL_REARM = '计价方式已变化，请重新开启 ADL 自动只减';

// 账本版本随普通挂撤推进，不能用作回执编号。仅在当前绑定内按组合记住已关闭的成功通知。
function useReceipts(read: ReturnType<typeof useCrossExRead>, inputs: ReturnType<typeof useCrossExInputs>) {
  const { sessionScope, state, activeKey, activePair, switchingShort } = read;
  const { banner, setBanner } = inputs;
  const scope = JSON.stringify([sessionScope, state?.bindingVersion, activeKey]);
  const [dismissed, setDismissed] = useState(() => new Map<string, string>());
  const [disarmed, setDisarmed] = useState(() => new Map<string, number>());
  const notice = switchingShort ? null : state?.notice ?? null;
  const verified = !!state && verifiedLeverageNotice({ notice, activePair, pendingLeverage: state.pendingLeverage });
  const pairReceipt = verified && pairLeverageReceipt(notice, activePair) ? notice : null;
  function reopen() {
    setDismissed(current => {
      if (!current.has(scope)) return current;
      const next = new Map(current);
      next.delete(scope);
      return next;
    });
  }
  useLayoutEffect(() => {
    setDismissed(new Map());
    setDisarmed(new Map());
  }, [sessionScope, state?.bindingVersion]);
  // 规则写入前的读数仍显示已授权。等本组新版账本核实重新开启或持仓已退出，再清除原因提示。
  const prior = disarmed.get(scope);
  const refreshed = prior !== undefined && !!state && !switchingShort && state.revision !== prior;
  const handled = refreshed && !read.unavailable && (state.adl?.enabled || state.adl?.symbols.length === 0 ||
    !state.configured || (!!state.ownedPair && !samePair(state.ownedPair, activePair)));
  useLayoutEffect(() => {
    if (handled) setDisarmed(current => {
      const next = new Map(current);
      next.delete(scope);
      return next;
    });
  }, [scope, handled]);
  useLayoutEffect(() => {
    if (!switchingShort && dismissed.has(scope) && dismissed.get(scope) !== notice) reopen();
  }, [scope, notice, switchingShort, dismissed]);
  const visible = (!banner?.scope || banner.scope === scope) &&
    (banner?.untilRevisionChanges === undefined || banner.untilRevisionChanges === state?.revision) ? banner : null;
  return {
    scope, reopen,
    rememberDisarmed: (revision: number) => setDisarmed(current => new Map(current).set(scope, revision)),
    feedback: {
      adlWarning: refreshed && !handled ? ADL_REARM : null,
      banner: visible, verified, pairReceipt: dismissed.get(scope) === pairReceipt ? null : pairReceipt,
      dismissBanner: () => setBanner(current => current === visible ? null : current),
      dismissReceipt: () => {
        if (pairReceipt) setDismissed(current => new Map(current).set(scope, pairReceipt));
      },
    },
  };
}

export function useCrossExSession(onExpired: () => void, retired: boolean, showHistory: boolean, initialPair?: PairConfig) {
  // 两处平仓估算沿用盘口组件的订阅，逐档推送不引起整个工作区重绘。
  const [boardExitHost, setBoardExitHost] = useState<HTMLDivElement | null>(null);
  const [earningsExitHost, setEarningsExitHost] = useState<HTMLDivElement | null>(null);
  const tab = useContext(CrossTabContext);
  const inputs = useCrossExInputs(initialPair);
  const {
    draft, updateDraft, setBanner, busy, halting, setWriting, setHalting, lock, stopLock, revision,
    preview, setPreview, balancePreview, setBalancePreview, rebalancePreview, setRebalancePreview,
  } = inputs;
  const dialog = useDialogGuard();
  const hasPreview = !!(preview || balancePreview || rebalancePreview);
  const read = useCrossExRead(draft, hasPreview, onExpired, retired, showHistory, initialPair);
  const {
    activePair, activeKey, isLegacyPair, isLegacyExec, resource, path, refresh, readFence, now, serverNow, stale, state,
    switchingPair, portfolioFull, hyperliquidUnavailable, asterUnavailable, mainSymbol, mainBlocked, mainLeg, asterSelected,
    canDisarmAdl, canDisableRebalance, marketOnly, onMainConflict, pairScope, account, job, accountId, busyJob, anyRunning, anyOccupied,
    switchingShort, loadingHistory, switching, sessionScope, unavailable,
  } = read;
  const { scope, reopen, rememberDisarmed, feedback } = useReceipts(read, inputs);
  // 回执会收起设置抽屉。目标倍数随工作台保留，仅属于本次登录、绑定和所选组合。
  const [leverageInput, setLeverageInput] = useState<{ symbol: string; value: string }>();
  useLayoutEffect(() => setLeverageInput(undefined), [scope]);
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
  const {
    rebalanceDrafts, pausedDrafts, reviewing, edit, selectPair, activeRow, additionRow, additionDisabled, fillAddition,
    fillClose, livePreview, liveBalancePreview, liveRebalancePreview, estimate, existingQty, deny,
  } = useCrossExDrafts(inputs, read);
  // 预览在途时曾换仓或失去持仓依据，即使后来恢复原读数也要重新预览。
  const balanceScope = useMemo(() => ({}), [sessionScope, state?.bindingVersion, activeKey, accountId, account?.positionVersion]);
  const currentView = { state, closeBasis: draft.closeBasis, activeKey, mainBlocked, tradeScope, deny, preview: livePreview, balanceScope, balancePreview: liveBalancePreview, rebalancePreview: liveRebalancePreview, canDisarmAdl, canDisableRebalance, unavailable, serverNow, path, refresh };
  const latest = useRef(currentView);
  latest.current = currentView;
  // 冲突后恢复到同一合约也须重新确认，旧闭包不能复用恢复后的盘口。
  const tradeInvalid = () => mainBlocked || latest.current.mainBlocked || latest.current.tradeScope !== tradeScope;
  const executionGrants = (plan: Job['plan']) => ({
    ...(canRestoreClose(plan) && { restoreClose: true }),
    ...(state?.portfolio && canRepriceContinuously(plan) && { continuousReprice: true }),
  });

  const sameRunningRow = (row: PortfolioRow, target: PortfolioRow) => row.key === target.key && samePair(row.pair, target.pair) &&
    row.job?.status === 'running' && row.job.id === target.job?.id && samePair(resolvePair(row.job.plan), target.pair);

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

  // 确认可能早于到期重绘返回。编号写入和手动封存都按最新快照的实际年龄核对。
  const hasAccount = () => !!(account || latest.current.state?.account);
  const freshAccount = () => {
    const { state: current, serverNow, unavailable } = latest.current;
    return !!current && !unavailable && !!accountId && currentTaskAccount(current, serverNow())?.uid === accountId;
  };

  async function write(operation: Operation, body: Record<string, unknown>, stop?: ScopedTradeStop, pauseRow?: PortfolioRow) {
    if (!dialog.isAlive()) return;
    if (!sessionScope) throw new Error('登录会话已变化，请重新确认');
    const scoped = !!state?.portfolio && operation !== 'setup' && operation !== 'portfolio';
    const authorizationEpoch = operation === 'rebalance-config' ? state?.portfolio?.authorizationEpoch : undefined;
    // 只读原号查询走回执 GET。两种 reconcile 会结算账本或撤单，仍需新鲜账户。
    const config = body.config as { enabled?: boolean; adl?: boolean; pair?: string } | undefined;
    const revoking = operation === 'rebalance-config' && body.activePair === undefined &&
      ((config?.adl === false && config.enabled === undefined) || (config?.enabled === false && config.adl === undefined));
    const handoff = body.action === 'handoff' || body.action === 'handoff-conflict';
    // 连接、组合管理和外部交接允许没有读数。有读数时，确认和发送须与页面的到期禁用一致。
    const accountOptional = operation === 'setup' || operation === 'portfolio' || (operation === 'control' && handoff);
    const needsAccount = !stop && !revoking && (!accountOptional || hasAccount());
    const checkScope = (): undefined => {
      const { state: current, activeKey: selected } = latest.current;
      if (current?.sessionScope !== sessionScope) throw new Error('登录会话已变化，请重新确认');
      if (pauseRow && (!scoped || operation !== 'control' || body.action !== 'pause' || body.jobId !== pauseRow.job?.id ||
          !current?.portfolio?.pairs.some(r => sameRunningRow(r, pauseRow)))) throw new Error('暂停目标已变化，请重新核对组合和任务');
      if (operation === 'rebalance-config' && current?.portfolio?.authorizationEpoch !== authorizationEpoch) {
        throw new Error('自动保护授权已变化，请刷新后重新确认');
      }
      if (scoped && (!current?.portfolio || selected !== activeKey || current.bindingVersion !== state?.bindingVersion ||
          !matchesPortfolio(current, activeKey))) throw new Error('组合或账户已变化，请重新确认');
      if (revoking && (selected !== activeKey || current.bindingVersion !== body.bindingVersion ||
          current.revision !== body.revision || (accountId && current.account && current.account.uid !== accountId) ||
          (config?.adl === false ? !latest.current.canDisarmAdl || config.pair !== activeKey : !latest.current.canDisableRebalance))) {
        throw new Error('自动保护授权已变化，请刷新后重新确认');
      }
      if (needsAccount && !freshAccount()) throw new Error('账户现场已过期或变化，请刷新后重新确认');
    };
    checkScope();
    const token = revision.current;
    const currentDraft = () => {
      const { state: current, activeKey: selected } = latest.current;
      // 写后刷新也会暂时使页面不可操作。按实际身份和写入代次判断回执归属。
      return dialog.isAlive() && token === revision.current && current?.sessionScope === sessionScope &&
        current.bindingVersion === state?.bindingVersion && current.account?.uid === accountId && selected === activeKey &&
        (!scoped || (!!current.portfolio && matchesPortfolio(current, activeKey))) &&
        (operation !== 'rebalance-config' || current.portfolio?.authorizationEpoch === authorizationEpoch);
    };
    // 撤权不要求账户仍有读数，但二次验证期间也不能换成另一份绑定或授权。
    const beforeSend = needsAccount || revoking ? checkScope : undefined;
    const canReplay = revoking ? () => {
      if (!dialog.isAlive() || token !== revision.current) return false;
      try { checkScope(); return true; } catch { return false; }
    } : needsAccount ? () => currentDraft() && freshAccount() : () => dialog.isAlive() && token === revision.current;
    setPreview(null);
    setBalancePreview(null);
    setRebalancePreview(null);
    let sent = '', hint: string | undefined, stepUp: StepUpFailure | undefined;
    const send = async (requestId: string) => {
      // 依赖现场的操作和撤权已在 beforeSend 同步复查。停发沿用原有目标复核和原号保护。
      if (!beforeSend) checkScope();
      sent = requestId;
      if (operation === 'setup') tab?.clear();
      if (operation === 'start') tab?.inputs.delete(activeKey);
      readFence.current.bump();
      try {
        return await writeTradeRequest<Receipt>(`/api/crossex/${operation}`, {
          ...body, ...(pauseRow ? { portfolioKey: pauseRow.key } : scoped ? pairScope : {}), ...(authorizationEpoch !== undefined && { authorizationEpoch }),
          requestId, sessionScope, confirm: true,
        }, { timeoutMs: 30000, canReplay });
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
    let result: Awaited<ReturnType<typeof submitDomainTrade<Receipt>>>;
    try {
      result = await submitDomainTrade<Receipt>('crossex', operation, send,
        { accepts: value => typeof value?.message === 'string' && !!value.message, stop, sessionScope, beforeSend });
      if (token === revision.current && result.state !== 'cancelled') {
        if (operation === 'start' && draft.addition && result.state === 'submitted' && currentDraft()) {
          updateDraft(current => current === draft ? entryDraft(activePair) : current);
        }
        // A newer ledger notice or maker task state supersedes even a delayed acceptance receipt.
        const makerChange = operation === 'start' ? isMakerMode(body.mode)
          : operation === 'control' && isMakerMode(job?.plan.mode) &&
            body.action !== 'reconcile' && body.action !== 'resolve-conflict' && body.action !== 'handoff-conflict';
        const text = result.state === 'submitted' ? result.value.message : confirmedDomainTrade(result.requestId);
        // 同文的新操作只由本次成功回执重新打开。旧请求复查、其他命令及普通轮询不触发。
        if (operation === 'leverage' && result.state === 'submitted' && pairLeverageReceipt(text, activePair)) {
          reopen();
        }
        const success = result.state === 'submitted' &&
          canDismissReceipt(operation, text, activePair, result.value.verifiedRebalance, sent);
        if (operation === 'rebalance-config' && result.state === 'submitted' && state && text.endsWith('，' + ADL_REARM)) {
          rememberDisarmed(state.revision);
        }
        setBanner({ tone: success ? 'info' : 'warning', text, scope,
          untilRevisionChanges: result.state === 'submitted' && (operation === 'leverage' || operation === 'settle-leverage' ||
            makerChange || operation === 'rebalance-config') ? state?.revision : undefined });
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
    // 原号已受理只说明找回旧回执。刷新期间切组、换户或被急停抢占也不得清理新输入。
    return currentDraft() ? result.state : undefined;
  }

  const seal = (operation: string, requestId: string) => perform(async () => {
    const outstanding = () => {
      if (latest.current.state?.sessionScope !== sessionScope) return false;
      const matching = sessionPending('crossex', sessionScope).filter(item => item.requestId === requestId);
      return matching.length === 1 && matching[0].operation === operation;
    };
    // 首次配置等没有账户读数的原号仍可核查。请求发出后只按会话和原号认领结果。
    const canSeal = () => {
      if (!outstanding()) return false;
      const { state: current, unavailable } = latest.current;
      if (!current || unavailable || current.bindingVersion !== state?.bindingVersion ||
          current.configured !== state.configured || (hasAccount() && !freshAccount())) {
        throw new Error('账户现场已过期或变化，未提交封存，已保留原号，请刷新后重新确认');
      }
      return true;
    };
    if (!canSeal()) return;
    const text = 'CrossEx · ' + operation + '\n原号 ' + requestId +
      '\n仅封存未到达服务的原号，封存后该编号的迟到请求将被拒绝。已受理的请求仍会执行。此操作不会停止任务、撤单或平仓。';
    if (!await dialog.confirm(text, { title: '封存未到达的原号', confirmLabel: '确认核查并封存', tone: 'danger' })) return;
    if (!dialog.isAlive() || !canSeal()) return;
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
      setBanner(result.state === 'accepted'
        ? { tone: 'warning', scope, text: confirmedDomainTrade(requestId) }
        : { tone: 'info', scope, text: '原请求未受理，已封存原号 ' + requestId });
    } finally {
      readFence.current.bump();
      if (token === revision.current) await latest.current.refresh();
    }
  });

  // 所有命令共用同一套写锁、急停锁和最新视图。页面只拿到已绑定的操作。
  const commands = {
    perform, write, latest, revision, tradeInvalid, dialog, tradeDialog, state, job, account, accountId,
    sessionScope, pairScope, activeKey, activePair, activeRow, anyRunning, anyOccupied, switchingPair, switchingShort,
    unavailable, marketOnly, canDisarmAdl, canDisableRebalance, serverNow, executionGrants, sameRunningRow, deny, draft, estimate,
    livePreview, setPreview, liveBalancePreview, setBalancePreview, liveRebalancePreview, setRebalancePreview,
  };
  const view = {
    portfolioConflict: state && !unavailable && !switching && !resource.error ? currentPortfolioConflict(state, activeKey, now) : null,
    accountUpdating: read.accountUpdating, historyChanging: read.historyChanging,
    routine: !!job && !!state && routineMaker(job, state, unavailable || halting || switchingShort, now),
    boardExitHost, setBoardExitHost, earningsExitHost, setEarningsExitHost,
    additionRow, additionDisabled, fillAddition, fillClose, cancelAddition: () => selectPair(activePair, entryDraft(activePair)),
    activeKey, switchingPair, portfolioFull, anyRunning, anyOccupied, rebalanceDrafts, pausedDrafts, leverageInput, setLeverageInput,
    reviewing, draft, activePair, marketOnly, hyperliquidUnavailable, asterUnavailable, canDisarmAdl, canDisableRebalance, mainSymbol,
    onMainConflict, mainBlocked, tradeScope, isLegacyPair, isLegacyExec, selectPair, edit, estimate, existingQty,
    preview: livePreview, clearPreview: () => setPreview(null),
    balancePreview: liveBalancePreview, clearBalancePreview: () => setBalancePreview(null),
    rebalancePreview: liveRebalancePreview, clearRebalancePreview: () => setRebalancePreview(null),
    state, resource, busy, stopBusy: halting || retired, busyJob, unavailable, switching, switchingShort, loadingHistory,
    stale, now, bookTiming: read.bookTiming, deny, seal,
    ...feedback,
  };
  return { view, commands };
}

export type CrossExCommands = ReturnType<typeof useCrossExSession>['commands'];
