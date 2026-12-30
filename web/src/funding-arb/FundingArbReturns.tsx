import { useListFilters } from '../shared/use-list-filters.ts';
import { Fragment, memo, useMemo, useState } from 'react';
import type {
  FundingArbDetailView,
  FundingArbEconomicsParams,
  FundingArbOpportunityRow,
  FundingArbStateView,
  FundingArbStrategyParams,
} from '../../../src/funding-arb/types.ts';
import type { FundingArbTrackingDetail } from '../../../src/funding-arb/tracking.ts';
import {
  fmtAnnPct,
  fmtBps,
  fmtDateTime,
  fmtInterval,
  fmtPctDirect,
  fmtPrice,
  fundingArbXTick,
  scenarioFields,
  scenarioValues,
  strategyScenarioFields,
  strategyScenarioValues,
  venueLabel,
} from './funding-arb-form.ts';
import { fundingDraftFor, stageFundingDraft } from './funding-arb-portfolio.ts';
import { niceAxis } from '../svg-plot-geometry.ts';
import { SvgPlot, type HoverStore, type PlotLayer } from '../svg-plot.tsx';

const amountFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export const dollars = (n: number | null | undefined, signed = true) => n != null && Number.isFinite(n)
  ? `${n > 0 && signed ? '+' : ''}${amountFormat.format(n)} U` : '—';
const kind = { carry: '持续收息', carryBasis: '开仓价差有利', spike: '短期异常' };
const depthText = { pending: '待核深度', insufficient: '深度不足或未核实', stale: '深度已过期', verified: '深度已核', unsupported: '仅分档报价' };
const duration = (hours: number | null) => hours == null ? '—' : hours.toFixed(1) + ' h';
const windows = [[6, '6h'], [24, '24h'], [72, '3d'], [168, '7d'], [720, '30d']] as const;

export function ScenarioControls({
  value,
  strategyValue,
  showSpotControls = false,
  more: controlledMore,
  onMoreChange,
  apply,
}: {
  value: FundingArbEconomicsParams;
  strategyValue?: Partial<FundingArbStrategyParams>;
  showSpotControls?: boolean;
  more?: boolean;
  onMoreChange?: (next: boolean) => void;
  apply: (v: FundingArbEconomicsParams & FundingArbStrategyParams) => void;
}) {
  const [localMore, setLocalMore] = useState(false);
  const more = controlledMore ?? localMore;
  const setMore = onMoreChange ?? setLocalMore;
  const strat = strategyScenarioValues(strategyValue ?? {});
  return <form className="funding-arb-scenario" onSubmit={event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const next = scenarioValues(value);
    for (const [key] of scenarioFields) next[key] = Number(fields.get(key));
    const nextStratRaw: Partial<FundingArbStrategyParams> = { ...strat };
    for (const [key] of strategyScenarioFields) {
      const raw = fields.get(key);
      if (raw !== null && String(raw).trim() !== '') {
        nextStratRaw[key] = Number(raw);
      }
    }
    apply({ ...scenarioValues(next), ...strategyScenarioValues(nextStratRaw) });
  }}>
    {scenarioFields.map(([key, label, min, max], i) => <label key={key} className="funding-arb-field" hidden={!more && i > 1}>
      {label}
      <input className="funding-arb-input" type="number" name={key} min={min} max={max} step={key === 'holdingHours' ? 1 : 0.01}
        defaultValue={value[key]} required onInvalid={() => setMore(true)}/>
    </label>)}
    {strategyScenarioFields.map(([key, label, min, max]) => <label key={key} className="funding-arb-field" hidden={!more && !showSpotControls}>
      {label}
      <input className="funding-arb-input" type="number" name={key} min={min} max={max} step={key === 'adlSplitMinUsd' ? 1000 : 0.01}
        defaultValue={strat[key]} required onInvalid={() => setMore(true)}/>
    </label>)}
    <button className="funding-arb-mini-btn" type="button" aria-expanded={more} onClick={() => setMore(!more)}>资金与滑点</button>
    <button className="funding-arb-mini-btn accent" type="submit">重新测算</button>
    <span className="funding-arb-scenario-note">
      当前 {value.notional.toLocaleString()} U × {value.holdingHours}h · {value.leverage} 倍 · 缓冲 {value.bufferPct}% · 额外 {value.slippageBps} bp
      {(showSpotControls || more) ? ` · 期现 ${strat.perpLeverage}x + 热备 ${strat.spotUsdcBufferPct}%` : ''}
    </span>
  </form>;
}

export const DraftButton = memo(function DraftButton({ row, stale }: { row: FundingArbOpportunityRow; stale: boolean }) {
  const draft = fundingDraftFor(row);
  if (!draft) return null;
  return <button type="button" className="funding-arb-mini-btn" disabled={stale} onClick={() => {
    const current = fundingDraftFor(row);
    if (current) { stageFundingDraft(current); location.hash = current.href; }
  }}>自动规则草稿</button>;
});

const assumptions = [['unchanged', '维持当前'], ['zero', '回归零'], ['mean', '历史均值']] as const;
const basisText = (bps: number | null | undefined) => bps == null ? '—' : `${bps > 0 ? '+' : ''}${bps.toFixed(2)} bp`;

export function estimateExpired(row: FundingArbOpportunityRow, now: number) {
  const e = row.economics;
  const skewed = (t: number | null | undefined) => t != null && (!Number.isFinite(t) || t > now + 5_000);
  const hasBookSpread = row.book.openSpreadBps !== null || row.book.closeSpreadBps !== null;
  const bookTtl = (venue: FundingArbOpportunityRow['longVenue']) =>
    hasBookSpread ? 60_000 : venue === 'variational' ? 600_000 : 60_000;
  return (e.depthStatus === 'verified' && e.depthAt != null && (now - e.depthAt > 10_000 || skewed(e.depthAt)))
    || now - row.longFundingAt > (row.longVenue === 'variational' ? 90_000 : 300_000) || skewed(row.longFundingAt)
    || now - row.shortFundingAt > (row.shortVenue === 'variational' ? 90_000 : 300_000) || skewed(row.shortFundingAt)
    || (row.longBidAskAt != null && (now - row.longBidAskAt > bookTtl(row.longVenue) || skewed(row.longBidAskAt)))
    || (row.shortBidAskAt != null && (now - row.shortBidAskAt > bookTtl(row.shortVenue) || skewed(row.shortBidAskAt)))
    || (row.longNextFundingAt != null && now >= row.longNextFundingAt)
    || (row.shortNextFundingAt != null && now >= row.shortNextFundingAt);
}

function returnView(row: FundingArbOpportunityRow, now: number, stale: boolean) {
  const { economics: e, basis } = row;
  const expired = stale || estimateExpired(row, now);
  const maker = row.cost.execMode === 'maker';
  const status = maker ? 'Maker 零摩擦参考' : e.status === 'observe' ? '仅观察' : e.kind ? kind[e.kind] : '估算';
  const depth = e.depthStatus === 'verified' && e.depthAt !== null && now - e.depthAt > 10_000 ? 'stale' : e.depthStatus;
  const history = basis?.history;
  const interrupted = history?.latestAt != null && now - history.latestAt > 30 * 60_000;
  const note = basis?.note ?? (interrupted ? '历史盘口采样中断' : history?.note);
  const tone = (n: number | null | undefined) => expired || e.status === 'observe' || !n
    ? 'funding-arb-neutral' : n > 0 ? 'funding-arb-pos' : 'funding-arb-neg';
  const cases = assumptions.map(([key, label]) => {
    const result = key === 'mean' && interrupted ? null : basis?.[key];
    return {
      key, label, exit: basisText(result?.exitBps),
      spread: dollars(result?.spreadUsd), net: dollars(result?.netUsd),
      tone: tone(result?.netUsd), roi: fmtPctDirect(result?.capitalReturnPct, true, 3),
    };
  });
  return {
    cases, note, history, expired,
    status: [
      expired && '上次测算已过期', status, !maker && depthText[depth],
      !row.book.crossCurrency && row.longQuoteCurrency !== 'USDT' && `${row.longQuoteCurrency} 按等值参考`,
    ].filter(Boolean).join(' · '),
  };
}

export const ReturnCell = memo(function ReturnCell({ row, now, stale }: { row: FundingArbOpportunityRow; now: number; stale: boolean }) {
  const e = row.economics;
  const { cases, note, history, status, expired } = returnView(row, now, stale);
  if (!row.basis) return <span>基差不变 {dollars(e.netUsd)} · 暂无情景数据</span>;
  return <div className="funding-arb-cell-stack funding-arb-returns">
    <div className="funding-arb-amounts"><span>资金费 {dollars(e.fundingUsd)}</span><span>成本 {dollars(e.costUsd, false)}</span></div>
    <div className="funding-arb-outcomes">
      <span>平仓基差</span><span>价差收益</span><span>合计净收益</span>
      {cases.map(c => <Fragment key={c.key}>
        <span>{c.label}</span><span>{c.spread}</span><strong className={c.tone}>{c.net}</strong>
      </Fragment>)}
    </div>
    <span className={expired ? 'funding-arb-warn' : 'funding-arb-cell-sub'}>{status}</span>
    <span className="funding-arb-cell-sub">
      {row.basis.note ?? `${history?.window} · ${history?.samples} 组盘口${note ? ' · ' + note : ''}`}
      {e.status !== 'observe' && !expired && ` · 基准回报 ${cases[0]!.roi}`}
    </span>
    {e.status === 'observe' && row.cost.execMode !== 'maker' && !row.basis.note && <span className="funding-arb-cell-sub">{e.reasons[0]}</span>}
  </div>;
});

export function Trend({ row }: { row: FundingArbOpportunityRow }) {
  return <div className="funding-arb-trend" aria-label="已结算年化趋势">{windows.map(([hours,label]) =>
    <span key={hours}>{label} <b>{fmtAnnPct(row.trend?.[hours])}</b></span>)}</div>;
}

export function Projection({ detail, row, now, stale, native }: {
  detail: FundingArbDetailView; row: FundingArbOpportunityRow; now: number; stale: boolean; native: boolean;
}) {
  const e = row.economics, d = detail.depth, t = detail.tracking, st = row.stability;
  const expired = e.depthAt !== null && now - e.depthAt > 10_000;
  const view = returnView(row, now, stale);
  const history = view.history;
  const metrics = [
    ['24h 净额', dollars(e.net24hUsd)], ['72h 净额', dollars(e.net72hUsd)], ['7d 净额', dollars(e.net168hUsd)],
    ['持有期内首次回本', duration(e.paybackHours)], ['可承受基差恶化', fmtBps(e.basisToleranceBps, true)],
    ['双腿占用含缓冲', dollars(e.capitalUsd, false)], ['基准资金回报', fmtPctDirect(e.capitalReturnPct, true, 3)],
    ['模拟往返总成本', dollars(e.costUsd, false)], ['多 / 空结算次数', `${e.longPayments ?? '—'} / ${e.shortPayments ?? '—'}`],
    ['多 / 空成交均价', !expired && e.depthStatus === 'verified' ? `${fmtPrice(d?.long?.vwap)} / ${fmtPrice(d?.short?.vwap)}` : '—'],
    ['深度可容金额约', expired ? '—' : dollars(e.depthCapacityUsd, false)], ['往返深度滑点估计', expired ? '—' : fmtBps(e.depthSlipBps)],
  ];
  return <section className="panel funding-arb-projection" aria-label="持有收益测算">
    <div className="panel-heading">
      <h2>{e.holdingHours} 小时净收益测算</h2>
      {native && <DraftButton row={row} stale={stale || view.expired || expired} />}
    </div>
    <div className="panel-body">
      <div className="funding-arb-return-head">
        <span>开仓中价基差 <strong>{basisText(row.basis?.entryBps)}</strong></span>
        <span className={view.expired ? 'funding-arb-warn' : undefined}>{view.status}</span>
      </div>
      {row.basis ? <div className="table-wrap"><table className="funding-arb-comparison" aria-label="平仓基差情景对照">
        <thead><tr><th scope="col">平仓假设</th>{view.cases.map(c => <th key={c.key} scope="col">{c.label}</th>)}</tr></thead>
        <tbody>
          <tr><th scope="row">平仓基差</th>{view.cases.map(c => <td key={c.key}>{c.exit}</td>)}</tr>
          <tr><th scope="row">资金费收益</th>{view.cases.map(c => <td key={c.key}>{dollars(e.fundingUsd)}</td>)}</tr>
          <tr><th scope="row">价差收益</th>{view.cases.map(c => <td key={c.key}>{c.spread}</td>)}</tr>
          <tr><th scope="row">往返成本</th>{view.cases.map(c => <td key={c.key}>{dollars(e.costUsd, false)}</td>)}</tr>
          <tr className="funding-arb-total"><th scope="row">合计净收益</th>{view.cases.map(c => <td key={c.key} className={c.tone}>{c.net}</td>)}</tr>
          <tr><th scope="row">资金回报</th>{view.cases.map(c => <td key={c.key}>{c.roi}</td>)}</tr>
        </tbody>
      </table></div> : <p>基差不变 {dollars(e.netUsd)} · 暂无情景数据</p>}
      {row.basis?.note && <p className="funding-arb-warn">{row.basis.note}，仅保留基差不变参考值。</p>}
      {history && <p className="muted">历史基差 · {history.window} 内 {history.samples} 组同步盘口
        {history.latestAt !== null && ` · 最新 ${fmtDateTime(history.latestAt)}`}
        {!row.basis?.note && view.note && <span className="funding-arb-warn"> · {view.note}</span>}</p>}
      <p className="muted">基差（bp）=（空腿中价 − 多腿中价）÷ 两腿平均中价 × 10,000。价差收益 ≈ 单腿金额 ×（开仓基差 − 平仓基差）÷ 10,000。净收益 = 资金费 + 价差收益 − 往返成本，先合计再四舍五入。</p>
      <p>按当前费率 {dollars(e.currentFundingUsd)} · 按历史费率 {dollars(e.historyFundingUsd)} · 模拟往返成本 {fmtBps(e.costBps)}</p>
      <p className="muted">按两腿各自结算时间取当前和历史收益较低值，缺历史时仅参考当前费率。{row.cost.execMode === 'maker'
        ? 'Maker 按零摩擦模拟，不保证成交。'
        : 'Taker 成本含双腿点差、手续费和额外滑点，深度已核实时再计入两倍入场滑点。'} 资金回报按净收益除以含缓冲的双腿占用计算。</p>
      <h3>基差不变 · 回本与不同持有期</h3>
      <dl className="funding-arb-metrics">{metrics.map(([name, amount]) => <div key={name}><dt>{name}</dt><dd>{amount}</dd></div>)}</dl>
      {row.spotPerp && row.spotPerpMetrics ? (
        <p className="funding-arb-pos">
          <strong>策略 5A 期现资本效率（{row.spotPerpMetrics.perpLeverage}x 空腿 + {row.spotPerpMetrics.spotUsdcBufferPct}% Spot USDC 热备盾）：</strong>
          总占用 {dollars(row.spotPerpMetrics.capitalRequiredUsd, false)}（{row.spotPerpMetrics.spotSharePct.toFixed(1)}% 现 / {row.spotPerpMetrics.perpMarginSharePct.toFixed(1)}% 永续保 / {row.spotPerpMetrics.bufferSharePct.toFixed(1)}% 热备盾）
          {row.spotPerpMetrics.stakedYieldAnn > 0 ? ` · 含 +${fmtAnnPct(row.spotPerpMetrics.stakedYieldAnn, false)} HYPE 节点质押` : ''}
          {' · '}真实净资本年化 <strong>{fmtAnnPct(row.spotPerpMetrics.netCapitalApr)}</strong>
        </p>
      ) : null}
      {row.dualPositive && row.dualPositiveMetrics ? (
        <p className="funding-arb-pos">
          <strong>策略 2A 双边同收拆分：</strong>
          多腿收息 {fmtAnnPct(row.dualPositiveMetrics.longReceiveAnn)} + 空腿收息 {fmtAnnPct(row.dualPositiveMetrics.shortReceiveAnn)}
          {' = '}毛收息 {fmtAnnPct(row.dualPositiveMetrics.grossTotalAnn)} · 扣除往返摩擦净年化 <strong>{fmtAnnPct(row.dualPositiveMetrics.netAprAfterFriction)}</strong>
        </p>
      ) : null}
      {row.varZeroRwa && row.varZeroRwaMetrics ? (
        <p className="muted">
          <strong>策略 2A Var 0% RWA 净收益口径：</strong>
          纯资金费 {fmtAnnPct(row.varZeroRwaMetrics.pureFundingNetAnn)} − RFQ 点差 {fmtBps(row.varZeroRwaMetrics.rfqSpreadBps)} − 空腿/滑点摩擦
          {' = '}扣费净年化 <strong>{fmtAnnPct(row.varZeroRwaMetrics.netAprAfterFriction)}</strong>（严禁计入已归零的 Variational loss_refund 补贴：$0.00）
        </p>
      ) : null}
      <p className="muted">可承受幅度为负表示仍需基差改善。情景仅供模拟，榜单排序和规则草稿沿用基差不变的测算。</p>
      {e.reasons.length > 0 && <p className="funding-arb-warn">{e.reasons.join(' · ')}</p>}
      {expired && <p className="funding-arb-warn">深度数据已超过 10 秒，请刷新核实。</p>}
      <h3>已结算年化费差</h3><Trend row={row} />
      {st && <p className="muted">稳定度截至 {fmtDateTime(st.latestAt)} · 覆盖 {fmtPctDirect(st.coveragePct, false, 1)} · 样本跨度 {fmtInterval(st.spanHours)} · 最长连续漏采 {duration(st.maxGapHours ?? null)}{st.shortSample && ' · 短样本'}</p>}
      {t && <dl className="funding-arb-metrics">
        <div><dt>连续正费差</dt><dd>{duration(t.positiveHours)}</dd></div>
        <div><dt>历史持续时间中位数 · {t.pastRuns} 段</dt><dd>{duration(t.medianLifeHours)}</dd></div>
        <div><dt>历史回本率 · {t.paybackSamples} 段</dt><dd>{fmtPctDirect(t.paybackPct, false, 1)}</dd></div>
        <div><dt>最差连续 24h 模拟净额</dt><dd>{dollars(t.worst24hUsd)}</dd></div>
      </dl>}
    </div>
  </section>;
}

const basisLayers: PlotLayer[] = [
  { kind: 'line', key: 'openSpreadBps', color: 'var(--accent)', width: 1.8, active: true },
  { kind: 'line', key: 'closeSpreadBps', color: 'var(--warning)', width: 1.6, dash: '5 3', active: true },
];
const profitLayers: PlotLayer[] = [
  { kind: 'line', key: 'netUsd', color: 'var(--emerald)', width: 2, active: true },
  { kind: 'line', key: 'fundingUsd', color: 'var(--accent)', width: 1.6, dash: '4 3', step: true, active: true },
];
const rateLayers: PlotLayer[] = [
  { kind: 'line', key: 'fundingPct', color: 'var(--accent)', width: 1.8, step: true, active: true },
];
type TrackingPoint = FundingArbTrackingDetail['points'][number];
export function ReplayCharts({ tracking, domain, hover, hours }: {
  tracking: FundingArbTrackingDetail; domain: [number,number]; hover: HoverStore; hours: FundingArbDetailView['hours'];
}) {
  const rows = useMemo(() => {
    const result: (TrackingPoint & { time: number })[] = [];
    for (const pt of tracking.points) {
      const prev = result.at(-1);
      if (prev && pt.at - prev.at > 15 * 60_000) result.push({ time: prev.at + 1, at: prev.at + 1, openSpreadBps: null, closeSpreadBps: null, fundingUsd: null, netUsd: null });
      result.push({ ...pt, time: pt.at });
    }
    return result;
  }, [tracking]);
  return <div className="funding-arb-replay">{['basis', tracking.crossCurrency ? 'rate' : 'profit'].map(chart => {
    const rate = chart === 'rate', profit = chart === 'profit';
    let low = 0;
    let high = 0;
    let validCount = 0;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i]!;
      if (rate) {
        const v = r.fundingPct;
        if (typeof v === 'number' && Number.isFinite(v)) {
          validCount++;
          if (v < low) low = v;
          if (v > high) high = v;
        }
      } else if (profit) {
        const a = r.netUsd;
        const b = r.fundingUsd;
        if (typeof a === 'number' && Number.isFinite(a)) {
          validCount++;
          if (a < low) low = a;
          if (a > high) high = a;
        }
        if (typeof b === 'number' && Number.isFinite(b)) {
          validCount++;
          if (b < low) low = b;
          if (b > high) high = b;
        }
      } else {
        const a = r.openSpreadBps;
        const b = r.closeSpreadBps;
        if (typeof a === 'number' && Number.isFinite(a)) {
          validCount++;
          if (a < low) low = a;
          if (a > high) high = a;
        }
        if (typeof b === 'number' && Number.isFinite(b)) {
          validCount++;
          if (b < low) low = b;
          if (b > high) high = b;
        }
      }
    }
    const pad = Math.max((high-low)*0.08, rate ? 0.0001 : 0.01);
    const axis = niceAxis(low-pad, high+pad, 4);
    const label = rate ? '累计已结算资金费率差 (%)' : profit ? '累计资金费与模拟平仓净收益 (U)' : '开平仓盘口基差 (bp)';
    const display = (r: TrackingPoint) => rate ? `累计费率差 ${fmtPctDirect(r.fundingPct, true, 6)}` : profit
      ? `模拟净额 ${dollars(r.netUsd)} · 累计资金费 ${dollars(r.fundingUsd)}`
      : `开 ${fmtBps(r.openSpreadBps, true)} · 平 ${fmtBps(r.closeSpreadBps, true)}`;
    return <section key={label}>
      <h3>{label}</h3>
      <div className="funding-arb-legend">{rate ? <>
        <span><i className="funding-arb-swatch short" />末次采样 {fmtPctDirect(rows.at(-1)?.fundingPct, true, 6)}</span>
        <span>从首个有效双腿盘口起，按等名义累计已结算费率（空 − 多）。跨计价币仅显示费率差，未核实汇率，不估算净额和回本率。</span>
      </> : profit ? <>
        <span><i className="funding-arb-swatch diff" />模拟净额</span><span><i className="funding-arb-swatch short" />已结算资金费</span>
        <span>从首个有效盘口按 {tracking.amountUsd.toLocaleString()} U 模拟入场，按买卖一价估值，未计深度滑点</span>
      </> : <>
        <span><i className="funding-arb-swatch short" />开仓分位 {fmtPctDirect(tracking.openPercentile, false, 1)}</span>
        <span><i className="funding-arb-swatch long" />平仓分位 {fmtPctDirect(tracking.closePercentile, false, 1)}</span>
      </>}</div>
      {validCount > 0 ? <SvgPlot rows={rows} hover={hover} xDomain={domain} yDomain={axis.domain} yTicks={axis.ticks} yTick={v => rate ? `${v}%` : v.toFixed(2)}
        xTick={fundingArbXTick(hours)} layers={rate ? rateLayers : profit ? profitLayers : basisLayers} height={178} label={label}
        references={[{ y:0, color:'var(--text-tertiary)', dash:'4 4' }]} margin={{top:14,right:rate ? 76 : 56,bottom:30}}
        tooltip={r => <div className="chart-tip"><strong>{fmtDateTime(r.time)}</strong>{display(r as TrackingPoint & {time:number})}</div>} />
        : <p className="muted">{rate ? '当前窗口缺少可核对的双腿盘口或结算记录。' : profit ? '尚无可核对的双腿结算与开平仓记录。' : '当前窗口缺少同一时刻的双腿有效盘口。'}</p>}
    </section>;
  })}</div>;
}

const groupLabels = { net: '净收益榜', gap: '实时年化榜', watch: '自选组合' };
export function TrackingPanel({ report }: { report: FundingArbStateView['tracking'] }) {
  const [{ hours, basis }, changeFilters] = useListFilters('funding.tracking', {
    hours: [72, 24, 168], basis: ['book1000', 'depth1000', 'depth10000'],
  });
  const rows = report.stats.filter(r => r.hours === hours && r.method + r.amountUsd === basis);
  return <section className="panel funding-arb-report" aria-label="机会复盘">
    <div className="panel-heading">
      <h2>机会复盘</h2>
      <div className="funding-arb-filter-row">
        <select className="funding-arb-select" aria-label="复盘持有时长" value={hours} onChange={e => changeFilters({ hours: Number(e.target.value) as typeof hours })}>
          {[24,72,168].map(h => <option key={h} value={h}>持有 {h} 小时</option>)}
        </select>
        <select className="funding-arb-select" aria-label="复盘成交口径" value={basis} onChange={e => changeFilters({ basis: e.target.value as typeof basis })}>
          <option value="book1000">买卖一价 · 1,000 U</option><option value="depth1000">深度 · 1,000 U</option><option value="depth10000">深度 · 10,000 U</option>
        </select>
      </div>
    </div>
    <div className="panel-body">
      <p className="muted">每 {report.intervalHours} 小时记录两榜前 {report.topN} 和自选，按固定基准独立跟踪 {report.retentionDays} 天内样本。深度抽查各组首位。掉榜样本保留，缺数与未成交不计入平均净额。</p>
      {!rows.some(r => r.total) ? <p>正在积累样本，首批到期后显示模拟结果。</p> : <>
        <div className="table-wrap"><table className="data"><thead><tr>
          {['来源','入围','待结算','缺数据','未成交','完成','回本率','平均净额','最差单笔','最大回撤','规模衰减'].map((h, i) => <th key={h} className={i > 0 ? 'num' : undefined}>{h}</th>)}
        </tr></thead>
        <tbody>{rows.map(r => <tr key={r.group}><td>{groupLabels[r.group]}</td><td className="num">{r.total}</td><td className="num">{r.pending}</td><td className="num">{r.missing}</td>
          <td className="num">{r.unfilled}</td><td className="num">{r.completed}</td><td className="num">{fmtPctDirect(r.paybackPct, false, 1)}</td><td className="num">{dollars(r.meanNetUsd)}</td>
          <td className="num">{dollars(r.worstNetUsd)}</td><td className="num">{dollars(r.maxDrawdownUsd,false)} · {r.drawdownSamples} 笔</td>
          <td className="num">{fmtBps(r.sizeDecayBps, true)} · {r.matchedSizes} 对</td></tr>)}</tbody></table></div>
        <details><summary>按交易所组合查看模拟贡献</summary>{rows.map(r => <div key={r.group}>
          <strong>{groupLabels[r.group]}</strong>
          {r.contributions.map(c => <p key={c.longVenue + c.shortVenue}>多 {venueLabel(c.longVenue)} / 空 {venueLabel(c.shortVenue)} · {c.count} 笔 · {dollars(c.netUsd)}</p>)}
          {!r.contributions.length && ' · 暂无完整样本'}
        </div>)}</details>
      </>}
    </div>
  </section>;
}
