// 除息套利前端工作区（#/exdiv-arb，docs/exdiv-arb.md）。
// 覆盖路径 A/B/C 机会榜与日历、双腿预览与手动/自动执行、持仓与异常核对、账户与风控设置。
// 严格零内联样式与脚本（满足 CSP），编号写请求经 submitDomainTrade / writeTradeRequest 发送。
import {
  AlertTriangle, ArrowLeftRight, CalendarClock, CheckCircle2, Plus, RefreshCw,
  ShieldAlert, SlidersHorizontal, Trash2, Wallet,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  ExDivAutoRule, ExDivBinanceSource, ExDivEvent, ExDivEventRowView, ExDivMode,
  ExDivPath, ExDivPosition, ExDivPreview, ExDivSettings, ExDivStateView,
} from '../../src/exdiv-arb/types.ts';
import { api, ApiError, writeTradeRequest } from './api.ts';
import { useDialogGuard } from './AppDialog.tsx';
import { submitDomainTrade } from './domain-trade-requests.ts';
import {
  defaultEventDraft, EXDIV_TABS, filterAndSortEvents, formatBp, formatCountdown,
  formatCutoffUtc8, formatUsd, PATH_LABELS, PATH_SHORT_LABELS, validateEventDraft,
  WARNING_LABELS, type EventDraft, type ExDivTab,
} from './exdiv-arb-form.ts';
import { Callout, StatePanel, TableEmpty } from './StateViews.tsx';
import { useLiveResource } from './use-live-resource.ts';

const REFRESH_MS = 5_000;

function modeLabel(mode: ExDivMode): string {
  return mode === 'live' ? '实盘' : mode === 'shadow' ? 'Shadow 模拟盘' : '仅监控';
}

function positionStatusLabel(status: ExDivPosition['status']): string {
  if (status === 'open') return '持仓中';
  if (status === 'closing') return '平仓中';
  if (status === 'attention') return '待人工核对';
  return '已平仓';
}

function jobStatusLabel(status: string): string {
  if (status === 'completed') return '已完成';
  if (status === 'attention') return '需人工核对';
  if (status === 'failed') return '未成交/失败';
  if (status === 'running') return '执行中';
  return '排队中';
}

export function ExDivArbPage({ tab, onExpired }: { tab: ExDivTab; onExpired: () => void }) {
  const { confirm } = useDialogGuard();
  const resource = useLiveResource<ExDivStateView>('/api/exdiv-arb/state', {
    intervalMs: REFRESH_MS,
    timeoutMs: 10_000,
    onExpired,
  });
  const { data: state, status, error, refresh } = resource;

  const [banner, setBanner] = useState<{ tone: 'info' | 'success' | 'warning' | 'error'; text: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  // Tab 1: Opportunities & Calendar state
  const [pathFilter, setPathFilter] = useState<'ALL' | ExDivPath>('ALL');
  const [onlyUpcoming, setOnlyUpcoming] = useState(true);
  const [showEventForm, setShowEventForm] = useState(false);
  const [eventDraft, setEventDraft] = useState<EventDraft>(() => defaultEventDraft('B'));

  // Tab 2: Desk (Preview + Manual Open + Auto Rule) state
  const [selectedEventId, setSelectedEventId] = useState<string>('');
  const [openNotional, setOpenNotional] = useState<string>('500');
  const [openMode, setOpenMode] = useState<'shadow' | 'live'>('shadow');
  const [openPreview, setOpenPreview] = useState<ExDivPreview | null>(null);
  const [confirmUnverified, setConfirmUnverified] = useState(false);

  const [ruleEnabled, setRuleEnabled] = useState(false);
  const [ruleMode, setRuleMode] = useState<'shadow' | 'live'>('shadow');
  const [ruleLeadMin, setRuleLeadMin] = useState('180');
  const [ruleStopMin, setRuleStopMin] = useState('5');
  const [ruleMinYieldBp, setRuleMinYieldBp] = useState('40');
  const [ruleMaxNegFundBp, setRuleMaxNegFundBp] = useState('50');
  const [ruleSliceUsd, setRuleSliceUsd] = useState('500');
  const [ruleMaxTotalUsd, setRuleMaxTotalUsd] = useState('1500');
  const [ruleExitMin, setRuleExitMin] = useState('15');
  const [ruleConfirmUnverified, setRuleConfirmUnverified] = useState(false);

  // Tab 3: Close Preview state
  const [closePreview, setClosePreview] = useState<ExDivPreview | null>(null);

  // Tab 4: Settings & Accounts forms
  const [settingsDraft, setSettingsDraft] = useState<ExDivSettings | null>(null);
  const [bnApiKey, setBnApiKey] = useState('');
  const [bnApiSecret, setBnApiSecret] = useState('');
  const [bnAccountMode, setBnAccountMode] = useState<'standard' | 'portfolio-margin'>('standard');
  const [hlAddress, setHlAddress] = useState('');
  const [hlMaster, setHlMaster] = useState('');
  const [hlPrivateKey, setHlPrivateKey] = useState('');

  const filteredEvents = useMemo(
    () => (state ? filterAndSortEvents(state.events, pathFilter, onlyUpcoming) : []),
    [state, pathFilter, onlyUpcoming],
  );

  // Sync default selected event & settings draft
  useEffect(() => {
    if (!state) return;
    if (!selectedEventId && state.events.length > 0) {
      const first = filterAndSortEvents(state.events, 'ALL', true)[0] ?? state.events[0]!;
      setSelectedEventId(first.event.id);
      setOpenNotional(String(state.settings.defaultNotionalUsd));
      setOpenMode(state.settings.mode === 'live' ? 'live' : 'shadow');
    }
    if (!settingsDraft) {
      setSettingsDraft(state.settings);
    }
  }, [state, selectedEventId, settingsDraft]);

  const selectedRow: ExDivEventRowView | null = useMemo(
    () => state?.events.find(r => r.event.id === selectedEventId) ?? null,
    [state, selectedEventId],
  );

  // Sync auto-rule form when selected event changes
  useEffect(() => {
    if (!selectedRow) return;
    const r = selectedRow.autoRule;
    setOpenPreview(null);
    setConfirmUnverified(false);
    if (r) {
      setRuleEnabled(r.enabled);
      setRuleMode(r.mode);
      setRuleLeadMin(String(r.entryLeadMinutes));
      setRuleStopMin(String(r.entryStopBeforeMinutes));
      setRuleMinYieldBp(String(r.minNetYieldBp));
      setRuleMaxNegFundBp(String(r.maxNegFundingBp));
      setRuleSliceUsd(String(r.sliceNotionalUsd));
      setRuleMaxTotalUsd(String(r.maxTotalNotionalUsd));
      setRuleExitMin(String(r.exitAfterCutoffMinutes));
      setRuleConfirmUnverified(r.confirmUnverifiedExemption);
    } else {
      const defUsd = state?.settings.defaultNotionalUsd ?? 500;
      setRuleEnabled(false);
      setRuleMode(state?.settings.mode === 'live' ? 'live' : 'shadow');
      setRuleLeadMin('180');
      setRuleStopMin('5');
      setRuleMinYieldBp('40');
      setRuleMaxNegFundBp('50');
      setRuleSliceUsd(String(defUsd));
      setRuleMaxTotalUsd(String(defUsd * 3));
      setRuleExitMin(String(state?.settings.defaultExitHoldMinutes ?? 15));
      setRuleConfirmUnverified(false);
    }
  }, [selectedRow?.event.id, selectedRow?.autoRule?.updatedAt]);

  const handleError = useCallback((err: unknown, fallback: string) => {
    const msg = err instanceof ApiError || err instanceof Error ? err.message : fallback;
    setBanner({ tone: 'error', text: msg });
  }, []);

  const onRefreshQuotes = async () => {
    setBusyKey('refresh');
    setBanner(null);
    try {
      await api<ExDivStateView>('/api/exdiv-arb/refresh', { body: {} });
      await refresh();
      setBanner({ tone: 'success', text: '已刷新 Binance 与 Hyperliquid xyz: 最新盘口及资金费率' });
    } catch (err) {
      handleError(err, '刷新行情失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveEvent = async () => {
    const checked = validateEventDraft(eventDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusyKey('save-event');
    setBanner(null);
    try {
      const saved = await api<ExDivEvent>('/api/exdiv-arb/events', { body: checked.payload });
      setShowEventForm(false);
      setSelectedEventId(saved.id);
      await refresh();
      setBanner({ tone: 'success', text: `已保存除息事件「${saved.name}」` });
    } catch (err) {
      handleError(err, '保存除息事件失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onEditEvent = (evt: ExDivEvent) => {
    setEventDraft({
      id: evt.id,
      path: evt.path,
      name: evt.name,
      issuer: evt.issuer,
      exDate: evt.exDate,
      leg1Symbol: evt.leg1.symbol,
      leg1DividendUsd: String(evt.leg1.dividendUsd),
      leg2Symbol: evt.leg2.symbol,
      leg2DividendUsd: String(evt.leg2.dividendUsd),
      hedgeRatio: String(evt.leg2.notionalRatio),
      notes: evt.notes,
      enabled: evt.enabled,
    });
    setShowEventForm(true);
  };

  const onDeleteEvent = async (evt: ExDivEvent) => {
    const ok = await confirm(`确认删除「${evt.name}」及其关联自动规则？已历史平仓记录会保留。`, {
      title: '删除除息事件',
      confirmLabel: '确认删除',
      tone: 'danger',
    });
    if (!ok) return;
    setBusyKey(`del-${evt.id}`);
    setBanner(null);
    try {
      await api(`/api/exdiv-arb/events/${evt.id}/delete`, { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: `已删除事件「${evt.name}」` });
    } catch (err) {
      handleError(err, '删除事件失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onPreviewOpen = async () => {
    if (!selectedEventId) return;
    setBusyKey('preview-open');
    setBanner(null);
    setOpenPreview(null);
    setConfirmUnverified(false);
    try {
      const preview = await api<ExDivPreview>('/api/exdiv-arb/preview/open', {
        body: { eventId: selectedEventId, notionalLeg1Usd: Number(openNotional), mode: openMode },
      });
      setOpenPreview(preview);
    } catch (err) {
      handleError(err, '生成双腿开仓预览失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSubmitOpen = async () => {
    if (!openPreview) return;
    if (openPreview.requiresUnverifiedConfirm && !confirmUnverified) {
      setBanner({ tone: 'warning', text: '该标的未列入 Binance 官方豁免名单，请先勾选下方风险确认框' });
      return;
    }
    if (openPreview.mode === 'live') {
      const ok = await confirm(
        `即将发送真实资金 IOC 双腿委托：${openPreview.leg1.symbol}（${openPreview.leg1.side === 'short' ? '做空' : '做多'} ${openPreview.leg1.quantity}）+ ${openPreview.leg2.symbol}（${openPreview.leg2.side === 'short' ? '做空' : '做多'} ${openPreview.leg2.quantity}）。`,
        {
          title: '确认提交实盘双腿委托',
          confirmLabel: '确认实盘下单',
          tone: 'danger',
        },
      );
      if (!ok) return;
    }
    setBusyKey('submit-open');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'open',
        requestId => writeTradeRequest('/api/exdiv-arb/open', {
          requestId,
          previewId: openPreview.previewId,
          confirmUnverifiedExemption: confirmUnverified,
        }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setOpenPreview(null);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : 'error',
          text: j.message ?? `任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实受理，请在持仓与任务页签查看结果` });
      }
    } catch (err) {
      handleError(err, '提交双腿开仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveAutoRule = async () => {
    if (!selectedEventId) return;
    setBusyKey('save-rule');
    setBanner(null);
    try {
      await submitDomainTrade<ExDivAutoRule>(
        'exdiv-arb',
        'auto-rule',
        requestId => writeTradeRequest('/api/exdiv-arb/auto-rules', {
          requestId,
          rule: {
            eventId: selectedEventId,
            enabled: ruleEnabled,
            mode: ruleMode,
            entryLeadMinutes: Number(ruleLeadMin),
            entryStopBeforeMinutes: Number(ruleStopMin),
            minNetYieldBp: Number(ruleMinYieldBp),
            maxNegFundingBp: Number(ruleMaxNegFundBp),
            sliceNotionalUsd: Number(ruleSliceUsd),
            maxTotalNotionalUsd: Number(ruleMaxTotalUsd),
            exitAfterCutoffMinutes: Number(ruleExitMin),
            confirmUnverifiedExemption: ruleConfirmUnverified,
          },
        }),
        { accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({ tone: 'success', text: ruleEnabled ? '已保存并启用该事件的自动规则' : '已保存自动规则（当前未启用）' });
    } catch (err) {
      handleError(err, '保存自动规则失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onDeleteAutoRule = async () => {
    if (!selectedEventId) return;
    setBusyKey('del-rule');
    setBanner(null);
    try {
      await api(`/api/exdiv-arb/auto-rules/${selectedEventId}/delete`, { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除该事件的自动规则' });
    } catch (err) {
      handleError(err, '移除自动规则失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onPreviewClose = async (pos: ExDivPosition) => {
    setBusyKey(`prv-close-${pos.id}`);
    setBanner(null);
    try {
      const prv = await api<ExDivPreview>('/api/exdiv-arb/preview/close', { body: { positionId: pos.id } });
      setClosePreview(prv);
    } catch (err) {
      handleError(err, '生成平仓预览失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSubmitClose = async () => {
    if (!closePreview) return;
    setBusyKey('submit-close');
    setBanner(null);
    try {
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'close',
        requestId => writeTradeRequest('/api/exdiv-arb/close', { requestId, previewId: closePreview.previewId }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setClosePreview(null);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : 'warning',
          text: j.message ?? `平仓任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      }
    } catch (err) {
      handleError(err, '提交双腿平仓失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onReconcile = async (pos: ExDivPosition) => {
    setBusyKey(`rec-${pos.id}`);
    setBanner(null);
    try {
      await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'reconcile',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/reconcile`, { requestId }),
        { accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({ tone: 'info', text: `已完成 ${pos.eventName} 交易所查单核对，请查看最新状态` });
    } catch (err) {
      handleError(err, '查单核对失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onDismiss = async (pos: ExDivPosition) => {
    const ok = await confirm(
      `请确认你已在交易所核对并处理完毕「${pos.eventName}」的所有残余仓位。解除后将关闭异常状态并释放 L205 合约锁。`,
      {
        title: '人工确认并解除合约锁定',
        confirmLabel: '确认已手工处理',
        tone: 'danger',
      },
    );
    if (!ok) return;
    setBusyKey(`dis-${pos.id}`);
    setBanner(null);
    try {
      await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'dismiss',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/dismiss`, {
          requestId,
          note: '页面人工核对后解除异常锁定',
        }),
        { accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({ tone: 'success', text: `已解除「${pos.eventName}」异常状态并释放 L205 锁定` });
    } catch (err) {
      handleError(err, '解除异常失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveSettings = async () => {
    if (!state || !settingsDraft) return;
    if (settingsDraft.mode === 'live' && state.settings.mode !== 'live') {
      const ok = await confirm(
        '切换为「实盘」后，页面手动实盘确认与已启用的实盘自动规则将向交易所发送真实资金委托。确认开启？',
        {
          title: '切换到实盘模式',
          confirmLabel: '确认切换实盘',
          tone: 'danger',
        },
      );
      if (!ok) return;
    }
    setBusyKey('save-settings');
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivSettings>(
        'exdiv-arb',
        'settings',
        requestId => writeTradeRequest('/api/exdiv-arb/settings', {
          requestId,
          expectedRevision: state.settings.revision,
          settings: {
            mode: settingsDraft.mode,
            binanceSource: settingsDraft.binanceSource,
            defaultNotionalUsd: settingsDraft.defaultNotionalUsd,
            maxSingleNotionalUsd: settingsDraft.maxSingleNotionalUsd,
            maxSlippageBp: settingsDraft.maxSlippageBp,
            maxQuoteAgeMs: settingsDraft.maxQuoteAgeMs,
            binanceTakerFeeBp: settingsDraft.binanceTakerFeeBp,
            hlTakerFeeBp: settingsDraft.hlTakerFeeBp,
            alertMinNetYieldBp: settingsDraft.alertMinNetYieldBp,
            alertOpportunityEnabled: settingsDraft.alertOpportunityEnabled,
            defaultExitHoldMinutes: settingsDraft.defaultExitHoldMinutes,
          },
        }),
        { accepts: r => typeof r?.revision === 'number' },
      );
      if (res.state === 'submitted') setSettingsDraft(res.value);
      await refresh();
      setBanner({ tone: 'success', text: '已保存除息套利运行与风控设置' });
    } catch (err) {
      handleError(err, '保存设置失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveDedicatedBinance = async () => {
    setBusyKey('save-bn');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/binance', {
        body: { apiKey: bnApiKey, apiSecret: bnApiSecret, accountMode: bnAccountMode },
      });
      setBnApiKey('');
      setBnApiSecret('');
      await refresh();
      setBanner({ tone: 'success', text: '已验证并保存独立 Binance 子账号凭据（600 权限）' });
    } catch (err) {
      handleError(err, '保存独立 Binance 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onResetDedicatedBinance = async () => {
    setBusyKey('reset-bn');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/binance/reset', { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除独立 Binance 子账号凭据' });
    } catch (err) {
      handleError(err, '移除独立 Binance 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onSaveHl = async () => {
    setBusyKey('save-hl');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/hl', {
        body: { address: hlAddress, master: hlMaster || undefined, privateKey: hlPrivateKey },
      });
      setHlPrivateKey('');
      await refresh();
      setBanner({ tone: 'success', text: '已向 Hyperliquid 核验并保存 xyz: API 钱包凭据（600 权限）' });
    } catch (err) {
      handleError(err, '保存 Hyperliquid xyz 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  const onResetHl = async () => {
    setBusyKey('reset-hl');
    setBanner(null);
    try {
      await api('/api/exdiv-arb/accounts/hl/reset', { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除 Hyperliquid xyz: API 钱包凭据' });
    } catch (err) {
      handleError(err, '移除 Hyperliquid xyz 凭据失败');
    } finally {
      setBusyKey(null);
    }
  };

  if (status === 'loading' && !state) {
    return <StatePanel kind="loading" title="正在加载除息套利模块…" />;
  }
  if (!state) {
    return <StatePanel kind="error" title="无法读取除息套利状态" detail={error?.message ?? '请检查服务连接'}>
      <button type="button" className="button primary" onClick={() => void refresh()}>重试</button>
    </StatePanel>;
  }

  return (
    <div className="exdiv-page">
      <header className="exdiv-header panel">
        <div className="exdiv-header-main">
          <div>
            <h1 className="exdiv-title"><CalendarClock size={18} aria-hidden="true" /> 除息套利（路径 A / B / C）</h1>
            <p className="muted">
              覆盖 Binance 豁免杠杆 ETF + 正股对冲（A）、站内多空反向双空零 Delta（B）、Hyperliquid xyz: 做空 + Binance 做多 1:1（C）。
            </p>
          </div>
          <div className="exdiv-header-actions">
            <span className={`exdiv-pill mode-${state.settings.mode}`}>{modeLabel(state.settings.mode)}</span>
            <span className={`exdiv-pill ${state.accounts.activeBinanceReady ? 'ok' : 'warn'}`}>
              Binance：{state.settings.binanceSource === 'oil' ? '复用 oil' : '独立子账号'}
              {state.accounts.activeBinanceReady ? ' 就绪' : ' 未配置'}
            </span>
            <span className={`exdiv-pill ${state.accounts.activeHlReady ? 'ok' : 'muted-pill'}`}>
              HL xyz：{state.accounts.activeHlReady ? '就绪' : '未配置'}
            </span>
            {state.attentionCount > 0 ? (
              <a href="#/exdiv-arb/positions" className="exdiv-pill danger">
                <ShieldAlert size={13} aria-hidden="true" /> {state.attentionCount} 笔待核对
              </a>
            ) : null}
            <button
              type="button"
              className="button secondary"
              disabled={busyKey !== null}
              onClick={() => void onRefreshQuotes()}
            >
              <RefreshCw size={14} className={busyKey === 'refresh' ? 'spin' : undefined} aria-hidden="true" /> 刷新行情
            </button>
          </div>
        </div>
        {state.busySymbols.length > 0 ? (
          <div className="exdiv-l205-bar">
            L205 共享账户隔离已锁定合约：{state.busySymbols.join('、')}
          </div>
        ) : null}
        <nav className="exdiv-tabs" aria-label="除息套利子页签">
          {EXDIV_TABS.map(item => (
            <a
              key={item.id}
              href={item.href}
              className={`exdiv-tab${tab === item.id ? ' active' : ''}`}
              aria-current={tab === item.id ? 'page' : undefined}
            >
              {item.label}
              {item.id === 'positions' && state.attentionCount > 0 ? <span className="exdiv-badge">{state.attentionCount}</span> : null}
            </a>
          ))}
        </nav>
      </header>

      {banner ? <Callout tone={banner.tone}>{banner.text}</Callout> : null}
      {state.lastRefreshError ? <Callout tone="warning">最近行情抓取部分异常：{state.lastRefreshError}</Callout> : null}

      {/* === Tab 1: 机会榜与日历 === */}
      {tab === 'opportunities' ? (
        <section className="panel">
          <div className="panel-heading">
            <h2><ArrowLeftRight size={15} aria-hidden="true" /> 除息套利机会榜（参考 Leg 1 ${state.settings.defaultNotionalUsd}）</h2>
            <div className="exdiv-toolbar">
              <div className="exdiv-filter-group" role="group" aria-label="按路径筛选">
                {(['ALL', 'B', 'C', 'A'] as const).map(p => (
                  <button
                    key={p}
                    type="button"
                    className={`exdiv-chip${pathFilter === p ? ' active' : ''}`}
                    onClick={() => setPathFilter(p)}
                  >
                    {p === 'ALL' ? '全部路径' : PATH_SHORT_LABELS[p]}
                  </button>
                ))}
              </div>
              <label className="exdiv-check-inline">
                <input type="checkbox" checked={onlyUpcoming} onChange={e => setOnlyUpcoming(e.target.checked)} />
                仅看未来 / 近期
              </label>
              <button
                type="button"
                className="button primary"
                onClick={() => {
                  setEventDraft(defaultEventDraft(pathFilter === 'ALL' ? 'B' : pathFilter));
                  setShowEventForm(v => !v);
                }}
              >
                <Plus size={14} aria-hidden="true" /> {showEventForm ? '收起表单' : '新增除息事件'}
              </button>
            </div>
          </div>

          {showEventForm ? (
            <div className="exdiv-form-box">
              <h3>{eventDraft.id ? '编辑除息事件' : '录入新的除息事件（请以发行方官方公告为准）'}</h3>
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>套利路径</span>
                  <select
                    value={eventDraft.path}
                    onChange={e => {
                      const nextPath = e.target.value as ExDivPath;
                      setEventDraft(d => ({
                        ...d,
                        path: nextPath,
                        hedgeRatio: nextPath === 'A' ? '2' : '1',
                        leg1Symbol: nextPath === 'C' && !d.leg1Symbol.startsWith('xyz:') ? 'xyz:' : d.leg1Symbol,
                      }));
                    }}
                  >
                    <option value="B">{PATH_LABELS.B}</option>
                    <option value="C">{PATH_LABELS.C}</option>
                    <option value="A">{PATH_LABELS.A}</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>事件名称</span>
                  <input value={eventDraft.name} onChange={e => setEventDraft(d => ({ ...d, name: e.target.value }))} placeholder="如 SOXS + SOXL 季度分红" />
                </label>
                <label className="exdiv-field">
                  <span>除息日（美东 YYYY-MM-DD）</span>
                  <input value={eventDraft.exDate} onChange={e => setEventDraft(d => ({ ...d, exDate: e.target.value }))} placeholder="2026-12-29" />
                </label>
                <label className="exdiv-field">
                  <span>发行方 / 公告来源</span>
                  <input value={eventDraft.issuer} onChange={e => setEventDraft(d => ({ ...d, issuer: e.target.value }))} placeholder="Direxion / Sprott / iShares" />
                </label>
                <label className="exdiv-field">
                  <span>Leg 1 做空合约（{eventDraft.path === 'C' ? 'HL xyz:SYM' : 'Binance SYMUSDT'}）</span>
                  <input value={eventDraft.leg1Symbol} onChange={e => setEventDraft(d => ({ ...d, leg1Symbol: e.target.value }))} placeholder={eventDraft.path === 'C' ? 'xyz:URNM' : 'SOXSUSDT'} />
                </label>
                <label className="exdiv-field">
                  <span>Leg 1 预计每股分红（USD）</span>
                  <input value={eventDraft.leg1DividendUsd} onChange={e => setEventDraft(d => ({ ...d, leg1DividendUsd: e.target.value }))} placeholder="0.085" />
                </label>
                <label className="exdiv-field">
                  <span>Leg 2 {eventDraft.path === 'B' ? '做空' : '做多'}合约（Binance）</span>
                  <input value={eventDraft.leg2Symbol} onChange={e => setEventDraft(d => ({ ...d, leg2Symbol: e.target.value }))} placeholder={eventDraft.path === 'C' ? 'URNMUSDT' : 'SOXLUSDT'} />
                </label>
                <label className="exdiv-field">
                  <span>Leg 2 名义比例（k / r）</span>
                  <input value={eventDraft.hedgeRatio} onChange={e => setEventDraft(d => ({ ...d, hedgeRatio: e.target.value }))} placeholder="1" />
                </label>
                {eventDraft.path === 'B' ? (
                  <label className="exdiv-field">
                    <span>Leg 2 预计每股分红（USD，可选）</span>
                    <input value={eventDraft.leg2DividendUsd} onChange={e => setEventDraft(d => ({ ...d, leg2DividendUsd: e.target.value }))} placeholder="0" />
                  </label>
                ) : null}
                <label className="exdiv-field exdiv-span-2">
                  <span>公告备注</span>
                  <input value={eventDraft.notes} onChange={e => setEventDraft(d => ({ ...d, notes: e.target.value }))} placeholder="记录发行方公告日期、流动性及风控注意点" />
                </label>
                <label className="exdiv-check-inline">
                  <input type="checkbox" checked={eventDraft.enabled} onChange={e => setEventDraft(d => ({ ...d, enabled: e.target.checked }))} />
                  启用行情监控
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null} onClick={() => void onSaveEvent()}>
                  保存事件
                </button>
                <button type="button" className="button secondary" onClick={() => setShowEventForm(false)}>
                  取消
                </button>
              </div>
            </div>
          ) : null}

          <div className="exdiv-table-wrap">
            {filteredEvents.length === 0 ? (
              <TableEmpty>当前筛选条件下没有除息事件。</TableEmpty>
            ) : (
              <table className="data exdiv-table">
                <thead>
                  <tr>
                    <th>路径与标的</th>
                    <th>除息日 / 夜盘切价</th>
                    <th>实时盘口与资金费</th>
                    <th>毛除息 / 成本拆解</th>
                    <th>预计净收益</th>
                    <th>状态与操作</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredEvents.map(row => {
                    const { event, quote, pricing, autoRule } = row;
                    const positive = pricing.netYieldLeg1Bp > 0;
                    return (
                      <tr key={event.id} className={!event.enabled ? 'exdiv-row-muted' : undefined}>
                        <td>
                          <div className="exdiv-cell-title">
                            <span className={`exdiv-path-tag path-${event.path.toLowerCase()}`}>路径 {event.path}</span>
                            <strong>{event.name}</strong>
                          </div>
                          <div className="exdiv-mono-sub">
                            空 {event.leg1.symbol}（分红 ${event.leg1.dividendUsd}） / {event.leg2.openSide === 'short' ? '空' : '多'} {event.leg2.symbol}（1:{event.leg2.notionalRatio}）
                          </div>
                          <div className="exdiv-tags">
                            {event.exemptionStatus === 'verified' ? <span className="exdiv-tag ok">豁免已核实</span> : null}
                            {event.exemptionStatus === 'unverified' ? <span className="exdiv-tag warn">豁免未核实</span> : null}
                            {pricing.warnings.filter(w => w !== 'exemption_unverified').map(w => (
                              <span key={w} className="exdiv-tag warn">{WARNING_LABELS[w]}</span>
                            ))}
                          </div>
                        </td>
                        <td>
                          <div className="exdiv-mono-strong">{event.exDate}</div>
                          <div className="muted">{formatCutoffUtc8(event.cutoffUtcMs)}</div>
                          <div className={pricing.msToCutoff < 0 ? 'muted' : 'exdiv-countdown'}>{formatCountdown(pricing.msToCutoff)}</div>
                        </td>
                        <td className="exdiv-mono-cell">
                          {quote?.leg1 && quote?.leg2 ? (
                            <>
                              <div>L1: {quote.leg1.mid.toFixed(4)}（费率 {(quote.leg1.fundingRate * 10000).toFixed(1)} bp/{quote.leg1.fundingIntervalHours}h）</div>
                              <div>L2: {quote.leg2.mid.toFixed(4)}（费率 {(quote.leg2.fundingRate * 10000).toFixed(1)} bp/{quote.leg2.fundingIntervalHours}h）</div>
                            </>
                          ) : (
                            <span className="muted">{quote?.error ?? '等待刷新'}</span>
                          )}
                        </td>
                        <td className="exdiv-mono-cell">
                          <div>毛除息：{formatBp(pricing.grossDividendLeg1Bp)}</div>
                          <div className="muted">
                            基差 {pricing.entryBasisBp.toFixed(1)} · 费 {pricing.feeCostLeg1Bp.toFixed(1)} · 滑 {pricing.slippageCostLeg1Bp.toFixed(1)} · 资 {pricing.fundingCostLeg1Bp.toFixed(1)} bp
                          </div>
                        </td>
                        <td className="exdiv-mono-cell">
                          <div className={positive ? 'exdiv-yield-pos' : 'exdiv-yield-neg'}>
                            {formatBp(pricing.netYieldLeg1Bp)}
                          </div>
                          <div className="muted">
                            合计名义 {formatBp(pricing.netYieldTotalBp)} · {formatUsd(pricing.expectedPnlUsd)}
                          </div>
                        </td>
                        <td>
                          <div className="exdiv-row-actions">
                            <a
                              href="#/exdiv-arb/desk"
                              className="button primary exdiv-btn-sm"
                              onClick={() => setSelectedEventId(event.id)}
                            >
                              去预览/规则
                            </a>
                            <button type="button" className="button secondary exdiv-btn-sm" onClick={() => onEditEvent(event)}>编辑</button>
                            <button
                              type="button"
                              className="button secondary exdiv-btn-sm"
                              aria-label={`删除 ${event.name}`}
                              onClick={() => void onDeleteEvent(event)}
                            >
                              <Trash2 size={13} aria-hidden="true" />
                            </button>
                          </div>
                          {autoRule ? (
                            <div className="muted">自动规则：{autoRule.enabled ? `已启用（${autoRule.mode}）` : '已保存未启用'}</div>
                          ) : null}
                          {row.openPositionCount > 0 ? (
                            <div className="exdiv-open-note">在持 {row.openPositionCount} 笔（${row.openNotionalLeg1Usd}）</div>
                          ) : null}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>
        </section>
      ) : null}

      {/* === Tab 2: 双腿预览与自动规则 === */}
      {tab === 'desk' ? (
        <div className="exdiv-two-col">
          <section className="panel">
            <div className="panel-heading">
              <h2><ArrowLeftRight size={15} aria-hidden="true" /> 手动双腿预览与提交</h2>
            </div>
            <div className="exdiv-card-body">
              <label className="exdiv-field">
                <span>选择除息事件</span>
                <select value={selectedEventId} onChange={e => setSelectedEventId(e.target.value)}>
                  {state.events.map(r => (
                    <option key={r.event.id} value={r.event.id}>
                      [路径 {r.event.path}] {r.event.name}（{r.event.exDate}）
                    </option>
                  ))}
                </select>
              </label>

              {selectedRow ? (
                <div className="exdiv-summary-strip">
                  <span>{PATH_LABELS[selectedRow.event.path]}</span>
                  <span>切价：{formatCutoffUtc8(selectedRow.event.cutoffUtcMs)}</span>
                  <span>净收益：{formatBp(selectedRow.pricing.netYieldLeg1Bp)}</span>
                </div>
              ) : null}

              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>Leg 1 名义金额（USD）</span>
                  <input value={openNotional} onChange={e => setOpenNotional(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>执行模式</span>
                  <select value={openMode} onChange={e => setOpenMode(e.target.value as 'shadow' | 'live')}>
                    <option value="shadow">Shadow 模拟盘（零真实下单）</option>
                    <option value="live">实盘（真实双腿 IOC）</option>
                  </select>
                </label>
              </div>

              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || !selectedEventId} onClick={() => void onPreviewOpen()}>
                  生成双腿预览
                </button>
              </div>

              {openPreview ? (
                <div className="exdiv-preview-box">
                  <h3>预览结果（20 秒内有效 · {openPreview.mode === 'live' ? '实盘' : 'Shadow'}）</h3>
                  <div className="exdiv-leg-pair">
                    <div className="exdiv-leg-card">
                      <div className="muted">Leg 1（先执行）· {openPreview.leg1.venue}</div>
                      <strong>{openPreview.leg1.side === 'short' ? '做空' : '做多'} {openPreview.leg1.symbol}</strong>
                      <div className="exdiv-mono-sub">数量 {openPreview.leg1.quantity} · 保护限价 {openPreview.leg1.limitPrice} · 名义 ${openPreview.leg1.notionalUsd}</div>
                    </div>
                    <div className="exdiv-leg-card">
                      <div className="muted">Leg 2（按 Leg1 实际成交比例对冲）· {openPreview.leg2.venue}</div>
                      <strong>{openPreview.leg2.side === 'short' ? '做空' : '做多'} {openPreview.leg2.symbol}</strong>
                      <div className="exdiv-mono-sub">数量 {openPreview.leg2.quantity} · 保护限价 {openPreview.leg2.limitPrice} · 名义 ${openPreview.leg2.notionalUsd}</div>
                    </div>
                  </div>
                  <div className="exdiv-mono-sub">
                    预计净收益：{formatBp(openPreview.pricing.netYieldLeg1Bp)}（约 {formatUsd(openPreview.pricing.expectedPnlUsd)}）
                  </div>
                  {openPreview.exemptionWarning ? <Callout tone="warning">{openPreview.exemptionWarning}</Callout> : null}
                  {openPreview.crossSettlementWarning ? <Callout tone="info">{openPreview.crossSettlementWarning}</Callout> : null}
                  {openPreview.requiresUnverifiedConfirm ? (
                    <label className="exdiv-check-inline exdiv-danger-check">
                      <input type="checkbox" checked={confirmUnverified} onChange={e => setConfirmUnverified(e.target.checked)} />
                      我已人工核实 Binance 对该合约的分红豁免规则，自愿承担非豁免扣款风险
                    </label>
                  ) : null}
                  <div className="exdiv-form-actions">
                    <button
                      type="button"
                      className={openPreview.mode === 'live' ? 'button danger' : 'button primary'}
                      disabled={busyKey !== null}
                      onClick={() => void onSubmitOpen()}
                    >
                      <CheckCircle2 size={14} aria-hidden="true" /> 确认提交{openPreview.mode === 'live' ? '实盘' : '模拟盘'}双腿委托
                    </button>
                    <button type="button" className="button secondary" onClick={() => setOpenPreview(null)}>放弃预览</button>
                  </div>
                </div>
              ) : null}
            </div>
          </section>

          <section className="panel">
            <div className="panel-heading">
              <h2><SlidersHorizontal size={15} aria-hidden="true" /> 事件定时 / 条件自动规则</h2>
            </div>
            <div className="exdiv-card-body">
              <p className="muted">
                在美股夜盘切价前的建仓窗口内，若实时净收益达到门槛且负资金费不超限，自动按单批名义金额分批双腿建仓；除息切价后按延迟时间自动双腿平仓。
              </p>
              <div className="exdiv-grid">
                <label className="exdiv-check-inline">
                  <input type="checkbox" checked={ruleEnabled} onChange={e => setRuleEnabled(e.target.checked)} />
                  启用该事件自动规则
                </label>
                <label className="exdiv-field">
                  <span>自动规则模式</span>
                  <select value={ruleMode} onChange={e => setRuleMode(e.target.value as 'shadow' | 'live')}>
                    <option value="shadow">Shadow 模拟盘</option>
                    <option value="live">实盘</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>切价前多少分钟开启建仓</span>
                  <input value={ruleLeadMin} onChange={e => setRuleLeadMin(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>切价前多少分钟停止新开</span>
                  <input value={ruleStopMin} onChange={e => setRuleStopMin(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>最低净收益门槛（bp）</span>
                  <input value={ruleMinYieldBp} onChange={e => setRuleMinYieldBp(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>最大负资金费容忍（单期 bp）</span>
                  <input value={ruleMaxNegFundBp} onChange={e => setRuleMaxNegFundBp(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>单批名义金额（Leg 1 USD）</span>
                  <input value={ruleSliceUsd} onChange={e => setRuleSliceUsd(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>事件总目标名义（Leg 1 USD）</span>
                  <input value={ruleMaxTotalUsd} onChange={e => setRuleMaxTotalUsd(e.target.value)} />
                </label>
                <label className="exdiv-field">
                  <span>除息后延迟平仓（分钟）</span>
                  <input value={ruleExitMin} onChange={e => setRuleExitMin(e.target.value)} />
                </label>
              </div>
              {selectedRow?.event.exemptionStatus === 'unverified' ? (
                <label className="exdiv-check-inline exdiv-danger-check">
                  <input type="checkbox" checked={ruleConfirmUnverified} onChange={e => setRuleConfirmUnverified(e.target.checked)} />
                  我已人工核实该标的豁免规则，允许实盘自动规则触发
                </label>
              ) : null}
              {selectedRow?.autoRule?.lastAction ? (
                <Callout tone="info">最近触发：{selectedRow.autoRule.lastAction}</Callout>
              ) : null}
              {selectedRow?.autoRule?.lastError ? (
                <Callout tone="warning">最近异常：{selectedRow.autoRule.lastError}</Callout>
              ) : null}
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null || !selectedEventId} onClick={() => void onSaveAutoRule()}>
                  保存自动规则
                </button>
                {selectedRow?.autoRule ? (
                  <button type="button" className="button secondary" disabled={busyKey !== null} onClick={() => void onDeleteAutoRule()}>
                    移除规则
                  </button>
                ) : null}
              </div>
            </div>
          </section>
        </div>
      ) : null}

      {/* === Tab 3: 持仓、任务与异常核对 === */}
      {tab === 'positions' ? (
        <div className="exdiv-stack">
          {closePreview ? (
            <section className="panel exdiv-preview-panel">
              <div className="panel-heading">
                <h2>双腿平仓预览（{closePreview.mode === 'live' ? '实盘' : 'Shadow'} · 20 秒有效）</h2>
              </div>
              <div className="exdiv-card-body">
                <div className="exdiv-leg-pair">
                  <div className="exdiv-leg-card">
                    <div className="muted">平仓 Leg 1 · {closePreview.leg1.venue}</div>
                    <strong>{closePreview.leg1.side === 'short' ? '卖出' : '买入'} {closePreview.leg1.symbol} {closePreview.leg1.quantity}</strong>
                    <div className="exdiv-mono-sub">保护限价 {closePreview.leg1.limitPrice}（reduceOnly）</div>
                  </div>
                  <div className="exdiv-leg-card">
                    <div className="muted">平仓 Leg 2 · {closePreview.leg2.venue}</div>
                    <strong>{closePreview.leg2.side === 'short' ? '卖出' : '买入'} {closePreview.leg2.symbol} {closePreview.leg2.quantity}</strong>
                    <div className="exdiv-mono-sub">保护限价 {closePreview.leg2.limitPrice}（reduceOnly）</div>
                  </div>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className={closePreview.mode === 'live' ? 'button danger' : 'button primary'} disabled={busyKey !== null} onClick={() => void onSubmitClose()}>
                    确认双腿平仓
                  </button>
                  <button type="button" className="button secondary" onClick={() => setClosePreview(null)}>取消</button>
                </div>
              </div>
            </section>
          ) : null}

          <section className="panel">
            <div className="panel-heading">
              <h2><AlertTriangle size={15} aria-hidden="true" /> 持仓与异常核对（{state.positions.length}）</h2>
            </div>
            <div className="exdiv-table-wrap">
              {state.positions.length === 0 ? (
                <TableEmpty>暂无除息套利持仓记录。</TableEmpty>
              ) : (
                <table className="data exdiv-table">
                  <thead>
                    <tr>
                      <th>事件与模式</th>
                      <th>双腿实际持仓</th>
                      <th>状态</th>
                      <th>预估 / 已实现盈亏</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.positions.map(pos => (
                      <tr key={pos.id}>
                        <td>
                          <div className="exdiv-cell-title">
                            <span className={`exdiv-path-tag path-${pos.path.toLowerCase()}`}>路径 {pos.path}</span>
                            <span className={`exdiv-tag ${pos.mode === 'live' ? 'warn' : 'ok'}`}>{pos.mode === 'live' ? '实盘' : 'Shadow'}</span>
                            <strong>{pos.eventName}</strong>
                          </div>
                          {pos.attentionReason ? <div className="exdiv-attention-note">{pos.attentionReason}</div> : null}
                        </td>
                        <td className="exdiv-mono-cell">
                          <div>L1: {pos.leg1Side === 'short' ? '空' : '多'} {pos.leg1Symbol} {pos.leg1Qty} @ {pos.leg1EntryPrice.toFixed(4)}</div>
                          <div>L2: {pos.leg2Side === 'short' ? '空' : '多'} {pos.leg2Symbol} {pos.leg2Qty} @ {pos.leg2EntryPrice.toFixed(4)}</div>
                        </td>
                        <td>
                          <span className={`exdiv-status-pill st-${pos.status}`}>{positionStatusLabel(pos.status)}</span>
                        </td>
                        <td className="exdiv-mono-cell">
                          <div>{pos.status === 'closed' ? `实现 ${formatUsd(pos.realizedPnlUsd)}` : `预计 ${formatUsd(pos.estimatedPnlUsd)}`}</div>
                          <div className="muted">Leg1 名义 ${pos.notionalLeg1Usd}</div>
                        </td>
                        <td>
                          <div className="exdiv-row-actions">
                            {pos.status === 'open' ? (
                              <button type="button" className="button primary exdiv-btn-sm" disabled={busyKey !== null} onClick={() => void onPreviewClose(pos)}>
                                预览平仓
                              </button>
                            ) : null}
                            {pos.status === 'attention' ? (
                              <>
                                <button type="button" className="button secondary exdiv-btn-sm" disabled={busyKey !== null} onClick={() => void onReconcile(pos)}>
                                  查单核对
                                </button>
                                <button type="button" className="button danger exdiv-btn-sm" disabled={busyKey !== null} onClick={() => void onDismiss(pos)}>
                                  人工解除锁定
                                </button>
                              </>
                            ) : null}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>

          <section className="panel">
            <div className="panel-heading">
              <h2>最近双腿执行流水（{state.recentJobs.length}）</h2>
            </div>
            <div className="exdiv-table-wrap">
              {state.recentJobs.length === 0 ? (
                <TableEmpty>暂无执行记录。</TableEmpty>
              ) : (
                <table className="data exdiv-table">
                  <thead>
                    <tr>
                      <th>任务</th>
                      <th>状态与说明</th>
                      <th>双腿明细（clientOrderId / 成交）</th>
                    </tr>
                  </thead>
                  <tbody>
                    {state.recentJobs.map(job => (
                      <tr key={job.id}>
                        <td className="exdiv-mono-cell">
                          <div><strong>{job.id}</strong></div>
                          <div className="muted">{job.action === 'open' ? '开仓' : '平仓'} · {job.mode} · {job.source === 'auto' ? '自动' : '手动'}</div>
                        </td>
                        <td>
                          <span className={`exdiv-status-pill st-${job.status === 'completed' ? 'open' : job.status === 'attention' ? 'attention' : 'closed'}`}>
                            {jobStatusLabel(job.status)}
                          </span>
                          {job.message ? <div className="muted">{job.message}</div> : null}
                        </td>
                        <td className="exdiv-mono-cell">
                          {job.legs.map(leg => (
                            <div key={leg.id}>
                              L{leg.legIndex} {leg.symbol} {leg.side} {leg.filledQty}/{leg.requestedQty} ({leg.status}) · {leg.clientOrderId}
                            </div>
                          ))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </section>
        </div>
      ) : null}

      {/* === Tab 4: 账户与风控设置 === */}
      {tab === 'settings' && settingsDraft ? (
        <div className="exdiv-stack">
          <section className="panel">
            <div className="panel-heading">
              <h2><SlidersHorizontal size={15} aria-hidden="true" /> 运行模式、Binance 来源与风控参数</h2>
            </div>
            <div className="exdiv-card-body">
              <div className="exdiv-grid">
                <label className="exdiv-field">
                  <span>模块运行模式</span>
                  <select
                    value={settingsDraft.mode}
                    onChange={e => setSettingsDraft(s => s ? { ...s, mode: e.target.value as ExDivMode } : s)}
                  >
                    <option value="monitor">仅监控与测算</option>
                    <option value="shadow">Shadow 模拟盘</option>
                    <option value="live">实盘（真实双腿下单）</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>Binance 账户来源</span>
                  <select
                    value={settingsDraft.binanceSource}
                    onChange={e => setSettingsDraft(s => s ? { ...s, binanceSource: e.target.value as ExDivBinanceSource } : s)}
                  >
                    <option value="oil">复用主服务 oil Binance（带 L205 隔离）</option>
                    <option value="dedicated">使用本模块独立 Binance 子账号</option>
                  </select>
                </label>
                <label className="exdiv-field">
                  <span>榜单默认 Leg 1 名义（USD）</span>
                  <input type="number" value={settingsDraft.defaultNotionalUsd} onChange={e => setSettingsDraft(s => s ? { ...s, defaultNotionalUsd: Number(e.target.value) } : s)} />
                </label>
                <label className="exdiv-field">
                  <span>单次最大 Leg 1 名义（USD）</span>
                  <input type="number" value={settingsDraft.maxSingleNotionalUsd} onChange={e => setSettingsDraft(s => s ? { ...s, maxSingleNotionalUsd: Number(e.target.value) } : s)} />
                </label>
                <label className="exdiv-field">
                  <span>实盘最大滑点保护（bp）</span>
                  <input type="number" value={settingsDraft.maxSlippageBp} onChange={e => setSettingsDraft(s => s ? { ...s, maxSlippageBp: Number(e.target.value) } : s)} />
                </label>
                <label className="exdiv-field">
                  <span>盘口新鲜度上限（ms）</span>
                  <input type="number" value={settingsDraft.maxQuoteAgeMs} onChange={e => setSettingsDraft(s => s ? { ...s, maxQuoteAgeMs: Number(e.target.value) } : s)} />
                </label>
                <label className="exdiv-field">
                  <span>Binance Taker 费率（bp）</span>
                  <input type="number" step="0.5" value={settingsDraft.binanceTakerFeeBp} onChange={e => setSettingsDraft(s => s ? { ...s, binanceTakerFeeBp: Number(e.target.value) } : s)} />
                </label>
                <label className="exdiv-field">
                  <span>Hyperliquid Taker 费率（bp）</span>
                  <input type="number" step="0.5" value={settingsDraft.hlTakerFeeBp} onChange={e => setSettingsDraft(s => s ? { ...s, hlTakerFeeBp: Number(e.target.value) } : s)} />
                </label>
                <label className="exdiv-field">
                  <span>飞书机会告警阈值（bp）</span>
                  <input type="number" value={settingsDraft.alertMinNetYieldBp} onChange={e => setSettingsDraft(s => s ? { ...s, alertMinNetYieldBp: Number(e.target.value) } : s)} />
                </label>
                <label className="exdiv-field">
                  <span>除息后默认持有（分钟）</span>
                  <input type="number" value={settingsDraft.defaultExitHoldMinutes} onChange={e => setSettingsDraft(s => s ? { ...s, defaultExitHoldMinutes: Number(e.target.value) } : s)} />
                </label>
                <label className="exdiv-check-inline">
                  <input
                    type="checkbox"
                    checked={settingsDraft.alertOpportunityEnabled}
                    onChange={e => setSettingsDraft(s => s ? { ...s, alertOpportunityEnabled: e.target.checked } : s)}
                  />
                  启用飞书高净收益机会提醒（4h 去重）
                </label>
              </div>
              <div className="exdiv-form-actions">
                <button type="button" className="button primary" disabled={busyKey !== null} onClick={() => void onSaveSettings()}>
                  保存设置（v{state.settings.revision}）
                </button>
              </div>
            </div>
          </section>

          <div className="exdiv-two-col">
            <section className="panel">
              <div className="panel-heading">
                <h2><Wallet size={15} aria-hidden="true" /> Binance 账户（{state.accounts.oilBinanceAvailable ? 'oil 已可用' : 'oil 未配置'}）</h2>
              </div>
              <div className="exdiv-card-body">
                <p className="muted">
                  主服务状态：{state.accounts.oilBinanceLabel ?? '当前服务未配置 oil Binance 账户'}。
                  独立子账号状态：{state.accounts.dedicatedBinance.configured ? `${state.accounts.dedicatedBinance.maskedId}（${state.accounts.dedicatedBinance.extraMasked}）` : '未录入'}。
                </p>
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>独立子账号 API Key</span>
                    <input value={bnApiKey} onChange={e => setBnApiKey(e.target.value)} autoComplete="off" placeholder="仅在切换为独立子账号时需要" />
                  </label>
                  <label className="exdiv-field">
                    <span>独立子账号 API Secret</span>
                    <input type="password" value={bnApiSecret} onChange={e => setBnApiSecret(e.target.value)} autoComplete="off" />
                  </label>
                  <label className="exdiv-field">
                    <span>账户模式</span>
                    <select value={bnAccountMode} onChange={e => setBnAccountMode(e.target.value as 'standard' | 'portfolio-margin')}>
                      <option value="standard">标准 USDT 合约</option>
                      <option value="portfolio-margin">统一账户（Portfolio Margin）</option>
                    </select>
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className="button primary" disabled={busyKey !== null || !bnApiKey || !bnApiSecret} onClick={() => void onSaveDedicatedBinance()}>
                    验证并保存独立 Binance
                  </button>
                  {state.accounts.dedicatedBinance.configured ? (
                    <button type="button" className="button secondary" disabled={busyKey !== null} onClick={() => void onResetDedicatedBinance()}>
                      移除独立凭据
                    </button>
                  ) : null}
                </div>
              </div>
            </section>

            <section className="panel">
              <div className="panel-heading">
                <h2><Wallet size={15} aria-hidden="true" /> Hyperliquid xyz: 专用 API 钱包（路径 C）</h2>
              </div>
              <div className="exdiv-card-body">
                <p className="muted">
                  当前状态：{state.accounts.hyperliquidXyz.configured
                    ? `${state.accounts.hyperliquidXyz.maskedId} · ${state.accounts.hyperliquidXyz.extraMasked}（到期 ${state.accounts.hyperliquidXyz.validUntil?.slice(0, 10) ?? '—'}）`
                    : '未录入'}。请使用独立于原生跨所的 API 钱包私钥，确保 xyz 盘已有充足 USDC 保证金。
                </p>
                {state.accounts.hyperliquidXyz.error ? <Callout tone="warning">{state.accounts.hyperliquidXyz.error}</Callout> : null}
                <div className="exdiv-grid">
                  <label className="exdiv-field">
                    <span>交易账户地址（0x...）</span>
                    <input value={hlAddress} onChange={e => setHlAddress(e.target.value)} autoComplete="off" placeholder="主账户或子账户地址" />
                  </label>
                  <label className="exdiv-field">
                    <span>所属主账户地址（子账户时填写）</span>
                    <input value={hlMaster} onChange={e => setHlMaster(e.target.value)} autoComplete="off" placeholder="主账户直接下单时留空" />
                  </label>
                  <label className="exdiv-field exdiv-span-2">
                    <span>主账户授权的 API 钱包私钥</span>
                    <input type="password" value={hlPrivateKey} onChange={e => setHlPrivateKey(e.target.value)} autoComplete="off" placeholder="仅填写 API 钱包私钥，不要填主账户私钥" />
                  </label>
                </div>
                <div className="exdiv-form-actions">
                  <button type="button" className="button primary" disabled={busyKey !== null || !hlAddress || !hlPrivateKey} onClick={() => void onSaveHl()}>
                    核验并保存 HL xyz 凭据
                  </button>
                  {state.accounts.hyperliquidXyz.configured ? (
                    <button type="button" className="button secondary" disabled={busyKey !== null} onClick={() => void onResetHl()}>
                      移除 HL 凭据
                    </button>
                  ) : null}
                </div>
              </div>
            </section>
          </div>
        </div>
      ) : null}
    </div>
  );
}
