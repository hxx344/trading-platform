// 标的详情页签：价差走势与基线、分时段统计与建议阈值、参数（回测与保存）、下单预演、该标的的实盘成交（v0.112.0 起没有模拟盘）。
import { useEffect, useMemo, useRef, useState } from 'react';
import { CircleCheck, CircleAlert, LoaderCircle, Play, Save } from 'lucide-react';
import { api } from '../api.ts';
import { dexCommand } from './dex-trade-requests.ts';
import { useDialogGuard } from '../AppDialog.tsx';
import { Callout, StatePanel, TableEmpty } from '../StateViews.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import type { LiveTradeView } from '../../../src/varlighter/views.ts';
import type { BacktestView, ScalpView, StateView, SymbolView } from '../../../src/varlighter/views.ts';
import { Badge, EquityChart, Metric, SpreadChart, SpreadLegend, stampMsText, stampText, useWrite } from './parts.tsx';
import {
  ALL_DIRECTIONS, AUTO_FIELDS, BACKTEST_HOURS, IDENTITY_LABELS, REASON_LABELS, REGIME_LABELS, reasonLabel, SYMBOL_FIELDS, VARLIGHTER_AGENT_CHECK_TIMEOUT_MS, VARLIGHTER_BASE, VAR_QUOTE_LABELS, age, autoBody, autoFormPatch, backtestBody, bps,
  chartRows, directionLabel, duration, fundingAnnual, isLegacyUnlinked, isVarPair, pairModeBody, pairModeConfirmOptions, pairStrategyMode, percent, plain, price, settingsBody, signal, signedUsd, symbolForm, symbolRequest, tone, usd, varLighterHref, venueLabel, venueShort, pairLabel, type PairStrategyMode, type SymbolForm,
  SCALP_EXIT_OPTIONS, SCALP_FIELDS, SCALP_FILL_CLOCK_OPTIONS, SCALP_HOURS, SCALP_HOW_LABELS, SCALP_PRESETS, formatScalpFeeBps, formatScalpFeeInput, holdText, recommendedScalpPresetId, scalpBody, scalpForm, type ScalpForm,
} from './varlighter-form.ts';
import type { ScalpPreset } from '../../../src/varlighter/scalp.ts';

const RANGES: readonly { hours: number; label: string }[] = [{ hours: 6, label: '6 小时' }, { hours: 24, label: '1 天' }, { hours: 72, label: '3 天' }, { hours: 168, label: '7 天' }, { hours: 336, label: '14 天' }];

export function VarLighterDetail({ view, symbol, onChanged, onExpired }: { view: StateView; symbol: string | null; onChanged: () => Promise<void>; onExpired: () => void }) {
  // 没指定标的时先看已启用的，再看离入场最近的。
  const fallback = useMemo(() => view.rows.find(row => row.enabled || row.arb)?.key ?? [...view.rows].sort((a, b) => (signal(b)?.gap ?? -1e9) - (signal(a)?.gap ?? -1e9))[0]?.key ?? null, [view.rows]);
  const chosen = symbol ?? fallback;
  const [hours, setHours] = useState(24);
  const live = useLiveResource<SymbolView>(`${VARLIGHTER_BASE}/symbol?symbol=${encodeURIComponent(chosen ?? '')}&hours=${hours}`, { intervalMs: 60_000, timeoutMs: 30_000, enabled: chosen !== null, onExpired });
  const data = live.data && live.data.key === chosen ? live.data : null;
  const known = view.rows.some(row => row.key === chosen);
  return <>
    <div className="panel"><div className="vl-toolbar">
      <label>标的<select value={chosen ?? ''} onChange={event => { location.hash = varLighterHref('detail', event.target.value); }}>
        {chosen && !known ? <option value={chosen}>{chosen}</option> : null}
        {view.rows.map(row => <option key={row.key} value={row.key}>{row.symbol} · {venueShort(row.a.venue)}↔{venueShort(row.b.venue)}{row.custom ? '（手动）' : ''}{row.name ? ` · ${row.name}` : ''}</option>)}</select></label>
      <div className="vl-seg" role="group" aria-label="时间范围">{RANGES.map(item => <button type="button" key={item.hours} aria-pressed={hours === item.hours} onClick={() => setHours(item.hours)}>{item.label}</button>)}</div>
      <span className="grow" />
      {live.status === 'loading' || (live.data && !data) ? <span className="muted"><LoaderCircle size={13} className="spin" aria-hidden="true" /> 读取中</span> : data ? <span className="muted">{data.samples.toLocaleString()} 个样本</span> : null}
    </div></div>
    {chosen === null ? <StatePanel kind="empty" title="还没有配对" detail="各场所的目录与报价到达后这里显示；也可以在实盘准备页添加手动配对。" />
      : !data ? live.error ? <StatePanel kind="error" title="读取标的失败" detail={live.error.message} /> : <StatePanel kind="loading" title="加载中…" />
        : <Detail data={data} view={view} onChanged={async () => { await Promise.all([onChanged(), live.refresh()]); }} />}
  </>;
}

function Detail({ data, view, onChanged }: { data: SymbolView; view: StateView; onChanged: () => Promise<void> }) {
  const row = view.rows.find(item => item.key === data.key) ?? null;
  // 入场带与读数按当前生效的参数：自动配置开着时是推荐值。
  const rows = useMemo(() => chartRows(data.points, data.effective.entryBps), [data.points, data.effective.entryBps]);
  const latest = data.latest;
  const funding = fundingAnnual(latest?.aFunding ?? row?.aFunding ?? null, latest?.bFunding ?? row?.bFunding ?? null);
  const aName = venueShort(data.a.venue), bName = venueShort(data.b.venue), pairName = `${aName}↔${bName}`;
  const fee = (value: number | null) => value === null ? '未知' : plain(value, 2);
  return <>
    {data.custom ? <Callout tone="info">手动配对：{data.a.name} {data.a.symbol} 对 {data.b.name} {data.b.symbol}{data.ratio !== 1 ? `，B 腿价格按 ×${data.ratio} 折算` : ''}{data.note ? `。${data.note}` : ''}</Callout> : null}
    {data.identity === 'mismatch' ? <Callout tone="error">两边价格相差 {plain(data.gapBps, 0)} 基点，合约规格不同（可能是不同的标的或不同的报价单位），不能交易。</Callout>
      : !data.eligible ? <Callout tone="warning">该标的的两边规格还没有人工确认（价格相差 {plain(data.gapBps, 0)} 基点）。确认前只采集、可回测，不开仓。<a href={varLighterHref('ready')}>去实盘准备页确认</a></Callout> : null}
    <section className="vl-metrics" aria-label={`${data.symbol} 读数`}>
      <Metric label="中间价基差" value={`${bps(row?.mid ?? null)} 基点`} foot={latest ? `样本 ${stampText(latest.t)} · ${REGIME_LABELS[latest.regime]}` : '无样本'} />
      <Metric label="基线中位数 ± σ" value={row?.baseline ? `${bps(row.baseline.median)} ± ${plain(row.baseline.sigma)}` : '样本不足'} foot={row?.baseline ? `${row.baseline.fallback ? '全天' : REGIME_LABELS[row.baseline.regime]}基线 · ${row.baseline.samples} 个样本 · 窗口 ${data.global.windowHours} 小时` : `至少 ${data.global.minSamples} 个样本`} />
      <Metric label={`卖 ${aName} / 买 ${aName} 偏离`} value={`${bps(row?.rich ?? null)} / ${bps(row?.cheap ?? null)}`} foot={`入场 ${plain(data.effective.entryBps)} · 出场 ${plain(data.effective.exitBps)}${data.auto.on && data.auto.params ? '（自动配置）' : ''} · ${data.bucket} 档${row?.estimated ? ' · 一档估算' : ''}`} />
      <Metric label="资金费（年化）" value={`${funding.a} / ${funding.b}`} foot={`${aName} / ${bName}，只作参考`} />
      <Metric label="两腿合约" value={`${data.a.symbol} ↔ ${data.b.symbol}${data.ratio !== 1 ? ` ×${data.ratio}` : ''}`}
        foot={`手续费 ${fee(data.fees.a)} / ${fee(data.fees.b)} 基点${data.fees.a !== null && data.fees.b !== null && data.fees.a + data.fees.b > 0 ? `（往返 ${plain(2 * (data.fees.a + data.fees.b))}）` : ''} · ${[data.a, data.b].filter(leg => leg.venue !== 'var').map(leg => `${venueShort(leg.venue)} #${leg.market.id} 最小 ${leg.market.minQuote} USDC`).join(' · ')} · 规格${IDENTITY_LABELS[data.identity]}`} />
    </section>
    <section className="panel" aria-label="价差走势">
      <div className="panel-heading"><h2>{data.symbol} · {pairName} 价差走势</h2><span className="muted">{data.kindName} · 单位基点 · 基线按样本当时之前的窗口计算，不含未来</span></div>
      {rows.length ? <><div className="vl-chart"><SpreadChart rows={rows} trades={data.trades} from={data.from} to={data.to} label={`${data.symbol} ${pairName} 价差走势`} aName={aName} /></div><SpreadLegend aName={aName} /></>
        : <TableEmpty>这个范围内还没有样本</TableEmpty>}
    </section>
    <StatsPanel data={data} />
    <div className="vl-columns">
      <ParamsPanel data={data} view={view} onChanged={onChanged} />
      <PlanPanel data={data} />
    </div>
    {data.scalpBacktestKey ? <ScalpPanel data={data} /> : null}
    <TradesPanel title={`${data.symbol} · ${pairName} 实盘成交`} trades={data.trades} empty="这个范围内没有两腿都成交并平掉的实盘持仓（没开成、单腿的在实盘准备页）" />
  </>;
}

function StatsPanel({ data }: { data: SymbolView }) {
  return <section className="panel" aria-label="分时段统计">
    <div className="panel-heading"><h2>分时段统计</h2><span className="muted">所选范围内的样本 · 往返买卖价差是两腿盘口的往返成本（买 A 价差 − 卖 A 价差）的中位数，不含手续费{data.fees.a !== null && data.fees.b !== null ? `（两腿往返手续费 ${plain(2 * (data.fees.a + data.fees.b))} 基点另计）` : '（手续费未知）'} · 建议入场 = 偏离 95 分位 − 半个往返买卖价差（不低于 5）</span></div>
    {data.stats.length ? <div className="vl-table"><table>
      <thead><tr><th>时段</th><th className="num">样本</th><th className="num">中位数</th><th className="num">σ（MAD）</th><th className="num">5% – 95%</th><th className="num">往返买卖价差</th>
        <th className="num">半衰期</th><th className="num">穿越 / 天</th><th className="num">机会占比</th><th className="num">偏离 95%</th><th className="num">建议入场</th></tr></thead>
      <tbody>{data.stats.map(item => <tr key={item.regime}>
        <td>{REGIME_LABELS[item.regime]}</td><td className="num">{item.samples.toLocaleString()}</td><td className="num">{bps(item.median)}</td><td className="num">{plain(item.sigma)}</td>
        <td className="num">{bps(item.p05)} – {bps(item.p95)}</td><td className="num">{plain(item.costMedian)}</td>
        <td className="num">{item.halfLifeMin === null ? '不回归' : duration(item.halfLifeMin * 60_000)}</td><td className="num">{plain(item.crossingsPerDay)}</td>
        <td className="num">{percent(item.opportunityShare, 1)}</td><td className="num">{plain(item.deviation95)}</td><td className="num">{item.suggestedEntryBps ?? '—'}</td>
      </tr>)}</tbody></table></div> : <TableEmpty>样本不足，无法统计</TableEmpty>}
    <p className="vl-note">半衰期按相邻 3 分钟内的样本做 AR(1) 估计；机会占比是按当前入场阈值，卖 A 或买 A（A 为配对键里的第一条腿）的可成交价差偏离中位数达到阈值的样本比例。</p>
  </section>;
}

function ParamsPanel({ data, view, onChanged }: { data: SymbolView; view: StateView; onChanged: () => Promise<void> }) {
  const dialog = useDialogGuard();
  const [form, setForm] = useState<SymbolForm>(() => symbolForm(data.params));
  const [loadedFor, setLoadedFor] = useState(data.key);
  const [btHours, setBtHours] = useState(168);
  const [result, setResult] = useState<BacktestView | null>(null);
  const write = useWrite(), clearMessage = write.clear;
  const writeBusyRef = useRef(write.busy);
  writeBusyRef.current = write.busy;
  const viewRef = useRef(view);
  viewRef.current = view;
  const stateRow = view.rows.find(item => item.key === data.key);
  const enabledNow = view.settings.symbols[data.key]?.enabled ?? stateRow?.enabled ?? false;
  // 换标的时用该标的已保存的参数重填，回测结果清空。
  useEffect(() => { if (loadedFor !== data.key) { setForm(symbolForm(data.params)); setLoadedFor(data.key); setResult(null); clearMessage(); } }, [data.key, data.params, loadedFor, clearMessage]);
  const parsed = symbolRequest({ ...form, enabled: enabledNow });
  // 两边都经 symbolRequest 规整（字段顺序一致），否则服务端字段顺序不同会一直显示“有未保存的修改”。
  const savedParsed = symbolRequest({ ...symbolForm(data.params), enabled: enabledNow });
  const saved = parsed.ok && savedParsed.ok && JSON.stringify(savedParsed.value) === JSON.stringify(parsed.value);
  const set = (patch: Partial<SymbolForm>) => setForm(current => ({ ...current, ...patch }));
  const runBacktest = () => {
    const body = backtestBody(data.key, btHours, form, data.global);
    if (!body.ok) return;
    void write.run('backtest', () => api<BacktestView>(`${VARLIGHTER_BASE}/backtest`, { body: body.value, timeoutMs: 125_000 }), value => { setResult(value); return `回测完成：${value.summary.trades} 笔，净 ${signedUsd(value.summary.netUsd)}`; });
  };
  const auto = data.auto, recommended = auto.params;
  const varPair = isVarPair(data);
  const currentMode = pairStrategyMode({ enabled: enabledNow, arb: stateRow?.arb });
  const legacyUnlinked = isLegacyUnlinked({
    key: data.key,
    a: data.a,
    b: data.b,
    enabled: enabledNow,
    arb: stateRow?.arb,
  }, view.trading.pairs);
  const changeMode = async (targetMode: PairStrategyMode) => {
    if (writeBusyRef.current !== null || (targetMode === currentMode && !(legacyUnlinked && targetMode !== 'off'))) return;
    if (data.identity === 'mismatch' && targetMode !== 'off') return;
    if (varPair && targetMode === 'adaptive') return;
    const label = `${data.symbol}（${venueShort(data.a.venue)}↔${venueShort(data.b.venue)}）`;
    const baseRevision = viewRef.current.settings.revision;
    const liveOnBefore = viewRef.current.trading.on;
    const confirmOpts = pairModeConfirmOptions({
      label,
      targetMode,
      currentMode,
      varPair,
      identity: data.identity,
      eligible: data.eligible,
      liveOn: liveOnBefore,
      wasInLive: viewRef.current.trading.pairs.includes(data.key),
    });
    if (confirmOpts) {
      const ok = await dialog.confirm(confirmOpts.message, {
        title: confirmOpts.title,
        confirmLabel: confirmOpts.confirmLabel,
        tone: confirmOpts.tone,
      });
      if (!ok || !dialog.isAlive() || writeBusyRef.current !== null) return;
      if (viewRef.current.trading.on !== liveOnBefore) {
        void dialog.alert('实盘总开关状态在确认期间已变化，请核对后再试', { title: '状态已变更', tone: 'warning' });
        return;
      }
    }
    void write.run('mode', async () => {
      await dexCommand('pair-mode', pairModeBody(data.key, targetMode, { confirmSpec: confirmOpts?.confirmSpec, revision: baseRevision }), VARLIGHTER_AGENT_CHECK_TIMEOUT_MS);
      await onChanged().catch(() => {});
    }, () => targetMode === 'off' ? `${label} 已停用` : `${label} 模式已切换`);
  };
  const save = () => {
    const snapSettings = viewRef.current.settings;
    const snapEnabled = snapSettings.symbols[data.key]?.enabled ?? viewRef.current.rows.find(item => item.key === data.key)?.enabled ?? false;
    const bodyParams = symbolRequest({ ...form, enabled: snapEnabled });
    if (!bodyParams.ok) return;
    void write.run('save', async () => {
      await dexCommand('settings', settingsBody(snapSettings, { symbol: { symbol: data.key, params: bodyParams.value } }));
      await onChanged().catch(() => {});
    }, () => { return auto.on ? '参数已保存；自动配置开着，入场、出场、止损与最长持有仍用推荐值' : '参数已保存，策略从下一个样本起按新参数运行'; });
  };
  const setAuto = (on: boolean) => {
    void write.run('auto', async () => { await dexCommand('settings', autoBody(viewRef.current.settings, data.key, on)); await onChanged().catch(() => {}); },
      () => { return on ? '已改用自动配置：新开的仓按推荐的入场、出场、止损与最长持有，推荐值随行情更新' : '已关闭自动配置，按下面保存的参数运行'; });
  };
  const modeOptions: { id: PairStrategyMode; label: string }[] = varPair
    ? [{ id: 'off', label: '关' }, { id: 'normal', label: '仅采集' }]
    : [{ id: 'off', label: '关' }, { id: 'adaptive', label: '自适应' }, { id: 'normal', label: '普通' }];
  return <section className="panel" aria-label="参数与回测">
    <div className="panel-heading"><h2>参数与回测</h2><span className="muted">{saved ? '与已保存参数一致' : '有未保存的修改'}</span></div>
    <div className="vl-detail-mode" aria-label="策略模式">
      <span>当前策略模式</span>
      {data.identity === 'mismatch' && currentMode === 'off'
        ? <span className="vl-warn">两边合约规格不同，不能启用</span>
        : <div className="vl-seg vl-mode-seg" role="group" aria-label="策略模式切换">
            {modeOptions.map(opt => (
              <button
                key={opt.id}
                type="button"
                className={currentMode === opt.id ? `is-${opt.id}` : undefined}
                aria-pressed={currentMode === opt.id}
                disabled={write.busy !== null}
                onClick={() => void changeMode(opt.id)}
              >
                {opt.label}
              </button>
            ))}
          </div>}
      {legacyUnlinked
        ? <span className="vl-warn">尚未纳入实盘 · <button type="button" className="vl-inline-link" disabled={write.busy !== null} onClick={() => void changeMode(currentMode)}>纳入实盘</button></span>
        : <small>{varPair ? '含 Var 腿不上实盘，仅采集与回测' : '与价差总览同步；启用时自动同步实盘白名单'}</small>}
    </div>
    {stateRow?.arb ? <div className="vl-actions vl-pause"><Callout tone="info">该配对当前处于 <a href={varLighterHref('arb')}>自适应套利</a> 模式（实盘按自适应参数与切片控制），下方参数仅作固定参数回测与切换为普通模式后的备用。</Callout></div> : null}
    <div className={`vl-auto${auto.on ? ' on' : ''}`} aria-label="自动配置">
      <label><input type="checkbox" checked={auto.on} disabled={write.busy !== null} onChange={event => setAuto(event.target.checked)} />自动配置<Badge tone={auto.on ? recommended && enabledNow ? 'info' : 'warn' : ''}>{auto.on ? !recommended ? '等待样本' : enabledNow ? '使用中' : '已选用 · 配对未启用' : '未使用'}</Badge></label>
      {recommended ? <>
        <dl>{SYMBOL_FIELDS.filter(field => AUTO_FIELDS.includes(field.key as (typeof AUTO_FIELDS)[number])).map(field => <div key={field.key}><dt>{field.label}</dt><dd>{recommended[field.key as (typeof AUTO_FIELDS)[number]]} {field.unit}</dd></div>)}</dl>
        <p>{auto.on ? '策略按这组推荐值运行' : '当前的推荐值'}：按{auto.regime ? REGIME_LABELS[auto.regime] : ''}最近 {auto.samples.toLocaleString()} 个样本的偏离、往返买卖价差与回归快慢，加上当前的滑点、手续费和最低预期净利算出，{age(auto.at, view.now)}更新，约每 10 分钟重算。名义金额、冷却、时段与方向仍用下面保存的值。
          <button type="button" className="button secondary" onClick={() => set(autoFormPatch(recommended))}>填入表单</button></p>
      </> : <p className={auto.on ? 'vl-warn' : undefined}>{auto.reason ?? '暂时没有推荐值'}{auto.on ? '。有推荐值之前不开仓，已有持仓按开仓时的参数平仓。' : '。'}</p>}
    </div>
    <div className="vl-fields">
      {SYMBOL_FIELDS.map(field => { const taken = auto.on && recommended ? recommended[field.key as (typeof AUTO_FIELDS)[number]] : undefined; return <label className="vl-field" key={field.key}>{field.label}（{field.unit}）
        <input inputMode="decimal" value={form[field.key]} onChange={event => set({ [field.key]: event.target.value } as Partial<SymbolForm>)} />
        {taken !== undefined ? <small className="vl-auto-note">自动配置中，当前用 {taken}；这里是关闭自动配置后的值</small> : field.hint ? <small>{field.hint}</small> : null}</label>; })}
    </div>
    <div className="vl-options"><b>允许开仓的时段（不影响平仓）</b>{data.regimes.map(regime => <label key={regime}><input type="checkbox" checked={form.regimes.includes(regime)}
      onChange={event => set({ regimes: event.target.checked ? [...form.regimes, regime] : form.regimes.filter(item => item !== regime) })} />{REGIME_LABELS[regime]}</label>)}</div>
    <div className="vl-options"><b>方向</b>{ALL_DIRECTIONS.map(direction => <label key={direction}><input type="checkbox" checked={form.directions.includes(direction)}
      onChange={event => set({ directions: event.target.checked ? [...form.directions, direction] : form.directions.filter(item => item !== direction) })} />{directionLabel(direction, data.a.venue, data.b.venue)}</label>)}</div>
    <div className="vl-actions">
      <label className="vl-field">回测范围<select value={btHours} onChange={event => setBtHours(Number(event.target.value))}>{BACKTEST_HOURS.map(value => <option key={value} value={value}>最近 {value / 24} 天</option>)}</select></label>
      <button type="button" className="button secondary" disabled={!parsed.ok || write.busy !== null} onClick={runBacktest}>{write.busy === 'backtest' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}按表单参数回测</button>
      <button type="button" className="button primary" disabled={!parsed.ok || saved || write.busy !== null} onClick={save}>{write.busy === 'save' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}保存为策略参数</button>
      {!parsed.ok ? <Callout tone="warning" role="status">{parsed.error}</Callout> : null}
      {write.message ? <Callout tone={write.message.tone}>{write.message.text}</Callout> : null}
    </div>
    {result ? <BacktestResultView result={result} /> : <p className="vl-note">回测按时间重放已采集的盘口和询价，采用当前表单参数及策略的风控与成本规则。</p>}
  </section>;
}

function BacktestResultView({ result }: { result: BacktestView }) {
  const summary = result.summary;
  const blocked = Object.entries(summary.blocked).sort((a, b) => b[1] - a[1]);
  const reasons = Object.entries(summary.reasons);
  const endMark = summary.openMarkUsd === null
    ? (result.open ? '期末持仓缺少可用报价' : '期末无持仓')
    : `期末持仓估值 ${signedUsd(summary.openMarkUsd)}${summary.openMarkEstimated ? '（估算）' : ''}${summary.openMarkVarSource ? ` · Var ${VAR_QUOTE_LABELS[summary.openMarkVarSource]}` : ''}`;
  return <div aria-label="回测结果">
    <div className="vl-metrics inset">
      <Metric label="净盈亏" value={signedUsd(summary.netUsd)} tone={tone(summary.netUsd)} foot={`毛 ${signedUsd(summary.grossUsd)} · 成本 ${usd(summary.costUsd)}`} />
      <Metric label="成交" value={`${summary.trades} 笔`} foot={`胜率 ${percent(summary.winRate)} · 平均 ${bps(summary.avgNetBps)} 基点`} />
      <Metric label="最大回撤" value={usd(summary.maxDrawdownUsd)} foot={`平均持有 ${duration(summary.avgHoldMinutes === null ? null : summary.avgHoldMinutes * 60_000)}`} />
      <Metric label="资金费估算" value={signedUsd(summary.fundingUsd)} foot={`${endMark} · 资金费不计入净盈亏`} />
    </div>
    {result.equity.length > 1 ? <div className="vl-chart small"><EquityChart points={result.equity} label="回测累计净盈亏" /></div> : null}
    {summary.alignedSamples > 0 && <p className="vl-note">旧版采集的 {summary.alignedSamples.toLocaleString()} 个样本只记录了对齐时刻的盘口，其中 {summary.alignedOpens.toLocaleString()} 次开仓按该盘口估算。</p>}
    {summary.unknownDecisionSamples > 0 && <p className="vl-note">{summary.unknownDecisionSamples.toLocaleString()} 个样本缺少开仓判断时刻，已排除在开仓依据之外。</p>}
    <p className="vl-note">{result.samples.toLocaleString()} 个样本，{summary.evaluated.toLocaleString()} 个有基线可判断
      {reasons.length ? `；平仓原因：${reasons.map(([key, count]) => `${REASON_LABELS[key] ?? key} ${count}`).join('，')}` : ''}
      {blocked.length ? `；达到入场但没开仓：${blocked.map(([key, count]) => `${key} ${count}`).join('，')}` : ''}
      {result.truncated ? '；成交超过 1000 笔，只列最近 1000 笔' : ''}。</p>
    {result.trades.length ? <TradeTable trades={result.trades.slice(-50).reverse()} /> : null}
  </div>;
}

function ScalpPanel({ data }: { data: SymbolView }) {
  const scalpKey = data.scalpBacktestKey!;
  const fallbackFee = data.a.venue === 'entropy' ? data.fees.a : data.b.venue === 'entropy' ? data.fees.b : null;
  const fee = data.scalpFeeBps !== undefined ? data.scalpFeeBps : fallbackFee;
  const leadSymbol = scalpKey.split('|')[0]?.replace(/^binance:/, '') || 'Binance';
  const [form, setForm] = useState<ScalpForm>(() => scalpForm(fee));
  const [loadedFor, setLoadedFor] = useState(scalpKey);
  const [hours, setHours] = useState(24);
  const [result, setResult] = useState<ScalpView | null>(null);
  const write = useWrite(), clearMessage = write.clear;
  useEffect(() => { if (loadedFor !== scalpKey) { setForm(scalpForm(fee)); setHours(24); setLoadedFor(scalpKey); setResult(null); clearMessage(); } }, [scalpKey, fee, loadedFor, clearMessage]);
  // 首屏费率还没到、之后才拿到：手续费仍空着就补上，用户已填的不动。
  useEffect(() => { if (fee !== null) setForm(current => current.feeBps === '' ? { ...current, feeBps: formatScalpFeeInput(fee) } : current); }, [fee]);
  const body = scalpBody(scalpKey, hours, form);
  const recommendedId = recommendedScalpPresetId(scalpKey);
  const applyPreset = (preset: ScalpPreset) => {
    const p = preset.params;
    setForm(current => ({
      ...current,
      triggerBps: String(p.triggerBps),
      exitBps: String(p.exitBps),
      trailBps: String(p.trailBps ?? 6),
      windowMs: String(p.windowMs),
      limitBps: String(p.limitBps),
      followShare: String(p.followShare),
      exit: p.exit,
      maxHoldSec: String(p.maxHoldSec),
      notionalUsd: String(p.notionalUsd),
    }));
  };
  const set = (patch: Partial<ScalpForm>) => setForm(current => ({ ...current, ...patch }));
  const run = () => {
    if (!body.ok) return;
    void write.run('scalp', () => api<ScalpView>(`${VARLIGHTER_BASE}/backtest`, { body: body.value, timeoutMs: 125_000 }),
      value => { setResult(value); return `回测完成：${value.summary.trades} 笔，净 ${signedUsd(value.summary.netUsd)}`; });
  };
  return <section className="panel" aria-label="单边剥头皮回测">
    <div className="panel-heading"><h2>单边剥头皮回测（{scalpKey}）</h2><span className="muted">Binance 美股永续（{leadSymbol}）逐笔领先触发，只在 Entropy（io）吃单 · 用实盘逐笔录制，最多 72 小时 · 只回测，不下单</span></div>
    <div className="vl-scalp-quick-presets" role="group" aria-label="快捷填入调优预设">
      <span className="muted">调优预设一键填入：</span>
      {SCALP_PRESETS.map(preset => (
        <button
          type="button"
          key={preset.id}
          className={`button ${preset.id === recommendedId ? 'secondary' : 'ghost'}`}
          title={preset.note}
          onClick={() => applyPreset(preset)}
        >
          {preset.name}{preset.id === recommendedId ? '（推荐）' : ''}
        </button>
      ))}
    </div>
    <div className="vl-fields">
      {SCALP_FIELDS.map(field => {
        if (field.key === 'trailBps' && form.exit !== 'trail') return null;
        if (field.key === 'exitBps' && (form.exit === 'hold' || form.exit === 'trail')) return null;
        return <label className="vl-field" key={field.key}>{field.label}{field.unit ? `（${field.unit}）` : ''}
          <input inputMode={field.min < 0 ? 'text' : 'decimal'} value={form[field.key]} onChange={event => set({ [field.key]: event.target.value } as Partial<ScalpForm>)} />
          {field.hint ? <small>{field.hint}</small> : null}</label>;
      })}
      <label className="vl-field">平仓方式<select value={form.exit} onChange={event => {
        const nextExit = event.target.value as ScalpForm['exit'];
        const triggerNum = Number(form.triggerBps.trim());
        const fallbackExit = Number.isFinite(triggerNum) && triggerNum >= 0.5 && triggerNum <= 200 ? String(triggerNum) : '8';
        const exitNum = Number(form.exitBps.trim());
        const badExit = !Number.isFinite(exitNum) || exitNum < 0.5 || exitNum > 200;
        set({
          exit: nextExit,
          ...(nextExit !== 'trail' ? { trailBps: '6' } : {}),
          ...((nextExit === 'hold' || nextExit === 'trail') && (!form.exitBps.trim() || badExit) ? { exitBps: fallbackExit } : {}),
        });
      }}>
        {SCALP_EXIT_OPTIONS.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}</select>
        <small>所有平仓方式都在最长持有到时吃单兜底</small></label>
      <label className="vl-field">撮合取价<select value={form.fillClock} onChange={event => set({ fillClock: event.target.value as ScalpForm['fillClock'] })}>
        {SCALP_FILL_CLOCK_OPTIONS.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}</select>
        <small>交易所时间：按 Entropy 区块时间取撮合时的盘口，下单延迟填发单到上链；旧口径按本机收到的时刻，行情晚到会高估成交</small></label>
    </div>
    <div className="vl-actions">
      <label className="vl-field">回测范围<select value={hours} onChange={event => setHours(Number(event.target.value))}>{SCALP_HOURS.map(value => <option key={value} value={value}>最近 {value} 小时</option>)}</select></label>
      <button type="button" className="button secondary" disabled={!body.ok || write.busy !== null} onClick={run}>{write.busy === 'scalp' ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}回测</button>
      {!body.ok ? <Callout tone="warning" role="status">{body.error}</Callout> : null}
      {write.message ? <Callout tone={write.message.tone}>{write.message.text}</Callout> : null}
    </div>
    {result && result.symbol === scalpKey ? <ScalpResultView result={result} /> : <p className="vl-note">Binance 美股永续领先腿在判断窗口内走了开仓阈值、Entropy 还没跟上，就在 Entropy 同方向发 IOC，按下单延迟后的一档判断是否成交；平仓按所选方式。不模拟挂单量、排队与部分成交，结果偏乐观，见 docs/dexspread.md 第 35、49 节。</p>}
  </section>;
}

function ScalpResultView({ result }: { result: ScalpView }) {
  const s = result.summary;
  const coverage = (side: ScalpView['lead']) => side.rows ? `${side.leg} ${side.rows.toLocaleString()} 行（${stampText(side.firstAt!)} 至 ${stampText(side.lastAt!)}）` : `${side.leg} 没有逐笔`;
  const hows = (Object.keys(SCALP_HOW_LABELS) as (keyof typeof SCALP_HOW_LABELS)[]).filter(how => (s.byHow[how]?.trades ?? 0) > 0);
  return <div aria-label="剥头皮回测结果">
    <div className="vl-metrics inset">
      <Metric label="净盈亏" value={signedUsd(s.netUsd)} tone={tone(s.netUsd)} foot={`每笔 ${usd(result.params.notionalUsd, 0)} · ${result.params.feeBps < 0 ? `每边净返佣 ${formatScalpFeeBps(-result.params.feeBps)} 基点已计` : `每边手续费 ${formatScalpFeeBps(result.params.feeBps)} 基点已扣`}`} />
      <Metric label="平仓" value={`${s.trades} 笔`} foot={`胜率 ${percent(s.winRate)} · 持有中位 ${holdText(s.medianHoldMs)}`} />
      <Metric label="每笔均值" value={`${bps(s.avgNetBps)} 基点`} foot={s.stdErrBps === null ? '笔数不足，没有标准误' : `标准误 ±${plain(s.stdErrBps, 2)} 基点`} />
      <Metric label="最大回撤" value={usd(s.maxDrawdownUsd)} foot={`去掉最好 5 笔 ${signedUsd(s.withoutTop5Usd)}`} />
    </div>
    {result.equity.length > 1 ? <div className="vl-chart small"><EquityChart points={result.equity} label="剥头皮回测累计净盈亏" /></div> : null}
    <p className="vl-note">开仓发单 {s.sent.toLocaleString()} 次，成交 {s.filled.toLocaleString()} 次（{percent(s.sent ? s.filled / s.sent : null)}）
      {result.params.exit === 'flip' ? `；反手发单 ${s.flipSent.toLocaleString()} 次，成交 ${s.flipFilled.toLocaleString()} 次` : ''}
      {hows.length ? `；按平仓方式：${hows.map(how => `${SCALP_HOW_LABELS[how]} ${s.byHow[how].trades} 笔 ${signedUsd(s.byHow[how].netUsd)}`).join('，')}` : ''}。</p>
    <p className="vl-note">前半段 {s.halves[0].trades} 笔 {signedUsd(s.halves[0].netUsd)}，后半段 {s.halves[1].trades} 笔 {signedUsd(s.halves[1].netUsd)}
      {s.bestBps !== null && s.worstBps !== null ? `；最好一笔 ${bps(s.bestBps)} 基点，最差 ${bps(s.worstBps)} 基点` : ''}。</p>
    <p className="vl-note">数据：领先腿 {coverage(result.lead)}；Entropy {coverage(result.entropy)}。{s.unknown ? `${s.unknown.toLocaleString()} 次因某条腿价格不知道（断线、录制缺口）没判断。` : ''}
      {result.clock ? result.clock.used === 'exchange'
        ? `撮合价按交易所时间取：Entropy ${percent(result.entropy.rows ? result.clock.srcRows / result.entropy.rows : null)} 的行带区块时间，其余按滞后中位 ${plain(result.clock.lagMs ?? 0, 0)} 毫秒估。`
        : result.params.fillClock === 'exchange' ? `这段录制带区块时间的行不够（${result.clock.srcRows.toLocaleString()} 行），撮合价按本机接收时间取（旧口径，偏乐观）。` : '撮合价按本机接收时间取（旧口径，偏乐观）。' : ''}
      {s.unclosed ? '期末持仓找不到可用一档，没有计入。' : ''}{result.truncated ? `成交只列最近 ${result.trades.length} 笔，汇总按全部。` : ''}</p>
    {result.trades.length ? <div className="vl-table"><table>
      <thead><tr><th>平仓时间</th><th>方向</th><th className="num">开仓 / 平仓价</th><th className="num">持有</th><th>方式</th><th className="num">净</th></tr></thead>
      <tbody>{[...result.trades].reverse().slice(0, 50).map((trade, index) => <tr key={`${trade.openedAt}-${trade.closedAt}-${index}`}>
        <td>{stampMsText(trade.closedAt)}<small>开 {stampMsText(trade.openedAt)}</small></td>
        <td>{trade.side === 'long' ? '做多' : '做空'}</td>
        <td className="num">{price(trade.entry)} / {price(trade.exit)}</td>
        <td className="num">{holdText(trade.closedAt - trade.openedAt)}</td>
        <td>{SCALP_HOW_LABELS[trade.how]}</td>
        <td className={`num vl-${tone(trade.netUsd) || 'dim'}`}>{signedUsd(trade.netUsd)}<small>{bps(trade.netBps)} 基点</small></td>
      </tr>)}</tbody></table></div> : <TableEmpty>这个范围内没有成交</TableEmpty>}
  </div>;
}

function PlanPanel({ data }: { data: SymbolView }) {
  return <section className="panel" aria-label="下单预演">
    <div className="panel-heading"><h2>下单预演</h2><span className="muted">按最新样本与当前名义金额 {usd(data.params.notionalUsd, 0)} · 只生成计划，不发送</span></div>
    {data.plans.length ? <div className="vl-plans">{data.plans.map(plan => <div className="vl-plan" key={plan.direction}>
      <h3>{directionLabel(plan.direction, data.a.venue, data.b.venue)} {plan.ready ? <Badge tone="ok">可下单</Badge> : <Badge tone="warn">未就绪</Badge>}</h3>
      <div className="vl-table"><table><thead><tr><th>腿</th><th className="num">数量</th><th className="num">预期价</th><th className="num">限价</th></tr></thead>
        <tbody>{plan.legs.map(leg => <tr key={leg.venue}><td>{venueLabel(leg.venue)} {leg.side === 'buy' ? '买入' : '卖出'}<small>{usd(leg.notionalUsd)}</small></td>
          <td className="num">{leg.qty}</td><td className="num">{price(leg.expected)}</td><td className="num">{leg.limit}</td></tr>)}</tbody></table></div>
      <ul className="vl-checklist">{plan.checks.map(check => <li key={check.label} className={check.ok ? 'ok' : 'warn'}>{check.ok ? <CircleCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}<span>{check.label}</span></li>)}</ul>
      <ol>{plan.sequence.map(step => <li key={step}>{step.replace(/^\d+\.\s*/, '')}</li>)}</ol>
      {plan.legs.filter(leg => leg.venue !== 'var').map(leg => <p className="vl-note" key={leg.venue}>{venueLabel(leg.venue)}：<code>{JSON.stringify(leg.fields)}</code></p>)}
    </div>)}</div> : <TableEmpty>还没有样本，无法生成计划</TableEmpty>}
  </section>;
}

export function TradesPanel({ title, trades, empty }: { title: string; trades: readonly LiveTradeView[]; empty: string }) {
  const shown = [...trades].reverse().slice(0, 100);
  return <section className="panel" aria-label={title}>
    <div className="panel-heading"><h2>{title}</h2><span className="muted">{trades.length > shown.length ? `最近 ${shown.length} / ${trades.length} 笔` : `${trades.length} 笔`}</span></div>
    {shown.length ? <TradeTable trades={shown} /> : <TableEmpty>{empty}</TableEmpty>}
  </section>;
}

export function TradeTable({ trades }: { trades: readonly LiveTradeView[] }) {
  return <div className="vl-table"><table>
    <thead><tr><th>平仓时间</th><th>标的 · 方向</th><th className="num">名义</th><th className="num">入场 / 出场价差</th><th className="num">入场基线</th><th className="num">持有</th><th>原因</th><th className="num">毛 / 成本</th><th className="num">净</th></tr></thead>
    <tbody>{trades.map(trade => <tr key={trade.id}>
      <td>{stampText(trade.closedAt)}<small>开 {stampText(trade.openedAt)}</small></td>
      <td>{pairLabel(trade.symbol).symbol}<small>{pairLabel(trade.symbol).short ? `${pairLabel(trade.symbol).short} · ` : ''}{directionLabel(trade.direction, pairLabel(trade.symbol).a, pairLabel(trade.symbol).b)}{trade.estimated ? ' · 估' : ''}</small></td>
      <td className="num">{usd(trade.notionalUsd, 0)}</td>
      <td className="num">{bps(trade.entrySpread)} / {bps(trade.exitSpread)}
        {trade.entryVarSource || trade.exitVarSource ? <small>Var {trade.entryVarSource ? VAR_QUOTE_LABELS[trade.entryVarSource] : '未记录'} / {trade.exitVarSource ? VAR_QUOTE_LABELS[trade.exitVarSource] : '未记录'}</small> : null}</td>
      <td className="num">{bps(trade.entryBaseline)}<small>{REGIME_LABELS[trade.entryRegime]}</small></td>
      <td className="num">{duration(trade.closedAt - trade.openedAt)}</td>
      <td>{reasonLabel(trade.reason)}</td>
      <td className="num">{signedUsd(trade.grossUsd)}<small>{usd(trade.costUsd)}</small></td>
      <td className={`num vl-${tone(trade.netUsd) || 'dim'}`}>{signedUsd(trade.netUsd)}<small>{bps(trade.netBps)} 基点</small></td>
    </tr>)}</tbody></table></div>;
}
