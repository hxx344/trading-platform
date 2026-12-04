// Entropy 单边剥头皮实盘页签（#/varlighter/scalp，docs/dexspread.md 第 45 节）：
// - 全局总开关与风控限额 + 6 套调优预设一键应用 + 分标的独立参数配置与热切换保护；
// - 实时展示 Entropy 账户余额、在途/卡住持仓（平仓 / DISMISS 人工结清）、分标的盈亏汇总、成交历史与全链路下单延时/滑点遥测。
import { useEffect, useRef, useState } from 'react';
import { Activity, AlertTriangle, LoaderCircle, RotateCcw, Save, SlidersHorizontal, Zap } from 'lucide-react';
import { ApiError } from '../api.ts';
import { dexCommand } from './dex-trade-requests.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import { readFailure } from '../live-resource.ts';
import type { ScalpExit, ScalpLiveConfig, ScalpPresetId } from '../../../src/varlighter/scalp.ts';
import type { ScalpLiveView, ScalpTelemetryView } from '../../../src/varlighter/views.ts';
import { Badge, Metric, stampMsText, stampText, useWrite } from './parts.tsx';
import { ScalpProfitPanel } from './ScalpProfitPanel.tsx';
import { entropyAccountModeBadge } from './varlighter-order-bench-form.ts';
import {
  IDENTITY_LABELS, SCALP_EXIT_OPTIONS, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS, VARLIGHTER_BASE, bps, holdText, price, signedUsd, tone, usd, varLighterHref, venueShort,
} from './varlighter-form.ts';
import {
  DEFAULT_SCALP_TELEMETRY_HOURS, SCALP_EXIT_SHORT, SCALP_LIVE_LIMIT_RANGES, SCALP_LIVE_PAIR_RANGES, SCALP_LIVE_STATE_LABELS, SCALP_PATH, SCALP_PRESET_MAP, SCALP_PRESETS, SCALP_TELEMETRY_RANGES,
  activePositionRemaining, applyPresetToPairForm, detectMatchingPresetId, findDuplicateEntropyContracts, formatScalpCandidateFee, formatScalpFeeModelNote, formatScalpTelemetryLink, formatScalpTelemetrySummary, formatScalpTodayFoot, mergeServerIntoDraft, orphanScalpPairs, parseScalpConfigForm, parseScalpTelemetryView,
  sameScalpConfigForm, scalpConfigToForm, scalpEnableConfirmText, scalpLeadFeedFoot, scalpLinkLatency, scalpReasonLabel, scalpTelemetryCoverageNote, scalpTelemetryRangeLabel, scalpTelemetryUrl, summarizeOrderLatency,
  type ScalpConfigForm, type ScalpDraftState, type ScalpLimitsForm, type ScalpPairForm, type ScalpTelemetryHours,
} from './varlighter-scalp-form.ts';

const SCALP_REFRESH_MS = 2_000;
const SCALP_TELEMETRY_REFRESH_MS = 15_000;
const READ_TIMEOUT_MS = 15_000;

function parseScalpView(raw: unknown): ScalpLiveView {
  const value = raw as ScalpLiveView | null;
  if (!value || typeof value !== 'object' || !value.config || !Array.isArray(value.candidates) || !Array.isArray(value.positions)) {
    throw new Error('单边剥头皮实盘视图应答格式不对');
  }
  return value;
}

export function VarLighterScalp({
  onStateChanged,
  onExpired,
}: {
  onStateChanged: () => Promise<void>;
  onExpired: () => void;
}) {
  const live = useLiveResource<ScalpLiveView>(SCALP_PATH, { intervalMs: SCALP_REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, parse: parseScalpView, onExpired });
  const data = live.data;
  const failure = readFailure(live);
  const dialog = useDialogGuard();
  const write = useWrite();
  const opWrite = useWrite();

  const [draft, setDraft] = useState<ScalpDraftState | null>(null);
  const [selectedKey, setSelectedKey] = useState<string>('');
  const [query, setQuery] = useState('');
  const [telemetryHours, setTelemetryHours] = useState<ScalpTelemetryHours>(DEFAULT_SCALP_TELEMETRY_HOURS);
  const [telemetryLegacy, setTelemetryLegacy] = useState(false);
  const telemetryPath = scalpTelemetryUrl(telemetryHours);
  const telemetry = useLiveResource<ScalpTelemetryView>(telemetryPath, {
    intervalMs: SCALP_TELEMETRY_REFRESH_MS,
    timeoutMs: READ_TIMEOUT_MS,
    parse: parseScalpTelemetryView,
    enabled: !telemetryLegacy,
    onExpired,
  });
  const isLegacyTelemetry = telemetryLegacy || (telemetry.error instanceof ApiError && telemetry.error.status === 404);
  const telemetryRefreshRef = useRef(telemetry.refresh);
  telemetryRefreshRef.current = telemetry.refresh;
  const telemetryPathRef = useRef(telemetryPath);
  const writeBusyRef = useRef(write.busy);
  writeBusyRef.current = write.busy;
  const opWriteBusyRef = useRef(opWrite.busy);
  opWriteBusyRef.current = opWrite.busy;
  const haltRef = useRef(data?.halt ?? null);
  haltRef.current = data?.halt ?? null;
  const positionsRef = useRef(data?.positions ?? []);
  positionsRef.current = data?.positions ?? [];
  const candidatesRef = useRef(data?.candidates ?? []);
  candidatesRef.current = data?.candidates ?? [];

  useEffect(() => {
    if (telemetry.error instanceof ApiError && telemetry.error.status === 404) {
      setTelemetryLegacy(true);
    }
  }, [telemetry.error]);

  const activeOrderCount = data ? data.positions.reduce((n, p) => n + p.orders.length, 0) : 0;
  const orderActivityKey = data ? `${data.totals.trades}:${data.stats?.all.orders.sent ?? 0}:${activeOrderCount}` : '';
  const prevActivityRef = useRef('');
  useEffect(() => {
    const pathChanged = telemetryPathRef.current !== telemetryPath;
    telemetryPathRef.current = telemetryPath;
    if (!orderActivityKey) return;
    const prev = prevActivityRef.current;
    prevActivityRef.current = orderActivityKey;
    // 切换时间范围当帧 useLiveResource 已立即发起新请求，跳过伴随的重复刷新。
    if (!pathChanged && prev && prev !== orderActivityKey && !isLegacyTelemetry) {
      void telemetryRefreshRef.current();
    }
  }, [orderActivityKey, telemetryPath, isLegacyTelemetry]);

  useEffect(() => {
    if (!data) return;
    setDraft(prev => mergeServerIntoDraft(prev, data.config, data.candidates));
    setSelectedKey(prev => {
      if (prev && (prev in (data.config.pairs ?? {}) || data.candidates.some(c => c.pairKey === prev))) return prev;
      return data.candidates.find(c => c.config.enabled)?.pairKey ?? data.candidates[0]?.pairKey ?? '';
    });
  }, [data]);

  const form: ScalpConfigForm | null = draft?.form ?? (data ? scalpConfigToForm(data.config, data.candidates) : null);
  const parsed = data && form ? parseScalpConfigForm(form, data.candidates) : null;
  const dirty = draft ? !sameScalpConfigForm(draft.form, draft.base) : false;
  const duplicateMap = data && form ? findDuplicateEntropyContracts(form, data.candidates) : new Map<string, string>();
  const formRef = useRef<ScalpConfigForm | null>(null);
  formRef.current = form;
  const parsedRef = useRef(parsed);
  parsedRef.current = parsed;

  if (!data || !form) {
    return live.status === 'error' || live.status === 'offline'
      ? <StatePanel kind="error" title="读取单边剥头皮失败" detail={live.error?.message ?? '网络离线'} />
      : <StatePanel kind="loading" title="加载单边剥头皮实盘…" />;
  }

  const updateForm = (updater: (prev: ScalpConfigForm) => ScalpConfigForm) => {
    setDraft(prev => {
      const current = prev ?? {
        serverText: JSON.stringify(data.config),
        base: scalpConfigToForm(data.config, data.candidates),
        form: scalpConfigToForm(data.config, data.candidates),
        diverged: false,
      };
      return { ...current, form: updater(current.form) };
    });
  };

  const patchLimit = <K extends keyof ScalpLimitsForm>(key: K, val: ScalpLimitsForm[K]) => {
    updateForm(prev => ({ ...prev, limits: { ...prev.limits, [key]: val } }));
  };

  const patchPair = (pairKey: string, patch: Partial<ScalpPairForm>) => {
    updateForm(prev => {
      const current = prev.pairs[pairKey];
      if (!current) return prev;
      const nextPair = { ...current, ...patch };
      if (!('presetId' in patch)) nextPair.presetId = detectMatchingPresetId(nextPair);
      return { ...prev, pairs: { ...prev.pairs, [pairKey]: nextPair } };
    });
  };

  const removePairFromDraft = (pairKey: string) => {
    updateForm(prev => {
      const nextPairs = { ...prev.pairs };
      delete nextPairs[pairKey];
      return { ...prev, pairs: nextPairs };
    });
    if (selectedKey === pairKey) setSelectedKey('');
  };

  const applyPresetToSelected = (presetId: ScalpPresetId, targetKey = selectedKey) => {
    if (!targetKey || !form.pairs[targetKey]) return;
    updateForm(prev => ({
      ...prev,
      pairs: { ...prev.pairs, [targetKey]: applyPresetToPairForm(prev.pairs[targetKey]!, presetId) },
    }));
  };

  const resetDraftToServer = () => {
    const base = scalpConfigToForm(data.config, data.candidates);
    setDraft({ serverText: JSON.stringify(data.config), base, form: base, diverged: false });
    write.clear();
  };

  const handleSave = async () => {
    if (writeBusyRef.current !== null || !parsed?.ok) return;
    const confirmedConfig = parsed.value;
    const confirmedText = JSON.stringify(confirmedConfig);
    const confirmPrompt = scalpEnableConfirmText(confirmedConfig);
    if (confirmPrompt) {
      if (!await dialog.confirm(confirmPrompt, { title: '确认开启剥头皮实盘', confirmLabel: '确认开启并保存', tone: 'danger' })) return;
      if (!dialog.isAlive() || writeBusyRef.current !== null) return;
      const latestParsed = parsedRef.current;
      if (!latestParsed?.ok || JSON.stringify(latestParsed.value) !== confirmedText) {
        void dialog.alert('参数在确认期间发生修改，请核对后再保存', { title: '配置已变更', tone: 'warning' });
        return;
      }
    }
    const submittedForm = formRef.current ?? form;
    void write.run(
      'save',
      async () => {
        const saved = await dexCommand<ScalpLiveConfig>('scalp-config', confirmedConfig, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
        await Promise.all([live.refresh().catch(() => {}), onStateChanged().catch(() => {})]);
        return saved;
      },
      saved => {
        const nextBase = scalpConfigToForm(saved, candidatesRef.current);
        const nextText = JSON.stringify(saved);
        setDraft(prev => {
          if (!prev) return { serverText: nextText, base: nextBase, form: nextBase, diverged: false };
          const editedInFlight = !sameScalpConfigForm(prev.form, submittedForm);
          return { serverText: nextText, base: nextBase, form: editedInFlight ? prev.form : nextBase, diverged: false };
        });
        const onCount = Object.values(saved.pairs).filter(p => p.enabled).length;
        return `剥头皮实盘配置已保存（总开关${saved.on ? '已开启' : '已关闭'}，启用 ${onCount} 个配对）`;
      },
    );
  };

  const handleManualClose = async (posId: string, pairKey: string) => {
    if (opWriteBusyRef.current !== null) return;
    if (!await dialog.confirm(`确认立即市价保护平仓 ${pairKey}？将以 reduceOnly IOC 平掉全部剩余持仓。`, { title: '确认人工平仓', confirmLabel: '确认平仓', tone: 'danger' })) return;
    if (!dialog.isAlive() || opWriteBusyRef.current !== null) return;
    if (!positionsRef.current.some(p => p.id === posId && p.state === 'open' && !p.pending)) return;
    void opWrite.run(
      `close:${posId}`,
      async () => {
        const res = await dexCommand('scalp-close', { id: posId });
        await live.refresh().catch(() => {});
        return res;
      },
      () => `已提交 ${pairKey} 人工平仓`,
    );
  };

  const handleDismiss = async (posId: string, pairKey: string) => {
    if (opWriteBusyRef.current !== null) return;
    if (!await dialog.confirm(`仅在您已在 Entropy 交易所确认并手工结清 ${pairKey} 实际持仓后使用！将按已记录成交直接结束本地持仓并发送确认码 DISMISS。`, { title: '确认人工结清卡住持仓（DISMISS）', confirmLabel: '确认结清（DISMISS）', tone: 'danger' })) return;
    if (!dialog.isAlive() || opWriteBusyRef.current !== null) return;
    if (!positionsRef.current.some(p => p.id === posId && p.state === 'stuck')) return;
    void opWrite.run(
      `dismiss:${posId}`,
      async () => {
        const res = await dexCommand('scalp-dismiss', { id: posId, confirm: 'DISMISS' });
        await live.refresh().catch(() => {});
        return res;
      },
      () => `已人工结清 ${pairKey}`,
    );
  };

  const handleResume = async (fromHalt: boolean) => {
    if (opWriteBusyRef.current !== null) return;
    if (fromHalt) {
      if (!haltRef.current) return;
      if (!await dialog.confirm('确认已在 Entropy 交易所核对过账户实际持仓与在途订单，恢复单边剥头皮实盘？', { title: '恢复单边剥头皮实盘', confirmLabel: '确认恢复', tone: 'danger' })) return;
      if (!dialog.isAlive() || opWriteBusyRef.current !== null || !haltRef.current) return;
    }
    void opWrite.run(
      'resume',
      async () => {
        const res = await dexCommand('scalp-resume', {});
        await live.refresh().catch(() => {});
        return res;
      },
      () => (fromHalt ? '剥头皮实盘已恢复运行' : '已清除自动暂停状态'),
    );
  };

  const filteredCandidates = data.candidates.filter(cand => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return cand.pairKey.toLowerCase().includes(q) || cand.symbol.toLowerCase().includes(q) || cand.entropyCoin.toLowerCase().includes(q);
  });

  const orphanPairs = orphanScalpPairs(form, data.candidates);
  const selectedCandidate = data.candidates.find(c => c.pairKey === selectedKey) ?? null;
  const selectedPairForm = selectedKey ? form.pairs[selectedKey] ?? null : null;
  const selectedRecPreset = selectedCandidate ? SCALP_PRESET_MAP.get(selectedCandidate.recommendedPresetId) : null;
  const latencyStats = summarizeOrderLatency(data);
  const linkLatency = scalpLinkLatency(data);
  const telemetryData = !isLegacyTelemetry && telemetry.data && telemetry.data.hours === telemetryHours ? telemetry.data : null;
  const telemetryFailure = !isLegacyTelemetry ? readFailure(telemetry) : null;
  const telemetryLoading = !isLegacyTelemetry && !telemetryData && telemetry.status === 'loading';
  const rangeLabel = scalpTelemetryRangeLabel(telemetryHours);
  const telemetryLink = telemetryData ? formatScalpTelemetryLink(telemetryData.link) : null;
  const telemetryCoverage = telemetryData ? scalpTelemetryCoverageNote(telemetryData, stampText) : null;
  const pausedEntries = Object.entries(data.paused);
  const hasStuck = data.positions.some(p => p.state === 'stuck');
  const winRate = data.totals.trades > 0 ? `${(data.totals.wins / data.totals.trades * 100).toFixed(0)}%` : '—';
  const enabledList = Object.entries(data.config.pairs).filter(([, p]) => p.enabled);
  const acct = data.account;
  const wsCooldown = Boolean(data.entropyExec?.wsSendDisabledUntil && data.now < data.entropyExec.wsSendDisabledUntil);

  return <>
    {failure ? <Callout tone="warning" role="status">读取刷新失败：{failure}</Callout> : null}

    {data.halt ? (
      <Callout tone="error" role="alert">
        <strong>单边剥头皮实盘已停止</strong>：{data.halt}
        <button type="button" className="button secondary" disabled={hasStuck || opWrite.busy !== null} onClick={() => void handleResume(true)}>
          {opWrite.busy === 'resume' ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <RotateCcw size={13} aria-hidden="true" />}
          {hasStuck ? '先结清卡住持仓才可恢复' : '恢复运行'}
        </button>
      </Callout>
    ) : null}

    {data.keysProblem || !data.keys.entropy_scalp ? (
      <Callout tone="warning">
        Entropy 剥头皮专用（独立非统一）账户凭据{data.keysProblem ? `异常：${data.keysProblem}` : '尚未录入'}。请到 <a href={varLighterHref('ready')}>实盘准备页</a> 配置独立剥头皮钱包后再开启实盘。
      </Callout>
    ) : null}

    {acct?.sameAsMain ? (
      <Callout tone="error">剥头皮专用账户主钱包地址与主 Entropy 账户相同，已阻止新开仓与反手加仓；请在 <a href={varLighterHref('ready')}>实盘准备页</a> 替换为独立主钱包或子账户。</Callout>
    ) : null}

    {acct?.configured && acct.at !== null && !acct.sameAsMain && !acct.isNonUnified ? (
      <Callout tone="warning">剥头皮专用账户当前处于 {acct.accountMode ?? '未知'} 模式（须切换为非统一账户 disabled / default），开新仓已被阻止；只减仓平仓不受影响。</Callout>
    ) : null}

    {data.leadFeed.catalogError || data.leadFeed.lastError ? (
      <Callout tone="warning">Binance 美股永续领先源提示：{[data.leadFeed.catalogError, data.leadFeed.lastError].filter(Boolean).join('；')}</Callout>
    ) : null}

    {acct?.error ? <Callout tone="warning">Entropy 剥头皮账户读取失败：{acct.error}</Callout> : null}
    {pausedEntries.length > 0 ? (
      <Callout tone="warning">
        已自动暂停配对：{pausedEntries.map(([k, r]) => `${k}（${r}）`).join('；')}
        {!data.halt ? <button type="button" className="button ghost" disabled={opWrite.busy !== null} onClick={() => void handleResume(false)}>清除暂停</button> : null}
      </Callout>
    ) : null}
    {draft?.diverged ? (
      <Callout tone="warning" role="status">
        服务端剥头皮配置刚发生更新，为保护您的未保存改动暂未覆盖当前草稿。
        <button type="button" className="button ghost" onClick={resetDraftToServer}>放弃草稿并加载最新配置</button>
      </Callout>
    ) : null}

    <section className="vl-metrics" aria-label="剥头皮实盘概览">
      <Metric
        label="剥头皮开关与专用账户"
        value={data.halt ? '已停止' : data.config.on ? '已开启' : '未开启'}
        tone={data.halt ? 'down' : data.config.on ? 'up' : ''}
        foot={acct?.configured ? `可用 ${usd(acct.available, 2)} · 权益 ${acct.equity === null ? '—' : usd(acct.equity, 2)} · ${entropyAccountModeBadge(acct.accountMode)?.label ?? '模式待读取'}` : '尚未录入剥头皮专用账户'}
      />
      <Metric
        label="Binance 领先流与限额"
        value={`${data.positions.length} / ${data.config.limits.maxOpen} 笔`}
        foot={`${scalpLeadFeedFoot(data.leadFeed)} · HL ${wsCooldown ? 'WS 冷却 REST' : data.entropyExec?.connected ? 'WS 就绪' : 'REST'} · 上限 ${usd(data.config.limits.maxNotionalUsd, 0)}`}
      />
      <Metric
        label={data.feeModel ? `当日剥头皮净盈亏（含 ${Math.round(data.feeModel.rebateRate * 100)}% 返佣）` : '当日剥头皮净盈亏'}
        value={signedUsd(data.todayNetUsd)}
        tone={tone(data.todayNetUsd)}
        foot={formatScalpTodayFoot(data, usd, signedUsd)}
      />
      <Metric
        label="累计绩效与下单延时"
        value={signedUsd(data.totals.netUsd)}
        tone={tone(data.totals.netUsd)}
        foot={isLegacyTelemetry
          ? `${data.totals.trades} 笔 · 胜率 ${winRate} · P50 ${latencyStats.p50TotalMs === null ? '—' : `${Math.round(latencyStats.p50TotalMs)}ms`}`
          : telemetryData
            ? `${data.totals.trades} 笔 · 胜率 ${winRate} · 近 ${rangeLabel}${telemetryCoverage ? '（部分覆盖）' : ''} P50 ${telemetryData.summary.totalMs.p50 === null ? '—' : `${Math.round(telemetryData.summary.totalMs.p50)}ms`}`
            : `${data.totals.trades} 笔 · 胜率 ${winRate} · 近 ${rangeLabel} P50 ${telemetryLoading ? '读取中…' : '—'}`}
      />
    </section>

    <ScalpProfitPanel liveData={data} onExpired={onExpired} />

    <section className="panel" aria-label="全局开关与风控限额">
      <div className="panel-heading">
        <h2><SlidersHorizontal size={15} aria-hidden="true" /> 全局开关与剥头皮风控限额</h2>
        <div className="vl-actions">
          {dirty ? <Badge tone="warn">有未保存更改</Badge> : <Badge tone="ok">已同步</Badge>}
          {dirty ? <button type="button" className="button ghost" onClick={resetDraftToServer}><RotateCcw size={13} aria-hidden="true" /> 撤销修改</button> : null}
          <button type="button" className="button secondary" disabled={!parsed?.ok || write.busy !== null || !dirty} onClick={handleSave}>
            {write.busy === 'save' ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <Save size={13} aria-hidden="true" />} 保存配置
          </button>
        </div>
      </div>

      <div className="vl-scalp-limits">
        <label className="vl-check vl-scalp-toggle">
          <input type="checkbox" checked={form.on} onChange={e => updateForm(prev => ({ ...prev, on: e.target.checked }))} />
          <span>开启 Entropy 单边剥头皮实盘执行</span>
        </label>
        <label className="vl-check">
          <input type="checkbox" checked={form.limits.requireGrowthMode} onChange={e => patchLimit('requireGrowthMode', e.target.checked)} />
          <span>要求开启 growthMode（防 10× 费率开新仓/反手）</span>
        </label>
      </div>

      <div className="vl-fields">
        {(Object.entries(SCALP_LIVE_LIMIT_RANGES) as [keyof Omit<ScalpLimitsForm, 'requireGrowthMode'>, readonly [number, number, boolean, string]][]).map(([key, [, , , label]]) => (
          <label className="vl-field" key={key}>
            {label}
            <input inputMode="decimal" value={form.limits[key]} onChange={e => patchLimit(key, e.target.value)} />
          </label>
        ))}
      </div>

      {!parsed?.ok && parsed ? <Callout tone="warning" role="status">{parsed.error}</Callout> : null}
      {write.message ? <Callout tone={write.message.tone}>{write.message.text}</Callout> : null}
      {opWrite.message ? <Callout tone={opWrite.message.tone}>{opWrite.message.text}</Callout> : null}
      {data.feeModel ? (
        <p className="vl-note">{formatScalpFeeModelNote(data.feeModel, stampText)}</p>
      ) : null}
      {data.lastSkip ? (
        <p className="vl-note">最近跳过开仓（{stampText(data.lastSkip.at)} · {data.lastSkip.pairKey}）：{data.lastSkip.reason}</p>
      ) : null}
    </section>

    <section className="panel" aria-label="72小时调优参数预设">
      <div className="panel-heading">
        <h2><Zap size={15} aria-hidden="true" /> 72h 逐笔回测调优预设组合</h2>
        <span className="muted">选中下方任意标的后点击「应用预设」，再微调并保存即可生效</span>
      </div>
      <div className="vl-scalp-presets">
        {SCALP_PRESETS.map(preset => {
          const isCurrent = selectedPairForm?.presetId === preset.id;
          const isRec = selectedCandidate?.recommendedPresetId === preset.id;
          return (
            <div className={`vl-scalp-preset${isCurrent ? ' active' : ''}`} key={preset.id}>
              <div className="vl-scalp-preset-head">
                <strong>{preset.name}</strong>
                {isRec ? <Badge tone="ok">当前标的推荐</Badge> : isCurrent ? <Badge tone="info">已填入</Badge> : null}
              </div>
              <p className="vl-scalp-preset-tag">{preset.tagline}</p>
              <p className="vl-scalp-preset-note">{preset.note}</p>
              <div className="vl-scalp-preset-foot">
                <span>名义 ${preset.params.notionalUsd} · 滑点 {preset.params.closeSlippageBps}bp · 冷却 {preset.params.cooldownSec}s</span>
                <button type="button" className="button ghost" disabled={!selectedPairForm} onClick={() => applyPresetToSelected(preset.id)}>
                  {selectedKey ? '应用到选中标的' : '请先选标的'}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </section>

    <section className="panel" aria-label="分标的独立参数配置">
      <div className="panel-heading">
        <h2>分标的独立参数配置与候选配对</h2>
        <div className="vl-toolbar">
          <input className="vl-search" placeholder="筛选标的或配对（如 NVDA、AAPL）" value={query} onChange={e => setQuery(e.target.value)} />
        </div>
      </div>

      {orphanPairs.length > 0 ? (
        <div className="vl-scalp-orphans">
          <Callout tone="warning">
            <span>以下已保存配对当前不在可用目录中{orphanPairs.some(o => o.form.enabled) ? '（处于启用态时无法保存，需先停用或移除）' : '（已停用可保留历史参数或按需移除）'}：</span>
            <div className="vl-scalp-orphan-list">
              {orphanPairs.map(o => (
                <span className="vl-scalp-orphan-item" key={o.pairKey}>
                  <strong>{o.pairKey}</strong>
                  {o.form.enabled ? (
                    <button type="button" className="button secondary" onClick={() => patchPair(o.pairKey, { enabled: false })}>停用</button>
                  ) : null}
                  <button type="button" className="button ghost" onClick={() => removePairFromDraft(o.pairKey)}>从配置移除</button>
                </span>
              ))}
            </div>
          </Callout>
        </div>
      ) : null}

      <div className="vl-scalp-split">
        <div className="vl-table">
          <table>
            <thead>
              <tr>
                <th>启用</th>
                <th>领先 ↔ Entropy</th>
                <th>当前方案</th>
                <th>核心参数</th>
                <th>合约 / 费率</th>
                <th>状态 / 阻塞</th>
              </tr>
            </thead>
            <tbody>
              {filteredCandidates.length ? filteredCandidates.map(cand => {
                const pf = form.pairs[cand.pairKey];
                const dupConflict = duplicateMap.get(cand.pairKey);
                const selected = cand.pairKey === selectedKey;
                const presetObj = pf?.presetId && pf.presetId !== 'custom' ? SCALP_PRESET_MAP.get(pf.presetId) : null;
                return (
                  <tr
                    key={cand.pairKey}
                    className={selected ? 'vl-scalp-row-selected' : undefined}
                    onClick={() => setSelectedKey(cand.pairKey)}
                  >
                    <td onClick={e => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`启用 ${cand.pairKey}`}
                        checked={pf?.enabled ?? false}
                        onChange={e => patchPair(cand.pairKey, { enabled: e.target.checked })}
                      />
                    </td>
                    <td>
                      <button
                        type="button"
                        className="vl-inline-link"
                        onClick={e => { e.stopPropagation(); setSelectedKey(cand.pairKey); }}
                      >
                        <strong>{cand.pairKey}</strong>
                      </button>
                      <small>{venueShort(cand.lead.venue)}（{cand.quoteAsset ?? 'USDT'}）{cand.lead.price !== null ? ` $${price(cand.lead.price)}` : ''}{cand.lead.subscribed === false ? ' · 未订阅' : cand.lead.stale ? ' · 行情旧' : ''} → {cand.entropyCoin}</small>
                    </td>
                    <td>
                      {presetObj ? <Badge tone="info">{presetObj.name}</Badge> : <Badge>自定义</Badge>}
                      {cand.recommendedPresetId === pf?.presetId ? <small>匹配推荐</small> : null}
                    </td>
                    <td className="num">
                      {pf ? `${pf.windowMs}ms / ${pf.triggerBps}bp / ${SCALP_EXIT_SHORT[pf.exit]}${pf.exit === 'trail' ? ` ${pf.trailBps}bp` : ''}` : '—'}
                      <small>{pf ? `限价 ${pf.limitBps}bp · $${pf.notionalUsd}` : ''}</small>
                    </td>
                    <td>
                      <Badge tone={cand.growthMode === 'disabled' ? 'warn' : cand.growthMode === 'enabled' ? 'ok' : ''}>{cand.growthMode === 'enabled' ? 'growthMode' : cand.growthMode === 'disabled' ? '非 growth 10×' : 'growth 未知'}</Badge>
                      <small>{formatScalpCandidateFee(cand)} · {IDENTITY_LABELS[cand.identity]}{cand.priceGapBps !== null ? ` · 价差 ${cand.priceGapBps.toFixed(0)}bp` : ''}</small>
                    </td>
                    <td>
                      {dupConflict ? (
                        <Badge tone="bad">{`同合约互斥(${dupConflict})`}</Badge>
                      ) : cand.priceGapBps !== null && cand.priceGapBps > 500 ? (
                        <Badge tone="warn">价差超 5% 保护</Badge>
                      ) : data.paused[cand.pairKey] ? (
                        <Badge tone="bad">已暂停</Badge>
                      ) : cand.blocker ? (
                        <small className="vl-live-note">{cand.blocker.reason}</small>
                      ) : pf?.enabled && form.on ? (
                        <Badge tone="ok">监听信号中</Badge>
                      ) : (
                        <Badge>待启用</Badge>
                      )}
                    </td>
                  </tr>
                );
              }) : (
                <tr><td colSpan={6}><TableEmpty>暂无符合条件的 Binance 美股永续 ↔ Entropy 配对</TableEmpty></td></tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="vl-scalp-editor">
          {selectedKey && selectedPairForm ? (
            <>
              <div className="vl-scalp-editor-head">
                <div>
                  <h3>{selectedKey}</h3>
                  <small className="muted">
                    {selectedCandidate
                      ? `${venueShort(selectedCandidate.lead.venue)} 触发 → ${selectedCandidate.entropyCoin} 下单 · 推荐预设：${selectedRecPreset?.name ?? selectedCandidate.recommendedPresetId}`
                      : '独立参数编辑'}
                  </small>
                </div>
                {selectedCandidate ? (
                  <button type="button" className="button ghost" onClick={() => applyPresetToSelected(selectedCandidate.recommendedPresetId, selectedKey)}>
                    一键套用推荐预设
                  </button>
                ) : null}
              </div>

              {duplicateMap.get(selectedKey) ? (
                <Callout tone="error">同一 Entropy 合约互斥：不能同时启用 {selectedKey} 与 {duplicateMap.get(selectedKey)}。</Callout>
              ) : null}
              {selectedCandidate?.conflict ? (
                <Callout tone="error">{selectedCandidate.conflict}</Callout>
              ) : null}

              <label className="vl-check">
                <input type="checkbox" checked={selectedPairForm.enabled} onChange={e => patchPair(selectedKey, { enabled: e.target.checked })} />
                <span>启用该标的单边剥头皮实盘</span>
              </label>

              <div className="vl-fields">
                <label className="vl-field vl-scalp-field-full">
                  平仓方式
                  <select value={selectedPairForm.exit} onChange={e => {
                    const nextExit = e.target.value as ScalpExit;
                    const triggerNum = Number(selectedPairForm.triggerBps.trim());
                    const fallbackExit = Number.isFinite(triggerNum) && triggerNum >= 0.5 && triggerNum <= 200 ? String(triggerNum) : '6';
                    const exitNum = Number(selectedPairForm.exitBps.trim());
                    const badExit = !Number.isFinite(exitNum) || exitNum < 0.5 || exitNum > 200;
                    patchPair(selectedKey, {
                      exit: nextExit,
                      ...(nextExit !== 'trail' ? { trailBps: '6' } : {}),
                      ...((nextExit === 'hold' || nextExit === 'trail') && (!selectedPairForm.exitBps.trim() || badExit) ? { exitBps: fallbackExit } : {}),
                    });
                  }}>
                    {SCALP_EXIT_OPTIONS.map(opt => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
                  </select>
                </label>
                {(Object.entries(SCALP_LIVE_PAIR_RANGES) as [keyof typeof SCALP_LIVE_PAIR_RANGES, readonly [number, number, boolean, string]][]).map(([field, [, , , label]]) => {
                  if (field === 'trailBps' && selectedPairForm.exit !== 'trail') return null;
                  if (field === 'exitBps' && (selectedPairForm.exit === 'hold' || selectedPairForm.exit === 'trail')) return null;
                  return (
                    <label className="vl-field" key={field}>
                      {label}
                      <input inputMode="decimal" value={selectedPairForm[field]} onChange={e => patchPair(selectedKey, { [field]: e.target.value } as Partial<ScalpPairForm>)} />
                    </label>
                  );
                })}
              </div>

              <div className="vl-actions">
                <button type="button" className="button primary" disabled={!parsed?.ok || write.busy !== null || !dirty} onClick={handleSave}>
                  {write.busy === 'save' ? <LoaderCircle size={13} className="spin" aria-hidden="true" /> : <Save size={13} aria-hidden="true" />} 保存配置生效
                </button>
                <a className="button ghost" href={varLighterHref('overview')}>前往价差总览选标的回测</a>
              </div>
              {!parsed?.ok && parsed ? <Callout tone="warning" role="status">{parsed.error}</Callout> : null}
              {write.message ? <Callout tone={write.message.tone}>{write.message.text}</Callout> : null}
            </>
          ) : (
            <TableEmpty>在左侧选择一个配对以配置独立参数</TableEmpty>
          )}
        </div>
      </div>
    </section>

    <section className="panel" aria-label="在途与卡住剥头皮持仓">
      <div className="panel-heading">
        <h2><AlertTriangle size={15} aria-hidden="true" /> 当前在途与异常处理持仓</h2>
        <span className="muted">{data.positions.length} 笔未结束</span>
      </div>
      {opWrite.message ? <div className="vl-actions vl-pause"><Callout tone={opWrite.message.tone}>{opWrite.message.text}</Callout></div> : null}
      {data.positions.length ? (
        <div className="vl-table">
          <table>
            <thead>
              <tr>
                <th>配对 · 方向</th>
                <th>状态</th>
                <th className="num">持仓 / 剩余</th>
                <th className="num">开仓均价 / 名义</th>
                <th className="num">已持有 / 上限</th>
                <th>说明 / 在途单号</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {data.positions.map(pos => {
                const rem = activePositionRemaining(pos);
                const entryPx = pos.qty > 0 ? pos.entryQuote / pos.qty : null;
                const holdElapsed = data.now - pos.openedAt;
                return (
                  <tr key={pos.id}>
                    <td>
                      <strong>{pos.pairKey}</strong>
                      <small>{pos.side === 'buy' ? '做多' : '做空'} {pos.entropySymbol} · {SCALP_EXIT_SHORT[pos.plan.exit]}{pos.plan.exit === 'trail' ? ` ${pos.plan.trailBps ?? 6}bp` : ''}</small>
                    </td>
                    <td>
                      <Badge tone={pos.state === 'stuck' ? 'bad' : pos.state === 'open' ? 'ok' : 'warn'}>{SCALP_LIVE_STATE_LABELS[pos.state]}</Badge>
                      {pos.state === 'stuck' ? <small>原账户指纹 {pos.accountHash ?? '旧记录未保存'}</small> : null}
                    </td>
                    <td className="num">{price(rem)}<small>总 {price(pos.qty)} / 已平 {price(pos.exitQty)}</small></td>
                    <td className="num">{price(entryPx)}<small>{usd(pos.plan.notionalUsd, 0)}</small></td>
                    <td className="num">{holdText(holdElapsed)}<small>上限 {pos.plan.maxHoldSec}s · 试 {pos.tries}</small></td>
                    <td>{pos.note || (pos.pending ? `在途 #${pos.pending.clientId}（${pos.pending.purpose}）` : (pos.plan.exit === 'trail' && typeof pos.bestLeadMid === 'number' ? `峰值 ${price(pos.bestLeadMid)} · 回撤 ≥ ${pos.plan.trailBps ?? 6}bp 平` : '等待信号或到期'))}</td>
                    <td>
                      <div className="vl-actions">
                        {pos.state === 'open' && !pos.pending ? (
                          <button type="button" className="button secondary" disabled={opWrite.busy !== null} onClick={() => void handleManualClose(pos.id, pos.pairKey)}>平仓</button>
                        ) : null}
                        {pos.state === 'stuck' ? (
                          <button type="button" className="button danger" disabled={opWrite.busy !== null} onClick={() => void handleDismiss(pos.id, pos.pairKey)}>人工结清</button>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <TableEmpty>当前没有未结束的剥头皮持仓</TableEmpty>
      )}
    </section>

    <div className="vl-scalp-bottom-grid">
      <section className="panel" aria-label="分标的绩效汇总">
        <div className="panel-heading"><h2>分标的累计绩效汇总</h2><span className="muted">{data.byPair.length} 个曾交易配对</span></div>
        {data.byPair.length ? (
          <div className="vl-table">
            <table>
              <thead><tr><th>配对</th><th className="num">笔数</th><th className="num">胜率</th><th className="num">毛盈亏</th><th className="num">手续费</th><th className="num">净盈亏</th></tr></thead>
              <tbody>
                {data.byPair.map(row => (
                  <tr key={row.pairKey}>
                    <td><strong>{row.pairKey}</strong></td>
                    <td className="num">{row.trades}</td>
                    <td className="num">{row.trades ? `${(row.wins / row.trades * 100).toFixed(0)}%` : '—'}</td>
                    <td className="num">{signedUsd(row.grossUsd)}</td>
                    <td className="num">
                      {usd(row.feesUsd, 2)}
                      {typeof row.rebateUsd === 'number' && row.rebateUsd > 0 ? <small>实扣 {usd(row.grossFeesUsd ?? row.feesUsd, 2)} · 返 {usd(row.rebateUsd, 2)}</small> : null}
                    </td>
                    <td className={`num vl-${tone(row.netUsd) || 'dim'}`}>
                      {signedUsd(row.netUsd)}
                      {typeof row.rebateUsd === 'number' && row.rebateUsd > 0 && typeof row.netBeforeRebateUsd === 'number' ? <small>返前 {signedUsd(row.netBeforeRebateUsd, 2)}</small> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : <TableEmpty>暂无分标的成交累计</TableEmpty>}
      </section>

      <section className="panel" aria-label="剥头皮最近事件">
        <div className="panel-heading"><h2><Activity size={15} aria-hidden="true" /> 最近剥头皮事件</h2><span className="muted">{data.events.length} 条</span></div>
        {data.events.length ? (
          <ul className="vl-events">
            {data.events.map(ev => (
              <li key={ev.id}><time>{stampText(ev.at)}</time><span>{ev.symbol ? <Badge>{ev.symbol}</Badge> : null}{ev.symbol ? ' ' : ''}{ev.message}</span></li>
            ))}
          </ul>
        ) : <TableEmpty>暂无剥头皮事件记录</TableEmpty>}
      </section>
    </div>

    <section className="panel" aria-label="最近成交历史">
      <div className="panel-heading"><h2>最近剥头皮成交（含平仓原因与滑点）</h2><span className="muted">显示最近 {data.trades.length} 笔</span></div>
      {data.trades.length ? (
        <div className="vl-table">
          <table>
            <thead>
              <tr>
                <th>平仓时刻</th>
                <th>配对 · 方向</th>
                <th className="num">数量 · 名义</th>
                <th className="num">开 / 平均价</th>
                <th className="num">持有时长</th>
                <th>平仓原因</th>
                <th className="num">净基点 / 净盈亏</th>
              </tr>
            </thead>
            <tbody>
              {data.trades.map(trade => (
                <tr key={trade.id}>
                  <td>{stampText(trade.closedAt)}<small>开 {stampText(trade.openedAt)}</small></td>
                  <td><strong>{trade.pairKey}</strong><small>{trade.side === 'buy' ? '做多' : '做空'} {trade.entropySymbol}{trade.estimated ? ' · 估价' : ''}</small></td>
                  <td className="num">{price(trade.qty)}<small>{usd(trade.notionalUsd, 0)}</small></td>
                  <td className="num">{price(trade.entryPrice)} / {price(trade.exitPrice)}</td>
                  <td className="num">{holdText(trade.closedAt - trade.openedAt)}</td>
                  <td><Badge tone={trade.reason === 'flip' ? 'info' : ''}>{scalpReasonLabel(trade.reason)}</Badge></td>
                  <td className={`num vl-${tone(trade.netUsd) || 'dim'}`}>
                    {signedUsd(trade.netUsd)}
                    <small>
                      {bps(trade.netBps)} bps
                      {typeof trade.rebateUsd === 'number' && trade.rebateUsd > 0 && typeof trade.netBeforeRebateUsd === 'number'
                        ? ` · 返前 ${signedUsd(trade.netBeforeRebateUsd, 2)} · 返 +${usd(trade.rebateUsd, 3)}`
                        : ''}
                    </small>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : <TableEmpty>暂无已平仓的剥头皮成交记录</TableEmpty>}
    </section>

    <section className="panel" aria-label="下单全链路延时与滑点遥测">
      <div className="panel-heading">
        <h2>全链路下单延时与滑点遥测</h2>
        <span className="muted">
          {isLegacyTelemetry ? (
            <>
              共 {latencyStats.sent} 笔 · 成交 {latencyStats.filled} 笔 ·
              P50 {latencyStats.p50TotalMs === null ? '—' : `${Math.round(latencyStats.p50TotalMs)}ms`} /
              P90 {latencyStats.p90TotalMs === null ? '—' : `${Math.round(latencyStats.p90TotalMs)}ms`} ·
              均滑点 {latencyStats.avgSlippageBps === null ? '—' : `${latencyStats.avgSlippageBps.toFixed(2)} bps`}
            </>
          ) : telemetryData ? (
            formatScalpTelemetrySummary(telemetryData)
          ) : telemetryLoading ? (
            '读取中…'
          ) : (
            '—'
          )}
        </span>
      </div>
      {!isLegacyTelemetry ? (
        <div className="vl-toolbar">
          <div className="vl-seg" role="group" aria-label="遥测时间范围">
            {SCALP_TELEMETRY_RANGES.map(item => (
              <button
                type="button"
                key={item.hours}
                aria-pressed={telemetryHours === item.hours}
                onClick={() => setTelemetryHours(item.hours)}
              >
                {item.label}
              </button>
            ))}
          </div>
          <span className="grow" />
          {telemetryLoading ? (
            <span className="muted"><LoaderCircle size={13} className="spin" aria-hidden="true" /> 读取中</span>
          ) : telemetryCoverage ? (
            <span className="muted">{telemetryCoverage}</span>
          ) : telemetryData ? (
            <span className="muted">近 {rangeLabel}（保留 {telemetryData.retentionDays} 天）</span>
          ) : null}
        </div>
      ) : (
        <p className="vl-note">当前服务版本不支持按时间范围查询，仅展示内存近期遥测。</p>
      )}
      {telemetryFailure ? (
        <div className="vl-actions vl-pause"><Callout tone="warning" role="status">读取遥测失败：{telemetryFailure}</Callout></div>
      ) : null}
      {isLegacyTelemetry ? (
        linkLatency ? (
          <p className="vl-note">
            Binance 行情到达本机（近 5 分钟）：{linkLatency.feed}；Hyperliquid 下单连接往返（近 1 小时）：{linkLatency.exec}。两项都不含链上撮合时间。
          </p>
        ) : null
      ) : telemetryLink ? (
        <p className="vl-note">
          Binance 行情到达本机（近 {rangeLabel}）：{telemetryLink.feed}；Hyperliquid 下单连接往返（近 {rangeLabel}）：{telemetryLink.exec}。两项都不含链上撮合时间。
        </p>
      ) : null}
      {isLegacyTelemetry ? (
        latencyStats.recentOrders.length ? (
          <div className="vl-table">
            <table>
              <thead>
                <tr>
                  <th>发送时刻</th>
                  <th>配对 · 角色</th>
                  <th className="num">领先触发 / 数量</th>
                  <th className="num">预期 / 限价 / 成交</th>
                  <th className="num">逆向滑点</th>
                  <th className="num">总耗时 (准备/请求)</th>
                  <th>通道与状态</th>
                </tr>
              </thead>
              <tbody>
                {latencyStats.recentOrders.map(({ pairKey, order }) => {
                  const total = order.totalMs ?? (order.confirmAt - order.sentAt);
                  return (
                    <tr key={`${pairKey}-${order.clientId}`}>
                      <td>{stampMsText(order.sentAt)}<small>#{order.clientId}</small></td>
                      <td><strong>{pairKey}</strong><small>{order.role} · {order.side === 'buy' ? '买' : '卖'}</small></td>
                      <td className="num">{order.leadMoveBps ? `${order.leadMoveBps.toFixed(1)} bps` : '—'}<small>{price(order.filledQty)} / {price(order.qty)}</small></td>
                      <td className="num">{price(order.expectedPrice)} / {price(order.limitPrice)}<small>成 {price(order.avgPrice)}</small></td>
                      <td className="num">{order.slippageBps === null ? '—' : `${order.slippageBps.toFixed(2)} bps`}</td>
                      <td className="num">{Math.round(total)} ms<small>{order.prepMs ?? '—'} / {order.httpMs ?? '—'} ms</small></td>
                      <td>{order.submitTransport ?? order.confirmSource}<small>{order.status}</small></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <TableEmpty>暂无下单遥测明细</TableEmpty>
      ) : telemetryData ? (
        telemetryData.orders.length ? (
          <div className="vl-table">
            <table>
              <thead>
                <tr>
                  <th>发送时刻</th>
                  <th>配对 · 角色</th>
                  <th className="num">领先触发 / 数量</th>
                  <th className="num">预期 / 限价 / 成交</th>
                  <th className="num">逆向滑点</th>
                  <th className="num">总耗时 (准备/请求)</th>
                  <th>通道与状态</th>
                </tr>
              </thead>
              <tbody>
                {telemetryData.orders.map(order => {
                  const total = order.totalMs ?? (order.confirmAt - order.sentAt);
                  return (
                    <tr key={`${order.pairKey}-${order.clientId}`}>
                      <td>{stampMsText(order.sentAt)}<small>#{order.clientId}</small></td>
                      <td><strong>{order.pairKey}</strong><small>{order.role} · {order.side === 'buy' ? '买' : '卖'}</small></td>
                      <td className="num">{order.leadMoveBps ? `${order.leadMoveBps.toFixed(1)} bps` : '—'}<small>{price(order.filledQty)} / {price(order.qty)}</small></td>
                      <td className="num">{price(order.expectedPrice)} / {price(order.limitPrice)}<small>成 {price(order.avgPrice)}</small></td>
                      <td className="num">{order.slippageBps === null ? '—' : `${order.slippageBps.toFixed(2)} bps`}</td>
                      <td className="num">{Math.round(total)} ms<small>{order.prepMs ?? '—'} / {order.httpMs ?? '—'} ms</small></td>
                      <td>{order.submitTransport ?? order.confirmSource}<small>{order.status}</small></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : <TableEmpty>近 {rangeLabel} 暂无下单遥测明细</TableEmpty>
      ) : (
        <TableEmpty>{telemetryLoading ? `正在加载近 ${rangeLabel} 遥测数据…` : telemetryFailure ? '遥测读取失败，稍后自动重试' : '暂无下单遥测明细'}</TableEmpty>
      )}
    </section>
  </>;
}
