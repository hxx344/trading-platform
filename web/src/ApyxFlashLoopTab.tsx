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
import { useEffect, useMemo, useRef, useState } from 'react';
import { tradeRequestWritePath } from '../../src/trade-request.ts';
import { api, ApiError } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { ApyxLoopVaultPanel } from './ApyxLoopVaultPanel.tsx';
import {
  clearFlashLoopBinding,
  flBrowserLiveStartBlocker,
  readFlashLoopBinding,
  saveFlashLoopBinding,
  subscribeFlashLoopBinding,
  type FlashLoopVaultBinding,
} from './apyx-flash-loop-binding.ts';
import { confirmedDomainTrade, scopedStopQuestion, submitDomainTrade } from './domain-trade-requests.ts';
import {
  fmtCompactUsd,
  fmtDateTime,
  fmtFractionPct,
  fmtRatio,
  fmtUsdPrice,
} from './apyx-form.ts';
import {
  APYX_FLASH_LOOP_BASE,
  computeRemainingShortQty,
  computeRouteSlippageBps,
  computeUnlockReceiptFeeInfo,
  DEFAULT_FLASH_LOOP_BUILDERS,
  etherscanTxUrl,
  FLASH_LOOP_CONTRACTS,
  FLASH_LOOP_MARKET_LABELS,
  FLASH_LOOP_POS_STATUS_LABELS,
  FLASH_LOOP_POS_STATUS_TONES,
  FLASH_LOOP_ROUTER_LABELS,
  FLASH_LOOP_ROUTER_SHORT,
  FLASH_LOOP_STATUS_LABELS,
  FLASH_LOOP_STATUS_TONES,
  FLASH_LOOP_SUBMIT_LABELS,
  FLASH_LOOP_TX_KIND_LABELS,
  FLASH_LOOP_TX_STATUS_LABELS,
  FLASH_LOOP_TX_STATUS_TONES,
  FLASH_LOOP_WATCHER_LABELS,
  FLASH_LOOP_WATCHER_TONES,
  flashLoopConfigToDraft,
  flashLoopDeLoopBlocker,
  flashLoopDeLoopConfirmText,
  flashLoopEmergencyPauseConfirmText,
  flashLoopLiveStartBlocker,
  flashLoopLiveStartConfirmText,
  flashLoopManualTriggerConfirmText,
  flashLoopResetRevertsConfirmText,
  formatBuilderHosts,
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
  onRefresh: () => Promise<void>;
  onCommit?: (next: FlashLoopStateView) => void;
  onExpired: () => void;
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fallback below */ }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.className = 'visually-hidden';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

// ---- 主组件：ApyxFlashLoopTab ----

export function ApyxFlashLoopTab({ state, liveError, onRefresh, onCommit, onExpired }: ApyxFlashLoopTabProps) {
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
  const [notice, setNotice] = useState<{ tone: 'info' | 'warning' | 'error'; text: string } | null>(null);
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
      setQuoteLoading(false);
      setQuoteResult(state.latestQuote);
      setQuoteError(null);
      return;
    }
    if (state.latestQuote && (!quoteResult || state.latestQuote.quotedAt > quoteResult.quotedAt)) {
      setQuoteResult(state.latestQuote);
    }
  }, [state.wallet.vaultAddress, state.latestQuote]);

  useEffect(() => () => {
    quoteAbortRef.current?.abort();
    historyAbortRef.current?.abort();
  }, []);

  const mutateDraft = (patch: Partial<FlashLoopConfigDraft>) => {
    editSeqRef.current += 1;
    setDraftState(prev => ({ ...prev, dirty: true, draft: { ...prev.draft, ...patch } }));
  };

  const handleApiError = (error: unknown, fallback: string) => {
    if (error instanceof ApiError && error.status === 401) {
      onExpired();
      return;
    }
    setNotice({ tone: 'error', text: error instanceof Error ? error.message : fallback });
  };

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
      setBusySync('start-live');
      setNotice(null);
      try {
        const res = await submitDomainTrade<FlashLoopStateView>(
          'apyx',
          'fl-start',
          requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/start`), {
            body: {
              requestId,
              mode: 'live',
              expectedRevision: snapRev,
              ...(snapVault ? { confirmWallet: snapVault } : {}),
              ...(snapBinAcc ? { confirmBinanceAccount: snapBinAcc } : {}),
            },
            timeoutMs: 30_000,
          }),
          { accepts: reply => reply.status === 'running' && reply.mode === 'live' },
        );
        if (res.state === 'submitted') {
          onCommit?.(res.value);
          setNotice({ tone: 'info', text: '已启动循环贷实盘模式' });
        } else if (res.state === 'recovered') {
          setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
        }
        await onRefresh();
      } catch (error) {
        handleApiError(error, '启动循环贷实盘失败');
      } finally {
        setBusySync(null);
      }
      return;
    }

    setBusySync('start-observe');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-start',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/start`), {
          body: { requestId, mode: 'observe', expectedRevision: stateRef.current.revision },
          timeoutMs: 20_000,
        }),
        { accepts: reply => reply.status === 'running' && reply.mode === 'observe' },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: '已启动循环贷观察模式（只读链上数据并模拟演练，不发主网交易）' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '启动观察模式失败');
    } finally {
      setBusySync(null);
    }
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

    setBusySync(opName);
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        opName,
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/${action}`), {
          body: { requestId, expectedSessionId },
          timeoutMs: 20_000,
        }),
        {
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
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: `${title}已生效` });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, `${title}失败`);
    } finally {
      setBusySync(null);
    }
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
      setNotice({ tone: 'error', text: '手动触发自有本金须介于 100 与 1,000,000 USDC 之间' });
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

    setBusySync('fl-trigger');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-trigger',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/trigger`), {
          body: {
            requestId,
            expectedSessionId: snapSession,
            confirmWallet,
            routerPreference: manualRouterPref,
            equityUsdc: eq,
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
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: '手动开仓已受理，请查看下方持仓与执行回执' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '手动单块循环贷触发失败');
    } finally {
      setBusySync(null);
    }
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

  // ---- 待核对持仓归档 fl-dismiss ----
  const handleDismissPosition = async (positionId: string) => {
    if (busyRef.current) return;
    const ok = await dialog.confirm(
      `确认将持仓 ${shortHex(positionId, 8, 4)} 标记为人工核实归档？\n（仅更新本地待核对状态，不会发送链上或交易所平仓委托，请确保链上 Morpho 与 Binance 仓位均已核实妥当）`,
      { title: '确认人工核实归档', confirmLabel: '确认归档', cancelLabel: '取消' },
    );
    if (!ok || !dialog.isAlive() || busyRef.current) return;
    setBusySync(`dismiss-${positionId}`);
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-dismiss',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/positions/${positionId}/dismiss`), {
          body: { requestId, note: '网页人工核实归档' },
          timeoutMs: 20_000,
        }),
        { accepts: reply => !reply.activePositions.some(p => p.id === positionId && p.status === 'attention') },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: `持仓 ${shortHex(positionId, 8, 4)} 已归档` });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '持仓归档失败');
    } finally {
      setBusySync(null);
    }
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
    setBusySync('fl-emergency-pause');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-emergency-pause',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/vault/emergency-pause`), {
          body: { requestId, confirmWallet: vaultAddr },
          timeoutMs: 45_000,
        }),
        {
          accepts: reply =>
            reply.wallet.onchain?.vaultState?.paused === true
            || reply.recentTxs.some(
              tx => tx.kind === 'emergency_pause' && !snapPauseTxIds.has(tx.id) && (!tx.txHash || !snapPauseTxHashes.has(tx.txHash)),
            ),
        },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'warning', text: '已广播金库锁定交易，引擎已停机，等待区块确认' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '发起金库链上锁定失败');
    } finally {
      setBusySync(null);
    }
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
    setBusySync('fl-reset-reverts');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-reset-reverts',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/reset-reverts`), {
          body: { requestId, confirmWallet: vaultAddr },
          timeoutMs: 20_000,
        }),
        { accepts: reply => reply.stats.consecutiveReverts === 0 && reply.haltReason === null && reply.status !== 'halted' },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        setNotice({ tone: 'info', text: '连续回滚熔断已重置，可手动重启会话' });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '重置连续回滚熔断失败');
    } finally {
      setBusySync(null);
    }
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
    setBusySync('fl-config');
    setNotice(null);
    try {
      const res = await submitDomainTrade<FlashLoopStateView>(
        'apyx',
        'fl-config',
        requestId => api<FlashLoopStateView>(tradeRequestWritePath(`${APYX_FLASH_LOOP_BASE}/config`), {
          body: { requestId, expectedRevision: submitRev, config: checked.config },
          timeoutMs: 20_000,
        }),
        { accepts: reply => reply.revision > submitRev },
      );
      if (res.state === 'submitted') {
        onCommit?.(res.value);
        if (editSeqRef.current === submitSeq) {
          setDraftState({ rev: res.value.revision, dirty: false, draft: flashLoopConfigToDraft(res.value.config) });
        } else {
          setDraftState(prev => ({ ...prev, rev: res.value.revision, dirty: true }));
        }
        setNotice({ tone: 'info', text: `策略参数已保存（版本 #${res.value.revision}）` });
      } else if (res.state === 'recovered') {
        setNotice({ tone: 'info', text: confirmedDomainTrade(res.requestId) });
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
      }
      await onRefresh();
    } catch (error) {
      handleApiError(error, '保存循环贷策略参数失败');
    } finally {
      setBusySync(null);
    }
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
      targetSafeLtvPct: Number(d.targetSafeLtvPct),
      vaultMaxLtvBps: vs?.maxLtvBps ?? 6_800,
      cappedCr: state.anchor.cappedCr,
      liveEstimatedCr: state.anchor.liveEstimatedCr,
      spotApyPriceUsdc: state.anchor.apySpotPrice,
      oraclePriceUsdc: state.morpho.oraclePrice,
      morphoAvailableUsdc: state.morpho.availableUsdc,
      morphoLiquidityBufferPct: parseOptionalFiniteNumber(d.morphoLiquidityBufferPct, state.config.morphoLiquidityBufferPct),
      minMorphoAvailableUsdc: parseOptionalFiniteNumber(d.minMorphoAvailableUsdc, state.config.minMorphoAvailableUsdc),
      currentDebtUsdc: curDebt,
      maxTotalDebtUsdc: parseOptionalFiniteNumber(d.maxTotalDebtUsdc, state.config.maxTotalDebtUsdc),
    });
  }, [draftState.draft, state.anchor, state.morpho, ps, vs?.maxLtvBps, loanDecimals, state.config]);

  const liveBlocker = forceOfflineConsole
    ? '当前处于纯本机应急恢复模式，严禁启动实盘'
    : flBrowserLiveStartBlocker(state.wallet, binding, flashLoopLiveStartBlocker(state, liveError));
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
    {state.autoResume?.state === 'pending' ? (
      <Callout tone="info" action={{ label: busy === 'fl-cancel-auto-resume' ? '取消中…' : '取消自动恢复', onClick: () => void handleCancelAutoResume() }}>
        <strong>重启自动恢复中：</strong>
        {state.autoResume.message}
        {state.autoResume.lastError ? `（最近未就绪：${state.autoResume.lastError}）` : ''}
      </Callout>
    ) : state.autoResume?.state === 'resumed' && state.autoResume.at !== dismissedAutoResumeAt ? (
      <Callout tone="info" action={{ label: '知道了', onClick: () => setDismissedAutoResumeAt(state.autoResume?.at ?? null) }}>
        <strong>重启自动恢复：</strong>{state.autoResume.message}
      </Callout>
    ) : state.autoResume?.state === 'blocked' && state.autoResume.at !== dismissedAutoResumeAt ? (
      <Callout tone="warning" action={{ label: '知道了', onClick: () => setDismissedAutoResumeAt(state.autoResume?.at ?? null) }}>
        <strong>重启自动恢复已阻止：</strong>{state.autoResume.message}
      </Callout>
    ) : null}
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
          预言机价 {fmtUsdPrice(state.morpho.oraclePrice)} · 准入 ≥ {fmtCompactUsd(state.config.minMorphoAvailableUsdc)}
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

    {/* 区块 2：通用循环贷金库接入与冷钱包操作台（含本机 5 元组核对；应急恢复态提升至 key 之上防重挂载丢失） */}
    <ApyxLoopVaultPanel
      key={JSON.stringify(binding)}
      state={state}
      binding={binding}
      offlineEmergency={Boolean(binding && forceOfflineConsole)}
      onOfflineEmergencyChange={setForceOfflineConsole}
      onRememberBinding={rememberBinding}
      onClearBinding={clearBinding}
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
              <label>自有本金（USDC）</label>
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
          <button type="button" className="button primary" disabled={busy !== null || !draftState.dirty} onClick={() => void handleSaveConfig()}>
            <Save size={14} aria-hidden="true" /> {busy === 'fl-config' ? '保存中…' : '保存参数'}
          </button>
        </div>
      </div>

      {serverRevAhead ? (
        <Callout tone="warning">后台配置已更新到 #{state.revision}（你的草稿基于 #{draftState.rev}），请先「载入最新」再保存，否则会冲突。</Callout>
      ) : null}

      {/* 防周末陈旧 CR 杠杆与健康因子实时预演条 */}
      <div className={`apyx-fl-preview-bar${leveragePreview.weekendClamped ? ' warn' : ''}`}>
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
      </div>

      <div className="apyx-form-grid">
        <label className="apyx-check">
          <input type="checkbox" checked={draftState.draft.enabled} onChange={e => mutateDraft({ enabled: e.target.checked })} />
          <span>允许自动开仓（服务冷启动时仍为停止）</span>
        </label>
        <div className="apyx-field">
          <label>目标 Morpho 市场</label>
          <select value={draftState.draft.marketKey} onChange={e => mutateDraft({ marketKey: e.target.value as FlashLoopMarketKey })}>
            {(Object.keys(FLASH_LOOP_MARKET_LABELS) as FlashLoopMarketKey[]).map(k => (
              <option key={k} value={k}>{FLASH_LOOP_MARKET_LABELS[k]}</option>
            ))}
          </select>
        </div>
        <div className="apyx-field">
          <label>开仓最低折价（%，4–40）</label>
          <input type="text" value={draftState.draft.minDiscountPct} onChange={e => mutateDraft({ minDiscountPct: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>防接飞刀最高折价上限（%，8–60，须高于触发线）</label>
          <input type="text" value={draftState.draft.maxDiscountPct} onChange={e => mutateDraft({ maxDiscountPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>CR 单次骤降熔断步长（%，0.5–20）</label>
          <input type="text" value={draftState.draft.crDropStepPct} onChange={e => mutateDraft({ crDropStepPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>最低允许官方 Capped CR（0.50–0.99）</label>
          <input type="text" value={draftState.draft.minCappedCr} onChange={e => mutateDraft({ minCappedCr: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>平仓目标比率（%，85–105）</label>
          <input type="text" value={draftState.draft.targetExitCrRatioPct} onChange={e => mutateDraft({ targetExitCrRatioPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>单笔本金（USDC，100–1M）</label>
          <input type="text" value={draftState.draft.equityPerTradeUsdc} onChange={e => mutateDraft({ equityPerTradeUsdc: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>总负债上限（USDC，0–10M）</label>
          <input type="text" value={draftState.draft.maxTotalDebtUsdc} onChange={e => mutateDraft({ maxTotalDebtUsdc: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>目标 LTV（%，10–78）</label>
          <input type="text" value={draftState.draft.targetSafeLtvPct} onChange={e => mutateDraft({ targetSafeLtvPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>休市期最大安全 LTV（%，10–78，须 ≤ 目标 LTV）</label>
          <input type="text" value={draftState.draft.offHoursMaxSafeLtvPct} onChange={e => mutateDraft({ offHoursMaxSafeLtvPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>紧急减仓 LTV（%，须比目标高 3% 以上）</label>
          <input type="text" value={draftState.draft.emergencyDeLoopLtvPct} onChange={e => mutateDraft({ emergencyDeLoopLtvPct: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>Morpho 最低可用流动（1k–50M）</label>
          <input type="text" value={draftState.draft.minMorphoAvailableUsdc} onChange={e => mutateDraft({ minMorphoAvailableUsdc: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>Morpho 流动性缓冲（%，50–95）</label>
          <input type="text" value={draftState.draft.morphoLiquidityBufferPct} onChange={e => mutateDraft({ morphoLiquidityBufferPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>Morpho 开仓借款 APY 上限（%，5–100）</label>
          <input type="text" value={draftState.draft.maxMorphoBorrowApyPct} onChange={e => mutateDraft({ maxMorphoBorrowApyPct: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>存量高息减仓 APY 阈值（%，10–300，须 ≥ 开仓上限）</label>
          <input type="text" value={draftState.draft.exitMaxBorrowApyPct} onChange={e => mutateDraft({ exitMaxBorrowApyPct: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>路由偏好</label>
          <select value={draftState.draft.routerPreference} onChange={e => mutateDraft({ routerPreference: e.target.value as FlashLoopRouterPreference })}>
            {(Object.keys(FLASH_LOOP_ROUTER_LABELS) as FlashLoopRouterPreference[]).map(k => (
              <option key={k} value={k}>{FLASH_LOOP_ROUTER_LABELS[k]}</option>
            ))}
          </select>
        </div>
        <div className="apyx-field">
          <label>最大滑点（bps，10–500）</label>
          <input type="text" value={draftState.draft.maxSlippageBps} onChange={e => mutateDraft({ maxSlippageBps: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>交易提交通道</label>
          <select value={draftState.draft.submitMode} onChange={e => mutateDraft({ submitMode: e.target.value as FlashLoopSubmitMode })}>
            {(Object.keys(FLASH_LOOP_SUBMIT_LABELS) as FlashLoopSubmitMode[]).map(k => (
              <option key={k} value={k}>{FLASH_LOOP_SUBMIT_LABELS[k]}</option>
            ))}
          </select>
        </div>
        <div className="apyx-field">
          <label>最高 Gas 费（gwei，5–500）</label>
          <input type="text" value={draftState.draft.maxGasGwei} onChange={e => mutateDraft({ maxGasGwei: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>优先小费（gwei，0.1–100）</label>
          <input type="text" value={draftState.draft.priorityFeeGwei} onChange={e => mutateDraft({ priorityFeeGwei: e.target.value })} />
        </div>

        <label className="apyx-check">
          <input type="checkbox" checked={draftState.draft.dynamicPriorityFee} onChange={e => mutateDraft({ dynamicPriorityFee: e.target.checked })} />
          <span>启用盈利驱动动态优先小费（高竞争开仓按净利出价）</span>
        </label>
        <div className="apyx-field">
          <label>单笔 Operator 贿赂上限（ETH，0–1，默认 0 禁用）</label>
          <input type="text" value={draftState.draft.maxBribeEth} onChange={e => mutateDraft({ maxBribeEth: e.target.value })} />
        </div>
        <label className="apyx-check">
          <input type="checkbox" checked={draftState.draft.mevShareEnabled} onChange={e => mutateDraft({ mevShareEnabled: e.target.checked })} />
          <span>订阅 Flashbots MEV-Share SSE 同块 Backrun</span>
        </label>

        <div className="apyx-field">
          <label>Gas 余额下限（ETH，0.002–5）</label>
          <input type="text" value={draftState.draft.minEthGas} onChange={e => mutateDraft({ minEthGas: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>截止块数（1–10）</label>
          <input type="text" value={draftState.draft.blockDeadlineOffset} onChange={e => mutateDraft({ blockDeadlineOffset: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>执行冷却（秒，12–3600）</label>
          <input type="text" value={draftState.draft.cooldownSec} onChange={e => mutateDraft({ cooldownSec: e.target.value })} />
        </div>

        <div className="apyx-field">
          <label>连续回滚上限（1–10）</label>
          <input type="text" value={draftState.draft.maxConsecutiveReverts} onChange={e => mutateDraft({ maxConsecutiveReverts: e.target.value })} />
        </div>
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

        <label className="apyx-check">
          <input type="checkbox" checked={draftState.draft.enableBinanceHedge} onChange={e => mutateDraft({ enableBinanceHedge: e.target.checked })} />
          <span>用 Binance STRCUSDT 空单对冲</span>
        </label>
        <div className="apyx-field">
          <label>STRC 对冲比率（0.5–1.0）</label>
          <input type="text" value={draftState.draft.hedgeRatio} onChange={e => mutateDraft({ hedgeRatio: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>对冲点差上限（bps，10–300）</label>
          <input type="text" value={draftState.draft.hedgeMaxSpreadBps} onChange={e => mutateDraft({ hedgeMaxSpreadBps: e.target.value })} />
        </div>
        <div className="apyx-field">
          <label>STRC 急跌熔断（%，1–30）</label>
          <input type="text" value={draftState.draft.maxStrcDropPct} onChange={e => mutateDraft({ maxStrcDropPct: e.target.value })} />
        </div>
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
              <th className="num">本金 / 负债 (USDC)</th>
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
                <td className="num">${pos.equityUsdc.toFixed(0)} / ${pos.debtUsdc.toFixed(0)}</td>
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
                  <td className="num">${item.equityUsdc.toFixed(0)} / ${item.debtUsdc.toFixed(0)}</td>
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
