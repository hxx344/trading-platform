// OKX 原生 3× EWY Maker + 1× KORU Taker 除息套利前端状态与操作 Hook。
// 仅在 #/exdiv-arb/okx-koru 页签激活挂载时轮询 /api/exdiv-arb/okx-koru/state（4000ms），
// 卸载即停止轮询并清零明文专户凭据；全部写操作遵循 L089 触发缓存失效与状态刷新。
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  OkxKoruAccountSource,
  OkxKoruAccountView,
  OkxKoruClosePreview,
  OkxKoruConfig,
  OkxKoruHandoffResult,
  OkxKoruJob,
  OkxKoruOpenPreview,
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
  validateOkxDedicatedAccountInput,
  validateOkxKoruCloseInput,
  validateOkxKoruConfigDraft,
  validateOkxKoruOpenInput,
  type OkxKoruCloseInput,
  type OkxKoruConfigDraft,
  type OkxKoruOpenInput,
} from './okx-koru-form.ts';
import type { ExDivBanner } from './shared.tsx';

const OKX_KORU_POLL_MS = 4_000;

export type LocalOkxOpenPreview = OkxKoruOpenPreview & { localExpiresAt: number };
export type LocalOkxClosePreview = OkxKoruClosePreview & { localExpiresAt: number };
export type LocalOkxRebalancePreview = OkxKoruRebalancePreview & { localExpiresAt: number };
export type LocalOkxRepairPreview = OkxKoruRepairPreview & { localExpiresAt: number };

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

  const [banner, setBanner] = useState<ExDivBanner | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = useRef(false);
  const setBusySync = useCallback((next: string | null) => {
    busyRef.current = next !== null;
    if (isAlive()) setBusyKey(next);
  }, [isAlive]);

  // 独立停止链路状态（严禁与 busyRef/busyKey 互斥，确保任务执行中仍可立即急停）
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  const setStoppingSync = useCallback((next: boolean) => {
    stoppingRef.current = next;
    if (isAlive()) setStopping(next);
  }, [isAlive]);

  // 专户凭据仅存组件局部 state，严禁落入 storage/URL/控制台；保存成功或卸载时立即清零
  const [apiKey, setApiKey] = useState('');
  const [apiSecret, setApiSecret] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const clearSecrets = useCallback(() => {
    setApiKey('');
    setApiSecret('');
    setPassphrase('');
  }, []);
  useEffect(() => () => {
    setApiKey('');
    setApiSecret('');
    setPassphrase('');
  }, []);

  // 配置草稿（费率 + 收盘调仓护栏）
  const [configDraft, setConfigDraft] = useState<OkxKoruConfigDraft | null>(null);
  const configDraftRef = useRef<OkxKoruConfigDraft | null>(null);
  configDraftRef.current = configDraft;
  const [configDirty, setConfigDirty] = useState(false);
  const configDirtyRef = useRef(false);
  configDirtyRef.current = configDirty;
  const configDraftSeqRef = useRef(0);
  const feeDraftSeqRef = useRef(0);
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
      configDraftRef.current = next;
      return next;
    });
  }, []);

  const reloadLatestConfig = useCallback(() => {
    const cfg = stateRef.current?.config;
    if (!cfg) return;
    configDraftSeqRef.current += 1;
    feeDraftSeqRef.current += 1;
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

  const updateOpenForm = useCallback((updater: (prev: OkxKoruOpenInput) => OkxKoruOpenInput) => {
    openPreviewSeqRef.current += 1;
    setOpenPreview(null);
    setOpenForm(updater);
  }, []);

  // 只减平仓表单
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

  const updateCloseForm = useCallback((updater: (prev: OkxKoruCloseInput) => OkxKoruCloseInput) => {
    closePreviewSeqRef.current += 1;
    setClosePreview(null);
    setCloseForm(updater);
  }, []);

  // 收盘调仓预览
  const [rebalancePreview, setRebalancePreview] = useState<LocalOkxRebalancePreview | null>(null);
  const rebalancePreviewSeqRef = useRef(0);

  // 残腿与未决修复控制台状态
  const [reconcileResult, setReconcileResult] = useState<OkxKoruReconcileResult | null>(null);
  const [repairPreview, setRepairPreview] = useState<LocalOkxRepairPreview | null>(null);
  const repairPreviewSeqRef = useRef(0);
  const [handoffNote, setHandoffNote] = useState('');
  const [handoffConfirmed, setHandoffConfirmed] = useState(false);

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

  // 服务端配置/持仓/来源修订变更时立即作废对应预览
  useEffect(() => {
    if (!state) return;
    if (
      openPreview
      && (state.config.revision !== openPreview.configRevision
        || state.position.revision !== openPreview.positionRevision
        || state.account.activeSource !== openPreview.accountSource)
    ) {
      openPreviewSeqRef.current += 1;
      setOpenPreview(null);
    }
    if (
      closePreview
      && (state.config.revision !== closePreview.configRevision
        || state.position.revision !== closePreview.positionRevision
        || state.position.status !== 'open')
    ) {
      closePreviewSeqRef.current += 1;
      setClosePreview(null);
    }
    if (
      rebalancePreview
      && (state.config.revision !== rebalancePreview.configRevision
        || state.position.revision !== rebalancePreview.positionRevision
        || state.position.status !== 'open')
    ) {
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
    }
    if (repairPreview && state.position.revision !== repairPreview.positionRevision) {
      repairPreviewSeqRef.current += 1;
      setRepairPreview(null);
    }
  }, [state, openPreview, closePreview, rebalancePreview, repairPreview]);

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
      setBanner({ tone: 'success', text: '已刷新 OKX 双腿盘口、新鲜指数与资金费快照' });
    } catch (err) {
      handleError(err, '刷新 OKX 双腿行情失败');
    } finally {
      setBusySync(null);
    }
  };

  // 2. 保存专用 OKX 账户凭据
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
      clearSecrets();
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

  // 3. 重置专用 OKX 账户凭据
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
      clearSecrets();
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

  // 通用配置提交（okx-config）
  const submitConfigUpdate = async (
    mergeMode: 'full' | 'fee' | 'source',
    expectedRevision: number,
    nextConfig: Omit<OkxKoruConfig, 'revision' | 'updatedAt'>,
    successText: string,
    seqs?: { fullSeq?: number; feeSeq?: number },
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

  // 4a. 切换 OKX 账户来源（dedicated / native / oil）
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
          '启用后，每个美股交易日收盘前窗口内将按双腿新鲜指数价自动向 OKX 发送 EWY-USDT-SWAP 单腿调仓委托（跌市减多放行，涨市加多受名义/倍数/保证金/贴水/资金费护栏约束）。确认开启？',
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
      const ok = await confirm(
        `即将在 OKX 全仓账户（${active.uidMasked}，${active.posMode}）启动 ${active.plannedSlices} 批 3× EWY Maker 买 + 1× KORU IOC 卖开仓：总名义 $${active.totalNotionalUsd}（EWY 目标 ${active.ewyTotalQty} 股 @ ${active.ewyMakerBidPx}，KORU 估算 ${active.koruEstTotalQty} 张 @ ${active.koruEstIocLimitPx}）。确认提交？`,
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
        if (cur) commit({ ...cur, position: res.value.position, activeJob: res.value.job.status === 'running' || res.value.job.status === 'stopping' ? res.value.job : null });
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

  // 7. 预演只减平仓（支持一键全平快捷入口或表单按比例/股数）
  const onPreviewClose = async (forceFull = false) => {
    if (busyRef.current || !state) return;
    const effectiveInput: OkxKoruCloseInput = forceFull
      ? { ...closeForm, mode: 'full' }
      : closeForm;
    const checked = validateOkxKoruCloseInput(
      effectiveInput,
      state.position.ewyQty,
      state.position.koruQty,
    );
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
      const preview = await api<OkxKoruClosePreview>('/api/exdiv-arb/okx-koru/preview/close', {
        body: checked.payload,
        timeoutMs: 20_000,
      });
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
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
      const ok = await confirm(
        `即将在 OKX 全仓账户（${active.uidMasked}，reduceOnly）执行${active.fullClose ? '一键全平' : `按 ${(active.closeRatio * 100).toFixed(1)}% 分批平仓`}：预计 ${active.plannedSlices} 批，EWY 卖出 ${active.ewyCloseQty} 股 @ ${active.ewyMakerAskPx}，KORU 估算买入平空 ${active.koruEstCloseQty} 张 @ ${active.koruEstIocBuyPx}。确认提交？`,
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
        if (cur) commit({ ...cur, position: res.value.position, activeJob: res.value.job.status === 'running' || res.value.job.status === 'stopping' ? res.value.job : null });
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

  // 10. 预演 EWY 单腿收盘调仓
  const onPreviewRebalance = async () => {
    if (busyRef.current) return;
    const seq = ++rebalancePreviewSeqRef.current;
    setBusySync('preview-rebalance');
    setBanner(null);
    setRebalancePreview(null);
    try {
      const preview = await api<OkxKoruRebalancePreview>('/api/exdiv-arb/okx-koru/preview/rebalance', {
        body: {},
        timeoutMs: 25_000,
      });
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      setRebalancePreview({ ...preview, localExpiresAt: toLocalExpiresAt(preview.expiresAt) });
    } catch (err) {
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '预演 EWY 单腿调仓失败');
    } finally {
      setBusySync(null);
    }
  };

  // 11. 确认执行 EWY 单腿收盘调仓
  const onSubmitRebalance = async () => {
    if (busyRef.current) return;
    const active = rebalancePreview;
    if (!active) return;
    if (active.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '调仓预览已过期，请重新点击「预演调仓」' });
      return;
    }
    const seqAtStart = rebalancePreviewSeqRef.current;
    setBusySync('submit-rebalance');
    setBanner(null);
    try {
      const dirLabel = active.direction === 'add_long_ewy' ? '买入加多' : '卖出减多';
      const ok = await confirm(
        `即将在 OKX 执行 EWY-USDT-SWAP 单腿收盘调仓（${active.nyDate}）：${dirLabel} ${active.deltaEwyQty} 股（约 $${Math.abs(active.deltaEwyUsd).toFixed(2)}，预计 ${active.plannedSlices} 批，限价 ${active.limitPx}）。KORU 空仓保持不变。确认执行？`,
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
        }, { timeoutMs: 60_000 }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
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
        if (isAlive()) setRebalancePreview(null);
        void refresh();
      }
      handleError(err, '执行 EWY 单腿调仓失败');
    } finally {
      setBusySync(null);
    }
  };

  // 12. 原号核单（reconcile）
  const onReconcile = async () => {
    if (busyRef.current) return;
    setBusySync('reconcile');
    setBanner(null);
    try {
      const res = await submitDomainTrade<OkxKoruReconcileResult>(
        'exdiv-arb',
        'okx-reconcile',
        requestId => writeTradeRequest('/api/exdiv-arb/okx-koru/reconcile', { requestId }, { timeoutMs: 30_000 }),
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
    const seq = ++repairPreviewSeqRef.current;
    setBusySync(`preview-repair-${mode}`);
    setBanner(null);
    setRepairPreview(null);
    try {
      const slippageBp = stateRef.current?.config.slippageBp;
      const preview = await api<OkxKoruRepairPreview>('/api/exdiv-arb/okx-koru/preview/repair', {
        body: { mode, ...(slippageBp !== undefined ? { slippageBp } : {}) },
        timeoutMs: 25_000,
      });
      if (seq !== repairPreviewSeqRef.current || !isAlive()) return;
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
      const ok = await confirm(
        `即将执行残腿修复「${modeLabel}」：${active.instId} ${active.side === 'buy' ? '买入' : '卖出'} ${active.qty} @ 限价 ${active.limitPx}${active.reduceOnly ? '（reduceOnly）' : ''}。${active.residualDescription}。确认提交？`,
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
    setBusySync(`handoff-${mode}`);
    setBanner(null);
    try {
      const modeText = mode === 'flat_confirm'
        ? '空仓交接（flat_confirm：要求 OKX 双腿均已全平归零且 0 挂单 0 条件单）'
        : '实仓同步交接（sync_remote：将本地台账对齐为 OKX 当前实际持仓且 0 挂单 0 条件单）';
      const ok = await confirm(
        `即将执行 L233 人工交接：${modeText}。服务端将执行间隔 ≥3 秒的两次独立远端核验，期间发现任何活动挂单、条件单或持仓不符将直接拒绝（409）。确认提交？`,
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
    // Account & credentials
    apiKey,
    setApiKey,
    apiSecret,
    setApiSecret,
    passphrase,
    setPassphrase,
    onSaveDedicatedAccount,
    onResetDedicatedAccount,
    onSwitchAccountSource,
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
    rebalancePreview,
    cancelRebalancePreview: () => {
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
    },
    onPreviewRebalance,
    onSubmitRebalance,
    // Repair & Handoff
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
  };
}
