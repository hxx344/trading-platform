import { useMemo, useState } from 'react';
import type { FundingArbDetailView, FundingArbEconomicsParams, FundingArbOpportunityRow, FundingArbStateView } from '../../src/funding-arb/types.ts';
import type { FundingArbTrackingDetail } from '../../src/funding-arb/tracking.ts';
import { fmtAnnPct, fmtBps, fmtDateTime, fmtInterval, fmtPctDirect, fmtPrice, fundingArbXTick, scenarioFields, scenarioValues, venueLabel } from './funding-arb-form.ts';
import { fundingDraftFor, stageFundingDraft } from './funding-arb-portfolio.ts';
import { niceAxis } from './svg-plot-geometry.ts';
import { SvgPlot, type HoverStore, type PlotLayer } from './svg-plot.tsx';

export const dollars = (n: number | null | undefined, signed = true) => n != null && Number.isFinite(n)
  ? `${n > 0 && signed ? '+' : ''}${n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} U` : '—';
const kind = { carry: '持续收息', carryBasis: '收息加基差', spike: '短期异常' };
const depthText = { pending: '待核深度', insufficient: '深度不足或未核实', stale: '深度已过期', verified: '深度已核', unsupported: '仅分档报价' };
const duration = (hours: number | null) => hours == null ? '—' : hours.toFixed(1) + ' h';
const windows = [[6, '6h'], [24, '24h'], [72, '3d'], [168, '7d'], [720, '30d']] as const;

export function ScenarioControls({ value, apply }: { value: FundingArbEconomicsParams; apply: (v: FundingArbEconomicsParams) => void }) {
  const [more, setMore] = useState(false);
  return <form className="funding-arb-scenario" onSubmit={event => {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const next = scenarioValues(value);
    for (const [key] of scenarioFields) next[key] = Number(fields.get(key));
    apply(scenarioValues(next));
  }}>
    {scenarioFields.map(([key, label, min, max], i) => <label key={key} className="funding-arb-field" hidden={!more && i > 1}>
      {label}
      <input className="funding-arb-input" type="number" name={key} min={min} max={max} step={key === 'holdingHours' ? 1 : 0.01}
        defaultValue={value[key]} required onInvalid={() => setMore(true)}/>
    </label>)}
    <button className="funding-arb-mini-btn" type="button" aria-expanded={more} onClick={() => setMore(!more)}>资金与滑点</button>
    <button className="funding-arb-mini-btn accent" type="submit">重新测算</button>
    <span className="funding-arb-scenario-note">当前 {value.notional.toLocaleString()} U × {value.holdingHours}h · {value.leverage} 倍 · 缓冲 {value.bufferPct}% · 额外 {value.slippageBps} bp</span>
  </form>;
}

export function DraftButton({ row, stale }: { row: FundingArbOpportunityRow; stale: boolean }) {
  const draft = fundingDraftFor(row);
  if (!draft) return null;
  return <button type="button" className="funding-arb-mini-btn" disabled={stale} onClick={() => {
    const current = fundingDraftFor(row);
    if (current) { stageFundingDraft(current); location.hash = current.href; }
  }}>自动规则草稿</button>;
}

export function ReturnCell({ row, now }: { row: FundingArbOpportunityRow; now: number }) {
  const e = row.economics;
  const expired = e.depthAt != null && now - e.depthAt > 10_000;
  return <div className="funding-arb-cell-stack">
    <strong className={e.status === 'observe' || expired ? 'funding-arb-neutral' : (e.netUsd ?? 0) > 0 ? 'funding-arb-pos' : 'funding-arb-neg'}>{dollars(e.netUsd)}</strong>
    <span className="funding-arb-cell-sub">{e.status === 'observe' ? '仅观察' : e.kind ? kind[e.kind] : '估算'} · {depthText[expired ? 'stale' : e.depthStatus]}</span>
    <span className="funding-arb-cell-sub">{e.status === 'observe' ? e.reasons[0] : `资金回报 ${fmtPctDirect(e.capitalReturnPct, true, 2)}`}</span>
  </div>;
}

export function Trend({ row }: { row: FundingArbOpportunityRow }) {
  return <div className="funding-arb-trend" aria-label="已结算年化趋势">{windows.map(([hours,label]) =>
    <span key={hours}>{label} <b>{fmtAnnPct(row.trend?.[hours])}</b></span>)}</div>;
}

export function Projection({ detail, row, now, stale, native }: {
  detail: FundingArbDetailView; row: FundingArbOpportunityRow; now: number; stale: boolean; native: boolean;
}) {
  const e = row.economics, d = detail.depth, t = detail.tracking, st = row.stability;
  const expired = e.depthAt !== null && now - e.depthAt > 10_000;
  const metrics = [
    ['24h 净额', dollars(e.net24hUsd)], ['72h 净额', dollars(e.net72hUsd)], ['7d 净额', dollars(e.net168hUsd)],
    ['持有期内首次回本', duration(e.paybackHours)], ['可承受基差恶化', fmtBps(e.basisToleranceBps, true)],
    ['双腿占用含缓冲', dollars(e.capitalUsd, false)], ['资金回报', fmtPctDirect(e.capitalReturnPct, true, 3)],
    ['模拟往返总成本', dollars(e.costUsd, false)], ['多 / 空结算次数', `${e.longPayments ?? '—'} / ${e.shortPayments ?? '—'}`],
    ['多 / 空成交均价', !expired && e.depthStatus === 'verified' ? `${fmtPrice(d?.long?.vwap)} / ${fmtPrice(d?.short?.vwap)}` : '—'],
    ['深度可容金额约', expired ? '—' : dollars(e.depthCapacityUsd, false)], ['往返深度滑点估计', expired ? '—' : fmtBps(e.depthSlipBps)],
  ];
  return <section className="panel funding-arb-projection" aria-label="持有收益测算">
    <div className="panel-heading">
      <h2>{e.holdingHours} 小时净收益测算</h2>
      {native && <DraftButton row={row} stale={stale || expired} />}
    </div>
    <div className="panel-body">
      <div className="funding-arb-return-head">
        <ReturnCell row={row} now={now}/>
        <span>按当前费差收付 {dollars(e.currentFundingUsd)} · 按历史收付 {dollars(e.historyFundingUsd)} · 往返成本 {fmtBps(e.costBps)}</span>
      </div>
      <dl className="funding-arb-metrics">{metrics.map(([name, amount]) => <div key={name}><dt>{name}</dt><dd>{amount}</dd></div>)}</dl>
      <p className="muted">按两腿各自结算时间推算，取当前与历史收入较低值，假设基差不变。缺历史时仅参考实时值。可承受幅度为负表示仍需基差改善。深度按入场滑点估算往返。</p>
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
  return <div className="funding-arb-replay">{[false,true].map(profit => {
    const values = rows.flatMap(r => profit ? [r.netUsd, r.fundingUsd] : [r.openSpreadBps,r.closeSpreadBps]).filter(v => v !== null);
    const low = Math.min(...values,0), high = Math.max(...values,0);
    const pad = Math.max((high-low)*0.08,0.01);
    const axis = niceAxis(low-pad, high+pad, 4);
    const label = profit ? '累计资金费与模拟平仓净收益 (U)' : '开平仓盘口基差 (bp)';
    const display = (r: TrackingPoint) => profit
      ? `模拟净额 ${dollars(r.netUsd)} · 累计资金费 ${dollars(r.fundingUsd)}`
      : `开 ${fmtBps(r.openSpreadBps, true)} · 平 ${fmtBps(r.closeSpreadBps, true)}`;
    return <section key={label}>
      <h3>{label}</h3>
      <div className="funding-arb-legend">{profit ? <>
        <span><i className="funding-arb-swatch diff" />模拟净额</span><span><i className="funding-arb-swatch short" />已结算资金费</span>
        <span>从首个有效盘口按 {tracking.amountUsd.toLocaleString()} U 模拟入场，按买卖一价估值，未计深度滑点</span>
      </> : <>
        <span><i className="funding-arb-swatch short" />开仓分位 {fmtPctDirect(tracking.openPercentile, false, 1)}</span>
        <span><i className="funding-arb-swatch long" />平仓分位 {fmtPctDirect(tracking.closePercentile, false, 1)}</span>
      </>}</div>
      {values.length ? <SvgPlot rows={rows} hover={hover} xDomain={domain} yDomain={axis.domain} yTicks={axis.ticks} yTick={v => v.toFixed(2)}
        xTick={fundingArbXTick(hours)} layers={profit ? profitLayers : basisLayers} height={178} label={label}
        references={[{ y:0, color:'var(--text-tertiary)', dash:'4 4' }]} margin={{top:14,right:56,bottom:30}}
        tooltip={r => <div className="chart-tip"><strong>{fmtDateTime(r.time)}</strong>{display(r as TrackingPoint & {time:number})}</div>} />
        : <p className="muted">{profit ? '尚无可核对的双腿结算与开平仓记录。' : '当前窗口缺少同一时刻的双腿有效盘口。'}</p>}
    </section>;
  })}</div>;
}

const groupLabels = { net: '净收益榜', gap: '实时年化榜', watch: '自选组合' };
export function TrackingPanel({ report }: { report: FundingArbStateView['tracking'] }) {
  const [hours, setHours] = useState(72);
  const [basis, setBasis] = useState('book1000');
  const rows = report.stats.filter(r => r.hours === hours && r.method + r.amountUsd === basis);
  return <section className="panel funding-arb-report" aria-label="机会复盘">
    <div className="panel-heading">
      <h2>机会复盘</h2>
      <div className="funding-arb-filter-row">
        <select className="funding-arb-select" aria-label="复盘持有时长" value={hours} onChange={e => setHours(Number(e.target.value))}>
          {[24,72,168].map(h => <option key={h} value={h}>持有 {h} 小时</option>)}
        </select>
        <select className="funding-arb-select" aria-label="复盘成交口径" value={basis} onChange={e => setBasis(e.target.value)}>
          <option value="book1000">买卖一价 · 1,000 U</option><option value="depth1000">深度 · 1,000 U</option><option value="depth10000">深度 · 10,000 U</option>
        </select>
      </div>
    </div>
    <div className="panel-body">
      <p className="muted">每 {report.intervalHours} 小时记录两榜前 {report.topN} 和自选，按固定基准独立跟踪 {report.retentionDays} 天内样本。深度抽查各组首位。掉榜样本保留，缺数与未成交不计入平均净额。</p>
      {!rows.some(r => r.total) ? <p>正在积累样本，首批到期后显示模拟结果。</p> : <>
        <div className="table-wrap"><table className="data"><thead><tr>
          {['来源','入围','待结算','缺数据','未成交','完成','回本率','平均净额','最差单笔','最大回撤','规模衰减'].map(h => <th key={h}>{h}</th>)}
        </tr></thead>
        <tbody>{rows.map(r => <tr key={r.group}><td>{groupLabels[r.group]}</td><td>{r.total}</td><td>{r.pending}</td><td>{r.missing}</td>
          <td>{r.unfilled}</td><td>{r.completed}</td><td>{fmtPctDirect(r.paybackPct, false, 1)}</td><td>{dollars(r.meanNetUsd)}</td>
          <td>{dollars(r.worstNetUsd)}</td><td>{dollars(r.maxDrawdownUsd,false)} · {r.drawdownSamples} 笔</td>
          <td>{fmtBps(r.sizeDecayBps, true)} · {r.matchedSizes} 对</td></tr>)}</tbody></table></div>
        <details><summary>按交易所组合查看模拟贡献</summary>{rows.map(r => <div key={r.group}>
          <strong>{groupLabels[r.group]}</strong>
          {r.contributions.map(c => <p key={c.longVenue + c.shortVenue}>多 {venueLabel(c.longVenue)} / 空 {venueLabel(c.shortVenue)} · {c.count} 笔 · {dollars(c.netUsd)}</p>)}
          {!r.contributions.length && ' · 暂无完整样本'}
        </div>)}</details>
      </>}
    </div>
  </section>;
}
