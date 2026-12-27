import { SvgPlot, type PlotLayer } from '../svg-plot.tsx';
import { niceAxis } from '../svg-plot-geometry.ts';
import { executionRoute, formatBps, formatPct, formatShares, formatTimeUtc8, formatUsdAbs as usd, formatUsdPrice,
  formatUsdSigned as signed, parseUtc8TimestampStrict, type BitgetKoruStateView } from './bitget-koru-form.ts';
import type { DeskPlan, DeskView } from '../../../src/exdiv-arb/bitget-koru/desk-model.ts';

export function remaining(at: number | null, now: number) {
  if (at == null) return '待确认';
  if (at <= now) return '已到时';
  const n = Math.ceil((at - now) / 1000);
  return [Math.floor(n / 3600), Math.floor(n / 60) % 60, n % 60].map(v => String(v).padStart(2, '0')).join(':');
}

function Metric({ label, value, hint, tone }: { label: string; value: string; hint: string; tone?: number | null }) {
  const color = tone == null ? '' : tone > 0 ? 'ok' : 'danger';
  return <div className="exdiv-bg-kpi"><span className="exdiv-bg-kpi-label">{label}</span>
    <strong className={'exdiv-bg-kpi-val ' + color}>{value}</strong><span className="exdiv-bg-kpi-sub">{hint}</span></div>;
}

const clock = (ts: number) => new Date(ts + 8 * 3_600_000).toISOString().slice(11, 19);
function Chart({ history, basisLabel, stale }: { history: DeskView['history']; basisLabel?: string; stale: boolean }) {
  const dual = !basisLabel;
  const keys = dual ? ['bg', 'ct'] as const : ['basis'] as const;
  const values = history.flatMap(r => keys.map(k => r[k])).filter((v): v is number => v !== null);
  const axis = niceAxis(Math.min(...values), Math.max(...values), 4);
  const layers: PlotLayer[] = keys.map((key, i) => ({ kind: 'line', key, width: 2, color: i ? 'var(--warning)' : 'var(--accent)', dash: i ? '5 3' : undefined }));
  const label = dual ? '权益减维持保证金 · USDT' : 'KORU 入场价差 · bp';
  const rows = history.flatMap((r, i) => {
    const row = { ...r, time: r.t };
    return i && r.t - history[i - 1].t > 15000 ? [{ ...row, time: r.t - 1, basis: null, bg: null, ct: null }, row] : [row];
  });
  const last = stale ? null : history.at(-1);
  return <div className="exdiv-bg-subbox">
    <div className="exdiv-bg-panel-head"><strong>{label}</strong>
      {dual ? <small><b className="bk-bg">Bitget {usd(last?.bg, 0)}</b> · <b className="bk-ct">对手最低 {usd(last?.ct, 0)}</b></small>
        : <small>{basisLabel} − 1　{formatBps(last?.basis)}</small>}</div>
    {values.length >= 2 && rows.length > 1 ? <SvgPlot rows={rows} xDomain={[rows[0].time, rows.at(-1)!.time]}
      yDomain={axis.domain} yTicks={axis.ticks} yTick={v => v.toLocaleString('en-US', { maximumFractionDigits: 2 })}
      xTick={clock} layers={layers} label={label} height={158} margin={{ top: 12, right: 24, bottom: 32 }}
      tooltip={row => {
        const r = rows.find(item => item.time === row.time);
        return <span>{clock(row.time)}　{dual ? 'Bitget ' + usd(r?.bg) + ' / 对手 ' + usd(r?.ct) : formatBps(r?.basis)}</span>;
      }} /> : <p className="muted">{values.length ? '等待下一次采样' : '暂无有效采样'}</p>}
  </div>;
}

export function Overview({ state, now, blocked }: { state: BitgetKoruStateView; now: number; blocked: boolean }) {
  const d = state.desk;
  const terms = state.config.dividendTerms;
  const snapshot = parseUtc8TimestampStrict(terms.snapshotTimeUtc8);
  const plan = !blocked && d && now < d.plan.expiresAt ? d.plan : null;
  const q = plan?.quote;
  const next = q?.periods[0];
  const s = d?.statement;
  const paired = Math.min(Number(state.exposure.koruBitgetLongShares), Number(state.exposure.koruCounterShortShares));
  const basisLabel = state.config.counterVenue === 'okx' ? 'Bitget 卖一 / OKX 买一'
    : state.config.makerVenue === 'bitget' ? 'Bitget 买一 / Binance 买一' : 'Bitget 卖一 / Binance 卖一';
  const sampledAt = d?.history.at(-1)?.t;
  const stale = blocked || !sampledAt || now - sampledAt >= state.config.maxBookAgeMs;
  return <>
    <div className="exdiv-bg-panel-head"><strong>已保存策略 · 单批 {usd(state.config.defaultSliceUsd, 0)} · {state.config.counterVenue === 'binance'
      ? executionRoute(state.config.makerVenue ?? 'binance') : 'OKX 原分批流程'}</strong>
      <small className="muted">UTC+8 · {blocked ? '状态待刷新' : plan?.issue ?? (!plan ? '行情待刷新' : '持有至快照后一小时')}</small></div>
    <div className="exdiv-bg-overview-grid bk-metrics" data-testid="bg-decision">
      <Metric label="距离派息快照" value={remaining(snapshot, now)} hint={snapshot ? formatTimeUtc8(snapshot) : '请填写条款'} />
      <Metric label={terms.perShareUsd ? '每股派息' : '预计派息率'} value={terms.perShareUsd ? formatUsdPrice(terms.perShareUsd, 5) : terms.expectedDividendPct ? formatPct(terms.expectedDividendPct) : '待确认'}
        hint={(terms.basis === 'estimated' ? '预估' : '公告') + (terms.perShareUsd ? ' · USD / 股' : ' · 暂按比例')} />
      <Metric label="预计净收益 · 价差收敛" value={signed(q?.net)} tone={q?.net} hint={'本金回报 ' + formatPct(q?.roi)} />
      <Metric label="全 Taker 往返" value={signed(q?.conservative)} tone={q?.conservative} hint={'全 Taker 费用 ' + usd(q?.takerFees)} />
      <Metric label="下一次净资金费支出" value={q?.funding == null ? '—' : signed(next?.cost ?? 0)}
        hint={next ? formatTimeUtc8(next.at) : q?.funding == null ? '结算数据待核' : '持有期间无结算'} />
      <Metric label="最差情景剩余保证金" value={usd(plan?.worst)} tone={plan?.worst} hint={plan?.stressIssue ?? '双边 9 种情景取最低'} />
      <Metric label="已配对 KORU · 股" value={formatShares(paired)} hint={state.exposure.balanced ? '四腿已配平' : '有残腿待核'} />
      <Metric label="账户派息流水" value={s?.received != null ? signed(s.received) : remaining(snapshot, now) === '已到时' ? '待核' : '等待快照'}
        hint={s?.note ?? '现金股息与资金费分列'} />
    </div>
    <div className="exdiv-bg-control-grid">
      <Chart history={d?.history ?? []} basisLabel={basisLabel} stale={stale} /><Chart history={d?.history ?? []} stale={stale} />
    </div>
    <small className="muted">{stale ? '采样待刷新' : '最近采样'} {formatTimeUtc8(sampledAt)} · 保留 180 次采样 · 超过 15 秒断线 · 正价差表示买入更贵 · 保证金不计未到账派息</small>
  </>;
}

export function Scenario({ plan }: { plan: DeskPlan }) {
  const q = plan.quote;
  return <>
    {plan.issue && <div className="exdiv-unverified-note">{plan.issue}</div>}
    <div className="exdiv-bg-control-grid">
      <div className="exdiv-bg-subbox">
        <div className="exdiv-bg-panel-head"><strong>按盘口试算 · {plan.venue.toUpperCase()}</strong><small>{formatShares(q?.shares)} 股</small></div>
        <div className="exdiv-bg-control-grid">
          <Metric label="净收益 / 本金回报" value={signed(q?.net)} tone={q?.net} hint={formatPct(q?.roi)} />
          <Metric label="全 Taker 净收益" value={signed(q?.conservative)} tone={q?.conservative} hint={'往返费 ' + usd(q?.takerFees)} />
          <Metric label="盈亏平衡派息率" value={formatPct(q?.breakEvenPct, 3)} hint={'预计毛息 ' + usd(q?.gross)} />
          <Metric label="入场成本上限" value={formatBps(q?.maxEntryBp)} hint={'当前 ' + formatBps(q?.entryBp) + ' · ' + usd(q?.entry)} />
        </div>
        <small>退出成本 {usd(q?.exit)}　混合费 {usd(q?.fees)}　资金费支出 {signed(q?.funding)}</small>
        <small className="muted">{plan.makerVenue
          ? `开平均按${executionRoute(plan.makerVenue)}。假设挂单按同侧一档全部成交，市价按等股数逐档估算，费用按各自角色计。`
          : '两所按等股数逐档取价。混合费用按 KORU 吃单、海力士挂单。'}
          假设退出时跨所中价收敛。负支出为收入。资金费缺标记价时采用盘口中价。</small>
        {q && <details><summary>参考成交均价及逐期资金费 · 至 {formatTimeUtc8(q.until)}</summary>
          <div className="exdiv-table-wrap"><table className="data exdiv-table"><thead><tr><th>合约</th><th className="exdiv-bg-num">股数</th><th className="exdiv-bg-num">入场</th><th className="exdiv-bg-num">反向</th></tr></thead>
            <tbody>{q.prices.map(p => <tr key={p.leg}><td>{p.leg}</td><td className="exdiv-bg-num">{p.buy ? '+' : '−'}{p.qty}</td><td className="exdiv-bg-num">{formatUsdPrice(p.open)}</td><td className="exdiv-bg-num">{formatUsdPrice(p.close)}</td></tr>)}</tbody></table></div>
          <small>按各腿本期费率及周期不变外推，未来结算会变化。</small>
          <div className="bk-periods">{q.periods.map(p => <div key={p.at}>{formatTimeUtc8(p.at)} · {signed(p.cost)} · {p.projected ? '外推' : '本期'}<div className="muted">{p.legs.join(' · ')}</div></div>)}</div>
        </details>}
      </div>
      <div className="exdiv-bg-subbox">
        <strong>联合压力 · {plan.account ?? '账户待核'}</strong>
        <div>当前最多可增名义 <strong>{usd(plan.maximum)}</strong></div>
        {plan.maximumInput != null && <small className="muted">对应目标输入 {usd(plan.maximumInput)}，按两所参考价折股并向下对齐共同步长。</small>}
        {plan.stressIssue && <div className="exdiv-unverified-note">{plan.stressIssue}</div>}
        {!!plan.stress.length && <div className="exdiv-table-wrap"><table className="data exdiv-table bk-stress">
          <thead><tr><th>KORU ↓ / 海力士 →</th><th className="exdiv-bg-num">−2%</th><th className="exdiv-bg-num">0%</th><th className="exdiv-bg-num">+2%</th></tr></thead>
          <tbody>{[...new Set(plan.stress.map(r => r.k))].map(k => <tr key={k}><th>{formatPct(k)}</th>
            {plan.stress.filter(r => r.k === k).map(r => <td key={r.h} className={Math.min(r.bg,r.ct) <= 0 ? 'bk-loss' : Math.min(r.bg,r.ct) === plan.worst ? 'bk-low' : 'bk-safe'}>
              {usd(r.bg, 0)}<br/>{usd(r.ct, 0)}</td>)}</tr>)}</tbody></table></div>}
        <small className="muted">每格上行为 Bitget，下行为对手账户，单位 USDT。按权益减冲击后维持保证金估算，已有仓位按不利方向计。压力上限另受可用额、盘口、单户限额限制，以执行预览为准。</small>
      </div>
    </div>
  </>;
}

export function Positions({ desk, now, blocked }: { desk: DeskView; now: number; blocked: boolean }) {
  const p = desk.portfolio, s = desk.statement;
  const fresh = !blocked && now < p.expiresAt;
  return <section className="panel" id="bk-settlement" data-testid="bg-settlement">
    <div className="panel-heading"><div className="exdiv-bg-panel-head"><h2>持仓与退出测算</h2>
      <small className="muted">当前绑定账户 · 本模块累计 · USDT</small></div></div>
    <div className="exdiv-card-body">
      <div className="exdiv-bg-overview-grid bk-metrics">
        <Metric label="已实现价差收益" value={signed(p.realized)} hint={'累计手续费 ' + usd(p.fees)} />
        <Metric label="持仓中价浮盈" value={fresh ? signed(p.floating) : '—'} hint={p.issue ?? '仅模块归属数量'} />
        <Metric label="现在退出后累计交易净额" value={fresh ? signed(p.exit) : '—'} hint={'含退出费 ' + (fresh ? usd(p.exitFees) : '—')} />
        <Metric label="继续持有预计资金费支出" value={fresh ? signed(p.carry) : '—'} hint="至快照后 1 小时，已过快照按未来 1 小时" />
      </div>
      <small className="muted">{p.makerVenue ? `退出按${executionRoute(p.makerVenue)}估算，假设挂单全部成交。` : p.exit == null ? '退出估算待核。' : '退出按当前反向深度和 Taker 费估算。'}
        净额不含账户资金费及现金股息。继续持有假设现有费率和周期不变。</small>
      {p.rows.length > 0 && <div className="exdiv-table-wrap"><table className="data exdiv-table">
        <thead><tr><th>场所 / 账户</th><th>合约</th><th className="exdiv-bg-num">净股数</th><th className="exdiv-bg-num">均价</th><th className="exdiv-bg-num">中价</th><th className="exdiv-bg-num">浮盈</th><th className="exdiv-bg-num">退出毛盈亏</th></tr></thead>
        <tbody>{p.rows.map(r => <tr key={r.venue + r.account + r.symbol}><td>{r.venue} · {r.account}</td><td>{r.symbol}</td><td className="exdiv-bg-num">{formatShares(r.qty)}</td>
          <td className="exdiv-bg-num">{formatUsdPrice(r.avg)}</td><td className="exdiv-bg-num">{fresh && p.floating != null ? formatUsdPrice(r.mid) : '—'}</td><td className="exdiv-bg-num">{fresh && p.floating != null ? signed(r.pnl) : '—'}</td><td className="exdiv-bg-num">{fresh && p.exit != null ? signed(r.exitPnl) : '—'}</td></tr>)}</tbody>
      </table></div>}
      <div className="exdiv-bg-panel-head"><strong>现金股息对账</strong><span>{s?.note ?? '快照前后 24 小时核对账户流水'}</span></div>
      {s && <>
        <div className="exdiv-summary-strip"><span>快照前估计 {formatShares(s.qty)} 股</span>
          <span>应收 {usd(s.expected)}</span><span>Bitget 实收 {signed(s.received)}</span>
          <span>差额 {s.received != null && s.expected != null ? signed(s.received - s.expected) : '—'}</span><span>账户资金费净收 {signed(s.funding)}</span></div>
        <small className="muted">自快照前 24 小时至 {formatTimeUtc8(s.checked)} · 可包含同合约外仓，不并入模块交易净额。未列明现金股息的流水须人工核对。</small>
        <details><summary>最近 {s.bills.length} 笔相关流水</summary>
          <div className="exdiv-table-wrap"><table className="data exdiv-table"><thead><tr><th>时间 UTC+8</th><th>场所 / 账户</th><th>合约</th><th>类型</th><th className="exdiv-bg-num">金额</th><th>流水号</th></tr></thead>
          <tbody>{s.bills.map((b,i) => <tr key={i}><td>{formatTimeUtc8(b.time)}</td><td>{b.venue} · {b.account}</td><td>{b.symbol}</td>
            <td>{b.kind === 'funding' ? '资金费' : b.kind === 'dividend' ? '现金股息' : '待核'}</td><td className="exdiv-bg-num">{signed(b.amount, 6)}</td><td className="exdiv-mono-cell">{b.id}</td></tr>)}</tbody></table></div></details>
      </>}
    </div>
  </section>;
}

export function Events({ state, now }: { state: BitgetKoruStateView; now: number }) {
  const time = (s: string | null) => s ? formatTimeUtc8(parseUtc8TimestampStrict(s)) : '未设';
  const events = state.desk?.events ?? [];
  const terms = state.config.dividendTerms;
  return <section className="panel">
    <div className="panel-heading"><h2>三所事件与交易窗口 · UTC+8</h2></div>
    <div className="exdiv-card-body">
      <div className="exdiv-summary-strip"><span>只减开始　{time(terms.reduceOnlyWindowStartUtc8)}</span>
        <span>派息快照　{time(terms.snapshotTimeUtc8)}</span><span>只减结束　{time(terms.reduceOnlyWindowEndUtc8)}</span></div>
      <div className="exdiv-bg-guard-grid">{['Bitget', 'Binance', 'OKX'].map(v => {
        const rows = events.filter(e => e.venue.toLowerCase() === v.toLowerCase());
        return <div key={v} className="exdiv-bg-subbox"><strong>{v}</strong>
          {!rows.length && <small>等待监测</small>}
          {rows.map((e, i) => {
            const old = now - e.at > (e.venue === v ? 360000 : state.config.maxBookAgeMs);
            return <small key={i} className={e.warning || old ? 'bk-ct' : 'muted'}>{old ? '旧值 · ' : ''}{e.text}　
              <a href={e.url} target="_blank" rel="noreferrer">{e.at ? clock(e.at) : '核对来源'} ↗</a></small>;
          })}
        </div>;
      })}</div>
      <small className="muted">Bitget 公告标题、Binance 合约状态与结算周期、OKX 公司行动仅供提示。<a href="https://www.bitget.com/trade-info/corporate-action" target="_blank" rel="noreferrer">打开派息队列 ↗</a></small>
    </div>
  </section>;
}
