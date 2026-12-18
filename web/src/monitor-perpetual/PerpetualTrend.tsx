// 来自 project-aggregation modules/monitor/app/perpetual-trend.tsx（c84ba27），适配组合快速查看侧栏。

import { memo, useMemo } from "react";
import type { PairQualityHistory } from "../../../src/vendor/perpetual-quality.ts";

const time = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false });
const pct = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(3)}%`;

function PerpetualTrend({ history, now, crossCurrency, error }: { history: PairQualityHistory | undefined; now: number; crossCurrency: boolean; error?: string | null }) {
  const points = history?.priceSeries;
  const valid = useMemo(() => (points ?? []).filter(([at, value]) => Number.isFinite(at) && at > now - 3_600_000 && at <= now && Number.isFinite(value)).slice(-60), [points, now]);
  const chart = useMemo(() => {
    if (valid.length < 2) return null;
    const end = Math.floor(now / 60_000) * 60_000, start = end - 59 * 60_000;
    const values = valid.map(([, value]) => value);
    const lo = Math.min(...values), hi = Math.max(...values), pad = Math.max((hi - lo) * .16, .005);
    const min = lo - pad, max = hi + pad;
    const x = (at: number) => 5 + (at - start) / (end - start) * 274;
    const y = (value: number) => 10 + (max - value) / (max - min) * 112;
    const path = valid.map(([at, value], index) => `${index && at - valid[index - 1][0] <= 60_000 ? "L" : "M"}${x(at).toFixed(2)},${y(value).toFixed(2)}`).join(" ");
    return { path, valid, min, max, start, end, x, y };
  }, [valid, now]);
  const stale = Boolean(history?.spread.lastAt && now - history.spread.lastAt > 180_000);
  const color = stale ? "var(--muted-foreground)" : "var(--accent)";
  return <section className="perp-trend" aria-label="该组合近一小时价差走势">
    <div className="perp-detail-section-title"><h3>近 1h 盘口毛价差</h3><span>{points ? `${valid.length} / 60 个分钟样本` : ""}{stale ? " · 已过期" : ""}</span></div>
    {crossCurrency ? <p className="perp-detail-muted">跨计价币暂不绘制历史，避免混用换汇前后的口径。</p> : chart ? <>
      <svg viewBox="0 0 350 150" role="img" aria-label={`分钟采样毛价差，最低 ${pct(Math.min(...chart.valid.map(p => p[1])))}，最高 ${pct(Math.max(...chart.valid.map(p => p[1])))}，缺失分钟断线`}>
        {[chart.min, (chart.min + chart.max) / 2, chart.max].map(value => <g key={value}>
          <line x1="5" x2="279" y1={chart.y(value)} y2={chart.y(value)} stroke="var(--surface-5)" strokeDasharray="4 4"/>
          <text x="348" y={chart.y(value) + 4} textAnchor="end" fill="var(--muted-foreground)" fontSize="12">{value.toFixed(3)}%</text>
        </g>)}
        <path d={chart.path} fill="none" stroke={color} strokeWidth="1.8"/>
        {chart.valid.map(([at, value], i) => <circle key={at} cx={chart.x(at)} cy={chart.y(value)} r={i === chart.valid.length - 1 ? 3.5 : 1.6} fill={color}><title>{time.format(at)} · {pct(value)}</title></circle>)}
        <text x="5" y="143" fill="var(--muted-foreground)" fontSize="12">{time.format(chart.start)}</text>
        <text x="279" y="143" textAnchor="end" fill="var(--muted-foreground)" fontSize="12">{time.format(chart.end)} 北京时间</text>
      </svg><p className="perp-detail-muted">列表暂停时仍采样，缺失分钟断线。</p>
    </> : !error ? <p className="perp-detail-muted">{points ? "尚不足两个有效分钟样本，观察后自动积累。" : "正在读取该组合的分钟记录…"}</p> : null}
    {!crossCurrency && error ? <p className="perp-quality-notice" role="status">{error}</p> : null}
  </section>;
}

export default memo(PerpetualTrend);
