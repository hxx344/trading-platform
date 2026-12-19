import { Activity, ArrowDownRight, ArrowUpRight, Info, MoveRight } from 'lucide-react';
import { date, stamp } from './MonitorChart.tsx';
import type { Point } from './monitor-history.ts';
import { HYNIX_SPREAD_CHART, HYNIX_WARMUP_DAYS, hynixQuote, hynixWarnings, type HynixQuote } from './monitor-hynix.ts';
import { hynixCandles } from './use-monitor-candles.ts';
import { HynixFundingPanel } from './MonitorFunding.tsx';
import { DualLegMonitorPanel } from './MonitorOil.tsx';

// The Hynix ADR premium on the monitor page, laid out as the workbench's modules/monitor/app/dashboard.tsx (9c652bc) inside
// the hub, where its top bar is hidden; the exchange comparison (M-2c) sits under the chart, the settled funding (M-2d)
// under it, sharing the chart's range.
const QUOTE_PATH = '/api/monitor/hynix/quote';
const usdFormat = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const money = (v: number | undefined) => v === undefined ? '—' : usdFormat.format(v);
const percent = (v: number | undefined) => v === undefined ? '—' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
const signedMoney = (v: number | undefined) => v === undefined ? '—' : `${v > 0 ? '+' : v < 0 ? '−' : ''}${money(Math.abs(v))}`;
const hynixStat = (point: Point) => point.premium;

export function HynixPanel({ onExpired }: { onExpired: () => void }) {
  return <DualLegMonitorPanel<HynixQuote, NonNullable<ReturnType<typeof hynixCandles.peek>>>
    market="hynix" quotePath={QUOTE_PATH} parseQuote={hynixQuote} candles={hynixCandles} warmupDays={HYNIX_WARMUP_DAYS}
    defaultRange={null} defaultMode="premium" errorPrefix="历史行情：" errorFallback="小时 K 线校验失败，将在下一轮自动重试。"
    chartConfig={HYNIX_SPREAD_CHART} chartFootnote="缺失时段曲线断开，不补 0 · 采样 1 小时"
    statValue={hynixStat} extraNotices={hynixWarnings}
    eyebrow={<>SK HYNIX <span>/</span> 000660 · SKHY</>} title="海力士 ADR 价差" smallTag="上市以来"
    subtitle="正股与 ADR 同口径比较 · Binance 永续合约" statusRight="USD · 1 股正股 = 10 份 ADR"
    renderMetrics={({ quote, stats, rangeLabel }) => {
      const current = quote ?? undefined;
      const direction = !current || current.premium >= 0 ? 'positive' : 'negative';
      return <>
        <article className="metric primary-metric"><div className="metric-label">当前 ADR 溢价率<Activity size={16} aria-hidden="true" /></div><div className={`metric-value ${direction}`}>{percent(current?.premium)}</div><div className="metric-foot">每份价差 <b className={direction}>{signedMoney(current?.spread)}</b></div></article>
        <article className="metric"><div className="metric-label"><span className="legend-dot adr" />ADR 价格<span className="ticker">SKHY</span></div><div className="metric-value">{money(current?.adr)}</div><div className="metric-foot">1 份 ADR <span>· SKHYUSDT</span></div></article>
        <article className="metric"><div className="metric-label"><span className="legend-dot ordinary" />正股折算价格<span className="ticker">SKHYNIX</span></div><div className="metric-value">{money(current?.equivalent)}</div><div className="metric-foot">正股 {money(current?.ordinary)} <span>÷ 10</span></div></article>
        <article className="metric"><div className="metric-label">区间平均溢价<span className="ticker">{rangeLabel}</span></div><div className="metric-value">{percent(stats?.mean)}</div><div className="metric-foot">{stats ? `${percent(stats.min)} 至 ${percent(stats.max)}` : '等待行情数据'}</div></article>
      </>;
    }}
    renderFunding={({ range, onRangeChange }) => <HynixFundingPanel range={range} onRangeChange={onRangeChange} onExpired={onExpired} />}
    recentSubtitle="每日最后共同小时 · 起点 UTC" recentHead={<tr><th>日期</th><th>ADR</th><th>正股 ÷ 10</th><th>每份价差</th><th>溢价率</th></tr>} recentColSpan={5}
    renderRecentRow={p => <tr key={p.time}><td>{date(p.time, true)}<small>{new Date(p.time).toISOString().slice(11, 16)}</small></td><td>{money(p.adr)}</td><td>{money(p.equivalent)}</td><td>{signedMoney(p.spread)}</td><td><span className={`premium-pill ${p.premium >= 0 ? 'positive' : 'negative'}`}>{p.premium >= 0 ? <ArrowUpRight size={13} aria-hidden="true" /> : <ArrowDownRight size={13} aria-hidden="true" />}{percent(p.premium)}</span></td></tr>}
    methodPanel={<aside className="method-panel"><div className="section-heading"><h2>如何比较</h2><span className="info-icon"><Info size={17} aria-hidden="true" /></span></div><div className="conversion"><div><span className="instrument-label">韩国正股</span><strong>1 <small>股</small></strong><span>000660 · KRX</span></div><MoveRight size={22} aria-hidden="true" /><div><span className="instrument-label">美国 ADR</span><strong>10 <small>份</small></strong><span>SKHY · NASDAQ</span></div></div><div className="formula"><span>ADR 溢价率</span><code>(ADR ÷ (正股美元价 ÷ 10) − 1) × 100%</code></div><p className="method-note">正数表示 ADR 溢价，负数表示折价。两条行情均来自 Binance 永续合约（SKHYUSDT、SKHYNIXUSDT），与本平台下单的合约一致；价差包含合约基差，并非交易所现货价差。其他交易所的读数见「交易所实时对比」。</p><div className="listing-note"><span>ADR 首次交易</span><b>2026.07.10</b></div></aside>}
    renderSource={data => <div className="source-content"><div><h3>行情来源</h3><p>Binance USDT 本位永续合约：SKHYNIXUSDT（正股，美元计价，已包含韩元兑美元换算）与 SKHYUSDT（ADR）。服务后台每 10 秒读取一次实时报价，使用两个合约的标记价，时间标注为交易所的行情时刻。历史图每 60 秒检查更新，使用已结束的 1 小时 K 线收盘价（最新成交价），仅匹配双方都有成交的小时；不补齐缺失报价。图中时间为该小时起点。v0.123.0 之前的图线取自 Hyperliquid xyz:SKHY / xyz:SKHX，升级后已由 Binance 小时线整体重新回补。</p><a href="https://www.binance.com/en/futures/SKHYUSDT" target="_blank" rel="noopener noreferrer">Binance SKHYUSDT 合约 <ArrowUpRight size={13} aria-hidden="true" /></a></div><div><h3>历史覆盖</h3><p>ADR 于 2026 年 7 月 10 日以 SKHYV 首次交易。小时图不早于当日 14:00 UTC，排除上市前的合约交易。{data ? `当前共同可用行情 ${stamp(data.coverage.firstObservation)} 至 ${stamp(data.coverage.lastObservation)}，共 ${data.coverage.rows.toLocaleString()} 小时；取数时间：${stamp(data.fetchedAt)}。` : '正在检查历史覆盖范围。'} 后台把小时线保存到 monitor.sqlite 并与新行情合并展示，最多保留 400 天。休市时永续合约仍可交易。</p><a href="https://depositaryreceipts.citi.com/adr/guides/pgm_dispabook.aspx?cusip=78392B206&pageId=15&subpageID=111" target="_blank" rel="noopener noreferrer">Citi ADR 换算比例 <ArrowUpRight size={13} aria-hidden="true" /></a><a className="second-source" href="https://news.skhynix.com/en/skhynix-lists-adrs-on-nasdaq/" target="_blank" rel="noopener noreferrer">上市公告 <ArrowUpRight size={13} aria-hidden="true" /></a></div></div>}
    footerLeft="HYNIX / SPREAD" onExpired={onExpired}
  />;
}
