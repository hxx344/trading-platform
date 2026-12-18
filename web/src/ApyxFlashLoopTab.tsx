// Apyx「apyUSD 循环贷」页签（#/apyx/flash-loop，R3）：
// - 顶部 4 格实况 KPI（金库 Morpho 抵押/负债/LTV/HF、Morpho 流动与借贷利率、保守锚防周末陈旧 CR 与折价、WS/Builder/统计）
// - 通用无特征 MorphoLoopVault 金库绑定与极简冷钱包 Owner 操作台（profile.json 导入 + 本地逐字节核验 + 中性 Safe JSON）
// - ParaSwap V6.2 / Pendle V4 实时比价（附 Direct 只读参考基准）+ 单块原子执行控制 + 策略参数乐观锁表单（L089）
// - 活动持仓处置、UnlockReceipt 3–20 天只读凭证追踪表与单块交易/多 Builder 回执表 + 历史分页
// 严守 docs/frontend.md：禁止内联样式、禁止脚本与外链图标，全部沿用 tokens.css 与 .aster-desk .apyx-* 体系。
import {
  AlertTriangle,
  ChevronDown,
  ExternalLink,
  Layers,
  LoaderCircle,
  Lock,
  Pause,
  Play,
  RefreshCw,
  Route,
  Save,
  Search,
  Sliders,
  Square,
  Zap,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { ApyxLoopVaultPanel } from './ApyxLoopVaultPanel.tsx';
import { copyTextSafe, downloadJsonFile } from './apyx-browser-utils.ts';
import type { DeployedProfileFile, DeploySessionMemory } from './apyx-vault-deploy.ts';
import {
  clearFlashLoopBinding,
  flBrowserLiveStartBlocker,
  readFlashLoopBinding,
  sameFlAddress,
  saveFlashLoopBinding,
  subscribeFlashLoopBinding,
  type FlashLoopVaultBinding,
} from './apyx-flash-loop-binding.ts';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade } from './domain-trade-requests.ts';
import { AutoResumeCallout, runApyxDomainTrade, type ApyxDomainTradeOpts, type ApyxNotice } from './apyx-vault-shared.tsx';
import {
  fmtCompactUsd,
  fmtDateTime,
  fmtFractionPct,
  fmtRatio,
  fmtUsdPrice,
} from './apyx-form.ts';
import {
  applyFlashLoopDiscountLadderPresetToDraft,
  applyFlashLoopMarketPresetToDraft,
  applyFlashLoopMarketSwitchToDraft,
  APYX_FLASH_LOOP_BASE,
  computeRemainingShortQty,
  computeRouteSlippageBps,
  computeUnlockReceiptFeeInfo,
  createNextLadderRungDraft,
  DEFAULT_FLASH_LOOP_BUILDERS,
  etherscanTxUrl,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS,
  FLASH_LOOP_MARKET_LABELS,
  FLASH_LOOP_POS_STATUS_LABELS,
  FLASH_LOOP_POS_STATUS_TONES,
  FLASH_LOOP_ROUTER_LABELS,
  FLASH_LOOP_ROUTER_SHORT,
  FLASH_LOOP_STATUS_LABELS,
  FLASH_LOOP_STATUS_TONES,
  FLASH_LOOP_SUBMIT_LABELS,
  FLASH_LOOP_TX_KIND_LABELS,
  getFlashLoopMinDiscountMin,
  FLASH_LOOP_TX_STATUS_LABELS,
  FLASH_LOOP_TX_STATUS_TONES,
  FLASH_LOOP_WATCHER_LABELS,
  FLASH_LOOP_WATCHER_TONES,
  flashLoopAdvancedDraftError,
  flashLoopConfigToDraft,
  flashLoopDeLoopBlocker,
  flashLoopDeLoopConfirmText,
  flashLoopEmergencyPauseConfirmText,
  flashLoopLiveStartBlocker,
  flashLoopLiveStartConfirmText,
  flashLoopLiveTestCloseBlocker,
  flashLoopLiveTestCloseConfirmText,
  flashLoopLiveTestOpenBlocker,
  flashLoopLiveTestOpenConfirmText,
  flashLoopManualTriggerConfirmText,
  flashLoopResetRevertsConfirmText,
  format1e8,
  formatBuilderHosts,
  formatFlashLoopSmallAmount,
  formatHealthFactor1e4,
  formatLtvBps,
  formatRawToken,
  hasFlashLoopLiveToClose,
  parseBuilderSummaryBadge,
  parseOptionalFiniteNumber,
  previewFlashLoopLeverage,
  rawLoanToNumber,
  rawToBigInt,
  rawToString,
  resolveActiveFlashLoopMarket,
  shortHex,
  validateFlashLoopConfigDraft,
  type FlashLoopConfigDraft,
  type FlashLoopHistoryView,
  type FlashLoopLiveTestCloseMode,
  type FlashLoopLiveTestPreview,
  type FlashLoopMarketKey,
  type FlashLoopMode,
  type FlashLoopQuoteSnapshot,
  type FlashLoopRouterPreference,
  type FlashLoopStateView,
  type FlashLoopSubmitMode,
} from './apyx-flash-loop-form.ts';
import { Callout, TableEmpty } from './StateViews.tsx';

export interface ApyxFlashLoopTabProps {
  state: FlashLoopStateView;
  liveError: string | null;
  otherModuleOperators?: readonly (string | null | undefined)[];
  deploySession?: DeploySessionMemory;
  onDeploySessionChange?: Dispatch<SetStateAction<DeploySessionMemory>>;
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
}

// ---- 主组件：ApyxFlashLoopTab ----

export function ApyxFlashLoopTab({
  state,
  liveError,
  otherModuleOperators = [],
  deploySession,
  onDeploySessionChange,
  onRefresh,
  onCommit,
  onExpired,
}: ApyxFlashLoopTabProps) {
  const dialog = useDialogGuard();
  const stateRef = useRef(state);
  stateRef.current = state;
  const liveErrorRef = useRef(liveError);
  liveErrorRef.current = liveError;

  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef<string | null>(null);
  const setBusySync = (next: string | null) => {
    busyRef.current = next;
    setBusy(next);
  };
  const [notice, setNotice] = useState<ApyxNotice | null>(null);
  const [deployedProfile, setDeployedProfile] = useState<DeployedProfileFile | null>(null);
  const [dismissedAutoResumeAt, setDismissedAutoResumeAt] = useState<number | null>(null);

  // 本机 5 元组绑定态与纯本机应急恢复态（均提升至 key={JSON.stringify(binding)} 之上的父组件，防止保存绑定重挂载时冲掉应急态；订阅跨标签页同步 P2-8）
  const [binding, setBinding] = useState<FlashLoopVaultBinding | null>(readFlashLoopBinding);
  const bindingRef = useRef(binding);
  bindingRef.current = binding;
  const [forceOfflineConsole, setForceOfflineConsole] = useState(false);
  const forceOfflineConsoleRef = useRef(false);
  forceOfflineConsoleRef.current = forceOfflineConsole;
  useEffect(() => subscribeFlashLoopBinding(setBinding), []);
  useEffect(() => {
    if (!binding) setForceOfflineConsole(false);
  }, [binding]);
  const rememberBinding = (pin: FlashLoopVaultBinding, options?: { offlineEmergency?: boolean }) => {
    saveFlashLoopBinding(pin);
    setBinding(pin);
    if (options?.offlineEmergency !== undefined) {
      setForceOfflineConsole(options.offlineEmergency);
    }
  };
  const clearBinding = () => {
    clearFlashLoopBinding();
    setBinding(null);
    setForceOfflineConsole(false);
  };

  // 三路实时比价状态
  const [quoteDirection, setQuoteDirection] = useState<'open' | 'close'>('open');
  const [quoteEquityUsdc, setQuoteEquityUsdc] = useState(() => String(state.config.equityPerTradeUsdc));
  const [quoteWithdrawApy, setQuoteWithdrawApy] = useState('');
  const [quoteRouterPref, setQuoteRouterPref] = useState<FlashLoopRouterPreference>(state.config.routerPreference);
  const [quoteResult, setQuoteResult] = useState<FlashLoopQuoteSnapshot | null>(state.latestQuote);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState<string | null>(null);
  const quoteAbortRef = useRef<AbortController | null>(null);
  const prevVaultAddrRef = useRef<string | null>(state.wallet.vaultAddress);

  // 手动触发参数
  const [manualEquityUsdc, setManualEquityUsdc] = useState(() => String(state.config.equityPerTradeUsdc));
  const [manualRouterPref, setManualRouterPref] = useState<FlashLoopRouterPreference>(state.config.routerPreference);

  // 主网实盘试单（开仓 / 平仓闭环）
  const liveTestCardRef = useRef<HTMLElement | null>(null);
  const [liveTestTab, setLiveTestTab] = useState<'open' | 'close'>('open');
  const [liveTestOpenEquity, setLiveTestOpenEquity] = useState('25');
  const [liveTestOpenRouter, setLiveTestOpenRouter] = useState<FlashLoopRouterPreference>(state.config.routerPreference);
  const [liveTestOpenPreview, setLiveTestOpenPreview] = useState<{ key: string; data: FlashLoopLiveTestPreview } | null>(null);
  const [liveTestOpenLoading, setLiveTestOpenLoading] = useState(false);
  const [liveTestOpenError, setLiveTestOpenError] = useState<string | null>(null);
  const liveTestOpenAbortRef = useRef<AbortController | null>(null);

  const [liveTestCloseMode, setLiveTestCloseMode] = useState<FlashLoopLiveTestCloseMode>('all');
  const [liveTestClosePosId, setLiveTestClosePosId] = useState('');
  const [liveTestCloseRouter, setLiveTestCloseRouter] = useState<FlashLoopRouterPreference>('auto');
  const [liveTestCustomWithdrawApy, setLiveTestCustomWithdrawApy] = useState('');
  const [liveTestCustomRepayShares, setLiveTestCustomRepayShares] = useState('');
  const [liveTestClosePreview, setLiveTestClosePreview] = useState<{ key: string; data: FlashLoopLiveTestPreview } | null>(null);
  const [liveTestCloseLoading, setLiveTestCloseLoading] = useState(false);
  const [liveTestCloseError, setLiveTestCloseError] = useState<string | null>(null);
  const liveTestCloseAbortRef = useRef<AbortController | null>(null);
  const liveTestActionLockRef = useRef(false);
  const [liveTestActionBusy, setLiveTestActionBusy] = useState(false);
  const unmountAbortRef = useRef<AbortController | null>(null);

  // 策略配置草稿（L089 乐观锁防后台轮询覆盖）
  const [draftState, setDraftState] = useState<{ rev: number; dirty: boolean; draft: FlashLoopConfigDraft }>(() => ({
    rev: state.revision,
    dirty: false,
    draft: flashLoopConfigToDraft(state.config),
  }));
  const editSeqRef = useRef(0);

  // UnlockReceipt 链上追踪输入
  const [trackTokenId, setTrackTokenId] = useState('');
  const [trackLoading, setTrackLoading] = useState(false);
  const trackLoadingRef = useRef(false);

  // 历史记录按需加载
  const [historyMode, setHistoryMode] = useState<'all' | FlashLoopMode>('all');
  const [historyData, setHistoryData] = useState<FlashLoopHistoryView | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const historyAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    setDraftState(prev => {
      if (prev.dirty || prev.rev >= state.revision) return prev;
      return { rev: state.revision, dirty: false, draft: flashLoopConfigToDraft(state.config) };
    });
  }, [state.revision, state.config]);

  useEffect(() => {
    if (prevVaultAddrRef.current !== state.wallet.vaultAddress) {
      prevVaultAddrRef.current = state.wallet.vaultAddress;
      quoteAbortRef.current?.abort();
      quoteAbortRef.current = null;
      liveTestOpenAbortRef.current?.abort();
      liveTestOpenAbortRef.current = null;
      liveTestCloseAbortRef.current?.abort();
      liveTestCloseAbortRef.current = null;
      setQuoteLoading(false);
      setQuoteResult(state.latestQuote);
      setQuoteError(null);
      setLiveTestOpenLoading(false);
      setLiveTestOpenPreview(null);
      setLiveTestOpenError(null);
      setLiveTestCloseLoading(false);
      setLiveTestClosePreview(null);
      setLiveTestCloseError(null);
      return;
    }
    if (state.latestQuote && (!quoteResult || state.latestQuote.quotedAt > quoteResult.quotedAt)) {
      setQuoteResult(state.latestQuote);
    }
  }, [state.wallet.vaultAddress, state.latestQuote]);

  useEffect(() => {
    const ctrl = new AbortController();
    unmountAbortRef.current = ctrl;
    return () => {
      ctrl.abort();
      quoteAbortRef.current?.abort();
      liveTestOpenAbortRef.current?.abort();
      liveTestCloseAbortRef.current?.abort();
      historyAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (
      liveTestClosePosId
      && !state.activePositions.some(p => p.mode === 'live' && p.status !== 'closed' && p.id === liveTestClosePosId)
    ) {
      setLiveTestClosePosId('');
    }
  }, [liveTestClosePosId, state.activePositions]);

  const mutateDraft = (
    update: Partial<FlashLoopConfigDraft> | ((prev: FlashLoopConfigDraft) => FlashLoopConfigDraft),
  ) => {
    editSeqRef.current += 1;
    setDraftState(prev => ({
      ...prev,
      dirty: true,
      draft: typeof update === 'function' ? update(prev.draft) : { ...prev.draft, ...update },
    }));
  };

  const handleApiError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

  const runTrade = (opts: {
    busyKey: string;
    op: string;
    path: `/api/${string}`;
    body: (requestId: string) => unknown;
    timeoutMs: number;
    tradeOpts: ApyxDomainTradeOpts<FlashLoopStateView>;
    onSubmitted?: (value: FlashLoopStateView) => ApyxNotice | void | Promise<ApyxNotice | void>;
    onRecovered?: (requestId: string) => Promise<void> | void;
    errorFallback: string;
  }) => runApyxDomainTrade<FlashLoopStateView, string | null>({
    idleBusy: null,
    setBusySync,
    setNotice,
    onExpired,
    onRefresh,
    onCommit,
    ...opts,
  });

  // ---- 三路实时比价预览 ----
  const handleQuote = async () => {
    quoteAbortRef.current?.abort();
    const ctrl = new AbortController();
    quoteAbortRef.current = ctrl;
    setQuoteLoading(true);
    setQuoteError(null);
    try {
      const body: Record<string, unknown> = {
        direction: quoteDirection,
        routerPreference: quoteRouterPref,
      };
      if (quoteDirection === 'open') {
        const eq = Number(quoteEquityUsdc.trim());
        if (!Number.isFinite(eq) || eq <= 0) {
          throw new Error('请输入有效的开仓自有本金（USDC）');
        }
        body.equityUsdc = eq;
      } else {
        const wApy = quoteWithdrawApy.trim();
        if (wApy) body.withdrawApy = wApy;
      }
      const res = await api<FlashLoopQuoteSnapshot>(`${APYX_FLASH_LOOP_BASE}/quote`, {
        body,
        timeoutMs: 18_000,
        signal: ctrl.signal,
      });
      if (!ctrl.signal.aborted) {
        setQuoteResult(res);
      }
    } catch (error) {
      if (ctrl.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setQuoteError(error instanceof Error ? error.message : '三路实时比价失败');
    } finally {
      if (quoteAbortRef.current === ctrl) {
        quoteAbortRef.current = null;
        setQuoteLoading(false);
      }
    }
  };

  // ---- 启动观察/实盘模式 ----
  const handleStart = async (mode: FlashLoopMode) => {
    if (busyRef.current) return;
    if (mode === 'live') {
      const snap = stateRef.current;
      const blocker = forceOfflineConsoleRef.current
        ? '当前处于纯本机应急恢复模式，严禁启动实盘'
        : flBrowserLiveStartBlocker(snap.wallet, bindingRef.current, flashLoopLiveStartBlocker(snap, liveErrorRef.current));
      if (blocker) {
        setNotice({ tone: 'warning', text: blocker });
        return;
      }
      const snapRev = snap.revision;
      const snapVault = snap.wallet.vaultAddress;
      const snapOp = snap.wallet.operatorAddress;
      const snapOwner = snap.wallet.onchain?.vaultState?.owner ?? null;
      const snapPaused = snap.wallet.onchain?.vaultState?.paused ?? null;
      const snapBinAcc = snap.binance.account;
      const snapStatus = snap.status;
      const snapHalt = snap.haltReason;

      const ok = await dialog.confirm(flashLoopLiveStartConfirmText(snap), {
        title: '确认启动 apyUSD 单块原子循环贷实盘模式',
        confirmLabel: '确认启动实盘',
        cancelLabel: '取消',
        tone: 'danger',
      });
      if (!ok || !dialog.isAlive() || busyRef.current) return;
      const cur = stateRef.current;
      const afterBlocker = forceOfflineConsoleRef.current
        ? '当前处于纯本机应急恢复模式，严禁启动实盘'
        : flBrowserLiveStartBlocker(cur.wallet, bindingRef.current, flashLoopLiveStartBlocker(cur, liveErrorRef.current));
      if (afterBlocker) {
        setNotice({ tone: 'warning', text: `确认期间实盘条件已变化：${afterBlocker}` });
        return;
      }
      if (
        cur.revision !== snapRev
        || cur.wallet.vaultAddress !== snapVault
        || cur.wallet.operatorAddress !== snapOp
        || (cur.wallet.onchain?.vaultState?.owner ?? null) !== snapOwner
        || (cur.wallet.onchain?.vaultState?.paused ?? null) !== snapPaused
        || cur.binance.account !== snapBinAcc
        || cur.status !== snapStatus
        || cur.haltReason !== snapHalt
      ) {
        setNotice({ tone: 'warning', text: '确认期间配置、金库状态、对冲账户或运行态已变更，已中止启动，请重新核对' });
        return;
      }
      await runTrade({
        busyKey: 'start-live',
        op: 'fl-start',
        path: `${APYX_FLASH_LOOP_BASE}/start`,
        body: requestId => ({
          requestId,
          mode: 'live',
          expectedRevision: snapRev,
          ...(snapVault ? { confirmWallet: snapVault } : {}),
          ...(snapBinAcc ? { confirmBinanceAccount: snapBinAcc } : {}),
        }),
        timeoutMs: 30_000,
        tradeOpts: { accepts: reply => reply.status === 'running' && reply.mode === 'live' },
        onSubmitted: () => ({ tone: 'info', text: '已启动循环贷实盘模式' }),
        errorFallback: '启动循环贷实盘失败',
      });
      return;
    }

    await runTrade({
      busyKey: 'start-observe',
      op: 'fl-start',
      path: `${APYX_FLASH_LOOP_BASE}/start`,
      body: requestId => ({ requestId, mode: 'observe', expectedRevision: stateRef.current.revision }),
      timeoutMs: 20_000,
      tradeOpts: { accepts: reply => reply.status === 'running' && reply.mode === 'observe' },
      onSubmitted: () => ({ tone: 'info', text: '已启动循环贷观察模式（只读链上数据并模拟演练，不发主网交易）' }),
      errorFallback: '启动观察模式失败',
    });
  };

  // ---- 会话绑定暂停 / 停止 ----
  const handleScopedControl = async (action: 'pause' | 'stop') => {
    if (busyRef.current) return;
    const expectedSessionId = stateRef.current.sessionId;
    if (!expectedSessionId) {
      setNotice({ tone: 'warning', text: '当前无活动循环贷会话' });
      return;
    }
    const opName = action === 'pause' ? 'fl-pause' : 'fl-stop';
    const title = action === 'pause' ? '暂停循环贷新开仓' : '停止循环贷会话';
    const q = action === 'pause'
      ? '确认暂停自动新开单块循环贷？（已持有的 Morpho 杠杆仓位与紧急减仓护栏仍继续监控）'
      : '确认停止当前 apyUSD 循环贷会话并断开 WS 块监听？';

    await runTrade({
      busyKey: opName,
      op: opName,
      path: `${APYX_FLASH_LOOP_BASE}/${action}`,
      body: requestId => ({ requestId, expectedSessionId }),
      timeoutMs: 20_000,
      tradeOpts: {
        accepts: reply => action === 'pause' ? reply.status === 'paused' : reply.status === 'stopped',
        stop: {
          target: `${opName}:${expectedSessionId}`,
          current: async () => {
            const latest = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, { timeoutMs: 12_000 });
            if (!dialog.isAlive() || latest.sessionId !== expectedSessionId) return false;
            return action === 'pause'
              ? latest.status === 'running'
              : (latest.status === 'running' || latest.status === 'paused');
          },
          visible: () => dialog.isAlive(),
          confirmFirst: true,
          confirm: originalId => dialog.confirm(scopedStopQuestion(originalId, q), {
            title,
            confirmLabel: action === 'pause' ? '确认暂停' : '确认停止',
            cancelLabel: '取消',
          }),
        },
      },
      onSubmitted: () => ({ tone: 'info', text: `${title}已生效` }),
      errorFallback: `${title}失败`,
    });
  };

  // ---- 手动单块触发接针 ----
  const handleManualTrigger = async () => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const vaultAddr = snap.wallet.vaultAddress;
    if (!snap.sessionId || snap.status !== 'running') {
      setNotice({ tone: 'warning', text: '请先启动观察或实盘会话' });
      return;
    }
    const confirmWallet = snap.mode === 'observe' ? 'observe' : vaultAddr;
    if (!confirmWallet) {
      setNotice({ tone: 'warning', text: '尚未绑定循环贷金库' });
      return;
    }
    const eq = Number(manualEquityUsdc.trim());
    if (!Number.isFinite(eq) || eq < 100 || eq > 1_000_000) {
      setNotice({ tone: 'error', text: `手动触发自有本金须介于 100 与 1,000,000 ${loanSymbol} 之间` });
      return;
    }
    const snapSession = snap.sessionId;
    const snapMode = snap.mode;

    const ok = await dialog.confirm(flashLoopManualTriggerConfirmText(snap, eq, manualRouterPref), {
      title: snapMode === 'live' ? '确认手动单块循环贷开仓（实盘）' : '确认手动单块循环贷演练（观察）',
      confirmLabel: snapMode === 'live' ? '确认实盘单块执行' : '确认观察演练',
      cancelLabel: '取消',
      tone: snapMode === 'live' ? 'danger' : 'default',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const cur = stateRef.current;
    if (cur.sessionId !== snapSession || cur.mode !== snapMode || cur.wallet.vaultAddress !== vaultAddr || cur.status !== 'running') {
      setNotice({ tone: 'warning', text: '确认期间会话、模式或金库已变更，已中止触发，请重新核对' });
      return;
    }
    const preTxIds = new Set(cur.recentTxs.map(t => t.id));
    const preTxHashes = new Set(cur.recentTxs.map(t => t.txHash).filter((h): h is string => Boolean(h)));
    const prePosIds = new Set(cur.activePositions.map(p => p.id));
    const preTotalOpens = cur.stats.totalOpens;

    await runTrade({
      busyKey: 'fl-trigger',
      op: 'fl-trigger',
      path: `${APYX_FLASH_LOOP_BASE}/trigger`,
      body: requestId => ({
        requestId,
        expectedSessionId: snapSession,
        confirmWallet,
        routerPreference: manualRouterPref,
        equityUsdc: eq,
      }),
      timeoutMs: 45_000,
      tradeOpts: {
        accepts: reply =>
          reply.recentTxs.some(tx => tx.kind === 'open' && !preTxIds.has(tx.id) && (!tx.txHash || !preTxHashes.has(tx.txHash)))
          || reply.activePositions.some(p => !prePosIds.has(p.id))
          || reply.stats.totalOpens > preTotalOpens,
      },
      onSubmitted: () => ({ tone: 'info', text: '手动开仓已受理，请查看下方持仓与执行回执' }),
      errorFallback: '手动单块循环贷触发失败',
    });
  };

  // ---- 手动单块平仓 executeDeLoop / 仅平空单 ----
  const handleManualDeLoop = async (opts: {
    positionId?: string;
    closeAll?: boolean;
    forceCloseShortOnly?: boolean;
    routerPreference?: FlashLoopRouterPreference;
  }) => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const snapVaultAddr = snap.wallet.vaultAddress;
    const snapSessionId = snap.sessionId;
    const snapMode = snap.mode;
    const snapPos = opts.positionId
      ? snap.activePositions.find(p => p.id === opts.positionId && p.status !== 'closed') ?? null
      : null;
    if (opts.positionId && !snapPos) {
      setNotice({ tone: 'warning', text: '目标循环贷仓位已关闭或不存在，请刷新状态' });
      return;
    }
    const snapBlocker = flashLoopDeLoopBlocker(snap, opts);
    if (snapBlocker) {
      setNotice({ tone: 'warning', text: snapBlocker });
      return;
    }
    const snapHasLiveToClose = hasFlashLoopLiveToClose(snap);
    const effectiveMode: FlashLoopMode = snapPos
      ? snapPos.mode
      : (snapMode === 'live' || snapHasLiveToClose ? 'live' : 'observe');
    // 硬防线：观察模式固定传 'observe'，即便窗口期出现实盘仓后端也会因 confirmWallet !== vaultAddr 409 拒单
    const snapConfirmWallet = effectiveMode === 'observe' ? 'observe' : snapVaultAddr;
    if (!snapConfirmWallet) {
      setNotice({ tone: 'warning', text: '尚未绑定循环贷金库' });
      return;
    }
    const snapPosStatus = snapPos?.status ?? null;
    const snapPosMode = snapPos?.mode ?? null;
    const snapPosUnwound = snapPos?.unwoundHedgeQty ?? null;
    const snapActiveSummary = snap.activePositions
      .map(p => `${p.id}:${p.mode}:${p.status}:${p.unwoundHedgeQty}`)
      .sort()
      .join('|');
    const snapOnchainCollateral = rawToString(snap.wallet.onchain?.positionState?.collateral);
    const snapOnchainBorrowShares = rawToString(snap.wallet.onchain?.positionState?.borrowShares);

    const ok = await dialog.confirm(flashLoopDeLoopConfirmText(snap, { ...opts, targetMode: effectiveMode }), {
      title: opts.forceCloseShortOnly
        ? `确认仅平清 Binance STRCUSDT 空单（${effectiveMode === 'live' ? '实盘' : '观察'}）`
        : `确认单块零闪电贷平仓 executeDeLoop（${effectiveMode === 'live' ? '实盘' : '观察'}）`,
      confirmLabel: opts.forceCloseShortOnly ? '确认平空单' : '确认单块平仓',
      cancelLabel: '取消',
      tone: effectiveMode === 'live' ? 'danger' : 'default',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;

    setBusySync('fl-deloop');
    setNotice(null);
    try {
      // 确认后向服务端重新拉取权威快照，防止确认期间会话/模式/金库/活跃仓位或链上抵押借债漂移
      const cur = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, { timeoutMs: 12_000 });
      if (!dialog.isAlive()) return;
      onCommit?.(cur);
      const curBlocker = flashLoopDeLoopBlocker(cur, opts);
      if (curBlocker) {
        setNotice({ tone: 'warning', text: curBlocker });
        return;
      }
      const curHasLiveToClose = hasFlashLoopLiveToClose(cur);
      if (
        cur.wallet.vaultAddress !== snapVaultAddr
        || cur.sessionId !== snapSessionId
        || cur.mode !== snapMode
        || curHasLiveToClose !== snapHasLiveToClose
      ) {
        setNotice({ tone: 'warning', text: '确认期间金库、运行会话、模式或实盘持仓状态已变化，已中止平仓，请重新核对' });
        return;
      }
      if (opts.positionId) {
        const curPos = cur.activePositions.find(p => p.id === opts.positionId && p.status !== 'closed');
        if (
          !curPos
          || curPos.status !== snapPosStatus
          || curPos.mode !== snapPosMode
          || curPos.unwoundHedgeQty !== snapPosUnwound
        ) {
          setNotice({ tone: 'warning', text: '确认期间目标持仓状态或空单已变化，已中止平仓，请重新核对' });
          return;
        }
      }
      if (opts.closeAll) {
        const curActiveSummary = cur.activePositions
          .map(p => `${p.id}:${p.mode}:${p.status}:${p.unwoundHedgeQty}`)
          .sort()
          .join('|');
        const curOnchainCollateral = rawToString(cur.wallet.onchain?.positionState?.collateral);
        const curOnchainBorrowShares = rawToString(cur.wallet.onchain?.positionState?.borrowShares);
        if (
          curActiveSummary !== snapActiveSummary
          || curOnchainCollateral !== snapOnchainCollateral
          || curOnchainBorrowShares !== snapOnchainBorrowShares
        ) {
          setNotice({ tone: 'warning', text: '确认期间活跃仓位集合或链上抵押/借债份额已变化，已中止全平，请重新核对' });
          return;
        }
      }
      const preTxIds = new Set(cur.recentTxs.map(t => t.id));
      const preTxHashes = new Set(cur.recentTxs.map(t => t.txHash).filter((h): h is string => Boolean(h)));
      const preTotalDeLoops = cur.stats.totalDeLoops;
      const preActiveLen = cur.activePositions.length;

      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-deloop',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/deloop`), {
          body: {
            requestId,
            confirmWallet: snapConfirmWallet,
            ...(snapSessionId ? { expectedSessionId: snapSessionId } : {}),
            ...(opts.positionId ? { positionId: opts.positionId } : {}),
            ...(opts.closeAll ? { closeAll: true } : {}),
            ...(opts.routerPreference ? { routerPreference: opts.routerPreference } : {}),
            ...(opts.forceCloseShortOnly ? { forceCloseShortOnly: true } : {}),
          },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply => {
            if (opts.forceCloseShortOnly) {
              if (opts.positionId) {
                const after = reply.activePositions.find(p => p.id === opts.positionId);
                return !after || after.unwoundHedgeQty !== snapPosUnwound || after.status !== snapPosStatus;
              }
              return reply.activePositions.length < preActiveLen;
            }
            if (
              reply.recentTxs.some(tx => tx.kind === 'deloop' && !preTxIds.has(tx.id) && (!tx.txHash || !preTxHashes.has(tx.txHash)))
              || reply.stats.totalDeLoops > preTotalDeLoops
            ) {
              return true;
            }
            if (opts.positionId) {
              const after = reply.activePositions.find(p => p.id === opts.positionId);
              return !after || after.status !== snapPosStatus;
            }
            return reply.activePositions.length < preActiveLen;
          },
        },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: opts.forceCloseShortOnly ? '仅平空单请求已受理' : '平仓已受理，请查看回执与持仓' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '单块平仓请求失败');
    } finally {
      setBusySync(null);
    }
  };

  // ---- 主网实盘试单：只读预检 + 开仓 / 平仓执行 ----
  const getUnmountSignal = (): AbortSignal => {
    if (!unmountAbortRef.current || unmountAbortRef.current.signal.aborted) {
      unmountAbortRef.current = new AbortController();
    }
    return unmountAbortRef.current.signal;
  };
  const abortOpenPreview = () => {
    if (liveTestOpenAbortRef.current) {
      liveTestOpenAbortRef.current.abort();
      liveTestOpenAbortRef.current = null;
      setLiveTestOpenLoading(false);
    }
  };
  const abortClosePreview = () => {
    if (liveTestCloseAbortRef.current) {
      liveTestCloseAbortRef.current.abort();
      liveTestCloseAbortRef.current = null;
      setLiveTestCloseLoading(false);
    }
  };
  const buildLivePositionsDigest = (s: FlashLoopStateView): string =>
    s.activePositions
      .filter(p => p.mode === 'live' && p.status !== 'closed')
      .map(p => `${p.id}:${p.status}:${p.hedgeQty}:${p.unwoundHedgeQty}:${p.collateralApyRaw}:${p.closedCollateralApyRaw}`)
      .join(',');

  const buildOpenPreviewKey = (
    s: FlashLoopStateView,
    equityStr: string,
    router: FlashLoopRouterPreference,
  ): string => {
    const vsLocal = s.wallet.onchain?.vaultState;
    return [
      s.wallet.vaultAddress ?? '',
      String(s.revision),
      s.binance.account ?? '',
      rawToString(vsLocal?.maxEquityPerTx) ?? '',
      rawToString(vsLocal?.maxBuyPrice) ?? '',
      String(vsLocal?.maxLtvBps ?? ''),
      equityStr,
      router,
    ].join('|');
  };
  const buildClosePreviewKey = (
    s: FlashLoopStateView,
    mode: FlashLoopLiveTestCloseMode,
    posId: string,
    router: FlashLoopRouterPreference,
    withdrawApyStr: string,
    repaySharesStr: string,
  ): string => {
    const vsLocal = s.wallet.onchain?.vaultState;
    return [
      s.wallet.vaultAddress ?? '',
      String(s.revision),
      String(vsLocal?.paused ?? ''),
      String(vsLocal?.allowOperatorDeLoop ?? ''),
      rawToString(vsLocal?.minSellPrice) ?? '',
      String(vsLocal?.maxLtvBps ?? ''),
      buildLivePositionsDigest(s),
      mode,
      posId,
      router,
      withdrawApyStr,
      repaySharesStr,
    ].join('|');
  };

  const liveTestOpenEquityNum = Number(liveTestOpenEquity.trim());
  const liveTestOpenKey = buildOpenPreviewKey(state, liveTestOpenEquity.trim(), liveTestOpenRouter);
  const liveTestCloseKey = buildClosePreviewKey(
    state,
    liveTestCloseMode,
    liveTestClosePosId,
    liveTestCloseRouter,
    liveTestCustomWithdrawApy.trim(),
    liveTestCustomRepayShares.trim(),
  );

  const fetchLiveTestOpenPreview = async (
    fromAction = false,
  ): Promise<{ preview: FlashLoopLiveTestPreview; syncedState: FlashLoopStateView | null } | null> => {
    if (!fromAction && liveTestActionLockRef.current) return null;
    const B = FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS;
    const equityStr = liveTestOpenEquity.trim();
    const router = liveTestOpenRouter;
    const eq = Number(equityStr);
    if (!Number.isFinite(eq) || eq < B.min || eq > B.max) {
      setLiveTestOpenError(`试单自有本金须介于 ${B.min} 与 ${B.max} ${loanSymbol} 之间`);
      return null;
    }
    liveTestOpenAbortRef.current?.abort();
    const ctrl = new AbortController();
    liveTestOpenAbortRef.current = ctrl;
    setLiveTestOpenLoading(true);
    setLiveTestOpenError(null);
    try {
      const res = await api<FlashLoopLiveTestPreview>(`${APYX_FLASH_LOOP_BASE}/live-test/preview`, {
        body: {
          direction: 'open',
          equityUsdc: eq,
          routerPreference: router,
        },
        timeoutMs: 20_000,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return null;
      let syncedState: FlashLoopStateView | null = null;
      try {
        syncedState = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
          timeoutMs: 12_000,
          signal: ctrl.signal,
        });
      } catch (syncErr) {
        if (ctrl.signal.aborted) return null;
        if (syncErr instanceof ApiError && syncErr.status === 401) { onExpired(); return null; }
      }
      if (ctrl.signal.aborted) return null;
      if (syncedState) {
        onCommit?.(syncedState);
        setLiveTestOpenPreview({ key: buildOpenPreviewKey(syncedState, equityStr, router), data: res });
      } else {
        setLiveTestOpenPreview({ key: buildOpenPreviewKey(stateRef.current, equityStr, router), data: res });
        void onRefresh();
      }
      return { preview: res, syncedState };
    } catch (error) {
      if (ctrl.signal.aborted) return null;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return null; }
      setLiveTestOpenError(error instanceof Error ? error.message : '开仓试单预检失败');
      return null;
    } finally {
      if (liveTestOpenAbortRef.current === ctrl) {
        liveTestOpenAbortRef.current = null;
        setLiveTestOpenLoading(false);
      }
    }
  };

  const buildLiveTestClosePreviewBody = (): Record<string, unknown> => {
    if (liveTestCloseMode === 'short_only') {
      return {
        direction: 'close',
        forceCloseShortOnly: true,
        ...(liveTestClosePosId ? { positionId: liveTestClosePosId } : {}),
      };
    }
    if (liveTestCloseMode === 'all') {
      return { direction: 'close', closeAll: true, routerPreference: liveTestCloseRouter };
    }
    if (liveTestCloseMode === 'ratio_25' || liveTestCloseMode === 'ratio_50') {
      return {
        direction: 'close',
        closeRatioPct: liveTestCloseMode === 'ratio_25' ? 25 : 50,
        routerPreference: liveTestCloseRouter,
        ...(liveTestClosePosId ? { positionId: liveTestClosePosId } : {}),
      };
    }
    if (liveTestCloseMode === 'position') {
      return {
        direction: 'close',
        positionId: liveTestClosePosId,
        routerPreference: liveTestCloseRouter,
      };
    }
    return {
      direction: 'close',
      withdrawApy: liveTestCustomWithdrawApy.trim(),
      repayShares: liveTestCustomRepayShares.trim(),
      routerPreference: liveTestCloseRouter,
    };
  };

  const fetchLiveTestClosePreview = async (
    fromAction = false,
  ): Promise<{ preview: FlashLoopLiveTestPreview; syncedState: FlashLoopStateView | null } | null> => {
    if (!fromAction && liveTestActionLockRef.current) return null;
    const mode = liveTestCloseMode;
    const posId = liveTestClosePosId;
    const router = liveTestCloseRouter;
    const withdrawApyStr = liveTestCustomWithdrawApy.trim();
    const repaySharesStr = liveTestCustomRepayShares.trim();
    if (mode === 'position' && !posId) {
      setLiveTestCloseError('请先选择目标实盘持仓');
      return null;
    }
    if (mode === 'custom') {
      if (!withdrawApyStr || !repaySharesStr) {
        setLiveTestCloseError('自定义平仓须同时填写撤回抵押（apyUSD）与归还份额（repayShares）');
        return null;
      }
    }
    liveTestCloseAbortRef.current?.abort();
    const ctrl = new AbortController();
    liveTestCloseAbortRef.current = ctrl;
    setLiveTestCloseLoading(true);
    setLiveTestCloseError(null);
    try {
      const res = await api<FlashLoopLiveTestPreview>(`${APYX_FLASH_LOOP_BASE}/live-test/preview`, {
        body: buildLiveTestClosePreviewBody(),
        timeoutMs: 20_000,
        signal: ctrl.signal,
      });
      if (ctrl.signal.aborted) return null;
      let syncedState: FlashLoopStateView | null = null;
      try {
        syncedState = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
          timeoutMs: 12_000,
          signal: ctrl.signal,
        });
      } catch (syncErr) {
        if (ctrl.signal.aborted) return null;
        if (syncErr instanceof ApiError && syncErr.status === 401) { onExpired(); return null; }
      }
      if (ctrl.signal.aborted) return null;
      if (syncedState) {
        onCommit?.(syncedState);
        setLiveTestClosePreview({
          key: buildClosePreviewKey(syncedState, mode, posId, router, withdrawApyStr, repaySharesStr),
          data: res,
        });
      } else {
        setLiveTestClosePreview({
          key: buildClosePreviewKey(stateRef.current, mode, posId, router, withdrawApyStr, repaySharesStr),
          data: res,
        });
        void onRefresh();
      }
      return { preview: res, syncedState };
    } catch (error) {
      if (ctrl.signal.aborted) return null;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return null; }
      setLiveTestCloseError(error instanceof Error ? error.message : '平仓试单预检失败');
      return null;
    } finally {
      if (liveTestCloseAbortRef.current === ctrl) {
        liveTestCloseAbortRef.current = null;
        setLiveTestCloseLoading(false);
      }
    }
  };

  const handleLiveTestOpen = async () => {
    if (busyRef.current || liveTestActionLockRef.current || liveTestOpenLoading) return;
    liveTestActionLockRef.current = true;
    setLiveTestActionBusy(true);
    const unmountSignal = getUnmountSignal();
    try {
      const eq = Number(liveTestOpenEquity.trim());
      let beforeState = stateRef.current;
      setLiveTestOpenLoading(true);
      try {
        const fresh = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
          timeoutMs: 12_000,
          signal: unmountSignal,
        });
        if (!dialog.isAlive()) return;
        onCommit?.(fresh);
        beforeState = fresh;
      } catch (error) {
        if (unmountSignal.aborted || !dialog.isAlive()) return;
        if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
        handleApiError(error, '开仓试单前刷新状态失败');
        return;
      } finally {
        setLiveTestOpenLoading(false);
      }
      if (!dialog.isAlive() || busyRef.current) return;

      const baseBlocker = flashLoopLiveTestOpenBlocker(beforeState, null, eq, liveTestOpenRouter);
      const effectiveBlocker = forceOfflineConsoleRef.current
        ? '当前处于纯本机应急恢复模式，严禁执行实盘试单'
        : flBrowserLiveStartBlocker(beforeState.wallet, bindingRef.current, baseBlocker);
      if (effectiveBlocker) {
        setNotice({ tone: 'warning', text: effectiveBlocker });
        return;
      }

      const beforeLoanBal = rawToString(beforeState.wallet.onchain?.positionState?.loanBalance);
      const beforeBudget = rawToString(beforeState.wallet.onchain?.vaultState?.remainingEquityBudget);
      const beforeOpenKey = buildOpenPreviewKey(beforeState, liveTestOpenEquity.trim(), liveTestOpenRouter);
      let preview = liveTestOpenPreview
        && liveTestOpenPreview.key === beforeOpenKey
        && (Date.now() - liveTestOpenPreview.data.quotedAt <= 15_000)
        && liveTestOpenPreview.data.vaultAddress === beforeState.wallet.vaultAddress
        && liveTestOpenPreview.data.vaultLoanBalanceRaw === beforeLoanBal
        && liveTestOpenPreview.data.remainingEquityBudgetRaw === beforeBudget
        ? liveTestOpenPreview.data
        : null;
      if (!preview) {
        const fetched = await fetchLiveTestOpenPreview(true);
        if (!fetched || !dialog.isAlive() || busyRef.current) return;
        preview = fetched.preview;
        if (!preview.ok) {
          setNotice({ tone: 'warning', text: preview.blockers[0] ?? '开仓试单预检未通过，请查看阻塞项' });
          return;
        }
        if (fetched.syncedState) {
          beforeState = fetched.syncedState;
        } else {
          try {
            const synced = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
              timeoutMs: 12_000,
              signal: unmountSignal,
            });
            if (!dialog.isAlive() || busyRef.current) return;
            onCommit?.(synced);
            beforeState = synced;
          } catch (error) {
            if (unmountSignal.aborted || !dialog.isAlive()) return;
            if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
            handleApiError(error, '开仓试单预检后同步状态失败');
            return;
          }
        }
        const reBlocker = forceOfflineConsoleRef.current
          ? '当前处于纯本机应急恢复模式，严禁执行实盘试单'
          : flBrowserLiveStartBlocker(beforeState.wallet, bindingRef.current, flashLoopLiveTestOpenBlocker(beforeState, null, eq, liveTestOpenRouter));
        if (reBlocker) {
          setNotice({ tone: 'warning', text: reBlocker });
          return;
        }
      }
      if (!preview.ok) {
        setNotice({ tone: 'warning', text: preview.blockers[0] ?? '开仓试单预检未通过，请查看阻塞项' });
        return;
      }

      const latestBeforeConfirm = beforeState;
      const snapRev = latestBeforeConfirm.revision;
      const snapVault = latestBeforeConfirm.wallet.vaultAddress;
      const snapOp = latestBeforeConfirm.wallet.operatorAddress;
      const snapOwner = latestBeforeConfirm.wallet.onchain?.vaultState?.owner ?? null;
      const snapPaused = latestBeforeConfirm.wallet.onchain?.vaultState?.paused ?? null;
      const snapBinAcc = latestBeforeConfirm.binance.account;
      const snapStatus = latestBeforeConfirm.status;
      const snapMode = latestBeforeConfirm.mode;
      const snapSessionId = latestBeforeConfirm.sessionId;
      const snapLoanBal = rawToString(latestBeforeConfirm.wallet.onchain?.positionState?.loanBalance);
      const snapBudget = rawToString(latestBeforeConfirm.wallet.onchain?.vaultState?.remainingEquityBudget);
      const snapMaxEquityPerTx = rawToString(latestBeforeConfirm.wallet.onchain?.vaultState?.maxEquityPerTx);
      const snapMaxBuyPrice = rawToString(latestBeforeConfirm.wallet.onchain?.vaultState?.maxBuyPrice);
      const snapMaxLtvBps = latestBeforeConfirm.wallet.onchain?.vaultState?.maxLtvBps ?? null;
      if (!snapVault) {
        setNotice({ tone: 'warning', text: '尚未绑定通用循环贷金库' });
        return;
      }

      const ok = await dialog.confirm(
        flashLoopLiveTestOpenConfirmText(latestBeforeConfirm, eq, liveTestOpenRouter, preview),
        {
          title: '确认主网小额实盘开仓试单（executeFlashLoop）',
          confirmLabel: '确认主网实盘开仓',
          cancelLabel: '取消',
          tone: 'danger',
        },
      );
      if (!ok || !dialog.isAlive() || busyRef.current) return;

      setBusySync('fl-live-test-open');
      setNotice(null);
      try {
        const cur = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
          timeoutMs: 12_000,
          signal: unmountSignal,
        });
        if (!dialog.isAlive()) return;
        onCommit?.(cur);
        const afterBlocker = forceOfflineConsoleRef.current
          ? '当前处于纯本机应急恢复模式，严禁执行实盘试单'
          : flBrowserLiveStartBlocker(cur.wallet, bindingRef.current, flashLoopLiveTestOpenBlocker(cur, null, eq, liveTestOpenRouter));
        if (afterBlocker) {
          setNotice({ tone: 'warning', text: `确认期间试单条件已变化：${afterBlocker}` });
          return;
        }
        if (
          cur.revision !== snapRev
          || cur.wallet.vaultAddress !== snapVault
          || cur.wallet.operatorAddress !== snapOp
          || (cur.wallet.onchain?.vaultState?.owner ?? null) !== snapOwner
          || (cur.wallet.onchain?.vaultState?.paused ?? null) !== snapPaused
          || cur.binance.account !== snapBinAcc
          || cur.status !== snapStatus
          || cur.mode !== snapMode
          || cur.sessionId !== snapSessionId
          || rawToString(cur.wallet.onchain?.positionState?.loanBalance) !== snapLoanBal
          || rawToString(cur.wallet.onchain?.vaultState?.remainingEquityBudget) !== snapBudget
          || rawToString(cur.wallet.onchain?.vaultState?.maxEquityPerTx) !== snapMaxEquityPerTx
          || rawToString(cur.wallet.onchain?.vaultState?.maxBuyPrice) !== snapMaxBuyPrice
          || (cur.wallet.onchain?.vaultState?.maxLtvBps ?? null) !== snapMaxLtvBps
        ) {
          setNotice({ tone: 'warning', text: '确认期间配置、金库余额/护栏、对冲账户或运行态已变更，已中止试单，请重新预检确认' });
          return;
        }
        const preTxIds = new Set(cur.recentTxs.map(t => t.id));
        const preTxHashes = new Set(cur.recentTxs.map(t => t.txHash).filter((h): h is string => Boolean(h)));
        const prePosIds = new Set(cur.activePositions.map(p => p.id));
        const preTotalOpens = cur.stats.totalOpens;

        const res = await submitDomainTrade<FlashLoopStateView>(
          'apyx',
          'fl-live-test-open',
          requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/live-test/open`), {
            body: {
              requestId,
              expectedRevision: snapRev,
              confirmWallet: snapVault,
              equityUsdc: eq,
              routerPreference: liveTestOpenRouter,
              ...(snapBinAcc ? { confirmBinanceAccount: snapBinAcc } : {}),
              ...(snapSessionId ? { expectedSessionId: snapSessionId } : {}),
            },
            timeoutMs: 45_000,
          }),
          {
            accepts: reply =>
              reply.recentTxs.some(tx => tx.kind === 'open' && !preTxIds.has(tx.id) && (!tx.txHash || !preTxHashes.has(tx.txHash)))
              || reply.activePositions.some(p => !prePosIds.has(p.id))
              || reply.stats.totalOpens > preTotalOpens,
          },
        );
        if (!dialog.isAlive()) return;
        if (res.state === 'submitted') {
          onCommit?.(res.value);
          setLiveTestOpenPreview(null);
          setNotice({ tone: 'info', text: '主网实盘开仓试单已受理，请查看下方回执与持仓（待确认与对冲落定后可切至「平仓试单」验证平仓）' });
        } else if (res.state === 'recovered') {
          setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
        }
        await onRefresh();
      } catch (error) {
        if (!dialog.isAlive()) return;
        handleApiError(error, '主网实盘开仓试单失败');
      } finally {
        setBusySync(null);
      }
    } finally {
      liveTestActionLockRef.current = false;
      setLiveTestActionBusy(false);
    }
  };

  const handleLiveTestClose = async () => {
    if (busyRef.current || liveTestActionLockRef.current || liveTestCloseLoading) return;
    liveTestActionLockRef.current = true;
    setLiveTestActionBusy(true);
    const unmountSignal = getUnmountSignal();
    try {
      let beforeState = stateRef.current;
      setLiveTestCloseLoading(true);
      try {
        const fresh = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
          timeoutMs: 12_000,
          signal: unmountSignal,
        });
        if (!dialog.isAlive()) return;
        onCommit?.(fresh);
        beforeState = fresh;
      } catch (error) {
        if (unmountSignal.aborted || !dialog.isAlive()) return;
        if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
        handleApiError(error, '平仓试单前刷新状态失败');
        return;
      } finally {
        setLiveTestCloseLoading(false);
      }
      if (!dialog.isAlive() || busyRef.current) return;

      const closeBlockerOpts = {
        closeMode: liveTestCloseMode,
        positionId: liveTestClosePosId || null,
        routerPreference: liveTestCloseRouter,
        customWithdrawApy: liveTestCustomWithdrawApy,
        customRepayShares: liveTestCustomRepayShares,
      };
      const closeBlocker = flashLoopLiveTestCloseBlocker(beforeState, null, closeBlockerOpts);
      if (closeBlocker) {
        setNotice({ tone: 'warning', text: closeBlocker });
        return;
      }

      const beforeCol = rawToString(beforeState.wallet.onchain?.positionState?.collateral);
      const beforeShares = rawToString(beforeState.wallet.onchain?.positionState?.borrowShares);
      const beforeCloseKey = buildClosePreviewKey(
        beforeState,
        liveTestCloseMode,
        liveTestClosePosId,
        liveTestCloseRouter,
        liveTestCustomWithdrawApy.trim(),
        liveTestCustomRepayShares.trim(),
      );
      let preview = liveTestClosePreview
        && liveTestClosePreview.key === beforeCloseKey
        && (Date.now() - liveTestClosePreview.data.quotedAt <= 15_000)
        && liveTestClosePreview.data.vaultAddress === beforeState.wallet.vaultAddress
        && liveTestClosePreview.data.vaultCollateralRaw === beforeCol
        && liveTestClosePreview.data.vaultBorrowSharesRaw === beforeShares
        ? liveTestClosePreview.data
        : null;
      if (!preview) {
        const fetched = await fetchLiveTestClosePreview(true);
        if (!fetched || !dialog.isAlive() || busyRef.current) return;
        preview = fetched.preview;
        if (!preview.ok) {
          setNotice({ tone: 'warning', text: preview.blockers[0] ?? '平仓试单预检未通过，请查看阻塞项' });
          return;
        }
        if (fetched.syncedState) {
          beforeState = fetched.syncedState;
        } else {
          try {
            const synced = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
              timeoutMs: 12_000,
              signal: unmountSignal,
            });
            if (!dialog.isAlive() || busyRef.current) return;
            onCommit?.(synced);
            beforeState = synced;
          } catch (error) {
            if (unmountSignal.aborted || !dialog.isAlive()) return;
            if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
            handleApiError(error, '平仓试单预检后同步状态失败');
            return;
          }
        }
        const reCloseBlocker = flashLoopLiveTestCloseBlocker(beforeState, null, closeBlockerOpts);
        if (reCloseBlocker) {
          setNotice({ tone: 'warning', text: reCloseBlocker });
          return;
        }
      }
      if (!preview.ok) {
        setNotice({ tone: 'warning', text: preview.blockers[0] ?? '平仓试单预检未通过，请查看阻塞项' });
        return;
      }

      const latestBeforeConfirm = beforeState;
      const snapVault = latestBeforeConfirm.wallet.vaultAddress;
      if (!snapVault) {
        setNotice({ tone: 'warning', text: '尚未绑定通用循环贷金库' });
        return;
      }
      const snapSessionId = latestBeforeConfirm.sessionId;
      const snapMode = latestBeforeConfirm.mode;
      const snapOnchainCollateral = rawToString(latestBeforeConfirm.wallet.onchain?.positionState?.collateral);
      const snapOnchainBorrowShares = rawToString(latestBeforeConfirm.wallet.onchain?.positionState?.borrowShares);
      const snapPaused = latestBeforeConfirm.wallet.onchain?.vaultState?.paused ?? null;
      const snapAllowOperatorDeLoop = latestBeforeConfirm.wallet.onchain?.vaultState?.allowOperatorDeLoop ?? null;
      const snapMinSellPrice = rawToString(latestBeforeConfirm.wallet.onchain?.vaultState?.minSellPrice);
      const snapMaxLtvBps = latestBeforeConfirm.wallet.onchain?.vaultState?.maxLtvBps ?? null;
      const snapPositionsDigest = buildLivePositionsDigest(latestBeforeConfirm);
      const isRatioMode = liveTestCloseMode === 'ratio_25' || liveTestCloseMode === 'ratio_50';
      const effectivePosId = (liveTestCloseMode === 'position' || liveTestCloseMode === 'short_only')
        ? (liveTestClosePosId || preview.positionId || null)
        : (isRatioMode ? (liveTestClosePosId || null) : null);
      const snapPos = effectivePosId
        ? latestBeforeConfirm.activePositions.find(p => p.id === effectivePosId && p.status !== 'closed') ?? null
        : null;
      const snapPosStatus = snapPos?.status ?? null;
      const snapPosUnwound = snapPos?.unwoundHedgeQty ?? null;

      const sendWithdrawApyRaw = isRatioMode ? preview.resolvedWithdrawApyRaw ?? null : null;
      const sendRepayShares = isRatioMode ? preview.resolvedRepayShares ?? null : (liveTestCloseMode === 'custom' ? liveTestCustomRepayShares.trim() : null);
      if (isRatioMode && (!sendWithdrawApyRaw || !sendRepayShares)) {
        setNotice({ tone: 'warning', text: '未能解析部分平仓的撤押与还债份额，请重新执行只读平仓预检' });
        return;
      }

      const ok = await dialog.confirm(
        flashLoopLiveTestCloseConfirmText(latestBeforeConfirm, {
          closeMode: liveTestCloseMode,
          positionId: effectivePosId,
          routerPreference: liveTestCloseRouter,
          withdrawApyRaw: sendWithdrawApyRaw ?? preview.resolvedWithdrawApyRaw,
          repayShares: sendRepayShares ?? preview.resolvedRepayShares,
          preview,
        }),
        {
          title: liveTestCloseMode === 'short_only'
            ? '确认实盘平仓试单（仅平清 STRC 空单）'
            : '确认主网实盘平仓试单（executeDeLoop）',
          confirmLabel: liveTestCloseMode === 'short_only' ? '确认平清 STRC 空单' : '确认主网实盘平仓',
          cancelLabel: '取消',
          tone: 'danger',
        },
      );
      if (!ok || !dialog.isAlive() || busyRef.current) return;

      setBusySync('fl-deloop');
      setNotice(null);
      try {
        const cur = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, {
          timeoutMs: 12_000,
          signal: unmountSignal,
        });
        if (!dialog.isAlive()) return;
        onCommit?.(cur);
        const afterCloseBlocker = flashLoopLiveTestCloseBlocker(cur, null, {
          ...closeBlockerOpts,
          positionId: effectivePosId,
        });
        if (afterCloseBlocker) {
          setNotice({ tone: 'warning', text: `确认期间平仓条件已变化：${afterCloseBlocker}` });
          return;
        }
        if (
          cur.wallet.vaultAddress !== snapVault
          || cur.sessionId !== snapSessionId
          || cur.mode !== snapMode
          || rawToString(cur.wallet.onchain?.positionState?.collateral) !== snapOnchainCollateral
          || rawToString(cur.wallet.onchain?.positionState?.borrowShares) !== snapOnchainBorrowShares
          || (cur.wallet.onchain?.vaultState?.paused ?? null) !== snapPaused
          || (cur.wallet.onchain?.vaultState?.allowOperatorDeLoop ?? null) !== snapAllowOperatorDeLoop
          || rawToString(cur.wallet.onchain?.vaultState?.minSellPrice) !== snapMinSellPrice
          || (cur.wallet.onchain?.vaultState?.maxLtvBps ?? null) !== snapMaxLtvBps
          || buildLivePositionsDigest(cur) !== snapPositionsDigest
        ) {
          setNotice({ tone: 'warning', text: '确认期间金库护栏、会话、模式、实盘持仓或链上抵押/借债份额已变化，已中止平仓，请重新预检确认' });
          return;
        }
        if (effectivePosId) {
          const curPos = cur.activePositions.find(p => p.id === effectivePosId && p.status !== 'closed');
          if (!curPos || curPos.status !== snapPosStatus || curPos.unwoundHedgeQty !== snapPosUnwound) {
            setNotice({ tone: 'warning', text: '确认期间目标实盘持仓状态或空单已变化，已中止平仓，请重新预检确认' });
            return;
          }
        }
        const preTxIds = new Set(cur.recentTxs.map(t => t.id));
        const preTxHashes = new Set(cur.recentTxs.map(t => t.txHash).filter((h): h is string => Boolean(h)));
        const preTotalDeLoops = cur.stats.totalDeLoops;
        const preActiveLen = cur.activePositions.length;

        const buildDeLoopBody = (requestId: string): Record<string, unknown> => {
          const base: Record<string, unknown> = {
            requestId,
            confirmWallet: snapVault,
            ...(snapSessionId ? { expectedSessionId: snapSessionId } : {}),
          };
          if (liveTestCloseMode === 'short_only') {
            return {
              ...base,
              forceCloseShortOnly: true,
              ...(effectivePosId ? { positionId: effectivePosId } : {}),
            };
          }
          if (liveTestCloseMode === 'all') {
            return { ...base, closeAll: true, routerPreference: liveTestCloseRouter };
          }
          if (liveTestCloseMode === 'position') {
            return { ...base, positionId: effectivePosId, routerPreference: liveTestCloseRouter };
          }
          if (isRatioMode) {
            return {
              ...base,
              withdrawApyRaw: sendWithdrawApyRaw,
              repayShares: sendRepayShares,
              routerPreference: liveTestCloseRouter,
              ...(effectivePosId ? { positionId: effectivePosId } : {}),
            };
          }
          return {
            ...base,
            withdrawApy: liveTestCustomWithdrawApy.trim(),
            repayShares: liveTestCustomRepayShares.trim(),
            routerPreference: liveTestCloseRouter,
          };
        };

        const res = await submitDomainTrade<FlashLoopStateView>(
          'apyx',
          'fl-deloop',
          requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/deloop`), {
            body: buildDeLoopBody(requestId),
            timeoutMs: 45_000,
          }),
          {
            accepts: reply => {
              if (liveTestCloseMode === 'short_only') {
                if (effectivePosId) {
                  const after = reply.activePositions.find(p => p.id === effectivePosId);
                  return !after || after.unwoundHedgeQty !== snapPosUnwound || after.status !== snapPosStatus;
                }
                return reply.activePositions.length < preActiveLen;
              }
              if (
                reply.recentTxs.some(tx => tx.kind === 'deloop' && !preTxIds.has(tx.id) && (!tx.txHash || !preTxHashes.has(tx.txHash)))
                || reply.stats.totalDeLoops > preTotalDeLoops
              ) {
                return true;
              }
              if (effectivePosId) {
                const after = reply.activePositions.find(p => p.id === effectivePosId);
                return !after || after.status !== snapPosStatus;
              }
              return reply.activePositions.length < preActiveLen;
            },
          },
        );
        if (!dialog.isAlive()) return;
        if (res.state === 'submitted') {
          onCommit?.(res.value);
          setLiveTestClosePreview(null);
          setNotice({ tone: 'info', text: liveTestCloseMode === 'short_only' ? '实盘平空单已受理' : '主网实盘平仓试单已受理，请查看下方回执与持仓状态' });
        } else if (res.state === 'recovered') {
          setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
        }
        await onRefresh();
      } catch (error) {
        if (!dialog.isAlive()) return;
        handleApiError(error, '主网实盘平仓试单失败');
      } finally {
        setBusySync(null);
      }
    } finally {
      liveTestActionLockRef.current = false;
      setLiveTestActionBusy(false);
    }
  };

  // ---- 待核对持仓归档 fl-dismiss ----
  const handleDismissPosition = async (positionId: string) => {
    if (busyRef.current) return;
    const ok = await dialog.confirm(
      `确认将持仓 ${shortHex(positionId, 8, 4)} 标记为人工核实归档？\n（仅更新本地待核对状态，不会发送链上或交易所平仓委托，请确保链上 Morpho 与 Binance 仓位均已核实妥当）`,
      { title: '确认人工核实归档', confirmLabel: '确认归档', cancelLabel: '取消' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    await runTrade({
      busyKey: `dismiss-${positionId}`,
      op: 'fl-dismiss',
      path: `${APYX_FLASH_LOOP_BASE}/positions/${positionId}/dismiss`,
      body: requestId => ({ requestId, note: '网页人工核实归档' }),
      timeoutMs: 20_000,
      tradeOpts: { accepts: reply => !reply.activePositions.some(p => p.id === positionId && p.status === 'attention') },
      onSubmitted: () => ({ tone: 'info', text: `持仓 ${shortHex(positionId, 8, 4)} 已归档` }),
      errorFallback: '持仓归档失败',
    });
  };

  // ---- 热钱包链上紧急锁定 emergencyPause ----
  const handleEmergencyPause = async () => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const vaultAddr = snap.wallet.vaultAddress;
    if (!vaultAddr) {
      setNotice({ tone: 'warning', text: '尚未配置循环贷金库' });
      return;
    }
    if (snap.wallet.onchain?.vaultState?.paused) {
      setNotice({ tone: 'warning', text: '金库当前已处于链上锁定状态（paused = true），须由冷钱包 Owner 解锁' });
      return;
    }
    const snapOwner = snap.wallet.onchain?.vaultState?.owner ?? null;
    const snapPauseTxIds = new Set(snap.recentTxs.filter(t => t.kind === 'emergency_pause').map(t => t.id));
    const snapPauseTxHashes = new Set(
      snap.recentTxs.filter(t => t.kind === 'emergency_pause').map(t => t.txHash).filter((h): h is string => Boolean(h)),
    );
    const ok = await dialog.confirm(flashLoopEmergencyPauseConfirmText(snap), {
      title: '确认链上锁定循环贷金库 (emergencyPause)',
      confirmLabel: '确认立即锁死金库',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const cur = stateRef.current;
    if (
      cur.wallet.vaultAddress !== vaultAddr
      || cur.wallet.onchain?.vaultState?.paused === true
      || (cur.wallet.onchain?.vaultState?.owner ?? null) !== snapOwner
    ) {
      setNotice({ tone: 'warning', text: '确认期间金库状态已变更，已中止发送链上锁定' });
      return;
    }
    await runTrade({
      busyKey: 'fl-emergency-pause',
      op: 'fl-emergency-pause',
      path: `${APYX_FLASH_LOOP_BASE}/vault/emergency-pause`,
      body: requestId => ({ requestId, confirmWallet: vaultAddr }),
      timeoutMs: 45_000,
      tradeOpts: {
        accepts: reply =>
          reply.wallet.onchain?.vaultState?.paused === true
          || reply.recentTxs.some(
            tx => tx.kind === 'emergency_pause' && !snapPauseTxIds.has(tx.id) && (!tx.txHash || !snapPauseTxHashes.has(tx.txHash)),
          ),
      },
      onSubmitted: () => ({ tone: 'warning', text: '已广播金库锁定交易，引擎已停机，等待区块确认' }),
      errorFallback: '发起金库链上锁定失败',
    });
  };

  // ---- 重置连续回滚熔断水位 fl-reset-reverts ----
  const handleResetReverts = async () => {
    if (busyRef.current) return;
    const snap = stateRef.current;
    const vaultAddr = snap.wallet.vaultAddress;
    if (!vaultAddr) {
      setNotice({ tone: 'warning', text: '尚未配置循环贷金库' });
      return;
    }
    const snapReverts = snap.stats.consecutiveReverts;
    const ok = await dialog.confirm(flashLoopResetRevertsConfirmText(snap), {
      title: '确认重置连续回滚熔断',
      confirmLabel: '确认重置熔断',
      cancelLabel: '取消',
      tone: 'danger',
    });
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    const cur = stateRef.current;
    if (cur.wallet.vaultAddress !== vaultAddr || cur.stats.consecutiveReverts !== snapReverts) {
      setNotice({ tone: 'warning', text: '确认期间金库或连续回滚状态已变更，已中止重置，请重新核对' });
      return;
    }
    await runTrade({
      busyKey: 'fl-reset-reverts',
      op: 'fl-reset-reverts',
      path: `${APYX_FLASH_LOOP_BASE}/reset-reverts`,
      body: requestId => ({ requestId, confirmWallet: vaultAddr }),
      timeoutMs: 20_000,
      tradeOpts: { accepts: reply => reply.stats.consecutiveReverts === 0 && reply.haltReason === null && reply.status !== 'halted' },
      onSubmitted: () => ({ tone: 'info', text: '连续回滚熔断已重置，可手动重启会话' }),
      errorFallback: '重置连续回滚熔断失败',
    });
  };

  const handleCancelAutoResume = async () => {
    if (busyRef.current) return;
    setBusySync('fl-cancel-auto-resume');
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/cancel-auto-resume`, { body: {}, timeoutMs: 15_000 });
      onCommit?.(next);
      setNotice({ tone: 'info', text: '已取消循环贷重启自动恢复，当前保持停止' });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '取消循环贷自动恢复失败');
      if (error instanceof ApiError && error.status === 409) {
        await onRefresh().catch(() => undefined);
      }
    } finally {
      setBusySync(null);
    }
  };

  // ---- 保存策略配置（L089 乐观锁 + L204 恢复收敛） ----
  const handleSaveConfig = async () => {
    if (busyRef.current) return;
    const checked = validateFlashLoopConfigDraft(draftState.draft);
    if (!checked.ok) {
      setNotice({ tone: 'error', text: checked.error });
      return;
    }
    const submitSeq = editSeqRef.current;
    const submitRev = draftState.rev;
    await runTrade({
      busyKey: 'fl-config',
      op: 'fl-config',
      path: `${APYX_FLASH_LOOP_BASE}/config`,
      body: requestId => ({ requestId, expectedRevision: submitRev, config: checked.config }),
      timeoutMs: 20_000,
      tradeOpts: { accepts: reply => reply.revision > submitRev },
      onSubmitted: value => {
        if (editSeqRef.current === submitSeq) {
          setDraftState({ rev: value.revision, dirty: false, draft: flashLoopConfigToDraft(value.config) });
        } else {
          setDraftState(prev => ({ ...prev, rev: value.revision, dirty: true }));
        }
        return { tone: 'info', text: `策略参数已保存（版本 #${value.revision}）` };
      },
      onRecovered: async requestId => {
        setNotice({ tone: 'info', text: confirmedDomainTrade(requestId) });
        try {
          const latest = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/state`, { timeoutMs: 12_000 });
          if (!dialog.isAlive()) return;
          onCommit?.(latest);
          if (editSeqRef.current === submitSeq) {
            setDraftState({ rev: latest.revision, dirty: false, draft: flashLoopConfigToDraft(latest.config) });
          } else if (latest.revision === submitRev + 1) {
            setDraftState(prev => ({ ...prev, rev: latest.revision, dirty: true }));
          }
        } catch (syncErr) {
          if (syncErr instanceof ApiError && syncErr.status === 401) { onExpired(); return; }
        }
      },
      errorFallback: '保存循环贷策略参数失败',
    });
  };

  // ---- UnlockReceipt 链上查询追踪 ----
  const handleTrackUnlock = async () => {
    if (trackLoadingRef.current) return;
    const id = trackTokenId.trim();
    if (!/^\d+$/.test(id)) {
      setNotice({ tone: 'error', text: '请输入非负整数 UnlockReceipt tokenId' });
      return;
    }
    trackLoadingRef.current = true;
    setTrackLoading(true);
    setNotice(null);
    try {
      const next = await api<FlashLoopStateView>(`${APYX_FLASH_LOOP_BASE}/unlocks/track`, { body: { tokenId: id }, timeoutMs: 20_000 });
      onCommit?.(next);
      setTrackTokenId('');
      setNotice({ tone: 'info', text: `已查询并纳入追踪 UnlockReceipt #${id}` });
      await onRefresh();
    } catch (error) {
      handleApiError(error, '查询 UnlockReceipt 失败');
    } finally {
      trackLoadingRef.current = false;
      setTrackLoading(false);
    }
  };

  // ---- 历史分页加载 ----
  const loadHistory = async (mode: 'all' | FlashLoopMode, before?: string | null) => {
    historyAbortRef.current?.abort();
    const ctrl = new AbortController();
    historyAbortRef.current = ctrl;
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const qs = new URLSearchParams({ limit: '30' });
      if (mode !== 'all') qs.set('mode', mode);
      if (before) qs.set('before', before);
      const res = await api<FlashLoopHistoryView>(`${APYX_FLASH_LOOP_BASE}/history?${qs.toString()}`, {
        timeoutMs: 12_000,
        signal: ctrl.signal,
      });
      if (!ctrl.signal.aborted) {
        setHistoryData(prev => (before && prev
          ? { items: [...prev.items, ...res.items], txs: prev.txs, nextCursor: res.nextCursor }
          : res));
      }
    } catch (error) {
      if (ctrl.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) { onExpired(); return; }
      setHistoryError(error instanceof Error ? error.message : '加载循环贷历史失败');
    } finally {
      if (historyAbortRef.current === ctrl) {
        historyAbortRef.current = null;
        setHistoryLoading(false);
      }
    }
  };

  const oc = state.wallet.onchain;
  const ps = oc?.positionState ?? null;
  const vs = oc?.vaultState ?? null;
  // 按本机固定 binding.marketId 优先推导当前市场（观察模式回退 morpho.marketKey / config.marketKey），贯通 6d USDC 与 18d apxUSD 展示及杠杆预演
  const activeMarket = resolveActiveFlashLoopMarket(state, binding);
  const loanDecimals = activeMarket.loanDecimals;
  const loanSymbol = activeMarket.loanSymbol;

  // 实时杠杆 & 防周末陈旧 CR 预览（随草稿实时刷新）
  const leveragePreview = useMemo(() => {
    const d = draftState.draft;
    const curDebt = ps ? rawLoanToNumber(ps.debt, loanDecimals) : 0;
    return previewFlashLoopLeverage({
      equityUsdc: Number(d.equityPerTradeUsdc),
      vaultMaxLtvBps: vs ? vs.maxLtvBps : (activeMarket.lltvBps - 400),
      hasOnchainVaultState: Boolean(vs),
      cappedCr: state.anchor.cappedCr,
      liveEstimatedCr: state.anchor.liveEstimatedCr,
      spotApyPriceUsdc: state.anchor.apySpotPrice,
      oraclePriceUsdc: state.morpho.oraclePrice,
      morphoAvailableUsdc: state.morpho.availableUsdc,
      morphoLiquidityBufferPct: parseOptionalFiniteNumber(d.morphoLiquidityBufferPct, state.config.morphoLiquidityBufferPct),
      currentDebtUsdc: curDebt,
      maxTotalDebtUsdc: parseOptionalFiniteNumber(d.maxTotalDebtUsdc, state.config.maxTotalDebtUsdc),
      discountLadder: d.discountLadder,
      currentDiscountPct: state.anchor.discountPct,
      offHours: state.anchor.offHours,
    });
  }, [draftState.draft, state.anchor, state.morpho, ps, vs?.maxLtvBps, loanDecimals, state.config]);

  const draftValidation = useMemo(
    () => validateFlashLoopConfigDraft(draftState.draft),
    [draftState.draft],
  );
  const advancedDraftError = useMemo(
    () => flashLoopAdvancedDraftError(draftState.draft),
    [draftState.draft],
  );
  const [advOpen, setAdvOpen] = useState(false);
  useEffect(() => {
    if (advancedDraftError) setAdvOpen(true);
  }, [advancedDraftError]);
  const draftMaxTargetLtvPct = useMemo(() => {
    const nums = [0];
    for (const r of draftState.draft.discountLadder) {
      const n = Number(r.targetSafeLtvPct);
      if (Number.isFinite(n)) nums.push(n);
    }
    return Math.max(...nums);
  }, [draftState.draft.discountLadder]);
  const draftHoldOffHoursPct = useMemo(() => {
    const nums = [0];
    for (const r of draftState.draft.discountLadder) {
      const n = Number(r.offHoursMaxSafeLtvPct);
      if (Number.isFinite(n)) nums.push(n);
    }
    return Math.max(...nums);
  }, [draftState.draft.discountLadder]);
  const showVaultMaxLtvClampWarn = Boolean(
    state.anchor.vaultMaxLtvClamped
    || (vs && vs.maxLtvBps < Math.round(draftMaxTargetLtvPct * 100)),
  );

  const liveBlocker = forceOfflineConsole
    ? '当前处于纯本机应急恢复模式，严禁启动实盘'
    : flBrowserLiveStartBlocker(state.wallet, binding, flashLoopLiveStartBlocker(state, liveError));
  const activeLivePositions = useMemo(
    () => state.activePositions.filter(p => p.mode === 'live' && p.status !== 'closed'),
    [state.activePositions],
  );
  const liveTestOpenEffectiveBlocker = forceOfflineConsole
    ? '当前处于纯本机应急恢复模式，严禁执行实盘试单'
    : flBrowserLiveStartBlocker(
      state.wallet,
      binding,
      flashLoopLiveTestOpenBlocker(state, liveError, liveTestOpenEquityNum, liveTestOpenRouter),
    );
  const liveTestCloseEffectiveBlocker = flashLoopLiveTestCloseBlocker(state, liveError, {
    closeMode: liveTestCloseMode,
    positionId: liveTestClosePosId || null,
    routerPreference: liveTestCloseRouter,
    customWithdrawApy: liveTestCustomWithdrawApy,
    customRepayShares: liveTestCustomRepayShares,
  });
  const matchedOpenPreview = liveTestOpenPreview && liveTestOpenPreview.key === liveTestOpenKey
    ? liveTestOpenPreview.data
    : null;
  const matchedClosePreview = liveTestClosePreview && liveTestClosePreview.key === liveTestCloseKey
    ? liveTestClosePreview.data
    : null;
  const builderHosts = formatBuilderHosts(state.config.builderEndpoints);
  const hfNum = ps && rawToBigInt(ps.healthFactor1e4) > 0n && rawToBigInt(ps.healthFactor1e4) < 1_000_000_000n
    ? Number(rawToBigInt(ps.healthFactor1e4)) / 10_000
    : null;
  const hfTone = hfNum === null ? 'muted' : hfNum < 1.15 ? 'err' : hfNum < 1.3 ? 'warn' : 'ok';
  const serverRevAhead = draftState.dirty && state.revision !== draftState.rev;
  const hasRevertCircuitBreaker = state.stats.consecutiveReverts >= state.config.maxConsecutiveReverts
    || Boolean(state.haltReason && /回滚|revert/i.test(state.haltReason))
    || state.blockers.some(b => /回滚|revert/i.test(b));
  const nowMs = Date.now();

  const draftField = (key: { [K in keyof FlashLoopConfigDraft]: FlashLoopConfigDraft[K] extends string ? K : never }[keyof FlashLoopConfigDraft], label: string) => (
    <div className="apyx-field">
      <label>{label}</label>
      <input type="text" value={draftState.draft[key]} onChange={e => mutateDraft({ [key]: e.target.value })} />
    </div>
  );

  return <div className="apyx-body apyx-fl-root">
    {/* 顶部低延迟通道与状态胶囊条 */}
    <div className="apyx-toolbar">
      <div className="apyx-health-strip" role="status" aria-label="循环贷通道与隔离状态">
        <span className={`apyx-pill ${FLASH_LOOP_STATUS_TONES[state.status]}`}>
          {FLASH_LOOP_STATUS_LABELS[state.status]}（{state.mode === 'live' ? '实盘' : '观察'}）
        </span>
        <span className={`apyx-pill ${FLASH_LOOP_WATCHER_TONES[state.watcher.state]}`}>
          {FLASH_LOOP_WATCHER_LABELS[state.watcher.state]}
          {state.watcher.lastBlockNumber ? ` #${state.watcher.lastBlockNumber}` : ''}
          {state.watcher.reconnectAttempts > 0 ? ` · 重连 ${state.watcher.reconnectAttempts}` : ''}
        </span>
        <span className={`apyx-pill ${state.config.submitMode === 'public_rpc' ? 'warn' : 'info'}`}>
          {state.config.submitMode === 'bundle' ? 'Bundle 私有防夹' : state.config.submitMode === 'private_tx' ? 'Protect 私有 RPC' : '公开 RPC'}
          {builderHosts.length > 0 ? ` · ${builderHosts.length} Builder` : ''}
        </span>
        <span className={`apyx-pill ${!state.config.enableBinanceHedge ? 'muted' : state.binance.externalConflict ? 'err' : state.binance.configured ? 'ok' : 'warn'}`}>
          Binance {state.binance.symbol} {!state.config.enableBinanceHedge ? '已关闭' : state.binance.externalConflict ? '持仓冲突' : state.binance.configured ? `已连 (${state.binance.account ?? '主账户'})` : '未配置'}
        </span>
        <span className={`apyx-pill ${state.wallet.configured ? (vs?.paused ? 'err' : state.emergencyPauseState === 'pause_pending_confirmation' ? 'warn' : oc?.codeVerified ? 'ok' : 'warn') : 'muted'}`}>
          {state.wallet.configured
            ? (vs?.paused
              ? '金库已锁定'
              : state.emergencyPauseState === 'pause_pending_confirmation'
                ? '急停交易待确认'
                : oc?.codeVerified
                  ? '金库已核验'
                  : '金库核验中')
            : '金库未配置'}
        </span>
        {state.config.mevShareEnabled ? (
          <span className={`apyx-pill ${state.mevShare?.state === 'connected' ? 'ok' : (state.mevShare?.state === 'connecting' || state.mevShare?.state === 'reconnecting') ? 'warn' : 'muted'}`}>
            MEV-Share {state.mevShare?.state === 'connected' ? '已连' : state.mevShare?.state === 'reconnecting' ? '重连中' : state.mevShare?.state === 'connecting' ? '连接中' : '未连'}
          </span>
        ) : null}
      </div>
      <div className="apyx-btn-row">
        <span className="apyx-mono-sub">
          {state.lastBlockNumber ? `块 #${state.lastBlockNumber}` : '等待块高'} · 更新 {fmtDateTime(state.updatedAt)}
        </span>
        <button type="button" className="apyx-seg-btn" onClick={() => void onRefresh()}>
          <RefreshCw size={12} aria-hidden="true" /> 刷新
        </button>
      </div>
    </div>

    {/* 顶层告警提示区 */}
    {liveError ? <Callout tone="error">状态轮询失败：{liveError}</Callout> : null}
    {notice ? <Callout tone={notice.tone} action={{ label: '知道了', onClick: () => setNotice(null) }}>{notice.text}</Callout> : null}
    {deployedProfile && state.wallet.configured && sameFlAddress(deployedProfile.vaultAddress, binding?.vaultAddress ?? state.wallet.vaultAddress) ? (
      <Callout
        tone="info"
        action={{
          label: '下载 profile.json',
          onClick: () => {
            if (!downloadJsonFile(deployedProfile.filename, deployedProfile.content)) {
              setNotice({ tone: 'error', text: '浏览器阻止了下载，请检查下载权限' });
            }
          },
        }}
      >
        新部署的循环贷金库 {shortHex(deployedProfile.vaultAddress, 10, 8)} 已自动绑定。建议下载 <code>profile.json</code> 留存，换浏览器核对身份时可直接导入。
      </Callout>
    ) : null}
    <AutoResumeCallout
      autoResume={state.autoResume}
      dismissedAt={dismissedAutoResumeAt}
      onDismiss={setDismissedAutoResumeAt}
      canceling={busy === 'fl-cancel-auto-resume'}
      onCancel={() => void handleCancelAutoResume()}
      labels={{ pending: '重启自动恢复中：', resumed: '重启自动恢复：', blocked: '重启自动恢复已阻止：' }}
    />
    {state.haltReason ? <Callout tone="error">引擎已熔断停机：{state.haltReason}</Callout> : null}
    {state.lastError ? <Callout tone="warning">最近运行异常：{state.lastError}</Callout> : null}
    {state.binance.externalConflict ? <Callout tone="error">{state.binance.externalConflict}</Callout> : null}
    {state.blockers.length > 0 ? (
      <Callout tone="warning">
        <strong>实盘阻断项（{state.blockers.length}）：</strong>
        {state.blockers.join('；')}
      </Callout>
    ) : null}

    {/* 区块 1：4 格实况 KPI 卡 */}
    <div className="apyx-kpis apyx-fl-kpis">
      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>金库仓位（抵押 / 负债）</span>
          <span className={`apyx-pill ${hfTone}`}>
            LTV {formatLtvBps(ps?.ltvBps)} · HF {formatHealthFactor1e4(ps?.healthFactor1e4)}
          </span>
        </div>
        <strong className="num">
          {ps ? `${formatRawToken(rawToString(ps.collateral), 18, 2)} apy` : '—'} / {ps ? `${formatRawToken(rawToString(ps.debt), loanDecimals, 2)} ${loanSymbol}` : '—'}
        </strong>
        <small>
          可用 {loanSymbol} {ps ? `${formatRawToken(rawToString(ps.loanBalance), loanDecimals, 2)}` : '—'} · 现货 apyUSD {ps ? formatRawToken(rawToString(ps.collateralBalance), 18, 2) : '—'}
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>Morpho {activeMarket.label} 可借额度与利率</span>
          <span className={`apyx-pill ${(state.morpho.utilization ?? 0) >= 0.95 ? 'err' : (state.morpho.utilization ?? 0) >= 0.85 ? 'warn' : 'ok'}`}>
            利用率 {fmtFractionPct(state.morpho.utilization, 1)}
          </span>
        </div>
        <strong className="num">
          {fmtCompactUsd(state.morpho.availableUsdc)} · {fmtFractionPct(state.morpho.borrowApy, 2)}
        </strong>
        <small>
          预言机价 {fmtUsdPrice(state.morpho.oraclePrice)} · 流动性缓冲 {state.config.morphoLiquidityBufferPct}%
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>锚定 CR 与折价</span>
          <span className={`apyx-pill ${state.anchor.offHours ? 'warn' : 'ok'}`}>
            {state.anchor.offHours ? '美股休市' : '交易时段'}
          </span>
        </div>
        <strong className="num">
          {fmtRatio(state.anchor.effectiveAnchorCr, 5)} · {state.anchor.discountPct !== null ? `${state.anchor.discountPct.toFixed(2)}%` : '—'}
        </strong>
        <small>
          官方 CR {fmtRatio(state.anchor.cappedCr, 5)} / 实时理论 CR {fmtRatio(state.anchor.liveEstimatedCr, 5)} · LTV 上限 {formatLtvBps(state.anchor.realAnchorLtvCapBps)}
          {state.anchor.projectedLtvPct !== null && state.anchor.projectedLtvPct !== undefined ? ` · 投影 LTV ${state.anchor.projectedLtvPct.toFixed(1)}%` : ''}
          {state.anchor.oracleSkewDetected ? ' · 预言机时差偏斜' : ''}
        </small>
      </div>

      <div className="apyx-kpi">
        <div className="apyx-kpi-top">
          <span>累计盈亏</span>
          <span className={`apyx-pill ${state.stats.consecutiveReverts > 0 ? 'warn' : 'ok'}`}>
            连续回滚 {state.stats.consecutiveReverts}/{state.config.maxConsecutiveReverts}
          </span>
        </div>
        <strong className={`num${state.stats.totalRealizedPnlUsdc > 0 ? ' apyx-num-ok' : state.stats.totalRealizedPnlUsdc < 0 ? ' apyx-num-err' : ''}`}>
          {state.stats.totalRealizedPnlUsdc >= 0 ? '+' : '-'}${Math.abs(state.stats.totalRealizedPnlUsdc).toFixed(2)}
        </strong>
        <small>
          开仓 {state.stats.totalOpens} 笔 · 平仓 {state.stats.totalDeLoops} 笔 · 持仓 {state.activePositions.length}
        </small>
      </div>
    </div>

    {/* 区块 2：通用循环贷金库接入与冷钱包操作台（本机 5 元组核对 key 仅挂在已配置态 FlashLoopOwnerConsole，避免未配置部署期间跨标签页 storage 同步销毁内存热私钥） */}
    <ApyxLoopVaultPanel
      state={state}
      binding={binding}
      otherModuleOperators={otherModuleOperators}
      deploySession={deploySession}
      onDeploySessionChange={onDeploySessionChange}
      onDeployedProfile={profileFile => {
        setDeployedProfile(profileFile);
        setNotice({
          tone: 'info',
          text: `循环贷金库已部署并自动绑定（${shortHex(profileFile.vaultAddress, 10, 8)}），本机身份已锁定。请在下方 Owner 操作台注入本金，并给 Operator 热钱包转入少量 ETH 作 Gas。`,
        });
      }}
      offlineEmergency={Boolean(binding && forceOfflineConsole)}
      onOfflineEmergencyChange={setForceOfflineConsole}
      onRememberBinding={rememberBinding}
      onRotationPinSaved={setBinding}
      onClearBinding={() => { setDeployedProfile(null); clearBinding(); }}
      liveError={liveError}
      latestQuote={quoteResult}
      onRefresh={onRefresh}
      onCommit={onCommit}
      onExpired={onExpired}
      onCopy={copyTextSafe}
    />

    {/* 区块 3A：ParaSwap V6.2 / Pendle V4 实时比价（附 Direct 只读参考基准） */}
    <section className="apyx-card" aria-label="ParaSwap / Pendle 实时比价（附 Direct 只读参考）">
      <div className="apyx-card-head">
        <div>
          <h3><Route size={15} aria-hidden="true" /> ParaSwap / Pendle 实时比价</h3>
          <p className="apyx-ref-foot">
            金库只走链上白名单路由器（Curve Router NG / PoolSwapAdapter / ParaSwap / Pendle），Direct 仅作参考；<strong>平仓建议选「自动比价」</strong>。
          </p>
        </div>
        <div className="apyx-tabs" role="tablist" aria-label="比价方向">
          <button type="button" role="tab" aria-selected={quoteDirection === 'open'} className={`apyx-seg-btn${quoteDirection === 'open' ? ' active' : ''}`} onClick={() => setQuoteDirection('open')}>
            开仓（{loanSymbol} → apyUSD）
          </button>
          <button type="button" role="tab" aria-selected={quoteDirection === 'close'} className={`apyx-seg-btn${quoteDirection === 'close' ? ' active' : ''}`} onClick={() => setQuoteDirection('close')}>
            平仓（apyUSD → {loanSymbol}）
          </button>
        </div>
      </div>

      <div className="apyx-form-grid">
        {quoteDirection === 'open' ? (
          <div className="apyx-field">
            <label>开仓自有本金（{loanSymbol}）</label>
            <input type="text" value={quoteEquityUsdc} onChange={e => setQuoteEquityUsdc(e.target.value)} placeholder="2000" />
          </div>
        ) : (
          <div className="apyx-field">
            <div className="apyx-label-row">
              <label>平仓数量（apyUSD）</label>
              {ps && rawToBigInt(ps.collateral) > 0n ? (
                <button type="button" className="apyx-seg-btn" onClick={() => setQuoteWithdrawApy(formatRawToken(rawToString(ps.collateral), 18, 18))}>
                  填入金库抵押
                </button>
              ) : null}
            </div>
            <input type="text" value={quoteWithdrawApy} onChange={e => setQuoteWithdrawApy(e.target.value)} placeholder="留空为全仓" />
          </div>
        )}
        <div className="apyx-field">
          <label>路由策略</label>
          <select value={quoteRouterPref} onChange={e => setQuoteRouterPref(e.target.value as FlashLoopRouterPreference)}>
            {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
              <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
            ))}
          </select>
        </div>
        <div className="apyx-field apyx-fl-align-end">
          <button type="button" className="button primary" disabled={quoteLoading} onClick={() => void handleQuote()}>
            {quoteLoading ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Search size={14} aria-hidden="true" />}
            <span>{quoteLoading ? '询价中…' : '实时比价'}</span>
          </button>
        </div>
      </div>

      {quoteError ? <Callout tone="error">{quoteError}</Callout> : null}

      {quoteResult ? (
        <div className="apyx-stack">
          <div className="apyx-fl-quote-meta">
            <span className="apyx-pill info">{quoteResult.direction === 'open' ? `开仓 ${loanSymbol} → apyUSD` : `平仓 apyUSD → ${loanSymbol}`}</span>
            <span className="apyx-mono-sub">
              输入规模：{quoteResult.direction === 'open'
                ? `${formatRawToken(quoteResult.inputAmountRaw, loanDecimals, 2)} ${loanSymbol}`
                : `${formatRawToken(quoteResult.inputAmountRaw, 18, 4)} apyUSD`}
            </span>
            {quoteResult.selected ? (
              <span className="apyx-pill ok">最优路由：{FLASH_LOOP_ROUTER_SHORT[quoteResult.selected.routerMode]}</span>
            ) : (
              <span className="apyx-pill err">无可用路由</span>
            )}
            <span className="apyx-mono-sub">报价时间：{fmtDateTime(quoteResult.quotedAt)}</span>
          </div>
          {quoteResult.reason && !quoteResult.ok ? <Callout tone="warning">{quoteResult.reason}</Callout> : null}

          {quoteResult.sizing ? (
            <div className="apyx-fl-sizing-strip">
              <span>规划本金 <strong>{formatRawToken(quoteResult.sizing.equityUsdc6, loanDecimals, 2)} {loanSymbol}</strong></span>
              <span>闪电贷 <strong>{formatRawToken(quoteResult.sizing.flashAmountUsdc6, loanDecimals, 2)} {loanSymbol}</strong></span>
              <span>LTV <strong>{formatLtvBps(quoteResult.sizing.effectiveOracleLtvBps)}</strong> / 上限 {formatLtvBps(quoteResult.sizing.targetOracleLtvCapBps)}</span>
              <span>预期 HF <strong>{quoteResult.sizing.projectedHf !== null ? quoteResult.sizing.projectedHf.toFixed(3) : '—'}</strong></span>
              {quoteResult.sizing.reason ? <span className="apyx-num-warn">{quoteResult.sizing.reason}</span> : null}
            </div>
          ) : null}

          <div className="table-wrap">
            <table className="data apyx-table apyx-fl-quote-table">
              <thead>
                <tr>
                  <th>路由器</th>
                  <th>状态</th>
                  <th className="num">预计产出</th>
                  <th className="num">最低产出</th>
                  <th className="num">滑点上限</th>
                  <th className="num">预估 Gas</th>
                  <th className="num">耗时</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                {quoteResult.candidates.length === 0 ? (
                  <tr><td colSpan={8}><TableEmpty>暂无路由候选结果</TableEmpty></td></tr>
                ) : quoteResult.candidates.map(cand => {
                  const isWinner = quoteResult.selected?.routerMode === cand.routerMode && cand.ok;
                  const outDec = quoteResult.direction === 'open' ? 18 : loanDecimals;
                  const outSym = quoteResult.direction === 'open' ? 'apyUSD' : loanSymbol;
                  const slipBps = cand.ok ? computeRouteSlippageBps(cand.expectedOutRaw, cand.minOutRaw) : null;
                  return <tr key={cand.routerMode} className={isWinner ? 'apyx-fl-winner-row' : undefined}>
                    <td>
                      <strong>{FLASH_LOOP_ROUTER_SHORT[cand.routerMode]}</strong>
                      {isWinner ? <> <span className="apyx-pill ok">最优</span></> : null}
                    </td>
                    <td>
                      <span className={`apyx-pill ${!cand.ok ? 'err' : cand.executable ? 'ok' : 'muted'}`}>
                        {!cand.ok ? '不可用' : cand.executable ? '可执行' : '只读参考'}
                      </span>
                    </td>
                    <td className="num">{cand.ok ? `${formatRawToken(cand.expectedOutRaw, outDec, 4)} ${outSym}` : '—'}</td>
                    <td className="num">{cand.ok ? `${formatRawToken(cand.minOutRaw, outDec, 4)} ${outSym}` : '—'}</td>
                    <td className="num">{slipBps !== null ? `${slipBps} bp` : '—'}</td>
                    <td className="num">{cand.estimatedGas ? Number(cand.estimatedGas).toLocaleString() : '—'}</td>
                    <td className="num">{cand.latencyMs} ms</td>
                    <td className="apyx-fl-note-cell">
                      {cand.error
                        ?? (cand.executable
                          ? (cand.routeSummary ?? '—')
                          : `仅参考（${cand.routeSummary ?? cand.directSubpath ?? 'Curve / Vault'}）`)}
                    </td>
                  </tr>;
                })}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <p className="apyx-ref-foot">点击「实时比价」查看各路由的预计产出与 Gas。</p>
      )}
    </section>

    {/* 区块 3A-2：主网实盘试单（开仓 / 平仓闭环） */}
    <section
      ref={liveTestCardRef}
      className="apyx-card"
      aria-label="主网实盘试单开仓与平仓闭环"
    >
      <div className="apyx-card-head">
        <div>
          <h3><Zap size={15} aria-hidden="true" /> 主网实盘试单（开仓 / 平仓闭环）</h3>
          <p className="apyx-ref-foot">
            无需启动自动插针监控，即可按小额本金（{FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.min}–{FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.max.toLocaleString()} {loanSymbol}）做主网实盘开仓与全平 / 按比例部分平仓 / 指定路由 / 仅平空单验证；完整执行链上护栏、L205 隔离与 STRC 对冲。
          </p>
        </div>
        <div className="apyx-tabs" role="tablist" aria-label="实盘试单方向">
          <button
            type="button"
            role="tab"
            aria-selected={liveTestTab === 'open'}
            disabled={liveTestActionBusy}
            className={`apyx-seg-btn${liveTestTab === 'open' ? ' active' : ''}`}
            onClick={() => {
              abortOpenPreview();
              abortClosePreview();
              setLiveTestOpenError(null);
              setLiveTestCloseError(null);
              setLiveTestTab('open');
            }}
          >
            开仓试单（{loanSymbol} → apyUSD）
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={liveTestTab === 'close'}
            disabled={liveTestActionBusy}
            className={`apyx-seg-btn${liveTestTab === 'close' ? ' active' : ''}`}
            onClick={() => {
              abortOpenPreview();
              abortClosePreview();
              setLiveTestOpenError(null);
              setLiveTestCloseError(null);
              setLiveTestTab('close');
            }}
          >
            平仓试单（apyUSD → {loanSymbol}）
          </button>
        </div>
      </div>

      {!state.wallet.configured ? (
        <p className="apyx-ref-foot">请先在上方绑定通用循环贷金库（MorphoLoopVault）后再进行主网实盘试单预检与执行。</p>
      ) : liveTestTab === 'open' ? (
        <div className="apyx-stack">
          <div className="apyx-form-grid">
            <div className="apyx-field">
              <label htmlFor="fl-live-test-open-equity">
                试单自有本金（{loanSymbol}，{FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.min}–{FLASH_LOOP_LIVE_TEST_EQUITY_BOUNDS.max}）
              </label>
              <input
                id="fl-live-test-open-equity"
                type="text"
                value={liveTestOpenEquity}
                onChange={e => {
                  abortOpenPreview();
                  setLiveTestOpenError(null);
                  setLiveTestOpenEquity(e.target.value);
                }}
                placeholder="25"
              />
              <div className="apyx-preset-row">
                {(['15', '25', '50', '100'] as const).map(preset => (
                  <button
                    key={preset}
                    type="button"
                    className={`apyx-seg-btn${liveTestOpenEquity.trim() === preset ? ' active' : ''}`}
                    onClick={() => {
                      abortOpenPreview();
                      setLiveTestOpenError(null);
                      setLiveTestOpenEquity(preset);
                    }}
                  >
                    {preset} {loanSymbol}
                  </button>
                ))}
              </div>
            </div>
            <div className="apyx-field">
              <label htmlFor="fl-live-test-open-router">执行路由</label>
              <select
                id="fl-live-test-open-router"
                value={liveTestOpenRouter}
                onChange={e => {
                  abortOpenPreview();
                  setLiveTestOpenError(null);
                  setLiveTestOpenRouter(e.target.value as FlashLoopRouterPreference);
                }}
              >
                {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
                  <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
                ))}
              </select>
            </div>
            <div className="apyx-field apyx-fl-align-end">
              <div className="apyx-btn-row">
                <button
                  type="button"
                  className="button secondary"
                  disabled={liveTestActionBusy || liveTestOpenLoading || busy !== null}
                  onClick={() => void fetchLiveTestOpenPreview()}
                >
                  {liveTestOpenLoading ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Search size={14} aria-hidden="true" />}
                  <span>{liveTestOpenLoading ? '预检中…' : '只读预检与报价'}</span>
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={busy !== null || liveTestActionBusy || liveTestOpenLoading || liveTestOpenEffectiveBlocker !== null}
                  title={liveTestOpenEffectiveBlocker ?? undefined}
                  onClick={() => void handleLiveTestOpen()}
                >
                  <Zap size={14} aria-hidden="true" />
                  <span>{busy === 'fl-live-test-open' ? '提交中…' : '执行实盘开仓试单'}</span>
                </button>
              </div>
            </div>
          </div>

          {liveTestOpenEffectiveBlocker ? (
            <p className="apyx-ref-foot">暂不可开仓试单：{liveTestOpenEffectiveBlocker}</p>
          ) : null}
          {liveTestOpenError ? <Callout tone="error">{liveTestOpenError}</Callout> : null}

          {matchedOpenPreview ? (
            <div className="apyx-stack">
              <div className="apyx-fl-quote-meta">
                <span className={`apyx-pill ${matchedOpenPreview.ok ? 'ok' : 'err'}`}>
                  {matchedOpenPreview.ok ? '开仓预检通过，可执行' : `预检拦截（${matchedOpenPreview.blockers.length} 项阻塞）`}
                </span>
                {matchedOpenPreview.effectiveEquityRaw ? (
                  <span className="apyx-mono-sub">
                    实际本金：{formatRawToken(matchedOpenPreview.effectiveEquityRaw, matchedOpenPreview.loanDecimals, 2)} {matchedOpenPreview.loanSymbol}
                  </span>
                ) : null}
                {matchedOpenPreview.quote?.selected ? (
                  <span className="apyx-pill ok">
                    最优路由：{FLASH_LOOP_ROUTER_SHORT[matchedOpenPreview.quote.selected.routerMode]}
                  </span>
                ) : null}
                <span className="apyx-mono-sub">预检时间：{fmtDateTime(matchedOpenPreview.quotedAt)}</span>
              </div>

              {matchedOpenPreview.sizing ? (
                <div className="apyx-fl-sizing-strip">
                  <span>规划本金 <strong>{formatRawToken(matchedOpenPreview.sizing.equityUsdc6, matchedOpenPreview.loanDecimals, 2)} {matchedOpenPreview.loanSymbol}</strong></span>
                  <span>闪电贷 <strong>{formatRawToken(matchedOpenPreview.sizing.flashAmountUsdc6, matchedOpenPreview.loanDecimals, 2)} {matchedOpenPreview.loanSymbol}</strong></span>
                  <span>LTV <strong>{formatLtvBps(matchedOpenPreview.sizing.effectiveOracleLtvBps)}</strong> / 上限 {formatLtvBps(matchedOpenPreview.sizing.targetOracleLtvCapBps)}</span>
                  <span>预期 HF <strong>{matchedOpenPreview.sizing.projectedHf !== null ? matchedOpenPreview.sizing.projectedHf.toFixed(3) : '—'}</strong></span>
                </div>
              ) : null}

              <div className="apyx-fl-sizing-strip">
                {matchedOpenPreview.guardCheck ? (
                  <span>
                    买价护栏{' '}
                    <strong className={matchedOpenPreview.guardCheck.ok ? 'apyx-num-ok' : 'apyx-num-err'}>
                      {matchedOpenPreview.guardCheck.worstPrice1e8 ? format1e8(matchedOpenPreview.guardCheck.worstPrice1e8, 6) : '—'}
                      {matchedOpenPreview.guardCheck.limitPrice1e8 ? ` / 上限 ${format1e8(matchedOpenPreview.guardCheck.limitPrice1e8, 6)}` : ''}
                    </strong>
                  </span>
                ) : null}
                {matchedOpenPreview.hedgeCheck ? (
                  matchedOpenPreview.hedgeCheck.enabled ? (
                    <>
                      <span>
                        STRC 预计开空{' '}
                        <strong className={matchedOpenPreview.hedgeCheck.ok ? 'apyx-num-ok' : 'apyx-num-err'}>
                          {matchedOpenPreview.hedgeCheck.expectedQty ?? '—'}（~${matchedOpenPreview.hedgeCheck.expectedNotionalUsd ?? '—'}）
                        </strong>
                      </span>
                      {matchedOpenPreview.hedgeCheck.minRequiredEquityUsdc !== null ? (
                        <span>
                          对冲最低本金建议 <strong>≥ {matchedOpenPreview.hedgeCheck.minRequiredEquityUsdc} {matchedOpenPreview.loanSymbol}</strong>
                        </span>
                      ) : null}
                      <span>
                        L205{' '}
                        <strong className={matchedOpenPreview.hedgeCheck.l205Ok ? 'apyx-num-ok' : 'apyx-num-err'}>
                          {matchedOpenPreview.hedgeCheck.l205Ok ? '正常' : '阻断'}
                        </strong>
                      </span>
                    </>
                  ) : (
                    <span>Binance 对冲 <strong>未启用（纯链上）</strong></span>
                  )
                ) : null}
              </div>

              {matchedOpenPreview.blockers.length > 0 ? (
                <Callout tone="error">
                  <ul className="apyx-list">
                    {matchedOpenPreview.blockers.map((b, idx) => <li key={idx}>{b}</li>)}
                  </ul>
                </Callout>
              ) : null}
              {matchedOpenPreview.warnings.length > 0 ? (
                <Callout tone="warning">
                  <ul className="apyx-list">
                    {matchedOpenPreview.warnings.map((w, idx) => <li key={idx}>{w}</li>)}
                  </ul>
                </Callout>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (
        <div className="apyx-stack">
          <div className="apyx-form-grid">
            <div className="apyx-field">
              <label htmlFor="fl-live-test-close-mode">平仓方式</label>
              <select
                id="fl-live-test-close-mode"
                value={liveTestCloseMode}
                onChange={e => {
                  abortClosePreview();
                  setLiveTestCloseError(null);
                  setLiveTestCloseMode(e.target.value as FlashLoopLiveTestCloseMode);
                }}
              >
                <option value="all">全部平仓（清零金库抵押与债务）</option>
                <option value="ratio_25">按比例部分平仓（25% 撤押 · 自动解算安全还债份额）</option>
                <option value="ratio_50">按比例部分平仓（50% 撤押 · 自动解算安全还债份额）</option>
                <option value="position">指定单笔实盘持仓平仓</option>
                <option value="custom">自定义撤回抵押与归还份额</option>
                <option value="short_only">仅平清 Binance STRCUSDT 空单</option>
              </select>
            </div>

            {liveTestCloseMode === 'position' || liveTestCloseMode === 'short_only' || liveTestCloseMode === 'ratio_25' || liveTestCloseMode === 'ratio_50' ? (
              <div className="apyx-field">
                <label htmlFor="fl-live-test-close-pos">
                  {liveTestCloseMode === 'position'
                    ? '目标实盘持仓（必选）'
                    : liveTestCloseMode === 'short_only'
                      ? '目标实盘持仓（单仓可留空自动匹配，多仓必选）'
                      : '目标实盘持仓（可选，留空按金库汇总）'}
                </label>
                <select
                  id="fl-live-test-close-pos"
                  value={liveTestClosePosId}
                  onChange={e => {
                    abortClosePreview();
                    setLiveTestCloseError(null);
                    setLiveTestClosePosId(e.target.value);
                  }}
                >
                  <option value="">
                    {liveTestCloseMode === 'position'
                      ? '请选择实盘持仓'
                      : liveTestCloseMode === 'short_only'
                        ? '自动匹配唯一可平空仓'
                        : '全库按比例'}
                  </option>
                  {activeLivePositions.map(p => {
                    const remShort = computeRemainingShortQty(p.hedgeQty, p.unwoundHedgeQty);
                    return (
                      <option key={p.id} value={p.id}>
                        {shortHex(p.id, 8, 4)} · 本金 {formatFlashLoopSmallAmount(p.equityUsdc)} {loanSymbol} · 抵押 {p.collateralApy.toFixed(4)} apyUSD{remShort > 0 ? ` · 净空 ${remShort}` : ''}
                      </option>
                    );
                  })}
                </select>
              </div>
            ) : null}

            {liveTestCloseMode === 'custom' ? (
              <>
                <div className="apyx-field">
                  <div className="apyx-label-row">
                    <label htmlFor="fl-live-test-custom-apy">撤回抵押（apyUSD）</label>
                    {ps && rawToBigInt(ps.collateral) > 0n ? (
                      <button
                        type="button"
                        className="apyx-seg-btn"
                        onClick={() => {
                          abortClosePreview();
                          setLiveTestCloseError(null);
                          setLiveTestCustomWithdrawApy(formatRawToken(rawToString(ps.collateral), 18, 18));
                        }}
                      >
                        填入全仓
                      </button>
                    ) : null}
                  </div>
                  <input
                    id="fl-live-test-custom-apy"
                    type="text"
                    value={liveTestCustomWithdrawApy}
                    onChange={e => {
                      abortClosePreview();
                      setLiveTestCloseError(null);
                      setLiveTestCustomWithdrawApy(e.target.value);
                    }}
                    placeholder="例如 20.5"
                  />
                </div>
                <div className="apyx-field">
                  <div className="apyx-label-row">
                    <label htmlFor="fl-live-test-custom-shares">归还份额（repayShares 原始整数）</label>
                    {ps && rawToBigInt(ps.borrowShares) > 0n ? (
                      <button
                        type="button"
                        className="apyx-seg-btn"
                        onClick={() => {
                          abortClosePreview();
                          setLiveTestCloseError(null);
                          setLiveTestCustomRepayShares(rawToString(ps.borrowShares) ?? '0');
                        }}
                      >
                        填入全额份额
                      </button>
                    ) : null}
                  </div>
                  <input
                    id="fl-live-test-custom-shares"
                    type="text"
                    value={liveTestCustomRepayShares}
                    onChange={e => {
                      abortClosePreview();
                      setLiveTestCloseError(null);
                      setLiveTestCustomRepayShares(e.target.value);
                    }}
                    placeholder="例如 1000000000000000"
                  />
                </div>
              </>
            ) : null}

            {liveTestCloseMode !== 'short_only' ? (
              <div className="apyx-field">
                <label htmlFor="fl-live-test-close-router">平仓路由</label>
                <select
                  id="fl-live-test-close-router"
                  value={liveTestCloseRouter}
                  onChange={e => {
                    abortClosePreview();
                    setLiveTestCloseError(null);
                    setLiveTestCloseRouter(e.target.value as FlashLoopRouterPreference);
                  }}
                >
                  {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
                    <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
                  ))}
                </select>
              </div>
            ) : null}

            <div className="apyx-field apyx-fl-align-end">
              <div className="apyx-btn-row">
                <button
                  type="button"
                  className="button secondary"
                  disabled={liveTestActionBusy || liveTestCloseLoading || busy !== null}
                  onClick={() => void fetchLiveTestClosePreview()}
                >
                  {liveTestCloseLoading ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Search size={14} aria-hidden="true" />}
                  <span>{liveTestCloseLoading ? '预检中…' : '只读平仓预检'}</span>
                </button>
                <button
                  type="button"
                  className="button primary"
                  disabled={busy !== null || liveTestActionBusy || liveTestCloseLoading || liveTestCloseEffectiveBlocker !== null}
                  title={liveTestCloseEffectiveBlocker ?? undefined}
                  onClick={() => void handleLiveTestClose()}
                >
                  <Layers size={14} aria-hidden="true" />
                  <span>{busy === 'fl-deloop' ? '提交中…' : '执行实盘平仓试单'}</span>
                </button>
              </div>
            </div>
          </div>

          {liveTestCloseEffectiveBlocker ? (
            <p className="apyx-ref-foot">暂不可平仓试单：{liveTestCloseEffectiveBlocker}</p>
          ) : null}
          {liveTestCloseError ? <Callout tone="error">{liveTestCloseError}</Callout> : null}

          {matchedClosePreview ? (
            <div className="apyx-stack">
              <div className="apyx-fl-quote-meta">
                <span className={`apyx-pill ${matchedClosePreview.ok ? 'ok' : 'err'}`}>
                  {matchedClosePreview.ok ? '平仓预检通过，可执行' : `预检拦截（${matchedClosePreview.blockers.length} 项阻塞）`}
                </span>
                {matchedClosePreview.resolvedWithdrawApyRaw ? (
                  <span className="apyx-mono-sub">
                    撤押：{formatRawToken(matchedClosePreview.resolvedWithdrawApyRaw, 18, 4)} apyUSD
                  </span>
                ) : null}
                {matchedClosePreview.resolvedRepayShares !== null && matchedClosePreview.resolvedRepayShares !== undefined ? (
                  <span className="apyx-mono-sub">
                    还债份额：{matchedClosePreview.resolvedRepayShares}
                  </span>
                ) : null}
                {matchedClosePreview.quote?.selected ? (
                  <span className="apyx-pill ok">
                    最优路由：{FLASH_LOOP_ROUTER_SHORT[matchedClosePreview.quote.selected.routerMode]}（预计 {formatRawToken(matchedClosePreview.quote.selected.expectedOutRaw, matchedClosePreview.loanDecimals, 2)} {matchedClosePreview.loanSymbol}）
                  </span>
                ) : null}
                <span className="apyx-mono-sub">预检时间：{fmtDateTime(matchedClosePreview.quotedAt)}</span>
              </div>

              <div className="apyx-fl-sizing-strip">
                {matchedClosePreview.guardCheck ? (
                  <span>
                    卖价护栏{' '}
                    <strong className={matchedClosePreview.guardCheck.ok ? 'apyx-num-ok' : 'apyx-num-err'}>
                      {matchedClosePreview.guardCheck.worstPrice1e8 ? format1e8(matchedClosePreview.guardCheck.worstPrice1e8, 6) : '—'}
                      {matchedClosePreview.guardCheck.limitPrice1e8 ? ` / 下限 ${format1e8(matchedClosePreview.guardCheck.limitPrice1e8, 6)}` : ''}
                    </strong>
                  </span>
                ) : null}
                {matchedClosePreview.ltvCheck ? (
                  <span>
                    平仓后 LTV{' '}
                    <strong className={matchedClosePreview.ltvCheck.ok ? 'apyx-num-ok' : 'apyx-num-err'}>
                      {formatLtvBps(matchedClosePreview.ltvCheck.beforeLtvBps)} → {formatLtvBps(matchedClosePreview.ltvCheck.afterLtvBps)}
                    </strong>
                  </span>
                ) : null}
                {matchedClosePreview.topUpCheck ? (
                  <span>
                    补足需求{' '}
                    <strong className={matchedClosePreview.topUpCheck.ok ? 'apyx-num-ok' : 'apyx-num-err'}>
                      {formatRawToken(matchedClosePreview.topUpCheck.topUpNeededAtExpectedRaw, matchedClosePreview.loanDecimals, 2)} / 上限 {formatRawToken(matchedClosePreview.topUpCheck.topUpBudgetRaw, matchedClosePreview.loanDecimals, 2)} {matchedClosePreview.loanSymbol}
                    </strong>
                  </span>
                ) : null}
                {matchedClosePreview.unwindCheck?.applicable ? (
                  <span>
                    STRC 空单{' '}
                    <strong>
                      净空 {matchedClosePreview.unwindCheck.currentNetShort} → 预计平 {matchedClosePreview.unwindCheck.estimatedUnwindQty}（残余 {matchedClosePreview.unwindCheck.remainingShortAfterClose}）
                    </strong>
                  </span>
                ) : null}
              </div>

              {matchedClosePreview.blockers.length > 0 ? (
                <Callout tone="error">
                  <ul className="apyx-list">
                    {matchedClosePreview.blockers.map((b, idx) => <li key={idx}>{b}</li>)}
                  </ul>
                </Callout>
              ) : null}
              {matchedClosePreview.warnings.length > 0 ? (
                <Callout tone="warning">
                  <ul className="apyx-list">
                    {matchedClosePreview.warnings.map((w, idx) => <li key={idx}>{w}</li>)}
                  </ul>
                </Callout>
              ) : null}
            </div>
          ) : null}
        </div>
      )}
    </section>

    {/* 区块 3B：运行控制与单块手动执行台 */}
    <section className="apyx-card" aria-label="单块循环贷运行控制">
      <div className="apyx-card-head">
        <h3><Zap size={15} aria-hidden="true" /> 运行控制</h3>
        <span className={`apyx-pill ${FLASH_LOOP_STATUS_TONES[state.status]}`}>
          {FLASH_LOOP_STATUS_LABELS[state.status]} · 会话 {shortHex(state.sessionId, 8, 4)}
        </span>
      </div>

      <div className="apyx-btn-row">
        <button
          type="button"
          className="button secondary"
          disabled={busy !== null || (state.status === 'running' && state.mode === 'observe')}
          onClick={() => void handleStart('observe')}
        >
          <Play size={14} aria-hidden="true" /> 启动观察模式
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy !== null || liveBlocker !== null || (state.status === 'running' && state.mode === 'live')}
          title={liveBlocker ?? undefined}
          onClick={() => void handleStart('live')}
        >
          <Zap size={14} aria-hidden="true" /> 启动实盘
        </button>
        <button
          type="button"
          className="button secondary"
          disabled={busy !== null || state.status !== 'running'}
          onClick={() => void handleScopedControl('pause')}
        >
          <Pause size={14} aria-hidden="true" /> 暂停新开仓
        </button>
        <button
          type="button"
          className="button secondary"
          disabled={busy !== null || (state.status !== 'running' && state.status !== 'paused')}
          onClick={() => void handleScopedControl('stop')}
        >
          <Square size={14} aria-hidden="true" /> 停止会话
        </button>
      </div>
      {liveBlocker ? <p className="apyx-ref-foot">无法启动实盘：{liveBlocker}</p> : null}
      {hasRevertCircuitBreaker && state.wallet.configured ? (
        <Callout
          tone="warning"
          action={{
            label: busy === 'fl-reset-reverts' ? '重置中…' : '重置连续回滚熔断',
            onClick: () => { if (busy === null) void handleResetReverts(); },
          }}
        >
          {state.stats.consecutiveReverts < state.config.maxConsecutiveReverts && state.haltReason
            ? `已触发模拟回滚熔断（${state.haltReason}；连续回滚 ${state.stats.consecutiveReverts}/${state.config.maxConsecutiveReverts}）。排查滑点、Morpho 流动性或 Gas 原因后可手动重置，重置后不会自动启动实盘。`
            : `连续回滚已达上限（${state.stats.consecutiveReverts}/${state.config.maxConsecutiveReverts}）${state.haltReason ? `（${state.haltReason}）` : ''}。排查滑点、Morpho 流动性或 Gas 原因后可手动重置，重置后不会自动启动实盘。`}
        </Callout>
      ) : null}

      <div className="apyx-vault-emg-grid">
        <div className="apyx-subcard">
          <div className="apyx-subcard-head">
            <h3>手动开仓</h3>
          </div>
          <div className="apyx-fl-inline-2">
            <div className="apyx-field">
              <label>自有本金（{loanSymbol}）</label>
              <input type="text" value={manualEquityUsdc} onChange={e => setManualEquityUsdc(e.target.value)} />
            </div>
            <div className="apyx-field">
              <label>路由偏好</label>
              <select value={manualRouterPref} onChange={e => setManualRouterPref(e.target.value as FlashLoopRouterPreference)}>
                {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
                  <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="apyx-btn-row">
            <button
              type="button"
              className="button primary"
              disabled={busy !== null || state.status !== 'running' || (!state.wallet.configured && state.mode !== 'observe')}
              title={state.status !== 'running' ? '请先启动观察或实盘会话' : (!state.wallet.configured && state.mode !== 'observe' ? '实盘需先绑定金库' : undefined)}
              onClick={() => void handleManualTrigger()}
            >
              <Zap size={14} aria-hidden="true" /> 立即开仓
            </button>
          </div>
        </div>

        <div className="apyx-subcard apyx-danger-zone">
          <div className="apyx-subcard-head">
            <h3><AlertTriangle size={14} aria-hidden="true" /> 应急平仓与锁定</h3>
            <span className="apyx-pill err">高危操作</span>
          </div>
          <p className="apyx-ref-foot">
            全部平仓不借闪电贷，Morpho 利用率 100% 时也能退出；锁定金库后只能由冷钱包 Owner 调用 <code>unpause()</code> 解除。
          </p>
          <div className="apyx-btn-row">
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null || (!state.wallet.configured && state.mode !== 'observe' && !state.activePositions.some(p => p.mode === 'observe'))}
              onClick={() => void handleManualDeLoop({ closeAll: true, routerPreference: 'auto' })}
            >
              <Layers size={14} aria-hidden="true" /> 全部平仓 (executeDeLoop)
            </button>
            <button
              type="button"
              className="button secondary"
              disabled={busy !== null || !state.wallet.configured || Boolean(vs?.paused)}
              onClick={() => void handleEmergencyPause()}
            >
              <Lock size={14} aria-hidden="true" /> 锁定金库 (emergencyPause)
            </button>
            {hasRevertCircuitBreaker && state.wallet.configured ? (
              <button
                type="button"
                className="button secondary"
                disabled={busy !== null}
                onClick={() => void handleResetReverts()}
              >
                <RefreshCw size={14} aria-hidden="true" /> 重置连续回滚熔断
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </section>

    {/* 区块 3C：策略参数配置表单（带 L089 乐观锁 + 实时防周末陈旧 CR 杠杆/HF 预演） */}
    <section className="apyx-card" aria-label="循环贷策略参数配置">
      <div className="apyx-card-head">
        <div>
          <h3><Sliders size={15} aria-hidden="true" /> 策略参数</h3>
          <p className="apyx-ref-foot">配置版本 #{state.revision} · 编辑期间不会被后台刷新覆盖</p>
        </div>
        <div className="apyx-btn-row">
          {serverRevAhead ? (
            <button
              type="button"
              className="apyx-seg-btn"
              onClick={() => setDraftState({ rev: state.revision, dirty: false, draft: flashLoopConfigToDraft(state.config) })}
            >
              载入最新 (#{state.revision})
            </button>
          ) : null}
          {draftState.dirty ? (
            <button
              type="button"
              className="apyx-seg-btn"
              onClick={() => setDraftState({ rev: state.revision, dirty: false, draft: flashLoopConfigToDraft(state.config) })}
            >
              放弃修改
            </button>
          ) : null}
          <button
            type="button"
            className="apyx-seg-btn"
            disabled={busy !== null}
            onClick={() => mutateDraft(prev => applyFlashLoopMarketPresetToDraft(prev))}
          >
            应用当前市场推荐
          </button>
          <button type="button" className="button primary" disabled={busy !== null || !draftState.dirty} onClick={() => void handleSaveConfig()}>
            <Save size={14} aria-hidden="true" /> {busy === 'fl-config' ? '保存中…' : '保存参数'}
          </button>
        </div>
      </div>

      {serverRevAhead ? (
        <Callout tone="warning">后台配置已更新到 #{state.revision}（你的草稿基于 #{draftState.rev}），请先「载入最新」再保存，否则会冲突。</Callout>
      ) : null}

      {/* 防周末陈旧 CR 杠杆与健康因子实时预演条 */}
      <div className={`apyx-fl-preview-bar${leveragePreview.weekendClamped || showVaultMaxLtvClampWarn ? ' warn' : ''}`}>
        <div className="apyx-fl-preview-items">
          <span>
            锚定 CR <strong>{fmtRatio(leveragePreview.conservativeAnchorCr, 5)}</strong>
          </span>
          <span>
            LTV 上限 <strong>{leveragePreview.targetOracleLtvCapPct.toFixed(2)}%</strong>
          </span>
          <span>
            闪电贷 <strong>{fmtCompactUsd(leveragePreview.estFlashUsdc)}</strong>（杠杆 <strong>{leveragePreview.estLeverage.toFixed(2)}×</strong>）
          </span>
          <span>
            预言机 HF <strong>{leveragePreview.estOracleHf !== null ? leveragePreview.estOracleHf.toFixed(3) : '—'}</strong>
            {leveragePreview.weekendClamped && leveragePreview.estRealAnchorHf !== null
              ? <> · 周一补跌后 HF <strong>{leveragePreview.estRealAnchorHf.toFixed(3)}</strong></>
              : null}
          </span>
        </div>
        <small>{leveragePreview.note}</small>
        {showVaultMaxLtvClampWarn ? (
          <small className="apyx-num-warn">
            ⚠️ 金库链上 maxLtvBps（{formatLtvBps(vs?.maxLtvBps)}）低于策略最高目标 LTV（{draftMaxTargetLtvPct.toFixed(2)}%），开仓将强制钳制在合约上限；{draftState.dirty
              ? '请先保存下方策略参数，再到上方 Owner 操作台由 Safe 调高 maxLtvBps。'
              : '建议在上方 Owner 操作台由 Safe 调高 maxLtvBps。'}
          </small>
        ) : null}
      </div>

      {showVaultMaxLtvClampWarn ? (
        <Callout tone="warning">
          金库合约护栏 <code>maxLtvBps</code>（{formatLtvBps(vs?.maxLtvBps)}）低于策略最高目标 LTV（{draftMaxTargetLtvPct.toFixed(2)}%）。实盘与预演将强制钳制在 <code>min(档位目标 LTV, vaultMaxLtvBps)</code> 以防链上回滚；{draftState.dirty
            ? <>下方配置尚有未保存改动，请先点击「保存参数」落盘后，再到上方冷钱包 Owner 操作台执行 <code>setGuardConfig</code> 并点击「按当前净值推荐护栏」。</>
            : <>如需释放高档 LTV，请到上方冷钱包 Owner 操作台执行 <code>setGuardConfig</code> 并点击「按当前净值推荐护栏」。</>}
        </Callout>
      ) : null}

      <div className="apyx-form-grid">
        <div className="apyx-field">
          <label>目标 Morpho 市场</label>
          <select
            disabled={busy !== null}
            value={draftState.draft.marketKey}
            onChange={e => {
              const nextMarket = e.target.value as FlashLoopMarketKey;
              mutateDraft(prev => applyFlashLoopMarketSwitchToDraft(prev, nextMarket));
            }}
          >
            {(Object.keys(FLASH_LOOP_MARKET_LABELS) as FlashLoopMarketKey[]).map(k => (
              <option key={k} value={k}>{FLASH_LOOP_MARKET_LABELS[k]}</option>
            ))}
          </select>
        </div>

        <div className="apyx-subcard apyx-field-span-3 apyx-fl-ladder-card" aria-label="折价阶梯入场">
          <div className="apyx-subcard-head">
            <strong>折价阶梯入场（按折价深度分档解锁累计负债上限与目标 LTV，1–5 档；折价未到首档时手动开仓按首档执行）</strong>
            <div className="apyx-btn-row">
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null}
                onClick={() => mutateDraft(prev => applyFlashLoopDiscountLadderPresetToDraft(prev))}
              >
                一键填入推荐 3 档
              </button>
              <button
                type="button"
                className="apyx-seg-btn"
                disabled={busy !== null || draftState.draft.discountLadder.length >= 5}
                onClick={() => mutateDraft(prev => ({
                  ...prev,
                  discountLadder: [...prev.discountLadder, createNextLadderRungDraft(prev)],
                }))}
              >
                + 新增档位
              </button>
            </div>
          </div>

          <div className="apyx-fl-ladder-list">
            {draftState.draft.discountLadder.map((rung, idx) => {
              const isMatched = leveragePreview.activeLadderRungIndex === idx;
              const updateRung = (patch: Partial<FlashLoopConfigDraft['discountLadder'][number]>) => {
                mutateDraft(prev => ({
                  ...prev,
                  discountLadder: prev.discountLadder.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
                }));
              };
              return (
                <div key={idx} className={`apyx-fl-ladder-row${isMatched ? ' active' : ''}`}>
                  <div className="apyx-subcard-head">
                    <div className="apyx-btn-row">
                      <strong>第 {idx + 1} 档</strong>
                      {isMatched ? <span className="apyx-pill ok">当前命中</span> : null}
                    </div>
                    <button
                      type="button"
                      className="apyx-seg-btn"
                      aria-label={`移除第 ${idx + 1} 档`}
                      disabled={busy !== null || draftState.draft.discountLadder.length <= 1}
                      onClick={() => mutateDraft(prev => (prev.discountLadder.length <= 1 ? prev : {
                        ...prev,
                        discountLadder: prev.discountLadder.filter((_, i) => i !== idx),
                      }))}
                    >
                      移除
                    </button>
                  </div>
                  <div className="apyx-fl-ladder-fields">
                    <div className="apyx-field">
                      <label>最低折价（%，{getFlashLoopMinDiscountMin(draftState.draft.marketKey)}–40）</label>
                      <input
                        type="text"
                        aria-label={`第 ${idx + 1} 档最低折价(%)`}
                        value={rung.minDiscountPct}
                        onChange={e => updateRung({ minDiscountPct: e.target.value })}
                      />
                    </div>
                    <div className="apyx-field">
                      <label>累计负债上限（%，5–100）</label>
                      <input
                        type="text"
                        aria-label={`第 ${idx + 1} 档累计负债比例(%)`}
                        value={rung.maxDebtSharePct}
                        onChange={e => updateRung({ maxDebtSharePct: e.target.value })}
                      />
                    </div>
                    <div className="apyx-field">
                      <label>目标 LTV（%，10–78）</label>
                      <input
                        type="text"
                        aria-label={`第 ${idx + 1} 档目标 LTV(%)`}
                        value={rung.targetSafeLtvPct}
                        onChange={e => updateRung({ targetSafeLtvPct: e.target.value })}
                      />
                    </div>
                    <div className="apyx-field">
                      <label>休市 LTV（%，10–78，须 ≤ 本档目标）</label>
                      <input
                        type="text"
                        aria-label={`第 ${idx + 1} 档休市 LTV(%)`}
                        value={rung.offHoursMaxSafeLtvPct}
                        onChange={e => updateRung({ offHoursMaxSafeLtvPct: e.target.value })}
                      />
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {!draftValidation.ok ? (
            <Callout tone="warning">阶梯/参数校验未通过：{draftValidation.error}</Callout>
          ) : (
            <Callout tone="info">
              {`阶梯配置合法（共 ${draftState.draft.discountLadder.length} 档 · 首档触发 ${draftState.draft.discountLadder[0]?.minDiscountPct ?? '—'}% · 最高目标 LTV ${draftMaxTargetLtvPct}% · 持仓休市降杠杆线 ${draftHoldOffHoursPct}%）`}
            </Callout>
          )}
        </div>

        {draftField('maxDiscountPct', '防接飞刀最高折价上限（%，8–60，须高于最高档）')}
        {draftField('targetExitCrRatioPct', '平仓目标比率（%，85–105，须高于 100 − 首档折价）')}
        {draftField('equityPerTradeUsdc', '单笔本金（100–1M，余额不足时按余额缩量）')}
        {draftField('maxTotalDebtUsdc', '总负债上限（0–10M）')}
        {draftField('emergencyDeLoopLtvPct', '紧急减仓 LTV（%，须比最高档目标 LTV 高 3% 以上）')}
        <label className="apyx-check">
          <input type="checkbox" checked={draftState.draft.enableBinanceHedge} onChange={e => mutateDraft({ enableBinanceHedge: e.target.checked })} />
          <span>用 Binance STRCUSDT 空单对冲</span>
        </label>
        {draftField('hedgeRatio', 'STRC 对冲比率（0.5–1.0）')}

        <details
          className="apyx-details apyx-field-span-3"
          open={advOpen}
          onToggle={e => setAdvOpen(e.currentTarget.open)}
        >
          <summary>
            <ChevronDown size={15} aria-hidden="true" />
            <span>高级参数（CR 熔断、流动性缓冲、STRC 急跌暂停、路由、Gas 与提交通道，通常保持默认即可）</span>
          </summary>
          <div className="apyx-details-body">
            {advancedDraftError ? (
              <Callout tone="warning">高级参数校验未通过：{advancedDraftError}</Callout>
            ) : null}
            <div className="apyx-form-grid">
              {draftField('crDropStepPct', 'CR 单次骤降熔断步长（%，0.5–20）')}
              {draftField('minCappedCr', '最低允许官方 Capped CR（0.10–0.99）')}
              {draftField('morphoLiquidityBufferPct', 'Morpho 流动性缓冲（%，50–95）')}
              {draftField('maxStrcDropPct', 'STRC 急跌阈值（%，1–30）')}
              {draftField('cooldownSec', 'STRC 急跌后暂停开仓（秒，12–3600）')}
              {draftField('maxConsecutiveReverts', '连续回滚上限（1–10）')}
              {draftField('hedgeMaxSpreadBps', '对冲点差上限（bps，10–500）')}
              <div className="apyx-field">
                <label>路由偏好</label>
                <select value={draftState.draft.routerPreference} onChange={e => mutateDraft({ routerPreference: e.target.value as FlashLoopRouterPreference })}>
                  {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
                    <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
                  ))}
                </select>
              </div>
              {draftField('maxSlippageBps', '最大滑点（bps，10–500）')}
              <div className="apyx-field">
                <label>交易提交通道</label>
                <select value={draftState.draft.submitMode} onChange={e => mutateDraft({ submitMode: e.target.value as FlashLoopSubmitMode })}>
                  {(Object.keys(FLASH_LOOP_SUBMIT_LABELS) as FlashLoopSubmitMode[]).map(k => (
                    <option key={k} value={k}>{FLASH_LOOP_SUBMIT_LABELS[k]}</option>
                  ))}
                </select>
              </div>
              {draftField('maxGasGwei', '最高 Gas 费（gwei，5–500）')}
              {draftField('priorityFeeGwei', '优先小费（gwei，0.1–100）')}
              <label className="apyx-check">
                <input type="checkbox" checked={draftState.draft.dynamicPriorityFee} onChange={e => mutateDraft({ dynamicPriorityFee: e.target.checked })} />
                <span>启用盈利驱动动态优先小费（高竞争开仓按净利出价）</span>
              </label>
              {draftField('maxBribeEth', '单笔 Operator 贿赂上限（ETH，0–1，默认 0 禁用）')}
              {draftField('minEthGas', 'Gas 余额下限（ETH，0.002–5）')}
              {draftField('blockDeadlineOffset', '截止块数（1–10）')}
              <label className="apyx-check">
                <input type="checkbox" checked={draftState.draft.mevShareEnabled} onChange={e => mutateDraft({ mevShareEnabled: e.target.checked })} />
                <span>订阅 Flashbots MEV-Share SSE 同块 Backrun</span>
              </label>
              <div className="apyx-field apyx-field-span-2">
                <label>WebSocket RPC 节点</label>
                <p className="apyx-ref-foot">
                  当前：<code>{state.wallet.wsRpcHost ?? '未配置（用 HTTP 轮询）'}</code>，在上方「RPC 节点与解绑」中修改。
                </p>
              </div>

              <div className="apyx-field apyx-field-span-3">
                <div className="apyx-label-row">
                  <label>Builder / Relay 端点（每行一个 https://&lt;host&gt;，不带路径或参数，最多 12 个）</label>
                  <button
                    type="button"
                    className="apyx-seg-btn"
                    onClick={() => mutateDraft({ builderEndpointsText: DEFAULT_FLASH_LOOP_BUILDERS.join('\n') })}
                  >
                    恢复默认
                  </button>
                </div>
                <textarea
                  className="apyx-fl-textarea"
                  rows={3}
                  value={draftState.draft.builderEndpointsText}
                  onChange={e => mutateDraft({ builderEndpointsText: e.target.value })}
                />
              </div>

              <div className="apyx-field apyx-field-span-3">
                <label>执行端多 RPC 备选节点列表（每行一个主网 https:// 或内网 http://，最多 6 个，留空走单主 RPC）</label>
                <textarea
                  className="apyx-fl-textarea"
                  rows={2}
                  value={draftState.draft.rpcUrlsText}
                  onChange={e => mutateDraft({ rpcUrlsText: e.target.value })}
                  placeholder="https://ethereum-rpc.publicnode.com"
                />
              </div>
            </div>
          </div>
        </details>
      </div>
    </section>

    {/* 区块 4A：活动持仓表 */}
    <section className="apyx-card" aria-label="循环贷活动持仓">
      <div className="apyx-card-head">
        <h3>当前持仓（{state.activePositions.length}）</h3>
      </div>
      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>时间 / 仓位</th>
              <th>模式 / 状态</th>
              <th className="num">本金 / 负债 ({loanSymbol})</th>
              <th className="num">抵押 apyUSD</th>
              <th className="num">入场价 / 锚 CR</th>
              <th>路由 / 开仓 Tx</th>
              <th className="num">STRC 空单 / 均价</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {state.activePositions.length === 0 ? (
              <tr><td colSpan={8}><TableEmpty>暂无持仓</TableEmpty></td></tr>
            ) : state.activePositions.map(pos => {
              const remainingShort = computeRemainingShortQty(pos.hedgeQty, pos.unwoundHedgeQty);
              const totalShort = Number(pos.hedgeQty ?? 0);
              return <tr key={pos.id}>
                <td>
                  <div>{fmtDateTime(pos.createdAt)}</div>
                  <span className="apyx-cell-sub apyx-mono">{shortHex(pos.id, 8, 4)}</span>
                </td>
                <td>
                  <span className={`apyx-pill ${pos.mode === 'live' ? 'info' : 'muted'}`}>{pos.mode === 'live' ? '实盘' : '观察'}</span>{' '}
                  <span className={`apyx-pill ${FLASH_LOOP_POS_STATUS_TONES[pos.status]}`}>{FLASH_LOOP_POS_STATUS_LABELS[pos.status]}</span>
                  {pos.attentionReason ? <small className="apyx-cell-sub apyx-num-err">{pos.attentionReason}</small> : null}
                </td>
                <td className="num">
                  {loanSymbol === 'USDC'
                    ? `$${formatFlashLoopSmallAmount(pos.equityUsdc)} / $${formatFlashLoopSmallAmount(pos.debtUsdc)}`
                    : `${formatFlashLoopSmallAmount(pos.equityUsdc)} / ${formatFlashLoopSmallAmount(pos.debtUsdc)} ${loanSymbol}`}
                </td>
                <td className="num">{pos.collateralApy.toFixed(4)}</td>
                <td className="num">{fmtUsdPrice(pos.entryPriceUsdc)} / {fmtRatio(pos.entryAnchorCr, 4)}</td>
                <td>
                  <span>{FLASH_LOOP_ROUTER_SHORT[pos.routerUsed]}</span>
                  {pos.openTxHash ? (
                    <a href={etherscanTxUrl(pos.openTxHash)} target="_blank" rel="noreferrer noopener" className="apyx-cell-sub apyx-link">
                      {shortHex(pos.openTxHash, 8, 6)} <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  ) : null}
                </td>
                <td className="num">
                  {totalShort > 0
                    ? (remainingShort > 0
                      ? `净空 ${remainingShort} / 总 ${pos.hedgeQty} @ ${pos.hedgeAvgPrice ?? '—'}`
                      : `已平空（总 ${pos.hedgeQty}）`)
                    : '未对冲'}
                </td>
                <td>
                  <div className="apyx-btn-row">
                    <button
                      type="button"
                      className="apyx-seg-btn"
                      disabled={busy !== null}
                      onClick={() => void handleManualDeLoop({ positionId: pos.id, routerPreference: 'auto' })}
                    >
                      平仓
                    </button>
                    {pos.mode === 'live' ? (
                      <button
                        type="button"
                        className="apyx-seg-btn"
                        disabled={busy !== null || liveTestActionBusy}
                        onClick={() => {
                          abortClosePreview();
                          setLiveTestTab('close');
                          setLiveTestCloseMode('position');
                          setLiveTestClosePosId(pos.id);
                          setLiveTestClosePreview(null);
                          setLiveTestCloseError(null);
                          liveTestCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        }}
                      >
                        带入平仓试单
                      </button>
                    ) : null}
                    {remainingShort > 0 ? (
                      <button
                        type="button"
                        className="apyx-seg-btn"
                        disabled={busy !== null}
                        onClick={() => void handleManualDeLoop({ positionId: pos.id, forceCloseShortOnly: true })}
                      >
                        仅平空单
                      </button>
                    ) : null}
                    {pos.status === 'attention' ? (
                      <button
                        type="button"
                        className="apyx-seg-btn"
                        disabled={busy !== null}
                        onClick={() => void handleDismissPosition(pos.id)}
                      >
                        核实归档
                      </button>
                    ) : null}
                  </div>
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>

    {/* 区块 4B：UnlockReceipt 3–20 天解锁凭证追踪表 */}
    <section className="apyx-card" aria-label="UnlockReceipt 解锁凭证追踪">
      <div className="apyx-card-head">
        <div>
          <h3>赎回解锁凭证（{state.unlocks.length}）</h3>
          <p className="apyx-ref-foot">
            合约 <code>{shortHex(FLASH_LOOP_CONTRACTS.unlockReceipt, 10, 6)}</code>：发起时扣 0.10% 预付费，不可退、不可撤销；<strong>前 3 天锁定</strong>，之后费率从 2.60% 线性降到第 20 天的 0.10%。
          </p>
        </div>
        <div className="apyx-inline-form">
          <input
            type="text"
            placeholder="输入 tokenId"
            value={trackTokenId}
            onChange={e => setTrackTokenId(e.target.value)}
          />
          <button type="button" className="button secondary" disabled={trackLoading} onClick={() => void handleTrackUnlock()}>
            {trackLoading ? '查询中…' : '查询凭证'}
          </button>
        </div>
      </div>

      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>Token ID</th>
              <th className="num">解锁 apyUSD</th>
              <th className="num">预计净 apxUSD</th>
              <th>发起 / 可领时间</th>
              <th>当前费率</th>
              <th>状态</th>
              <th>操作</th>
            </tr>
          </thead>
          <tbody>
            {state.unlocks.length === 0 ? (
              <tr><td colSpan={7}><TableEmpty>暂无凭证，在上方输入 tokenId 查询</TableEmpty></td></tr>
            ) : state.unlocks.map(u => {
              const feeInfo = computeUnlockReceiptFeeInfo(u.createdAt, nowMs);
              const claimed = u.status === 'claimed' || Boolean(u.claimTxHash);
              const claimable = !claimed && (u.isClaimable ?? feeInfo.phase !== 'locked');
              return <tr key={u.tokenId}>
                <td className="apyx-mono">#{u.tokenId}</td>
                <td className="num">{rawToBigInt(u.apyShares) > 0n ? `${formatRawToken(u.apyShares, 18, 4)} apyUSD` : '—'}</td>
                <td className="num">{formatRawToken(u.previewClaimAssets || u.netApxAssets, 18, 4)} apxUSD</td>
                <td>
                  <div>{fmtDateTime(u.createdAt)}</div>
                  <span className="apyx-cell-sub">可领：{fmtDateTime(u.claimableAt)}</span>
                </td>
                <td className="apyx-fl-note-cell">{claimed ? '已领取' : feeInfo.label}</td>
                <td>
                  <span className={`apyx-pill ${claimed ? 'muted' : claimable ? 'ok' : 'warn'}`}>
                    {claimed ? '已领取' : claimable ? '可领取' : '锁定中'}
                  </span>
                </td>
                <td>
                  {claimed && u.claimTxHash ? (
                    <a href={etherscanTxUrl(u.claimTxHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">
                      查看 Tx <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  ) : (
                    <span className="apyx-mono-sub">
                      {claimable ? '用冷钱包领取' : '锁定中'}
                    </span>
                  )}
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </section>

    {/* 区块 4C：近期单块交易与多 Builder 扇出回执表 */}
    <section className="apyx-card" aria-label="单块执行与多 Builder 回执">
      <div className="apyx-card-head">
        <h3>近期执行回执（{state.recentTxs.length}）</h3>
      </div>
      <div className="table-wrap">
        <table className="data apyx-table apyx-exec-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>动作 / 模式</th>
              <th>状态</th>
              <th className="num">目标块 → 确认块</th>
              <th>路由 / 通道</th>
              <th>Builder 受理</th>
              <th className="num">Gas / 费用</th>
              <th>交易 / 备注</th>
            </tr>
          </thead>
          <tbody>
            {state.recentTxs.length === 0 ? (
              <tr><td colSpan={8}><TableEmpty>暂无执行记录</TableEmpty></td></tr>
            ) : state.recentTxs.map(tx => (
              <tr key={tx.id}>
                <td>{fmtDateTime(tx.createdAt)}</td>
                <td>
                  <strong>{FLASH_LOOP_TX_KIND_LABELS[tx.kind]}</strong>{' '}
                  <span className={`apyx-pill ${tx.mode === 'live' ? 'info' : 'muted'}`}>{tx.mode === 'live' ? '实盘' : '观察'}</span>
                </td>
                <td><span className={`apyx-pill ${FLASH_LOOP_TX_STATUS_TONES[tx.status]}`}>{FLASH_LOOP_TX_STATUS_LABELS[tx.status]}</span></td>
                <td className="num apyx-mono">
                  {tx.targetBlock ?? '—'} → {tx.blockNumber ?? '—'}
                </td>
                <td>
                  {tx.routerMode ? FLASH_LOOP_ROUTER_SHORT[tx.routerMode] : '—'}
                  <span className="apyx-cell-sub">{tx.submitMode}</span>
                </td>
                <td>{parseBuilderSummaryBadge(tx.builderSummaryJson)}</td>
                <td className="num">
                  {tx.gasUsed ? Number(tx.gasUsed).toLocaleString() : '—'}
                  {tx.feeEth !== null ? <span className="apyx-cell-sub">{tx.feeEth.toFixed(5)} ETH</span> : null}
                </td>
                <td className="apyx-fl-note-cell">
                  {tx.txHash ? (
                    <a href={etherscanTxUrl(tx.txHash)} target="_blank" rel="noreferrer noopener" className="apyx-link apyx-mono">
                      {shortHex(tx.txHash, 10, 6)} <ExternalLink size={11} aria-hidden="true" />
                    </a>
                  ) : '—'}
                  {tx.error ? <small className="apyx-cell-sub apyx-num-err">{tx.error}</small> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>

    {/* 折叠：历史仓位与执行归档查询 */}
    <details
      className="apyx-details"
      onToggle={e => {
        if ((e.currentTarget as HTMLDetailsElement).open && !historyData && !historyLoading) {
          void loadHistory(historyMode);
        }
      }}
    >
      <summary>
        <ChevronDown size={15} aria-hidden="true" />
        <span>历史记录</span>
      </summary>
      <div className="apyx-details-body">
        <div className="apyx-btn-row">
          <div className="apyx-tabs" role="tablist" aria-label="历史模式筛选">
            {(['all', 'live', 'observe'] as const).map(m => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={historyMode === m}
                className={`apyx-seg-btn${historyMode === m ? ' active' : ''}`}
                onClick={() => {
                  setHistoryMode(m);
                  void loadHistory(m);
                }}
              >
                {m === 'all' ? '全部' : m === 'live' ? '实盘' : '观察'}
              </button>
            ))}
          </div>
          <button type="button" className="apyx-seg-btn" disabled={historyLoading} onClick={() => void loadHistory(historyMode)}>
            <RefreshCw size={12} className={historyLoading ? 'spin' : undefined} aria-hidden="true" /> 刷新历史
          </button>
        </div>

        {historyError ? <Callout tone="error">{historyError}</Callout> : null}

        <div className="table-wrap">
          <table className="data apyx-table apyx-exec-table">
            <thead>
              <tr>
                <th>开仓 / 平仓时间</th>
                <th>模式 / 状态</th>
                <th className="num">本金 / 负债</th>
                <th className="num">抵押 apyUSD</th>
                <th>路由</th>
                <th className="num">已实现盈亏</th>
                <th>开 / 平 Tx</th>
              </tr>
            </thead>
            <tbody>
              {!historyData || historyData.items.length === 0 ? (
                <tr><td colSpan={7}><TableEmpty>{historyLoading ? '正在读取循环贷历史…' : '暂无循环贷历史记录'}</TableEmpty></td></tr>
              ) : historyData.items.map(item => (
                <tr key={item.id}>
                  <td>
                    <div>{fmtDateTime(item.createdAt)}</div>
                    <span className="apyx-cell-sub">平：{fmtDateTime(item.closedAt)}</span>
                  </td>
                  <td>
                    <span className={`apyx-pill ${item.mode === 'live' ? 'info' : 'muted'}`}>{item.mode === 'live' ? '实盘' : '观察'}</span>{' '}
                    <span className={`apyx-pill ${FLASH_LOOP_POS_STATUS_TONES[item.status]}`}>{FLASH_LOOP_POS_STATUS_LABELS[item.status]}</span>
                  </td>
                  <td className="num">
                    {loanSymbol === 'USDC'
                      ? `$${formatFlashLoopSmallAmount(item.equityUsdc)} / $${formatFlashLoopSmallAmount(item.debtUsdc)}`
                      : `${formatFlashLoopSmallAmount(item.equityUsdc)} / ${formatFlashLoopSmallAmount(item.debtUsdc)} ${loanSymbol}`}
                  </td>
                  <td className="num">{item.collateralApy.toFixed(4)}</td>
                  <td>{FLASH_LOOP_ROUTER_SHORT[item.routerUsed]}</td>
                  <td className={`num${(item.realizedPnlUsdc ?? 0) > 0 ? ' apyx-num-ok' : (item.realizedPnlUsdc ?? 0) < 0 ? ' apyx-num-err' : ''}`}>
                    {item.realizedPnlUsdc !== null ? `${item.realizedPnlUsdc >= 0 ? '+' : '-'}$${Math.abs(item.realizedPnlUsdc).toFixed(2)}` : '—'}
                  </td>
                  <td className="apyx-mono">
                    {item.openTxHash ? <a href={etherscanTxUrl(item.openTxHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">{shortHex(item.openTxHash, 6, 4)}</a> : '—'}
                    {' / '}
                    {item.closeTxHash ? <a href={etherscanTxUrl(item.closeTxHash)} target="_blank" rel="noreferrer noopener" className="apyx-link">{shortHex(item.closeTxHash, 6, 4)}</a> : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {historyData?.nextCursor ? (
          <div className="apyx-btn-row">
            <button type="button" className="button secondary" disabled={historyLoading} onClick={() => void loadHistory(historyMode, historyData.nextCursor)}>
              {historyLoading ? '加载中…' : '加载更早记录'}
            </button>
          </div>
        ) : null}
      </div>
    </details>

    {/* 折叠：单块循环贷主网白名单合约地址速查 */}
    <details className="apyx-details">
      <summary>
        <ChevronDown size={15} aria-hidden="true" />
        <span>合约地址（以太坊主网）</span>
      </summary>
      <div className="apyx-details-body">
        <dl className="apyx-addr-grid">
          <div><dt>ParaSwap Augustus V6.2</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.paraswapV62}</dd></div>
          <div><dt>Pendle Router V4</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.pendleV4}</dd></div>
          <div><dt>UnlockReceipt (ERC-721)</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.unlockReceipt}</dd></div>
          <div><dt>Morpho apyUSD/USDC Market ID</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.morphoApyUsdcMarketId}</dd></div>
          <div><dt>Morpho Oracle</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.morphoApyUsdcOracle}</dd></div>
          <div><dt>Morpho AdaptiveCurveIRM</dt><dd className="apyx-mono">{FLASH_LOOP_CONTRACTS.morphoApyUsdcIrm}</dd></div>
        </dl>
      </div>
    </details>
  </div>;
}
