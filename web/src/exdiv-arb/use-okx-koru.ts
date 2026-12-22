// OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利前端状态与操作 Hook。
// 仅在 #/exdiv-arb/okx-koru 页签激活挂载时轮询 /api/exdiv-arb/okx-koru/state（4000ms），
// 提交成功、点击取消/清零、SPA 切页组件卸载及 pagehide 时清零全部明文凭据；全部写操作遵循 L089 触发缓存失效与状态刷新。
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  OkxKoruAccountSource,
  OkxKoruAccountView,
  OkxKoruClosePreview,
  OkxKoruConfig,
  OkxKoruHandoffResult,
  OkxKoruJob,
  OkxKoruOpenPreview,
  OkxKoruPoolAccountRow,
  OkxKoruPoolFaultPolicy,
  OkxKoruPoolMutationResult,
  OkxKoruPoolRemoveResult,
  OkxKoruPosition,
  OkxKoruRebalancePreview,
  OkxKoruReconcileResult,
  OkxKoruRepairMode,
  OkxKoruRepairPreview,
  OkxKoruStateView,
} from '../../../src/exdiv-arb/okx-koru/types.ts';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import {
  scopedStopQuestion,
  submitDomainTrade,
} from '../domain-trade-requests.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';
import { useLiveResource } from '../use-live-resource.ts';
import {
  ACCOUNT_SOURCE_LABELS,
  configToPayload,
  formatOkxKoruErrorHint,
  isOkxKoruConfigDraftDirty,
  JOB_STATUS_LABELS,
  okxKoruConfigToDraft,
  parseOkxKoruConfigDraft,
  parseOkxKoruFeeDraft,
  POOL_FAULT_POLICY_LABELS,
  resolveCloseScopeQty,
  validateOkxDedicatedAccountInput,
  validateOkxKoruCloseInput,
  validateOkxKoruConfigDraft,
  validateOkxKoruOpenInput,
  validateOkxPoolAccountInput,
  validateOkxPoolAccountPatchInput,
  validateOkxPoolDefaultsDraft,
  type OkxKoruCloseInput,
  type OkxKoruConfigDraft,
  type OkxKoruOpenInput,
  type OkxPoolAccountInput,
  type OkxPoolAccountPatchInput,
} from './okx-koru-form.ts';
import type { ExDivBanner } from './shared.tsx';

const OKX_KORU_POLL_MS = 4_000;

export type LocalOkxOpenPreview = OkxKoruOpenPreview & { localExpiresAt: number };
export type LocalOkxClosePreview = OkxKoruClosePreview & { localExpiresAt: number };
export type LocalOkxRebalancePreview = OkxKoruRebalancePreview & { localExpiresAt: number };
export type LocalOkxRepairPreview = OkxKoruRepairPreview & { localExpiresAt: number };

interface PreviewSyncTracker {
  previewId: string;
  alignedState: OkxKoruStateView | null;
  alignedSig: string | null;
  lastSyncKey: string | null;
}

function accountRowSig(row: OkxKoruPoolAccountRow | undefined): string {
  if (!row) return 'missing';
  return `${row.accountId}:${row.positionRevision}:${row.enabled ? 1 : 0}:${row.status}:${row.positionStatus}`;
}

function poolScopeSig(state: OkxKoruStateView | null, targetAccountId: string): string {
  const pool = state?.pool;
  if (!pool) return 'no-pool';
  if (targetAccountId) {
    return `${pool.summary.poolRevision}|${accountRowSig(pool.accounts.find(a => a.accountId === targetAccountId))}`;
  }
  return `${pool.summary.poolRevision}|${pool.accounts.map(accountRowSig).join(',')}`;
}

function isAttentionAccount(row: OkxKoruPoolAccountRow): boolean {
  return row.status === 'attention' || row.positionStatus === 'attention' || row.hasUncertainOrder;
}

function scrollPanelIntoView(el: HTMLElement | null): void {
  if (!el || typeof window === 'undefined') return;
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
  el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'nearest' });
  const focusable = el.querySelector<HTMLElement>('select, button:not(:disabled), input:not(:disabled)');
  focusable?.focus({ preventScroll: true });
}

export function useOkxKoru(onExpired: () => void, enabled = true) {
  const { confirm, isAlive } = useDialogGuard();
  const resource = useLiveResource<OkxKoruStateView>('/api/exdiv-arb/okx-koru/state', {
    intervalMs: OKX_KORU_POLL_MS,
    timeoutMs: 10_000,
    enabled,
    onExpired,
  });
  const { data: state, status, error, refresh, commit, receivedAt } = resource;
  const stateRef = useRef<OkxKoruStateView | null>(null);
  stateRef.current = state;
  const receivedAtRef = useRef<number | null>(null);
  receivedAtRef.current = receivedAt;

  const pollBlocked = status === 'error' || status === 'offline' || Boolean(error);

  const closePanelRef = useRef<HTMLElement | null>(null);
  const repairPanelRef = useRef<HTMLElement | null>(null);

  const [banner, setBanner] = useState<ExDivBanner | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = useRef(false);
  const setBusySync = useCallback((next: string | null) => {
    busyRef.current = next !== null;
    if (isAlive()) setBusyKey(next);
  }, [isAlive]);

  // 独立停止链路状态（严禁与 busyRef/busyKey 互斥，确保任务执行中仍可立即急停 — F-P1-2）
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  const setStoppingSync = useCallback((next: boolean) => {
    stoppingRef.current = next;
    if (isAlive()) setStopping(next);
  }, [isAlive]);

  // 专户新增与凭据轮换密钥仅存组件内存，严禁落入 storage/URL/控制台；提交成功、点击取消/清零、SPA 切页组件卸载、window.pagehide 4 处自动清零
  const [addAccountLabel, setAddAccountLabel] = useState('');
  const [addMaxEwyOverride, setAddMaxEwyOverride] = useState('');
  const [addMaxKoruOverride, setAddMaxKoruOverride] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [passphrase, setPassphrase] = useState('');

  const [rotateApiKey, setRotateApiKey] = useState('');
  const [rotateApiSecret, setRotateApiSecret] = useState('');
  const [rotatePassphrase, setRotatePassphrase] = useState('');

  const clearAddSecrets = useCallback(() => {
    setApiKey('');
    setApiSecret('');
    setPassphrase('');
  }, []);

  const clearRotateSecrets = useCallback(() => {
    setRotateApiKey('');
    setRotateApiSecret('');
    setRotatePassphrase('');
  }, []);

  const clearSecrets = useCallback(() => {
    setApiKey('');
    setApiSecret('');
    setPassphrase('');
    setRotateApiKey('');
    setRotateApiSecret('');
    setRotatePassphrase('');
  }, []);

  // 保留 SPA 切页组件卸载 cleanup 与 window.pagehide 清零；不监听 window.blur / visibilitychange，避免跨窗口或切换密码管理器复制粘贴凭据时误清空
  useEffect(() => {
    const onPageHide = () => {
      clearSecrets();
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      clearSecrets();
    };
  }, [clearSecrets]);

  // 配置草稿（费率 + 池级默认硬帽 + 收盘调仓护栏）
  const [configDraft, setConfigDraft] = useState<OkxKoruConfigDraft | null>(null);
  const configDraftRef = useRef<OkxKoruConfigDraft | null>(null);
  configDraftRef.current = configDraft;
  const [configDirty, setConfigDirty] = useState(false);
  const configDirtyRef = useRef(false);
  configDirtyRef.current = configDirty;
  const configDraftSeqRef = useRef(0);
  const feeDraftSeqRef = useRef(0);
  const poolDefaultsDraftSeqRef = useRef(0);
  const [showRebalanceConfig, setShowRebalanceConfig] = useState(false);

  const updateConfigDraft = useCallback((updater: (prev: OkxKoruConfigDraft) => OkxKoruConfigDraft) => {
    configDraftSeqRef.current += 1;
    configDirtyRef.current = true;
    setConfigDirty(true);
    setConfigDraft(prev => {
      if (!prev) return prev;
      const next = updater(prev);
      if (next.makerFeeBp !== prev.makerFeeBp || next.takerFeeBp !== prev.takerFeeBp) {
        feeDraftSeqRef.current += 1;
      }
      if (
        next.defaultMaxEwySharesPerAccount !== prev.defaultMaxEwySharesPerAccount
        || next.defaultMaxKoruSharesPerAccount !== prev.defaultMaxKoruSharesPerAccount
        || next.rebalanceBlockAboveTierLine !== prev.rebalanceBlockAboveTierLine
      ) {
        poolDefaultsDraftSeqRef.current += 1;
      }
      configDraftRef.current = next;
      return next;
    });
  }, []);

  const reloadLatestConfig = useCallback(() => {
    const cfg = stateRef.current?.config;
    if (!cfg) return;
    configDraftSeqRef.current += 1;
    feeDraftSeqRef.current += 1;
    poolDefaultsDraftSeqRef.current += 1;
    const next = okxKoruConfigToDraft(cfg);
    configDraftRef.current = next;
    configDirtyRef.current = false;
    setConfigDraft(next);
    setConfigDirty(false);
  }, []);

  // 分批开仓表单
  const [openForm, setOpenForm] = useState<OkxKoruOpenInput>({
    totalNotionalUsd: '20000',
    sliceEwyNotionalUsd: '5000',
    slippageBp: '35',
    maxChaseTicks: '5',
    maxRepostsPerSlice: '8',
    sliceIntervalSec: '2',
  });
  const openInitRef = useRef(false);
  const [openPreview, setOpenPreview] = useState<LocalOkxOpenPreview | null>(null);
  const openPreviewSeqRef = useRef(0);
  const openPreviewSyncRef = useRef<PreviewSyncTracker | null>(null);

  const updateOpenForm = useCallback((updater: (prev: OkxKoruOpenInput) => OkxKoruOpenInput) => {
    openPreviewSeqRef.current += 1;
    setOpenPreview(null);
    setOpenForm(updater);
  }, []);

  // 只减平仓表单与作用范围（''=全池串行 | 指定 accountId）
  const [closeTargetAccountId, setCloseTargetAccountIdRaw] = useState('');
  const [closeForm, setCloseForm] = useState<OkxKoruCloseInput>({
    mode: 'full',
    closeRatioPct: '50',
    ewyCloseQty: '',
    sliceEwyNotionalUsd: '5000',
    slippageBp: '35',
    maxChaseTicks: '5',
    maxRepostsPerSlice: '8',
    sliceIntervalSec: '2',
  });
  const closeInitRef = useRef(false);
  const [closePreview, setClosePreview] = useState<LocalOkxClosePreview | null>(null);
  const closePreviewSeqRef = useRef(0);
  const closePreviewSyncRef = useRef<PreviewSyncTracker | null>(null);

  const setCloseTargetAccountId = useCallback((next: string) => {
    closePreviewSeqRef.current += 1;
    setClosePreview(null);
    setCloseTargetAccountIdRaw(next);
  }, []);

  const updateCloseForm = useCallback((updater: (prev: OkxKoruCloseInput) => OkxKoruCloseInput) => {
    closePreviewSeqRef.current += 1;
    setClosePreview(null);
    setCloseForm(updater);
  }, []);

  // 收盘调仓目标账户、预览与 950 股跨档显式确认
  const [rebalanceTargetAccountId, setRebalanceTargetAccountIdRaw] = useState('');
  const [rebalancePreview, setRebalancePreview] = useState<LocalOkxRebalancePreview | null>(null);
  const [rebalanceConfirmCrossTier, setRebalanceConfirmCrossTier] = useState(false);
  const rebalancePreviewSeqRef = useRef(0);
  const rebalancePreviewSyncRef = useRef<PreviewSyncTracker | null>(null);

  const setRebalanceTargetAccountId = useCallback((next: string) => {
    rebalancePreviewSeqRef.current += 1;
    setRebalancePreview(null);
    setRebalanceConfirmCrossTier(false);
    setRebalanceTargetAccountIdRaw(next);
  }, []);

  // 残腿与未决修复控制台目标账户（默认自动选中首个 attention 账户，明确手动选择则保持）
  const [repairTargetAccountId, setRepairTargetAccountIdRaw] = useState('');
  const repairTargetManualRef = useRef(false);
  const [reconcileResult, setReconcileResult] = useState<OkxKoruReconcileResult | null>(null);
  const [repairPreview, setRepairPreview] = useState<LocalOkxRepairPreview | null>(null);
  const repairPreviewSeqRef = useRef(0);
  const repairPreviewSyncRef = useRef<PreviewSyncTracker | null>(null);
  const [handoffNote, setHandoffNote] = useState('');
  const [handoffConfirmed, setHandoffConfirmed] = useState(false);

  const setRepairTargetAccountId = useCallback((next: string) => {
    repairTargetManualRef.current = next !== '';
    repairPreviewSeqRef.current += 1;
    setRepairPreview(null);
    setReconcileResult(null);
    setRepairTargetAccountIdRaw(next);
  }, []);

  // 任务与审计表按账户筛选
  const [auditFilterAccountId, setAuditFilterAccountId] = useState('');

  // 快捷入口：从账户池行直达单号平仓或修复台并锁定该号
  const selectAccountForClose = useCallback((accountId: string) => {
    setCloseTargetAccountId(accountId);
    scrollPanelIntoView(closePanelRef.current);
  }, [setCloseTargetAccountId]);

  const selectAccountForRepair = useCallback((accountId: string) => {
    setRepairTargetAccountId(accountId);
    scrollPanelIntoView(repairPanelRef.current);
  }, [setRepairTargetAccountId]);

  // 同步服务端配置到未编辑草稿及初始表单默认值
  useEffect(() => {
    if (!state) return;
    if (!configDraft) {
      setConfigDraft(okxKoruConfigToDraft(state.config));
      setConfigDirty(false);
    } else if (!configDirty && state.config.revision > configDraft.revision) {
      setConfigDraft(okxKoruConfigToDraft(state.config));
    }
    if (!openInitRef.current) {
      openInitRef.current = true;
      setOpenForm({
        totalNotionalUsd: String(state.config.defaultTotalNotionalUsd),
        sliceEwyNotionalUsd: String(state.config.defaultSliceEwyNotionalUsd),
        slippageBp: String(state.config.slippageBp),
        maxChaseTicks: String(state.config.maxChaseTicks),
        maxRepostsPerSlice: String(state.config.maxRepostsPerSlice),
        sliceIntervalSec: String(state.config.sliceIntervalSec),
      });
    }
    if (!closeInitRef.current) {
      closeInitRef.current = true;
      setCloseForm(prev => ({
        ...prev,
        sliceEwyNotionalUsd: String(state.config.defaultSliceEwyNotionalUsd),
        slippageBp: String(state.config.slippageBp),
        maxChaseTicks: String(state.config.maxChaseTicks),
        maxRepostsPerSlice: String(state.config.maxRepostsPerSlice),
        sliceIntervalSec: String(state.config.sliceIntervalSec),
      }));
    }
  }, [state, configDraft, configDirty]);

  // 同步池内账户列表变化：清理已移除账户的目标选中态，并为修复台自动定位首个 attention 账户
  useEffect(() => {
    const accounts = state?.pool?.accounts;
    if (!accounts || accounts.length === 0) {
      if (closeTargetAccountId) setCloseTargetAccountId('');
      if (rebalanceTargetAccountId) setRebalanceTargetAccountId('');
      if (repairTargetAccountId) {
        repairTargetManualRef.current = false;
        setRepairTargetAccountIdRaw('');
      }
      if (auditFilterAccountId) setAuditFilterAccountId('');
      return;
    }

    const exists = (id: string) => accounts.some(a => a.accountId === id);
    if (closeTargetAccountId && !exists(closeTargetAccountId)) {
      setCloseTargetAccountId('');
    }
    if (rebalanceTargetAccountId && !exists(rebalanceTargetAccountId)) {
      setRebalanceTargetAccountId('');
    }
    if (auditFilterAccountId && !exists(auditFilterAccountId)) {
      setAuditFilterAccountId('');
    }

    const currentRepairValid = Boolean(repairTargetAccountId && exists(repairTargetAccountId));
    if (!currentRepairValid) {
      repairTargetManualRef.current = false;
    }
    if (!repairTargetManualRef.current) {
      const firstAttention = accounts.find(isAttentionAccount);
      const preferred = firstAttention
        ? firstAttention.accountId
        : accounts.length > 1
          ? accounts[0]!.accountId
          : '';
      if (preferred !== repairTargetAccountId) {
        repairPreviewSeqRef.current += 1;
        setRepairPreview(null);
        setRepairTargetAccountIdRaw(preferred);
      }
    }
  }, [
    state?.pool?.accounts,
    closeTargetAccountId,
    rebalanceTargetAccountId,
    repairTargetAccountId,
    auditFilterAccountId,
    setCloseTargetAccountId,
    setRebalanceTargetAccountId,
  ]);

  // 预演自动作废：单调修订号仅在本地 state 严格大于预演版本（>）时作废；
  // 预演返回修订号领先滞后轮询快照（preview > state）时保留预演并去重触发一次 refresh() 拉齐；
  // 仅在 state 对齐后再次收到更新 state 且签名实质变化时按签名作废，避免旧快照误杀新预演。
  useEffect(() => {
    if (!state) return;
    const pool = state.pool;
    let needsRefresh = false;

    const ensureTracker = (
      ref: { current: PreviewSyncTracker | null },
      previewId: string,
    ): PreviewSyncTracker => {
      if (ref.current?.previewId === previewId) return ref.current;
      const created: PreviewSyncTracker = {
        previewId,
        alignedState: null,
        alignedSig: null,
        lastSyncKey: null,
      };
      ref.current = created;
      return created;
    };

    if (!openPreview) {
      openPreviewSyncRef.current = null;
    } else {
      const meta = ensureTracker(openPreviewSyncRef, openPreview.previewId);
      const configStale = state.config.revision > openPreview.configRevision;
      const posStale = state.position.revision > openPreview.positionRevision;
      const poolStale = Boolean(
        pool && openPreview.poolRevision !== undefined && pool.summary.poolRevision > openPreview.poolRevision,
      );
      const configAhead = openPreview.configRevision > state.config.revision;
      const posAhead = openPreview.positionRevision > state.position.revision;
      const poolAhead = Boolean(
        pool && openPreview.poolRevision !== undefined && openPreview.poolRevision > pool.summary.poolRevision,
      );
      if (configStale || posStale || poolStale) {
        openPreviewSeqRef.current += 1;
        openPreviewSyncRef.current = null;
        setOpenPreview(null);
      } else if (configAhead || posAhead || poolAhead) {
        const syncKey = `${openPreview.previewId}:${openPreview.configRevision}:${openPreview.positionRevision}:${openPreview.poolRevision ?? ''}`;
        if (meta.lastSyncKey !== syncKey) {
          meta.lastSyncKey = syncKey;
          needsRefresh = true;
        }
      } else {
        const sourceChanged = !pool && state.account.activeSource !== openPreview.accountSource;
        const curSig = poolScopeSig(state, '');
        if (sourceChanged) {
          openPreviewSeqRef.current += 1;
          openPreviewSyncRef.current = null;
          setOpenPreview(null);
        } else if (meta.alignedSig === null) {
          meta.alignedState = state;
          meta.alignedSig = curSig;
        } else if (pool && state !== meta.alignedState && curSig !== meta.alignedSig) {
          openPreviewSeqRef.current += 1;
          openPreviewSyncRef.current = null;
          setOpenPreview(null);
        }
      }
    }

    if (!closePreview) {
      closePreviewSyncRef.current = null;
    } else {
      const meta = ensureTracker(closePreviewSyncRef, closePreview.previewId);
      const targetId = closePreview.targetAccountId ?? '';
      const targetRow = targetId && pool ? pool.accounts.find(a => a.accountId === targetId) : undefined;
      const configStale = state.config.revision > closePreview.configRevision;
      const posStale = state.position.revision > closePreview.positionRevision;
      const poolStale = Boolean(
        pool && closePreview.poolRevision !== undefined && pool.summary.poolRevision > closePreview.poolRevision,
      );
      const configAhead = closePreview.configRevision > state.config.revision;
      const posAhead = closePreview.positionRevision > state.position.revision;
      const poolAhead = Boolean(
        pool && closePreview.poolRevision !== undefined && closePreview.poolRevision > pool.summary.poolRevision,
      );
      if (configStale || posStale || poolStale) {
        closePreviewSeqRef.current += 1;
        closePreviewSyncRef.current = null;
        setClosePreview(null);
      } else if (configAhead || posAhead || poolAhead) {
        const syncKey = `${closePreview.previewId}:${closePreview.configRevision}:${closePreview.positionRevision}:${closePreview.poolRevision ?? ''}`;
        if (meta.lastSyncKey !== syncKey) {
          meta.lastSyncKey = syncKey;
          needsRefresh = true;
        }
      } else {
        const closeTargetUnavailable = targetId && pool
          ? !targetRow || targetRow.positionStatus !== 'open'
          : pool
            ? !pool.accounts.some(a => a.positionStatus === 'open')
            : state.position.status !== 'open';
        const curSig = poolScopeSig(state, targetId);
        if (closeTargetUnavailable) {
          closePreviewSeqRef.current += 1;
          closePreviewSyncRef.current = null;
          setClosePreview(null);
        } else if (meta.alignedSig === null) {
          meta.alignedState = state;
          meta.alignedSig = curSig;
        } else if (pool && state !== meta.alignedState && curSig !== meta.alignedSig) {
          closePreviewSeqRef.current += 1;
          closePreviewSyncRef.current = null;
          setClosePreview(null);
        }
      }
    }

    if (!rebalancePreview) {
      rebalancePreviewSyncRef.current = null;
    } else {
      const meta = ensureTracker(rebalancePreviewSyncRef, rebalancePreview.previewId);
      const targetId = rebalancePreview.targetAccountId ?? '';
      const targetRow = targetId && pool ? pool.accounts.find(a => a.accountId === targetId) : undefined;
      const configStale = state.config.revision > rebalancePreview.configRevision;
      const posStale = state.position.revision > rebalancePreview.positionRevision;
      const poolStale = Boolean(
        pool && rebalancePreview.poolRevision !== undefined && pool.summary.poolRevision > rebalancePreview.poolRevision,
      );
      const configAhead = rebalancePreview.configRevision > state.config.revision;
      const posAhead = rebalancePreview.positionRevision > state.position.revision;
      const poolAhead = Boolean(
        pool && rebalancePreview.poolRevision !== undefined && rebalancePreview.poolRevision > pool.summary.poolRevision,
      );
      if (configStale || posStale || poolStale) {
        rebalancePreviewSeqRef.current += 1;
        rebalancePreviewSyncRef.current = null;
        setRebalancePreview(null);
        setRebalanceConfirmCrossTier(false);
      } else if (configAhead || posAhead || poolAhead) {
        const syncKey = `${rebalancePreview.previewId}:${rebalancePreview.configRevision}:${rebalancePreview.positionRevision}:${rebalancePreview.poolRevision ?? ''}`;
        if (meta.lastSyncKey !== syncKey) {
          meta.lastSyncKey = syncKey;
          needsRefresh = true;
        }
      } else {
        const rebTargetUnavailable = targetId && pool
          ? !targetRow || targetRow.positionStatus !== 'open'
          : pool
            ? !pool.accounts.some(a => a.positionStatus === 'open')
            : state.position.status !== 'open';
        const curSig = poolScopeSig(state, targetId);
        if (rebTargetUnavailable) {
          rebalancePreviewSeqRef.current += 1;
          rebalancePreviewSyncRef.current = null;
          setRebalancePreview(null);
          setRebalanceConfirmCrossTier(false);
        } else if (meta.alignedSig === null) {
          meta.alignedState = state;
          meta.alignedSig = curSig;
        } else if (pool && state !== meta.alignedState && curSig !== meta.alignedSig) {
          rebalancePreviewSeqRef.current += 1;
          rebalancePreviewSyncRef.current = null;
          setRebalancePreview(null);
          setRebalanceConfirmCrossTier(false);
        }
      }
    }

    if (!repairPreview) {
      repairPreviewSyncRef.current = null;
    } else {
      const meta = ensureTracker(repairPreviewSyncRef, repairPreview.previewId);
      const targetId = repairPreview.accountId ?? '';
      const targetRow = targetId && pool ? pool.accounts.find(a => a.accountId === targetId) : undefined;
      if (targetId && pool && !targetRow) {
        repairPreviewSeqRef.current += 1;
        repairPreviewSyncRef.current = null;
        setRepairPreview(null);
      } else {
        const refPosRev = targetRow ? targetRow.positionRevision : state.position.revision;
        const posStale = refPosRev > repairPreview.positionRevision;
        const posAhead = repairPreview.positionRevision > refPosRev;
        if (posStale) {
          repairPreviewSeqRef.current += 1;
          repairPreviewSyncRef.current = null;
          setRepairPreview(null);
        } else if (posAhead) {
          const syncKey = `${repairPreview.previewId}:${repairPreview.positionRevision}`;
          if (meta.lastSyncKey !== syncKey) {
            meta.lastSyncKey = syncKey;
            needsRefresh = true;
          }
        } else {
          const curSig = poolScopeSig(state, targetId);
          if (meta.alignedSig === null) {
            meta.alignedState = state;
            meta.alignedSig = curSig;
          } else if (pool && state !== meta.alignedState && curSig !== meta.alignedSig) {
            repairPreviewSeqRef.current += 1;
            repairPreviewSyncRef.current = null;
            setRepairPreview(null);
          }
        }
      }
    }

    if (needsRefresh) {
      void refresh();
    }
  }, [state, openPreview, closePreview, rebalancePreview, repairPreview, refresh]);

  const toLocalExpiresAt = useCallback((serverExpiresAt: number): number => {
    const cur = stateRef.current;
    const recAt = receivedAtRef.current;
    const serverOffsetMs = cur && recAt !== null ? cur.now - recAt : 0;
    return serverExpiresAt - serverOffsetMs;
  }, []);

  const handleError = useCallback((err: unknown, fallback: string) => {
    if (err instanceof ApiError && err.status === 401) onExpired();
    const tone = err instanceof StepUpCancelledError || err instanceof StepUpUnavailableError
      ? 'warning'
      : 'error';
    const text = formatOkxKoruErrorHint(err) || fallback;
    if (isAlive()) setBanner({ tone, text });
  }, [onExpired, isAlive]);

  // 1. 手动刷新双腿盘口与指数
  const onRefreshMarket = async () => {
    if (busyRef.current) return;
    setBusySync('refresh');
    setBanner(null);
    try {
      const updated = await api<OkxKoruStateView>('/api/exdiv-arb/okx-koru/refresh', {
        body: {},
        timeoutMs: 20_000,
      });
      if (!isAlive()) return;
      commit(updated);
      setBanner({ tone: 'success', text: '已刷新 OKX 双腿盘口、新鲜指数、资金费与账户池快照' });
    } catch (err) {
      handleError(err, '刷新 OKX 双腿行情失败');
    } finally {
      setBusySync(null);
    }
  };

  // 2. 保存专用 OKX 账户凭据（一期回退路径：普通 api()，不进 sessionStorage）
  const onSaveDedicatedAccount = async () => {
    if (busyRef.current) return;
    const validationErr = validateOkxDedicatedAccountInput({ apiKey, apiSecret, passphrase });
    if (validationErr) {
      setBanner({ tone: 'warning', text: validationErr });
      return;
    }
    const payload = {
      apiKey: apiKey.trim(),
      apiSecret: apiSecret.trim(),
      passphrase,
    };
    setBusySync('save-dedicated');
    setBanner(null);
    try {
      const accountView = await api<OkxKoruAccountView>('/api/exdiv-arb/okx-koru/account/dedicated', {
        body: payload,
        timeoutMs: 20_000,
      });
      clearAddSecrets();
      const cur = stateRef.current;
      if (cur && accountView) commit({ ...cur, account: accountView });
      await refresh();
      if (isAlive()) {
        setBanner({ tone: 'success', text: '已核验并保存 OKX 原生全仓专户凭据（600 权限，本地密钥输入已清零）' });
      }
    } catch (err) {
      handleError(err, '保存 OKX 专户凭据失败');
    } finally {
      setBusySync(null);
    }
  };

  // 3. 重置专用 OKX 账户凭据（一期回退路径：普通 api()）
  const onResetDedicatedAccount = async () => {
    if (busyRef.current) return;
    setBusySync('reset-dedicated');
    setBanner(null);
    try {
      const ok = await confirm(
        '确认移除已保存的 OKX 专户凭据文件（exdiv-okx-account.json）？移除后若仍选择「专户」来源将无法发单与查单。',
        { title: '重置 OKX 专户凭据', confirmLabel: '确认重置', tone: 'danger' },
      );
      if (!ok || !isAlive()) return;
      const accountView = await api<OkxKoruAccountView>('/api/exdiv-arb/okx-koru/account/dedicated/reset', {
        body: {},
      });
      clearAddSecrets();
      const cur = stateRef.current;
      if (cur && accountView) commit({ ...cur, account: accountView });
      await refresh();
      if (isAlive()) setBanner({ tone: 'info', text: '已移除 OKX 专户凭据' });
    } catch (err) {
      handleError(err, '重置 OKX 专户凭据失败');
    } finally {
      setBusySync(null);
    }
  };

  // 3b. 二期账户池：新增专户或一键接入平台全仓账户（普通 api()，严禁进 sessionStorage）
  const onAddPoolAccount = async (input: OkxPoolAccountInput): Promise<boolean> => {
    if (busyRef.current) return false;
    const checked = validateOkxPoolAccountInput(input);
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return false;
    }
    setBusySync(`pool-add-${input.kind}`);
    setBanner(null);
    try {
      const result = await api<OkxKoruPoolMutationResult>('/api/exdiv-arb/okx-koru/accounts/add', {
        body: checked.payload,
        timeoutMs: 25_000,
      });
      if (input.kind === 'dedicated') {
        clearAddSecrets();
        if (isAlive()) {
          setAddAccountLabel('');
          setAddMaxEwyOverride('');
          setAddMaxKoruOverride('');
        }
      }
      const cur = stateRef.current;
      if (cur && result?.pool) {
        commit({
          ...cur,
          pool: result.pool,
          ...(result.accountView ? { account: result.accountView } : {}),
        });
      }
      await refresh();
      if (isAlive()) {
        const warnTail = checked.warnings.length > 0 ? `（提醒：${checked.warnings.join('；')}）` : '';
        const secretNote = input.kind === 'dedicated' ? '，本地密钥输入已清零' : '';
        setBanner({
          tone: 'success',
          text: `已核验并接入 OKX 全仓账户「${result?.account?.label ?? checked.payload.label}」${secretNote}${warnTail}`,
        });
      }
      return true;
    } catch (err) {
      handleError(err, '新增 OKX 池账户失败');
      return false;
    } finally {
      setBusySync(null);
    }
  };

  // 3c. 二期账户池：独立专户凭据轮换（普通 api()，严禁进 sessionStorage）
  const onRotatePoolCredentials = async (accountId: string): Promise<boolean> => {
    if (busyRef.current) return false;
    const credErr = validateOkxDedicatedAccountInput({
      apiKey: rotateApiKey,
      apiSecret: rotateApiSecret,
      passphrase: rotatePassphrase,
    });
    if (credErr) {
      setBanner({ tone: 'warning', text: credErr });
      return false;
    }
    const payload = {
      accountId,
      apiKey: rotateApiKey.trim(),
      apiSecret: rotateApiSecret.trim(),
      passphrase: rotatePassphrase,
    };
    setBusySync(`pool-rotate-${accountId}`);
    setBanner(null);
    try {
      const result = await api<OkxKoruPoolMutationResult>('/api/exdiv-arb/okx-koru/accounts/credentials', {
        body: payload,
        timeoutMs: 25_000,
      });
      clearRotateSecrets();
      const cur = stateRef.current;
      if (cur && result?.pool) {
        commit({
          ...cur,
          pool: result.pool,
          ...(result.accountView ? { account: result.accountView } : {}),
        });
      }
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: 'success',
          text: `已核验并完成账户「${result?.account?.label ?? accountId}」凭据轮换（本地密钥输入已清零）`,
        });
      }
      return true;
    } catch (err) {
      handleError(err, '轮换 OKX 专户凭据失败');
      return false;
    } finally {
      setBusySync(null);
    }
  };

  // 3d. 二期账户池：更新标签/启停/单号硬帽（无密钥，走编号幂等 okx-account-update）
  const onUpdatePoolAccount = async (
    accountId: string,
    patch: OkxPoolAccountPatchInput,
  ): Promise<boolean> => {
    if (busyRef.current) return false;
    const checked = validateOkxPoolAccountPatchInput(patch);
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return false;
    }
    const expectedPoolRevision = stateRef.current?.pool?.summary.poolRevision;
    setBusySync(`pool-update-${accountId}`);
    setBanner(null);
    try {
      const res = await submitDomainTrade<OkxKoruPoolMutationResult>(
        'exdiv-arb',
        'okx-account-update',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/accounts/update', {
          requestId,
          accountId,
          ...checked.payload,
          ...(expectedPoolRevision !== undefined ? { expectedPoolRevision } : {}),
        }),
        { accepts: r => Boolean(r?.account?.accountId && r?.pool) },
      );
      if (res.state === 'submitted') {
        const cur = stateRef.current;
        if (cur) {
          commit({
            ...cur,
            pool: res.value.pool,
            ...(res.value.accountView ? { account: res.value.accountView } : {}),
          });
        }
        await refresh();
        if (isAlive()) {
          const warnTail = checked.warnings.length > 0 ? `（提醒：${checked.warnings.join('；')}）` : '';
          setBanner({
            tone: 'success',
            text: `已更新账户「${res.value.account.label}」池配置${warnTail}`,
          });
        }
        return true;
      }
      if (res.state === 'recovered') {
        await refresh();
        if (isAlive()) {
          setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实账户配置更新，已同步最新状态` });
        }
        return true;
      }
      return false;
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '更新 OKX 池账户配置失败');
      return false;
    } finally {
      setBusySync(null);
    }
  };

  const onTogglePoolAccountEnabled = async (row: OkxKoruPoolAccountRow) => {
    if (row.canEdit === false || row.accountId.startsWith('orphan-')) return;
    await onUpdatePoolAccount(row.accountId, {
      label: row.label,
      enabled: !row.enabled,
      maxEwySharesOverride: row.maxEwySharesOverride === null ? '' : String(row.maxEwySharesOverride),
      maxKoruSharesOverride: row.maxKoruSharesOverride === null ? '' : String(row.maxKoruSharesOverride),
    });
  };

  // 3e. 二期账户池：移除空闲账户（无密钥，走编号幂等 okx-account-remove）
  const onRemovePoolAccount = async (row: OkxKoruPoolAccountRow) => {
    if (busyRef.current) return;
    if (!row.canRemove) {
      setBanner({
        tone: 'warning',
        text: row.removeBlockedReason ?? `账户「${row.label}」当前存在活跃持仓、待核状态或未结清委托，禁止移除`,
      });
      return;
    }
    const expectedPoolRevision = stateRef.current?.pool?.summary.poolRevision;
    setBusySync(`pool-remove-${row.accountId}`);
    setBanner(null);
    try {
      const detail = row.kind === 'dedicated'
        ? '移除后该独立专户凭据也将从凭据池文件中删除。'
        : '移除仅解除本策略接入，不影响平台原交易/托管账户。';
      const ok = await confirm(
        `确认从 OKX 多账户池移除「${row.label}」（${row.uidMasked ?? row.accountId}）？${detail}`,
        { title: '移除 OKX 池账户', confirmLabel: '确认移除', tone: 'danger' },
      );
      if (!ok || !isAlive()) return;
      const res = await submitDomainTrade<OkxKoruPoolRemoveResult>(
        'exdiv-arb',
        'okx-account-remove',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/accounts/remove', {
          requestId,
          accountId: row.accountId,
          ...(expectedPoolRevision !== undefined ? { expectedPoolRevision } : {}),
        }),
        { accepts: r => Boolean(r?.removedAccountId && r?.pool) },
      );
      if (res.state === 'submitted') {
        const cur = stateRef.current;
        if (cur) {
          commit({
            ...cur,
            pool: res.value.pool,
            ...(res.value.accountView ? { account: res.value.accountView } : {}),
          });
        }
        await refresh();
        if (isAlive()) {
          setBanner({ tone: 'info', text: `已从账户池移除「${row.label}」` });
        }
      } else if (res.state === 'recovered') {
        await refresh();
        if (isAlive()) {
          setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实账户移除操作` });
        }
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '移除 OKX 池账户失败');
    } finally {
      setBusySync(null);
    }
  };

  // 通用配置提交（okx-config，延续 F-P1-5 分区合并防冲掉其他未保存草稿）
  const submitConfigUpdate = async (
    mergeMode: 'full' | 'fee' | 'source' | 'policy' | 'pool-defaults',
    expectedRevision: number,
    nextConfig: Omit<OkxKoruConfig, 'revision' | 'updatedAt'>,
    successText: string,
    seqs?: { fullSeq?: number; feeSeq?: number; poolDefaultsSeq?: number },
  ) => {
    const res = await submitDomainTrade<OkxKoruConfig>(
      'exdiv-arb',
      'okx-config',
      requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/config', {
        requestId,
        expectedRevision,
        config: nextConfig,
      }),
      { accepts: r => typeof r?.revision === 'number' },
    );
    if (res.state === 'submitted') {
      const cur = stateRef.current;
      if (cur) commit({ ...cur, config: res.value });
      if (isAlive()) {
        const prevDraft = configDraftRef.current;
        let nextDraft: OkxKoruConfigDraft;
        let nextDirty: boolean;
        if (mergeMode === 'fee') {
          if (!prevDraft) {
            nextDraft = okxKoruConfigToDraft(res.value);
            nextDirty = false;
          } else if (seqs?.feeSeq === undefined || feeDraftSeqRef.current === seqs.feeSeq) {
            nextDraft = {
              ...prevDraft,
              revision: res.value.revision,
              makerFeeBp: String(res.value.makerFeeBp),
              takerFeeBp: String(res.value.takerFeeBp),
            };
            nextDirty = isOkxKoruConfigDraftDirty(nextDraft, res.value);
          } else {
            nextDraft = { ...prevDraft, revision: res.value.revision };
            nextDirty = true;
          }
        } else if (mergeMode === 'pool-defaults') {
          if (!prevDraft) {
            nextDraft = okxKoruConfigToDraft(res.value);
            nextDirty = false;
          } else if (seqs?.poolDefaultsSeq === undefined || poolDefaultsDraftSeqRef.current === seqs.poolDefaultsSeq) {
            nextDraft = {
              ...prevDraft,
              revision: res.value.revision,
              defaultMaxEwySharesPerAccount: String(res.value.defaultMaxEwySharesPerAccount),
              defaultMaxKoruSharesPerAccount: String(res.value.defaultMaxKoruSharesPerAccount),
              rebalanceBlockAboveTierLine: res.value.rebalanceBlockAboveTierLine,
            };
            nextDirty = isOkxKoruConfigDraftDirty(nextDraft, res.value);
          } else {
            nextDraft = { ...prevDraft, revision: res.value.revision };
            nextDirty = true;
          }
        } else if (mergeMode === 'source') {
          if (!prevDraft || !configDirtyRef.current) {
            nextDraft = okxKoruConfigToDraft(res.value);
            nextDirty = false;
          } else {
            nextDraft = {
              ...prevDraft,
              revision: prevDraft.revision === expectedRevision ? res.value.revision : prevDraft.revision,
              accountSource: res.value.accountSource,
            };
            nextDirty = isOkxKoruConfigDraftDirty(nextDraft, res.value);
          }
        } else if (mergeMode === 'policy') {
          if (!prevDraft || !configDirtyRef.current) {
            nextDraft = okxKoruConfigToDraft(res.value);
            nextDirty = false;
          } else {
            nextDraft = {
              ...prevDraft,
              revision: prevDraft.revision === expectedRevision ? res.value.revision : prevDraft.revision,
              poolFaultPolicy: res.value.poolFaultPolicy,
            };
            nextDirty = isOkxKoruConfigDraftDirty(nextDraft, res.value);
          }
        } else if (seqs?.fullSeq === undefined || configDraftSeqRef.current === seqs.fullSeq) {
          nextDraft = okxKoruConfigToDraft(res.value);
          nextDirty = false;
        } else {
          nextDraft = prevDraft
            ? { ...prevDraft, revision: res.value.revision }
            : okxKoruConfigToDraft(res.value);
          nextDirty = true;
        }
        configDraftRef.current = nextDraft;
        configDirtyRef.current = nextDirty;
        setConfigDraft(nextDraft);
        setConfigDirty(nextDirty);
        setBanner({ tone: 'success', text: `${successText}（v${res.value.revision}）` });
      }
      void refresh();
    } else if (res.state === 'recovered') {
      if (isAlive()) {
        if (mergeMode === 'full' && (seqs?.fullSeq === undefined || configDraftSeqRef.current === seqs.fullSeq)) {
          configDirtyRef.current = false;
          setConfigDirty(false);
        }
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实配置更新，已同步最新状态` });
      }
      void refresh();
    }
  };

  // 4a. 切换 OKX 账户来源（dedicated / native / oil，一期回退路径）
  const onSwitchAccountSource = async (nextSource: OkxKoruAccountSource) => {
    if (busyRef.current || !state || state.config.accountSource === nextSource) return;
    const basePayload = { ...configToPayload(state.config), accountSource: nextSource };
    const errMsg = validateOkxKoruConfigDraft(basePayload);
    if (errMsg) {
      setBanner({ tone: 'warning', text: errMsg });
      return;
    }
    setBusySync(`source-${nextSource}`);
    setBanner(null);
    try {
      const ok = await confirm(
        `确认将 OKX 原生 1:3 下单账户来源切换为「${ACCOUNT_SOURCE_LABELS[nextSource]}」？切换后仅对新开任务生效，要求账户为全仓（cross）模式。`,
        { title: '切换 OKX 账户来源', confirmLabel: '确认切换', tone: 'danger' },
      );
      if (!ok || !isAlive()) return;
      await submitConfigUpdate(
        'source',
        state.config.revision,
        basePayload,
        `已切换账户来源为 ${ACCOUNT_SOURCE_LABELS[nextSource]}`,
      );
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '切换 OKX 账户来源失败');
    } finally {
      setBusySync(null);
    }
  };

  // 4a-pool. 切换账户池故障隔离策略（切至 isolate_faulty 须经 useDialogGuard 二次确认）
  const onSwitchPoolFaultPolicy = async (nextPolicy: OkxKoruPoolFaultPolicy) => {
    if (busyRef.current || !state) return;
    const currentPolicy = state.pool?.faultPolicy ?? state.config.poolFaultPolicy ?? 'pause_all';
    if (currentPolicy === nextPolicy) return;
    const basePayload = { ...configToPayload(state.config), poolFaultPolicy: nextPolicy };
    const errMsg = validateOkxKoruConfigDraft(basePayload);
    if (errMsg) {
      setBanner({ tone: 'warning', text: errMsg });
      return;
    }
    setBusySync(`policy-${nextPolicy}`);
    setBanner(null);
    try {
      if (nextPolicy === 'isolate_faulty') {
        const ok = await confirm(
          '确认将故障隔离策略切换为「隔离故障号，余号继续轮转（isolate_faulty）」？切换后某账户发生残腿、超时未决或保证金告警时，仅冻结该故障账户，其余健康账户将继续按单令牌轮转（本地台账写盘锁 ledgerBlocked 仍强制停止全池）。',
          { title: '切换为隔离故障号策略', confirmLabel: '确认切换为隔离故障号', tone: 'danger' },
        );
        if (!ok || !isAlive()) return;
      }
      await submitConfigUpdate(
        'policy',
        state.config.revision,
        basePayload,
        `已切换故障隔离策略为「${POOL_FAULT_POLICY_LABELS[nextPolicy]}」`,
      );
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '切换故障隔离策略失败');
    } finally {
      setBusySync(null);
    }
  };

  // 4a-defaults. 保存池级默认硬帽与 950 股跨档拦截开关（合并现有配置防冲掉其他未保存草稿）
  const onSavePoolDefaults = async () => {
    if (busyRef.current || !state || !configDraft) return;
    if (state.config.revision > configDraft.revision) {
      setBanner({
        tone: 'warning',
        text: `配置已在其他窗口更新为 v${state.config.revision}（当前草稿基于 v${configDraft.revision}），请先点击「载入最新配置」后再保存`,
      });
      return;
    }
    const validated = validateOkxPoolDefaultsDraft({
      poolFaultPolicy: state.pool?.faultPolicy ?? state.config.poolFaultPolicy ?? 'pause_all',
      defaultMaxEwySharesPerAccount: configDraft.defaultMaxEwySharesPerAccount,
      defaultMaxKoruSharesPerAccount: configDraft.defaultMaxKoruSharesPerAccount,
      rebalanceBlockAboveTierLine: configDraft.rebalanceBlockAboveTierLine,
    });
    if ('error' in validated) {
      setBanner({ tone: 'warning', text: validated.error });
      return;
    }
    const seqAtSave = poolDefaultsDraftSeqRef.current;
    const nextPayload = {
      ...configToPayload(state.config),
      defaultMaxEwySharesPerAccount: validated.payload.defaultMaxEwySharesPerAccount,
      defaultMaxKoruSharesPerAccount: validated.payload.defaultMaxKoruSharesPerAccount,
      rebalanceBlockAboveTierLine: validated.payload.rebalanceBlockAboveTierLine,
    };
    const warnTail = validated.warnings.length > 0 ? `（提醒：${validated.warnings.join('；')}）` : '';
    setBusySync('save-pool-defaults');
    setBanner(null);
    try {
      await submitConfigUpdate(
        'pool-defaults',
        configDraft.revision,
        nextPayload,
        `已保存池默认硬帽（EWY ${validated.payload.defaultMaxEwySharesPerAccount} 股 / KORU ${validated.payload.defaultMaxKoruSharesPerAccount} 股 · 950 股拦截${validated.payload.rebalanceBlockAboveTierLine ? '开启' : '关闭'}）${warnTail}`,
        { poolDefaultsSeq: seqAtSave },
      );
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '保存池默认硬帽失败');
    } finally {
      setBusySync(null);
    }
  };

  // 4b. 保存费率配置（Maker/Taker bp）
  const onSaveFeeConfig = async () => {
    if (busyRef.current || !state || !configDraft) return;
    if (state.config.revision > configDraft.revision) {
      setBanner({
        tone: 'warning',
        text: `配置已在其他窗口更新为 v${state.config.revision}（当前草稿基于 v${configDraft.revision}），请先点击「载入最新配置」后再保存`,
      });
      return;
    }
    const parsed = parseOkxKoruFeeDraft(configDraft.makerFeeBp, configDraft.takerFeeBp);
    if ('error' in parsed) {
      setBanner({ tone: 'warning', text: parsed.error });
      return;
    }
    const feeSeqAtSave = feeDraftSeqRef.current;
    const nextPayload = {
      ...configToPayload(state.config),
      makerFeeBp: parsed.makerFeeBp,
      takerFeeBp: parsed.takerFeeBp,
    };
    setBusySync('save-fee');
    setBanner(null);
    try {
      await submitConfigUpdate(
        'fee',
        configDraft.revision,
        nextPayload,
        `已保存费率试算参数（Maker ${parsed.makerFeeBp} bp / Taker ${parsed.takerFeeBp} bp）`,
        { feeSeq: feeSeqAtSave },
      );
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '保存费率参数失败');
    } finally {
      setBusySync(null);
    }
  };

  // 4c. 保存自动调仓与完整风控配置
  const onSaveRebalanceConfig = async () => {
    if (busyRef.current || !state || !configDraft) return;
    if (state.config.revision > configDraft.revision) {
      setBanner({
        tone: 'warning',
        text: `配置已在其他窗口更新为 v${state.config.revision}（当前草稿基于 v${configDraft.revision}），请先点击「载入最新配置」后再保存`,
      });
      return;
    }
    const parsed = parseOkxKoruConfigDraft(configDraft);
    if ('error' in parsed) {
      setBanner({ tone: 'warning', text: parsed.error });
      return;
    }
    const seqAtSave = configDraftSeqRef.current;
    setBusySync('save-config');
    setBanner(null);
    try {
      if (parsed.payload.autoRebalanceEnabled && !state.config.autoRebalanceEnabled) {
        const ok = await confirm(
          '启用后，每个美股交易日收盘前窗口内将按双腿新鲜指数价自动向 OKX 发送 EWY-USDT-SWAP 单腿调仓委托（跌市减多放行，涨市加多受名义/倍数/保证金/贴水/资金费护栏约束，且绝不静默跨越 950 股红线）。确认开启？',
          { title: '开启 OKX EWY 收盘自动调仓', confirmLabel: '确认开启', tone: 'danger' },
        );
        if (!ok || !isAlive()) return;
      }
      await submitConfigUpdate(
        'full',
        configDraft.revision,
        parsed.payload,
        '已保存 OKX 1:3 调仓与风控配置',
        { fullSeq: seqAtSave },
      );
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '保存调仓配置失败');
    } finally {
      setBusySync(null);
    }
  };

  // 5. 预演分批开仓
  const onPreviewOpen = async () => {
    if (busyRef.current) return;
    const checked = validateOkxKoruOpenInput(openForm);
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    const seq = ++openPreviewSeqRef.current;
    setBusySync('preview-open');
    setBanner(null);
    setOpenPreview(null);
    try {
      const preview = await api<OkxKoruOpenPreview>('/api/exdiv-arb/okx-koru/preview/open', {
        body: checked.payload,
        timeoutMs: 20_000,
      });
      if (seq !== openPreviewSeqRef.current || !isAlive()) return;
      openPreviewSyncRef.current = {
        previewId: preview.previewId,
        alignedState: null,
        alignedSig: null,
        lastSyncKey: null,
      };
      setOpenPreview({ ...preview, localExpiresAt: toLocalExpiresAt(preview.expiresAt) });
    } catch (err) {
      if (seq !== openPreviewSeqRef.current || !isAlive()) return;
      handleError(err, '预演 OKX 分批开仓失败');
    } finally {
      setBusySync(null);
    }
  };

  // 6. 确认提交分批开仓
  const onSubmitOpen = async () => {
    if (busyRef.current) return;
    const active = openPreview;
    if (!active) return;
    if (active.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '开仓预览已过期，请重新点击「预演开仓」' });
      return;
    }
    const seqAtStart = openPreviewSeqRef.current;
    setBusySync('submit-open');
    setBanner(null);
    try {
      const activeAllocCount = active.allocations?.filter(a => !a.skippedReason && Number(a.plannedEwyQty) > 0).length ?? 0;
      const scopeHint = activeAllocCount > 1
        ? `OKX 多账户池（${activeAllocCount} 个账户单令牌轮转）`
        : `OKX 全仓账户（${active.uidMasked}，${active.posMode}）`;
      const ok = await confirm(
        `即将在 ${scopeHint} 启动 ${active.plannedSlices} 批 3× EWY Maker 买 + 1× KORU IOC 卖开仓：总名义 $${active.totalNotionalUsd}（EWY 目标 ${active.ewyTotalQty} 股 @ ${active.ewyMakerBidPx}，KORU 估算 ${active.koruEstTotalQty} 张 @ ${active.koruEstIocLimitPx}）。确认提交？`,
        { title: '确认提交 OKX 原生 1:3 分批开仓', confirmLabel: '确认实盘开仓', tone: 'danger' },
      );
      if (!ok || !isAlive() || seqAtStart !== openPreviewSeqRef.current) return;
      if (active.localExpiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间开仓预览已过期，请重新预演' });
        return;
      }
      const res = await submitDomainTrade<{ job: OkxKoruJob; position: OkxKoruPosition }>(
        'exdiv-arb',
        'okx-open',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/open', {
          requestId,
          previewId: active.previewId,
        }, { timeoutMs: 60_000 }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      openPreviewSeqRef.current += 1;
      setOpenPreview(null);
      if (res.state === 'submitted') {
        const cur = stateRef.current;
        if (cur) {
          commit({
            ...cur,
            position: res.value.position,
            activeJob: res.value.job.status === 'running' || res.value.job.status === 'stopping' ? res.value.job : null,
          });
        }
      }
      await refresh();
      if (!isAlive()) return;
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : j.status === 'failed' ? 'error' : 'info',
          text: j.summary || `开仓任务 ${j.id} 状态：${JOB_STATUS_LABELS[j.status]}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实开仓受理，请核对下方持仓与审计明细` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) {
        openPreviewSeqRef.current += 1;
        if (isAlive()) setOpenPreview(null);
        void refresh();
      }
      handleError(err, '提交 OKX 分批开仓失败');
    } finally {
      setBusySync(null);
    }
  };

  // 7. 预演只减平仓（支持一键全平快捷入口、全池串行或单号定向）
  const onPreviewClose = async (forceFull = false) => {
    if (busyRef.current || !state) return;
    const pool = state.pool;
    const multiPool = Boolean(pool && pool.accounts.length > 1);
    const effectiveAccountId = multiPool && closeTargetAccountId ? closeTargetAccountId : undefined;
    const closeScope = resolveCloseScopeQty(pool, effectiveAccountId, state.position);
    const refEwyQty = closeScope.ewyQty;
    const refKoruQty = closeScope.koruQty;

    const effectiveInput: OkxKoruCloseInput = forceFull
      ? { ...closeForm, mode: 'full' }
      : closeForm;
    const checked = validateOkxKoruCloseInput(effectiveInput, refEwyQty, refKoruQty);
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    if (forceFull && closeForm.mode !== 'full') {
      setCloseForm(prev => ({ ...prev, mode: 'full' }));
    }
    const seq = ++closePreviewSeqRef.current;
    setBusySync('preview-close');
    setBanner(null);
    setClosePreview(null);
    try {
      const body = effectiveAccountId
        ? { ...checked.payload, accountId: effectiveAccountId }
        : checked.payload;
      const preview = await api<OkxKoruClosePreview>('/api/exdiv-arb/okx-koru/preview/close', {
        body,
        timeoutMs: 20_000,
      });
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
      closePreviewSyncRef.current = {
        previewId: preview.previewId,
        alignedState: null,
        alignedSig: null,
        lastSyncKey: null,
      };
      setClosePreview({ ...preview, localExpiresAt: toLocalExpiresAt(preview.expiresAt) });
    } catch (err) {
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '预演只减平仓失败');
    } finally {
      setBusySync(null);
    }
  };

  // 8. 确认提交只减平仓
  const onSubmitClose = async () => {
    if (busyRef.current) return;
    const active = closePreview;
    if (!active) return;
    if (active.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '平仓预览已过期，请重新点击「预演只减平仓」' });
      return;
    }
    const seqAtStart = closePreviewSeqRef.current;
    setBusySync('submit-close');
    setBanner(null);
    try {
      const scopeHint = active.scope === 'account' && active.targetAccountLabel
        ? `OKX 账户「${active.targetAccountLabel}」（${active.uidMasked}，reduceOnly）`
        : active.scope === 'pool' && (active.allocations?.length ?? 0) > 1
          ? `OKX 多账户池（全池串行，reduceOnly）`
          : `OKX 全仓账户（${active.uidMasked}，reduceOnly）`;
      const ok = await confirm(
        `即将在 ${scopeHint} 执行${active.fullClose ? '一键全平' : `按 ${(active.closeRatio * 100).toFixed(1)}% 分批平仓`}：预计 ${active.plannedSlices} 批，EWY 卖出 ${active.ewyCloseQty} 股 @ ${active.ewyMakerAskPx}，KORU 估算买入平空 ${active.koruEstCloseQty} 张 @ ${active.koruEstIocBuyPx}。确认提交？`,
        { title: '确认提交 OKX 只减平仓', confirmLabel: '确认只减平仓', tone: 'danger' },
      );
      if (!ok || !isAlive() || seqAtStart !== closePreviewSeqRef.current) return;
      if (active.localExpiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间平仓预览已过期，请重新预演' });
        return;
      }
      const res = await submitDomainTrade<{ job: OkxKoruJob; position: OkxKoruPosition }>(
        'exdiv-arb',
        'okx-close',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/close', {
          requestId,
          previewId: active.previewId,
        }, { timeoutMs: 60_000 }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      closePreviewSeqRef.current += 1;
      setClosePreview(null);
      if (res.state === 'submitted') {
        const cur = stateRef.current;
        if (cur) {
          commit({
            ...cur,
            position: res.value.position,
            activeJob: res.value.job.status === 'running' || res.value.job.status === 'stopping' ? res.value.job : null,
          });
        }
      }
      await refresh();
      if (!isAlive()) return;
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : 'info',
          text: j.summary || `平仓任务 ${j.id} 状态：${JOB_STATUS_LABELS[j.status]}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实平仓受理，请查看最新持仓与审计明细` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) {
        closePreviewSeqRef.current += 1;
        if (isAlive()) setClosePreview(null);
        void refresh();
      }
      handleError(err, '提交只减平仓失败');
    } finally {
      setBusySync(null);
    }
  };

  // 9. 停止续批（当前对冲完成即停；独立 stoppingRef/stopping 链路，严禁与 busyRef 互斥）
  const onStopJob = async (jobId: string) => {
    if (stoppingRef.current || !jobId) return;
    setStoppingSync(true);
    try {
      const sameActiveJob = (snap: OkxKoruStateView | null | undefined): boolean => {
        const job = snap?.activeJob;
        return isAlive()
          && Boolean(job && job.id === jobId && (job.status === 'running' || job.status === 'stopping') && !job.stopRequested);
      };
      const res = await submitDomainTrade<{ job: OkxKoruJob; position: OkxKoruPosition }>(
        'exdiv-arb',
        'okx-stop',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/stop', {
          requestId,
          jobId,
        }),
        {
          accepts: r => Boolean(r?.job?.id),
          stop: {
            target: jobId,
            visible: () => sameActiveJob(stateRef.current),
            current: async () => sameActiveJob(
              await api<OkxKoruStateView>('/api/exdiv-arb/okx-koru/state', { timeoutMs: 10_000 }),
            ),
            confirm: originalId => confirm(
              scopedStopQuestion(
                originalId,
                `任务 ${jobId} 仍在运行。确认再次发送「停止续批」指令？当前对冲结清后将停止后续批次，已有仓位不会自动平仓。`,
              ),
              { title: '确认再次发送停止续批', confirmLabel: '确认停止续批', tone: 'danger' },
            ),
          },
        },
      );
      if (res.state === 'cancelled') return;
      if (res.state === 'submitted') {
        const cur = stateRef.current;
        if (cur) {
          commit({
            ...cur,
            position: res.value.position,
            activeJob: res.value.job.status === 'running' || res.value.job.status === 'stopping' ? res.value.job : null,
          });
        }
      }
      await refresh();
      if (!isAlive()) return;
      setBanner({
        tone: 'info',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实停止续批请求`
          : `已发送停止续批指令（任务 ${jobId}），当前对冲结清后将停止后续批次`,
      });
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '停止续批失败');
    } finally {
      setStoppingSync(false);
    }
  };

  // 10. 预演 EWY 单腿收盘调仓（支持全池串行或单号定向）
  const onPreviewRebalance = async () => {
    if (busyRef.current) return;
    const pool = stateRef.current?.pool;
    const effectiveAccountId = pool && pool.accounts.length > 1 && rebalanceTargetAccountId
      ? rebalanceTargetAccountId
      : undefined;
    const seq = ++rebalancePreviewSeqRef.current;
    setBusySync('preview-rebalance');
    setBanner(null);
    setRebalancePreview(null);
    setRebalanceConfirmCrossTier(false);
    try {
      const preview = await api<OkxKoruRebalancePreview>('/api/exdiv-arb/okx-koru/preview/rebalance', {
        body: effectiveAccountId ? { accountId: effectiveAccountId } : {},
        timeoutMs: 25_000,
      });
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      rebalancePreviewSyncRef.current = {
        previewId: preview.previewId,
        alignedState: null,
        alignedSig: null,
        lastSyncKey: null,
      };
      setRebalancePreview({ ...preview, localExpiresAt: toLocalExpiresAt(preview.expiresAt) });
    } catch (err) {
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '预演 EWY 单腿调仓失败');
    } finally {
      setBusySync(null);
    }
  };

  // 11. 确认执行 EWY 单腿收盘调仓（支持 950 股跨档显式确认）
  const onSubmitRebalance = async () => {
    if (busyRef.current) return;
    const active = rebalancePreview;
    if (!active) return;
    if (active.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '调仓预览已过期，请重新点击「预演调仓」' });
      return;
    }
    const deltaNum = Number(active.deltaEwyQty);
    if (active.tierCrossBlocked && (!Number.isFinite(deltaNum) || deltaNum <= 0)) {
      setBanner({ tone: 'warning', text: '当前调仓因触碰 950 股 40× 硬顶拦截且无可执行的截断股数，已禁止提交' });
      return;
    }
    if (active.tierCrossRequiresConfirm && !rebalanceConfirmCrossTier) {
      setBanner({ tone: 'warning', text: '本次补多将跨越 950 股（40× 红线）跌入 20× 档，请先在预演区勾选确认后再提交' });
      return;
    }
    const seqAtStart = rebalancePreviewSeqRef.current;
    const confirmCrossTierSnapshot = rebalanceConfirmCrossTier;
    setBusySync('submit-rebalance');
    setBanner(null);
    try {
      const dirLabel = active.direction === 'add_long_ewy' ? '买入加多' : '卖出减多';
      const scopeHint = active.scope === 'account' && active.targetAccountLabel
        ? `（目标账户：${active.targetAccountLabel}）`
        : active.scope === 'pool'
          ? '（全池串行：先减多后加多防 SMP）'
          : '';
      const crossTierNote = active.tierCrossRequiresConfirm
        ? ' 注意：已显式确认跨越 950 股 40× 红线跌入 20× 杠杆档。'
        : '';
      const ok = await confirm(
        `即将在 OKX 执行 EWY-USDT-SWAP 单腿收盘调仓${scopeHint}（${active.nyDate}）：${dirLabel} ${active.deltaEwyQty} 股（约 $${Math.abs(active.deltaEwyUsd).toFixed(2)}，预计 ${active.plannedSlices} 批，限价 ${active.limitPx}）。KORU 空仓保持不变。${crossTierNote}确认执行？`,
        { title: '确认执行 EWY 单腿调仓', confirmLabel: '确认执行调仓', tone: 'danger' },
      );
      if (!ok || !isAlive() || seqAtStart !== rebalancePreviewSeqRef.current) return;
      if (active.localExpiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间调仓预览已过期，请重新预演' });
        return;
      }
      const res = await submitDomainTrade<{ job: OkxKoruJob; position: OkxKoruPosition }>(
        'exdiv-arb',
        'okx-rebalance',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/rebalance', {
          requestId,
          previewId: active.previewId,
          ...(active.tierCrossRequiresConfirm ? { confirmCrossTier950: confirmCrossTierSnapshot } : {}),
        }, { timeoutMs: 60_000 }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
      setRebalanceConfirmCrossTier(false);
      if (res.state === 'submitted') {
        const cur = stateRef.current;
        if (cur) commit({ ...cur, position: res.value.position });
      }
      await refresh();
      if (!isAlive()) return;
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : 'error',
          text: j.summary || `EWY 调仓任务 ${j.id} 状态：${JOB_STATUS_LABELS[j.status]}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实 EWY 调仓受理` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) {
        rebalancePreviewSeqRef.current += 1;
        if (isAlive()) {
          setRebalancePreview(null);
          setRebalanceConfirmCrossTier(false);
        }
        void refresh();
      }
      handleError(err, '执行 EWY 单腿调仓失败');
    } finally {
      setBusySync(null);
    }
  };

  // 解析当前修复台目标账户（多账户池下传 accountId，单账户模式省略兼容一期）
  const resolveRepairAccountId = (): string | undefined => {
    const pool = stateRef.current?.pool;
    if (!pool || pool.accounts.length <= 1) return undefined;
    return repairTargetAccountId || pool.accounts.find(isAttentionAccount)?.accountId || pool.accounts[0]?.accountId;
  };

  // 12. 原号核单（reconcile）
  const onReconcile = async () => {
    if (busyRef.current) return;
    const effectiveAccountId = resolveRepairAccountId();
    setBusySync('reconcile');
    setBanner(null);
    try {
      const res = await submitDomainTrade<OkxKoruReconcileResult>(
        'exdiv-arb',
        'okx-reconcile',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/reconcile', {
          requestId,
          ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
        }, { timeoutMs: 30_000 }),
        { accepts: r => Boolean(r?.job?.id && r?.position) },
      );
      if (res.state === 'submitted') {
        setReconcileResult(res.value);
        const cur = stateRef.current;
        if (cur) commit({ ...cur, position: res.value.position });
      }
      await refresh();
      if (!isAlive()) return;
      if (res.state === 'submitted') {
        setBanner({
          tone: res.value.resolved ? 'success' : 'warning',
          text: res.value.message || '已完成原号核单与远端持仓/挂单核查',
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实原号核单结果` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '原号核单失败');
    } finally {
      setBusySync(null);
    }
  };

  // 13. 预演残腿修复（hedge_fill / reduce_residual）
  const onPreviewRepair = async (mode: OkxKoruRepairMode) => {
    if (busyRef.current) return;
    const effectiveAccountId = resolveRepairAccountId();
    const seq = ++repairPreviewSeqRef.current;
    setBusySync(`preview-repair-${mode}`);
    setBanner(null);
    setRepairPreview(null);
    try {
      const slippageBp = stateRef.current?.config.slippageBp;
      const preview = await api<OkxKoruRepairPreview>('/api/exdiv-arb/okx-koru/preview/repair', {
        body: {
          mode,
          ...(slippageBp !== undefined ? { slippageBp } : {}),
          ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
        },
        timeoutMs: 25_000,
      });
      if (seq !== repairPreviewSeqRef.current || !isAlive()) return;
      repairPreviewSyncRef.current = {
        previewId: preview.previewId,
        alignedState: null,
        alignedSig: null,
        lastSyncKey: null,
      };
      setRepairPreview({ ...preview, localExpiresAt: toLocalExpiresAt(preview.expiresAt) });
    } catch (err) {
      if (seq !== repairPreviewSeqRef.current || !isAlive()) return;
      handleError(err, mode === 'hedge_fill' ? '预演限价补齐失败' : '预演只减清理失败');
    } finally {
      setBusySync(null);
    }
  };

  // 14. 确认执行残腿修复
  const onSubmitRepair = async () => {
    if (busyRef.current) return;
    const active = repairPreview;
    if (!active) return;
    if (active.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '修复预览已过期，请重新生成修复预览' });
      return;
    }
    const seqAtStart = repairPreviewSeqRef.current;
    setBusySync('submit-repair');
    setBanner(null);
    try {
      const modeLabel = active.mode === 'hedge_fill' ? '限价补齐（hedge_fill）' : '只减清理（reduce_residual）';
      const targetHint = active.accountLabel || active.uidMasked
        ? `【账户 ${active.accountLabel ?? active.accountId ?? '—'}${active.uidMasked ? ` · ${active.uidMasked}` : ''}】`
        : '';
      const ok = await confirm(
        `即将执行残腿修复${targetHint}「${modeLabel}」：${active.instId} ${active.side === 'buy' ? '买入' : '卖出'} ${active.qty} @ 限价 ${active.limitPx}${active.reduceOnly ? '（reduceOnly）' : ''}。${active.residualDescription}。确认提交？`,
        { title: '确认执行残腿修复', confirmLabel: '确认提交修复单', tone: 'danger' },
      );
      if (!ok || !isAlive() || seqAtStart !== repairPreviewSeqRef.current) return;
      if (active.localExpiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间修复预览已过期，请重新预演' });
        return;
      }
      const res = await submitDomainTrade<{ job: OkxKoruJob; position: OkxKoruPosition }>(
        'exdiv-arb',
        'okx-repair',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/repair', {
          requestId,
          previewId: active.previewId,
        }, { timeoutMs: 45_000 }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      repairPreviewSeqRef.current += 1;
      setRepairPreview(null);
      if (res.state === 'submitted') {
        const cur = stateRef.current;
        if (cur) commit({ ...cur, position: res.value.position });
      }
      await refresh();
      if (!isAlive()) return;
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : 'warning',
          text: j.summary || `残腿修复任务 ${j.id} 状态：${JOB_STATUS_LABELS[j.status]}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实残腿修复受理` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) {
        repairPreviewSeqRef.current += 1;
        if (isAlive()) setRepairPreview(null);
        void refresh();
      }
      handleError(err, '执行残腿修复失败');
    } finally {
      setBusySync(null);
    }
  };

  // 15. L233 人工交接（flat_confirm / sync_remote）
  const onHandoff = async (mode: 'flat_confirm' | 'sync_remote') => {
    if (busyRef.current) return;
    if (!handoffConfirmed) {
      setBanner({ tone: 'warning', text: '请先勾选下方确认项，确认已在 OKX 核清 EWY/KORU 无活动挂单与条件单' });
      return;
    }
    const effectiveAccountId = resolveRepairAccountId();
    const targetRow = effectiveAccountId
      ? stateRef.current?.pool?.accounts.find(a => a.accountId === effectiveAccountId)
      : undefined;
    setBusySync(`handoff-${mode}`);
    setBanner(null);
    try {
      const targetHint = targetRow
        ? `【账户 ${targetRow.label}${targetRow.uidMasked ? ` · ${targetRow.uidMasked}` : ''}】`
        : '';
      const modeText = mode === 'flat_confirm'
        ? '空仓交接（flat_confirm：要求 OKX 双腿均已全平归零且 0 挂单 0 条件单）'
        : '实仓同步交接（sync_remote：将本地台账对齐为 OKX 当前实际持仓且 0 挂单 0 条件单）';
      const ok = await confirm(
        `即将执行 L233 人工交接${targetHint}：${modeText}。服务端将执行间隔 ≥3 秒的两次独立远端核验，期间发现任何活动挂单、条件单或持仓不符将直接拒绝（409）。确认提交？`,
        { title: '确认执行人工交接（L233）', confirmLabel: '确认提交交接', tone: 'danger' },
      );
      if (!ok || !isAlive()) return;
      const note = handoffNote.trim();
      const res = await submitDomainTrade<OkxKoruHandoffResult>(
        'exdiv-arb',
        'okx-handoff',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/handoff', {
          requestId,
          mode,
          ...(note ? { note } : {}),
          ...(effectiveAccountId ? { accountId: effectiveAccountId } : {}),
        }, { timeoutMs: 30_000 }),
        { accepts: r => Boolean(r?.job?.id && r?.position) },
      );
      if (res.state === 'submitted') {
        const cur = stateRef.current;
        if (cur) commit({ ...cur, position: res.value.position });
        setHandoffConfirmed(false);
        setHandoffNote('');
      }
      await refresh();
      if (!isAlive()) return;
      if (res.state === 'submitted') {
        setBanner({ tone: 'success', text: res.value.message || '人工交接已完成并解除待核状态' });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实人工交接结果` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '人工交接失败');
    } finally {
      setBusySync(null);
    }
  };

  return {
    state,
    status,
    error,
    receivedAt,
    refresh,
    pollBlocked,
    banner,
    busyKey,
    busy: busyKey !== null,
    stopping,
    // Panel refs & quick jumps
    closePanelRef,
    repairPanelRef,
    selectAccountForClose,
    selectAccountForRepair,
    // Account & credentials (memory-only, 4-point auto-clear)
    addAccountLabel,
    setAddAccountLabel,
    addMaxEwyOverride,
    setAddMaxEwyOverride,
    addMaxKoruOverride,
    setAddMaxKoruOverride,
    apiKey,
    setApiKey,
    apiSecret,
    setApiSecret,
    passphrase,
    setPassphrase,
    rotateApiKey,
    setRotateApiKey,
    rotateApiSecret,
    setRotateApiSecret,
    rotatePassphrase,
    setRotatePassphrase,
    clearAddSecrets,
    clearRotateSecrets,
    clearSecrets,
    onSaveDedicatedAccount,
    onResetDedicatedAccount,
    onSwitchAccountSource,
    // Multi-account pool CRUD & policy
    onAddPoolAccount,
    onRotatePoolCredentials,
    onUpdatePoolAccount,
    onTogglePoolAccountEnabled,
    onRemovePoolAccount,
    onSwitchPoolFaultPolicy,
    onSavePoolDefaults,
    // Market & config
    onRefreshMarket,
    configDraft,
    configDirty,
    updateConfigDraft,
    reloadLatestConfig,
    showRebalanceConfig,
    setShowRebalanceConfig,
    onSaveFeeConfig,
    onSaveRebalanceConfig,
    // Open
    openForm,
    updateOpenForm,
    openPreview,
    cancelOpenPreview: () => {
      openPreviewSeqRef.current += 1;
      setOpenPreview(null);
    },
    onPreviewOpen,
    onSubmitOpen,
    // Close
    closeTargetAccountId,
    setCloseTargetAccountId,
    closeForm,
    updateCloseForm,
    closePreview,
    cancelClosePreview: () => {
      closePreviewSeqRef.current += 1;
      setClosePreview(null);
    },
    onPreviewClose,
    onSubmitClose,
    onStopJob,
    // Rebalance
    rebalanceTargetAccountId,
    setRebalanceTargetAccountId,
    rebalancePreview,
    rebalanceConfirmCrossTier,
    setRebalanceConfirmCrossTier,
    cancelRebalancePreview: () => {
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
      setRebalanceConfirmCrossTier(false);
    },
    onPreviewRebalance,
    onSubmitRebalance,
    // Repair & Handoff
    repairTargetAccountId,
    setRepairTargetAccountId,
    reconcileResult,
    onReconcile,
    repairPreview,
    cancelRepairPreview: () => {
      repairPreviewSeqRef.current += 1;
      setRepairPreview(null);
    },
    onPreviewRepair,
    onSubmitRepair,
    handoffNote,
    setHandoffNote,
    handoffConfirmed,
    setHandoffConfirmed,
    onHandoff,
    // Audit filter
    auditFilterAccountId,
    setAuditFilterAccountId,
  };
}

export type OkxKoruVm = ReturnType<typeof useOkxKoru>;
