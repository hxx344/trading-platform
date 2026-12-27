import { useMemo } from 'react';
import type { LegSpec } from '../../../src/crossex/types.ts';
import type { Candidate } from '../../../src/exdiv-arb/cross-desk.ts';
import type { useExDivArb } from './use-exdiv-arb.ts';
import { formatBp, formatCutoffUtc8, formatUsd, type ExDivTab } from './exdiv-arb-form.ts';
import { useActiveCoarseNow } from './shared.tsx';

const labels = { A: '标的对冲', B: '反向双空', C: '分红资金费', dual: '净值双空', collect: '同股收息', carry: '切价前费差' };
const leg = (l: LegSpec) => l.venue + ' ' + (l.side === 'LONG' ? '多 ' : '空 ') + l.symbol.split('_')[2];
const title = (r: Candidate) => leg(r.pair.legA) + ' / ' + leg(r.pair.legB);
const ratio = (n: number) => '1 ∶ ' + Number(n.toFixed(5));
const time = (t: number) => formatCutoffUtc8(t).slice(5, 16);

export function CrossDesk({ vm, tab, active = true }: { vm: ReturnType<typeof useExDivArb>; tab: ExDivTab; active?: boolean }) {
  const { candidates, route, balance, choose, selectedRow, selectedEventId, busy, pollBlocked } = vm;
  const state = vm.state!, desk = state.cross!, p = route?.price;
  const received = useMemo(() => Date.now(), [state.now]);
  const now = state.now + Math.max(0, useActiveCoarseNow(1000, active, state.now) - received);
  const current = (r: Candidate) => r.price && now < r.price.expiresAt && !pollBlocked;
  const reason = (r: Candidate) => r.price && !current(r) ? '行情已过期' : r.reason;
  const valid = candidates.filter(r => !reason(r));
  const auth = selectedRow?.autoRule?.crossAuthorization;
  const bound = auth && auth.binding === desk.binding && auth.revision === state.settings.revision &&
    candidates.some(r => r.key === auth.route) && !selectedRow?.autoEntryNeedsReview;
  const suspended = selectedRow?.autoRule?.enabled && selectedRow.autoRule.mode === 'live' && !bound;
  const job = desk.job;
  return <section className="panel exdiv-cross">
    <div className="panel-heading">
      <h2>CrossEx · {tab === 'positions' ? '实盘持仓' : '组合比较'}</h2>
      <a href="#/crossex">专户、平仓与任务核对 ↗</a>
    </div>
    {job ? <div className="exdiv-cross-job">
      <strong>{job.status} · {job.message}</strong>
      <div>{job.route} · 归属 {job.a} / {job.b} 股 · 收盘配平{job.balance ? '已授权' : '关闭'} · 计划退出 {formatCutoffUtc8(job.exitAt)}</div>
    </div> : null}
    {tab === 'positions' ? (!job && <p className="exdiv-card-body muted">当前没有除息实盘任务。下方仅列模拟盘和旧账户记录。</p>) :
      <>
        <div className="exdiv-card-body">
          <div className="exdiv-cross-head">
            <label className="exdiv-field"><span>除息事件</span>
              <select value={selectedEventId} disabled={busy} onChange={e => vm.setSelectedEventId(e.target.value)}>
                {state.events.map(({ event }) => <option value={event.id} key={event.id}>{event.exDate} · {event.name}{event.enabled ? '' : '（已停用）'}</option>)}
              </select>
            </label>
            <span className={valid.length ? 'exdiv-pill ok' : 'exdiv-pill muted-pill'}>{valid.length} / {candidates.length} 达标</span>
            {tab === 'opportunities' ? <a href="#/exdiv-arb/desk">配置自动规则</a> : null}
          </div>
          {desk.error ? <strong className="exdiv-yield-warn">{desk.error}</strong> : null}
          {suspended ? <div className="exdiv-yield-warn">原规则已匹配候选，自动开仓暂停。请在交易台核对账户、组合并重新授权。</div> : null}
          {bound ? <div className="exdiv-mono-sub">规则已绑定 {auth.route} · 配平{auth.balance ? '开启' : '关闭'}</div> : null}
          {!route ? <p className="muted">暂无可匹配的在售组合。请检查事件日期、启用状态和完整合约代码。</p> : <>
            <div className="exdiv-cross-metrics">
              <div><span>{route === valid[0] ? '达标首选' : '当前选择'} · {labels[route.kind]}</span><b>{title(route)}</b></div>
              <div><span>实际股数比</span><b>{p ? ratio(p.ratio) : '—'}</b></div>
              <div><span>预计资金费成本</span><b>{formatUsd(p?.fundingUsd)}</b></div>
              <div><span>预计净收益</span><b>{formatUsd(p?.netUsd)}</b></div>
              <div><span>净盈亏比</span><b>{p && p.netUsd > 0 ? p.rewardRisk.toFixed(2) + '×' : '—'}</b></div>
            </div>
            {p ? <div className="exdiv-cross-info">
              <div>目标 {ratio(p.target)} · 每腿成交均价 {p.a.entry.toFixed(4)} / {p.b.entry.toFixed(4)} USD · 事件毛额 {formatUsd(p.grossUsd)} · 基差与退出 {formatUsd(p.frictionUsd)} · 往返费 {formatUsd(p.feeUsd)} · 配平预留 {formatUsd(p.reserveUsd)} · 压力损失 {formatUsd(p.lossUsd)}</div>
              <div>下次结算 {time(p.a.next)} / {time(p.b.next)} · 入场 {time(p.lead)} 至 {time(p.deadline)} · 计划退出 {time(p.exitAt)}（北京时间）</div>
            </div> : null}
            {route.kind === 'dual' ? <div className="exdiv-cross-info">
              {desk.nav ? 'ProShares ' + desk.nav.day + ' 收盘净值 · SQQQ $' + desk.nav.SQQQ + ' / TQQQ $' + desk.nav.TQQQ : '等待最新 ProShares 收盘净值'}
              <label className="exdiv-check-inline"><input type="checkbox" disabled={busy} checked={balance} onChange={e => choose(route.key, e.target.checked)} />
                本次授权收盘后 3 小时内按当日净值配平第二腿，除息前最后一次扣除已核分红</label>
            </div> : null}
            <div className="exdiv-toolbar">
              <button type="button" className="button primary" disabled={busy || pollBlocked || !!reason(route) || !p || !!desk.liveBlock}
                onClick={() => void vm.onCrossPreview()}>预览 CrossEx 实盘</button>
              <span className="muted">{[reason(route), desk.liveBlock].filter(Boolean).join(' · ') || '已达行情门槛，预览时复核账户'}</span>
            </div>
          </>}
        </div>
        {route ? <div className="exdiv-table-wrap">
          <table className="exdiv-table"><thead><tr>
            <th>路线</th><th>组合与方向</th><th>实际股数 A / B</th><th>单期费率 bp × 期数</th><th>资金费成本</th><th>净收益</th><th>净盈亏比</th><th>入场条件</th>
          </tr></thead><tbody>{candidates.map(r => {
            const v = r.price;
            return <tr key={r.key} className={route.key === r.key ? 'is-current' : ''}>
              <td><label className="exdiv-check-inline"><input type="radio" name="cross-route" checked={route.key === r.key}
                disabled={busy} onChange={() => choose(r.key)} />{labels[r.kind]}</label></td>
              <td>{title(r)}<div className="muted">{r.pair.legA.venue === r.pair.legB.venue ? '同所' : '跨所'}{v ? ' · ' + Math.max(0, Math.floor((now - Math.min(v.a.at, v.b.at)) / 1000)) + ' 秒前' : ''}</div></td>
              <td>{v ? v.a.shares + ' / ' + v.b.shares : '—'}</td>
              <td>{v ? [v.a, v.b].map(l => l.fundingBp.toFixed(2) + ' × ' + l.count + ' (' + l.hours + 'h)').join(' / ') : '—'}</td>
              <td>{formatUsd(v?.fundingUsd)}</td><td>{v ? formatBp(v.netBp) : '—'}</td>
              <td>{v && v.netUsd > 0 ? v.rewardRisk.toFixed(2) + '×' : '—'}</td>
              <td className={reason(r) ? 'muted' : 'exdiv-yield-pos'}>{reason(r) ?? '已达标'}</td>
            </tr>;
          })}</tbody></table>
        </div> : null}
        <div className="exdiv-card-body muted">按 A 腿名义计 bp。正成本为支出，负成本为收入。资金费按当前费率延续至退出估算。净盈亏比以事件落空、无资金费收入并额外损失 {state.settings.stressBp ?? 30} bp 为压力情景。飞书只提醒达标首选，未核实金额仅作测算。</div>
      </>}
  </section>;
}
