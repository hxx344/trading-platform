// Apyx「CoW 执行与对冲」页签（#/apyx/trade，docs/apyx.md 第 6 节）。
// 零内联样式与脚本；全部编号写操作经 submitDomainTrade('apyx', ...) 与 useDialogGuard 保护。
import { AlertTriangle, ChevronDown, Lock, Pause, Play, Plus, RotateCcw, Save, ShieldAlert, Square, Trash2, ZapOff } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ApyxExecStateView } from '../../src/apyx/exec-engine.ts';
import { APYX_DECIMALS } from '../../src/apyx/contracts.ts';
import { APYX_MAX_TIERS, type ApyxExecMode } from '../../src/apyx/exec-types.ts';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { boundVaultFundingBlocker, readVaultBinding, subscribeVaultBinding, type VaultBinding } from './apyx-vault-binding.ts';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade } from './domain-trade-requests.ts';
import { fmtDateTime, fmtRatio, fmtSignedPct, fmtUsdPrice } from './apyx-form.ts';
import {
  APYX_EXEC_BASE,
  configToDraft,
  COW_STATUS_LABELS,
  EXEC_STATUS_LABELS,
  EXEC_STATUS_TONES,
  filterActiveVaultOrders,
  formatRawToken,
  liveStartBlocker,
  liveStartConfirmText,
  POS_STATUS_LABELS,
  POS_STATUS_TONES,
  shortHex,
  startModeLabel,
  validateConfigDraft,
  VAULT_MAX_INVALIDATE_BATCH,
  vaultGuardSummaryText,
  type ApyxExecConfigDraft,
} from './apyx-exec-form.ts';
import { Callout, TableEmpty } from './StateViews.tsx';

export interface ApyxTradeTabProps {
  state: ApyxExecStateView;
  liveError: string | null;
  onRefresh: () => Promise<void>;
  onCommit?: (next: ApyxExecStateView) => void;
  onExpired: () => void;
}

function browserStartBlocker(state: ApyxExecStateView, liveError: string | null, binding: VaultBinding | null): string | null {
  return liveStartBlocker(state, liveError)
    ?? (state.wallet.mode === 'vault' ? boundVaultFundingBlocker(state.wallet, binding) : null);
}

export function ApyxTradeTab({ state, liveError, onRefresh, onCommit, onExpired }: ApyxTradeTabProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;
  const liveErrorRef = useRef(liveError);
  liveErrorRef.current = liveError;
  const [vaultBinding, setVaultBinding] = useState<VaultBinding | null>(readVaultBinding);
  const vaultBindingRef = useRef(vaultBinding);
  vaultBindingRef.current = vaultBinding;
  useEffect(() => subscribeVaultBinding(setVaultBinding), []);

  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const setBusySync = (next: boolean) => {
    busyRef.current = next;
    setBusy(next);
  };
  const editSeqRef = useRef(0);
  const [invalidateMode, setInvalidateMode] = useState<'orders' | 'bump_epoch'>('orders');
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
  const [dismissedAutoResumeAt, setDismissedAutoResumeAt] = useState<number | null>(null);
  const [cancelingAutoResume, setCancelingAutoResume] = useState(false);
  const [draftState, setDraftState] = useState<{ rev: number; dirty: boolean; draft: ApyxExecConfigDraft }>(() => ({
    rev: state.configRevision,
    dirty: false,
    draft: configToDraft(state.config),
  }));

  useEffect(() => {
    setDraftState(prev => {
      if (prev.dirty || prev.rev === state.configRevision) return prev;
      return { rev: state.configRevision, dirty: false, draft: configToDraft(state.config) };
    });
  }, [state.configRevision, state.config]);

  const mutateDraft = (updater: (d: ApyxExecConfigDraft) => ApyxExecConfigDraft) => {
    editSeqRef.current++;
    setDraftState(prev => ({ ...prev, dirty: true, draft: updater(prev.draft) }));
  };

  const handleApiError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

  const handleStart = async (mode: ApyxExecMode) => {
    if (busyRef.current) return;
    if (mode === 'live') {
      const snap = stateRef.current;
      const blocker = browserStartBlocker(snap, liveErrorRef.current, vaultBindingRef.current);
      if (blocker) {
        setNotice({ tone: 'warning', text: blocker });
        return;
      }
      const snapRev = snap.configRevision;
      const snapWallet = snap.wallet.tradingAddress ?? snap.wallet.address;
      const snapWalletMode = snap.wallet.mode;
      const snapVaultAddr = snap.wallet.vaultAddress;
      const snapOpAddr = snap.wallet.operatorAddress;
      const snapOwner = snap.wallet.vault?.owner ?? null;
      const snapPaused = snap.wallet.vault?.paused ?? null;
      const snapEpoch = snap.wallet.vault?.orderEpoch ?? null;
      const snapRpcHost = snap.wallet.rpcHost;
      const snapBinAcc = snap.binance.accountId;
      const snapBinMode = snap.binance.accountMode;
      const snapStatus = snap.status;
      const snapMode = snap.mode;
      const snapHalt = snap.haltReason;
      const ok = await dialog.confirm(liveStartConfirmText(snap), {
        title: snapWalletMode === 'vault' ? '确认启动 Apyx CoW Swap 实盘执行（ERC-1271 代理金库）' : '确认启动 Apyx CoW Swap 实盘执行',
        confirmLabel: '确认启动实盘',
        cancelLabel: '取消',
        tone: 'danger',
      });
      if (!ok || !dialog.isAlive() || busyRef.current) return;
      const cur = stateRef.current;
      const afterBlocker = browserStartBlocker(cur, liveErrorRef.current, vaultBindingRef.current);
      if (afterBlocker) {
        setNotice({ tone: 'warning', text: `确认期间实盘条件已变化：${afterBlocker}` });
        return;
      }
      const curWallet = cur.wallet.tradingAddress ?? cur.wallet.address;
      if (
        cur.configRevision !== snapRev
        || curWallet !== snapWallet
        || cur.wallet.mode !== snapWalletMode
        || cur.wallet.vaultAddress !== snapVaultAddr
        || cur.wallet.operatorAddress !== snapOpAddr
        || (cur.wallet.vault?.owner ?? null) !== snapOwner
        || (cur.wallet.vault?.paused ?? null) !== snapPaused
        || (cur.wallet.vault?.orderEpoch ?? null) !== snapEpoch
        || cur.wallet.rpcHost !== snapRpcHost
        || cur.binance.accountId !== snapBinAcc
        || cur.binance.accountMode !== snapBinMode
        || cur.status !== snapStatus
        || cur.mode !== snapMode
        || cur.haltReason !== snapHalt
      ) {
        setNotice({ tone: 'warning', text: '确认期间配置、钱包或账户状态有变化，已中止启动，请重新核对' });
        return;
      }
      setBusySync(true);
      setNotice(null);
      try {
        const res = await submitDomainTrade<ApyxExecStateView>(
          'apyx',
          'start',
          requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/start`), {
            body: {
              requestId,
              mode: 'live',
              expectedRevision: snapRev,
              confirmWallet: snapWallet,
              confirmBinanceAccount: snapBinAcc,
            },
            timeoutMs: 30_000,
          }),
          { accepts: reply => reply.status === 'running' && reply.mode === 'live' },
        );
        if (res.state === 'submitted') setNotice({ tone: 'info', text: '已启动实盘' });
        else if (res.state === 'recovered') setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
        await onRefresh();
      } catch (error) {
        handleApiError(error, '启动实盘失败');
      } finally {
        setBusySync(false);
      }
      return;
    }

    setBusySync(true);
    setNotice(null);
    try {
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'start',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/start`), {
          body: { requestId, mode: 'observe', expectedRevision: stateRef.current.configRevision },
          timeoutMs: 20_000,
        }),
        { accepts: reply => reply.status === 'running' && reply.mode === 'observe' },
      );
      if (res.state === 'submitted') setNotice({ tone: 'info', text: '已启动观察模式（只模拟，不真实下单）' });
      else if (res.state === 'recovered') setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '启动观察模式失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleScopedControl = async (action: 'pause' | 'stop' | 'emergency-cancel') => {
    if (busyRef.current) return;
    const expectedSessionId = stateRef.current.sessionId;
    if ((action === 'pause' || action === 'stop') && !expectedSessionId) {
      setNotice({ tone: 'warning', text: '当前无活动会话' });
      return;
    }
    const labels = {
      pause: { title: '暂停接新单', q: '确认暂停挂出新的 CoW 买单并撤销现有活动买单？（已有持仓与未到期订单仍持续跟踪）', btn: '确认暂停' },
      stop: { title: '停止会话', q: '确认停止当前 Apyx 会话并撤销全部活动买单？', btn: '确认停止' },
      'emergency-cancel': { title: '一键急停全撤', q: '确认触发一键急停全撤？将立即撤销全部在途 CoW 买单并置为熔断停机，需人工重新确认方可重启。', btn: '立即急停全撤' },
    }[action];

    setBusySync(true);
    setNotice(null);
    try {
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        action,
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/${action}`), {
          body: expectedSessionId ? { requestId, expectedSessionId } : { requestId },
          timeoutMs: 20_000,
        }),
        {
          accepts: reply => action === 'pause' ? reply.status === 'paused' : action === 'stop' ? reply.status === 'stopped' : reply.status === 'halted',
          stop: {
            target: `${action}:${expectedSessionId ?? 'global'}`,
            current: async () => {
              const latest = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/state`, { timeoutMs: 12_000 });
              if (!dialog.isAlive()) return false;
              if (action === 'emergency-cancel') return true;
              if (latest.sessionId !== expectedSessionId) return false;
              return action === 'pause'
                ? latest.status === 'running'
                : (latest.status === 'running' || latest.status === 'paused');
            },
            visible: () => dialog.isAlive(),
            confirmFirst: true,
            confirm: originalId => dialog.confirm(scopedStopQuestion(originalId, labels.q), {
              title: labels.title,
              confirmLabel: labels.btn,
              cancelLabel: '取消',
              tone: action === 'emergency-cancel' ? 'danger' : 'default',
            }),
          },
        },
      );
      if (res.state === 'submitted') setNotice({ tone: 'info', text: `${labels.title}已受理` });
      else if (res.state === 'recovered') setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      await onRefresh();
    } catch (error) {
      handleApiError(error, `${labels.title}失败`);
    } finally {
      setBusySync(false);
    }
  };

  const handleVaultInvalidateOrders = async () => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const vaultAddr = snap.wallet.vaultAddress ?? snap.wallet.tradingAddress;
    if (snap.wallet.mode !== 'vault' || !vaultAddr) {
      setNotice({ tone: 'warning', text: '当前不是金库模式' });
      return;
    }
    if (snap.wallet.pendingVaultTxs.length > 0) {
      setNotice({ tone: 'warning', text: '有链上交易正在等待确认，请稍后再试' });
      return;
    }
    const mode = invalidateMode;
    const activeVaultUids = filterActiveVaultOrders(snap).map(o => o.orderUid);
    if (mode === 'orders') {
      if (activeVaultUids.length === 0) {
        setNotice({ tone: 'warning', text: '当前没有活动挂单；如需作废未知挂单，请改选「作废全部挂单」' });
        return;
      }
      if (activeVaultUids.length > VAULT_MAX_INVALIDATE_BATCH) {
        setNotice({
          tone: 'warning',
          text: `活动挂单 ${activeVaultUids.length} 笔，超过单次上限 ${VAULT_MAX_INVALIDATE_BATCH} 笔，请改选「作废全部挂单」`,
        });
        return;
      }
    }
    const snapEpoch = snap.wallet.vault?.orderEpoch ?? null;
    const snapUidFingerprint = activeVaultUids.map(u => u.toLowerCase()).sort().join(',');
    const snapExistingHashes = new Set([...snap.wallet.pendingVaultTxs, ...snap.wallet.recentVaultTxs].map(t => t.txHash));
    const uidPreview = activeVaultUids.slice(0, 5).map(u => shortHex(u, 10, 6)).join('、');
    const confirmMessage = mode === 'bump_epoch'
      ? [
        '确认发送以太坊主网交易调用 Vault.bumpOrderEpoch()？',
        `Vault 金库：${vaultAddr}`,
        `当前 orderEpoch：${snapEpoch ?? '—'}（执行后递增为 +1，O(1) 作废当前代次全部 CoW 挂单）`,
        'Operator 热钱包将支付一笔主网 ETH Gas 费。',
      ].join('\n')
      : [
        `确认发送以太坊主网交易调用 Vault.invalidateOrders(...) 作废 ${activeVaultUids.length} 笔活动挂单？`,
        `Vault 金库：${vaultAddr}`,
        `目标订单：${uidPreview}${activeVaultUids.length > 5 ? ` 等共 ${activeVaultUids.length} 笔` : ''}`,
        'Operator 热钱包将支付一笔主网 ETH Gas 费。',
      ].join('\n');

    const ok = await dialog.confirm(confirmMessage, {
      title: mode === 'bump_epoch' ? '确认链上递增 orderEpoch 全撤' : '确认链上作废活动 CoW 挂单',
      confirmLabel: mode === 'bump_epoch' ? '确认递增 Epoch' : '确认链上作废',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const cur = stateRef.current;
    const curVaultAddr = cur.wallet.vaultAddress ?? cur.wallet.tradingAddress;
    const curEpoch = cur.wallet.vault?.orderEpoch ?? null;
    const curActiveUids = filterActiveVaultOrders(cur).map(o => o.orderUid);
    const curUidFingerprint = curActiveUids.map(u => u.toLowerCase()).sort().join(',');
    if (
      cur.wallet.mode !== 'vault'
      || curVaultAddr !== vaultAddr
      || cur.wallet.pendingVaultTxs.length > 0
      || curEpoch !== snapEpoch
      || (mode === 'orders' && (curUidFingerprint !== snapUidFingerprint || curActiveUids.length === 0 || curActiveUids.length > VAULT_MAX_INVALIDATE_BATCH))
    ) {
      setNotice({ tone: 'warning', text: '确认期间金库状态或挂单有变化，已中止作废，请重新核对' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    const expectedKind = mode === 'bump_epoch' ? 'bump_epoch' : 'invalidate_orders';
    try {
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'vault-invalidate',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/vault/invalidate-orders`), {
          body: mode === 'bump_epoch'
            ? { requestId, confirmWallet: vaultAddr, mode: 'bump_epoch' }
            : { requestId, confirmWallet: vaultAddr, mode: 'orders', orderUids: activeVaultUids },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply => {
            const hasNewTx = [...reply.wallet.pendingVaultTxs, ...reply.wallet.recentVaultTxs]
              .some(tx => tx.kind === expectedKind && !snapExistingHashes.has(tx.txHash));
            if (hasNewTx) return true;
            return mode === 'bump_epoch'
              && snapEpoch !== null
              && Boolean(reply.wallet.vault?.orderEpoch && reply.wallet.vault.orderEpoch !== snapEpoch);
          },
        },
      );
      if (res.state === 'submitted') {
        setNotice({
          tone: 'info',
          text: mode === 'bump_epoch'
            ? '已发送作废全部挂单交易，等待链上确认'
            : `已发送作废 ${activeVaultUids.length} 笔挂单的交易，等待链上确认`,
        });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '发送链上作废交易失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleVaultEmergencyPause = async () => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const vaultAddr = snap.wallet.vaultAddress ?? snap.wallet.tradingAddress;
    if (snap.wallet.mode !== 'vault' || !vaultAddr) {
      setNotice({ tone: 'warning', text: '当前不是金库模式' });
      return;
    }
    if (snap.wallet.pendingVaultTxs.length > 0) {
      setNotice({ tone: 'warning', text: '有链上交易正在等待确认，请稍后再试' });
      return;
    }
    if (snap.wallet.vault?.paused === true) {
      setNotice({ tone: 'warning', text: '金库已在链上锁定，须由冷钱包 Owner 调用 unpause() 解除' });
      return;
    }
    const snapOwner = snap.wallet.vault?.owner ?? null;
    const snapEpoch = snap.wallet.vault?.orderEpoch ?? null;
    const snapExistingHashes = new Set([...snap.wallet.pendingVaultTxs, ...snap.wallet.recentVaultTxs].map(t => t.txHash));
    const ok = await dialog.confirm(
      [
        '确认立即发送以太坊主网交易调用 Vault.emergencyPause() 链上锁定金库？',
        `Vault 金库：${vaultAddr}`,
        `冷钱包 Owner：${snapOwner ?? '未知'}`,
        `代理 Operator：${snap.wallet.operatorAddress ?? '—'}`,
        '',
        '⚠️ 危险提示：锁死后合约将永久拒绝所有 CoW 订单 ERC-1271 签名！',
        'Operator 热钱包与服务器均无法自行恢复，必须由冷钱包 Owner（硬件钱包 / Safe）在链上调用 unpause() 才能解除锁定！',
      ].join('\n'),
      {
        title: '确认链上锁定金库 (emergencyPause)',
        confirmLabel: '确认立即锁死金库',
        cancelLabel: '取消',
        tone: 'danger',
      },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const cur = stateRef.current;
    const curVaultAddr = cur.wallet.vaultAddress ?? cur.wallet.tradingAddress;
    if (
      cur.wallet.mode !== 'vault'
      || curVaultAddr !== vaultAddr
      || cur.wallet.pendingVaultTxs.length > 0
      || cur.wallet.vault?.paused === true
      || (cur.wallet.vault?.owner ?? null) !== snapOwner
      || (cur.wallet.vault?.orderEpoch ?? null) !== snapEpoch
    ) {
      setNotice({ tone: 'warning', text: '确认期间金库状态有变化，已中止锁定，请重新核对' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'vault-emergency-pause',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/vault/emergency-pause`), {
          body: { requestId, confirmWallet: vaultAddr },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply => {
            if (reply.status !== 'halted') return false;
            const hasNewPauseTx = [...reply.wallet.pendingVaultTxs, ...reply.wallet.recentVaultTxs]
              .some(tx => tx.kind === 'emergency_pause' && !snapExistingHashes.has(tx.txHash));
            return hasNewPauseTx || reply.wallet.vault?.paused === true;
          },
        },
      );
      if (res.state === 'submitted') {
        setNotice({ tone: 'warning', text: '已发送锁定交易并熔断停机；恢复须由冷钱包 Owner 在链上调用 unpause()' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '锁定金库失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleSaveConfig = async () => {
    if (busyRef.current) return;
    const checked = validateConfigDraft(draftState.draft);
    if (!checked.ok) {
      setNotice({ tone: 'error', text: checked.error });
      return;
    }
    const sentEditSeq = editSeqRef.current;
    const sentRev = draftState.rev;
    setBusySync(true);
    setNotice(null);
    try {
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'config',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/config`), {
          body: { requestId, expectedRevision: sentRev, config: checked.config },
          timeoutMs: 15_000,
        }),
        { accepts: reply => reply.configRevision > sentRev },
      );
      if (res.state === 'submitted') {
        if (editSeqRef.current === sentEditSeq) {
          setDraftState({ rev: res.value.configRevision, dirty: false, draft: configToDraft(res.value.config) });
        } else {
          // L089：保存期间用户继续编辑草稿，保留未保存输入仅同步最新修订号
          setDraftState(prev => ({ ...prev, rev: res.value.configRevision, dirty: true }));
        }
        setNotice({ tone: 'info', text: `参数已保存（修订 v${res.value.configRevision}）` });
      } else if (res.state === 'recovered') {
        try {
          const latest = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/state`, { timeoutMs: 12_000 });
          if (editSeqRef.current === sentEditSeq) {
            setDraftState({ rev: latest.configRevision, dirty: false, draft: configToDraft(latest.config) });
          } else {
            setDraftState(prev => ({ ...prev, rev: latest.configRevision, dirty: true }));
          }
        } catch { /* ignore, onRefresh will update state */ }
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '保存参数失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleUnwind = async (posId: string, forceCloseShortOnly: boolean) => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const snapPos = snap.activePositions.find(p => p.id === posId && p.status !== 'closed');
    if (!snapPos) {
      setNotice({ tone: 'warning', text: '该持仓不存在或已结清' });
      return;
    }
    const snapSessionId = snap.sessionId;
    const snapPosStatus = snapPos.status;
    const snapPosUnwound = snapPos.unwoundStrcQty;
    const snapPosUpdatedAt = snapPos.updatedAt;
    const ok = await dialog.confirm(
      forceCloseShortOnly
        ? `确认仅平清持仓 ${posId.slice(0, 8)} 的 Binance STRCUSDT 空单？（仅当您已在链上手动卖出 apxUSD 时使用）`
        : `确认立即为持仓 ${posId.slice(0, 8)} 挂出 CoW 退出卖单（apxUSD → USDC），成交后自动平清 Binance STRCUSDT 空单？`,
      {
        title: forceCloseShortOnly ? '仅平清 STRC 空单' : '手动强平退出',
        confirmLabel: '确认执行',
        cancelLabel: '取消',
        tone: 'danger',
      },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    if (!stateRef.current.activePositions.some(p => p.id === posId && p.status !== 'closed')) {
      setNotice({ tone: 'warning', text: '确认期间该持仓已变更或结清，请刷新核对' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      const res = await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'unwind',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/positions/${posId}/unwind`), {
          body: {
            requestId,
            ...(snapSessionId ? { expectedSessionId: snapSessionId } : {}),
            ...(forceCloseShortOnly ? { forceCloseShortOnly: true } : {}),
          },
          timeoutMs: 30_000,
        }),
        {
          accepts: reply => {
            const after = reply.activePositions.find(p => p.id === posId);
            if (!after) return true;
            if (forceCloseShortOnly) {
              return after.status !== snapPosStatus || after.unwoundStrcQty !== snapPosUnwound || after.updatedAt > snapPosUpdatedAt;
            }
            return after.status === 'unwinding'
              || after.status === 'attention'
              || after.updatedAt > snapPosUpdatedAt
              || reply.activeOrders.some(o => o.positionId === posId && o.side === 'sell_apx');
          },
        },
      );
      if (res.state === 'submitted') {
        const afterPos = res.value.activePositions.find(p => p.id === posId);
        if (afterPos?.status === 'attention') {
          setNotice({ tone: 'warning', text: `退出指令已执行但需人工核对：${afterPos.attentionReason ?? '请检查 Binance 仓位'}` });
        } else {
          setNotice({ tone: 'info', text: '退出指令已提交' });
        }
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '强平退出失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleDismiss = async (posId: string) => {
    if (busyRef.current) return;
    const ok = await dialog.confirm(
      `确认已完成人工现场核查（钱包余额与 Binance STRCUSDT 仓位均已处理），并将异常持仓 ${posId.slice(0, 8)} 归档关闭？`,
      { title: '人工核实归档', confirmLabel: '确认归档', cancelLabel: '取消', tone: 'default' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    if (!stateRef.current.activePositions.some(p => p.id === posId && p.status === 'attention')) {
      setNotice({ tone: 'warning', text: '确认期间该异常持仓状态已变化，已取消归档' });
      return;
    }
    setBusySync(true);
    setNotice(null);
    try {
      await submitDomainTrade<ApyxExecStateView>(
        'apyx',
        'dismiss',
        requestId => api<ApyxExecStateView>(tradeRequestWritePath(`${APYX_EXEC_BASE}/positions/${posId}/dismiss`), {
          body: { requestId, note: '页面人工核实归档' },
          timeoutMs: 15_000,
        }),
        {
          accepts: reply => {
            const after = reply.activePositions.find(p => p.id === posId);
            return !after || after.status === 'closed';
          },
        },
      );
      setNotice({ tone: 'info', text: '异常持仓已核实归档' });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '归档失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleCancelAutoResume = async () => {
    if (busyRef.current) return;
    setBusySync(true);
    setCancelingAutoResume(true);
    setNotice(null);
    try {
      const next = await api<ApyxExecStateView>(`${APYX_EXEC_BASE}/cancel-auto-resume`, { body: {}, timeoutMs: 15_000 });
      onCommit?.(next);
      setNotice({ tone: 'info', text: '已取消自动恢复，保持停止' });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '取消自动恢复失败');
      if (error instanceof ApiError && error.status === 409) {
        await onRefresh().catch(() => undefined);
      }
    } finally {
      setCancelingAutoResume(false);
      setBusySync(false);
    }
  };

  const handleResetSupplyBaseline = async () => {
    if (busyRef.current) return;
    const ok = await dialog.confirm(
      [
        '确认将 CoW 执行引擎的 apxUSD 总供应量基线重置为当前最新主网快照？',
        '',
        '请先核实本次 apxUSD 增发确属协议正常扩张（而非漏洞增发）；重置仅更新供应量基线，不会自动解除停机或启动实盘。',
      ].join('\n'),
      {
        title: '重置 apxUSD 供应量基线',
        confirmLabel: '确认重置基线',
        cancelLabel: '取消',
        tone: 'danger',
      },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    setBusySync(true);
    setNotice(null);
    try {
      const res = await api<{
        previousSupply: number | null;
        previousAt: number | null;
        baselineSupply: number | null;
        baselineAt: number | null;
        state: ApyxExecStateView;
      }>(`${APYX_EXEC_BASE}/reset-supply-baseline`, { body: {}, timeoutMs: 15_000 });
      if (res.state) onCommit?.(res.state);
      const prevText = res.previousSupply !== null ? res.previousSupply.toLocaleString() : '—';
      const nextText = res.baselineSupply !== null ? res.baselineSupply.toLocaleString() : '已清空';
      setNotice({
        tone: 'info',
        text: `已重置 apxUSD 供应量基线（${prevText} → ${nextText}）；停机状态保持不变，请核对后手动重启`,
      });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '重置 apxUSD 供应量基线失败');
    } finally {
      setBusySync(false);
    }
  };

  const handleResetVaultRatePeak = async () => {
    if (busyRef.current) return;
    const ok = await dialog.confirm(
      [
        '确认将行情采集与双执行引擎的 apyUSD 金库净值峰值（apyVaultRatePeak）重置为当前最新主网读数？',
        '',
        '仅用于排除单次异常高读数导致的误熔断；若金库底层资产发生真实坏账/回撤，请勿重置！重置不会自动启动实盘。',
      ].join('\n'),
      {
        title: '重置 apyUSD 净值峰值',
        confirmLabel: '确认重置峰值',
        cancelLabel: '取消',
        tone: 'danger',
      },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    setBusySync(true);
    setNotice(null);
    try {
      const res = await api<{
        previousPeak: number | null;
        peak: number | null;
        resetAt: number;
      }>('/api/apyx/reset-vault-rate-peak', { body: {}, timeoutMs: 15_000 });
      const prevText = res.previousPeak !== null ? res.previousPeak.toFixed(6) : '—';
      const nextText = res.peak !== null ? res.peak.toFixed(6) : '已清空';
      setNotice({
        tone: 'info',
        text: `已重置 apyUSD 金库净值峰值（${prevText} → ${nextText}），并同步刷新双引擎基线`,
      });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '重置 apyUSD 净值峰值失败');
    } finally {
      setBusySync(false);
    }
  };

  const draft = draftState.draft;
  const revOutdated = draftState.dirty && draftState.rev !== state.configRevision;
  const isVault = state.wallet.mode === 'vault';
  const clientBlocker = browserStartBlocker(state, liveError, vaultBinding);
  const effectiveBlockers = state.liveBlockers.length > 0
    ? state.liveBlockers
    : (clientBlocker && !liveError ? [clientBlocker] : []);
  const canStartLive = state.liveReady && effectiveBlockers.length === 0;
  const activeVaultOrders = filterActiveVaultOrders(state);
  const overInvalidateBatch = activeVaultOrders.length > VAULT_MAX_INVALIDATE_BATCH;

  return <div className="apyx-body">
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
    {state.autoResume?.state === 'pending' ? (
      <Callout tone="info" action={{ label: cancelingAutoResume ? '取消中…' : '取消自动恢复', onClick: () => void handleCancelAutoResume() }}>
        <strong>自动恢复核验中：</strong>
        {state.autoResume.message}
        {state.autoResume.lastError ? `（最近未就绪：${state.autoResume.lastError}）` : ''}
      </Callout>
    ) : state.autoResume?.state === 'resumed' && state.autoResume.at !== dismissedAutoResumeAt ? (
      <Callout tone="info" action={{ label: '知道了', onClick: () => setDismissedAutoResumeAt(state.autoResume?.at ?? null) }}>
        <strong>已自动恢复：</strong>{state.autoResume.message}
      </Callout>
    ) : state.autoResume?.state === 'blocked' && state.autoResume.at !== dismissedAutoResumeAt ? (
      <Callout tone="warning" action={{ label: '知道了', onClick: () => setDismissedAutoResumeAt(state.autoResume?.at ?? null) }}>
        <strong>自动恢复被阻止：</strong>{state.autoResume.message}
      </Callout>
    ) : null}
    {state.haltReason ? (
      <Callout tone="error">
        <strong>已熔断停机：</strong>{state.haltReason}
      </Callout>
    ) : null}
    {state.cooldownReason ? (
      <Callout tone="warning">
        <strong>急跌熔断冷却中：</strong>{state.cooldownReason}（{fmtDateTime(state.cooldownUntil)} 解除）
      </Callout>
    ) : null}
    {state.blockReason && !state.cooldownReason ? (
      <Callout tone="warning">
        <strong>暂停挂新买单：</strong>{state.blockReason}
      </Callout>
    ) : null}

    <div className="apyx-toolbar">
      <div className="apyx-pill-row">
        <span className={`apyx-pill ${EXEC_STATUS_TONES[state.status]}`}>
          状态：{EXEC_STATUS_LABELS[state.status]}
        </span>
        <span className={`apyx-pill ${state.mode === 'live' ? 'err' : 'info'}`}>
          模式：{startModeLabel(state.mode)}
        </span>
        {isVault ? (
          <span className={`apyx-pill ${state.wallet.vault?.paused ? 'err' : 'info'}`}>
            金库 {shortHex(state.wallet.vaultAddress, 6, 4)}{state.wallet.vault?.paused ? ' · 已锁定' : ''}
          </span>
        ) : state.wallet.configured ? (
          <span className="apyx-pill muted">EOA {shortHex(state.wallet.address, 6, 4)}</span>
        ) : null}
        <span className={`apyx-pill ${canStartLive ? 'ok' : 'warn'}`}>
          {canStartLive ? '实盘可启动' : `实盘未就绪（${effectiveBlockers.length} 项）`}
        </span>
        {state.sessionId ? <span className="apyx-mono-sub">会话 {state.sessionId}</span> : null}
      </div>
      <div className="apyx-btn-row">
        {state.status !== 'running' ? <>
          <button type="button" className="button secondary" disabled={busy} onClick={() => void handleStart('observe')}>
            <Play size={14} aria-hidden="true" /> 启动观察
          </button>
          <button type="button" className="button primary" disabled={busy || !canStartLive} onClick={() => void handleStart('live')}>
            <Play size={14} aria-hidden="true" /> 启动实盘
          </button>
        </> : <>
          <button type="button" className="button secondary" disabled={busy} onClick={() => void handleScopedControl('pause')}>
            <Pause size={14} aria-hidden="true" /> 暂停接新单
          </button>
        </>}
        {state.status === 'running' || state.status === 'paused' ? (
          <button type="button" className="button secondary" disabled={busy} onClick={() => void handleScopedControl('stop')}>
            <Square size={14} aria-hidden="true" /> 停止会话
          </button>
        ) : null}
        <button type="button" className="button danger" disabled={busy} onClick={() => void handleScopedControl('emergency-cancel')}>
          <ShieldAlert size={14} aria-hidden="true" /> 一键急停全撤
        </button>
      </div>
    </div>

    {effectiveBlockers.length > 0 ? (
      <section className="apyx-card" aria-label="实盘启动前检查清单">
        <div className="apyx-card-head">
          <h3><AlertTriangle size={14} aria-hidden="true" /> 启动实盘前需处理</h3>
          <a href="#/apyx/wallet" className="button secondary">前往钱包与授权</a>
        </div>
        <ul className="apyx-list">
          {effectiveBlockers.map((item, idx) => <li key={idx}>{item}</li>)}
        </ul>
      </section>
    ) : null}

    {isVault ? (
      <section className="apyx-card apyx-danger-zone" aria-label="Vault 链上紧急处置">
        <div className="apyx-card-head">
          <h3><Lock size={14} aria-hidden="true" /> 金库紧急处置</h3>
          <div className="apyx-pill-row">
            <span className="apyx-pill info">Epoch {state.wallet.vault?.orderEpoch ?? '—'}</span>
            <span className="apyx-pill muted">活动挂单 {activeVaultOrders.length} 笔</span>
            {state.wallet.pendingVaultTxs.length > 0 ? (
              <span className="apyx-pill warn">待确认交易 {state.wallet.pendingVaultTxs.length} 笔</span>
            ) : null}
          </div>
        </div>
        <p className="apyx-ref-foot">
          护栏：{vaultGuardSummaryText(state.wallet.vault)}。以下操作由 Operator 上链执行，消耗 ETH Gas。
        </p>
        <div className="apyx-vault-emg-grid">
          <div className="apyx-subcard">
            <div className="apyx-subcard-head">
              <h3>作废挂单</h3>
            </div>
            <div className="apyx-field">
              <label htmlFor="apyx-vault-inv-mode">作废范围</label>
              <select
                id="apyx-vault-inv-mode"
                value={invalidateMode}
                onChange={e => setInvalidateMode(e.target.value as 'orders' | 'bump_epoch')}
              >
                <option value="orders">作废当前活动挂单（{activeVaultOrders.length} 笔）</option>
                <option value="bump_epoch">作废全部挂单（递增 Epoch）</option>
              </select>
            </div>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button secondary"
                disabled={busy || state.wallet.pendingVaultTxs.length > 0 || (invalidateMode === 'orders' && (activeVaultOrders.length === 0 || overInvalidateBatch))}
                onClick={() => void handleVaultInvalidateOrders()}
              >
                <ZapOff size={14} aria-hidden="true" />{' '}
                {invalidateMode === 'bump_epoch' ? '链上作废全部挂单' : `链上作废活动挂单 (${activeVaultOrders.length})`}
              </button>
            </div>
            {invalidateMode === 'orders' && overInvalidateBatch ? (
              <p className="apyx-ref-foot apyx-num-warn">
                活动挂单超过 {VAULT_MAX_INVALIDATE_BATCH} 笔上限，请改选「作废全部挂单」。
              </p>
            ) : null}
          </div>

          <div className="apyx-subcard apyx-danger-subcard">
            <div className="apyx-subcard-head">
              <h3>锁定金库</h3>
              <span className={`apyx-pill ${state.wallet.vault?.paused ? 'err' : 'warn'}`}>
                {state.wallet.vault?.paused ? '已锁定' : '无法自行解除'}
              </span>
            </div>
            <p className="apyx-ref-foot apyx-num-err">
              危险：锁定后所有 CoW 签名失效，Operator 与服务器都无法解除，只能由冷钱包 Owner 在链上调用 <code>unpause()</code>。
            </p>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="button danger"
                disabled={busy || state.wallet.vault?.paused === true || state.wallet.pendingVaultTxs.length > 0}
                onClick={() => void handleVaultEmergencyPause()}
              >
                <ShieldAlert size={14} aria-hidden="true" />{' '}
                {state.wallet.vault?.paused ? '已锁定，等待 Owner 解除' : '链上锁定金库 (emergencyPause)'}
              </button>
            </div>
          </div>
        </div>
      </section>
    ) : null}

    <div className="apyx-kpis">
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>定价锚</span>
          <span className={`apyx-pill ${state.anchor.ok ? (state.anchor.strcAdjusted ? 'warn' : 'ok') : 'err'}`}>
            {state.anchor.ok ? (state.anchor.strcAdjusted ? 'STRC 下跌折算' : '官方 CR') : '不可用'}
          </span>
        </div>
        <strong className="num">{fmtRatio(state.anchor.anchorCr, 6)}</strong>
        <small>
          官方 CR {fmtRatio(state.anchor.cappedCr, 5)} · STRC {fmtUsdPrice(state.anchor.strcRefPrice, 2)}（1m {fmtSignedPct(state.anchor.strcDrop1mPct !== null ? -state.anchor.strcDrop1mPct : null)} / 5m {fmtSignedPct(state.anchor.strcDrop5mPct !== null ? -state.anchor.strcDrop5mPct : null)}）
        </small>
      </div>
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>在途买单 / 剩余额度</span>
          <span className="apyx-kpi-tag">总上限 ${state.config.maxTotalUsdc}</span>
        </div>
        <strong className="num">${state.summary.activeBuyNotionalUsdc.toFixed(0)} / ${state.summary.remainingBudgetUsdc.toFixed(0)}</strong>
        <small>
          共 {state.summary.activeOrderCount} 笔
          {state.summary.rolloverOrderCount > 0
            ? ` · 接力中 ${state.summary.rolloverOrderCount} 笔（合计 $${state.summary.grossBuyNotionalUsdc.toFixed(0)}）`
            : ''}
        </small>
      </div>
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>当前持仓</span>
          {state.summary.attentionPositionCount > 0 ? <span className="apyx-pill err">待处理 {state.summary.attentionPositionCount}</span> : null}
        </div>
        <strong className="num">{state.summary.heldApxUsd.toFixed(2)} apx / -{state.summary.netShortStrcQty} STRC</strong>
        <small>成本 ${state.summary.heldCostUsdc.toFixed(2)} · {state.summary.openPositionCount} 笔</small>
      </div>
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>今日盈亏</span>
          <span className="apyx-kpi-tag">亏损上限 -${state.config.maxDailyLossUsd}</span>
        </div>
        <strong className={`num${state.summary.todayRealizedPnlUsd > 0 ? ' apyx-num-ok' : state.summary.todayRealizedPnlUsd < 0 ? ' apyx-num-err' : ''}`}>
          {state.summary.todayRealizedPnlUsd >= 0 ? '+' : ''}${state.summary.todayRealizedPnlUsd.toFixed(2)}
        </strong>
        <small>对冲 {(state.config.hedgeRatio * 100).toFixed(0)}% · 退出目标 {state.config.exitTargetRatio}</small>
      </div>
    </div>

    <section className="apyx-card" aria-label="三档梯度挂单预演与在途订单">
      <div className="apyx-card-head">
        <h3>分档买单（仅 Fill-or-Kill，折价 ≥ 8%）</h3>
        <span className="apyx-mono-sub">有效期 {state.config.orderTtlSec}s · 提前 {state.config.refreshLeadSec}s 接力 · 偏离 {state.config.repriceThresholdBps}bp 改价</span>
      </div>
      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>档位</th>
              <th className="num">折价</th>
              <th className="num">挂单金额 (USDC)</th>
              <th className="num">限价 ($)</th>
              <th className="num">预计买入 apxUSD</th>
              <th className="num">STRC 空单</th>
              <th>对冲</th>
              {isVault ? <th>护栏</th> : null}
              <th>当前挂单</th>
            </tr>
          </thead>
          <tbody>
            {state.tierPreviews.map(t => (
              <tr key={t.tierIndex}>
                <td>#{t.tierIndex + 1} {t.enabled ? '' : <span className="apyx-pill muted">停用</span>}</td>
                <td className="num">-{t.discountPct.toFixed(2)}%</td>
                <td className="num">${t.amountUsdc.toFixed(0)}</td>
                <td className="num">{fmtUsdPrice(t.limitPriceUsd, 5)}</td>
                <td className="num">{t.estApxQty !== null ? t.estApxQty.toFixed(2) : '—'}</td>
                <td className="num">{t.estStrcQty ?? '—'}{t.estStrcNotionalUsd !== null ? ` ($${t.estStrcNotionalUsd.toFixed(0)})` : ''}</td>
                <td>
                  {t.hedgeable ? <span className="apyx-pill ok">可对冲</span>
                    : <>
                      <span className="apyx-pill err" title={t.hedgeBlockReason ?? undefined}>不可对冲</span>
                      {t.hedgeBlockReason ? <small className="apyx-cell-sub apyx-num-err">{t.hedgeBlockReason}</small> : null}
                    </>}
                </td>
                {isVault ? (
                  <td>
                    {t.vaultAllowed ? <span className="apyx-pill ok">通过</span> : <>
                      <span className="apyx-pill err" title={t.vaultBlockReason ?? undefined}>被拦截</span>
                      {t.vaultBlockReason ? <small className="apyx-cell-sub apyx-num-err">{t.vaultBlockReason}</small> : null}
                    </>}
                  </td>
                ) : null}
                <td className="apyx-mono">
                  {t.activeOrderUid ? <>
                    <span className="apyx-pill info">{COW_STATUS_LABELS[t.activeOrderStatus ?? ''] ?? t.activeOrderStatus}</span>{' '}
                    {shortHex(t.activeOrderUid, 10, 6)}
                    {t.rolloverOrderUid ? (
                      <small className="apyx-cell-sub">
                        接力旧单 · {COW_STATUS_LABELS[t.rolloverOrderStatus ?? ''] ?? t.rolloverOrderStatus} {shortHex(t.rolloverOrderUid, 8, 4)}
                      </small>
                    ) : null}
                  </> : <span className="apyx-mono-sub">空闲</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>

    <section className="apyx-card" aria-label="活跃持仓与对冲腿">
      <div className="apyx-card-head">
        <h3>持仓与对冲</h3>
        <span className="apyx-mono-sub">持仓超过 {state.config.maxHoldHours}h 自动退出</span>
      </div>
      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>仓位</th>
              <th>状态</th>
              <th className="num">持有 apxUSD</th>
              <th className="num">入场均价 / 成本</th>
              <th className="num">STRC 目标 / 已空 / 已平</th>
              <th className="num">开空均价</th>
              <th>异常 / 操作</th>
            </tr>
          </thead>
          <tbody>
            {state.activePositions.length === 0 ? (
              <tr><td colSpan={7}><TableEmpty>暂无持仓</TableEmpty></td></tr>
            ) : state.activePositions.map(pos => (
              <tr key={pos.id}>
                <td>
                  <strong className="apyx-mono">{pos.id.slice(0, 8)}</strong>
                  <small className="apyx-cell-sub">
                    {pos.mode === 'live' ? '实盘' : '观察'} · {pos.walletMode === 'vault' ? '金库' : 'EOA'} · {fmtDateTime(pos.openedAt)}
                  </small>
                </td>
                <td><span className={`apyx-pill ${POS_STATUS_TONES[pos.status]}`}>{POS_STATUS_LABELS[pos.status]}</span></td>
                <td className="num">
                  {formatRawToken(pos.apxQtyRaw, APYX_DECIMALS.apxUsd, 2)}
                  {pos.apxSoldRaw !== '0' ? <small className="apyx-cell-sub">已卖 {formatRawToken(pos.apxSoldRaw, APYX_DECIMALS.apxUsd, 2)}</small> : null}
                </td>
                <td className="num">
                  ${pos.entryAvgPriceUsd.toFixed(4)}
                  <small className="apyx-cell-sub">${formatRawToken(pos.entryUsdcRaw, APYX_DECIMALS.usdc, 2)} USDC</small>
                </td>
                <td className="num">{pos.targetStrcQty} / {pos.hedgedStrcQty} / {pos.unwoundStrcQty}</td>
                <td className="num">{pos.hedgeAvgPrice ? `$${pos.hedgeAvgPrice}` : '—'}</td>
                <td>
                  {pos.attentionReason ? <small className="apyx-cell-sub apyx-num-err">{pos.attentionReason}</small> : null}
                  <div className="apyx-btn-row">
                    {pos.status === 'hedged' || pos.status === 'unwinding' ? (
                      <button type="button" className="button secondary" disabled={busy} onClick={() => void handleUnwind(pos.id, false)}>
                        挂单平仓
                      </button>
                    ) : null}
                    {pos.status !== 'hedging' ? (
                      <button type="button" className="button secondary" disabled={busy} onClick={() => void handleUnwind(pos.id, true)}>
                        仅平 STRC 空单
                      </button>
                    ) : null}
                    {pos.status === 'attention' ? (
                      <button type="button" className="button danger" disabled={busy} onClick={() => void handleDismiss(pos.id)}>
                        核实归档
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>

    <section className="apyx-card" aria-label="参数与风控设置">
      <div className="apyx-card-head">
        <h3>参数设置（v{state.configRevision}）</h3>
        <div className="apyx-btn-row">
          {revOutdated ? (
            <button type="button" className="button secondary" onClick={() => setDraftState({ rev: state.configRevision, dirty: false, draft: configToDraft(state.config) })}>
              载入最新 v{state.configRevision}
            </button>
          ) : null}
          <button type="button" className="button primary" disabled={busy || !draftState.dirty} onClick={() => void handleSaveConfig()}>
            <Save size={14} aria-hidden="true" /> 保存参数
          </button>
        </div>
      </div>

      {revOutdated ? <Callout tone="warning">参数已在别处更新到 v{state.configRevision}，你的草稿还在，可载入最新版本后再改。</Callout> : null}

      <div className="apyx-subcard">
        <div className="apyx-subcard-head">
          <h3>买入档位（折价需 ≥ 8%）</h3>
          <button
            type="button"
            className="button secondary"
            disabled={draft.tiers.length >= APYX_MAX_TIERS}
            onClick={() => mutateDraft(d => ({
              ...d,
              tiers: [...d.tiers, { discountPct: String(Math.min(50, (Number(d.tiers[d.tiers.length - 1]?.discountPct ?? 12) || 12) + 2)), amountUsdc: '500', enabled: true }],
            }))}
          >
            <Plus size={14} aria-hidden="true" /> 新增档位
          </button>
        </div>
        {draft.tiers.map((tier, idx) => (
          <div className="apyx-tier-row" key={idx}>
            <label className="apyx-check">
              <input
                type="checkbox"
                checked={tier.enabled}
                onChange={e => mutateDraft(d => ({ ...d, tiers: d.tiers.map((t, i) => i === idx ? { ...t, enabled: e.target.checked } : t) }))}
              />
              <span>#{idx + 1}</span>
            </label>
            <div className="apyx-field">
              <label htmlFor={`apyx-tier-disc-${idx}`}>折价 (%)</label>
              <input
                id={`apyx-tier-disc-${idx}`}
                type="text"
                value={tier.discountPct}
                onChange={e => mutateDraft(d => ({ ...d, tiers: d.tiers.map((t, i) => i === idx ? { ...t, discountPct: e.target.value } : t) }))}
              />
            </div>
            <div className="apyx-field">
              <label htmlFor={`apyx-tier-amt-${idx}`}>金额 (USDC)</label>
              <input
                id={`apyx-tier-amt-${idx}`}
                type="text"
                value={tier.amountUsdc}
                onChange={e => mutateDraft(d => ({ ...d, tiers: d.tiers.map((t, i) => i === idx ? { ...t, amountUsdc: e.target.value } : t) }))}
              />
            </div>
            <button
              type="button"
              className="button secondary"
              disabled={draft.tiers.length <= 1}
              aria-label={`删除第 ${idx + 1} 档`}
              onClick={() => mutateDraft(d => ({ ...d, tiers: d.tiers.filter((_, i) => i !== idx) }))}
            >
              <Trash2 size={14} aria-hidden="true" />
            </button>
          </div>
        ))}
      </div>

      <div className="apyx-form-grid">
        <div className="apyx-field"><label htmlFor="apyx-cfg-max">总仓位上限 (USDC)</label><input id="apyx-cfg-max" type="text" value={draft.maxTotalUsdc} onChange={e => mutateDraft(d => ({ ...d, maxTotalUsdc: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-ttl">CoW 挂单有效期 (120–300s)</label><input id="apyx-cfg-ttl" type="text" value={draft.orderTtlSec} onChange={e => mutateDraft(d => ({ ...d, orderTtlSec: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-lead">提前接力 (10–120s)</label><input id="apyx-cfg-lead" type="text" value={draft.refreshLeadSec} onChange={e => mutateDraft(d => ({ ...d, refreshLeadSec: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-reprice">偏离多少重新挂单 (bps)</label><input id="apyx-cfg-reprice" type="text" value={draft.repriceThresholdBps} onChange={e => mutateDraft(d => ({ ...d, repriceThresholdBps: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-hr">STRC 对冲比率 (0.50–1.00)</label><input id="apyx-cfg-hr" type="text" value={draft.hedgeRatio} onChange={e => mutateDraft(d => ({ ...d, hedgeRatio: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-exit">退出目标比率</label><input id="apyx-cfg-exit" type="text" value={draft.exitTargetRatio} onChange={e => mutateDraft(d => ({ ...d, exitTargetRatio: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-exitdisc">退出卖单让利 (bps)</label><input id="apyx-cfg-exitdisc" type="text" value={draft.exitDiscountBps} onChange={e => mutateDraft(d => ({ ...d, exitDiscountBps: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-hold">最长持仓时长 (小时)</label><input id="apyx-cfg-hold" type="text" value={draft.maxHoldHours} onChange={e => mutateDraft(d => ({ ...d, maxHoldHours: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-slip1">对冲第1轮滑点 (bps)</label><input id="apyx-cfg-slip1" type="text" value={draft.hedgeSlip1Bps} onChange={e => mutateDraft(d => ({ ...d, hedgeSlip1Bps: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-slip2">对冲第2轮滑点 (bps)</label><input id="apyx-cfg-slip2" type="text" value={draft.hedgeSlip2Bps} onChange={e => mutateDraft(d => ({ ...d, hedgeSlip2Bps: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-spread">市价兜底点差上限 (bps)</label><input id="apyx-cfg-spread" type="text" value={draft.hedgeMaxSpreadBps} onChange={e => mutateDraft(d => ({ ...d, hedgeMaxSpreadBps: e.target.value }))} /></div>
        <div className="apyx-field">
          <label>市价兜底开关</label>
          <label className="apyx-check">
            <input type="checkbox" checked={draft.hedgeMarketFallback} onChange={e => mutateDraft(d => ({ ...d, hedgeMarketFallback: e.target.checked }))} />
            <span>两轮 IOC 未全成时允许市价兜底</span>
          </label>
        </div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-d1m">STRC 1m 急跌撤单 (%)</label><input id="apyx-cfg-d1m" type="text" value={draft.strcDrop1mPct} onChange={e => mutateDraft(d => ({ ...d, strcDrop1mPct: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-d5m">STRC 5m 急跌撤单 (%)</label><input id="apyx-cfg-d5m" type="text" value={draft.strcDrop5mPct} onChange={e => mutateDraft(d => ({ ...d, strcDrop5mPct: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-cd">急跌冷却时长 (秒)</label><input id="apyx-cfg-cd" type="text" value={draft.strcCooldownSec} onChange={e => mutateDraft(d => ({ ...d, strcCooldownSec: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-crstep">CR 单轮下跌熔断 (%)</label><input id="apyx-cfg-crstep" type="text" value={draft.crDropStepPct} onChange={e => mutateDraft(d => ({ ...d, crDropStepPct: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-mincr">CR 绝对下限</label><input id="apyx-cfg-mincr" type="text" value={draft.minCappedCr} onChange={e => mutateDraft(d => ({ ...d, minCappedCr: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-loss">当日最大亏损熔断 ($)</label><input id="apyx-cfg-loss" type="text" value={draft.maxDailyLossUsd} onChange={e => mutateDraft(d => ({ ...d, maxDailyLossUsd: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-rpcstale">RPC 数据最长延迟 (秒)</label><input id="apyx-cfg-rpcstale" type="text" value={draft.maxRpcStaleSec} onChange={e => mutateDraft(d => ({ ...d, maxRpcStaleSec: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-strcstale">STRC 报价最长延迟 (秒)</label><input id="apyx-cfg-strcstale" type="text" value={draft.maxStrcStaleSec} onChange={e => mutateDraft(d => ({ ...d, maxStrcStaleSec: e.target.value }))} /></div>
        <div className="apyx-field"><label htmlFor="apyx-cfg-eth">ETH Gas 下限（0 = 不预留 Gas）</label><input id="apyx-cfg-eth" type="text" value={draft.minEthGas} onChange={e => mutateDraft(d => ({ ...d, minEthGas: e.target.value }))} /></div>
      </div>

      <details className="apyx-details">
        <summary><ChevronDown size={14} aria-hidden="true" /> <span>基本面守卫基线重置（仅确认正常扩张或异常单点读数后使用）</span></summary>
        <div className="apyx-details-body">
          <p className="apyx-ref-foot">
            当协议正常增发 <code>apxUSD</code>（&gt;10%）或单次异常高读数拉高 <code>apyUSD</code> 净值峰值导致熔断时，经人工核实后可在此重置对应基线；重置不会自动启动实盘。
          </p>
          <div className="apyx-btn-row">
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => void handleResetSupplyBaseline()}
            >
              <RotateCcw size={14} aria-hidden="true" /> 重置 apxUSD 供应量基线
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy}
              onClick={() => void handleResetVaultRatePeak()}
            >
              <RotateCcw size={14} aria-hidden="true" /> 重置 apyUSD 净值峰值
            </button>
          </div>
        </div>
      </details>
    </section>

    <section className="apyx-card" aria-label="近期 CoW 订单流水">
      <div className="apyx-card-head">
        <h3>最近 CoW 订单</h3>
      </div>
      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>时间 / UID</th>
              <th>方向</th>
              <th>状态</th>
              <th className="num">限价 / 锚</th>
              <th className="num">挂单量</th>
              <th className="num">已成交量</th>
              <th>说明</th>
            </tr>
          </thead>
          <tbody>
            {state.recentOrders.length === 0 ? (
              <tr><td colSpan={7}><TableEmpty>暂无订单</TableEmpty></td></tr>
            ) : state.recentOrders.map(o => (
              <tr key={o.orderUid}>
                <td>
                  <span className="apyx-mono">{shortHex(o.orderUid, 10, 6)}</span>
                  <small className="apyx-cell-sub">{fmtDateTime(o.createdAt)}</small>
                </td>
                <td>
                  {o.side === 'buy_apx' ? `买 apxUSD${o.discountPct !== null ? ` (-${o.discountPct}%)` : ''}` : '卖 apxUSD 退出'}
                  <small className="apyx-cell-sub">
                    {o.mode === 'live' ? '实盘' : '观察'} · {o.walletMode === 'vault' ? `金库(${o.signingScheme})` : 'EOA'}
                  </small>
                </td>
                <td><span className={`apyx-pill ${o.status === 'filled' ? 'ok' : o.status === 'open' ? 'info' : o.status === 'rejected' || o.status === 'unknown' ? 'err' : 'muted'}`}>{COW_STATUS_LABELS[o.status] ?? o.status}</span></td>
                <td className="num">${o.limitPriceUsd.toFixed(5)} / {o.anchorCrAtCreate.toFixed(4)}</td>
                <td className="num">
                  {o.side === 'buy_apx'
                    ? `${formatRawToken(o.sellAmountRaw, APYX_DECIMALS.usdc, 2)} USDC`
                    : `${formatRawToken(o.sellAmountRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD`}
                </td>
                <td className="num">
                  {o.executedBuyRaw !== '0'
                    ? (o.side === 'buy_apx'
                      ? `${formatRawToken(o.executedBuyRaw, APYX_DECIMALS.apxUsd, 2)} apxUSD`
                      : `${formatRawToken(o.executedBuyRaw, APYX_DECIMALS.usdc, 2)} USDC`)
                    : '—'}
                </td>
                <td>{o.error ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  </div>;
}
