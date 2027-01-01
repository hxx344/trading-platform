import type { DeskPlan } from '../../../src/exdiv-arb/bitget-koru/desk-model.ts';
// Bitget 50× 跨所四腿 + 海力士保证金护盾前端状态与操作 Hook。
// 仅在 #/exdiv-arb/bitget-koru 页签挂载时轮询 GET /api/exdiv-arb/bitget-koru/state（4000ms）。
// 全部明文密钥仅保存在组件内存，提交成功、取消/清零、切换来源、卸载及 pagehide 时立即清空，绝不写入 storage/URL。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { scopedStopQuestion, submitDomainTrade } from '../domain-trade-requests.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { RequestIds } from '../shared/request-ids.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';
import { useCoarseNow, useLiveResource } from '../use-live-resource.ts';
import {
  ACTION_LABELS,
  buildConfirmTermsPayload,
  buildExecutePayload,
  buildSaveTermsPayload,
  configToDraft,
  DEFAULT_HYNIX_RATIO,
  dividendTermsGateStatus,
  executionPolicy,
  executionSummary,
  formatBitgetKoruErrorHint,
  formatUsdAbs,
  HANDOFF_MODE_LABELS,
  isConfigDraftDirty,
  isDividendTermsContentChanged,
  JOB_STATUS_LABELS,
  parseConfigDraft,
  parseUtc8TimestampStrict,
  previewContextKey,
  previewMismatch,
  routeDirty,
  tradingAccountText,
  tradingImportPayload,
  type TradingAccountOption,
  validateBinanceAccountInput,
  validateBitgetAccountInput,
  validateCloseInput,
  validateHandoffInput,
  validateOkxAddInput,
  validateOkxUpdateInput,
  validateOpenInput,
  validateRepairInput,
  type BinanceAccountMode,
  type BitgetKoruAccountSource,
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

export type LocalBitgetPreview = BitgetKoruPreview & {
  localExpiresAt: number;
  requestParams: Record<string, unknown>;
  generation: number;
  contextKey: string;
};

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
  const pollBlocked = status !== 'ready' || Boolean(error || degradedError || resource.cached);
  const pollBlockedRef = useRef(pollBlocked);
  pollBlockedRef.current = pollBlocked;
  const serverNow = () => {
    const cur = stateRef.current;
    return cur && receivedAtRef.current !== null
      ? cur.updatedAt + Math.max(0, Date.now() - receivedAtRef.current)
      : Date.now();
  };
  const contextKey = useMemo(() => previewContextKey(state), [state]);
  const [preview, setPreview] = useState<LocalBitgetPreview | null>(null);
  const generationRef = useRef(0);
  const clearPreviews = useCallback(() => {
    generationRef.current += 1;
    setPreview(null);
  }, []);

  const [banner, setBanner] = useState<ExDivBanner | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = useRef(false);
  const setBusySync = useCallback((next: string | null) => {
    busyRef.current = next !== null;
    if (next && next !== 'refresh' && !next.startsWith('exec-')) clearPreviews();
    if (isAlive()) setBusyKey(next);
  }, [isAlive, clearPreviews]);

  // 独立停止链路，严禁与 busyRef 互斥，保证任务执行期间可随时急停
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  const stopGeneration = useRef(0);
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
  const [binanceAccountMode, setBinanceAccountMode] = useState<BinanceAccountMode>('standard');
  const [binanceApiKey, setBinanceApiKey] = useState('');
  const [binanceApiSecret, setBinanceApiSecret] = useState('');

  const [okxAddSource, setOkxAddSourceState] = useState<BitgetKoruAccountSource>('dedicated');
  const [okxAddLabel, setOkxAddLabel] = useState('');
  const [okxAddApiKey, setOkxAddApiKey] = useState('');
  const [okxAddApiSecret, setOkxAddApiSecret] = useState('');
  const [okxAddPassphrase, setOkxAddPassphrase] = useState('');
  const [okxAddMaxKoruSharesOverride, setOkxAddMaxKoruSharesOverride] = useState('');
  const [okxAddMaxHynixUsdOverride, setOkxAddMaxHynixUsdOverride] = useState('');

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

  const setOkxAddSource = useCallback((next: BitgetKoruAccountSource) => {
    setOkxAddSourceState(next);
    if (next !== 'dedicated') clearOkxAddSecrets();
  }, [clearOkxAddSecrets]);

  useEffect(() => {
    const onPageHide = () => clearAllSecrets();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      clearAllSecrets();
    };
  }, [clearAllSecrets]);

  // 配置与派息条款草稿（两步确认：编辑 -> 保存条款 confirmed:false -> 核实并确认派息条款）
  const [configDraft, setConfigDraft] = useState<BitgetKoruConfigDraft | null>(null);
  const configDraftRef = useRef<BitgetKoruConfigDraft | null>(null);
  configDraftRef.current = configDraft;
  const [configDirty, setConfigDirty] = useState(false);
  const [termsAckChecked, setTermsAckChecked] = useState(false);

  // 交互式本金试算器输入
  const [calcCapitalUsd, setCalcCapitalUsd] = useState('60000');
  const [calcVenue, setCalcVenue] = useState<CounterVenue>('binance');
  const [calcHynixRatio, setCalcHynixRatio] = useState(String(DEFAULT_HYNIX_RATIO));
  const [calcSplitMode, setCalcSplitMode] = useState<HynixSplitMode>('split_50_50');
  const calcInitRef = useRef(false);

  // 操作表单与预览（任一表单改动立即清对应预览）
  const [openForm, setOpenFormState] = useState<Pick<OpenActionInput, 'targetKoruUsd' | 'targetOkxAccountId' | 'intervalSec'> & { sliceUsd?: string }>({
    targetKoruUsd: '20000',
    targetOkxAccountId: '',
  });

  const [closeForm, setCloseFormState] = useState<CloseActionInput>({
    mode: 'full',
    ratioPct: '50',
    closeKoruUsd: '',
    sliceUsd: '5000',
    targetAccountId: '',
  });

  const [rebalanceAccountId, setRebalanceAccountIdState] = useState('');
  const [repairMode, setRepairModeState] = useState<RepairMode>('reduce_residual');
  const [repairAccountId, setRepairAccountIdState] = useState('');
  const [handoffMode, setHandoffModeState] = useState<HandoffMode>('flat_confirm');
  const [handoffAccountId, setHandoffAccountIdState] = useState('');
  const [handoffNote, setHandoffNote] = useState('');
  const [handoffConfirmed, setHandoffConfirmed] = useState(false);

  const setHandoffMode = (mode: HandoffMode) => {
    setHandoffModeState(mode);
    setHandoffConfirmed(false);
  };
  const setHandoffAccountId = (accountId: string) => {
    setHandoffAccountIdState(accountId);
    setHandoffConfirmed(false);
    setHandoffNote('');
  };
  const configuredAccounts = state
    ? [state.accounts.bitget, state.accounts.binance, ...state.accounts.okx].filter(a => a.configured)
    : [];
  useEffect(() => {
    clearPreviews();
    setHandoffConfirmed(false);
  }, [contextKey, clearPreviews]);
  useEffect(() => {
    setTermsAckChecked(false);
  }, [state?.config.revision]);
  useEffect(() => {
    setOpenFormState(prev => ({ ...prev, targetOkxAccountId: '' }));
  }, [state?.config.counterVenue]);
  useEffect(() => {
    const slice = state?.config.defaultSliceUsd;
    if (slice !== undefined) setCloseFormState(prev => ({ ...prev, sliceUsd: String(slice) }));
  }, [state?.config.defaultSliceUsd]);

  const setOpenForm = useCallback((updater: Parameters<typeof setOpenFormState>[0]) => {
    setOpenFormState(updater);
    clearPreviews();
  }, [clearPreviews]);

  const setCloseForm = useCallback((updater: CloseActionInput | ((prev: CloseActionInput) => CloseActionInput)) => {
    setCloseFormState(updater);
    clearPreviews();
  }, [clearPreviews]);

  const setRebalanceAccountId = useCallback((next: string) => {
    setRebalanceAccountIdState(next);
    clearPreviews();
  }, [clearPreviews]);

  const setRepairMode = useCallback((next: RepairMode) => {
    setRepairModeState(next);
    clearPreviews();
  }, [clearPreviews]);

  const setRepairAccountId = useCallback((next: string) => {
    setRepairAccountIdState(next);
    clearPreviews();
  }, [clearPreviews]);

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
  }, [state?.config, configDraft, configDirty]);

  const updateConfigDraft = useCallback((updater: (prev: BitgetKoruConfigDraft) => BitgetKoruConfigDraft) => {
    clearPreviews();
    setConfigDraft(prev => {
      if (!prev) return prev;
      const next = updater(prev);
      configDraftRef.current = next;
      const serverCfg = stateRef.current?.config;
      const dirty = serverCfg ? isConfigDraftDirty(next, serverCfg) : true;
      setConfigDirty(dirty);
      return next;
    });
  }, [clearPreviews]);

  // 编辑任一条款字段时清除 confirmed 与二次核实勾选（强制两步：先保存条款 -> 再核实并确认）
  const updateDividendTermsDraft = useCallback((updater: (prev: DividendTermsDraft) => DividendTermsDraft) => {
    clearPreviews();
    setTermsAckChecked(false);
    setConfigDraft(prev => {
      if (!prev) return prev;
      const nextTerms = { ...updater(prev.dividendTerms), confirmed: false };
      const next = { ...prev, dividendTerms: nextTerms };
      configDraftRef.current = next;
      const serverCfg = stateRef.current?.config;
      setConfigDirty(serverCfg ? isConfigDraftDirty(next, serverCfg) : true);
      return next;
    });
  }, [clearPreviews]);

  const reloadLatestConfig = useCallback(() => {
    const cfg = stateRef.current?.config;
    if (!cfg) return;
    setConfigDraft(configToDraft(cfg));
    setConfigDirty(false);
    setTermsAckChecked(false);
    clearPreviews();
  }, [clearPreviews]);

  const termsContentDirty = useMemo(() => {
    if (!state?.config.dividendTerms || !configDraft?.dividendTerms) return false;
    return isDividendTermsContentChanged(configDraft.dividendTerms, state.config.dividendTerms);
  }, [state?.config.dividendTerms, configDraft?.dividendTerms]);

  const termsGate = dividendTermsGateStatus(
    state?.config.dividendTerms,
    configDraft?.dividendTerms,
    Boolean(state?.risk.reduceOnlyWindowActive),
    serverNow(),
  );
  const snapshotMs = parseUtc8TimestampStrict(state?.config.dividendTerms.snapshotTimeUtc8 ?? '');
  const snapshotValid = snapshotMs !== null && snapshotMs > serverNow();

  const [calcTarget, setCalcTarget] = useState('');
  const [calcHours, setCalcHours] = useState('');
  const [scenario, setScenario] = useState<{ key: string; plan: DeskPlan; capitalPlan: BitgetKoruCapitalPlan } | null>(null);
  const [calcError, setCalcError] = useState('');
  const cfg = state?.config;
  const executionDirty = !!(cfg && configDraft && routeDirty(configDraft, cfg));
  const planInput = JSON.stringify({ totalCapitalUsd: Number(calcCapitalUsd), counterVenue: calcVenue,
    hynixRatio: calcHynixRatio.trim() ? Number(calcHynixRatio) : null, hynixSplitMode: calcSplitMode,
    targetUsd: calcTarget.trim() ? Number(calcTarget) : cfg?.defaultSliceUsd,
    hours: calcHours.trim() ? Number(calcHours) || -1 : null,
    accountId: calcVenue === 'okx' ? openForm.targetOkxAccountId : '' });
  const key = JSON.stringify([planInput, contextKey, cfg?.revision]);
  const custom = !!cfg && (!!calcTarget.trim() || !!calcHours.trim() || !calcHynixRatio.trim() ||
    Number(calcCapitalUsd) !== cfg.totalCapitalUsd || Number(calcHynixRatio) !== cfg.hynixRatio ||
    calcSplitMode !== cfg.hynixSplitMode || calcVenue !== cfg.counterVenue || (calcVenue === 'okx' && !!openForm.targetOkxAccountId));
  useEffect(() => {
    let current = true;
    setCalcError('');
    if (!custom || pollBlocked || !enabled) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      void api<{ plan: DeskPlan; capitalPlan: BitgetKoruCapitalPlan }>(BASE + '/preview/plan',
        { body: JSON.parse(planInput), timeoutMs: 5000, signal: ctrl.signal }).then(result => {
        if (current && result.plan.revision === cfg?.revision) setScenario({ key, ...result });
      }).catch(err => {
        if (!current) return;
        setScenario(null);
        if (err instanceof ApiError && err.status === 401) onExpired();
        setCalcError('试算未完成，请检查金额、比例和持有时间');
      });
    }, 180);
    return () => { current = false; clearTimeout(timer); ctrl.abort(); };
  }, [key, planInput, custom, pollBlocked, enabled, state?.updatedAt, cfg?.revision, onExpired]);
  useCoarseNow(1000);
  const clock = serverNow();
  const resolved = custom ? scenario?.key === key ? scenario : null : state?.desk ? { plan: state.desk.plan, capitalPlan: state.capitalPlan } : null;
  const decision = !pollBlocked && resolved && clock < resolved.plan.expiresAt ? resolved.plan : null;
  const activeCapitalPlan = decision ? resolved!.capitalPlan : null;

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

  const applySavedState = useCallback((val: unknown) => {
    if (!val || typeof val !== 'object') return;
    const maybeState = (val as { state?: BitgetKoruStateView }).state;
    const nextState = maybeState ?? ((val as BitgetKoruStateView).config ? (val as BitgetKoruStateView) : null);
    if (nextState) {
      commit(nextState);
      setConfigDraft(configToDraft(nextState.config));
      setConfigDirty(false);
    }
  }, [commit]);

  // 1. 刷新三所实时行情
  const onRefreshMarket = async () => {
    if (busyRef.current || stoppingRef.current) return;
    const generation = stopGeneration.current;
    setBusySync('refresh');
    setBanner(null);
    try {
      const next = await api<BitgetKoruStateView>(`${BASE}/refresh`, { body: {}, timeoutMs: 20_000 });
      if (!isAlive() || generation !== stopGeneration.current) return;
      if (next && typeof next === 'object') commit(next);
      setBanner({ tone: 'success', text: '已刷新 Bitget / Binance / OKX 三所盘口、资金费、档位与账户快照' });
    } catch (err) {
      if (generation === stopGeneration.current) handleError(err, '刷新三所行情失败');
    } finally {
      setBusySync(null);
    }
  };

  // 2a. 两步确认 · 第 1 步：保存条款（强制 confirmed: false）
  const onSaveDividendTerms = async () => {
    if (busyRef.current || !configDraft || !stateRef.current) return;
    const expectedRevision = configDraft.revision;
    const checked = buildSaveTermsPayload('placeholder', expectedRevision, configDraft.dividendTerms);
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusySync('save-terms');
    setBanner(null);
    try {
      const res = await submitDomainTrade<BitgetKoruStateView | { state?: BitgetKoruStateView }>(
        'exdiv-arb',
        'bg-config',
        requestId => {
          const built = buildSaveTermsPayload(requestId, expectedRevision, configDraft.dividendTerms);
          if ('error' in built) throw new Error(built.error);
          return writeTradeRequest(`${BASE}/config`, built.payload);
        },
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      clearPreviews();
      setTermsAckChecked(false);
      if (res.state === 'submitted' && isAlive()) {
        applySavedState(res.value);
      }
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: 'info',
          text: res.state === 'submitted'
            ? '已保存派息条款（confirmed: false）。请核对各项内容后勾选核实框并点击「核实并确认派息条款」。'
            : `已按原请求号核实条款保存回执（${res.state}）`,
        });
      }
    } catch (err) {
      handleError(err, '保存派息条款失败');
    } finally {
      setBusySync(null);
    }
  };

  // 2b. 两步确认 · 第 2 步：核实并确认派息条款（携带 expectedRevision、不变条款、confirmed: true 与 expectedTermsHash）
  const onConfirmDividendTerms = async () => {
    if (busyRef.current || !stateRef.current) return;
    const curConfig = stateRef.current.config;
    if (configDraft && isDividendTermsContentChanged(configDraft.dividendTerms, curConfig.dividendTerms)) {
      setBanner({ tone: 'warning', text: '条款有未保存修改：请先点击「保存条款」（confirmed: false），保存后再确认。' });
      return;
    }
    if (!termsAckChecked) {
      setBanner({ tone: 'warning', text: '请先勾选「我已逐项核实 Bitget 派息队列、快照时间与只减窗口条款」。' });
      return;
    }
    const checked = buildConfirmTermsPayload('placeholder', curConfig.revision, curConfig.dividendTerms, serverNow());
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusySync('confirm-terms');
    setBanner(null);
    try {
      const res = await submitDomainTrade<BitgetKoruStateView | { state?: BitgetKoruStateView }>(
        'exdiv-arb',
        'bg-config',
        requestId => {
          const built = buildConfirmTermsPayload(requestId, curConfig.revision, curConfig.dividendTerms, serverNow());
          if ('error' in built) throw new Error(built.error);
          return writeTradeRequest(`${BASE}/config`, built.payload);
        },
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      clearPreviews();
      setTermsAckChecked(false);
      if (res.state === 'submitted' && isAlive()) {
        applySavedState(res.value);
      }
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: res.state === 'submitted' ? 'success' : 'info',
          text: res.state === 'submitted'
            ? `已核实并确认派息条款（摘要 ${checked.expectedTermsHash}）`
            : `已按原请求号核实条款确认回执（${res.state}）`,
        });
      }
    } catch (err) {
      handleError(err, '核实并确认派息条款失败');
    } finally {
      setBusySync(null);
    }
  };

  // 2c. 保存配置（始终携带 expectedRevision；条款已变动时强制 confirmed: false，未变动时不动服务端确认状态）
  const onSaveConfig = async (overridePayload?: Record<string, unknown>) => {
    if (busyRef.current || !stateRef.current) return;
    const expectedRevision = configDraft?.revision ?? stateRef.current.config.revision;
    let payload: Record<string, unknown>;
    if (overridePayload) {
      payload = overridePayload;
    } else if (configDraft) {
      const serverTerms = stateRef.current.config.dividendTerms;
      const dtChanged = isDividendTermsContentChanged(configDraft.dividendTerms, serverTerms);
      const parsed = parseConfigDraft(configDraft, {
        includeDividendTerms: dtChanged,
        forceTermsUnconfirmed: dtChanged,
      });
      if ('error' in parsed) {
        setBanner({ tone: 'warning', text: parsed.error });
        return;
      }
      payload = { ...parsed.payload };
    } else {
      return;
    }
    setBusySync('save-config');
    setBanner(null);
    try {
      const res = await submitDomainTrade<BitgetKoruStateView | { state?: BitgetKoruStateView }>(
        'exdiv-arb',
        'bg-config',
        requestId => writeTradeRequest(`${BASE}/config`, {
          requestId,
          expectedRevision,
          ...payload,
        }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      clearPreviews();
      if (res.state === 'submitted' && isAlive()) {
        applySavedState(res.value);
      }
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: res.state === 'submitted' ? 'success' : 'info',
          text: res.state === 'submitted'
            ? '已保存 Bitget 50× 四腿配置（如修改了派息条款，请再点击「核实并确认派息条款」）'
            : `已按原请求号核实配置保存回执（${res.state}）`,
        });
      }
    } catch (err) {
      handleError(err, '保存配置失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSwitchCounterVenue = async (venue: CounterVenue) => {
    clearPreviews();
    setCalcVenue(venue);
    updateConfigDraft(prev => ({ ...prev, counterVenue: venue }));
    const cfg = stateRef.current?.config;
    if (!cfg || cfg.counterVenue === venue || configDirty) return;
    await onSaveConfig({ ...parseConfigOrKeepWithoutTerms(cfg), counterVenue: venue });
  };

  const onSwitchPoolFaultPolicy = async (policy: PoolFaultPolicy) => {
    clearPreviews();
    updateConfigDraft(prev => ({ ...prev, poolFaultPolicy: policy }));
    const cfg = stateRef.current?.config;
    if (!cfg || cfg.poolFaultPolicy === policy || configDirty) return;
    await onSaveConfig({ ...parseConfigOrKeepWithoutTerms(cfg), poolFaultPolicy: policy });
  };

  // 3. 预览四类动作（缓存精确 requestParams 供执行时原样透传）
  const onPreviewAction = async (
    action: 'open' | 'close' | 'rebalance' | 'repair',
    options?: { forceFullClose?: boolean; accountId?: string; repairMode?: RepairMode },
  ) => {
    if (busyRef.current || pollBlocked || stoppingRef.current || !state) return;
    clearPreviews();
    const increasing = action === 'open' || (action === 'repair' && (options?.repairMode ?? repairMode) === 'hedge_missing');
    if (increasing && configDirty) {
      setBanner({ tone: 'warning', text: '请保存配置或载入最新配置后再预览增仓。' });
      return;
    }
    if (action === 'close' && executionDirty) {
      setBanner({ tone: 'warning', text: '开平仓方式有未保存的修改，请保存或载入最新配置后再预览。' });
      return;
    }
    let body: Record<string, unknown> = {};
    if (action === 'open') {
      const cfg = state.config;
      const checked = validateOpenInput({
        ...openForm,
        counterVenue: cfg.counterVenue,
        sliceUsd: openForm.sliceUsd ?? String(cfg.defaultSliceUsd),
        hynixRatio: String(cfg.hynixRatio),
        hynixSplitMode: cfg.hynixSplitMode,
      });
      if ('error' in checked) {
        setBanner({ tone: 'warning', text: checked.error });
        return;
      }
      body = checked.payload;
    } else if (action === 'close') {
      const eff: CloseActionInput = {
        ...closeForm,
        ...(options?.forceFullClose ? { mode: 'full' as const } : {}),
        ...(options?.accountId !== undefined ? { targetAccountId: options.accountId } : {}),
      };
      if (options?.forceFullClose) setCloseFormState(eff);
      const checked = validateCloseInput(eff);
      if ('error' in checked) {
        setBanner({ tone: 'warning', text: checked.error });
        return;
      }
      body = checked.payload;
    } else if (action === 'rebalance') {
      const acct = options?.accountId ?? rebalanceAccountId;
      body = acct ? { accountId: acct } : {};
    } else {
      body = validateRepairInput(
        options?.repairMode ?? repairMode,
        options?.accountId ?? repairAccountId,
      ).payload;
    }

    if (action === 'open' || action === 'close') body = { ...body, ...executionPolicy(state.config) };
    if (body.accountId && !configuredAccounts.some(a => a.accountId === body.accountId)) {
      setBanner({ tone: 'warning', text: '所选账户已不可用，请重新选择账户。' });
      return;
    }
    setBusySync(`preview-${action}`);
    const generation = generationRef.current;
    setBanner(null);
    try {
      const preview = await api<BitgetKoruPreview>(`${BASE}/preview/${action}`, {
        body,
        timeoutMs: 20_000,
      });
      if (!isAlive()) return;
      if (generation !== generationRef.current || contextKey !== previewContextKey(stateRef.current)) {
        setBanner({ tone: 'warning', text: '参数或持仓已变化，请重新预览。' });
        return;
      }
      const mismatch = previewMismatch(action, body, preview, state.config);
      if (mismatch) {
        setBanner({ tone: 'warning', text: mismatch });
        return;
      }
      const local: LocalBitgetPreview = {
        ...preview,
        generation,
        contextKey,
        localExpiresAt: toLocalExpiresAt(preview),
        requestParams: { ...body },
      };
      setPreview(local);
      if (preview.blockers?.length) {
        setBanner({ tone: 'warning', text: `预览发现 ${preview.blockers.length} 项阻断：${preview.blockers.join('；')}` });
      }
    } catch (err) {
      handleError(err, `生成${ACTION_LABELS[action]}预览失败`);
    } finally {
      setBusySync(null);
    }
  };

  // 4. 确认执行四类动作（提交完整原参数 + previewId + requestDigest + expectedTermsHash + expectedTermsRevision）
  const onExecuteAction = async () => {
    if (busyRef.current || !preview) return;
    const { action } = preview;
    const stillValid = () => {
      const cur = stateRef.current;
      if (pollBlockedRef.current || stoppingRef.current || !cur) {
        setBanner({ tone: 'warning', text: '正在核对状态，请稍后再确认。' });
        return false;
      }
      if (generationRef.current !== preview.generation || preview.contextKey !== previewContextKey(cur)
        || preview.localExpiresAt <= Date.now()) {
        clearPreviews();
        setBanner({ tone: 'warning', text: '预览已失效，请核对最新参数和持仓后重新预览。' });
        return false;
      }
      if (!preview.l084Exempt && !dividendTermsGateStatus(cur.config.dividendTerms,
        configDraftRef.current?.dividendTerms, cur.risk.reduceOnlyWindowActive, serverNow()).canOpen) {
        clearPreviews();
        setBanner({ tone: 'warning', text: '当前派息条款不允许增仓，请核对快照时间、确认状态和只减窗口。' });
        return false;
      }
      return true;
    };
    if (!stillValid()) return;
    if (!preview.ok || !preview.legs.length || preview.blockers.length > 0) {
      setBanner({ tone: 'error', text: `预览存在阻断项，禁止提交：${preview.blockers.join('；')}` });
      return;
    }
    const op = action === 'open' ? 'bg-open' : action === 'close' ? 'bg-close' : action === 'rebalance' ? 'bg-rebalance' : 'bg-repair';
    setBusySync(`exec-${action}`);
    setBanner(null);
    try {
      const cadence = preview.parallel ? '各组独立' : `预计 ${preview.sliceCount} 批`;
      const batch = preview.sliceUsd && (preview.parallel || preview.sliceCount)
        ? `${cadence}，KORU 单边每批上限 $${preview.sliceUsd}，上批核清后等待 ${preview.intervalSec ?? stateRef.current?.config.sliceIntervalSec ?? 0} 秒。`
        : '';
      const scope = [...new Set(preview.legs.map(leg => `${leg.venue.toUpperCase()} ${leg.uidMasked ?? leg.accountId}`))].join('、');
      const ok = await confirm(
        `确认提交「${ACTION_LABELS[action]}」？账户为 ${scope}。${executionSummary(preview)}${batch}共 ${preview.legs.length} 条腿，KORU 总量 ${preview.totalKoruShares} 股（$${preview.totalKoruUsd.toFixed(2)}），海力士全部护盾委托名义合计 ${formatUsdAbs(preview.totalHynixUsd)}，预估手续费 ${formatUsdAbs(preview.estimatedFeeUsd)}。`,
        { title: `确认${ACTION_LABELS[action]}`, confirmLabel: '确认实盘提交', tone: action === 'close' ? 'default' : 'danger' },
      );
      if (!ok || !isAlive() || !stillValid()) return;
      const res = await submitDomainTrade<{ job?: BitgetKoruJob }>(
        'exdiv-arb',
        op,
        requestId => writeTradeRequest(
          `${BASE}/${action}`,
          buildExecutePayload(requestId, preview, preview.requestParams),
          { timeoutMs: 60_000 },
        ),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      clearPreviews();
      await refresh();
      if (!isAlive()) return;
      if (res.state === 'submitted') {
        const j = res.value?.job;
        const statusLabel = j ? (JOB_STATUS_LABELS[j.status] ?? j.status) : '已受理';
        setBanner({
          tone: j?.status === 'attention' ? 'warning' : j?.status === 'failed' ? 'error' : 'success',
          text: j?.message || `${ACTION_LABELS[action]}任务已受理（${statusLabel}）`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实受理状态，请核对下方任务与委托明细` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) {
        clearPreviews();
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
    // 手动刷新走独立 POST。急停后不允许其旧快照和提示覆盖重新核对的结果。
    stopGeneration.current += 1;
    setStoppingSync(true);
    clearPreviews();
    setBanner(null);
    try {
      const activeId = stateRef.current?.activeJob?.id;
      const sameTarget = (view: BitgetKoruStateView | null) =>
        isAlive() && view !== null && view.activeJob?.id === activeId;
      const res = await submitDomainTrade<{ job: BitgetKoruJob | null }>(
        'exdiv-arb',
        'bg-stop',
        requestId => writeTradeRequest(`${BASE}/stop`, {
          requestId,
          ...(activeId ? { jobId: activeId } : {}),
        }, { timeoutMs: 15_000 }),
        {
          accepts: r => Boolean(r && typeof r === 'object' && 'job' in r && (!activeId || r.job === null || r.job?.id === activeId)),
          stop: {
            // 首次点击直接停发。原号结果未知时，确认前后都要现读核对同一个任务。
            target: `bg-stop:${activeId ?? 'pending'}`,
            visible: () => sameTarget(stateRef.current),
            current: async () => {
              const latest = await api<BitgetKoruStateView>(`${BASE}/state`, { timeoutMs: 10_000 });
              return sameTarget(latest) && sameTarget(stateRef.current) && !latest.activeJob?.stopRequested;
            },
            confirm: originalId => confirm(scopedStopQuestion(originalId,
              activeId ? `确认再次停止任务 ${activeId} 的后续批次？` : '尚未显示任务编号，确认再次停止在途提交的后续批次？'), {
              title: '再次停止续批', confirmLabel: '确认再次停发', tone: 'danger',
            }),
          },
        },
      );
      if (res.state === 'cancelled') return;
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: 'warning',
          text: res.state === 'submitted'
            ? res.value.job
              ? `已发出停止续批指令，任务 ${res.value.job.id} 处于「${JOB_STATUS_LABELS[res.value.job.status]}」。请核对原号成交、撤余和剩余敞口。`
              : '当前没有可停止的任务。若提交仍在途中，请继续核对任务和委托状态。'
            : `已按原请求号 ${res.requestId} 核实停止指令，请核对最新任务状态。`,
        });
      }
    } catch (err) {
      handleError(err, '停止续批失败');
      if (isAlive()) void refresh();
    } finally {
      setStoppingSync(false);
    }
  };

  // 6. 原号核单
  const onReconcile = async () => {
    if (busyRef.current) return;
    setBusySync('reconcile');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ job?: BitgetKoruJob }>(
        'exdiv-arb',
        'bg-reconcile',
        requestId => writeTradeRequest(`${BASE}/reconcile`, {
          requestId,
        }, { timeoutMs: 30_000 }),
        { accepts: r => Boolean(r && typeof r === 'object') },
      );
      await refresh();
      if (isAlive()) {
        setBanner({
          tone: res.state === 'submitted' && res.value?.job?.status === 'attention' ? 'warning' : 'info',
          text: res.state === 'submitted'
            ? (res.value?.job?.message || '已完成原号核单，请核对下方持仓与委托状态')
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
  const onHandoff = async () => {
    if (busyRef.current || pollBlocked) return;
    const account = configuredAccounts.find(a => a.accountId === handoffAccountId);
    if (handoffAccountId && !account) {
      setBanner({ tone: 'warning', text: '交接账户已变化，请重新选择。' });
      return;
    }
    const checked = validateHandoffInput({
      mode: handoffMode,
      targetAccountId: handoffAccountId,
      conflictReviewId: account?.conflictReview?.id,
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
      const recording = handoffMode === 'record_conflict';
      const action = recording ? `仅登记以下原号由人工接管，继续隔离，不改动持仓归属。原号 ${account?.conflictReview?.orders.join('、')}`
        : '间隔至少 3 秒两次核对实仓和挂单，保留已有外仓，不认领新增仓位。';
      const ok = await confirm(
        `交接范围为${account ? `${account.venue.toUpperCase()} ${account.label}（${account.uidMasked ?? account.accountId}）` : '全部账户'}。方式为「${HANDOFF_MODE_LABELS[handoffMode]}」。${action}确认继续？`,
        { title: recording ? '确认登记冲突接管' : '确认 L233 双读人工交接', confirmLabel: '执行交接', tone: 'danger' },
      );
      if (!ok || !isAlive()) return;
      if (contextKey !== previewContextKey(stateRef.current) || pollBlockedRef.current) {
        setHandoffConfirmed(false);
        setBanner({ tone: 'warning', text: '账户或持仓状态已变化，请重新核对交接范围。' });
        return;
      }
      const res = await submitDomainTrade<{ job?: BitgetKoruJob }>(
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
            ? (res.value?.job?.message || '已完成 L233 双读人工交接')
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
  const onImportAccount = async (option: TradingAccountOption) => {
    const { venue, importId } = option;
    if (busyRef.current || pollBlocked || !state || state.ledgerBlocked || state.activeJob || (option.bound && !option.cleanupPending) || !importId) return;
    const name = venue === 'bitget' ? 'Bitget' : 'Binance';
    const current = state.accounts[venue];
    const replacing = current.status !== 'missing';
    const warning = option.cleanupPending ? '将重新核验当前绑定并清除上次未清除的原专用凭据。' : replacing
      ? `将替换四腿当前的 ${current.label}（UID ${current.uidMasked ?? '未知'}）${current.source === 'dedicated' ? '，并清除原专用凭据' : ''}。`
      : '';
    setBusySync(`import-${venue}`);
    try {
      const ok = await confirm(
        `${name} ${tradingAccountText(option)}。${warning}四腿将使用此交易账户，移除来源后无法继续使用。导入不会下单。`,
        { title: `从交易账户导入 ${name}`, confirmLabel: replacing ? '确认替换' : '确认导入', tone: replacing ? 'danger' : 'default' },
      );
      if (!ok || !isAlive()) return;
      const latest = stateRef.current;
      if (pollBlockedRef.current || latest?.ledgerBlocked || latest?.activeJob
        || !latest?.accounts.trading?.some(a => a.importId === importId && (!a.bound || a.cleanupPending))) {
        setBanner({ tone: 'warning', text: '账户信息已变化或过期，请核对后重新选择。' });
        return;
      }
      if (venue === 'bitget') clearBitgetSecrets();
      else clearBinanceSecrets();
      const payload = tradingImportPayload(option);
      const result = await credIdsRef.current.run(`bg-account-${venue}`, importId, requestId =>
        writeTradeRequest<BitgetKoruStateView>(`${BASE}/accounts/${venue}`, { requestId, ...payload }, { timeoutMs: 25_000 }));
      await refresh();
      if (isAlive()) setBanner(result.accounts.trading?.some(a => a.venue === venue && a.cleanupPending)
        ? { tone: 'warning', text: `${name} 交易账户已导入，原专用凭据未清除。请检查文件权限后重新导入。` }
        : { tone: 'success', text: `已核验并导入 ${name} 交易账户（UID ${option.uidMasked}）` });
    } catch (err) {
      handleError(err, `导入 ${name} 交易账户失败`);
    } finally {
      setBusySync(null);
    }
  };

  const confirmRotation = async (accountId: string | undefined, scope: string | undefined) => {
    if (!scope) return true;
    const ok = await confirm('该专户仍有未决委托。原样保存保留现有版本。若更换密钥，只能绑定原 UID 和原账户模式。请在交易所处理原单余量，再点“全部账户原号核单”只读复核旧单。', {
      title: '确认未决专户凭据', confirmLabel: '确认同户保存', tone: 'danger',
    });
    if (!ok || !isAlive()) return false;
    const current = stateRef.current?.accounts;
    if (pollBlockedRef.current || !current || ![current.bitget, current.binance, ...current.okx]
      .some(a => a.accountId === accountId && a.pendingReviewId === scope)) {
      setBanner({ tone: 'warning', text: '专户或未决委托已变化，请刷新核对后重新保存。' });
      return false;
    }
    return true;
  };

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
      source: 'dedicated' as const,
      label: bitgetLabel.trim() || 'Bitget 主号',
      apiKey: bitgetApiKey.trim(),
      apiSecret: bitgetApiSecret.trim(),
      passphrase: bitgetPassphrase,
      pendingReviewId: state?.accounts.bitget.pendingReviewId,
    };
    setBusySync('save-bitget');
    setBanner(null);
    try {
      if (!await confirmRotation(state?.accounts.bitget.accountId, payload.pendingReviewId)) return;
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
      source: 'dedicated' as const,
      label: binanceLabel.trim() || 'Binance 对手号',
      accountMode: binanceAccountMode,
      apiKey: binanceApiKey.trim(),
      apiSecret: binanceApiSecret.trim(),
      pendingReviewId: state?.accounts.binance.pendingReviewId,
    };
    setBusySync('save-binance');
    setBanner(null);
    try {
      if (!await confirmRotation(state?.accounts.binance.accountId, payload.pendingReviewId)) return;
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
      source: okxAddSource,
      label: okxAddLabel,
      apiKey: okxAddApiKey,
      apiSecret: okxAddApiSecret,
      passphrase: okxAddPassphrase,
      maxKoruSharesOverride: okxAddMaxKoruSharesOverride,
      maxHynixUsdOverride: okxAddMaxHynixUsdOverride,
    });
    if ('error' in checked) {
      setBanner({ tone: 'warning', text: checked.error });
      return false;
    }
    setBusySync('okx-add');
    setBanner(null);
    try {
      await credIdsRef.current.run('bg-okx-add', `${okxAddSource}:${okxAddLabel.trim()}:${okxAddApiKey.slice(-6)}`, requestId =>
        writeTradeRequest(`${BASE}/accounts/okx/add`, { requestId, ...checked.payload }, { timeoutMs: 25_000 }));
      clearOkxAddSecrets();
      setOkxAddLabel('');
      setOkxAddMaxKoruSharesOverride('');
      setOkxAddMaxHynixUsdOverride('');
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
      pendingReviewId: state?.accounts.okx.find(a => a.accountId === accountId)?.pendingReviewId,
    };
    setBusySync(`okx-rotate-${accountId}`);
    setBanner(null);
    try {
      if (!await confirmRotation(accountId, payload.pendingReviewId)) return false;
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
    maxKoruSharesOverride: string;
    maxHynixUsdOverride: string;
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
    executionDirty,
    termsContentDirty,
    termsAckChecked,
    setTermsAckChecked,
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
    activeCapitalPlan, decision, clock, calcTarget, setCalcTarget, calcHours, setCalcHours, calcError,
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
    preview,
    clearPreviews,
    configuredAccounts,
    snapshotValid,
    onRefreshMarket,
    onSaveDividendTerms,
    onConfirmDividendTerms,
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
    onImportAccount,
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
    okxAddSource,
    setOkxAddSource,
    okxAddLabel,
    setOkxAddLabel,
    okxAddApiKey,
    setOkxAddApiKey,
    okxAddApiSecret,
    setOkxAddApiSecret,
    okxAddPassphrase,
    setOkxAddPassphrase,
    okxAddMaxKoruSharesOverride,
    setOkxAddMaxKoruSharesOverride,
    okxAddMaxHynixUsdOverride,
    setOkxAddMaxHynixUsdOverride,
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

function parseConfigOrKeepWithoutTerms(cfg: BitgetKoruConfig): Omit<BitgetKoruConfig, 'revision' | 'updatedAt' | 'dividendTerms'> {
  const { revision: _r, updatedAt: _u, dividendTerms: _t, ...rest } = cfg;
  return rest;
}

export type BitgetKoruVm = ReturnType<typeof useBitgetKoru>;
