import { useListFilters } from '../shared/use-list-filters.ts';
import { useMemo, useState } from 'react';
import { capYtExitWindow, evaluateCapYtExit, exitAllocationTiming, type ExitAssumptions } from '../../../src/cap-yt/exit.ts';
import type { CapYtExitSample, CapYtHistoryView, CapYtSnapshotView } from '../../../src/cap-yt/model.ts';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { useLiveResource } from '../use-live-resource.ts';
import {
  CAP_YT_HISTORY_PATH, CAP_YT_HISTORY_POLL_MS, CAP_YT_READ_TIMEOUT_MS,
  fmtCapQty, fmtDateTime, fmtPct, fmtPriceUsd, fmtSignedUsd, fmtUsd, parseCapYtHistory,
} from './cap-yt-form.ts';
import { buildExitPlot, type ExitRow } from './cap-yt-exit-plot.ts';
import { CapYtSettlementPanel } from './CapYtSettlementPanel.tsx';
import { defaultSaleInputs } from './cap-yt-sale.ts';
import { CapYtSalePanel } from './CapYtSalePanel.tsx';

const layers: readonly PlotLayer[] = [
  { kind: 'line', key: 'scenarioK', color: 'var(--accent)', width: 2.4, active: true, dots: 0.5 },
  { kind: 'line', key: 'existingK', color: 'var(--warning)', width: 1.7, active: true, dash: '5 4', dots: 0.5 },
];
const multiple = (v: number | null) => v === null ? '—' : fmtCapQty(v, 3) + '×';

function allocationNote(timing: ReturnType<typeof exitAllocationTiming>) {
  if (!timing?.delayMs) return null;
  const minutes = Math.floor(timing.delayMs / 60_000);
  const delay = minutes < 1 ? '不足 1 分钟' : minutes < 60 ? `${minutes} 分钟`
    : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分钟`;
  return `沿用 ${fmtDateTime(timing.asOf)} 官方快照 · 更新延迟 ${delay}`;
}

function ExitCurve({ current, params, end, onExpired }: {
  current: CapYtExitSample | null; params: ExitAssumptions; end: number; onExpired: () => void;
}) {
  const [{ hours }, changeWindow] = useListFilters('capYt.exitChart', { hours: [24, 168] });
  const hist = useLiveResource<CapYtHistoryView>(CAP_YT_HISTORY_PATH + '?range=7d', {
    intervalMs: CAP_YT_HISTORY_POLL_MS, timeoutMs: CAP_YT_READ_TIMEOUT_MS, parse: parseCapYtHistory, onExpired,
  });
  const plot = useMemo(() => buildExitPlot(hist.data?.exitSamples ?? [], current, end, hours, params),
    [hist.data, current, end, hours, params]);
  const crossing = plot.crossing;
  return <>
    <div className="capyt-chart-head">
      <div className="capyt-head-actions">
        <span className="capyt-badge info">实线 · 补空情景</span>
        <span className="capyt-badge warn">虚线 · 不加空</span>
        <span className="capyt-note">1× 持平</span>
      </div>
      <div className="capyt-seg" role="group" aria-label="退出曲线区间">
        {([24, 168] as const).map(n => <button type="button" key={n} aria-pressed={hours === n}
          className={'capyt-seg-btn' + (hours === n ? ' active' : '')}
          onClick={() => changeWindow({ hours: n })}>{n === 24 ? '24 小时' : '7 天'}</button>)}
      </div>
    </div>
    {hist.error || hist.data?.storage?.error
      ? <p className="capyt-note err">退出历史读取异常，已保留的样本可能不完整。</p> : null}
    {plot.hoverRows.length > 0 ? <div className="capyt-exit-plot"><SvgPlot
      rows={plot.rows} hoverRows={plot.hoverRows} xDomain={plot.xDomain}
      yDomain={plot.axis.domain} yTicks={plot.axis.ticks} yTick={v => fmtCapQty(v, 2) + '×'}
      xTick={at => end - plot.xDomain[0] <= 86_400_000 ? fmtDateTime(at).slice(11, 16) : fmtDateTime(at).slice(5, 16)}
      layers={layers} references={[{ y: 1, color: 'var(--text-secondary)', dash: '3 4' }]}
      margin={{ top: 12, right: 62, bottom: 30 }} label="YT 退出套保覆盖率" height={215}
      tooltip={row => {
        const { point, time, existingK, scenarioK } = row as ExitRow;
        return point ? <div className="capyt-tip">
          <div className="capyt-tip-time">{fmtDateTime(time)}</div>
          <div className="capyt-tip-row"><span>补空情景</span><strong>{multiple(scenarioK)}</strong></div>
          <div className="capyt-tip-row"><span>不加空</span><strong>{multiple(existingK)}</strong></div>
          <div className="capyt-tip-row"><span>现有空单可覆盖新增</span><strong>{fmtPct(point.existingShare * 100, 1)}</strong></div>
          <div className="capyt-tip-row"><span>CAP 参考价</span><strong>{fmtPriceUsd(point.capPriceUsd)}</strong></div>
          <div className="capyt-tip-row"><span>全网合格 YT</span><strong>{fmtCapQty(point.ytTotal, 0)}</strong></div>
        </div> : null;
      }}
    /></div> : <p className="capyt-note">{hist.status === 'loading' ? '正在加载覆盖率…' : '暂无有效覆盖率采样'}</p>}
    <p className="capyt-note">
      {crossing ? `补空情景最近于 ${fmtDateTime(crossing.at)} ${crossing.above ? '回到 1× 及以上' : '跌破 1×'}。` : ''}
      {current ? '' : '曲线仅显示历史采样。'}每 5 分钟保留一次有效快照，按当时的仓位、价格、规模与 APY 结合下方假设重算。缺失时断线。
    </p>
  </>;
}

export function CapYtExitPanel({ data, ready, now, onExpired }: {
  data: CapYtSnapshotView; ready: boolean; now: number; onExpired: () => void;
}) {
  const [sale, setSale] = useState(defaultSaleInputs);
  const [open, setOpen] = useState(false);
  const [extraPct, setExtraPct] = useState('100');
  const [costPct, setCostPct] = useState('0');
  const params = useMemo(() => {
    const extra = Number(extraPct), cost = Number(costPct);
    return extraPct.trim() && costPct.trim() && extra >= 0 && extra <= 100 && cost >= -100 && cost < 100
      ? { extraShare: extra / 100, costRate: cost / 100 } : null;
  }, [extraPct, costPct]);
  const checked = ready ? capYtExitWindow(data, now) : '等待重新获取监控数据';
  const reason = typeof checked === 'string' ? checked : null;
  // 同一份快照的数值固定，只有来源有效性会随逐秒时钟改变。
  const assessment = useMemo(() => checked, [data, reason]);
  const w = typeof assessment === 'string' ? null : assessment;
  const allocation = exitAllocationTiming(data, now);
  const delayNote = allocationNote(allocation);
  const current = allocation?.canSample && w ? w.sample : null;
  const result = w && params ? evaluateCapYtExit(w, params) : null;
  const end = data.generatedAt;
  const timing = w && w.days < 1 ? '持有至到期' : '再持有 24 小时';
  const title = !w || !result ? '暂停评估'
    : w.burn <= 0 ? '底息已覆盖时间衰减'
    : result.existingDelta >= 0 ? '不加空可覆盖净衰减'
    : result.scenarioDelta >= 0 ? '补空情景可覆盖净衰减'
    : result.extraNeeded === null ? '全额套保仍不足，关注退出' : '当前情景未覆盖净衰减';
  return <>
  <CapYtSettlementPanel data={data} now={now} ready={ready} salePct={sale.salePct} delayNote={delayNote} />
  <CapYtSalePanel data={data} assessment={assessment} input={sale} setInput={setSale} delayNote={delayNote} />
  <section className="panel capyt-panel" aria-label="YT 退出评估">
    <div className="section-head">
      <div className="capyt-head-title-row">
        <h2>24 小时套保覆盖率</h2>
        <span className={'capyt-badge ' + (!result ? 'info' : result.scenarioDelta >= 0 ? 'ok' : 'warn')}>{title}</span>
        {result && delayNote ? <span className="capyt-meta capyt-warn-text">{delayNote}</span> : null}
      </div>
      <button className="button secondary xs" type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        {open ? '收起曲线与假设' : '展开动态曲线与假设'}
      </button>
    </div>
    {w && result ? <>
      <dl className="capyt-kv-grid capyt-settlement num">
        <div><dt>不加空 K · 现有空单</dt><dd>{multiple(result.existingK)}</dd></div>
        <div><dt>补空情景 K · 覆盖余量 {extraPct}%</dt><dd>{multiple(result.scenarioK)}</dd></div>
        <div><dt>{timing} · 不加空差额</dt><dd>{fmtSignedUsd(result.existingDelta)}</dd></div>
        <div><dt>{timing} · 补空差额</dt><dd>{fmtSignedUsd(result.scenarioDelta)}</dd></div>
        <div><dt>净衰减 / 新增奖励</dt><dd>{fmtUsd(w.burn)} / {fmtCapQty(w.rewards, 2)} CAP</dd></div>
        <div><dt>现有空单可覆盖新增</dt><dd>{fmtCapQty(Math.min(w.freeShort, w.rewards), 2)} CAP · {fmtPct(w.sample.existingShare * 100, 1)}</dd></div>
        <div><dt>持平还需套保的新增量</dt><dd>{result.extraNeeded === null ? '超过新增奖励' : fmtCapQty(result.extraNeeded, 2) + ' CAP'}</dd></div>
        <div><dt>补空情景持平 CAP 价</dt><dd>{fmtPriceUsd(result.breakEvenPrice, 6)}</dd></div>
      </dl>
      <p className="capyt-note">
        {data.assetStatus.positionsStatus === 'unconfigured' ? '自动持仓未配置，仅计手动记录。' : ''}
        现有空单 {fmtCapQty(data.hedge.totalHedgedCap, 2)} CAP。若现在卖出，按官方已分配量，{data.settlement?.excessShortCap
          ? <strong className="capyt-neg">仍有 {fmtCapQty(data.settlement.excessShortCap, 2)} CAP 超额空单，存在上涨风险</strong>
          : `仍有 ${fmtCapQty(Math.max(0, (data.settlement?.confirmedCap ?? 0) - data.hedge.totalHedgedCap), 2)} CAP 未对冲`}。
        {w.eligible < data.position.totalOnchainYt ? '仅计链上与官方均确认的 YT 奖励，全部链上 YT 计衰减。' : ''}
        {w.burn <= 0 ? '净衰减非正时不计算 K。' : ''}
      </p>
    </> : <p className="capyt-note">{typeof assessment === 'string' ? assessment : '请修正套保假设'}</p>}
    {open ? <>
      {params ? <ExitCurve current={current} params={params} end={end} onExpired={onExpired} /> : null}
      <div className="capyt-form-grid">
        <label className="capyt-field"><span>新增奖励未覆盖部分再套保（%）</span>
          <input type="number" min="0" max="100" step="any" value={extraPct} onChange={e => setExtraPct(e.target.value)} />
        </label>
        <label className="capyt-field"><span>套保至领取的综合净成本（%，净收入填负）</span>
          <input type="number" min="-100" max="99.99" step="any" value={costPct} onChange={e => setCostPct(e.target.value)} />
        </label>
      </div>
      {!params ? <p className="capyt-note err">再套保比例须为 0–100%，净成本须为 −100% 至低于 100%。</p> : null}
      <p className="capyt-footnote">
        K = 可匹配新增奖励 × CAP 参考价 ×（1 − 净成本率）/（YT 衰减 − 扣费底息）。空单先抵扣含小时外推的累计奖励，超出部分按当前价估算可匹配量，未分配前仍有风险。
        净成本涵盖资金费、手续费和基差，按假设重算两条线。未校验追加保证金。卖出后假设已累计奖励仍可领取。
      </p>
    </> : null}
    <p className="capyt-footnote">
      相对现在卖出的增量估值，按当前 APY、CAP 价与全网规模滚动测算。未套保新增按零计，净成本 {params ? costPct + '%' : '—'}，不含 YT 卖出滑点及费用。1× 表示持平，不保证最佳卖点。
    </p>
  </section>
  </>;
}
