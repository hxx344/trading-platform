import type { ReactNode } from 'react';
import type { Quote, Market } from '../../src/crossex/market.ts';
import type { Pricing } from '../../src/crossex/pricing.ts';
import { clock, stamp } from './labels.ts';
import { num, VENUE } from './crossex-form.ts';
import { Callout } from './StateViews.tsx';

export function Metric({ name, value, tone }: { name: string; value: ReactNode; tone?: 'up' | 'down' | 'warn' }) {
  return <div className="cx-metric"><span>{name}</span><strong className={tone && 'cx-' + tone}>{value}</strong></div>;
}

function QuoteCard({ quote, now, long }: { quote: Quote; now: number; long: boolean }) {
  const expired = !quote.at || now - quote.at >= 6000 || !quote.markAt || now - quote.markAt >= 12000;
  const funding = quote.funding !== null && quote.nextFunding !== null && quote.nextFunding > now && !expired;
  return <section className="cx-quote">
    <div className="cx-line">
      <h3 className={long ? 'cx-up' : 'cx-down'}>{VENUE[quote.venue]} · {long ? '多' : '空'}</h3>
      <small className={expired || quote.error ? 'cx-warn' : 'muted'}>{!quote.at ? '未连接' : (expired ? '陈旧 ' : '') + clock(quote.at)}</small>
    </div>
    <div className="cx-book">
      <Metric name="买一" value={num(quote.bid, 6)} />
      <Metric name="卖一" value={num(quote.ask, 6)} />
      <Metric name="标记价" value={num(quote.mark, 6)} />
    </div>
    <div className="cx-line">
      <span>资金费率 <b>{funding ? num(Number(quote.funding) * 100, 6) + '%' : '—'}</b></span>
      <span>下次 {funding ? stamp(quote.nextFunding) : '—'}</span>
    </div>
    {quote.error && <p className="err">{quote.error}</p>}
  </section>;
}

export function Quotes({ market, pricing, now }: { market: Market; pricing: Pricing | null; now: number }) {
  const valid = pricing && now < pricing.expiresAt && Math.abs(market.gate.at - market.short.at) <= 2000;
  return <section className="panel cx-quotes">
    <div className="panel-heading"><h2>双腿盘口</h2><small className="muted">USDT / 股 · 交易所原生深度 · 本地时间</small></div>
    <div className="cx-two">
      <QuoteCard quote={market.gate} now={now} long />
      <QuoteCard quote={market.short} now={now} long={false} />
    </div>
    <div className="cx-metrics cx-summary">
      <Metric name="开仓价差 · bp" value={num(valid ? pricing.open?.spreadBps : null, 2)} />
      <Metric name="平仓价差 · bp" value={num(valid ? pricing.close?.spreadBps : null, 2)} />
      <Metric name="往返费用 · USDT" value={num(valid ? pricing.roundTripFee : null, 2)} />
      <Metric name="即开即平净额 · USDT" value={num(valid ? pricing.roundTripPnl : null, 2)} />
    </div>
    <div className="panel-body">
      <div className="cx-line"><b>本批 {num(pricing?.next, 8)} 股 · 深度均价</b><span>价差 =（卖价 − 买价）÷ 买价</span></div>
      <table className="cx-compare">
        <thead><tr><th>方向</th><th>Gate</th><th>{VENUE[market.short.venue]}</th><th>手续费</th></tr></thead>
        <tbody>
          <tr><th>开仓</th><td>买 {num(valid ? pricing.open?.gateVwap : null, 6)}</td><td>卖 {num(valid ? pricing.open?.shortVwap : null, 6)}</td><td>{num(valid ? pricing.open?.fee : null, 2)}</td></tr>
          <tr><th>平仓</th><td>卖 {num(valid ? pricing.close?.gateVwap : null, 6)}</td><td>买 {num(valid ? pricing.close?.shortVwap : null, 6)}</td><td>{num(valid ? pricing.close?.fee : null, 2)}</td></tr>
        </tbody>
      </table>
      <small className="muted">以上按一批模拟，净额已扣手续费，不含股息差及资金费。深度不足或报价过期时显示「—」。</small>
    </div>
  </section>;
}

function capacity(quote: Quote, now: number) {
  if (quote.capacityError) return <span className="cx-warn">{quote.capacityError}</span>;
  if (!quote.capacityAt || now - quote.capacityAt >= 6000) return <span className="cx-warn">待刷新</span>;
  return quote.capacity === null ? '未列低容量' : num(quote.capacity, 2);
}

export function Risk({ market, pricing, now, live, busyJob }: { market: Market; pricing: Pricing | null; now: number; live: boolean; busyJob: boolean }) {
  const { gate, short } = market;
  const risk = (q: Quote) => q.venue === 'GATE' ? pricing?.gate : pricing?.short;
  const leverage = (value?: string) => value ? value + '×' : '—';
  const rows: [string, (q: Quote) => ReactNode][] = [
    ['名义价值', q => num(risk(q)?.notional, 2)],
    ['档位 / 上限杠杆', q => risk(q) ? '第 ' + risk(q)!.tier + ' 档 / ' + leverage(risk(q)!.maxLeverage) : '—'],
    ['默认 / ' + (live ? '实际杠杆' : '模拟杠杆'), q => leverage(q.rule?.defaultLeverage) + ' / ' + leverage(risk(q)?.leverage)],
    ['挂单 IM', q => num(risk(q)?.orderIM, 2)],
    ['持仓 IM / MM', q => num(risk(q)?.positionIM, 2) + ' / ' + num(risk(q)?.positionMM, 2)],
    ['可开额度', q => capacity(q, now)],
    ['单笔限价上限 · 股', q => num(q.rule?.maxLimit, 8)],
    ['单笔市价上限 · 股', q => num(q.rule?.maxMarket, 8)],
    ['最小股数 / 步长', q => num(q.rule?.min, 8) + ' / ' + num(q.rule?.step, 8)],
    ['最低金额 / 价格步长', q => num(q.rule?.minNotional) + ' / ' + num(q.rule?.tick, 8)],
  ];
  return <section className="panel cx-risk">
    <div className="panel-heading"><h2>全仓保证金与限额</h2><small className="muted">草稿总量 · 两腿相加 · USDT</small></div>
    <div className="cx-metrics">
      <Metric name="挂单初始 IM" value={num(pricing?.orderIM, 2)} />
      <Metric name="持仓初始 IM" value={num(pricing?.positionIM, 2)} />
      <Metric name="维持 MM" value={num(pricing?.positionMM, 2)} />
      <Metric name="共同步长 · 股" value={num(pricing?.step, 8)} />
    </div>
    <div className="panel-body">
      {pricing && now >= pricing.expiresAt && <Callout tone="warning">行情、账户或规则已过期，等待下一次刷新。</Callout>}
      {busyJob ? <small className="muted">按委托草稿总量试算。任务进度单独核对，未决时不估算剩余保证金。</small>
        : <div className="cx-line"><span>草稿开仓估算（含缓冲）</span><b>{num(pricing?.requiredMargin, 2)} USDT</b></div>}
      <table className="cx-compare">
        <thead><tr><th>CrossEx 规则</th><th>Gate 多</th><th>{VENUE[short.venue]} 空</th></tr></thead>
        <tbody>{rows.map(([label, show]) => <tr key={label}><th>{label}</th><td>{show(gate)}</td><td>{show(short)}</td></tr>)}</tbody>
      </table>
      <small className="muted">未列低容量仅表示未触及平台披露阈值。开仓按限价预留每腿 0.075% × 2，持仓按标记价另加 0.075%，维持保证金扣除速算额。实际手续费另计。</small>
    </div>
  </section>;
}

export function Dividend({ pricing }: { pricing: Pricing | null }) {
  return <section className="panel cx-dividend">
    <div className="panel-heading"><h2>股息差情景 · 全部股数</h2><strong>{num(pricing?.dividendPnl, 2)} USDT</strong></div>
    <div className="panel-body">
      <p><a href="https://www.gate.com/zh/help/crossex/functional/103152" target="_blank" rel="noreferrer">Gate 分红规则</a>　<span className="cx-warn">KORU 派息待公告</span>。按输入的每股差额试算，不计入成交收益。</p>
      <p><a href="https://www.binance.com/zh-TC/support/faq/detail/7ced719b5e9a4859a1864c2fe657309f" target="_blank" rel="noreferrer">Binance 豁免 KORU</a>，<a href="https://www.okx.com/zh-hans/help/corporate-actions-handling-mechanism" target="_blank" rel="noreferrer">OKX 豁免杠杆 ETF 现金分红</a>。普通资金费与除息跳空单独核算。</p>
    </div>
  </section>;
}
