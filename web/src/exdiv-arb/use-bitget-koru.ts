// Bitget 50× 跨所四腿 + 海力士保证金护盾前端状态与操作 Hook。
// 仅在 #/exdiv-arb/bitget-koru 页签挂载时轮询 GET /api/exdiv-arb/bitget-koru/state（4000ms）。
// 全部明文密钥仅保存在组件内存，提交成功、取消/清零、卸载及 pagehide 时立即清空，绝不写入 storage/URL。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { submitDomainTrade } from '../domain-trade-requests.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { RequestIds } from '../shared/request-ids.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';
import { useLiveResource } from '../use-live-resource.ts';
import {
  ACTION_LABELS,
  configToDraft,
  DEFAULT_HYNIX_RATIO,
  DEFAULT_LAG_DROP_PCT,
  DEFAULT_MIN_BITGET_LAG_BUFFER_PCT,
  DEFAULT_SWEET_SPOT_CAPS,
  dividendTermsGateStatus,
  estimateCapitalPlan,
  finiteNum,
  formatBitgetKoruErrorHint,
  isConfigDraftDirty,
  isDividendTermsContentChanged,
  JOB_STATUS_LABELS,
  parseConfigDraft,
  validateBinanceAccountInput,
  validateBitgetAccountInput,
  validateCloseInput,
  validateHandoffInput,
  validateOkxAddInput,
  validateOkxUpdateInput,
  validateOpenInput,
  validateRepairInput,
  type BitgetKoruCapitalPlan,
  type BitgetKoruConfig,
  type BitgetKoruConfigDraft,
  type BitgetKoruJob,
  type BitgetKoruPreview,
  type BitgetKoruStateView,
  type CloseActionInput,
  type CounterVenue,
  type DividendTermsDraft,
  type HandoffMode,
  type HynixSplitMode,
  type OpenActionInput,
  type PoolFaultPolicy,
  type RepairMode,
} from './bitget-koru-form.ts';
import type { ExDivBanner } from './shared.tsx';

const POLL_MS = 4_000;
const BASE = '/api/exdiv-arb/bitget-koru';

export type LocalBitgetPreview = BitgetKoruPreview & { localExpiresAt: number };

export function useBitgetKoru(onExpired: () => void, enabled = true) {
  const { confirm, isAlive } = useDialogGuard();
  const resource = useLiveResource<BitgetKoruStateView>(`${BASE}/state`, {
    intervalMs: POLL_MS,
    timeoutMs: 10_000,
    enabled,
    onExpired,
  });
  const { data: state, status, error, refresh, commit, receivedAt } = resource;
  const stateRef = useRef<BitgetKoruStateView | null>(null);
  stateRef.current = state;
  const receivedAtRef = useRef<number | null>(null);
  receivedAtRef.current = receivedAt;

  const degradedError = error instanceof ApiError && error.code === 'exdiv_bitget_koru_degraded'
    ? error.message
    : state?.degradedReason ?? null;
  const pollBlocked = status === 'error' || status === 'offline' || Boolean(error);

  const [banner, setBanner] = useState<ExDivBanner | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = useRef(false);
  const setBusySync = useCallback((next: string | null) => {
    busyRef.current = next !== null;
    if (isAlive()) setBusyKey(next);
  }, [isAlive]);

  // 独立停止链路，严禁与 busyRef 互斥，保证任务执行期间可随时急停
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  const setStoppingSync = useCallback((next: boolean) => {
    stoppingRef.current = next;
    if (isAlive()) setStopping(next);
  }, [isAlive]);

  // 内存态 RequestIds：仅用于 4 条凭据路由重试幂等（严禁进 sessionStorage）
  const credIdsRef = useRef(new RequestIds());

  // 全部明文密钥状态（仅组件内存）
  const [bitgetLabel, setBitgetLabel] = useState('Bitget 主号');
  const [bitgetApiKey, setBitgetApiKey] = useState('');
  const [bitgetApiSecret, setBitgetApiSecret] = useState('');
  const [bitgetPassphrase, setBitgetPassphrase] = useState('');

  const [binanceLabel, setBinanceLabel] = useState('Binance 对手号');
  const [binanceAccountMode, setBinanceAccountMode] = useState<'standard' | 'portfolio-margin'>('standard');
  const [binanceApiKey, setBinanceApiKey] = useState('');
  const [binanceApiSecret, setBinanceApiSecret] = useState('');

  const [okxAddKind, setOkxAddKind] = useState<'dedicated' | 'native' | 'oil'>('dedicated');
  const [okxAddLabel, setOkxAddLabel] = useState('');
  const [okxAddApiKey, setOkxAddApiKey] = useState('');
  const [okxAddApiSecret, setOkxAddApiSecret] = useState('');
  const [okxAddPassphrase, setOkxAddPassphrase] = useState('');
  const [okxAddMaxKoruShares, setOkxAddMaxKoruShares] = useState('');
  const [okxAddMaxHynixUsd, setOkxAddMaxHynixUsd] = useState('');

  const [okxRotateApiKey, setOkxRotateApiKey] = useState('');
  const [okxRotateApiSecret, setOkxRotateApiSecret] = useState('');
  const [okxRotatePassphrase, setOkxRotatePassphrase] = useState('');

  const clearBitgetSecrets = useCallback(() => {
    setBitgetApiKey('');
    setBitgetApiSecret('');
    setBitgetPassphrase('');
  }, []);

  const clearBinanceSecrets = useCallback(() => {
    setBinanceApiKey('');
    setBinanceApiSecret('');
  }, []);

  const clearOkxAddSecrets = useCallback(() => {
    setOkxAddApiKey('');
    setOkxAddApiSecret('');
    setOkxAddPassphrase('');
  }, []);

  const clearOkxRotateSecrets = useCallback(() => {
    setOkxRotateApiKey('');
    setOkxRotateApiSecret('');
    setOkxRotatePassphrase('');
  }, []);

  const clearAllSecrets = useCallback(() => {
    clearBitgetSecrets();
    clearBinanceSecrets();
    clearOkxAddSecrets();
    clearOkxRotateSecrets();
  }, [clearBitgetSecrets, clearBinanceSecrets, clearOkxAddSecrets, clearOkxRotateSecrets]);

  useEffect(() => {
    const onPageHide = () => clearAllSecrets();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      clearAllSecrets();
    };
  }, [clearAllSecrets]);

  // 配置与派息条款草稿
  const [configDraft, setConfigDraft] = useState<BitgetKoruConfigDraft | null>(null);
  const configDraftRef = useRef<BitgetKoruConfigDraft | null>(null);
  configDraftRef.current = configDraft;
  const [configDirty, setConfigDirty] = useState(false);

  // 交互式本金试算器输入
  const [calcCapitalUsd, setCalcCapitalUsd] = useState('60000');
  const [calcVenue, setCalcVenue] = useState<CounterVenue>('binance');
  const [calcHynixRatio, setCalcHynixRatio] = useState(String(DEFAULT_HYNIX_RATIO));
  const [calcSplitMode, setCalcSplitMode] = useState<HynixSplitMode>('split_50_50');
  const calcInitRef = useRef(false);

  // 操作表单
  const [openForm, setOpenForm] = useState<OpenActionInput>({
    targetKoruUsd: '20000',
    sliceUsd: '5000',
    counterVenue: 'binance',
    hynixRatio: String(DEFAULT_HYNIX_RATIO),
    hynixSplitMode: 'split_50_50',
    targetOkxAccountId: '',
  });
  const openInitRef = useRef(false);

  const [closeForm, setCloseForm] = useState<CloseActionInput>({
    mode: 'full',
    ratioPct: '50',
    closeKoruUsd: '',
    sliceUsd: '5000',
    targetAccountId: '',
  });

  const [rebalanceAccountId, setRebalanceAccountId] = useState('');
  const [repairMode, setRepairMode] = useState<RepairMode>('reduce_residual');
  const [repairAccountId, setRepairAccountId] = useState('');
  const [handoffMode, setHandoffMode] = useState<HandoffMode>('flat_confirm');
  const [handoffAccountId, setHandoffAccountId] = useState('');
  const [handoffNote, setHandoffNote] = useState('');
  const [handoffConfirmed, setHandoffConfirmed] = useState(false);

  const [openPreview, setOpenPreview] = useState<LocalBitgetPreview | null>(null);
  const [closePreview, setClosePreview] = useState<LocalBitgetPreview | null>(null);
  const [rebalancePreview, setRebalancePreview] = useState<LocalBitgetPreview | null>(null);
  const [repairPreview, setRepairPreview] = useState<LocalBitgetPreview | null>(null);

  const clearPreviews = useCallback(() => {
    setOpenPreview(null);
    setClosePreview(null);
    setRebalancePreview(null);
    setRepairPreview(null);
  }, []);

  // 同步服务端配置到干净草稿与试算器初始值
  useEffect(() => {
    const cfg = state?.config;
    if (!cfg) return;
    if (!configDraft) {
      setConfigDraft(configToDraft(cfg));
      setConfigDirty(false);
    } else if (!configDirty && (cfg.revision ?? 0) > configDraft.revision) {
      setConfigDraft(configToDraft(cfg));
    }
    if (!calcInitRef.current) {
      calcInitRef.current = true;
      setCalcCapitalUsd(String(cfg.totalCapitalUsd ?? 60_000));
      setCalcVenue(cfg.counterVenue ?? 'binance');
      setCalcHynixRatio(String(cfg.hynixRatio ?? DEFAULT_HYNIX_RATIO));
      setCalcSplitMode(cfg.hynixSplitMode ?? 'split_50_50');
    }
    if (!openInitRef.current) {
      openInitRef.current = true;
      setOpenForm(prev => ({
        ...prev,
        sliceUsd: String(cfg.defaultSliceUsd ?? 5_000),
        counterVenue: cfg.counterVenue ?? 'binance',
        hynixRatio: String(cfg.hynixRatio ?? DEFAULT_HYNIX_RATIO),
        hynixSplitMode: cfg.hynixSplitMode ?? 'split_50_50',
      }));
      setCloseForm(prev => ({
        ...prev,
        sliceUsd: String(cfg.defaultSliceUsd ?? 5_000),
      }));
    }
  }, [state?.config, configDraft, configDirty]);

  const updateConfigDraft = useCallback((updater: (prev: BitgetKoruConfigDraft) => BitgetKoruConfigDraft) => {
    setConfigDraft(prev => {
      if (!prev) return prev;
      const next = updater(prev);
      configDraftRef.current = next;
      const serverCfg = stateRef.current?.config;
      setConfigDirty(serverCfg ? isConfigDraftDirty(next, serverCfg) : true);
      return next;
    });
  }, []);

  // 编辑任意条款内容字段时强制取消旧确认勾选
  const updateDividendTermsDraft = useCallback((updater: (prev: DividendTermsDraft) => DividendTermsDraft) => {
    updateConfigDraft(prev => {
      const nextTerms = updater(prev.dividendTerms);
      const serverTerms = stateRef.current?.config.dividendTerms;
      const onlyConfirmToggled =
        nextTerms.confirmed !== prev.dividendTerms.confirmed
        && nextTerms.inQueue === prev.dividendTerms.inQueue
        && nextTerms.snapshotAt === prev.dividendTerms.snapshotAt
        && nextTerms.basis === prev.dividendTerms.basis
        && nextTerms.expectedDividendRatePct === prev.dividendTerms.expectedDividendRatePct
        && nextTerms.expectedDividendUsdPerShare === prev.dividendTerms.expectedDividendUsdPerShare
        && nextTerms.reduceOnlyWindowActive === prev.dividendTerms.reduceOnlyWindowActive
        && nextTerms.reduceOnlyStartAt === prev.dividendTerms.reduceOnlyStartAt
        && nextTerms.reduceOnlyEndAt === prev.dividendTerms.reduceOnlyEndAt
        && nextTerms.note === prev.dividendTerms.note;
      const finalTerms = !onlyConfirmToggled && serverTerms && isDividendTermsContentChanged(nextTerms, serverTerms)
        ? { ...nextTerms, confirmed: false }
        : !onlyConfirmToggled && nextTerms.confirmed !== false
          ? { ...nextTerms, confirmed: false }
          : nextTerms;
      return { ...prev, dividendTerms: finalTerms };
    });
  }, [updateConfigDraft]);

  const reloadLatestConfig = useCallback(() => {
    const cfg = stateRef.current?.config;
    if (!cfg) return;
    setConfigDraft(configToDraft(cfg));
    setConfigDirty(false);
    clearPreviews();
  }, [clearPreviews]);

  const termsGate = useMemo(
    () => dividendTermsGateStatus(state?.config.dividendTerms, configDraft?.dividendTerms),
    [state?.config.dividendTerms, configDraft?.dividendTerms],
  );

  // 动态资金配比与 ROI 试算（与服务端已保存配置完全一致时优先展示服务端 capitalPlan）
  const activeCapitalPlan: BitgetKoruCapitalPlan = useMemo(() => {
    const cfg = state?.config;
    const inputCap = finiteNum(calcCapitalUsd) ?? cfg?.totalCapitalUsd ?? 60_000;
    const inputRatio = finiteNum(calcHynixRatio) ?? cfg?.hynixRatio ?? DEFAULT_HYNIX_RATIO;
    const matchesServer = Boolean(
      state?.capitalPlan
      && cfg
      && Math.abs(inputCap - (cfg.totalCapitalUsd ?? 0)) < 1
      && calcVenue === cfg.counterVenue
      && Math.abs(inputRatio - (cfg.hynixRatio ?? DEFAULT_HYNIX_RATIO)) < 0.001
      && calcSplitMode === cfg.hynixSplitMode,
    );
    if (matchesServer && state?.capitalPlan) return state.capitalPlan;

    const koruLeg = state?.market?.legs.find(l => l.symbol.toUpperCase().includes('KORU'));
    const koruPx = finiteNum(koruLeg?.indexPrice) ?? finiteNum(koruLeg?.mid) ?? undefined;
    return estimateCapitalPlan({
      totalCapitalUsd: inputCap,
      counterVenue: calcVenue,
      hynixRatio: inputRatio,
      hynixSplitMode: calcSplitMode,
      minBitgetLagBufferPct: cfg?.minBitgetLagBufferPct ?? DEFAULT_MIN_BITGET_LAG_BUFFER_PCT,
      lagDropPct: cfg?.lagDropPct ?? DEFAULT_LAG_DROP_PCT,
      expectedDividendRatePct: cfg?.dividendTerms.expectedDividendRatePct ?? 2.5,
      koruPriceUsd: koruPx,
      fees: cfg?.fees ?? {
        bitgetMakerBps: 2,
        bitgetTakerBps: 6,
        binanceMakerBps: 0,
        binanceTakerBps: 5,
        okxMakerBps: 2,
        okxTakerBps: 5,
      },
      caps: cfg?.caps ?? { ...DEFAULT_SWEET_SPOT_CAPS },
    });
  }, [state?.capitalPlan, state?.config, state?.market?.legs, calcCapitalUsd, calcVenue, calcHynixRatio, calcSplitMode]);

  const toLocalExpiresAt = useCallback((preview: BitgetKoruPreview): number => {
    const serverExp = typeof preview.expiresAt === 'number' && Number.isFinite(preview.expiresAt)
      ? preview.expiresAt
      : (preview.generatedAt || Date.now()) + 30_000;
    const cur = stateRef.current;
    const recAt = receivedAtRef.current;
    const offset = cur && recAt !== null ? cur.updatedAt - recAt : 0;
    return serverExp - offset;
  }, []);

  const handleError = useCallback((err: unknown, fallback: string) => {
    if (err instanceof ApiError && err.status === 401) onExpired();
    const tone = err instanceof StepUpCancelledError || err instanceof StepUpUnavailableError ? 'warning' : 'error';
    const text = formatBitgetKoruErrorHint(err) || fallback;
    if (isAlive()) setBanner({ tone, text });
  }, [onExpired, isAlive]);

  // 1. 刷新三所实时行情
  const onRefreshMarket = async () => {
    if (busyRef.current) return;
    setBusySync('refresh');
    setBanner(null);
    try {
      const next = await api<BitgetKoruStateView>(`${BASE}/refresh`, { body: {}, timeoutMs: 20_000 });
      if (!isAlive()) return;
      if (next && typeof next === 'object') commit(next);
      setBanner({ tone: 'success', text: '已刷新 Bitget / Binance / OKX 三所盘口、资金费、档位与账户快照' });
    } catch (err) {
      handleError(err, '刷新三所行情失败');
    } finally {
      setBusySync(null);
    }
  };

  // 2. 保存配置与派息条款
  const onSaveConfig = async (overridePayload?: Omit<BitgetKoruConfig, 'revision' | 'updatedAt'>) => {
    if (busyRef.current) return;
    let payload: Omit<BitgetKoruConfig, 'revision' | 'updatedAt'>;
    if (overridePayload) {
      payload = overridePayload;
    } else if (configDraft) {
      const parsed = parseConfigDraft(configDraft);
      if ('error' in parsed) {
        setBanner({ tone: 'warning', text: parsed.error });
        return;
      }
      payload = parsed.payload;
    } else {
      return;
    }
    setBusySync('save-config');
    setBanner(null);
    try {
      const expectedRevision = stateRef.current?.config.revision;
      const res = await submitDomainTrade<BitgetKoruConfig | { config?: BitgetKoruConfig; state?: BitgetKoruStateView }>(
        'exdiv-arb',
        'bg-config',
        requestId => writeTradeRequest(`${BASE}/config`, {
          requestId,
          ...(typeof expectedRevision === 'number' ? { expectedRevision } : {}),
          ...payload,
        }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      clearPreviews();
      if (res.state === 'submitted' && isAlive()) {
        const maybeState = (res.value as { state?: BitgetKoruStateView })?.state;
        const nextCfg = (res.value as { config?: BitgetKoruConfig })?.config ?? (res.value as BitgetKoruConfig);
        if (maybeState) commit(maybeState);
        if (nextCfg && 'counterVenue' in nextCfg) {
          setConfigDraft(configToDraft(nextCfg));
          setConfigDirty(false);
        }
      }
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: res.state === 'submitted' ? 'success' : 'info',
          text: res.state === 'submitted'
            ? '已保存 Bitget 50× 四腿配置与派息队列条款'
            : `已按原请求号核实配置保存回执（${res.state}）`,
        });
      }
    } catch (err) {
      handleError(err, '保存配置与派息条款失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSwitchCounterVenue = async (venue: CounterVenue) => {
    setCalcVenue(venue);
    setOpenForm(prev => ({ ...prev, counterVenue: venue }));
    updateConfigDraft(prev => ({ ...prev, counterVenue: venue }));
    const cfg = stateRef.current?.config;
    if (!cfg || cfg.counterVenue === venue || configDirty) return;
    await onSaveConfig({ ...parseConfigOrKeep(cfg), counterVenue: venue });
  };

  const onSwitchPoolFaultPolicy = async (policy: PoolFaultPolicy) => {
    updateConfigDraft(prev => ({ ...prev, poolFaultPolicy: policy }));
    const cfg = stateRef.current?.config;
    if (!cfg || cfg.poolFaultPolicy === policy || configDirty) return;
    await onSaveConfig({ ...parseConfigOrKeep(cfg), poolFaultPolicy: policy });
  };

  // 3. 预览四类动作
  const onPreviewAction = async (
    action: 'open' | 'close' | 'rebalance' | 'repair',
    forceFullClose = false,
  ) => {
    if (busyRef.current) return;
    let body: Record<string, unknown> = {};
    if (action === 'open') {
      const checked = validateOpenInput(openForm);
      if ('error' in checked) {
        setBanner({ tone: 'warning', text: checked.error });
        return;
      }
      body = checked.payload;
    } else if (action === 'close') {
      const eff: CloseActionInput = forceFullClose ? { ...closeForm, mode: 'full' } : closeForm;
      const checked = validateCloseInput(eff);
      if ('error' in checked) {
        setBanner({ tone: 'warning', text: checked.error });
        return;
      }
      body = checked.payload;
    } else if (action === 'rebalance') {
      body = rebalanceAccountId ? { accountId: rebalanceAccountId } : {};
    } else {
      body = validateRepairInput(repairMode, repairAccountId).payload;
    }

    setBusySync(`preview-${action}`);
    setBanner(null);
    try {
      const preview = await api<BitgetKoruPreview>(`${BASE}/preview/${action}`, {
        body,
        timeoutMs: 20_000,
      });
      if (!isAlive()) return;
      const local: LocalBitgetPreview = { ...preview, localExpiresAt: toLocalExpiresAt(preview) };
      if (action === 'open') setOpenPreview(local);
      else if (action === 'close') setClosePreview(local);
      else if (action === 'rebalance') setRebalancePreview(local);
      else setRepairPreview(local);
      if (preview.blockers?.length) {
        setBanner({ tone: 'warning', text: `预览发现 ${preview.blockers.length} 项阻断：${preview.blockers.join('；')}` });
      }
    } catch (err) {
      handleError(err, `生成${ACTION_LABELS[action]}预览失败`);
    } finally {
      setBusySync(null);
    }
  };

  // 4. 确认执行四类动作（统一经过二次弹窗 + submitDomainTrade requestId 幂等）
  const onExecuteAction = async (action: 'open' | 'close' | 'rebalance' | 'repair', preview: LocalBitgetPreview) => {
    if (busyRef.current) return;
    if (preview.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: `${ACTION_LABELS[action]}预览已过期，请重新生成预览` });
      return;
    }
    if (!preview.ok || preview.blockers.length > 0) {
      setBanner({ tone: 'error', text: `预览存在阻断项，禁止提交：${preview.blockers.join('；')}` });
      return;
    }
    const op = action === 'open' ? 'bg-open' : action === 'close' ? 'bg-close' : action === 'rebalance' ? 'bg-rebalance' : 'bg-repair';
    setBusySync(`exec-${action}`);
    setBanner(null);
    try {
      const ok = await confirm(
        `确认提交「${ACTION_LABELS[action]}」？涉及 ${preview.legs.length} 条腿，KORU 总量 ${preview.totalKoruShares} 股（$${preview.totalKoruUsd.toFixed(2)}），海力士名义 $${preview.totalHynixUsd.toFixed(2)}，预估手续费 $${preview.estimatedFeeUsd.toFixed(2)}。`,
        { title: `确认${ACTION_LABELS[action]}`, confirmLabel: '确认实盘提交', tone: action === 'close' ? 'default' : 'danger' },
      );
      if (!ok || !isAlive()) return;
      const res = await submitDomainTrade<{ job?: BitgetKoruJob }>(
        'exdiv-arb',
        op,
        requestId => writeTradeRequest(`${BASE}/${action}`, {
          requestId,
          requestDigest: preview.requestDigest,
          ...(preview.previewId ? { previewId: preview.previewId } : {}),
          ...(preview.requiresTermsHash ? { termsHash: preview.requiresTermsHash } : {}),
        }, { timeoutMs: 60_000 }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      if (action === 'open') setOpenPreview(null);
      else if (action === 'close') setClosePreview(null);
      else if (action === 'rebalance') setRebalancePreview(null);
      else setRepairPreview(null);
      await refresh();
      if (!isAlive()) return;
      if (res.state === 'submitted') {
        const j = res.value?.job;
        const statusLabel = j ? (JOB_STATUS_LABELS[j.status] ?? j.status) : '已受理';
        setBanner({
          tone: j?.status === 'attention' ? 'warning' : j?.status === 'failed' ? 'error' : 'success',
          text: j?.summary || `${ACTION_LABELS[action]}任务已受理（${statusLabel}）`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实受理状态，请核对下方任务与委托明细` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) {
        if (action === 'open') setOpenPreview(null);
        else if (action === 'close') setClosePreview(null);
        else if (action === 'rebalance') setRebalancePreview(null);
        else setRepairPreview(null);
        void refresh();
      }
      handleError(err, `提交${ACTION_LABELS[action]}失败`);
    } finally {
      setBusySync(null);
    }
  };

  // 5. 紧急停止续批（独立锁，不阻塞于 busyRef）
  const onStopJob = async () => {
    if (stoppingRef.current) return;
    setStoppingSync(true);
    setBanner(null);
    try {
      const activeId = stateRef.current?.activeJob?.id;
      const res = await submitDomainTrade<{ job?: BitgetKoruJob }>(
        'exdiv-arb',
        'bg-stop',
        requestId => writeTradeRequest(`${BASE}/stop`, {
          requestId,
          ...(activeId ? { jobId: activeId } : {}),
        }, { timeoutMs: 15_000 }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: 'warning',
          text: res.state === 'submitted'
            ? '已发出停止续批指令，请等待当前在途批次核清并确认远端零挂单'
            : `已按原请求号核实停止指令（${res.state}）`,
        });
      }
    } catch (err) {
      handleError(err, '停止续批失败');
    } finally {
      setStoppingSync(false);
    }
  };

  // 6. 原号核单
  const onReconcile = async (accountId?: string) => {
    if (busyRef.current) return;
    setBusySync('reconcile');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ summary?: string; resolved?: number; attentionCount?: number }>(
        'exdiv-arb',
        'bg-reconcile',
        requestId => writeTradeRequest(`${BASE}/reconcile`, {
          requestId,
          ...(accountId ? { accountId } : {}),
        }, { timeoutMs: 30_000 }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: 'info',
          text: res.state === 'submitted'
            ? (res.value?.summary || '已完成原号核单，请核对下方持仓与委托状态')
            : `已按原请求号核实核单回执（${res.state}）`,
        });
      }
    } catch (err) {
      handleError(err, '原号核单失败');
    } finally {
      setBusySync(null);
    }
  };

  // 7. L233 双读人工交接
  const onHandoff = async (overrideAccountId?: string) => {
    if (busyRef.current) return;
    const checked = validateHandoffInput({
      mode: handoffMode,
      targetAccountId: overrideAccountId ?? handoffAccountId,
      note: handoffNote,
      confirmed: handoffConfirmed,
    });
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusySync('handoff');
    setBanner(null);
    try {
      const ok = await confirm(
        '将触发 L233 间隔 ≥3 秒两次独立远端 0 挂单实仓复核并提交人工交接。未核清的委托冲突不会被静默清除。确认继续？',
        { title: '确认 L233 双读人工交接', confirmLabel: '执行交接', tone: 'danger' },
      );
      if (!ok || !isAlive()) return;
      const res = await submitDomainTrade<{ summary?: string }>(
        'exdiv-arb',
        'bg-handoff',
        requestId => writeTradeRequest(`${BASE}/handoff`, {
          requestId,
          ...checked.payload,
        }, { timeoutMs: 30_000 }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      setHandoffConfirmed(false);
      setHandoffNote('');
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: res.state === 'submitted' ? 'success' : 'info',
          text: res.state === 'submitted'
            ? (res.value?.summary || '已完成 L233 双读人工交接')
            : `已按原请求号核实人工交接（${res.state}）`,
        });
      }
    } catch (err) {
      handleError(err, 'L233 人工交接失败');
    } finally {
      setBusySync(null);
    }
  };

  // 8. 账户凭据配置（内存 RequestIds，绝不将密钥写入 sessionStorage）
  const onSaveBitgetAccount = async () => {
    if (busyRef.current) return;
    const errMsg = validateBitgetAccountInput({
      label: bitgetLabel,
      apiKey: bitgetApiKey,
      apiSecret: bitgetApiSecret,
      passphrase: bitgetPassphrase,
    });
    if (errMsg) {
      setBanner({ tone: 'warning', text: errMsg });
      return;
    }
    const payload = {
      label: bitgetLabel.trim() || 'Bitget 主号',
      apiKey: bitgetApiKey.trim(),
      apiSecret: bitgetApiSecret.trim(),
      passphrase: bitgetPassphrase,
    };
    setBusySync('save-bitget');
    setBanner(null);
    try {
      await credIdsRef.current.run('bg-account-bitget', `${payload.label}:${payload.apiKey.slice(-6)}`, requestId =>
        writeTradeRequest(`${BASE}/accounts/bitget`, { requestId, ...payload }, { timeoutMs: 25_000 }));
      clearBitgetSecrets();
      await refresh();
      if (isAlive()) setBanner({ tone: 'success', text: '已核验并保存 Bitget 主账户凭据（本地密钥已清零）' });
    } catch (err) {
      handleError(err, '保存 Bitget 主账户凭据失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSaveBinanceAccount = async () => {
    if (busyRef.current) return;
    const errMsg = validateBinanceAccountInput({
      label: binanceLabel,
      accountMode: binanceAccountMode,
      apiKey: binanceApiKey,
      apiSecret: binanceApiSecret,
    });
    if (errMsg) {
      setBanner({ tone: 'warning', text: errMsg });
      return;
    }
    const payload = {
      label: binanceLabel.trim() || 'Binance 对手号',
      accountMode: binanceAccountMode,
      apiKey: binanceApiKey.trim(),
      apiSecret: binanceApiSecret.trim(),
    };
    setBusySync('save-binance');
    setBanner(null);
    try {
      await credIdsRef.current.run('bg-account-binance', `${payload.label}:${payload.accountMode}:${payload.apiKey.slice(-6)}`, requestId =>
        writeTradeRequest(`${BASE}/accounts/binance`, { requestId, ...payload }, { timeoutMs: 25_000 }));
      clearBinanceSecrets();
      await refresh();
      if (isAlive()) setBanner({ tone: 'success', text: '已核验并保存 Binance 对手账户凭据（本地密钥已清零）' });
    } catch (err) {
      handleError(err, '保存 Binance 对手账户凭据失败');
    } finally {
      setBusySync(null);
    }
  };

  const onAddOkxAccount = async (): Promise<boolean> => {
    if (busyRef.current) return false;
    const checked = validateOkxAddInput({
      kind: okxAddKind,
      label: okxAddLabel,
      apiKey: okxAddApiKey,
      apiSecret: okxAddApiSecret,
      passphrase: okxAddPassphrase,
      maxKoruShares: okxAddMaxKoruShares,
      maxHynixUsd: okxAddMaxHynixUsd,
    });
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return false;
    }
    setBusySync('okx-add');
    setBanner(null);
    try {
      await credIdsRef.current.run('bg-okx-add', `${okxAddKind}:${okxAddLabel.trim()}:${okxAddApiKey.slice(-6)}`, requestId =>
        writeTradeRequest(`${BASE}/accounts/okx/add`, { requestId, ...checked.payload }, { timeoutMs: 25_000 }));
      clearOkxAddSecrets();
      setOkxAddLabel('');
      setOkxAddMaxKoruShares('');
      setOkxAddMaxHynixUsd('');
      await refresh();
      if (isAlive()) setBanner({ tone: 'success', text: '已核验并新增 OKX 池账户（本地密钥已清零）' });
      return true;
    } catch (err) {
      handleError(err, '新增 OKX 池账户失败');
      return false;
    } finally {
      setBusySync(null);
    }
  };

  const onRotateOkxCredentials = async (accountId: string): Promise<boolean> => {
    if (busyRef.current) return false;
    if (!okxRotateApiKey.trim() || !okxRotateApiSecret.trim() || !okxRotatePassphrase) {
      setBanner({ tone: 'warning', text: '请完整输入新的 OKX API Key / Secret / Passphrase' });
      return false;
    }
    const payload = {
      accountId,
      apiKey: okxRotateApiKey.trim(),
      apiSecret: okxRotateApiSecret.trim(),
      passphrase: okxRotatePassphrase,
    };
    setBusySync(`okx-rotate-${accountId}`);
    setBanner(null);
    try {
      await credIdsRef.current.run('bg-okx-cred', `${accountId}:${payload.apiKey.slice(-6)}`, requestId =>
        writeTradeRequest(`${BASE}/accounts/okx/credentials`, { requestId, ...payload }, { timeoutMs: 25_000 }));
      clearOkxRotateSecrets();
      await refresh();
      if (isAlive()) setBanner({ tone: 'success', text: `已完成 OKX 账户 ${accountId} 凭据轮换（本地密钥已清零）` });
      return true;
    } catch (err) {
      handleError(err, '轮换 OKX 账户凭据失败');
      return false;
    } finally {
      setBusySync(null);
    }
  };

  const onUpdateOkxAccount = async (input: {
    accountId: string;
    label: string;
    enabled: boolean;
    maxKoruShares: string;
    maxHynixUsd: string;
  }): Promise<boolean> => {
    if (busyRef.current) return false;
    const checked = validateOkxUpdateInput(input);
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return false;
    }
    setBusySync(`okx-update-${input.accountId}`);
    setBanner(null);
    try {
      await submitDomainTrade(
        'exdiv-arb',
        'bg-okx-update',
        requestId => writeTradeRequest(`${BASE}/accounts/okx/update`, { requestId, ...checked.payload }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      await refresh();
      if (isAlive()) setBanner({ tone: 'success', text: `已更新 OKX 账户「${input.label}」` });
      return true;
    } catch (err) {
      handleError(err, '更新 OKX 池账户失败');
      return false;
    } finally {
      setBusySync(null);
    }
  };

  const onRemoveOkxAccount = async (accountId: string, label: string): Promise<boolean> => {
    if (busyRef.current) return false;
    setBusySync(`okx-remove-${accountId}`);
    setBanner(null);
    try {
      const ok = await confirm(
        `确认移除 OKX 账户「${label}」？仅允许移除零持仓、零未决单、非 attention 的空仓账户。`,
        { title: '移除 OKX 池账户', confirmLabel: '确认移除', tone: 'danger' },
      );
      if (!ok || !isAlive()) return false;
      await submitDomainTrade(
        'exdiv-arb',
        'bg-okx-remove',
        requestId => writeTradeRequest(`${BASE}/accounts/okx/remove`, { requestId, accountId }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      await refresh();
      if (isAlive()) setBanner({ tone: 'info', text: `已移除 OKX 账户「${label}」` });
      return true;
    } catch (err) {
      handleError(err, '移除 OKX 池账户失败');
      return false;
    } finally {
      setBusySync(null);
    }
  };

  return {
    state,
    status,
    error,
    degradedError,
    pollBlocked,
    refresh,
    banner,
    setBanner,
    busyKey,
    busy: busyKey !== null,
    stopping,
    configDraft,
    configDirty,
    updateConfigDraft,
    updateDividendTermsDraft,
    reloadLatestConfig,
    termsGate,
    calcCapitalUsd,
    setCalcCapitalUsd,
    calcVenue,
    setCalcVenue,
    calcHynixRatio,
    setCalcHynixRatio,
    calcSplitMode,
    setCalcSplitMode,
    activeCapitalPlan,
    openForm,
    setOpenForm,
    closeForm,
    setCloseForm,
    rebalanceAccountId,
    setRebalanceAccountId,
    repairMode,
    setRepairMode,
    repairAccountId,
    setRepairAccountId,
    handoffMode,
    setHandoffMode,
    handoffAccountId,
    setHandoffAccountId,
    handoffNote,
    setHandoffNote,
    handoffConfirmed,
    setHandoffConfirmed,
    openPreview,
    setOpenPreview,
    closePreview,
    setClosePreview,
    rebalancePreview,
    setRebalancePreview,
    repairPreview,
    setRepairPreview,
    onRefreshMarket,
    onSaveConfig,
    onSwitchCounterVenue,
    onSwitchPoolFaultPolicy,
    onPreviewAction,
    onExecuteAction,
    onStopJob,
    onReconcile,
    onHandoff,
    bitgetLabel,
    setBitgetLabel,
    bitgetApiKey,
    setBitgetApiKey,
    bitgetApiSecret,
    setBitgetApiSecret,
    bitgetPassphrase,
    setBitgetPassphrase,
    clearBitgetSecrets,
    onSaveBitgetAccount,
    binanceLabel,
    setBinanceLabel,
    binanceAccountMode,
    setBinanceAccountMode,
    binanceApiKey,
    setBinanceApiKey,
    binanceApiSecret,
    setBinanceApiSecret,
    clearBinanceSecrets,
    onSaveBinanceAccount,
    okxAddKind,
    setOkxAddKind,
    okxAddLabel,
    setOkxAddLabel,
    okxAddApiKey,
    setOkxAddApiKey,
    okxAddApiSecret,
    setOkxAddApiSecret,
    okxAddPassphrase,
    setOkxAddPassphrase,
    okxAddMaxKoruShares,
    setOkxAddMaxKoruShares,
    okxAddMaxHynixUsd,
    setOkxAddMaxHynixUsd,
    clearOkxAddSecrets,
    onAddOkxAccount,
    okxRotateApiKey,
    setOkxRotateApiKey,
    okxRotateApiSecret,
    setOkxRotateApiSecret,
    okxRotatePassphrase,
    setOkxRotatePassphrase,
    clearOkxRotateSecrets,
    onRotateOkxCredentials,
    onUpdateOkxAccount,
    onRemoveOkxAccount,
  };
}

function parseConfigOrKeep(cfg: BitgetKoruConfig): Omit<BitgetKoruConfig, 'revision' | 'updatedAt'> {
  const { revision: _r, updatedAt: _u, ...rest } = cfg;
  return rest;
}

export type BitgetKoruVm = ReturnType<typeof useBitgetKoru>;
