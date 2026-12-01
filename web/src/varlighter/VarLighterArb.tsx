// 自适应套利页签（#/varlighter/arb，docs/dexspread.md 第 37 节）：
// 基于 0xde2f5bdd 策略（双腿并发保护 IOC、0 挂单、资金费非对称倾斜、快回归过冲平仓、分档切片、growthMode 10× 费率拦截）
// 展示自适应实时参数、实盘切片/成交质量遥测与因果步进回测。
import { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, LoaderCircle, Play, RotateCcw, Save, SlidersHorizontal } from 'lucide-react';
import { api } from '../api.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import type { ArbConfig } from '../../../src/varlighter/arb-adaptive.ts';
import type { ArbCandidateView, ArbSparkPoint, ArbView, BacktestView, StateView } from '../../../src/varlighter/views.ts';
import { ArbAdaptivePanel, ArbBacktestTraceChart, ArbMiniSpark } from './ArbAdaptivePanel.tsx';
import { Badge, EquityChart, Metric, useWrite } from './parts.tsx';
import {
  ARB_ADVANCED_KEYS, ARB_OPEN_MODE_OPTIONS, arbConfigForm, arbFieldErrors, arbFundingCarryBpsPerHour, arbLimitConflicts, arbVisibleFields,
  followServerArbForm, growthModeLabel, hasArbErrorsIn, parseArbConfigForm, sameArbForm, sortArbCandidates, toggleArbPair,
  type ArbCandidateFilter, type ArbConfigForm,
} from './varlighter-arb-form.ts';
import { IDENTITY_LABELS, REGIME_LABELS, VARLIGHTER_BASE, age, bps, pairLabel, percent, plain, settingsBody, signedUsd, usd, varLighterHref, venueShort } from './varlighter-form.ts';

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
  onStateChanged,
  onExpired,
}: {
  stateView: StateView;
  onStateChanged: () => Promise<void>;
  onExpired: () => void;
}) {
  const live = useLiveResource<ArbView>(ARB_PATH, { intervalMs: ARB_REFRESH_MS, timeoutMs: READ_TIMEOUT_MS, parse: parseArbView, onExpired });
  const data = live.data;
  const dialog = useDialogGuard();
  const write = useWrite();
  const comboWrite = useWrite();
  const [filter, setFilter] = useState<ArbCandidateFilter>('all');
  const [query, setQuery] = useState('');
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [syncLivePairs, setSyncLivePairs] = useState(true);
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
  const writeBusyRef = useRef(write.busy);
  writeBusyRef.current = write.busy;
  const parsedRef = useRef<ReturnType<typeof parseArbConfigForm> | null>(null);
  const formRef = useRef<ArbConfigForm | null>(null);

  const savedConfig = data?.config ?? null;
  const savedText = savedConfig ? JSON.stringify(savedConfig) : '';
  const [formState, setFormState] = useState<{ text: string; base: ArbConfigForm; form: ArbConfigForm; diverged: boolean } | null>(() =>
    savedConfig ? { text: savedText, base: arbConfigForm(savedConfig), form: arbConfigForm(savedConfig), diverged: false } : null,
  );

  useEffect(() => {
    if (!savedConfig) return;
    const next = arbConfigForm(savedConfig);
    setFormState(prev => {
      if (!prev) return { text: savedText, base: next, form: next, diverged: false };
      if (prev.text === savedText) return prev;
      const follow = followServerArbForm(prev.form, prev.base, next);
      return {
        text: savedText,
        base: next,
        form: follow ? next : prev.form,
        diverged: !follow,
      };
    });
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
      const preferred = data.candidates.find(c => c.arbSelected && c.adaptive?.ready)
        ?? data.candidates.find(c => c.arbSelected)
        ?? data.candidates.find(c => c.adaptive?.ready)
        ?? data.candidates[0]!;
      return preferred.key;
    });
  }, [data?.candidates]);

  const errors = formState ? arbFieldErrors(formState.form) : {};
  const hasAdvErrors = hasArbErrorsIn(errors, ARB_ADVANCED_KEYS);
  useEffect(() => {
    if (hasAdvErrors) setAdvOpen(true);
  }, [hasAdvErrors]);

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
  parsedRef.current = parsed;
  formRef.current = form;
  const supportsSync = data.liveMaxOpen !== undefined;
  const visible = arbVisibleFields(form.openMode, errors);
  const conflicts = arbLimitConflicts(form, {
    perTradeUsd: data.livePerTradeUsd,
    maxOpen: data.liveMaxOpen,
    slippageBps: data.liveSlippageBps,
  });
  const advErrors = ARB_ADVANCED_KEYS.filter(key => Boolean(errors[key])).length;
  const savedUnlinked = data.candidates.filter(c => c.arbSelected && !c.liveSelected);
  const draftUnlinked = data.candidates.filter(c => (parsed.ok ? parsed.value.pairs.includes(c.key) : c.arbSelected) && !c.liveSelected);
  const needsSync = supportsSync && syncLivePairs && parsed.ok && parsed.value.enabled && draftUnlinked.length > 0;
  const sortedCandidates = sortArbCandidates(data.candidates, query, filter);

  const saveConfig = async () => {
    if (!parsed.ok || writeBusyRef.current !== null) return;
    const confirmedValue = parsed.value;
    const confirmedText = JSON.stringify(confirmedValue);
    const confirmedForm = form;
    const newLivePairs = supportsSync && syncLivePairs && data.liveOn && confirmedValue.enabled
      ? confirmedValue.pairs.filter(key => { const row = data.candidates.find(item => item.key === key); return !row?.liveSelected; })
      : [];
    if (newLivePairs.length > 0) {
      const names = newLivePairs.map(key => `${pairLabel(key).symbol}（${pairLabel(key).short}）`).join('、');
      if (!await dialog.confirm(`实盘总开关已打开，保存将把新增配对同步纳入实盘白名单并按自适应信号下真实订单：${names}。确认保存？`, { title: '确认同步到实盘白名单', confirmLabel: '确认保存并同步', tone: 'danger' })) return;
      if (!dialog.isAlive() || writeBusyRef.current !== null) return;
      const latestParsed = parsedRef.current;
      if (!latestParsed?.ok || JSON.stringify(latestParsed.value) !== confirmedText) {
        void dialog.alert('参数在确认期间已修改，请核对后再试', { title: '配置已变更', tone: 'warning' });
        return;
      }
    }
    const submittedForm = formRef.current ?? confirmedForm;
    const payload = supportsSync ? { ...confirmedValue, syncLivePairs } : confirmedValue;
    void write.run(
      'save',
      () => api<ArbConfig>(`${ARB_PATH}/config`, { body: payload }),
      savedCfg => {
        const nextBase = arbConfigForm(savedCfg), nextText = JSON.stringify(savedCfg);
        setFormState(prev => {
          if (!prev) return { text: nextText, base: nextBase, form: nextBase, diverged: false };
          const editedInFlight = !sameArbForm(prev.form, submittedForm);
          return {
            text: nextText,
            base: nextBase,
            form: editedInFlight ? prev.form : nextBase,
            diverged: false,
          };
        });
        setHydratedSparks({});
        void Promise.all([live.refresh(), onStateChanged()]);
        const syncHint = supportsSync && syncLivePairs ? (savedCfg.enabled ? '，已同步实盘白名单' : '，模块未启用未新增白名单') : '';
        return `自适应套利参数已保存（${savedCfg.enabled ? '已启用' : '已关闭'}，入选 ${savedCfg.pairs.length} 个配对${syncHint}）`;
      },
    );
  };

  const enableXyzCombo = () => {
    const nextCombos = [...new Set([...stateView.settings.combos, 'xyz|entropy'])] as typeof stateView.settings.combos;
    void comboWrite.run(
      'combo',
      () => api(`${VARLIGHTER_BASE}/settings`, { body: settingsBody(stateView.settings, { combos: nextCombos }) }),
      () => {
        void Promise.all([live.refresh(), onStateChanged()]);
        return '已开启 XYZ ↔ Entropy 自动配对组合';
      },
    );
  };

  const runBacktest = (targetSymbol: string) => {
    if (!targetSymbol || !parsed.ok) return;
    const submittedConfig = parsed.value;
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
        尚未开启 <strong>XYZ ↔ Entropy</strong> 自动配对组合，启用后会自动拉取 Hyperliquid HIP-3 <code>xyz</code> 目录与盘口。
        <div className="vl-live-inline">
          <button type="button" className="button primary" disabled={comboWrite.busy !== null} onClick={enableXyzCombo}>
            {comboWrite.busy === 'combo' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
            开启 XYZ ↔ Entropy 组合
          </button>
          {comboWrite.message ? <span className={comboWrite.message.tone === 'error' ? 'vl-down' : 'muted'}>{comboWrite.message.text}</span> : null}
        </div>
      </Callout>
    ) : null}

    {data.liveHalt ? (
      <Callout tone="error">实盘已停止，不会开新仓：{data.liveHalt}。请前往 <a href={varLighterHref('ready')}>实盘准备</a> 核对后恢复。</Callout>
    ) : null}

    {data.config.enabled && !data.liveOn ? (
      <Callout tone="warning">自适应套利开关已打开，但全局「实盘总开关」关闭，目前仅计算参数与观察信号。请前往 <a href={varLighterHref('ready')}>实盘准备</a> 打开实盘总开关。</Callout>
    ) : null}

    {data.config.enabled && data.liveOn && savedUnlinked.length ? (
      <Callout tone="warning">有 {savedUnlinked.length} 个已入选配对尚未加入实盘白名单（{savedUnlinked.map(item => item.symbol).join('、')}），保存时勾选下方「同步到实盘白名单」或前往 <a href={varLighterHref('ready')}>实盘准备</a> 勾选。</Callout>
    ) : null}

    {data.hlSharedMargin ? (
      <Callout tone="info">Hyperliquid 账户处于 <strong>unifiedAccount</strong>：XYZ 与 Entropy 共用同一 USDC 保证金池，单次双腿开仓按 2× 名义 ÷ 杠杆校验共享可用余额；账户资产总计已自动去重。</Callout>
    ) : null}

    <section className="vl-metrics" aria-label="自适应套利概览">
      <Metric
        label="已入选 / 就绪配对"
        value={`${summary.selectedPairs} / ${summary.readyPairs}`}
        foot={`模式 ${data.config.openMode === 'parallel_ioc' ? '并发 IOC' : '顺序对冲'} · 生效切片 ${usd(Math.min(data.config.clipUsd, data.livePerTradeUsd), 0)}${data.config.clipUsd > data.livePerTradeUsd ? `（受实盘 ${usd(data.livePerTradeUsd, 0)} 截断）` : ''}`}
      />
      <Metric
        label="自适应在持切片"
        value={`${summary.openPositions} 笔 · ${usd(summary.openNotionalUsd, 0)}`}
        foot={`单配对上限 ${data.config.maxClipsPerPair} 笔 / ${usd(data.config.maxPairNotionalUsd, 0)}${data.liveMaxOpen !== undefined ? ` · 实盘同时 ≤ ${data.liveMaxOpen} 笔` : ''}`}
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
        <h2><SlidersHorizontal size={15} aria-hidden="true" /> 自适应参数调优</h2>
        <span className="muted">P90/95 分位数 + 成本底线 + 资金费倾斜 + EMA 平滑（0 挂单，仅保护 IOC）</span>
      </div>
      <div className="vl-arb-toggles">
        <label className="vl-live-checkrow">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={e => setForm(v => ({ ...v, enabled: e.target.checked }))}
          />
          <span>启用自适应套利模块</span>
        </label>
        <label className="vl-live-checkrow">
          <input
            type="checkbox"
            checked={form.requireGrowthMode}
            onChange={e => setForm(v => ({ ...v, requireGrowthMode: e.target.checked }))}
          />
          <span>拦截非 growthMode 10× 费率合约（如 GOLD 等未开减费标的）</span>
        </label>
        {supportsSync ? (
          <label className="vl-live-checkrow">
            <input
              type="checkbox"
              checked={syncLivePairs}
              onChange={e => setSyncLivePairs(e.target.checked)}
            />
            <span>保存时同步配对到实盘白名单</span>
          </label>
        ) : null}
        <label className="vl-arb-mode">
          <span>开仓执行方式</span>
          <select value={form.openMode} onChange={e => setForm(v => ({ ...v, openMode: e.target.value as ArbConfig['openMode'] }))}>
            {ARB_OPEN_MODE_OPTIONS.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
          </select>
          {form.openMode === 'sequential' ? <small>沿用实盘准备的第一腿滑点（{data.liveOpenLegASlippageBps ?? 2} bps）与第二腿限价保护（{data.liveSlippageBps} bps）</small> : null}
        </label>
      </div>

      {Object.keys(conflicts).length ? (
        <div className="vl-actions vl-pause">
          <Callout tone="warning" role="status">
            部分配置超出 <a href={varLighterHref('ready')}>实盘限额</a>（单笔 ≤ {usd(data.livePerTradeUsd, 0)}、同时 ≤ {data.liveMaxOpen ?? '—'} 笔、保护 {data.liveSlippageBps} bps），开仓与发单时会自动按实盘限额截断。
          </Callout>
        </div>
      ) : null}

      <div className="vl-arb-grid">
        {visible.core.map(field => {
          const err = errors[field.key];
          const conflict = conflicts[field.key];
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
        })}
      </div>

      <details className="vl-help vl-arb-adv" open={advOpen} onToggle={e => setAdvOpen(e.currentTarget.open)}>
        <summary>
          高级调参边界（{visible.advanced.length} 项：入场 / 出场上下限、资金费倾斜与重算周期）
          {hasAdvErrors ? <span className="vl-warn"> · {advErrors} 项格式错误</span> : null}
        </summary>
        <div className="vl-arb-grid">
          {visible.advanced.map(field => {
            const err = errors[field.key];
            return (
              <label className="vl-field" key={field.key}>
                <span>{field.label}（{field.unit}）</span>
                <input
                  inputMode={field.min < 0 ? 'text' : 'decimal'}
                  aria-invalid={err ? true : undefined}
                  value={form[field.key]}
                  onChange={e => setForm(v => ({ ...v, [field.key]: e.target.value }))}
                />
                <small className={err ? 'vl-warn' : undefined}>{err ?? field.hint}</small>
              </label>
            );
          })}
        </div>
      </details>

      {formState.diverged ? (
        <Callout tone="warning" role="status">
          服务端配置已更新，当前保留了你未保存的编辑。
          <button type="button" className="button secondary" onClick={resetDraft}>放弃草稿</button>
        </Callout>
      ) : null}

      <div className="vl-actions">
        <button type="button" className="button primary" disabled={!parsed.ok || (!dirty && !needsSync) || write.busy !== null} onClick={() => void saveConfig()}>
          {write.busy === 'save' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
          {dirty ? `保存套利设置（已选 ${form.pairs.length} 对）` : needsSync ? '同步实盘白名单' : '参数已同步'}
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
        onExpired={onExpired}
        onSparkHydrated={handleSparkHydrated}
      />
    </div>

    <section className="panel" aria-label="自适应配对面板">
      <div className="panel-heading">
        <h2>配对自适应面板</h2>
        <span className="muted">展示双实时行情流配对；勾选后点击保存即可生效{supportsSync ? '（已选白名单同步）' : <>，并确保在 <a href={varLighterHref('ready')}>实盘准备</a> 勾选对应实盘配对</>}</span>
      </div>
      <div className="vl-toolbar">
        <div className="vl-seg" role="group" aria-label="配对筛选">
          <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>全部（{data.candidates.length}）</button>
          <button type="button" aria-pressed={filter === 'selected'} onClick={() => setFilter('selected')}>已入选（{data.candidates.filter(c => c.arbSelected).length}）</button>
          <button type="button" aria-pressed={filter === 'xyz'} onClick={() => setFilter('xyz')}>含 XYZ</button>
        </div>
        <label>搜索<input type="search" value={query} onChange={e => setQuery(e.target.value)} placeholder="代码 / 名称" /></label>
        <span className="grow" />
        {dirty || needsSync ? (
          <button type="button" className="button primary" disabled={!parsed.ok || write.busy !== null} onClick={() => void saveConfig()}>
            {write.busy === 'save' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
            {dirty ? `保存配对选择（${form.pairs.length}）` : '同步实盘白名单'}
          </button>
        ) : null}
      </div>

      {sortedCandidates.length ? (
        <div className="vl-table vl-arb-cand-table">
          <table>
            <thead>
              <tr>
                <th>入选</th>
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
                const checked = form.pairs.includes(row.key);
                const adapt = row.adaptive;
                const carry = arbFundingCarryBpsPerHour(row.aFundingHourly, row.bFundingHourly);
                const aGrowth = growthModeLabel(row.a.growthMode);
                const bGrowth = growthModeLabel(row.b.growthMode);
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
                    <tr className={checked ? 'vl-hit' : undefined}>
                      <td>
                        <label className={`vl-check${checked ? ' on' : ''}`}>
                          <input
                            type="checkbox"
                            aria-label={`自适应套利入选 ${row.key}`}
                            checked={checked}
                            onChange={e => setForm(v => ({ ...v, pairs: toggleArbPair(v.pairs, row.key, e.target.checked) }))}
                          />
                        </label>
                      </td>
                      <td>
                        <a className="vl-symbol" href={varLighterHref('detail', row.key)}>{row.symbol}</a>
                        <Badge>{venueShort(row.a.venue)}↔{venueShort(row.b.venue)}</Badge>
                        {aGrowth.tone === 'bad' || bGrowth.tone === 'bad'
                          ? <Badge tone="bad">10× 费率</Badge>
                          : (aGrowth.tone === 'ok' || bGrowth.tone === 'ok') ? <Badge tone="ok">growth</Badge> : null}
                        {!row.eligible ? <Badge tone="warn">{IDENTITY_LABELS[row.identity]}</Badge> : null}
                        <small>{row.kindName} · {REGIME_LABELS[row.regime]}{row.liveSelected ? ' · 实盘已勾' : <span className={row.arbSelected ? 'vl-warn' : undefined}> · 实盘未勾</span>}</small>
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
                          {adapt ? `出场 ${bps(adapt.exitBpsRich)} / ${bps(adapt.exitBpsCheap)} · 止损 ${plain(adapt.stopBps, 0)}` : '—'}
                        </small>
                        <ArbMiniSpark row={rowWithSpark} />
                      </td>
                      <td className="num">
                        {data.config.openMode === 'sequential' ? '顺序（实盘配置）' : adapt ? `${plain(adapt.iocSlippageBps)} bps` : '—'}
                        <small>{adapt ? `${usd(adapt.clipUsd, 0)} USD · 底 ${Math.ceil(Math.max(15, row.a.minQuote * 1.2, row.b.minQuote * 1.2))}` : '—'}</small>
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
                          <span>{row.openClips}/{data.config.maxClipsPerPair} 笔</span>
                          {row.openClips > 0 ? <small>名义 {usd(row.openNotionalUsd, 0)}</small> : null}
                        </div>
                        <small className={(adapt && !adapt.ready) || (row.arbSelected && !row.liveSelected) ? 'vl-warn' : undefined}>
                          {adapt && !adapt.ready
                            ? adapt.blockedReason
                            : row.arbSelected && !row.liveSelected
                              ? '尚未同步到实盘白名单（保存时同步或去实盘准备勾选）'
                              : row.gate?.blocker
                                ? row.gate.blocker
                                : row.telemetry.sentCount > 0
                                  ? `24h 成交 ${percent(row.telemetry.fillRate, 0)} · 单腿 ${percent(row.telemetry.singleLegRate, 0)}`
                                  : '就绪，等待价差越线'}
                        </small>
                      </td>
                      <td>
                        <div className="vl-actions">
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
                          <button type="button" className="button secondary" disabled={!parsed.ok || btWrite.busy !== null} onClick={() => runBacktest(row.key)}>
                            回测
                          </button>
                        </div>
                      </td>
                    </tr>
                    {isExpanded && adapt ? (
                      <tr className="vl-arb-detail-row">
                        <td colSpan={8}>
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
        <TableEmpty>当前筛选下没有双实时行情流配对；如尚未开启 XYZ ↔ Entropy，请先在顶部开启。</TableEmpty>
      )}
    </section>

    <section className="panel" aria-label="因果自适应回测">
      <div className="panel-heading">
        <h2>因果步进自适应回测</h2>
        <span className="muted">严格按时间推进重算基线与自适应阈值，验证当前草稿在历史样本下的表现</span>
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
        <button type="button" className="button primary" disabled={!btSymbol || !data.candidates.some(c => c.key === btSymbol) || !parsed.ok || btWrite.busy !== null} onClick={() => runBacktest(btSymbol)}>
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
            const btMinFloor = btCand ? Math.max(15, Math.ceil(btCand.a.minQuote * 1.2), Math.ceil(btCand.b.minQuote * 1.2)) : 15;
            return (
              <ArbBacktestTraceChart
                symbol={btResult.symbol}
                trace={btResult.view.adaptiveTrace}
                from={btResult.view.from}
                to={btResult.view.to}
                config={btResult.config}
                livePerTradeUsd={btResult.config.clipUsd}
                liveSlippageBps={Math.max(btResult.config.maxIocSlippageBps, stateView.settings.global.slippageBps)}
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
          <div><dt>半盘口 / 往返费</dt><dd>{plain(bd.bookCostBps / 2)} + {plain(bd.feeRoundTripBps)} bps</dd></div>
          <div><dt>有效滑点（EWMA）</dt><dd>{plain(bd.effSlippageBps)} bps</dd></div>
          <div><dt>统计目标（P90/95）</dt><dd>{plain(bd.statTargetBps)} bps</dd></div>
          <div><dt>实盘质量惩罚</dt><dd>+{plain(bd.telemetryAdjBps)} bps</dd></div>
          <div><dt>1k 盘口冲击</dt><dd>{bd.impact1kBps === null ? '—' : `${plain(bd.impact1kBps)} bps`}</dd></div>
        </dl>
      ) : null}
      <ul className="vl-arb-reasons">
        {adapt.reasons.map((item, idx) => <li key={idx}>{item}</li>)}
      </ul>
    </div>
  );
}
