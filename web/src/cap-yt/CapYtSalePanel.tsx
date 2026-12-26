import { memo, useMemo, useState } from 'react';
import type { capYtExitWindow } from '../../../src/cap-yt/exit.ts';
import type { CapYtSnapshotView } from '../../../src/cap-yt/model.ts';
import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import { fmtCapQty, fmtCompactNum, fmtCompactUsd, fmtDateTime, fmtPct, fmtPriceUsd, fmtSignedUsd, fmtUsd } from './cap-yt-form.ts';
import { defaultSaleInputs, projectSale, saleStress, type SaleInputs, type SalePoint } from './cap-yt-sale.ts';
import { CapYtSaleStress } from './CapYtSaleStress.tsx';

type Projection = Exclude<ReturnType<typeof projectSale>, string>;
const modes = [['recent', '近期变幅'], ['flat', '维持现值'], ['custom', '自定义到期值']] as const;
const layers: readonly PlotLayer[] = [
  { kind: 'line', key: 'value', color: 'var(--accent)', width: 2.5, active: true },
];
const shortDate = (time: number) => fmtDateTime(time).slice(5, 10).replace('-', '/');
const when = (pt: SalePoint, r: Projection) => pt === r.today ? '现在' : pt === r.last ? '到期' : '持有 ' + r.rows.indexOf(pt) + ' 天';

function SalePlot({ result: r }: { result: Projection }) {
  const { today, best, last, rows } = r;
  const min = Math.min(...rows.map(v => v.value));
  const padding = Math.max(0.01, (best.value - min) * 0.05);
  const axis = niceAxis(min - padding, best.value + padding, 5);
  const label = today.net === null ? '较现在增减' : '预计净收益';
  const pin = (best.time - today.time) / (last.time - today.time);
  return <>
    <dl className="capyt-kv-grid capyt-settlement capyt-sale-stats num">
      <div><dt>情景最高点 · {when(best, r)}</dt><dd>{fmtDateTime(best.time).slice(0, 10)}</dd></div>
      <div><dt>{today.net === null ? '最多比现在增加' : '最高净收益'}</dt><dd>{fmtSignedUsd(best.value)}</dd></div>
      <div><dt>{today.net === null ? '相对到期优势' : '比现在卖出多得'}</dt><dd>{fmtSignedUsd(best.value - (today.net === null ? last.value : today.value))}</dd></div>
      <div><dt>{today.net === null ? '到期较现在增减' : '持有到期净收益'}</dt><dd>{fmtSignedUsd(last.value)}</dd></div>
    </dl>
    <div className="capyt-chart-head">
      <div className="capyt-head-actions">
        <span className="capyt-badge info">{label} · USD</span>
        <span className="capyt-note">虚线 · 现在卖出 {fmtSignedUsd(today.value)}</span>
      </div>
      <span className="capyt-note">{shortDate(today.time)} 至 {shortDate(last.time)} · 每 24 小时及到期点</span>
    </div>
    <div className="capyt-sale-plot">
      <SvgPlot label={'逐日卖出 YT ' + label} rows={rows} layers={layers} height={257}
        margin={{ top: 35, right: 74, bottom: 31 }}
        xDomain={[today.time, last.time]} xTick={time => last.time - today.time < 3 * 86_400_000 ? fmtDateTime(time).slice(5) : shortDate(time)}
        yDomain={axis.domain} yTicks={axis.ticks} yTick={v => Math.abs(v) < 1e5 ? fmtCapQty(v, 2) : fmtCompactUsd(v)}
        references={[{ y: today.value, color: 'var(--text-secondary)', dash: '4 5' }]}
        overlay={({ x, y }) => <g className="capyt-sale-peak" pointerEvents="none">
          <line x1={x(best.time)} x2={x(best.time)} y1={22} y2={y(best.value)} stroke="var(--warning)" strokeDasharray="3 3"/>
          <circle cx={x(best.time)} cy={y(best.value)} r={5} stroke="var(--surface-1)" strokeWidth={2} fill="var(--warning)"/>
          <text x={x(best.time)} y={15} textAnchor={pin < .3 ? 'start' : pin > .7 ? 'end' : 'middle'} fill="var(--warning)">
            最高 · {shortDate(best.time)}
          </text>
        </g>}
        tooltip={row => {
          const v = row as SalePoint;
          return <div className="capyt-tip">
            <div className="capyt-tip-time">{fmtDateTime(v.time)}{v === best ? ' · 最高点' : ''}</div>
            <div className="capyt-tip-row"><span>{label}</span><strong>{fmtSignedUsd(v.value)}</strong></div>
            {v.net !== null ? <div className="capyt-tip-row"><span>比现在卖出</span><strong>{fmtSignedUsd(v.value - today.value)}</strong></div> : null}
            <div className="capyt-tip-row"><span>YT 回收 / 新底息</span><strong>{fmtUsd(v.proceeds)} / {fmtUsd(v.interest)}</strong></div>
            <div className="capyt-tip-row"><span>CAP 价 / 全网 YT</span><strong>{fmtPriceUsd(v.price, 5)} / {fmtCompactNum(v.total, 2)}</strong></div>
            <div className="capyt-tip-row"><span>新增 / 补空 CAP</span><strong>{fmtCapQty(v.rewards)} / {fmtCapQty(v.extraQty)}</strong></div>
            <div className="capyt-tip-row"><span>累计 CAP 估值</span><strong>{fmtUsd(v.capValue)}</strong></div>
            <div className="capyt-tip-row"><span>空单盈亏 / 成本</span><strong>{fmtSignedUsd(v.hedgePnl)} / {fmtUsd(v.carry)}</strong></div>
          </div>;
        }}
      />
    </div>
  </>;
}

export const CapYtSalePanel = memo(function CapYtSalePanel({ data, assessment, input, setInput, delayNote }: {
  input: SaleInputs; setInput: (input: SaleInputs) => void;
  data: CapYtSnapshotView; assessment: ReturnType<typeof capYtExitWindow> | string; delayNote: string | null;
}) {
  const [detail, setDetail] = useState(false);
  const [curve, setCurve] = useState(false);
  const { extraPct, carryPct, salePct, endTvlMillions } = input;
  const stress = useMemo(() => saleStress(data, assessment, { ...defaultSaleInputs, extraPct, carryPct, salePct, endTvlMillions }),
    [data, assessment, extraPct, carryPct, salePct, endTvlMillions]);
  const result = useMemo(() => !curve ? null : typeof assessment === 'string' ? assessment : projectSale(data, assessment, input),
    [curve, data, assessment, input]);
  const r = typeof result === 'string' ? null : result;
  const field = (key: Exclude<keyof SaleInputs, 'mode'>, text: string) => <label className="capyt-field">
    <span>{text}</span><input type="number" step="any" value={input[key]} onChange={e => setInput({ ...input, [key]: e.target.value })} />
  </label>;
  const choose = (mode: SaleInputs['mode']) => {
    if (input.mode === mode) return;
    const price = r?.path.endPrice ?? data.market.capPriceUsd, total = r?.path.endTotal ?? data.campaign.ytTotal;
    setInput({ ...input, mode, ...(mode === 'custom' && !input.endPrice && !input.endMillions ? {
      endPrice: price ? String(+price.toFixed(8)) : '', endMillions: total ? String(Math.ceil(total * 1e4) / 1e10) : '',
    } : {}) });
  };
  return <section className="panel capyt-panel" aria-label="YT 持有临界条件">
    <div className="section-head">
      <div className="capyt-head-title-row">
        <h2>YT 持有临界条件</h2>
        <span className="capyt-badge info">{typeof stress === 'string' ? '暂停测算' : '到期 ' + fmtDateTime(data.campaign.maturityAt).slice(0, 10)}</span>
        {typeof stress !== 'string' && delayNote ? <span className="capyt-meta capyt-warn-text">{delayNote}</span> : null}
      </div>
      <button className="button secondary xs" type="button" aria-expanded={detail} onClick={() => setDetail(!detail)}>套保与费用假设</button>
    </div>
    {detail ? <div className="capyt-form-grid">
      {field('extraPct', '逐日补空比例（%）')}{field('carryPct', '空单年净成本（%，收入填负）')}
      {field('salePct', 'YT 卖出手续费与滑点（%）')}
      {field('endTvlMillions', '到期 Total TVL（百万美元，留空不变）')}
      <div className="capyt-form-actions"><button type="button" className="button secondary xs" onClick={() => setInput(defaultSaleInputs)}>恢复默认情景</button></div>
    </div> : null}
    <CapYtSaleStress result={stress}/>
    {typeof stress !== 'string' &&
      <p className="capyt-note">
        {data.assetStatus.positionsStatus === 'unconfigured' ? '仅计手动记录。' : ''}
        现有空单 {fmtCapQty(data.hedge.totalHedgedCap)} CAP
        {stress.knownEntry && data.hedge.totalHedgedCap > 0 ? '，均价 ' + fmtPriceUsd(data.hedge.weightedEntryPriceUsd, 6) : ''}。
        {stress.path.extra ? '每日补空未覆盖新增的 ' + fmtPct(stress.path.extra * 100) + '。' : '不追加空单。'}
        空单年净成本 {fmtPct(stress.path.carry * 100)}，YT 卖出损耗 {fmtPct(stress.path.sale * 100)}。
        假设已累计奖励保留至活动结束领取，退出时按当日价格估值并模拟平空，未计基差及领取前价格变动。
      </p>
    }
    <div className="capyt-chart-head">
      <span className="capyt-note">隐含 APY {fmtPct(data.market.impliedApyPct)} · 底层 APY {fmtPct(data.market.underlyingApyPct)} · 本次测算固定</span>
      <button className="button secondary xs" type="button" aria-expanded={curve} onClick={() => setCurve(!curve)}>
        {curve ? '收起逐日卖出情景' : '展开逐日卖出情景'}
      </button>
    </div>
    {curve && <>
      <div className="section-head">
        <div className="capyt-head-title-row">
          <h2>逐日卖出 YT</h2>
          <span className="capyt-badge info">{!r ? '暂停测算' : r.missing.length ? '仅比较差额' : '净收益测算'}</span>
        </div>
        <div className="capyt-seg" role="group" aria-label="CAP 与全网 YT 路径">
          {modes.map(([id, name]) => <button className={'capyt-seg-btn' + (input.mode === id ? ' active' : '')}
            key={id} type="button" aria-pressed={input.mode === id} onClick={() => choose(id)}>{name}</button>)}
        </div>
      </div>
      {input.mode === 'custom' ? <div className="capyt-form-grid">
        {field('endPrice', '到期 CAP 价格（USD）')}{field('endMillions', '到期全网合格 YT（百万）')}
      </div> : null}
      {r ? <>
        {r.missing.length ? <p className="capyt-note">缺少 {r.missing.join('、')}，仅展示比现在卖出多得或少得的金额。固定成本不影响日期排序。</p> : null}
        <SalePlot result={r}/>
        <p className="capyt-note-text">
          CAP {fmtPriceUsd(r.path.price)} → {fmtPriceUsd(r.path.endPrice)}，全网合格 YT {fmtCompactNum(r.path.total)} → {fmtCompactNum(r.path.endTotal)}。
          {r.path.recent ? '按 ' + shortDate(r.path.recent.at) + ' 至今的涨跌幅线性变化一次，期限不足时按比例缩短。'
            : input.mode === 'recent' ? '缺少 24 小时至 7 天前的参考行情，暂按现值不变。'
              : input.mode === 'custom' ? '从现值线性过渡至到期值。' : '价格与规模保持不变。'}
          {r.expansion !== null ? '情景于 ' + shortDate(r.today.time + r.expansion * 86_400_000) + ' Total TVL 达到扩容门槛。' : ''}
        </p>
      </> : typeof result === 'string' && result !== stress && <p className="capyt-note err">{result}</p>}
      <p className="capyt-footnote">
        净收益 = YT 卖出净额 + 新增净底息 + 累计 CAP 估值 + 空单盈亏 − 未来空单成本 − 净投入。
        净投入已扣实收底息{data.settlement?.cash ? '和 Binance 空单历史净收支 ' + fmtSignedUsd(data.settlement.cash.netUsd) : ''}，其他平台历史收支未计。
        未计此前未领底息。路径选择只影响逐日情景，最高点仅对当前情景有效。日期为本地时间，同分取最早。
      </p>
    </>}
  </section>;
});
