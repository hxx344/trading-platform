// 预测型 Entropy ALO 挂单页签（#/varlighter/maker & #/varlighter?tab=maker，docs/dexspread.md 第 66 节，M1）：
// - 观察模式高保真模拟盘（严格 Strict / 550ms 挂单延迟 / 500ms 撤单在途打穿 / Lighter 250+320ms L2 VWAP 对冲）；
// - 实盘模式开关锁定禁用至 M2 接入；停机操作强校验 sessionId + mode（L202）；
// - 实时展示挂单漏斗、撤单逃逸率、+1s/+3s/+10s 毒流 Markout、返佣前后盈亏拆账与分标的预测参数编辑器。
import { useEffect, useId, useRef, useState } from 'react';
import { useListFilters } from '../shared/use-list-filters.ts';
import { LoaderCircle, PauseOctagon, RotateCcw, Save, SlidersHorizontal, Trash2 } from 'lucide-react';
import { dexCommand } from './dex-trade-requests.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { readFailure } from '../live-resource.ts';
import type { MakerView, MakerTelemetryView } from '../../../src/varlighter/views.ts';
import { Badge, Metric, stampMsText, useGuardedWrite } from './parts.tsx';
import { bps, price, signedUsd, tone, usd } from './varlighter-form.ts';
import {
  DEFAULT_MAKER_TELEMETRY_HOURS,
  MAKER_ADAPTIVE_MANAGED_SET,
  MAKER_LIMIT_RANGES,
  MAKER_ORDER_STATUS_LABELS,
  MAKER_PAIR_RANGES,
  MAKER_PAPER_RANGES,
  MAKER_PATH,
  MAKER_SLOW_VENUES,
  MAKER_SLOW_VENUE_NAMES,
  MAKER_TELEMETRY_RANGES,
  buildMakerConfigPayload,
  formatFunnelSummary,
  formatHedgeSlipSummary,
  formatMarkoutRow,
  formatPct,
  formatSignedBps,
  makerConfigToForm,
  makerTelemetryRangeLabel,
  makerTelemetryUrl,
  makerTradeReasonLabel,
  mergeMakerServerIntoDraft,
  parseMakerConfigForm,
  parseMakerPairKey,
  parseMakerTelemetryView,
  parseMakerView,
  sameMakerConfigForm,
  type CanonicalMakerSlowVenue,
  type MakerCandidateM2Ext,
  type MakerConfigForm,
  type MakerDraftState,
  type MakerLimitNumericKey,
  type MakerPairNumericKey,
  type MakerPaperNumericKey,
  type MakerSettlementShieldPolicy,
  type MakerViewM2Ext,
} from './varlighter-maker-form.ts';

const MAKER_REFRESH_MS = 2_000;
const MAKER_TELEMETRY_REFRESH_MS = 10_000;
const READ_TIMEOUT_MS = 15_000;

export function VarLighterMaker({
  onStateChanged,
  onExpired,
}: {
  onStateChanged: () => Promise<void>;
  onExpired: () => void;
}) {
  const live = useLiveResource<MakerView>(MAKER_PATH, {
    intervalMs: MAKER_REFRESH_MS,
    timeoutMs: READ_TIMEOUT_MS,
    parse: parseMakerView,
    onExpired,
  });
  const data = live.data;
  const failure = readFailure(live);
  const saveWrite = useGuardedWrite();
  const opWrite = useGuardedWrite();

  const [draft, setDraft] = useState<MakerDraftState | null>(null);
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [{ query, venueFilter }, change] = useListFilters('dex.maker', { query: '', venueFilter: ['', ...MAKER_SLOW_VENUES] });
  const [{ telemetryHours, telemetryPair }, changeTelemetry] = useListFilters('dex.makerTelemetry', {
    telemetryHours: [DEFAULT_MAKER_TELEMETRY_HOURS, ...MAKER_TELEMETRY_RANGES.map(item => item.hours)],
    telemetryPair: value => parseMakerPairKey(value) ? value : '',
  });
  const pairSearchId = useId();
  const venueFilterId = useId();
  const telemetryPairId = useId();
  const telemetryPath = makerTelemetryUrl(telemetryHours, telemetryPair || null);
  const telemetry = useLiveResource<MakerTelemetryView>(telemetryPath, {
    intervalMs: MAKER_TELEMETRY_REFRESH_MS,
    timeoutMs: READ_TIMEOUT_MS,
    parse: parseMakerTelemetryView,
    onExpired,
  });

  const sessionRef = useRef({ sessionId: data?.sessionId ?? '', mode: data?.mode ?? 'observe' as const, on: data?.config.on ?? false });
  sessionRef.current = {
    sessionId: data?.sessionId ?? '',
    mode: data?.mode ?? 'observe',
    on: data?.config.on ?? false,
  };

  useEffect(() => {
    if (!data) return;
    setDraft(prev => mergeMakerServerIntoDraft(prev, data.config, data.candidates));
    setSelectedKey(prev => {
      if (prev && (prev in data.config.pairs || data.candidates.some(c => c.pairKey === prev))) return prev;
      return data.candidates.find(c => c.config.enabled)?.pairKey ?? data.candidates[0]?.pairKey ?? '';
    });
  }, [data]);

  const m2Data = (data ?? null) as (MakerView & MakerViewM2Ext) | null;
  const liveAvailable = Boolean(m2Data?.liveStatus?.available || data?.mode === 'live');
  const form: MakerConfigForm | null = draft?.form ?? (data ? makerConfigToForm(data.config, data.candidates) : null);
  const parsed = form ? parseMakerConfigForm(form, { allowLive: liveAvailable }) : null;
  const dirty = draft ? !sameMakerConfigForm(draft.form, draft.base) : false;

  if (!data || !form) {
    return live.status === 'error' || live.status === 'offline'
      ? <StatePanel kind="error" title="读取预测挂单失败" detail={live.error?.message ?? '网络离线'} />
      : <StatePanel kind="loading" title="加载预测型 Entropy ALO 挂单…" />;
  }

  const updateForm = (updater: (prev: MakerConfigForm) => MakerConfigForm) => {
    setDraft(prev => {
      const current = prev ?? {
        serverText: JSON.stringify(data.config),
        base: makerConfigToForm(data.config, data.candidates),
        form: makerConfigToForm(data.config, data.candidates),
        diverged: false,
      };
      return { ...current, form: updater(current.form) };
    });
  };

  const resetDraftToServer = () => {
    const clean = makerConfigToForm(data.config, data.candidates);
    setDraft({ serverText: JSON.stringify(data.config), base: clean, form: clean, diverged: false });
  };

  const saveConfig = async (override?: MakerConfigForm, label = '已保存预测挂单配置') => {
    const targetForm = override ?? form;
    const checked = parseMakerConfigForm(targetForm, { allowLive: liveAvailable });
    if (!checked.ok) return;
    const snap = { ...sessionRef.current };
    const built = buildMakerConfigPayload(checked.value, snap);
    if (!built.ok) {
      void saveWrite.dialog.alert(built.error, { title: '无法关闭运行中策略', tone: 'warning' });
      return;
    }
    await saveWrite.confirmAndRun({
      key: 'maker-save',
      ...(built.stopping ? {
        confirm: {
          title: '关闭策略总开关并保存配置',
          message: `将核对当前会话 ${snap.sessionId}（${snap.mode}）并保存配置同时关闭预测挂单总开关，撤回全部活动挂单；在途撤单若被穿透仍按真实成交结清。确认保存并停机？`,
          confirmLabel: '确认保存并停机',
          tone: 'danger' as const,
        },
        afterConfirm: () => {
          if (sessionRef.current.on && sessionRef.current.sessionId === snap.sessionId && sessionRef.current.mode === snap.mode) {
            return true;
          }
          void saveWrite.dialog.alert('当前运行会话或模式在确认期间已变更，请核对新状态后再试。', { title: '会话已变更', tone: 'warning' });
          return false;
        },
      } : {}),
      send: async () => {
        const res = await dexCommand('maker-config', built.payload);
        setDraft({ serverText: JSON.stringify(checked.value), base: targetForm, form: targetForm, diverged: false });
        await Promise.all([live.refresh().catch(() => {}), telemetry.refresh().catch(() => {}), onStateChanged().catch(() => {})]);
        return res;
      },
      done: () => (built.stopping ? '已验证会话停机并保存预测挂单配置' : label),
    });
  };

  const handleStopSession = () => {
    const snap = {
      sessionId: data.sessionId,
      mode: data.mode,
      on: data.config.on,
    };
    return saveWrite.confirmAndRun({
      key: 'maker-stop',
      canRun: () => snap.on && Boolean(snap.sessionId),
      confirm: {
        title: '停机并撤回全部观察盘挂单',
        message: `将核对当前会话 ${snap.sessionId}（${snap.mode}）并立即关闭预测挂单总开关，撤回全部活动挂单；在途撤单若被穿透仍按真实成交结清。确认停机？`,
        confirmLabel: '确认停机撤单',
        tone: 'danger',
      },
      afterConfirm: () => {
        if (sessionRef.current.on && sessionRef.current.sessionId === snap.sessionId && sessionRef.current.mode === snap.mode) {
          return true;
        }
        void saveWrite.dialog.alert('当前运行会话或模式在确认期间已变更，请核对新状态后再试。', { title: '会话已变更', tone: 'warning' });
        return false;
      },
      send: async () => {
        const res = await dexCommand('maker-stop', { sessionId: snap.sessionId, mode: snap.mode });
        await Promise.all([live.refresh().catch(() => {}), telemetry.refresh().catch(() => {}), onStateChanged().catch(() => {})]);
        return res;
      },
      done: () => '已验证会话停机并撤回活跃挂单',
    });
  };

  const handleResetPaper = () => opWrite.confirmAndRun({
    key: 'maker-reset',
    confirm: {
      title: '清空观察模式模拟盘统计',
      message: '将清空观察盘历史订单遥测、模拟平仓流水与活跃模拟持仓，并保留当前参数配置。确认清空？',
      confirmLabel: '确认清空',
      tone: 'danger',
    },
    send: async () => {
      const res = await dexCommand('maker-reset-paper', {});
      await Promise.all([live.refresh().catch(() => {}), telemetry.refresh().catch(() => {}), onStateChanged().catch(() => {})]);
      return res;
    },
    done: () => '观察模式模拟盘统计已重置',
  });

  const handleCloseLivePosition = (pairKey: string) => opWrite.confirmAndRun({
    key: `maker-close:${pairKey}`,
    confirm: {
      title: '实盘双腿只减仓急平',
      message: `将先撤清 ${pairKey} 在途慢腿挂单，再向双腿按保护限价发送 reduceOnly IOC 平仓单。确认执行？`,
      confirmLabel: '确认实盘平仓',
      tone: 'danger',
    },
    send: async () => {
      const res = await dexCommand('maker-close', { pairKey, reason: 'manual' }, 40_000);
      await Promise.all([live.refresh().catch(() => {}), telemetry.refresh().catch(() => {}), onStateChanged().catch(() => {})]);
      return res;
    },
    done: () => `已提交 ${pairKey} 实盘双腿平仓`,
  });

  const handleClearLiveAttention = (pairKey: string) => opWrite.confirmAndRun({
    key: `maker-clear-attention:${pairKey}`,
    confirm: {
      title: '确认已在交易所核对并解除实盘锁定',
      message: `请确认已在 Hyperliquid 与 Lighter 核对并人工处理 ${pairKey} 的残余敞口或 ADL 待核记录。解除后该配对将恢复正常状态。`,
      confirmLabel: '已核对，解除锁定',
      tone: 'danger',
    },
    send: async () => {
      const res = await dexCommand('maker-clear-attention', { pairKey });
      await Promise.all([live.refresh().catch(() => {}), telemetry.refresh().catch(() => {}), onStateChanged().catch(() => {})]);
      return res;
    },
    done: () => `已解除 ${pairKey} 实盘人工确认锁定`,
  });

  const recordArchiveHandoff = (pairKey: string) => opWrite.confirmAndRun({
    key: `maker-handoff:${pairKey}`,
    confirm: {
      title: '登记人工接管并保留隔离',
      message: `请在原账户逐户核对 ${pairKey} 的原单、成交和分片实仓。登记后该配对继续锁定，不会发单、撤单或改账。`,
      confirmLabel: '登记接管',
      tone: 'danger',
    },
    send: async () => {
      const result = await dexCommand('maker-clear-attention', { handoffPairKey: pairKey, confirm: true });
      await live.refresh();
      return result;
    },
    done: () => `已记录 ${pairKey} 人工接管，保留隔离`,
  });

  const filteredCandidates = data.candidates.filter(c => {
    if (venueFilter) {
      const ext = c as MakerView['candidates'][number] & MakerCandidateM2Ext;
      const slowV = ext.slowVenue ?? parseMakerPairKey(c.pairKey)?.slowVenue ?? 'entropy';
      if (slowV !== venueFilter) return false;
    }
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return c.pairKey.toLowerCase().includes(q)
      || c.symbol.toLowerCase().includes(q)
      || (c.binanceSymbol?.toLowerCase().includes(q) ?? false);
  });

  const selectedCandidate = data.candidates.find(c => c.pairKey === selectedKey) ?? null;
  const selectedPairForm = selectedKey ? form.pairs[selectedKey] ?? null : null;
  const telemetryData = telemetry.data && telemetry.data.hours === telemetryHours && (telemetry.data.symbol ?? '') === telemetryPair
    ? telemetry.data
    : null;
  const pairOptionsBase = [
    ...new Set([
      ...(telemetryData?.availablePairs ?? []),
      ...data.candidates.map(c => c.pairKey),
    ]),
  ];
  const telemetryPairOptions = telemetryPair && !pairOptionsBase.includes(telemetryPair)
    ? [telemetryPair, ...pairOptionsBase]
    : pairOptionsBase;
  // 主视图的全量记录没有按遥测配对或窗口过滤，不能作为筛选结果兜底。
  const telemetryFailure = readFailure(telemetry) ?? (telemetry.data && !telemetryData ? '返回的配对或时间窗与当前选择不符' : null);
  const telemetryStatus = telemetryFailure
    ? (telemetryData ? '遥测刷新失败，仍显示上次结果' : '当前筛选的遥测读取失败')
    : '正在读取当前筛选的遥测…';
  const activeFunnel = telemetryData?.funnel;
  const activeMarkout = telemetryData?.markoutSummary;
  const activeSlip = telemetryData?.hedgeSlipDist;
  const ordersShown = telemetryData?.orders ?? [];
  const tradesShown = telemetryData?.trades ?? [];
  const enabledCount = Object.values(data.config.pairs).filter(p => p.enabled).length;
  const liveStatus = m2Data?.liveStatus;
  const shieldStatus = m2Data?.shieldStatus;
  const selectedCandExt = (selectedCandidate ?? null) as (MakerView['candidates'][number] & MakerCandidateM2Ext) | null;

  return <>
    {failure ? <Callout tone="warning" role="status">刷新预测挂单视图失败：{failure}</Callout> : null}

    {data.mode === 'live' ? (
      <Callout tone="warning" role="status">
        <strong>路线 B · M2 实盘 ALO Post-Only + Lighter 快腿 IOC 对冲模式</strong>：慢腿覆盖 {liveStatus?.slowVenuesReady.map(v => MAKER_SLOW_VENUE_NAMES[v]).join(' / ') || 'Entropy (io) / XYZ / HL 主盘'}，私有流已连接 {liveStatus?.privateStreamsConnected ?? 0} 条 · 整点护盾（{data.config.limits.fundingShieldPolicy}，阈值 {data.config.limits.fundingShieldThresholdBps} bps/h）{shieldStatus?.inShieldWindow ? '【当前处于 :58:30–:01:30 防毒窗口】' : shieldStatus?.inPostUnwindFreezeWindow ? '【当前处于 [00m..04m] 顺资费禁 Taker 平仓窗口】' : '待命'}。
      </Callout>
    ) : (
      <Callout tone="info" role="status">
        <strong>路线 B · M1 观察模式模拟盘</strong>：使用零私钥高保真模拟盘（默认 Strict 严格口径 · {data.config.paper.simPlaceLatencyMs}ms 挂单延迟 · {data.config.paper.simCancelLatencyMs}ms 撤单在途打穿 · {data.config.paper.simFillNotifyMs}+{data.config.paper.simHedgeLatencyMs}ms Lighter L2 VWAP 对冲）。{liveAvailable ? 'M2 实盘通道已就绪，可在下方切换至实盘模式。' : '实盘模式将在 M2 开放。'}
      </Callout>
    )}

    {liveStatus && (liveStatus.pendingReconcilePairs.length > 0 || liveStatus.attentionPairs.length > 0 || liveStatus.adlIncidents.some(a => a.status !== 'done')) ? (
      <Callout tone="error" role="alert">
        <strong>M2 实盘待核或人工确认提醒</strong>：
        {liveStatus.pendingReconcilePairs.length > 0 ? `原号待核挂起（阻塞同对新单）：${liveStatus.pendingReconcilePairs.join('、')}；` : ''}
        {liveStatus.attentionPairs.length > 0 ? `残腿/对冲待人工确认：${liveStatus.attentionPairs.join('、')}；` : ''}
        {liveStatus.adlIncidents.filter(a => a.status !== 'done').map(a => `ADL 同步减仓 ${a.pairKey}（${a.status}，已减 ${a.reducedQty}/${a.adlQty}）`).join('；')}
        {liveStatus.archiveHandoffs?.map(({ pairKey, reason, at }) => (
          <div key={pairKey}>
            {pairKey} · {reason}
            {at !== null ? <strong> 已登记人工接管，继续隔离</strong>
              : <button type="button" className="button secondary" disabled={opWrite.busy !== null}
                onClick={() => void recordArchiveHandoff(pairKey)}>登记人工接管</button>}
          </div>
        ))}
        {[...new Set([
          ...liveStatus.attentionPairs,
          ...liveStatus.adlIncidents.filter(a => a.status === 'manual_review').map(a => a.pairKey),
        ])].length > 0 ? (
          <div className="vl-actions">
            {[...new Set([
              ...liveStatus.attentionPairs,
              ...liveStatus.adlIncidents.filter(a => a.status === 'manual_review').map(a => a.pairKey),
            ])].filter(pk => !liveStatus.archiveHandoffs?.some(row => row.pairKey === pk)).map(pk => (
              <button
                key={pk}
                type="button"
                className="button secondary"
                disabled={opWrite.busy !== null}
                onClick={() => void handleClearLiveAttention(pk)}
              >
                核对后解除 {pk} 锁定
              </button>
            ))}
          </div>
        ) : null}
      </Callout>
    ) : null}

    {data.dbPaused ? (
      <Callout tone="error" role="alert">
        <strong>SQLite 写库失败已暂停新挂单并撤单</strong>：{data.dbError ?? '未知错误'}（恢复写库后自动解除）。
      </Callout>
    ) : null}

    {data.halt ? (
      <Callout tone="error" role="alert">
        <strong>策略已触及风控停止</strong>：{data.halt}
      </Callout>
    ) : null}

    {data.leadFeed.catalogError || data.leadFeed.lastError ? (
      <Callout tone="warning">
        Binance 领先流异常：{[data.leadFeed.catalogError, data.leadFeed.lastError].filter(Boolean).join('；')}
      </Callout>
    ) : null}

    {draft?.diverged ? (
      <Callout tone="warning" role="status">
        服务端配置刚发生更新，为保护本地草稿暂未覆盖。
        <button type="button" className="button ghost" onClick={resetDraftToServer}>加载最新配置</button>
      </Callout>
    ) : null}

    <section className="vl-metrics" aria-label="预测挂单核心指标">
      <Metric
        label="运行模式与会话"
        value={data.halt ? '风控停机' : data.mode === 'live' ? (data.config.on ? 'M2 实盘运行中' : 'M2 实盘已关闭') : (data.config.on ? '观察盘运行中' : '观察盘已关闭')}
        tone={data.halt ? 'down' : data.config.on ? 'up' : ''}
        foot={`会话 ${data.sessionId} · 持仓 ${data.positions.length}/${data.config.limits.maxOpen} · 挂单 ${data.activeOrders.length} · 启用配对 ${enabledCount}`}
      />
      <Metric
        label="累计净盈亏（返佣后 / 前）"
        value={signedUsd(data.totals.netUsd, 3)}
        tone={tone(data.totals.netUsd)}
        foot={`返前 ${signedUsd(data.totals.netBeforeRebateUsd, 3)} · T3 返佣 +${usd(data.totals.rebateUsd, 3)} · 今日 ${signedUsd(data.todayNetUsd, 3)}`}
      />
      <Metric
        label="观察盘成交与胜率"
        value={`${data.totals.trades} 笔 · ${formatPct(data.totals.winRate, 0)}`}
        foot={`毛利 ${signedUsd(data.totals.grossUsd, 3)} · 净费 ${usd(data.totals.feesUsd, 3)}（毛费 ${usd(data.totals.grossFeesUsd, 3)}）`}
      />
      <Metric
        label="ALO 挂单漏斗与撤单逃逸率"
        value={activeFunnel ? formatPct(activeFunnel.cancelEscapeRate) : '—'}
        foot={activeFunnel && !telemetryFailure ? formatFunnelSummary(activeFunnel) : telemetryStatus}
      />
      <Metric
        label="毒流 Markout (+1s / +3s / +10s)"
        value={activeMarkout ? formatSignedBps(activeMarkout.avg3sBps) : '—'}
        tone={activeMarkout && activeMarkout.avg3sBps !== null ? tone(activeMarkout.avg3sBps) : ''}
        foot={activeMarkout && !telemetryFailure ? `Binance：${formatMarkoutRow(activeMarkout)}` : telemetryStatus}
      />
      <Metric
        label="Lighter 对冲滑点（250+320ms）"
        value={activeSlip && activeSlip.n > 0 ? formatSignedBps(activeSlip.p50Bps) : '—'}
        foot={activeSlip && !telemetryFailure ? `${formatHedgeSlipSummary(activeSlip)} · HL 滞后 ${data.entropyMedianLagMs !== null ? `${Math.round(data.entropyMedianLagMs)} ms` : '—'}` : telemetryStatus}
      />
    </section>

    <section className="panel" aria-label="预测挂单全局控制与模拟盘参数">
      <div className="panel-heading">
        <div>
          <h2><SlidersHorizontal size={16} aria-hidden="true" /> 全局策略、模式门禁与高保真模拟盘参数</h2>
          <p className="vl-note">
            {data.feeModel.label} · 毛挂 {data.feeModel.grossFeeBps.toFixed(3)} bps / 净 {data.feeModel.netFeeBps.toFixed(3)} bps · 数据保留 {data.retentionDays.orders} 天订单 / {data.retentionDays.trades} 天流水
          </p>
        </div>
        <div className="vl-actions">
          <div className="vl-maker-mode-switch" role="group" aria-label="运行模式切换">
            <button
              type="button"
              className={form.mode === 'observe' ? 'button primary' : 'button secondary'}
              aria-pressed={form.mode === 'observe'}
              onClick={() => updateForm(f => ({ ...f, mode: 'observe' }))}
            >
              观察模式模拟盘
            </button>
            <button
              type="button"
              className={form.mode === 'live' ? 'button primary' : 'button secondary'}
              aria-pressed={form.mode === 'live'}
              disabled={!liveAvailable}
              onClick={() => {
                if (liveAvailable) updateForm(f => ({ ...f, mode: 'live' }));
              }}
              title={liveAvailable ? '切换至 M2 实盘 ALO 挂单 + Lighter 快腿 IOC 对冲模式' : '需先配置实盘私钥与真实下单通道后方可在 M2 开启'}
            >
              实盘模式（M2 开放）
            </button>
          </div>
          <label className="vl-check vl-scalp-toggle">
            <input
              type="checkbox"
              checked={form.on}
              onChange={e => updateForm(f => ({ ...f, on: e.target.checked }))}
            />
            启用策略总开关
          </label>
          <button
            type="button"
            className="button primary"
            disabled={!dirty || !parsed?.ok || saveWrite.busy !== null}
            title={saveWrite.busy !== null ? '配置提交中，请稍候' : parsed && !parsed.ok ? parsed.error : !dirty ? '当前配置尚无未保存的修改' : undefined}
            onClick={() => void saveConfig()}
          >
            {saveWrite.busy === 'maker-save' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
            保存全部配置
          </button>
          <button
            type="button"
            className="button danger"
            disabled={!data.config.on || saveWrite.busy !== null}
            onClick={() => void handleStopSession()}
            title={saveWrite.busy !== null ? '配置或停机请求处理中，请稍候' : !data.config.on ? '策略总开关当前已关闭，无需停机撤单' : '校验当前 sessionId 与 mode 后停机撤单（L202）'}
          >
            <PauseOctagon size={14} aria-hidden="true" />
            立即停机撤单
          </button>
          <button
            type="button"
            className="button ghost"
            disabled={opWrite.busy !== null}
            onClick={() => void handleResetPaper()}
          >
            <Trash2 size={14} aria-hidden="true" />
            清空观察盘
          </button>
          {dirty ? (
            <button type="button" className="button ghost" onClick={resetDraftToServer}>
              <RotateCcw size={14} aria-hidden="true" />
              放弃修改
            </button>
          ) : null}
        </div>
      </div>

      {saveWrite.message ? <p className={`vl-note ${saveWrite.message.tone === 'error' ? 'err' : saveWrite.message.tone === 'warning' ? 'warn' : 'ok'}`} role="status">{saveWrite.message.text}</p> : null}
      {opWrite.message ? <p className={`vl-note ${opWrite.message.tone === 'error' ? 'err' : opWrite.message.tone === 'warning' ? 'warn' : 'ok'}`} role="status">{opWrite.message.text}</p> : null}
      {parsed && !parsed.ok ? <p className="vl-note err" role="alert">{parsed.error}</p> : null}

      <div className="vl-maker-param-grid">
        <label className="vl-field">
          <span>模拟盘严格度</span>
          <select
            value={form.paper.strictness}
            onChange={e => updateForm(f => ({ ...f, paper: { ...f.paper, strictness: e.target.value as 'strict' | 'optimistic' } }))}
          >
            <option value="strict">strict（按 Entropy 真实逐笔成交量扣减队列并支持部分成交，默认）</option>
            <option value="optimistic">optimistic（盘口触价即全成，对照上界）</option>
          </select>
        </label>
        {(Object.entries(MAKER_PAPER_RANGES) as [MakerPaperNumericKey, readonly [number, number, boolean, string]][]).map(([k, [min, max, _int, label]]) => (
          <label key={k} className="vl-field">
            <span>{label}</span>
            <input
              type="text"
              inputMode="decimal"
              value={form.paper[k]}
              onChange={e => updateForm(f => ({ ...f, paper: { ...f.paper, [k]: e.target.value } }))}
              aria-label={label}
              title={`范围 ${min} ~ ${max}`}
            />
          </label>
        ))}
        {(Object.entries(MAKER_LIMIT_RANGES) as [MakerLimitNumericKey, readonly [number, number, boolean, string]][]).map(([k, [min, max, _int, label]]) => (
          <label key={k} className="vl-field">
            <span>{label}</span>
            <input
              type="text"
              inputMode="decimal"
              value={form.limits[k]}
              onChange={e => updateForm(f => ({ ...f, limits: { ...f.limits, [k]: e.target.value } }))}
              aria-label={label}
              title={`范围 ${min} ~ ${max}`}
            />
          </label>
        ))}
        <label className="vl-field">
          <span>整点防毒护盾 (:58:30–:01:30)</span>
          <select
            value={form.limits.fundingShieldPolicy}
            aria-label="整点防毒护盾策略"
            onChange={e => updateForm(f => ({ ...f, limits: { ...f.limits, fundingShieldPolicy: e.target.value as MakerSettlementShieldPolicy } }))}
          >
            <option value="pull">pull（暴露于抢息毒流侧立即闪撤 Quote-Pull，默认）</option>
            <option value="widen">widen（暴露侧动态拉宽 safetySkewBps 安全偏移）</option>
            <option value="off">off（关闭整点资金费时钟防毒护盾）</option>
          </select>
        </label>
        <label className="vl-check vl-maker-check-field">
          <input
            type="checkbox"
            checked={form.limits.requireGrowthMode}
            onChange={e => updateForm(f => ({ ...f, limits: { ...f.limits, requireGrowthMode: e.target.checked } }))}
          />
          仅做 Growth Mode 已开启合约（防返佣失效）
        </label>
      </div>
    </section>

    <section className="panel" aria-label="配对候选信号与预测参数编辑器">
      <div className="panel-heading">
        <div>
          <h2>配对候选列表、真假基差拆解与分标的报价参数</h2>
          <p className="vl-note">Lighter 主网/RH + Hyperliquid（Entropy io / XYZ / HL 主盘）L2 盘口与 Binance 领先微价格实时评估</p>
        </div>
        <div className="vl-toolbar">
          <label htmlFor={venueFilterId} className="visually-hidden">按慢腿场所筛选</label>
          <select
            id={venueFilterId}
            className="vl-scalp-profit-select"
            value={venueFilter}
            onChange={e => change({ venueFilter: e.target.value as '' | CanonicalMakerSlowVenue })}
            aria-label="按慢腿场所筛选"
          >
            <option value="">全部慢腿场所</option>
            {MAKER_SLOW_VENUES.map(v => (
              <option key={v} value={v}>{MAKER_SLOW_VENUE_NAMES[v]}</option>
            ))}
          </select>
          <label htmlFor={pairSearchId} className="visually-hidden">过滤配对候选</label>
          <input
            id={pairSearchId}
            type="search"
            className="vl-search"
            value={query}
            onChange={e => change({ query: e.target.value })}
            placeholder="过滤配对 / 代码 / Binance"
            aria-label="过滤配对候选"
          />
          {Object.values(form.pairs).some(p => p.enabled && !p.adaptive) ? (
            <button
              type="button"
              className="button secondary"
              disabled={!parsed?.ok || saveWrite.busy !== null}
              onClick={() => {
                const nextPairs = Object.fromEntries(
                  Object.entries(form.pairs).map(([k, p]) => [k, p.enabled ? { ...p, adaptive: true } : p]),
                );
                void saveConfig({ ...form, pairs: nextPairs }, '已为全部已启用配对开启自适应参数');
              }}
            >
              已启用配对全开自适应
            </button>
          ) : null}
        </div>
      </div>

      <div className="vl-scalp-split">
        <div className="vl-table">
          <table>
            <thead>
              <tr>
                <th>配对（Binance 参考）</th>
                <th>Growth / 净费率</th>
                <th className="num">基差 E-B / L-B · E-L</th>
                <th className="num">预测公允 · 买/卖报</th>
                <th className="num">边际 bps</th>
                <th>状态 / 阻塞</th>
              </tr>
            </thead>
            <tbody>
              {filteredCandidates.length ? filteredCandidates.map(cand => {
                const candExt = cand as MakerView['candidates'][number] & MakerCandidateM2Ext;
                const slowV = candExt.slowVenue ?? parseMakerPairKey(cand.pairKey)?.slowVenue ?? 'entropy';
                const pairCfg = form.pairs[cand.pairKey];
                const isSelected = cand.pairKey === selectedKey;
                const enabled = pairCfg?.enabled ?? cand.config.enabled;
                const adaptiveOn = pairCfg?.adaptive ?? cand.config.adaptive;
                const bboClipOn = pairCfg?.bboClip ?? Boolean(cand.config.bboClip);
                return (
                  <tr
                    key={cand.pairKey}
                    className={isSelected ? 'vl-scalp-row-selected vl-maker-row-click' : 'vl-maker-row-click'}
                    onClick={event => {
                      if (!(event.target as HTMLElement).closest('button, a, input, select')) setSelectedKey(cand.pairKey);
                    }}
                  >
                    <td>
                      <div className="vl-maker-stack">
                        <button
                          type="button"
                          className="vl-bench-select-btn"
                          aria-pressed={isSelected}
                          aria-label={`选择配对 ${cand.pairKey}`}
                          onClick={() => setSelectedKey(cand.pairKey)}
                        >
                          {cand.pairKey}
                        </button>
                        <small className="vl-dim">{MAKER_SLOW_VENUE_NAMES[slowV]} · {cand.binanceSymbol ?? '无 Binance 映射'}</small>
                      </div>
                    </td>
                    <td>
                      <div className="vl-maker-stack">
                        <Badge tone={cand.growthMode === 'enabled' ? 'ok' : cand.growthMode === 'disabled' ? 'bad' : ''}>
                          {cand.growthMode ?? '未知'}
                        </Badge>
                        <small>{cand.makerNetFeeBps !== null ? `Maker ${cand.makerNetFeeBps.toFixed(2)} bps` : '—'}</small>
                      </div>
                    </td>
                    <td className="num">
                      <div className="vl-maker-stack">
                        <span>{cand.basisEbBps.toFixed(2)} / {cand.basisLbBps.toFixed(2)} bps</span>
                        <small className="vl-dim">
                          E-L {formatSignedBps(cand.basisElBps, 2)} · OFI {cand.ofi !== null ? cand.ofi.toFixed(2) : '—'}
                        </small>
                      </div>
                    </td>
                    <td className="num">
                      <div className="vl-maker-stack">
                        <span>{cand.predFairE !== null ? price(cand.predFairE) : '—'}</span>
                        <small className="vl-dim">B {cand.quoteBuyPx !== null ? price(cand.quoteBuyPx) : '—'} · S {cand.quoteSellPx !== null ? price(cand.quoteSellPx) : '—'}</small>
                      </div>
                    </td>
                    <td className="num">
                      <div className="vl-maker-stack">
                        <span>{cand.buyEdgeBps !== null ? bps(cand.buyEdgeBps) : '—'}</span>
                        <small className="vl-dim">{cand.sellEdgeBps !== null ? bps(cand.sellEdgeBps) : '—'}</small>
                      </div>
                    </td>
                    <td>
                      <div className="vl-maker-stack">
                        <div className="vl-maker-badges">
                          <Badge tone={enabled ? 'ok' : ''}>{enabled ? '已启用' : '未启用'}</Badge>
                          {adaptiveOn ? (
                            <Badge tone={cand.adaptive?.enabled && cand.adaptive?.ready ? 'info' : 'warn'}>
                              {!cand.adaptive?.enabled ? '待保存' : cand.adaptive.ready ? '自适应' : '预热中'}
                            </Badge>
                          ) : null}
                          {bboClipOn ? <Badge tone="info">BBO微切</Badge> : null}
                          {candExt.shieldActive ? <Badge tone="warn">整点护盾</Badge> : null}
                          {candExt.postUnwindFrozen ? <Badge tone="warn">禁Taker平</Badge> : null}
                          {candExt.reconcilePending ? <Badge tone="bad">待核挂起</Badge> : null}
                        </div>
                        {cand.blocker ? <small className="vl-down">{cand.blocker}</small> : null}
                      </div>
                    </td>
                  </tr>
                );
              }) : <tr><td colSpan={6}><TableEmpty>暂无匹配的预测挂单配对（等待交易所目录就绪）</TableEmpty></td></tr>}
            </tbody>
          </table>
        </div>

        <div className="vl-scalp-editor">
          {selectedCandidate && selectedPairForm ? <>
            <div className="vl-scalp-editor-head">
              <div>
                <h3 className="vl-maker-subhead">{selectedCandidate.pairKey}</h3>
                <p className="vl-note">
                  慢腿：{MAKER_SLOW_VENUE_NAMES[selectedCandExt?.slowVenue ?? parseMakerPairKey(selectedCandidate.pairKey)?.slowVenue ?? 'entropy']} · Binance：{selectedCandidate.binanceSymbol ?? '未映射'} · 往返净费 {selectedCandidate.roundTripNetFeeBps !== null ? `${selectedCandidate.roundTripNetFeeBps.toFixed(2)} bps` : '—'} · 结构基差 E-L {formatSignedBps(selectedCandidate.basisElBps, 2)}
                  {selectedCandExt?.bboClipUsd !== undefined && selectedCandExt.bboClipUsd !== null ? ` · BBO 微切 $${selectedCandExt.bboClipUsd.toFixed(1)}` : ''}
                  {selectedCandExt?.shieldSummary ? ` · ${selectedCandExt.shieldSummary}` : ''}
                </p>
              </div>
              <div className="vl-maker-toggles">
                <label className="vl-check vl-scalp-toggle">
                  <input
                    type="checkbox"
                    checked={selectedPairForm.enabled}
                    onChange={e => updateForm(f => ({
                      ...f,
                      pairs: { ...f.pairs, [selectedKey]: { ...f.pairs[selectedKey]!, enabled: e.target.checked } },
                    }))}
                  />
                  启用该配对
                </label>
                <label className="vl-check vl-scalp-toggle">
                  <input
                    type="checkbox"
                    checked={selectedPairForm.adaptive}
                    aria-label={`${selectedKey} 自适应参数`}
                    onChange={e => updateForm(f => ({
                      ...f,
                      pairs: { ...f.pairs, [selectedKey]: { ...f.pairs[selectedKey]!, adaptive: e.target.checked } },
                    }))}
                  />
                  自适应参数
                </label>
                <label className="vl-check vl-scalp-toggle">
                  <input
                    type="checkbox"
                    checked={selectedPairForm.bboClip}
                    aria-label={`${selectedKey} 动态 BBO 微切片`}
                    onChange={e => updateForm(f => ({
                      ...f,
                      pairs: { ...f.pairs, [selectedKey]: { ...f.pairs[selectedKey]!, bboClip: e.target.checked } },
                    }))}
                  />
                  动态 BBO 微切片 (15%/8%)
                </label>
              </div>
            </div>
            {selectedPairForm.adaptive ? (
              <div className="vl-maker-adaptive-box" aria-label="自适应参数实时诊断">
                <div className="vl-maker-adaptive-head">
                  <strong>
                    {!selectedCandidate.adaptive?.enabled
                      ? '已勾选自适应参数，点击「保存当前修改」后由系统按 5s 滚动 EMA 接管'
                      : selectedCandidate.adaptive.ready
                        ? '自适应参数生效中（每 5s 滚动 EMA 平滑）'
                        : `自适应预热中（${selectedCandidate.adaptive.samples}/${selectedCandidate.adaptive.minSamples} 样本，暂沿用手动参数）`}
                  </strong>
                  {selectedCandidate.adaptive?.inputs ? (
                    <small className="vl-dim">
                      跳动 {selectedCandidate.adaptive.inputs.tickBps.toFixed(2)} bps · 点差 E {selectedCandidate.adaptive.inputs.spreadEBps.toFixed(2)} / L {selectedCandidate.adaptive.inputs.spreadLBps.toFixed(2)} bps · 波动 {selectedCandidate.adaptive.inputs.binanceVolBps.toFixed(2)} bps
                    </small>
                  ) : null}
                </div>
                {selectedCandidate.adaptive?.enabled && selectedCandidate.adaptive.reasons?.length ? (
                  <ul className="vl-maker-adaptive-reasons">
                    {selectedCandidate.adaptive.reasons.map((r, idx) => <li key={idx}>{r}</li>)}
                  </ul>
                ) : null}
                <p className="vl-note">
                  带「生效」提示的 11 项参数由自适应实时接管；下方输入框保留你的手动配置，关闭自适应后立即恢复。名义金额、止损与最大持仓等风控项始终保持手动。
                </p>
              </div>
            ) : null}
            <div className="vl-fields">
              {(Object.entries(MAKER_PAIR_RANGES) as [MakerPairNumericKey, readonly [number, number, boolean, string]][]).map(([k, [min, max, _int, label]]) => {
                const isManaged = selectedPairForm.adaptive && MAKER_ADAPTIVE_MANAGED_SET.has(k);
                const adaptiveActive = Boolean(selectedCandidate.adaptive?.enabled && selectedCandidate.adaptive?.ready);
                const effVal = selectedCandidate.adaptive?.effective?.[k];
                return (
                  <label key={k} className={isManaged ? 'vl-field vl-maker-field-managed' : 'vl-field'}>
                    <span className="vl-maker-field-label">
                      <span>{label}</span>
                      {isManaged ? (
                        <small className="vl-maker-eff-hint">
                          {adaptiveActive && effVal !== undefined
                            ? `生效 ${effVal}`
                            : selectedCandidate.adaptive?.enabled
                              ? '预热中'
                              : '待保存'}
                        </small>
                      ) : null}
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={selectedPairForm[k]}
                      onChange={e => updateForm(f => ({
                        ...f,
                        pairs: {
                          ...f.pairs,
                          [selectedKey]: { ...f.pairs[selectedKey]!, [k]: e.target.value },
                        },
                      }))}
                      aria-label={`${selectedKey} ${label}`}
                      title={`范围 ${min} ~ ${max}`}
                    />
                  </label>
                );
              })}
            </div>
            <div className="vl-actions">
              <button
                type="button"
                className="button primary"
                disabled={!parsed?.ok || saveWrite.busy !== null}
                title={saveWrite.busy !== null ? '配置提交中，请稍候' : !parsed?.ok ? (parsed?.error ?? '配置参数有误，请先修正') : undefined}
                onClick={() => void saveConfig({
                  ...form,
                  on: true,
                  pairs: { ...form.pairs, [selectedKey]: { ...selectedPairForm, enabled: true } },
                }, `已启用并保存 ${selectedKey}`)}
              >
                启用并保存该配对
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={!dirty || !parsed?.ok || saveWrite.busy !== null}
                title={saveWrite.busy !== null ? '配置提交中，请稍候' : parsed && !parsed.ok ? parsed.error : !dirty ? '当前配置尚无未保存的修改' : undefined}
                onClick={() => void saveConfig()}
              >
                保存当前修改
              </button>
            </div>
          </> : <p className="vl-note">请在左侧列表选择一个配对查看和调整参数。</p>}
        </div>
      </div>
    </section>

    <div className="vl-scalp-bottom-grid">
      <section className="panel" aria-label="观察盘在途挂单">
        <div className="panel-heading">
          <h2>在途模拟挂单（{data.activeOrders.length}）</h2>
          <p className="vl-note">追踪 550ms 上架延迟与 500ms 撤单在途状态</p>
        </div>
        <div className="vl-table">
          <table>
            <thead>
              <tr>
                <th>配对 / 方向</th>
                <th className="num">挂单价 / 预测公允</th>
                <th>状态</th>
                <th className="num">队列前量 / 说明</th>
              </tr>
            </thead>
            <tbody>
              {data.activeOrders.length ? data.activeOrders.map(ord => {
                const st = MAKER_ORDER_STATUS_LABELS[ord.status];
                return (
                  <tr key={ord.id}>
                    <td>
                      <div className="vl-maker-stack">
                        <strong>{ord.pairKey}</strong>
                        <small>
                          {ord.role === 'open' ? '开仓' : '减仓'} {ord.side === 'buy' ? '买' : '卖'}{' '}
                          {typeof ord.filledQty === 'number' && ord.filledQty > 0 ? `${ord.filledQty}/${ord.qty}` : ord.qty}
                        </small>
                      </div>
                    </td>
                    <td className="num">
                      <div className="vl-maker-stack">
                        <span>{price(ord.quotePrice)}</span>
                        <small className="vl-dim">公允 {price(ord.predFairE)}</small>
                      </div>
                    </td>
                    <td>
                      <Badge tone={st.tone}>{st.text}</Badge>
                    </td>
                    <td className="num">
                      <div className="vl-maker-stack">
                        <span>
                          前序{' '}
                          {typeof ord.queueRemainingSz === 'number' && ord.queueRemainingSz < ord.queueAheadSz
                            ? `${ord.queueRemainingSz.toFixed(2)}/${ord.queueAheadSz.toFixed(2)}`
                            : ord.queueAheadSz.toFixed(2)}
                          {ord.touched ? '（已触价）' : ''}
                        </span>
                        <small className="vl-dim">{ord.cancelReason ?? ord.note}</small>
                      </div>
                    </td>
                  </tr>
                );
              }) : <tr><td colSpan={4}><TableEmpty>当前无在途挂单</TableEmpty></td></tr>}
            </tbody>
          </table>
        </div>
      </section>

      <section className="panel" aria-label="观察盘活跃持仓">
        <div className="panel-heading">
          <h2>观察盘模拟持仓（{data.positions.length}）</h2>
          <p className="vl-note">包含 250+320ms Lighter 对冲结果与 +1s/+3s/+10s Markout</p>
        </div>
        <div className="vl-table">
          <table>
            <thead>
              <tr>
                <th>配对 / 方向</th>
                <th className="num">数量 / 名义</th>
                <th className="num">Entropy → Lighter 均价</th>
                <th className="num">对冲滑点 · Markout</th>
              </tr>
            </thead>
            <tbody>
              {data.positions.length ? data.positions.map(pos => (
                <tr key={pos.id}>
                  <td>
                    <div className="vl-maker-stack">
                      <strong>{pos.pairKey}</strong>
                      <small>{pos.side === 'buy' ? '多 Entropy / 空 Lighter' : '空 Entropy / 多 Lighter'}</small>
                    </div>
                  </td>
                  <td className="num">
                    <div className="vl-maker-stack">
                      <span>{pos.qty}</span>
                      <small className="vl-dim">{usd(pos.notionalUsd, 2)}</small>
                    </div>
                  </td>
                  <td className="num">
                    <div className="vl-maker-stack">
                      <span>E {price(pos.entryPriceE)}</span>
                      <small>{pos.hedgePending ? '排队对冲中…' : `L ${price(pos.entryPriceL)}`}</small>
                    </div>
                  </td>
                  <td className="num">
                    <div className="vl-maker-stack">
                      <span>滑点 {formatSignedBps(pos.entryHedgeSlipBps)}</span>
                      <small className="vl-dim">
                        +1s {formatSignedBps(pos.markout1sBps, 1)} · +10s {formatSignedBps(pos.markout10sBps, 1)}
                      </small>
                      {pos.mode === 'live' && pos.qty > 0 ? (
                        <button
                          type="button"
                          className="button ghost"
                          disabled={opWrite.busy !== null || pos.closingPending}
                          title={pos.closingPending ? '该持仓正在执行平仓' : opWrite.busy !== null ? '操作请求处理中，请稍候' : undefined}
                          onClick={() => void handleCloseLivePosition(pos.pairKey)}
                        >
                          {pos.closingPending ? '平仓中…' : '实盘平仓'}
                        </button>
                      ) : null}
                    </div>
                  </td>
                </tr>
              )) : <tr><td colSpan={4}><TableEmpty>当前空仓</TableEmpty></td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </div>

    <section className="panel" aria-label="预测挂单全链路遥测与平仓流水">
      <div className="panel-heading">
        <div>
          <h2>挂单寿命、毒流逃逸、Markout 遥测与模拟盘成交流水</h2>
          <p className="vl-note">
            窗口：{makerTelemetryRangeLabel(telemetryHours)}{telemetryData ? ` · 共 ${telemetryData.ordersTotal} 条订单遥测` : ''}（保留 {data.retentionDays.orders} 天）
          </p>
        </div>
        <div className="vl-toolbar">
          <div className="vl-maker-range-tabs" role="tablist" aria-label="遥测时间窗">
            {MAKER_TELEMETRY_RANGES.map(item => (
              <button
                key={item.hours}
                type="button"
                role="tab"
                aria-selected={telemetryHours === item.hours}
                className={telemetryHours === item.hours ? 'button primary' : 'button ghost'}
                onClick={() => changeTelemetry({ telemetryHours: item.hours })}
              >
                {item.label}
              </button>
            ))}
          </div>
          <label htmlFor={telemetryPairId} className="visually-hidden">按配对筛选遥测</label>
          <select
            id={telemetryPairId}
            className="vl-scalp-profit-select"
            value={telemetryPair}
            onChange={e => changeTelemetry({ telemetryPair: e.target.value })}
            aria-label="按配对筛选遥测"
          >
            <option value="">全部配对</option>
            {telemetryPairOptions.map(pk => (
              <option key={pk} value={pk}>{pk}</option>
            ))}
          </select>
        </div>
      </div>

      {telemetryFailure ? <Callout tone="warning" role="status">{telemetryStatus}，{telemetryFailure}
        <button type="button" className="button ghost" onClick={() => void telemetry.refresh().catch(() => {})}>重试遥测</button>
      </Callout> : null}
      {!telemetryData && !telemetryFailure ? <p role="status">{telemetryStatus}</p> : null}
      {telemetryData ? <>
      <h3 className="vl-maker-subhead">近期挂单审计（{ordersShown.length}）</h3>
      <div className="vl-table">
        <table>
          <thead>
            <tr>
              <th>创建时刻</th>
              <th>配对 · 方向/角色</th>
              <th>状态 · 口径</th>
              <th className="num">挂价 / 成交 / 对冲价</th>
              <th className="num">撤耗 ms · 滑点</th>
              <th className="num">Markout (+1/+3/+10s)</th>
              <th>原因</th>
            </tr>
          </thead>
          <tbody>
            {ordersShown.length ? ordersShown.map(ord => {
              const st = MAKER_ORDER_STATUS_LABELS[ord.status];
              return (
                <tr key={ord.id}>
                  <td>{stampMsText(ord.createdAt)}</td>
                  <td>
                    <div className="vl-maker-stack">
                      <strong>{ord.pairKey}</strong>
                      <small>{ord.role === 'open' ? '开' : '平'} {ord.side === 'buy' ? '买' : '卖'} {ord.qty}</small>
                    </div>
                  </td>
                  <td>
                    <div className="vl-maker-stack">
                      <Badge tone={st.tone}>{st.text}</Badge>
                      <small className="vl-dim">{ord.strictness}</small>
                    </div>
                  </td>
                  <td className="num">
                    <div className="vl-maker-stack">
                      <span>{price(ord.quotePrice)}{ord.fillPrice !== null ? ` → ${price(ord.fillPrice)}` : ''}</span>
                      <small className="vl-dim">{ord.hedgePrice !== null ? `对冲 ${price(ord.hedgePrice)}` : '未对冲'}</small>
                    </div>
                  </td>
                  <td className="num">
                    <div className="vl-maker-stack">
                      <span>{ord.cancelTotalMs !== null ? `${ord.cancelTotalMs} ms` : '—'}</span>
                      <small className="vl-dim">滑点 {formatSignedBps(ord.hedgeSlipBps)}</small>
                    </div>
                  </td>
                  <td className="num">
                    <small>{formatSignedBps(ord.markout1sBps, 1)} / {formatSignedBps(ord.markout3sBps, 1)} / {formatSignedBps(ord.markout10sBps, 1)}</small>
                  </td>
                  <td><small className="vl-dim">{ord.cancelReason ?? ord.note}</small></td>
                </tr>
              );
            }) : <tr><td colSpan={7}><TableEmpty>当前时间窗暂无挂单记录</TableEmpty></td></tr>}
          </tbody>
        </table>
      </div>

      <h3 className="vl-maker-subhead">近期观察盘模拟成交流水（{tradesShown.length}）</h3>
      <div className="vl-table">
        <table>
          <thead>
            <tr>
              <th>平仓时刻</th>
              <th>配对 · 方向</th>
              <th className="num">开/平 Entropy · Lighter</th>
              <th className="num">毛盈亏</th>
              <th className="num">净费（返佣）</th>
              <th className="num">净盈亏（返后 / 返前）</th>
              <th>平仓原因 · Markout</th>
            </tr>
          </thead>
          <tbody>
            {tradesShown.length ? tradesShown.map(tr => (
              <tr key={tr.id}>
                <td>{stampMsText(tr.closedAt)}</td>
                <td>
                  <div className="vl-maker-stack">
                    <strong>{tr.pairKey}</strong>
                    <small>{tr.side === 'buy' ? '做多 E / 做空 L' : '做空 E / 做多 L'} · ${tr.notionalUsd.toFixed(0)}</small>
                  </div>
                </td>
                <td className="num">
                  <div className="vl-maker-stack">
                    <span>E {price(tr.entryPriceE)} → {price(tr.exitPriceE)}</span>
                    <small className="vl-dim">L {price(tr.entryPriceL)} → {price(tr.exitPriceL)}</small>
                  </div>
                </td>
                <td className={tone(tr.grossUsd) ? `num vl-${tone(tr.grossUsd)}` : 'num'}>{signedUsd(tr.grossUsd, 4)}</td>
                <td className="num">
                  <div className="vl-maker-stack">
                    <span>{usd(tr.feesUsd, 4)}</span>
                    <small className="vl-up">返 +{usd(tr.rebateUsd, 4)}</small>
                  </div>
                </td>
                <td className="num">
                  <div className="vl-maker-stack">
                    <strong className={tone(tr.netUsd) ? `vl-${tone(tr.netUsd)}` : undefined}>{signedUsd(tr.netUsd, 4)}</strong>
                    <small className="vl-dim">返前 {signedUsd(tr.netBeforeRebateUsd, 4)}</small>
                  </div>
                </td>
                <td>
                  <div className="vl-maker-stack">
                    <span>{makerTradeReasonLabel(tr.reason)}</span>
                    <small className="vl-dim">{formatSignedBps(tr.markout1sBps, 1)} / {formatSignedBps(tr.markout3sBps, 1)} / {formatSignedBps(tr.markout10sBps, 1)}</small>
                  </div>
                </td>
              </tr>
            )) : <tr><td colSpan={7}><TableEmpty>当前时间窗暂无模拟平仓流水</TableEmpty></td></tr>}
          </tbody>
        </table>
      </div>

      </> : null}

      {data.events.length ? (
        <div className="vl-maker-events">
          <h3 className="vl-maker-subhead">最近运行事件（全部配对）</h3>
          <ul>
            {data.events.slice(0, 20).map(ev => (
              <li key={ev.id}>
                <time>{stampMsText(ev.at)}</time>
                {ev.symbol ? <strong>{ev.symbol}</strong> : null}
                <span>{ev.message}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  </>;
}
