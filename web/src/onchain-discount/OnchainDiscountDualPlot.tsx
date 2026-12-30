// 双联同步曲线：上图折价率走势（%），下图链上总供给阶梯曲线（Total Supply），直观区分「纯砸盘」与「超发/桥涌入」。
import { memo, useMemo, useState } from 'react';
import type { OnchainDiscountDetailPoint } from '../../../src/onchain-discount/types.ts';
import { SvgPlot, createHoverStore } from '../svg-plot.tsx';
import {
  buildLinearTicks,
  computeNumericDomain,
  formatDiscountPct,
  formatPriceUsd,
  formatSupplyCompact,
} from './onchain-discount-form.ts';

const fmtTimeTick = (ts: number) => {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '—';
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
};

type PlotRow = {
  time: number;
  discountPct: number | null;
  totalSupply: number | null;
  fairPriceUsd: number | null;
  onchainPriceUsd: number | null;
  exchangeRate: number | null;
};

export const OnchainDiscountDualPlot = memo(function OnchainDiscountDualPlot({
  targetId,
  range,
  tokenSymbol,
  series,
  alertThresholdPct,
}: {
  targetId: string;
  range: string;
  tokenSymbol: string;
  series: readonly OnchainDiscountDetailPoint[];
  alertThresholdPct: number;
}) {
  const [hover] = useState(createHoverStore);

  const rows = useMemo<PlotRow[]>(() => series.map(pt => ({
    time: pt.ts,
    discountPct: pt.discountPct,
    totalSupply: pt.totalSupplyFormatted,
    fairPriceUsd: pt.fairPriceUsd,
    onchainPriceUsd: pt.onchainPriceUsd,
    exchangeRate: pt.onchainExchangeRate,
  })), [series]);

  const xDomain = useMemo<readonly [number, number]>(() => {
    if (rows.length === 0) return [0, 1];
    const start = rows[0]!.time;
    const end = rows[rows.length - 1]!.time;
    return end > start ? [start, end] : [start - 60_000, start + 60_000];
  }, [rows]);

  const discountDomain = useMemo(
    () => computeNumericDomain([...rows.map(r => r.discountPct), 0, alertThresholdPct], [-1, 5], 1.0),
    [rows, alertThresholdPct],
  );
  const supplyDomain = useMemo(
    () => computeNumericDomain(rows.map(r => r.totalSupply), [0, 100], 1e-6),
    [rows],
  );

  const discountTicks = useMemo(() => buildLinearTicks(discountDomain, 4), [discountDomain]);
  const supplyTicks = useMemo(() => buildLinearTicks(supplyDomain, 4), [supplyDomain]);

  if (rows.length < 2) {
    return <p className="muted">历史采样点不足 2 条，等待后续轮询自动绘制折价率与总供给对照曲线。</p>;
  }

  const resetKey = `${targetId}:${range}`;
  return <div className="od-plot-stack">
    <div className="od-plot-card">
      <div className="od-plot-title">
        <strong>折价率走势（正值 = 链上折价，虚线 = {alertThresholdPct}% 告警线）</strong>
        <span className="muted">{rows.length} 个采样点</span>
      </div>
      <SvgPlot
        rows={rows}
        xDomain={xDomain}
        yDomain={discountDomain}
        yTicks={discountTicks}
        yTick={v => `${v.toFixed(1)}%`}
        xTick={null}
        layers={[
          { kind: 'area', key: 'discountPct', lower: 0, fill: 'var(--error)', opacity: 0.14 },
          { kind: 'line', key: 'discountPct', color: 'var(--error)', width: 2, active: true },
        ]}
        references={[
          { y: 0, color: 'var(--border)', dash: '2 4' },
          { y: alertThresholdPct, color: 'var(--warning)', dash: '4 4' },
        ]}
        margin={{ top: 10, right: 64, bottom: 10 }}
        height={170}
        label={`${tokenSymbol} 链上折价率走势`}
        hover={hover}
        resetKey={resetKey}
        tooltip={raw => {
          const r = raw as PlotRow;
          return <div className="svg-plot-tooltip-body">
            <div>{fmtTimeTick(r.time)}</div>
            <div><strong>{formatDiscountPct(r.discountPct)}</strong></div>
            <div>链上 {formatPriceUsd(r.onchainPriceUsd)} / 锚价 {formatPriceUsd(r.fairPriceUsd)}</div>
            {r.exchangeRate !== null ? <div>LST 汇率 {r.exchangeRate.toFixed(6)}</div> : null}
          </div>;
        }}
      />
    </div>

    <div className="od-plot-card">
      <div className="od-plot-title">
        <strong>链上总供给走势（Total Supply，阶跃上升 = 增发/跨链铸入）</strong>
        <span className="muted">{tokenSymbol}</span>
      </div>
      <SvgPlot
        rows={rows}
        xDomain={xDomain}
        yDomain={supplyDomain}
        yTicks={supplyTicks}
        yTick={v => formatSupplyCompact(v)}
        xTick={fmtTimeTick}
        layers={[
          { kind: 'line', key: 'totalSupply', color: 'var(--info)', width: 2, step: true, active: true },
        ]}
        margin={{ top: 10, right: 64, bottom: 28 }}
        height={170}
        label={`${tokenSymbol} 链上总供给走势`}
        hover={hover}
        resetKey={resetKey}
        tooltip={raw => {
          const r = raw as PlotRow;
          return <div className="svg-plot-tooltip-body">
            <div>{fmtTimeTick(r.time)}</div>
            <div><strong>供给 {formatSupplyCompact(r.totalSupply)} {tokenSymbol}</strong></div>
            <div>{formatDiscountPct(r.discountPct)}</div>
          </div>;
        }}
      />
    </div>
  </div>;
});
