import { useId, useMemo } from 'react';
import { money, payoffAt, payoffCurve, quantityText, signedMoney, utcDate, utcTime } from '../options-form.ts';
import type { CustomPreview, DeskStrategyMode, GreekName, OptionsState, OptionType, Preview, Side } from '../options-types.ts';
import { fixed, formatUs, GREEK_TEXT, number, Panel } from './OptionsShared.tsx';

function PayoffChart({ preview }: { preview: { netCreditUsd: number; legs: readonly { symbol: string; side: Side; optionType: OptionType; strike: number; qty: string }[]; index: number | null; unboundedLoss: boolean } }) {
  const clip = useId();
  const curve = useMemo(() => payoffCurve(preview), [preview]);
  if (!curve) return null;
  const width = 600, height = 220, left = 48, right = 15, top = preview.unboundedLoss ? 40 : 18, bottom = 28;
  const pad = Math.max(50, (curve.max - curve.min) * 0.12), yMin = curve.min - pad, yMax = curve.max + pad;
  const x = (price: number) => left + (price - curve.low) / (curve.high - curve.low) * (width - left - right);
  const y = (pnl: number) => top + (yMax - pnl) / (yMax - yMin) * (height - top - bottom);
  const line = curve.samples.map(point => `${x(point.price).toFixed(1)},${y(point.pnl).toFixed(1)}`).join(' ');
  const zero = y(0), spot = preview.index;
  return <svg className="payoff-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`到期盈亏曲线，非当前持仓浮动盈亏${preview.unboundedLoss ? '。无保护腿，亏损无上限；绘图区仅展示有限价格范围' : ''}`}>
    <defs><clipPath id={clip}><polygon points={`${line} ${x(curve.high).toFixed(1)},${zero.toFixed(1)} ${x(curve.low).toFixed(1)},${zero.toFixed(1)}`} /></clipPath></defs>
    {[0, 1, 2, 3, 4].map(step => { const pnl = yMin + (yMax - yMin) * step / 4; return <g key={step}><line className="grid" x1={left} x2={width - right} y1={y(pnl)} y2={y(pnl)} /><text className="axis" x={5} y={y(pnl) + 3}>{`${pnl >= 0 ? '+' : ''}${formatUs(Math.round(pnl), 0)}`}</text></g>; })}
    <g clipPath={`url(#${clip})`}><rect className="profit-fill" x={left} y={top} width={width - left - right} height={Math.max(0, zero - top)} /><rect className="loss-fill" x={left} y={zero} width={width - left - right} height={Math.max(0, height - bottom - zero)} /></g>
    <line className="zero" x1={left} x2={width - right} y1={zero} y2={zero} />
    <polyline className="curve" points={line} />
    {preview.legs.map(leg => <g key={leg.symbol}><line className="strike" x1={x(leg.strike)} x2={x(leg.strike)} y1={top} y2={height - bottom} /><text className="strike-label" x={x(leg.strike)} y={height - 9}>{formatUs(Math.round(leg.strike), 0)}</text></g>)}
    {spot !== null && spot >= curve.low && spot <= curve.high ? <g><line className="spot" x1={x(spot)} x2={x(spot)} y1={top} y2={height - bottom} /><text className="spot-label" x={x(spot)} y={11}>BTC {formatUs(Math.round(spot), 0)}</text></g> : null}
  </svg>;
}

const CUSTOM_RISK_LABEL: Record<CustomPreview['riskType'], string> = {
  defined: '限定风险',
  calendar_covered: '跨期时间覆盖',
  naked_short: '含裸卖腿',
};

export function StrategyPanel({
  strategy,
  preview,
  customPreview,
  warnings,
  problem,
}: {
  strategy: DeskStrategyMode;
  preview: Preview | null;
  customPreview: CustomPreview | null;
  warnings: readonly string[];
  problem: string | null;
}) {
  const customStats = useMemo(() => {
    if (!customPreview || customPreview.crossExpiry) return { curve: null, current: null };
    return {
      curve: payoffCurve(customPreview),
      current: customPreview.index !== null ? payoffAt(customPreview.index, customPreview) : null,
    };
  }, [customPreview]);
  const presetStats = useMemo(() => ({
    curve: preview ? payoffCurve(preview) : null,
    current: preview && preview.index !== null ? payoffAt(preview.index, preview) : null,
  }), [preview]);
  if (strategy === 'manual_custom') {
    const { curve, current } = customStats;
    const expiryLabel = customPreview
      ? customPreview.crossExpiry
        ? `跨到期日 ${utcDate(customPreview.expiry)} ~ ${utcDate(customPreview.maxExpiry)}`
        : `到期 ${utcDate(customPreview.expiry)}`
      : '';
    return <Panel
      className="strategy-panel"
      title="组合结构"
      detail={<span className="muted">{customPreview ? `自定义组合 · ${CUSTOM_RISK_LABEL[customPreview.riskType]} · ${expiryLabel}` : '自定义组合 · 1–4 腿'}</span>}
      right={customPreview?.crossExpiry ? '跨到期日保守风险估算 · USD' : '到期盈亏曲线按当前报价估算 · USD'}
    >
      {customPreview ? <>
        <div className="strategy-body">
          <div className="legs"><table className="legs-table" aria-label="策略腿"><thead><tr><th scope="col">腿</th><th scope="col">合约</th><th scope="col" className="r">Δ</th><th scope="col" className="r">标记 / 盘口</th><th scope="col" className="r">预估费 / 封顶</th></tr></thead>
            <tbody>{customPreview.legs.map(leg => <tr key={leg.symbol}>
              <td><span className={`leg-mark ${leg.side.toLowerCase()}`} title={`${leg.side === 'Sell' ? '卖出' : '买入'} ${leg.optionType}`}>{leg.side === 'Sell' ? 'S' : 'B'} {leg.optionType[0]}</span></td>
              <td className="leg-symbol">{leg.symbol}<small>{leg.side === 'Sell' ? '卖出' : '买入'} {leg.optionType} · {quantityText(leg.qty)} BTC · {utcDate(leg.expiry)}</small></td>
              <td className="r">{leg.delta === null ? '--' : leg.delta.toFixed(3)}</td>
              <td className="r">{money(leg.mark)} <small>{leg.side === 'Buy' ? `B ${number(leg.bid, 0)}` : `A ${number(leg.ask, 0)}`}</small></td>
              <td className="r">{money(leg.estimatedFeeUsd)} / {money(leg.feeCapUsd)}</td>
            </tr>)}</tbody></table></div>
          <div className="payoff">
            {!customPreview.crossExpiry ? <div className="payoff-chart-wrap"><PayoffChart preview={customPreview} />{customPreview.unboundedLoss ? <p className="payoff-risk">亏损无上限 · 图中仅展示有限价格范围，曲线边缘不是亏损上限。</p> : null}</div>
              : <div className="custom-cross-note"><strong>跨到期日组合 · 不画单一到期盈亏曲线</strong><p>{customPreview.riskType === 'calendar_covered' ? '保守最大亏损按近月到期同步结清远月口径估算；近月交割后若继续持有远月，仍受后续波动率与路径影响。' : '各腿到期日不同，近月腿先到期退役后远月腿继续跟踪。'}</p></div>}
          </div>
        </div>
        <div className="custom-preview-greeks" aria-label="自定义组合 Greeks 与永续摘要">
          <span>组合 Greeks：Δ <b>{customPreview.greeks.delta === null ? '—' : fixed(customPreview.greeks.delta, 4)}</b> · Γ <b>{customPreview.greeks.gamma === null ? '—' : fixed(customPreview.greeks.gamma, 5)}</b> · ν <b>{customPreview.greeks.vega === null ? '—' : fixed(customPreview.greeks.vega, 2)}</b> · Θ <b>{customPreview.greeks.theta === null ? '—' : fixed(customPreview.greeks.theta, 2)}</b></span>
          {customPreview.hedge ? <span className="custom-hedge-badge">同步 BTC 永续：{customPreview.hedge.side === 'Buy' ? '买入开多' : '卖出开空'} {quantityText(customPreview.hedge.qty)} BTCUSDT（按期权实成比例缩放）</span> : null}
        </div>
        <div className="payoff-stats">
          {!customPreview.crossExpiry ? <>
            <div className="payoff-stat"><span>现价对应到期盈亏</span><strong className={current !== null && current >= 0 ? 'profit' : 'loss'}>{money(current)}</strong></div>
            <div className="payoff-stat"><span>最大收益</span><strong className="profit">{customPreview.maxProfitUsd === null ? '无上限' : money(customPreview.maxProfitUsd)}</strong></div>
            <div className="payoff-stat"><span>保守最大亏损</span><strong className="loss">{customPreview.unboundedLoss ? '无上限' : money(customPreview.maxLossUsd)}</strong></div>
            <div className="payoff-stat"><span>盈亏平衡</span><strong>{curve?.breakevens.length ? curve.breakevens.map(point => formatUs(Math.round(point), 0)).join(' / ') : '--'}</strong></div>
          </> : <>
            <div className="payoff-stat"><span>净权利金（按标记）</span><strong className={customPreview.netCreditUsd >= 0 ? 'profit' : 'loss'}>{signedMoney(customPreview.netCreditUsd)}</strong></div>
            <div className="payoff-stat"><span>预估成交净额（含费）</span><strong className={customPreview.estimatedNetUsd >= 0 ? 'profit' : 'loss'}>{signedMoney(customPreview.estimatedNetUsd)}</strong></div>
            <div className="payoff-stat"><span>保守最大亏损</span><strong className="loss">{customPreview.unboundedLoss ? '无上限' : money(customPreview.maxLossUsd)}</strong></div>
            <div className="payoff-stat"><span>预估保证金</span><strong>{money(customPreview.estimatedMarginUsd)}</strong></div>
          </>}
        </div>
        {warnings.length ? <p className="panel-f custom-warnings">{warnings.join('；')}</p> : null}
        {problem ? <p className="panel-f loss" role="status">{problem}</p> : null}
      </> : <div className="strategy-empty">{problem ?? '请从右方编辑区导入策略 JSON、手动添加腿，或在上方期权链点击「买 / 卖」加腿'}</div>}
    </Panel>;
  }
  const { curve, current } = presetStats;
  return <Panel className="strategy-panel" title="组合结构" detail={<span className="muted">{preview?.mode === 'trend_m50' ? `均线择边 · 卖出 ${preview.legs[0]?.optionType ?? ''}` : preview?.mode === 'short_strangle' ? '双侧卖出 · 无保护腿' : '双侧卖出 · 远端保护'}{preview?.expiry ? ` · 到期 ${utcDate(preview.expiry)}` : ''}</span>} right="到期盈亏曲线按当前报价估算 · USD">
    {preview ? <>
      <div className="strategy-body">
        <div className="legs"><table className="legs-table" aria-label="策略腿"><thead><tr><th scope="col">腿</th><th scope="col">合约</th><th scope="col" className="r">Δ / 目标</th><th scope="col" className="r">标记价</th><th scope="col" className="r">预估费 / 封顶</th></tr></thead>
          <tbody>{preview.legs.map(leg => <tr key={leg.symbol}><td><span className={`leg-mark ${leg.side.toLowerCase()}`} title={`${leg.side === 'Sell' ? '卖出' : '买入'} ${leg.optionType}`}>{leg.side === 'Sell' ? 'S' : 'B'} {leg.optionType[0]}</span></td><td className="leg-symbol">{leg.symbol}<small>{leg.side === 'Sell' ? '卖出' : '买入'} {leg.optionType} · {quantityText(leg.qty)} BTC</small></td><td className="r">{leg.delta.toFixed(3)} / {leg.targetDelta.toFixed(2)}</td><td className="r">{money(leg.mark)}</td><td className="r">{money(leg.estimatedFeeUsd)} / {money(leg.feeCapUsd)}</td></tr>)}</tbody></table></div>
        <div className="payoff"><div className="payoff-chart-wrap"><PayoffChart preview={preview} />{preview.unboundedLoss ? <p className="payoff-risk">亏损无上限 · 图中仅展示有限价格范围，曲线边缘不是亏损上限。</p> : null}</div></div>
      </div>
      <div className="payoff-stats">
        <div className="payoff-stat"><span>现价对应到期盈亏</span><strong className={current !== null && current >= 0 ? 'profit' : 'loss'}>{money(current)}</strong></div>
        <div className="payoff-stat"><span>最大收益</span><strong className="profit">{money(preview.maxProfitUsd)}</strong></div>
        <div className="payoff-stat"><span>最大亏损</span><strong className="loss">{preview.unboundedLoss ? '无上限' : money(preview.maxLossUsd)}</strong></div>
        <div className="payoff-stat"><span>盈亏平衡</span><strong>{curve?.breakevens.length ? curve.breakevens.map(point => formatUs(Math.round(point), 0)).join(' / ') : '--'}</strong></div>
      </div>
      {problem ? <p className="panel-f loss" role="status">{problem}</p> : null}
    </> : <div className="strategy-empty">{problem ?? '等待可用策略'}</div>}
  </Panel>;
}

export function GreeksPanel({ state }: { state: OptionsState | null }) {
  const summary = state?.greeks ?? null;
  const missing = [...new Set(Object.values(summary?.missing ?? {}).flat())];
  const status = summary === null ? '等待同步' : summary.status === 'empty' ? summary.positionsAvailable ? '暂无持仓' : '持仓暂不可用'
    : summary.status === 'unavailable' ? summary.positionsAvailable ? '期权行情 Greeks 暂不可用' : '持仓暂不可用'
    : summary.status === 'partial' ? `${missing.length} 个合约缺少部分 Greeks` : `${summary.positionCount} 笔持仓${summary.marketAt ? ` · 行情 ${utcTime(summary.marketAt).slice(6)} UTC` : ''}`;
  const stale = summary?.stale === true && summary.status !== 'empty';
  const names: [GreekName, string][] = [['delta', 'Delta · BTC'], ['gamma', 'Gamma · BTC / USD'], ['vega', 'Vega · USD / 1% IV'], ['theta', 'Theta · USD / 天']];
  return <section className="panel greeks-panel" data-state={summary?.status ?? 'loading'} data-stale={String(stale)} aria-label="持仓 Greeks 汇总">
    <div className="panel-h"><h2>持仓 Greeks 汇总</h2><span className="muted">按当前持仓数量与 Bybit 期权行情聚合</span><div className="right" id="greeksStatus">{stale ? `${status} · 旧` : status}</div></div>
    <div className="pstat">{names.map(([name, label]) => { const value = summary?.totals[name]; const known = typeof value === 'number' && Number.isFinite(value); return <div key={name}><span>{label}</span><b className={`num${known ? '' : ' miss'}`}>{known ? GREEK_TEXT[name](value) : '—'}</b></div>; })}</div>
    <p className="panel-f">买入为正、卖出为负，按持仓数量（BTC）乘以交易所每张合约的 Greek 求和；任一持仓缺少某项 Greek 时该项显示 —，不按 0 计入。</p>
  </section>;
}
