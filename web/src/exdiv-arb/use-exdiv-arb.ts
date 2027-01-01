import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useListFilters } from '../shared/use-list-filters.ts';
import type {
  ExDivAutoRule, ExDivEvent, ExDivEventRowView, ExDivPath, ExDivPosition,
  ExDivPreview, ExDivRebalancePreview, ExDivSettings, ExDivStateView, KoruRebalanceConfig,
} from '../../../src/exdiv-arb/types.ts';
import { api, ApiError, writeTradeRequest } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { submitDomainTrade } from '../domain-trade-requests.ts';
import { isPreDispatchAuthRejection } from '../shared/pre-dispatch-rejection.ts';
import { StepUpCancelledError, StepUpUnavailableError } from '../shared/step-up-client.ts';
import {
  autoRuleToDraft, defaultEventDraft, filterAndSortEvents, type AutoRuleDraft, type EventDraft,
  type ExDivSortMode, type ExDivTab, koruRebalanceConfigToDraft, type KoruRebalanceConfigDraft,
  type SettingsDraft, settingsToDraft, validateAutoRuleDraft, validateEventDraft,
  validateKoruRebalanceConfigDraft, validateSettingsDraft,
} from './exdiv-arb-form.ts';
import { useLiveResource } from '../use-live-resource.ts';
import {
  eventToDraft, type ExDivBanner, jobStatusLabel,
  type LocalExDivPreview, type LocalRebalancePreview, useActiveCoarseNow,
} from './shared.tsx';

const REFRESH_MS = 2_000;

export function useExDivArb(tab: ExDivTab, onExpired: () => void, active = tab !== 'bitget-koru') {
  const { confirm, isAlive } = useDialogGuard();
  const resource = useLiveResource<ExDivStateView>('/api/exdiv-arb/state', {
    intervalMs: active ? REFRESH_MS : null,
    timeoutMs: 10_000,
    onExpired,
  });
  const { data: state, status, error, refresh, commit } = resource;
  const stateRef = useRef<ExDivStateView | null>(null);
  stateRef.current = state;
  const pollBlocked = status === 'error' || status === 'offline' || Boolean(error);

  const [banner, setBanner] = useState<ExDivBanner | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const busyRef = useRef(false);
  const setBusySync = useCallback((next: string | null) => {
    busyRef.current = next !== null;
    if (isAlive()) setBusyKey(next);
  }, [isAlive]);
  const openDeadlineNow = useActiveCoarseNow(5_000, active, resource.receivedAt);

  // Tab 1: Opportunities & Calendar state
  const [{ pathFilter, onlyUpcoming, sortMode }, changeFilters] = useListFilters('exDiv.calendar', {
    pathFilter: ['ALL', 'B', 'C', 'A'], onlyUpcoming: true, sortMode: ['yield', 'time'],
  });
  const [showEventForm, setShowEventForm] = useState(false);
  const [eventDraft, setEventDraft] = useState<EventDraft>(() => defaultEventDraft('B'));

  // KORU/EWY EWY-only live rebalance state
  const [showRebalanceConfig, setShowRebalanceConfig] = useState(false);
  const [rebalanceConfigDraft, setRebalanceConfigDraft] = useState<KoruRebalanceConfigDraft | null>(null);
  const [rebalanceConfigDirty, setRebalanceConfigDirty] = useState(false);
  const rebalanceDraftSeqRef = useRef(0);
  const [rebalancePreview, setRebalancePreview] = useState<LocalRebalancePreview | null>(null);
  const rebalancePreviewSeqRef = useRef(0);

  // Tab 2: Desk (Preview + Manual Open + Auto Rule) state
  const [selectedEventId, setSelectedEventId] = useState<string>('');
  const [openNotional, setOpenNotional] = useState<string>('500');
  const [openMode, setOpenMode] = useState<'shadow' | 'live'>('shadow');
  const [openPreview, setOpenPreview] = useState<LocalExDivPreview | null>(null);
  const [confirmUnverified, setConfirmUnverified] = useState(false);
  const openPreviewSeqRef = useRef(0);

  const [ruleDraft, setRuleDraft] = useState<AutoRuleDraft>(() => autoRuleToDraft(null, '', undefined));
  const [ruleDirty, setRuleDirty] = useState(false);
  const lastRuleEventIdRef = useRef<string>('');
  const ruleDraftSeqRef = useRef(0);
  const selectedEventIdRef = useRef(selectedEventId);
  selectedEventIdRef.current = selectedEventId;
  const updateRuleDraft = useCallback((updater: (prev: AutoRuleDraft) => AutoRuleDraft) => {
    ruleDraftSeqRef.current += 1;
    setRuleDirty(true);
    setRuleDraft(prev => updater(prev));
  }, []);

  // Tab 3: Close Preview state
  const [closePreview, setClosePreview] = useState<LocalExDivPreview | null>(null);
  const closePreviewSeqRef = useRef(0);

  // Tab 4: Settings & Accounts forms
  const [settingsDraft, setSettingsDraft] = useState<SettingsDraft | null>(null);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const settingsDraftSeqRef = useRef(0);
  const updateSettingsDraft = useCallback((updater: (prev: SettingsDraft) => SettingsDraft) => {
    settingsDraftSeqRef.current += 1;
    setSettingsDirty(true);
    setSettingsDraft(prev => (prev ? updater(prev) : prev));
  }, []);
  const reloadLatestSettings = useCallback(() => {
    const s = stateRef.current?.settings;
    if (!s) return;
    settingsDraftSeqRef.current += 1;
    setSettingsDraft(settingsToDraft(s));
    setSettingsDirty(false);
  }, []);
  const [bnApiKey, setBnApiKey] = useState('');
  const [bnApiSecret, setBnApiSecret] = useState('');
  const [bnAccountMode, setBnAccountMode] = useState<'standard' | 'portfolio-margin'>('standard');
  const [hlAddress, setHlAddress] = useState('');
  const [hlMaster, setHlMaster] = useState('');
  const [hlPrivateKey, setHlPrivateKey] = useState('');

  const filteredEvents = useMemo(
    () => (state ? filterAndSortEvents(state.events, pathFilter, onlyUpcoming, sortMode) : []),
    [state, pathFilter, onlyUpcoming, sortMode],
  );

  // 离开设置页签时清理内存中的明文凭据输入（FP2-1）
  useEffect(() => {
    if (tab !== 'settings') {
      setBnApiSecret('');
      setHlPrivateKey('');
    }
  }, [tab]);

  // Sync selected event (including reset when deleted) & settings draft (FP1-1 / FP2-2)
  useEffect(() => {
    if (!state) return;
    const stillExists = selectedEventId && state.events.some(r => r.event.id === selectedEventId);
    if (!stillExists) {
      if (state.events.length > 0) {
        const upcoming = filterAndSortEvents(state.events, 'ALL', true);
        const first = upcoming.find(r => r.event.enabled && r.event.leg1.symbol === 'SQQQUSDT' && r.event.leg2.symbol === 'TQQQUSDT')
          ?? upcoming[0] ?? state.events[0]!;
        setSelectedEventId(first.event.id);
        if (!selectedEventId) {
          setOpenNotional(String(state.settings.defaultNotionalUsd));
          setOpenMode('shadow');
        }
      } else if (selectedEventId) {
        setSelectedEventId('');
      }
    }
    if (!settingsDraft) {
      setSettingsDraft(settingsToDraft(state.settings));
      setSettingsDirty(false);
    } else if (!settingsDirty && state.settings.revision > settingsDraft.revision) {
      setSettingsDraft(settingsToDraft(state.settings));
    }
    const remoteRebCfg = state.koruRebalance?.config;
    if (remoteRebCfg) {
      if (!rebalanceConfigDraft) {
        setRebalanceConfigDraft(koruRebalanceConfigToDraft(remoteRebCfg));
        setRebalanceConfigDirty(false);
      } else if (!rebalanceConfigDirty && remoteRebCfg.revision > rebalanceConfigDraft.revision) {
        setRebalanceConfigDraft(koruRebalanceConfigToDraft(remoteRebCfg));
      }
    }
  }, [state, selectedEventId, settingsDraft, settingsDirty, rebalanceConfigDraft, rebalanceConfigDirty]);

  const selectedRow: ExDivEventRowView | null = useMemo(
    () => state?.events.find(r => r.event.id === selectedEventId) ?? null,
    [state, selectedEventId],
  );

  const openBlocked = !!selectedRow && (!!selectedRow.pricing.entryBlock
    || openDeadlineNow >= (selectedRow.pricing.binanceWindow?.entryDeadline ?? selectedRow.event.cutoffUtcMs));

  // 开仓预览随事件/金额/模式变更立即失效，避免旧预览串单（FP1-2）
  useEffect(() => {
    openPreviewSeqRef.current += 1;
    setOpenPreview(null);
    setConfirmUnverified(false);
  }, [selectedEventId, selectedRow?.event.updatedAt, openNotional, openMode]);

  // 自动规则表单仅在切换事件或未编辑状态下随服务端同步，不覆盖用户正在编辑的输入（FP2-2 / P1-7）
  useEffect(() => {
    if (!selectedRow) return;
    const eventChanged = lastRuleEventIdRef.current !== selectedRow.event.id;
    if (eventChanged || !ruleDirty) {
      lastRuleEventIdRef.current = selectedRow.event.id;
      ruleDraftSeqRef.current += 1;
      setRuleDraft(autoRuleToDraft(selectedRow.autoRule, selectedRow.event.id, state?.settings, selectedRow.entryTerms));
      setRuleDirty(false);
    }
  }, [selectedRow?.event.id, selectedRow?.entryTerms, selectedRow?.autoRule?.updatedAt, ruleDirty, state?.settings]);

  const ruleTermsChanged = !!selectedRow && ruleDraft.expectedEntryTerms !== selectedRow.entryTerms;

  // 平仓预览在对应持仓不再为 open、持仓修订变化或模块设置修订变化时立即清空（FP1-2）
  useEffect(() => {
    if (!closePreview?.positionId || !state) return;
    const target = state.positions.find(p => p.id === closePreview.positionId);
    const posRev = target?.revision ?? 0;
    if (!target || target.status !== 'open'
      || (closePreview.positionRevision !== undefined && posRev !== closePreview.positionRevision)
      || (closePreview.settingsRevision !== undefined && state.settings.revision !== closePreview.settingsRevision)) {
      closePreviewSeqRef.current += 1;
      setClosePreview(null);
    }
  }, [closePreview, state]);

  // EWY 调仓预览在持仓状态、实盘模式或任一设置/配置/持仓修订变化时立即作废
  useEffect(() => {
    if (!rebalancePreview || !state) return;
    const target = state.positions.find(p => p.id === rebalancePreview.positionId);
    const cfgRev = state.koruRebalance?.config.revision;
    const posRev = target?.revision ?? 0;
    if (!target || target.status !== 'open' || state.settings.mode !== 'live'
      || state.settings.revision !== rebalancePreview.settingsRevision
      || (cfgRev !== undefined && cfgRev !== rebalancePreview.configRevision)
      || posRev !== rebalancePreview.positionRevision) {
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
    }
  }, [rebalancePreview, state]);

  const handleError = useCallback((err: unknown, fallback: string) => {
    if (err instanceof ApiError && err.status === 401) onExpired();
    const msg = err instanceof ApiError || err instanceof Error ? err.message : fallback;
    const tone = err instanceof StepUpCancelledError || err instanceof StepUpUnavailableError ? 'warning' : 'error';
    setBanner({ tone, text: msg });
  }, [onExpired]);

  const onRefreshQuotes = async () => {
    if (busyRef.current) return;
    setBusySync('refresh');
    setBanner(null);
    try {
      if (!state?.cross) await api<ExDivStateView>('/api/exdiv-arb/refresh', { body: {} });
      await refresh();
      setBanner({ tone: 'success', text: '已重新读取后台最新行情' });
    } catch (err) {
      handleError(err, '刷新行情失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSaveEvent = async () => {
    if (busyRef.current) return;
    const checked = validateEventDraft(eventDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    setBusySync('save-event');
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
      setBusySync(null);
    }
  };

  const onToggleEventForm = () => {
    setEventDraft(defaultEventDraft(pathFilter === 'ALL' ? 'B' : pathFilter));
    setShowEventForm(v => !v);
  };

  const onEditEvent = (evt: ExDivEvent) => {
    setEventDraft(eventToDraft(evt));
    setShowEventForm(true);
  };

  const onDeleteEvent = async (evt: ExDivEvent) => {
    if (busyRef.current) return;
    setBusySync(`del-${evt.id}`);
    setBanner(null);
    try {
      const ok = await confirm(`确认删除「${evt.name}」及其关联自动规则？已历史平仓记录会保留。`, {
        title: '删除除息事件',
        confirmLabel: '确认删除',
        tone: 'danger',
      });
      if (!ok || !isAlive()) return;
      await api(`/api/exdiv-arb/events/${evt.id}/delete`, { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: `已删除事件「${evt.name}」` });
    } catch (err) {
      handleError(err, '删除事件失败');
    } finally {
      setBusySync(null);
    }
  };

  const onPreviewOpen = async () => {
    if (busyRef.current || !selectedEventId) return;
    if (selectedRow) {
      const deadline = selectedRow.pricing.binanceWindow?.entryDeadline ?? selectedRow.event.cutoffUtcMs;
      if (selectedRow.pricing.entryBlock || Date.now() >= deadline) {
        setBanner({ tone: 'warning', text: '当前已过建仓截止时间或暂不可建仓，请刷新状态后再试' });
        return;
      }
    }
    const notional = Number(openNotional.trim());
    if (!openNotional.trim() || !Number.isFinite(notional) || notional < 10) {
      setBanner({ tone: 'warning', text: '请输入有效的 Leg 1 名义金额（至少 10 USD）' });
      return;
    }
    const seq = ++openPreviewSeqRef.current;
    setBusySync('preview-open');
    setBanner(null);
    setOpenPreview(null);
    setConfirmUnverified(false);
    try {
      const preview = await api<ExDivPreview>('/api/exdiv-arb/preview/open', {
        body: { eventId: selectedEventId, notionalLeg1Usd: notional, mode: openMode },
      });
      if (seq !== openPreviewSeqRef.current || !isAlive()) return;
      const localNow = Date.now();
      setOpenPreview({ ...preview, localExpiresAt: localNow + Math.max(0, preview.expiresAt - preview.createdAt) });
    } catch (err) {
      if (seq !== openPreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成双腿开仓预览失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSubmitOpen = async () => {
    if (busyRef.current) return;
    const activePreview = openPreview;
    if (!activePreview) return;
    if (activePreview.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该开仓预览已过期，请重新生成预览后再提交' });
      return;
    }
    if (activePreview.requiresUnverifiedConfirm && !confirmUnverified) {
      setBanner({ tone: 'warning', text: '该标的不在当前 Binance 豁免名单中，请先勾选下方风险确认框' });
      return;
    }
    const seqAtStart = openPreviewSeqRef.current;
    setBusySync('submit-open');
    setBanner(null);
    try {
      if (activePreview.mode === 'live') {
        const ok = await confirm(
          `即将发送真实资金 IOC 双腿委托：${activePreview.leg1.symbol}（${activePreview.leg1.side === 'short' ? '做空' : '做多'} ${activePreview.leg1.quantity}）+ ${activePreview.leg2.symbol}（${activePreview.leg2.side === 'short' ? '做空' : '做多'} ${activePreview.leg2.quantity}）。`,
          {
            title: '确认提交实盘双腿委托',
            confirmLabel: '确认实盘下单',
            tone: 'danger',
          },
        );
        if (!ok || !isAlive() || seqAtStart !== openPreviewSeqRef.current) return;
        if (activePreview.localExpiresAt <= Date.now()) {
          setBanner({ tone: 'warning', text: '确认期间预览已过期，请重新生成预览' });
          return;
        }
      }
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'open',
        requestId => writeTradeRequest('/api/exdiv-arb/open', {
          requestId,
          previewId: activePreview.previewId,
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
      setBusySync(null);
    }
  };

  const [selection, select] = useState({ eventId: '', key: '', balance: false });
  const candidates = state?.cross?.rows.filter(r => r.eventId === selectedEventId) ?? [];
  const route = candidates.find(r => r.key === (selection.eventId === selectedEventId
    ? selection.key : selectedRow?.autoRule?.crossAuthorization?.route)) ?? candidates[0];
  const balance = !!route && route.kind === 'dual' && selection.eventId === selectedEventId &&
    selection.key === route.key && selection.balance;
  const choose = (key: string, reset = false) => select({ eventId: selectedEventId, key, balance: reset });
  const onCrossPreview = async () => {
    const cross = state?.cross, sessionScope = state?.crossSession;
    if (!state || !sessionScope || !selectedRow || !cross || !route || busyRef.current || pollBlocked) return;
    setBusySync('cross');
    setBanner(null);
    try {
      const p = await api<Awaited<ReturnType<ReturnType<typeof import('../../../src/exdiv-arb/cross-desk.ts').createCrossDesk>['preview']>>>(
        '/api/exdiv-arb/preview/cross', { body: { eventId: selectedEventId, route: route.key, terms: selectedRow.entryTerms,
          balance, binding: cross.binding, revision: state.settings.revision } });
      const leg = (l: typeof route.pair.legA) => l.symbol + (l.side === 'LONG' ? ' 多' : ' 空');
      const ok = await confirm('专户 ' + p.uid + '，' + leg(p.pair!.legA) + ' ' + p.a + ' 股，保护价 ' + p.limitA +
        '，' + leg(p.pair!.legB) + ' ' + p.b + ' 股，保护价 ' + p.limitB +
        '。首腿成交后按实际成交对冲，存在残腿风险。' + (p.balance ? '授权收盘后按净值自动调整第二腿。' : '不授权收盘配平。') +
        '手动单需在 CrossEx 自行平仓。', { title: '确认 CrossEx 双腿实盘', confirmLabel: '确认发送', tone: 'danger' });
      if (!ok || !isAlive() || stateRef.current?.crossSession !== sessionScope) return;
      const result = await submitDomainTrade<{ message: string }>('crossex', 'start',
        requestId => writeTradeRequest('/api/crossex/start', { requestId, previewId: p.previewId, confirm: true, mode: 'fok', sessionScope },
          { timeoutMs: 30000 }), { accepts: r => !!r?.message, sessionScope });
      if (result.state !== 'cancelled') setBanner({ tone: 'info', text: result.state === 'submitted' ? result.value.message : '请按原编号核对 CrossEx 回执' });
      await refresh();
    } catch (err) { handleError(err, 'CrossEx 预览或提交失败'); }
    finally { setBusySync(null); }
  };

  const onSaveAutoRule = async () => {
    if (busyRef.current || !selectedRow || !state || ruleDraft.eventId !== selectedEventId) return;
    const checked = validateAutoRuleDraft(
      ruleDraft,
      {
        maxSingleNotionalUsd: state.settings.maxSingleNotionalUsd,
        unverifiedExemption: selectedRow?.event.exemptionStatus === 'unverified',
        minLeadMs: selectedRow.pricing.binanceWindow && !selectedRow.activeModes.includes(ruleDraft.mode)
          ? selectedRow.event.cutoffUtcMs - selectedRow.pricing.binanceWindow.entryDeadline : undefined,
      },
    );
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    const eventIdAtStart = selectedEventId;
    const expectedTermsAtStart = ruleDraft.expectedEntryTerms;
    const seqAtSave = ruleDraftSeqRef.current;
    setBusySync('save-rule');
    setBanner(null);
    try {
      const cross = state.cross;
      const live = checked.payload.mode === 'live' && checked.payload.enabled;
      if (live) {
        if (!route || !cross?.uid || !cross.binding) return setBanner({ tone: 'warning', text: '需要匹配 CrossEx 在售组合和专户' });
        const { legA, legB } = route.pair;
        const ok = await confirm('专户 ' + cross.uid + ' · ' + legA.symbol + ' ' + legA.side + ' / ' + legB.symbol + ' ' + legB.side +
          '，单批 $' + checked.payload.sliceNotionalUsd + '，总上限 $' + checked.payload.maxTotalNotionalUsd +
          (balance ? '，含收盘净值配平。' : '，不授权配平。') +
          (route.kind === 'carry' ? '提前 60 分钟退出。' : '按规则到时退出。') + '停用或删除规则会停止自动退出。',
          { title: '授权 CrossEx 自动交易', confirmLabel: '确认授权', tone: 'danger' });
        if (!ok || !isAlive() || seqAtSave !== ruleDraftSeqRef.current) return;
      }
      const res = await submitDomainTrade<ExDivAutoRule>(
        'exdiv-arb',
        'auto-rule',
        requestId => writeTradeRequest('/api/exdiv-arb/auto-rules', {
          requestId,
          rule: { ...checked.payload, ...(live ? { crossAuthorization: {
            route: route!.key, balance, binding: cross!.binding, revision: state.settings.revision,
          } } : {}) },
        }),
        { accepts: r => Boolean(r?.id) },
      );
      if (res.state === 'submitted') {
        const curState = stateRef.current ?? state;
        if (curState) {
          commit({
            ...curState,
            events: curState.events.map(r => (r.event.id === eventIdAtStart
              ? { ...r, autoRule: res.value, autoEntryNeedsReview: false }
              : r)),
          });
        }
        if (isAlive() && ruleDraftSeqRef.current === seqAtSave && selectedEventIdRef.current === eventIdAtStart) {
          setRuleDraft(autoRuleToDraft(res.value, eventIdAtStart, (stateRef.current ?? state).settings, expectedTermsAtStart));
          setRuleDirty(false);
        }
      } else if (res.state === 'recovered') {
        if (isAlive() && ruleDraftSeqRef.current === seqAtSave && selectedEventIdRef.current === eventIdAtStart) {
          setRuleDirty(false);
        }
      }
      await refresh();
      if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实自动规则保存` });
      } else {
        setBanner({ tone: 'success', text: checked.payload.enabled ? '已保存并启用该事件的自动规则' : '已保存自动规则（当前未启用）' });
      }
    } catch (err) {
      handleError(err, '保存自动规则失败');
    } finally {
      setBusySync(null);
    }
  };

  const onDeleteAutoRule = async () => {
    if (busyRef.current || !selectedEventId) return;
    const eventIdAtStart = selectedEventId;
    const seqAtDelete = ruleDraftSeqRef.current;
    setBusySync('del-rule');
    setBanner(null);
    try {
      await api(`/api/exdiv-arb/auto-rules/${eventIdAtStart}/delete`, { body: {} });
      const curState = stateRef.current;
      if (curState) {
        commit({
          ...curState,
          events: curState.events.map(r => (r.event.id === eventIdAtStart
            ? { ...r, autoRule: null, autoEntryNeedsReview: false }
            : r)),
        });
      }
      if (isAlive() && ruleDraftSeqRef.current === seqAtDelete && selectedEventIdRef.current === eventIdAtStart) {
        const latestState = stateRef.current ?? curState;
        const latestRow = latestState?.events.find(r => r.event.id === eventIdAtStart);
        setRuleDraft(autoRuleToDraft(null, eventIdAtStart, latestState?.settings, latestRow?.entryTerms ?? ''));
        setRuleDirty(false);
      }
      await refresh();
      setBanner({ tone: 'info', text: '已移除该事件的自动规则' });
    } catch (err) {
      handleError(err, '移除自动规则失败');
    } finally {
      setBusySync(null);
    }
  };

  const onPreviewClose = async (pos: ExDivPosition) => {
    if (busyRef.current) return;
    const seq = ++closePreviewSeqRef.current;
    const closeBusyKey = `prv-close-${pos.id}`;
    setBusySync(closeBusyKey);
    setBanner(null);
    try {
      const prv = await api<ExDivPreview>('/api/exdiv-arb/preview/close', { body: { positionId: pos.id } });
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
      const localNow = Date.now();
      const curState = stateRef.current;
      const latestPos = curState?.positions.find(p => p.id === pos.id) ?? pos;
      setClosePreview({
        ...prv,
        localExpiresAt: localNow + Math.max(0, prv.expiresAt - prv.createdAt),
        positionRevision: latestPos.revision ?? 0,
        settingsRevision: curState?.settings.revision ?? 0,
      });
    } catch (err) {
      if (seq !== closePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成平仓预览失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSubmitClose = async () => {
    if (busyRef.current) return;
    const activePreview = closePreview;
    if (!activePreview) return;
    if (activePreview.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该平仓预览已过期，请重新生成平仓预览' });
      return;
    }
    const seqAtStart = closePreviewSeqRef.current;
    setBusySync('submit-close');
    setBanner(null);
    try {
      if (activePreview.mode === 'live') {
        const targetPos = state?.positions.find(p => p.id === activePreview.positionId);
        const ok = await confirm(
          `即将发送真实资金 reduceOnly IOC 双腿平仓委托（${targetPos?.eventName ?? activePreview.eventId} · ${activePreview.positionId ?? ''}）：${activePreview.leg1.symbol} ${activePreview.leg1.quantity} + ${activePreview.leg2.symbol} ${activePreview.leg2.quantity}。`,
          {
            title: '确认提交实盘双腿平仓',
            confirmLabel: '确认实盘平仓',
            tone: 'danger',
          },
        );
        if (!ok || !isAlive() || seqAtStart !== closePreviewSeqRef.current) return;
        if (activePreview.localExpiresAt <= Date.now()) {
          setBanner({ tone: 'warning', text: '确认期间平仓预览已过期，请重新生成预览' });
          return;
        }
      }
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'close',
        requestId => writeTradeRequest('/api/exdiv-arb/close', { requestId, previewId: activePreview.previewId }),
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
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实平仓受理，请查看最新持仓与任务状态` });
      }
    } catch (err) {
      handleError(err, '提交双腿平仓失败');
    } finally {
      setBusySync(null);
    }
  };

  const onReconcile = async (pos: ExDivPosition) => {
    if (busyRef.current) return;
    setBusySync(`rec-${pos.id}`);
    setBanner(null);
    try {
      const res = await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'reconcile',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/reconcile`, { requestId }),
        { targetKey: pos.id, accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({
        tone: 'info',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实查单结果，请查看最新状态`
          : `已完成 ${pos.eventName} 交易所查单核对，请查看最新状态`,
      });
    } catch (err) {
      handleError(err, '查单核对失败');
    } finally {
      setBusySync(null);
    }
  };

  const onDismiss = async (pos: ExDivPosition) => {
    if (busyRef.current) return;
    setBusySync(`dis-${pos.id}`);
    setBanner(null);
    try {
      const ok = await confirm(
        `请确认你已在交易所核对并处理完毕「${pos.eventName}」的所有残余仓位。解除后将关闭异常状态并释放 L205 合约锁。`,
        {
          title: '人工确认并解除合约锁定',
          confirmLabel: '确认已手工处理',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive()) return;
      const res = await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'dismiss',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/dismiss`, {
          requestId,
          note: '页面人工核对后解除异常锁定',
        }),
        { targetKey: pos.id, accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({
        tone: res.state === 'recovered' ? 'info' : 'success',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实异常解除`
          : `已解除「${pos.eventName}」异常状态并释放 L205 锁定`,
      });
    } catch (err) {
      handleError(err, '解除异常失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSyncRemote = async (pos: ExDivPosition) => {
    if (busyRef.current) return;
    setBusySync(`sync-${pos.id}`);
    try {
      const ok = await confirm(
        `确认按币安当前实仓数量同步本地「${pos.eventName}」持仓并恢复为持仓中？仅在无活动挂单、无反向仓且无未决任务时放行。`,
        {
          title: '按币安实仓同步并恢复持仓',
          confirmLabel: '确认同步恢复',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive()) return;
      setBanner(null);
      const res = await submitDomainTrade<ExDivPosition>(
        'exdiv-arb',
        'sync-remote',
        requestId => writeTradeRequest(`/api/exdiv-arb/positions/${pos.id}/sync-remote`, { requestId }),
        { targetKey: pos.id, accepts: r => Boolean(r?.id) },
      );
      await refresh();
      setBanner({
        tone: res.state === 'recovered' ? 'info' : 'success',
        text: res.state === 'recovered'
          ? `已按原请求号 ${res.requestId} 核实实仓同步恢复`
          : `已按币安实仓同步「${pos.eventName}」数量并恢复为持仓中`,
      });
    } catch (err) {
      void refresh();
      handleError(err, '按币安实仓同步失败');
    } finally {
      setBusySync(null);
    }
  };

  const changeRebalanceConfigDraft = useCallback((updater: (prev: KoruRebalanceConfigDraft) => KoruRebalanceConfigDraft) => {
    rebalanceDraftSeqRef.current += 1;
    setRebalanceConfigDirty(true);
    setRebalanceConfigDraft(prev => (prev ? updater(prev) : prev));
  }, []);

  const reloadLatestRebalanceConfig = useCallback(() => {
    const cfg = stateRef.current?.koruRebalance?.config;
    if (!cfg) return;
    rebalanceDraftSeqRef.current += 1;
    setRebalanceConfigDraft(koruRebalanceConfigToDraft(cfg));
    setRebalanceConfigDirty(false);
  }, []);

  const cancelRebalancePreview = useCallback(() => {
    rebalancePreviewSeqRef.current += 1;
    setRebalancePreview(null);
  }, []);

  const onSaveKoruRebalanceConfig = async () => {
    if (busyRef.current || !state?.koruRebalance || !rebalanceConfigDraft) return;
    const checked = validateKoruRebalanceConfigDraft(rebalanceConfigDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    const expectedRevision = rebalanceConfigDraft.revision;
    const seqAtSave = rebalanceDraftSeqRef.current;
    setBusySync('save-koru-rebalance-cfg');
    try {
      if (checked.payload.enabled && !state.koruRebalance.config.enabled) {
        const ok = await confirm(
          '启用后，美股交易日收盘前窗口内将按双腿币安指数价自动向 Binance 发送真实资金 EWYUSDT 单腿 IOC 调仓委托（跌市减多放行、涨市加多受上限/保证金/贴水/资金费护栏约束）。确认开启？',
          {
            title: '启用 EWY 实盘自动调仓',
            confirmLabel: '确认开启自动调仓',
            tone: 'danger',
          },
        );
        if (!ok || !isAlive()) return;
      }
      setBanner(null);
      const res = await submitDomainTrade<KoruRebalanceConfig>(
        'exdiv-arb',
        'koru-rebalance-config',
        requestId => writeTradeRequest('/api/exdiv-arb/koru-rebalance/config', {
          requestId,
          expectedRevision,
          config: checked.payload,
        }),
        { accepts: r => typeof r?.revision === 'number' },
      );
      if (res.state === 'submitted') {
        const curState = stateRef.current ?? state;
        if (curState.koruRebalance) {
          commit({ ...curState, koruRebalance: { ...curState.koruRebalance, config: res.value } });
        }
        if (rebalanceDraftSeqRef.current === seqAtSave) {
          setRebalanceConfigDraft(koruRebalanceConfigToDraft(res.value));
          setRebalanceConfigDirty(false);
        } else {
          setRebalanceConfigDraft(prev => (prev ? { ...prev, revision: res.value.revision } : koruRebalanceConfigToDraft(res.value)));
        }
        void refresh();
        setBanner({ tone: 'success', text: `已保存 KORU/EWY 自动调仓设置（v${res.value.revision}）` });
      } else if (res.state === 'recovered') {
        if (rebalanceDraftSeqRef.current === seqAtSave) {
          setRebalanceConfigDirty(false);
        }
        void refresh();
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实调仓配置保存` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '保存自动调仓设置失败');
    } finally {
      setBusySync(null);
    }
  };

  const onPreviewRebalance = async () => {
    if (busyRef.current) return;
    const seq = ++rebalancePreviewSeqRef.current;
    setBusySync('preview-rebalance');
    setBanner(null);
    setRebalancePreview(null);
    try {
      const prv = await api<ExDivRebalancePreview>('/api/exdiv-arb/preview/rebalance', { body: {}, timeoutMs: 30_000 });
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      const localNow = Date.now();
      const curState = stateRef.current;
      const targetPos = curState?.positions.find(p => p.id === prv.positionId);
      setRebalancePreview({
        ...prv,
        localExpiresAt: localNow + Math.max(0, prv.expiresAt - prv.createdAt),
        settingsRevision: curState?.settings.revision ?? 0,
        configRevision: curState?.koruRebalance?.config.revision ?? 0,
        positionRevision: targetPos?.revision ?? 0,
      });
    } catch (err) {
      if (seq !== rebalancePreviewSeqRef.current || !isAlive()) return;
      handleError(err, '生成 EWY 单腿调仓预览失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSubmitRebalance = async () => {
    if (busyRef.current) return;
    const activePreview = rebalancePreview;
    if (!activePreview) return;
    if (activePreview.localExpiresAt <= Date.now()) {
      setBanner({ tone: 'warning', text: '该 EWY 调仓预览已过期，请重新生成后再提交' });
      return;
    }
    const seqAtStart = rebalancePreviewSeqRef.current;
    setBusySync('submit-rebalance');
    try {
      const dirLabel = activePreview.side === 'long' ? '买入加多' : '卖出减多';
      const ok = await confirm(
        `即将发送真实资金单腿 IOC 委托：${dirLabel} EWYUSDT ${activePreview.plannedQty} 股（约 $${Math.abs(activePreview.plannedDeltaUsd).toFixed(2)}，预计 ${activePreview.estimatedSlices} 笔${activePreview.reduceOnly ? '，reduceOnly' : ''}）。KORU 空单保持不变。`,
        {
          title: '确认提交 EWY 实盘单腿调仓',
          confirmLabel: '确认实盘调仓',
          tone: 'danger',
        },
      );
      if (!ok || !isAlive() || seqAtStart !== rebalancePreviewSeqRef.current) return;
      if (activePreview.localExpiresAt <= Date.now()) {
        setBanner({ tone: 'warning', text: '确认期间调仓预览已过期，请重新生成' });
        return;
      }
      rebalancePreviewSeqRef.current += 1;
      setBanner(null);
      const res = await submitDomainTrade<{ job: { id: string; status: string; message: string | null } }>(
        'exdiv-arb',
        'rebalance',
        requestId => writeTradeRequest('/api/exdiv-arb/rebalance', {
          requestId,
          previewId: activePreview.previewId,
        }, { timeoutMs: 60_000 }),
        { accepts: r => Boolean(r?.job?.id) },
      );
      setRebalancePreview(null);
      await refresh();
      if (res.state === 'submitted') {
        const j = res.value.job;
        setBanner({
          tone: j.status === 'completed' ? 'success' : j.status === 'attention' ? 'warning' : 'error',
          text: j.message ?? `EWY 调仓任务 ${j.id} 状态：${jobStatusLabel(j.status)}`,
        });
      } else if (res.state === 'recovered') {
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实 EWY 调仓受理，请在持仓与任务页签查看结果` });
      }
    } catch (err) {
      rebalancePreviewSeqRef.current += 1;
      setRebalancePreview(null);
      void refresh();
      handleError(err, '提交 EWY 实盘调仓失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSaveSettings = async () => {
    if (busyRef.current || !state || !settingsDraft) return;
    const checked = validateSettingsDraft(settingsDraft);
    if (!checked.ok) {
      setBanner({ tone: 'warning', text: checked.error });
      return;
    }
    const expectedRevision = settingsDraft.revision;
    const seqAtSave = settingsDraftSeqRef.current;
    setBusySync('save-settings');
    setBanner(null);
    try {
      if (checked.payload.mode === 'live' && state.settings.mode !== 'live') {
        const ok = await confirm(
          '实盘委托仅经 CrossEx 发送。更改设置后自动开仓及收盘配平授权会失效，需重新核对。确认开启？',
          {
            title: '切换到实盘模式',
            confirmLabel: '确认切换实盘',
            tone: 'danger',
          },
        );
        if (!ok || !isAlive()) return;
      }
      const res = await submitDomainTrade<ExDivSettings>(
        'exdiv-arb',
        'settings',
        requestId => writeTradeRequest('/api/exdiv-arb/settings', {
          requestId,
          expectedRevision,
          settings: checked.payload,
        }),
        { accepts: r => typeof r?.revision === 'number' },
      );
      if (res.state === 'submitted') {
        const curState = stateRef.current ?? state;
        commit({ ...curState, settings: res.value });
        if (settingsDraftSeqRef.current === seqAtSave) {
          setSettingsDraft(settingsToDraft(res.value));
          setSettingsDirty(false);
        } else {
          setSettingsDraft(prev => (prev ? { ...prev, revision: res.value.revision } : settingsToDraft(res.value)));
        }
        void refresh();
        setBanner({ tone: 'success', text: `已保存除息套利运行与风控设置（v${res.value.revision}）` });
      } else if (res.state === 'recovered') {
        if (settingsDraftSeqRef.current === seqAtSave) {
          setSettingsDirty(false);
        }
        void refresh();
        setBanner({ tone: 'info', text: `已按原请求号 ${res.requestId} 核实设置保存，已同步最新配置` });
      }
    } catch (err) {
      if (!isPreDispatchAuthRejection(err)) void refresh();
      handleError(err, '保存设置失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSaveDedicatedBinance = async () => {
    if (busyRef.current) return;
    setBusySync('save-bn');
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
      setBusySync(null);
    }
  };

  const onResetDedicatedBinance = async () => {
    if (busyRef.current) return;
    setBusySync('reset-bn');
    setBanner(null);
    try {
      const ok = await confirm('确认移除已保存的独立 Binance 子账号凭据文件？移除后若仍选择独立子账号来源将无法实盘下单。', {
        title: '移除独立 Binance 凭据',
        confirmLabel: '确认移除',
        tone: 'danger',
      });
      if (!ok || !isAlive()) return;
      await api('/api/exdiv-arb/accounts/binance/reset', { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除独立 Binance 子账号凭据' });
    } catch (err) {
      handleError(err, '移除独立 Binance 凭据失败');
    } finally {
      setBusySync(null);
    }
  };

  const onSaveHl = async () => {
    if (busyRef.current) return;
    setBusySync('save-hl');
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
      setBusySync(null);
    }
  };

  const onResetHl = async () => {
    if (busyRef.current) return;
    setBusySync('reset-hl');
    setBanner(null);
    try {
      const ok = await confirm('确认移除 Hyperliquid xyz: API 钱包凭据？移除后路径 C 实盘下单与查单将不可用。', {
        title: '移除 Hyperliquid xyz 凭据',
        confirmLabel: '确认移除',
        tone: 'danger',
      });
      if (!ok || !isAlive()) return;
      await api('/api/exdiv-arb/accounts/hl/reset', { body: {} });
      await refresh();
      setBanner({ tone: 'info', text: '已移除 Hyperliquid xyz: API 钱包凭据' });
    } catch (err) {
      handleError(err, '移除 Hyperliquid xyz 凭据失败');
    } finally {
      setBusySync(null);
    }
  };

  return {
    state,
    status,
    error,
    refresh,
    pollBlocked,
    banner,
    busyKey,
    busy: busyKey !== null,
    candidates, route, balance, choose, onCrossPreview,
    // Tab 1 & Koru Rebalance
    filteredEvents,
    pathFilter,
    setPathFilter: (pathFilter: 'ALL' | ExDivPath) => changeFilters({ pathFilter }),
    onlyUpcoming,
    setOnlyUpcoming: (onlyUpcoming: boolean) => changeFilters({ onlyUpcoming }),
    sortMode,
    setSortMode: (sortMode: ExDivSortMode) => changeFilters({ sortMode }),
    showEventForm,
    setShowEventForm,
    onToggleEventForm,
    eventDraft,
    setEventDraft,
    onSaveEvent,
    onEditEvent,
    onDeleteEvent,
    showRebalanceConfig,
    setShowRebalanceConfig,
    rebalanceConfigDraft,
    rebalanceConfigDirty,
    changeRebalanceConfigDraft,
    reloadLatestRebalanceConfig,
    onSaveKoruRebalanceConfig,
    rebalancePreview,
    onPreviewRebalance,
    onSubmitRebalance,
    cancelRebalancePreview,
    // Tab 2
    selectedEventId,
    setSelectedEventId,
    selectedRow,
    openNotional,
    setOpenNotional,
    openMode,
    setOpenMode,
    openBlocked,
    openPreview,
    setOpenPreview,
    confirmUnverified,
    setConfirmUnverified,
    onPreviewOpen,
    onSubmitOpen,
    ruleDraft,
    updateRuleDraft,
    ruleDirty,
    ruleTermsChanged,
    onSaveAutoRule,
    onDeleteAutoRule,
    // Tab 3
    closePreview,
    setClosePreview,
    onPreviewClose,
    onSubmitClose,
    onReconcile,
    onSyncRemote,
    onDismiss,
    // Tab 4
    settingsDraft,
    updateSettingsDraft,
    reloadLatestSettings,
    settingsDirty,
    bnApiKey,
    setBnApiKey,
    bnApiSecret,
    setBnApiSecret,
    bnAccountMode,
    setBnAccountMode,
    hlAddress,
    setHlAddress,
    hlMaster,
    setHlMaster,
    hlPrivateKey,
    setHlPrivateKey,
    onSaveSettings,
    onSaveDedicatedBinance,
    onResetDedicatedBinance,
    onSaveHl,
    onResetHl,
    // Refresh
    onRefreshQuotes,
  };
}
