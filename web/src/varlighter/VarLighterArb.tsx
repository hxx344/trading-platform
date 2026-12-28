// 自适应套利页签（#/varlighter/arb，docs/dexspread.md 第 37 节）：
// 基于 0xde2f5bdd 策略（双腿并发保护 IOC、0 挂单、资金费非对称倾斜、快回归过冲平仓、分档切片、growthMode 10× 费率拦截）
// 展示自适应实时参数、实盘切片/成交质量遥测与因果步进回测。
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { useListFilters } from '../shared/use-list-filters.ts';
import { ChevronDown, ChevronUp, LoaderCircle, Play, RotateCcw, Save, SlidersHorizontal } from 'lucide-react';
import { api } from '../api.ts';
import { dexCommand } from './dex-trade-requests.ts';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import type { ArbConfig } from '../../../src/varlighter/arb-adaptive.ts';
import type { ArbCandidateView, ArbSparkPoint, ArbView, BacktestView, StateView } from '../../../src/varlighter/views.ts';
import { ArbAdaptivePanel, ArbBacktestTraceChart, ArbMiniSpark } from './ArbAdaptivePanel.tsx';
import { mergeServerDraft, type DraftState } from './form-shared.ts';
import { Badge, EquityChart, Metric, useGuardedWrite, useWrite } from './parts.tsx';
import {
  ARB_INVENTORY_MODE_OPTIONS, ARB_L2_HEDGE_MODE_OPTIONS, ARB_OPEN_MODE_OPTIONS, ARB_PROFILE_OPTIONS, KUANGE_IO_XYZ_PRESET_NOTE,
  KUANGE_IO_XYZ_TIERS, KUANGE_LIVE_EXEC_PRESET, applyKuangeIoXyzPreset, arbCollapsedConflictCount, arbCollapsedErrorCount, arbConfigForm,
  arbFieldErrors, arbFundingCarryBpsPerHour, arbLimitConflicts, arbMinOrderFloorUsd, arbVisibleFields, computeKuangeLiveLimits,
  inspectKuangeAlignment, kuangeTierSpec, pairGrowthModeBadge, parseArbConfigForm, sameArbForm, sortArbCandidates,
  type ArbConfigForm, type ArbNumberField, type KuangeScaleTier,
} from './varlighter-arb-form.ts';
import { IDENTITY_LABELS, REGIME_LABELS, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS, VARLIGHTER_BASE, age, bps, pairModeBody, pairModeConfirmOptions, pairStrategyMode, percent, plain, settingsBody, signedUsd, usd, varLighterHref, venueShort } from './varlighter-form.ts';

const ARB_PATH = `${VARLIGHTER_BASE}/arb`;
const ARB_REFRESH_MS = 5_000;
const READ_TIMEOUT_MS = 15_000;

function parseArbView(raw: unknown): ArbView {
  const value = raw as ArbView | null;
  if (!value || typeof value !== 'object' || !value.config || !Array.isArray(value.candidates) || !value.summary) {
    throw new Error('自适应套利应答格式不对');
  }
  return value;
}

export function VarLighterArb({
  stateView,
  stateFailure,
  onStateChanged,
  onExpired,
}: {
  stateView?: StateView;
  stateFailure?: string | null;
  onStateChanged: () => Promise<void>;
  onExpired: () => void;
}) {
  const live = useLiveResource<ArbView>(ARB_PATH, { intervalMs: ARB_REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, parse: parseArbView, onExpired });
  const data = live.data;
  const write = useGuardedWrite();
  const modeWrite = useGuardedWrite();
  const comboWrite = useWrite();
  const [kuangeTier, setKuangeTier] = useState<KuangeScaleTier>('conservative');
  const [{ filter, query }, change] = useListFilters('dex.arb', { filter: ['selected', 'all', 'xyz'], query: '' });
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [advOpen, setAdvOpen] = useState(false);
  const [btSymbol, setBtSymbol] = useState('');
  const [btHours, setBtHours] = useState(72);
  const [btResult, setBtResult] = useState<{ symbol: string; view: BacktestView; config: ArbConfig } | null>(null);
  const [selectedVizKey, setSelectedVizKey] = useState('');
  const [hydratedSparks, setHydratedSparks] = useState<Record<string, ArbSparkPoint[]>>({});
  const arbTuningSig = data
    ? JSON.stringify([
        data.config,
        data.livePerTradeUsd,
        data.liveSlippageBps,
        data.candidates.map(c => `${c.key}:${c.a.growthMode ?? ''}:${c.b.growthMode ?? ''}:${c.feeRoundTripBps ?? ''}`),
      ])
    : '';
  useEffect(() => {
    setHydratedSparks({});
  }, [arbTuningSig]);
  const handleSparkHydrated = useCallback((sym: string, spark: ArbSparkPoint[]) => {
    setHydratedSparks(prev => ({ ...prev, [sym]: spark }));
  }, []);
  const vizPanelRef = useRef<HTMLDivElement | null>(null);
  const btWrite = useWrite();
  const stateViewRef = useRef(stateView);
  stateViewRef.current = stateView;
  const dataRef = useRef(data);
  dataRef.current = data;
  const formRef = useRef<ArbConfigForm | null>(null);

  const savedConfig = data?.config ?? null;
  const savedText = savedConfig ? JSON.stringify(arbConfigForm(savedConfig)) : '';
  const [formState, setFormState] = useState<DraftState<ArbConfigForm> | null>(() =>
    savedConfig ? { serverText: savedText, base: arbConfigForm(savedConfig), form: arbConfigForm(savedConfig), diverged: false } : null,
  );

  useEffect(() => {
    if (!savedConfig) return;
    const next = arbConfigForm(savedConfig);
    setFormState(prev => mergeServerDraft(prev, savedText, next, sameArbForm));
  }, [savedText, savedConfig]);

  useEffect(() => {
    if (!data?.candidates.length) {
      setBtSymbol('');
      return;
    }
    setBtSymbol(prev => {
      if (prev && data.candidates.some(c => c.key === prev)) return prev;
      return data.candidates[0]!.key;
    });
    setSelectedVizKey(prev => {
      if (prev && data.candidates.some(c => c.key === prev)) return prev;
      const activeFirst = data.config.enabled ? data.candidates.find(c => c.arbSelected && c.adaptive?.ready) : undefined;
      const activeAny = data.config.enabled ? data.candidates.find(c => c.arbSelected) : undefined;
      const preferred = activeFirst
        ?? activeAny
        ?? data.candidates.find(c => c.adaptive?.ready)
        ?? data.candidates[0]!;
      return preferred.key;
    });
  }, [data?.candidates, data?.config.enabled]);

  const errors = formState ? arbFieldErrors(formState.form) : {};
  const collapsedErrors = formState ? arbCollapsedErrorCount(errors, formState.form.profile) : 0;
  useEffect(() => {
    if (collapsedErrors > 0) setAdvOpen(true);
  }, [collapsedErrors]);

  if (!data || !formState) {
    return live.error
      ? <StatePanel kind="error" title="读取自适应套利失败" detail={live.error.message} />
      : <StatePanel kind="loading" title="加载自适应套利模块中…" />;
  }

  const { form, base } = formState;
  const setForm = (updater: (prev: ArbConfigForm) => ArbConfigForm) => {
    setFormState(prev => (prev ? { ...prev, form: updater(prev.form) } : prev));
  };
  const resetDraft = () => {
    setFormState(prev => (prev ? { ...prev, form: prev.base, diverged: false } : prev));
  };

  const dirty = !sameArbForm(form, base);
  const parsed = parseArbConfigForm(form);
  formRef.current = form;
  const isL2Band = form.profile === 'l2_band';
  const visible = arbVisibleFields(form, errors);
  const conflicts = arbLimitConflicts(form, {
    perTradeUsd: data.livePerTradeUsd,
    maxOpen: data.liveMaxOpen,
    slippageBps: data.liveSlippageBps,
  });
  const collapsedConflicts = arbCollapsedConflictCount(conflicts, form.profile);
  const collapsedFieldCount = visible.l2Tuning.length
    + visible.execution.length
    + visible.guardian.length
    + visible.legacy.length
    + 2
    + (visible.showL2HedgeMode ? 1 : 0)
    + (visible.showLegacyInventory ? 1 : 0);
  const advSummaryParts = [
    ...(visible.l2Tuning.length ? ['穿档与库存'] : []),
    '执行与档位',
    ...(visible.guardian.length ? ['保证金阈值'] : []),
    ...(visible.showLegacyInventory || visible.legacy.length ? ['旧版兼容'] : []),
  ];
  const activeSelectedCount = data.config.enabled ? data.candidates.filter(c => c.arbSelected).length : 0;
  const savedUnlinked = data.config.enabled ? data.candidates.filter(c => c.arbSelected && !c.liveSelected) : [];
  const dormantPairs = !data.config.enabled && data.config.pairs.length > 0 ? data.config.pairs : [];
  const sortedCandidates = sortArbCandidates(data.candidates, query, filter, data.config.enabled);
  const kuangeTierInfo = kuangeTierSpec(kuangeTier);
  const kuangeAlignment = inspectKuangeAlignment(data.config, data, kuangeTier);

  const saveConfig = () => {
    if (!parsed.ok || write.busyRef.current !== null) return;
    const submittedForm = formRef.current ?? form;
    void write.run(
      'save',
      async () => {
        const savedCfg = await dexCommand<ArbConfig>('arb-config', parsed.value, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
        await Promise.all([live.refresh(), onStateChanged()]).catch(() => {});
        return savedCfg;
      },
      savedCfg => {
        const nextBase = arbConfigForm(savedCfg), nextText = JSON.stringify(nextBase);
        setFormState(prev => {
          if (!prev) return { serverText: nextText, base: nextBase, form: nextBase, diverged: false };
          const editedInFlight = !sameArbForm(prev.form, submittedForm);
          return { serverText: nextText, base: nextBase, form: editedInFlight ? prev.form : nextBase, diverged: false };
        });
        setHydratedSparks({});
        return `自适应套利参数已保存（${savedCfg.enabled ? `当前运行 ${savedCfg.pairs.length} 对` : '当前未启用任何配对'}）`;
      },
    );
  };

  const syncKuangePreset = () => {
    if (write.busyRef.current !== null) return;
    const snapData = dataRef.current;
    if (!snapData) return;
    const preSyncDraft = formRef.current ?? form;
    // 以服务端基准配置（而非本地未保存草稿）应用宽哥预设，确保未保存的保证金守卫草稿不会被静默落盘或阻断同步
    const presetForm = applyKuangeIoXyzPreset(arbConfigForm(snapData.config), kuangeTier);
    const parsedPreset = parseArbConfigForm(presetForm);
    if (!parsedPreset.ok) {
      setAdvOpen(true);
      void write.dialog.alert(`无法同步宽哥预设：${parsedPreset.error}。请先修正服务端异常配置后再试。`, { title: '参数校验未通过', tone: 'warning' });
      return;
    }
    const snapKeyOf = (view: ArbView) => JSON.stringify({
      config: view.config,
      livePerTradeUsd: view.livePerTradeUsd,
      liveMaxOpen: view.liveMaxOpen ?? null,
      liveSlippageBps: view.liveSlippageBps,
      liveExec: view.liveExec ?? null,
    });
    const preConfirmSnap = snapKeyOf(snapData);
    const diffSummary = kuangeAlignment.diffs.length
      ? kuangeAlignment.diffs.map(item => `· ${item.label}：${item.current} → ${item.target}`).join('\n')
      : kuangeAlignment.unknownExecFields.length
        ? `· 将核对并写入实盘执行项（${kuangeAlignment.unknownExecFields.join('、')}）`
        : '· 当前已与该档位对齐，确认后将重新核对并原子落盘。';
    const draftHint = dirty ? '\n\n注意：当前表单有未保存编辑，确认后将以服务端基准叠加宽哥实盘参数并立即保存。' : '';
    const message = [
      `将一次性原子同步「自适应策略」与「实盘限额 / 执行」为宽哥实盘同款（${kuangeTierInfo.label}）：`,
      diffSummary,
      '',
      '保持不变：实盘总开关、配对白名单、当日亏损上限、杠杆倍率与保证金守卫设置（实盘上限仅抬升不调低）。',
    ].join('\n') + draftHint;
    void write.confirmAndRun({
      key: 'kuange-sync',
      confirm: { title: `一键同步宽哥实盘（${kuangeTierInfo.shortLabel}）`, message, confirmLabel: '确认同步并保存', tone: 'default' },
      afterConfirm: () => {
        if (write.busyRef.current !== null) return false;
        const latest = dataRef.current;
        if (!latest) return false;
        if (snapKeyOf(latest) !== preConfirmSnap) {
          void write.dialog.alert('确认期间自适应配置或实盘参数已变化，请核对最新差异后再同步', { title: '状态已变更', tone: 'warning' });
          return false;
        }
        return true;
      },
      send: async () => {
        const curData = dataRef.current!;
        const freshLimits = computeKuangeLiveLimits(
          { perTradeUsd: curData.livePerTradeUsd, maxOpen: curData.liveMaxOpen, slippageBps: curData.liveSlippageBps },
          kuangeTier,
        );
        const savedCfg = await dexCommand<ArbConfig>(
          'arb-config',
          { ...parsedPreset.value, syncLive: { limits: freshLimits, exec: { ...KUANGE_LIVE_EXEC_PRESET } } },
          VARLIGHTER_AGENT_CHECK_TIMEOUT_MS,
        );
        await Promise.all([live.refresh(), onStateChanged()]).catch(() => {});
        return savedCfg;
      },
      done: savedCfg => {
        const nextBase = arbConfigForm(savedCfg), nextText = JSON.stringify(nextBase);
        setFormState(prev => {
          if (!prev) return { serverText: nextText, base: nextBase, form: nextBase, diverged: false };
          const editedInFlight = !sameArbForm(prev.form, preSyncDraft);
          if (!editedInFlight) return { serverText: nextText, base: nextBase, form: nextBase, diverged: false };
          return { serverText: nextText, base: nextBase, form: prev.form, diverged: !sameArbForm(prev.form, nextBase) };
        });
        setHydratedSparks({});
        return `已一键同步宽哥实盘参数（${kuangeTierInfo.label}）：双腿并发保护 IOC、L2 穿档滚动及实盘限额 / 执行已原子落盘`;
      },
    });
  };

  const changePairMode = (row: ArbCandidateView, targetMode: 'adaptive' | 'off') => {
    if (modeWrite.busyRef.current !== null) return;
    const currentMode = pairStrategyMode({ enabled: row.strategyEnabled, arb: dataRef.current?.config.enabled && row.arbSelected });
    const label = `${row.symbol}（${venueShort(row.a.venue)}↔${venueShort(row.b.venue)}）`;
    const baseRevision = dataRef.current?.settingsRevision ?? stateViewRef.current?.settings.revision;
    const liveOnBefore = dataRef.current?.liveOn ?? false;
    const confirmOpts = pairModeConfirmOptions({
      label, targetMode, currentMode, varPair: false,
      identity: row.identity, eligible: row.eligible, liveOn: liveOnBefore, wasInLive: row.liveSelected,
    });
    void modeWrite.confirmAndRun({
      key: `mode:${row.key}`,
      confirm: confirmOpts ? { message: confirmOpts.message, title: confirmOpts.title, confirmLabel: confirmOpts.confirmLabel, tone: confirmOpts.tone } : undefined,
      afterConfirm: () => {
        if ((dataRef.current?.liveOn ?? false) === liveOnBefore) return true;
        void modeWrite.dialog.alert('实盘总开关状态在确认期间已变化，请核对后再试', { title: '状态已变更', tone: 'warning' });
        return false;
      },
      send: async () => {
        await dexCommand('pair-mode', pairModeBody(row.key, targetMode, { confirmSpec: confirmOpts?.confirmSpec, revision: baseRevision }), VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
        await Promise.all([live.refresh(), onStateChanged()]).catch(() => {});
      },
      done: () => targetMode === 'adaptive' ? `${label} 已启用自适应套利并同步实盘白名单` : `${label} 已停用并移出实盘白名单`,
    });
  };

  const clearDormantPairs = () => {
    if (modeWrite.busyRef.current !== null) return;
    void modeWrite.run(
      'clear-dormant',
      async () => {
        await dexCommand('arb-config', { enabled: false, pairs: [] }, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
        await Promise.all([live.refresh(), onStateChanged()]).catch(() => {});
      },
      () => '已清理旧版未启用的自适应配对列表',
    );
  };

  const renderArbField = (field: ArbNumberField, showConflict = false) => {
    const err = errors[field.key];
    const conflict = showConflict ? conflicts[field.key] : undefined;
    return (
      <label className="vl-field" key={field.key}>
        <span>{field.label}（{field.unit}）</span>
        <input
          inputMode={field.min < 0 ? 'text' : 'decimal'}
          aria-invalid={err ? true : undefined}
          value={form[field.key]}
          onChange={e => setForm(v => ({ ...v, [field.key]: e.target.value }))}
        />
        <small className={err || conflict ? 'vl-warn' : undefined}>{err ?? conflict ?? field.hint}</small>
      </label>
    );
  };

  const enableXyzCombo = (combosToAdd: ('xyz|entropy' | 'rh|xyz')[] = ['xyz|entropy']) => {
    const currentState = stateViewRef.current;
    if (!currentState) return;
    const nextCombos = [...new Set([...currentState.settings.combos, ...combosToAdd])] as typeof currentState.settings.combos;
    void comboWrite.run(
      'combo',
      async () => {
        const latestState = stateViewRef.current;
        if (!latestState) return;
        await dexCommand('settings', settingsBody(latestState.settings, { combos: nextCombos }));
        await Promise.all([live.refresh(), onStateChanged()]).catch(() => {});
      },
      () => `已开启 ${combosToAdd.join(' / ')} 自动配对组合`,
    );
  };

  const runBacktest = (targetSymbol: string) => {
    if (!targetSymbol || !parsed.ok) return;
    const submittedConfig: ArbConfig = { ...parsed.value, enabled: true, pairs: [targetSymbol] };
    setBtSymbol(targetSymbol);
    void btWrite.run(
      'backtest',
      () => api<BacktestView>(`${ARB_PATH}/backtest`, { body: { symbol: targetSymbol, hours: btHours, config: submittedConfig }, timeoutMs: 125_000 }),
      result => {
        setBtResult({ symbol: targetSymbol, view: result, config: submittedConfig });
        return `已完成 ${targetSymbol} 近 ${btHours} 小时因果步进自适应回测（${result.summary.trades} 笔）`;
      },
    );
  };

  const summary = data.summary;

  return <>
    {live.error ? <p className="vl-note err" role="status">刷新失败：{live.error.message}</p> : null}

    {!data.xyzComboEnabled ? (
      <Callout tone="info">
        尚未开启 <strong>XYZ</strong> 自动配对组合（<code>XYZ ↔ Entropy</code> / <code>RH ↔ XYZ</code>），启用后会自动拉取 Hyperliquid HIP-3 <code>xyz</code> 目录与盘口。
        <div className="vl-live-inline">
          <button
            type="button"
            className="button primary"
            disabled={comboWrite.busy !== null || !stateView}
            title={comboWrite.busy !== null ? '自动配对组合切换中，请稍候' : !stateView ? (stateFailure ? `设置状态加载失败：${stateFailure}` : '正在同步设置状态，请稍候') : undefined}
            onClick={() => enableXyzCombo(['xyz|entropy'])}
          >
            {comboWrite.busy === 'combo' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
            开启 XYZ ↔ Entropy 组合
          </button>
          <button
            type="button"
            className="button secondary"
            disabled={comboWrite.busy !== null || !stateView}
            title={comboWrite.busy !== null ? '自动配对组合切换中，请稍候' : !stateView ? (stateFailure ? `设置状态加载失败：${stateFailure}` : '正在同步设置状态，请稍候') : undefined}
            onClick={() => enableXyzCombo(['rh|xyz'])}
          >
            开启 RH ↔ XYZ 组合
          </button>
          {!stateView ? (
            <span className={stateFailure ? 'vl-down' : 'muted'}>
              {stateFailure ? `设置状态加载失败：${stateFailure}` : '正在同步设置状态…'}
              {stateFailure ? <> <button type="button" className="vl-inline-link" onClick={() => void onStateChanged()}>重试</button></> : null}
            </span>
          ) : null}
          {comboWrite.message ? <span className={comboWrite.message.tone === 'error' ? 'vl-down' : 'muted'}>{comboWrite.message.text}</span> : null}
        </div>
      </Callout>
    ) : null}

    {data.guardian && data.guardian.activeVenues.length > 0 ? (
      <section className="panel vl-guardian-panel" aria-label="跨所保证金守卫状态">
        <div className="panel-heading">
          <h2>
            跨所保证金使用率
            <Badge tone={!data.guardian.enabled ? '' : data.guardian.blockedVenues.length > 0 ? 'bad' : 'ok'}>
              {!data.guardian.enabled ? '守卫未开启' : data.guardian.blockedVenues.length > 0 ? `已拦新开（${data.guardian.blockedVenues.map(v => data.venueNames[v]).join('、')}）` : '监控正常'}
            </Badge>
          </h2>
          <span className="muted">
            触发 ≥ {data.guardian.triggerPct}% · 恢复 ≤ {data.guardian.recoverPct}% · 巡检 {data.guardian.intervalSec}s
            {data.guardian.lastCheckAt ? ` · 上次 ${age(data.guardian.lastCheckAt, data.now)}` : ''}
          </span>
        </div>
        <div className="vl-guardian-grid">
          {data.guardian.activeVenues.map(item => {
            const pct = item.usagePct === null ? 0 : Math.max(0, Math.min(100, item.usagePct));
            const toneColor = item.status === 'triggered' ? 'var(--error)' : item.status === 'stale' ? 'var(--warning)' : 'var(--emerald)';
            return (
              <div key={item.venue} className="vl-guardian-card">
                <div className="vl-guardian-head">
                  <strong>{item.name}{item.sharedWith ? <small>（共用 {data.venueNames[item.sharedWith]}）</small> : null}</strong>
                  <span className="vl-mono">
                    {item.usagePct === null ? '—' : `${plain(item.usagePct, 1)}%`}
                    {' '}
                    <Badge tone={item.status === 'triggered' ? 'bad' : item.status === 'stale' ? 'warn' : 'ok'}>
                      {item.status === 'triggered' ? '触发减仓' : item.status === 'stale' ? '快照异常' : '正常'}
                    </Badge>
                  </span>
                </div>
                <svg className="vl-guardian-bar" viewBox="0 0 100 6" height="6" preserveAspectRatio="none" aria-hidden="true">
                  <rect x="0" y="0" width="100" height="6" rx="3" fill="var(--surface-4)" />
                  <rect x="0" y="0" width={pct.toFixed(1)} height="6" rx="3" fill={toneColor} />
                </svg>
                <small className="muted">
                  权益 {usd(item.equityUsd, 0)} · 可用 {usd(item.availableUsd, 0)}{item.error ? ` · ${item.error}` : ''}
                </small>
              </div>
            );
          })}
        </div>
        {data.guardian.recentEvents.length > 0 ? (
          <p className="vl-note">最近守卫审计：{data.guardian.recentEvents[0]!.note}</p>
        ) : null}
      </section>
    ) : null}

    {data.liveHalt ? (
      <Callout tone="error">实盘已停止，不会开新仓：{data.liveHalt}。请前往 <a href={varLighterHref('ready')}>实盘</a> 核对后恢复。</Callout>
    ) : null}

    {data.config.enabled && !data.liveOn ? (
      <Callout tone="warning">已有 {activeSelectedCount} 个自适应配对处于运行中，但全局「实盘总开关」关闭，目前仅计算参数与观察信号。请前往 <a href={varLighterHref('ready')}>实盘</a> 打开实盘总开关。</Callout>
    ) : null}

    {savedUnlinked.length ? (
      <Callout tone="warning">
        检测到旧版遗留配置：有 {savedUnlinked.length} 个自适应配对尚未加入实盘白名单（{savedUnlinked.map(item => item.symbol).join('、')}）。请在下方点击「纳入实盘」或在 <a href={varLighterHref('overview')}>总览</a> 重新切换。
      </Callout>
    ) : null}

    {dormantPairs.length ? (
      <Callout tone="info">
        检测到旧版停用前保留的 {dormantPairs.length} 个历史自适应配对（当前未启用、不会开仓）。
        <div className="vl-live-inline">
          <button type="button" className="button secondary" disabled={modeWrite.busy !== null} onClick={clearDormantPairs}>清理旧历史列表</button>
        </div>
      </Callout>
    ) : null}

    {data.hlSharedMargin ? (
      <Callout tone="info">Hyperliquid 账户处于 <strong>unifiedAccount</strong>：XYZ 与 Entropy 共用同一 USDC 保证金池，单次双腿开仓按 2× 名义 ÷ 杠杆校验共享可用余额；账户资产总计已自动去重。</Callout>
    ) : null}

    <section className="vl-metrics" aria-label="自适应套利概览">
      <Metric
        label="已入选 / 就绪配对"
        value={`${summary.selectedPairs} / ${summary.readyPairs}`}
        foot={`${data.config.profile === 'l2_band' ? '宽哥 L2 穿档' : data.config.profile === 'thin_edge' ? '旧版薄边际' : '旧版标准'} · ${data.config.openMode === 'parallel_ioc' ? '并发 IOC' : '顺序对冲'} · 生效单笔 ${usd(Math.min(data.config.clipUsd, data.livePerTradeUsd), 0)}${data.config.clipUsd > data.livePerTradeUsd ? `（受实盘 ${usd(data.livePerTradeUsd, 0)} 截断）` : ''}`}
      />
      <Metric
        label="自适应在持切片"
        value={`${summary.openPositions} 笔 · ${usd(summary.openNotionalUsd, 0)}`}
        foot={data.config.profile === 'l2_band'
          ? `连续净仓上限 ${usd(data.config.maxPairNotionalUsd, 0)}${data.liveMaxOpen !== undefined ? ` · 实盘并发配对 ≤ ${data.liveMaxOpen} 对` : ''}`
          : `单配对上限 ${data.config.maxClipsPerPair} 笔 / ${usd(data.config.maxPairNotionalUsd, 0)}${data.liveMaxOpen !== undefined ? ` · 实盘同时 ≤ ${data.liveMaxOpen} 笔` : ''}`}
      />
      <Metric
        label="自适应净盈亏（今日 / 近 400 笔）"
        value={`${signedUsd(summary.todayNetUsd)} / ${signedUsd(summary.totalNetUsd)}`}
        tone={summary.totalNetUsd > 0 ? 'up' : summary.totalNetUsd < 0 ? 'down' : ''}
        foot={`${summary.trades} 笔已平 · 胜率 ${summary.trades ? percent(summary.wins / summary.trades) : '—'}`}
      />
      <Metric
        label="近 24h 执行遥测"
        value={`成交 ${percent(summary.fillRate, 0)} · 单腿 ${percent(summary.singleLegRate, 0)}`}
        tone={summary.singleLegRate !== null && summary.singleLegRate > 0.15 ? 'warn' : ''}
        foot={`EWMA 逆向滑点 ${summary.ewmaSlippageBps === null ? '—' : `${plain(summary.ewmaSlippageBps, 2)} bps`}`}
      />
    </section>

    <section className="panel" aria-label="自适应策略参数">
      <div className="panel-heading">
        <h2><SlidersHorizontal size={15} aria-hidden="true" /> 策略参数</h2>
        <span className="muted">
          {isL2Band
            ? '宽哥 L2 穿档模式（按双边盘口动态算量、纯双轨对侧减仓/翻仓、24/7 连续滚动）'
            : form.profile === 'thin_edge'
              ? '旧版薄边际档位（建议切换为宽哥 L2 穿档模式）'
              : '旧版标准档位（建议切换为宽哥 L2 穿档模式）'}
        </span>
      </div>

      <div className="vl-arb-kuange" aria-label="宽哥实盘 1:1 预设同步">
        <div className="vl-arb-kuange-head">
          <div className="vl-arb-kuange-status">
            <strong>宽哥实盘 1:1 预设</strong>
            {kuangeAlignment.aligned ? (
              <Badge tone="ok">已与宽哥实盘对齐</Badge>
            ) : kuangeAlignment.diffs.length > 0 ? (
              <Badge tone="warn">存在 {kuangeAlignment.diffs.length} 项差异</Badge>
            ) : (
              <Badge tone="info">旧服务端未返回执行摘要</Badge>
            )}
          </div>
          <div className="vl-arb-kuange-actions">
            <div className="vl-seg" role="group" aria-label="宽哥预设仓位档位">
              {KUANGE_IO_XYZ_TIERS.map(item => (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={kuangeTier === item.id}
                  disabled={write.busy !== null}
                  onClick={() => setKuangeTier(item.id)}
                >
                  {item.id === 'conservative' ? `保守起步 ${item.shortLabel}` : `原版大仓 ${item.shortLabel}`}
                </button>
              ))}
            </div>
            <button
              type="button"
              className={kuangeAlignment.aligned ? 'button secondary' : 'button primary'}
              disabled={write.busy !== null}
              title={write.busy !== null ? '参数提交中，请稍候' : undefined}
              onClick={syncKuangePreset}
            >
              {write.busy === 'kuange-sync' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : null}
              一键同步宽哥实盘参数
            </button>
          </div>
        </div>
        <small className="muted">
          {kuangeAlignment.diffs.length > 0 ? (
            <>
              待同步项：{kuangeAlignment.diffs.slice(0, 5).map(item => `${item.label}（${item.current} → ${item.target}）`).join(' · ')}
              {kuangeAlignment.diffs.length > 5 ? ` 等共 ${kuangeAlignment.diffs.length} 项` : ''}
            </>
          ) : kuangeAlignment.unknownExecFields.length > 0 ? (
            <>后端未提供实盘执行摘要（{kuangeAlignment.unknownExecFields.join('、')}），请确认后端已升级且实盘模块就绪后再核对</>
          ) : (
            KUANGE_IO_XYZ_PRESET_NOTE
          )}
        </small>
      </div>

      {!isL2Band ? (
        <div className="vl-arb-banner">
          <Callout tone="info">
            当前使用旧版<strong>{form.profile === 'thin_edge' ? '薄边际' : '标准'}</strong>档位，原配置已完整保留不会静默改动。点击上方「一键同步宽哥实盘参数」即可原子切换至宽哥实盘 L2 并发 IOC 模式并同步实盘限额与执行参数。
          </Callout>
        </div>
      ) : null}

      <div className="vl-arb-toggles">
        <span className="vl-arb-mode">
          <Badge tone={activeSelectedCount > 0 ? 'info' : ''}>{activeSelectedCount > 0 ? `已启用 ${activeSelectedCount} 对` : '暂无启用配对'}</Badge>
          <small>在 <a href={varLighterHref('overview')}>总览</a> 将双行情流配对设为「自适应」即可启停，实盘白名单自动同步</small>
        </span>
      </div>

      {Object.keys(conflicts).length ? (
        <div className="vl-actions vl-pause">
          <Callout tone="warning" role="status">
            部分配置超出 <a href={varLighterHref('ready')}>实盘限额</a>（单笔 ≤ {usd(data.livePerTradeUsd, 0)}、同时 ≤ {data.liveMaxOpen ?? '—'} 笔、保护 {data.liveSlippageBps} bps），开仓与发单时会自动按实盘限额截断。
          </Callout>
        </div>
      ) : null}

      <div className="vl-arb-grid">{visible.primary.map(field => renderArbField(field, true))}</div>

      <div className="vl-arb-guards">
        <label className="vl-live-checkrow">
          <input
            type="checkbox"
            checked={form.requireGrowthMode}
            onChange={e => setForm(v => ({ ...v, requireGrowthMode: e.target.checked }))}
          />
          <span>拦截非 growthMode 10× 费率合约（如 GOLD 等未开减费标的）</span>
        </label>
        <label className="vl-live-checkrow">
          <input
            type="checkbox"
            checked={form.guardianEnabled}
            onChange={e => setForm(v => ({ ...v, guardianEnabled: e.target.checked }))}
          />
          <span>
            启用跨所保证金守卫
            <small className="muted">（触发 ≥ {form.guardianTriggerPct || '—'}% · 恢复 ≤ {form.guardianRecoverPct || '—'}% · {form.guardianIntervalSec || '—'}s，高级参数可调）</small>
          </span>
        </label>
        {visible.showL2PreSendGuard ? (
          <label className="vl-live-checkrow">
            <input
              type="checkbox"
              checked={form.l2PreSendGuard}
              onChange={e => setForm(v => ({ ...v, l2PreSendGuard: e.target.checked }))}
            />
            <span>
              发包前二次实时价差保护
              <small className="muted">（l2PreSendGuard：开启则排队价差塌缩时拦截；关闭则对齐宽哥纯 L2 计划直发，仍保留盘口限价 / growthMode / 余额与保证金守卫）</small>
            </span>
          </label>
        ) : null}
      </div>

      <details className="vl-help vl-arb-adv" open={advOpen} onToggle={e => setAdvOpen(e.currentTarget.open)}>
        <summary>
          高级参数（{collapsedFieldCount} 项：{advSummaryParts.join('、')}，通常保持默认即可）
          {collapsedErrors > 0 ? <span className="vl-warn"> · {collapsedErrors} 项格式错误</span> : null}
          {collapsedConflicts > 0 ? <span className="vl-warn"> · {collapsedConflicts} 项受实盘限额截断</span> : null}
        </summary>

        {visible.l2Tuning.length ? (
          <div className="vl-arb-adv-group">
            <h3 className="vl-arb-adv-title">穿档与库存微调</h3>
            <div className="vl-arb-grid">{visible.l2Tuning.map(field => renderArbField(field, true))}</div>
          </div>
        ) : null}

        <div className="vl-arb-adv-group">
          <h3 className="vl-arb-adv-title">执行与档位</h3>
          <div className="vl-arb-toggles">
            <label className="vl-arb-mode">
              <span>策略档位</span>
              <select
                value={form.profile}
                onChange={e => {
                  const nextProfile = e.target.value as ArbConfigForm['profile'];
                  setForm(v => ({
                    ...v,
                    profile: nextProfile,
                    ...(nextProfile === 'l2_band' && v.profile !== 'l2_band' ? { inventoryMode: 'rolling', l2HedgeMode: 'wide_ioc', l2PreSendGuard: true } : {}),
                  }));
                }}
              >
                {ARB_PROFILE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
            </label>
            <label className="vl-arb-mode">
              <span>开仓执行方式</span>
              <select value={form.openMode} onChange={e => setForm(v => ({ ...v, openMode: e.target.value as ArbConfig['openMode'] }))}>
                {ARB_OPEN_MODE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
              </select>
              {form.openMode === 'sequential' ? <small>沿用实盘准备的第一腿滑点（{data.liveOpenLegASlippageBps ?? 2} bps）与{isL2Band && form.l2HedgeMode === 'wide_ioc' ? '第二腿宽滑点 IOC（25–50 bps）' : `第二腿限价保护（${data.liveSlippageBps} bps）`}</small> : <small>{isL2Band ? '同钱包 placeBatch 双腿并发保护 IOC（按轨道+滑点上界控制，不再随低成交率盲目加宽）' : null}</small>}
            </label>
            {visible.showL2HedgeMode ? (
              <label className="vl-arb-mode">
                <span>顺序开仓对冲策略</span>
                <select value={form.l2HedgeMode} onChange={e => setForm(v => ({ ...v, l2HedgeMode: e.target.value as ArbConfigForm['l2HedgeMode'] }))}>
                  {ARB_L2_HEDGE_MODE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                </select>
                <small>宽哥实盘 99.4% 用顺序模式 + wide_ioc：先发 io 紧限价，成交后 xyz 宽滑点一次吃齐不回补 io</small>
              </label>
            ) : null}
          </div>
          <div className="vl-arb-grid">{visible.execution.map(field => renderArbField(field, true))}</div>
        </div>

        {visible.guardian.length ? (
          <div className="vl-arb-adv-group">
            <h3 className="vl-arb-adv-title">跨所保证金守卫阈值</h3>
            <div className="vl-arb-grid">{visible.guardian.map(field => renderArbField(field))}</div>
          </div>
        ) : null}

        {visible.showLegacyInventory || visible.legacy.length ? (
          <div className="vl-arb-adv-group">
            <h3 className="vl-arb-adv-title">旧版档位兼容参数</h3>
            {visible.showLegacyInventory ? (
              <div className="vl-arb-toggles">
                <label className="vl-arb-mode">
                  <span>库存模式</span>
                  <select
                    value={form.inventoryMode}
                    onChange={e => setForm(v => ({ ...v, inventoryMode: e.target.value as ArbConfigForm['inventoryMode'] }))}
                  >
                    {ARB_INVENTORY_MODE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
                  </select>
                </label>
              </div>
            ) : null}
            {visible.legacy.length ? <div className="vl-arb-grid">{visible.legacy.map(field => renderArbField(field))}</div> : null}
          </div>
        ) : null}
      </details>

      {formState.diverged ? (
        <Callout tone="warning" role="status">
          服务端配置已更新，当前保留了你未保存的编辑。
          <button type="button" className="button secondary" onClick={resetDraft}>放弃草稿</button>
        </Callout>
      ) : null}

      <div className="vl-actions">
        <button
          type="button"
          className="button primary"
          disabled={!parsed.ok || !dirty || write.busy !== null}
          title={write.busy !== null ? '策略参数保存中，请稍候' : !parsed.ok ? parsed.error : !dirty ? '策略参数尚无未保存的修改' : undefined}
          onClick={saveConfig}
        >
          {write.busy === 'save' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
          {dirty ? '保存策略参数' : '参数已同步'}
        </button>
        {dirty ? (
          <button type="button" className="button secondary" disabled={write.busy !== null} onClick={resetDraft}>
            <RotateCcw size={14} aria-hidden="true" /> 恢复服务端值
          </button>
        ) : null}
        {!parsed.ok ? <Callout tone="warning" role="status">{parsed.error}</Callout> : null}
        {write.message ? <Callout tone={write.message.tone}>{write.message.text}</Callout> : null}
      </div>
    </section>

    <div ref={vizPanelRef}>
      <ArbAdaptivePanel
        candidates={data.candidates}
        selectedKey={selectedVizKey}
        onSelectKey={setSelectedVizKey}
        config={data.config}
        livePerTradeUsd={data.livePerTradeUsd}
        liveSlippageBps={data.liveSlippageBps}
        regimeNames={data.regimeNames}
        arbEnabled={data.config.enabled}
        onExpired={onExpired}
        onSparkHydrated={handleSparkHydrated}
      />
    </div>

    <section className="panel" aria-label="自适应配对面板">
      <div className="panel-heading">
        <h2>自适应配对</h2>
        <span className="muted">默认仅看已启用自适应套利的配对；可切「全部候选」预览参数或回测，主选币入口在 <a href={varLighterHref('overview')}>总览</a></span>
      </div>
      <div className="vl-toolbar">
        <div className="vl-seg" role="group" aria-label="配对筛选">
          <button type="button" aria-pressed={filter === 'selected'} onClick={() => change({ filter: 'selected' })}>已启用自适应（{activeSelectedCount}）</button>
          <button type="button" aria-pressed={filter === 'all'} onClick={() => change({ filter: 'all' })}>全部候选（{data.candidates.length}）</button>
          <button type="button" aria-pressed={filter === 'xyz'} onClick={() => change({ filter: 'xyz' })}>含 XYZ</button>
        </div>
        <label>搜索<input type="search" value={query} onChange={e => change({ query: e.target.value })} placeholder="代码 / 名称" /></label>
        <span className="grow" />
        <span className="muted">{sortedCandidates.length} / {data.candidates.length}</span>
      </div>
      {modeWrite.message ? <div className="vl-actions vl-pause"><Callout tone={modeWrite.message.tone}>{modeWrite.message.text}</Callout></div> : null}

      {sortedCandidates.length ? (
        <div className="vl-table vl-arb-cand-table">
          <table>
            <thead>
              <tr>
                <th>标的 · 两腿</th>
                <th className="num">当前偏离 / 基线</th>
                <th className="num">自适应入场 · 出场</th>
                <th className="num">IOC 滑点 · 切片</th>
                <th className="num">资金费差 / 倾斜</th>
                <th>在持 / 遥测 / 状态</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {sortedCandidates.map(row => {
                const activeArb = data.config.enabled && row.arbSelected;
                const adapt = row.adaptive;
                const carry = arbFundingCarryBpsPerHour(row.aFundingHourly, row.bFundingHourly);
                const growthBadge = pairGrowthModeBadge(row.a, row.b);
                const isExpanded = expandedKey === row.key;
                const isInspected = selectedVizKey === row.key;
                const rowWithSpark = (!row.spark || row.spark.length < 2) && hydratedSparks[row.key]?.length
                  ? { ...row, spark: hydratedSparks[row.key] }
                  : row;
                const statusBadge = !adapt
                  ? <Badge>计算中</Badge>
                  : adapt.ready
                    ? <Badge tone="ok">就绪</Badge>
                    : <Badge tone={adapt.blockedReason?.includes('growthMode') ? 'bad' : 'warn'}>受阻</Badge>;
                return (
                  <Fragment key={row.key}>
                    <tr className={activeArb ? 'vl-hit' : undefined}>
                      <td>
                        <span className="vl-symbol">{row.symbol}</span>
                        <Badge>{venueShort(row.a.venue)}↔{venueShort(row.b.venue)}</Badge>
                        {activeArb ? <Badge tone="info">运行中</Badge> : row.strategyEnabled ? <Badge>普通策略</Badge> : null}
                        {growthBadge ? <Badge tone={growthBadge.tone}>{growthBadge.text}</Badge> : null}
                        {!row.eligible ? <Badge tone="warn">{IDENTITY_LABELS[row.identity]}</Badge> : null}
                        <small>{row.kindName} · {REGIME_LABELS[row.regime]}{activeArb ? (row.liveSelected ? ' · 已入实盘' : ' · 未入实盘') : ''}</small>
                      </td>
                      <td className="num">
                        {bps(row.richDeviation)} / {bps(row.cheapDeviation)}
                        <small>
                          {row.baseline ? `基线 ${bps(row.baseline.median)} · 成本 ${plain(row.bookCostBps)}+${plain(row.feeRoundTripBps)}` : '基线未就绪'}
                          {row.sampleAt ? ` · ${age(row.sampleAt, data.now)}` : ''}
                        </small>
                      </td>
                      <td className="num">
                        {adapt ? `${plain(adapt.entryBpsRich)} / ${plain(adapt.entryBpsCheap)}` : '—'}
                        <small>
                          {adapt
                            ? data.config.profile === 'l2_band'
                              ? '纯双轨 · 仅对侧轨道减仓/翻仓'
                              : `出场 ${bps(adapt.exitBpsRich)} / ${bps(adapt.exitBpsCheap)} · 止损 ${plain(adapt.stopBps, 0)}`
                            : '—'}
                        </small>
                        <ArbMiniSpark row={rowWithSpark} />
                      </td>
                      <td className="num">
                        {data.config.openMode === 'sequential' ? '顺序（实盘配置）' : adapt ? `${plain(adapt.iocSlippageBps)} bps` : '—'}
                        <small>{adapt ? `${usd(adapt.clipUsd, 0)} USD · 底 ${arbMinOrderFloorUsd(row.a.minQuote, row.b.minQuote, data.config)}` : '—'}</small>
                      </td>
                      <td className="num">
                        {carry === null ? '—' : `${carry >= 0 ? '+' : ''}${plain(carry, 2)}/h`}
                        <small>
                          {adapt?.breakdown ? `倾斜 ${bps(adapt.breakdown.fundingTiltRichBps)} / ${bps(adapt.breakdown.fundingTiltCheapBps)}` : '—'}
                        </small>
                      </td>
                      <td className="wrap">
                        <div>
                          {statusBadge}{' '}
                          <span>{data.config.profile === 'l2_band' ? `${row.openClips} 笔` : `${row.openClips}/${data.config.maxClipsPerPair} 笔`}</span>
                          {row.openClips > 0 ? (
                            <small>
                              名义 {usd(row.openNotionalUsd, 0)}
                              {data.config.profile === 'l2_band' && row.invAddBps !== undefined && row.invAddBps > 0 ? ` · 库存加价 +${plain(row.invAddBps, 1)} bps` : ''}
                            </small>
                          ) : null}
                        </div>
                        <small className={(adapt && !adapt.ready) || (activeArb && !row.liveSelected) ? 'vl-warn' : undefined}>
                          {!adapt
                            ? '后台预热参数中…'
                            : !adapt.ready
                              ? adapt.blockedReason
                              : activeArb && !row.liveSelected
                                ? '尚未纳入实盘白名单（点「纳入实盘」同步）'
                                : row.gate?.blocker
                                  ? row.gate.blocker
                                  : row.telemetry.sentCount > 0
                                    ? `24h 成交 ${percent(row.telemetry.fillRate, 0)} · 单腿 ${percent(row.telemetry.singleLegRate, 0)}`
                                    : '就绪，等待价差越线'}
                        </small>
                      </td>
                      <td>
                        <div className="vl-actions">
                          {activeArb && !row.liveSelected ? (
                            <button
                              type="button"
                              className="button primary"
                              disabled={modeWrite.busy !== null}
                              title={modeWrite.busy !== null ? '配对模式更新中，请稍候' : undefined}
                              onClick={() => void changePairMode(row, 'adaptive')}
                            >
                              纳入实盘
                            </button>
                          ) : null}
                          <button
                            type="button"
                            className="button secondary"
                            disabled={modeWrite.busy !== null}
                            title={modeWrite.busy !== null ? '配对模式更新中，请稍候' : undefined}
                            onClick={() => void changePairMode(row, activeArb ? 'off' : 'adaptive')}
                          >
                            {activeArb ? '停用' : '启用自适应'}
                          </button>
                          <button
                            type="button"
                            className={`button ${isInspected ? 'primary' : 'secondary'}`}
                            onClick={() => {
                              setSelectedVizKey(row.key);
                              vizPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                            }}
                          >
                            演化
                          </button>
                          <button type="button" className="button secondary" onClick={() => setExpandedKey(isExpanded ? null : row.key)}>
                            {isExpanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />} 明细
                          </button>
                          <button
                            type="button"
                            className="button secondary"
                            disabled={!parsed.ok || btWrite.busy !== null}
                            title={btWrite.busy !== null ? '自适应回测运行中，请稍候' : !parsed.ok ? `策略参数有误：${parsed.error}` : undefined}
                            onClick={() => runBacktest(row.key)}
                          >
                            回测
                          </button>
                        </div>
                      </td>
                    </tr>
                    {isExpanded && adapt ? (
                      <tr className="vl-arb-detail-row">
                        <td colSpan={7}>
                          <ArbBreakdownDetail row={row} />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <TableEmpty>
          {filter === 'selected' && !query.trim()
            ? <>还没有启用自适应套利的配对。请在 <a href={varLighterHref('overview')}>总览</a> 将双行情流配对切换为「自适应」，或{' '}
                <button type="button" className="vl-inline-link" onClick={() => change({ filter: 'all' })}>查看全部候选</button> 预览参数与回测。</>
            : '当前筛选下没有双实时行情流配对；如尚未开启 XYZ ↔ Entropy，请先在顶部开启。'}
        </TableEmpty>
      )}
    </section>

    <section className="panel" aria-label="因果自适应回测">
      <div className="panel-heading">
        <h2>因果步进自适应回测</h2>
        <span className="muted">按时间推进重算基线与自适应阈值；L2 档采用实扣毛费轨道、纯对侧滚动减仓与跨零翻仓（历史样本按 BBO/1k/100k 近似 L2 深度）</span>
      </div>
      <div className="vl-toolbar">
        <label>
          配对
          <select value={btSymbol} onChange={e => setBtSymbol(e.target.value)}>
            {data.candidates.map(c => <option key={c.key} value={c.key}>{c.symbol}（{venueShort(c.a.venue)}↔{venueShort(c.b.venue)}）</option>)}
          </select>
        </label>
        <label>
          时长
          <select value={String(btHours)} onChange={e => setBtHours(Number(e.target.value))}>
            <option value="24">24 小时</option>
            <option value="72">72 小时（3 天）</option>
            <option value="168">168 小时（7 天）</option>
          </select>
        </label>
        <button
          type="button"
          className="button primary"
          disabled={!btSymbol || !data.candidates.some(c => c.key === btSymbol) || !parsed.ok || btWrite.busy !== null}
          title={btWrite.busy !== null ? '自适应回测运行中，请稍候' : !parsed.ok ? `策略参数有误：${parsed.error}` : (!btSymbol || !data.candidates.some(c => c.key === btSymbol)) ? '请先选择有效的候选配对' : undefined}
          onClick={() => runBacktest(btSymbol)}
        >
          {btWrite.busy === 'backtest' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
          运行自适应回测
        </button>
        {btWrite.message ? <span className={btWrite.message.tone === 'error' ? 'vl-down' : 'muted'}>{btWrite.message.text}</span> : null}
      </div>

      {btResult ? (
        <div className="vl-arb-bt">
          <section className="vl-metrics inset" aria-label="回测结果汇总">
            <Metric
              label="回测配对 / 成交笔数"
              value={`${btResult.view.summary.trades} 笔`}
              foot={`${btResult.symbol} · 胜率 ${percent(btResult.view.summary.winRate)} · 均持 ${plain(btResult.view.summary.avgHoldMinutes, 1)} 分`}
            />
            <Metric
              label="回测净盈亏"
              value={signedUsd(btResult.view.summary.netUsd)}
              tone={btResult.view.summary.netUsd > 0 ? 'up' : btResult.view.summary.netUsd < 0 ? 'down' : ''}
              foot={`均净 ${bps(btResult.view.summary.avgNetBps, 2)} bps`}
            />
            <Metric
              label="毛利 / 成本 / 资金费"
              value={`${signedUsd(btResult.view.summary.grossUsd)} / ${usd(btResult.view.summary.costUsd)}`}
              foot={`估算资金费 ${signedUsd(btResult.view.summary.fundingUsd)}`}
            />
            <Metric
              label="最大回撤 / 评估样本"
              value={usd(btResult.view.summary.maxDrawdownUsd)}
              foot={`评估 ${btResult.view.summary.evaluated} / 样本 ${btResult.view.samples}`}
            />
          </section>
          {btResult.view.equity.length >= 2 ? (
            <div className="vl-chart small"><EquityChart points={btResult.view.equity} label={`${btResult.symbol} 自适应回测累计净盈亏`} /></div>
          ) : (
            <TableEmpty>历史成交少于 2 笔，暂无可绘制资金曲线</TableEmpty>
          )}
          {Object.keys(btResult.view.summary.blocked).length ? (
            <p className="vl-note">
              拦截分布：{Object.entries(btResult.view.summary.blocked).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, n]) => `${k} ${n} 次`).join(' · ')}
            </p>
          ) : null}
          {btResult.view.adaptiveTrace && btResult.view.adaptiveTrace.length >= 2 ? (() => {
            const btCand = data.candidates.find(c => c.key === btResult.symbol);
            const btMinFloor = btCand ? arbMinOrderFloorUsd(btCand.a.minQuote, btCand.b.minQuote, btResult.config) : (btResult.config.profile === 'l2_band' ? (btResult.config.l2MinOrderUsd ?? 10) : 15);
            return (
              <ArbBacktestTraceChart
                symbol={btResult.symbol}
                trace={btResult.view.adaptiveTrace}
                from={btResult.view.from}
                to={btResult.view.to}
                config={btResult.config}
                livePerTradeUsd={btResult.config.clipUsd}
                liveSlippageBps={Math.max(btResult.config.maxIocSlippageBps, stateView?.settings.global.slippageBps ?? data.liveSlippageBps)}
                minFloorUsd={btMinFloor}
                regimeNames={data.regimeNames}
              />
            );
          })() : null}
        </div>
      ) : (
        <TableEmpty>点击上方任意候选行「回测」或在工具栏选择配对运行因果步进回测。</TableEmpty>
      )}
    </section>
  </>;
}

function ArbBreakdownDetail({ row }: { row: ArbCandidateView }) {
  const adapt = row.adaptive;
  if (!adapt) return null;
  const bd = adapt.breakdown;
  return (
    <div className="vl-arb-detail">
      {bd ? (
        <dl className="vl-arb-kv">
          <div><dt>成本底线</dt><dd>{plain(bd.costFloorBps)} bps</dd></div>
          {bd.profile === 'l2_band' ? (
            <div><dt>单边毛费 / 净轨底线</dt><dd>{plain(bd.minNetBps !== undefined ? Math.max(0, bd.costFloorBps - bd.minNetBps) : bd.feeRoundTripBps / 2)} + {plain(bd.minNetBps ?? Math.max(0, bd.costFloorBps - bd.feeRoundTripBps / 2))} bps</dd></div>
          ) : (
            <div><dt>半盘口 / 往返费</dt><dd>{plain(bd.bookCostBps / 2)} + {plain(bd.feeRoundTripBps)} bps</dd></div>
          )}
          <div><dt>有效滑点（EWMA）</dt><dd>{plain(bd.effSlippageBps)} bps</dd></div>
          <div><dt>统计目标（{bd.profile === 'l2_band' ? 'L2 P90/σ' : bd.profile === 'thin_edge' ? 'P90/σ 薄边际' : 'P90/95'}）</dt><dd>{plain(bd.statTargetBps)} bps</dd></div>
          {bd.profile === 'l2_band' && bd.l2BandRichBps !== undefined && bd.l2BandCheapBps !== undefined ? (
            <div><dt>L2 扣费净轨（{bd.l2ManualBand ? '手动' : '自适应'}）</dt><dd>+{plain(bd.l2BandRichBps)} / -{plain(bd.l2BandCheapBps)} bps</dd></div>
          ) : null}
          <div><dt>实盘质量惩罚</dt><dd>+{plain(bd.telemetryAdjBps)} bps{bd.slipPenaltyBps ? `（含超额滑点 +${plain(bd.slipPenaltyBps)}）` : ''}</dd></div>
          {bd.profile === 'l2_band' && bd.l2FlipBlocked ? (
            <div><dt>跨零翻仓</dt><dd className="vl-warn">惩罚期禁用（仅纯减仓）</dd></div>
          ) : null}
          <div><dt>1k 盘口冲击</dt><dd>{bd.impact1kBps === null ? '—' : `${plain(bd.impact1kBps)} bps`}</dd></div>
        </dl>
      ) : null}
      <ul className="vl-arb-reasons">
        {adapt.reasons.map((item, idx) => <li key={idx}>{item}</li>)}
      </ul>
    </div>
  );
}
